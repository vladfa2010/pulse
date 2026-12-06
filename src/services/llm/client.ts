/**
 * =============================================================================
 * PULSE — LLM-клиент: единая точка вызова (ТЗ-217, D1)
 * =============================================================================
 *
 * Все LLM-вызовы бэкенда идут через этот модуль. Клиент работает с адаптерами
 * через интерфейс и НЕ содержит имён провайдеров, if/else «kimi vs deepseek»
 * и хардкода URL. Исключение (D8): getAdapter('kimi') для Files API —
 * жёсткая привязка к id, часть решения D8, не хардкод URL.
 */
import { resolveActiveAdapter, getAdapter, defaultAdapterId } from './registry';
import type { LlmChatOptions, LlmChatResult, SearchSource } from './types';
import { computeCostUsd } from './pricing';
import { recordUsage } from './usage';

/**
 * Вызов LLM через активный адаптер (из рантайм-настройки БД).
 * Лог: [{task}] provider={id} model={model}.
 */
export async function chat(opts: LlmChatOptions): Promise<LlmChatResult> {
  const adapter = await resolveActiveAdapter();
  if (!adapter.isConfigured()) {
    throw new Error(`LLM provider '${adapter.id}' is not configured (missing API key)`);
  }
  const result = await adapter.chat(opts);
  console.log(`[${opts.task}] provider=${result.provider} model=${result.model} in=${result.usage.input} out=${result.usage.output}`);
  // ТЗ-253: fire-and-forget запись usage
  recordUsage({
    provider: result.provider, model: result.model, task: opts.task,
    input: result.usage.input, output: result.usage.output, searchCalls: 0,
    cost: computeCostUsd(result.provider, result.usage.input, result.usage.output, 0),
  }).catch((e) => console.warn(`[LLM] usage write failed: ${e.message}`));
  return result;
}

/**
 * Прямой вызов конкретного адаптера (для админ-теста C1,
 * не зависящего от активного провайдера).
 */
export async function chatAs(adapterId: string, opts: LlmChatOptions): Promise<LlmChatResult> {
  const adapter = getAdapter(adapterId);
  if (!adapter) throw new Error(`Unknown LLM provider id: '${adapterId}'`);
  if (!adapter.isConfigured()) {
    throw new Error(`LLM provider '${adapterId}' is not configured (missing API key)`);
  }
  const result = await adapter.chat(opts);
  console.log(`[${opts.task}] provider=${result.provider} model=${result.model} in=${result.usage.input} out=${result.usage.output}`);
  // ТЗ-253: fire-and-forget запись usage
  recordUsage({
    provider: result.provider, model: result.model, task: opts.task,
    input: result.usage.input, output: result.usage.output, searchCalls: 0,
    cost: computeCostUsd(result.provider, result.usage.input, result.usage.output, 0),
  }).catch((e) => console.warn(`[LLM] usage write failed: ${e.message}`));
  return result;
}

/**
 * Поиск через активный адаптер. Если у адаптера нет search — fallback
 * на дефолтный адаптер (kimi, у него есть $web_search).
 */
export async function webSearch(opts: { query: string; count?: number; task: string }): Promise<SearchSource[]> {
  const adapter = await resolveActiveAdapter();
  const count = opts.count ?? 10;
  let usedAdapter = adapter;
  let sources: SearchSource[];
  if (adapter.search) {
    sources = await adapter.search(opts.query, count, opts.task);
  } else {
    // Fallback на дефолтный адаптер с поиском
    const fallback = getAdapter(defaultAdapterId);
    if (fallback?.search) {
      console.log(`[${opts.task}] provider=${adapter.id} has no search, falling back to '${defaultAdapterId}'`);
      usedAdapter = fallback;
      sources = await fallback.search(opts.query, count, opts.task);
    } else {
      throw new Error(`No search-capable LLM provider available (active: '${adapter.id}')`);
    }
  }
  // ТЗ-253: fire-and-forget запись usage (searchCalls=1, cost=searchUsdPerCall)
  const pricing = usedAdapter.pricing();
  recordUsage({
    provider: usedAdapter.id, model: usedAdapter.defaultModel(), task: opts.task,
    input: 0, output: 0, searchCalls: 1,
    cost: pricing.searchUsdPerCall,
  }).catch((e) => console.warn(`[LLM] usage write failed: ${e.message}`));
  return sources;
}

/**
 * Унифицированная retry-обёртка (D6).
 * Ретраи только на сетевые ошибки, 408, 429, 5xx; 402 — без ретрая.
 * Задержки 1с → 5с → 15с, максимум 3 попытки.
 *
 * Используется ТОЛЬКО для семи вызовов с «да (3)» в реестре 2.1
 * (A1, A3, A5–A9). Вызовы с «нет» — НЕ оборачиваются.
 */
export async function withLlmRetry<T>(fn: () => Promise<T>, label: string): Promise<T> {
  const MAX_RETRIES = 3;
  const DELAYS = [1000, 5000, 15000];
  let lastError: any;

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      return await fn();
    } catch (err: any) {
      lastError = err;
      const status = err?.status || err?.response?.status || err?.statusCode;
      // 402 (нет баланса) — НЕ ретраить (D6)
      if (status === 402) throw err;
      const isRetryable =
        status === 408 ||
        status === 429 ||
        (status >= 500 && status < 600) ||
        err?.code === 'ECONNRESET' ||
        err?.code === 'ETIMEDOUT' ||
        err?.code === 'ECONNREFUSED';
      if (!isRetryable || attempt === MAX_RETRIES) throw err;
      const wait = DELAYS[attempt - 1];
      console.log(`[${label}] Attempt ${attempt}/${MAX_RETRIES} failed (status=${status}), retrying in ${wait}ms...`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  throw lastError;
}
