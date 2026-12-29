/**
 * =============================================================================
 * PULSE — ТЗ-188: саммари дня «что в фокусе» — юнит-тест сервиса и API
 * =============================================================================
 *
 * Покрывает (паттерн opinionClassify.tz294.test.ts):
 *   - payload-схема: topics[{name,posts,sentiment}], sentiment_split,
 *     focus_today, forecasts_mentioned[{asset,summary,channel,permalink}],
 *     truncated_count;
 *   - отбраковка forecasts_mentioned: невалидный post_id и permalink=NULL
 *     выбрасываются (не изобретать данные); валидный маппится на permalink
 *     из opinion_posts, channel — title канала;
 *   - upsert по date: повторная сборка перезаписывает (created/payload
 *     обновились, дублей нет);
 *   - truncated_count: 105 постов дня → 100 в вызове, truncated_count=5;
 *   - API: GET /api/hub/summary-daily — 401 без JWT, 200 с JWT, fallback на
 *     вчерашнее с честным date при отсутствии сегодняшнего, невалидный date
 *     → 400, явный отсутствующий date → 404;
 *   - rebuild: POST /api/admin/hub/summary-daily/rebuild — 403 под обычным
 *     JWT, 202 под админом, created_at обновляется в фоне (runInBg).
 *
 * '../config/db' подменяется фейком: query — hub_daily_summary (основная
 * БД) + users (adminMiddleware) + _llm_settings/user_sessions; oquery —
 * контур «Мнения» (opinion_posts/analysis). fetch мокается на LLM-эндпоинт.
 *
 * Запуск: npx ts-node --transpile-only src/tests/hubSummary.tz188.test.ts
 */

// ─── Env ДО любых require ───────────────────────────────────────────────────
process.env.USE_SQLITE = 'false';
process.env.DATABASE_URL = 'postgres://pulse:secret@localhost:5432/pulse_tz188';
process.env.JWT_SECRET = 'tz188-test-secret';
process.env.KIMI_API_KEY = 'test-key-tz188';

// ─── In-memory: основная БД (query) + контур «Мнения» (oquery) ──────────────

const DB = {
  summary: new Map<string, any>(),       // hub_daily_summary (основная БД)
  channels: new Map<string, any>(),      // opinion_channels (oquery)
  posts: [] as any[],                    // opinion_posts (oquery)
  analysis: new Map<string, any>(),      // opinion_post_analysis (oquery)
};

const ADMIN_ID = 'admin-tz188';
const USER_ID = 'user-tz188';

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

function fakeQuery(text: string, params: any[] = []): Promise<any> {
  const p = params || [];
  // hub_daily_summary: точечная дата
  if (/SELECT \* FROM hub_daily_summary WHERE date = \$1/.test(text)) {
    const row = DB.summary.get(String(p[0]));
    return Promise.resolve({ rows: row ? [row] : [], rowCount: row ? 1 : 0 });
  }
  // hub_daily_summary: последнее ранее даты (фолбэк на вчерашнее)
  if (/SELECT \* FROM hub_daily_summary WHERE date < \$1 ORDER BY date DESC LIMIT 1/.test(text)) {
    const candidates = [...DB.summary.keys()].filter((d) => d < String(p[0])).sort().reverse();
    const row = candidates.length ? DB.summary.get(candidates[0]) : null;
    return Promise.resolve({ rows: row ? [row] : [], rowCount: row ? 1 : 0 });
  }
  // upsert summary (эмуляция ON CONFLICT — Map.put)
  if (/^INSERT INTO hub_daily_summary/.test(text)) {
    const date = String(p[0]);
    DB.summary.set(date, {
      date,
      payload: p[1],               // JSON-строка
      posts_count: p[2],
      model: p[3],
      created_at: new Date().toISOString(),
    });
    return Promise.resolve({ rows: [], rowCount: 1 });
  }
  // adminMiddleware: is_admin/is_blocked
  if (/SELECT is_admin, is_blocked FROM users WHERE id = \$1/.test(text)) {
    const isAdmin = String(p[0]) === ADMIN_ID;
    return Promise.resolve({ rows: [{ is_admin: isAdmin, is_blocked: false }], rowCount: 1 });
  }
  if (/user_sessions/.test(text) || /_llm_settings/.test(text)) {
    return Promise.resolve({ rows: [], rowCount: 0 });
  }
  if (/^INSERT INTO cron_log/.test(text) || /^UPDATE cron_log/.test(text)) {
    return Promise.resolve({ rows: [], rowCount: 1 });
  }
  return Promise.resolve({ rows: [], rowCount: 0 });
}

