/**
 * =============================================================================
 * PULSE — ТЗ-185→контур «Мнения»: LLM-классификация постов — юнит-тест
 * =============================================================================
 *
 * Покрывает (паттерн tgClassify.tz185.test.ts + hub.tz295.test.ts):
 *   - пре-фильтр noise БЕЗ LLM-вызова (эмодзи/<15 симв./реклама,
 *     llm_model='pre-filter', счётчик вызовов не вырос);
 *   - таксономия 8 типов: forecast + tickers, idea (тип новой таксономии);
 *   - идемпотентность upsert: повторный тик не перезаписывает (0 LLM-вызовов);
 *   - retry → fail-closed: 3 попытки, post_type='noise', llm_attempts=3,
 *     llm_error заполнен; терминальные посты не ретраятся;
 *   - гейты tryAcquireBackfill/releaseBackfill (антигонка 409);
 *   - фильтр type в ленте хаба (ТЗ-188 задача 1): ?type=forecast отдаёт
 *     только размеченные forecast-посты (JOIN-ветка), без type — все посты
 *     включая неразмеченные, ?type=junk → 400, без JWT → 401.
 *
 * '../config/db' подменяется фейком (query — основной контур: cron_log/
 * _llm_settings/user_sessions; oquery — контур «Мнения»: opinion_*),
 * './cron' — стабом локов, fetch мокается на LLM-эндпоинт. Хаб поднят
 * как express-app на localhost (паттерн hub.tz295).
 *
 * Запуск: npx ts-node --transpile-only src/tests/opinionClassify.tz294.test.ts
 */

// ─── Env ДО любых require ───────────────────────────────────────────────────
process.env.USE_SQLITE = 'false';
process.env.DATABASE_URL = 'postgres://pulse:secret@localhost:5432/pulse_tz294op';
process.env.OPINIONS_DB_NAME = 'pulse_opinions_tz294op';
process.env.JWT_SECRET = 'tz294op-test-secret';
process.env.KIMI_API_KEY = 'test-key-tz294op';
process.env.BOOT_GRACE_MIN = '0.0001'; // батч полный 20 (grace выключен)

// ─── In-memory БД: два контура ──────────────────────────────────────────────

const DB = {
  // контур «Мнения» (oquery)
  channels: new Map<string, any>(),
  posts: [] as any[],
  analysis: new Map<string, any>(),
  // основной контур (query)
  cronLogs: [] as any[],
};

class FakePool {
  on(_event: string, _cb: (...args: any[]) => void): void {}
  query(_text: string, _params?: any[]): Promise<any> {
    return Promise.resolve({ rows: [], rowCount: 0 });
  }
  connect() {
    return Promise.resolve({
      query: (_t: string, _p?: any[]) => Promise.resolve({ rows: [], rowCount: 0 }),
      release: () => {},
    });
  }
}

// Основной контур: cron_log (мониторинг мнений живёт в основной БД, ТЗ-294
// v1.2), _llm_settings (llm/settings.ts), user_sessions (authMiddleware).
function fakeQuery(text: string, params: any[] = []): Promise<any> {
  const p = params || [];
  if (/^INSERT INTO cron_log/.test(text)) {
    const id = DB.cronLogs.length + 1;
    DB.cronLogs.push({ id, task_name: p[0], status: 'running' });
    return Promise.resolve({ rows: [{ id }], rowCount: 1 });
  }
  if (/^UPDATE cron_log/.test(text)) {
    return Promise.resolve({ rows: [], rowCount: 1 });
  }
  if (/_llm_settings/.test(text)) {
    return Promise.resolve({ rows: [], rowCount: 0 });
  }
  return Promise.resolve({ rows: [], rowCount: 0 });
}

