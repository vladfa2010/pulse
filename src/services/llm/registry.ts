/**
 * =============================================================================
 * PULSE — LLM-реестр адаптеров (ТЗ-217, D1)
 * =============================================================================
 *
 * Добавление провайдера = новый файл в adapters/ + строка в массиве ADAPTERS.
 * Всё остальное (клиент, роуты, админ-таб, pricing) менять не нужно.
 */
import type { LlmAdapter } from './types';
import { kimiAdapter } from './adapters/kimi';
import { deepseekAdapter } from './adapters/deepseek';
import { getActiveProviderId } from './settings';

const ADAPTERS: LlmAdapter[] = [kimiAdapter, deepseekAdapter];

export const defaultAdapterId = 'kimi';

export function listAdapters(): LlmAdapter[] {
  return ADAPTERS;
}

export function getAdapter(id: string): LlmAdapter | undefined {
  return ADAPTERS.find((a) => a.id === id);
}

/**
 * Активный адаптер из рантайм-настройки (БД).
 * Fail-closed: id не найден в реестре или таблица пуста → kimi.
 */
export async function resolveActiveAdapter(): Promise<LlmAdapter> {
  const id = await getActiveProviderId();
  const adapter = getAdapter(id);
  if (!adapter) {
    console.warn(`[LLM] Unknown provider id '${id}' in settings, falling back to '${defaultAdapterId}'`);
    return getAdapter(defaultAdapterId)!;
  }
  return adapter;
}
