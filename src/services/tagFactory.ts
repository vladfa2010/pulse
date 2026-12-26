/**
 * =============================================================================
 * TZ-286 — Фабрика тегов: автотеги из аномалий рынка (5 потоков TimeMachine)
 * =============================================================================
 *
 * Страница «Где активность» кликом ведёт в /feed?tag=<имя>; платформенного
 * тега обычно нет → fallback в поисковый q (спека TZ-286 §1). Фабрика закрывает
 * это: скан раз в 10 минут собирает символы из leaders/volumeDay/volumeHour/
 * volume15m/level2monsters и создаёт платформенный тег (владелец — служебный
 * юзер System) без порогов и дневного капа — шторм первого прогона сдерживаем
 * throttle-очередью (TAG_FACTORY_PER_MIN созданий на прогон скана, дефолт 10 —
 * фактически ≤1 тег/мин).
 *
 * Ключевые решения (аудиты v2–v5 спеки):
 * - Дедуп по БАЗЕ тикера: `BABA-RM@MISX` → тег `BABA`, но enriched_data.symbol
 *   хранит полный `BABA-RM@MISX` — график тега (TZ-283 parseTagInstrument)
 *   резолвит инструмент по symbol, котировки торгуются как BABA-RM.
 * - LLM-обогащение — ТОЛЬКО enrichAutoTag со слиянием: backgroundEnrichTag
 *   перезаписывает enriched_data целиком и убил бы symbol/_auto.
 * - Фабричная идентичность (ticker/symbol/mic/companyName) всегда выигрывает у LLM.
 * - Прямой вызов resolveRegistryTag запрещён (он под юзерский флоу с подпиской).
 */

import { query } from '../config/db';
import { scheduleCronOnDispatcher } from './bootSchedule';
import { stripMic } from '../routes/marketMap';
import { resolveTicker } from './market/finamMarketAdapter';
import { timeMachineClient } from './timemachine/client';
import { slugifyTagId } from '../utils/slugifyTag';
import {
  enrichTagViaLLM,
  generateTagKeywords,
  buildEnrichedKeywords,
  heuristicTagType,
  wakeUpNoTagsArticlesCoalesced,
} from './tagManager';
import { invalidateUserTagsCache } from './smartTagMatcher';
// TZ-288: фабрика не запускает пер-теговый ретро-скан — created tagId кладётся
// в pendingBackfill, пакетный проход гоняет startTagFactoryBackfillFlush
// (N тегов = один проход по news, а не N seq scan'ов).
import { backfillTagsBatch, isBackfillBusy } from './tagBackfill';

const USE_SQLITE = process.env.NODE_ENV !== 'production' && !process.env.DATABASE_URL;

export const TAG_FACTORY_PRODUCTS = ['leaders', 'volumeDay', 'volumeHour', 'volume15m', 'level2monsters'] as const;

export function isTagFactoryEnabled(): boolean {
  return (process.env.TAG_FACTORY_ENABLED || 'true').toLowerCase() !== 'false';
}

function perMinLimit(): number {
  const n = parseInt(process.env.TAG_FACTORY_PER_MIN || '10', 10);
  return Number.isFinite(n) && n > 0 ? n : 10;
}

function isEnrichEnabled(): boolean {
  return (process.env.TAG_FACTORY_ENRICH_ENABLED || 'true').toLowerCase() !== 'false';
}

/** TZ-288: интервал дренажа pendingBackfill, мин (дефолт 15). */
function backfillFlushMin(): number {
  const n = parseInt(process.env.TAG_FACTORY_BACKFILL_FLUSH_MIN || '15', 10);
  return Number.isFinite(n) && n > 0 ? n : 15;
}

/** TZ-288: cap тегов за один батч-проход (остаток — следующим прогоном). */
function backfillBatchCap(): number {
  const n = parseInt(process.env.TAG_FACTORY_BACKFILL_BATCH_CAP || '100', 10);
  return Number.isFinite(n) && n > 0 ? n : 100;
}

// ─── Служебный юзер System (Задача 1) ──────────────────────────────────────

const SYSTEM_EMAIL = 'system@pulse.internal';
const SYSTEM_UUID = '00000000-0000-0000-0000-000000000001';
let systemUserIdCache: string | null = null;

/** Резолв id служебного юзера (кэш на процесс). Boot-миграция seed_system_user
 *  в src/index.ts делает то же самое идемпотентно при старте. */
