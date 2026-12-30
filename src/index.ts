/**
 * =============================================================================
 * PULSE Backend — Точка входа (Entry Point)
 * =============================================================================
 *
 * Этот файл запускает Express-сервер и инициализирует:
 * 1. Подключение к базе данных (SQLite или PostgreSQL)
 * 2. Создание таблиц (schema.sql) если их ещё нет
 * 3. Запуск cron-задач (RSS агрегация, еженедельные репорты)
 * 4. Запуск HTTP-сервера на порту 3001
 *
 * Последовательность инициализации ВАЖНА:
 *   DB → Schema → Server → Cron
 */

import 'dotenv/config';

import express from 'express';
import cors from 'cors';
import crypto from 'crypto';
import axios from 'axios';
import { query, pool, getPoolMetrics, oquery } from './config/db';  // ← query + pool (transactions) + poolMetrics (ТЗ-289) + oquery (ТЗ-294: контур «Мнения», БД pulse_opinions)
import { webPoolMiddleware, runInBg, runInWeb } from './config/db-pool-context';  // ТЗ-289: ALS-маршрутизация web/bg пулов; runInWeb — принудительный web-пул (снимок pg_stat_activity для алерта watchdog)
import { setCachedPopularTags, popularTagsCached } from './utils/tagCache';
import { computePopularTags } from './services/popularTags';
import { adminCached, adminCacheInvalidate } from './utils/adminCache';
import { slugify } from './utils/slugify';
import { debugGuard } from './middleware/debugGuard';
import authRoutes from './routes/auth';
import newsRoutes from './routes/news';
import hubRoutes from './routes/hub';
import factCheckRoutes from './routes/factCheck';
import factCheckRequestsRoutes from './routes/factCheckRequests';
import { startFactCheckCron } from './services/factCheck';
import { startFactCheckRequestCron } from './services/factCheckRequests';
import { markProcessorShutdown } from './services/newsProcessor';
import { afterBootQuiet, startQuietWindowMarkers, markBootEvent, scheduleBootReport, rotateCpuProfiles, scheduleCronOnDispatcher, startPoolWatchdog } from './services/bootSchedule';  // ТЗ-290: boot-окно (тихое окно первых тиков, boot-grace, BootReport); ТЗ-290.5: расписания — на диспетчере (длинные таймеры окружения мертвы)
import { startSeriesCollector } from './services/systemMetrics'; // ТЗ-292: ring buffer для админ-табы «Система»
import paymentRoutes from './routes/payment';
import plansRoutes from './routes/plans';
import promoRoutes from './routes/promo';
import featuresRoutes from './routes/features';
import radioRoutes from './routes/radio';
import userRoutes from './routes/user';
import mcpTokensRoutes from './routes/mcpTokens'; // ТЗ-183: MCP-токены личного кабинета
import adminMcpRoutes from './routes/adminMcp'; // ТЗ-185: админ-таба «МСП» (реестр токенов, отзыв)
import adminFactCheckingRoutes from './routes/adminFactChecking'; // ТЗ-207: админ-таба «Фактчекинг» (учёт токенов)
import adminTgChannelsRoutes from './routes/adminTgChannels'; // ТЗ-184: админка TG-каналов (инжест через RSS, эпик ТЗ-182 этап 1)
import adminOpinionChannelsRoutes from './routes/adminOpinionChannels'; // ТЗ-294: админка каналов «Мнения» (отдельная БД pulse_opinions, эпик ТЗ-182 этап 2)
import globalSummaryRoutes from './routes/globalSummary';
import { startGlobalSummaryCron } from './services/globalSummary';
import translateRoutes from './routes/translate';
import webhookRoutes from './routes/webhook';
import adminRoutes, { adminMiddleware } from './routes/admin';
import adminMetricsRoutes from './routes/adminMetrics';
import adminRadioCacheRoutes from './routes/adminRadioCache'; // ТЗ-65
import adminLegacyRoutes from './routes/adminLegacy';
import marketRoutes from './routes/market';
import marketPublicRoutes from './routes/marketPublic';
import hedgeFundReportsRoutes from './routes/hedgeFundReports';
import marketDialogRoutes from './routes/marketDialog';
import { logRadioPodcastConfig } from './services/radioPodcast';
import publicStatsRoutes from './routes/publicStats';
import newsHeatmapRoutes from './routes/newsHeatmap';
import tagMarketRoutes from './routes/tagMarket';
import sentimentRoutes from './routes/sentiment';
import calendarRoutes from './routes/calendar';
import reportsRoutes from './routes/reports'; // ТЗ-191: еженедельный отчёт (архив/live/графики/ahead)
import advisorRoutes from './advisor/routes'; // ТЗ-182 Задача 2: клиентские портфели (модуль-песочница)
import clubRoutes from './routes/club'; // TZ-197-club: закрытый TG-канал «Клуб» (ЛК: статус/invite/leave)
import { startAdvisorSummariesCron, runAdvisorPrecompute } from './advisor/summaries'; // ТЗ-182 Задача 6: precompute саммари клиентов
import { startAdvisorTaskRemindersCron, runAdvisorTaskReminders } from './advisor/tasks'; // ТЗ-183 v6 Задача 6: напоминания по задачам
import { startAdvisorWeeklyCron, runAdvisorWeekly } from './advisor/weekly'; // ТЗ-183 Задача 9: еженедельный отчёт по клиентам
import { runCalendarV2Migrations } from './services/calendar';
import { runRadioMigrations } from './services/radioSettings';
import { ensureMusicDir } from './services/radioMusic'; // TZ70: папка фоновой музыки
import { ensureSfxDir } from './services/radioSfx'; // TZ71: папка SFX
import appRoutes from './routes/app';
import adminEducationRoutes from './routes/adminEducation'; // ТЗ-101: админка LMS «Образование»
import adminLlmRoutes from './routes/adminLlm'; // ТЗ-217: админка LLM-провайдеров
import adminTimemachineRoutes from './routes/adminTimemachine'; // ТЗ-278: админка TimeMachine (WSS фабрики данных)
import marketMapRoutes from './routes/marketMap'; // ТЗ-284: страница «Где активность» (публичная, monsters — гейт l2monsters)
import { startTimeMachine, stopTimeMachine, getTimeMachineStatus } from './services/timemachine/client'; // ТЗ-278
import { startCalendarSync, stopCalendarSync } from './services/timemachine/calendarFetcher'; // ТЗ-279
import educationRoutes from './routes/education';           // ТЗ-100 Задача 2: публичный API LMS
import { authMiddleware, AuthRequest } from './middleware/auth';
import { optionalAuth } from './middleware/optionalAuth'; // ТЗ-293: Bearer → req.user на /ai-fund без 401-гостя
import { bootstrapStorage } from './services/storage/driver'; // ТЗ-100 v15: LMS storage bootstrap
import { startVirusScanSweeper } from './services/education/virusScan'; // ТЗ-102 v2: sweeper перескана pending_scan
import { initEducationSeoBootHeal } from './services/education/seoRebuild'; // ТЗ-164: heal пропавших SEO-файлов после ручной заливки dist
import { mediaGuard } from './services/storage/media';       // ТЗ-100 v15: отдача файлов /media
import { aiFundSpaRouter, taApiRouter, aiFundAccessRouter } from './routes/aiFund'; // ТЗ-293: «ИИ хедж-фонд» (TradingAgents) — SPA + прокси движка
import { requireAiFundGate } from './middleware/requireAiFundGate'; // ТЗ-293: gate ai_fund ИЛИ клуб
import { apiLimiter, authLimiter, webhookLimiter, forgotPasswordLimiter, passwordResetFlowLimiter, promoValidateLimiter, adminLimiter, timemachineLimiter, checkRateLimit, ogRenderLimiter, taLimiter } from './middleware/rateLimit';
import { startCron, startHeatmapFreezeCron, startClusteringCron, startTopicsNamingCron, startTagWeeklySummaryCron, startTagFactoryCron, startEducationMatchCron, startAnalyzeNewsCron, startKnowledgeGraphCron, startMcpCron, startViralityCron, startSourceStatsCron, startMcpSecurityCron, startClubAuditCron, startLessonReviewCron, startLessonTodoRemindersCron, startProactiveCron } from './services/cron';   // startCron (RSS) отключен (TZ_REMOVE_DUPLICATE_RSS_CRON); heatmap freeze — TZ-49; clustering — ТЗ-92 (флаг CLUSTERING_ENABLED); topics naming — ТЗ-115 (флаг TOPICS_ENABLED); tag weekly summary — TZ-283 (флаг TAG_WEEKLY_SUMMARY_ENABLED); tag factory — TZ-286 (флаг TAG_FACTORY_ENABLED); education match catch-up — ТЗ-103 (флаг EDUCATION_MATCH_ENABLED); analyze news — ТЗ-150 задача 7 (без флага); knowledge graph — ТЗ-107 v3 (флаг EDUCATION_GRAPH_ENABLED); MCP-обслуживание — ТЗ-183 Задача 5; virality analytics — ТЗ-185; source stats daily — ТЗ-186; MCP security daily — ТЗ-190; club access audit — TZ-197-club; lesson todo reminders — ТЗ-251
import { mountMcp } from './mcp/index'; // ТЗ-183 Задача 1: транспорт /mcp (streamable HTTP, токены)
import { startTagFactoryBackfillFlush } from './services/tagFactory'; // TZ-288: батч-дренаж ретроскана фабрики (паттерн start*Cron, isShuttingDown инъекцией)
import { startTgIngestCron } from './services/tgRssFetcher'; // ТЗ-184: инжест TG-каналов через RSS каждые 5 мин (эпик ТЗ-182, этап 1)
import { startTgClassifyCron } from './services/tgPostProcessor'; // ТЗ-185: LLM-классификация TG-постов каждые 5 мин (эпик ТЗ-182, этап 2)
import { startOpinionClassifyCron } from './services/opinionPostProcessor'; // ТЗ-185→«Мнения»: LLM-классификация постов контура «Мнения» каждые 5 мин (эпик ТЗ-182, этап 3)
import { startFinamMonitorCron } from './services/market/finamMonitor'; // ТЗ-296: фоновый мониторинг ключа Finam */5 мин, первый тик +10 мин
import { startHubDailySummaryCron } from './services/hubDailySummary'; // ТЗ-188: саммари дня ленты экспертов 21:00 МСК (boot-сдвиг не нужен — первый тик ближайшие 21:00)
import { startOpinionIngestCron } from './services/opinionRssFetcher'; // ТЗ-294: инжест каналов «Мнения» каждые 5 мин, БД pulse_opinions (эпик ТЗ-182, этап 2)
import { startMcpCounterFlush } from './mcp/counters'; // ТЗ-185 Задача 1: requests_count, flush раз в минуту
import { startMcpSecurityFlush } from './mcp/securityStats'; // ТЗ-190: счётчики безопасности /mcp, flush раз в минуту
import { sendWeeklyReportForUser } from './services/reports'; // ← Еженедельные репорты (manual + API)
import { startDigestCron, sendAllDigests, setDigestEnabled } from './services/digest'; // ← дайджест (каждый час) — через notification matrix
import { startRadioCacheMaintenance } from './services/radioMp3CacheMaintenance'; // ТЗ-65: snapshot истории 60с + алерты 5м
import { startPortfolioSyncWorker } from './services/portfolioSync/worker';
import { encryptionKeyConfigured } from './services/crypto';
import notificationsRouter from './routes/notifications';
import brokerKeysRouter from './routes/brokerKeys';
import portfolioRouter from './routes/portfolio';
import { resetDailyWindows, refreshImoexCache } from './services/sentimentIndex';
import { notifyAdminsSystemAlert } from './services/adminAlerts';
import { sendSentimentVotePush } from './services/push';
import { processScheduledDowngrades, processAutoRenewals, processTrialExpirations, getPlanById, sendExpiryNotifications, expireStalePendingPayments, requireFeature } from './services/subscription';
import { isUserEventType } from './types/events';
import { logPageViewPlans, logPageViewPortfolio, logPortfolioAddClicked, logCascadesViewed, logWeeklyReportViewed, logPageViewFeed } from './services/activityLog';
import { getAdminTgSettings, saveAdminTgSettings, sendTestAlert, ALERT_EVENT_TYPES } from './services/adminAlerts';
import { logNewsDataCheck } from './services/newsDataCheck';
import { setupYookassaWebhook } from './routes/payment'; // ← Auto-setup YuKassa webhook
import { addSubscriber, getSubscriberCount, addSentimentSubscriber, closeAllSSE } from './services/sse'; // ← Real-time news stream
import { getUserSubscriptionActive } from './utils/users';

const app = express();
const PORT = process.env.PORT || 3001;
// USE_SQLITE=true → SQLite (локально), иначе → PostgreSQL (на Render)
const USE_SQLITE = process.env.USE_SQLITE === 'true';

// Required secrets — fail-fast on startup so we never run with public fallbacks.
const CRON_SECRET_KEY: string = process.env.CRON_SECRET_KEY!;
if (!CRON_SECRET_KEY) {
  throw new Error('CRON_SECRET_KEY environment variable is required');
}

// ═══════════════════════════════════════════════════════════════════════════
// PostgreSQL vs SQLite datetime helpers for migrations
// ═══════════════════════════════════════════════════════════════════════════
const _SQL_NOW = USE_SQLITE ? "(datetime('now'))" : 'NOW()';

// ═══════════════════════════════════════════════════════════════════════════
// SQLite-safe ALTER TABLE ADD COLUMN IF NOT EXISTS helper
// PostgreSQL supports `IF NOT EXISTS` in ALTER TABLE; SQLite does not.
// This helper parses the migration and checks PRAGMA table_info before adding.
// ═══════════════════════════════════════════════════════════════════════════
async function runMigration(sql: string, name: string) {
  if (USE_SQLITE && /^ALTER TABLE\s+/i.test(sql)) {
    const tableMatch = sql.match(/^ALTER TABLE\s+(\w+)\s+/i);
    if (!tableMatch) return;
    const table = tableMatch[1];
    const parts = sql.split(/ADD COLUMN\s+IF NOT EXISTS/i).slice(1);
    if (parts.length > 0) {
      const info = await query(`PRAGMA table_info(${table})`);
      const existing = new Set(info.rows.map((r: any) => r.name));
      for (const part of parts) {
        const trimmed = part.trim().replace(/,\s*$/, '');
        const colMatch = trimmed.match(/^(\w+)\s+(.+)$/i);
        if (!colMatch) continue;
        const col = colMatch[1];
        const def = colMatch[2];
        if (existing.has(col)) continue;
        await query(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
        existing.add(col);
      }
      console.log(`[DB] Migration: ${name} ensured`);
      return;
    }
  }
  await query(sql);
  console.log(`[DB] Migration: ${name} added`);
}

// ═══════════════════════════════════════════════════════════════════════════
// Middleware — обработка входящих запросов
// ═══════════════════════════════════════════════════════════════════════════
// Доверяем ровно один прокси-хоп (Caddy на VDS / Render-прокси на Render).
// НЕ `true`: `true` доверяет всей цепочке X-Forwarded-For, и req.ip для каждого
// запроса становится IP последнего прокси (Caddy-контейнер) → ВСЕ rate-limit
// бакеты (apiLimiter и др.) складываются в один общий на весь сайт.
// С `1` req.ip = правый элемент XFF = реальный IP клиента, который дописывает Caddy.
app.set('trust proxy', 1);
app.use(cors());
// TZ_FACTCHECK_PAGE §15 п.1: 15 МБ глобально (base64 файлов ≈ +33% к размеру);
// Premium-гейт на POST /api/fact-check смягчает риск.
// type-callback: /mcp исключён из глобального парсера (у MCP-контура свой
// парсер 1 МБ — ТЗ-189). У body-parser НЕТ опции `skip` — возврат false из
// type отключает парсинг; двойной парсинг не сработал бы (req._body уже стоит).
app.use(express.json({
  limit: '15mb',
  type: (req) => {
    const p = (req.url || '').split('?')[0];
    if (p === '/mcp' || p.startsWith('/mcp/')) return false;
    // ТЗ-293: /ta-api проксируется raw-потоком на движок (pipe) — парсить
    // JSON-здесь нельзя: body-parser съел бы поток до прокси.
    if (p === '/ta-api' || p.startsWith('/ta-api/')) return false;
    const ct = req.headers['content-type'] || '';
    return typeof ct === 'string' && ct.includes('json');
  },
}));

// Health endpoints — before rate limiter, so monitoring can always reach them
// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-289: webPoolMiddleware ставит ALS-контекст {pool:'web'} на всё дерево
// обработки (роуты, SSE, лимитеры) — HTTP-трафик идёт через выделенный
// web-пул и не конкурирует за соединения с фоновым стадом (bg-пул).
app.use(webPoolMiddleware);

app.get('/health', async (req, res) => {
  // Check cron health
  let cronStatus = 'unknown';
  try {
    const lastRun = await query(`SELECT started_at FROM cron_log ORDER BY started_at DESC LIMIT 1`);
    if (lastRun.rows.length > 0) {
      const minutesAgo = (Date.now() - new Date(lastRun.rows[0].started_at).getTime()) / 60000;
      cronStatus = minutesAgo < 30 ? 'healthy' : minutesAgo < 60 ? 'stale' : 'down';
    } else {
      cronStatus = 'no_runs';
    }
  } catch {
    cronStatus = 'error';
  }

  const keyHex = process.env.ENCRYPTION_KEY || '';
  const keyValid = !!keyHex && keyHex.length === 64 && /^[0-9a-fA-F]+$/.test(keyHex);

  // Сигнатура данных (инцидент 2026-10-01: контейнер из «не того» compose
  // молча подключался к другому кластеру PG — news/users падали до уровня
  // старого снапшота). Резкое расхождение counts с эталоном = тревога.
  let dbSignature: { news: number; users: number; courses: number } | 'error' = 'error';
  try {
    const sig = await query(
      `SELECT (SELECT count(*) FROM news) AS news,
              (SELECT count(*) FROM users) AS users,
              (SELECT count(*) FROM courses) AS courses`,
    );
    dbSignature = {
      news: Number(sig.rows[0]?.news ?? 0),
      users: Number(sig.rows[0]?.users ?? 0),
      courses: Number(sig.rows[0]?.courses ?? 0),
    };
  } catch {
    /* сигнатура недоступна — оставляем 'error' */
  }

  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    version: '8.4.0',
    cron: cronStatus,
    sse_subscribers: getSubscriberCount(),
    encryption_key: {
      present: !!process.env.ENCRYPTION_KEY,
      length: keyHex.length,
      valid: keyValid,
    },
    db: dbSignature,
    timemachine: getTimeMachineStatus().status,
  });
});

app.get('/api/health', (req, res) => {
  res.json({ ok: true, uptime: process.uptime(), ip: req.ip });
});

// Slow request log — excludes health endpoints (monitoring noise)
app.use((req, res, next) => {
  const t0 = Date.now();
  res.on('finish', () => {
    const ms = Date.now() - t0;
    if (ms > 3000 && !req.path.endsWith('/health')) {
      console.warn('[SLOW]', req.method, req.path, res.statusCode, ms);
    }
  });
  next();
});

// ТЗ-100 v15 §1а: отдача файлов LMS-хранилища. Монтируется ДО apiLimiter —
// статика обложек/материалов не должна съедать общий лимит API.
// Подпись (signed URL) проверяется внутри mediaGuard.
app.use('/media', mediaGuard);

// ТЗ-293: «ИИ хедж-фонд» (TradingAgents) — SPA-панель и прокси движка
// (127.0.0.1:7102, localhost-only). Монтируется ДО apiLimiter: у /ta-api
// свой лимитер (taLimiter) — поллинг статуса прогона каждые 2,5 с иначе
// съел бы общий лимит (ТЗ-293 §5 п.4).
// Аутентификация СТРОГО до gate (блокер e2e: без неё req.user undefined и
// любой Bearer получал гостевой 401): /ta-api — authMiddleware (гостю 401
// JSON, по ТЗ §7 п.4), /ai-fund — optionalAuth:Bearer заполняет req.user,
// гость проходит в html-ветку gate и получает апселл-HTML, а не голый 401.
// Body не трогаем: /ta-api исключён из express.json (raw-стрим для прокси),
// оба middleware работают только с заголовком.
app.use('/ai-fund', optionalAuth, requireAiFundGate({ html: true }), aiFundSpaRouter);
app.use('/ta-api', authMiddleware, taLimiter, taApiRouter);

// ТЗ-293 Задача 2: статус доступа для бейджа в меню фронта (authMiddleware внутри).
app.use('/api/ai-fund', aiFundAccessRouter);

// ТЗ-186: единый guard на префикс /debug — подключён раньше всех /debug*
// маршрутов (до первого app.get('/debug...')). Публичны только /debug/mcp и
// /debug/version (allowlist в middleware), остальное — с заголовком
// x-debug-secret (DEBUG_SECRET_KEY || CRON_SECRET_KEY), отказ — 404.
app.use(debugGuard);

app.use(apiLimiter);  // ← Rate limiting для всех API запросов (Task 4)

// ═══════════════════════════════════════════════════════════════════════════
// Корневая страница — статус API (показывает что сервер жив)
// ═══════════════════════════════════════════════════════════════════════════
app.get('/', (req, res) => {
  res.send(`<!DOCTYPE html>...PULSE API status page...</html>`);
});

// Debug version — точный git commit hash на сервере
app.get('/debug/version', async (req, res) => {
  try {
    const fs = await import('fs');
    const path = await import('path');
    const gitPath = path.join(__dirname, '..', '.git', 'refs', 'heads', 'main');
    let commit = 'unknown';
    if (fs.existsSync(gitPath)) {
      commit = fs.readFileSync(gitPath, 'utf-8').trim().substring(0, 7);
    }
    res.json({ commit, full: commit === 'unknown' ? null : fs.readFileSync(gitPath, 'utf-8').trim(), ip: req.ip });
  } catch {
    res.json({ commit: 'unknown', full: null });
  }
});

