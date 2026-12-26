/**
 * =============================================================================
 * PULSE — LMS «Образование»: Admin API (ТЗ-101 v17, критерии 1-9, 13-14, 16-22, 25-26)
 * =============================================================================
 *
 * Все роуты за adminMiddleware (импорт из middleware/admin — ТЗ-66-lite).
 * Паттерн — routes/admin.ts: ошибки {error: string}, nowSql() для timestamp.
 *
 * Общие правила ТЗ-101:
 *   - Любая мутация → invalidateEducationCache() (кэш витрины TTL 5 мин).
 *   - События в activity log от userId АДМИНА: education.course_*,
 *     education.enroll_admin / education.unenroll_admin.
 *   - SQL только параметризованный через query(); id — crypto.randomUUID()
 *     (gen_random_uuid() не использовать — несовместимо с SQLite).
 *   - JSONB-колонки (badges, questions): JSON.stringify при записи,
 *     JSON.parse при чтении (SQLite хранит TEXT).
 */

import { Router, Request, Response } from 'express';
import multer from 'multer';
import crypto from 'crypto';
import fileType from 'file-type';

import { query, pool } from '../config/db';
import { runInBg } from '../config/db-pool-context'; // ТЗ-289: fire-and-forget уходит в bg-пул
import { nowSql } from '../utils/nowSql';
import { slugify } from '../utils/slugify';
import { decodeUploadName } from '../utils/filename';
import { compressCoverImage, CoverImageError, type CoverDerivatives } from '../utils/coverImage';
import { AuthRequest } from '../middleware/auth';
import { adminMiddleware } from '../middleware/admin';
// ТЗ-259 «Детальнее»: общий ИИ-слой раскрытия выделений — админ-контур
import {
  listExpansions, countUnseenExpansions, markExpansionSeen,
  listExpansionAnchors, cascadeDeleteMissingExpansions,
  listExpansionReports, cascadeDeleteMissingChildExpansions,
} from '../services/education/expansions';
import { checkRateLimit, lmsUploadLimiter } from '../middleware/rateLimit';
import { logUserEvent } from '../services/activityLog';
import { getEnrollNotifyChannels, notifyEnrolledUser, ENROLL_NOTIFY_CHANNELS } from '../services/education/enrollNotify'; // ТЗ-186: уведомление записанного пользователя
import { getActivePlans, parseDbJson } from '../services/subscription';
import { invalidateEducationCache } from '../services/education/cache';
import { ogJpgPathFromCover } from '../utils/ogMeta'; // ТЗ-205.1
import { scheduleEducationSeoRebuild, rebuildEducationSeoNow, fetchSeoRebuildLog, isEducationSeoRebuildPending } from '../services/education/seoRebuild'; // ТЗ-164: SEO-пересборка при сохранении + статус (Задачи 4-5)
import { resolveSourceUrl, ResolveSourceError } from '../services/education/resolveSource';
import { enqueueScan } from '../services/education/virusScan'; // ТЗ-102: retry-скан pending_scan при заходе в очередь
import { getMatchDailyCount, getMatchLlmDailyLimit, isEducationMatchEnabled, onCoursePublished, retroscanCourse, scheduleCourseReembedding } from '../services/education/match'; // ТЗ-103 Задачи 1,3: эмбеддинги + ретроскан; ТЗ-172: счётчик/лимит LLM; ТЗ-177: повторный ретроскан при смене порога
import { isMatchLlmEnabled, setMatchLlmEnabled } from '../services/education/settings'; // ТЗ-172: выключатель LLM-ранкера
import { parseCourseMd } from '../services/education/mdCourseImport'; // ТЗ-159: импорт уроков из Markdown
import { courseToMd, lessonToMd, contentDisposition } from '../services/education/mdCourseExport'; // ТЗ-191: экспорт в Markdown (round-trip)
import { courseTagIds, matchEventsToCourse } from '../services/education/calendarMatch'; // ТЗ-103 Задача 7: events-preview
import { putBuffer, removeFile, StorageError } from '../services/storage/driver';
import { normalizeContentImage, ContentImageError } from '../services/education/contentImage'; // ТЗ-219
import { processLessonImages, removeBrokenImage } from '../services/education/mdImportImages'; // ТЗ-219
import { computeReadingMinutes } from '../services/education/readingTime'; // ТЗ-243
import {
  listFiles, listTrash, restoreFile, purgeTrashFile, readFileBuffer, normalizeMediaPath, UploadKind,
} from '../services/storage/driver'; // ТЗ-199: галерея файлов
import { scanFileUsages } from '../services/education/fileUsage'; // ТЗ-199: usage-скан привязок

const USE_SQLITE = process.env.USE_SQLITE === 'true';
const router = Router();

router.use(adminMiddleware);

// ─── Хелперы ────────────────────────────────────────────────────────────────

type AsyncHandler = (req: AuthRequest, res: Response) => Promise<any>;

/** Обёртка async-обработчика: единый catch → 500 {error} (паттерн проекта). */
function h(fn: AsyncHandler) {
  return (req: Request, res: Response) => {
    fn(req as AuthRequest, res).catch((err: any) => {
      console.error('[AdminEducation] handler error:', err?.message || err);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Internal server error' });
      }
    });
  };
}

function fail(res: Response, status: number, message: string): void {
  res.status(status).json({ error: message });
}

/** Экранирование wildcard-символов LIKE (паттерн escapeLikePattern в news.ts). */
function escapeLike(q: string): string {
  return q.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

/**
 * SQLite (sql.js собран без ICU): LOWER()/UPPER() кириллицу не трогают, а
 * варианты регистра не покрывают смешанный («Облигации»). Поиск — пост-
 * фильтрация в JS по ограниченному скану (таблицы справочные; PG — ILIKE).
 */
function matchesQuery(haystack: string, needle: string): boolean {
  return String(haystack || '').toLowerCase().includes(needle.toLowerCase());
}

function parseJsonField<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'object') return value as T;
  try {
    return JSON.parse(String(value)) as T;
  } catch {
    return fallback;
  }
}

/** Проверка существования тегов в единой базе user_defined_tags. */
async function validateTagIds(tagIds: unknown): Promise<string[] | string> {
  if (!Array.isArray(tagIds)) return 'tag_ids должен быть массивом';
  const ids = tagIds.map((t) => String(t));
  if (new Set(ids).size !== ids.length) return 'дубли тегов в tag_ids';
  if (ids.length === 0) return [];
  if (ids.length === 0) return [];
  if (USE_SQLITE) {
    // SQLite: ANY($1) недоступен — параметризованный IN (запрещён SQL-инъекциям)
    const placeholders = ids.map((_, i) => `$${i + 1}`).join(',');
    const r = await query(
      `SELECT tag_id FROM user_defined_tags WHERE tag_id IN (${placeholders})`,
      ids,
    );
    const existing = new Set(r.rows.map((row: any) => row.tag_id));
    const missing = ids.filter((id) => !existing.has(id));
    if (missing.length > 0) return `несуществующие теги: ${missing.join(', ')}`;
    return ids;
  }
  const found = await query(
    `SELECT tag_id FROM user_defined_tags WHERE tag_id = ANY($1)`,
    [ids],
  );
  const existing = new Set(found.rows.map((row: any) => row.tag_id));
  const missing = ids.filter((id) => !existing.has(id));
  if (missing.length > 0) return `несуществующие теги: ${missing.join(', ')}`;
  return ids;
}

/** Уникальный slug курса: транслит(title) + '-' + uuid8; коллизии → -2, -3. */
async function generateCourseSlug(title: string): Promise<string> {
  const base = slugify(title, crypto.randomUUID());
  let slug = base;
  let n = 2;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const r = await query(`SELECT 1 FROM courses WHERE slug = $1`, [slug]);
    if (r.rows.length === 0) return slug;
    slug = `${base}-${n++}`;
  }
}

// ─── Санитизация контента урока/описания курса (ТЗ-101 v12, S1; критерий 23) ──
// Реализация — в services/education/contentHtml.ts (ТЗ-108: общая для
// админского и публичного контуров); здесь только re-export для совместимости.
export { sanitizeLessonHtml } from '../services/education/contentHtml';
import { sanitizeLessonHtml } from '../services/education/contentHtml';

// ─── Валидация embed-URL (белый список доменов, критерий 5) ─────────────────
// Реализация — в services/education/embedUrl.ts (ТЗ-159: парсер md-импорта
// импортирует отсюда, services → routes запрещён); здесь re-export для
// совместимости, как sanitizeLessonHtml выше.
export { isAllowedEmbedUrl, normalizeEmbedUrl } from '../services/education/embedUrl';
import { isAllowedEmbedUrl, normalizeEmbedUrl } from '../services/education/embedUrl';

// ─── CTA-кнопки урока (ТЗ-124) ───────────────────────────────────────────────
// Реализация — в services/education/lessonButtons.ts (ТЗ-159 v2: парсер
// md-импорта валидирует :::button тем же кодом — services → routes запрещён);
// здесь re-export для совместимости, как sanitizeLessonHtml выше.
export { validateLessonButtons, LESSON_BUTTON_COLORS } from '../services/education/lessonButtons';
import { validateLessonButtons } from '../services/education/lessonButtons';
import type { LessonButton } from '../services/education/lessonButtons';

/** Валидация и нормализация полей урока (POST и PUT, критерий 26). */
interface LessonPayload {
  title?: string;
  kind?: string;
  text_content?: string | null;
  video_embed_url?: string | null;
  video_source?: string | null;
  duration_min?: number | null;
  duration_manual?: number;
  is_free_preview?: boolean;
  unlock_after_days?: number;
  buttons?: LessonButton[];
}

function validateLessonPayload(body: any): LessonPayload | { error: string } {
  const out: LessonPayload = {};
  if (body.title !== undefined) {
    const title = String(body.title).trim();
    if (!title || title.length > 255) return { error: 'title — непустая строка до 255 символов' };
    out.title = title;
  }
  if (body.kind !== undefined) {
    const kind = String(body.kind);
    if (!['text', 'video', 'video_text'].includes(kind)) {
      return { error: "kind — только 'text' | 'video' | 'video_text'" };
    }
    out.kind = kind;
  }
  if (body.text_content !== undefined) {
    const raw = body.text_content === null ? '' : String(body.text_content);
    out.text_content = sanitizeLessonHtml(raw);
  }
  if (body.video_embed_url !== undefined) {
    const embed = body.video_embed_url === null ? '' : normalizeEmbedUrl(String(body.video_embed_url).trim());
    if (embed) {
      if (!isAllowedEmbedUrl(embed)) {
        return { error: 'video_embed_url — домен вне белого списка (youtube, vkvideo, vimeo, rutube) или не https' };
      }
      out.video_embed_url = embed;
      out.video_source = 'external_embed';
    } else {
      out.video_embed_url = null;
      out.video_source = null;
    }
  }
  if (body.duration_min !== undefined) {
    if (body.duration_min === null) {
      out.duration_min = null;
    } else {
      const d = Number(body.duration_min);
      if (!Number.isInteger(d) || d < 0) return { error: 'duration_min — целое число ≥ 0' };
      out.duration_min = d;
    }
  }
  if (body.duration_manual !== undefined) {
    const v = body.duration_manual;
    if (v !== 0 && v !== 1 && v !== false && v !== true) {
      return { error: 'duration_manual — 0/1 или boolean' };
    }
    out.duration_manual = v ? 1 : 0;
  }
  if (body.is_free_preview !== undefined) {
    out.is_free_preview = !!body.is_free_preview;
  }
  if (body.unlock_after_days !== undefined) {
    const d = Number(body.unlock_after_days);
    if (!Number.isInteger(d) || d < 0) {
      return { error: 'unlock_after_days — целое число ≥ 0' };
    }
    out.unlock_after_days = d;
  }
  if (body.buttons !== undefined) {
    // ТЗ-124: undefined = поле не трогаем (PATCH-семантика, как у остальных)
    const buttons = validateLessonButtons(body.buttons);
    if ('error' in buttons) return buttons;
    out.buttons = buttons;
  }
  return out;
}

// ─── Проверка типа загруженного файла по magic bytes (ТЗ-101 v12, S2) ───────

const COVER_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);

/** Whitelist материалов: pdf, office, изображения, zip, txt/md/csv. */
async function detectMaterialExt(buf: Buffer, originalName: string): Promise<string | null> {
  const ft = await fileType.fromBuffer(buf);
  if (ft) {
    const { ext, mime } = ft;
    if (ext === 'pdf') return 'pdf';
    if (mime.startsWith('image/')) return ext;
    if (['zip'].includes(ext)) return 'zip';
    // Office (OOXML + старый OLE-формат)
    if (/^(doc|docx|xls|xlsx|ppt|pptx)$/.test(ext)) return ext;
    if (mime.includes('msword') || mime.includes('officedocument') ||
        mime.includes('ms-excel') || mime.includes('ms-powerpoint') ||
        mime.includes('vnd.ms-')) return ext;
    return null;
  }
  // file-type не определил — допускаем plain-text форматы по расширению
  // с проверкой, что содержимое похоже на текст (нет NUL-байтов, валидный UTF-8).
  const ext = (originalName.split('.').pop() || '').toLowerCase();
  if (!['txt', 'md', 'csv'].includes(ext)) return null;
  const head = buf.subarray(0, Math.min(buf.length, 8192));
  if (head.includes(0)) return null;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(head);
  } catch {
    return null;
  }
  return ext;
}

// ─── Multer (memoryStorage, обработка ошибок → 413) ─────────────────────────

const coverUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // ТЗ-101: лимит обложки 5 МБ (413)
});

const materialUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 }, // ТЗ-100 критерий 18(1): >20 МБ → 413
});

// ТЗ-136: картинки для вставки в текст урока/описание курса. Лимит больше
// обложки (10 МБ): скриншоты и схемы весят больше; при сохранении всё равно
// жмутся до ≤1600px q82.
const contentImageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

// ТЗ-159: импорт уроков курса из .md — текст, 1 МБ с запасом.
const mdImportUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 }, // ТЗ-219: 1 МБ → 50 МБ (MD с base64-картинками)
});

/** Обёртка multer: ошибки лимита размера → 413, прочие → 400. */
function uploadMw(mw: ReturnType<typeof multer>, field: string) {
  return (req: Request, res: Response, next: () => void) => {
    mw.single(field)(req, res, (err: any) => {
      if (err) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return fail(res, 413, 'Файл слишком большой');
        }
        return fail(res, 400, 'Ошибка загрузки файла');
      }
      next();
    });
  };
}

// ─── Резолв источника курса (ТЗ-101 v13/v15) ────────────────────────────────

interface SourceResolution {
  source_type: string | null;
  source_news_id: string | null;
}

/**
 * Резолв source-полей из тела запроса (source_url | source_type + source_id).
 * Бросает ResolveSourceError (400/409) — вызывающий код мапит на ответ.
 */
async function resolveCourseSource(body: any): Promise<SourceResolution | null> {
  // 1) Ссылка целиком: сервер резолвит через resolveSourceUrl (единая точка).
  if (typeof body.source_url === 'string' && body.source_url.trim()) {
    const resolved = await resolveSourceUrl(body.source_url.trim());
    if (resolved.source_type !== 'news') {
      // resolveSourceUrl отдаёт 409 для не-news до сюда, но страхуемся
      throw new ResolveSourceError(400, 'тип источника пока не поддержан backend');
    }
    return { source_type: 'news', source_news_id: resolved.id };
  }
  // 2) Явная пара source_type + source_id.
  if (body.source_type !== undefined && body.source_type !== null) {
    const sourceType = String(body.source_type);
    if (!['news', 'cascade', 'storyline', 'topic'].includes(sourceType)) {
      throw new ResolveSourceError(400, 'неизвестный source_type');
    }
    if (sourceType !== 'news') {
      // Контракт заложен (ТЗ-100 v12), сущности появятся отдельными миграциями.
      throw new ResolveSourceError(400, 'тип источника пока не поддержан backend');
    }
    const sourceId = body.source_id !== undefined ? String(body.source_id) : '';
    if (!sourceId) {
      throw new ResolveSourceError(400, 'укажите новость-источник');
    }
    const news = await query(`SELECT id FROM news WHERE id = $1`, [sourceId]);
    if (news.rows.length === 0) {
      throw new ResolveSourceError(400, 'укажите новость-источник (новость не найдена)');
    }
    return { source_type: 'news', source_news_id: sourceId };
  }
  return null; // источник не передан — решает вызывающий код по контексту
}


// ═══════════════════════════════════════════════════════════════════════════
// GET /tags?q= — единая база тегов для тег-пикера (ТЗ-101 v3/v14, критерий 21)
// ═══════════════════════════════════════════════════════════════════════════
router.get('/tags', h(async (req, res) => {
  const q = String(req.query.q || '').trim();
  // ILIKE — только PG; SQLite: регистр-варианты (sql.js без ICU, см. хелпер выше)
  const rows = USE_SQLITE
    ? await query(
        `SELECT tag_id, tag_name, tag_type FROM user_defined_tags ORDER BY tag_name`, [],
      )
    : await query(
        `SELECT tag_id, tag_name, tag_type FROM user_defined_tags
         WHERE ($1 = '' OR tag_id ILIKE $2 OR tag_name ILIKE $2)
         ORDER BY tag_name LIMIT 8`,
        [q, `%${escapeLike(q)}%`],
      );
  const list = USE_SQLITE
    ? rows.rows
        .filter((t: any) => !q || matchesQuery(t.tag_id, q) || matchesQuery(t.tag_name, q))
        .slice(0, 8)
    : rows.rows;
  res.json(list.map((r: any) => ({ tag_id: r.tag_id, tag_name: r.tag_name, tag_type: r.tag_type })));
}));

// ═══════════════════════════════════════════════════════════════════════════
// GET /plans — активные тарифы для чекбоксов редактора (ТЗ-101 v6, критерий 17)
// ═══════════════════════════════════════════════════════════════════════════
router.get('/plans', h(async (_req, res) => {
  const plans = await getActivePlans();
  res.json(plans.map((p: any) => ({
    id: p.id, name: p.name, price: p.price, plan_level: p.plan_level,
  })));
}));

// ═══════════════════════════════════════════════════════════════════════════
// GET /news-search?q= — поиск новости для привязки (ТЗ-101 v15; ≥2 символа)
// ═══════════════════════════════════════════════════════════════════════════
router.get('/news-search', h(async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 2) return fail(res, 400, 'Минимум 2 символа для поиска');
  const rows = USE_SQLITE
    ? await query(
        `SELECT id, slug, title_ru, published_at FROM news ORDER BY published_at DESC LIMIT 500`, [],
      )
    : await query(
        `SELECT id, slug, title_ru, published_at FROM news
         WHERE title_ru ILIKE $1
         ORDER BY published_at DESC LIMIT 10`,
        [`%${escapeLike(q)}%`],
      );
  const list = USE_SQLITE
    ? rows.rows.filter((n: any) => matchesQuery(n.title_ru, q)).slice(0, 10)
    : rows.rows;
  res.json(list.map((r: any) => ({
    id: r.id, slug: r.slug, title_ru: r.title_ru, published_at: r.published_at,
  })));
}));

// ═══════════════════════════════════════════════════════════════════════════
// POST /resolve-source — резолв URL → источник (ТЗ-101 v15, критерий 25)
// ═══════════════════════════════════════════════════════════════════════════
router.post('/resolve-source', h(async (req, res) => {
  try {
    const resolved = await resolveSourceUrl(req.body?.url);
    res.json(resolved);
  } catch (err: any) {
    if (err instanceof ResolveSourceError) {
      return fail(res, err.status, err.message);
    }
    throw err;
  }
}));

// ═══════════════════════════════════════════════════════════════════════════
// Категории (ТЗ-101 v9, критерий 20)
// ═══════════════════════════════════════════════════════════════════════════

const CATEGORY_ID_RE = /^[a-z0-9-]{2,50}$/;

async function categoryCoursesCount(categoryId: string): Promise<number> {
  // Админский счётчик: ВСЕ живые курсы (любой статус/visibility)
  const r = await query(
    `SELECT COUNT(*) AS cnt FROM courses WHERE category_id = $1 AND deleted_at IS NULL`,
    [categoryId],
  );
  return Number(r.rows[0]?.cnt || 0);
}

router.get('/categories', h(async (_req, res) => {
  const rows = await query(
    `SELECT id, name, description, position FROM course_categories ORDER BY position ASC`,
    [],
  );
  const out = [];
  for (const row of rows.rows) {
    out.push({
      id: row.id,
      name: row.name,
      description: row.description,
      position: row.position,
      courses_count: await categoryCoursesCount(row.id),
    });
  }
  res.json(out);
}));

router.post('/categories', h(async (req, res) => {
  const id = String(req.body?.id || '').trim();
  const name = String(req.body?.name || '').trim();
  const description = String(req.body?.description || '').trim();
  if (!CATEGORY_ID_RE.test(id)) {
    return fail(res, 400, "id категории — формат ^[a-z0-9-]{2,50}$");
  }
  if (!name) return fail(res, 400, 'Укажите название категории');
  const dup = await query(`SELECT 1 FROM course_categories WHERE id = $1`, [id]);
  if (dup.rows.length > 0) return fail(res, 409, 'Категория с таким id уже существует');
  const maxPos = await query(
    `SELECT COALESCE(MAX(position), 0) AS mp FROM course_categories`, [],
  );
  await query(
    `INSERT INTO course_categories (id, name, description, position) VALUES ($1, $2, $3, $4)`,
    [id, name, description, Number(maxPos.rows[0].mp) + 1],
  );
  invalidateEducationCache();
  res.status(201).json({ id, name, description, position: Number(maxPos.rows[0].mp) + 1, courses_count: 0 });
}));

router.put('/categories/:id', h(async (req, res) => {
  const { id } = req.params;
  const exists = await query(`SELECT 1 FROM course_categories WHERE id = $1`, [id]);
  if (exists.rows.length === 0) return fail(res, 404, 'Категория не найдена');
  if (req.body?.id !== undefined && String(req.body.id) !== id) {
    // id — FK у курсов; «переименование ключа» = создать новую и перевести курсы
    return fail(res, 400, 'Смена id категории запрещена (id является ключом у курсов)');
  }
  const name = req.body?.name !== undefined ? String(req.body.name).trim() : null;
  const description = req.body?.description !== undefined ? String(req.body.description).trim() : null;
  if (name !== null && !name) return fail(res, 400, 'Название не может быть пустым');
  await query(
    `UPDATE course_categories SET
       name = COALESCE($2, name),
       description = COALESCE($3, description)
     WHERE id = $1`,
    [id, name, description],
  );
  invalidateEducationCache();
  const row = await query(`SELECT * FROM course_categories WHERE id = $1`, [id]);
  res.json({
    ...row.rows[0],
    courses_count: await categoryCoursesCount(id),
  });
}));

router.post('/categories/reorder', h(async (req, res) => {
  const ids: unknown = req.body?.ids;
  if (!Array.isArray(ids) || ids.length === 0) {
    return fail(res, 400, 'ids — непустой массив (полный новый порядок)');
  }
  const strIds = ids.map((x) => String(x));
  if (new Set(strIds).size !== strIds.length) return fail(res, 400, 'Дубли в ids');
  const all = await query(`SELECT id FROM course_categories`, []);
  const existing = new Set(all.rows.map((r: any) => r.id));
  if (!strIds.every((x) => existing.has(x))) {
    return fail(res, 400, 'ids должен содержать все категории без лишних');
  }
  // Полный порядок: position = i+1 (SQLite: последовательные UPDATE, риск гонки
  // при двух редакторах принят — ТЗ-101 риски; редактор один)
  for (let i = 0; i < strIds.length; i++) {
    await query(`UPDATE course_categories SET position = $1 WHERE id = $2`, [i + 1, strIds[i]]);
  }
  invalidateEducationCache();
  res.json({ ok: true });
}));

