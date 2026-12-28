/**
 * =============================================================================
 * ТЗ-294 — Сборщик «Мнения» (брокеры + инфлюенсеры): TG-инжест в отдельную БД
 * pulse_opinions (эпик ТЗ-182, этап 2)
 * =============================================================================
 *
 * Полностью изолированный от новостного контура (tgRssFetcher, ТЗ-184) поток:
 * свои таблицы opinion_channels/opinion_posts в отдельной БД, все запросы —
 * только через oquery (poolOpinions). Запись в news/tg_posts/tg_channels и
 * основной pool через данный модуль ЗАПРЕЩЕНЫ; исключение — инфраструктура
 * общая: cron_locks/cron_log для 'tg_opinion_ingest' идут через основной
 * query (v1.2, правка тимлида).
 *
 * Принципы (наследуют ТЗ-184/ТЗ-182):
 *   - Immutable-архив: `text` — первая полученная версия, никогда не UPDATE.
 *     Правка поста в TG → edited_text + edit_detected_at.
 *   - Двухконтурный дедуп (UNIQUE(channel_id, external_id) +
 *     UNIQUE(channel_id, content_hash)): guid-ветка и hash-ветка, обе
 *     проверяются; совпал external_id, но hash другой → редактура.
 *   - Не изобретать данные: нет t.me-ссылки → permalink NULL, нет guid →
 *     external_id NULL, дедуп только по content_hash.
 *
 * Нагрузочные дополнения v1.2 (agent-24):
 *   - In-process guard: предыдущий syncAllActive ещё работает → тик пропускается
 *     (защита от каскада при протухании CronLock TTL 10 мин на тике >10 мин).
 *   - Circuit breaker: ≥5 подряд ПОЛНЫХ провалов тика → пауза контура 15–30 мин
 *     + системный алерт notifyAdminsSystemAlert; стрик сбрасывается при
 *     успешном тике.
 *   - Экспоненциальный бэкофф на ошибках фида (max 5 мин) поверх error_streak.
 *   - Эксплуатационный порог: ~85 каналов типично / 28 при всех таймаутах.
 *
 * Rate-limit к tgparsere: последовательный обход, пауза 500 мс между фидами.
 * Интерфейс (задел под mtproto, source_type): syncChannel / syncAllActive /
 * healthcheck. Расписание регистрирует startOpinionIngestCron() (index.ts):
 * recur «каждые 5 минут» на диспетчере (ТЗ-290.5), первый тик через
 * afterBootQuiet +14 мин (офсет 14 свободен: заняты 0–7).
 */

import { query, oquery } from '../config/db';
import { runInBg } from '../config/db-pool-context'; // ТЗ-289: фон — в bg-пул
import { isValidFeedXml } from './rssFetcher';
import { getAgentForUrl, stripHtml, normalizePubDate, extractTag } from '../utils/rssParse';
import { afterBootQuiet, scheduleCronOnDispatcher } from './bootSchedule';
import { acquireCronLock, releaseCronLock } from './cron';
import { notifyAdminsSystemAlert } from './adminAlerts';
import crypto from 'crypto';

const USE_SQLITE = process.env.USE_SQLITE === 'true';

const FETCH_TIMEOUT_MS = 10_000;   // таймаут фида 10 с (паттерн ТЗ-184 §5.2.4)
const INTER_FEED_DELAY_MS = 500;   // пауза между фидами (rate-limit к tgparsere)
const ERROR_STREAK_WARN = 3;       // error_streak ≥3 → warning [OpRss] + флаг в админке
const SILENT_AFTER_MS = 24 * 3600 * 1000; // индикатор молчания: нет постов > 24 ч

// ─── v1.2 (agent-24): circuit breaker / backoff ─────────────────────────────
const CIRCUIT_FAIL_STREAK = 5;        // полных провалов тика подряд → пауза
const CIRCUIT_PAUSE_MS = 20 * 60_000; // пауза контура 20 мин (в коридоре 15–30)
const BACKOFF_BASE_MS = 30_000;       // бэкофф фида: 30с → 60с → 120с → … max 5 мин
const BACKOFF_MAX_MS = 5 * 60_000;

// Тестируемые часы: по умолчанию Date.now; тесты подменяют через __setNowForTests
let nowFn: () => number = Date.now;

// ─── Парсинг фида ───────────────────────────────────────────────────────────

