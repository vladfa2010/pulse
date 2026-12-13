/**
 * =============================================================================
 * PULSE — Proactive engine: проактивный поиск новостей по тегам (ТЗ-256 v12)
 * =============================================================================
 *
 * Отдельный блок рядом с NewsSourceManager: ищет новости по включённым тегам
 * через LLM webSearch → второй адаптер → Yandex + RSS сайтов карточки тега,
 * прогоняет находки через свежесть → blocked_domains/SSRF → дедуп → LLM-гейт
 * и кладёт в общий пул news (source='proactive', matched_tags=[tag_id]).
 */
import crypto from 'crypto';
import { query } from '../config/db';
import { chat, webSearch } from './llm/client';
import { resolveActiveAdapter, defaultAdapterId, listAdapters } from './llm/registry';
import { recordUsage } from './llm/usage';
import type { SearchSource } from './llm/types';
import { yandexSearch } from './yandexSearch';
import { normalizeUrl } from '../utils/normalizeUrl';
import { broadcastRefresh } from './sse';
import { getProactiveSettings, type ProactiveSettings } from './proactiveSettings';
import { safeFetch, SafeFetchError } from './safeFetch';
import { fetchSingleRSS } from './rssFetcher';
import type { RssSource } from './rssSources';

const USE_SQLITE = process.env.USE_SQLITE === 'true';
const QUERY_CAP = 500;
const CYCLE_BUDGET_MS = 8 * 60 * 1000;
const RSS_DISCOVERY_PATHS = ['/feed', '/rss', '/news/rss', '/rss.xml'];

export const FINDINGS_DECISIONS = [
  'accepted',
  'rejected_duplicate',
  'rejected_low_score',
  'rejected_unreachable',
  'rejected_fetch_fail',
] as const;

export const SERVICE_DECISIONS = [
  'rss_not_found',
  'rss_fetch_fail',
  'skipped_empty_query',
  'tag_error',
] as const;

export const ALL_PROACTIVE_DECISIONS = [...FINDINGS_DECISIONS, ...SERVICE_DECISIONS] as const;
export type ProactiveDecision = typeof ALL_PROACTIVE_DECISIONS[number];

export interface ProactiveCycleResult {
  scanned: number;
  accepted: number;
  rejected: number;
}

export interface ProactiveStatus {
  running: boolean;
  started_at: string | null;
  run_id: string | null;
  last_result: ProactiveCycleResult | null;
  last_error: string | null;
}

interface ProactiveTagRow {
  tag_id: string;
  tag_name: string;
  enriched_data: unknown;
  proactive_prompt: string | null;
  proactive_rss: string | null;
}

interface LogEntry {
  run_id: string;
  tag_id: string;
  provider: string;
  decision: ProactiveDecision;
  query?: string | null;
  found_url?: string | null;
  found_title?: string | null;
  score?: number | null;
  news_id?: string | null;
  error?: string | null;
}

interface FindingContext {
  tagId: string;
  tagContext: string;
  runId: string;
  queryText: string;
  settings: ProactiveSettings;
  shouldStop?: () => boolean;
}

let isRunning = false;
let currentRunId: string | null = null;
let currentStartedAt: string | null = null;
let lastResult: ProactiveCycleResult | null = null;
let lastError: string | null = null;

export function isProactiveRunning(): boolean {
  return isRunning;
}

export function getProactiveStatus(): ProactiveStatus {
  return {
    running: isRunning,
    started_at: currentStartedAt,
    run_id: currentRunId,
    last_result: lastResult,
    last_error: lastError,
  };
}

export function parseEnrichedData(raw: unknown): Record<string, any> {
  let val = raw;
  if (typeof val === 'string') {
    try { val = JSON.parse(val); } catch { return {}; }
  }
  return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, any>) : {};
}

