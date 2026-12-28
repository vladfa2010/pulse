/**
 * =============================================================================
 * PULSE — ТЗ-289: развод пулов БД web/background + poolMetrics
 * =============================================================================
 *
 * Критерии ТЗ-289 §5:
 *   3. runInBg: внутри web-контекста runInBg маршрутизирует query в bg-пул;
 *      без runInBg — в web-пул; вне web-контекста — в bg-пул.
 *   4. poolMetrics: getPoolMetrics() возвращает оба пула с полями
 *      {name, max, totalCount, idleCount, waitingCount, acquireTimeouts}.
 *   5. env: DB_POOL_WEB_MAX=6 → web-пул max=6; дефолты 10/25 без env.
 *
 * Без docker-PG: 'pg' подменяется фейком через Module._load (require-patch).
 * db.ts перечитывается из require.cache при смене env — db-pool-context
 * НЕ выгружается, ALS-инстанс общий (как в проде).
 *
 * Запуск: npx ts-node src/tests/dbPools.tz289.test.ts
 */

// ─── Env ДО любых require (db.ts читает env на загрузке модуля) ────────────
process.env.USE_SQLITE = 'false';
process.env.DATABASE_URL = 'postgres://pulse:secret@localhost:5432/pulse_tz289';
process.env.DB_POOL_WEB_MAX = '10';
process.env.DB_POOL_BG_MAX = '25';

// ─── Фейк 'pg' ────────────────────────────────────────────────────────────
class FakePool {
  static instances: FakePool[] = [];

  options: any;
  totalCount = 0;
  idleCount = 0;
  waitingCount = 0;
  queries: Array<{ text: string; params?: any[] }> = [];
  connectCalls = 0;
  failNextConnectWith: Error | null = null;

  constructor(options: any) {
    this.options = options;
    FakePool.instances.push(this);
  }

  on(_event: string, _cb: (...args: any[]) => void): void {}

  query(text: string, params?: any[]) {
    this.queries.push({ text, params });
    return Promise.resolve({ rows: [{ statement_timeout: '30s' }], rowCount: 1 });
  }