export interface OpinionPostItem {
  external_id: string | null;   // message_id из t.me-ссылки или guid фида
  permalink: string | null;     // t.me/<канал>/<id> из фида; иначе NULL (не синтезируем)
  text: string;                 // нормализованный текст поста
  content_hash: string;         // MD5(normalized text)
  posted_at: Date;
}

/** Нормализация текста TG-поста (паттерн ТЗ-184): HTML-теги/entities,
 *  zero-width символы, схлопывание пробелов. */
export function normalizeOpinionText(raw: string): string {
  return stripHtml(raw)
    .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** content_hash: MD5(normalized text), без title — у TG-поста его нет. */
export function hashOpinionText(normalizedText: string): string {
  return crypto.createHash('md5').update(normalizedText).digest('hex');
}

const T_ME_RE = /(?:https?:\/\/)?(?:www\.)?t\.me\/([A-Za-z0-9_]{2,})\/(\d+)/;

/** Извлечь permalink/external_id: t.me/<username>/<message_id> из link/guid,
 *  иначе guid как external_id и permalink = NULL. */
export function resolveExternalId(link: string, guid: string): { external_id: string | null; permalink: string | null } {
  const tme = T_ME_RE.exec(link) || T_ME_RE.exec(guid);
  if (tme) {
    return { external_id: tme[2], permalink: `https://t.me/${tme[1]}/${tme[2]}` };
  }
  return { external_id: guid || null, permalink: null };
}

/** Парсер TG-фида: description (или content:encoded/title) как текст поста.
 *  Логика = parseTgFeedItems (ТЗ-184), текст нормализуем отдельной функцией. */
export function parseOpinionFeedItems(xml: string): OpinionPostItem[] {
  const items: OpinionPostItem[] = [];
  const isAtom = xml.includes('<feed') && xml.includes('<entry');
  const blocks = isAtom
    ? (xml.match(/<entry>[\s\S]*?<\/entry>/g) || [])
    : (xml.match(/<item>[\s\S]*?<\/item>/g) || []);

  for (const item of blocks) {
    let link: string;
    let pubDate: string;
    if (isAtom) {
      link = extractTag(item, 'id');
      if (!link || !link.startsWith('http')) {
        const linkMatch = item.match(/<link[^>]*href="([^"]*)"[^>]*\/?>/i);
        link = linkMatch ? linkMatch[1] : '';
      }
      pubDate = extractTag(item, 'updated') || extractTag(item, 'published');
    } else {
      link = extractTag(item, 'link');
      if (!link || !link.startsWith('http')) {
        const linkMatch = item.match(/<link[^>]*href="([^"]*)"[^>]*\/?>/i);
        link = linkMatch ? linkMatch[1] : '';
      }
      pubDate = extractTag(item, 'pubDate');
    }

    const guid = extractTag(item, 'guid');

    let rawText = extractTag(item, 'description');
    if (!rawText) {
      const ce = item.match(/<content:encoded[^>]*>([\s\S]*?)<\/content:encoded>/i);
      if (ce) {
        rawText = ce[1].replace(/^\s*<!\[CDATA\[/, '').replace(/\]\]>\s*$/, '').trim();
      }
    }
    if (!rawText) rawText = extractTag(item, 'title');

    const text = normalizeOpinionText(rawText);
    if (!text) continue;

    const { external_id, permalink } = resolveExternalId(link, guid);
    items.push({
      external_id,
      permalink,
      text,
      content_hash: hashOpinionText(text),
      posted_at: pubDate ? normalizePubDate(pubDate, 'ru') : new Date(),
    });
  }

  return items;
}

// ─── Fetch ──────────────────────────────────────────────────────────────────

export interface OpinionFeedProbeResult {
  ok: boolean;
  error?: string;
}

async function fetchFeedXml(url: string): Promise<{ ok: boolean; xml?: string; error?: string }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; PULSE OpinionRss Bot/1.0)',
        'Accept': 'application/rss+xml, application/xml, text/xml, */*',
      },
      redirect: 'follow',
      agent: getAgentForUrl(url),
    } as any);
    if (!response.ok) {
      return { ok: false, error: `HTTP ${response.status}` };
    }
    const text = await response.text();
    if (!isValidFeedXml(text)) {
      return { ok: false, error: `Response is not a valid RSS/Atom feed (len=${text.length})` };
    }
    return { ok: true, xml: text };
  } catch (err: any) {
    const code = err.name === 'AbortError' ? `timeout ${FETCH_TIMEOUT_MS / 1000}s` : String(err.code || err.message || err).slice(0, 200);
    return { ok: false, error: code };
  } finally {
    clearTimeout(timeout);
  }
}

