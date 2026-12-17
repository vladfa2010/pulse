/**
 * =============================================================================
 * PULSE — ТЗ-279 v2: тесты автозаполнения календаря через ingestProviderSlice
 * =============================================================================
 *
 * Запуск: npm run build && npx ts-node --transpile-only src/tests/timemachineCalendar.tz279.test.ts
 * Изолированная временная SQLite в /tmp (без WSS и внешних сервисов).
 */

import fs from 'fs';
import os from 'os';
import path from 'path';

const tmpDb = path.join(os.tmpdir(), `tm_calendar_tz279_${process.pid}.db`);
process.env.USE_SQLITE = 'true';
process.env.SQLITE_FILE = tmpDb;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
process.env.CRON_SECRET_KEY = process.env.CRON_SECRET_KEY || 'test-cron-secret';
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a1b2c3d4e5f6789012345678901234567890abcdef1234567890abcdef12345678';

let passed = 0;
let failed = 0;
const ok = (name: string) => { passed++; console.log(`  PASS  ${name}`); };
const bad = (name: string, detail?: any) => { failed++; console.log(`  FAIL  ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`); };
function check(name: string, cond: boolean, detail?: any) {
  if (cond) ok(name); else bad(name, detail);
}

async function main() {
  const { initSQLite, initSQLiteSchema } = require('../config/db-sqlite');
  const { query } = require('../config/db');
  const { detectKind } = require('../services/calendarAdapters/classify');
  const { toRawRows } = require('../services/calendarAdapters');
  const { mapCalendarRows, CALENDAR_MAX_INSTRUMENTS, CALENDAR_MAX_EVENTS_PER_INSTRUMENT } = require('../services/timemachine/calendarMapper');
  const {
    validateProviderSlice,
    ingestProviderSlice,
    flushCanonicalRewrites,
    getCalendarData,
    invalidateCalendarCache,
    addDays,
    getMskDateString,
    PROVIDER_PRIORITY,
  } = require('../services/calendar');
  const { CalendarFetcher } = require('../services/timemachine/calendarFetcher');

  await initSQLite();
  await initSQLiteSchema();
  await query(`CREATE TABLE IF NOT EXISTS calendar_events (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
    date DATE NOT NULL, weekday VARCHAR(2) NOT NULL, title TEXT NOT NULL,
    kind VARCHAR(10) NOT NULL, status VARCHAR(10) NOT NULL,
    company TEXT NOT NULL, ticker TEXT NOT NULL,
    uploaded_at TIMESTAMP DEFAULT (datetime('now')),
    sources TEXT, possible_duplicate INTEGER DEFAULT 0, tag_ids TEXT, matched_via TEXT,
    UNIQUE (date, title, kind, ticker)
  )`);
  await query(`CREATE TABLE IF NOT EXISTS calendar_events_raw (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
    source VARCHAR(20) NOT NULL, date DATE NOT NULL, weekday VARCHAR(2) NOT NULL,
    title TEXT NOT NULL, kind VARCHAR(10) NOT NULL, status VARCHAR(10) NOT NULL,
    company TEXT NOT NULL, ticker TEXT NOT NULL,
    uploaded_at TIMESTAMP DEFAULT (datetime('now')), tombstone_key TEXT, original_title TEXT
  )`);
  await query(`CREATE TABLE IF NOT EXISTS calendar_sources (source VARCHAR(20) PRIMARY KEY, uploaded_at TIMESTAMP, last_stale_alert_at TIMESTAMP, last_warnings TEXT)`);
  await query(`CREATE TABLE IF NOT EXISTS calendar_settings (key TEXT PRIMARY KEY, value TEXT)`);
  await query(`INSERT INTO calendar_settings (key, value) VALUES ('llm_enabled', 'false')`);
  await query(`CREATE TABLE IF NOT EXISTS calendar_meta (id INTEGER PRIMARY KEY CHECK (id = 1), uploaded_at TIMESTAMP DEFAULT (datetime('now')), last_stale_alert_at TIMESTAMP)`);
  await query(`CREATE TABLE IF NOT EXISTS user_defined_tags (
    tag_id TEXT PRIMARY KEY, tag_name TEXT NOT NULL, tag_type TEXT DEFAULT 'company',
    keywords TEXT, enriched_data TEXT, created_by TEXT, created_at TEXT DEFAULT (datetime('now'))
  )`);
  await query(`CREATE TABLE IF NOT EXISTS smart_tag_cache (text_hash TEXT PRIMARY KEY, tags TEXT, created_at TEXT DEFAULT (datetime('now')))`);
  await query(`CREATE TABLE IF NOT EXISTS admin_tg_settings (id INTEGER PRIMARY KEY, tg_chat_id TEXT, is_active INTEGER DEFAULT 0)`);

  console.log('── 1. mapCalendarRows: past, тикер, типы, guards, дедуп ──────────');
  {
    const mapped = mapCalendarRows([
      {
        symbol: 'SBER@MISX',
        name: 'Сбербанк',
        events: [
          { date: '2020-05-01', label: 'Дивиденд 18,7 RUB', past: true },
          { date: '2027-01-15', label: 'Дивиденд 40 RUB' },
          { date: '2027-01-15', label: 'Дивиденд 40 RUB' }, // дубль
          { date: '2026-02-30', label: 'Купон 10₽' }, // несуществующая дата
          { date: '2027-01-16', label: '   ' }, // пустой label
        ],
      },
    ]);
    check('past пропущен (+warning), дубль удалён, невалидные дата/label пропущены',
      mapped.events.length === 1 && mapped.skippedPast === 1 && mapped.warnings.some((w: string) => w.includes('прошедших: 1')), mapped);
    check('symbol SBER@MISX → ticker SBER, title=label, kind=Дивиденды',
      mapped.events[0].companies[0].ticker === 'SBER' && mapped.events[0].title === 'Дивиденд 40 RUB' && mapped.events[0].kind === 'Дивиденды');
    check('detectKind: купон/амортизация/оферта → Облигации', detectKind('Купон 82,72₽') === 'Облигации' && detectKind('Оферта 0₽') === 'Облигации');
  }

  {
    const many = Array.from({ length: CALENDAR_MAX_INSTRUMENTS + 10 }, (_, i) => ({
      symbol: `T${i}@MISX`,
      name: `Эмитент ${i}`,
      events: [
        ...Array.from({ length: 30 }, (_, j) => ({ date: new Date(Date.UTC(2020, 0, j + 1)).toISOString().slice(0, 10), label: `Купон old ${j}₽`, past: true })),
        ...Array.from({ length: 25 }, (_, j) => ({ date: new Date(Date.UTC(2027, 0, j + 1)).toISOString().slice(0, 10), label: `Купон new ${j}₽` })),
      ],
    }));
    const anomalies: string[] = [];
    const mapped = mapCalendarRows(many, { onAnomaly: (k: string) => anomalies.push(k) });
    const t0 = mapped.events.filter((e: any) => e.companies[0].ticker === 'T0');
    check('guards: ≤2000 инструментов; past не едят лимит 20 будущих событий',
      mapped.instruments === CALENDAR_MAX_INSTRUMENTS && t0.length === CALENDAR_MAX_EVENTS_PER_INSTRUMENT && t0[0].title === 'Купон new 0₽' && anomalies.includes('over_guard'));
  }

  console.log('── 1b. Аудит: окно дат, лимиты длин, cap после фильтра, стабильный порядок ──');
  {
    const today = '2026-12-17';
    const futureRows = [
      {
        symbol: '@MISX',
        name: 'Без тикера',
        events: [
          { date: '2026-12-20', label: 'Дивиденд 5 RUB' },
          { date: '2026-12-10', label: 'Прошедшее без флага past' },
          { date: '2099-01-01', label: 'Далёкое будущее 2099' },
          { date: '2026-12-21', label: `Длинный лейбл ${'x'.repeat(400)}` },
        ],
      },
      ...Array.from({ length: CALENDAR_MAX_INSTRUMENTS }, (_, i) => ({
        symbol: `F${i}@MISX`,
        name: `n`.repeat(300),
        events: [{ date: '2026-12-22', label: 'Купон 10₽' }],
      })),
    ];
    const capped = mapCalendarRows(futureRows, { serverDate: today });
    check('окно дат [−2…+400]: прошедшее без past и 2099 отсечены, label ≤ 300',
      !capped.events.some((e: any) => e.title.includes('2099') || e.title.includes('Прошедшее')) &&
      capped.events.find((e: any) => e.title.startsWith('Длинный лейбл'))?.title.length === 300 &&
      capped.warnings.some((w: string) => w.includes('вне окна')));
    check('cap 2000 применяется к инструментам С будущими событиями, name ≤ 200',
      capped.instruments === CALENDAR_MAX_INSTRUMENTS &&
      capped.events.find((e: any) => e.title.startsWith('Длинный лейбл'))?.companies[0].ticker === 'UNKNOWN' &&
      capped.events.every((e: any) => e.companies[0].name.length <= 200));

    const a = mapCalendarRows([
      { symbol: 'B@MISX', name: 'B', events: [{ date: '2027-01-02', label: 'Купон 2₽' }, { date: '2027-01-01', label: 'Купон 1₽' }] },
      { symbol: 'A@MISX', name: 'A', events: [{ date: '2027-01-01', label: 'Купон 1₽' }] },
    ]);
    const b = mapCalendarRows([
      { symbol: 'A@MISX', name: 'A', events: [{ date: '2027-01-01', label: 'Купон 1₽' }] },
      { symbol: 'B@MISX', name: 'B', events: [{ date: '2027-01-01', label: 'Купон 1₽' }, { date: '2027-01-02', label: 'Купон 2₽' }] },
    ]);
    const { createHash } = require('crypto');
    const hashOf = (ev: unknown) => createHash('sha256').update(JSON.stringify(ev)).digest('hex');
    check('SHA-256 не зависит от порядка инструментов и событий в снапшоте',
      hashOf(a.events) === hashOf(b.events));
  }

  console.log('── 2. Валидация и штатный ingestProviderSlice → канон (SQLite) ───');
  check('validateProviderSlice: пустой срез и < 5 уникальных дат → reject',
    !!validateProviderSlice('timemachine', [], '2026-12-17').reject &&
    !!validateProviderSlice('timemachine', mapCalendarRows([{ symbol: 'A@MISX', events: [{ date: '2027-01-01', label: 'Купон 1₽' }] }]).events, '2026-12-17').reject);

  const serverDate = await getMskDateString();
  const dates = [5, 10, 20, 30, 40, 50].map((d) => addDays(serverDate, d));
  const streamRows = [
    {
      symbol: 'SBER@MISX',
      name: 'Сбербанк',
      events: [
        { date: dates[0], label: 'Дивиденд 37,64 RUB' },
        { date: dates[1], label: 'Дивиденд 10 RUB', past: true },
      ],
    },
    {
      symbol: 'SU29010RMFS4@MISX',
      name: 'ОФЗ 29010',
      events: [
        { date: dates[1], label: 'Купон 82,72₽' },
        { date: dates[1], label: 'Амортизация 500₽' }, // тот же выпуск и день, что и купон
        { date: dates[2], label: 'Купон 80₽' },
        { date: dates[3], label: 'Амортизация 1 000₽' },
        { date: dates[4], label: 'Оферта 1000₽' },
        { date: dates[5], label: 'Купон 79₽' },
      ],
    },
  ];
  const mapped = mapCalendarRows(streamRows);
  const warnings = [...mapped.warnings, ...validateProviderSlice('timemachine', mapped.events, serverDate).warnings];

  // Ручное событие на ту же дату и тот же тикер SBER — manual должно остаться в каноне
  await query(
    `INSERT INTO calendar_events_raw (source, date, weekday, title, kind, status, company, ticker)
     VALUES ('manual', $1, 'чт', 'Совет директоров', 'СД', 'confirmed', 'Сбербанк (manual)', 'SBER')`,
    [dates[0]]
  );

  await ingestProviderSlice('timemachine', toRawRows(mapped.events, 'timemachine'), false, warnings);
  await flushCanonicalRewrites();

  const rawCnt = await query(`SELECT COUNT(*) AS c FROM calendar_events_raw WHERE source = 'timemachine'`);
  const srcRow = await query(`SELECT source, uploaded_at FROM calendar_sources WHERE source = 'timemachine'`);
  check('после ingest в calendar_events_raw есть строки timemachine, calendar_sources обновлён',
    Number(rawCnt.rows[0].c) === 7 && srcRow.rows[0]?.source === 'timemachine' && !!srcRow.rows[0]?.uploaded_at, srcRow.rows);

  await ingestProviderSlice('timemachine', toRawRows(mapped.events, 'timemachine'), false, [...warnings]);
  await flushCanonicalRewrites();
  const rawCnt2 = await query(`SELECT COUNT(*) AS c FROM calendar_events_raw WHERE source = 'timemachine'`);
  check('идемпотентность: повторный ingest того же среза не удвоил строки', Number(rawCnt2.rows[0].c) === 7);

  check('приоритет: manual > timemachine > investmint',
    PROVIDER_PRIORITY.indexOf('manual') < PROVIDER_PRIORITY.indexOf('timemachine') &&
    PROVIDER_PRIORITY.indexOf('timemachine') < PROVIDER_PRIORITY.indexOf('investmint'));

  invalidateCalendarCache();
  const cal = await getCalendarData();
  const day0 = cal.days.find((d: any) => d.date === dates[0]);
  const day1 = cal.days.find((d: any) => d.date === dates[1]);
  check('в каноне manual СД на месте + дивиденд timemachine с коротким тикером SBER',
    day0?.groups.some((g: any) => g.kind === 'СД' && g.companies[0].ticker === 'SBER') &&
    day0?.groups.some((g: any) => g.kind === 'Дивиденды' && g.title === 'Дивиденд 37,64 RUB' && g.companies[0].ticker === 'SBER'), day0?.groups);
  check('в пользовательской выдаче купон имеет kind Облигации, past-дивиденд отсутствует',
    day1?.groups.some((g: any) => g.kind === 'Облигации' && g.title === 'Купон 82,72₽') &&
    !cal.days.some((d: any) => d.groups.some((g: any) => g.title === 'Дивиденд 10 RUB')));
  check('P0: купон И амортизация одного выпуска в один день ОБА сохраняются в каноне',
    day1?.groups.some((g: any) => g.title === 'Купон 82,72₽' && g.companies[0].ticker === 'SU29010RMFS4') &&
    day1?.groups.some((g: any) => g.title === 'Амортизация 500₽' && g.companies[0].ticker === 'SU29010RMFS4'), day1?.groups);

  console.log('── 2b. SmartTags: пустой кэш [] — валидный hit, LLM не дёргается ──');
  {
    const { createHash } = require('crypto');
    const { smartMatchTagsBatch } = require('../services/smartTagMatcher');
    const title = 'Неведомая компания ZZZ';
    const summary = 'ZZZ@MISX';
    const h = createHash('sha256').update(title + summary).digest('hex');
    await query(`INSERT INTO smart_tag_cache (text_hash, tags) VALUES ($1, '[]')`, [h]);
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (m: string) => { logs.push(String(m)); };
    try {
      const res = await smartMatchTagsBatch([{ title, summary, keywordTags: [] }], { availableTags: ['SBER'] });
      check('smartMatchTagsBatch: закэшированный [] возвращает [] без обращения к LLM',
        Array.isArray(res[0]) && res[0].length === 0 && !logs.some((l) => l.includes('skipping LLM batch')), logs);
    } finally {
      console.log = origLog;
    }
  }

  console.log('── 3. CalendarFetcher: SHA-256 дедуп, 1013 → 60 с, reject, defer 15 мин, ошибки ─');
  {
    const { EventEmitter } = require('events');
    const { pack } = require('msgpackr');
    const prevKey = process.env.TIMEMACHINE_KEY;
    process.env.TIMEMACHINE_KEY = 'fake-test-key-000000000000000000000';
    const origWarn = console.warn;
    const origLog = console.log;
    const origErr = console.error;
    const warns: string[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    console.warn = (m: string) => { warns.push(String(m)); };
    console.log = () => {};
    console.error = () => {};

    class FakeWs extends EventEmitter {
      sent: Buffer[] = [];
      send(d: Buffer) { this.sent.push(d); }
      close() {}
      terminate() {}
    }

    const sockets: FakeWs[] = [];
    const ingestCalls: Array<{ source: string; rows: number; dryRun: boolean }> = [];
    const snap = (rows: any[], seq: number) => pack({ type: 'snapshot', product: 'calendar', seq, payload: { rows } });
    const flush = () => new Promise((r) => setTimeout(r, 20));
    try {
      const fetcher = new CalendarFetcher({
        random: () => 0,
        minIngestIntervalMs: 0,
        serverDate: async () => serverDate,
        wsFactory: () => { const s = new FakeWs(); sockets.push(s); return s as any; },
        ingest: async (source: string, rows: any[], dryRun: boolean) => { ingestCalls.push({ source, rows: rows.length, dryRun }); return {}; },
      });

      (fetcher as any).connect();
      sockets[0].emit('open');
      sockets[0].emit('message', snap(streamRows, 1), true);
      await flush();
      check('первый снапшот → ingestProviderSlice вызван 1 раз (source=timemachine, dryRun=false, 7 raw-строк)',
        ingestCalls.length === 1 && ingestCalls[0].source === 'timemachine' && ingestCalls[0].dryRun === false && ingestCalls[0].rows === 7 && fetcher.getStatus().row_count === 2);

      sockets[0].emit('close', 1013);
      check('close 1013 → reconnecting, retry через 60 с', (fetcher as any).status === 'reconnecting' && warns.some((w) => w.includes('code 1013') && w.includes('next sync in 60s')));

      (fetcher as any).connect();
      sockets[1].emit('open');
      sockets[1].emit('message', snap(streamRows, 2), true);
      await flush();
      check('повторный снапшот после 1013 с тем же SHA-256 → повторный ingest НЕ вызывается', ingestCalls.length === 1);

      (fetcher as any).connect();
      sockets[2].emit('open');
      sockets[2].emit('message', snap([{ symbol: 'A@MISX', name: 'A', events: [{ date: dates[0], label: 'Купон 1₽' }] }], 3), true);
      await flush();
      check('бедный срез (< 5 дат) → validateProviderSlice reject, ingest НЕ вызывается', ingestCalls.length === 1);
      const rejectedKey = (fetcher as any).lastRejectedKey;
      sockets[2].emit('message', snap([{ symbol: 'A@MISX', name: 'A', events: [{ date: dates[0], label: 'Купон 1₽' }] }], 4), true);
      await flush();
      check('после reject seq=3 кадр seq=4 обновляет lastSeq, повторный reject мемоизирован',
        (fetcher as any).lastSeq === 4 && (fetcher as any).lastRejectedKey === rejectedKey);

      (fetcher as any).connect();
      sockets[3].emit('open');
      const changed = JSON.parse(JSON.stringify(streamRows));
      changed[0].events[0].label = 'Дивиденд 38 RUB';
      sockets[3].emit('message', snap(changed, 5), true);
      await flush();
      check('изменённый срез (новый SHA-256) → ingest вызван повторно', ingestCalls.length === 2);
      fetcher.stop();

      // Отдельный fetcher: minIngestInterval = 15 мин (боевой дефолт)
      const limitedSockets: FakeWs[] = [];
      const limitedCalls: number[] = [];
      let fakeNow = 1_700_000_000_000;
      const limited = new CalendarFetcher({
        random: () => 0,
        now: () => fakeNow,
        minIngestIntervalMs: 15 * 60 * 1000,
        serverDate: async () => serverDate,
        wsFactory: () => { const s = new FakeWs(); limitedSockets.push(s); return s as any; },
        ingest: async () => { limitedCalls.push(1); return {}; },
      });
      (limited as any).connect();
      limitedSockets[0].emit('open');
      limitedSockets[0].emit('message', snap(streamRows, 1), true);
      await flush();
      limitedSockets[0].emit('close', 1013);
      (limited as any).connect();
      limitedSockets[1].emit('open');
      const v2 = JSON.parse(JSON.stringify(streamRows));
      v2[0].events[0].label = 'Дивиденд 39 RUB';
      limitedSockets[1].emit('message', snap(v2, 2), true);
      await flush();
      check('P1: повторный изменённый срез внутри 15 мин откладывается (defer), ingest не дёргается',
        limitedCalls.length === 1 && (limited as any).deferred !== null);
      limited.stop();

      // Ошибки serverDate / ingest не приводят к unhandledRejection
      const errSockets: FakeWs[] = [];
      const failing = new CalendarFetcher({
        random: () => 0,
        serverDate: async () => { throw new Error('db down\n\x1b[31mred\x1b[0m'); },
        wsFactory: () => { const s = new FakeWs(); errSockets.push(s); return s as any; },
        ingest: async () => { throw new Error('ingest boom'); },
      });
      (failing as any).connect();
      errSockets[0].emit('open');
      errSockets[0].emit('message', snap(streamRows, 1), true);
      await flush();
      errSockets[0].emit('message', Buffer.from('not-msgpack'), true);
      await flush();
      check('P0: reject промиса serverDate и битый кадр не роняют процесс (нет unhandledRejection)',
        unhandled.length === 0 && (failing as any).lastError !== null && !(failing as any).lastError.includes('\n'),
        { unhandled, lastError: (failing as any).lastError });
      failing.stop();
    } finally {
      process.off('unhandledRejection', onUnhandled);
      console.warn = origWarn;
      console.log = origLog;
      console.error = origErr;
      if (prevKey === undefined) delete process.env.TIMEMACHINE_KEY;
      else process.env.TIMEMACHINE_KEY = prevKey;
    }
  }

  console.log('── 4. Аудит P2: rateLimit skip, maskApiKey, wss-only, caps потоков ──');
  {
    const { isTimeMachineAdminPath } = require('../middleware/rateLimit');
    check('isTimeMachineAdminPath: строгая граница пути (timemachineXYZ → false)',
      isTimeMachineAdminPath('/api/admin/timemachine') === true &&
      isTimeMachineAdminPath('/api/admin/TIMEMACHINE/status?x=1') === true &&
      isTimeMachineAdminPath('/api/admin/timemachineXYZ') === false &&
      isTimeMachineAdminPath('/api/admin/users') === false);

    const { maskApiKey, TimeMachineClient } = require('../services/timemachine/client');
    const { resolveWssEndpoint, DEFAULT_TIMEMACHINE_URL, sanitizeLog } = require('../services/timemachine/calendarFetcher');
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      check('maskApiKey: 12-символьный ключ полностью скрыт, 48-символьный маскируется',
        maskApiKey('123456789012') === '***' && maskApiKey('wp9xudTESTKEY00000000000000000000000026-g') === 'wp9xud…26-g');
      check('wss-only: ws:// в client и calendarFetcher заменяется на дефолтный wss://',
        new TimeMachineClient({ endpoint: 'ws://insecure.example/stream' }).getStatus().endpoint.startsWith('wss://') &&
        resolveWssEndpoint('ws://insecure.example/stream') === DEFAULT_TIMEMACHINE_URL &&
        resolveWssEndpoint('not a url') === DEFAULT_TIMEMACHINE_URL);
    } finally {
      console.warn = origWarn;
    }
    check('sanitizeLog убирает ANSI и заменяет переносы строк на пробел', sanitizeLog('a\nb\x1b[31mc\x1b[0m') === 'a bc');

    const { leadersStream, monstersStream, LEADERS_CAP, MONSTERS_CAP } = require('../services/timemachine/streams');
    const lState = leadersStream.createState();
    leadersStream.onSnapshot({
      rows: Array.from({ length: 1500 }, (_, i) => ({ symbol: `L${i}@MISX`, pct: i, last: 1, change: 0, turnover: 1, volume: 1 })),
    }, lState);
    check(`leaders жёсткий cap ${LEADERS_CAP}`, lState.rows.length === LEADERS_CAP);

    const mState = monstersStream.createState();
    monstersStream.onSnapshot({
      rows: Array.from({ length: 1500 }, (_, i) => ({ symbol: `M${i}@MISX`, side: 'bid', price: '10', size: '1', mult: i })),
    }, mState);
    const mRows = monstersStream.getRows(mState).rows as Array<{ mult: number }>;
    check(`monsters snapshot 1500 строк → топ-${MONSTERS_CAP} по mult за один проход`,
      mRows.length === MONSTERS_CAP && mRows[0].mult === 1499 && mRows[MONSTERS_CAP - 1].mult === 500);
  }

  try { fs.unlinkSync(tmpDb); } catch { /* noop */ }
  console.log(`\nИтого: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