// Контур «Мнения»: opinion_*
function fakeOquery(text: string, params: any[] = []): Promise<any> {
  const p = params || [];

  // opinionPostProcessor.loadPendingBatch (опциональный фильтр канала)
  if (/FROM opinion_posts p\s+LEFT JOIN opinion_post_analysis a/.test(text)) {
    const channelId = text.includes('AND p.channel_id = $1') ? String(p[0]) : null;
    const limit = Number(p[p.length - 1]);
    const rows = DB.posts
      .filter((x) => (channelId ? x.channel_id === channelId : true))
      .filter((x) => {
        const a = DB.analysis.get(x.id);
        return !a || (a.llm_error != null && a.llm_attempts < 3);
      })
      .slice(0, limit);
    return Promise.resolve({
      rows: rows.map((x) => ({ id: x.id, text: x.text, attempts: DB.analysis.get(x.id)?.llm_attempts || 0 })),
      rowCount: rows.length,
    });
  }
  // upsert анализа — эмуляция ON CONFLICT ... WHERE llm_error IS NOT NULL
  if (/^INSERT INTO opinion_post_analysis/.test(text)) {
    const row = {
      post_id: p[0],
      post_type: p[1],
      sentiment: p[2],
      sentiment_score: p[3],
      topics: p[4],
      tickers_mentioned: p[5],
      llm_model: p[6],
      llm_attempts: p[7],
      llm_error: p[8] ?? null,
    };
    const existing = DB.analysis.get(String(p[0]));
    if (!existing) {
      DB.analysis.set(String(p[0]), row);
    } else if (existing.llm_error != null) {
      DB.analysis.set(String(p[0]), row); // retry ошибочных — перезапись разрешена
    }
    return Promise.resolve({ rows: [], rowCount: 1 });
  }
  // hub feed: JOIN opinion_channels (+ опциональный JOIN opinion_post_analysis)
  if (/FROM opinion_posts p\s+JOIN opinion_channels c/.test(text)) {
    const hasTypeJoin = /JOIN opinion_post_analysis a ON/.test(text);
    let idx = 0;
    const active = p[idx++];
    const channelId = text.includes('p.channel_id = $') ? p[idx++] : undefined;
    const authorType = text.includes('c.author_type = $') ? p[idx++] : undefined;
    const type = hasTypeJoin ? p[idx++] : undefined;
    const limit = Number(p[idx++]);
    const offset = Number(p[idx++]);

    let rows = DB.posts.filter((post) => {
      const ch = DB.channels.get(post.channel_id);
      if (!ch || ch.is_active !== active) return false;
      if (channelId !== undefined && post.channel_id !== channelId) return false;
      if (authorType !== undefined && ch.author_type !== authorType) return false;
      if (hasTypeJoin) {
        const a = DB.analysis.get(post.id);
        if (!a || a.llm_error != null) return false; // INNER JOIN: только размеченные
        if (type !== undefined && a.post_type !== type) return false;
      }
      return true;
    });
    rows = rows.slice().sort((a, b) => (a.posted_at < b.posted_at ? 1 : -1));
    const total = rows.length;
    rows = rows.slice(offset, offset + limit);
    const mapped = rows.map((post) => {
      const ch = DB.channels.get(post.channel_id)!;
      return {
        id: post.id,
        posted_at: post.posted_at,
        excerpt: post.text,
        permalink: post.permalink,
        edit_detected_at: post.edit_detected_at,
        channel_id: ch.id,
        title: ch.title,
        username: ch.username,
        author_type: ch.author_type,
      };
    });
    return Promise.resolve({ rows: mapped, rowCount: total });
  }
  // hub channels (не используется сценарием, но пусть отвечает)
  if (/FROM opinion_channels c\s+WHERE c\.is_active/.test(text)) {
    const rows = [...DB.channels.values()].filter((c) => c.is_active === p[0]);
    return Promise.resolve({ rows, rowCount: rows.length });
  }
  return Promise.resolve({ rows: [], rowCount: 0 });
}

const fakeDb = {
  query: fakeQuery,
  oquery: fakeOquery,
  getPoolMetrics: () => [],
  nowSql: () => 'NOW()',
};

// eslint-disable-next-line @typescript-eslint/no-var-requires
const Module = require('module');
const origLoad = Module._load;
const cronStub = {
  acquireCronLock: async () => true,
  releaseCronLock: async () => {},
};
Module._load = function (request: string, parent: any, isMain: boolean) {
  if (request === 'pg') return { Pool: FakePool };
  // любой путь, резолвящийся в src/config/db (services: ../config/db,
  // llm/settings: ../../config/db, routes: ../config/db)
  if (request.endsWith('/config/db')) return fakeDb;
  if (request === './cron') return cronStub;
  // @ts-ignore — сохраняем исходную сигнатуру
  return origLoad.apply(this, arguments);
};

