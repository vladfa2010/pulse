/**
 * =============================================================================
 * ТЗ-185 (ФИНАЛ) — LLM-классификация TG-постов: тип, сентимент, темы
 * (эпик ТЗ-182, этап 2)
 * =============================================================================
 *
 * Первый LLM-слой поверх immutable-архива tg_posts (ТЗ-184). Результат
 * потребляют: лента экспертов (ТЗ-295), саммари дня (ТЗ-188), экстрактор
 * прогнозов (ТЗ-186 — берёт только 'forecast'-посты, поэтому правило
 * приоритета типа критично).
 *
 * Принципы:
 *   - Изоляция от новостного контура: читаем tg_posts (только SELECT),
 *     пишем только в tg_post_analysis. smartTagMatcher/новостной pipeline/
 *     tgRssFetcher не трогаем.
 *   - Маркер необработанности — отсутствие записи в tg_post_analysis
 *     (аналог sentiment_source IS NULL у новостей).
 *   - Пре-фильтр нулевой стоимости (§2.4): < 15 символов, только
 *     ссылки/эмодзи, явная реклама → 'noise' БЕЗ LLM-вызова (оценка
 *     30–50% трафика).
 *   - Таксономия 7 типов с приоритетом forecast-первым (§2.3): один тип
 *     на пост; обзор с проверяемым прогнозом внутри = 'forecast'.
 *   - Батчинг: до BATCH_SIZE постов за ОДИН LLM-вызов.
 *   - Retry fail-closed (§2.6): llm_attempts++, llm_error; до 3 попыток
 *     с backoff; после 3 — post_type='noise' + llm_error (чтобы не копить
 *     очередь; такие посты видны в админке для ручной переобработки).
 *   - Идемпотентность (§2.7): upsert по post_id; повторный тик не
 *     перезаписывает существующие записи (кроме retry ошибочных —
 *     UPDATE только где llm_error IS NOT NULL).
 *
 * LLM-конвенции (§1, через единый клиент llm/client — адаптер Kimi):
 * модель process.env.KIMI_MODEL || 'kimi-k2.6', temperature 0.6
 * (VERIFIER_MODEL_TEMPERATURE), thinking disabled, response_format
 * json_object (LlmChatOptions.json). Промпт и JSON-схема зафиксированы
 * ниже рядом с вызовом (паттерн clusterVerifierPrompt.ts/storyGrouper.ts).
 *
 * Cron: startTgClassifyCron() — recur-запись 'tg_classify' «каждые 5 минут»
 * через диспетчер
 * (ТЗ-290.5, node-cron запрещён), первый тик afterBootQuiet +8 мин,
 * boot-grace (ТЗ-290): первые BOOT_GRACE_MIN минут батч 10 и один
 * LLM-вызов за тик, маркер '[Boot] grace end tg_classify' в лог.
 * Ручной backfill истории — НЕ из cron, только admin API (задача 4).
 */

import { query } from '../config/db';
import {
  VERIFIER_MODEL_TEMPERATURE,
  VERIFIER_TIMEOUT_MS,
} from '../config/clustering';
import { chat } from './llm/client';
import { listAdapters } from './llm/registry';
import { afterBootQuiet, scheduleCronOnDispatcher, isBootGrace, logBootGraceOnce, BOOT_GRACE_MIN, BOOT_QUIET_MIN } from './bootSchedule';
import { acquireCronLock, releaseCronLock } from './cron';

const USE_SQLITE = process.env.USE_SQLITE === 'true';
const KIMI_MODEL = process.env.KIMI_MODEL || 'kimi-k2.6';

/** Обычный батч постов за тик (§2.1, §3.8: LLM-вызовов ≈ постов/20). */
export const BATCH_SIZE = 20;
/** Boot-grace (ТЗ-290): батч вдвое меньше обычного → один LLM-вызов за тик. */
const BOOT_GRACE_BATCH = 10;
/** Максимум LLM-попыток на пост до fail-closed (§2.6). */
export const MAX_LLM_ATTEMPTS = 3;
/** Backoff между попытками внутри тика (паттерн новостей schema.sql). */
const RETRY_BACKOFF_MS = [1000, 2000];
/** Пауза между батчами ручного backfill (§2 задача 4). */
const BACKFILL_BATCH_PAUSE_MS = 2000;
/** Контрольная сумма прогресса backfill — каждые N батчей в лог. */
const BACKFILL_PROGRESS_EVERY_BATCHES = 10;
/** Лимит текста одного поста в промпте (защита токен-бюджета батча). */
const MAX_POST_TEXT_CHARS = 1500;
const MAX_TOPICS = 3;
const MAX_TICKERS = 10;

