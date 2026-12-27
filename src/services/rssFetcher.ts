import { RSS_SOURCES, RssSource } from './rssSources';
import { query } from '../config/db';
import { normalizeUrl } from '../utils/normalizeUrl';
import { safeFetch } from './safeFetch';
import crypto from 'crypto';
import {
  getAgentForUrl,
  normalizePubDate,
  parseRSS,
  stripHtml,
  extractTag,
  ParsedArticle,
} from '../utils/rssParse';

// ТЗ-184 §5.1: чистые функции парсинга живут в utils/rssParse.ts (единый
// экземпляр) — здесь re-export для обратной совместимости импортов.
export { getAgentForUrl, normalizePubDate, parseRSS, stripHtml } from '../utils/rssParse';
export type { ParsedArticle } from '../utils/rssParse';

// In-memory cache for last_fetched_at per source (avoids DB query inside fetch loop)
const sourceMetaCache: Map<string, Date> = new Map();
let metaCacheLoaded = false;

async function loadSourceMetaCache(): Promise<void> {
  if (metaCacheLoaded) return;
  try {
    const result = await query(`SELECT source_id, last_fetched_at FROM rss_source_meta`, []);
    for (const row of result.rows) {
      if (row.last_fetched_at) {
        sourceMetaCache.set(row.source_id, new Date(row.last_fetched_at));
      }
    }
    metaCacheLoaded = true;
    console.log(`[RSS] Loaded meta cache for ${sourceMetaCache.size} sources`);
  } catch {
    // Table may not exist yet — ignore
    metaCacheLoaded = true;
  }
}

export function getSourceLastFetched(sourceId: string): Date | undefined {
  return sourceMetaCache.get(sourceId);
}

export async function updateSourceLastFetched(sourceId: string, fetchedAt: Date): Promise<void> {
  sourceMetaCache.set(sourceId, fetchedAt);
  try {
    await query(
      `INSERT INTO rss_source_meta (source_id, last_fetched_at) VALUES ($1, $2)
       ON CONFLICT (source_id) DO UPDATE SET last_fetched_at = EXCLUDED.last_fetched_at`,
      [sourceId, fetchedAt.toISOString()]
    );
  } catch (err: any) {
    console.warn(`[RSS] Failed to update meta for ${sourceId}:`, err.message);
  }
}

const FETCH_TIMEOUT = 25000;
const BATCH_SIZE = 4;
const BATCH_DELAY = 1500;

// ═══════════════════════════════════════════════════════════════════════════
// RSS Debug stats — accumulated per fetch cycle for /debug-rss endpoint
// ═══════════════════════════════════════════════════════════════════════════
let lastFetchStats: { source: string; status: string; items: number; filtered: number; kept: number; error?: string; httpStatus?: number }[] = [];

export function getLastFetchStats() {
  return lastFetchStats;
}

// Normalize pubDate to UTC regardless of server timezone
export interface SingleRssResult {
  status: 'ok' | 'http_error' | 'not_xml' | 'error';
  httpStatus?: number;
  articles: ParsedArticle[];
  totalParsed: number;
  error?: string;
}

export function isValidFeedXml(xml: string): boolean {
  if (!xml || xml.length < 20 || !xml.includes('<')) return false;
  const head = xml.slice(0, 1000);
  if (/<html[\s>]/i.test(head) || /<!DOCTYPE html/i.test(head)) return false;
  return /<(rss|feed|rdf:RDF)\b/i.test(xml);
}

export async function fetchSingleRSS(
  source: RssSource,
  opts?: { useSafeFetch?: boolean; blockedDomains?: string[]; timeoutMs?: number; skipMetaFilter?: boolean },
): Promise<SingleRssResult> {
  const timeoutMs = opts?.timeoutMs ?? FETCH_TIMEOUT;
  try {
    let status: number;
    let text: string;
    if (opts?.useSafeFetch) {
      const res = await safeFetch(source.url, {
        blockedDomains: opts.blockedDomains,
        timeoutMs,
        readBody: true,
        maxBodyBytes: 3_000_000,
        headers: { Accept: 'application/rss+xml, application/xml, text/xml, */*' },
      });
      status = res.status;
      text = res.body || '';
    } else {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetch(source.url, {
          signal: controller.signal,
          headers: {
            'User-Agent': 'Mozilla/5.0 (compatible; PULSE RSS Bot/1.0)',
            'Accept': 'application/rss+xml, application/xml, text/xml, */*',
          },
          redirect: 'follow',
        });
        status = response.status;
        text = response.ok ? await response.text() : '';
      } finally {
        clearTimeout(timeout);
      }
    }

    if (status < 200 || status >= 300) {
      console.warn(`[RSS] ❌ [${source.id}]: HTTP ${status}`);
      return { status: 'http_error', httpStatus: status, articles: [], totalParsed: 0 };
    }

    if (!isValidFeedXml(text)) {
      console.warn(`[RSS] ❌ [${source.id}]: Response is not XML (len=${text.length})`);
      return { status: 'not_xml', httpStatus: status, articles: [], totalParsed: 0 };
    }

    const parsed = parseRSS(text, source);
    const lastFetched = opts?.skipMetaFilter ? undefined : sourceMetaCache.get(source.id);
    const articles = lastFetched ? parsed.filter(a => a.publishedAt > lastFetched) : parsed;
    return { status: 'ok', httpStatus: status, articles, totalParsed: parsed.length };
  } catch (err: any) {
    const code = err.name === 'AbortError' ? 'TIMEOUT' : (err.code || err.message || 'ERROR');
    console.warn(`[RSS] ❌ [${source.id}]: ${code}`);
    return { status: 'error', articles: [], totalParsed: 0, error: String(code).slice(0, 200) };
  }
}

