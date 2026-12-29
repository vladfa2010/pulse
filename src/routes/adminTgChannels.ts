/**
 * =============================================================================
 * ТЗ-184 — Admin API: TG-каналы (инжест через RSS, эпик ТЗ-182 этап 1)
 * =============================================================================
 *
 * Все эндпоинты за adminMiddleware (src/middleware/admin.ts:20): per-request
 * проверка is_admin свежим запросом в БД + учёт is_blocked (ТЗ-120 v2).
 * Валидация входа — validate() + Zod (src/schemas/tgChannels.ts).
 *
 *   GET    /api/admin/tg-channels              — список + счётчики + health
 *   POST   /api/admin/tg-channels              — добавить (проверка фида → 202)
 *   PATCH  /api/admin/tg-channels/:id          — is_active/title/author_type
 *   DELETE /api/admin/tg-channels/:id          — НЕ удаляет посты: is_active=false
 *   GET    /api/admin/tg-channels/:id/posts    — архив (выжимка ≤ 200 символов)
 *   POST   /api/admin/tg-analysis/backfill     — ТЗ-185: ручной LLM-backfill по каналу → 202 (409 при активном)
 *   GET    /api/admin/tg-analysis/stats?days= — ТЗ-185: сводка по типам / сентимент по каналам / топ тем
 *
 * Мутации — в activityLog (user_events, типы tg_channel_*).
 */

import { Router } from 'express';
import crypto from 'crypto';
import { query } from '../config/db';
import { adminMiddleware } from '../middleware/admin';
import { AuthRequest } from '../middleware/auth';
import { validate } from '../middleware/validate';
import {
  CreateTgChannelSchema,
  UpdateTgChannelSchema,
  TgPostsQuerySchema,
  TgAnalysisBackfillSchema,
  TgAnalysisStatsQuerySchema,
} from '../schemas/tgChannels';
import { probeFeed, syncChannelInBg } from '../services/tgRssFetcher';
import {
  backfillAnalysis,
  countPending,
  getAnalysisStats,
  tryAcquireBackfill,
  releaseBackfill,
  BATCH_SIZE,
} from '../services/tgPostProcessor'; // ТЗ-185: LLM-классификация постов
import { logUserEvent } from '../services/activityLog';
import { runInBg } from '../config/db-pool-context'; // ТЗ-289: фон из web-роута — в bg-пул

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