router.delete('/categories/:id', h(async (req, res) => {
  const { id } = req.params;
  const exists = await query(`SELECT 1 FROM course_categories WHERE id = $1`, [id]);
  if (exists.rows.length === 0) return fail(res, 404, 'Категория не найдена');
  const count = await categoryCoursesCount(id);
  if (count > 0) {
    return fail(res, 409, `в категории ${count} курса(ов) — сначала переведите их`);
  }
  await query(`DELETE FROM course_categories WHERE id = $1`, [id]);
  invalidateEducationCache();
  res.json({ ok: true });
}));


// ═══════════════════════════════════════════════════════════════════════════
// Курсы (ТЗ-101 Задача 1)
// ═══════════════════════════════════════════════════════════════════════════

function boolDb(v: any): boolean {
  // SQLite возвращает 1/0, PG — true/false
  return v === true || v === 1;
}

/** Полная карточка курса для редактора (GET /courses/:id и ответ PUT). */
async function fetchCourseCard(courseId: string): Promise<any | null> {
  const courseR = await query(
    `SELECT c.*, cc.name AS category_name
     FROM courses c
     LEFT JOIN course_categories cc ON cc.id = c.category_id
     WHERE c.id = $1`,
    [courseId],
  );
  if (courseR.rows.length === 0) return null;
  const c = courseR.rows[0];

  const [lessonsR, tariffsR, subEnrollR, materialsR, linksR, tagsR] = await Promise.all([
    query(`SELECT * FROM course_lessons WHERE course_id = $1 ORDER BY position ASC`, [courseId]),
    query(`SELECT plan_id FROM course_tariffs WHERE course_id = $1`, [courseId]),
    query(
      `SELECT COUNT(*) AS cnt FROM course_enrollments WHERE course_id = $1 AND source = 'subscription'`,
      [courseId],
    ),
    query(
      `SELECT * FROM course_materials WHERE course_id = $1 ORDER BY position ASC`,
      [courseId],
    ),
    query(
      `SELECT n.id, n.slug, n.title_ru, n.published_at
       FROM news_course_links l JOIN news n ON n.id = l.news_id
       WHERE l.course_id = $1 ORDER BY l.position ASC`,
      [courseId],
    ),
    query(
      `SELECT ct.tag_id, udt.tag_name
       FROM course_tags ct
       LEFT JOIN user_defined_tags udt ON udt.tag_id = ct.tag_id
       WHERE ct.course_id = $1`,
      [courseId],
    ),
  ]);

  // ТЗ-141: счётчик approved-материалов по урокам — считаем в JS из уже
  // загруженных materialsR (без N+1: отдельный запрос на каждый урок не нужен).
  const materialsCountByLesson = new Map<string, number>();
  for (const m of materialsR.rows) {
    if (m.lesson_id && m.status === 'approved') {
      materialsCountByLesson.set(m.lesson_id, (materialsCountByLesson.get(m.lesson_id) || 0) + 1);
    }
  }

  // Тесты уроков (lesson_tests UNIQUE(lesson_id))
  const lessons = [];
  for (const l of lessonsR.rows) {
    const testR = await query(
      `SELECT * FROM lesson_tests WHERE lesson_id = $1`,
      [l.id],
    );
    lessons.push({
      id: l.id,
      position: l.position,
      title: l.title,
      kind: l.kind,
      text_content: l.text_content,
      video_source: l.video_source,
      video_embed_url: l.video_embed_url,
      video_file_url: l.video_file_url,
      duration_min: l.duration_min,
      duration_manual: boolDb(l.duration_manual),
      is_free_preview: boolDb(l.is_free_preview),
      unlock_after_days: l.unlock_after_days,
      buttons: parseJsonField<LessonButton[]>(l.buttons, []),
      // ТЗ-141: маркер «в уроке есть материалы» на плашке (только approved —
      // pending/rejected ученик не видит, маркер не должен врать из-за UGC).
      materials_count: materialsCountByLesson.get(l.id) || 0,
      test: testR.rows.length > 0
        ? {
            id: testR.rows[0].id,
            pass_score: testR.rows[0].pass_score,
            is_blocking: boolDb(testR.rows[0].is_blocking),
            questions: parseJsonField<any[]>(testR.rows[0].questions, []),
          }
        : null,
    });
  }

  // Источник situational: живой FK → {type, id, title}
  let source: { type: string; id: string; title: string | null } | null = null;
  if (c.source_type === 'news' && c.source_news_id) {
    const newsR = await query(`SELECT id, title_ru FROM news WHERE id = $1`, [c.source_news_id]);
    source = newsR.rows.length > 0
      ? { type: 'news', id: newsR.rows[0].id, title: newsR.rows[0].title_ru }
      : null;
  }

  return {
    id: c.id,
    slug: c.slug,
    title: c.title,
    description: c.description,
    cover_url: c.cover_url,
    type: c.type,
    size: c.size,
    price: Number(c.price),
    badges: parseJsonField<string[]>(c.badges, []),
    status: c.status,
    visibility: c.visibility,
    subscription_unlock_mode: c.subscription_unlock_mode,
    category_id: c.category_id,
    category_name: c.category_name || null,
    author: c.author,
    relevant_until: c.relevant_until,
    // ТЗ-177: порог косинуса — редактор показывает после перезахода в табу.
    embedding_threshold: c.embedding_threshold === null || c.embedding_threshold === undefined
      ? null
      : Number(c.embedding_threshold),
    source_type: c.source_type,
    source_news_id: c.source_news_id,
    source,
    is_orphan: c.type === 'situational' && c.source_type !== null && c.source_news_id === null,
    deleted_at: c.deleted_at,
    created_by: c.created_by,
    created_at: c.created_at,
    updated_at: c.updated_at,
    tariff_ids: tariffsR.rows.map((r: any) => r.plan_id),
    subscription_enrollments_count: Number(subEnrollR.rows[0]?.cnt || 0),
    lessons,
    materials: materialsR.rows.map((m: any) => ({
      id: m.id,
      kind: m.kind,
      title: m.title,
      url: m.url,
      news_id: m.news_id,
      is_free: boolDb(m.is_free),
      position: m.position,
      lesson_id: m.lesson_id ?? null,
    })),
    linked_news: linksR.rows.map((n: any) => ({
      id: n.id, slug: n.slug, title_ru: n.title_ru, published_at: n.published_at,
    })),
    tags: tagsR.rows.map((t: any) => ({ id: t.tag_id, label: t.tag_name || t.tag_id })),
  };
}

// GET /courses — таблица: любой статус, deleted_at IS NULL (критерии 1, 13/24)
router.get('/courses', h(async (req, res) => {
  const includeDeleted = req.query.include_deleted === '1';
  const orphansOnly = req.query.orphans === '1';
  const rows = await query(
    `SELECT c.*, cc.name AS category_name,
       (SELECT COUNT(*) FROM course_lessons cl WHERE cl.course_id = c.id) AS lessons_count,
       (SELECT COUNT(*) FROM course_enrollments ce WHERE ce.course_id = c.id) AS enrollments_count
     FROM courses c
     LEFT JOIN course_categories cc ON cc.id = c.category_id
     WHERE ($1 OR c.deleted_at IS NULL)
       AND ($2 OR NOT (c.type = 'situational' AND c.source_type IS NOT NULL AND c.source_news_id IS NULL))
     ORDER BY c.created_at DESC`,
    [includeDeleted, orphansOnly],
  );
  res.json(rows.rows.map((c: any) => ({
    id: c.id,
    slug: c.slug,
    title: c.title,
    type: c.type,
    size: c.size,
    status: c.status,
    visibility: c.visibility,
    price: Number(c.price),
    badges: parseJsonField<string[]>(c.badges, []),
    cover_url: c.cover_url,
    category_id: c.category_id,
    category_name: c.category_name || null,
    source_type: c.source_type,
    source_news_id: c.source_news_id,
    is_orphan: c.type === 'situational' && c.source_type !== null && c.source_news_id === null,
    deleted_at: c.deleted_at,
    lessons_count: Number(c.lessons_count),
    enrollments_count: Number(c.enrollments_count),
    created_at: c.created_at,
    updated_at: c.updated_at,
  })));
}));

// POST /courses — создание черновика (критерий 2)
router.post('/courses', h(async (req, res) => {
  const adminId = req.user!.userId;
  const body = req.body || {};

  const title = String(body.title || '').trim();
  if (!title) return fail(res, 400, 'Укажите название курса');

  const type = body.type !== undefined ? String(body.type) : 'course';
  if (!['course', 'situational'].includes(type)) {
    return fail(res, 400, "type — только 'course' | 'situational'");
  }

  const description = sanitizeLessonHtml(String(body.description || ''));
  const price = body.price !== undefined ? Number(body.price) : 0;
  if (!Number.isInteger(price) || price < 0) return fail(res, 400, 'price — целое число ≥ 0');

  const size = body.size !== undefined ? String(body.size) : 'standard';
  if (!['micro', 'standard', 'full'].includes(size)) {
    return fail(res, 400, "size — только 'micro' | 'standard' | 'full'");
  }

  const author = body.author !== undefined && String(body.author).trim()
    ? String(body.author).trim().substring(0, 100)
    : 'Редакция PULSE';

  let categoryId: string | null = null;
  if (body.category_id !== undefined && body.category_id !== null) {
    const cat = await query(`SELECT 1 FROM course_categories WHERE id = $1`, [String(body.category_id)]);
    if (cat.rows.length === 0) return fail(res, 400, 'несуществующая категория');
    categoryId = String(body.category_id);
  }

  // Источник situational-курса: обязателен (ТЗ-101 v13/v15)
  let source: SourceResolution | null = null;
  try {
    source = await resolveCourseSource(body);
  } catch (err: any) {
    if (err instanceof ResolveSourceError) return fail(res, err.status, err.message);
    throw err;
  }
  if (type === 'situational' && !source) {
    return fail(res, 400, 'укажите источник');
  }

  const tagIds = await validateTagIds(body.tag_ids ?? []);
  if (typeof tagIds === 'string') return fail(res, 400, tagIds);

  const id = crypto.randomUUID();
  const slug = await generateCourseSlug(title);

  await query(
    `INSERT INTO courses
       (id, title, slug, description, type, size, price, status, visibility,
        category_id, author, relevant_until, source_type, source_news_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'draft', 'public', $8, $9, $10, $11, $12, $13)`,
    [
      id, title, slug, description, type, size, price, categoryId, author,
      body.relevant_until ? String(body.relevant_until) : null,
      source?.source_type ?? null,
      source?.source_news_id ?? null,
      adminId,
    ],
  );

  // Теги курса (v3)
  for (const tagId of tagIds as string[]) {
    await query(
      `INSERT INTO course_tags (course_id, tag_id) VALUES ($1, $2)`,
      [id, tagId],
    );
  }

  // Двунаправленная связь: source-новость → и в news_course_links (v13)
  if (source?.source_type === 'news' && source.source_news_id) {
    await query(
      `INSERT INTO news_course_links (news_id, course_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [source.source_news_id, id],
    );
  }

  invalidateEducationCache();
  scheduleEducationSeoRebuild(); // ТЗ-164: новый курс → SEO-файлы
  logUserEvent(adminId, 'education.course_created', { course_id: id, title, type });

  res.status(201).json(await fetchCourseCard(id));
}));

// GET /courses/:id — полная карточка редактора
router.get('/courses/:id', h(async (req, res) => {
  const card = await fetchCourseCard(req.params.id);
  if (!card) return fail(res, 404, 'Курс не найден');
  res.json(card);
}));

// PUT /courses/:id — обновление полей (критерии 3, 16-19, 21, 22, 26)
router.put('/courses/:id', h(async (req, res) => {
  const adminId = req.user!.userId;
  const courseId = req.params.id;
  const courseR = await query(`SELECT * FROM courses WHERE id = $1`, [courseId]);
  if (courseR.rows.length === 0) return fail(res, 404, 'Курс не найден');
  const course = courseR.rows[0];
  const body = req.body || {};

  const sets: string[] = [];
  const params: any[] = [];
  const setField = (clause: string, value: any) => {
    params.push(value);
    sets.push(clause.replace('?', `$${params.length}`));
  };

  if (body.title !== undefined) {
    const title = String(body.title).trim();
    if (!title) return fail(res, 400, 'title — непустая строка');
    setField('title = ?', title);
  }
  if (body.description !== undefined) {
    // ТЗ-108: описание курса — теперь HTML (тот же whitelist, что у текста урока)
    setField('description = ?', sanitizeLessonHtml(String(body.description)));
  }
  if (body.price !== undefined) {
    const price = Number(body.price);
    if (!Number.isInteger(price) || price < 0) return fail(res, 400, 'price — целое число ≥ 0');
    setField('price = ?', price);
  }
  if (body.badges !== undefined) {
    const allowed = ['new', 'popular', 'recommended'];
    if (!Array.isArray(body.badges) ||
        body.badges.length > 2 ||
        !body.badges.every((b: any) => allowed.includes(String(b)))) {
      return fail(res, 400, 'badges — не более 2 меток из списка new/popular/recommended');
    }
    setField('badges = ?', JSON.stringify(body.badges));
  }
  if (body.size !== undefined) {
    if (!['micro', 'standard', 'full'].includes(String(body.size))) {
      return fail(res, 400, "size — только 'micro' | 'standard' | 'full'");
    }
    setField('size = ?', String(body.size));
  }
  if (body.visibility !== undefined) {
    if (!['public', 'hidden'].includes(String(body.visibility))) {
      return fail(res, 400, "visibility — только 'public' | 'hidden'");
    }
    setField('visibility = ?', String(body.visibility));
  }
  if (body.category_id !== undefined) {
    if (body.category_id === null) {
      setField('category_id = ?', null);
    } else {
      const cat = await query(`SELECT 1 FROM course_categories WHERE id = $1`, [String(body.category_id)]);
      if (cat.rows.length === 0) return fail(res, 400, 'несуществующая категория');
      setField('category_id = ?', String(body.category_id));
    }
  }
  if (body.author !== undefined) {
    const author = String(body.author).trim();
    if (!author || author.length > 100) {
      return fail(res, 400, 'author — непустая строка до 100 символов');
    }
    setField('author = ?', author);
  }
  if (body.relevant_until !== undefined) {
    setField('relevant_until = ?', body.relevant_until ? String(body.relevant_until) : null);
  }
  if (body.subscription_unlock_mode !== undefined) {
    if (!['full', 'drip'].includes(String(body.subscription_unlock_mode))) {
      return fail(res, 400, "subscription_unlock_mode — только 'full' | 'drip'");
    }
    setField('subscription_unlock_mode = ?', String(body.subscription_unlock_mode));
  }
  // ТЗ-177: порог косинусной записи предложений курса (NULL — выкл, как раньше)
  let thresholdChanged = false;
  if (body.embedding_threshold !== undefined) {
    if (body.embedding_threshold === null) {
      thresholdChanged = course.embedding_threshold !== null;
      setField('embedding_threshold = ?', null);
    } else {
      const thr = Number(body.embedding_threshold);
      if (!Number.isFinite(thr) || thr < 0.3 || thr > 0.95) {
        return fail(res, 400, 'embedding_threshold — число 0.30–0.95 или null');
      }
      thresholdChanged = Number(course.embedding_threshold) !== thr;
      setField('embedding_threshold = ?', thr);
    }
  }

  // Тип курса и источник (v11/v13): situational → source обязателен;
  // situational → course: обнуляем source_* и relevant_until (news_course_links НЕ трогаем)
  let newType = course.type;
  if (body.type !== undefined) {
    if (!['course', 'situational'].includes(String(body.type))) {
      return fail(res, 400, "type — только 'course' | 'situational'");
    }
    newType = String(body.type);
  }

  let source: SourceResolution | null = null;
  const hasSourceInput =
    (typeof body.source_url === 'string' && body.source_url.trim()) ||
    (body.source_type !== undefined && body.source_type !== null);
  try {
    source = hasSourceInput ? await resolveCourseSource(body) : null;
  } catch (err: any) {
    if (err instanceof ResolveSourceError) return fail(res, err.status, err.message);
    throw err;
  }

  if (newType === 'situational') {
    if (source) {
      setField('source_type = ?', source.source_type);
      setField('source_news_id = ?', source.source_news_id);
      // Двунаправленная связь (INSERT OR IGNORE / ON CONFLICT DO NOTHING —
      // адаптер SQLite конвертирует ON CONFLICT DO NOTHING → OR IGNORE)
      if (source.source_type === 'news' && source.source_news_id) {
        await query(
          `INSERT INTO news_course_links (news_id, course_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
          [source.source_news_id, courseId],
        );
      }
    } else if (course.type !== 'situational') {
      // course → situational без источника — 400
      return fail(res, 400, 'укажите источник');
    }
    // situational → situational без source-полей: сохраняем текущий источник
  } else if (course.type === 'situational') {
    // situational → course: обнуляем source и relevant_until (v11; критерий 22)
    setField('source_type = ?', null);
    setField('source_news_id = ?', null);
    setField('relevant_until = ?', null);
  }
  if (body.type !== undefined) {
    setField('type = ?', newType);
  }

  if (sets.length > 0) {
    sets.push(`updated_at = ${nowSql()}`);
    await query(
      `UPDATE courses SET ${sets.join(', ')} WHERE id = $${params.length + 1}`,
      [...params, courseId],
    );
  }

  // ТЗ-177: смена порога косинуса → повторный ретроскан, чтобы предложения
  // по новому порогу появились без ручной перепубликации (асинхронно;
  // ТЗ-289: тяжёлый пересчёт — fire-and-forget в bg-пуле)
  if (thresholdChanged && isEducationMatchEnabled()) {
    void runInBg(() => retroscanCourse(courseId)).catch((err: any) => {
      console.warn(`[EducationMatch] retroscan after threshold change ${courseId} failed:`, err?.message);
    });
  }

  // Тарифы курса (v6): полная замена, валидация активных планов (критерий 17)
  if (body.tariff_ids !== undefined) {
    if (!Array.isArray(body.tariff_ids)) return fail(res, 400, 'tariff_ids — массив id планов');
    const planIds = body.tariff_ids.map((x: any) => String(x));
    const plans = await getActivePlans();
    const activeIds = new Set(plans.map((p: any) => p.id));
    const missing = planIds.filter((id: string) => !activeIds.has(id));
    if (missing.length > 0) {
      return fail(res, 400, `несуществующие или неактивные планы: ${missing.join(', ')}`);
    }
    // Замена набора — в транзакции (ТЗ-106 Задача 3): падение между
    // DELETE и INSERT не должно оставлять курс без тарифов. SQLite-режим
    // (pool=null) — последовательно, как принято в этом файле.
    if (pool) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`DELETE FROM course_tariffs WHERE course_id = $1`, [courseId]);
        for (const planId of planIds) {
          await client.query(
            `INSERT INTO course_tariffs (course_id, plan_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
            [courseId, planId],
          );
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    } else {
      await query(`DELETE FROM course_tariffs WHERE course_id = $1`, [courseId]);
      for (const planId of planIds) {
        await query(
          `INSERT INTO course_tariffs (course_id, plan_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
          [courseId, planId],
        );
      }
    }
  }

  invalidateEducationCache();
  scheduleEducationSeoRebuild(); // ТЗ-164: правка title/description/slug/price/visibility → SEO-файлы
  logUserEvent(adminId, 'education.course_updated', { course_id: courseId });

  // ТЗ-103 Задача 1: смена title/description → асинхронный пересчёт эмбеддинга
  if (body.title !== undefined || body.description !== undefined) {
    scheduleCourseReembedding(courseId);
  }

  res.json(await fetchCourseCard(courseId));
}));

// PUT /courses/:id/tags — полная замена набора тегов (v3, критерий 21)
router.put('/courses/:id/tags', h(async (req, res) => {
  const courseId = req.params.id;
  const courseR = await query(`SELECT 1 FROM courses WHERE id = $1`, [courseId]);
  if (courseR.rows.length === 0) return fail(res, 404, 'Курс не найден');
  const tagIds = await validateTagIds(req.body?.tag_ids ?? []);
  if (typeof tagIds === 'string') return fail(res, 400, tagIds);
  await query(`DELETE FROM course_tags WHERE course_id = $1`, [courseId]);
  for (const tagId of tagIds as string[]) {
    await query(`INSERT INTO course_tags (course_id, tag_id) VALUES ($1, $2)`, [courseId, tagId]);
  }
  invalidateEducationCache();
  logUserEvent(req.user!.userId, 'education.course_updated', { course_id: courseId, field: 'tags' });
  res.json({ tag_ids: tagIds });
}));

// POST /courses/:id/publish — проверки 422 (критерий 4, 22)
router.post('/courses/:id/publish', h(async (req, res) => {
  const adminId = req.user!.userId;
  const courseId = req.params.id;
  const courseR = await query(`SELECT * FROM courses WHERE id = $1`, [courseId]);
  if (courseR.rows.length === 0) return fail(res, 404, 'Курс не найден');
  const course = courseR.rows[0];
  if (course.deleted_at) return fail(res, 409, 'Курс удалён — сначала восстановите');

  const lessons = await query(
    `SELECT COUNT(*) AS cnt FROM course_lessons WHERE course_id = $1`, [courseId],
  );
  if (Number(lessons.rows[0].cnt) < 1) {
    return fail(res, 422, 'Нельзя опубликовать курс без уроков');
  }
  if (course.type === 'situational') {
    if (course.source_type !== 'news' || !course.source_news_id) {
      return fail(res, 422, 'У ситуационного курса нет живого источника');
    }
    const news = await query(`SELECT 1 FROM news WHERE id = $1`, [course.source_news_id]);
    if (news.rows.length === 0) {
      return fail(res, 422, 'Новость-источник удалена — привяжите новый источник');
    }
  }
  if (course.relevant_until) {
    const until = new Date(course.relevant_until).getTime();
    if (Number.isFinite(until) && until <= Date.now()) {
      return fail(res, 422, 'Срок актуальности истёк — продлите relevant_until');
    }
  }

  await query(
    `UPDATE courses SET status = 'published', updated_at = ${nowSql()} WHERE id = $1`,
    [courseId],
  );
  invalidateEducationCache();
  scheduleEducationSeoRebuild(); // ТЗ-164
  logUserEvent(adminId, 'education.course_published', { course_id: courseId });
  // ТЗ-103: публикация — всегда пересчитываем эмбеддинг и запускаем
  // ретроскан новостей за 14 дней (асинхронно, флаг EDUCATION_MATCH_ENABLED)
  onCoursePublished(courseId);
  res.json(await fetchCourseCard(courseId));
}));

// POST /courses/:id/archive
router.post('/courses/:id/archive', h(async (req, res) => {
  const courseId = req.params.id;
  const courseR = await query(`SELECT id FROM courses WHERE id = $1`, [courseId]);
  if (courseR.rows.length === 0) return fail(res, 404, 'Курс не найден');
  await query(
    `UPDATE courses SET status = 'archived', updated_at = ${nowSql()} WHERE id = $1`,
    [courseId],
  );
  invalidateEducationCache();
  scheduleEducationSeoRebuild(); // ТЗ-164
  logUserEvent(req.user!.userId, 'education.course_archived', { course_id: courseId });
  res.json(await fetchCourseCard(courseId));
}));

// POST /courses/:id/delete — soft delete, идемпотентно (v3; критерий 22-уточнение)
router.post('/courses/:id/delete', h(async (req, res) => {
  const adminId = req.user!.userId;
  const courseId = req.params.id;
  const courseR = await query(`SELECT * FROM courses WHERE id = $1`, [courseId]);
  if (courseR.rows.length === 0) return fail(res, 404, 'Курс не найден');
  if (courseR.rows[0].deleted_at) {
    return res.json({ ok: true, already_deleted: true }); // идемпотентно
  }
  const purchases = await query(
    `SELECT COUNT(*) AS cnt FROM course_enrollments WHERE course_id = $1 AND source = 'purchase'`,
    [courseId],
  );
  if (Number(purchases.rows[0].cnt) > 0) {
    return fail(res, 409, 'курс с активными покупками, только архив');
  }
  await query(
    `UPDATE courses SET deleted_at = ${nowSql()}, updated_at = ${nowSql()} WHERE id = $1`,
    [courseId],
  );
  invalidateEducationCache();
  scheduleEducationSeoRebuild(); // ТЗ-164
  logUserEvent(adminId, 'education.course_deleted', { course_id: courseId });
  res.json({ ok: true });
}));

