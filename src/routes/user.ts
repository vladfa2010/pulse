import { Router } from 'express';
import { authMiddleware, AuthRequest } from '../middleware/auth';
import { query } from '../config/db';
import { validate } from '../middleware/validate';
import { AddTagSchema } from '../schemas/user';
import { getRelatedTags, matchTagsByKeywords } from '../services/smartTagMatcher';
import { createUserTag, getAllTagNames, detectTagTypeViaLLM, TAG_TYPE_LABELS, getUserTagsFull } from '../services/tagManager';
import {
  getPlanById, getUserSubscription, buildSubscriptionStatus,
  scheduleDowngrade, cancelScheduledDowngrade, requireMinPlan,
  getExcessTagsForDowngrade, parseDbJson, setActiveTags, reconcileFrozenTags,
  planLevel, planLevelOf, computeAccessState, applyDowngradeNow,
  unfreezeTagsUpToLimit,
} from '../services/subscription';
import type { TagType, TagEnrichment } from '../services/tagManager';
import axios from 'axios';
import { getVapidPublicKey } from '../services/webPush';
import { logTagAdded, logTagRemoved } from '../services/activityLog';
import { savePaymentMethod } from '../services/subscription';
import { setDigestEnabled } from '../services/digest';
import { setSubscription, getSubscription, setQuietHours, ensureDefaultSubscriptions } from '../services/notifications/subscriptions';
import { nowSql } from '../utils/nowSql';
import { getUserPlanId } from '../utils/users';
import { selectNewsByTags, buildSummaryPrompt, callSummaryLLM } from '../services/userSummary';
import { listAdapters } from '../services/llm/registry';

const router = Router();
const USE_SQLITE = process.env.USE_SQLITE === 'true';

function uuidv4(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.random() * 16 | 0;
    const v = c === 'x' ? r : (r & 0x3 | 0x8);
    return v.toString(16);
  });
}

function insertOrReplace(table: string, columns: string[], values: any[]): string {
  if (USE_SQLITE) {
    const placeholders = values.map((_, i) => `$${i + 1}`).join(', ');
    return `INSERT OR REPLACE INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`;
  }
  const placeholders = values.map((_, i) => `$${i + 1}`).join(', ');
  return `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`;
}

// ============================================================
// Profile
// ============================================================

// GET /api/user/profile — get full profile
router.get('/profile', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;

    const userResult = await query(
      `SELECT id, email, username, is_verified, subscription_active, subscription_plan,
              subscription_expires_at, subscription_auto_renew, scheduled_plan_downgrade,
              news_count, created_at
       FROM users WHERE id = $1`,
      [userId]
    );

    if (userResult.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    const user = userResult.rows[0];
    const subStatus = await buildSubscriptionStatus({
      plan: user.subscription_plan || 'free',
      active: !!user.subscription_active,
      expiresAt: user.subscription_expires_at ? new Date(user.subscription_expires_at) : null,
      autoRenew: !!user.subscription_auto_renew,
      scheduledDowngrade: user.scheduled_plan_downgrade || null,
    });

    // Count active portfolio tags
    const portfolioResult = await query(
      'SELECT COUNT(*) as count FROM portfolios WHERE user_id = $1 AND is_frozen = FALSE',
      [userId]
    );
    const tagCount = parseInt(portfolioResult.rows[0].count);

    res.json({
      id: user.id,
      email: user.email,
      username: user.username,
      isVerified: user.is_verified,
      subscription: subStatus,
      stats: {
        newsCount: user.news_count,
        tagCount,
        memberSince: user.created_at,
      },
    });
  } catch (err) {
    console.error('Profile fetch error:', err);
    res.status(500).json({ error: 'Failed to fetch profile' });
  }
});

// PATCH /api/user/profile — update username
router.patch('/profile', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const { username } = req.body;

    if (!username || username.length < 2 || username.length > 30) {
      return res.status(400).json({ error: 'Username must be 2-30 characters' });
    }

    // ТЗ-157: уникальность имени в профиле (case-insensitive, без себя).
    // Без этой проверки дубль упал бы на уникальном индексе с 500.
    const nameTaken = await query(
      'SELECT id FROM users WHERE LOWER(username) = LOWER($1) AND id <> $2',
      [username, userId]
    );
    if (nameTaken.rows.length > 0) {
      return res.status(409).json({
        error: 'Это имя уже занято — придумайте другое',
        code: 'USERNAME_EXISTS'
      });
    }

    await query(
      'UPDATE users SET username = $1 WHERE id = $2',
      [username, userId]
    );

    res.json({ username });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update profile' });
  }
});

// ============================================================
// Portfolio (Tags)
// ============================================================

// GET /api/user/tags — get all user tags
router.get('/tags', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const tags = await getUserTagsFull(userId);
    // TZ-283 Задача 4: счётчики непрочитанного для пилюлей тег-ленты.
    // Семантика «непрочитанное» — как в ленте: нет в user_news_reads, окно 90 дней.
    const tagIds = tags.map((t: any) => t.tag_id).filter(Boolean);
    const counts = await getTagUnreadCountsCached(userId, tagIds);
    for (const t of tags) {
      t.unread_count = counts[t.tag_id] || 0;
    }
    res.json({ tags });
  } catch (err) {
    console.error('[Tags] Fetch error:', err);
    res.status(500).json({ error: 'Failed to fetch tags' });
  }
});

// TZ-283 Задача 4: per-user кэш счётчиков 60 с (паттерн popularTagsCached) —
// счётчик самообновляется после прочтений без реалтайма (допуск ≤60 с, критерий 5).
const TAG_UNREAD_CACHE_TTL_MS = 60 * 1000;
const TAG_UNREAD_CACHE_MAX_SIZE = 10000;
const tagUnreadCache = new Map<string, { at: number; counts: Record<string, number> }>();

async function computeTagUnreadCounts(userId: string, tagIds: string[]): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  if (tagIds.length === 0) return counts;
  if (USE_SQLITE) {
    for (const tagId of tagIds) {
      const r = await query(
        `SELECT COUNT(*) AS cnt FROM news
         WHERE published_at > datetime('now', '-90 days')
           AND matched_tags LIKE ?
           AND NOT EXISTS (SELECT 1 FROM user_news_reads unr WHERE unr.user_id = ? AND unr.news_id = news.id)`,
        [`%"${tagId}"%`, userId]
      );
      counts[tagId] = Number(r.rows[0]?.cnt || 0);
    }
    return counts;
  }
  const r = await query(
    `SELECT mt AS tag_id, COUNT(DISTINCT n.id) AS cnt
     FROM news n, unnest(n.matched_tags) AS mt
     WHERE n.published_at > NOW() - INTERVAL '90 days'
       AND mt = ANY($1::text[])
       AND NOT EXISTS (SELECT 1 FROM user_news_reads unr WHERE unr.user_id = $2 AND unr.news_id = n.id)
     GROUP BY mt`,
    [tagIds, userId]
  );
  for (const row of r.rows) counts[String(row.tag_id)] = Number(row.cnt);
  return counts;
}

