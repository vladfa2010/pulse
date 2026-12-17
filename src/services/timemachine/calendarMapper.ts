/**
 * =============================================================================
 * PULSE — TimeMachine: маппер потока calendar в формат пайплайна календаря (ТЗ-279 v2)
 * =============================================================================
 *
 * Чистая функция mapCalendarRows: массив инструментов фабрики → NormalizedEvent[]
 * для validateProviderSlice / ingestProviderSlice('timemachine', …).
 *
 * Особенности живого протокола и требования ИБ-аудита:
 *   - symbol приходит как 'SBER@MISX' → ticker нормализуем до 'SBER' (иначе
 *     фронтовый matchPortfolio по tag_id не сматчит компанию);
 *   - у будущих событий поле past отсутствует (undefined), у прошедших past: true;
 *     дополнительно отсекаем даты вне [serverDate − 2 … serverDate + 400] дней,
 *     чтобы прошедшие без флага не раздували архив, а «2099 год» не гасил stale;
 *   - лимиты длин строк и числа сканируемых events на инструмент — до сортировки;
 *   - guard ≤ 2000 инструментов применяется ПОСЛЕ отбора инструментов с будущими
 *     событиями (в живом потоке > 4900 инструментов, пустые не должны вытеснять нужные);
 *   - события сортируются детерминированно (date, ticker, title) — стабильный SHA-256.
 */

import { NormalizedEvent, detectKind, detectStatus } from '../calendarAdapters';
import { getWeekday } from '../calendarAdapters/dateUtils';

export const CALENDAR_MAX_INSTRUMENTS = 2000;
export const CALENDAR_MAX_EVENTS_PER_INSTRUMENT = 20;
export const CALENDAR_MAX_SCANNED_EVENTS_PER_INSTRUMENT = 500;
export const CALENDAR_MAX_LABEL_LEN = 300;
export const CALENDAR_MAX_NAME_LEN = 200;
export const CALENDAR_MAX_TICKER_LEN = 20;
export const CALENDAR_PAST_GRACE_DAYS = 2;
export const CALENDAR_MAX_FUTURE_DAYS = 400;

export interface CalendarStreamEvent {
  date: string;
  label: string;
  past?: boolean;
}

export interface CalendarStreamRow {
  symbol: string;
  name?: string;
  events?: CalendarStreamEvent[];
}

export type CalendarAnomalyHandler = (kind: string, detail: string) => void;

export interface MapCalendarOptions {
  serverDate?: string;
  onAnomaly?: CalendarAnomalyHandler;
}

export interface MappedCalendarSlice {
  events: NormalizedEvent[];
  warnings: string[];
  instruments: number;
  skippedPast: number;
}

function isValidIsoDate(s: unknown): s is string {
  if (typeof s !== 'string') return false;
  const day = s.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const d = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === day;
}