// POST /courses/:id/restore
router.post('/courses/:id/restore', h(async (req, res) => {
  const courseId = req.params.id;
  const courseR = await query(`SELECT id FROM courses WHERE id = $1`, [courseId]);
  if (courseR.rows.length === 0) return fail(res, 404, 'Курс не найден');
  await query(
    `UPDATE courses SET deleted_at = NULL, updated_at = ${nowSql()} WHERE id = $1`,
    [courseId],
  );
  invalidateEducationCache();
  scheduleEducationSeoRebuild(); // ТЗ-164
  logUserEvent(req.user!.userId, 'education.course_restored', { course_id: courseId });
  res.json(await fetchCourseCard(courseId));
}));

// POST /courses/:id/cover — обложка: magic bytes + EXIF strip (v12 S2/S3; критерий 8, 23)
router.post('/courses/:id/cover', uploadMw(coverUpload, 'file'), h(async (req, res) => {
  const adminId = req.user!.userId;
  const courseId = req.params.id;
  const courseR = await query(`SELECT cover_url FROM courses WHERE id = $1`, [courseId]);
  if (courseR.rows.length === 0) return fail(res, 404, 'Курс не найден');

  if (!(await checkRateLimit(req, res, lmsUploadLimiter))) return; // 429 уже отправлен

  const file = (req as any).file as Express.Multer.File | undefined;
  if (!file || !file.buffer || file.buffer.length === 0) {
    return fail(res, 400, 'Файл не загружен (field: file)');
  }

  // S2: тип по magic bytes, не по Content-Type клиента
  const ft = await fileType.fromBuffer(file.buffer);
  if (!ft || !COVER_MIMES.has(ft.mime)) {
    return fail(res, 415, 'Допустимы только jpg/png/webp');
  }

  // EXIF strip (S3): rotate() применяет orientation, withMetadata НЕ вызываем —
  // метаданные камеры/GPS не копируются в выходной файл.
  // ТЗ-198: обложки жмутся до WebP ≤1920px q82 (вес в 3–6 раз ниже оригинала).
  let derivatives: CoverDerivatives;
  try {
    derivatives = await compressCoverImage(file.buffer);
  } catch (err: any) {
    if (err instanceof CoverImageError) return fail(res, err.status, err.message);
    throw err;
  }

  try {
    // ТЗ-205.1: оба файла с ОДНИМ uuid — производная .og.jpg выводится из cover_url
    const uuid = crypto.randomUUID();
    const put = await putBuffer(derivatives.webp, 'courses', 'cover.webp', { relPath: `/media/courses/${uuid}.webp` });
    await putBuffer(derivatives.ogJpg, 'courses', 'cover.og.jpg', { relPath: `/media/courses/${uuid}.og.jpg` });
    const oldCover = courseR.rows[0].cover_url;
    await query(
      `UPDATE courses SET cover_url = $1, updated_at = ${nowSql()} WHERE id = $2`,
      [put.relPath, courseId],
    );
    // S7: старая обложка → soft-delete в tmp/trash (retention 30 дней); og.jpg-пара тоже
    if (oldCover && String(oldCover).startsWith('/media/')) {
      removeFile(String(oldCover)).catch((e: any) =>
        console.warn('[AdminEducation] old cover removeFile failed:', e?.message));
      const oldOg = ogJpgPathFromCover(String(oldCover));
      if (oldOg) removeFile(oldOg).catch(() => {});
    }
    invalidateEducationCache();
    scheduleEducationSeoRebuild(); // ТЗ-164: смена og:image
    logUserEvent(adminId, 'education.course_updated', { course_id: courseId, field: 'cover' });
    res.json({ cover_url: put.relPath });
  } catch (err: any) {
    if (err instanceof StorageError) return fail(res, err.status, err.message);
    throw err;
  }
}));

// ТЗ-136: картинка для вставки в текст урока/описание курса.
// Пайплайн = обложка (magic bytes + EXIF strip + bomb-лимит), но kind='content'
// и без UPDATE — фронт сам вставляет relPath в HTML. Контентный kind публичный
// (см. PUBLIC_KINDS): путь живёт в text_content навсегда, signed URL с часовым
// TTL протух бы.
router.post('/content-image', uploadMw(contentImageUpload, 'file'), h(async (req, res) => {
  const adminId = req.user!.userId;
  if (!(await checkRateLimit(req, res, lmsUploadLimiter))) return; // 429 уже отправлен

  const file = (req as any).file as Express.Multer.File | undefined;
  if (!file || !file.buffer || file.buffer.length === 0) {
    return fail(res, 400, 'Файл не загружен (field: file)');
  }

  // ТЗ-219: пайплайн (magic bytes → EXIF strip → 50 Мпикс → ≤1600px q82)
  // вынесен в общий хелпер — тот же код у MD-импорта base64-картинок
  let normalized: Buffer;
  let ext: string;
  try {
    const norm = await normalizeContentImage(file.buffer);
    normalized = norm.buffer;
    ext = norm.ext;
  } catch (err) {
    if (err instanceof ContentImageError) return fail(res, err.status, err.message);
    throw err;
  }

  try {
    const put = await putBuffer(normalized, 'content', `img.${ext}`);
    logUserEvent(adminId, 'education.content_image_uploaded', { path: put.relPath, size: put.size });
    res.json({ url: put.relPath }); // { url: '/media/content/<uuid>.<ext>' }
  } catch (err: any) {
    if (err instanceof StorageError) return fail(res, err.status, err.message);
    throw err;
  }
}));


// ═══════════════════════════════════════════════════════════════════════════
// Уроки (ТЗ-101; критерии 5, 6, 16, 23, 26)
// ═══════════════════════════════════════════════════════════════════════════

async function lessonExistsInCourse(courseId: string, lessonId: string): Promise<boolean> {
  const r = await query(
    `SELECT 1 FROM course_lessons WHERE id = $1 AND course_id = $2`,
    [lessonId, courseId],
  );
  return r.rows.length > 0;
}

router.get('/courses/:id/lessons', h(async (req, res) => {
  const courseR = await query(`SELECT 1 FROM courses WHERE id = $1`, [req.params.id]);
  if (courseR.rows.length === 0) return fail(res, 404, 'Курс не найден');
  const rows = await query(
    `SELECT cl.*,
       EXISTS (SELECT 1 FROM lesson_tests lt WHERE lt.lesson_id = cl.id) AS has_test,
       (SELECT lt.is_blocking FROM lesson_tests lt WHERE lt.lesson_id = cl.id) AS test_is_blocking,
       (SELECT COUNT(*) FROM course_materials cm
         WHERE cm.lesson_id = cl.id AND cm.status = 'approved') AS materials_count,
       (SELECT ${USE_SQLITE ? 'json_array_length(tl.items)' : 'jsonb_array_length(tl.items)'}
          FROM lesson_todo_lists tl WHERE tl.lesson_id = cl.id) AS todo_count
     FROM course_lessons cl
     WHERE cl.course_id = $1
     ORDER BY cl.position ASC`,
    [req.params.id],
  );
  // ТЗ-257 Задача 1: фронт (LessonForm) читает lesson.test — без объекта
  // импортированный/чужой тест невидим в редакторе (has_test горел, вопросов
  // нет). Один запрос на список (паттерн materials_count), N+1 запрещён.
  const lessonIds = rows.rows.map((l: any) => String(l.id));
  const testsByLesson = new Map<string, { id: string; pass_score: number; is_blocking: boolean; questions: unknown[] }>();
  if (lessonIds.length > 0) {
    const ph = lessonIds.map((_, i) => `$${i + 1}`).join(',');
    const testsR = await query(
      `SELECT id, lesson_id, pass_score, is_blocking, questions
         FROM lesson_tests WHERE lesson_id IN (${ph})`,
      lessonIds,
    );
    for (const t of testsR.rows) {
      testsByLesson.set(String(t.lesson_id), {
        id: String(t.id),
        pass_score: Number(t.pass_score),
        is_blocking: boolDb(t.is_blocking),
        questions: parseJsonField<any[]>(t.questions, []),
      });
    }
  }
  res.json(rows.rows.map((l: any) => ({
    id: l.id,
    position: l.position,
    title: l.title,
    kind: l.kind,
    text_content: l.text_content,
    video_source: l.video_source,
    video_embed_url: l.video_embed_url,
    video_file_url: l.video_file_url,
    duration_min: l.duration_min,
    is_free_preview: boolDb(l.is_free_preview),
    unlock_after_days: l.unlock_after_days,
    buttons: parseJsonField<LessonButton[]>(l.buttons, []),
    // ТЗ-141: маркеры содержимого на плашке урока (легкий эндпоинт без questions)
    has_test: boolDb(l.has_test),
    test_is_blocking: l.has_test ? boolDb(l.test_is_blocking) : false,
    test: testsByLesson.get(String(l.id)) ?? null, // ТЗ-257
    materials_count: Number(l.materials_count) || 0,
    // ТЗ-251 Задача 12: бейдж дел урока; null — блока дел нет (бейдж не рисуем)
    todo_count: l.todo_count == null ? null : Number(l.todo_count),
  })));
}));

// ─── Вставка урока с идемпотентностью ТЗ-157 (общий блок POST lessons и
// ТЗ-159 import-md — SQL не дублируется копипастой). Поля — уже валидированы.
interface InsertLessonFields {
  title: string;
  kind: string;
  text_content: string | null;
  video_source: string | null;
  video_embed_url: string | null;
  duration_min: number | null;
  duration_manual?: number | null;
  is_free_preview: boolean;
  unlock_after_days: number;
  buttons: unknown[];
}

async function insertLessonIdempotent(
  courseId: string,
  payload: InsertLessonFields,
  idemKey: string | null,
  position: number,
): Promise<{ id: string; position: number; alreadyCreated: boolean }> {
  // ТЗ-157: повтор с тем же ключом возвращает уже созданный урок
  // (200 already_created), а не вторую строку
  if (idemKey) {
    const dup = await query(
      `SELECT id, position FROM course_lessons
        WHERE course_id = $1 AND idempotency_key = $2`,
      [courseId, idemKey],
    );
    if (dup.rows.length > 0) {
      return { id: dup.rows[0].id, position: dup.rows[0].position, alreadyCreated: true };
    }
  }

  const durationManual = payload.duration_manual ?? (payload.duration_min != null ? 1 : 0);
  const durationMin = payload.duration_min != null
    ? payload.duration_min
    : computeReadingMinutes(payload.text_content ?? '');

  const id = crypto.randomUUID();
  try {
    await query(
      `INSERT INTO course_lessons
         (id, course_id, position, title, kind, text_content, video_source,
          video_embed_url, video_file_url, duration_min, duration_manual, is_free_preview, unlock_after_days, buttons,
          idempotency_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
      [
        id, courseId, position, payload.title,
        payload.kind,
        payload.text_content,
        payload.video_source,
        payload.video_embed_url,
        null,
        durationMin,
        durationManual,
        payload.is_free_preview,
        payload.unlock_after_days,
        JSON.stringify(payload.buttons),
        idemKey,
      ],
    );
  } catch (e: any) {
    // ТЗ-157: гонка двух параллельных запросов с одним ключом — второй
    // упал на уникальном индексе; отдаём существующий урок, а не 500
    const isUnique = e?.code === '23505' || /UNIQUE constraint failed/i.test(e?.message || '');
    if (isUnique && idemKey) {
      const dup = await query(
        `SELECT id, position FROM course_lessons WHERE course_id = $1 AND idempotency_key = $2`,
        [courseId, idemKey],
      );
      if (dup.rows.length > 0) {
        return { id: dup.rows[0].id, position: dup.rows[0].position, alreadyCreated: true };
      }
    }
    throw e;
  }
  return { id, position, alreadyCreated: false };
}

router.post('/courses/:id/lessons', h(async (req, res) => {
  const courseId = req.params.id;
  const courseR = await query(`SELECT 1 FROM courses WHERE id = $1`, [courseId]);
  if (courseR.rows.length === 0) return fail(res, 404, 'Курс не найден');

  const payload = validateLessonPayload(req.body || {});
  if ('error' in payload) return fail(res, 400, payload.error);
  const title = payload.title ?? String((req.body || {}).title || '').trim();
  if (!title) return fail(res, 400, 'title — непустая строка');

  const maxPos = await query(
    `SELECT COALESCE(MAX(position), 0) AS mp FROM course_lessons WHERE course_id = $1`,
    [courseId],
  );

  const idemKey = String(req.body?.idempotency_key || '').trim() || null;
  const inserted = await insertLessonIdempotent(courseId, {
    title,
    kind: payload.kind ?? 'text',
    text_content: payload.text_content ?? null,
    video_source: payload.video_source ?? null,
    video_embed_url: payload.video_embed_url ?? null,
    duration_min: payload.duration_min ?? null,
    duration_manual: payload.duration_manual ?? null,
    is_free_preview: payload.is_free_preview ?? false,
    unlock_after_days: payload.unlock_after_days ?? 0,
    buttons: payload.buttons ?? [],
  }, idemKey, Number(maxPos.rows[0].mp) + 1);

  invalidateEducationCache();
  scheduleEducationSeoRebuild(); // ТЗ-164: программа курса в SEO-файлах
  logUserEvent(req.user!.userId, 'education.course_updated', { course_id: courseId, field: 'lessons', lesson_id: inserted.id });
  // ТЗ-103 Задача 1: новый урок меняет текст курса → пересчёт эмбеддинга
  scheduleCourseReembedding(courseId);
  if (inserted.alreadyCreated) {
    return res.status(200).json({ id: inserted.id, position: inserted.position, already_created: true });
  }
  res.status(201).json({ id: inserted.id, position: inserted.position });
}));

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-159 — Импорт уроков курса из Markdown-файла
// ═══════════════════════════════════════════════════════════════════════════

router.post('/courses/:id/import-md', uploadMw(mdImportUpload, 'file'), h(async (req, res) => {
  // ТЗ-219 задача 5: с лимитом 50 МБ рейт-лимит обязателен (тот же, что у /content-image)
  if (!(await checkRateLimit(req, res, lmsUploadLimiter))) return; // 429 уже отправлен
  const courseId = req.params.id;
  const courseR = await query(`SELECT description FROM courses WHERE id = $1`, [courseId]);
  if (courseR.rows.length === 0) return fail(res, 404, 'Курс не найден');
  const currentDescription = String(courseR.rows[0].description ?? '');
  if (!req.file) return fail(res, 400, 'Файл не передан (поле file)');
  const ext = (req.file.originalname.split('.').pop() || '').toLowerCase();
  if (!['md', 'markdown', 'txt'].includes(ext)) return fail(res, 400, 'Ожидается .md файл');
  const text = req.file.buffer.toString('utf8');
  if (text.includes('�')) return fail(res, 400, 'Файл не в UTF-8');

  const parsed = parseCourseMd(text);
  if (parsed.errors.length > 0) {
    // Принцип «всё или ничего»: ничего не создаём, даже если часть уроков валидна.
    // ТЗ-219: на этом шаге в storage тоже ничего не записано (картинки — только
    // плейсхолдеры прохода 1) — критерий 6 выполняется по построению.
    return res.status(400).json({
      error: 'Файл не прошёл валидацию',
      details: parsed.errors,
      warnings: parsed.warnings,
    });
  }

  // ТЗ-219 проход 2: декодирование base64 → нормализация → дедупликация →
  // storage. Выполняется и при dry_run (иначе отчёт о битых невозможен, §6.1);
  // в БД — по-прежнему ни одного INSERT до подтверждения.
  // Ревью ТЗ-219 (минор 1): StorageError (507 нет места и т.п.) — с его
  // статусом и сообщением, а не generic 500 (как у /content-image).
  let imagesReport;
  try {
    imagesReport = await processLessonImages(parsed.lessons);
  } catch (err: any) {
    if (err instanceof StorageError) return fail(res, err.status, err.message);
    throw err;
  }
  const brokenImages = imagesReport.filter(r => r.status === 'broken');

  const kindOf = (l: { video_embed_url: string | null; text_content: string }) =>
    l.video_embed_url && l.text_content ? 'video_text' : l.video_embed_url ? 'video' : 'text';

  const maxPos = await query(
    `SELECT COALESCE(MAX(position), 0) AS mp FROM course_lessons WHERE course_id = $1`,
    [courseId],
  );
  const base = Number(maxPos.rows[0].mp);

  // dry_run: превью без единого INSERT/UPDATE (ТЗ-159 v3: в т.ч. описание курса)
  const dryRun = req.body?.dry_run === 'true' || req.query?.dry_run === '1' || req.query?.dry_run === 'true';
  if (dryRun) {
    return res.json({
      dry_run: true,
      course_description: parsed.course_description
        ? { will_update: true, chars: parsed.course_description.length, current_chars: currentDescription.length }
        : null,
      lessons: parsed.lessons.map((l, i) => ({
        position: base + i + 1,
        title: l.title,
        chars: l.text_content.length,
        kind: kindOf(l),
        is_free_preview: l.is_free_preview,
        duration_min: l.duration_min,
        duration_manual: boolDb(l.duration_manual),
        buttons_count: l.buttons.length,
        todo_count: l.todo ? l.todo.length : null, // ТЗ-251: null = блока нет
        test: l.test
          ? { questions: l.test.questions.length, pass_score: l.test.pass_score, is_blocking: l.test.is_blocking }
          : null,
      })),
      images: imagesReport, // ТЗ-219: полный отчёт по base64-картинкам
      warnings: parsed.warnings,
    });
  }

  // ТЗ-219 §6.3: битые картинки без явного skip_broken — 409 с перечнем
  // (фронт показывает тот же экран выбора, что и по превью)
  const skipBroken = req.body?.skip_broken === 'true';
  if (brokenImages.length > 0 && !skipBroken) {
    return res.status(409).json({
      error: 'В файле есть картинки, которые не удалось обработать',
      images: brokenImages,
      warnings: parsed.warnings,
    });
  }
  if (brokenImages.length > 0 && skipBroken) {
    // Вырезаем плейсхолдеры битых из текстов до INSERT; пустые <p> — тоже
    for (const b of brokenImages) {
      const lesson = parsed.lessons[b.lesson_idx];
      const draft = lesson?.images.find(img => img.index === b.index);
      if (lesson && draft) removeBrokenImage(lesson, draft.placeholder);
      parsed.warnings.push(`Урок "${b.lesson}": картинка ${b.index} вырезана (${b.reason})`);
    }
    // Ревью ТЗ-219 (минор 3): урок, состоявший только из битой картинки,
    // после вырезания пуст — пропускаем (дух ТЗ-159 «ученику не к чему
    // переходить»). Детерминировано для того же файла → ключи идемпотентности
    // стабильны между повторами.
    parsed.lessons = parsed.lessons.filter((l) => {
      const empty = !l.text_content.replace(/<[^>]+>/g, '').trim() && !l.video_embed_url;
      if (empty) parsed.warnings.push(`Урок "${l.title}": после вырезания картинок не осталось содержимого — урок пропущен`);
      return !empty;
    });
  }

  // Идемпотентность: ключ урока = md-import:<sha256 файла>:<индекс>
  const fileHash = crypto.createHash('sha256').update(req.file.buffer).digest('hex').slice(0, 32);
  const results: { id: string; position: number; title: string; already_created: boolean }[] = [];
  let created = 0;
  let skippedExisting = 0;
  let testsCreated = 0;
  let todoListsCreated = 0;
  try {
    for (let i = 0; i < parsed.lessons.length; i++) {
      const l = parsed.lessons[i];
      const inserted = await insertLessonIdempotent(courseId, {
        title: l.title,
        kind: kindOf(l),
        text_content: l.text_content,
        video_source: l.video_embed_url ? 'external_embed' : null,
        video_embed_url: l.video_embed_url,
        duration_min: l.duration_min,
        duration_manual: l.duration_manual,
        is_free_preview: l.is_free_preview,
        unlock_after_days: l.unlock_after_days,
        buttons: l.buttons,
      }, `md-import:${fileHash}:${i}`, base + i + 1);
      if (inserted.alreadyCreated) {
        // Повтор файла: урок пропускаем целиком — тест, кнопки и дела уже созданы
        skippedExisting++;
      } else {
        created++;
        if (l.test) {
          await query(
            `INSERT INTO lesson_tests (id, lesson_id, pass_score, is_blocking, questions)
             VALUES ($1, $2, $3, $4, $5)`,
            [crypto.randomUUID(), inserted.id, l.test.pass_score, l.test.is_blocking, JSON.stringify(l.test.questions)],
          );
          testsCreated++;
        }
        // ТЗ-251: блок дел из :::todo — тот же контракт items, что у admin PUT
        // /lessons/:id/todo (id генерит сервер, lesson_link_id в md не задаётся)
        if (l.todo) {
          const items = l.todo.map((t, idx) => ({
            id: crypto.randomUUID(),
            text: t.text,
            deadline_days: t.deadline_days,
            position: idx,
            lesson_link_id: null,
          }));
          await query(
            `INSERT INTO lesson_todo_lists (id, lesson_id, items)
             VALUES ($1, $2, $3)`,
            [crypto.randomUUID(), inserted.id, JSON.stringify(items)],
          );
          todoListsCreated++;
        }
      }
      results.push({ id: inserted.id, position: inserted.position, title: l.title, already_created: inserted.alreadyCreated });
    }
  } catch (e: any) {
    // Транзакцию на цикл не вводим (ТЗ-159 §4): единственное окно — падение
    // БД посередине; админ должен понимать, сколько уроков уже вставлено
    return res.status(500).json({ error: e?.message || 'Internal server error', created_before_error: created });
  }

  // ТЗ-159 v3: преамбула файла заменяет описание курса (санитизирована парсером,
  // как в PATCH-ветке). Повтор того же файла пишет то же значение — безвредно.
  let descriptionUpdated = false;
  if (parsed.course_description !== null) {
    await query(`UPDATE courses SET description = $1 WHERE id = $2`, [parsed.course_description, courseId]);
    descriptionUpdated = true;
  }

  const body = { created, skipped_existing: skippedExisting, tests_created: testsCreated, todo_lists_created: todoListsCreated, description_updated: descriptionUpdated, lessons: results, images: imagesReport, warnings: parsed.warnings };
  if (created > 0 || descriptionUpdated) {
    invalidateEducationCache();
    scheduleEducationSeoRebuild(); // ТЗ-164
    logUserEvent(req.user!.userId, 'education.course_updated', { course_id: courseId, field: 'lessons', import: 'md', created, description_updated: descriptionUpdated });
    // Описание входит в текст эмбеддинга курса (lms_v3_matching.sql) — обновление
    // description само по себе причина для ре-эмбеддинга (ТЗ-159 v3 п.3)
    scheduleCourseReembedding(courseId);
    if (created > 0) return res.status(201).json(body);
  }
  // Все уроки уже созданы ранее и описание не менялось — 200 вместо 201
  res.json(body);
}));

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-191 — Экспорт курса/урока в Markdown (round-trip с import-md ТЗ-159)
// ═══════════════════════════════════════════════════════════════════════════

router.get('/courses/:id/export-md', h(async (req, res) => {
  const courseId = req.params.id;
  const lessonId = req.query.lesson_id ? String(req.query.lesson_id) : null;

  const courseR = await query(
    `SELECT id, title, description, deleted_at FROM courses WHERE id = $1`,
    [courseId],
  );
  if (courseR.rows.length === 0 || courseR.rows[0].deleted_at) return fail(res, 404, 'Курс не найден');
  const course = courseR.rows[0];

  const lessonsR = await query(
    `SELECT id, position, title, text_content, video_embed_url, duration_min,
            is_free_preview, unlock_after_days, buttons
     FROM course_lessons WHERE course_id = $1 ${lessonId ? 'AND id = $2 ' : ''}ORDER BY position ASC`,
    lessonId ? [courseId, lessonId] : [courseId],
  );
  if (lessonsR.rows.length === 0) {
    return fail(res, 400, lessonId ? 'Урок не из этого курса' : 'В курсе нет уроков для экспорта');
  }

  const lessonIds = lessonsR.rows.map((l: any) => String(l.id));
  // IN с плейсхолдерами — оба диалекта (PG и SQLite) одинаково; инъекций нет.
  const ph = lessonIds.map((_, i) => `$${i + 1}`).join(',');
  const testsR = await query(
    `SELECT lesson_id, pass_score, is_blocking, questions FROM lesson_tests WHERE lesson_id IN (${ph})`,
    lessonIds,
  );
  const testByLesson = new Map(testsR.rows.map((t: any) => [String(t.lesson_id), t]));
  // ТЗ-251: блоки дел для round-trip :::todo
  const todoR = await query(
    `SELECT lesson_id, items FROM lesson_todo_lists WHERE lesson_id IN (${ph})`,
    lessonIds,
  );
  const todoByLesson = new Map(todoR.rows.map((t: any) => [String(t.lesson_id), t]));

  const lessons = lessonsR.rows.map((l: any) => {
    const t = testByLesson.get(String(l.id));
    return {
      lesson: {
        position: Number(l.position),
        title: String(l.title),
        text_content: l.text_content ? String(l.text_content) : null,
        video_embed_url: l.video_embed_url ? String(l.video_embed_url) : null,
        duration_min: l.duration_min != null ? Number(l.duration_min) : null,
        is_free_preview: boolDb(l.is_free_preview),
        unlock_after_days: Number(l.unlock_after_days) || 0,
        buttons: (parseDbJson(l.buttons) as LessonButton[]) || [],
      },
      test: t
        ? {
            pass_score: Number(t.pass_score),
            is_blocking: boolDb(t.is_blocking),
            questions: parseDbJson(t.questions) as { q: string; options: string[]; correct: number }[],
          }
        : null,
      todo: (() => {
        const row = todoByLesson.get(String(l.id));
        if (!row) return null;
        const items = (parseDbJson(row.items) as { text?: string; deadline_days?: number; position?: number }[]) || [];
        return items
          .slice()
          .sort((a, b) => Number(a?.position) - Number(b?.position))
          .map((it) => ({ text: String(it.text ?? ''), deadline_days: Number(it.deadline_days) || 1 }));
      })(),
    };
  });

  const md = lessonId
    ? lessonToMd(lessons[0].lesson, lessons[0].test, lessons[0].todo)
    : courseToMd(
        { title: String(course.title), description: course.description ? String(course.description) : null },
        lessons,
      );

  const exportTitle = lessonId
    ? `Урок ${lessons[0].lesson.position} — ${lessons[0].lesson.title}`
    : `Курс — ${course.title}`;
  res.set({
    'Content-Type': 'text/markdown; charset=utf-8',
    'Content-Disposition': contentDisposition(`${exportTitle}.md`),
    'Cache-Control': 'no-store',
  });
  res.send(md);

  // Аудит выгрузки контента (по аналогии с admin_export_users). Не блокируем ответ.
  logUserEvent(req.user!.userId, 'education.course_exported', {
    course_id: courseId,
    course_title: String(course.title),
    ...(lessonId ? { lesson_title: lessons[0].lesson.title } : {}),
  }).catch(() => {});
}));

router.post('/courses/:id/lessons/reorder', h(async (req, res) => {
  const courseId = req.params.id;
  const courseR = await query(`SELECT 1 FROM courses WHERE id = $1`, [courseId]);
  if (courseR.rows.length === 0) return fail(res, 404, 'Курс не найден');

  const ids: unknown = req.body?.lesson_ids;
  if (!Array.isArray(ids) || ids.length === 0) {
    return fail(res, 400, 'lesson_ids — непустой массив (полный порядок)');
  }
  const lessonIds = ids.map((x) => String(x));
  if (new Set(lessonIds).size !== lessonIds.length) return fail(res, 400, 'Дубли в lesson_ids');
  const all = await query(
    `SELECT id FROM course_lessons WHERE course_id = $1`, [courseId],
  );
  const existing = new Set(all.rows.map((r: any) => r.id));
  if (lessonIds.length !== existing.size || !lessonIds.every((x) => existing.has(x))) {
    return fail(res, 400, 'lesson_ids должен содержать все уроки курса без лишних');
  }

  // UNIQUE(course_id, position) не даёт перенумеровать «внахлёст» — сначала
  // уводим все позиции курса во временный диапазон, потом ставим финальные.
  const TEMP_OFFSET = 100000;
  if (pool) {
    // PG: транзакция (одно соединение = одна транзакция)
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE course_lessons SET position = position + $1 WHERE course_id = $2`,
        [TEMP_OFFSET, courseId],
      );
      for (let i = 0; i < lessonIds.length; i++) {
        await client.query(
          `UPDATE course_lessons SET position = $1 WHERE id = $2`,
          [i + 1, lessonIds[i]],
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  } else {
    // SQLite (pool=null): последовательные UPDATE; окно гонки при двух
    // редакторах принято (ТЗ-101 риски — редактор один)
    await query(
      `UPDATE course_lessons SET position = position + $1 WHERE course_id = $2`,
      [TEMP_OFFSET, courseId],
    );
    for (let i = 0; i < lessonIds.length; i++) {
      await query(
        `UPDATE course_lessons SET position = $1 WHERE id = $2`,
        [i + 1, lessonIds[i]],
      );
    }
  }
  invalidateEducationCache();
  scheduleEducationSeoRebuild(); // ТЗ-164
  res.json({ ok: true });
}));

