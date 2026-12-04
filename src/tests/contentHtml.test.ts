/**
 * =============================================================================
 * PULSE — ТЗ-155: тест sanitizeLessonHtml — выкидывание пустых li/p
 * =============================================================================
 *
 * Чистый юнит-прогон: без HTTP и БД.
 *
 * Проверяет:
 *   1. `<ul><li></li><li>Текст</li></ul>` → пустой li выкинут, текстовый остался.
 *   2. `<p><img src="/media/x.png"></p>` — выживает (mediaChildren — контент).
 *   3. `<li><br></li>` — выкидывается (<br> контентом не считаем).
 *   4. Регрессии: обычные p/ul не тронуты; вредоносный HTML чистится;
 *      chart-block переживает санитайзер; пустой callout div остаётся
 *      (фильтр — только li/p).
 *
 * Запуск:  npx ts-node src/tests/contentHtml.test.ts
 */

import { sanitizeLessonHtml } from '../services/education/contentHtml';

let passed = 0;
let failed = 0;
const ok = (name: string) => { passed++; console.log(`  PASS  ${name}`); };
const bad = (name: string, detail?: any) => { failed++; console.log(`  FAIL  ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`); };

function check(name: string, cond: boolean, detail?: any) {
  if (cond) ok(name); else bad(name, detail);
}

// ─── 1. Пустые li ──────────────────────────────────────────────────────────
{
  const r = sanitizeLessonHtml('<ul><li></li><li>Текст</li></ul>');
  check('пустой li выкинут, текстовый остался',
    r.includes('<li>Текст</li>') && (r.match(/<li>/g) || []).length === 1, r);

  const spaced = sanitizeLessonHtml('<ul><li>   </li><li>Текст</li></ul>');
  check('li из пробелов выкинут', (spaced.match(/<li>/g) || []).length === 1, spaced);

  const onlyEmpty = sanitizeLessonHtml('<ul><li></li><li></li></ul>');
  check('все пустые li → ни одного li не осталось',
    !onlyEmpty.includes('<li>'), onlyEmpty);
}

// ─── 2. <p><img></p> выживает ───────────────────────────────────────────────
{
  const r = sanitizeLessonHtml('<p><img src="/media/content/x.png" width="50%"></p>');
  check('<p><img></p> сохранился со src', r.includes('<img') && r.includes('src="/media/content/x.png"'), r);
  check('<p><img></p>: p-обёртка осталась', r.includes('<p>') && r.includes('</p>'), r);

  const liImg = sanitizeLessonHtml('<ul><li><img src="/media/content/y.png"></li></ul>');
  check('<li><img></li> сохранился', liImg.includes('<img') && liImg.includes('<li>'), liImg);
}

// ─── 3. <li><br></li> выкидывается ─────────────────────────────────────────
{
  const r = sanitizeLessonHtml('<ul><li><br>Текст</li><li><br></li></ul>');
  check('<li> с текстом и <br> остался', r.includes('Текст'), r);
  check('<li><br></li> (только br) выкинут', (r.match(/<li>/g) || []).length === 1, r);

  const pBr = sanitizeLessonHtml('<p><br></p><p>Абзац</p>');
  check('<p><br></p> выкинут, соседний p цел', !/<p>(\s|<br>)*<\/p>/.test(pBr) && pBr.includes('<p>Абзац</p>'), pBr);
}

