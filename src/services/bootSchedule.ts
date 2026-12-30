/**
 * =============================================================================
 * ТЗ-290 — Boot-окно: тихое окно первых тиков, boot-grace, профилирование, BootReport
 * ТЗ-290.5 (2026-12-27) — ДИСПЕТЧЕР ТАЙМЕРОВ: обход дефекта окружения
 * =============================================================================
 *
 * КОНТЕКСТ ДВУХ ИНЦИДЕНТОВ
 * 1) 26.12: после каждого рестарта бэкенда все фоновые контуры просыпались
 *    разом → пул выжат, CPU 100%, login/лента лежали 15–28 минут.
 * 2) 27.12 (факт): в этом контейнере setTimeout с задержкой > 600 000 мс
 *    (10 мин) НЕ срабатывает, ≤10 мин — работает штатно. Проявилось только
 *    после ТЗ-290 (первые длинные таймеры в процессе): afterBootQuiet ≥+2 мин
 *    (12–16 мин), BootReport (25 мин), reschedule node-cron каждые 10 мин
 *    (ровно 600 с)
 *    — все мертвы; короткие (≤10 мин) и повторяющиеся короткие интервалы —
 *    живы. Root cause на уровне окружения Node (монки-патчей в коде нет),
 *    не закрыт — НЕ использовать setTimeout с delay > 9 мин вообще.
 *
 * ПОЭТОМУ весь отложенный запуск (бут-тики, BootReport) и ВСЕ расписания
 * node-cron (почасовые/суточные/недельные — их внутренние setTimeout к
 * следующему тику тоже длинные) исполняются через ОДИН диспетчер —
 * повторяющийся setInterval(BOOT_DISPATCH_TICK_MS, default 30 с): механизм,
 * доказанно живой в этом процессе. Расписания матчатся мини-cron-матчером
 * (5 полей, шаг /n, списки, диапазоны; timezone опционально — 'Europe/Moscow'
 * = UTC+3 фикс, DST нет с 2014).
 *
 * Что даёт модуль:
 *   1. Тихое окно (BOOT_QUIET_MIN, default 10 мин) — первые тики тяжёлых
 *      контуров переносятся за окно через afterBootQuiet() (реестр диспетчера,
 *      НЕ setTimeout). HTTP в это время не трогаем.
 *   2. Boot-grace (BOOT_GRACE_MIN, default 20 мин) — щадящие батчи/паузы.
 *   3. scheduleCronOnDispatcher(expr, fn, {timezone}) — замена cron.schedule
 *      для ВСЕХ расписаний (короткие можно на нём же — тик 30 с покрывает
 *      и каждые 5 мин).
 *   4. Boot CPU-профилирование (BOOT_CPU_PROF) — ротация .cpuprofile.
 *   5. BootReport — разовый лог `[BootReport]` через ~25 мин после старта.
 *
 * Лог-маркеры: `[Boot] listen`, `[Boot] migrations done`,
 * `[Boot] quiet window start/end`, `[Boot] first tick <name> at +Tmin`,
 * `[BootGrace] active (<contour>)`, `[BootReport]`, `[Boot] dispatcher active`.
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

/**
 * Тик диспетчера, мс (env BOOT_DISPATCH_TICK_MS, default 30 000, min 50).
 * См. шапку: длинные setTimeout в этом окружении не срабатывают — весь
 * отложенный запуск идёт через этот повторяющийся короткий тик.
 */
const DISPATCH_TICK_MS: number = Math.max(50, parsePositiveFloat(process.env.BOOT_DISPATCH_TICK_MS, 30_000));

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

// ─── Диспетчер ───────────────────────────────────────────────────────────────

/** Одноразовая отложенная задача (afterBootQuiet / BootReport / маркеры). */
interface PendingOnce {
  kind: 'once';
  name: string;
  dueAt: number;
  fn: () => void;
  isShuttingDown?: () => boolean;
  /** Кастомная строка лога вместо `[Boot] first tick …`. */
  logLine?: () => string;
  lastFiredAt: number | null;
  fireCount: number;
}

/** Повторяющееся расписание (cron-выражение или период). */
interface PendingRecur {
  kind: 'recur';
  name: string;
  expr?: string;
  periodMs?: number;
  tzOffsetMin: number;
  fn: () => void;
  isShuttingDown?: () => boolean;
  lastFiredAt: number;
  lastMatchKey: string;
  fireCount: number;
}