// PUT /lessons/:lessonId — санитизация text_content (S1; критерии 5, 16, 23, 26)
router.put('/lessons/:lessonId', h(async (req, res) => {
  const lessonId = req.params.lessonId;
  const lessonR = await query(`SELECT * FROM course_lessons WHERE id = $1`, [lessonId]);
  if (lessonR.rows.length === 0) return fail(res, 404, 'Урок не найден');

  const payload = validateLessonPayload(req.body || {});
  if ('error' in payload) return fail(res, 400, payload.error);

  // ТЗ-243: если авто-режим — пересчитываем duration_min на сервере.
  const autoDurationMin = payload.duration_manual === 0
    ? computeReadingMinutes(payload.text_content !== undefined ? (payload.text_content ?? '') : String(lessonR.rows[0].text_content ?? ''))
    : undefined;

  const sets: string[] = [];
  const params: any[] = [];
  const setField = (clause: string, value: any) => {
    params.push(value);
    sets.push(clause.replace('?', `$${params.length}`));
  };
  if (payload.title !== undefined) setField('title = ?', payload.title);
  if (payload.kind !== undefined) setField('kind = ?', payload.kind);
  if (payload.text_content !== undefined) setField('text_content = ?', payload.text_content);
  if (payload.video_embed_url !== undefined) setField('video_embed_url = ?', payload.video_embed_url);
  if (payload.video_source !== undefined) setField('video_source = ?', payload.video_source);
  if (payload.duration_min !== undefined || autoDurationMin !== undefined) {
    setField('duration_min = ?', autoDurationMin !== undefined ? autoDurationMin : payload.duration_min);
  }
  if (payload.duration_manual !== undefined) setField('duration_manual = ?', payload.duration_manual);
  if (payload.is_free_preview !== undefined) setField('is_free_preview = ?', payload.is_free_preview);
  if (payload.unlock_after_days !== undefined) setField('unlock_after_days = ?', payload.unlock_after_days);
  if (payload.buttons !== undefined) setField('buttons = ?', JSON.stringify(payload.buttons));

  if (sets.length > 0) {
    await query(
      `UPDATE course_lessons SET ${sets.join(', ')} WHERE id = $${params.length + 1}`,
      [...params, lessonId],
    );
  }

  // ТЗ-259 (решение 7): каскад «Детальнее» — если отредактированный текст
  // урока не содержит фрагмент материала, материал hard delete. Поиск — по
  // плейн-тексту: text_content хранится HTML, exact_text — из рендера
  // (по образцу collectText фронта: снимаем теги, декодируем сущности,
  // схлопываем пробелы) — иначе фрагменты через инлайн-теги ложно не
  // находились бы (ревью тимлида ТЗ-259, high).
  if (payload.text_content !== undefined) {
    await cascadeDeleteMissingExpansions(lessonId, payload.text_content ?? '');
  }

  invalidateEducationCache();
  scheduleEducationSeoRebuild(); // ТЗ-164
  logUserEvent(req.user!.userId, 'education.course_updated', {
    course_id: lessonR.rows[0].course_id, field: 'lesson', lesson_id: lessonId,
  });
  // ТЗ-103 Задача 1: переименование урока меняет текст курса → пересчёт
  if (payload.title !== undefined) {
    scheduleCourseReembedding(lessonR.rows[0].course_id);
  }
  const fresh = await query(`SELECT * FROM course_lessons WHERE id = $1`, [lessonId]);
  const l = fresh.rows[0];
  res.json({
    id: l.id, position: l.position, title: l.title, kind: l.kind,
    text_content: l.text_content, video_source: l.video_source,
    video_embed_url: l.video_embed_url, video_file_url: l.video_file_url,
    duration_min: l.duration_min, duration_manual: boolDb(l.duration_manual),
    is_free_preview: boolDb(l.is_free_preview),
    unlock_after_days: l.unlock_after_days,
    buttons: parseJsonField<LessonButton[]>(l.buttons, []),
  });
}));

// DELETE /lessons/:lessonId — пересчёт position 1..N + removed_progress (критерий 6)
router.delete('/lessons/:lessonId', h(async (req, res) => {
  const lessonId = req.params.lessonId;
  const lessonR = await query(`SELECT * FROM course_lessons WHERE id = $1`, [lessonId]);
  if (lessonR.rows.length === 0) return fail(res, 404, 'Урок не найден');
  const courseId = lessonR.rows[0].course_id;

  const progress = await query(
    `SELECT COUNT(*) AS cnt FROM lesson_progress WHERE lesson_id = $1`, [lessonId],
  );
  const removedProgress = Number(progress.rows[0].cnt);

  // ТЗ-123: файлы материалов урока → soft-delete в trash (как при удалении
  // материала), иначе CASCADE снесёт строки course_materials, а файлы осиротеют.
  // Удаляем строки материалов ЯВНО: на SQLite (sql.js) PRAGMA foreign_keys
  // не форсирует FK и CASCADE не срабатывает — опора только на него оставила бы
  // сирот в обоих диалектах-тестах. На PG явный DELETE идемпотентен каскаду.
  // Известное поведение (не тронуто): удаление КУРСА полагается на CASCADE
  // без чистки файлов материалов — зафиксировано в docs/education.md.
  const lessonFileMaterials = await query(
    `SELECT url FROM course_materials WHERE lesson_id = $1 AND kind = 'file'`,
    [lessonId],
  );
  await query(`DELETE FROM course_materials WHERE lesson_id = $1`, [lessonId]);

  // ТЗ-251: прогресс дел урока. Блок (lesson_todo_lists) снесёт CASCADE вместе
  // с уроком, а user_todo_progress его item'ам не привязан FK — без явной
  // чистки остались бы сироты (найдено смоуком §8 2026-12-07).
  const todoBlock = await query(`SELECT items FROM lesson_todo_lists WHERE lesson_id = $1`, [lessonId]);
  const todoItemIds: string[] = [];
  for (const row of todoBlock.rows) {
    for (const it of (parseDbJson<any[]>(row.items) || [])) todoItemIds.push(String(it.id));
  }
  if (todoItemIds.length > 0) {
    const ph = todoItemIds.map((_, i) => `$${i + 1}`).join(',');
    await query(
      `DELETE FROM user_todo_progress WHERE item_id IN (${ph})`,
      todoItemIds,
    );
  }

  await query(`DELETE FROM course_lessons WHERE id = $1`, [lessonId]);
  for (const m of lessonFileMaterials.rows) {
    if (m.url && String(m.url).startsWith('/media/')) {
      removeFile(String(m.url)).catch((e: any) =>
        console.warn('[AdminEducation] lesson material removeFile failed:', e?.message));
    }
  }
  // Пересчёт position оставшихся 1..N без дыр (FK каскадно снёс lesson_progress)
  const rest = await query(
    `SELECT id FROM course_lessons WHERE course_id = $1 ORDER BY position ASC`,
    [courseId],
  );
  for (let i = 0; i < rest.rows.length; i++) {
    await query(`UPDATE course_lessons SET position = $1 WHERE id = $2`, [i + 1, rest.rows[i].id]);
  }
  invalidateEducationCache();
  scheduleEducationSeoRebuild(); // ТЗ-164
  logUserEvent(req.user!.userId, 'education.course_updated', {
    course_id: courseId, field: 'lessons', removed_lesson_id: lessonId,
  });
  // ТЗ-103 Задача 1: удаление урока меняет текст курса → пересчёт эмбеддинга
  scheduleCourseReembedding(courseId);
  res.json({ ok: true, removed_progress: removedProgress });
}));

// ТЗ-164 Задача 4: ручная SEO-пересборка (отладка / «пересобрать прямо сейчас»,
// UI-кнопки нет — владелец дёргает curl). Ошибки → 500 { ok: false, error }.
router.post('/seo-rebuild', h(async (req, res) => {
  try {
    const { courses } = await rebuildEducationSeoNow();
    res.json({ ok: true, courses });
  } catch (err: any) {
    console.error('[AdminEducation] seo-rebuild failed:', err?.message || err);
    res.status(500).json({ ok: false, error: err?.message || 'rebuild failed' });
  }
}));

// ТЗ-164 Задача 5: статус SEO-пересборки для блока в админке.
// pending — из in-memory планировщика (дебаунс-таймер или идущий rebuild);
// last — последняя запись (любая, включая running); history — до 5 без 'running'.
router.get('/seo-status', h(async (req, res) => {
  const { last, history } = await fetchSeoRebuildLog(query);
  res.json({ pending: isEducationSeoRebuildPending(), last, history });
}));

// ТЗ-172: рантайм-настройки мэтчинга. match_master_enabled — env-флаг
// EDUCATION_MATCH_ENABLED: выключен — мэтчинг мёртв целиком, тумблер LLM
// значения не имеет (зафиксировано в подсказке UI).
router.get('/settings', h(async (_req, res) => {
  const daily = getMatchDailyCount();
  res.json({
    match_llm_enabled: await isMatchLlmEnabled(),
    match_master_enabled: isEducationMatchEnabled(),
    llm_today: { used: daily.count, limit: getMatchLlmDailyLimit() },
  });
}));

router.put('/settings', h(async (req, res) => {
  const v = (req.body || {}).match_llm_enabled;
  if (typeof v !== 'boolean') return fail(res, 400, 'match_llm_enabled must be a boolean');
  await setMatchLlmEnabled(v);
  logUserEvent(req.user!.userId, 'education.settings_updated', { match_llm_enabled: v });
  // ТЗ-174: отвечаем той же формой, что GET /settings — фронт подставляет
  // ответ в состояние блока (settings.llm_today.used), неполный объект
  // крашил рендер.
  const daily = getMatchDailyCount();
  res.json({
    ok: true,
    match_llm_enabled: v,
    match_master_enabled: isEducationMatchEnabled(),
    llm_today: { used: daily.count, limit: getMatchLlmDailyLimit() },
  });
}));

// ТЗ-180: сводная статистика обучения по всем курсам (воронка «записался →
// начал → прошёл», тесты, материалы). Источники: course_enrollments,
// lesson_progress, user_events (ТЗ-179: course_started / lesson_started /
// test_attempt / material_downloaded). События появились с выката ТЗ-179 —
// до него счётчики событий честно 0 (фронт показывает плашку-оговорку).
// Деление на ноль → null, не 0. Период — ISO-граница в JS (кросс-диалектно
// PG/SQLite, без INTERVAL-литералов).
router.get('/stats/overview', h(async (req, res) => {
  const daysParam = Number(req.query.days ?? 30);
  const days = [7, 30, 90].includes(daysParam) ? daysParam : 30;
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const since7d = new Date(Date.now() - 7 * 86400000).toISOString();

  const [coursesR, lessonsR, enrollR, startedR, progressR, testsR, matsR, activeR, sharesR, sharesTopR] =
    await Promise.all([
      query(
        `SELECT id, title, status, type FROM courses
         WHERE deleted_at IS NULL AND status IN ('published','archived')`,
      ),
      query(`SELECT course_id, count(*) AS n FROM course_lessons GROUP BY course_id`),
      query(
        `SELECT course_id, count(*) AS total,
                sum(CASE WHEN created_at >= $1 THEN 1 ELSE 0 END) AS period
         FROM course_enrollments GROUP BY course_id`,
        [since],
      ),
      query(
        `SELECT event_data->>'course_id' AS course_id, count(DISTINCT user_id) AS n
         FROM user_events
         WHERE event_type = 'education.course_started' AND created_at >= $1
         GROUP BY 1`,
        [since],
      ),
      query(
        `SELECT cl.course_id, lp.user_id, count(DISTINCT lp.lesson_id) AS done
         FROM lesson_progress lp JOIN course_lessons cl ON cl.id = lp.lesson_id
         GROUP BY cl.course_id, lp.user_id`,
      ),
      query(
        `SELECT event_data->>'course_id' AS course_id, count(*) AS attempts,
                sum(CASE WHEN event_data->>'passed' = 'true' THEN 1 ELSE 0 END) AS passed,
                avg(CAST(event_data->>'score' AS REAL)) AS avg_score
         FROM user_events
         WHERE event_type = 'education.test_attempt' AND created_at >= $1
         GROUP BY 1`,
        [since],
      ),
      query(
        `SELECT event_data->>'course_id' AS course_id, count(*) AS n
         FROM user_events
         WHERE event_type = 'education.material_downloaded' AND created_at >= $1
         GROUP BY 1`,
        [since],
      ),
      query(
        `SELECT event_data->>'course_id' AS course_id, count(DISTINCT user_id) AS n
         FROM user_events
         WHERE event_type IN ('education.lesson_started', 'education.test_attempt', 'education.material_downloaded')
           AND created_at >= $1
         GROUP BY 1`,
        [since7d],
      ),
      // ТЗ-195: сводка шеринга уроков (lesson_shares — единственный источник;
      // период применяется к дате события: создание/открытие/просрочка/конверсия;
      // просрочка — момент истечения внутри периода: от since до now)
      query(
        `SELECT sum(CASE WHEN created_at >= $1 THEN 1 ELSE 0 END) AS created,
                sum(CASE WHEN created_at >= $1 AND is_free THEN 1 ELSE 0 END) AS created_free,
                sum(CASE WHEN used_at >= $1 THEN 1 ELSE 0 END) AS opened,
                sum(CASE WHEN expires_at >= $1 AND expires_at <= $2 AND used_at IS NULL THEN 1 ELSE 0 END) AS expired,
                sum(CASE WHEN converted_at >= $1 THEN 1 ELSE 0 END) AS conversions
         FROM lesson_shares`,
        [since, new Date().toISOString()],
      ),
      // Топ-5 курсов за период по созданным ссылкам (живые курсы — клик ведёт
      // в детальную статистику, 404 недопустим)
      query(
        `SELECT ls.course_id, c.title, count(*) AS links_created
         FROM lesson_shares ls
         JOIN courses c ON c.id = ls.course_id AND c.deleted_at IS NULL
         WHERE ls.created_at >= $1
         GROUP BY ls.course_id, c.title
         ORDER BY links_created DESC
         LIMIT 5`,
        [since],
      ),
    ]);

  const lessonsByCourse = new Map<string, number>(lessonsR.rows.map((r: any) => [String(r.course_id), Number(r.n)]));
  const enrollByCourse = new Map<string, { total: number; period: number }>(
    enrollR.rows.map((r: any) => [String(r.course_id), { total: Number(r.total), period: Number(r.period || 0) }]),
  );
  const startedByCourse = new Map<string, number>(startedR.rows.map((r: any) => [String(r.course_id), Number(r.n)]));
  const completedByCourse = new Map<string, number>();
  for (const r of progressR.rows as any[]) {
    const courseId = String(r.course_id);
    const need = lessonsByCourse.get(courseId) ?? 0;
    if (need > 0 && Number(r.done) >= need) {
      completedByCourse.set(courseId, (completedByCourse.get(courseId) ?? 0) + 1);
    }
  }
  const testsByCourse = new Map<string, { attempts: number; passed: number; avg: number | null }>(
    testsR.rows.map((r: any) => [String(r.course_id), {
      attempts: Number(r.attempts),
      passed: Number(r.passed || 0),
      avg: r.avg_score === null ? null : Math.round(Number(r.avg_score)),
    }]),
  );
  const matsByCourse = new Map<string, number>(matsR.rows.map((r: any) => [String(r.course_id), Number(r.n)]));
  const activeByCourse = new Map<string, number>(activeR.rows.map((r: any) => [String(r.course_id), Number(r.n)]));

  const courses = (coursesR.rows as any[]).map((c) => {
    const id = String(c.id);
    const lessonsCount = lessonsByCourse.get(id) ?? 0;
    const enrolledTotal = enrollByCourse.get(id)?.total ?? 0;
    const enrolledPeriod = enrollByCourse.get(id)?.period ?? 0;
    const startedPeriod = startedByCourse.get(id) ?? 0;
    const completedTotal = completedByCourse.get(id) ?? 0;
    const tests = testsByCourse.get(id);
    return {
      id,
      title: c.title,
      status: c.status,
      type: c.type,
      lessons_count: lessonsCount,
      enrolled_total: enrolledTotal,
      enrolled_period: enrolledPeriod,
      started_period: startedPeriod,
      start_rate: enrolledPeriod > 0 ? Math.round((startedPeriod / enrolledPeriod) * 100) / 100 : null,
      completed_total: completedTotal,
      completion_rate: enrolledTotal > 0 ? Math.round((completedTotal / enrolledTotal) * 100) / 100 : null,
      test_attempts_period: tests?.attempts ?? 0,
      test_pass_rate: tests && tests.attempts > 0 ? Math.round((tests.passed / tests.attempts) * 100) / 100 : null,
      avg_test_score: tests?.avg ?? null,
      materials_downloads_period: matsByCourse.get(id) ?? 0,
      active_learners_7d: activeByCourse.get(id) ?? 0,
    };
  });

  // Сортировка по умолчанию: записи за период, потом всего (ТЗ-180 Задача 1).
  courses.sort((a, b) => b.enrolled_period - a.enrolled_period || b.enrolled_total - a.enrolled_total);

  // ТЗ-195: конверсия «открытие → регистрация» — доля 0..1 (2 знака), null при
  // нуле открытий (конвенция ТЗ-180); округление до целых процентов — на фронте
  const sh = sharesR.rows[0] || {};
  const linksCreated = Number(sh.created || 0);
  const linksCreatedFree = Number(sh.created_free || 0);
  const linksOpened = Number(sh.opened || 0);
  const linksConversions = Number(sh.conversions || 0);
  const sharing = {
    links_created: linksCreated,
    links_created_paid: linksCreated - linksCreatedFree,
    links_created_free: linksCreatedFree,
    links_opened: linksOpened,
    links_expired: Number(sh.expired || 0),
    conversions: linksConversions,
    conversion_rate: linksOpened > 0 ? Math.round((linksConversions / linksOpened) * 100) / 100 : null,
    top_courses: (sharesTopR.rows as any[]).map((r) => ({
      course_id: String(r.course_id),
      title: r.title,
      links_created: Number(r.links_created),
    })),
  };

  res.json({ period_days: days, generated_at: new Date().toISOString(), courses, sharing });
}));

