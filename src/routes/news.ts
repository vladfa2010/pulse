/**
 * =============================================================================
 * PULSE — News Routes (Лента новостей)
 * =============================================================================
 *
 * КЛЮЧЕВАЯ ЛОГИКА: показывать ТОЛЬКО непрочитанные новости.
 *
 * Как это работает:
 *   1. Пользователь открывает ленту → GET /api/news
 *   2. Бэкенд ищет новости по тегам пользователя
 *   3. ИСКЛЮЧАЕТ новости из user_news_reads (уже просмотренные)
 *   4. Возвращает только свежие + непрочитанные
 *
 * Когда новость считается "прочитанной":
 *   - Frontend посылает POST /api/news/:id/read после того,
 *     как пользователь увидел новость (on scroll into view)
 *   - Или при клике на карточку
 *
 * Эндпоинты:
 *   GET  /api/news?all=true  → Лента (ВСЕ новости — для обучения в /feed)
 *   GET  /api/news           → Лента (только НЕПРОЧИТАННЫЕ — для главной)
 *   POST /api/news/:id/read  → Отметить как прочитанную
 *   GET  /api/news/tags/:id  → Новости по конкретному тегу
 */

import { Router } from 'express';
import { authMiddleware, AuthRequest } from '../middleware/auth';
import { query } from '../config/db';
import { popularTagsCached } from '../utils/tagCache';
import { computePopularTags } from '../services/popularTags';
import { markAllNewsAsRead, timeFilterSql } from '../services/newsReads';
import { getBucketArticles } from '../services/bucketArticles'; // ТЗ-224: полный список бакета
import { buildBuckets, exclusionPredicate } from '../services/newsBuckets'; // ТЗ-218
import { markBucketRead, archiveAllBuckets } from '../services/bucketRead'; // ТЗ-218
import { listPendingFactChecks } from '../services/factCheckRequests'; // ТЗ-271
import type { BucketKey } from '../services/bucketTime';
import { embedBatch } from '../services/embeddings';
import { SEARCH_COURSES_ENABLED, SEARCH_LESSONS_ENABLED } from '../config/courseSearch';
import { NEWS_MATERIALS_ENABLED } from '../config/newsMaterials'; // ТЗ-229
import { getTagInstrument } from '../services/tagInstrument'; // TZ-283: маппинг тег→инструмент
import { getTagNewsDaily, getTagArticlesByDay } from '../services/tagActivity'; // TZ-283 Задача 5
import { isTagWeeklySummaryEnabled } from '../services/tagWeeklySummary'; // TZ-283 Задача 3
import { getDailyCandles } from '../services/market/marketRouter'; // TZ-283 Задача 5: свечи активности
import { checkRateLimit, newsMaterialsLimiter } from '../middleware/rateLimit'; // ТЗ-229: лимит тяжёлого батч-lookup
import { materialsForVector, materialsCountsForNews, parseVectorText } from '../services/education/newsMaterials'; // ТЗ-229
import { loadClubFlags, hasActiveClubSubscription } from '../services/education/club'; // ТЗ-277
import { nowSql } from '../utils/nowSql';
import { bufferToVector, cosine } from '../services/education/knowledgeGraph';

const router = Router();
const USE_SQLITE = process.env.USE_SQLITE === 'true';

// ТЗ-161: интерактивный семантический поиск не ждёт батч-крон TEI
// (внутренний таймаут embedBatch — 600 с). История порога: 27.10 поднимали
// до 15 с (при RAYON=1 embed занимает 4–6 с + очередь, 5 с гасили ветку
// в пике), ТЗ-213 поставил семантику на КАЖДЫЙ запрос и вернул 5 с, но
// замер 01.11 показал: типичный embed 4–6 с, в нагрузку очередь 5–40 с —
// при 5 с semantic/courses/lessons молча обнулялись на каждом втором запросе
// (таймаут гасит ВСЮ смысловую зону, не только новости). Решение владельца
// 01.11: **8 с** — переживает типичные заминки TEI, предел ожидания юзера.
// Переопределяется env SEMANTIC_SEARCH_TIMEOUT_MS.
const SEMANTIC_SEARCH_TIMEOUT_MS = parseInt(process.env.SEMANTIC_SEARCH_TIMEOUT_MS || '8000', 10);
// ТЗ-213 v3: смысловой блок ФИКСИРОВАННЫЙ — «20 лучших», пагинации нет
// (semantic_offset/hasMore не вводятся; решение владельца 01.11). Кратно
// сетке 3/2/1 на всех брейкпоинтах.
const SEMANTIC_BLOCK_SIZE = 20;
// ТЗ-214: минимальный косинус курса к запросу для раздела «Курсы по теме».
// Стартовая оценка, не измеренная на query↔course парах: запрос короче новости
// → косинус шумнее типового 0.6–0.75 курс↔новость; при нерелевантной выдаче
// поднять до 0.55–0.6 одной константой (калибровка по жалобам/кликам).
const COURSE_SEARCH_MIN_SIM = 0.5;
// ТЗ-215: минимальный косинус урока к запросу для раздела «Уроки по теме».
// Выше курсового 0.5 (урок конкретнее курса → попадание должно быть точнее).
// История: v1 = 0.55 → владелец поднял до 0.65 (01.11) → измерение на проде
// показало max 0.6251 у релевантных уроков (раздел мёртв) → 0.55 → владелец
// поднял до 0.6 (01.11, баланс полноты и точности). Калибровка одной константой.
const LESSON_SEARCH_MIN_SIM = 0.6;

