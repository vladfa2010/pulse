/**
 * =============================================================================
 * PULSE — ТЗ-295: хаб экспертов — юнит-тест роутера hub.ts
 * =============================================================================
 *
 * Покрывает критерии приёмки ТЗ-295 без docker-PG:
 *   3.  Без JWT → 401; author_type=broker и channel_id работают по отдельности
 *       и в комбинации; невалидный author_type → 400; невалидный channel_id → 400.
 *   2.  Лента: сортировка posted_at DESC; полей text/edited_text в ответе нет;
 *       permalink прозрачен (null остаётся null); edited из edit_detected_at;
 *       shape канала {id,title,username,author_type}.
 *   4.  Пагинация: offset 0 и 20 подряд → без пересечений и пропусков.
 *   5.  /channels: только is_active=true, у каждого author_type и
 *       post_count_30d — число.
 *   3'. type принимается и игнорируется (зарезервирован под ТЗ-185) → 200.
 *
 * 'pg' и '../config/db' подменяются фейком через Module._load (паттерн
 * tgIngest.tz184): экземпляр фейка один на процесс — hub.ts и authMiddleware
 * (touchPresence) ходят в один in-memory набор.
 *
 * ⚠️ Обрезка excerpt (LEFT/SUBSTR в SQL) здесь НЕ эмулируется — фейк отдаёт
 * текст как есть; ≤ 200 символов проверяется probe_tz295.sh на реальном PG.
 *
 * Запуск: npx ts-node --transpile-only src/tests/hub.tz295.test.ts
 */

// ─── Env ДО любых require ───────────────────────────────────────────────────
process.env.USE_SQLITE = 'false';
process.env.DATABASE_URL = 'postgres://pulse:secret@localhost:5432/pulse_tz295';
process.env.JWT_SECRET = 'tz295-test-secret';

// ─── In-memory БД ───────────────────────────────────────────────────────────

const LONG_TEXT = 'А'.repeat(500); // > 200 симв. — probe на реальном PG проверит обрезку

const CH_BROKER = {
  id: '11111111-1111-1111-1111-111111111111',
  title: 'БКС Мир инвестиций',
  username: 'bcs_invest',
  author_type: 'broker',
  is_active: true,
};
const CH_BLOGGER = {
  id: '22222222-2222-2222-2222-222222222222',
  title: 'Smart-Lab',
  username: 'smartlabnews',
  author_type: 'blogger',
  is_active: true,
};
const CH_INACTIVE = {
  id: '33333333-3333-3333-3333-333333333333',
  title: 'Архивный канал',
  username: null,
  author_type: 'company',
  is_active: false,
};

const DB = {
  channels: [CH_BROKER, CH_BLOGGER, CH_INACTIVE],
  posts: [] as any[],
};

// 30 постов: 20 брокер (с 12:00 по шагу 1 мин назад), 10 блогер; у первого
// брокерского — edit_detected_at, у второго — permalink NULL.
for (let i = 0; i < 30; i++) {
  const broker = i < 20;
  DB.posts.push({
    id: `post-${String(i).padStart(3, '0')}`,
    channel_id: broker ? CH_BROKER.id : CH_BLOGGER.id,
    posted_at: new Date(Date.UTC(2026, 11, 28, 12, 0) - i * 60_000).toISOString(),
    text: i === 0 ? LONG_TEXT : i === 5 ? '**Сбер:** цель [350 ₽](https://t.me/x/1) **до конца года**' : `Текст поста номер ${i}`,
    permalink: i === 1 ? null : `https://t.me/${broker ? 'bcs_invest' : 'smartlabnews'}/${1000 + i}`,
    edit_detected_at: i === 0 ? new Date().toISOString() : null,
  });
}

// ─── Подмена pg + ../config/db ──────────────────────────────────────────────

class FakePool {
  on(_e: string, _cb: (...a: any[]) => void): void {}
  query(_t: string, _p?: any[]): Promise<any> {
    return Promise.resolve({ rows: [], rowCount: 0 });
  }
  connect(): Promise<any> {
    return Promise.resolve({
      query: (_t: string, _p?: any[]) => Promise.resolve({ rows: [], rowCount: 0 }),
      release: () => {},
    });
  }
}