// ТЗ-181: детальная статистика курса — дрилл-даун из сводной табы (ТЗ-180).
// Воронка «записался → начал → середина → прошёл», источники записи, таймлайн
// активности (события ТЗ-179 + завершения из lesson_progress.completed_at),
// активные за 7 дней, уроки-стопперы (в т.ч. per-вопросный разрез — ответы
// кладём в событие test_attempt, Задача 2 ТЗ-181), материалы. Медианы и
// per-question считаем в JS — кросс-диалектно PG/sql.js (percentile_cont в
// шиме нет). Деление на ноль → null (конвенция ТЗ-180). «Кто записан» здесь
// не дублируем — фронт берёт готовый GET /courses/:id/enrollments.
router.get('/courses/:id/stats', h(async (req, res) => {
  const courseId = req.params.id;
  const daysParam = Number(req.query.days ?? 30);
  const days = [7, 30, 90].includes(daysParam) ? daysParam : 30;
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const since7d = new Date(Date.now() - 7 * 86400000).toISOString();

  const courseR = await query(
    `SELECT c.id, c.title, c.status, c.type, c.created_at,
            (SELECT COUNT(*) FROM course_lessons cl WHERE cl.course_id = c.id) AS lessons_count
     FROM courses c WHERE c.id = $1`,
    [courseId],
  );
  if (courseR.rows.length === 0) return fail(res, 404, 'Курс не найден');
  const course = courseR.rows[0];
  const lessonsCount = Number(course.lessons_count);
  const halfwayNeed = lessonsCount > 0 ? Math.ceil(lessonsCount / 2) : 0;

  const [
    enrollR, startedR, progressR, eventsR, completedR,
    activeR, lessonsR, lessonDoneR, medianR, testEventsR,
    testsMetaR, materialsR, downloadsR, sharesR, sharesTopLessonsR,
  ] = await Promise.all([
    query(`SELECT user_id, source FROM course_enrollments WHERE course_id = $1`, [courseId]),
    query(
      `SELECT count(DISTINCT user_id) AS n FROM user_events
       WHERE event_type = 'education.course_started' AND event_data->>'course_id' = $1`,
      [courseId],
    ),
    query(
      `SELECT lp.user_id, count(DISTINCT lp.lesson_id) AS done
       FROM lesson_progress lp JOIN course_lessons cl ON cl.id = lp.lesson_id
       WHERE cl.course_id = $1 GROUP BY lp.user_id`,
      [courseId],
    ),
    // таймлайн: события за период по дням ($2 — since)
    query(
      `SELECT substr(CAST(created_at AS TEXT), 1, 10) AS day, event_type, count(*) AS n
       FROM user_events
       WHERE event_type IN ('education.lesson_started', 'education.test_attempt', 'education.material_downloaded')
         AND created_at >= $2 AND event_data->>'course_id' = $1
       GROUP BY 1, 2`,
      [courseId, since],
    ),
    // завершения уроков за период — из lesson_progress.completed_at (события не логируются, ТЗ-181)
    query(
      `SELECT substr(CAST(lp.completed_at AS TEXT), 1, 10) AS day, count(*) AS n
       FROM lesson_progress lp JOIN course_lessons cl ON cl.id = lp.lesson_id
       WHERE cl.course_id = $1 AND lp.completed_at >= $2
       GROUP BY 1`,
      [courseId, since],
    ),
    // активные за 7 дней: последнее событие + счётчик, JOIN users
    query(
      `SELECT ue.user_id, max(ue.created_at) AS last_event_at, count(*) AS events_7d,
              u.username, u.email
       FROM user_events ue JOIN users u ON u.id = ue.user_id
       WHERE ue.event_type IN ('education.lesson_started', 'education.test_attempt', 'education.material_downloaded')
         AND ue.created_at >= $2 AND ue.event_data->>'course_id' = $1
       GROUP BY ue.user_id, u.username, u.email
       ORDER BY last_event_at DESC LIMIT 100`,
      [courseId, since7d],
    ),
    query(`SELECT id, position, title FROM course_lessons WHERE course_id = $1 ORDER BY position ASC`, [courseId]),
    query(
      `SELECT lp.lesson_id, count(*) AS n
       FROM lesson_progress lp JOIN course_lessons cl ON cl.id = lp.lesson_id
       WHERE cl.course_id = $1 GROUP BY lp.lesson_id`,
      [courseId],
    ),
    // медианный день: дата завершения − дата записи юзера (считаем в JS)
    query(
      `SELECT lp.lesson_id, lp.completed_at, ce.created_at AS enrolled_at
       FROM lesson_progress lp
       JOIN course_lessons cl ON cl.id = lp.lesson_id
       JOIN course_enrollments ce ON ce.user_id = lp.user_id AND ce.course_id = cl.course_id
       WHERE cl.course_id = $1`,
      [courseId],
    ),
    // попытки тестов за период: score/passed/answers/lesson_id из event_data
    query(
      `SELECT event_data FROM user_events
       WHERE event_type = 'education.test_attempt' AND created_at >= $2 AND event_data->>'course_id' = $1`,
      [courseId, since],
    ),
    // правильные ответы тестов — для per_question
    query(
      `SELECT lt.lesson_id, lt.questions FROM lesson_tests lt
       JOIN course_lessons cl ON cl.id = lt.lesson_id WHERE cl.course_id = $1`,
      [courseId],
    ),
    query(
      `SELECT id, title, kind, lesson_id, position FROM course_materials WHERE course_id = $1
       ORDER BY position ASC, title ASC`,
      [courseId],
    ),
    query(
      `SELECT event_data->>'material_id' AS material_id, count(*) AS n
       FROM user_events
       WHERE event_type = 'education.material_downloaded' AND created_at >= $2 AND event_data->>'course_id' = $1
       GROUP BY 1`,
      [courseId, since],
    ),
    // ТЗ-195: шеринг уроков курса (lesson_shares; период — по дате события)
    query(
      `SELECT sum(CASE WHEN created_at >= $2 THEN 1 ELSE 0 END) AS created,
              sum(CASE WHEN created_at >= $2 AND is_free THEN 1 ELSE 0 END) AS created_free,
              sum(CASE WHEN used_at >= $2 THEN 1 ELSE 0 END) AS opened,
              sum(CASE WHEN converted_at >= $2 THEN 1 ELSE 0 END) AS conversions
       FROM lesson_shares WHERE course_id = $1`,
      [courseId, since],
    ),
    // Топ-5 уроков курса по созданным ссылкам (soft-delete уроков нет —
    // удалённые исчезают каскадом)
    query(
      `SELECT ls.lesson_id, cl.title, cl.position, count(*) AS links_created,
              sum(CASE WHEN ls.used_at IS NOT NULL THEN 1 ELSE 0 END) AS links_opened,
              sum(CASE WHEN ls.converted_at IS NOT NULL THEN 1 ELSE 0 END) AS conversions
       FROM lesson_shares ls
       JOIN course_lessons cl ON cl.id = ls.lesson_id
       WHERE ls.course_id = $1 AND ls.created_at >= $2
       GROUP BY ls.lesson_id, cl.title, cl.position
       ORDER BY links_created DESC
       LIMIT 5`,
      [courseId, since],
    ),
  ]);

  const enrolled = enrollR.rows.length;
  const started = Number(startedR.rows[0]?.n || 0);
  let halfway = 0;
  let completed = 0;
  for (const r of progressR.rows as any[]) {
    const done = Number(r.done);
    if (lessonsCount > 0 && done >= lessonsCount) completed += 1;
    if (halfwayNeed > 0 && done >= halfwayNeed) halfway += 1;
  }
  const sources: Record<string, number> = { free: 0, purchase: 0, subscription: 0, admin_grant: 0 };
  for (const r of enrollR.rows as any[]) {
    const s = String((r as any).source || 'free');
    sources[s] = (sources[s] ?? 0) + 1;
  }

  // Таймлайн: бэк отдаёт только ненулевые дни — фронт достраивает ось (Задача 4).
  const timelineMap = new Map<string, any>();
  const timelineDay = (day: string) => {
    let slot = timelineMap.get(day);
    if (!slot) {
      slot = { day, lesson_started: 0, test_attempt: 0, material_downloaded: 0, lesson_completed: 0 };
      timelineMap.set(day, slot);
    }
    return slot;
  };
  for (const r of eventsR.rows as any[]) {
    const key = String(r.event_type).replace('education.', '');
    timelineDay(String(r.day))[key] = Number(r.n);
  }
  for (const r of completedR.rows as any[]) {
    timelineDay(String(r.day)).lesson_completed = Number(r.n);
  }
  const activity_timeline = [...timelineMap.values()].sort((a, b) => a.day.localeCompare(b.day));

  const doneByLesson = new Map<string, number>(lessonDoneR.rows.map((r: any) => [String(r.lesson_id), Number(r.n)]));
  // медианный день завершения урока (0 — день записи)
  const medianDays = new Map<string, number[]>();
  for (const r of medianR.rows as any[]) {
    const t0 = new Date(r.enrolled_at).getTime();
    const t1 = new Date(r.completed_at).getTime();
    if (Number.isNaN(t0) || Number.isNaN(t1)) continue;
    const day = Math.max(0, Math.floor((t1 - t0) / 86400000));
    const key = String(r.lesson_id);
    if (!medianDays.has(key)) medianDays.set(key, []);
    medianDays.get(key)!.push(day);
  }
  const medianOf = (xs: number[]): number => {
    const s = [...xs].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 === 1 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
  };

  // Статистика тестов за период + per-вопросный разрез (Задача 2)
  const testsMeta = new Map<string, any[]>(testsMetaR.rows.map((r: any) => [String(r.lesson_id), parseDbJson<any[]>(r.questions) || []]));
  const testAgg = new Map<string, { attempts: number; passed: number; scoreSum: number }>();
  const perQ = new Map<string, { attempts: number[]; wrong: number[] }>();
  for (const row of testEventsR.rows as any[]) {
    const ed = parseDbJson<any>(row.event_data) || {};
    const lessonId = String(ed.lesson_id || '');
    if (!lessonId) continue;
    let agg = testAgg.get(lessonId);
    if (!agg) { agg = { attempts: 0, passed: 0, scoreSum: 0 }; testAgg.set(lessonId, agg); }
    agg.attempts += 1;
    if (ed.passed === true) agg.passed += 1;
    agg.scoreSum += Number(ed.score) || 0;

    const questions = testsMeta.get(lessonId);
    const answers = Array.isArray(ed.answers) ? ed.answers : null;
    if (!questions || !answers) continue;
    let slot = perQ.get(lessonId);
    if (!slot) { slot = { attempts: [], wrong: [] }; perQ.set(lessonId, slot); }
    const len = Math.min(answers.length, questions.length);
    for (let i = 0; i < len; i++) {
      slot.attempts[i] = (slot.attempts[i] || 0) + 1;
      if (Number(answers[i]) !== Number(questions[i]?.correct)) slot.wrong[i] = (slot.wrong[i] || 0) + 1;
    }
  }

  const lessons = (lessonsR.rows as any[]).map((l, idx, arr) => {
    const id = String(l.id);
    const doneCount = doneByLesson.get(id) ?? 0;
    const agg = testAgg.get(id);
    const prev = idx > 0 ? arr[idx - 1] : null;
    const prevShare = prev && enrolled > 0 ? (doneByLesson.get(String(prev.id)) ?? 0) / enrolled : null;
    const share = enrolled > 0 ? doneCount / enrolled : null;
    const questions = testsMeta.get(id) || [];
    const qSlot = perQ.get(id);
    const per_question = qSlot
      ? qSlot.attempts
          .map((attempts, i) => ({
            q: String(questions[i]?.text || `Вопрос ${i + 1}`),
            attempts,
            wrong_rate: attempts > 0 ? Math.round(((qSlot.wrong[i] || 0) / attempts) * 100) / 100 : null,
          }))
          .filter((x) => x.attempts > 0)
          .sort((a, b) => (b.wrong_rate ?? 0) - (a.wrong_rate ?? 0))
          .slice(0, 3)
      : [];
    return {
      id,
      position: Number(l.position),
      title: l.title,
      completed: doneCount,
      pct_of_enrolled: share === null ? null : Math.round(share * 100) / 100,
      median_day: medianDays.has(id) ? medianOf(medianDays.get(id)!) : null,
      drop_vs_prev: share === null || prevShare === null ? null : Math.round((share - prevShare) * 100) / 100,
      test_attempts: agg?.attempts ?? 0,
      test_pass_rate: agg && agg.attempts > 0 ? Math.round((agg.passed / agg.attempts) * 100) / 100 : null,
      avg_score: agg && agg.attempts > 0 ? Math.round(agg.scoreSum / agg.attempts) : null,
      per_question,
    };
  });

  const downloadsByMaterial = new Map<string, number>(downloadsR.rows.map((r: any) => [String(r.material_id), Number(r.n)]));
  const materials = (materialsR.rows as any[]).map((m) => ({
    id: String(m.id),
    title: m.title,
    kind: m.kind,
    lesson_id: m.lesson_id ? String(m.lesson_id) : null,
    downloads: downloadsByMaterial.get(String(m.id)) ?? 0,
  })).sort((a, b) => b.downloads - a.downloads || a.title.localeCompare(b.title));

  // ТЗ-195: сводка шеринга курса; conversion_rate — доля 0..1, null при нуле
  // открытий (конвенция ТЗ-180)
  const sh = sharesR.rows[0] || {};
  const linksCreated = Number(sh.created || 0);
  const linksCreatedFree = Number(sh.created_free || 0);
  const linksOpened = Number(sh.opened || 0);
  const linksConversions = Number(sh.conversions || 0);
  const sharing = {
    links_created: linksCreated,
    links_created_paid: linksCreated - linksCreatedFree,
    links_created_free: linksCreatedFree,
    links_opened: linksOpened,
    conversions: linksConversions,
    conversion_rate: linksOpened > 0 ? Math.round((linksConversions / linksOpened) * 100) / 100 : null,
    top_lessons: (sharesTopLessonsR.rows as any[]).map((r) => ({
      lesson_id: String(r.lesson_id),
      title: r.title,
      position: Number(r.position),
      links_created: Number(r.links_created),
      links_opened: Number(r.links_opened || 0),
      conversions: Number(r.conversions || 0),
    })),
  };

  res.json({
    course: {
      id: String(course.id), title: course.title, status: course.status, type: course.type,
      lessons_count: lessonsCount, created_at: course.created_at,
    },
    period_days: days,
    generated_at: new Date().toISOString(),
    funnel: { enrolled, started, halfway, completed },
    sources,
    activity_timeline,
    active_7d: activeR.rows.map((r: any) => ({
      user_id: String(r.user_id), username: r.username, email: r.email,
      last_event_at: r.last_event_at, events_7d: Number(r.events_7d),
    })),
    lessons,
    materials,
    sharing,
  });
}));

// PUT /lessons/:lessonId/test — создать/обновить тест (критерии ТЗ-100 4-5)
router.put('/lessons/:lessonId/test', h(async (req, res) => {
  const lessonId = req.params.lessonId;
  const lessonR = await query(`SELECT 1 FROM course_lessons WHERE id = $1`, [lessonId]);
  if (lessonR.rows.length === 0) return fail(res, 404, 'Урок не найден');
  const body = req.body || {};

  const passScore = Number(body.pass_score);
  if (!Number.isInteger(passScore) || passScore < 1 || passScore > 100) {
    return fail(res, 400, 'pass_score — целое число 1..100');
  }
  const questions: unknown = body.questions;
  if (!Array.isArray(questions) || questions.length < 1 || questions.length > 20) {
    return fail(res, 400, 'questions — от 1 до 20 вопросов');
  }
  const normalized = [];
  for (const q of questions) {
    const text = String(q?.q || '').trim();
    const options: unknown = q?.options;
    const correct = Number(q?.correct);
    if (!text) return fail(res, 400, 'у каждого вопроса должен быть текст (q)');
    if (!Array.isArray(options) || options.length < 2 || options.length > 6) {
      return fail(res, 400, 'options — от 2 до 6 вариантов');
    }
    if (!Number.isInteger(correct) || correct < 0 || correct >= options.length) {
      return fail(res, 400, 'correct — индекс правильного ответа в диапазоне options');
    }
    normalized.push({ q: text, options: options.map((o: any) => String(o)), correct });
  }

  const existing = await query(`SELECT id FROM lesson_tests WHERE lesson_id = $1`, [lessonId]);
  if (existing.rows.length > 0) {
    await query(
      `UPDATE lesson_tests SET pass_score = $1, is_blocking = $2, questions = $3 WHERE lesson_id = $4`,
      [passScore, !!body.is_blocking, JSON.stringify(normalized), lessonId],
    );
  } else {
    await query(
      `INSERT INTO lesson_tests (id, lesson_id, pass_score, is_blocking, questions)
       VALUES ($1, $2, $3, $4, $5)`,
      [crypto.randomUUID(), lessonId, passScore, !!body.is_blocking, JSON.stringify(normalized)],
    );
  }
  invalidateEducationCache();
  logUserEvent(req.user!.userId, 'education.course_updated', { field: 'test', lesson_id: lessonId });
  res.json({ ok: true, pass_score: passScore, is_blocking: !!body.is_blocking, questions: normalized });
}));

// DELETE /lessons/:lessonId/test
router.delete('/lessons/:lessonId/test', h(async (req, res) => {
  const lessonId = req.params.lessonId;
  const lessonR = await query(`SELECT 1 FROM course_lessons WHERE id = $1`, [lessonId]);
  if (lessonR.rows.length === 0) return fail(res, 404, 'Урок не найден');
  await query(`DELETE FROM lesson_tests WHERE lesson_id = $1`, [lessonId]);
  invalidateEducationCache();
  res.json({ ok: true });
}));

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-251 «Дела урока»: блок TODO-листа урока (0..1 на урок).
// items — JSONB/TEXT JSON (паттерн lesson_tests): JSON.stringify на запись,
// JSON.parse на чтение. Прогресс студентов (user_todo_progress) хранится
// отдельно по item_id — при замене блока (PUT) чистим строки удалённых дел,
// при DELETE блока — весь прогресс по его items (каскада по FK нет: item_id
// встроен в JSON items, внешний ключ невозможен).
// ═══════════════════════════════════════════════════════════════════════════

interface TodoItemInput {
  id?: string;
  text: string;
  deadline_days: number;
  lesson_link_id: string | null;
  position: number;
}

const TODO_MAX_ITEMS = 20;
const TODO_TEXT_MAX = 120;
const TODO_DEADLINE_MIN = 1;
const TODO_DEADLINE_MAX = 365;

/** Распарсить items блока дел из JSONB/TEXT-поля (SQLite отдаёт строку). */
function parseTodoItems(raw: unknown): TodoItemInput[] {
  const parsed = parseJsonField<TodoItemInput[]>(raw, []);
  return Array.isArray(parsed) ? parsed : [];
}

// GET /lessons/:lessonId/todo — блок дел урока или null (ТЗ-251 Задача 2)
router.get('/lessons/:lessonId/todo', h(async (req, res) => {
  const lessonId = req.params.lessonId;
  const lessonR = await query(`SELECT 1 FROM course_lessons WHERE id = $1`, [lessonId]);
  if (lessonR.rows.length === 0) return fail(res, 404, 'Урок не найден');

  const r = await query(`SELECT * FROM lesson_todo_lists WHERE lesson_id = $1`, [lessonId]);
  if (r.rows.length === 0) return res.json(null);
  const row = r.rows[0];
  res.json({
    id: row.id,
    lesson_id: row.lesson_id,
    items: parseTodoItems(row.items),
    created_at: row.created_at,
    updated_at: row.updated_at,
  });
}));

// PUT /lessons/:lessonId/todo — создать/заменить блок целиком (ТЗ-251 Задача 2).
// Валидация: text ≤120 (непустой), deadline_days 1..365, lesson_link_id —
// урок того же курса или null (≠ текущий урок), ≤20 items. id: клиентский
// при редактировании (прогресс живёт по id), новый — crypto.randomUUID().
// Порядок = порядок элементов массива (position перезаписывается индексом).
router.put('/lessons/:lessonId/todo', h(async (req, res) => {
  const lessonId = req.params.lessonId;
  const lessonR = await query(`SELECT id, course_id FROM course_lessons WHERE id = $1`, [lessonId]);
  if (lessonR.rows.length === 0) return fail(res, 404, 'Урок не найден');
  const courseId = lessonR.rows[0].course_id;
  const body = req.body || {};

  const items: unknown = body.items;
  if (!Array.isArray(items) || items.length > TODO_MAX_ITEMS) {
    return fail(res, 400, `items — массив от 0 до ${TODO_MAX_ITEMS} дел`);
  }

  const seenIds = new Set<string>();
  const normalized: TodoItemInput[] = [];
  for (const raw of items) {
    const text = String(raw?.text || '').trim();
    if (!text) return fail(res, 400, 'у каждого дела должен быть текст');
    if (text.length > TODO_TEXT_MAX) return fail(res, 400, `текст дела — не длиннее ${TODO_TEXT_MAX} символов`);

    const deadlineDays = Number(raw?.deadline_days);
    if (!Number.isInteger(deadlineDays)
        || deadlineDays < TODO_DEADLINE_MIN || deadlineDays > TODO_DEADLINE_MAX) {
      return fail(res, 400, `deadline_days — целое число ${TODO_DEADLINE_MIN}..${TODO_DEADLINE_MAX}`);
    }

    let lessonLinkId: string | null = null;
    if (raw?.lesson_link_id !== undefined && raw?.lesson_link_id !== null) {
      lessonLinkId = String(raw.lesson_link_id);
      if (lessonLinkId === lessonId) {
        return fail(res, 400, 'lesson_link_id — не текущий урок (ссылка на сам себя бессмысленна)');
      }
      const linkR = await query(
        `SELECT 1 FROM course_lessons WHERE id = $1 AND course_id = $2`,
        [lessonLinkId, courseId],
      );
      if (linkR.rows.length === 0) {
        return fail(res, 400, 'lesson_link_id — урок того же курса или null');
      }
    }

    let id = raw?.id !== undefined && raw?.id !== null ? String(raw.id) : crypto.randomUUID();
    if (!id.trim() || id.length > 64) return fail(res, 400, 'id дела — непустая строка ≤64 символов');
    if (seenIds.has(id)) return fail(res, 400, 'дубли id дел в items');
    seenIds.add(id);

    normalized.push({ id, text, deadline_days: deadlineDays, lesson_link_id: lessonLinkId, position: 0 });
  }
  normalized.forEach((it, idx) => { it.position = idx; });

  // Судьба прогресса (v2 ТЗ): удалённые из блока item_id → каскадный DELETE
  // их строк прогресса; изменение текста/срока при сохранённом id прогресс
  // не трогает.
  const oldR = await query(`SELECT items FROM lesson_todo_lists WHERE lesson_id = $1`, [lessonId]);
  if (oldR.rows.length > 0) {
    const oldIds = new Set(parseTodoItems(oldR.rows[0].items).map((it) => String(it.id)));
    const removed = [...oldIds].filter((id) => !seenIds.has(id));
    if (removed.length > 0) {
      if (USE_SQLITE) {
        const ph = removed.map((_, i) => `$${i + 1}`).join(',');
        await query(`DELETE FROM user_todo_progress WHERE item_id IN (${ph})`, removed);
      } else {
        await query(`DELETE FROM user_todo_progress WHERE item_id = ANY($1)`, [removed]);
      }
    }
  }

  const itemsJson = JSON.stringify(normalized);
  if (oldR.rows.length > 0) {
    await query(
      `UPDATE lesson_todo_lists SET items = $1, updated_at = ${nowSql()} WHERE lesson_id = $2`,
      [itemsJson, lessonId],
    );
  } else {
    await query(
      `INSERT INTO lesson_todo_lists (id, lesson_id, items) VALUES ($1, $2, $3)`,
      [crypto.randomUUID(), lessonId, itemsJson],
    );
  }
  invalidateEducationCache();
  logUserEvent(req.user!.userId, 'education.course_updated', { field: 'todo', lesson_id: lessonId });
  res.json({ ok: true, items: normalized });
}));

