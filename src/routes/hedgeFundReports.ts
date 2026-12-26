// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-284: отчёты и сессии терминала «ИИ хедж-фонд»
//
// POST /reports   — только сервисный токен (svc-hedge-fund, ТЗ-280 §5.5;
//                   пользовательский JWT НЕ принимается — гейт по UUID).
//                   Идемпотентность по session_id (upsert).
// POST /sessions  — только сервисный токен; открытие сессии (status='running').
// GET  /reports   — свой список (пользовательский JWT), вместе с running.
// GET  /launch-token — пользовательский JWT + гейт тарифа ai_fund; выдаёт
//                   короткоживущий SSO-JWT (HS256, TERMINAL_SSO_SECRET) для входа
//                   в терминал без отдельного пароля (автологин из PULSE).
// ═══════════════════════════════════════════════════════════════════════════

import { Router, type NextFunction, type Response } from 'express';
import crypto from 'crypto';
import { query } from '../config/db';
import { runInBg } from '../config/db-pool-context'; // ТЗ-289: fire-and-forget уходит в bg-пул
import { authMiddleware, type AuthRequest } from '../middleware/auth';
import { requireFeatureGate } from '../middleware/requireFeatureGate';
import { hasFeature } from '../services/subscription';
import { sendHedgeFundNotifications } from '../services/hedgeFundNotifications';

const router = Router();

// Сервисная учётка ТЗ-280 §5.5 (не-админ, тариф club). Ровно её токены принимаем.
const SVC_USER_ID = '11111111-1111-4111-8111-00000000fd01';

const SSO_SECRET = process.env.TERMINAL_SSO_SECRET || '';
const TERMINAL_URL = (process.env.HEDGE_FUND_URL || 'https://terminal.pulse.inside-trade.ru').replace(/\/$/, '');
const SSO_TTL_SEC = 300;

const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TERMINAL_STATUSES = new Set(['running', 'completed', 'failed']);

// Гейт сервисного токена: authMiddleware уже проверил подпись JWT — здесь
// отсекаем токены обычных пользователей (у них другой userId).
function requireServiceToken(req: AuthRequest, res: Response, next: NextFunction): void {
  if (!req.user || req.user.userId !== SVC_USER_ID) {
    res.status(401).json({ error: 'service token required' });
    return;
  }
  next();
}

function normalizeSessionId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  return SESSION_ID_PATTERN.test(value) ? value : null;
}

function normalizeStatus(raw: unknown): 'completed' | 'failed' | null {
  return raw === 'completed' || raw === 'failed' ? raw : null;
}

function normalizeSummary(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.slice(0, 4000);
}

function normalizePayload(raw: unknown): unknown {
  if (raw === undefined || raw === null) return {};
  if (typeof raw === 'object') return raw;
  return { value: String(raw) };
}

// ── POST /reports (сервисный токен) ─────────────────────────────────────────
router.post('/reports', authMiddleware, requireServiceToken, async (req: AuthRequest, res) => {
  try {
    const sessionId = normalizeSessionId(req.body?.session_id);
    if (!sessionId) {
      return res.status(400).json({ error: 'session_id is required (up to 64 chars: A-Za-z0-9._-)' });
    }
    const status = normalizeStatus(req.body?.status);
    if (!status) {
      return res.status(400).json({ error: "status must be 'completed' | 'failed'" });
    }
    const userId = typeof req.body?.user_id === 'string' && req.body.user_id.trim()
      ? req.body.user_id.trim()
      : null;
    const summary = normalizeSummary(req.body?.summary);
    const payload = normalizePayload(req.body?.payload);

    // Идемпотентность: один upsert по session_id. H-4 (аудит ИБ): отчёт принимаем
    // ТОЛЬКО для существующей сессии (открытой через POST /sessions диспетчером) —
    // подделка session_id чужой сессии невозможна без знания uuid.
    const existing = await query(
      `SELECT user_id, status FROM hedge_fund_reports WHERE session_id = $1`,
      [sessionId]
    );
    if (existing.rows.length === 0) {
      return res.status(404).json({ error: 'unknown session_id' });
    }
    const wasTerminal = existing.rows[0]?.status === 'completed' || existing.rows[0]?.status === 'failed';
    const effectiveUserId = userId ?? (existing.rows[0]?.user_id as string | null) ?? null;

    await query(
      `INSERT INTO hedge_fund_reports (user_id, session_id, status, summary, payload)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (session_id) DO UPDATE SET
         user_id = COALESCE(EXCLUDED.user_id, hedge_fund_reports.user_id),
         status = CASE WHEN hedge_fund_reports.status IN ('completed','failed')
                       THEN hedge_fund_reports.status ELSE EXCLUDED.status END,
         summary = CASE WHEN hedge_fund_reports.status IN ('completed','failed')
                        THEN hedge_fund_reports.summary ELSE EXCLUDED.summary END,
         payload = CASE WHEN hedge_fund_reports.status IN ('completed','failed')
                        THEN hedge_fund_reports.payload ELSE EXCLUDED.payload END,
         updated_at = CASE WHEN hedge_fund_reports.status IN ('completed','failed')
                           THEN hedge_fund_reports.updated_at ELSE NOW() END`,
      [effectiveUserId, sessionId, status, summary, JSON.stringify(payload)]
    );

    // silent: системное закрытие (диспетчер по TTL/эвикции) — без уведомления
    // ТЗ-289: нотификации (push) — fire-and-forget, выполняем в bg-пуле
    if (!wasTerminal && effectiveUserId && req.body?.silent !== true) {
      void runInBg(() => sendHedgeFundNotifications({ userId: effectiveUserId, sessionId, status, summary }));
    }

    return res.json({ ok: true, session_id: sessionId, status, notified: !wasTerminal && Boolean(effectiveUserId) });
  } catch (err: any) {
    console.error('[HedgeFundReports] POST /reports failed:', err.message);
    return res.status(500).json({ error: 'internal error' });
  }
});