function fakeOquery(text: string, params: any[] = []): Promise<any> {
  const p = params || [];
  // loadDayPosts: COUNT(*) / выборка постов дня размеченных «ленточных» типов
  if (/FROM opinion_posts p\s+JOIN opinion_post_analysis a/.test(text) && /SUMMARY|post_type IN/i.test(text)) {
    const startIso = String(p[p.length - 2] ?? p[0]);
    const endIso = String(p[p.length - 1] ?? p[1]);
    const rows = DB.posts.filter((post) => {
      const a = DB.analysis.get(post.id);
      if (!a || a.llm_error != null) return false;
      if (!['forecast', 'opinion', 'review', 'trade', 'idea'].includes(a.post_type)) return false;
      return post.posted_at >= startIso && post.posted_at < endIso;
    });
    if (/SELECT COUNT\(\*\)/.test(text)) {
      return Promise.resolve({ rows: [{ n: rows.length }], rowCount: 1 });
    }
    const limitMatch = text.match(/LIMIT (\d+)/);
    const limited = limitMatch ? rows.slice(0, Number(limitMatch[1])) : rows;
    const mapped = limited.map((post) => {
      const a = DB.analysis.get(post.id);
      const ch = DB.channels.get(post.channel_id)!;
      return {
        id: post.id,
        text: post.text,
        post_type: a.post_type,
        sentiment: a.sentiment,
        posted_at: post.posted_at,
        permalink: post.permalink,
        channel_title: ch.title,
        channel_username: ch.username,
      };
    });
    return Promise.resolve({ rows: mapped, rowCount: mapped.length });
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
  if (request.endsWith('/config/db')) return fakeDb;
  if (request === './cron') return cronStub;
  // @ts-ignore — сохраняем исходную сигнатуру
  return origLoad.apply(this, arguments);
};

// ─── Мок fetch на LLM-эндпоинт ──────────────────────────────────────────────

let llmCalls = 0;
let llmHandler: (ids: string[]) => any = () => ({});

const origFetch = global.fetch;
global.fetch = (async (url: any, init: any) => {
  const u = String(url);
  if (u.includes('127.0.0.1') || u.includes('localhost')) {
    return origFetch(url, init); // express-тест клиент
  }
  if (!u.includes('/chat/completions')) {
    return { ok: false, status: 404, text: async () => 'not found' } as any;
  }
  llmCalls++;
  const body = JSON.parse(String(init?.body || '{}'));
  const prompt = String((body.messages || []).map((m: any) => m.content || '').join('\n'));
  const ids = [...prompt.matchAll(/\[id:([0-9a-f-]{36})\]/g)].map((m) => m[1]);
  const payload = llmHandler(ids);
  const resp = {
    id: 'chatcmpl-tz188',
    object: 'chat.completion',
    created: 1700000000,
    model: 'kimi-k2.6',
    choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(payload) }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 3000, completion_tokens: 400, total_tokens: 3400 },
  };
  return {
    ok: true,
    status: 200,
    headers: new Map([['content-type', 'application/json']]),
    text: async () => JSON.stringify(resp),
    json: async () => resp,
  } as any;
}) as any;

// ─── Подъём приложения (hub + admin rebuild) ────────────────────────────────

import express from 'express';
import jwt from 'jsonwebtoken';
import hubRoutes from '../routes/hub';
import adminOpinionRoutes from '../routes/adminOpinionChannels';

const app = express();
app.use(express.json());
app.use('/api/hub', hubRoutes);
app.use('/api/admin', adminOpinionRoutes);

