/**
 * =============================================================================
 * PULSE — LMS «Образование»: публичный API (ТЗ-100 Задача 2 — минимальный контур)
 * =============================================================================
 *
 * Auth: optionalAuth (JWT «мягкий» парсер, как NewsFeed) на публичных эндпоинтах;
 * authMiddleware — только там, где «да» (complete, my). Ошибки {error: string}.
 *
 * Кэш витрины: getCached() из services/education/cache (TTL 5 мин, ключи
 * 'education:'), инвалидация — любой мутацией adminEducation. Персональные
 * поля (my_enrollment, progress, locked_by_drip) НЕ кэшируются — дочисляются
 * после чтения кэша (риск «Кэш × персонализация» ТЗ-100 v5).
 */

import { Router, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import multer from 'multer';
import fileType from 'file-type';
import crypto from 'crypto';
import axios from 'axios';

import { query } from '../config/db';
import { AuthRequest, authMiddleware } from '../middleware/auth';
import { optionalAuth } from '../middleware/optionalAuth';
import { checkRateLimit, lmsCalendarMatchLimiter, lmsFreeDownloadLimiter, lmsSubmissionLimiter, ogRenderLimiter } from '../middleware/rateLimit'; // ТЗ-205 ogRenderLimiter
import { getActivePlans, getUserSubscription, parseDbJson } from '../services/subscription';
import { getCached } from '../services/education/cache';
import { loadClubFlags, hasActiveClubSubscription, CLUB_PLAN_ID } from '../services/education/club'; // ТЗ-277
import { getGraphCached, invalidateGraphCache } from '../services/education/knowledgeGraph'; // ТЗ-107 v3: кэш графа
import { isEducationGraphEnabled } from '../config/knowledgeGraph'; // ТЗ-107 v3: фичефлаг графа
import { isEducationMatchEnabled } from '../services/education/match'; // ТЗ-103 Задача 6: фичефлаг мэтчинга
import { NEWS_MATERIALS_ENABLED } from '../config/newsMaterials'; // ТЗ-230: auto-ветка today-блока
import { hlLimiter } from '../middleware/rateLimit'; // ТЗ-237
import {
  listHighlights,
  createHighlight,
  updateHighlightNote,
  deleteHighlight,
  getOwnedShareToken,
  createQuoteShare,
  resolveShareToken,
  getReviewToday,
  markReviewSeen,
  listExpansionHighlights,
} from '../services/education/highlights'; // ТЗ-237, ТЗ-264
// ТЗ-259 «Детальнее»: общий ИИ-слой раскрытия выделенных фрагментов
import {
  normalizeFragment, findExpansionByHash, createExpansion, getExpansionById,
  bumpRequestsCount, requeueFailedExpansion, hasActiveExpansionRequest,
  listLessonExpansions, mapExpansion, canTrackOpen, trackExpansionOpen,
  notifyExpansionReported, deleteChildExpansions,
} from '../services/education/expansions';
import { loadCoursesMatrix, rankCourses, parseVectorText } from '../services/education/newsMaterials'; // ТЗ-230
import {
  courseTagIds,
  getCalMatchCached,
  matchCoursesToEvent,
  matchEventsToCourse,
} from '../services/education/calendarMatch'; // ТЗ-103 v2 Задача 7
import { getMskDateString, addDays } from '../services/calendar'; // бизнес-дата МСК, как у календаря
import { subscriptionTenureDays } from '../services/education/subscriptionTenure';
import { logIdorBlocked, ensureEnrollment } from '../services/education/access';
import { logUserEvent } from '../services/activityLog';
import { enqueueScan } from '../services/education/virusScan';
import { putBufferQuarantine, signedUrl, StorageError } from '../services/storage/driver';
import { sanitizeLessonHtml } from '../services/education/contentHtml'; // ТЗ-108: description — HTML, санитизируем и на отдаче (legacy-строки)
import { decodeUploadName } from '../utils/filename'; // ТЗ-170: originalname приходит в Latin-1

const JWT_SECRET: string = process.env.JWT_SECRET!;
const router = Router();

function h(fn: (req: AuthRequest, res: Response) => Promise<any>) {
  return (req: Request, res: Response) => {
    fn(req as AuthRequest, res).catch((err: any) => {
      console.error('[Education] handler error:', err?.message || err);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Internal server error' });
      }
    });
  };
}

function fail(res: Response, status: number, message: string): void {
  res.status(status).json({ error: message });
}

// id LMS — uuid (uuid-ossp). Невалидный формат до запроса не пускаем: иначе PG
// бросит «invalid input syntax for type uuid» → 500 вместо честного 404.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuid(v: string): boolean {
  return UUID_RE.test(v);
}

function boolDb(v: any): boolean {
  return v === true || v === 1;
}

/** is_admin пользователя (один запрос на обработчик, только если залогинен). */
async function isAdminUser(userId: string | undefined): Promise<boolean> {
  if (!userId) return false;
  const r = await query(`SELECT is_admin FROM users WHERE id = $1`, [userId]);
  return r.rows.length > 0 && boolDb(r.rows[0].is_admin);
}

interface PublicCourse {
  id: string;
  slug: string;
  title: string;
  type: string;
  size: string;
  price: number;
  badges: string[];
  cover_url: string | null;
  category: { id: string; name: string } | null;
  tags: { id: string; label: string }[];
  lessons_count: number;
  author: string;
  source: { type: string; id: string; title: string | null } | null;
  is_expired: boolean;
  created_at: string;
  // ТЗ-131: поля карточки витрины по мокапу (безликие — входят в кэш каталога).
  total_minutes: number;
  students_count: number;
  visibility: string; // 'public' | 'hidden' — для пилюли «Скрытый курс» (mine-выборка)
  tariff_name: string | null; // самый дешёвый активный тариф, включающий курс
  in_club: boolean; // ТЗ-277: входит в активный клубный план 'club' (безликий, входит в кэш)
}

function isExpiredCourse(row: any, now: number): boolean {
  if (row.type === 'situational' && row.source_type !== null && row.source_news_id === null) {
    return true; // источник умер (ON DELETE SET NULL) — актуальности нет (v12)
  }
  if (row.relevant_until) {
    const until = new Date(row.relevant_until).getTime();
    return Number.isFinite(until) && until <= now;
  }
  return false;
}

/** Загрузить теги курсов списком (один запрос на набор id). */
async function loadCourseTags(courseIds: string[]): Promise<Map<string, { id: string; label: string }[]>> {
  const map = new Map<string, { id: string; label: string }[]>();
  if (courseIds.length === 0) return map;
  if (process.env.USE_SQLITE === 'true') {
    const ph = courseIds.map((_, i) => `$${i + 1}`).join(',');
    const rows = await query(
      `SELECT ct.course_id, ct.tag_id, udt.tag_name
       FROM course_tags ct LEFT JOIN user_defined_tags udt ON udt.tag_id = ct.tag_id
       WHERE ct.course_id IN (${ph})`,
      courseIds,
    );
    for (const r of rows.rows) {
      if (!map.has(r.course_id)) map.set(r.course_id, []);
      map.get(r.course_id)!.push({ id: r.tag_id, label: r.tag_name || r.tag_id });
    }
    return map;
  }
  const rows = await query(
    `SELECT ct.course_id, ct.tag_id, udt.tag_name
     FROM course_tags ct LEFT JOIN user_defined_tags udt ON udt.tag_id = ct.tag_id
     WHERE ct.course_id = ANY($1)`,
    [courseIds],
  );
  for (const r of rows.rows) {
    if (!map.has(r.course_id)) map.set(r.course_id, []);
    map.get(r.course_id)!.push({ id: r.tag_id, label: r.tag_name || r.tag_id });
  }
  return map;
}

/** Теги курса по фильтру topic (AND-логика с filter/category). */
async function courseIdsByTopic(topic: string): Promise<Set<string> | null> {
  const rows = await query(
    `SELECT course_id FROM course_tags WHERE tag_id = $1`,
    [topic],
  );
  if (rows.rows.length === 0) return new Set(); // темы нет → пустой результат, НЕ 400
  return new Set(rows.rows.map((r: any) => r.course_id));
}

function toPublicCourse(row: any, tags: { id: string; label: string }[], now: number, tariffName: string | null = null, inClub = false): PublicCourse {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    type: row.type,
    size: row.size,
    price: Number(row.price),
    badges: parseDbJson<string[]>(row.badges) || [],
    cover_url: row.cover_url,
    category: row.category_id
      ? { id: row.category_id, name: row.category_name }
      : null,
    tags,
    lessons_count: Number(row.lessons_count),
    author: row.author,
    source: row.source_type === 'news' && row.source_news_id
      ? { type: 'news', id: row.source_news_id, title: row.source_title ?? null }
      : null,
    is_expired: isExpiredCourse(row, now),
    created_at: row.created_at,
    // ТЗ-131: мета карточки витрины (агрегаты из SELECT, tariff_name — ниже).
    total_minutes: Number(row.total_minutes) || 0,
    students_count: Number(row.students_count) || 0,
    visibility: row.visibility ?? 'public',
    tariff_name: tariffName,
    in_club: inClub,
  };
}

/** ТЗ-131: имя самого дешёвого активного тарифа на курс — для пилюли
 *  «или от тарифа …» на карточке витрины. Кросс-диалектно (SQLite/PG). */
async function loadCheapestTariffNames(courseIds: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (courseIds.length === 0) return map;
  const activePlans = await getActivePlans();
  const activeIds = new Set(activePlans.map((p: any) => p.id));
  const planName = new Map(activePlans.map((p: any) => [p.id, p.name]));
  const planPrice = new Map(activePlans.map((p: any) => [p.id, Number(p.price)]));
  let tRows: { course_id: string; plan_id: string }[];
  if (process.env.USE_SQLITE === 'true') {
    const ph = courseIds.map((_, i) => `$${i + 1}`).join(',');
    tRows = (await query(
      `SELECT course_id, plan_id FROM course_tariffs WHERE course_id IN (${ph})`,
      courseIds,
    )).rows;
  } else {
    tRows = (await query(
      `SELECT course_id, plan_id FROM course_tariffs WHERE course_id = ANY($1)`,
      [courseIds],
    )).rows;
  }
  const best = new Map<string, { name: string; price: number }>();
  for (const r of tRows) {
    if (!activeIds.has(r.plan_id)) continue; // только активные планы (как на странице курса)
    const price = planPrice.get(r.plan_id) ?? 0;
    const cur = best.get(r.course_id);
    if (!cur || price < cur.price) {
      best.set(r.course_id, { name: planName.get(r.plan_id) ?? r.plan_id, price });
    }
  }
  for (const [id, v] of best) map.set(id, v.name);
  return map;
}

// ═══════════════════════════════════════════════════════════════════════════
// GET /api/education/courses — витрина (ТЗ-100 критерии 3, 16-19)
// ═══════════════════════════════════════════════════════════════════════════
router.get('/courses', optionalAuth, h(async (req, res) => {
  const filter = String(req.query.filter || 'all');
  if (!['all', 'free', 'paid', 'hot', 'club', 'mine'].includes(filter)) {
    return fail(res, 400, "filter — только all|free|paid|hot|club|mine");
  }
  const topic = String(req.query.topic || '').trim();
  const category = String(req.query.category || '').trim();
  const userId = req.user?.userId;

  if (filter === 'mine' && !userId) {
    return fail(res, 401, 'Authentication required'); // «Мои курсы» — только с JWT
  }

  const cacheKey = `catalog:${filter}:${topic}:${category}`;

  const produce = async () => {
    const now = Date.now();
    const params: any[] = [];
    let where: string;

    if (filter === 'mine') {
      // Персональная выборка: visibility НЕ фильтруем (v9 п.3) — свой
      // скрытый курс записанный видит наравне с остальными. deleted — скрыт.
      params.push(userId);
      where = `c.deleted_at IS NULL
               AND c.id IN (SELECT course_id FROM course_enrollments WHERE user_id = $1)`;
    } else {
      // Публичный контур: published + не удалён + НЕ hidden (v9 п.1)
      let priceClause = '';
      if (filter === 'free') priceClause = 'AND c.price = 0';
      if (filter === 'paid') priceClause = 'AND c.price > 0';
      let typeClause = '';
      if (filter === 'hot') {
        // hot: situational с живым источником. Актуальность relevant_until
        // проверяется в JS (is_expired) — строковое сравнение дат в SQLite
        // ненадёжно, а лишние строки полка отсечёт сама.
        typeClause = `AND c.type = 'situational'
          AND NOT (c.source_type IS NOT NULL AND c.source_news_id IS NULL)`;
      }
      params.push(category);
      // ТЗ-277: фильтр «Клуб» — курсы с привязкой к активному плану 'club' (любая цена)
      let clubClause = '';
      if (filter === 'club') {
        params.push(CLUB_PLAN_ID);
        clubClause = `AND EXISTS (
          SELECT 1 FROM course_tariffs t
          JOIN subscription_plans sp ON sp.id = t.plan_id
          WHERE t.course_id = c.id AND sp.id = $2 AND sp.is_active = TRUE AND sp.deleted_at IS NULL
        )`;
      }
      where = `c.status = 'published' AND c.deleted_at IS NULL AND c.visibility = 'public'
               AND ($1 = '' OR c.category_id = $1)
               ${priceClause} ${typeClause} ${clubClause}`;
    }

    const rows = await query(
      `SELECT c.*, cc.name AS category_name,
         (SELECT COUNT(*) FROM course_lessons cl WHERE cl.course_id = c.id) AS lessons_count,
         (SELECT COALESCE(SUM(cl2.duration_min), 0) FROM course_lessons cl2 WHERE cl2.course_id = c.id) AS total_minutes,
         (SELECT COUNT(*) FROM course_enrollments ce WHERE ce.course_id = c.id) AS students_count,
         (SELECT title_ru FROM news n WHERE n.id = c.source_news_id) AS source_title
       FROM courses c
       LEFT JOIN course_categories cc ON cc.id = c.category_id
       WHERE ${where}
       ORDER BY c.created_at DESC
       LIMIT 200`,
      params,
    );

    let list = rows.rows;
    if (topic) {
      const topicIds = await courseIdsByTopic(topic);
      list = list.filter((r: any) => topicIds?.has(r.id));
    }

    const ids = list.map((r: any) => r.id);
    const tagMap = await loadCourseTags(ids);
    const tariffMap = await loadCheapestTariffNames(ids);
    const clubSet = await loadClubFlags(ids); // ТЗ-277
    const courses = list.map((r: any) =>
      toPublicCourse(r, tagMap.get(r.id) || [], now, tariffMap.get(r.id) ?? null, clubSet.has(r.id)),
    );

    if (filter === 'mine') {
      return { shelves: { hot: [], recommended: [], fresh: [] }, catalog: courses };
    }

    // Полки: hot — situational (уже отфильтровано для filter=hot),
    // recommended/fresh — ручные бейджи; catalog — остальные.
    const hot: PublicCourse[] = [];
    const recommended: PublicCourse[] = [];
    const fresh: PublicCourse[] = [];
    const inShelf = new Set<string>();
    for (const c of courses) {
      if (c.type === 'situational' && !c.is_expired) {
        if (hot.length < 10) { hot.push(c); inShelf.add(c.id); continue; }
      }
      if (c.badges.includes('recommended')) { recommended.push(c); inShelf.add(c.id); continue; }
      if (c.badges.includes('new')) { fresh.push(c); inShelf.add(c.id); continue; }
    }
    const catalog = courses.filter((c: PublicCourse) => !inShelf.has(c.id));
    return { shelves: { hot, recommended, fresh }, catalog };
  };

  // Кэш ТОЛЬКО безликого каталога; персональное (filter=mine) — без кэша
  const result = filter === 'mine'
    ? await produce()
    : await getCached(cacheKey, produce);

  // Персональное дочисление ПОСЛЕ чтения кэша (не входит в кэш):
  // my_enrollment — есть ли запись пользователя на курс.
  if (userId) {
    const enrollR = await query(
      `SELECT course_id, source FROM course_enrollments WHERE user_id = $1`,
      [userId],
    );
    const enrollMap = new Map(enrollR.rows.map((r: any) => [r.course_id, r.source]));
    // ТЗ-277: персональный флаг «Открыто по клубу» — только активному клубнику на клубном курсе
    const clubUnlocked = await hasActiveClubSubscription(userId);
    const mark = (c: PublicCourse) => ({
      ...c,
      my_enrollment: enrollMap.has(c.id),
      enrollment_source: enrollMap.get(c.id) ?? null,
      club_unlocked: clubUnlocked && c.in_club,
    });
    // Не мутируем объект из getCached: иначе персональные club_unlocked/my_enrollment
    // оставались бы в кэше и утекали гостю следующего запроса (ТЗ-277).
    return res.json({
      shelves: {
        hot: result.shelves.hot.map(mark),
        recommended: result.shelves.recommended.map(mark),
        fresh: result.shelves.fresh.map(mark),
      },
      catalog: result.catalog.map(mark),
    });
  }

  res.json(result);
}));

// ═══════════════════════════════════════════════════════════════════════════
// GET /api/education/categories — пилюли витрины (ТЗ-100 v10; анти-энумерация)
// ═══════════════════════════════════════════════════════════════════════════
router.get('/categories', h(async (_req, res) => {
  const result = await getCached('categories', async () => {
    const rows = await query(
      `SELECT cc.id, cc.name, cc.position,
         (SELECT COUNT(*) FROM courses c
           WHERE c.category_id = cc.id AND c.status = 'published'
             AND c.deleted_at IS NULL AND c.visibility = 'public') AS courses_count
       FROM course_categories cc
       ORDER BY cc.position ASC`,
      [],
    );
    // Категории с courses_count = 0 отдаём тоже (админ готовит раздел заранее)
    return rows.rows.map((r: any) => ({
      id: r.id, name: r.name, position: r.position, courses_count: Number(r.courses_count),
    }));
  });
  res.json(result);
}));