export async function resolveSystemUserId(): Promise<string> {
  if (systemUserIdCache) return systemUserIdCache;
  const found = await query('SELECT id FROM users WHERE email = $1', [SYSTEM_EMAIL]);
  if (found.rows.length > 0) {
    systemUserIdCache = String(found.rows[0].id);
    return systemUserIdCache;
  }
  await query(
    `INSERT INTO users (id, email, username, password_hash, is_verified)
     VALUES ($1, $2, 'System', '!locked-no-login!', TRUE)
     ON CONFLICT (id) DO NOTHING`,
    [SYSTEM_UUID, SYSTEM_EMAIL]
  );
  const again = await query('SELECT id FROM users WHERE email = $1', [SYSTEM_EMAIL]);
  if (again.rows.length === 0) {
    throw new Error('TZ-286: cannot resolve system user (username collision?)');
  }
  systemUserIdCache = String(again.rows[0].id);
  return systemUserIdCache;
}

// ─── Кандидаты ─────────────────────────────────────────────────────────────

export interface FactoryCandidate {
  /** база тикера без @MIC и без -RM (тег и матчинг новостей) */
  base: string;
  /** полный рыночный символ как в потоке (BABA-RM@MISX) — для графика */
  marketSymbol: string;
  /** имя компании из потока или Finam (null → тег-заглушка по base) */
  name: string | null;
  /** поток, где увидели впервые */
  source: string;
}

/** base тикера: срез @MIC и хвоста -RM (регистронезависимо). Зеркалит
 *  baseTicker из marketMap (Задача 4) — единая нормализация фабрики. */
export function factoryBase(symbol: string): string {
  return stripMic(symbol).replace(/-RM$/i, '');
}

/**
 * Сбор кандидатов из 5 потоков TimeMachine. Дедуп по верхнему регистру base:
 * первый поток определяет source/name, повторные появления дополняют sources
 * уже при обработке (runTagFactoryScan).
 */
export async function collectCandidates(): Promise<FactoryCandidate[]> {
  const byBase = new Map<string, FactoryCandidate>();
  for (const product of TAG_FACTORY_PRODUCTS) {
    let rows: unknown[] = [];
    try {
      rows = timeMachineClient.getRows(product).rows;
    } catch (err: any) {
      console.warn(`[TagFactory] stream ${product} unavailable: ${err.message?.slice(0, 80)}`);
      continue;
    }
    for (const raw of rows) {
      const row = raw as { symbol?: unknown; name?: unknown };
      if (!row || typeof row.symbol !== 'string' || !row.symbol.includes('@')) continue;
      const base = factoryBase(row.symbol);
      if (!base) continue;
      const key = base.toUpperCase();
      const existing = byBase.get(key);
      const nameFromRow = typeof row.name === 'string' && row.name.trim() ? row.name.trim() : null;
      if (existing) {
        if (!existing.name && nameFromRow) existing.name = nameFromRow;
        continue;
      }
      byBase.set(key, {
        base,
        marketSymbol: row.symbol,
        name: nameFromRow,
        source: product,
      });
    }
  }
  return [...byBase.values()];
}

// ─── Поиск существующего тега по базе тикера ───────────────────────────────

interface ExistingTag {
  tag_id: string;
  tag_name: string;
  enriched_data: any;
}

async function findExistingByTicker(base: string): Promise<ExistingTag | null> {
  const norm = base.toUpperCase();
  let rows;
  if (USE_SQLITE) {
    // Таблица тегов маленькая — нормализуем в JS (спека, Задача 2)
    const res = await query(
      `SELECT tag_id, tag_name, enriched_data FROM user_defined_tags
       WHERE json_extract(enriched_data, '$.ticker') IS NOT NULL`
    );
    rows = (res.rows || []).filter((r: any) => {
      const t = typeof r.enriched_data === 'string' ? JSON.parse(r.enriched_data || '{}') : r.enriched_data;
      const ticker = (t?.ticker || '').toString();
      return ticker.replace(/-RM$/i, '').toUpperCase() === norm;
    });
  } else {
    const res = await query(
      `SELECT tag_id, tag_name, enriched_data FROM user_defined_tags
       WHERE UPPER(REGEXP_REPLACE(enriched_data->>'ticker', '-RM$', '')) = $1
       LIMIT 1`,
      [norm]
    );
    rows = res.rows || [];
  }
  if (rows.length === 0) return null;
  const r: any = rows[0];
  let enriched = r.enriched_data;
  if (typeof enriched === 'string') {
    try { enriched = JSON.parse(enriched); } catch { enriched = {}; }
  }
  return { tag_id: String(r.tag_id), tag_name: String(r.tag_name), enriched_data: enriched || {} };
}