export const POST_TYPES = [
  'forecast', 'forecast_conditional', 'trade', 'idea', 'review', 'opinion', 'news', 'noise',
] as const;
export type PostType = (typeof POST_TYPES)[number];

const SENTIMENTS = ['positive', 'negative', 'neutral'] as const;

// ─── Промпт и JSON-схема (зафиксированы в коде рядом с вызовом, §2.2–2.3) ───

export const TG_CLASSIFY_PROMPT = `Ты — классификатор постов Telegram-каналов брокеров и экспертов об инвестициях и рынках (русский + смешанный EN-RU язык, перевод не нужен).

Проанализируй КАЖДЫЙ пост из списка и верни результат для каждого.

Тип поста (ровно ОДНО значение на пост), приоритет поиска — строго по порядку (если выполняется несколько определений, берём то, что раньше в списке):
1. forecast — прогноз или проверяемая позиция эксперта о будущем: ценовая цель («цель 1600 ₽ на год»), рекомендация с целью («покупать, цель 350»), ожидание по ставке/рынку/секторам с конкретными действиями («покупаю финсектор», «не жду снижения ставки до весны»). ИЩИ ПРОГНОЗ В ПЕРВУЮ ОЧЕРЕДЬ: обзор или разбор с прогнозом внутри — это forecast, а не review.
2. forecast_conditional — ожидание или сценарий БЕЗ конкретной цены: «волатильность снизится», «пары могут отскочить», «если пробьём уровень — пойдём выше».
3. trade — сделка/действие в портфеле автора («купил ВТБ по 280», «закрыл позицию»).
4. idea — инвестидея: подборка конкретных инструментов К ПОКУПКЕ с параметрами (облигации с купоном/рейтингом/сроком, акции с дивидендами), без ценовой цели. Ретро-обзоры спроса и итогов — НЕ idea, а review.
5. review — аналитика и обзоры БЕЗ прогноза: итоги торгов, утренние/вечерние сводки брокера, снимки «что происходит на рынке сейчас», разборы отчётов эмитентов, топы за период. Это основная аналитическая масса брокерских каналов: сводка про рынок от аналитика брокера = review, даже если по форме похожа на новость.
6. opinion — короткое мнение без структуры.
7. news — внешние события БЕЗ рыночной аналитики: законы, корпоративные новости, статистика, новости не про рынок, fun facts. Не путать с брокерскими сводками (п.5).
8. noise — реклама: анонсы эфиров/вебинаров/шоу, самореклама брокера и его награды, промо продуктов и приложений брокера, призывы подписаться.

Сентимент — по отношению к упомянутым активам/рынку: positive | negative | neutral.
sentiment_score — целое от -5 до +5 (0 = нейтрально без тона).
topics — 1–3 свободные короткие строки-темы (таксономию не задавай).
tickers_mentioned — тикеры/названия упомянутых активов (например SBER, «Сбер», GAZP, нефть, доллар); без упоминаний — пустой массив.

Посты:
{{POSTS}}

Ответь строго JSON (один объект, без пояснений вне JSON):
{"results": [{"id": "<id поста из входа>", "post_type": "<одно из 8 значений>", "sentiment": "<positive|negative|neutral>", "sentiment_score": <целое -5..+5>, "topics": ["...", "..."], "tickers_mentioned": ["..."]}]}`;

interface PendingPost {
  id: string;
  text: string;
  attempts: number; // уже потраченные LLM-попытки (из существующей errored-записи)
}

interface ClassifyResult {
  post_type: PostType;
  sentiment: 'positive' | 'negative' | 'neutral';
  sentiment_score: number;
  topics: string[];
  tickers_mentioned: string[];
}

// ─── Пре-фильтр нулевой стоимости (§2.4): noise БЕЗ LLM-вызова ─────────────

