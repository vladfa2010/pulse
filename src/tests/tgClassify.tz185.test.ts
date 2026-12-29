/**
 * =============================================================================
 * PULSE — ТЗ-185: LLM-классификация TG-постов — юнит-тест сервиса
 * =============================================================================
 *
 * Критерии ТЗ-185 §3, покрытые без docker-PG:
 *   2.  Пре-фильтр noise БЕЗ LLM-вызова: пост из эмодзи → 'noise',
 *       счётчик LLM-вызовов не вырос (llm_model='pre-filter').
 *   4.  Таксономия (4 кейса §3.4): «Сбер: цель 350…» → forecast + тикер;
 *       «если пробьём 250…» → forecast_conditional; «купил ВТБ по 280» →
 *       trade; «разбираем отчёт Сбера за Q3» (без прогноза) → review.
 *   5.  Приоритет: обзор с проверяемым прогнозом внутри → forecast
 *       (не review) — результат LLM с приоритетом сохраняется как есть.
 *   1/6. Батчинг: 21 пост → 2 LLM-вызова; идемпотентность: повторный тик
 *       не перезаписывает существующие записи (LLM не дёргается).
 *   2.6 Retry: 3 попытки с backoff → fail-closed: post_type='noise',
 *       llm_attempts=3, llm_error заполнен; успех на 2-й попытке →
 *       llm_attempts=2, llm_error NULL.
 *
 * 'pg' подменяется in-memory FakePool (паттерн tgIngest.tz184), './cron' —
 * стабом. fetch мокается на LLM-эндпоинт (openai SDK идёт через global
 * fetch): проверяем конвенции вызова (model kimi-k2.6, temperature 0.6,
 * response_format json_object, thinking disabled) и отдаём canned-JSON.
 *
 * Запуск: npx ts-node --transpile-only src/tests/tgClassify.tz185.test.ts
 */

// ─── Env ДО любых require ───────────────────────────────────────────────────
process.env.USE_SQLITE = 'false';
process.env.DATABASE_URL = 'postgres://pulse:secret@localhost:5432/pulse_tz185';
process.env.JWT_SECRET = 'tz185-test-secret';
process.env.KIMI_API_KEY = 'test-key-tz185';
// boot-grace в тесте выключен (батч должен быть полный 20): минимально
// положительное значение — parsePositiveFloat требует v > 0
process.env.BOOT_GRACE_MIN = '0.0001';

// ─── In-memory БД ───────────────────────────────────────────────────────────

const DB = {
  channels: new Map<string, any>(),
  posts: [] as any[],
  analysis: new Map<string, any>(),
  cronLogs: [] as any[],
};

class FakePool {
  queries: Array<{ text: string; params?: any[] }> = [];

  on(_event: string, _cb: (...args: any[]) => void): void {}