// ─── Создание ──────────────────────────────────────────────────────────────

async function createAutoTag(candidate: FactoryCandidate, systemUserId: string): Promise<string> {
  const name = candidate.name || candidate.base;
  let tagId = slugifyTagId(name);
  // коллизия PK → суффикс -2, -3, … (кап 50 = VARCHAR(50) колонки)
  for (let i = 2; ; i++) {
    const clash = await query('SELECT 1 FROM user_defined_tags WHERE tag_id = $1', [tagId]);
    if (clash.rows.length === 0) break;
    tagId = `${slugifyTagId(name)}-${i}`.substring(0, 50);
  }

  const keywords = [...new Set([candidate.base.toLowerCase(), name.toLowerCase()])];
  const enrichedData = {
    ticker: candidate.base,
    symbol: candidate.marketSymbol,
    mic: 'MISX',
    companyName: candidate.name,
    _auto: {
      sources: [candidate.source],
      first_symbol: candidate.marketSymbol,
      created_at: new Date().toISOString(),
      hidden: false,
    },
  };

  await query(
    `INSERT INTO user_defined_tags (tag_id, tag_name, tag_type, keywords, enriched_data, created_by)
     VALUES ($1, $2, 'company', $3, $4, $5)`,
    [tagId, name, keywords, JSON.stringify(enrichedData), systemUserId]
  );
  console.log(`[TagFactory] created ${tagId} ("${name}") from ${candidate.source} symbol=${candidate.marketSymbol}`);
  return tagId;
}

/** Дописать новый поток в sources существующего фабричного тега (без дублей). */
async function appendSource(existing: ExistingTag, source: string): Promise<void> {
  const auto = existing.enriched_data?._auto;
  if (!auto || !Array.isArray(auto.sources) || auto.sources.includes(source)) return;
  const sources = [...auto.sources, source];
  if (USE_SQLITE) {
    const merged = { ...existing.enriched_data, _auto: { ...auto, sources } };
    await query(
      `UPDATE user_defined_tags SET enriched_data = $1 WHERE tag_id = $2`,
      [JSON.stringify(merged), existing.tag_id]
    );
  } else {
    await query(
      `UPDATE user_defined_tags
       SET enriched_data = enriched_data || $1::jsonb
       WHERE tag_id = $2`,
      [JSON.stringify({ _auto: { ...auto, sources } }), existing.tag_id]
    );
  }
}

// ─── LLM-обогащение со слиянием (аудит v4) ─────────────────────────────────

/**
 * Обогащение фабричного тега. Прямой backgroundEnrichTag запрещён (полная
 * перезаписью enriched_data убьёт symbol/_auto). Слияние: LLM-поля добавляются,
 * фабричная идентичность (ticker/symbol/mic/companyName) всегда выигрывает,
 * маркер _auto сохраняется. Падение LLM не фатально — тег живёт с Finam-данными.
 */
export async function enrichAutoTag(
  tagId: string,
  tagName: string,
  identity: { base: string; marketSymbol: string; mic: string; companyName: string | null }
): Promise<void> {
  if (!isEnrichEnabled()) return;
  try {
    const enrichment = await enrichTagViaLLM(tagName);
    if (!enrichment) {
      console.log(`[TagFactory] no LLM enrichment for "${tagName}" (${tagId}) — Finam identity only`);
      return;
    }

    const baseKeywords = generateTagKeywords(tagName);
    const enhancedKeywords = buildEnrichedKeywords(tagName, enrichment);
    const allKeywords = [...new Set([...baseKeywords, ...enhancedKeywords, identity.base.toLowerCase()])]
      .filter(k => k.length >= 2 && k.length <= 50);
    const finalType = enrichment.tag_type || heuristicTagType(tagName);

    // merged: LLM-поля + фабричная идентичность поверх; _auto берём из БД (не трогаем)
    const identityPatch = {
      ticker: identity.base,
      symbol: identity.marketSymbol,
      mic: identity.mic,
      companyName: identity.companyName,
    };
    if (USE_SQLITE) {
      const current = await query('SELECT enriched_data FROM user_defined_tags WHERE tag_id = $1', [tagId]);
      let enriched = current.rows[0]?.enriched_data;
      if (typeof enriched === 'string') {
        try { enriched = JSON.parse(enriched); } catch { enriched = {}; }
      }
      const merged = { ...(enriched || {}), ...enrichment, ...identityPatch };
      await query(
        `UPDATE user_defined_tags SET enriched_data = $1, keywords = $2, tag_type = $3 WHERE tag_id = $4`,
        [JSON.stringify(merged), allKeywords, finalType, tagId]
      );
    } else {
      await query(
        `UPDATE user_defined_tags
         SET enriched_data = enriched_data || $1::jsonb,
             keywords = $2,
             tag_type = $3
         WHERE tag_id = $4`,
        [JSON.stringify({ ...enrichment, ...identityPatch }), allKeywords, finalType, tagId]
      );
    }

    // Side effects (invalidate/wakeUp/backfill) — НЕ здесь: безусловно в drainQueue
    // после createAutoTag, иначе при выключенном/упавшем LLM тег остаётся без
    // ретроскана (ревью TZ-286).
    console.log(`[TagFactory] enriched ${tagId}: type=${finalType}, keywords=${allKeywords.length}`);
  } catch (err: any) {
    console.error(`[TagFactory] enrich failed for ${tagId}:`, err.message);
  }
}

