/**
 * =============================================================================
 * PULSE — ТЗ-294: сборщик «Мнения» (отдельная БД pulse_opinions) — юнит-тест
 * =============================================================================
 *
 * Критерии ТЗ-294 §8 + Дополнения v1.2, покрытые без docker-PG:
 *   3.   Дедуп: повторный тик → 0 дублей; ОБЕ ветки (external_id и content_hash).
 *   4.   Immutable: текст изменился → text не тронут, edited_text заполнен.
 *   v1.2 In-process guard: предыдущий тик работает → тик пропущен.
 *   v1.2 Circuit breaker: 5 полных провалов → пауза + notifyAdminsSystemAlert;
 *        после паузы контура — resume; успешный тик сбрасывает стрик.
 *   v1.2 Бэкофф фида: ошибка → пауза 30с → 60с (экспонента, max 5 мин),
 *        успех очищает бэкофф.
 *   M1.  Парсинг DATABASE_URL: poolOpinions с именем БД pulse_opinions,
 *        max 5, application_name 'pulse-opinions'.
 *   Маршрутизация: oquery → poolOpinions; cron_log/cron_lock — через основной
 *        пул (query), не через oquery.
 *
 * 'pg' подменяется фейком через Module._load (паттерн tgIngest.tz184/dbPools.
 * tz289); './cron' — стабом (локи всегда acquired, имена записываются);
 * './adminAlerts' — стабом (алерты собираются в массив). fetch мокается по URL.
 *
 * Запуск: npx ts-node src/tests/opinionIngest.tz294.test.ts
 */

// ─── Env ДО любых require ───────────────────────────────────────────────────
process.env.USE_SQLITE = 'false';
process.env.DATABASE_URL = 'postgres://pulse:secret@localhost:5432/pulse_tz294';
process.env.JWT_SECRET = 'tz294-test-secret';

// ─── Тестовые фиды ──────────────────────────────────────────────────────────

const FEED_V1 = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>Test Opinion channel</title>
<item>
  <title>post 100</title>
  <link>https://t.me/opinionchan/100</link>
  <guid>guid-100</guid>
  <pubDate>Sun, 28 Dec 2026 10:00:00 +0300</pubDate>
  <description><![CDATA[Покупайте <b>SBER</b>!​ Мнение брокера.]]></description>
</item>
<item>
  <title>post 200</title>
  <link>https://t.me/opinionchan/200</link>
  <guid>guid-200</guid>
  <pubDate>Sun, 28 Dec 2026 11:00:00 +0300</pubDate>
  <description><![CDATA[Второй пост без изменений.]]></description>