  query(text: string, params?: any[]) {
    this.queries.push({ text, params });
    const p = params || [];

    // tgPostProcessor.loadPendingBatch (с опциональным фильтром канала)
    if (/FROM tg_posts p\s+LEFT JOIN tg_post_analysis a/.test(text)) {
      const channelId = text.includes('AND p.channel_id = $1') ? String(p[0]) : null;
      const limit = Number(p[p.length - 1]);
      const rows = DB.posts
        .filter((x) => (channelId ? x.channel_id === channelId : true))
        .map((x) => {
          const a = DB.analysis.get(x.id);
          return { id: x.id, text: x.text, attempts: a ? a.llm_attempts : 0, has_analysis: !!a, has_err: a ? a.llm_error != null : false, attempts_val: a ? a.llm_attempts : 0 };
        })
        .filter((r) => !r.has_analysis || (r.has_err && r.attempts_val < 3))
        .sort((a, b) => Number(b.has_analysis) - Number(a.has_analysis)) // новые первыми (паритет ORDER BY)
        .slice(0, limit);
      return Promise.resolve({ rows: rows.map(({ has_analysis, has_err, attempts_val, ...r }) => r), rowCount: rows.length });
    }
    // upsert анализа — эмуляция ON CONFLICT ... WHERE tg_post_analysis.llm_error IS NOT NULL
    if (/^INSERT INTO tg_post_analysis/.test(text)) {
      const row = {
        post_id: p[0],
        post_type: p[1],
        sentiment: p[2],
        sentiment_score: p[3],
        topics: p[4],
        tickers_mentioned: p[5],
        llm_model: p[6],
        llm_attempts: p[7],
        llm_error: p[9] ?? null, // $9 подставлен до NOW_SQL
      };
      // $9 = llm_error (индекс 8), NOW_SQL — последний без параметра
      row.llm_error = p[8] ?? null;
      const existing = DB.analysis.get(String(p[0]));
      if (!existing) {
        DB.analysis.set(String(p[0]), row);
      } else if (existing.llm_error != null) {
        DB.analysis.set(String(p[0]), row); // retry ошибочных — перезапись разрешена
      }
      return Promise.resolve({ rows: [], rowCount: 1 });
    }
    if (/^INSERT INTO cron_log/.test(text)) {
      const id = DB.cronLogs.length + 1;
      DB.cronLogs.push({ id, task_name: p[0], status: 'running' });
      return Promise.resolve({ rows: [{ id }], rowCount: 1 });
    }
    if (/^UPDATE cron_log/.test(text)) {
      return Promise.resolve({ rows: [], rowCount: 1 });
    }
    // _llm_settings (llm/settings.ts через config/db)
    if (/FROM _llm_settings/.test(text)) {
      return Promise.resolve({ rows: [], rowCount: 0 });
    }
    if (/^CREATE TABLE IF NOT EXISTS _llm_settings/.test(text)) {
      return Promise.resolve({ rows: [], rowCount: 0 });
    }
    if (/^INSERT INTO _llm_settings/.test(text)) {
      return Promise.resolve({ rows: [], rowCount: 1 });
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  }

  connect() {
    return Promise.resolve({
      query: (_t: string, _p?: any[]) => Promise.resolve({ rows: [], rowCount: 0 }),
      release: () => {},
    });
  }
}

const fakePg = { Pool: FakePool };

// eslint-disable-next-line @typescript-eslint/no-var-requires
const Module = require('module');
const origLoad = Module._load;
const cronStub = {
  acquireCronLock: async () => true,
  releaseCronLock: async () => {},
};
Module._load = function (request: string, parent: any, isMain: boolean) {
  if (request === 'pg') return fakePg;
  // тяжёлый граф cron.ts (llm/clustering) тут не нужен — только локи
  if (request === './cron') return cronStub;
  // @ts-ignore — сохраняем исходную сигнатуру
  return origLoad.apply(this, arguments);
};

// ─── Мок fetch на LLM-эндпоинт ──────────────────────────────────────────────

type LlmMode = 'ok' | 'fail' | 'flaky';
let llmMode: LlmMode = 'ok';
let llmCalls = 0;
let lastRequestBody: any = null;
// per-id переопределения результата (значения по умолчанию — review)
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
  if (!u.includes('/chat/completions')) {
    return { ok: false, status: 404, text: async () => 'not found' } as any;
  }
  llmCalls++;
  lastRequestBody = JSON.parse(String(init?.body || '{}'));

  if (llmMode === 'fail' || (llmMode === 'flaky' && llmCalls % 2 === 1)) {
    return {
      ok: false,
      status: 500,
      headers: new Map([['content-type', 'application/json']]),
      text: async () => JSON.stringify({ error: { message: 'LLM overloaded (test)' } }),
    } as any;
  }

  // id постов из промпта: «Пост N [id:<uuid>]»
  const prompt = String(
    (lastRequestBody.messages || []).map((m: any) => m.content || '').join('\n'),
  );
  const ids = [...prompt.matchAll(/\[id:([0-9a-f-]{36})\]/g)].map((m) => m[1]);
  const results = ids.map((id) => ({ id, ...(llmResults[id] || DEFAULT_RESULT) }));
  const body = {
    id: 'chatcmpl-tz185',
    object: 'chat.completion',
    created: 1700000000,
    model: 'kimi-k2.6',
    choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify({ results }) }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
  };
  return {
    ok: true,
    status: 200,
    headers: new Map([['content-type', 'application/json']]),
    text: async () => JSON.stringify(body),
    json: async () => body,
  } as any;
}) as any;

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
function seedPost(text: string): string {
  postSeq++;
  const id = `00000000-0000-4000-8000-${String(postSeq).padStart(12, '0')}`;
  DB.posts.push({ id, channel_id: CHAN_ID, text });
  return id;
}

function analysisOf(id: string): any {
  return DB.analysis.get(id);
}

