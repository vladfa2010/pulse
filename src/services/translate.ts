import { query } from '../config/db';
import { isGarbageText } from '../utils/translationGuard';
import { chat, withLlmRetry } from './llm/client';
import { listAdapters } from './llm/registry';

// ═══════════════════════════════════════════════════════════════════════════
// Enhanced system prompt for high-quality Russian financial translation
// ═══════════════════════════════════════════════════════════════════════════
export const TRANSLATION_PROMPT = `You are a senior financial news editor translating English headlines into Russian for a premium investment platform PULSE.

STRICT RULES:
1. Use professional business Russian — confident, precise, editorial quality
2. Preserve ALL names, tickers, numbers, dates, percentages, dollar amounts exactly
3. Use Russian financial terminology: "акции" (not "стоки"), "прибыль" (not "профит"), "выручка", "капитализация", "дивиденды", "облигации", "фьючерсы"
4. Short headlines preferred — under 90 characters if possible
5. Active voice, strong verbs, no filler words
6. Adapt idioms to Russian business context, don't translate literally

EXAMPLES:
- "Apple Earnings Beat Expectations, Stock Jumps 5%" → "Apple превзошла прогнозы по прибыли, акции взлетели на 5%"
- "Fed Signals Potential Rate Cuts in September" → "ФРС намекнула на возможное снижение ставок в сентябре"
- "Tesla Shares Plunge After Weak Delivery Numbers" → "Акции Tesla рухнули на фоне слабых данных по поставкам"
- "Oil Prices Hit 6-Month High on Supply Concerns" → "Нефть обновила 6-месячный максимум из-за опасений по поставкам"

Return ONLY a JSON array of translated strings in the SAME ORDER as input. No commentary, no markdown, just JSON array.`;