async function getTagUnreadCountsCached(userId: string, tagIds: string[]): Promise<Record<string, number>> {
  const hit = tagUnreadCache.get(userId);
  if (hit && Date.now() - hit.at < TAG_UNREAD_CACHE_TTL_MS) return hit.counts;
  const counts = await computeTagUnreadCounts(userId, tagIds);
  if (tagUnreadCache.size > TAG_UNREAD_CACHE_MAX_SIZE) tagUnreadCache.clear();
  tagUnreadCache.set(userId, { at: Date.now(), counts });
  return counts;
}

// ═══════════════════════════════════════════════════════════════════════════
// TZ-286 Задача 5 — резолв платформенного тега по имени/тикеру (auth)
// Точка входа гость-режима страницы тега: клик из «Где активность» открывает
// тег, даже если юзер на него не подписан. Подписка/отписка — существующие
// POST /tags и DELETE /tags/:tagId (тарифные лимиты сохраняются).
// ═══════════════════════════════════════════════════════════════════════════
router.get('/tags/resolve', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const name = ((req.query.name as string) || '').trim();
    if (!name) {
      return res.status(400).json({ error: 'name is required' });
    }

    // 1) точный матч по имени (регистронезависимо)
    let row: any = null;
    const byName = await query(
      'SELECT tag_id, tag_name, tag_type, enriched_data FROM user_defined_tags WHERE LOWER(tag_name) = LOWER($1) LIMIT 1',
      [name]
    );
    row = byName.rows[0] || null;

    // 2) матч по нормализованному тикеру (срез -RM): 'BABA', 'BABA-RM', 'baba@misx'
    if (!row) {
      const norm = name.split('@')[0].replace(/-RM$/i, '').toUpperCase();
      if (norm) {
        const byTicker = USE_SQLITE
          ? await query(
              `SELECT tag_id, tag_name, tag_type, enriched_data FROM user_defined_tags
               WHERE json_extract(enriched_data, '$.ticker') IS NOT NULL`
            )
          : await query(
              `SELECT tag_id, tag_name, tag_type, enriched_data FROM user_defined_tags
               WHERE UPPER(REGEXP_REPLACE(enriched_data->>'ticker', '-RM$', '')) = $1
               LIMIT 1`,
              [norm]
            );
        if (USE_SQLITE) {
          row = (byTicker.rows || []).find((r: any) => {
            const ed = typeof r.enriched_data === 'string' ? JSON.parse(r.enriched_data || '{}') : r.enriched_data;
            return (ed?.ticker || '').toString().replace(/-RM$/i, '').toUpperCase() === norm;
          }) || null;
        } else {
          row = byTicker.rows[0] || null;
        }
      }
    }

    if (!row) {
      return res.json({ found: false });
    }
    let enriched = row.enriched_data;
    if (typeof enriched === 'string') {
      try { enriched = JSON.parse(enriched); } catch { enriched = {}; }
    }
    const sub = await query(
      'SELECT 1 FROM portfolios WHERE user_id = $1 AND tag_id = $2 LIMIT 1',
      [userId, row.tag_id]
    );
    res.json({
      found: true,
      tag_id: row.tag_id,
      tag_name: row.tag_name,
      tag_type: row.tag_type,
      ticker: enriched?.ticker ?? null,
      subscribed: sub.rows.length > 0,
    });
  } catch (err) {
    console.error('[Tags] Resolve error:', err);
    res.status(500).json({ error: 'Failed to resolve tag' });
  }
});

// ТЗ-260 Задача 1: счётчики непрочитанных по тегам юзера (облако на главной).
// Семантика «непрочитанное» — та же, что в ленте: отсутствие в
// user_news_reads, окно 90 дней (как timeFilterSql). Один запрос на все
// теги (N+1 запрещён); пустой портфель → { counts: {} }.
router.get('/tags/unread-counts', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const timeFilter = USE_SQLITE
      ? "n.published_at > datetime('now', '-90 days')"
      : "n.published_at > NOW() - INTERVAL '90 days'";
    const rows = await query(
      `SELECT p.tag_id, COUNT(DISTINCT ntl.news_id) AS unread_count
       FROM portfolios p
       JOIN news_tag_links ntl ON ntl.tag_id = p.tag_id
       JOIN news n ON n.id = ntl.news_id
       WHERE p.user_id = $1
         AND NOT p.is_frozen
         AND ${timeFilter}
         AND NOT EXISTS (
           SELECT 1 FROM user_news_reads r
           WHERE r.user_id = $1 AND r.news_id = ntl.news_id
         )
       GROUP BY p.tag_id`,
      [userId]
    );
    const counts: Record<string, number> = {};
    for (const r of rows.rows) counts[String(r.tag_id)] = Number(r.unread_count);
    res.json({ counts });
  } catch (err) {
    console.error('[Tags] Unread counts error:', err);
    res.status(500).json({ error: 'unread_counts_unavailable' });
  }
});

// POST /api/user/tags — add a tag (auto-detects type via LLM)
router.post('/tags', authMiddleware, validate(AddTagSchema), async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const { tagId, tagName, tagType } = req.body;

    if (!tagId || !tagName) {
      return res.status(400).json({ error: 'tagId and tagName required' });
    }

    // Check tag limit based on subscription plan
    const planId = (await getUserPlanId(userId)) || 'free';
    const plan = await getPlanById(planId);
    if (!plan) {
      console.error(`[tagLimit] Plan not found: ${planId}`);
      return res.status(500).json({ error: 'Plan not configured' });
    }
    const maxTags = plan.tag_limit;

    // Если есть слоты, разморозить замороженные теги перед добавлением
    if (maxTags >= 0) {
      await unfreezeTagsUpToLimit(userId, planId);
    }

    const countResult = await query(
      'SELECT COUNT(*) as count FROM portfolios WHERE user_id = $1 AND is_frozen = FALSE',
      [userId]
    );
    const tagCount = parseInt(countResult.rows[0].count);

    if (maxTags >= 0 && tagCount >= maxTags) {
      return res.status(403).json({
        error: `Tag limit reached (${maxTags}). Upgrade your plan for more.`,
      });
    }

    // Auto-detect type if 'auto' or not provided
    const result = await createUserTag(userId, tagId, tagName, tagType);
    if (!result.success) {
      return res.status(500).json({ error: 'Failed to create tag' });
    }

    const finalType = result.detectedType || tagType;
    const finalTagId = result.finalTagId || tagId;
    const finalTagName = result.resolvedTagName || tagName;

    if (!result.alreadySubscribed) {
      logTagAdded(userId, finalTagId, finalTagName, finalType).catch(() => {});
    }

    res.status(201).json({
      tag: {
        tag_id: finalTagId,
        tag_name: finalTagName,
        tag_type: finalType,
        tag_type_label: TAG_TYPE_LABELS[finalType as TagType],
        enriched: result.enriched ?? false,
      },
      alreadySubscribed: result.alreadySubscribed ?? false,
      backgroundEnrichmentStarted: result.backgroundEnrichmentStarted ?? false,
    });
  } catch (err) {
    console.error('Add tag error:', err);
    res.status(500).json({ error: 'Failed to add tag' });
  }
});