/** true → пост гарантированно 'noise' без LLM-вызова. Экспортируется для тестов. */
export function isHeuristicNoise(text: string): boolean {
  const t = (text || '').trim();
  if (t.length < 15) return true;
  // только ссылки
  if (/^(?:https?:\/\/\S+[\s]*)+$/i.test(t)) return true;
  // явная реклама/призывы (не аналитика)
  if (/(подпиш|подписывай|розыгрыш|промокод|промо\b|скидк|купон|реклам|наш (?:телеграм|канал)|переходи в)/i.test(t)) {
    return true;
  }
  // только эмодзи/символы/пробелы: убираем ссылки, эмодзи и пунктуацию —
  // если не осталось ни одной буквы/цифры, это noise
  const stripped = t
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}\u200D\uFE0F]/gu, ' ')
    .replace(/[\p{P}\p{S}\s]/gu, ' ')
    .trim();
  if (!/[0-9A-Za-zА-Яа-яЁё]/.test(stripped)) return true;
  return false;
}

// ─── SQL-хелперы (кросс-диалект: $n-параметры шимит SQLite; TEXT[] ↔ JSON) ──

const NOW_SQL = USE_SQLITE ? "datetime('now')" : 'NOW()';

/** Топики/тикеры: PG принимает JS-массив, SQLite — JSON-строку. */
function toDbArray(arr: string[]): any {
  return USE_SQLITE ? JSON.stringify(arr) : arr;
}

/** Прочитать TEXT[]/JSON-строку как JS-массив. */
function fromDbArray(value: any): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === 'string' && value) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * Upsert результата по post_id. Идемпотентность (§2.7): существующие
 * НЕошибочные записи не перезаписываются (UPDATE только где llm_error
 * IS NOT NULL — retry ошибочных). INSERT ... ON CONFLICT поддержан
 * обеими диалектами (PG + SQLite/sql.js ≥ 3.24).
 */
async function upsertAnalysis(
  postId: string,
  r: ClassifyResult,
  llmModel: string,
  llmAttempts: number,
  llmError: string | null,
): Promise<void> {
  await query(
    `INSERT INTO tg_post_analysis
       (post_id, post_type, sentiment, sentiment_score, topics, tickers_mentioned,
        llm_model, llm_attempts, llm_error, analyzed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, ${NOW_SQL})
     ON CONFLICT (post_id) DO UPDATE SET
       post_type = EXCLUDED.post_type,
       sentiment = EXCLUDED.sentiment,
       sentiment_score = EXCLUDED.sentiment_score,
       topics = EXCLUDED.topics,
       tickers_mentioned = EXCLUDED.tickers_mentioned,
       llm_model = EXCLUDED.llm_model,
       llm_attempts = EXCLUDED.llm_attempts,
       llm_error = EXCLUDED.llm_error,
       analyzed_at = EXCLUDED.analyzed_at
     WHERE tg_post_analysis.llm_error IS NOT NULL`,
    [
      postId,
      r.post_type,
      r.sentiment,
      r.sentiment_score,
      toDbArray(r.topics),
      toDbArray(r.tickers_mentioned),
      llmModel,
      llmAttempts,
      llmError,
    ],
  );
}

const NOISE_RESULT: ClassifyResult = {
  post_type: 'noise',
  sentiment: 'neutral',
  sentiment_score: 0,
  topics: [],
  tickers_mentioned: [],
};

// ─── Выборка очереди ─────────────────────────────────────────────────────────

/**
 * Батч постов к обработке: без записи в tg_post_analysis И errored
 * (llm_error IS NOT NULL AND llm_attempts < MAX_LLM_ATTEMPTS — retryable,
 * §2.6). channelId — опционально (backfill по одному каналу).
 */
async function loadPendingBatch(channelId: string | null, batchSize: number): Promise<PendingPost[]> {
  const params: any[] = [batchSize];
  let channelFilter = '';
  if (channelId) {
    params.unshift(channelId);
    channelFilter = 'AND p.channel_id = $1';
  }
  const res = await query(
    `SELECT p.id, p.text, COALESCE(a.llm_attempts, 0) AS attempts
     FROM tg_posts p
     LEFT JOIN tg_post_analysis a ON a.post_id = p.id
     WHERE (a.post_id IS NULL OR (a.llm_error IS NOT NULL AND a.llm_attempts < ${MAX_LLM_ATTEMPTS}))
       ${channelFilter}
     ORDER BY (a.post_id IS NULL) DESC, p.posted_at ASC
     LIMIT $${params.length}`,
    params,
  );
  return res.rows.map((r: any) => ({
    id: String(r.id),
    text: String(r.text),
    attempts: Number(r.attempts) || 0,
  }));
}

