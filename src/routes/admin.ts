import { Router } from 'express';
import bcrypt from 'bcrypt';
import multer from 'multer';
import { promises as fs } from 'fs';
import * as path from 'path';
import { AuthRequest } from '../middleware/auth';
import { query } from '../config/db';
import { runInBg } from '../config/db-pool-context'; // ТЗ-289: fire-and-forget уходит в bg-пул
import { validate } from '../middleware/validate';
import {
  CreatePlanSchema,
  UpdatePlanSchema,
  CreatePromoCodeSchema,
  UpdatePromoCodeSchema,
  CreateFeatureSchema,
} from '../schemas/promo';
import {
  getAllPlans,
  getPlanById,
  getActiveSubscriberCount,
  parseDbJson,
  getUserSubscription,
  freezeExcessTags,
  unfreezeTagsUpToLimit,
  invalidatePlansCache,
  PLAN_BILLING_DAYS,
  addBillingPeriod,
  hasFeature,
} from '../services/subscription';
import { listAllFeatures, createFeature, updateFeature } from './features';
import { getPromoByCode } from '../services/promo';
import { logAdminChangedPlan, logAdminExtendedSubscription, logUserEvent, logClubManualGrant, logClubManualNotify, logClubManualRevoke, logClubKicked } from '../services/activityLog';
import { isClubConfigured, hasClubAccess } from '../services/club'; // TZ-197-club
import { getClubNotifyChannels, notifyClubUser, CLUB_NOTIFY_CHANNELS } from '../services/clubNotify'; // ТЗ-241
import type { ClubNotifyChannel } from '../services/clubNotify';
import { kickClubMember, revokeClubInviteLink } from '../services/telegram'; // TZ-197-club: ручной кик (ban+unban) + отзыв ссылки (правка-1 к v3)
import {
  getRadioFlags,
  setRadioFlag,
  resetRadioFlags,
  MINIMAX_VOICE_IDS,
  RadioFlagError,
} from '../services/radioSettings';
import {
  getAvailableVoices,
  generatePreviewMp3,
  getCustomVoices,
  VoiceNotInAccountError,
} from '../services/radioVoices';
// TZ70: Music Library — upload/rename/delete фоновых треков радио
import {
  PULSE_MUSIC_DIR,
  PULSE_MUSIC_MAX_FILE_SIZE,
  PULSE_MUSIC_MAX_FILES,
  PULSE_MUSIC_MAX_FOLDER_SIZE,
  // TZ71: SFX Library
  PULSE_SFX_DIR,
  PULSE_SFX_MAX_FILE_SIZE,
  PULSE_SFX_MAX_FILES,
  PULSE_SFX_MAX_FOLDER_SIZE,
} from '../config/radio';
import {
  listMusicFiles,
  invalidateMusicCache,
  parseMusicFilename,
  validateMusicFilename,
  getMusicFolderSize,
  hasMp3MagicBytes,
} from '../services/radioMusic';
// TZ71: SFX Library — upload/rename/delete звуковых эффектов
import {
  listSfxFiles,
  invalidateSfxCache,
  validateSfxFilename,
  getSfxFolderSize,
  hasSfxMagicBytes,
} from '../services/radioSfx';
import { nowSql } from '../utils/nowSql';
import { getUserId } from '../utils/users';
import {
  listCalendarHistory,
  listCalendarEventGroups,
  getCalendarEventGroup,
  createCalendarEventGroup,
  updateCalendarEventGroup,
  deleteCalendarEventGroup,
  restoreCalendarEventGroup,
  validateProviderSlice,
  ingestProviderSlice,
  getMskDateString,
  addDays,
  normalizeDbDate,
  PROVIDER_PRIORITY,
  withCalendarTransaction,
  getCalendarLlmEnabled,
  scheduleCanonicalRewrite,
  uploadManualSlice,
} from '../services/calendar';
import {
  detectAdapter,
  getAdapterBySource,
  getAdapters,
  toRawRows,
  CalendarAdapter,
  isFeedSource,
  isAdapterReady,
} from '../services/calendarAdapters';

import {
  getProactiveSettings,
  setProactiveSettings,
  ProactiveValidationError,
  PROACTIVE_SETTING_KEYS,
  type ProactiveSettingsPatch,
} from '../services/proactiveSettings';
import {
  runProactiveCycle,
  getProactiveStatus,
  isProactiveRunning,
  ALL_PROACTIVE_DECISIONS,
  FINDINGS_DECISIONS,
} from '../services/proactiveEngine';
import { acquireCronLock, releaseCronLock } from '../services/cron';
// ТЗ-292: админ-таба «Система» — реестр провайдеров метрик + ring buffer
import { collectSnapshot, getSeries } from '../services/systemMetrics';

const router = Router();
const USE_SQLITE = process.env.USE_SQLITE === 'true';

// Middleware вынесен в src/middleware/admin.ts (ТЗ-66-lite);
// re-export сохраняет существующие импорты из '../routes/admin'.
import { adminMiddleware } from '../middleware/admin';
import { closedBucketsSince } from '../services/bucketTime'; // ТЗ-219 З7
export { adminMiddleware };

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-256: Proactive engine — запуск, статус, настройки, статистика, журнал
// ═══════════════════════════════════════════════════════════════════════════