// ═══════════════════════════════════════════════════════════════════════════
// GET /api/education/courses/:slug — титульная (ТЗ-100 v4/v9/v13; критерии 9, 16-21)
// ═══════════════════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-205: GET /api/education/og/:slug — runtime OG-рендер карточки курса для
// краулеров мессенджеров (Telegram/WhatsApp/…). Caddy по User-Agent реврайтит
// сюда /education/<slug>. Зеркалит контроль доступа /courses/:slug: draft/
// archived и visibility='hidden' (для анонима) → 404 — без noindex-меты, иначе
// утёк бы заголовок скрытого курса в мессенджер. Build-time пререндер (ТЗ-140)
// остаётся основным каналом для поисковиков.
// ═══════════════════════════════════════════════════════════════════════════
router.get('/og/:slug', h(async (req, res) => {
  if (!(await checkRateLimit(req, res, ogRenderLimiter))) return; // 429 отправлен
  try {
    const slug = String(req.params.slug || '');
    const r = await query(
      `SELECT c.slug, c.title, c.description, c.cover_url, c.status, c.visibility
       FROM courses c WHERE c.slug = $1 AND c.deleted_at IS NULL`,
      [slug]
    );
    const c = r.rows[0];
    // зеркало /courses/:slug: не опубликован или скрытый (анонимный краулер) → 404
    if (!c || c.status !== 'published' || c.visibility === 'hidden') {
      return res.status(404).send('Not found');
    }

    const { courseTitle, metaDescription, canonicalCourse, absoluteUrl, escapeHtml, ogImageFromCover } = await import('../utils/ogMeta');
    const canonical = canonicalCourse(c.slug);
    const title = escapeHtml(courseTitle(c.title));
    const desc = metaDescription(c.description);
    // ТЗ-205.1: webp-обложки → jpeg-производная 1200×630 (Telegram/X не берут webp)
    const ogImageRel = ogImageFromCover(c.cover_url);
    const image = escapeHtml(absoluteUrl(ogImageRel));
    const isOgJpg = ogImageRel.endsWith('.og.jpg');
    res.set('Cache-Control', 'public, max-age=300');
    res.set('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<title>${title}</title>
${desc ? `<meta name="description" content="${escapeHtml(desc)}">` : ''}
<link rel="canonical" href="${canonical}">
<meta property="og:title" content="${title}">
${desc ? `<meta property="og:description" content="${escapeHtml(desc)}">` : ''}
<meta property="og:type" content="website">
<meta property="og:url" content="${canonical}">
<meta property="og:image" content="${image}">
<meta property="og:image:secure_url" content="${image}">
${isOgJpg ? `<meta property="og:image:type" content="image/jpeg">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
` : ''}<meta property="og:image:alt" content="${title}">
<meta property="og:site_name" content="PULSE">
<meta property="og:locale" content="ru_RU">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${title}">
${desc ? `<meta name="twitter:description" content="${escapeHtml(desc)}">` : ''}
<meta name="twitter:image" content="${image}">
</head>
<body>
<script>location.replace(${JSON.stringify(canonical)})</script>
</body>
</html>`);
  } catch (err: any) {
    console.error('[EducationOG] error:', err.message);
    res.status(500).send('Error');
  }
}));

// ═══════════════════════════════════════════════════════════════════════════
// GET /api/education/courses/:slug
// ═══════════════════════════════════════════════════════════════════════════
router.get('/courses/:slug', optionalAuth, h(async (req, res) => {
  const slug = req.params.slug;
  const userId = req.user?.userId;

  const courseR = await query(
    `SELECT c.*, cc.name AS category_name,
       (SELECT title_ru FROM news n WHERE n.id = c.source_news_id) AS source_title
     FROM courses c
     LEFT JOIN course_categories cc ON cc.id = c.category_id
     WHERE c.slug = $1`,
    [slug],
  );
  if (courseR.rows.length === 0) return fail(res, 404, 'Курс не найден');
  const c = courseR.rows[0];

  if (c.deleted_at) return fail(res, 404, 'Курс не найден'); // soft-deleted невидим нигде

  // Админский preview_token (?preview_token=<JWT>) — единая проверка для
  // draft/archived (статус) и hidden (видимость)
  let previewAdmin = false;
  const previewToken = String(req.query.preview_token || '');
  if (previewToken) {
    try {
      const decoded = jwt.verify(previewToken, JWT_SECRET) as { userId: string };
      previewAdmin = await isAdminUser(decoded.userId);
    } catch {
      previewAdmin = false;
    }
  }

  // Вычисление admin/enrollment поднято ВЫШЕ статус-гейта (ТЗ-233): гейту
  // нужно знать, записан ли юзер, чтобы отдать честный статус вместо 404.
  // Скрытый курс (v9): аноним/без enrollment → 404 (не 403 — факт существования
  // секретного курса не подтверждаем). Админ (is_admin или валидный preview_token) — ок.
  const admin = (await isAdminUser(userId)) || previewAdmin;
  const enrollR = userId
    ? await query(
        `SELECT source, created_at FROM course_enrollments WHERE user_id = $1 AND course_id = $2`,
        [userId, c.id],
      )
    : { rows: [] as any[] };
  const enrollment = enrollR.rows[0] || null;

  // draft/archived (ТЗ-233): админ — preview как раньше; записанный на archived —
  // 200 + archived:true ниже; записанный на draft — честный 409 вместо лживого
  // 404; аноним/не-записанный — прежний 404 (анти-энумерация: факт существования
  // черновика/архива не подтверждаем; 409 раскрывает его только записанному,
  // который и так видит курс в /education/my — осознанный trade-off ТЗ-233).
  if (c.status !== 'published' && !admin) {
    if (c.status === 'archived' && enrollment) {
      // пропускаем ниже — в ответ добавится archived: true
    } else if (enrollment) {
      // Ключ error обязателен: generic-обработчик api.ts читает data.error.
      return res.status(409).json({ code: 'course_not_published', error: 'Курс пока не опубликован', title: c.title });
    } else {
      return fail(res, 404, 'Курс не найден');
    }
  }

  if (c.visibility === 'hidden' && !enrollment && !admin) {
    logIdorBlocked(userId, 'course', c.id);
    return fail(res, 404, 'Курс не найден');
  }

  const lessonsR = await query(
    `SELECT * FROM course_lessons WHERE course_id = $1 ORDER BY position ASC`,
    [c.id],
  );
  // ТЗ-102: публично — ТОЛЬКО approved (pending/rejected UGC не светятся нигде).
  // Редакционные строки после миграции имеют status='approved' по умолчанию.
  // ТЗ-123: на странице курса — ТОЛЬКО курсовые материалы (lesson_id IS NULL);
  // материалы уроков живут в контексте своего урока.
  const materialsR = await query(
    `SELECT m.*, u.username AS submitted_by_username
     FROM course_materials m LEFT JOIN users u ON u.id = m.submitted_by
     WHERE m.course_id = $1 AND m.status = 'approved' AND m.lesson_id IS NULL
     ORDER BY m.position ASC`,
    [c.id],
  );

  // Подписка: живость и tenure для drip (v13; критерии 20-21)
  const subscription = userId ? await getUserSubscription(userId) : null;
  const isSubscriptionEnrollment = enrollment?.source === 'subscription';
  const subscriptionAlive = isSubscriptionEnrollment && !!subscription?.active;
  const subscriptionExpired = isSubscriptionEnrollment && !subscription?.active;
  let tenureDays = 0;
  if (isSubscriptionEnrollment && subscription?.active && c.subscription_unlock_mode === 'drip') {
    tenureDays = await subscriptionTenureDays(userId!);
  }

  // Прогресс записанного + множество пройденных уроков для программы (ТЗ-242).
  // Один запрос к lesson_progress на карточку: считаем и список completed, и прогресс.
  let progress: { completed_lessons: number; total_lessons: number; percent: number } | null = null;
  const completedLessonIds = new Set<string>();
  if (enrollment && userId) {
    const progR = await query(
      `SELECT lp.lesson_id FROM lesson_progress lp
         JOIN course_lessons cl ON cl.id = lp.lesson_id
        WHERE lp.user_id = $1 AND cl.course_id = $2 AND lp.completed_at IS NOT NULL`,
      [userId, c.id],
    );
    for (const r of progR.rows) {
      completedLessonIds.add(String(r.lesson_id));
    }
    const completed = completedLessonIds.size;
    const total = lessonsR.rows.length;
    progress = {
      completed_lessons: completed,
      total_lessons: total,
      percent: total > 0 ? Math.round((completed / total) * 100) : 0,
    };
  }

  // ТЗ-257 Задача 2: наличие блока дел у урока (публичный факт курса —
  // гость/не-записанный видит чип «дело»). Один запрос на курс, кросс-диалектно.
  const lessonIds = lessonsR.rows.map((l: any) => String(l.id));
  const todoCountByLesson = new Map<string, number>();
  if (lessonIds.length > 0) {
    const ph = lessonIds.map((_, i) => `$${i + 1}`).join(',');
    const todoR = await query(
      `SELECT lesson_id,
              ${process.env.USE_SQLITE === 'true' ? 'json_array_length(items)' : 'jsonb_array_length(items)'} AS cnt
         FROM lesson_todo_lists WHERE lesson_id IN (${ph})`,
      lessonIds,
    );
    for (const r of todoR.rows) todoCountByLesson.set(String(r.lesson_id), Number(r.cnt));
  }

  const program = lessonsR.rows.map((l: any) => {
    let lockedByDrip = false;
    let unlockInDays: number | null = null;
    if (
      c.subscription_unlock_mode === 'drip' &&
      isSubscriptionEnrollment &&
      subscription?.active &&
      Number(l.unlock_after_days) > 0
    ) {
      lockedByDrip = tenureDays < Number(l.unlock_after_days);
      unlockInDays = lockedByDrip ? Number(l.unlock_after_days) - tenureDays : null;
    }
    return {
      id: l.id,
      position: l.position,
      title: l.title,
      kind: l.kind,
      duration_min: l.duration_min,
      is_free_preview: boolDb(l.is_free_preview),
      unlock_after_days: l.unlock_after_days,
      locked_by_drip: lockedByDrip,
      unlock_in_days: unlockInDays,
      // ТЗ-257 Задача 2: null/0 — блока дел нет (чип не рисуем)
      todo_count: todoCountByLesson.get(String(l.id)) ?? null,
      // ТЗ-242: флаг пройденности урока (только для записанных; гостям/админам без записи — false).
      completed: userId && enrollment ? completedLessonIds.has(String(l.id)) : false,
    };
  });

  // Ближайшая дата открытия (прогноз «урок N откроется ДД.ММ»)
  let nextUnlockDate: string | null = null;
  if (c.subscription_unlock_mode === 'drip' && isSubscriptionEnrollment && subscription?.active) {
    const lockedLessons = program.filter((p: any) => p.locked_by_drip && p.unlock_in_days !== null);
    if (lockedLessons.length > 0) {
      const minDays = Math.min(...lockedLessons.map((p: any) => p.unlock_in_days));
      nextUnlockDate = new Date(Date.now() + minDays * 24 * 60 * 60 * 1000).toISOString();
    }
  }

  // Материалы (v4): записанному — все; гостю — is_free + счётчик закрытых.
  // origin/submitted_by — ТЗ-102: плашка «предложил @username» для UGC-материалов.
  const allMaterials = materialsR.rows.map((m: any) => ({
    id: m.id, kind: m.kind, title: m.title, is_free: boolDb(m.is_free),
    news_id: m.news_id,
    url: m.kind === 'link' || boolDb(m.is_free) ? m.url : null, // file/news — только через download-эндпоинт
    origin: m.origin || 'editorial',
    submitted_by: m.origin === 'user' && m.submitted_by
      ? { id: m.submitted_by, username: m.submitted_by_username || null }
      : null,
  }));
  const hasFullAccess = !!enrollment || admin;
  const materials = hasFullAccess
    ? allMaterials
    : allMaterials.filter((m: any) => m.is_free);
  const lockedMaterialsCount = hasFullAccess
    ? 0
    : allMaterials.filter((m: any) => !m.is_free).length;

  // included_tariffs — только активные планы (v5)
  const activePlans = await getActivePlans();
  const tariffR = await query(
    `SELECT plan_id FROM course_tariffs WHERE course_id = $1`, [c.id],
  );
  const tariffIds = new Set(tariffR.rows.map((r: any) => r.plan_id));
  const includedTariffs = activePlans
    .filter((p: any) => tariffIds.has(p.id))
    // ТЗ-121: сырые price + billing_frequency — фронт показывает цену «₽/мес»
    // только для monthly-тарифов (помесячную конверсию годовых не считаем:
    // ложная цена хуже её отсутствия)
    .map((p: any) => ({ id: p.id, name: p.name, price: Number(p.price), billing_frequency: p.billing_frequency }));

  const tagsR = await query(
    `SELECT ct.tag_id, udt.tag_name FROM course_tags ct
     LEFT JOIN user_defined_tags udt ON udt.tag_id = ct.tag_id
     WHERE ct.course_id = $1`,
    [c.id],
  );

  const accessViaSubscription = !!(
    subscription?.active &&
    subscription.plan !== 'free' &&
    tariffIds.has(subscription.plan)
  );

  // ТЗ-105 v2: «Входит в программы» — published-программы с этим курсом.
  const pathLinksR = await query(
    `SELECT p.slug, p.title FROM course_path_items i
       JOIN course_paths p ON p.id = i.path_id
      WHERE i.course_id = $1 AND p.status = 'published' AND p.deleted_at IS NULL
      ORDER BY p.created_at DESC`,
    [c.id],
  );

  res.json({
    id: c.id,
    slug: c.slug,
    title: c.title,
    description: sanitizeLessonHtml(String(c.description || '')),
    cover_url: c.cover_url,
    type: c.type,
    size: c.size,
    price: Number(c.price),
    badges: parseDbJson<string[]>(c.badges) || [],
    status: c.status,
    visibility: c.visibility,
    // ТЗ-233: плашка «Курс в архиве» на фронте — только для archived+enrolled
    // (в остальных ответах поле не добавляем)
    ...(c.status === 'archived' && enrollment ? { archived: true } : {}),
    author: c.author,
    category: c.category_id ? { id: c.category_id, name: c.category_name } : null,
    tags: tagsR.rows.map((t: any) => ({ id: t.tag_id, label: t.tag_name || t.tag_id })),
    source: c.source_type === 'news' && c.source_news_id
      ? { type: 'news', id: c.source_news_id, title: c.source_title ?? null }
      : null,
    is_expired: isExpiredCourse(c, Date.now()),
    relevant_until: c.relevant_until,
    included_tariffs: includedTariffs,
    subscription_unlock_mode: c.subscription_unlock_mode,
    subscription_expired_for_course: subscriptionExpired,
    access_via_subscription: accessViaSubscription,
    tenure_days: isSubscriptionEnrollment && subscription?.active ? tenureDays : null,
    next_unlock_date: nextUnlockDate,
    my_enrollment: enrollment
      ? { source: enrollment.source, created_at: enrollment.created_at }
      : null,
    // ТЗ-171: «гость-админ» (админ без enrollment в превью) — витрина показывает
    // все материалы. Только витринный флаг, на гейты уроков/drip не влияет
    // (у них свои admin-обходы). Записанный админ — false, видит как ученик.
    admin_preview: !!(admin && !enrollment),
    progress,
    program,
    paths: pathLinksR.rows.map((p: any) => ({ slug: p.slug, title: p.title })),
    materials,
    locked_materials_count: lockedMaterialsCount,
  });
}));


// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-187: гейты доступа к уроку — общие для GET /lessons/:lessonId и шеринга
// (POST /lessons/:lessonId/share). Те же проверки, что у просмотра: hidden-
// антислив, статус курса, enrollment/free_preview/admin, живая подписка,
// drip, блокирующий тест предыдущего урока. blocked — готовый ответ ошибки.
// ═══════════════════════════════════════════════════════════════════════════
interface LessonAccess {
  admin: boolean;
  enrollment: { source: string } | null;
  blocked: { status: number; body: Record<string, unknown> } | null;
}

async function checkLessonAccess(userId: string | undefined, lesson: any): Promise<LessonAccess> {
  const admin = await isAdminUser(userId);
  const enrollR = userId
    ? await query(
        `SELECT source FROM course_enrollments WHERE user_id = $1 AND course_id = $2`,
        [userId, lesson.course_id],
      )
    : { rows: [] as any[] };
  const enrollment = enrollR.rows[0] || null;

  // Hidden-курс (v9 п.5): открытые уроки для анонимов НЕ работают → 404.
  // Секретность перекрывает превью; для записанных/админа — обычные правила.
  if (lesson.visibility === 'hidden' && !enrollment && !admin) {
    logIdorBlocked(userId, 'lesson', lesson.id);
    return { admin, enrollment, blocked: { status: 404, body: { error: 'Урок не найден' } } };
  }

  if (lesson.course_status !== 'published' && !admin) {
    // draft/archived: записанные ученики archived доступ сохраняют (v9/архив),
    // draft — нет. Не-опубликованное для не-админа и не-enrollment → 404.
    if (!(lesson.course_status === 'archived' && enrollment)) {
      logIdorBlocked(userId, 'lesson', lesson.id);
      return { admin, enrollment, blocked: { status: 404, body: { error: 'Урок не найден' } } };
    }
  }

  // Доступ: enrollment ИЛИ is_free_preview (v4; критерий 10)
  const hasAccess = !!enrollment || admin || boolDb(lesson.is_free_preview);
  if (!hasAccess) {
    if (!userId) {
      return { admin, enrollment, blocked: { status: 401, body: { error: 'Authentication required' } } };
    }
    logIdorBlocked(userId, 'lesson', lesson.id);
    return { admin, enrollment, blocked: { status: 403, body: { error: 'Доступ к уроку закрыт' } } };
  }

  // Подписка: живость для source='subscription' (v5; критерий 13)
  if (enrollment && !admin) {
    if (enrollment.source === 'subscription') {
      const subscription = await getUserSubscription(userId!);
      if (!subscription.active) {
        return { admin, enrollment, blocked: { status: 403, body: { error: 'subscription_expired' } } };
      }
      // Дрип (v13; критерий 20): урок открыт при tenure ≥ unlock_after_days
      if (lesson.subscription_unlock_mode === 'drip' && Number(lesson.unlock_after_days) > 0) {
        const tenure = await subscriptionTenureDays(userId!);
        if (tenure < Number(lesson.unlock_after_days)) {
          return {
            admin,
            enrollment,
            blocked: {
              status: 403,
              body: {
                error: 'locked_by_drip',
                reason: 'locked_by_drip',
                unlock_in_days: Number(lesson.unlock_after_days) - tenure,
              },
            },
          };
        }
      }
    }

    // Блокирующий тест предыдущего урока (ТЗ-100 критерий 5): не пройден → 403
    const prevR = await query(
      `SELECT l2.id FROM course_lessons l2
       LEFT JOIN lesson_tests t ON t.lesson_id = l2.id
       WHERE l2.course_id = $1 AND l2.position < $2 AND t.is_blocking = $3
       ORDER BY l2.position DESC LIMIT 1`,
      [lesson.course_id, lesson.position, true],
    );
    if (prevR.rows.length > 0) {
      const prevLessonId = prevR.rows[0].id;
      const testR = await query(
        `SELECT pass_score FROM lesson_tests WHERE lesson_id = $1`,
        [prevLessonId],
      );
      const progR = await query(
        `SELECT test_score FROM lesson_progress WHERE user_id = $1 AND lesson_id = $2`,
        [userId, prevLessonId],
      );
      const passScore = Number(testR.rows[0]?.pass_score ?? 0);
      const score = progR.rows.length > 0 ? progR.rows[0].test_score : null;
      const passed = score !== null && Number(score) >= passScore;
      if (!passed) {
        return {
          admin,
          enrollment,
          blocked: {
            status: 403,
            body: { error: 'test_blocked', reason: 'test_blocked', blocked_by_lesson_id: prevLessonId },
          },
        };
      }
    }
  }

  return { admin, enrollment, blocked: null };
}

// ═══════════════════════════════════════════════════════════════════════════
// GET /api/education/lessons/:lessonId — контент урока (ТЗ-100 v4/v5/v13;
// критерии 4, 10, 13, 20)
// ═══════════════════════════════════════════════════════════════════════════
router.get('/lessons/:lessonId', optionalAuth, h(async (req, res) => {
  const lessonId = req.params.lessonId;
  const userId = req.user?.userId;
  if (!isUuid(lessonId)) return fail(res, 404, 'Урок не найден');

  const lessonR = await query(
    `SELECT l.*, c.status AS course_status, c.visibility, c.deleted_at,
            c.subscription_unlock_mode, c.type AS course_type, c.slug AS course_slug,
            c.title AS course_title
     FROM course_lessons l JOIN courses c ON c.id = l.course_id
     WHERE l.id = $1`,
    [lessonId],
  );
  if (lessonR.rows.length === 0) return fail(res, 404, 'Урок не найден');
  const lesson = lessonR.rows[0];

  // Soft-deleted курс невидим нигде (включая учеников с enrollment)
  if (lesson.deleted_at) return fail(res, 404, 'Урок не найден');

  // ТЗ-187: гейты доступа вынесены в checkLessonAccess (общие с шерингом)
  const access = await checkLessonAccess(userId, lesson);
  if (access.blocked) return res.status(access.blocked.status).json(access.blocked.body);
  const admin = access.admin;
  const enrollment = access.enrollment;

  // Тест БЕЗ correct (критерий 4: вырезаем индексы правильных ответов на бэке)
  const testR = await query(`SELECT * FROM lesson_tests WHERE lesson_id = $1`, [lessonId]);
  const test = testR.rows.length > 0
    ? {
        pass_score: testR.rows[0].pass_score,
        is_blocking: boolDb(testR.rows[0].is_blocking),
        questions: (parseDbJson<any[]>(testR.rows[0].questions) || []).map(
          (q: any) => ({ q: q.q, options: q.options }),
        ),
      }
    : null;

  // Прогресс: записанному — состояние, анониму — null
  let progress: { completed: boolean; test_score: number | null } | null = null;
  // ТЗ-234: позиция просмотра — авторизованному {scroll_percent} (null — не
  // скроллил), гостю — null (поле в ответе присутствует всегда)
  let myView: { scroll_percent: number | null; rm_page?: number | null } | null = null; // ТЗ-236: +rm_page
  if (userId) {
    const progR = await query(
      `SELECT test_score FROM lesson_progress WHERE user_id = $1 AND lesson_id = $2`,
      [userId, lessonId],
    );
    progress = progR.rows.length > 0
      ? { completed: true, test_score: progR.rows[0].test_score ?? null }
      : { completed: false, test_score: null };

    const viewR = await query(
      `SELECT scroll_percent, rm_page FROM lesson_last_view WHERE user_id = $1 AND lesson_id = $2`,
      [userId, lessonId],
    );
    if (viewR.rows.length > 0) {
      myView = {
        scroll_percent: viewR.rows[0].scroll_percent != null ? Number(viewR.rows[0].scroll_percent) : null,
        rm_page: viewR.rows[0].rm_page != null ? Number(viewR.rows[0].rm_page) : null, // ТЗ-236
      };
    }
  }

  // prev/next по позициям курса. ТЗ-127: выбираем title/kind/duration_min —
  // тем же запросом отдаём программу курса целиком + прогресс по ней.
  const neighborsR = await query(
    `SELECT id, position, title, kind, duration_min, is_free_preview, unlock_after_days
       FROM course_lessons WHERE course_id = $1 ORDER BY position ASC`,
    [lesson.course_id],
  );
  const idx = neighborsR.rows.findIndex((r: any) => r.id === lessonId);
  const prevLesson = idx > 0 ? neighborsR.rows[idx - 1] : null;
  const nextLesson = idx >= 0 && idx < neighborsR.rows.length - 1 ? neighborsR.rows[idx + 1] : null;

  // ТЗ-147: доступность следующего урока — фронту нужно заранее, не доводя
  // студента до 403-страницы. 'ok' | 'drip' | 'no_access'.
  let nextAccess: 'ok' | 'drip' | 'no_access' = 'ok';
  let nextUnlockInDays: number | null = null;
  if (nextLesson && !admin) {
    const nextEnrolled = !!enrollment;
    if (!nextEnrolled && !boolDb(nextLesson.is_free_preview)) {
      nextAccess = 'no_access'; // гость/не-записанный: урок не в превью
    } else if (
      nextEnrolled &&
      enrollment!.source === 'subscription' &&
      lesson.subscription_unlock_mode === 'drip' &&
      Number(nextLesson.unlock_after_days) > 0
    ) {
      const tenure = await subscriptionTenureDays(userId!);
      if (tenure < Number(nextLesson.unlock_after_days)) {
        nextAccess = 'drip';
        nextUnlockInDays = Number(nextLesson.unlock_after_days) - tenure;
      }
    }
  }

  // ТЗ-127: completed-set для program/course_progress (записанному — реальный,
  // анониму — пустой). Кросс-диалектно (PG и SQLite-шим — $N-плейсхолдеры).
  const completedSet = new Set<string>();
  if (req.user) {
    const lessonIds = neighborsR.rows.map((r: any) => r.id);
    if (lessonIds.length > 0) {
      const ph = lessonIds.map((_, i) => `$${i + 2}`).join(',');
      const completedR = await query(
        `SELECT lesson_id FROM lesson_progress
          WHERE user_id = $1 AND lesson_id IN (${ph})`,
        [req.user.userId, ...lessonIds],
      );
      for (const r of completedR.rows) completedSet.add(String(r.lesson_id));
    }
  }
  const totalLessons = neighborsR.rows.length;
  const completedLessons = neighborsR.rows.filter((r: any) => completedSet.has(String(r.id))).length;

  // ТЗ-123: материалы урока — только approved (регрессия модерации ТЗ-102).
  // Гейты скачивания остаются курсовыми (enrollment / is_free) — /materials/:id/download.
  // Доступ к самому уроку уже отгейчен выше (enrollment / preview / admin).
  const lessonMaterialsR = await query(
    `SELECT id, kind, title, url, is_free, news_id
     FROM course_materials
     WHERE lesson_id = $1 AND status = 'approved'
     ORDER BY position ASC`,
    [lessonId],
  );
  const lessonMaterials = lessonMaterialsR.rows.map((m: any) => ({
    id: m.id,
    kind: m.kind,
    title: m.title,
    is_free: boolDb(m.is_free),
    news_id: m.news_id,
    url: m.kind === 'link' || boolDb(m.is_free) ? m.url : null,
  }));

  // ТЗ-179: старт урока/курса — только авторизованным, без админов (их проходы
  // по гейтам засорили бы воронку). Дедуп: первый старт урока/курса юзером.
  if (userId && !admin) {
    void (async () => {
      const dupR = await query(
        `SELECT 1 FROM user_events
         WHERE user_id = $1 AND event_type = 'education.lesson_started'
           AND event_data->>'lesson_id' = $2`,
        [userId, lessonId],
      );
      if (dupR.rows.length > 0) return;
      const courseDupR = await query(
        `SELECT 1 FROM user_events
         WHERE user_id = $1 AND event_type = 'education.lesson_started'
           AND event_data->>'course_id' = $2`,
        [userId, lesson.course_id],
      );
      const firstInCourse = courseDupR.rows.length === 0;
      logUserEvent(userId, 'education.lesson_started', {
        course_id: lesson.course_id,
        lesson_id: lessonId,
        position: lesson.position,
      });
      if (firstInCourse) {
        logUserEvent(userId, 'education.course_started', {
          course_id: lesson.course_id,
          lesson_id: lessonId,
          source: enrollment?.source ?? 'preview',
        });
        // ТЗ-123: то же событие в общий пайплайн админских алертов
        logUserEvent(userId, 'course_started', {
          course_id: lesson.course_id,
          course_title: lesson.course_title,
          source: enrollment?.source ?? 'preview',
        });
      }
    })().catch(() => undefined);
  }

  // ТЗ-251: виджет «Дела урока» (уроки 1..N) — только записанному студенту;
  // гостю/админу-без-записи поле null (взаимодействие требует enrollment).
  const todo = enrollment
    ? await buildLessonTodoWidget(userId!, lesson.course_id, Number(lesson.position), neighborsR.rows)
    : null;

  res.json({
    id: lesson.id,
    course_id: lesson.course_id,
    course_slug: lesson.course_slug,
    course_title: lesson.course_title,
    position: lesson.position,
    title: lesson.title,
    kind: lesson.kind,
    text_content: sanitizeLessonHtml(String(lesson.text_content || '')), // ТЗ-108 v3: легаси-простой текст → абзацы на отдаче (идемпотентно)
    video_source: lesson.video_source,
    video_embed_url: lesson.video_embed_url,
    duration_min: lesson.duration_min,
    unlock_after_days: lesson.unlock_after_days,
    // ТЗ-124: CTA-кнопки урока — всем, кто видит урок (валидированы на записи)
    buttons: parseDbJson<any[]>(lesson.buttons) || [],
    materials: lessonMaterials,
    // ТЗ-123: полный доступ к материалам урока (не-is_free) — enrolled/admin;
    // гость с free-preview видит locked-строки с замком, не кликабельные.
    has_full_access: !!enrollment || admin,
    test,
    progress,
    // ТЗ-251: кумулятивный виджет дел уроков 1..N (записанному) или null
    todo,
    my_view: myView, // ТЗ-234: {scroll_percent, rm_page} | null
    // ТЗ-237: гейт варианта тулбара выделений — записан ли юзер на курс
    // (гость/не-записанный/админ-без-записи → false; ТЗ-первоисточник клал поле
    // в my_view, но my_view null до первого просмотра — вынесен топ-левел)
    can_highlight: !!enrollment,
    // ТЗ-127: программа курса, прогресс и соседи с номерами/названиями
    total_lessons: totalLessons,
    program: neighborsR.rows.map((r: any) => ({
      id: r.id,
      position: r.position,
      title: r.title,
      kind: r.kind,
      duration_min: r.duration_min,
      completed: completedSet.has(String(r.id)),
    })),
    course_progress: {
      completed_lessons: completedLessons,
      total_lessons: totalLessons,
      percent: totalLessons > 0 ? Math.round((completedLessons / totalLessons) * 100) : 0,
    },
    prev_lesson: prevLesson
      ? { id: prevLesson.id, position: prevLesson.position, title: prevLesson.title }
      : null,
    next_lesson: nextLesson
      ? {
          id: nextLesson.id,
          position: nextLesson.position,
          title: nextLesson.title,
          kind: nextLesson.kind,
          access: nextAccess, // ТЗ-147
          unlock_in_days: nextUnlockInDays, // ТЗ-147: только при access='drip'
        }
      : null,
    prev_lesson_id: prevLesson?.id ?? null,
    next_lesson_id: nextLesson?.id ?? null,
  });
}));

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-187 «Меджик-линк»: разовый шеринг урока гостю без регистрации.
// POST /lessons/:lessonId/share — создание ссылки (только у кого есть доступ
// к уроку; квота 2 ссылки за скользящие 12 часов на пользователя, глобально).
// GET /shared-lessons/:token — публичное чтение БЕЗ auth: атомарное сгорание
// ссылки (UPDATE ... RETURNING): первый запрос получает контент, повторный —
// 410. Гость видит только текст урока (content_html), без аудио/видео/
// материалов/теста — их нет в SELECT в принципе.
// ═══════════════════════════════════════════════════════════════════════════

// Парсинг БД-времени в epoch ms (SQLite 'YYYY-MM-DD HH:MM:SS' — UTC).
function shareDbMs(value: any): number {
  if (!value) return 0;
  const s = String(value);
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(s) ? s.replace(' ', 'T') + 'Z' : s;
  const t = new Date(normalized).getTime();
  return Number.isFinite(t) ? t : 0;
}

router.post('/lessons/:lessonId/share', authMiddleware, h(async (req, res) => {
  const userId = req.user!.userId;
  const lessonId = req.params.lessonId;
  if (!isUuid(lessonId)) return fail(res, 404, 'Урок не найден');

  const lessonR = await query(
    `SELECT l.*, c.status AS course_status, c.visibility, c.deleted_at,
            c.subscription_unlock_mode, c.price,
            EXISTS(SELECT 1 FROM course_tariffs t WHERE t.course_id = c.id) AS has_tariff
     FROM course_lessons l JOIN courses c ON c.id = l.course_id
     WHERE l.id = $1`,
    [lessonId],
  );
  if (lessonR.rows.length === 0 || lessonR.rows[0].deleted_at) {
    return fail(res, 404, 'Урок не найден');
  }
  // Гейты — те же, что у просмотра (checkLessonAccess, ТЗ-187): hidden,
  // статус курса, enrollment/free_preview, живая подписка, drip,
  // блокирующий тест предыдущего урока. Админ может шерить любой урок.
  const access = await checkLessonAccess(userId, lessonR.rows[0]);
  if (access.blocked) return res.status(access.blocked.status).json(access.blocked.body);

  // Бесплатный контент лимитом не ограничивается и его не расходует:
  // is_free_preview-урок или урок бесплатного курса (price = 0 и нет тарифов).
  const row = lessonR.rows[0];
  const isFreeShare = !!row.is_free_preview
    || (Number(row.price) === 0 && !row.has_tariff);

  // Квота: 2 ПЛАТНЫЕ ссылки за скользящие 12 часов (глобально, не per-курс).
  // Порог считаем на JS: шим SQLite криво транслирует NOW() - INTERVAL.
  if (!isFreeShare) {
    const quotaCutoff = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
    const quotaR = await query(
      `SELECT count(*) AS cnt, min(created_at) AS oldest
       FROM lesson_shares
       WHERE owner_user_id = $1 AND created_at > $2 AND NOT is_free`,
      [userId, quotaCutoff],
    );
    if (Number(quotaR.rows[0]?.cnt ?? 0) >= 2) {
      const ageHours = (Date.now() - shareDbMs(quotaR.rows[0].oldest)) / 3600000;
      const retry_after_hours = Math.max(1, Math.ceil(12 - ageHours));
      return res.status(429).json({
        error: 'Лимит шеринга: 2 ссылки за 12 часов',
        retry_after_hours,
      });
    }
  }

  const shareId = crypto.randomUUID();
  const token = crypto.randomBytes(24).toString('hex'); // 48 символов ≤ VARCHAR(64)
  // expires_at параметром: шим SQLite ломает трансляцию NOW() + INTERVAL '1 hour'.
  const expiresAt = new Date(Date.now() + 3600 * 1000).toISOString();
  await query(
    `INSERT INTO lesson_shares (id, token, lesson_id, course_id, owner_user_id, expires_at, is_free)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [shareId, token, lessonId, row.course_id, userId, expiresAt, isFreeShare],
  );
  logUserEvent(userId, 'education.lesson_shared', {
    lesson_id: lessonId,
    course_id: row.course_id,
    share_id: shareId,
    is_free: isFreeShare,
  }).catch(() => { /* fire-and-forget, как соседние вызовы */ });

  const base = (process.env.FRONTEND_URL || 'https://pulse.inside-trade.ru').replace(/\/+$/, '');
  res.status(201).json({ url: `${base}/share/lesson/${token}` });
}));

// Публичное чтение по токену — без auth. Атомарное сгорание: гонка двух
// одновременных открытий невозможна, второй UPDATE не вернёт строку.
router.get('/shared-lessons/:token', h(async (req, res) => {
  const token = String(req.params.token || '');
  if (!/^[0-9a-f]{48}$/.test(token)) return fail(res, 404, 'Ссылка не найдена');
  const clientIp = (String(req.headers['x-forwarded-for'] || '').split(',')[0] || '').trim()
    || req.socket.remoteAddress || '';

  const burnNow = new Date().toISOString();
  const burnR = await query(
    `UPDATE lesson_shares
     SET used_at = $2, used_ip = $3
     WHERE token = $1 AND used_at IS NULL AND expires_at > $4
     RETURNING lesson_id, course_id`,
    [token, burnNow, clientIp, burnNow],
  );

  if (burnR.rows.length === 0) {
    // Разбор причины: использована / истекла / не существует.
    const rowR = await query(
      `SELECT s.used_at, s.expires_at, c.slug AS course_slug
       FROM lesson_shares s JOIN courses c ON c.id = s.course_id
       WHERE s.token = $1`,
      [token],
    );
    const row = rowR.rows[0];
    if (!row) return fail(res, 404, 'Ссылка не найдена');
    if (row.used_at) {
      return res.status(410).json({ error: 'Ссылка уже использована', course_slug: row.course_slug });
    }
    return res.status(410).json({ error: 'Срок действия ссылки истёк' });
  }

  const lessonR = await query(
    `SELECT l.title, l.text_content, l.position,
            c.title AS course_title, c.slug AS course_slug
     FROM course_lessons l JOIN courses c ON c.id = l.course_id
     WHERE l.id = $1 AND c.deleted_at IS NULL`,
    [burnR.rows[0].lesson_id],
  );
  // Курс удалили после создания ссылки — честный 404 (токен уже сгорел).
  if (lessonR.rows.length === 0) return fail(res, 404, 'Ссылка не найдена');
  const l = lessonR.rows[0];
  res.json({
    lesson: {
      title: l.title,
      content_html: sanitizeLessonHtml(String(l.text_content || '')),
      position: l.position,
    },
    course: { title: l.course_title, slug: l.course_slug },
  });
}));

// ═══════════════════════════════════════════════════════════════════════════
// POST /api/education/lessons/:lessonId/complete — прогресс (критерии 5, 10)
// ═══════════════════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-237 — выделения и заметки в уроках (CRUD; шеринг/ревью — этапы 2-3)
// ═══════════════════════════════════════════════════════════════════════════

// GET /api/education/expansions/:id/highlights — выделения внутри материала (ТЗ-264)
router.get('/expansions/:id/highlights', authMiddleware, h(async (req, res) => {
  const id = String(req.params.id);
  if (!isUuid(id)) return fail(res, 404, 'Материал не найден');
  const expR = await query(`SELECT 1 FROM lesson_expansions WHERE id = $1 AND deleted_at IS NULL`, [id]);
  if (expR.rows.length === 0) return fail(res, 404, 'Материал не найден'); // ревью М-9
  const items = await listExpansionHighlights(req.user!.userId, id);
  res.json({ items });
}));

// GET /api/education/highlights?lesson_id=&course_id=&limit=&offset= — свои заметки
router.get('/highlights', authMiddleware, h(async (req, res) => {
  const userId = req.user!.userId;
  const lessonId = req.query.lesson_id ? String(req.query.lesson_id) : undefined;
  const courseId = req.query.course_id ? String(req.query.course_id) : undefined;
  if (lessonId && !isUuid(lessonId)) return fail(res, 400, 'lesson_id — uuid');
  if (courseId && !isUuid(courseId)) return fail(res, 400, 'course_id — uuid');
  const limit = Math.min(Math.max(parseInt(String(req.query.limit || '50'), 10) || 50, 1), 200);
  const offset = Math.max(parseInt(String(req.query.offset || '0'), 10) || 0, 0);
  const { items, total } = await listHighlights(userId, { lesson_id: lessonId, course_id: courseId, limit, offset });
  res.json({ items, total });
}));

// POST /api/education/highlights — создать выделение/заметку.
// Гейт (аудит ТЗ-237): checkLessonAccess → blocked как есть; НО записи может
// не быть и без блока (free-preview) — тогда 403 not_enrolled + course_slug
// (фронт открывает апселл, §0.2 ТЗ).
router.post('/highlights', authMiddleware, h(async (req, res) => {
  if (!(await checkRateLimit(req, res, hlLimiter))) return; // 429 отправлен
  const userId = req.user!.userId;
  const body = req.body || {};
  // ТЗ-264: выделение либо урока, либо материала — ровно одно из двух
  const lessonIdRaw = String(body.lesson_id || '');
  const expansionIdRaw = String(body.expansion_id || '');
  if (!!lessonIdRaw === !!expansionIdRaw) return fail(res, 400, 'ровно одно из: lesson_id | expansion_id');
  let expansionLessonId: string | null = null;
  if (expansionIdRaw) {
    if (!isUuid(expansionIdRaw)) return fail(res, 400, 'expansion_id — uuid');
    // ТЗ-264 фикс ревью (Д-1): у детей lesson_id NULL — резолвим корневой урок
    const expR = await query(
      `SELECT COALESCE(lesson_id, (SELECT root.lesson_id FROM lesson_expansions root
                                     WHERE root.id = lesson_expansions.parent_expansion_id)) AS lesson_id
         FROM lesson_expansions WHERE id = $1 AND deleted_at IS NULL`,
      [expansionIdRaw],
    );
    if (expR.rows.length === 0) return fail(res, 404, 'Материал не найден');
    expansionLessonId = expR.rows[0].lesson_id ? String(expR.rows[0].lesson_id) : null;
  }
  const lessonId = lessonIdRaw || expansionLessonId || '';
  if (!isUuid(lessonId)) return fail(res, 404, 'Урок не найден');
  const exactText = typeof body.exact_text === 'string' ? body.exact_text.trim() : '';
  if (!exactText || exactText.length > 2000) return fail(res, 400, 'exact_text — строка 1..2000');
  const prefix = typeof body.prefix === 'string' ? body.prefix.slice(-64) : null;
  const suffix = typeof body.suffix === 'string' ? body.suffix.slice(0, 64) : null;
  const posHint = Number.isInteger(body.pos_hint) && body.pos_hint >= 0 ? body.pos_hint : null;
  const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim().slice(0, 2000) : null;

  const lessonR = await query(
    `SELECT l.*, c.status AS course_status, c.visibility, c.deleted_at,
            c.subscription_unlock_mode, c.type AS course_type, c.slug AS course_slug,
            c.title AS course_title
     FROM course_lessons l JOIN courses c ON c.id = l.course_id
     WHERE l.id = $1`,
    [lessonId],
  );
  if (lessonR.rows.length === 0 || lessonR.rows[0].deleted_at) return fail(res, 404, 'Урок не найден');
  const lesson = lessonR.rows[0];

  const access = await checkLessonAccess(userId, lesson);
  if (access.blocked) return res.status(access.blocked.status).json(access.blocked.body);
  if (!access.enrollment) {
    return res.status(403).json({ error: 'not_enrolled', course_slug: lesson.course_slug });
  }

  const highlight = await createHighlight(userId, {
    lesson_id: lessonIdRaw || null,
    expansion_id: expansionIdRaw || null, exact_text: exactText, prefix, suffix, pos_hint: posHint, note,
  });
  res.status(201).json(highlight);
}));

// PATCH /api/education/highlights/:id — обновить заметку (null/"" — удалить)
router.patch('/highlights/:id', authMiddleware, h(async (req, res) => {
  const userId = req.user!.userId;
  const id = req.params.id;
  if (!isUuid(id)) return fail(res, 404, 'Не найдено');
  const note = typeof req.body?.note === 'string' && req.body.note.trim()
    ? req.body.note.trim().slice(0, 2000)
    : null;
  const updated = await updateHighlightNote(userId, id, note);
  if (!updated) {
    logIdorBlocked(userId, 'highlight_patch', id);
    return fail(res, 404, 'Не найдено');
  }
  res.json(updated);
}));

// DELETE /api/education/highlights/:id — удалить (владелец; = отзыв шеринга)
router.delete('/highlights/:id', authMiddleware, h(async (req, res) => {
  const userId = req.user!.userId;
  const id = req.params.id;
  if (!isUuid(id)) return fail(res, 404, 'Не найдено');
  const ok = await deleteHighlight(userId, id);
  if (!ok) {
    logIdorBlocked(userId, 'highlight_delete', id);
    return fail(res, 404, 'Не найдено');
  }
  res.status(204).end();
}));

// POST /api/education/highlights/:id/share — share_url существующего хайлайта
// (владелец; токен с создания, старым записям догенерируется). hlLimiter (3.1).
router.post('/highlights/:id/share', authMiddleware, h(async (req, res) => {
  if (!(await checkRateLimit(req, res, hlLimiter))) return;
  const userId = req.user!.userId;
  const id = req.params.id;
  if (!isUuid(id)) return fail(res, 404, 'Не найдено');
  const token = await getOwnedShareToken(userId, id);
  if (!token) {
    logIdorBlocked(userId, 'highlight_share', id);
    return fail(res, 404, 'Не найдено');
  }
  const origin = process.env.FRONTEND_URL || 'https://pulse.inside-trade.ru';
  res.json({ share_url: `${origin}/q/${token}` });
}));

// POST /api/education/quote-shares — шеринг БЕЗ сохранения заметки (вариант B,
// залогинен не записанный; виральность без записи). kind='share': в списках и
// дэйли-ревью не участвует. Гейт записи НЕ применяется (3.2), урок должен существовать.
router.post('/quote-shares', authMiddleware, h(async (req, res) => {
  if (!(await checkRateLimit(req, res, hlLimiter))) return;
  const userId = req.user!.userId;
  const body = req.body || {};
  const lessonId = String(body.lesson_id || '');
  if (!isUuid(lessonId)) return fail(res, 400, 'lesson_id — uuid');
  const exactText = typeof body.exact_text === 'string' ? body.exact_text.trim() : '';
  if (!exactText || exactText.length > 2000) return fail(res, 400, 'exact_text — строка 1..2000');
  const prefix = typeof body.prefix === 'string' ? body.prefix.slice(-64) : null;
  const suffix = typeof body.suffix === 'string' ? body.suffix.slice(0, 64) : null;
  const posHint = Number.isInteger(body.pos_hint) && body.pos_hint >= 0 ? body.pos_hint : null;

  const lessonR = await query(
    `SELECT l.id, c.deleted_at FROM course_lessons l JOIN courses c ON c.id = l.course_id WHERE l.id = $1`,
    [lessonId],
  );
  if (lessonR.rows.length === 0 || lessonR.rows[0].deleted_at) return fail(res, 404, 'Урок не найден');

  const token = await createQuoteShare(userId, { lesson_id: lessonId, exact_text: exactText, prefix, suffix, pos_hint: posHint });
  const origin = process.env.FRONTEND_URL || 'https://pulse.inside-trade.ru';
  res.status(201).json({ share_token: token, share_url: `${origin}/q/${token}` });
}));

// GET /api/education/highlights/resolve/:token — JSON-резолвер диплинка ?q=
// (3.3, публичный). IP-лимит — ogRenderLimiter (прецедент /og/:slug).
const SHARE_TOKEN_RE = /^[a-f0-9]{48}$/;
router.get('/highlights/resolve/:token', h(async (req, res) => {
  if (!(await checkRateLimit(req, res, ogRenderLimiter))) return;
  const token = String(req.params.token || '');
  if (!SHARE_TOKEN_RE.test(token)) return fail(res, 404, 'Not found');
  const r = await resolveShareToken(token);
  if (!r) return fail(res, 404, 'Not found');
  res.json(r);
}));

// GET /api/education/review/today — карточки дэйли-ревью (ТЗ-237 этап 3, 4.2)
router.get('/review/today', authMiddleware, h(async (req, res) => {
  const cards = await getReviewToday(req.user!.userId);
  res.json({ cards });
}));

// POST /api/education/review/seen — «Помню» (4.3, идемпотентно)
router.post('/review/seen', authMiddleware, h(async (req, res) => {
  const id = String(req.body?.highlight_id || '');
  if (!isUuid(id)) return fail(res, 400, 'highlight_id — uuid');
  const ok = await markReviewSeen(req.user!.userId, id);
  if (!ok) return fail(res, 404, 'Не найдено');
  res.json({ ok: true });
}));

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-259 «Детальнее»: общий ИИ-слой раскрытия выделенного фрагмента.
// Материал привязан к уроку + фрагменту, не к юзеру; дедуп по
// нормализованному тексту в рамках урока (UNIQUE lesson_id+fragment_hash).
// ═══════════════════════════════════════════════════════════════════════════

function parsePosHint(v: unknown): number | null {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

// POST /api/education/lessons/:id/expansions — создать запрос на материал
router.post('/lessons/:id/expansions', authMiddleware, h(async (req, res) => {
  const lessonId = String(req.params.id);
  if (!isUuid(lessonId)) return fail(res, 404, 'Урок не найден');
  const userId = req.user!.userId;

  const lessonR = await query(
    `SELECT cl.*, c.status AS course_status, c.visibility AS course_visibility
       FROM course_lessons cl JOIN courses c ON c.id = cl.course_id
      WHERE cl.id = $1`, [lessonId]);
  if (lessonR.rows.length === 0 || lessonR.rows[0].deleted_at) return fail(res, 404, 'Урок не найден');
  const access = await checkLessonAccess(userId, lessonR.rows[0]);
  if (access.blocked) return res.status(access.blocked.status).json(access.blocked.body);

  const body = req.body || {};
  const exactText = typeof body.exact_text === 'string' ? body.exact_text.trim() : '';
  // Решение 4: не более пары предложений, минимум 20 символов
  if (exactText.length < 20) return fail(res, 422, 'Выделите фрагмент длиннее — минимум 20 символов');
  if (exactText.length > 300) return fail(res, 422, 'Не более пары предложений — максимум 300 символов');

  const prefix = typeof body.prefix === 'string' ? body.prefix.slice(-64) : null;
  const suffix = typeof body.suffix === 'string' ? body.suffix.slice(0, 64) : null;
  const posHint = parsePosHint(body.pos_hint);

  // Тариф: free — 1 запрос/сутки (скользящие 24 ч); failed квоту не тратит
  const subscription = await getUserSubscription(userId);
  if (subscription?.plan === 'free' && await hasActiveExpansionRequest(userId)) {
    return res.status(429).json({ error: 'limit_reached', retry_after_hours: 24 });
  }

  const fragmentHash = normalizeFragment(exactText);
  const rootDedupKey = `L:${lessonId}`;
  const existing = await findExpansionByHash(rootDedupKey, fragmentHash);
  if (existing) {
    // Дедуп (решение 1): повторный запрос той же темы не тратит квоту
    bumpRequestsCount(String(existing.id));
    if (existing.status === 'failed') {
      await requeueFailedExpansion(String(existing.id));
      existing.status = 'generating';
      existing.failed_at = null;
    }
    return res.json({ expansion: mapExpansion(existing), deduplicated: true });
  }

  // Гонка двух одновременных POST одного фрагмента: ловим unique-violation и
  // перечитываем (ревью ТЗ-259, high) — юзеру всегда корректная запись.
  let created: any = null;
  try {
    const newId = await createExpansion({
      lessonId, dedupKey: rootDedupKey, fragmentHash, exactText, prefix, suffix, posHint, requestedBy: userId,
    });
    const fresh = await getExpansionById(newId);
    created = fresh;
  } catch (e: any) {
    const msg = String(e?.message ?? '');
    if (!/unique|duplicate|constraint/i.test(msg)) throw e;
    created = await findExpansionByHash(rootDedupKey, fragmentHash);
    if (created) bumpRequestsCount(String(created.id));
  }
  if (!created) return fail(res, 500, 'Не удалось создать запрос');
  logUserEvent(userId, 'lesson_expansion_requested', { lesson_id: lessonId }).catch(() => undefined);
  res.status(201).json({ expansion: mapExpansion(created), deduplicated: false });
}));

// POST /api/education/expansions/:id/expansions — под-материал (ТЗ-264,
// глубина 2): фрагмент ВНУТРИ готового материала. Дедуп в рамках родителя
// ('E:'+parent), квота общая с корнями.
router.post('/expansions/:id/expansions', authMiddleware, h(async (req, res) => {
  const parentId = String(req.params.id);
  if (!isUuid(parentId)) return fail(res, 404, 'Материал не найден');
  const userId = req.user!.userId;

  const parent = await getExpansionById(parentId);
  if (!parent) return fail(res, 404, 'Материал не найден');
  if (parent.status !== 'ready') return fail(res, 409, 'Материал ещё не готов');
  if (Number(parent.depth) >= 2) {
    return res.status(403).json({ error: 'depth_limit', message: 'Дальше не копаем' });
  }

  const body = req.body || {};
  const exactText = typeof body.exact_text === 'string' ? body.exact_text.trim() : '';
  if (exactText.length < 20) return fail(res, 422, 'Выделите фрагмент длиннее — минимум 20 символов');
  if (exactText.length > 300) return fail(res, 422, 'Не более пары предложений — максимум 300 символов');

  // Фрагмент должен встречаться в теле родителя (plain-текст)
  const parentPlain = String(parent.body_md ?? '').replace(/\s+/g, ' ').trim();
  if (!parentPlain.includes(exactText)) return fail(res, 400, 'fragment_not_found');

  // Доступ: через корневой урок материала
  const rootR = await query(
    `SELECT cl.*, c.status AS course_status, c.visibility AS course_visibility
       FROM course_lessons cl JOIN courses c ON c.id = cl.course_id
      WHERE cl.id = COALESCE($1::uuid, (SELECT root.lesson_id FROM lesson_expansions root WHERE root.id = $2))`,
    [parent.lesson_id, parentId],
  );
  if (rootR.rows.length === 0) return fail(res, 404, 'Урок не найден');
  const access = await checkLessonAccess(userId, rootR.rows[0]);
  if (access.blocked) return res.status(access.blocked.status).json(access.blocked.body);

  const subscription = await getUserSubscription(userId);
  if (subscription?.plan === 'free' && await hasActiveExpansionRequest(userId)) {
    return res.status(429).json({ error: 'limit_reached', retry_after_hours: 24 });
  }

  const prefix = typeof body.prefix === 'string' ? body.prefix.slice(-64) : null;
  const suffix = typeof body.suffix === 'string' ? body.suffix.slice(0, 64) : null;
  const posHint = parsePosHint(body.pos_hint);
  const fragmentHash = normalizeFragment(exactText);
  const childDedupKey = `E:${parentId}`;
  const existing = await findExpansionByHash(childDedupKey, fragmentHash);
  if (existing) {
    bumpRequestsCount(String(existing.id));
    if (existing.status === 'failed') {
      await requeueFailedExpansion(String(existing.id));
      existing.status = 'generating';
      existing.failed_at = null;
    }
    return res.json({ expansion: mapExpansion(existing), deduplicated: true });
  }

  let created: any = null;
  try {
    const newId = await createExpansion({
      lessonId: null, parentExpansionId: parentId, depth: Number(parent.depth) + 1,
      dedupKey: childDedupKey, fragmentHash, exactText, prefix, suffix, posHint, requestedBy: userId,
    });
    created = await getExpansionById(newId);
  } catch (e: any) {
    const msg = String(e?.message ?? '');
    if (!/unique|duplicate|constraint/i.test(msg)) throw e;
    created = await findExpansionByHash(childDedupKey, fragmentHash);
    if (created) bumpRequestsCount(String(created.id));
  }
  if (!created) return fail(res, 500, 'Не удалось создать запрос');
  logUserEvent(userId, 'lesson_expansion_requested', { parent_expansion_id: parentId }).catch(() => undefined);
  res.status(201).json({ expansion: mapExpansion(created), deduplicated: false });
}));

// GET /api/education/lessons/:id/expansions — материалы урока для ученика.
// Гость — только ready (критерий 8); generating виден всем (решение 9).
router.get('/lessons/:id/expansions', optionalAuth, h(async (req, res) => {
  const lessonId = String(req.params.id);
  if (!isUuid(lessonId)) return fail(res, 404, 'Урок не найден');
  const lessonR = await query(
    `SELECT cl.*, c.status AS course_status, c.visibility AS course_visibility
       FROM course_lessons cl JOIN courses c ON c.id = cl.course_id
      WHERE cl.id = $1`, [lessonId]);
  if (lessonR.rows.length === 0 || lessonR.rows[0].deleted_at) return fail(res, 404, 'Урок не найден');
  const userId = req.user?.userId;
  const access = await checkLessonAccess(userId, lessonR.rows[0]);
  if (access.blocked) return res.status(access.blocked.status).json(access.blocked.body);
  const items = await listLessonExpansions(lessonId, !userId);
  res.json({ items });
}));

// POST /api/education/expansions/:id/open — open-трекинг (антиспам: раз/мин на юзера)
router.post('/expansions/:id/open', authMiddleware, h(async (req, res) => {
  const id = String(req.params.id);
  if (!isUuid(id)) return fail(res, 404, 'Не найдено');
  if (canTrackOpen(req.user!.userId, id)) trackExpansionOpen(id);
  res.json({ ok: true });
}));

// POST /api/education/expansions/:id/report — жалоба (один раз на материал на юзера,
// гардирует UNIQUE (expansion_id, user_id))
router.post('/expansions/:id/report', authMiddleware, h(async (req, res) => {
  const id = String(req.params.id);
  if (!isUuid(id)) return fail(res, 404, 'Не найдено');
  const userId = req.user!.userId;
  const row = await getExpansionById(id);
  if (!row) return fail(res, 404, 'Материал не найден');
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : null;
  // ТЗ-263 (решение 1): жалоба = немедленное скрытие материала до решения
  // админа. INSERT (UNIQUE-гард → 409) + UPDATE status — последовательно;
  // при падении UPDATE жалоба остаётся, но материал не скрыт — допустимо
  // (инверсия хуже: скрытый без жалобы). Транзакция не критична: UPDATE
  // идемпотентен, повторный POST той же жалобы упрётся в 409 раньше.
  try {
    await query(
      `INSERT INTO expansion_reports (expansion_id, user_id, reason) VALUES ($1, $2, $3)`,
      [id, userId, reason],
    );
  } catch (e: any) {
    const msg = String(e?.message ?? '');
    if (/unique|duplicate|constraint/i.test(msg)) return fail(res, 409, 'Вы уже жаловались на этот материал');
    throw e;
  }
  await query(
    `UPDATE lesson_expansions SET status = 'hidden' WHERE id = $1 AND deleted_at IS NULL`,
    [id],
  );
  // ТЗ-264 (решение 5): скрытие материала → дети hard delete
  const removedChildren = await deleteChildExpansions(id);
  if (removedChildren > 0) {
    console.log(`[expansions] report hide ${id}: ${removedChildren} child material(s) cascade-deleted`);
  }
  logUserEvent(userId, 'lesson_expansion_reported', { expansion_id: id }).catch(() => undefined);
  notifyExpansionReported(id, userId, reason).catch((e) =>
    console.warn(`[expansions] report notify failed: ${e?.message}`));
  res.json({ ok: true, hidden: true });
}));

// ═══════════════════════════════════════════════════════════════════════════
// POST /api/education/lessons/:lessonId/view — фиксация просмотра + скролла (ТЗ-234)
// ═══════════════════════════════════════════════════════════════════════════
// Auth обязателен (гости не трекаются). Гейт — тот же checkLessonAccess, что
// у GET урока: blocked → его ответ как есть, запись не производится.
// Тело: { scroll_percent?: number } — finite 0..1, иначе 400; не передан —
// сохранённое значение не трогаем. Upsert кросс-диалектный (SELECT →
// UPDATE/INSERT, паттерн complete): всегда viewed_at = now. Ответ 204,
// ошибки записи логируем, юзеру не мешаем.
router.post('/lessons/:lessonId/view', authMiddleware, h(async (req, res) => {
  const lessonId = req.params.lessonId;
  const userId = req.user!.userId;
  if (!isUuid(lessonId)) return fail(res, 404, 'Урок не найден');

  const lessonR = await query(
    `SELECT l.*, c.status AS course_status, c.visibility, c.deleted_at,
            c.subscription_unlock_mode, c.type AS course_type, c.slug AS course_slug,
            c.title AS course_title
     FROM course_lessons l JOIN courses c ON c.id = l.course_id
     WHERE l.id = $1`,
    [lessonId],
  );
  if (lessonR.rows.length === 0) return fail(res, 404, 'Урок не найден');
  const lesson = lessonR.rows[0];
  if (lesson.deleted_at) return fail(res, 404, 'Урок не найден');

  const access = await checkLessonAccess(userId, lesson);
  if (access.blocked) return res.status(access.blocked.status).json(access.blocked.body);

  // scroll_percent: не передан — не трогаем; передан — finite 0..1, иначе 400
  const hasScroll = req.body && Object.prototype.hasOwnProperty.call(req.body, 'scroll_percent');
  let scrollPercent: number | null = null;
  if (hasScroll) {
    scrollPercent = Number(req.body.scroll_percent);
    if (!Number.isFinite(scrollPercent) || scrollPercent < 0 || scrollPercent > 1) {
      return fail(res, 400, 'scroll_percent — число 0..1');
    }
  }
  // ТЗ-236: rm_page — страница читалки; тот же hasOwnProperty-паттерн:
  // не передан — колонку не трогаем; передан — целое 1..10000, иначе 400
  const hasRmPage = req.body && Object.prototype.hasOwnProperty.call(req.body, 'rm_page');
  let rmPage: number | null = null;
  if (hasRmPage) {
    rmPage = Number(req.body.rm_page);
    if (!Number.isInteger(rmPage) || rmPage < 1 || rmPage > 10000) {
      return fail(res, 400, 'rm_page — целое 1..10000');
    }
  }

  try {
    const existing = await query(
      `SELECT 1 FROM lesson_last_view WHERE user_id = $1 AND lesson_id = $2`,
      [userId, lessonId],
    );
    if (existing.rows.length > 0) {
      // ТЗ-236: scroll_percent и rm_page обновляем независимо — только переданные
      const sets: string[] = [`viewed_at = ${nowSqlInline()}`];
      const params: unknown[] = [];
      if (hasScroll) { params.push(scrollPercent); sets.push(`scroll_percent = $${params.length}`); }
      if (hasRmPage) { params.push(rmPage); sets.push(`rm_page = $${params.length}`); }
      params.push(userId, lessonId);
      await query(
        `UPDATE lesson_last_view SET ${sets.join(', ')}
         WHERE user_id = $${params.length - 1} AND lesson_id = $${params.length}`,
        params,
      );
    } else {
      await query(
        `INSERT INTO lesson_last_view (user_id, lesson_id, viewed_at, scroll_percent, rm_page)
         VALUES ($1, $2, ${nowSqlInline()}, $3, $4)`,
        [userId, lessonId, hasScroll ? scrollPercent : null, hasRmPage ? rmPage : null],
      );
    }
  } catch (err: any) {
    console.error('[Education] lesson view upsert error:', err.message);
  }
  res.status(204).end();
}));

router.post('/lessons/:lessonId/complete', authMiddleware, h(async (req, res) => {
  const lessonId = req.params.lessonId;
  const userId = req.user!.userId;
  if (!isUuid(lessonId)) return fail(res, 404, 'Урок не найден');

  const lessonR = await query(
    `SELECT l.*, c.deleted_at, c.subscription_unlock_mode, c.price AS course_price, c.title AS course_title
     FROM course_lessons l JOIN courses c ON c.id = l.course_id
     WHERE l.id = $1`,
    [lessonId],
  );
  if (lessonR.rows.length === 0 || lessonR.rows[0].deleted_at) {
    return fail(res, 404, 'Урок не найден');
  }
  const lesson = lessonR.rows[0];

  // ТЗ-184: записи нет — пробуем автозапись (бесплатный курс / подписка).
  // Платный без подписки → прежний 403-пейвол (logIdorBlocked остаётся
  // только на этой ветке — легальный сценарий автозаписи не логируем).
  let autoEnrolled = false;
  const existingEnrollR = await query(
    `SELECT source FROM course_enrollments WHERE user_id = $1 AND course_id = $2`,
    [userId, lesson.course_id],
  );
  let enrollSource: string | null = existingEnrollR.rows[0]?.source ?? null;
  if (!enrollSource) {
    const ensured = await ensureEnrollment(
      userId, { id: lesson.course_id, price: lesson.course_price }, 'complete',
    );
    if (!ensured.enrolled) {
      logIdorBlocked(userId, 'lesson_complete', lessonId);
      return fail(res, 403, 'Запишитесь на курс, чтобы отмечать прогресс');
    }
    autoEnrolled = ensured.created;
    enrollSource = ensured.source;
  }
  if (enrollSource === 'subscription') {
    const subscription = await getUserSubscription(userId);
    if (!subscription.active) {
      return fail(res, 403, 'subscription_expired');
    }
    if (lesson.subscription_unlock_mode === 'drip' && Number(lesson.unlock_after_days) > 0) {
      const tenure = await subscriptionTenureDays(userId);
      if (tenure < Number(lesson.unlock_after_days)) {
        return res.status(403).json({
          error: 'locked_by_drip',
          reason: 'locked_by_drip',
          unlock_in_days: Number(lesson.unlock_after_days) - tenure,
        });
      }
    }
  }

  // Тест: score < pass_score → 422 {passed:false} (критерий 5)
  const testR = await query(`SELECT * FROM lesson_tests WHERE lesson_id = $1`, [lessonId]);
  let testScore: number | null = null;
  if (testR.rows.length > 0) {
    testScore = Number(req.body?.test_score);
    if (!Number.isFinite(testScore)) {
      return fail(res, 400, 'test_score обязателен для урока с тестом');
    }
    if (testScore < Number(testR.rows[0].pass_score)) {
      return res.status(422).json({ passed: false });
    }
  }

  // UPSERT lesson_progress (кросс-диалектный: SELECT → UPDATE/INSERT;
  // адаптер SQLite не поддерживает ON CONFLICT DO UPDATE)
  const existing = await query(
    `SELECT 1 FROM lesson_progress WHERE user_id = $1 AND lesson_id = $2`,
    [userId, lessonId],
  );
  if (existing.rows.length > 0) {
    await query(
      `UPDATE lesson_progress SET completed_at = ${nowSqlInline()}, test_score = $1
       WHERE user_id = $2 AND lesson_id = $3`,
      [testScore, userId, lessonId],
    );
  } else {
    await query(
      `INSERT INTO lesson_progress (user_id, lesson_id, completed_at, test_score)
       VALUES ($1, $2, ${nowSqlInline()}, $3)`,
      [userId, lessonId, testScore],
    );
  }
  res.json({ ok: true, passed: true, ...(autoEnrolled ? { auto_enrolled: true } : {}) });

  // ТЗ-123: алерты админам о прохождении — только при первом завершении
  // (повторный POST делает UPDATE completed_at, без гарда события бы дублировались).
  // Fire-and-forget после ответа; курс завершён, если этот урок был последним
  // непройденным (счёт прогресса — паттерн выше).
  if (existing.rows.length === 0) {
    void (async () => {
      logUserEvent(userId, 'lesson_completed', {
        course_id: lesson.course_id,
        course_title: lesson.course_title,
        lesson_id: lessonId,
        lesson_title: lesson.title,
      });
      const progR = await query(
        `SELECT COUNT(*) AS cnt FROM lesson_progress lp
           JOIN course_lessons cl ON cl.id = lp.lesson_id
          WHERE lp.user_id = $1 AND cl.course_id = $2`,
        [userId, lesson.course_id],
      );
      const totalR = await query(
        `SELECT COUNT(*) AS cnt FROM course_lessons WHERE course_id = $1`,
        [lesson.course_id],
      );
      const total = Number(totalR.rows[0].cnt);
      if (total > 0 && Number(progR.rows[0].cnt) === total) {
        logUserEvent(userId, 'course_completed', {
          course_id: lesson.course_id,
          course_title: lesson.course_title,
        });
      }
    })().catch(() => undefined);
  }
}));

// ═══════════════════════════════════════════════════════════════════════════
// POST /api/education/lessons/:lessonId/test — грейдинг ответов теста.
// GET вырезает correct (критерий 4), поэтому подсчёт балла — только на бэке:
// клиент шлёт индексы ответов, бэк сверяет с lesson_tests.questions и возвращает
// score. Прогресс НЕ пишем — это делает POST /complete (там же проверка pass_score).
// ═══════════════════════════════════════════════════════════════════════════
router.post('/lessons/:lessonId/test', authMiddleware, h(async (req, res) => {
  const lessonId = req.params.lessonId;
  const userId = req.user!.userId;
  if (!isUuid(lessonId)) return fail(res, 404, 'Урок не найден');

  const lessonR = await query(
    `SELECT l.*, c.deleted_at, c.subscription_unlock_mode, c.price AS course_price
     FROM course_lessons l JOIN courses c ON c.id = l.course_id
     WHERE l.id = $1`,
    [lessonId],
  );
  if (lessonR.rows.length === 0 || lessonR.rows[0].deleted_at) {
    return fail(res, 404, 'Урок не найден');
  }
  const lesson = lessonR.rows[0];

  // ТЗ-184: записи нет — пробуем автозапись (бесплатный курс / подписка);
  // платный без подписки → прежний 403-пейвол (см. /complete выше)
  let autoEnrolled = false;
  const existingEnrollR = await query(
    `SELECT source FROM course_enrollments WHERE user_id = $1 AND course_id = $2`,
    [userId, lesson.course_id],
  );
  let enrollSource: string | null = existingEnrollR.rows[0]?.source ?? null;
  if (!enrollSource) {
    const ensured = await ensureEnrollment(
      userId, { id: lesson.course_id, price: lesson.course_price }, 'test',
    );
    if (!ensured.enrolled) {
      logIdorBlocked(userId, 'lesson_test', lessonId);
      return fail(res, 403, 'Запишитесь на курс, чтобы проходить тест');
    }
    autoEnrolled = ensured.created;
    enrollSource = ensured.source;
  }
  if (enrollSource === 'subscription') {
    const subscription = await getUserSubscription(userId);
    if (!subscription.active) {
      return fail(res, 403, 'subscription_expired');
    }
    if (lesson.subscription_unlock_mode === 'drip' && Number(lesson.unlock_after_days) > 0) {
      const tenure = await subscriptionTenureDays(userId);
      if (tenure < Number(lesson.unlock_after_days)) {
        return res.status(403).json({
          error: 'locked_by_drip',
          reason: 'locked_by_drip',
          unlock_in_days: Number(lesson.unlock_after_days) - tenure,
        });
      }
    }
  }

  const testR = await query(`SELECT * FROM lesson_tests WHERE lesson_id = $1`, [lessonId]);
  if (testR.rows.length === 0) return fail(res, 404, 'У урока нет теста');

  const questions = parseDbJson<any[]>(testR.rows[0].questions) || [];
  const answers = req.body?.answers;
  if (!Array.isArray(answers) || answers.length !== questions.length) {
    return fail(res, 400, `answers — массив из ${questions.length} индексов (по одному на вопрос)`);
  }

  let correctCount = 0;
  for (let i = 0; i < questions.length; i++) {
    const right = Number(questions[i]?.correct);
    if (Number.isInteger(right) && Number(answers[i]) === right) correctCount += 1;
  }
  const testScore = questions.length > 0
    ? Math.round((correctCount / questions.length) * 100)
    : 100;
  const passScore = Number(testR.rows[0].pass_score);

  // ТЗ-179: каждая попытка — событие (история баллов без новой таблицы;
  // lesson_progress.test_score по-прежнему хранит только последний зачёт).
  // ТЗ-181 Задача 2: ответы — индексы выбранных вариантов для per-вопросной
  // аналитики «завальных вопросов».
  logUserEvent(userId, 'education.test_attempt', {
    course_id: lesson.course_id,
    lesson_id: lessonId,
    score: testScore,
    pass_score: passScore,
    passed: testScore >= passScore,
    answers: answers.map((a: unknown) => Number(a)),
  });

  res.json({
    test_score: testScore,
    pass_score: passScore,
    passed: testScore >= passScore,
    ...(autoEnrolled ? { auto_enrolled: true } : {}),
  });
}));

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-251 «Дела урока»: прогресс студента по item-ам TODO-листов.
// Item живёт внутри JSON items урока (lesson_todo_lists) — резолвим по
// item_id через блоки курсов, на которые студент записан (JOIN enrollment:
// незаписанный не найдёт дело → честный 404 без утечки чужих id). Мутации —
// upsert по PK (user_id, item_id), идемпотентны при повторных кликах (§9 ТЗ).
// done разрешено и для НЕактивных дел (урок не пройден — правило 8§1 ТЗ).
// ═══════════════════════════════════════════════════════════════════════════

interface TodoItemRef {
  item_id: string;
  course_id: string;
  course_slug: string;
  course_title: string;
  lesson_id: string;
  lesson_position: number;
}

/** Найти дело студента: item_id в блоках уроков курсов с его enrollment.
 *  Скан в JS, без LIKE по JSON: сериализация jsonb в PG (с пробелами) и в
 *  SQLite различаются — текстовый поиск по ней ненадёжен. Незаписанный не
 *  найдёт дело → честный 404 без утечки чужих id. */
async function findStudentTodoItem(userId: string, itemId: string): Promise<TodoItemRef | null> {
  const r = await query(
    `SELECT tl.items, l.course_id, c.slug AS course_slug, c.title AS course_title,
            l.id AS lesson_id, l.position AS lesson_position
       FROM lesson_todo_lists tl
       JOIN course_lessons l ON l.id = tl.lesson_id
       JOIN course_enrollments ce ON ce.course_id = l.course_id AND ce.user_id = $1
       JOIN courses c ON c.id = l.course_id`,
    [userId],
  );
  for (const row of r.rows) {
    const items = parseDbJson<any[]>(row.items) || [];
    const hit = items.find((it) => it?.id === itemId);
    if (hit) {
      return {
        item_id: itemId,
        course_id: row.course_id,
        course_slug: row.course_slug,
        course_title: row.course_title,
        lesson_id: row.lesson_id,
        lesson_position: Number(row.lesson_position),
      };
    }
  }
  return null;
}

function dbMs(value: any): number {
  if (!value) return 0;
  const s = String(value);
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(s) ? s.replace(' ', 'T') + 'Z' : s;
  const t = new Date(normalized).getTime();
  return Number.isFinite(t) ? t : 0;
}

/** Апсерт строки прогресса (кросс-диалектный SELECT → UPDATE/INSERT,
 *  как lesson_progress в /complete: SQLite-шим не поддерживает
 *  ON CONFLICT DO UPDATE). Возвращает актуальную строку. */
async function upsertTodoProgress(
  userId: string,
  itemId: string,
  patch: { done?: boolean; snooze?: boolean; toggleMute?: boolean },
): Promise<{ done_at: string | null; snoozed_until: string | null; muted_at: string | null }> {
  const now = nowSqlInline();
  const plus3d = process.env.USE_SQLITE === 'true' ? "datetime('now', '+3 days')" : "NOW() + INTERVAL '3 days'";
  const existing = await query(
    `SELECT muted_at FROM user_todo_progress WHERE user_id = $1 AND item_id = $2`,
    [userId, itemId],
  );
  const row = existing.rows[0];

  if (row) {
    const sets: string[] = [`updated_at = ${now}`];
    const params: (string | null)[] = [];
    if (patch.done !== undefined) {
      // false → NULL, true → now (inline — без доп. параметра)
      sets.push(patch.done ? `done_at = ${now}` : `done_at = NULL`);
    }
    if (patch.snooze) sets.push(`snoozed_until = ${plus3d}`);
    if (patch.toggleMute) sets.push(`muted_at = ${row.muted_at ? 'NULL' : now}`);
    await query(
      `UPDATE user_todo_progress SET ${sets.join(', ')}
        WHERE user_id = $${params.length + 1} AND item_id = $${params.length + 2}`,
      [...params, userId, itemId],
    );
  } else {
    await query(
      `INSERT INTO user_todo_progress (user_id, item_id, done_at, snoozed_until, muted_at)
       VALUES ($1, $2, ${patch.done ? now : 'NULL'}, ${patch.snooze ? plus3d : 'NULL'}, ${patch.toggleMute ? now : 'NULL'})`,
      [userId, itemId],
    );
  }
  const fresh = await query(
    `SELECT done_at, snoozed_until, muted_at FROM user_todo_progress WHERE user_id = $1 AND item_id = $2`,
    [userId, itemId],
  );
  const f = fresh.rows[0] || {};
  return { done_at: f.done_at ?? null, snoozed_until: f.snoozed_until ?? null, muted_at: f.muted_at ?? null };
}

// POST /api/education/todo/:itemId/done — отметить дело (идемпотентно)
/** Scoped-пуш-токен (action-кнопка SW) — пропускает только snooze своего дела;
 *  сессионные токены (без scope) — как раньше. Гард против злоупотребления
 *  токеном из пуша на соседних эндпоинтах. */
function assertNotScopedToken(req: { user?: Record<string, unknown> }, res: any, itemId: string): boolean {
  const u: { scope?: string; item_id?: string } | undefined = req.user as any;
  if (u?.scope) {
    fail(res, 403, 'Scoped token not allowed here');
    return false;
  }
  return true;
}

router.post('/todo/:itemId/done', authMiddleware, h(async (req, res) => {
  const userId = req.user!.userId;
  const itemId = req.params.itemId;
  if (!assertNotScopedToken(req, res, itemId)) return;
  const ref = await findStudentTodoItem(userId, itemId);
  if (!ref) return fail(res, 404, 'Дело не найдено');

  const state = await upsertTodoProgress(userId, itemId, { done: true });

  // ТЗ-251 §7: аналитика fire-and-forget; todo_completed — один раз на
  // пользователя на курс, когда закрыты ВСЕ дела курса.
  logUserEvent(userId, 'lesson_todo_done', {
    slug: ref.course_slug, lesson_id: ref.lesson_id, position: ref.lesson_position,
  }).catch(() => undefined);
  void (async () => {
    try {
      const listsR = await query(
        `SELECT tl.items FROM lesson_todo_lists tl
           JOIN course_lessons l ON l.id = tl.lesson_id
          WHERE l.course_id = $1`,
        [ref.course_id],
      );
      const allIds: string[] = listsR.rows.flatMap((r: any) =>
        (parseDbJson<any[]>(r.items) || []).map((it: any) => String(it?.id)));
      if (allIds.length === 0) return;
      const ph = allIds.map((_, i) => `$${i + 2}`).join(',');
      const doneR = await query(
        `SELECT COUNT(*) AS cnt FROM user_todo_progress
          WHERE user_id = $1 AND done_at IS NOT NULL AND item_id IN (${ph})`,
        [userId, ...allIds],
      );
      if (Number(doneR.rows[0].cnt) !== allIds.length) return;
      const dupR = await query(
        `SELECT 1 FROM user_events
          WHERE user_id = $1 AND event_type = 'todo_completed'
            AND event_data->>'slug' = $2`,
        [userId, ref.course_slug],
      );
      if (dupR.rows.length === 0) {
        logUserEvent(userId, 'todo_completed', { slug: ref.course_slug });
      }
    } catch { /* аналитика не ломает ответ */ }
  })();

  res.json({ ok: true, ...state });
}));

// DELETE /api/education/todo/:itemId/done — снять отметку (mute/snooze не трогаем)
router.delete('/todo/:itemId/done', authMiddleware, h(async (req, res) => {
  const userId = req.user!.userId;
  const itemId = req.params.itemId;
  if (!assertNotScopedToken(req, res, itemId)) return;
  const ref = await findStudentTodoItem(userId, itemId);
  if (!ref) return fail(res, 404, 'Дело не найдено');

  const state = await upsertTodoProgress(userId, itemId, { done: false });
  logUserEvent(userId, 'todo_undone', { slug: ref.course_slug, item_id: itemId })
    .catch(() => undefined);
  res.json({ ok: true, ...state });
}));

// POST /api/education/todo/:itemId/snooze — отложить на 3 дня (продлевает)
router.post('/todo/:itemId/snooze', authMiddleware, h(async (req, res) => {
  const userId = req.user!.userId;
  const itemId = req.params.itemId;
  // Scoped-пуш-токен: только snooze и только своего дела
  const scoped = req.user as { scope?: string; item_id?: string };
  if (scoped.scope && !(scoped.scope === 'todo_snooze' && scoped.item_id === itemId)) {
    return fail(res, 403, 'Scoped token not allowed here');
  }
  const ref = await findStudentTodoItem(userId, itemId);
  if (!ref) return fail(res, 404, 'Дело не найдено');

  const state = await upsertTodoProgress(userId, itemId, { snooze: true });
  logUserEvent(userId, 'todo_snoozed', { slug: ref.course_slug, item_id: itemId })
    .catch(() => undefined);
  res.json({ ok: true, ...state });
}));

// POST /api/education/todo/:itemId/mute — toggle «не напоминать» (NULL↔now)
router.post('/todo/:itemId/mute', authMiddleware, h(async (req, res) => {
  const userId = req.user!.userId;
  const itemId = req.params.itemId;
  if (!assertNotScopedToken(req, res, itemId)) return;
  const ref = await findStudentTodoItem(userId, itemId);
  if (!ref) return fail(res, 404, 'Дело не найдено');

  const state = await upsertTodoProgress(userId, itemId, { toggleMute: true });
  logUserEvent(userId, 'todo_muted', { slug: ref.course_slug, item_id: itemId })
    .catch(() => undefined);
  res.json({ ok: true, ...state });
}));

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-251 Задача 10: GET /api/education/todo/open — все открытые дела студента
// по всем курсам (виджет «Действия из курсов» в профиле). done/muted/snoozed
// исключаем; idle (урок не пройден) — в конец. Сортировка «самое горячее
// первым»: просроченные по убыванию просрочки, затем running по ближайшему
// сроку. Один запрос на список + один на прогресс (без N+1).
// ═══════════════════════════════════════════════════════════════════════════

interface OpenTodoItem {
  id: string;
  text: string;
  status: 'overdue' | 'running' | 'idle';
  overdue_days: number | null;
  days_left: number | null;
  deadline_days: number;
  lesson_id: string;
  lesson_position: number;
  lesson_title: string;
  course_slug: string;
  course_title: string;
}

router.get('/todo/open', authMiddleware, h(async (req, res) => {
  const userId = req.user!.userId;
  const r = await query(
    `SELECT c.slug AS course_slug, c.title AS course_title,
            l.id AS lesson_id, l.position AS lesson_position, l.title AS lesson_title,
            tl.items, lp.completed_at
       FROM course_enrollments ce
       JOIN courses c ON c.id = ce.course_id
       JOIN course_lessons l ON l.course_id = ce.course_id
       JOIN lesson_todo_lists tl ON tl.lesson_id = l.id
       LEFT JOIN lesson_progress lp ON lp.lesson_id = l.id AND lp.user_id = ce.user_id
      WHERE ce.user_id = $1
      ORDER BY l.position ASC`,
    [userId],
  );

  const flat: { row: any; it: any }[] = [];
  const itemIds: string[] = [];
  for (const row of r.rows) {
    const items = (parseDbJson<any[]>(row.items) || [])
      .slice()
      .sort((a: any, b: any) => Number(a?.position) - Number(b?.position));
    for (const it of items) {
      flat.push({ row, it });
      itemIds.push(String(it.id));
    }
  }

  const progMap = new Map<string, any>();
  if (itemIds.length > 0) {
    const ph = itemIds.map((_, i) => `$${i + 2}`).join(',');
    const progR = await query(
      `SELECT item_id, done_at, snoozed_until, muted_at FROM user_todo_progress
        WHERE user_id = $1 AND item_id IN (${ph})`,
      [userId, ...itemIds],
    );
    for (const p of progR.rows) progMap.set(String(p.item_id), p);
  }

  const nowMs = Date.now();
  const items: OpenTodoItem[] = [];
  for (const { row, it } of flat) {
    const prog = progMap.get(String(it.id));
    if (prog?.done_at) continue;
    if (prog?.muted_at) continue;
    if (prog?.snoozed_until && dbMs(prog.snoozed_until) > nowMs) continue;

    const completedAtMs = dbMs(row.completed_at);
    const deadlineDays = Number(it.deadline_days);
    let status: OpenTodoItem['status'];
    let overdueDays: number | null = null;
    let daysLeft: number | null = null;
    if (!completedAtMs) {
      status = 'idle';
    } else {
      const deadlineMs = completedAtMs + deadlineDays * TODO_DAY_MS;
      if (nowMs > deadlineMs) {
        status = 'overdue';
        overdueDays = Math.floor((nowMs - deadlineMs) / TODO_DAY_MS);
      } else {
        status = 'running';
        daysLeft = Math.max(1, Math.ceil((deadlineMs - nowMs) / TODO_DAY_MS));
      }
    }
    items.push({
      id: String(it.id),
      text: String(it.text),
      status,
      overdue_days: overdueDays,
      days_left: daysLeft,
      deadline_days: deadlineDays,
      lesson_id: row.lesson_id,
      lesson_position: Number(row.lesson_position),
      lesson_title: row.lesson_title,
      course_slug: row.course_slug,
      course_title: row.course_title,
    });
  }

  const rank = (x: OpenTodoItem) => (x.status === 'overdue' ? 0 : x.status === 'running' ? 1 : 2);
  items.sort((a, b) => {
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    if (a.status === 'overdue') return (b.overdue_days ?? 0) - (a.overdue_days ?? 0);
    if (a.status === 'running') return (a.days_left ?? 999) - (b.days_left ?? 999);
    return a.course_slug.localeCompare(b.course_slug) || a.lesson_position - b.lesson_position;
  });
  res.json({ items });
}));

function nowSqlInline(): string {
  return process.env.USE_SQLITE === 'true' ? "datetime('now')" : 'NOW()';
}

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-105 v2: программы (плейлисты курсов) — публичный контур.
// Программа — обёртка над независимыми курсами; пейволл остаётся на курсах.
// Прогресс вычисляемый (не хранимый). «Мягкая последовательность»: порядок —
// рекомендация, блокировок нет. Персональные поля (my*, my_status) НЕ кэшируются.
// ═══════════════════════════════════════════════════════════════════════════

interface PathShelfCard {
  slug: string;
  title: string;
  cover_url: string | null;
  courses_count: number;
  total_lessons: number;
  total_minutes: number;
  // Дочисляется после кэша — только для записанных на программу; null = не записан.
  my?: { percent: number; done_courses: number } | null;
}

/** Прогресс юзера по программам — одним агрегирующим запросом (не N+1).
 *  Считается по ВИДИМЫМ юзеру курсам: public + hidden с его enrollment.
 *  Продуктовое решение (ТЗ-105 v2): процент идёт по ВСЕМ видимым курсам,
 *  включая платные без доступа — независимо от записи на курс. */
async function loadPathsProgress(
  pathIds: string[],
  userId: string,
): Promise<Map<string, { percent: number; done_courses: number; total_courses: number }>> {
  const map = new Map<string, { percent: number; done_courses: number; total_courses: number }>();
  if (pathIds.length === 0) return map;
  const perCourse = `
      SELECT cpi.path_id, cpi.course_id,
        COUNT(cl.id) AS total,
        COUNT(CASE WHEN lp.lesson_id IS NOT NULL THEN 1 END) AS done
      FROM course_path_items cpi
      JOIN courses c ON c.id = cpi.course_id AND c.deleted_at IS NULL
      LEFT JOIN course_lessons cl ON cl.course_id = cpi.course_id
      LEFT JOIN lesson_progress lp ON lp.lesson_id = cl.id AND lp.user_id = $1
      WHERE ${process.env.USE_SQLITE === 'true'
          ? `cpi.path_id IN (${pathIds.map((_, i) => `$${i + 2}`).join(',')})`
          : 'cpi.path_id = ANY($2)'}
        AND (c.visibility = 'public'
             OR EXISTS (SELECT 1 FROM course_enrollments ce
                        WHERE ce.course_id = cpi.course_id AND ce.user_id = $1))
      GROUP BY cpi.path_id, cpi.course_id`;
  const params = process.env.USE_SQLITE === 'true' ? [userId, ...pathIds] : [userId, pathIds];
  const rows = await query(
    `WITH per_course AS (${perCourse})
     SELECT path_id,
       COALESCE(SUM(total), 0) AS total_lessons,
       COALESCE(SUM(done), 0) AS done_lessons,
       COUNT(*) AS total_courses,
       SUM(CASE WHEN total = done THEN 1 ELSE 0 END) AS done_courses
     FROM per_course GROUP BY path_id`,
    params,
  );
  for (const r of rows.rows) {
    const total = Number(r.total_lessons);
    const done = Number(r.done_lessons);
    map.set(r.path_id, {
      percent: total > 0 ? Math.round((done / total) * 100) : 100,
      done_courses: Number(r.done_courses),
      total_courses: Number(r.total_courses),
    });
  }
  return map;
}

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-251 «Дела урока»: кумулятивный виджет урока N — дела уроков 1..N
// (JOIN lessons(course_id) с position <= N). Статус считает сервер: done |
// overdue | running | idle | snoozed | muted; просрочка в днях —
// floor(now − deadline) (§4 ТЗ). Виден только записанному студенту.
// ═══════════════════════════════════════════════════════════════════════════

const TODO_DAY_MS = 24 * 60 * 60 * 1000;

interface LessonTodoItem {
  id: string;
  text: string;
  deadline_days: number;
  position: number;
  lesson_link_id: string | null;
  lesson_link: { id: string; position: number; title: string } | null;
  lesson_id: string;
  lesson_position: number;
  lesson_title: string;
  lesson_completed_at: string | null;
  /** Дней с момента прохождения урока-владельца (суффиксы групп виджета);
   *  null — урок ещё не пройден. */
  lesson_passed_days: number | null;
  status: 'done' | 'overdue' | 'running' | 'idle' | 'snoozed' | 'muted';
  days_left: number | null;
  overdue_days: number | null;
  done_at: string | null;
  snoozed_until: string | null;
  muted_at: string | null;
}

/** Дела уроков 1..position курса + прогресс студента (2 запроса, без N+1). */
async function buildLessonTodoWidget(
  userId: string,
  courseId: string,
  uptoPosition: number,
  allLessons: any[],
): Promise<{ items: LessonTodoItem[]; progress: { done: number; total: number } }> {
  const listsR = await query(
    `SELECT l.id AS lesson_id, l.position AS lesson_position, l.title AS lesson_title,
            tl.items, lp.completed_at
       FROM course_lessons l
       JOIN lesson_todo_lists tl ON tl.lesson_id = l.id
       LEFT JOIN lesson_progress lp ON lp.lesson_id = l.id AND lp.user_id = $2
      WHERE l.course_id = $1 AND l.position <= $3
      ORDER BY l.position ASC`,
    [courseId, userId, uptoPosition],
  );

  const flat: { row: any; it: any }[] = [];
  const itemIds: string[] = [];
  for (const row of listsR.rows) {
    const items = (parseDbJson<any[]>(row.items) || [])
      .slice()
      .sort((a: any, b: any) => Number(a?.position) - Number(b?.position));
    for (const it of items) {
      flat.push({ row, it });
      itemIds.push(String(it.id));
    }
  }

  const progMap = new Map<string, any>();
  if (itemIds.length > 0) {
    const ph = itemIds.map((_, i) => `$${i + 2}`).join(',');
    const progR = await query(
      `SELECT item_id, done_at, snoozed_until, muted_at FROM user_todo_progress
        WHERE user_id = $1 AND item_id IN (${ph})`,
      [userId, ...itemIds],
    );
    for (const p of progR.rows) progMap.set(String(p.item_id), p);
  }

  const lessonById = new Map(allLessons.map((l: any) => [String(l.id), l]));
  const nowMs = Date.now();
  let doneCount = 0;
  const items: LessonTodoItem[] = flat.map(({ row, it }) => {
    const prog = progMap.get(String(it.id));
    const doneAtMs = prog?.done_at ? dbMs(prog.done_at) : 0;
    const snoozedUntilMs = prog?.snoozed_until ? dbMs(prog.snoozed_until) : 0;
    const mutedAtMs = prog?.muted_at ? dbMs(prog.muted_at) : 0;
    if (doneAtMs) doneCount++;

    const completedAtMs = dbMs(row.completed_at);
    const deadlineMs = completedAtMs ? completedAtMs + Number(it.deadline_days) * TODO_DAY_MS : 0;
    const overdueDays = deadlineMs && nowMs > deadlineMs
      ? Math.floor((nowMs - deadlineMs) / TODO_DAY_MS)
      : null;
    const daysLeft = deadlineMs && nowMs <= deadlineMs
      ? Math.max(1, Math.ceil((deadlineMs - nowMs) / TODO_DAY_MS))
      : null;

    let status: LessonTodoItem['status'];
    if (doneAtMs) status = 'done';
    else if (mutedAtMs) status = 'muted';
    else if (snoozedUntilMs && snoozedUntilMs > nowMs) status = 'snoozed';
    else if (!completedAtMs) status = 'idle';
    else if (overdueDays !== null) status = 'overdue';
    else status = 'running';

    const link = it.lesson_link_id ? lessonById.get(String(it.lesson_link_id)) : null;
    return {
      id: String(it.id),
      text: String(it.text),
      deadline_days: Number(it.deadline_days),
      position: Number(it.position),
      lesson_link_id: it.lesson_link_id ?? null,
      lesson_link: link ? { id: link.id, position: Number(link.position), title: link.title } : null,
      lesson_id: row.lesson_id,
      lesson_position: Number(row.lesson_position),
      lesson_title: row.lesson_title,
      lesson_completed_at: row.completed_at ?? null,
      lesson_passed_days: completedAtMs
        ? Math.max(0, Math.floor((nowMs - completedAtMs) / TODO_DAY_MS))
        : null,
      status,
      days_left: daysLeft,
      overdue_days: overdueDays,
      done_at: prog?.done_at ?? null,
      snoozed_until: prog?.snoozed_until ?? null,
      muted_at: prog?.muted_at ?? null,
    };
  });

  items.sort((a, b) => a.lesson_position - b.lesson_position || a.position - b.position);
  return { items, progress: { done: doneCount, total: items.length } };
}

// ═══════════════════════════════════════════════════════════════════════════
// GET /api/education/paths — полка «Программы» витрины (ТЗ-105 v2).
// Кэш: ключ education:paths (5 мин), ТОЛЬКО публичная часть; my дочисляется после.
// Пусто → [] (фронт скрывает полку).
// ═══════════════════════════════════════════════════════════════════════════
router.get('/paths', optionalAuth, h(async (req, res) => {
  const userId = req.user?.userId;

  const produce = async (): Promise<PathShelfCard[]> => {
    const rows = await query(
      `SELECT p.slug, p.title, p.cover_url,
         (SELECT COUNT(*) FROM course_path_items i
            JOIN courses c ON c.id = i.course_id AND c.deleted_at IS NULL
           WHERE i.path_id = p.id) AS courses_count,
         (SELECT COUNT(*) FROM course_path_items i
            JOIN courses c ON c.id = i.course_id AND c.deleted_at IS NULL
            JOIN course_lessons cl ON cl.course_id = c.id
           WHERE i.path_id = p.id) AS total_lessons,
         (SELECT COALESCE(SUM(cl.duration_min), 0) FROM course_path_items i
            JOIN courses c ON c.id = i.course_id AND c.deleted_at IS NULL
            JOIN course_lessons cl ON cl.course_id = c.id
           WHERE i.path_id = p.id) AS total_minutes
       FROM course_paths p
       WHERE p.status = 'published' AND p.deleted_at IS NULL
       ORDER BY p.created_at DESC`,
    );
    return rows.rows.map((r: any) => ({
      slug: r.slug,
      title: r.title,
      cover_url: r.cover_url,
      courses_count: Number(r.courses_count),
      total_lessons: Number(r.total_lessons),
      total_minutes: Number(r.total_minutes),
    }));
  };

  const result = await getCached('paths', produce);

  if (userId) {
    const enrolledR = await query(
      `SELECT cpe.path_id, p.slug FROM course_path_enrollments cpe
       JOIN course_paths p ON p.id = cpe.path_id AND p.deleted_at IS NULL
       WHERE cpe.user_id = $1`,
      [userId],
    );
    const bySlug = new Map<string, string>(enrolledR.rows.map((r: any) => [r.slug, r.path_id]));
    if (bySlug.size > 0) {
      const progress = await loadPathsProgress([...bySlug.values()], userId);
      for (const card of result) {
        const pid = bySlug.get(card.slug);
        const pr = pid ? progress.get(pid) : undefined;
        card.my = pr ? { percent: pr.percent, done_courses: pr.done_courses } : null;
      }
    }
  }

  res.json(result);
}));

// ═══════════════════════════════════════════════════════════════════════════
// GET /api/education/paths/:slug — детальная страница программы (ТЗ-105 v2).
// Видимость items: публично — public; залогиненному — ещё его hidden-курсы;
// прочие hidden — только hidden_count (анти-энумерация, без названий).
// archived: записанным — с пометкой archived, остальным — 404.
// Анониму — без my*.
// ═══════════════════════════════════════════════════════════════════════════
router.get('/paths/:slug', optionalAuth, h(async (req, res) => {
  const userId = req.user?.userId;
  const pathR = await query(
    `SELECT id, title, slug, description, cover_url, status
     FROM course_paths WHERE slug = $1 AND deleted_at IS NULL`,
    [req.params.slug],
  );
  if (pathR.rows.length === 0) return fail(res, 404, 'Программа не найдена');
  const path = pathR.rows[0];

  // Админский preview (?preview_token=<JWT>) — «Глазами ученика» для
  // draft/archived (как у курса, education.ts выше).
  let previewAdmin = false;
  const previewToken = String(req.query.preview_token || '');
  if (previewToken) {
    try {
      const decoded = jwt.verify(previewToken, JWT_SECRET) as { userId: string };
      previewAdmin = await isAdminUser(decoded.userId);
    } catch {
      previewAdmin = false;
    }
  }

  const pathEnrollR = await query(
    `SELECT created_at FROM course_path_enrollments WHERE path_id = $1 AND user_id = $2`,
    [path.id, userId ?? null],
  );
  const pathEnrolled = !!userId && pathEnrollR.rows.length > 0;
  // draft — никому, кроме админского превью; archived — записанным и превью.
  if (path.status === 'draft' && !previewAdmin) {
    return fail(res, 404, 'Программа не найдена');
  }
  if (path.status === 'archived' && !pathEnrolled && !previewAdmin) {
    return fail(res, 404, 'Программа не найдена');
  }

  const itemsR = await query(
    `SELECT i.position, c.id, c.slug, c.title, c.size, c.price, c.cover_url,
            c.status, c.visibility,
       (SELECT COUNT(*) FROM course_lessons cl WHERE cl.course_id = c.id) AS lessons_count,
       (SELECT COALESCE(SUM(cl2.duration_min), 0) FROM course_lessons cl2 WHERE cl2.course_id = c.id) AS total_minutes,
       EXISTS (SELECT 1 FROM course_enrollments ce
               WHERE ce.course_id = c.id AND ce.user_id = $2) AS user_enrolled,
       (SELECT COUNT(*) FROM lesson_progress lp
          JOIN course_lessons cl3 ON cl3.id = lp.lesson_id
         WHERE cl3.course_id = c.id AND lp.user_id = $2) AS done_lessons
     FROM course_path_items i
     JOIN courses c ON c.id = i.course_id
     WHERE i.path_id = $1 AND c.deleted_at IS NULL
     ORDER BY i.position ASC`,
    [path.id, userId ?? null],
  );

  const rows = itemsR.rows;
  const visible = rows.filter((r: any) => r.visibility === 'public' || r.user_enrolled);
  const hiddenCount = rows.length - visible.length;

  const tariffMap = await loadCheapestTariffNames(visible.map((r: any) => r.id));
  const items = visible.map((r: any) => {
    const lessons = Number(r.lessons_count);
    const done = Number(r.done_lessons);
    const courseDone = done >= lessons; // курс без уроков считаем пройденным
    let my_status: string;
    if (r.user_enrolled) {
      my_status = courseDone ? 'completed' : (done > 0 ? 'in_progress' : 'available');
    } else {
      my_status = Number(r.price) > 0 ? 'needs_purchase' : 'available';
    }
    return {
      position: Number(r.position),
      slug: r.slug,
      title: r.title,
      size: r.size,
      cover_url: r.cover_url,
      price: Number(r.price),
      lessons_count: lessons,
      total_minutes: Number(r.total_minutes),
      included_tariffs: tariffMap.get(r.id) ?? null,
      my_status,
      progress: { done_lessons: done, total_lessons: lessons },
    };
  });

  const result: any = {
    slug: path.slug,
    title: path.title,
    description: path.description,
    cover_url: path.cover_url,
    status: path.status,
    archived: path.status === 'archived',
    courses_count: visible.length,
    hidden_count: hiddenCount,
    total_lessons: items.reduce((s: number, i: any) => s + i.lessons_count, 0),
    total_minutes: items.reduce((s: number, i: any) => s + i.total_minutes, 0),
    items,
  };

  if (userId) {
    const progress = await loadPathsProgress([path.id], userId);
    const pr = progress.get(path.id);
    const percent = pr?.percent ?? 0;
    const totalCourses = pr?.total_courses ?? 0;
    const doneCourses = pr?.done_courses ?? 0;
    // «Следующий курс»: первый по position непройденный из доступных
    // (записан или бесплатный) — мягкая последовательность, без блокировок.
    const next = visible.find((r: any) =>
      Number(r.done_lessons) < Number(r.lessons_count) &&
      (r.user_enrolled || Number(r.price) === 0));
    result.my = {
      enrolled: pathEnrolled,
      percent,
      done_courses: doneCourses,
      total_courses: totalCourses,
      completed: totalCourses > 0 && doneCourses === totalCourses,
      next_slug: next ? next.slug : null,
    };
  }

  res.json(result);
}));

// ═══════════════════════════════════════════════════════════════════════════
// POST /api/education/paths/:slug/enroll — запись на программу (ТЗ-105 v2).
// Идемпотентно: course_path_enrollments ON CONFLICT DO NOTHING, курсы —
// через существующий enroll-контур (source НЕ перезаписываем: покупка
// остаётся покупкой). Последовательные query() (SQLite-режим).
// Ответ {enrolled, already, needs_purchase} — slug'и курсов (для тостов).
// ═══════════════════════════════════════════════════════════════════════════
router.post('/paths/:slug/enroll', authMiddleware, h(async (req, res) => {
  const userId = req.user!.userId;
  const pathR = await query(
    `SELECT id, status, deleted_at FROM course_paths WHERE slug = $1`,
    [req.params.slug],
  );
  if (pathR.rows.length === 0 || pathR.rows[0].deleted_at) {
    return fail(res, 404, 'Программа не найдена');
  }
  const path = pathR.rows[0];
  const pathEnrollR = await query(
    `SELECT 1 FROM course_path_enrollments WHERE path_id = $1 AND user_id = $2`,
    [path.id, userId],
  );
  const pathEnrolled = pathEnrollR.rows.length > 0;
  // Запись только на published (записанным — идемпотентный повтор ок).
  if (path.status !== 'published' && !pathEnrolled) {
    return fail(res, 404, 'Программа не найдена');
  }

  await query(
    `INSERT INTO course_path_enrollments (path_id, user_id)
     VALUES ($1, $2)
     ON CONFLICT (path_id, user_id) DO NOTHING`,
    [path.id, userId],
  );

  const itemsR = await query(
    `SELECT c.id, c.slug, c.price, c.visibility
     FROM course_path_items i
     JOIN courses c ON c.id = i.course_id
     WHERE i.path_id = $1 AND c.deleted_at IS NULL
     ORDER BY i.position ASC`,
    [path.id],
  );
  const items = itemsR.rows;

  const enrolledCoursesR = await query(
    `SELECT course_id FROM course_enrollments WHERE user_id = $1`,
    [userId],
  );
  const enrolledSet = new Set<string>(enrolledCoursesR.rows.map((r: any) => r.course_id));

  // Одна подписка на все платные курсы программы (как в enroll курса, :1046)
  const subscription = await getUserSubscription(userId);
  const tariffByCourse = new Map<string, Set<string>>();
  const paidItems = items.filter((i: any) => Number(i.price) > 0);
  if (paidItems.length > 0) {
    const paidIds = paidItems.map((i: any) => i.id);
    let tariffRows: { course_id: string; plan_id: string }[];
    if (process.env.USE_SQLITE === 'true') {
      const ph = paidIds.map((_, i) => `$${i + 1}`).join(',');
      tariffRows = (await query(
        `SELECT course_id, plan_id FROM course_tariffs WHERE course_id IN (${ph})`,
        paidIds,
      )).rows;
    } else {
      tariffRows = (await query(
        `SELECT course_id, plan_id FROM course_tariffs WHERE course_id = ANY($1)`,
        [paidIds],
      )).rows;
    }
    for (const t of tariffRows) {
      if (!tariffByCourse.has(t.course_id)) tariffByCourse.set(t.course_id, new Set());
      tariffByCourse.get(t.course_id)!.add(t.plan_id);
    }
  }
  const subCovers = (courseId: string): boolean => !!(
    subscription.active &&
    subscription.plan !== 'free' &&
    tariffByCourse.get(courseId)?.has(subscription.plan)
  );

  const enrolled: string[] = [];
  const already: string[] = [];
  const needs_purchase: string[] = [];
  for (const item of items) {
    if (enrolledSet.has(item.id)) { already.push(item.slug); continue; }
    if (item.visibility === 'hidden') continue; // скрытый без записи — пропуск
    if (Number(item.price) === 0 || subCovers(item.id)) {
      const source = Number(item.price) === 0 ? 'free' : 'subscription';
      await query(
        `INSERT INTO course_enrollments (user_id, course_id, source)
         VALUES ($1, $2, $3)
         ON CONFLICT (user_id, course_id) DO NOTHING`,
        [userId, item.id, source],
      );
      enrolled.push(item.slug);
      if (source === 'subscription') {
        logUserEvent(userId, 'education.enroll_subscribed', { course_id: item.id });
      }
    } else {
      needs_purchase.push(item.slug);
    }
  }

  res.json({ enrolled, already, needs_purchase });
}));

// ═══════════════════════════════════════════════════════════════════════════
// DELETE /api/education/paths/:slug/enroll — отписка от программы (ТЗ-105 v2).
// Удаляется ТОЛЬКО course_path_enrollments: записи на курсы и прогресс
// сохраняются (осознанное решение — «отписка ≠ разборка»).
// ═══════════════════════════════════════════════════════════════════════════
router.delete('/paths/:slug/enroll', authMiddleware, h(async (req, res) => {
  const userId = req.user!.userId;
  const pathR = await query(
    `SELECT id, deleted_at FROM course_paths WHERE slug = $1`,
    [req.params.slug],
  );
  if (pathR.rows.length === 0 || pathR.rows[0].deleted_at) {
    return fail(res, 404, 'Программа не найдена');
  }
  await query(
    `DELETE FROM course_path_enrollments WHERE path_id = $1 AND user_id = $2`,
    [pathR.rows[0].id, userId],
  );
  res.status(204).end();
}));

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-107 v3 — Граф знаний: глобальная карта и локальный граф курса.
// Фичефлаг EDUCATION_GRAPH_ENABLED: выключен → 404 (критерий 6).
// Анти-энумерация (критерий 5): hidden-курсы/уроки — только записанному.
// Координаты НЕ храним: layout детерминированный на фронте от id (принцип v1).
// ═══════════════════════════════════════════════════════════════════════════

// GET /api/education/graph — глобальная «Карта знаний» (все published-курсы,
// уроки орбитой, рёбра из снапшота ночной джобы). Кэш 5 мин на процесс.
router.get('/graph', optionalAuth, h(async (req, res) => {
  if (!isEducationGraphEnabled()) return fail(res, 404, 'Not found');
  const userId = req.user?.userId ?? null;
  const payload = await getGraphCached(`global:${userId ?? 'anon'}`, () => buildGlobalGraph(userId));
  res.json(payload);
}));

async function buildGlobalGraph(userId: string | null) {
  const enrolledR = userId
    ? await query(`SELECT course_id FROM course_enrollments WHERE user_id = $1`, [userId])
    : { rows: [] as any[] };
  const enrolledSet = new Set(enrolledR.rows.map((r: any) => r.course_id));

  const coursesR = await query(
    `SELECT id, slug, title, type, visibility FROM courses
      WHERE status = 'published' AND deleted_at IS NULL`,
    [],
  );
  // Анти-энумерация: hidden без записи не светимся ни в узлах, ни в рёбрах
  const courses = coursesR.rows.filter((c: any) => c.visibility !== 'hidden' || enrolledSet.has(c.id));
  if (courses.length === 0) return { graph: null };
  const courseIds = courses.map((c: any) => c.id);
  const courseVisible = new Set(courseIds);

  const lessonsR = await query(
    `SELECT id, course_id, title, unlock_after_days FROM course_lessons
      WHERE course_id IN (SELECT id FROM courses WHERE status = 'published' AND deleted_at IS NULL)
      ORDER BY course_id, position`,
    [],
  );
  const lessons = lessonsR.rows.filter((l: any) => courseVisible.has(l.course_id));
  if (lessons.length === 0) return { graph: null };
  const lessonVisible = new Set(lessons.map((l: any) => l.id));

  // Рёбра снапшота — только между видимыми узлами
  const lessonEdgesR = await query(
    `SELECT lesson_a, lesson_b, sim FROM lesson_similarity`, [],
  );
  const lessonEdges = lessonEdgesR.rows.filter((e: any) => lessonVisible.has(e.lesson_a) && lessonVisible.has(e.lesson_b));
  const courseEdgesR = await query(
    `SELECT course_a, course_b, sim FROM course_similarity`, [],
  );
  const courseEdges = courseEdgesR.rows.filter((e: any) => courseVisible.has(e.course_a) && courseVisible.has(e.course_b));

  // Мета узлов: уроки/студенты/тарифы
  const countsR = await query(
    `SELECT course_id, COUNT(*) AS n FROM course_lessons GROUP BY course_id`, [],
  );
  const lessonsCount = new Map(countsR.rows.map((r: any) => [r.course_id, Number(r.n)]));
  const studentsR = await query(
    `SELECT course_id, COUNT(*) AS n FROM course_enrollments GROUP BY course_id`, [],
  );
  const students = new Map(studentsR.rows.map((r: any) => [r.course_id, Number(r.n)]));
  const activePlans = await getActivePlans();
  const tariffR = await query(`SELECT course_id, plan_id FROM course_tariffs`, []);
  const tariffByCourse = new Map<string, string[]>();
  for (const t of tariffR.rows) {
    if (!tariffByCourse.has(t.course_id)) tariffByCourse.set(t.course_id, []);
    tariffByCourse.get(t.course_id)!.push(t.plan_id);
  }

  // Прогресс текущего юзера (кольцо прогресса, подсветка точек)
  let myProgress: Record<string, string> | undefined;
  let myCourses: string[] | undefined;
  if (userId) {
    myCourses = courseIds.filter(id => enrolledSet.has(id));
    const doneRows = (await query(
      process.env.USE_SQLITE === 'true'
        ? `SELECT lp.lesson_id FROM lesson_progress lp
             JOIN course_lessons l ON l.id = lp.lesson_id
            WHERE lp.user_id = $1 AND l.course_id IN (${courseIds.map((_, i) => `$${i + 2}`).join(',')})`
        : `SELECT lp.lesson_id FROM lesson_progress lp
             JOIN course_lessons l ON l.id = lp.lesson_id
            WHERE lp.user_id = $1 AND l.course_id = ANY($2)`,
      process.env.USE_SQLITE === 'true' ? [userId, ...courseIds] : [userId, courseIds],
    )).rows;
    const doneSet = new Set(doneRows.map((r: any) => r.lesson_id));

    // current = первый непройденный урок каждого записанного курса;
    // drip-замок — по правилам ТЗ-100 v13 (per-lesson unlock_after_days vs tenure)
    const subscription = await getUserSubscription(userId);
    const dripRows = (await query(
      process.env.USE_SQLITE === 'true'
        ? `SELECT id FROM courses WHERE subscription_unlock_mode = 'drip' AND id IN (${courseIds.map((_, i) => `$${i + 1}`).join(',')})`
        : `SELECT id FROM courses WHERE id = ANY($1) AND subscription_unlock_mode = 'drip'`,
      process.env.USE_SQLITE === 'true' ? courseIds : [courseIds],
    )).rows;
    const dripCourseIds = new Set(dripRows.map((r: any) => r.id));
    let tenureDays = 0;
    const hasDripEnroll = myCourses.some(id => dripCourseIds.has(id));
    if (hasDripEnroll && subscription.active) tenureDays = await subscriptionTenureDays(userId);

    myProgress = {};
    for (const cid of myCourses) {
      const courseLessons = lessons.filter((l: any) => l.course_id === cid);
      let currentMarked = false;
      for (const l of courseLessons) {
        if (doneSet.has(l.id)) { myProgress[l.id] = 'done'; continue; }
        if (!currentMarked) { myProgress[l.id] = 'current'; currentMarked = true; continue; }
        // Замок только drip-курсов по tenure; остальные открытые — без записи
        if (dripCourseIds.has(cid) && subscription.active && Number(l.unlock_after_days) > 0 && tenureDays < Number(l.unlock_after_days)) {
          myProgress[l.id] = 'locked';
        }
      }
    }
  }

  return {
    graph: {
      nodes: {
        courses: courses.map((c: any) => ({
          id: c.id,
          slug: c.slug,
          title: c.title,
          situational: c.type === 'situational',
          lessons_count: lessonsCount.get(c.id) || 0,
          students: students.get(c.id) || 0,
          included_tariffs: (tariffByCourse.get(c.id) || []).filter(p => activePlans.some(ap => (ap as any).id === p)),
        })),
        lessons: lessons.map((l: any) => ({ id: l.id, course_id: l.course_id, title: l.title })),
      },
      edges: {
        courses: courseEdges.map((e: any) => ({ a: e.course_a, b: e.course_b, sim: Number(e.sim) })),
        lessons: lessonEdges.map((e: any) => ({ a: e.lesson_a, b: e.lesson_b, sim: Number(e.sim) })),
      },
      ...(myProgress ? { my_progress: myProgress } : {}),
      ...(myCourses ? { my_courses: myCourses } : {}),
    },
  };
}

// GET /api/education/courses/:slug/graph — локальный «Граф знаний» курса:
// уроки курса + смысловые рёбра + рекомендации из других курсов (топ-6).
router.get('/courses/:slug/graph', optionalAuth, h(async (req, res) => {
  if (!isEducationGraphEnabled()) return fail(res, 404, 'Not found');
  const userId = req.user?.userId ?? null;
  const payload = await getGraphCached(`course:${req.params.slug}:${userId ?? 'anon'}`, async () => {
    const courseR = await query(
      `SELECT * FROM courses WHERE slug = $1 AND status = 'published' AND deleted_at IS NULL`,
      [req.params.slug],
    );
    if (courseR.rows.length === 0) return { graph: null };
    const c = courseR.rows[0];
    const enrollment = userId
      ? await query(`SELECT source FROM course_enrollments WHERE user_id = $1 AND course_id = $2`, [userId, c.id])
      : { rows: [] as any[] };
    const enrolled = enrollment.rows.length > 0;
    if (c.visibility === 'hidden' && !enrolled) return { graph: null };

    const lessonsR = await query(
      `SELECT id, title, position, is_free_preview, unlock_after_days
         FROM course_lessons WHERE course_id = $1 ORDER BY position ASC`,
      [c.id],
    );
    const lessons = lessonsR.rows;

    // ─── Состояния уроков ───
    let subscription: any = null;
    let tenureDays = 0;
    if (enrolled && enrollment.rows[0].source === 'subscription' && c.subscription_unlock_mode === 'drip') {
      subscription = await getUserSubscription(userId!);
      if (subscription.active) tenureDays = await subscriptionTenureDays(userId!);
    }
    const doneSet = new Set<string>();
    if (enrolled) {
      const doneR = await query(
        `SELECT lesson_id FROM lesson_progress WHERE user_id = $1`, [userId],
      );
      for (const r of doneR.rows) doneSet.add(r.lesson_id);
    }
    let currentMarked = false;
    const nodes = lessons.map((l: any) => {
      let state: string;
      if (doneSet.has(l.id)) {
        state = 'done';
      } else if (!enrolled) {
        // Гость: free_preview открыт (показываем как «current» — доступен),
        // остальные закрыты (критерий: «гостю — locked кроме free_preview»)
        state = boolDb(l.is_free_preview) ? 'current' : 'locked';
      } else if (!currentMarked) {
        state = 'current';
        currentMarked = true;
      } else if (
        c.subscription_unlock_mode === 'drip' &&
        enrollment.rows[0].source === 'subscription' &&
        subscription?.active &&
        Number(l.unlock_after_days) > 0 &&
        tenureDays < Number(l.unlock_after_days)
      ) {
        state = 'locked';
      } else {
        // Отступление от буквы ТЗ: состояния done/current/locked не покрывают
        // «записан, не drip, урок открыт, но не текущий» — вводим 'open'
        state = 'open';
      }
      return { id: l.id, title: l.title, position: Number(l.position), state };
    });

    // ─── Рёбра ───
    const lessonIds = lessons.map((l: any) => l.id);
    const lessonSet = new Set(lessonIds);
    const structPairs: number[][] = [];
    for (let i = 0; i + 1 < lessons.length; i++) {
      structPairs.push([Number(lessons[i].position), Number(lessons[i + 1].position)]);
    }
    const semR = await query(
      `SELECT lesson_a, lesson_b, sim FROM lesson_similarity
        WHERE (lesson_a IN (SELECT id FROM course_lessons WHERE course_id = $1)
           OR lesson_b IN (SELECT id FROM course_lessons WHERE course_id = $1))`,
      [c.id],
    );
    const semantic: { a: string; b: string; sim: number }[] = [];
    const recCandidates: { lessonId: string; otherId: string; sim: number }[] = [];
    for (const e of semR.rows) {
      const aIn = lessonSet.has(e.lesson_a);
      const bIn = lessonSet.has(e.lesson_b);
      if (aIn && bIn) {
        semantic.push({ a: e.lesson_a, b: e.lesson_b, sim: Number(e.sim) });
      } else if (aIn !== bIn) {
        recCandidates.push({ lessonId: aIn ? e.lesson_a : e.lesson_b, otherId: aIn ? e.lesson_b : e.lesson_a, sim: Number(e.sim) });
      }
    }
    semantic.sort((x, y) => y.sim - x.sim);
    recCandidates.sort((x, y) => y.sim - x.sim);

    // ─── Рекомендации: целевой урок → его курс (published/видимый) ───
    const topCandidates = recCandidates.slice(0, 20);
    const recommendations: any[] = [];
    const seenCourses = new Set<string>();
    for (const cand of topCandidates) {
      if (recommendations.length >= 6) break;
      const otherR = await query(
        `SELECT l.id, l.title, l.position, co.id AS course_id, co.slug, co.title AS course_title,
                co.visibility, co.status, co.deleted_at
           FROM course_lessons l JOIN courses co ON co.id = l.course_id
          WHERE l.id = $1`,
        [cand.otherId],
      );
      if (otherR.rows.length === 0) continue;
      const o = otherR.rows[0];
      if (o.status !== 'published' || o.deleted_at) continue;
      const otherEnrolled = userId
        ? (await query(`SELECT 1 FROM course_enrollments WHERE user_id = $1 AND course_id = $2`, [userId, o.course_id])).rows.length > 0
        : false;
      if (o.visibility === 'hidden' && !otherEnrolled) continue;
      if (seenCourses.has(o.course_id) && recommendations.length >= 3) continue; // максимум 3 на один чужой курс
      seenCourses.add(o.course_id);

      // Общие теги курсов — «почему связаны» (до 3 названий)
      const tagsR = await query(
        `SELECT udt.tag_name FROM course_tags a
           JOIN course_tags b ON b.tag_id = a.tag_id AND b.course_id = $1
           LEFT JOIN user_defined_tags udt ON udt.tag_id = a.tag_id
          WHERE a.course_id = $2
          ORDER BY udt.tag_name LIMIT 3`,
        [c.id, o.course_id],
      );
      const sharedTags = tagsR.rows.map((t: any) => t.tag_name).filter(Boolean);

      recommendations.push({
        lesson_id: o.id,
        title: o.title,
        course: { slug: o.slug, title: o.course_title },
        sim: cand.sim,
        ...(sharedTags.length ? { shared_tags: sharedTags } : {}),
      });
    }

    return {
      graph: {
        lessons: nodes,
        edges_structural: structPairs,
        edges_semantic: semantic,
        recommendations,
      },
    };
  });
  if (!payload.graph) return fail(res, 404, 'Курс не найден');
  res.json(payload);
}));

// ═══════════════════════════════════════════════════════════════════════════
// GET /api/education/my — мои курсы (критерий 6)
// ═══════════════════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-251: карточка «Следующий шаг» — самое горячее открытое дело курса.
// Просроченные и ближайшие по сроку в приоритете; muted и snoozed ПРОПУСКАЮТСЯ;
// открытых нет → null. Прогресс done/total — по всем делам курса.
// Один запрос на все курсы студента (без N+1), разворачиваем items в JS.
// ═══════════════════════════════════════════════════════════════════════════

// Контракт карточки — фронт (CourseTodoNext в educationApi.ts). lesson_slug —
// id урока-владельца (роут /education/lesson/:id, slug у уроков нет).
interface TodoNext {
  id: string;
  text: string;
  course_slug: string;
  course_title: string;
  lesson_slug: string;
  status: 'overdue' | 'running';
  days_left: number | null;
  overdue_days: number | null;
  done: number;
  total: number;
}

async function loadTodoNextByCourse(userId: string): Promise<Map<string, TodoNext>> {
  const map = new Map<string, TodoNext>();
  const r = await query(
    `SELECT ce.course_id, c.slug AS course_slug, c.title AS course_title,
            l.id AS lesson_id, l.position AS lesson_position, l.title AS lesson_title,
            tl.items, lp.completed_at
       FROM course_enrollments ce
       JOIN courses c ON c.id = ce.course_id
       JOIN course_lessons l ON l.course_id = ce.course_id
       JOIN lesson_todo_lists tl ON tl.lesson_id = l.id
       LEFT JOIN lesson_progress lp ON lp.lesson_id = l.id AND lp.user_id = ce.user_id
      WHERE ce.user_id = $1`,
    [userId],
  );

  const allItemIds: string[] = [];
  const rows: { course_id: string; course_slug: string; course_title: string; lesson_id: string; lesson_position: number; lesson_title: string; items: any[]; completed_at: string | null }[] = [];
  for (const row of r.rows) {
    const items = (parseDbJson<any[]>(row.items) || [])
      .slice()
      .sort((a: any, b: any) => Number(a?.position) - Number(b?.position));
    for (const it of items) allItemIds.push(String(it.id));
    rows.push({
      course_id: row.course_id,
      course_slug: row.course_slug,
      course_title: row.course_title,
      lesson_id: row.lesson_id,
      lesson_position: Number(row.lesson_position),
      lesson_title: row.lesson_title,
      items,
      completed_at: row.completed_at ?? null,
    });
  }

  const progMap = new Map<string, any>();
  if (allItemIds.length > 0) {
    const ph = allItemIds.map((_, i) => `$${i + 2}`).join(',');
    const progR = await query(
      `SELECT item_id, done_at, snoozed_until, muted_at FROM user_todo_progress
        WHERE user_id = $1 AND item_id IN (${ph})`,
      [userId, ...allItemIds],
    );
    for (const p of progR.rows) progMap.set(String(p.item_id), p);
  }

  const nowMs = Date.now();
  // course_id → { done, total, hottest }
  const acc = new Map<string, { done: number; total: number; hottest: (TodoNext & { deadlineMs: number }) | null }>();
  for (const row of rows) {
    if (!acc.has(row.course_id)) acc.set(row.course_id, { done: 0, total: 0, hottest: null });
    const entry = acc.get(row.course_id)!;
    const completedAtMs = dbMs(row.completed_at);
    for (const it of row.items) {
      entry.total++;
      const prog = progMap.get(String(it.id));
      if (prog?.done_at) { entry.done++; continue; }
      // muted/snoozed пропускаем (в т.ч. в выборе «горячего»)
      if (prog?.muted_at) continue;
      if (prog?.snoozed_until && dbMs(prog.snoozed_until) > nowMs) continue;
      // idle (урок не пройден) — не горячее: карточка только про реальные сроки
      if (!completedAtMs) continue;
      const deadlineMs = completedAtMs + Number(it.deadline_days) * TODO_DAY_MS;
      const overdueDays = nowMs > deadlineMs ? Math.floor((nowMs - deadlineMs) / TODO_DAY_MS) : null;
      const daysLeft = nowMs <= deadlineMs ? Math.max(1, Math.ceil((deadlineMs - nowMs) / TODO_DAY_MS)) : null;
      const candidate = {
        id: String(it.id),
        text: String(it.text),
        course_slug: row.course_slug,
        course_title: row.course_title,
        lesson_slug: row.lesson_id,
        status: (overdueDays !== null ? 'overdue' : 'running') as 'overdue' | 'running',
        days_left: daysLeft,
        overdue_days: overdueDays,
        done: 0,
        total: 0,
        deadlineMs,
      };
      // «Самое горячее» = ближайший дедлайн (просроченные — самый маленький
      // дедлайн, т.е. самые залежавшиеся — первые)
      if (!entry.hottest || candidate.deadlineMs < entry.hottest.deadlineMs) {
        entry.hottest = candidate;
      }
    }
  }

  for (const [courseId, entry] of acc) {
    if (!entry.hottest) continue;
    const { deadlineMs: _omit, ...todoNext } = entry.hottest;
    map.set(courseId, { ...todoNext, done: entry.done, total: entry.total });
  }
  return map;
}

router.get('/my', authMiddleware, h(async (req, res) => {
  const userId = req.user!.userId;
  const rows = await query(
    `WITH mc AS (
       SELECT c.id, c.slug, c.title, c.type, c.size, c.price, c.badges, c.cover_url,
              c.status, c.visibility, ce.source, ce.created_at AS enrolled_at,
         (SELECT COUNT(*) FROM course_lessons cl WHERE cl.course_id = c.id) AS total_lessons,
         (SELECT COUNT(*) FROM lesson_progress lp
            JOIN course_lessons cl ON cl.id = lp.lesson_id
           WHERE lp.user_id = ce.user_id AND cl.course_id = c.id) AS completed_lessons,
         (SELECT cl.id FROM course_lessons cl
            WHERE cl.course_id = c.id
              AND NOT EXISTS (SELECT 1 FROM lesson_progress lp
                               WHERE lp.lesson_id = cl.id AND lp.user_id = ce.user_id)
            ORDER BY cl.position ASC
            LIMIT 1) AS next_lesson_id,
         -- ТЗ-234: стоп-точка (последний просмотренный непройденный) и первый
         -- пропуск (не пройден И не просмотрен) — id + position каждого.
         -- Правило выбора resume — в маппинге ответа (§1 ТЗ-234).
         (SELECT lv.lesson_id FROM lesson_last_view lv
            JOIN course_lessons clv ON clv.id = lv.lesson_id
           WHERE lv.user_id = ce.user_id AND clv.course_id = c.id
             AND NOT EXISTS (SELECT 1 FROM lesson_progress lpv
                              WHERE lpv.lesson_id = lv.lesson_id AND lpv.user_id = ce.user_id)
           ORDER BY lv.viewed_at DESC
           LIMIT 1) AS resume_viewed_id,
         (SELECT clv.position FROM lesson_last_view lv
            JOIN course_lessons clv ON clv.id = lv.lesson_id
           WHERE lv.user_id = ce.user_id AND clv.course_id = c.id
             AND NOT EXISTS (SELECT 1 FROM lesson_progress lpv
                              WHERE lpv.lesson_id = lv.lesson_id AND lpv.user_id = ce.user_id)
           ORDER BY lv.viewed_at DESC
           LIMIT 1) AS resume_viewed_position,
         (SELECT clg.id FROM course_lessons clg
           WHERE clg.course_id = c.id
             AND NOT EXISTS (SELECT 1 FROM lesson_progress lpg
                              WHERE lpg.lesson_id = clg.id AND lpg.user_id = ce.user_id)
             AND NOT EXISTS (SELECT 1 FROM lesson_last_view lvg
                              WHERE lvg.lesson_id = clg.id AND lvg.user_id = ce.user_id)
           ORDER BY clg.position ASC
           LIMIT 1) AS first_gap_id,
         (SELECT clg.position FROM course_lessons clg
           WHERE clg.course_id = c.id
             AND NOT EXISTS (SELECT 1 FROM lesson_progress lpg
                              WHERE lpg.lesson_id = clg.id AND lpg.user_id = ce.user_id)
             AND NOT EXISTS (SELECT 1 FROM lesson_last_view lvg
                              WHERE lvg.lesson_id = clg.id AND lvg.user_id = ce.user_id)
           ORDER BY clg.position ASC
           LIMIT 1) AS first_gap_position,
         (SELECT MAX(lp2.completed_at) FROM lesson_progress lp2
            JOIN course_lessons cl2 ON cl2.id = lp2.lesson_id
           WHERE lp2.user_id = ce.user_id AND cl2.course_id = c.id) AS last_activity,
         -- ТЗ-105 v2: курс записан ТОЛЬКО через программу (есть course_path_items
         -- программы, на которую юзер записан) — фронт прячет из общего списка.
         EXISTS (SELECT 1 FROM course_path_items cpi
                   JOIN course_path_enrollments cpe ON cpe.path_id = cpi.path_id
                  WHERE cpi.course_id = c.id AND cpe.user_id = ce.user_id) AS via_path
       FROM course_enrollments ce
       JOIN courses c ON c.id = ce.course_id
       WHERE ce.user_id = $1 AND c.deleted_at IS NULL
     )
     SELECT * FROM mc
     ORDER BY (last_activity IS NULL), last_activity DESC, enrolled_at DESC`,
    [userId],
  );

  // ТЗ-105 v2: «Мои программы» — программы, на которые юзер записан, с прогрессом.
  const pathsR = await query(
    `SELECT cpe.path_id, p.slug, p.title, p.cover_url
     FROM course_path_enrollments cpe
     JOIN course_paths p ON p.id = cpe.path_id AND p.deleted_at IS NULL
     WHERE cpe.user_id = $1
     ORDER BY cpe.created_at DESC`,
    [userId],
  );
  const pathsProgress = await loadPathsProgress(pathsR.rows.map((r: any) => r.path_id), userId);
  const paths = pathsR.rows.map((r: any) => {
    const pr = pathsProgress.get(r.path_id);
    return {
      slug: r.slug,
      title: r.title,
      cover_url: r.cover_url,
      percent: pr?.percent ?? 0,
      done_courses: pr?.done_courses ?? 0,
      total_courses: pr?.total_courses ?? 0,
    };
  });

  // ТЗ-251: самое горячее открытое дело по каждому курсу (карточка
  // «Следующий шаг» на главной) — один запрос на все курсы, без N+1.
  const todoNextByCourse = await loadTodoNextByCourse(userId);

  // Формат ответа изменился с массива на {courses, paths} (ТЗ-105 v2) —
  // см. отчёт по этапу (а): фронт «Моих курсов» требует одноимённой правки.
  res.json({
    courses: rows.rows.map((r: any) => {
    const total = Number(r.total_lessons);
    const completed = Number(r.completed_lessons);
    return {
      id: r.id,
      slug: r.slug,
      title: r.title,
      type: r.type,
      size: r.size,
      price: Number(r.price),
      badges: parseDbJson<string[]>(r.badges) || [],
      cover_url: r.cover_url,
      status: r.status,
      visibility: r.visibility,
      via_path: !!r.via_path,
      enrollment_source: r.source,
      enrolled_at: r.enrolled_at,
      next_lesson_id: r.next_lesson_id ?? null,
      // ТЗ-234: resume с проверкой пропусков (§1 ТЗ-234): пропуск раньше
      // стоп-точки → пропуск; иначе стоп-точка; ничего не просмотрено → null
      resume_lesson_id:
        r.resume_viewed_id == null
          ? null
          : r.first_gap_id != null && Number(r.first_gap_position) < Number(r.resume_viewed_position)
            ? r.first_gap_id
            : r.resume_viewed_id,
      last_activity: r.last_activity ?? null,
      // ТЗ-251: карточка «Следующий шаг» (null — нет открытых дел)
      todo_next: todoNextByCourse.get(r.id) ?? null,
      progress: {
        completed_lessons: completed,
        total_lessons: total,
        percent: total > 0 ? Math.round((completed / total) * 100) : 0,
      },
    };
    }),
    paths,
  });
}));

// ═══════════════════════════════════════════════════════════════════════════
// POST /api/education/courses/:slug/enroll — самозапись на курс.
// price=0 → source='free'; price>0 + активная подписка с планом из
// course_tariffs → source='subscription' (ТЗ-106 Задача 1); иначе 409.
// Идемпотентно (UNIQUE(user_id, course_id), ON CONFLICT DO NOTHING).
// hidden-курсы — 404 (анти-энумерация, как в карточке курса).
// ═══════════════════════════════════════════════════════════════════════════
router.post('/courses/:slug/enroll', authMiddleware, h(async (req, res) => {
  const userId = req.user!.userId;
  const courseR = await query(
    `SELECT id, title, price, status, visibility, deleted_at FROM courses WHERE slug = $1`,
    [req.params.slug],
  );
  if (courseR.rows.length === 0 || courseR.rows[0].deleted_at) {
    return fail(res, 404, 'Курс не найден');
  }
  const c = courseR.rows[0];
  if (c.status !== 'published') return fail(res, 404, 'Курс не найден');
  if (c.visibility === 'hidden') return fail(res, 404, 'Курс не найден');

  // ТЗ-184: правила записи — общий код с автозаписью из test/complete
  // (access.ts ensureEnrollment). Ручной триггер не логирует education.enroll_auto.
  const ensured = await ensureEnrollment(userId, { id: c.id, price: c.price }, 'manual');
  if (!ensured.enrolled) {
    return fail(res, 409, 'Платный курс: запись открывается после покупки');
  }
  res.json({ enrolled: true, course_id: c.id, source: ensured.source });
}));

// ═══════════════════════════════════════════════════════════════════════════
// DELETE /api/education/courses/:slug/enroll — самоотписка студента (ТЗ-185).
// Курс: 404 только при отсутствии/удалении (статус/видимость не проверяем —
// от архивного курса тоже можно отписаться). Записи нет → 204 (идемпотентно,
// без утечки информации о чужих записях). purchase → 409 (доступ привязан
// к оплате). Прогресс (lesson_progress) не трогаем — при повторной записи
// вернётся. Событие education.unenroll (аналитика, в TG-алерты не добавляем).
// ТЗ-251: user_todo_progress тоже НЕ удаляем — лестница выхода «покинуть
// курс» предполагает возврат с сохранением прогресса и таймеров (правило
// 6§1); виджет/главная/пуш-job перестают видеть дела естественно, т.к.
// студент не записан (JOIN course_enrollments).
// ═══════════════════════════════════════════════════════════════════════════
router.delete('/courses/:slug/enroll', authMiddleware, h(async (req, res) => {
  const userId = req.user!.userId;
  const courseR = await query(
    `SELECT id, deleted_at FROM courses WHERE slug = $1`,
    [req.params.slug],
  );
  if (courseR.rows.length === 0 || courseR.rows[0].deleted_at) {
    return fail(res, 404, 'Курс не найден');
  }
  const courseId = courseR.rows[0].id;

  const enrR = await query(
    `DELETE FROM course_enrollments
     WHERE user_id = $1 AND course_id = $2
       AND source <> 'purchase'
     RETURNING source`,
    [userId, courseId],
  );
  if (enrR.rows.length === 0) {
    // Нет записи ИЛИ курс куплен — не различаем ответом (анти-перебор).
    const ownR = await query(
      `SELECT source FROM course_enrollments
       WHERE user_id = $1 AND course_id = $2`,
      [userId, courseId],
    );
    if (ownR.rows.length > 0) {
      return fail(res, 409, 'Курс куплен: отписка невозможна, доступ привязан к оплате');
    }
    return res.status(204).end();
  }

  logUserEvent(userId, 'education.unenroll', {
    course_id: courseId,
    source: enrR.rows[0].source,
  }).catch(() => { /* fire-and-forget, как соседние вызовы */ });
  return res.status(204).end();
}));

// ═══════════════════════════════════════════════════════════════════════════
// GET /api/education/courses/:slug/news — «Курс в новостях» (свежие 5)
// ═══════════════════════════════════════════════════════════════════════════
router.get('/courses/:slug/news', h(async (req, res) => {
  const courseR = await query(
    `SELECT id, visibility FROM courses WHERE slug = $1`, [req.params.slug],
  );
  if (courseR.rows.length === 0) return fail(res, 404, 'Курс не найден');
  const course = courseR.rows[0];
  // Скрытый курс: привязки хранятся, но в публичной выдаче не показываются (v9)
  if (course.visibility === 'hidden') return res.json([]);
  const rows = await query(
    `SELECT n.id, n.slug, n.title_ru, n.published_at
     FROM news_course_links l JOIN news n ON n.id = l.news_id
     WHERE l.course_id = $1
     ORDER BY n.published_at DESC
     LIMIT 5`,
    [course.id],
  );
  res.json(rows.rows.map((r: any) => ({
    id: r.id, slug: r.slug, title_ru: r.title_ru, published_at: r.published_at,
  })));
}));

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-103 v2, Задача 7 — календарный мэтчинг (публичные эндпоинты, правила
// по тегам, без LLM/эмбеддингов). Без auth, под разумным rate limit.
// Все три — 404 при выключенном EDUCATION_MATCH_ENABLED (Задача 6/критерий 15).
// Прошедшие события нигде не показываем.
// ═══════════════════════════════════════════════════════════════════════════

/** Теги события: tag_ids — TEXT-JSON (парсинг как в calendar.ts:648). */
function parseEventTagIds(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === 'string' && value) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
}

// GET /api/education/calendar-today — события сегодня/завтра с ≥1 курсом.
// Кэш in-memory ключ education:calmatch:today:<YYYY-MM-DD> TTL 1 час
// (паттерн heatmapDaily; инвалидация — вместе с invalidateEducationCache).
router.get('/calendar-today', h(async (req, res) => {
  if (!isEducationMatchEnabled()) return fail(res, 404, 'Not found');
  if (!(await checkRateLimit(req, res, lmsCalendarMatchLimiter))) return; // 429 отправлен

  const today = await getMskDateString();
  const tomorrow = addDays(today, 1);
  const cacheKey = `today:${today}`;

  const payload = await getCalMatchCached(cacheKey, async () => {
    console.log(`[EducationCalMatch] calendar-today computed (cache miss, ${today})`);
    const rows = await query(
      `SELECT date, title, kind, status, company, ticker, tag_ids
       FROM calendar_events
       WHERE date IN ($1, $2)
       ORDER BY date ASC, title ASC`,
      [today, tomorrow],
    );
    const events = [];
    for (const r of rows.rows) {
      const matchedCourses = await matchCoursesToEvent(parseEventTagIds(r.tag_ids));
      if (matchedCourses.length === 0) continue; // событие без курсов — пропускаем
      events.push({
        date: String(r.date).slice(0, 10),
        title: r.title,
        kind: r.kind,
        status: r.status,
        company: r.company,
        ticker: r.ticker,
        tag_ids: parseEventTagIds(r.tag_ids), // ТЗ-226 Задача 1.2: для клиентской персонализации
        matched_courses: matchedCourses,
      });
    }
    return { events };
  });
  res.json(payload);
}));

// GET /api/education/home/today-courses — курсы под текущие новости (ТЗ-226 Задача 1).
// Источник — news_course_links (подтверждённая редактором связь, автопары из
// suggestions публично не отдаём) по новостям за 48 часов. Optional auth:
// авторизованный — персональная выдача (matched_tags новости ∩ теги портфеля,
// паттерн ленты news.ts), гость — глобальная. Кэш calmatch: гость
// 'home:today-courses:global' TTL 1 ч, юзер 'home:today-courses:u:<id>' TTL 10 мин;
// attach сносит оба через invalidateEducationCache → invalidateCalMatchCache.
router.get('/home/today-courses', optionalAuth, h(async (req, res) => {
  if (!isEducationMatchEnabled()) return fail(res, 404, 'Not found');
  if (!(await checkRateLimit(req, res, lmsCalendarMatchLimiter))) return; // 429 отправлен

  const userId = req.user?.userId ?? null;
  const isSqlite = process.env.USE_SQLITE === 'true';
  const cacheKey = userId ? `home:today-courses:u:${userId}` : 'home:today-courses:global';
  const cacheTtl = userId ? 10 * 60 * 1000 : undefined; // гость — дефолт calmatch (1 ч)

  const payload = await getCalMatchCached(cacheKey, async () => {
    console.log(`[EducationCalMatch] home/today-courses computed (cache miss, ${userId ?? 'guest'})`);
    // Теги портфеля — паттерн news.ts (только активные, не замороженные)
    let userTagIds: string[] = [];
    if (userId) {
      const pr = await query(
        `SELECT tag_id FROM portfolios WHERE user_id = $1 AND is_frozen = ${isSqlite ? '0' : 'FALSE'}`,
        [userId],
      );
      userTagIds = pr.rows.map((r: any) => String(r.tag_id));
    }

    const winSql = isSqlite
      ? "n.published_at >= datetime('now', '-48 hours')"
      : "n.published_at >= NOW() - INTERVAL '48 hours'";

    let rows;
    if (!isSqlite && userTagIds.length > 0) {
      // PG: персональная выдача — GIN && как в ленте
      rows = await query(
        `SELECT c.id, c.slug, c.title, c.price, c.cover_url, n.matched_tags, n.published_at
         FROM news_course_links l
         JOIN news n ON n.id = l.news_id
         JOIN courses c ON c.id = l.course_id
         WHERE ${winSql}
           AND c.status = 'published' AND c.deleted_at IS NULL AND c.visibility = 'public'
           AND n.matched_tags && $1
         ORDER BY n.published_at DESC`,
        [userTagIds],
      );
    } else {
      // гость / юзер без тегов / SQLite: LIKE-паттерн news.ts (без тегов — глобальная выдача)
      const like = userTagIds.length > 0
        ? ` AND (${userTagIds.map(() => 'n.matched_tags LIKE ?').join(' OR ')})`
        : '';
      rows = await query(
        `SELECT c.id, c.slug, c.title, c.price, c.cover_url, n.matched_tags, n.published_at
         FROM news_course_links l
         JOIN news n ON n.id = l.news_id
         JOIN courses c ON c.id = l.course_id
         WHERE ${winSql}
           AND c.status = 'published' AND c.deleted_at IS NULL AND c.visibility = 'public'${like}
         ORDER BY n.published_at DESC`,
        userTagIds.map(id => `%"${id}"%`),
      );
    }

    // Дедуп по курсу: news_count, свежесть, до 3 общих тегов (паттерн MatchedCourse).
    // ТЗ-230: source manual|auto — ручная связка всегда приоритетнее auto.
    const byCourse = new Map<string, {
      slug: string; title: string; price: number; cover_url: string | null;
      count: number; lastPublished: string; tagIds: Set<string>;
      source: 'manual' | 'auto'; sim: number | null;
    }>();
    for (const r of rows.rows as any[]) {
      const newsTagIds = parseEventTagIds(r.matched_tags); // TEXT-JSON / array
      const common = userTagIds.length > 0
        ? newsTagIds.filter(t => userTagIds.includes(t))
        : newsTagIds;
      let e = byCourse.get(r.id);
      if (!e) {
        e = {
          slug: r.slug, title: r.title, price: Number(r.price), cover_url: r.cover_url,
          count: 0, lastPublished: r.published_at, tagIds: new Set(),
          source: 'manual', sim: null,
        };
        byCourse.set(r.id, e);
      }
      e.count += 1;
      if (new Date(r.published_at) > new Date(e.lastPublished)) e.lastPublished = r.published_at;
      for (const t of common) {
        if (e.tagIds.size >= 3) break;
        e.tagIds.add(t);
      }
    }

    // ТЗ-230: auto-ветка — косинусная добивка тем же движком, что материалы
    // к новости (ТЗ-229): новости за 48 ч с эмбеддингом → материалыForVector →
    // курсы выше NEWS_MATERIALS_COURSE_MIN_SIM (0.48, калибровка ТЗ-229).
    // Только при NEWS_MATERIALS_ENABLED; SQLite — пропуск (эмбеддингов нет,
    // прецедент ТЗ-229): поведение блока байт-в-байт текущее (только manual).
    // Персональный фильтр — тот же, что у manual-ветки (matched_tags ∩ портфель).
    if (NEWS_MATERIALS_ENABLED && !isSqlite) {
      let autoNews;
      if (userTagIds.length > 0) {
        autoNews = await query(
          `SELECT n.id, n.embedding::text AS emb_text, n.matched_tags, n.published_at
           FROM news n
           WHERE ${winSql} AND n.embedding IS NOT NULL AND n.matched_tags && $1
           ORDER BY n.published_at DESC LIMIT 300`,
          [userTagIds],
        );
      } else {
        autoNews = await query(
          `SELECT n.id, n.embedding::text AS emb_text, n.matched_tags, n.published_at
           FROM news n
           WHERE ${winSql} AND n.embedding IS NOT NULL
           ORDER BY n.published_at DESC LIMIT 300`,
          [],
        );
      }
      // Матрица курсов — один раз на запрос (ТЗ-230): математика та же
      // (rankCourses сервиса ТЗ-229, общий порог), без 300×2 повторных SELECT
      const courseRows = await loadCoursesMatrix();
      for (const n of autoNews.rows as any[]) {
        const vec = parseVectorText(n.emb_text);
        if (!vec) continue;
        const autoCourses = rankCourses(vec, courseRows);
        if (autoCourses.length === 0) continue;
        const newsTagIds = parseEventTagIds(n.matched_tags);
        const common = userTagIds.length > 0
          ? newsTagIds.filter(t => userTagIds.includes(t))
          : newsTagIds;
        for (const c of autoCourses) {
          let e = byCourse.get(c.id);
          if (!e) {
            e = {
              slug: c.slug, title: c.title, price: c.price, cover_url: c.cover_url,
              count: 0, lastPublished: n.published_at, tagIds: new Set(),
              source: 'auto', sim: c.similarity,
            };
            byCourse.set(c.id, e);
          } else {
            // курс найден обеими ветками: source остаётся 'manual'
            // (редакционный приоритет), similarity = max auto-sim
            e.sim = Math.max(e.sim ?? 0, c.similarity);
          }
          e.count += 1; // news_count суммируется по веткам
          if (new Date(n.published_at) > new Date(e.lastPublished)) e.lastPublished = n.published_at;
          for (const t of common) {
            if (e.tagIds.size >= 3) break;
            e.tagIds.add(t);
          }
        }
      }
    }

    // ТЗ-230: manual-курсы всегда раньше auto; внутри группы — как ТЗ-226
    // (count DESC → свежесть DESC); лимит 6 сохраняется
    const courses = [...byCourse.values()]
      .sort((a, b) => (a.source === b.source ? 0 : a.source === 'manual' ? -1 : 1)
        || b.count - a.count
        || new Date(b.lastPublished).getTime() - new Date(a.lastPublished).getTime())
      .slice(0, 6);

    // Названия тегов одним запросом (паттерн matchCoursesToEvent)
    const allTagIds = [...new Set(courses.flatMap(c => [...c.tagIds]))];
    const names = new Map<string, string>();
    if (allTagIds.length > 0) {
      const tR = isSqlite
        ? await query(
            `SELECT tag_id, tag_name FROM user_defined_tags WHERE tag_id IN (${allTagIds.map(() => '?').join(',')})`,
            allTagIds,
          )
        : await query(
            'SELECT tag_id, tag_name FROM user_defined_tags WHERE tag_id = ANY($1)',
            [allTagIds],
          );
      for (const t of tR.rows as any[]) names.set(String(t.tag_id), t.tag_name || String(t.tag_id));
    }

    return {
      // personalized только если выдача реально отфильтрована по тегам портфеля:
      // юзер без тегов получает глобальную выдачу — фронт покажет «в новостях сегодня»
      personalized: Boolean(userId) && userTagIds.length > 0,
      courses: courses.map(c => ({
        slug: c.slug,
        title: c.title,
        cover_url: c.cover_url,
        price: c.price,
        news_count: c.count,
        matched_tags: [...c.tagIds].map(id => names.get(id) || id),
        // ТЗ-230: manual|auto (аддитивно, фронт ТЗ-226 обратно совместим);
        // similarity — max auto-косинус, null у чисто manual
        source: c.source,
        similarity: c.sim,
      })),
    };
  }, cacheTtl);

  res.json(payload);
}));

// GET /api/education/for-event?date&title&kind&ticker — курсы для блока на
// странице календаря. Событие адресуется натуральным ключом (id не принимаем —
// нестабилен при пересборке конвейером); событие не найдено → 404.
// ticker опционален: у сгруппированных событий с несколькими компаниями фронт
// может не знать единственный ticker — тогда матчим по date+title+kind (первая
// строка; риск №9 ТЗ-103: лучше пропустить, чем показать нерелевантное).
router.get('/for-event', h(async (req, res) => {
  if (!isEducationMatchEnabled()) return fail(res, 404, 'Not found');
  if (!(await checkRateLimit(req, res, lmsCalendarMatchLimiter))) return; // 429 отправлен

  const date = String(req.query.date || '').trim();
  const title = String(req.query.title || '').trim();
  const kind = String(req.query.kind || '').trim();
  const ticker = String(req.query.ticker || '').trim();
  if (!date || !title || !kind) {
    return fail(res, 400, 'нужны параметры: date, title, kind (ticker опционален)');
  }

  const eventR = ticker
    ? await query(
        `SELECT tag_ids FROM calendar_events
         WHERE date = $1 AND title = $2 AND kind = $3 AND ticker = $4`,
        [date, title, kind, ticker],
      )
    : await query(
        `SELECT tag_ids FROM calendar_events
         WHERE date = $1 AND title = $2 AND kind = $3
         ORDER BY company ASC LIMIT 1`,
        [date, title, kind],
      );
  if (eventR.rows.length === 0) return fail(res, 404, 'Событие не найдено');

  const courses = await matchCoursesToEvent(parseEventTagIds(eventR.rows[0].tag_ids));
  res.json({ courses });
}));

// GET /api/education/courses/:slug/events?days=14 — «Связанные события» на
// странице курса. Окно [сегодня, сегодня+days] по бизнес-дате МСК.
router.get('/courses/:slug/events', h(async (req, res) => {
  if (!isEducationMatchEnabled()) return fail(res, 404, 'Not found');
  if (!(await checkRateLimit(req, res, lmsCalendarMatchLimiter))) return; // 429 отправлен

  const courseR = await query(
    `SELECT id, status, visibility, deleted_at FROM courses WHERE slug = $1`,
    [req.params.slug],
  );
  if (courseR.rows.length === 0 || courseR.rows[0].deleted_at) {
    return fail(res, 404, 'Курс не найден');
  }
  const course = courseR.rows[0];
  if (course.status !== 'published') return fail(res, 404, 'Курс не найден');
  // Скрытый курс: привязки хранятся, но публично не показываются (как news)
  if (course.visibility === 'hidden') return res.json({ events: [] });

  let days = parseInt(String(req.query.days || '14'), 10);
  if (!Number.isInteger(days) || days < 1 || days > 90) days = 14;

  const tags = await courseTagIds(course.id);
  const events = await matchEventsToCourse(tags, days);
  res.json({ events });
}));

// ═══════════════════════════════════════════════════════════════════════════
// GET /api/education/materials/:id/download — 302 на signedUrl (ТЗ-100 v4/v11;
// критерий 11). is_free → без auth + лимит по IP 30/час; иначе auth + enrollment
// ═══════════════════════════════════════════════════════════════════════════
router.get('/materials/:id/download', optionalAuth, h(async (req, res) => {
  const materialId = req.params.id;
  // ТЗ-173: файл открывается по прямой ссылке из браузера (<a target=_blank>),
  // Authorization-заголовок недоступен — принимаем ?token=<JWT> как fallback
  // (ТОЛЬКО этот эндпоинт, query-auth дальше не разносим). Невалидный/протухший
  // токен — идём как гость (правила 401/403 ниже), сам факт плохого token
  // не превращаем в отдельную ошибку. JWT в URL осознанно: логи/history —
  // приемлемая цена за прямую ссылку; сам файл после 302 защищён signedUrl (TTL 1 ч).
  let userId = req.user?.userId;
  if (!userId) {
    const token = String(req.query.token || '');
    if (token) {
      try {
        const decoded = jwt.verify(token, JWT_SECRET) as { userId: string };
        userId = decoded.userId;
      } catch {
        // протухший/поддельный — остаёмся гостем
      }
    }
  }

  const matR = await query(
    `SELECT m.*, c.deleted_at, c.visibility FROM course_materials m
     JOIN courses c ON c.id = m.course_id
     WHERE m.id = $1`,
    [materialId],
  );
  if (matR.rows.length === 0 || matR.rows[0].deleted_at) {
    return fail(res, 404, 'Материал не найден');
  }
  const material = matR.rows[0];

  if (material.kind !== 'file') {
    // Ссылки и новости не скачиваются — материал-ссылка отдаётся в карточке как есть
    return fail(res, 400, 'Скачивание доступно только для файловых материалов');
  }

  // ТЗ-102 v2 (S4): файл UGC-ученика отдаётся ТОЛЬКО после чистого скана —
  // для ВСЕХ, включая модератора (очередь модерации не вектор заражения).
  // Проверка ДО контроля доступа: 423 важнее 401/403.
  if (material.origin === 'user' && material.scan_status !== 'clean') {
    return fail(res, 423, 'Файл на антивирусной проверке. Попробуйте позже.');
  }
  // UGC-материал чист, но ещё не прошёл модерацию — публично не отдаём
  if (material.origin === 'user' && material.status !== 'approved') {
    return fail(res, 403, 'Материал на модерации');
  }

  // Админ (модератор) скачивает любой файл для проверки без enrollment (ТЗ-102)
  const admin = await isAdminUser(userId);
  if (boolDb(material.is_free)) {
    // Открытый материал: без auth и enrollment, rate limit по IP (30/час)
    if (!(await checkRateLimit(req, res, lmsFreeDownloadLimiter))) return; // 429 отправлен
  } else {
    if (!userId) return fail(res, 401, 'Authentication required');
    const enrollR = await query(
      `SELECT 1 FROM course_enrollments WHERE user_id = $1 AND course_id = $2`,
      [userId, material.course_id],
    );
    if (enrollR.rows.length === 0 && !admin) {
      logIdorBlocked(userId, 'material_download', materialId);
      return fail(res, 403, 'Доступ к материалу закрыт');
    }
  }

  // 302 на HMAC-signedUrl, TTL 1 час (доступ уже проверен ДО выдачи ссылки)
  // ТЗ-179: скачивание — событие (строго после всех гейтов). Только авторизованным:
  // гостевые is_free-скачивания структурно не логируются (user_id обязателен).
  if (userId) {
    logUserEvent(userId, 'education.material_downloaded', {
      course_id: material.course_id,
      material_id: materialId,
      kind: material.kind,
    });
  }
  const target = signedUrl(String(material.url), 3600);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.redirect(302, target);
}));

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-102: UGC — материалы и новости от учеников с пре-модерацией
// ═══════════════════════════════════════════════════════════════════════════

// UGC-файлы: белый список ТЗ-102, лимит 10 МБ (критерий §3 п.4: 11 МБ → 400).
const UGC_ALLOWED_EXTS = new Set(['pdf', 'xlsx', 'docx', 'png', 'jpg', 'webp']);
const UGC_MAX_BYTES = 10 * 1024 * 1024;

const ugcUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: UGC_MAX_BYTES + 1024 }, // запас на multipart-оверхед; точный лимит — ниже
});

