/**
 * Public market-data routes (no admin required).
 * Used by the news card price-reaction chart.
 */

import { Router, type Response } from 'express';
import { query } from '../config/db';
import { authMiddleware, type AuthRequest } from '../middleware/auth';
import { hasFinamKey, isInMaintenanceWindow } from '../services/market/finamAuth';
import * as marketRouter from '../services/market/marketRouter';
import type { MarketCandle } from '../services/market/utils';
import {
  micTimezone,
  dateInTz,
  addDays,
} from '../services/market/exchangeTimezones';
import { getDailyCandles, getIntraday5min, getIntraday5minRange, getWeeklyCandles, getExchanges } from '../services/market/marketRouter';
import { sendMarketError } from '../services/market/sendMarketError';
import { formatMskLocal } from '../services/market/utils';
import { getIndexQuote } from '../services/market/moexIssAdapter';
import { requireFeatureGate } from '../middleware/requireFeatureGate';
import { getTagInstrument } from '../services/tagInstrument'; // TZ-283: маппинг тег→инструмент

const USE_SQLITE = process.env.NODE_ENV !== 'production' && !process.env.DATABASE_URL;

const router = Router();

const NEWS_CHART_CACHE_TODAY_MS = 60 * 1000;
const NEWS_CHART_CACHE_PAST_MS = 24 * 3600 * 1000;
const NEWS_CHART_CACHE_EMPTY_MS = 15 * 60 * 1000;
const NEWS_CHART_CACHE_MAX_SIZE = 5000;

const newsChartCache = new Map<string, { at: number; ttl: number; payload: any }>();

function evictNewsChartCache(): void {
  if (newsChartCache.size <= NEWS_CHART_CACHE_MAX_SIZE) return;
  const entries = [...newsChartCache.entries()].sort((a, b) => a[1].at - b[1].at);
  const toRemove = entries.slice(0, Math.ceil(entries.length * 0.2));
  for (const [key] of toRemove) {
    newsChartCache.delete(key);
  }
}

function getNewsChartCacheTtl(payload: { instruments: InstrumentChart[] }): number {
  const nowIso = new Date().toISOString();
  const hasTodayUnshifted = payload.instruments.some(
    (ins) => !ins.shifted && ins.date === dateInTz(nowIso, ins.timezone)
  );
  if (hasTodayUnshifted) return NEWS_CHART_CACHE_TODAY_MS;
  if (payload.instruments.length === 0) return NEWS_CHART_CACHE_EMPTY_MS;
  return NEWS_CHART_CACHE_PAST_MS;
}

function cacheAndSend(newsId: string, payload: { published_at: string; instruments: InstrumentChart[] }, res: Response) {
  evictNewsChartCache();
  const ttl = getNewsChartCacheTtl(payload);
  newsChartCache.set(newsId, { at: Date.now(), ttl, payload });
  res.setHeader('X-Cache', 'miss');
  return res.json(payload);
}

// ТЗ-143: кэш chart-block уроков. Ключ — instrument+range (не урок):
// один и тот же SBER@MOEX 3M в десяти уроках бьётся в одну запись.
const CHART_CACHE_TODAY_MS = 15 * 60 * 1000;       // есть сегодняшняя свеча — 15 мин
const CHART_CACHE_PAST_MS = 24 * 3600 * 1000;      // только закрытые дни — сутки
const CHART_CACHE_EMPTY_MS = 15 * 60 * 1000;       // пустой ответ — 15 мин
const CHART_CACHE_MAX_SIZE = 500;

const chartCache = new Map<string, { at: number; ttl: number; payload: any }>();

function evictChartCache(): void {
  if (chartCache.size <= CHART_CACHE_MAX_SIZE) return;
  const entries = [...chartCache.entries()].sort((a, b) => a[1].at - b[1].at);
  const toRemove = entries.slice(0, Math.ceil(entries.length * 0.2));
  for (const [key] of toRemove) chartCache.delete(key);
}

interface InstrumentChart {
  tag_id: string;
  tag_name: string;
  symbol: string;
  date: string;
  shifted: boolean;
  timezone: string;
  exchange_mic: string;
  exchange_name: string;
  times: string[];
  ohlc: number[][];
  volumes: number[];
  // ТЗ-97: многодневный диапазон каскада (только /cascade-chart; для /news-chart не заполняются)
  dates?: string[];
  covered_until?: string;
  truncated?: boolean;
  range_fallback?: boolean;
}

/**
 * GET /api/market/news-chart?news_id=...
 *
 * Returns 5-minute candles for the trading day of the news publication,
 * for up to 3 tags that have an instrument attached.
 * If the news was published outside trading hours, finds the nearest
 * trading day and marks the chart as shifted.
 *
 * Timezone-aware: dates and axis labels use the exchange's own timezone.
 */