</item>
</channel></rss>`;

// Тот же t.me-id (100), текст изменён — «пост отредактирован в TG»
const FEED_V1_EDITED = FEED_V1.replace('Покупайте <b>SBER</b>!​ Мнение брокера.', 'Продали <b>SBER</b>. Разворот мнения.');

// Новый guid, НО тот же текст поста 100 → дедуп по content_hash (ветка 2)
const FEED_V1_NEW_GUID = FEED_V1.replace('<guid>guid-100</guid>', '<guid>guid-100-reposted</guid>');

// ─── In-memory БД + лог запросов с меткой пула ──────────────────────────────

const DB = {
  channels: new Map<string, any>(),
  posts: [] as any[],
  cronLogs: [] as any[],
};
const QUERIES: Array<{ poolIdx: number; text: string; params?: any[] }> = [];
const ALERTS: string[] = [];
const LOCKS: string[] = [];

class FakePool {
  static instances: FakePool[] = [];
  idx: number;
  options: any;

  on(_event: string, _cb: (...args: any[]) => void): void {}
  totalCount = 0; idleCount = 0; waitingCount = 0;

  constructor(options: any) {
    this.options = options;
    this.idx = FakePool.instances.length;
    FakePool.instances.push(this);
  }

  query(text: string, params?: any[]) {
    QUERIES.push({ poolIdx: this.idx, text, params });
    const p = params || [];

    // syncChannel: загрузка канала
    if (/SELECT id, rss_url, is_active FROM opinion_channels WHERE id = \$1/.test(text)) {
      const ch = DB.channels.get(String(p[0]));
      return Promise.resolve({ rows: ch ? [ch] : [], rowCount: ch ? 1 : 0 });
    }
    // syncAllActive: активные каналы
    if (/SELECT id FROM opinion_channels WHERE is_active = \$1/.test(text)) {
      return Promise.resolve({ rows: [...DB.channels.values()].filter((c) => c.is_active === true), rowCount: 0 });
    }
    // healthcheck
    if (/SELECT id, title, is_active, last_fetch_at, last_post_at, last_error, error_streak FROM opinion_channels ORDER BY/.test(text)) {
      return Promise.resolve({ rows: [...DB.channels.values()], rowCount: 0 });
    }
    // Дедуп контур 1: по external_id
    if (/SELECT id, content_hash FROM opinion_posts WHERE channel_id = \$1 AND external_id = \$2/.test(text)) {
      const rows = DB.posts.filter((x) => x.channel_id === p[0] && x.external_id === p[1]);
      return Promise.resolve({ rows, rowCount: rows.length });
    }
    // Дедуп контур 2: по content_hash
    if (/SELECT id FROM opinion_posts WHERE channel_id = \$1 AND content_hash = \$2/.test(text)) {
      const rows = DB.posts.filter((x) => x.channel_id === p[0] && x.content_hash === p[1]);
      return Promise.resolve({ rows, rowCount: rows.length });
    }
    if (/^INSERT INTO opinion_posts/.test(text)) {
      DB.posts.push({
        id: `op-post-${DB.posts.length + 1}`,
        channel_id: p[0],
        external_id: p[1],
        content_hash: p[2],
        text: p[3],
        posted_at: p[4],
        permalink: p[5],
        edited_text: null,
        edit_detected_at: null,
      });
      return Promise.resolve({ rows: [], rowCount: 1 });
    }
    if (/^UPDATE opinion_posts SET edited_text/.test(text)) {
      const post = DB.posts.find((x) => x.id === p[1]);
      if (post) {
        post.edited_text = p[0];
        post.edit_detected_at = new Date().toISOString();
      }
      return Promise.resolve({ rows: [], rowCount: 1 });
    }
    if (/^UPDATE opinion_channels SET last_error/.test(text)) {
      const ch = DB.channels.get(String(p[2]));
      if (ch) {
        ch.last_error = p[0];
        ch.error_streak = p[1];
      }
      return Promise.resolve({ rows: [], rowCount: 1 });
    }
    if (/^UPDATE opinion_channels SET last_fetch_at/.test(text)) {
      const withPost = /last_post_at = \$1/.test(text);
      const chId = String(withPost ? p[1] : p[0]);
      const ch = DB.channels.get(chId);
      if (ch) {
        ch.last_fetch_at = new Date().toISOString();
        ch.last_error = null;
        ch.error_streak = 0;
        if (withPost) ch.last_post_at = p[0];
      }
      return Promise.resolve({ rows: [], rowCount: 1 });
    }
    // cron_log — только через основной пул (query → bg-пул, idx 1)
    if (/^INSERT INTO cron_log/.test(text)) {
      const id = DB.cronLogs.length + 1;
      DB.cronLogs.push({ id, poolIdx: this.idx, task_name: p[0], status: 'running' });
      return Promise.resolve({ rows: [{ id }], rowCount: 1 });
    }
    if (/^UPDATE cron_log/.test(text)) {
      return Promise.resolve({ rows: [], rowCount: 1 });
    }
    if (text === 'SHOW statement_timeout') {
      return Promise.resolve({ rows: [{ statement_timeout: '30s' }], rowCount: 1 });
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
  acquireCronLock: async (name: string) => { LOCKS.push(name); return true; },
  releaseCronLock: async (name: string) => { LOCKS.push(`release:${name}`); },
};
const adminAlertsStub = {
  notifyAdminsSystemAlert: async (text: string) => { ALERTS.push(text); },
};
Module._load = function (request: string, parent: any, isMain: boolean) {
  if (request === 'pg') return fakePg;
  // opinionRssFetcher тянет локи из './cron' — тяжёлый граф тут не нужен
  if (request === './cron') return cronStub;
  // circuit breaker шлёт системный алерт — собираем вместо реальной отправки
  if (request === './adminAlerts') return adminAlertsStub;
  // @ts-ignore — сохраняем исходную сигнатуру
  return origLoad.apply(this, arguments);
};

// ─── Мок fetch по URL ───────────────────────────────────────────────────────

const FEEDS: Record<string, { status: number; body: string }> = {};

const origFetch = global.fetch;
global.fetch = (async (url: any) => {
  const feed = FEEDS[String(url)];
  if (!feed) {
    return { ok: false, status: 404, text: async () => '' } as any;
  }
  return {
    ok: feed.status >= 200 && feed.status < 300,
    status: feed.status,
    text: async () => feed.body,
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
const CHAN_BROKEN = '22222222-2222-4222-8222-222222222222';

function seedChannel(id: string, rssUrl: string): void {
  DB.channels.set(id, {
    id,
    rss_url: rssUrl,
    title: 'Test opinion channel',
    is_active: true,
    last_fetch_at: null,
    last_post_at: null,
    last_error: null,
    error_streak: 0,
  });
}

async function main() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const db = require('../config/db');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const op = require('../services/opinionRssFetcher');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const schemas = require('../schemas/opinionChannels');

  console.log('── 0. M1: poolOpinions из DATABASE_URL + маршрутизация oquery ─────');

  check('создано три пула (web/bg/opinions)', FakePool.instances.length === 3, FakePool.instances.length);
  const opinionsPool = FakePool.instances[2];
  const bgPool = FakePool.instances[1];
  check(`opinions: max=5`, opinionsPool.options.max === 5, opinionsPool.options.max);
  check(`opinions: application_name='pulse-opinions'`,
    opinionsPool.options.application_name === 'pulse-opinions', opinionsPool.options.application_name);
  check('M1: DATABASE_URL парсится, имя БД подменено на pulse_opinions',
    typeof opinionsPool.options.connectionString === 'string' &&
    opinionsPool.options.connectionString.startsWith('postgres://pulse:secret@localhost:5432/') &&
    opinionsPool.options.connectionString.endsWith('/pulse_opinions'),
    opinionsPool.options.connectionString);
  check('M1: localhost → ssl=false', opinionsPool.options.ssl === false, opinionsPool.options.ssl);

  QUERIES.length = 0;
  await db.oquery('SELECT 21');
  await db.query('SELECT 22');
  check('oquery → poolOpinions (idx 2)',
    QUERIES.some((q) => q.poolIdx === 2 && q.text === 'SELECT 21') &&
    !QUERIES.some((q) => q.poolIdx !== 2 && q.text === 'SELECT 21'));
  check('query → основной пул (bg, idx 1), не oquery',
    QUERIES.some((q) => q.poolIdx === 1 && q.text === 'SELECT 22') &&
    !QUERIES.some((q) => q.poolIdx === 2 && q.text === 'SELECT 22'));

  console.log('── 1. Парсинг фида: t.me-ссылка, guid-fallback, нормализация ──────');

  const items = op.parseOpinionFeedItems(FEED_V1);
  check('два item распарсилось', items.length === 2, items.length);
  check('t.me-link → external_id = message_id, permalink',
    items[0].external_id === '100' && items[0].permalink === 'https://t.me/opinionchan/100', items[0]);
  check('текст нормализован: HTML-теги и zero-width вырезаны',
    items[0].text === 'Покупайте SBER! Мнение брокера.', items[0].text);
  check('content_hash = MD5 текста', /^[0-9a-f]{32}$/.test(items[0].content_hash));
  check('posted_at из pubDate (+0300) парсится в UTC',
    items[0].posted_at.toISOString() === '2026-12-28T07:00:00.000Z', items[0].posted_at.toISOString());

  const guidFallback = op.resolveExternalId('https://example.com/feed-item', 'stable-guid-1');
  check('guid-fallback: external_id = guid, permalink = NULL',
    guidFallback.external_id === 'stable-guid-1' && guidFallback.permalink === null, guidFallback);

  console.log('── 2. Дедуп ветка 1 (external_id): повторный тик → 0 дублей ──────');

  seedChannel(CHAN_ID, 'https://tgparsere.test/feed/opinionchan');
  FEEDS['https://tgparsere.test/feed/opinionchan'] = { status: 200, body: FEED_V1 };

  const r1 = await op.syncChannel(CHAN_ID);
  check('первый тик: сохранено 2 поста', r1.saved === 2, r1);
  check('в архиве мнений 2 поста', DB.posts.length === 2, DB.posts.length);
  check('error_streak в БД сброшен (0), last_fetch_at выставлен',
    DB.channels.get(CHAN_ID).error_streak === 0 && DB.channels.get(CHAN_ID).last_fetch_at !== null);

  const r2 = await op.syncChannel(CHAN_ID);
  check('повторный тик: saved = 0 (дедуп external_id)', r2.saved === 0, r2);
  check('дублей в архиве нет', DB.posts.length === 2, DB.posts.length);

  console.log('── 3. Дедуп ветка 2 (content_hash): нестабильный guid ────────────');

  FEEDS['https://tgparsere.test/feed/opinionchan'] = { status: 200, body: FEED_V1_NEW_GUID };
  const r3 = await op.syncChannel(CHAN_ID);
  check('новый guid + тот же текст → saved = 0 (дедуп content_hash)', r3.saved === 0, r3);
  check('дублей нет (архив всё ещё 2 поста)', DB.posts.length === 2, DB.posts.length);

  console.log('── 4. Immutable: правка поста → edited_text, text не тронут ──────');

  FEEDS['https://tgparsere.test/feed/opinionchan'] = { status: 200, body: FEED_V1_EDITED };
  const r4 = await op.syncChannel(CHAN_ID);
  check('редактура обнаружена: edited = 1, saved = 0', r4.edited === 1 && r4.saved === 0, r4);
  const post100 = DB.posts.find((x) => x.external_id === '100');
  check('text — первая версия, НЕ изменился',
    post100.text === 'Покупайте SBER! Мнение брокера.', post100.text);
  check('edited_text — новая версия',
    post100.edited_text === 'Продали SBER. Разворот мнения.', post100.edited_text);
  check('edit_detected_at выставлен', post100.edit_detected_at !== null);

  console.log('── 5. Error-streak + экспоненциальный бэкофф фида ────────────────');

  let fakeNow = 1_000_000_000_000;
  op.__setNowForTests(() => fakeNow);
  op.__resetBreakerForTests();

  seedChannel(CHAN_BROKEN, 'https://tgparsere.test/feed/opbroken');
  FEEDS['https://tgparsere.test/feed/opbroken'] = { status: 404, body: '' };

  await op.syncChannel(CHAN_BROKEN);
  check('после 1-й ошибки: error_streak = 1 (БД), last_error = HTTP 404',
    DB.channels.get(CHAN_BROKEN).error_streak === 1 && DB.channels.get(CHAN_BROKEN).last_error === 'HTTP 404');
  check('бэкофф: fails=1, окно 30с',
    (() => { const b = op.getFeedBackoff(CHAN_BROKEN); return !!b && b.fails === 1 && b.nextAtMs - fakeNow === 30_000; })());

  const skipped = await op.syncChannel(CHAN_BROKEN);
  check('в окне бэкоффа → skipped, повторного фетча нет (streak всё ещё 1)',
    skipped.skipped === true && DB.channels.get(CHAN_BROKEN).error_streak === 1, skipped);

  fakeNow += 31_000;
  await op.syncChannel(CHAN_BROKEN);
  check('после окна: ошибка записана, streak = 2, бэкофф удвоился (60с)',
    (() => {
      const b = op.getFeedBackoff(CHAN_BROKEN);
      return DB.channels.get(CHAN_BROKEN).error_streak === 2 && !!b && b.fails === 2 && b.nextAtMs - fakeNow === 60_000;
    })());

  // успех очищает бэкофф и стрик (проматываем часы за окно бэкоффа)
  fakeNow += 61_000;
  FEEDS['https://tgparsere.test/feed/opbroken'] = { status: 200, body: FEED_V1 };
  await op.syncChannel(CHAN_BROKEN);
  check('успешный тик: бэкофф очищен, error_streak = 0',
    op.getFeedBackoff(CHAN_BROKEN) === undefined && DB.channels.get(CHAN_BROKEN).error_streak === 0);
  FEEDS['https://tgparsere.test/feed/opbroken'] = { status: 404, body: '' };
  op.__resetBreakerForTests();
  DB.channels.get(CHAN_BROKEN).error_streak = 0;

  console.log('── 6. In-process guard: предыдущий тик работает → пропуск ───────');

  const cronLogsBefore = DB.cronLogs.length;
  op.__forceGuardForTests(true);
  const guarded = await op.syncAllActive();
  check('guard: тик пропущен, channels = 0', guarded.channels === 0 && guarded.saved === 0, guarded);
  check('guard: cron_log не тронут, лок не брался',
    DB.cronLogs.length === cronLogsBefore && !LOCKS.includes('tg_opinion_ingest'));
  op.__forceGuardForTests(false);

  console.log('── 7. Circuit breaker: 5 провалов → пауза + алерт → resume ──────');

  DB.channels.get(CHAN_ID).is_active = false; // оставляем только сломанный
  ALERTS.length = 0;
  LOCKS.length = 0;

  for (let i = 0; i < 5; i++) {
    await op.syncAllActive();
  }
  check('после 5 полных провалов: breaker на паузе (15–30 мин)',
    (() => { const s = op.getCircuitBreakerState(); return s.paused && s.pausedUntil - fakeNow >= 15 * 60_000 && s.pausedUntil - fakeNow <= 30 * 60_000; })());
  check('системный алерт отправлен (notifyAdminsSystemAlert)',
    ALERTS.length === 1 && ALERTS[0].includes('tg_opinion_ingest'), ALERTS);

  const pausedTick = await op.syncAllActive();
  const dbStreakBeforePause = DB.channels.get(CHAN_BROKEN).error_streak;
  check('на паузе: тик пропускается, каналы не трогаются (error_streak не растёт)',
    pausedTick.channels === 0 && DB.channels.get(CHAN_BROKEN).error_streak === dbStreakBeforePause,
    { tick: pausedTick, streak: DB.channels.get(CHAN_BROKEN).error_streak, before: dbStreakBeforePause });

  fakeNow += 20 * 60_000 + 1; // пауза 20 мин истекла
  check('после паузы: paused = false', op.getCircuitBreakerState().paused === false);
  await op.syncAllActive();
  check('resume: сломанный фид копит стрик заново (streak breaker = 1)',
    op.getCircuitBreakerState().streak === 1, op.getCircuitBreakerState());
  check('алерт всё ещё один (повторный только после новой серии из 5)',
    ALERTS.length === 1, ALERTS.length);

  fakeNow += 61_000; // за окно бэкоффа фида (60с после resume-ошибки), чтобы fetch случился
  FEEDS['https://tgparsere.test/feed/opbroken'] = { status: 200, body: FEED_V1 };
  await op.syncAllActive();
  check('успешный тик: стрик breaker сброшен',
    op.getCircuitBreakerState().streak === 0, op.getCircuitBreakerState());

  console.log('── 8. cron_lock/cron_log идут через ОСНОВНОЙ пул (v1.2) ─────────');

  check('CronLock брался именно под tg_opinion_ingest',
    LOCKS.includes('tg_opinion_ingest') && LOCKS.includes('release:tg_opinion_ingest'), LOCKS);
  const opCronLogs = DB.cronLogs.filter((l) => l.task_name === 'tg_opinion_ingest');
  check('cron_log: записи tg_opinion_ingest есть',
    opCronLogs.length >= 6, opCronLogs.length);
  check('cron_log записан через основной пул (bg, idx 1), НЕ через oquery',
    opCronLogs.every((l) => l.poolIdx === 1), opCronLogs.map((l) => l.poolIdx));

  console.log('── 9. healthcheck: error_streak из БД + флаги ────────────────────');

  DB.channels.get(CHAN_ID).is_active = true;
  const health = await op.healthcheck();
  check('healthcheck: оба канала на месте', health.channels.length === 2, health.channels.length);
  const brokenHealth = health.channels.find((c: any) => c.id === CHAN_BROKEN);
  check('healthcheck: error_streak канала = значению из БД (0 после успешного тика)',
    brokenHealth && brokenHealth.error_streak === DB.channels.get(CHAN_BROKEN).error_streak && brokenHealth.error_streak === 0,
    brokenHealth);

  console.log('── 10. Zod-схемы admin API (author_type с influencer) ───────────');

  check('create: influencer принят',
    schemas.CreateOpinionChannelSchema.safeParse({ rss_url: 'https://x/feed', title: 'T', author_type: 'influencer' }).success === true);
  check('create: невалидный author_type (expert) отклонён',
    schemas.CreateOpinionChannelSchema.safeParse({ rss_url: 'https://x/feed', title: 'T', author_type: 'expert' }).success === false);
  check('create: broker из стартового набора принят',
    schemas.CreateOpinionChannelSchema.safeParse({ rss_url: 'https://x/feed', title: 'T', author_type: 'broker' }).success === true);
  check('create: не-http URL отклонён',
    schemas.CreateOpinionChannelSchema.safeParse({ rss_url: 'ftp://x/feed', title: 'T', author_type: 'gov' }).success === false);
  check('update: пустое обновление отклонено',
    schemas.UpdateOpinionChannelSchema.safeParse({}).success === false);
  const q = schemas.OpinionPostsQuerySchema.parse({});
  check('posts query: дефолты limit=20 offset=0', q.limit === 20 && q.offset === 0, q);

  global.fetch = origFetch;
  op.__setNowForTests(null);

  console.log('');
  console.log(`Результат: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Unexpected error:', err);
  process.exit(1);
});

export {};
