/**
 * =============================================================================
 * ТЗ-290 — Boot-окно: тихое окно первых тиков, boot-grace, профилирование, BootReport
 * =============================================================================
 *
 * Контекст (инцидент 26.12): после рестарта бэкенда все фоновые контуры
 * просыпались почти одновременно (пул выжат мгновенно → connection timeout,
 * CPU main-thread 100%), login/лента лежали 15–28 минут.
 *
 * Что даёт этот модуль:
 *   1. Тихое окно (BOOT_QUIET_MIN, default 10 мин) — первые тики тяжёлых
 *      контуров переносятся за окно через afterBootQuiet(). HTTP в это время
 *      не трогаем: listen стартует сразу (здоровье проверяет /api/health).
 *   2. Boot-grace (BOOT_GRACE_MIN, default 20 мин) — контуры, которые всё же
 *      тикают в окне (интервалы), работают в щадящем режиме: уменьшенные
 *      батчи (bootGraceBatchCap), паузы между чанками (NewsProcessor).
 *   3. Boot CPU-профилирование — NODE_OPTIONS собирается в compose при
 *      BOOT_CPU_PROF=true (см. docker-compose.yml); здесь — ротация профилей
 *      (3 последних .cpuprofile) при старте.
 *   4. BootReport — разовый лог `[BootReport]` через ~25 мин после старта:
 *      длительности фаз (listen → migrations → quiet end), max RSS
 *      (/proc/self/status VmHWM — пик с момента старта процесса) и счётчики
 *      пулов из getPoolMetrics() (ТЗ-289).
 *
 * Лог-маркеры: `[Boot] listen`, `[Boot] migrations done`,
 * `[Boot] quiet window start/end`, `[Boot] first tick <name> at +Tmin`,
 * `[BootGrace] active (<contour>)`, `[BootReport]`.
 *
 * Модуль намеренно без зависимостей от config/db — юнит-тесты без PostgreSQL.
 */

import * as fs from 'fs';
import * as path from 'path';

// ─── Boot timestamp и окна ──────────────────────────────────────────────────

/** Момент старта процесса (мс epoch) — начало boot-окна. */
export const bootTs: number = Date.now();

/** Тихое окно, мин (env BOOT_QUIET_MIN). В окне первые тики перенесены. */
export const BOOT_QUIET_MIN: number = parsePositiveFloat(process.env.BOOT_QUIET_MIN, 10);

/** Boot-grace, мин (env BOOT_GRACE_MIN). В окне — щадящие батчи/паузы. */
export const BOOT_GRACE_MIN: number = parsePositiveFloat(process.env.BOOT_GRACE_MIN, 20);

/** Задержка BootReport, мин (env BOOT_REPORT_MIN). */
export const BOOT_REPORT_MIN: number = parsePositiveFloat(process.env.BOOT_REPORT_MIN, 25);

const QUIET_MS = BOOT_QUIET_MIN * 60_000;
const GRACE_MS = BOOT_GRACE_MIN * 60_000;