// DELETE /api/user/tags/:tagId — remove a tag
router.delete('/tags/:tagId', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const { tagId } = req.params;

    const tagInfo = await query(
      'SELECT tag_name FROM portfolios WHERE user_id = $1 AND tag_id = $2',
      [userId, tagId]
    );
    const removedTagName = tagInfo.rows[0]?.tag_name || tagId;

    await query(
      'DELETE FROM portfolios WHERE user_id = $1 AND tag_id = $2',
      [userId, tagId]
    );

    logTagRemoved(userId, tagId, removedTagName).catch(() => {});

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to remove tag' });
  }
});

// ============================================================
// Notification Settings
// ============================================================

// GET /api/user/notifications
router.get('/notifications', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;

    const result = await query(
      `SELECT tg_enabled, email_enabled, push_enabled, report_frequency,
              report_type, alert_negative, alert_positive, alert_threshold,
              report_time, quiet_hours_start, quiet_hours_end, quiet_hours_enabled,
              report_format, report_language,
              fact_check_email_enabled, fact_check_tg_enabled
       FROM notification_settings WHERE user_id = $1`,
      [userId]
    );

    if (result.rows.length === 0) {
      // Create defaults
      await query(
        `INSERT INTO notification_settings (user_id) VALUES ($1)`,
        [userId]
      );
      const defaults = await query(
        `SELECT tg_enabled, email_enabled, push_enabled, report_frequency,
                report_type, alert_negative, alert_positive, alert_threshold,
                report_time, quiet_hours_start, quiet_hours_end, quiet_hours_enabled,
                report_format, report_language,
                fact_check_email_enabled, fact_check_tg_enabled
         FROM notification_settings WHERE user_id = $1`,
        [userId]
      );
      return res.json({ settings: defaults.rows[0] });
    }

    res.json({ settings: result.rows[0] });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch notification settings' });
  }
});

// GET /api/user/channel-status — какие каналы доступны по тарифу + features_registry
router.get('/channel-status', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const { hasFeature } = await import('../services/subscription');

    const [telegramOk, pushOk] = await Promise.all([
      hasFeature(userId, 'telegram'),
      hasFeature(userId, 'push'),
    ]);

    res.json({ telegram: telegramOk, push: pushOk, email: true });
  } catch (err: any) {
    console.error('[ChannelStatus] Error:', err);
    res.status(500).json({ error: 'Failed to fetch channel status' });
  }
});

// PATCH /api/user/notifications (legacy → маппим в матрицу)
router.patch('/notifications', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const updates = req.body;

    const allowedFields = [
      'tg_enabled', 'email_enabled', 'push_enabled', 'report_frequency',
      'report_type', 'alert_negative', 'alert_positive', 'alert_threshold',
      'report_time', 'quiet_hours_start', 'quiet_hours_end', 'quiet_hours_enabled',
      'report_format', 'report_language',
      'fact_check_email_enabled', 'fact_check_tg_enabled',
    ];

    const fields: string[] = [];
    const values: any[] = [];
    let paramIdx = 1;

    for (const [key, value] of Object.entries(updates)) {
      if (allowedFields.includes(key)) {
        fields.push(`${key} = $${paramIdx}`);
        values.push(value);
        paramIdx++;
      }
    }

    if (fields.length === 0) {
      return res.status(400).json({ error: 'No valid fields to update' });
    }

    values.push(userId);
    await query(
      `UPDATE notification_settings SET ${fields.join(', ')}, updated_at = ${nowSql()} WHERE user_id = $${paramIdx}`,
      values
    );

    // Маппим изменения в матрицу, чтобы старые тумблеры продолжали работать
    if (updates.tg_enabled !== undefined) {
      await setSubscription(userId, 'weekly_report', 'telegram', { enabled: updates.tg_enabled });
    }
    if (updates.email_enabled !== undefined) {
      await setSubscription(userId, 'weekly_report', 'email', { enabled: updates.email_enabled });
    }
    if (updates.push_enabled !== undefined) {
      const enabled = updates.push_enabled;
      await setSubscription(userId, 'digest', 'push', { enabled });
      await setSubscription(userId, 'weekly_report', 'push', { enabled });
      await setSubscription(userId, 'news_alert', 'push', { enabled });
      await setSubscription(userId, 'engagement', 'push', { enabled });
    }
    if (updates.fact_check_email_enabled !== undefined) {
      await setSubscription(userId, 'fact_check', 'email', { enabled: updates.fact_check_email_enabled });
    }
    if (updates.fact_check_tg_enabled !== undefined) {
      await setSubscription(userId, 'fact_check', 'telegram', { enabled: updates.fact_check_tg_enabled });
    }
    if (updates.report_frequency !== undefined) {
      // weekly_report пока не использует frequency; сохраняем для совместимости
    }
    if (updates.quiet_hours_enabled !== undefined || updates.quiet_hours_start !== undefined || updates.quiet_hours_end !== undefined) {
      await setQuietHours(userId, {
        enabled: updates.quiet_hours_enabled,
        start: updates.quiet_hours_start,
        end: updates.quiet_hours_end,
      });
    }

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update notification settings' });
  }
});

// ============================================================
// Channels (Telegram / Email)
// ============================================================

// GET /api/user/channels
router.get('/channels', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const result = await query(
      `SELECT id, channel, target, is_active, created_at
       FROM user_channels WHERE user_id = $1`,
      [req.user!.userId]
    );
    res.json({ channels: result.rows });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch channels' });
  }
});

// POST /api/user/channels — add/update channel
router.post('/channels', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const { channel, target } = req.body;

    if (!channel || !target) {
      return res.status(400).json({ error: 'channel and target required' });
    }

    const channelId = uuidv4();

    if (USE_SQLITE) {
      await query(
        `INSERT OR REPLACE INTO user_channels (id, user_id, channel, target, is_active)
         VALUES ($1, $2, $3, $4, 1)`,
        [channelId, userId, channel, target]
      );
    } else {
      await query(
        `INSERT INTO user_channels (id, user_id, channel, target, is_active)
         VALUES ($1, $2, $3, $4, TRUE)
         ON CONFLICT (user_id, channel) DO UPDATE SET target = $4, is_active = TRUE`,
        [channelId, userId, channel, target]
      );
    }

    res.json({ channel: { id: channelId, channel, target, is_active: true } });
  } catch (err) {
    res.status(500).json({ error: 'Failed to save channel' });
  }
});

