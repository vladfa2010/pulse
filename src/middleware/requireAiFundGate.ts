/**
 * =============================================================================
 * PULSE — Require AI-Fund Gate Middleware (ТЗ-293)
 * =============================================================================
 *
 * Гейт доступа к «ИИ хедж-фонду» (TradingAgents). Доступ даёт:
 *   - фича-флаг ai_fund плана (grace-aware hasFeature, сверяет
 *     features_registry.is_active) — requireFeatureGate('ai_fund') уже
 *     доведён до конца в ТЗ-293 (миграция ai_fund_v1.sql), ИЛИ
 *   - членство в TG-клубе / ручная клубная выдача админа
 *     (hasClubAccess, TZ-197-club) — осознанно включён владельцем (v3).
 *
 * Контракт отказа:
 *   - JSON-режим (API /ta-api/*): 403 {error:'ai_fund_locked',
 *     upgrade_required:true, eligible_plans:[...]} (reuse-паттерн
 *     requirePremium/requireFeatureGate: min_plan / min_price).
 *   - HTML-режим (GET /ai-fund): апселл-страница (тарифы/клуб) — по ТЗ-293
 *     §6 п.2 гость/без доступа получает HTML, а не голый 403-JSON.
 *   - Гость без токена: 401 (+ HTML-апселл в HTML-режиме).
 *
 * Использование:
 *   app.use('/ai-fund', requireAiFundGate({ html: true }), aiFundSpaRouter);
 *   app.use('/ta-api', requireAiFundGate(), taApiRouter);
 */

import type { Response, NextFunction } from 'express';
import type { AuthRequest } from './auth';
import { hasFeature, getActivePlans } from '../services/subscription';
import { hasClubAccess } from '../services/club';

const LABEL = 'ИИ хедж-фонд';

export interface AiFundGateOptions {
  /** true — отказ отдавать апселл-HTML страницей (для GET /ai-fund). */
  html?: boolean;
}

/** Проверка доступа без отправки ответа: для /api/ai-fund/access и тестов. */
export async function checkAiFundAccess(
  userId: string
): Promise<{ allowed: boolean; reason: 'plan' | 'club' | null }> {
  if (await hasFeature(userId, 'ai_fund')) return { allowed: true, reason: 'plan' };
  if (await hasClubAccess(userId)) return { allowed: true, reason: 'club' };
  return { allowed: false, reason: null };
}

/** Тарифы, где флаг ai_fund включён — для апселла (контракт requirePremium). */
export async function getAiFundEligiblePlans(): Promise<
  Array<{ id: string; name: string; price: number }>
> {
  const eligible = (await getActivePlans()).filter((p) => p.features?.ai_fund === true);
  return eligible.map((p) => ({ id: p.id, name: p.name, price: p.price }));
}

/** Апселл-HTML: гость/без доступа видит предложение тарифов/клуба, не 5xx. */
export function aiFundUpsellHtml(opts: { guest?: boolean } = {}): string {
  const title = opts.guest ? 'Войдите, чтобы продолжить' : `${LABEL} — доступ по подписке`;
  const lead = opts.guest
    ? '«ИИ хедж-фонд» доступен авторизованным пользователям с подпиской Premium, Club или Pro.'
    : '«ИИ хедж-фонд» (мульти-агентный анализ тикеров) доступен на тарифах Premium, Club и Pro, а также членам закрытого клуба.';
  // Гостю — вход/регистрация с возвратом на /ai-fund (фронт по ?auth=…
  // открывает AuthModal и возвращает после логина); без доступа — апселл тарифов.
  const primary = opts.guest
    ? `<a class="btn" href="/?auth=login&returnUrl=/ai-fund">Войти</a><a class="btn ghost" href="/?auth=register&returnUrl=/ai-fund">Начать</a>`
    : `<a class="btn" href="/pricing">Смотреть тарифы</a>`;
  return `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title} — PULSE</title>
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700&display=swap" rel="stylesheet" />
<style>
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
       background:#060606;color:#fff;font-family:'Inter',system-ui,-apple-system,sans-serif}
  .card{max-width:520px;margin:24px;padding:40px 32px;border-radius:16px;text-align:center;
        background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.08)}
  .logo{font-size:20px;font-weight:700;letter-spacing:.12em;margin-bottom:20px;
        background:linear-gradient(135deg,#00D4FF,#0099CC);-webkit-background-clip:text;
        background-clip:text;color:transparent}
  h1{font-size:24px;margin:0 0 12px} p{color:rgba(255,255,255,.7);line-height:1.5;margin:0 0 24px}
  a.btn{display:inline-block;margin:4px 6px;padding:12px 24px;border-radius:999px;
        font-weight:600;text-decoration:none;color:#060606;
        background:linear-gradient(135deg,#00D4FF,#0099CC)}
  a.ghost{color:#00D4FF;border:1px solid rgba(0,212,255,.4);background:transparent}
</style>
</head>
<body>
  <div class="card">
    <div class="logo">PULSE</div>
    <h1>${title}</h1>
    <p>${lead}</p>
    ${primary}
    <a class="btn ghost" href="/">На главную</a>
  </div>
</body>
</html>`;
}

export function requireAiFundGate(opts: AiFundGateOptions = {}) {
  return async function requireAiFundGateMiddleware(
    req: AuthRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    const userId = req.user?.userId;
    if (!userId) {
      if (opts.html) {
        res.status(401).send(aiFundUpsellHtml({ guest: true }));
      } else {
        res.status(401).json({ error: 'Unauthorized' });
      }
      return;
    }

    const access = await checkAiFundAccess(userId);
    if (access.allowed) {
      (req as AuthRequest & { aiFundReason?: 'plan' | 'club' }).aiFundReason = access.reason!;
      next();
      return;
    }

    const eligible = await getAiFundEligiblePlans();
    if (opts.html) {
      res.status(403).send(aiFundUpsellHtml());
      return;
    }
    res.status(403).json({
      error: 'ai_fund_locked',
      message:
        eligible.length > 0
          ? `${LABEL} доступен на тарифах: ${eligible.map((p) => p.name).join(', ')} или по членству в клубе`
          : `${LABEL} недоступен на текущих тарифах`,
      upgrade_required: true,
      min_plan: eligible[0]?.id ?? null,
      min_price: eligible[0]?.price ?? null,
      eligible_plans: eligible.map((p) => p.id),
    });
  };
}