// ─── Throttle-очередь ──────────────────────────────────────────────────────

interface QueueItem {
  candidate: FactoryCandidate;
  name: string;
}

const pendingQueue: QueueItem[] = [];
const queuedKeys = new Set<string>();
let draining = false;

/** TZ-288: tagId созданных автотегов, ожидающих пакетный ретро-скан.
 *  State in-memory per-process (как и backfill-очередь, lock не нужен). */
const pendingBackfill = new Set<string>();

async function drainQueue(): Promise<void> {
  if (draining) return;
  draining = true;
  try {
    const budget = perMinLimit();
    const systemUserId = await resolveSystemUserId();
    for (let i = 0; i < budget && pendingQueue.length > 0; i++) {
      const item = pendingQueue.shift();
      if (!item) break;
      queuedKeys.delete(item.candidate.base.toUpperCase());
      try {
        const tagId = await createAutoTag(item.candidate, systemUserId);
        // Ревью TZ-286: side effects — БЕЗУСЛОВНО после создания тега, иначе при
        // выключенном/упавшем LLM (enrichAutoTag ранний выход) ретроскан новостей
        // никогда не запустится и страница тега останется исторически пустой.
        // Порядок: invalidate → wakeUp → enrich (опционален) → pendingBackfill
        // (TZ-288: пакетный ретро-скан по расписанию, маркер _backfill пишется
        // ПОСЛЕ слияния обогащения).
        invalidateUserTagsCache();
        wakeUpNoTagsArticlesCoalesced().catch((err: any) =>
          console.error('[TagFactory] wakeUpNoTagsArticlesCoalesced error:', err.message)
        );
        await enrichAutoTag(tagId, item.name, {
          base: item.candidate.base,
          marketSymbol: item.candidate.marketSymbol,
          mic: 'MISX',
          companyName: item.candidate.name,
        });
        // TZ-288: не backfillTagMatches на каждый тег (N тегов = N полных
        // проходов news), а накопление в pendingBackfill — один пакетный
        // проход по расписанию startTagFactoryBackfillFlush.
        pendingBackfill.add(tagId);
      } catch (err: any) {
        console.error(`[TagFactory] create/enrich failed for ${item.candidate.base}:`, err.message);
      }
    }
  } catch (err: any) {
    console.error('[TagFactory] drainQueue error:', err.message);
  } finally {
    draining = false;
  }
}

export interface TagFactoryScanResult {
  candidates: number;
  newQueued: number;
  existing: number;
}

/**
 * Полный скан: собирает кандидатов, дедупит против словаря тегов, новые —
 * в throttle-очередь, существующие фабричные — дополняет sources. Идемпотентен:
 * пропущенные из-за лимита тикеры подхватятся следующим прогоном.
 * Темп созданий: до TAG_FACTORY_PER_MIN на прогон скана (скан раз в 10 мин) —
 * фактически ≤1 тег/мин, шторм первого прогона размазан по часам.
 */
