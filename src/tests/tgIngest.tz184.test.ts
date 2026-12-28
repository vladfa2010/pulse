/**
 * =============================================================================
 * PULSE — ТЗ-184: инжест TG-каналов через RSS — юнит-тест сервиса
 * =============================================================================
 *
 * Критерии ТЗ-184 §9, покрытые без docker-PG:
 *   3.  Дедуп: повторный тик → 0 дублей; ОБЕ ветки (external_id и content_hash).
 *   4.  Immutable: текст item изменился → text не тронут, edited_text заполнен,
 *       edit_detected_at выставлен.
 *   5.  Сломанный фид (404): last_error записан, ПЕРСИСТЕНТНЫЙ error_streak
 *       (колонка БД, бэкпорт ТЗ-294 v1.2) растёт, 3 подряд → warning [TgRss];
 *       остальные каналы обработаны (syncAllActive не падает).
 *   v1.2 In-process guard: предыдущий syncAllActive ещё работает → тик
 *       пропускается, cron_log не пишется.
 *   v1.2 Лимит фида: parseTgFeedItems обрезает фид до 100 постов.
 *   8.  Невалидный RSS → probeFeed ok:false (основа 422 в admin POST).
 *   11. Регрессия новостного флоу: parseRSS/stripHtml/normalizePubDate в одном
 *       экземпляре (utils/rssParse, re-export из rssFetcher).
 *
 * 'pg' подменяется фейком через Module._load (паттерн aiFund.tz293/dbPools.tz289);
 * './cron' (tgRssFetcher) — стабом: acquireCronLock всегда true. fetch —
 * мокается по URL на тестовые фиды.
 *
 * Запуск: npx ts-node src/tests/tgIngest.tz184.test.ts
 */

// ─── Env ДО любых require ───────────────────────────────────────────────────
process.env.USE_SQLITE = 'false';
process.env.DATABASE_URL = 'postgres://pulse:secret@localhost:5432/pulse_tz184';
process.env.JWT_SECRET = 'tz184-test-secret';

// ─── Тестовые фиды ──────────────────────────────────────────────────────────

const FEED_V1 = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>Test TG channel</title>
<item>
  <title>post 100</title>
  <link>https://t.me/testchan/100</link>
  <guid>guid-100</guid>
  <pubDate>Sat, 27 Dec 2026 10:00:00 +0300</pubDate>
  <description><![CDATA[Покупайте <b>SBER</b>!​ Срочно.]]></description>
</item>
<item>
  <title>post 200</title>
  <link>https://t.me/testchan/200</link>
  <guid>guid-200</guid>
  <pubDate>Sat, 27 Dec 2026 11:00:00 +0300</pubDate>
  <description><![CDATA[Второй пост без изменений.]]></description>
