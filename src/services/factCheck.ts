/**
 * =============================================================================
 * PULSE — Fact-Check Service (v4)
 * =============================================================================
 *
 * On-demand факт-чекинг новостей через Kimi API ($web_search).
 *
 * Pipeline v4 (видимый, 4 шага):
 *   search → analysis → sources → assessment
 *
 * Worker: polling fact_check_jobs каждые 10 сек, max 1 concurrent job.
 *
 * OpenAI SDK используется только как HTTP-клиент для Kimi API.
 * Базовый URL: https://api.moonshot.ai/v1
 */

import OpenAI from 'openai';
import { EventEmitter } from 'events';
import { query } from '../config/db';
import { scheduleCronOnDispatcher } from './bootSchedule';
import { yandexSearch, YandexSearchType, YandexSource } from './yandexSearch';
import { serperSearch, SerperSource } from './serperSearch';
import { sendFactCheckNotifications } from './factCheckNotifications';
import { notifyAdmins } from './adminAlerts';
import { computeCostUsd, DAILY_BUDGET_USD } from '../config/factCheckPricing';
import { isFactCheckDeepSeekSearch } from './llm/settings';
import { getAdapter } from './llm/registry';
import { nowSql } from '../utils/nowSql';

const USE_SQLITE = process.env.USE_SQLITE === 'true';
const KIMI_API_KEY = process.env.KIMI_API_KEY;
const KIMI_BASE_URL = process.env.KIMI_BASE_URL || 'https://api.moonshot.ai/v1';
const FACT_CHECK_MODEL = process.env.FACT_CHECK_MODEL || 'kimi-k2.6';

// Локальный патч PULSE: клиент создаём только при наличии ключа —
// иначе конструктор OpenAI бросает при загрузке модуля и валит весь бекенд
// на окружениях без KIMI_API_KEY (использование в kimiChat уже загашено гвардом).
const client = KIMI_API_KEY
  ? new OpenAI({
      apiKey: KIMI_API_KEY,
      baseURL: KIMI_BASE_URL,
    })
  : null;

const POLL_INTERVAL_SECONDS = 5;
const MAX_CONCURRENT_JOBS = 3;
const KIMI_MAX_RETRIES = 2;
const JOB_MAX_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [60000, 300000, 900000]; // 1min, 5min, 15min

// ─── Types ─────────────────────────────────────────────────────────────────

export interface SourceV4 {
  site: string;
  url: string;
  title: string;
  date: string;
  engine?: 'kimi' | 'yandex_ru' | 'yandex_com' | 'serper_ru' | 'serper_en' | 'deepseek';
}

interface SearchSource {
  title: string;
  url: string;
  snippet: string;
  engine: 'kimi' | 'yandex_ru' | 'yandex_com' | 'serper_ru' | 'serper_en' | 'deepseek';
}

export type FactCheckEngine = 'kimi' | 'yandex_ru' | 'yandex_com' | 'serper_ru' | 'serper_en' | 'deepseek';

export interface EngineStatus {
  engine: FactCheckEngine;
  status: 'ok' | 'error';
  sources: number;
  error?: string;
}

export type FactCheckErrorStage = 'preflight' | PipelineStageName | 'unknown';
export type FactCheckErrorCategory =
  | 'provider_down' | 'rate_limited' | 'timeout' | 'parse'
  | 'config' | 'content' | 'unknown';

export interface FactCheckErrorInfo {
  stage: FactCheckErrorStage;
  engine: FactCheckEngine | null;
  http_code: number | null;
  retryable: boolean;
  category: FactCheckErrorCategory;
  message: string;
  engines: EngineStatus[];
}

export interface FactCheckPipelineContext {
  stage: FactCheckErrorStage;
  engineStatuses: EngineStatus[];
}

export class FactCheckParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FactCheckParseError';
    (this as any).fcCategory = 'parse';
    (this as any).fcEngine = 'kimi';
  }
}

export interface AssessmentV4 {
  credibility_score: number;
  credibility_label: 'Высокая' | 'Средняя' | 'Низкая' | 'Критическая';
  tone: 'нейтральная' | 'позитивная' | 'негативная' | 'манипулятивная';
  facts_verified: 'да' | 'частично' | 'нет';
  has_opinion_bias: boolean;
  missing_context: string;
  manipulation_risks: string;
  verdict: string;
  // TZ_FACTCHECK_PAGE v1.3 §6 слой 3: false — текст не проверяем фактологически.
  // Обратная совместимость: у старых результатов поля нет → трактуем как true.
  verifiable: boolean;
}

export interface PipelineV4Result {
  analysis: string;
  sources: SourceV4[];
  assessment: AssessmentV4;
  engineStatuses: EngineStatus[];
}

export interface FactCheckResultV4 {
  version: 4;
  analysis: string;
  sources: SourceV4[];
  assessment: AssessmentV4;
  engines?: EngineStatus[];
  checked_at: string;
  model: string;
  error: string | null;
}

export interface FactCheckStageV4 {
  stage: 'search' | 'analysis' | 'sources' | 'assessment';
  payload: any;
}

// ─── SSE emitter registry ───────────────────────────────────────────────────

const factCheckEmitters = new Map<string, EventEmitter>();

function emitterKey(newsId: string, userId: string): string {
  return `${newsId.toLowerCase()}_${userId.toLowerCase()}`;
}

export function getEmitter(newsId: string, userId: string): EventEmitter | undefined {
  return factCheckEmitters.get(emitterKey(newsId, userId));
}

export function setEmitter(newsId: string, userId: string, emitter: EventEmitter): void {
  // ТЗ-205: закрываем прежний эмиттер по этому ключу — иначе два подряд
  // открытых SSE-потока (переподключение, два таба) наслаивают слушателей
  // на одну запись, и стейджи дублируются обоим клиентам.
  const key = emitterKey(newsId, userId);
  factCheckEmitters.get(key)?.removeAllListeners();
  factCheckEmitters.set(key, emitter);
}

export function removeEmitter(newsId: string, userId: string, emitter?: EventEmitter): void {
  // Удаляем только если в реестре лежит именно этот эмиттер — иначе закрытие
  // старого потока убьёт эмиттер уже открытого нового.
  const key = emitterKey(newsId, userId);
  if (!emitter || factCheckEmitters.get(key) === emitter) {
    factCheckEmitters.delete(key);
  }
}

function emitStage(newsId: string, userId: string, stage: string, payload: any): void {
  const emitter = getEmitter(newsId, userId);
  if (emitter) {
    emitter.emit('stage', stage, payload);
  }
}

// ─── DB helpers: fact_check_jobs ────────────────────────────────────────────

export async function createFactCheckJob(newsId: string, userId: string): Promise<string | null> {
  try {
    // ТЗ-205: сначала атомарно переводим новость в in_progress (rowCount=0 —
    // кто-то уже проверяет, не создаём дубль job'а). Кэшированный
    // fact_check_result не трогаем: если job упадёт, статус вернёт в 'checked'
    // со старым результатом, и повторный заказ использует кэш.
    const newsLock = await query(
      `UPDATE news SET fact_check_status = 'in_progress' WHERE id = $1 AND fact_check_status <> 'in_progress'`,
      [newsId]
    );
    if (newsLock.rowCount === 0) {
      return null;
    }
    const result = await query(
      `INSERT INTO fact_check_jobs (news_id, user_id, status, attempts)
       VALUES ($1, $2, 'queued', 0)
       ON CONFLICT (news_id, user_id) DO UPDATE
         SET status = 'queued', attempts = 0, error_message = NULL, next_retry_at = NULL,
             created_at = ${nowSql()}, result_seen_at = NULL, locked_at = NULL, updated_at = ${nowSql()}
       RETURNING id`,
      [newsId, userId]
    );
    return result.rows[0]?.id || null;
  } catch (err: any) {
    console.error('[FactCheck] createJob error:', err.message);
    return null;
  }
}