/** Число постов канала без анализа (для оценки 202 в admin API). */
export async function countPending(channelId: string): Promise<number> {
  const res = await query(
    `SELECT COUNT(*) AS n
     FROM tg_posts p
     LEFT JOIN tg_post_analysis a ON a.post_id = p.id
     WHERE p.channel_id = $1 AND a.post_id IS NULL`,
    [channelId],
  );
  return Number(res.rows[0]?.n) || 0;
}

// ─── LLM-вызов: батч постов → батч результатов ──────────────────────────────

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

/** Нормализация одного результата: fail-closed по таксономии (§9.3 Методологии). */
function normalizeResult(raw: any): ClassifyResult {
  const postType = POST_TYPES.includes(raw?.post_type) ? (raw.post_type as PostType) : 'noise';
  const sentiment = (SENTIMENTS as readonly string[]).includes(raw?.sentiment)
    ? (raw.sentiment as 'positive' | 'negative' | 'neutral')
    : 'neutral';
  let score = Math.round(Number(raw?.sentiment_score));
  if (!Number.isFinite(score)) score = 0;
  score = Math.max(-5, Math.min(5, score));
  const topics = (Array.isArray(raw?.topics) ? raw.topics : [])
    .map((t: any) => String(t || '').trim())
    .filter(Boolean)
    .slice(0, MAX_TOPICS);
  const tickers = (Array.isArray(raw?.tickers_mentioned) ? raw.tickers_mentioned : [])
    .map((t: any) => String(t || '').trim())
    .filter(Boolean)
    .slice(0, MAX_TICKERS);
  return { post_type: postType, sentiment, sentiment_score: score, topics, tickers_mentioned: tickers };
}

/**
 * Один LLM-вызов на батч (структура: массив {id, text} → массив
 * результатов, §2.1). Возвращает карту результатов + usage вызова
 * (LlmChatResult.usage из адаптера — prompt/completion токены).
 * Кидает при сетевой/парсинг-ошибке — retry-цикл в вызывающем коде.
 */
async function classifyBatchWithLlm(
  items: PendingPost[],
): Promise<{ byId: Map<string, ClassifyResult>; tokensIn: number; tokensOut: number }> {
  const postsBlock = items
    .map((it, i) => `Пост ${i} [id:${it.id}]:\n${it.text.slice(0, MAX_POST_TEXT_CHARS)}`)
    .join('\n---\n');
  const prompt = TG_CLASSIFY_PROMPT.split('{{POSTS}}').join(postsBlock);

  const result = await chat({
    task: 'TgClassify',
    messages: [{ role: 'user', content: prompt }],
    temperature: VERIFIER_MODEL_TEMPERATURE, // 0.6 (конвенции §1)
    maxTokens: 4096,
    json: true, // response_format: json_object
    timeoutMs: Math.max(VERIFIER_TIMEOUT_MS, 120_000),
    maxRetries: 0, // retry до 3 с backoff — в этом модуле (точный llm_attempts, ТЗ-265 FA-1)
  });

  const parsed = parseLlmJson(result.content);
  const rows = Array.isArray(parsed?.results) ? parsed.results : null;
  if (!rows) {
    throw new Error(`LLM response: no "results" array (model=${result.model})`);
  }

  const byId = new Map<string, ClassifyResult>();
  for (const raw of rows) {
    const id = raw?.id !== undefined ? String(raw.id) : null;
    if (id && items.some((it) => it.id === id)) {
      byId.set(id, normalizeResult(raw));
    }
  }
  // Посты, до которых LLM не дошёл, — повод считать вызов неполным (retry)
  if (byId.size < items.length) {
    throw new Error(`LLM response: results ${byId.size}/${items.length} posts — retrying`);
  }
  return { byId, tokensIn: result.usage.input, tokensOut: result.usage.output };
}

