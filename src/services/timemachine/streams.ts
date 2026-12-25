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
export const LEADERS_CAP = 1000;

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

export type TimeMachineState = MonsterState | LeadersState;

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
  const valid: MonsterRow[] = [];
  let invalid = 0;
  for (const raw of rows) {
    if (isValidMonster(raw)) valid.push(normalizeMonster(raw));
    else invalid += 1;
  }
  if (invalid > 0) onAnomaly?.('bad_row', `${invalid} invalid monster row(s) in snapshot`);
  if (valid.length > MONSTERS_CAP) {
    valid.sort((a, b) => b.mult - a.mult);
    state.evictions_total += valid.length - MONSTERS_CAP;
    onAnomaly?.('cap_eviction', `snapshot monsters=${valid.length} capped to top ${MONSTERS_CAP} by mult`);
    valid.length = MONSTERS_CAP;
  }
  for (const row of valid) state.rows.set(monsterKey(row), row);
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
  let invalid = 0;
  for (const r of rows.slice(0, LEADERS_CAP * 2)) {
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
      invalid += 1;
    }
  }
  if (invalid > 0) onAnomaly?.('bad_row', `${invalid} invalid leader row(s)`);
  if (valid.length > LEADERS_CAP) {
    onAnomaly?.('cap_eviction', `leaders valid=${valid.length} capped to ${LEADERS_CAP}`);
    valid.length = LEADERS_CAP;
  }
  state.rows = valid;
  state.updated_at = new Date().toISOString();
  return true;
}

export const monstersStream: StreamDefinition<MonsterState> = {  product: 'level2monsters',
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

// ─── Объёмные аномалии (ТЗ-284, Задача 1): volumeDay / volumeHour / volume15m ───
// Строка фабрики: { symbol, ticker, name, volume, avg7d, dayRatio, hourVol,
// hourRatio, m15Vol, m15Ratio }; дельта replace; порог отбора ≥ 2.0 к avg7d —
// на стороне фабрики. Клиент только нормализует и капает.

export const VOLUME_CAP = 1000;
export const VOLUME_WARN_THRESHOLD = 500;

export interface VolumeRow {
  symbol: string;
  ticker: string;
  name: string;
  volume: number;
  avg7d: number;
  dayRatio: number;
  hourVol: number;
  hourRatio: number;
  m15Vol: number;
  m15Ratio: number;
}

export interface VolumeState {
  rows: VolumeRow[];
  updated_at: string | null;
}

function isValidVolumeRow(row: any): row is VolumeRow {
  return (
    row !== null &&
    typeof row === 'object' &&
    typeof row.symbol === 'string' &&
    row.symbol.length > 0 &&
    typeof row.ticker === 'string' &&
    typeof row.name === 'string' &&
    isFiniteNumeric(row.volume) &&
    isFiniteNumeric(row.avg7d) &&
    isFiniteNumeric(row.dayRatio) &&
    isFiniteNumeric(row.hourVol) &&
    isFiniteNumeric(row.hourRatio) &&
    isFiniteNumeric(row.m15Vol) &&
    isFiniteNumeric(row.m15Ratio)
  );
}

export function applyVolumeRows(state: VolumeState, rows: unknown, onAnomaly?: AnomalyHandler): boolean {
  if (!Array.isArray(rows)) {
    onAnomaly?.('bad_rows', 'volume rows is not an array');
    return false;
  }
  if (rows.length > VOLUME_WARN_THRESHOLD) {
    onAnomaly?.('over_guard', `volume rows=${rows.length} > ${VOLUME_WARN_THRESHOLD}`);
  }
  const valid: VolumeRow[] = [];
  let invalid = 0;
  for (const r of rows.slice(0, VOLUME_CAP * 2)) {
    if (isValidVolumeRow(r)) {
      valid.push({
        symbol: r.symbol,
        ticker: r.ticker,
        name: r.name,
        volume: Number(r.volume),
        avg7d: Number(r.avg7d),
        dayRatio: Number(r.dayRatio),
        hourVol: Number(r.hourVol),
        hourRatio: Number(r.hourRatio),
        m15Vol: Number(r.m15Vol),
        m15Ratio: Number(r.m15Ratio),
      });
    } else {
      invalid += 1;
    }
  }
  if (invalid > 0) onAnomaly?.('bad_row', `${invalid} invalid volume row(s)`);
  if (valid.length > VOLUME_CAP) {
    onAnomaly?.('cap_eviction', `volume valid=${valid.length} capped to ${VOLUME_CAP}`);
    valid.length = VOLUME_CAP;
  }
  state.rows = valid;
  state.updated_at = new Date().toISOString();
  return true;
}

function createVolumeStream(product: string): StreamDefinition<VolumeState> {
  return {
    product,
    version: 1,
    partition: 'all',
    createState: () => ({ rows: [], updated_at: null }),
    onSnapshot: (payload: any, state, onAnomaly) => applyVolumeRows(state, payload?.rows, onAnomaly),
    onDelta: (payload: any, state, onAnomaly) => {
      if (payload?.action !== 'replace') {
        onAnomaly?.('bad_action', `unknown ${product} action ${String(payload?.action)}`);
        return false;
      }
      return applyVolumeRows(state, payload.rows, onAnomaly);
    },
    getRows: (state) => ({ rows: state.rows, updated_at: state.updated_at, row_count: state.rows.length }),
    getMeta: (state) => ({ updated_at: state.updated_at, row_count: state.rows.length }),
    describe: () => ({ product, version: 1, partition: 'all', mode: 'snapshot + replace' }),
  };
}

export const volumeDayStream = createVolumeStream('volumeDay');
export const volumeHourStream = createVolumeStream('volumeHour');
export const volume15mStream = createVolumeStream('volume15m');

// В общий WSS-сокет входят только real-time потоки. Поток calendar вынесен в
// calendarFetcher.ts + calendarMapper.ts (ТЗ-279 v2): фабрика закрывает сокет
// кодом 1013 через ~15 мс после тяжёлого снапшота calendar.
export const STREAMS: StreamDefinition[] = [
  monstersStream,
  leadersStream,
  volumeDayStream,
  volumeHourStream,
  volume15mStream,
];
