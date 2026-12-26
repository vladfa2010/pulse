/**
 * =============================================================================
 * PULSE — Tag Backfill Service (event-driven retro scan)
 * =============================================================================
 *
 * Replaces the synchronous backfill block inside NewsSourceManager.
 * Scans existing news articles for a given tag's keywords and appends the tag
 * to news.matched_tags when a match is found.
 *
 * Design goals:
 *   - No blocking in news ingestion cycle.
 *   - Bounded concurrency (MAX_CONCURRENT_SCANS).
 *   - TZ-288: окна по оси (published_at, id) с матчем в JS — один упорядоченный
 *     проход по idx_news_published_at вместо seq scan'ов с regex внутри PG.
 *   - TZ-288: авто-теги (маркер _auto) сканируют lookback TAG_AUTO_LOOKBACK_DAYS
 *     (дефолт 180) с момента создания тега; остальные — полную историю.
 *   - TZ-288: пакетный проход backfillTagsBatch (N тегов = один проход,
 *     apply per-row сворачивает все совпавшие теги пачки в один UPDATE).
 *   - Idempotent: re-running the same tag skips already tagged articles.
 *   - Persists a `_backfill` marker inside tag.enriched_data.
 */

import { query, pool } from '../config/db';
import { sendTelegramMessage } from './telegram';

const USE_SQLITE = process.env.USE_SQLITE === 'true';

const MAX_CONCURRENT_SCANS = 1; // TZ-6.1: строго по одному — БД 256MB не выдерживает параллельных seq scan'ов
const DEFAULT_CHUNK_SIZE = parseInt(process.env.TAG_BACKFILL_CHUNK_SIZE || '5000', 10);
const DEFAULT_QUERY_TIMEOUT_MS = parseInt(process.env.TAG_BACKFILL_QUERY_TIMEOUT_MS || '120000', 10);
const CHUNK_DELAY_MS = 2000; // pause between chunks to avoid DB storm
const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 500;
const APPLY_ROWS_CAP = 1000; // TZ-288 (DBA): cap корзины apply per-row
/** TZ-288: псевдо-ключ дедупа очереди для фабричного батч-скана */
const BATCH_DEDUPE_KEY = '(batch:factory)';
export const MAX_TOKENS = 500;

interface QueueItem {
  tagId?: string;
  tagIds?: string[]; // TZ-288: union {tagId} | {tagIds} — batch занимает один слот
  dedupeKey: string;
  options: BackfillOptions;
  startTime: number;
  resolve: (value: BackfillResult) => void;
  reject: (reason?: any) => void;
}

const backfillQueue: QueueItem[] = [];
const queuedTags = new Set<string>();
const activeScans = new Set<string>();
let activeCount = 0;

export interface BackfillOptions {
  dryRun?: boolean;
  chunkSize?: number;
  since?: Date; // optional: only scan articles published after
  fullHistory?: boolean; // TZ-288: осознанный полный проход (ручной backfill админа)
  adminUserId?: string;
  silent?: boolean; // when true, suppress per-tag success alerts (used by backfillAllTags)
  sync?: boolean; // when true, await scan completion (admin manual trigger)
  priority?: boolean; // when true, jump to front of the FIFO queue
}

export interface BackfillResult {
  tagId: string;
  tagIds?: string[]; // TZ-288: состав пачки для batch-результата
  matched: number;
  scanned: number;
  dryRun: boolean;
  durationMs: number;
  error?: string;
  skipped?: boolean;
  message?: string;
}

interface CountResult {
  matched: number;
  tokens: number;
  error?: string;
}

interface ScanRecord {
  id: string;
  matched_tags?: string | string[] | null;
}

/** TZ-288: строка окна оконного скана (текстовые колонки news). */
export interface NewsTextRow {
  id: string;
  published_at: any;
  title_original?: string | null;
  title_ru?: string | null;
  summary_original?: string | null;
  summary_ru?: string | null;
  matched_tags?: string | string[] | null;
  [key: string]: any;
}

