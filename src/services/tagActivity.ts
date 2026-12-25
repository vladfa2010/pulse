/**
 * TZ-283 Задача 5 — активность тега: подсчёт новостей по дням (MSK) и
 * выборка новостей дня. SQL перенесён без изменений из routes/tagMarket.ts
 * (ТЗ-7.5.2: GIN @> в PG, LIKE в SQLite, дни в MSK) — админ-роуты
 * (/admin/tags/:tagId/news-daily, articles-by-day) переключены на сервис,
 * поведение их выдачи не меняется. Публичные обёртки для тег-ленты —
 * routes/news.ts (activity, articles).
 */

import { query } from '../config/db';

const USE_SQLITE = process.env.NODE_ENV !== 'production' && !process.env.DATABASE_URL;

export interface TagNewsDailyRow {
  day: string;
  count: number;
}

/** Количество новостей тега по каждому дню (MSK) за последние N дней. */
export async function getTagNewsDaily(tagId: string, days: number): Promise<TagNewsDailyRow[]> {
  let sql: string;
  let params: any[];

  if (USE_SQLITE) {
    sql = `
      SELECT
        date(datetime(published_at, '+3 hours')) AS day,
        COUNT(*) AS count
      FROM news
      WHERE published_at >= datetime('now', '-${days} days', '+3 hours')
        AND (
          matched_tags LIKE ?
          OR matched_tags LIKE ?
          OR matched_tags LIKE ?
          OR matched_tags = ?
        )
      GROUP BY date(datetime(published_at, '+3 hours'))
      ORDER BY day ASC
    `;
    params = [`%"${tagId}"%`, `%[${tagId},%`, `%,${tagId}]%`, tagId];
  } else {
    sql = `
      SELECT
        to_char((published_at AT TIME ZONE 'UTC' AT TIME ZONE 'Europe/Moscow')::date, 'YYYY-MM-DD') AS day,
        COUNT(*) AS count
      FROM news
      WHERE published_at >= NOW() - INTERVAL '${days} days'
        AND matched_tags @> ARRAY[$1]::text[]
      GROUP BY (published_at AT TIME ZONE 'UTC' AT TIME ZONE 'Europe/Moscow')::date
      ORDER BY day ASC
    `;
    params = [tagId];
  }

  const result = await query(sql, params);
  return (result.rows || []).map((r: any) => ({ day: r.day, count: Number(r.count) }));
}

export interface TagArticleRow {
  id: string;
  title: string;
  slug: string | null;
  source: string | null;
  url: string | null;
  published_at: string;
  sentiment_score: number | null;
  summary: string | null;
  matched_tags: string[] | null;
}

/** Новости тега за конкретный день (MSK), свежие сверху, лимит 50. */
export async function getTagArticlesByDay(tagId: string, date: string): Promise<TagArticleRow[]> {
  let sql: string;
  let params: any[];

  if (USE_SQLITE) {
    sql = `
      SELECT
        id,
        title_ru AS title,
        slug,
        source,
        url,
        published_at,
        sentiment_score,
        summary_ru AS summary,
        matched_tags
      FROM news
      WHERE matched_tags IS NOT NULL
        AND (
          matched_tags LIKE ?
          OR matched_tags LIKE ?
          OR matched_tags LIKE ?
          OR matched_tags = ?
        )
        AND datetime(published_at, '+3 hours') >= datetime(?, 'start of day', '-3 hours')
        AND datetime(published_at, '+3 hours') < datetime(?, 'start of day', '+1 day', '-3 hours')
      ORDER BY published_at DESC
      LIMIT 50
    `;
    params = [
      `%"${tagId}"%`,
      `%[${tagId},%`,
      `%,${tagId}]%`,
      tagId,
      `${date}T00:00:00`,
      `${date}T00:00:00`,
    ];
  } else {
    sql = `
      SELECT
        id,
        title_ru AS title,
        slug,
        source,
        url,
        published_at,
        sentiment_score,
        summary_ru AS summary,
        matched_tags
      FROM news
      WHERE matched_tags @> ARRAY[$1]::text[]
        AND (published_at AT TIME ZONE 'UTC' AT TIME ZONE 'Europe/Moscow')::date = $2::date
      ORDER BY (published_at + INTERVAL '0 seconds') DESC
      LIMIT 50
    `;
    params = [tagId, date];
  }

  const result = await query(sql, params);
  return result.rows || [];
}
