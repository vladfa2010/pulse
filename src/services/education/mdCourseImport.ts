/**
 * =============================================================================
 * PULSE — LMS «Образование»: парсер импорта курса из Markdown (ТЗ-159 v3)
 * =============================================================================
 *
 * Один .md-файл = пакет уроков одного курса. Разделитель уроков — `# ` (H1),
 * настройки урока — плоский frontmatter `--- … ---` сразу после H1,
 * CTA-кнопки — директива `:::button`, тест — блок `:::test … :::` (ТЗ-159 v2).
 * Текст до первого H1 — описание курса: при импорте заменяет
 * courses.description (ТЗ-159 v3, пустая преамбула = не трогаем).
 *
 * Модуль чистый: никаких запросов к БД и express — тестируется без HTTP.
 * Контент проходит тот же sanitizeLessonHtml, кнопки — тот же
 * validateLessonButtons, что и ручной ввод (ТЗ-159 решение 5).
 *
 * Идемпотентность импорта (ключ `md-import:<sha256>:<i>`) — на уровне
 * эндпоинта (adminEducation.ts), здесь только разбор текста.
 */

import MarkdownIt from 'markdown-it';
import { parse as parseYaml } from 'yaml';
import { sanitizeLessonHtml } from './contentHtml';
import { isAllowedEmbedUrl, normalizeEmbedUrl } from './embedUrl';
import { validateLessonButtons } from './lessonButtons';
import type { LessonButton } from './lessonButtons';
import { computeReadingMinutes } from './readingTime';

export interface MdTestQuestion {
  q: string;
  options: string[];
  correct: number;
}

export interface MdTestDraft {
  pass_score: number;            // default 70
  is_blocking: boolean;          // default false
  questions: MdTestQuestion[];
}

export interface MdImageDraft {
  index: number;       // порядковый номер в уроке (1-based)
  alt: string;         // из alt-тега (информативно; sanitize alt не хранит)
  dataUri: string;     // сырая data-URI строка — декодируется во 2-м проходе (ТЗ-219)
  placeholder: string; // /media/content/__mdimg_<lesson>_<n>__ — стоит в text_content
}

export interface MdTodoItemDraft {
  text: string;          // ≤120 символов
  deadline_days: number; // 1..365, от момента прохождения урока студентом
}

export interface MdLessonDraft {
  title: string;                 // из H1, trim, 1..255
  text_content: string;          // HTML, УЖЕ прогнанный через sanitizeLessonHtml
  video_embed_url: string | null;
  duration_min: number | null;
  duration_manual: number;       // ТЗ-243: 0 = авто, 1 = ручное
  is_free_preview: boolean;
  unlock_after_days: number;
  buttons: LessonButton[];       // 0–3, после validateLessonButtons
  test: MdTestDraft | null;
  todo: MdTodoItemDraft[] | null; // ТЗ-251: блок дел из :::todo; null = нет блока
  images: MdImageDraft[];        // ТЗ-219: извлечённые base64-картинки (проход 1)
}

export interface MdParseResult {
  course_description: string | null;  // HTML после sanitizeLessonHtml; null = не трогать
  lessons: MdLessonDraft[];
  warnings: string[];            // «Урок "…": картинка с внешним URL вырезана»
  errors: string[];              // непусто → импорт запрещён (400)
}

const MAX_LESSONS = 100;
const TITLE_MAX = 255;

const md = new MarkdownIt({ html: true, linkify: false, breaks: false });

// ТЗ-219: штатный validateLink markdown-it пропускает data: только для
// gif/png/jpeg/webp — data:image/svg+xml оставался сырым текстом в уроке
// вместо broken-отчёта (критерий 5). Пропускаем ВСЕ data:image/* до extract
// (формат решит проход 2: svg/gif → broken «неподдерживаемый формат»);
// прочие протоколы — штатная валидация (javascript: и пр. блокируются).
const defaultValidateLink = md.validateLink.bind(md);
md.validateLink = (url: string) =>
  /^data:image\//i.test(url) ? true : defaultValidateLink(url);

