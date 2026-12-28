/**
 * =============================================================================
 * ТЗ-294 — Admin API: каналы «Мнения» (брокеры + инфлюенсеры, эпик ТЗ-182
 * этап 2) — зеркало adminTgChannels.ts (ТЗ-184) на отдельной БД
 * =============================================================================
 *
 * Все эндпоинты за adminMiddleware (src/middleware/admin.ts:20): per-request
 * проверка is_admin свежим запросом в БД + учёт is_blocked (ТЗ-120 v2).
 * Валидация входа — validate() + Zod (src/schemas/opinionChannels.ts).
 *
 *   GET    /api/admin/opinion-channels              — список + счётчики + health
 *   POST   /api/admin/opinion-channels              — добавить (проверка фида → 202)
 *   PATCH  /api/admin/opinion-channels/:id          — is_active/title/author_type
 *   DELETE /api/admin/opinion-channels/:id          — НЕ удаляет посты: is_active=false
 *   GET    /api/admin/opinion-channels/:id/posts    — архив (выжимка ≤ 200 символов)
 *
 * Данные мнений — только через oquery (БД pulse_opinions). activityLog /
 * adminMiddleware — инфраструктура основного контура (query). Мутации — в
 * activityLog (user_events, типы opinion_channel_*).
 */

import { Router } from 'express';
import crypto from 'crypto';
import { oquery } from '../config/db';
import { adminMiddleware } from '../middleware/admin';
import { AuthRequest } from '../middleware/auth';
import { validate } from '../middleware/validate';
import {
  CreateOpinionChannelSchema,
  UpdateOpinionChannelSchema,
  OpinionPostsQuerySchema,
} from '../schemas/opinionChannels';
import { probeFeed, syncChannelInBg, getErrorStreak } from '../services/opinionRssFetcher';
import { logUserEvent } from '../services/activityLog';

const router = Router();
const USE_SQLITE = process.env.USE_SQLITE === 'true';

const SILENT_AFTER_MS = 24 * 3600 * 1000; // «молчит > 24 ч» по last_post_at

function toMs(value: any): number | null {
  if (!value) return null;
  const t = new Date(value).getTime();
  return Number.isFinite(t) ? t : null;
}

/** Флаг health канала: error (стрик ошибок) / silent (нет постов > 24 ч) / ok. */
function healthFlag(row: any, errorStreak: number): 'ok' | 'error' | 'silent' {
  if (errorStreak >= 3) return 'error';
  const lastPostMs = toMs(row.last_post_at);
  if (lastPostMs !== null && Date.now() - lastPostMs > SILENT_AFTER_MS) return 'silent';
  return 'ok';
}

// ─── Список каналов ─────────────────────────────────────────────────────────

router.get('/opinion-channels', adminMiddleware, async (_req, res) => {
  try {
    const result = await oquery(
      `SELECT c.id, c.rss_url, c.title, c.username, c.author_type, c.source_type,
              c.is_active, c.last_fetch_at, c.last_post_at, c.last_error, c.error_streak, c.created_at,
              (SELECT COUNT(*) FROM opinion_posts p WHERE p.channel_id = c.id) AS post_count
       FROM opinion_channels c
       ORDER BY c.created_at DESC`
    );
    const channels = result.rows.map((r: any) => {
      const streak = Number(r.error_streak) || getErrorStreak(String(r.id));
      const isActive = USE_SQLITE ? r.is_active === 1 : r.is_active === true;
      return {
        id: String(r.id),
        rss_url: r.rss_url,
        title: r.title,
        username: r.username || null,
        author_type: r.author_type,
        source_type: r.source_type,
        is_active: isActive,
        post_count: Number(r.post_count) || 0,
        last_fetch_at: r.last_fetch_at ? new Date(r.last_fetch_at).toISOString() : null,
        last_post_at: r.last_post_at ? new Date(r.last_post_at).toISOString() : null,
        last_error: r.last_error || null,
        error_streak: streak,
        health: healthFlag(r, streak),
      };
    });
    res.json({ channels });
  } catch (err: any) {
    console.error('[AdminOpinionChannels] list failed:', err.message);
    res.status(500).json({ error: 'Failed to list opinion channels' });
  }
});

// ─── Добавление канала ──────────────────────────────────────────────────────

router.post('/opinion-channels', adminMiddleware, validate(CreateOpinionChannelSchema), async (req: AuthRequest, res) => {
  const { rss_url, title, author_type, username } = req.body;
  const adminId = req.user!.userId;

  try {
    const dup = await oquery(`SELECT id FROM opinion_channels WHERE rss_url = $1`, [rss_url]);
    if (dup.rows.length > 0) {
      return res.status(409).json({ error: 'Channel with this rss_url already exists', id: String(dup.rows[0].id) });
    }

    // Один раз фетчим фид + isValidFeedXml: не RSS/недоступен → 422, запись не создаётся
    const probe = await probeFeed(rss_url);
    if (!probe.ok) {
      return res.status(422).json({ error: `Feed is not a valid RSS/Atom: ${probe.error}` });
    }

    const id = crypto.randomUUID();
    const insert = await oquery(
      `INSERT INTO opinion_channels (id, rss_url, title, username, author_type, added_by)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (rss_url) DO NOTHING`,
      [id, rss_url, title, username || null, author_type, adminId]
    );
    if ((insert.rowCount ?? 0) === 0) {
      return res.status(409).json({ error: 'Channel with this rss_url already exists' });
    }

    logUserEvent(adminId, 'opinion_channel_added', {
      channel_id: id, title, rss_url, author_type,
    }).catch(() => undefined);

    // Первый синк — в bg-пуле (ТЗ-289), результат виден через last_fetch_at/last_error
    syncChannelInBg(id);

    return res.status(202).json({ id, status: 'accepted', message: 'Channel created, initial sync started in background' });
  } catch (err: any) {
    console.error('[AdminOpinionChannels] create failed:', err.message);
    res.status(500).json({ error: 'Failed to create opinion channel' });
  }
});