// GET /api/user/tags/related?tag=nvidia — get related tag suggestions (LLM-based)
router.get('/tags/related', async (req, res) => {
  try {
    const tagId = req.query.tag as string;
    if (!tagId) {
      return res.status(400).json({ error: 'tag parameter required' });
    }

    // Get all tag IDs from DB + find related via LLM
    const allTagIds = await getAllTagNames();
    const related = await getRelatedTags(tagId, allTagIds);

    // Build response with tag info from DB
    const result = await query(
      `SELECT tag_id, tag_name, tag_type FROM user_defined_tags WHERE tag_id = ANY($1)`,
      [related]
    );
    const tagInfoMap = new Map(result.rows.map((r: any) => [r.tag_id, r]));

    const relatedWithInfo = related
      .map(id => {
        const info = tagInfoMap.get(id);
        return {
          tag_id: id,
          tag_name: info?.tag_name || id,
          tag_type: info?.tag_type || 'company',
        };
      });

    res.json({ tag: tagId, related: relatedWithInfo });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/user/tags/:tagName/enrichment — enriched data for a tag (PUBLIC)
router.get('/tags/:tagName/enrichment', async (req, res) => {
  try {
    const tagName = req.params.tagName;

    const result = await query(
      `SELECT tag_name, tag_type, enriched_data, created_at
       FROM user_defined_tags
       WHERE tag_name = $1
       ORDER BY created_at DESC
       LIMIT 1`,
      [tagName]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Tag not found' });
    }

    const row = result.rows[0];
    const enriched = row.enriched_data || {};

    res.json({
      tag_name: row.tag_name,
      tag_type: row.tag_type || enriched.tag_type || 'company',
      ticker: enriched.ticker || null,
      website: enriched.website || null,
      synonyms_en: enriched.synonyms_en || [],
      synonyms_ru: enriched.synonyms_ru || [],
      key_products: enriched.key_products || [],
      related_entities: enriched.related_entities || [],
      description_ru: enriched.description_ru || enriched.description || null,
      created_at: row.created_at,
    });
  } catch (err: any) {
    console.error('[TagEnrichment] Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/user/tags/detect-type?tagName=Apple — автоопределение типа (preview)
router.get('/tags/detect-type', async (req, res) => {
  try {
    const tagName = req.query.tagName as string;
    if (!tagName || tagName.length < 1) {
      return res.status(400).json({ error: 'tagName required' });
    }

    const detectedType = await detectTagTypeViaLLM(tagName);
    res.json({
      tag_name: tagName,
      tag_type: detectedType,
      tag_type_label: TAG_TYPE_LABELS[detectedType],
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/user/telegram-status — статус подключения Telegram
router.get('/telegram-status', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;

    // Гарантируем, что у юзера есть строки матрицы (legacy / новые)
    await ensureDefaultSubscriptions(userId);

    // Get channel info
    const channelResult = await query(
      `SELECT target, is_active FROM user_channels WHERE user_id = $1 AND channel = 'telegram'`,
      [userId]
    );

    // Get digest subscription from matrix
    const digestSub = await getSubscription(userId, 'digest', 'telegram');

    // Get quiet hours
    const settingsResult = await query(
      `SELECT quiet_hours_enabled, quiet_hours_start, quiet_hours_end
       FROM notification_settings WHERE user_id = $1`,
      [userId]
    );

    const channel = channelResult.rows[0];
    const settings = settingsResult.rows[0] || {};

    res.json({
      connected: !!channel && channel.is_active,
      channelExists: !!channel,
      chatId: channel?.target || undefined,
      digestEnabled: digestSub?.enabled || false,
      frequency: digestSub?.frequency || '1h',
      quietHoursEnabled: settings.quiet_hours_enabled || false,
      quietHoursStart: settings.quiet_hours_start || '23:00',
      quietHoursEnd: settings.quiet_hours_end || '07:00',
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch telegram status' });
  }
});

// POST /api/user/telegram-disconnect — отключить Telegram
router.post('/telegram-disconnect', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;

    // Deactivate channel
    await query(
      `UPDATE user_channels SET is_active = FALSE WHERE user_id = $1 AND channel = 'telegram'`,
      [userId]
    );

    // Disable digest in matrix
    await setDigestEnabled(userId, 'telegram', false);

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to disconnect telegram' });
  }
});

// POST /api/user/notification-settings — сохранить настройки уведомлений (legacy, маппится на матрицу)
router.post('/notification-settings', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const { frequency, quietHoursEnabled, quietHoursStart, quietHoursEnd } = req.body;

    const fields: string[] = [];
    const values: any[] = [];
    let paramIdx = 1;

    if (frequency !== undefined) {
      fields.push(`digest_frequency = $${paramIdx++}`);
      values.push(frequency);
      // Дублируем частоту в матрицу для всех каналов дайджеста
      await setSubscription(userId, 'digest', 'telegram', { frequency });
      await setSubscription(userId, 'digest', 'email', { frequency });
      await setSubscription(userId, 'digest', 'push', { frequency });
    }
    if (quietHoursEnabled !== undefined || quietHoursStart !== undefined || quietHoursEnd !== undefined) {
      await setQuietHours(userId, {
        enabled: quietHoursEnabled,
        start: quietHoursStart,
        end: quietHoursEnd,
      });
    }

    if (fields.length === 0) {
      return res.status(400).json({ error: 'No settings provided' });
    }

    fields.push(`updated_at = ${nowSql()}`);
    values.push(userId);

    await query(
      `UPDATE notification_settings SET ${fields.join(', ')} WHERE user_id = $${paramIdx}`,
      values
    );

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to save notification settings' });
  }
});

// GET /api/user/email-settings — получить email для дайджеста
router.get('/email-settings', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const result = await query(
      `SELECT digest_email FROM notification_settings WHERE user_id = $1`,
      [userId]
    );
    const digestSub = await getSubscription(userId, 'digest', 'email');
    res.json({
      email: result.rows[0]?.digest_email || '',
      enabled: digestSub?.enabled || false,
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch email settings' });
  }
});

// POST /api/user/email-settings — сохранить email для дайджеста
router.post('/email-settings', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const { email, enabled } = req.body;

    // Validate email format
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (email && !emailRegex.test(email)) {
      return res.status(400).json({ error: 'Invalid email format' });
    }

    await query(
      `UPDATE notification_settings
       SET digest_email = $1, updated_at = ${nowSql()}
       WHERE user_id = $2`,
      [email || null, userId]
    );

    await setSubscription(userId, 'digest', 'email', { enabled: enabled === true });

    res.json({ success: true, email, enabled: enabled === true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to save email settings' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// Daily AI Summary — новости по тегам пользователя за последние N часов
// ═══════════════════════════════════════════════════════════════════════════

// ТЗ-182 Задача 5: выборка новостей и сборка промпта/LLM-вызов вынесены в
// services/userSummary.ts (библиотека модуля advisor). Поведение не меняется.

interface SummaryCacheEntry {
  text: string;
  time: number;
  generatedAt: string;
  articlesCount: number;
}

// In-memory cache: userId:hours -> summary payload
const summaryCache = new Map<string, SummaryCacheEntry>();
const summaryInflight = new Map<string, Promise<{ summary: string; generatedAt: string | null; articlesCount: number }>>();
const SUMMARY_CACHE_TTL = 30 * 60 * 1000; // 30 minutes

// Cap on cache size: ~2-10 KB per entry, 500 keys ≈ 5 MB worst case.
// Eviction policy: sweep expired entries first, then FIFO by write recency.
const SUMMARY_CACHE_MAX_KEYS = 500;

function summaryKey(userId: string, hours: number): string {
  return `${userId}:${hours}`;
}

/**
 * Write to summary cache with bounded size.
 * Re-inserts the key at the tail (eviction order = write recency),
 * then, if over capacity: sweeps expired entries, then evicts oldest FIFO.
 */
function summaryCacheSet(key: string, entry: SummaryCacheEntry): void {
  summaryCache.delete(key); // moves existing key to tail on re-set

  if (summaryCache.size >= SUMMARY_CACHE_MAX_KEYS) {
    const now = Date.now();
    let swept = 0;
    for (const [k, v] of summaryCache) {
      if (now - v.time >= SUMMARY_CACHE_TTL) {
        summaryCache.delete(k);
        swept++;
      }
    }

    let evicted = 0;
    while (summaryCache.size >= SUMMARY_CACHE_MAX_KEYS) {
      const first = summaryCache.keys().next().value;
      if (first === undefined) break;
      summaryCache.delete(first);
      evicted++;
    }

    if (swept + evicted > 0) {
      console.log(`[Summary] Cache cleanup: swept ${swept} expired, evicted ${evicted} oldest, size=${summaryCache.size}`);
    }
  }

  summaryCache.set(key, entry);
}

// Build prompt for daily summary — см. services/userSummary.ts (ТЗ-182 Задача 5)

// GET /api/user/summary — AI summary of recent news for user's active tags
router.get('/summary', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const hours = parseInt(req.query.hours as string) || 12;
    const skipCache = req.query.refresh === '1';
    const key = summaryKey(userId, hours);

    // 1. Check cache (unless refresh requested)
    if (!skipCache) {
      const cached = summaryCache.get(key);
      if (cached && Date.now() - cached.time < SUMMARY_CACHE_TTL) {
        console.log(`[Summary] Cache hit for user ${userId.slice(0, 8)}, hours=${hours}`);
        return res.json({
          summary: cached.text,
          cached: true,
          generated_at: cached.generatedAt,
          articles_count: cached.articlesCount,
        });
      }
    }

    // 2. In-flight deduplication: attach to running compute instead of spawning another LLM call.
    // ?refresh=1 intentionally joins the current generation rather than creating a duplicate one.
    if (summaryInflight.has(key)) {
      console.log(`[Summary] In-flight attach for user ${userId.slice(0, 8)}, hours=${hours}`);
      const result = await summaryInflight.get(key)!;
      return res.json({
        summary: result.summary,
        cached: result.generatedAt !== null,
        generated_at: result.generatedAt || undefined,
        articles_count: result.articlesCount,
      });
    }

    // 3. Compute summary
    const computePromise = (async (): Promise<{ summary: string; generatedAt: string | null; articlesCount: number }> => {
      // Get user's active (non-frozen) tags
      const tagsResult = await query(
        `SELECT tag_id, tag_name FROM portfolios WHERE user_id = $1 AND is_frozen = FALSE`,
        [userId]
      );
      const userTags = tagsResult.rows;
      if (userTags.length === 0) {
        return {
          summary: 'У вас пока нет активных отслеживаемых активов. Добавьте или разморозьте тег в профиле, чтобы получать персональное саммари.',
          generatedAt: null,
          articlesCount: 0,
        };
      }

      const tagIds = userTags.map((t: any) => t.tag_id);
      const tagNames = userTags.map((t: any) => t.tag_name);

      // Fetch recent news matching user's active tags (ТЗ-182 Задача 5: библиотека)
      const articles = await selectNewsByTags(tagIds, hours);

      // If no LLM provider configured — return fallback (not cached)
      if (!listAdapters().some(a => a.isConfigured())) {
        return {
          summary: `Новостей по вашим активам (${tagNames.join(', ')}) за последние ${hours} часов: ${articles.length}. LLM недоступен для генерации саммари.`,
          generatedAt: null,
          articlesCount: articles.length,
        };
      }

      // Call LLM for summary (ТЗ-182 Задача 5: единый вызов из библиотеки)
      const prompt = buildSummaryPrompt(tagNames, articles, hours);

      console.log(`[Summary] Generating for user ${userId.slice(0, 8)}, hours=${hours}, tags: ${tagNames.join(', ')}, articles: ${articles.length}`);

      const llmResult = await callSummaryLLM(prompt);
      const summaryText = llmResult.text;

      // Save to cache
      const now = new Date().toISOString();
      summaryCacheSet(key, { text: summaryText, time: Date.now(), generatedAt: now, articlesCount: articles.length });

      console.log(`[Summary] Generated ${summaryText.length} chars for user ${userId.slice(0, 8)}`);

      return { summary: summaryText, generatedAt: now, articlesCount: articles.length };
    })();

    summaryInflight.set(key, computePromise);
    try {
      const result = await computePromise;

      // Early exits (no active tags / no LLM key) are not cached and not marked as cached
      const response: any = {
        summary: result.summary,
        cached: result.generatedAt !== null,
        articles_count: result.articlesCount,
      };
      if (result.generatedAt) {
        response.generated_at = result.generatedAt;
      }

      res.json(response);
    } catch (err: any) {
      console.error('[Summary] Error:', err.message);
      res.status(500).json({ error: 'Failed to generate summary' });
    } finally {
      summaryInflight.delete(key);
    }
  } catch (err: any) {
    console.error('[Summary] Error:', err.message);
    res.status(500).json({ error: 'Failed to generate summary' });
  }
});

// ============================================================
// Stats — общее кол-во новостей + персональное
// ============================================================

router.get('/stats', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;

    // 1. Общее количество новостей в базе
    const totalResult = await query(`SELECT COUNT(*)::int as total FROM news`, []);
    const totalNews = totalResult.rows[0]?.total || 0;

    // 2. Количество новостей за 24ч
    const dayResult = await query(
      `SELECT COUNT(*)::int as cnt FROM news WHERE published_at > NOW() - INTERVAL '24 hours'`,
      []
    );
    const last24h = dayResult.rows[0]?.cnt || 0;

    // 3. Теги пользователя (from portfolios) — matched_tags stores tag_id!
    const tagsResult = await query(
      `SELECT tag_id FROM portfolios WHERE user_id = $1 AND is_frozen = FALSE`,
      [userId]
    );
    const userTags = tagsResult.rows.map((r: any) => r.tag_id);

    // 4. Новости, подходящие пользователю (matched_tags && user_tags)
    let personalNews = 0;
    let personalNews24h = 0;

    if (userTags.length > 0) {
      // PostgreSQL: проверяем пересечение массивов
      const personalResult = await query(
        `SELECT COUNT(*)::int as cnt FROM news
         WHERE matched_tags && $1::text[]`,
        [userTags]
      );
      personalNews = personalResult.rows[0]?.cnt || 0;

      const personal24hResult = await query(
        `SELECT COUNT(*)::int as cnt FROM news
         WHERE matched_tags && $1::text[]
           AND published_at > NOW() - INTERVAL '24 hours'`,
        [userTags]
      );
      personalNews24h = personal24hResult.rows[0]?.cnt || 0;
    }

    res.json({
      total_news: totalNews,
      total_news_24h: last24h,
      personal_news: personalNews,
      personal_news_24h: personalNews24h,
      user_tags_count: userTags.length,
      user_tags: userTags,
    });
  } catch (err: any) {
    console.error('[Stats] Error:', err.message);
    res.status(500).json({ error: 'Failed to get stats' });
  }
});

// ============================================================
// Subscription / downgrade / auto-renew / push subscriptions
// ============================================================

// GET /api/user/my-plan — текущий тариф пользователя (даже удалённый)
router.get('/my-plan', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const planId = (await getUserPlanId(userId)) || 'free';
    const planResult = await query(
      `SELECT * FROM subscription_plans WHERE id = $1`,
      [planId]
    );
    const plan = planResult.rows[0];
    if (!plan) {
      return res.status(404).json({ error: 'Plan not found' });
    }
    res.json({
      plan: {
        id: plan.id,
        name: plan.name,
        price: Number(plan.price),
        billingFrequency: plan.billing_frequency,
        yearlyDiscount: plan.yearly_discount,
        tagLimit: plan.tag_limit,
        features: parseDbJson(plan.features) || {},
        isActive: plan.is_active,
        isPopular: plan.is_popular,
        deletedAt: plan.deleted_at,
        planLevel: plan.plan_level,
      },
    });
  } catch (err) {
    console.error('[MyPlan] Error:', err);
    res.status(500).json({ error: 'Failed to fetch plan' });
  }
});

// POST /api/user/update-payment-method — создать 1₽ платёж для привязки карты
router.post('/update-payment-method', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const userEmail = req.user!.email || '';

    const YOOKASSA_SHOP_ID = process.env.YOOKASSA_SHOP_ID || '';
    const YOOKASSA_SECRET_KEY = process.env.YOOKASSA_SECRET_KEY || '';
    const IS_YOOKASSA_CONFIGURED = YOOKASSA_SHOP_ID && YOOKASSA_SECRET_KEY;
    const FRONTEND_URL = process.env.FRONTEND_URL || 'https://pulse-frontend-jt53.onrender.com';

    if (!IS_YOOKASSA_CONFIGURED) {
      return res.status(400).json({ error: 'YuKassa not configured' });
    }

    function uuidv4(): string {
      return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
        const r = Math.random() * 16 | 0;
        const v = c === 'x' ? r : (r & 0x3 | 0x8);
        return v.toString(16);
      });
    }

    const paymentId = uuidv4();
    const amount = 1.0;

    await query(
      `INSERT INTO payments (id, user_id, amount, base_amount, discount, method, status, plan_id, billing_cycle, duration_days, is_upgrade)
       VALUES ($1, $2, $3, $3, 0, 'bank_card', 'pending', NULL, 'monthly', 0, FALSE)`,
      [paymentId, userId, amount]
    );

    const yookassaRes = await axios.post(
      'https://api.yookassa.ru/v3/payments',
      {
        amount: { value: amount.toFixed(2), currency: 'RUB' },
        capture: true,
        confirmation: { type: 'redirect', return_url: `${FRONTEND_URL}/payment/return?payment_id=${paymentId}&update_method=1` },
        description: `PULSE — привязка карты ${userEmail}`.slice(0, 128),
        save_payment_method: 'true',
        merchant_customer_id: userId,
        metadata: {
          payment_id: paymentId,
          user_id: userId,
          update_payment_method: 'true',
        },
        receipt: {
          customer: { email: userEmail },
          items: [{
            description: 'Привязка карты PULSE'.slice(0, 128),
            quantity: '1.00',
            amount: { value: amount.toFixed(2), currency: 'RUB' },
            vat_code: 1,
            payment_subject: 'service',
            payment_mode: 'full_payment',
          }],
        },
      },
      {
        headers: {
          Authorization: 'Basic ' + Buffer.from(`${YOOKASSA_SHOP_ID}:${YOOKASSA_SECRET_KEY}`).toString('base64'),
          'Idempotence-Key': uuidv4(),
          'Content-Type': 'application/json',
        },
        timeout: 15000,
      }
    );

    await query(`UPDATE payments SET provider_ref = $1 WHERE id = $2`, [yookassaRes.data.id, paymentId]);

    res.json({
      payment: { id: paymentId, amount, status: 'pending' },
      confirmation_url: yookassaRes.data.confirmation?.confirmation_url,
    });
  } catch (err: any) {
    console.error('[UpdatePaymentMethod] Error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to create payment method update' });
  }
});