export async function getFactCheckJob(jobId: string) {
  const result = await query(`SELECT * FROM fact_check_jobs WHERE id = $1`, [jobId]);
  return result.rows[0] || null;
}

export async function getNextQueuedJob(): Promise<any | null> {
  // ТЗ-205 + ПРАВКА-1: захват маркером locked_at. SKIP LOCKED защищает только
  // внутри одной команды (UPDATE коммитится сразу, блокировка строки умирает),
  // поэтому повторный захват того же job'а отсекает фильтр locked_at IS NULL —
  // иначе второй инстанс бэкенда перезапустил бы чужой pipeline.
  if (!USE_SQLITE) {
    const result = await query(
      `UPDATE fact_check_jobs
       SET locked_at = NOW(), updated_at = NOW()
       WHERE id = (
         SELECT id FROM fact_check_jobs
         WHERE status = 'queued' AND locked_at IS NULL AND (next_retry_at IS NULL OR next_retry_at <= NOW())
         ORDER BY created_at ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING *`,
      []
    );
    return result.rows[0] || null;
  }
  // SQLite: писатели и так сериализованы — тот же захват без SKIP LOCKED.
  const timeFilter = "(next_retry_at IS NULL OR next_retry_at <= datetime('now'))";
  const result = await query(
    `UPDATE fact_check_jobs
     SET locked_at = datetime('now'), updated_at = datetime('now')
     WHERE id = (
       SELECT id FROM fact_check_jobs
       WHERE status = 'queued' AND locked_at IS NULL AND ${timeFilter}
       ORDER BY created_at ASC
       LIMIT 1
     )
     RETURNING *`,
    []
  );
  return result.rows[0] || null;
}

export async function updateJobStatus(jobId: string, status: string): Promise<void> {
  // ТЗ-205: финальный статус снимает маркер захвата (гигиена)
  await query(
    `UPDATE fact_check_jobs SET status = $1, locked_at = NULL, updated_at = ${nowSql()} WHERE id = $2`,
    [status, jobId]
  );
}

export async function updateJobFailed(jobId: string, errorMessage: string, attempts: number): Promise<void> {
  await query(
    `UPDATE fact_check_jobs
     SET status = 'failed', error_message = $1, attempts = $2, locked_at = NULL, updated_at = ${nowSql()}
     WHERE id = $3`,
    [errorMessage, attempts, jobId]
  );
}

export async function rescheduleJob(jobId: string, nextRetryAt: Date): Promise<void> {
  await query(
    `UPDATE fact_check_jobs
     SET status = 'queued', next_retry_at = $1, locked_at = NULL, updated_at = ${nowSql()}
     WHERE id = $2`,
    [USE_SQLITE ? nextRetryAt.toISOString() : nextRetryAt, jobId]
  );
}

// ТЗ-206: нефинальная ошибка — один UPDATE возвращает job в очередь с задержкой
// и сохраняет диагностику. locked_at снимается: job свободен для захвата
// только после next_retry_at.
export async function updateJobRetry(
  jobId: string,
  errorMessage: string,
  attempts: number,
  nextRetryAt: Date
): Promise<void> {
  await query(
    `UPDATE fact_check_jobs
     SET status = 'queued', locked_at = NULL, error_message = $1, attempts = $2,
         next_retry_at = $3, updated_at = ${nowSql()}
     WHERE id = $4`,
    [errorMessage, attempts, USE_SQLITE ? nextRetryAt.toISOString() : nextRetryAt, jobId]
  );
}

// ТЗ-206: heartbeat — признак прогресса. Порог recoverStuckJobs (20 мин)
// измеряет «нет прогресса», а не общую длительность: честная проверка
// (зафиксирована на 12,5 мин) держит locked_at свежим между этапами.
export async function touchJob(jobId: string): Promise<void> {
  await query(`UPDATE fact_check_jobs SET locked_at = ${nowSql()} WHERE id = $1`, [jobId]);
}

export async function updateNewsFactCheck(
  newsId: string,
  status: 'not_checked' | 'in_progress' | 'checked',
  result: FactCheckResultV4 | null
): Promise<void> {
  const resultValue = result ? JSON.stringify(result) : null;
  await query(
    `UPDATE news SET fact_check_status = $1, fact_check_result = $2 WHERE id = $3`,
    [status, resultValue, newsId]
  );
}

export async function getNewsForFactCheck(newsId: string): Promise<any | null> {
  const result = await query(
    `SELECT id, title_ru, title_original, summary_ru, summary_original, url FROM news WHERE id = $1`,
    [newsId]
  );
  return result.rows[0] || null;
}

// ─── DB helpers: fact_check_sessions ────────────────────────────────────────

export async function createFactCheckSession(newsId: string, userId: string): Promise<any> {
  const result = await query(
    `INSERT INTO fact_check_sessions (news_id, user_id, status, model)
     VALUES ($1, $2, 'pending', $3)
     RETURNING *`,
    [newsId, userId, FACT_CHECK_MODEL]
  );
  return result.rows[0];
}

type SessionPatch = Partial<{
  status: string;
  queries_json: string;
  sources_json: string;
  sources_count: number;
  fetched_json: string;
  fetched_count: number;
  claims_json: string;
  claims_count: number;
  final_verdict: string | null;
  final_confidence: number;
  final_reasoning: string;
  error_message: string;
  error_json: string | null;
  tokens_input: number;
  tokens_output: number;
  tokens_breakdown_json: string | null;
  model: string;
  completed_at: string;
}>;

export async function updateFactCheckSession(sessionId: string, patch: SessionPatch): Promise<void> {
  const allowed = [
    'status', 'queries_json', 'sources_json', 'sources_count',
    'fetched_json', 'fetched_count', 'claims_json', 'claims_count',
    'final_verdict', 'final_confidence', 'final_reasoning',
    'error_message', 'error_json', 'tokens_input', 'tokens_output', 'tokens_breakdown_json',
    'model', 'completed_at',
  ];

  const keys = Object.keys(patch).filter((k) => allowed.includes(k));
  if (keys.length === 0) return;

  const sets = keys.map((k, i) => `${k} = $${i + 1}`).join(', ');
  const values = keys.map((k) => (patch as any)[k]);
  values.push(sessionId);

  await query(
    `UPDATE fact_check_sessions SET ${sets}, updated_at = ${nowSql()} WHERE id = $${values.length}`,
    values
  );
}

// TZ_FACTCHECK_PAGE v1.3 §9: ad-hoc проверки вызывают pipeline с sessionId = null —
// записи в fact_check_sessions создаются только при наличии id (новостной фактчек).
async function updateSessionSafe(sessionId: string | null, patch: SessionPatch): Promise<void> {
  if (!sessionId) return;
  await updateFactCheckSession(sessionId, patch);
}

// ─── LLM helpers ────────────────────────────────────────────────────────────

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ─── Token meter (ТЗ-207) ───────────────────────────────────────────────────

export interface StageTokens {
  in: number;
  out: number;
}

export type PipelineStageName = 'search' | 'analysis' | 'sources' | 'assessment';

