/**
 * =============================================================================
 * PULSE — ТЗ-251: тест парсера директивы :::todo в импорте MD
 * =============================================================================
 *
 * Чистый синхронный прогон parseCourseMd (без API и БД, паттерн mdImportImages).
 * Проверяет:
 *   1. ok: блок :::todo парсится в todo[] с text/deadline_days, порядок строк.
 *   2. Строки блока удалены из текста урока.
 *   3. Нарушения → errors, импорт запрещён: второй блок, незакрытый блок,
 *      пустой блок, нет разделителя «|», срок не число, срок 0/366,
 *      текст >120, 21 дело.
 *   4. Урок без :::todo → todo: null.
 *   5. Round-trip: формат экспорта (mdCourseExport todoToMd) парсится обратно.
 *
 * Запуск:  npx ts-node --transpile-only src/tests/mdTodoImport.tz251.test.ts
 */

import { parseCourseMd } from '../services/education/mdCourseImport';
import { lessonToMd } from '../services/education/mdCourseExport';

let passed = 0;
let failed = 0;
const ok = (name: string) => { passed++; console.log(`  PASS  ${name}`); };
const bad = (name: string, detail?: any) => { failed++; console.log(`  FAIL  ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`); };
function check(name: string, cond: boolean, detail?: any) {
  if (cond) ok(name); else bad(name, detail);
}

// ─── 1. Базовый блок ─────────────────────────────────────────────────────────
{
  const md = `Описание курса.

# Урок 1. Первые шаги
Тело урока про брокерский счёт.

:::todo
- Подписать договор с брокером | 7
- Пополнить счёт | 3
- Купить первую акцию | 14
:::
`;
  const r = parseCourseMd(md);
  check('1.1 нет ошибок', r.errors.length === 0, r.errors);
  check('1.2 один урок', r.lessons.length === 1, r.lessons.length);
  const todo = r.lessons[0]?.todo;
  check('1.3 todo распарсился (3 дела)', Array.isArray(todo) && todo!.length === 3, todo);
  check('1.4 тексты и сроки', !!todo && todo![0].text === 'Подписать договор с брокером' && todo![0].deadline_days === 7
    && todo![1].deadline_days === 3 && todo![2].deadline_days === 14, todo);
  check('1.5 блок удалён из текста урока', !r.lessons[0].text_content.includes(':::todo')
    && !r.lessons[0].text_content.includes('Подписать договор'), r.lessons[0].text_content);
}

// ─── 2. Нарушения ────────────────────────────────────────────────────────────
const badCase = (name: string, lessonBody: string, expectSub: string) => {
  const md = `# Урок 1\nТело урока.\n\n${lessonBody}`;
  const r = parseCourseMd(md);
  const hit = r.errors.some(e => e.includes(expectSub));
  check(`${name} → ошибка «${expectSub}»`, r.errors.length > 0 && hit, r.errors);
};

badCase('2.1 второй блок', ':::todo\n- Дело | 5\n:::\n\n:::todo\n- Ещё | 5\n:::\n', 'второй блок :::todo');
badCase('2.2 незакрытый блок', ':::todo\n- Дело | 5\n', 'незакрытый блок :::todo');
badCase('2.3 пустой блок', ':::todo\n:::\n', 'в блоке :::todo нет дел');
badCase('2.4 нет разделителя', ':::todo\n- Дело без срока\n:::\n', 'непонятная строка в блоке :::todo');
badCase('2.5 срок не число', ':::todo\n- Дело | скоро\n:::\n', 'целое число дней 1..365');
badCase('2.6 срок 0', ':::todo\n- Дело | 0\n:::\n', 'целое число дней 1..365');
badCase('2.7 срок 366', ':::todo\n- Дело | 366\n:::\n', 'целое число дней 1..365');
badCase('2.8 текст >120', `:::todo\n- ${'x'.repeat(121)} | 5\n:::\n`, 'не длиннее 120');
badCase('2.9 21 дело', `:::todo\n${Array.from({ length: 21 }, (_, i) => `- Дело ${i + 1} | 5`).join('\n')}\n:::\n`, 'дел больше 20');
badCase('2.10 пустой текст', ':::todo\n-  | 5\n:::\n', 'пустой текст дела');

// ─── 3. Урок без блока ───────────────────────────────────────────────────────
{
  const r = parseCourseMd('# Урок 1\nПросто текст.');
  check('3.1 todo === null без блока', r.errors.length === 0 && r.lessons[0]?.todo === null, r.lessons[0]?.todo);
}

// ─── 4. Round-trip экспорт → импорт ─────────────────────────────────────────
{
  const exported = lessonToMd(
    {
      position: 1,
      title: 'Урок с делами',
      text_content: '<p>Содержимое урока.</p>',
      video_embed_url: null,
      duration_min: 5,
      is_free_preview: false,
      unlock_after_days: 0,
      buttons: [],
    },
    null,
    [
      { text: 'Выставить заявки', deadline_days: 2 },
      { text: 'Проверить портфель', deadline_days: 10 },
    ],
  );
  check('4.1 экспорт содержит :::todo', exported.includes(':::todo') && exported.includes('- Выставить заявки | 2'), exported);
  const r = parseCourseMd(exported);
  check('4.2 реимпорт без ошибок', r.errors.length === 0, r.errors);
  const todo = r.lessons[0]?.todo;
  check('4.3 дела восстановлены', !!todo && todo!.length === 2 && todo![0].text === 'Выставить заявки'
    && todo![0].deadline_days === 2 && todo![1].deadline_days === 10, todo);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
