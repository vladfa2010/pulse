/**
 * =============================================================================
 * PULSE — ТЗ-296: фоновый мониторинг ключа Finam + TG-алерт — юнит-тест
 * =============================================================================
 *
 * Покрывает (паттерн opinionClassify.tz294.test.ts — Module._load-подмена):
 *   - ok: getJwt успех → status='ok', lastCheckAt, dropJwt вызван (перевыпуск);
 *   - auth_failed: 🔴 алерт с 1-го фейла, дедуп — второй тик без алерта,
 *     consecutiveFails растёт;
 *   - восстановление: 🟢 алерт, сброс consecutiveFails/alertSent; повторное
 *     протухание алертит снова;
 *   - сетевые ошибки (не-401): без алерта на 1–2 фейле, один 🟠 с 3-го
 *     подряд, дедуп дальше;
 *   - maintenance-окно: status='maintenance', фейлы не инкрементятся,
 *     алертов нет, getJwt не зовётся;
 *   - no_key: status='no_key', тихо, getJwt не зовётся;
 *   - таймаут-гард: FINAM_MONITOR_TIMEOUT_MS=150 + getJwt висит → чек
 *     завершается, фейлы не инкрементятся, алертов нет;
 *   - in-flight guard: второй checkFinamKeyWhile первый висит → пропуск;
 *   - env TG не заданы (тест-окружение) — алерты глотаются тихо, без падения.
 *
 * 'pg'/'../cron'/'../../config/db' подменяются, './finamAuth' — фейком с
 * управляемым поведением, fetch мокается на api.telegram.org (алерты
 * собираются в массив).
 *
 * Запуск: npx ts-node --transpile-only src/tests/finamMonitor.tz296.test.ts
 */

// ─── Env ДО любых require ───────────────────────────────────────────────────
process.env.USE_SQLITE = 'false';
process.env.DATABASE_URL = 'postgres://pulse:secret@localhost:5432/pulse_tz296';
process.env.JWT_SECRET = 'tz296-test-secret';
// TG-env заданы: sendFinamAlert идёт через fetch-мок (сбор алертов).
// Сценарий без env — секция 8 (критерий 5 ТЗ): временно удаляем переменные.
process.env.TELEGRAM_BOT_TOKEN = 'test-bot-token';
process.env.TELEGRAM_ADMIN_CHAT_ID = 'test-admin-chat';

// ─── Фейк finamAuth с управляемым поведением ────────────────────────────────

const flags = {
  hasKey: true,
  maintenance: false,
  jwtMode: 'ok' as 'ok' | 'auth' | 'net' | 'hang',
  getJwtCalls: 0,
  dropJwtCalls: 0,
};

function resetFlags(): void {
  flags.hasKey = true;
  flags.maintenance = false;
  flags.jwtMode = 'ok';
  flags.getJwtCalls = 0;
  flags.dropJwtCalls = 0;
}

const fakeFinamAuth = {
  hasFinamKey: () => flags.hasKey,
  isInMaintenanceWindow: () => flags.maintenance,
  getJwt: async (): Promise<string> => {
    flags.getJwtCalls++;
    if (flags.jwtMode === 'ok') return 'jwt-token';
    if (flags.jwtMode === 'hang') return new Promise<string>(() => {}); // висим навсегда
    if (flags.jwtMode === 'auth') {
      throw Object.assign(new Error('Finam auth failed (test)'), { code: 'finam_auth_failed' });
    }
    throw new Error('network unreachable (test)'); // не-401, не finam_auth_failed
  },
  dropJwt: () => {
    flags.dropJwtCalls++;
  },
  isAuthError: (err: any) => err?.code === 'finam_auth_failed' || err?.response?.status === 401,
};

// ─── Подмена модулей ─────────────────────────────────────────────────────────

