/**
 * =============================================================================
 * ТЗ-188 (ФИНАЛ) — Саммари дня «что в фокусе» для ленты экспертов (хаб)
 * (эпик ТЗ-182, этап 3)
 * =============================================================================
 *
 * Ежедневный LLM-саммари поверх классифицированных постов контура «Мнения»
 * (opinion_post_analysis, ТЗ-185→«Мнения»): о чём говорят эксперты, в каком
 * ключе, какие прогнозы звучат.
 *
 * Принципы (сохранены из v1–v4 ТЗ-188):
 *   - Не изобретать данные: forecasts_mentioned — качественный список из
 *     текста постов; каждый элемент обязан ссылаться на реальный пост —
 *     сервер маппит post_id → permalink из opinion_posts; не смэппилось
 *     (невалидный id / permalink NULL) — элемент отбраковывается (quote-
 *     проверка по духу ТЗ-186).
 *   - Правовая рамка (ТЗ-182 §8): в payload — только выжимки и permalink'ы;
 *     полного текста постов нет.
 *   - Изоляция: новостной пайплайн/tgRssFetcher не трогаем; чтение
 *     opinion_* — через oquery (pulse_opinions), запись hub_daily_summary —
 *     через query (основная БД, summary — клиентский артефакт хаба).
 *   - Типы постов дня: forecast, opinion, review, trade + idea (тип появился
 *     после написания ТЗ; инвестидеи — ядро саммари, включаем — отклонение
 *     зафиксировано в отчёте). news/noise исключены.
 *   - > 100 постов — последние 100 по posted_at; счётчик обрезки в payload.
 *   - Один LLM-вызов на день; конвенции проекта через chat() (llm/client):
 *     KIMI_MODEL || 'kimi-k2.6', temperature 0.6, thinking disabled,
 *     response_format json_object.
 *   - Upsert по date: повторный тик/пересборка перезаписывают (поздние посты
 *     дня попадают).
 *   - День — Europe/Moscow (крон 21:00 МСК): границы окна считаем в JS от
 *     UTC (+03:00), диалектонезависимо.
 *
 * Стоимость (арифметика ТЗ): 1 вызов/день × ~100 постов × ~300 токенов ≈
 * 30К входных токенов/день. Не оптимизировать преждевременно.
 */

import { query, oquery } from '../config/db';
import {
  VERIFIER_MODEL_TEMPERATURE,
  VERIFIER_TIMEOUT_MS,
} from '../config/clustering';
import { chat } from './llm/client';
import { listAdapters } from './llm/registry';
import { scheduleCronOnDispatcher } from './bootSchedule';
import { acquireCronLock, releaseCronLock } from './cron';

const USE_SQLITE = process.env.USE_SQLITE === 'true';
const KIMI_MODEL = process.env.KIMI_MODEL || 'kimi-k2.6';

/** Лимит постов в один LLM-вызов (ТЗ-188 v3: столбца views нет — последние 100). */
const MAX_POSTS_PER_SUMMARY = 100;
/** Лимит текста одного поста в промпте (защита токен-бюджета). */
const MAX_POST_TEXT_CHARS = 1200;

export const SUMMARY_POST_TYPES = ['forecast', 'opinion', 'review', 'trade', 'idea'] as const;

// ─── Типы payload (структура зафиксирована ТЗ-188) ───────────────────────────

export interface SummaryTopic {
  name: string;
  posts: number;
  sentiment: 'positive' | 'negative' | 'neutral';
}

export interface SummaryPayload {
  topics: SummaryTopic[];
  sentiment_split: { positive: number; neutral: number; negative: number };
  focus_today: string;
  forecasts_mentioned: {
    asset: string;
    summary: string;
    channel: string;
    permalink: string;
  }[];
  truncated_count: number;
}

export interface DailySummaryRow {
  date: string;
  payload: SummaryPayload;
  posts_count: number;
  model: string;
  created_at: string;
}