router.post('/proactive/run', adminMiddleware, async (_req, res) => {
  try {
    if (isProactiveRunning()) {
      return res.status(409).json({ error: 'already_running', status: getProactiveStatus() });
    }
    const acquired = await acquireCronLock('proactive-engine');
    if (!acquired) {
      return res.status(409).json({ error: 'already_running', status: getProactiveStatus() });
    }
    // ТЗ-289: цикл уходит в bg-пул (fire-and-forget, иначе унаследует web-контекст)
    void runInBg(() => runProactiveCycle())
      .catch((err: any) => console.error('[Proactive] manual run failed:', err?.message))
      .finally(() => releaseCronLock('proactive-engine'));
    res.status(202).json({ started: true, status: getProactiveStatus() });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/proactive/status', adminMiddleware, (_req, res) => {
  res.json(getProactiveStatus());
});

router.get('/proactive/settings', adminMiddleware, async (_req, res) => {
  try {
    const settings = await getProactiveSettings();
    res.json({ settings });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/proactive/settings', adminMiddleware, async (req, res) => {
  try {
    const body = req.body || {};
    const patch: ProactiveSettingsPatch = {};
    for (const key of PROACTIVE_SETTING_KEYS) {
      if (body[key] !== undefined) patch[key] = body[key];
    }
    const settings = await setProactiveSettings(patch);
    console.log('[Proactive] settings updated', Object.keys(patch));
    res.json({ ok: true, settings });
  } catch (err: any) {
    if (err instanceof ProactiveValidationError) {
      return res.status(400).json({ error: err.message, field: err.field });
    }
    res.status(500).json({ error: err.message });
  }
});

router.get('/proactive/stats', adminMiddleware, async (_req, res) => {
  try {
    const fmt = (d: Date) => USE_SQLITE ? d.toISOString().slice(0, 19).replace('T', ' ') : d.toISOString();
    const cutoff7 = fmt(new Date(Date.now() - 7 * 86_400_000));
    const cutoff30 = fmt(new Date(Date.now() - 30 * 86_400_000));
    const findingsList = FINDINGS_DECISIONS.map((d) => `'${d}'`).join(',');

    const [tagsRes, logRes, subsRes] = await Promise.all([
      query(
        `SELECT tag_id, tag_name, enriched_data, proactive_enabled, proactive_last_run_at, proactive_last_found_at
         FROM user_defined_tags
         ORDER BY proactive_enabled ${USE_SQLITE ? 'DESC' : 'DESC'},
                  ${USE_SQLITE ? 'proactive_last_run_at IS NOT NULL,' : ''}
                  proactive_last_run_at ASC ${USE_SQLITE ? '' : 'NULLS FIRST'},
                  tag_name ASC`,
      ),
      query(
        `SELECT tag_id,
           SUM(CASE WHEN created_at > $1 AND decision IN (${findingsList}) THEN 1 ELSE 0 END) AS findings_7d,
           SUM(CASE WHEN created_at > $1 AND decision = 'accepted' THEN 1 ELSE 0 END) AS accepted_7d,
           AVG(CASE WHEN created_at > $1 AND score IS NOT NULL AND decision IN (${findingsList}) THEN score END) AS avg_score_7d,
           SUM(CASE WHEN created_at > $1 AND decision = 'skipped_empty_query' THEN 1 ELSE 0 END) AS skipped_7d,
           SUM(CASE WHEN decision IN (${findingsList}) THEN 1 ELSE 0 END) AS findings_30d,
           SUM(CASE WHEN decision = 'accepted' THEN 1 ELSE 0 END) AS accepted_30d,
           AVG(CASE WHEN score IS NOT NULL AND decision IN (${findingsList}) THEN score END) AS avg_score_30d,
           SUM(CASE WHEN decision = 'skipped_empty_query' THEN 1 ELSE 0 END) AS skipped_30d
         FROM proactive_log
         WHERE created_at > $2
         GROUP BY tag_id`,
        [cutoff7, cutoff30],
      ),
      query(
        `SELECT tag_id, COUNT(*) AS cnt FROM portfolios
         WHERE is_frozen = ${USE_SQLITE ? '0' : 'FALSE'}
         GROUP BY tag_id`,
      ),
    ]);

    const logMap = new Map(logRes.rows.map((r: any) => [r.tag_id, r]));
    const subsMap = new Map(subsRes.rows.map((r: any) => [r.tag_id, Number(r.cnt) || 0]));
    const round1 = (v: unknown) => (v === null || v === undefined ? null : Math.round(Number(v) * 10) / 10);

    const tags = tagsRes.rows.map((t: any) => {
      let ticker: string | null = null;
      try {
        const ed = typeof t.enriched_data === 'string' ? JSON.parse(t.enriched_data) : t.enriched_data;
        ticker = ed?.ticker || null;
      } catch { /* ignore */ }
      const l: any = logMap.get(t.tag_id) || {};
      const f7 = Number(l.findings_7d) || 0;
      const a7 = Number(l.accepted_7d) || 0;
      const f30 = Number(l.findings_30d) || 0;
      const a30 = Number(l.accepted_30d) || 0;
      return {
        tag_id: t.tag_id,
        tag_name: t.tag_name,
        ticker,
        proactive_enabled: t.proactive_enabled === true || t.proactive_enabled === 1,
        proactive_last_run_at: t.proactive_last_run_at || null,
        proactive_last_found_at: t.proactive_last_found_at || null,
        subscribers_count: subsMap.get(t.tag_id) || 0,
        findings_7d: f7,
        accepted_7d: a7,
        accept_rate_7d: f7 > 0 ? Math.round((1000 * a7) / f7) / 10 : null,
        avg_score_7d: round1(l.avg_score_7d),
        skipped_7d: Number(l.skipped_7d) || 0,
        findings_30d: f30,
        accepted_30d: a30,
        accept_rate_30d: f30 > 0 ? Math.round((1000 * a30) / f30) / 10 : null,
        avg_score_30d: round1(l.avg_score_30d),
        skipped_30d: Number(l.skipped_30d) || 0,
      };
    });

    res.json({ tags });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-292: админ-таба «Система» — снапшот системных метрик + ring buffer
// ═══════════════════════════════════════════════════════════════════════════

// GET /api/admin/system/snapshot — актуальный снапшот всех провайдеров.
// Сбор через runInBg внутри сервиса (ТЗ-289): запросы уходят в bg-пул,
// кэш 5 с — авторефреш админки не долбит сбор (критерий 6 ТЗ-292).
router.get('/system/snapshot', adminMiddleware, async (_req, res) => {
  try {
    const snapshot = await collectSnapshot();
    res.json(snapshot);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/system/series?points=N — последние N (≤60) точек ring buffer
// для sparkline (web/bg waiting, RSS, heap, tagMatcher.regexTests).
router.get('/system/series', adminMiddleware, (req, res) => {
  try {
    const raw = parseInt(String(req.query.points ?? '60'), 10);
    const points = Number.isInteger(raw) ? raw : 60;
    res.json({ points: getSeries(points) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/proactive/log', adminMiddleware, async (req, res) => {
  try {
    const rawLimit = parseInt(String(req.query.limit ?? '50'), 10);
    const limit = Number.isInteger(rawLimit) ? Math.min(Math.max(rawLimit, 1), 100) : 50;
    const tagId = typeof req.query.tag_id === 'string' && req.query.tag_id.trim() ? req.query.tag_id.trim() : null;
    const decision = typeof req.query.decision === 'string' && req.query.decision.trim() ? req.query.decision.trim() : null;

    if (decision && !(ALL_PROACTIVE_DECISIONS as readonly string[]).includes(decision)) {
      return res.status(400).json({ error: `Unknown decision: ${decision}` });
    }

    const clauses: string[] = [];
    const params: unknown[] = [];
    if (tagId) {
      params.push(tagId);
      clauses.push(`tag_id = $${params.length}`);
    }
    if (decision) {
      params.push(decision);
      clauses.push(`decision = $${params.length}`);
    }
    params.push(limit);
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

    const result = await query(
      `SELECT created_at, tag_id, provider, query, found_url, found_title, decision, score, news_id, error, run_id
       FROM proactive_log
       ${where}
       ORDER BY created_at DESC
       LIMIT $${params.length}`,
      params,
    );
    res.json({ entries: result.rows });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/users — list all users with payment totals
router.get('/users', adminMiddleware, async (_req, res) => {
  try {
    const sql = USE_SQLITE
      ? `SELECT 
           u.id, u.email, u.username, u.is_verified, u.is_admin, u.is_blocked,
           u.subscription_active, u.subscription_expires_at,
           u.subscription_auto_renew, u.subscription_plan,
           u.last_login_at, u.login_count, u.registration_source,
           u.news_count, u.created_at,
           COALESCE(p.total_payments, 0) as total_payments,
           COALESCE(p.total_amount, 0) as total_amount,
           COALESCE(t.tag_count, 0) as tag_count,
           COALESCE(c.active_channels, 0) as active_channels,
           COALESCE(r.read_count, 0) as articles_read
         FROM users u
         LEFT JOIN (
           SELECT user_id,
                  COUNT(*) as total_payments,
                  COALESCE(SUM(amount), 0) as total_amount
           FROM payments
           WHERE status = 'completed'
           GROUP BY user_id
         ) p ON p.user_id = u.id
         LEFT JOIN (
           SELECT user_id, COUNT(*) as tag_count
           FROM portfolios GROUP BY user_id
         ) t ON t.user_id = u.id
         LEFT JOIN (
           SELECT user_id, COUNT(*) as active_channels
           FROM user_channels WHERE is_active = 1 GROUP BY user_id
         ) c ON c.user_id = u.id
         LEFT JOIN (
           SELECT user_id, COUNT(*) as read_count
           FROM user_news_reads GROUP BY user_id
         ) r ON r.user_id = u.id
         ORDER BY u.created_at DESC LIMIT 500`
      : `SELECT 
           u.id, u.email, u.username, u.is_verified, u.is_admin, u.is_blocked,
           u.subscription_active, u.subscription_expires_at,
           u.subscription_auto_renew, u.subscription_plan,
           u.last_login_at, u.login_count, u.registration_source,
           u.news_count, u.created_at,
           COALESCE(p.total_payments, 0)::int as total_payments,
           COALESCE(p.total_amount, 0)::float as total_amount,
           COALESCE(t.tag_count, 0)::int as tag_count,
           COALESCE(c.active_channels, 0)::int as active_channels,
           COALESCE(r.read_count, 0)::int as articles_read
         FROM users u
         LEFT JOIN (
           SELECT user_id,
                  COUNT(*)::int as total_payments,
                  COALESCE(SUM(amount), 0)::float as total_amount
           FROM payments
           WHERE status = 'completed'
           GROUP BY user_id
         ) p ON p.user_id = u.id
         LEFT JOIN (
           SELECT user_id, COUNT(*)::int as tag_count
           FROM portfolios GROUP BY user_id
         ) t ON t.user_id = u.id
         LEFT JOIN (
           SELECT user_id, COUNT(*)::int as active_channels
           FROM user_channels WHERE is_active = TRUE GROUP BY user_id
         ) c ON c.user_id = u.id
         LEFT JOIN (
           SELECT user_id, COUNT(*)::int as read_count
           FROM user_news_reads GROUP BY user_id
         ) r ON r.user_id = u.id
         ORDER BY u.created_at DESC LIMIT 500`;

    const [result, totalResult] = await Promise.all([
      query(sql),
      query('SELECT COUNT(*) as total FROM users'),
    ]);

    const users = result.rows.map((row: any) => ({
      ...row,
      is_blocked: row.is_blocked === true || row.is_blocked === 1,
      subscription_auto_renew: row.subscription_auto_renew === true || row.subscription_auto_renew === 1,
      total_payments: Number(row.total_payments ?? 0),
      total_amount: Number(row.total_amount ?? 0),
      tag_count: Number(row.tag_count ?? 0),
      active_channels: Number(row.active_channels ?? 0),
      articles_read: Number(row.articles_read ?? 0),
    }));

    const total = parseInt(totalResult.rows[0]?.total || '0', 10);

    res.json({ users, total });
  } catch (err) {
    console.error('[Admin] Failed to fetch users:', err);
    res.status(500).json({ error: 'Failed to fetch users' });
  }
});

// ТЗ-120: выгрузка базы пользователей в CSV. Роут ОБЯЗАН быть выше
// /users/:id — иначе Express сматчит 'export.csv' как :id.
router.get('/users/export.csv', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const result = await query(
      'SELECT username, email, created_at FROM users ORDER BY created_at DESC'
    );

    const esc = (v: string) => (/[;"\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
    const fmtDate = (d: any) => {
      if (!d) return '';
      const dt = new Date(d);
      const p = (n: number) => String(n).padStart(2, '0');
      return `${dt.getUTCFullYear()}-${p(dt.getUTCMonth() + 1)}-${p(dt.getUTCDate())} ${p(dt.getUTCHours())}:${p(dt.getUTCMinutes())}`;
    };

    const lines = ['Имя;Почта;Дата регистрации'];
    for (const row of result.rows) {
      lines.push([esc(row.username ?? ''), esc(row.email ?? ''), fmtDate(row.created_at)].join(';'));
    }

    const day = new Date().toISOString().slice(0, 10);
    res.set({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="pulse-users-${day}.csv"`,
      'Cache-Control': 'no-store',
    });
    res.send('﻿' + lines.join('\r\n'));

    // Аудит: кто выгрузил и сколько строк. Не блокируем ответ.
    logUserEvent(req.user!.userId, 'admin_export_users', { rows: result.rows.length }).catch(() => {});
  } catch (err) {
    console.error('[Admin] Users export failed:', err);
    res.status(500).json({ error: 'Export failed' });
  }
});

// GET /api/admin/push/stats — дашборд «Пуши»: дневные счётчики, разрез по типам,
// топ получателей, лента последних отправлений, здоровье подписок.
router.get('/push/stats', adminMiddleware, async (_req, res) => {
  try {
    const [totals, daily, bySource, topUsers, recent, subs, subsByKind, subsDaily, channels] =
      await Promise.all([
        query(
          `SELECT
             count(*) FILTER (WHERE sent_at > now() - interval '1 day')::int  AS today,
             count(*) FILTER (WHERE sent_at > now() - interval '7 days')::int  AS week,
             count(*) FILTER (WHERE sent_at > now() - interval '30 days')::int AS month
           FROM push_notifications_sent`
        ),
        query(
          `SELECT sent_at::date AS day, count(*)::int AS count
           FROM push_notifications_sent
           WHERE sent_at > now() - interval '30 days'
           GROUP BY 1 ORDER BY 1`
        ),
        query(
          `SELECT source, count(*)::int AS count
           FROM push_notifications_sent
           WHERE sent_at > now() - interval '30 days'
           GROUP BY 1 ORDER BY 2 DESC`
        ),
        query(
          `SELECT ps.user_id, u.email, u.username, count(*)::int AS count
           FROM push_notifications_sent ps
           LEFT JOIN users u ON u.id = ps.user_id
           WHERE ps.sent_at > now() - interval '7 days'
           GROUP BY 1, 2, 3 ORDER BY 4 DESC LIMIT 10`
        ),
        query(
          `SELECT ps.user_id, u.email, left(ps.title, 80) AS title, ps.source, ps.sent_at
           FROM push_notifications_sent ps
           LEFT JOIN users u ON u.id = ps.user_id
           ORDER BY ps.sent_at DESC LIMIT 50`
        ),
        query(
          `SELECT count(*)::int AS total,
                  count(*) FILTER (WHERE is_active)::int AS active
           FROM push_subscriptions`
        ),
        query(
          `SELECT count(*) FILTER (WHERE endpoint LIKE 'https://web.push.apple.com%')::int AS apple,
                  count(*) FILTER (WHERE is_active AND endpoint LIKE 'https://web.push.apple.com%')::int AS apple_active,
                  count(*) FILTER (WHERE endpoint NOT LIKE 'https://web.push.apple.com%')::int AS fcm,
                  count(*) FILTER (WHERE is_active AND endpoint NOT LIKE 'https://web.push.apple.com%')::int AS fcm_active
           FROM push_subscriptions`
        ),
        query(
          `SELECT created_at::date AS day, count(*)::int AS count
           FROM push_subscriptions
           WHERE created_at > now() - interval '30 days'
           GROUP BY 1 ORDER BY 1`
        ),
        query(
          `SELECT count(*)::int AS c FROM user_channels WHERE channel = 'push' AND is_active`
        ),
      ]);

    res.json({
      totals: totals.rows[0],
      daily: daily.rows,
      bySource: bySource.rows,
      topUsers: topUsers.rows,
      recent: recent.rows,
      subscriptions: {
        ...subs.rows[0],
        ...subsByKind.rows[0],
        createdDaily: subsDaily.rows,
        activeChannels: channels.rows[0].c,
      },
    });
  } catch (err) {
    console.error('[Admin] Push stats failed:', err);
    res.status(500).json({ error: 'Push stats failed' });
  }
});

// GET /api/admin/users/:id — detailed user profile for admin card (matches UserDetailModal)
router.get('/users/:id', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.params.id;

    const userSql = USE_SQLITE
      ? `SELECT
           u.id, u.email, u.username, u.is_verified, u.is_admin, u.is_blocked,
           u.subscription_active, u.subscription_plan, u.subscription_expires_at,
           u.subscription_auto_renew, u.auto_renew_failures, u.scheduled_plan_downgrade,
           u.last_login_at, u.login_count, u.registration_source, u.registration_ip,
           u.timezone, u.locale, u.cohort_date, u.news_count, u.created_at,
           COALESCE(p.total_amount, 0) as total_amount,
           COALESCE(p.total_payments, 0) as total_payments,
           COALESCE(r.read_count, 0) as articles_read
         FROM users u
         LEFT JOIN (
           SELECT user_id, COUNT(*) as total_payments, COALESCE(SUM(amount), 0) as total_amount
           FROM payments WHERE status = 'completed' GROUP BY user_id
         ) p ON p.user_id = u.id
         LEFT JOIN (
           SELECT user_id, COUNT(*) as read_count FROM user_news_reads GROUP BY user_id
         ) r ON r.user_id = u.id
         WHERE u.id = $1`
      : `SELECT
           u.id, u.email, u.username, u.is_verified, u.is_admin, u.is_blocked,
           u.subscription_active, u.subscription_plan, u.subscription_expires_at,
           u.subscription_auto_renew, u.auto_renew_failures, u.scheduled_plan_downgrade,
           u.last_login_at, u.login_count, u.registration_source, u.registration_ip,
           u.timezone, u.locale, u.cohort_date, u.news_count, u.created_at,
           COALESCE(p.total_amount, 0)::float as total_amount,
           COALESCE(p.total_payments, 0)::int as total_payments,
           COALESCE(r.read_count, 0)::int as articles_read
         FROM users u
         LEFT JOIN (
           SELECT user_id, COUNT(*)::int as total_payments, COALESCE(SUM(amount), 0)::float as total_amount
           FROM payments WHERE status = 'completed' GROUP BY user_id
         ) p ON p.user_id = u.id
         LEFT JOIN (
           SELECT user_id, COUNT(*)::int as read_count FROM user_news_reads GROUP BY user_id
         ) r ON r.user_id = u.id
         WHERE u.id = $1`;

    const userResult = await query(userSql, [userId]);
    if (userResult.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    const user = userResult.rows[0];

    const [paymentsResult, tagsResult, channelsResult, loginsResult, notifResult, matrixResult] = await Promise.all([
      query(`SELECT id, amount, status, method, plan_id, paid_at, created_at FROM payments WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`, [userId]),
      query(`SELECT tag_id, tag_name, tag_type, created_at FROM portfolios WHERE user_id = $1 ORDER BY created_at DESC`, [userId]),
      query(`SELECT channel, target, is_active, created_at FROM user_channels WHERE user_id = $1`, [userId]),
      query(`SELECT date(login_at) as day, COUNT(*) as count FROM user_logins WHERE user_id = $1 AND login_at > ${USE_SQLITE ? "datetime('now', '-30 days')" : "NOW() - INTERVAL '30 days'"} GROUP BY date(login_at) ORDER BY day ASC`, [userId]),
      query(`SELECT user_id, tg_enabled, email_enabled, push_enabled FROM notification_settings WHERE user_id = $1`, [userId]),
      // ТЗ-219: сводка матрицы уведомлений (только чтение, legacy-поле выше не тронуто)
      query(`SELECT product, channel, enabled, frequency, last_sent_at FROM notification_subscriptions WHERE user_id = $1`, [userId]),
    ]);

    res.json({
      user: {
        ...user,
        is_blocked: user.is_blocked === true || user.is_blocked === 1,
        subscription_auto_renew: user.subscription_auto_renew === true || user.subscription_auto_renew === 1,
        total_amount: Number(user.total_amount ?? 0),
        total_payments: Number(user.total_payments ?? 0),
        articles_read: Number(user.articles_read ?? 0),
      },
      payments: paymentsResult.rows.map((p: any) => ({
        ...p,
        amount: Number(p.amount ?? 0),
      })),
      total_amount: Number(user.total_amount ?? 0),
      tags: tagsResult.rows,
      channels: channelsResult.rows.map((r: any) => ({ ...r, is_active: r.is_active === true || r.is_active === 1 })),
      login_history: loginsResult.rows.map((r: any) => ({ day: r.day, count: Number(r.count) })),
      notifications: notifResult.rows[0] || null,
      notification_matrix: matrixResult.rows.map((r: any) => ({ ...r, enabled: r.enabled === true || r.enabled === 1 })),
    });
  } catch (err: any) {
    console.error('[Admin] User detail error:', err.message);
    res.status(500).json({ error: 'Failed to fetch user details' });
  }
});

// POST /api/admin/users/:id/toggle-admin — toggle admin flag
router.post('/users/:id/toggle-admin', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.params.id;

    const current = await query(`SELECT id, is_admin, email FROM users WHERE id = $1`, [userId]);
    if (current.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    const currentValue = USE_SQLITE ? current.rows[0].is_admin === 1 : current.rows[0].is_admin === true;
    const nextValue = !currentValue;

    if (req.user?.userId === userId && currentValue) {
      return res.status(409).json({ error: 'You cannot remove your own admin rights' });
    }

    await query(`UPDATE users SET is_admin = $1 WHERE id = $2`, [nextValue, userId]);
    res.json({ success: true, user_id: userId, is_admin: nextValue });
  } catch (err: any) {
    console.error('[Admin] Toggle admin error:', err.message);
    res.status(500).json({ error: 'Failed to toggle admin' });
  }
});

// POST /api/admin/users/:id/toggle-block — toggle block flag
router.post('/users/:id/toggle-block', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.params.id;

    if (req.user?.userId === userId) {
      return res.status(409).json({ error: 'You cannot block yourself' });
    }

    const current = await query(`SELECT id, is_blocked FROM users WHERE id = $1`, [userId]);
    if (current.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    const currentValue = USE_SQLITE ? current.rows[0].is_blocked === 1 : current.rows[0].is_blocked === true;
    const nextValue = !currentValue;

    await query(`UPDATE users SET is_blocked = $1 WHERE id = $2`, [nextValue, userId]);
    res.json({ success: true, user_id: userId, is_blocked: nextValue });
  } catch (err: any) {
    console.error('[Admin] Toggle block error:', err.message);
    res.status(500).json({ error: 'Failed to toggle block' });
  }
});

// POST /api/admin/users/:id/auto-renew — toggle subscription auto-renewal
router.post('/users/:id/auto-renew', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.params.id;
    const { enabled } = req.body;
    if (enabled === undefined) {
      return res.status(400).json({ error: 'enabled required' });
    }

    if (!await getUserId(userId)) {
      return res.status(404).json({ error: 'User not found' });
    }

    await query(`UPDATE users SET subscription_auto_renew = $1 WHERE id = $2`, [enabled, userId]);
    res.json({ success: true, user_id: userId, enabled });
  } catch (err: any) {
    console.error('[Admin] Toggle auto-renew error:', err.message);
    res.status(500).json({ error: 'Failed to toggle auto-renew' });
  }
});

// POST /api/admin/users/:id/change-plan — admin changes user subscription plan
router.post('/users/:id/change-plan', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const targetUserId = req.params.id;
    const { planId } = req.body;

    if (!planId || typeof planId !== 'string') {
      return res.status(400).json({ error: 'planId required' });
    }

    const plan = await getPlanById(planId);
    if (!plan || !plan.is_active || plan.deleted_at) {
      return res.status(400).json({ error: 'Invalid or inactive plan' });
    }

    const sub = await getUserSubscription(targetUserId);
    const previousPlan = sub.plan;

    // ADM-F: юзер обязан существовать — иначе UPDATE обновит 0 строк,
    // а API соврёт success: true.
    const exists = await query(`SELECT id FROM users WHERE id = $1`, [targetUserId]);
    if (exists.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    // DEFSUB-16: любой платной план обязан выставить expires_at —
    // это единственный источник истины для доступа (computeAccessState).
    // Продлеваем от текущего expires_at, если он в будущем, иначе от NOW().
    // Длительность берём из PLAN_BILLING_DAYS, как в activateSubscription.
    const isFree = planId === 'free';
    let newExpiresAt: Date | null = null;
    if (!isFree) {
      const base = sub.expiresAt && sub.expiresAt > new Date() ? sub.expiresAt : new Date();
      newExpiresAt = addBillingPeriod(base, plan.billing_frequency);
    }

    await query(
      `UPDATE users
       SET subscription_plan = $1,
           subscription_active = $2,
           subscription_expires_at = $3,
           subscription_auto_renew = FALSE,
           scheduled_plan_downgrade = NULL
       WHERE id = $4`,
      [planId, !isFree, newExpiresAt, targetUserId]
    );

    await freezeExcessTags(targetUserId, planId);
    await unfreezeTagsUpToLimit(targetUserId, planId);

    const tagCounts = await query(
      `SELECT SUM(CASE WHEN is_frozen THEN 0 ELSE 1 END) as active,
              SUM(CASE WHEN is_frozen THEN 1 ELSE 0 END) as frozen
       FROM portfolios WHERE user_id = $1`,
      [targetUserId]
    );
    const activeTags = Number(tagCounts.rows[0]?.active || 0);
    const frozenTags = Number(tagCounts.rows[0]?.frozen || 0);

    logAdminChangedPlan(req.user!.userId, targetUserId, previousPlan, planId, frozenTags).catch(() => {});

    // ПРАВКА-2 к ТЗ-197: админская выдача идёт мимо activateSubscription —
    // крючок автовыдачи ссылки в Клуб вызываем и здесь (fire-and-forget, ТЗ-289: bg-пул)
    void runInBg(() =>
      import('../services/club').then(m => m.maybeAutoInviteToClub(targetUserId, planId))
    ).catch(() => {});

    res.json({
      success: true,
      previousPlan,
      newPlan: planId,
      expiresAt: newExpiresAt ? newExpiresAt.toISOString() : null,
      activeTags,
      frozenTags,
    });
  } catch (err: any) {
    console.error('[Admin] Change plan error:', err.message);
    res.status(500).json({ error: 'Failed to change plan' });
  }
});

// POST /api/admin/users/:id/extend-subscription — admin updates subscription expiration date
router.post('/users/:id/extend-subscription', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const targetUserId = req.params.id;
    const { expiresAt, addMonths } = req.body;

    const previousResult = await query(
      `SELECT subscription_expires_at FROM users WHERE id = $1`,
      [targetUserId]
    );
    // ADM-F
    if (previousResult.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }
    const previousExpiresAt = previousResult.rows[0]?.subscription_expires_at || null;

    let newExpiresAt: Date;

    if (expiresAt) {
      newExpiresAt = new Date(expiresAt);
      if (isNaN(newExpiresAt.getTime())) {
        return res.status(400).json({ error: 'Invalid expiresAt date' });
      }
    } else if (addMonths && typeof addMonths === 'number' && addMonths > 0) {
      const base = previousExpiresAt && new Date(previousExpiresAt) > new Date()
        ? new Date(previousExpiresAt)
        : new Date();
      // ADM-H: «месяц» = 30 дней, как в платёжном пути (без setMonth).
      // Публичный контракт кнопки (addMonths) не меняем: N мес = N × 30 дней.
      newExpiresAt = new Date(base.getTime() + addMonths * 30 * 24 * 60 * 60 * 1000);
    } else {
      return res.status(400).json({ error: 'expiresAt or addMonths required' });
    }

    await query(
      `UPDATE users
       SET subscription_expires_at = $1,
           subscription_active = TRUE,
           expiry_notified = '{}'
       WHERE id = $2`,
      [newExpiresAt.toISOString(), targetUserId]
    );

    // ПРАВКА-2 к ТЗ-197: продление админом — тоже сценарий возврата в Клуб
    // (план не меняется — читаем текущий; fire-and-forget, ТЗ-289: bg-пул)
    void runInBg(async () => {
      const { getUserSubscription } = await import('../services/subscription');
      const { maybeAutoInviteToClub } = await import('../services/club');
      const sub = await getUserSubscription(targetUserId);
      if (sub?.plan) await maybeAutoInviteToClub(targetUserId, sub.plan);
    }).catch(() => {});

    await query(
      `DELETE FROM subscription_notifications_sent
       WHERE user_id = $1 AND type IN ('reminder_3d', 'reminder_1d')`,
      [targetUserId]
    );

    logAdminExtendedSubscription(
      req.user!.userId,
      targetUserId,
      previousExpiresAt,
      newExpiresAt.toISOString(),
      addMonths
    ).catch(() => {});

    res.json({
      success: true,
      previousExpiresAt,
      newExpiresAt: newExpiresAt.toISOString(),
    });
  } catch (err: any) {
    console.error('[Admin] Extend subscription error:', err.message);
    res.status(500).json({ error: 'Failed to extend subscription' });
  }
});

// GET /api/admin/activity-log — admin action history from user_events
router.get('/activity-log', adminMiddleware, async (req, res) => {
  try {
    const userId = req.query.userId as string | undefined;
    const limit = Math.min(Number(req.query.limit) || 100, 500);

    const where = userId ? 'WHERE ue.user_id = $1' : '';
    const params: any[] = userId ? [userId] : [];

    const result = await query(
      `SELECT ue.id, ue.user_id, ue.event_type, ue.event_data, ue.created_at,
              target.email as target_email
       FROM user_events ue
       LEFT JOIN users target ON target.id = ue.user_id
       ${where}
       ORDER BY ue.created_at DESC
       LIMIT $${params.length + 1}`,
      [...params, limit]
    );

    const rows = result.rows.map((row: any) => ({
      ...row,
      event_data: parseDbJson(row.event_data) || {},
    }));

    const actorIds = rows
      .map((r: any) => r.event_data?.admin_id)
      .filter((id: any) => id && typeof id === 'string');

    const actorEmails: Record<string, string> = {};
    if (actorIds.length > 0) {
      const placeholders = actorIds.map((_: any, i: number) => `$${i + 1}`).join(',');
      const actorsResult = await query(
        `SELECT id, email FROM users WHERE id IN (${placeholders})`,
        actorIds
      );
      for (const actor of actorsResult.rows) {
        actorEmails[actor.id] = actor.email;
      }
    }

    res.json({
      logs: rows.map((row: any) => ({
        ...row,
        actor_email: actorEmails[row.event_data?.admin_id] || null,
      })),
    });
  } catch (err: any) {
    console.error('[Admin] Activity log error:', err.message);
    res.status(500).json({ error: 'Failed to fetch activity log' });
  }
});

// POST /api/admin/users/:id/reset-password — set new password
router.post('/users/:id/reset-password', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.params.id;
    const { password } = req.body;
    if (!password || password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }

    if (!await getUserId(userId)) {
      return res.status(404).json({ error: 'User not found' });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    await query(`UPDATE users SET password_hash = $1 WHERE id = $2`, [passwordHash, userId]);
    res.json({ success: true, user_id: userId, message: 'Password reset successfully' });
  } catch (err: any) {
    console.error('[Admin] Reset password error:', err.message);
    res.status(500).json({ error: 'Failed to reset password' });
  }
});

// GET /api/admin/users/:id/delete-preview — show what will be deleted/cascade
router.get('/users/:id/delete-preview', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.params.id;
    if (req.user?.userId === userId) {
      return res.status(409).json({ error: 'You cannot delete yourself' });
    }

    const userResult = await query(
      `SELECT id, email, username, is_admin, subscription_expires_at, subscription_auto_renew, subscription_plan
       FROM users WHERE id = $1`,
      [userId]
    );
    if (userResult.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }
    const user = userResult.rows[0];

    const [ownedTags, sharedTags, paymentMethod] = await Promise.all([
      query(`SELECT tag_id, tag_name FROM user_defined_tags WHERE created_by = $1`, [userId]),
      query(`SELECT DISTINCT p.tag_id, udt.tag_name FROM portfolios p JOIN user_defined_tags udt ON udt.tag_id = p.tag_id WHERE p.user_id = $1 AND udt.created_by IS DISTINCT FROM $1`, [userId]),
      query(`SELECT provider, is_active FROM user_payment_methods WHERE user_id = $1 AND is_active = ${USE_SQLITE ? '1' : 'TRUE'} LIMIT 1`, [userId]),
    ]);

    const hasAutoRenew = (user.subscription_auto_renew === true || user.subscription_auto_renew === 1) && user.subscription_active;

    res.json({
      user: {
        id: user.id,
        email: user.email,
        name: user.username,
        is_admin: user.is_admin === true || user.is_admin === 1,
        subscription_expires_at: user.subscription_expires_at,
        payment_method: paymentMethod.rows[0]?.provider || null,
        has_auto_renew: hasAutoRenew,
      },
      owned_tags: ownedTags.rows,
      shared_portfolio_tags: sharedTags.rows,
      summary: {
        has_owned_tags: ownedTags.rows.length > 0,
        has_shared_tags: sharedTags.rows.length > 0,
        total_tags: ownedTags.rows.length + sharedTags.rows.length,
        has_auto_renew: hasAutoRenew,
        subscription_expires_at: user.subscription_expires_at,
      },
    });
  } catch (err: any) {
    console.error('[Admin] Delete preview error:', err.message);
    res.status(500).json({ error: 'Failed to preview deletion' });
  }
});

// DELETE /api/admin/users/:id — hard delete user and all cascade data
router.delete('/users/:id', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.params.id;
    if (req.user?.userId === userId) {
      return res.status(409).json({ error: 'You cannot delete yourself' });
    }

    if (!await getUserId(userId)) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Set owned tags to no owner instead of deleting
    await query(`UPDATE user_defined_tags SET created_by = NULL WHERE created_by = $1`, [userId]);
    await query(`DELETE FROM users WHERE id = $1`, [userId]);
    res.json({ success: true, user_id: userId, deleted: true });
  } catch (err: any) {
    console.error('[Admin] Delete user error:', err.message);
    res.status(500).json({ error: 'Failed to delete user' });
  }
});

// ════════════════════════════════════════════════════════════
// DELETE /api/admin/news/:id — полное удаление новости
// ТЗ-удаление-новости-админом v1.3
// ════════════════════════════════════════════════════════════
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.delete('/news/:id', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const newsId = req.params.id;

    // news.id — UUID: невалидный формат иначе даст PG 22P02 → 500
    if (!UUID_RE.test(newsId)) {
      return res.status(404).json({ error: 'News not found' });
    }

    // Один атомарный запрос: удаляет и возвращает строку; если строки нет — 404.
    // Все связанные таблицы чистятся ON DELETE CASCADE (см. docs, раздел 6.1 ТЗ):
    //   news_tag_links, user_news_reads, push_notifications_sent,
    //   fact_check_jobs, fact_check_sessions
    const deleteResult = await query(
      'DELETE FROM news WHERE id = $1 RETURNING id, title_ru, slug',
      [newsId]
    );

    if (deleteResult.rows.length === 0) {
      return res.status(404).json({ error: 'News not found' });
    }
    const deleted = deleteResult.rows[0];

    console.log(`[Admin] News deleted by ${req.user!.userId}: ${deleted.id} (${deleted.title_ru || deleted.slug})`);

    res.json({
      success: true,
      deletedId: deleted.id,
      title: deleted.title_ru,
      slug: deleted.slug,
    });
  } catch (err: any) {
    console.error('[Admin] Delete news error:', err.message, err.stack?.substring(0, 200));
    res.status(500).json({ error: 'Failed to delete news', details: err.message });
  }
});

// DELETE /api/admin/news/:id/fact-check — сброс результата фактчека (ТЗ-210).
// Полный сброс до «новость никогда не проверялась»: новость остаётся,
// результат стирается для всех, активные ссылки шеринга (ТЗ-209) перестают
// работать, job/сессии удаляются — новость не удаляется, CASCADE не сработает,
// всё чистим явными DELETE.
router.delete('/news/:id/fact-check', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const newsId = req.params.id;

    if (!UUID_RE.test(newsId)) {
      return res.status(404).json({ error: 'Новость не найдена' });
    }

    // 1. Чтение состояния
    const newsResult = await query(
      `SELECT id, fact_check_status FROM news WHERE id = $1`,
      [newsId]
    );
    if (newsResult.rows.length === 0) {
      return res.status(404).json({ error: 'Новость не найдена' });
    }
    const newsStatus = newsResult.rows[0].fact_check_status;
    if (newsStatus === 'in_progress') {
      return res.status(409).json({ error: 'Проверка выполняется — дождитесь завершения или удалите фактчек после' });
    }
    if (newsStatus !== 'checked') {
      return res.status(404).json({ error: 'У новости нет фактчека' });
    }

    // 2. Атомарный сброс (гоночный гейт: статус мог измениться между шагами 1 и 2)
    const resetResult = await query(
      `UPDATE news SET fact_check_status = 'not_checked', fact_check_result = NULL
       WHERE id = $1 AND fact_check_status = 'checked'
       RETURNING id`,
      [newsId]
    );
    if (resetResult.rows.length === 0) {
      return res.status(409).json({ error: 'Статус изменился, повторите' });
    }

    // 3. Чистка связанных данных (новость не удаляется — CASCADE не сработает)
    await query(`DELETE FROM fact_check_jobs WHERE news_id = $1`, [newsId]);
    await query(`DELETE FROM fact_check_sessions WHERE news_id = $1`, [newsId]);
    await query(`DELETE FROM fact_check_shares WHERE news_id = $1`, [newsId]);

    console.log('[Admin] Fact-check deleted by', req.user!.userId, 'news', newsId);

    res.json({ ok: true, news_id: newsId, previous_status: 'checked' });
  } catch (err: any) {
    console.error('[Admin] Delete fact-check error:', err.message, err.stack?.substring(0, 200));
    res.status(500).json({ error: 'Failed to delete fact-check', details: err.message });
  }
});

// GET /api/admin/stats — dashboard stats
router.get('/stats', adminMiddleware, async (_req, res) => {
  try {
    const usersResult = await query('SELECT COUNT(*) FROM users');
    const premiumResult = await query(
      'SELECT COUNT(*) FROM users WHERE subscription_active = TRUE'
    );
    const newsResult = await query('SELECT COUNT(*) FROM news');
    const news24hResult = await query(
      USE_SQLITE
        ? "SELECT COUNT(*) FROM news WHERE created_at > datetime('now', '-24 hours')"
        : "SELECT COUNT(*) FROM news WHERE created_at > NOW() - INTERVAL '24 hours'"
    );
    const paymentsResult = await query(
      'SELECT COALESCE(SUM(amount), 0) as total FROM payments WHERE status = \'completed\''
    );

    res.json({
      users: parseInt(usersResult.rows[0].count),
      premiumUsers: parseInt(premiumResult.rows[0].count),
      totalNews: parseInt(newsResult.rows[0].count),
      newsLast24h: parseInt(news24hResult.rows[0].count),
      totalRevenue: parseFloat(paymentsResult.rows[0].total),
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch stats' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// Admin Plans
// ═══════════════════════════════════════════════════════════════════════════

function normalizePlanRow(row: any): any {
  return {
    ...row,
    features: parseDbJson(row.features) || {},
    price: Number(row.price),
    is_active: USE_SQLITE ? Boolean(row.is_active) : row.is_active,
    is_popular: USE_SQLITE ? Boolean(row.is_popular) : row.is_popular,
  };
}

// GET /api/admin/plans
router.get('/plans', adminMiddleware, async (_req, res) => {
  try {
    const plans = await getAllPlans();
    res.json({ plans: plans.map(normalizePlanRow) });
  } catch (err: any) {
    console.error('[Admin] Plans list error:', err.message);
    res.status(500).json({ error: 'Failed to fetch plans' });
  }
});

// GET /api/admin/plans/:planId/subscribers
router.get('/plans/:planId/subscribers', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const planId = req.params.planId;

    const plan = await getPlanById(planId);
    if (!plan) {
      return res.status(404).json({ error: 'Plan not found' });
    }

    const countSql = USE_SQLITE
      ? `SELECT COUNT(*) as cnt FROM users
         WHERE subscription_plan = $1 AND subscription_active = TRUE`
      : `SELECT COUNT(*)::int as cnt FROM users
         WHERE subscription_plan = $1 AND subscription_active = TRUE`;

    const listSql = USE_SQLITE
      ? `SELECT
           u.id,
           u.email,
           u.username as name,
           u.subscription_auto_renew as auto_renew,
           u.subscription_expires_at as subscription_end,
           COALESCE(MIN(p.paid_at), u.created_at) as subscription_start
         FROM users u
         LEFT JOIN payments p ON p.user_id = u.id AND p.plan_id = $1 AND p.status = 'completed'
         WHERE u.subscription_plan = $1 AND u.subscription_active = TRUE
         GROUP BY u.id, u.email, u.username, u.subscription_auto_renew, u.subscription_expires_at, u.created_at
         ORDER BY subscription_start DESC
         LIMIT 100`
      : `SELECT
           u.id,
           u.email,
           u.username as name,
           u.subscription_auto_renew as auto_renew,
           u.subscription_expires_at as subscription_end,
           COALESCE(MIN(p.paid_at), u.created_at) as subscription_start
         FROM users u
         LEFT JOIN payments p ON p.user_id = u.id AND p.plan_id = $1 AND p.status = 'completed'
         WHERE u.subscription_plan = $1 AND u.subscription_active = TRUE
         GROUP BY u.id, u.email, u.username, u.subscription_auto_renew, u.subscription_expires_at, u.created_at
         ORDER BY subscription_start DESC
         LIMIT 100`;

    const [countResult, listResult] = await Promise.all([
      query(countSql, [planId]),
      query(listSql, [planId]),
    ]);

    const total = Number(countResult.rows[0]?.cnt || 0);
    const subscribers = listResult.rows.map((row: any) => ({
      id: row.id,
      email: row.email,
      name: row.name,
      auto_renew: row.auto_renew === true || row.auto_renew === 1,
      subscription_start: row.subscription_start,
      subscription_end: row.subscription_end,
    }));

    res.json({ subscribers, total });
  } catch (err: any) {
    console.error('[Admin] Plan subscribers error:', err.message);
    res.status(500).json({ error: 'Failed to fetch plan subscribers' });
  }
});

// POST /api/admin/plans
router.post('/plans', adminMiddleware, validate(CreatePlanSchema), async (req: AuthRequest, res) => {
  try {
    const body = req.body;

    if (body.billing_frequency === 'yearly' && body.yearly_discount > 0) {
      return res.status(400).json({ error: 'yearly_discount must be 0 for yearly billing frequency' });
    }

    const existing = await query(`SELECT 1 FROM subscription_plans WHERE id = $1`, [body.id]);
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: 'Plan ID already exists' });
    }

    // Ensure only one popular plan
    if (body.is_popular) {
      await query(`UPDATE subscription_plans SET is_popular = FALSE`);
    }

    await query(
      `INSERT INTO subscription_plans
         (id, name, price, billing_frequency, yearly_discount, tag_limit, portfolio_limit, plan_level, features,
          is_active, is_popular, coming_soon_label, display_order)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [
        body.id,
        body.name,
        body.price,
        body.billing_frequency,
        body.yearly_discount,
        body.tag_limit,
        body.portfolio_limit,
        body.plan_level,
        JSON.stringify({
          ...(body.features || {}),
          // ТЗ-182: энтитлмент multi_portfolio следует за portfolio_limit ≥ 1
          ...(body.portfolio_limit > 0 ? { multi_portfolio: true } : {}),
        }),
        body.is_active,
        body.is_popular,
        body.coming_soon_label || null,
        body.display_order,
      ]
    );

    invalidatePlansCache();

    const plan = await getPlanById(body.id);
    res.status(201).json({ plan: plan ? normalizePlanRow(plan) : null });
  } catch (err: any) {
    console.error('[Admin] Create plan error:', err.message);
    res.status(500).json({ error: 'Failed to create plan' });
  }
});

// PATCH /api/admin/plans/:planId
router.patch('/plans/:planId', adminMiddleware, validate(UpdatePlanSchema), async (req: AuthRequest, res) => {
  try {
    const planId = req.params.planId;
    const body = req.body;

    const plan = await getPlanById(planId);
    if (!plan) {
      return res.status(404).json({ error: 'Plan not found' });
    }

    const subscriberCount = await getActiveSubscriberCount(planId);
    if (subscriberCount > 0) {
      const blockedFields = ['plan_level', 'billing_frequency', 'id'];
      for (const field of blockedFields) {
        if (body[field] !== undefined && body[field] !== (plan as any)[field]) {
          return res.status(409).json({
            error: `Cannot change '${field}': ${subscriberCount} active subscribers. Create new plan instead.`,
            subscriberCount,
            blockedFields,
          });
        }
      }
    }

    const newBillingFrequency = body.billing_frequency !== undefined ? body.billing_frequency : plan.billing_frequency;
    const newYearlyDiscount = body.yearly_discount !== undefined ? body.yearly_discount : plan.yearly_discount;
    if (newBillingFrequency === 'yearly' && newYearlyDiscount > 0) {
      return res.status(400).json({ error: 'yearly_discount must be 0 for yearly billing frequency' });
    }

    // Ensure only one popular plan
    if (body.is_popular) {
      await query(`UPDATE subscription_plans SET is_popular = FALSE WHERE id <> $1`, [planId]);
    }

    const allowed = ['name', 'price', 'billing_frequency', 'yearly_discount', 'tag_limit', 'portfolio_limit', 'features', 'is_active', 'is_popular', 'coming_soon_label', 'display_order'];
    // ТЗ-182: энтитлмент multi_portfolio следует за portfolio_limit ≥ 1 —
    // при выставлении лимита фича мерджится в features автоматически.
    const mergedFeatures: Record<string, any> | null =
      body.portfolio_limit !== undefined && body.portfolio_limit > 0
        ? { ...(body.features !== undefined ? body.features : (plan.features || {})), multi_portfolio: true }
        : null;
    const fields: string[] = [];
    const values: any[] = [];
    let paramIdx = 1;

    for (const key of allowed) {
      if (body[key] !== undefined) {
        fields.push(`${key} = $${paramIdx}`);
        values.push(key === 'features' ? JSON.stringify(mergedFeatures ?? body[key]) : body[key]);
        paramIdx++;
      }
    }

    if (mergedFeatures && body.features === undefined) {
      fields.push(`features = $${paramIdx}`);
      values.push(JSON.stringify(mergedFeatures));
      paramIdx++;
    }

    // Insurance: activating a plan must clear the "coming soon" block label
    // if the admin form did not explicitly send one.
    if (body.is_active === true && body.coming_soon_label === undefined) {
      fields.push(`coming_soon_label = $${paramIdx}`);
      values.push(null);
      paramIdx++;
    }

    if (fields.length === 0) {
      return res.status(400).json({ error: 'No valid fields to update' });
    }

    values.push(planId);
    await query(
      `UPDATE subscription_plans SET ${fields.join(', ')}, updated_at = ${nowSql()} WHERE id = $${paramIdx}`,
      values
    );

    invalidatePlansCache();

    const updated = await getPlanById(planId);
    res.json({ plan: updated ? normalizePlanRow(updated) : null });
  } catch (err: any) {
    console.error('[Admin] Update plan error:', err.message);
    res.status(500).json({ error: 'Failed to update plan' });
  }
});

async function archivePlan(planId: string): Promise<{ subscriberCount: number; message: string }> {
  const plan = await getPlanById(planId);
  if (!plan) {
    const err: any = new Error('Plan not found');
    err.status = 404;
    throw err;
  }

  const pendingPayments = await query(
    `SELECT COUNT(*) as cnt FROM payments WHERE plan_id = $1 AND status = 'pending'`,
    [planId]
  );
  const pendingCount = Number(pendingPayments.rows[0]?.cnt || 0);
  if (pendingCount > 0) {
    const err: any = new Error(`Cannot archive: ${pendingCount} pending payments. Wait or cancel them.`);
    err.status = 409;
    err.pendingPayments = pendingCount;
    throw err;
  }

  const subscriberCount = await getActiveSubscriberCount(planId);
  await query(`UPDATE subscription_plans SET deleted_at = ${nowSql()} WHERE id = $1`, [planId]);
  invalidatePlansCache();

  return {
    subscriberCount,
    message: `Тариф архивирован. ${subscriberCount} активных подписчиков останутся на нём до конца оплаченного периода.`,
  };
}

// DELETE /api/admin/plans/:planId — soft delete (legacy alias for archive)
router.delete('/plans/:planId', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const planId = req.params.planId;
    const { subscriberCount, message } = await archivePlan(planId);

    res.json({
      deleted: true,
      plan_id: planId,
      active_subscribers: subscriberCount,
      message,
    });
  } catch (err: any) {
    console.error('[Admin] Delete plan error:', err.message);
    if (err.status) {
      return res.status(err.status).json({ error: err.message, pendingPayments: err.pendingPayments });
    }
    res.status(500).json({ error: 'Failed to delete plan' });
  }
});

// POST /api/admin/plans/:planId/archive — explicit archive action
router.post('/plans/:planId/archive', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const planId = req.params.planId;
    const { subscriberCount, message } = await archivePlan(planId);

    res.json({
      archived: true,
      plan_id: planId,
      active_subscribers: subscriberCount,
      message,
    });
  } catch (err: any) {
    console.error('[Admin] Archive plan error:', err.message);
    if (err.status) {
      return res.status(err.status).json({ error: err.message, pendingPayments: err.pendingPayments });
    }
    res.status(500).json({ error: 'Failed to archive plan' });
  }
});

// POST /api/admin/plans/:planId/restore
router.post('/plans/:planId/restore', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const planId = req.params.planId;
    await query(
      `UPDATE subscription_plans SET deleted_at = NULL, updated_at = ${nowSql()} WHERE id = $1`,
      [planId]
    );
    invalidatePlansCache();

    const plan = await getPlanById(planId);
    if (!plan) {
      return res.status(404).json({ error: 'Plan not found' });
    }
    res.json({ restored: true, plan: normalizePlanRow(plan) });
  } catch (err: any) {
    console.error('[Admin] Restore plan error:', err.message);
    res.status(500).json({ error: 'Failed to restore plan' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// Admin Promo Codes
// ═══════════════════════════════════════════════════════════════════════════

function normalizePromoRow(row: any): any {
  return {
    ...row,
    applicable_plans: parseDbJson(row.applicable_plans),
    is_active: USE_SQLITE ? Boolean(row.is_active) : row.is_active,
  };
}

// GET /api/admin/promo-codes
router.get('/promo-codes', adminMiddleware, async (_req, res) => {
  try {
    const result = await query(
      `SELECT * FROM promo_codes ORDER BY created_at DESC`,
      []
    );
    res.json({ promos: result.rows.map(normalizePromoRow) });
  } catch (err: any) {
    console.error('[Admin] Promo list error:', err.message);
    res.status(500).json({ error: 'Failed to fetch promo codes' });
  }
});

// POST /api/admin/promo-codes
router.post('/promo-codes', adminMiddleware, validate(CreatePromoCodeSchema), async (req: AuthRequest, res) => {
  try {
    const body = req.body;
    const userId = req.user!.userId;

    const existing = await getPromoByCode(body.code);
    if (existing) {
      return res.status(409).json({ error: 'Promo code already exists' });
    }

    const result = await query(
      `INSERT INTO promo_codes
         (code, description, discount_type, discount_value, applicable_plans, max_uses, valid_from, expires_at, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING *`,
      [
        body.code,
        body.description || null,
        body.discount_type,
        body.discount_value,
        body.applicable_plans || null,
        body.max_uses || null,
        body.valid_from || nowSql(),
        body.expires_at || null,
        userId,
      ]
    );
    res.status(201).json({ promo: normalizePromoRow(result.rows[0]) });
  } catch (err: any) {
    console.error('[Admin] Create promo error:', err.message);
    res.status(500).json({ error: 'Failed to create promo code' });
  }
});

// PUT /api/admin/promo-codes/:id
router.put('/promo-codes/:id', adminMiddleware, validate(UpdatePromoCodeSchema), async (req: AuthRequest, res) => {
  try {
    const id = req.params.id;
    const body = req.body;

    const allowed = ['description', 'discount_type', 'discount_value', 'applicable_plans', 'max_uses', 'valid_from', 'expires_at', 'is_active'];
    const fields: string[] = [];
    const values: any[] = [];
    let paramIdx = 1;

    for (const key of allowed) {
      if (body[key] !== undefined) {
        fields.push(`${key} = $${paramIdx}`);
        values.push(key === 'applicable_plans' && body[key] ? JSON.stringify(body[key]) : body[key]);
        paramIdx++;
      }
    }

    if (fields.length === 0) {
      return res.status(400).json({ error: 'No valid fields to update' });
    }

    values.push(id);
    await query(
      `UPDATE promo_codes SET ${fields.join(', ')}, updated_at = ${nowSql()} WHERE id = $${paramIdx}`,
      values
    );

    const result = await query(`SELECT * FROM promo_codes WHERE id = $1`, [id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Promo code not found' });
    }
    res.json({ promo: normalizePromoRow(result.rows[0]) });
  } catch (err: any) {
    console.error('[Admin] Update promo error:', err.message);
    res.status(500).json({ error: 'Failed to update promo code' });
  }
});

// DELETE /api/admin/promo-codes/:id — deactivate (soft)
router.delete('/promo-codes/:id', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const id = req.params.id;
    const result = await query(
      `UPDATE promo_codes SET is_active = FALSE, updated_at = ${nowSql()} WHERE id = $1 RETURNING *`,
      [id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Promo code not found' });
    }
    res.json({ deactivated: true, promo: normalizePromoRow(result.rows[0]) });
  } catch (err: any) {
    console.error('[Admin] Deactivate promo error:', err.message);
    res.status(500).json({ error: 'Failed to deactivate promo code' });
  }
});

// GET /api/admin/promo-codes/:id/stats
router.get('/promo-codes/:id/stats', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const id = req.params.id;
    const promoResult = await query(`SELECT * FROM promo_codes WHERE id = $1`, [id]);
    if (promoResult.rows.length === 0) {
      return res.status(404).json({ error: 'Promo code not found' });
    }

    const totalUses = await query(
      `SELECT COUNT(*) as cnt FROM user_promo_uses WHERE promo_code_id = $1`,
      [id]
    );
    const uniqueUsers = await query(
      `SELECT COUNT(DISTINCT user_id) as cnt FROM user_promo_uses WHERE promo_code_id = $1`,
      [id]
    );
    const revenueImpact = await query(
      `SELECT COALESCE(SUM(discount_applied), 0) as total FROM user_promo_uses WHERE promo_code_id = $1`,
      [id]
    );
    const trialConversions = await query(
      `SELECT COUNT(DISTINCT uup.user_id) as cnt
       FROM user_promo_uses uup
       JOIN users u ON u.id = uup.user_id
       WHERE uup.promo_code_id = $1
         AND uup.trial_days_used IS NOT NULL
         AND u.subscription_active = TRUE
         AND u.subscription_expires_at > ${nowSql()}`,
      [id]
    );
    const recentUses = await query(
      `SELECT u.email as user_email, uup.plan_id, uup.created_at
       FROM user_promo_uses uup
       JOIN users u ON u.id = uup.user_id
       WHERE uup.promo_code_id = $1
       ORDER BY uup.created_at DESC
       LIMIT 10`,
      [id]
    );

    res.json({
      promo: normalizePromoRow(promoResult.rows[0]),
      total_uses: Number(totalUses.rows[0]?.cnt || 0),
      unique_users: Number(uniqueUsers.rows[0]?.cnt || 0),
      revenue_impact: Number(revenueImpact.rows[0]?.total || 0),
      trial_conversions: Number(trialConversions.rows[0]?.cnt || 0),
      recent_uses: recentUses.rows,
    });
  } catch (err: any) {
    console.error('[Admin] Promo stats error:', err.message);
    res.status(500).json({ error: 'Failed to fetch promo stats' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// Admin Features
// ═══════════════════════════════════════════════════════════════════════════

router.get('/features', adminMiddleware, listAllFeatures);
router.post('/features', adminMiddleware, validate(CreateFeatureSchema), createFeature);
router.put('/features/:id', adminMiddleware, updateFeature);

// ═══════════════════════════════════════════════════════════════════════════
// Admin Calendar Events CRUD
// Routes are mounted under /api/admin, so full paths are:
//   GET    /api/admin/calendar/events
//   POST   /api/admin/calendar/events
//   PUT    /api/admin/calendar/events/:date/:title/:kind
//   DELETE /api/admin/calendar/events/:date/:title/:kind
// ═══════════════════════════════════════════════════════════════════════════

function calendarErrorStatus(err: any): number {
  if (err && typeof err.status === 'number') return err.status;
  if (err && err.message && typeof err.message === 'string') {
    const msg = err.message.toLowerCase();
    if (msg.includes('not found')) return 404;
    if (msg.includes('already exists')) return 409;
    if (msg.includes('invalid') || msg.includes('required') || msg.includes('must be') || msg.includes('duplicate')) return 400;
  }
  return 500;
}

// GET /api/admin/calendar/events/:date/:title/:kind
router.get('/calendar/events/:date/:title/:kind', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const date = decodeURIComponent(req.params.date);
    const title = decodeURIComponent(req.params.title);
    const kind = decodeURIComponent(req.params.kind);

    const event = await getCalendarEventGroup(date, title, kind);
    if (!event) {
      return res.status(404).json({ error: 'Event not found' });
    }
    res.json({ event });
  } catch (err: any) {
    console.error('[Admin] Calendar event get error:', err.message);
    const status = calendarErrorStatus(err);
    res.status(status).json({ error: status === 500 ? 'Internal error' : err.message || 'Failed to fetch calendar event' });
  }
});

// GET /api/admin/calendar/history — архивные события (date < server_date − 14)
router.get('/calendar/history', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const filters = {
      ticker: req.query.ticker as string | undefined,
      from: req.query.from as string | undefined,
      to: req.query.to as string | undefined,
      search: req.query.search as string | undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
      offset: req.query.offset ? Number(req.query.offset) : undefined,
    };

    const { events, total } = await listCalendarHistory(filters);
    res.json({ events, total });
  } catch (err: any) {
    console.error('[Admin] Calendar history error:', err.message);
    const status = calendarErrorStatus(err);
    res.status(status).json({ error: status === 500 ? 'Internal error' : err.message || 'Failed to fetch calendar history' });
  }
});

// GET /api/admin/calendar/events
router.get('/calendar/events', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const filters = {
      date_from: req.query.date_from as string | undefined,
      date_to: req.query.date_to as string | undefined,
      past: req.query.past === '1' || req.query.past === 'true' ? true : undefined,
      search: req.query.search as string | undefined,
      kind: req.query.kind as string | undefined,
      status: req.query.status as string | undefined,
      possible_duplicate: req.query.possible_duplicate === 'true' ? true : undefined,
      tombstones: req.query.tombstones === 'true' ? true : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
      offset: req.query.offset ? Number(req.query.offset) : undefined,
    };

    const { events, total } = await listCalendarEventGroups(filters);
    res.json({ events, total });
  } catch (err: any) {
    console.error('[Admin] Calendar events list error:', err.message);
    const status = calendarErrorStatus(err);
    res.status(status).json({ error: status === 500 ? 'Internal error' : err.message || 'Failed to list calendar events' });
  }
});

// DELETE /api/admin/calendar/events/tombstone — restore a previously deleted event
router.delete('/calendar/events/tombstone', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const date = decodeURIComponent(req.query.date as string);
    const title = decodeURIComponent(req.query.title as string);
    const company = decodeURIComponent(req.query.company as string);
    const originalTitle = typeof req.query.original_title === 'string'
      ? decodeURIComponent(req.query.original_title)
      : undefined;

    await restoreCalendarEventGroup(date, title, company, originalTitle);
    res.json({ success: true });
  } catch (err: any) {
    console.error('[Admin] Calendar event restore error:', err.message);
    const status = calendarErrorStatus(err);
    res.status(status).json({ error: status === 500 ? 'Internal error' : err.message || 'Failed to restore calendar event' });
  }
});

// POST /api/admin/calendar/events
router.post('/calendar/events', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    await createCalendarEventGroup(req.body);
    res.json({ success: true });
  } catch (err: any) {
    console.error('[Admin] Calendar event create error:', err.message);
    const status = calendarErrorStatus(err);
    res.status(status).json({ error: status === 500 ? 'Internal error' : err.message || 'Failed to create calendar event' });
  }
});

// PUT /api/admin/calendar/events/:date/:title/:kind
router.put('/calendar/events/:date/:title/:kind', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const oldDate = decodeURIComponent(req.params.date);
    const oldTitle = decodeURIComponent(req.params.title);
    const oldKind = decodeURIComponent(req.params.kind);

    await updateCalendarEventGroup(oldDate, oldTitle, oldKind, req.body);
    res.json({ success: true });
  } catch (err: any) {
    console.error('[Admin] Calendar event update error:', err.message);
    const status = calendarErrorStatus(err);
    res.status(status).json({ error: status === 500 ? 'Internal error' : err.message || 'Failed to update calendar event' });
  }
});

// DELETE /api/admin/calendar/events/:date/:title/:kind
router.delete('/calendar/events/:date/:title/:kind', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const date = decodeURIComponent(req.params.date);
    const title = decodeURIComponent(req.params.title);
    const kind = decodeURIComponent(req.params.kind);

    await deleteCalendarEventGroup(date, title, kind);
    res.json({ success: true });
  } catch (err: any) {
    console.error('[Admin] Calendar event delete error:', err.message);
    const status = calendarErrorStatus(err);
    res.status(status).json({ error: status === 500 ? 'Internal error' : err.message || 'Failed to delete calendar event' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// Provider slice ingest (M3)
// POST /api/admin/calendar/:source
// GET  /api/admin/calendar/sources
// ═══════════════════════════════════════════════════════════════════════════

router.get('/calendar/sources', adminMiddleware, async (_req, res) => {
  try {
    const serverDate = await getMskDateString();
    const windowStart = addDays(serverDate, -2);

    const sourcesMeta = await query('SELECT source, uploaded_at, last_stale_alert_at, last_warnings FROM calendar_sources');
    const countsResult = await query(
      `SELECT source,
              COUNT(*) as cnt,
              COUNT(DISTINCT date) as days
       FROM calendar_events_raw
       GROUP BY source`
    );
    const counts = new Map<string, number>();
    const days = new Map<string, number>();
    for (const row of countsResult.rows) {
      counts.set(row.source, Number(row.cnt || 0));
      days.set(row.source, Number(row.days || 0));
    }

    const coverageResult = await query(
      `SELECT source, MAX(date) as max_date FROM calendar_events_raw
       WHERE source IN ('investmint', 'smartlab', 'bcs', 'global')
       GROUP BY source`
    );
    const coverage = new Map<string, string>();
    for (const row of coverageResult.rows) {
      const maxDate = normalizeDbDate(row.max_date);
      if (maxDate) coverage.set(row.source, maxDate);
    }

    const metaBySource = new Map<string, any>();
    for (const row of sourcesMeta.rows) {
      metaBySource.set(row.source, row);
    }

    function parseLastWarnings(raw: unknown): string[] {
      if (!raw || typeof raw !== 'string') return [];
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    }

    const result = PROVIDER_PRIORITY.map((source) => {
      const meta = metaBySource.get(source);
      const eventsCount = counts.get(source) || 0;
      const daysCount = days.get(source) || 0;
      const maxDate = coverage.get(source);
      const stale = isFeedSource(source)
        ? !!(maxDate && maxDate < windowStart && eventsCount > 0)
        : false;
      return {
        source,
        uploaded_at: meta?.uploaded_at ? new Date(meta.uploaded_at).toISOString() : null,
        events_count: eventsCount,
        days: daysCount,
        last_stale_alert_at: meta?.last_stale_alert_at ? new Date(meta.last_stale_alert_at).toISOString() : null,
        last_warnings: parseLastWarnings(meta?.last_warnings),
        stale,
        feed: isFeedSource(source),
        adapter_ready: isAdapterReady(source),
      };
    });

    res.json(result);
  } catch (err: any) {
    console.error('[Admin] Calendar sources error:', err.message);
    res.status(500).json({ error: 'Failed to fetch calendar sources' });
  }
});

// DELETE /api/admin/calendar/sources/:source — очистка среза провайдера.
// Поддерживается только legacy; остальные источники перезаписываются через POST ingest.
router.delete('/calendar/sources/:source', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const source = req.params.source;
    if (source !== 'legacy') {
      return res.status(400).json({ error: 'чистка поддерживается только для legacy' });
    }

    await withCalendarTransaction(async (q) => {
      await q(`DELETE FROM calendar_events_raw WHERE source = $1`, [source]);
      await q(`DELETE FROM calendar_sources WHERE source = $1`, [source]);
    });

    // Канон пересобирается в фоне (коалесцинг внутри scheduleCanonicalRewrite)
    scheduleCanonicalRewrite();

    res.json({ success: true });
  } catch (err: any) {
    console.error('[Admin] Calendar source delete error:', err.message);
    const status = calendarErrorStatus(err);
    res.status(status).json({ error: status === 500 ? 'Internal error' : err.message || 'Failed to delete calendar source' });
  }
});

// GET /api/admin/calendar/settings — текущее состояние рубильника LLM.
router.get('/calendar/settings', adminMiddleware, async (_req: AuthRequest, res) => {
  try {
    const llm_enabled = await getCalendarLlmEnabled();
    res.json({ llm_enabled });
  } catch (err: any) {
    console.error('[Admin] Calendar settings get error:', err.message);
    res.status(500).json({ error: 'Failed to fetch calendar settings' });
  }
});

// PUT /api/admin/calendar/settings — включить/выключить LLM-матчинг тегов.
router.put('/calendar/settings', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const { llm_enabled } = req.body;
    if (typeof llm_enabled !== 'boolean') {
      return res.status(400).json({ error: 'llm_enabled must be a boolean' });
    }

    const value = llm_enabled ? 'true' : 'false';
    if (USE_SQLITE) {
      await query(
        `INSERT OR REPLACE INTO calendar_settings (key, value) VALUES (?, ?)`,
        ['llm_enabled', value]
      );
    } else {
      await query(
        `INSERT INTO calendar_settings (key, value) VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = $2`,
        ['llm_enabled', value]
      );
    }

    const enabled = await getCalendarLlmEnabled();
    res.json({ llm_enabled: enabled });
  } catch (err: any) {
    console.error('[Admin] Calendar settings put error:', err.message);
    res.status(500).json({ error: 'Failed to update calendar settings' });
  }
});

// ═══ Radio flags (ТЗ-45) — управление runtime-флагами радио из админки ═══

// GET /api/admin/radio-flags — эффективные значения + статус ключа Minimax
// + список допустимых голосов (админка не хардкодит whitelist).
router.get('/radio-flags', adminMiddleware, async (_req: AuthRequest, res) => {
  try {
    const flags = await getRadioFlags();
    res.json({
      flags,
      minimax_configured: !!process.env.MINIMAX_API_KEY,
      allowed_voices: MINIMAX_VOICE_IDS,
    });
  } catch (err: any) {
    console.error('[Admin] Radio flags get error:', err.message);
    res.status(500).json({ error: 'Failed to fetch radio flags' });
  }
});

// PUT /api/admin/radio-flags — body { key, value } → setRadioFlag.
// 400 на невалидный ключ/значение (whitelist + валидация в сервисе).
router.put('/radio-flags', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const { key, value } = req.body || {};
    if (typeof key !== 'string' || key.length === 0) {
      return res.status(400).json({ error: 'key is required' });
    }
    const result = await setRadioFlag(key, value, req.user!.userId);
    const flags = await getRadioFlags();
    res.json({ success: true, key, old_value: result.oldValue, new_value: result.newValue, flags });
  } catch (err: any) {
    if (err instanceof RadioFlagError) {
      return res.status(400).json({ error: err.message });
    }
    console.error('[Admin] Radio flags put error:', err.message);
    res.status(500).json({ error: 'Failed to update radio flag' });
  }
});

// POST /api/admin/radio-flags/reset — удалить все строки, дефолты применятся сами.
router.post('/radio-flags/reset', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    await resetRadioFlags(req.user!.userId);
    const flags = await getRadioFlags();
    res.json({ success: true, flags });
  } catch (err: any) {
    console.error('[Admin] Radio flags reset error:', err.message);
    res.status(500).json({ error: 'Failed to reset radio flags' });
  }
});