export interface FactCheckTokenMeter {
  stages: Record<PipelineStageName, StageTokens>;
  webSearchCalls: number;
}

export function createTokenMeter(): FactCheckTokenMeter {
  return {
    stages: {
      search: { in: 0, out: 0 },
      analysis: { in: 0, out: 0 },
      sources: { in: 0, out: 0 },
      assessment: { in: 0, out: 0 },
    },
    webSearchCalls: 0,
  };
}

export function meterTotals(meter: FactCheckTokenMeter): { tokensIn: number; tokensOut: number } {
  let tokensIn = 0;
  let tokensOut = 0;
  for (const stage of Object.values(meter.stages)) {
    tokensIn += stage.in;
    tokensOut += stage.out;
  }
  return { tokensIn, tokensOut };
}

const FACT_CHECK_ENGINES: readonly FactCheckEngine[] = ['kimi', 'deepseek', 'yandex_ru', 'yandex_com', 'serper_ru', 'serper_en'];
const FACT_CHECK_ERROR_STAGES: readonly FactCheckErrorStage[] = ['preflight', 'search', 'analysis', 'sources', 'assessment', 'unknown'];
const FACT_CHECK_ERROR_CATEGORIES: readonly FactCheckErrorCategory[] = ['provider_down', 'rate_limited', 'timeout', 'parse', 'config', 'content', 'unknown'];

function factCheckHttpStatus(err: any): number | null {
  const raw = err?.status || err?.response?.status;
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function factCheckErrCode(err: any): string | null {
  const code = err?.code || err?.cause?.code;
  return code ? String(code) : null;
}

export function isRetryableFactCheckError(err: any): boolean {
  const status = factCheckHttpStatus(err);
  const code = factCheckErrCode(err);
  return (
    status === 429 || status === 502 || status === 503 ||
    code === 'ECONNRESET' || code === 'ETIMEDOUT' ||
    err?.name === 'APIConnectionTimeoutError'
  );
}

export function buildFactCheckErrorInfo(
  err: unknown,
  stage: FactCheckErrorStage = 'unknown',
  engineStatuses: EngineStatus[] = []
): FactCheckErrorInfo {
  const rawMessage = (err && typeof (err as any).message === 'string'
    ? String((err as any).message)
    : String(err ?? '')) || 'Unknown error';
  const e = (err && typeof err === 'object' ? err : {}) as any;
  const httpCode = factCheckHttpStatus(e);
  const code = factCheckErrCode(e);

  let category: FactCheckErrorCategory;
  if (e.fcCategory === 'parse') {
    category = 'parse';
  } else if (stage === 'preflight' || /недостаточно текста|нет контента|пустой текст/i.test(rawMessage)) {
    category = 'content';
  } else if (httpCode !== 429 && /not configured|api[_ ]?key.*(missing|required|not)|ключ.*(не задан|не настроен)/i.test(rawMessage)) {
    category = 'config';
  } else if (httpCode === 429) {
    category = 'rate_limited';
  } else if (e.name === 'APIConnectionTimeoutError' || code === 'ETIMEDOUT' || /timed out|timeout/i.test(rawMessage)) {
    category = 'timeout';
  } else if (httpCode === 500 || httpCode === 502 || httpCode === 503 || code === 'ECONNRESET' || /connection error|service unavailable|bad gateway/i.test(rawMessage)) {
    category = 'provider_down';
  } else if (e.name === 'SyntaxError' || /json\.parse|unexpected token|invalid json|structured output/i.test(rawMessage)) {
    category = 'parse';
  } else {
    category = 'unknown';
  }

  const engine = FACT_CHECK_ENGINES.includes(e.fcEngine) ? (e.fcEngine as FactCheckEngine) : null;
  const normalizedStage = FACT_CHECK_ERROR_STAGES.includes(stage) ? stage : 'unknown';
  const engines: EngineStatus[] = (Array.isArray(engineStatuses) ? engineStatuses : [])
    .slice(0, 6)
    .filter((es) => es && FACT_CHECK_ENGINES.includes(es.engine))
    .map((es) => ({
      engine: es.engine,
      status: es.status === 'error' ? 'error' : 'ok',
      sources: Number(es.sources) || 0,
      ...(es.error ? { error: String(es.error).slice(0, 500) } : {}),
    }));

  return {
    stage: normalizedStage,
    engine,
    http_code: httpCode,
    retryable: isRetryableFactCheckError(e),
    category: FACT_CHECK_ERROR_CATEGORIES.includes(category) ? category : 'unknown',
    message: rawMessage.slice(0, 2000),
    engines,
  };
}

async function kimiChat(
  messages: any[],
  tools?: any[],
  jobId?: string | null,
  meter?: FactCheckTokenMeter,
  meterStage?: PipelineStageName
): Promise<any> {
  if (!KIMI_API_KEY) {
    const noKeyErr: any = new Error('KIMI_API_KEY not configured');
    noKeyErr.fcEngine = 'kimi';
    throw noKeyErr;
  }

  let lastError: any;
  for (let attempt = 1; attempt <= KIMI_MAX_RETRIES; attempt++) {
    try {
      const params: any = {
        model: FACT_CHECK_MODEL,
        messages: messages as any,
        max_tokens: 16384,
        extra_body: { thinking: { type: 'disabled' } },
      };
      if (tools?.length) {
        params.tools = tools as any;
        params.tool_choice = 'auto';
      }
      // ТЗ-206: heartbeat перед каждым LLM-вызовом — вызов без таймаута
      // может идти до 10 минут, recoverStuckJobs не должен считать его зависшим.
      if (jobId) touchJob(jobId).catch(() => {});
      const completion = await client!.chat.completions.create(params);
      // ТЗ-207: учёт токенов внутри kimiChat — внутренние ретраи биллятся
      // и суммируются автоматически.
      if (meter && meterStage && completion.usage) {
        meter.stages[meterStage].in += completion.usage.prompt_tokens || 0;
        meter.stages[meterStage].out += completion.usage.completion_tokens || 0;
      }
      return completion.choices[0].message as any;
    } catch (err: any) {
      lastError = err;
      if (err && typeof err === 'object') err.fcEngine = 'kimi';
      const status = err?.status || err?.response?.status;
      const isRetryable = isRetryableFactCheckError(err);
      if (!isRetryable || attempt === KIMI_MAX_RETRIES) throw err;
      const wait = Math.min(1000 * Math.pow(2, attempt - 1), 16000);
      console.log(`[FactCheckLLM] Attempt ${attempt}/${KIMI_MAX_RETRIES} failed (status=${status}), retrying in ${wait}ms...`);
      await delay(wait);
    }
  }
  throw lastError;
}

export function parseFactCheckResult(raw: any): FactCheckResultV4 | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return null; }
  }
  return raw as FactCheckResultV4;
}

