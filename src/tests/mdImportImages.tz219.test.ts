/**
 * =============================================================================
 * PULSE — ТЗ-219: тест прохода 2 импорта MD (processLessonImages)
 * =============================================================================
 *
 * Прогон против временного UPLOADS_DIR (mkdtemp) — реальный storage не трогаем.
 * Проверяет:
 *   1. ok: валидный png → файл /media/content/<sha256[:32]>.png, плейсхолдер
 *      в text_content заменён на relPath, отчёт ok с size_bytes.
 *   2. duplicate: та же картинка вторым уроком → тот же путь, статус duplicate,
 *      файл один.
 *   3. broken base64 (мусор вне алфавита) → «base64 не декодируется».
 *   4. broken формат (gif) → «неподдерживаемый формат».
 *   5. removeBrokenImage: плейсхолдер-тег и пустой <p> вырезаны.
 *   6. ok+duplicate+broken в одном файле: text_content без data-URI и без
 *      плейсхолдеров обработанных картинок.
 *
 * Запуск:  npx ts-node --transpile-only src/tests/mdImportImages.tz219.test.ts
 */

import fs from 'fs';
import os from 'os';
import path from 'path';

// env ДО импорта driver (UPLOADS_DIR/SIGNED_URL_SECRET читаются при загрузке)
const TMP_UPLOADS = fs.mkdtempSync(path.join(os.tmpdir(), 'tz219-uploads-'));
process.env.UPLOADS_DIR = TMP_UPLOADS;
process.env.SIGNED_URL_SECRET = process.env.SIGNED_URL_SECRET || 'tz219-test-secret';
process.env.STORAGE_MIN_FREE_PCT = '0'; // dev-станция с забитым диском (env-override предусмотрен driver'ом)

let passed = 0;
let failed = 0;
const ok = (name: string) => { passed++; console.log(`  PASS  ${name}`); };
const bad = (name: string, detail?: any) => { failed++; console.log(`  FAIL  ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`); };
function check(name: string, cond: boolean, detail?: any) {
  if (cond) ok(name); else bad(name, detail);
}

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const GIF_B64 = 'R0lGODdhAQABAIAAAP///////ywAAAAAAQABAAACAkQBADs=';

async function main() {
  const { parseCourseMd } = await import('../services/education/mdCourseImport');
  const { processLessonImages, removeBrokenImage } = await import('../services/education/mdImportImages');
  const { bootstrapStorage } = await import('../services/storage/driver');
  await bootstrapStorage();

  // ─── 1–2. ok + duplicate ────────────────────────────────────────────────
  console.log('── ok / duplicate ──');
  const parsed = parseCourseMd(
    `# Урок один\n\nСхема:\n\n![схема](data:image/png;base64,${PNG_B64})\n\n` +
    `# Урок два\n\nТа же схема:\n\n![схема2](data:image/png;base64,${PNG_B64})\n`,
  );
  check('parse: ошибок нет', parsed.errors.length === 0, parsed.errors);
  const reports = await processLessonImages(parsed.lessons);
  check('отчёт: 2 записи', reports.length === 2, reports);
  check('первая — ok', reports[0]?.status === 'ok', reports[0]);
  check('вторая — duplicate (дедупликация по sha256)', reports[1]?.status === 'duplicate', reports[1]);
  check('пути совпадают', reports[0]?.media_url === reports[1]?.media_url, reports);
  check('путь — /media/content/<hash>.png', /^\/media\/content\/[0-9a-f]{32}\.png$/.test(reports[0]?.media_url || ''), reports[0]?.media_url);
  check('size_bytes > 0', (reports[0]?.size_bytes || 0) > 0, reports[0]);

  const files = fs.readdirSync(path.join(TMP_UPLOADS, 'content'));
  check('в storage ровно один файл', files.length === 1, files);

  const t1 = parsed.lessons[0].text_content;
  const t2 = parsed.lessons[1].text_content;
  check('text_content урока 1: relPath подставлен', t1.includes(`src="${reports[0].media_url}"`), t1);
  check('text_content урока 2: relPath подставлен', t2.includes(`src="${reports[0].media_url}"`), t2);
  check('ни одного плейсхолдера не осталось', !t1.includes('__mdimg_') && !t2.includes('__mdimg_'), { t1, t2 });
  check('ни одного data:image не осталось', !t1.includes('data:image') && !t2.includes('data:image'), { t1, t2 });

  // Повторный прогон того же файла (модель dry_run → реальный импорт):
  // файлы не дублируются, всё duplicate
  const parsed2 = parseCourseMd(`# Урок один\n\n![схема](data:image/png;base64,${PNG_B64})\n`);
  const reports2 = await processLessonImages(parsed2.lessons);
  check('повтор: статус duplicate', reports2[0]?.status === 'duplicate', reports2[0]);
  check('повтор: тот же путь', reports2[0]?.media_url === reports[0]?.media_url, reports2[0]);
  const filesAfter = fs.readdirSync(path.join(TMP_UPLOADS, 'content'));
  check('повтор: файлов не прибавилось', filesAfter.length === 1, filesAfter);

  // ─── 3. broken base64 ───────────────────────────────────────────────────
  console.log('── broken base64 ──');
  const badB64 = parseCourseMd('# Урок\n\n![битая](data:image/png;base64,@@@не-base64@@@)\n');
  const rep3 = await processLessonImages(badB64.lessons);
  check('broken: статус', rep3[0]?.status === 'broken', rep3[0]);
  check('broken: причина «base64 не декодируется»', rep3[0]?.reason === 'base64 не декодируется', rep3[0]);

  // ─── 4. broken формат (gif) ─────────────────────────────────────────────
  console.log('── broken формат ──');
  const gif = parseCourseMd(`# Урок\n\n![гиф](data:image/gif;base64,${GIF_B64})\n`);
  const rep4 = await processLessonImages(gif.lessons);
  check('gif: broken', rep4[0]?.status === 'broken', rep4[0]);
  check('gif: причина «неподдерживаемый формат»', rep4[0]?.reason === 'неподдерживаемый формат', rep4[0]);
  const svg = parseCourseMd('# Урок\n\n![svg](data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64') + ')\n');
  const rep5 = await processLessonImages(svg.lessons);
  check('svg: broken «неподдерживаемый формат»', rep5[0]?.status === 'broken' && rep5[0]?.reason === 'неподдерживаемый формат', rep5[0]);

  // ─── 5. removeBrokenImage ───────────────────────────────────────────────
  console.log('── removeBrokenImage ──');
  const mix = parseCourseMd(
    `# Урок\n\nДо.\n\n![битая](data:image/png;base64,@@@)\n\nПосле.\n`,
  );
  await processLessonImages(mix.lessons);
  const lesson = mix.lessons[0];
  const placeholder = lesson.images[0].placeholder;
  check('до вырезания плейсхолдер на месте', lesson.text_content.includes(placeholder), lesson.text_content);
  removeBrokenImage(lesson, placeholder);
  check('плейсхолдер вырезан', !lesson.text_content.includes(placeholder), lesson.text_content);
  check('пустой <p></p> вырезан', !/<p>\s*<\/p>/.test(lesson.text_content), lesson.text_content);
  check('текст вокруг остался', lesson.text_content.includes('До.') && lesson.text_content.includes('После.'), lesson.text_content);

  // ─── 6. storage не тронут битыми ────────────────────────────────────────
  const filesFinal = fs.readdirSync(path.join(TMP_UPLOADS, 'content'));
  check('битые картинки файлов не создали', filesFinal.length === 1, filesFinal);

  console.log(`\nmdImportImages.tz219: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });

export {};