export async function translateWithKimi(texts: string[], signal?: AbortSignal, maxLen = 300): Promise<string[]> {
  if (!listAdapters().some(a => a.isConfigured())) {
    console.log('[Translate] No LLM provider configured, skipping translation');
    return texts;
  }

  const results: string[] = [];
  // ТЗ-217 (реестр A1): batch 3 заголовка, temperature 0.6, maxTokens 4000, timeout 60с
  const BATCH = 3;

  for (let i = 0; i < texts.length; i += BATCH) {
    const batch = texts.slice(i, i + BATCH);
    const validTexts = batch.filter(t => t && t.length > 2);

    if (validTexts.length === 0) {
      results.push(...batch);
      continue;
    }

    // Формируем нумерованный список для лучшего порядка
    const numberedInput = validTexts.map((t, idx) => `${idx + 1}. ${t}`).join('\n');

    try {
      const result = await withLlmRetry(
        () => chat({
          task: `TranslateBatch${Math.floor(i / BATCH) + 1}`,
          messages: [
            { role: 'system', content: TRANSLATION_PROMPT },
            { role: 'user', content: `Translate these ${validTexts.length} financial news headlines to Russian. Return as JSON array in same order:\n${numberedInput}` },
          ],
          temperature: 0.6,
          maxTokens: 4000,
          timeoutMs: 60000,
          signal,
        }),
        `TranslateBatch${Math.floor(i / BATCH) + 1}`
      );

      let content = result.content;

      // k2.5 may return JSON inside markdown code blocks — extract it
      if (content.includes('```json')) {
        const codeMatch = content.match(/```json\n?([\s\S]*?)```/);
        if (codeMatch) content = codeMatch[1].trim();
      } else if (content.includes('```')) {
        const codeMatch = content.match(/```\n?([\s\S]*?)```/);
        if (codeMatch) content = codeMatch[1].trim();
      }

      // Extract JSON array
      const jsonMatch = content.match(/\[[\s\S]*?\]/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        if (Array.isArray(parsed) && parsed.length === validTexts.length && parsed.every(s => !isGarbageText(s, maxLen))) {
          // Clean up: remove numbering if model added it
          const cleaned = parsed.map((s: string) => s.replace(/^\d+\.\s*/, '').trim());
          let validIdx = 0;
          for (const original of batch) {
            if (original && original.length > 2 && validIdx < cleaned.length) {
              results.push(cleaned[validIdx]);
              validIdx++;
            } else {
              results.push(original);
            }
          }
          console.log(`[Translate] translated ${validTexts.length} texts`);
          continue;
        }
      }

      // Extract JSON object (e.g. {"0": "...", "1": "..."}) — common with response_format: json_object
      // Ключи обязаны быть числовыми: объект-эхо запроса ({"model": ..., "messages": ...})
      // иначе отдаёт позиционно поля тела запроса за перевод (найдено тестом translation-guard-verify).
      try {
        const parsedObj = JSON.parse(content);
        if (parsedObj && typeof parsedObj === 'object' && !Array.isArray(parsedObj)
            && Object.keys(parsedObj).every(k => /^\d+$/.test(k))) {
          const values = Object.values(parsedObj).filter(v => !isGarbageText(v, maxLen)) as string[];
          if (values.length === validTexts.length) {
            const cleaned = values.map((s: string) => s.replace(/^\d+\.\s*/, '').trim());
            let validIdx = 0;
            for (const original of batch) {
              if (original && original.length > 2 && validIdx < cleaned.length) {
                results.push(cleaned[validIdx]);
                validIdx++;
              } else {
                results.push(original);
              }
            }
            console.log(`[Translate] object-parsed ${validTexts.length} texts`);
            continue;
          }
        }
      } catch (parseErr: any) {
        console.warn(`[Translate] object-parse failed: ${parseErr.message?.slice(0, 80)}`);
      }

      // Fallback: try line-by-line parsing
      const lines = content.split('\n').filter((l: string) => l.trim() && !l.trim().startsWith('[') && !l.trim().startsWith(']'));
      if (lines.length === validTexts.length) {
        const cleaned = lines.map((s: string) => s.replace(/^\d+\.\s*["']?|["']?,?\s*$/g, '').trim());
        if (cleaned.some((s: string) => isGarbageText(s, maxLen))) {
          console.log(`[Translate] returned request echo, rejecting batch`);
          results.push(...batch);
          continue;
        }
        let validIdx = 0;
        for (const original of batch) {
          if (original && original.length > 2 && validIdx < cleaned.length) {
            results.push(cleaned[validIdx]);
            validIdx++;
          } else {
            results.push(original);
          }
        }
        console.log(`[Translate] line-parsed ${validTexts.length} texts`);
        continue;
      }

      console.log(`[Translate] parse failed, returning originals`);
      results.push(...batch);

    } catch (err: any) {
      console.error(`[Translate] error: ${err.message?.slice(0, 100)}`);
      results.push(...batch);
    }

    // Delay between batches
    if (i + BATCH < texts.length) {
      await new Promise(r => setTimeout(r, 1000));
    }
  }

  return results;
}

// ═══════════════════════════════════════════════════════════════════════════
// translateBatch — main entry point
// ═══════════════════════════════════════════════════════════════════════════

// maxLen — лимит длины для валидатора isGarbageText: 300 для заголовков (дефолт),
// 2000 для саммари (саммари легитимно длинные; лимит 300 резал бы честные переводы).
export async function translateBatch(texts: string[], signal?: AbortSignal, maxLen = 300): Promise<string[]> {
  // Skip if no LLM provider configured
  if (!listAdapters().some(a => a.isConfigured())) {
    return texts;
  }

  // Filter: only translate EN texts (contain latin chars, no cyrillic)
  const toTranslate: { index: number; text: string }[] = [];
  const results: string[] = [];

  for (let i = 0; i < texts.length; i++) {
    const text = texts[i];
    const hasCyrillic = /[а-яё]/i.test(text);
    const hasLatin = /[a-z]/i.test(text);

    if (hasLatin && !hasCyrillic && text.length > 5) {
      toTranslate.push({ index: i, text });
    } else {
      results[i] = text; // Already Russian or short
    }
  }

  if (toTranslate.length === 0) {
    return texts;
  }

  console.log(`[Translate] ${toTranslate.length} texts need translation`);

  // Translate via LLM
  const textsToTranslate = toTranslate.map(t => t.text);
  const translated = await translateWithKimi(textsToTranslate, signal, maxLen);

  // Map back
  for (let i = 0; i < toTranslate.length; i++) {
    const { index } = toTranslate[i];
    results[index] = translated[i] || texts[index];
  }

  return results;
}
