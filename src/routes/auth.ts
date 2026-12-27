/**
 * =============================================================================
 * PULSE — Auth Routes (Аутентификация)
 * =============================================================================
 *
 * Эндпоинты:
 *   POST /api/auth/register  — Регистрация нового пользователя
 *   POST /api/auth/login     — Вход (получение JWT токена)
 *   GET  /api/auth/me        — Проверка токена (кто я?)
 *   POST /api/auth/demo      — Демо-вход (без регистрации)
 *
 * JWT (JSON Web Token):
 *   - Токен подписывается секретом (JWT_SECRET)
 *   - Срок жизни: 7 дней
 *   - В payload: userId, email
 *   - Передаётся в заголовке: Authorization: Bearer <token>
 *
 * Пароли:
 *   - Хранятся как bcrypt hash (10 раундов)
 *   - НИКОГДА не хранятся в открытом виде
 */

import { Router } from 'express';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { query } from '../config/db';
import { validate } from '../middleware/validate';
import {
  RegisterSchema, LoginSchema,
  ForgotPasswordSchema, VerifyCodeSchema, ResetPasswordSchema,
} from '../schemas/auth';
import { buildSubscriptionStatus } from '../services/subscription';
import { ensureDefaultSubscriptions } from '../services/notifications/subscriptions';
import { getUserTagsFull, createUserTag } from '../services/tagManager';
import { sendPasswordResetCodeEmail, sendWelcomeEmail } from '../services/email';
import { sendTelegramMessage } from '../services/telegram';
import { notifyAdminsSystemAlert } from '../services/adminAlerts';
import {
  logRegister,
  logLogin,
  logForgotPassword,
  logPasswordReset,
  logEmailConnected,
} from '../services/activityLog';
// ТЗ-293 (блокер архитектора): cookie-сессия для браузерной навигации на
// /ai-fund (токен из localStorage заголовком не уходит). Ставим на выдаче
// JWT, гасим на сбросе пароля.
import { setPulseTokenCookie, clearPulseTokenCookie, extractToken } from '../middleware/auth';

const router = Router();
const JWT_SECRET: string = process.env.JWT_SECRET!;
if (!JWT_SECRET) {
  throw new Error('JWT_SECRET environment variable is required');
}
const USE_SQLITE = process.env.USE_SQLITE === 'true';

// ─── Стартовые теги при регистрации (ТЗ-119 v3, задача 11) ──────────────
// За фичефлагом STARTER_TAGS_ENABLED. Теги ищутся в каталоге user_defined_tags
// по имени (НЕ хардкодим UUID): не найден → warn и продолжаем без него.
// Подписка идёт тем же конвейером, что POST /user/tags (createUserTag):
// лимит тарифа НЕ обходится, фоновое enrichment — штатно для новых тегов.
const STARTER_TAGS_ENABLED = process.env.STARTER_TAGS_ENABLED === 'true';
const STARTER_TAGS = [
  { tagName: 'Сбербанк', tagType: 'company' },
  { tagName: 'Нефть', tagType: 'sector' },
];

async function ensureStarterTags(userId: string): Promise<Array<{ tag_name: string; tag_type: string }>> {
  const added: Array<{ tag_name: string; tag_type: string }> = [];
  if (!STARTER_TAGS_ENABLED) return added;
  for (const starter of STARTER_TAGS) {
    try {
      const found = await query(
        `SELECT tag_id, tag_name, tag_type FROM user_defined_tags WHERE LOWER(tag_name) = LOWER($1) LIMIT 1`,
        [starter.tagName]
      );
      if (found.rows.length === 0) {
        console.warn(`[Auth] Starter tag "${starter.tagName}" not found in catalog, skipping`);
        continue;
      }
      const catalog = found.rows[0];
      const result = await createUserTag(userId, catalog.tag_id, catalog.tag_name, catalog.tag_type);
      if (!result.success) {
        console.warn(`[Auth] Starter tag "${catalog.tag_name}" subscribe failed:`, result.error || 'unknown');
        continue;
      }
      if (!result.alreadySubscribed) {
        added.push({
          tag_name: result.resolvedTagName || catalog.tag_name,
          tag_type: result.detectedType || catalog.tag_type,
        });
      }
    } catch (err: any) {
      console.warn(`[Auth] Starter tag "${starter.tagName}" error:`, err?.message);
    }
  }
  return added;
}