// GET /api/user/tariff-status — полный статус тарифа для профиля
router.get('/tariff-status', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const sub = await getUserSubscription(userId);
    const status = await buildSubscriptionStatus(sub);
    // DEFSUB-1: используем вычисленный effective plan (free после грейса)
    const plan = await getPlanById(status.plan);
    if (!plan) {
      return res.status(500).json({ error: 'Plan not configured', planId: sub.plan });
    }

    const tagsResult = await query(
      `SELECT COUNT(*) FILTER (WHERE is_frozen = FALSE) as active,
              COUNT(*) FILTER (WHERE is_frozen = TRUE) as frozen
       FROM portfolios WHERE user_id = $1`,
      [userId]
    );
    const tagUsage = {
      active: parseInt(tagsResult.rows[0]?.active || '0'),
      frozen: parseInt(tagsResult.rows[0]?.frozen || '0'),
      limit: plan.tag_limit,
    };

    const methods = await query(
      `SELECT id, payment_method_id, card_last4, card_brand, card_expiry, is_default
       FROM user_payment_methods WHERE user_id = $1 AND is_active = TRUE
       ORDER BY is_default DESC, created_at DESC`,
      [userId]
    );

    const renewals = await query(
      `SELECT r.id, r.plan_id, r.billing_cycle, r.status, r.period_start, r.period_end,
              p.amount, p.paid_at
       FROM subscription_renewals r
       LEFT JOIN payments p ON p.id = r.payment_id
       WHERE r.user_id = $1
       ORDER BY r.period_start DESC
       LIMIT 20`,
      [userId]
    );

    res.json({
      subscription: status,
      plan: plan
        ? {
            id: plan.id,
            name: plan.name,
            tagLimit: plan.tag_limit,
            features: plan.features,
          }
        : null,
      tagUsage,
      savedMethods: methods.rows,
      renewals: renewals.rows,
    });
  } catch (err) {
    console.error('[TariffStatus] Error:', err);
    res.status(500).json({ error: 'Failed to fetch tariff status' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// Freeze tag banner state — current plan limit + active tags with counts
// ═══════════════════════════════════════════════════════════════════════════

// GET /api/user/tag-status — snapshot for the FreezeTagsBanner
router.get('/tag-status', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const sub = await getUserSubscription(userId);
    const status = await buildSubscriptionStatus(sub);
    // DEFSUB-1: лимит берём по вычисленному effective plan
    const plan = await getPlanById(status.plan);
    if (!plan) {
      return res.status(500).json({ error: 'Plan not configured', planId: sub.plan });
    }

    const limit = plan.tag_limit;
    const since = new Date();
    since.setMonth(since.getMonth() - 1);

    const tagsResult = await query(
      `SELECT
         p.id,
         p.tag_id,
         p.tag_name,
         p.tag_type,
         p.is_frozen,
         (
           SELECT COUNT(DISTINCT ntl.news_id)
           FROM news_tag_links ntl
           JOIN news n ON n.id = ntl.news_id
           WHERE ntl.tag_id = p.tag_id
             AND n.published_at > $2
         ) AS news_count_30d
       FROM portfolios p
       WHERE p.user_id = $1
       ORDER BY news_count_30d DESC, p.created_at DESC`,
      [userId, since.toISOString()]
    );

    const countsResult = await query(
      `SELECT
         SUM(CASE WHEN is_frozen THEN 1 ELSE 0 END) AS frozen,
         SUM(CASE WHEN is_frozen THEN 0 ELSE 1 END) AS active
       FROM portfolios WHERE user_id = $1`,
      [userId]
    );
    const activeTags = Number(countsResult.rows[0]?.active || 0);
    const frozenTags = Number(countsResult.rows[0]?.frozen || 0);

    // ═══════════════════════════════════════════════════════════════════════
    // EMERGENCY UNFREEZE v2 (TZ_EMERGENCY_UNFREEZE_V2)
    // Размораживаем только столько frozen-тегов, чтобы заполнить слоты до лимита.
    // active=3, limit=3, frozen=5 → размораживаем 0, баннер остаётся скрыт.
    // active=2, limit=3, frozen=5 → размораживаем 1, баннер скрыт.
    // ═══════════════════════════════════════════════════════════════════════
    if (limit >= 0 && frozenTags > 0 && activeTags < limit) {
      const toUnfreeze = limit - activeTags;
      await query(
        `UPDATE portfolios SET is_frozen = FALSE
         WHERE id IN (
           SELECT id FROM portfolios
           WHERE user_id = $1 AND is_frozen = TRUE
           ORDER BY created_at ASC
           LIMIT $2
         )`,
        [userId, toUnfreeze]
      );
      await reconcileFrozenTags(userId);
      console.log(`[EmergencyUnfreeze] user=${userId} plan=${plan.id} limit=${limit} active=${activeTags} frozen=${frozenTags} — unfrozen ${toUnfreeze} up to limit`);

      // Перезагружаем теги и счётчики после разморозки
      const recheckCounts = await query(
        `SELECT
           SUM(CASE WHEN is_frozen THEN 1 ELSE 0 END) AS frozen,
           SUM(CASE WHEN is_frozen THEN 0 ELSE 1 END) AS active
         FROM portfolios WHERE user_id = $1`,
        [userId]
      );
      const recheckTags = await query(
        `SELECT
           p.id,
           p.tag_id,
           p.tag_name,
           p.tag_type,
           p.is_frozen,
           (
             SELECT COUNT(DISTINCT ntl.news_id)
             FROM news_tag_links ntl
             JOIN news n ON n.id = ntl.news_id
             WHERE ntl.tag_id = p.tag_id
               AND n.published_at > $2
           ) AS news_count_30d
         FROM portfolios p
         WHERE p.user_id = $1
         ORDER BY news_count_30d DESC, p.created_at DESC`,
        [userId, since.toISOString()]
      );

      const newActive = Number(recheckCounts.rows[0]?.active || 0);
      const newFrozen = Number(recheckCounts.rows[0]?.frozen || 0);
      const newToRemove = limit < 0 ? 0 : Math.max(0, newActive - limit);

      res.json({
        current_plan: plan.id,
        plan_name: plan.name,
        tag_limit: limit,
        total_tags: newActive + newFrozen,
        active_tags: newActive,
        frozen_tags: newFrozen,
        to_remove: newToRemove,
        tags: recheckTags.rows.map((r) => ({
          id: r.id,
          tag_id: r.tag_id,
          name: r.tag_name,
          tag_type: r.tag_type,
          is_frozen: USE_SQLITE ? Boolean(r.is_frozen) : r.is_frozen,
          news_count_30d: parseInt(r.news_count_30d || 0, 10),
        })),
      });
      return;
    }

    const toRemove = limit < 0 ? 0 : Math.max(0, activeTags - limit);

    res.json({
      current_plan: plan.id,
      plan_name: plan.name,
      tag_limit: limit,
      total_tags: activeTags + frozenTags,
      active_tags: activeTags,
      frozen_tags: frozenTags,
      to_remove: toRemove,
      tags: tagsResult.rows.map((r) => ({
        id: r.id,
        tag_id: r.tag_id,
        name: r.tag_name,
        tag_type: r.tag_type,
        is_frozen: USE_SQLITE ? Boolean(r.is_frozen) : r.is_frozen,
        news_count_30d: parseInt(r.news_count_30d || 0, 10),
      })),
    });
  } catch (err) {
    console.error('[TagStatus] Error:', err);
    res.status(500).json({ error: 'Failed to fetch tag status' });
  }
});

// POST /api/user/select-active-tags — pick exactly tag_limit tags, freeze the rest
router.post('/select-active-tags', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const { activeTagIds } = req.body;
    if (!Array.isArray(activeTagIds) || activeTagIds.some((id) => typeof id !== 'string')) {
      return res.status(400).json({ error: 'activeTagIds must be an array of strings' });
    }

    const sub = await getUserSubscription(userId);
    const plan = await getPlanById(sub.plan);
    if (!plan) {
      return res.status(500).json({ error: 'Plan not configured' });
    }

    const limit = plan.tag_limit;
    if (limit >= 0 && activeTagIds.length > limit) {
      return res.status(400).json({ error: `Cannot select more than ${limit} tags` });
    }

    if (activeTagIds.length > 0) {
      const placeholders = activeTagIds.map((_, i) => `$${i + 2}`).join(',');
      const idsResult = await query(
        `SELECT id FROM portfolios WHERE user_id = $1 AND id IN (${placeholders})`,
        [userId, ...activeTagIds]
      );
      if (idsResult.rows.length !== activeTagIds.length) {
        return res.status(400).json({ error: 'Some tag IDs do not belong to user' });
      }
    }

    const result = await setActiveTags(userId, activeTagIds);
    res.json({ success: true, ...result });
  } catch (err) {
    console.error('[SelectActiveTags] Error:', err);
    res.status(500).json({ error: 'Failed to select active tags' });
  }
});

