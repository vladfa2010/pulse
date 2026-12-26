/**
 * =============================================================================
 * PULSE — Smart Tag Matcher (3-layer matching)
 * =============================================================================
 *
 * Architecture: ONLY user-defined tags. No hardcoded keywords.
 *
 * Layer 1: Keyword matching via user-defined tags from DB
 * Layer 2: LLM smart matching (ONLY if Layer 1 finds nothing — saves tokens)
 * Layer 3: LLM-based related tags (dynamic, no hardcoded mappings)
 *
 * Flow:
 *   1. Fetch enriched user-defined tags with keywords from DB
 *   2. Layer 1: keyword matching on title + summary (enriched keywords ~85-90% coverage)
 *   3. Layer 2: call LLM ONLY if Layer 1 found no matches
 *   4. Union: Layer 1 results ∪ Layer 2 results (deduplicated)
 *   5. Cache LLM results to avoid repeated calls
 *   6. For related tags → LLM suggests semantically connected tags
 */

import crypto from 'crypto';
import { query } from '../config/db';
import { getAllUserDefinedTags, getAllTagNames } from './tagManager';
import { chat, withLlmRetry } from './llm/client';
import { listAdapters } from './llm/registry';

const USE_SQLITE = process.env.USE_SQLITE === 'true';

const CACHE_WINDOW_SQL = USE_SQLITE
  ? "created_at > datetime('now', '-7 days')"
  : "created_at > NOW() - INTERVAL '7 days'";

// Debug: store last LLM raw response for diagnostics
let lastLlmRawContent = '';
let lastLlmParseError = '';
let lastLlmTimestamp = '';
export function getLastLlmDebug() {
  return { raw: lastLlmRawContent, error: lastLlmParseError, timestamp: lastLlmTimestamp };
}

// Full SHA-256 hash of title+summary. Previously we used base64(title+summary).slice(0,64),
// which only covers the first 48 bytes — causing collisions when Telegram sources prefix
// every article with the same emoji+hashtag block (e.g. 🇷🇺🇨🇳#ии #россия #китай).
function textHashFor(title: string, summary: string): string {
  return crypto.createHash('sha256').update(title + summary).digest('hex');
}

// ═══════════════════════════════════════════════════════════════════════════
// Layer 1: Keyword Matching (user-defined tags only)
// ═══════════════════════════════════════════════════════════════════════════

// Cache user tags from DB (refresh every 60s)
let userTagsCache: Record<string, string[]> = {};
let userTagsCacheTime = 0;
const USER_TAGS_CACHE_TTL = 60 * 1000;

// ТЗ-291: предкомпилированный индекс. Один regex на УНИКАЛЬНЫЙ keyword
// (дедуп между тегами: «нефть»/«бензин» из сидов встречаются в нескольких тегах),
// kwLower — уже lowercase, re=null → fallback без lookbehind (lower.includes).
export interface CompiledKeyword { kwLower: string; re: RegExp | null; tagIds: string[] }
export interface CompiledKeywordIndex { keywords: Map<string, CompiledKeyword>; tagOrder: string[] }

