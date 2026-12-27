/**
 * =============================================================================
 * PULSE — Rate Limiting
 * =============================================================================
 *
 * Task 4: Защита API от DDoS и спама.
 * Разные лимиты для разных endpoint:
 *   - Auth (логин/регистрация): строгий лимит — защита от брутфорса
 *   - API (общие): стандартный лимит
 *   - Webhook (YuKassa): высокий лимит — YuKassa шлёт много запросов
 */

import rateLimit from 'express-rate-limit';
import { Request, Response } from 'express';

// ─── Auth endpoints — защита от брутфорса ─────────────────────────────────
// 15 попыток за 15 минут на IP
export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,  // 15 минут
  max: 15,                      // 15 попыток
  message: {
    error: 'Слишком много попыток. Попробуйте через 15 минут.',
    retryAfter: '15 minutes',
  },
  standardHeaders: true,   // X-RateLimit-*
  legacyHeaders: false,    // Отключаем X-Rate-Limit-*
  keyGenerator: (req) => req.ip || 'unknown',
  validate: { trustProxy: false },
  skip: (req) => {
    // У этих путей свои лимитеры, /me — обычный авторизованный GET
    const path = req.path || '';
    if (['/forgot-password', '/verify-code', '/reset-password', '/me'].includes(path)) return true;
    // Readiness-гейт деплоя (update-backend.sh) и incident-watch логинятся
    // probe-учёткой каждые 5–15с/мин — без пропуска гейт сам себя добивает
    // 429 и делиет бакет с мониторингом (факт 27.12). Пропуск — строго для
    // технической учётки из env (registration_source='monitoring-probe',
    // без привилегий, исключена из админ-алертов).
    if (path === '/login') {
      const email = (req.body?.email || '').toLowerCase();
      const probes = [process.env.LOGIN_PROBE_EMAIL, process.env.READINESS_PROBE_LOGIN]
        .filter(Boolean).map((e) => String(e).toLowerCase());
      if (email && probes.includes(email)) return true;
    }
    return false;
  },
});

// ─── Forgot password — защита от спама по email ───────────────────────────
// 3 запроса в час на email
export const forgotPasswordLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,  // 1 час
  max: 3,                     // 3 запроса в час
  message: {
    error: 'Слишком много попыток восстановления. Попробуйте через час.',
    retryAfter: '1 hour',
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.body?.email || req.ip || 'unknown',
  validate: { trustProxy: false },
});

// ─── Password reset flow (verify-code / reset-password) ───────────────────
// 10 попыток за 15 минут на IP
export const passwordResetFlowLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,  // 15 минут
  max: 10,                    // 10 попыток — flow из 3-4 запросов
  message: {
    error: 'Слишком много попыток. Попробуйте через 15 минут.',
    retryAfter: '15 minutes',
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.ip || 'unknown',
  validate: { trustProxy: false },
});

// ─── API endpoints — стандартный лимит ────────────────────────────────────
// 300 запросов за 15 минут на IP
export const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,  // 15 минут
  max: 300,                     // 300 запросов
  message: {
    error: 'Слишком много запросов. Попробуйте позже.',
    retryAfter: '15 minutes',
  },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => {
    const path = req.path || '';
    // Health check для Render мониторинга
    if (path === '/health') return true;
    // SSE-потоки — у них долгоживущие соединения
    if (path === '/api/news/stream' || path === '/api/sentiment/stream') return true;
    // Webhook'и имеют свой собственный лимитер
    if (path.startsWith('/api/webhook/')) return true;
    // Админка имеет свой собственный лимитер (adminLimiter, 3×)
    if (path.startsWith('/api/admin')) return true;
    // MCP имеет свой собственный лимитер (mcpLimiter, ТЗ-183 Задача 5)
    if (path === '/mcp' || path.startsWith('/mcp/')) return true;
    // ТЗ-293: /ta-api — прокси панели TradingAgents: поллинг статуса прогона
    // каждые 2,5 с (~24/мин) умер бы на общем лимите; у /ta-api свой
    // лимитер (taLimiter, 600/15 мин) — монтируется до apiLimiter.
    if (path === '/ta-api' || path.startsWith('/ta-api/')) return true;
    // Статус-страница и debug
    if (path === '/' || path === '/debug/version') return true;
    return false;
  },
  validate: { trustProxy: false },
});