/** TZ-288: составной курсор окна (published_at, id) — tie-break по id. */
export interface ScanCursor {
  publishedAt: any;
  id: any;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function queryWithTimeout<T>(
  label: string,
  sql: string,
  params: any[],
  timeoutMs: number = DEFAULT_QUERY_TIMEOUT_MS
): Promise<T> {
  if (USE_SQLITE) {
    return Promise.race([
      query(sql, params) as Promise<T>,
      new Promise<T>((_, reject) =>
        setTimeout(() => reject(new Error(`${label} timeout after ${timeoutMs}ms`)), timeoutMs)
      ),
    ]);
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL statement_timeout = '${timeoutMs}ms'`);
    const result = await client.query(sql, params);
    await client.query('COMMIT');
    return result as T;
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function withRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
  let lastError: any;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      return await fn();
    } catch (err: any) {
      lastError = err;
      console.warn(`[TagBackfill] ${label} attempt ${attempt} failed: ${err.message}`);
      if (attempt < MAX_RETRIES) await sleep(RETRY_DELAY_MS * attempt);
    }
  }
  throw lastError;
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseJsonb(value: any): any {
  if (!value) return null;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function parseMatchedTags(value: any): string[] {
  const parsed = parseJsonb(value);
  return Array.isArray(parsed) ? parsed.map(String) : [];
}

export interface FetchedTag {
  tag_id: string;
  tag_name: string;
  keywords: string[];
  enriched_data: any;
  created_at?: any; // TZ-288: TIMESTAMP (без TZ) — трактуем как UTC
}

export async function fetchTag(tagId: string): Promise<FetchedTag | null> {
  // TZ-288: created_at::text — wall-clock колонки как хранится; парсим как UTC
  // в parseTimestampAsUtc (node-pg отдаёт timestamp без TZ как local-time Date).
  const createdAtExpr = USE_SQLITE ? 'created_at' : 'created_at::text AS created_at';
  const result = await query(
    `SELECT tag_id, tag_name, keywords, enriched_data, ${createdAtExpr} FROM user_defined_tags WHERE tag_id = $1`,
    [tagId.toLowerCase()]
  );
  if (result.rows.length === 0) return null;
  const row = result.rows[0];
  return {
    tag_id: row.tag_id,
    tag_name: row.tag_name,
    keywords: Array.isArray(row.keywords) ? row.keywords : [],
    enriched_data: parseJsonb(row.enriched_data),
    created_at: row.created_at,
  };
}

/**
 * Build the final keyword list used for scanning.
 * 1. Stored keywords (admin override / enrichment).
 * 2. If empty, fall back to dynamically generated keywords from enrichment.
 * The ticker is intentionally NOT added here — it is already included in stored
 * keywords when enrichment is saved. Adding it unconditionally would ignore
 * admin edits that removed the ticker from keywords.
 */
async function buildScanKeywords(tag: { tag_id: string; tag_name: string; keywords: string[]; enriched_data: any }): Promise<string[]> {
  const keywords = new Set(tag.keywords.map(k => k.toLowerCase().trim()).filter(k => k.length >= 2));
  if (keywords.size > 0) {
    return [...keywords].sort((a, b) => b.length - a.length);
  }

  // Fallback: dynamic keywords from enrichment (breaks the static import cycle
  // with tagManager by using a dynamic import).
  if (tag.enriched_data) {
    try {
      const { buildEnrichedKeywords } = await import('./tagManager');
      const generated = buildEnrichedKeywords(tag.tag_name || tag.tag_id, tag.enriched_data || null);
      generated.forEach(k => {
        const norm = k.toLowerCase().trim();
        if (norm.length >= 2) keywords.add(norm);
      });
    } catch (err: any) {
      console.warn('[TagBackfill] buildEnrichedKeywords fallback failed:', err.message);
    }
  }

  return [...keywords].sort((a, b) => b.length - a.length);
}

// ─── TZ-288: pure JS-матчер (каноническая семантика после мержа) ───────────
// Зеркало PG-выражения COALESCE(title_original, title_ru, '') || ' ' ||
// COALESCE(summary_original, summary_ru, '') — важно через ?? (не ||): пустая
// original-колонка не должна «съедать» fallback на ru.

export function buildConcat(row: NewsTextRow): string {
  return (row.title_original ?? row.title_ru ?? '') + ' ' + (row.summary_original ?? row.summary_ru ?? '');
}

/**
 * Один compiled RegExp на набор keywords. Флаг 'u' обязателен для Unicode
 * property escapes. Границы слов — lookaround'ы (?<![\p{L}\p{N}_]) /
 * (?![\p{L}\p{N}_]): \b в JS ASCII-ориентирован ВСЕГДА (и с 'u' тоже) и
 * кириллические ключи (светофор, газ_ап) не матчатся — эквивалент PG \m/\M
 * (слово = буквы/цифры/подчёркивание, lc_ctype-независимо).
 */
export function buildJsPattern(keywords: string[]): RegExp | null {
  const cleaned = keywords.map(k => k.trim()).filter(k => k.length >= 2);
  if (cleaned.length === 0) return null;
  const escaped = cleaned.map(escapeRegex).join('|');
  return new RegExp(`(?<![\\p{L}\\p{N}_])(?:${escaped})(?![\\p{L}\\p{N}_])`, 'iu');
}

export function rowMatches(pattern: RegExp, row: NewsTextRow): boolean {
  return pattern.test(buildConcat(row));
}

// ─── TZ-288: lookback-умолчание для авто-тегов (маркер _auto) ──────────────

function autoLookbackDays(): number {
  const n = parseInt(process.env.TAG_AUTO_LOOKBACK_DAYS || '180', 10);
  return Number.isFinite(n) && n > 0 ? n : 180;
}

/** TIMESTAMP без TZ трактуем как UTC (серверная конвенция, TZ-288 Задача 1). */
function parseTimestampAsUtc(value: any): Date | null {
  if (!value) return null;
  if (value instanceof Date) {
    // node-pg может отдать timestamp без TZ как Date в локальной зоне —
    // пересобираем wall-clock компоненты через UTC.
    return new Date(Date.UTC(
      value.getFullYear(), value.getMonth(), value.getDate(),
      value.getHours(), value.getMinutes(), value.getSeconds(), value.getMilliseconds()
    ));
  }
  const s = String(value).trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(\.\d+)?/);
  if (m) return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

/**
 * Умолчание глубины ретроскана: тег с маркером enriched_data._auto и без
 * явного since/fullHistory сканирует created_at − TAG_AUTO_LOOKBACK_DAYS
 * (created_at null → now − lookback). Пользовательские теги → undefined
 * (полная история). Умолчание живёт в движке, а не в call site'ах.
 */
export function resolveAutoLookbackSince(tag: { enriched_data: any; created_at?: any }): Date | undefined {
  if (!tag?.enriched_data?._auto) return undefined;
  const base = parseTimestampAsUtc(tag.created_at) || new Date();
  return new Date(base.getTime() - autoLookbackDays() * 24 * 60 * 60 * 1000);
}

// ─── TZ-288: оконный скан по оси (published_at, id) ─────────────────────────

/**
 * Обход news окнами по курсору (published_at, id). Курсор двигается по
 * ПОСЛЕДНЕЙ ПРОСКАНИРОВАННОЙ строке окна — независимо от совпадений; каждая
 * строка диапазона читается ровно один раз (tie-break по id исключает
 * пропуски/дубли при неуникальном published_at). Конец — окно < chunkSize.
 */
export async function walkScanWindows(args: {
  chunkSize: number;
  delayMs: number;
  fetchWindow: (cursor: ScanCursor | null, limit: number) => Promise<NewsTextRow[]>;
  cursorFromRow?: (row: NewsTextRow) => ScanCursor;
  onWindow?: (rows: NewsTextRow[]) => void | Promise<void>;
}): Promise<{ scanned: number }> {
  const { chunkSize, delayMs } = args;
  let cursor: ScanCursor | null = null;
  let scanned = 0;
  for (;;) {
    const rows = await args.fetchWindow(cursor, chunkSize);
    if (rows.length === 0) break;
    if (args.onWindow) await args.onWindow(rows);
    scanned += rows.length;
    const last = rows[rows.length - 1];
    cursor = args.cursorFromRow
      ? args.cursorFromRow(last)
      : { publishedAt: last.published_at, id: last.id };
    if (rows.length < chunkSize) break;
    if (delayMs > 0) await sleep(delayMs);
  }
  return { scanned };
}

/**
 * Оконный SELECT по idx_news_published_at. Regex в SQL отсутствует — матч в JS
 * (rowMatches). Текстовые колонки тащим в Node: альтернатива (regex в SQL по
 * id-диапазону) возвращает seq-проходы в PG (зафиксировано в ТЗ-288 §4).
 */
async function scanWindowPostgres(
  cursor: ScanCursor | null,
  since: Date | undefined,
  limit: number,
  withMatchedTags = false
): Promise<NewsTextRow[]> {
  return withRetry('scanWindowPostgres', async () => {
    const params: any[] = [];
    const conds: string[] = [];
    if (since) {
      params.push(since);
      conds.push(`published_at > $${params.length}`);
    }
    if (cursor) {
      params.push(cursor.publishedAt);
      const cts = `$${params.length}`;
      params.push(cursor.id);
      const cid = `$${params.length}`;
      conds.push(`(published_at > ${cts} OR (published_at = ${cts} AND id > ${cid}))`);
    }
    const cols = 'id, published_at, title_original, title_ru, summary_original, summary_ru'
      + (withMatchedTags ? ', matched_tags' : '');
    const sql = `SELECT ${cols} FROM news
       ${conds.length > 0 ? 'WHERE ' + conds.join(' AND ') : ''}
       ORDER BY published_at, id
       LIMIT $${params.length + 1}`;
    params.push(limit);
    const result = await queryWithTimeout<any>('scanWindowPostgres', sql, params);
    return result.rows as NewsTextRow[];
  });
}

/** TZ-288 SQLite-ветка батча (dev/CI): окна по rowid PK, since-фильтр в SQL. */
async function scanWindowSqlite(cursorRowid: number | null, limit: number, since?: Date): Promise<NewsTextRow[]> {
  return withRetry('scanWindowSqlite', async () => {
    const params: any[] = [];
    const conds: string[] = [];
    if (since) {
      params.push(since.toISOString());
      conds.push(`published_at > $${params.length}`);
    }
    if (cursorRowid !== null) {
      params.push(cursorRowid);
      conds.push(`rowid > $${params.length}`);
    }
    const sql = `SELECT rowid AS __rowid, id, published_at, title_original, title_ru, summary_original, summary_ru, matched_tags
       FROM news
       ${conds.length > 0 ? 'WHERE ' + conds.join(' AND ') : ''}
       ORDER BY rowid
       LIMIT $${params.length + 1}`;
    params.push(limit);
    const result = await queryWithTimeout<any>('scanWindowSqlite', sql, params);
    return result.rows as NewsTextRow[];
  });
}

function buildWhereClauseSqlite(tagId: string, keywords: string[], since?: Date): { sql: string; params: any[] } {
  const params: any[] = [tagId];
  const likeConditions = keywords.map((_, i) => `
    (
      COALESCE(title_original, title_ru, '') || ' ' || COALESCE(summary_original, summary_ru, '')
      LIKE $${i + 2}
    )
  `).join(' OR ');
  keywords.forEach(k => params.push(`%${k}%`));
  let sql = `
    WHERE (
      matched_tags IS NULL
      OR matched_tags = '[]'
      OR matched_tags NOT LIKE '%"' || $1 || '"%'
    )
    AND (${likeConditions})
  `;
  if (since) {
    sql += ` AND published_at > $${params.length + 1}`;
    params.push(since.toISOString());
  }
  return { sql, params };
}

/**
 * TZ-288: превью/подсчёт на едином JS-матчере (паритет с apply по фолдингу и
 * глубине). Гуляем теми же окнами, что и apply-скан, и считаем строки,
 * где тег ещё не в matched_tags. since (с учётом lookback-умолчания) применяет
 * call site — иначе превью расходится с apply по глубине.
 */
async function countMatches(tagId: string, keywords: string[], since?: Date): Promise<CountResult> {
  if (keywords.length === 0) return { matched: 0, tokens: 0 };
  if (keywords.length > MAX_TOKENS) {
    return { matched: 0, tokens: keywords.length, error: `Too many keywords/tokens (${keywords.length} > ${MAX_TOKENS})` };
  }

  const pattern = buildJsPattern(keywords);
  if (!pattern) return { matched: 0, tokens: 0 };

  let matched = 0;

  if (USE_SQLITE) {
    let lastRowid: number | null = null;
    let finished = false;
    while (!finished) {
      const rows = await scanWindowSqlite(lastRowid, DEFAULT_CHUNK_SIZE, since);
      if (rows.length === 0) {
        finished = true;
        break;
      }
      for (const row of rows) {
        if (!parseMatchedTags(row.matched_tags).includes(tagId) && rowMatches(pattern, row)) matched++;
      }
      lastRowid = rows[rows.length - 1].__rowid;
      if (rows.length < DEFAULT_CHUNK_SIZE) finished = true;
      await sleep(CHUNK_DELAY_MS);
    }
  } else {
    await walkScanWindows({
      chunkSize: DEFAULT_CHUNK_SIZE,
      delayMs: CHUNK_DELAY_MS,
      fetchWindow: (c, l) => scanWindowPostgres(c, since, l, true),
      onWindow: rows => {
        for (const row of rows) {
          if (!parseMatchedTags(row.matched_tags).includes(tagId) && rowMatches(pattern, row)) matched++;
        }
      },
    });
  }

  return { matched, tokens: keywords.length };
}

async function scanChunkSqlite(
  tagId: string,
  keywords: string[],
  lastId: string | null,
  chunkSize: number,
  since?: Date
): Promise<ScanRecord[]> {
  return withRetry('scanChunkSqlite', async () => {
    const { sql, params } = buildWhereClauseSqlite(tagId, keywords, since);
    const idParams = lastId ? [...params, lastId] : params;
    const idCondition = lastId ? `AND id > $${params.length + 1}` : '';

    const fullSql = `SELECT id, matched_tags FROM news
       ${sql}
       ${idCondition}
       ORDER BY id
       LIMIT $${idParams.length + 1}`;
    const fullParams = [...idParams, chunkSize];

    const result = await queryWithTimeout<any>('scanChunkSqlite', fullSql, fullParams);
    return result.rows;
  });
}

async function applyChunkPostgres(tagId: string, ids: string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const sql = `UPDATE news
       SET matched_tags = COALESCE(matched_tags, '{}'::text[]) || ARRAY[$1]
       WHERE id = ANY($2::uuid[])
         AND (matched_tags IS NULL OR NOT ($1 = ANY(matched_tags)))`;
  const params = [tagId, ids];
  const result = await withRetry('applyChunkPostgres', () =>
    queryWithTimeout<any>('applyChunkPostgres', sql, params)
  );
  return result.rowCount || 0;
}

/**
 * TZ-288 (DBA-ревью): apply батча сворачивается per-row — один UPDATE на строку
 * со ВСЕМИ совпавшими тегами пачки. Иначе строка, совпавшая с K тегами,
 * получает K UPDATE подряд — K переписываний строки и K обновлений всех
 * индексов news (HNSW ~1,6 ГБ, GIN matched_tags). Идемпотентность — guard
 * NOT (k = ANY(matched_tags)) по каждому добавляемому тегу (аналог
 * applyChunkPostgres); повторный прогон даёт matched=0 (критерий 6 ТЗ-288).
 */
async function applyRowsPostgres(baskets: Map<string, string[]>): Promise<{ updated: number; addedPerTag: Record<string, number> }> {
  const entries = [...baskets.entries()];
  if (entries.length === 0) return { updated: 0, addedPerTag: {} };
  let updated = 0;
  const addedPerTag: Record<string, number> = {};
  for (let i = 0; i < entries.length; i += APPLY_ROWS_CAP) {
    const slice = entries.slice(i, i + APPLY_ROWS_CAP);
    const ids = slice.map(([id]) => id);
    // matched_tags в SELECT окна не тащим (объём на проводе) — читаем только
    // для корзины совпадений (1-2 тега на строку, корзины малы).
    const existing = await withRetry('applyRowsPostgres.read', () =>
      queryWithTimeout<any>('applyRowsPostgres.read', `SELECT id, matched_tags FROM news WHERE id = ANY($1::uuid[])`, [ids]));
    const haveMap = new Map<string, string[]>();
    for (const r of existing.rows) {
      haveMap.set(String(r.id), parseMatchedTags(r.matched_tags));
    }
    for (const [id, tags] of slice) {
      const have = haveMap.get(id) || [];
      const toAdd = tags.filter(t => !have.includes(t));
      if (toAdd.length === 0) continue;
      const sql = `UPDATE news
         SET matched_tags = COALESCE(matched_tags, '{}'::text[]) || $2::text[]
         WHERE id = $1
           AND EXISTS (
             SELECT 1 FROM unnest($2::text[]) AS k
             WHERE NOT (k = ANY(COALESCE(matched_tags, '{}'::text[])))
           )`;
      const result = await withRetry('applyRowsPostgres', () =>
        queryWithTimeout<any>('applyRowsPostgres', sql, [id, toAdd]));
      if (result.rowCount > 0) {
        updated++;
        for (const t of toAdd) addedPerTag[t] = (addedPerTag[t] || 0) + 1;
      }
    }
  }
  return { updated, addedPerTag };
}

async function applyChunkSqlite(tagId: string, rows: ScanRecord[]): Promise<number> {
  let updated = 0;
  for (const row of rows) {
    let matched: string[] = [];
    try {
      const parsed = parseJsonb(row.matched_tags);
      matched = Array.isArray(parsed) ? parsed : [];
    } catch {
      matched = [];
    }
    if (matched.includes(tagId)) continue;
    matched.push(tagId);
    await withRetry('applyChunkSqlite', () =>
      query(
        `UPDATE news SET matched_tags = $1 WHERE id = $2`,
        [JSON.stringify(matched), row.id]
      )
    );
    updated++;
  }
  return updated;
}

async function updateBackfillMarker(
  tagId: string,
  marker: {
    version: string;
    started_at: string;
    completed_at?: string;
    matched_count: number;
    scanned?: number; // TZ-288: просканировано строк (не совпадений)
    status: 'running' | 'completed' | 'failed';
    error?: string;
  }
): Promise<void> {
  await withRetry('updateBackfillMarker', async () => {
    const current = await query(
      `SELECT enriched_data FROM user_defined_tags WHERE tag_id = $1`,
      [tagId]
    );
    if (current.rows.length === 0) return;
    let enriched = parseJsonb(current.rows[0].enriched_data) || {};
    enriched._backfill = marker;
    if (USE_SQLITE) {
      await query(
        `UPDATE user_defined_tags SET enriched_data = $1 WHERE tag_id = $2`,
        [JSON.stringify(enriched), tagId]
      );
    } else {
      await query(
        `UPDATE user_defined_tags
         SET enriched_data = enriched_data || $1::jsonb
         WHERE tag_id = $2`,
        [JSON.stringify({ _backfill: marker }), tagId]
      );
    }
  });
}

async function sendAdminBackfillAlert(result: BackfillResult, isSummary = false): Promise<void> {
  try {
    const tagName = isSummary ? 'All tags' : (await fetchTag(result.tagId))?.tag_name || result.tagId;
    const statusIcon = result.error ? '❌' : '✅';
    const text = isSummary
      ? `${statusIcon} <b>Tag backfill all ${result.error ? 'failed' : 'completed'}</b>

🏷 Тегов обработано: ${result.scanned}
📰 Всего сопоставлено статей: ${result.matched}
⏱ Длительность: ${result.durationMs}мс
${result.error ? `⚠️ Ошибка: ${result.error}` : ''}`
      : `${statusIcon} <b>Tag backfill ${result.error ? 'failed' : 'completed'}</b>

🏷 Тег: <code>${result.tagId}</code> (${tagName})
📰 Сопоставлено статей: ${result.matched}
🔍 Просканировано статей: ${result.scanned}
⏱ Длительность: ${result.durationMs}мс
${result.error ? `⚠️ Ошибка: ${result.error}` : ''}`;

    const settings = await query(
      `SELECT tg_chat_id FROM admin_tg_settings
       WHERE is_active = TRUE AND tg_chat_id IS NOT NULL AND tg_chat_id <> ''`,
      []
    );
    for (const row of settings.rows) {
      await sendTelegramMessage(row.tg_chat_id, text).catch(() => {});
    }
  } catch (err: any) {
    console.error('[TagBackfill] sendAdminBackfillAlert failed:', err.message);
  }
}

/**
 * TZ-288: сводный алерт на пачку — один на batch-job и ТОЛЬКО при matched>0
 * (либо при ошибке). Защита от 232 пер-теговых сообщений при replay всплеска.
 */
async function sendBatchBackfillAlert(result: BackfillResult): Promise<void> {
  if (result.matched <= 0 && !result.error) return;
  try {
    const statusIcon = result.error ? '❌' : '✅';
    const text = `${statusIcon} <b>Tag backfill batch ${result.error ? 'failed' : 'completed'}</b>

🏷 Тегов в пачке: ${result.tagIds?.length ?? 0}
📰 Новых сопоставлений: ${result.matched}
🔍 Просканировано статей: ${result.scanned}
⏱ Длительность: ${result.durationMs}мс
${result.error ? `⚠️ Ошибка: ${result.error}` : ''}`;

    const settings = await query(
      `SELECT tg_chat_id FROM admin_tg_settings
       WHERE is_active = TRUE AND tg_chat_id IS NOT NULL AND tg_chat_id <> ''`,
      []
    );
    for (const row of settings.rows) {
      await sendTelegramMessage(row.tg_chat_id, text).catch(() => {});
    }
  } catch (err: any) {
    console.error('[TagBackfill] sendBatchBackfillAlert failed:', err.message);
  }
}

function processQueue(): void {
  while (backfillQueue.length > 0 && activeCount < MAX_CONCURRENT_SCANS) {
    const item = backfillQueue.shift()!;
    queuedTags.delete(item.dedupeKey);
    activeCount++;
    activeScans.add(item.dedupeKey);
    const job = item.tagIds
      ? runBatchBackfill(item.tagIds, item.options, item.startTime)
      : runBackfill(item.tagId!, item.options, item.startTime);
    job.then(item.resolve, item.reject)
      .finally(() => {
        activeCount--;
        activeScans.delete(item.dedupeKey);
        processQueue();
      });
  }
}

async function runBackfill(
  tagIdNorm: string,
  options: BackfillOptions,
  start: number
): Promise<BackfillResult> {
  const startedAtIso = new Date(start).toISOString();
  const dryRun = options.dryRun ?? false;
  const chunkSize = options.chunkSize || DEFAULT_CHUNK_SIZE;

  try {
    const tag = await fetchTag(tagIdNorm);
    if (!tag) {
      return { tagId: tagIdNorm, matched: 0, scanned: 0, dryRun, durationMs: Date.now() - start, error: 'Tag not found' };
    }

    const keywords = await buildScanKeywords(tag);
    if (keywords.length === 0) {
      if (!dryRun) {
        await updateBackfillMarker(tagIdNorm, {
          version: '1',
          started_at: startedAtIso,
          completed_at: new Date().toISOString(),
          matched_count: 0,
          status: 'completed',
        });
      }
      return { tagId: tagIdNorm, matched: 0, scanned: 0, dryRun, durationMs: Date.now() - start };
    }
    if (keywords.length > MAX_TOKENS) {
      const errMsg = `Too many keywords (${keywords.length} > ${MAX_TOKENS})`;
      console.error(`[TagBackfill] ${tagIdNorm}: ${errMsg}`);
      await updateBackfillMarker(tagIdNorm, {
        version: '1',
        started_at: startedAtIso,
        completed_at: new Date().toISOString(),
        matched_count: 0,
        status: 'failed',
        error: errMsg,
      }).catch(() => {});
      return { tagId: tagIdNorm, matched: 0, scanned: 0, dryRun, durationMs: Date.now() - start, error: errMsg };
    }

    // TZ-288: авто-тег (_auto) без явного since/fullHistory — lookback
    // created_at − TAG_AUTO_LOOKBACK_DAYS; пользовательские теги — полная
    // история. Умолчание движка, call site'ы ничего передавать не обязаны.
    const since = options.since ?? (options.fullHistory ? undefined : resolveAutoLookbackSince(tag));

    if (dryRun) {
      const { matched } = await countMatches(tagIdNorm, keywords, since);
      return { tagId: tagIdNorm, matched, scanned: 0, dryRun, durationMs: Date.now() - start };
    }

    await updateBackfillMarker(tagIdNorm, {
      version: '1',
      started_at: startedAtIso,
      matched_count: 0,
      status: 'running',
    });

    let totalMatched = 0;

    if (USE_SQLITE) {
      let totalScanned = 0;
      let lastId: string | null = null;
      let finished = false;
      while (!finished) {
        const rows = await scanChunkSqlite(tagIdNorm, keywords, lastId, chunkSize, since);
        if (rows.length === 0) {
          finished = true;
          break;
        }
        const updated = await applyChunkSqlite(tagIdNorm, rows);
        totalMatched += updated;
        totalScanned += rows.length;
        lastId = rows[rows.length - 1].id;
        if (rows.length < chunkSize) finished = true;
        await sleep(CHUNK_DELAY_MS);
      }
      const durationMs = Date.now() - start;
      console.log(`[TagBackfill] DONE tag=${tagIdNorm} matched=${totalMatched} scanned=${totalScanned} in ${durationMs}ms`);
      await updateBackfillMarker(tagIdNorm, {
        version: '1',
        started_at: startedAtIso,
        completed_at: new Date().toISOString(),
        matched_count: totalMatched,
        scanned: totalScanned,
        status: 'completed',
      });
      const result: BackfillResult = {
        tagId: tagIdNorm,
        matched: totalMatched,
        scanned: totalScanned,
        dryRun,
        durationMs,
      };
      if (!options.silent && result.matched > 0) sendAdminBackfillAlert(result).catch(() => {});
      return result;
    }

    // TZ-288: PG-одиночный скан — окна по (published_at, id), матч в JS,
    // курсор по последней просканированной строке, apply без изменений.
    const pattern = buildJsPattern(keywords);
    if (!pattern) {
      return { tagId: tagIdNorm, matched: 0, scanned: 0, dryRun, durationMs: Date.now() - start };
    }

    const { scanned: totalScanned } = await walkScanWindows({
      chunkSize,
      delayMs: CHUNK_DELAY_MS,
      fetchWindow: (c, l) => scanWindowPostgres(c, since, l),
      onWindow: async rows => {
        const ids = rows.filter(r => rowMatches(pattern, r)).map(r => r.id);
        if (ids.length > 0) {
          totalMatched += await applyChunkPostgres(tagIdNorm, ids);
        }
      },
    });

    const durationMs = Date.now() - start;
    console.log(`[TagBackfill] DONE tag=${tagIdNorm} matched=${totalMatched} scanned=${totalScanned} in ${durationMs}ms`);
    await updateBackfillMarker(tagIdNorm, {
      version: '1',
      started_at: startedAtIso,
      completed_at: new Date().toISOString(),
      matched_count: totalMatched,
      scanned: totalScanned,
      status: 'completed',
    });

    const result: BackfillResult = {
      tagId: tagIdNorm,
      matched: totalMatched,
      scanned: totalScanned,
      dryRun,
      durationMs,
    };
    if (!options.silent && result.matched > 0) sendAdminBackfillAlert(result).catch(() => {});
    return result;
  } catch (err: any) {
    const durationMs = Date.now() - start;
    const result: BackfillResult = {
      tagId: tagIdNorm,
      matched: 0,
      scanned: 0,
      dryRun,
      durationMs,
      error: err.message,
    };
    await updateBackfillMarker(tagIdNorm, {
      version: '1',
      started_at: startedAtIso,
      completed_at: new Date().toISOString(),
      matched_count: 0,
      status: 'failed',
      error: err.message,
    }).catch(() => {});
    if (!options.silent || result.error) sendAdminBackfillAlert(result).catch(() => {});
    return result;
  }
}

/**
 * TZ-288 Задача 2: один пакетный проход по news для пачки тегов (N тегов =
 * один проход, а не N). since пачки — единый now − TAG_AUTO_LOOKBACK_DAYS
 * (pendingBackfill наполняет только фабрика автотегов, у всех _auto; Δ ≤
 * flush-интервала относительно created_at − lookback одиночного скана —
 * осознанно). Совпадения копятся в корзины по строкам; apply per-row
 * (applyRowsPostgres) одним UPDATE на строку. Маркер _backfill и
 * matched_count — по каждому тегу; один сводный BATCH-лог и один алерт
 * (только при matched>0).
 */
async function runBatchBackfill(
  tagIds: string[],
  options: BackfillOptions,
  start: number
): Promise<BackfillResult> {
  const startedAtIso = new Date(start).toISOString();
  const dryRun = options.dryRun ?? false;
  const chunkSize = options.chunkSize || DEFAULT_CHUNK_SIZE;
  const since = new Date(Date.now() - autoLookbackDays() * 24 * 60 * 60 * 1000);
  const errors: string[] = [];
  const patterns = new Map<string, RegExp>();

  for (const tagId of tagIds) {
    try {
      const tag = await fetchTag(tagId);
      if (!tag) {
        errors.push(`${tagId}: Tag not found`);
        continue;
      }
      const keywords = await buildScanKeywords(tag);
      if (keywords.length === 0) {
        if (!dryRun) {
          await updateBackfillMarker(tag.tag_id, {
            version: '1',
            started_at: startedAtIso,
            completed_at: new Date().toISOString(),
            matched_count: 0,
            status: 'completed',
          });
        }
        continue;
      }
      if (keywords.length > MAX_TOKENS) {
        const errMsg = `Too many keywords (${keywords.length} > ${MAX_TOKENS})`;
        errors.push(`${tag.tag_id}: ${errMsg}`);
        await updateBackfillMarker(tag.tag_id, {
          version: '1',
          started_at: startedAtIso,
          completed_at: new Date().toISOString(),
          matched_count: 0,
          status: 'failed',
          error: errMsg,
        }).catch(() => {});
        continue;
      }
      const pattern = buildJsPattern(keywords);
      if (pattern) patterns.set(tag.tag_id, pattern);
    } catch (err: any) {
      errors.push(`${tagId}: ${err.message}`);
    }
  }

  if (patterns.size === 0) {
    return {
      tagId: BATCH_DEDUPE_KEY,
      tagIds,
      matched: 0,
      scanned: 0,
      dryRun,
      durationMs: Date.now() - start,
      error: errors.length > 0 ? errors.join('; ') : undefined,
    };
  }

  let totalScanned = 0;
  let totalMatched = 0;
  const addedPerTag: Record<string, number> = {};

  try {
    if (USE_SQLITE) {
      // Dev/CI-ветка: мелкие таблицы — окна по rowid PK, матч в JS.
      const baskets = new Map<string, string[]>();
      let lastRowid: number | null = null;
      let finished = false;
      while (!finished) {
        const rows = await scanWindowSqlite(lastRowid, chunkSize, since);
        if (rows.length === 0) {
          finished = true;
          break;
        }
        for (const row of rows) {
          for (const [tid, pat] of patterns) {
            if (rowMatches(pat, row)) {
              const arr = baskets.get(row.id) || [];
              arr.push(tid);
              baskets.set(row.id, arr);
            }
          }
        }
        totalScanned += rows.length;
        lastRowid = rows[rows.length - 1].__rowid;
        if (rows.length < chunkSize) finished = true;
        await sleep(CHUNK_DELAY_MS);
      }
      if (!dryRun) {
        for (const [id, tags] of baskets) {
          const have = parseMatchedTags(
            (await withRetry('batchReadMatchedSqlite', () =>
              query(`SELECT matched_tags FROM news WHERE id = $1`, [id]))).rows[0]?.matched_tags
          );
          const toAdd = tags.filter(t => !have.includes(t));
          if (toAdd.length === 0) continue;
          await withRetry('applyRowsSqlite', () =>
            query(`UPDATE news SET matched_tags = $1 WHERE id = $2`, [JSON.stringify([...have, ...toAdd]), id]));
          for (const t of toAdd) addedPerTag[t] = (addedPerTag[t] || 0) + 1;
          totalMatched += toAdd.length;
        }
      } else {
        for (const tags of baskets.values()) totalMatched += tags.length;
      }
    } else {
      const baskets = new Map<string, string[]>();
      const walk = await walkScanWindows({
        chunkSize,
        delayMs: CHUNK_DELAY_MS,
        fetchWindow: (c, l) => scanWindowPostgres(c, since, l),
        onWindow: rows => {
          for (const row of rows) {
            for (const [tid, pat] of patterns) {
              if (rowMatches(pat, row)) {
                const arr = baskets.get(row.id) || [];
                arr.push(tid);
                baskets.set(row.id, arr);
              }
            }
          }
        },
      });
      totalScanned = walk.scanned;
      if (!dryRun) {
        const applied = await applyRowsPostgres(baskets);
        for (const [t, n] of Object.entries(applied.addedPerTag)) {
          addedPerTag[t] = n;
          totalMatched += n;
        }
      } else {
        for (const tags of baskets.values()) totalMatched += tags.length;
      }
    }

    const durationMs = Date.now() - start;
    console.log(`[TagBackfill] BATCH tags=${patterns.size} matched=${totalMatched} scanned=${totalScanned} in ${durationMs}ms`);

    if (!dryRun) {
      for (const tagId of patterns.keys()) {
        await updateBackfillMarker(tagId, {
          version: '1',
          started_at: startedAtIso,
          completed_at: new Date().toISOString(),
          matched_count: addedPerTag[tagId] || 0,
          scanned: totalScanned,
          status: 'completed',
        }).catch(() => {});
      }
    }

    const result: BackfillResult = {
      tagId: BATCH_DEDUPE_KEY,
      tagIds: [...patterns.keys()],
      matched: totalMatched,
      scanned: totalScanned,
      dryRun,
      durationMs,
      error: errors.length > 0 ? errors.join('; ') : undefined,
    };
    if (!options.silent && !dryRun) sendBatchBackfillAlert(result).catch(() => {});
    return result;
  } catch (err: any) {
    const durationMs = Date.now() - start;
    for (const tagId of patterns.keys()) {
      await updateBackfillMarker(tagId, {
        version: '1',
        started_at: startedAtIso,
        completed_at: new Date().toISOString(),
        matched_count: addedPerTag[tagId] || 0,
        status: 'failed',
        error: err.message,
      }).catch(() => {});
    }
    const result: BackfillResult = {
      tagId: BATCH_DEDUPE_KEY,
      tagIds: [...patterns.keys()],
      matched: totalMatched,
      scanned: totalScanned,
      dryRun,
      durationMs,
      error: err.message,
    };
    if (!options.silent) sendBatchBackfillAlert(result).catch(() => {});
    return result;
  }
}

/**
 * Run the retro scan for a single tag.
 * Uses a FIFO queue with bounded concurrency (MAX_CONCURRENT_SCANS).
 * Priority items are added to the front of the queue; sync callers should
 * pass { sync: true, priority: true }.
 */
export async function backfillTagMatches(
  tagId: string,
  options: BackfillOptions = {}
): Promise<BackfillResult> {
  const tagIdNorm = tagId.toLowerCase();
  const start = Date.now();
  const dryRun = options.dryRun ?? false;

  if (activeScans.has(tagIdNorm) || queuedTags.has(tagIdNorm)) {
    console.warn(`[TagBackfill] skipped (already queued or running): ${tagIdNorm}`);
    return {
      tagId: tagIdNorm,
      matched: 0,
      scanned: 0,
      dryRun,
      durationMs: 0,
      skipped: true,
      message: 'Сканирование уже выполняется или в очереди',
    };
  }

  return new Promise<BackfillResult>((resolve, reject) => {
    const item: QueueItem = { tagId: tagIdNorm, dedupeKey: tagIdNorm, options, startTime: start, resolve, reject };
    // NOTE: unshift O(n) is acceptable while the queue stays in the tens of tags.
    // If heavy scenarios regularly queue hundreds of tags, replace with two queues
    // (priority + bulk) instead of a single array with unshift.
    if (options.priority) {
      backfillQueue.unshift(item);
    } else {
      backfillQueue.push(item);
    }
    queuedTags.add(tagIdNorm);
    console.log(`[TagBackfill] queued ${tagIdNorm} (queue=${backfillQueue.length}, active=${activeCount})`);
    processQueue();
  });
}

/**
 * TZ-288: пакетный ретро-скан — один проход по news для пачки тегов. Элемент
 * очереди — union {tagId} | {tagIds} с псевдо-ключом дедупа '(batch:factory)':
 * batch-job занимает один слот MAX_CONCURRENT_SCANS как один элемент, per-tag
 * дедуп для пачки иначе не работает. Теги, уже в очереди/на скане поодиночке,
 * из пачки исключаются. Настраивает фабрика (startTagFactoryBackfillFlush).
 */
export async function backfillTagsBatch(
  tagIds: string[],
  options: BackfillOptions = {}
): Promise<BackfillResult> {
  const start = Date.now();
  const dryRun = options.dryRun ?? false;

  if (activeScans.has(BATCH_DEDUPE_KEY) || queuedTags.has(BATCH_DEDUPE_KEY)) {
    console.warn(`[TagBackfill] skipped (batch already queued or running)`);
    return {
      tagId: BATCH_DEDUPE_KEY,
      matched: 0,
      scanned: 0,
      dryRun,
      durationMs: 0,
      skipped: true,
      message: 'Батч-скан уже выполняется или в очереди',
    };
  }

  const uniqueIds = [...new Set(tagIds.map(t => t.toLowerCase()))]
    .filter(t => t && !activeScans.has(t) && !queuedTags.has(t));
  if (uniqueIds.length === 0) {
    return {
      tagId: BATCH_DEDUPE_KEY,
      matched: 0,
      scanned: 0,
      dryRun,
      durationMs: 0,
      skipped: true,
      message: 'Нет тегов для батч-скана',
    };
  }

  return new Promise<BackfillResult>((resolve, reject) => {
    const item: QueueItem = { tagIds: uniqueIds, dedupeKey: BATCH_DEDUPE_KEY, options, startTime: start, resolve, reject };
    backfillQueue.push(item);
    queuedTags.add(BATCH_DEDUPE_KEY);
    console.log(`[TagBackfill] queued batch tags=${uniqueIds.length} (queue=${backfillQueue.length}, active=${activeCount})`);
    processQueue();
  });
}

/**
 * Dry-run preview: count how many articles would be matched.
 * TZ-288: тот же lookback-дефолт по _auto, что и у apply (иначе превью
 * расходится с apply по глубине).
 */
export async function countTagMatches(tagId: string, since?: Date): Promise<CountResult> {
  const tag = await fetchTag(tagId);
  if (!tag) return { matched: 0, tokens: 0 };
  const keywords = await buildScanKeywords(tag);
  if (keywords.length > MAX_TOKENS) {
    return { matched: 0, tokens: keywords.length, error: `Too many keywords/tokens (${keywords.length} > ${MAX_TOKENS})` };
  }
  const effectiveSince = since ?? resolveAutoLookbackSince(tag);
  return countMatches(tag.tag_id, keywords, effectiveSince);
}

/**
 * Run backfill for all tags sequentially (one-shot migration / admin action).
 * TZ-288: полная история (fullHistory) — осознанный инструмент админа.
 */
export async function backfillAllTags(adminUserId?: string): Promise<{ processed: number; skipped: number; totalMatched: number; errors: string[] }> {
  const result = await query(
    `SELECT tag_id FROM user_defined_tags ORDER BY tag_id`,
    []
  );
  const errors: string[] = [];
  let totalMatched = 0;
  let processed = 0;
  let skipped = 0;
  const start = Date.now();

  for (const row of result.rows) {
    try {
      const r = await backfillTagMatches(row.tag_id, { dryRun: false, silent: true, fullHistory: true });
      if (r.error && !r.skipped) errors.push(`${row.tag_id}: ${r.error}`);
      if (r.skipped) {
        skipped++;
      } else {
        totalMatched += r.matched;
        processed++;
      }
    } catch (err: any) {
      errors.push(`${row.tag_id}: ${err.message}`);
    }
  }

  const durationMs = Date.now() - start;
  const summary: BackfillResult = {
    tagId: '(all)',
    matched: totalMatched,
    scanned: processed,
    dryRun: false,
    durationMs,
    error: errors.length > 0 ? `${errors.length} errors` : undefined,
  };
  await sendAdminBackfillAlert(summary, true).catch(() => {});
  console.log(`[TagBackfill] DONE all processed=${processed} skipped=${skipped} matched=${totalMatched} errors=${errors.length} in ${durationMs}ms`);

  return { processed, skipped, totalMatched, errors };
}

/**
 * Expose the currently running scans (for health checks / admin).
 */
export function getRunningScans(): string[] {
  return [...activeScans.keys()];
}

/**
 * TZ-6.3: let heavy callers (wakeUp) wait until the backfill queue is idle
 * so they don't compete for CPU/IO/WAL on the 256MB DB.
 */
export function isBackfillBusy(): boolean {
  return backfillQueue.length > 0 || activeCount > 0;
}