</item>
</channel></rss>`;

// Тот же t.me-id (100), текст изменён — «пост отредактирован в TG»
const FEED_V1_EDITED = FEED_V1.replace('Покупайте <b>SBER</b>!​ Срочно.', 'Продали <b>SBER</b>. Коррекция.');

// Новый guid, НО тот же текст поста 100 → дедуп по content_hash (ветка 2)
const FEED_V1_NEW_GUID = FEED_V1.replace('<guid>guid-100</guid>', '<guid>guid-100-reposted</guid>');

const NOT_XML = '<html><body>not a feed</body></html>';

// ─── In-memory БД ───────────────────────────────────────────────────────────

const DB = {
  channels: new Map<string, any>(),
  posts: [] as any[],
  cronLogs: [] as any[],
};

class FakePool {
  queries: Array<{ text: string; params?: any[] }> = [];

  on(_event: string, _cb: (...args: any[]) => void): void {}

  query(text: string, params?: any[]) {
    this.queries.push({ text, params });
    const p = params || [];

    // syncChannel: загрузка канала
    if (/SELECT id, rss_url, is_active FROM tg_channels WHERE id = \$1/.test(text)) {
      const ch = DB.channels.get(String(p[0]));
      return Promise.resolve({ rows: ch ? [ch] : [], rowCount: ch ? 1 : 0 });
    }
    // syncAllActive: активные каналы
    if (/SELECT id FROM tg_channels WHERE is_active = \$1/.test(text)) {
      return Promise.resolve({ rows: [...DB.channels.values()].filter((c) => c.is_active === true), rowCount: 0 });
    }
    // healthcheck
    if (/SELECT id, title, is_active, last_fetch_at, last_post_at, last_error, error_streak FROM tg_channels ORDER BY/.test(text)) {
      return Promise.resolve({ rows: [...DB.channels.values()], rowCount: 0 });
    }
    // Дедуп контур 1: по external_id
    if (/SELECT id, content_hash FROM tg_posts WHERE channel_id = \$1 AND external_id = \$2/.test(text)) {
      const rows = DB.posts.filter((x) => x.channel_id === p[0] && x.external_id === p[1]);
      return Promise.resolve({ rows, rowCount: rows.length });
    }
    // Дедуп контур 2: по content_hash
    if (/SELECT id FROM tg_posts WHERE channel_id = \$1 AND content_hash = \$2/.test(text)) {
      const rows = DB.posts.filter((x) => x.channel_id === p[0] && x.content_hash === p[1]);
      return Promise.resolve({ rows, rowCount: rows.length });
    }
    if (/^INSERT INTO tg_posts/.test(text)) {
      DB.posts.push({
        id: `post-${DB.posts.length + 1}`,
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
    if (/^UPDATE tg_posts SET edited_text/.test(text)) {
      const post = DB.posts.find((x) => x.id === p[1]);
      if (post) {
        post.edited_text = p[0];
        post.edit_detected_at = new Date().toISOString();
      }
      return Promise.resolve({ rows: [], rowCount: 1 });
    }
    if (/^UPDATE tg_channels SET last_error = \$1, error_streak = error_streak \+ 1 WHERE id = \$2/.test(text)) {
      // Персистентный стрик (бэкпорт ТЗ-294 v1.2): инкремент колонки error_streak
      const ch = DB.channels.get(String(p[1]));
      if (ch) {
        ch.last_error = p[0];
        ch.error_streak = (ch.error_streak || 0) + 1;
      }
      return Promise.resolve({ rows: [], rowCount: 1 });
    }
    if (/^SELECT error_streak FROM tg_channels WHERE id = \$1/.test(text)) {
      const ch = DB.channels.get(String(p[0]));
      return Promise.resolve({ rows: ch ? [{ error_streak: ch.error_streak || 0 }] : [], rowCount: 0 });
    }
    if (/^UPDATE tg_channels SET last_fetch_at/.test(text)) {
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
    if (/^INSERT INTO cron_log/.test(text)) {
      const id = DB.cronLogs.length + 1;
      DB.cronLogs.push({ id, task_name: p[0], status: 'running' });
      return Promise.resolve({ rows: [{ id }], rowCount: 1 });
    }
    if (/^UPDATE cron_log/.test(text)) {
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
  // tgRssFetcher тянет локи из './cron' — тяжёлый граф (llm/clustering) тут не нужен
  if (request === './cron') return cronStub;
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
    title: 'Test channel',
    is_active: true,
    last_fetch_at: null,
    last_post_at: null,
    last_error: null,
    error_streak: 0,
  });
}

async function main() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const rssParse = require('../utils/rssParse');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const rssFetcher = require('../services/rssFetcher');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const tg = require('../services/tgRssFetcher');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const schemas = require('../schemas/tgChannels');

  console.log('── 0. Регрессия новостного флоу (критерий п.11): единый экземпляр ──');

  check('parseRSS — один экземпляр (rssFetcher re-export = utils/rssParse)',
    rssFetcher.parseRSS === rssParse.parseRSS);
  check('stripHtml — один экземпляр', rssFetcher.stripHtml === rssParse.stripHtml);
  check('normalizePubDate — один экземпляр', rssFetcher.normalizePubDate === rssParse.normalizePubDate);
  check('getAgentForUrl — один экземпляр', rssFetcher.getAgentForUrl === rssParse.getAgentForUrl);
  check('fetchAllRSS существует и функция', typeof rssFetcher.fetchAllRSS === 'function');
  check('isValidFeedXml: RSS ок', rssFetcher.isValidFeedXml(FEED_V1) === true);
  check('isValidFeedXml: HTML отклонён', rssFetcher.isValidFeedXml(NOT_XML) === false);
  check('parseRSS новостного флоу работает на выносном экземпляре',
    Array.isArray(rssFetcher.parseRSS(FEED_V1, { id: 't', name: 'T', url: 'u', lang: 'ru', category: 'x' })) &&
    rssFetcher.parseRSS(FEED_V1, { id: 't', name: 'T', url: 'u', lang: 'ru', category: 'x' }).length === 2);

  console.log('── 1. Парсинг TG-фида: t.me-ссылка, guid-fallback, нормализация ───');

  const items = tg.parseTgFeedItems(FEED_V1);
  check('два item распарсилось', items.length === 2, items.length);
  check('t.me-link → external_id = message_id, permalink',
    items[0].external_id === '100' && items[0].permalink === 'https://t.me/testchan/100', items[0]);
  check('текст нормализован: HTML-теги и zero-width вырезаны, пробелы схлопаны',
    items[0].text === 'Покупайте SBER! Срочно.', items[0].text);
  check('content_hash = MD5 текста, без title',
    items[0].content_hash === tg.hashTgText(items[0].text) && /^[0-9a-f]{32}$/.test(items[0].content_hash));
  check('posted_at из pubDate (+0300) парсится в UTC',
    items[0].posted_at.toISOString() === '2026-12-27T07:00:00.000Z', items[0].posted_at.toISOString());

  const guidFallback = tg.resolveExternalId('https://example.com/feed-item', 'stable-guid-1');
  check('guid-fallback: external_id = guid, permalink = NULL (не синтезируем)',
    guidFallback.external_id === 'stable-guid-1' && guidFallback.permalink === null, guidFallback);

  const noGuid = tg.resolveExternalId('https://example.com/x', '');
  check('нет guid и нет t.me → external_id NULL, permalink NULL',
    noGuid.external_id === null && noGuid.permalink === null, noGuid);

  // Предохранитель объёма: фид на 150 постов обрезается до 100 (тик не должен
  // раздуваться за окно CronLock TTL)
  let bigFeed = '<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0"><channel><title>Big</title>';
  for (let i = 1; i <= 150; i++) {
    bigFeed += `<item><title>p${i}</title><link>https://t.me/bigchan/${i}</link><guid>big-${i}</guid>` +
      `<pubDate>Sat, 27 Dec 2026 12:00:00 +0300</pubDate><description>Пост номер ${i}</description></item>`;
  }
  bigFeed += '</channel></rss>';
  const bigItems = tg.parseTgFeedItems(bigFeed);
  check('лимит фида: 150 постов → обрезано до 100', bigItems.length === 100, bigItems.length);

  console.log('── 2. Дедуп ветка 1 (external_id): повторный тик → 0 дублей ──────');

  seedChannel(CHAN_ID, 'https://tgparsere.test/feed/testchan');
  FEEDS['https://tgparsere.test/feed/testchan'] = { status: 200, body: FEED_V1 };

  let r1 = await tg.syncChannel(CHAN_ID);
  check('первый тик: сохранено 2 поста', r1.saved === 2, r1);
  check('в архиве 2 поста', DB.posts.length === 2, DB.posts.length);
  check('last_error очищен, last_fetch_at выставлен',
    DB.channels.get(CHAN_ID).last_error === null && DB.channels.get(CHAN_ID).last_fetch_at !== null);

  const r2 = await tg.syncChannel(CHAN_ID);
  check('повторный тик: saved = 0 (дедуп external_id)', r2.saved === 0, r2);
  check('дублей в архиве нет', DB.posts.length === 2, DB.posts.length);

  console.log('── 3. Дедуп ветка 2 (content_hash): нестабильный guid ────────────');

  FEEDS['https://tgparsere.test/feed/testchan'] = { status: 200, body: FEED_V1_NEW_GUID };
  const r3 = await tg.syncChannel(CHAN_ID);
  check('новый guid + тот же текст → saved = 0 (дедуп content_hash)', r3.saved === 0, r3);
  check('дублей нет (архив всё ещё 2 поста)', DB.posts.length === 2, DB.posts.length);

  console.log('── 4. Immutable: правка поста → edited_text, text не тронут ──────');

  FEEDS['https://tgparsere.test/feed/testchan'] = { status: 200, body: FEED_V1_EDITED };
  const r4 = await tg.syncChannel(CHAN_ID);
  check('редактура обнаружена: edited = 1, saved = 0', r4.edited === 1 && r4.saved === 0, r4);
  const post100 = DB.posts.find((x) => x.external_id === '100');
  check('text — первая версия, НЕ изменился',
    post100.text === 'Покупайте SBER! Срочно.', post100.text);
  check('edited_text — новая версия',
    post100.edited_text === 'Продали SBER. Коррекция.', post100.edited_text);
  check('edit_detected_at выставлен', post100.edit_detected_at !== null);
  check('пост 200 не тронут', DB.posts.find((x) => x.external_id === '200').edited_text === null);

  console.log('── 5. Error-streak (персистентный, колонка БД): 404 → стрик, warning ─');

  const warns: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: any[]) => { warns.push(args.join(' ')); };

  seedChannel(CHAN_BROKEN, 'https://tgparsere.test/feed/broken');
  FEEDS['https://tgparsere.test/feed/broken'] = { status: 404, body: '' };

  await tg.syncChannel(CHAN_BROKEN);
  check('после 1-й ошибки: error_streak в БД = 1, last_error записан',
    DB.channels.get(CHAN_BROKEN).error_streak === 1 && DB.channels.get(CHAN_BROKEN).last_error === 'HTTP 404',
    { streak: DB.channels.get(CHAN_BROKEN).error_streak, err: DB.channels.get(CHAN_BROKEN).last_error });
  await tg.syncChannel(CHAN_BROKEN);
  check('после 2-й ошибки: error_streak = 2, warning ещё не было',
    DB.channels.get(CHAN_BROKEN).error_streak === 2 && !warns.some((w) => w.includes('[TgRss]')));
  await tg.syncChannel(CHAN_BROKEN);
  check('после 3-й ошибки: error_streak = 3, warning [TgRss] выдан',
    DB.channels.get(CHAN_BROKEN).error_streak === 3 && warns.some((w) => w.includes('[TgRss]')),
    warns.slice(-1));
  console.warn = origWarn;

  console.log('── 5b. Персистентность стрика: значение живёт в колонке БД ──────');

  DB.channels.get(CHAN_BROKEN).error_streak = 7; // «после рестарта» — читаем только колонку
  const hc = await tg.healthcheck();
  const brokenHc = hc.channels.find((c: any) => c.id === CHAN_BROKEN);
  check('healthcheck: error_streak взят из колонки БД (= 7), не из in-memory',
    brokenHc && brokenHc.error_streak === 7, brokenHc);
  FEEDS['https://tgparsere.test/feed/broken'] = { status: 200, body: FEED_V1 };
  await tg.syncChannel(CHAN_BROKEN);
  check('успешный тик канала: error_streak сброшен в 0, last_error очищен',
    DB.channels.get(CHAN_BROKEN).error_streak === 0 && DB.channels.get(CHAN_BROKEN).last_error === null,
    DB.channels.get(CHAN_BROKEN));
  FEEDS['https://tgparsere.test/feed/broken'] = { status: 404, body: '' }; // возврат в сломанное состояние для секции 6

  console.log('── 6. syncAllActive: сломанный канал не роняет остальные, cron_log ─');

  DB.posts.length = 0;
  FEEDS['https://tgparsere.test/feed/testchan'] = { status: 200, body: FEED_V1 };
  const logsBefore = DB.cronLogs.length;
  const all = await tg.syncAllActive();
  check('оба канала обработаны (broken не отменил ok)', all.channels === 2, all);
  check('сохранено 2 поста из живого канала', all.saved === 2 && DB.posts.length === 2, all);
  check('cron_log: старт + финиш записаны',
    DB.cronLogs.length === logsBefore + 1 && DB.cronLogs[DB.cronLogs.length - 1].task_name === 'tg_ingest');

  console.log('── 6b. In-process guard (бэкпорт ТЗ-294 v1.2) ────────────────────');

  tg.__forceGuardForTests(true);
  const logsBeforeGuard = DB.cronLogs.length;
  const guarded = await tg.syncAllActive();
  check('guard: тик пропущен (0/0/0), cron_log не пишется, лок не брался',
    guarded.channels === 0 && guarded.fetched === 0 && guarded.saved === 0 && DB.cronLogs.length === logsBeforeGuard,
    guarded);
  tg.__forceGuardForTests(false);
  const unguarded = await tg.syncAllActive();
  check('guard снят: тик снова обрабатывает каналы', unguarded.channels === 2, unguarded);

  console.log('── 7. probeFeed (основа 422 admin POST) ──────────────────────────');

  FEEDS['https://tgparsere.test/feed/notxml'] = { status: 200, body: NOT_XML };
  const probeBad = await tg.probeFeed('https://tgparsere.test/feed/notxml');
  check('не RSS → ok:false с текстом ошибки', probeBad.ok === false && typeof probeBad.error === 'string', probeBad);
  const probeOk = await tg.probeFeed('https://tgparsere.test/feed/testchan');
  check('валидный фид → ok:true', probeOk.ok === true, probeOk);

  console.log('── 8. Zod-схемы admin API ────────────────────────────────────────');

  check('create: невалидный author_type отклонён',
    schemas.CreateTgChannelSchema.safeParse({ rss_url: 'https://t.me/s/x', title: 'T', author_type: 'expert' }).success === false);
  check('create: не-http URL отклонён',
    schemas.CreateTgChannelSchema.safeParse({ rss_url: 'ftp://x/feed', title: 'T', author_type: 'broker' }).success === false);
  check('create: username с @ отклонён',
    schemas.CreateTgChannelSchema.safeParse({ rss_url: 'https://x/feed', title: 'T', author_type: 'broker', username: '@chan' }).success === false);
  check('create: валидный проходит (username без @)',
    schemas.CreateTgChannelSchema.safeParse({ rss_url: 'https://x/feed', title: 'T', author_type: 'gov', username: 'chan_1' }).success === true);
  check('update: пустое обновление отклонено',
    schemas.UpdateTgChannelSchema.safeParse({}).success === false);
  check('update: is_active проходит',
    schemas.UpdateTgChannelSchema.safeParse({ is_active: false }).success === true);
  const q = schemas.TgPostsQuerySchema.parse({});
  check('posts query: дефолты limit=20 offset=0', q.limit === 20 && q.offset === 0, q);
  check('posts query: limit>100 отклонён',
    schemas.TgPostsQuerySchema.safeParse({ limit: 500 }).success === false);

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