/** Разовая проверка фида (admin POST /opinion-channels): fetch + валидация XML. */
export async function probeFeed(url: string): Promise<OpinionFeedProbeResult> {
  const res = await fetchFeedXml(url);
  return res.ok ? { ok: true } : { ok: false, error: res.error };
}

// ─── Error-streak (персистентный, колонка error_streak; warning ≥3) ─────────

const errorStreaks = new Map<string, number>();

export function getErrorStreak(channelId: string): number {
  return errorStreaks.get(channelId) || 0;
}

async function recordChannelError(channelId: string, error: string): Promise<void> {
  const streak = (errorStreaks.get(channelId) || 0) + 1;
  errorStreaks.set(channelId, streak);
  try {
    await oquery(
      `UPDATE opinion_channels SET last_error = $1, error_streak = $2 WHERE id = $3`,
      [error.slice(0, 500), streak, channelId]
    );
  } catch (err: any) {
    console.warn(`[OpRss] failed to write last_error for ${channelId}:`, err.message);
  }
  if (streak >= ERROR_STREAK_WARN) {
    console.warn(`[OpRss] ⚠️ channel ${channelId}: ${streak} consecutive fetch errors — ${error}`);
  }
}

// ─── v1.2: экспоненциальный бэкофф на ошибках фида (max 5 мин) ──────────────

interface FeedBackoffEntry { fails: number; nextAtMs: number }
const feedBackoff = new Map<string, FeedBackoffEntry>();

/** Состояние бэкоффа канала (для админки/тестов). */
export function getFeedBackoff(channelId: string): FeedBackoffEntry | undefined {
  const e = feedBackoff.get(channelId);
  return e ? { ...e } : undefined;
}

function scheduleNextBackoff(channelId: string): void {
  const prev = feedBackoff.get(channelId);
  const fails = (prev?.fails || 0) + 1;
  const delay = Math.min(BACKOFF_BASE_MS * 2 ** (fails - 1), BACKOFF_MAX_MS);
  feedBackoff.set(channelId, { fails, nextAtMs: nowFn() + delay });
}

function clearBackoff(channelId: string): void {
  feedBackoff.delete(channelId);
}

// ─── v1.2: circuit breaker (полные провалы тика) ────────────────────────────

let breakerStreak = 0;
let breakerPausedUntil = 0;

export interface CircuitBreakerState {
  streak: number;        // текущий стрик полных провалов (сбрасывается на успехе)
  pausedUntil: number;   // epoch-мс, до которого контур на паузе (0 = не на паузе)
  paused: boolean;
}

export function getCircuitBreakerState(): CircuitBreakerState {
  return {
    streak: breakerStreak,
    pausedUntil: breakerPausedUntil,
    paused: nowFn() < breakerPausedUntil,
  };
}

// ─── v1.2: in-process guard (предыдущий тик ещё работает → пропуск) ─────────

let tickInProgress = false;

/** Только для тестов: форсировать состояние guard. */
export function __forceGuardForTests(busy: boolean): void {
  tickInProgress = busy;
}

/** Только для тестов: подменить часы (breaker/backoff). null → Date.now. */
export function __setNowForTests(fn: (() => number) | null): void {
  nowFn = fn || Date.now;
}

/** Только для тестов: сброс breaker/backoff/error-streak между сценариями. */
export function __resetBreakerForTests(): void {
  breakerStreak = 0;
  breakerPausedUntil = 0;
  feedBackoff.clear();
  errorStreaks.clear();
}

// ─── Дедуп + сохранение поста ───────────────────────────────────────────────

type SaveOutcome = 'saved' | 'duplicate' | 'edited';