// Detect platform from User-Agent string
function detectPlatform(userAgent?: string): string {
  if (!userAgent) return 'web';
  const ua = userAgent.toLowerCase();
  if (/iphone|ipad|ipod/.test(ua)) return 'ios';
  if (/android/.test(ua)) return 'android';
  if (/postman|insomnia/.test(ua)) return 'api';
  return 'web';
}

// Detect device/os/browser from User-Agent
function parseUserAgent(userAgent?: string) {
  const ua = (userAgent || '').toLowerCase();
  let device_type = 'desktop';
  if (/mobile|android|iphone/.test(ua)) device_type = 'mobile';
  else if (/tablet|ipad/.test(ua)) device_type = 'tablet';

  let os = 'unknown';
  if (/windows/.test(ua)) os = 'Windows';
  else if (/mac os/.test(ua)) os = 'macOS';
  else if (/android/.test(ua)) os = 'Android';
  else if (/iphone|ipad/.test(ua)) os = 'iOS';
  else if (/linux/.test(ua)) os = 'Linux';

  let browser = 'unknown';
  if (/chrome/.test(ua) && !/edg/.test(ua)) browser = 'Chrome';
  else if (/safari/.test(ua) && !/chrome/.test(ua)) browser = 'Safari';
  else if (/firefox/.test(ua)) browser = 'Firefox';
  else if (/edg/.test(ua)) browser = 'Edge';

  return { device_type, os, browser };
}

// Extract client IP from request
function getClientIp(req: any): string | null {
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) {
    const first = Array.isArray(forwarded) ? forwarded[0] : forwarded.split(',')[0];
    return first.trim();
  }
  return req.ip || null;
}