// GET /api/user/downgrade-preview — какие теги заморозятся при даунгрейде
router.get('/downgrade-preview', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const { targetPlan } = req.query;
    if (!targetPlan || typeof targetPlan !== 'string') {
      return res.status(400).json({ error: 'targetPlan required' });
    }
    const tags = await getExcessTagsForDowngrade(userId, targetPlan);
    res.json({ targetPlan, tags });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch downgrade preview' });
  }
});

// GET /api/user/auto-renew — текущий статус автопродления
router.get('/auto-renew', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const result = await query(
      `SELECT subscription_auto_renew FROM users WHERE id = $1`,
      [userId]
    );
    const methods = await query(
      `SELECT payment_method_id, card_last4, card_brand, card_expiry, is_default
       FROM user_payment_methods WHERE user_id = $1 AND is_active = TRUE`,
      [userId]
    );
    res.json({
      enabled: result.rows[0]?.subscription_auto_renew ?? true,
      savedMethods: methods.rows,
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch auto-renew status' });
  }
});

// DELETE /api/user/payment-methods/:id — удалить сохранённую карту
router.delete('/payment-methods/:id', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const { id } = req.params;
    await query(
      `UPDATE user_payment_methods SET is_active = FALSE WHERE id = $1 AND user_id = $2`,
      [id, userId]
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to remove payment method' });
  }
});