type PendingEntry = PendingOnce | PendingRecur;

/** Снимок записи для getDispatcherState() (панель «Таймеры» в админке, ТЗ-292). */
export interface DispatcherEntryState {
  name: string;
  kind: 'once' | 'recur';
  dueAt: string | null;
  expr: string | null;
  periodMs: number | null;
  /** Таймзона расписания, мин от UTC (180 = Europe/Moscow; 0 = UTC). ТЗ-188:
   *  внешние проверки (probe) верят, что суточники с MSK-таймзоной зарегистрированы. */
  tzOffsetMin: number;
  lastFiredAt: string | null;
  fireCount: number;
  /** once: ещё не исполнена; recur — всегда true. */
  pending: boolean;
}

const pendingEntries: PendingEntry[] = [];
let dispatcherTimer: NodeJS.Timeout | null = null;
let dispatcherTickCount = 0;

/** Смещение TZ для матчинга расписаний, мин. Поддержан 'Europe/Moscow' (UTC+3). */
function tzOffsetMinutes(timezone?: string): number {
  return timezone === 'Europe/Moscow' ? 180 : 0;
}

/** Запустить диспетчер (идемпотентно). */
function ensureDispatcher(): void {
  if (dispatcherTimer) return;
  console.log(`[Boot] dispatcher active (tick ${DISPATCH_TICK_MS}ms, ${pendingEntries.length} pending)`);
  dispatcherTimer = setInterval(() => {
    dispatcherTickCount++;
    const now = Date.now();
    for (let i = pendingEntries.length - 1; i >= 0; i--) {
      const e = pendingEntries[i];
      if (e.kind === 'once') {
        if (now < e.dueAt) continue;
        pendingEntries.splice(i, 1);
        if (e.isShuttingDown?.()) {
          console.log(`[Boot] ${e.name} skipped (shutdown)`);
          continue;
        }
        console.log(e.logLine ? e.logLine() : `[Boot] first tick ${e.name} fired`);
        e.lastFiredAt = now;
        e.fireCount++;
        try {
          e.fn();
        } catch (err: any) {
          console.error(`[Boot] ${e.name} failed:`, err?.message);
        }
      } else {
        if (e.isShuttingDown?.()) continue;
        let due = false;
        let matchKey = '';
        if (e.periodMs !== undefined) {
          due = now - e.lastFiredAt >= e.periodMs;
          matchKey = String(Math.floor((now - e.lastFiredAt) / e.periodMs));
        } else if (e.expr) {
          const d = new Date(now + e.tzOffsetMin * 60_000);
          if (!cronExprMatches(e.expr, d)) continue;
          matchKey = `${d.getUTCFullYear()}-${d.getUTCMonth()}-${d.getUTCDate()}-${d.getUTCHours()}-${d.getUTCMinutes()}`;
          if (matchKey === e.lastMatchKey) continue;
          due = true;
        }
        if (!due) continue;
        e.lastFiredAt = now;
        e.lastMatchKey = matchKey;
        e.fireCount++;
        try {
          e.fn();
        } catch (err: any) {
          console.error(`[Boot] recur ${e.name} failed:`, err?.message);
        }
      }
    }
  }, DISPATCH_TICK_MS);
  // НЕ unref: диспетчер должен жить всё окно (до 25+ минут и далее — recur-задачи вечны).
}

/** Снимок реестра для панели «Таймеры» админки (ТЗ-292) и расследований. */
export function getDispatcherState(): {
  tickCount: number;
  tickMs: number;
  bootTs: number;
  entries: DispatcherEntryState[];
} {
  return {
    tickCount: dispatcherTickCount,
    tickMs: DISPATCH_TICK_MS,
    bootTs,
    entries: pendingEntries.map((e) => ({
      name: e.name,
      kind: e.kind,
      dueAt: e.kind === 'once' ? new Date(e.dueAt).toISOString() : null,
      expr: e.kind === 'recur' ? (e.expr ?? null) : null,
      periodMs: e.kind === 'recur' ? (e.periodMs ?? null) : null,
      tzOffsetMin: e.kind === 'recur' ? e.tzOffsetMin : 0,
      lastFiredAt: e.lastFiredAt ? new Date(e.lastFiredAt).toISOString() : null,
      fireCount: e.fireCount,
      pending: e.kind === 'once' ? e.lastFiredAt === null : true,
    })),
  };
}