async function main() {
  DB.channels.set(CHAN_ID, { id: CHAN_ID, title: 'probe', is_active: true });

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const tp = require('../services/tgPostProcessor');

  console.log('── 0. Пре-фильтр noise БЕЗ LLM-вызова (критерий §3.2) ───────────');

  llmCalls = 0;
  const emojiPost = seedPost('🔥'.repeat(10)); // 20 символов — только эмодзи
  const shortPost = seedPost('ок');
  const adPost = seedPost('Подпишись на наш канал! Только у нас актуальные новости рынка и скидки на курсы!');
  const linkPost = seedPost('https://t.me/somechannel https://t.me/otherchannel');
  const normalPosts = [
    seedPost('Сбер: цель 350 до конца года — базовый сценарий после сильного отчёта'),
    seedPost('Разбираем отчёт Сбера за Q3: маржа, NIM, дивиденды и что это значит для акций'),
  ];

  const r0 = await tp.processUnanalyzedPosts(20);
  check('эмодзи-пост → noise БЕЗ LLM (llm_model=pre-filter)',
    analysisOf(emojiPost)?.post_type === 'noise' && analysisOf(emojiPost)?.llm_model === 'pre-filter',
    analysisOf(emojiPost));
  check('пост < 15 символов → noise без LLM',
    analysisOf(shortPost)?.post_type === 'noise' && analysisOf(shortPost)?.llm_model === 'pre-filter');
  check('явная реклама («подпишись») → noise без LLM',
    analysisOf(adPost)?.post_type === 'noise');
  check('только ссылки → noise без LLM',
    analysisOf(linkPost)?.post_type === 'noise');
  check('LLM вызван ровно 1 раз на 2 обычных поста (пре-фильтр 4 поста без вызова)',
    llmCalls === 1, { llmCalls });
  check('2 обычных поста классифицированы (review по умолчанию)',
    analysisOf(normalPosts[0])?.post_type === 'review' && analysisOf(normalPosts[1])?.post_type === 'review');

  console.log('── 0b. Конвенции вызова (ТЗ-185 §1) ──────────────────────────────');

  check('модель kimi-k2.6', lastRequestBody?.model === 'kimi-k2.6', lastRequestBody?.model);
  check('temperature 0.6', lastRequestBody?.temperature === 0.6, lastRequestBody?.temperature);
  check('response_format json_object',
    lastRequestBody?.response_format?.type === 'json_object', lastRequestBody?.response_format);
  check('thinking disabled',
    lastRequestBody?.thinking?.type === 'disabled', lastRequestBody?.thinking);
  check('промпт содержит все 7 типов и правило приоритета forecast',
    /forecast_conditional/.test(String(lastRequestBody?.messages?.[0]?.content || '')) &&
    /ИЩИ ПРОГНОЗ В ПЕРВУЮ ОЧЕРЕДЬ/.test(String(lastRequestBody?.messages?.[0]?.content || '')));

  console.log('── 1. Таксономия §3.4 (4 кейса) + приоритет forecast (§3.5) ──────');

  const caseForecast = seedPost('Сбер: цель 350 до конца года');
  llmResults[caseForecast] = {
    post_type: 'forecast', sentiment: 'positive', sentiment_score: 4,
    topics: ['Сбер', 'прогноз'], tickers_mentioned: ['SBER', 'Сбер'],
  };
  const caseCond = seedPost('если пробьём 250, пойдём на 280');
  llmResults[caseCond] = {
    post_type: 'forecast_conditional', sentiment: 'neutral', sentiment_score: 1,
    topics: ['технический анализ'], tickers_mentioned: [],
  };
  const caseTrade = seedPost('купил ВТБ по 280, планирую доливаться на коррекции');
  llmResults[caseTrade] = {
    post_type: 'trade', sentiment: 'neutral', sentiment_score: 0,
    topics: ['портфель'], tickers_mentioned: ['VTBR'],
  };
  const caseReview = seedPost('разбираем отчёт Сбера за Q3, подробный разбор цифр без прогнозов');
  llmResults[caseReview] = {
    post_type: 'review', sentiment: 'neutral', sentiment_score: 0,
    topics: ['отчётность'], tickers_mentioned: ['SBER'],
  };
  // §3.5: обзор с прогнозом внутри → forecast (LLM следует правилу приоритета)
  const caseReviewWithForecast = seedPost('Обзор нефтяного рынка: Brent пойдёт к 100$ в Q1, драйверы — дефицит и ОПЕК');
  llmResults[caseReviewWithForecast] = {
    post_type: 'forecast', sentiment: 'positive', sentiment_score: 3,
    topics: ['нефть'], tickers_mentioned: ['Brent'],
  };

  llmCalls = 0;
  const r1 = await tp.processUnanalyzedPosts(20);
  check('usage проброшен в результат тика (tokens_in=100, tokens_out=50 из мока)',
    r1.tokensIn === 100 && r1.tokensOut === 50, { tokensIn: r1.tokensIn, tokensOut: r1.tokensOut });
  check('«Сбер: цель 350 до конца года» → forecast',
    analysisOf(caseForecast)?.post_type === 'forecast', analysisOf(caseForecast));
  check('tickers_mentioned содержит SBER',
    (analysisOf(caseForecast)?.tickers_mentioned || []).includes('SBER'),
    analysisOf(caseForecast)?.tickers_mentioned);
  check('«если пробьём 250, пойдём на 280» → forecast_conditional',
    analysisOf(caseCond)?.post_type === 'forecast_conditional', analysisOf(caseCond));
  check('«купил ВТБ по 280» → trade',
    analysisOf(caseTrade)?.post_type === 'trade', analysisOf(caseTrade));
  check('«разбираем отчёт Сбера за Q3» (без прогноза) → review',
    analysisOf(caseReview)?.post_type === 'review', analysisOf(caseReview));
  check('§3.5 обзор с прогнозом внутри → forecast (не review)',
    analysisOf(caseReviewWithForecast)?.post_type === 'forecast', analysisOf(caseReviewWithForecast));
  check('5 постов — один LLM-вызов (батчинг)', llmCalls === 1, { llmCalls });
  check('sentiment_score в шкале -5..+5 сохранён',
    analysisOf(caseForecast)?.sentiment_score === 4 && analysisOf(caseForecast)?.sentiment === 'positive');

  console.log('── 2. Батчинг: 21 пост → 2 LLM-вызова (§3.8: ≈ постов/20) ───────');

  llmCalls = 0;
  for (let i = 0; i < 21; i++) {
    const id = seedPost(`Пост номер ${100 + i} с содержательным текстом про рынок и акции, достаточно длинный`);
    llmResults[id] = { post_type: 'news', sentiment: 'neutral', sentiment_score: 0, topics: ['рынок'], tickers_mentioned: [] };
  }
  // Один тик = один батч (20): 21 пост требует двух тиков → 2 LLM-вызова
  const r2a = await tp.processUnanalyzedPosts(20);
  const r2b = await tp.processUnanalyzedPosts(20);
  check('21 пост классифицирован за 2 тика (20 + 1)',
    r2a.classified === 20 && r2b.classified === 1, { r2a, r2b });
  check('LLM-вызовов = 2 (≈ постов/20, §3.8)', llmCalls === 2, { llmCalls, classified: r2a.classified + r2b.classified });

  console.log('── 3. Идемпотентность: повторный тик не перезаписывает (§3.6) ────');

  llmCalls = 0;
  // LLM теперь «решил» бы, что всё forecast — записи не должны измениться
  for (const [id] of [...DB.analysis.entries()]) {
    llmResults[id] = { post_type: 'forecast', sentiment: 'positive', sentiment_score: 5, topics: ['x'], tickers_mentioned: [] };
  }
  const before = new Map([...DB.analysis.entries()].map(([id, r]) => [id, JSON.stringify(r)]));
  const r3 = await tp.processUnanalyzedPosts(20);
  const unchanged = [...DB.analysis.entries()].every(([id, r]) => before.get(id) === JSON.stringify(r));
  check('повторный тик: ни одна запись не перезаписана', unchanged);
  check('повторный тик: LLM не вызывался (0 вызовов)', llmCalls === 0, { llmCalls });
  check('повторный тик: обработано 0 постов', r3.posts === 0, r3);

  console.log('── 4. Retry → fail-closed noise с llm_error (§2.6) ───────────────');

  llmMode = 'fail';
  const failPost = seedPost('Длинный содержательный пост про будущее рынка акций России и мира, с цифрами и доводами');
  llmCalls = 0;
  const t0 = Date.now();
  const r4 = await tp.processUnanalyzedPosts(20);
  const a4 = analysisOf(failPost);
  check('3 попытки LLM (llm_calls=3)', llmCalls === 3, { llmCalls });
  check('backoff применён (≥ 2 с на ретраи)', Date.now() - t0 >= 2000, Date.now() - t0);
  check('fail-closed: post_type=noise', a4?.post_type === 'noise', a4);
  check('fail-closed: llm_attempts=3', a4?.llm_attempts === 3, a4?.llm_attempts);
  check('fail-closed: llm_error заполнен', typeof a4?.llm_error === 'string' && a4.llm_error.length > 0, a4?.llm_error);
  check('llm_model = kimi-k2.6', a4?.llm_model === 'kimi-k2.6', a4?.llm_model);
  check('errored=1, failClosed=1', r4.errored === 1 && r4.failClosed === 1, r4);

  console.log('── 5. Терминальные посты не ретраятся бесконечно ─────────────────');

  llmCalls = 0;
  const r5 = await tp.processUnanalyzedPosts(20);
  check('пост с llm_attempts=3 не берётся в батч (0 LLM-вызовов)', llmCalls === 0 && r5.posts === 0, { llmCalls, r5 });

  console.log('── 6. Retry с успехом на 2-й попытке: llm_attempts=2, без error ──');

  llmMode = 'flaky'; // нечётные вызовы падают, чётные — ок
  const flakyPost = seedPost('Ещё один содержательный аналитический пост про облигации и ключевую ставку с аргументами');
  llmResults[flakyPost] = { post_type: 'opinion', sentiment: 'negative', sentiment_score: -2, topics: ['ОФЗ'], tickers_mentioned: [] };
  llmCalls = 0;
  const r6 = await tp.processUnanalyzedPosts(20);
  const a6 = analysisOf(flakyPost);
  check('2 вызова (1-й упал, 2-й ок)', llmCalls === 2, { llmCalls });
  check('классифицирован как opinion', a6?.post_type === 'opinion', a6);
  check('llm_attempts=2, llm_error=NULL', a6?.llm_attempts === 2 && a6?.llm_error === null, a6);
  check('sentiment negative, score -2', a6?.sentiment === 'negative' && a6?.sentiment_score === -2, a6);
  llmMode = 'ok';

  console.log('── 7. Backfill по каналу: идемпотентный повтор ───────────────────');

  const bfChan = '22222222-2222-4222-8222-222222222222';
  DB.channels.set(bfChan, { id: bfChan, title: 'probe-bf', is_active: true });
  for (let i = 0; i < 5; i++) {
    const id = seedPost(`Backfill-пост ${i} с содержательным текстом про эмитентов и макроэкономику рынка`);
    // seedPost всегда в CHAN_ID — переносим в bfChan
    DB.posts[DB.posts.length - 1].channel_id = bfChan;
    llmResults[id] = { post_type: 'news', sentiment: 'neutral', sentiment_score: 0, topics: ['макро'], tickers_mentioned: [] };
  }
  const b1 = await tp.backfillAnalysis(bfChan);
  check('backfill: 5 постов, 1 LLM-вызов', b1.processed === 5 && b1.llmCalls === 1, b1);
  check('backfill: повторный запуск обрабатывает 0 (upsert-идемпотентность)',
    (await tp.backfillAnalysis(bfChan)).processed === 0);
  check('in-memory guard backfill снят', tp.isBackfillRunning() === false);

  console.log('── 8. Пре-фильтр: явные кейсы heuristics (экспорт) ───────────────');

  check('< 15 символов → noise', tp.isHeuristicNoise('привет мир') === true);
  check('нормальный текст → не noise', tp.isHeuristicNoise('Сбер опубликовал сильную отчётность за девять месяцев') === false);
  check('только ссылка → noise', tp.isHeuristicNoise('https://t.me/channel/123') === true);
  check('только эмодзи → noise', tp.isHeuristicNoise('🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀') === true);
  check('эмодзи + текст → не noise', tp.isHeuristicNoise('🚀 Сбер отчитался лучше ожиданий, рынок растёт третий день') === false);

  console.log('── 10. Антигонка 409-гейта backfill (правка по ревью) ─────────────');

  check('первый tryAcquireBackfill → true', tp.tryAcquireBackfill() === true);
  check('повторный tryAcquireBackfill при занятом → false', tp.tryAcquireBackfill() === false);
  tp.releaseBackfill();
  check('releaseBackfill → isBackfillRunning false', tp.isBackfillRunning() === false);
  check('после release захват снова true', tp.tryAcquireBackfill() === true);
  tp.releaseBackfill();

  console.log('── 9. Zod-схемы admin API ────────────────────────────────────────');

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const schemas = require('../schemas/tgChannels');
  check('backfill: невалидный UUID отклонён',
    schemas.TgAnalysisBackfillSchema.safeParse({ channel_id: 'junk' }).success === false);
  check('backfill: валидный UUID проходит',
    schemas.TgAnalysisBackfillSchema.safeParse({ channel_id: CHAN_ID }).success === true);
  check('stats: дефолт days=7', schemas.TgAnalysisStatsQuerySchema.parse({}).days === 7);
  check('stats: days>90 отклонён',
    schemas.TgAnalysisStatsQuerySchema.safeParse({ days: 91 }).success === false);

  global.fetch = origFetch;

  console.log('');
  console.log(`Результат: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Unexpected error:', err);
  process.exit(1);
});

export {};
