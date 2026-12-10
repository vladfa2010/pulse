/**
 * =============================================================================
 * PULSE — LMS: «Детальнее» — общий ИИ-слой раскрытия выделенного фрагмента (ТЗ-259)
 * =============================================================================
 *
 * Материал привязан к УРОКУ + фрагменту, не к юзеру (решение 1): дедуп по
 * нормализованному тексту (нижний регистр, \s+ → пробел, trim) в рамках урока.
 * Первый запросивший ждёт генерации, остальные видят мгновенно.
 *
 * Жизненный цикл: generating → (А: генерация LLM) → (Б: фактчек по
 * первоисточникам) → ready + completed_at; любая ошибка → failed + failed_at.
 * Повторная обработка failed — только по новому POST (квоту не тратит).
 *
 * LLM-провайдер — активный адаптер из _llm_settings (resolveActiveAdapter
 * внутри chat/webSearch — НЕ хардкодить). Учёт токенов — recordUsage внутри
 * chat/webSearch (ТЗ-253): сюда ТОЛЬКО task='lesson_expansion' передаём,
 * ручной recordUsage давал бы двойную запись.
 *
 * Воркер: поллинг 30 с, FOR UPDATE SKIP LOCKED (PG) / LIMIT 1 (SQLite),
 * CronLock 'lesson-expansions' — как у соседних кронов.
 */

import { query } from '../../config/db';
import { parseDbJson } from '../subscription';
import { chat, webSearch, withLlmRetry } from '../llm/client';
import { getEnabledSubscriptions } from '../notifications/subscriptions';
import { sendEmail } from '../email';
import { sendTelegramMessage } from '../telegram';
import { sendPushNotification } from '../push';

const USE_SQLITE = process.env.USE_SQLITE === 'true';
const TASK = 'lesson_expansion';
const POLL_MS = 30_000;
const MAX_BODY = 12_000;

// ─── Нормализация фрагмента (ключ дедупа, решение 1) ─────────────────────────

