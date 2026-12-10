/**
 * =============================================================================
 * PULSE — ТЗ-267 Задача 2: тест валидации тела материала (parseExpansionJson)
 * =============================================================================
 *
 * Пустое/короткое тело (<200 символов после trim) — невалидный ответ LLM:
 * раньше проходила пустая строка → материал сохранялся ready без текста.
 *
 * Запуск:  npx ts-node --transpile-only src/tests/expansionParse.tz267.test.ts
 */

import { parseExpansionJson } from '../services/education/expansions';

let passed = 0;
let failed = 0;
const ok = (name: string) => { passed++; console.log(`  PASS  ${name}`); };
const bad = (name: string, detail?: any) => { failed++; console.log(`  FAIL  ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`); };
function check(name: string, cond: boolean, detail?: any) {
  if (cond) ok(name); else bad(name, detail);
}

const LONG_BODY = 'А'.repeat(250);

// 1. Пустое тело → null
{
  const r = parseExpansionJson('{"title":"T","body_md":"","sources":[]}');
  check('пустое body_md → null', r === null, r);
}
// 2. Короткое тело (199 пробелов + 1 символ = 200? нет — 199+1=200 валидно; делаем 199)
{
  // Проверка идёт ПОСЛЕ trim — пробелы не считаются; граница по непробельным символам
  const r = parseExpansionJson(JSON.stringify({ title: 'T', body_md: 'x'.repeat(200), sources: [] }));
  check('тело ровно 200 символов после trim → объект (граница валидна)', r !== null && r.body_md.length === 200, r?.body_md?.length);
}
{
  const r = parseExpansionJson(JSON.stringify({ title: 'T', body_md: 'x'.repeat(199), sources: [] }));
  check('тело 199 символов → null', r === null, r);
  const rSpaces = parseExpansionJson(JSON.stringify({ title: 'T', body_md: ' '.repeat(500), sources: [] }));
  check('тело из одних пробелов → null (trim)', rSpaces === null, rSpaces);
}
// 3. Валидное тело → объект как раньше
{
  const r = parseExpansionJson(JSON.stringify({
    title: '  Заголовок  ',
    body_md: `# Раздел\n\n${LONG_BODY}`,
    sources: [{ url: 'https://example.com/a', title: 'Источник' }, { url: 'http://insecure.com', title: 'http' }, { url: 'not-a-url', title: 'bad' }],
  }));
  check('валидное тело → объект', r !== null && r.title === 'Заголовок' && r.body_md.includes(LONG_BODY), r);
  check('источники отфильтрованы (только https)', r !== null && r.sources.length === 1 && r.sources[0].url === 'https://example.com/a', r?.sources);
}
// 4. Невалидный JSON → null
{
  const r = parseExpansionJson('не json');
  check('мусор → null', r === null, r);
}
// 5. Отсутствуют обязательные поля → null
{
  const r = parseExpansionJson('{"title":"T"}');
  check('нет body_md → null', r === null, r);
  const r2 = parseExpansionJson(`{"body_md":"${LONG_BODY}"}`);
  check('нет title → null', r2 === null, r2);
}
// 6. Обрезка ```json-обёртки
{
  const r = parseExpansionJson('```json\n' + JSON.stringify({ title: 'T', body_md: LONG_BODY, sources: [] }) + '\n```');
  check('обёртка ```json → объект', r !== null && r.title === 'T', r);
}
// 7. Обрезка длинного тела на MAX_BODY (12000)
{
  const r = parseExpansionJson(JSON.stringify({ title: 'T', body_md: 'б'.repeat(15000), sources: [] }));
  check('тело обрезается до 12000', r !== null && r.body_md.length === 12000, r?.body_md?.length);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