let compiledIndex: CompiledKeywordIndex = { keywords: new Map(), tagOrder: [] };

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Плоская компиляция набора тегов: kw.toLowerCase() и escapeRegex — ТОЛЬКО здесь,
// один раз на пересборку кэша (раньше — на каждый keyword каждой статьи).
export function compileKeywords(userTags: Record<string, string[]>): CompiledKeywordIndex {
  const keywords = new Map<string, CompiledKeyword>();
  const tagOrder: string[] = [];
  for (const [tagId, kws] of Object.entries(userTags)) {
    tagOrder.push(tagId);
    if (!Array.isArray(kws)) continue;
    for (const kw of kws) {
      if (typeof kw !== 'string' || kw.length === 0) continue;
      const kwLower = kw.toLowerCase();
      const entry = keywords.get(kwLower);
      if (entry) {
        if (!entry.tagIds.includes(tagId)) entry.tagIds.push(tagId);
        continue;
      }
      let re: RegExp | null;
      try {
        re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(kw)}(?![\\p{L}\\p{N}])`, 'iu');
      } catch {
        // Fallback для окружений без lookbehind/unicode — семантика: lower.includes(kwLower)
        re = null;
      }
      keywords.set(kwLower, { kwLower, re, tagIds: [tagId] });
    }
  }
  return { keywords, tagOrder };
}

function rebuildCompiledIndex(): void {
  compiledIndex = compileKeywords(userTagsCache);
}

export function invalidateUserTagsCache(): void {
  userTagsCacheTime = 0;
  compiledIndex = { keywords: new Map(), tagOrder: [] };
}

async function getCachedUserTags(): Promise<Record<string, string[]>> {
  const now = Date.now();
  if (now - userTagsCacheTime > USER_TAGS_CACHE_TTL) {
    userTagsCache = await getAllUserDefinedTags();
    userTagsCacheTime = now;
    rebuildCompiledIndex(); // ТЗ-291: перекомпиляция regex — здесь и в invalidate
  }
  return userTagsCache;
}

// ТЗ-291 (отладка/тесты): доступ к индексу без БД
export function getCompiledKeywordIndex(): CompiledKeywordIndex {
  return compiledIndex;
}

export function __setUserTagsCacheTimeForTests(t: number): void {
  userTagsCacheTime = t;
}

// ТЗ-291: метрики горячего пути — сводный лог по итогам прогона NewsProcessor
const TAG_MATCHER_METRICS_EVERY = 1000;
let metricArticles = 0;
let metricRegexTests = 0;
let metricTimeMs = 0;

export function resetTagMatcherMetrics(): void {
  metricArticles = 0;
  metricRegexTests = 0;
  metricTimeMs = 0;
}

export function getTagMatcherMetrics(): { articles: number; uniqueKw: number; regexTests: number; timeMs: number } {
  return { articles: metricArticles, uniqueKw: compiledIndex.keywords.size, regexTests: metricRegexTests, timeMs: metricTimeMs };
}

// ТЗ-292: последний сводный прогон для провайдера tagMatcher (админ-таба
// «Система») — живём рядом со счётчиками, обновляется в report.
let lastMetrics: { articles: number; uniqueKw: number; regexTests: number; timeMs: number } | null = null;

/** Последние метрики завершённого окна прогона (null — прогона ещё не было). */
export function getLastTagMatcherMetrics(): { articles: number; uniqueKw: number; regexTests: number; timeMs: number } | null {
  return lastMetrics;
}

export function reportTagMatcherMetrics(): void {
  if (metricArticles === 0) return;
  const m = getTagMatcherMetrics();
  lastMetrics = m;
  console.log(`[TagMatcher] articles=${m.articles} uniqueKw=${m.uniqueKw} regexTests=${m.regexTests} timeMs=${m.timeMs}`);
  resetTagMatcherMetrics();
}

// Синхронное ядро матчинга (ТЗ-291): один text.toLowerCase() на статью,
// дешёвый includes-фильтр на каждый уникальный keyword, regex.test — только
// прошедшим includes (гейт точности: «газ» в «погасить» не матчит). Порядок
// выдачи = порядок тегов в индексе (идентично старому обходу).
export function matchKeywordsCompiled(text: string, index: CompiledKeywordIndex): string[] {
  const lower = text.toLowerCase();
  const hit = new Set<string>();
  for (const entry of index.keywords.values()) {
    if (!lower.includes(entry.kwLower)) continue;
    if (entry.re === null) {
      // fallback без lookbehind: includes уже прошёл — матч
      for (const tagId of entry.tagIds) hit.add(tagId);
      continue;
    }
    metricRegexTests++;
    if (entry.re.test(lower)) {
      for (const tagId of entry.tagIds) hit.add(tagId);
    }
  }
  const matched: string[] = [];
  for (const tagId of index.tagOrder) {
    if (hit.has(tagId)) matched.push(tagId);
  }
  return matched;
}

export async function matchTagsByKeywords(text: string): Promise<string[]> {
  // Only user-defined tags from DB — no hardcoded keywords
  await getCachedUserTags(); // TTL-перечитка + перекомпиляция индекса внутри

  metricArticles++;
  const start = Date.now();
  const matched = matchKeywordsCompiled(text, compiledIndex);
  metricTimeMs += Date.now() - start;

  // Длительные прогоны (wakeUp-хвост после рестарта) — промежуточный вывод,
  // чтобы шторм мерился, а не гадался
  if (metricArticles % TAG_MATCHER_METRICS_EVERY === 0) {
    reportTagMatcherMetrics();
  }

  return matched;
}

// ═══════════════════════════════════════════════════════════════════════════
// Layer 2: LLM Smart Matching
// ═══════════════════════════════════════════════════════════════════════════

interface LLMTagResult {
  tagId: string;
  confidence: number; // 0-1
  reasoning: string;
}

// Cache for LLM results (hash of text → tags)
function normalizeCachedTags(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    } catch { /* ignore */ }
  }
  return [];
}

async function getLLMCache(textHash: string): Promise<string[] | null> {
  try {
    const result = await query(
      `SELECT tags FROM smart_tag_cache WHERE text_hash = $1 AND ${CACHE_WINDOW_SQL}`,
      [textHash]
    );
    if (result.rows.length > 0) {
      // Аудит ТЗ-279: пустой массив [] («тегов нет») — валидный кэш, иначе каждая
      // пересборка календаря заново дёргала бы платный LLM для всех несматчившихся строк.
      return normalizeCachedTags(result.rows[0].tags);
    }
  } catch { /* ignore */ }
  return null;
}

async function saveLLMCache(textHash: string, tags: string[]): Promise<void> {
  try {
    await query(
      `INSERT INTO smart_tag_cache (text_hash, tags) VALUES ($1, $2)
       ON CONFLICT (text_hash) DO UPDATE SET tags = $2, created_at = NOW()`,
      [textHash, tags]
    );
  } catch { /* ignore */ }
}

// ═══════════════════════════════════════════════════════════════════════════
// Batch cache access + shared LLM JSON parser
// ═══════════════════════════════════════════════════════════════════════════

function parseJsonFromLLM(content: string): any {
  let raw = content.trim();
  // Strip markdown code fences if present
  raw = raw.replace(/^```json\s*/, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(raw);
  } catch (e1) {
    let fixed = raw.replace(/\\\\/g, '__ESC__');
    fixed = fixed.replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t');
    fixed = fixed.replace(/__ESC__/g, '\\\\');
    return JSON.parse(fixed);
  }
}

async function getLLMCacheBatch(textHashes: string[]): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>();
  if (textHashes.length === 0) return result;
  try {
    const cacheCond = USE_SQLITE
      ? `text_hash IN (${textHashes.map((_, i) => `$${i + 1}`).join(', ')})`
      : `text_hash = ANY($1::text[])`;
    const res = await query(
      `SELECT text_hash, tags FROM smart_tag_cache WHERE ${cacheCond} AND ${CACHE_WINDOW_SQL}`,
      USE_SQLITE ? textHashes : [textHashes]
    );
    for (const row of res.rows) {
      // Пустой [] тоже валидный кэш-hit (см. getLLMCache)
      result.set(row.text_hash, normalizeCachedTags(row.tags));
    }
  } catch { /* ignore */ }
  return result;
}

async function saveLLMCacheBatch(rows: { textHash: string; tags: string[] }[]): Promise<void> {
  if (rows.length === 0) return;
  try {
    const placeholders: string[] = [];
    const params: any[] = [];
    rows.forEach((r, i) => {
      placeholders.push(`($${i * 2 + 1}, $${i * 2 + 2})`);
      params.push(r.textHash, r.tags);
    });
    await query(
      `INSERT INTO smart_tag_cache (text_hash, tags) VALUES ${placeholders.join(', ')}
       ON CONFLICT (text_hash) DO UPDATE SET tags = EXCLUDED.tags, created_at = NOW()`,
      params
    );
  } catch (e: any) {
    console.error('[SmartTags] saveLLMCacheBatch error:', e.message?.slice(0, 100));
  }
}

// Build LLM prompt for tag matching
export function buildTagPrompt(title: string, summary: string, availableTags: string[]): string {
  const tagList = availableTags.map(id => `- ${id}`).join('\n');

  return `Analyze this news article and determine which of the following tags apply.

Article title: ${title.slice(0, 200)}
Article summary: ${summary.slice(0, 400)}

Available tags:
${tagList}

Instructions:
1. Return ONLY a JSON array of tag IDs that apply to this article
2. Be strict — only include tags that are clearly relevant
3. Consider both direct mentions and strong thematic connections
4. Return empty array [] if no tags match

Response format: ["tag1", "tag2"] or []`;
}