// ─── Ядро: обработка одного батча (пре-фильтр + LLM + retry fail-closed) ────

export interface BatchOutcome {
  posts: number;        // постов в батче
  llmCalls: number;     // LLM-вызовов, включая ретраи (для лога §3.7)
  tokensIn: number;     // prompt-токены успешных вызовов (LlmChatResult.usage)
  tokensOut: number;    // completion-токены успешных вызовов
  prefiltered: number;  // noise без LLM-вызова
  classified: number;
  errored: number;      // остались с llm_error после тика
  failClosed: number;   // достигнут MAX_LLM_ATTEMPTS → terminal noise
}

async function processBatch(items: PendingPost[]): Promise<BatchOutcome> {
  const outcome: BatchOutcome = {
    posts: items.length, llmCalls: 0, tokensIn: 0, tokensOut: 0,
    prefiltered: 0, classified: 0, errored: 0, failClosed: 0,
  };
  if (items.length === 0) return outcome;

  // 1. Пре-фильтр нулевой стоимости — noise БЕЗ LLM-вызова (§2.4)
  const llmItems: PendingPost[] = [];
  for (const it of items) {
    if (isHeuristicNoise(it.text)) {
      await upsertAnalysis(it.id, NOISE_RESULT, 'pre-filter', it.attempts, null);
      outcome.prefiltered++;
    } else {
      llmItems.push(it);
    }
  }
  if (llmItems.length === 0) return outcome;

  if (!listAdapters().some((a) => a.isConfigured())) {
    // LLM не сконфигурирован: НЕ пишем фейковую разметку — считаем ошибкой
    // попытки, чтобы при появлении ключа посты дообработались автоматически.
    const errText = 'LLM provider not configured';
    for (const it of llmItems) {
      const attempts = it.attempts + 1;
      await upsertAnalysis(it.id, NOISE_RESULT, KIMI_MODEL, attempts, errText);
      outcome.errored++;
      if (attempts >= MAX_LLM_ATTEMPTS) outcome.failClosed++;
    }
    return outcome;
  }

  // 2. Один батч-вызов с retry до MAX_LLM_ATTEMPTS и backoff (§2.6)
  let results: Map<string, ClassifyResult> | null = null;
  let lastError: any = null;
  let tries = 0;
  for (let attempt = 1; attempt <= MAX_LLM_ATTEMPTS; attempt++) {
    tries = attempt;
    try {
      const r = await classifyBatchWithLlm(llmItems);
      outcome.llmCalls++;
      outcome.tokensIn += r.tokensIn;   // usage успешных вызовов
      outcome.tokensOut += r.tokensOut; // (LlmChatResult.usage адаптера)
      results = r.byId;
      break;
    } catch (err: any) {
      lastError = err;
      outcome.llmCalls++;
      if (attempt < MAX_LLM_ATTEMPTS) {
        await new Promise((res) => setTimeout(res, RETRY_BACKOFF_MS[attempt - 1] || 2000));
      }
    }
  }

  // 3. Запись результатов / fail-closed
  for (const it of llmItems) {
    const attempts = it.attempts + tries;
    if (results) {
      const r = results.get(it.id) ?? NOISE_RESULT;
      await upsertAnalysis(it.id, r, KIMI_MODEL, attempts, null);
      outcome.classified++;
    } else {
      const errText = String(lastError?.message || lastError || 'LLM error').slice(0, 500);
      await upsertAnalysis(it.id, NOISE_RESULT, KIMI_MODEL, attempts, errText);
      outcome.errored++;
      if (attempts >= MAX_LLM_ATTEMPTS) outcome.failClosed++;
    }
  }
  return outcome;
}

// ─── Публичный интерфейс ─────────────────────────────────────────────────────

export interface TickResult {
  posts: number;
  prefiltered: number;
  classified: number;
  errored: number;
  failClosed: number;
  llmCalls: number;
  tokensIn: number;
  tokensOut: number;
}

/**
 * Обработать батч необработанных TG-постов (§2.1).
 * В boot-grace (ТЗ-290): батч BOOT_GRACE_BATCH=10 → один LLM-вызов за тик,
 * без параллелизма. Маркер '[BootGrace] active (tg_classify)' — при первом
 * тике в grace; '[Boot] grace end tg_classify' — на регистрации крона.
 */