// ═══ ТЗ68: Голоса TTS — динамический список, preview, custom voices ═══

// GET /api/admin/radio/voices — список голосов Minimax (POST /v1/get_voice × 3 типа)
// + merge с метаданными MINIMAX_VOICES + probe доступности в аккаунте. Кэш 24ч.
// source: 'minimax' | 'static' (fallback, если API недоступен).
router.get('/radio/voices', adminMiddleware, async (_req: AuthRequest, res) => {
  try {
    const { voices, source } = await getAvailableVoices(process.env.MINIMAX_API_KEY);
    res.json({ voices, source, count: voices.length });
  } catch (err: any) {
    console.error('[Admin] Radio voices error:', err.message);
    res.status(500).json({ error: 'Failed to fetch voices' });
  }
});

// POST /api/admin/radio/voices/preview — генерация mp3 для тестового прослушивания.
// Без кэша (превью всегда свежее), без rate-limit (adminMiddleware достаточно).
// Жёсткий whitelist voice_id НЕ применяем — смысл ТЗ в пробе голосов вне списка;
// недоступный в аккаунте голос отсекается по status_code 2054 → 503.
router.post('/radio/voices/preview', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const { voice_id, text, speed = 1.05, pitch = 0 } = req.body || {};
    if (typeof text !== 'string' || text.trim().length === 0) {
      return res.status(400).json({ error: 'invalid_text', message: 'text required (1-1000 chars)' });
    }
    if (text.length > 1000) {
      return res.status(400).json({ error: 'text_too_long', limit: 1000 });
    }
    const voiceId = typeof voice_id === 'string' && voice_id ? voice_id : 'presenter_male';
    const apiKey = process.env.MINIMAX_API_KEY;
    if (!apiKey) {
      return res.status(503).json({ error: 'minimax_not_configured' });
    }

    const buf = await generatePreviewMp3(text, voiceId, Number(speed) || 1, Number(pitch) || 0, apiKey);
    res.set('Content-Type', 'audio/mpeg');
    res.set('Cache-Control', 'no-store');
    res.send(buf);
  } catch (err: any) {
    if (err instanceof VoiceNotInAccountError) {
      return res.status(503).json({
        error: 'voice_not_in_account',
        status_code: 2054,
        message: 'Голос не доступен на текущем плане Minimax',
      });
    }
    console.error('[Admin] Voice preview error:', err.message);
    res.status(500).json({ error: 'preview_failed', detail: String(err.message).slice(0, 200) });
  }
});