function parseLlmJson(content: string): any | null {
  let raw = (content || '').trim();
  raw = raw.replace(/^```json\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    return JSON.parse(raw);
  } catch {
    const match = raw.match(/\{[\s\S]*\}/);
    if (match) {
      try { return JSON.parse(match[0]); } catch { /* ignore */ }
    }
    return null;
  }
}

// ─── Prompts ────────────────────────────────────────────────────────────────

export const SYSTEM_ANALYSIS = `Ты новостной аналитик. Давай развернутый анализ темы на русском языке. Используй markdown: жирный текст для ключевых фактов, заголовки для структуры. Анализируй контекст, причины, последствия.`;

export const SYSTEM_SOURCES = `Извлеки источники из результатов поиска. Отвечай ТОЛЬКО JSON: {"sources": [{"site": "название", "url": "https://...", "title": "заголовок", "date": "YYYY-MM-DD", "engine": "kimi|yandex_ru|yandex_com|serper_ru|serper_en"}]}. Перечисли ВСЕ источники.`;

export const SYSTEM_ASSESSMENT = `Ты эксперт по медиаграмотности. Оцени текст на основе анализа и источников. JSON: {"credibility_score": 0-100, "credibility_label": "Высокая"|"Средняя"|"Низкая"|"Критическая", "tone": "нейтральная"|"позитивная"|"негативная"|"манипулятивная", "facts_verified": "да"|"частично"|"нет", "has_opinion_bias": true|false, "missing_context": "...", "manipulation_risks": "...", "verdict": "2-3 предложения", "verifiable": true|false}. Поле verifiable: false — если текст не содержит проверяемых фактических утверждений (мнение, вопрос, эмоции), true — если содержит.`;

const WEB_SEARCH_TOOL = { type: 'builtin_function', function: { name: '$web_search' } };

// ─── Pipeline v4 ────────────────────────────────────────────────────────────

function normalizeSource(s: any): SourceV4 {
  const validEngines = ['kimi', 'yandex_ru', 'yandex_com', 'serper_ru', 'serper_en'];
  const engine = validEngines.includes(s?.engine) ? s.engine : undefined;
  return {
    site: String(s?.site || ''),
    url: String(s?.url || ''),
    title: String(s?.title || ''),
    date: String(s?.date || ''),
    engine,
  };
}

function normalizeAssessment(parsed: any): AssessmentV4 {
  const labels = ['Высокая', 'Средняя', 'Низкая', 'Критическая'];
  const tones = ['нейтральная', 'позитивная', 'негативная', 'манипулятивная'];
  const facts = ['да', 'частично', 'нет'];
  const label = labels.includes(parsed?.credibility_label) ? parsed.credibility_label : 'Средняя';
  const score = Math.min(100, Math.max(0, Number(parsed?.credibility_score ?? 50)));

  return {
    credibility_score: score,
    credibility_label: label,
    tone: tones.includes(parsed?.tone) ? parsed.tone : 'нейтральная',
    facts_verified: facts.includes(parsed?.facts_verified) ? parsed.facts_verified : 'частично',
    has_opinion_bias: Boolean(parsed?.has_opinion_bias),
    missing_context: String(parsed?.missing_context || ''),
    manipulation_risks: String(parsed?.manipulation_risks || ''),
    verdict: String(parsed?.verdict || ''),
    // Старые результаты (до TZ_FACTCHECK_PAGE v1.3) поля не имеют → true
    verifiable: parsed?.verifiable === undefined ? true : Boolean(parsed.verifiable),
  };
}

async function step1MultiSearch(
  messages: any[],
  articleText: string,
  titleRu: string,
  titleOriginal: string | null | undefined,
  newsId: string,
  userId: string,
  sessionId: string | null,
  jobId: string | null,
  meter: FactCheckTokenMeter | null,
  engineStatusesOut?: EngineStatus[]
): Promise<{ sources: SearchSource[]; engineStatuses: EngineStatus[] }> {
  emitStage(newsId, userId, 'search', { status: 'searching' });

  const engineStatuses: EngineStatus[] = engineStatusesOut || [];
  let allSources: SearchSource[] = [];

  // ─── Kimi $web_search ───
  emitStage(newsId, userId, 'search', { status: 'kimi_search' });
  const kimiStart = Date.now();
  try {
    const kimiMsg = await kimiChat(messages, [WEB_SEARCH_TOOL], jobId, meter || undefined, 'search');
    messages.push(kimiMsg);

    let kimiSources: SearchSource[] = [];
    if (kimiMsg.tool_calls) {
      for (const tc of kimiMsg.tool_calls) {
        const args = JSON.parse(tc.function.arguments);
        kimiSources = (args.results || []).map((r: any) => ({
          title: String(r.title || ''),
          url: String(r.url || ''),
          snippet: String(r.snippet || ''),
          engine: 'kimi' as const,
        }));

        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          name: tc.function.name,
          content: JSON.stringify(args),
        });
      }
    }

    allSources.push(...kimiSources);
    engineStatuses.push({ engine: 'kimi', status: 'ok', sources: kimiSources.length });
    // ТЗ-207: сработавший tool_calls = один биллируемый вызов $web_search
    if (meter && kimiMsg.tool_calls?.length) meter.webSearchCalls += 1;
    console.log(`[FactCheckPerf] job=${jobId || '-'} stage=engine:kimi durationMs=${Date.now() - kimiStart}${kimiSources.length === 0 ? ' empty=1' : ''}`);
    emitStage(newsId, userId, 'search', { status: 'kimi_done', sources: kimiSources.length });
  } catch (err: any) {
    const message = err instanceof Error ? err.message : String(err);
    engineStatuses.push({ engine: 'kimi', status: 'error', sources: 0, error: message });
    console.log(`[FactCheckPerf] job=${jobId || '-'} stage=engine:kimi durationMs=${Date.now() - kimiStart} error=${message}`);
    emitStage(newsId, userId, 'search', { status: 'kimi_error', error: message });
  }

  // ─── DeepSeek search (ТЗ-217, D3: включается ключом factcheck_deepseek_search) ───
  if (await isFactCheckDeepSeekSearch()) {
    emitStage(newsId, userId, 'search', { status: 'deepseek_search' });
    const deepseekStart = Date.now();
    try {
      const deepseekAdapter = getAdapter('deepseek');
      if (deepseekAdapter?.search && deepseekAdapter.isConfigured()) {
        const dsSources = await deepseekAdapter.search(articleText.slice(0, 400), 10, 'FactCheckDeepSeek');
        allSources.push(...dsSources.map((s) => ({
          title: s.title,
          url: s.url,
          snippet: s.snippet,
          engine: 'deepseek' as const,
        })));
        engineStatuses.push({ engine: 'deepseek', status: 'ok', sources: dsSources.length });
        if (meter) meter.webSearchCalls += 1;
        console.log(`[FactCheckPerf] job=${jobId || '-'} stage=engine:deepseek durationMs=${Date.now() - deepseekStart} sources=${dsSources.length}`);
        emitStage(newsId, userId, 'search', { status: 'deepseek_done', sources: dsSources.length });
      } else {
        engineStatuses.push({ engine: 'deepseek', status: 'error', sources: 0, error: 'not configured' });
        emitStage(newsId, userId, 'search', { status: 'deepseek_error', error: 'not configured' });
      }
    } catch (err: any) {
      const message = err instanceof Error ? err.message : String(err);
      engineStatuses.push({ engine: 'deepseek', status: 'error', sources: 0, error: message });
      console.log(`[FactCheckPerf] job=${jobId || '-'} stage=engine:deepseek durationMs=${Date.now() - deepseekStart} error=${message}`);
      emitStage(newsId, userId, 'search', { status: 'deepseek_error', error: message });
    }
  }

  // ─── Yandex RU ───
  emitStage(newsId, userId, 'search', { status: 'yandex_ru_search' });
  const yandexRuStart = Date.now();
  const yandexRuResult = await yandexSearch(articleText.slice(0, 400), 'SEARCH_TYPE_RU');
  const yandexRuMs = Date.now() - yandexRuStart;

  if (!yandexRuResult.error && yandexRuResult.sources.length > 0) {
    allSources.push(...(yandexRuResult.sources as YandexSource[]));
    engineStatuses.push({ engine: 'yandex_ru', status: 'ok', sources: yandexRuResult.sources.length });
    console.log(`[FactCheckPerf] job=${jobId || '-'} stage=engine:yandexRu durationMs=${yandexRuMs}`);
    emitStage(newsId, userId, 'search', { status: 'yandex_ru_done', sources: yandexRuResult.sources.length });
  } else if (yandexRuResult.error) {
    engineStatuses.push({ engine: 'yandex_ru', status: 'error', sources: 0, error: yandexRuResult.error });
    console.log(`[FactCheckPerf] job=${jobId || '-'} stage=engine:yandexRu durationMs=${yandexRuMs} error=${yandexRuResult.error}`);
    emitStage(newsId, userId, 'search', { status: 'yandex_ru_error', error: yandexRuResult.error });
  } else {
    engineStatuses.push({ engine: 'yandex_ru', status: 'ok', sources: 0 });
    console.log(`[FactCheckPerf] job=${jobId || '-'} stage=engine:yandexRu durationMs=${yandexRuMs} empty=1`);
    emitStage(newsId, userId, 'search', { status: 'yandex_ru_done', sources: 0 });
  }

  // ─── Yandex COM ───
  emitStage(newsId, userId, 'search', { status: 'yandex_com_search' });
  const yandexComStart = Date.now();
  const yandexComResult = await yandexSearch(articleText.slice(0, 400), 'SEARCH_TYPE_COM');
  const yandexComMs = Date.now() - yandexComStart;

  if (!yandexComResult.error && yandexComResult.sources.length > 0) {
    allSources.push(...(yandexComResult.sources as YandexSource[]));
    engineStatuses.push({ engine: 'yandex_com', status: 'ok', sources: yandexComResult.sources.length });
    console.log(`[FactCheckPerf] job=${jobId || '-'} stage=engine:yandexCom durationMs=${yandexComMs}`);
    emitStage(newsId, userId, 'search', { status: 'yandex_com_done', sources: yandexComResult.sources.length });
  } else if (yandexComResult.error) {
    engineStatuses.push({ engine: 'yandex_com', status: 'error', sources: 0, error: yandexComResult.error });
    console.log(`[FactCheckPerf] job=${jobId || '-'} stage=engine:yandexCom durationMs=${yandexComMs} error=${yandexComResult.error}`);
    emitStage(newsId, userId, 'search', { status: 'yandex_com_error', error: yandexComResult.error });
  } else {
    engineStatuses.push({ engine: 'yandex_com', status: 'ok', sources: 0 });
    console.log(`[FactCheckPerf] job=${jobId || '-'} stage=engine:yandexCom durationMs=${yandexComMs} empty=1`);
    emitStage(newsId, userId, 'search', { status: 'yandex_com_done', sources: 0 });
  }

  // ─── Serper RU + EN (Google News) ───
  emitStage(newsId, userId, 'search', { status: 'serper_search' });
  const serperStart = Date.now();
  const { sources: serperSources, engineStatuses: serperStatuses } = await serperSearch(titleRu, titleOriginal);
  const serperMs = Date.now() - serperStart;

  if (serperSources.length > 0) {
    allSources.push(
      ...serperSources.map((s) => ({
        title: s.title,
        url: s.url,
        snippet: [s.snippet, s.date, s.site].filter(Boolean).join(' | '),
        engine: s.engine,
      }))
    );
  }
  for (const es of serperStatuses) {
    engineStatuses.push(es);
    const serperTag = es.engine === 'serper_ru' ? 'serperRu' : 'serperEn';
    console.log(
      `[FactCheckPerf] job=${jobId || '-'} stage=engine:${serperTag} durationMs=${serperMs}` +
      `${es.status === 'error' ? ` error=${es.error}` : es.sources === 0 ? ' empty=1' : ''}`
    );
    const statusKey = es.status === 'ok' && es.sources > 0 ? 'done' : es.status === 'error' ? 'error' : 'done';
    emitStage(newsId, userId, 'search', {
      status: `${es.engine}_${statusKey}`,
      sources: es.sources,
      ...(es.error ? { error: es.error } : {}),
    });
  }

  // ─── Dedup по URL ───
  const seen = new Set<string>();
  const deduped = allSources.filter((s) => {
    if (!s.url || seen.has(s.url)) return false;
    seen.add(s.url);
    return true;
  });

  // ─── Сохраняем + отправляем в context ───
  await updateSessionSafe(sessionId, {
    status: 'search',
    sources_json: JSON.stringify(deduped),
    sources_count: deduped.length,
  });

  emitStage(newsId, userId, 'search', {
    status: 'done',
    sources: deduped.length,
    engines: engineStatuses,
    items: deduped.slice(0, 20),
  });

  if (deduped.length > 0) {
    // Kimi-источники уже в messages через tool response — не дублируем их полностью
    const nonKimi = deduped.filter((s) => s.engine !== 'kimi');
    const kimiSources = deduped.filter((s) => s.engine === 'kimi');
    const contextParts: string[] = [];

    if (kimiSources.length > 0) {
      contextParts.push(`[Kimi] ${kimiSources.length} источников (см. tool response)`);
    }

    const labels: Record<string, string> = {
      yandex_ru: 'Yandex RU',
      yandex_com: 'Yandex COM',
      serper_ru: 'Serper RU',
      serper_en: 'Serper EN',
    };

    for (const seg of ['yandex_ru', 'yandex_com', 'serper_ru', 'serper_en'] as const) {
      const segSources = nonKimi.filter((s) => s.engine === seg);
      if (segSources.length > 0) {
        contextParts.push(
          `[${labels[seg]}] ${segSources.length} источников:\n${segSources
            .map((s, i) => `[${i + 1}] ${s.title}\n${s.url}\n${s.snippet?.slice(0, 200)}`)
            .join('\n\n')}`
        );
      }
    }

    messages.push({
      role: 'user',
      content: `Найденные источники (${deduped.length}):\n${contextParts.join('\n\n')}`,
    });
  }

  return { sources: deduped, engineStatuses };
}

async function step2Analysis(
  messages: any[],
  newsId: string,
  userId: string,
  sessionId: string | null,
  jobId: string | null,
  meter: FactCheckTokenMeter | null
): Promise<string> {
  emitStage(newsId, userId, 'analysis', { status: 'analyzing' });

  const analysisMessages = [
    ...messages,
    { role: 'system', content: SYSTEM_ANALYSIS },
  ];

  const msg = await kimiChat(analysisMessages, undefined, jobId, meter || undefined, 'analysis');
  const analysis = msg.content || '';

  // Делаем анализ доступным для Steps 3-4
  messages.push({ role: 'assistant', content: analysis });

  emitStage(newsId, userId, 'analysis', {
    status: 'done',
    preview: analysis.slice(0, 200),
  });

  await updateSessionSafe(sessionId, {
    status: 'analysis',
    final_reasoning: analysis,
  });

  return analysis;
}

async function step3Sources(
  messages: any[],
  rawSources: SearchSource[],
  newsId: string,
  userId: string,
  sessionId: string | null,
  jobId: string | null,
  meter: FactCheckTokenMeter | null
): Promise<SourceV4[]> {
  emitStage(newsId, userId, 'sources', { status: 'extracting' });

  const sourcesMessages = [
    ...messages,
    { role: 'system', content: SYSTEM_SOURCES },
  ];

  const msg = await kimiChat(sourcesMessages, undefined, jobId, meter || undefined, 'sources');
  const parsed = parseLlmJson(msg.content || '{}');
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.sources)) {
    throw new FactCheckParseError('Некорректный ответ модели: невалидный JSON источников (этап sources)');
  }
  const sources: SourceV4[] = parsed.sources.map(normalizeSource);

  // Восстанавливаем engine по достоверным данным из Step 1 (rawSources)
  // Приоритет: точный URL → домен → оставляем как есть
  const engineByUrl = new Map<string, 'kimi' | 'yandex_ru' | 'yandex_com' | 'serper_ru' | 'serper_en' | 'deepseek'>();
  for (const rs of rawSources) {
    if (rs.url && !engineByUrl.has(rs.url)) {
      engineByUrl.set(rs.url, rs.engine);
    }
  }

  const engineByDomain = new Map<string, 'kimi' | 'yandex_ru' | 'yandex_com' | 'serper_ru' | 'serper_en' | 'deepseek'>();
  for (const rs of rawSources) {
    if (rs.url) {
      try {
        const domain = new URL(rs.url).hostname.replace(/^www\./, '');
        if (!engineByDomain.has(domain)) {
          engineByDomain.set(domain, rs.engine);
        }
      } catch { /* ignore */ }
    }
  }

  for (const s of sources) {
    if (s.url) {
      const byUrl = engineByUrl.get(s.url);
      if (byUrl) {
        s.engine = byUrl;
      } else {
        try {
          const domain = new URL(s.url).hostname.replace(/^www\./, '');
          const byDomain = engineByDomain.get(domain);
          if (byDomain) s.engine = byDomain;
        } catch { /* ignore */ }
      }
    }
  }

  emitStage(newsId, userId, 'sources', {
    status: 'done',
    count: sources.length,
    items: sources,
  });

  await updateSessionSafe(sessionId, {
    status: 'sources',
    sources_json: JSON.stringify(sources),
    sources_count: sources.length,
  });

  return sources;
}

async function step4Assessment(
  messages: any[],
  articleText: string,
  analysis: string,
  sources: SourceV4[],
  newsId: string,
  userId: string,
  sessionId: string | null,
  jobId: string | null,
  meter: FactCheckTokenMeter | null
): Promise<AssessmentV4> {
  emitStage(newsId, userId, 'assessment', { status: 'assessing' });

  const assessmentMessages = [
    ...messages,
    { role: 'system', content: SYSTEM_ASSESSMENT },
    {
      role: 'user',
      content: `Оцени этот текст новости:\n\n---ОРИГИНАЛЬНЫЙ ТЕКСТ---\n${articleText}\n\n---АНАЛИЗ---\n${analysis}\n\n---ИСТОЧНИКИ---\n${sources.map((s) => `[${s.site}] ${s.title} — ${s.url}`).join('\n')}`,
    },
  ];

  const msg = await kimiChat(assessmentMessages, undefined, jobId, meter || undefined, 'assessment');
  const parsed = parseLlmJson(msg.content || '{}');
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new FactCheckParseError('Некорректный ответ модели: невалидный JSON оценки (этап assessment)');
  }
  const assessment = normalizeAssessment(parsed);

  emitStage(newsId, userId, 'assessment', {
    status: 'done',
    ...assessment,
  });

  await updateSessionSafe(sessionId, {
    status: 'assessment',
    final_verdict: assessment.credibility_label,
    final_confidence: assessment.credibility_score,
    final_reasoning: assessment.verdict,
  });

  return assessment;
}

export async function runFactCheckPipelineV4(
  newsId: string,
  userId: string,
  articleText: string,
  titleRu: string,
  titleOriginal: string | null | undefined,
  sessionId: string | null,
  jobId: string | null = null,
  meter: FactCheckTokenMeter | null = null,
  ctx?: FactCheckPipelineContext
): Promise<PipelineV4Result> {
  // ТЗ-206: heartbeat на каждом переходе между этапами — порог
  // recoverStuckJobs измеряет «нет прогресса 20 минут», а не длительность.
  const beat = () => {
    if (jobId) touchJob(jobId).catch(() => {});
  };

  const engineStatuses: EngineStatus[] = ctx ? ctx.engineStatuses : [];
  const setStage = (stage: FactCheckErrorStage) => {
    if (ctx) ctx.stage = stage;
  };

  const messages: any[] = [
    { role: 'system', content: 'Ты помощник, который ищет информацию в интернете и анализирует новости.' },
    { role: 'user', content: `Проанализируй эту тему:\n\n${articleText.slice(0, 8000)}` },
  ];

  setStage('search');
  let stageStart = Date.now();
  const { sources: rawSources } = await step1MultiSearch(
    messages,
    articleText,
    titleRu,
    titleOriginal,
    newsId,
    userId,
    sessionId,
    jobId,
    meter,
    engineStatuses
  );
  console.log(`[FactCheckPerf] job=${jobId || '-'} stage=search durationMs=${Date.now() - stageStart}`);

  setStage('analysis');
  beat();
  stageStart = Date.now();
  const analysis = await step2Analysis(messages, newsId, userId, sessionId, jobId, meter);
  console.log(`[FactCheckPerf] job=${jobId || '-'} stage=analysis durationMs=${Date.now() - stageStart}`);

  setStage('sources');
  beat();
  stageStart = Date.now();
  const sources = await step3Sources(messages, rawSources, newsId, userId, sessionId, jobId, meter);
  console.log(`[FactCheckPerf] job=${jobId || '-'} stage=sources durationMs=${Date.now() - stageStart}`);

  setStage('assessment');
  beat();
  stageStart = Date.now();
  const assessment = await step4Assessment(messages, articleText, analysis, sources, newsId, userId, sessionId, jobId, meter);
  console.log(`[FactCheckPerf] job=${jobId || '-'} stage=assessment durationMs=${Date.now() - stageStart}`);

  return { analysis, sources, assessment, engineStatuses };
}

// ─── Worker ─────────────────────────────────────────────────────────────────

export async function processFactCheckJob(jobId: string): Promise<void> {
  const job = await getFactCheckJob(jobId);
  if (!job) return;

  const news = await getNewsForFactCheck(job.news_id);
  if (!news) {
    await updateJobFailed(jobId, 'Новость не найдена', job.attempts + 1);
    return;
  }

  // ТЗ-205: фолбэк на оригинальные поля — новость ещё может быть не переведена
  // (title_ru/summary_ru NULL); без фолбэка text получался пустым и уходил
  // модели как «Проанализируй эту тему:» с пустой темой.
  const title = (news.title_ru || '').trim() || (news.title_original || '').trim();
  const summary = (news.summary_ru || '').trim() || (news.summary_original || '').trim();
  const text = [title, summary].filter(Boolean).join('\n');

  // Сессия создаётся до проверки кэша: кэш-попадание тоже проверка — она
  // попадает в историю админки с бейджем «кэш» (ТЗ-207) и закрывается сразу.
  const session = await createFactCheckSession(job.news_id, job.user_id);

  // Проверяем, есть ли готовый результат по этой новости (любой пользователь)
  const cachedResult = await query(
    `SELECT fact_check_result FROM news
     WHERE id = $1 AND fact_check_status = 'checked' AND fact_check_result IS NOT NULL`,
    [job.news_id]
  );
  if (cachedResult.rows.length > 0) {
    const existing = parseFactCheckResult(cachedResult.rows[0].fact_check_result);
    if (existing && !existing.error) {
      const factCheckResult: FactCheckResultV4 = {
        ...existing,
        checked_at: new Date().toISOString(),
      };
      await updateJobStatus(jobId, 'done');
      await updateNewsFactCheck(job.news_id, 'checked', factCheckResult);
      // ТЗ-207: закрываем сессию кэш-попадания (LLM не вызывался — токены 0)
      await updateFactCheckSession(session.id, {
        status: 'completed',
        tokens_input: 0,
        tokens_output: 0,
        tokens_breakdown_json: null,
        model: FACT_CHECK_MODEL,
        completed_at: new Date().toISOString(),
      });
      const emitter = getEmitter(job.news_id, job.user_id);
      emitter?.emit('complete');
      sendFactCheckNotifications({ userId: job.user_id, newsId: job.news_id, result: factCheckResult }).catch((err) =>
        console.error('[FactCheckWorker] Cached result notification error:', err)
      );
      console.log(`[FactCheckWorker] Cached result reused for news ${job.news_id}`);
      return;
    }
  }

  // ТЗ-205: гвард пустого текста — корневая защита от «вы не указали тему».
  // Ретраи не нужны: статус возвращается в not_checked, повторный заказ
  // доступен сразу (когда перевод догонит). Уведомления не шлём.
  if (text.replace(/\s+/g, ' ').trim().length < 10) {
    await updateJobFailed(jobId, 'Недостаточно текста новости для проверки (перевод ещё не выполнен)', job.attempts + 1);
    await updateNewsFactCheck(job.news_id, 'not_checked', null);
    const preflightInfo: FactCheckErrorInfo = {
      stage: 'preflight',
      engine: null,
      http_code: null,
      retryable: false,
      category: 'content',
      message: 'Недостаточно текста новости для проверки (перевод ещё не выполнен)',
      engines: [],
    };
    await updateFactCheckSession(session.id, {
      status: 'failed',
      error_message: 'Недостаточно текста новости для проверки (перевод ещё не выполнен)',
      error_json: JSON.stringify(preflightInfo),
      tokens_input: 0,
      tokens_output: 0,
      tokens_breakdown_json: null,
      completed_at: new Date().toISOString(),
    });
    const emitter = getEmitter(job.news_id, job.user_id);
    emitter?.emit('error', 'Недостаточно текста новости для проверки. Попробуйте позже.');
    return;
  }

  // ТЗ-207: метер токенов с разбивкой по этапам (ретраи суммируются в kimiChat)
  const meter = createTokenMeter();
  const ctx: FactCheckPipelineContext = { stage: 'unknown', engineStatuses: [] };

  try {
    const result = await runFactCheckPipelineV4(
      job.news_id,
      job.user_id,
      text,
      title,
      news.title_original,
      session.id,
      jobId,
      meter,
      ctx
    );
    ctx.stage = 'unknown';

    const factCheckResult: FactCheckResultV4 = {
      version: 4,
      ...result,
      engines: result.engineStatuses,
      checked_at: new Date().toISOString(),
      model: FACT_CHECK_MODEL,
      error: null,
    };

    await updateJobStatus(jobId, 'done');
    await updateNewsFactCheck(job.news_id, 'checked', factCheckResult);

    // ТЗ-207: токены биллятся даже при ошибке — в failure-ветке ниже тоже пишем
    const totals = meterTotals(meter);
    await updateFactCheckSession(session.id, {
      status: 'completed',
      final_verdict: result.assessment.credibility_label,
      final_confidence: result.assessment.credibility_score,
      final_reasoning: result.assessment.verdict,
      tokens_input: totals.tokensIn,
      tokens_output: totals.tokensOut,
      tokens_breakdown_json: JSON.stringify(meter.stages),
      model: FACT_CHECK_MODEL,
      completed_at: new Date().toISOString(),
    });
    checkDailyBudgetAlert().catch((err) =>
      console.error('[FactCheckWorker] budget alert check error:', err.message)
    );

    const emitter = getEmitter(job.news_id, job.user_id);
    emitter?.emit('complete');

    sendFactCheckNotifications({ userId: job.user_id, newsId: job.news_id, result: factCheckResult }).catch((err) =>
      console.error('[FactCheckWorker] Notification error:', err)
    );

    console.log('[FactCheckWorker] News fact_check updated to checked (v4)');
  } catch (error: any) {
    const attempts = (job.attempts || 0) + 1;
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[FactCheckWorker] Job ${jobId} failed (attempt ${attempts}):`, message);

    // ТЗ-207: пишем потреблённые токены и при ошибке (ретраи внутри kimiChat
    // уже просуммированы метером) + тот же бюджет-алерт
    const totals = meterTotals(meter);
    // ТЗ-272: сессия получает структурированный error_json и error_message ≤ 500;
    // jobs.error_message и SSE ниже получают исходный message (ТЗ-269 не меняется).
    await updateFactCheckSession(session.id, {
      status: 'failed',
      error_message: message.slice(0, 500),
      error_json: JSON.stringify(buildFactCheckErrorInfo(error, ctx.stage, ctx.engineStatuses)),
      tokens_input: totals.tokensIn,
      tokens_output: totals.tokensOut,
      tokens_breakdown_json: JSON.stringify(meter.stages),
      model: FACT_CHECK_MODEL,
      completed_at: new Date().toISOString(),
    });
    checkDailyBudgetAlert().catch((err) =>
      console.error('[FactCheckWorker] budget alert check error:', err.message)
    );

    const emitter = getEmitter(job.news_id, job.user_id);

    if (attempts < JOB_MAX_ATTEMPTS) {
      // ТЗ-206: нефинальная ошибка — честный статус ретрая: stream жив,
      // фронт показывает «попытка N не удалась, повтор через M сек».
      const retryDelay = RETRY_DELAYS_MS[Math.min(attempts - 1, RETRY_DELAYS_MS.length - 1)];
      await updateJobRetry(jobId, message, attempts, new Date(Date.now() + retryDelay));
      emitter?.emit('retry', { attempt: attempts, delaySec: Math.round(retryDelay / 1000), message });
    } else {
      // Финальная попытка — error один раз, stream закрывается на фронте.
      await updateJobFailed(jobId, message, attempts);
      emitter?.emit('error', message);
      // ТЗ-205/ТЗ-269: кэшированный результат при перепроверке не затираем
      // (createFactCheckJob больше не NULL-ит кэш). Если результат есть —
      // возвращаем 'checked'; если первой проверки результата нет — 'not_checked',
      // чтобы статус 'checked' всегда означал наличие результата.
      await query(
        `UPDATE news
         SET fact_check_status = CASE WHEN fact_check_result IS NOT NULL THEN 'checked' ELSE 'not_checked' END
         WHERE id = $1`,
        [job.news_id]
      );
    }
  }
}

