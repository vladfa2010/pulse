/**
 * =============================================================================
 * PULSE — Учёт LLM-токенов и стоимости (ТЗ-253)
 * =============================================================================
 *
 * Fire-and-forget запись usage после каждого LLM-вызова.
 * Ошибка записи — только лог, пайплайн не падает.
 */
import { query } from '../../config/db';

const USE_SQLITE = process.env.USE_SQLITE === 'true';

export interface UsageRecord {
  provider: string;
  model: string;
  task: string;
  input: number;
  output: number;
  searchCalls: number;
  cost: number;
}

/** Запись usage в llm_usage. Fire-and-forget — не блокирует пайплайн. */
export async function recordUsage(rec: UsageRecord): Promise<void> {
  const now = USE_SQLITE ? "datetime('now')" : 'NOW()';
  if (USE_SQLITE) {
    await query(
      `INSERT INTO llm_usage (provider, model, task, input_tokens, output_tokens, search_calls, cost_usd, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ${now})`,
      [rec.provider, rec.model, rec.task, rec.input, rec.output, rec.searchCalls, rec.cost],
    );
  } else {
    await query(
      `INSERT INTO llm_usage (provider, model, task, input_tokens, output_tokens, search_calls, cost_usd, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, ${now})`,
      [rec.provider, rec.model, rec.task, rec.input, rec.output, rec.searchCalls, rec.cost],
    );
  }
}

/** Нормализация task-лейблов для агрегации (ТЗ-253: маппинг в коде, не в SQL). */
export function normalizeTask(task: string): string {
  // TranslateBatch3 → TranslateBatch
  if (/^TranslateBatch\d+$/.test(task)) return 'TranslateBatch';
  // Чанки без суффиксов → короткие имена
  if (task === 'SentimentBatchChunk') return 'Sentiment';
  if (task === 'TagImpactBatchChunk') return 'TagImpact';
  if (task === 'UnifiedBatchChunk') return 'Unified';
  if (task === 'SmartTagsBatch') return 'SmartTags';
  // TagEnrichSearch / TagEnrichFinal — отдельными строками
  return task;
}
