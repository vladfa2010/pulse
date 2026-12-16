/**
 * =============================================================================
 * PULSE — TimeMachine: реестр потоков фабрики данных (ТЗ-278, Задача 2)
 * =============================================================================
 *
 * Чистые редьюсеры snapshot/delta для потоков фабрики. Никакого I/O и сокетов —
 * модуль полностью покрывается unit-тестами (эмулятор живёт только в тестах).
 *
 * Протокол (подтверждён живым probe 2026-12-16):
 *   snapshot → payload: { rows: Row[] }
 *   delta    → payload: { action: 'add'|'update'|'remove', row } (level2monsters)
 *              payload: { action: 'replace', rows: Row[] }       (leaders)
 *   level2monsters row: { symbol: 'GTRK@MISX', side: 'bid'|'ask',
 *                         price: '38.2', size: '8886', mult: 15.92 }
 *   leaders row:        { symbol, pct, last, change, turnover, volume } (числа)
 */

export const MONSTERS_CAP = 1000;
export const LEADERS_WARN_THRESHOLD = 500;

export type AnomalyHandler = (kind: string, detail: string) => void;

export interface MonsterRow {
  symbol: string;
  side: 'bid' | 'ask';
  price: string;
  size: string;
  mult: number;
}

export interface LeaderRow {
  symbol: string;
  pct: number;
  last: number;
  change: number;
  turnover: number;
  volume: number;
}

export interface MonsterState {
  rows: Map<string, MonsterRow>;
  updated_at: string | null;
  evictions_total: number;
}

export interface LeadersState {
  rows: LeaderRow[];
  updated_at: string | null;
}

export type TimeMachineState = MonsterState | LeadersState | CalendarStreamState;

export interface StreamDefinition<S = any> {
  product: string;
  version: number;
  partition: string;
  createState(): S;
  /** Возвращает false, если снапшот отклонён (lastSeq не трогаем, старые строки сохраняем). */
  onSnapshot(payload: unknown, state: S, onAnomaly?: AnomalyHandler): boolean;
  /** Возвращает false, если дельта не распознана (lastSeq не двигаем). */
  onDelta(payload: unknown, state: S, onAnomaly?: AnomalyHandler): boolean;
  getRows(state: S): { rows: unknown[]; updated_at: string | null; row_count: number };
  /** Лёгкие метаданные для /status без сортировки всей таблицы. */
  getMeta(state: S): { updated_at: string | null; row_count: number };
  describe(): { product: string; version: number; partition: string; mode: string };
}

/** Ключ строки стакана: один тикер бывает на нескольких ценах и на обеих сторонах. */
export function monsterKey(row: { symbol: string; side: string; price: string | number }): string {
  return `${row.symbol}:${row.side}:${row.price}`;
}

/** null / '' / false / NaN / Infinity не считаются числами (Number(null) === 0 — ловушка). */
function isFiniteNumeric(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return value.trim() !== '' && Number.isFinite(Number(value));
  return false;
}

function isValidMonster(row: any): row is MonsterRow {
  return (
    row !== null &&
    typeof row === 'object' &&
    typeof row.symbol === 'string' &&
    row.symbol.length > 0 &&
    (row.side === 'bid' || row.side === 'ask') &&
    isFiniteNumeric(row.price) &&
    Number(row.price) >= 0 &&
    (row.size === undefined || row.size === null || isFiniteNumeric(row.size)) &&
    isFiniteNumeric(row.mult)
  );
}

function normalizeMonster(row: MonsterRow): MonsterRow {
  return {
    symbol: row.symbol,
    side: row.side,
    price: String(row.price),
    size: String(row.size ?? '0'),
    mult: Number(row.mult),
  };
}

function isValidLeader(row: any): row is LeaderRow {
  return (
    row !== null &&
    typeof row === 'object' &&
    typeof row.symbol === 'string' &&
    row.symbol.length > 0 &&
    isFiniteNumeric(row.pct) &&
    isFiniteNumeric(row.last) &&
    isFiniteNumeric(row.change) &&
    isFiniteNumeric(row.turnover) &&
    isFiniteNumeric(row.volume)
  );
}

type InsertResult = 'inserted' | 'rejected_cap' | 'invalid';