export function buildProactiveQuery(tag: ProactiveTagRow, template: string): string {
  const ed = parseEnrichedData(tag.enriched_data);
  const synonyms = Array.isArray(ed.synonyms_ru)
    ? ed.synonyms_ru.filter((s: unknown) => typeof s === 'string' && s.trim()).slice(0, 3).join(' ')
    : '';
  const values: Record<string, string> = {
    tag_name: tag.tag_name || '',
    ticker: typeof ed.ticker === 'string' ? ed.ticker : '',
    synonyms,
    prompt: tag.proactive_prompt || '',
  };
  return template
    .replace(/\{(tag_name|ticker|synonyms|prompt)\}/g, (_, key: string) => values[key] || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, QUERY_CAP);
}

export function isFreshEnough(dateStr: string | null | undefined, maxAgeDays: number): boolean {
  if (maxAgeDays <= 0 || !dateStr) return true;
  const ts = Date.parse(dateStr);
  if (Number.isNaN(ts)) return true;
  return ts >= Date.now() - maxAgeDays * 86_400_000;
}

export function isHttpSuccess(status: number): boolean {
  return status >= 200 && status < 300;
}

async function writeLog(entry: LogEntry): Promise<void> {
  await query(
    `INSERT INTO proactive_log (id, run_id, tag_id, provider, query, found_url, found_title, decision, score, news_id, error)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      crypto.randomUUID(),
      entry.run_id,
      entry.tag_id,
      (entry.provider || '-').slice(0, 20),
      entry.query ?? null,
      entry.found_url ?? null,
      entry.found_title ?? null,
      entry.decision,
      entry.score ?? null,
      entry.news_id ?? null,
      entry.error ?? null,
    ],
  );
}

async function searchForTag(queryText: string, count: number): Promise<SearchSource[]> {
  const errors: string[] = [];
  let anyChannelOk = false;
  let usedFirstId = defaultAdapterId;
  try {
    const active = await resolveActiveAdapter();
    usedFirstId = active.search ? active.id : defaultAdapterId;
  } catch {
    // resolveActiveAdapter fail-closed на kimi
  }

  try {
    const res = await webSearch({ query: queryText, count, task: 'ProactiveSearch' });
    anyChannelOk = true;
    if (res.length > 0) return res;
  } catch (err: any) {
    errors.push(`step1(${usedFirstId}): ${err?.message || err}`);
    console.warn(`[Proactive] search step 1 (${usedFirstId}) failed: ${err?.message}`);
  }

  const other = listAdapters().find((a) => a.id !== usedFirstId && !!a.search && a.isConfigured());
  if (other?.search) {
    try {
      const res = await other.search(queryText, count, 'ProactiveSearch');
      anyChannelOk = true;
      const pricing = other.pricing();
      recordUsage({
        provider: other.id,
        model: other.defaultModel(),
        task: 'ProactiveSearch',
        input: 0,
        output: 0,
        searchCalls: 1,
        cost: pricing.searchUsdPerCall,
      }).catch((e) => console.warn(`[LLM] usage write failed: ${e.message}`));
      if (res.length > 0) return res;
    } catch (err: any) {
      errors.push(`step2(${other.id}): ${err?.message || err}`);
      console.warn(`[Proactive] search step 2 (${other.id}) failed: ${err?.message}`);
    }
  }

  const yandex = await yandexSearch(queryText, 'SEARCH_TYPE_RU');
  if (!yandex.error) anyChannelOk = true;
  if (yandex.sources.length > 0) {
    return yandex.sources.map((s) => ({
      title: s.title,
      url: s.url,
      snippet: s.snippet,
      date: s.date ?? null,
      engine: s.engine,
    }));
  }
  if (yandex.error) {
    errors.push(`yandex: ${yandex.error}`);
  }
  // Если ни один сконфигурированный канал не отработал штатно — это tag_error, а не «0 находок»
  if (errors.length > 0 && !anyChannelOk) {
    throw new Error(`Search channels failed: ${errors.join('; ').slice(0, 400)}`);
  }
  return [];
}

async function findExistingNews(url: string, urlNormalized: string, contentHash: string): Promise<string | null> {
  const byUrl = await query(`SELECT id FROM news WHERE url = $1 LIMIT 1`, [url]);
  if (byUrl.rows.length > 0) return byUrl.rows[0].id;
  const byHash = await query(`SELECT id FROM news WHERE content_hash = $1 LIMIT 1`, [contentHash]);
  if (byHash.rows.length > 0) return byHash.rows[0].id;
  const byNorm = await query(`SELECT id FROM news WHERE url_normalized = $1 LIMIT 1`, [urlNormalized]);
  if (byNorm.rows.length > 0) return byNorm.rows[0].id;
  return null;
}

async function attachTagToExisting(newsId: string, tagId: string): Promise<void> {
  if (USE_SQLITE) {
    const r = await query(`SELECT matched_tags FROM news WHERE id = $1`, [newsId]);
    let tags: string[] = [];
    try { tags = JSON.parse(r.rows[0]?.matched_tags || '[]'); } catch { tags = []; }
    if (!tags.includes(tagId)) {
      tags.push(tagId);
      await query(`UPDATE news SET matched_tags = $1 WHERE id = $2`, [JSON.stringify(tags), newsId]);
    }
    return;
  }
  await query(
    `UPDATE news SET matched_tags = array_append(COALESCE(matched_tags, '{}'::text[]), $2)
     WHERE id = $1 AND NOT ($2 = ANY(COALESCE(matched_tags, '{}'::text[])))`,
    [newsId, tagId],
  );
  await query(
    `INSERT INTO news_tag_links (news_id, tag_id, link_source) VALUES ($1, $2, 'proactive')
     ON CONFLICT (news_id, tag_id, link_source) DO NOTHING`,
    [newsId, tagId],
  );
}

async function gateFinding(
  finding: { title: string; snippet: string; date: string | null },
  tagContext: string,
): Promise<{ score: number | null; reason: string }> {
  const messages = [
    {
      role: 'system',
      content: 'Ты — фильтр релевантности новостей PULSE. Оцени от 0 до 100, насколько находка релевантна тегу и является свежей деловой новостью. Понижай score устаревших событий, рекламы, подборок без новости и нерелевантных страниц. Ответь строго JSON {"score": 0..100, "reason": "..."}.',
    },
    {
      role: 'user',
      content: `Контекст тега: ${tagContext}\n\nЗаголовок: ${finding.title}\nДата: ${finding.date || 'неизвестна'}\nСниппет: ${finding.snippet}`,
    },
  ];
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await chat({
        task: 'ProactiveGate',
        json: true,
        maxTokens: 300,
        timeoutMs: 20_000,
        maxRetries: 0,
        messages,
      });
      const parsed = JSON.parse(res.content);
      const rawScore = typeof parsed.score === 'number' ? parsed.score : Number(parsed.score);
      if (Number.isFinite(rawScore)) {
        return {
          score: Math.max(0, Math.min(100, Math.round(rawScore))),
          reason: String(parsed.reason || '').slice(0, 300),
        };
      }
    } catch {
      // один повтор по контракту 2.5
    }
  }
  return { score: null, reason: 'invalid gate JSON' };
}

async function insertProactiveNews(
  finding: { title: string; url: string; snippet: string; date: string | null },
  tagId: string,
  urlNormalized: string,
  contentHash: string,
): Promise<{ decision: 'accepted' | 'rejected_duplicate'; newsId: string }> {
  const domain = new URL(finding.url).hostname.replace(/^www\./, '').toLowerCase();
  const parsedDate = finding.date ? new Date(finding.date) : null;
  const publishedAt = parsedDate && !Number.isNaN(parsedDate.getTime()) && parsedDate.getTime() <= Date.now()
    ? parsedDate.toISOString()
    : new Date().toISOString();
  const isRu = /[а-яё]/i.test(`${finding.title} ${finding.snippet}`);
  const titleOriginal = finding.title.slice(0, 1000);
  const summaryOriginal = finding.snippet.slice(0, 2000);

  if (USE_SQLITE) {
    const id = crypto.randomUUID();
    await query(
      `INSERT INTO news (
         id, title_original, title_ru, summary_original, summary_ru,
         source, source_id, source_type, url, url_normalized, content_hash,
         all_sources, source_count, published_at, lang_original,
         matched_tags, needs_translation, sentiment_source, fetched_at
       ) VALUES ($1, $2, $3, $4, $5, 'proactive', 'proactive', 'api_search', $6, $7, $8, $9, 1, $10, $11, $12, 1, NULL, $13)
       ON CONFLICT (url) DO NOTHING`,
      [
        id, titleOriginal, isRu ? titleOriginal : null, summaryOriginal, isRu ? summaryOriginal : null,
        finding.url, urlNormalized, contentHash, JSON.stringify([domain]), publishedAt, isRu ? 'ru' : 'en',
        JSON.stringify([tagId]), new Date().toISOString(),
      ],
    );
    const check = await query(`SELECT id FROM news WHERE id = $1`, [id]);
    if (check.rows.length === 0) {
      const existingId = await findExistingNews(finding.url, urlNormalized, contentHash);
      if (existingId) {
        await attachTagToExisting(existingId, tagId);
        return { decision: 'rejected_duplicate', newsId: existingId };
      }
      throw new Error('SQLite insert ignored without matching existing row');
    }
    return { decision: 'accepted', newsId: id };
  }

  try {
    const result = await query(
      `INSERT INTO news (
         title_original, title_ru, summary_original, summary_ru,
         source, source_id, source_type, url, url_normalized, content_hash,
         all_sources, source_count, published_at, lang_original,
         matched_tags, needs_translation, sentiment_source, fetched_at
       ) VALUES ($1, $2, $3, $4, 'proactive', 'proactive', 'api_search', $5, $6, $7, $8, 1, $9, $10, $11, TRUE, NULL, NOW())
       ON CONFLICT (url) DO UPDATE SET
         matched_tags = (
           SELECT array_agg(DISTINCT x)
           FROM unnest(array_cat(COALESCE(news.matched_tags, '{}'::text[]), EXCLUDED.matched_tags)) AS t(x)
         ),
         all_sources = (
           SELECT array_agg(DISTINCT x)
           FROM unnest(array_cat(COALESCE(news.all_sources, '{}'::text[]), EXCLUDED.all_sources)) AS t(x)
         ),
         source_count = (
           SELECT COUNT(DISTINCT x)
           FROM unnest(array_cat(COALESCE(news.all_sources, '{}'::text[]), EXCLUDED.all_sources)) AS t(x)
         )
       RETURNING id, (xmax = 0) AS is_insert`,
      [
        titleOriginal, isRu ? titleOriginal : null, summaryOriginal, isRu ? summaryOriginal : null,
        finding.url, urlNormalized, contentHash, [domain], publishedAt, isRu ? 'ru' : 'en', [tagId],
      ],
    );
    const row = result.rows[0];
    if (!row.is_insert) {
      await attachTagToExisting(row.id, tagId);
      return { decision: 'rejected_duplicate', newsId: row.id };
    }
    await query(
      `INSERT INTO news_tag_links (news_id, tag_id, link_source) VALUES ($1, $2, 'proactive')
       ON CONFLICT (news_id, tag_id, link_source) DO NOTHING`,
      [row.id, tagId],
    );
    return { decision: 'accepted', newsId: row.id };
  } catch (err: any) {
    if (err?.code === '23505') {
      const existingId = await findExistingNews(finding.url, urlNormalized, contentHash);
      if (existingId) {
        await attachTagToExisting(existingId, tagId);
        return { decision: 'rejected_duplicate', newsId: existingId };
      }
    }
    throw err;
  }
}

async function processFinding(
  finding: SearchSource,
  ctx: FindingContext,
): Promise<'accepted' | 'rejected'> {
  const baseLog = {
    run_id: ctx.runId,
    tag_id: ctx.tagId,
    provider: finding.engine || '-',
    query: ctx.queryText,
    found_url: finding.url || null,
    found_title: finding.title || null,
  };

  try {
    if (ctx.shouldStop?.()) return 'rejected';
    if (!finding.url) {
      await writeLog({ ...baseLog, decision: 'rejected_unreachable', error: 'empty url' });
      return 'rejected';
    }

    const probe = await safeFetch(finding.url, {
      blockedDomains: ctx.settings.blockedDomains,
      timeoutMs: 10_000,
      readBody: false,
    });
    // §2.3: не-2xx без редиректа — rejected_unreachable, на платный гейт не отправляем
    if (!isHttpSuccess(probe.status)) {
      await writeLog({ ...baseLog, decision: 'rejected_unreachable', error: `HTTP ${probe.status}` });
      return 'rejected';
    }

    if (ctx.shouldStop?.()) return 'rejected';
    const urlNormalized = normalizeUrl(finding.url);
    const contentHash = crypto.createHash('sha256').update(`${finding.title}\n${finding.snippet}`).digest('hex');
    const existingId = await findExistingNews(finding.url, urlNormalized, contentHash);
    if (existingId) {
      await attachTagToExisting(existingId, ctx.tagId);
      await writeLog({ ...baseLog, decision: 'rejected_duplicate', news_id: existingId });
      return 'rejected';
    }

    const gate = await gateFinding(finding, ctx.tagContext);
    if (gate.score === null || gate.score < ctx.settings.scoreThreshold) {
      await writeLog({
        ...baseLog,
        decision: 'rejected_low_score',
        score: gate.score,
        error: gate.score === null ? gate.reason : null,
      });
      return 'rejected';
    }

    const inserted = await insertProactiveNews(finding, ctx.tagId, urlNormalized, contentHash);
    await writeLog({
      ...baseLog,
      decision: inserted.decision,
      score: gate.score,
      news_id: inserted.newsId,
    });

    if (inserted.decision === 'accepted') {
      await query(
        `UPDATE user_defined_tags SET proactive_last_found_at = ${USE_SQLITE ? "datetime('now')" : 'NOW()'} WHERE tag_id = $1`,
        [ctx.tagId],
      );
      return 'accepted';
    }
    return 'rejected';
  } catch (err: any) {
    const decision: ProactiveDecision = err instanceof SafeFetchError ? 'rejected_unreachable' : 'rejected_fetch_fail';
    await writeLog({
      ...baseLog,
      decision,
      error: String(err?.message || err).slice(0, 500),
    }).catch((logErr) => console.error('[Proactive] log write failed:', logErr.message));
    return 'rejected';
  }
}

async function fetchProactiveFeed(url: string, tagName: string, settings: ProactiveSettings, timeoutMs: number) {
  const source: RssSource = { id: 'proactive', name: tagName, url, lang: 'ru', category: 'news' };
  return fetchSingleRSS(source, {
    useSafeFetch: true,
    blockedDomains: settings.blockedDomains,
    timeoutMs,
    skipMetaFilter: true,
  });
}

async function processRssChannel(
  tag: ProactiveTagRow,
  ctx: FindingContext,
): Promise<{ accepted: number; rejected: number }> {
  const explicit = (tag.proactive_rss || '').trim();
  let feedUrl: string | null = null;
  let articles: Awaited<ReturnType<typeof fetchProactiveFeed>>['articles'] = [];

  if (explicit) {
    const res = await fetchProactiveFeed(explicit, tag.tag_name, ctx.settings, 10_000);
    if (res.status !== 'ok') {
      await writeLog({
        run_id: ctx.runId,
        tag_id: ctx.tagId,
        provider: 'rss',
        query: explicit,
        found_url: explicit,
        decision: 'rss_fetch_fail',
        error: res.error || `HTTP ${res.httpStatus || res.status}`,
      });
      return { accepted: 0, rejected: 0 };
    }
    feedUrl = explicit;
    articles = res.articles;
  } else {
    const ed = parseEnrichedData(tag.enriched_data);
    const websites: string[] = Array.isArray(ed.websites) && ed.websites.length > 0
      ? ed.websites.filter((w: unknown) => typeof w === 'string' && w.trim())
      : (typeof ed.website === 'string' && ed.website.trim() ? [ed.website] : []);

    discovery:
    for (const site of websites) {
      if (ctx.shouldStop?.()) break;
      let origin: URL;
      try {
        origin = new URL(/^https?:\/\//i.test(site) ? site : `https://${site}`);
      } catch {
        continue;
      }
      for (const path of RSS_DISCOVERY_PATHS) {
        if (ctx.shouldStop?.()) break discovery;
        const candidate = new URL(path, origin).toString();
        const cached = await query(
          `SELECT 1 FROM proactive_log
           WHERE decision = 'rss_not_found' AND tag_id = $1 AND found_url = $2
             AND created_at > ${USE_SQLITE ? "datetime('now', '-7 days')" : "NOW() - INTERVAL '7 days'"}
           LIMIT 1`,
          [ctx.tagId, candidate],
        );
        if (cached.rows.length > 0) continue;

        const res = await fetchProactiveFeed(candidate, tag.tag_name, ctx.settings, 8_000);
        if (res.status === 'ok') {
          feedUrl = candidate;
          articles = res.articles;
          await query(`UPDATE user_defined_tags SET proactive_rss = $1 WHERE tag_id = $2`, [candidate, ctx.tagId]);
          console.log(`[Proactive] RSS discovered for ${ctx.tagId}: ${candidate}`);
          break discovery;
        }
        if (res.status === 'error') {
          await writeLog({
            run_id: ctx.runId,
            tag_id: ctx.tagId,
            provider: 'rss',
            query: candidate,
            found_url: candidate,
            decision: 'rss_fetch_fail',
            error: res.error || 'fetch error',
          });
          continue discovery;
        }
        // Негатив-кэш 7 дней — только для точного отсутствия фида (404/410 или не-XML);
        // временные 5xx не баним, чтобы не терять фид на неделю из-за краткого сбоя сайта.
        const isDefinitiveMiss = res.status === 'not_xml' || res.httpStatus === 404 || res.httpStatus === 410;
        await writeLog({
          run_id: ctx.runId,
          tag_id: ctx.tagId,
          provider: 'rss',
          query: candidate,
          found_url: candidate,
          decision: isDefinitiveMiss ? 'rss_not_found' : 'rss_fetch_fail',
          error: res.status === 'http_error' ? `HTTP ${res.httpStatus}` : 'not_xml',
        });
      }
    }
  }

  if (!feedUrl) return { accepted: 0, rejected: 0 };

  let accepted = 0;
  let rejected = 0;
  for (const a of articles) {
    if (ctx.shouldStop?.()) break;
    const finding: SearchSource = {
      title: a.title,
      url: a.url,
      snippet: a.summary,
      date: a.publishedAt && !Number.isNaN(a.publishedAt.getTime()) ? a.publishedAt.toISOString() : null,
      engine: 'rss',
    };
    if (!isFreshEnough(finding.date, ctx.settings.maxResultAgeDays)) continue;
    const outcome = await processFinding(finding, { ...ctx, queryText: feedUrl });
    if (outcome === 'accepted') accepted++;
    else rejected++;
  }
  return { accepted, rejected };
}

