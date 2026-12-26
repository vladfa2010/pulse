/**
 * =============================================================================
 * PULSE — ТЗ-292: системные метрики — реестр провайдеров, кэш, ring buffer
 * =============================================================================
 *
 * Критерии ТЗ-292 §4:
 *   1. Снапшот отдаёт ≥5 провайдеров, каждый с данными (не error).
 *   3. Расширяемость: новый провайдер = одна registerMetricProvider().
 *   6. Кэш 5 с: 3 быстрых подряд запроса → сбор выполнен один раз (счётчик).
 *
 * Покрытие:
 *   - структура снапшота: generatedAt/uptimeSec/providers, все ключи v1;
 *   - кэш снапшота: два вызова в окне кэша → один сбор; после TTL — второй;
 *   - ring buffer: ротация 60 точек, getSeries(N) отдаёт хвост;
 *   - провайдер с ошибкой → {error} в его слоте, снапшот не падает;
 *   - registerMetricProvider: новый провайдер виден в снапшоте (плагинность).
 *
 * Без PostgreSQL: 'pg' подменяется фейком через Module._load (паттерн
 * dbPools.tz289). Кэш сжат до 300 мс (env ДО require) — проверка пере-сбора
 * без 5-секундного слипа; боевое значение 5 с не меняется.
 *
 * Запуск: npx ts-node src/tests/systemMetrics.tz292.test.ts
 */

// ─── Env ДО любых require ───────────────────────────────────────────────────
process.env.USE_SQLITE = 'false';
process.env.DATABASE_URL = 'postgres://pulse:secret@localhost:5432/pulse_tz292';
process.env.SYSTEM_METRICS_CACHE_MS = '300'; // тестовый кэш (боевой — 5000)

// ─── Фейк 'pg' ──────────────────────────────────────────────────────────────
class FakePool {
  static instances: FakePool[] = [];

  options: any;
  totalCount = 2;
  idleCount = 1;
  waitingCount = 0;
  queries: Array<{ text: string; params?: any[] }> = [];

  constructor(options: any) {
    this.options = options;
    FakePool.instances.push(this);
  }

  on(_event: string, _cb: (...args: any[]) => void): void {}

  query(text: string, params?: any[]) {
    this.queries.push({ text, params });
    if (text.includes('pg_stat_activity')) {
      return Promise.resolve({
        rows: [
          { application_name: 'pulse-bg', state: 'idle', count: 2 },
          { application_name: 'pulse-web', state: 'active', count: 1 },
        ],
        rowCount: 2,
      });
    }
    return Promise.resolve({ rows: [{ statement_timeout: '30s' }], rowCount: 1 });
  }

