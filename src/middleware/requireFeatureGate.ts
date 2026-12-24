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
import { hasFeature, getActivePlans } from '../services/subscription';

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