class FakePool {
  on(_e: string, _cb: (...a: any[]) => void): void {}
  query(_t: string, _p?: any[]): Promise<any> {
    return Promise.resolve({ rows: [], rowCount: 0 });
  }
  connect(): Promise<any> {
    return Promise.resolve({
      query: (_t: string, _p?: any[]) => Promise.resolve({ rows: [], rowCount: 0 }),
      release: () => {},
    });
  }
}

const fakeDb = {
  query: async (_t: string, _p?: any[]) => ({ rows: [], rowCount: 0 }),
  oquery: async (_t: string, _p?: any[]) => ({ rows: [], rowCount: 0 }),
  getPoolMetrics: () => [],
  nowSql: () => 'NOW()',
};

// eslint-disable-next-line @typescript-eslint/no-var-requires
const Module = require('module');
const origLoad = Module._load;
const cronStub = {
  acquireCronLock: async () => true,
  releaseCronLock: async () => {},
};
Module._load = function (request: string, parent: any, isMain: boolean) {
  if (request === 'pg') return { Pool: FakePool };
  if (request.endsWith('/config/db')) return fakeDb;
  if (request === './finamAuth') return fakeFinamAuth;
  if (request === '../cron') return cronStub;
  // @ts-ignore — сохраняем исходную сигнатуру
  return origLoad.apply(this, arguments);
};

// ─── Мок fetch: TG-алерты собираем, остальное проксируем ────────────────────

const alerts: string[] = [];
const origFetch = global.fetch;
global.fetch = (async (url: any, init: any) => {
  const u = String(url);
  if (u.includes('127.0.0.1') || u.includes('localhost')) return origFetch(url, init);
  if (u.includes('api.telegram.org')) {
    try {
      const body = JSON.parse(String(init?.body || '{}'));
      alerts.push(String(body.text || ''));
    } catch { /* noop */ }
    return { ok: true, status: 200, text: async () => '{}' } as any;
  }
  return origFetch(url, init);
}) as any;