// Генератор UUID v4 (уникальный идентификатор для каждой записи)
function uuidv4(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.random() * 16 | 0;
    const v = c === 'x' ? r : (r & 0x3 | 0x8);
    return v.toString(16);
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// POST /api/auth/register — Регистрация
// ═══════════════════════════════════════════════════════════════════════════
// Принимает: { email, username, password }
// Возвращает: { token, user: { id, email, username, is_admin } }
// Ошибки: 400 (неверные данные), 409 (email уже занят), 500 (внутренняя)
router.post('/register', validate(RegisterSchema), async (req, res) => {
  try {
    const { email, username, password } = req.body;
    const source = req.body.source || 'web';

    // ─── Валидация ──────────────────────────────────────────────────────
    if (!email || !username || !password) {
      return res.status(400).json({ error: 'Email, username and password required' });
    }
    if (password.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters' });
    }

    // ─── Проверяем, не занят ли email (case-insensitive) ────────────────
    const existing = await query('SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [email]);
    if (existing.rows.length > 0) {
      return res.status(409).json({
        error: 'На эту почту уже зарегистрирован аккаунт',
        code: 'EMAIL_EXISTS'
      });
    }

    // ─── Проверяем, не занят ли username (case-insensitive) ─────────────
    // ТЗ-157: дубли имён раньше разрешались, теперь 409 USERNAME_EXISTS.
    // Порядок проверок важен: email первым — фронт уходит в автологин-фолбэк.
    const existingName = await query('SELECT id FROM users WHERE LOWER(username) = LOWER($1)', [username]);
    if (existingName.rows.length > 0) {
      return res.status(409).json({
        error: 'Это имя уже занято — придумайте другое',
        code: 'USERNAME_EXISTS'
      });
    }

    // ─── Хешируем пароль (bcrypt, 10 раундов) ───────────────────────────
    const passwordHash = await bcrypt.hash(password, 10);
    const userId = uuidv4();
    const clientIp = getClientIp(req);
    const platform = detectPlatform(req.headers['user-agent'] as string);
    const cohortDate = new Date().toISOString().split('T')[0];

    // ТЗ-187: атрибуция регистрации по меджик-линку урока. Валиден только
    // реально использованный (used) токен; битый/отсутствующий молча игнорим —
    // регистрация не ломается.
    let shareAttribution: {
      token: string;
      owner_user_id: string;
      lesson_id: string;
    } | null = null;
    const shareToken = typeof req.body.share_token === 'string' ? req.body.share_token : '';
    if (shareToken && /^[0-9a-f]{48}$/.test(shareToken)) {
      const shareR = await query(
        `SELECT owner_user_id, lesson_id FROM lesson_shares
         WHERE token = $1 AND used_at IS NOT NULL`,
        [shareToken],
      );
      if (shareR.rows.length > 0) {
        shareAttribution = {
          token: shareToken,
          owner_user_id: shareR.rows[0].owner_user_id,
          lesson_id: shareR.rows[0].lesson_id,
        };
      }
    }

    // ─── Создаём пользователя ───────────────────────────────────────────
    await query(
      `INSERT INTO users (id, email, username, password_hash, news_count,
         registration_source, registration_ip, timezone, locale, cohort_date, last_login_at, login_count)
       VALUES ($1, $2, $3, $4, 0, $5, $6, $7, $8, $9, $10, 1)`,
      [userId, email, username, passwordHash, shareAttribution ? 'lesson_share' : source, clientIp,
       req.body.timezone || null, req.body.locale || null, cohortDate, new Date().toISOString()]
    );

    // ТЗ-187: фиксируем конверсию шеринга → регистрацию; ТЗ-195: + момент
    // конверсии (ISO-параметр — конвенция share-роутов, NOW() не кросс-диалектен)
    if (shareAttribution) {
      await query(
        `UPDATE lesson_shares SET converted_user_id = $1, converted_at = $2 WHERE token = $3`,
        [userId, new Date().toISOString(), shareAttribution.token],
      ).catch(() => { /* атрибуция — best effort, регистрацию не ломаем */ });
    }

    // ─── Создаём настройки уведомлений по умолчанию ─────────────────────
    await query(
      `INSERT INTO notification_settings (user_id) VALUES ($1)`,
      [userId]
    );

    // ─── Сидируем матрицу подписок (новый рефактор уведомлений) ────────
    await ensureDefaultSubscriptions(userId);

    // ─── Стартовые теги (ТЗ-119 v3) — за фичефлагом STARTER_TAGS_ENABLED ──
    const starterTags = await ensureStarterTags(userId);

    // ─── Отправляем welcome-письмо (не блокируем ответ) ─────────────────
    sendWelcomeEmail(email, username).catch((err: any) => {
      console.error('[Auth] Welcome email failed:', err.message);
    });

    // ─── Генерируем JWT токен ───────────────────────────────────────────
    const token = jwt.sign({ userId, email, is_admin: false }, JWT_SECRET, { expiresIn: '7d' });
    setPulseTokenCookie(res, token);

    logRegister(userId, email, username, shareAttribution
      ? {
          share_token: shareAttribution.token,
          shared_by_user_id: shareAttribution.owner_user_id,
          lesson_id: shareAttribution.lesson_id,
        }
      : undefined).catch(() => {});
    logEmailConnected(userId, email).catch(() => {});

    res.status(201).json({
      token,
      user: { id: userId, email, username, is_admin: false },
      ...(starterTags.length > 0 ? { starterTags } : {}),
    });

    // ТЗ-119 Задача 2: регистрация сразу выдаёт JWT — юзер фактически залогинен.
    // Без строки в user_logins шаг «Logged In» воронки занижен (парольный
    // повторный логин может не случиться вообще, JWT живёт 7 дней).
    const now = new Date().toISOString();
    const userAgent = req.headers['user-agent'] as string || null;
    const { device_type, os, browser } = parseUserAgent(userAgent || undefined);
    query(
      `INSERT INTO user_logins (user_id, login_at, ip_address, user_agent, platform, device_type, os, browser)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [userId, now, clientIp, userAgent, platform, device_type, os, browser]
    ).catch((err: any) => {
      console.error('[Auth] Register login-stats write failed:', err.message);
    });
  } catch (err: any) {
    console.error('[Auth] Register error:', err.message);
    res.status(500).json({ error: 'Registration failed', details: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// POST /api/auth/login — Вход
// ═══════════════════════════════════════════════════════════════════════════
// Принимает: { email, password }
// Возвращает: { token, user: { id, email, username, is_admin } }
// Ошибки: 400 (нет данных), 404 (пользователь не найден), 401 (неверный пароль)
router.post('/login', validate(LoginSchema), async (req, res) => {
  try {
    const { email, password } = req.body;

    // ─── Валидация ──────────────────────────────────────────────────────
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password required' });
    }

    // ─── Ищем пользователя по email (case-insensitive) ──────────────────
    const result = await query(
      `SELECT id, email, username, password_hash, is_admin, is_blocked, subscription_active, subscription_plan,
              subscription_expires_at, subscription_auto_renew, scheduled_plan_downgrade,
              login_count, last_login_at
       FROM users WHERE LOWER(email) = LOWER($1)`,
      [email]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({
        error: 'Неправильный логин или пароль',
        code: 'USER_NOT_FOUND'
      });
    }

    const user = result.rows[0];

    // ─── Проверяем, не заблокирован ли пользователь ─────────────────────
    const isBlocked = user.is_blocked === 1 || user.is_blocked === true;
    if (isBlocked) {
      return res.status(403).json({
        error: 'Аккаунт заблокирован. Обратитесь в поддержку.',
        code: 'ACCOUNT_BLOCKED'
      });
    }

    // ─── Проверяем пароль (bcrypt.compare) ──────────────────────────────
    // bcrypt сравнивает plain-text пароль с хешем из БД
    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) {
      return res.status(401).json({
        error: 'Неправильный логин или пароль',
        code: 'INVALID_PASSWORD'
      });
    }

    // ─── Генерируем JWT токен и отвечаем сразу ───────────────────────────
    const isAdmin = user.is_admin === 1 || user.is_admin === true;
    const token = jwt.sign({ userId: user.id, email: user.email, is_admin: isAdmin }, JWT_SECRET, {
      expiresIn: '7d',
    });
    setPulseTokenCookie(res, token);

    const subStatus = await buildSubscriptionStatus({
      plan: user.subscription_plan || 'free',
      active: !!user.subscription_active,
      expiresAt: user.subscription_expires_at ? new Date(user.subscription_expires_at) : null,
      autoRenew: !!user.subscription_auto_renew,
      scheduledDowngrade: user.scheduled_plan_downgrade || null,
    });

    // ─── Теги пользователя — сразу в ответе логина (TZ-05) ─────────────────
    let tags: any[] = [];
    try {
      tags = await getUserTagsFull(user.id);
    } catch (err: any) {
      // Логин важнее тегов: ошибка запроса не ломает вход
      console.error('[Auth] Login tags fetch failed:', err.message);
    }

    res.json({
      token,
      user: {
        id: user.id,
        email: user.email,
        username: user.username,
        is_admin: user.is_admin === 1 || user.is_admin === true,
        subscription: subStatus,
      },
      tags,
    });

    // ─── Статистика логина — ПОСЛЕ ответа, в фоне ────────────────────────
    const now = new Date().toISOString();
    const clientIp = getClientIp(req);
    const userAgent = req.headers['user-agent'] as string || null;
    const platform = req.body.source || detectPlatform(userAgent || undefined);
    const { device_type, os, browser } = parseUserAgent(userAgent || undefined);

    Promise.all([
      query(
        `UPDATE users SET last_login_at = $1, login_count = COALESCE(login_count, 0) + 1 WHERE id = $2`,
        [now, user.id]
      ),
      query(
        `INSERT INTO user_logins (user_id, login_at, ip_address, user_agent, platform, device_type, os, browser)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [user.id, now, clientIp, userAgent, platform, device_type, os, browser]
      ),
    ]).catch((err: any) => {
      console.error('[Auth] Login stats write failed:', err.message);
    });

    logLogin(user.id, user.email).catch(() => {});
  } catch (err: any) {
    console.error('[Auth] Login error:', err.message);
    res.status(500).json({ error: 'Login failed', details: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// POST /api/auth/forgot-password — Запрос кода восстановления
// ═══════════════════════════════════════════════════════════════════════════
router.post('/forgot-password', validate(ForgotPasswordSchema), async (req, res) => {
  try {
    const { email } = req.body;

    const userResult = await query(
      `SELECT id, email, username FROM users WHERE LOWER(email) = LOWER($1)`,
      [email]
    );

    // Не раскрываем, существует ли email
    if (userResult.rows.length === 0) {
      return res.json({ success: true });
    }

    const user = userResult.rows[0];

    // Удаляем старые коды пользователя
    await query(
      `DELETE FROM password_reset_codes WHERE user_id = $1`,
      [user.id]
    );

    // Генерируем 6-значный код
    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();

    await query(
      `INSERT INTO password_reset_codes (user_id, code, expires_at)
       VALUES ($1, $2, $3)`,
      [user.id, code, expiresAt]
    );

    logForgotPassword(user.id, user.email).catch(() => {});

    // Отправляем email
    let sent = await sendPasswordResetCodeEmail(email, code);

    // Fallback в Telegram, если email не удался
    if (!sent) {
      const tgResult = await query(
        `SELECT target FROM user_channels
         WHERE user_id = $1 AND channel = 'telegram' AND is_active = ${USE_SQLITE ? '1' : 'TRUE'}
         LIMIT 1`,
        [user.id]
      );
      if (tgResult.rows.length > 0) {
        const chatId = tgResult.rows[0].target;
        const tgText = `Код для восстановления пароля PULSE: ${code}. Действителен 15 минут.`;
        sent = await sendTelegramMessage(chatId, tgText);
      }
    }

    if (!sent) {
      console.error('[Auth] Failed to deliver reset code to', email);
      // Провал доставки — операционный инцидент (env/квота/домен Resend),
      // а не ошибка конкретного пользователя. Анти-перебор не ломаем:
      // ответ выше по-прежнему {success:true}, алерт уходит админам
      // fire-and-forget, не задерживая ответ.
      notifyAdminsSystemAlert(
        `Не удалось доставить код восстановления пароля на ${email}. ` +
        `Проверьте логи Render: строки [Email]. Возможные причины: EMAIL_FROM/EMAIL_PROVIDER/RESEND_API_KEY, квота Resend.`
      ).catch(() => {});
    }

    res.json({ success: true });
  } catch (err: any) {
    console.error('[Auth] Forgot password error:', err.message);
    res.status(500).json({ error: 'Failed to process request' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// POST /api/auth/verify-code — Проверка кода и выдача reset-токена
// ═══════════════════════════════════════════════════════════════════════════
router.post('/verify-code', validate(VerifyCodeSchema), async (req, res) => {
  try {
    const { email, code } = req.body;

    const userResult = await query(
      `SELECT id FROM users WHERE LOWER(email) = LOWER($1)`,
      [email]
    );
    if (userResult.rows.length === 0) {
      return res.status(400).json({ error: 'Неверный или просроченный код', code: 'CODE_INVALID_OR_EXPIRED' });
    }
    const userId = userResult.rows[0].id;

    const codeResult = await query(
      `SELECT id, code FROM password_reset_codes
       WHERE user_id = $1 AND used = ${USE_SQLITE ? '0' : 'FALSE'} AND expires_at > NOW()
       ORDER BY created_at DESC LIMIT 1`,
      [userId]
    );

    if (codeResult.rows.length === 0 || codeResult.rows[0].code !== code) {
      return res.status(400).json({ error: 'Неверный или просроченный код', code: 'CODE_INVALID_OR_EXPIRED' });
    }

    // Помечаем код использованным
    await query(
      `UPDATE password_reset_codes SET used = ${USE_SQLITE ? '1' : 'TRUE'}, used_at = NOW() WHERE id = $1`,
      [codeResult.rows[0].id]
    );

    const resetToken = jwt.sign(
      { userId, email, purpose: 'password_reset' },
      JWT_SECRET,
      { expiresIn: '15m' }
    );

    res.json({ resetToken });
  } catch (err: any) {
    console.error('[Auth] Verify code error:', err.message);
    res.status(500).json({ error: 'Failed to verify code' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// POST /api/auth/reset-password — Сброс пароля
// ═══════════════════════════════════════════════════════════════════════════
router.post('/reset-password', validate(ResetPasswordSchema), async (req, res) => {
  try {
    const { resetToken, password } = req.body;

    let decoded: { userId: string; email: string; purpose?: string };
    try {
      decoded = jwt.verify(resetToken, JWT_SECRET) as any;
    } catch {
      return res.status(401).json({ error: 'Недействительная или просроченная ссылка', code: 'INVALID_RESET_TOKEN' });
    }

    if (decoded.purpose !== 'password_reset') {
      return res.status(401).json({ error: 'Недействительная или просроченная ссылка', code: 'INVALID_RESET_TOKEN' });
    }

    if (!password || password.length < 8) {
      return res.status(400).json({ error: 'Пароль должен быть не менее 8 символов' });
    }

    const userResult = await query(
      `SELECT id, email, username, password_hash, is_admin, subscription_active, subscription_plan,
              subscription_expires_at, subscription_auto_renew, scheduled_plan_downgrade
       FROM users WHERE id = $1`,
      [decoded.userId]
    );
    if (userResult.rows.length === 0) {
      return res.status(404).json({ error: 'Пользователь не найден' });
    }

    const user = userResult.rows[0];
    const passwordHash = await bcrypt.hash(password, 10);

    await query(
      `UPDATE users SET password_hash = $1 WHERE id = $2`,
      [passwordHash, user.id]
    );

    logPasswordReset(user.id, user.email).catch(() => {});

    const isAdmin = user.is_admin === 1 || user.is_admin === true;
    const token = jwt.sign(
      { userId: user.id, email: user.email, is_admin: isAdmin },
      JWT_SECRET,
      { expiresIn: '7d' }
    );
    // ТЗ-293: смена пароля гасит cookie-сессии (в т.ч. чужие устройства).
    // Новый JWT фронт сохраняет в localStorage — SPA-сессия продолжается.
    clearPulseTokenCookie(res);

    const subStatus = await buildSubscriptionStatus({
      plan: user.subscription_plan || 'free',
      active: !!user.subscription_active,
      expiresAt: user.subscription_expires_at ? new Date(user.subscription_expires_at) : null,
      autoRenew: !!user.subscription_auto_renew,
      scheduledDowngrade: user.scheduled_plan_downgrade || null,
    });

    res.json({
      token,
      user: {
        id: user.id,
        email: user.email,
        username: user.username,
        is_admin: isAdmin,
        subscription: subStatus,
      },
    });

    // ТЗ-119 Задача 1.3: сброс пароля выдаёт JWT (фактически это логин) —
    // пишем ту же статистику, что в /login, ПОСЛЕ ответа, в фоне.
    const now = new Date().toISOString();
    const clientIp = getClientIp(req);
    const userAgent = req.headers['user-agent'] as string || null;
    const platform = req.body.source || detectPlatform(userAgent || undefined);
    const { device_type, os, browser } = parseUserAgent(userAgent || undefined);

    Promise.all([
      query(
        `UPDATE users SET last_login_at = $1, login_count = COALESCE(login_count, 0) + 1 WHERE id = $2`,
        [now, user.id]
      ),
      query(
        `INSERT INTO user_logins (user_id, login_at, ip_address, user_agent, platform, device_type, os, browser)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [user.id, now, clientIp, userAgent, platform, device_type, os, browser]
      ),
    ]).catch((err: any) => {
      console.error('[Auth] Reset-password login stats write failed:', err.message);
    });

    logLogin(user.id, user.email).catch(() => {});
  } catch (err: any) {
    console.error('[Auth] Reset password error:', err.message);
    res.status(500).json({ error: 'Failed to reset password' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// GET /api/auth/me — Кто я? (проверка токена)
// ═══════════════════════════════════════════════════════════════════════════
// Заголовок: Authorization: Bearer <token>
// Возвращает: { user: { id, email, username, subscription_active, ... } }
// Ошибки: 401 (нет токена), 401 (токен невалиден), 404 (пользователь удалён)
router.get('/me', async (req, res) => {
  try {
    // ТЗ-293: токен — из заголовка, ?token= или cookie pulse_token
    const token = extractToken(req);
    if (!token) {
      return res.status(401).json({ error: 'No token' });
    }

    // Верифицируем токен (проверяем подпись и срок действия)
    const decoded = jwt.verify(token, JWT_SECRET) as { userId: string };

    // Загружаем пользователя из БД
    const result = await query(
      `SELECT id, email, username, subscription_active, subscription_plan, subscription_expires_at,
              subscription_auto_renew, scheduled_plan_downgrade, news_count, is_admin,
              ai_file_consent_at
       FROM users WHERE id = $1`,
      [decoded.userId]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    const user = result.rows[0];
    const subStatus = await buildSubscriptionStatus({
      plan: user.subscription_plan || 'free',
      active: !!user.subscription_active,
      expiresAt: user.subscription_expires_at ? new Date(user.subscription_expires_at) : null,
      autoRenew: !!user.subscription_auto_renew,
      scheduledDowngrade: user.scheduled_plan_downgrade || null,
    });

    res.json({
      user: {
        id: user.id,
        email: user.email,
        username: user.username,
        is_admin: user.is_admin === 1 || user.is_admin === true,
        subscription: subStatus,
        // TZ_FACTCHECK_PAGE §5: согласие на передачу файлов оператору ИИ
        ai_file_consent: !!user.ai_file_consent_at,
      },
    });
  } catch (err) {
    res.status(401).json({ error: 'Invalid token' });
  }
});

export default router;
