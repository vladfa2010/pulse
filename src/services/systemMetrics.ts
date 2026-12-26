/**
 * =============================================================================
 * PULSE — ТЗ-292: системные метрики для админ-табы «Система»
 * =============================================================================
 *
 * Реестр провайдеров метрик (плагин-расширяемость): новый источник = одна
 * registerMetricProvider() + (опц.) поле в UI-карте — plumbing не трогаем.
 *
 * Провайдеры v1:
 *   pools      — getPoolMetrics() (ТЗ-289): per-pool total/idle/waiting/…
 *   process    — rssMb, heapUsedMb (v8), cpuUserSec/cpuSystemSec, eventLoopLagMs
 *   pgActivity — counts из pg_stat_activity по application_name/state (bg-пул)
 *   tagMatcher — последние метрики ТЗ-291 (getLastTagMatcherMetrics)
 *   boot       — bootTs, quiet/grace, фазовые метки (ТЗ-290)
 *   timers     — статус диспетчера таймеров (ТЗ-290.5): getDispatcherState()
 *
 * Сбор снапшота:
 *   - по запросу (GET /api/admin/system/snapshot), кэш 5 с — авторефреш
 *     админки не долбит сбор;
 *   - ошибка провайдера → {error: msg} в его слоте, снапшот не падает;
 *   - весь сбор идёт внутри runInBg (ТЗ-289): запросы снапшота видны в
 *     pg_stat_activity с application_name='pulse-bg' и не едят web-пул.
 *
 * Ring buffer (30 минут истории для sparkline): фоновый сбор числовых
 * скаляров раз в 30 с, 60 точек, in-memory. Без новых таблиц БД; теряется
 * при рестарте (история эфемерна по смыслу, ТЗ-292 §5).
 *
 * newsPipeline — v2 (нужна инвазивная инструментация NewsProcessor).
 */

import * as v8 from 'v8';
import { getPoolMetrics, query } from '../config/db';
import { runInBg } from '../config/db-pool-context'; // ТЗ-289: снапшот не ест web-пул
import {
  bootTs,
  isBootQuiet,
  isBootGrace,
  getBootEvents,
  getDispatcherState,
  BOOT_QUIET_MIN,
  BOOT_GRACE_MIN,
} from './bootSchedule';
import { getLastTagMatcherMetrics } from './smartTagMatcher';

// ─── Реестр провайдеров ─────────────────────────────────────────────────────

export interface MetricProvider {
  key: string;
  title: string;
  collect: () => Promise<Record<string, unknown>>;
}

const registry = new Map<string, MetricProvider>();

/** Зарегистрировать (или заменить) провайдер метрик. */
export function registerMetricProvider(p: MetricProvider): void {
  registry.set(p.key, p);
}

/** Список провайдеров (для самодиагностики снапшота). */
export function listMetricProviders(): MetricProvider[] {
  return [...registry.values()];
}

// ─── Снапшот ────────────────────────────────────────────────────────────────

export interface SystemSnapshot {
  generatedAt: string;
  uptimeSec: number;
  providers: Record<string, Record<string, unknown>>;
}

/** Кэш снапшота, мс (env SYSTEM_METRICS_CACHE_MS; критерий 6 ТЗ-292: 5 с). */
const SNAPSHOT_CACHE_MS = Math.max(
  100,
  parseInt(process.env.SYSTEM_METRICS_CACHE_MS || '', 10) || 5000,
);

let cachedSnapshot: SystemSnapshot | null = null;
let cachedAt = 0;
let inFlight: Promise<SystemSnapshot> | null = null;
let collectCount = 0;

async function collectProvider(p: MetricProvider): Promise<Record<string, unknown>> {
  try {
    const data = await p.collect();
    return data && typeof data === 'object' ? data : { skipped: true };
  } catch (err: any) {
    // Ошибка провайдера не роняет снапшот (ТЗ-292 §3): плашка в UI.
    return { error: String(err?.message || err).slice(0, 300) };
  }
}

async function doCollect(): Promise<SystemSnapshot> {
  const providers = listMetricProviders();
  const settled = await Promise.all(providers.map((p) => collectProvider(p)));
  const out: Record<string, Record<string, unknown>> = {};
  providers.forEach((p, i) => {
    out[p.key] = settled[i];
  });
  return { generatedAt: new Date().toISOString(), uptimeSec: Math.round(process.uptime()), providers: out };
}

