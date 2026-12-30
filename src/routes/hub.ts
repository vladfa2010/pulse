/**
 * =============================================================================
 * ТЗ-295 — Хаб экспертов: клиентская лента TG-постов (эпик ТЗ-182 этап 2)
 * Источник: контур «Мнения» (ТЗ-294) — БД pulse_opinions, таблицы
 * opinion_channels / opinion_posts, фасад oquery (src/config/db.ts).
 * =============================================================================
 *
 * Решение 2026-12-29: лента читает контур «Мнения» (брокеры/инфлюенсеры) —
 * новостный контур tg_channels остаётся архивом под будущие сюжеты.
 * ТЗ-188 задача 1: фильтр type (по opinion_post_analysis, LLM-классификация
 * ТЗ-185→контур «Мнения») активен: type задан → INNER JOIN, неразмеченные
 * посты из выдачи выпадают.
 *
 * Read-only потребитель. Строго:
 *   - НЕТ записей в opinion_* и news — только SELECT;
 *   - нет кронов/миграций/LLM;
 *   - наружу — выжимка ≤ 200 символов + permalink (правовая рамка ТЗ-182 §8;
 *     полный текст — только в админке, OpinionChannelsTab).
 *
 * Все эндпоинты за authMiddleware (src/middleware/auth.ts:153). MVP — всем
 * авторизованным; тарифный гейтинг — отдельное решение владельца, не ТЗ-295.
 *
 *   GET /api/hub/feed?limit=&offset=&channel_id=&author_type=&type=
 *   GET /api/hub/channels
 */

import { Router } from 'express';
import { oquery } from '../config/db';
import { authMiddleware } from '../middleware/auth';
import { validate } from '../middleware/validate';
import { HubFeedQuerySchema, HubSummaryQuerySchema } from '../schemas/hub';
import { getLatestSummary } from '../services/hubDailySummary'; // ТЗ-188: саммари дня
import { stripMarkdown } from '../utils/stripMarkdown'; // чистка markdown в выжимках (бэклог 2026-12-30)

const router = Router();
const USE_SQLITE = process.env.USE_SQLITE === 'true';

// ─── Лента постов ───────────────────────────────────────────────────────────

router.get('/feed', authMiddleware, validate(HubFeedQuerySchema), async (req, res) => {
  const { limit, offset, channel_id, author_type, type } = req.query as unknown as {
    limit: number;
    offset: number;
    channel_id?: string;
    author_type?: string;
    type?: string;
  };
  // ТЗ-188 задача 1: type — фильтр по post_type из opinion_post_analysis
  // (LLM-классификация ТЗ-185→контур «Мнения»). Задан → INNER JOIN: посты
  // без разметки из выдачи выпадают; не задан — запрос без изменений.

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
    const typeJoin = type
      ? `JOIN opinion_post_analysis a ON a.post_id = p.id AND a.post_type = $${params.length + 1}`
      : '';
    if (type) {
      params.push(type); // условие post_type живёт в ON джойна, в WHERE не дублируем
    }
    params.push(limit, offset);

    const result = await oquery(
      `SELECT p.id, p.posted_at, ${excerpt} AS excerpt, p.permalink,
              p.edit_detected_at,
              c.id AS channel_id, c.title, c.username, c.author_type
       FROM opinion_posts p
       JOIN opinion_channels c ON c.id = p.channel_id
       ${typeJoin}
       WHERE ${cond.join(' AND ')}
       ORDER BY p.posted_at DESC, p.id DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    const posts = result.rows.map((r: any) => ({
      id: String(r.id),
      posted_at: r.posted_at ? new Date(r.posted_at).toISOString() : null,
      excerpt: stripMarkdown(r.excerpt || ''),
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
    const result = await oquery(
      `SELECT c.id, c.title, c.username, c.author_type,
              (SELECT COUNT(*) FROM opinion_posts p
                WHERE p.channel_id = c.id AND p.posted_at >= ${since30d}) AS post_count_30d
       FROM opinion_channels c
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

// ─── Саммари дня «что в фокусе» (ТЗ-188) ────────────────────────────────────
//
// GET /api/hub/summary-daily?date=YYYY-MM-DD: из hub_daily_summary (основная
// БД). Без date — за сегодня (МСК); если за сегодня нет (крон ещё не прошёл)
// — последнее доступное (вчерашнее/позднее) с честным полем date — клиент
// показывает дату, не выдаёт за сегодняшнюю. Нет записей вообще → 404,
// клиент ленту без саммари не рендерит.

router.get('/summary-daily', authMiddleware, validate(HubSummaryQuerySchema), async (req, res) => {
  const { date } = req.query as unknown as { date?: string };

  try {
    const summary = await getLatestSummary(date);
    if (!summary) {
      return res.status(404).json({ error: 'No daily summary available yet' });
    }
    res.json(summary);
  } catch (err: any) {
    console.error('[Hub] summary-daily failed:', err.message);
    res.status(500).json({ error: 'Failed to load daily summary' });
  }
});

export default router;