export async function processUnanalyzedPosts(batchSize: number = BATCH_SIZE): Promise<TickResult> {
  const inGrace = isBootGrace();
  if (inGrace) {
    logBootGraceOnce('tg_classify', ` (batch ${BOOT_GRACE_BATCH}, 1 LLM call/tick)`);
  }
  const effectiveBatch = inGrace ? Math.min(batchSize, BOOT_GRACE_BATCH) : batchSize;

  const items = await loadPendingBatch(null, effectiveBatch);
  const outcome = await processBatch(items);

  const r: TickResult = {
    posts: outcome.posts,
    prefiltered: outcome.prefiltered,
    classified: outcome.classified,
    errored: outcome.errored,
    failClosed: outcome.failClosed,
    llmCalls: outcome.llmCalls,
    tokensIn: outcome.tokensIn,
    tokensOut: outcome.tokensOut,
  };
  // §3.7: число LLM-вызовов и примерный расход токенов за тик — в логе
  console.log(
    `[TgClassify] tick: ${r.posts} posts (batch ${effectiveBatch}${inGrace ? ', boot-grace' : ''}), ` +
    `llm_calls=${r.llmCalls}, tokens_in=${r.tokensIn}, tokens_out=${r.tokensOut}, ` +
    `prefiltered=${r.prefiltered}, classified=${r.classified}, ` +
    `errored=${r.errored} (fail_closed=${r.failClosed})`,
  );
  return r;
}

// ─── Ручной backfill по каналу (§2 задача 4; НЕ из cron) ────────────────────

let backfillInProgress = false;

export function isBackfillRunning(): boolean {
  return backfillInProgress;
}

/**
 * Атомарный захват гейта backfill: синхронно выставляет флаг, второй вызов
 * в окне до сброса получает false → route отвечает 409 (антигонка:
 * захват ДО первого await, иначе второй POST в окне ~1 RTT проскакивал
 * на 202). Сброс — releaseBackfill() или finally в backfillAnalysis.
 */
export function tryAcquireBackfill(): boolean {
  if (backfillInProgress) return false;
  backfillInProgress = true;
  return true;
}

/** Явный сброс гейта (route: 404/валидация после захвата). */
export function releaseBackfill(): void {
  backfillInProgress = false;
}

/** Только для тестов: форсировать флаг активного backfill. */
export function __forceBackfillForTests(running: boolean): void {
  backfillInProgress = running;
}

/**
 * Backfill истории канала: цикл батчей по BATCH_SIZE, пауза 2 с между
 * батчами (rate-limit к LLM), контрольная сумма прогресса в лог каждые
 * BACKFILL_PROGRESS_EVERY_BATCHES батчей. Безопасно прерывается: upsert-
 * идемпотентность — перезапуск продолжит с места. Антигонка запуска —
 * tryAcquireBackfill() в вызывающем route (флаг уже выставлен, здесь не
 * трогаем; сброс — в finally).
 */
export async function backfillAnalysis(
  channelId: string,
  onBatch?: (done: number) => void,
): Promise<{ processed: number; llmCalls: number; batches: number }> {
  let processed = 0;
  let llmCalls = 0;
  let batches = 0;
  try {
    for (;;) {
      const items = await loadPendingBatch(channelId, BATCH_SIZE);
      if (items.length === 0) break;
      const outcome = await processBatch(items);
      processed += outcome.posts;
      llmCalls += outcome.llmCalls;
      batches++;
      onBatch?.(processed);
      if (batches % BACKFILL_PROGRESS_EVERY_BATCHES === 0) {
        console.log(`[TgClassify] backfill ${channelId}: ${processed} posts, ${llmCalls} LLM calls (checksum ${batches} batches)`);
      }
      if (outcome.posts < BATCH_SIZE) break; // хвост — дальше пусто
      await new Promise((res) => setTimeout(res, BACKFILL_BATCH_PAUSE_MS));
    }
    console.log(`[TgClassify] backfill ${channelId} done: ${processed} posts, ${llmCalls} LLM calls, ${batches} batches`);
    return { processed, llmCalls, batches };
  } finally {
    backfillInProgress = false;
  }
}