/**
 * Актуальный снапшот. Кэш 5 с: повторные вызовы в окне кэша отдают
 * предыдущий снапшот без повторного сбора (счётчик — getSnapshotStats()).
 * Параллельные вызовы вне кэша шарят один in-flight сбор.
 */
export function collectSnapshot(force = false): Promise<SystemSnapshot> {
  const now = Date.now();
  if (!force && cachedSnapshot && now - cachedAt < SNAPSHOT_CACHE_MS) {
    return Promise.resolve(cachedSnapshot);
  }
  if (inFlight) return inFlight;
  inFlight = doCollect()
    .then((s) => {
      cachedSnapshot = s;
      cachedAt = Date.now();
      collectCount++;
      return s;
    })
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}

/** Статистика сборов (критерий 6: 3 быстрых запроса → один сбор). */
export function getSnapshotStats(): { collectCount: number; lastCollectAt: number | null } {
  return { collectCount, lastCollectAt: cachedAt || null };
}

// ─── Провайдер: pools (ТЗ-289) ──────────────────────────────────────────────

async function collectPools(): Promise<Record<string, unknown>> {
  const metrics = getPoolMetrics();
  const byName: Record<string, unknown> = {};
  for (const m of metrics) byName[m.name] = m;
  return { pools: metrics, byName };
}

// ─── Провайдер: process ─────────────────────────────────────────────────────

// Сэмплер лага event loop: раз в 200 мс ставим setImmediate и меряем дельту
// от тика таймера до фактического исполнения (задержка петли ≈ лаг).
let eventLoopLagMs = 0;
const lagSampler = setInterval(() => {
  const t0 = Date.now();
  setImmediate(() => {
    eventLoopLagMs = Date.now() - t0;
  });
}, 200);
if (typeof lagSampler.unref === 'function') lagSampler.unref();

async function collectProcess(): Promise<Record<string, unknown>> {
  const heap = v8.getHeapStatistics();
  const cpu = process.cpuUsage();
  const rssMb = Math.round((process.memoryUsage().rss / 1024 / 1024) * 10) / 10;
  const heapUsedMb = Math.round((heap.used_heap_size / 1024 / 1024) * 10) / 10;
  return {
    rssMb,
    heapUsedMb,
    cpuUserSec: Math.round(cpu.user / 1e6 * 10) / 10,
    cpuSystemSec: Math.round(cpu.system / 1e6 * 10) / 10,
    uptimeSec: Math.round(process.uptime()),
    eventLoopLagMs,
  };
}

// ─── Провайдер: pgActivity ──────────────────────────────────────────────────

const USE_SQLITE = process.env.USE_SQLITE === 'true';

async function collectPgActivity(): Promise<Record<string, unknown>> {
  if (USE_SQLITE) return { skipped: true, reason: 'sqlite' };
  const r = await runInBg(() =>
    query(
      `SELECT application_name, state, COUNT(*)::int AS count
       FROM pg_stat_activity
       GROUP BY application_name, state
       ORDER BY count DESC`,
    ),
  );
  const byApp: Record<string, number> = {};
  const byState: Record<string, number> = {};
  let total = 0;
  for (const row of r.rows) {
    const n = Number(row.count) || 0;
    total += n;
    byApp[row.application_name || '(unknown)'] = (byApp[row.application_name || '(unknown)'] || 0) + n;
    byState[row.state || '(unknown)'] = (byState[row.state || '(unknown)'] || 0) + n;
  }
  return { total, byApp, byState };
}

// ─── Провайдер: tagMatcher (ТЗ-291) ─────────────────────────────────────────

async function collectTagMatcher(): Promise<Record<string, unknown>> {
  const m = getLastTagMatcherMetrics();
  if (!m) return { skipped: true, reason: 'no_run_yet' };
  return { ...m };
}

// ─── Провайдер: boot (ТЗ-290) ───────────────────────────────────────────────

async function collectBoot(): Promise<Record<string, unknown>> {
  const events: Record<string, number> = {};
  for (const [name, ms] of getBootEvents()) events[name] = ms;
  return {
    bootTs: new Date(bootTs).toISOString(),
    quiet: isBootQuiet(),
    grace: isBootGrace(),
    quietMin: BOOT_QUIET_MIN,
    graceMin: BOOT_GRACE_MIN,
    events,
  };
}

