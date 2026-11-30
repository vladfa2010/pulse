/**
 * =============================================================================
 * PULSE — Нормализация контентных картинок (ТЗ-219: общий код роута
 * /content-image и MD-импорта)
 * =============================================================================
 *
 * Единый пайплайн ТЗ-136: тип по magic bytes (не по Content-Type/data-URI),
 * только jpeg/png/webp; EXIF strip (rotate применяет orientation, метаданные
 * не копируются); guard 50 Мпикс (decompression bomb); сжатие ≤1600px q82 —
 * конспект читают с телефона, оригиналы не храним.
 *
 * Ошибки — ContentImageError со status для HTTP-ответа (роут) или причины
 * broken-статуса (MD-импорт). Поведение роута /content-image не изменилось.
 */

import sharp from 'sharp';
import fileType from 'file-type';

const CONTENT_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);

export class ContentImageError extends Error {
  status: number;
  /** ТЗ-219: машиночитаемая причина для отчётов импорта */
  code: 'unsupported_type' | 'invalid' | 'too_large';
  constructor(status: number, message: string, code: 'unsupported_type' | 'invalid' | 'too_large' = 'invalid') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface NormalizedContentImage {
  buffer: Buffer;
  ext: string; // jpeg | png | webp (по magic bytes)
}

export async function normalizeContentImage(buf: Buffer): Promise<NormalizedContentImage> {
  const ft = await fileType.fromBuffer(buf);
  if (!ft || !CONTENT_IMAGE_MIMES.has(ft.mime)) {
    throw new ContentImageError(415, 'Допустимы только jpg/png/webp', 'unsupported_type');
  }

  try {
    const img = sharp(buf).rotate();
    const meta = await img.metadata();
    const megapixels = (meta.width || 0) * (meta.height || 0) / 1e6;
    if (megapixels > 50) {
      throw new ContentImageError(413, 'Изображение больше 50 Мпикс (decompression bomb)', 'too_large');
    }
    const normalized = await img
      .resize({ width: 1600, withoutEnlargement: true })
      .toFormat(ft.ext === 'png' ? 'png' : ft.ext === 'webp' ? 'webp' : 'jpeg', { quality: 82 })
      .toBuffer();
    return { buffer: normalized, ext: ft.ext };
  } catch (err) {
    if (err instanceof ContentImageError) throw err;
    throw new ContentImageError(415, 'Файл не является корректным изображением');
  }
}