async function savePost(channelId: string, p: OpinionPostItem): Promise<SaveOutcome> {
  // Контур 1: стабильный external_id (guid/message_id)
  if (p.external_id) {
    const ex = await oquery(
      `SELECT id, content_hash FROM opinion_posts WHERE channel_id = $1 AND external_id = $2`,
      [channelId, p.external_id]
    );
    if (ex.rows.length > 0) {
      const row = ex.rows[0];
      if (row.content_hash !== p.content_hash) {
        // Пост отредактирован в TG: UPDATE только edited_text — text immutable
        await oquery(
          `UPDATE opinion_posts SET edited_text = $1, edit_detected_at = ${USE_SQLITE ? "datetime('now')" : 'NOW()'} WHERE id = $2`,
          [p.text, row.id]
        );
        return 'edited';
      }
      return 'duplicate';
    }
  }
  // Контур 2: content_hash (работает всегда; нестабильный guid — правка = дубль,
  // приемлемо для MVP, лучше дубль чем потеря)
  const dup = await oquery(
    `SELECT id FROM opinion_posts WHERE channel_id = $1 AND content_hash = $2`,
    [channelId, p.content_hash]
  );
  if (dup.rows.length > 0) return 'duplicate';

  if (USE_SQLITE) {
    const r = await oquery(
      `INSERT OR IGNORE INTO opinion_posts (id, channel_id, external_id, content_hash, text, posted_at, permalink)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [crypto.randomUUID(), channelId, p.external_id, p.content_hash, p.text, p.posted_at.toISOString(), p.permalink]
    );
    return (r.rowCount ?? 0) > 0 ? 'saved' : 'duplicate';
  }
  const r = await oquery(
    `INSERT INTO opinion_posts (channel_id, external_id, content_hash, text, posted_at, permalink)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
    [channelId, p.external_id, p.content_hash, p.text, p.posted_at.toISOString(), p.permalink]
  );
  return (r.rowCount ?? 0) > 0 ? 'saved' : 'duplicate';
}

// ─── Синхронизация ──────────────────────────────────────────────────────────

/**
 * Синхронизировать один канал мнений: fetch RSS → дедуп → INSERT.
 * Бэкофф: канад на паузе бэкоффа → пропуск без ошибки. Ошибки фида:
 * last_error + error_streak, канал не отключается. Кидает только при
 * отсутствии канала в БД (программная ошибка вызова).
 */
export async function syncChannel(channelId: string): Promise<{ saved: number; fetched: number; edited: number; skipped?: boolean }> {
  const chRes = await oquery(
    `SELECT id, rss_url, is_active FROM opinion_channels WHERE id = $1`,
    [channelId]
  );
  const channel = chRes.rows[0];
  if (!channel) throw new Error(`opinion channel ${channelId} not found`);
  if (channel.is_active === false || channel.is_active === 0) {
    return { saved: 0, fetched: 0, edited: 0 };
  }

  // v1.2: экспоненциальный бэкофф — канал в окне паузы → пропуск тика
  const bo = feedBackoff.get(channelId);
  if (bo && nowFn() < bo.nextAtMs) {
    return { saved: 0, fetched: 0, edited: 0, skipped: true };
  }

  const feed = await fetchFeedXml(channel.rss_url);
  if (!feed.ok || !feed.xml) {
    await recordChannelError(channelId, feed.error || 'fetch failed');
    scheduleNextBackoff(channelId);
    return { saved: 0, fetched: 0, edited: 0 };
  }
  errorStreaks.set(channelId, 0);
  clearBackoff(channelId);

  const items = parseOpinionFeedItems(feed.xml);
  let saved = 0;
  let edited = 0;
  let maxPosted: Date | null = null;
  for (const item of items) {
    const outcome = await savePost(channelId, item);
    if (outcome === 'saved') {
      saved++;
      if (!maxPosted || item.posted_at > maxPosted) maxPosted = item.posted_at;
    } else if (outcome === 'edited') {
      edited++;
    }
  }

  // Успешный тик: last_fetch_at всегда; error_streak сброс; last_post_at — при новых постах
  const nowSql = USE_SQLITE ? "datetime('now')" : 'NOW()';
  if (maxPosted) {
    await oquery(
      `UPDATE opinion_channels SET last_fetch_at = ${nowSql}, last_error = NULL, error_streak = 0, last_post_at = $1 WHERE id = $2`,
      [maxPosted.toISOString(), channelId]
    );
  } else {
    await oquery(
      `UPDATE opinion_channels SET last_fetch_at = ${nowSql}, last_error = NULL, error_streak = 0 WHERE id = $1`,
      [channelId]
    );
  }

  if (saved > 0 || edited > 0) {
    console.log(`[OpRss] channel ${channelId}: +${saved} posts (${items.length} in feed, ${edited} edits)`);
  }
  return { saved, fetched: items.length, edited };
}

// ─── cron_log (через ОСНОВНОЙ пул — инфраструктура общая, v1.2) ─────────────

async function logCronStart(taskName: string): Promise<number> {
  try {
    if (USE_SQLITE) {
      const result = await query(`INSERT INTO cron_log (task_name, status) VALUES (?, 'running') RETURNING id`, [taskName]);
      return result.rows[0]?.id;
    }
    const result = await query(`INSERT INTO cron_log (task_name, status) VALUES ($1, 'running') RETURNING id`, [taskName]);
    return result.rows[0]?.id;
  } catch {
    return 0;
  }
}

async function logCronFinish(logId: number, fetched: number, saved: number, errors: string[]): Promise<void> {
  if (!logId) return;
  try {
    if (USE_SQLITE) {
      await query(
        `UPDATE cron_log SET finished_at = datetime('now'), articles_fetched = ?, articles_saved = ?, errors = ?, status = ? WHERE id = ?`,
        [fetched, saved, errors.join('; ') || null, errors.length > 0 ? 'warning' : 'success', logId]
      );
    } else {
      await query(
        `UPDATE cron_log SET finished_at = NOW(), articles_fetched = $1, articles_saved = $2, errors = $3, status = $4 WHERE id = $5`,
        [fetched, saved, errors.join('; ') || null, errors.length > 0 ? 'warning' : 'success', logId]
      );
    }
  } catch {
    // Silent fail — мониторинг не должен ломать инжест
  }
}

/**
 * Синхронизировать все активные каналы мнений последовательно.
 * v1.2: in-process guard (перекрытие тиков → пропуск) и circuit breaker
 * (≥5 полных провалов → пауза 20 мин + алерт). CronLock 'tg_opinion_ingest'
 * через основной пул (TTL 10 мин) — идемпотентно для мультиистанса; тики в
 * cron_log. Ошибка канала не отменяет остальные.
 */
export async function syncAllActive(): Promise<{ channels: number; fetched: number; saved: number }> {
  // In-process guard: предыдущий тик ещё работает → пропуск (не считается провалом)
  if (tickInProgress) {
    console.log('[OpRss] ⏳ previous tick still running. Skipping (in-process guard).');
    return { channels: 0, fetched: 0, saved: 0 };
  }
  // Circuit breaker: контур на паузе после серии полных провалов
  if (nowFn() < breakerPausedUntil) {
    console.log(`[OpRss] ⏸ circuit breaker active until ${new Date(breakerPausedUntil).toISOString()}. Skipping.`);
    return { channels: 0, fetched: 0, saved: 0 };
  }

  const acquired = await acquireCronLock('tg_opinion_ingest');
  if (!acquired) {
    console.log('[OpRss] ⏳ another instance is already running. Skipping.');
    return { channels: 0, fetched: 0, saved: 0 };
  }

  tickInProgress = true;
  const logId = await logCronStart('tg_opinion_ingest');
  const errors: string[] = [];
  let channels = 0;
  let fetched = 0;
  let saved = 0;
  try {
    // $1 вместо литерала TRUE: кросс-диалектно (SQLite flattenит boolean → 1)
    const res = await oquery(
      `SELECT id FROM opinion_channels WHERE is_active = $1 ORDER BY created_at ASC`,
      [true]
    );
    const ids: string[] = res.rows.map((r: any) => String(r.id));
    for (let i = 0; i < ids.length; i++) {
      try {
        const r = await syncChannel(ids[i]);
        channels++;
        fetched += r.fetched;
        saved += r.saved;
      } catch (err: any) {
        console.error(`[OpRss] channel ${ids[i]} sync failed:`, err.message);
        errors.push(`${ids[i]}: ${String(err.message || err).slice(0, 120)}`);
      }
      if (i + 1 < ids.length) {
        await new Promise((r) => setTimeout(r, INTER_FEED_DELAY_MS));
      }
    }
    console.log(`[OpRss] syncAllActive: ${channels} channels, ${fetched} fetched, ${saved} saved, ${errors.length} errors`);

    // Circuit breaker: ПОЛНЫЙ провал = были каналы, но ни одного фетча/сейва.
    // Частичный провал (живые каналы среди мёртвых) не копит стрик.
    if (channels > 0 && fetched === 0 && saved === 0) {
      breakerStreak++;
      if (breakerStreak >= CIRCUIT_FAIL_STREAK) {
        breakerPausedUntil = nowFn() + CIRCUIT_PAUSE_MS;
        const msg = `Контур «Мнения» (tg_opinion_ingest): ${CIRCUIT_FAIL_STREAK} полных провалов тика подряд — пауза ${CIRCUIT_PAUSE_MS / 60000} мин до ${new Date(breakerPausedUntil).toISOString()}`;
        console.error(`[OpRss] 🚨 ${msg}`);
        notifyAdminsSystemAlert(msg).catch(() => {});
        breakerStreak = 0; // после паузы считаем заново
      } else {
        console.warn(`[OpRss] full tick failure #${breakerStreak}/${CIRCUIT_FAIL_STREAK}`);
      }
    } else {
      breakerStreak = 0; // успешный (или частичный) тик сбрасывает стрик
    }
  } finally {
    tickInProgress = false;
    await logCronFinish(logId, fetched, saved, errors);
    await releaseCronLock('tg_opinion_ingest');
  }
  return { channels, fetched, saved };
}

// ─── Healthcheck (задел под mtproto) ────────────────────────────────────────

export interface OpinionChannelHealth {
  id: string;
  title: string;
  is_active: boolean;
  last_fetch_at: string | null;
  last_post_at: string | null;
  last_error: string | null;
  error_streak: number;
  silent: boolean; // нет постов > 24 ч (индикатор молчания)
}

function toMs(value: any): number | null {
  if (!value) return null;
  const t = new Date(value).getTime();
  return Number.isFinite(t) ? t : null;
}

export async function healthcheck(): Promise<{ ok: boolean; channels: OpinionChannelHealth[] }> {
  const res = await oquery(
    `SELECT id, title, is_active, last_fetch_at, last_post_at, last_error, error_streak FROM opinion_channels ORDER BY created_at ASC`
  );
  const now = Date.now();
  const channels: OpinionChannelHealth[] = res.rows.map((r: any) => {
    const lastPostMs = toMs(r.last_post_at);
    return {
      id: String(r.id),
      title: r.title,
      is_active: USE_SQLITE ? r.is_active === 1 : r.is_active === true,
      last_fetch_at: r.last_fetch_at ? new Date(r.last_fetch_at).toISOString() : null,
      last_post_at: r.last_post_at ? new Date(r.last_post_at).toISOString() : null,
      last_error: r.last_error || null,
      error_streak: Number(r.error_streak) || getErrorStreak(String(r.id)),
      silent: lastPostMs !== null && now - lastPostMs > SILENT_AFTER_MS,
    };
  });
  return { ok: true, channels };
}

// ─── Регистрация в диспетчере кронов (ТЗ-290.5; node-cron запрещён) ─────────

/**
 * ТЗ-294 Задача 4: recur-запись «каждые 5 минут» → syncAllActive(), имя
 * 'tg_opinion_ingest'; первый тик через afterBootQuiet +14 мин (офсет 14
 * свободен: заняты 0–7). Внешний try/catch в fn (v1.2) — rejected Promise
 * не должен стать unhandled. Задача работает в bg-контексте по умолчанию
 * (ТЗ-289) — обёрток runInBg не нужно. 39 существующих расписаний не трогаем.
 *
 * Фаза тиков '1-59/5' (major-1 архитектора): новостной tg_ingest тикает
 * в :00/:05 (шаг 5 минут от нуля часа), контур мнений сдвинут на +1 минуту
 * — :01/:06. Контуры не наступают друг другу на пиковой нагрузке tgparsere
 * и не складывают паузы в один момент времени.
 */
export function startOpinionIngestCron(opts?: { isShuttingDown?: () => boolean }): void {
  afterBootQuiet('tg_opinion_ingest', () => {
    scheduleCronOnDispatcher('1-59/5 * * * *', () => {
      try {
        syncAllActive().catch((err: any) => {
          console.error('[OpRss] syncAllActive failed:', err?.message);
        });
      } catch (err: any) {
        console.error('[OpRss] syncAllActive threw synchronously:', err?.message);
      }
    }, { name: 'tg_opinion_ingest', isShuttingDown: opts?.isShuttingDown });
  }, 14, opts?.isShuttingDown);
  console.log('[Cron] Opinion ingest scheduled every 5 minutes (phase +1min vs news, first run after quiet window +14min)');
}

/** Fire-and-forget первого синка из admin POST (ТЗ-289: bg-пул, не web). */
export function syncChannelInBg(channelId: string): void {
  void runInBg(() => syncChannel(channelId)).catch((err: any) => {
    console.error(`[OpRss] initial sync of ${channelId} failed:`, err?.message);
  });
}