// ─── Мини-cron-матчер (5 полей: мин час день-мес месяц день-недели) ──────────
// Поддержка: '*', '*/n', 'n', 'n,m,o', 'a-b', 'a-b/n'. dow: 0=вс … 6=сб (как в node-cron).
// Выражения в кодовой базе — только из этого набора (проверено grep'ом 27.12).

function matchCronField(spec: string, value: number, lo: number, hi: number): boolean {
  for (const part of spec.split(',')) {
    const m = part.match(/^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/);
    if (!m) return false;
    const step = parseInt(m[3] || '1', 10);
    if (!Number.isFinite(step) || step <= 0) return false;
    const start = m[1] === '*' ? lo : parseInt(m[1], 10);
    const end = m[2] !== undefined ? parseInt(m[2], 10) : m[1] === '*' ? hi : start;
    if (value >= start && value <= end && (value - start) % step === 0) return true;
  }
  return false;
}

/** Совпадает ли момент d (UTC-поля уже смещены на TZ расписания) с выражением. */
export function cronExprMatches(expr: string, d: Date): boolean {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) return false;
  // cron-допуск: воскресенье = 0 ИЛИ 7. JS getUTCDay даёт только 0 —
  // нормализуем семёрку в поле dow, иначе расписание с '7' молча никогда
  // не сработало бы (ловушка ревизии 27.12).
  const dowField = f[4].split(',').map((p) => (p.trim() === '7' ? '0' : p)).join(',');
  return (
    matchCronField(f[0], d.getUTCMinutes(), 0, 59) &&
    matchCronField(f[1], d.getUTCHours(), 0, 23) &&
    matchCronField(f[2], d.getUTCDate(), 1, 31) &&
    matchCronField(f[3], d.getUTCMonth() + 1, 1, 12) &&
    matchCronField(dowField, d.getUTCDay(), 0, 7)
  );
}

/**
 * Замена cron.schedule поверх диспетчера (ТЗ-290.5): node-cron держит до
 * следующего тика ДЛИННЫЙ setTimeout — в этом окружении он не срабатывает.
 * Тик 30 с матчит выражение; внутри минуты срабатывает один раз.
 * @param expr 5-полевое cron-выражение (мин час дом месяц дow)
 * @param timezone опционально 'Europe/Moscow' (UTC+3); иначе UTC (как раньше
 *        в cron.ts/index.ts — контейнер живёт в UTC, выражения UTC-закодированы)
 */
