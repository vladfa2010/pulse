/**
 * =============================================================================
 * PULSE — Require Feature Gate Middleware (ТЗ-280)
 * =============================================================================
 *
 * Обобщение requirePremium на произвольный фича-флаг: единый источник правды —
 * subscription_plans.features + hasFeature() (grace-aware, сверяет
 * features_registry.is_active). Контракт 403 динамический: перечисляет тарифы,
 * где флаг включён (upgrade_required / min_plan / min_price).
 *
 * Именно requireFeatureGate (не requireFeature): в services/subscription.ts
 * уже есть requireFeature с другим контрактом (403 без upgrade-полей).
 *
 * Использование:
 *   router.get('/x', authMiddleware, requireFeatureGate('ai_fund', 'ИИ хедж-фонд'), handler);
 */

import type { Response, NextFunction } from 'express';
import type { AuthRequest } from './auth';
import { hasFeature, getActivePlans, getUserSubscription, getPlanById } from '../services/subscription';

// ТЗ-284 (аудит ИБ L-8): фичи платного контура не могут жить на free-плане —
// plan_level 0 не требует активной подписки, и ошибочная отметка в free открыла
// бы фичу всем залогиненным. Список — явный, расширять при добавлении платных фич.
const PAID_GATED_FEATURES = new Set(['ai_fund']);

export function requireFeatureGate(featureId: string, label: string = featureId) {
  return async function requireFeatureGateMiddleware(
    req: AuthRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    const userId = req.user?.userId;
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    if (await hasFeature(userId, featureId)) {
      if (PAID_GATED_FEATURES.has(featureId)) {
        const sub = await getUserSubscription(userId);
        const plan = await getPlanById(sub.plan);
        if ((plan?.plan_level ?? 0) < 1) {
          const eligible = (await getActivePlans()).filter((p) => p.features?.[featureId] === true && (p.plan_level ?? 0) > 0);
          res.status(403).json({
            error: `${label} доступен на тарифах: ${eligible.map((p) => p.name).join(', ')}`,
            upgrade_required: true,
            min_plan: eligible[0]?.id ?? null,
            min_price: eligible[0]?.price ?? null,
          });
          return;
        }
      }
      next();
      return;
    }

    const eligible = (await getActivePlans()).filter((p) => p.features?.[featureId] === true);
    const names = eligible.map((p) => p.name).join(', ');
    res.status(403).json({
      error: names
        ? `${label} доступен на тарифах: ${names}`
        : `${label} недоступен на текущих тарифах`,
      upgrade_required: true,
      min_plan: eligible[0]?.id ?? null,
      min_price: eligible[0]?.price ?? null,
    });
  };
}