// ─── Test runner ────────────────────────────────────────────────────────────
let passed = 0;
let failed = 0;
const ok = (name: string) => { passed++; console.log(`  PASS  ${name}`); };
const bad = (name: string, detail?: any) => {
  failed++;
  console.log(`  FAIL  ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`);
};
function check(name: string, cond: boolean, detail?: any) {
  if (cond) ok(name); else bad(name, detail);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fm = require('../services/market/finamMonitor');

  console.log('── 0. ok: успешная проверка ──────────────────────────────────────');
  resetFlags();
  fm.__resetFinamMonitorForTests();
  alerts.length = 0;
  await fm.checkFinamKeyOnce();
  let s = fm.getFinamMonitorState();
  check('status=ok, lastCheckAt выставлен', s.status === 'ok' && !!s.lastCheckAt, s);
  check('dropJwt вызван перед getJwt (перевыпуск)', flags.dropJwtCalls === 1 && flags.getJwtCalls === 1, { drop: flags.dropJwtCalls, get: flags.getJwtCalls });
  check('алертов нет', alerts.length === 0, alerts);

  console.log('── 1. auth_failed: 🔴 с 1-го фейла, дедуп второго тика ──────────');
  flags.jwtMode = 'auth';
  await fm.checkFinamKeyOnce();
  s = fm.getFinamMonitorState();
  check('status=broken, consecutiveFails=1, lastError заполнен',
    s.status === 'broken' && s.consecutiveFails === 1 && !!s.lastError, s);
  check('🔴 алерт ровно один', alerts.length === 1 && alerts[0].startsWith('🔴') && alerts[0].includes('finam_auth_failed'), alerts);
  await fm.checkFinamKeyOnce();
  s = fm.getFinamMonitorState();
  check('дедуп: второй тик — fails=2, алертов всё ещё 1', s.consecutiveFails === 2 && alerts.length === 1, { fails: s.consecutiveFails, alerts: alerts.length });

  console.log('── 2. восстановление: 🟢 + сброс флагов, повторное протухание ────');
  flags.jwtMode = 'ok';
  await fm.checkFinamKeyOnce();
  s = fm.getFinamMonitorState();
  check('status=ok, fails=0, alertSent сброшен', s.status === 'ok' && s.consecutiveFails === 0, s);
  check('🟢 алерт восстановления', alerts.length === 2 && alerts[1].startsWith('🟢'), alerts);
  flags.jwtMode = 'auth';
  await fm.checkFinamKeyOnce();
  check('повторное протухание алертит снова (🔴 #2)', alerts.length === 3 && alerts[2].startsWith('🔴'), alerts);

  console.log('── 3. сетевые ошибки: 🟠 только с 3-го подряд, один раз ──────────');
  flags.jwtMode = 'ok';
  await fm.checkFinamKeyOnce(); // восстановились → флаги сброшены, 🟢 #2
  const alertsBefore = alerts.length;
  flags.jwtMode = 'net';
  await fm.checkFinamKeyOnce();
  check('сетевой фейл 1: broken, fails=1, без алерта',
    fm.getFinamMonitorState().consecutiveFails === 1 && alerts.length === alertsBefore,
    { fails: fm.getFinamMonitorState().consecutiveFails, alerts: alerts.length });
  await fm.checkFinamKeyOnce();
  check('сетевой фейл 2: fails=2, без алерта',
    fm.getFinamMonitorState().consecutiveFails === 2 && alerts.length === alertsBefore);
  await fm.checkFinamKeyOnce();
  check('сетевой фейл 3: 🟠 алерт ровно один',
    fm.getFinamMonitorState().consecutiveFails === 3 && alerts.length === alertsBefore + 1 && alerts[alerts.length - 1].startsWith('🟠'),
    alerts.slice(alertsBefore));
  await fm.checkFinamKeyOnce();
  check('сетевой фейл 4: дедуп, алертов не прибавилось',
    fm.getFinamMonitorState().consecutiveFails === 4 && alerts.length === alertsBefore + 1);

  console.log('── 4. maintenance: не инкрементит, не алертит ────────────────────');
  flags.jwtMode = 'ok';
  await fm.checkFinamKeyOnce(); // восстановление после сетевых (🟢 #3)
  const failsBeforeMaint = fm.getFinamMonitorState().consecutiveFails; // 0
  const alertsBeforeMaint = alerts.length;
  const getCallsBefore = flags.getJwtCalls;
  flags.maintenance = true;
  await fm.checkFinamKeyOnce();
  s = fm.getFinamMonitorState();
  check('status=maintenance, fails не изменились, алертов нет, getJwt не зван',
    s.status === 'maintenance' && s.consecutiveFails === failsBeforeMaint && alerts.length === alertsBeforeMaint && flags.getJwtCalls === getCallsBefore,
    { status: s.status, fails: s.consecutiveFails, alerts: alerts.length, getCalls: flags.getJwtCalls });

  console.log('── 5. no_key: тихо, getJwt не зовётся ────────────────────────────');
  flags.maintenance = false;
  flags.hasKey = false;
  const alertsBeforeNoKey = alerts.length;
  const getCallsNoKey = flags.getJwtCalls;
  await fm.checkFinamKeyOnce();
  s = fm.getFinamMonitorState();
  check('status=no_key, без алертов, getJwt не зван',
    s.status === 'no_key' && alerts.length === alertsBeforeNoKey && flags.getJwtCalls === getCallsNoKey, s);
  flags.hasKey = true;

  console.log('── 6. таймаут-гард: чек завершается, фейлы не растут ─────────────');
  process.env.FINAM_MONITOR_TIMEOUT_MS = '150';
  flags.jwtMode = 'hang';
  fm.__resetFinamMonitorForTests();
  alerts.length = 0;
  const t0 = Date.now();
  await fm.checkFinamKeyOnce();
  const elapsed = Date.now() - t0;
  s = fm.getFinamMonitorState();
  check('чек завершился ~за 150 мс (не 20 с)', elapsed < 2000, { elapsed });
  check('таймаут-гард: fails не инкрементированы, status не broken',
    s.consecutiveFails === 0 && s.status !== 'broken', s);
  check('алертов нет', alerts.length === 0, alerts);
  delete process.env.FINAM_MONITOR_TIMEOUT_MS;
  flags.jwtMode = 'ok';
  await fm.checkFinamKeyOnce();
  check('после таймаута следующий чек ок', fm.getFinamMonitorState().status === 'ok');

  console.log('── 7. in-flight guard: второй чек пропущен ───────────────────────');
  process.env.FINAM_MONITOR_TIMEOUT_MS = '400';
  flags.jwtMode = 'hang';
  fm.__resetFinamMonitorForTests();
  const getCallsBeforeFlight = flags.getJwtCalls;
  const first = fm.checkFinamKeyOnce(); // висим до таймаута-гарда
  await fm.checkFinamKeyOnce();         // должен отработать in-flight guard
  await first;
  check('in-flight guard: getJwt вызван один раз на два чека',
    flags.getJwtCalls === getCallsBeforeFlight + 1, { calls: flags.getJwtCalls - getCallsBeforeFlight });
  delete process.env.FINAM_MONITOR_TIMEOUT_MS;

  console.log('── 8. без TG-env: процесс жив, алерт глотается тихо ──────────────');
  delete process.env.TELEGRAM_BOT_TOKEN;
  delete process.env.TELEGRAM_ADMIN_CHAT_ID;
  const alertsBeforeNoEnv = alerts.length;
  flags.jwtMode = 'auth';
  fm.__resetFinamMonitorForTests();
  await fm.checkFinamKeyOnce(); // 🔴 должен быть пропущен тихо, без падения
  check('без env: чек отработал, status=broken, fetch не дёргался',
    fm.getFinamMonitorState().status === 'broken' && alerts.length === alertsBeforeNoEnv,
    { status: fm.getFinamMonitorState().status, alerts: alerts.length });
  process.env.TELEGRAM_BOT_TOKEN = 'test-bot-token';
  process.env.TELEGRAM_ADMIN_CHAT_ID = 'test-admin-chat';
  flags.jwtMode = 'ok';
  await fm.checkFinamKeyOnce();
  check('возврат env: монитор снова алертит (🟢 после восстановления)',
    alerts.length > alertsBeforeNoEnv && alerts[alerts.length - 1].startsWith('🟢'), alerts.slice(-1));
  check('getFinamMonitorState возвращает копию (не ссылку)',
    fm.getFinamMonitorState() !== fm.getFinamMonitorState());

  console.log('── 9. тексты алертов по ТЗ (контролируемый прогон) ───────────────');
  fm.__resetFinamMonitorForTests();
  alerts.length = 0;
  flags.jwtMode = 'auth';
  await fm.checkFinamKeyOnce();          // 🔴
  flags.jwtMode = 'ok';
  await fm.checkFinamKeyOnce();          // 🟢
  flags.jwtMode = 'net';
  await fm.checkFinamKeyOnce();
  await fm.checkFinamKeyOnce();
  await fm.checkFinamKeyOnce();          // 🟠
  check('🔴 с текстом ТЗ (finam_auth_failed + подсказка по env)',
    alerts.some((a) => a.startsWith('🔴') && a.includes('ключ не проходит авторизацию') && a.includes('Проверь FINAM_MARKET_SECRET') && a.includes('Последняя ошибка:')),
    alerts);
  check('🟠 с текстом ТЗ (3+ проверок подряд + последняя ошибка)',
    alerts.some((a) => a.startsWith('🟠') && a.includes('источник недоступен') && a.includes('3+ проверок подряд')),
    alerts);
  check('🟢 с текстом ТЗ (восстановлены)',
    alerts.some((a) => a.startsWith('🟢') && a.includes('маркет-данные восстановлены')),
    alerts);

  global.fetch = origFetch;

  console.log('');
  console.log(`Результат: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Unexpected error:', err);
  process.exit(1);
});

export {};
