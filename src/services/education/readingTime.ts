// ТЗ-243: автодлительность чтения. Темп — нижняя граница диапазона
// для русского учебного текста (180 слов/мин; взрослый 180–220, учебный — медленнее).
// Слово = последовательность букв/цифр любого алфавита (U+ с флагом u —
// \w НЕ подходит: он ASCII-only и «съест» кириллицу, см. урок ТЗ-163:
// на «санкции трампа» \w даёт 0 слов, [\p{L}\p{N}]+/gu — 2).
const WORD_RE = /[\p{L}\p{N}]+/gu;
const WPM = 180;

export function computeReadingMinutes(html: string): number {
  const plain = html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ')  // содержимое script/style не текст
    .replace(/<[^>]*>/g, ' ')                                 // теги
    .replace(/&[a-zA-Z#][a-zA-Z0-9]*;/g, ' ');                // HTML-сущности (&nbsp; &amp; …)
  const words = (plain.match(WORD_RE) || []).length;
  return Math.max(1, Math.ceil(words / WPM));
}