interface DayPost {
  id: string;
  text: string;
  post_type: string;
  sentiment: string;
  posted_at: string;
  permalink: string | null;
  channel_title: string;
  channel_username: string | null;
}

// ─── Промпт (зафиксирован рядом с вызовом, паттерн clusterVerifierPrompt) ───

export const DAILY_SUMMARY_PROMPT = `Ты — редактор дайджеста Telegram-каналов брокеров и экспертов об инвестициях (русский + смешанный EN-RU, перевод не нужен). Собери саммари дня «что в фокусе» по списку постов за день.

Посты дня (отсортированы от новых к старым):
{{POSTS}}

Ответь строго JSON (один объект, без пояснений вне JSON):
{
  "topics": [{"name": "короткое название темы", "posts": <число постов по теме>, "sentiment": "positive|neutral|negative"}],
  "sentiment_split": {"positive": <доля 0..1>, "neutral": <доля 0..1>, "negative": <доля 0..1>},
  "focus_today": "2-3 предложения: что главное обсуждают эксперты сегодня",
  "forecasts_mentioned": [{"asset": "SBER или «Сбер»", "summary": "суть прогноза одной строкой", "post_id": "<id поста из входа>"}]
}

Правила:
- topics: 4-8 главных тем дня, таксономию не задавай; sentiment темы — по тону постов о ней.
- sentiment_split: доли по ВСЕМ постам входа (сумма ~1.0, каждая 0..1).
- forecasts_mentioned: ТОЛЬКО проверяемые прогнозы/позиции с активом (цели по цене, ожидания по ставке/секторам); 0-8 штук; post_id — ровно id из входного списка (после «[id:»), без выдуманных id; если прогноза нет — пустой массив.
- Запрещено добавлять события, которых нет во входных постах.`;

// ─── Границы дня Europe/Moscow (диалектонезависимо, в JS) ───────────────────

/** YYYY-MM-DD (UTC) → [startIso, endIso) дня Europe/Moscow (+03:00, без DST). */
export function mskDayBounds(date: string): [string, string] {
  const start = new Date(`${date}T00:00:00+03:00`);
  const end = new Date(start.getTime() + 24 * 3600 * 1000);
  return [start.toISOString(), end.toISOString()];
}

/** Сегодня по Europe/Moscow как YYYY-MM-DD (паттерн calendar.ts getMskDateString). */
export function mskToday(): string {
  return new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10);
}

// ─── Сбор постов дня (oquery — контур «Мнения») ─────────────────────────────

async function loadDayPosts(date: string): Promise<{ posts: DayPost[]; total: number }> {
  const [startIso, endIso] = mskDayBounds(date);
  const typesList = SUMMARY_POST_TYPES.map((t) => `'${t}'`).join(',');

  const totalRes = await oquery(
    `SELECT COUNT(*) AS n
     FROM opinion_posts p
     JOIN opinion_post_analysis a ON a.post_id = p.id
     WHERE a.post_type IN (${typesList}) AND a.llm_error IS NULL
       AND p.posted_at >= $1 AND p.posted_at < $2`,
    [startIso, endIso],
  );
  const total = Number(totalRes.rows[0]?.n) || 0;
  if (total === 0) return { posts: [], total: 0 };

  const res = await oquery(
    `SELECT p.id, ${USE_SQLITE ? 'SUBSTR(p.text, 1, ' + MAX_POST_TEXT_CHARS + ')' : `LEFT(p.text, ${MAX_POST_TEXT_CHARS})`} AS text,
            a.post_type, a.sentiment, p.posted_at, p.permalink,
            c.title AS channel_title, c.username AS channel_username
     FROM opinion_posts p
     JOIN opinion_post_analysis a ON a.post_id = p.id
     JOIN opinion_channels c ON c.id = p.channel_id
     WHERE a.post_type IN (${typesList}) AND a.llm_error IS NULL
       AND p.posted_at >= $1 AND p.posted_at < $2
     ORDER BY p.posted_at DESC, p.id DESC
     LIMIT ${MAX_POSTS_PER_SUMMARY}`,
    [startIso, endIso],
  );
  const posts: DayPost[] = res.rows.map((r: any) => ({
    id: String(r.id),
    text: String(r.text || ''),
    post_type: String(r.post_type),
    sentiment: String(r.sentiment),
    posted_at: r.posted_at ? new Date(r.posted_at).toISOString() : '',
    permalink: r.permalink || null,
    channel_title: String(r.channel_title || ''),
    channel_username: r.channel_username || null,
  }));
  return { posts, total };
}