  connect() {
    this.connectCalls++;
    if (this.failNextConnectWith) {
      const err = this.failNextConnectWith;
      this.failNextConnectWith = null;
      return Promise.reject(err);
    }
    return Promise.resolve({
      query: (_text: string, _params?: any[]) => Promise.resolve({ rows: [], rowCount: 0 }),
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

// ─── Test runner ──────────────────────────────────────────────────────────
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

/** Перечитывает db.ts из require.cache (db-pool-context остаётся — ALS общий). */
function freshDb() {
  for (const key of Object.keys(require.cache)) {
    if (key.includes('config/db') && !key.includes('db-pool-context') && !key.includes('db-sqlite')) {
      delete require.cache[key];
    }
  }
  FakePool.instances = [];
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require('../config/db');
}

// eslint-disable-next-line @typescript-eslint/no-var-requires
const poolCtx = require('../config/db-pool-context');

async function main() {
  console.log('── 1. Создание пулов: параметры web/bg (ТЗ-289 Задача 1) ─────────');

  let db = freshDb();
  check('создано ровно три пула (ТЗ-294: + opinions)', FakePool.instances.length === 3, FakePool.instances.length);

  const web = FakePool.instances[0];
  const bg = FakePool.instances[1];
  const opinions = FakePool.instances[2];
  check('web: max=10 (дефолт DB_POOL_WEB_MAX)', web.options.max === 10, web.options.max);
  check('web: connectionTimeoutMillis=5000 (fail-fast)', web.options.connectionTimeoutMillis === 5000, web.options.connectionTimeoutMillis);
  check(`web: application_name='pulse-web'`, web.options.application_name === 'pulse-web', web.options.application_name);
  check('web: statement_timeout=30000', web.options.statement_timeout === 30000, web.options.statement_timeout);
  check('web: idleTimeoutMillis=60000', web.options.idleTimeoutMillis === 60000, web.options.idleTimeoutMillis);
  check('web: keepAlive=true', web.options.keepAlive === true, web.options.keepAlive);

  check('bg: max=25 (дефолт DB_POOL_BG_MAX)', bg.options.max === 25, bg.options.max);
  check('bg: connectionTimeoutMillis=10000 (как раньше)', bg.options.connectionTimeoutMillis === 10000, bg.options.connectionTimeoutMillis);
  check(`bg: application_name='pulse-bg'`, bg.options.application_name === 'pulse-bg', bg.options.application_name);
  check('bg: statement_timeout=30000', bg.options.statement_timeout === 30000, bg.options.statement_timeout);

  // ТЗ-294 M1: poolOpinions парсингом DATABASE_URL с подменой имени БД
  check('opinions: max=5 (ТЗ-294)', opinions.options.max === 5, opinions.options.max);
  check(`opinions: application_name='pulse-opinions'`, opinions.options.application_name === 'pulse-opinions', opinions.options.application_name);
  check('opinions: connectionTimeoutMillis=10000', opinions.options.connectionTimeoutMillis === 10000, opinions.options.connectionTimeoutMillis);
  check('M1: DATABASE_URL парсится, имя БД подменено на pulse_opinions',
    typeof opinions.options.connectionString === 'string' &&
    opinions.options.connectionString.startsWith('postgres://pulse:secret@localhost:5432/') &&
    opinions.options.connectionString.endsWith('/pulse_opinions'),
    opinions.options.connectionString);
  check('M1: localhost в URL → ssl=false',
    opinions.options.ssl === false, opinions.options.ssl);
  check('boot-проверка SHOW statement_timeout идёт через poolBg (opinions не тронут)',
    bg.queries.some(q => q.text === 'SHOW statement_timeout') &&
    !web.queries.some(q => q.text === 'SHOW statement_timeout') &&
    !opinions.queries.some(q => q.text === 'SHOW statement_timeout'),
    { web: web.queries.length, bg: bg.queries.length, opinions: opinions.queries.length });

  console.log('── 2. Маршрутизация query по ALS (ТЗ-289 Задача 2, критерий 3) ────');

  const texts = (pool: FakePool) => pool.queries.map(q => q.text);

  // 2a. Внутри web-контекста query → web-пул
  web.queries = []; bg.queries = [];
  await new Promise<void>((resolve, reject) => {
    poolCtx.webPoolMiddleware({}, {}, async () => {
      try {
        await db.query('SELECT 1');
        resolve();
      } catch (e) { reject(e); }
    });
  });
  check('web-контекст: query ушла в web-пул', texts(web).includes('SELECT 1'), texts(web));
  check('web-контекст: bg-пул не тронут', !texts(bg).includes('SELECT 1'), texts(bg));

  // 2b. runInBg внутри web-контекста → bg-пул
  web.queries = []; bg.queries = [];
  await new Promise<void>((resolve, reject) => {
    poolCtx.webPoolMiddleware({}, {}, async () => {
      try {
        await poolCtx.runInBg(async () => {
          await db.query('SELECT 2');
        });
        resolve();
      } catch (e) { reject(e); }
    });
  });
  check('runInBg в web-контексте: query ушла в bg-пул', texts(bg).includes('SELECT 2'), texts(bg));
  check('runInBg в web-контексте: web-пул не тронут', !texts(web).includes('SELECT 2'), texts(web));

  // 2c. Вне web-контекста → bg-пул
  web.queries = []; bg.queries = [];
  await db.query('SELECT 3');
  check('вне web-контекста: query ушла в bg-пул (кроны/воркеры)', texts(bg).includes('SELECT 3'), texts(bg));
  check('вне web-контекста: web-пул не тронут', !texts(web).includes('SELECT 3'), texts(web));

  // 2d. Транзакции: pool.connect() маршрутизируется по ALS
  web.connectCalls = 0; bg.connectCalls = 0;
  await new Promise<void>((resolve, reject) => {
    poolCtx.webPoolMiddleware({}, {}, async () => {
      try {
        const client = await db.pool.connect();
        client.release();
        await poolCtx.runInBg(async () => {
          const c2 = await db.pool.connect();
          c2.release();
        });
        resolve();
      } catch (e) { reject(e); }
    });
  });
  check('web-контекст: pool.connect() → web-пул', web.connectCalls === 1, web.connectCalls);
  check('runInBg: pool.connect() → bg-пул', bg.connectCalls === 1, bg.connectCalls);

  console.log('── 3. getPoolMetrics: структура (ТЗ-289 Задача 3 + ТЗ-294 opinions) ──');

  const metrics = db.getPoolMetrics();
  check('метрики: три пула (web/bg/opinions)', Array.isArray(metrics) && metrics.length === 3, metrics.length);
  const mWeb = metrics.find((m: any) => m.name === 'web');
  const mBg = metrics.find((m: any) => m.name === 'bg');
  const mOpinions = metrics.find((m: any) => m.name === 'opinions');
  const fields = ['name', 'max', 'totalCount', 'idleCount', 'waitingCount', 'acquireTimeouts'];
  check('web: все поля контракта на месте',
    !!mWeb && fields.every(f => f in mWeb), mWeb);
  check('bg: все поля контракта на месте',
    !!mBg && fields.every(f => f in mBg), mBg);
  check('opinions: все поля контракта на месте (ТЗ-294 v1.2)',
    !!mOpinions && fields.every(f => f in mOpinions), mOpinions);
  check('web: max из env', mWeb && mWeb.max === 10, mWeb);
  check('bg: max из env', mBg && mBg.max === 25, mBg);
  check('opinions: max=5', mOpinions && mOpinions.max === 5, mOpinions);

  // acquireTimeouts: симулируем timeout-ошибку acquire
  bg.failNextConnectWith = new Error('timeout expired');
  const before = db.getPoolMetrics().find((m: any) => m.name === 'bg').acquireTimeouts;
  await db.pool.connect().then(() => bad('acquire-timeout: ожидалась ошибка', null), () => {});
  const after = db.getPoolMetrics().find((m: any) => m.name === 'bg').acquireTimeouts;
  check('acquireTimeouts инкрементируется при timeout', after === before + 1, { before, after });

  console.log('── 4. env DB_POOL_WEB_MAX подхватывается (критерий 5) ─────────────');

  process.env.DB_POOL_WEB_MAX = '6';
  db = freshDb();
  const mWeb6 = db.getPoolMetrics().find((m: any) => m.name === 'web');
  check('DB_POOL_WEB_MAX=6 → web max=6', mWeb6 && mWeb6.max === 6, mWeb6);
  const mBgDef = db.getPoolMetrics().find((m: any) => m.name === 'bg');
  check('bg без своего env → max=25', mBgDef && mBgDef.max === 25, mBgDef);

  console.log('── 4б. ТЗ-294 M1: OPINIONS_DB_* override + маршрутизация oquery ──────');

  process.env.OPINIONS_DB_NAME = 'pulse_opinions_custom';
  db = freshDb();
  const mOpCustom = FakePool.instances[2];
  check('M1: OPINIONS_DB_NAME подменяет имя БД в connectionString',
    typeof mOpCustom.options.connectionString === 'string' &&
    mOpCustom.options.connectionString.endsWith('/pulse_opinions_custom'),
    mOpCustom.options.connectionString);
  delete process.env.OPINIONS_DB_NAME;

  // Override полным набором env (без DATABASE_URL) → объектный конфиг
  const savedDbUrl = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  process.env.OPINIONS_DB_HOST = 'db.opinions.internal';
  process.env.OPINIONS_DB_PORT = '6432';
  process.env.OPINIONS_DB_USER = 'op_user';
  process.env.OPINIONS_DB_PASSWORD = 'op_secret';
  db = freshDb();
  const mOpOverride = FakePool.instances[2];
  check('M1: override host/port/user/password → объектный конфиг',
    mOpOverride.options.host === 'db.opinions.internal' &&
    mOpOverride.options.port === 6432 &&
    mOpOverride.options.user === 'op_user' &&
    mOpOverride.options.password === 'op_secret' &&
    mOpOverride.options.database === 'pulse_opinions',
    mOpOverride.options);
  check('M1: не-localhost override → ssl rejectUnauthorized',
    mOpOverride.options.ssl && mOpOverride.options.ssl.rejectUnauthorized === false,
    mOpOverride.options.ssl);
  delete process.env.OPINIONS_DB_HOST;
  delete process.env.OPINIONS_DB_PORT;
  delete process.env.OPINIONS_DB_USER;
  delete process.env.OPINIONS_DB_PASSWORD;
  process.env.DATABASE_URL = savedDbUrl;

  // oquery маршрутизируется строго в poolOpinions, query — в bg-пул
  db = freshDb();
  const opPool = FakePool.instances[2];
  const bgPool = FakePool.instances[1];
  opPool.queries = []; bgPool.queries = [];
  await db.oquery('SELECT 11');
  await db.query('SELECT 12');
  check('oquery → poolOpinions (контур «Мнения»)',
    opPool.queries.some((q: any) => q.text === 'SELECT 11') &&
    !bgPool.queries.some((q: any) => q.text === 'SELECT 11'),
    { op: opPool.queries.length, bg: bgPool.queries.length });
  check('query → bg-пул (инфраструктура основного контура)',
    bgPool.queries.some((q: any) => q.text === 'SELECT 12') &&
    !opPool.queries.some((q: any) => q.text === 'SELECT 12'),
    { op: opPool.queries.length, bg: bgPool.queries.length });

  console.log('── 5. SQLite-режим: getPoolMetrics пустой, pool=null ───────────────');

  process.env.USE_SQLITE = 'true';
  delete process.env.DATABASE_URL;
  const dbSqlite = freshDb();
  check('SQLite: getPoolMetrics() → []', Array.isArray(dbSqlite.getPoolMetrics()) && dbSqlite.getPoolMetrics().length === 0, dbSqlite.getPoolMetrics());
  check('SQLite: pool === null', dbSqlite.pool === null, dbSqlite.pool);
  // ALS-хук доступен и в SQLite (middleware безопасен — queryFn единый)
  check('SQLite: runInBg/webPoolMiddleware доступны',
    typeof poolCtx.runInBg === 'function' && typeof poolCtx.webPoolMiddleware === 'function');

  console.log('');
  console.log(`Результат: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Unexpected error:', err);
  process.exit(1);
});

// Делаем файл модулем — иначе top-level переменные (passed/failed/...) попадут
// в глобальную область и пересекутся с другими *.test.ts без ES-import.
export {};