  connect() {
    return Promise.resolve({
      query: (_t: string, _p?: any[]) => Promise.resolve({ rows: [], rowCount: 0 }),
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

function freshSystemMetrics() {
  for (const key of Object.keys(require.cache)) {
    if (key.includes('services/systemMetrics')) delete require.cache[key];
  }
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require('../services/systemMetrics');
}

function seriesPoint(ts: number) {
  return {
    ts,
    webTotal: 1,
    webWaiting: 0,
    bgTotal: 2,
    bgWaiting: 0,
    rssMb: 100,
    heapUsedMb: 50,
    tagMatcherRegexTests: 10,
  };
}

async function main() {
  const sm = freshSystemMetrics();

  console.log('── 1. Структура снапшота ────────────────────────────────────────');
  const snap = await sm.collectSnapshot();
  check('snapshot имеет generatedAt (ISO)', typeof snap.generatedAt === 'string' && !isNaN(Date.parse(snap.generatedAt)));
  check('snapshot имеет uptimeSec (число)', typeof snap.uptimeSec === 'number' && snap.uptimeSec >= 0);
  const keys = Object.keys(snap.providers);
  check('≥5 провайдеров в снапшоте', keys.length >= 5, keys);
  for (const k of ['pools', 'process', 'pgActivity', 'tagMatcher', 'boot', 'timers']) {
    check(`провайдер '${k}' присутствует`, keys.includes(k), keys);
  }
  check('pools: byName.web есть', !!(snap.providers.pools?.byName as any)?.web);
  check('pools: web.max число', typeof (snap.providers.pools?.byName as any)?.web?.max === 'number');
  check('process: rssMb > 0', typeof snap.providers.process?.rssMb === 'number' && (snap.providers.process.rssMb as number) > 0, snap.providers.process);
  check('process: heapUsedMb > 0', typeof snap.providers.process?.heapUsedMb === 'number' && (snap.providers.process.heapUsedMb as number) > 0);
  check('process: cpuUserSec число', typeof snap.providers.process?.cpuUserSec === 'number');
  check('process: eventLoopLagMs число', typeof snap.providers.process?.eventLoopLagMs === 'number');
  check('pgActivity: byApp[pulse-bg] = 2', (snap.providers.pgActivity?.byApp as any)?.['pulse-bg'] === 2, snap.providers.pgActivity);
  check('pgActivity: byState.active = 1', (snap.providers.pgActivity?.byState as any)?.active === 1);
  check('pgActivity: total = 3', snap.providers.pgActivity?.total === 3);
  check('tagMatcher: skipped (прогона ещё не было)', snap.providers.tagMatcher?.skipped === true, snap.providers.tagMatcher);
  check('boot: bootTs ISO', typeof snap.providers.boot?.bootTs === 'string' && !isNaN(Date.parse(snap.providers.boot.bootTs as string)));
  check('boot: quiet/grace булевы', typeof snap.providers.boot?.quiet === 'boolean' && typeof snap.providers.boot?.grace === 'boolean');
  check('boot: events — объект', typeof snap.providers.boot?.events === 'object' && snap.providers.boot.events !== null);
  check('timers: tickMs = 30000 (default)', snap.providers.timers?.tickMs === 30000, snap.providers.timers);
  check('timers: entries массив', Array.isArray(snap.providers.timers?.entries));
  check('timers: registrySize число', typeof snap.providers.timers?.registrySize === 'number');

  console.log('── 2. Кэш снапшота (3 быстрых запроса → один сбор) ─────────────');
  sm.__resetMetricRegistryForTests();
  const s1 = await sm.collectSnapshot();
  const s2 = await sm.collectSnapshot();
  const s3 = await sm.collectSnapshot();
  const stats1 = sm.getSnapshotStats();
  check('три вызова → collectCount = 1', stats1.collectCount === 1, stats1);
  check('второй/третий вызов — тот же объект кэша', s2 === s1 && s3 === s1);
  await sleep(400); // дольше тестового TTL 300 мс
  const s4 = await sm.collectSnapshot();
  const stats2 = sm.getSnapshotStats();
  check('после TTL — пере-сбор (collectCount = 2)', stats2.collectCount === 2, stats2);
  check('новый снапшот ≠ старому', s4 !== s1);

  console.log('── 3. Ring buffer: ротация и хвост ──────────────────────────────');
  sm.__resetMetricRegistryForTests();
  for (let i = 1; i <= 70; i++) sm.pushSeriesPoint(seriesPoint(i));
  const all = sm.getSeries(60);
  check('70 точек → буфер держит 60', all.length === 60, all.length);
  check('первая точка буфера = 11 (сдвиг)', all[0].ts === 11, all[0].ts);
  check('последняя точка = 70', all[all.length - 1].ts === 70);
  const tail = sm.getSeries(5);
  check('getSeries(5) отдаёт хвост [66..70]', tail.length === 5 && tail[0].ts === 66 && tail[4].ts === 70, tail.map((p: any) => p.ts));
  check('getSeries(100) капается на 60', sm.getSeries(100).length === 60);

  console.log('── 4. Провайдер с ошибкой не роняет снапшот ─────────────────────');
  sm.__resetMetricRegistryForTests();
  sm.registerMetricProvider({
    key: 'boom',
    title: 'Падающий провайдер',
    collect: async () => { throw new Error('kaboom'); },
  });
  const snapBoom = await sm.collectSnapshot(true);
  check('провайдер-ошибка → {error}', typeof snapBoom.providers.boom?.error === 'string' && (snapBoom.providers.boom.error as string).includes('kaboom'), snapBoom.providers.boom);
  check('соседние провайдеры целы (pools без error)', !('error' in snapBoom.providers.pools));
  check('снапшот собран целиком (≥6 ключей)', Object.keys(snapBoom.providers).length >= 6);

  console.log('── 5. Расширяемость: новый провайдер = одна регистрация ──────────');
  sm.registerMetricProvider({
    key: 'custom',
    title: 'Провайдер-заглушка',
    collect: async () => ({ value: 42 }),
  });
  const snapCustom = await sm.collectSnapshot(true);
  check('кастомный провайдер в снапшоте', (snapCustom.providers.custom as any)?.value === 42);
  sm.__resetMetricRegistryForTests();
  const snapReset = await sm.collectSnapshot(true);
  check('после reset кастомный провайдер убран', !('custom' in snapReset.providers) && !('boom' in snapReset.providers));

  console.log('');
  console.log(`Итог: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('UNEXPECTED ERROR:', err);
  process.exit(1);
});

// Модуль — чтобы локальные имена (passed/failed/check/...) не ушли
// в глобальную область и пересеклись с другими *.test.ts без ES-import.
export {};
