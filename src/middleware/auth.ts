/**
 * =============================================================================
 * PULSE — Auth Middleware (Проверка JWT токена)
 * =============================================================================
 *
 * Этот middleware защищает API эндпоинты.
 * Проверяет JWT токен из заголовка Authorization.
 *
 * Использование в роутерах:
 *   router.get('/profile', authMiddleware, async (req: AuthRequest, res) => {
 *     const userId = req.user!.userId;  // ← Доступно после проверки токена
 *   });
 *
 * Заголовок от клиента:
 *   Authorization: Bearer eyJhbGciOiJIUzI1NiIs...
 *
 * Если токен невалиден → 401 Unauthorized (эндпоинт не вызывается)
 */

import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { query } from '../config/db';
import { nowSql } from '../utils/nowSql';

const JWT_SECRET: string = process.env.JWT_SECRET!;
if (!JWT_SECRET) {
  throw new Error('JWT_SECRET environment variable is required');
}

// TZ-41: presence для админ-метрики «Сейчас онлайн». Любой авторизованный
// запрос обновляет last_connected_at, не чаще раза в минуту на юзера.
const USE_SQLITE = process.env.USE_SQLITE === 'true';
const lastPresenceWrite = new Map<string, number>();
const PRESENCE_THROTTLE_MS = 60 * 1000;

/**
 * Обновить presence юзера (fire-and-forget).
 * НИКОГДА не блокирует и не роняет основной запрос.
 */
function touchPresence(userId: string): void {
  const last = lastPresenceWrite.get(userId) || 0;
  if (Date.now() - last < PRESENCE_THROTTLE_MS) return;
  lastPresenceWrite.set(userId, Date.now());

  const p = USE_SQLITE
    ? query(
        `INSERT OR REPLACE INTO user_sessions (id, user_id, last_connected_at)
         VALUES ((SELECT id FROM user_sessions WHERE user_id = $1), $1, ${nowSql()})`,
        [userId, userId]
      )
    : query(
        `INSERT INTO user_sessions (user_id, last_connected_at)
         VALUES ($1, ${nowSql()})
         ON CONFLICT (user_id) DO UPDATE SET last_connected_at = ${nowSql()}`,
        [userId]
      );
  Promise.resolve(p).catch((e: any) => console.warn('[Presence] write failed:', e.message));
}

// ─── Расширяем Request — добавляем поле user ──────────────────────────────
// После проверки токена req.user содержит { userId, email }
export interface AuthRequest extends Request {
  user?: { userId: string; email: string };
}

// ─── Токен: источники и cookie-helpers (ТЗ-293, блокер архитектора) ─────────
// Браузерная навигация на /ai-fund не несёт Authorization (токен живёт в
// localStorage SPA) — premium видел гостевой апселл. Третий источник токена:
// cookie pulse_token, которую ставит login/register. Приоритет источников:
// Authorization: Bearer → ?token= (SSE) → cookie.
//
// CSRF-анализ (зафиксировано по ревизии архитектора):
//   - Cookie SameSite=Lax: на cross-site POST/PUT/DELETE кука НЕ прикрепляется
//     браузером → state-changing запросы через куку с чужого сайта невозможны.
//   - Lax допускает куку на top-level GET-навигацию — это и есть цель
//     (/ai-fund, /ta-api GET-поллинг с same-origin fetch: кука same-site).
//   - Все изменяющие вызовы /ta-api требуют Authorization-заголовок (fetch-
//     обёртка панели), приоритет которого ВЫШЕ cookie — подделать запрос,
//     «усилив» его кукой, нельзя: валидная кука ≠ расширение прав (та же
//     сессия, что и Bearer).
//   - Same-site CSRF (вредоносная страница на нашем origin) не даёт ничего
//     сверх того, что уже доступно самому origin'у.
// Secure не ставим: TLS терминирует Caddy, а Secure ломал бы http-dev
// (localhost/Render-промежутки). HttpOnly НЕ ставим: SPA читает localStorage.
export const PULSE_TOKEN_COOKIE = 'pulse_token';
export const SESSION_COOKIE_MAX_AGE_S = 7 * 24 * 3600; // срок JWT сессии (7d)

export function setPulseTokenCookie(res: Response, token: string): void {
  res.setHeader(
    'Set-Cookie',
    `${PULSE_TOKEN_COOKIE}=${encodeURIComponent(token)}; Path=/; SameSite=Lax; Max-Age=${SESSION_COOKIE_MAX_AGE_S}`
  );
}

export function clearPulseTokenCookie(res: Response): void {
  res.setHeader(
    'Set-Cookie',
    `${PULSE_TOKEN_COOKIE}=; Path=/; SameSite=Lax; Max-Age=0`
  );
}

/** Мини-парсер cookie без зависимостей: значение конкретного ключа. */
export function extractTokenFromCookie(req: Request): string | undefined {
  const raw = req.headers.cookie;
  if (!raw || typeof raw !== 'string') return undefined;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === PULSE_TOKEN_COOKIE) {
      const value = part.slice(idx + 1).trim();
      if (!value) return undefined;
      try {
        return decodeURIComponent(value) || undefined;
      } catch {
        return value;
      }
    }
  }
  return undefined;
}

// Извлечь сырой JWT из Authorization: Bearer, ?token= (ТОЛЬКО SSE) или cookie.
// Общий хелпер authMiddleware и optionalAuth — правка извлечения в одном
// месте не разъезжалась во втором.
//
// ИБ-фикс (TZ-293 audit): ?token= принимаем только на SSE-путях (EventSource
// не умеет заголовки): /api/news/stream, /api/sentiment/stream,
// /api/fact-check/:id/stream, /api/news/:id/fact-check/stream — все кончаются
// на /stream. На остальных путях query-токен игнорируется: токен в URL живёт
// в логах/истории браузера, а с cookie-аутентификацией (ТЗ-293) прямая нужда
// отпала. Приоритет на SSE: Authorization → ?token= → cookie; вне SSE:
// Authorization → cookie.
export function extractToken(req: Request): string | undefined {
  const authHeader = req.headers.authorization;
  if (authHeader) return authHeader.replace('Bearer ', '');
  const path = ((req as Request).path || req.url || '').split('?')[0];
  if (path.endsWith('/stream')) {
    const queryToken = typeof req.query?.token === 'string' ? req.query.token : undefined;
    if (queryToken) return queryToken;
  }
  return extractTokenFromCookie(req);
}

/**
 * authMiddleware — проверяет JWT токен
 *
 * Логика:
 *   1. Извлекает токен из заголовка Authorization: Bearer <token>
 *   2. Верифицирует токен (проверяет подпись и срок действия)
 *   3. Если валиден → добавляет req.user и вызывает next() (эндпоинт выполняется)
 *   4. Если невалиден → возвращает 401 (эндпоинт НЕ выполняется)
 */
export function authMiddleware(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    // Извлекаем токен из заголовка Authorization или из query (?token=...) для SSE
    const token = extractToken(req);
    if (!token) {
      return res.status(401).json({ error: 'No token provided' });
    }

    // Верифицируем токен (jwt.verify проверяет подпись и exp)
    // Если токен протух или подпись неверна → выбросит ошибку
    const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as { userId: string; email: string };

    // Сохраняем данные пользователя в req — роутер сможет использовать
    req.user = decoded;

    // TZ-41: presence (throttled, fire-and-forget)
    touchPresence(decoded.userId);

    // Пропускаем запрос дальше (к эндпоинту)
    next();
  } catch {
    // Любая ошибка верификации → 401
    res.status(401).json({ error: 'Invalid token' });
  }
}