/** Обёртка multer для UGC: лимит размера ТЗ трактует как 400 (не 413). */
function ugcUploadMw(req: Request, res: Response, next: () => void): void {
  ugcUpload.single('file')(req, res, (err: any) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return fail(res, 400, 'Файл больше 10 МБ');
      }
      return fail(res, 400, 'Ошибка загрузки файла');
    }
    next();
  });
}

/**
 * Magic bytes UGC-файла (ТЗ-102 v2, S2): определённый file-type ОБЯЗАН
 * соответствовать заявленному расширению (переименованный .exe → .pdf даст
 * ext 'exe' ≠ 'pdf' → 415). Неопределённый тип (plain text и т.п., в т.ч.
 * тестовый EICAR — ASCII-строка) НЕ считается несоответствием: файл уходит
 * в карантин и досматривает ClamAV (критерий §3 п.11).
 */
async function ugcMagicBytesMatch(buf: Buffer, claimedExt: string): Promise<boolean> {
  const ft = await fileType.fromBuffer(buf);
  if (!ft) return true;
  if (!UGC_ALLOWED_EXTS.has(ft.ext)) return false;
  return ft.ext === claimedExt;
}

// POST /api/education/courses/:slug/materials — предложить материал (ТЗ-102).
// Только записанным (403 иначе); link/file → course_materials (status='pending'),
// file сразу в quarantine/ + scan_status='pending_scan' (clamd, virusScan.ts);
// news → news_course_suggestions (UNIQUE(news_id,course_id,submitted_by) → 409).
router.post('/courses/:slug/materials', authMiddleware, ugcUploadMw, h(async (req, res) => {
  const userId = req.user!.userId;

  if (!(await checkRateLimit(req, res, lmsSubmissionLimiter))) return; // 429 отправлен

  const courseR = await query(
    `SELECT id, deleted_at FROM courses WHERE slug = $1`, [req.params.slug],
  );
  if (courseR.rows.length === 0 || courseR.rows[0].deleted_at) {
    return fail(res, 404, 'Курс не найден');
  }
  const courseId = courseR.rows[0].id;

  // Только записанные на курс (гость сюда не доходит — authMiddleware → 401)
  const enrollR = await query(
    `SELECT 1 FROM course_enrollments WHERE user_id = $1 AND course_id = $2`,
    [userId, courseId],
  );
  if (enrollR.rows.length === 0) {
    logIdorBlocked(userId, 'ugc_submit', courseId);
    return fail(res, 403, 'Запишитесь на курс, чтобы предлагать материалы');
  }

  const kind = String(req.body?.kind || '');
  if (!['link', 'file', 'news'].includes(kind)) {
    return fail(res, 400, "kind — только 'link' | 'file' | 'news'");
  }

  // ── kind='news': предложение новости к курсу ────────────────────────────
  if (kind === 'news') {
    const newsId = String(req.body?.news_id || '');
    if (!newsId) return fail(res, 400, 'для kind=news нужен news_id');
    const newsR = await query(`SELECT id FROM news WHERE id = $1`, [newsId]);
    if (newsR.rows.length === 0) return fail(res, 404, 'Новость не найдена');
    const dupR = await query(
      `SELECT 1 FROM news_course_suggestions
        WHERE news_id = $1 AND course_id = $2 AND submitted_by = $3`,
      [newsId, courseId, userId],
    );
    if (dupR.rows.length > 0) {
      return fail(res, 409, 'Вы уже предлагали эту новость к этому курсу');
    }
    const id = crypto.randomUUID();
    try {
      await query(
        `INSERT INTO news_course_suggestions (id, news_id, course_id, submitted_by, created_at)
         VALUES ($1, $2, $3, $4, ${nowSqlInline()})`,
        [id, newsId, courseId, userId],
      );
    } catch (err: any) {
      // UNIQUE(news_id, course_id, submitted_by) на гонке — та же 409
      if (String(err?.message || '').includes('UNIQUE') || err?.code === '23505') {
        return fail(res, 409, 'Вы уже предлагали эту новость к этому курсу');
      }
      throw err;
    }
    return res.status(201).json({ status: 'pending', id });
  }

  const title = String(req.body?.title || '').trim();
  if (!title || title.length > 255) {
    return fail(res, 400, 'title — непустая строка до 255 символов');
  }

  // ── kind='link': только http(s); javascript:/data: → 400 ────────────────
  if (kind === 'link') {
    const url = String(req.body?.url || '').trim();
    if (!/^https?:\/\//i.test(url)) {
      return fail(res, 400, "url для kind='link' — http(s) ссылка");
    }
    const maxPos = await query(
      `SELECT COALESCE(MAX(position), 0) AS mp FROM course_materials WHERE course_id = $1`,
      [courseId],
    );
    const id = crypto.randomUUID();
    await query(
      `INSERT INTO course_materials
         (id, course_id, kind, title, url, news_id, is_free, position,
          origin, status, submitted_by, scan_status, created_at)
       VALUES ($1, $2, 'link', $3, $4, NULL, FALSE, $5, 'user', 'pending', $6, 'clean', ${nowSqlInline()})`,
      [id, courseId, title, url, Number(maxPos.rows[0].mp) + 1, userId],
    );
    return res.status(201).json({ status: 'pending', id });
  }

  // ── kind='file': multipart (field: file), quarantine + pending_scan ─────
  const file = (req as any).file as Express.Multer.File | undefined;
  if (!file || !file.buffer || file.buffer.length === 0) {
    return fail(res, 400, 'Файл не загружен (field: file)');
  }
  if (file.buffer.length > UGC_MAX_BYTES) {
    return fail(res, 400, 'Файл больше 10 МБ');
  }
  const decodedName = decodeUploadName(file.originalname || ''); // ТЗ-170: originalname приходит в Latin-1
  const claimedExt = decodedName.split('.').pop()?.toLowerCase() || '';
  if (!UGC_ALLOWED_EXTS.has(claimedExt)) {
    return fail(res, 400, 'Допустимые типы: pdf, xlsx, docx, png, jpg, webp');
  }
  if (!(await ugcMagicBytesMatch(file.buffer, claimedExt))) {
    return fail(res, 415, 'Тип файла не соответствует расширению (проверка по содержимому)');
  }
  let put;
  try {
    // S4: сразу в карантин — до чистого скана файл вне отдаваемых каталогов
    put = await putBufferQuarantine(file.buffer, decodedName || `material.${claimedExt}`);
  } catch (err: any) {
    if (err instanceof StorageError) return fail(res, err.status, err.message);
    throw err;
  }
  const maxPos = await query(
    `SELECT COALESCE(MAX(position), 0) AS mp FROM course_materials WHERE course_id = $1`,
    [courseId],
  );
  const id = crypto.randomUUID();
  await query(
    `INSERT INTO course_materials
       (id, course_id, kind, title, url, news_id, is_free, position,
        origin, status, submitted_by, scan_status, created_at)
     VALUES ($1, $2, 'file', $3, $4, NULL, FALSE, $5, 'user', 'pending', $6, 'pending_scan', ${nowSqlInline()})`,
    [id, courseId, title, put.relPath, Number(maxPos.rows[0].mp) + 1, userId],
  );
  // Асинхронный скан (fire-and-forget): clamd недоступен → останется
  // pending_scan, sweeper/модераторский retry догонят (virusScan.ts).
  enqueueScan(id);
  return res.status(201).json({ status: 'pending', id, scan_status: 'pending_scan' });
}));

