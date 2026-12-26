/**
 * =============================================================================
 * PULSE — TZ-288: unit-тесты JS-матчера и оконного сканера tagBackfill
 * =============================================================================
 * Критерии 2 и 4 ТЗ-288 (pure-функции + фейковый querier, без docker-PG):
 *   - buildConcat: ??-семантика (пустая original не «съедает» fallback на ru)
 *   - buildJsPattern/rowMatches: кириллица/латиница, границы слов, регистр
 *   - walkScanWindows: каждая строка ровно один раз, tie-break на кластеры
 *     одинаковых published_at, курсор не зависит от совпадений
 * Запуск: npx ts-node src/tests/tagBackfill.tz288.test.ts
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { buildConcat, buildJsPattern, rowMatches, walkScanWindows } = require('../services/tagBackfill');

let passed = 0;
let failed = 0;
const ok = (name: string) => { passed++; console.log(`  PASS  ${name}`); };
const bad = (name: string, detail?: any) => { failed++; console.log(`  FAIL  ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`); };
function check(name: string, cond: boolean, detail?: any) {
  if (cond) ok(name); else bad(name, detail);
}

const row = (over: any) => ({
  id: 'x',
  published_at: '2026-01-01T00:00:00Z',
  title_original: null,
  title_ru: null,
  summary_original: null,
  summary_ru: null,
  ...over,
});

console.log('── buildConcat: зеркало COALESCE через ?? ──────────────────────');
check(
  'original + ru-summary (смешанные колонки)',
  buildConcat(row({ title_original: 'Hello World', title_ru: 'Привет', summary_original: null, summary_ru: 'Кратко' })) === 'Hello World Кратко'
);
check(
  'null original → fallback на ru',
  buildConcat(row({ title_original: null, title_ru: 'Русский заголовок', summary_original: undefined, summary_ru: 'Резюме' })) === 'Русский заголовок Резюме'
);
check(
  'пустая original НЕ fallback\'ится на ru (??, а не ||); null original — fallback',
  buildConcat(row({ title_original: '', title_ru: 'Резерв', summary_original: null, summary_ru: 'Описание' })) === ' Описание',
  buildConcat(row({ title_original: '', title_ru: 'Резерв', summary_original: null, summary_ru: 'Описание' }))
);
check(
  'все колонки null → одиночный пробел',
  buildConcat(row({})) === ' '
);

console.log('── buildJsPattern/rowMatches: границы слов, регистр, алфавиты ──');
const gazPattern = buildJsPattern(['газ']);
check('pattern(["газ"]) — RegExp с флагами iu', gazPattern instanceof RegExp && gazPattern.flags === 'iu', gazPattern?.flags);
check('"газ" не матчит "газета" (граница слова)', !rowMatches(gazPattern, row({ title_original: 'Рост цен на газету' })));
check('"газ" матчит "…газ,"', rowMatches(gazPattern, row({ title_original: 'Цены на газ выросли' })));
check('"газ" матчит "Газ" (регистр)', rowMatches(gazPattern, row({ title_original: 'Газ для населения' })));

const aoPattern = buildJsPattern(['ао']);
check('"ао" матчит "АО" (кириллический фолдинг)', rowMatches(aoPattern, row({ title_ru: 'АО «Газпром»' })));
check('"ао" не матчит "аэропорт"', !rowMatches(aoPattern, row({ title_ru: 'аэропорт закрыт' })));

const applePattern = buildJsPattern(['Apple']);
check('латиница + фолдинг: "Apple" матчит "apple"', rowMatches(applePattern, row({ title_original: 'apple earnings' })));

const mixedPattern = buildJsPattern(['газ', 'oil']);
check('смешанный пакет: кириллица и латиница в одном regex',
  rowMatches(mixedPattern, row({ title_ru: 'нефть и газ растут' })) &&
  rowMatches(mixedPattern, row({ title_original: 'crude oil up' })));

const spPattern = buildJsPattern(['S&P']);
check('escape: "S&P" матчит "S&P 500"', rowPattern(spPattern, 'S&P 500 рекорд'));
check('escape: "S&P" не матчит "SxP"', !rowPattern(spPattern, 'SxP индекс'));

const underPattern = buildJsPattern(['газ_ап']);
check('подчёркивание — word char: "газ_ап" матчится целиком', rowMatches(underPattern, row({ title_ru: 'заправка газ_ап' })));
check('"газ_ап" не матчит "газ_аппарат"', !rowMatches(underPattern, row({ title_ru: 'газ_аппарат сломан' })));

function rowPattern(pattern: RegExp, title: string): boolean {
  return rowMatches(pattern, row({ title_original: title }));
}

check('buildJsPattern([]) → null', buildJsPattern([]) === null);
check('buildJsPattern(["a"]) → null (kw < 2 символов отсекаются)', buildJsPattern(['a']) === null);

console.log('── walkScanWindows: фейковый querier, ось (published_at, id) ──');

const mk = (id: string, published_at: string, title: string) => row({ id, published_at, title_original: title });

// Фикстура с кластерами одинаковых published_at (tie-break по id внутри кластера).
const fixture = [
  mk('a', '2026-01-01T00:00:00Z', 'match'), // кластер из 3 строк на одну дату
  mk('b', '2026-01-01T00:00:00Z', 'none'),
  mk('c', '2026-01-01T00:00:00Z', 'none'),
  mk('d', '2026-01-02T00:00:00Z', 'none'),  // кластер из 2 строк
  mk('e', '2026-01-02T00:00:00Z', 'match'),
  mk('f', '2026-01-03T00:00:00Z', 'none'),
];

/** Эмуляция семантики оконного SQL: (published_at > cts) OR (= AND id > cid),
 *  ORDER BY published_at, id, LIMIT n — на исходной фикстуре. */