// ─── Cron ───────────────────────────────────────────────────────────────────

// ТЗ-207: дневной бюджет фактчека. Суммы токенов за UTC-сутки; стоимость —
// computeCostUsd, надбавка $web_search: сессия с tokens_input > 0 = 1 вызов.
// Дедупликация PK alert_date: максимум 1 алерт/сутки. DAILY_BUDGET_USD = 0 —
// запрос не выполняется вообще.
async function checkDailyBudgetAlert(): Promise<void> {
  if (DAILY_BUDGET_USD <= 0) return;
  try {
    const dayStart = USE_SQLITE ? "date('now')" : "date_trunc('day', NOW())";
    const intCast = USE_SQLITE ? '' : '::int';
    const floatCast = USE_SQLITE ? '' : '::float';
    const sums = await query(
      `SELECT COUNT(*)${intCast} AS checks,
              COALESCE(SUM(tokens_input), 0)${floatCast} AS tokens_in,
              COALESCE(SUM(tokens_output), 0)${floatCast} AS tokens_out,
              COALESCE(SUM(CASE WHEN tokens_input > 0 THEN 1 ELSE 0 END), 0)${intCast} AS with_llm
       FROM fact_check_sessions
       WHERE started_at >= ${dayStart}`,
      []
    );
    const row = sums.rows[0];
    const costUsd = computeCostUsd(row.tokens_in, row.tokens_out, row.with_llm);
    if (costUsd <= DAILY_BUDGET_USD) return;

    const alertDate = new Date().toISOString().slice(0, 10);
    const inserted = await query(
      USE_SQLITE
        ? `INSERT OR IGNORE INTO fact_check_budget_alerts (alert_date, cost_usd, checks_count, sent_at)
           VALUES ($1, $2, $3, datetime('now'))`
        : `INSERT INTO fact_check_budget_alerts (alert_date, cost_usd, checks_count, sent_at)
           VALUES ($1, $2, $3, NOW())
           ON CONFLICT (alert_date) DO NOTHING`,
      [alertDate, costUsd, row.checks]
    );
    if (parseInt(inserted.rowCount as any, 10) === 0) return; // алерт за сегодня уже был

    console.log(`[FactCheckWorker] Daily budget exceeded: $${costUsd.toFixed(2)} > $${DAILY_BUDGET_USD}`);
    await notifyAdmins('factcheck_budget', {
      spent_usd: Number(costUsd.toFixed(2)),
      budget_usd: DAILY_BUDGET_USD,
      checks_count: row.checks,
      tokens_input: Math.round(row.tokens_in),
      tokens_output: Math.round(row.tokens_out),
    });
  } catch (err: any) {
    console.error('[FactCheckWorker] checkDailyBudgetAlert error:', err.message);
  }
}