// ─── Провайдер: timers (ТЗ-290.5) ───────────────────────────────────────────

async function collectTimers(): Promise<Record<string, unknown>> {
  const state = getDispatcherState();
  return { ...state, registrySize: state.entries.length };
}

// ─── Ring buffer (спарклайны, 30 мин × 30 с) ────────────────────────────────

export interface SeriesPoint {
  ts: number;
  webTotal: number;
  webWaiting: number;
  bgTotal: number;
  bgWaiting: number;
  rssMb: number;
  heapUsedMb: number;
  tagMatcherRegexTests: number;
}

const SERIES_MAX_POINTS = 60;
const SERIES_INTERVAL_MS = Math.max(
  1000,
  parseInt(process.env.SYSTEM_METRICS_SERIES_MS || '', 10) || 30_000,
);

const seriesBuffer: SeriesPoint[] = [];

/** Добавить точку в ring buffer (сдвиг при переполнении 60). */
export function pushSeriesPoint(p: SeriesPoint): void {
  seriesBuffer.push(p);
  if (seriesBuffer.length > SERIES_MAX_POINTS) seriesBuffer.shift();
}

/** Последние N (≤60) точек ряда — для GET /api/admin/system/series. */
export function getSeries(points = SERIES_MAX_POINTS): SeriesPoint[] {
  const n = Math.min(Math.max(1, Math.floor(points) || SERIES_MAX_POINTS), SERIES_MAX_POINTS);
  return seriesBuffer.slice(-n);
}

/** Текущие скаляры для точки ряда (без полного снапшота — дёшево). */
function collectSeriesScalars(): SeriesPoint {
  const pools = getPoolMetrics();
  const web = pools.find((p) => p.name === 'web');
  const bg = pools.find((p) => p.name === 'bg');
  const heap = v8.getHeapStatistics();
  const tm = getLastTagMatcherMetrics();
  return {
    ts: Date.now(),
    webTotal: web?.totalCount ?? 0,
    webWaiting: web?.waitingCount ?? 0,
    bgTotal: bg?.totalCount ?? 0,
    bgWaiting: bg?.waitingCount ?? 0,
    rssMb: Math.round((process.memoryUsage().rss / 1024 / 1024) * 10) / 10,
    heapUsedMb: Math.round((heap.used_heap_size / 1024 / 1024) * 10) / 10,
    tagMatcherRegexTests: tm?.regexTests ?? 0,
  };
}

let seriesTimer: NodeJS.Timeout | null = null;

/**
 * Фоновый сбор ring buffer (раз в 30 с). Идемпотентно; вызывается из index.ts
 * при старте. unref — не держит процесс (диспетчер и так живёт).
 */
export function startSeriesCollector(): void {
  if (seriesTimer) return;
  seriesTimer = setInterval(() => {
    try {
      pushSeriesPoint(collectSeriesScalars());
    } catch {
      // ring buffer не должен ронять процесс
    }
  }, SERIES_INTERVAL_MS);
  if (typeof seriesTimer.unref === 'function') seriesTimer.unref();
}

// ─── Встроенные провайдеры v1 ───────────────────────────────────────────────

function registerBuiltinProviders(): void {
  registerMetricProvider({ key: 'pools', title: 'Пулы БД', collect: collectPools });
  registerMetricProvider({ key: 'process', title: 'Процесс', collect: collectProcess });
  registerMetricProvider({ key: 'pgActivity', title: 'PG-активность', collect: collectPgActivity });
  registerMetricProvider({ key: 'tagMatcher', title: 'TagMatcher', collect: collectTagMatcher });
  registerMetricProvider({ key: 'boot', title: 'Boot-окно', collect: collectBoot });
  registerMetricProvider({ key: 'timers', title: 'Таймеры', collect: collectTimers });
}

registerBuiltinProviders();

// ─── Тестовые хуки ──────────────────────────────────────────────────────────

/** Сброс реестра к встроенным провайдерам (тесты ТЗ-292). */
export function __resetMetricRegistryForTests(): void {
  registry.clear();
  registerBuiltinProviders();
  cachedSnapshot = null;
  cachedAt = 0;
  collectCount = 0;
}