// ─── Мок fetch на LLM-эндпоинт ──────────────────────────────────────────────

type LlmMode = 'ok' | 'fail';
let llmMode: LlmMode = 'ok';
let llmCalls = 0;
const llmResults: Record<string, any> = {};

const DEFAULT_RESULT = {
  post_type: 'review',
  sentiment: 'neutral',
  sentiment_score: 0,
  topics: ['рынок'],
  tickers_mentioned: [],
};

const origFetch = global.fetch;
global.fetch = (async (url: any, init: any) => {
  const u = String(url);
  // локальный express-тест клиента не трогаем — проксируем в оригинал
  if (u.includes('127.0.0.1') || u.includes('localhost')) {
    return origFetch(url, init);
  }
  if (!u.includes('/chat/completions')) {
    return { ok: false, status: 404, text: async () => 'not found' } as any;
  }
  llmCalls++;
  if (llmMode === 'fail') {
    return {
      ok: false,
      status: 500,
      headers: new Map([['content-type', 'application/json']]),
      text: async () => JSON.stringify({ error: { message: 'LLM overloaded (test)' } }),
    } as any;
  }
  const body = JSON.parse(String(init?.body || '{}'));
  const prompt = String((body.messages || []).map((m: any) => m.content || '').join('\n'));
  const ids = [...prompt.matchAll(/\[id:([0-9a-f-]{36})\]/g)].map((m) => m[1]);
  const results = ids.map((id) => ({ id, ...(llmResults[id] || DEFAULT_RESULT) }));
  const resp = {
    id: 'chatcmpl-tz294op',
    object: 'chat.completion',
    created: 1700000000,
    model: 'kimi-k2.6',
    choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify({ results }) }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 120, completion_tokens: 60, total_tokens: 180 },
  };
  return {
    ok: true,
    status: 200,
    headers: new Map([['content-type', 'application/json']]),
    text: async () => JSON.stringify(resp),
    json: async () => resp,
  } as any;
}) as any;

// ─── Подъём приложения (хаб) ────────────────────────────────────────────────

import express from 'express';
import jwt from 'jsonwebtoken';
import hubRoutes from '../routes/hub';

const app = express();
app.use(express.json());
app.use('/api/hub', hubRoutes);

const PORT = 32951;
const server = app.listen(PORT);

const USER_JWT = jwt.sign({ userId: 'user-tz294op', email: 'op-hub@test.local' }, process.env.JWT_SECRET!, {
  algorithm: 'HS256',
});

async function req(method: string, path: string, token?: string): Promise<{ status: number; data: any }> {
  const res = await fetch(`http://127.0.0.1:${PORT}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: token ? `Bearer ${token}` : '' },
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

// ─── Test runner ────────────────────────────────────────────────────────────
let passed = 0;
let failed = 0;
const ok = (name: string) => { passed++; console.log(`  PASS  ${name}`); };
const bad = (name: string, detail?: any) => {
  failed++;
  console.log(`  FAIL  ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`);
};
function check(name: string, cond: boolean, detail?: any) {
  if (cond) ok(name); else bad(name, detail);
}

const CHAN_ID = '11111111-1111-4111-8111-111111111111';

let postSeq = 0;
function seedPost(text: string, opts: { channel_id?: string; forecast?: boolean } = {}): string {
  postSeq++;
  const id = `00000000-0000-4000-8000-${String(postSeq).padStart(12, '0')}`;
  DB.posts.push({
    id,
    channel_id: opts.channel_id || CHAN_ID,
    text,
    posted_at: new Date(Date.UTC(2026, 11, 29, 12, 0) - postSeq * 60_000).toISOString(),
    permalink: `https://t.me/probe/${postSeq}`,
    edit_detected_at: null,
  });
  return id;
}

const analysisOf = (id: string): any => DB.analysis.get(id);

