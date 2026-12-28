/**
 * =============================================================================
 * ТЗ-295 — Хаб экспертов: клиентская лента TG-постов (эпик ТЗ-182 этап 2)
 * =============================================================================
 *
 * Read-only потребитель таблиц ТЗ-184 (tg_posts + tg_channels). Строго:
 *   - НЕТ записей в tg_* и news — только SELECT;
 *   - нет кронов/миграций/LLM;
 *   - наружу — выжимка ≤ 200 символов + permalink (правовая рамка ТЗ-182 §8;
 *     полный текст — только в админке, adminTgChannels.ts).
 *
 * Все эндпоинты за authMiddleware (src/middleware/auth.ts:153). MVP — всем
 * авторизованным; тарифный гейтинг — отдельное решение владельца, не ТЗ-295.
 *
 *   GET /api/hub/feed?limit=&offset=&channel_id=&author_type=&type=
 *   GET /api/hub/channels
 */

import { Router } from 'express';
import { query } from '../config/db';
import { authMiddleware } from '../middleware/auth';
import { validate } from '../middleware/validate';
import { HubFeedQuerySchema } from '../schemas/hub';

const router = Router();
const USE_SQLITE = process.env.USE_SQLITE === 'true';

// ─── Лента постов ───────────────────────────────────────────────────────────

router.get('/feed', authMiddleware, validate(HubFeedQuerySchema), async (req, res) => {
  const { limit, offset, channel_id, author_type } = req.query as unknown as {
    limit: number;
    offset: number;
    channel_id?: string;
    author_type?: string;
  };
  // type принимаем и игнорируем (зарезервирован под ТЗ-185, классификация).

  try {
    const excerpt = USE_SQLITE ? 'SUBSTR(p.text, 1, 200)' : 'LEFT(p.text, 200)';
    const cond: string[] = ['c.is_active = $1'];
    const params: any[] = [USE_SQLITE ? 1 : true];
    if (channel_id) {
      params.push(channel_id);
      cond.push(`p.channel_id = $${params.length}`);
    }
    if (author_type) {
      params.push(author_type);
      cond.push(`c.author_type = $${params.length}`);
    }
    params.push(limit, offset);

    const result = await query(
      `SELECT p.id, p.posted_at, ${excerpt} AS excerpt, p.permalink,
              p.edit_detected_at,
              c.id AS channel_id, c.title, c.username, c.author_type
       FROM tg_posts p
       JOIN tg_channels c ON c.id = p.channel_id
       WHERE ${cond.join(' AND ')}
       ORDER BY p.posted_at DESC, p.id DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    const posts = result.rows.map((r: any) => ({
      id: String(r.id),
      posted_at: r.posted_at ? new Date(r.posted_at).toISOString() : null,
      excerpt: r.excerpt || '',
      permalink: r.permalink || null, // не синтезируем (ТЗ-182 §8)
      edited: r.edit_detected_at != null,
      channel: {
        id: String(r.channel_id),
        title: r.title,
        username: r.username || null,
        author_type: r.author_type,
      },
    }));
    res.json({ posts, limit, offset });
  } catch (err: any) {
    console.error('[Hub] feed failed:', err.message);
    res.status(500).json({ error: 'Failed to load experts feed' });
  }
});

// ─── Активные каналы для фильтра ────────────────────────────────────────────

router.get('/channels', authMiddleware, async (_req, res) => {
  try {
    const since30d = USE_SQLITE
      ? "REPLACE(datetime('now', '-30 days'), ' ', 'T')" // ISO 'T' как у toISOString()
      : "NOW() - INTERVAL '30 days'";
    const result = await query(
      `SELECT c.id, c.title, c.username, c.author_type,
              (SELECT COUNT(*) FROM tg_posts p
                WHERE p.channel_id = c.id AND p.posted_at >= ${since30d}) AS post_count_30d
       FROM tg_channels c
       WHERE c.is_active = $1
       ORDER BY c.title ASC`,
      [USE_SQLITE ? 1 : true]
    );
    const channels = result.rows.map((r: any) => ({
      id: String(r.id),
      title: r.title,
      username: r.username || null,
      author_type: r.author_type,
      post_count_30d: Number(r.post_count_30d) || 0,
    }));
    res.json({ channels });
  } catch (err: any) {
    console.error('[Hub] channels failed:', err.message);
    res.status(500).json({ error: 'Failed to load experts channels' });
  }
});

export default router;