export function scheduleCronOnDispatcher(
  expr: string,
  fn: () => void,
  opts: { timezone?: string; name?: string; isShuttingDown?: () => boolean } = {},
): void {
  ensureDispatcher();
  pendingEntries.push({
    kind: 'recur',
    name: opts.name || expr,
    expr,
    tzOffsetMin: tzOffsetMinutes(opts.timezone),
    fn,
    isShuttingDown: opts.isShuttingDown,
    lastFiredAt: Date.now(),
    lastMatchKey: '',
    fireCount: 0,
  });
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
 * Лог-маркеры `[Boot] quiet window start/end`. Старт — сразу, конец — через
 * реестр диспетчера (НЕ setTimeout: quiet может быть > 9 мин — см. шапку).
 */
export function startQuietWindowMarkers(isShuttingDown?: () => boolean): void {
  console.log(`[Boot] quiet window start (${BOOT_QUIET_MIN} min, grace ${BOOT_GRACE_MIN} min)`);
  ensureDispatcher();
  pendingEntries.push({
    kind: 'once',
    name: 'quiet-window-end',
    dueAt: bootTs + QUIET_MS,
    isShuttingDown,
    logLine: () => `[Boot] quiet window end (+${BOOT_QUIET_MIN} min)`,
    fn: () => {},
    lastFiredAt: null,
    fireCount: 0,
  });
}

/**
 * Запланировать первый тик контура на конец тихого окна + offsetMin.
 * Реестр диспетчера (НЕ setTimeout — окно + офсет > 9 мин не срабатывает
 * в этом окружении, факт 27.12). При срабатывании проверяет shuttingDown.
 */
export function afterBootQuiet(
  name: string,
  fn: () => void,
  offsetMin = 0,
  isShuttingDown?: () => boolean,
): void {
  ensureDispatcher();
  const totalMin = BOOT_QUIET_MIN + offsetMin;
  pendingEntries.push({
    kind: 'once',
    name: `first tick ${name}`,
    dueAt: bootTs + QUIET_MS + offsetMin * 60_000,
    isShuttingDown,
    logLine: () => `[Boot] first tick ${name} at +${totalMin}min`,
    fn,
    lastFiredAt: null,
    fireCount: 0,
  });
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
 * Разовый BootReport через BOOT_REPORT_MIN минут после старта (default 25) —
 * через реестр диспетчера (НЕ setTimeout, см. шапку). getPoolMetrics и
 * onAcquireTimeouts инъецируются снаружи — здесь нет зависимости от config/db.
 * onAcquireTimeouts(poolMetrics) — алерт при acquireTimeouts > 0 (ТЗ-289+290).
 */
export function scheduleBootReport(opts: {
  getPoolMetrics: () => BootReportPoolEntry[];
  isShuttingDown?: () => boolean;
  delayMin?: number;
  onAcquireTimeouts?: (poolMetrics: BootReportPoolEntry[]) => void;
}): void {
  ensureDispatcher();
  const delayMin = opts.delayMin ?? BOOT_REPORT_MIN;
  pendingEntries.push({
    kind: 'once',
    name: 'boot-report',
    dueAt: bootTs + delayMin * 60_000,
    isShuttingDown: opts.isShuttingDown,
    logLine: () => {
      const metrics = opts.getPoolMetrics();
      if (opts.onAcquireTimeouts && metrics.some((p) => p.acquireTimeouts > 0)) {
        opts.onAcquireTimeouts!(metrics);
      }
      return buildBootReport(metrics);
    },
    fn: () => {},
    lastFiredAt: null,
    fireCount: 0,
  });
}

// ─── Watchdog пулов БД: алерт при waitingCount>0 sustained (ТЗ-289 критерий) ──

/**
 * Периодическая проверка пулов (на тике диспетчера): если у пула waitingCount>0
 * непрерывно ≥ sustainMs — вызов onAlert (Telegram-алерт через notifyAdminsSystemAlert,
 * инъекция из index.ts). Троттл alertThrottleMs между повторными алертами.
 * Критерий приёмки ТЗ-289: «телеграм-алерт по waitingCount>0 ≥60с с троттлом».
 */
export function startPoolWatchdog(opts: {
  getPoolMetrics: () => BootReportPoolEntry[];
  onAlert: (message: string) => void | Promise<void>;
  isShuttingDown?: () => boolean;
  sustainMs?: number;
  alertThrottleMs?: number;
}): void {
  const sustainMs = opts.sustainMs ?? 60_000;
  const throttleMs = opts.alertThrottleMs ?? 15 * 60_000;
  const waitingSince = new Map<string, number>();
  let lastAlertAt = 0;
  ensureDispatcher();
  pendingEntries.push({
    kind: 'recur',
    name: 'pool-watchdog',
    periodMs: DISPATCH_TICK_MS,
    tzOffsetMin: 0,
    isShuttingDown: opts.isShuttingDown,
    lastFiredAt: Date.now(),
    lastMatchKey: '',
    fireCount: 0,
    fn: () => {
      const now = Date.now();
      let metrics: BootReportPoolEntry[] = [];
      try {
        metrics = opts.getPoolMetrics();
      } catch {
        return;
      }
      for (const p of metrics) {
        if (p.waitingCount > 0) {
          if (!waitingSince.has(p.name)) waitingSince.set(p.name, now);
        } else {
          waitingSince.delete(p.name);
        }
      }
      const stuck = metrics.filter(
        (p) => p.waitingCount > 0 && now - (waitingSince.get(p.name) ?? now) >= sustainMs,
      );
      if (stuck.length === 0) return;
      if (now - lastAlertAt < throttleMs) return;
      lastAlertAt = now;
      const detail = stuck
        .map((p) => `${p.name}: waiting=${p.waitingCount} total=${p.totalCount}/${p.max} acquireTimeouts=${p.acquireTimeouts}`)
        .join('; ');
      try {
        // onAlert может быть асинхронным (снимок pg_stat_activity) — не роняем тик
        Promise.resolve(opts.onAlert(`[PULSE] Пулы БД не отдают соединения ≥${Math.round(sustainMs / 1000)}с: ${detail}. Юзеры могут видеть ошибки/висение.`)).catch(() => {});
      } catch {
        // алерт не должен ронять диспетчер
      }
    },
  });
}