// GET /api/education/my/submissions — мои предложения по всем курсам (ТЗ-102):
// материалы и новости со статусом и reject_reason (видит только сам ученик).
router.get('/my/submissions', authMiddleware, h(async (req, res) => {
  const userId = req.user!.userId;
  const [matR, newsR] = await Promise.all([
    query(
      `SELECT m.id, m.kind, m.title, m.status, m.reject_reason, m.scan_status, m.created_at,
              c.id AS course_id, c.slug AS course_slug, c.title AS course_title
       FROM course_materials m JOIN courses c ON c.id = m.course_id
       WHERE m.submitted_by = $1
       ORDER BY m.created_at DESC`,
      [userId],
    ),
    query(
      `SELECT s.id, s.status, s.reject_reason, s.created_at,
              n.id AS news_id, n.slug AS news_slug, n.title_ru AS news_title,
              c.id AS course_id, c.slug AS course_slug, c.title AS course_title
       FROM news_course_suggestions s
       JOIN news n ON n.id = s.news_id
       JOIN courses c ON c.id = s.course_id
       WHERE s.submitted_by = $1
       ORDER BY s.created_at DESC`,
      [userId],
    ),
  ]);
  const submissions = [
    ...matR.rows.map((m: any) => ({
      type: 'material',
      id: m.id,
      kind: m.kind,
      title: m.title,
      status: m.status,
      reject_reason: m.reject_reason,
      scan_status: m.scan_status,
      course: { id: m.course_id, slug: m.course_slug, title: m.course_title },
      created_at: m.created_at,
    })),
    ...newsR.rows.map((s: any) => ({
      type: 'news',
      id: s.id,
      kind: 'news',
      title: s.news_title,
      status: s.status,
      reject_reason: s.reject_reason,
      scan_status: 'clean',
      news: { id: s.news_id, slug: s.news_slug, title_ru: s.news_title },
      course: { id: s.course_id, slug: s.course_slug, title: s.course_title },
      created_at: s.created_at,
    })),
  ];
  // Единая лента по дате (свежие первыми); NULL-даты (старые SQLite-строки) — в конец
  submissions.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  res.json({ submissions });
}));

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-100 v8 (Задача 6) — шеринг инвестиционного пути.
// Один активный шеринг на юзера: POST перевыпускает токен (старый мёртв
// сразу), DELETE отзывает. GET /shared/:token — публичная страница пути:
// только username, агрегированные статы и опубликованные публичные курсы.
// email/user_id/source/даты НЕ отдаём (приватность по ТЗ).
// ═══════════════════════════════════════════════════════════════════════════