// DELETE /lessons/:lessonId/todo — удалить блок + каскадно прогресс по items
// (ТЗ-251 Задача 2: прогресс студентов по делам удалённого блока сгорает).
router.delete('/lessons/:lessonId/todo', h(async (req, res) => {
  const lessonId = req.params.lessonId;
  const lessonR = await query(`SELECT 1 FROM course_lessons WHERE id = $1`, [lessonId]);
  if (lessonR.rows.length === 0) return fail(res, 404, 'Урок не найден');

  const r = await query(`SELECT items FROM lesson_todo_lists WHERE lesson_id = $1`, [lessonId]);
  if (r.rows.length > 0) {
    const itemIds = parseTodoItems(r.rows[0].items).map((it) => String(it.id));
    if (itemIds.length > 0) {
      if (USE_SQLITE) {
        const ph = itemIds.map((_, i) => `$${i + 1}`).join(',');
        await query(`DELETE FROM user_todo_progress WHERE item_id IN (${ph})`, itemIds);
      } else {
        await query(`DELETE FROM user_todo_progress WHERE item_id = ANY($1)`, [itemIds]);
      }
    }
    await query(`DELETE FROM lesson_todo_lists WHERE lesson_id = $1`, [lessonId]);
  }
  invalidateEducationCache();
  res.json({ ok: true });
}));

// ═══════════════════════════════════════════════════════════════════════════
// Материалы (ТЗ-101 v5; критерии ТЗ-100 10-11, 18)
// ═══════════════════════════════════════════════════════════════════════════

async function fetchMaterial(materialId: string): Promise<any | null> {
  const r = await query(`SELECT * FROM course_materials WHERE id = $1`, [materialId]);
  if (r.rows.length === 0) return null;
  const m = r.rows[0];
  return {
    id: m.id, course_id: m.course_id, kind: m.kind, title: m.title,
    url: m.url, news_id: m.news_id, is_free: boolDb(m.is_free), position: m.position,
    lesson_id: m.lesson_id ?? null,
  };
}

/** Валидация тела материала: kind file|link|news, url-правила, is_free (bool). */
async function validateMaterialBody(body: any, partial: boolean):
  Promise<{ ok: true; fields: Record<string, any> } | { ok: false; status: number; message: string }> {
  const fields: Record<string, any> = {};
  const kind = body.kind !== undefined ? String(body.kind) : undefined;
  if (kind !== undefined) {
    if (!['file', 'link', 'news'].includes(kind)) {
      return { ok: false, status: 400, message: "kind — только 'file' | 'link' | 'news'" };
    }
    fields.kind = kind;
  }
  const effectiveKind = kind;
  if (body.title !== undefined) {
    const title = String(body.title).trim();
    if (!title) return { ok: false, status: 400, message: 'title — непустая строка' };
    fields.title = title;
  }
  if (body.url !== undefined) {
    const url = String(body.url || '').trim();
    if (effectiveKind === 'link' || (!effectiveKind && !partial)) {
      if (!/^https?:\/\//i.test(url)) {
        return { ok: false, status: 400, message: "url для kind='link' — http(s) ссылка" };
      }
    }
    if (effectiveKind === 'file' && url && !url.startsWith('/media/')) {
      return { ok: false, status: 400, message: "url для kind='file' — путь из storage (/media/...)" };
    }
    fields.url = url;
  }
  if (body.news_id !== undefined) {
    if (body.news_id === null) {
      fields.news_id = null;
    } else {
      const news = await query(`SELECT id, slug FROM news WHERE id = $1`, [String(body.news_id)]);
      if (news.rows.length === 0) {
        return { ok: false, status: 404, message: 'Новость не найдена' };
      }
      fields.news_id = String(body.news_id);
    }
  }
  if (body.is_free !== undefined) {
    fields.is_free = !!body.is_free;
  }
  if (body.position !== undefined) {
    const p = Number(body.position);
    if (!Number.isInteger(p) || p < 0) return { ok: false, status: 400, message: 'position — целое ≥ 0' };
    fields.position = p;
  }
  // ТЗ-123: привязка к уроку. null = сделать курсовым. Проверка принадлежности
  // урока курсу — в роутах (здесь course_id неизвестен).
  if (body.lesson_id !== undefined) {
    if (body.lesson_id === null) {
      fields.lesson_id = null;
    } else {
      const lid = String(body.lesson_id).trim();
      if (!lid) return { ok: false, status: 400, message: 'lesson_id — непустая строка или null' };
      fields.lesson_id = lid;
    }
  }
  return { ok: true, fields };
}

router.get('/courses/:id/materials', h(async (req, res) => {
  const courseR = await query(`SELECT 1 FROM courses WHERE id = $1`, [req.params.id]);
  if (courseR.rows.length === 0) return fail(res, 404, 'Курс не найден');
  const rows = await query(
    `SELECT * FROM course_materials WHERE course_id = $1 ORDER BY position ASC`,
    [req.params.id],
  );
  res.json(rows.rows.map((m: any) => ({
    id: m.id, kind: m.kind, title: m.title, url: m.url,
    news_id: m.news_id, is_free: boolDb(m.is_free), position: m.position,
    lesson_id: m.lesson_id ?? null,
  })));
}));

router.post('/courses/:id/materials', h(async (req, res) => {
  const courseId = req.params.id;
  const courseR = await query(`SELECT 1 FROM courses WHERE id = $1`, [courseId]);
  if (courseR.rows.length === 0) return fail(res, 404, 'Курс не найден');
  const body = req.body || {};

  const kind = String(body.kind || '');
  if (!['file', 'link', 'news'].includes(kind)) {
    return fail(res, 400, "kind — только 'file' | 'link' | 'news'");
  }
  const title = String(body.title || '').trim();
  if (!title) return fail(res, 400, 'Укажите название материала');

  let url = String(body.url || '').trim();
  let newsId: string | null = null;
  if (kind === 'link') {
    if (!/^https?:\/\//i.test(url)) return fail(res, 400, "url для kind='link' — http(s) ссылка");
  } else if (kind === 'file') {
    if (!url.startsWith('/media/')) {
      return fail(res, 400, "url для kind='file' — путь из storage (загрузка: POST .../materials/upload)");
    }
  } else {
    // news: news_id обязателен, url — служебный путь
    if (!body.news_id) return fail(res, 400, 'для kind=news нужен news_id');
    const news = await query(`SELECT id, slug FROM news WHERE id = $1`, [String(body.news_id)]);
    if (news.rows.length === 0) return fail(res, 404, 'Новость не найдена');
    newsId = String(body.news_id);
    url = `/news/${news.rows[0].slug || news.rows[0].id}`;
  }

  // ТЗ-123: материал урока — урок должен существовать и принадлежать этому курсу
  let lessonId: string | null = null;
  if (body.lesson_id !== undefined && body.lesson_id !== null) {
    lessonId = String(body.lesson_id);
    const lr = await query(
      `SELECT 1 FROM course_lessons WHERE id = $1 AND course_id = $2`,
      [lessonId, courseId],
    );
    if (lr.rows.length === 0) return fail(res, 400, 'lesson_id: урок не найден или не принадлежит курсу');
  }

  // Позиция — в скоупе урока (курсовые и уроковые нумерации не смешиваются)
  const maxPos = lessonId
    ? await query(
        `SELECT COALESCE(MAX(position), 0) AS mp FROM course_materials WHERE course_id = $1 AND lesson_id = $2`,
        [courseId, lessonId],
      )
    : await query(
        `SELECT COALESCE(MAX(position), 0) AS mp FROM course_materials WHERE course_id = $1 AND lesson_id IS NULL`,
        [courseId],
      );
  const id = crypto.randomUUID();
  await query(
    `INSERT INTO course_materials (id, course_id, kind, title, url, news_id, is_free, position, lesson_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [id, courseId, kind, title, url, newsId, !!body.is_free, Number(maxPos.rows[0].mp) + 1, lessonId],
  );
  invalidateEducationCache();
  res.status(201).json(await fetchMaterial(id));
}));

// POST /courses/:id/materials/upload — файл материала (S2 magic bytes; критерий 18)
router.post('/courses/:id/materials/upload', uploadMw(materialUpload, 'file'), h(async (req, res) => {
  const courseId = req.params.id;
  const courseR = await query(`SELECT 1 FROM courses WHERE id = $1`, [courseId]);
  if (courseR.rows.length === 0) return fail(res, 404, 'Курс не найден');

  if (!(await checkRateLimit(req, res, lmsUploadLimiter))) return; // 429 уже отправлен

  const file = (req as any).file as Express.Multer.File | undefined;
  if (!file || !file.buffer || file.buffer.length === 0) {
    return fail(res, 400, 'Файл не загружен (field: file)');
  }
  const origName = decodeUploadName(file.originalname || ''); // ТЗ-170: originalname приходит в Latin-1
  const ext = await detectMaterialExt(file.buffer, origName);
  if (!ext) {
    return fail(res, 415, 'Недопустимый тип файла (pdf/office/изображения/zip/txt/md/csv)');
  }
  // ТЗ-123: материал урока (multipart-поле lesson_id) — проверка ДО putBuffer,
  // иначе при 400 файл уже ушёл в storage и осиротеет
  let lessonId: string | null = null;
  const rawLessonId = req.body?.lesson_id;
  if (rawLessonId !== undefined && rawLessonId !== null && String(rawLessonId).trim() !== '') {
    lessonId = String(rawLessonId);
    const lr = await query(
      `SELECT 1 FROM course_lessons WHERE id = $1 AND course_id = $2`,
      [lessonId, courseId],
    );
    if (lr.rows.length === 0) return fail(res, 400, 'lesson_id: урок не найден или не принадлежит курсу');
  }
  try {
    const put = await putBuffer(file.buffer, 'materials', origName || `material.${ext}`);
    const title = String((req.body?.title || origName || 'Файл')).trim().substring(0, 255);
    const maxPos = lessonId
      ? await query(
          `SELECT COALESCE(MAX(position), 0) AS mp FROM course_materials WHERE course_id = $1 AND lesson_id = $2`,
          [courseId, lessonId],
        )
      : await query(
          `SELECT COALESCE(MAX(position), 0) AS mp FROM course_materials WHERE course_id = $1 AND lesson_id IS NULL`,
          [courseId],
        );
    const id = crypto.randomUUID();
    await query(
      `INSERT INTO course_materials (id, course_id, kind, title, url, news_id, is_free, position, lesson_id)
       VALUES ($1, $2, 'file', $3, $4, NULL, $5, $6, $7)`,
      [id, courseId, title, put.relPath, !!req.body?.is_free, Number(maxPos.rows[0].mp) + 1, lessonId],
    );
    invalidateEducationCache();
    res.status(201).json(await fetchMaterial(id));
  } catch (err: any) {
    if (err instanceof StorageError) return fail(res, err.status, err.message);
    throw err;
  }
}));

// PATCH /materials/:materialId — в т.ч. мгновенная смена is_free (v5; критерий 16)
router.patch('/materials/:materialId', h(async (req, res) => {
  const materialId = req.params.materialId;
  const existing = await fetchMaterial(materialId);
  if (!existing) return fail(res, 404, 'Материал не найден');
  const v = await validateMaterialBody(req.body || {}, true);
  if (!v.ok) return fail(res, v.status, v.message);
  // ТЗ-123: смена lesson_id (в т.ч. на null = «сделать курсовым») — урок должен
  // принадлежать курсу материала
  if ('lesson_id' in v.fields && v.fields.lesson_id !== null) {
    const lr = await query(
      `SELECT 1 FROM course_lessons WHERE id = $1 AND course_id = $2`,
      [v.fields.lesson_id, existing.course_id],
    );
    if (lr.rows.length === 0) return fail(res, 400, 'lesson_id: урок не найден или не принадлежит курсу');
  }

  const keys = Object.keys(v.fields);
  if (keys.length > 0) {
    const sets: string[] = [];
    const params: any[] = [];
    for (const k of keys) {
      params.push(v.fields[k]);
      sets.push(`${k} = $${params.length}`);
    }
    await query(
      `UPDATE course_materials SET ${sets.join(', ')} WHERE id = $${params.length + 1}`,
      [...params, materialId],
    );
    // Смена is_free меняет карточку курса для гостей → инвалидация кэша витрины
    invalidateEducationCache();
  }
  res.json(await fetchMaterial(materialId));
}));

router.delete('/courses/:id/materials/:materialId', h(async (req, res) => {
  const { id: courseId, materialId } = req.params;
  const existing = await fetchMaterial(materialId);
  if (!existing || existing.course_id !== courseId) return fail(res, 404, 'Материал не найден');
  await query(`DELETE FROM course_materials WHERE id = $1`, [materialId]);
  // S7: файл материала → soft-delete в tmp/trash (retention 30 дней)
  if (existing.kind === 'file' && existing.url && String(existing.url).startsWith('/media/')) {
    removeFile(String(existing.url)).catch((e: any) =>
      console.warn('[AdminEducation] material removeFile failed:', e?.message));
  }
  invalidateEducationCache();
  res.json({ ok: true });
}));

// ═══════════════════════════════════════════════════════════════════════════
// Привязка новостей (ТЗ-101; критерий 7) — лимит 10 активных привязок
// ═══════════════════════════════════════════════════════════════════════════

router.get('/courses/:id/news-links', h(async (req, res) => {
  const courseR = await query(`SELECT 1 FROM courses WHERE id = $1`, [req.params.id]);
  if (courseR.rows.length === 0) return fail(res, 404, 'Курс не найден');
  const rows = await query(
    `SELECT n.id, n.slug, n.title_ru, n.published_at
     FROM news_course_links l JOIN news n ON n.id = l.news_id
     WHERE l.course_id = $1 ORDER BY l.position ASC`,
    [req.params.id],
  );
  res.json(rows.rows);
}));

router.post('/courses/:id/news-links', h(async (req, res) => {
  const courseId = req.params.id;
  const courseR = await query(`SELECT 1 FROM courses WHERE id = $1`, [courseId]);
  if (courseR.rows.length === 0) return fail(res, 404, 'Курс не найден');
  const newsId = req.body?.news_id ? String(req.body.news_id) : '';
  if (!newsId) return fail(res, 400, 'news_id обязателен');
  const news = await query(`SELECT id FROM news WHERE id = $1`, [newsId]);
  if (news.rows.length === 0) return fail(res, 404, 'Новость не найдена');

  const count = await query(
    `SELECT COUNT(*) AS cnt FROM news_course_links WHERE course_id = $1`, [courseId],
  );
  if (Number(count.rows[0].cnt) >= 10) {
    return fail(res, 400, 'Не более 10 привязанных новостей на курс');
  }
  await query(
    `INSERT INTO news_course_links (news_id, course_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
    [newsId, courseId],
  );
  invalidateEducationCache();
  res.status(201).json({ ok: true });
}));

router.delete('/courses/:id/news-links/:newsId', h(async (req, res) => {
  const { id: courseId, newsId } = req.params;
  const r = await query(
    `DELETE FROM news_course_links WHERE course_id = $1 AND news_id = $2`,
    [courseId, newsId],
  );
  if ((r.rowCount ?? 0) === 0) return fail(res, 404, 'Привязка не найдена');
  invalidateEducationCache();
  res.json({ ok: true });
}));


// ═══════════════════════════════════════════════════════════════════════════
// Задача 4 — управление слушателями (ТЗ-101 v4; критерии 13-14, 19)
// ═══════════════════════════════════════════════════════════════════════════

router.get('/courses/:id/enrollments', h(async (req, res) => {
  const courseId = req.params.id;
  const courseR = await query(`SELECT 1 FROM courses WHERE id = $1`, [courseId]);
  if (courseR.rows.length === 0) return fail(res, 404, 'Курс не найден');
  const totalR = await query(
    `SELECT COUNT(*) AS cnt FROM course_lessons WHERE course_id = $1`, [courseId],
  );
  const totalLessons = Number(totalR.rows[0].cnt);
  const rows = await query(
    `SELECT ce.user_id, ce.source, ce.payment_id, ce.created_at,
            u.username, u.email, u.is_blocked,
       (SELECT COUNT(*) FROM lesson_progress lp
          JOIN course_lessons cl ON cl.id = lp.lesson_id
         WHERE lp.user_id = ce.user_id AND cl.course_id = ce.course_id) AS completed_lessons
     FROM course_enrollments ce
     JOIN users u ON u.id = ce.user_id
     WHERE ce.course_id = $1
     ORDER BY ce.created_at DESC`,
    [courseId],
  );
  res.json(rows.rows.map((r: any) => {
    const completed = Number(r.completed_lessons);
    return {
      user_id: r.user_id,
      username: r.username,
      email: r.email,
      is_blocked: boolDb(r.is_blocked),
      source: r.source,
      payment_id: r.payment_id,
      created_at: r.created_at,
      progress: {
        completed_lessons: completed,
        total_lessons: totalLessons,
        percent: totalLessons > 0 ? Math.round((completed / totalLessons) * 100) : 0,
      },
    };
  }));
}));

router.get('/users-search', h(async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 2) return fail(res, 400, 'Минимум 2 символа для поиска');
  // НЕ переиспользуем GET /api/admin/users (тяжёлый). is_blocked НЕ фильтруем —
  // фронт показывает флаг (критерий 14: blocked → 422 при записи)
  const rows = USE_SQLITE
    ? await query(
        `SELECT id, email, username, is_blocked FROM users ORDER BY created_at DESC LIMIT 1000`, [],
      )
    : await query(
        `SELECT id, email, username, is_blocked FROM users
         WHERE email ILIKE $1 OR username ILIKE $1
         ORDER BY created_at DESC LIMIT 10`,
        [`%${escapeLike(q)}%`],
      );
  const list = USE_SQLITE
    ? rows.rows
        .filter((u: any) => matchesQuery(u.email, q) || matchesQuery(u.username, q))
        .slice(0, 10)
    : rows.rows;
  res.json(list.map((r: any) => ({
    id: r.id, email: r.email, username: r.username, is_blocked: boolDb(r.is_blocked),
  })));
}));

// POST /courses/:id/enrollments — запись админом, source='admin_grant', идемпотентно
router.post('/courses/:id/enrollments', h(async (req, res) => {
  const adminId = req.user!.userId;
  const courseId = req.params.id;
  const userId = req.body?.user_id ? String(req.body.user_id) : '';
  if (!userId) return fail(res, 400, 'user_id обязателен');

  const courseR = await query(`SELECT * FROM courses WHERE id = $1`, [courseId]);
  if (courseR.rows.length === 0) return fail(res, 404, 'Курс не найден');
  if (courseR.rows[0].deleted_at) return fail(res, 409, 'Курс удалён — сначала восстановите');

  const userR = await query(`SELECT is_blocked FROM users WHERE id = $1`, [userId]);
  if (userR.rows.length === 0) return fail(res, 404, 'Пользователь не найден');
  if (boolDb(userR.rows[0].is_blocked)) {
    return fail(res, 422, 'Пользователь заблокирован — запись невозможна');
  }

  const existing = await query(
    `SELECT id FROM course_enrollments WHERE user_id = $1 AND course_id = $2`,
    [userId, courseId],
  );
  // ТЗ-186: доступные каналы уведомления — флаги чекбоксов модалки админа
  // (дешёвые индексные SELECT'ы; отправка здесь не происходит).
  const notify_channels = await getEnrollNotifyChannels(userId);
  if (existing.rows.length > 0) {
    // ТЗ-233: course_status — фронту для предупреждения «запись на draft/archived»
    return res.status(200).json({ ok: true, already_enrolled: true, notify_channels, course_status: courseR.rows[0].status });
  }

  await query(
    `INSERT INTO course_enrollments (id, user_id, course_id, source, payment_id)
     VALUES ($1, $2, $3, 'admin_grant', NULL)`,
    [crypto.randomUUID(), userId, courseId],
  );
  // Инвалидация кэша витрины НЕ нужна (счётчик записанных не входит в каталог,
  // ТЗ-101 Задача 4) — но аналитика обязательна: кто кому раздал доступ
  logUserEvent(adminId, 'education.enroll_admin', { course_id: courseId, target_user_id: userId });
  res.status(201).json({ ok: true, source: 'admin_grant', notify_channels, course_status: courseR.rows[0].status }); // ТЗ-233: course_status
}));

// POST /courses/:id/enrollments/:userId/notify — ТЗ-186: отправить записанному
// пользователю «Вам предоставлен доступ к курсу …» по выбранным каналам.
// Только реально записанному (enrollment обязателен, иначе 404). Тихие часы и
// частота диспетчера НЕ применяются — транзакционное уведомление по действию
// админа. Событие education.enroll_notified — фактические каналы.
router.post('/courses/:id/enrollments/:userId/notify', h(async (req, res) => {
  const adminId = req.user!.userId;
  const { id: courseId, userId } = req.params;

  const channels = req.body?.channels;
  if (!Array.isArray(channels) || channels.length < 1 || channels.length > 3
      || !channels.every((c: unknown) => ENROLL_NOTIFY_CHANNELS.includes(c as any))) {
    return fail(res, 400, 'channels: массив из 1..3 значений email|push|telegram');
  }
  const dedup = [...new Set(channels)] as Array<'email' | 'push' | 'telegram'>;

  const courseR = await query(
    `SELECT id, title, slug FROM courses WHERE id = $1`, [courseId],
  );
  const course = courseR.rows[0];
  if (!course) return fail(res, 404, 'Курс не найден');

  const enrR = await query(
    `SELECT id FROM course_enrollments WHERE user_id = $1 AND course_id = $2`,
    [userId, courseId],
  );
  if (enrR.rows.length === 0) return fail(res, 404, 'Пользователь не записан на курс');

  const result = await notifyEnrolledUser({ userId, course, channels: dedup });

  logUserEvent(adminId, 'education.enroll_notified', {
    course_id: courseId,
    target_user_id: userId,
    channels: dedup.filter((c) => result.sent[c]),
  }).catch(() => { /* fire-and-forget, как соседние вызовы */ });

  res.json(result);
}));

// DELETE /courses/:id/enrollments/:userId — выписать; прогресс НЕ удалять
router.delete('/courses/:id/enrollments/:userId', h(async (req, res) => {
  const adminId = req.user!.userId;
  const { id: courseId, userId } = req.params;
  const r = await query(
    `DELETE FROM course_enrollments WHERE course_id = $1 AND user_id = $2`,
    [courseId, userId],
  );
  if ((r.rowCount ?? 0) === 0) return fail(res, 404, 'Пользователь не записан на курс');
  logUserEvent(adminId, 'education.unenroll_admin', { course_id: courseId, target_user_id: userId });
  res.status(204).end();
}));

// ═══════════════════════════════════════════════════════════════════════════
// Очередь модерации UGC (ТЗ-102, Задача 3) — pending-материалы + pending-
// предложения новостей, объединённая FIFO-лента (created_at ASC, старые первыми).
// ═══════════════════════════════════════════════════════════════════════════

// Возраст pending_scan, после которого в очереди показываем «антивирус
// недоступен» (колонка в БД не нужна — вычисляемое поле, ТЗ-102 §2 S4).
const AV_STALE_MS = parseInt(process.env.CLAMAV_STALE_MS || String(10 * 60 * 1000), 10);

/**
 * Парсинг created_at из БД в epoch ms. SQLite datetime('now') — 'YYYY-MM-DD
 * HH:MM:SS' в UTC (Date парсит его как локальное время → завышенный возраст),
 * PG — ISO с таймзоной. SQLite-формат нормализуем в UTC явно.
 */
function dbDateMs(value: any): number {
  if (!value) return 0;
  const s = String(value);
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(s) ? s.replace(' ', 'T') + 'Z' : s;
  const t = new Date(normalized).getTime();
  return Number.isFinite(t) ? t : 0;
}