// POST /api/user/auto-renew — включить/выключить автопродление
router.post('/auto-renew', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const { enabled } = req.body;
    await query(
      `UPDATE users SET subscription_auto_renew = $1 WHERE id = $2`,
      [enabled === true, userId]
    );
    res.json({ success: true, enabled: enabled === true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update auto-renew' });
  }
});

// POST /api/user/downgrade — запланировать или немедленно применить понижение тарифа
router.post('/downgrade', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const { targetPlan } = req.body;
    if (!targetPlan || typeof targetPlan !== 'string' || targetPlan.trim() === '') {
      return res.status(400).json({ error: 'targetPlan required' });
    }

    // TZ_DOWNGRADE_VALIDATE: validate target plan
    const trimmedPlan = targetPlan.trim();
    const target = await getPlanById(trimmedPlan);
    if (!target) {
      return res.status(400).json({ error: 'Target plan does not exist' });
    }
    if (!target.is_active || target.deleted_at) {
      return res.status(400).json({ error: 'Target plan is not active' });
    }
    const sub = await getUserSubscription(userId);
    const currentLevel = await planLevel(sub.plan);
    const targetLevel = planLevelOf(target);
    if (targetLevel >= currentLevel) {
      return res.status(400).json({
        error: 'Downgrade target must be cheaper than current plan',
        current: sub.plan,
        target: trimmedPlan,
      });
    }

    const access = computeAccessState(sub.expiresAt);

    // DEFSUB-14: если подписка неактивна или в грейс-периоде — применяем сразу,
    // иначе планируем на момент окончания оплаченного периода.
    if (!access.active || access.inGrace) {
      await applyDowngradeNow(userId, trimmedPlan);
      const freshSub = await getUserSubscription(userId);
      res.json({
        success: true,
        mode: 'immediate',
        subscription: await buildSubscriptionStatus(freshSub),
      });
    } else {
      await scheduleDowngrade(userId, trimmedPlan);
      res.json({ success: true, mode: 'scheduled', scheduledPlan: trimmedPlan });
    }
  } catch (err) {
    console.error('[Downgrade] Error:', err);
    res.status(500).json({ error: 'Failed to process downgrade' });
  }
});

