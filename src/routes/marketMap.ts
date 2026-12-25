/**
 * =============================================================================
 * PULSE — Публичная страница «Где активность» (ТЗ-284, Задача 2)
 * =============================================================================
 *
 * Ручки потребляют память процесса (TimeMachine, ТЗ-278), в БД — только
 * счётчик новостей по тегам-тикерам (leaders, кэш 60 с).
 *
 * Контракт гейта монстров (единый пейволл на фронте):
 *   - GET /leaders, /volumes        — публичные (auth опционален);
 *   - GET /monsters, /monsters/balance — гейт фича-флаг `l2monsters`.
 *     Аноним и бесплатный получают ОДИНАКОВЫЙ 403 { upgrade_required: true }
 *     (НЕ 401) — фронт в обоих случаях рисует блюр-пейволл, раздельных
 *     сценариев «войди»/«подключи» нет (решение ТЗ-284).
 *
 * Безопасность (обязательный блок ТЗ-284):
 *   - гейт — свежий hasFeature на каждый запрос (grace-aware), не по claim JWT;
 *   - is_blocked: auth.ts его НЕ проверяет (проверка ТЗ-284) — проверяем здесь
 *     свежим запросом (зафиксировано в коммите: проверка в гейте, не в auth);
 *   - TIMEMACHINE_KEY наружу не отдаётся (модуль client маскирует);
 *   - лимит — общий timemachineLimiter на монтировании.
 *
 * Монтирование: app.use('/api/market-map', timemachineLimiter, marketMapRoutes)
 */

import { Router, type NextFunction, type Response } from 'express';
import { query } from '../config/db';
import { timeMachineClient } from '../services/timemachine/client';
import type { LeaderRow, MonsterRow } from '../services/timemachine/streams';
import { hasFeature, getActivePlans } from '../services/subscription';
import { optionalAuth } from '../middleware/optionalAuth';
import type { AuthRequest } from '../middleware/auth';

const router = Router();
const USE_SQLITE = process.env.USE_SQLITE === 'true';

/** ТЗ-285 Задача 1: нормализация символов фабрики — 'GTRK@MISX' → 'GTRK'.
 *  Идемпотентна (символы без '@' проходят как есть). */
export function stripMic(symbol: string): string {
  const at = symbol.indexOf('@');
  return at > 0 ? symbol.slice(0, at) : symbol;
}

/** TZ-286 Задача 4: база тикера для маппинга news24/tag — со срезом суффикса
 *  режима переговорных сделок: 'BABA-RM@MISX' → 'BABA'. Фабричный тег хранит
 *  ticker='BABA' (а полный marketSymbol — в enriched_data.symbol для графика). */
export function baseTicker(symbol: string): string {
  return stripMic(symbol).toUpperCase().replace(/-RM$/, '');
}

// ── news24: «N новостей за 24 ч» по тегам-тикерам — кэш 60 с в памяти процесса ──

interface News24Bundle {
  at: number;
  /** ВЕРХНИЙ тикер → число новостей за 24 ч. */
  counts: Map<string, number>;
  /** ВЕРХНИЙ тикер → tag_name (платформенное имя тега для /feed?tag=). */
  tagByTicker: Map<string, string>;
}
let news24Cache: News24Bundle | null = null;
/** Single-flight: при просрочке кэша N параллельных запросов ждут ОДИН прогон SQL. */
let news24Inflight: Promise<News24Bundle> | null = null;
const NEWS24_CACHE_TTL_MS = 60_000;

/**
 * Все теги новостей за 24 ч с количеством (без фильтра symbol — кэш отдаёт
 * любой набор; фронт поллит раз в 60 с, кэш обязателен по ТЗ-284 §4).
 * Фолбэк маппинга «symbol = tag_name»: нет тега → 0 (frontend решает слой).
 */
function loadNews24(): Promise<News24Bundle> {
  const now = Date.now();
  if (news24Cache && now - news24Cache.at < NEWS24_CACHE_TTL_MS) return Promise.resolve(news24Cache);
  if (news24Inflight) return news24Inflight;
  news24Inflight = loadNews24Inner(now).finally(() => {
    news24Inflight = null;
  });
  return news24Inflight;
}

