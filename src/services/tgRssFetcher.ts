/**
 * =============================================================================
 * ТЗ-184 — Инжест TG-каналов через RSS (tgparsere) + immutable-архив
 * (эпик ТЗ-182, этап 1)
 * =============================================================================
 *
 * Параллельный новостному поток (fetch ≠ process, эталон — Layer 0
 * rssFetcher.ts): только сбор и архив. Запись в `news` и вызовы
 * newsProcessor/saveArticles ЗАПРЕЩЕНЫ (потоки не смешиваются).
 *
 * Принципы:
 *   - Immutable-архив (ТЗ-182 §4.7): `text` — первая полученная версия,
 *     никогда не UPDATE. Правка поста в TG → edited_text + edit_detected_at.
 *   - Двухконтурный дедуп (UNIQUE(channel_id, external_id) +
 *     UNIQUE(channel_id, content_hash)): guid-ветка и hash-ветка, обе
 *     проверяются; совпал external_id, но hash другой → редактура.
 *   - Не изобретать данные: нет t.me-ссылки → permalink NULL (не синтезируем),
 *     нет guid → external_id NULL, дедуп только по content_hash.
 *
 * Rate-limit к tgparsere (наш же сервис): последовательный обход каналов,
 * пауза 500 мс между фидами. Ошибка одного канала не роняет остальные:
 * last_error + персистентный error_streak (колонка tg_channels, бэкпорт
 * ТЗ-294 v1.2 вместо in-memory Map: переживает рестарт и виден админке
 * сразу из БД), 3 подряд → warning [TgRss] + флаг в админке.
 * In-process guard (бэкпорт ТЗ-294 v1.2): предыдущий syncAllActive ещё
 * работает → тик пропускается (защита от каскада при протухании CronLock
 * TTL 10 мин на тике >10 мин).
 *
 * Интерфейс (задел под mtproto, source_type): syncChannel / syncAllActive /
 * healthcheck. Расписание регистрирует startTgIngestCron() (index.ts):
 * recur «каждые 5 минут» на диспетчере (ТЗ-290.5, node-cron удалён),
 * первый тик через afterBootQuiet +7 мин.
 */

import { query } from '../config/db';
import { runInBg } from '../config/db-pool-context'; // ТЗ-289: фон — в bg-пул
import { isValidFeedXml } from './rssFetcher';
import { getAgentForUrl, stripHtml, normalizePubDate, extractTag } from '../utils/rssParse';
import { afterBootQuiet, scheduleCronOnDispatcher } from './bootSchedule';
import { acquireCronLock, releaseCronLock } from './cron';
import crypto from 'crypto';

const USE_SQLITE = process.env.USE_SQLITE === 'true';

const FETCH_TIMEOUT_MS = 10_000;   // ТЗ-184 §5.2.4: таймаут фида 10 с
const INTER_FEED_DELAY_MS = 500;   // ТЗ-184 §5.2.7: пауза между фидами (rate-limit к tgparsere)
const ERROR_STREAK_WARN = 3;       // ТЗ-184 §5.2.4: 3 подряд ошибки → warning + флаг в админке
const SILENT_AFTER_MS = 24 * 3600 * 1000; // индикатор молчания: нет постов > 24 ч

// ─── Парсинг фида ───────────────────────────────────────────────────────────

export interface TgPostItem {
  external_id: string | null;   // message_id из t.me-ссылки или guid фида
  permalink: string | null;     // t.me/<канал>/<id> из фида; иначе NULL (не синтезируем)
  text: string;                 // нормализованный текст поста
  content_hash: string;         // MD5(normalized text)
  posted_at: Date;
}

/** Нормализация текста TG-поста: HTML-теги/entities (stripHtml из rssParse),
 *  zero-width символы, схлопывание пробелов. */