// GET /api/admin/radio/voices/custom — клонированные/сгенерированные голоса.
// Заглушка для ТЗ69: на текущем тарифе Minimax обычно пустые (plan not support).
router.get('/radio/voices/custom', adminMiddleware, async (_req: AuthRequest, res) => {
  try {
    const apiKey = process.env.MINIMAX_API_KEY;
    if (!apiKey) return res.status(503).json({ error: 'minimax_not_configured' });
    const { cloned, generated } = await getCustomVoices(apiKey);
    res.json({ cloned, generated, planSupport: { clone: 'unsupported', design: 'unsupported' } });
  } catch (err: any) {
    console.error('[Admin] Custom voices error:', err.message);
    res.status(500).json({ error: 'fetch_custom_voices_failed' });
  }
});

// ═══ TZ70: Music Library — загрузка и управление фоновыми треками радио ═══
// Security (аудит 2026-09-28): H-1 disk-cap 2 ГБ, H-3 duplicate-check при upload,
// H-4 validateMusicFilename (null byte / separator / length / hidden), M-2 masked
// logging (только коды ошибок, без paths из err.message).
// Имя файла несёт метаданные: N_title_YY_tempo_genre.mp3 — см. config/radio.ts.

// H-3: race-condition protection — если файл уже существует → 409 conflict.
// multer.diskStorage.filename с async-проверкой fs.access перед записью.
const musicUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, PULSE_MUSIC_DIR),
    filename: async (_req, file, cb) => {
      try {
        await fs.access(path.join(PULSE_MUSIC_DIR, file.originalname));
        return cb(new Error('duplicate_filename'), '');
      } catch {
        cb(null, file.originalname);
      }
    },
  }),
  limits: { fileSize: PULSE_MUSIC_MAX_FILE_SIZE },
  fileFilter: (_req, file, cb) => {
    // H-4: усиленная валидация имени (regex + null byte + separator + length)
    const validation = validateMusicFilename(file.originalname);
    if (!validation.ok) {
      return cb(new Error(`invalid_filename:${validation.reason}`));
    }
    cb(null, true);
  },
});