const EDU_FRONTEND_URL = (process.env.FRONTEND_URL || 'https://pulse.inside-trade.ru').replace(/\/+$/, '');

function pathShareUrl(token: string): string {
  return `${EDU_FRONTEND_URL}/education/path/${token}`;
}

// GET /api/education/my/path-share — моя активная ссылка
router.get('/my/path-share', authMiddleware, h(async (req, res) => {
  const userId = req.user!.userId;
  const r = await query(`SELECT token FROM user_path_shares WHERE user_id = $1`, [userId]);
  if (r.rows.length === 0) return res.json({ token: null, url: null });
  const token = r.rows[0].token;
  res.json({ token, url: pathShareUrl(token) });
}));

// POST /api/education/my/path-share — создать/перевыпустить токен
// ТЗ-122 (Задача 2): DELETE+INSERT заменён одним upsert — два параллельных
// запроса (даблклик) больше не дают 500 на PK user_id. created_at намеренно
// НЕ трогаем: дата первого шеринга сохраняется (зафиксировано в docs/education.md).
// ON CONFLICT DO UPDATE — нативный синтаксис SQLite ≥3.24, шим его не трогает
// (переписывает только DO NOTHING → INSERT OR IGNORE).
router.post('/my/path-share', authMiddleware, h(async (req, res) => {
  const userId = req.user!.userId;
  const token = crypto.randomBytes(24).toString('base64url');
  await query(
    `INSERT INTO user_path_shares (user_id, token) VALUES ($1, $2)
     ON CONFLICT (user_id) DO UPDATE SET token = EXCLUDED.token`,
    [userId, token],
  );
  res.json({ token, url: pathShareUrl(token) });
}));

