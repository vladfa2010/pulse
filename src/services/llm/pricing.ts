/**
 * =============================================================================
 * PULSE — LLM-pricing: расчёт стоимости через pricing адаптера (ТЗ-217, D5)
 * =============================================================================
 *
 * Каждый адаптер объявляет свой pricing. Счётчик выбирает pricing активного
 * адаптера. Unknown id → дефолтный адаптер (kimi).
 */
import { getAdapter, defaultAdapterId } from './registry';

/**
 * Расчёт стоимости LLM-вызова (USD).
 * adapterId — id адаптера (из result.provider или явно).
 */
export function computeCostUsd(
  adapterId: string,
  tokensInput: number,
  tokensOutput: number,
  searchCalls: number,
): number {
  const adapter = getAdapter(adapterId) ?? getAdapter(defaultAdapterId)!;
  const p = adapter.pricing();
  return (
    (tokensInput / 1e6) * p.inputUsdPerM +
    (tokensOutput / 1e6) * p.outputUsdPerM +
    searchCalls * p.searchUsdPerCall
  );
}

/**
 * Дневной бюджет фактчека (USD, UTC-сутки). 0 = алерт выключен.
 * Перенесено из config/factCheckPricing.ts.
 */
export const DAILY_BUDGET_USD = 0;
