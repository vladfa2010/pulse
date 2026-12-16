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
    const mapped = mapCalendarRows(many, (k: string) => anomalies.push(k));
    const t0 = mapped.events.filter((e: any) => e.companies[0].ticker === 'T0');
    check('guards: ≤2000 инструментов; past не едят лимит 20 будущих событий',
      mapped.instruments === CALENDAR_MAX_INSTRUMENTS && t0.length === CALENDAR_MAX_EVENTS_PER_INSTRUMENT && t0[0].title === 'Купон new 0₽' && anomalies.includes('over_guard'));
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
    Number(rawCnt.rows[0].c) === 6 && srcRow.rows[0]?.source === 'timemachine' && !!srcRow.rows[0]?.uploaded_at, srcRow.rows);

  await ingestProviderSlice('timemachine', toRawRows(mapped.events, 'timemachine'), false, [...warnings]);
  await flushCanonicalRewrites();
  const rawCnt2 = await query(`SELECT COUNT(*) AS c FROM calendar_events_raw WHERE source = 'timemachine'`);
  check('идемпотентность: повторный ingest того же среза не удвоил строки', Number(rawCnt2.rows[0].c) === 6);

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

  console.log('── 3. CalendarFetcher: SHA-256 дедуп, 1013 → 60 с, reject < 5 дат ─');
  {
    const { EventEmitter } = require('events');
    const { pack } = require('msgpackr');
    const prevKey = process.env.TIMEMACHINE_KEY;
    process.env.TIMEMACHINE_KEY = 'fake-test-key-000000000000000000000';
    const origWarn = console.warn;
    const origLog = console.log;
    const origErr = console.error;
    const warns: string[] = [];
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
    try {
      const fetcher = new CalendarFetcher({
        random: () => 0,
        serverDate: async () => serverDate,
        wsFactory: () => { const s = new FakeWs(); sockets.push(s); return s as any; },
        ingest: async (source: string, rows: any[], dryRun: boolean) => { ingestCalls.push({ source, rows: rows.length, dryRun }); return {}; },
      });
      const snap = (rows: any[], seq: number) => pack({ type: 'snapshot', product: 'calendar', seq, payload: { rows } });

      (fetcher as any).connect();
      sockets[0].emit('open');
      sockets[0].emit('message', snap(streamRows, 1), true);
      await new Promise((r) => setTimeout(r, 20));
      check('первый снапшот → ingestProviderSlice вызван 1 раз (source=timemachine, dryRun=false, 6 raw-строк)',
        ingestCalls.length === 1 && ingestCalls[0].source === 'timemachine' && ingestCalls[0].dryRun === false && ingestCalls[0].rows === 6 && fetcher.getStatus().row_count === 2);

      sockets[0].emit('close', 1013);
      check('close 1013 → reconnecting, retry через 60 с', (fetcher as any).status === 'reconnecting' && warns.some((w) => w.includes('code 1013') && w.includes('next sync in 60s')));

      (fetcher as any).connect();
      sockets[1].emit('open');
      sockets[1].emit('message', snap(streamRows, 2), true);
      await new Promise((r) => setTimeout(r, 20));
      check('повторный снапшот после 1013 с тем же SHA-256 → повторный ingest НЕ вызывается', ingestCalls.length === 1);

      (fetcher as any).connect();
      sockets[2].emit('open');
      sockets[2].emit('message', snap([{ symbol: 'A@MISX', name: 'A', events: [{ date: dates[0], label: 'Купон 1₽' }] }], 3), true);
      await new Promise((r) => setTimeout(r, 20));
      check('бедный срез (< 5 дат) → validateProviderSlice reject, ingest НЕ вызывается', ingestCalls.length === 1);

      (fetcher as any).connect();
      sockets[3].emit('open');
      const changed = JSON.parse(JSON.stringify(streamRows));
      changed[0].events[0].label = 'Дивиденд 38 RUB';
      sockets[3].emit('message', snap(changed, 4), true);
      await new Promise((r) => setTimeout(r, 20));
      check('изменённый срез (новый SHA-256) → ingest вызван повторно', ingestCalls.length === 2);
      fetcher.stop();
    } finally {
      console.warn = origWarn;
      console.log = origLog;
      console.error = origErr;
      if (prevKey === undefined) delete process.env.TIMEMACHINE_KEY;
      else process.env.TIMEMACHINE_KEY = prevKey;
    }
  }

  try { fs.unlinkSync(tmpDb); } catch { /* noop */ }
  console.log(`\nИтого: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