const PORT = 32952;
const server = app.listen(PORT);

const USER_JWT = jwt.sign({ userId: USER_ID, email: 'hub@test.local' }, process.env.JWT_SECRET!, { algorithm: 'HS256' });
const ADMIN_JWT = jwt.sign({ userId: ADMIN_ID, email: 'admin@test.local' }, process.env.JWT_SECRET!, { algorithm: 'HS256' });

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
const MSK_NOW = new Date(Date.now() + 3 * 3600 * 1000).toISOString(); // «сейчас» в MSK-окне

let postSeq = 0;
function seedDayPost(text: string, postType: string, opts: { permalink?: string | null; posted_at?: string } = {}): string {
  postSeq++;
  const id = `00000000-0000-4000-8000-${String(postSeq).padStart(12, '0')}`;
  DB.posts.push({
    id,
    channel_id: CHAN_ID,
    text,
    posted_at: opts.posted_at || MSK_NOW,
    permalink: opts.permalink !== undefined ? opts.permalink : `https://t.me/probe/${postSeq}`,
    edit_detected_at: null,
  });
  DB.analysis.set(id, { post_id: id, post_type: postType, sentiment: 'positive', llm_attempts: 1, llm_error: null });
  return id;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  DB.channels.set(CHAN_ID, { id: CHAN_ID, title: 'БКС Эксперт', username: 'bcs', author_type: 'broker', is_active: true });

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const hs = require('../services/hubDailySummary');

  const TODAY = hs.mskToday();
  const YESTERDAY = new Date(new Date(`${TODAY}T00:00:00Z`).getTime() - 24 * 3600 * 1000).toISOString().slice(0, 10);

  console.log('── 0. buildDailySummary: payload-схема + отбраковка permalink ────');

  const f1 = seedDayPost('Сбер: цель 350 до конца года — покупаем', 'forecast');
  const f2 = seedDayPost('Пост без permalink вообще, размечен как forecast', 'forecast', { permalink: null });
  seedDayPost('Итоги дня: рынок вырос, обзор основных драйверов и секторов', 'review');
  seedDayPost('Купил ВТБ по 280, планирую доливаться на коррекциях', 'trade');
  llmCalls = 0;
  llmHandler = (ids) => ({
    topics: [
      { name: 'банки', posts: 2, sentiment: 'positive' },
      { name: 'итоги дня', posts: 1, sentiment: 'neutral' },
    ],
    sentiment_split: { positive: 0.75, neutral: 0.25, negative: 0 },
    focus_today: 'Эксперты обсуждают банковский сектор: главная тема дня — целевая цена Сбера, звучат позитивные рекомендации.',
    forecasts_mentioned: [
      { asset: 'SBER', summary: 'цель 350 до конца года', post_id: f1 },
      { asset: 'FAKE', summary: 'выдуманный прогноз с невалидным id', post_id: '99999999-9999-4999-8999-999999999999' },
      { asset: 'NULLLINK', summary: 'прогноз поста без permalink', post_id: f2 },
    ],
    truncated_count: 99, // сервер перезаписывает своим значением
  });

  const row = await hs.buildDailySummary(TODAY);
  check('саммари собрано (1 LLM-вызов)', !!row && llmCalls === 1, { llmCalls });
  check('posts_count=4, model=kimi-k2.6', row?.posts_count === 4 && row?.model === 'kimi-k2.6', row && { n: row.posts_count, model: row.model });
  const pl = row?.payload;
  check('topics: структура [{name,posts,sentiment}]',
    Array.isArray(pl?.topics) && pl.topics.length === 2 &&
    pl.topics.every((t: any) => typeof t.name === 'string' && typeof t.posts === 'number' && ['positive', 'negative', 'neutral'].includes(t.sentiment)),
    pl?.topics);
  check('sentiment_split: три доли 0..1',
    pl && [pl.sentiment_split.positive, pl.sentiment_split.neutral, pl.sentiment_split.negative].every((v: number) => v >= 0 && v <= 1),
    pl?.sentiment_split);
  check('focus_today: непустая строка', typeof pl?.focus_today === 'string' && pl.focus_today.length > 10);
  check('forecasts_mentioned: невалидный id отбракован, NULL-permalink отбракован — остался 1',
    Array.isArray(pl?.forecasts_mentioned) && pl.forecasts_mentioned.length === 1, pl?.forecasts_mentioned);
  check('валидный прогноз: permalink из opinion_posts + channel=title канала',
    pl?.forecasts_mentioned?.[0]?.permalink === `https://t.me/probe/${DB.posts.findIndex((x) => x.id === f1) + 1}` &&
    pl?.forecasts_mentioned?.[0]?.channel === 'БКС Эксперт' &&
    pl?.forecasts_mentioned?.[0]?.asset === 'SBER',
    pl?.forecasts_mentioned?.[0]);
  check('truncated_count перезаписан сервером (=0, постов < 100)', pl?.truncated_count === 0, pl?.truncated_count);

  console.log('── 1. Upsert по date: повторная сборка перезаписывает ────────────');

  llmHandler = () => ({
    topics: [{ name: 'обновлённая тема', posts: 4, sentiment: 'neutral' }],
    sentiment_split: { positive: 0.5, neutral: 0.5, negative: 0 },
    focus_today: 'Обновлённый фокус дня после пересборки.',
    forecasts_mentioned: [],
    truncated_count: 0,
  });
  const row2 = await hs.buildDailySummary(TODAY);
  check('запись одна, payload обновлён (upsert, не дубль)',
    DB.summary.size === 1 && row2?.payload.topics[0]?.name === 'обновлённая тема',
    { size: DB.summary.size, topic: row2?.payload.topics[0]?.name });

  console.log('── 2. truncated_count: 105 новых постов → total 109, truncated=9 ──');

  llmHandler = (ids) => ({
    topics: [{ name: 'массовая тема', posts: ids.length, sentiment: 'neutral' }],
    sentiment_split: { positive: 1, neutral: 0, negative: 0 },
    focus_today: 'День с большим потоком постов.',
    forecasts_mentioned: [],
    truncated_count: 0,
  });
  for (let i = 0; i < 105; i++) {
    seedDayPost(`Массовый пост дня номер ${i} с содержательным текстом про рынок и эмитентов`, 'opinion');
  }
  const row3 = await hs.buildDailySummary(TODAY);
  check('posts_count=100 (лимит), truncated_count=9 (109−100)',
    row3?.posts_count === 100 && row3?.payload.truncated_count === 9,
    { posts_count: row3?.posts_count, truncated: row3?.payload.truncated_count });
  check('topics.posts отражает реальный размер входа (100)', row3?.payload.topics[0]?.posts === 100, row3?.payload.topics);

  console.log('── 3. buildDailySummary: 0 постов → null, запись не пишется ──────');

  const EMPTY_DAY = '2020-01-01';
  const emptyRes = await hs.buildDailySummary(EMPTY_DAY);
  check('0 постов → null', emptyRes === null);
  check('за пустой день запись не создана', !DB.summary.has(EMPTY_DAY));
  check('невалидная date кидает', await hs.buildDailySummary('not-a-date').then(() => false).catch(() => true));

  console.log('── 4. API: GET /api/hub/summary-daily ────────────────────────────');

  const noAuth = await req('GET', '/api/hub/summary-daily');
  check('без JWT → 401', noAuth.status === 401, { status: noAuth.status });

  const todayRes = await req('GET', '/api/hub/summary-daily', USER_JWT);
  check('без date → 200, отдаёт сегодняшнее', todayRes.status === 200 && todayRes.data.date === TODAY,
    { status: todayRes.status, date: todayRes.data.date });
  check('ответ содержит payload/posts_count/model/created_at',
    todayRes.data.payload && typeof todayRes.data.posts_count === 'number' &&
    typeof todayRes.data.model === 'string' && typeof todayRes.data.created_at === 'string');

  const dateRes = await req('GET', `/api/hub/summary-daily?date=${TODAY}`, USER_JWT);
  check('?date=сегодня → 200 с той же датой', dateRes.status === 200 && dateRes.data.date === TODAY);

  const badDate = await req('GET', '/api/hub/summary-daily?date=junk', USER_JWT);
  check('?date=junk → 400', badDate.status === 400, { status: badDate.status });

  const missingDate = await req('GET', '/api/hub/summary-daily?date=2020-01-01', USER_JWT);
  check('явная отсутствующая дата → 404 (фолбека нет)', missingDate.status === 404, { status: missingDate.status });

  console.log('── 5. API: фолбэк на вчерашнее с честным date ────────────────────');

  // вчерашний день: 2 поста «вчера» по МСК
  const y1 = new Date(new Date(`${TODAY}T00:00:00+03:00`).getTime() - 6 * 3600 * 1000).toISOString(); // вчера вечер МСК
  seedDayPost('Вчерашний пост про ставку ЦБ и ожидания рынка облигаций', 'forecast', { posted_at: y1 });
  seedDayPost('Вчерашний обзор закрытия рынка, итоги торгов', 'review', { posted_at: y1 });
  llmHandler = () => ({
    topics: [{ name: 'вчерашняя тема', posts: 2, sentiment: 'neutral' }],
    sentiment_split: { positive: 0.5, neutral: 0.5, negative: 0 },
    focus_today: 'Вчерашний фокус.',
    forecasts_mentioned: [],
    truncated_count: 0,
  });
  await hs.buildDailySummary(YESTERDAY);
  check('вчерашнее собрано', DB.summary.has(YESTERDAY));

  DB.summary.delete(TODAY); // имитация «крон ещё не прошёл»
  const fallback = await req('GET', '/api/hub/summary-daily', USER_JWT);
  check('сегодня нет → 200 с вчерашней датой (честное поле date)',
    fallback.status === 200 && fallback.data.date === YESTERDAY, { status: fallback.status, date: fallback.data.date });
  await hs.buildDailySummary(TODAY); // вернуть сегодняшнее для следующих секций
  const directAgain = await req('GET', '/api/hub/summary-daily', USER_JWT);
  check('сегодня снова есть → отдаёт сегодня', directAgain.data.date === TODAY, directAgain.data.date);

  console.log('── 6. Rebuild: 403 под юзером, 202 под админом, фон обновил ─────');

  const rbForbidden = await req('POST', '/api/admin/hub/summary-daily/rebuild', USER_JWT);
  check('rebuild под обычным JWT → 403', rbForbidden.status === 403, { status: rbForbidden.status });

  const createdBefore = DB.summary.get(TODAY)?.created_at;
  llmHandler = () => ({
    topics: [{ name: 'тема после rebuild', posts: 109, sentiment: 'positive' }],
    sentiment_split: { positive: 1, neutral: 0, negative: 0 },
    focus_today: 'Фокус после админ-пересборки.',
    forecasts_mentioned: [],
    truncated_count: 5,
  });
  await sleep(20); // created_at (мс в ISO) гарантированно отличается
  const rb = await req('POST', '/api/admin/hub/summary-daily/rebuild', ADMIN_JWT);
  check('rebuild под админом → 202 сразу', rb.status === 202 && rb.data.date === TODAY, { status: rb.status, body: rb.data });
  let updated = false;
  for (let i = 0; i < 30; i++) {
    await sleep(50);
    const cur = DB.summary.get(TODAY);
    if (cur && cur.payload.includes('тема после rebuild')) { updated = true; break; }
  }
  check('runInBg: фоновая пересборка записала новый payload', updated);

  console.log('── 7. getLatestSummary: явная дата без фолбека ───────────────────');

  check('getLatestSummary(отсутствующая) → null',
    (await hs.getLatestSummary('2020-01-01')) === null);
  check('getLatestSummary() → сегодня',
    (await hs.getLatestSummary())?.date === TODAY);
  check('getLatestSummary(TODAY) → сегодня',
    (await hs.getLatestSummary(TODAY))?.date === TODAY);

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