async function processTag(
  tag: ProactiveTagRow,
  runId: string,
  settings: ProactiveSettings,
  shouldStop?: () => boolean,
): Promise<{ accepted: number; rejected: number }> {
  const ed = parseEnrichedData(tag.enriched_data);
  const tagContext = (tag.proactive_prompt && tag.proactive_prompt.trim())
    || (typeof ed.description_ru === 'string' && ed.description_ru.trim())
    || tag.tag_name;

  let accepted = 0;
  let rejected = 0;

  const queryText = buildProactiveQuery(tag, settings.queryTemplate);
  if (!queryText) {
    await writeLog({
      run_id: runId,
      tag_id: tag.tag_id,
      provider: '-',
      query: settings.queryTemplate,
      decision: 'skipped_empty_query',
    });
  } else {
    const findings = await searchForTag(queryText, settings.resultsPerQuery);
    for (const f of findings) {
      if (shouldStop?.()) break;
      if (!isFreshEnough(f.date, settings.maxResultAgeDays)) continue;
      const outcome = await processFinding(f, { tagId: tag.tag_id, tagContext, runId, queryText, settings, shouldStop });
      if (outcome === 'accepted') accepted++;
      else rejected++;
    }
  }

  if (shouldStop?.()) return { accepted, rejected };
  const rss = await processRssChannel(tag, { tagId: tag.tag_id, tagContext, runId, queryText, settings, shouldStop });
  accepted += rss.accepted;
  rejected += rss.rejected;
  return { accepted, rejected };
}