export async function runTagFactoryScan(): Promise<TagFactoryScanResult> {
  const candidates = await collectCandidates();
  let newQueued = 0;
  let existing = 0;
  for (const candidate of candidates) {
    try {
      const found = await findExistingByTicker(candidate.base);
      if (found) {
        existing++;
        if (found.enriched_data?._auto) {
          await appendSource(found, candidate.source);
        }
        continue;
      }
      const key = candidate.base.toUpperCase();
      if (queuedKeys.has(key)) continue;
      // Имя: поле потока → resolveTicker(base) → resolveTicker(полного -RM) → null
      if (!candidate.name) {
        candidate.name = await resolveCompanyName(candidate.base, candidate.marketSymbol);
      }
      queuedKeys.add(key);
      pendingQueue.push({ candidate, name: candidate.name || candidate.base });
      newQueued++;
    } catch (err: any) {
      console.error(`[TagFactory] lookup failed for ${candidate.base}:`, err.message);
    }
  }
  const result = { candidates: candidates.length, newQueued, existing };
  console.log(`[TagFactory] scan: ${result.candidates} candidates, ${result.newQueued} new, ${result.existing} existing, queue=${pendingQueue.length}`);
  await drainQueue();
  return result;
}

/** Добор имени компании через resolveTicker Finam (24ч-кэш assets — лишней
 *  нагрузки на API нет). Вызывается сканом только для кандидатов без name
 *  в строке потока (leaders/level2monsters его не несут). */
export async function resolveCompanyName(base: string, marketSymbol: string): Promise<string | null> {
  try {
    const hits = await resolveTicker(base.toUpperCase());
    if (hits.length > 0 && hits[0].name) return hits[0].name;
    // вариант с -RM: пробуем полный тикер без среза
    const full = stripMic(marketSymbol);
    if (full && full.toUpperCase() !== base.toUpperCase()) {
      const hits2 = await resolveTicker(full.toUpperCase());
      if (hits2.length > 0 && hits2[0].name) return hits2[0].name;
    }
  } catch (err: any) {
    console.warn(`[TagFactory] resolveTicker(${base}) failed: ${err.message?.slice(0, 80)}`);
  }
  return null;
}

// ─── TZ-288: батч-дренаж ретроскана ────────────────────────────────────────

/**
 * Таймер-дренаж pendingBackfill — по паттерну бизнес-кронов проекта (как
 * startTagFactoryCron в cron.ts, а не «голый» setInterval без wiring):
 * стартует из index.ts, shuttingDown — инъекцией (локальная переменная
 * index.ts; статический импорт index.ts в сервис дал бы цикл). Раз в
 * TAG_FACTORY_BACKFILL_FLUSH_MIN (дефолт 15 мин): если очередь непуста и
 * isBackfillBusy() == false — backfillTagsBatch с текущим содержимым (cap
 * TAG_FACTORY_BACKFILL_BATCH_CAP, дефолт 100; остаток — следующим прогоном).
 * CronLock не нужен — очередь in-memory per-process.
 */
export function startTagFactoryBackfillFlush(opts?: { isShuttingDown?: () => boolean }): (() => void) | undefined {
  if (!isTagFactoryEnabled()) {
    console.log('[Cron] Tag factory disabled (TAG_FACTORY_ENABLED=false) — backfill flush not scheduled');
    return;
  }
  // ТЗ-290.5: был setInterval(15 мин) — первый тик 900 с мёртв от дефекта
  // длинных таймеров окружения (находка ревизии 27.12, флуш молча не работал).
  // → диспетчер: */15 минут. Период env сохранён только для совместимости
  // лога; фактический ритм — cron-выражение (поддержаны 5/10/15/30 мин).
  const flushMin = backfillFlushMin();
  const cronExpr = flushMin <= 5 ? '*/5 * * * *' : flushMin <= 10 ? '*/10 * * * *' : flushMin <= 15 ? '*/15 * * * *' : '*/30 * * * *';
  scheduleCronOnDispatcher(cronExpr, () => {
    if (opts?.isShuttingDown?.()) return;
    if (pendingBackfill.size === 0) return;
    if (isBackfillBusy()) {
      console.log(`[TagFactory] backfill flush deferred: backfill busy (pending=${pendingBackfill.size})`);
      return;
    }
    const tagIds = [...pendingBackfill].slice(0, backfillBatchCap());
    tagIds.forEach(t => pendingBackfill.delete(t));
    const rest = pendingBackfill.size;
    console.log(`[TagFactory] backfill flush: batch tags=${tagIds.length}${rest > 0 ? ` (rest=${rest})` : ''}`);
    backfillTagsBatch(tagIds).catch((err: any) =>
      console.error('[TagFactory] backfillTagsBatch error:', err.message)
    );
  }, { name: 'tag-factory-backfill-flush', isShuttingDown: opts?.isShuttingDown });
  console.log(`[Cron] Tag factory backfill flush scheduled on dispatcher (${cronExpr}, batch cap ${backfillBatchCap()})`);
  return undefined;
}