// POST /api/admin/radio/music/upload — multipart, field 'file'
router.post('/radio/music/upload', adminMiddleware, async (req, res) => {
  musicUpload.single('file')(req, res, async (err: any) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: 'file_too_large', limit: PULSE_MUSIC_MAX_FILE_SIZE });
      }
      if (typeof err.message === 'string' && err.message.startsWith('invalid_filename:')) {
        const reason = err.message.split(':')[1];
        return res.status(400).json({
          error: 'invalid_filename',
          reason,
          message: 'Имя файла должно быть: N_title_YY_tempo_genre.mp3 (например 3_mysong_26_slow_rnb.mp3)',
        });
      }
      if (err.message === 'duplicate_filename') {
        return res.status(409).json({
          error: 'duplicate_filename',
          message: 'Файл уже существует, используйте PATCH для переименования',
        });
      }
      // M-2: err.message не утекаем в response — только код/тип в логи
      console.error('[Admin] Music upload error:', { code: err?.code, type: err?.constructor?.name });
      return res.status(400).json({ error: 'upload_failed' });
    }
    if (!req.file) return res.status(400).json({ error: 'no_file' });

    const uploadedPath = path.join(PULSE_MUSIC_DIR, req.file.filename);

    // H-4: повторная валидация (defense-in-depth поверх multer fileFilter)
    const validation = validateMusicFilename(req.file.filename);
    if (!validation.ok) {
      await fs.unlink(uploadedPath).catch(() => {});
      return res.status(400).json({ error: 'invalid_filename', reason: validation.reason });
    }

    // Magic bytes (второй слой поверх nosniff): реально ли это mp3
    try {
      const fd = await fs.open(uploadedPath, 'r');
      const head = Buffer.alloc(3);
      await fd.read(head, 0, 3, 0);
      await fd.close();
      if (!hasMp3MagicBytes(head)) {
        await fs.unlink(uploadedPath).catch(() => {});
        return res.status(400).json({ error: 'not_an_mp3' });
      }
    } catch (readErr: any) {
      await fs.unlink(uploadedPath).catch(() => {});
      console.error('[Admin] Music upload magic-bytes check:', { code: readErr?.code });
      return res.status(500).json({ error: 'upload_failed' });
    }

    // H-1: disk-cap. Считаем ПОСЛЕ сохранения — при превышении удаляем и отказываем
    const folderSize = await getMusicFolderSize();
    if (folderSize > PULSE_MUSIC_MAX_FOLDER_SIZE) {
      await fs.unlink(uploadedPath).catch(() => {});
      invalidateMusicCache();
      return res.status(413).json({
        error: 'folder_too_large',
        limit: PULSE_MUSIC_MAX_FOLDER_SIZE,
        current: folderSize,
      });
    }

    // count check (после disk-cap, чтобы приоритет был на размере)
    const files = await listMusicFiles();
    if (files.length > PULSE_MUSIC_MAX_FILES) {
      await fs.unlink(uploadedPath).catch(() => {});
      invalidateMusicCache();
      return res.status(400).json({ error: 'too_many_files', limit: PULSE_MUSIC_MAX_FILES });
    }

    invalidateMusicCache();
    const meta = parseMusicFilename(req.file.filename);
    res.json({ ok: true, filename: req.file.filename, metadata: meta });
  });
});

