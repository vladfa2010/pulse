/**
 * =============================================================================
 * PULSE — Database Configuration
 * =============================================================================
 *
 * Этот файл определяет, к какой базе данных подключаться.
 * Поддерживает 3 режима:
 *
 *   1. SQLite (локальная разработка) — файл на диске, zero-config
 *   2. PostgreSQL через DATABASE_URL (production на Render)
 *   3. PostgreSQL через отдельные переменные (резервный вариант)
 *
 * Переменные окружения:
 *   USE_SQLITE=true      → SQLite режим (локально)
 *   DATABASE_URL=...     → PostgreSQL через connection string (на Render)
 *   DB_HOST, DB_PORT...  → PostgreSQL через отдельные параметры
 *   DB_POOL_WEB_MAX=10   → размер web-пула (HTTP-трафик, ТЗ-289)
 *   DB_POOL_BG_MAX=25    → размер bg-пула (кроны/воркеры/fire-and-forget, ТЗ-289)
 *
 * ТЗ-294 (эпик ТЗ-182, этап 2): второй контур «Мнения» — отдельная БД
 * pulse_opinions на том же кластере PG. Третий пул poolOpinions (max 5,
 * application_name 'pulse-opinions'); фасад oquery(text, params) — все запросы
 * контура мнений только через него (bg-пул, ALS-контекст не нужен — контур
 * сам фоновый). Конфиг (M1, Render-safe): парсинг DATABASE_URL с подменой
 * имени БД на OPINIONS_DB_NAME (default 'pulse_opinions'); env
 * OPINIONS_DB_HOST/PORT/USER/PASSWORD — опциональный override. В SQLite-режиме
 * oquery маршрутизируется на отдельный файл (db-sqlite-opinions.ts, M4).
 * Сумма пулов: 10 + 25 + 5 = 40 ≤ 45 (v1.2, agent-24).
 *
 * PostgreSQL-режимы (ТЗ-289, инцидент 26.12): вместо одного пула создаются два —
 *   poolWeb (max DB_POOL_WEB_MAX, connectionTimeoutMillis 5000, application_name
 *   'pulse-web') — только HTTP-трафик; poolBg (max DB_POOL_BG_MAX,
 *   connectionTimeoutMillis 10000, application_name 'pulse-bg') — весь фон.
 * Маршрутизация — через AsyncLocalStorage (src/config/db-pool-context.ts):
 * контекст {pool:'web'} ставит webPoolMiddleware в index.ts ДО роутов; всё
 * остальное (кроны, воркеры, runInBg-таски) идёт в bg-пул. Существующие
 * call sites (query / pool.connect()) без изменений.
 *
 * На Render (production):
 *   - DATABASE_URL задаётся автоматически при создании PostgreSQL
 *   - SSL обязателен (rejectUnauthorized: false)
 *   - SQLite НЕ использовать — данные теряются при деплое
 *
 * Пример DATABASE_URL:
 *   postgresql://user:password@host:5432/database
 */

import dotenv from 'dotenv';
import { getPoolContext } from './db-pool-context';

dotenv.config();

// ─── Определяем режим работы ──────────────────────────────────────────────
const USE_SQLITE = process.env.USE_SQLITE === 'true';
const DATABASE_URL = process.env.DATABASE_URL || '';

// ═══════════════════════════════════════════════════════════════════════════
// Поддержка транзакций через pool.connect()
// pool нужен для BEGIN/COMMIT/ROLLBACK (одно соединение = одна транзакция)
// query() использует pool.query() — разное соединение на каждый вызов
//
// ТЗ-289: в PG-режимах два пула (poolWeb/poolBg), маршрутизация по ALS.
// Экспорт `pool` — фасад: connect()/query() уходят в пул текущего контекста.
// ═══════════════════════════════════════════════════════════════════════════
let poolWeb: any = null;
let poolBg: any = null;
let poolOpinions: any = null;   // ТЗ-294: контур «Мнения» → БД pulse_opinions