function insertMonster(state: MonsterState, raw: unknown, onAnomaly?: AnomalyHandler): InsertResult {
  if (!isValidMonster(raw)) {
    onAnomaly?.('bad_row', 'invalid monster row');
    return 'invalid';
  }
  const row = normalizeMonster(raw);
  const key = monsterKey(row);
  if (!state.rows.has(key) && state.rows.size >= MONSTERS_CAP) {
    let minKey: string | null = null;
    let minMult = Infinity;
    for (const [k, r] of state.rows) {
      if (r.mult < minMult) {
        minMult = r.mult;
        minKey = k;
      }
    }
    if (minKey !== null) {
      state.evictions_total += 1;
      // Держим топ-1000 по mult: мелкая заявка не вытесняет более крупную.
      if (row.mult <= minMult) {
        onAnomaly?.('cap_eviction', `rejected ${key} (mult=${row.mult} <= min ${minMult})`);
        return 'rejected_cap';
      }
      state.rows.delete(minKey);
      onAnomaly?.('cap_eviction', `evicted ${minKey} (mult=${minMult})`);
    }
  }
  state.rows.set(key, row);
  return 'inserted';
}

export function applyMonsterSnapshot(state: MonsterState, rows: unknown, onAnomaly?: AnomalyHandler): boolean {
  if (!Array.isArray(rows)) {
    onAnomaly?.('bad_snapshot', 'monsters payload.rows is not an array');
    return false;
  }
  state.rows.clear();
  for (const row of rows) insertMonster(state, row, onAnomaly);
  state.updated_at = new Date().toISOString();
  return true;
}

export function applyMonsterDelta(state: MonsterState, payload: any, onAnomaly?: AnomalyHandler): boolean {
  const action = payload?.action;
  const row = payload?.row;

  if (action === 'add') {
    if (insertMonster(state, row, onAnomaly) === 'invalid') return false;
  } else if (action === 'update') {
    if (!isValidMonster(row)) {
      onAnomaly?.('bad_row', 'invalid monster update row');
      return false;
    }
    if (!state.rows.has(monsterKey(row))) {
      onAnomaly?.('update_missing', `${monsterKey(row)} treated as add`);
    }
    insertMonster(state, row, onAnomaly);
  } else if (action === 'remove') {
    if (!row || typeof row.symbol !== 'string' || (row.side !== 'bid' && row.side !== 'ask')) {
      onAnomaly?.('bad_row', 'invalid monster remove row');
      return false;
    }
    if (row.price === undefined || row.price === null || String(row.price).trim() === '') {
      const prefix = `${row.symbol}:${row.side}:`;
      let removed = 0;
      for (const k of Array.from(state.rows.keys())) {
        if (k.startsWith(prefix)) {
          state.rows.delete(k);
          removed += 1;
        }
      }
      if (removed === 0) onAnomaly?.('remove_missing', prefix);
    } else if (!state.rows.delete(monsterKey(row))) {
      onAnomaly?.('remove_missing', monsterKey(row));
    }
  } else {
    onAnomaly?.('bad_action', `unknown monster action ${String(action)}`);
    return false;
  }

  state.updated_at = new Date().toISOString();
  return true;
}

export function applyLeadersRows(state: LeadersState, rows: unknown, onAnomaly?: AnomalyHandler): boolean {
  if (!Array.isArray(rows)) {
    onAnomaly?.('bad_rows', 'leaders rows is not an array');
    return false;
  }
  if (rows.length > LEADERS_WARN_THRESHOLD) {
    onAnomaly?.('over_guard', `leaders rows=${rows.length} > ${LEADERS_WARN_THRESHOLD}`);
  }
  const valid: LeaderRow[] = [];
  for (const r of rows) {
    if (isValidLeader(r)) {
      valid.push({
        symbol: r.symbol,
        pct: Number(r.pct),
        last: Number(r.last),
        change: Number(r.change),
        turnover: Number(r.turnover),
        volume: Number(r.volume),
      });
    } else {
      onAnomaly?.('bad_row', 'invalid leader row');
    }
  }
  state.rows = valid;
  state.updated_at = new Date().toISOString();
  return true;
}