// POST /api/user/downgrade/cancel — отменить запланированное понижение
router.post('/downgrade/cancel', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    await cancelScheduledDowngrade(userId);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to cancel downgrade' });
  }
});

// GET /api/user/frozen-tags — список замороженных тегов
router.get('/frozen-tags', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const result = await query(
      `SELECT tag_id, tag_name, tag_type, frozen_at FROM frozen_tags
       WHERE user_id = $1 AND unfrozen_at IS NULL
       ORDER BY frozen_at DESC`,
      [userId]
    );
    res.json({ tags: result.rows });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch frozen tags' });
  }
});

// GET /api/user/vapid-public-key — VAPID public key for web push
router.get('/vapid-public-key', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const key = getVapidPublicKey();
    if (!key) {
      return res.status(503).json({ error: 'VAPID not configured' });
    }
    res.json({ publicKey: key });
  } catch (err) {
    res.status(500).json({ error: 'Failed to get VAPID key' });
  }
});

// POST /api/user/push-subscribe — web push (VAPID)
router.post('/push-subscribe', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const { endpoint, p256dh, auth } = req.body;
    if (!endpoint || !p256dh || !auth) {
      return res.status(400).json({ error: 'endpoint, p256dh, auth required' });
    }
    await query(
      `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, endpoint) DO UPDATE SET
         p256dh = EXCLUDED.p256dh,
         auth = EXCLUDED.auth,
         is_active = TRUE`,
      [userId, endpoint, p256dh, auth]
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to save push subscription' });
  }
});

// POST /api/user/push-unsubscribe
router.post('/push-unsubscribe', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const { endpoint } = req.body;
    if (!endpoint) {
      return res.status(400).json({ error: 'endpoint required' });
    }
    await query(
      `UPDATE push_subscriptions SET is_active = FALSE WHERE user_id = $1 AND endpoint = $2`,
      [userId, endpoint]
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to unsubscribe' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// PUT /api/user/ai-consent — согласие на передачу файлов оператору ИИ (§5)
// { granted: boolean } → users.ai_file_consent_at (NULL — не давал/отозвал).
// Флаг возвращается в GET /api/auth/me как ai_file_consent: boolean.
// ═══════════════════════════════════════════════════════════════════════════
router.put('/ai-consent', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const { granted } = req.body || {};
    if (typeof granted !== 'boolean') {
      return res.status(400).json({ error: 'granted (boolean) required' });
    }
    await query(
      `UPDATE users SET ai_file_consent_at = ${granted ? nowSql() : 'NULL'} WHERE id = $1`,
      [userId]
    );
    // Отдельный SELECT: SQLite write-helper не возвращает строки RETURNING
    const result = await query(`SELECT ai_file_consent_at FROM users WHERE id = $1`, [userId]);
    const consentAt = result.rows[0]?.ai_file_consent_at || null;
    res.json({ ai_file_consent: !!consentAt, ai_file_consent_at: consentAt });
  } catch (err: any) {
    console.error('[User] ai-consent error:', err.message);
    res.status(500).json({ error: 'Failed to save consent' });
  }
});

export default router;