// ТЗ-253: builder-функции промптов для каталога методов (A4-A7)
export function buildRelatedTagsPrompt(tagId: string, otherTags: string[]): string {
  return `Given the tag "${tagId}", which of the following tags are semantically related or commonly associated with it?

Candidate tags: ${otherTags.join(', ')}

Instructions:
1. Return ONLY a JSON array of related tag IDs
2. Tags are related if they belong to the same sector, industry, or are commonly mentioned together
3. Be selective — return only strongly related tags (0-5 tags)
4. Return empty array [] if no strong connections exist

Response format: ["tag1", "tag2"] or []`;
}

// Call LLM for smart matching
async function callLLMForTags(title: string, summary: string, availableTags: string[]): Promise<string[]> {
  if (!listAdapters().some(a => a.isConfigured())) {
    console.log('[SmartTags] No LLM provider configured, skipping LLM matching');
    return [];
  }

  if (availableTags.length === 0) {
    console.log('[SmartTags] No tags in DB, skipping LLM matching');
    return [];
  }

  const prompt = buildTagPrompt(title, summary, availableTags);
  const textHash = textHashFor(title, summary);

  // Check cache first
  const cached = await getLLMCache(textHash);
  if (cached) {
    console.log('[SmartTags] LLM cache hit');
    return cached;
  }

  try {
    const result = await chat({
      task: 'SmartTags',
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.6,
      maxTokens: 200,
      json: true,
      timeoutMs: 30000,
    });

    const content = result.content;

    // Extract JSON array from response
    const jsonMatch = content.match(/\[[\s\S]*?\]/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      if (Array.isArray(parsed)) {
        // Filter only valid tag IDs
        const validTags = parsed.filter((t: string) => availableTags.includes(t));
        console.log(`[SmartTags] LLM returned tags: ${validTags.join(', ')}`);
        await saveLLMCache(textHash, validTags);
        return validTags;
      }
    }
  } catch (err: any) {
    console.log(`[SmartTags] LLM error: ${err.message?.slice(0, 100)}`);
  }

  return [];
}

// ═══════════════════════════════════════════════════════════════════════════
// Layer 2 BATCH: 1 LLM call for up to 5 articles
// ═══════════════════════════════════════════════════════════════════════════

export interface TagMatchBatchItem {
  title: string;
  summary: string;
  keywordTags?: string[];
}

export function buildTagPromptBatch(items: TagMatchBatchItem[], availableTags: string[]): string {
  const tagList = availableTags.map(id => `- ${id}`).join('\n');
  const articlesText = items.map((it, i) => {
    return `[${i + 1}] Title: ${it.title.slice(0, 200)}\nSummary: ${it.summary.slice(0, 400)}`;
  }).join('\n\n');

  return `Analyze ${items.length} news articles and determine which tags apply to each.

Available tags:
${tagList}

Articles:
${articlesText}

Instructions:
1. Return ONLY a JSON object with a "results" key
2. "results" must be an array of ${items.length} arrays — one per article, in the SAME order as above
3. Each inner array contains only tag IDs that clearly apply to that article
4. Return empty array [] for an article if no tags match
5. Be strict — only include tags that are clearly relevant

Response format:
{"results": [["tag1"], ["tag2", "tag3"], ...]}`;
}

function parseTagBatchResponse(content: string, expectedLength: number): string[][] {
  const parsed = parseJsonFromLLM(content);
  if (!Array.isArray(parsed?.results)) {
    throw new Error('TagBatch: results not array');
  }
  if (parsed.results.length !== expectedLength) {
    throw new Error(`TagBatch: expected ${expectedLength}, got ${parsed.results.length}`);
  }
  return parsed.results;
}

async function callLLMForTagsBatch(
  items: TagMatchBatchItem[],
  availableTags: string[],
  signal?: AbortSignal
): Promise<string[][]> {
  if (!listAdapters().some(a => a.isConfigured())) {
    console.log('[SmartTags] No LLM provider configured, skipping LLM batch matching');
    return items.map(() => []);
  }

  if (availableTags.length === 0) {
    console.log('[SmartTags] No tags in DB, skipping LLM batch matching');
    return items.map(() => []);
  }

  const prompt = buildTagPromptBatch(items, availableTags);

  const result = await withLlmRetry(
    () => chat({
      task: 'SmartTagsBatch',
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.6,
      maxTokens: 200 * items.length,
      json: true,
      timeoutMs: 30000,
      signal,
    }),
    'SmartTagsBatch'
  );

  const content = result.content;
  const parsedResults = parseTagBatchResponse(content, items.length);
  const tagCounts = parsedResults.map(r => Array.isArray(r) ? r.length : 0);
  console.log(`[SmartTags] LLM batch returned tags for ${items.length} articles: ${tagCounts.join(', ')}`);
  return parsedResults.map((r: any) => {
    if (!Array.isArray(r)) return [];
    return r.filter((t: string) => typeof t === 'string' && availableTags.includes(t));
  });
}

