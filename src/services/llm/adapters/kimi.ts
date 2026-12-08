/**
 * =============================================================================
 * PULSE — LLM-адаптер Kimi (Moonshot) (ТЗ-217)
 * =============================================================================
 *
 * Транспорт — OpenAI SDK (доказан в factCheck.ts:33-40). Специфика:
 * base URL, ключ, модели, thinking disabled, forced $web_search, Files API.
 */
import OpenAI from 'openai';
import type { LlmAdapter, LlmChatOptions, LlmChatResult, LlmPricing, SearchSource } from '../types';

const KIMI_API_KEY = process.env.KIMI_API_KEY;
const KIMI_BASE_URL = process.env.KIMI_BASE_URL || 'https://api.moonshot.ai/v1';
const KIMI_MODEL = process.env.KIMI_MODEL || 'kimi-k2.6';
const FACT_CHECK_MODEL = process.env.FACT_CHECK_MODEL || 'kimi-k2.6';

// Локальный патч PULSE: клиент создаём только при наличии ключа —
// иначе конструктор OpenAI бросает при загрузке модуля.
let client: OpenAI | null = null;
function getClient(): OpenAI {
  if (!client) {
    if (!KIMI_API_KEY) throw new Error('KIMI_API_KEY not configured');
    client = new OpenAI({ apiKey: KIMI_API_KEY, baseURL: KIMI_BASE_URL });
  }
  return client;
}

export const kimiAdapter: LlmAdapter = {
  id: 'kimi',
  label: 'Kimi (Moonshot)',

  isConfigured(): boolean {
    return !!KIMI_API_KEY;
  },

  defaultModel(): string {
    return KIMI_MODEL;
  },

  availableModels(): string[] {
    return [KIMI_MODEL, FACT_CHECK_MODEL].filter((v, i, a) => a.indexOf(v) === i);
  },

  async chat(opts: LlmChatOptions): Promise<LlmChatResult> {
    const c = getClient();
    const model = opts.modelOverride || KIMI_MODEL;
    const params: any = {
      model,
      messages: opts.messages as any,
      max_tokens: opts.maxTokens ?? 4096,
    };
    if (opts.temperature !== undefined) params.temperature = opts.temperature;
    if (opts.json) params.response_format = { type: 'json_object' };
    if (opts.thinkingDisabled !== false) params.thinking = { type: 'disabled' };

    const completion = await c.chat.completions.create(params, {
      timeout: opts.timeoutMs ?? 60000,
      maxRetries: opts.maxRetries ?? 2, // ТЗ-265 FA-1: parity поведения «0 ретраев» на любом провайдере
      signal: opts.signal,
    });
    const choice = completion.choices[0];
    return {
      content: choice?.message?.content ?? '',
      usage: {
        input: completion.usage?.prompt_tokens ?? 0,
        output: completion.usage?.completion_tokens ?? 0,
      },
      provider: 'kimi',
      model,
    };
  },

  /**
   * Поиск через forced $web_search (builtin_function).
   * Один раунд чата с tools + tool_choice; источники парсятся из
   * tool_calls[0].function.arguments.
   */
  async search(query: string, count: number, task: string): Promise<SearchSource[]> {
    const c = getClient();
    const messages: any[] = [
      { role: 'system', content: 'Найди актуальную информацию по запросу. Верни результаты поиска.' },
      { role: 'user', content: query },
    ];
    const completion = await c.chat.completions.create({
      model: KIMI_MODEL,
      messages,
      max_tokens: 2000,
      thinking: { type: 'disabled' },
      tools: [{ type: 'builtin_function', function: { name: '$web_search' } }],
      tool_choice: { type: 'builtin_function', function: { name: '$web_search' } },
    } as any, { timeout: 30000 });

    const toolCalls = (completion.choices[0]?.message?.tool_calls || []) as any[];
    const sources: SearchSource[] = [];
    for (const tc of toolCalls) {
      if (tc.function?.name === '$web_search') {
        try {
          const args = typeof tc.function.arguments === 'string'
            ? JSON.parse(tc.function.arguments)
            : tc.function.arguments;
          const results = args?.results ?? args?.search_results ?? [];
          for (const r of results.slice(0, count)) {
            sources.push({
              title: r.title ?? '',
              url: r.url ?? '',
              snippet: r.snippet ?? r.summary ?? r.content ?? '',
              date: r.date ?? null,
              engine: 'kimi',
            });
          }
        } catch {
          // Непарсимые аргументы — пропускаем
        }
      }
    }
    console.log(`[${task}] provider=kimi search results=${sources.length}`);
    return sources;
  },

  /**
   * Kimi Files API — извлечение текста из base64-файла (D8: kimi-only).
   * POST {baseURL}/files purpose=file-extract → GET {baseURL}/files/{id}/content.
   */
  async extractFileText(fileBase64: string, fileName: string, mime: string): Promise<string> {
    if (!KIMI_API_KEY) throw new Error('KIMI_API_KEY not configured');
    const buffer = Buffer.from(fileBase64, 'base64');
    const formData = new FormData();
    formData.append('purpose', 'file-extract');
    formData.append('file', new Blob([buffer], { type: mime }), fileName);

    const uploadRes = await fetch(`${KIMI_BASE_URL}/files`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${KIMI_API_KEY}` },
      body: formData,
      signal: AbortSignal.timeout(120000),
    });
    if (!uploadRes.ok) {
      const errText = await uploadRes.text().catch(() => '');
      throw new Error(`Kimi Files upload failed: ${uploadRes.status} ${errText}`);
    }
    const uploadData = (await uploadRes.json()) as { id?: string };
    if (!uploadData.id) throw new Error('Kimi Files upload: no file id in response');

    const contentRes = await fetch(`${KIMI_BASE_URL}/files/${uploadData.id}/content`, {
      headers: { Authorization: `Bearer ${KIMI_API_KEY}` },
      signal: AbortSignal.timeout(120000),
    });
    if (!contentRes.ok) {
      throw new Error(`Kimi Files content failed: ${contentRes.status}`);
    }
    const contentData = (await contentRes.json()) as { content?: string };
    const text = contentData.content ?? '';
    if (text.length < 100) throw new Error('Извлечённый текст слишком короткий (< 100 символов)');
    return text;
  },

  pricing(): LlmPricing {
    // ТЗ-207: тарифы kimi-k2.6 (platform.kimi.com/docs/pricing/chat)
    return { inputUsdPerM: 0.95, outputUsdPerM: 4.0, searchUsdPerCall: 0.005 };
  },
};
