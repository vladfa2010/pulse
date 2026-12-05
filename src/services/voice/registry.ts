/**
 * =============================================================================
 * PULSE — Voice-реестр адаптеров (ТЗ-217, D7)
 * =============================================================================
 *
 * Зеркалит LLM-паттерн. В v1 MiniMax — единственный голосовой провайдер:
 * выбора нет (selectable: false), рантайм-флаг не вводим.
 */
import type { VoiceAdapter } from './types';
import { minimaxAdapter } from './adapters/minimax';

const VOICE_ADAPTERS: VoiceAdapter[] = [minimaxAdapter];

export const defaultVoiceAdapterId = 'minimax';

export function listVoiceAdapters(): VoiceAdapter[] {
  return VOICE_ADAPTERS;
}

export function getVoiceAdapter(id: string): VoiceAdapter | undefined {
  return VOICE_ADAPTERS.find((a) => a.id === id);
}

/** В v1 всегда дефолтный адаптер (выбора нет). */
export function resolveVoiceAdapter(): VoiceAdapter {
  return getVoiceAdapter(defaultVoiceAdapterId)!;
}