let isProcessing = false;

async function processFactCheckQueue(): Promise<void> {
  if (isProcessing) return;
  isProcessing = true;
  try {
    for (let i = 0; i < MAX_CONCURRENT_JOBS; i++) {
      let job: any | null = null;
      let attempts = 0;
      const maxAttempts = 3;
      while (attempts < maxAttempts && job === null) {
        try {
          job = await getNextQueuedJob();
          break;
        } catch (err: any) {
          attempts++;
          if (attempts >= maxAttempts) {
            throw err;
          }
          console.warn(`[FactCheckWorker] getNextQueuedJob failed (attempt ${attempts}/${maxAttempts}): ${err.message?.slice(0, 100)}`);
          await new Promise(r => setTimeout(r, 500));
        }
      }
      if (!job) break;
      console.log(`[FactCheckWorker] Processing job ${job.id} for news ${job.news_id}`);
      await processFactCheckJob(job.id);
    }
  } catch (error) {
    console.error('[FactCheckWorker] Queue processing error:', error);
  } finally {
    isProcessing = false;
  }
}

// ТЗ-205: восстановление зависших проверок при старте процесса.
// Job, захваченный воркером (locked_at) перед крашем/рестартом, вечно блокировал
// бы новость (любой заказ → 409). Порог 20 минут: нормальный pipeline —
// единицы минут, сверху запас; при превышении job вернётся в очередь с
// attempts+1. Плюс возврат новостей in_progress, у которых не осталось
// живых job'ов.
export async function recoverStuckJobs(): Promise<void> {
  const threshold = USE_SQLITE ? "datetime('now', '-20 minutes')" : "NOW() - INTERVAL '20 minutes'";
  const jobsRes = await query(
    `UPDATE fact_check_jobs
     SET status = 'queued', locked_at = NULL, attempts = attempts + 1, updated_at = ${nowSql()}
     WHERE status = 'queued' AND locked_at IS NOT NULL AND locked_at < ${threshold}
     RETURNING id`,
    []
  );
  // ПРАВКА-1: «живой» — любой job в очереди, включая ожидающий ретрая
  // (queued, locked_at = NULL, next_retry_at в будущем): он выполнится,
  // и новость не должна сбрасываться в not_checked при рестарте бэкенда.
  const newsRes = await query(
    `UPDATE news SET fact_check_status = 'not_checked', fact_check_result = NULL
     WHERE fact_check_status = 'in_progress'
       AND id NOT IN (
         SELECT news_id FROM fact_check_jobs
         WHERE status = 'queued'
       )
     RETURNING id`,
    []
  );
  if (jobsRes.rows.length > 0 || newsRes.rows.length > 0) {
    console.log(`[FactCheckWorker] Recovered ${jobsRes.rows.length} stuck jobs, ${newsRes.rows.length} stuck news`);
  }
}