// ═══════════════════════════════════════════════════════════════════════════
// GET /api/news/global — ПУБЛИЧНАЯ общая лента (все новости, без auth)
// Используется третьей каруселью GlobalNewsCarousel.
// ═══════════════════════════════════════════════════════════════════════════
router.get('/global', async (req, res) => {
  try {
    const page = parseInt(req.query.page as string) || 1;
    const limit = Math.min(parseInt(req.query.limit as string) || 50, 100);
    const offset = (page - 1) * limit;
    const timeFilter = timeFilterSql();

    // TZ-37: запрашиваем limit+1 строк — наличие лишней строки = hasMore.
    // COUNT(*) убран: фронт не использует total, а COUNT по 90 дням — дорогой index-only scan.
    //
    // ТЗ-99: каскадные поля (cluster_*) через CTE ranked — позиция новости в кластере.
    // CTE считается один раз на запрос поверх кластеризованных новостей (мс).
    const result = await query(
      `WITH ranked AS (
         SELECT id, ROW_NUMBER() OVER (PARTITION BY cluster_id ORDER BY published_at)::int AS cluster_position
         FROM news
         WHERE cluster_id IS NOT NULL
       )
       SELECT n.id, n.title_ru, n.title_original, n.summary_ru, n.summary_original, n.source, n.url, n.published_at, n.sentiment, n.sentiment_score, n.sentiment_reasoning, n.sentiment_source, n.is_political, n.article_type, n.matched_tags,
              n.tag_impact, n.source_count, n.all_sources, n.fact_check_status, n.fact_check_result, n.slug,
              n.cluster_id,
              c.size AS cluster_size,
              c.last_seen_at AS cluster_last_seen_at,
              c.last_seen_at > now() - interval '2 hours' AS cluster_growing,
              r.cluster_position,
              CASE WHEN n.cluster_id IS NULL AND n.embedding IS NULL THEN TRUE ELSE FALSE END AS cluster_pending
       FROM news n
       LEFT JOIN clusters c ON c.id = n.cluster_id
       LEFT JOIN ranked r ON r.id = n.id
       WHERE ${timeFilter}
       ORDER BY n.published_at DESC
       LIMIT $1 OFFSET $2`,
      [limit + 1, offset]
    );

    const hasMore = result.rows.length > limit;
    const articles = hasMore ? result.rows.slice(0, limit) : result.rows;

    res.json({ articles, total: null, page, hasMore });
  } catch (err: any) {
    console.error('[News] Global error:', err.message);
    res.status(500).json({ error: 'Failed to fetch global news' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// GET /api/news — ЛЕНТА НОВОСТЕЙ
// ═══════════════════════════════════════════════════════════════════════════
// Параметры:
//   ?all=true    → ВСЕ новости (read + unread) — для страницы /feed
//   (без all)    → Только НЕПРОЧИТАННЫЕ — для главной "Это вы ещё не видели"
//   ?page=N      → Пагинация (default: 1)
//   ?limit=N     → Количество (default: 50, max: 100)
//
// Логика:
//   1. Получаем теги пользователя из portfolios
//   2. Ищем новости за 90 дней (timeFilterSql) WHERE matched_tags && user_tags
//   3. Если ?all не задан → ИСКЛЮЧАЕМ прочитанные (user_news_reads)
//   4. ORDER BY published_at DESC LIMIT 50
router.get('/', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const showAll = req.query.all === 'true';     // ← true = ВСЕ по тегам (read + unread)
    const history = req.query.history === 'true';  // ← true = только ПРОЧИТАННЫЕ по тегам
    const sourceFilter = req.query.source === 'proactive' ? " AND source = 'proactive'" : '';
    const page = parseInt(req.query.page as string) || 1;
    const limit = Math.min(parseInt(req.query.limit as string) || 50, 100);
    const offset = (page - 1) * limit;

    const timeFilter = timeFilterSql();
    let articles: any[];
    let hasMore = false;

    // ─── Шаг 1: Теги пользователя (только активные, не замороженные) ───
    const portfolioResult = await query(
      `SELECT tag_id FROM portfolios WHERE user_id = $1 AND is_frozen = ${USE_SQLITE ? '0' : 'FALSE'}`,
      [userId]
    );
    const tagIds = portfolioResult.rows.map(r => r.tag_id);
    const unreadMode = !showAll && !history;

    // ТЗ-271: готовые проверки заказавшего пользователя — только unread, стр. 1.
    // Запускаем до return пустого портфеля (юзер без тегов тоже видит плашки)
    // и параллельно с buildBuckets / выборкой новостей / COUNT(*).
    const pendingFcPromise: Promise<any[]> = unreadMode && page === 1
      ? listPendingFactChecks(userId).catch((err: any) => {
          console.error('[News] factcheck_pending error:', err.message);
          return [];
        })
      : Promise.resolve([]);

    if (tagIds.length === 0) {
      return res.json({
        articles: [],
        total: null,
        page,
        hasMore: false,
        buckets: [],
        factcheck_pending: await pendingFcPromise,
      });
    }

    // ТЗ-218: бакеты «Пока вас не было» — только unread-режим, первая страница.
    // Режимы all/history/global и page>1 — байт-в-байт прежние.
    const bucketCtx = unreadMode && page === 1
      ? await buildBuckets(userId, tagIds)
      : { buckets: [], exclude: [] as Array<{ start: Date | null; end: Date }> };
    const exclParams: unknown[] = [];
    // PG: базовые плейсхолдеры до excl — $1 (tags) + readFilter ($2 при unread), поэтому смещение = 1 + (readFilter ? 1 : 0)
    const exclBaseIdx = USE_SQLITE ? 0 : 1 + (showAll ? 0 : 1);
    const exclSql = exclusionPredicate(bucketCtx.exclude, exclParams, exclBaseIdx);

    if (USE_SQLITE) {
      // ─── SQLite версия ──────────────────────────────────────────────
      const conditions = tagIds.map(() => 'matched_tags LIKE ?').join(' OR ');
      const likeParams = tagIds.map(id => `%"${id}"%`);

      // SQL часть: фильтр по прочтению
      // history=true → ТОЛЬКО прочитанные
      // showAll=true → ВСЕ (без фильтра)
      // default → ТОЛЬКО непрочитанные
      let readFilter: string;
      let readParams: any[];
      if (history) {
        readFilter = ' AND id IN (SELECT news_id FROM user_news_reads WHERE user_id = ?)';
        readParams = [userId];
      } else if (showAll) {
        readFilter = '';
        readParams = [];
      } else {
        readFilter = ' AND NOT EXISTS (SELECT 1 FROM user_news_reads r WHERE r.user_id = ? AND r.news_id = news.id)';
        readParams = [userId];
      }

      // TZ-40: limit+1 вместо COUNT(*) — total никто не читает (проверено по фронту),
      // COUNT по 90 дням с LIKE-фильтром и подзапросом user_news_reads — лишняя работа на каждой странице.
      const orderDir = 'DESC'; // всегда новые сверху
      const result = await query(
        `SELECT id, title_ru, title_original, summary_ru, summary_original, source, url, published_at, sentiment, sentiment_score, sentiment_reasoning, sentiment_source, is_political, article_type, matched_tags,
                tag_impact, source_count, all_sources, fact_check_status, fact_check_result, slug,
                NULL AS cluster_id, NULL AS cluster_size, NULL AS cluster_position, NULL AS cluster_last_seen_at, 0 AS cluster_growing, 0 AS cluster_pending
         FROM news
         WHERE (${conditions})${readFilter}${exclSql}${sourceFilter}
         AND ${timeFilter}
         ORDER BY published_at ${orderDir}
         LIMIT ? OFFSET ?`,
        [...likeParams, ...readParams, ...exclParams, limit + 1, offset]
      );
      hasMore = result.rows.length > limit;
      articles = hasMore ? result.rows.slice(0, limit) : result.rows;
    } else {
      // ─── PostgreSQL версия ──────────────────────────────────────────
      // history=true → ТОЛЬКО прочитанные
      // showAll=true → ВСЕ (без фильтра)
      // default → ТОЛЬКО непрочитанные
      let pgReadFilter: string;
      let pgParams: any[];
      if (history) {
        pgReadFilter = ' AND id IN (SELECT news_id FROM user_news_reads WHERE user_id = $2)';
        pgParams = [tagIds, userId];
      } else if (showAll) {
        pgReadFilter = '';
        pgParams = [tagIds];
      } else {
        pgReadFilter = ' AND NOT EXISTS (SELECT 1 FROM user_news_reads r WHERE r.user_id = $2 AND r.news_id = news.id)';
        pgParams = [tagIds, userId];
      }
      let pgIdx = pgParams.length + exclParams.length + 1;
      void exclBaseIdx; // (использовано при сборке exclSql выше)

      // TZ-40: limit+1 вместо COUNT(*) — total никто не читает (проверено по фронту),
      // COUNT по 90 дням с GIN-фильтром и подзапросом user_news_reads — лишняя работа на каждой странице.
      //
      // TZ-7.3: двухстадийный запрос. Внутренний SELECT тянет только id (узкий, GIN+anti-join,
      // доказано EXPLAIN на проде: 905ms cold). Внешний джойн дочитывает широкие колонки
      // (summary_ru, tag_impact, fact_check_result и пр.) только для limit+1 отобранных строк —
      // раньше они вычитывались с диска для всех ~3757 кандидатов, отсюда 7–16s на ленте.
      const pgOrder = 'DESC'; // всегда новые сверху
      //
      // ТЗ-99: каскадные поля добавлены во ВНЕШНИЙ select (внутренний узкий id-select
      // TZ-7.3 не трогаем). CTE ranked — позиция новости внутри кластера.
      const result = await query(
        `WITH ranked AS (
           SELECT id, ROW_NUMBER() OVER (PARTITION BY cluster_id ORDER BY published_at)::int AS cluster_position
           FROM news
           WHERE cluster_id IS NOT NULL
         )
         SELECT n.id, n.title_ru, n.title_original, n.summary_ru, n.summary_original, n.source, n.url, n.published_at, n.sentiment, n.sentiment_score, n.sentiment_reasoning, n.sentiment_source, n.is_political, n.article_type, n.matched_tags,
                n.tag_impact, n.source_count, n.all_sources, n.fact_check_status, n.fact_check_result, n.slug,
                n.cluster_id,
                c.size AS cluster_size,
                c.last_seen_at AS cluster_last_seen_at,
                c.last_seen_at > now() - interval '2 hours' AS cluster_growing,
                r.cluster_position,
                CASE WHEN n.cluster_id IS NULL AND n.embedding IS NULL THEN TRUE ELSE FALSE END AS cluster_pending
         FROM news n
         LEFT JOIN clusters c ON c.id = n.cluster_id
         LEFT JOIN ranked r ON r.id = n.id
         JOIN (
           SELECT id FROM news
           WHERE matched_tags && $1::text[]${pgReadFilter}${exclSql}${sourceFilter}
           AND ${timeFilter}
           -- TZ-7.4: (published_at + INTERVAL '0 seconds') вместо published_at.
           -- Значение идентично, но планировщик не может использовать idx_news_published_at
           -- для сортировки — иначе он выбирает Index Scan Backward по датам с фильтром
           -- matched_tags на каждой строке (на проде: 122k строк отфильтровано, 7.5s)
           -- вместо GIN BitmapAnd (0.97s). Измерено EXPLAIN ANALYZE на проде.
           ORDER BY (published_at + INTERVAL '0 seconds') ${pgOrder}
           LIMIT $${pgIdx} OFFSET $${pgIdx + 1}
         ) t ON t.id = n.id
         ORDER BY n.published_at ${pgOrder}`,
        [...pgParams, ...exclParams, limit + 1, offset]
      );
      hasMore = result.rows.length > limit;
      articles = hasMore ? result.rows.slice(0, limit) : result.rows;
    }

    // ТЗ-218 З3 п.4: total = ВСЕ живые непрочитанные (без лимита страницы) + бакеты
    let total: number | null = null;
    if (unreadMode && page === 1) {
      try {
        const exclParams2: unknown[] = [];
        const exclBase2 = USE_SQLITE ? 0 : 1 + (showAll ? 0 : 1);
        const exclSql2 = exclusionPredicate(bucketCtx.exclude, exclParams2, exclBase2);
        if (USE_SQLITE) {
          const conds = tagIds.map(() => 'matched_tags LIKE ?').join(' OR ');
          const likeParams = tagIds.map(id => `%"${id}"%`);
          const cr = await query(
            `SELECT COUNT(*) AS count FROM news
             WHERE (${conds})
               AND NOT EXISTS (SELECT 1 FROM user_news_reads r WHERE r.user_id = ? AND r.news_id = news.id)${exclSql2}
               AND ${timeFilter}`,
            [...likeParams, userId, ...exclParams2]
          );
          total = Number(cr.rows[0]?.count || 0) + bucketCtx.buckets.reduce((x: number, b: any) => x + b.count, 0);
        } else {
          const cr = await query(
            `SELECT COUNT(*) AS count FROM news
             WHERE matched_tags && $1::text[]
               AND NOT EXISTS (SELECT 1 FROM user_news_reads r WHERE r.user_id = $2 AND r.news_id = news.id)${exclSql2}
               AND ${timeFilter}`,
            [tagIds, userId, ...exclParams2]
          );
          total = Number(cr.rows[0]?.count || 0) + bucketCtx.buckets.reduce((x: number, b: any) => x + b.count, 0);
        }
      } catch (err: any) {
        console.error('[News] total count error:', err.message);
        total = articles.length + bucketCtx.buckets.reduce((x: number, b: any) => x + b.count, 0);
      }
    }
    res.json({
      articles,
      total,
      page,
      hasMore,
      buckets: bucketCtx.buckets,
      factcheck_pending: await pendingFcPromise,
    });
  } catch (err: any) {
    console.error('[News] Feed error:', err.message, err.stack?.substring(0, 200));
    // details только в лог — текст внутренней ошибки (SQL и пр.) наружу не отдаём
    res.status(500).json({ error: 'Failed to fetch news' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// POST /api/news/read-all — Отметить ВСЕ непрочитанные новости как прочитанные
// ═══════════════════════════════════════════════════════════════════════════
// Массовая версия POST /:id/read. Одним SQL-запросом помечает все новости,
// которые сейчас попадают в карусель "Это вы ещё не видели":
//   matched_tags && user_tags, за 90 дней, не в user_news_reads.
//
// Ответ: { success: true, marked: N } — сколько записей добавлено.
// Идемпотентен: повторный вызов → marked: 0.
router.post('/read-all', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const marked = await markAllNewsAsRead(userId);
    // ТЗ-218: заодно архивируем все закрытые непросмотренные бакеты + sentinel «Вчера»
    await archiveAllBuckets(userId).catch((err: any) =>
      console.error('[News] Read-all bucket archive error:', err.message)
    );
    // ТЗ-271: «Прочитать всё» сжигает и плашки готовых проверок
    await query(
      `UPDATE fact_check_jobs SET result_seen_at = ${nowSql()} WHERE user_id = $1 AND result_seen_at IS NULL`,
      [userId]
    ).catch((err: any) =>
      console.error('[News] Read-all fact-check seen error:', err.message)
    );
    console.log(`[News] Read-all: user=${userId} marked=${marked}`);
    res.json({ success: true, marked });
  } catch (err: any) {
    console.error('[News] Read-all error:', err.message);
    res.status(500).json({ error: 'Failed to mark all as read' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// POST /api/news/buckets/:key/read — Отметить бакет прочитанным (ТЗ-218)
// ═══════════════════════════════════════════════════════════════════════════
// Security (регламент массовых операций): authMiddleware (не JWT из кэша),
// :key — белый список; окно резолвится ТОЛЬКО из фиксированных границ
// bucketTime.ts (произвольных окон из тела нет). Массовый INSERT ограничен
// окном ≤24ч и тегами самого юзера. Идемпотентен (ON CONFLICT DO NOTHING).
const BUCKET_KEYS = new Set(['night', 'morning', 'day', 'evening', 'older']);
router.post('/buckets/:key/read', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const key = String(req.params.key);
    if (!BUCKET_KEYS.has(key)) {
      return res.status(400).json({ error: 'Invalid bucket key' });
    }
    const marked = await markBucketRead(userId, key as BucketKey | 'older');
    console.log(`[News] Bucket read: user=${userId} key=${key} marked=${marked}`);
    res.json({ success: true, marked });
  } catch (err: any) {
    console.error('[News] Bucket read error:', err.message);
    res.status(500).json({ error: 'Failed to mark bucket as read' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// GET /api/news/buckets/:key/articles — полный список новостей окна (ТЗ-224)
// ═══════════════════════════════════════════════════════════════════════════
// «Развернуть все» в панели бакета: те же границы/теги, что у markBucketRead,
// список шире непрочитанных (оглавление окна, правило 4 ТЗ-224). Каскады
// первыми, hard cap 500, total — COUNT до лимита. Окно не закрыто → 409.
// Регистрация рядом с /buckets/:key/read — путь трёхсегментный, конфликтов нет.
router.get('/buckets/:key/articles', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const key = String(req.params.key);
    if (!BUCKET_KEYS.has(key)) {
      return res.status(400).json({ error: 'Invalid bucket key' });
    }
    const { articles, total } = await getBucketArticles(userId, key as BucketKey | 'older');
    res.json({ articles, total });
  } catch (err: any) {
    if (err?.code === 'bucket_not_closed') {
      return res.status(409).json({ error: 'bucket_not_closed' });
    }
    console.error('[News] Bucket articles error:', err.message);
    res.status(500).json({ error: 'Failed to fetch bucket articles' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// GET /api/news/unread-count — реальное число непрочитанных (ТЗ-177)
// ═══════════════════════════════════════════════════════════════════════════
// Для счётчика «Прочитать всё» в карусели «Это вы ещё не видели»: показывает
// все непрочитанные, а не ≤20 первой страницы. Те же условия, что у списка
// выше: активные теги портфеля + timeFilterSql (90 дней) + anti-join
// user_news_reads. NOT EXISTS — как в списке (:147/:181): news_id формально
// nullable, NOT IN с NULL обнулил бы выборку. COUNT(*), а не limit+1, —
// отдельным эндпоинтом, чтобы TZ-40 (total: null) не трогать.
router.get('/unread-count', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const portfolioResult = await query(
      `SELECT tag_id FROM portfolios WHERE user_id = $1 AND is_frozen = ${USE_SQLITE ? '0' : 'FALSE'}`,
      [userId]
    );
    const tagIds = portfolioResult.rows.map(r => r.tag_id);
    if (tagIds.length === 0) return res.json({ count: 0 });

    if (USE_SQLITE) {
      const conditions = tagIds.map(() => 'matched_tags LIKE ?').join(' OR ');
      const likeParams = tagIds.map(id => `%"${id}"%`);
      // Каст без `::int`: адаптер (db-sqlite.ts) конвертит только `::text[]`/`::jsonb`
      const result = await query(
        `SELECT COUNT(*) AS count FROM news
         WHERE (${conditions})
           AND ${timeFilterSql()}
           AND NOT EXISTS (SELECT 1 FROM user_news_reads r WHERE r.user_id = ? AND r.news_id = news.id)`,
        [...likeParams, userId]
      );
      return res.json({ count: Number(result.rows[0]?.count ?? 0) });
    }

    const result = await query(
      `SELECT COUNT(*)::int AS count FROM news
       WHERE matched_tags && $1::text[]
         AND ${timeFilterSql()}
         AND NOT EXISTS (SELECT 1 FROM user_news_reads r WHERE r.user_id = $2 AND r.news_id = news.id)`,
      [tagIds, userId]
    );
    res.json({ count: result.rows[0]?.count ?? 0 });
  } catch (err: any) {
    console.error('[News] unread-count error:', err.message);
    res.status(500).json({ error: 'Failed to fetch unread count' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// POST /api/news/materials-lookup — батч-счётчики материалов для чипов ленты
// (ТЗ-229, Задача 3.2). Публичный: материалы — безликий публичный контент
// витрины. Регистрация ДО /:id/read выше невозможна (тот ниже), но обязательно
// ДО него: иначе 'materials-lookup' попадёт в '/:id/read'.
// Флаг OFF → {} (паттерн молчаливого отсутствия, прецедент news.ts:686-689).
// ═══════════════════════════════════════════════════════════════════════════
router.post('/materials-lookup', async (req: AuthRequest, res) => {
  try {
    if (!(await checkRateLimit(req, res, newsMaterialsLimiter))) return; // 429 отправлен (ТЗ-229)
    if (!NEWS_MATERIALS_ENABLED) return res.json({});

    const raw = (req.body as any)?.ids;
    if (!Array.isArray(raw)) {
      return res.status(400).json({ error: 'ids — массив uuid' });
    }
    // макс. страница ленты — limit ≤ 100 (news.ts:138)
    if (raw.length > 100) {
      return res.status(400).json({ error: 'не более 100 id' });
    }
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const ids = raw.map(String).filter(v => uuidRegex.test(v));
    if (ids.length === 0) return res.json({});

    const counts = await materialsCountsForNews(ids);
    const payload: Record<string, { lessons: number; courses: number }> = {};
    for (const [id, c] of counts) payload[id] = c;
    res.json(payload);
  } catch (err) {
    console.error('[NewsMaterials] materials-lookup error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// POST /api/news/:id/read — Отметить новость как прочитанную
// ═══════════════════════════════════════════════════════════════════════════
// Фронтенд вызывает этот endpoint когда:
//   - Новость появилась в viewport (IntersectionObserver)
//   - Или пользователь кликнул на карточку
//
// После этого новость НЕ будет показываться в ленте (исключается через
// user_news_reads в GET /api/news).
router.post('/:id/read', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;
    const newsId = req.params.id;

    // UPSERT: если запись уже есть — не падаем с ошибкой
    if (USE_SQLITE) {
      await query(
        `INSERT OR IGNORE INTO user_news_reads (user_id, news_id, read_at)
         VALUES ($1, $2, ${nowSql()})`,
        [userId, newsId]
      );
    } else {
      await query(
        `INSERT INTO user_news_reads (user_id, news_id, read_at)
         VALUES ($1, $2, ${nowSql()})
         ON CONFLICT (user_id, news_id) DO NOTHING`,
        [userId, newsId]
      );
    }

    res.json({ success: true });
  } catch (err: any) {
    console.error('[News] Mark read error:', err.message);
    res.status(500).json({ error: 'Failed to mark as read' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// GET /api/news/tags/popular — ПУБЛИЧНЫЕ популярные теги с агрегатами
// ═══════════════════════════════════════════════════════════════════════════
router.get('/tags/popular', async (req, res) => {
  const routeStart = Date.now();
  try {
    const rawPeriod = (req.query.period as string) || '24h';
    const period = ['24h', '7d', '30d'].includes(rawPeriod) ? rawPeriod : '24h';
    const limit = Math.min(parseInt(req.query.limit as string) || 15, 30);

    const tags = await popularTagsCached(period, limit, () => computePopularTags(period, limit));

    res.set('Cache-Control', 'public, max-age=60');
    res.json({ tags });
    console.log(`[PopularTagsRoute] total=${Date.now() - routeStart}ms key=${period}:${limit}`);
  } catch (err: any) {
    console.error('[News] Popular tags error:', err.message);
    res.status(500).json({ error: 'Failed to fetch popular tags' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// GET /api/news/tags/:tagId — Новости по конкретному тегу (без auth)
// ═══════════════════════════════════════════════════════════════════════════
// Публичный endpoint — показывает последние 50 новостей по тегу.
// НЕ фильтрует прочитанные (публичная страница).
router.get('/tags/:tagId', async (req, res) => {
  try {
    const { tagId } = req.params;
    const timeFilter = timeFilterSql();
    const sourceFilter = req.query.source === 'proactive'
      ? (USE_SQLITE ? " AND source = 'proactive'" : " AND n.source = 'proactive'")
      : '';

    let result;
    if (USE_SQLITE) {
      result = await query(
        `SELECT id, title_ru, title_original, summary_ru, summary_original, source, url, published_at, sentiment, sentiment_score, sentiment_reasoning, sentiment_source, is_political, article_type, matched_tags,
                tag_impact, source_count, all_sources, fact_check_status, fact_check_result, slug,
                NULL AS cluster_id, NULL AS cluster_size, NULL AS cluster_position, NULL AS cluster_last_seen_at, 0 AS cluster_growing, 0 AS cluster_pending
         FROM news
         WHERE matched_tags LIKE $1${sourceFilter} AND ${timeFilter}
         ORDER BY published_at DESC
         LIMIT 50`,
        [`%"${tagId}"%`]
      );
    } else {
      // ТЗ-7.5.2: @> ARRAY[$1]::text[] (даёт idx_news_matched_tags_gin) +
      // выражение в ORDER BY — иначе Index Scan Backward по idx_news_published_at
      // с построчным ANY-фильтром (замер на проде: 6043 мс, 61k строк отфильтровано).
      //
      // ТЗ-99: каскадные поля (CTE ranked + join'ы).
      result = await query(
        `WITH ranked AS (
           SELECT id, ROW_NUMBER() OVER (PARTITION BY cluster_id ORDER BY published_at)::int AS cluster_position
           FROM news
           WHERE cluster_id IS NOT NULL
         )
         SELECT n.id, n.title_ru, n.title_original, n.summary_ru, n.summary_original, n.source, n.url, n.published_at, n.sentiment, n.sentiment_score, n.sentiment_reasoning, n.sentiment_source, n.is_political, n.article_type, n.matched_tags,
                n.tag_impact, n.source_count, n.all_sources, n.fact_check_status, n.fact_check_result, n.slug,
                n.cluster_id,
                c.size AS cluster_size,
                c.last_seen_at AS cluster_last_seen_at,
                c.last_seen_at > now() - interval '2 hours' AS cluster_growing,
                r.cluster_position,
                CASE WHEN n.cluster_id IS NULL AND n.embedding IS NULL THEN TRUE ELSE FALSE END AS cluster_pending
         FROM news n
         LEFT JOIN clusters c ON c.id = n.cluster_id
         LEFT JOIN ranked r ON r.id = n.id
         WHERE n.matched_tags @> ARRAY[$1]::text[]${sourceFilter}
         AND ${timeFilter}
         ORDER BY (n.published_at + INTERVAL '0 seconds') DESC
         LIMIT 50`,
        [tagId]
      );
    }

    res.json({ articles: result.rows });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch tag news' });
  }
});

// ТЗ-260 Задача 2: непрочитанная лента по тегу (строго авторизованная —
// без токена 401). Тот же SELECT и shape, что у публичного /tags/:tagId,
// плюс anti-join по user_news_reads. Отметка прочитанных здесь не
// происходит — только при открытии карточки (существующая механика).
router.get('/tags/:tagId/unread', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const { tagId } = req.params;
    const userId = req.user!.userId;
    const timeFilter = timeFilterSql();
    const sourceFilter = req.query.source === 'proactive'
      ? (USE_SQLITE ? " AND source = 'proactive'" : " AND n.source = 'proactive'")
      : '';
    const unreadFilter = USE_SQLITE
      ? `AND NOT EXISTS (SELECT 1 FROM user_news_reads r WHERE r.user_id = $2 AND r.news_id = news.id)`
      : `AND NOT EXISTS (SELECT 1 FROM user_news_reads r WHERE r.user_id = $2 AND r.news_id = n.id)`;

    let result;
    if (USE_SQLITE) {
      result = await query(
        `SELECT id, title_ru, title_original, summary_ru, summary_original, source, url, published_at, sentiment, sentiment_score, sentiment_reasoning, sentiment_source, is_political, article_type, matched_tags,
                tag_impact, source_count, all_sources, fact_check_status, fact_check_result, slug,
                NULL AS cluster_id, NULL AS cluster_size, NULL AS cluster_position, NULL AS cluster_last_seen_at, 0 AS cluster_growing, 0 AS cluster_pending
         FROM news
         WHERE matched_tags LIKE $1${sourceFilter} AND ${timeFilter} ${unreadFilter}
         ORDER BY published_at DESC
         LIMIT 50`,
        [`%"${tagId}"%`, userId]
      );
    } else {
      // PG-ветка: тот же запрос, что у публичного /tags/:tagId (ТЗ-7.5.2,
      // ТЗ-99 — каскадные поля), + anti-join непрочитанного.
      result = await query(
        `WITH ranked AS (
           SELECT id, ROW_NUMBER() OVER (PARTITION BY cluster_id ORDER BY published_at)::int AS cluster_position
           FROM news
           WHERE cluster_id IS NOT NULL
         )
         SELECT n.id, n.title_ru, n.title_original, n.summary_ru, n.summary_original, n.source, n.url, n.published_at, n.sentiment, n.sentiment_score, n.sentiment_reasoning, n.sentiment_source, n.is_political, n.article_type, n.matched_tags,
                n.tag_impact, n.source_count, n.all_sources, n.fact_check_status, n.fact_check_result, n.slug,
                n.cluster_id,
                c.size AS cluster_size,
                c.last_seen_at AS cluster_last_seen_at,
                c.last_seen_at > now() - interval '2 hours' AS cluster_growing,
                r.cluster_position,
                CASE WHEN n.cluster_id IS NULL AND n.embedding IS NULL THEN TRUE ELSE FALSE END AS cluster_pending
         FROM news n
         LEFT JOIN clusters c ON c.id = n.cluster_id
         LEFT JOIN ranked r ON r.id = n.id
         WHERE n.matched_tags @> ARRAY[$1]::text[]${sourceFilter}
         AND ${timeFilter} ${unreadFilter}
         ORDER BY (n.published_at + INTERVAL '0 seconds') DESC
         LIMIT 50`,
        [tagId, userId]
      );
    }

    res.json({ articles: result.rows });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch unread tag news' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// TZ-283 Задача 6.7 — «История» тег-ленты: прочитанные новости тега (auth).
// Зеркало /tags/:tagId/unread с противоположным anti-join (только прочитанные),
// LIMIT 50, тот же shape. Бакеты TZ-218 сюда не попадают (нет bucket-контекста).
// ═══════════════════════════════════════════════════════════════════════════
router.get('/tags/:tagId/history', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const { tagId } = req.params;
    const userId = req.user!.userId;
    const timeFilter = timeFilterSql();
    const readFilter = USE_SQLITE
      ? `AND EXISTS (SELECT 1 FROM user_news_reads r WHERE r.user_id = $2 AND r.news_id = news.id)`
      : `AND EXISTS (SELECT 1 FROM user_news_reads r WHERE r.user_id = $2 AND r.news_id = n.id)`;

    let result;
    if (USE_SQLITE) {
      result = await query(
        `SELECT id, title_ru, title_original, summary_ru, summary_original, source, url, published_at, sentiment, sentiment_score, sentiment_reasoning, sentiment_source, is_political, article_type, matched_tags,
                tag_impact, source_count, all_sources, fact_check_status, fact_check_result, slug,
                NULL AS cluster_id, NULL AS cluster_size, NULL AS cluster_position, NULL AS cluster_last_seen_at, 0 AS cluster_growing, 0 AS cluster_pending
         FROM news
         WHERE matched_tags LIKE $1 AND ${timeFilter} ${readFilter}
         ORDER BY published_at DESC
         LIMIT 50`,
        [`%"${tagId}"%`, userId]
      );
    } else {
      result = await query(
        `WITH ranked AS (
           SELECT id, ROW_NUMBER() OVER (PARTITION BY cluster_id ORDER BY published_at)::int AS cluster_position
           FROM news
           WHERE cluster_id IS NOT NULL
         )
         SELECT n.id, n.title_ru, n.title_original, n.summary_ru, n.summary_original, n.source, n.url, n.published_at, n.sentiment, n.sentiment_score, n.sentiment_reasoning, n.sentiment_source, n.is_political, n.article_type, n.matched_tags,
                n.tag_impact, n.source_count, n.all_sources, n.fact_check_status, n.fact_check_result, n.slug,
                n.cluster_id,
                c.size AS cluster_size,
                c.last_seen_at AS cluster_last_seen_at,
                c.last_seen_at > now() - interval '2 hours' AS cluster_growing,
                r.cluster_position,
                CASE WHEN n.cluster_id IS NULL AND n.embedding IS NULL THEN TRUE ELSE FALSE END AS cluster_pending
         FROM news n
         LEFT JOIN clusters c ON c.id = n.cluster_id
         LEFT JOIN ranked r ON r.id = n.id
         WHERE n.matched_tags @> ARRAY[$1]::text[]
         AND ${timeFilter} ${readFilter}
         ORDER BY (n.published_at + INTERVAL '0 seconds') DESC
         LIMIT 50`,
        [tagId, userId]
      );
    }

    res.json({ articles: result.rows });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch tag history' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// TZ-283 Задача 5 — «Активность по тегу · 90 дней» (публичные обёртки админских
// /admin/tags/:tagId/news-daily, articles-by-day — SQL в services/tagActivity)
// ═══════════════════════════════════════════════════════════════════════════

const TAG_ACTIVITY_CACHE_TTL_MS = 5 * 60 * 1000;
const TAG_ACTIVITY_CACHE_MAX_SIZE = 2000;
const tagActivityCache = new Map<string, { at: number; payload: any }>();

function evictTagActivityCache(): void {
  if (tagActivityCache.size <= TAG_ACTIVITY_CACHE_MAX_SIZE) return;
  const entries = [...tagActivityCache.entries()].sort((a, b) => a[1].at - b[1].at);
  for (const [key] of entries.slice(0, Math.ceil(entries.length * 0.2))) {
    tagActivityCache.delete(key);
  }
}

const TAG_ACTIVITY_FINAM_ERROR_CODES = new Set([
  'finam_no_key',
  'finam_maintenance',
  'finam_auth_failed',
  'finam_rate_limited',
]);

/**
 * GET /api/news/tags/:tagId/activity?days=90 (auth)
 * Нет привязки тег→инструмент → 404 no_instrument (фронт блок не рендерит).
 * Техокно Finam: есть кэш (даже протухший) — отдаём (X-Cache: stale), иначе 503.
 */
router.get('/tags/:tagId/activity', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const { tagId } = req.params;
    const days = Math.min(parseInt(req.query.days as string, 10) || 90, 365);
    const mskToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const cacheKey = `${tagId}:${days}:${mskToday}`;

    const cached = tagActivityCache.get(cacheKey);
    if (cached && Date.now() - cached.at < TAG_ACTIVITY_CACHE_TTL_MS) {
      res.setHeader('X-Cache', 'hit');
      return res.json(cached.payload);
    }

    const instrument = await getTagInstrument(tagId);
    if (!instrument) {
      return res.status(404).json({ error: 'no_instrument' });
    }

    let candles;
    try {
      candles = (await getDailyCandles(instrument.mic, instrument.ticker, days)).candles;
    } catch (err: any) {
      if (TAG_ACTIVITY_FINAM_ERROR_CODES.has(err.code)) {
        if (cached) {
          res.setHeader('X-Cache', 'stale');
          return res.json(cached.payload);
        }
        return res.status(503).json({ error: 'market_unavailable' });
      }
      throw err;
    }

    const newsDaily = await getTagNewsDaily(tagId, days);
    const payload = {
      ticker: instrument.ticker,
      exchange: instrument.mic,
      days,
      times: candles.map((c) => c.time),
      ohlc: candles.map((c) => [c.open, c.close, c.low, c.high]),
      volumes: candles.map((c) => c.volume ?? 0),
      news_daily: newsDaily,
      total: newsDaily.reduce((sum, r) => sum + r.count, 0),
    };

    evictTagActivityCache();
    tagActivityCache.set(cacheKey, { at: Date.now(), payload });
    res.setHeader('X-Cache', 'miss');
    return res.json(payload);
  } catch (err: any) {
    if (TAG_ACTIVITY_FINAM_ERROR_CODES.has(err.code)) {
      return res.status(503).json({ error: 'market_unavailable' });
    }
    console.error('[TagActivity] activity error:', err.message);
    return res.status(500).json({ error: 'Failed to fetch tag activity' });
  }
});

/**
 * GET /api/news/tags/:tagId/articles?date=YYYY-MM-DD (auth)
 * Новости тега за день (MSK) — панель дня под графиком активности.
 */
router.get('/tags/:tagId/articles', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const { tagId } = req.params;
    const { date } = req.query;
    if (!date || typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
    }
    const articles = await getTagArticlesByDay(tagId, date);
    return res.json({ tagId, date, articles });
  } catch (err: any) {
    console.error('[TagActivity] articles error:', err.message);
    return res.status(500).json({ error: 'Failed to fetch tag articles' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// TZ-283 Задача 3 — «Итоги недели»: свежая запись саммари для тега
// ═══════════════════════════════════════════════════════════════════════════

/**
 * GET /api/news/tags/:tagId/weekly-summary (auth)
 * Свежая запись (текущая неделя при наличии, иначе прошлая). Нет записи → 404.
 * Флаг TAG_WEEKLY_SUMMARY_ENABLED=false → 404 (рубильник отката без редеплоя).
 */
router.get('/tags/:tagId/weekly-summary', authMiddleware, async (req: AuthRequest, res) => {
  try {
    if (!isTagWeeklySummaryEnabled()) {
      return res.status(404).json({ error: 'not_found' });
    }
    const { tagId } = req.params;
    const result = USE_SQLITE
      ? await query(
          `SELECT week_start, bullets
           FROM tag_weekly_summaries
           WHERE tag_id = $1
           ORDER BY week_start DESC
           LIMIT 1`,
          [tagId]
        )
      : await query(
          `SELECT to_char(week_start, 'YYYY-MM-DD') AS week_start, bullets
           FROM tag_weekly_summaries
           WHERE tag_id = $1
           ORDER BY week_start DESC
           LIMIT 1`,
          [tagId]
        );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'not_found' });
    }
    const row = result.rows[0];
    const bullets = typeof row.bullets === 'string' ? JSON.parse(row.bullets) : row.bullets;

    const refIds = [...new Set((Array.isArray(bullets) ? bullets : []).flatMap((b: any) => Array.isArray(b.refs) ? b.refs.map(String) : []))];
    const linksById = new Map<string, { slug: string | null; title: string | null }>();
    if (refIds.length > 0) {
      const linksRes = USE_SQLITE
        ? await query(
            `SELECT id, slug, title_ru AS title FROM news WHERE id IN (${refIds.map(() => '?').join(',')})`,
            refIds
          )
        : await query(
            `SELECT id, slug, title_ru AS title FROM news WHERE id = ANY($1::uuid[])`,
            [refIds]
          );
      for (const r of linksRes.rows) {
        linksById.set(String(r.id), { slug: r.slug, title: r.title });
      }
    }

    const weekStart = row.week_start;
    const weekEnd = new Date(new Date(`${weekStart}T00:00:00Z`).getTime() + 6 * 24 * 3600 * 1000).toISOString().slice(0, 10);
    res.setHeader('Cache-Control', 'private, max-age=300');
    return res.json({
      week_start: weekStart,
      week_end: weekEnd,
      bullets: (Array.isArray(bullets) ? bullets : []).map((b: any) => ({
        text: b.text,
        links: (Array.isArray(b.refs) ? b.refs.map(String) : [])
          .map((id: string) => linksById.get(id))
          .filter((l: any) => l && l.slug),
      })),
    });
  } catch (err: any) {
    console.error('[TagWeeklySummary] route error:', err.message);
    return res.status(500).json({ error: 'Failed to fetch weekly summary' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// GET /api/news/search — поиск по словам в title/summary
// Параметры:
//   ?q=текст     — обязательный поисковый запрос
//   ?tag=tagId   — искать только внутри тега (опционально)
//   ?page=N      — пагинация (default: 1)
//   ?limit=N     — количество (default: 20 для выдачи ТЗ-213 v3, max: 1000 —
//                  «Показать все» шлёт limit=total; cap держит злоупотребление
//                  в рамках — max реальный total 842 на «санкции»)
// ТЗ-213 v3: пагинации смыслового раздела нет — semantic_offset исключён.
// ═══════════════════════════════════════════════════════════════════════════
router.get('/search', authMiddleware, async (req: AuthRequest, res) => {
  try {
    const q = (req.query.q as string || '').trim();
    const tagId = req.query.tag as string;
    // Отрицательная/невалидная страница → 1: иначе offset<0 и PG бросает
    // 500 с утечкой текста внутренней ошибки наружу (security-пробник 01.11).
    const pageRaw = parseInt(req.query.page as string);
    const page = Number.isNaN(pageRaw) || pageRaw < 1 ? 1 : pageRaw;
    // ТЗ-213 v3: дефолт 20 (стартовая квота «Прямого сходства»), cap 1000.
    const limit = Math.min(parseInt(req.query.limit as string) || 20, 1000);
    const offset = (page - 1) * limit;

    if (!q) {
      return res.json({ articles: [], total: 0, page, hasMore: false, semantic: null, courses: null, lessons: null });
    }

    const timeFilter = timeFilterSql();
    const likePattern = `%${escapeLikePattern(q)}%`;

    // ТЗ-163: word-AND — порядок слов не важен; слова ≥2 символов, каждое
    // в любом из 4 полей; при отсутствии таких — фолбэк на подстроку целиком.
    const searchWords = q
      .split(/\s+/)
      .map((t) => t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
      .filter((t) => t.length >= 2);

    let articles: any[];
    let total: number;

    if (USE_SQLITE) {
      const tagCondition = tagId ? `matched_tags LIKE ? AND ` : '';
      const tagParams = tagId ? [`%"${tagId}"%`] : [];
      // ТЗ-163: word-AND на LIKE — зеркально PG-ветке.
      const allFieldsSql = `LOWER(COALESCE(title_ru,'') || ' ' || COALESCE(summary_ru,'') || ' ' || COALESCE(title_original,'') || ' ' || COALESCE(summary_original,''))`;
      const searchCondition = searchWords.length > 0
        ? `(${searchWords.map(() => `${allFieldsSql} LIKE LOWER(?) ESCAPE '\\'`).join(' AND ')})`
        : `(LOWER(title_ru) LIKE LOWER(?) ESCAPE '\\' OR LOWER(title_original) LIKE LOWER(?) ESCAPE '\\' OR LOWER(summary_ru) LIKE LOWER(?) ESCAPE '\\' OR LOWER(summary_original) LIKE LOWER(?) ESCAPE '\\')`;

      const where = `${tagCondition}${timeFilter} AND ${searchCondition}`;
      const params = [...tagParams, ...searchWords.map((w) => `%${escapeLikePattern(w)}%`), ...(!searchWords.length ? [likePattern, likePattern, likePattern, likePattern] : [])];

      const countResult = await query(
        `SELECT COUNT(*) as count FROM news WHERE ${where}`,
        params
      );
      total = parseInt(countResult.rows[0]?.count || '0');

      const result = await query(
        `SELECT id, title_ru, title_original, summary_ru, summary_original, source, url, published_at, sentiment, sentiment_score, sentiment_reasoning, sentiment_source, is_political, article_type, matched_tags, tag_impact, source_count, all_sources, fact_check_status, fact_check_result, slug,
                NULL AS cluster_id, NULL AS cluster_size, NULL AS cluster_position, NULL AS cluster_last_seen_at, 0 AS cluster_growing, 0 AS cluster_pending
         FROM news
         WHERE ${where}
         ORDER BY published_at DESC
         LIMIT ? OFFSET ?`,
        [...params, limit, offset]
      );
      articles = result.rows;
    } else {
      const tagCondition = tagId
        ? `($1 = ANY(matched_tags) OR matched_tags @> ARRAY[$1]::text[]) AND `
        : '';
      const tagParams = tagId ? [tagId] : [];
      // ТЗ-163: word-AND — каждое слово в любом из 4 полей (склейка полей);
      // фолбэк без подходящих слов — подстрока запроса целиком, как раньше.
      const allFieldsSql = `(COALESCE(title_ru,'') || ' ' || COALESCE(summary_ru,'') || ' ' || COALESCE(title_original,'') || ' ' || COALESCE(summary_original,''))`;
      let searchCondition: string;
      if (searchWords.length > 0) {
        const parts = searchWords.map(
          (_w, i) => `${allFieldsSql} ILIKE $${tagParams.length + 1 + i} ESCAPE '\\'`,
        );
        searchCondition = `(${parts.join(' AND ')})`;
      } else {
        const idx = tagParams.length + 1;
        searchCondition = `(title_ru ILIKE $${idx} ESCAPE '\\' OR title_original ILIKE $${idx} ESCAPE '\\' OR summary_ru ILIKE $${idx} ESCAPE '\\' OR summary_original ILIKE $${idx} ESCAPE '\\')`;
      }
      const searchParams = searchWords.length > 0
        ? searchWords.map((w) => `%${escapeLikePattern(w)}%`)
        : [likePattern];

      const where = `${tagCondition}${timeFilter} AND ${searchCondition}`;
      const params = [...tagParams, ...searchParams];

      const countResult = await query(
        `SELECT COUNT(*) as count FROM news WHERE ${where}`,
        params
      );
      total = parseInt(countResult.rows[0]?.count || '0');

      // ТЗ-99: каскадные поля (CTE ranked + join'ы).
      const result = await query(
        `WITH ranked AS (
           SELECT id, ROW_NUMBER() OVER (PARTITION BY cluster_id ORDER BY published_at)::int AS cluster_position
           FROM news
           WHERE cluster_id IS NOT NULL
         )
         SELECT n.id, n.title_ru, n.title_original, n.summary_ru, n.summary_original, n.source, n.url, n.published_at, n.sentiment, n.sentiment_score, n.sentiment_reasoning, n.sentiment_source, n.is_political, n.article_type, n.matched_tags, n.tag_impact, n.source_count, n.all_sources, n.fact_check_status, n.fact_check_result, n.slug,
                n.cluster_id,
                c.size AS cluster_size,
                c.last_seen_at AS cluster_last_seen_at,
                c.last_seen_at > now() - interval '2 hours' AS cluster_growing,
                r.cluster_position,
                CASE WHEN n.cluster_id IS NULL AND n.embedding IS NULL THEN TRUE ELSE FALSE END AS cluster_pending
         FROM news n
         LEFT JOIN clusters c ON c.id = n.cluster_id
         LEFT JOIN ranked r ON r.id = n.id
         WHERE ${where}
         ORDER BY n.published_at DESC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset]
      );
      articles = result.rows;
    }

    // ТЗ-161: точные совпадения всегда первыми и всегда помечены.
    for (const a of articles) a.match_type = 'exact';
    // Лексический счётчик до семантических докидов: hasMore — только по
    // лексическим совпадениям, иначе докиды завышают articles.length над total
    // и пагинация молча обрывается (REVIEW-TZ-161_163, нит hasMore).
    const lexicalCount = articles.length;

    // ─── ТЗ-161/ТЗ-213 v3/ТЗ-214/ТЗ-215: семантическая зона (PG-only) ────
    // ТЗ-213 v3: семантика запускается ВСЕГДА (гейт «до лимита страницы»
    // снят) — смысловые результаты самостоятельный раздел выдачи:
    // ФИКСИРОВАННЫЙ блок SEMANTIC_BLOCK_SIZE=20 «лучших», пагинации нет.
    // ТЗ-214: query-вектор ОДИН на запрос — смысловые новости и курсы делят
    // его; второй вызов embedBatch запрещён.
    // SQLite-режим (демо/CI): семантика недоступна — векторы живут только
    // в PostgreSQL; exact-only — осознанный фолбэк, поиск не падает.
    let semantic: { articles: any[]; total: number } | null = null;
    let courses: any[] | null = null;
    let lessons: any[] | null = null;
    if (!USE_SQLITE && q.trim().length >= 4) {
      try {
        const vectors = await withTimeout(embedBatch([q]), SEMANTIC_SEARCH_TIMEOUT_MS);
        const vecLiteral = vectorLiteral(vectors[0]);
        semantic = await semanticNewsSearch(articles, vecLiteral);
        if (SEARCH_COURSES_ENABLED) {
          courses = await searchCoursesByVector(vecLiteral, req.user!.userId); // ТЗ-277: клубные флаги
        }
        // ТЗ-215: уроки делят тот же query-вектор (number[] — косинус считаем
        // в Node, т.к. lesson_embeddings.vector — BYTEA, не pgvector).
        if (SEARCH_LESSONS_ENABLED) {
          lessons = await searchLessonsByVector(vectors[0]);
        }
      } catch (err: any) {
        // ТЗ-161: недоступность/таймаут TEI — молчаливый фолбэк на exact-only.
        console.warn('[News] Semantic search unavailable, exact-only:', err?.message);
      }
    }

    res.json({
      articles,
      total,
      page,
      hasMore: offset + lexicalCount < total,
      semantic,
      courses,
      lessons,
    });
  } catch (err: any) {
    console.error('[News] Search error:', err.message, err.stack?.substring(0, 200));
    // details только в лог — текст внутренней ошибки (SQL и пр.) наружу не отдаём
    res.status(500).json({ error: 'Failed to search news' });
  }
});

/**
 * ТЗ-161: семантический топ-k по эмбеддингу запроса.
 * Без дат-фильтра: покрытие векторами за 90 дней — всего 20,5% (ТЗ-160),
 * дат-окно сделало бы поиск слепым к свежаку. Свежесть учитывается мягким
 * бустом скоринга.
 * ТЗ-213 v3: ФИКСИРОВАННЫЙ блок «20 лучших» (SEMANTIC_BLOCK_SIZE), без
 * пагинации; total — честное число кандидатов kNN top-50 ПОСЛЕ дедупа
 * vs exact (глубже top-50 не смотрим; счётчик pill раздела «По смыслу»).
 * null — кандидатов нет, роут кладёт semantic: null.
 * ТЗ-214: query-вектор приходит готовым (vecLiteral) — вызов embedBatch живёт
 * в роуте и общий с подбором курсов.
 */
async function semanticNewsSearch(
  exactArticles: any[],
  vecLiteral: string,
): Promise<{ articles: any[]; total: number } | null> {
  const candRes = await query(
    `SELECT id, 1 - (embedding <=> $1::vector) AS sim
     FROM news
     WHERE embedding IS NOT NULL
     ORDER BY embedding <=> $1::vector
     LIMIT 50`,
    [vecLiteral],
  );

  const exactIds = new Set(exactArticles.map((a) => a.id));
  const candidates = candRes.rows.filter((r: any) => !exactIds.has(r.id));
  if (candidates.length === 0) return null;

  // ТЗ-99: широкие колонки — тот же набор, что в ILIKE-ветке PG,
  // включая каскадные поля через CTE ranked.
  const wideRes = await query(
    `WITH ranked AS (
       SELECT id, ROW_NUMBER() OVER (PARTITION BY cluster_id ORDER BY published_at)::int AS cluster_position
       FROM news
       WHERE cluster_id IS NOT NULL
     )
     SELECT n.id, n.title_ru, n.title_original, n.summary_ru, n.summary_original, n.source, n.url, n.published_at, n.sentiment, n.sentiment_score, n.sentiment_reasoning, n.sentiment_source, n.is_political, n.article_type, n.matched_tags, n.tag_impact, n.source_count, n.all_sources, n.fact_check_status, n.fact_check_result, n.slug,
            n.cluster_id,
            c.size AS cluster_size,
            c.last_seen_at AS cluster_last_seen_at,
            c.last_seen_at > now() - interval '2 hours' AS cluster_growing,
            r.cluster_position,
            CASE WHEN n.cluster_id IS NULL AND n.embedding IS NULL THEN TRUE ELSE FALSE END AS cluster_pending
     FROM news n
     LEFT JOIN clusters c ON c.id = n.cluster_id
     LEFT JOIN ranked r ON r.id = n.id
     WHERE n.id = ANY($1::uuid[])`,
    [candidates.map((c: any) => c.id)],
  );

  const simById = new Map(candidates.map((c: any) => [c.id, Number(c.sim)]));
  const nowMs = Date.now();
  const DAY_MS = 24 * 60 * 60 * 1000;

  // ТЗ-161: буст свежести — стартовые константы v1,
  // подбираются по реальному использованию.
  const ranked = wideRes.rows
    .map((article: any) => {
      const sim = simById.get(article.id) ?? 0;
      const ageMs = nowMs - new Date(article.published_at).getTime();
      const boost = ageMs <= 14 * DAY_MS ? 0.10 : ageMs <= 90 * DAY_MS ? 0.05 : 0;
      return { article, similarity: sim, score: sim + boost };
    })
    .sort((a, b) => b.score - a.score);

  // ТЗ-213 v3: без пагинации — срез лучших SEMANTIC_BLOCK_SIZE целиком.
  return {
    articles: ranked.slice(0, SEMANTIC_BLOCK_SIZE).map(({ article, similarity }) => {
      article.match_type = 'semantic';
      article.similarity = Math.round(similarity * 10000) / 10000;
      return article;
    }),
    total: ranked.length,
  };
}

// ТЗ-214: подбор курсов по смыслу для раздела «Курсы по теме» — тот же
// query-вектор, что и у смысловых новостей (второй вызов TEI запрещён).
// SELECT — по образцу витрины education.ts (поля под CourseCard). Полный
// перебор дёшев (курсов десятки, индекс не нужен — прецедент embeddings.md:91).
// Фильтры: published + не удалён + public + эмбеддинг есть — иначе hidden/
// draft курсы утекают в публичную выдачу (анти-энумерация, как в графе знаний).
async function searchCoursesByVector(vecLiteral: string, userId: string): Promise<any[] | null> {
  const res = await query(
    `SELECT c.id, c.slug, c.title, c.cover_url, c.type, c.size, c.price, c.badges,
            cc.id AS category_id, cc.name AS category_name,
            (SELECT title_ru FROM news n WHERE n.id = c.source_news_id) AS source_title,
            (SELECT COUNT(*) FROM course_lessons cl WHERE cl.course_id = c.id)::int AS lessons_count,
            (SELECT COALESCE(SUM(cl2.duration_min), 0) FROM course_lessons cl2 WHERE cl2.course_id = c.id)::int AS total_minutes,
            (SELECT COUNT(*) FROM course_enrollments ce WHERE ce.course_id = c.id)::int AS students_count,
            1 - (c.embedding <=> $1::vector) AS similarity
     FROM courses c
     LEFT JOIN course_categories cc ON cc.id = c.category_id
     WHERE c.status = 'published' AND c.deleted_at IS NULL
       AND c.visibility = 'public' AND c.embedding IS NOT NULL
     ORDER BY c.embedding <=> $1::vector
     LIMIT 50`,
    [vecLiteral],
  );
  // Топ-6 СРЕДИ прошедших порог (критерий 6 ТЗ-214): сначала фильтр по
  // similarity, потом slice — не наоборот.
  const matched = res.rows
    .map((r: any) => ({ ...r, similarity: Math.round(Number(r.similarity) * 10000) / 10000 }))
    .filter((r: any) => r.similarity >= COURSE_SEARCH_MIN_SIM)
    .slice(0, 6)
    .map(({ category_id, category_name, ...r }: any) => ({
      ...r,
      category: category_id ? { id: category_id, name: category_name } : null,
    }));
  if (matched.length === 0) return null;

  // ТЗ-277: паритет карточки с витриной — плашка «Клуб» и «Открыто по клубу» для клубника
  const ids = matched.map((r: any) => r.id);
  const [clubSet, clubUnlocked] = await Promise.all([
    loadClubFlags(ids),
    hasActiveClubSubscription(userId),
  ]);
  return matched.map((r: any) => ({
    ...r,
    price: Number(r.price),
    in_club: clubSet.has(r.id),
    club_unlocked: clubUnlocked && clubSet.has(r.id),
  }));
}

// ТЗ-215: подбор уроков по смыслу для раздела «Уроки по теме» — тот же
// query-вектор (number[]), что и у смысловых новостей/курсов. В отличие от
// courses, уроки хранят векторы как BYTEA (lms_v8, пакетный KG-контур) —
// pgvector `<=>` недоступен, косинус считаем в Node через публичные хелперы
// knowledgeGraph.ts. Полный перебор дёшев (уроков десятки). Фильтры — как у
// курсов ТЗ-214 (published + public + не удалён): иначе hidden/draft курсы
// утекают в публичную выдачу (анти-энумерация). Колонки visibility у
// course_lessons НЕТ (схема: is_free_preview/unlock_after_days) — фильтровать
// «скрытые уроки» нечем (ТЗ-215 v1.2).
// Клик на фронте ведёт на страницу КУРСА — гейт урока не обходим (ТЗ-215 п.1).
async function searchLessonsByVector(queryVector: number[]): Promise<any[] | null> {
  const res = await query(
    `SELECT le.lesson_id, le.vector, cl.title AS lesson_title, cl.duration_min,
            c.slug AS course_slug, c.title AS course_title, c.cover_url
     FROM lesson_embeddings le
     JOIN course_lessons cl ON cl.id = le.lesson_id
     JOIN courses c ON c.id = cl.course_id
     WHERE c.status = 'published' AND c.deleted_at IS NULL
       AND c.visibility = 'public'`,
    [],
  );
  const matched = res.rows
    .map((r: any) => {
      const v = bufferToVector(r.vector);
      if (!v) return null;
      return {
        lesson_id: r.lesson_id,
        title: r.lesson_title,
        course_slug: r.course_slug,
        course_title: r.course_title,
        duration_min: r.duration_min,
        cover_url: r.cover_url,
        similarity: Math.round(cosine(v, queryVector) * 10000) / 10000,
      };
    })
    .filter((r: any) => r !== null && r.similarity >= LESSON_SEARCH_MIN_SIM)
    .sort((a: any, b: any) => b.similarity - a.similarity)
    .slice(0, 4);
  return matched.length > 0 ? matched : null;
}

// ТЗ-161: гонка с таймаутом — внутренний fetch embedBatch продолжит фоном,
// результат отбрасывается, роут отдаёт exact-only.
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`semantic embed timeout ${ms}ms`)), ms);
    p.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); },
    );
  });
}

function vectorLiteral(v: number[]): string {
  return `[${v.join(',')}]`;
}

// Escape LIKE wildcards to treat user input as literal text
function escapeLikePattern(q: string): string {
  return q.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

// ═══════════════════════════════════════════════════════════════════════════
// GET /api/news/by-slug/:slugOrId — загрузка новости по slug (fallback по id)
// ═══════════════════════════════════════════════════════════════════════════
router.get('/by-slug/:slugOrId', async (req: AuthRequest, res) => {
  try {
    const { slugOrId } = req.params;
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const isUuid = uuidRegex.test(slugOrId);

    const result = await query(
      `SELECT
        id, title_ru, summary_ru, title_original, summary_original, lang_original,
        source, source_id, url, published_at, fetched_at,
        sentiment, sentiment_score, sentiment_reasoning, sentiment_source,
        matched_tags, tag_impact, is_political, article_type,
        source_count, all_sources, fact_check_status, fact_check_result, slug
      FROM news
      WHERE slug = $1 ${isUuid ? 'OR id = $1::uuid' : ''}`,
      [slugOrId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'News not found' });
    }

    // ТЗ-100 Задача 2: прикреплённые курсы из news_course_links (до 3,
    // только published + не удалённые + public — hidden не прикрепляются, v9).
    // Существующие поля ответа НЕ меняются — только добавляем attached_courses.
    const newsRow = result.rows[0];
    try {
      const coursesR = await query(
        `SELECT c.id, c.slug, c.title, c.type, c.price, c.cover_url, c.badges, c.size
         FROM news_course_links l
         JOIN courses c ON c.id = l.course_id
         WHERE l.news_id = $1
           AND c.status = 'published' AND c.deleted_at IS NULL AND c.visibility = 'public'
         ORDER BY l.position ASC
         LIMIT 3`,
        [newsRow.id],
      );
      newsRow.attached_courses = coursesR.rows.map((c: any) => ({
        id: c.id,
        slug: c.slug,
        title: c.title,
        type: c.type,
        price: Number(c.price),
        cover_url: c.cover_url,
        badges: typeof c.badges === 'string' ? JSON.parse(c.badges || '[]') : (c.badges || []),
        size: c.size,
      }));
    } catch (e: any) {
      console.warn('[News] attached_courses lookup failed:', e?.message);
      newsRow.attached_courses = [];
    }

    res.json(newsRow);
  } catch (err: any) {
    console.error('[News] By slug error:', err.message);
    res.status(500).json({ error: 'Failed to fetch news' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// GET /api/news/by-slug/:slugOrId/tag-enrichments
// ═══════════════════════════════════════════════════════════════════════════
router.get('/by-slug/:slugOrId/tag-enrichments', async (req: AuthRequest, res) => {
  try {
    const { slugOrId } = req.params;
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const isUuid = uuidRegex.test(slugOrId);

    const newsResult = await query(
      `SELECT id, matched_tags, tag_impact FROM news WHERE slug = $1 ${isUuid ? 'OR id = $1::uuid' : ''}`,
      [slugOrId]
    );

    if (newsResult.rows.length === 0) {
      return res.status(404).json({ error: 'News not found' });
    }

    const matchedTags = newsResult.rows[0].matched_tags || [];
    const tagImpact = newsResult.rows[0].tag_impact || [];
    const allTagIds = new Set<string>(matchedTags);
    tagImpact.forEach((ti: any) => { if (ti.tag) allTagIds.add(ti.tag); });

    if (allTagIds.size === 0) {
      return res.json({ tags: [] });
    }

    const enrichResult = await query(
      `SELECT tag_id, tag_name, enriched_data
       FROM user_defined_tags
       WHERE tag_id = ANY($1::text[])`,
      [Array.from(allTagIds)]
    );

    const result = enrichResult.rows.map((row: any) => {
      const ed = row.enriched_data || {};
      return {
        tag_id: row.tag_id,
        tag_name: row.tag_name,
        ticker: ed.ticker || null,
        website: ed.website || null,
        description_ru: ed.description_ru || ed.description || null,
        key_products: ed.key_products || [],
        synonyms_en: ed.synonyms_en || [],
        synonyms_ru: ed.synonyms_ru || [],
        related_entities: ed.related_entities || [],
      };
    });

    res.json({ tags: result });
  } catch (err: any) {
    console.error('[TagEnrichments] By slug error:', err.message);
    res.status(500).json({ error: 'Failed to fetch tag enrichments' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// GET /api/news/:id/materials — «Материалы по теме» для модалки новости
// (ТЗ-229, Задача 3.1). Публичный: новость публична через /by-slug, материалы —
// безликий публичный контент витрины (фильтры published+public — в сервисе).
// Путь двухсегментный, конфликта с /:id нет; держим рядом с /by-slug.
// Флаг OFF → 404 (паттерн education.ts:2282). Без эмбеддинга →
// { lessons: null, courses: null } — фронт скрывает блок (прецедент молчаливого
// фолбэка news.ts:686-689). SQLite-режим: сервис отдаёт пустые коллекции.
// ═══════════════════════════════════════════════════════════════════════════
router.get('/:id/materials', async (req: AuthRequest, res) => {
  try {
    if (!NEWS_MATERIALS_ENABLED) return res.status(404).json({ error: 'Not found' });

    const newsId = req.params.id;
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRegex.test(newsId)) return res.status(404).json({ error: 'Not found' });

    const newsResult = await query(
      `SELECT embedding::text AS emb_text FROM news WHERE id = $1`,
      [newsId],
    );
    if (newsResult.rows.length === 0) return res.status(404).json({ error: 'News not found' });

    const newsVec = parseVectorText(newsResult.rows[0].emb_text);
    if (!newsVec) return res.json({ lessons: null, courses: null });

    const { lessons, courses } = await materialsForVector(newsVec);
    res.json({ lessons, courses });
  } catch (err: any) {
    console.error('[NewsMaterials] materials error:', err.message);
    res.status(500).json({ error: 'Failed to fetch materials' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// GET /api/news/:id/tag-enrichments — enriched data для всех тегов новости
// ═══════════════════════════════════════════════════════════════════════════
// ⚠️ ДОЛЖЕН идти ДО /:id — иначе Express сопоставит "123/tag-enrichments"
//    с /:id (id = "123/tag-enrichments") → 400 Invalid UUID
// ═══════════════════════════════════════════════════════════════════════════
router.get('/:id/tag-enrichments', async (req: AuthRequest, res) => {
  try {
    const newsId = req.params.id;

    // Валидация UUID
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRegex.test(newsId)) {
      return res.status(400).json({ error: 'Invalid news ID format' });
    }

    // Получаем matched_tags новости
    const newsResult = await query(
      `SELECT matched_tags, tag_impact FROM news WHERE id = $1`,
      [newsId]
    );

    if (newsResult.rows.length === 0) {
      return res.status(404).json({ error: 'News not found' });
    }

    const matchedTags = newsResult.rows[0].matched_tags || [];
    const tagImpact = newsResult.rows[0].tag_impact || [];

    // Собираем ВСЕ tag_id: из matched_tags + из tag_impact
    const allTagIds = new Set<string>(matchedTags);
    tagImpact.forEach((ti: any) => { if (ti.tag) allTagIds.add(ti.tag); });

    if (allTagIds.size === 0) {
      return res.json({ tags: [] });
    }

    // Получаем enriched_data для каждого тега
    const enrichResult = await query(
      `SELECT tag_id, tag_name, enriched_data
       FROM user_defined_tags
       WHERE tag_id = ANY($1::text[])`,
      [Array.from(allTagIds)]
    );

    const result = enrichResult.rows.map((row: any) => {
      const ed = row.enriched_data || {};
      return {
        tag_id: row.tag_id,
        tag_name: row.tag_name,
        ticker: ed.ticker || null,
        website: ed.website || null,
        description_ru: ed.description_ru || ed.description || null,
        key_products: ed.key_products || [],
        synonyms_en: ed.synonyms_en || [],
        synonyms_ru: ed.synonyms_ru || [],
        related_entities: ed.related_entities || [],
      };
    });

    res.json({ tags: result });
  } catch (err: any) {
    console.error('[TagEnrichments] Error:', err.message);
    res.status(500).json({ error: 'Failed to fetch tag enrichments' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// GET /api/news/:id — детальная карточка новости
// ═══════════════════════════════════════════════════════════════════════════
router.get('/:id', async (req: AuthRequest, res) => {
  try {
    const newsId = req.params.id;

    // Валидация UUID
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRegex.test(newsId)) {
      return res.status(400).json({ error: 'Invalid news ID format' });
    }

    const result = await query(
      `SELECT 
        id, title_ru, summary_ru, title_original, summary_original, lang_original,
        source, source_id, url, published_at, fetched_at,
        sentiment, sentiment_score, sentiment_reasoning, sentiment_source,
        matched_tags, tag_impact, is_political, article_type,
        source_count, all_sources, fact_check_status, fact_check_result, slug
      FROM news
      WHERE id = $1`,
      [newsId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'News not found' });
    }

    res.json(result.rows[0]);
  } catch (err: any) {
    console.error('[News] Get by ID error:', err.message);
    res.status(500).json({ error: 'Failed to fetch news' });
  }
});

export default router;
