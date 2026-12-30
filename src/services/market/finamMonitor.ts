/**
 * =============================================================================
 * ТЗ-296 — Фоновый мониторинг ключа Finam + TG-алерт админу
 * =============================================================================
 *
 * Корневая причина: сервисный ключ Finam (FINAM_MARKET_SECRET) протух на проде,
 * узнали от пользователей — живой пробник (/admin/market/providers/status)
 * работает только когда админ открыл табу. Здесь: фоновая проверка раз в
 * 5 минут + однократный TG-алерт при падении/восстановлении.
 *
 * Логика статусов (in-memory процесса, рестарт теряет — допустимо, риск §4 ТЗ):
 *   - no_key: ключа нет → конфигурация, не инцидент — не алертим;
 *   - maintenance: техокно 05:00–06:15 МСК → consecutiveFails/alertSent не
 *     трогаем, алертов нет (окно ожидаемое);
 *   - проверка: dropJwt() (форсируем перевыпуск) + getJwt() = POST /v1/sessions
 *     с secret → проверяет именно валидность ключа, а не кэш JWT;
 *   - успех: если были фейлы и уходил алерт — «🟢 восстановлен», сброс
 *     consecutiveFails/alertSent, status='ok';
 *   - auth-ошибка (code 'finam_auth_failed' / isAuthError) → consecutiveFails++,
 *     status='broken'; алерт 🔴 с ПЕРВОГО фейла (consecutiveFails === 1 &&
 *     !alertSent) — ключ должен будить сразу;
 *   - любая другая ошибка (сеть/таймаут/не-401) → consecutiveFails++, но
 *     алерт 🟠 «недоступен» только с 3-го подряд фейла (сетевой шум не будит
 *     админа ночью); дедупликация через alertSent до восстановления.
 *
 * Алерт — системный: прямой TELEGRAM_ADMIN_CHAT_ID (НЕ adminAlerts.notifyAdmins
 * — тот заточен под user-events и ходит в БД). Best-effort: ошибки глотаем,
 * без env — тихий лог. Нагрузка на Finam: 1 POST /v1/sessions в 5 мин = 288/сутки
 * (лимит источника 200 req/min — не нарушается).
 *
 * КРИТИЧЕСКОЕ ОТКЛОНЕНИЕ ОТ ТЗ-296: регистрация НЕ через node-cron (удалён,
 * ТЗ-290.5) — через диспетчер: afterBootQuiet офсет +10 (заняты 0–6 фоновые,
 * +7 tg_ingest, +8 tg_classify, +9 opinion_classify) → scheduleCronOnDispatcher
 * «каждые 5 минут» имя 'finam_monitor'. Имя в cron_log — finam_monitor.
 */

import { hasFinamKey, isInMaintenanceWindow, getJwt, dropJwt, isAuthError } from './finamAuth';
import { afterBootQuiet, scheduleCronOnDispatcher } from '../bootSchedule';
import { acquireCronLock, releaseCronLock } from '../cron';
import { query } from '../../config/db';

const USE_SQLITE = process.env.USE_SQLITE === 'true';

export interface FinamMonitorState {
  status: 'ok' | 'broken' | 'no_key' | 'maintenance';
  lastCheckAt: string | null;   // ISO
  lastError: string | null;
  consecutiveFails: number;     // подряд, только вне техокна
  alertSent: boolean;           // дедупликация алерта до восстановления
}

const state: FinamMonitorState = {
  status: 'ok',
  lastCheckAt: null,
  lastError: null,
  consecutiveFails: 0,
  alertSent: false,
};

export function getFinamMonitorState(): FinamMonitorState {
  return { ...state };
}

/** Только для тестов: сброс состояния и in-flight гарда. */
export function __resetFinamMonitorForTests(): void {
  state.status = 'ok';
  state.lastCheckAt = null;
  state.lastError = null;
  state.consecutiveFails = 0;
  state.alertSent = false;
  checkInFlight = false;
}

// ─── TG-алерт (системный, best-effort, по образцу cron.ts:423-435) ───────────

async function sendFinamAlert(text: string): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_ADMIN_CHAT_ID;
  if (!token || !chatId) {
    console.log('[FinamMonitor] TG-алерт пропущен (TELEGRAM_BOT_TOKEN/TELEGRAM_ADMIN_CHAT_ID не заданы):', text.slice(0, 80));
    return;
  }
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text }),
    });
  } catch (err: any) {
    console.warn('[FinamMonitor] не удалось отправить TG-алерт:', err?.message?.slice(0, 120));
  }
}

// ─── Проверка ────────────────────────────────────────────────────────────────

let checkInFlight = false;
/** Таймаут-гард снят не инкрементит фейлы (сетевой шум ≠ инцидент). env —
 *  для тестов (дефолт 20 с по ТЗ). */