router.get('/tg-channels', adminMiddleware, async (_req, res) => {
  try {
    const result = await query(
      `SELECT c.id, c.rss_url, c.title, c.username, c.author_type, c.source_type,
              c.is_active, c.last_fetch_at, c.last_post_at, c.last_error, c.error_streak, c.created_at,
              (SELECT COUNT(*) FROM tg_posts p WHERE p.channel_id = c.id) AS post_count
       FROM tg_channels c
       ORDER BY c.created_at DESC`
    );
    const channels = result.rows.map((r: any) => {
      const streak = Number(r.error_streak) || 0; // персистентный стрик — из колонки (бэкпорт ТЗ-294 v1.2)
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
    console.error('[AdminTgChannels] list failed:', err.message);
    res.status(500).json({ error: 'Failed to list tg channels' });
  }
});

// ─── Добавление канала ──────────────────────────────────────────────────────

router.post('/tg-channels', adminMiddleware, validate(CreateTgChannelSchema), async (req: AuthRequest, res) => {
  const { rss_url, title, author_type, username } = req.body;
  const adminId = req.user!.userId;

  try {
    const dup = await query(`SELECT id FROM tg_channels WHERE rss_url = $1`, [rss_url]);
    if (dup.rows.length > 0) {
      return res.status(409).json({ error: 'Channel with this rss_url already exists', id: String(dup.rows[0].id) });
    }

    // Один раз фетчим фид + isValidFeedXml: не RSS/недоступен → 422, запись не создаётся
    const probe = await probeFeed(rss_url);
    if (!probe.ok) {
      return res.status(422).json({ error: `Feed is not a valid RSS/Atom: ${probe.error}` });
    }

    const id = crypto.randomUUID();
    const insert = await query(
      `INSERT INTO tg_channels (id, rss_url, title, username, author_type, added_by)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (rss_url) DO NOTHING`,
      [id, rss_url, title, username || null, author_type, adminId]
    );
    if ((insert.rowCount ?? 0) === 0) {
      return res.status(409).json({ error: 'Channel with this rss_url already exists' });
    }

    logUserEvent(adminId, 'tg_channel_added', {
      channel_id: id, title, rss_url, author_type,
    }).catch(() => undefined);

    // Первый синк — в bg-пуле (ТЗ-289), результат виден через last_fetch_at/last_error
    syncChannelInBg(id);

    return res.status(202).json({ id, status: 'accepted', message: 'Channel created, initial sync started in background' });
  } catch (err: any) {
    console.error('[AdminTgChannels] create failed:', err.message);
    res.status(500).json({ error: 'Failed to create tg channel' });
  }
});

// ─── Обновление канала ──────────────────────────────────────────────────────

router.patch('/tg-channels/:id', adminMiddleware, validate(UpdateTgChannelSchema), async (req: AuthRequest, res) => {
  const { id } = req.params;
  const adminId = req.user!.userId;
  const { is_active, title, author_type } = req.body;

  try {
    const existing = await query(`SELECT id FROM tg_channels WHERE id = $1`, [id]);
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

    await query(`UPDATE tg_channels SET ${sets.join(', ')} WHERE id = $${params.length}`, params);

    logUserEvent(adminId, 'tg_channel_updated', { channel_id: id, ...changes }).catch(() => undefined);

    const fresh = await query(
      `SELECT id, rss_url, title, username, author_type, is_active, last_fetch_at, last_post_at, last_error
       FROM tg_channels WHERE id = $1`,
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
    });
  } catch (err: any) {
    console.error('[AdminTgChannels] patch failed:', err.message);
    res.status(500).json({ error: 'Failed to update tg channel' });
  }
});

// ─── «Удаление» = архивация (посты неприкосновенны) ─────────────────────────

router.delete('/tg-channels/:id', adminMiddleware, async (req: AuthRequest, res) => {
  const { id } = req.params;
  const adminId = req.user!.userId;

  try {
    const existing = await query(`SELECT id, is_active FROM tg_channels WHERE id = $1`, [id]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ error: 'Channel not found' });
    }

    await query(`UPDATE tg_channels SET is_active = $1 WHERE id = $2`, [false, id]);

    logUserEvent(adminId, 'tg_channel_archived', { channel_id: id }).catch(() => undefined);

    res.json({ archived: true, id, message: 'Channel deactivated (is_active=false). Posts preserved.' });
  } catch (err: any) {
    console.error('[AdminTgChannels] delete failed:', err.message);
    res.status(500).json({ error: 'Failed to archive tg channel' });
  }
});

// ─── Просмотр архива постов (выжимка ≤ 200 символов, ТЗ-182 §8) ─────────────

