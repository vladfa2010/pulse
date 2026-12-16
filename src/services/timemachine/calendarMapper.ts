/**
 * =============================================================================
 * PULSE — TimeMachine: маппер потока calendar в формат пайплайна календаря (ТЗ-279 v2)
 * =============================================================================
 *
 * Чистая функция mapCalendarRows: массив инструментов фабрики → NormalizedEvent[]
 * для validateProviderSlice / ingestProviderSlice('timemachine', …).
 *
 * Особенности живого протокола фабрики (проверено probe 2026-12-17):
 *   - symbol приходит как 'SBER@MISX' → ticker нормализуем до 'SBER' (иначе
 *     фронтовый matchPortfolio по tag_id не сматчит компанию);
 *   - у будущих событий поле past отсутствует (undefined), у прошедших past: true;
 *   - события идут от старых к новым (с 2008 г.), поэтому cap ≤ 20 применяем
 *     к БУДУЩИМ событиям после пропуска past (иначе отрезали бы будущее).
 */

import { NormalizedEvent, detectKind, detectStatus } from '../calendarAdapters';
import { getWeekday } from '../calendarAdapters/dateUtils';

export const CALENDAR_MAX_INSTRUMENTS = 2000;
export const CALENDAR_MAX_EVENTS_PER_INSTRUMENT = 20;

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

export function mapCalendarRows(
  rows: unknown,
  onAnomaly?: CalendarAnomalyHandler
): MappedCalendarSlice {
  const warnings: string[] = [];
  if (!Array.isArray(rows)) {
    return { events: [], warnings: ['payload.rows is not an array'], instruments: 0, skippedPast: 0 };
  }
  if (rows.length > CALENDAR_MAX_INSTRUMENTS) {
    onAnomaly?.('over_guard', `calendar instruments=${rows.length} > ${CALENDAR_MAX_INSTRUMENTS}`);
  }

  const events: NormalizedEvent[] = [];
  const seen = new Set<string>();
  let instruments = 0;
  let skippedPast = 0;
  let skippedInvalid = 0;

  for (const raw of rows.slice(0, CALENDAR_MAX_INSTRUMENTS)) {
    if (!raw || typeof raw !== 'object' || typeof (raw as CalendarStreamRow).symbol !== 'string' || !(raw as CalendarStreamRow).symbol.trim()) {
      skippedInvalid += 1;
      continue;
    }
    const row = raw as CalendarStreamRow;
    const symbol = row.symbol.trim();
    const ticker = symbol.split('@')[0].trim().toUpperCase();
    const name = typeof row.name === 'string' && row.name.trim() ? row.name.trim() : ticker;
    instruments += 1;

    const rawEvents = Array.isArray(row.events) ? row.events : [];
    const future: Array<{ date: string; title: string }> = [];
    for (const e of rawEvents) {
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
      future.push({ date: e.date.slice(0, 10), title: e.label.trim() });
    }
    future.sort((a, b) => a.date.localeCompare(b.date));
    const kept = future.slice(0, CALENDAR_MAX_EVENTS_PER_INSTRUMENT);
    if (future.length > kept.length) {
      onAnomaly?.('over_guard', `${symbol}: future events=${future.length} capped to ${kept.length}`);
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

  if (skippedPast > 0) warnings.push(`пропущено прошедших: ${skippedPast}`);
  if (skippedInvalid > 0) warnings.push(`пропущено некорректных записей: ${skippedInvalid}`);
  return { events, warnings, instruments, skippedPast };
}
