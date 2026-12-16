/**
 * =============================================================================
 * PULSE — ТЗ-279: тесты автозаполнения календаря из TimeMachine (calendar)
 * =============================================================================
 *
 * Запуск: npm run build && npx ts-node src/tests/corpEvents.tz279.test.ts
 * Изолированная временная SQLite в /tmp (без внешних сервисов и сети).
 */

import fs from 'fs';
import os from 'os';
import path from 'path';

const tmpDb = path.join(os.tmpdir(), `corp_events_tz279_${process.pid}.db`);
process.env.USE_SQLITE = 'true';
process.env.SQLITE_FILE = tmpDb;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
process.env.CRON_SECRET_KEY = process.env.CRON_SECRET_KEY || 'test-cron-secret';
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'a1b2c3d4e5f6789012345678901234567890abcdef1234567890abcdef12345678';
delete process.env.FINAM_MARKET_SECRET;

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
  const {
    normalizeCalendarRows,
    classifyCorpLabel,
    calendarStream,
    CALENDAR_MAX_INSTRUMENTS,
    CALENDAR_MAX_EVENTS_PER_INSTRUMENT,
  } = require('../services/timemachine/streams');
  const { resyncCorpEventsNow } = require('../services/timemachine/corpEventsSync');
  const { getCalendarData, invalidateCalendarCache, addDays, getMskDateString } = require('../services/calendar');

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
  await query(`CREATE TABLE IF NOT EXISTS calendar_meta (id INTEGER PRIMARY KEY CHECK (id = 1), uploaded_at TIMESTAMP DEFAULT (datetime('now')), last_stale_alert_at TIMESTAMP)`);
  await query(`CREATE TABLE IF NOT EXISTS user_defined_tags (
    tag_id TEXT PRIMARY KEY, tag_name TEXT NOT NULL, tag_type TEXT DEFAULT 'company',
    keywords TEXT, enriched_data TEXT, created_by TEXT, created_at TEXT DEFAULT (datetime('now'))
  )`);

  console.log('── 1. Классификация типов и нормализация calendar ────────────────');
  check('detectKind: купон/амортизация/оферта → Облигации', detectKind('Купон 82,72₽') === 'Облигации' && detectKind('Амортизация 1 000₽') === 'Облигации' && detectKind('Оферта 0₽') === 'Облигации');
  check('detectKind: дивиденд → Дивиденды, СД по дивидендам → СД', detectKind('Дивиденд 37,64 RUB') === 'Дивиденды' && detectKind('СД по дивидендам') === 'СД');
  check('classifyCorpLabel раскладывает label фабрики', classifyCorpLabel('Купон 43,88₽').kind === 'Облигации' && classifyCorpLabel('Дивиденд 9,44 RUB').title === 'Дивиденд');

  {
    const raw = [
      {
        symbol: 'SBER@MISX',
        name: 'Сбербанк-фабрика',
        events: [
          { date: '2020-01-01', label: 'Дивиденд 10 RUB', past: true },
          { date: '2020-01-01', label: 'Дивиденд 10 RUB', past: true }, // дубль в батче
          { date: '2027-01-15', label: 'Дивиденд 40 RUB' }, // past отсутствует!
        ],
      },
    ];
    const norm = normalizeCalendarRows(raw);
    check('past отсутствует → past=false, дубль в батче удалён, symbol+ticker разделены',
      norm.events.length === 2 && norm.events[1].past === false && norm.events[1].ticker === 'SBER' && norm.events[1].symbol === 'SBER@MISX');
  }

  {
    const many = Array.from({ length: CALENDAR_MAX_INSTRUMENTS + 50 }, (_, i) => ({
      symbol: `T${i}@MISX`,
      name: `Эмитент ${i}`,
      events: [
        ...Array.from({ length: 30 }, (_, j) => ({ date: new Date(Date.UTC(2020, 0, j + 1)).toISOString().slice(0, 10), label: `Купон ${j}₽`, past: true })),
        ...Array.from({ length: 10 }, (_, j) => ({ date: `2027-02-${String(j + 1).padStart(2, '0')}`, label: `Купон future ${j}₽` })),
      ],
    }));
    const anomalies: string[] = [];
    const norm = normalizeCalendarRows(many, (k: string) => anomalies.push(k));
    check('guard инструментов: 2050 → 2000 + warn over_guard', norm.instruments.length === CALENDAR_MAX_INSTRUMENTS && anomalies.includes('over_guard'));
    check('guard событий: все 10 будущих + последние 10 прошедших (не первые 20!)',
      norm.instruments[0].events.length === CALENDAR_MAX_EVENTS_PER_INSTRUMENT &&
      norm.instruments[0].events.filter((e: { past: boolean }) => !e.past).length === 10 &&
      norm.instruments[0].events.some((e: { label: string }) => e.label === 'Купон 29₽') &&
      !norm.instruments[0].events.some((e: { label: string }) => e.label === 'Купон 0₽'));
  }

  {
    const st = calendarStream.createState();
    calendarStream.onSnapshot({ rows: [{ symbol: 'A@MISX', name: 'A', events: [{ date: '2027-01-01', label: 'Купон 5₽' }] }] }, st);
    const okBad = calendarStream.onSnapshot({ rows: 'BAD' }, st);
    check('битый снапшот calendar → false, прежнее состояние сохранено', okBad === false && st.events.length === 1);
    const okEmpty = calendarStream.onSnapshot({ rows: [] }, st);
    check('пустой валидный снапшот calendar → true, события очищены', okEmpty === true && st.events.length === 0);
  }

  console.log('── 2. Resync в SQLite + идемпотентность + коалесцинг ─────────────');
  const serverDate = await getMskDateString();
  const in10 = addDays(serverDate, 10);
  const in20 = addDays(serverDate, 20);
  const in40 = addDays(serverDate, 40);

  const events = [
    { symbol: 'SBER@MISX', ticker: 'SBER', name: 'Сбербанк-фабрика', event_date: in10, title: 'Дивиденд', label: 'Дивиденд 37,64 RUB', kind: 'Дивиденды' as const, past: false },
    { symbol: 'SU29010RMFS4@MISX', ticker: 'SU29010RMFS4', name: 'ОФЗ 29010', event_date: in20, title: 'Купон', label: 'Купон 82,72₽', kind: 'Облигации' as const, past: false },
    { symbol: 'TATN@MISX', ticker: 'TATN', name: 'Татнфт 3ао', event_date: in40, title: 'Дивиденд', label: 'Дивиденд 31,44 RUB', kind: 'Дивиденды' as const, past: true },
  ];

  const written = await resyncCorpEventsNow(events);
  const cnt1 = await query(`SELECT COUNT(*) AS c FROM corp_events`);
  check('resync записал 3 строки в corp_events (включая past для истории)', written === 3 && Number(cnt1.rows[0].c) === 3);

  await resyncCorpEventsNow(events);
  const cnt2 = await query(`SELECT COUNT(*) AS c FROM corp_events`);
  check('идемпотентность: повторный resync не создаёт дублей', Number(cnt2.rows[0].c) === 3);

  console.log('── 3. Выдача /api/calendar: слияние, названия, past, пустой канон ─');
  // Ручное событие на ту же дату и тикер SBER + тег PULSE для переопределения имени
  await query(
    `INSERT INTO calendar_events (date, weekday, title, kind, status, company, ticker)
     VALUES ($1, 'чт', 'Совет директоров', 'СД', 'confirmed', 'Сбербанк (ручное)', 'SBER')`,
    [in10]
  );
  await query(
    `INSERT INTO user_defined_tags (tag_id, tag_name, tag_type, enriched_data)
     VALUES ('sber', 'Сбербанк ПАО', 'company', $1)`,
    [JSON.stringify({ ticker: 'SBER' })]
  );
  invalidateCalendarCache();
  const cal = await getCalendarData();
  const day10 = cal.days.find((d: any) => d.date === in10);
  check('каноническая группа СД идёт первой, corp-группа Дивиденд — после неё',
    day10?.groups[0]?.kind === 'СД' && day10?.groups[1]?.kind === 'Дивиденды' && day10?.groups[1]?.source === 'timemachine', day10?.groups);
  check('название SBER взято из справочника PULSE, а не фабрики; label сохранён',
    day10?.groups[1]?.companies[0]?.name === 'Сбербанк ПАО' && day10?.groups[1]?.companies[0]?.label === 'Дивиденд 37,64 RUB', day10?.groups[1]);

  const day20 = cal.days.find((d: any) => d.date === in20);
  check('купон попал в отдельный тип Облигации с названием фабрики (неизвестный тикер)',
    day20?.groups[0]?.kind === 'Облигации' && day20?.groups[0]?.companies[0]?.name === 'ОФЗ 29010');
  check('past=true событие (TATN через 40 дней) НЕ показано в пользовательском календаре',
    !cal.days.some((d: any) => d.date === in40));

  // Пустой канон + непустой corp_events → НЕ 503
  await query(`DELETE FROM calendar_events`);
  invalidateCalendarCache();
  const calOnlyCorp = await getCalendarData();
  check('пустой calendar_events + заполненный corp_events → 200 с событиями, без calendar_not_loaded',
    calOnlyCorp.days.length >= 2 && calOnlyCorp.generated_at !== null);

  // Полностью пустые обе таблицы → 503 calendar_not_loaded (прежнее поведение)
  await query(`DELETE FROM corp_events`);
  invalidateCalendarCache();
  let threw503 = false;
  try {
    await getCalendarData();
  } catch (e: any) {
    threw503 = e?.message === 'calendar_not_loaded';
  }
  check('обе таблицы пусты → прежний 503 calendar_not_loaded сохранён', threw503);

  console.log('── 4. CalendarFetcher: SHA-256 дедуп при 1013 и backoff 60 с ──────');
  {
    const { EventEmitter } = require('events');
    const { CalendarFetcher } = require('../services/timemachine/calendarFetcher');
    const prevKey = process.env.TIMEMACHINE_KEY;
    process.env.TIMEMACHINE_KEY = 'fake-test-key-000000000000000000000';
    const origWarn = console.warn;
    const origLog = console.log;
    const warns: string[] = [];
    console.warn = (m: string) => { warns.push(String(m)); };
    console.log = () => {};

    class FakeWs extends EventEmitter {
      sent: Buffer[] = [];
      send(d: Buffer) { this.sent.push(d); }
      close() {}
      terminate() {}
    }

    const sockets: FakeWs[] = [];
    const resyncCalls: number[] = [];
    try {
      const fetcher = new CalendarFetcher({
        random: () => 0,
        wsFactory: () => { const s = new FakeWs(); sockets.push(s); return s as any; },
        resync: async (evs: any[]) => { resyncCalls.push(evs.length); return evs.length; },
      });
      (fetcher as any).connect();
      sockets[0].emit('open');
      const snap = (label: string, seq: number) => ({
        type: 'snapshot', product: 'calendar', seq,
        payload: { rows: [{ symbol: 'SBER@MISX', name: 'Сбер', events: [{ date: '2027-01-01', label }] }] },
      });
      const { pack } = require('msgpackr');
      sockets[0].emit('message', pack(snap('Дивиденд 10 RUB', 1)), true);
      await new Promise((r) => setTimeout(r, 20));
      check('первый снапшот calendar → 1 запись в БД', resyncCalls.length === 1 && fetcher.getStatus().row_count === 1);

      // Фабрика закрывает 1013 → retry через 60 с (а не 1 с!)
      sockets[0].emit('close', 1013);
      check('после 1013 статус reconnecting, первый retry через 60 000 мс', (fetcher as any).status === 'reconnecting' && warns.some((w) => w.includes('code 1013') && w.includes('next sync in 60s')), warns);

      // Повторный снапшот с тем же содержимым → БД НЕ дёргаем
      (fetcher as any).connect();
      sockets[1].emit('open');
      sockets[1].emit('message', pack(snap('Дивиденд 10 RUB', 2)), true);
      await new Promise((r) => setTimeout(r, 20));
      check('повторный снапшот с тем же SHA-256 → повторной записи в БД нет', resyncCalls.length === 1);

      sockets[1].emit('close', 1013);
      (fetcher as any).connect();
      sockets[2].emit('open');
      sockets[2].emit('message', pack(snap('Дивиденд 11 RUB', 3)), true);
      await new Promise((r) => setTimeout(r, 20));
      check('изменённый снапшот (новый SHA-256) → вторая запись в БД', resyncCalls.length === 2);
      fetcher.stop();
    } finally {
      console.warn = origWarn;
      console.log = origLog;
      if (prevKey === undefined) delete process.env.TIMEMACHINE_KEY;
      else process.env.TIMEMACHINE_KEY = prevKey;
    }
  }

  try { fs.unlinkSync(tmpDb); } catch { /* noop */ }
  console.log(`\nИтого: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