export async function runProactiveCycle(): Promise<ProactiveCycleResult> {
  if (isRunning) {
    return { scanned: 0, accepted: 0, rejected: 0 };
  }
  isRunning = true;
  const runId = crypto.randomUUID();
  currentRunId = runId;
  currentStartedAt = new Date().toISOString();
  lastError = null;
  lastResult = null;
  const startedAt = Date.now();
  const shouldStop = () => Date.now() - startedAt > CYCLE_BUDGET_MS;
  const totals: ProactiveCycleResult = { scanned: 0, accepted: 0, rejected: 0 };

  try {
    const settings = await getProactiveSettings();
    const queueSql = USE_SQLITE
      ? `SELECT tag_id, tag_name, enriched_data, proactive_prompt, proactive_rss
         FROM user_defined_tags
         WHERE proactive_enabled = 1
           AND (proactive_last_run_at IS NULL OR datetime(proactive_last_run_at) < datetime('now', '-' || $1 || ' minutes'))
         ORDER BY proactive_last_run_at IS NOT NULL, proactive_last_run_at ASC
         LIMIT $2`
      : `SELECT tag_id, tag_name, enriched_data, proactive_prompt, proactive_rss
         FROM user_defined_tags
         WHERE proactive_enabled = TRUE
           AND (proactive_last_run_at IS NULL OR proactive_last_run_at < NOW() - make_interval(mins => $1))
         ORDER BY proactive_last_run_at IS NOT NULL, proactive_last_run_at ASC
         LIMIT $2`;
    const queue = await query(queueSql, [settings.intervalMin, settings.tagsPerRun]);
    console.log(`[Proactive] cycle ${runId.slice(0, 8)} started: ${queue.rows.length} tags`);

    for (const tag of queue.rows as ProactiveTagRow[]) {
      if (shouldStop()) {
        console.warn(`[Proactive] cycle budget exceeded, stopping after ${totals.scanned} tags`);
        break;
      }
      try {
        const res = await processTag(tag, runId, settings, shouldStop);
        totals.accepted += res.accepted;
        totals.rejected += res.rejected;
      } catch (err: any) {
        console.error(`[Proactive] tag ${tag.tag_id} failed:`, err?.message);
        await writeLog({
          run_id: runId,
          tag_id: tag.tag_id,
          provider: '-',
          decision: 'tag_error',
          error: String(err?.message || err).slice(0, 500),
        }).catch(() => {});
      } finally {
        await query(
          `UPDATE user_defined_tags SET proactive_last_run_at = ${USE_SQLITE ? "datetime('now')" : 'NOW()'} WHERE tag_id = $1`,
          [tag.tag_id],
        ).catch((err) => console.error(`[Proactive] last_run update failed for ${tag.tag_id}:`, err.message));
        totals.scanned++;
      }
    }

    if (totals.accepted > 0) broadcastRefresh();
    lastResult = totals;
    console.log(`[Proactive] cycle ${runId.slice(0, 8)} done:`, totals);
    return totals;
  } catch (err: any) {
    lastError = String(err?.message || err);
    console.error('[Proactive] cycle failed', err);
    throw err;
  } finally {
    isRunning = false;
    currentRunId = null;
    currentStartedAt = null;
  }
}
