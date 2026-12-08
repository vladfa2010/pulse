/**
 * =============================================================================
 * PULSE — LLM-адаптер DeepSeek (ТЗ-217)
 * =============================================================================
 *
 * Транспорт — OpenAI SDK с baseURL DeepSeek. Специфика:
 * base URL, ключ, модель deepseek-flash, thinking disabled (формат идентичен
 * Kimi — подтверждено живым вызовом 2026-12-04), search через /v1/tools/search.
 */
import OpenAI from 'openai';
import type { LlmAdapter, LlmChatOptions, LlmChatResult, LlmPricing, SearchSource } from '../types';

const DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY;
const DEEPSEEK_BASE_URL = 'https://api.deepseek.com/v1';
const DEEPSEEK_MODEL = process.env.DEEPSEEK_MODEL || 'deepseek-flash';

let client: OpenAI | null = null;
function getClient(): OpenAI {
  if (!client) {
    if (!DEEPSEEK_API_KEY) throw new Error('DEEPSEEK_API_KEY not configured');
    client = new OpenAI({ apiKey: DEEPSEEK_API_KEY, baseURL: DEEPSEEK_BASE_URL });
  }
  return client;
}

export const deepseekAdapter: LlmAdapter = {
  id: 'deepseek',
  label: 'DeepSeek',

  isConfigured(): boolean {
    return !!DEEPSEEK_API_KEY;
  },

  defaultModel(): string {
    return DEEPSEEK_MODEL;
  },

  availableModels(): string[] {
    return [DEEPSEEK_MODEL, 'deepseek-v4-pro'];
  },

  async chat(opts: LlmChatOptions): Promise<LlmChatResult> {
    const c = getClient();
    const model = opts.modelOverride || DEEPSEEK_MODEL;
    const params: any = {
      model,
      messages: opts.messages as any,
      max_tokens: opts.maxTokens ?? 4096,
    };
    if (opts.temperature !== undefined) params.temperature = opts.temperature;
    if (opts.json) params.response_format = { type: 'json_object' };
    if (opts.thinkingDisabled !== false) params.thinking = { type: 'disabled' };

    let lastError: any;
    // Пустой/whitespace content → один повтор, затем throw (D6)
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const completion = await c.chat.completions.create(params, {
          timeout: opts.timeoutMs ?? 60000,
          maxRetries: opts.maxRetries ?? 2, // ТЗ-265 FA-1: саммари передаёт 0
          signal: opts.signal,
        });
        const choice = completion.choices[0];
        const content = choice?.message?.content ?? '';
        if (content.trim().length === 0) {
          if (attempt === 0) {
            console.log(`[${opts.task}] provider=deepseek empty content, retrying once...`);
            continue;
          }
          throw new Error(`[${opts.task}] provider=deepseek empty content after retry`);
        }
        return {
          content,
          usage: {
            input: completion.usage?.prompt_tokens ?? 0,
            output: completion.usage?.completion_tokens ?? 0,
          },
          provider: 'deepseek',
          model,
        };
      } catch (err: any) {
        lastError = err;
        throw err; // retry на уровне client.withLlmRetry, не здесь
      }
    }
    throw lastError ?? new Error(`[${opts.task}] provider=deepseek unexpected retry exhaustion`);
  },

  /**
   * Поиск через POST /v1/tools/search.
   * До 50 результатов; rerank_score 0–3; фильтр >= 1.5.
   * HTTP 429 → backoff до 3 попыток. Пустой results → [] (не биллится).
   */
  async search(query: string, count: number, task: string): Promise<SearchSource[]> {
    if (!DEEPSEEK_API_KEY) throw new Error('DEEPSEEK_API_KEY not configured');
    const maxResults = Math.min(count, 50);
    let lastError: any;

    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetch(`${DEEPSEEK_BASE_URL}/tools/search`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${DEEPSEEK_API_KEY}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            query,
            count: maxResults,
            need_content: false,
          }),
          signal: AbortSignal.timeout(30000),
        });

        if (res.status === 429) {
          const wait = Math.min(1000 * Math.pow(2, attempt - 1), 8000);
          console.log(`[${task}] provider=deepseek search 429, retry ${attempt}/3 in ${wait}ms`);
          await new Promise((r) => setTimeout(r, wait));
          continue;
        }
        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          throw new Error(`DeepSeek search failed: ${res.status} ${errText}`);
        }

        const data = (await res.json()) as {
          results?: Array<{
            title?: string;
            url?: string;
            summary?: string;
            date?: string;
            rerank_score?: number;
          }>;
        };
        const results = (data.results ?? [])
          .filter((r) => (r.rerank_score ?? 0) >= 1.5)
          .slice(0, maxResults)
          .map((r): SearchSource => ({
            title: r.title ?? '',
            url: r.url ?? '',
            snippet: r.summary ?? '',
            date: r.date ?? null,
            engine: 'deepseek',
          }));
        console.log(`[${task}] provider=deepseek search results=${results.length}`);
        return results;
      } catch (err: any) {
        lastError = err;
        if (attempt < 3 && (err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT' || err.name === 'AbortError')) {
          const wait = Math.min(1000 * Math.pow(2, attempt - 1), 8000);
          await new Promise((r) => setTimeout(r, wait));
          continue;
        }
        throw err;
      }
    }
    throw lastError ?? new Error(`[${task}] provider=deepseek search: all retries exhausted (429)`);
  },

  pricing(): LlmPricing {
    // Peak-тариф deepseek-flash (консервативно; off-peak вдвое дешевле)
    return { inputUsdPerM: 0.30, outputUsdPerM: 1.20, searchUsdPerCall: 0.00075 };
  },
};