// ─── ТЗ-293: /ta-api (прокси TradingAgents) — 600/15 мин на IP ───────────────
// Панель поллит /api/status каждые 2,5 с (~24/мин) + этапы прогона; общий
// apiLimiter для /ta-api отключён (skip выше), иначе прогон 40+ мин упирался
// бы в 429 на ~13-й минуте. 600/15мин = с запасом над живым поллингом,
// устойчивый абуз (подбор/спам) всё равно упирается.
export const taLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,  // 15 минут
  max: 600,                     // 600 запросов
  message: {
    error: 'Слишком много запросов к ИИ-фонду. Попробуйте позже.',
    retryAfter: '15 minutes',
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.ip || 'unknown',
  validate: { trustProxy: false },
});

// ─── ТЗ-293 (ИБ-фикс): чат-допрос агентов — 30 сообщений/15 мин на юзера ────
// Дешёвые вызовы по квоте прогонов не считаются, но LLM-сообщения чата идут
// на счёт владельца (ключ серверный, M2) — без лимита один пользователь мог
// сгенерировать неограниченный расход. Per-user (а не per-IP): ключ userId,
// fallback IP. Миграция БД не нужна (in-memory бакет express-rate-limit).
export const taChatLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,  // 15 минут
  max: 30,                      // 30 сообщений
  message: {
    error: 'Слишком много сообщений в чате ИИ-фонда. Попробуйте через 15 минут.',
    retryAfter: '15 minutes',
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req as Request & { user?: { userId: string } }).user?.userId || req.ip || 'unknown',
  validate: { trustProxy: false },
});

/**
 * ТЗ-278: путь TimeMachine внутри app.use('/api/admin', ...) имеет обрезанный
 * req.path ('/timemachine/...'), поэтому проверяем originalUrl без query.
 */
export function isTimeMachineAdminPath(originalUrl: string): boolean {
  const p = originalUrl.split('?')[0].toLowerCase();
  return p === '/api/admin/timemachine' || p.startsWith('/api/admin/timemachine/');
}

// ─── Admin API — отдельный лимит (3× от apiLimiter) ────────────────────────
// Админка: табы дёргают списки/метрики, upload/progress-polling, превью
// голосов — суммарно легко упирается в общие 300/15min. Просьба владельца:
// лимит операций админки увеличен втрое. apiLimiter для /api/admin НЕ считает
// (skip ниже), иначе двойной учёт съел бы выигрыш.
export const adminLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,  // 15 минут
  max: 900,                     // 900 запросов (3 × 300)
  message: {
    error: 'Слишком много запросов админки. Попробуйте позже.',
    retryAfter: '15 minutes',
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req as any).user?.userId || req.ip || 'unknown',
  skip: (req) => isTimeMachineAdminPath(req.originalUrl || req.url || ''),
  validate: { trustProxy: false },
});

// ─── TimeMachine — read-only polling из памяти (ТЗ-278) ─────────────────────
// Вкладка TimeMachine опрашивает status (5с) + monsters (2с) / leaders (10с):
// ~0.8 rps = ~720 запросов за 15 мин на одну открытую вкладку. Данные отдаются
// из памяти без БД, поэтому выделенный лимит 200 запросов/мин на IP.
export const timemachineLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 200,
  message: {
    error: 'Слишком много запросов TimeMachine. Попробуйте позже.',
    retryAfter: '1 minute',
  },
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false },
});

// ─── MCP — 120 запросов / 15 мин на токен (ТЗ-183 Задача 5) ────────────────
// Клиенты MCP дёргают tools/list + вызовы; общий apiLimiter для /mcp отключён
// (skip ниже), иначе двойной учёт. Ключ — mcpTokenId из res.locals
// (ставит authenticateMcpToken до этого лимитера).
export const mcpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,  // 15 минут
  max: 120,
  message: {
    error: 'MCP rate limit exceeded',
    retryAfter: '15 minutes',
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req, res) => (res as any).locals?.mcpTokenId || req.ip || 'unknown',
  validate: { trustProxy: false },
});

// ─── MCP auth — 20 неудач / 15 мин на IP (ИБ-6, анти-перебор токена) ───────
// Применяется вручную только на НЕУДАЧНУЮ аутентификацию (checkRateLimit в
// цепочке /mcp), иначе легитимные 401-штормы съели бы лимит у честных IP.
export const mcpAuthLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,  // 15 минут
  max: 20,
  message: {
    error: 'Too many auth attempts. Try later.',
    retryAfter: '15 minutes',
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.ip || 'unknown',
  validate: { trustProxy: false },
});

// ─── Webhook endpoints — высокий лимит ────────────────────────────────────
// YuKassa может слать много запросов
export const webhookLimiter = rateLimit({
  windowMs: 1 * 60 * 1000,  // 1 минута
  max: 180,                    // 180 запросов
  message: {
    error: 'Webhook rate limit exceeded',
  },
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false },
});