// ─── Статистика для admin API (§2 задача 4) ──────────────────────────────────

export interface TgAnalysisStats {
  days: number;
  total_analyzed: number;
  pending: number;
  llm_error: number;
  by_type: Record<PostType, number>;
  channels: { id: string; title: string; positive: number; negative: number; neutral: number; pending: number }[];
  top_topics: { topic: string; count: number }[];
}

/** Статистика за days дней: сводка по типам (все 7), сентимент по каналам, топ тем. */
export async function getAnalysisStats(days: number = 7): Promise<TgAnalysisStats> {
  const since = new Date(Date.now() - days * 24 * 3600 * 1000).toISOString();

  const totalRes = await query(
    `SELECT COUNT(*) AS n,
            SUM(CASE WHEN a.llm_error IS NOT NULL THEN 1 ELSE 0 END) AS err
     FROM tg_post_analysis a`,
    [],
  );
  const pendingRes = await query(
    `SELECT COUNT(*) AS n FROM tg_posts p
     LEFT JOIN tg_post_analysis a ON a.post_id = p.id
     WHERE a.post_id IS NULL`,
    [],
  );
  const typeRes = await query(
    `SELECT a.post_type, COUNT(*) AS n
     FROM tg_post_analysis a
     WHERE a.analyzed_at >= $1
     GROUP BY a.post_type`,
    [since],
  );

  const by_type = Object.fromEntries(POST_TYPES.map((t) => [t, 0])) as Record<PostType, number>;
  for (const row of typeRes.rows) {
    const t = String(row.post_type) as PostType;
    if (t in by_type) by_type[t] = Number(row.n) || 0;
  }

  const sentRes = await query(
    `SELECT c.id, c.title, a.sentiment, COUNT(*) AS n
     FROM tg_post_analysis a
     JOIN tg_posts p ON p.id = a.post_id
     JOIN tg_channels c ON c.id = p.channel_id
     WHERE a.analyzed_at >= $1
     GROUP BY c.id, c.title, a.sentiment`,
    [since],
  );
  const pendingByChRes = await query(
    `SELECT c.id, COUNT(*) AS n
     FROM tg_posts p
     JOIN tg_channels c ON c.id = p.channel_id
     LEFT JOIN tg_post_analysis a ON a.post_id = p.id
     WHERE a.post_id IS NULL
     GROUP BY c.id`,
    [],
  );
  const pendingByCh = new Map(pendingByChRes.rows.map((r: any) => [String(r.id), Number(r.n) || 0]));
  const chMap = new Map<string, { id: string; title: string; positive: number; negative: number; neutral: number; pending: number }>();
  for (const row of sentRes.rows) {
    const id = String(row.id);
    if (!chMap.has(id)) {
      chMap.set(id, { id, title: String(row.title), positive: 0, negative: 0, neutral: 0, pending: pendingByCh.get(id) || 0 });
    }
    const ch = chMap.get(id)!;
    const s = String(row.sentiment);
    if (s === 'positive') ch.positive = Number(row.n) || 0;
    else if (s === 'negative') ch.negative = Number(row.n) || 0;
    else ch.neutral = Number(row.n) || 0;
  }
  for (const [id, n] of pendingByCh) {
    if (!chMap.has(id)) chMap.set(id, { id, title: '', positive: 0, negative: 0, neutral: 0, pending: n });
  }

  let top_topics: { topic: string; count: number }[];
  if (USE_SQLITE) {
    // SQLite: topics — JSON-строка → разворачиваем json_each
    const topRes = await query(
      `SELECT je.value AS topic, COUNT(*) AS n
       FROM tg_post_analysis a, json_each(a.topics) je
       WHERE a.analyzed_at >= $1
       GROUP BY je.value
       ORDER BY n DESC
       LIMIT 20`,
      [since],
    );
    top_topics = topRes.rows.map((r: any) => ({ topic: String(r.topic), count: Number(r.n) || 0 }));
  } else {
    const topRes = await query(
      `SELECT t.topic, COUNT(*) AS n
       FROM tg_post_analysis a
       CROSS JOIN LATERAL unnest(a.topics) AS t(topic)
       WHERE a.analyzed_at >= $1
       GROUP BY t.topic
       ORDER BY n DESC
       LIMIT 20`,
      [since],
    );
    top_topics = topRes.rows.map((r: any) => ({ topic: String(r.topic), count: Number(r.n) || 0 }));
  }

  return {
    days,
    total_analyzed: Number(totalRes.rows[0]?.n) || 0,
    pending: Number(pendingRes.rows[0]?.n) || 0,
    llm_error: Number(totalRes.rows[0]?.err) || 0,
    by_type,
    channels: [...chMap.values()],
    top_topics,
  };
}