// DELETE /api/education/my/path-share — отозвать ссылку
router.delete('/my/path-share', authMiddleware, h(async (req, res) => {
  await query(`DELETE FROM user_path_shares WHERE user_id = $1`, [req.user!.userId]);
  res.status(204).end();
}));

// GET /api/education/shared/:token — публичная страница пути (без auth)
router.get('/shared/:token', h(async (req, res) => {
  const shareR = await query(
    `SELECT s.user_id, u.username, u.is_blocked
     FROM user_path_shares s JOIN users u ON u.id = s.user_id
     WHERE s.token = $1`,
    [req.params.token],
  );
  // Токена нет или владелец заблокирован — одинаковый 404 (без утечки факта блокировки)
  if (shareR.rows.length === 0) return fail(res, 404, 'Ссылка не найдена');
  const owner = shareR.rows[0];
  if (owner.is_blocked === true || owner.is_blocked === 1) return fail(res, 404, 'Ссылка не найдена');

  const rows = await query(
    `SELECT c.slug, c.title, c.type, c.size, c.cover_url,
       (SELECT COUNT(*) FROM course_lessons cl WHERE cl.course_id = c.id) AS total_lessons,
       (SELECT COUNT(*) FROM lesson_progress lp
          JOIN course_lessons cl ON cl.id = lp.lesson_id
         WHERE lp.user_id = $1 AND lp.completed_at IS NOT NULL AND cl.course_id = c.id) AS completed_lessons
     FROM course_enrollments ce
     JOIN courses c ON c.id = ce.course_id
     WHERE ce.user_id = $1 AND c.deleted_at IS NULL
       AND c.status = 'published' AND c.visibility = 'public'
     ORDER BY ce.created_at ASC`,
    [owner.user_id],
  );
  const items = rows.rows.map((r: any) => {
    const total = Number(r.total_lessons);
    const completed = Number(r.completed_lessons);
    return {
      slug: r.slug,
      title: r.title,
      type: r.type,
      size: r.size,
      cover_url: r.cover_url,
      progress_percent: total > 0 ? Math.round((completed / total) * 100) : 0,
      completed: total > 0 && completed >= total,
    };
  });

  const statsR = await query(
    `SELECT COUNT(DISTINCT ce.course_id) AS courses,
            COUNT(lp.lesson_id) AS lessons_done,
            COALESCE(SUM(CASE WHEN lp.lesson_id IS NOT NULL THEN cl.duration_min ELSE 0 END), 0) AS minutes
     FROM course_enrollments ce
     JOIN courses c ON c.id = ce.course_id
     LEFT JOIN course_lessons cl ON cl.course_id = c.id
     LEFT JOIN lesson_progress lp
       ON lp.lesson_id = cl.id AND lp.user_id = ce.user_id AND lp.completed_at IS NOT NULL
     WHERE ce.user_id = $1 AND c.deleted_at IS NULL
       AND c.status = 'published' AND c.visibility = 'public'`,
    [owner.user_id],
  );
  const s = statsR.rows[0] || {};
  res.json({
    owner: { username: owner.username },
    stats: {
      courses: Number(s.courses || 0),
      lessons_done: Number(s.lessons_done || 0),
      minutes: Number(s.minutes || 0),
    },
    items,
  });
}));

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-100 v14 (Задача 5) — покупка платного курса через ЮKassa.
// Платёж с product_type='course': plan_id=NULL, billing_cycle='once'.
// Двойной клик = два pending-платежа — активацией владеет
// activatePaymentIfNeeded (ON CONFLICT в enrollment страхует гонку).
// Промокоды на курсы не распространяются (400, как в ТЗ).
// ═══════════════════════════════════════════════════════════════════════════
router.post('/courses/:slug/buy', authMiddleware, h(async (req, res) => {
  const userId = req.user!.userId;
  if ((req.body as any)?.promoCode) {
    return fail(res, 400, 'Промокоды не применяются к покупке курсов');
  }
  const courseR = await query(
    `SELECT id, title, price, status, visibility, deleted_at FROM courses WHERE slug = $1`,
    [req.params.slug],
  );
  if (courseR.rows.length === 0 || courseR.rows[0].deleted_at) {
    return fail(res, 404, 'Курс не найден');
  }
  const c = courseR.rows[0];
  if (c.status !== 'published' || c.visibility === 'hidden') {
    return fail(res, 404, 'Курс не найден');
  }
  const price = Number(c.price);
  if (!(price > 0)) {
    return fail(res, 400, 'Курс бесплатный — используйте запись на курс');
  }
  const enrollR = await query(
    `SELECT 1 FROM course_enrollments WHERE user_id = $1 AND course_id = $2`,
    [userId, c.id],
  );
  if (enrollR.rows.length > 0) return fail(res, 409, 'Вы уже записаны на этот курс');

  const paymentId = crypto.randomUUID();
  await query(
    `INSERT INTO payments (id, user_id, amount, base_amount, discount, method, status,
                           plan_id, billing_cycle, duration_days, is_upgrade,
                           product_type, product_ref)
     VALUES ($1, $2, $3, $3, 0, 'bank_card', 'pending',
             NULL, 'once', NULL, FALSE,
             'course', $4)`,
    [paymentId, userId, price, c.id],
  );

  const YOOKASSA_SHOP_ID = process.env.YOOKASSA_SHOP_ID || '';
  const YOOKASSA_SECRET_KEY = process.env.YOOKASSA_SECRET_KEY || '';

  // DEMO режим (как в payment.ts): без ключей — «оплата» через demo-страницу
  if (!YOOKASSA_SHOP_ID || !YOOKASSA_SECRET_KEY) {
    return res.json({
      payment: { id: paymentId, amount: price, status: 'pending' },
      demo: true,
      confirmation_url: `${EDU_FRONTEND_URL}/payment/return?demo=1&payment_id=${paymentId}&return=1`,
    });
  }

  const userEmail = req.user!.email || '';
  const yookassaPayload: any = {
    amount: { value: price.toFixed(2), currency: 'RUB' },
    capture: true,
    confirmation: {
      type: 'redirect',
      return_url: `${EDU_FRONTEND_URL}/education/${req.params.slug}?payment_id=${paymentId}&paid=1`,
    },
    description: `PULSE курс «${c.title}» — ${userEmail}`.slice(0, 128),
    save_payment_method: false,
    merchant_customer_id: userId,
    metadata: { payment_id: paymentId, user_id: userId, product: 'course', course_id: c.id },
    receipt: {
      customer: { email: userEmail },
      items: [{
        description: `Курс PULSE «${c.title}»`.slice(0, 128),
        quantity: '1.00',
        amount: { value: price.toFixed(2), currency: 'RUB' },
        vat_code: 1,
        payment_subject: 'service',
        payment_mode: 'full_payment',
      }],
    },
  };

  try {
    const yookassaRes = await axios.post(
      'https://api.yookassa.ru/v3/payments',
      yookassaPayload,
      {
        headers: {
          Authorization: 'Basic ' + Buffer.from(`${YOOKASSA_SHOP_ID}:${YOOKASSA_SECRET_KEY}`).toString('base64'),
          'Idempotence-Key': crypto.randomUUID(),
          'Content-Type': 'application/json',
        },
        timeout: 15000,
      },
    );
    await query(
      `UPDATE payments SET provider_ref = $1 WHERE id = $2`,
      [yookassaRes.data.id, paymentId],
    );
    res.json({
      payment: { id: paymentId, amount: price, status: 'pending' },
      confirmation_url: yookassaRes.data.confirmation?.confirmation_url,
    });
  } catch (err: any) {
    console.error('[Education] Buy failed:', err.response?.data || err.message);
    res.status(500).json({
      error: 'Payment creation failed',
      details: err.response?.data?.description || err.message,
    });
  }
}));

export default router;