function parsePositiveFloat(raw: string | undefined, fallback: number): number {
  const v = parseFloat(raw || '');
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

/** true, пока идёт тихое окно (первые BOOT_QUIET_MIN минут после старта). */
export function isBootQuiet(now: number = Date.now()): boolean {
  return now - bootTs < QUIET_MS;
}

/** true, пока идёт boot-grace (первые BOOT_GRACE_MIN минут после старта). */
export function isBootGrace(now: number = Date.now()): boolean {
  return now - bootTs < GRACE_MS;
}

// ─── Фазовые метки (для BootReport) ─────────────────────────────────────────

/** name → мс от bootTs. Первая метка выигрывает (не перезаписываем). */
const bootEvents = new Map<string, number>();

/** Отметить фазу boot (например 'listen', 'migrations'). at — мс epoch. */
export function markBootEvent(name: string, at: number = Date.now()): void {
  if (!bootEvents.has(name)) bootEvents.set(name, at - bootTs);
}

/** Метки фаз: копия Map (name → мс от старта). */
export function getBootEvents(): ReadonlyMap<string, number> {
  return bootEvents;
}

// ─── Маркеры тихого окна ────────────────────────────────────────────────────

/**
 * Лог-маркеры `[Boot] quiet window start/end`. Старт — сразу (момент вызова,
 * т.е. начало старта сервера), конец — по таймеру в конце тихого окна.
 */
export function startQuietWindowMarkers(isShuttingDown?: () => boolean): void {
  console.log(`[Boot] quiet window start (${BOOT_QUIET_MIN} min, grace ${BOOT_GRACE_MIN} min)`);
  setTimeout(() => {
    if (isShuttingDown?.()) return;
    console.log(`[Boot] quiet window end (+${BOOT_QUIET_MIN} min)`);
  }, Math.max(0, QUIET_MS - (Date.now() - bootTs)));
}

/**
 * Запланировать первый тик контура на конец тихого окна + offsetMin.
 * При срабатывании проверяет shuttingDown: тик не выполняется, пишется skip.
 * Логирует `[Boot] first tick <name> at +Tmin`.
 *
 * @returns NodeJS.Timeout — можно clearTimeout при необходимости.
 */
export function afterBootQuiet(
  name: string,
  fn: () => void,
  offsetMin = 0,
  isShuttingDown?: () => boolean,
): NodeJS.Timeout {
  const delayMs = Math.max(0, QUIET_MS + offsetMin * 60_000 - (Date.now() - bootTs));
  const totalMin = BOOT_QUIET_MIN + offsetMin;
  return setTimeout(() => {
    if (isShuttingDown?.()) {
      console.log(`[Boot] first tick ${name} skipped (shutdown)`);
      return;
    }
    console.log(`[Boot] first tick ${name} at +${totalMin}min`);
    try {
      fn();
    } catch (err: any) {
      console.error(`[Boot] first tick ${name} failed:`, err?.message);
    }
  }, delayMs);
}

// ─── Boot-grace helpers ─────────────────────────────────────────────────────

const graceLoggedContours = new Set<string>();

/**
 * Если сейчас boot-grace: при первом вызове для контура пишет
 * `[BootGrace] active (<contour>)<extra>`. Повторные вызовы молчат.
 * Вне grace — молчит. Возвращает true, если окно активно.
 */
export function logBootGraceOnce(contour: string, extra = ''): boolean {
  if (!isBootGrace()) return false;
  if (graceLoggedContours.has(contour)) return true;
  graceLoggedContours.add(contour);
  console.log(`[BootGrace] active (${contour})${extra}`);
  return true;
}

/**
 * Cap батча в boot-grace: min(обычный, referenceBatch / 2) — окно grace
 * обрабатывает очереди вдвое медленнее обычного (ТЗ-290 Задача 2.3,
 * референс — CATCHUP_BATCH кластеризации, default 200 → cap 100).
 */
export function bootGraceBatchCap(usualBatch: number, referenceBatch: number, now: number = Date.now()): number {
  if (!isBootGrace(now)) return usualBatch;
  return Math.min(usualBatch, Math.floor(referenceBatch / 2));
}

// ─── CPU-профилирование: ротация .cpuprofile ────────────────────────────────

/**
 * Оставляет `keep` самых свежих .cpuprofile в dir, старшие удаляет.
 * Вызывается при старте, когда BOOT_CPU_PROF=true (профили пишет node
 * через --cpu-prof-dir; каждый рестарт создаёт новый файл). Ошибки
 * (каталога нет — на Render и т.п.) глотаем: профилирование опционально.
 *
 * @returns имена удалённых файлов.
 */
export function rotateCpuProfiles(dir: string = process.env.BOOT_CPU_PROF_DIR || '/opt/pulse/data/prof', keep = 3): string[] {
  const deleted: string[] = [];
  try {
    const files = fs.readdirSync(dir)
      .filter(f => f.endsWith('.cpuprofile'))
      .map(f => ({ name: f, mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const f of files.slice(keep)) {
      fs.unlinkSync(path.join(dir, f.name));
      deleted.push(f.name);
    }
    if (deleted.length > 0) {
      console.log(`[Boot] cpu profiles rotated: removed ${deleted.length} older file(s), keeping ${keep}`);
    }
  } catch {
    // каталога нет или нет прав — не мешаем старту
  }
  return deleted;
}

// ─── BootReport ─────────────────────────────────────────────────────────────

/** Пик RSS процесса с момента старта, КБ (VmHWM из /proc/self/status). null на non-Linux. */
export function readPeakRssKb(statusPath: string = '/proc/self/status'): number | null {
  try {
    const status = fs.readFileSync(statusPath, 'utf-8');
    const m = status.match(/^VmHWM:\s*(\d+)\s*kB/im);
    return m ? parseInt(m[1], 10) : null;
  } catch {
    return null;
  }
}

/** Контракт записи пула — совпадает с PoolMetricsEntry из config/db (ТЗ-289). */
export interface BootReportPoolEntry {
  name: string;
  max: number;
  totalCount: number;
  idleCount: number;
  waitingCount: number;
  acquireTimeouts: number;
}

/** Собрать строку `[BootReport] …` по фазовым меткам и метрикам пулов. */
export function buildBootReport(poolMetrics: BootReportPoolEntry[]): string {
  const fmt = (ms: number | undefined) => (ms === undefined ? 'n/a' : `+${Math.round(ms / 1000)}s`);
  const listen = bootEvents.get('listen');
  const migrations = bootEvents.get('migrations');
  const rssKb = readPeakRssKb();
  const rss = rssKb === null ? 'n/a' : `${Math.round(rssKb / 1024)}MB`;
  const pools = poolMetrics.length === 0
    ? 'none'
    : poolMetrics
        .map(p => `${p.name}:{max=${p.max} total=${p.totalCount} idle=${p.idleCount} waiting=${p.waitingCount} acquireTimeouts=${p.acquireTimeouts}}`)
        .join(' ');
  return (
    `[BootReport] uptime=${Math.round((Date.now() - bootTs) / 1000)}s ` +
    `listen=${fmt(listen)} migrations=${fmt(migrations)} quiet=${BOOT_QUIET_MIN}min grace=${BOOT_GRACE_MIN}min ` +
    `maxRss=${rss} pools=${pools}`
  );
}

/**
 * Разовый BootReport через BOOT_REPORT_MIN минут после старта (default 25).
 * getPoolMetrics инъектируется снаружи — здесь нет зависимости от config/db.
 */
export function scheduleBootReport(opts: {
  getPoolMetrics: () => BootReportPoolEntry[];
  isShuttingDown?: () => boolean;
  delayMin?: number;
}): NodeJS.Timeout {
  const delayMs = (opts.delayMin ?? BOOT_REPORT_MIN) * 60_000;
  return setTimeout(() => {
    if (opts.isShuttingDown?.()) return;
    console.log(buildBootReport(opts.getPoolMetrics()));
  }, Math.max(0, delayMs - (Date.now() - bootTs)));
}