function fakeQuery(text: string, params: any[] = []): Promise<any> {
  // touchPresence (authMiddleware)
  if (/user_sessions/.test(text)) {
    return Promise.resolve({ rows: [], rowCount: 0 });
  }
  // GET /api/hub/feed: params [is_active, (channel_id)?, (author_type)?, limit, offset]
  if (/FROM opinion_posts p\s+JOIN opinion_channels c/.test(text)) {
    let idx = 1;
    const active = params[0];
    const channelId = text.includes('p.channel_id = $') ? params[idx++] : undefined;
    const authorType = text.includes('c.author_type = $') ? params[idx++] : undefined;
    const limit = Number(params[idx++]);
    const offset = Number(params[idx++]);

    let rows = DB.posts.filter((p) => {
      const ch = DB.channels.find((c) => c.id === p.channel_id)!;
      if (ch.is_active !== active) return false;
      if (channelId !== undefined && p.channel_id !== channelId) return false;
      if (authorType !== undefined && ch.author_type !== authorType) return false;
      return true;
    });
    rows = rows.slice().sort((a, b) => (a.posted_at < b.posted_at ? 1 : -1));
    rows = rows.slice(offset, offset + limit);
    const mapped = rows.map((p) => {
      const ch = DB.channels.find((c) => c.id === p.channel_id)!;
      return {
        id: p.id,
        posted_at: p.posted_at,
        excerpt: p.text, // LEFT/SUBSTR не эмулируется (см. шапку)
        permalink: p.permalink,
        edit_detected_at: p.edit_detected_at,
        channel_id: ch.id,
        title: ch.title,
        username: ch.username,
        author_type: ch.author_type,
      };
    });
    return Promise.resolve({ rows: mapped, rowCount: mapped.length });
  }
  // GET /api/hub/channels
  if (/FROM opinion_channels c\s+WHERE c\.is_active/.test(text)) {
    const active = params[0];
    const rows = DB.channels
      .filter((c) => c.is_active === active)
      .map((c) => ({
        id: c.id,
        title: c.title,
        username: c.username,
        author_type: c.author_type,
        post_count_30d: DB.posts.filter(
          (p) => p.channel_id === c.id && Date.now() - new Date(p.posted_at).getTime() < 30 * 86400_000,
        ).length,
      }));
    return Promise.resolve({ rows, rowCount: rows.length });
  }
  return Promise.resolve({ rows: [], rowCount: 0 });
}

const fakeDb = {
  query: fakeQuery,          // основной контур (не используется хабом)
  oquery: fakeQuery,         // контур «Мнения» (ТЗ-294) — его читает hub.ts
  getPoolMetrics: () => [],
  nowSql: () => 'NOW()',
};

// eslint-disable-next-line @typescript-eslint/no-var-requires
const Module = require('module');
const origLoad = Module._load;
Module._load = function (request: string, parent: any, isMain: boolean) {
  if (request === 'pg') return { Pool: FakePool };
  if (request === '../config/db' || request.endsWith('src/config/db')) return fakeDb;
  // @ts-ignore — сохраняем исходную сигнатуру
  return origLoad.apply(this, arguments);
};

// ─── Подъём приложения ──────────────────────────────────────────────────────

import express from 'express';
import jwt from 'jsonwebtoken';
import hubRoutes from '../routes/hub';

const app = express();
app.use(express.json());
app.use('/api/hub', hubRoutes);

const USER_JWT = jwt.sign({ userId: 'user-tz295', email: 'hub@test.local' }, process.env.JWT_SECRET!, {
  algorithm: 'HS256',
});

let passed = 0;
let failed = 0;
const ok = (n: string) => { passed++; console.log(`  PASS  ${n}`); };
const bad = (n: string, d?: any) => { failed++; console.log(`  FAIL  ${n}${d !== undefined ? ` — ${JSON.stringify(d)}` : ''}`); };