export function normalizeTgText(raw: string): string {
  return stripHtml(raw)
    .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** content_hash по образцу rssFetcher.ts:364, но без title — у TG-поста его нет. */
export function hashTgText(normalizedText: string): string {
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
 *  Отличается от parseRSS новостного флоу: у TG-поста нет заголовка, зато
 *  нужны guid и сырой текст для hash-дедупа. */
export function parseTgFeedItems(xml: string): TgPostItem[] {
  const items: TgPostItem[] = [];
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

    // Текст поста: description → content:encoded → title (порядок приоритета
    // типовых TG-RSS-бриджей). CDATA content:encoded обрабатываем вручную —
    // extractTag матчит его только для plain-тегов.
    let rawText = extractTag(item, 'description');
    if (!rawText) {
      const ce = item.match(/<content:encoded[^>]*>([\s\S]*?)<\/content:encoded>/i);
      if (ce) {
        rawText = ce[1].replace(/^\s*<!\[CDATA\[/, '').replace(/\]\]>\s*$/, '').trim();
      }
    }
    if (!rawText) rawText = extractTag(item, 'title');

    const text = normalizeTgText(rawText);
    if (!text) continue;

    const { external_id, permalink } = resolveExternalId(link, guid);
    items.push({
      external_id,
      permalink,
      text,
      content_hash: hashTgText(text),
      posted_at: pubDate ? normalizePubDate(pubDate, 'ru') : new Date(),
    });
  }

  // Предохранитель объёма тика: в один тик обрабатываем не более 100 постов
  // фида (аналогичный предохранитель есть у news-контура — новостной parseRSS
  // режет фид сверху). Без лимита «жирный» фид tgparsere растянул бы тик
  // контура за окно CronLock TTL и сдвинул бы паузы rate-limit.
  return items.slice(0, 100);
}

// ─── Fetch ──────────────────────────────────────────────────────────────────

export interface TgFeedProbeResult {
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
        'User-Agent': 'Mozilla/5.0 (compatible; PULSE TgRss Bot/1.0)',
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

/** Разовая проверка фида (admin POST /tg-channels): fetch + валидация XML. */
export async function probeFeed(url: string): Promise<TgFeedProbeResult> {
  const res = await fetchFeedXml(url);
  return res.ok ? { ok: true } : { ok: false, error: res.error };
}

// ─── Error-streak (персистентный: колонка tg_channels.error_streak) ─────────
// Бэкпорт ТЗ-294 v1.2 в ТЗ-184: вместо in-memory Map стрик хранится в БД —
// переживает рестарт, читается админ-роутом и healthcheck прямо из колонки.
// Warning при streak ≥ ERROR_STREAK_WARN.

async function recordChannelError(channelId: string, error: string): Promise<void> {
  try {
    await query(
      `UPDATE tg_channels SET last_error = $1, error_streak = error_streak + 1 WHERE id = $2`,
      [error.slice(0, 500), channelId]
    );
    const r = await query(`SELECT error_streak FROM tg_channels WHERE id = $1`, [channelId]);
    const streak = Number(r.rows[0]?.error_streak) || 0;
    if (streak >= ERROR_STREAK_WARN) {
      console.warn(`[TgRss] ⚠️ channel ${channelId}: ${streak} consecutive fetch errors — ${error}`);
    }
  } catch (err: any) {
    console.warn(`[TgRss] failed to write last_error for ${channelId}:`, err.message);
  }
}

// ─── Дедуп + сохранение поста ───────────────────────────────────────────────

type SaveOutcome = 'saved' | 'duplicate' | 'edited';

async function savePost(channelId: string, p: TgPostItem): Promise<SaveOutcome> {
  // Контур 1: стабильный external_id (guid/message_id)
  if (p.external_id) {
    const ex = await query(
      `SELECT id, content_hash FROM tg_posts WHERE channel_id = $1 AND external_id = $2`,
      [channelId, p.external_id]
    );
    if (ex.rows.length > 0) {
      const row = ex.rows[0];
      if (row.content_hash !== p.content_hash) {
        // Пост отредактирован в TG: UPDATE только edited_text — text immutable
        await query(
          `UPDATE tg_posts SET edited_text = $1, edit_detected_at = ${USE_SQLITE ? "datetime('now')" : 'NOW()'} WHERE id = $2`,
          [p.text, row.id]
        );
        return 'edited';
      }
      return 'duplicate';
    }
  }
  // Контур 2: content_hash (работает всегда; ветка нестабильного guid —
  // правка поста = новый hash = дубль, приемлемо для MVP, лучше дубль чем потеря)
  const dup = await query(
    `SELECT id FROM tg_posts WHERE channel_id = $1 AND content_hash = $2`,
    [channelId, p.content_hash]
  );
  if (dup.rows.length > 0) return 'duplicate';

  if (USE_SQLITE) {
    const r = await query(
      `INSERT OR IGNORE INTO tg_posts (id, channel_id, external_id, content_hash, text, posted_at, permalink)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [crypto.randomUUID(), channelId, p.external_id, p.content_hash, p.text, p.posted_at.toISOString(), p.permalink]
    );
    return (r.rowCount ?? 0) > 0 ? 'saved' : 'duplicate';
  }
  const r = await query(
    `INSERT INTO tg_posts (channel_id, external_id, content_hash, text, posted_at, permalink)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
    [channelId, p.external_id, p.content_hash, p.text, p.posted_at.toISOString(), p.permalink]
  );
  return (r.rowCount ?? 0) > 0 ? 'saved' : 'duplicate';
}

// ─── Синхронизация ──────────────────────────────────────────────────────────

/**
 * Синхронизировать один канал: fetch RSS → дедуп → INSERT.
 * Ошибки фида: last_error + streak, канал не отключается. Кидает только при
 * отсутствии канала в БД (программная ошибка вызова).
 */
export async function syncChannel(channelId: string): Promise<{ saved: number; fetched: number; edited: number }> {
  const chRes = await query(
    `SELECT id, rss_url, is_active FROM tg_channels WHERE id = $1`,
    [channelId]
  );
  const channel = chRes.rows[0];
  if (!channel) throw new Error(`tg channel ${channelId} not found`);
  if (channel.is_active === false || channel.is_active === 0) {
    return { saved: 0, fetched: 0, edited: 0 };
  }

  const feed = await fetchFeedXml(channel.rss_url);
  if (!feed.ok || !feed.xml) {
    await recordChannelError(channelId, feed.error || 'fetch failed');
    return { saved: 0, fetched: 0, edited: 0 };
  }

  const items = parseTgFeedItems(feed.xml);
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

  // Успешный тик: last_fetch_at всегда; стрик ошибок сбрасывается в 0;
  // last_post_at — при новых постах
  const nowSql = USE_SQLITE ? "datetime('now')" : 'NOW()';
  if (maxPosted) {
    await query(
      `UPDATE tg_channels SET last_fetch_at = ${nowSql}, last_error = NULL, error_streak = 0, last_post_at = $1 WHERE id = $2`,
      [maxPosted.toISOString(), channelId]
    );
  } else {
    await query(
      `UPDATE tg_channels SET last_fetch_at = ${nowSql}, last_error = NULL, error_streak = 0 WHERE id = $1`,
      [channelId]
    );
  }

  if (saved > 0 || edited > 0) {
    console.log(`[TgRss] channel ${channelId}: +${saved} posts (${items.length} in feed, ${edited} edits)`);
  }
  return { saved, fetched: items.length, edited };
}

// ─── In-process guard (бэкпорт ТЗ-294 v1.2) ─────────────────────────────────

let tickInProgress = false;

/** Только для тестов: форсировать состояние guard. */
export function __forceGuardForTests(busy: boolean): void {
  tickInProgress = busy;
}

// ─── cron_log (локальные копии паттерна cron.ts — хелперы там приватные) ────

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
 * Синхронизировать все активные каналы последовательно (rate-limit к
 * tgparsere: пауза 500 мс между фидами). Под cron-локом 'tg_ingest'
 * (TTL 10 мин, cron.ts) — идемпотентно для мультиистанса; тики в cron_log.
 * Ошибка канала не отменяет остальные (§5.2.4).
 * In-process guard (бэкпорт ТЗ-294 v1.2): предыдущий тик ещё работает →
 * пропуск — иначе при тике >TTL лока CronLock протухает и второй тик
 * дублирует обход, каскадно нагружая tgparsere.
 */
export async function syncAllActive(): Promise<{ channels: number; fetched: number; saved: number }> {
  if (tickInProgress) {
    console.log('[TgRss] ⏳ previous tick still running. Skipping (in-process guard).');
    return { channels: 0, fetched: 0, saved: 0 };
  }
  const acquired = await acquireCronLock('tg_ingest');
  if (!acquired) {
    console.log('[TgRss] ⏳ another instance is already running. Skipping.');
    return { channels: 0, fetched: 0, saved: 0 };
  }

  tickInProgress = true;
  const logId = await logCronStart('tg_ingest');
  const errors: string[] = [];
  let channels = 0;
  let fetched = 0;
  let saved = 0;
  try {
    // $1 вместо литерала TRUE: кросс-диалектно (SQLite flattenит boolean → 1)
    const res = await query(
      `SELECT id FROM tg_channels WHERE is_active = $1 ORDER BY created_at ASC`,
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
        console.error(`[TgRss] channel ${ids[i]} sync failed:`, err.message);
        errors.push(`${ids[i]}: ${String(err.message || err).slice(0, 120)}`);
      }
      if (i + 1 < ids.length) {
        await new Promise((r) => setTimeout(r, INTER_FEED_DELAY_MS));
      }
    }
    console.log(`[TgRss] syncAllActive: ${channels} channels, ${fetched} fetched, ${saved} saved, ${errors.length} errors`);
  } finally {
    tickInProgress = false;
    await logCronFinish(logId, fetched, saved, errors);
    await releaseCronLock('tg_ingest');
  }
  return { channels, fetched, saved };
}

// ─── Healthcheck (задел под mtproto) ────────────────────────────────────────

export interface TgChannelHealth {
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

export async function healthcheck(): Promise<{ ok: boolean; channels: TgChannelHealth[] }> {
  const res = await query(
    `SELECT id, title, is_active, last_fetch_at, last_post_at, last_error, error_streak FROM tg_channels ORDER BY created_at ASC`
  );
  const now = Date.now();
  const channels: TgChannelHealth[] = res.rows.map((r: any) => {
    const lastPostMs = toMs(r.last_post_at);
    return {
      id: String(r.id),
      title: r.title,
      is_active: USE_SQLITE ? r.is_active === 1 : r.is_active === true,
      last_fetch_at: r.last_fetch_at ? new Date(r.last_fetch_at).toISOString() : null,
      last_post_at: r.last_post_at ? new Date(r.last_post_at).toISOString() : null,
      last_error: r.last_error || null,
      error_streak: Number(r.error_streak) || 0,
      silent: lastPostMs !== null && now - lastPostMs > SILENT_AFTER_MS,
    };
  });
  return { ok: true, channels };
}

// ─── Регистрация в диспетчере кронов (ТЗ-290.5; node-cron запрещён) ─────────

/**
 * ТЗ-184 Задача 4: recur-запись «каждые 5 минут» → syncAllActive(), имя
 * 'tg_ingest'; первый тик через afterBootQuiet +7 мин (заняты офсеты 0–6).
 * Задача диспетчера работает в bg-контексте по умолчанию (ТЗ-289) — обёрток
 * runInBg не нужно. 38 существующих расписаний не трогаем.
 */
export function startTgIngestCron(opts?: { isShuttingDown?: () => boolean }): void {
  afterBootQuiet('tg_ingest', () => {
    scheduleCronOnDispatcher('*/5 * * * *', () => {
      syncAllActive().catch((err: any) => {
        console.error('[TgRss] syncAllActive failed:', err?.message);
      });
    }, { name: 'tg_ingest', isShuttingDown: opts?.isShuttingDown });
  }, 7, opts?.isShuttingDown);
  console.log('[Cron] TG ingest scheduled every 5 minutes (first run after quiet window +7min)');
}

/** Fire-and-forget первого синка из admin POST (ТЗ-289: bg-пул, не web). */
export function syncChannelInBg(channelId: string): void {
  void runInBg(() => syncChannel(channelId)).catch((err: any) => {
    console.error(`[TgRss] initial sync of ${channelId} failed:`, err?.message);
  });
}