async function loadNews24Inner(now: number): Promise<News24Bundle> {
  const counts = new Map<string, number>();
  const tagByTicker = new Map<string, string>();
  try {
    // Источник маппинга — платформенный: user_defined_tags.enriched_data.ticker.
    // Теги в новостях — имена/синонимы ('газпрнефть'), тикеры лидеров — 'GAZP@MISX'.
    const tickerExpr = USE_SQLITE ? "json_extract(enriched_data, '$.ticker')" : "enriched_data->>'ticker'";
    // TZ-286: скрытые автотеги (_auto.hidden) не дают tag/news24 на карте,
    // но остаются в реестре; подписки и matched_tags не затрагиваются.
    const notHidden = USE_SQLITE
      ? "COALESCE(json_extract(enriched_data, '$._auto.hidden'), 0) = 0"
      : "(enriched_data->'_auto'->>'hidden') IS DISTINCT FROM 'true'";
    const tagRows = await query(
      `SELECT tag_name, ${tickerExpr} AS ticker FROM user_defined_tags WHERE ${tickerExpr} IS NOT NULL AND ${tickerExpr} <> '' AND ${notHidden}`
    );
    const tickerByTag = new Map<string, string>();
    for (const row of tagRows.rows) {
      const ticker = String(row.ticker).toUpperCase();
      tickerByTag.set(String(row.tag_name), ticker);
      tagByTicker.set(ticker, String(row.tag_name));
    }

    const countSql = USE_SQLITE
      ? `SELECT TRIM(j.value) AS tag, COUNT(*) AS cnt
         FROM news, json_each(news.matched_tags) j
         WHERE created_at > datetime('now', '-24 hours') AND TRIM(j.value) <> ''
         GROUP BY TRIM(j.value)`
      : `SELECT tag, COUNT(*) AS cnt
         FROM news, unnest(matched_tags) AS tag
         WHERE created_at > NOW() - INTERVAL '24 hours' AND tag <> ''
         GROUP BY tag`;
    const result = await query(countSql);
    for (const row of result.rows) {
      const ticker = tickerByTag.get(String(row.tag));
      if (!ticker) continue;
      counts.set(ticker, (counts.get(ticker) ?? 0) + Number(row.cnt));
    }
  } catch (err: any) {
    // Деградация: без новостей показываем карту с news24 = 0, не 500.
    console.error('[MarketMap] news24 load failed:', err.message);
  }
  news24Cache = { at: now, counts, tagByTicker };
  return news24Cache;
}

// ── Гейт монстров: фича-флаг l2monsters, единый 403 для анонима и free ──

async function sendGate403(res: Response): Promise<void> {
  const eligible = (await getActivePlans()).filter((p) => p.features?.l2monsters === true);
  const names = eligible.map((p) => p.name).join(', ');
  res.status(403).json({
    error: names
      ? `Монстры стакана доступны на тарифах: ${names}`
      : 'Монстры стакана недоступны на текущих тарифах',
    upgrade_required: true,
    min_plan: eligible[0]?.id ?? null,
    min_price: eligible[0]?.price ?? null,
  });
}

async function requireL2Monsters(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  const userId = req.user?.userId;
  if (!userId) {
    await sendGate403(res);
    return;
  }
  try {
    // is_blocked: auth-middleware НЕ отсекает (проверка ТЗ-284) — дублируем свежо.
    const userRes = await query('SELECT is_blocked FROM users WHERE id = $1', [userId]);
    const blocked = USE_SQLITE ? userRes.rows[0]?.is_blocked === 1 : userRes.rows[0]?.is_blocked === true;
    if (blocked) {
      await sendGate403(res);
      return;
    }
  } catch (err: any) {
    console.error('[MarketMap] is_blocked check failed:', err.message);
    await sendGate403(res);
    return;
  }
  if (await hasFeature(userId, 'l2monsters')) {
    next();
    return;
  }
  await sendGate403(res);
}

// ── Ручки ────────────────────────────────────────────────────────────────────