export const monstersStream: StreamDefinition<MonsterState> = {
  product: 'level2monsters',
  version: 1,
  partition: 'all',
  createState: () => ({ rows: new Map(), updated_at: null, evictions_total: 0 }),
  onSnapshot: (payload: any, state, onAnomaly) => applyMonsterSnapshot(state, payload?.rows, onAnomaly),
  onDelta: (payload, state, onAnomaly) => applyMonsterDelta(state, payload, onAnomaly),
  getRows: (state) => ({
    rows: Array.from(state.rows.values()).sort((a, b) => b.mult - a.mult),
    updated_at: state.updated_at,
    row_count: state.rows.size,
  }),
  getMeta: (state) => ({ updated_at: state.updated_at, row_count: state.rows.size }),
  describe: () => ({ product: 'level2monsters', version: 1, partition: 'all', mode: 'snapshot + add/update/remove' }),
};

export const leadersStream: StreamDefinition<LeadersState> = {
  product: 'leaders',
  version: 1,
  partition: 'all',
  createState: () => ({ rows: [], updated_at: null }),
  onSnapshot: (payload: any, state, onAnomaly) => applyLeadersRows(state, payload?.rows, onAnomaly),
  onDelta: (payload: any, state, onAnomaly) => {
    if (payload?.action !== 'replace') {
      onAnomaly?.('bad_action', `unknown leaders action ${String(payload?.action)}`);
      return false;
    }
    return applyLeadersRows(state, payload.rows, onAnomaly);
  },
  getRows: (state) => ({ rows: state.rows, updated_at: state.updated_at, row_count: state.rows.length }),
  getMeta: (state) => ({ updated_at: state.updated_at, row_count: state.rows.length }),
  describe: () => ({ product: 'leaders', version: 1, partition: 'all', mode: 'snapshot + replace / 10 min' }),
};

// ─── Поток calendar → БД corp_events (ТЗ-279) ────────────────────────────────

export const CALENDAR_MAX_INSTRUMENTS = 2000;
export const CALENDAR_MAX_EVENTS_PER_INSTRUMENT = 20;

export type CorpEventKind = 'Дивиденды' | 'Облигации' | 'Другое';

export interface CorpEventRow {
  symbol: string;
  ticker: string;
  name: string;
  event_date: string;
  title: string;
  label: string;
  kind: CorpEventKind;
  past: boolean;
}

export interface CalendarInstrument {
  symbol: string;
  name: string;
  events: Array<{ date: string; label: string; past: boolean }>;
}

export interface CalendarStreamState {
  instruments: CalendarInstrument[];
  events: CorpEventRow[];
  updated_at: string | null;
}

export function classifyCorpLabel(label: string): { title: string; kind: CorpEventKind } {
  const l = label.toLowerCase();
  if (l.includes('дивиденд')) return { title: 'Дивиденд', kind: 'Дивиденды' };
  if (l.includes('купон')) return { title: 'Купон', kind: 'Облигации' };
  if (l.includes('амортизац')) return { title: 'Амортизация', kind: 'Облигации' };
  if (l.includes('оферта')) return { title: 'Оферта', kind: 'Облигации' };
  return { title: label.trim().split(/\s+/)[0] || 'Событие', kind: 'Другое' };
}

function isValidIsoDate(s: unknown): s is string {
  if (typeof s !== 'string') return false;
  const day = s.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const d = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === day;
}

/**
 * Нормализация среза calendar + guards ДО записи в БД:
 *  - ≤ 2000 инструментов;
 *  - ≤ 20 событий на инструмент: ВСЕ будущие (!past) + последние прошедшие.
 *    Фабрика отдаёт события от старых к новым (с 2008 г.), поэтому slice(0, 20)
 *    отрезал бы будущие события — берём хвост по дате.
 *  - past нормализуется строго: у будущих событий поле отсутствует (undefined).
 *  - Дедуп по (symbol, event_date, label) внутри батча перед unnest-INSERT.
 */