// ТЗ-159 Задача 6: одиночный \n ВНУТРИ абзаца → <br> (контракт ТЗ-108: перенос
// строки = <br>). НЕ через markdown-it breaks:true — иначе <br> получат и
// списки/заголовки («кирпичи» ТЗ-156); преобразуем только внутри <p>.
function renderMd(src: string): string {
  return md
    .render(src)
    .replace(/<p>((?:(?!<\/p>)[\s\S])*)<\/p>/g, (_m, inner: string) => `<p>${inner.replace(/\n/g, '<br>')}</p>`);
}

// Общий key=value-парсер атрибутов директив (chart/button/test) — копипаста
// запрещена (ТЗ-159 v2 п.5): label="…" url=… color=… и т.п.
function parseAttrs(rest: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /(\w+)=("([^"]*)"|(\S+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(rest)) !== null) {
    attrs[m[1]] = m[3] !== undefined ? m[3] : m[4];
  }
  return attrs;
}

// ТЗ-219 (проход 1, двухпроходная схема v3): <img src="data:…"> в отрендеренном
// HTML заменяется на стабильный плейсхолдер /media/content/__mdimg_<salt>_<l>_<n>__
// (проходит sanitize — он проверяет только startsWith('/media/')), а сырые
// data-URI уезжают в результат. Декодирование/sharp/storage — во 2-м проходе
// (mdImportImages.ts) ПОСЛЕ валидации формата: parsed.errors → 400, и в storage
// при этом не записано ничего (критерий 6 — по построению).
// Синхронно: parseCourseMd остаётся чистым синхронным парсером.
// Ревью ТЗ-219: salt на вызов — юзерский текст с «__mdimg_…» не пересечётся
// с нашими плейсхолдерами (подстановка путей идёт по точному совпадению);
// src в одинарных кавычках (сырой html) — тоже извлекаем.
const DATA_IMG_RE = /<img\b[^>]*\bsrc=(["'])(data:[^"']*)\1[^>]*>/gi;

function extractDataUriImages(html: string, lessonIdx: number, salt: string): { html: string; images: MdImageDraft[] } {
  const images: MdImageDraft[] = [];
  const out = html.replace(DATA_IMG_RE, (_tag, _q: string, dataUri: string) => {
    const index = images.length + 1;
    const tag = _tag;
    const altM = tag.match(/\balt="([^"]*)"/i);
    const placeholder = `/media/content/__mdimg_${salt}_${lessonIdx}_${index}__`;
    images.push({ index, alt: altM ? altM[1] : '', dataUri, placeholder });
    return `<img src="${placeholder}">`;
  });
  return { html: out, images };
}

// Ревью ТЗ-219 (миноры 4/5): img без src (sanitize снял внешний URL/непонятный
// data:) и опустевшие после этого <p> — мусор в тексте урока/описания; чистим.
function stripSrclessImages(html: string): string {
  return html
    .replace(/<img(?![^>]*\ssrc=)[^>]*>/g, '')
    .replace(/<p>\s*<\/p>/g, '');
}

// Строго построчно: H1 с пробелом — разделитель; `#` без пробела — не заголовок;
// строки ``` включают/выключают fence (H1 внутри fence — текст кода, не разделитель).
function splitByH1(lines: string[]): { title: string; bodyLines: string[] }[] {
  const sections: { title: string; bodyLines: string[] }[] = [];
  let inFence = false;
  let current: { title: string; bodyLines: string[] } | null = null;
  for (const line of lines) {
    if (line.startsWith('```')) inFence = !inFence;
    if (!inFence && line.startsWith('# ')) {
      current = { title: line.slice(2).trim(), bodyLines: [] };
      sections.push(current);
    } else if (current) {
      current.bodyLines.push(line);
    }
  }
  return sections;
}

// :::chart ticker=X exchange=Y [name=".."] [tf=..] [range=..] [width=..%]
// → <div class="chart-block" data-…></div>. Без обязательных ticker/exchange —
// не подставляем div, warning; финальную валидацию всё равно делает
// sanitizeLessonHtml (transformTags div в contentHtml.ts).
function replaceChartDirectives(body: string, warn: (msg: string) => void): string {
  return body
    .split('\n')
    .map((line) => {
      if (!line.trimStart().startsWith(':::chart')) return line;
      const attrs = parseAttrs(line.trim().slice(':::chart'.length));
      const ticker = (attrs.ticker || '').trim();
      const exchange = (attrs.exchange || '').trim();
      if (!ticker || !exchange) {
        warn('строка :::chart без обязательных ticker/exchange — пропущена');
        return '';
      }
      const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
      const parts = [
        'class="chart-block"',
        `data-ticker="${esc(ticker)}"`,
        `data-exchange="${esc(exchange)}"`,
      ];
      if (attrs.name) parts.push(`data-name="${esc(attrs.name.trim())}"`);
      if (attrs.tf) parts.push(`data-tf="${esc(attrs.tf.trim().toLowerCase())}"`);
      if (attrs.range) parts.push(`data-range="${esc(attrs.range.trim().toUpperCase())}"`);
      if (attrs.width) parts.push(`data-width="${esc(attrs.width.trim())}"`);
      return `<div ${parts.join(' ')}></div>`;
    })
    .join('\n');
}

// Директивы тела урока (ТЗ-159 v2 п.5): `:::button` (однострочная) и
// `:::test … :::` (блок до строки `:::`). Строки директив удаляются из текста;
// неизвестные `:::` — warning, строка остаётся. Ошибки копятся в errors —
// «всё или ничего» решает эндпоинт по итоговому массиву.
// ТЗ-251: блок дел `:::todo … :::` — до 20 строк `- текст | срок_в_днях`.
const TODO_MAX_ITEMS = 20;
const TODO_TEXT_MAX = 120;

function parseTodoBlock(
  blockLines: string[],
  label: string,
  errors: string[],
): MdTodoItemDraft[] | null {
  const pushErr = (msg: string) => errors.push(`Урок "${label}": ${msg}`);
  const items: MdTodoItemDraft[] = [];
  let bad = false;
  for (const bl of blockLines) {
    const t = bl.trim();
    if (!t) continue; // пустые строки игнорируются
    const sep = t.lastIndexOf('|');
    if (!t.startsWith('- ') || sep === -1) {
      pushErr(`непонятная строка в блоке :::todo: "${t.slice(0, 60)}" (ожидается "- текст | срок в днях")`);
      bad = true;
      continue;
    }
    const text = t.slice(2, sep).trim();
    const daysRaw = t.slice(sep + 1).trim();
    if (!text) {
      pushErr('в блоке :::todo пустой текст дела');
      bad = true;
      continue;
    }
    if (text.length > TODO_TEXT_MAX) {
      pushErr(`текст дела — не длиннее ${TODO_TEXT_MAX} символов`);
      bad = true;
    }
    if (!/^\d+$/.test(daysRaw)) {
      pushErr(`срок дела "${daysRaw}" — целое число дней 1..365`);
      bad = true;
      continue;
    }
    const days = parseInt(daysRaw, 10);
    if (days < 1 || days > 365) {
      pushErr('срок дела — целое число дней 1..365');
      bad = true;
      continue;
    }
    items.push({ text, deadline_days: days });
  }
  if (items.length === 0 && !bad) pushErr('в блоке :::todo нет дел');
  if (items.length > TODO_MAX_ITEMS) {
    pushErr(`в блоке :::todo дел больше ${TODO_MAX_ITEMS}`);
    bad = true;
  }
  return bad ? null : items;
}

function extractBodyDirectives(
  bodyLines: string[],
  label: string,
  errors: string[],
  warnings: string[],
): { restLines: string[]; buttons: LessonButton[]; test: MdTestDraft | null; todo: MdTodoItemDraft[] | null } {
  const restLines: string[] = [];
  const rawButtons: Record<string, string>[] = [];
  let test: MdTestDraft | null = null;
  let testSeen = false;
  let todo: MdTodoItemDraft[] | null = null;
  let todoSeen = false;

  const pushErr = (msg: string) => errors.push(`Урок "${label}": ${msg}`);

  let i = 0;
  while (i < bodyLines.length) {
    const trimmed = bodyLines[i].trim();

    if (trimmed.startsWith(':::button')) {
      rawButtons.push(parseAttrs(trimmed.slice(':::button'.length)));
      i++;
      continue;
    }

    if (trimmed.startsWith(':::test')) {
      // Второй блок в уроке — ошибка, но блок всё равно съедаем до закрывающего
      // ::: (иначе он уйдёт в текст как «неизвестная директива»).
      if (testSeen) pushErr('второй блок :::test в уроке');
      testSeen = true;

      const attrs = parseAttrs(trimmed.slice(':::test'.length));
      let passScore = 70;
      let isBlocking = false;
      if (attrs.pass !== undefined && attrs.pass.trim() !== '') {
        const v = attrs.pass.trim();
        if (!/^\d+$/.test(v) || parseInt(v, 10) < 1 || parseInt(v, 10) > 100) {
          pushErr('pass — целое число 1..100');
        } else {
          passScore = parseInt(v, 10);
        }
      }
      if (attrs.blocking !== undefined && attrs.blocking.trim() !== '') {
        const v = attrs.blocking.trim().toLowerCase();
        if (v !== 'true' && v !== 'false') pushErr('blocking — только true или false');
        else isBlocking = v === 'true';
      }

      const blockLines: string[] = [];
      let closed = false;
      let j = i + 1;
      for (; j < bodyLines.length; j++) {
        if (bodyLines[j].trim() === ':::') { closed = true; break; }
        blockLines.push(bodyLines[j]);
      }
      if (!closed) pushErr('незакрытый блок :::test');
      i = closed ? j + 1 : bodyLines.length;

      const questions: MdTestQuestion[] = [];
      let cur: MdTestQuestion | null = null;
      let bad = false;
      for (const bl of blockLines) {
        const t = bl.trim();
        if (!t) continue; // пустые строки игнорируются
        if (t.startsWith('?')) {
          cur = { q: t.slice(1).trim(), options: [], correct: -1 };
          questions.push(cur);
          continue;
        }
        const opt = t.match(/^- \(( |x|X)\)\s?(.*)$/);
        if (opt) {
          if (!cur) {
            pushErr('вариант вне вопроса в блоке :::test');
            bad = true;
            continue;
          }
          if (opt[1].toLowerCase() === 'x') {
            if (cur.correct !== -1) {
              pushErr('у вопроса должен быть ровно один правильный ответ');
              bad = true;
            } else {
              cur.correct = cur.options.length;
            }
          }
          cur.options.push(opt[2].trim());
          continue;
        }
        pushErr(`непонятная строка в блоке :::test: "${t.slice(0, 60)}"`);
        bad = true;
      }

      if (closed && !bad && test === null) {
        const errsBefore = errors.length;
        if (questions.length < 1 || questions.length > 20) pushErr('тест — от 1 до 20 вопросов');
        for (const q of questions) {
          if (!q.q) pushErr('у вопроса должен быть текст (? …)');
          if (q.options.length < 2 || q.options.length > 6) pushErr('у вопроса должно быть 2–6 вариантов');
          if (q.correct === -1) pushErr('у вопроса должен быть ровно один правильный ответ');
        }
        if (errors.length === errsBefore) {
          test = { pass_score: passScore, is_blocking: isBlocking, questions };
        }
      }
      continue;
    }

    if (trimmed.startsWith(':::todo')) {
      // Второй блок в уроке — ошибка, но блок всё равно съедаем до закрывающего
      // ::: (иначе он уйдёт в текст как «неизвестная директива»).
      if (todoSeen) pushErr('второй блок :::todo в уроке');
      todoSeen = true;

      const blockLines: string[] = [];
      let closed = false;
      let j = i + 1;
      for (; j < bodyLines.length; j++) {
        if (bodyLines[j].trim() === ':::') { closed = true; break; }
        blockLines.push(bodyLines[j]);
      }
      if (!closed) pushErr('незакрытый блок :::todo');
      i = closed ? j + 1 : bodyLines.length;

      if (closed && todo === null) {
        const errsBefore = errors.length;
        const items = parseTodoBlock(blockLines, label, errors);
        if (items && errors.length === errsBefore) todo = items;
      }
      continue;
    }

    if (trimmed.startsWith(':::') && !trimmed.startsWith(':::chart')) {
      const name = trimmed.slice(3).split(/\s/)[0];
      warnings.push(`Урок "${label}": неизвестная директива ":::${name}" — оставлена текстом`);
    }
    restLines.push(bodyLines[i]);
    i++;
  }

  let buttons: LessonButton[] = [];
  if (rawButtons.length > 0) {
    const validated = validateLessonButtons(rawButtons);
    if ('error' in validated) pushErr(validated.error);
    else buttons = validated;
  }
  return { restLines, buttons, test, todo };
}

// Парсинг frontmatter ТОЛЬКО как плоских строк (schema 'failsafe': никаких
// автоматических типов в логику не протаскиваем — валидируем вручную).
// Возвращает настройки и остаток тела (строки после закрывающего '---').
function parseFrontmatter(
  bodyLines: string[],
  label: string,
  errors: string[],
  warnings: string[],
): { restLines: string[]; isFree: boolean; videoUrl: string | null; durationMin: number | null; unlockDays: number } {
  const out = { restLines: bodyLines, isFree: false, videoUrl: null as string | null, durationMin: null as number | null, unlockDays: 0 };

  let start = -1;
  for (let i = 0; i < bodyLines.length; i++) {
    if (bodyLines[i].trim() === '') continue;
    if (bodyLines[i].trim() === '---') start = i;
    break;
  }
  if (start === -1) return out;

  let end = -1;
  for (let i = start + 1; i < bodyLines.length; i++) {
    if (bodyLines[i].trim() === '---') { end = i; break; }
  }
  if (end === -1) {
    errors.push(`Урок "${label}": незакрытый блок настроек ---`);
    return out;
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(bodyLines.slice(start + 1, end).join('\n'), { schema: 'failsafe' });
  } catch (e: any) {
    errors.push(`Урок "${label}": ошибка разбора настроек — ${e?.message || e}`);
    return out;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    errors.push(`Урок "${label}": настройки --- должны быть списком ключей key: value`);
    return out;
  }

  for (const [key, raw] of Object.entries(parsed as Record<string, unknown>)) {
    const value = String(raw ?? '').trim();
    switch (key) {
      case 'is_free': {
        const v = value.toLowerCase();
        if (v !== 'true' && v !== 'false') {
          errors.push(`Урок "${label}": is_free — только true или false`);
        } else {
          out.isFree = v === 'true';
        }
        break;
      }
      case 'video_url': {
        if (!value) {
          errors.push(`Урок "${label}": video_url — непустая строка`);
        } else if (!isAllowedEmbedUrl(normalizeEmbedUrl(value))) {
          errors.push(`Урок "${label}": video_url — домен вне белого списка (youtube, vkvideo, vimeo, rutube) или не https`);
        } else {
          out.videoUrl = normalizeEmbedUrl(value);
        }
        break;
      }
      case 'duration_min': {
        if (!/^\d+$/.test(value)) {
          errors.push(`Урок "${label}": duration_min — целое число ≥ 0`);
        } else {
          out.durationMin = parseInt(value, 10);
        }
        break;
      }
      case 'unlock_days': {
        if (!/^\d+$/.test(value)) {
          errors.push(`Урок "${label}": unlock_days — целое число ≥ 0`);
        } else {
          out.unlockDays = parseInt(value, 10);
        }
        break;
      }
      default:
        warnings.push(`Урок "${label}": неизвестная настройка "${key}" проигнорирована`);
    }
  }

  out.restLines = bodyLines.slice(end + 1);
  return out;
}

export function parseCourseMd(source: string): MdParseResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  // ТЗ-219 (ревью): соль плейсхолдеров картинок — уникальна на вызов парсера
  const imgSalt = Math.random().toString(36).slice(2, 8);

  const normalized = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!normalized.trim()) {
    return { course_description: null, lessons: [], warnings, errors: ['Файл пустой'] };
  }

  const lines = normalized.split('\n');
  const h1Idx: number[] = [];
  let inFence = false;
  lines.forEach((line, i) => {
    if (line.startsWith('```')) inFence = !inFence;
    else if (!inFence && line.startsWith('# ')) h1Idx.push(i);
  });

  // ТЗ-159 v3: текст до первого H1 — описание курса (пустая преамбула = не трогаем)
  const preamble = lines.slice(0, h1Idx.length > 0 ? h1Idx[0] : lines.length).join('\n').trim();
  let courseDescription: string | null = null;
  if (preamble) {
    if (/^\s*:::/m.test(preamble)) {
      warnings.push('Директивы ::: в описании курса не поддерживаются — оставлены текстом');
    }
    const sanitized = stripSrclessImages(sanitizeLessonHtml(renderMd(preamble)));
    if (sanitized.trim()) {
      courseDescription = sanitized;
    } else {
      warnings.push('Описание курса после очистки пустое — текущее описание не изменится');
    }
  }

  const sections = splitByH1(lines);

  if (sections.length === 0) {
    errors.push('В файле нет ни одного урока (строки "# Заголовок")');
  }
  if (sections.length > MAX_LESSONS) {
    errors.push(`Слишком много уроков (${sections.length} > ${MAX_LESSONS})`);
  }

  const lessons: MdLessonDraft[] = [];
  sections.forEach((section, i) => {
    const label = section.title || `№${i + 1}`;
    const warn = (msg: string) => warnings.push(`Урок "${label}": ${msg}`);

    if (!section.title || section.title.length > TITLE_MAX) {
      errors.push(`Урок ${i + 1}: заголовок "# " — непустая строка до ${TITLE_MAX} символов`);
      return;
    }

    const fm = parseFrontmatter(section.bodyLines, label, errors, warnings);
    const directives = extractBodyDirectives(fm.restLines, label, errors, warnings);

    // Пустой урок (ТЗ-159 v2 п.6): нет ни текста, ни видео. Урок только с
    // тестом/кнопками запрещён осознанно — ученику не к чему переходить.
    const bodyMd = directives.restLines.join('\n');
    if (!bodyMd.trim() && !fm.videoUrl) {
      errors.push(`Урок "${label}" пустой`);
      return;
    }

    const withCharts = replaceChartDirectives(bodyMd, warn);
    // ТЗ-219 проход 1: data-URI картинки → плейсхолдеры + images[] (до sanitize)
    const extracted = extractDataUriImages(renderMd(withCharts), i, imgSalt);
    const textContent = stripSrclessImages(sanitizeLessonHtml(extracted.html));

    // ТЗ-159 Задача 2 п.10: картинки с ВНЕШНИМ URL вырезает sanitize (допустимы
    // только /media/…, data-URI к этому моменту уже в плейсхолдерах ТЗ-219).
    // Тег <img> без src sanitize оставляет — смотрим исходник до рендера.
    if (/!\[[^\]]*\]\(\s*(?!data:|\/media\/)[^)\s]|<img[^>]*\ssrc="(?!data:|\/media\/)/i.test(withCharts)) {
      warn('картинка(и) с внешним URL вырезана — допустимы только /media/…');
    }

    // ТЗ-243: duration_min в frontmatter не указан → считаем из текста урока.
    // Явно указан (в т.ч. 0) → ручное значение. fm.durationMin инициализирован
    // null — проверка != null корректна.
    const durationManual = fm.durationMin != null ? 1 : 0;
    const durationMin = durationManual ? fm.durationMin : computeReadingMinutes(textContent);

    lessons.push({
      title: section.title,
      text_content: textContent,
      video_embed_url: fm.videoUrl,
      duration_min: durationMin,
      duration_manual: durationManual,
      is_free_preview: fm.isFree,
      unlock_after_days: fm.unlockDays,
      buttons: directives.buttons,
      test: directives.test,
      todo: directives.todo,
      images: extracted.images,
    });
  });

  return { course_description: courseDescription, lessons, warnings, errors };
}