// DELETE /api/admin/radio/music/:filename
router.delete('/radio/music/:filename', adminMiddleware, async (req, res) => {
  const filename = req.params.filename;
  const validation = validateMusicFilename(filename);
  if (!validation.ok) {
    return res.status(400).json({ error: 'invalid_filename', reason: validation.reason });
  }
  const filepath = path.resolve(PULSE_MUSIC_DIR, filename);
  if (!filepath.startsWith(PULSE_MUSIC_DIR + path.sep)) {
    return res.status(400).json({ error: 'invalid_filename' });
  }
  try {
    await fs.unlink(filepath);
    invalidateMusicCache();
    res.json({ ok: true });
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      return res.status(404).json({ error: 'not_found' });
    }
    console.error('[Admin] Music delete error:', { code: err?.code });
    res.status(500).json({ error: 'delete_failed' });
  }
});

// PATCH /api/admin/radio/music/:filename — переименование (коррекция метаданных)
router.patch('/radio/music/:filename', adminMiddleware, async (req, res) => {
  const filename = req.params.filename;
  const newFilename = req.body?.newFilename;

  const oldValidation = validateMusicFilename(filename);
  if (!oldValidation.ok) {
    return res.status(400).json({ error: 'invalid_filename', reason: oldValidation.reason, target: 'old' });
  }
  if (typeof newFilename !== 'string') {
    return res.status(400).json({ error: 'invalid_filename_format' });
  }
  const newValidation = validateMusicFilename(newFilename);
  if (!newValidation.ok) {
    return res.status(400).json({ error: 'invalid_filename', reason: newValidation.reason, target: 'new' });
  }

  const oldPath = path.resolve(PULSE_MUSIC_DIR, filename);
  const newPath = path.resolve(PULSE_MUSIC_DIR, newFilename);
  if (!oldPath.startsWith(PULSE_MUSIC_DIR + path.sep) || !newPath.startsWith(PULSE_MUSIC_DIR + path.sep)) {
    return res.status(400).json({ error: 'invalid_filename' });
  }
  try {
    // fs.rename перезаписал бы существующий файл — отдаём 409 conflict
    try {
      await fs.access(newPath);
      return res.status(409).json({ error: 'target_filename_exists', target: newFilename });
    } catch {
      // OK — целевой файл не существует
    }
    await fs.rename(oldPath, newPath);
    invalidateMusicCache();
    res.json({ ok: true, filename: newFilename });
  } catch (err: any) {
    console.error('[Admin] Music rename error:', { code: err?.code });
    res.status(500).json({ error: 'rename_failed' });
  }
});

