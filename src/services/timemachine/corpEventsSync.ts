/**
 * =============================================================================
 * PULSE — TimeMachine → БД corp_events (ТЗ-279, Задача 2)
 * =============================================================================
 *
 * Поток calendar персистится в БД (в отличие от monsters/leaders, которые
 * остаются in-memory). Полный resync слоя source='timemachine' в одной
 * транзакции: guards и дедуп батча уже выполнены в calendarStream.
 *
 * Запись асинхронна относительно WSS-обработчика (fire-and-forget с коалесцингом:
 * если resync идёт — запоминаем последний срез и делаем ещё один проход).
 * После коммита инвалидируем кэш /api/calendar и шлём SSE calendar:refresh.
 */

import { query } from '../../config/db';
import { nowSql } from '../../utils/nowSql';
import { withCalendarTransaction, invalidateCalendarCache } from '../calendar';
import { broadcastCalendarRefresh } from '../sse';
import type { CorpEventRow } from './streams';

type QueryFn = (text: string, params?: any[]) => Promise<{ rows: any[]; rowCount?: number }>;

const USE_SQLITE = process.env.USE_SQLITE === 'true';
const SQLITE_CHUNK = 100;

export async function ensureCorpEventsTable(q: QueryFn): Promise<void> {
  const idType = USE_SQLITE ? 'INTEGER PRIMARY KEY AUTOINCREMENT' : 'BIGSERIAL PRIMARY KEY';
  const tsType = USE_SQLITE ? 'TEXT' : 'TIMESTAMPTZ';
  await q(`CREATE TABLE IF NOT EXISTS corp_events (
    id          ${idType},
    symbol      TEXT NOT NULL,
    ticker      TEXT NOT NULL,
    name        TEXT NOT NULL,
    event_date  DATE NOT NULL,
    title       TEXT NOT NULL,
    label       TEXT NOT NULL,
    kind        VARCHAR(10) NOT NULL,
    past        BOOLEAN NOT NULL DEFAULT FALSE,
    source      TEXT NOT NULL DEFAULT 'timemachine',
    updated_at  ${tsType} NOT NULL DEFAULT (${nowSql()})
  )`);
  await q(`CREATE UNIQUE INDEX IF NOT EXISTS corp_events_uq ON corp_events (symbol, event_date, label)`);
  await q(`CREATE INDEX IF NOT EXISTS corp_events_date_idx ON corp_events (event_date)`);
  await q(`CREATE INDEX IF NOT EXISTS corp_events_ticker_idx ON corp_events (ticker)`);
}

/** Транзакционная замена слоя timemachine. Возвращает число записанных строк. */
export async function resyncCorpEventsNow(
  events: CorpEventRow[],
  runInTx: <T>(fn: (q: QueryFn) => Promise<T>) => Promise<T> = withCalendarTransaction
): Promise<number> {
  return runInTx(async (q) => {
    await ensureCorpEventsTable(q);
    await q(`DELETE FROM corp_events WHERE source = 'timemachine'`);
    if (events.length === 0) return 0;

    if (!USE_SQLITE) {
      await q(
        `INSERT INTO corp_events (symbol, ticker, name, event_date, title, label, kind, past, source, updated_at)
         SELECT u.symbol, u.ticker, u.name, u.event_date::date, u.title, u.label, u.kind, u.past, 'timemachine', ${nowSql()}
         FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::boolean[])
           AS u(symbol, ticker, name, event_date, title, label, kind, past)
         ON CONFLICT (symbol, event_date, label) DO UPDATE SET
           ticker = EXCLUDED.ticker,
           name = EXCLUDED.name,
           title = EXCLUDED.title,
           kind = EXCLUDED.kind,
           past = EXCLUDED.past,
           updated_at = ${nowSql()}`,
        [
          events.map((e) => e.symbol),
          events.map((e) => e.ticker),
          events.map((e) => e.name),
          events.map((e) => e.event_date),
          events.map((e) => e.title),
          events.map((e) => e.label),
          events.map((e) => e.kind),
          events.map((e) => e.past),
        ]
      );
    } else {
      for (let i = 0; i < events.length; i += SQLITE_CHUNK) {
        const chunk = events.slice(i, i + SQLITE_CHUNK);
        const values: string[] = [];
        const params: any[] = [];
        chunk.forEach((e, idx) => {
          const b = idx * 8;
          values.push(`($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7}, $${b + 8}, 'timemachine', ${nowSql()})`);
          params.push(e.symbol, e.ticker, e.name, e.event_date, e.title, e.label, e.kind, e.past ? 1 : 0);
        });
        await q(
          `INSERT INTO corp_events (symbol, ticker, name, event_date, title, label, kind, past, source, updated_at)
           VALUES ${values.join(', ')}
           ON CONFLICT (symbol, event_date, label) DO UPDATE SET
             ticker = EXCLUDED.ticker,
             name = EXCLUDED.name,
             title = EXCLUDED.title,
             kind = EXCLUDED.kind,
             past = EXCLUDED.past,
             updated_at = ${nowSql()}`,
          params
        );
      }
    }
    return events.length;
  });
}

let resyncFlight: Promise<void> | null = null;
let pendingEvents: CorpEventRow[] | null = null;

/** Fire-and-forget resync с коалесцингом: повторный срез во время записи не теряется. */
export function scheduleCorpEventsResync(events: CorpEventRow[]): void {
  pendingEvents = events;
  if (resyncFlight) return;

  resyncFlight = (async () => {
    try {
      while (pendingEvents) {
        const batch = pendingEvents;
        pendingEvents = null;
        try {
          const count = await resyncCorpEventsNow(batch);
          invalidateCalendarCache();
          broadcastCalendarRefresh();
          console.log(`[TimeMachine] corp_events resync: ${count} строк`);
        } catch (err: any) {
          console.error('[TimeMachine] corp_events resync failed:', err?.message || err);
        }
      }
    } finally {
      resyncFlight = null;
    }
  })();
}