// ─── Обновление канала ──────────────────────────────────────────────────────

router.patch('/opinion-channels/:id', adminMiddleware, validate(UpdateOpinionChannelSchema), async (req: AuthRequest, res) => {
  const { id } = req.params;
  const adminId = req.user!.userId;
  const { is_active, title, author_type } = req.body;

  try {
    const existing = await oquery(`SELECT id FROM opinion_channels WHERE id = $1`, [id]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ error: 'Channel not found' });
    }

    const sets: string[] = [];
    const params: any[] = [];
    const changes: Record<string, any> = {};
    if (is_active !== undefined) {
      params.push(is_active);
      sets.push(`is_active = $${params.length}`);
      changes.is_active = is_active;
    }
    if (title !== undefined) {
      params.push(title);
      sets.push(`title = $${params.length}`);
      changes.title = title;
    }
    if (author_type !== undefined) {
      params.push(author_type);
      sets.push(`author_type = $${params.length}`);
      changes.author_type = author_type;
    }
    params.push(id);

    await oquery(`UPDATE opinion_channels SET ${sets.join(', ')} WHERE id = $${params.length}`, params);

    logUserEvent(adminId, 'opinion_channel_updated', { channel_id: id, ...changes }).catch(() => undefined);

    const fresh = await oquery(
      `SELECT id, rss_url, title, username, author_type, is_active, last_fetch_at, last_post_at, last_error, error_streak
       FROM opinion_channels WHERE id = $1`,
      [id]
    );
    const r = fresh.rows[0];
    res.json({
      id: String(r.id),
      rss_url: r.rss_url,
      title: r.title,
      username: r.username || null,
      author_type: r.author_type,
      is_active: USE_SQLITE ? r.is_active === 1 : r.is_active === true,
      last_fetch_at: r.last_fetch_at ? new Date(r.last_fetch_at).toISOString() : null,
      last_post_at: r.last_post_at ? new Date(r.last_post_at).toISOString() : null,
      last_error: r.last_error || null,
      error_streak: Number(r.error_streak) || 0,
    });
  } catch (err: any) {
    console.error('[AdminOpinionChannels] patch failed:', err.message);
    res.status(500).json({ error: 'Failed to update opinion channel' });
  }
});

// ─── «Удаление» = архивация (посты неприкосновенны) ─────────────────────────

router.delete('/opinion-channels/:id', adminMiddleware, async (req: AuthRequest, res) => {
  const { id } = req.params;
  const adminId = req.user!.userId;

  try {
    const existing = await oquery(`SELECT id, is_active FROM opinion_channels WHERE id = $1`, [id]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ error: 'Channel not found' });
    }

    await oquery(`UPDATE opinion_channels SET is_active = $1 WHERE id = $2`, [false, id]);

    logUserEvent(adminId, 'opinion_channel_archived', { channel_id: id }).catch(() => undefined);

    res.json({ archived: true, id, message: 'Channel deactivated (is_active=false). Posts preserved.' });
  } catch (err: any) {
    console.error('[AdminOpinionChannels] delete failed:', err.message);
    res.status(500).json({ error: 'Failed to archive opinion channel' });
  }
});

// ─── Просмотр архива постов (выжимка ≤ 200 символов, ТЗ-182 §8) ─────────────

router.get('/opinion-channels/:id/posts', adminMiddleware, validate(OpinionPostsQuerySchema), async (req, res) => {
  const { id } = req.params;
  const { limit, offset } = req.query as unknown as { limit: number; offset: number };

  try {
    const existing = await oquery(`SELECT id FROM opinion_channels WHERE id = $1`, [id]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ error: 'Channel not found' });
    }

    // Полный текст архива — только здесь; наружу уходит выжимка ≤ 200 символов
    const textPreview = USE_SQLITE ? 'SUBSTR(p.text, 1, 200)' : 'LEFT(p.text, 200)';
    const result = await oquery(
      `SELECT p.id, p.posted_at, p.permalink, p.edit_detected_at, ${textPreview} AS text_preview
       FROM opinion_posts p
       WHERE p.channel_id = $1
       ORDER BY p.posted_at DESC
       LIMIT $2 OFFSET $3`,
      [id, limit, offset]
    );
    const posts = result.rows.map((r: any) => ({
      id: String(r.id),
      posted_at: r.posted_at ? new Date(r.posted_at).toISOString() : null,
      text_preview: r.text_preview || '',
      permalink: r.permalink || null,
      edited: r.edit_detected_at != null,
    }));
    res.json({ posts, limit, offset });
  } catch (err: any) {
    console.error('[AdminOpinionChannels] posts failed:', err.message);
    res.status(500).json({ error: 'Failed to list opinion posts' });
  }
});

export default router;