async function req(method: string, path: string, token?: string): Promise<{ status: number; data: any }> {
  const res = await fetch(`http://127.0.0.1:${PORT}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: token ? `Bearer ${token}` : '' },
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

const PORT = 32950;
const server = app.listen(PORT);

// ─── Сценарий ───────────────────────────────────────────────────────────────

async function main() {
  console.log('ТЗ-295: hub experts feed — unit test\n');

  // 1. Без JWT → 401
  const noAuth = await req('GET', '/api/hub/feed');
  noAuth.status === 401 ? ok('feed без JWT → 401') : bad('feed без JWT → 401', { status: noAuth.status });
  const noAuthCh = await req('GET', '/api/hub/channels');
  noAuthCh.status === 401 ? ok('channels без JWT → 401') : bad('channels без JWT → 401', { status: noAuthCh.status });

  // 2. Лента: shape, сортировка, отсутствие text/edited_text, permalink
  const feed = await req('GET', '/api/hub/feed?limit=50', USER_JWT);
  if (feed.status !== 200) bad('feed 200', feed);
  else {
    const posts = feed.data.posts;
    Array.isArray(posts) && posts.length === 30 ? ok('feed: 30 постов (limit=50)') : bad('feed: ожидалось 30 постов', { n: posts?.length });

    const sorted = posts.every((p: any, i: number) => i === 0 || posts[i - 1].posted_at >= p.posted_at);
    sorted ? ok('feed: сортировка posted_at DESC') : bad('feed: сортировка нарушена');

    const clean = posts.every(
      (p: any) =>
        p.text === undefined &&
        p.edited_text === undefined &&
        typeof p.excerpt === 'string' &&
        typeof p.edited === 'boolean' &&
        p.channel &&
        typeof p.channel.title === 'string' &&
        typeof p.channel.author_type === 'string',
    );
    clean ? ok('feed: shape карточки, полей text/edited_text нет') : bad('feed: shape карточки', posts[0]);

    // markdown-маркеры сняты с выжимки (бэклог 2026-12-30), содержимое сохранено
    const md = posts.find((p: any) => p.id === 'post-005');
    md && md.excerpt === 'Сбер: цель 350 ₽ до конца года'
      ? ok('feed: markdown-маркеры сняты (** и [текст](url)), текст сохранён')
      : bad('feed: очистка markdown', { excerpt: md?.excerpt });

    const editedOk = posts[0].edited === true && posts.slice(1).every((p: any) => p.edited === false);
    editedOk ? ok('feed: edited только у поста с edit_detected_at') : bad('feed: edited-флаг', posts[0]?.edited);

    const permalinkOk =
      posts[0].permalink === 'https://t.me/bcs_invest/1000' && posts[1].permalink === null;
    permalinkOk ? ok('feed: permalink прозрачен (null не синтезируется)') : bad('feed: permalink', { p0: posts[0]?.permalink, p1: posts[1]?.permalink });
  }

  // 3. Фильтры
  const byType = await req('GET', '/api/hub/feed?author_type=broker&limit=50', USER_JWT);
  byType.status === 200 && byType.data.posts.length === 20 &&
    byType.data.posts.every((p: any) => p.channel.author_type === 'broker')
    ? ok('фильтр author_type=broker (20 постов)')
    : bad('фильтр author_type=broker', { status: byType.status, n: byType.data?.posts?.length });

  const byChan = await req('GET', `/api/hub/feed?channel_id=${CH_BLOGGER.id}&limit=50`, USER_JWT);
  byChan.status === 200 && byChan.data.posts.length === 10 &&
    byChan.data.posts.every((p: any) => p.channel.id === CH_BLOGGER.id)
    ? ok('фильтр channel_id (10 постов)')
    : bad('фильтр channel_id', { status: byChan.status, n: byChan.data?.posts?.length });

  const combo = await req('GET', `/api/hub/feed?channel_id=${CH_BLOGGER.id}&author_type=blogger&limit=50`, USER_JWT);
  combo.status === 200 && combo.data.posts.length === 10
    ? ok('комбинация channel_id+author_type')
    : bad('комбинация фильтров', { status: combo.status, n: combo.data?.posts?.length });

  const comboEmpty = await req('GET', `/api/hub/feed?channel_id=${CH_BLOGGER.id}&author_type=broker&limit=50`, USER_JWT);
  comboEmpty.status === 200 && comboEmpty.data.posts.length === 0
    ? ok('комбинация без пересечений → пустой массив')
    : bad('комбинация без пересечений', { status: comboEmpty.status, n: comboEmpty.data?.posts?.length });

  const badType = await req('GET', '/api/hub/feed?author_type=analyst', USER_JWT);
  badType.status === 400 ? ok('невалидный author_type → 400') : bad('невалидный author_type → 400', { status: badType.status });

  const badChan = await req('GET', '/api/hub/feed?channel_id=not-a-uuid', USER_JWT);
  badChan.status === 400 ? ok('невалидный channel_id → 400') : bad('невалидный channel_id → 400', { status: badChan.status });

  const withType = await req('GET', '/api/hub/feed?type=forecast', USER_JWT);
  withType.status === 200 ? ok('type принимается и игнорируется (задел ТЗ-185)') : bad('type → 200', { status: withType.status });

  // 4. Пагинация без пересечений и пропусков
  const page1 = await req('GET', '/api/hub/feed?limit=20&offset=0', USER_JWT);
  const page2 = await req('GET', '/api/hub/feed?limit=20&offset=20', USER_JWT);
  const ids1 = page1.data.posts.map((p: any) => p.id);
  const ids2 = page2.data.posts.map((p: any) => p.id);
  ids1.length === 20 && ids2.length === 10 &&
    ids1.every((id: string) => !ids2.includes(id)) &&
    new Set([...ids1, ...ids2]).size === 30
    ? ok('пагинация 0/20: без пересечений и пропусков')
    : bad('пагинация', { ids1: ids1.length, ids2: ids2.length });

  const bigOffset = await req('GET', '/api/hub/feed?limit=999&offset=-1', USER_JWT);
  bigOffset.status === 400 ? ok('limit=999 / offset=-1 → 400') : bad('валидация limit/offset', { status: bigOffset.status });

  // 5. Каналы для фильтра
  const chans = await req('GET', '/api/hub/channels', USER_JWT);
  if (chans.status !== 200) bad('channels 200', chans);
  else {
    const list = chans.data.channels;
    list.length === 2 && !list.some((c: any) => c.id === CH_INACTIVE.id)
      ? ok('channels: только активные (2 из 3)')
      : bad('channels: только активные', { n: list?.length });
    list.every((c: any) => typeof c.author_type === 'string' && Number.isFinite(c.post_count_30d))
      ? ok('channels: author_type + post_count_30d — число')
      : bad('channels: shape', list?.[0]);
    const bcs = list.find((c: any) => c.id === CH_BROKER.id);
    bcs && bcs.post_count_30d === 20
      ? ok('channels: post_count_30d=20 у брокера')
      : bad('channels: post_count_30d', bcs);
  }

  console.log(`\nИТОГ hub.tz295: PASS=${passed} FAIL=${failed}`);
  server.close(() => process.exit(failed === 0 ? 0 : 1));
}

main().catch((e) => {
  console.error(e);
  server.close(() => process.exit(1));
});