export async function smartMatchTagsBatch(
  items: TagMatchBatchItem[],
  options: { availableTags: string[]; signal?: AbortSignal }
): Promise<string[][]> {
  if (items.length === 0) return [];

  const availableTags = options.availableTags;

  // Layer 1: keyword matching per article (fast, local)
  const keywordTagsPerItem: string[][] = [];
  for (const item of items) {
    const keywordTags = item.keywordTags ?? await matchTagsByKeywords(`${item.title} ${item.summary}`);
    keywordTagsPerItem.push([...new Set(keywordTags)]);
  }

  // Compute text hashes and batch cache lookup
  const textHashes = items.map(item => textHashFor(item.title, item.summary));
  const cacheMap = await getLLMCacheBatch(textHashes);

  // Determine uncached items
  const uncachedItems: { item: TagMatchBatchItem; index: number; textHash: string }[] = [];
  for (let i = 0; i < items.length; i++) {
    if (!cacheMap.has(textHashes[i])) {
      uncachedItems.push({ item: items[i], index: i, textHash: textHashes[i] });
    }
  }

  let llmResultsPerIndex = new Map<number, string[]>();
  let llmCallSucceeded = false;

  if (uncachedItems.length > 0) {
    try {
      const batchResults = await callLLMForTagsBatch(
        uncachedItems.map(u => u.item),
        availableTags,
        options.signal
      );
      llmCallSucceeded = true;
      for (let i = 0; i < uncachedItems.length; i++) {
        llmResultsPerIndex.set(uncachedItems[i].index, batchResults[i] || []);
      }
    } catch (err: any) {
      if (err?.name === 'CanceledError' || err?.code === 'ERR_CANCELED' || err?.message?.includes('aborted')) {
        throw err;
      }
      console.error(`[SmartTags] LLM batch error: ${err.message?.slice(0, 200)}`);
      // Fallback: keyword-only for uncached articles; НЕ кэшируем, чтобы при следующем прогоне снова попробовать LLM
      for (const u of uncachedItems) {
        llmResultsPerIndex.set(u.index, []);
      }
    }
  }

  // Combine keyword + LLM tags and save cache for newly resolved items
  const cacheRows: { textHash: string; tags: string[] }[] = [];
  const result: string[][] = [];
  for (let i = 0; i < items.length; i++) {
    const cached = cacheMap.get(textHashes[i]);
    let llmTags: string[];
    if (cached !== undefined) {
      llmTags = cached;
    } else {
      llmTags = llmResultsPerIndex.get(i) || [];
      // Кэшируем только если LLM-вызов реально отработал (включая валидный пустой ответ).
      // При ошибке LLM не кэшируем — иначе temporary-фейл превратится в 7 дней пустых тегов.
      if (llmCallSucceeded) {
        cacheRows.push({ textHash: textHashes[i], tags: llmTags });
      }
    }
    result.push([...new Set([...keywordTagsPerItem[i], ...llmTags])]);
  }

  await saveLLMCacheBatch(cacheRows);

  return result;
}

// ═══════════════════════════════════════════════════════════════════════════
// Layer 3: LLM-Based Related Tags (replaces hardcoded RELATED_TAGS)
// ═══════════════════════════════════════════════════════════════════════════

// Cache for related tags (tagId → relatedTagIds)
const relatedTagsCache: Map<string, { tags: string[]; time: number }> = new Map();
const RELATED_TAGS_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

/**
 * Get related tags for a given tag using LLM.
 * Dynamically determines semantic connections — no hardcoded mappings.
 */
export async function getRelatedTags(tagId: string, allTagIds?: string[]): Promise<string[]> {
  // Check cache first
  const cached = relatedTagsCache.get(tagId);
  if (cached && Date.now() - cached.time < RELATED_TAGS_CACHE_TTL) {
    return cached.tags;
  }

  if (!listAdapters().some(a => a.isConfigured())) {
    return [];
  }

  // Fetch all tag IDs if not provided
  const availableTags = allTagIds || await getAllTagNames();

  // Exclude the tag itself
  const otherTags = availableTags.filter(t => t !== tagId);
  if (otherTags.length === 0) {
    return [];
  }

  const prompt = buildRelatedTagsPrompt(tagId, otherTags);

  try {
    const result = await chat({
      task: 'RelatedTags',
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.6,
      maxTokens: 150,
      json: true,
      timeoutMs: 15000,
    });

    const content = result.content;
    const jsonMatch = content.match(/\[[\s\S]*?\]/);

    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      if (Array.isArray(parsed)) {
        const validTags = parsed.filter((t: string) => otherTags.includes(t));
        // Cache result
        relatedTagsCache.set(tagId, { tags: validTags, time: Date.now() });
        console.log(`[RelatedTags] LLM related for "${tagId}": ${validTags.join(', ') || 'none'}`);
        return validTags;
      }
    }
  } catch (err: any) {
    console.log(`[RelatedTags] LLM error for "${tagId}": ${err.message?.slice(0, 100)}`);
  }

  return [];
}

// ═══════════════════════════════════════════════════════════════════════════
// Main function: 3-layer matching
// ═══════════════════════════════════════════════════════════════════════════

export async function smartMatchTags(
  title: string,
  summary: string,
  options: { useLLM?: boolean; forceLLM?: boolean; availableTags?: string[] } = {}
): Promise<string[]> {
  const fullText = `${title} ${summary}`;

  // Layer 1: Keyword matching (user-defined tags from DB) — всегда выполняем
  const keywordTags = await matchTagsByKeywords(fullText);

  // Layer 2: LLM matching — по умолчанию ТОЛЬКО если Layer 1 ничего не нашёл (оптимизация).
  // forceLLM=true вызывает Layer 2 даже при непустом Layer 1 (полный pipeline для статей с тегами).
  let llmTags: string[] = [];
  const shouldUseLLM = options.useLLM !== false && listAdapters().some(a => a.isConfigured());
  const needLLM = keywordTags.length === 0 || options.forceLLM === true;
  if (needLLM && shouldUseLLM) {
    const availableTags = options.availableTags ?? await getAllTagNames();
    llmTags = await callLLMForTags(title, summary, availableTags);
  }

  // Union: Layer 1 ∪ Layer 2 (deduplicate)
  const allTags = [...new Set([...keywordTags, ...llmTags])];

  if (allTags.length > 0) {
    const sources: string[] = [];
    if (keywordTags.length > 0) sources.push(`keyword: ${keywordTags.join(',')}`);
    if (llmTags.length > 0) sources.push(`LLM-fallback: ${llmTags.join(',')}`);
    console.log(`[SmartTags] ${allTags.join(', ')} (${sources.join(' + ')}) for "${title.slice(0, 50)}..."`);
  }

  return allTags;
}

export interface SmartMatchTagsWithViaResult {
  tag_ids: string[];
  matched_via: 'keyword' | 'llm' | null;
}

/**
 * Same as smartMatchTags but exposes the matching source:
 *   - 'keyword' if Layer 1 found at least one tag
 *   - 'llm'     if Layer 1 found nothing and LLM returned tags
 *   - null      if nothing matched
 */