// ─── 4. Регрессии ───────────────────────────────────────────────────────────
{
  const plain = sanitizeLessonHtml('<p>Просто абзац</p>');
  check('обычный p не тронут', plain.includes('<p>Просто абзац</p>'), plain);

  const list = sanitizeLessonHtml('<ul><li>а</li><li>б</li></ul><ol><li>1</li></ol>');
  check('обычные списки не тронуты',
    (list.match(/<li>/g) || []).length === 3 && list.includes('<ol>'), list);

  const evil = sanitizeLessonHtml('<p>Текст</p><script>alert(1)</script>');
  check('script вырезается как раньше', !evil.includes('<script') && evil.includes('Текст'), evil);

  const chart = sanitizeLessonHtml('<div class="chart-block" data-ticker="SBER" data-exchange="MOEX" data-tf="d1" data-range="3M"></div>');
  check('chart-block переживает санитайзер (ТЗ-143 не сломан)',
    chart.includes('chart-block') && chart.includes('data-ticker="SBER"'), chart);

  const callout = sanitizeLessonHtml('<div class="callout"></div>');
  check('пустой callout div не тронут (фильтр — только li/p)', callout.includes('callout'), callout);

  // ТЗ-201: атом выбора тегов — пустой div с классом проходит санитайзер
  const tagBlock = sanitizeLessonHtml('<p>Текст</p><div class="tag-select-block"></div><p>Хвост</p>');
  check('tag-select-block переживает санитайзер (ТЗ-201), соседний контент цел',
    tagBlock.includes('tag-select-block') && tagBlock.includes('<p>Текст</p>') && tagBlock.includes('<p>Хвост</p>'), tagBlock);

  const evilTagBlock = sanitizeLessonHtml('<div class="tag-select-block" onclick="x()"><script>alert(1)</script></div>');
  check('tag-select-block: чужие атрибуты и содержимое вырезаются',
    evilTagBlock.includes('class="tag-select-block"') && !evilTagBlock.includes('onclick') && !evilTagBlock.includes('<script'), evilTagBlock);

  // ТЗ-202: атом популярных тегов сообщества — тот же контракт, что у ТЗ-201
  const community = sanitizeLessonHtml('<p>Текст</p><div class="community-tags-block"></div><p>Хвост</p>');
  check('community-tags-block переживает санитайзер (ТЗ-202), соседний контент цел',
    community.includes('community-tags-block') && community.includes('<p>Текст</p>') && community.includes('<p>Хвост</p>'), community);

  const evilCommunity = sanitizeLessonHtml('<div class="community-tags-block" data-x="1"><b>левый контент</b></div>');
  check('community-tags-block: чужие атрибуты и содержимое вырезаются',
    evilCommunity.includes('class="community-tags-block"') && !evilCommunity.includes('data-x') && !evilCommunity.includes('<b'), evilCommunity);

  // ТЗ-203: флаг подсветки data-glow — только «1» у теговых блоков
  const glowTag = sanitizeLessonHtml('<div class="tag-select-block" data-glow="1"></div>');
  check('tag-select-block: data-glow="1" переживает санитайзер (ТЗ-203)',
    glowTag.includes('data-glow="1"'), glowTag);
  const glowCommunity = sanitizeLessonHtml('<div class="community-tags-block" data-glow="1"></div>');
  check('community-tags-block: data-glow="1" переживает санитайзер (ТЗ-203)',
    glowCommunity.includes('data-glow="1"'), glowCommunity);
  const glowZero = sanitizeLessonHtml('<div class="tag-select-block" data-glow="0"></div>');
  check('data-glow="0" вырезается (только «1» валидно)',
    !glowZero.includes('data-glow'), glowZero);
  const glowJunk = sanitizeLessonHtml('<div class="tag-select-block" data-glow="хаха&quot;"></div>');
  check('data-glow с мусорным значением вырезается',
    !glowJunk.includes('data-glow'), glowJunk);
  const glowCallout = sanitizeLessonHtml('<div class="callout" data-glow="1"></div>');
  check('data-glow у сторонних div (callout) вырезается',
    !glowCallout.includes('data-glow'), glowCallout);

  const imgExternal = sanitizeLessonHtml('<p><img src="https://evil.example/x.png"></p>');
  check('внешняя картинка по-прежнему без src (ТЗ-108 контракт не сломан)',
    !/<img[^>]*\ssrc=/.test(imgExternal), imgExternal);
}

// ─── 5. Таблицы (ТЗ-176) ────────────────────────────────────────────────────
{
  const t = sanitizeLessonHtml(
    '<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>',
  );
  check('таблица проходит без потерь (thead/tbody/tr/th/td)',
    t.includes('<table>') && (t.match(/<th>/g) || []).length === 2 &&
    (t.match(/<td>/g) || []).length === 2 && t.includes('<thead>') && t.includes('<tbody>'), t);

  const merged = sanitizeLessonHtml(
    '<table><tbody><tr><td colspan="2" rowspan="1">x</td></tr></tbody></table>',
  );
  check('colspan/rowspan вырезаются, ячейки остаются (merge в UI не даём)',
    !merged.includes('colspan') && !merged.includes('rowspan') && merged.includes('<td>x</td>'), merged);

  const evilCell = sanitizeLessonHtml(
    '<table><tbody><tr><td onclick="x()">1</td><td><script>alert(1)</script>2</td></tr></tbody></table>',
  );
  check('инлайн-обработчики и script внутри ячеек вырезаются',
    !evilCell.includes('onclick') && !evilCell.includes('<script') &&
    evilCell.includes('<td>1</td>') && evilCell.includes('<td>2</td>'), evilCell);
}

// ─── 6. Ссылки (ТЗ-247) ─────────────────────────────────────────────────────
{
  const httpsLink = sanitizeLessonHtml('<p><a href="https://example.com">Ссылка</a></p>');
  check('https-ссылка получает target="_blank" и rel="noopener noreferrer"',
    httpsLink.includes('href="https://example.com"') &&
    httpsLink.includes('target="_blank"') &&
    httpsLink.includes('rel="noopener noreferrer"'), httpsLink);

  const httpLink = sanitizeLessonHtml('<p><a href="http://example.com">Ссылка</a></p>');
  check('http-ссылка остаётся <a> без атрибутов (контракт безопасности)',
    !httpLink.includes('href=') && !httpLink.includes('target=') && !httpLink.includes('rel='), httpLink);

  const jsLink = sanitizeLessonHtml('<p><a href="javascript:alert(1)">Ссылка</a></p>');
  check('javascript:-ссылка остаётся <a> без атрибутов',
    !jsLink.includes('href=') && !jsLink.includes('target=') && !jsLink.includes('rel='), jsLink);

  const once = sanitizeLessonHtml('<p><a href="https://example.com">Ссылка</a></p>');
  const twice = sanitizeLessonHtml(once);
  check('sanitize идемпотентен: повторный прогон не меняет HTML', once === twice, { once, twice });
}

console.log(`\ncontentHtml: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);

// Модуль (без этого tsc склеивает файл с соседними *.test.ts-скриптами
// в одну глобальную область — коллизия имён).
export {};