// ТЗ-209 п.4: ежедневная очистка шеринговых ссылок. Retention 360 дней
// ПОСЛЕ expires_at — сам факт истёкшей ссылки хранится год (статистика/аудит).
// SQLite-шим: порог считаем в JS — прямая арифметика с NOW() не работает.
export async function cleanupExpiredShares(): Promise<void> {
  const res = await query(
    USE_SQLITE
      ? `DELETE FROM fact_check_shares WHERE expires_at < ? RETURNING id`
      : `DELETE FROM fact_check_shares WHERE expires_at < NOW() - INTERVAL '360 days' RETURNING id`,
    USE_SQLITE ? [new Date(Date.now() - 360 * 24 * 3600 * 1000).toISOString()] : []
  );
  if (res.rows.length > 0) {
    console.log(`[FactCheckSharesCleanup] deleted=${res.rows.length}`);
  }
}

export function startFactCheckCron(): void {
  console.log('[FactCheckWorker] Starting worker (every 10s)');
  recoverStuckJobs().catch((err) =>
    console.error('[FactCheckWorker] recoverStuckJobs error:', err.message)
  );
  cleanupExpiredShares().catch((err) =>
    console.error('[FactCheckSharesCleanup] error:', err.message)
  );
  // ТЗ-206: восстановление зависших захватов — по таймеру, а не только при boot.
  // Heartbeat обновляет locked_at между этапами, поэтому порог 20 минут
  // срабатывает только на реальное зависание (нет прогресса).
  setInterval(() => {
    recoverStuckJobs().catch((err) =>
      console.error('[FactCheckWorker] recoverStuckJobs error:', err.message)
    );
  }, 5 * 60 * 1000);
  // ТЗ-209 п.4: ежедневная очистка — отдельный таймер, ритм recoverStuckJobs не трогаем.
  // ТЗ-290.5: был setInterval(24ч) — длинные таймеры (>10 мин) в этом окружении
  // не срабатывают (дефект, факт 27.12) → перенесено на диспетчер: ежедневно 03:23 UTC.
  scheduleCronOnDispatcher('23 3 * * *', () => {
    cleanupExpiredShares().catch((err) =>
      console.error('[FactCheckSharesCleanup] error:', err.message)
    );
  }, { name: 'factcheck-shares-cleanup' });
  setTimeout(() => {
    processFactCheckQueue().catch(() => {});
  }, 5000);

  setInterval(() => {
    processFactCheckQueue().catch(() => {});
  }, POLL_INTERVAL_SECONDS * 1000);
}