/** Лидеры дня + наш news24 (прямой маппинг symbol = tag_name). */
router.get('/leaders', optionalAuth, async (_req: AuthRequest, res) => {
  try {
    const data = timeMachineClient.getRows('leaders') as { rows: LeaderRow[]; updated_at: string | null };
    const newsMap = await loadNews24();
    // Маппинг: leaders 'SBER@MISX' → тикер 'SBER' (в верхнем регистре — как в БД тегов).
    const news24Of = (symbol: string): number =>
      newsMap.counts.get(baseTicker(symbol)) ?? 0;
    const tagOf = (symbol: string): string | null =>
      newsMap.tagByTicker.get(baseTicker(symbol)) ?? null;
    const rows = data.rows.map((r) => ({ ...r, ticker: stripMic(r.symbol), news24: news24Of(r.symbol), tag: tagOf(r.symbol) }));
    res.json({ rows, updated_at: data.updated_at });
  } catch (err: any) {
    console.error('[MarketMap] /leaders failed:', err.message);
    res.status(500).json({ error: 'internal error' });
  }
});

/** Объёмные аномалии: три потока + свежий updated_at. Пустые таблицы — ок. */
router.get('/volumes', optionalAuth, (_req: AuthRequest, res) => {
  try {
    const day = timeMachineClient.getRows('volumeDay');
    const hour = timeMachineClient.getRows('volumeHour');
    const m15 = timeMachineClient.getRows('volume15m');
    const updated_at =
      [day.updated_at, hour.updated_at, m15.updated_at].filter(Boolean).sort().pop() ?? null;
    const withTicker = (rows: unknown[]) => (rows as Array<{ symbol: string }>).map((r) => ({ ...r, ticker: stripMic(r.symbol) }));
    res.json({ day: withTicker(day.rows), hour: withTicker(hour.rows), m15: withTicker(m15.rows), updated_at });
  } catch (err: any) {
    console.error('[MarketMap] /volumes failed:', err.message);
    res.status(500).json({ error: 'internal error' });
  }
});

/** Монстры стакана (гейт l2monsters). */
router.get('/monsters', optionalAuth, requireL2Monsters, (_req: AuthRequest, res) => {
  try {
    const data = timeMachineClient.getRows('level2monsters') as { rows: Array<{ symbol: string }>; updated_at: string | null; row_count: number };
    res.json({ ...data, rows: data.rows.map((r) => ({ ...r, ticker: stripMic(r.symbol) })) });
  } catch (err: any) {
    console.error('[MarketMap] /monsters failed:', err.message);
    res.status(500).json({ error: 'internal error' });
  }
});

/**
 * Баланс bid/ask по объёму (гейт l2monsters): сумма size × price отдельно по
 * сторонам (size/price — строки, конверсия с валидацией; невалидные исключены),
 * топ-10 по суммарному объёму.
 */
router.get('/monsters/balance', optionalAuth, requireL2Monsters, (_req: AuthRequest, res) => {
  try {
    const data = timeMachineClient.getRows('level2monsters') as { rows: MonsterRow[]; updated_at: string | null };
    const acc = new Map<string, { bid: number; ask: number }>();
    for (const m of data.rows) {
      const price = Number(m.price);
      const size = Number(m.size ?? '0');
      if (!Number.isFinite(price) || !Number.isFinite(size) || price < 0 || size < 0) continue;
      const entry = acc.get(m.symbol) ?? { bid: 0, ask: 0 };
      entry[m.side] += price * size;
      acc.set(m.symbol, entry);
    }
    const rows = Array.from(acc.entries())
      .map(([symbol, v]) => {
        const total = v.bid + v.ask;
        const bidPct = total > 0 ? Math.round((v.bid / total) * 1000) / 10 : 50;
        return { symbol, bidVol: v.bid, askVol: v.ask, bidPct, askPct: Math.round((100 - bidPct) * 10) / 10 };
      })
      .sort((a, b) => b.bidVol + b.askVol - (a.bidVol + a.askVol))
      .slice(0, 10)
      .map((r) => ({ ...r, ticker: stripMic(r.symbol) }));
    res.json({ rows, updated_at: data.updated_at });
  } catch (err: any) {
    console.error('[MarketMap] /monsters/balance failed:', err.message);
    res.status(500).json({ error: 'internal error' });
  }
});

export default router;