// ═══ TZ71: SFX Library — загрузка и управление звуковыми эффектами ═══
// Security симметрично music: H-1 disk-cap 100 МБ, H-3 duplicate-check,
// H-4 validateSfxFilename, magic bytes по формату (mp3/wav/ogg), M-2 masked logging.
// Имя без метаданных: [a-z0-9_]+.(mp3|wav|ogg) — см. config/radio.ts.

// H-3: race-condition protection — если файл уже существует → 409 conflict.
const sfxUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, PULSE_SFX_DIR),
    filename: async (_req, file, cb) => {
      try {
        await fs.access(path.join(PULSE_SFX_DIR, file.originalname));
        return cb(new Error('duplicate_filename'), '');
      } catch {
        cb(null, file.originalname);
      }
    },
  }),
  limits: { fileSize: PULSE_SFX_MAX_FILE_SIZE },
  fileFilter: (_req, file, cb) => {
    // H-4: усиленная валидация имени (regex + null byte + separator + length)
    const validation = validateSfxFilename(file.originalname);
    if (!validation.ok) {
      return cb(new Error(`invalid_filename:${validation.reason}`));
    }
    cb(null, true);
  },
});

// POST /api/admin/radio/sfx/upload — multipart, field 'file'
router.post('/radio/sfx/upload', adminMiddleware, async (req, res) => {
  sfxUpload.single('file')(req, res, async (err: any) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: 'file_too_large', limit: PULSE_SFX_MAX_FILE_SIZE });
      }
      if (typeof err.message === 'string' && err.message.startsWith('invalid_filename:')) {
        const reason = err.message.split(':')[1];
        return res.status(400).json({
          error: 'invalid_filename',
          reason,
          message: 'Имя файла: строчные латинские буквы, цифры и подчёркивания, расширение .mp3/.wav/.ogg (например news_cue.mp3)',
        });
      }
      if (err.message === 'duplicate_filename') {
        return res.status(409).json({
          error: 'duplicate_filename',
          message: 'Файл уже существует, используйте PATCH для переименования',
        });
      }
      // M-2: err.message не утекаем в response — только код/тип в логи
      console.error('[Admin] Sfx upload error:', { code: err?.code, type: err?.constructor?.name });
      return res.status(400).json({ error: 'upload_failed' });
    }
    if (!req.file) return res.status(400).json({ error: 'no_file' });

    const uploadedPath = path.join(PULSE_SFX_DIR, req.file.filename);

    // H-4: повторная валидация (defense-in-depth поверх multer fileFilter)
    const validation = validateSfxFilename(req.file.filename);
    if (!validation.ok) {
      await fs.unlink(uploadedPath).catch(() => {});
      return res.status(400).json({ error: 'invalid_filename', reason: validation.reason });
    }

    // Magic bytes (второй слой поверх nosniff): сигнатура должна совпадать с расширением
    try {
      const fd = await fs.open(uploadedPath, 'r');
      const head = Buffer.alloc(12);
      await fd.read(head, 0, 12, 0);
      await fd.close();
      if (!hasSfxMagicBytes(head, req.file.filename)) {
        await fs.unlink(uploadedPath).catch(() => {});
        return res.status(400).json({ error: 'not_an_audio' });
      }
    } catch (readErr: any) {
      await fs.unlink(uploadedPath).catch(() => {});
      console.error('[Admin] Sfx upload magic-bytes check:', { code: readErr?.code });
      return res.status(500).json({ error: 'upload_failed' });
    }

    // H-1: disk-cap. Считаем ПОСЛЕ сохранения — при превышении удаляем и отказываем
    const folderSize = await getSfxFolderSize();
    if (folderSize > PULSE_SFX_MAX_FOLDER_SIZE) {
      await fs.unlink(uploadedPath).catch(() => {});
      invalidateSfxCache();
      return res.status(413).json({
        error: 'folder_too_large',
        limit: PULSE_SFX_MAX_FOLDER_SIZE,
        current: folderSize,
      });
    }

    // count check (после disk-cap, чтобы приоритет был на размере)
    const files = await listSfxFiles();
    if (files.length > PULSE_SFX_MAX_FILES) {
      await fs.unlink(uploadedPath).catch(() => {});
      invalidateSfxCache();
      return res.status(400).json({ error: 'too_many_files', limit: PULSE_SFX_MAX_FILES });
    }

    invalidateSfxCache();
    res.json({ ok: true, filename: req.file.filename });
  });
});

// DELETE /api/admin/radio/sfx/:filename
router.delete('/radio/sfx/:filename', adminMiddleware, async (req, res) => {
  const filename = req.params.filename;
  const validation = validateSfxFilename(filename);
  if (!validation.ok) {
    return res.status(400).json({ error: 'invalid_filename', reason: validation.reason });
  }
  const filepath = path.resolve(PULSE_SFX_DIR, filename);
  if (!filepath.startsWith(PULSE_SFX_DIR + path.sep)) {
    return res.status(400).json({ error: 'invalid_filename' });
  }
  try {
    await fs.unlink(filepath);
    invalidateSfxCache();
    res.json({ ok: true });
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      return res.status(404).json({ error: 'not_found' });
    }
    console.error('[Admin] Sfx delete error:', { code: err?.code });
    res.status(500).json({ error: 'delete_failed' });
  }
});

// PATCH /api/admin/radio/sfx/:filename — переименование
router.patch('/radio/sfx/:filename', adminMiddleware, async (req, res) => {
  const filename = req.params.filename;
  const newFilename = req.body?.newFilename;

  const oldValidation = validateSfxFilename(filename);
  if (!oldValidation.ok) {
    return res.status(400).json({ error: 'invalid_filename', reason: oldValidation.reason, target: 'old' });
  }
  if (typeof newFilename !== 'string') {
    return res.status(400).json({ error: 'invalid_filename_format' });
  }
  const newValidation = validateSfxFilename(newFilename);
  if (!newValidation.ok) {
    return res.status(400).json({ error: 'invalid_filename', reason: newValidation.reason, target: 'new' });
  }

  const oldPath = path.resolve(PULSE_SFX_DIR, filename);
  const newPath = path.resolve(PULSE_SFX_DIR, newFilename);
  if (!oldPath.startsWith(PULSE_SFX_DIR + path.sep) || !newPath.startsWith(PULSE_SFX_DIR + path.sep)) {
    return res.status(400).json({ error: 'invalid_filename' });
  }
  try {
    // fs.rename перезаписал бы существующий файл — отдаём 409 conflict
    try {
      await fs.access(newPath);
      return res.status(409).json({ error: 'target_filename_exists', target: newFilename });
    } catch {
      // OK — целевой файл не существует
    }
    await fs.rename(oldPath, newPath);
    invalidateSfxCache();
    res.json({ ok: true, filename: newFilename });
  } catch (err: any) {
    console.error('[Admin] Sfx rename error:', { code: err?.code });
    res.status(500).json({ error: 'rename_failed' });
  }
});

// POST /api/admin/calendar/manual/upload — свободная загрузка событий в ручной срез.
// Объявлен ДО /calendar/:source, иначе Express съест «manual» как :source.
// Merge-only: только добавляет, ничего не удаляет, лимит дат не действует.
router.post('/calendar/manual/upload', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const dryRun = req.query.dry_run === '1' || req.query.dry_run === 'true';
    const raw = req.body;
    if (!Array.isArray(raw) || raw.length === 0) {
      return res.status(400).json({ error: 'тело запроса должно быть непустым массивом событий' });
    }
    const result = await uploadManualSlice(raw, dryRun);
    res.json(result);
  } catch (err: any) {
    console.error('[Admin] Calendar manual upload error:', err.message);
    const status = calendarErrorStatus(err);
    res.status(status).json({ error: status === 500 ? 'Internal error' : err.message || 'Failed to upload manual events' });
  }
});

