/**
 * =============================================================================
 * PULSE — TZ-291: хотфикс smartTagMatcher (предкомпиляция regex, includes-фильтр,
 * дедуп уникальных keywords, метрики горячего пути)
 * =============================================================================
 * Критерий №1 ТЗ-291 (идентичность выдачи 1:1): reference-матчер — дословная
 * копия ДО-логики (userTags × keywords, toLowerCase + escapeRegex на каждый
 * keyword каждой статьи, regex-кэш по эскейпленному паттерну).
 * Критерий №2 (бенч): 1000 статей × ~423 тега (~2000 уникальных keywords) —
 * новая логика ≤ 10% от времени reference.
 * Критерий №7: fallback без lookbehind — тот же reference под stub-ом RegExp.
 * Без docker-PG: getAllUserDefinedTags подменяется на фикстуру (require-patch,
 * TS commonjs резолвит named import через namespace-объект в момент вызова).
 * Запуск: npx ts-node src/tests/tagMatcher.tz291.test.ts
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const matcher = require('../services/smartTagMatcher');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const tagManager = require('../services/tagManager');

let passed = 0;
let failed = 0;
const ok = (name: string) => { passed++; console.log(`  PASS  ${name}`); };
const bad = (name: string, detail?: any) => { failed++; console.log(`  FAIL  ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`); };
function check(name: string, cond: boolean, detail?: any) {
  if (cond) ok(name); else bad(name, detail);
}

// ═══════════════════════════════════════════════════════════════════════════
// Reference-матчер — ДО-логика (smartTagMatcher.ts до ТЗ-291), дословная копия
// ═══════════════════════════════════════════════════════════════════════════

function escapeRegexRef(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const compiledRef = new Map<string, RegExp>();

function keywordMatchesRef(lower: string, keyword: string): boolean {
  // Word-boundary match: keyword must not be preceded/followed by a letter or digit.
  const pattern = escapeRegexRef(keyword);
  let re = compiledRef.get(pattern);
  if (!re) {
    try {
      re = new RegExp(`(?<![\\p{L}\\p{N}])${pattern}(?![\\p{L}\\p{N}])`, 'iu');
      compiledRef.set(pattern, re);
    } catch {
      // Fallback for environments without lookbehind/unicode support
      return lower.includes(keyword);
    }
  }
  return re.test(lower);
}

function matchTagsRef(text: string, userTags: Record<string, string[]>): string[] {
  const lower = text.toLowerCase();
  const matched: string[] = [];
  for (const [tagId, keywords] of Object.entries(userTags)) {
    if (keywords.some(kw => keywordMatchesRef(lower, kw.toLowerCase()))) {
      if (!matched.includes(tagId)) {
        matched.push(tagId);
      }
    }
  }
  return matched;
}

// ═══════════════════════════════════════════════════════════════════════════
// Фикстуры: набор тегов (~423 шт., cross-tag дубли keywords) + генератор статей
// ═══════════════════════════════════════════════════════════════════════════

function buildTagSet(): Record<string, string[]> {
  const tags: Record<string, string[]> = {
    // Реалистичные теги — обязательные кейсы ТЗ-291
    'tag-gaz': ['газ', 'газпром'],
    'tag-neft-export': ['нефть', 'недропользование'],   // «нефть» — в трёх тегах (дедуп)
    'tag-neft-etf': ['нефть', 'бензин'],                // «бензин» — в двух тегах
    'tag-benzin': ['бензин', 'азс'],
    'tag-ao': ['ао'],
    'tag-oil-en': ['oil', 'crude', 'brent'],
    'tag-mmk': ['ММК (магнитка)', 'магнитогорск'],
    'tag-empty': [],                                    // пустые keywords — пропускается
    'tag-sp': ['S&P 500', 'индекс S&P'],
    'tag-cbr': ['ЦБ РФ', 'ключевая ставка', 'ставка'],
  };
  // Автотеги фабрики: ~413 шт, уникальные keywords + общие пулы (дубли между тегами)
  for (let i = 0; i < 413; i++) {
    tags[`auto-${i}`] = [
      `ticker-${i}`,
      `company-${i}`,
      `эмитент-${i}`,
      `sector-${i % 50}`,
      `bench-${i % 30}`,
      `region-${i % 400}`,
      `geo-${i % 300}`,
      `shared-${i % 12}`, // пул из 12 общих keywords — каждый в ~34 тегах
    ];
  }
  return tags;
}

function countUniqueKeywords(tags: Record<string, string[]>): number {
  const set = new Set<string>();
  for (const kws of Object.values(tags)) {
    for (const kw of kws) set.add(kw.toLowerCase());
  }
  return set.size;
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NEAR_MISSES = ['погасить', 'газета', 'аэропорт', 'нефтяной', 'магнитола', 'компаньон', 'крауд'];
const FILLER = [
  'Рынки закрылись в плюсе на фоне макроstatистики',
  'Инвесторы оценивают риски геополитики',
  'Обзор дня: макроэкономика и корпоративные новости',
  'Торги на бирже прошли с повышенной волатильностью',
];

function randomCase(s: string, rnd: () => number): string {
  if (s.length < 2) return s;
  const mode = Math.floor(rnd() * 3);
  if (mode === 0) return s;
  if (mode === 1) return s.toUpperCase();
  return s[0].toUpperCase() + s.slice(1);
}

function buildArticles(n: number, tags: Record<string, string[]>, seed: number): string[] {
  const rnd = mulberry32(seed);
  const allKeywords = Object.values(tags).flat().filter(k => k.length > 0);
  const articles: string[] = [];
  for (let i = 0; i < n; i++) {
    const parts: string[] = [];
    const roll = rnd();
    if (roll < 0.65) {
      // статья с 1-3 попаданиями keywords (разный регистр/пунктуация)
      const hits = 1 + Math.floor(rnd() * 3);
      for (let h = 0; h < hits; h++) {
        const kw = randomCase(allKeywords[Math.floor(rnd() * allKeywords.length)], rnd);
        const tpl = Math.floor(rnd() * 5);
        if (tpl === 0) parts.push(`${kw}: итоги недели`);
        else if (tpl === 1) parts.push(`Цены на ${kw} выросли на ${1 + Math.floor(rnd() * 9)}%`);
        else if (tpl === 2) parts.push(`Отчётность по ${kw}, прогнозы аналитиков`);
        else if (tpl === 3) parts.push(`«${kw}» — главное событие дня`);
        else parts.push(`Рынок ждёт ${kw} в Q${1 + Math.floor(rnd() * 4)}`);
      }
    } else if (roll < 0.9) {
      // near-miss: подстрока keyword без границы слова
      const nm = NEAR_MISSES[Math.floor(rnd() * NEAR_MISSES.length)];
      parts.push(`Сообщение про ${nm} в деловой повестке`);
      parts.push(FILLER[Math.floor(rnd() * FILLER.length)]);
    } else {
      parts.push(FILLER[Math.floor(rnd() * FILLER.length)]);
    }
    articles.push(parts.join('. ') + '.');
  }
  return articles;
}

// ═══════════════════════════════════════════════════════════════════════════
// Подмена лоадера тегов (без PG)
// ═══════════════════════════════════════════════════════════════════════════

let fakeTags: Record<string, string[]> = {};
const originalGetAllUserDefinedTags = tagManager.getAllUserDefinedTags;
tagManager.getAllUserDefinedTags = async () => fakeTags;

async function prime(tags: Record<string, string[]>): Promise<void> {
  fakeTags = tags;
  matcher.invalidateUserTagsCache();
  await matcher.matchTagsByKeywords('prime'); // форсирует пересборку кэша+индекса
}

// ═══════════════════════════════════════════════════════════════════════════
// Сценарии
// ═══════════════════════════════════════════════════════════════════════════

(async () => {
  const tagSet = buildTagSet();
  const tagCount = Object.keys(tagSet).length;
  const uniqueKw = countUniqueKeywords(tagSet);
  console.log(`── фикстура: ${tagCount} тегов, ${uniqueKw} уникальных keywords ──`);
  check('набор ≥ 400 тегов', tagCount >= 400, tagCount);
  check('уникальных keywords ≥ 2000', uniqueKw >= 2000, uniqueKw);

  console.log('── обязательные кейсы (явные ожидания, не только сверка с reference) ──');
  await prime(tagSet);

  let r = await matcher.matchTagsByKeywords('Банк решил погасить облигации досрочно');
  check('«газ» НЕ матчит «погасить»', !r.includes('tag-gaz'), r);

  r = await matcher.matchTagsByKeywords('АО «Газпром» опубликовало отчётность');
  check('«ао» матчит «АО» (кириллический фолдинг)', r.includes('tag-ao'), r);
  r = await matcher.matchTagsByKeywords('аэропорт закрыт на ремонт');
  check('«ао» НЕ матчит «аэропорт»', !r.includes('tag-ao'), r);

  r = await matcher.matchTagsByKeywords('Нефть и OIL растут на мировых рынках');
  check('mixed ru/en: «нефть» + «OIL» (регистр) матчат ru- и en-теги',
    r.includes('tag-neft-export') && r.includes('tag-oil-en'), r);

  r = await matcher.matchTagsByKeywords('ММК (магнитка) увеличила выпуск стали');
  check('keyword со спецсимволами «ММК (магнитка)» матчится', r.includes('tag-mmk'), r);

  r = await matcher.matchTagsByKeywords('нефть: цены на мировых рынках');
  check('один keyword в нескольких тегах → оба tagId (дедуп)',
    r.includes('tag-neft-export') && r.includes('tag-neft-etf'), r);
  check('«бензин» в двух тегах → оба tagId',
    (await matcher.matchTagsByKeywords('бензин подорожал')).includes('tag-neft-etf') &&
    (await matcher.matchTagsByKeywords('бензин подорожал')).includes('tag-benzin'));

  const beforeEmpty = matcher.getCompiledKeywordIndex();
  check('тег с пустыми keywords в tagOrder, но без записей в keywords-мапе',
    beforeEmpty.tagOrder.includes('tag-empty') &&
    ![...beforeEmpty.keywords.values()].some(e => e.tagIds.includes('tag-empty')));

  r = await matcher.matchTagsByKeywords('S&P 500 обновил исторический максимум');
  check('escape: «S&P» матчит «S&P 500»', r.includes('tag-sp'), r);

  console.log('── идентичность выдачи 1:1: reference (ДО) vs новый, ≥200 статей ──');
  const articles = buildArticles(240, tagSet, 42);
  check('сгенерировано ≥200 статей', articles.length >= 200, articles.length);
  let mismatches = 0;
  for (let i = 0; i < articles.length; i++) {
    const expected = matchTagsRef(articles[i], tagSet);
    const actual = await matcher.matchTagsByKeywords(articles[i]);
    if (JSON.stringify(expected) !== JSON.stringify(actual)) {
      mismatches++;
      if (mismatches <= 3) {
        bad(`статья #${i} расходится`, { text: articles[i].slice(0, 80), expected, actual });
      }
    }
  }
  check(`matched-наборы совпадают 1:1 (порядок + состав, ${articles.length} статей)`, mismatches === 0, mismatches);

  console.log('── юнит: invalidateUserTagsCache пересобирает compiled-индекс ──');
  await prime({ 'old-tag': ['старое-слово'] });
  check('до смены: матчит old-tag',
    (await matcher.matchTagsByKeywords('старое-слово в тексте')).includes('old-tag'));
  const sizeBefore = matcher.getCompiledKeywordIndex().keywords.size;
  await prime({ 'new-tag': ['новое-слово', 'ещё-одно'] });
  const idx = matcher.getCompiledKeywordIndex();
  check('после invalidate: index пересобран (size вырос 1→2)', idx.keywords.size === sizeBefore + 1, { sizeBefore, after: idx.keywords.size });
  check('после invalidate: tagOrder = новый набор', JSON.stringify(idx.tagOrder) === JSON.stringify(['new-tag']), idx.tagOrder);
  r = await matcher.matchTagsByKeywords('текст про новое-слово');
  check('после invalidate: матчит new-tag, не old-tag', r.includes('new-tag') && !r.includes('old-tag'), r);

  console.log('── юнит: TTL-перечитка в getCachedUserTags тоже пересобирает индекс ──');
  await prime({ 'ttl-a': ['альфа-ключ'] });
  check('TTL: начальное состояние = ttl-a',
    (await matcher.matchTagsByKeywords('альфа-ключ')).includes('ttl-a'));
  fakeTags = { 'ttl-b': ['бета-ключ'] };
  // кэш ещё валиден — перечитки быть не должно
  r = await matcher.matchTagsByKeywords('бета-ключ');
  check('TTL: до истечения — старый набор (ttl-b не матчит)', !r.includes('ttl-b'), r);
  // форсируем истечение TTL (60s) — следующий вызов перечитает и пересоберёт
  matcher.__setUserTagsCacheTimeForTests(Date.now() - 120 * 1000);
  r = await matcher.matchTagsByKeywords('текст с бета-ключ');
  check('TTL: после истечения — пересборка, матчит ttl-b', r.includes('ttl-b'), r);
  check('TTL: tagOrder обновлён', JSON.stringify(matcher.getCompiledKeywordIndex().tagOrder) === JSON.stringify(['ttl-b']));

  console.log('── fallback без lookbehind (catch при new RegExp) ──');
  const NativeRegExp = global.RegExp;
  const StubRegExp: any = function (pattern: any, flags: any) {
    if (typeof pattern === 'string' && pattern.includes('(?<!')) {
      throw new SyntaxError('lookbehind not supported (test stub)');
    }
    return new NativeRegExp(pattern, flags);
  };
  StubRegExp.prototype = NativeRegExp.prototype;
  let fallbackChecked = 0;
  let fallbackMismatches = 0;
  try {
    global.RegExp = StubRegExp;
    compiledRef.clear();
    const fallbackIndex = matcher.compileKeywords(tagSet);
    for (const article of articles.slice(0, 120)) {
      const expected = matchTagsRef(article, tagSet); // reference тоже в fallback
      const actual = matcher.matchKeywordsCompiled(article, fallbackIndex);
      fallbackChecked++;
      if (JSON.stringify(expected) !== JSON.stringify(actual)) {
        fallbackMismatches++;
        if (fallbackMismatches <= 3) {
          bad('fallback: статья расходится', { article: article.slice(0, 60), expected, actual });
        }
      }
    }
  } finally {
    global.RegExp = NativeRegExp;
  }
  check(`fallback: includes-семантика 1:1 с reference (${fallbackChecked} статей)`, fallbackMismatches === 0, fallbackMismatches);

  console.log('── бенч: 1000 статей × ~423 тега (~2000 uniqueKw), ДО vs ПОСЛЕ ──');
  const benchArticles = buildArticles(1000, tagSet, 7);
  matcher.resetTagMatcherMetrics();

  compiledRef.clear();
  const t0 = Date.now();
  for (const a of benchArticles) matchTagsRef(a, tagSet);
  const refMs = Date.now() - t0;

  await prime(tagSet);
  matcher.resetTagMatcherMetrics();
  const t1 = Date.now();
  for (const a of benchArticles) matcher.matchKeywordsCompiled(a, matcher.getCompiledKeywordIndex());
  const newMs = Date.now() - t1;
  const metrics = matcher.getTagMatcherMetrics();
  matcher.resetTagMatcherMetrics();

  const totalKwPairs = Object.values(tagSet).reduce((acc, kws) => acc + kws.length, 0);
  console.log(`  reference: ${refMs}ms (${benchArticles.length} ст. × ${totalKwPairs} пар «тег×keyword», regex.test каждую)`);
  console.log(`  новый:     ${newMs}ms (includes-фильтр + ${metrics.regexTests} regexTests на ${uniqueKw} uniqueKw)`);
  const ratio = refMs > 0 ? newMs / refMs : 0;
  console.log(`  ratio: ${(ratio * 100).toFixed(1)}% (цель ≤ 10%)`);
  check('новая логика ≤ 10% от reference', ratio <= 0.10, ratio);
  check('regexTests на статью сократились (includes-гейт работает)',
    metrics.regexTests < totalKwPairs, { regexTests: metrics.regexTests, totalKwPairs });

  // restore
  tagManager.getAllUserDefinedTags = originalGetAllUserDefinedTags;

  console.log(`\n${failed === 0 ? 'ALL PASSED' : 'FAILED'} — ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(err => {
  console.error('TEST CRASH:', err);
  process.exit(1);
});

export {};