// ── POST /sessions (сервисный токен) — открытие сессии ──────────────────────
router.post('/sessions', authMiddleware, requireServiceToken, async (req: AuthRequest, res) => {
  try {
    const sessionId = normalizeSessionId(req.body?.session_id);
    if (!sessionId) {
      return res.status(400).json({ error: 'session_id is required' });
    }
    const userId = typeof req.body?.user_id === 'string' && req.body.user_id.trim()
      ? req.body.user_id.trim()
      : null;

    await query(
      `INSERT INTO hedge_fund_reports (user_id, session_id, status, summary, payload)
       VALUES ($1, $2, 'running', '', '{}')
       ON CONFLICT (session_id) DO UPDATE SET
         user_id = COALESCE(hedge_fund_reports.user_id, EXCLUDED.user_id)`,
      [userId, sessionId]
    );

    return res.json({ ok: true, session_id: sessionId, status: 'running' });
  } catch (err: any) {
    console.error('[HedgeFundReports] POST /sessions failed:', err.message);
    return res.status(500).json({ error: 'internal error' });
  }
});

// ── GET /reports (пользовательский JWT) ─────────────────────────────────────
router.get('/reports', authMiddleware, async (req: AuthRequest, res) => {
  try {
    // Зомби-guard: running без завершения дольше 3 ч → 'failed' (инстанс умер,
    // bridge не сработал — строку нельзя показывать крутящейся вечно).
    const expireSql = process.env.USE_SQLITE === 'true'
      ? `UPDATE hedge_fund_reports SET status='failed', summary='Сессия прервана' WHERE user_id=$1 AND status='running' AND created_at < datetime('now','-3 hours')`
      : `UPDATE hedge_fund_reports SET status='failed', summary='Сессия прервана' WHERE user_id=$1 AND status='running' AND created_at < NOW() - INTERVAL '3 hours'`;
    await query(expireSql, [req.user!.userId]);
    const result = await query(
      `SELECT session_id, status, summary, payload, created_at, updated_at
       FROM hedge_fund_reports
       WHERE user_id = $1
       ORDER BY created_at DESC
       LIMIT 50`,
      [req.user!.userId]
    );
    return res.json({ reports: result.rows });
  } catch (err: any) {
    console.error('[HedgeFundReports] GET /reports failed:', err.message);
    return res.status(500).json({ error: 'internal error' });
  }
});

// ── GET /launch-token (пользовательский JWT + гейт ai_fund) ─────────────────
router.get('/launch-token', authMiddleware, requireFeatureGate('ai_fund', 'ИИ хедж-фонд'), async (req: AuthRequest, res) => {
  try {
    if (!SSO_SECRET) {
      console.error('[HedgeFundReports] TERMINAL_SSO_SECRET is not configured');
      return res.status(503).json({ error: 'terminal SSO is not configured' });
    }

    const now = Math.floor(Date.now() / 1000);
    const header = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const payload = base64url(JSON.stringify({
      sub: req.user!.userId,
      name: req.user!.email || '',
      jti: crypto.randomUUID(), // M-5: одноразовость у диспетчера
      iat: now,
      exp: now + SSO_TTL_SEC,
    }));
    const signature = base64url(crypto.createHmac('sha256', SSO_SECRET).update(`${header}.${payload}`).digest());
    const token = `${header}.${payload}.${signature}`;

    return res.json({ url: `${TERMINAL_URL}/?launch=${token}`, token, expires_in: SSO_TTL_SEC });
  } catch (err: any) {
    console.error('[HedgeFundReports] GET /launch-token failed:', err.message);
    return res.status(500).json({ error: 'internal error' });
  }
});

// ── GET /user-feature (сервисный токен) — поллинг тарифа диспетчером ────────
// ТЗ-284 (аудит ИБ M-1): диспетчер периодически перепроверяет фичу ai_fund у
// активных сессий и гасит инстанс при отзыве подписки (окно ≤ интервала поллинга).
router.get('/user-feature', authMiddleware, requireServiceToken, async (req: AuthRequest, res) => {
  try {
    const userId = typeof req.query.user_id === 'string' ? req.query.user_id.trim() : '';
    if (!userId) {
      return res.status(400).json({ error: 'user_id is required' });
    }
    const has = await hasFeature(userId, 'ai_fund');
    return res.json({ user_id: userId, ai_fund: has });
  } catch (err: any) {
    console.error('[HedgeFundReports] GET /user-feature failed:', err.message);
    return res.status(500).json({ error: 'internal error' });
  }
});

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

export default router;
