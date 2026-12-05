/**
 * =============================================================================
 * PULSE — Voice-адаптер MiniMax (ТЗ-217, D7)
 * =============================================================================
 *
 * Обёртка над СУЩЕСТВУЮЩИМИ константами и env — импорт, не копия.
 * Сами вызовы TTS и подкаст-чата в адаптер НЕ мигрируются (фасад для таба).
 */
import type { VoiceAdapter } from '../types';

const MINIMAX_API_KEY = process.env.MINIMAX_API_KEY;
const MINIMAX_TTS_MODEL = process.env.MINIMAX_TTS_MODEL || 'speech-2.8-hd';
const MINIMAX_CHAT_MODEL = process.env.MINIMAX_CHAT_MODEL || null;

export const minimaxAdapter: VoiceAdapter = {
  id: 'minimax',
  label: 'MiniMax',

  isConfigured(): boolean {
    return !!MINIMAX_API_KEY;
  },

  ttsModel(): string {
    return MINIMAX_TTS_MODEL;
  },

  chatModel(): string | null {
    return MINIMAX_CHAT_MODEL;
  },

  hasChat(): boolean {
    return !!MINIMAX_CHAT_MODEL;
  },
};
