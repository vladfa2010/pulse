/**
 * =============================================================================
 * PULSE — ТЗ-219: проход 2 импорта MD — обработка base64-картинок
 * =============================================================================
 *
 * Запускается ПОСЛЕ успешной валидации формата (parsed.errors пуст — принцип
 * «всё или ничего»: при 400 в storage ничего не записано). Для каждой
 * извлечённой проходом 1 data-URI (mdCourseImport.ts, плейсхолдеры
 * /media/content/__mdimg_<l>_<n>__):
 *
 *   1. Строгий разбор base64 (Node Buffer.from(data,'base64') молча пропускает
 *      мусор — валидируем алфавитом и round-trip перекодировкой).
 *   2. Нормализация — общий с /content-image пайплайн (magic bytes, EXIF strip,
 *      50 Мпикс, ≤1600px q82) — contentImage.ts.
 *   3. Дедупликация: sha256 нормализованного буфера → детерминированный
 *      /media/content/<hash[:32]>.<ext>; путь существует → duplicate, не пишем.
 *   4. ok → putBuffer + подстановка relPath в text_content вместо плейсхолдера.
 *
 * Битые картинки (broken) не пишутся; их плейсхолдеры вырезает роут при
 * skip_broken=true (removeBrokenImage). В БД data-URI не попадает никогда.
 */

import crypto from 'crypto';
import { normalizeContentImage, ContentImageError } from './contentImage';
import { putBuffer, exists } from '../storage/driver';
import type { MdLessonDraft } from './mdCourseImport';

export interface MdImageReport {
  lesson: string;
  lesson_idx: number; // индекс урока в parsed.lessons — для вырезания битых
  index: number;
  alt: string;
  status: 'ok' | 'duplicate' | 'broken';
  reason?: string;
  media_url?: string;
  size_bytes?: number;
}

const DATA_URI_RE = /^data:([^;,]+);base64,([\s\S]*)$/;
const B64_ALPHABET_RE = /^[A-Za-z0-9+/]*={0,2}$/;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Вырезать плейсхолдер-тег битой картинки из текста урока (skip_broken). */
export function removeBrokenImage(lesson: MdLessonDraft, placeholder: string): void {
  const re = new RegExp(`<img[^>]*src="${escapeRe(placeholder)}"[^>]*>`, 'g');
  lesson.text_content = lesson.text_content
    .replace(re, '')
    .replace(/<p>\s*<\/p>/g, ''); // sanitize оборачивает одиночный img в <p> — пустышку убираем
}

/**
 * Обработать все извлечённые картинки всех уроков. Пишет ok/duplicate в
 * storage (и при dry_run — иначе отчёт о битых невозможен, ТЗ-219 §6.1),
 * подставляет relPath в text_content. Возвращает отчёт по каждой картинке.
 */
export async function processLessonImages(lessons: MdLessonDraft[]): Promise<MdImageReport[]> {
  const reports: MdImageReport[] = [];

  for (let li = 0; li < lessons.length; li++) {
    const lesson = lessons[li];
    for (const img of lesson.images) {
      const base = { lesson: lesson.title, lesson_idx: li, index: img.index, alt: img.alt };

      const m = img.dataUri.match(DATA_URI_RE);
      const b64 = m ? m[2].replace(/\s/g, '') : '';
      // Строгость: алфавит + round-trip (padding-толерантно) — Buffer.from
      // сам по себе мусор не отвергает
      if (!m || !b64 || !B64_ALPHABET_RE.test(b64)) {
        reports.push({ ...base, status: 'broken', reason: 'base64 не декодируется' });
        continue;
      }
      const buf = Buffer.from(b64, 'base64');
      if (buf.toString('base64').replace(/=+$/, '') !== b64.replace(/=+$/, '')) {
        reports.push({ ...base, status: 'broken', reason: 'base64 не декодируется' });
        continue;
      }

      let norm;
      try {
        norm = await normalizeContentImage(buf);
      } catch (err) {
        // ТЗ-219 §4 п.2: «неподдерживаемый формат» — дословно по ТЗ (svg/gif/…)
        const reason = err instanceof ContentImageError
          ? (err.code === 'unsupported_type' ? 'неподдерживаемый формат' : err.message)
          : 'неподдерживаемый формат';
        reports.push({ ...base, status: 'broken', reason });
        continue;
      }

      const hash = crypto.createHash('sha256').update(norm.buffer).digest('hex').slice(0, 32);
      const relPath = `/media/content/${hash}.${norm.ext}`;
      if (await exists(relPath)) {
        reports.push({ ...base, status: 'duplicate', media_url: relPath, size_bytes: norm.buffer.length });
      } else {
        await putBuffer(norm.buffer, 'content', 'img', { relPath });
        reports.push({ ...base, status: 'ok', media_url: relPath, size_bytes: norm.buffer.length });
      }
      // Подстановка реального пути вместо плейсхолдера (уже после sanitize —
      // путь наш, детерминированный, безопасен)
      lesson.text_content = lesson.text_content.split(`src="${img.placeholder}"`).join(`src="${relPath}"`);
    }
  }

  return reports;
}