// ─── Broker key endpoints — protect against token brute-forcing ────────────
// 10 requests per minute per user (or IP if user is not available)
export const brokerKeyLimiter = rateLimit({
  windowMs: 60 * 1000,  // 1 minute
  max: 10,              // 10 attempts
  message: {
    error: 'Слишком много попыток. Попробуйте позже.',
    retryAfter: '1 minute',
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req as any).user?.userId || req.ip || 'unknown',
  validate: { trustProxy: false },
});

// ─── Promo validate endpoint ───────────────────────────────────────────────
// 10 проверок промокода в минуту на IP
export const promoValidateLimiter = rateLimit({
  windowMs: 60 * 1000,   // 1 минута
  max: 10,
  message: {
    error: 'Слишком много попыток. Попробуйте позже.',
    retryAfter: '1 minute',
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.ip || 'unknown',
  validate: { trustProxy: false },
});

// ─── Global Summary refresh — 1 refresh / 5 minutes per user ───────────────
export const globalSummaryRefreshLimiter = rateLimit({
  windowMs: 5 * 60 * 1000, // 5 минут
  max: 1,
  message: {
    error: 'Обновить обзор можно раз в 5 минут.',
    retryAfter: '5 minutes',
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req as any).user?.userId || req.ip || 'unknown',
  skip: (req) => req.query.refresh !== '1',
  validate: { trustProxy: false },
});

// ─── Radio TTS — прокси Minimax, per-user (ТЗ-42) ──────────────────────────
// Подкаст-режим: 5 сегментов × 8 новостей = 40 запросов за короткую сессию —
// лимит обязан пропускать основной сценарий «запуска эфира» без 429.
// 100 запросов / минуту на пользователя: полный эфир любого режима проходит
// с запасом, устойчивый абуз (тысячи сегментов/час) — упирается в 429.
// ТЗ-63: лимитер БОЛЬШЕ не монтируется как middleware — handler /api/radio/tts
// вызывает его через checkRateLimit() ТОЛЬКО при cache miss (cache hit бесплатен,
// иначе активный юзер с mp3-кешем упирался бы в 429).
// key по userId (req.user после authMiddleware — при ручном вызове из handler
// authMiddleware уже отработал).
// validate.trustProxy=false — корректно для прямого VDS (Caddy → backend без
// подмены X-Forwarded-For). При появлении CDN/Cloudflare перед Caddy —
// переключить на доверенный proxy-конфиг, иначе лимит станет считать по IP CDN.
export const radioTtsLimiter = rateLimit({
  windowMs: 60 * 1000,     // 1 минута
  max: 100,                  // 100 сегментов озвучки / минуту на пользователя
  message: {
    error: 'Слишком много запросов озвучки. Попробуйте через минуту.',
    retryAfter: '1 minute',
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req as any).user?.userId || req.ip || 'unknown',
  validate: { trustProxy: false },
});

// ─── Radio music — фоновые треки (TZ70) ────────────────────────────────────
// 100 req/мин на юзера (или IP для гостя). Раздача mp3 идёт через Range-запросы
// аудио-элемента; polling /music/list у админки — 1 запрос / 30 с. Лимит
// закрывает M-1 (slow-loris/DoS на статике), ключ — как у TTS (userId || IP).
export const radioMusicLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 100,
  message: {
    error: 'rate_limited',
    retryAfter: '1 minute',
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req as any).user?.userId || req.ip || 'unknown',
  validate: { trustProxy: false },
});

// ─── LMS uploads — загрузка файлов образования (ТЗ-100 v11, S6) ─────────────
// 20 файлов/час на пользователя (критерий 18(2): 21-я загрузка за час → 429).
// Используется upload-эндпоинтами ТЗ-101 (обложки, материалы) и ТЗ-102 (UGC).
export const lmsUploadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 час
  max: 20,
  message: {
    error: 'Слишком много загрузок. Лимит 20 файлов в час.',
    retryAfter: '1 hour',
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req as any).user?.userId || req.ip || 'unknown',
  validate: { trustProxy: false },
});

// ─── LMS: предложения материалов/новостей от учеников (ТЗ-102) ───────────────
// 5 предложений в сутки на юзера (материалы + новости суммарно; 6-е → 429,
// критерий приёмки ТЗ-102 §3 п.3). Ключ — userId (эндпоинт за authMiddleware),
// считаются все попытки включая отклонённые валидацией — защита от спам-перебора.
export const lmsSubmissionLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000, // 24 часа
  max: 5,
  message: {
    error: 'Лимит предложений: 5 в сутки. Попробуйте завтра.',
    retryAfter: '24 hours',
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req as any).user?.userId || req.ip || 'unknown',
  validate: { trustProxy: false },
});