export async function smartMatchTagsWithVia(
  title: string,
  summary: string,
  options: { useLLM?: boolean; availableTags?: string[] } = {}
): Promise<SmartMatchTagsWithViaResult> {
  const fullText = `${title} ${summary}`;
  const keywordTags = await matchTagsByKeywords(fullText);

  if (keywordTags.length > 0) {
    return { tag_ids: [...new Set(keywordTags)], matched_via: 'keyword' };
  }

  if (options.useLLM === false || !listAdapters().some(a => a.isConfigured())) {
    return { tag_ids: [], matched_via: null };
  }

  const availableTags = options.availableTags ?? await getAllTagNames();
  if (availableTags.length === 0) {
    return { tag_ids: [], matched_via: null };
  }

  const llmTags = await callLLMForTags(title, summary, availableTags);
  return {
    tag_ids: [...new Set(llmTags)],
    matched_via: llmTags.length > 0 ? 'llm' : null,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// LLM Sentiment Analysis — Investment Analyst Score (-10 to +10)
// BATCH mode: 5 articles per request (5x speedup)
// ═══════════════════════════════════════════════════════════════════════════

export interface SentimentResult {
  sentiment: 'positive' | 'negative' | 'neutral';
  score: number; // -10 to +10
  reasoning: string; // 2 paragraphs from LLM (what happened + why it matters)
}

interface BatchArticle {
  title: string;
  summary: string;
}

const BATCH_SIZE = 5;

export async function analyzeSentimentBatch(articles: BatchArticle[]): Promise<SentimentResult[]> {
  if (!listAdapters().some(a => a.isConfigured())) {
    console.log('[SentimentBatch] No LLM provider configured');
    return articles.map(() => ({ sentiment: 'neutral' as const, score: 0, reasoning: '' }));
  }

  const results: SentimentResult[] = [];

  for (let i = 0; i < articles.length; i += BATCH_SIZE) {
    const batch = articles.slice(i, i + BATCH_SIZE);
    const batchNum = Math.floor(i / BATCH_SIZE) + 1;
    const totalBatches = Math.ceil(articles.length / BATCH_SIZE);

    try {
      console.log(`[SentimentBatch] Processing batch ${batchNum}/${totalBatches} (${batch.length} articles)`);
      const batchResults = await analyzeSentimentBatchChunk(batch);
      results.push(...batchResults);
    } catch (err: any) {
      console.error(`[SentimentBatch] Batch ${batchNum} failed: ${err.message?.slice(0, 100)}`);
      // Fallback: keyword-based for this batch
      for (const a of batch) {
        const sentiment = analyzeSentimentFallback(`${a.title} ${a.summary}`);
        results.push({
          sentiment,
          score: sentiment === 'positive' ? 5 : sentiment === 'negative' ? -5 : 0,
          reasoning: '',
        });
      }
    }
  }

  return results;
}

// ТЗ-253: builder для A5 (сентимент-батч)
export function buildSentimentBatchPrompt(batchSize: number, articlesText: string): string {
  return `You are an experienced investment analyst. Evaluate the sentiment of ${batchSize} financial news articles from an investor's perspective.

${articlesText}

For each article, rate sentiment on scale -10 to +10:
-10 = Catastrophic (bankruptcy, massive fraud)
-5 = Strong negative (major losses, sanctions)
-1 = Mild negative (minor setback)
0 = Neutral (no significant impact)
+1 = Mild positive (small contract, minor growth)
+5 = Strong positive (major deal, strong earnings)
+10 = Maximum positive (acquisition at premium, record profits)

Return ONLY a JSON object with "results" key containing an array (one object per article, in same order):
{"results": [
  {"score": 5, "reasoning": "Apple отчиталась о рекордной выручке в $120 млрд, превысив прогнозы на 25% благодаря сильному спросу на iPhone в Китае.\\n\\nДля инвесторов Apple это сигнализирует о продолжающемся росте сервисного сегмента и уверенных позициях на китайском рынке, что, вероятно, поддержит рост акций в ближайших торговых сессиях."}
]}

Rules:
1. Return EXACTLY ${batchSize} objects — same order as articles above
2. Each reasoning: 2 paragraphs separated by \\n\\n. P1 = facts (what happened). P2 = investment significance (why it matters to investors).
3. **ALL reasoning MUST be in Russian**
4. Consider ONLY investor perspective (layoff may be positive for investors = cost cutting)
5. Lawsuits = always negative
6. Return ONLY JSON, no markdown, no extra text`;
}

async function analyzeSentimentBatchChunk(batch: BatchArticle[]): Promise<SentimentResult[]> {
  // Build numbered prompt
  let articlesText = '';
  batch.forEach((a, i) => {
    articlesText += `\n[${i + 1}] Title: ${a.title.slice(0, 150)}\nSummary: ${a.summary.slice(0, 250)}\n`;
  });

  const prompt = buildSentimentBatchPrompt(batch.length, articlesText);

  const result = await withLlmRetry(
    () => chat({
      task: 'SentimentBatchChunk',
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.6,
      maxTokens: 200 * batch.length,
      json: true,
      timeoutMs: 30000,
    }),
    'SentimentBatchChunk'
  );

  const content = result.content;
  console.log(`[SentimentBatch] Raw: "${content.slice(0, 200)}..."`);

  // Parse JSON: { results: [{score, reasoning}, ...] }
  const results: SentimentResult[] = [];
  try {
    const match = content.match(/\{[\s\S]*\}/);
    if (match) {
      const parsed = JSON.parse(match[0]);
      const items = parsed.results || parsed;
      const arr = Array.isArray(items) ? items : [];
      for (const item of arr) {
        const score = typeof item.score === 'number'
          ? Math.max(-10, Math.min(10, Math.round(item.score)))
          : 0;
        // Support both formats: reasoning string (\n\n separated) and reasoning_p1/p2/p3 fields
        let reasoning: string;
        if (typeof item.reasoning === 'string' && item.reasoning.length > 0) {
          reasoning = item.reasoning.slice(0, 500);
        } else {
          const p1 = item.reasoning_p1 || '';
          const p2 = item.reasoning_p2 || '';
          const p3 = item.reasoning_p3 || '';
          reasoning = [p1, p2, p3].filter(Boolean).join('\n\n').slice(0, 500);
        }
        let sentiment: 'positive' | 'negative' | 'neutral';
        if (score <= -1) sentiment = 'negative';
        else if (score >= 1) sentiment = 'positive';
        else sentiment = 'neutral';
        results.push({ sentiment, score, reasoning });
      }
    }
  } catch (e) {
    console.error(`[SentimentBatch] Parse error: ${(e as Error).message?.slice(0, 100)}`);
  }

  // Fill missing results with fallback
  while (results.length < batch.length) {
    const idx = results.length;
    const a = batch[idx];
    const sentiment = analyzeSentimentFallback(`${a.title} ${a.summary}`);
    results.push({
      sentiment,
      score: sentiment === 'positive' ? 5 : sentiment === 'negative' ? -5 : 0,
      reasoning: '',
    });
  }

  // Trim if too many
  const finalResults = results.slice(0, batch.length);
  console.log(`[SentimentBatch] Batch done: ${finalResults.length} results`);
  return finalResults;
}

// Fallback keyword-based sentiment (local, no API)
function analyzeSentimentFallback(text: string): 'positive' | 'negative' | 'neutral' {
  const positiveWords = ['рост', 'прибыль', 'рекорд', 'превысил', 'успех', 'позитив', 'повышение', 'рали', 'bull'];
  const negativeWords = ['падение', 'убыток', 'кризис', 'снижение', 'крах', 'негатив', 'санкции', 'bear', 'крах'];

  const lower = text.toLowerCase();
  let score = 0;
  positiveWords.forEach(w => { if (lower.includes(w)) score++ });
  negativeWords.forEach(w => { if (lower.includes(w)) score-- });

  if (score > 0) return 'positive';
  if (score < 0) return 'negative';
  return 'neutral';
}

// ═══════════════════════════════════════════════════════════════════════════
// Single-article sentiment (kept for backward compatibility)
// ═══════════════════════════════════════════════════════════════════════════

export async function analyzeSentimentLLM(title: string, summary: string): Promise<SentimentResult> {
  const results = await analyzeSentimentBatch([{ title, summary }]);
  return results[0];
}

// Parse sentiment score + reasoning from LLM response
function parseSentimentResponse(content: string): { score: number; reasoning: string } {
  let score = 0;
  let reasoning = '';
  try {
    const match = content.match(/\{[\s\S]*?\}/);
    if (match) {
      const parsed = JSON.parse(match[0]);
      score = typeof parsed.score === 'number' ? Math.max(-10, Math.min(10, Math.round(parsed.score))) : 0;
      reasoning = typeof parsed.reasoning === 'string' ? parsed.reasoning.slice(0, 500) : '';
    }
  } catch {
    const numMatch = content.match(/(-?\d+)/);
    if (numMatch) {
      score = Math.max(-10, Math.min(10, parseInt(numMatch[1])));
    }
  }
  return { score, reasoning };
}

// ═══════════════════════════════════════════════════════════════════════════
// Tag Impact Analysis — how does the news affect each tag?
// BATCH mode: 5 articles per request (5x speedup)
// ═══════════════════════════════════════════════════════════════════════════

export interface TagImpact {
  tag: string;
  score: number; // -10..+10: how the news affects this specific tag
  reasoning: string;
}

interface TagImpactBatchItem {
  title: string;
  summary: string;
  tags: string[];
}

export async function analyzeTagImpactBatch(items: TagImpactBatchItem[]): Promise<TagImpact[][]> {
  if (!listAdapters().some(a => a.isConfigured()) || items.length === 0) {
    return items.map(it => it.tags.map(t => ({ tag: t, score: 0, reasoning: '' })));
  }

  const results: TagImpact[][] = [];

  for (let i = 0; i < items.length; i += BATCH_SIZE) {
    const batch = items.slice(i, i + BATCH_SIZE);
    const batchNum = Math.floor(i / BATCH_SIZE) + 1;
    const totalBatches = Math.ceil(items.length / BATCH_SIZE);

    try {
      console.log(`[TagImpactBatch] Processing batch ${batchNum}/${totalBatches} (${batch.length} articles)`);
      const batchResults = await analyzeTagImpactBatchChunk(batch);
      results.push(...batchResults);
    } catch (err: any) {
      console.error(`[TagImpactBatch] Batch ${batchNum} failed: ${err.message?.slice(0, 100)}`);
      // Fallback: neutral for all tags in this batch
      for (const it of batch) {
        results.push(it.tags.map(t => ({ tag: t, score: 0, reasoning: '' })));
      }
    }
  }

  return results;
}

// ТЗ-253: builder для A6 (tag impact батч)
export function buildTagImpactBatchPrompt(batchSize: number, articlesText: string): string {
  return `Analyze how each financial news article affects its tags. Return score (-10..+10) + brief reasoning for EACH tag.

${articlesText}

Return ONLY a JSON object with "results" key. Each element in results is an array of tag impacts for that article, in SAME order as articles above:
{"results": [
  [{"tag":"tesla","score":-5,"reasoning":"Акции упали на фоне слабых поставок"}, {"tag":"nvda","score":0,"reasoning":"Прямого влияния нет"}],
  [{"tag":"apple","score":8,"reasoning":"Сильная отчётность превзошла прогнозы"}]
]}

Rules:
1. Return EXACTLY ${batchSize} inner arrays — same order as articles
2. Each inner array must have one object per tag from that article
3. **ALL reasoning MUST be in Russian**
4. Consider ONLY investor perspective
5. Return ONLY JSON array, no markdown, no extra text`;
}

async function analyzeTagImpactBatchChunk(batch: TagImpactBatchItem[]): Promise<TagImpact[][]> {
  // Build numbered prompt with all articles and their tags
  let articlesText = '';
  batch.forEach((it, i) => {
    articlesText += `\n[${i + 1}] Title: ${it.title.slice(0, 120)}\nSummary: ${it.summary.slice(0, 200)}\nTags: ${it.tags.join(', ')}\n`;
  });

  const prompt = buildTagImpactBatchPrompt(batch.length, articlesText);

  const result = await withLlmRetry(
    () => chat({
      task: 'TagImpactBatchChunk',
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.6,
      maxTokens: 300 * batch.length,
      json: true,
      timeoutMs: 30000,
    }),
    'TagImpactBatchChunk'
  );

  const content = result.content;
  console.log(`[TagImpactBatch] Raw: "${content.slice(0, 200)}..."`);

  // Parse JSON: { results: [[{tag, impact, reasoning}], ...] }
  const results: TagImpact[][] = [];
  try {
    const match = content.match(/\{[\s\S]*\]/);
    if (match) {
      const parsed = JSON.parse(match[0]);
      const items = parsed.results || parsed;
      const arr = Array.isArray(items) ? items : [];
      for (const itemArr of arr) {
        if (Array.isArray(itemArr)) {
          const impacts: TagImpact[] = itemArr
            .filter((p: any) => p && typeof p.tag === 'string')
            .map((p: any) => ({
              tag: p.tag,
              score: typeof p.score === 'number' ? p.score : 0,
              reasoning: typeof p.reasoning === 'string' ? p.reasoning.slice(0, 200) : '',
            }));
          results.push(impacts);
        } else {
          results.push([]);
        }
      }
    }
  } catch (e) {
    console.error(`[TagImpactBatch] Parse error: ${(e as Error).message?.slice(0, 100)}`);
  }

  // Fill missing results
  while (results.length < batch.length) {
    const idx = results.length;
    results.push(batch[idx].tags.map(t => ({ tag: t, score: 0, reasoning: '' })));
  }

  return results.slice(0, batch.length);
}

// Single-article tag impact (backward compatibility)
export async function analyzeTagImpact(title: string, summary: string, tags: string[]): Promise<TagImpact[]> {
  const results = await analyzeTagImpactBatch([{ title, summary, tags }]);
  return results[0];
}

// ═══════════════════════════════════════════════════════════════════════════
// UNIFIED BATCH — 1 LLM request = sentiment + tag_impact + is_political
// Replaces 2-3 separate calls with 1 call. 2-3x speedup.
// ═══════════════════════════════════════════════════════════════════════════

export interface UnifiedResult {
  sentiment: 'positive' | 'negative' | 'neutral';
  score: number; // -10..+10
  reasoning: string; // 3 paragraphs: facts + direct impact + secondary effects
  is_political: boolean;
  article_type: 'micro' | 'macro';
  tag_impacts: TagImpact[];
  // Internal fields for LLM tracking (not returned to frontend)
  _llmSource?: string;        // 'llm' | 'llm-partial' | 'llm-empty'
  _llmBatchSize?: number;     // total articles in batch
  _llmResultsCount?: number;  // how many results LLM returned
  _llmRaw?: string;           // preview of raw LLM response
  _llmErrorType?: string;     // error classification for catch block
  _llmErrorMsg?: string;      // error message for catch block
}

interface UnifiedBatchItem {
  title: string;
  summary: string;
  tags: string[];
}

export async function analyzeUnifiedBatch(items: UnifiedBatchItem[], signal?: AbortSignal): Promise<UnifiedResult[]> {
  if (!listAdapters().some(a => a.isConfigured()) || items.length === 0) {
    return items.map(() => ({
      sentiment: 'neutral' as const, score: 0, reasoning: '', is_political: false, article_type: 'micro' as const, tag_impacts: [],
    }));
  }

  const results: UnifiedResult[] = [];
  for (let i = 0; i < items.length; i += BATCH_SIZE) {
    const batch = items.slice(i, i + BATCH_SIZE);
    // FIX: пробрасываем ошибку наверх — пусть catch в cron.ts обрабатывает
    // и пишет в llm_batches. Не поглощаем ошибку здесь.
    const batchResults = await analyzeUnifiedBatchChunk(batch, signal);
    results.push(...batchResults);
  }
  return results;
}

// ТЗ-253: builder для A7 (unified-анализ Bridgewater)
export function buildUnifiedBatchPrompt(batchSize: number, articlesText: string): string {
  return `You are a senior portfolio manager at Bridgewater Associates. Analyze ${batchSize} financial news articles from a STRICT INVESTOR perspective.

For each article you MUST provide:

1. **article_type** ("micro" | "macro"): Company-specific news (micro) or economy/politics/markets (macro)?
2. **sentiment score** (-10 to +10): Use this EXACT scale:

   MICRO (company-specific) — full scale:
   -10 = Catastrophe: bankruptcy, massive fraud, license revoked, bond default
    -8 = Severe crisis: major sanctions ($1B+), criminal CEO investigation, product ban
    -5 = Significant negative: losses >20% vs forecast, dividend cut 50%+, major recall
    -3 = Moderate negative: growth slowdown, client exodus, regulatory fine
    -1 = Minor negative: small fine, slight guidance reduction
     0 = Neutral: in-line report, pure informational news
    +1 = Minor positive: small contract, slight guidance raise
    +3 = Moderate positive: buyback, new market entry, partnership
    +5 = Significant positive: earnings beat >20%, $5B+ contract, FDA approval
    +8 = Strong positive: industry-transforming strategic partnership
   +10 = Maximum: acquisition 50%+ premium, sector-defining breakthrough

   MACRO (economy/politics) — score ALWAYS 0, sentiment "neutral". Detailed tag_impacts show WHO benefits/suffers.

3. **reasoning** (3 paragraphs separated by \\n\\n, **ALL TEXT IN RUSSIAN**):
   Paragraph 1: What happened — factual summary (1-2 sentences)
   Paragraph 2: Direct investment impact — why it matters to holders of affected assets
   Paragraph 3: Secondary/cascade effects — implications for suppliers, competitors, and the broader sector

4. **is_political** (true/false)
5. **tag_impacts**: For EACH tag — impact + why (1 sentence with numbers, **IN RUSSIAN**)

   Context-aware rules:
   - M&A: target = positive (+5..+10), acquirer = ambiguous (-2..+5)
   - Layoff for restructuring = positive. Layoff for demand collapse = negative
   - Oil UP: oil companies positive, airlines negative
   - Competitor's failure: positive for market leader

Articles:
${articlesText}

Return ONLY JSON with "results" array:
{"results": [{"score": 5, "article_type": "micro", "reasoning": "Apple отчиталась о рекордной прибыли в $2.18 на акцию за Q3, превысив прогнозы аналитиков на 15%. Выручка выросла на 8% г/г до $94.9 млрд благодаря сильным продажам iPhone 16.\\n\\nДля акционеров Apple это сильный позитивный сигнал. Превышение прогнозов подтверждает стратегию премиального ценообразования и устойчивый спрос несмотря на экономические трудности. Дивиденды остаются надёжными.\\n\\nКонкуренты вроде Samsung столкнутся с давлением, чтобы соответствовать результатам Apple. Поставщики (TSMC, Foxconn) выиграют от увеличения заказов. Технологический сектор в целом может получить позитивный импульс.", "is_political": false, "tag_impacts": [{"tag": "apple", "score": 8, "reasoning": "Прибыль превысила прогнозы на 15%"}]}]}

MANDATORY:
- EXACTLY ${batchSize} objects
- MICRO: full -10..+10 scale. MACRO: score ALWAYS 0
- Reasoning MUST have 3 paragraphs separated by \\n\\n
- **ALL reasoning and tag_impact reasoning MUST be in Russian**
- Tag impacts MUST be context-aware
- ONLY JSON, no markdown`;
}

async function analyzeUnifiedBatchChunk(batch: UnifiedBatchItem[], signal?: AbortSignal): Promise<UnifiedResult[]> {
  let articlesText = '';
  batch.forEach((it, idx) => {
    articlesText += `\n[${idx + 1}] Title: ${it.title.slice(0, 120)}\nSummary: ${it.summary.slice(0, 200)}\nTags: ${it.tags.join(', ')}\n`;
  });

  const prompt = buildUnifiedBatchPrompt(batch.length, articlesText);

  console.log(`[UnifiedBatch] Prompt: ${prompt.length} chars for ${batch.length} articles`);

  const result = await withLlmRetry(
    () => chat({
      task: 'UnifiedBatchChunk',
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.6,
      // ТЗ-217: maxTokens поднят с 800×n до 3000×n (решение владельца 2026-12-04) —
      // 3 paragraphs reasoning + detailed tag_impacts не влезали в 800×n на длинных статьях
      maxTokens: 3000 * batch.length,
      json: true,
      timeoutMs: 60000, // эмпирика: 30–35 с на коротких, в проде с длинным Bridgewater-промптом 35–45 с
      signal,
    }),
    'UnifiedBatchChunk'
  );

  const content = result.content;
  lastLlmRawContent = content;
  lastLlmTimestamp = new Date().toISOString();
  console.log(`[UnifiedBatch] Raw (${content.length} chars): "${content.slice(0, 300)}..."`);

  // Parse JSON: { results: [{score, reasoning, is_political, tag_impacts}] }
  // LLM returns JSON with physical newlines inside strings — two-pass parsing
  const results: UnifiedResult[] = [];
  const batchSize = batch.length;  // Available outside try for while-loop
  let resultsCount = 0;            // Will be set after parsing
  let raw = content.trim();
  try {
    // Strip markdown code fences if present
    raw = raw.replace(/^```json\s*/, '').replace(/\s*```$/, '');
    // Pass 1: try JSON.parse as-is (handles \n only between keys)
    // Pass 2: if failed, fix physical newlines inside strings
    let parsed: any;
    try {
      parsed = JSON.parse(raw);
    } catch (e1) {
      let fixed = raw.replace(/\\\\/g, '__ESC__');
      fixed = fixed.replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t');
      fixed = fixed.replace(/__ESC__/g, '\\\\');
      parsed = JSON.parse(fixed);
    }
    const items = parsed.results || parsed;
    const arr = Array.isArray(items) ? items : [];
    resultsCount = arr.length;
    console.log(`[UnifiedBatch] Parsed ${resultsCount}/${batchSize} results`);

    // Handle empty results
    if (resultsCount === 0) {
      console.error('[UnifiedBatch] LLM returned empty results array');
      return batch.map(it => ({
        sentiment: 'neutral' as const, score: 0, reasoning: '',
        is_political: false, article_type: 'micro' as const,
        tag_impacts: it.tags.map(t => ({ tag: t, score: 0, reasoning: '' })),
        _llmSource: 'llm-empty',
        _llmRaw: content.slice(0, 500),
        _llmBatchSize: batchSize,
        _llmResultsCount: 0,
      }));
    }

    // Warn on partial results
    if (resultsCount < batchSize) {
      console.warn(`[UnifiedBatch] Partial: ${resultsCount}/${batchSize} results`);
    }

    for (const item of arr) {
      const score = typeof item.score === 'number' ? Math.max(-10, Math.min(10, Math.round(item.score))) : 0;
      // Reasoning: plain string with \n\n as paragraph separator (no escaping needed)
      let reasoning: string;
      if (typeof item.reasoning === 'string' && item.reasoning.length > 0) {
        reasoning = item.reasoning.slice(0, 500);
      } else {
        const p1 = item.reasoning_p1 || '';
        const p2 = item.reasoning_p2 || '';
        const p3 = item.reasoning_p3 || '';
        reasoning = [p1, p2, p3].filter(Boolean).join('\n\n').slice(0, 500);
      }
      const is_political = item.is_political === true;
      const article_type = item.article_type === 'macro' ? 'macro' as const : 'micro' as const;
      let sentiment: 'positive' | 'negative' | 'neutral';
      if (score <= -1) sentiment = 'negative';
      else if (score >= 1) sentiment = 'positive';
      else sentiment = 'neutral';

      const tag_impacts: TagImpact[] = (Array.isArray(item.tag_impacts) ? item.tag_impacts : [])
        .filter((p: any) => p && typeof p.tag === 'string')
        .map((p: any) => ({
          tag: p.tag,
          score: typeof p.score === 'number' ? p.score : 0,
          reasoning: typeof p.reasoning === 'string' ? p.reasoning.slice(0, 200) : '',
        }));

      results.push({
        sentiment, score, reasoning, is_political, article_type, tag_impacts,
        _llmBatchSize: batchSize,
        _llmResultsCount: resultsCount,
        _llmSource: resultsCount < batchSize ? 'llm-partial' : 'llm',
        _llmRaw: content.slice(0, 500),
      });
    }
  } catch (e) {
    const errMsg = `[UnifiedBatch] Parse error: ${(e as Error).message?.slice(0, 200)} | raw_length=${content.length} | raw_preview="${content.slice(0, 300)}"`;
    lastLlmParseError = errMsg;
    console.error(errMsg);
  }

  // FIX v3: Mark fallback articles as partial when some results were returned
  while (results.length < batch.length) {
    const idx = results.length;
    const fallbackResult: any = {
      sentiment: 'neutral', score: 0, reasoning: '',
      is_political: false, article_type: 'micro',
      tag_impacts: batch[idx].tags.map(t => ({ tag: t, score: 0, reasoning: '' })),
    };
    if (resultsCount > 0) {
      // Some results parsed, but not enough for all articles
      fallbackResult._llmSource = 'llm-partial';
      fallbackResult._llmBatchSize = batchSize;
      fallbackResult._llmResultsCount = resultsCount;
      fallbackResult._llmRaw = content.slice(0, 500);
    } else {
      // Parse failure or totally empty (empty case is handled above, so this is parse failure)
      fallbackResult._llmSource = 'llm-parse-error';
      fallbackResult._llmErrorType = 'llm-error';
      fallbackResult._llmErrorMsg = lastLlmParseError || 'parse failed';
      fallbackResult._llmBatchSize = batchSize;
      fallbackResult._llmResultsCount = 0;
      fallbackResult._llmRaw = content.slice(0, 500);
    }
    results.push(fallbackResult);
  }
  return results.slice(0, batch.length);
}