router.get('/tg-channels/:id/posts', adminMiddleware, validate(TgPostsQuerySchema), async (req, res) => {
  const { id } = req.params;
  const { limit, offset } = req.query as unknown as { limit: number; offset: number };

  try {
    const existing = await query(`SELECT id FROM tg_channels WHERE id = $1`, [id]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ error: 'Channel not found' });
    }

    // Полный текст архива — только здесь; наружу уходит выжимка ≤ 200 символов
    const textPreview = USE_SQLITE ? 'SUBSTR(p.text, 1, 200)' : 'LEFT(p.text, 200)';
    const result = await query(
      `SELECT p.id, p.posted_at, p.permalink, p.edit_detected_at, ${textPreview} AS text_preview
       FROM tg_posts p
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
    console.error('[AdminTgChannels] posts failed:', err.message);
    res.status(500).json({ error: 'Failed to list tg posts' });
  }
});

// ─── ТЗ-185: ручной backfill LLM-анализа по каналу ──────────────────────────
//
// POST /api/admin/tg-analysis/backfill {channel_id} → 202 сразу (runInBg —
// LLM-цикл не жжёт web-пул, ТЗ-289), оценка объёма posts_pending и
// posts_pending/20 LLM-вызовов. Повторный запуск при активном → 409
// (in-memory флаг сервиса + строка cron_log 'tg_analysis_backfill' со
// статусом running — та же семантика защиты, что у крон-тиков).
// GET  /api/admin/tg-analysis/stats?days= — сводка по типам (все 7),
// сентимент по каналам, топ-20 тем за период.

router.post('/tg-analysis/backfill', adminMiddleware, validate(TgAnalysisBackfillSchema), async (req: AuthRequest, res) => {
  const { channel_id } = req.body;
  const adminId = req.user!.userId;

  // Антигонка: атомарный захват ДО первого await — иначе второй POST в
  // окне ~1 RTT проскакивал на 202 вместо 409.
  if (!tryAcquireBackfill()) {
    return res.status(409).json({ error: 'Backfill already running', task: 'tg_analysis_backfill' });
  }

  try {
    const existing = await query(`SELECT id, title FROM tg_channels WHERE id = $1`, [channel_id]);
    if (existing.rows.length === 0) {
      releaseBackfill();
      return res.status(404).json({ error: 'Channel not found' });
    }

    const postsPending = await countPending(channel_id);
    const estimatedCalls = Math.ceil(postsPending / BATCH_SIZE);

    logUserEvent(adminId, 'tg_analysis_backfill_started', {
      channel_id, title: existing.rows[0].title, posts_pending: postsPending, estimated_llm_calls: estimatedCalls,
    }).catch(() => undefined);

    // LLM-цикл — строго в bg-пуле (ТЗ-289); гейт уже захвачен, сброс —
    // в finally backfillAnalysis
    void runInBg(async () => {
      const logId = await (async () => {
        try {
          const r = await query(
            `INSERT INTO cron_log (task_name, status) VALUES ($1, 'running') RETURNING id`,
            ['tg_analysis_backfill'],
          );
          return r.rows[0]?.id;
        } catch {
          return 0;
        }
      })();
      try {
        const r = await backfillAnalysis(channel_id);
        if (logId) {
          await query(
            `UPDATE cron_log SET finished_at = ${USE_SQLITE ? "datetime('now')" : 'NOW()'}, articles_fetched = $1, articles_saved = $2, status = 'success' WHERE id = $3`,
            [r.processed, r.processed, logId],
          ).catch(() => undefined);
        }
      } catch (err: any) {
        console.error('[AdminTgChannels] backfill failed:', err?.message);
        if (logId) {
          await query(
            `UPDATE cron_log SET finished_at = ${USE_SQLITE ? "datetime('now')" : 'NOW()'}, errors = $1, status = 'warning' WHERE id = $2`,
            [String(err?.message || err).slice(0, 300), logId],
          ).catch(() => undefined);
        }
      }
    });

    return res.status(202).json({
      status: 'accepted',
      channel_id,
      posts_pending: postsPending,
      estimated_llm_calls: estimatedCalls,
      message: 'Backfill started in background',
    });
  } catch (err: any) {
    console.error('[AdminTgChannels] backfill start failed:', err.message);
    res.status(500).json({ error: 'Failed to start backfill' });
  }
});

// ─── ТЗ-185: статистика анализа ─────────────────────────────────────────────

router.get('/tg-analysis/stats', adminMiddleware, validate(TgAnalysisStatsQuerySchema), async (req, res) => {
  const { days } = req.query as unknown as { days: number };

  try {
    const stats = await getAnalysisStats(days);
    res.json(stats);
  } catch (err: any) {
    console.error('[AdminTgChannels] tg-analysis stats failed:', err.message);
    res.status(500).json({ error: 'Failed to load tg analysis stats' });
  }
});

export default router;