// ТЗ-289: метрики пулов БД (web/bg) + распределение pg_stat_activity по
// application_name. Защита — общий debugGuard выше (ТЗ-186): без валидного
// x-debug-secret (DEBUG_SECRET_KEY || CRON_SECRET_KEY) → 404.
// Сам замер pg_stat_activity выполняем через runInBg — запрос уходит в bg-пул
// и не искажает замер web-пула (критерий 4 ТЗ-289).
app.get('/debug/pools', async (_req, res) => {
  try {
    const pgActivity = await runInBg(async () => {
      const r = await query(
        `SELECT application_name, COUNT(*)::int AS count
         FROM pg_stat_activity
         GROUP BY application_name
         ORDER BY count DESC`
      );
      return r.rows;
    });
    res.json({ pools: getPoolMetrics(), pg_stat_activity: pgActivity });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// Debug admins — list users with is_admin = true
// ═══════════════════════════════════════════════════════════════════════════
app.get('/debug-admins', async (req, res) => {
  const secret = req.headers['x-trigger-secret'];
  if (secret !== CRON_SECRET_KEY) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  try {
    const result = await query(
      `SELECT id, email, username, is_admin, created_at 
       FROM users 
       WHERE is_admin = true 
       ORDER BY created_at DESC`
    );
    res.json({
      admin_count: result.rows.length,
      admins: result.rows,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// Debug tag detail — show full tag data (admin only)
// ═══════════════════════════════════════════════════════════════════════════
app.get('/debug-tag/:tagId', adminMiddleware, async (req, res) => {
  try {
    const tagId = req.params.tagId.toLowerCase();

    // Get tag from user_defined_tags
    const tagResult = await query(
      `SELECT * FROM user_defined_tags WHERE tag_id = $1`,
      [tagId]
    );

    if (tagResult.rows.length === 0) {
      return res.status(404).json({ error: 'Tag not found' });
    }

    const tag = tagResult.rows[0];
    // enriched_data may be string from pg driver — parse to object
    let enrichedData = tag.enriched_data;
    if (typeof enrichedData === 'string') {
      try { enrichedData = JSON.parse(enrichedData); } catch { enrichedData = {}; }
    }
    if (!enrichedData || typeof enrichedData !== 'object') {
      enrichedData = {};
    }
    const ed = enrichedData;

    // Enriched fields
    const exchange = ed.exchange || null;
    const trend    = ed.trend    || null;
    const sector   = ed.sector   || null;

    // Get article counts
    let linksCount = 0;
    try {
      const linksResult = await query(
        `SELECT COUNT(*) as count FROM news_tag_links WHERE tag_id = $1`,
        [tagId]
      );
      linksCount = parseInt(linksResult.rows[0].count);
    } catch { /* table may not exist */ }

    // ТЗ-7.5: @> ARRAY[$1] — детерминированный GIN-план (idx_news_matched_tags_gin).
    const matchedResult = await query(
      `SELECT COUNT(*) as count FROM news WHERE matched_tags @> ARRAY[$1::text]`,
      [tagId]
    );

    const llmResult = await query(
      `SELECT COUNT(*) as count FROM news WHERE tag_impact @> jsonb_build_array(jsonb_build_object('tag', $1::text))`,
      [tagId]
    );

    let subsCount = 0;
    try {
      const subscribersResult = await query(
        `SELECT COUNT(DISTINCT user_id) as count FROM portfolios WHERE tag_id = $1`,
        [tagId]
      );
      subsCount = parseInt(subscribersResult.rows[0].count);
    } catch { /* ignore */ }

    // Return same flat format as PUT /admin/tags/:tagId (tag: { ... })
    res.json({
      tag: {
        tag_id: tag.tag_id,
        tag_name: tag.tag_name,
        tag_type: tag.tag_type,
        keywords: tag.keywords || [],
        created_at: tag.created_at,
        related_tags: ed.related_tags || ed.related_entities || [],
        ticker: ed.ticker || null,
        website: ed.website || null,
        description: ed.description_ru || null,
        description_ru: ed.description_ru || null,
        key_products: ed.key_products || [],
        synonyms_ru: ed.synonyms_ru || [],
        synonyms_en: ed.synonyms_en || [],
        exchange,
        trend,
        sector,
      },
      daily_stats: [],
      recent_articles: [],
      subscribers: [],
      subscriber_count: subsCount,
      stats: {
        news_tag_links: linksCount,
        matched_in_articles: parseInt(matchedResult.rows[0].count),
        llm_impact_articles: parseInt(llmResult.rows[0].count),
        subscriber_count: subsCount,
      },
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// Debug tag search — find tag by name
// ═══════════════════════════════════════════════════════════════════════════
app.get('/debug-tag', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== CRON_SECRET_KEY) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  const tagName = req.query.name as string;
  if (!tagName) {
    return res.status(400).json({ error: 'Missing ?name= parameter' });
  }

  try {
    const result = await query(
      `SELECT id, tag_id, name, keywords, synonyms_ru, is_user_defined, created_by, created_at
       FROM tags
       WHERE tag_id ILIKE $1 OR name ILIKE $1
       LIMIT 10`,
      [`%${tagName}%`]
    );
    res.json({
      search: tagName,
      found: result.rows.length,
      tags: result.rows,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// TZ_DELETE_ACCOUNT — Verify deletion: check all tables for orphaned records
// GET /debug/verify-delete/:userId?secret=KEY
// ═══════════════════════════════════════════════════════════════════════════
app.get('/debug/verify-delete/:userId', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== CRON_SECRET_KEY) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  const userId = req.params.userId;

  try {
    const checks: any[] = [];

    // 1. users — must be 0 (deleted)
    const u = await query(`SELECT COUNT(*) as c FROM users WHERE id = $1`, [userId]);
    checks.push({ table: 'users', count: parseInt(u.rows[0].c), expected: 0, ok: parseInt(u.rows[0].c) === 0 });

    // 2. payments — must be 0 (cascade deleted)
    const p = await query(`SELECT COUNT(*) as c FROM payments WHERE user_id = $1`, [userId]);
    checks.push({ table: 'payments', count: parseInt(p.rows[0].c), expected: 0, ok: parseInt(p.rows[0].c) === 0 });

    // 3. portfolios — must be 0 (cascade deleted)
    const po = await query(`SELECT COUNT(*) as c FROM portfolios WHERE user_id = $1`, [userId]);
    checks.push({ table: 'portfolios', count: parseInt(po.rows[0].c), expected: 0, ok: parseInt(po.rows[0].c) === 0 });

    // 4. user_sessions — must be 0 (cascade deleted)
    const s = await query(`SELECT COUNT(*) as c FROM user_sessions WHERE user_id = $1`, [userId]);
    checks.push({ table: 'user_sessions', count: parseInt(s.rows[0].c), expected: 0, ok: parseInt(s.rows[0].c) === 0 });

    // 5. user_channels — must be 0 (cascade deleted)
    const c = await query(`SELECT COUNT(*) as c FROM user_channels WHERE user_id = $1`, [userId]);
    checks.push({ table: 'user_channels', count: parseInt(c.rows[0].c), expected: 0, ok: parseInt(c.rows[0].c) === 0 });

    // 6. notification_settings — must be 0 (cascade deleted)
    const n = await query(`SELECT COUNT(*) as c FROM notification_settings WHERE user_id = $1`, [userId]);
    checks.push({ table: 'notification_settings', count: parseInt(n.rows[0].c), expected: 0, ok: parseInt(n.rows[0].c) === 0 });

    // 7. user_news_reads — must be 0 (cascade deleted)
    const r = await query(`SELECT COUNT(*) as c FROM user_news_reads WHERE user_id = $1`, [userId]);
    checks.push({ table: 'user_news_reads', count: parseInt(r.rows[0].c), expected: 0, ok: parseInt(r.rows[0].c) === 0 });

    // 8. user_defined_tags — created_by must be NULL (SET NULL), not deleted
    const t = await query(`SELECT COUNT(*) as c FROM user_defined_tags WHERE created_by = $1`, [userId]);
    checks.push({ table: 'user_defined_tags (old owner)', count: parseInt(t.rows[0].c), expected: 0, ok: parseInt(t.rows[0].c) === 0 });

    // 9. Tags that survived with created_by = NULL
    const t2 = await query(`SELECT tag_id, tag_name FROM user_defined_tags WHERE created_by IS NULL`);
    checks.push({ table: 'user_defined_tags (orphaned)', count: t2.rows.length, tags: t2.rows.map((r: any) => r.tag_id) });

    const allOk = checks.filter((c: any) => c.ok !== undefined).every((c: any) => c.ok);

    res.json({
      user_id: userId,
      all_ok: allOk,
      checks,
      verdict: allOk ? 'DELETION VERIFIED: No orphaned records found' : 'ORPHANED RECORDS DETECTED',
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// Test model availability — checks if a specific model is accessible
// ═══════════════════════════════════════════════════════════════════════════
app.get('/test-model', async (req, res) => {
  const { chatAs } = await import('./services/llm/client');
  const { resolveActiveAdapter, getAdapter } = await import('./services/llm/registry');

  // ТЗ-217: ?provider=<id> — тест конкретного адаптера; без параметра — активный
  const providerId = req.query.provider as string | undefined;
  const adapter = providerId ? getAdapter(providerId) : await resolveActiveAdapter();
  if (!adapter) {
    return res.status(400).json({ available: false, error: `Unknown provider: '${providerId}'` });
  }
  if (!adapter.isConfigured()) {
    return res.status(500).json({ available: false, provider: adapter.id, error: `${adapter.id} API key not set` });
  }

  try {
    const result = await chatAs(adapter.id, {
      task: 'TestModel',
      messages: [{ role: 'user', content: 'Say "OK"' }],
      maxTokens: 10,
      timeoutMs: 10000,
    });
    res.json({
      available: true,
      provider: result.provider,
      model: result.model,
      response: result.content || 'no content',
      usage: result.usage,
    });
  } catch (err: any) {
    res.json({
      available: false,
      provider: adapter.id,
      model: adapter.defaultModel(),
      error: err?.status === 401 ? 'Unauthorized — model not available on current plan' :
             err?.status === 404 ? 'Model not found' :
             err?.status ? `HTTP ${err.status}: ${err?.error?.message || err.message}` :
             err.message,
      status_code: err?.status || null,
    });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// Cleanup failed articles — removes all articles with llm_error
// Use when deferred processor queue is too large or after LLM downtime
// Auth: x-trigger-secret (cron) OR admin JWT (dashboard)
// ═══════════════════════════════════════════════════════════════════════════
// Auth for cleanup-failed-articles: cron secret OR live admin check via DB.
function cleanupAuth(req: AuthRequest, res: any, next: any) {
  const secret = req.headers['x-trigger-secret'];
  if (secret === CRON_SECRET_KEY) {
    return next();
  }
  adminMiddleware(req, res, next);
}

// ТЗ-118: dual mount. Корневой путь удалить в Задаче 3.
app.post(['/cleanup-failed-articles', '/api/admin/cleanup-failed-articles'], cleanupAuth, async (req, res) => {
  try {
    const before = await query(`SELECT COUNT(*) as count FROM news WHERE llm_error IS NOT NULL`);
    const count = parseInt(before.rows[0]?.count || '0');

    if (count === 0) {
      return res.json({ deleted: 0, message: 'No failed articles found' });
    }

    await query(`DELETE FROM news WHERE llm_error IS NOT NULL`);
    res.json({
      deleted: count,
      message: `Removed ${count} articles with llm_error. Deferred processor queue cleared.`,
    });
    console.log(`[Cleanup] Removed ${count} failed articles`);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// ADMIN: Count news by filters
// Body: { matched_tags?: string[], source_id?: string, lang_original?: string,
//         date_from?: string, date_to?: string, title_contains?: string }
// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-118: dual mount. Legacy-пути удалить в Задаче 3 (по решению гейта логов).
app.post(['/admin/news-count', '/api/admin/news-count'], async (req, res) => {
  const secret = req.headers['x-trigger-secret'];
  if (secret !== CRON_SECRET_KEY) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  try {
    const { matched_tags, source_id, lang_original, date_from, date_to, title_contains } = req.body;

    const conditions: string[] = ['1=1'];
    const params: any[] = [];
    let p = 1;

    if (matched_tags && matched_tags.length > 0) {
      conditions.push(`matched_tags && $${p++}::text[]`);
      params.push(matched_tags);
    }
    if (source_id) {
      conditions.push(`source_id = $${p++}`);
      params.push(source_id);
    }
    if (lang_original) {
      conditions.push(`lang_original = $${p++}`);
      params.push(lang_original);
    }
    if (date_from) {
      conditions.push(`published_at >= $${p++}`);
      params.push(date_from);
    }
    if (date_to) {
      conditions.push(`published_at <= $${p++}`);
      params.push(date_to);
    }
    if (title_contains) {
      conditions.push(`(title_original ILIKE $${p++} OR title_ru ILIKE $${p++})`);
      params.push(`%${title_contains}%`, `%${title_contains}%`);
    }

    const sql = `SELECT COUNT(*) as count FROM news WHERE ${conditions.join(' AND ')}`;
    const result = await query(sql, params);
    const count = parseInt(result.rows[0]?.count || '0');

    res.json({ count, filters: { matched_tags, source_id, lang_original, date_from, date_to, title_contains } });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// ADMIN: Delete news by filters
// Body: { matched_tags?: string[], source_id?: string, lang_original?: string,
//         date_from?: string, date_to?: string, title_contains?: string,
//         dry_run?: boolean }
// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-118: dual mount. Legacy-пути удалить в Задаче 3 (по решению гейта логов).
app.post(['/admin/news-delete', '/api/admin/news-delete'], async (req, res) => {
  const secret = req.headers['x-trigger-secret'];
  if (secret !== CRON_SECRET_KEY) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  try {
    const { matched_tags, source_id, lang_original, date_from, date_to, title_contains, dry_run } = req.body;

    const conditions: string[] = ['1=1'];
    const params: any[] = [];
    let p = 1;

    if (matched_tags && matched_tags.length > 0) {
      conditions.push(`matched_tags && $${p++}::text[]`);
      params.push(matched_tags);
    }
    if (source_id) {
      conditions.push(`source_id = $${p++}`);
      params.push(source_id);
    }
    if (lang_original) {
      conditions.push(`lang_original = $${p++}`);
      params.push(lang_original);
    }
    if (date_from) {
      conditions.push(`published_at >= $${p++}`);
      params.push(date_from);
    }
    if (date_to) {
      conditions.push(`published_at <= $${p++}`);
      params.push(date_to);
    }
    if (title_contains) {
      conditions.push(`(title_original ILIKE $${p++} OR title_ru ILIKE $${p++})`);
      params.push(`%${title_contains}%`, `%${title_contains}%`);
    }

    const countSql = `SELECT COUNT(*) as count FROM news WHERE ${conditions.join(' AND ')}`;
    const countResult = await query(countSql, params);
    const count = parseInt(countResult.rows[0]?.count || '0');

    if (dry_run) {
      return res.json({ dry_run: true, would_delete: count, filters: { matched_tags, source_id, lang_original, date_from, date_to, title_contains } });
    }

    if (count === 0) {
      return res.json({ deleted: 0, message: 'No matching articles found' });
    }

    const deleteSql = `DELETE FROM news WHERE ${conditions.join(' AND ')}`;
    await query(deleteSql, params);

    res.json({ deleted: count, filters: { matched_tags, source_id, lang_original, date_from, date_to, title_contains } });
    console.log(`[Admin] Deleted ${count} news articles`);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// ADMIN: List news with matched_tags (GET — для браузера)
// Query: ?source_id=finnhub&limit=50&secret=KEY
// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-118: dual mount. Legacy-пути удалить в Задаче 3 (по решению гейта логов).
app.get(['/admin/news-list', '/api/admin/news-list'], async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== CRON_SECRET_KEY) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  try {
    const source_id = req.query.source_id as string;
    const limit = Math.min(parseInt(req.query.limit as string) || 50, 200);

    const conditions: string[] = ['1=1'];
    const params: any[] = [];
    let p = 1;

    if (source_id) {
      conditions.push(`source_id = $${p++}`);
      params.push(source_id);
    }
    params.push(limit);

    const result = await query(`
      SELECT id, title_ru, title_original, source, source_id, url, published_at,
             matched_tags, sentiment, sentiment_source, lang_original, created_at
      FROM news
      WHERE ${conditions.join(' AND ')}
      ORDER BY published_at DESC
      LIMIT $${p}
    `, params);

    res.json({
      count: result.rows.length,
      articles: result.rows.map(r => ({
        id: r.id,
        title: r.title_ru || r.title_original || '(no title)',
        source: r.source,
        source_id: r.source_id,
        url: r.url,
        published_at: r.published_at,
        matched_tags: r.matched_tags || [],
        sentiment: r.sentiment,
        sentiment_source: r.sentiment_source,
        lang: r.lang_original
      }))
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// ADMIN: Send weekly report to specific user
// Query: ?user_id=123&secret=KEY
// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-118: dual mount. Legacy-пути удалить в Задаче 3 (по решению гейта логов).
app.get(['/admin/weekly-report', '/api/admin/weekly-report'], async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== CRON_SECRET_KEY) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  let userId = req.query.user_id as string;
  const chatId = req.query.chat_id as string;

  // Если chat_id передан — найти user_id по Telegram chat_id
  if (chatId && !userId) {
    const result = await query(
      `SELECT user_id FROM user_channels WHERE target = $1 AND channel_type = 'telegram' AND is_active = TRUE`,
      [chatId]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'No user found for this chat_id' });
    }
    userId = result.rows[0].user_id;
  }

  if (!userId) {
    return res.status(400).json({ error: 'Missing user_id or chat_id parameter' });
  }

  try {
    console.log(`[Admin] Sending weekly report to user ${userId}`);
    const result = await sendWeeklyReportForUser(userId);
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// ADMIN: Count news by filters (GET — для браузера)
// Query: ?matched_tags=nvda,crispr&source_id=finnhub&lang_original=en&secret=KEY
// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-118: dual mount. Legacy-пути удалить в Задаче 3 (по решению гейта логов).
app.get(['/admin/news-count-query', '/api/admin/news-count-query'], async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== CRON_SECRET_KEY) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  try {
    const matched_tags = req.query.matched_tags ? String(req.query.matched_tags).split(',') : null;
    const source_id = req.query.source_id ? String(req.query.source_id) : null;
    const lang_original = req.query.lang_original ? String(req.query.lang_original) : null;

    const conditions: string[] = ['1=1'];
    const params: any[] = [];
    let p = 1;

    if (matched_tags && matched_tags.length > 0) {
      conditions.push(`matched_tags && $${p++}::text[]`);
      params.push(matched_tags);
    }
    if (source_id) {
      conditions.push(`source_id = $${p++}`);
      params.push(source_id);
    }
    if (lang_original) {
      conditions.push(`lang_original = $${p++}`);
      params.push(lang_original);
    }

    const sql = `SELECT COUNT(*) as count FROM news WHERE ${conditions.join(' AND ')}`;
    const result = await query(sql, params);
    const count = parseInt(result.rows[0]?.count || '0');

    res.json({ count, filters: { matched_tags, source_id, lang_original } });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// TZ_DELETE_ACCOUNT: Check FK constraint on user_defined_tags.created_by
// GET /debug/check-fk?secret=KEY
// ═══════════════════════════════════════════════════════════════════════════
app.get('/debug/check-fk', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== CRON_SECRET_KEY) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  try {
    const result = await query(`
      SELECT
        tc.constraint_name,
        kcu.column_name,
        ccu.table_name AS foreign_table,
        ccu.column_name AS foreign_column,
        rc.delete_rule,
        rc.update_rule
      FROM information_schema.table_constraints AS tc
      JOIN information_schema.key_column_usage AS kcu
        ON tc.constraint_name = kcu.constraint_name
        AND tc.table_schema = kcu.table_schema
      JOIN information_schema.constraint_column_usage AS ccu
        ON ccu.constraint_name = tc.constraint_name
        AND ccu.table_schema = tc.table_schema
      JOIN information_schema.referential_constraints AS rc
        ON rc.constraint_name = tc.constraint_name
        AND rc.constraint_schema = tc.table_schema
      WHERE tc.constraint_type = 'FOREIGN KEY'
        AND tc.table_name = 'user_defined_tags'
        AND kcu.column_name = 'created_by'
    `);

    if (result.rows.length === 0) {
      res.json({ fk_exists: false, delete_rule: null, message: 'No FK constraint found on created_by' });
    } else {
      const fk = result.rows[0];
      res.json({
        fk_exists: true,
        constraint_name: fk.constraint_name,
        column: fk.column_name,
        references: `${fk.foreign_table}.${fk.foreign_column}`,
        delete_rule: fk.delete_rule,  // CASCADE | SET NULL | NO ACTION | RESTRICT
        update_rule: fk.update_rule,
        is_set_null: fk.delete_rule === 'SET NULL',
        message: fk.delete_rule === 'SET NULL' ? 'OK: ON DELETE SET NULL' : `WARNING: ON DELETE ${fk.delete_rule}`,
      });
    }
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// TZ_DELETE_ACCOUNT: Apply SET NULL migration on demand
// POST /migrate-set-null?secret=KEY
// ═══════════════════════════════════════════════════════════════════════════
app.post('/migrate-set-null', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== CRON_SECRET_KEY) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  try {
    // Check current FK
    const checkResult = await query(`
      SELECT rc.delete_rule, tc.constraint_name
      FROM information_schema.table_constraints tc
      JOIN information_schema.referential_constraints rc
        ON rc.constraint_name = tc.constraint_name
      WHERE tc.table_name = 'user_defined_tags'
        AND tc.constraint_type = 'FOREIGN KEY'
    `);

    if (checkResult.rows.length === 0) {
      return res.json({ applied: false, message: 'No FK found. Creating new one with SET NULL...' });
    }

    const currentRule = checkResult.rows[0].delete_rule;
    const constraintName = checkResult.rows[0].constraint_name;

    if (currentRule === 'SET NULL') {
      return res.json({ applied: false, already_ok: true, delete_rule: currentRule, message: 'Already ON DELETE SET NULL' });
    }

    // Drop old FK and create new one with SET NULL
    await query(`ALTER TABLE user_defined_tags DROP CONSTRAINT ${constraintName}`);
    await query(`
      ALTER TABLE user_defined_tags
      ADD CONSTRAINT user_defined_tags_created_by_fkey
      FOREIGN KEY (created_by) REFERENCES users(id)
      ON DELETE SET NULL
    `);

    res.json({ applied: true, old_rule: currentRule, new_rule: 'SET NULL', message: 'FK updated to ON DELETE SET NULL' });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// POST /migrate-lms?secret=KEY — LMS «Образование» (ТЗ-100 v15, Задача 1)
// Применяет src/migrations/lms_v1.sql (PostgreSQL-диалект). Идемпотентна.
// В SQLite-режиме таблицы создаёт initSQLiteSchema() — endpoint пропускается.
// ═══════════════════════════════════════════════════════════════════════════
app.post('/migrate-lms', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== CRON_SECRET_KEY) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (USE_SQLITE) {
    return res.json({ skipped: true, message: 'SQLite mode: LMS schema is created by initSQLiteSchema()' });
  }

  try {
    const fs = await import('fs');
    const path = await import('path');
    // __dirname = /app/dist; lms_v1.sql копируется в dist/migrations через Dockerfile
    const sqlPath = path.join(__dirname, 'migrations', 'lms_v1.sql');
    if (!fs.existsSync(sqlPath)) {
      return res.status(500).json({ error: `lms_v1.sql not found at ${sqlPath}` });
    }

    const sql = fs.readFileSync(sqlPath, 'utf-8');
    // Вырезаем SQL-комментарии ДО split(';'): иначе точка с запятой внутри
    // комментария («…идемпотентна; …») режет следующий за ним CREATE TABLE
    // пополам → syntax error. Строковых литералов с '--' в миграции нет.
    const cleaned = sql
      .split('\n')
      .map((l: string) => {
        const i = l.indexOf('--');
        return i >= 0 ? l.slice(0, i) : l;
      })
      .join('\n');
    const statements = cleaned.split(';').filter((s: string) => s.trim());
    const results: string[] = [];

    for (const stmt of statements) {
      try {
        await query(stmt + ';');
        results.push(`OK: ${stmt.trim().substring(0, 60)}`);
      } catch (e: any) {
        // Игнорируем «already exists» — объект создан ранее (идемпотентность)
        if (!e.message?.includes('already exists')) {
          results.push(`WARN: ${e.message?.substring(0, 100)}`);
        }
      }
    }

    res.json({ success: true, applied: results.length, details: results });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// POST /migrate-proactive?secret=KEY — Proactive engine (ТЗ-256 v12, Задача 1)
// Применяет src/migrations/proactive_v1.sql (PostgreSQL). Идемпотентна.
// CONCURRENTLY-индексы выполняются по одному statement через pool.query (autocommit).
// ═══════════════════════════════════════════════════════════════════════════
app.post('/migrate-proactive', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== CRON_SECRET_KEY) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (USE_SQLITE) {
    return res.json({ skipped: true, message: 'SQLite mode: proactive schema is created by migrations' });
  }

  try {
    const fs = await import('fs');
    const path = await import('path');
    const sqlPath = path.join(__dirname, 'migrations', 'proactive_v1.sql');
    if (!fs.existsSync(sqlPath)) {
      return res.status(500).json({ error: `proactive_v1.sql not found at ${sqlPath}` });
    }

    const sql = fs.readFileSync(sqlPath, 'utf-8');
    const cleaned = sql
      .split('\n')
      .map((l: string) => {
        const i = l.indexOf('--');
        return i >= 0 ? l.slice(0, i) : l;
      })
      .join('\n');
    const statements = cleaned.split(';').filter((s: string) => s.trim());
    const results: string[] = [];

    for (const stmt of statements) {
      try {
        await query(stmt + ';');
        results.push(`OK: ${stmt.trim().substring(0, 60)}`);
      } catch (e: any) {
        if (!e.message?.includes('already exists')) {
          results.push(`WARN: ${e.message?.substring(0, 100)}`);
        }
      }
    }

    res.json({ success: true, applied: results.length, details: results });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// POST /migrate-tg-ingest?secret=KEY — Инжест TG-каналов через RSS (ТЗ-184)
// Применяет src/migrations/tg_ingest_v2.sql (PostgreSQL). Идемпотентна.
// Boot-apply таблиц — в стартовом массиве миграций start(); этот эндпоинт —
// полный DDL-файл (TIMESTAMPTZ-вариант) по конвенции остальных миграций.
// ═══════════════════════════════════════════════════════════════════════════
app.post('/migrate-tg-ingest', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== CRON_SECRET_KEY) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (USE_SQLITE) {
    return res.json({ skipped: true, message: 'SQLite mode: tg ingest schema is created by initSQLiteSchema()' });
  }

  try {
    const fs = await import('fs');
    const path = await import('path');
    // __dirname = /app/dist; tg_ingest_v2.sql копируется в dist/migrations через Dockerfile
    const sqlPath = path.join(__dirname, 'migrations', 'tg_ingest_v2.sql');
    if (!fs.existsSync(sqlPath)) {
      return res.status(500).json({ error: `tg_ingest_v2.sql not found at ${sqlPath}` });
    }

    const sql = fs.readFileSync(sqlPath, 'utf-8');
    const cleaned = sql
      .split('\n')
      .map((l: string) => {
        const i = l.indexOf('--');
        return i >= 0 ? l.slice(0, i) : l;
      })
      .join('\n');
    const statements = cleaned.split(';').filter((s: string) => s.trim());
    const results: string[] = [];

    for (const stmt of statements) {
      try {
        await query(stmt + ';');
        results.push(`OK: ${stmt.trim().substring(0, 60)}`);
      } catch (e: any) {
        if (!e.message?.includes('already exists')) {
          results.push(`WARN: ${e.message?.substring(0, 100)}`);
        }
      }
    }

    res.json({ success: true, applied: results.length, details: results });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});
// ТОЛЬКО { status: 'ok' } — без версии и состава инструментов (не раскрываем
// наружу). Полная диагностика — в логи сервера.
// ═══════════════════════════════════════════════════════════════════════════
app.get('/debug/mcp', (_req, res) => {
  res.json({ status: 'ok' });
});

// ═══════════════════════════════════════════════════════════════════════════
// POST /migrate-mcp?secret=KEY — MCP: токены + аудит (ТЗ-183 Задача 2 / ТЗ-185 Задача 1)
// Применяет src/migrations/mcp_v1.sql (PostgreSQL-диалект). Идемпотентна.
// В SQLite-режиме таблицы создаёт initSQLiteSchema() → пропускаем.
// ═══════════════════════════════════════════════════════════════════════════
app.post('/migrate-mcp', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== CRON_SECRET_KEY) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (USE_SQLITE) {
    return res.json({ skipped: true, message: 'SQLite mode: MCP schema is created by initSQLiteSchema()' });
  }

  try {
    const fs = await import('fs');
    const path = await import('path');
    // __dirname = /app/dist; mcp_v1.sql копируется в dist/migrations через Dockerfile
    const sqlPath = path.join(__dirname, 'migrations', 'mcp_v1.sql');
    if (!fs.existsSync(sqlPath)) {
      return res.status(500).json({ error: `mcp_v1.sql not found at ${sqlPath}` });
    }

    const sql = fs.readFileSync(sqlPath, 'utf-8');
    // Вырезаем SQL-комментарии ДО split(';') — та же оговорка, что в /migrate-lms
    const cleaned = sql
      .split('\n')
      .map((l: string) => {
        const i = l.indexOf('--');
        return i >= 0 ? l.slice(0, i) : l;
      })
      .join('\n');
    const statements = cleaned.split(';').filter((s: string) => s.trim());
    const results: string[] = [];

    for (const stmt of statements) {
      try {
        await query(stmt + ';');
        results.push(`OK: ${stmt.trim().substring(0, 60)}`);
      } catch (e: any) {
        // Игнорируем «already exists» — объект создан ранее (идемпотентность)
        if (!e.message?.includes('already exists')) {
          results.push(`WARN: ${e.message?.substring(0, 100)}`);
        }
      }
    }

    res.json({ success: true, applied: results.length, details: results });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// POST /migrate-weekly-reports?secret=KEY — ТЗ-191: снапшоты weekly_reports +
// magic-токены report_access_tokens. Применяет src/migrations/weekly_reports_v1.sql
// (PostgreSQL-диалект). Идемпотентна. В SQLite-режиме таблицы создаёт
// initSQLiteSchema() (src/config/db-sqlite.ts) → пропускаем.
// ═══════════════════════════════════════════════════════════════════════════
app.post('/migrate-weekly-reports', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== CRON_SECRET_KEY) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (USE_SQLITE) {
    return res.json({ skipped: true, message: 'SQLite mode: weekly reports schema is created by initSQLiteSchema()' });
  }

  try {
    const fs = await import('fs');
    const path = await import('path');
    // __dirname = /app/dist; weekly_reports_v1.sql копируется в dist/migrations через Dockerfile
    const sqlPath = path.join(__dirname, 'migrations', 'weekly_reports_v1.sql');
    if (!fs.existsSync(sqlPath)) {
      return res.status(500).json({ error: `weekly_reports_v1.sql not found at ${sqlPath}` });
    }

    const sql = fs.readFileSync(sqlPath, 'utf-8');
    // Вырезаем SQL-комментарии ДО split(';') — та же оговорка, что в /migrate-mcp
    const cleaned = sql
      .split('\n')
      .map((l: string) => {
        const i = l.indexOf('--');
        return i >= 0 ? l.slice(0, i) : l;
      })
      .join('\n');
    const statements = cleaned.split(';').filter((s: string) => s.trim());
    const results: string[] = [];

    for (const stmt of statements) {
      try {
        await query(stmt + ';');
        results.push(`OK: ${stmt.trim().substring(0, 60)}`);
      } catch (e: any) {
        // Игнорируем «already exists» — объект создан ранее (идемпотентность)
        if (!e.message?.includes('already exists')) {
          results.push(`WARN: ${e.message?.substring(0, 100)}`);
        }
      }
    }

    res.json({ success: true, applied: results.length, details: results });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// POST /migrate-lms-ugc?secret=KEY — LMS UGC + модерация (ТЗ-102 v2, Задача 1)
// Применяет src/migrations/lms_v2_ugc.sql (PostgreSQL-диалект). Идемпотентна.
// В SQLite-режиме колонки/таблицу добавляет initSQLiteSchema() → пропускаем.
// ═══════════════════════════════════════════════════════════════════════════
app.post('/migrate-lms-ugc', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== CRON_SECRET_KEY) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (USE_SQLITE) {
    return res.json({ skipped: true, message: 'SQLite mode: LMS UGC schema is created by initSQLiteSchema()' });
  }

  try {
    const fs = await import('fs');
    const path = await import('path');
    // __dirname = /app/dist; lms_v2_ugc.sql копируется в dist/migrations через Dockerfile
    const sqlPath = path.join(__dirname, 'migrations', 'lms_v2_ugc.sql');
    if (!fs.existsSync(sqlPath)) {
      return res.status(500).json({ error: `lms_v2_ugc.sql not found at ${sqlPath}` });
    }

    const sql = fs.readFileSync(sqlPath, 'utf-8');
    // Вырезаем SQL-комментарии ДО split(';') — см. аналогичный блок /migrate-lms
    const cleaned = sql
      .split('\n')
      .map((l: string) => {
        const i = l.indexOf('--');
        return i >= 0 ? l.slice(0, i) : l;
      })
      .join('\n');
    const statements = cleaned.split(';').filter((s: string) => s.trim());
    const results: string[] = [];

    for (const stmt of statements) {
      try {
        await query(stmt + ';');
        results.push(`OK: ${stmt.trim().substring(0, 60)}`);
      } catch (e: any) {
        // Игнорируем «already exists» — объект создан ранее (идемпотентность)
        if (!e.message?.includes('already exists')) {
          results.push(`WARN: ${e.message?.substring(0, 100)}`);
        }
      }
    }

    res.json({ success: true, applied: results.length, details: results });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// POST /migrate-lms-matching?secret=KEY — LMS мэтчинг курсов (ТЗ-103, Задача 1)
// Применяет src/migrations/lms_v3_matching.sql (PostgreSQL-диалект). Идемпотентна.
// В SQLite-режиме колонку/таблицу добавляет initSQLiteSchema() → пропускаем.
// ═══════════════════════════════════════════════════════════════════════════
app.post('/migrate-lms-matching', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== CRON_SECRET_KEY) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (USE_SQLITE) {
    return res.json({ skipped: true, message: 'SQLite mode: LMS matching schema is created by initSQLiteSchema()' });
  }

  try {
    const fs = await import('fs');
    const path = await import('path');
    // __dirname = /app/dist; lms_v3_matching.sql копируется в dist/migrations через Dockerfile
    const sqlPath = path.join(__dirname, 'migrations', 'lms_v3_matching.sql');
    if (!fs.existsSync(sqlPath)) {
      return res.status(500).json({ error: `lms_v3_matching.sql not found at ${sqlPath}` });
    }

    const sql = fs.readFileSync(sqlPath, 'utf-8');
    // Вырезаем SQL-комментарии ДО split(';') — см. аналогичный блок /migrate-lms
    const cleaned = sql
      .split('\n')
      .map((l: string) => {
        const i = l.indexOf('--');
        return i >= 0 ? l.slice(0, i) : l;
      })
      .join('\n');
    const statements = cleaned.split(';').filter((s: string) => s.trim());
    const results: string[] = [];

    for (const stmt of statements) {
      try {
        await query(stmt + ';');
        results.push(`OK: ${stmt.trim().substring(0, 60)}`);
      } catch (e: any) {
        // Игнорируем «already exists» — объект создан ранее (идемпотентность)
        if (!e.message?.includes('already exists')) {
          results.push(`WARN: ${e.message?.substring(0, 100)}`);
        }
      }
    }

    res.json({ success: true, applied: results.length, details: results });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// POST /migrate-lms-kg?secret=KEY — граф знаний (ТЗ-107 v3, Задача 1)
// Применяет src/migrations/lms_v8_knowledge_graph.sql (PostgreSQL-диалект).
// Идемпотентна. В SQLite-режиме таблицы создаёт initSQLiteSchema() → пропускаем.
// ═══════════════════════════════════════════════════════════════════════════
app.post('/migrate-lms-kg', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== CRON_SECRET_KEY) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (USE_SQLITE) {
    return res.json({ skipped: true, message: 'SQLite mode: knowledge graph schema is created by initSQLiteSchema()' });
  }

  try {
    const fs = await import('fs');
    const path = await import('path');
    // __dirname = /app/dist; lms_v8_knowledge_graph.sql копируется в dist/migrations через Dockerfile
    const sqlPath = path.join(__dirname, 'migrations', 'lms_v8_knowledge_graph.sql');
    if (!fs.existsSync(sqlPath)) {
      return res.status(500).json({ error: `lms_v8_knowledge_graph.sql not found at ${sqlPath}` });
    }

    const sql = fs.readFileSync(sqlPath, 'utf-8');
    // Вырезаем SQL-комментарии ДО split(';') — см. аналогичный блок /migrate-lms
    const cleaned = sql
      .split('\n')
      .map((l: string) => {
        const i = l.indexOf('--');
        return i >= 0 ? l.slice(0, i) : l;
      })
      .join('\n');
    const statements = cleaned.split(';').filter((s: string) => s.trim());
    const results: string[] = [];

    for (const stmt of statements) {
      try {
        await query(stmt + ';');
        results.push(`OK: ${stmt.trim().substring(0, 60)}`);
      } catch (e: any) {
        // Игнорируем «already exists» — объект создан ранее (идемпотентность)
        if (!e.message?.includes('already exists')) {
          results.push(`WARN: ${e.message?.substring(0, 100)}`);
        }
      }
    }

    res.json({ success: true, applied: results.length, details: results });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// POST /migrate-lms-course-threshold?secret=KEY — порог косинуса курса (ТЗ-177)
// Применяет src/migrations/lms_v9_course_threshold.sql (PostgreSQL-диалект).
// Идемпотентна (ADD COLUMN IF NOT EXISTS). SQLite → пропуск: эмбеддинг-RECALL
// только в PG (как lms_v3).
// ═══════════════════════════════════════════════════════════════════════════
app.post('/migrate-lms-course-threshold', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== CRON_SECRET_KEY) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (USE_SQLITE) {
    return res.json({ skipped: true, message: 'SQLite mode: embedding matching is PG-only (see lms_v3)' });
  }

  try {
    const fs = await import('fs');
    const path = await import('path');
    // __dirname = /app/dist; lms_v9_course_threshold.sql копируется в dist/migrations через Dockerfile
    const sqlPath = path.join(__dirname, 'migrations', 'lms_v9_course_threshold.sql');
    if (!fs.existsSync(sqlPath)) {
      return res.status(500).json({ error: `lms_v9_course_threshold.sql not found at ${sqlPath}` });
    }

    const sql = fs.readFileSync(sqlPath, 'utf-8');
    // Вырезаем SQL-комментарии ДО split(';') — см. аналогичный блок /migrate-lms
    const cleaned = sql
      .split('\n')
      .map((l: string) => {
        const i = l.indexOf('--');
        return i >= 0 ? l.slice(0, i) : l;
      })
      .join('\n');
    const statements = cleaned.split(';').filter((s: string) => s.trim());
    const results: string[] = [];

    for (const stmt of statements) {
      try {
        await query(stmt + ';');
        results.push(`OK: ${stmt.trim().substring(0, 60)}`);
      } catch (e: any) {
        // Игнорируем «already exists» — объект создан ранее (идемпотентность)
        if (!e.message?.includes('already exists')) {
          results.push(`WARN: ${e.message?.substring(0, 100)}`);
        }
      }
    }

    res.json({ success: true, applied: results.length, details: results });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});
// Применяет src/migrations/lms_v4_lesson_materials.sql (PostgreSQL-диалект).
// Идемпотентна. В SQLite-режиме колонку добавляет initSQLiteSchema() → пропускаем.
// ═══════════════════════════════════════════════════════════════════════════
app.post('/migrate-lms-lesson-materials', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== CRON_SECRET_KEY) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (USE_SQLITE) {
    return res.json({ skipped: true, message: 'SQLite mode: lesson_id column is added by initSQLiteSchema()' });
  }

  try {
    const fs = await import('fs');
    const path = await import('path');
    // __dirname = /app/dist; lms_v4_lesson_materials.sql копируется в dist/migrations через Dockerfile
    const sqlPath = path.join(__dirname, 'migrations', 'lms_v4_lesson_materials.sql');
    if (!fs.existsSync(sqlPath)) {
      return res.status(500).json({ error: `lms_v4_lesson_materials.sql not found at ${sqlPath}` });
    }

    const sql = fs.readFileSync(sqlPath, 'utf-8');
    // Вырезаем SQL-комментарии ДО split(';') — см. аналогичный блок /migrate-lms
    const cleaned = sql
      .split('\n')
      .map((l: string) => {
        const i = l.indexOf('--');
        return i >= 0 ? l.slice(0, i) : l;
      })
      .join('\n');
    const statements = cleaned.split(';').filter((s: string) => s.trim());
    const results: string[] = [];

    for (const stmt of statements) {
      try {
        await query(stmt + ';');
        results.push(`OK: ${stmt.trim().substring(0, 60)}`);
      } catch (e: any) {
        // Игнорируем «already exists» — объект создан ранее (идемпотентность)
        if (!e.message?.includes('already exists')) {
          results.push(`WARN: ${e.message?.substring(0, 100)}`);
        }
      }
    }

    res.json({ success: true, applied: results.length, details: results });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// POST /migrate-lms-lesson-shares?secret=KEY — разовый шеринг урока (ТЗ-187)
// Применяет src/migrations/lms_v10_lesson_shares.sql (PostgreSQL-диалект).
// Идемпотентна. В SQLite-режиме таблицу создаёт initSQLiteSchema() → пропускаем.
// ═══════════════════════════════════════════════════════════════════════════
app.post('/migrate-lms-lesson-shares', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== CRON_SECRET_KEY) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (USE_SQLITE) {
    return res.json({ skipped: true, message: 'SQLite mode: lesson_shares table is created by initSQLiteSchema()' });
  }

  try {
    const fs = await import('fs');
    const path = await import('path');
    // __dirname = /app/dist; lms_v10_lesson_shares.sql копируется в dist/migrations через Dockerfile
    const sqlPath = path.join(__dirname, 'migrations', 'lms_v10_lesson_shares.sql');
    if (!fs.existsSync(sqlPath)) {
      return res.status(500).json({ error: `lms_v10_lesson_shares.sql not found at ${sqlPath}` });
    }

    const sql = fs.readFileSync(sqlPath, 'utf-8');
    // Вырезаем SQL-комментарии ДО split(';') — см. аналогичный блок /migrate-lms
    const cleaned = sql
      .split('\n')
      .map((l: string) => {
        const i = l.indexOf('--');
        return i >= 0 ? l.slice(0, i) : l;
      })
      .join('\n');
    const statements = cleaned.split(';').filter((s: string) => s.trim());
    const results: string[] = [];

    for (const stmt of statements) {
      try {
        await query(stmt + ';');
        results.push(`OK: ${stmt.trim().substring(0, 60)}`);
      } catch (e: any) {
        // Игнорируем «already exists» — объект создан ранее (идемпотентность)
        if (!e.message?.includes('already exists')) {
          results.push(`WARN: ${e.message?.substring(0, 100)}`);
        }
      }
    }

    res.json({ success: true, applied: results.length, details: results });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// POST /migrate-lms-lesson-last-view?secret=KEY — просмотры/скролл уроков (ТЗ-234)
// Применяет src/migrations/lms_v11_lesson_last_view.sql (PostgreSQL-диалект).
// Идемпотентна. В SQLite-режиме таблицу создаёт initSQLiteSchema() → пропускаем.
// ═══════════════════════════════════════════════════════════════════════════
app.post('/migrate-lms-lesson-last-view', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== CRON_SECRET_KEY) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (USE_SQLITE) {
    return res.json({ skipped: true, message: 'SQLite mode: lesson_last_view table is created by initSQLiteSchema()' });
  }

  try {
    const fs = await import('fs');
    const path = await import('path');
    // __dirname = /app/dist; lms_v11_lesson_last_view.sql копируется в dist/migrations через Dockerfile
    const sqlPath = path.join(__dirname, 'migrations', 'lms_v11_lesson_last_view.sql');
    if (!fs.existsSync(sqlPath)) {
      return res.status(500).json({ error: `lms_v11_lesson_last_view.sql not found at ${sqlPath}` });
    }

    const sql = fs.readFileSync(sqlPath, 'utf-8');
    // Вырезаем SQL-комментарии ДО split(';') — см. аналогичный блок /migrate-lms
    const cleaned = sql
      .split('\n')
      .map((l: string) => {
        const i = l.indexOf('--');
        return i >= 0 ? l.slice(0, i) : l;
      })
      .join('\n');
    const statements = cleaned.split(';').filter((s: string) => s.trim());
    const results: string[] = [];

    for (const stmt of statements) {
      try {
        await query(stmt + ';');
        results.push(`OK: ${stmt.trim().substring(0, 60)}`);
      } catch (e: any) {
        // Игнорируем «already exists» — объект создан ранее (идемпотентность)
        if (!e.message?.includes('already exists')) {
          results.push(`WARN: ${e.message?.substring(0, 100)}`);
        }
      }
    }

    res.json({ success: true, applied: results.length, details: results });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// POST /migrate-lms-lesson-rm-page?secret=KEY — страница читалки (ТЗ-236)
// Применяет src/migrations/lms_v12_lesson_rm_page.sql (PostgreSQL-диалект).
// Идемпотентна (ADD COLUMN IF NOT EXISTS). SQLite — колонку добавляет initSQLiteSchema().
// ═══════════════════════════════════════════════════════════════════════════
app.post('/migrate-lms-lesson-rm-page', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== CRON_SECRET_KEY) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (USE_SQLITE) {
    return res.json({ skipped: true, message: 'SQLite mode: lesson_last_view.rm_page is created by initSQLiteSchema()' });
  }

  try {
    const fs = await import('fs');
    const path = await import('path');
    // __dirname = /app/dist; lms_v12_lesson_rm_page.sql копируется в dist/migrations через Dockerfile
    const sqlPath = path.join(__dirname, 'migrations', 'lms_v12_lesson_rm_page.sql');
    if (!fs.existsSync(sqlPath)) {
      return res.status(500).json({ error: `lms_v12_lesson_rm_page.sql not found at ${sqlPath}` });
    }

    const sql = fs.readFileSync(sqlPath, 'utf-8');
    // Вырезаем SQL-комментарии ДО split(';') — см. аналогичный блок /migrate-lms
    const cleaned = sql
      .split('\n')
      .map((l: string) => {
        const i = l.indexOf('--');
        return i >= 0 ? l.slice(0, i) : l;
      })
      .join('\n');
    const statements = cleaned.split(';').filter((s: string) => s.trim());
    const results: string[] = [];

    for (const stmt of statements) {
      try {
        await query(stmt + ';');
        results.push(`OK: ${stmt.trim().substring(0, 60)}`);
      } catch (e: any) {
        // Игнорируем «already exists» — объект создан ранее (идемпотентность)
        if (!e.message?.includes('already exists')) {
          results.push(`WARN: ${e.message?.substring(0, 100)}`);
        }
      }
    }

    res.json({ success: true, applied: results.length, details: results });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// POST /migrate-lms-highlights?secret=KEY — выделения/заметки (ТЗ-237)
// Применяет src/migrations/lms_v13_lesson_highlights.sql (PostgreSQL-диалект).
// Идемпотентна. Контроль: в details не должно быть WARN (тихий фейл — аудит ТЗ-237).
// SQLite — таблицу создаёт initSQLiteSchema() → пропуск.
// ═══════════════════════════════════════════════════════════════════════════
app.post('/migrate-lms-highlights', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== CRON_SECRET_KEY) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (USE_SQLITE) {
    return res.json({ skipped: true, message: 'SQLite mode: lesson_highlights table is created by initSQLiteSchema()' });
  }

  try {
    const fs = await import('fs');
    const path = await import('path');
    // __dirname = /app/dist; lms_v13_lesson_highlights.sql копируется в dist/migrations через Dockerfile
    const sqlPath = path.join(__dirname, 'migrations', 'lms_v13_lesson_highlights.sql');
    if (!fs.existsSync(sqlPath)) {
      return res.status(500).json({ error: `lms_v13_lesson_highlights.sql not found at ${sqlPath}` });
    }

    const sql = fs.readFileSync(sqlPath, 'utf-8');
    // Вырезаем SQL-комментарии ДО split(';') — см. аналогичный блок /migrate-lms
    const cleaned = sql
      .split('\n')
      .map((l: string) => {
        const i = l.indexOf('--');
        return i >= 0 ? l.slice(0, i) : l;
      })
      .join('\n');
    const statements = cleaned.split(';').filter((s: string) => s.trim());
    const results: string[] = [];

    for (const stmt of statements) {
      try {
        await query(stmt + ';');
        results.push(`OK: ${stmt.trim().substring(0, 60)}`);
      } catch (e: any) {
        // Игнорируем «already exists» — объект создан ранее (идемпотентность)
        if (!e.message?.includes('already exists')) {
          results.push(`WARN: ${e.message?.substring(0, 100)}`);
        }
      }
    }

    res.json({ success: true, applied: results.length, details: results });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// POST /migrate-lms-duration-manual?secret=KEY — источник duration_min (ТЗ-243)
// Применяет src/migrations/lms_v14_lesson_duration_manual.sql (PostgreSQL-диалект).
// Идемпотентна. В SQLite-режиме колонку добавляет initSQLiteSchema() → пропуск.
// ═══════════════════════════════════════════════════════════════════════════
app.post('/migrate-lms-duration-manual', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== CRON_SECRET_KEY) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (USE_SQLITE) {
    return res.json({ skipped: true, message: 'SQLite mode: duration_manual column is created by initSQLiteSchema()' });
  }

  try {
    const fs = await import('fs');
    const path = await import('path');
    const sqlPath = path.join(__dirname, 'migrations', 'lms_v14_lesson_duration_manual.sql');
    if (!fs.existsSync(sqlPath)) {
      return res.status(500).json({ error: `lms_v14_lesson_duration_manual.sql not found at ${sqlPath}` });
    }

    const sql = fs.readFileSync(sqlPath, 'utf-8');
    const cleaned = sql
      .split('\n')
      .map((l: string) => {
        const i = l.indexOf('--');
        return i >= 0 ? l.slice(0, i) : l;
      })
      .join('\n');
    const statements = cleaned.split(';').filter((s: string) => s.trim());
    const results: string[] = [];

    for (const stmt of statements) {
      try {
        await query(stmt + ';');
        results.push(`OK: ${stmt.trim().substring(0, 60)}`);
      } catch (e: any) {
        if (!e.message?.includes('already exists')) {
          results.push(`WARN: ${e.message?.substring(0, 100)}`);
        }
      }
    }

    res.json({ success: true, applied: results.length, details: results });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-251: миграция lms_v15_todo — таблицы TODO-листа дел урока.
// Идемпотентна. SQLite: initSQLiteSchema() создаёт таблицы при boot.
// ═══════════════════════════════════════════════════════════════════════════
app.post('/migrate-lms-todo', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== CRON_SECRET_KEY) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (USE_SQLITE) {
    return res.json({ skipped: true, message: 'SQLite mode: tables created by initSQLiteSchema()' });
  }

  try {
    const fs = await import('fs');
    const path = await import('path');
    const sqlPath = path.join(__dirname, 'migrations', 'lms_v15_todo.sql');
    if (!fs.existsSync(sqlPath)) {
      return res.status(500).json({ error: `lms_v15_todo.sql not found at ${sqlPath}` });
    }

    const sql = fs.readFileSync(sqlPath, 'utf-8');
    const cleaned = sql
      .split('\n')
      .map((l: string) => {
        const i = l.indexOf('--');
        return i >= 0 ? l.slice(0, i) : l;
      })
      .join('\n');
    const statements = cleaned.split(';').filter((s: string) => s.trim());
    const results: string[] = [];

    for (const stmt of statements) {
      try {
        await query(stmt + ';');
        results.push(`OK: ${stmt.trim().substring(0, 60)}`);
      } catch (e: any) {
        if (!e.message?.includes('already exists')) {
          results.push(`WARN: ${e.message?.substring(0, 100)}`);
        }
      }
    }

    res.json({ success: true, applied: results.length, details: results });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// POST /migrate-lms-expansions?secret=KEY — «Детальнее» (ТЗ-259, Задача 1)
// Применяет src/migrations/lms_v16_expansions.sql (PostgreSQL-диалект).
// Идемпотентна. В SQLite-режиме таблицы создаёт initSQLiteSchema() → пропускаем.
// ═══════════════════════════════════════════════════════════════════════════
app.post('/migrate-lms-expansions', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== CRON_SECRET_KEY) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (USE_SQLITE) {
    return res.json({ skipped: true, message: 'SQLite mode: lesson_expansions tables are created by initSQLiteSchema()' });
  }

  try {
    const fs = await import('fs');
    const path = await import('path');
    // ТЗ-264: применяем ОБА файла линейки (v16 — базовый контур, v17 — рекурсия)
    // ТЗ-269: v18 — per-admin метки просмотра материалов
    const files = ['lms_v16_expansions.sql', 'lms_v17_expansion_recursion.sql', 'lms_v18_expansion_admin_seen.sql'];
    const allResults: string[] = [];
    for (const file of files) {
      const sqlPath = path.join(__dirname, 'migrations', file);
      if (!fs.existsSync(sqlPath)) {
        return res.status(500).json({ error: `${file} not found at ${sqlPath}` });
      }
      const sql = fs.readFileSync(sqlPath, 'utf-8');
      // Вырезаем SQL-комментарии ДО split(';') — см. аналогичный блок /migrate-lms
      const cleaned = sql
        .split('\n')
        .map((l: string) => {
          const i = l.indexOf('--');
          return i >= 0 ? l.slice(0, i) : l;
        })
        .join('\n');
      const statements = cleaned.split(';').filter((s: string) => s.trim());
      allResults.push(`--- ${file} ---`);
      for (const stmt of statements) {
        try {
          await query(stmt + ';');
          allResults.push(`OK: ${stmt.trim().substring(0, 60)}`);
        } catch (e: any) {
          // PG не поддерживает ADD CONSTRAINT IF NOT EXISTS — повторный
          // прогон падает на 'already exists', глотаем (идемпотентность)
          if (!e.message?.includes('already exists')) {
            allResults.push(`WARN: ${e.message?.substring(0, 100)}`);
          }
        }
      }
    }

    res.json({ success: true, applied: allResults.length, details: allResults });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// POST /migrate-lms-lesson-buttons?secret=KEY — CTA-кнопки урока (ТЗ-124, Задача 1)
// Применяет src/migrations/lms_v5_lesson_buttons.sql (PostgreSQL-диалект).
// Идемпотентна. В SQLite-режиме колонку добавляет initSQLiteSchema() → пропускаем.
// ═══════════════════════════════════════════════════════════════════════════
app.post('/migrate-lms-lesson-buttons', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== CRON_SECRET_KEY) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (USE_SQLITE) {
    return res.json({ skipped: true, message: 'SQLite mode: buttons column is added by initSQLiteSchema()' });
  }

  try {
    const fs = await import('fs');
    const path = await import('path');
    // __dirname = /app/dist; lms_v5_lesson_buttons.sql копируется в dist/migrations через Dockerfile
    const sqlPath = path.join(__dirname, 'migrations', 'lms_v5_lesson_buttons.sql');
    if (!fs.existsSync(sqlPath)) {
      return res.status(500).json({ error: `lms_v5_lesson_buttons.sql not found at ${sqlPath}` });
    }

    const sql = fs.readFileSync(sqlPath, 'utf-8');
    // Вырезаем SQL-комментарии ДО split(';') — см. аналогичный блок /migrate-lms
    const cleaned = sql
      .split('\n')
      .map((l: string) => {
        const i = l.indexOf('--');
        return i >= 0 ? l.slice(0, i) : l;
      })
      .join('\n');
    const statements = cleaned.split(';').filter((s: string) => s.trim());
    const results: string[] = [];

    for (const stmt of statements) {
      try {
        await query(stmt + ';');
        results.push(`OK: ${stmt.trim().substring(0, 60)}`);
      } catch (e: any) {
        // Игнорируем «already exists» — объект создан ранее (идемпотентность)
        if (!e.message?.includes('already exists')) {
          results.push(`WARN: ${e.message?.substring(0, 100)}`);
        }
      }
    }

    res.json({ success: true, applied: results.length, details: results });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// POST /migrate-lms-lesson-idempotency?secret=KEY — идемпотентное создание урока (ТЗ-157)
// Применяет src/migrations/lms_v6_lesson_idempotency.sql (PostgreSQL-диалект).
// Идемпотентна. В SQLite-режиме колонку и индекс добавляет initSQLiteSchema() → пропускаем.
// ═══════════════════════════════════════════════════════════════════════════
app.post('/migrate-lms-lesson-idempotency', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== CRON_SECRET_KEY) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (USE_SQLITE) {
    return res.json({ skipped: true, message: 'SQLite mode: idempotency_key column and index are added by initSQLiteSchema()' });
  }

  try {
    const fs = await import('fs');
    const path = await import('path');
    // __dirname = /app/dist; lms_v6_lesson_idempotency.sql копируется в dist/migrations через Dockerfile
    const sqlPath = path.join(__dirname, 'migrations', 'lms_v6_lesson_idempotency.sql');
    if (!fs.existsSync(sqlPath)) {
      return res.status(500).json({ error: `lms_v6_lesson_idempotency.sql not found at ${sqlPath}` });
    }

    const sql = fs.readFileSync(sqlPath, 'utf-8');
    // Вырезаем SQL-комментарии ДО split(';') — см. аналогичный блок /migrate-lms
    const cleaned = sql
      .split('\n')
      .map((l: string) => {
        const i = l.indexOf('--');
        return i >= 0 ? l.slice(0, i) : l;
      })
      .join('\n');
    const statements = cleaned.split(';').filter((s: string) => s.trim());
    const results: string[] = [];

    for (const stmt of statements) {
      try {
        await query(stmt + ';');
        results.push(`OK: ${stmt.trim().substring(0, 60)}`);
      } catch (e: any) {
        // Игнорируем «already exists» — объект создан ранее (идемпотентность)
        if (!e.message?.includes('already exists')) {
          results.push(`WARN: ${e.message?.substring(0, 100)}`);
        }
      }
    }

    res.json({ success: true, applied: results.length, details: results });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// POST /migrate-lms-paths?secret=KEY — программы из курсов (ТЗ-105 v2)
// Применяет src/migrations/lms_v7_paths.sql (PostgreSQL-диалект).
// Идемпотентна. В SQLite-режиме таблицы создаёт initSQLiteSchema() → пропускаем.
// ═══════════════════════════════════════════════════════════════════════════
app.post('/migrate-lms-paths', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== CRON_SECRET_KEY) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (USE_SQLITE) {
    return res.json({ skipped: true, message: 'SQLite mode: tables are created by initSQLiteSchema()' });
  }

  try {
    const fs = await import('fs');
    const path = await import('path');
    // __dirname = /app/dist; lms_v7_paths.sql копируется в dist/migrations через Dockerfile
    const sqlPath = path.join(__dirname, 'migrations', 'lms_v7_paths.sql');
    if (!fs.existsSync(sqlPath)) {
      return res.status(500).json({ error: `lms_v7_paths.sql not found at ${sqlPath}` });
    }

    const sql = fs.readFileSync(sqlPath, 'utf-8');
    // Вырезаем SQL-комментарии ДО split(';') — см. аналогичный блок /migrate-lms
    const cleaned = sql
      .split('\n')
      .map((l: string) => {
        const i = l.indexOf('--');
        return i >= 0 ? l.slice(0, i) : l;
      })
      .join('\n');
    const statements = cleaned.split(';').filter((s: string) => s.trim());
    const results: string[] = [];

    for (const stmt of statements) {
      try {
        await query(stmt + ';');
        results.push(`OK: ${stmt.trim().substring(0, 60)}`);
      } catch (e: any) {
        // Игнорируем «already exists» — объект создан ранее (идемпотентность)
        if (!e.message?.includes('already exists')) {
          results.push(`WARN: ${e.message?.substring(0, 100)}`);
        }
      }
    }

    res.json({ success: true, applied: results.length, details: results });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// Migration endpoint — applies DB migrations
// ═══════════════════════════════════════════════════════════════════════════
app.post('/migrate-v3', async (req, res) => {
  try {
    const results: string[] = [];
    // ... existing migration code ...
    res.json({ success: true, applied: results });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/migrate-admin', async (req, res) => {
  try {
    const results: string[] = [];

    // Add is_admin column if not exists
    const colCheck = await query(`
      SELECT column_name, data_type FROM information_schema.columns
      WHERE table_name = 'users' AND column_name = 'is_admin'
    `);
    if (colCheck.rows.length === 0) {
      await query(`ALTER TABLE users ADD COLUMN is_admin BOOLEAN DEFAULT FALSE`);
      results.push('Added is_admin column to users');
    } else {
      results.push(`is_admin already exists (type: ${colCheck.rows[0].data_type})`);
    }

    // Make vladfa@ya.ru admin
    const updateResult = await query(`
      UPDATE users SET is_admin = TRUE::BOOLEAN WHERE email = 'vladfa@ya.ru'
    `);
    results.push(`Made vladfa@ya.ru admin: ${updateResult.rows.length} rows updated`);

    res.json({ success: true, applied: results });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// Migration: Add missing columns to payments table
// method, provider_ref, base_amount, discount
// ═══════════════════════════════════════════════════════════════════════════
app.post('/migrate-payments', async (req, res) => {
  try {
    const results: string[] = [];

    // Check current columns
    const colsResult = await query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'payments'
      ORDER BY ordinal_position
    `);
    const existingCols = colsResult.rows.map((r: any) => r.column_name);
    results.push(`Existing columns: ${existingCols.join(', ')}`);

    // Add method column if missing
    if (!existingCols.includes('method')) {
      await query(`ALTER TABLE payments ADD COLUMN method VARCHAR(50) DEFAULT 'bank_card'`);
      // After adding with DEFAULT, make it NOT NULL for new rows
      await query(`ALTER TABLE payments ALTER COLUMN method SET NOT NULL`);
      results.push('Added method column (VARCHAR(50) NOT NULL DEFAULT bank_card)');
    } else {
      results.push('method column already exists');
    }

    // Add provider_ref column if missing (was yookassa_payment_id)
    if (!existingCols.includes('provider_ref')) {
      await query(`ALTER TABLE payments ADD COLUMN provider_ref VARCHAR(255)`);
      results.push('Added provider_ref column (VARCHAR(255))');
    } else {
      results.push('provider_ref column already exists');
    }

    // Add base_amount column if missing
    if (!existingCols.includes('base_amount')) {
      await query(`ALTER TABLE payments ADD COLUMN base_amount DECIMAL(10,2) NOT NULL DEFAULT 490.00`);
      results.push('Added base_amount column (DECIMAL(10,2) DEFAULT 490.00)');
    } else {
      results.push('base_amount column already exists');
    }

    // Add discount column if missing
    if (!existingCols.includes('discount')) {
      await query(`ALTER TABLE payments ADD COLUMN discount INTEGER DEFAULT 0`);
      results.push('Added discount column (INTEGER DEFAULT 0)');
    } else {
      results.push('discount column already exists');
    }

    // Drop old yookassa_payment_id column if exists (migration cleanup)
    if (existingCols.includes('yookassa_payment_id')) {
      await query(`ALTER TABLE payments DROP COLUMN yookassa_payment_id`);
      results.push('Dropped old yookassa_payment_id column');
    }

    // Drop old payment_method column if exists (migration cleanup)
    if (existingCols.includes('payment_method')) {
      await query(`ALTER TABLE payments DROP COLUMN payment_method`);
      results.push('Dropped old payment_method column');
    }

    res.json({ success: true, applied: results });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});
// ═══════════════════════════════════════════════════════════════════════════
// Migration endpoint — applies DB migrations for LLM error tracking (v3)
// ═══════════════════════════════════════════════════════════════════════════
app.post('/migrate-v3', async (req, res) => {
  try {
    const results: string[] = [];

    // Check which columns already exist
    const colCheck = await query(`
      SELECT column_name 
      FROM information_schema.columns 
      WHERE table_name = 'news' AND column_name IN ('llm_error', 'llm_attempts', 'last_retry_at', 'llm_raw_preview', 'llm_batch_size', 'llm_results_count')
    `);
    const existingCols = new Set(colCheck.rows.map((r: any) => r.column_name));

    // Add missing columns
    const columnsToAdd = [
      { name: 'llm_error', type: 'TEXT' },
      { name: 'llm_attempts', type: 'INTEGER DEFAULT 0' },
      { name: 'last_retry_at', type: 'TIMESTAMP' },
      { name: 'llm_raw_preview', type: 'TEXT' },
      { name: 'llm_batch_size', type: 'INTEGER' },
      { name: 'llm_results_count', type: 'INTEGER' },
    ];

    for (const col of columnsToAdd) {
      if (!existingCols.has(col.name)) {
        await query(`ALTER TABLE news ADD COLUMN ${col.name} ${col.type}`);
        results.push(`Added column: ${col.name}`);
      } else {
        results.push(`Already exists: ${col.name}`);
      }
    }

    // Expand sentiment_source to VARCHAR(30)
    await query(`ALTER TABLE news ALTER COLUMN sentiment_source TYPE VARCHAR(30)`);
    results.push('Expanded sentiment_source to VARCHAR(30)');

    // Create llm_batches table
    await query(`
      CREATE TABLE IF NOT EXISTS llm_batches (
        id SERIAL PRIMARY KEY,
        started_at TIMESTAMP NOT NULL DEFAULT NOW(),
        finished_at TIMESTAMP,
        articles_count INTEGER NOT NULL,
        results_count INTEGER,
        tokens_used INTEGER,
        cost_usd DECIMAL(6,4),
        status VARCHAR(20) NOT NULL,
        error_type VARCHAR(30),
        error_message TEXT,
        raw_response_preview TEXT,
        duration_ms INTEGER,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `);
    results.push('Created table: llm_batches');

    // Create indexes
    await query(`CREATE INDEX IF NOT EXISTS idx_news_llm_error ON news(llm_error) WHERE llm_error IS NOT NULL`);
    results.push('Created index: idx_news_llm_error');

    await query(`CREATE INDEX IF NOT EXISTS idx_news_sentiment_source ON news(sentiment_source)`);
    results.push('Created index: idx_news_sentiment_source');

    await query(`CREATE INDEX IF NOT EXISTS idx_news_no_tags_wakeup ON news(id) WHERE sentiment_source = 'no-tags' AND (matched_tags IS NULL OR matched_tags = '{}')`);
    results.push('Created index: idx_news_no_tags_wakeup');

    await query(`CREATE INDEX IF NOT EXISTS idx_news_llm_attempts ON news(llm_attempts) WHERE llm_attempts > 0`);
    results.push('Created index: idx_news_llm_attempts');

    await query(`CREATE INDEX IF NOT EXISTS idx_llm_batches_status ON llm_batches(status)`);
    results.push('Created index: idx_llm_batches_status');

    res.json({ success: true, applied: results });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Migration endpoint — Article Enrichment v3.0 schema
app.post('/migrate-v3-enrichment', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== (CRON_SECRET_KEY)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const results: string[] = [];

    // news_tag_links: таблица + индексы теперь в schema.sql (§5d)
    // Оставляем только enrichment_version — это отдельная миграция
    await query(`ALTER TABLE news ADD COLUMN IF NOT EXISTS enrichment_version INTEGER DEFAULT 1`);
    results.push('Added column: news.enrichment_version');

    await query(`CREATE INDEX IF NOT EXISTS idx_news_enrichment_version ON news(enrichment_version)`);
    results.push('Created index: idx_news_enrichment_version');

    // news_sources: таблица + источники
    await query(`CREATE TABLE IF NOT EXISTS news_sources (
      id SERIAL PRIMARY KEY,
      name VARCHAR(50) NOT NULL UNIQUE,
      display_name VARCHAR(100) NOT NULL,
      type VARCHAR(20) NOT NULL,
      config JSONB DEFAULT '{}',
      enabled BOOLEAN DEFAULT true,
      last_fetch_at TIMESTAMP,
      last_error TEXT,
      last_error_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT NOW()
    )`);
    results.push('Created table: news_sources');

    // Migration: add last_error columns if table exists without them
    try {
      await query(`ALTER TABLE news_sources ADD COLUMN IF NOT EXISTS last_error TEXT`);
      await query(`ALTER TABLE news_sources ADD COLUMN IF NOT EXISTS last_error_at TIMESTAMP`);
    } catch (e: any) {
      // ignore
    }

    // Migrate RSS sources
    const { RSS_SOURCES } = await import('./services/rssSources');
    for (const s of RSS_SOURCES) {
      await query(`INSERT INTO news_sources (name, display_name, type, config, enabled)
        VALUES ($1, $2, 'rss', $3, true)
        ON CONFLICT (name) DO NOTHING`,
        [s.id, s.name, JSON.stringify({ url: s.url, lang: s.lang, category: s.category })]
      );
    }
    results.push(`Migrated ${RSS_SOURCES.length} RSS sources`);

    // Add Finnhub API source (API key через env FINNHUB_API_KEY)
    await query(`INSERT INTO news_sources (name, display_name, type, config, enabled)
      VALUES ('finnhub', 'Finnhub News', 'api_search', $1, true)
      ON CONFLICT (name) DO UPDATE SET config = $1`,
      [JSON.stringify({
        base_url: 'https://finnhub.io/api/v1',
        endpoint: '/company-news',
        rate_limit_rpm: 60,
        rate_limit_rpd: 300,
        schedule_minutes: 60
      })]
    );
    results.push('Added source: finnhub');

    // GIN index только для PostgreSQL (SQLite не поддерживает)
    const USE_SQLITE = process.env.USE_SQLITE === 'true';
    if (!USE_SQLITE) {
      await query(`CREATE INDEX IF NOT EXISTS idx_news_tag_impact_gin ON news USING GIN (tag_impact jsonb_path_ops)`);
      results.push('Created index: idx_news_tag_impact_gin (PostgreSQL only)');
    } else {
      results.push('Skipped GIN index (SQLite mode)');
    }

    res.json({ success: true, applied: results });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

import { getNewsSourceManager } from './services/newsSourceManager';

// ═══════════════════════════════════════════════════════════════════════════
// SSE — Real-time news stream (Server-Sent Events)
// ═══════════════════════════════════════════════════════════════════════════
app.get('/api/news/stream', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*'); // CORS for EventSource
  addSubscriber(res);
});

// ═══════════════════════════════════════════════════════════════════════════
// SSE — Sentiment Index stream
// ═══════════════════════════════════════════════════════════════════════════
app.get('/api/sentiment/stream', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  addSentimentSubscriber(res);
});

// ═══════════════════════════════════════════════════════════════════════════
// NEWS SEARCH — гибридный поиск по тегу (v2 news_tag_links + v1 tag_impact JSONB)
// ═══════════════════════════════════════════════════════════════════════════
app.get('/news/search', async (req, res) => {
  try {
    const tag = (req.query.tag as string)?.toLowerCase();
    const days = Math.min(parseInt(req.query.days as string) || 7, 90);
    const limit = Math.min(parseInt(req.query.limit as string) || 50, 100);

    if (!tag) {
      return res.status(400).json({ error: 'tag required' });
    }

    const articles = await query(`
      WITH combined AS (
        -- Новые статьи (v2, enrichment_version = 2) — из news_tag_links
        SELECT 
          n.id,
          n.title_ru,
          n.summary_ru,
          n.source,
          n.published_at,
          n.sentiment,
          n.sentiment_score,
          l.impact_score,
          l.impact_reasoning,
          CASE l.link_source
            WHEN 'llm_impact' THEN 0
            WHEN 'keyword'    THEN 1
            ELSE 2
          END as source_priority
        FROM news n
        JOIN news_tag_links l ON l.news_id = n.id
        WHERE l.tag_id = $1
          AND n.published_at > NOW() - INTERVAL '${days} days'

        UNION ALL

        -- Старые статьи (v1) — из tag_impact JSONB через GIN index
        SELECT 
          n.id,
          n.title_ru,
          n.summary_ru,
          n.source,
          n.published_at,
          n.sentiment,
          n.sentiment_score,
          (t->>'score')::int as impact_score,
          t->>'reasoning' as impact_reasoning,
          99 as source_priority
        FROM news n,
        LATERAL jsonb_array_elements(n.tag_impact) t
        WHERE n.tag_impact @> jsonb_build_array(jsonb_build_object('tag', $1))
          AND t->>'tag' = $1
          AND (n.enrichment_version IS NULL OR n.enrichment_version < 2)
          AND n.published_at > NOW() - INTERVAL '${days} days'
      )
      SELECT DISTINCT ON (id) *
      FROM combined
      ORDER BY id, source_priority, published_at DESC
      LIMIT $2
    `, [tag, limit]);

    res.json({ 
      tag, 
      days, 
      count: articles.rows.length,
      articles: articles.rows 
    });
  } catch (err: any) {
    console.error('[NewsSearch] Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// TEMP: Backfill: translate existing EN titles to RU via Kimi
app.get('/backfill-translate', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== (CRON_SECRET_KEY)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const { translateBatch } = await import('./services/translate');
    const { isGarbageText } = await import('./utils/translationGuard');

    // Find news with EN titles: либо title_ru NULL (после cleanup ТЗ-03 —
    // источник в title_original), либо EN-текст ещё лежит в title_ru
    // Use COALESCE: prefer title_original if available, else title_ru
    const result = await query(`
      SELECT id, COALESCE(NULLIF(title_original, ''), title_ru) as source_text, title_ru
      FROM news
      WHERE (title_ru IS NULL AND COALESCE(NULLIF(title_original, ''), '') ~ '[a-zA-Z]')
         OR (title_ru ~ '[a-zA-Z]' AND title_ru !~ '[а-яёА-ЯЁ]')
      LIMIT 50
    `);

    console.log(`[Backfill-Translate] Found ${result.rows.length} EN titles to translate`);

    let translated = 0;
    const details: { id: string; before: string; after: string }[] = [];

    for (const row of result.rows) {
      try {
        const sourceText = row.source_text || row.title_ru;
        console.log(`[Backfill-Translate] Translating: "${sourceText?.slice(0, 60)}..."`);

        const [newTitle] = await translateBatch([sourceText]);
        if (newTitle && newTitle !== sourceText && !isGarbageText(newTitle)) {
          await query(`UPDATE news SET title_ru = $1, title_original = $2 WHERE id = $3`, [newTitle, sourceText, row.id]);
          translated++;
          details.push({ id: row.id, before: sourceText.slice(0, 80), after: newTitle.slice(0, 80) });
          console.log(`[Backfill-Translate] ✓ "${newTitle?.slice(0, 60)}..."`);
        } else if (newTitle && newTitle !== sourceText) {
          console.log(`[Backfill-Translate] garbage rejected, skipping`);
        } else {
          console.log(`[Backfill-Translate] ✗ No change (API returned same text)`);
        }
      } catch (e: any) {
        console.log(`[Backfill-Translate] Skip: ${e.message?.slice(0, 80)}`);
      }
    }

    res.json({ scanned: result.rows.length, translated, samples: details.slice(0, 5) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// TEMP: Backfill: translate existing EN summaries to RU via Kimi
app.get('/backfill-summary', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== (CRON_SECRET_KEY)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const { translateBatch } = await import('./services/translate');
    const { isGarbageText } = await import('./utils/translationGuard');

    // Find news with EN or empty summary (but EN lang or EN title)
    const result = await query(`
      SELECT id, title_original, title_ru
      FROM news
      WHERE (summary_ru IS NULL OR TRIM(summary_ru) = '' OR summary_ru ~ '^[a-zA-Z]')
        AND (lang_original = 'en' OR title_ru ~ '[a-zA-Z]')
      LIMIT 50
    `);

    console.log(`[Backfill-Summary] Found ${result.rows.length} articles needing summary translation`);

    let translated = 0;
    const details: { id: string; title: string; summary: string }[] = [];

    for (const row of result.rows) {
      try {
        // Use title_original if EN, else title_ru to generate a summary
        const sourceText = row.title_original || row.title_ru;
        if (!sourceText || sourceText.length < 5) continue;

        // Create a summary from the title (translate if EN)
        const [translatedSummary] = await translateBatch([sourceText], undefined, 2000);
        if (translatedSummary && translatedSummary.length > 10 && !isGarbageText(translatedSummary, 2000)) {
          await query(`UPDATE news SET summary_ru = $1 WHERE id = $2`, [translatedSummary, row.id]);
          translated++;
          details.push({ id: row.id, title: row.title_ru?.slice(0, 60) || '', summary: translatedSummary.slice(0, 80) });
          console.log(`[Backfill-Summary] ✓ ${row.id.slice(0, 8)}...`);
        } else if (translatedSummary && translatedSummary.length > 10) {
          console.log(`[Backfill-Summary] garbage rejected, skipping`);
        }
      } catch (e: any) {
        console.log(`[Backfill-Summary] Skip: ${e.message?.slice(0, 80)}`);
      }
    }

    res.json({ scanned: result.rows.length, translated, samples: details.slice(0, 5) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// TEMP: Check env vars (safe — no secrets exposed)
// GET /debug-telegram — проверка статуса Telegram бота
app.get('/debug-telegram', async (req, res) => {
  try {
    const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
    if (!TG_TOKEN) {
      return res.json({ configured: false, error: 'TELEGRAM_BOT_TOKEN not set' });
    }
    const axios = await import('axios');
    const meResp = await axios.default.get(`https://api.telegram.org/bot${TG_TOKEN}/getMe`, { timeout: 15000 });
    const whResp = await axios.default.get(`https://api.telegram.org/bot${TG_TOKEN}/getWebhookInfo`, { timeout: 15000 });
    res.json({
      configured: true,
      bot: meResp.data.ok ? { username: meResp.data.result?.username, name: meResp.data.result?.first_name } : null,
      webhook: whResp.data.ok ? {
        url: whResp.data.result?.url,
        has_custom_certificate: whResp.data.result?.has_custom_certificate,
        pending_update_count: whResp.data.result?.pending_update_count,
        allowed_updates: whResp.data.result?.allowed_updates,
        last_error_date: whResp.data.result?.last_error_date,
        last_error_message: whResp.data.result?.last_error_message,
      } : null,
    });
  } catch (err: any) {
    res.json({ configured: false, error: err.message });
  }
});

// GET /debug-cron — статус cron (monitoring)
app.get('/debug-cron', async (req, res) => {
  try {
    // Last 5 cron runs
    const recentRuns = await query(
      `SELECT task_name, started_at, finished_at, articles_fetched, articles_saved, articles_merged, status, errors
       FROM cron_log ORDER BY started_at DESC LIMIT 5`
    );

    // Stats: last 24 hours
    const dayStats = await query(
      `SELECT COUNT(*) as total_runs,
              SUM(articles_saved) as total_saved,
              SUM(articles_merged) as total_merged,
              COUNT(*) FILTER (WHERE status = 'success') as success_count,
              COUNT(*) FILTER (WHERE status = 'warning') as warning_count
       FROM cron_log WHERE started_at > NOW() - INTERVAL '24 hours'`
    );

    // Is cron alive? (last run within 90 minutes for hourly digest schedule)
    const lastRun = await query(
      `SELECT started_at FROM cron_log ORDER BY started_at DESC LIMIT 1`
    );
    const isAlive = lastRun.rows.length > 0 &&
      (new Date().getTime() - new Date(lastRun.rows[0].started_at).getTime()) < 90 * 60 * 1000;

    res.json({
      cron_alive: isAlive,
      last_run: lastRun.rows[0]?.started_at || null,
      recent_runs: recentRuns.rows,
      last_24h: dayStats.rows[0],
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/debug-env', async (req, res) => {
  // ТЗ-217: провайдер-агностичный список из реестров (без хардкода имён)
  const { listAdapters } = await import('./services/llm/registry');
  const { listVoiceAdapters } = await import('./services/voice/registry');
  // Ключ по конвенции env: {ID}_API_KEY в верхнем регистре
  const envKeyFor = (id: string) => process.env[`${id.toUpperCase()}_API_KEY`];
  const llmProviders = listAdapters().map((a) => {
    const key = envKeyFor(a.id);
    return {
      id: a.id,
      key_set: a.isConfigured(),
      key_length: key ? key.length : 0,
      key_prefix: key ? key.slice(0, 12) + '...' : null,
      model: a.defaultModel(),
    };
  });
  const voiceProviders = listVoiceAdapters().map((a) => ({
    id: a.id,
    key_set: a.isConfigured(),
    model: a.ttsModel(),
  }));
  res.json({
    has_database_url: !!process.env.DATABASE_URL,
    database_url_prefix: process.env.DATABASE_URL ? process.env.DATABASE_URL.slice(0, 20) + '...' : null,
    use_sqlite: process.env.USE_SQLITE === 'true',
    providers: {
      llm: llmProviders,
      voice: voiceProviders,
    },
    cron_secret_set: !!CRON_SECRET_KEY,
    telegram_bot_set: !!process.env.TELEGRAM_BOT_TOKEN,
    telegram_bot_prefix: process.env.TELEGRAM_BOT_TOKEN ? process.env.TELEGRAM_BOT_TOKEN.split(':')[0] + ':...' : null,
    yookassa_shop_id_set: !!process.env.YOOKASSA_SHOP_ID,
    yookassa_secret_key_set: !!process.env.YOOKASSA_SECRET_KEY,
    yookassa_configured: !!(process.env.YOOKASSA_SHOP_ID && process.env.YOOKASSA_SECRET_KEY),
    frontend_url: process.env.FRONTEND_URL || 'https://pulse-frontend-jt53.onrender.com',
    node_env: process.env.NODE_ENV || 'development',
  });
});

// TEMP: Backfill sentiment for existing news — run LLM on last N articles
app.get('/backfill-sentiment', async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit as string) || 50, 100);
    // Get articles without sentiment_score (or all if force=true)
    const force = req.query.force === 'true';
    const articlesResult = await query(`
      SELECT id, title_ru, summary_ru, sentiment, sentiment_score
      FROM news
      ${force ? '' : 'WHERE sentiment_score IS NULL'}
      ORDER BY published_at DESC
      LIMIT $1
    `, [limit]);

    const articles = articlesResult.rows;
    if (articles.length === 0) {
      return res.json({ message: 'No articles to process', processed: 0 });
    }

    console.log(`[Backfill] Processing ${articles.length} articles...`);
    const startTime = Date.now();

    // Process in batches of 10 using unified batch (sentiment + tag_impact + is_political)
    const { analyzeUnifiedBatch } = await import('./services/smartTagMatcher');
    const results = await analyzeUnifiedBatch(
      articles.map(a => ({ title: a.title_ru || '', summary: a.summary_ru || '', tags: [] }))
    );

    // Update DB
    let updated = 0;
    for (let i = 0; i < articles.length; i++) {
      const article = articles[i];
      const result = results[i];
      if (!result) continue;

      await query(`
        UPDATE news
        SET sentiment = $1,
            sentiment_score = $2,
            sentiment_reasoning = $3,
            sentiment_source = 'llm',
            is_political = $5
        WHERE id = $4
      `, [result.sentiment, result.score, result.reasoning || null, article.id, result.is_political || false]);
      updated++;
    }

    const duration = Date.now() - startTime;
    console.log(`[Backfill] Done: ${updated}/${articles.length} updated in ${duration}ms`);

    res.json({
      processed: articles.length,
      updated,
      duration_ms: duration,
      sample: results.slice(0, 3).map((r, i) => ({
        title: articles[i].title_ru?.slice(0, 40),
        score: r.score,
        sentiment: r.sentiment,
        is_political: r.is_political,
        reasoning: r.reasoning?.slice(0, 60),
      })),
    });
  } catch (err: any) {
    console.error('[Backfill] Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// TEMP: Diagnostic endpoint — check DB health, cron locks, test insert
app.get('/debug-system', async (req, res) => {
  try {
    const lockResult = await query(`SELECT * FROM cron_locks WHERE job_name = 'rss-aggregator'`);
    const lock = lockResult.rows[0] || null;
    const newsCount = await query(`SELECT COUNT(*) as count FROM news`);
    const cronLog = await query(`SELECT * FROM cron_log ORDER BY started_at DESC LIMIT 3`);
    let testInsert = 'not_attempted';
    try {
      await query(`INSERT INTO news (id, title_original, title_ru, summary_ru, source, source_id, url, url_normalized, content_hash, all_sources, source_count, published_at, lang_original, sentiment, sentiment_score, sentiment_reasoning, sentiment_source, matched_tags, tag_impact) VALUES ('test-debug', 'Test', 'Тест', 'Тест', 'test', 'test', 'http://test', 'test', 'test-hash-debug', ARRAY['test'], 1, NOW(), 'ru', 'neutral', 0, NULL, 'keyword', ARRAY[]::text[], '{}') ON CONFLICT (content_hash) DO NOTHING`);
      testInsert = 'success';
      await query(`DELETE FROM news WHERE content_hash = 'test-hash-debug'`);
    } catch (e: any) { testInsert = `failed: ${e.message?.slice(0, 100)}`; }
    res.json({ database_url_present: !!process.env.DATABASE_URL, lock: lock ? { job_name: lock.job_name, locked_by: lock.locked_by?.slice(0, 30), locked_at: lock.locked_at, expires_at: lock.expires_at } : null, news_count: parseInt(newsCount.rows[0]?.count || '0'), cron_logs: cronLog.rows.map((r: any) => ({ id: r.id, task: r.task_name, started: r.started_at, status: r.status, fetched: r.articles_fetched, saved: r.articles_saved })), test_insert: testInsert });
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

// GET /debug/finnhub-errors — последние ошибки Finnhub
app.get('/debug/finnhub-errors', async (req, res) => {
  try {
    const result = await query(`SELECT last_error, last_error_at FROM news_sources WHERE name = 'finnhub'`);
    res.json(result.rows[0] || { last_error: null, last_error_at: null });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /debug/finnhub-tickers — сколько тикеров в портфелях (USA)
app.get('/debug/finnhub-tickers', async (req, res) => {
  try {
    const tagResult = await query(`
      SELECT DISTINCT
        t.tag_id,
        t.tag_name,
        t.enriched_data->>'ticker' as ticker,
        COUNT(p.user_id) as subscriber_count
      FROM user_defined_tags t
      JOIN portfolios p ON p.tag_id = t.tag_id
      WHERE t.enriched_data->>'ticker' IS NOT NULL
        AND LENGTH(t.enriched_data->>'ticker') > 0
        AND t.enriched_data->>'exchange' = 'USA'
      GROUP BY t.tag_id, t.tag_name, t.enriched_data->>'ticker'
      ORDER BY subscriber_count DESC
    `);
    res.json({
      total: tagResult.rows.length,
      top_12: tagResult.rows.slice(0, 12).map((r: any) => ({ tag_id: r.tag_id, tag_name: r.tag_name, ticker: r.ticker, subscribers: parseInt(r.subscriber_count) })),
      rare: tagResult.rows.slice(12).map((r: any) => ({ tag_id: r.tag_id, tag_name: r.tag_name, ticker: r.ticker, subscribers: parseInt(r.subscriber_count) })),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /debug-news-recent — все новости за последние N минут (для диагностики)
app.get('/debug-news-recent', async (req, res) => {
  try {
    const minutes = Math.min(parseInt(req.query.minutes as string) || 30, 120);
    // ВСЕ новости за последние N минут
    const allResult = await query(
      `SELECT id, title_ru, source, published_at, fetched_at, matched_tags, array_length(matched_tags, 1) as tag_count
       FROM news
       WHERE published_at > NOW() - INTERVAL '${minutes} minutes'
       ORDER BY published_at DESC
       LIMIT 50`
    );
    const withTags = allResult.rows.filter(r => r.tag_count > 0);
    const withoutTags = allResult.rows.filter(r => !r.tag_count);
    res.json({
      minutes,
      total: allResult.rows.length,
      with_tags: withTags.length,
      without_tags: withoutTags.length,
      articles: allResult.rows.map(r => ({
        published_at: r.published_at,
        title: r.title_ru?.slice(0, 60),
        source: r.source,
        tags: r.matched_tags || [],
        tag_count: r.tag_count || 0,
      })),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /debug-latest-reasoning — last 3 articles with full sentiment data
app.get('/debug-latest-reasoning', async (req, res) => {
  try {
    const { query } = await import('./config/db');
    const result = await query(`
      SELECT title_ru, source, sentiment, sentiment_score, sentiment_reasoning, 
             article_type, is_political, matched_tags, tag_impact, published_at
      FROM news
      ORDER BY published_at DESC
      LIMIT 3
    `);
    res.json({
      articles: (result.rows || []).map((r: any) => ({
        title: r.title_ru?.slice(0, 80),
        source: r.source,
        sentiment: r.sentiment,
        score: r.sentiment_score,
        article_type: r.article_type,
        is_political: r.is_political,
        published_at: r.published_at,
        tags: r.matched_tags || [],
        tag_impacts: r.tag_impact || [],
        reasoning: r.sentiment_reasoning,
        reasoning_preview: r.sentiment_reasoning ? r.sentiment_reasoning.slice(0, 200) + (r.sentiment_reasoning.length > 200 ? '...' : '') : '(empty)',
      })),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /debug-llm-raw — last LLM raw response and parse error
app.get('/debug-llm-raw', async (req, res) => {
  try {
    const { getLastLlmDebug } = await import('./services/smartTagMatcher');
    const debug = getLastLlmDebug();
    res.json(debug);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /debug-rss — detailed per-source RSS diagnostics
app.get('/debug-rss', async (req, res) => {
  try {
    const { RSS_SOURCES } = await import('./services/rssSources');
    const { getLastFetchStats } = await import('./services/rssFetcher');
    const { query } = await import('./config/db');

    // Source meta cache state
    const metaResult = await query(`SELECT source_id, last_fetched_at FROM rss_source_meta ORDER BY source_id`);
    const metaRows = metaResult.rows || [];

    // Latest article per source
    const latestResult = await query(`
      SELECT source_id, MAX(published_at) as latest, COUNT(*) as total
      FROM news
      GROUP BY source_id
    `);
    const latestMap: Record<string, { latest: string; total: string }> = {};
    for (const row of latestResult.rows || []) {
      latestMap[row.source_id] = { latest: row.latest, total: row.total };
    }

    // Build per-source report
    const sourceReport = RSS_SOURCES.map(s => {
      const meta = metaRows.find((m: any) => m.source_id === s.id);
      const latest = latestMap[s.id];
      return {
        id: s.id,
        name: s.name,
        url: s.url,
        lang: s.lang,
        last_fetched_at: meta?.last_fetched_at || null,
        latest_article: latest?.latest || null,
        article_count: latest ? parseInt(latest.total) : 0,
      };
    });

    // Last fetch stats (from most recent cron run)
    const fetchStats = getLastFetchStats();

    // Summary
    const okSources = fetchStats.filter(s => s.status === 'ok');
    const errorSources = fetchStats.filter(s => s.status !== 'ok');

    res.json({
      total_sources: RSS_SOURCES.length,
      meta_cache_entries: metaRows.length,
      source_report: sourceReport,
      last_fetch_stats: {
        timestamp: new Date().toISOString(),
        total_attempted: fetchStats.length,
        successful: okSources.length,
        failed: errorSources.length,
        total_articles_found: okSources.reduce((sum, s) => sum + s.items, 0),
        total_articles_kept: okSources.reduce((sum, s) => sum + s.kept, 0),
        per_source: fetchStats,
      },
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// TEMP: Cleanup duplicate news by content_hash (keep first, merge sources)
// ⚠️ Только для записей с заполненным content_hash (старые записи с NULL пропускаем)
app.get('/cleanup-content-dups', async (req, res) => {
  try {
    // Find duplicates by content_hash (исключаем NULL — они не дубликаты, а старые записи)
    const dups = await query(`
      SELECT content_hash, array_agg(id ORDER BY published_at) as ids,
             array_agg(source) as sources
      FROM news
      WHERE content_hash IS NOT NULL
      GROUP BY content_hash
      HAVING count(*) > 1
    `);

    let merged = 0;
    for (const row of dups.rows) {
      const ids: string[] = row.ids;
      const sources: string[] = [...new Set(row.sources as string[])]; // unique sources
      const keepId = ids[0]; // keep oldest
      const removeIds = ids.slice(1); // remove rest

      // Update kept record with merged sources
      await query(`UPDATE news SET all_sources = $1, source_count = $2 WHERE id = $3`,
        [sources, sources.length, keepId]);

      // Delete duplicates
      for (const removeId of removeIds) {
        await query(`DELETE FROM news WHERE id = $1`, [removeId]);
        merged++;
      }
    }

    res.json({ cleaned: merged, groups: dups.rows.length });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// CLEANUP: Reset stuck cron jobs
// ═══════════════════════════════════════════════════════════════════════════
app.post('/cron-cleanup', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  const expected = CRON_SECRET_KEY;
  if (secret !== expected) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const { query } = await import('./config/db');
    await query(`UPDATE cron_log SET status = 'stuck_reset', finished_at = NOW() WHERE status = 'running' AND started_at < NOW() - INTERVAL '10 minutes'`);
    res.json({ status: 'cleaned', message: 'Stuck cron jobs reset' });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// TRIGGER: Manual RSS fetch (protected by secret key)
// ═══════════════════════════════════════════════════════════════════════════
app.post('/trigger-rss', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  const expected = CRON_SECRET_KEY;
  if (secret !== expected) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  console.log('[Trigger] Manual RSS fetch started via NSM');
  nsm.run().catch((err: any) => console.error('[Trigger] NSM error:', err.message));
  res.json({ status: 'started', source: 'nsm', message: 'NSM is running in background. Check logs.' });
});

// ═══════════════════════════════════════════════════════════════════════════
// TRIGGER: NewsSourceManager (RSS + API adapters)
// ═══════════════════════════════════════════════════════════════════════════
// МОЖНО вызывать сразу — NSM lazy singleton, run() — async
const nsm = getNewsSourceManager();
app.get('/trigger/nsm', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== (CRON_SECRET_KEY)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  nsm.run().catch((e: any) => console.error('[NSM] trigger error:', e.message));
  res.json({ started: true });
});

// ═══════════════════════════════════════════════════════════════════════════
// TRIGGER: News Processor (Layer 1 + Layer 2)
// ═══════════════════════════════════════════════════════════════════════════
app.get('/trigger/process', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== (CRON_SECRET_KEY)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  import('./services/newsProcessor').then(({ processRawArticles }) => {
    processRawArticles().catch(e => console.error('[Process] trigger error:', e.message));
  });
  res.json({ started: true });
});

// ═══════════════════════════════════════════════════════════════════════════
// TRIGGER: Run subscription auto-renewals manually (production: cron at 09:00 UTC)
// ═══════════════════════════════════════════════════════════════════════════
app.get('/trigger/auto-renew', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== (CRON_SECRET_KEY)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  try {
    const result = await processAutoRenewals();
    res.json({ started: true, result });
  } catch (err: any) {
    console.error('[AutoRenew] trigger error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// TRIGGER: Wake up no-tags articles and re-run processor
// ═══════════════════════════════════════════════════════════════════════════
app.get('/trigger/wake-no-tags', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== (CRON_SECRET_KEY)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  try {
    const { wakeUpNoTagsArticles } = await import('./services/tagManager');
    const { processRawArticles } = await import('./services/newsProcessor');
    const woken = await wakeUpNoTagsArticles();
    // Run processor in background to pick up woken articles
    processRawArticles().catch(e => console.error('[WakeNoTags] processor error:', e.message));
    res.json({ started: true, woken });
    adminCacheInvalidate('llm-');
  } catch (err: any) {
    console.error('[WakeNoTags] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// TRIGGER: Advisor summaries precompute (ТЗ-182 Задача 6)
// Ручная проверка диспетчера слотов: опциональный ?hour= (0–23, МСК) —
// иначе текущий час МСК. Синхронный ответ с агрегатами прогона.
// ═══════════════════════════════════════════════════════════════════════════
app.get('/trigger/advisor-precompute', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== (CRON_SECRET_KEY)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  try {
    let hour: number | undefined = undefined;
    if (req.query.hour !== undefined) {
      const parsed = parseInt(req.query.hour as string);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 23) {
        return res.status(400).json({ error: 'invalid_hour', hint: 'hour must be 0..23 (MSK)' });
      }
      hour = parsed;
    }
    const result = await runAdvisorPrecompute(hour);
    res.json({ started: true, ...result });
  } catch (err: any) {
    console.error('[AdvisorSummaries] trigger error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// TRIGGER: Advisor task reminders (ТЗ-183 v6 Задача 6)
// Ручной прогон крона напоминаний. Синхронный ответ с агрегатами прогона.
// ═══════════════════════════════════════════════════════════════════════════
app.get('/trigger/advisor-task-reminders', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== (CRON_SECRET_KEY)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  try {
    const result = await runAdvisorTaskReminders();
    res.json({ started: true, ...result });
  } catch (err: any) {
    console.error('[AdvisorReminders] trigger error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// TRIGGER: Advisor weekly report (ТЗ-183 Задача 9)
// Ручной прогон модульного weekly по клиентам. Синхронный ответ с агрегатами.
// ═══════════════════════════════════════════════════════════════════════════
app.get('/trigger/advisor-weekly', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== (CRON_SECRET_KEY)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  try {
    const result = await runAdvisorWeekly();
    res.json({ started: true, ...result });
  } catch (err: any) {
    console.error('[AdvisorWeekly] trigger error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// TRIGGER: Recalculate keywords for all tags from enriched_data
// ═══════════════════════════════════════════════════════════════════════════
app.get('/trigger/recalculate-keywords', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== (CRON_SECRET_KEY)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  try {
    const { buildEnrichedKeywords } = await import('./services/tagManager');
    const result = await query(
      `SELECT tag_id, tag_name, enriched_data FROM user_defined_tags`,
      []
    );
    let updated = 0;
    for (const row of result.rows) {
      let enrichment = row.enriched_data;
      if (typeof enrichment === 'string') {
        try { enrichment = JSON.parse(enrichment); } catch { enrichment = null; }
      }
      const keywords = buildEnrichedKeywords(row.tag_id, enrichment);
      await query(
        `UPDATE user_defined_tags SET keywords = $1 WHERE tag_id = $2`,
        [keywords, row.tag_id]
      );
      updated++;
    }
    res.json({ started: true, updated });
  } catch (err: any) {
    console.error('[RecalculateKeywords] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// TRIGGER: Reprocess articles that contain a specific matched tag
// ═══════════════════════════════════════════════════════════════════════════
app.get('/trigger/reprocess-tag/:tagId', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== (CRON_SECRET_KEY)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  try {
    const tagId = req.params.tagId.toLowerCase();
    const { processRawArticles } = await import('./services/newsProcessor');
    // ТЗ-7.5: @> ARRAY[$1] — детерминированный GIN-план (idx_news_matched_tags_gin).
    const result = await query(
      `UPDATE news
       SET needs_translation = TRUE,
           sentiment_source = NULL,
           matched_tags = '{}',
           tag_impact = '[]'
       WHERE matched_tags @> ARRAY[$1]::text[]
       RETURNING id`,
      [tagId]
    );
    const count = result.rows.length;
    processRawArticles().catch(e => console.error('[ReprocessTag] processor error:', e.message));
    res.json({ started: true, tagId, count });
    adminCacheInvalidate('llm-');
    adminCacheInvalidate('admin-tags');
  } catch (err: any) {
    console.error('[ReprocessTag] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════

// TEMP: Test RSS fetch (no save, just fetch + count)
app.get('/test-rss', async (req, res) => {
  try {
    const { fetchAllRSS } = await import('./services/rssFetcher');
    const articles = await fetchAllRSS();
    const sorted = [...articles].sort((a, b) => b.publishedAt.getTime() - a.publishedAt.getTime());
    res.json({
      count: articles.length,
      sources: [...new Set(articles.map(a => a.sourceId))],
      newest: sorted.slice(0, 5).map(a => ({ title: a.title.slice(0, 60), source: a.sourceId, date: a.publishedAt?.toISOString() })),
      oldest: sorted.slice(-3).map(a => ({ title: a.title.slice(0, 60), source: a.sourceId, date: a.publishedAt?.toISOString() })),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// TEMP: Full NSM process with await (for debugging)
app.get('/test-process', async (req, res) => {
  try {
    const start = Date.now();
    const errors: string[] = [];
    const origError = console.error;
    console.error = (...args: any[]) => errors.push(args.map(a => String(a)).join(' '));
    await nsm.run();
    console.error = origError;
    const elapsed = Date.now() - start;
    const count = await query('SELECT COUNT(*) as c FROM news');
    res.json({ status: 'done', source: 'nsm', elapsed_ms: elapsed, news_count: parseInt(count.rows[0]?.c || '0'), errors: errors.slice(0, 20) });
  } catch (err: any) {
    res.status(500).json({ error: err.message, stack: err.stack });
  }
});

// TEMP: Debug DB schema + constraints
app.get('/debug-db', async (req, res) => {
  try {
    const columns = await query(`
      SELECT column_name, data_type
      FROM information_schema.columns
      WHERE table_name = 'news'
      ORDER BY ordinal_position
    `);
    const count = await query('SELECT COUNT(*) as c FROM news');
    // Check UNIQUE constraints on content_hash
    const constraints = await query(`
      SELECT tc.constraint_name, tc.constraint_type, kcu.column_name
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu
        ON tc.constraint_name = kcu.constraint_name
      WHERE tc.table_name = 'news' AND kcu.column_name = 'content_hash'
    `);
    // Check indexes on content_hash
    const indexes = await query(`
      SELECT indexname, indexdef
      FROM pg_indexes
      WHERE tablename = 'news' AND indexdef LIKE '%content_hash%'
    `);
    // Summary translation stats
    const summaryStats = await query(`
      SELECT
        COUNT(*) FILTER (WHERE summary_ru IS NULL OR TRIM(summary_ru) = '') as empty,
        COUNT(*) FILTER (WHERE summary_ru IS NOT NULL AND TRIM(summary_ru) != '') as filled,
        COUNT(*) FILTER (WHERE (summary_ru IS NULL OR TRIM(summary_ru) = '') AND lang_original = 'en') as en_empty,
        COUNT(*) FILTER (WHERE (summary_ru IS NULL OR TRIM(summary_ru) = '') AND lang_original = 'ru') as ru_empty
      FROM news
    `);
    // Date distribution
    const dateDist = await query(`
      SELECT
        COUNT(*) FILTER (WHERE published_at > NOW() - INTERVAL '7 days') as d7,
        COUNT(*) FILTER (WHERE published_at > NOW() - INTERVAL '14 days') as d14,
        COUNT(*) FILTER (WHERE published_at > NOW() - INTERVAL '30 days') as d30,
        COUNT(*) FILTER (WHERE published_at > NOW() - INTERVAL '90 days') as d90,
        MIN(published_at) as oldest,
        MAX(published_at) as newest
      FROM news
    `);
    // DB size
    const dbSize = await query(`SELECT pg_size_pretty(pg_database_size(current_database())) as size`);
    res.json({
      columns: columns.rows,
      news_count: parseInt(count.rows[0]?.c || '0'),
      content_hash_constraints: constraints.rows,
      content_hash_indexes: indexes.rows,
      summary_stats: summaryStats.rows[0],
      date_distribution: dateDist.rows[0],
      db_size: dbSize.rows[0]?.size,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});



// TEMP: Source stats — news count per source for today
app.get('/source-stats', async (req, res) => {
  try {
    const finamSources = [
      'finam_companies', 'finam_news', 'finam_forecasts', 'finam_world',
      'finam_analytics', 'finam_bonds_news', 'finam_bonds_comments'
    ];
    // Count per finam source today
    const todayCounts = await query(`
      SELECT source_id, COUNT(*) as count
      FROM news
      WHERE source_id = ANY($1)
        AND fetched_at > NOW() - INTERVAL '24 hours'
      GROUP BY source_id
      ORDER BY count DESC
    `, [finamSources]);
    // Total finam today
    const totalFinam = await query(`
      SELECT COUNT(*) as count
      FROM news
      WHERE source_id LIKE 'finam_%'
        AND fetched_at > NOW() - INTERVAL '24 hours'
    `);
    // Top 10 sources today (all)
    const topSources = await query(`
      SELECT source_id, COUNT(*) as count
      FROM news
      WHERE fetched_at > NOW() - INTERVAL '24 hours'
      GROUP BY source_id
      ORDER BY count DESC
      LIMIT 10
    `);
    // Total all sources today
    const totalToday = await query(`
      SELECT COUNT(*) as count
      FROM news
      WHERE fetched_at > NOW() - INTERVAL '24 hours'
    `);
    res.json({
      finam_today: parseInt(totalFinam.rows[0]?.count || '0'),
      finam_breakdown: todayCounts.rows,
      all_top_sources_today: topSources.rows,
      all_total_today: parseInt(totalToday.rows[0]?.count || '0'),
      date: new Date().toISOString(),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════════════════
// Sentiment Total — overall sentiment delta for ALL news (no tag filter)
// ═══════════════════════════════════════════════════════════════════════════
app.get('/sentiment-total', async (req, res) => {
  try {
    const days = parseInt(req.query.days as string) || 7;

    // Daily sentiment counts for ALL news
    const dailyResult = await query(`
      SELECT
        DATE(published_at) as day,
        sentiment,
        COUNT(*) as count
      FROM news
      WHERE published_at > NOW() - INTERVAL '${days} days'
        AND sentiment IS NOT NULL
      GROUP BY DATE(published_at), sentiment
      ORDER BY day
    `, []);

    // Build response: day -> {positive, negative, neutral, delta}
    const dailyMap: Record<string, {positive: number; negative: number; neutral: number; delta: number}> = {};
    for (const row of dailyResult.rows) {
      let dayKey = row.day;
      if (typeof dayKey === 'object' && dayKey !== null) {
        dayKey = new Date(dayKey).toISOString().split('T')[0];
      }
      if (!dailyMap[dayKey]) dailyMap[dayKey] = {positive: 0, negative: 0, neutral: 0, delta: 0};
      dailyMap[dayKey][row.sentiment as 'positive' | 'negative' | 'neutral'] += parseInt(row.count);
    }

    // Calculate delta and build array
    const daily: any[] = [];
    for (const [day, data] of Object.entries(dailyMap)) {
      data.delta = data.positive - data.negative;
      daily.push({day, ...data});
    }
    daily.sort((a, b) => a.day.localeCompare(b.day));

    // Totals
    const totalPos = daily.reduce((s, d) => s + d.positive, 0);
    const totalNeg = daily.reduce((s, d) => s + d.negative, 0);
    const totalNeu = daily.reduce((s, d) => s + d.neutral, 0);

    res.json({
      days,
      total: {positive: totalPos, negative: totalNeg, neutral: totalNeu, delta: totalPos - totalNeg},
      daily,
    });
  } catch (err: any) {
    console.error('[SentimentTotal] Error:', err.message);
    res.status(500).json({error: err.message});
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// Sentiment Stats — sentiment delta by day per tag (for analytics dashboard)
// ═══════════════════════════════════════════════════════════════════════════
app.get('/sentiment-stats', async (req, res) => {
  try {
    const userId = req.query.userId as string;
    const days = parseInt(req.query.days as string) || 7;
    if (!userId) {
      return res.status(400).json({ error: 'userId required' });
    }

    // 1. Get user's tags
    const tagsResult = await query(
      `SELECT tag_id, tag_name FROM portfolios WHERE user_id = $1`,
      [userId]
    );
    const tags = tagsResult.rows;
    if (tags.length === 0) {
      return res.json({ tags: [], daily: [], summary: {} });
    }

    const tagIds = tags.map((t: any) => t.tag_id);

    // 2. Daily sentiment counts per tag
    const dailyResult = await query(
      `SELECT
         DATE(published_at) as day,
         UNNEST(matched_tags) as tag,
         sentiment,
         COUNT(*) as count
       FROM news
       WHERE published_at > NOW() - INTERVAL '${days} days'
         AND matched_tags && $1
         AND sentiment IS NOT NULL
       GROUP BY DATE(published_at), UNNEST(matched_tags), sentiment
       ORDER BY day DESC, tag`,
      [tagIds]
    );

    // 3. Summary: total pos/neg/neutral per tag
    const summaryResult = await query(
      `SELECT
         UNNEST(matched_tags) as tag,
         sentiment,
         COUNT(*) as count
       FROM news
       WHERE published_at > NOW() - INTERVAL '${days} days'
         AND matched_tags && $1
         AND sentiment IS NOT NULL
       GROUP BY UNNEST(matched_tags), sentiment`,
      [tagIds]
    );

    // Build summary per tag
    const summary: Record<string, { positive: number; negative: number; neutral: number; total: number }> = {};
    for (const row of summaryResult.rows) {
      if (!tagIds.includes(row.tag)) continue;
      if (!summary[row.tag]) summary[row.tag] = { positive: 0, negative: 0, neutral: 0, total: 0 };
      summary[row.tag][row.sentiment as 'positive' | 'negative' | 'neutral'] += parseInt(row.count);
      summary[row.tag].total += parseInt(row.count);
    }

    // Build daily timeline
    const dailyMap: Record<string, Record<string, { positive: number; negative: number; neutral: number; delta: number }>> = {};
    for (const row of dailyResult.rows) {
      if (!tagIds.includes(row.tag)) continue;
      const day = row.day;
      const tag = row.tag;
      if (!dailyMap[day]) dailyMap[day] = {};
      if (!dailyMap[day][tag]) dailyMap[day][tag] = { positive: 0, negative: 0, neutral: 0, delta: 0 };
      dailyMap[day][tag][row.sentiment as 'positive' | 'negative' | 'neutral'] += parseInt(row.count);
    }
    // Calculate delta (positive - negative) for each day/tag
    const daily: any[] = [];
    for (const [day, tagsData] of Object.entries(dailyMap)) {
      for (const [tag, data] of Object.entries(tagsData)) {
        data.delta = data.positive - data.negative;
        daily.push({ day, tag, ...data });
      }
    }
    daily.sort((a, b) => b.day.localeCompare(a.day));

    res.json({
      tags: tags.map((t: any) => ({ id: t.tag_id, name: t.tag_name })),
      days,
      summary,
      daily,
    });
  } catch (err: any) {
    console.error('[SentimentStats] Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// OG / Deeplink render — HTML shell for Telegram/WhatsApp scrapers
// ═══════════════════════════════════════════════════════════════════════════

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ═══════════════════════════════════════════════════════════════════════════
// GET /q/:token — публичная страница цитаты из урока (ТЗ-237, этап 2)
// Server-render по паттерну /n/:slug. Постоянная ссылка (без сгорания);
// revoke = DELETE хайлайта владельцем. PII автора нет. escapeHtml — обязателен
// (exact_text — пользовательская строка, техлид-ревью). Inline-JS нет
// (будущий CSP enforce, ТЗ-188).
// ═══════════════════════════════════════════════════════════════════════════
const SHARE_TOKEN_RE_Q = /^[a-f0-9]{48}$/;
app.get('/q/:token', async (req, res) => {
  const escapeHtmlQ = (v: unknown) =>
    String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  try {
    if (!(await checkRateLimit(req, res, ogRenderLimiter))) return;
    const token = String(req.params.token || '');
    const frontendUrl = process.env.FRONTEND_URL || 'https://pulse.inside-trade.ru';

    const notFound = (msg: string) => {
      res.status(404).setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(`<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtmlQ(msg)} — PULSE</title></head>
<body style="background:#060606;color:#9CA3AF;font-family:Inter,system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0">
<div style="text-align:center"><p>${escapeHtmlQ(msg)}</p><a href="${frontendUrl}" style="color:#00D4FF">На главную PULSE</a></div></body></html>`);
    };

    if (!SHARE_TOKEN_RE_Q.test(token)) return notFound('Цитата не найдена');

    const { getSharePageData } = await import('./services/education/highlights');
    const data = await getSharePageData(token);
    if (!data) return notFound('Цитата удалена автором');

    const { ogImageFromCover } = await import('./utils/ogMeta');
    const quoteShort = data.exact_text.length > 80 ? `${data.exact_text.slice(0, 80)}…` : data.exact_text;
    const ogImgPath = ogImageFromCover(data.course_cover);
    const ogImage = ogImgPath.startsWith('http') ? ogImgPath : frontendUrl + ogImgPath;
    const canonical = `${frontendUrl}/q/${token}`;
    const quoteLong = data.exact_text.length > 300 ? `${data.exact_text.slice(0, 300)}…` : data.exact_text;

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtmlQ(quoteShort)} — ${escapeHtmlQ(data.course_title)} · PULSE</title>
  <meta name="description" content="Цитата из курса «${escapeHtmlQ(data.course_title)}» на платформе PULSE">
  <link rel="canonical" href="${canonical}">
  <meta property="og:title" content="${escapeHtmlQ(quoteShort)}">
  <meta property="og:description" content="Курс «${escapeHtmlQ(data.course_title)}» · PULSE">
  <meta property="og:type" content="article">
  <meta property="og:url" content="${canonical}">
  <meta property="og:site_name" content="PULSE">
  ${ogImage ? `<meta property="og:image" content="${escapeHtmlQ(ogImage)}">` : ''}
  <meta name="twitter:card" content="summary_large_image">
</head>
<body style="background:#060606;color:#FFFFFF;font-family:Inter,system-ui,-apple-system,sans-serif;margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px">
  <div style="max-width:560px;width:100%">
    <div style="font:700 22px Inter;line-height:1.45;color:#FFFFFF">
      <span style="color:#00D4FF;font-size:34px;line-height:0;vertical-align:-8px">&laquo;</span>${escapeHtmlQ(quoteLong)}<span style="color:#00D4FF;font-size:34px;line-height:0;vertical-align:-12px">&raquo;</span>
    </div>
    <div style="margin-top:18px;padding-top:14px;border-top:1px solid #222222;font:400 13px Inter;color:#9CA3AF">
      Курс <span style="color:#00D4FF;font-weight:700;text-transform:uppercase;letter-spacing:.06em">${escapeHtmlQ(data.course_title)}</span> · PULSE
    </div>
    <div style="margin-top:26px;display:flex;gap:12px;flex-wrap:wrap">
      <a href="${frontendUrl}/education/${escapeHtmlQ(data.course_slug)}" style="background:#00D4FF;color:#060606;border-radius:999px;font:600 14px Inter;padding:12px 22px;text-decoration:none">Читать курс</a>
      <a href="${frontendUrl}/education/lesson/${escapeHtmlQ(data.lesson_id)}?hl=${escapeHtmlQ(data.highlight_id)}" style="border:1px solid #222222;color:#9CA3AF;border-radius:999px;font:600 14px Inter;padding:12px 22px;text-decoration:none">Открыть в уроке &rarr;</a>
    </div>
  </div>
</body>
</html>`);
  } catch (err: any) {
    console.error('[QuotePage] error:', err.message);
    res.status(500).send('Internal error');
  }
});

app.get('/n/:slug', async (req, res) => {
  try {
    const { slug } = req.params;
    const result = await query(
      `SELECT id, title_ru, title_original, summary_ru, summary_original,
              source, published_at, sentiment, sentiment_score, url, slug
       FROM news WHERE slug = $1`,
      [slug]
    );

    if (result.rows.length === 0) {
      return res.status(404).send('<html><body>Not found</body></html>');
    }

    const a = result.rows[0];
    const title = a.title_ru || a.title_original || 'PULSE News';
    const desc = (a.summary_ru || a.summary_original || '').substring(0, 300);
    const pubDate = a.published_at ? new Date(a.published_at).toISOString() : '';
    const modDate = pubDate;
    const frontendUrl = process.env.FRONTEND_URL || 'https://pulse.inside-trade.ru';
    const canonical = `${frontendUrl}/news/${a.slug}`;
    const ogImage = `${frontendUrl}/og-default.png`;

    const jsonLd = JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'NewsArticle',
      headline: title,
      description: desc,
      url: canonical,
      image: ogImage,
      datePublished: pubDate,
      dateModified: modDate,
      author: { '@type': 'Organization', name: a.source || 'PULSE' },
      publisher: {
        '@type': 'Organization',
        name: 'PULSE',
        logo: { '@type': 'ImageObject', url: `${frontendUrl}/logo.png` }
      },
      mainEntityOfPage: { '@type': 'WebPage', '@id': canonical }
    });

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <meta name="description" content="${escapeHtml(desc)}">
  <link rel="canonical" href="${canonical}">
  <meta property="og:title" content="${escapeHtml(title)}">
  <meta property="og:description" content="${escapeHtml(desc)}">
  <meta property="og:url" content="${canonical}">
  <meta property="og:type" content="article">
  <meta property="og:site_name" content="PULSE">
  <meta property="og:image" content="${ogImage}">
  <meta property="og:locale" content="ru_RU">
  <meta property="article:published_time" content="${pubDate}">
  <meta property="article:modified_time" content="${modDate}">
  <meta property="article:author" content="${escapeHtml(a.source || 'PULSE')}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${escapeHtml(title)}">
  <meta name="twitter:description" content="${escapeHtml(desc)}">
  <meta name="twitter:image" content="${ogImage}">
  <script type="application/ld+json">${jsonLd}</script>
  <style>body{font-family:system-ui,sans-serif;max-width:720px;margin:0 auto;padding:24px;color:#333;line-height:1.6}a{color:#2563eb;text-decoration:none}</style>
</head>
<body>
  <nav style="margin-bottom:24px">
    <a href="${frontendUrl}/">PULSE</a> / <a href="${frontendUrl}/feed">Новости</a>
  </nav>
  <article>
    <h1>${escapeHtml(title)}</h1>
    <p style="color:#666;font-size:14px">
      ${escapeHtml(a.source || '')} · ${pubDate ? new Date(pubDate).toLocaleDateString('ru-RU') : ''}
    </p>
    <p>${escapeHtml(desc)}</p>
    <p><a href="${canonical}">Открыть в PULSE →</a></p>
  </article>
  <footer style="margin-top:48px;padding-top:24px;border-top:1px solid #eee;color:#999;font-size:12px">
    <p>PULSE — инвестиционные новости в реальном времени</p>
    <p><a href="${frontendUrl}">pulse.inside-trade.ru</a></p>
  </footer>
</body>
</html>`);
  } catch (err: any) {
    console.error('[OG] Error:', err.message);
    res.status(500).send('Server error');
  }
});

// Sitemap — SEO discovery for news articles
app.get('/sitemap.xml', async (req, res) => {
  try {
    const frontendUrl = process.env.FRONTEND_URL || 'https://pulse.inside-trade.ru';
    const dateFilter = USE_SQLITE
      ? "published_at > datetime('now', '-30 days')"
      : "published_at > NOW() - INTERVAL '30 days'";
    const result = await query(
      `SELECT slug, published_at FROM news
       WHERE ${dateFilter}
       AND slug IS NOT NULL
       ORDER BY published_at DESC
       LIMIT 5000`
    );

    const urls = result.rows.map((row: any) => {
      const lastmod = new Date(row.published_at).toISOString().split('T')[0];
      return `  <url>\n    <loc>${frontendUrl}/news/${row.slug}</loc>\n    <lastmod>${lastmod}</lastmod>\n    <changefreq>never</changefreq>\n    <priority>0.8</priority>\n  </url>`;
    }).join('\n');

    const sitemap = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>`;

    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.send(sitemap);
  } catch (err: any) {
    console.error('[Sitemap] Error:', err.message);
    res.status(500).send('Server error');
  }
});

// robots.txt — allow indexing news pages, disallow private/admin routes
app.get('/robots.txt', (req, res) => {
  const frontendUrl = process.env.FRONTEND_URL || 'https://pulse.inside-trade.ru';
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.send(`User-agent: *
Allow: /news/
Allow: /n/
Disallow: /api/
Disallow: /admin/
Disallow: /debug/
Disallow: /feed
Disallow: /profile
Disallow: /payment/

Sitemap: ${frontendUrl}/sitemap.xml
`);
});

// API Routes — все эндпоинты начинаются с /api/
// ═══════════════════════════════════════════════════════════════════════════
// Лимитеры для восстановления пароля (сначала — специфичные, потом общий authLimiter)
app.use('/api/auth/forgot-password', forgotPasswordLimiter); // 3/час на email
app.use('/api/auth/verify-code', passwordResetFlowLimiter);
app.use('/api/auth/reset-password', passwordResetFlowLimiter);
app.use('/api/auth', authLimiter, authRoutes);  // Строгий лимит (15/15min) — защита от брутфорса
app.use('/api/news', newsRoutes);       // GET /api/news, /api/news/:tag (должен быть первым, т.к. содержит публичные маршруты)
app.use('/api/hub', hubRoutes);         // ТЗ-295: хаб экспертов — лента TG-постов (только авторизованным)
app.use('/api/news', factCheckRoutes);  // POST/GET /api/news/:id/fact-check
app.use('/api/fact-check', factCheckRequestsRoutes); // Ad-hoc фактчекинг (TZ_FACTCHECK_PAGE v1.3)
app.use('/api/market', marketPublicRoutes); // Public market data: /api/market/news-chart (TZ-3)
app.use('/api/hedge-fund', hedgeFundReportsRoutes); // ТЗ-284: отчёты/сессии терминала «ИИ хедж-фонд»
app.use('/api/market', marketDialogRoutes); // GET /api/market/market-dialog — диалог сводки host+guest (ТЗ-57)
app.use('/api/public', publicStatsRoutes); // GET /api/public/efficiency — публичный «Объём информации» (ТЗ-56)
app.use('/api/news_heatmap', newsHeatmapRoutes); // News heatmap (TZ 11.11)
app.use('/api/calendar', calendarRoutes); // Public investor calendar
app.use('/api/reports', reportsRoutes);   // ТЗ-191: weekly report page API (apiLimiter применится автоматически)
app.use('/api/payment', paymentRoutes); // POST /api/payment/create, /confirm
app.use('/api/plans', plansRoutes);     // GET /api/plans
app.use('/api/education', educationRoutes); // ТЗ-100 Задача 2: витрина LMS (apiLimiter применится автоматически)
app.use('/api/promo/validate', promoValidateLimiter, promoRoutes); // GET /api/promo/validate
app.use('/api/features', featuresRoutes); // GET /api/features
app.use('/api/radio', radioRoutes);   // POST /api/radio/tts, GET /api/radio/config (ТЗ-42)
app.use('/api/user', userRoutes);       // GET/POST/DELETE /api/user/tags
app.use('/api/user/mcp-tokens', mcpTokensRoutes); // ТЗ-183 Задача 2: MCP-токены ЛК (authMiddleware внутри)
mountMcp(app); // ТЗ-183 Задача 1: POST/GET/DELETE /mcp — MCP Streamable HTTP (свои лимитеры)
app.use('/api/user', globalSummaryRoutes); // GET /api/user/summary-global
app.use('/api/user', notificationsRouter); // Notification matrix (GET/PUT /notification-matrix, quiet-hours)
// ТЗ-182 Задача 2: клиентские портфели. Гейтинг — auth + энтитлмент multi_portfolio
// (403 feature_not_available при отсутствии фичи в тарифе, включая админа без неё).
app.use('/api/advisor', authMiddleware, requireFeature('multi_portfolio'), advisorRoutes);
app.use('/api/club', authMiddleware, clubRoutes); // TZ-197-club: закрытый TG-канал «Клуб» (статус/invite/leave)
app.use('/api/translate', translateRoutes);
app.use('/api/webhook', webhookLimiter, webhookRoutes); // Высокий лимит для YuKassa
app.use('/api/admin/timemachine', timemachineLimiter, adminTimemachineRoutes); // ТЗ-278: TimeMachine (память, свой лимитер)
app.use('/api/market-map', timemachineLimiter, marketMapRoutes); // ТЗ-284: «Где активность» (тот же лимитер, без исключений)
app.use('/api/admin', adminLimiter, adminRoutes);     // GET /api/admin/users, /stats
app.use('/api/admin', adminLimiter, adminMetricsRoutes); // GET /api/admin/metrics?section=...
app.use('/api/admin/radio/mp3-cache', adminLimiter, adminRadioCacheRoutes); // ТЗ-65: dashboard MP3-кеша (stats/history/top-keys/clear/prewarm)
app.use('/api/admin/education', adminLimiter, adminEducationRoutes); // ТЗ-101: LMS «Образование» (все методы за adminMiddleware)
app.use('/api/admin/llm', adminLimiter, adminLlmRoutes); // ТЗ-217: LLM-провайдеры (adminMiddleware внутри)
app.use('/api/admin/mcp', adminLimiter, adminMcpRoutes); // ТЗ-185: таба «МСП» — реестр токенов + отзыв (adminMiddleware внутри)
app.use('/api/admin', adminLimiter, adminFactCheckingRoutes); // ТЗ-207: таба «Фактчекинг» — stats/list/detail сессий (adminMiddleware внутри)
app.use('/api/admin', adminLimiter, adminTgChannelsRoutes); // ТЗ-184: таба «TG-каналы» — инжест через RSS (adminMiddleware внутри, посты не удаляются)
app.use('/api/admin', adminLimiter, adminOpinionChannelsRoutes); // ТЗ-294: таба «TG-мнения» — контур мнений в БД pulse_opinions (adminMiddleware внутри, посты не удаляются)
// ТЗ-118: dual mount. Legacy-префикс '/admin' удалить в Задаче 3.
app.use(['/admin', '/api/admin'], adminLegacyRoutes); // legacy admin UI endpoints (moved from index.ts)

// ═══════════════════════════════════════════════════════════════════════════
// GET /api/tags/search — поиск тегов по enriched-полям (substring, ILIKE)
// ═══════════════════════════════════════════════════════════════════════════
app.get('/api/tags/search', async (req, res) => {
  try {
    const q = (req.query.q as string)?.trim();

    if (!q || q.length < 3) {
      return res.status(400).json({ error: 'Search query must be at least 3 characters' });
    }
    if (q.length > 50) {
      return res.status(400).json({ error: 'Search query must not exceed 50 characters' });
    }

    const result = await query(
      `SELECT
        tag_id,
        tag_name,
        tag_type,
        enriched_data->>'ticker' as ticker
      FROM user_defined_tags
      WHERE
        tag_name ILIKE '%' || $1 || '%'
        OR enriched_data->>'ticker' ILIKE '%' || $1 || '%'
        OR enriched_data->>'exchange' ILIKE '%' || $1 || '%'
        OR enriched_data->>'trend' ILIKE '%' || $1 || '%'
        OR enriched_data->>'sector' ILIKE '%' || $1 || '%'
        OR enriched_data->>'isin' ILIKE '%' || $1 || '%'
        OR EXISTS (
          SELECT 1 FROM unnest(keywords) k
          WHERE k ILIKE '%' || $1 || '%'
        )
        OR EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(
            COALESCE(enriched_data->'synonyms_en', '[]'::jsonb)
          ) s WHERE s ILIKE '%' || $1 || '%'
        )
        OR EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(
            COALESCE(enriched_data->'synonyms_ru', '[]'::jsonb)
          ) s WHERE s ILIKE '%' || $1 || '%'
        )
        OR EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(
            COALESCE(enriched_data->'key_products', '[]'::jsonb)
          ) s WHERE s ILIKE '%' || $1 || '%'
        )
        OR EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(
            COALESCE(enriched_data->'related_entities', '[]'::jsonb)
          ) s WHERE s ILIKE '%' || $1 || '%'
        )
        OR EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(
            COALESCE(enriched_data->'sectors', '[]'::jsonb)
          ) s WHERE s ILIKE '%' || $1 || '%'
        )
        OR EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(
            COALESCE(enriched_data->'trends', '[]'::jsonb)
          ) s WHERE s ILIKE '%' || $1 || '%'
        )
        OR EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(
            COALESCE(enriched_data->'geo_countries', '[]'::jsonb)
          ) s WHERE s ILIKE '%' || $1 || '%'
        )
        OR EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(
            COALESCE(enriched_data->'geo_regions', '[]'::jsonb)
          ) s WHERE s ILIKE '%' || $1 || '%'
        )
        OR EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(
            COALESCE(enriched_data->'geo_cities', '[]'::jsonb)
          ) s WHERE s ILIKE '%' || $1 || '%'
        )
      LIMIT 10`,
      [q]
    );

    res.json({
      tags: result.rows,
      total: result.rows.length,
    });
  } catch (err: any) {
    console.error('[Tags] Search error:', err.message);
    res.status(500).json({ error: 'Search failed' });
  }
});

app.use('/api/sentiment', sentimentRoutes); // Sentiment Index
app.use('/api/app', appRoutes);            // App version / update info
app.use('/api/broker-keys', brokerKeysRouter); // Broker API keys management
app.use('/api/portfolio', portfolioRouter);    // Broker portfolios, summary, recommended tags

// ═══════════════════════════════════════════════════════════════════════════
// Page view events
// ═══════════════════════════════════════════════════════════════════════════
app.post('/api/events/page-view', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const { page } = req.body;
    if (page === 'plans') {
      logPageViewPlans(req.user!.userId).catch(() => {});
    } else if (page === 'portfolio') {
      logPageViewPortfolio(req.user!.userId).catch(() => {});
    } else if (page === 'cascades') {
      // ТЗ-123: view-событие в общий пайплайн алертов
      logCascadesViewed(req.user!.userId).catch(() => {});
    } else if (page === 'weekly-report') {
      logWeeklyReportViewed(req.user!.userId).catch(() => {});
    } else if (page === 'feed') {
      // ТЗ-122: трекинг открытия ленты для визуализации потока действий
      logPageViewFeed(req.user!.userId).catch(() => {});
    }
    res.json({ success: true });
  } catch (err: any) {
    console.error('[PageView] Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// Button click events
// ═══════════════════════════════════════════════════════════════════════════
app.post('/api/events/click', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const { button } = req.body;

    if (!button) {
      return res.status(400).json({ error: 'button required' });
    }

    if (button === 'add_portfolio') {
      logPortfolioAddClicked(req.user!.userId).catch(() => {});
    }

    res.json({ success: true });
  } catch (err: any) {
    console.error('[ClickEvent] Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// Telegram Bot — generate secure link for connecting account
// ═══════════════════════════════════════════════════════════════════════════
app.get('/api/telegram/link', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;

    // Check subscription
    const active = await getUserSubscriptionActive(userId);
    if (active === null) {
      return res.status(404).json({ error: 'User not found' });
    }
    if (!active) {
      return res.status(403).json({ error: 'Premium subscription required' });
    }

    // Generate secure token
    const linkToken = generateLinkToken(userId);
    const botUsername = 'Insidepulse_bot';
    const deepLink = `https://t.me/${botUsername}?start=${userId}:${linkToken}`;

    console.log(`[Telegram Link] Generated link for user ${userId}`);
    res.json({
      deepLink,
      botUsername,
      expiresIn: '24h',
    });
  } catch (err: any) {
    console.error('[Telegram Link] Error:', err.message, err.stack);
    res.status(500).json({ error: 'Failed to generate link: ' + err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// Telegram Login Widget — callback endpoint
// ═══════════════════════════════════════════════════════════════════════════
app.post('/api/auth/telegram', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;

    // ── 1. Check Premium ──
    const active = await getUserSubscriptionActive(userId);
    if (active === null) {
      return res.status(404).json({ error: 'User not found' });
    }
    if (!active) {
      return res.status(403).json({ error: 'Premium subscription required' });
    }

    // ── 2. Extract Telegram data ──
    const { id, hash, auth_date, first_name, username, last_name, photo_url } = req.body;
    if (!id || !hash || !auth_date) {
      return res.status(400).json({ error: 'Missing Telegram auth data' });
    }

    const chatId = id.toString();

    // ── 3. Verify hash (Telegram Login Widget signature) ──
    const botToken = process.env.TELEGRAM_BOT_TOKEN || '';
    if (!botToken) {
      return res.status(500).json({ error: 'Telegram bot token not configured' });
    }

    const authFields: Record<string, string | number | undefined> = {
      id,
      first_name,
      last_name,
      username,
      photo_url,
      auth_date,
    };

    const dataCheckArr: string[] = [];
    const keys = Object.keys(authFields).sort();
    for (const key of keys) {
      const value = authFields[key];
      if (value !== undefined && value !== null && value !== '') {
        dataCheckArr.push(`${key}=${value}`);
      }
    }
    const dataCheckString = dataCheckArr.join('\n');

    // Login Widget / OAuth widget use SHA256(bot_token) as the HMAC key.
    // (WebAppData HMAC is only for Telegram Mini Apps.)
    const secretKey = crypto.createHash('sha256').update(botToken).digest();
    const expectedHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

    try {
      const hashBuf = Buffer.from(hash, 'hex');
      const expectedBuf = Buffer.from(expectedHash, 'hex');
      if (!crypto.timingSafeEqual(hashBuf, expectedBuf)) {
        return res.status(403).json({ error: 'Invalid Telegram auth signature' });
      }
    } catch {
      return res.status(403).json({ error: 'Invalid hash format' });
    }

    // ── 4. Check auth_date freshness (max 24h) ──
    const authDateMs = parseInt(auth_date) * 1000;
    if (Date.now() - authDateMs > 24 * 60 * 60 * 1000) {
      return res.status(403).json({ error: 'Auth data expired' });
    }

    // ── 5. Save channel ──
    if (USE_SQLITE) {
      await query(
        `INSERT OR REPLACE INTO user_channels (id, user_id, channel, target, is_active)
         VALUES ($1, $2, 'telegram', $3, 1)`,
        [crypto.randomUUID(), userId, chatId]
      );
    } else {
      await query(
        `INSERT INTO user_channels (id, user_id, channel, target, is_active)
         VALUES ($1, $2, 'telegram', $3, TRUE)
         ON CONFLICT (user_id, channel) DO UPDATE SET target = $3, is_active = TRUE`,
        [crypto.randomUUID(), userId, chatId]
      );
    }

    // ── 6. Enable digest in matrix ──
    await setDigestEnabled(userId, 'telegram', true);

    console.log(`[Telegram Widget] User ${userId} linked to TG ${chatId}`);
    res.json({ success: true, chatId });
  } catch (err: any) {
    console.error('[Telegram Widget] Error:', err.message);
    res.status(500).json({ error: 'Failed to link Telegram account' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// Telegram Bot Config — public bot info for frontend OAuth
// ═══════════════════════════════════════════════════════════════════════════
app.get('/api/telegram/config', async (req, res) => {
  try {
    const botToken = process.env.TELEGRAM_BOT_TOKEN || '';
    if (!botToken) {
      return res.status(500).json({ error: 'Telegram bot not configured' });
    }

    const botId = botToken.split(':')[0];
    if (!botId || isNaN(parseInt(botId))) {
      return res.status(500).json({ error: 'Invalid bot token format' });
    }

    res.json({
      botId: parseInt(botId),
      botUsername: 'Insidepulse_bot',
    });
  } catch (err: any) {
    console.error('[Telegram Config] Error:', err.message);
    res.status(500).json({ error: 'Failed to get telegram config' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// Debug: validate Telegram chat/channel
// ═══════════════════════════════════════════════════════════════════════════
app.get('/api/debug/telegram-channel/:chatId', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const chatId = req.params.chatId;
    const botToken = process.env.TELEGRAM_BOT_TOKEN || '';
    if (!botToken) {
      return res.status(500).json({ error: 'Telegram bot not configured' });
    }

    const { data } = await axios.get(`https://api.telegram.org/bot${botToken}/getChat`, {
      params: { chat_id: chatId },
    });

    res.json({
      valid: true,
      chat: {
        id: data.result.id,
        type: data.result.type,
        username: data.result.username,
        title: data.result.title,
      },
    });
  } catch (error: any) {
    const code = error.response?.data?.error_code;
    const description = error.response?.data?.description;
    if (code === 400 || code === 403) {
      return res.json({
        valid: false,
        error: description,
        suggestion: 'Channel should be deactivated',
      });
    }
    res.status(500).json({ error: error.message });
  }
});

// TEMP: Backfill matched_tags for existing articles without tags
app.get('/backfill-tags', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== (CRON_SECRET_KEY)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const { smartMatchTags } = await import('./services/smartTagMatcher');

    // Find articles without matched_tags
    const articles = await query(
      `SELECT id, title_ru, title_original, summary_ru, summary_original FROM news
       WHERE matched_tags IS NULL OR array_length(matched_tags, 1) IS NULL
       LIMIT 200`
    );

    let updated = 0;
    for (const row of articles.rows) {
      // ТЗ-274: до перевода title_ru/summary_ru = NULL (smartMatchTags падает на .slice) — берём оригинал
      const matchTitle = row.title_ru || row.title_original || ''
      const matchSummary = row.summary_ru || row.summary_original || ''
      const tags = matchTitle ? await smartMatchTags(matchTitle, matchSummary) : []
      if (tags.length > 0) {
        // ТЗ-274: slug атомарно с тегами (как в News Processor), существующий slug не перезаписываем
        await query(
          `UPDATE news SET matched_tags = $1, slug = COALESCE(news.slug, $2) WHERE id = $3`,
          [tags, slugify(row.title_original || row.title_ru || 'news', row.id), row.id]
        );
        updated++;
      }
    }

    res.json({ processed: articles.rows.length, updated_with_tags: updated });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// TEMP: Quick tag distribution query
app.get('/quick-tags', async (req, res) => {
  try {
    const result = await query(`
      SELECT matched_tags, COUNT(*) as c
      FROM news
      WHERE matched_tags IS NOT NULL AND array_length(matched_tags, 1) > 0
      GROUP BY matched_tags
      ORDER BY c DESC
      LIMIT 30
    `);
    res.json({ tags: result.rows });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// TEMP: Cleanup news — keep only 50 latest
app.get('/cleanup-news', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== (CRON_SECRET_KEY)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    // Count before
    const before = await query('SELECT COUNT(*) as c FROM news');
    const beforeCount = parseInt(before.rows[0]?.c || '0');

    // Keep 50 latest by published_at
    await query(`
      DELETE FROM news
      WHERE id NOT IN (
        SELECT id FROM news
        ORDER BY published_at DESC
        LIMIT 50
      )
    `);

    // Clean up orphaned reads
    await query(`
      DELETE FROM user_news_reads
      WHERE news_id NOT IN (SELECT id FROM news)
    `);

    // Clean caches
    await query(`DELETE FROM translation_cache`);
    await query(`DELETE FROM smart_tag_cache`);

    // Count after
    const after = await query('SELECT COUNT(*) as c FROM news');
    const afterCount = parseInt(after.rows[0]?.c || '0');

    res.json({
      before: beforeCount,
      after: afterCount,
      deleted: beforeCount - afterCount,
      message: 'Kept 50 latest news, cleaned caches and orphaned reads',
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /all-tags — ALL tags from user portfolios + user_defined_tags
app.get('/all-tags', async (req, res) => {
  try {
    // Get all unique tag_names from portfolios (where users actually add tags)
    const portfolioTagsResult = await query(`
      SELECT DISTINCT tag_name, tag_id, tag_type
      FROM portfolios
      ORDER BY tag_name
    `);

    // Get all tags from user_defined_tags (global catalog)
    const catalogTagsResult = await query(`
      SELECT tag_name, tag_type, enriched_data
      FROM user_defined_tags
      ORDER BY tag_name
    `);

    // Merge: portfolio tags + catalog tags
    const allTagNames = new Set([
      ...portfolioTagsResult.rows.map((r: any) => r.tag_name),
      ...catalogTagsResult.rows.map((r: any) => r.tag_name),
    ]);

    // Get tag counts from news (matched_tags stores tag_id, join with user_defined_tags for tag_name)
    const newsCountsResult = await query(`
      SELECT t.tag_name, COUNT(*) as count
      FROM news n
      JOIN user_defined_tags t ON t.tag_id = ANY(n.matched_tags)
      WHERE n.matched_tags IS NOT NULL AND array_length(n.matched_tags, 1) > 0
      GROUP BY t.tag_name
    `);
    const newsCounts = new Map(newsCountsResult.rows.map((r: any) => [r.tag_name, parseInt(r.count)]));

    // Get user portfolio counts (how many users track each tag)
    const portfolioCountsResult = await query(`
      SELECT tag_name, COUNT(DISTINCT user_id) as user_count
      FROM portfolios
      GROUP BY tag_name
    `);
    const portfolioCounts = new Map(portfolioCountsResult.rows.map((r: any) => [r.tag_name, parseInt(r.user_count)]));

    // Build catalog info map
    const catalogInfo = new Map(catalogTagsResult.rows.map((r: any) => [r.tag_name, {
      tag_type: r.tag_type,
      has_enrichment: !!r.enriched_data,
    }]));

    const tags = Array.from(allTagNames).map(tagName => {
      const catalog = catalogInfo.get(tagName);
      return {
        tag_name: tagName,
        tag_type: catalog?.tag_type || null,
        has_enrichment: catalog?.has_enrichment || false,
        news_count: newsCounts.get(tagName) || 0,
        user_count: portfolioCounts.get(tagName) || 0,
      };
    });

    res.json({
      total: tags.length,
      from_portfolios: portfolioTagsResult.rows.length,
      from_catalog: catalogTagsResult.rows.length,
      tags,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// TEMP: Stats on matched_tags distribution
app.get('/tag-stats', async (req, res) => {
  try {
    const withTags = await query(`SELECT COUNT(*) as c FROM news WHERE matched_tags IS NOT NULL AND array_length(matched_tags, 1) > 0`);
    const withoutTags = await query(`SELECT COUNT(*) as c FROM news WHERE matched_tags IS NULL OR array_length(matched_tags, 1) IS NULL`);

    const tagDist = await query(`
      SELECT unnest(matched_tags) as tag, COUNT(*) as count
      FROM news
      WHERE matched_tags IS NOT NULL AND array_length(matched_tags, 1) > 0
      GROUP BY tag
      ORDER BY count DESC
      LIMIT 20
    `);

    res.json({
      with_tags: parseInt(withTags.rows[0]?.c || '0'),
      without_tags: parseInt(withoutTags.rows[0]?.c || '0'),
      tag_distribution: tagDist.rows,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// LLM ANALYTICS — Public endpoint for debugging
// ═══════════════════════════════════════════════════════════════════════════

app.get('/llm-analytics', async (req, res) => {
  try {
    const hours = parseInt(req.query.hours as string) || 24;

    // 1. Articles with reasoning (their status)
    const articles = await query(`
      SELECT published_at, title_ru, sentiment_source, sentiment_score, sentiment_reasoning,
             llm_error, llm_attempts, llm_batch_size, llm_results_count, matched_tags
      FROM news
      WHERE created_at > NOW() - INTERVAL '${hours} hours'
        AND (sentiment_source LIKE 'llm%' OR sentiment_reasoning IS NOT NULL)
      ORDER BY published_at DESC
      LIMIT 100
    `);

    // 2. Statistics
    const stats = await query(`
      SELECT
        COUNT(*) FILTER (WHERE sentiment_source = 'llm') as llm_success,
        COUNT(*) FILTER (WHERE sentiment_source = 'llm-partial') as llm_partial,
        COUNT(*) FILTER (WHERE sentiment_source LIKE 'llm-%' AND sentiment_source != 'llm-partial') as llm_error,
        COUNT(*) FILTER (WHERE sentiment_reasoning IS NOT NULL AND sentiment_source NOT LIKE 'llm-%') as with_reasoning,
        COUNT(*) FILTER (WHERE sentiment_reasoning IS NULL AND matched_tags IS NOT NULL AND array_length(matched_tags, 1) > 0) as empty_with_tags,
        COUNT(*) as total
      FROM news
      WHERE created_at > NOW() - INTERVAL '${hours} hours'
    `);

    // 3. Error breakdown
    const errors = await query(`
      SELECT sentiment_source, COUNT(*) as count
      FROM news
      WHERE sentiment_source LIKE 'llm-%'
        AND created_at > NOW() - INTERVAL '${hours} hours'
      GROUP BY sentiment_source
      ORDER BY count DESC
    `);

    // 4. Batch stats
    const batches = await query(`
      SELECT
        COUNT(*) as total,
        COUNT(*) FILTER (WHERE status = 'success') as success,
        COUNT(*) FILTER (WHERE status = 'partial') as partial,
        COUNT(*) FILTER (WHERE status = 'error') as failed
      FROM llm_batches
      WHERE started_at > NOW() - INTERVAL '${hours} hours'
    `);

    res.json({
      period_hours: hours,
      stats: stats.rows[0],
      errors: errors.rows,
      batches: batches.rows[0],
      articles: articles.rows.map((r: any) => ({
        time: r.published_at,
        title: r.title_ru?.slice(0, 60),
        source: r.sentiment_source,
        score: r.sentiment_score,
        has_reasoning: !!r.sentiment_reasoning,
        reasoning_preview: r.sentiment_reasoning ? r.sentiment_reasoning.slice(0, 80) : null,
        llm_error: r.llm_error,
        attempts: r.llm_attempts,
        batch_size: r.llm_batch_size,
        results_count: r.llm_results_count,
        tags: r.matched_tags,
      })),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// HMAC helper for secure Telegram linking
// ═══════════════════════════════════════════════════════════════════════════
function verifyLinkToken(userId: string, token: string): boolean {
  const secret = process.env.TELEGRAM_BOT_TOKEN || '';
  if (!secret) return false;
  const expected = crypto.createHmac('sha256', secret).update(userId).digest('hex').slice(0, 16);
  return crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(token, 'hex'));
}

export function generateLinkToken(userId: string): string {
  const secret = process.env.TELEGRAM_BOT_TOKEN || '';
  return crypto.createHmac('sha256', secret).update(userId).digest('hex').slice(0, 16);
}

// ═══════════════════════════════════════════════════════════════════════════
// TZ_DELETE_ACCOUNT v1.0 — YooKassa auto-renew cancellation
//
// Зачем: перед удалением пользователя ОБЯЗАТЕЛЬНО отменить auto-renew.
// Иначе YooKassa продолжит списывать деньги с карты пользователя,
// хотя аккаунт уже удалён.
//
// Алгоритм:
//   1. Проверить что YOOKASSA_SHOP_ID и YOOKASSA_SECRET_KEY настроены
//   2. POST /v3/payments/{paymentId}/cancel с Basic auth
//   3. Idempotence-Key = уникальный (timestamp) — безопасно повторять
//   4. Логирование результата
//
// Ошибки не прерывают удаление — логируем и продолжаем.
// Пользователь уже решил удалиться, мы делаем best effort.
// ═══════════════════════════════════════════════════════════════════════════
async function cancelYookassaAutoRenew(paymentId: string): Promise<void> {
  const shopId = process.env.YOOKASSA_SHOP_ID;
  const secretKey = process.env.YOOKASSA_SECRET_KEY;

  if (!shopId || !secretKey) {
    console.warn('[YooKassa] Missing credentials, skipping cancel');
    return;
  }

  const auth = Buffer.from(`${shopId}:${secretKey}`).toString('base64');

  const response = await fetch(`https://api.yookassa.ru/v3/payments/${paymentId}/cancel`, {
    method: 'POST',
    headers: {
      'Authorization': `Basic ${auth}`,
      'Content-Type': 'application/json',
      'Idempotence-Key': `cancel-${paymentId}-${Date.now()}`,
    },
    body: JSON.stringify({}),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`YooKassa cancel failed: ${response.status} ${errorText}`);
  }

  console.log(`[YooKassa] Auto-renew cancelled for payment ${paymentId}`);
}

// Trigger digest manually (admin)
// ═══════════════════════════════════════════════════════════════════════════
app.get('/trigger-digest', async (req, res) => {
  const secret = req.headers['x-trigger-secret'] || req.query.secret;
  if (secret !== (CRON_SECRET_KEY)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    sendAllDigests();
    res.json({ status: 'started', message: 'Digest distribution running in background' });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// TG webhook helper
// ═══════════════════════════════════════════════════════════════════════════
async function sendTelegramReply(chatId: string, text: string): Promise<void> {
  const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
  if (!BOT_TOKEN) return;

  try {
    const axios = (await import('axios')).default;
    await axios.post(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
    });
  } catch (err) {
    console.error('[TG Reply] Failed:', (err as Error).message);
  }
}

function escapeMd(text: string): string {
  return text.replace(/[_*\[\]()~`>#+=|{}.!-]/g, '\\$&');
}

// 404 — если роут не найден
app.use((req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// ═══════════════════════════════════════════════════════════════════════════
// Инициализация и запуск сервера
// ═══════════════════════════════════════════════════════════════════════════
async function start() {
  let shuttingDown = false;

  // ТЗ-290: boot-окно. Тихое окно (BOOT_QUIET_MIN) — первые тики тяжёлых
  // контуров переносим за него (afterBootQuiet), лог-маркеры читают шторм.
  if (process.env.BOOT_CPU_PROF_ENABLED === '1' || process.env.BOOT_CPU_PROF_ENABLED === 'true' || process.env.BOOT_CPU_PROF === 'true') {
    rotateCpuProfiles(); // ротация .cpuprofile: держим 3 последних (включение — BOOT_CPU_PROF_ENABLED, см. compose)
  }
  startQuietWindowMarkers(() => shuttingDown);

  // ТЗ-292: фоновый сбор ring buffer (раз в 30 с, 60 точек в памяти) — история
  // для sparkline админ-табы «Система». unref — не держит процесс.
  startSeriesCollector();

  // ТЗ-100 v15 §1а: bootstrap каталогов uploads (courses/ materials/ ugc/ tmp/
  // quarantine/) + очистка сирот/просроченного trash. Fire-and-forget —
  // не блокируем listen (healthcheck Render'а).
  bootstrapStorage().catch((e: any) => console.warn('[Storage] bootstrap failed:', e?.message));

  // ТЗ-102 v2 (S4): фоновый sweeper антивирусного контура — перескан pending_scan
  // файлов раз в минуту (clamd мог быть недоступен в момент загрузки).
  startVirusScanSweeper();

  // ТЗ-164: boot-heal SEO-файлов образования — свежий dist залили вручную,
  // education/* пропал → планируем пересборку (синхронно и дёшево: два existsSync).
  initEducationSeoBootHeal();

  // Start HTTP server immediately so /health is available and Render can route traffic
  // before migrations finish. Migrations and background jobs run in parallel.
  const server = app.listen(PORT, () => {
    markBootEvent('listen');
    console.log(`[Boot] listen on port ${PORT}`);
    console.log(`PULSE backend running on port ${PORT}`);
    console.log(`Routes: /api/auth, /api/news, /api/payment, /api/user, /api/translate, /api/webhook, /api/admin`);

    if (!encryptionKeyConfigured()) {
      const keyHex = process.env.ENCRYPTION_KEY || '';
      console.warn(`[Security] ENCRYPTION_KEY is not configured. present=${!!keyHex}, length=${keyHex.length}, valid=${encryptionKeyConfigured()}. Broker API keys will be unavailable until the variable is set.`);
    } else {
      console.log('[Security] ENCRYPTION_KEY is configured.');
    }

    // TZ-2.14: warm Finam assets directory in background (~17k instruments, ~3.5MB, ~20s).
    // Fire-and-forget: lazy load on first request remains as fallback.
    if (process.env.FINAM_MARKET_SECRET) {
      import('./services/market/marketRouter').then((m) =>
        m.getAssets().then((a) => console.log(`[market] assets cache warmed: ${a.length} instruments`))
          .catch((e) => console.warn('[market] assets warmup failed (lazy load will retry):', e.message))
      );
    } else {
      console.log('[market] FINAM_MARKET_SECRET not set; assets warmup skipped.');
    }

    // ТЗ-57: прогрев публичного «Объёма информации» — первый хит гостя всегда из кэша.
    // ТЗ-290: первый прогрев — после тихого окна (+3 мин), warm-пересчёт (~68с CPU)
    // не должен попадать в boot-стадо (инцидент 26.12).
    afterBootQuiet('warmPublicEfficiency', () => {
      import('./routes/publicStats').then((m) =>
        m.warmPublicEfficiency().catch((e: any) => console.warn('[PublicStats] warm failed:', e.message))
      );
    }, 3, () => shuttingDown);

    // ТЗ-278: WSS-клиент фабрики TimeMachine — fire-and-forget после открытия порта,
    // чтобы недоступная фабрика не задерживала /health и старт приложения.
    startTimeMachine();
  });

  // Graceful shutdown: stop accepting new connections, close SSE streams, drain in-flight requests
  process.on('SIGTERM', () => {
    if (shuttingDown) return;
    shuttingDown = true;
    markProcessorShutdown();
    stopTimeMachine();
    stopCalendarSync();
    console.log('[Shutdown] SIGTERM received, draining…');
    closeAllSSE();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 8000).unref();
  });

  // ─── Шаг 1: Инициализация базы данных ─────────────────────────────────
  if (USE_SQLITE) {
    // SQLite: создаём файл и таблицы через db-sqlite.ts
    const sqlite = await import('./config/db-sqlite');
    await sqlite.initSQLite();
    await sqlite.initSQLiteSchema();
    // ТЗ-294 M4: второй файл БД контура «Мнения» (не смешивается с основным)
    const sqliteOpinions = await import('./config/db-sqlite-opinions');
    await sqliteOpinions.initSQLiteOpinions();
    await sqliteOpinions.initSQLiteOpinionsSchema();
  } else {
    // PostgreSQL: создаём таблицы из schema.sql если их ещё нет
    try {
      const fs = await import('fs');
      const path = await import('path');
      // __dirname = /app/dist (после компиляции tsc)
      // schema.sql копируется в dist/models/ через Dockerfile
      const schemaPath = path.join(__dirname, 'models', 'schema.sql');
      console.log('[PostgreSQL] Looking for schema at:', schemaPath);

      if (fs.existsSync(schemaPath)) {
        const schema = fs.readFileSync(schemaPath, 'utf-8');
        const statements = schema.split(';').filter(s => s.trim());
        console.log(`[PostgreSQL] Found ${statements.length} statements`);

        for (const stmt of statements) {
          if (stmt.trim()) {
            try {
              await query(stmt + ';');
              console.log('[PostgreSQL] OK:', stmt.trim().substring(0, 50));
            } catch (e: any) {
              // Игнорируем "already exists" — таблица уже создана
              if (!e.message?.includes('already exists')) {
                console.log('[PostgreSQL] WARN:', e.message?.substring(0, 80));
              }
            }
          }
        }
        console.log('[PostgreSQL] Schema initialized');
        // Сигнатура данных: резкое расхождение с эталоном (news ~190k, users ~50, courses ~3)
        // означает подозрение на подключение «не к тому» кластеру БД (см. DEPLOYMENT.md, инцидент 2026-10-01)
        try {
          const sig = await query(
            `SELECT (SELECT count(*) FROM news) AS news, (SELECT count(*) FROM users) AS users, (SELECT count(*) FROM courses) AS courses`
          );
          const r = sig.rows?.[0];
          console.log(`[DB] data signature: news=${r?.news} users=${r?.users} courses=${r?.courses} (если цифры резко ниже эталона — проверьте, что база смонтирована правильно)`);
        } catch (e: any) {
          console.log('[DB] data signature unavailable:', e.message?.substring(0, 80));
        }
      } else {
        console.error('[PostgreSQL] schema.sql NOT FOUND at', schemaPath);
      }
    } catch (err: any) {
      console.error('[PostgreSQL] Schema init error:', err.message);
    }
  }

  // ─── Шаг 2: Миграции ──────────────────────────────────────────────────
  // Добавляем колонки и constraints, которые могут отсутствовать
  try {
    await runMigration('ALTER TABLE users ADD COLUMN IF NOT EXISTS is_admin BOOLEAN DEFAULT FALSE', 'is_admin');
  } catch { /* ignore */ }
  // url_normalized + content_hash + all_sources + source_count
  const migrations = [
    { sql: `ALTER TABLE news ADD COLUMN IF NOT EXISTS url_normalized TEXT`, name: 'url_normalized' },
    { sql: `ALTER TABLE news ADD COLUMN IF NOT EXISTS content_hash TEXT`, name: 'content_hash' },
    { sql: `ALTER TABLE news ADD COLUMN IF NOT EXISTS all_sources TEXT[] DEFAULT '{}'`, name: 'all_sources' },
    { sql: `ALTER TABLE news ADD COLUMN IF NOT EXISTS source_count INTEGER DEFAULT 1`, name: 'source_count' },
    { sql: `ALTER TABLE news ADD COLUMN IF NOT EXISTS tag_impact JSONB DEFAULT '[]'`, name: 'tag_impact' },
    { sql: `ALTER TABLE news ADD COLUMN IF NOT EXISTS sentiment_source VARCHAR(20) DEFAULT 'keyword'`, name: 'sentiment_source' },
    { sql: `ALTER TABLE news ADD COLUMN IF NOT EXISTS sentiment_score INTEGER`, name: 'sentiment_score' },
    { sql: `ALTER TABLE news ADD COLUMN IF NOT EXISTS sentiment_reasoning TEXT`, name: 'sentiment_reasoning' },
    { sql: `ALTER TABLE news ADD COLUMN IF NOT EXISTS needs_translation BOOLEAN DEFAULT TRUE`, name: 'needs_translation' },
    { sql: `ALTER TABLE news ADD COLUMN IF NOT EXISTS is_political BOOLEAN DEFAULT FALSE`, name: 'is_political' },
    { sql: `ALTER TABLE news ADD COLUMN IF NOT EXISTS article_type VARCHAR(10) DEFAULT 'micro'`, name: 'article_type' },
    { sql: `ALTER TABLE news ADD COLUMN IF NOT EXISTS llm_provider VARCHAR(20) DEFAULT 'kimi'`, name: 'llm_provider' },
    { sql: `ALTER TABLE fact_check_sessions ADD COLUMN IF NOT EXISTS llm_provider VARCHAR(20) DEFAULT 'kimi'`, name: 'fc_sessions_llm_provider' },
    { sql: `CREATE TABLE IF NOT EXISTS cron_locks (job_name VARCHAR(50) PRIMARY KEY, locked_at TIMESTAMP, locked_by VARCHAR(100), expires_at TIMESTAMP DEFAULT ${_SQL_NOW})`, name: 'cron_locks' },
    // Notification matrix v1: product × channel subscriptions
    {
      sql: `CREATE TABLE IF NOT EXISTS notification_subscriptions (
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        product VARCHAR(32) NOT NULL,
        channel VARCHAR(16) NOT NULL,
        enabled BOOLEAN NOT NULL DEFAULT FALSE,
        frequency VARCHAR(8),
        last_sent_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT ${_SQL_NOW},
        updated_at TIMESTAMPTZ NOT NULL DEFAULT ${_SQL_NOW},
        PRIMARY KEY (user_id, product, channel)
      )`,
      name: 'notification_subscriptions'
    },
    {
      sql: `CREATE INDEX IF NOT EXISTS idx_notif_subs_lookup ON notification_subscriptions (product, channel) WHERE enabled = TRUE`,
      name: 'idx_notif_subs_lookup'
    },
    {
      sql: `INSERT INTO notification_subscriptions (user_id, product, channel, enabled, frequency, last_sent_at)
            SELECT user_id, 'digest', 'telegram', COALESCE(tg_digest_enabled, FALSE), COALESCE(digest_frequency, '1h'), last_digest_sent
            FROM notification_settings ON CONFLICT (user_id, product, channel) DO NOTHING`,
      name: 'backfill_digest_telegram'
    },
    {
      sql: `INSERT INTO notification_subscriptions (user_id, product, channel, enabled, frequency)
            SELECT user_id, 'digest', 'email', COALESCE(email_digest_enabled, FALSE), COALESCE(digest_frequency, '1h')
            FROM notification_settings ON CONFLICT (user_id, product, channel) DO NOTHING`,
      name: 'backfill_digest_email'
    },
    {
      sql: `INSERT INTO notification_subscriptions (user_id, product, channel, enabled, frequency)
            SELECT user_id, 'digest', 'push', COALESCE(push_enabled, FALSE), COALESCE(digest_frequency, '1h')
            FROM notification_settings ON CONFLICT (user_id, product, channel) DO NOTHING`,
      name: 'backfill_digest_push'
    },
    {
      sql: `INSERT INTO notification_subscriptions (user_id, product, channel, enabled)
            SELECT user_id, 'weekly_report', 'telegram', COALESCE(tg_enabled, TRUE)
            FROM notification_settings ON CONFLICT (user_id, product, channel) DO NOTHING`,
      name: 'backfill_weekly_report_telegram'
    },
    {
      sql: `INSERT INTO notification_subscriptions (user_id, product, channel, enabled)
            SELECT user_id, 'weekly_report', 'email', COALESCE(email_enabled, TRUE)
            FROM notification_settings ON CONFLICT (user_id, product, channel) DO NOTHING`,
      name: 'backfill_weekly_report_email'
    },
    {
      sql: `INSERT INTO notification_subscriptions (user_id, product, channel, enabled)
            SELECT user_id, 'weekly_report', 'push', COALESCE(push_enabled, FALSE)
            FROM notification_settings ON CONFLICT (user_id, product, channel) DO NOTHING`,
      name: 'backfill_weekly_report_push'
    },
    {
      sql: `INSERT INTO notification_subscriptions (user_id, product, channel, enabled)
            SELECT user_id, 'fact_check', 'telegram', COALESCE(fact_check_tg_enabled, TRUE)
            FROM notification_settings ON CONFLICT (user_id, product, channel) DO NOTHING`,
      name: 'backfill_fact_check_telegram'
    },
    {
      sql: `INSERT INTO notification_subscriptions (user_id, product, channel, enabled)
            SELECT user_id, 'fact_check', 'email', COALESCE(fact_check_email_enabled, TRUE)
            FROM notification_settings ON CONFLICT (user_id, product, channel) DO NOTHING`,
      name: 'backfill_fact_check_email'
    },
    {
      sql: `INSERT INTO notification_subscriptions (user_id, product, channel, enabled)
            SELECT user_id, 'news_alert', 'push', COALESCE(push_enabled, FALSE)
            FROM notification_settings ON CONFLICT (user_id, product, channel) DO NOTHING`,
      name: 'backfill_news_alert_push'
    },
    {
      sql: `INSERT INTO notification_subscriptions (user_id, product, channel, enabled)
            SELECT user_id, 'engagement', 'push', COALESCE(push_enabled, FALSE)
            FROM notification_settings ON CONFLICT (user_id, product, channel) DO NOTHING`,
      name: 'backfill_engagement_push'
    },
    {
      sql: `INSERT INTO notification_subscriptions (user_id, product, channel, enabled)
            SELECT user_id, 'billing', 'push', COALESCE(web_push_enabled, TRUE)
            FROM notification_settings ON CONFLICT (user_id, product, channel) DO NOTHING`,
      name: 'backfill_billing_push'
    },
    {
      sql: `INSERT INTO notification_subscriptions (user_id, product, channel, enabled)
            SELECT user_id, 'billing', 'email', TRUE
            FROM notification_settings ON CONFLICT (user_id, product, channel) DO NOTHING`,
      name: 'backfill_billing_email'
    },
    // Default rows for users without notification_settings (legacy / new registration backfill)
    {
      sql: `INSERT INTO notification_subscriptions (user_id, product, channel, enabled, frequency)
            SELECT u.id, 'digest', 'telegram', FALSE, '1h' FROM users u
            WHERE NOT EXISTS (SELECT 1 FROM notification_settings ns WHERE ns.user_id = u.id)
            ON CONFLICT (user_id, product, channel) DO NOTHING`,
      name: 'backfill_defaults_digest_telegram'
    },
    {
      sql: `INSERT INTO notification_subscriptions (user_id, product, channel, enabled)
            SELECT u.id, 'weekly_report', 'telegram', TRUE FROM users u
            WHERE NOT EXISTS (SELECT 1 FROM notification_settings ns WHERE ns.user_id = u.id)
            ON CONFLICT (user_id, product, channel) DO NOTHING`,
      name: 'backfill_defaults_weekly_report_telegram'
    },
    {
      sql: `INSERT INTO notification_subscriptions (user_id, product, channel, enabled)
            SELECT u.id, 'weekly_report', 'email', TRUE FROM users u
            WHERE NOT EXISTS (SELECT 1 FROM notification_settings ns WHERE ns.user_id = u.id)
            ON CONFLICT (user_id, product, channel) DO NOTHING`,
      name: 'backfill_defaults_weekly_report_email'
    },
    {
      sql: `INSERT INTO notification_subscriptions (user_id, product, channel, enabled)
            SELECT u.id, 'fact_check', 'telegram', TRUE FROM users u
            WHERE NOT EXISTS (SELECT 1 FROM notification_settings ns WHERE ns.user_id = u.id)
            ON CONFLICT (user_id, product, channel) DO NOTHING`,
      name: 'backfill_defaults_fact_check_telegram'
    },
    {
      sql: `INSERT INTO notification_subscriptions (user_id, product, channel, enabled)
            SELECT u.id, 'fact_check', 'email', TRUE FROM users u
            WHERE NOT EXISTS (SELECT 1 FROM notification_settings ns WHERE ns.user_id = u.id)
            ON CONFLICT (user_id, product, channel) DO NOTHING`,
      name: 'backfill_defaults_fact_check_email'
    },
    {
      sql: `INSERT INTO notification_subscriptions (user_id, product, channel, enabled)
            SELECT u.id, 'billing', 'email', TRUE FROM users u
            WHERE NOT EXISTS (SELECT 1 FROM notification_settings ns WHERE ns.user_id = u.id)
            ON CONFLICT (user_id, product, channel) DO NOTHING`,
      name: 'backfill_defaults_billing_email'
    },
    { sql: `CREATE TABLE IF NOT EXISTS user_defined_tags (tag_id VARCHAR(50) PRIMARY KEY, tag_name VARCHAR(100) NOT NULL, tag_type VARCHAR(20) DEFAULT 'company', keywords TEXT[] DEFAULT '{}', enriched_data JSONB, created_by UUID REFERENCES users(id), created_at TIMESTAMP DEFAULT ${_SQL_NOW})`, name: 'user_defined_tags' },
    // Telegram digest settings
    { sql: `ALTER TABLE notification_settings ADD COLUMN IF NOT EXISTS tg_digest_enabled BOOLEAN DEFAULT FALSE`, name: 'tg_digest_enabled' },
    { sql: `ALTER TABLE notification_settings ADD COLUMN IF NOT EXISTS digest_frequency VARCHAR(10) DEFAULT '1h'`, name: 'digest_frequency' },
    { sql: `ALTER TABLE notification_settings ADD COLUMN IF NOT EXISTS web_push_enabled BOOLEAN DEFAULT TRUE`, name: 'web_push_enabled' },
    { sql: `ALTER TABLE user_defined_tags ADD COLUMN IF NOT EXISTS enriched_data JSONB`, name: 'enriched_data' },
    { sql: `ALTER TABLE user_defined_tags ADD COLUMN IF NOT EXISTS proactive_enabled BOOLEAN NOT NULL DEFAULT FALSE`, name: 'proactive_enabled' },
    { sql: `ALTER TABLE user_defined_tags ADD COLUMN IF NOT EXISTS proactive_prompt TEXT`, name: 'proactive_prompt' },
    { sql: `ALTER TABLE user_defined_tags ADD COLUMN IF NOT EXISTS proactive_rss TEXT`, name: 'proactive_rss' },
    { sql: `ALTER TABLE user_defined_tags ADD COLUMN IF NOT EXISTS proactive_last_run_at TIMESTAMPTZ`, name: 'proactive_last_run_at' },
    { sql: `ALTER TABLE user_defined_tags ADD COLUMN IF NOT EXISTS proactive_last_found_at TIMESTAMPTZ`, name: 'proactive_last_found_at' },
    { sql: `CREATE TABLE IF NOT EXISTS proactive_log (id UUID PRIMARY KEY, run_id UUID NOT NULL, tag_id VARCHAR(50) NOT NULL, provider VARCHAR(20) NOT NULL, query TEXT, found_url TEXT, found_title TEXT, decision VARCHAR(30) NOT NULL, score INTEGER, news_id UUID, error TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT ${_SQL_NOW})`, name: 'proactive_log' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_proactive_log_tag ON proactive_log(tag_id, created_at DESC)`, name: 'idx_proactive_log_tag' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_proactive_log_run ON proactive_log(run_id)`, name: 'idx_proactive_log_run' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_proactive_log_created ON proactive_log(created_at DESC)`, name: 'idx_proactive_log_created' },
    { sql: `ALTER TABLE notification_settings ADD COLUMN IF NOT EXISTS last_digest_sent TIMESTAMP`, name: 'last_digest_sent' },
    { sql: `ALTER TABLE notification_settings ADD COLUMN IF NOT EXISTS digest_email VARCHAR(255)`, name: 'digest_email' },
    { sql: `ALTER TABLE notification_settings ADD COLUMN IF NOT EXISTS email_digest_enabled BOOLEAN DEFAULT FALSE`, name: 'email_digest_enabled' },
    { sql: `CREATE TABLE IF NOT EXISTS cron_log (id ${USE_SQLITE ? 'INTEGER PRIMARY KEY AUTOINCREMENT' : 'SERIAL PRIMARY KEY'}, task_name VARCHAR(50) NOT NULL, started_at TIMESTAMP NOT NULL DEFAULT ${_SQL_NOW}, finished_at TIMESTAMP, articles_fetched INTEGER DEFAULT 0, articles_saved INTEGER DEFAULT 0, articles_merged INTEGER DEFAULT 0, errors TEXT, status VARCHAR(20) DEFAULT 'running')`, name: 'cron_log' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_cron_log_started_at ON cron_log(started_at DESC)`, name: 'idx_cron_log_started_at' },
    // TZ_TG_DIGEST_V3: index for hybrid fetched_at filter (digest + reports)
    { sql: `CREATE INDEX IF NOT EXISTS idx_news_fetched_at ON news(fetched_at DESC)`, name: 'idx_news_fetched_at' },
    { sql: `CREATE TABLE IF NOT EXISTS rss_source_meta (source_id VARCHAR(50) PRIMARY KEY, last_fetched_at TIMESTAMP NOT NULL DEFAULT ${USE_SQLITE ? "datetime('now', '-24 hours')" : "NOW() - INTERVAL '24 hours'"}, updated_at TIMESTAMP DEFAULT ${_SQL_NOW})`, name: 'rss_source_meta' },
    { sql: `CREATE TABLE IF NOT EXISTS llm_batches (id SERIAL PRIMARY KEY, status VARCHAR(20) NOT NULL, started_at TIMESTAMP NOT NULL, finished_at TIMESTAMP NOT NULL, articles_count INTEGER NOT NULL DEFAULT 0, success_count INTEGER NOT NULL DEFAULT 0, failed_count INTEGER NOT NULL DEFAULT 0, partial_count INTEGER NOT NULL DEFAULT 0, error_types JSONB DEFAULT '{}', created_at TIMESTAMP DEFAULT ${_SQL_NOW})`, name: 'llm_batches' },
    // ТЗ-253: учёт LLM-токенов и стоимости
    { sql: `CREATE TABLE IF NOT EXISTS llm_usage (id ${USE_SQLITE ? 'INTEGER PRIMARY KEY AUTOINCREMENT' : 'SERIAL PRIMARY KEY'}, provider VARCHAR(20) NOT NULL, model VARCHAR(50) NOT NULL, task VARCHAR(60) NOT NULL, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, search_calls INTEGER NOT NULL DEFAULT 0, cost_usd ${USE_SQLITE ? 'REAL' : 'NUMERIC(14,8)'} NOT NULL DEFAULT 0, created_at TIMESTAMP NOT NULL DEFAULT ${_SQL_NOW})`, name: 'llm_usage' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_llm_usage_created ON llm_usage(created_at)`, name: 'idx_llm_usage_created' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_llm_usage_provider ON llm_usage(provider)`, name: 'idx_llm_usage_provider' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_llm_usage_task ON llm_usage(task)`, name: 'idx_llm_usage_task' },
    // TGparser — RSS source (exists in rssSources.ts but missing in news_sources table)
    { sql: `INSERT INTO news_sources (name, display_name, type, config, enabled) VALUES ('tgparser', 'TG Parser News', 'rss', '{"url": "https://tgparser-web.onrender.com/rss", "lang": "ru", "category": "news"}', true) ON CONFLICT (name) DO NOTHING`, name: 'news_source_tgparser' },
    // Sentiment Index tables
    { sql: `CREATE TABLE IF NOT EXISTS sentiment_votes (id UUID PRIMARY KEY DEFAULT uuid_generate_v4(), user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, vote_value SMALLINT NOT NULL CHECK (vote_value IN (-1, 0, 1)), created_at TIMESTAMPTZ DEFAULT ${_SQL_NOW}, tickers JSONB DEFAULT '[]', index_at_vote INT DEFAULT 0, imoex_at_vote DECIMAL(10,2), imoex_after_1h DECIMAL(10,2), index_after_2h INT, check_status VARCHAR(20) DEFAULT 'pending')`, name: 'sentiment_votes' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_sentiment_votes_user_time ON sentiment_votes(user_id, created_at DESC)`, name: 'idx_sentiment_votes_user_time' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_sentiment_votes_created ON sentiment_votes(created_at DESC)`, name: 'idx_sentiment_votes_created' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_sentiment_votes_check ON sentiment_votes(check_status, created_at)`, name: 'idx_sentiment_votes_check' },
    { sql: `CREATE TABLE IF NOT EXISTS sentiment_user_windows (user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, last_vote_at TIMESTAMPTZ, next_vote_at TIMESTAMPTZ, vote_count_today INT DEFAULT 0, total_votes_all_time INT DEFAULT 0, sync_count INT DEFAULT 0, total_votes_count INT DEFAULT 0, streak_days INT DEFAULT 0, max_streak_days INT DEFAULT 0, favorite_sentiment VARCHAR(10) DEFAULT NULL, impact_sum INT DEFAULT 0, last_streak_date DATE DEFAULT NULL, unlocked_badges JSONB DEFAULT '[]', forecast_streak INT DEFAULT 0, max_forecast_streak INT DEFAULT 0, contrarian_count INT DEFAULT 0, updated_at TIMESTAMPTZ DEFAULT ${_SQL_NOW})`, name: 'sentiment_user_windows' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_sentiment_windows_next_vote ON sentiment_user_windows(next_vote_at)`, name: 'idx_sentiment_windows_next_vote' },
    { sql: `CREATE TABLE IF NOT EXISTS sentiment_index_cache (date DATE PRIMARY KEY, current_value INT DEFAULT 0, vote_count INT DEFAULT 0, imoex_candles JSONB DEFAULT '[]', imoex_updated_at TIMESTAMPTZ, updated_at TIMESTAMPTZ DEFAULT ${_SQL_NOW})`, name: 'sentiment_index_cache' },
    { sql: `ALTER TABLE sentiment_index_cache ADD COLUMN IF NOT EXISTS imoex_candles JSONB DEFAULT '[]'`, name: 'sentiment_index_cache_imoex_candles' },
    { sql: `ALTER TABLE sentiment_index_cache ADD COLUMN IF NOT EXISTS imoex_updated_at TIMESTAMPTZ`, name: 'sentiment_index_cache_imoex_updated_at' },
    { sql: `CREATE TABLE IF NOT EXISTS push_notifications_sent (id UUID PRIMARY KEY DEFAULT uuid_generate_v4(), user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, news_id UUID NOT NULL REFERENCES news(id) ON DELETE CASCADE, sent_at TIMESTAMP DEFAULT ${_SQL_NOW}, UNIQUE(user_id, news_id))`, name: 'push_notifications_sent' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_push_notifications_sent_user_id ON push_notifications_sent(user_id)`, name: 'idx_push_notifications_sent_user_id' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_push_notifications_sent_news_id ON push_notifications_sent(news_id)`, name: 'idx_push_notifications_sent_news_id' },
    // Sentiment vote push deduplication
    { sql: `CREATE TABLE IF NOT EXISTS sentiment_vote_push_sent (id UUID PRIMARY KEY DEFAULT uuid_generate_v4(), user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, sent_date DATE NOT NULL, created_at TIMESTAMP DEFAULT ${_SQL_NOW}, UNIQUE(user_id, sent_date))`, name: 'sentiment_vote_push_sent' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_sentiment_vote_push_sent_user_id ON sentiment_vote_push_sent(user_id)`, name: 'idx_sentiment_vote_push_sent_user_id' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_sentiment_vote_push_sent_date ON sentiment_vote_push_sent(sent_date)`, name: 'idx_sentiment_vote_push_sent_date' },
    // Subscription plans v2
    { sql: `CREATE TABLE IF NOT EXISTS subscription_plans (id VARCHAR(20) PRIMARY KEY, name VARCHAR(50) NOT NULL, price_monthly DECIMAL(10,2) DEFAULT NULL, price_yearly DECIMAL(10,2) DEFAULT NULL, yearly_discount INTEGER DEFAULT 20, tag_limit INTEGER NOT NULL, features JSONB NOT NULL DEFAULT '{}', display_order INTEGER NOT NULL DEFAULT 0, is_active BOOLEAN DEFAULT TRUE, coming_soon_label VARCHAR(50) DEFAULT NULL, created_at TIMESTAMP DEFAULT ${_SQL_NOW})`, name: 'subscription_plans' },
    { sql: `ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_plan VARCHAR(20) DEFAULT 'free'`, name: 'users_subscription_plan' },
    { sql: `ALTER TABLE users ADD COLUMN IF NOT EXISTS scheduled_plan_downgrade VARCHAR(20)`, name: 'users_scheduled_downgrade' },
    // ADM-G: users.subscription_billing_cycle was a ghost column — written but never read.
    { sql: `ALTER TABLE users DROP COLUMN IF EXISTS subscription_billing_cycle`, name: 'users_drop_subscription_billing_cycle' },
    { sql: `ALTER TABLE payments ADD COLUMN IF NOT EXISTS plan_id VARCHAR(20)`, name: 'payments_plan_id' },
    { sql: `ALTER TABLE payments ADD COLUMN IF NOT EXISTS billing_cycle VARCHAR(10) DEFAULT 'monthly'`, name: 'payments_billing_cycle' },
    { sql: `ALTER TABLE payments ADD COLUMN IF NOT EXISTS duration_days INTEGER DEFAULT 30`, name: 'payments_duration_days' },
    { sql: `ALTER TABLE payments ADD COLUMN IF NOT EXISTS is_upgrade BOOLEAN DEFAULT FALSE`, name: 'payments_is_upgrade' },
    { sql: `ALTER TABLE portfolios ADD COLUMN IF NOT EXISTS is_frozen BOOLEAN DEFAULT FALSE`, name: 'portfolios_is_frozen' },
    { sql: `ALTER TABLE portfolios ADD COLUMN IF NOT EXISTS tag_name VARCHAR(100), ADD COLUMN IF NOT EXISTS tag_type VARCHAR(20) DEFAULT 'company', ADD COLUMN IF NOT EXISTS is_frozen BOOLEAN DEFAULT FALSE`, name: 'portfolios_tag_name_type' },
    { sql: `UPDATE portfolios p SET tag_name = udt.tag_name, tag_type = udt.tag_type FROM user_defined_tags udt WHERE p.tag_id = udt.tag_id AND p.tag_name IS NULL`, name: 'portfolios_backfill_tag_name' },
    { sql: `UPDATE portfolios SET tag_name = tag_id, tag_type = 'company' WHERE tag_name IS NULL`, name: 'portfolios_fallback_tag_name' },
    { sql: `ALTER TABLE portfolios ALTER COLUMN tag_name SET NOT NULL`, name: 'portfolios_tag_name_not_null' },
    { sql: `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'portfolios_user_tag_unique' AND conrelid = 'portfolios'::regclass) THEN ALTER TABLE portfolios ADD CONSTRAINT portfolios_user_tag_unique UNIQUE (user_id, tag_id); END IF; END $$`, name: 'portfolios_unique_constraint' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_portfolios_user_frozen ON portfolios(user_id, is_frozen)`, name: 'idx_portfolios_user_frozen' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_news_tag_links_tag_id ON news_tag_links(tag_id)`, name: 'idx_news_tag_links_tag_id' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_news_published_at ON news(published_at)`, name: 'idx_news_published_at' },
    { sql: `CREATE TABLE IF NOT EXISTS user_payment_methods (id UUID PRIMARY KEY DEFAULT uuid_generate_v4(), user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, payment_method_id VARCHAR(255) NOT NULL, provider VARCHAR(20) DEFAULT 'yookassa', card_last4 VARCHAR(4), card_brand VARCHAR(20), card_expiry VARCHAR(5), is_active BOOLEAN DEFAULT TRUE, is_default BOOLEAN DEFAULT FALSE, created_at TIMESTAMP DEFAULT ${_SQL_NOW}, deactivated_at TIMESTAMP, UNIQUE(user_id, payment_method_id))`, name: 'user_payment_methods' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_user_payment_methods_user_id ON user_payment_methods(user_id)`, name: 'idx_user_payment_methods_user_id' },
    { sql: `CREATE TABLE IF NOT EXISTS subscription_renewals (id UUID PRIMARY KEY DEFAULT uuid_generate_v4(), user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, plan_id VARCHAR(20) NOT NULL REFERENCES subscription_plans(id), billing_cycle VARCHAR(10) NOT NULL, payment_id UUID REFERENCES payments(id), status VARCHAR(20) NOT NULL, period_start TIMESTAMP NOT NULL, period_end TIMESTAMP NOT NULL, created_at TIMESTAMP DEFAULT ${_SQL_NOW})`, name: 'subscription_renewals' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_renewals_user_id ON subscription_renewals(user_id)`, name: 'idx_renewals_user_id' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_renewals_period_end ON subscription_renewals(period_end)`, name: 'idx_renewals_period_end' },
    { sql: `CREATE TABLE IF NOT EXISTS frozen_tags (id UUID PRIMARY KEY DEFAULT uuid_generate_v4(), user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, tag_id VARCHAR(50) NOT NULL, tag_name VARCHAR(100) NOT NULL, tag_type VARCHAR(20) NOT NULL, frozen_at TIMESTAMP DEFAULT ${_SQL_NOW}, unfrozen_at TIMESTAMP, UNIQUE(user_id, tag_id))`, name: 'frozen_tags' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_frozen_tags_user_id ON frozen_tags(user_id)`, name: 'idx_frozen_tags_user_id' },
    { sql: `CREATE TABLE IF NOT EXISTS push_subscriptions (id UUID PRIMARY KEY DEFAULT uuid_generate_v4(), user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, endpoint TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL, is_active BOOLEAN DEFAULT TRUE, created_at TIMESTAMP DEFAULT ${_SQL_NOW}, UNIQUE(user_id, endpoint))`, name: 'push_subscriptions' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user_id ON push_subscriptions(user_id)`, name: 'idx_push_subscriptions_user_id' },
    { sql: `CREATE TABLE IF NOT EXISTS webhook_events (id UUID PRIMARY KEY DEFAULT uuid_generate_v4(), provider VARCHAR(20) NOT NULL, event_type VARCHAR(50) NOT NULL, payload JSONB DEFAULT '{}', processed BOOLEAN DEFAULT FALSE, error TEXT, created_at TIMESTAMP DEFAULT ${_SQL_NOW})`, name: 'webhook_events' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_webhook_events_created_at ON webhook_events(created_at DESC)`, name: 'idx_webhook_events_created_at' },
    { sql: `CREATE TABLE IF NOT EXISTS subscription_notifications_sent (id UUID PRIMARY KEY DEFAULT uuid_generate_v4(), user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, type VARCHAR(30) NOT NULL, sent_at TIMESTAMP DEFAULT ${_SQL_NOW}, UNIQUE(user_id, type))`, name: 'subscription_notifications_sent' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_sub_notif_user_type ON subscription_notifications_sent(user_id, type)`, name: 'idx_sub_notif_user_type' },
    // Admin tariffs v3: plan_level, is_popular, deleted_at, billing_frequency, price
    { sql: `ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP DEFAULT NULL`, name: 'plans_deleted_at' },
    { sql: `ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS plan_level INTEGER NOT NULL DEFAULT 0`, name: 'plans_plan_level' },
    { sql: `ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS is_popular BOOLEAN NOT NULL DEFAULT FALSE`, name: 'plans_is_popular' },
    { sql: `ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS billing_frequency VARCHAR(20) NOT NULL DEFAULT 'monthly'`, name: 'plans_billing_frequency' },
    { sql: `ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS price DECIMAL(10,2) NOT NULL DEFAULT 0`, name: 'plans_price' },
    { sql: `UPDATE subscription_plans SET price = price_monthly, billing_frequency = 'monthly' WHERE price = 0 AND price_monthly IS NOT NULL`, name: 'plans_migrate_price' },
    { sql: `UPDATE subscription_plans SET plan_level = CASE WHEN id = 'free' THEN 0 WHEN id = 'base' THEN 1 WHEN id = 'premium' THEN 2 WHEN id = 'club' THEN 3 WHEN id = 'pro' THEN 4 END WHERE plan_level = 0`, name: 'plans_init_levels' },
    // ADM-K: removed plans_premium_popular, plans_activate_club_pro, plans_clear_coming_soon_club_pro.
    // They were data-UPDATEs without self-extinguishing WHERE, so they re-ran on every boot
    // and overwrote admin edits (coming_soon_label, is_popular, is_active).
    { sql: `ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT ${_SQL_NOW}`, name: 'plans_updated_at' },
    { sql: `ALTER TABLE payments ADD COLUMN IF NOT EXISTS promo_code VARCHAR(50) DEFAULT NULL`, name: 'payments_promo_code' },
    { sql: `ALTER TABLE payments ADD COLUMN IF NOT EXISTS promo_discount_type VARCHAR(20) DEFAULT NULL`, name: 'payments_promo_discount_type' },
    { sql: `ALTER TABLE payments ADD COLUMN IF NOT EXISTS promo_discount_value INTEGER DEFAULT NULL`, name: 'payments_promo_discount_value' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_payments_promo ON payments(promo_code)`, name: 'idx_payments_promo' },
    { sql: `CREATE TABLE IF NOT EXISTS promo_codes (id UUID PRIMARY KEY DEFAULT uuid_generate_v4(), code VARCHAR(50) NOT NULL UNIQUE, description VARCHAR(255) DEFAULT NULL, discount_type VARCHAR(20) NOT NULL DEFAULT 'percent', discount_value INTEGER NOT NULL DEFAULT 0, applicable_plans VARCHAR(20)[] DEFAULT NULL, max_uses INTEGER DEFAULT NULL, uses_count INTEGER NOT NULL DEFAULT 0, valid_from TIMESTAMP NOT NULL DEFAULT ${_SQL_NOW}, expires_at TIMESTAMP DEFAULT NULL, is_active BOOLEAN NOT NULL DEFAULT TRUE, created_by UUID REFERENCES users(id), created_at TIMESTAMP DEFAULT ${_SQL_NOW}, updated_at TIMESTAMP DEFAULT ${_SQL_NOW})`, name: 'promo_codes' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_promo_codes_code ON promo_codes(code)`, name: 'idx_promo_codes_code' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_promo_codes_active ON promo_codes(is_active) WHERE is_active = TRUE`, name: 'idx_promo_codes_active' },
    { sql: `CREATE TABLE IF NOT EXISTS user_promo_uses (id UUID PRIMARY KEY DEFAULT uuid_generate_v4(), user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, promo_code_id UUID NOT NULL REFERENCES promo_codes(id) ON DELETE CASCADE, plan_id VARCHAR(20) NOT NULL, billing_cycle VARCHAR(10) NOT NULL, discount_applied INTEGER NOT NULL DEFAULT 0, trial_days_used INTEGER DEFAULT NULL, expected_renewal_price DECIMAL(10,2) DEFAULT NULL, payment_id UUID REFERENCES payments(id), created_at TIMESTAMP DEFAULT ${_SQL_NOW})`, name: 'user_promo_uses' },
    { sql: `ALTER TABLE user_promo_uses DROP CONSTRAINT IF EXISTS user_promo_uses_user_id_promo_code_id_key`, name: 'drop_user_promo_uses_unique' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_user_promo_uses_user ON user_promo_uses(user_id)`, name: 'idx_user_promo_uses_user' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_user_promo_uses_promo ON user_promo_uses(promo_code_id)`, name: 'idx_user_promo_uses_promo' },
    { sql: `CREATE TABLE IF NOT EXISTS features_registry (id VARCHAR(50) PRIMARY KEY, label VARCHAR(100) NOT NULL, description VARCHAR(255) DEFAULT NULL, is_active BOOLEAN NOT NULL DEFAULT TRUE, integration_status VARCHAR(20) NOT NULL DEFAULT 'pending', created_at TIMESTAMP DEFAULT ${_SQL_NOW}, updated_at TIMESTAMP DEFAULT ${_SQL_NOW})`, name: 'features_registry' },
    { sql: `ALTER TABLE features_registry DROP COLUMN IF EXISTS type`, name: 'features_registry_drop_type' },
    { sql: `ALTER TABLE features_registry DROP COLUMN IF EXISTS options`, name: 'features_registry_drop_options' },
    { sql: `ALTER TABLE features_registry ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT ${_SQL_NOW}`, name: 'features_registry_updated_at' },
    { sql: `ALTER TABLE features_registry ADD COLUMN IF NOT EXISTS integration_status VARCHAR(20) NOT NULL DEFAULT 'pending'`, name: 'features_registry_integration_status' },
    { sql: `UPDATE features_registry SET integration_status = 'integrated' WHERE is_active = TRUE AND integration_status = 'pending'`, name: 'features_registry_backfill_integration_status' },
    { sql: `INSERT INTO features_registry (id, label, description, integration_status) VALUES ('telegram', 'Telegram-дайджест', 'Дайджест новостей в Telegram', 'integrated'), ('push', 'Push-уведомления', 'Push-уведомления в браузере/приложении', 'integrated'), ('ai_summary', 'AI-саммари по портфелю', 'AI-анализ портфеля каждый час', 'pending'), ('alerts', 'Sentiment-алерты', 'Уведомления при резком изменении сентимента', 'pending'), ('priority', 'Приоритетная доставка', 'Приоритет обработки новостей', 'pending'), ('early_delivery', 'Ранняя доставка', 'Доступ к новостям на 5 минут раньше', 'pending'), ('custom_thresholds', 'Кастомные пороги', 'Настройка порогов для алертов', 'pending'), ('club_access', 'Club доступ', 'Доступ к закрытому Telegram-чату', 'pending'), ('api_access', 'API доступ', 'Доступ к REST API с токеном', 'pending') ON CONFLICT (id) DO NOTHING`, name: 'features_registry_seed' },
    { sql: `CREATE TABLE IF NOT EXISTS password_reset_codes (id UUID PRIMARY KEY DEFAULT uuid_generate_v4(), user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, code VARCHAR(6) NOT NULL, created_at TIMESTAMPTZ DEFAULT ${_SQL_NOW}, expires_at TIMESTAMPTZ NOT NULL, used_at TIMESTAMPTZ, used BOOLEAN DEFAULT FALSE)`, name: 'password_reset_codes' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_password_reset_codes_user_expires ON password_reset_codes(user_id, expires_at DESC)`, name: 'idx_password_reset_codes_user_expires' },
    // Admin TG alerts
    { sql: `CREATE TABLE IF NOT EXISTS admin_tg_settings (id UUID PRIMARY KEY DEFAULT uuid_generate_v4(), admin_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, tg_chat_id VARCHAR(50) NOT NULL, event_types TEXT[] DEFAULT '{}', is_active BOOLEAN DEFAULT TRUE, created_at TIMESTAMP DEFAULT ${_SQL_NOW}, updated_at TIMESTAMP DEFAULT ${_SQL_NOW}, UNIQUE(admin_user_id))`, name: 'admin_tg_settings' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_admin_tg_settings_active ON admin_tg_settings(is_active)`, name: 'idx_admin_tg_settings_active' },
    // Fact-checking
    { sql: `ALTER TABLE news ADD COLUMN IF NOT EXISTS fact_check_status TEXT NOT NULL DEFAULT 'not_checked'`, name: 'news_fact_check_status' },
    { sql: `ALTER TABLE news ADD COLUMN IF NOT EXISTS fact_check_result JSONB DEFAULT NULL`, name: 'news_fact_check_result' },
    { sql: `ALTER TABLE notification_settings ADD COLUMN IF NOT EXISTS fact_check_email_enabled BOOLEAN DEFAULT TRUE`, name: 'notification_settings_fact_check_email_enabled' },
    { sql: `ALTER TABLE notification_settings ADD COLUMN IF NOT EXISTS fact_check_tg_enabled BOOLEAN DEFAULT TRUE`, name: 'notification_settings_fact_check_tg_enabled' },
    { sql: `CREATE TABLE IF NOT EXISTS fact_check_jobs (id ${USE_SQLITE ? 'TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16))))' : 'UUID PRIMARY KEY DEFAULT uuid_generate_v4()'}, news_id ${USE_SQLITE ? 'TEXT' : 'UUID'} NOT NULL REFERENCES news(id) ON DELETE CASCADE, user_id ${USE_SQLITE ? 'TEXT' : 'UUID'} NOT NULL REFERENCES users(id) ON DELETE CASCADE, status TEXT NOT NULL DEFAULT 'queued', error_message TEXT, attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3, next_retry_at TIMESTAMP, created_at TIMESTAMP DEFAULT ${_SQL_NOW}, updated_at TIMESTAMP DEFAULT ${_SQL_NOW}, UNIQUE(news_id, user_id))`, name: 'fact_check_jobs' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_fact_check_jobs_status ON fact_check_jobs(status)`, name: 'idx_fact_check_jobs_status' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_fact_check_jobs_news_id ON fact_check_jobs(news_id)`, name: 'idx_fact_check_jobs_news_id' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_fact_check_jobs_user_id ON fact_check_jobs(user_id)`, name: 'idx_fact_check_jobs_user_id' },
    // ТЗ-205: маркер атомарного захвата job'а воркером (FOR UPDATE SKIP LOCKED).
    // CHECK не трогаем — маркер в отдельной колонке, диалект-нейтрально.
    { sql: `ALTER TABLE fact_check_jobs ADD COLUMN IF NOT EXISTS locked_at ${USE_SQLITE ? 'TEXT' : 'TIMESTAMPTZ'}`, name: 'fact_check_jobs_locked_at' },
    // ТЗ-271: просмотр результата заказавшим пользователем (плашки в «Непрочитанном»)
    { sql: `ALTER TABLE fact_check_jobs ADD COLUMN IF NOT EXISTS result_seen_at ${USE_SQLITE ? 'TEXT' : 'TIMESTAMPTZ'} NULL`, name: 'fc_jobs_result_seen_at' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_fc_jobs_user_unseen ON fact_check_jobs (user_id, created_at DESC) WHERE result_seen_at IS NULL`, name: 'idx_fc_jobs_user_unseen' },
    // ТЗ-207: разбивка токенов по этапам pipeline (учёт стоимости фактчека)
    { sql: `ALTER TABLE fact_check_sessions ADD COLUMN IF NOT EXISTS tokens_breakdown_json ${USE_SQLITE ? 'TEXT' : 'JSONB'}`, name: 'fc_sessions_tokens_breakdown_json' },
    // ТЗ-272: структурированная диагностика ошибок фактчека (админ-контур)
    { sql: `ALTER TABLE fact_check_sessions ADD COLUMN IF NOT EXISTS error_json ${USE_SQLITE ? 'TEXT' : 'JSONB'} NULL`, name: 'fc_sessions_error_json' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_fc_sessions_started_at ON fact_check_sessions(started_at)`, name: 'idx_fc_sessions_started_at' },
    // ТЗ-207: дедупликация дневного алерта бюджета — максимум 1 алерт/UTC-сутки
    { sql: `CREATE TABLE IF NOT EXISTS fact_check_budget_alerts (alert_date TEXT PRIMARY KEY, cost_usd REAL, checks_count INTEGER, sent_at ${USE_SQLITE ? 'TEXT' : 'TIMESTAMPTZ'})`, name: 'fact_check_budget_alerts' },
    // ТЗ-269: заливка провалившихся первых проверок — 'checked' без результата → 'not_checked'
    { sql: `UPDATE news SET fact_check_status = 'not_checked' WHERE fact_check_status = 'checked' AND fact_check_result IS NULL`, name: 'news_failed_checks_not_checked' },
    // ТЗ-208: флаг factcheck в реестре фич — иначе галочки в Тарифах нет и hasFeature вернёт false
    { sql: USE_SQLITE
        ? `INSERT OR IGNORE INTO features_registry (id, label, description) VALUES ('factcheck', 'Fact-Check', 'Проверка новостей фактчекингом')`
        : `INSERT INTO features_registry (id, label, description, integration_status) VALUES ('factcheck', 'Fact-Check', 'Проверка новостей фактчекингом', 'integrated') ON CONFLICT (id) DO NOTHING`,
      name: 'features_registry_factcheck' },
    // ТЗ-280: флаг ai_fund — доступ к «ИИ хедж-фонду»; ТЗ-293 (27.12):
    // контур переиспользован под TradingAgents, флаг даём premium/club/pro
    { sql: USE_SQLITE
        ? `INSERT OR IGNORE INTO features_registry (id, label, description) VALUES ('ai_fund', 'ИИ-фонд', 'Доступ к «ИИ хедж-фонду» (мульти-агентный анализ тикеров TradingAgents)')`
        : `INSERT INTO features_registry (id, label, description, integration_status) VALUES ('ai_fund', 'ИИ-фонд', 'Доступ к «ИИ хедж-фонду» (мульти-агентный анализ тикеров TradingAgents)', 'integrated') ON CONFLICT (id) DO UPDATE SET label = EXCLUDED.label, description = EXCLUDED.description, is_active = TRUE`,
      name: 'features_registry_ai_fund' },
    { sql: USE_SQLITE
        ? `UPDATE subscription_plans SET features = json_set(features, '$.ai_fund', json('true')), updated_at = datetime('now') WHERE id IN ('premium', 'club', 'pro') AND json_extract(features, '$.ai_fund') IS NULL`
        : `UPDATE subscription_plans SET features = features || '{"ai_fund":true}'::jsonb, updated_at = ${_SQL_NOW} WHERE id IN ('premium', 'club', 'pro') AND features->>'ai_fund' IS NULL`,
      name: 'subscription_plans_ai_fund' },
    // ТЗ-293 (Задача 1в): дневные квоты прогонов. Источник истины для
    // свежих установок — src/migrations/ai_fund_v1.sql (PG); здесь — та же
    // таблица для SQLite-режима и баз, где миграцию ещё накатили вручную.
    { sql: `CREATE TABLE IF NOT EXISTS ai_fund_usage (user_id ${USE_SQLITE ? 'TEXT' : 'UUID'} NOT NULL REFERENCES users(id) ON DELETE CASCADE, day ${USE_SQLITE ? 'TEXT' : 'DATE'} NOT NULL, runs INTEGER NOT NULL DEFAULT 0, updated_at TIMESTAMP DEFAULT ${_SQL_NOW}, PRIMARY KEY (user_id, day))`, name: 'ai_fund_usage_v1' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_ai_fund_usage_day ON ai_fund_usage(day)`, name: 'idx_ai_fund_usage_day' },
    // ТЗ-284 (market-map): фича-флаг монстров стакана — только premium/club
    { sql: USE_SQLITE
        ? `INSERT OR IGNORE INTO features_registry (id, label, description) VALUES ('l2monsters', 'Монстры стакана L2', 'Монстры стакана на странице «Где активность»')`
        : `INSERT INTO features_registry (id, label, description, integration_status) VALUES ('l2monsters', 'Монстры стакана L2', 'Монстры стакана на странице «Где активность»', 'integrated') ON CONFLICT (id) DO NOTHING`,
      name: 'features_registry_l2monsters' },
    { sql: USE_SQLITE
        ? `UPDATE subscription_plans SET features = json_set(features, '$.l2monsters', json('true')), updated_at = datetime('now') WHERE id IN ('premium','club') AND json_extract(features, '$.l2monsters') IS NULL`
        : `UPDATE subscription_plans SET features = features || '{"l2monsters":true}'::jsonb, updated_at = ${_SQL_NOW} WHERE id IN ('premium','club') AND features->>'l2monsters' IS NULL`,
      name: 'subscription_plans_l2monsters' },
    // ТЗ-280-хеджфонд (контур свёрнут 2026-12-25, ручки dormant): отчёты/сессии терминала — запись сервисным токеном, чтение владельцем
    { sql: `CREATE TABLE IF NOT EXISTS hedge_fund_reports (id ${USE_SQLITE ? 'TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16))))' : 'UUID PRIMARY KEY DEFAULT uuid_generate_v4()'}, user_id ${USE_SQLITE ? 'TEXT' : 'UUID'} REFERENCES users(id) ON DELETE SET NULL, session_id VARCHAR(64) NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'running', summary TEXT NOT NULL DEFAULT '', payload ${USE_SQLITE ? 'TEXT' : 'JSONB'} NOT NULL DEFAULT ${USE_SQLITE ? `'{}'` : `'{}'` + '::jsonb'}, created_at ${USE_SQLITE ? 'TEXT' : 'TIMESTAMPTZ'} DEFAULT ${_SQL_NOW}, updated_at ${USE_SQLITE ? 'TEXT' : 'TIMESTAMPTZ'} DEFAULT ${_SQL_NOW})`, name: 'hedge_fund_reports' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_hedge_fund_reports_user_created ON hedge_fund_reports(user_id, created_at DESC)`, name: 'idx_hedge_fund_reports_user_created' },
    // ТЗ-209: многоразовые шеринговые ссылки на результат фактчека (TTL 7 дней, без сгорания)
    { sql: `CREATE TABLE IF NOT EXISTS fact_check_shares (id ${USE_SQLITE ? 'TEXT PRIMARY KEY' : 'UUID PRIMARY KEY DEFAULT uuid_generate_v4()'}, token VARCHAR(64) NOT NULL UNIQUE, news_id ${USE_SQLITE ? 'TEXT' : 'UUID'} NOT NULL REFERENCES news(id) ON DELETE CASCADE, owner_user_id ${USE_SQLITE ? 'TEXT' : 'UUID'} NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at ${USE_SQLITE ? 'TEXT' : 'TIMESTAMPTZ'} NOT NULL, created_at ${USE_SQLITE ? 'TEXT' : 'TIMESTAMPTZ'} DEFAULT ${_SQL_NOW})`, name: 'fact_check_shares' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_fc_shares_owner_exp ON fact_check_shares(owner_user_id, expires_at)`, name: 'idx_fc_shares_owner_exp' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_fc_shares_news ON fact_check_shares(news_id)`, name: 'idx_fc_shares_news' },
    // News slugs for deeplinks
    { sql: `ALTER TABLE news ADD COLUMN IF NOT EXISTS slug VARCHAR(250) UNIQUE`, name: 'news_slug' },
    // TZ_ADMIN2_ANALYTICS_v3_5: user analytics and management columns
    { sql: `ALTER TABLE users ADD COLUMN IF NOT EXISTS is_blocked BOOLEAN DEFAULT FALSE`, name: 'users_is_blocked' },
    { sql: `ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMP`, name: 'users_last_login_at' },
    { sql: `ALTER TABLE users ADD COLUMN IF NOT EXISTS login_count INTEGER DEFAULT 0`, name: 'users_login_count' },
    { sql: `ALTER TABLE users ADD COLUMN IF NOT EXISTS registration_source VARCHAR(50)`, name: 'users_registration_source' },
    { sql: `ALTER TABLE users ADD COLUMN IF NOT EXISTS registration_ip VARCHAR(45)`, name: 'users_registration_ip' },
    { sql: `ALTER TABLE users ADD COLUMN IF NOT EXISTS timezone VARCHAR(50)`, name: 'users_timezone' },
    { sql: `ALTER TABLE users ADD COLUMN IF NOT EXISTS locale VARCHAR(10)`, name: 'users_locale' },
    { sql: `ALTER TABLE users ADD COLUMN IF NOT EXISTS cohort_date DATE`, name: 'users_cohort_date' },
    // ТЗ-157: уникальность username (case-insensitive). Для PG проверка дублей
    // и создание индекса — один атомарный блок: при дублях RAISE с перечнем,
    // индекс не создаётся (миграция встанет с понятным сообщением в логе).
    // Слияние дублей — отдельное решение владельца, этой миграцией не делается.
    {
      sql: USE_SQLITE
        ? `CREATE UNIQUE INDEX IF NOT EXISTS users_username_lower_idx ON users (LOWER(username))`
        : `DO $$
DECLARE
  dupes TEXT;
BEGIN
  SELECT string_agg(u || ' (' || c || ' шт.)', ', ' ORDER BY c DESC) INTO dupes
  FROM (SELECT LOWER(username) u, COUNT(*) c FROM users GROUP BY 1 HAVING COUNT(*) > 1) d;
  IF dupes IS NOT NULL THEN
    RAISE EXCEPTION 'TZ-157: в users есть дубли username: % — слейте дубли, затем перезапустите', dupes;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = 'users_username_lower_idx') THEN
    CREATE UNIQUE INDEX users_username_lower_idx ON users (LOWER(username));
  END IF;
END $$`,
      name: 'users_username_lower_unique_idx'
    },
    { sql: `CREATE TABLE IF NOT EXISTS user_logins (id ${USE_SQLITE ? 'TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16))))' : 'UUID PRIMARY KEY DEFAULT uuid_generate_v4()'}, user_id ${USE_SQLITE ? 'TEXT' : 'UUID'} NOT NULL REFERENCES users(id) ON DELETE CASCADE, login_at TIMESTAMP DEFAULT ${_SQL_NOW}, ip_address VARCHAR(45), user_agent TEXT, platform VARCHAR(20), device_type VARCHAR(20), os VARCHAR(50), browser VARCHAR(50), country VARCHAR(2), created_at TIMESTAMP DEFAULT ${_SQL_NOW})`, name: 'user_logins' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_user_logins_user_id ON user_logins(user_id)`, name: 'idx_user_logins_user_id' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_user_logins_login_at ON user_logins(login_at DESC)`, name: 'idx_user_logins_login_at' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_user_logins_platform ON user_logins(platform)`, name: 'idx_user_logins_platform' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_user_logins_device_type ON user_logins(device_type)`, name: 'idx_user_logins_device_type' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_user_logins_country ON user_logins(country)`, name: 'idx_user_logins_country' },
    { sql: `ALTER TABLE push_notifications_sent ADD COLUMN IF NOT EXISTS title VARCHAR(255)`, name: 'push_notifications_sent_title' },
    { sql: `ALTER TABLE users ADD COLUMN IF NOT EXISTS expiry_notified JSONB DEFAULT '{}'`, name: 'users_expiry_notified' },
    { sql: `ALTER TABLE push_notifications_sent ADD COLUMN IF NOT EXISTS source VARCHAR(50)`, name: 'push_notifications_sent_source' },
    // Broker portfolios V1
    { sql: `CREATE TABLE IF NOT EXISTS broker_keys (id UUID PRIMARY KEY DEFAULT uuid_generate_v4(), user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, broker TEXT NOT NULL CHECK (broker IN ('inside','finam','bcs','other')), label TEXT NOT NULL DEFAULT '', token_encrypted TEXT NOT NULL, token_tail TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok','error')), last_error TEXT, consecutive_failures INTEGER NOT NULL DEFAULT 0, last_synced_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT ${_SQL_NOW}, updated_at TIMESTAMPTZ NOT NULL DEFAULT ${_SQL_NOW})`, name: 'broker_keys' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_broker_keys_user_broker ON broker_keys(user_id, broker)`, name: 'idx_broker_keys_user_broker' },
    { sql: `CREATE TABLE IF NOT EXISTS broker_portfolios (id UUID PRIMARY KEY DEFAULT uuid_generate_v4(), user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, broker TEXT NOT NULL CHECK (broker IN ('inside','finam','bcs','other')), name TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'api' CHECK (source IN ('api','manual','import')), broker_key_id UUID REFERENCES broker_keys(id) ON DELETE SET NULL, last_synced_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT ${_SQL_NOW}, updated_at TIMESTAMPTZ NOT NULL DEFAULT ${_SQL_NOW}, UNIQUE (user_id, broker, name))`, name: 'broker_portfolios' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_broker_portfolios_user_broker_name ON broker_portfolios(user_id, broker, name)`, name: 'idx_broker_portfolios_user_broker_name' },
    { sql: `CREATE TABLE IF NOT EXISTS broker_positions (id UUID PRIMARY KEY DEFAULT uuid_generate_v4(), broker_portfolio_id UUID NOT NULL REFERENCES broker_portfolios(id) ON DELETE CASCADE, ticker TEXT NOT NULL, exchange TEXT NOT NULL DEFAULT 'MOEX', company_name TEXT, quantity NUMERIC(20, 6) NOT NULL, avg_price NUMERIC(20, 6), currency TEXT NOT NULL DEFAULT 'RUB', external_id TEXT, source TEXT NOT NULL DEFAULT 'api' CHECK (source IN ('api','manual','import')), created_at TIMESTAMPTZ NOT NULL DEFAULT ${_SQL_NOW}, updated_at TIMESTAMPTZ NOT NULL DEFAULT ${_SQL_NOW}, UNIQUE (broker_portfolio_id, ticker, exchange))`, name: 'broker_positions' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_broker_positions_portfolio_ticker_exchange ON broker_positions(broker_portfolio_id, ticker, exchange)`, name: 'idx_broker_positions_portfolio_ticker_exchange' },
    { sql: `CREATE TABLE IF NOT EXISTS securities (id UUID PRIMARY KEY DEFAULT uuid_generate_v4(), ticker TEXT NOT NULL, exchange TEXT NOT NULL, short_name TEXT, isin TEXT, sec_type TEXT, source TEXT NOT NULL DEFAULT 'finam', resolved_at TIMESTAMPTZ NOT NULL DEFAULT ${_SQL_NOW}, UNIQUE (ticker, exchange))`, name: 'securities' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_securities_ticker_exchange ON securities(ticker, exchange)`, name: 'idx_securities_ticker_exchange' },
    // TZ-04 v4: functional index for case-insensitive email lookups (login / register / forgot-password / verify-code)
    { sql: `CREATE INDEX IF NOT EXISTS idx_users_lower_email ON users (LOWER(email))`, name: 'idx_users_lower_email' },
    // ADM-J: per-user платёжные lookup'ы (автопродление: lastPayment) и агрегат платежей в /api/admin/users.
    // (status, user_id, paid_at DESC): равенство status+user_id → порядок по paid_at для LIMIT 1;
    // для GROUP BY user_id по status='completed' даёт сортированный index-only scan (amount в INCLUDE).
    { sql: `CREATE INDEX IF NOT EXISTS idx_payments_status_user_paid ON payments(status, user_id, paid_at DESC) INCLUDE (amount)`, name: 'idx_payments_status_user_paid' },
    // ADM-J: крон processScheduledDowngrades (каждые 5 мин) — частичный индекс, держит только строки с scheduled-даунгрейдом
    { sql: `CREATE INDEX IF NOT EXISTS idx_users_scheduled_downgrade ON users(subscription_expires_at) WHERE scheduled_plan_downgrade IS NOT NULL`, name: 'idx_users_scheduled_downgrade' },
    // ADM-J: grace/expiry-запросы sendSubscriptionReminders и pass-1 даунгрейдов (диапазоны по expires_at)
    { sql: `CREATE INDEX IF NOT EXISTS idx_users_expires_at ON users(subscription_expires_at) WHERE subscription_expires_at IS NOT NULL`, name: 'idx_users_expires_at' },
    // ADM-J: ORDER BY created_at DESC LIMIT 500 в GET /api/admin/users
    { sql: `CREATE INDEX IF NOT EXISTS idx_users_created_at ON users(created_at DESC)`, name: 'idx_users_created_at' },
    // TZ-07 v2: composite index for tag-news lookups in getUserTagsFull
    { sql: `CREATE INDEX IF NOT EXISTS idx_news_tag_links_tag_news ON news_tag_links(tag_id, news_id)`, name: 'idx_news_tag_links_tag_news' },
    // TZ-6.2: partial index for batched wakeUp of no-tags articles (must run at boot; /migrate-v3 is not always called on prod)
    { sql: `CREATE INDEX IF NOT EXISTS idx_news_no_tags_wakeup ON news(id) WHERE sentiment_source = 'no-tags' AND (matched_tags IS NULL OR matched_tags = '{}')`, name: 'idx_news_no_tags_wakeup' },
    // TZ-7: GIN-индекс для matched_tags && $1 (лента /api/news) и агрегации /admin/tags.
    // Без него оба запроса делают seq scan по всей таблице news и падают по statement_timeout (30s)
    // под параллельной нагрузкой NewsProcessor/RSS. Существует только в schema.sql (fresh installs),
    // на проде индекса никогда не было.
    { sql: `CREATE INDEX IF NOT EXISTS idx_news_matched_tags_gin ON news USING GIN (matched_tags)`, name: 'idx_news_matched_tags_gin' },
    // TZ-7.2/7.6: ANALYZE news перенесён из бут-миграций в отложенный фоновый запуск,
    // т.к. на проде полный ANALYZE ~126k строк не успевал за 30s в первые минуты старта.
    // TZ_CALENDAR: canonical investor calendar events + raw slices + source metadata
    {
      sql: `CREATE TABLE IF NOT EXISTS calendar_events (
        id                 ${USE_SQLITE ? 'TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16))))' : 'UUID PRIMARY KEY DEFAULT uuid_generate_v4()'},
        date        DATE NOT NULL,
        weekday     VARCHAR(2) NOT NULL,
        title       TEXT NOT NULL,
        kind        VARCHAR(10) NOT NULL,
        status      VARCHAR(10) NOT NULL,
        company     VARCHAR(100) NOT NULL,
        ticker      VARCHAR(10) NOT NULL,
        uploaded_at TIMESTAMP DEFAULT ${_SQL_NOW},
        sources     TEXT,
        possible_duplicate ${USE_SQLITE ? 'INTEGER DEFAULT 0' : 'BOOLEAN DEFAULT FALSE'},
        tag_ids     TEXT,
        UNIQUE (date, title, kind, ticker)
      )`,
      name: 'calendar_events'
    },
    { sql: `CREATE INDEX IF NOT EXISTS idx_calendar_events_date ON calendar_events(date)`, name: 'idx_calendar_events_date' },
    {
      sql: `CREATE TABLE IF NOT EXISTS calendar_events_raw (
        id              ${USE_SQLITE ? 'TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16))))' : 'UUID PRIMARY KEY DEFAULT gen_random_uuid()'},
        source          VARCHAR(20) NOT NULL,
        date            DATE NOT NULL,
        weekday         VARCHAR(2) NOT NULL,
        title           TEXT NOT NULL,
        kind            VARCHAR(10) NOT NULL,
        status          VARCHAR(10) NOT NULL,
        company         VARCHAR(100) NOT NULL,
        ticker          VARCHAR(10) NOT NULL,
        uploaded_at     TIMESTAMP DEFAULT ${_SQL_NOW},
        tombstone_key   TEXT,
        original_title  TEXT
      )`,
      name: 'calendar_events_raw'
    },
    { sql: `CREATE INDEX IF NOT EXISTS idx_cal_raw_source ON calendar_events_raw(source)`, name: 'idx_cal_raw_source' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_cal_raw_key ON calendar_events_raw(date, ticker)`, name: 'idx_cal_raw_key' },
    {
      sql: `CREATE TABLE IF NOT EXISTS calendar_sources (
        source              VARCHAR(20) PRIMARY KEY,
        uploaded_at         TIMESTAMP,
        last_stale_alert_at TIMESTAMP
      )`,
      name: 'calendar_sources'
    },
    {
      sql: `CREATE TABLE IF NOT EXISTS calendar_meta (
        id                  INTEGER PRIMARY KEY CHECK (id = 1),
        uploaded_at         TIMESTAMP DEFAULT ${_SQL_NOW},
        last_stale_alert_at TIMESTAMP
      )`,
      name: 'calendar_meta'
    },
    // TZ 11.11 / v3.0: news heatmap daily aggregate tables (read-only contour)
    {
      sql: `CREATE TABLE IF NOT EXISTS news_tag_daily (
        tag_id    TEXT NOT NULL,
        day_msk   DATE NOT NULL,
        stories   INT NOT NULL DEFAULT 0,
        pos       INT NOT NULL DEFAULT 0,
        neg       INT NOT NULL DEFAULT 0,
        resonance INT NOT NULL DEFAULT 0,
        PRIMARY KEY (tag_id, day_msk)
      )`,
      name: 'news_tag_daily'
    },
    {
      sql: `CREATE TABLE IF NOT EXISTS user_portfolio_daily (
        user_id   ${USE_SQLITE ? 'TEXT' : 'UUID'} NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        day_msk   DATE NOT NULL,
        stories   INT NOT NULL DEFAULT 0,
        pos       INT NOT NULL DEFAULT 0,
        neg       INT NOT NULL DEFAULT 0,
        resonance INT NOT NULL DEFAULT 0,
        PRIMARY KEY (user_id, day_msk)
      )`,
      name: 'user_portfolio_daily'
    },
    {
      sql: `CREATE TABLE IF NOT EXISTS user_portfolio_daily_meta (
        user_id    ${USE_SQLITE ? 'TEXT PRIMARY KEY' : 'UUID PRIMARY KEY'} REFERENCES users(id) ON DELETE CASCADE,
        tags_hash  TEXT NOT NULL,
        rebuilt_at ${USE_SQLITE ? 'TIMESTAMP' : 'TIMESTAMPTZ'} NOT NULL DEFAULT ${_SQL_NOW}
      )`,
      name: 'user_portfolio_daily_meta'
    },
    {
      sql: `CREATE TABLE IF NOT EXISTS news_all_daily (
        day_msk   DATE PRIMARY KEY,
        stories   INT NOT NULL DEFAULT 0,
        pos       INT NOT NULL DEFAULT 0,
        neg       INT NOT NULL DEFAULT 0,
        resonance INT NOT NULL DEFAULT 0
      )`,
      name: 'news_all_daily'
    },
    // ТЗ-99: частичный индекс по кластеризованным новостям. CTE ranked
    // (позиция в кластере) идёт index-only scan'ом вместо seq scan всей
    // таблицы news: без него запрос списков деградировал на +60% (замер
    // на проде 2026-09-14, деградация выше порога 20% из приёмки ТЗ-99).
    {
      sql: `CREATE INDEX IF NOT EXISTS idx_news_clustered ON news (cluster_id, published_at) INCLUDE (id) WHERE cluster_id IS NOT NULL`,
      name: 'idx_news_clustered'
    },
    // TZ_FACTCHECK_PAGE v1.3 §8: ad-hoc фактчекинг — таблица проверок.
    // is_public DEFAULT FALSE: все проверки частные, публикация — v2 (§2 п.4).
    {
      sql: `CREATE TABLE IF NOT EXISTS fact_check_requests (
        id ${USE_SQLITE ? 'TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16))))' : 'UUID PRIMARY KEY DEFAULT uuid_generate_v4()'},
        user_id ${USE_SQLITE ? 'TEXT' : 'UUID'} NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        input_type TEXT NOT NULL CHECK (input_type IN ('text','url','image','file')),
        input_raw TEXT,
        input_hash TEXT,
        title TEXT,
        extracted_text TEXT,
        status TEXT NOT NULL DEFAULT 'queued',
        result ${USE_SQLITE ? 'TEXT' : 'JSONB'},
        error_message TEXT,
        is_public ${USE_SQLITE ? 'INTEGER' : 'BOOLEAN'} NOT NULL DEFAULT FALSE,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_retry_at ${USE_SQLITE ? 'TIMESTAMP' : 'TIMESTAMPTZ'},
        created_at ${USE_SQLITE ? 'TIMESTAMP' : 'TIMESTAMPTZ'} DEFAULT ${_SQL_NOW},
        updated_at ${USE_SQLITE ? 'TIMESTAMP' : 'TIMESTAMPTZ'} DEFAULT ${_SQL_NOW}
      )`,
      name: 'fact_check_requests'
    },
    { sql: `CREATE INDEX IF NOT EXISTS idx_fact_check_requests_user_created ON fact_check_requests (user_id, created_at DESC)`, name: 'idx_fcr_user_created' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_fact_check_requests_status ON fact_check_requests (status)`, name: 'idx_fcr_status' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_fact_check_requests_input_hash ON fact_check_requests (input_hash)`, name: 'idx_fcr_input_hash' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_fact_check_requests_public ON fact_check_requests (is_public, status, created_at DESC)`, name: 'idx_fcr_public' },
    // Согласие на передачу файлов оператору ИИ (§5); NULL — не давал/отозвал
    { sql: `ALTER TABLE users ADD COLUMN IF NOT EXISTS ai_file_consent_at ${USE_SQLITE ? 'TIMESTAMP' : 'TIMESTAMPTZ'}`, name: 'users_ai_file_consent_at' },
    // Страховка (§14.4 п.4): любые существующие данные — всегда частные
    { sql: `UPDATE fact_check_requests SET is_public = FALSE WHERE is_public != FALSE`, name: 'fact_check_requests_is_public_false' },
    // ТЗ-100 v14 (Задача 5): покупка курсов через ЮKassa. product_type
    // отделяет курсовые платежи от подписочных: весь подписочный контур
    // (webhook, /status, /confirm) ветвится по этой колонке.
    { sql: `ALTER TABLE payments ADD COLUMN IF NOT EXISTS product_type VARCHAR(20) NOT NULL DEFAULT 'subscription'`, name: 'payments_product_type' },
    { sql: `ALTER TABLE payments ADD COLUMN IF NOT EXISTS product_ref VARCHAR(64) DEFAULT NULL`, name: 'payments_product_ref' },
    // ТЗ-190: статистика безопасности /mcp — ежедневные счётчики (базовая
    // линия + алертинг) и лента алертов для админ-табы «МСП». Дни —
    // календарные, Europe/Moscow; строки пишет securityStats.ts, оценку —
    // startMcpSecurityCron (06:40 МСК).
    { sql: `CREATE TABLE IF NOT EXISTS mcp_security_daily (day DATE PRIMARY KEY, requests_total INTEGER NOT NULL DEFAULT 0, auth_fail_401 INTEGER NOT NULL DEFAULT 0, auth_limited_429 INTEGER NOT NULL DEFAULT 0, token_limited_429 INTEGER NOT NULL DEFAULT 0, created_at TIMESTAMP DEFAULT ${_SQL_NOW}, updated_at TIMESTAMP DEFAULT ${_SQL_NOW})`, name: 'mcp_security_daily' },
    { sql: `CREATE TABLE IF NOT EXISTS mcp_security_daily_ips (day DATE NOT NULL, ip VARCHAR(45) NOT NULL, PRIMARY KEY (day, ip))`, name: 'mcp_security_daily_ips' },
    { sql: `CREATE TABLE IF NOT EXISTS mcp_security_alerts (id ${USE_SQLITE ? 'TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16))))' : 'UUID PRIMARY KEY DEFAULT uuid_generate_v4()'}, day DATE NOT NULL, metric VARCHAR(40) NOT NULL, value DOUBLE PRECISION NOT NULL, threshold DOUBLE PRECISION, detail TEXT, created_at TIMESTAMP DEFAULT ${_SQL_NOW}, UNIQUE(day, metric))`, name: 'mcp_security_alerts' },
    // ТЗ-182 v15 — клиентские портфели (модуль-песочница advisor_*). Ноль ALTER'ов
    // к таблицам ядра; единственное касание ядра — инертный конфиг
    // subscription_plans.portfolio_limit (каталог тарифов).
    { sql: `ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS portfolio_limit INTEGER NOT NULL DEFAULT 0`, name: 'subscription_plans_portfolio_limit' },
    // Энтитлмент multi_portfolio = portfolio_limit ≥ 1: фича автоматически
    // проставляется в features тарифов с ненулевым лимитом (идемпотентно).
    { sql: USE_SQLITE
        ? `UPDATE subscription_plans SET features = json_set(features, '$.multi_portfolio', 1), updated_at = datetime('now') WHERE portfolio_limit > 0 AND json_extract(features, '$.multi_portfolio') IS NULL`
        : `UPDATE subscription_plans SET features = features || '{"multi_portfolio":true}'::jsonb, updated_at = ${_SQL_NOW} WHERE portfolio_limit > 0 AND features->>'multi_portfolio' IS NULL`,
      name: 'subscription_plans_multi_portfolio_feature' },
    { sql: USE_SQLITE
        ? `INSERT OR IGNORE INTO features_registry (id, label, description) VALUES ('multi_portfolio', 'Клиентские портфели', 'Несколько именованных клиентских портфелей Adviser (ТЗ-182)')`
        : `INSERT INTO features_registry (id, label, description, integration_status) VALUES ('multi_portfolio', 'Клиентские портфели', 'Несколько именованных клиентских портфелей Adviser (ТЗ-182)', 'pending') ON CONFLICT (id) DO NOTHING`,
      name: 'features_registry_multi_portfolio' },
    { sql: `CREATE TABLE IF NOT EXISTS advisor_clients (id ${USE_SQLITE ? 'INTEGER PRIMARY KEY AUTOINCREMENT' : 'SERIAL PRIMARY KEY'}, advisor_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, name TEXT NOT NULL, notes TEXT, is_archived BOOLEAN NOT NULL DEFAULT FALSE, sort_order INTEGER NOT NULL DEFAULT 0, last_alert_neg_at TIMESTAMP, last_alert_pos_at TIMESTAMP, created_at TIMESTAMP DEFAULT ${_SQL_NOW})`, name: 'advisor_clients' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_advisor_clients_user ON advisor_clients(advisor_user_id)`, name: 'idx_advisor_clients_user' },
    { sql: `CREATE TABLE IF NOT EXISTS advisor_client_tags (id ${USE_SQLITE ? 'INTEGER PRIMARY KEY AUTOINCREMENT' : 'SERIAL PRIMARY KEY'}, client_id INTEGER NOT NULL REFERENCES advisor_clients(id) ON DELETE CASCADE, tag_id VARCHAR(50), tag_name TEXT NOT NULL, tag_type TEXT, created_at TIMESTAMP DEFAULT ${_SQL_NOW})`, name: 'advisor_client_tags' },
    // Уникальность (client_id, tag_name) — регистрозависимая, как UNIQUE портфелей ядра;
    // жёсткий UNIQUE по LOWER(name) — backlog ТЗ-182.
    { sql: `CREATE UNIQUE INDEX IF NOT EXISTS idx_advisor_client_tags_uniq ON advisor_client_tags(client_id, tag_name)`, name: 'idx_advisor_client_tags_uniq' },
    { sql: `CREATE TABLE IF NOT EXISTS advisor_summaries (client_id INTEGER NOT NULL REFERENCES advisor_clients(id) ON DELETE CASCADE, period_hours INTEGER NOT NULL, summary TEXT NOT NULL, articles_count INTEGER NOT NULL, sentiment_mix ${USE_SQLITE ? 'TEXT' : 'JSONB'}, tags_snapshot ${USE_SQLITE ? 'TEXT' : 'JSONB'}, generated_at TIMESTAMP DEFAULT ${_SQL_NOW}, PRIMARY KEY (client_id, period_hours))`, name: 'advisor_summaries' },
    { sql: `CREATE TABLE IF NOT EXISTS advisor_tasks (id ${USE_SQLITE ? 'INTEGER PRIMARY KEY AUTOINCREMENT' : 'SERIAL PRIMARY KEY'}, client_id INTEGER NOT NULL REFERENCES advisor_clients(id) ON DELETE CASCADE, advisor_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, title TEXT NOT NULL, due_date DATE, source_event_id UUID, is_done BOOLEAN NOT NULL DEFAULT FALSE, remind_at TIMESTAMP, remind_channels TEXT, reminded_at TIMESTAMP, created_at TIMESTAMP DEFAULT ${_SQL_NOW})`, name: 'advisor_tasks' },
    { sql: `CREATE UNIQUE INDEX IF NOT EXISTS idx_advisor_tasks_event ON advisor_tasks(client_id, source_event_id) WHERE source_event_id IS NOT NULL`, name: 'idx_advisor_tasks_event' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_advisor_tasks_user ON advisor_tasks(advisor_user_id) WHERE is_done = FALSE`, name: 'idx_advisor_tasks_user' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_advisor_tasks_remind ON advisor_tasks(remind_at) WHERE reminded_at IS NULL AND is_done = FALSE`, name: 'idx_advisor_tasks_remind' },
    { sql: `CREATE TABLE IF NOT EXISTS advisor_settings (user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, summary_slots TEXT, telegram_chat_id TEXT, notify_prefs TEXT, created_at TIMESTAMP DEFAULT ${_SQL_NOW})`, name: 'advisor_settings' },
    // ТЗ-193: заметки клиента — до 5 штук (лента вместо одиночной колонки notes)
    { sql: `CREATE TABLE IF NOT EXISTS advisor_notes (id ${USE_SQLITE ? 'INTEGER PRIMARY KEY AUTOINCREMENT' : 'SERIAL PRIMARY KEY'}, client_id INTEGER NOT NULL REFERENCES advisor_clients(id) ON DELETE CASCADE, text TEXT NOT NULL, created_at TIMESTAMP DEFAULT ${_SQL_NOW}, updated_at TIMESTAMP)`, name: 'advisor_notes' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_advisor_notes_client ON advisor_notes(client_id, created_at DESC)`, name: 'idx_advisor_notes_client' },
    // ТЗ-193: миграция существующей одиночной заметки в первую запись ленты
    // (идемпотентна по NOT EXISTS; колонка advisor_clients.notes остаётся
    // нетронутой — песочница, откат кода без потерь данных).
    { sql: `INSERT INTO advisor_notes (client_id, text, created_at) SELECT id, trim(notes), created_at FROM advisor_clients WHERE notes IS NOT NULL AND trim(notes) <> '' AND NOT EXISTS (SELECT 1 FROM advisor_notes n WHERE n.client_id = advisor_clients.id)`, name: 'advisor_notes_migrate' },
    // TZ-197-club: закрытый Telegram-канал «Клуб» — членство и контроль доступа
    // по тарифу (PG: src/migrations/telegram_club_v1.sql; SQLite-зеркало —
    // initSQLiteSchema, дублёр ниже нужен для старых SQLite-файлов).
    { sql: `CREATE TABLE IF NOT EXISTS telegram_club_members (
      user_id ${USE_SQLITE ? 'TEXT' : 'UUID'} PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      tg_user_id VARCHAR(32),
      invite_link TEXT,
      status VARCHAR(16) NOT NULL DEFAULT 'invited',
      invited_at TIMESTAMP DEFAULT ${_SQL_NOW},
      joined_at TIMESTAMP,
      kicked_at TIMESTAMP,
      kick_reason VARCHAR(32),
      is_manual ${USE_SQLITE ? 'INTEGER' : 'BOOLEAN'} NOT NULL DEFAULT FALSE,
      manual_revoked_at TIMESTAMP DEFAULT NULL,
      updated_at TIMESTAMP DEFAULT ${_SQL_NOW}
    )`, name: 'telegram_club_v1' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_tg_club_members_status ON telegram_club_members(status)`, name: 'idx_tg_club_members_status' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_tg_club_members_tg_user ON telegram_club_members(tg_user_id)`, name: 'idx_tg_club_members_tg_user' },
    // ТЗ-218: карусель саммари бакетов «Пока вас не было»
    { sql: `CREATE TABLE IF NOT EXISTS user_bucket_reads (
      user_id ${USE_SQLITE ? 'TEXT' : 'UUID'} NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      bucket_start ${USE_SQLITE ? 'TEXT' : 'TIMESTAMPTZ'} NOT NULL,
      bucket_end ${USE_SQLITE ? 'TEXT' : 'TIMESTAMPTZ'} NOT NULL,
      viewed_at ${USE_SQLITE ? 'TEXT' : 'TIMESTAMPTZ'} NOT NULL DEFAULT ${_SQL_NOW},
      PRIMARY KEY (user_id, bucket_start)
    )`, name: 'user_bucket_reads' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_ubr_user ON user_bucket_reads(user_id)`, name: 'idx_ubr_user' },
    { sql: `CREATE TABLE IF NOT EXISTS bucket_summaries (
      user_id ${USE_SQLITE ? 'TEXT' : 'UUID'} NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      tags_hash VARCHAR(64) NOT NULL,
      range_start ${USE_SQLITE ? 'TEXT' : 'TIMESTAMPTZ'} NOT NULL,
      range_end ${USE_SQLITE ? 'TEXT' : 'TIMESTAMPTZ'} NOT NULL,
      variant VARCHAR(8) NOT NULL DEFAULT 'bucket',
      summary TEXT NOT NULL,
      top_news ${USE_SQLITE ? 'TEXT' : 'JSONB'} NOT NULL,
      model VARCHAR(32) NOT NULL,
      generated_at ${USE_SQLITE ? 'TEXT' : 'TIMESTAMPTZ'} NOT NULL DEFAULT ${_SQL_NOW},
      PRIMARY KEY (user_id, tags_hash)
    )`, name: 'bucket_summaries' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_bs_cleanup ON bucket_summaries(range_end)`, name: 'idx_bs_cleanup' },
    // TZ-283: «Итоги недели» по тегу — саммари LLM (cron пн 06:30 МСК). Свежая установка и прод догоняются одним statement.
    { sql: `CREATE TABLE IF NOT EXISTS tag_weekly_summaries (
      tag_id VARCHAR(50) NOT NULL REFERENCES user_defined_tags(tag_id) ON DELETE CASCADE,
      week_start ${USE_SQLITE ? 'TEXT' : 'DATE'} NOT NULL,
      bullets ${USE_SQLITE ? 'TEXT' : 'JSONB'} NOT NULL,
      model VARCHAR(32) NOT NULL,
      created_at ${USE_SQLITE ? 'TEXT' : 'TIMESTAMPTZ'} NOT NULL DEFAULT ${_SQL_NOW},
      PRIMARY KEY (tag_id, week_start)
    )`, name: 'tag_weekly_summaries' },
    // TZ-283 Задача 1: стартовый маппинг тег→инструмент. Источник истины — enriched_data.symbol
    // (формат TICKER@MIC, резолвит buildInstrumentsForTags/marketPublic). Админ правит руками в БД.
    // Тикеры сверены со справочником Finam: BZ (Brent, SPBX), USDRUB_TOM (MOEX), GOLD (SPBX).
    { sql: USE_SQLITE
        ? `UPDATE user_defined_tags SET enriched_data = json_set(COALESCE(enriched_data, '{}'), '$.symbol', 'BZ@SPBX') WHERE tag_name = 'Нефть' AND json_extract(enriched_data, '$.symbol') IS NULL`
        : `UPDATE user_defined_tags SET enriched_data = COALESCE(enriched_data, '{}'::jsonb) || '{"symbol":"BZ@SPBX"}'::jsonb WHERE tag_name = 'Нефть' AND (enriched_data->>'symbol') IS NULL`,
      name: 'tag_instrument_seed_neft' },
    { sql: USE_SQLITE
        ? `UPDATE user_defined_tags SET enriched_data = json_set(COALESCE(enriched_data, '{}'), '$.symbol', 'USDRUB_TOM@MISX') WHERE tag_name = 'Рубль' AND json_extract(enriched_data, '$.symbol') IS NULL`
        : `UPDATE user_defined_tags SET enriched_data = COALESCE(enriched_data, '{}'::jsonb) || '{"symbol":"USDRUB_TOM@MISX"}'::jsonb WHERE tag_name = 'Рубль' AND (enriched_data->>'symbol') IS NULL`,
      name: 'tag_instrument_seed_rubl' },
    { sql: USE_SQLITE
        ? `UPDATE user_defined_tags SET enriched_data = json_set(COALESCE(enriched_data, '{}'), '$.symbol', 'GOLD@SPBX') WHERE tag_name = 'Сырьё' AND json_extract(enriched_data, '$.symbol') IS NULL`
        : `UPDATE user_defined_tags SET enriched_data = COALESCE(enriched_data, '{}'::jsonb) || '{"symbol":"GOLD@SPBX"}'::jsonb WHERE tag_name = 'Сырьё' AND (enriched_data->>'symbol') IS NULL`,
      name: 'tag_instrument_seed_syryo' },
    // TZ-286: служебный юзер System — владелец фабричных автотегов. Идемпотентно:
    // не вставляем, если юзер с таким email уже есть (защита от users_username_lower_idx);
    // ON CONFLICT (id) — от повторных бутов. Резолв id в рантайме — tagFactory.resolveSystemUserId.
    { sql: `INSERT INTO users (id, email, username, password_hash, is_verified)
      SELECT '00000000-0000-0000-0000-000000000001', 'system@pulse.internal', 'System', '!locked-no-login!', TRUE
      WHERE NOT EXISTS (SELECT 1 FROM users WHERE email = 'system@pulse.internal')
      ON CONFLICT (id) DO NOTHING`,
      name: 'seed_system_user' },
    // ТЗ-184: инжест TG-каналов через RSS (эпик ТЗ-182, этап 1). PG-полный
    // DDL — в src/migrations/tg_ingest_v2.sql (+ POST /migrate-tg-ingest);
    // здесь boot-apply идемпотентно создаёт таблицы на обеих диалектах
    // (TIMESTAMP вместо TIMESTAMPTZ: SQLite-шим конвертит его в TEXT,
    // TEXTTZ был бы syntax error; время всегда ходит ISO-строками с Z).
    { sql: `CREATE TABLE IF NOT EXISTS tg_channels (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      rss_url TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      username TEXT,
      author_type TEXT NOT NULL CHECK (author_type IN ('broker','company','blogger','gov')),
      source_type TEXT NOT NULL DEFAULT 'rss' CHECK (source_type IN ('rss','mtproto')),
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      last_fetch_at TIMESTAMP,
      last_post_at TIMESTAMP,
      last_error TEXT,
      added_by UUID REFERENCES users(id),
      created_at TIMESTAMP NOT NULL DEFAULT ${_SQL_NOW}
    )`,
      name: 'tg_channels' },
    { sql: `CREATE TABLE IF NOT EXISTS tg_posts (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      channel_id UUID NOT NULL REFERENCES tg_channels(id),
      external_id TEXT,
      content_hash TEXT NOT NULL,
      text TEXT NOT NULL,
      edited_text TEXT,
      edit_detected_at TIMESTAMP,
      posted_at TIMESTAMP NOT NULL,
      fetched_at TIMESTAMP NOT NULL DEFAULT ${_SQL_NOW},
      permalink TEXT,
      UNIQUE(channel_id, external_id),
      UNIQUE(channel_id, content_hash)
    )`,
      name: 'tg_posts' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_tg_posts_channel_date ON tg_posts(channel_id, posted_at DESC)`,
      name: 'idx_tg_posts_channel_date' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_tg_posts_posted_at ON tg_posts(posted_at DESC)`,
      name: 'idx_tg_posts_posted_at' },
    // ТЗ-294 v1.2 (бэкпорт в ТЗ-184): персистентный error_streak каналов —
    // стрик ошибок фида в колонке БД вместо in-memory Map: переживает рестарт,
    // читается админ-роутом/healthcheck из колонки. Идемпотентно
    // (IF NOT EXISTS; SQLite-шим runMigration дедупит по PRAGMA table_info).
    { sql: `ALTER TABLE tg_channels ADD COLUMN IF NOT EXISTS error_streak INT NOT NULL DEFAULT 0`,
      name: 'tg_channels_error_streak' },
    // ТЗ-185: LLM-классификация TG-постов (тип/сентимент/темы, эпик ТЗ-182
    // этап 2). PG-полный DDL — в src/migrations/tg_analysis_v2.sql; здесь
    // boot-apply идемпотентно создаёт таблицу на обеих диалектах
    // (кросс-диалектные типы по паттерну fact_check_jobs: UUID→TEXT,
    // TEXT[]→JSON-строка, TIMESTAMP вместо TIMESTAMPTZ — SQLite-шим).
    { sql: `CREATE TABLE IF NOT EXISTS tg_post_analysis (
      post_id ${USE_SQLITE ? 'TEXT' : 'UUID'} PRIMARY KEY REFERENCES tg_posts(id) ON DELETE CASCADE,
      post_type TEXT NOT NULL CHECK (post_type IN
        ('forecast','forecast_conditional','trade','review','opinion','news','noise')),
      sentiment TEXT NOT NULL CHECK (sentiment IN ('positive','negative','neutral')),
      sentiment_score SMALLINT NOT NULL DEFAULT 0,
      topics ${USE_SQLITE ? 'TEXT' : 'TEXT[]'} NOT NULL DEFAULT ${USE_SQLITE ? `'[]'` : `'{}'`},
      tickers_mentioned ${USE_SQLITE ? 'TEXT' : 'TEXT[]'} NOT NULL DEFAULT ${USE_SQLITE ? `'[]'` : `'{}'`},
      llm_model TEXT NOT NULL,
      llm_attempts INTEGER NOT NULL DEFAULT 0,
      llm_error TEXT,
      analyzed_at TIMESTAMP NOT NULL DEFAULT ${_SQL_NOW}
    )`,
      name: 'tg_post_analysis' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_tg_analysis_type ON tg_post_analysis(post_type)`,
      name: 'idx_tg_analysis_type' },
    { sql: `CREATE INDEX IF NOT EXISTS idx_tg_analysis_sentiment ON tg_post_analysis(sentiment)`,
      name: 'idx_tg_analysis_sentiment' },
    // ТЗ-185 v2 (2026-12-29): таксономия +тип idea (решение владельца после
    // ручной разметки). CHECK-констрейнт post_type пересоздаём идемпотентно;
    // PG-полный DDL — src/migrations/tg_analysis_v3.sql. В SQLite CREATE TABLE
    // выше (IF NOT EXISTS) не пересоздаёт старые dev-файлы — допустимо, dev-БД
    // пересоздаются; свежие получат 8 типов сразу.
    { sql: USE_SQLITE ? 'SELECT 1' : `ALTER TABLE tg_post_analysis DROP CONSTRAINT IF EXISTS tg_post_analysis_post_type_check`,
      name: 'tg_analysis_drop_type_check' },
    { sql: USE_SQLITE ? 'SELECT 1' : `ALTER TABLE tg_post_analysis ADD CONSTRAINT tg_post_analysis_post_type_check
      CHECK (post_type IN ('forecast','forecast_conditional','trade','idea','review','opinion','news','noise'))`,
      name: 'tg_analysis_type_check_v3' },
    // ТЗ-188: саммари дня «что в фокусе» для ленты экспертов (хаб). Таблица
    // в ОСНОВНОЙ БД (query-фасад): summary — клиентский артефакт хаба,
    // данные постов читаются из pulse_opinions через oquery. Кросс-диалектные
    // типы по паттерну выше (DATE→TEXT, JSONB→TEXT, TIMESTAMP вместо TIMESTAMPTZ).
    { sql: `CREATE TABLE IF NOT EXISTS hub_daily_summary (
      date ${USE_SQLITE ? 'TEXT' : 'DATE'} PRIMARY KEY,
      payload ${USE_SQLITE ? 'TEXT' : 'JSONB'} NOT NULL,
      posts_count INTEGER NOT NULL,
      model TEXT NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT ${_SQL_NOW}
    )`,
      name: 'hub_daily_summary' },
  ];
  for (const m of migrations) {
    try {
      await runMigration(m.sql, m.name);
    } catch (e: any) {
      console.log(`[DB] Migration warning for ${m.name}:`, e.message);
    }
  }

  // ─── ТЗ-294 M3: boot-apply миграций контура «Мнения» в БД pulse_opinions ──
  // Вариант третий, отдельно от основной БД: opinions_v1.sql через oquery
  // сразу после подключения poolOpinions (контур фоновый, ручной endpoint
  // не нужен). Идемпотентна (IF NOT EXISTS). Требует provisioning второй БД
  // (M2, разовый SQL-ранбук для интегратора) — без него apply честно падает
  // с ошибкой в лог, новостной контур не затронут. В SQLite-режиме схему
  // создаёт initSQLiteOpinionsSchema() — здесь пропускаем.
  if (!USE_SQLITE) {
    try {
      const fsOpinions = await import('fs');
      const pathOpinions = await import('path');
      // __dirname = /app/dist; opinions_v1.sql копируется в dist/migrations через Dockerfile
      const opinionsSqlPath = pathOpinions.join(__dirname, 'migrations', 'opinions_v1.sql');
      // Стрип комментариев ДО split(';') — иначе «;» внутри «-- комментария»
      // разрезает statement (класс инцидента ТЗ-215; поймано боем: «syntax error
      // at end of input»).
      const opinionsSqlRaw = fsOpinions.readFileSync(opinionsSqlPath, 'utf-8');
      const opinionsSql = opinionsSqlRaw
        .split('\n')
        .map((line: string) => {
          const ci = line.indexOf('--');
          return ci >= 0 ? line.slice(0, ci) : line;
        })
        .join('\n');
      for (const stmt of opinionsSql.split(';').map((s: string) => s.trim()).filter(Boolean)) {
        await oquery(stmt);
      }
      console.log('[DB] opinions_v1.sql applied to pulse_opinions (boot-apply via oquery, idempotent)');
    } catch (e: any) {
      console.error('[DB] opinions_v1.sql boot-apply failed (pulse_opinions недоступна? нужен provisioning M2):', e.message);
    }
  }

  // ─── ТЗ-185→«Мнения»: boot-apply opinions_analysis_v1.sql в pulse_opinions ─
  // Зеркало tg_post_analysis (ТЗ-185) на контур «Мнения»: opinion_post_analysis
  // через oquery, тем же стрипом комментариев (класс инцидента ТЗ-215).
  // SQLite-режим: схему создаёт initSQLiteOpinionsSchema() — пропускаем.
  if (!USE_SQLITE) {
    try {
      const fsOp = await import('fs');
      const pathOp = await import('path');
      // __dirname = /app/dist; opinions_analysis_v1.sql копируется в dist/migrations через Dockerfile
      const opSqlPath = pathOp.join(__dirname, 'migrations', 'opinions_analysis_v1.sql');
      const opSqlRaw = fsOp.readFileSync(opSqlPath, 'utf-8');
      const opSql = opSqlRaw
        .split('\n')
        .map((line: string) => {
          const ci = line.indexOf('--');
          return ci >= 0 ? line.slice(0, ci) : line;
        })
        .join('\n');
      for (const stmt of opSql.split(';').map((s: string) => s.trim()).filter(Boolean)) {
        await oquery(stmt);
      }
      console.log('[DB] opinions_analysis_v1.sql applied to pulse_opinions (boot-apply via oquery, idempotent)');
    } catch (e: any) {
      console.error('[DB] opinions_analysis_v1.sql boot-apply failed (pulse_opinions недоступна?):', e.message);
    }
  }

  // ─── Calendar v2: model + migration + canonical rebuild ─────────────────
  try {
    await runCalendarV2Migrations();
  } catch (e: any) {
    console.error('[Calendar] V2 migration failed:', e.message);
  }

  // ─── Radio settings: таблица _radio_settings (ТЗ-45) ────────────────────
  try {
    await runRadioMigrations();
  } catch (e: any) {
    console.error('[RadioSettings] Migration failed:', e.message);
  }

  // ─── TZ70: папка фоновой музыки радио (idempotent) ─────────────────────
  try {
    await ensureMusicDir();
  } catch (e: any) {
    console.error('[RadioMusic] ensure dir failed:', { code: e?.code });
  }

  // ─── TZ71: папка SFX радио (idempotent) ────────────────────────────────
  try {
    await ensureSfxDir();
  } catch (e: any) {
    console.error('[RadioSfx] ensure dir failed:', { code: e?.code });
  }

  // ─── Деплой-проверка новостных данных ─────────────────────────────────
  try {
    await logNewsDataCheck();
    // TZ-7: замер GIN-фильтра по matched_tags — после добавления idx_news_matched_tags_gin
    // должен быть значительно ниже statement_timeout (30s); до индекса это был seq scan.
    if (!USE_SQLITE) {
      const t0 = Date.now();
      await query(`
        SELECT COUNT(*) AS cnt FROM news
        WHERE published_at > NOW() - INTERVAL '30 days'
          AND matched_tags && (SELECT array_agg(tag_id)::text[] FROM user_defined_tags)
      `);
      console.log(`[DeployCheck] matched_tags GIN scan: ${Date.now() - t0}ms`);
    }
  } catch (e: any) {
    console.error('[DeployCheck] Startup check failed:', e.message);
  }

  // Backfill missing news slugs on startup (one-time / after migration)
  (async () => {
    try {
      const missing = await query(`SELECT id, title_original, title_ru FROM news WHERE slug IS NULL LIMIT 5000`);
      if (missing.rows.length === 0) return;
      console.log(`[SlugBackfill] ${missing.rows.length} articles without slug`);
      for (const row of missing.rows) {
        const title = row.title_original || row.title_ru || 'news';
        let slug = slugify(title, row.id);
        try {
          await query(`UPDATE news SET slug = $1 WHERE id = $2`, [slug, row.id]);
        } catch (err: any) {
          if (/unique constraint/i.test(err.message)) {
            slug = slug + row.id.replace(/-/g, '').substring(8, 12);
            await query(`UPDATE news SET slug = $1 WHERE id = $2`, [slug, row.id]);
          } else {
            console.error(`[SlugBackfill] ${row.id} failed:`, err.message);
          }
        }
      }
      console.log('[SlugBackfill] Done');
    } catch (err: any) {
      console.error('[SlugBackfill] Error:', err.message);
    }
  })();

  // Seed subscription plans
  try {
    await query(`
      INSERT INTO subscription_plans
        (id, name, price_monthly, price_yearly, price, billing_frequency, yearly_discount, tag_limit, features, display_order, is_active, is_popular, coming_soon_label, plan_level)
      VALUES
        ('free',    'Free',    0,    0,    0,     'monthly', 0,  3,
         '{"telegram":false,"push":false,"ai_summary":false,"alerts":false,"priority":"normal"}',
         1, TRUE, FALSE, NULL, 0),
        ('base',    'Base',    100,  960,  100,   'monthly', 20, 10,
         '{"telegram":true,"push":true,"ai_summary":false,"alerts":false,"priority":"normal"}',
         2, TRUE, FALSE, NULL, 1),
        ('premium', 'Premium', 990,  9504, 990,   'monthly', 20, 25,
         '{"telegram":true,"push":true,"ai_summary":true,"alerts":true,"priority":"high"}',
         3, TRUE, TRUE, NULL, 2),
        ('club',    'Club',    2500, 24000, 2500,  'monthly', 20, -1,
         '{"telegram":true,"push":true,"ai_summary":true,"alerts":true,"priority":"max","early_delivery":true,"custom_thresholds":true,"club_access":true}',
         4, TRUE, FALSE, 'Скоро', 3),
        ('pro',     'Pro',     2500, 24000, 2500,  'monthly', 20, -1,
         '{"telegram":true,"push":true,"ai_summary":true,"alerts":true,"priority":"max","early_delivery":true,"custom_thresholds":true,"api_access":true}',
         5, TRUE, FALSE, 'Скоро', 4)
      ON CONFLICT (id) DO NOTHING
    `);
    console.log('[DB] Migration: subscription_plans seeded');
  } catch (e: any) {
    console.log('[DB] Migration subscription_plans seed warning:', e.message);
  }

  // Critical: free plan must exist.
  // 2026-12-26 (инцидент рестарт-лупа): exit(1) при транзиентном сбое БД в первые
  // секунды после старта контейнера (сеть/docker DNS ещё не готовы → "Connection
  // terminated due to connection timeout") давал crash-loop: unless-stopped рестартовал
  // контейнер, гонка повторялась. Вместо немедленного выхода — ретраи с паузой.
  let freePlan = null;
  for (let attempt = 1; attempt <= 6 && !freePlan; attempt++) {
    try {
      freePlan = await getPlanById('free');
    } catch (err: any) {
      console.error(`[CRITICAL] free plan check attempt ${attempt} failed:`, err.message);
    }
    if (!freePlan && attempt < 6) {
      await new Promise((r) => setTimeout(r, 3000 * attempt));
    }
  }
  if (!freePlan) {
    console.error('[CRITICAL] Free plan not found after retries! System cannot function.');
    process.exit(1);
  }
  console.log(`[OK] Free plan loaded: tag_limit=${freePlan.tag_limit}`);

  // Migrate existing users to subscription_plan
  try {
    await query(`
      UPDATE users SET subscription_plan = 'premium'
      WHERE subscription_active = TRUE
        AND (subscription_plan IS NULL OR subscription_plan = '' OR subscription_plan = 'free')
    `);
    await query(`
      UPDATE users SET subscription_plan = 'free'
      WHERE (subscription_active = FALSE OR subscription_active IS NULL)
        AND (subscription_plan IS NULL OR subscription_plan = '')
    `);
    console.log('[DB] Migration: existing users migrated to subscription_plan');
  } catch (e: any) {
    console.log('[DB] Migration users subscription_plan warning:', e.message);
  }

  // Backfill
  try {
    await query(`UPDATE news SET all_sources = ARRAY[source], source_count = 1 WHERE all_sources IS NULL OR array_length(all_sources, 1) IS NULL`);
    console.log('[DB] Migration: backfilled all_sources and source_count');
  } catch (e: any) {
    console.log('[DB] Migration backfill warning:', e.message);
  }

  // llm_batches: add missing columns (for tables created before v9.5)
  try {
    await query(`ALTER TABLE llm_batches ADD COLUMN IF NOT EXISTS success_count INTEGER NOT NULL DEFAULT 0`);
    await query(`ALTER TABLE llm_batches ADD COLUMN IF NOT EXISTS failed_count INTEGER NOT NULL DEFAULT 0`);
    await query(`ALTER TABLE llm_batches ADD COLUMN IF NOT EXISTS partial_count INTEGER NOT NULL DEFAULT 0`);
    await query(`ALTER TABLE llm_batches ADD COLUMN IF NOT EXISTS error_types JSONB DEFAULT '{}'`);
    console.log('[DB] Migration: llm_batches columns added (success_count, failed_count, partial_count, error_types)');
  } catch (e: any) {
    console.log('[DB] Migration llm_batches columns warning:', e.message);
  }

  // News Processor: initialize needs_translation for existing articles (all → FALSE, only new articles get TRUE)
  try {
    await query(`UPDATE news SET needs_translation = FALSE WHERE (needs_translation IS NULL OR needs_translation = TRUE) AND sentiment_source IS NOT NULL`);
    console.log('[DB] Migration: initialized needs_translation = FALSE for existing articles');
  } catch (e: any) {
    console.log('[DB] Migration needs_translation warning:', e.message);
  }

  // News Processor: partial index for fast lookup
  try {
    await query(`CREATE INDEX IF NOT EXISTS idx_news_needs_processing ON news (published_at DESC) WHERE needs_translation = TRUE`);
    console.log('[DB] Migration: idx_news_needs_processing created');
  } catch (e: any) {
    console.log('[DB] Migration index warning:', e.message);
  }

  // CRITICAL: Allow NULL in title_ru — Finnhub inserts raw articles with title_ru=null
  try {
    await query(`ALTER TABLE news ALTER COLUMN title_ru DROP NOT NULL`);
    console.log('[DB] Migration: title_ru NOT NULL constraint dropped');
  } catch (e: any) {
    console.log('[DB] Migration title_ru warning:', e.message);
  }
  // UNIQUE(url) на news — предотвращает дубликаты одной и той же новости
  try {
    await query(`ALTER TABLE news ADD CONSTRAINT news_url_unique UNIQUE (url)`);
    console.log('[DB] Migration: news.url unique constraint added');
  } catch { /* ignore — может уже существовать */ }
  // DROP UNIQUE(url_normalized) — normalizeUrl() даёт одинаковый результат
  // для URL с разными query params (Finnhub: ?id=xxx). UNIQUE(url) достаточно.
  try {
    await query(`ALTER TABLE news DROP CONSTRAINT IF EXISTS news_url_norm_unique`);
    console.log('[DB] Migration: dropped UNIQUE(url_normalized) constraint');
  } catch { /* ignore */ }
  // UNIQUE(content_hash) — одна новость = одна запись
  try {
    await query(`ALTER TABLE news ADD CONSTRAINT news_content_hash_unique UNIQUE (content_hash)`);
    console.log('[DB] Migration: news.content_hash unique constraint added');
  } catch { /* ignore */ }
  // UNIQUE(content_hash) — backup защита по контенту
  try {
    await query(`ALTER TABLE news ADD CONSTRAINT news_content_hash_unique UNIQUE (content_hash)`);
    console.log('[DB] Migration: news.content_hash unique constraint added');
  } catch { /* ignore */ }

  // ═══════════════════════════════════════════════════════════════
  // TZ_DELETE_ACCOUNT v1.0 — Migration: SET NULL on user_defined_tags.created_by
  //
  // Проблема: старый FK был без ON DELETE — при DELETE users падал с FK violation.
  // Решение: DROP старый FK → ADD новый с ON DELETE SET NULL.
  //
  // Что происходит при удалении пользователя:
  //   - created_by = NULL (тег остаётся в системе, но без владельца)
  //   - другие пользователи, подписанные на тег, не теряют его
  //
  // Универсальная миграция: ищет constraint по system catalog, не по имени.
  // Безопасна для повторного запуска (IF constraint_name IS NOT NULL).
  // ═══════════════════════════════════════════════════════════════
  try {
    await query(`
      DO $$
      DECLARE
        constraint_name TEXT;
      BEGIN
        -- Ищем FK по исходному столбцу (created_by) через key_column_usage,
        -- а не constraint_column_usage, который относится к целевой таблице.
        SELECT tc.constraint_name INTO constraint_name
        FROM information_schema.table_constraints tc
        JOIN information_schema.key_column_usage kcu
          ON tc.constraint_name = kcu.constraint_name
          AND tc.table_schema = kcu.table_schema
        WHERE tc.table_name = 'user_defined_tags'
          AND tc.constraint_type = 'FOREIGN KEY'
          AND kcu.column_name = 'created_by';

        IF constraint_name IS NOT NULL THEN
          EXECUTE format('ALTER TABLE user_defined_tags DROP CONSTRAINT IF EXISTS %I', constraint_name);
        END IF;

        EXECUTE format(
          'ALTER TABLE user_defined_tags ADD CONSTRAINT user_defined_tags_created_by_fkey FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL'
        );
      END $$;
    `);
    console.log('[DB] Migration: user_defined_tags.created_by → ON DELETE SET NULL');
  } catch (e: any) {
    console.log('[DB] Migration user_defined_tags warning:', e.message);
  }

  // ═══════════════════════════════════════════════════════════════
  // MIGRATIONS: Finnhub Adapter v2 (TZ_FINNHUB_COMPLETE_FIX_v2)
  // ═══════════════════════════════════════════════════════════════

  // FIN-011: published_at → TIMESTAMPTZ
  try {
    await query(`
      DO $$
      BEGIN
        ALTER TABLE news ALTER COLUMN published_at TYPE TIMESTAMPTZ;
      EXCEPTION
        WHEN others THEN NULL;
      END $$;
    `);
    console.log('[DB] Migration: published_at → TIMESTAMPTZ');
  } catch (e: any) {
    console.log('[DB] Migration TIMESTAMPTZ warning:', e.message);
  }

  // news_sources.last_error / last_error_at для мониторинга ошибок
  try {
    await query(`ALTER TABLE news_sources ADD COLUMN IF NOT EXISTS last_error TEXT`);
    await query(`ALTER TABLE news_sources ADD COLUMN IF NOT EXISTS last_error_at TIMESTAMP`);
    console.log('[DB] Migration: news_sources.last_error added');
  } catch (e: any) {
    console.log('[DB] Migration last_error warning:', e.message);
  }

  // news_sources.error_count для мониторинга
  try {
    await query(`ALTER TABLE news_sources ADD COLUMN IF NOT EXISTS error_count INTEGER DEFAULT 0`);
    console.log('[DB] Migration: news_sources.error_count added');
  } catch (e: any) {
    console.log('[DB] Migration error_count warning:', e.message);
  }

  // UNIQUE constraint на user_sessions.user_id
  // bilingual / source tracking columns
  const newsCols = [
    { name: 'summary_original', type: 'TEXT' },
    { name: 'source_type', type: "VARCHAR(20) DEFAULT 'rss'" },
    { name: 'lang_original', type: "VARCHAR(2)" },
  ];
  for (const col of newsCols) {
    try {
      await query(`ALTER TABLE news ADD COLUMN IF NOT EXISTS ${col.name} ${col.type}`);
      console.log(`[DB] Migration: ${col.name} column added`);
    } catch (e: any) {
      console.log(`[DB] Migration warning for ${col.name}:`, e.message);
    }
  }

  try {
    await query(`ALTER TABLE user_sessions ADD CONSTRAINT user_sessions_user_id_unique UNIQUE (user_id)`);
    console.log('[DB] Migration: user_sessions.user_id unique constraint added');
  } catch { /* ignore */ }
  // UNIQUE constraint на user_news_reads (user_id, news_id)
  try {
    await query(`ALTER TABLE user_news_reads ADD CONSTRAINT user_news_reads_unique UNIQUE (user_id, news_id)`);
    console.log('[DB] Migration: user_news_reads unique constraint added');
  } catch { /* ignore */ }

  // TZ_CRON_RACE_CONDITION: cron_locks для SQLite dev-режима
  try {
    await query(`CREATE TABLE IF NOT EXISTS cron_locks (lock_key TEXT PRIMARY KEY, locked_at TIMESTAMP NOT NULL)`);
    console.log('[DB] Migration: cron_locks table ensured');
  } catch (e: any) {
    console.log('[DB] Migration cron_locks warning:', e.message);
  }

  // ─── Шаг 3: Проверка подключения ──────────────────────────────────────
  // ТЗ-290: весь блок миграций/сидов позади — фиксируем фазу для BootReport
  // и планируем разовый отчёт через ~25 мин (длительности фаз, max RSS, пулы).
  markBootEvent('migrations');
  console.log('[Boot] migrations done');
  scheduleBootReport({
    isShuttingDown: () => shuttingDown,
    getPoolMetrics,
    // ТЗ-290.5: acquireTimeouts > 0 у любого пула — алерт админам (web-пул не
    // доотдал соединения → юзеры могли видеть ошибки). Best-effort, в catch.
    onAcquireTimeouts: (metrics) => {
      try {
        const parts = metrics
          .filter((p) => p.acquireTimeouts > 0)
          .map((p) => `${p.name}=${p.acquireTimeouts}`)
          .join(' ');
        notifyAdminsSystemAlert(
          `[PULSE] acquireTimeouts у пулов БД: ${parts} — web-пул не доотдал соединения, юзеры могли видеть ошибки`
        ).catch(() => {});
      } catch {
        // алерт — best effort, BootReport не должен падать из-за него
      }
    },
  });
  // ТЗ-289 (критерий приёмки): watchdog пулов — waitingCount>0 непрерывно ≥60с
  // → Telegram-алерт (троттл 15 мин). На тике диспетчера (ТЗ-290.5).
  startPoolWatchdog({
    getPoolMetrics,
    isShuttingDown: () => shuttingDown,
    onAlert: async (message) => {
      try {
        // Снимок активных запросов в момент алерта — через web-пул (bg может
        // быть сам забит; снимок лёгкий). Идентификация виновника без SSH.
        let extra = '';
        try {
          const snap = await runInWeb(() =>
            query(
              `SELECT application_name, state, now() - query_start AS age, left(query, 120) AS q
               FROM pg_stat_activity
               WHERE datname = current_database() AND state <> 'idle'
                 AND pid <> pg_backend_pid() -- свой снимок не показываем (ревью: самонаблюдение)
               ORDER BY query_start LIMIT 5`,
            ),
          );
          if (snap.rows.length) {
            extra =
              '\n\nАктивные запросы в момент алерта (топ-5 по давности):\n' +
              snap.rows
                .map((x: any) => `${x.application_name || '?'} [${x.state}] ${x.age} :: ${x.q}`)
                .join('\n');
          } else {
            extra = '\n\npg_stat_activity: активных запросов нет (ожидание — не запросы, смотреть accept/сеть).';
          }
        } catch (e: any) {
          extra = `\n\n(снимок pg_stat_activity недоступен: ${String(e?.message || e).slice(0, 120)})`;
        }
        notifyAdminsSystemAlert(message + extra).catch(() => {});
      } catch {
        // алерт — best effort
      }
    },
  });
  try {
    const testResult = await query('SELECT NOW() as time');
    console.log('[DB] Connected successfully:', testResult.rows[0].time);
  } catch (err: any) {
    console.error('[DB] Connection test FAILED:', err.message);
  }

  // ─── Шаг 4: Фоновый прогрев кэша популярных тегов ─────────────────────
  // TZ-7.7.1: обновляем кэш каждые 14 минут, чтобы первый запрос /tags/popular
  // никогда не ждал SQL. Первый прогрев — после тихого окна (ТЗ-290, +4 мин),
  // чтобы не мешать миграциям и не попадать в boot-стадо.
  async function warmPopularTagsCache(): Promise<void> {
    for (const period of ['24h', '7d', '30d'] as const) {
      if (shuttingDown) return;
      const limit = 15;
      try {
        await popularTagsCached(period, limit, () => computePopularTags(period, limit));
        console.log(`[PopularTagsWarm] warmed ${period}:${limit}`);
      } catch (err: any) {
        console.error(`[PopularTagsWarm] failed ${period}:${limit}:`, err.message);
      }
    }
  }

  // ТЗ-290: первый прогрев — после тихого окна (+4 мин); интервал 14 мин
  // стартует от первого тика.
  afterBootQuiet('warmPopularTagsCache', () => {
    warmPopularTagsCache();
    // ТЗ-290.5: был setInterval(14 мин) — первый тик 840 с мёртв от дефекта
    // длинных таймеров (находка ревизии 27.12) → повторный прогрев на диспетчере.
    scheduleCronOnDispatcher('*/14 * * * *', () => {
      if (!shuttingDown) warmPopularTagsCache();
    }, { name: 'popular-tags-cache-refresh', isShuttingDown: () => shuttingDown });
  }, 4, () => shuttingDown);

  // ─── Шаг 4b: Отложенный ANALYZE news ────────────────────────────────
  // TZ-7.6: в бут-миграциях `ANALYZE news` падал по statement_timeout 30s
  // (инстанс занят schema-init + миграциями + RSS-старт). ТЗ-290: запускаем
  // после тихого окна (+6 мин), когда инстанс свободен. Анализируем только
  // колонки, влияющие на планы ленты: matched_tags (GIN) и published_at (окна + ORDER BY).
  async function deferredAnalyzeNews(attempt = 1): Promise<void> {
    if (shuttingDown) return;
    try {
      const { rows: [s] } = await query(`
        SELECT EXTRACT(EPOCH FROM (now() - GREATEST(last_analyze, last_autoanalyze))) AS age_s
        FROM pg_stat_user_tables WHERE relname = 'news'
      `);
      if (s?.age_s != null && s.age_s < 3600) {
        console.log(`[DB] Deferred ANALYZE news: skipped (last analyze ${Math.round(s.age_s)}s ago)`);
        return;
      }
      const t0 = Date.now();
      await query('ANALYZE news (matched_tags, published_at)');
      console.log(`[DB] Deferred ANALYZE news: done in ${Date.now() - t0}ms (attempt ${attempt})`);
    } catch (e: any) {
      console.warn(`[DB] Deferred ANALYZE news failed (attempt ${attempt}): ${e?.message}`);
      if (attempt < 3 && !shuttingDown) {
        setTimeout(() => deferredAnalyzeNews(attempt + 1), 60 * 1000);
      }
    }
  }

  // ТЗ-290: отложенный ANALYZE — после тихого окна (+6 мин), когда инстанс
  // свободен от boot-стада.
  afterBootQuiet('deferredAnalyzeNews', () => {
    deferredAnalyzeNews();
  }, 6, () => shuttingDown);

// ─── Шаг 5: Запуск фоновых задач ──────────────────────────────────
    // startCron() — ОТКЛЮЧЕН (TZ_REMOVE_DUPLICATE_RSS_CRON)
    // RSS обрабатывается NewsSourceManager каждые 5 мин
    // startReportCron() — ОТКЛЮЧЕН: weekly report переехал в notification workers (startDigestCron)

    // ─── Шаг 6: Настройка YuKassa webhook ─────────────────────────────
    setTimeout(() => {
      if (shuttingDown) return;
      setupYookassaWebhook().catch(err => console.error('[YuKassa] Webhook setup error:', err));
    }, 5000); // Задержка 5с чтобы сервер точно был доступен

    // ─── Шаг 7: Настройка Telegram Bot webhook ────────────────────────
    setTimeout(async () => {
      if (shuttingDown) return;
      const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
      if (!TG_TOKEN) {
        console.log('[TG Bot] No TELEGRAM_BOT_TOKEN, skipping webhook setup');
        return;
      }
      const WEBHOOK_URL = `${process.env.BACKEND_URL || 'https://pulse-api-bsov.onrender.com'}/api/webhook/telegram`;
      try {
        const axios = await import('axios');
        // Delete old webhook first
        await axios.default.post(`https://api.telegram.org/bot${TG_TOKEN}/deleteWebhook`, {}, { timeout: 15000 });
        // Set new webhook (explicit allowed_updates: my_chat_member — привязка/блок,
        // chat_member — TZ-197-club: события членства в закрытом канале «Клуб»)
        const resp = await axios.default.post(
          `https://api.telegram.org/bot${TG_TOKEN}/setWebhook`,
          {
            url: WEBHOOK_URL,
            allowed_updates: ['message', 'my_chat_member', 'callback_query', 'chat_member'],
          },
          { timeout: 15000 }
        );
        if (resp.data.ok) {
          console.log('[TG Bot] Webhook set:', WEBHOOK_URL);
        } else {
          console.error('[TG Bot] Webhook setup failed:', resp.data);
        }
      } catch (err: any) {
        console.error('[TG Bot] Webhook setup error:', err.message);
      }
    }, 8000);

    if (!shuttingDown) {
      startDigestCron(); // TG digest cron (every hour)
      startGlobalSummaryCron({ isShuttingDown: () => shuttingDown }); // TZ: global AI summary every 6 hours MSK
      logRadioPodcastConfig(); // ТЗ-57: boot-лог конфигурации Minimax chat (модель в env)
      startPortfolioSyncWorker(); // Broker portfolio sync (every 15 min MSK)
      // ТЗ-290: воркеры фактчека — старт интервалов после тихого окна
      afterBootQuiet('fact-check', () => startFactCheckCron(), 0, () => shuttingDown);
      // ТЗ-259: «Детальнее» — генерация мини-уроков + фактчек источников (poll 30s)
      // ТЗ-290: цикл — после тихого окна
      afterBootQuiet('expansions-loop', () => {
        import('./services/education/expansions').then(m =>
          m.expansionsWorkerLoop(() => shuttingDown).catch((e) =>
            console.error('[Expansions] worker loop crashed:', e?.message)));
      }, 0, () => shuttingDown);
      afterBootQuiet('fact-check-request', () => startFactCheckRequestCron(), 0, () => shuttingDown); // Ad-hoc fact-check worker (TZ_FACTCHECK_PAGE v1.3, every 5s)
      startHeatmapFreezeCron({ isShuttingDown: () => shuttingDown }); // News heatmap freeze — ежедневно 00:05 MSK (TZ-49)
      startClusteringCron({ isShuttingDown: () => shuttingDown }); // ТЗ-92: catch-up кластеризации (*/15) + сюжеты (ежечасно), флаг CLUSTERING_ENABLED
      startTopicsNamingCron({ isShuttingDown: () => shuttingDown }); // ТЗ-115: нейминг тем 04:10 МСК, флаг TOPICS_ENABLED
      startTagWeeklySummaryCron({ isShuttingDown: () => shuttingDown }); // TZ-283: «Итоги недели» по тегам, пн 06:30 МСК, флаг TAG_WEEKLY_SUMMARY_ENABLED
      startTagFactoryCron({ isShuttingDown: () => shuttingDown }); // TZ-286: фабрика автотегов из аномалий рынка, */10 мин, флаг TAG_FACTORY_ENABLED
      startTagFactoryBackfillFlush({ isShuttingDown: () => shuttingDown }); // TZ-288: пакетный ретроскан созданных автотегов — один проход на пачку, каждые TAG_FACTORY_BACKFILL_FLUSH_MIN мин (дефолт 15), флаг TAG_FACTORY_ENABLED
      startEducationMatchCron({ isShuttingDown: () => shuttingDown }); // ТЗ-103: catch-up мэтчинга курсов ежечасно, флаг EDUCATION_MATCH_ENABLED
      startLessonReviewCron({ isShuttingDown: () => shuttingDown }); // ТЗ-237: дэйли-ревью выделений, 09:00 МСК
      startLessonTodoRemindersCron({ isShuttingDown: () => shuttingDown }); // ТЗ-251: пуш-напоминания о делах урока, 10:00 МСК
      startAnalyzeNewsCron({ isShuttingDown: () => shuttingDown }); // ТЗ-150 задача 7: ANALYZE news ежедневно 04:30 МСК
      startKnowledgeGraphCron({ isShuttingDown: () => shuttingDown }); // ТЗ-107 v3: граф знаний ежедневно 04:50 МСК, флаг EDUCATION_GRAPH_ENABLED
      startMcpCron({ isShuttingDown: () => shuttingDown }); // ТЗ-183 Задача 5: MCP-обслуживание ежедневно 06:20 МСК (аудит 90д, чистка токенов, ротация)
      startViralityCron({ isShuttingDown: () => shuttingDown }); // ТЗ-185: аналитика виральности ежедневно 05:30 МСК (после topics-нейминга)
      startProactiveCron({ isShuttingDown: () => shuttingDown }); // ТЗ-256: проактивный поиск по тегам каждые 30 мин, флаг PROACTIVE_ENABLED
      startSourceStatsCron({ isShuttingDown: () => shuttingDown }); // ТЗ-186: срезы эффективности источников ежедневно 05:40 МСК (после виральности)
      startMcpSecurityCron({ isShuttingDown: () => shuttingDown }); // ТЗ-190: оценка безопасности /mcp ежедневно 06:40 МСК (базовая линия, алертинг)
      startClubAuditCron({ isShuttingDown: () => shuttingDown }); // TZ-197-club: аудит доступа в канал «Клуб» ежедневно 10:07 UTC (после subscription-крона)
      startAdvisorSummariesCron({ isShuttingDown: () => shuttingDown }); // ТЗ-182 Задача 6: саммари клиентов ежечасно на 7-й минуте (отбор по слотам МСК внутри)
      startAdvisorTaskRemindersCron({ isShuttingDown: () => shuttingDown }); // ТЗ-183 v6 Задача 6: напоминания по задачам каждые 5 минут
      startAdvisorWeeklyCron({ isShuttingDown: () => shuttingDown }); // ТЗ-183 Задача 9: weekly по клиентам — вс 13:00 МСК, зеркало ядерного weekly
      startMcpCounterFlush(); // ТЗ-185 Задача 1: flush requests_count раз в минуту
      startMcpSecurityFlush(); // ТЗ-190: flush счётчиков безопасности /mcp раз в минуту
      startRadioCacheMaintenance({ isShuttingDown: () => shuttingDown }); // ТЗ-65: snapshot истории 60с + алерты 5м
      startTgIngestCron({ isShuttingDown: () => shuttingDown }); // ТЗ-184: инжест TG-каналов */5 мин, первый тик +7 мин после тихого окна
      startOpinionIngestCron({ isShuttingDown: () => shuttingDown }); // ТЗ-294: инжест каналов «Мнения» */5 мин, первый тик +14 мин (офсет свободен)
      startTgClassifyCron({ isShuttingDown: () => shuttingDown }); // ТЗ-185: классификация TG-постов */5 мин, первый тик +8 мин (офсет свободен), boot-grace батч 10
      startOpinionClassifyCron({ isShuttingDown: () => shuttingDown }); // ТЗ-185→«Мнения»: классификация постов «Мнений» */5 мин, первый тик +9 мин (офсет свободен), boot-grace батч 10
      startFinamMonitorCron({ isShuttingDown: () => shuttingDown }); // ТЗ-296: мониторинг ключа Finam */5 мин, первый тик +10 мин (офсет свободен)
      startHubDailySummaryCron({ isShuttingDown: () => shuttingDown }); // ТЗ-188: саммари дня 21:00 Europe/Moscow (tz обязательна), лок + cron_log
    }

    // Sentiment Index — daily reset of vote_count_today / streak at 00:00 MSK (21:00 UTC)
    scheduleCronOnDispatcher('0 21 * * *', () => {
      if (shuttingDown) return;
      resetDailyWindows().catch((e: any) => console.error('[Sentiment] daily reset error:', e.message));
    }, { name: 'sentiment-daily-reset', isShuttingDown: () => shuttingDown });

    // IMOEX 5-min cache refresh during trading hours (MSK 10:00–23:00 → UTC 07:00–20:00)
    scheduleCronOnDispatcher('*/5 7-20 * * 1-5', () => {
      if (shuttingDown) return;
      refreshImoexCache().catch((e: any) => console.error('[IMOEX] cron refresh error:', e.message));
    }, { name: 'imoex-cache-refresh', isShuttingDown: () => shuttingDown });

    // Auto-renewal — daily at 09:00 UTC (process subscriptions expiring within 3 days)
    scheduleCronOnDispatcher('0 9 * * *', () => {
      if (shuttingDown) return;
      processAutoRenewals()
        .then((result) => console.log('[Cron] Auto-renew:', result))
        .catch((e: any) => console.error('[Cron] Auto-renew failed:', e.message));
    }, { name: 'subscription-auto-renew', isShuttingDown: () => shuttingDown });
    console.log('[Cron] Auto-renew scheduled daily at 09:00 UTC');

    // Expiry email notifications — daily at 09:00 UTC (12:00 MSK)
    scheduleCronOnDispatcher('0 9 * * *', () => {
      if (shuttingDown) return;
      sendExpiryNotifications()
        .then((result) => console.log('[Cron] Expiry notifications:', result))
        .catch((e: any) => console.error('[Cron] Expiry notifications failed:', e.message));
    }, { name: 'expiry-notifications', isShuttingDown: () => shuttingDown });
    console.log('[Cron] Expiry notifications scheduled daily at 09:00 UTC');

    // ТЗ-122 (Задача 1): TTL висящих pending-платежей — ежечасно, окно 24 ч.
    // Trade-off закрытия в failed до позднего webhook — см. expireStalePendingPayments.
    scheduleCronOnDispatcher('0 * * * *', () => {
      if (shuttingDown) return;
      expireStalePendingPayments()
        .then((n) => { if (n > 0) console.log(`[Cron] Expired stale pending payments: ${n}`); })
        .catch((e: any) => console.error('[Cron] Expire stale pending payments failed:', e.message));
    }, { name: 'stale-pending-payments', isShuttingDown: () => shuttingDown });
    console.log('[Cron] Stale pending payments TTL scheduled hourly');

    // Trial expirations — every 6 hours
    scheduleCronOnDispatcher('0 */6 * * *', () => {
      if (shuttingDown) return;
      processTrialExpirations()
        .then((result) => console.log('[Cron] Trial expirations:', result))
        .catch((e: any) => console.error('[Cron] Trial expirations failed:', e.message));
    }, { name: 'trial-expirations', isShuttingDown: () => shuttingDown });
    console.log('[Cron] Trial expirations scheduled every 6 hours');

    // ═══════════════════════════════════════════════════════════════════
    // Cron: scheduled downgrades
    setInterval(async () => {
      if (shuttingDown) return;
      try {
        const processed = await processScheduledDowngrades();
        if (processed > 0) {
          console.log(`[Downgrade] Processed ${processed} scheduled downgrades`);
        }
      } catch (err: any) {
        console.error('[Downgrade] Cron error:', err.message);
      }
    }, 5 * 60 * 1000);

    // Cron: push-напоминание голосовать в Sentiment Index (1 раз в день)
    // Чётный день → 10:30 МСК, нечётный → 15:00 МСК
    // Выходные — не шлём
    // ═══════════════════════════════════════════════════════════════════

    function getTodayPushTimeMsk(): { hour: number; minute: number } | null {
      const mskOffset = 3 * 60 * 60 * 1000;
      const mskTime = new Date(Date.now() + mskOffset);
      const dayOfWeek = mskTime.getUTCDay();  // 0=вс, 6=сб
      const dayOfMonth = mskTime.getUTCDate();

      if (dayOfWeek === 0 || dayOfWeek === 6) return null;

      if (dayOfMonth % 2 === 0) {
        return { hour: 10, minute: 30 };
      }
      return { hour: 15, minute: 0 };
    }

    setInterval(async () => {
      if (shuttingDown) return;
      try {
        const pushTime = getTodayPushTimeMsk();
        if (!pushTime) return;

        const mskOffset = 3 * 60 * 60 * 1000;
        const mskNow = new Date(Date.now() + mskOffset);
        const currentHour = mskNow.getUTCHours();
        const currentMinute = mskNow.getUTCMinutes();

        const pushMinutes = pushTime.hour * 60 + pushTime.minute;
        const nowMinutes = currentHour * 60 + currentMinute;
        if (nowMinutes < pushMinutes || nowMinutes >= pushMinutes + 5) return;

        const y = mskNow.getUTCFullYear();
        const m = String(mskNow.getUTCMonth() + 1).padStart(2, '0');
        const d = String(mskNow.getUTCDate()).padStart(2, '0');
        const todayStr = `${y}-${m}-${d}`;

        const result = await query(
          `SELECT u.id as user_id
           FROM users u
           JOIN notification_subscriptions ns ON ns.user_id = u.id
             AND ns.product = 'engagement' AND ns.channel = 'push' AND ns.enabled = TRUE
           WHERE NOT EXISTS (
             SELECT 1 FROM sentiment_votes sv
             WHERE sv.user_id = u.id
               AND sv.created_at >= $1::timestamp AND sv.created_at < $1::timestamp + INTERVAL '1 day'
           )
           AND NOT EXISTS (
             SELECT 1 FROM sentiment_vote_push_sent sp
             WHERE sp.user_id = u.id AND sp.sent_date = $1
           )
           AND (
             EXISTS (
               SELECT 1 FROM user_channels uc
               WHERE uc.user_id = u.id AND uc.channel = 'push' AND uc.is_active = TRUE
             )
             OR EXISTS (
               SELECT 1 FROM push_subscriptions ps
               WHERE ps.user_id = u.id AND ps.is_active = TRUE
             )
           )`,
          [`${todayStr} 00:00:00`]
        );

        console.log(`[SentimentVotePush] ${todayStr} ${pushTime.hour}:${String(pushTime.minute).padStart(2, '0')} — ${result.rows.length} eligible users`);

        for (const row of result.rows) {
          await sendSentimentVotePush(row.user_id);
          await query(
            `INSERT INTO sentiment_vote_push_sent (user_id, sent_date)
             VALUES ($1, $2)
             ON CONFLICT (user_id, sent_date) DO NOTHING`,
            [row.user_id, `${todayStr} 00:00:00`]
          );
        }
      } catch (err: any) {
        console.error('[SentimentVotePush] Cron error:', err.message);
      }
    }, 5 * 60 * 1000);

    // NewsSourceManager — фоновый запуск каждые 5 мин
    // NOTE: /trigger/nsm endpoint зарегистрирован в основном потоке выше
    // ТЗ-290: первый тик — после тихого окна (+2 мин)
    afterBootQuiet('nsm-interval', () => {
      setInterval(() => {
        if (shuttingDown) return;
        nsm.run().catch((e: any) => console.error('[NSM] interval error:', e.message));
      }, 5 * 60 * 1000);
    }, 2, () => shuttingDown);

    // News Processor cron — Layer 1 + Layer 2 (translate + sentiment)
    // Обрабатывает "сырые" статьи (needs_translation = TRUE)
    // ТЗ-290: первый тик — после тихого окна (+5 мин); в boot-grace сам
    // процессор работает щадяще (newsProcessor.ts, NEWS_PROCESSOR_BOOT_CHUNK)
    afterBootQuiet('news-processor', () => {
      setInterval(() => {
        if (shuttingDown) return;
        import('./services/newsProcessor').then(({ processRawArticles }) => {
          processRawArticles().catch(e => console.error('[NewsProcessor] interval error:', e.message));
        });
      }, 10 * 60 * 1000); // 10 min
    }, 5, () => shuttingDown);

    // Catch-up: если давно не запускали — запустить
    // ТЗ-290: прогон — после тихого окна (+2 мин), не в стадо первых тиков
    afterBootQuiet('nsm-catchup', () => {
      query(`SELECT MAX(last_fetch_at) as max FROM news_sources WHERE type = 'api_search'`).then(lastFetch => {
        if (shuttingDown) return;
        const hoursSince = lastFetch.rows[0]?.max
          ? (Date.now() - new Date(lastFetch.rows[0].max).getTime()) / 3600000
          : 999;
        if (hoursSince > 2) {
          console.log(`[NSM] Last fetch ${hoursSince.toFixed(1)}h ago, running catch-up`);
          nsm.run().catch((e: any) => console.error('[NSM] catch-up error:', e.message));
        }
      });
    }, 2, () => shuttingDown);

  // ТЗ-279 v2: загрузчик calendar запускается ПОСЛЕ всех миграций и runCalendarV2Migrations,
  // чтобы первый ingest не гонялся с DDL и миграционной пересборкой канона.
  startCalendarSync();
}

start();