export function normalizeCalendarRows(
  rows: unknown,
  onAnomaly?: AnomalyHandler
): { instruments: CalendarInstrument[]; events: CorpEventRow[] } {
  if (!Array.isArray(rows)) return { instruments: [], events: [] };
  if (rows.length > CALENDAR_MAX_INSTRUMENTS) {
    onAnomaly?.('over_guard', `calendar instruments=${rows.length} > ${CALENDAR_MAX_INSTRUMENTS}`);
  }

  const instruments: CalendarInstrument[] = [];
  const events: CorpEventRow[] = [];
  const seenEvents = new Set<string>();

  for (const raw of rows.slice(0, CALENDAR_MAX_INSTRUMENTS)) {
    if (!raw || typeof raw !== 'object' || typeof raw.symbol !== 'string' || !raw.symbol.trim()) {
      onAnomaly?.('bad_row', 'invalid calendar instrument');
      continue;
    }
    const symbol = raw.symbol.trim();
    const ticker = symbol.split('@')[0].toUpperCase();
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : ticker;
    const rawEvents: unknown[] = Array.isArray(raw.events) ? raw.events : [];

    const valid: Array<{ date: string; label: string; past: boolean }> = [];
    for (const e of rawEvents) {
      if (!e || typeof e !== 'object') {
        onAnomaly?.('bad_row', `invalid calendar event ${symbol}`);
        continue;
      }
      const ev = e as { date?: unknown; label?: unknown; past?: unknown };
      if (!isValidIsoDate(ev.date) || typeof ev.label !== 'string' || !ev.label.trim()) {
        onAnomaly?.('bad_row', `invalid calendar event ${symbol}`);
        continue;
      }
      valid.push({ date: ev.date.slice(0, 10), label: ev.label.trim(), past: ev.past === true });
    }
    valid.sort((a, b) => a.date.localeCompare(b.date));

    const future = valid.filter((e) => !e.past);
    const past = valid.filter((e) => e.past);
    const keptPast = future.length >= CALENDAR_MAX_EVENTS_PER_INSTRUMENT
      ? []
      : past.slice(-(CALENDAR_MAX_EVENTS_PER_INSTRUMENT - future.length));
    const kept = [...keptPast, ...future];
    if (rawEvents.length > kept.length) {
      onAnomaly?.('over_guard', `${symbol}: events=${rawEvents.length} capped to ${kept.length}`);
    }

    instruments.push({ symbol, name, events: kept });
    for (const e of kept) {
      const dedupKey = `${symbol}|${e.date}|${e.label}`;
      if (seenEvents.has(dedupKey)) continue;
      seenEvents.add(dedupKey);
      const { title, kind } = classifyCorpLabel(e.label);
      events.push({ symbol, ticker, name, event_date: e.date, title, label: e.label, kind, past: e.past });
    }
  }

  return { instruments, events };
}

export const calendarStream: StreamDefinition<CalendarStreamState> = {
  product: 'calendar',
  version: 1,
  partition: 'all',
  createState: () => ({ instruments: [], events: [], updated_at: null }),
  onSnapshot: (payload: any, state, onAnomaly) => {
    if (!payload || !Array.isArray(payload.rows)) {
      onAnomaly?.('bad_snapshot', 'calendar payload.rows is not an array');
      return false;
    }
    const norm = normalizeCalendarRows(payload.rows, onAnomaly);
    state.instruments = norm.instruments;
    state.events = norm.events;
    state.updated_at = new Date().toISOString();
    return true;
  },
  onDelta: (payload: any, state, onAnomaly) => {
    if (payload?.action !== 'replace' || !Array.isArray(payload.rows)) {
      onAnomaly?.('bad_action', `unknown calendar action ${String(payload?.action)}`);
      return false;
    }
    const norm = normalizeCalendarRows(payload.rows, onAnomaly);
    state.instruments = norm.instruments;
    state.events = norm.events;
    state.updated_at = new Date().toISOString();
    return true;
  },
  getRows: (state) => ({ rows: state.instruments, updated_at: state.updated_at, row_count: state.instruments.length }),
  getMeta: (state) => ({ updated_at: state.updated_at, row_count: state.instruments.length }),
  describe: () => ({ product: 'calendar', version: 1, partition: 'all', mode: 'snapshot + replace / 24h → corp_events' }),
};

// В общий WSS-сокет входят только real-time потоки. calendarStream вынесен в
// calendarFetcher.ts: фабрика закрывает сокет кодом 1013 через ~15 мс после
// тяжёлого снапшота calendar, что роняло бы monsters/leaders (ТЗ-279).
export const STREAMS: StreamDefinition[] = [monstersStream, leadersStream];