router.post('/calendar/:source', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const requestedSource = req.params.source;
    const dryRun = req.query.dry_run === '1' || req.query.dry_run === 'true';
    const raw = req.body;

    let source = requestedSource;
    let adapter: CalendarAdapter | undefined;

    if (source === 'auto') {
      const detection = detectAdapter(raw);
      if (detection.ambiguous) {
        const candidates = getAdapters()
          .filter((a) => !a.stub)
          .map((a) => a.source);
        return res.status(400).json({ error: 'формат неоднозначен, укажите :source', candidates });
      }
      if (!detection.adapter) {
        return res.status(400).json({ error: 'формат не распознан' });
      }
      if (detection.adapter.stub) {
        return res.status(400).json({ error: 'источник пока не поддерживается' });
      }
      source = detection.adapter.source;
      adapter = detection.adapter;
    } else {
      adapter = getAdapterBySource(source);
      if (!adapter) {
        return res.status(400).json({ error: `неизвестный источник: ${source}` });
      }
      if (adapter.stub) {
        return res.status(400).json({ error: 'источник пока не поддерживается' });
      }
    }

    const { events, warnings: parseWarnings } = adapter.parse(raw);
    const serverDate = await getMskDateString();
    const validation = validateProviderSlice(source, events, serverDate);

    if (validation.reject) {
      return res.status(400).json({ error: validation.reject, warnings: validation.warnings });
    }

    const flatRows = toRawRows(events, source);
    const allWarnings = [...parseWarnings.details, ...validation.warnings];
    const result = await ingestProviderSlice(source, flatRows, dryRun, allWarnings);

    const uniqueDates = new Set(events.map((e) => e.date));
    const sortedDates = Array.from(uniqueDates).sort();

    const parsed = {
      days: uniqueDates.size,
      events: events.length,
      no_ticker: parseWarnings.noTicker || 0,
      skipped: parseWarnings.skipped || 0,
      date_from: sortedDates.length > 0 ? sortedDates[0] : null,
      date_to: sortedDates.length > 0 ? sortedDates[sortedDates.length - 1] : null,
      warnings: allWarnings,
    };

    // Live: канон пересобирается в фоне, отвечаем сразу после записи raw.
    // Синхронные broadcast/invalidate убраны — их делает scheduleCanonicalRewrite.
    if (result.queued) {
      return res.json({ parsed, queued: true });
    }

    res.json({
      parsed,
      diff: result.diff.counts,
      samples: {
        new: result.diff.samples.new,
        removed: result.diff.samples.removed,
        upgraded: result.diff.samples.upgraded,
        updated: result.diff.samples.updated,
      },
      generated_at: result.generatedAt,
    });
  } catch (err: any) {
    console.error('[Admin] Calendar provider upload error:', err.message);
    const status = calendarErrorStatus(err);
    res.status(status).json({ error: status === 500 ? 'Internal error' : err.message || 'Failed to upload provider slice' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// TZ-197-club Задача 6 (v2): таба «Клуб» — список членов + ручные действия.
// Всё под adminMiddleware (per-request is_admin + is_blocked) + adminLimiter
// (монтирование /api/admin в index.ts). Деградация без TELEGRAM_CLUB_CHAT_ID:
// kick → 503 club_not_configured (grant/revoke-manual — только БД, работают).
// ═══════════════════════════════════════════════════════════════════════════

// GET /api/admin/club/members — список членов клуба + счётчики в шапке ответа
router.get('/club/members', adminMiddleware, async (_req, res) => {
  try {
    const result = await query(
      `SELECT m.user_id, u.email, u.username, u.subscription_plan, u.subscription_expires_at,
              m.status, m.is_manual, m.manual_revoked_at, m.tg_user_id,
              m.invite_link, m.invited_at, m.joined_at, m.kicked_at, m.kick_reason, m.updated_at
       FROM telegram_club_members m
       JOIN users u ON u.id = m.user_id
       ORDER BY m.updated_at DESC`
    );

    const rows = result.rows.map((row: any) => ({
      ...row,
      is_manual: row.is_manual === true || row.is_manual === 1,
    }));

    const counters = {
      members: rows.filter((r: any) => r.status === 'member').length,
      invited: rows.filter((r: any) => r.status === 'invited').length,
      kicked: rows.filter((r: any) => r.status === 'kicked').length,
      manual: rows.filter((r: any) => r.is_manual && !r.manual_revoked_at).length,
    };

    res.json({ members: rows, counters });
  } catch (err: any) {
    console.error('[Admin] Club members list failed:', err.message);
    res.status(500).json({ error: 'Failed to fetch club members' });
  }
});

// POST /api/admin/club/grant — ручная выдача доступа без тарифа (email)
router.post('/club/grant', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const email = String(req.body?.email || '').trim();
    if (!email) {
      return res.status(400).json({ error: 'email required' });
    }

    const userResult = await query(
      `SELECT id FROM users WHERE LOWER(email) = LOWER($1)`,
      [email]
    );
    const targetUserId: string | undefined = userResult.rows[0]?.id;
    if (!targetUserId) {
      return res.status(404).json({ error: 'user_not_found' });
    }

    const existing = await query(
      `SELECT status, invite_link FROM telegram_club_members WHERE user_id = $1`,
      [targetUserId]
    );
    const existingRow = existing.rows[0];
    const alreadyMember = existingRow?.status === 'member';

    // Перед выдачей узнаём каналы и тариф — если упадёт, БД ещё не тронута.
    const [notify_channels, tariffHasClub] = await Promise.all([
      getClubNotifyChannels(targetUserId),
      hasFeature(targetUserId, 'club_access'),
    ]);

    // Если юзер раньше был kicked/left, его старая ссылка уже отозвана — чистим её.
    if (existingRow && ['kicked', 'left'].includes(existingRow.status) && existingRow.invite_link) {
      await revokeClubInviteLink(existingRow.invite_link).catch(() => {});
    }

    // v2: is_manual=TRUE + manual_revoked_at=NULL — доступ есть, аудит не сносит.
    // Статус 'member' не трогаем, остальные → 'invited' (обычный путь через ЛК).
    // При переходе из kicked/left очищаем invite_link и обновляем invited_at.
    await query(
      `INSERT INTO telegram_club_members (user_id, is_manual, manual_revoked_at, status, kick_reason, invite_link, invited_at, updated_at)
       VALUES ($1, TRUE, NULL, 'invited', NULL, NULL, ${nowSql()}, ${nowSql()})
       ON CONFLICT (user_id) DO UPDATE SET
         is_manual = TRUE,
         manual_revoked_at = NULL,
         kick_reason = NULL,
         status = CASE WHEN telegram_club_members.status = 'member' THEN 'member' ELSE 'invited' END,
         invite_link = CASE WHEN telegram_club_members.status IN ('kicked', 'left') THEN NULL ELSE telegram_club_members.invite_link END,
         invited_at = CASE WHEN telegram_club_members.status = 'member' THEN telegram_club_members.invited_at ELSE ${nowSql()} END,
         updated_at = ${nowSql()}`,
      [targetUserId]
    );

    logClubManualGrant(req.user!.userId, targetUserId).catch(() => {});
    console.log(`[Club] Manual grant admin=${req.user!.userId} target=${targetUserId}`);

    res.json({ ok: true, userId: targetUserId, alreadyMember, notify_channels, tariffHasClub });
  } catch (err: any) {
    console.error('[Admin] Club grant failed:', err.message);
    res.status(500).json({ error: 'Failed to grant club access' });
  }
});

// GET /api/admin/club/precheck — проверка перед ручной выдачей (ТЗ-241)
router.get('/club/precheck', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = String(req.query.user_id || '').trim();
    if (!userId) {
      return res.status(400).json({ error: 'user_id required' });
    }
    const userResult = await query(
      `SELECT id FROM users WHERE id = $1`,
      [userId]
    );
    if (userResult.rows.length === 0) {
      return res.status(404).json({ error: 'user_not_found' });
    }
    const [membership, tariffHasClub] = await Promise.all([
      query(
        `SELECT status, is_manual, manual_revoked_at FROM telegram_club_members WHERE user_id = $1`,
        [userId]
      ),
      hasFeature(userId, 'club_access'),
    ]);
    const row = membership.rows[0];
    const status = row?.status ?? null;
    const manualActive = row?.is_manual === true && !row?.manual_revoked_at;
    res.json({
      userId,
      status,
      manualActive,
      tariffHasClub,
    });
  } catch (err: any) {
    console.error('[Admin] Club precheck failed:', err.message);
    res.status(500).json({ error: 'Failed to precheck club access' });
  }
});

// POST /api/admin/club/notify — отправить уведомление о доступе в Клуб (ТЗ-241)
router.post('/club/notify', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = String(req.body?.userId || '').trim();
    const channels = Array.isArray(req.body?.channels) ? req.body.channels as string[] : [];
    const validChannels = Array.from(new Set(
      channels.filter((c): c is ClubNotifyChannel =>
        (CLUB_NOTIFY_CHANNELS as string[]).includes(c)
      )
    ));
    if (!userId) {
      return res.status(400).json({ error: 'userId required' });
    }
    if (validChannels.length === 0) {
      return res.status(400).json({ error: 'channels required' });
    }

    const userResult = await query(
      `SELECT id FROM users WHERE id = $1`,
      [userId]
    );
    if (userResult.rows.length === 0) {
      return res.status(404).json({ error: 'user_not_found' });
    }

    const hasAccess = await hasClubAccess(userId);
    if (!hasAccess) {
      return res.status(400).json({ error: 'no_club_access' });
    }

    const result = await notifyClubUser({ userId, channels: validChannels });
    logClubManualNotify(req.user!.userId, userId, validChannels, result).catch(() => {});
    console.log(`[Club] Manual notify admin=${req.user!.userId} target=${userId} channels=${validChannels.join(',')}`);

    res.json({ ok: true, result });
  } catch (err: any) {
    console.error('[Admin] Club notify failed:', err.message);
    res.status(500).json({ error: 'Failed to notify club access' });
  }
});

// POST /api/admin/club/members/:userId/kick — ручной кик (ban+unban).
// Ручная выдача, если была, отзывается тем же действием. Идемпотентен.
router.post('/club/members/:userId/kick', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    if (!isClubConfigured()) {
      return res.status(503).json({ error: 'club_not_configured' });
    }

    const targetUserId = String(req.params.userId);
    const userResult = await query(`SELECT id FROM users WHERE id = $1`, [targetUserId]);
    if (userResult.rows.length === 0) {
      return res.status(404).json({ error: 'user_not_found' });
    }

    const existing = await query(
      `SELECT status, tg_user_id, invite_link FROM telegram_club_members WHERE user_id = $1`,
      [targetUserId]
    );
    if (existing.rows[0]?.status === 'kicked') {
      return res.json({ ok: true, already: true });
    }

    // Правка-1 к v3: отзываем живую приглашательную ссылку — иначе приглашённый
    // вступит по ней повторно после кика (образец — routes/club.ts revoke).
    const existingLink = existing.rows[0]?.invite_link;
    if (existingLink) {
      await revokeClubInviteLink(existingLink); // best-effort внутри
    }

    // tg id — из строки клуба, fallback — из привязки user_channels
    let tgUserId: string | null = existing.rows[0]?.tg_user_id || null;
    if (!tgUserId) {
      const channelResult = await query(
        `SELECT target FROM user_channels WHERE user_id = $1 AND channel = 'telegram' AND is_active = TRUE`,
        [targetUserId]
      );
      tgUserId = channelResult.rows[0]?.target || null;
    }

    if (tgUserId) {
      await kickClubMember(tgUserId); // best-effort внутри
    }

    await query(
      `INSERT INTO telegram_club_members (user_id, tg_user_id, status, kicked_at, kick_reason, is_manual, manual_revoked_at, updated_at)
       VALUES ($1, $2, 'kicked', ${nowSql()}, 'admin', FALSE, ${nowSql()}, ${nowSql()})
       ON CONFLICT (user_id) DO UPDATE SET
         tg_user_id = COALESCE(telegram_club_members.tg_user_id, EXCLUDED.tg_user_id),
         status = 'kicked',
         kicked_at = ${nowSql()},
         kick_reason = 'admin',
         is_manual = FALSE,
         manual_revoked_at = ${nowSql()},
         updated_at = ${nowSql()}`,
      [targetUserId, tgUserId]
    );

    logClubKicked(targetUserId, 'admin').catch(() => {});
    logClubManualRevoke(req.user!.userId, targetUserId).catch(() => {});
    console.log(`[Club] Admin kick admin=${req.user!.userId} target=${targetUserId}`);

    res.json({ ok: true, already: false });
  } catch (err: any) {
    console.error('[Admin] Club kick failed:', err.message);
    res.status(500).json({ error: 'Failed to kick club member' });
  }
});

// POST /api/admin/club/members/:userId/revoke-manual — отзыв ручной выдачи
// без кика. Если юзер member без тарифа — его снимет следующий аудит.
router.post('/club/members/:userId/revoke-manual', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const targetUserId = String(req.params.userId);
    const existing = await query(
      `SELECT status FROM telegram_club_members WHERE user_id = $1`,
      [targetUserId]
    );
    if (existing.rows.length === 0) {
      return res.status(404).json({ error: 'not_found' });
    }

    await query(
      `UPDATE telegram_club_members
       SET is_manual = FALSE, manual_revoked_at = ${nowSql()}, updated_at = ${nowSql()}
       WHERE user_id = $1`,
      [targetUserId]
    );

    logClubManualRevoke(req.user!.userId, targetUserId).catch(() => {});
    console.log(`[Club] Manual revoke admin=${req.user!.userId} target=${targetUserId}`);

    res.json({ ok: true });
  } catch (err: any) {
    console.error('[Admin] Club revoke-manual failed:', err.message);
    res.status(500).json({ error: 'Failed to revoke manual grant' });
  }
});

// ТЗ-219 Задача 7: debug-эндпоинт для стейджа/приёмки — ручной вызов отправки
// пушей бакета для ближайшего закрытого окна ключа. Права админа — свежим
// запросом в БД на каждый вызов (регламент ТЗ-120 v2).
router.post('/bucket-push/test', adminMiddleware, async (req: AuthRequest, res) => {
  try {
    const key = String(req.body?.key || '');
    const KEYS = new Set(['night', 'morning', 'day', 'evening']);
    if (!KEYS.has(key)) {
      return res.status(400).json({ error: 'Invalid bucket key' });
    }
    const adminCheck = await query(`SELECT is_admin FROM users WHERE id = $1`, [req.user!.userId]);
    if (!adminCheck.rows[0]?.is_admin) {
      return res.status(403).json({ error: 'Admin only' });
    }
    const now = new Date();
    const closed = closedBucketsSince(now, new Date(now.getTime() - 24 * 3600 * 1000));
    const target = [...closed].reverse().find((b) => b.key === key);
    if (!target) {
      return res.status(400).json({ error: 'bucket not closed' });
    }
    const { sendBucketPushes } = await import('../services/bucketPush');
    const stats = await sendBucketPushes({ key: target.key, rangeStart: target.start, rangeEnd: target.end });
    res.json({ ok: true, window: { key: target.key, range_start: target.start.toISOString(), range_end: target.end.toISOString() }, stats });
  } catch (err: any) {
    console.error('[Admin] bucket-push/test failed:', err.message);
    res.status(500).json({ error: 'Failed' });
  }
});

export default router;

