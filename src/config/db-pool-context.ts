/**
 * =============================================================================
 * PULSE — DB Pool Routing Context (ТЗ-289, 2026-12-26)
 * =============================================================================
 *
 * AsyncLocalStorage-маршрутизация между двумя пулами PostgreSQL:
 *   - poolWeb — только HTTP-трафик (маркировка application_name 'pulse-web');
 *   - poolBg  — весь фон: кроны, воркеры, fire-and-forget из роутов ('pulse-bg').
 *
 * Контекст ставит webPoolMiddleware (в index.ts ДО роутов и лимитеров).
 * Всё, что выполняется вне web-контекста (кроны на старте, runInBg-таски),
 * автоматически маршрутизируется в bg-пул — существующие call sites не меняются.
 *
 * runInBg снимает унаследованный web-контекст: fire-and-forget задачи из
 * HTTP-хендлеров (res.json() отдан, работа продолжается) НЕ съедают web-пул.
 *
 * Только node:async_hooks — внешних зависимостей нет.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { Request, Response, NextFunction } from 'express';

export interface DbPoolContext {
  pool: 'web' | 'bg';
}

const als = new AsyncLocalStorage<DbPoolContext>();

/**
 * Express-middleware: вся цепочка обработки запроса (роуты, SSE, лимитеры)
 * выполняется в web-контексте → query/транзакции идут через poolWeb.
 */
export function webPoolMiddleware(req: Request, res: Response, next: NextFunction): void {
  als.run({ pool: 'web' }, next);
}

/**
 * Выполнить fn вне текущего web-контекста (в bg-контексте).
 * Для fire-and-forget задач из HTTP-хендлеров: нотификации, логи, длинные пересчёты.
 */
export function runInBg<T>(fn: () => Promise<T>): Promise<T> {
  return als.run({ pool: 'bg' }, fn);
}

/** Текущий контекст маршрутизации: 'web' внутри webPoolMiddleware, иначе 'bg'. */
export function getPoolContext(): 'web' | 'bg' {
  const store = als.getStore();
  return store && store.pool === 'web' ? 'web' : 'bg';
}

/**
 * Выполнить fn строго в web-контексте — даже из фонового (bg) потока.
 * Зеркало runInBg: нужно, когда bg-пул перегружен/болен, а запрос лёгкий
 * и важный (например, снимок pg_stat_activity для алерта watchdog, ТЗ-289/296-й пакет).
 */
export function runInWeb<T>(fn: () => Promise<T>): Promise<T> {
  return als.run({ pool: 'web' }, fn);
}

/** Тестовый хук: сам ALS-инстанс (единый на процесс, разделяется при re-require db.ts). */
export function _getAlsForTests(): AsyncLocalStorage<DbPoolContext> {
  return als;
}