async function fetchSource(source: RssSource): Promise<ParsedArticle[]> {
  const stat: typeof lastFetchStats[0] = { source: source.id, status: 'pending', items: 0, filtered: 0, kept: 0 };
  const res = await fetchSingleRSS(source);
  if (res.httpStatus !== undefined) stat.httpStatus = res.httpStatus;
  if (res.status !== 'ok') {
    stat.status = res.status === 'http_error' ? `http_${res.httpStatus}` : res.status;
    if (res.error) stat.error = res.error;
    lastFetchStats.push(stat);
    return [];
  }
  stat.items = res.totalParsed;
  stat.filtered = res.totalParsed - res.articles.length;
  stat.kept = res.articles.length;
  stat.status = 'ok';
  lastFetchStats.push(stat);
  return res.articles;
}

export async function fetchAllRSS(customSources?: RssSource[]): Promise<ParsedArticle[]> {
  // Load source metadata cache before fetching
  await loadSourceMetaCache();

  // Reset stats for this fetch cycle
  lastFetchStats = [];

  const sources = customSources || RSS_SOURCES;
  const allArticles: ParsedArticle[] = [];

  for (let i = 0; i < sources.length; i += BATCH_SIZE) {
    const batch = sources.slice(i, i + BATCH_SIZE);
    const results = await Promise.allSettled(batch.map(s => fetchSource(s)));

    for (let j = 0; j < results.length; j++) {
      const result = results[j];
      const source = batch[j];
      if (result.status === 'fulfilled') {
        const articles = result.value;
        allArticles.push(...articles);

        // Update last_fetched_at ONLY if we got articles, and to the MAX publishedAt — not fetchTime
        // This ensures we don't skip articles that appeared between the last article time and now
        if (articles.length > 0) {
          const maxPubDate = new Date(Math.max(...articles.map(a => a.publishedAt.getTime())));
          await updateSourceLastFetched(source.id, maxPubDate);
        }
        // If 0 articles: DON'T update last_fetched_at — try again next run
      }
    }

    if (i + BATCH_SIZE < sources.length) {
      await new Promise(r => setTimeout(r, BATCH_DELAY));
    }
  }

  // Deduplicate by title+source
  const seen = new Set<string>();
  const deduped = allArticles.filter(a => {
    const key = `${a.title}|${a.source}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  console.log(`[RSS] Total: ${allArticles.length} articles from ${lastFetchStats.filter(s => s.kept > 0).length} sources, ${deduped.length} after dedup`);
  return deduped;
}

function uuidv4(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.random() * 16 | 0;
    const v = c === 'x' ? r : (r & 0x3 | 0x8);
    return v.toString(16);
  });
}

const USE_SQLITE = process.env.USE_SQLITE === 'true';

export async function saveArticles(articles: ParsedArticle[]): Promise<number> {
  let count = 0;
  for (const a of articles) {
    try {
      const urlNormalized = normalizeUrl(a.url || '');
      const contentHash = crypto.createHash('md5').update(`${a.title_ru || a.title}_${a.summary_ru || a.summary}`.slice(0, 500)).digest('hex');

      if (USE_SQLITE) {
        await query(
          `INSERT INTO news (id, title_original, title_ru, summary_ru, source, source_id, url, url_normalized, content_hash, published_at, lang_original, fetched_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           ON CONFLICT (url) DO UPDATE SET fetched_at = EXCLUDED.fetched_at`,
          [uuidv4(), a.title, a.title_ru || a.title, a.summary_ru || a.summary, a.source, a.sourceId, a.url, urlNormalized, contentHash, a.publishedAt.toISOString(), a.lang, new Date().toISOString()]
        );
      } else {
        await query(
          `INSERT INTO news (title_original, title_ru, summary_ru, source, source_id, url, url_normalized, content_hash, published_at, lang_original, fetched_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           ON CONFLICT (url) DO UPDATE SET fetched_at = EXCLUDED.fetched_at`,
          [a.title, a.title_ru || a.title, a.summary_ru || a.summary, a.source, a.sourceId, a.url, urlNormalized, contentHash, a.publishedAt.toISOString(), a.lang, new Date().toISOString()]
        );
      }
      count++;
    } catch (err) {
      // Skip duplicates / errors
    }
  }
  return count;
}