// ─── cron_log (локальные копии паттерна tgRssFetcher.ts:330) ────────────────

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
      `UPDATE cron_log SET finished_at = ${NOW_SQL}, articles_fetched = $1, articles_saved = $2, errors = $3, status = $4 WHERE id = $5`,
      [fetched, saved, errors.join('; ') || null, errors.length > 0 ? 'warning' : 'success', logId],
    );
  } catch {
    // Silent fail — мониторинг не должен ломать классификацию
  }
}

// ─── Тик крона + регистрация в диспетчере (ТЗ-290.5; node-cron запрещён) ────

let tickInProgress = false;

/** Только для тестов: форсировать состояние in-process guard. */
export function __forceTickGuardForTests(busy: boolean): void {
  tickInProgress = busy;
}

/**
 * Один тик tg_classify: лок acquireCronLock (TTL 10 мин, cron.ts) +
 * cron_log (паттерн tgRssFetcher syncAllActive). Задача диспетчера работает
 * в bg-контексте по умолчанию (ТЗ-289) — обёрток runInBg не нужно.
 */
export async function classifyTick(): Promise<TickResult | null> {
  if (tickInProgress) {
    console.log('[TgClassify] ⏳ previous tick still running. Skipping (in-process guard).');
    return null;
  }
  const acquired = await acquireCronLock('tg_classify');
  if (!acquired) {
    console.log('[TgClassify] ⏳ another instance is already running. Skipping.');
    return null;
  }
  tickInProgress = true;
  const logId = await logCronStart('tg_classify');
  const errors: string[] = [];
  let result: TickResult = { posts: 0, prefiltered: 0, classified: 0, errored: 0, failClosed: 0, llmCalls: 0, tokensIn: 0, tokensOut: 0 };
  try {
    result = await processUnanalyzedPosts();
  } catch (err: any) {
    console.error('[TgClassify] tick failed:', err?.message);
    errors.push(String(err?.message || err).slice(0, 200));
  } finally {
    tickInProgress = false;
    await logCronFinish(logId, result.posts, result.classified, errors);
    await releaseCronLock('tg_classify');
  }
  return result;
}

/**
 * ТЗ-185 Задача 3: recur-запись 'tg_classify' «каждые 5 минут» на
 * диспетчере. Первый тик
 * через afterBootQuiet +8 мин после тихого окна (офсеты +1..+6 заняты
 * фоновыми, +7 — tg_ingest). Boot-grace: маркер конца окна
 * '[Boot] grace end tg_classify' (диспетчер, НЕ setTimeout — длинные
 * таймеры окружения мертвы, ТЗ-290.5).
 */
export function startTgClassifyCron(opts?: { isShuttingDown?: () => boolean }): void {
  afterBootQuiet('tg_classify', () => {
    scheduleCronOnDispatcher('*/5 * * * *', () => {
      classifyTick().catch((err: any) => {
        console.error('[TgClassify] classifyTick failed:', err?.message);
      });
    }, { name: 'tg_classify', isShuttingDown: opts?.isShuttingDown });
    // Маркер конца boot-grace: grace отсчитывается от старта процесса,
    // тихое окно — тоже → офсет = BOOT_GRACE_MIN - BOOT_QUIET_MIN.
    if (BOOT_GRACE_MIN > BOOT_QUIET_MIN) {
      afterBootQuiet('tg_classify-grace-end', () => {
        console.log('[Boot] grace end tg_classify');
      }, BOOT_GRACE_MIN - BOOT_QUIET_MIN, opts?.isShuttingDown);
    }
  }, 8, opts?.isShuttingDown);
  console.log('[Cron] TG classify scheduled every 5 minutes (first run after quiet window +8min)');
}