router.get('/moderation', h(async (req, res) => {
  // ТЗ-142: история модерации. Дефолт 'pending' — поведение до ТЗ-142
  // (старый фронт не сломается). 'all' — без фильтра по статусу.
  const statusFilter = String(req.query.status || 'pending');
  if (!['pending', 'approved', 'rejected', 'all'].includes(statusFilter)) {
    return fail(res, 400, "status — только 'pending' | 'approved' | 'rejected' | 'all'");
  }
  const matParams = statusFilter === 'all' ? [] : [statusFilter];
  const newsParams = statusFilter === 'all' ? [] : [statusFilter];
  // Материалы — только UGC (origin='user'): «Обработанные» — история заявок
  // сообщества, editorial-материалы заявками не являются и author у них null.
  const matWhere = statusFilter === 'all'
    ? "WHERE m.origin = 'user'"
    : "WHERE m.origin = 'user' AND m.status = $1";
  const newsWhere = statusFilter === 'all' ? '' : 'WHERE s.status = $1';
  // Очередь — FIFO (как раньше); история — свежие проверки сверху + LIMIT 200
  // (защита от распухания; пагинация не требуется).
  const matOrder = statusFilter === 'pending'
    ? 'ORDER BY m.created_at ASC'
    : "ORDER BY COALESCE(m.reviewed_at, m.created_at) DESC LIMIT 200";
  const newsOrder = statusFilter === 'pending'
    ? 'ORDER BY s.created_at ASC'
    : "ORDER BY COALESCE(s.reviewed_at, s.created_at) DESC LIMIT 200";

  const [matR, newsR] = await Promise.all([
    query(
      `SELECT m.id, m.kind, m.title, m.url, m.news_id, m.status, m.scan_status, m.created_at,
              m.submitted_by, m.reviewed_by, m.reviewed_at, m.reject_reason,
              c.id AS course_id, c.slug AS course_slug, c.title AS course_title,
              u.username AS submitted_by_username,
              ru.username AS reviewed_by_username,
              n.title_ru AS news_title, n.slug AS news_slug, n.published_at AS news_published_at
       FROM course_materials m
       JOIN courses c ON c.id = m.course_id
       LEFT JOIN users u ON u.id = m.submitted_by
       LEFT JOIN users ru ON ru.id = m.reviewed_by
       LEFT JOIN news n ON n.id = m.news_id
       ${matWhere}
       ${matOrder}`,
      matParams,
    ),
    query(
      `SELECT s.id, s.created_at, s.news_id, s.submitted_by, s.status,
              s.reviewed_by, s.reviewed_at, s.reject_reason,
              c.id AS course_id, c.slug AS course_slug, c.title AS course_title,
              u.username AS submitted_by_username,
              ru.username AS reviewed_by_username,
              n.title_ru AS news_title, n.slug AS news_slug, n.published_at AS news_published_at
       FROM news_course_suggestions s
       JOIN courses c ON c.id = s.course_id
       LEFT JOIN users u ON u.id = s.submitted_by
       LEFT JOIN users ru ON ru.id = s.reviewed_by
       JOIN news n ON n.id = s.news_id
       ${newsWhere}
       ${newsOrder}`,
      newsParams,
    ),
  ]);

  const now = Date.now();
  const items: any[] = [
    ...matR.rows.map((m: any) => {
      const pendingScan = m.scan_status === 'pending_scan';
      // pending_scan свежее порога — норма (clamd обрабатывает); старше — авария
      const ageMs = m.created_at ? now - dbDateMs(m.created_at) : 0;
      return {
        type: 'material',
        id: m.id,
        kind: m.kind,
        title: m.title,
        url: m.kind === 'link' ? m.url : null, // файл — скачивание через download-эндпоинт
        file_url: m.kind === 'file' ? m.url : null,
        scan_status: m.scan_status,
        av_unavailable: pendingScan && ageMs > AV_STALE_MS,
        news: m.news_id
          ? { id: m.news_id, slug: m.news_slug, title_ru: m.news_title, published_at: m.news_published_at }
          : null,
        course: { id: m.course_id, slug: m.course_slug, title: m.course_title },
        author: m.submitted_by
          ? { id: m.submitted_by, username: m.submitted_by_username || null }
          : null,
        created_at: m.created_at,
        // ТЗ-142: поля модерации (история)
        status: m.status,
        reviewed_at: m.reviewed_at || null,
        reviewed_by: m.reviewed_by_username
          ? { username: m.reviewed_by_username }
          : null,
        reject_reason: m.reject_reason || null,
      };
    }),
    ...newsR.rows.map((s: any) => ({
      type: 'news-suggestion',
      id: s.id,
      kind: 'news',
      title: s.news_title,
      url: null,
      file_url: null,
      scan_status: 'clean',
      av_unavailable: false,
      news: { id: s.news_id, slug: s.news_slug, title_ru: s.news_title, published_at: s.news_published_at },
      course: { id: s.course_id, slug: s.course_slug, title: s.course_title },
      author: s.submitted_by
        ? { id: s.submitted_by, username: s.submitted_by_username || null }
        : null,
      created_at: s.created_at,
      // ТЗ-142: поля модерации (история)
      status: s.status,
      reviewed_at: s.reviewed_at || null,
      reviewed_by: s.reviewed_by_username
        ? { username: s.reviewed_by_username }
        : null,
      reject_reason: s.reject_reason || null,
    })),
  ];
  // Очередь — FIFO (старые первыми); история — свежие проверки сверху
  // (dbDateMs: PG шлёт Date, SQLite — строку — приводим к мс).
  if (statusFilter === 'pending') {
    items.sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
  } else {
    items.sort((a, b) =>
      dbDateMs(b.reviewed_at || b.created_at) - dbDateMs(a.reviewed_at || a.created_at));
  }

  // ТЗ-102 §2 (retry-стратегия): заход модератора в очередь ставит pending_scan
  // в очередь сканирования — статус в карточке обновляется без перезагрузки.
  // ТЗ-142: только для очереди — на истории гонять сканер бессмысленно.
  if (statusFilter === 'pending') {
    for (const m of matR.rows) {
      if (m.scan_status === 'pending_scan') enqueueScan(m.id);
    }
  }

  res.json({ total: items.length, items });
}));

// POST /moderation/:kind/:id/approve — kind='material' | 'news-suggestion'
router.post('/moderation/:kind/:id/approve', h(async (req, res) => {
  const adminId = req.user!.userId;
  const { kind, id } = req.params;

  if (kind === 'material') {
    const r = await query(`SELECT * FROM course_materials WHERE id = $1`, [id]);
    if (r.rows.length === 0) return fail(res, 404, 'Материал не найден');
    const m = r.rows[0];
    if (m.status !== 'pending') return fail(res, 409, 'Материал уже проверен');
    // S4: чистый файл-only. pending_scan ещё «на проверке», infected ушёл в
    // системный отказ автоматически (virusScan.ts) — такие сюда не доходят.
    if (m.scan_status !== 'clean') {
      return fail(res, 409, 'Файл ещё на антивирусной проверке — дождитесь результата');
    }
    await query(
      `UPDATE course_materials
         SET status = 'approved', reviewed_by = $1, reviewed_at = ${nowSql()}, reject_reason = NULL
       WHERE id = $2`,
      [adminId, id],
    );
    invalidateEducationCache(); // UGC появляется на витрине без ожидания TTL
    logUserEvent(adminId, 'education.moderation_approve', { type: 'material', id });
    return res.json({ ok: true, status: 'approved' });
  }

  if (kind === 'news-suggestion') {
    const r = await query(`SELECT * FROM news_course_suggestions WHERE id = $1`, [id]);
    if (r.rows.length === 0) return fail(res, 404, 'Предложение не найдено');
    const s = r.rows[0];
    if (s.status !== 'pending') return fail(res, 409, 'Предложение уже проверено');
    // Аппрув = перенос в редакционную таблицу news_course_links (ТЗ-100,
    // публичные выборки её не меняли). Повторный аппрув (PK news_id+course_id)
    // на гонке — идемпотентно проглатываем.
    const maxPos = await query(
      `SELECT COALESCE(MAX(position), 0) AS mp FROM news_course_links WHERE course_id = $1`,
      [s.course_id],
    );
    try {
      await query(
        `INSERT INTO news_course_links (news_id, course_id, position) VALUES ($1, $2, $3)`,
        [s.news_id, s.course_id, Number(maxPos.rows[0].mp) + 1],
      );
    } catch (err: any) {
      if (!(String(err?.message || '').includes('UNIQUE') || err?.code === '23505')) throw err;
    }
    await query(
      `UPDATE news_course_suggestions
         SET status = 'approved', reviewed_by = $1, reviewed_at = ${nowSql()}, reject_reason = NULL
       WHERE id = $2`,
      [adminId, id],
    );
    invalidateEducationCache();
    logUserEvent(adminId, 'education.moderation_approve', { type: 'news-suggestion', id });
    return res.json({ ok: true, status: 'approved' });
  }

  return fail(res, 400, "kind — только 'material' | 'news-suggestion'");
}));

// POST /moderation/:kind/:id/reject — { reason } обязателен (увидит ученик)
router.post('/moderation/:kind/:id/reject', h(async (req, res) => {
  const adminId = req.user!.userId;
  const { kind, id } = req.params;
  const reason = String(req.body?.reason || '').trim();
  if (!reason) return fail(res, 400, 'reason обязателен — ученик увидит его в своих предложениях');

  if (kind === 'material') {
    const r = await query(`SELECT status FROM course_materials WHERE id = $1`, [id]);
    if (r.rows.length === 0) return fail(res, 404, 'Материал не найден');
    if (r.rows[0].status !== 'pending') return fail(res, 409, 'Материал уже проверен');
    await query(
      `UPDATE course_materials
         SET status = 'rejected', reviewed_by = $1, reviewed_at = ${nowSql()}, reject_reason = $2
       WHERE id = $3`,
      [adminId, reason, id],
    );
    invalidateEducationCache();
    logUserEvent(adminId, 'education.moderation_reject', { type: 'material', id });
    return res.json({ ok: true, status: 'rejected' });
  }

  if (kind === 'news-suggestion') {
    const r = await query(`SELECT status FROM news_course_suggestions WHERE id = $1`, [id]);
    if (r.rows.length === 0) return fail(res, 404, 'Предложение не найдено');
    if (r.rows[0].status !== 'pending') return fail(res, 409, 'Предложение уже проверено');
    await query(
      `UPDATE news_course_suggestions
         SET status = 'rejected', reviewed_by = $1, reviewed_at = ${nowSql()}, reject_reason = $2
       WHERE id = $3`,
      [adminId, reason, id],
    );
    invalidateEducationCache();
    logUserEvent(adminId, 'education.moderation_reject', { type: 'news-suggestion', id });
    return res.json({ ok: true, status: 'rejected' });
  }

  return fail(res, 400, "kind — только 'material' | 'news-suggestion'");
}));

// DELETE /moderation/:kind/:id — удаление обработанной заявки из истории:
// физически стирает запись из БД → заявка исчезает из истории модерации
// и из «Моих предложений» ученика (ЛК читает те же таблицы).
// Допускается только для уже проверенных заявок (approved/rejected):
// живую очередь (pending) удалять нельзя — её сначала надо принять/отклонить.
router.delete('/moderation/:kind/:id', h(async (req, res) => {
  const adminId = req.user!.userId;
  const { kind, id } = req.params;

  if (kind === 'material') {
    const r = await query(`SELECT * FROM course_materials WHERE id = $1`, [id]);
    if (r.rows.length === 0) return fail(res, 404, 'Материал не найден');
    const m = r.rows[0];
    if (m.origin !== 'user') return fail(res, 409, 'Удалять можно только заявки сообщества');
    if (m.status === 'pending') {
      return fail(res, 409, 'Заявка ещё на проверке — сначала примите или отклоните её');
    }
    await query(`DELETE FROM course_materials WHERE id = $1`, [id]);
    // Файл заявки → soft-delete в tmp/trash (retention 30 дней), как при
    // удалении материалов курса. Саму новость ленты не трогаем.
    if (m.kind === 'file' && m.url && String(m.url).startsWith('/media/')) {
      removeFile(String(m.url)).catch((e: any) =>
        console.warn('[AdminEducation] moderation removeFile failed:', e?.message));
    }
    invalidateEducationCache();
    logUserEvent(adminId, 'education.moderation_delete', { type: 'material', id });
    return res.json({ ok: true });
  }

  if (kind === 'news-suggestion') {
    const r = await query(`SELECT status FROM news_course_suggestions WHERE id = $1`, [id]);
    if (r.rows.length === 0) return fail(res, 404, 'Предложение не найдено');
    if (r.rows[0].status === 'pending') {
      return fail(res, 409, 'Заявка ещё на проверке — сначала примите или отклоните её');
    }
    await query(`DELETE FROM news_course_suggestions WHERE id = $1`, [id]);
    invalidateEducationCache();
    logUserEvent(adminId, 'education.moderation_delete', { type: 'news-suggestion', id });
    return res.json({ ok: true });
  }

  return fail(res, 400, "kind — только 'material' | 'news-suggestion'");
}));

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-103, Задача 4 — рекомендации мэтчинга «курс ↔ новость» (suggestions).
// Принцип: система только РЕКОМЕНДУЕТ — прикрепление решением редактора
// (attach), повторный мэтчинг не воскрешает решения (ON CONFLICT DO NOTHING).
// Все эндпоинты — 404 при выключенном EDUCATION_MATCH_ENABLED (Задача 6).
// ═══════════════════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-259 «Детальнее»: админ-контур курса («Заказанные материалы»)
// ═══════════════════════════════════════════════════════════════════════════

// GET /expansion-reports[?course_id=] — витрина жалоб (ТЗ-263 Задача 3):
// глобально (без фильтра) или по курсу. Разбан — PATCH /expansions/:id
// {status:'ready'}, удаление — DELETE /expansions/:id (оба существуют).
router.get('/expansion-reports', h(async (req, res) => {
  const courseId = typeof req.query.course_id === 'string' && req.query.course_id ? String(req.query.course_id) : null;
  if (courseId) {
    const courseR = await query(`SELECT 1 FROM courses WHERE id = $1`, [courseId]);
    if (courseR.rows.length === 0) return fail(res, 404, 'Курс не найден');
  }
  const items = await listExpansionReports(courseId);
  res.json({ items });
}));

// ТЗ-269: глобальная витрина «Материалы» + per-admin метки просмотра.
// admin_id берётся только из req.user (свежая проверка прав в adminMiddleware).
// GET /expansions/unseen-count — лёгкий счётчик для пилюли (объявлен до /expansions)
router.get('/expansions/unseen-count', h(async (req, res) => {
  const unseen_count = await countUnseenExpansions(req.user!.userId);
  res.json({ unseen_count });
}));

// GET /expansions — глобальный список материалов (без фильтра по курсу) + счётчик
router.get('/expansions', h(async (req, res) => {
  const adminId = req.user!.userId;
  const [items, unseen_count] = await Promise.all([
    listExpansions(null, adminId),
    countUnseenExpansions(adminId),
  ]);
  res.json({ items, unseen_count });
}));

// POST /expansions/:id/seen — отметить материал просмотренным текущим админом
router.post('/expansions/:id/seen', h(async (req, res) => {
  const id = String(req.params.id);
  const row = await query(`SELECT 1 FROM lesson_expansions WHERE id = $1 AND deleted_at IS NULL`, [id]);
  if (row.rows.length === 0) return fail(res, 404, 'Материал не найден');
  await markExpansionSeen(id, req.user!.userId);
  res.json({ ok: true });
}));

// GET /courses/:id/expansions — все материалы курса (кроме удалённых) + seen-метки
router.get('/courses/:id/expansions', h(async (req, res) => {
  const courseId = String(req.params.id);
  const courseR = await query(`SELECT 1 FROM courses WHERE id = $1`, [courseId]);
  if (courseR.rows.length === 0) return fail(res, 404, 'Курс не найден');
  const adminId = req.user!.userId;
  const [items, unseen_count] = await Promise.all([
    listExpansions(courseId, adminId),
    countUnseenExpansions(adminId),
  ]);
  res.json({ items, unseen_count });
}));

// GET /lessons/:id/expansion-anchors — маркеры для редактора урока
router.get('/lessons/:id/expansion-anchors', h(async (req, res) => {
  const lessonId = req.params.id;
  const lessonR = await query(`SELECT 1 FROM course_lessons WHERE id = $1`, [lessonId]);
  if (lessonR.rows.length === 0) return fail(res, 404, 'Урок не найден');
  const anchors = await listExpansionAnchors(String(lessonId));
  res.json({ anchors });
}));

// PATCH /expansions/:id — правка title/body_md (edited_by/edited_at) или
// скрытие/возврат (status hidden/ready)
router.patch('/expansions/:id', h(async (req, res) => {
  const id = req.params.id;
  const row = await query(`SELECT id FROM lesson_expansions WHERE id = $1 AND deleted_at IS NULL`, [id]);
  if (row.rows.length === 0) return fail(res, 404, 'Материал не найден');
  const body = req.body || {};
  const sets: string[] = [];
  const params: any[] = [];
  const setField = (clause: string, value: any) => {
    params.push(value);
    sets.push(clause.replace('?', `$${params.length}`));
  };
  if (body.title !== undefined) setField('title = ?', String(body.title).slice(0, 300));
  if (body.body_md !== undefined) setField('body_md = ?', String(body.body_md).slice(0, 12000));
  if (body.status !== undefined) {
    if (!['hidden', 'ready'].includes(body.status)) return fail(res, 400, 'status — только hidden | ready');
    setField('status = ?', body.status);
  }
  if (sets.length === 0) return fail(res, 400, 'Нечего обновлять');
  if (body.title !== undefined || body.body_md !== undefined) {
    params.push(req.user!.userId);
    sets.push(`edited_by = $${params.length}`);
    sets.push(`edited_at = ${process.env.USE_SQLITE === 'true' ? "datetime('now')" : 'NOW()'}`);
  }
  await query(
    `UPDATE lesson_expansions SET ${sets.join(', ')} WHERE id = $${params.length + 1}`,
    [...params, id],
  );
  // ТЗ-264 (решение 5): правка тела материала → дети с пропавшим фрагментом
  // hard delete (plain-текст нового тела)
  if (body.body_md !== undefined) {
    await cascadeDeleteMissingChildExpansions(String(id), String(body.body_md ?? ''));
  }
  const fresh = await query(`${SELECT_EXPANSION_ADMIN} WHERE e.id = $1`, [id]);
  res.json({ item: fresh.rows[0] ?? null });
}));

// DELETE /expansions/:id — hard delete (материал + жалобы, FK cascade)
router.delete('/expansions/:id', h(async (req, res) => {
  const id = req.params.id;
  const r = await query(`DELETE FROM lesson_expansions WHERE id = $1`, [id]);
  if ((r.rowCount ?? 0) === 0) return fail(res, 404, 'Материал не найден');
  res.json({ ok: true });
}));

const SELECT_EXPANSION_ADMIN = `
  SELECT e.id, e.exact_text, e.title, e.status, e.factcheck_status, e.body_md,
         e.requests_count, e.opens_count, e.created_at, e.edited_at,
         e.parent_expansion_id,
         cl.id AS lesson_id, cl.position AS lesson_position, cl.title AS lesson_title,
         p.title AS parent_title, p.exact_text AS parent_exact_text
    FROM lesson_expansions e
    JOIN course_lessons cl ON cl.id = COALESCE(e.lesson_id,
      (SELECT root.lesson_id FROM lesson_expansions root WHERE root.id = e.parent_expansion_id))
    LEFT JOIN lesson_expansions p ON p.id = e.parent_expansion_id`;

// GET /courses/:id/suggestions?status=pending — рекомендации курса
router.get('/courses/:id/suggestions', h(async (req, res) => {
  if (!isEducationMatchEnabled()) return fail(res, 404, 'Not found');
  const courseId = req.params.id;
  const courseR = await query(`SELECT 1 FROM courses WHERE id = $1`, [courseId]);
  if (courseR.rows.length === 0) return fail(res, 404, 'Курс не найден');

  const status = String(req.query.status || 'pending');
  if (!['pending', 'attached', 'dismissed'].includes(status)) {
    return fail(res, 400, "status — только 'pending' | 'attached' | 'dismissed'");
  }
  // score DESC NULLS LAST, created_at DESC (NULLS LAST кросс-диалектно через
  // предикат — SQLite sql.js поддерживает NULLS LAST не всякий)
  const rows = await query(
    `SELECT s.id, s.news_id, s.score, s.reason, s.source, s.status, s.created_at,
            n.title_ru, n.published_at, n.source AS news_source, n.slug AS news_slug
     FROM course_match_suggestions s
     JOIN news n ON n.id = s.news_id
     WHERE s.course_id = $1 AND s.status = $2
     ORDER BY (s.score IS NULL) ASC, s.score DESC, s.created_at DESC`,
    [courseId, status],
  );
  // Контракт фронта (SuggestionsPanel, types.ts MatchSuggestion): news — вложенный
  // объект, source — источник МЭТЧА (tag|embedding|both), а не источник новости.
  res.json(rows.rows.map((r: any) => ({
    id: r.id,
    news: {
      id: r.news_id,
      slug: r.news_slug,
      title: r.title_ru,
      published_at: r.published_at,
      source: r.news_source,
    },
    score: r.score === null ? null : Number(r.score),
    reason: r.reason,
    source: r.source,
    status: r.status,
    created_at: r.created_at,
  })));
}));