const fakeQuerier = (allRows: any[]) => (cursor: any, limit: number) => {
  let out = allRows;
  if (cursor) {
    const { publishedAt, id } = cursor;
    out = allRows.filter(r =>
      r.published_at > publishedAt ||
      (r.published_at === publishedAt && r.id > id)
    );
  }
  out = [...out].sort((x, y) =>
    x.published_at < y.published_at ? -1 : x.published_at > y.published_at ? 1 :
    x.id < y.id ? -1 : x.id > y.id ? 1 : 0);
  return Promise.resolve(out.slice(0, limit));
};

async function runWalk(chunkSize: number) {
  const visited: string[] = [];
  const matches: string[] = [];
  const { scanned } = await walkScanWindows({
    chunkSize,
    delayMs: 0, // без sleep в тесте
    fetchWindow: fakeQuerier(fixture),
    onWindow: (rows: any[]) => {
      for (const r of rows) {
        visited.push(r.id);
        if (r.title_original === 'match') matches.push(r.id);
      }
    },
  });
  return { scanned, visited, matches };
}

(async () => {
  // chunk больше таблицы — одно окно
  let r = await runWalk(100);
  check('chunk=100: scanned = все строки', r.scanned === 6, r.scanned);
  check('chunk=100: каждая строка ровно один раз', r.visited.length === 6 && new Set(r.visited).size === 6, r.visited);
  check('chunk=100: порядок обхода — (published_at, id)',
    JSON.stringify(r.visited) === JSON.stringify(['a', 'b', 'c', 'd', 'e', 'f']), r.visited);
  check('chunk=100: матчи найдены (a, e)', JSON.stringify(r.matches.sort()) === JSON.stringify(['a', 'e']), r.matches);

  // chunk=1: каждое окно — одна строка; кластеры не пропускаются и не дублируются
  r = await runWalk(1);
  check('chunk=1: каждая строка ровно один раз (tie-break внутри кластера)',
    r.visited.length === 6 && new Set(r.visited).size === 6, r.visited);
  check('chunk=1: scanned = 6', r.scanned === 6, r.scanned);

  // chunk ровно по размеру кластера (2) — граница кластера не пропускается
  r = await runWalk(2);
  check('chunk=2 (граница кластера): каждая строка ровно один раз',
    r.visited.length === 6 && new Set(r.visited).size === 6, r.visited);
  check('chunk=2: порядок обхода сохранён',
    JSON.stringify(r.visited) === JSON.stringify(['a', 'b', 'c', 'd', 'e', 'f']), r.visited);

  // Курсор не зависит от совпадений: совпадение только в первом окне — проход идёт до конца
  const headMatchFixture = [
    mk('a', '2026-01-01T00:00:00Z', 'match'),
    mk('b', '2026-01-02T00:00:00Z', 'none'),
    mk('c', '2026-01-03T00:00:00Z', 'none'),
    mk('d', '2026-01-04T00:00:00Z', 'none'),
  ];
  const visited2: string[] = [];
  const w2 = await walkScanWindows({
    chunkSize: 1,
    delayMs: 0,
    fetchWindow: fakeQuerier(headMatchFixture),
    onWindow: (rows: any[]) => rows.forEach((x: any) => visited2.push(x.id)),
  });
  check('совпадение в первом окне не останавливает проход: scanned=4', w2.scanned === 4, w2.scanned);
  check('прошли до конца диапазона', JSON.stringify(visited2) === JSON.stringify(['a', 'b', 'c', 'd']), visited2);

  // Пустой диапазон: курсор за пределами фикстуры
  const w3 = await walkScanWindows({
    chunkSize: 10,
    delayMs: 0,
    fetchWindow: fakeQuerier([]),
    onWindow: () => { throw new Error('onWindow не должен вызываться на пустом диапазоне'); },
  });
  check('пустой диапазон: scanned=0, onWindow не вызван', w3.scanned === 0);

  console.log(`\n${failed === 0 ? 'ALL PASSED' : 'FAILED'} — ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(err => {
  console.error('TEST CRASH:', err);
  process.exit(1);
});

export {};
