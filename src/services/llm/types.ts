/**
 * =============================================================================
 * PULSE — LLM-платформа: общие типы и интерфейс адаптера (ТЗ-217)
 * =============================================================================
 *
 * Единый интерфейс для всех текущих и будущих LLM-провайдеров.
 * Провайдер-специфика (base URL, ключ, модели, mapping опций, способ поиска,
 * цены) живёт ТОЛЬКО в файле-адаптере. Клиент, роутинг, админ-таб и
 * pricing-счётчик работают с адаптерами через этот интерфейс и НЕ содержат
 * имён провайдеров, if/else «kimi vs deepseek» и хардкода URL (D1).
 */

export interface LlmChatOptions {
  /** Метка для логов/cron_log ('TagEnrichSearch', 'TranslateBatch1' и т.п.) */
  task: string;
  /** OpenAI-совместимый массив сообщений */
  messages: unknown[];
  /** Строгий JSON-ответ (response_format: json_object) */
  json?: boolean;
  maxTokens?: number;
  temperature?: number;
  /** Default 60000 — мигрируемые вызовы передают 10–180 с (реестр 2.1) */
  timeoutMs?: number;
  /** Default 2 (SDK-дефолт openai). Контур саммари передаёт 0 — retry-политика
   *  «нет» становится истинной (ТЗ-265 FA-1): истинный таймаут 75 с должен
   *  приходить как 500 в фронтовый бюджет, а не молча ретраиться SDK ~226 с. */
  maxRetries?: number;
  /** Default true — parity с текущим поведением kimi-k (thinking: disabled) */
  thinkingDisabled?: boolean;
  /** Напр. FACT_CHECK_MODEL */
  modelOverride?: string;
  /** AbortSignal для graceful shutdown (TZ-20) */
  signal?: AbortSignal;
}

export interface LlmChatResult {
  content: string;
  usage: { input: number; output: number };
  /** id адаптера */
  provider: string;
  /** Фактически использованная модель */
  model: string;
}

/** Нормализованный источник поиска */
export interface SearchSource {
  title: string;
  url: string;
  snippet: string;
  date: string | null;
  engine: string;
}

export interface LlmPricing {
  inputUsdPerM: number;
  outputUsdPerM: number;
  searchUsdPerCall: number;
}

export interface LlmAdapter {
  /** 'kimi' | 'deepseek' | будущие */
  id: string;
  /** Человекочитаемое имя для админ-таба */
  label: string;
  /** Наличие env-ключа */
  isConfigured(): boolean;
  defaultModel(): string;
  /** Для отображения в админ-табе */
  availableModels(): string[];
  chat(opts: LlmChatOptions): Promise<LlmChatResult>;
  /** undefined = поиска нет */
  search?(query: string, count: number, task: string): Promise<SearchSource[]>;
  /** undefined = нет (kimi-only, D8) */
  extractFileText?(fileBase64: string, fileName: string, mime: string): Promise<string>;
  pricing(): LlmPricing;
}