function shiftDate(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function mapCalendarRows(
  rows: unknown,
  options: MapCalendarOptions = {}
): MappedCalendarSlice {
  const { serverDate, onAnomaly } = options;
  const warnings: string[] = [];
  if (!Array.isArray(rows)) {
    return { events: [], warnings: ['payload.rows is not an array'], instruments: 0, skippedPast: 0 };
  }

  const minDate = serverDate ? shiftDate(serverDate, -CALENDAR_PAST_GRACE_DAYS) : null;
  const maxDate = serverDate ? shiftDate(serverDate, CALENDAR_MAX_FUTURE_DAYS) : null;

  const events: NormalizedEvent[] = [];
  const seen = new Set<string>();
  let instrumentsWithFuture = 0;
  let skippedPast = 0;
  let skippedInvalid = 0;
  let skippedOutOfRange = 0;
  let skippedByCap = 0;

  for (const raw of rows) {
    if (!raw || typeof raw !== 'object' || typeof (raw as CalendarStreamRow).symbol !== 'string' || !(raw as CalendarStreamRow).symbol.trim()) {
      skippedInvalid += 1;
      continue;
    }
    const row = raw as CalendarStreamRow;
    const rawTicker = row.symbol.trim().split('@')[0].trim().toUpperCase();
    const ticker = (rawTicker || 'UNKNOWN').slice(0, CALENDAR_MAX_TICKER_LEN);
    const name = (typeof row.name === 'string' && row.name.trim() ? row.name.trim() : ticker).slice(0, CALENDAR_MAX_NAME_LEN);

    const rawEvents = Array.isArray(row.events) ? row.events : [];
    if (rawEvents.length > CALENDAR_MAX_SCANNED_EVENTS_PER_INSTRUMENT) {
      onAnomaly?.('over_guard', `${ticker}: events=${rawEvents.length}, scan capped at ${CALENDAR_MAX_SCANNED_EVENTS_PER_INSTRUMENT}`);
    }
    const future: Array<{ date: string; title: string }> = [];
    for (const e of rawEvents.slice(0, CALENDAR_MAX_SCANNED_EVENTS_PER_INSTRUMENT)) {
      if (!e || typeof e !== 'object') {
        skippedInvalid += 1;
        continue;
      }
      if (e.past === true) {
        skippedPast += 1;
        continue;
      }
      if (!isValidIsoDate(e.date) || typeof e.label !== 'string' || !e.label.trim()) {
        skippedInvalid += 1;
        continue;
      }
      const day = e.date.slice(0, 10);
      if ((minDate && day < minDate) || (maxDate && day > maxDate)) {
        skippedOutOfRange += 1;
        continue;
      }
      future.push({ date: day, title: e.label.trim().slice(0, CALENDAR_MAX_LABEL_LEN) });
    }
    if (future.length === 0) continue;

    instrumentsWithFuture += 1;
    if (instrumentsWithFuture > CALENDAR_MAX_INSTRUMENTS) {
      skippedByCap += future.length;
      continue;
    }

    future.sort((a, b) => a.date.localeCompare(b.date));
    const kept = future.slice(0, CALENDAR_MAX_EVENTS_PER_INSTRUMENT);
    if (future.length > kept.length) {
      onAnomaly?.('over_guard', `${ticker}: future events=${future.length} capped to ${kept.length}`);
    }

    for (const e of kept) {
      const kind = detectKind(e.title);
      const dedupKey = `${e.date}|${e.title}|${kind}|${ticker}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      events.push({
        date: e.date,
        weekday: getWeekday(e.date),
        title: e.title,
        kind,
        status: detectStatus(e.title),
        companies: [{ name, ticker }],
      });
    }
  }

  if (instrumentsWithFuture > CALENDAR_MAX_INSTRUMENTS) {
    onAnomaly?.('over_guard', `calendar instruments with future=${instrumentsWithFuture} > ${CALENDAR_MAX_INSTRUMENTS}`);
    warnings.push(`инструментов с будущими событиями ${instrumentsWithFuture}, обрезано до ${CALENDAR_MAX_INSTRUMENTS}`);
  }
  // Детерминированный порядок — SHA-256 не зависит от перестановки инструментов фабрикой
  events.sort((a, b) => {
    const ta = a.companies[0]?.ticker || '';
    const tb = b.companies[0]?.ticker || '';
    return a.date.localeCompare(b.date) || ta.localeCompare(tb) || a.title.localeCompare(b.title, 'ru');
  });

  if (skippedPast > 0) warnings.push(`пропущено прошедших: ${skippedPast}`);
  if (skippedOutOfRange > 0) warnings.push(`пропущено вне окна [−2…+400 дн.]: ${skippedOutOfRange}`);
  if (skippedInvalid > 0) warnings.push(`пропущено некорректных записей: ${skippedInvalid}`);
  return { events, warnings, instruments: Math.min(instrumentsWithFuture, CALENDAR_MAX_INSTRUMENTS), skippedPast };
}