router.get('/news-chart', async (req, res) => {
  try {
    const newsId = req.query.news_id as string;
    if (!newsId) {
      return res.status(400).json({ error: 'news_id required' });
    }

    const cached = newsChartCache.get(newsId);
    if (cached && Date.now() - cached.at < cached.ttl) {
      res.setHeader('X-Cache', 'hit');
      return res.json(cached.payload);
    }

    const newsRes = await query(
      'SELECT published_at, matched_tags FROM news WHERE id = $1',
      [newsId]
    );

    if (newsRes.rows.length === 0) {
      return res.status(404).json({ error: 'News not found' });
    }

    const { published_at, matched_tags } = newsRes.rows[0];

    if (!matched_tags || matched_tags.length === 0) {
      return cacheAndSend(newsId, { published_at, instruments: [] }, res);
    }

    const instruments = await buildInstrumentsForTags(matched_tags, published_at);

    return cacheAndSend(newsId, { published_at, instruments }, res);
  } catch (err: any) {
    if (
      err.code === 'finam_no_key' ||
      err.code === 'finam_maintenance' ||
      err.code === 'finam_auth_failed' ||
      err.code === 'finam_rate_limited'
    ) {
      return res.status(503).json({ error: 'market_unavailable' });
    }

    console.error('[marketPublic] news-chart error:', err.message);
    return res.status(500).json({ error: 'market_unavailable' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// TZ-283 Задача 2 — график инструмента тега (тег-лента, карусель ТФ 5м/Д/М)
// ═══════════════════════════════════════════════════════════════════════════

const TAG_CHART_CACHE_TTL_MS = 5 * 60 * 1000;
const TAG_CHART_CACHE_MAX_SIZE = 2000;
// Ключ: tag_id:tf:date (date — торговый день снимка; меняется → перезапрос у Finam)
const tagChartCache = new Map<string, { at: number; payload: any }>();

const TAG_CHART_FINAM_ERROR_CODES = new Set([
  'finam_no_key',
  'finam_maintenance',
  'finam_auth_failed',
  'finam_rate_limited',
]);

function evictTagChartCache(): void {
  if (tagChartCache.size <= TAG_CHART_CACHE_MAX_SIZE) return;
  const entries = [...tagChartCache.entries()].sort((a, b) => a[1].at - b[1].at);
  for (const [key] of entries.slice(0, Math.ceil(entries.length * 0.2))) {
    tagChartCache.delete(key);
  }
}

/**
 * GET /api/market/tag-chart?tag_id=<id>&tf=5m|d|m  (auth)
 * Маппинг тег→инструмент — enriched_data.symbol (сервис tagInstrument).
 * Нет привязки → 404 no_instrument (фронт блок не рендерит).
 * Техокно Finam 05:00–06:15 МСК: есть кэш (даже протухший) — отдаём его
 * (X-Cache: stale); кэша нет — 503 market_unavailable.
 */
router.get('/tag-chart', authMiddleware, async (req: AuthRequest, res) => {
  const tagId = req.query.tag_id as string;
  const tf = (req.query.tf as string) || '5m';
  if (!tagId || !['5m', 'd', 'm'].includes(tf)) {
    return res.status(400).json({ error: 'tag_id and tf (5m|d|m) required' });
  }

  try {
    const instrument = await getTagInstrument(tagId);
    if (!instrument) {
      return res.status(404).json({ error: 'no_instrument' });
    }

    let cacheDate: string;
    if (tf === '5m') {
      cacheDate = dateInTz(new Date().toISOString(), 'Europe/Moscow');
    } else if (tf === 'd') {
      cacheDate = dateInTz(new Date().toISOString(), 'Europe/Moscow').slice(0, 7);
    } else {
      cacheDate = String(dateInTz(new Date().toISOString(), 'Europe/Moscow').slice(0, 4));
    }
    const cacheKey = `${tagId}:${tf}:${cacheDate}`;

    const cached = tagChartCache.get(cacheKey);
    if (cached && Date.now() - cached.at < TAG_CHART_CACHE_TTL_MS) {
      res.setHeader('X-Cache', 'hit');
      return res.json(cached.payload);
    }

    let candles: MarketCandle[];
    try {
      candles = await loadTagChartCandles(instrument.mic, instrument.ticker, tf);
    } catch (err: any) {
      if (TAG_CHART_FINAM_ERROR_CODES.has(err.code)) {
        // Техокно Finam: отдаём устаревший снимок, если он есть
        if (cached) {
          res.setHeader('X-Cache', 'stale');
          return res.json(cached.payload);
        }
        return res.status(503).json({ error: 'market_unavailable' });
      }
      throw err;
    }

    const times = candles.map((c) => c.time);
    const endBound = candles.length
      ? new Date(new Date(candles[candles.length - 1].time).getTime() + (tf === '5m' ? 5 * 60 * 1000 : 24 * 3600 * 1000)).toISOString()
      : new Date().toISOString();

    let markersRes;
    if (USE_SQLITE) {
      markersRes = await query(
        `SELECT id, slug, title_ru AS title, source, published_at FROM news
         WHERE matched_tags LIKE ?
           AND published_at >= ? AND published_at <= ?
         ORDER BY published_at ASC LIMIT 30`,
        [`%"${tagId}"%`, times[0] || new Date(0).toISOString(), endBound]
      );
    } else {
      markersRes = await query(
        `SELECT id, slug, title_ru AS title, source, published_at FROM news
         WHERE matched_tags @> ARRAY[$1]::text[]
           AND published_at >= $2 AND published_at <= $3
         ORDER BY published_at ASC LIMIT 30`,
        [tagId, times[0] || new Date(0).toISOString(), endBound]
      );
    }

    const first = candles[0];
    const last = candles[candles.length - 1];
    const payload = {
      ticker: instrument.ticker,
      exchange: instrument.mic,
      tf,
      times,
      ohlc: candles.map((c) => [c.open, c.close, c.low, c.high]),
      volumes: candles.map((c) => c.volume ?? 0),
      news_markers: (markersRes.rows || []).map((r: any) => ({
        id: r.id,
        slug: r.slug,
        title: r.title,
        source: r.source,
        published_at: r.published_at,
      })),
      price: {
        last: last ? last.close : null,
        chg_pct: first && last && first.open ? Number((((last.close - first.open) / first.open) * 100).toFixed(2)) : null,
      },
    };

    evictTagChartCache();
    tagChartCache.set(cacheKey, { at: Date.now(), payload });
    res.setHeader('X-Cache', 'miss');
    return res.json(payload);
  } catch (err: any) {
    if (TAG_CHART_FINAM_ERROR_CODES.has(err.code)) {
      return res.status(503).json({ error: 'market_unavailable' });
    }
    console.error('[marketPublic] tag-chart error:', err.message);
    return res.status(500).json({ error: 'market_unavailable' });
  }
});

/** Свечи для tf: 5м — сегодня МСК, фолбэк на ближайший торговый день (паттерн /news-chart). */
async function loadTagChartCandles(mic: string, ticker: string, tf: string): Promise<MarketCandle[]> {
  if (tf === 'd') {
    const { candles } = await getDailyCandles(mic, ticker, 90);
    return candles;
  }
  if (tf === 'm') {
    const { candles } = await getWeeklyCandles(mic, ticker, 260);
    return candles;
  }
  // 5m: сегодня в МСК; пусто (выходной/праздник/до открытия) — ближайший предшествующий торговый день
  let day = dateInTz(new Date().toISOString(), 'Europe/Moscow');
  let { candles } = await getIntraday5minRange(mic, ticker, day, day);
  if (candles.length === 0) {
    const { candles: daily } = await getDailyCandles(mic, ticker, 15);
    const dailyMap = new Map(daily.map((c) => [c.time.slice(0, 10), c]));
    const pubDate = day;
    let nearestDate: string | null = null;
    for (let i = 1; i <= 5; i++) {
      const d = addDays(pubDate, -i);
      if (dailyMap.has(d)) {
        nearestDate = d;
        break;
      }
    }
    if (nearestDate) {
      day = nearestDate;
      candles = (await getIntraday5minRange(mic, ticker, day, day)).candles;
    }
  }
  return candles;
}

/**
 * Построение свечных инструментов для списка тегов (до 3 с инструментом),
 * якорь — published_at. Переиспользуется news-chart (ТЗ-3) и cascade-chart
 * (ТЗ-92, задача 6). Логика без изменений: сдвиг к ближайшему торговому дню,
 * таймзона биржи, provider finam.
 */
async function buildInstrumentsForTags(matchedTags: string[], publishedAt: string): Promise<InstrumentChart[]> {
  const [tagRes, exchangeList] = await Promise.all([
    query(
      'SELECT tag_id, tag_name, enriched_data FROM user_defined_tags WHERE tag_id = ANY($1::text[])',
      [matchedTags]
    ),
    marketRouter.getExchanges(),
  ]);

  const exchangeNameByMic = new Map<string, string>();
  for (const e of exchangeList) {
    exchangeNameByMic.set(e.mic.toUpperCase(), e.name);
  }

  const instrumentByTagId = new Map<string, InstrumentChart>();

  const order = new Map(matchedTags.map((id: string, i: number) => [id, i]));
  tagRes.rows.sort((a: any, b: any) => ((order.get(a.tag_id) ?? 1e9) as number) - ((order.get(b.tag_id) ?? 1e9) as number));

  for (const tag of tagRes.rows) {
    if (instrumentByTagId.size >= 3) break; // TZ-3.4: не ходим в Finam за тем, что выбросим
    let enrichedData = tag.enriched_data;
    if (typeof enrichedData === 'string') {
      try { enrichedData = JSON.parse(enrichedData); } catch { enrichedData = {}; }
    }
    if (!enrichedData || typeof enrichedData !== 'object') {
      enrichedData = {};
    }

    const symbol = enrichedData.symbol || null;
    const ticker = enrichedData.ticker || null;
    const mic = enrichedData.mic || null;

    if (!symbol && !(ticker && mic)) {
      continue;
    }

    let resolvedTicker: string;
    let exchangeMic: string;
    if (symbol) {
      const parts = symbol.split('@');
      if (parts.length !== 2) continue;
      resolvedTicker = parts[0];
      exchangeMic = parts[1];
    } else {
      resolvedTicker = ticker;
      exchangeMic = mic;
    }

    const tz = micTimezone(exchangeMic);
    const pubDate = dateInTz(publishedAt, tz);
    let chartDate = pubDate;
    let shifted = false;

    let candles: { candles: MarketCandle[]; provider: 'finam' };
    try {
      candles = await marketRouter.getIntraday5min(exchangeMic, resolvedTicker, chartDate);
    } catch (err: any) {
      if (err.code === 'finam_not_found') {
        continue;
      }
      throw err;
    }

    if (candles.candles.length === 0) {
      // Find nearest trading day: prefer previous session (reaction already happened),
      // then next session. Covers weekends, holidays, and pre-market morning news.
      const daily = await marketRouter.getDailyCandles(exchangeMic, resolvedTicker, 15);
      const dailyMap = new Map(daily.candles.map((c) => [c.time.slice(0, 10), c]));

      let nearestDate: string | null = null;
      for (let i = 1; i <= 5; i++) {
        const d = addDays(pubDate, -i);
        if (dailyMap.has(d)) {
          nearestDate = d;
          break;
        }
      }
      if (!nearestDate) {
        for (let i = 1; i <= 5; i++) {
          const d = addDays(pubDate, i);
          if (dailyMap.has(d)) {
            nearestDate = d;
            break;
          }
        }
      }

      if (nearestDate) {
        candles = await marketRouter.getIntraday5min(exchangeMic, resolvedTicker, nearestDate);
        chartDate = nearestDate;
        shifted = true;
      }
    }

    if (candles.candles.length === 0) {
      continue;
    }

    const normalizedMic = exchangeMic.toUpperCase();
    instrumentByTagId.set(tag.tag_id, {
      tag_id: tag.tag_id,
      tag_name: tag.tag_name,
      symbol: symbol || `${resolvedTicker}@${exchangeMic}`,
      date: chartDate,
      shifted,
      timezone: tz,
      exchange_mic: exchangeMic,
      exchange_name: exchangeNameByMic.get(normalizedMic) || exchangeMic,
      times: candles.candles.map((c) => c.time),
      ohlc: candles.candles.map((c) => [c.open, c.close, c.low, c.high]),
      volumes: candles.candles.map((c) => c.volume ?? 0),
    });
  }

  // Preserve matched_tags order and limit to 3.
  // Map preserves insertion order after the sort above; break already limited size to 3.
  return [...instrumentByTagId.values()];
}

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-92, задача 6 — каскады, график каскада, сюжеты (public, кэш по TTL)
// ═══════════════════════════════════════════════════════════════════════════

const CASCADES_CACHE_TTL_MS = 60 * 1000;        // 60 с
const CASCADE_CHART_CACHE_TTL_MS = 15 * 60 * 1000; // 15 мин
// ТЗ-97: крышка многодневного диапазона каскада (календарных дней, включительно)
const CASCADE_CHART_MAX_RANGE_DAYS = 14;
const STORIES_CACHE_TTL_MS = 15 * 60 * 1000;    // 15 мин
// ТЗ-115: темы меняются раз в сутки — TTL как у /stories (15 мин)
const TOPICS_CACHE_TTL_MS = 15 * 60 * 1000;     // 15 мин
// ТЗ-185: отчёты виральности генерируются раз в сутки (05:30 МСК) — TTL 15 мин
const VIRALITY_CACHE_TTL_MS = 15 * 60 * 1000;   // 15 мин
// ТЗ-186: срезы source_stats_daily пишутся раз в сутки (05:40 МСК) — TTL 15 мин
const SOURCE_STATS_CACHE_TTL_MS = 15 * 60 * 1000;   // 15 мин
// ТЗ-115: темы живут только на VPS — на Render (флаг выключен) ручки отвечают
// 404 topics_disabled БЕЗ обращения к таблицам (там их нет)
const TOPICS_ENABLED = process.env.TOPICS_ENABLED === 'true';

const cascadesCache = new Map<string, { at: number; payload: any }>();
const cascadeChartCache = new Map<string, { at: number; payload: any }>();
const storiesCache = new Map<string, { at: number; payload: any }>();
// ТЗ-115, задача 4 — кэши тем (как storiesCache: Map + cacheGet/cacheSet)
const topicsCache = new Map<string, { at: number; payload: any }>();
const topicCache = new Map<string, { at: number; payload: any }>();
// ТЗ-185, задача 4 — кэш аналитики виральности (как storiesCache)
const viralityCache = new Map<string, { at: number; payload: any }>();
// ТЗ-186, задача 4 — кэш срезов эффективности источников (ключ = days)
const sourceStatsCache = new Map<string, { at: number; payload: any }>();
// ТЗ-93: данные графа и ресерч-статистика — кэш по окну, TTL 15 мин
const cascadeGraphCache = new Map<string, { at: number; payload: any }>();
const cascadeResearchCache = new Map<string, { at: number; payload: any }>();

function cacheGet(store: Map<string, { at: number; payload: any }>, key: string, ttl: number): any | null {
  const hit = store.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.payload;
  return null;
}

function cacheSet(store: Map<string, { at: number; payload: any }>, key: string, payload: any): void {
  if (store.size > 2000) store.clear(); // грубая эвикция: данных немного
  store.set(key, { at: Date.now(), payload });
}

const CASCADE_WINDOWS: Record<string, string> = {
  '24h': '24 hours',
  '7d': '7 days',
  '30d': '30 days',
};

/**
 * GET /api/market/cascades?window=24h|7d|30d
 * Кластеры окна с метриками (Методология §7): size, life_min, max_sim,
 * verdict, tags, первая новость. Сортировка size DESC. TTL 60 с.
 */
router.get('/cascades', async (req, res) => {
  try {
    const windowKey = (req.query.window as string) || '24h';
    const interval = CASCADE_WINDOWS[windowKey];
    if (!interval) {
      return res.status(400).json({ error: 'window must be 24h|7d|30d' });
    }

    const cached = cacheGet(cascadesCache, windowKey, CASCADES_CACHE_TTL_MS);
    if (cached) {
      res.setHeader('X-Cache', 'hit');
      return res.json(cached);
    }

    const result = await query(
      `SELECT c.id, c.size, c.max_sim, c.verdict, c.tags, c.source AS cluster_source,
              c.first_published_at, c.last_seen_at, c.story_id,
              EXTRACT(EPOCH FROM (c.last_seen_at - c.first_published_at)) / 60 AS life_min,
              fn.title AS first_title, fn.source AS first_source, fn.url AS first_url,
              fn.published_at AS first_news_at,
              sc.sources AS sources,
              tg.effective_tags AS effective_tags
       FROM clusters c
       LEFT JOIN LATERAL (
         SELECT COALESCE(n.title_ru, n.title_original) AS title, n.source, n.url, n.published_at
         FROM cluster_items ci
         JOIN news n ON n.id = ci.news_id
         WHERE ci.cluster_id = c.id
         ORDER BY n.published_at ASC
         LIMIT 1
       ) fn ON true
       LEFT JOIN LATERAL (
         SELECT array_agg(n.source ORDER BY ci.lag_min) AS sources
         FROM cluster_items ci
         JOIN news n ON n.id = ci.news_id
         WHERE ci.cluster_id = c.id
       ) sc ON true
       -- ТЗ-261: производные теги каскада из matched_tags новостей-членов
       -- (живой пайплайн clusters.tags не заполняет — паттерн как у
       -- /cascade-chart). Fallback на колонку — в маппинге payload.
       LEFT JOIN LATERAL (
         SELECT array_agg(DISTINCT t) AS effective_tags
         FROM cluster_items ci
         JOIN news n ON n.id = ci.news_id,
              unnest(n.matched_tags) t
         WHERE ci.cluster_id = c.id
           AND n.matched_tags IS NOT NULL
       ) tg ON true
       WHERE c.last_seen_at > NOW() - INTERVAL '${interval}'
       -- ТЗ-184 v4: дефолт «от свежего к прошлому». LIMIT 200→500 (Правка 1):
       -- клиентская сортировка «Разм.» не теряет крупные затухшие каскады длинных окон.
       ORDER BY c.last_seen_at DESC NULLS LAST, c.size DESC
       LIMIT 500`,
      []
    );

    const totalR = await query(
      `SELECT COUNT(*)::int AS total FROM clusters c WHERE c.last_seen_at > NOW() - INTERVAL '${interval}'`,
      []
    );

    const payload = {
      window: windowKey,
      // ТЗ-262 Задача 1: реальное число каскадов в окне (без LIMIT) —
      // stat-карточка показывает его, а не длину обрезанной выдачи.
      // Лежит в том же кэш-объекте — рассинхрон по свежести исключён.
      total: Number(totalR.rows[0]?.total ?? 0),
      cascades: result.rows.map((r: any) => ({
        cluster_id: r.id,
        size: r.size,
        life_min: r.life_min != null ? Math.round(Number(r.life_min)) : null,
        max_sim: r.max_sim != null ? Number(r.max_sim) : null,
        verdict: r.verdict,
        // ТЗ-261: производные теги из matched_tags приоритетнее колонки
        // (array_agg по нулю строк — NULL, см. LATERAL tg; контракт: всегда
        // массив, никогда null).
        tags: (r.effective_tags ?? r.tags) || [],
        source: r.cluster_source,
        story_id: r.story_id,
        first_news: r.first_title
          ? { title: r.first_title, source: r.first_source, url: r.first_url, published_at: r.first_news_at }
          : null,
        sources: r.sources || [],
        first_published_at: r.first_published_at,
        last_seen_at: r.last_seen_at,
      })),
    };

    cacheSet(cascadesCache, windowKey, payload);
    res.setHeader('X-Cache', 'miss');
    return res.json(payload);
  } catch (err: any) {
    console.error('[marketPublic] cascades error:', err.message);
    return res.status(500).json({ error: 'cascades_unavailable' });
  }
});

/**
 * GET /api/market/cascade-graph?window=7d|30d (ТЗ-93, задача 2)
 * Данные force-графа каскадов: узлы-цепочки (первоисточник → дубли по
 * lag_min), категории-сюжеты для цвета и фон «звёздное поле» — ВСЕ новости
 * окна. TTL 15 мин, ключ = окно. 24h для графа не отдаём (400).
 */
router.get('/cascade-graph', async (req, res) => {
  try {
    const windowKey = (req.query.window as string) || '7d';
    if (windowKey !== '7d' && windowKey !== '30d') {
      return res.status(400).json({ error: 'window must be 7d|30d' });
    }
    const interval = CASCADE_WINDOWS[windowKey];

    const cached = cacheGet(cascadeGraphCache, windowKey, CASCADE_CHART_CACHE_TTL_MS);
    if (cached) {
      res.setHeader('X-Cache', 'hit');
      return res.json(cached);
    }

    const cascadesRes = await query(
      `SELECT c.id AS cluster_id, c.story_id,
              (SELECT json_agg(sub ORDER BY sub.lag) FROM (
                 SELECT ci.lag_min AS lag, n.source,
                        COALESCE(n.title_ru, n.title_original) AS title,
                        EXTRACT(EPOCH FROM n.published_at)::bigint AS t
                 FROM cluster_items ci
                 JOIN news n ON n.id = ci.news_id
                 WHERE ci.cluster_id = c.id
                 ORDER BY ci.lag_min ASC
               ) sub) AS items
       FROM clusters c
       WHERE c.last_seen_at > NOW() - INTERVAL '${interval}'`,
      []
    );

    const storyIds = [
      ...new Set(cascadesRes.rows.map((r: any) => r.story_id).filter(Boolean)),
    ] as string[];
    let stories: any[] = [];
    if (storyIds.length > 0) {
      const storiesRes = await query(
        `SELECT id AS story_id, title FROM stories WHERE id = ANY($1::uuid[])`,
        [storyIds]
      );
      stories = storiesRes.rows;
    }

    const feedRes = await query(
      `SELECT EXTRACT(EPOCH FROM published_at)::bigint AS t, source
       FROM news
       WHERE published_at > NOW() - INTERVAL '${interval}'
       ORDER BY published_at ASC`,
      []
    );

    const payload = {
      window: windowKey,
      cascades: cascadesRes.rows.map((r: any) => ({
        cluster_id: r.cluster_id,
        story_id: r.story_id,
        items: r.items || [],
      })),
      stories,
      feed: feedRes.rows.map((r: any) => [Number(r.t), r.source]),
    };

    cacheSet(cascadeGraphCache, windowKey, payload);
    res.setHeader('X-Cache', 'miss');
    return res.json(payload);
  } catch (err: any) {
    console.error('[marketPublic] cascade-graph error:', err.message);
    return res.status(500).json({ error: 'cascade_graph_unavailable' });
  }
});

/**
 * GET /api/market/cascade-research?window=7d|30d (ТЗ-93, задача 3)
 * Статистика «кто чаще первый» + скорость каскада. Живые числа для вкладки
 * «Ресерч» страницы Каскадов. TTL 15 мин, ключ = окно.
 */
router.get('/cascade-research', async (req, res) => {
  try {
    const windowKey = (req.query.window as string) || '7d';
    if (windowKey !== '7d' && windowKey !== '30d') {
      return res.status(400).json({ error: 'window must be 7d|30d' });
    }
    const interval = CASCADE_WINDOWS[windowKey];

    const cached = cacheGet(cascadeResearchCache, windowKey, CASCADE_CHART_CACHE_TTL_MS);
    if (cached) {
      res.setHeader('X-Cache', 'hit');
      return res.json(cached);
    }

    const result = await query(
      `WITH items AS (
         SELECT ci.cluster_id, n.source, ci.lag_min
         FROM cluster_items ci
         JOIN news n ON n.id = ci.news_id
         JOIN clusters c ON c.id = ci.cluster_id
         WHERE c.first_published_at > NOW() - INTERVAL '${interval}'
       ),
       ranked AS (
         SELECT *, row_number() OVER (PARTITION BY cluster_id ORDER BY lag_min ASC, source) AS rn
         FROM items
       ),
       firsts AS (
         SELECT cluster_id, source AS first_source FROM ranked WHERE rn = 1
       ),
       seconds AS (
         SELECT cluster_id, lag_min AS second_lag FROM ranked WHERE rn = 2
       ),
       per_source AS (
         SELECT r.source,
                count(*) AS participations,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY r.lag_min)
                  FILTER (WHERE r.lag_min > 0) AS median_lag_not_first
         FROM ranked r
         GROUP BY r.source
       ),
       first_counts AS (
         SELECT first_source AS source, count(*) AS first_count
         FROM firsts
         GROUP BY first_source
       ),
       window_clusters AS (
         SELECT count(*) AS n FROM clusters
         WHERE first_published_at > NOW() - INTERVAL '${interval}'
       ),
       speed AS (
         SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY second_lag) AS median_second_lag,
                count(*) FILTER (WHERE second_lag <= 10) AS dup_le_10m,
                count(*) FILTER (WHERE second_lag <= 60) AS dup_le_60m,
                count(*) AS cascades_with_second
         FROM seconds
       )
       SELECT ps.source,
              COALESCE(fc.first_count, 0) AS first_count,
              ps.participations,
              ps.median_lag_not_first,
              wc.n AS clusters_total,
              s.median_second_lag,
              s.dup_le_10m,
              s.dup_le_60m,
              s.cascades_with_second
       FROM per_source ps
       LEFT JOIN first_counts fc ON fc.source = ps.source
       CROSS JOIN window_clusters wc
       CROSS JOIN speed s
       ORDER BY first_count DESC NULLS LAST`,
      []
    );

    const clustersTotal = result.rows.length > 0 ? Number(result.rows[0].clusters_total) : 0;
    const speedRow = result.rows.length > 0 ? result.rows[0] : null;
    const payload = {
      window: windowKey,
      clusters_total: clustersTotal,
      sources: result.rows.map((r: any) => ({
        source: r.source,
        first_count: Number(r.first_count),
        share: clustersTotal > 0 ? Number(r.first_count) / clustersTotal : 0,
        participations: Number(r.participations),
        first_rate: Number(r.participations) > 0 ? Number(r.first_count) / Number(r.participations) : 0,
        median_lag_not_first:
          r.median_lag_not_first != null ? Math.round(Number(r.median_lag_not_first)) : null,
      })),
      speed: {
        median_second_lag_min: speedRow?.median_second_lag != null ? Number(speedRow.median_second_lag) : null,
        cascades_with_second: speedRow ? Number(speedRow.cascades_with_second) : 0,
        dup_le_10m: speedRow ? Number(speedRow.dup_le_10m) : 0,
        dup_le_60m: speedRow ? Number(speedRow.dup_le_60m) : 0,
        dup_le_10m_share:
          speedRow && Number(speedRow.cascades_with_second) > 0
            ? Number(speedRow.dup_le_10m) / Number(speedRow.cascades_with_second)
            : 0,
        dup_le_60m_share:
          speedRow && Number(speedRow.cascades_with_second) > 0
            ? Number(speedRow.dup_le_60m) / Number(speedRow.cascades_with_second)
            : 0,
      },
    };

    cacheSet(cascadeResearchCache, windowKey, payload);
    res.setHeader('X-Cache', 'miss');
    return res.json(payload);
  } catch (err: any) {
    console.error('[marketPublic] cascade-research error:', err.message);
    return res.status(500).json({ error: 'cascade_research_unavailable' });
  }
});

/**
 * GET /api/market/cascade-chart?cluster_id=...
 * Свечи по инструментам тегов кластера (переиспользуем buildInstrumentsForTags:
 * до 3 тегов с инструментом) + метки времени новостей кластера. TTL 15 мин.
 */
router.get('/cascade-chart', async (req, res) => {
  try {
    const clusterId = req.query.cluster_id as string;
    if (!clusterId) {
      return res.status(400).json({ error: 'cluster_id required' });
    }

    const cached = cacheGet(cascadeChartCache, clusterId, CASCADE_CHART_CACHE_TTL_MS);
    if (cached) {
      res.setHeader('X-Cache', 'hit');
      return res.json(cached);
    }

    const clRes = await query(
      'SELECT id, tags, first_published_at, last_seen_at FROM clusters WHERE id = $1',
      [clusterId]
    );
    if (clRes.rows.length === 0) {
      return res.status(404).json({ error: 'Cluster not found' });
    }
    const cluster = clRes.rows[0];
    const anchor: string = cluster.first_published_at || cluster.last_seen_at;

    // Теги кластера: union matched_tags новостей-членов (realtime-кластеры
    // не заполняют clusters.tags), fallback — колонка clusters.tags
    const tagsRes = await query(
      `SELECT DISTINCT unnest(n.matched_tags) AS tag_id
       FROM cluster_items ci
       JOIN news n ON n.id = ci.news_id
       WHERE ci.cluster_id = $1
         AND n.matched_tags IS NOT NULL`,
      [clusterId]
    );
    const tagIds: string[] = tagsRes.rows.map((r: any) => r.tag_id);
    const effectiveTags = tagIds.length > 0 ? tagIds : (cluster.tags || []);

    const instruments = await buildInstrumentsForTags(effectiveTags, anchor);

    // ТЗ-97: многодневный охват — одним диапазонным запросом Finam от якорного
    // дня (instrument.date, уже разрешён со сдвигом) до дня last_seen_at кластера.
    // buildInstrumentsForTags не меняем — это пост-обработка только для /cascade-chart.
    const rangedInstruments: InstrumentChart[] = [];
    for (const instrument of instruments) {
      const d0 = instrument.date;
      let d1 = dateInTz(cluster.last_seen_at, instrument.timezone);
      let truncated = false;
      const d1Max = addDays(d0, CASCADE_CHART_MAX_RANGE_DAYS - 1);
      if (d1 > d1Max) {
        d1 = d1Max;
        truncated = true;
      }
      if (d1 <= d0) {
        // Однодневный каскад — поведение как до ТЗ-97, поля диапазона не выставляем.
        rangedInstruments.push(instrument);
        continue;
      }
      instrument.truncated = truncated;

      const [rangeTicker, rangeMic] = instrument.symbol.split('@');
      let rangeCandles: MarketCandle[];
      try {
        rangeCandles = (await marketRouter.getIntraday5minRange(rangeMic, rangeTicker, d0, d1)).candles;
      } catch (err: any) {
        if (err.code === 'finam_not_found') {
          continue; // пропустить инструмент
        }
        throw err;
      }

      if (rangeCandles.length === 0) {
        // Finam не хранит M5 за старые даты — оставляем однодневный график
        instrument.range_fallback = true;
        rangedInstruments.push(instrument);
        continue;
      }

      // Дотяжка вперёд (доп. к ТЗ-97): если каскад живёт до/после последней
      // свечи диапазона (напр. весь в выходные, а якорь сдвинут на пятницу),
      // после последней новости в охвате нет свечей — фронт-клиппинг спрячет
      // все маркеры. Дозапрашиваем следующие торговые дни в пределах той же
      // крышки 14 дней от d0. При truncated === true не дотягиваем — хвост
      // осознанно уходит в чип «+N вне графика».
      const lastCandleTime = rangeCandles[rangeCandles.length - 1].time;
      if (!truncated && lastCandleTime < cluster.last_seen_at) {
        const d1ForwardMax = addDays(d1, CASCADE_CHART_MAX_RANGE_DAYS);
        const capForwardMax = addDays(d0, CASCADE_CHART_MAX_RANGE_DAYS - 1);
        const forwardEnd = d1ForwardMax < capForwardMax ? d1ForwardMax : capForwardMax;
        const forwardStart = addDays(d1, 1);
        if (forwardStart <= forwardEnd) {
          let forwardCandles: MarketCandle[] = [];
          try {
            forwardCandles = (await marketRouter.getIntraday5minRange(rangeMic, rangeTicker, forwardStart, forwardEnd)).candles;
          } catch (err: any) {
            if (err.code !== 'finam_not_found') throw err;
            // finam_not_found: дотяжку пропускаем, оставляем исходный диапазон
          }
          if (forwardCandles.length > 0) {
            // Склейка: защита от дублей по time (если диапазоны пересеклись),
            // сортировка по возрастанию времени.
            const merged = new Map<string, MarketCandle>();
            for (const c of rangeCandles) merged.set(c.time, c);
            for (const c of forwardCandles) merged.set(c.time, c);
            rangeCandles = [...merged.values()].sort((a, b) => a.time.localeCompare(b.time));
          }
          // Пустой дозапрос (напр. понедельник ещё не наступил) — оставляем как есть,
          // завтра свечи появятся и TTL кэша подтянет их сам.
        }
      }

      // Свечи отсортированы по возрастанию (fetchBars отдаёт в порядке времени);
      // findNearestTimeIndex фронта полагается на сортировку.
      instrument.times = rangeCandles.map((c) => c.time);
      instrument.ohlc = rangeCandles.map((c) => [c.open, c.close, c.low, c.high]);
      instrument.volumes = rangeCandles.map((c) => c.volume ?? 0);
      instrument.dates = [...new Set(rangeCandles.map((c) => dateInTz(c.time, instrument.timezone)))];
      instrument.covered_until = rangeCandles[rangeCandles.length - 1].time;
      rangedInstruments.push(instrument);
    }

    // ТЗ-99: id и url новости — список новостей каскада в деталь-панели
    // становится кликабельным (ссылка на первоисточник / карточку новости).
    const newsRes = await query(
      `SELECT n.id, n.url, n.published_at,
              COALESCE(n.title_ru, n.title_original) AS title_ru, n.source
       FROM cluster_items ci
       JOIN news n ON n.id = ci.news_id
       WHERE ci.cluster_id = $1
       ORDER BY n.published_at ASC`,
      [clusterId]
    );

    const payload = {
      cluster_id: clusterId,
      published_at: anchor,
      instruments: rangedInstruments,
      news_markers: newsRes.rows.map((r: any) => ({
        id: r.id,
        url: r.url,
        published_at: r.published_at,
        title: r.title_ru,
        source: r.source,
      })),
    };

    cacheSet(cascadeChartCache, clusterId, payload);
    res.setHeader('X-Cache', 'miss');
    return res.json(payload);
  } catch (err: any) {
    if (
      err.code === 'finam_no_key' ||
      err.code === 'finam_maintenance' ||
      err.code === 'finam_auth_failed' ||
      err.code === 'finam_rate_limited'
    ) {
      return res.status(503).json({ error: 'market_unavailable' });
    }
    console.error('[marketPublic] cascade-chart error:', err.message);
    return res.status(500).json({ error: 'market_unavailable' });
  }
});

/**
 * GET /api/market/stories
 * Сюжеты с составом входящих кластеров. TTL 15 мин.
 */
router.get('/stories', async (req, res) => {
  try {
    const cached = cacheGet(storiesCache, 'all', STORIES_CACHE_TTL_MS);
    if (cached) {
      res.setHeader('X-Cache', 'hit');
      return res.json(cached);
    }

    const result = await query(
      `SELECT s.id, s.title, s.summary, s.started_at, s.last_seen_at,
              c.id AS cluster_id, c.size, c.max_sim, c.verdict, c.tags,
              c.first_published_at, c.last_seen_at AS cluster_last_seen_at,
              fn.title AS cluster_first_title
       FROM stories s
       LEFT JOIN clusters c ON c.story_id = s.id
       LEFT JOIN LATERAL (
         SELECT COALESCE(n.title_ru, n.title_original) AS title
         FROM cluster_items ci
         JOIN news n ON n.id = ci.news_id
         WHERE ci.cluster_id = c.id
         ORDER BY n.published_at ASC
         LIMIT 1
       ) fn ON true
       ORDER BY s.last_seen_at DESC NULLS LAST, c.size DESC NULLS LAST
       LIMIT 500`,
      []
    );

    const byStory = new Map<string, any>();
    for (const r of result.rows) {
      if (!byStory.has(r.id)) {
        byStory.set(r.id, {
          story_id: r.id,
          title: r.title,
          summary: r.summary,
          started_at: r.started_at,
          last_seen_at: r.last_seen_at,
          clusters: [],
        });
      }
      if (r.cluster_id) {
        byStory.get(r.id).clusters.push({
          cluster_id: r.cluster_id,
          size: r.size,
          max_sim: r.max_sim != null ? Number(r.max_sim) : null,
          verdict: r.verdict,
          tags: r.tags || [],
          first_published_at: r.first_published_at,
          last_seen_at: r.cluster_last_seen_at,
          first_title: r.cluster_first_title ?? null, // ТЗ-187: заголовок первой новости каскада
        });
      }
    }

    const payload = { stories: [...byStory.values()] };
    cacheSet(storiesCache, 'all', payload);
    res.setHeader('X-Cache', 'miss');
    return res.json(payload);
  } catch (err: any) {
    console.error('[marketPublic] stories error:', err.message);
    return res.status(500).json({ error: 'stories_unavailable' });
  }
});

/**
 * GET /api/market/topics (ТЗ-115, задача 4)
 * Темы последнего done-прогона topics-worker, сортировка news_count DESC.
 * Темы без имени (named=false) отдаём с name=null — фронт покажет
 * «Тема без названия (формируется)» (штатно до крона нейминга 04:10 МСК).
 * TTL 15 мин, публичная, read-only. При TOPICS_ENABLED != 'true' — 404.
 */
router.get('/topics', async (req, res) => {
  if (!TOPICS_ENABLED) {
    return res.status(404).json({ error: 'topics_disabled' });
  }
  try {
    const cached = cacheGet(topicsCache, 'all', TOPICS_CACHE_TTL_MS);
    if (cached) {
      res.setHeader('X-Cache', 'hit');
      return res.json(cached);
    }

    const runRes = await query(
      `SELECT id, window_days, news_count, noise_count, finished_at
       FROM topic_runs
       WHERE status = 'done'
       ORDER BY finished_at DESC NULLS LAST
       LIMIT 1`,
      []
    );

    let payload: any;
    if (runRes.rows.length === 0) {
      // Прогона ещё не было — пустое состояние (не ошибка)
      payload = {
        run_at: null,
        window_days: null,
        topics_total: 0,
        news_covered: 0,
        noise_count: 0,
        topics: [],
      };
    } else {
      const run = runRes.rows[0];
      const topicsRes = await query(
        `SELECT t.id, t.name, t.summary, t.named, t.news_count, t.span_days, t.sources_count,
                t.trend, t.daily,
                le.last_event_at
         FROM topics t
         LEFT JOIN LATERAL (
           SELECT MAX(n.published_at) AS last_event_at
           FROM topic_items ti
           JOIN news n ON n.id = ti.news_id
           WHERE ti.topic_id = t.id
         ) le ON true
         WHERE t.run_id = $1
         ORDER BY t.news_count DESC`,
        [run.id]
      );
      payload = {
        run_at: run.finished_at,
        window_days: run.window_days,
        topics_total: topicsRes.rows.length,
        news_covered: run.news_count != null ? Number(run.news_count) : 0,
        noise_count: run.noise_count != null ? Number(run.noise_count) : 0,
        topics: topicsRes.rows.map((r: any) => ({
          id: r.id,
          // unnamed-темы — строго name=null (не пустая строка)
          name: r.named ? r.name : null,
          summary: r.named ? r.summary : null,
          news_count: Number(r.news_count),
          span_days: r.span_days != null ? Number(r.span_days) : null,
          sources_count: r.sources_count != null ? Number(r.sources_count) : null,
          trend: r.trend,
          daily: r.daily || [],
          // ТЗ-184 v3: MAX(published_at) членов темы — для сортировки «по событию»
          last_event_at: r.last_event_at ?? null,
        })),
      };
    }

    cacheSet(topicsCache, 'all', payload);
    res.setHeader('X-Cache', 'miss');
    return res.json(payload);
  } catch (err: any) {
    console.error('[marketPublic] topics error:', err.message);
    return res.status(500).json({ error: 'topics_unavailable' });
  }
});

/**
 * GET /api/market/virality (ТЗ-185, задача 4)
 * Сводный отчёт аналитики виральности: последний отчёт по каждому скоупу
 * (cascades_24h | stories_7d | topics) из virality_reports.
 * Публичная, read-only, без флагов: null-скоуп — норма (прогона ещё не было
 * или скоуп недоступен на сборке). TTL 15 мин.
 */
router.get('/virality', async (req, res) => {
  try {
    const cached = cacheGet(viralityCache, 'all', VIRALITY_CACHE_TTL_MS);
    if (cached) {
      res.setHeader('X-Cache', 'hit');
      return res.json(cached);
    }

    const result = await query(
      `SELECT DISTINCT ON (scope) scope, generated_at, payload
       FROM virality_reports
       WHERE scope IN ('cascades_24h', 'stories_7d', 'topics')
       ORDER BY scope, generated_at DESC`,
      []
    );

    const scopes: Record<string, any> = {
      cascades_24h: null,
      stories_7d: null,
      topics: null,
    };
    let generatedAt: string | null = null;
    for (const r of result.rows) {
      scopes[r.scope] = r.payload;
      const t = new Date(r.generated_at).toISOString();
      if (!generatedAt || t > generatedAt) generatedAt = t;
    }

    const payload = { generated_at: generatedAt, scopes };
    cacheSet(viralityCache, 'all', payload);
    res.setHeader('X-Cache', 'miss');
    return res.json(payload);
  } catch (err: any) {
    console.error('[marketPublic] virality error:', err.message);
    return res.status(500).json({ error: 'virality_unavailable' });
  }
});

/**
 * GET /api/market/source-stats?days=30 (ТЗ-186, задача 4)
 * Динамика эффективности источников по ночным срезам source_stats_daily
 * (окно 7 дней, конец окна — конец суток МСК; срезы пишет cron 05:40 МСК).
 * Контракт: sources[] — все источники за период, points отсортированы по дате,
 * latest — последний срез, week_ago — срез, ближайший к (latest − 7 дней)
 * (не строго ровно 7: округление до ближайшего имеющегося среза снизу).
 * Пустое состояние (срезов ещё нет) — sources: [], не ошибка.
 * TTL 15 мин, ключ = days. Публичная, read-only, без флагов.
 */
router.get('/source-stats', async (req, res) => {
  try {
    const daysRaw = parseInt((req.query.days as string) ?? '', 10);
    const days = Number.isFinite(daysRaw) && daysRaw > 0 ? Math.min(daysRaw, 365) : 30;
    const cacheKey = String(days);

    const cached = cacheGet(sourceStatsCache, cacheKey, SOURCE_STATS_CACHE_TTL_MS);
    if (cached) {
      res.setHeader('X-Cache', 'hit');
      return res.json(cached);
    }

    const firstRes = await query(
      `SELECT MIN(stat_date)::text AS first_date FROM source_stats_daily WHERE window_days = 7`,
      []
    );
    const result = await query(
      `SELECT stat_date::text AS stat_date, source, first_count, share, participations, median_lag_not_first_min
       FROM source_stats_daily
       WHERE window_days = 7
         AND stat_date >= (NOW() AT TIME ZONE 'UTC' AT TIME ZONE 'Europe/Moscow')::date - $1::int
       ORDER BY stat_date ASC`,
      [days]
    );

    const snapshotsFrom =
      firstRes.rows[0]?.first_date != null ? String(firstRes.rows[0].first_date).slice(0, 10) : null;

    interface SourcePoint {
      date: string;
      first_count: number;
      share: number;
      participations: number;
      median_lag_not_first_min: number | null;
    }
    const bySource = new Map<string, SourcePoint[]>();
    for (const r of result.rows) {
      const source = String(r.source);
      const point: SourcePoint = {
        date: String(r.stat_date).slice(0, 10),
        first_count: Number(r.first_count),
        share: Number(r.share),
        participations: Number(r.participations),
        median_lag_not_first_min: r.median_lag_not_first_min != null ? Number(r.median_lag_not_first_min) : null,
      };
      const arr = bySource.get(source) || [];
      arr.push(point);
      bySource.set(source, arr);
    }

    const sources = Array.from(bySource.entries()).map(([source, points]) => {
      const latest = points[points.length - 1];
      // week_ago: срез, ближайший к (latest − 7 дней); «снизу» = самый поздний
      // имеющийся не раньше целевой даты, иначе — самый ранний имеющийся
      let weekAgo: { date: string; share: number } | null = null;
      if (points.length > 1) {
        const target = new Date(`${latest.date}T00:00:00Z`).getTime() - 7 * 24 * 60 * 60 * 1000;
        let floor: SourcePoint | null = null;
        let ceil: SourcePoint | null = null;
        for (const p of points) {
          const t = new Date(`${p.date}T00:00:00Z`).getTime();
          if (t <= target && (!floor || t > new Date(`${floor.date}T00:00:00Z`).getTime())) floor = p;
          if (t >= target && (!ceil || t < new Date(`${ceil.date}T00:00:00Z`).getTime())) ceil = p;
        }
        const pick = floor ?? ceil;
        if (pick && pick.date !== latest.date) {
          weekAgo = { date: pick.date, share: pick.share };
        }
      }
      return {
        source,
        points,
        latest: { date: latest.date, share: latest.share, first_count: latest.first_count },
        week_ago: weekAgo,
      };
    });

    const payload = { days, snapshots_from: snapshotsFrom, sources };
    cacheSet(sourceStatsCache, cacheKey, payload);
    res.setHeader('X-Cache', 'miss');
    return res.json(payload);
  } catch (err: any) {
    console.error('[marketPublic] source-stats error:', err.message);
    return res.status(500).json({ error: 'source_stats_unavailable' });
  }
});

/**
 * GET /api/market/topic?id=<uuid> (ТЗ-115, задача 4)
 * Детальная карточка темы: новости (topic_items JOIN news, time DESC, лимит 200),
 * каскады в теме (JOIN cluster_items по news_id, overlap DESC, лимит 20),
 * сюжеты в теме (news_id → cluster_items → clusters.story_id, overlap DESC, лимит 20).
 * TTL 15 мин, публичная, read-only. При TOPICS_ENABLED != 'true' — 404.
 */
router.get('/topic', async (req, res) => {
  if (!TOPICS_ENABLED) {
    return res.status(404).json({ error: 'topics_disabled' });
  }
  try {
    const topicId = req.query.id as string;
    if (!topicId) {
      return res.status(400).json({ error: 'id required' });
    }

    const cached = cacheGet(topicCache, topicId, TOPICS_CACHE_TTL_MS);
    if (cached) {
      res.setHeader('X-Cache', 'hit');
      return res.json(cached);
    }

    const tRes = await query(
      `SELECT id, name, summary, named, news_count, span_days, sources_count, trend, daily
       FROM topics
       WHERE id = $1`,
      [topicId]
    );
    if (tRes.rows.length === 0) {
      return res.status(404).json({ error: 'topic_not_found' });
    }
    const t = tRes.rows[0];

    const newsRes = await query(
      `SELECT n.id, n.published_at, n.source,
              COALESCE(n.title_ru, n.title_original) AS title_ru, n.url
       FROM topic_items ti
       JOIN news n ON n.id = ti.news_id
       WHERE ti.topic_id = $1
       ORDER BY n.published_at DESC
       LIMIT 200`,
      [topicId]
    );

    // Каскады в теме: overlap = сколько новостей темы входит в каскад
    const cascadesRes = await query(
      `SELECT c.id,
              fn.title,
              c.size AS news_count,
              COUNT(*) AS overlap
       FROM topic_items ti
       JOIN cluster_items ci ON ci.news_id = ti.news_id
       JOIN clusters c ON c.id = ci.cluster_id
       LEFT JOIN LATERAL (
         SELECT COALESCE(n.title_ru, n.title_original) AS title
         FROM cluster_items ci2
         JOIN news n ON n.id = ci2.news_id
         WHERE ci2.cluster_id = c.id
         ORDER BY n.published_at ASC
         LIMIT 1
       ) fn ON true
       WHERE ti.topic_id = $1
       GROUP BY c.id, fn.title, c.size
       ORDER BY overlap DESC
       LIMIT 20`,
      [topicId]
    );

    // Сюжеты в теме: news_id темы → каскады → сюжет (clusters.story_id);
    // overlap = сколько новостей темы входит в каскады сюжета
    const storiesRes = await query(
      `SELECT s.id, s.title AS name, COUNT(*) AS overlap
       FROM topic_items ti
       JOIN cluster_items ci ON ci.news_id = ti.news_id
       JOIN clusters c ON c.id = ci.cluster_id
       JOIN stories s ON s.id = c.story_id
       WHERE ti.topic_id = $1
       GROUP BY s.id, s.title
       ORDER BY overlap DESC
       LIMIT 20`,
      [topicId]
    );

    const payload = {
      id: t.id,
      name: t.named ? t.name : null,
      summary: t.named ? t.summary : null,
      stats: {
        news_count: Number(t.news_count),
        span_days: t.span_days != null ? Number(t.span_days) : null,
        sources_count: t.sources_count != null ? Number(t.sources_count) : null,
        trend: t.trend,
        daily: t.daily || [],
      },
      news: newsRes.rows.map((r: any) => ({
        id: r.id,
        time: r.published_at,
        source: r.source,
        title: r.title_ru,
        url: r.url,
      })),
      cascades: cascadesRes.rows.map((r: any) => ({
        id: r.id,
        title: r.title,
        news_count: Number(r.news_count),
        overlap: Number(r.overlap),
      })),
      stories: storiesRes.rows.map((r: any) => ({
        id: r.id,
        name: r.name,
        overlap: Number(r.overlap),
      })),
    };

    cacheSet(topicCache, topicId, payload);
    res.setHeader('X-Cache', 'miss');
    return res.json(payload);
  } catch (err: any) {
    console.error('[marketPublic] topic error:', err.message);
    return res.status(500).json({ error: 'topics_unavailable' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-56: watchlist котировок для радио — тикеры из активных тегов портфеля
// ═══════════════════════════════════════════════════════════════════════════

const WATCHLIST_CACHE_TTL_MS = 2 * 60 * 1000; // синхрон с TTL_PRICE_MS (2 мин)

interface WatchlistEntry {
  symbol: string; // "SBER@MISX"
  tag_id: string;
  tag_name: string;
  price: number;
  changePct: number;
  currency: 'RUB' | 'USD' | null; // для озвучки: рубли/доллары
  ts: number;
}

const watchlistCache = new Map<string, { at: number; payload: WatchlistEntry[] }>();

/** Валюта по MIC: MOEX → RUB, NASDAQ/NYSE → USD, прочее → null (без суффикса). */
function currencyByMic(mic: string): 'RUB' | 'USD' | null {
  const m = mic.toUpperCase();
  if (m === 'MISX') return 'RUB';
  if (m === 'XNGS' || m === 'XNYS') return 'USD';
  return null;
}

/**
 * GET /api/market/watchlist-quotes (auth)
 *
 * Тикеры из активных тегов юзера (`portfolios.is_frozen = FALSE`,
 * `enriched_data.symbol` или `ticker + mic`). Цены через
 * `marketRouter.getCurrentPricesBatch` (Finam, кэш 2 мин).
 * Кэш ответа 2 мин по user_id.
 *
 * Используется фронтом: Watchlist в /radio + buildQuotesSegments в эфире.
 * До батча — явный pre-check Finam (maintenance/нет ключа), иначе batch
 * глотал бы ошибки и maintenance выглядел бы как «пустой список».
 */
router.get('/watchlist-quotes', authMiddleware, async (req: AuthRequest, res) => {
  const userId = req.user?.userId; // auth.ts: req.user = { userId, email }
  if (!userId) {
    return res.status(401).json({ error: 'auth_required' });
  }

  if (!hasFinamKey() || isInMaintenanceWindow()) {
    return res.status(503).json({ error: 'market_unavailable' });
  }

  // Cache hit
  const cached = watchlistCache.get(userId);
  if (cached && Date.now() - cached.at < WATCHLIST_CACHE_TTL_MS) {
    res.setHeader('X-Cache', 'hit');
    return res.json({ quotes: cached.payload, ts: cached.at });
  }

  try {
    // 1. Активные теги юзера + enriched_data (порядок — алфавит по tag_name)
    const tagRes = await query(
      `SELECT p.tag_id, p.tag_name, udt.enriched_data
       FROM portfolios p
       JOIN user_defined_tags udt ON udt.tag_id = p.tag_id
       WHERE p.user_id = $1 AND p.is_frozen = FALSE
       ORDER BY p.tag_name ASC`,
      [userId]
    );

    // 2. Резолв symbol (тот же паттерн, что buildInstrumentsForTags)
    const items: { ticker: string; exchange: string; tagId: string; tagName: string; symbol: string }[] = [];
    for (const row of tagRes.rows) {
      let enriched = row.enriched_data;
      if (typeof enriched === 'string') {
        try { enriched = JSON.parse(enriched); } catch { enriched = null; }
      }
      if (!enriched || typeof enriched !== 'object') continue;

      const symbol = enriched.symbol || null;
      const ticker = enriched.ticker || null;
      const mic = enriched.mic || null;

      if (!symbol && !(ticker && mic)) continue;

      let resolvedTicker: string;
      let exchangeMic: string;
      if (symbol) {
        const parts = symbol.split('@');
        if (parts.length !== 2) continue;
        resolvedTicker = parts[0];
        exchangeMic = parts[1];
      } else {
        resolvedTicker = ticker;
        exchangeMic = mic;
      }

      items.push({
        ticker: resolvedTicker,
        exchange: exchangeMic,
        tagId: row.tag_id,
        tagName: row.tag_name,
        symbol: symbol || `${resolvedTicker}@${exchangeMic}`,
      });
    }

    // 3. Batch-запрос цен (кэш Finam 2 мин — дедупликация внутри)
    let payload: WatchlistEntry[] = [];
    if (items.length > 0) {
      const priceItems = items.map((i) => ({ ticker: i.ticker, exchange: i.exchange }));
      const priceMap = await marketRouter.getCurrentPricesBatch(priceItems);

      for (const item of items) {
        const key = `${item.ticker}@${item.exchange}`;
        const quote = priceMap.get(key);
        if (!quote) continue; // Finam не вернул цену — пропускаем
        payload.push({
          symbol: item.symbol,
          tag_id: item.tagId,
          tag_name: item.tagName,
          price: quote.price,
          changePct: quote.changePct,
          currency: currencyByMic(item.exchange),
          ts: Date.now(),
        });
      }
    }

    watchlistCache.set(userId, { at: Date.now(), payload });
    res.setHeader('X-Cache', 'miss');
    return res.json({ quotes: payload, ts: Date.now() });
  } catch (err: any) {
    console.error('[marketPublic] watchlist-quotes error:', err.message);
    if (
      err.code === 'finam_no_key' ||
      err.code === 'finam_maintenance' ||
      err.code === 'finam_auth_failed' ||
      err.code === 'finam_rate_limited'
    ) {
      return res.status(503).json({ error: 'market_unavailable' });
    }
    return res.status(500).json({ error: 'watchlist_unavailable' });
  }
});

/**
 * ТЗ-143. GET /api/market/chart?ticker=SBER&exchange=MOEX&tf=d1&range=3M
 *
 * Свечи для chart-block в конспекте урока. Публичный (как /news-chart):
 * открытый урок смотрит и гость.
 *
 * tf=d1: дневки через getDailyCandles. range → days (календарный запас):
 *   1M=45, 3M=120, 6M=240, 1Y=365 (потолок адаптера — 365,
 *   finamMarketAdapter.ts:144: days = Math.min(Math.max(days, 1), 365)).
 * tf=m5: 5-минутки через getIntraday5minRange (метод каскад-графика ТЗ-92):
 *   1D=сегодня, 1W=7 и 1M=31 календарный день до сегодня включительно,
 *   даты в таймзоне биржи (контракт адаптера, finamMarketAdapter.ts:211).
 *
 * Ответ: { ticker, exchange, exchange_name, tf, range, timezone, times, ohlc, volumes }
 * — times: для d1 даты 'YYYY-MM-DD', для m5 полные ISO UTC (CandleChart сам
 * форматирует по timezone: метка MM-DD для дат, HH:MM для интрадея,
 * CandleChart.tsx:16-19). ohlc=[o,c,l,h] — shape пропсов CandleChart.
 */
const CHART_D1_DAYS: Record<string, number> = { '1M': 45, '3M': 120, '6M': 240, '1Y': 365 };
const CHART_M5_SPAN: Record<string, number> = { '1D': 1, '1W': 7, '1M': 31 };
const CHART_MIC_TO_ALIAS: Record<string, string> = { MISX: 'MOEX', XNGS: 'NASDAQ', XNYS: 'NYSE' };

router.get('/chart', async (req, res) => {
  try {
    const ticker = String(req.query.ticker || '').trim().toUpperCase();
    const exchange = String(req.query.exchange || 'MOEX').trim().toUpperCase();
    const tf = String(req.query.tf || 'd1').trim().toLowerCase();
    const range = String(req.query.range || '').trim().toUpperCase();

    if (!/^[A-Z0-9][A-Z0-9.\-]{0,14}$/.test(ticker)) {
      return res.status(400).json({ error: 'ticker is required' });
    }
    if (!/^[A-Z0-9]{2,10}$/.test(exchange)) {
      return res.status(400).json({ error: 'bad exchange' });
    }
    if (tf !== 'd1' && tf !== 'm5') {
      return res.status(400).json({ error: 'bad tf' });
    }
    const effRange = range || (tf === 'm5' ? '1D' : '3M');
    if (tf === 'd1' && !CHART_D1_DAYS[effRange]) return res.status(400).json({ error: 'bad range' });
    if (tf === 'm5' && !CHART_M5_SPAN[effRange]) return res.status(400).json({ error: 'bad range' });

    const cacheKey = `${ticker}@${exchange}:${tf}:${effRange}`;
    const cached = chartCache.get(cacheKey);
    if (cached && Date.now() - cached.at < cached.ttl) {
      res.setHeader('X-Cache', 'hit');
      return res.json(cached.payload);
    }

    // MIC для таймзоны: exchange у нас алиас (MOEX) или сырой MIC — ищем в обе стороны.
    const mic = Object.entries(CHART_MIC_TO_ALIAS).find(([, a]) => a === exchange)?.[0] ?? exchange;
    const tz = micTimezone(mic);

    let candles: MarketCandle[];
    if (tf === 'm5') {
      const span = CHART_M5_SPAN[effRange];
      const endDate = dateInTz(new Date().toISOString(), tz);
      const startDate = addDays(endDate, -(span - 1));
      ({ candles } = await getIntraday5minRange(exchange, ticker, startDate, endDate));
    } else {
      ({ candles } = await getDailyCandles(exchange, ticker, CHART_D1_DAYS[effRange]));
    }

    // Имя биржи для шапки блока — по справочнику Финама.
    let exchangeName = exchange;
    try {
      const exchanges = await getExchanges();
      exchangeName = exchanges.find((e) => e.mic.toUpperCase() === mic)?.name ?? exchange;
    } catch { /* справочник недоступен — шапка покажет код биржи */ }

    const times = tf === 'm5'
      ? candles.map((c) => new Date(c.time).toISOString())
      : candles.map((c) => formatMskLocal(new Date(c.time)).slice(0, 10));
    const payload = {
      ticker,
      exchange,
      exchange_name: exchangeName,
      tf,
      range: effRange,
      timezone: tz,
      times,
      ohlc: candles.map((c) => [c.open, c.close, c.low, c.high]),
      volumes: candles.map((c) => c.volume ?? 0),
    };

    // TTL: свеча за сегодня ещё «живая» → короткий кэш; только закрытые → сутки.
    // m5 сегодняшнего дня всегда живые → короткий TTL.
    const today = dateInTz(new Date().toISOString(), tz);
    const includesToday = tf === 'm5'
      ? effRange === '1D' || times.some((t) => dateInTz(t, tz) === today)
      : times[times.length - 1] === today;
    const ttl = candles.length === 0
      ? CHART_CACHE_EMPTY_MS
      : (includesToday ? CHART_CACHE_TODAY_MS : CHART_CACHE_PAST_MS);

    evictChartCache();
    chartCache.set(cacheKey, { at: Date.now(), ttl, payload });
    res.setHeader('X-Cache', 'miss');
    return res.json(payload);
  } catch (err: any) {
    // Тот же маппинг, что у /news-chart: деградация Финама — 503,
    // фронт показывает заставку «Данные недоступны», а не 500-страницу.
    if (
      err.code === 'finam_no_key' ||
      err.code === 'finam_maintenance' ||
      err.code === 'finam_auth_failed' ||
      err.code === 'finam_rate_limited'
    ) {
      return res.status(503).json({ error: 'market_unavailable' });
    }
    console.error('[marketPublic] chart error:', err.message);
    return res.status(500).json({ error: 'market_unavailable' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-256: GET /api/market/index-quote — значение IMOEX и % изменения (MOEX ISS)
// Публичный (эфир радио доступен гостю), кэш 60 с. Ошибка ISS → 502 { error },
// фронт молча пропускает шаг 1.5 эфира.
// ═══════════════════════════════════════════════════════════════════════════

const INDEX_QUOTE_CACHE_TTL_MS = 60 * 1000;
const indexQuoteRouteCache = new Map<string, { at: number; payload: any }>();

router.get('/index-quote', async (_req, res) => {
  try {
    const cached = cacheGet(indexQuoteRouteCache, 'IMOEX', INDEX_QUOTE_CACHE_TTL_MS);
    if (cached) {
      res.setHeader('X-Cache', 'hit');
      return res.json(cached);
    }
    const quote = await getIndexQuote('IMOEX');
    cacheSet(indexQuoteRouteCache, 'IMOEX', quote);
    res.setHeader('X-Cache', 'miss');
    return res.json(quote);
  } catch (err: any) {
    console.error('[marketPublic] index-quote error:', err.message);
    return res.status(502).json({ error: 'index_quote_unavailable' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-280: публичные ручки терминала «ИИ хедж-фонд» (гейт ai_fund, read-only).
// Потребитель — RU-коннектор терминала (ТЗ-282). Ошибки — только через
// sendMarketError (контракт важен: терминал различает бизнес-ошибку и сбой
// по телу {error, code}). Под крышкой — discovery-хелперы/методы marketRouter,
// адаптер напрямую не импортируем.
// ═══════════════════════════════════════════════════════════════════════════

const TERMINAL_SEARCH_CACHE_TTL_MS = 15 * 60 * 1000;
const TERMINAL_CANDLES_CACHE_TTL_MS = 60 * 1000;
const terminalSearchCache = new Map<string, { at: number; payload: any }>();
const terminalCandlesCache = new Map<string, { at: number; payload: any }>();

// Зеркало EXCHANGE_TO_MIC адаптера (константа-именование, не данные):
// нужно для поля exchange в ответе поиска, адаптер ради этого не тянем.
const MIC_TO_EXCHANGE: Record<string, string> = {
  MISX: 'MOEX',
  XNGS: 'NASDAQ',
  XNYS: 'NYSE',
};

function parseSymbolParam(raw: unknown): { ticker: string; mic: string } | null {
  const symbol = String(raw || '').trim();
  const parts = symbol.split('@');
  if (parts.length !== 2 || !parts[0].trim() || !parts[1].trim()) return null;
  return { ticker: parts[0].trim(), mic: parts[1].trim() };
}

// ТЗ-280 Задача 3: GET /api/market/search?q=&limit= (кэш 15 мин, ключ q|limit)
router.get('/search', authMiddleware, requireFeatureGate('ai_fund', 'ИИ хедж-фонд'), async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const limit = Math.min(Math.max(parseInt(String(req.query.limit || '10'), 10) || 10, 1), 15);
    if (q.length < 2) {
      return res.status(400).json({ error: 'q must be at least 2 characters' });
    }

    const cacheKey = `${q.toLowerCase()}|${limit}`;
    const cached = cacheGet(terminalSearchCache, cacheKey, TERMINAL_SEARCH_CACHE_TTL_MS);
    if (cached) {
      res.setHeader('X-Cache', 'hit');
      return res.json(cached);
    }

    const assets = await marketRouter.getAssets();
    const qUpper = q.toUpperCase();
    const qRu = q.toLowerCase();
    const isIsinQuery = /^[A-Z]{2}[A-Z0-9]{0,10}$/.test(qUpper) && /[0-9]/.test(qUpper);

    const isinMatch: any[] = [];
    const starts: any[] = [];
    const contains: any[] = [];
    const nameMatch: any[] = [];

    for (const a of assets) {
      if (a.is_archived) continue;
      const t = String(a.ticker || '').toUpperCase();
      const nm = String(a.name || '').toLowerCase();
      if (isIsinQuery && String(a.isin || '').toUpperCase().startsWith(qUpper)) {
        isinMatch.push(a);
        continue;
      }
      if (t.startsWith(qUpper)) starts.push(a);
      else if (t.includes(qUpper)) contains.push(a);
      else if (qRu.length >= 3 && nm.includes(qRu)) nameMatch.push(a);
      if (starts.length >= limit) break;
    }

    const results = [...isinMatch, ...starts, ...contains, ...nameMatch]
      .slice(0, limit)
      .map((a: any) => {
        const ticker = String(a.ticker || '').toUpperCase();
        const mic = String(a.mic || '').toUpperCase();
        return {
          symbol: `${ticker}@${mic}`,
          ticker,
          name: a.name,
          mic,
          exchange: MIC_TO_EXCHANGE[mic] ?? mic,
          market: mic === 'MISX' ? 'ru' : 'us',
          source: 'finam',
          isin: a.isin ?? null,
        };
      });

    const payload = { results };
    cacheSet(terminalSearchCache, cacheKey, payload);
    res.setHeader('X-Cache', 'miss');
    return res.json(payload);
  } catch (err: any) {
    sendMarketError(res, err);
  }
});

// ТЗ-280 Задача 4: GET /api/market/candles?symbol=&tf=daily|w|m5&limit=&date=
router.get('/candles', authMiddleware, requireFeatureGate('ai_fund', 'ИИ хедж-фонд'), async (req, res) => {
  try {
    const parsed = parseSymbolParam(req.query.symbol);
    if (!parsed) return res.status(400).json({ error: 'symbol must be ticker@MIC' });
    const tf = String(req.query.tf || '').trim();
    const limit = Math.min(Math.max(parseInt(String(req.query.limit || '300'), 10) || 300, 1), 300);
    const { ticker, mic } = parsed;

    const dateRaw = String(req.query.date || '').trim();
    if (dateRaw && !/^\d{4}-\d{2}-\d{2}$/.test(dateRaw)) {
      return res.status(400).json({ error: 'bad date, expected YYYY-MM-DD' });
    }

    const cacheKey = `${ticker.toUpperCase()}@${mic.toUpperCase()}|${tf}|${limit}|${tf === 'm5' ? dateRaw : ''}`;
    const cached = cacheGet(terminalCandlesCache, cacheKey, TERMINAL_CANDLES_CACHE_TTL_MS);
    if (cached) {
      res.setHeader('X-Cache', 'hit');
      return res.json(cached);
    }

    let candles: MarketCandle[];
    let provider: string;
    if (tf === 'daily') {
      ({ candles, provider } = await marketRouter.getDailyCandles(mic, ticker, limit));
    } else if (tf === 'w') {
      ({ candles, provider } = await marketRouter.getWeeklyCandles(mic, ticker, limit));
    } else if (tf === 'm5') {
      // Интрадей привязан к сессии: date опционален, дефолт — dateInTz(now, tz)
      // с откатом сб/вс на пятницу (эвристики праздников РФ нет; терминал может
      // передать date явно — решение по верификации тимлида 2026-12-24).
      let date = dateRaw;
      if (!date) {
        const tz = micTimezone(mic);
        const today = dateInTz(new Date().toISOString(), tz);
        const dow = new Date(`${today}T12:00:00Z`).getUTCDay();
        date = dow === 0 ? addDays(today, -2) : dow === 6 ? addDays(today, -1) : today;
      }
      ({ candles, provider } = await marketRouter.getIntraday5min(mic, ticker, date));
    } else {
      return res.status(400).json({ error: tf ? `unsupported_tf: ${tf}` : 'tf required (daily|w|m5)' });
    }

    // limit — верхняя граница ответа: окно провайдера в днях может вернуть
    // больше баров (календарные выходные), отдаём последние limit (asc-сорт).
    const payload = { provider, currency: currencyByMic(mic) ?? 'USD', candles: candles.slice(-limit) };
    cacheSet(terminalCandlesCache, cacheKey, payload);
    res.setHeader('X-Cache', 'miss');
    return res.json(payload);
  } catch (err: any) {
    sendMarketError(res, err);
  }
});

// ТЗ-280 Задача 5: GET /api/market/quote?symbol= (без серверного кэша —
// адаптерный TTL_PRICE_MS=120с уже держит лимит Finam 200 req/min)
router.get('/quote', authMiddleware, requireFeatureGate('ai_fund', 'ИИ хедж-фонд'), async (req, res) => {
  try {
    const parsed = parseSymbolParam(req.query.symbol);
    if (!parsed) return res.status(400).json({ error: 'symbol must be ticker@MIC' });
    const { ticker, mic } = parsed;

    // getCurrentPrice глотает ошибки и вернёт quote:null — поэтому деградация
    // Финама проверяется до вызова (паттерн watchlist-quotes, ТЗ-56), иначе
    // «нет ключа» выглядело бы как 404 «инструмент не найден».
    if (!hasFinamKey()) {
      return sendMarketError(res, Object.assign(new Error('FINAM_MARKET_SECRET is not set'), { code: 'finam_no_key' }));
    }
    if (isInMaintenanceWindow()) {
      return sendMarketError(res, Object.assign(new Error('Finam maintenance window'), { code: 'finam_maintenance' }));
    }

    const { quote, provider } = await marketRouter.getCurrentPriceStrict(mic, ticker);
    if (!quote) {
      return sendMarketError(
        res,
        Object.assign(new Error(`Quote not found for ${ticker.toUpperCase()}@${mic.toUpperCase()}`), {
          code: 'finam_not_found',
        })
      );
    }

    return res.json({
      price: quote.price,
      changePct: quote.changePct ?? 0,
      currency: currencyByMic(mic) ?? 'USD',
      asOf: new Date().toISOString(),
      provider,
    });
  } catch (err: any) {
    sendMarketError(res, err);
  }
});

export default router;
