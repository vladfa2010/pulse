/**
 * =============================================================================
 * PULSE — ТЗ-243: тест автодлительности чтения (computeReadingMinutes)
 * =============================================================================
 *
 * Чистый юнит-прогон: без HTTP и БД.
 *
 * Проверяет:
 *   1. Базовый расчёт: 180 слов → 1 мин; 360 слов → 2 мин.
 *   2. Кириллица считается словами (\w не подходит).
 *   3. HTML-теги и script/style не попадают в подсчёт.
 *   4. HTML-сущности не считаются словами.
 *   5. Пустой/тег-only текст → минимум 1 мин.
 *   6. Текст менее 180 слов → округление вверх до 1 мин.
 *
 * Запуск:  npx ts-node src/tests/readingTime.test.ts
 */

import { computeReadingMinutes } from '../services/education/readingTime';

let passed = 0;
let failed = 0;
const ok = (name: string) => { passed++; console.log(`  PASS  ${name}`); };
const bad = (name: string, detail?: any) => { failed++; console.log(`  FAIL  ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`); };

function check(name: string, cond: boolean, detail?: any) {
  if (cond) ok(name); else bad(name, detail);
}

function words(n: number) {
  return Array.from({ length: n }, (_, i) => `слово${i}`).join(' ');
}

// ─── 1. Базовый расчёт ─────────────────────────────────────────────────────
{
  check('180 слов → 1 мин', computeReadingMinutes(words(180)) === 1, computeReadingMinutes(words(180)));
  check('181 слово → 2 мин (округление вверх)', computeReadingMinutes(words(181)) === 2, computeReadingMinutes(words(181)));
  check('360 слов → 2 мин', computeReadingMinutes(words(360)) === 2, computeReadingMinutes(words(360)));
}

// ─── 2. Кириллица ──────────────────────────────────────────────────────────
{
  const html = '<p>Санкции Трампа и их влияние на рынок.</p>';
  check('кириллица: 7 слов → 1 мин', computeReadingMinutes(html) === 1, computeReadingMinutes(html));
}

// ─── 3. HTML-теги и script/style ───────────────────────────────────────────
{
  const html = '<p>один два три</p><script>четыре пять шесть</script><style>семь восемь</style>';
  check('теги/script/style не считаются: 3 слова → 1 мин', computeReadingMinutes(html) === 1, computeReadingMinutes(html));
}

// ─── 4. HTML-сущности ──────────────────────────────────────────────────────
{
  const html = '<p>один&nbsp;два&nbsp;three&amp;four</p>';
  check('сущности не считаются: 4 слова → 1 мин', computeReadingMinutes(html) === 1, computeReadingMinutes(html));
}

// ─── 5. Пустой/тег-only текст ──────────────────────────────────────────────
{
  check('пустая строка → 1 мин', computeReadingMinutes('') === 1, computeReadingMinutes(''));
  check('только теги → 1 мин', computeReadingMinutes('<p></p><br>') === 1, computeReadingMinutes('<p></p><br>'));
}

// ─── 6. Текст менее 180 слов ───────────────────────────────────────────────
{
  check('10 слов → 1 мин', computeReadingMinutes(words(10)) === 1, computeReadingMinutes(words(10)));
}

// ─── Итог ──────────────────────────────────────────────────────────────────
console.log(`\nreadingTime: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