async function main() {
  DB.channels.set(CHAN_ID, {
    id: CHAN_ID, title: 'Мнения probe', username: 'probe_op', author_type: 'broker', is_active: true,
  });

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const op = require('../services/opinionPostProcessor');

  console.log('── 0. Пре-фильтр noise БЕЗ LLM-вызова ────────────────────────────');

  const emojiPost = seedPost('🚀'.repeat(10)); // 20 символов — только эмодзи
  const shortPost = seedPost('ок');
  const adPost = seedPost('Подпишись на наш канал! Только у нас актуальные новости рынка и скидки на курсы!');
  const normalA = seedPost('Сбер: цель 350 до конца года — базовый сценарий после сильного отчёта');
  llmResults[normalA] = {
    post_type: 'forecast', sentiment: 'positive', sentiment_score: 4,
    topics: ['Сбер', 'прогноз'], tickers_mentioned: ['SBER', 'Сбер'],
  };
  const normalB = seedPost('Идея: ОФЗ 26238 с доходностью 7% к погашению, рейтинг AAA, срок 2 года — в лонг');
  llmResults[normalB] = {
    post_type: 'idea', sentiment: 'positive', sentiment_score: 2,
    topics: ['ОФЗ'], tickers_mentioned: ['SU26238RMFS4'],
  };

  llmCalls = 0;
  const r0 = await op.processUnanalyzedPosts(20);
  check('эмодзи-пост → noise БЕЗ LLM (llm_model=pre-filter)',
    analysisOf(emojiPost)?.post_type === 'noise' && analysisOf(emojiPost)?.llm_model === 'pre-filter',
    analysisOf(emojiPost));
  check('пост < 15 символов → noise без LLM', analysisOf(shortPost)?.post_type === 'noise');
  check('реклама («подпишись») → noise без LLM', analysisOf(adPost)?.post_type === 'noise');
  check('LLM вызван ровно 1 раз на 2 обычных поста', llmCalls === 1, { llmCalls });
  check('forecast-пост: тип + тикеры сохранены',
    analysisOf(normalA)?.post_type === 'forecast' &&
    (analysisOf(normalA)?.tickers_mentioned || []).includes('SBER'),
    analysisOf(normalA));
  check('idea-пост: новая таксономия (8 типов) работает',
    analysisOf(normalB)?.post_type === 'idea', analysisOf(normalB));
  check('usage проброшен (tokens_in=120, tokens_out=60 из мока)',
    r0.tokensIn === 120 && r0.tokensOut === 60, { tokensIn: r0.tokensIn, tokensOut: r0.tokensOut });

  console.log('── 1. Идемпотентность upsert (повторный тик) ─────────────────────');

  llmCalls = 0;
  for (const [id] of [...DB.analysis.entries()]) {
    llmResults[id] = { post_type: 'forecast', sentiment: 'positive', sentiment_score: 5, topics: ['x'], tickers_mentioned: [] };
  }
  const before = new Map([...DB.analysis.entries()].map(([id, r]) => [id, JSON.stringify(r)]));
  const r1 = await op.processUnanalyzedPosts(20);
  const unchanged = [...DB.analysis.entries()].every(([id, r]) => before.get(id) === JSON.stringify(r));
  check('ни одна запись не перезаписана', unchanged);
  check('LLM не вызывался (0 вызовов)', llmCalls === 0, { llmCalls });
  check('обработано 0 постов', r1.posts === 0, r1);

  console.log('── 2. Retry → fail-closed noise с llm_error ──────────────────────');

  llmMode = 'fail';
  const failPost = seedPost('Длинный содержательный пост про будущее рынка акций России и мира, с цифрами и доводами');
  llmCalls = 0;
  const r2 = await op.processUnanalyzedPosts(20);
  const a2 = analysisOf(failPost);
  check('3 попытки LLM (llm_calls=3)', llmCalls === 3, { llmCalls });
  check('fail-closed: post_type=noise', a2?.post_type === 'noise', a2);
  check('fail-closed: llm_attempts=3', a2?.llm_attempts === 3, a2?.llm_attempts);
  check('fail-closed: llm_error заполнен', typeof a2?.llm_error === 'string' && a2.llm_error.length > 0, a2?.llm_error);
  check('llm_model = kimi-k2.6', a2?.llm_model === 'kimi-k2.6', a2?.llm_model);
  llmCalls = 0;
  const r2b = await op.processUnanalyzedPosts(20);
  check('терминальный пост не ретраится (0 вызовов)', llmCalls === 0 && r2b.posts === 0, { llmCalls });
  llmMode = 'ok';

  console.log('── 3. Гейты backfill (антигонка 409) ─────────────────────────────');

  check('первый tryAcquireBackfill → true', op.tryAcquireBackfill() === true);
  check('повторный при занятом → false', op.tryAcquireBackfill() === false);
  op.releaseBackfill();
  check('release → isBackfillRunning false', op.isBackfillRunning() === false);

  console.log('── 4. Backfill по каналу: идемпотентный повтор ───────────────────');

  const bfChan = '22222222-2222-4222-8222-222222222222';
  DB.channels.set(bfChan, { id: bfChan, title: 'Мнения bf', username: null, author_type: 'influencer', is_active: true });
  for (let i = 0; i < 5; i++) {
    seedPost(`Backfill-пост ${i} с содержательным текстом про эмитентов и макроэкономику рынка`, { channel_id: bfChan });
  }
  const b1 = await op.backfillAnalysis(bfChan);
  check('backfill: 5 постов, 1 LLM-вызов', b1.processed === 5 && b1.llmCalls === 1, b1);
  check('backfill: повторный запуск — 0 (upsert-идемпотентность)',
    (await op.backfillAnalysis(bfChan)).processed === 0);
  check('гейт сброшен (finally)', op.isBackfillRunning() === false);

  console.log('── 5. Hub feed: фильтр type (ТЗ-188 задача 1) ────────────────────');

  // В БД: 2 размеченных (forecast + idea), 1 errored (fail-closed noise —
  // в type-выдаче не участвует), 4 неразмеченных. Без type — все 9 (errored
  // имеет запись, но неразмеченными его не считаем; он остаётся в ленте).
  const unmarked = [
    seedPost('Свежий пост канала мнений, ещё не прошедший LLM-разметку, достаточно длинный текст'),
    seedPost('Ещё один свежий пост без разметки с содержательным текстом про рынок'),
    seedPost('Третий свежий пост без разметки, тоже содержательный'),
    seedPost('Четвёртый свежий пост без разметки, тоже содержательный'),
  ];

  const noAuth = await req('GET', '/api/hub/feed');
  check('feed без JWT → 401', noAuth.status === 401, { status: noAuth.status });

  const all = await req('GET', '/api/hub/feed?limit=50', USER_JWT);
  check('feed без type → 200', all.status === 200, { status: all.status });
  const allIds = (all.data.posts || []).map((p: any) => p.id);
  check('feed без type: неразмеченные посты в выдаче',
    unmarked.every((id) => allIds.includes(id)), { total: allIds.length });
  check('feed без type: errored-пост в выдаче (JOIN не применяется)', allIds.includes(failPost));

  const forecastFeed = await req('GET', '/api/hub/feed?type=forecast&limit=50', USER_JWT);
  check('feed type=forecast → 200', forecastFeed.status === 200, { status: forecastFeed.status });
  const fIds = (forecastFeed.data.posts || []).map((p: any) => p.id);
  check('JOIN-ветка: только forecast-размеченные',
    fIds.length === 1 && fIds[0] === normalA, fIds);
  check('JOIN-ветка: неразмеченные выпали',
    unmarked.every((id) => !fIds.includes(id)) && !fIds.includes(failPost));

  const ideaFeed = await req('GET', '/api/hub/feed?type=idea&limit=50', USER_JWT);
  const iIds = (ideaFeed.data.posts || []).map((p: any) => p.id);
  check('type=idea → только idea-пост', iIds.length === 1 && iIds[0] === normalB, iIds);

  const tradeFeed = await req('GET', '/api/hub/feed?type=trade&limit=50', USER_JWT);
  check('type=trade (валидный, нет таких) → 200, пусто',
    tradeFeed.status === 200 && (tradeFeed.data.posts || []).length === 0, tradeFeed.data);

  const junk = await req('GET', '/api/hub/feed?type=junk', USER_JWT);
  check('type=junk → 400', junk.status === 400, { status: junk.status });

  console.log('── 6. Hub feed: совместимость фильтров ───────────────────────────');

  const combo = await req('GET', `/api/hub/feed?type=forecast&channel_id=${CHAN_ID}&limit=50`, USER_JWT);
  check('type+channel_id → forecast-пост канала', combo.status === 200 &&
    (combo.data.posts || []).map((p: any) => p.id).join(',') === normalA, combo.data);

  global.fetch = origFetch;
  server.close();

  console.log('');
  console.log(`Результат: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Unexpected error:', err);
  process.exit(1);
});

export {};