// ─── LMS: скачивание открытых (is_free) материалов (ТЗ-100 v4) ──────────────
// Анонимная публичная поверхность → лимит по IP. 30 скачиваний/час —
// защита от хотлинка на 302-signedUrl (TTL 1ч), основной поток юзеров
// не упирается. Ключ — IP (эндпоинт доступен без авторизации).
export const lmsFreeDownloadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 час
  max: 30,
  message: {
    error: 'Слишком много скачиваний. Попробуйте через час.',
    retryAfter: '1 hour',
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.ip || 'unknown',
  validate: { trustProxy: false },
});

// ─── ТЗ-205: OG runtime-рендер карточек курсов (краулеры мессенджеров) ─────
// 60 запросов/мин на IP — endpoint дешёвый (один SELECT), но краулеров много
export const ogRenderLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  message: {
    error: 'Too many requests',
    retryAfter: '1 minute',
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.ip || 'unknown',
  validate: { trustProxy: false },
});

// ─── LMS: календарный мэтчинг (ТЗ-103 Задача 7) ─────────────────────────────
// Публичные безликие эндпоинты (calendar-today / for-event / courses/:slug/
// events) — ответ почти весь кэшируется (TTL 1 ч), лимит страхует от перебора
// параметров for-event. 60 запросов/час на IP — с запасом над реальным
// сценарием (витрина + страницы календаря/курса).
export const lmsCalendarMatchLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 час
  max: 60,
  message: {
    error: 'Слишком много запросов. Попробуйте через час.',
    retryAfter: '1 hour',
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.ip || 'unknown',
  validate: { trustProxy: false },
});

// ─── Материалы к новости — батч-lookup чипов (ТЗ-229) ──────────────────────
// 30/мин на IP: самый тяжёлый анонимный эндпоинт (2 матрицы + до 100×полный
// перебор ≈ 0.4 с CPU), легитимный сценарий — 1 запрос на загрузку страницы
// ленты. Поверх общего apiLimiter (300/15 мин) — ревью ТЗ-229.
export const newsMaterialsLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 минута
  max: 30,
  message: {
    error: 'Слишком много запросов. Попробуйте через минуту.',
    retryAfter: '1 minute',
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.ip || 'unknown',
  validate: { trustProxy: false },
});

// ─── Выделения/заметки в уроках (ТЗ-237) ────────────────────────────────────
// 30/мин на юзера (или IP): создание хайлайтов/шерингов — ручные действия,
// легитимный темп единицы в минуту; лимит закрывает спам-записи в БД.
export const hlLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  message: {
    error: 'Слишком много действий. Попробуйте через минуту.',
    retryAfter: '1 minute',
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req as any).user?.userId || req.ip || 'unknown',
  validate: { trustProxy: false },
});

// ─── Club invite — 10 ссылок/час на юзера (TZ-197-club, защита от фарма ссылок) ──
export const clubInviteLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 час
  max: 10,
  message: {
    error: 'Слишком много ссылок. Лимит 10 в час — попробуйте позже.',
    retryAfter: '1 hour',
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req as any).user?.userId || req.ip || 'unknown',
  validate: { trustProxy: false },
});

/**
 * ТЗ-63: ручная проверка лимитера. Возвращает Promise<boolean>:
 *  - true — лимитер разрешил (next() вызван), продолжаем.
 *  - false — лимитер уже отправил 429, обработчик должен выйти.
 *
 * Используется в handler'ах, где запросы нужно считать УСЛОВНО
 * (например, после cache check — cache hit пропускаем без лимита).
 *
 * Защита по res.headersSent (аудит замечание 1): корректность исходной версии
 * зависела от недокументированного тайминга express-rate-limit (next() раньше
 * setImmediate через promise-микротаски). Теперь false резолвится ТОЛЬКО если
 * лимитер реально отправил 429 (headersSent); иначе ждём ещё один тик.
 * Худший случай — лишний 429 вместо пропущенного cache miss: безопаснее
 * в сторону «запретить» для rate limiter.
 */
export function checkRateLimit(
  req: Request,
  res: Response,
  limiter: ReturnType<typeof rateLimit>,
): Promise<boolean> {
  return new Promise((resolve) => {
    let resolved = false;
    limiter(req, res, () => {
      if (resolved) return;
      resolved = true;
      resolve(true);
    });
    setImmediate(() => {
      if (resolved) return;
      if (res.headersSent) {
        resolved = true;
        resolve(false);
        return;
      }
      // Headers ещё не ушли — лимитер ещё работает, ждём ещё тик.
      // Если и через 2 тика headers не отправлены — лимитер вызвал next()
      // (но не успел до нашего первого setImmediate) — резолвим true.
      setImmediate(() => {
        if (resolved) return;
        resolved = true;
        resolve(res.headersSent ? false : true);
      });
    });
  });
}
