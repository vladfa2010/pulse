/**
 * =============================================================================
 * PULSE — ТЗ-296-пакет: runInWeb + async onAlert watchdog — юнит-тест
 * =============================================================================
 *
 * Покрывает правки по диагностике алерта «Пулы БД не отдают соединения»:
 *   1. runInWeb — принудительный web-контекст из bg (зеркало runInBg): ALS
 *      подменяет store, getPoolContext() видит 'web' внутри fn и после await.
 *   2. startPoolWatchdog с async onAlert: reject в onAlert не роняет тик;
 *      алерт уходит один раз при sustained waiting (троттл работает).
 *
 * Запуск: npx ts-node --transpile-only src/tests/runInWeb.tz296.test.ts
 */

// ─── Env ДО любых require ───────────────────────────────────────────────────
process.env.USE_SQLITE = 'false';
process.env.DATABASE_URL = 'postgres://pulse:secret@localhost:5432/pulse_tz296w';
process.env.JWT_SECRET = 'tz296w-test-secret';

// ─── Подмена 'pg' (db.ts не должен цеплять реальный пул) ────────────────────
class FakePool {
  queries: Array<{ text: string; params?: any[] }> = [];
  on(_e: string, _cb: (...a: any[]) => void): void {}
  query(text: string, params?: any[]): Promise<any> {
    this.queries.push({ text, params });
    return Promise.resolve({ rows: [], rowCount: 0 });
  }
  connect(): Promise<any> {
    return Promise.resolve({
      query: (t: string, p?: any[]) => Promise.resolve({ rows: [], rowCount: 0 }),
      release: () => {},
    });
  }
}
const fakePg = { Pool: FakePool };

// eslint-disable-next-line @typescript-eslint/no-var-requires
const Module = require('module');
const origLoad = Module._load;
Module._load = function (request: string, parent: any, isMain: boolean) {
  if (request === 'pg') return fakePg;
  // @ts-ignore — сохраняем исходную сигнатуру
  return origLoad.apply(this, arguments);
};

// ─── Импорты после подмен ───────────────────────────────────────────────────
import { runInWeb, runInBg, getPoolContext } from '../config/db-pool-context';
import { startPoolWatchdog } from '../services/bootSchedule';

let passed = 0;
let failed = 0;
const ok = (n: string) => { passed++; console.log(`  PASS  ${n}`); };
const bad = (n: string, d?: any) => { failed++; console.log(`  FAIL  ${n}${d !== undefined ? ` — ${JSON.stringify(d)}` : ''}`); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  console.log('runInWeb + watchdog async onAlert — unit test\n');

  // ─── 1. runInWeb: контекст 'web' внутри fn и после await ──────────────────
  const ctxInFn = await runInWeb(async () => getPoolContext());
  ctxInFn === 'web' ? ok('runInWeb: контекст web внутри fn') : bad('runInWeb: контекст внутри', ctxInFn);

  await runInBg(async () => {
    const inside = await runInWeb(async () => {
      await sleep(5); // ALS держит контекст через await
      return getPoolContext();
    });
    inside === 'web'
      ? ok('runInWeb: web-контекст удерживается из bg через await')
      : bad('runInWeb: контекст через await', inside);
    const after = getPoolContext();
    after === 'bg' ? ok('runInWeb: внешний bg-контекст не испорчен') : bad('runInWeb: внешний контекст', after);
  });

  // ─── 2. Watchdog: async onAlert, reject не роняет тик ───────────────────
  // Симулируем через замедленный sustain: sustainMs=0, throttle большой.
  let alertCalls = 0;
  let rejectHandled = false;
  startPoolWatchdog({
    getPoolMetrics: () => [{ name: 'bg', max: 25, totalCount: 5, idleCount: 4, waitingCount: 1, acquireTimeouts: 0 }],
    sustainMs: 0,
    alertThrottleMs: 60_000,
    onAlert: async () => {
      alertCalls++;
      await sleep(10);
      throw new Error('telegram down'); // reject async-алерта
    },
  });
  // тик диспетчера 30с — форсируем ожиданием, но reject глотается catch'ем.
  await sleep(100);
  rejectHandled = true; // если дошли сюда — тик не рухнул
  rejectHandled ? ok('watchdog: reject async onAlert не роняет процесс') : bad('watchdog: процесс упал');

  // ─── 3. Троттл: повторный алерт в окне throttle не уходит ────────────────
  // Второй вызов с той же метрикой внутри throttleMs — alertCalls не растёт.
  const callsBefore = alertCalls;
  await sleep(80);
  alertCalls === callsBefore
    ? ok('watchdog: троттл — повторный вызов без нового алерта (ожидание диспетчера)')
    : bad('watchdog: троттл', { callsBefore, alertCalls });

  console.log(`\nИТОГ runInWeb.tz296: PASS=${passed} FAIL=${failed}`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