export function normalizeFragment(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

// ─── Маппинг в публичный DTO ─────────────────────────────────────────────────

export interface ExpansionPublic {
  id: string;
  exact_text: string;
  prefix: string | null;
  suffix: string | null;
  pos_hint: number | null;
  title: string;
  body_md: string;
  parent_expansion_id: string | null;
  depth: number;
  /** Корневой урок (у детей — через родителя; нужен фронту для шеринга). */
  lesson_id: string | null;
  status: 'generating' | 'ready' | 'failed' | 'hidden';
  factcheck_status: 'verified' | 'partial' | 'failed' | null;
  factcheck_refs: { url: string; title: string; verdict: 'supports' | 'refutes' | 'unclear' }[];
  requests_count: number;
  opens_count: number;
  edited_at: string | null;
  created_at: string;
  completed_at: string | null;
}

export function mapExpansion(r: any): ExpansionPublic {
  return {
    id: String(r.id),
    exact_text: String(r.exact_text),
    prefix: r.prefix ?? null,
    suffix: r.suffix ?? null,
    pos_hint: r.pos_hint != null ? Number(r.pos_hint) : null,
    title: String(r.title ?? ''),
    // body_md не перечислен в ТЗ среди полей GET, но без него модал материала
    // невозможен — отдаём (только для готовых; у generating пустой)
    body_md: r.status === 'ready' || r.status === 'hidden' ? String(r.body_md ?? '') : '',
    parent_expansion_id: r.parent_expansion_id ? String(r.parent_expansion_id) : null,
    depth: Number(r.depth) || 1,
    lesson_id: r.lesson_id ? String(r.lesson_id) : (r.root_lesson_id ? String(r.root_lesson_id) : null),
    status: r.status,
    factcheck_status: r.factcheck_status ?? null,
    factcheck_refs: (parseDbJson<any[]>(r.factcheck_refs) || [])
      .filter((x: any) => x && typeof x.url === 'string')
      .map((x: any) => ({
        url: String(x.url),
        title: String(x.title ?? x.url),
        verdict: ['supports', 'refutes', 'unclear'].includes(x.verdict) ? x.verdict : 'unclear',
      })),
    requests_count: Number(r.requests_count) || 0,
    opens_count: Number(r.opens_count) || 0,
    edited_at: r.edited_at ?? null,
    created_at: r.created_at,
    completed_at: r.completed_at ?? null,
  };
}

const SELECT_ROW = `SELECT id, lesson_id, parent_expansion_id, depth, dedup_key, fragment_hash, exact_text, prefix, suffix, pos_hint,
       (SELECT root.lesson_id FROM lesson_expansions root WHERE root.id = lesson_expansions.parent_expansion_id) AS root_lesson_id,
       title, body_md, status, factcheck_refs, factcheck_status, requested_by,
       requests_count, opens_count, edited_by, edited_at, created_at, completed_at, failed_at
  FROM lesson_expansions`;

export async function findExpansionByHash(dedupKey: string, fragmentHash: string): Promise<any | null> {
  const r = await query(
    `${SELECT_ROW} WHERE dedup_key = $1 AND fragment_hash = $2 AND deleted_at IS NULL`,
    [dedupKey, fragmentHash],
  );
  return r.rows[0] ?? null;
}

export async function getExpansionById(id: string): Promise<any | null> {
  const r = await query(`${SELECT_ROW} WHERE id = $1 AND deleted_at IS NULL`, [id]);
  return r.rows[0] ?? null;
}

/** Список для ученика: плоско — корни (лимит 20 по opens_count) + ВСЕ дети
 *  этих корней (в лимит не входят, ТЗ-264). hidden не отдаём, generating —
 *  всем (решение 9), гостю — только ready (критерий 8). */
export async function listLessonExpansions(lessonId: string, guest: boolean): Promise<ExpansionPublic[]> {
  const vis = guest ? `status = 'ready'` : `status IN ('ready','generating')`;
  const roots = await query(
    `${SELECT_ROW} WHERE lesson_id = $1 AND deleted_at IS NULL AND status <> 'hidden' AND ${vis}
     ORDER BY opens_count DESC, created_at ASC LIMIT 20`,
    [lessonId],
  );
  if (roots.rows.length === 0) return [];
  const ids = roots.rows.map((x: any) => String(x.id));
  const ph = ids.map((_, i) => `$${i + 1}`).join(',');
  const children = await query(
    `${SELECT_ROW} WHERE parent_expansion_id IN (${ph}) AND deleted_at IS NULL AND status <> 'hidden' AND ${vis}
     ORDER BY created_at ASC`,
    ids,
  );
  return [...roots.rows, ...children.rows].map(mapExpansion);
}

/** Free-квота: запись generating/ready за последние сутки тратит дневной
 *  запрос. failed не тратит (решение 4). Скользящие 24 ч — прецедент
 *  lesson_shares (education.ts:1118); hidden (deleted_at) не считаем. */
export async function hasActiveExpansionRequest(userId: string): Promise<boolean> {
  const timeExpr = USE_SQLITE ? "datetime('now','-24 hours')" : "NOW() - INTERVAL '24 hours'";
  const r = await query(
    `SELECT 1 FROM lesson_expansions
      WHERE requested_by = $1 AND status IN ('generating','ready')
        AND deleted_at IS NULL
        AND created_at > ${timeExpr}
      LIMIT 1`,
    [userId],
  );
  return r.rows.length > 0;
}

export async function createExpansion(args: {
  lessonId: string | null;
  parentExpansionId?: string | null;
  depth?: number;
  dedupKey: string;
  fragmentHash: string;
  exactText: string;
  prefix: string | null;
  suffix: string | null;
  posHint: number | null;
  requestedBy: string;
}): Promise<string> {
  const idR = await query(
    `INSERT INTO lesson_expansions (lesson_id, parent_expansion_id, depth, dedup_key, fragment_hash, exact_text, prefix, suffix, pos_hint, requested_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
    [args.lessonId, args.parentExpansionId ?? null, args.depth ?? 1, args.dedupKey,
     args.fragmentHash, args.exactText, args.prefix, args.suffix, args.posHint, args.requestedBy],
  );
  return String(idR.rows[0].id);
}

export function bumpRequestsCount(id: string): void {
  query(`UPDATE lesson_expansions SET requests_count = requests_count + 1 WHERE id = $1`, [id])
    .catch(() => undefined);
}

/** failed → generating заново (квота не тратится — запись не новая). */
export async function requeueFailedExpansion(id: string): Promise<void> {
  await query(
    `UPDATE lesson_expansions SET status = 'generating', failed_at = NULL WHERE id = $1`,
    [id],
  );
}

// ─── Антиспам open-трекинга: один юзер — не чаще раза в минуту (дедуп в памяти)

const lastOpenByUser = new Map<string, number>();

export function canTrackOpen(userId: string, expansionId: string): boolean {
  const key = `${userId}:${expansionId}`;
  const now = Date.now();
  const last = lastOpenByUser.get(key) ?? 0;
  if (now - last < 60_000) return false;
  lastOpenByUser.set(key, now);
  if (lastOpenByUser.size > 5000) {
    // страховка от разрастания: чистим записи старше 10 минут
    for (const [k, t] of lastOpenByUser) if (now - t > 600_000) lastOpenByUser.delete(k);
  }
  return true;
}

export function trackExpansionOpen(id: string): void {
  query(`UPDATE lesson_expansions SET opens_count = opens_count + 1 WHERE id = $1`, [id])
    .catch(() => undefined);
}

// ─── Воркер: генерация (этап А) + фактчек (этап Б) ───────────────────────────

export async function getNextGeneratingExpansion(): Promise<any | null> {
  const lock = USE_SQLITE ? '' : 'FOR UPDATE SKIP LOCKED';
  const r = await query(
    `${SELECT_ROW} WHERE status = 'generating' AND deleted_at IS NULL
     ORDER BY created_at ASC LIMIT 1 ${lock}`,
    [],
  );
  return r.rows[0] ?? null;
}

const SYSTEM_PROMPT = `Ты — агент-исследователь образовательной платформы PULSE. Ты пишешь мини-уроки, раскрывающие отдельный фрагмент урока курса. Пишешь простым языком, строго по фактам, без воды и без советов «обратитесь к консультанту». Каждое проверяемое утверждение снабжаешь ссылкой на источник в формате [n]. Не даёшь инвестиционных рекомендаций: никаких советов купить/продать конкретные инструменты. Отвечаешь строго валидным JSON.`;

function buildUserPrompt(args: { courseTitle: string; courseDescription: string; lessonTitle: string; today: string; lessonText: string; fragment: string }): string {
  return [
    `Курс: ${args.courseTitle}`,
    `Урок: ${args.lessonTitle}`,
    `Сегодня: ${args.today}`,
    `Описание курса: ${(args.courseDescription || '').slice(0, 500)}`,
    '',
    'Текст урока (фрагмент):',
    args.lessonText.slice(0, 4000),
    '',
    `Выделенный фрагмент: «${args.fragment}»`,
    '',
    'Напиши мини-урок на 300–600 слов, раскрывающий именно этот фрагмент.',
    'Требования:',
    '- заголовок title — вопрос «что/как/почему» по фрагменту;',
    '- body_md — markdown: определения, механика, пример с цифрами, где уместно;',
    '- каждое проверяемое утверждение снабди ссылкой на источник [n];',
    '- в конце body_md раздел «## Источники» со списком [n] {title} — {url};',
    '- без воды, без советов обратиться к консультанту;',
    '- после раздела «## Источники» последней строкой body_md: «Материал не является инвестиционной рекомендацией.»',
    '',
    'Ответь строго JSON: {"title": "…", "body_md": "…", "sources": [{"url": "https://…", "title": "…"}]}',
  ].join('\n');
}

interface ParsedExpansion {
  title: string;
  body_md: string;
  sources: { url: string; title: string }[];
}

// ТЗ-267 Задача 2: пустое/короткое тело — невалидный ответ (материал 300–600 слов,
// реально всегда длиннее 200 символов; иначе воркер шёл бы в ready с пустым телом)
const MIN_BODY_LEN = 200;

/** Парсинг ответа LLM. Экспортировано для standalone-теста (ТЗ-267). */
export function parseExpansionJson(raw: string): ParsedExpansion | null {
  const text = raw.trim().replace(/^```(json)?/i, '').replace(/```$/i, '').trim();
  try {
    const j = JSON.parse(text);
    if (typeof j?.title !== 'string' || typeof j?.body_md !== 'string') return null;
    if (j.body_md.trim().length < MIN_BODY_LEN) return null;
    const sources = Array.isArray(j.sources)
      ? j.sources
          .filter((s: any) => s && typeof s.url === 'string' && /^https:\/\//.test(s.url))
          .map((s: any) => ({ url: String(s.url), title: String(s.title ?? s.url) }))
      : [];
    return { title: j.title.trim().slice(0, 300), body_md: j.body_md.trim().slice(0, MAX_BODY), sources };
  } catch {
    return null;
  }
}

async function generateExpansion(row: any): Promise<ParsedExpansion> {
  // ТЗ-264 фикс ревью (Д-3): у детей lesson_id NULL — корневой урок через родителя
  const lessonR = await query(
    `SELECT COALESCE(lesson_id, (SELECT root.lesson_id FROM lesson_expansions root
                                   WHERE root.id = lesson_expansions.parent_expansion_id)) AS lesson_id
       FROM lesson_expansions WHERE id = $1`,
    [row.id],
  );
  const ctxR = await query(
    `SELECT cl.title AS lesson_title, cl.text_content,
            c.title AS course_title, c.description AS course_description
       FROM course_lessons cl JOIN courses c ON c.id = cl.course_id
      WHERE cl.id = $1`,
    [lessonR.rows[0]?.lesson_id ?? row.lesson_id],
  );
  const ctx = ctxR.rows[0] || {};
  const plainText = String(ctx.text_content ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  // ТЗ-267 Задача 3: дата (Europe/Moscow, ДД.ММ.ГГГГ) и название урока в промпт —
  // контекст «когда» и «где» для LLM (потеряно при вливе ТЗ-264)
  const { getMskDateString } = await import('../calendar');
  const today = (await getMskDateString()).split('-').reverse().join('.');
  const prompt = buildUserPrompt({
    courseTitle: String(ctx.course_title ?? ''),
    courseDescription: String(ctx.course_description ?? ''),
    lessonTitle: String(ctx.lesson_title ?? ''),
    today,
    lessonText: plainText,
    fragment: String(row.exact_text),
  });

  // Один retry на невалидный JSON (withLlmRetry — паттерн соседних задач)
  let parsed: ParsedExpansion | null = null;
  for (let attempt = 1; attempt <= 2 && !parsed; attempt++) {
    const res = await chat({
      task: TASK,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: attempt === 1 ? prompt : `${prompt}\n\n(В прошлый раз ответ был не валидным JSON. Ответь строго JSON.)` },
      ],
      json: true,
      maxTokens: 4000,
      temperature: 0.4,
    });
    parsed = parseExpansionJson(res.content ?? '');
  }
  if (!parsed) throw new Error('invalid JSON from LLM after retry');
  return parsed;
}

type Verdict = 'supports' | 'refutes' | 'unclear';

async function factcheckSource(fragment: string, source: { url: string; title: string }): Promise<Verdict> {
  const domain = (() => { try { return new URL(source.url).hostname.replace(/^www\./, ''); } catch { return ''; } })();
  const keyPhrase = source.title.split(/[—–-]/)[0]?.trim().slice(0, 80) || source.title.slice(0, 80);
  const query = `${fragment.slice(0, 120)} ${keyPhrase}`;
  let results: { title: string; url: string; snippet?: string }[] = [];
  try {
    results = await withLlmRetry(
      () => webSearch({ query, count: 5, task: TASK }),
      'expansion-factsearch',
    ) as any[];
  } catch {
    return 'unclear';
  }
  const found = results.some((r: any) => {
    try { return String(r.url).includes(domain); } catch { return false; }
  });
  if (!found) return 'unclear';
  // Сверка содержимого не скачиваем (v1) — по title+snippet из выдачи
  const snippets = results.slice(0, 5).map((r: any, i: number) => `${i + 1}. ${r.title}\n${r.snippet ?? ''}`).join('\n');
  try {
    const verdict = await withLlmRetry(
      () =>
        chat({
          task: TASK,
          messages: [
            {
              role: 'user',
              content: [
                `Утверждение из урока: «${fragment.slice(0, 500)}»`,
                `Источник: ${source.title} (${source.url})`,
                'Фрагменты поисковой выдачи:',
                snippets,
                '',
                'Ответь строго JSON: {"verdict": "supports|refutes|unclear"} — подтверждает ли выдача утверждение из урока.',
              ].join('\n'),
            },
          ],
          json: true,
          maxTokens: 60,
          temperature: 0,
        }),
      'expansion-factcheck',
    );
    const m = /"(supports|refutes|unclear)"/.exec(verdict.content ?? '');
    const v = m?.[1];
    return v === 'supports' || v === 'refutes' ? v : 'unclear';
  } catch {
    return 'unclear';
  }
}

async function markFailed(id: string, err: any): Promise<void> {
  console.error(`[expansions] job ${id} failed: ${err?.message ?? err}`);
  // Гард deleted_at: материал мог быть каскадно удалён из редактора урока
  // посреди обработки — тогда не воскрешаем запись.
  await query(
    `UPDATE lesson_expansions SET status = 'failed', failed_at = ${USE_SQLITE ? "datetime('now')" : 'NOW()'}
      WHERE id = $1 AND deleted_at IS NULL`,
    [id],
  );
}

async function markReady(id: string, parsed: ParsedExpansion, refs: { url: string; title: string; verdict: Verdict }[]): Promise<boolean> {
  const supports = refs.filter(r => r.verdict === 'supports').length;
  const unclear = refs.filter(r => r.verdict !== 'supports').length;
  const factcheckStatus = refs.length === 0 ? 'failed' : unclear === 0 ? 'verified' : supports > 0 ? 'partial' : 'failed';
  const r = await query(
    `UPDATE lesson_expansions
        SET status = 'ready', title = $2, body_md = $3, factcheck_refs = $4,
            factcheck_status = $5, completed_at = ${USE_SQLITE ? "datetime('now')" : 'NOW()'}
      WHERE id = $1 AND deleted_at IS NULL`,
    [id, parsed.title, parsed.body_md, JSON.stringify(refs), factcheckStatus],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function processExpansion(row: any): Promise<void> {
  const id = String(row.id);
  try {
    const parsed = await generateExpansion(row);
    // Этап Б: фактчек каждого источника (решение 2 — полный, не мнение LLM)
    const refs: { url: string; title: string; verdict: Verdict }[] = [];
    for (const src of parsed.sources.slice(0, 6)) {
      const verdict = await factcheckSource(String(row.exact_text), src);
      refs.push({ url: src.url, title: src.title, verdict });
    }
    const published = await markReady(id, parsed, refs);
    // Уведомления — только если материал реально опубликован (не удалён mid-flight)
    if (published) {
      await notifyExpansionReady(id).catch((e) => console.warn(`[expansions] notify failed: ${e?.message}`));
    }
  } catch (err: any) {
    await markFailed(id, err);
  }
}

/** Цикл воркера: бесконечный поллинг 30 с, CronLock. Запускается из index.ts.
 *  CronLock берём лениво из cron.ts — прямой импорт дал бы цикл
 *  (cron.ts регистрирует этот воркер). */
export async function expansionsWorkerLoop(isShuttingDown?: () => boolean): Promise<void> {
  const { acquireCronLock, releaseCronLock } = await import('../cron');
  for (;;) {
    if (isShuttingDown?.()) return;
    const acquired = await acquireCronLock('lesson-expansions-worker').catch(() => false);
    if (!acquired) {
      await new Promise(r => setTimeout(r, POLL_MS));
      continue;
    }
    try {
      const row = await getNextGeneratingExpansion().catch(() => null);
      if (row) await processExpansion(row);
    } finally {
      await releaseCronLock('lesson-expansions-worker').catch(() => undefined);
    }
    await new Promise(r => setTimeout(r, POLL_MS));
  }
}

// ─── Админ-контур (Задача 6) ─────────────────────────────────────────────────

/** Плейн-текст из HTML text_content — как collectText фронта: снятие тегов,
 *  декодирование базовых сущностей, схлопывание пробелов. */
function stripHtmlToPlain(html: string): string {
  return String(html ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** Решение 7: удалённый из текста урока фрагмент = hard delete материала
 *  (с жалобами, FK cascade). Возвращает число удалённых. */
export async function cascadeDeleteMissingExpansions(lessonId: string, newTextContent: string): Promise<number> {
  const plain = stripHtmlToPlain(newTextContent);
  const r = await query(
    `SELECT id, exact_text FROM lesson_expansions WHERE lesson_id = $1 AND deleted_at IS NULL`,
    [lessonId],
  );
  let removed = 0;
  for (const row of r.rows) {
    if (!plain.includes(String(row.exact_text))) {
      await query(`DELETE FROM lesson_expansions WHERE id = $1`, [row.id]);
      removed++;
      console.log(`[expansions] cascade delete ${row.id} (fragment not found in lesson text)`);
    }
  }
  return removed;
}

/** ТЗ-264 (решение 5): правка body_md родителя — дети, чей exact_text не
 *  встречается в plain-тексте нового тела, hard delete. Лог по образцу
 *  каскада урока. */
export async function cascadeDeleteMissingChildExpansions(parentId: string, newBodyMd: string): Promise<number> {
  const plain = String(newBodyMd ?? '').replace(/\s+/g, ' ').trim();
  const r = await query(
    `SELECT id, exact_text FROM lesson_expansions WHERE parent_expansion_id = $1 AND deleted_at IS NULL`,
    [parentId],
  );
  let removed = 0;
  for (const row of r.rows) {
    if (!plain.includes(String(row.exact_text))) {
      await query(`DELETE FROM lesson_expansions WHERE id = $1`, [row.id]);
      removed++;
      console.log(`[expansions] cascade delete ${row.id} (fragment not found in parent material text)`);
    }
  }
  return removed;
}

/** ТЗ-264 (решение 5): скрытие/удаление материала → дети hard delete.
 *  Лог — per-child, формат как у каскада урока (ревью М-3). */
export async function deleteChildExpansions(parentId: string): Promise<number> {
  const r = await query(
    `WITH del AS (DELETE FROM lesson_expansions WHERE parent_expansion_id = $1 RETURNING id)
     SELECT id FROM del`,
    [parentId],
  );
  for (const row of r.rows) {
    console.log(`[expansions] cascade delete ${row.id} (children of hidden/deleted parent ${parentId})`);
  }
  return r.rows.length;
}

/** Маркеры для редактора урока: какие фрагменты имеют материалы. */
export async function listExpansionAnchors(lessonId: string): Promise<{ expansion_id: string; exact_text: string; status: string; opens_count: number; title: string }[]> {
  const r = await query(
    `SELECT id, exact_text, status, opens_count, title
       FROM lesson_expansions WHERE lesson_id = $1 AND deleted_at IS NULL`,
    [lessonId],
  );
  return r.rows.map((x: any) => ({
    expansion_id: String(x.id),
    exact_text: String(x.exact_text),
    status: String(x.status),
    opens_count: Number(x.opens_count) || 0,
    title: String(x.title ?? ''),
  }));
}

/** Полный список материалов для админ-витрины (все статусы, кроме удалённых).
 *  courseId = null — глобальная витрина «Материалы» (ТЗ-269) с колонками курса.
 *  seen_at — per-admin метка просмотра текущего администратора. */
export async function listExpansions(courseId: string | null, adminId: string): Promise<any[]> {
  const params: any[] = []
  const where: string[] = ['e.deleted_at IS NULL']
  if (courseId) {
    params.push(courseId)
    where.push(`cl.course_id = $${params.length}`)
  }
  params.push(adminId)
  const r = await query(
    `SELECT e.id, e.exact_text, e.title, e.status, e.factcheck_status, e.body_md,
            e.requests_count, e.opens_count, e.created_at, e.edited_at, e.edited_by,
            e.parent_expansion_id,
            cl.id AS lesson_id, cl.position AS lesson_position, cl.title AS lesson_title,
            c.id AS course_id, c.title AS course_title,
            u.email AS requested_by_email,
            p.title AS parent_title, p.exact_text AS parent_exact_text,
            s.seen_at AS seen_at
       FROM lesson_expansions e
       JOIN course_lessons cl ON cl.id = COALESCE(e.lesson_id,
         (SELECT root.lesson_id FROM lesson_expansions root WHERE root.id = e.parent_expansion_id))
       LEFT JOIN courses c ON c.id = cl.course_id
       LEFT JOIN users u ON u.id = e.requested_by
       LEFT JOIN lesson_expansions p ON p.id = e.parent_expansion_id
       LEFT JOIN expansion_admin_seen s ON s.expansion_id = e.id AND s.admin_id = $${params.length}
      WHERE ${where.join(' AND ')}
      ORDER BY e.created_at DESC
      LIMIT 200`,
    params,
  );
  return r.rows;
}

/** ТЗ-269: число неудалённых материалов, которые админ ещё не открывал. */
export async function countUnseenExpansions(adminId: string): Promise<number> {
  const r = await query(
    `SELECT count(*) AS count
       FROM lesson_expansions e
      WHERE e.deleted_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM expansion_admin_seen s
           WHERE s.expansion_id = e.id AND s.admin_id = $1
        )`,
    [adminId],
  );
  return Number(r.rows[0]?.count || 0);
}

/** ТЗ-269: идемпотентная отметка «админ открыл материал». */
export async function markExpansionSeen(expansionId: string, adminId: string): Promise<void> {
  await query(
    `INSERT INTO expansion_admin_seen (expansion_id, admin_id)
     VALUES ($1, $2)
     ON CONFLICT (expansion_id, admin_id) DO UPDATE SET seen_at = NOW()`,
    [expansionId, adminId],
  );
}

/** ТЗ-263 Задача 3: витрина жалоб (глобальная + по курсу). Жалобы на
 *  удалённые материалы не отдаём — hard delete каскадит reports по FK. */
export async function listExpansionReports(courseId: string | null): Promise<any[]> {
  const r = await query(
    `SELECT r.id AS report_id, r.reason, r.created_at,
            ru.email AS reporter_email,
            e.id AS expansion_id, e.title AS expansion_title, e.exact_text, e.status AS expansion_status,
            cl.id AS lesson_id, cl.title AS lesson_title, cl.position AS lesson_position,
            c.id AS course_id, c.title AS course_title
       FROM expansion_reports r
       JOIN lesson_expansions e ON e.id = r.expansion_id
       JOIN course_lessons cl ON cl.id = e.lesson_id
       JOIN courses c ON c.id = cl.course_id
       LEFT JOIN users ru ON ru.id = r.user_id
      ${courseId ? 'WHERE c.id = $1' : ''}
      ORDER BY r.created_at DESC
      LIMIT 200`,
    courseId ? [courseId] : [],
  );
  return r.rows;
}

// ─── Уведомления (Задача 4) ──────────────────────────────────────────────────

async function loadExpansionContext(id: string): Promise<any | null> {
  // ТЗ-264 фикс ревью (Д-3): дети без lesson_id — контекст через корневой урок,
  // иначе под-материал генерируется вслепую и уведомления молча не уходят
  const r = await query(
    `SELECT e.*, cl.id AS root_lesson_id, cl.title AS lesson_title, cl.position AS lesson_position,
            c.title AS course_title, c.slug AS course_slug, c.created_by
       FROM lesson_expansions e
       JOIN course_lessons cl ON cl.id = COALESCE(e.lesson_id,
         (SELECT root.lesson_id FROM lesson_expansions root WHERE root.id = e.parent_expansion_id))
       JOIN courses c ON c.id = cl.course_id
      WHERE e.id = $1`,
    [id],
  );
  const row = r.rows[0] ?? null;
  if (row && !row.lesson_id) row.lesson_id = row.root_lesson_id; // lessonUrl в нотификациях
  return row;
}

const ESC = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const ESC_MD = (s: string) => s.replace(/[_*[\]()~`>#+\-=|{}.!]/g, '\\$&');

function factcheckLabel(status: string | null, refs: any[]): string {
  const n = Array.isArray(refs) ? refs.length : 0;
  if (status === 'verified') return `проверено по ${n} источникам`;
  if (status === 'partial') return `частично проверено (${n} источников)`;
  return 'не подтверждено источниками';
}

/** Юзеру по готовности: TG + email по подпискам, push — тоже через подписки. */
export async function notifyExpansionReady(id: string): Promise<void> {
  const row = await loadExpansionContext(id);
  if (!row) return;
  const refs = parseDbJson<any[]>(row.factcheck_refs) || [];
  const lessonUrl = `https://pulse.inside-trade.ru/education/lesson/${row.lesson_id}?expansion=${row.id}`;
  const label = factcheckLabel(row.factcheck_status, refs);

  const subs = await getEnabledSubscriptions(String(row.requested_by), 'lesson_expansion').catch(() => [] as any[]);
  const channels = new Set((subs as any[]).map((s: any) => s.channel));

  const pushTitle = 'Материал готов';
  const pushBody = `«${String(row.title).slice(0, 60)}» — ${label}`;

  const jobs: Promise<unknown>[] = [];
  if (channels.has('telegram')) {
    const text = [
      '📚 *Материал готов*',
      `«${ESC_MD(String(row.title))}» — ${ESC_MD(label)}`,
      `Курс «${ESC_MD(String(row.course_title))}», урок ${Number(row.lesson_position)}`,
      `[Открыть](${lessonUrl})`,
    ].join('\n');
    const tgChat = await getTgChatId(String(row.requested_by));
    if (tgChat) jobs.push(sendTelegramMessage(tgChat, text, 'MarkdownV2').catch(() => false));
  }
  if (channels.has('email')) {
    const email = await getUserEmail(String(row.requested_by));
    if (email) {
      const html = buildExpansionEmail({
        title: String(row.title), courseTitle: String(row.course_title),
        lessonPosition: Number(row.lesson_position), label, lessonUrl,
      });
      jobs.push(sendEmail(email, `Материал готов: ${String(row.title).slice(0, 60)}`, html).catch(() => false));
    }
  }
  if (channels.has('push')) {
    jobs.push(
      sendPushNotification(String(row.requested_by), pushTitle, pushBody, {
        type: 'lesson_expansion', url: `/education/lesson/${row.lesson_id}`,
      }).catch(() => false),
    );
  }
  await Promise.allSettled(jobs);

  // Алерт админу курса (по готовности — решение 3)
  await notifyCourseCreator(row, `Материал «${row.title}» готов (${label})`);
}

/** Алерт админу при жалобе (критерий 5). */
export async function notifyExpansionReported(id: string, reporterId: string, reason: string | null): Promise<void> {
  const row = await loadExpansionContext(id);
  if (!row) return;
  const reporter = await getUserEmail(reporterId);
  // ТЗ-263 (решение 1): жалоба немедленно скрывает материал — алерт честен
  await notifyCourseCreator(
    row,
    `Жалоба на материал «${row.title}»${reason ? `: ${reason}` : ''} (от ${reporter ?? reporterId}). Материал скрыт до проверки.`,
  );
}

async function notifyCourseCreator(row: any, text: string): Promise<void> {
  const creatorId = row.created_by ? String(row.created_by) : null;
  if (!creatorId) return;
  const lessonLabel = `урок ${Number(row.lesson_position)} · «${String(row.lesson_title).slice(0, 50)}»`;
  try {
    const tgChat = await getTgChatId(creatorId);
    if (tgChat) {
      await sendTelegramMessage(
        tgChat,
        [`⚠️ *Детальнее* — курс «${ESC_MD(String(row.course_title))}»`, ESC_MD(text), `_${ESC_MD(lessonLabel)}_`].join('\n'),
        'MarkdownV2',
      );
    }
    const email = await getUserEmail(creatorId);
    if (email) {
      await sendEmail(
        email,
        `Детальнее · ${String(row.course_title)}`,
        `<p>Курс «${ESC(String(row.course_title))}», ${ESC(lessonLabel)}</p><p>${ESC(text)}</p>`,
      );
    }
  } catch (e: any) {
    console.warn(`[expansions] creator notify failed: ${e?.message}`);
  }
}

async function getTgChatId(userId: string): Promise<string | null> {
  const r = await query(
    `SELECT tg_chat_id FROM admin_tg_settings WHERE admin_user_id = $1 AND is_active = TRUE`,
    [userId],
  );
  const v = r.rows[0]?.tg_chat_id;
  return v ? String(v) : null;
}

async function getUserEmail(userId: string): Promise<string | null> {
  const r = await query(`SELECT email FROM users WHERE id = $1`, [userId]);
  return r.rows[0]?.email ? String(r.rows[0].email) : null;
}

function buildExpansionEmail(args: { title: string; courseTitle: string; lessonPosition: number; label: string; lessonUrl: string }): string {
  return `<!doctype html><html><body style="margin:0;padding:24px;background:#0a0a0a;font-family:system-ui,Arial">
  <div style="max-width:560px;margin:0 auto;background:#111;border:1px solid #222;border-radius:12px;padding:24px;color:#eee">
    <div style="font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#00D4FF">Материал по курсу готов</div>
    <h1 style="font-size:20px;margin:12px 0 4px">${ESC(args.title)}</h1>
    <div style="color:#9CA3AF;font-size:13px">Курс «${ESC(args.courseTitle)}» · урок ${args.lessonPosition} · ${ESC(args.label)}</div>
    <p style="color:#c8ff00;font-size:12px">Материал собран ИИ-агентом и проверен по первоисточникам.</p>
    <a href="${args.lessonUrl}" style="display:inline-block;margin-top:16px;padding:10px 20px;background:#00D4FF;color:#001018;border-radius:8px;text-decoration:none;font-weight:700">Открыть урок</a>
  </div></body></html>`;
}
