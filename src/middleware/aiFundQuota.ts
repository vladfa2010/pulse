/**
 * =============================================================================
 * PULSE — AI-Fund Run Quota Middleware (ТЗ-293, Задача 1в)
 * =============================================================================
 *
 * Ключ LLM (DeepSeek) серверный — счёт владельца защищён дневными квотами
 * полных прогонов (старт POST /ta-api/api/run через прокси). Чат/drawer
 * квотой не считаются (дешёвые вызовы).
 *
 * Механика:
 *   - Таблица ai_fund_usage (user_id, day, runs), PK (user_id, day);
 *     день — по МСК: (now() AT TIME ZONE 'Europe/Moscow')::date.
 *   - Инкремент атомарный: INSERT ... ON CONFLICT DO UPDATE ... WHERE
 *     runs < $2 RETURNING runs. Строка не вернулась → квота исчерпана.
 *   - Лимиты по плану: premium 10, club 15, pro 15; env-override
 *     AI_FUND_QUOTA_PREMIUM / _CLUB / _PRO. Клубный доступ без клубного
 *     плана (ручная выдача) — как club; берём max(plan, club). *   - Превышение → 429 {error:'ai_fund_quota', limit, used, resets_at},
 *     resets_at — полночь МСК (считается в SQL, без гонок часовых поясов).
 *
 * Использование (только на старте прогона, после gate):
 *   router.post('/api/run', aiFundRunQuota, handler);
 */

import type { Response, NextFunction } from 'express';
import type { AuthRequest } from './auth';
import { query } from '../config/db';
import { getUserSubscription, getPlanById, computeAccessState } from '../services/subscription';
import { hasClubAccess } from '../services/club';

// Дефолты решением владельца 27.12 (ТЗ-293 v3.1): 10/15/15 прогонов в день.
const DEFAULT_LIMITS: Record<string, number> = {
  premium: 10,
  club: 15,
  pro: 15,
};

/** Лимит плана с env-override (AI_FUND_QUOTA_<PLAN верхний регистр>). */
export function quotaLimitForPlan(planId: string): number {
  const envRaw = process.env[`AI_FUND_QUOTA_${planId.toUpperCase()}`];
  if (envRaw !== undefined) {
    const parsed = parseInt(envRaw, 10);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return DEFAULT_LIMITS[planId] ?? 0;
}

/**
 * Дневной лимит пользователя — grace-aware, как gate (ревизия архитектора):
 * юзер в grace-периоде сохраняет лимит плана, иначе получал бы 429 «limit 0»
 * при живом grace-доступе через requireAiFundGate. Платные планы требуют
 * активности подписки с учётом grace (computeAccessState, та же логика, что
 * в hasFeature); free (plan_level 0) — не требует.
 * При клубном доступе — max(план, club) (pro с клубом остаётся на 15,
 * ручная выдача даёт 15).
 */
export async function resolveAiFundLimit(userId: string): Promise<number> {
  const [sub, club] = await Promise.all([getUserSubscription(userId), hasClubAccess(userId)]);
  const plan = await getPlanById(sub.plan);
  let limit = 0;
  if (plan) {
    const access = computeAccessState(sub.expiresAt);
    if ((plan.plan_level ?? 0) === 0 || access.active || access.inGrace) {
      limit = quotaLimitForPlan(sub.plan);
    }
  }
  if (club) limit = Math.max(limit, quotaLimitForPlan('club'));
  return limit;
}

/** Атомарный инкремент квоты. Возвращает runs после инкремента или null. */
export async function incrementAiFundUsage(userId: string, limit: number): Promise<number | null> {
  const result = await query(
    `INSERT INTO ai_fund_usage (user_id, day, runs, updated_at)
     VALUES ($1, (now() AT TIME ZONE 'Europe/Moscow')::date, 1, now())
     ON CONFLICT (user_id, day) DO UPDATE
       SET runs = ai_fund_usage.runs + 1, updated_at = now()
       WHERE ai_fund_usage.runs < $2
     RETURNING runs`,
    [userId, limit]
  );
  if (result.rows.length === 0) return null;
  return Number(result.rows[0].runs);
}

/** Текущее потребление за сегодня (для used в 429). */
async function getAiFundUsage(userId: string): Promise<number> {
  const result = await query(
    `SELECT runs FROM ai_fund_usage
     WHERE user_id = $1 AND day = (now() AT TIME ZONE 'Europe/Moscow')::date`,
    [userId]
  );
  return result.rows.length > 0 ? Number(result.rows[0].runs) : 0;
}

/**
 * Возврат квоты (ревизия архитектора): инкремент делается до проксирования;
 * если движок отказал (не-2xx: 400/409/502) — прогон не стартовал, квота
 * возвращается. Декремент не ниже 0, только за сегодня (день МСК).
 */
export async function decrementAiFundUsage(userId: string): Promise<void> {
  await query(
    `UPDATE ai_fund_usage
     SET runs = GREATEST(runs - 1, 0), updated_at = now()
     WHERE user_id = $1 AND day = (now() AT TIME ZONE 'Europe/Moscow')::date AND runs > 0`,
    [userId]
  );
}

/** Полночь МСК (следующая) — для resets_at. */
async function nextMidnightMsk(): Promise<string> {
  const result = await query(
    `SELECT ((date_trunc('day', now() AT TIME ZONE 'Europe/Moscow') + interval '1 day')
             AT TIME ZONE 'Europe/Moscow') AS resets_at`,
    []
  );
  return new Date(result.rows[0].resets_at).toISOString();
}

export function aiFundRunQuota(opts: { limitFor?: (userId: string) => Promise<number> } = {}) {
  const limitFor = opts.limitFor ?? resolveAiFundLimit;
  return async function aiFundRunQuotaMiddleware(
    req: AuthRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    const userId = req.user!.userId;
    const limit = await limitFor(userId);
    if (limit <= 0) {
      res.status(429).json({
        error: 'ai_fund_quota',
        limit: 0,
        used: 0,
        message: 'Прогоны недоступны на текущем тарифе.',
      });
      return;
    }
    const runs = await incrementAiFundUsage(userId, limit);
    if (runs !== null) {
      next();
      return;
    }
    res.status(429).json({
      error: 'ai_fund_quota',
      limit,
      used: await getAiFundUsage(userId),
      resets_at: await nextMidnightMsk(),
      message: `Дневной лимит прогонов исчерпан (${limit}). Новые прогоны — после полуночи по Москве.`,
    });
  };
}