// ─── LLM-вызов: день → payload ──────────────────────────────────────────────

function parseLlmJson(content: string): any | null {
  const raw = (content || '').trim().replace(/^```json\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    return JSON.parse(raw);
  } catch {
    const match = raw.match(/\{[\s\S]*\}/);
    if (match) {
      try {
        return JSON.parse(match[0]);
      } catch {
        return null;
      }
    }
    return null;
  }
}

function clamp01(v: any): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

/**
 * Нормализация payload (fail-closed) + маппинг forecasts_mentioned на
 * permalink: LLM возвращает post_id из входного набора; сервер подставляет
 * permalink из opinion_posts (из кэша выборки дня); упоминание без валидного
 * id или с NULL permalink — отбраковывается (не изобретать данные).
 */
export function normalizePayload(parsed: any, dayPosts: DayPost[]): SummaryPayload {
  const byId = new Map(dayPosts.map((p) => [p.id, p]));

  const topics: SummaryTopic[] = (Array.isArray(parsed?.topics) ? parsed.topics : [])
    .slice(0, 12)
    .map((t: any) => ({
      name: String(t?.name || '').trim().slice(0, 100),
      posts: Math.max(0, Math.round(Number(t?.posts) || 0)),
      sentiment: (['positive', 'negative', 'neutral'] as const).includes(t?.sentiment)
        ? t.sentiment
        : 'neutral',
    }))
    .filter((t: SummaryTopic) => t.name.length > 0);

  const splitRaw = parsed?.sentiment_split && typeof parsed.sentiment_split === 'object'
    ? parsed.sentiment_split
    : {};
  const sentiment_split = {
    positive: clamp01(splitRaw.positive),
    neutral: clamp01(splitRaw.neutral),
    negative: clamp01(splitRaw.negative),
  };

  const focus_today = String(parsed?.focus_today || '').trim().slice(0, 1000);

  const forecasts_mentioned: SummaryPayload['forecasts_mentioned'] = [];
  for (const f of Array.isArray(parsed?.forecasts_mentioned) ? parsed.forecasts_mentioned : []) {
    const postId = f?.post_id !== undefined && f?.post_id !== null ? String(f.post_id) : null;
    const post = postId ? byId.get(postId) : undefined;
    if (!post || !post.permalink) continue; // отбраковка: невалидный id / нет ссылки
    const asset = String(f?.asset || '').trim().slice(0, 60);
    const summary = String(f?.summary || '').trim().slice(0, 300);
    if (!asset || !summary) continue;
    forecasts_mentioned.push({
      asset,
      summary,
      channel: post.channel_title,
      permalink: post.permalink,
    });
  }

  return { topics, sentiment_split, focus_today, forecasts_mentioned, truncated_count: 0 };
}

/**
 * Построить саммари дня: посты дня (Europe/Moscow) размеченных «ленточных»
 * типов → один LLM-вызов → нормализация + маппинг permalink → upsert по date
 * (основная БД). Возвращает запись или null (0 постов / LLM не сконфигурирован
 * / ошибка вызова) — запись НЕ пишется, крон/API честно фиксируют пропуск.
 */
export async function buildDailySummary(date: string): Promise<DailySummaryRow | null> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error(`date must be YYYY-MM-DD, got "${date}"`);
  }
  const { posts, total } = await loadDayPosts(date);
  if (total === 0) {
    console.log(`[HubSummary] ${date}: 0 posts of types [${SUMMARY_POST_TYPES.join(',')}] — саммари не собран`);
    return null;
  }
  if (!listAdapters().some((a) => a.isConfigured())) {
    throw new Error('LLM provider not configured');
  }

  const postsBlock = posts
    .map((p) => `[id:${p.id}] [${p.post_type}] [${p.sentiment}] ${p.channel_title}:\n${p.text}`)
    .join('\n---\n');
  const prompt = DAILY_SUMMARY_PROMPT.split('{{POSTS}}').join(postsBlock);

  const result = await chat({
    task: 'HubDailySummary',
    messages: [{ role: 'user', content: prompt }],
    temperature: VERIFIER_MODEL_TEMPERATURE, // 0.6 (конвенции)
    maxTokens: 4096,
    json: true, // response_format: json_object
    timeoutMs: Math.max(VERIFIER_TIMEOUT_MS, 180_000),
    maxRetries: 0,
  });

  const parsed = parseLlmJson(result.content);
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('LLM response: invalid JSON');
  }
  const payload = normalizePayload(parsed, posts);
  payload.truncated_count = Math.max(0, total - posts.length);

  const row: DailySummaryRow = {
    date,
    payload,
    posts_count: posts.length,
    model: result.model || KIMI_MODEL,
    created_at: new Date().toISOString(),
  };
  await upsertSummary(row);
  console.log(
    `[HubSummary] ${date}: summary built (${posts.length} posts, total ${total}, truncated ${payload.truncated_count}, ` +
    `forecasts ${payload.forecasts_mentioned.length}, model=${row.model})`,
  );
  return row;
}

// ─── Запись/чтение (query — основная БД) ────────────────────────────────────

async function upsertSummary(row: DailySummaryRow): Promise<void> {
  await query(
    `INSERT INTO hub_daily_summary (date, payload, posts_count, model, created_at)
     VALUES ($1, $2, $3, $4, ${USE_SQLITE ? "datetime('now')" : 'NOW()'})
     ON CONFLICT (date) DO UPDATE SET
       payload = EXCLUDED.payload,
       posts_count = EXCLUDED.posts_count,
       model = EXCLUDED.model,
       created_at = EXCLUDED.created_at`,
    [row.date, JSON.stringify(row.payload), row.posts_count, row.model],
  );
}

function rowToSummary(r: any): DailySummaryRow {
  const rawPayload = typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload;
  // DATE из pg может прийти строкой 'YYYY-MM-DD' или Date-объектом (local
  // midnight) — нормализуем в ISO-календарную дату через локальные компоненты
  // (toISOString/String(Date) съезжают по TZ: 'Tue Dec 29' или минус день).
  let dateStr: string;
  if (r.date instanceof Date) {
    const p = (x: number) => String(x).padStart(2, '0');
    dateStr = `${r.date.getFullYear()}-${p(r.date.getMonth() + 1)}-${p(r.date.getDate())}`;
  } else {
    dateStr = String(r.date).slice(0, 10);
  }
  return {
    date: dateStr,
    payload: rawPayload,
    posts_count: Number(r.posts_count) || 0,
    model: String(r.model),
    created_at: r.created_at ? new Date(r.created_at).toISOString() : '',
  };
}

/** Саммари за конкретную дату или null. */
export async function getSummary(date: string): Promise<DailySummaryRow | null> {
  const res = await query(`SELECT * FROM hub_daily_summary WHERE date = $1`, [date]);
  return res.rows[0] ? rowToSummary(res.rows[0]) : null;
}

/**
 * Саммари «как у клиента»: за date, если не передана — за сегодня (МСК);
 * за сегодня нет — последнее доступное (вчерашнее/позднее) с честным полем
 * date — клиент показывает дату, а не выдаёт за сегодняшнюю.
 */
export async function getLatestSummary(date?: string): Promise<DailySummaryRow | null> {
  const target = date || mskToday();
  const direct = await getSummary(target);
  if (direct) return direct;
  if (date) return null; // явная дата: фолбека нет
  const res = await query(`SELECT * FROM hub_daily_summary WHERE date < $1 ORDER BY date DESC LIMIT 1`, [target]);
  return res.rows[0] ? rowToSummary(res.rows[0]) : null;
}

// ─── cron_lock/cron_log (основной пул) + тик ────────────────────────────────

async function logCronStart(taskName: string): Promise<number> {
  try {
    const result = await query(
      `INSERT INTO cron_log (task_name, status) VALUES ($1, 'running') RETURNING id`,
      [taskName],
    );
    return result.rows[0]?.id;
  } catch {
    return 0;
  }
}

async function logCronFinish(logId: number, fetched: number, saved: number, errors: string[]): Promise<void> {
  if (!logId) return;
  try {
    await query(
      `UPDATE cron_log SET finished_at = ${USE_SQLITE ? "datetime('now')" : 'NOW()'}, articles_fetched = $1, articles_saved = $2, errors = $3, status = $4 WHERE id = $5`,
      [fetched, saved, errors.join('; ') || null, errors.length > 0 ? 'warning' : 'success', logId],
    );
  } catch {
    // Silent fail — мониторинг не должен ломать саммари
  }
}

let tickInProgress = false;

/** Один тик hub_daily_summary: лок acquireCronLock (TTL 10 мин, cron.ts,
 *  основной пул) + cron_log. День — сегодня по Europe/Moscow (крон 21:00 МСК).
 *  0 постов — честный пропуск (warning в cron_log, запись не пишется). */
export async function summaryTick(): Promise<boolean> {
  if (tickInProgress) {
    console.log('[HubSummary] ⏳ previous tick still running. Skipping (in-process guard).');
    return false;
  }
  const acquired = await acquireCronLock('hub_daily_summary');
  if (!acquired) {
    console.log('[HubSummary] ⏳ another instance is already running. Skipping.');
    return false;
  }
  tickInProgress = true;
  const logId = await logCronStart('hub_daily_summary');
  const errors: string[] = [];
  let built = false;
  try {
    const row = await buildDailySummary(mskToday());
    built = !!row;
    if (!row) errors.push('0 posts or LLM unavailable — summary not written');
  } catch (err: any) {
    console.error('[HubSummary] tick failed:', err?.message);
    errors.push(String(err?.message || err).slice(0, 200));
  } finally {
    tickInProgress = false;
    await logCronFinish(logId, 1, built ? 1 : 0, errors);
    await releaseCronLock('hub_daily_summary');
  }
  return built;
}

/**
 * ТЗ-188 Задача 3: recur-запись 'hub_daily_summary' '0 21 * * *' с таймзоной
 * Europe/Moscow ОБЯЗАТЕЛЬНО (потеря tz = саммари «вчерашнего» дня — UTC 21:00
 * = 00:00 МСК). Boot-сдвиг не нужен: первый тик — ближайшие 21:00 МСК.
 * Диспетчер (ТЗ-290.5, node-cron запрещён).
 */
export function startHubDailySummaryCron(opts?: { isShuttingDown?: () => boolean }): void {
  scheduleCronOnDispatcher('0 21 * * *', () => {
    summaryTick().catch((err: any) => {
      console.error('[HubSummary] summaryTick failed:', err?.message);
    });
  }, { timezone: 'Europe/Moscow', name: 'hub_daily_summary', isShuttingDown: opts?.isShuttingDown });
  console.log('[Cron] Hub daily summary scheduled daily at 21:00 Europe/Moscow');
}