// POST /suggestions/:id/attach — прикрепить рекомендованную новость (в транзакции:
// news_course_links + status='attached'). Идемпотентно при повторном attach.
router.post('/suggestions/:id/attach', h(async (req, res) => {
  if (!isEducationMatchEnabled()) return fail(res, 404, 'Not found');
  const adminId = req.user!.userId;
  const suggestionId = req.params.id;

  const sR = await query(
    `SELECT * FROM course_match_suggestions WHERE id = $1`, [suggestionId],
  );
  if (sR.rows.length === 0) return fail(res, 404, 'Рекомендация не найдена');
  const suggestion = sR.rows[0];
  if (suggestion.status === 'attached') {
    return res.json({ ok: true, already_attached: true });
  }
  if (suggestion.status === 'dismissed') {
    return fail(res, 409, 'Рекомендация отклонена — повторный мэтчинг её не вернёт');
  }

  const attach = async () => {
    const maxPos = await query(
      `SELECT COALESCE(MAX(position), 0) AS mp FROM news_course_links WHERE course_id = $1`,
      [suggestion.course_id],
    );
    await query(
      `INSERT INTO news_course_links (news_id, course_id, position)
       VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [suggestion.news_id, suggestion.course_id, Number(maxPos.rows[0].mp) + 1],
    );
    await query(
      `UPDATE course_match_suggestions
         SET status = 'attached', decided_by = $1, decided_at = ${nowSql()}
       WHERE id = $2`,
      [adminId, suggestionId],
    );
  };

  if (pool) {
    // PG: транзакция (одно соединение = одна транзакция), паттерн reorder
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await attach();
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  } else {
    // SQLite (pool=null): последовательные запросы; окно гонки принято
    await attach();
  }

  invalidateEducationCache(); // «Курс в новостях» обновляется без TTL-ожидания
  logUserEvent(adminId, 'education.match_attached', { suggestion_id: suggestionId, course_id: suggestion.course_id, news_id: suggestion.news_id });
  res.json({ ok: true, status: 'attached' });
}));

// POST /suggestions/:id/dismiss — отклонить рекомендацию. Прикреплённую новость
// НЕ открепляем (для открепления — DELETE news-links, ТЗ-101).
router.post('/suggestions/:id/dismiss', h(async (req, res) => {
  if (!isEducationMatchEnabled()) return fail(res, 404, 'Not found');
  const adminId = req.user!.userId;
  const suggestionId = req.params.id;

  const sR = await query(
    `SELECT * FROM course_match_suggestions WHERE id = $1`, [suggestionId],
  );
  if (sR.rows.length === 0) return fail(res, 404, 'Рекомендация не найдена');
  const suggestion = sR.rows[0];
  if (suggestion.status === 'attached') {
    return fail(res, 409, 'Новость уже прикреплена — открепление через news-links');
  }
  if (suggestion.status === 'dismissed') {
    return res.json({ ok: true, already_dismissed: true }); // идемпотентно
  }
  await query(
    `UPDATE course_match_suggestions
       SET status = 'dismissed', decided_by = $1, decided_at = ${nowSql()}
     WHERE id = $2`,
    [adminId, suggestionId],
  );
  logUserEvent(adminId, 'education.match_dismissed', { suggestion_id: suggestionId, course_id: suggestion.course_id, news_id: suggestion.news_id });
  res.json({ ok: true, status: 'dismissed' });
}));

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-103 v2, Задача 7 — админский events-preview: мэтчинг курса к событиям
// календаря по тегам (для черновиков тоже — редактор проверяет до публикации).
// 404 при выключенном EDUCATION_MATCH_ENABLED.
// ═══════════════════════════════════════════════════════════════════════════

// GET /courses/:id/events-preview?days=14
router.get('/courses/:id/events-preview', h(async (req, res) => {
  if (!isEducationMatchEnabled()) return fail(res, 404, 'Not found');
  const courseR = await query(
    `SELECT id FROM courses WHERE id = $1 AND deleted_at IS NULL`, [req.params.id],
  );
  if (courseR.rows.length === 0) return fail(res, 404, 'Курс не найден');

  let days = parseInt(String(req.query.days || '14'), 10);
  if (!Number.isInteger(days) || days < 1 || days > 90) days = 14;

  const tags = await courseTagIds(req.params.id);
  if (tags.length === 0) {
    return res.json({ events: [], warning: 'no_tags' });
  }
  const events = await matchEventsToCourse(tags, days);
  res.json({ events });
}));

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-105 v2 — Программы (плейлисты курсов): админский контур.
// Таблицы: course_paths / course_path_items / course_path_enrollments
// (PG-миграция lms_v7_paths.sql; эндпоинт /migrate-lms-paths).
// Любая мутация → invalidateEducationCache() (ключ education:paths, TTL 5 мин).
// ═══════════════════════════════════════════════════════════════════════════

/** Слаг программы: транслит(title) + '-' + uuid8; коллизии → -2, -3. */
async function generatePathSlug(title: string): Promise<string> {
  const base = slugify(title, crypto.randomUUID());
  let slug = base;
  let n = 2;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const r = await query(`SELECT 1 FROM course_paths WHERE slug = $1`, [slug]);
    if (r.rows.length === 0) return slug;
    slug = `${base}-${n++}`;
  }
}

// GET /paths — таблица программ: любой статус, не удалённые.
router.get('/paths', h(async (_req, res) => {
  const rows = await query(
    `SELECT p.id, p.slug, p.title, p.status, p.cover_url, p.created_at,
       (SELECT COUNT(*) FROM course_path_items i
          JOIN courses c ON c.id = i.course_id AND c.deleted_at IS NULL
         WHERE i.path_id = p.id) AS courses_count,
       (SELECT COUNT(*) FROM course_path_enrollments cpe WHERE cpe.path_id = p.id) AS enrollments_count
     FROM course_paths p
     WHERE p.deleted_at IS NULL
     ORDER BY p.created_at DESC`,
  );
  res.json(rows.rows.map((r: any) => ({
    id: r.id,
    slug: r.slug,
    title: r.title,
    status: r.status,
    cover_url: r.cover_url,
    courses_count: Number(r.courses_count),
    enrollments_count: Number(r.enrollments_count),
    created_at: r.created_at,
  })));
}));

// POST /paths — черновик программы. title обязателен; description опционально.
router.post('/paths', h(async (req, res) => {
  const adminId = req.user!.userId;
  const title = String(req.body?.title || '').trim();
  if (!title) return fail(res, 400, 'title обязателен');
  const description = String(req.body?.description ?? '');
  const id = crypto.randomUUID();
  const slug = await generatePathSlug(title);
  await query(
    `INSERT INTO course_paths (id, title, slug, description, status, created_by)
     VALUES ($1, $2, $3, $4, 'draft', $5)`,
    [id, title, slug, description, adminId],
  );
  invalidateEducationCache();
  logUserEvent(adminId, 'education.path_created', { path_id: id });
  res.status(201).json({ id, slug, status: 'draft' });
}));

// GET /paths/:id — мета + items по position. Soft-deleted курсы — removed: true.
router.get('/paths/:id', h(async (req, res) => {
  const pathR = await query(
    `SELECT id, title, slug, description, cover_url, status, created_at, updated_at
     FROM course_paths WHERE id = $1 AND deleted_at IS NULL`,
    [req.params.id],
  );
  if (pathR.rows.length === 0) return fail(res, 404, 'Программа не найдена');
  const p = pathR.rows[0];
  const itemsR = await query(
    `SELECT i.course_id, i.position, c.title, c.slug, c.status, c.price, c.deleted_at
     FROM course_path_items i
     JOIN courses c ON c.id = i.course_id
     WHERE i.path_id = $1
     ORDER BY i.position ASC`,
    [p.id],
  );
  res.json({
    id: p.id,
    title: p.title,
    slug: p.slug,
    description: p.description,
    cover_url: p.cover_url,
    status: p.status,
    created_at: p.created_at,
    updated_at: p.updated_at,
    items: itemsR.rows.map((r: any) => ({
      course_id: r.course_id,
      position: Number(r.position),
      title: r.title,
      slug: r.slug,
      status: r.status,
      price: Number(r.price),
      removed: !!r.deleted_at, // курс снят (soft-deleted) — PUT без него
    })),
  });
}));

// PUT /paths/:id — поля + course_ids: полная замена списка курсов.
// Валидация: ≥2 курса, без дублей, все id существуют и не удалены.
// position переписывается 1..N в порядке course_ids.
router.put('/paths/:id', h(async (req, res) => {
  const adminId = req.user!.userId;
  const pathR = await query(
    `SELECT id, status FROM course_paths WHERE id = $1 AND deleted_at IS NULL`,
    [req.params.id],
  );
  if (pathR.rows.length === 0) return fail(res, 404, 'Программа не найдена');

  const title = req.body?.title !== undefined ? String(req.body.title).trim() : null;
  if (title !== null && !title) return fail(res, 400, 'title не может быть пустым');
  const description = req.body?.description !== undefined ? String(req.body.description) : null;

  let courseIds: string[] | null = null;
  if (req.body?.course_ids !== undefined) {
    if (!Array.isArray(req.body.course_ids)) return fail(res, 400, 'course_ids должен быть массивом');
    courseIds = (req.body.course_ids as unknown[]).map((c) => String(c));
    if (courseIds.length < 2) return fail(res, 400, 'В программе минимум 2 курса');
    if (new Set(courseIds).size !== courseIds.length) return fail(res, 400, 'Дубли курсов в course_ids');
    const existing = await query(`SELECT id FROM courses WHERE deleted_at IS NULL`);
    const existingSet = new Set(existing.rows.map((r: any) => r.id));
    const missing = courseIds.filter((id) => !existingSet.has(id));
    if (missing.length > 0) return fail(res, 400, `Несуществующие или удалённые курсы: ${missing.join(', ')}`);
  }

  if (title !== null || description !== null) {
    await query(
      `UPDATE course_paths
       SET title = COALESCE($1, title),
           description = COALESCE($2, description),
           updated_at = ${nowSql()}
       WHERE id = $3`,
      [title, description, req.params.id],
    );
  }

  if (courseIds) {
    // Полная замена: сносим старые, пишем 1..N (паттерн позиций уроков/категорий)
    await query(`DELETE FROM course_path_items WHERE path_id = $1`, [req.params.id]);
    for (let i = 0; i < courseIds.length; i++) {
      await query(
        `INSERT INTO course_path_items (path_id, course_id, position) VALUES ($1, $2, $3)`,
        [req.params.id, courseIds[i], i + 1],
      );
    }
    await query(`UPDATE course_paths SET updated_at = ${nowSql()} WHERE id = $1`, [req.params.id]);
  }

  invalidateEducationCache();
  logUserEvent(adminId, 'education.path_updated', { path_id: req.params.id });
  res.json({ ok: true });
}));

// DELETE /paths/:id — soft-delete программы (записи каскадом с FK CASCADE).
router.delete('/paths/:id', h(async (req, res) => {
  const adminId = req.user!.userId;
  const pathR = await query(
    `SELECT id FROM course_paths WHERE id = $1 AND deleted_at IS NULL`,
    [req.params.id],
  );
  if (pathR.rows.length === 0) return fail(res, 404, 'Программа не найдена');
  await query(
    `UPDATE course_paths SET deleted_at = ${nowSql()}, updated_at = ${nowSql()} WHERE id = $1`,
    [req.params.id],
  );
  invalidateEducationCache();
  logUserEvent(adminId, 'education.path_deleted', { path_id: req.params.id });
  res.status(204).end();
}));

// POST /paths/:id/publish — публикация. Требование: ≥2 живых курса (422).
router.post('/paths/:id/publish', h(async (req, res) => {
  const adminId = req.user!.userId;
  const pathR = await query(
    `SELECT id, status FROM course_paths WHERE id = $1 AND deleted_at IS NULL`,
    [req.params.id],
  );
  if (pathR.rows.length === 0) return fail(res, 404, 'Программа не найдена');
  const alive = await query(
    `SELECT COUNT(*) AS n FROM course_path_items i
       JOIN courses c ON c.id = i.course_id AND c.deleted_at IS NULL
      WHERE i.path_id = $1`,
    [req.params.id],
  );
  if (Number(alive.rows[0].n) < 2) {
    return fail(res, 422, 'Публикация требует минимум 2 живых (не удалённых) курса');
  }
  await query(
    `UPDATE course_paths SET status = 'published', updated_at = ${nowSql()} WHERE id = $1`,
    [req.params.id],
  );
  invalidateEducationCache();
  logUserEvent(adminId, 'education.path_published', { path_id: req.params.id });
  res.json({ ok: true, status: 'published' });
}));

// POST /paths/:id/archive — витрина исключает, записанные видят (с пометкой).
router.post('/paths/:id/archive', h(async (req, res) => {
  const adminId = req.user!.userId;
  const pathR = await query(
    `SELECT id FROM course_paths WHERE id = $1 AND deleted_at IS NULL`,
    [req.params.id],
  );
  if (pathR.rows.length === 0) return fail(res, 404, 'Программа не найдена');
  await query(
    `UPDATE course_paths SET status = 'archived', updated_at = ${nowSql()} WHERE id = $1`,
    [req.params.id],
  );
  invalidateEducationCache();
  logUserEvent(adminId, 'education.path_archived', { path_id: req.params.id });
  res.json({ ok: true, status: 'archived' });
}));

// GET /courses-search?q= — комбобокс «Добавить курс» в редакторе программы.
// ТЗ-168: пустой q отдаёт ВСЕ живые курсы по алфавиту (дроплист по фокусу),
// непустой — фильтр уже с 1 символа. Образец: users-search
// (пост-фильтрация в SQLite, ILIKE в PG).
router.get('/courses-search', h(async (req, res) => {
  const q = String(req.query.q || '').trim();
  const mapRow = (r: any) => ({
    id: r.id, title: r.title, status: r.status, price: Number(r.price),
  });

  if (!q) {
    // Полный список: title ASC, лимит 200 с запасом; при обрезке отвечаем
    // {items, total} — фронт покажет «показаны первые 200».
    let rows = USE_SQLITE
      ? (await query(
          `SELECT id, title, status, price FROM courses WHERE deleted_at IS NULL`, [],
        )).rows
      : (await query(
          `SELECT id, title, status, price FROM courses
           WHERE deleted_at IS NULL ORDER BY title ASC LIMIT 200`, [],
        )).rows;
    rows = rows.slice().sort((a: any, b: any) =>
      String(a.title).localeCompare(String(b.title), 'ru'));
    const total = USE_SQLITE
      ? rows.length
      : rows.length === 200
        ? (await query(
            `SELECT count(*)::int AS n FROM courses WHERE deleted_at IS NULL`, [],
          )).rows[0].n
        : rows.length;
    const items = rows.slice(0, 200).map(mapRow);
    return total > 200 ? res.json({ items, total }) : res.json(items);
  }

  const rows = USE_SQLITE
    ? await query(
        `SELECT id, title, status, price FROM courses WHERE deleted_at IS NULL`, [],
      )
    : await query(
        `SELECT id, title, status, price FROM courses
         WHERE deleted_at IS NULL AND title ILIKE $1
         ORDER BY title ASC LIMIT 10`,
        [`%${escapeLike(q)}%`],
      );
  const list = USE_SQLITE
    ? rows.rows
        .slice()
        .sort((a: any, b: any) => String(a.title).localeCompare(String(b.title), 'ru'))
        .filter((c: any) => matchesQuery(c.title, q))
        .slice(0, 10)
    : rows.rows;
  res.json(list.map(mapRow));
}));

// POST /paths/:id/enroll-user — запись пользователя админом: программа +
// массовый admin_grant на ВСЕ курсы программы (включая платные и скрытые).
// Идемпотентно (проверка существующих записей, INSERT без дублей).
router.post('/paths/:id/enroll-user', h(async (req, res) => {
  const adminId = req.user!.userId;
  const userId = req.body?.user_id ? String(req.body.user_id) : '';
  if (!userId) return fail(res, 400, 'user_id обязателен');

  const pathR = await query(
    `SELECT id FROM course_paths WHERE id = $1 AND deleted_at IS NULL`,
    [req.params.id],
  );
  if (pathR.rows.length === 0) return fail(res, 404, 'Программа не найдена');

  const userR = await query(`SELECT is_blocked FROM users WHERE id = $1`, [userId]);
  if (userR.rows.length === 0) return fail(res, 404, 'Пользователь не найден');
  if (boolDb(userR.rows[0].is_blocked)) {
    return fail(res, 422, 'Пользователь заблокирован — запись невозможна');
  }

  const alreadyPath = await query(
    `SELECT 1 FROM course_path_enrollments WHERE path_id = $1 AND user_id = $2`,
    [req.params.id, userId],
  );
  if (alreadyPath.rows.length === 0) {
    await query(
      `INSERT INTO course_path_enrollments (path_id, user_id) VALUES ($1, $2)`,
      [req.params.id, userId],
    );
  }

  const coursesR = await query(
    `SELECT c.id FROM course_path_items i
       JOIN courses c ON c.id = i.course_id AND c.deleted_at IS NULL
      WHERE i.path_id = $1
      ORDER BY i.position ASC`,
    [req.params.id],
  );
  const enrolledR = await query(
    `SELECT course_id FROM course_enrollments WHERE user_id = $1`,
    [userId],
  );
  const enrolledSet = new Set(enrolledR.rows.map((r: any) => r.course_id));
  let granted = 0;
  for (const course of coursesR.rows) {
    if (enrolledSet.has(course.id)) continue;
    await query(
      `INSERT INTO course_enrollments (id, user_id, course_id, source, payment_id)
       VALUES ($1, $2, $3, 'admin_grant', NULL)`,
      [crypto.randomUUID(), userId, course.id],
    );
    granted++;
  }
  logUserEvent(adminId, 'education.path_enroll_admin', {
    path_id: req.params.id, target_user_id: userId, granted_courses: granted,
  });
  res.status(201).json({ ok: true, already_enrolled: alreadyPath.rows.length > 0, granted_courses: granted });
}));

// POST /paths/:id/cover — обложка программы: тот же контур, что у курсов
// (magic bytes + EXIF strip, 5 МБ, putBuffer 'courses' + WebP q82, ТЗ-198).
router.post('/paths/:id/cover', uploadMw(coverUpload, 'file'), h(async (req, res) => {
  const adminId = req.user!.userId;
  const pathId = req.params.id;
  const pathR = await query(`SELECT cover_url FROM course_paths WHERE id = $1`, [pathId]);
  if (pathR.rows.length === 0) return fail(res, 404, 'Программа не найдена');

  if (!(await checkRateLimit(req, res, lmsUploadLimiter))) return; // 429 уже отправлен

  const file = (req as any).file as Express.Multer.File | undefined;
  if (!file || !file.buffer || file.buffer.length === 0) {
    return fail(res, 400, 'Файл не загружен (field: file)');
  }
  const ft = await fileType.fromBuffer(file.buffer);
  if (!ft || !COVER_MIMES.has(ft.mime)) {
    return fail(res, 415, 'Допустимы только jpg/png/webp');
  }
  // ТЗ-198: тот же пайплайн, что у обложек курсов — WebP ≤1920px q82.
  let derivatives: CoverDerivatives;
  try {
    derivatives = await compressCoverImage(file.buffer);
  } catch (err: any) {
    if (err instanceof CoverImageError) return fail(res, err.status, err.message);
    throw err;
  }
  let putRef: { relPath: string } | null = null;
  try {
    // ТЗ-205.1: парный uuid webp + og.jpg
    const uuid = crypto.randomUUID();
    const put = await putBuffer(derivatives.webp, 'courses', 'cover.webp', { relPath: `/media/courses/${uuid}.webp` });
    putRef = put;
    await putBuffer(derivatives.ogJpg, 'courses', 'cover.og.jpg', { relPath: `/media/courses/${uuid}.og.jpg` });
    const oldCover = pathR.rows[0].cover_url;
    await query(
      `UPDATE course_paths SET cover_url = $1, updated_at = ${nowSql()} WHERE id = $2`,
      [put.relPath, pathId],
    );
    if (oldCover && String(oldCover).startsWith('/media/')) {
      removeFile(String(oldCover)).catch((e: any) =>
        console.warn('[AdminEducation] old path cover removeFile failed:', e?.message));
      const oldOg = ogJpgPathFromCover(String(oldCover));
      if (oldOg) removeFile(oldOg).catch(() => {});
    }
    invalidateEducationCache();
    logUserEvent(adminId, 'education.path_updated', { path_id: pathId, field: 'cover' });
    res.json({ cover_url: put.relPath });
  } catch (err: any) {
    if (putRef) removeFile(putRef.relPath).catch(() => {});
    if (err instanceof StorageError) return fail(res, err.status, err.message);
    throw err;
  }
}));

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-199 — галерея файлов: листинг + привязки, удаление с защитой, корзина.
// Хранилище — driver.ts (listFiles/listTrash/restoreFile/purgeTrashFile);
// usage-скан — services/education/fileUsage.ts (чистая функция, тесты на SQLite).
// ═══════════════════════════════════════════════════════════════════════════

const FILES_PAGE_SIZE = 50;

router.get('/files', h(async (req, res) => {
  const kindParam = req.query.kind ? String(req.query.kind) : '';
  if (kindParam && !['courses', 'materials', 'ugc', 'content'].includes(kindParam)) {
    return fail(res, 400, "kind — только 'courses' | 'materials' | 'ugc' | 'content'");
  }
  const kindFilter: UploadKind | undefined = (kindParam || undefined) as UploadKind | undefined;
  const q = String(req.query.q || '').trim().toLowerCase();
  const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);

  const all = await listFiles(kindFilter);
  const filtered = q
    ? all.filter((f) => f.relPath.split('/').pop()!.toLowerCase().includes(q))
    : all;

  // usage-скан по всем отфильтрованным (сводная строка «не используются»),
  // на страницу отдаём usages только её файлов.
  const usageMap = await scanFileUsages(query, filtered.map((f) => f.relPath));
  const unused = filtered.filter((f) => !(usageMap.get(f.relPath)?.length)).length;
  const trash = await listTrash();

  const pages = Math.max(1, Math.ceil(filtered.length / FILES_PAGE_SIZE));
  const slice = filtered.slice((page - 1) * FILES_PAGE_SIZE, page * FILES_PAGE_SIZE);
  res.json({
    files: slice.map((f) => ({
      path: f.relPath,
      size: f.size,
      mtime: f.mtime.toISOString(),
      usages: usageMap.get(f.relPath) || [],
    })),
    total: filtered.length,
    page,
    pages,
    summary: {
      total: filtered.length,
      unused,
      bytes: filtered.reduce((s, f) => s + f.size, 0),
      trash: trash.length,
      by_kind: {
        courses: all.filter((f) => f.relPath.startsWith('/media/courses/')).length,
        content: all.filter((f) => f.relPath.startsWith('/media/content/')).length,
        materials: all.filter((f) => f.relPath.startsWith('/media/materials/')).length,
        ugc: all.filter((f) => f.relPath.startsWith('/media/ugc/')).length,
      },
    },
  });
}));

// DELETE /files?path=…&force=0|1 — используется и force≠1 → 409 {usages}.
router.delete('/files', h(async (req, res) => {
  const adminId = req.user!.userId;
  let relPath: string;
  try {
    relPath = normalizeMediaPath(req.query.path);
  } catch (err: any) {
    if (err instanceof StorageError) return fail(res, err.status, err.message);
    throw err;
  }
  const force = String(req.query.force || '0') === '1';

  const all = await listFiles();
  const file = all.find((f) => f.relPath === relPath);
  if (!file) return fail(res, 404, 'Файл не найден в хранилище');

  const usageMap = await scanFileUsages(query, [relPath]);
  const usages = usageMap.get(relPath) || [];
  if (usages.length > 0 && !force) {
    return res.status(409).json({
      error: `Файл используется в ${usages.length} местах`,
      usages,
    });
  }

  await removeFile(relPath);
  logUserEvent(adminId, 'education.file_deleted', {
    path: relPath, size: file.size, usages_count: usages.length,
  });
  res.json({ ok: true });
}));

// ТЗ-199: скачивание любого файла админом через авторизацию вместо signed URL.
// Публичные kind (courses/content) доступны и напрямую, а materials/ugg
// mediaGuard отдаёт только по подписи — здесь вместо подписи Bearer-токен.
router.get('/files/download', h(async (req, res) => {
  let relPath: string;
  try {
    relPath = normalizeMediaPath(req.query.path);
  } catch (err: any) {
    if (err instanceof StorageError) return fail(res, err.status, err.message);
    throw err;
  }
  try {
    const buf = await readFileBuffer(relPath);
    const name = relPath.split('/').pop()!;
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.setHeader('Content-Length', String(buf.length));
    res.end(buf);
  } catch (err: any) {
    if (err instanceof StorageError) return fail(res, err.status, err.message);
    throw err;
  }
}));

router.get('/files/trash', h(async (_req, res) => {
  const items = await listTrash();
  res.json({
    items: items.map((t) => ({
      trashName: t.trashName,
      originalRelPath: t.originalRelPath,
      size: t.size,
      mtime: t.mtime.toISOString(),
      deletedAt: t.deletedAt ? t.deletedAt.toISOString() : null,
      expiresAt: t.expiresAt ? t.expiresAt.toISOString() : null,
      daysLeft: t.expiresAt
        ? Math.max(0, Math.ceil((t.expiresAt.getTime() - Date.now()) / 86400000))
        : null,
    })),
  });
}));

// POST /files/trash/restore { path: <trashName> } — файл обратно на исходный
// relPath; запись в БД НЕ восстанавливается (предупреждение — на фронте,
// usages_count в ответе говорит, есть ли привязки после restore).
router.post('/files/trash/restore', h(async (req, res) => {
  const adminId = req.user!.userId;
  const trashName = String(req.body?.path || '');
  try {
    const { relPath } = await restoreFile(trashName);
    const usageMap = await scanFileUsages(query, [relPath]);
    const usages = usageMap.get(relPath) || [];
    logUserEvent(adminId, 'education.file_restored', { path: relPath, trash_name: trashName });
    res.json({ ok: true, path: relPath, usages_count: usages.length });
  } catch (err: any) {
    if (err instanceof StorageError) return fail(res, err.status, err.message);
    throw err;
  }
}));

// DELETE /files/trash?path=<trashName> — удалить навсегда (confirm-only на фронте).
router.delete('/files/trash', h(async (req, res) => {
  const adminId = req.user!.userId;
  const trashName = String(req.query.path || '');
  try {
    await purgeTrashFile(trashName);
  } catch (err: any) {
    if (err instanceof StorageError) return fail(res, err.status, err.message);
    throw err;
  }
  logUserEvent(adminId, 'education.file_purged', { trash_name: trashName });
  res.json({ ok: true });
}));

export default router;