// Единая функция query — работает одинаково для SQLite и PostgreSQL
let queryFn: (text: string, params?: any[]) => Promise<{ rows: any[]; rowCount?: number }>;
// ТЗ-294: фасад контура «Мнения» — в PG на poolOpinions, в SQLite на отдельный файл
let oqueryFn: (text: string, params?: any[]) => Promise<{ rows: any[]; rowCount?: number }>;

// Счётчики acquire-timeout ошибок (ТЗ-289, Задача 3 — poolMetrics)
const acquireTimeouts = { web: 0, bg: 0, opinions: 0 };

/** Пул текущего ALS-контекста: web-контекст → poolWeb, иначе → poolBg. */
function activePool(): any {
  return getPoolContext() === 'web' ? poolWeb : poolBg;
}

/**
 * Обёртка connect() для подсчёта acquire-timeout ошибок (poolMetrics).
 * pool.query() внутри pg-пула тоже идёт через this.connect() (callback-стиль)
 * — обёртка покрывает и прямые connect(), и query().
 */
function trackAcquireTimeouts(pool: any, kind: 'web' | 'bg' | 'opinions'): void {
  const origConnect = pool.connect.bind(pool);
  const isTimeout = (err: any) =>
    !!err && typeof err.message === 'string' && err.message.includes('timeout');
  pool.connect = (...args: any[]) => {
    // Callback-стиль: connect((err, client, release) => {...})
    if (typeof args[0] === 'function') {
      const cb = args[0];
      return origConnect((err: any, client: any, release: any) => {
        if (isTimeout(err)) acquireTimeouts[kind]++;
        cb(err, client, release);
      });
    }
    // Promise-стиль: await connect()
    const result = origConnect(...args);
    if (result && typeof result.catch === 'function') {
      return result.catch((err: any) => {
        if (isTimeout(err)) acquireTimeouts[kind]++;
        throw err;
      });
    }
    return result;
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// РЕЖИМ 1: SQLite (локальная разработка)
// ═══════════════════════════════════════════════════════════════════════════
if (USE_SQLITE) {
  const sqlite = require('./db-sqlite');
  queryFn = sqlite.query;
  const sqliteOpinions = require('./db-sqlite-opinions'); // ТЗ-294 M4: отдельный файл
  oqueryFn = sqliteOpinions.query;
  // SQLite не поддерживает pool — транзакции через sqlite3 напрямую
  console.log('[DB] Using SQLite (file-based, zero-config; opinions → separate file)');

// ═══════════════════════════════════════════════════════════════════════════
// РЕЖИМ 2+3: PostgreSQL — два пула (web/bg) с ALS-маршрутизацией (ТЗ-289)
// ═══════════════════════════════════════════════════════════════════════════
} else {
  const { Pool } = require('pg');

  const webMax = parseInt(process.env.DB_POOL_WEB_MAX || '10', 10);
  const bgMax = parseInt(process.env.DB_POOL_BG_MAX || '25', 10);

  // Общие параметры соединения (без размера пула / application_name)
  const baseConfig: any = DATABASE_URL
    ? {
        // Локальный dev-стенд (localhost) не поддерживает SSL; на Render SSL обязателен
        connectionString: DATABASE_URL,
        ssl: /localhost|127\.0\.0\.1|::1/.test(DATABASE_URL) ? false : { rejectUnauthorized: false },
      }
    : {
        host: process.env.DB_HOST || 'localhost',
        port: parseInt(process.env.DB_PORT || '5432'),
        database: process.env.DB_NAME || 'pulse',
        user: process.env.DB_USER || 'pulse_user',
        password: process.env.DB_PASSWORD || '',
      };

  // TZ-289 (инцидент 26.12): web-пул fail-fast 5 с — юзер получает ошибку ≤5 с
  // вместо бесконечного висения за соединением, выжатым фоновым стадом.
  poolWeb = new Pool({
    ...baseConfig,
    max: webMax,
    statement_timeout: 30000,
    // ТЗ-289-пакет: страховка от утёкших транзакций — statement_timeout их не
    // убивает; 60 с idle в транзакции → принудительный rollback коннекта.
    idle_in_transaction_session_timeout: 60000,
    idleTimeoutMillis: 60000,
    connectionTimeoutMillis: 5000,
    keepAlive: true,
    application_name: 'pulse-web',
  });
  // Фон: как раньше (10 с на acquire), max 25; сумма 35 ≤ PG max_connections 50.
  poolBg = new Pool({
    ...baseConfig,
    max: bgMax,
    statement_timeout: 30000,
    idle_in_transaction_session_timeout: 60000,
    idleTimeoutMillis: 60000,
    connectionTimeoutMillis: 10000,
    keepAlive: true,
    application_name: 'pulse-bg',
  });

  poolWeb.on('error', (err: any) => {
    console.error('PostgreSQL pool error (web):', err);
  });
  poolBg.on('error', (err: any) => {
    console.error('PostgreSQL pool error (bg):', err);
  });
  trackAcquireTimeouts(poolWeb, 'web');
  trackAcquireTimeouts(poolBg, 'bg');

  // ─── ТЗ-294 M1: poolOpinions (контур «Мнения», БД pulse_opinions) ────────
  // Render-safe: на проде есть только DATABASE_URL (имя основной БД) —
  // парсим его и подменяем имя БД на OPINIONS_DB_NAME. OPINIONS_DB_* —
  // опциональный override (host/port/user/password). Ни URL, ни override
  // нет → дефолт host=postgres (compose-сеть), name=pulse_opinions.
  const OPINIONS_DB_NAME = process.env.OPINIONS_DB_NAME || 'pulse_opinions';
  const OPINIONS_MAX = parseInt(process.env.DB_POOL_OPINIONS_MAX || '5', 10);
  const hasOpinionsOverrides = !!(
    process.env.OPINIONS_DB_HOST || process.env.OPINIONS_DB_PORT ||
    process.env.OPINIONS_DB_USER || process.env.OPINIONS_DB_PASSWORD
  );
  let opinionsConfig: any;
  if (hasOpinionsOverrides) {
    opinionsConfig = {
      host: process.env.OPINIONS_DB_HOST || 'postgres',
      port: parseInt(process.env.OPINIONS_DB_PORT || '5432'),
      database: OPINIONS_DB_NAME,
      user: process.env.OPINIONS_DB_USER || 'pulse_user',
      password: process.env.OPINIONS_DB_PASSWORD || '',
      ssl: /localhost|127\.0\.0\.1|::1/.test(process.env.OPINIONS_DB_HOST || '')
        ? false
        : { rejectUnauthorized: false },
    };
  } else if (DATABASE_URL) {
    try {
      const opinionsUrl = new URL(DATABASE_URL);
      opinionsUrl.pathname = `/${OPINIONS_DB_NAME}`;
      // Render-наследие: DATABASE_URL может тащить ?sslmode=require — локальный
      // контейнерный PG SSL не принимает («server does not support SSL»).
      // Вырезаем ssl-параметры строки, дальше решает явная опция ssl ниже.
      opinionsUrl.searchParams.delete('sslmode');
      opinionsUrl.searchParams.delete('ssl');
      opinionsConfig = {
        connectionString: opinionsUrl.toString(),
        ssl: /localhost|127\.0\.0\.1|::1|^postgres$|^pulse-postgres$/.test(opinionsUrl.hostname) ? false : { rejectUnauthorized: false },
      };
    } catch {
      console.error('[DB] Failed to parse DATABASE_URL for poolOpinions — opinions contour disabled');
      opinionsConfig = null;
    }
  } else {
    // VPS-контур без DATABASE_URL (DB_* индивидуальные): наследуем параметры
    // основного подключения (baseConfig — host/port/user/password из DB_*/compose),
    // подменяем только имя БД. Пустой password по умолчанию давал silent-фейл
    // аутентификации (контур мнений мёртв без единого лога).
    opinionsConfig = { ...baseConfig, database: OPINIONS_DB_NAME };
  }

  if (opinionsConfig) {
    poolOpinions = new Pool({
      ...opinionsConfig,
      max: OPINIONS_MAX,
      statement_timeout: 30000,
      idle_in_transaction_session_timeout: 60000,
      idleTimeoutMillis: 60000,
      connectionTimeoutMillis: 10000,
      keepAlive: true,
      application_name: 'pulse-opinions',
    });
    poolOpinions.on('error', (err: any) => {
      console.error('PostgreSQL pool error (opinions):', err);
    });
    trackAcquireTimeouts(poolOpinions, 'opinions');
  }

  queryFn = (text: string, params?: any[]) => activePool().query(text, params);
  oqueryFn = poolOpinions
    ? (text: string, params?: any[]) => poolOpinions.query(text, params)
    : () => Promise.reject(new Error('poolOpinions is not configured (DATABASE_URL unparseable)'));

  console.log(
    `[DB] Using PostgreSQL via ${DATABASE_URL ? 'DATABASE_URL' : 'individual config'} ` +
    `(TZ-289: web pool max=${webMax}, bg pool max=${bgMax}; TZ-294: opinions pool max=${OPINIONS_MAX} → ${OPINIONS_DB_NAME})`
  );

  // Boot-time check через poolBg (старт вне HTTP-контекста — бут-миграции
  // и эта проверка не должны появляться с маркировкой pulse-web).
  poolBg.query('SHOW statement_timeout').then((res: any) => {
    console.log('[DB] statement_timeout =', res.rows[0]?.statement_timeout);
  }).catch((err: any) => {
    console.error('[DB] Failed to read statement_timeout:', err.message);
  });
}

// Фасад pool для транзакций: connect()/query() маршрутизируются по ALS
// (web-контекст → poolWeb, иначе → poolBg). В SQLite — null, как раньше.
const poolFacade: any = USE_SQLITE
  ? null
  : {
      connect: () => activePool().connect(),
      query: (text: string, params?: any[]) => activePool().query(text, params),
      on: (event: string, cb: (...args: any[]) => void) => {
        poolWeb.on(event, cb);
        poolBg.on(event, cb);
      },
    };

// ═══════════════════════════════════════════════════════════════════════════
// Экспорт
// ═══════════════════════════════════════════════════════════════════════════

export interface PoolMetricsEntry {
  name: 'web' | 'bg' | 'opinions';
  max: number;
  totalCount: number;
  idleCount: number;
  waitingCount: number;
  acquireTimeouts: number;
}

/**
 * Метрики пулов (ТЗ-289, Задача 3; ТЗ-294 v1.2: + opinions). Контракт имени
 * зафиксирован: потребитель — [BootReport] ТЗ-290 (Задача 3.4) и /debug/pools.
 * В SQLite-режиме пулов нет — возвращаем пустой массив.
 */
export function getPoolMetrics(): PoolMetricsEntry[] {
  if (!poolWeb || !poolBg) return [];
  const metrics: PoolMetricsEntry[] = [
    {
      name: 'web',
      max: poolWeb.options.max,
      totalCount: poolWeb.totalCount,
      idleCount: poolWeb.idleCount,
      waitingCount: poolWeb.waitingCount,
      acquireTimeouts: acquireTimeouts.web,
    },
    {
      name: 'bg',
      max: poolBg.options.max,
      totalCount: poolBg.totalCount,
      idleCount: poolBg.idleCount,
      waitingCount: poolBg.waitingCount,
      acquireTimeouts: acquireTimeouts.bg,
    },
  ];
  if (poolOpinions) {
    metrics.push({
      name: 'opinions',
      max: poolOpinions.options.max,
      totalCount: poolOpinions.totalCount,
      idleCount: poolOpinions.idleCount,
      waitingCount: poolOpinions.waitingCount,
      acquireTimeouts: acquireTimeouts.opinions,
    });
  }
  return metrics;
}

export const query = queryFn;
// ТЗ-294: фасад контура «Мнения» — БД pulse_opinions (pg poolOpinions или
// отдельный SQLite-файл). Никогда не смешивать с основным query.
export const oquery = oqueryFn;
export const pool = poolFacade;  // ← для транзакций (null в SQLite)
export default { query };