function checkTimeoutMs(): number {
  const v = Number(process.env.FINAM_MONITOR_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : 20_000;
}

async function runCheck(timedOut: () => boolean): Promise<void> {
  state.lastCheckAt = new Date().toISOString();

  if (!hasFinamKey()) {
    state.status = 'no_key'; // конфигурация, не инцидент — не алертим
    return;
  }
  if (isInMaintenanceWindow()) {
    state.status = 'maintenance'; // фейлы/алерт не трогаем — окно ожидаемое
    return;
  }

  try {
    dropJwt(); // форсируем перевыпуск: проверяем ключ, а не кэш JWT
    await getJwt();
    if (timedOut()) return;
    state.lastError = null;
    if (state.consecutiveFails > 0) {
      if (state.alertSent) {
        await sendFinamAlert('🟢 Finam Trade API: ключ снова работает, маркет-данные восстановлены.');
      }
      state.consecutiveFails = 0;
      state.alertSent = false;
    }
    state.status = 'ok';
  } catch (err: any) {
    if (timedOut()) return; // таймаут-гард: фейл не инкрементим
    const isAuth = err?.code === 'finam_auth_failed' || isAuthError(err);
    dropJwt();
    state.consecutiveFails++;
    state.status = 'broken';
    state.lastError = String(err?.message || err).slice(0, 300);
    if (isAuth) {
      // ключ протух — алертим с ПЕРВОГО фейла
      if (state.consecutiveFails === 1 && !state.alertSent) {
        await sendFinamAlert(
          '🔴 Finam Trade API: ключ не проходит авторизацию (finam_auth_failed). ' +
          'Маркет-данные не работают. Проверь FINAM_MARKET_SECRET на сервере. ' +
          `Последняя ошибка: ${state.lastError}`,
        );
        state.alertSent = true;
      }
    } else if (state.consecutiveFails >= 3 && !state.alertSent) {
      // сетевые шумы — алертим один раз с 3-го подряд фейла
      await sendFinamAlert(
        `🟠 Finam Trade API: источник недоступен (3+ проверок подряд). Последняя ошибка: ${state.lastError}`,
      );
      state.alertSent = true;
    }
  }
}

/**
 * Один цикл проверки. In-flight guard: предыдущий чек ещё идёт → пропуск.
 * Таймаут-гард 20 с: лог 'finam monitor timeout', фейлы не инкрементятся.
 */
export async function checkFinamKeyOnce(): Promise<void> {
  if (checkInFlight) {
    console.log('[FinamMonitor] ⏳ previous check still running. Skipping (in-flight guard).');
    return;
  }
  checkInFlight = true;
  let timedOutFlag = false;
  let timer: NodeJS.Timeout | null = null;
  try {
    await Promise.race([
      runCheck(() => timedOutFlag),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOutFlag = true;
          console.log('finam monitor timeout');
          resolve();
        }, checkTimeoutMs());
      }),
    ]);
  } finally {
    // таймер чистим и при успешном чеке — иначе полные 20 с держат event loop
    if (timer) clearTimeout(timer);
    checkInFlight = false;
  }
}

// ─── cron_log (основной пул, имя finam_monitor) ─────────────────────────────

async function logCronStart(taskName: string): Promise<number> {
  try {
    const result = await query(
      `INSERT INTO cron_log (task_name, status) VALUES ($1, 'running') RETURNING id`,
      [taskName],
    );
    return result.rows[0]?.id;
  } catch {
    return 0;
  }
}

async function logCronFinish(logId: number, errors: string[]): Promise<void> {
  if (!logId) return;
  try {
    await query(
      `UPDATE cron_log SET finished_at = ${USE_SQLITE ? "datetime('now')" : 'NOW()'}, errors = $1, status = $2 WHERE id = $3`,
      [errors.join('; ') || null, errors.length > 0 ? 'warning' : 'success', logId],
    );
  } catch {
    // Silent fail — мониторинг не должен ломать алертинг
  }
}

/** Тик диспетчера: лок acquireCronLock (TTL 10 мин) + cron_log 'finam_monitor'. */
async function finamMonitorTick(): Promise<void> {
  const acquired = await acquireCronLock('finam_monitor');
  if (!acquired) {
    console.log('[FinamMonitor] ⏳ another instance is already running. Skipping.');
    return;
  }
  const logId = await logCronStart('finam_monitor');
  const errors: string[] = [];
  try {
    await checkFinamKeyOnce();
    const s = getFinamMonitorState();
    console.log(`[FinamMonitor] tick: status=${s.status}, consecutiveFails=${s.consecutiveFails}, lastError=${s.lastError ?? '—'}`);
    if (s.status === 'broken' || s.status === 'no_key') errors.push(`${s.status}: ${s.lastError ?? '—'}`);
  } catch (err: any) {
    console.error('[FinamMonitor] tick failed:', err?.message);
    errors.push(String(err?.message || err).slice(0, 200));
  } finally {
    await logCronFinish(logId, errors);
    await releaseCronLock('finam_monitor');
  }
}

/**
 * ТЗ-296 Задача 3 (отклонение от ТЗ): НЕ node-cron (удалён, ТЗ-290.5) —
 * диспетчер. Первый тик afterBootQuiet +10 мин (офсеты 0–9 заняты), затем
 * recur «каждые 5 минут» имя 'finam_monitor'.
 */
export function startFinamMonitorCron(opts?: { isShuttingDown?: () => boolean }): void {
  afterBootQuiet('finam_monitor', () => {
    scheduleCronOnDispatcher('*/5 * * * *', () => {
      finamMonitorTick().catch((err: any) => {
        console.error('[FinamMonitor] finamMonitorTick failed:', err?.message);
      });
    }, { name: 'finam_monitor', isShuttingDown: opts?.isShuttingDown });
  }, 10, opts?.isShuttingDown);
  console.log('[Cron] Finam key monitor scheduled every 5 minutes (first run after quiet window +10min)');
}
