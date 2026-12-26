/**
 * =============================================================================
 * PULSE — ТЗ-290 Задача 2: boot-grace NewsProcessor (grace-чит батча)
 * =============================================================================
 *
 * Критерий ТЗ-290 §3.2: в boot-grace (BOOT_GRACE_MIN, default 20 мин) NewsProcessor
 * берёт батч NEWS_PROCESSOR_BOOT_CHUNK (default 5, < обычного 15) и пишет
 * `[BootGrace] active (news-processor)` при первом тике в окне.
 *
 * Мок — минимально инвазивно (паттерн dbPools.tz289): Module._load подменяет
 * только внешние зависимости процессора (db, LLM-реестр, translate, sse/push,
 * enrichment/clustering/match). Без PostgreSQL.
 *
 * Запуск: npx ts-node src/tests/newsProcessorGrace.tz290.test.ts
 */

// ─── Env ДО любых require ───────────────────────────────────────────────────
process.env.USE_SQLITE = 'false';
process.env.BOOT_QUIET_MIN = '10';
process.env.BOOT_GRACE_MIN = '1';      // 60 сек — сценарий «в grace»
process.env.NEWS_PROCESSOR_BOOT_CHUNK = ''; // дефолт 5
process.env.BOOT_PROCESSOR_DELAY_MS = '';

// ─── Фейковый db ────────────────────────────────────────────────────────────
const calls: Array<{ text: string; params?: any[] }> = [];
let rawRows: any[] = [];

async function fakeQuery(text: string, params?: any[]) {
  calls.push({ text, params });
  if (/INSERT INTO cron_locks/.test(text)) {
    // locked_by приходит params[1] (INSTANCE_ID) — лок воркера всегда свой
    return { rows: [{ locked_by: params?.[1] }], rowCount: 1 };
  }
  if (/LIMIT \$1\s*\n\s*FOR UPDATE/.test(text)) {
    return { rows: rawRows, rowCount: rawRows.length };
  }
  return { rows: [], rowCount: 0 };
}

// ─── Стабы зависимостей процессора ──────────────────────────────────────────
const stubs: Record<string, any> = {
  '../config/db': { query: fakeQuery, pool: null },
  './smartTagMatcher': {
    smartMatchTagsBatch: async (items: any[]) => items.map(() => []),
    analyzeUnifiedBatch: async () => [],
    matchTagsByKeywords: async () => [],
    reportTagMatcherMetrics: () => {},
  },
  './tagManager': { getAllTagNames: async () => [] },
  './translate': { translateBatch: async (arr: any[]) => arr },
  './push': { sendNewArticlePush: async () => {} },
  './sse': { broadcastNews: () => {} },
  './enrichment': { populateNewsTagLinksBatch: async () => {} },
  './clustering': { embedAndClusterBatch: async () => {} },
  './education/match': { matchNewsToCourses: async () => {} },
  './llm/registry': { listAdapters: () => [] },
};

// eslint-disable-next-line @typescript-eslint/no-var-requires
const Module = require('module');
const origLoad = Module._load;
Module._load = function (request: string, parent: any, isMain: boolean) {
  if (stubs[request]) return stubs[request];
  // @ts-ignore — сохраняем исходную сигнатуру
  return origLoad.apply(this, arguments);
};

// ─── Test runner ────────────────────────────────────────────────────────────
let passed = 0;
let failed = 0;
const ok = (name: string) => { passed++; console.log(`  PASS  ${name}`); };
const bad = (name: string, detail?: any) => {
  failed++;
  console.log(`  FAIL  ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`);
};
function check(name: string, cond: boolean, detail?: any) {
  if (cond) ok(name); else bad(name, detail);
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function fresh(...moduleNames: string[]) {
  for (const key of Object.keys(require.cache)) {
    if (moduleNames.some(m => key.includes(m))) delete require.cache[key];
  }
}

function captureLogs(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: any[]) => { lines.push(args.map(String).join(' ')); };
  return { lines, restore: () => { console.log = orig; } };
}

function makeRawRows(n: number): any[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `article-${i + 1}`,
    title_original: `Title ${i + 1}`,
    summary_original: `Summary ${i + 1}`,
    lang_original: 'ru',
    source: 'test',
    source_id: 'src-1',
    content_hash: `hash-${i + 1}`,
    matched_tags: ['tag1'], // pre-matched → withTags, keyword-матчер не нужен
    published_at: new Date(),
    url: `https://example.com/${i + 1}`,
    source_count: 1,
  }));
}

/** LIMIT, которым selectRawArticles дёрнул БД (параметр $1 LIMIT-запроса). */
function selectLimit(): number | undefined {
  const call = calls.find(c => /LIMIT \$1\s*\n\s*FOR UPDATE/.test(c.text));
  return call?.params?.[0];
}

async function main() {
  console.log('── 1. В boot-grace: батч = NEWS_PROCESSOR_BOOT_CHUNK (5) ────────');
  rawRows = makeRawRows(2);
  fresh('services/newsProcessor', 'services/bootSchedule');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const np = require('../services/newsProcessor');
  const cap = captureLogs();
  await np.processRawArticles();
  cap.restore();

  check('selectRawArticles вызван с LIMIT=5 (boot chunk < обычных 15)', selectLimit() === 5, selectLimit());
  check('лог `[BootGrace] active (news-processor)` при первом тике',
    cap.lines.some(l => l.includes('[BootGrace] active (news-processor)')), cap.lines.filter(l => l.includes('BootGrace')));
  check('в логе grace указан chunk=5', cap.lines.some(l => l.includes('chunk=5')), cap.lines.filter(l => l.includes('BootGrace')));
  check('run завершился ([NewsProcessor] Done)', cap.lines.some(l => l.includes('[NewsProcessor] Done')), cap.lines.slice(-3));

  console.log('── 2. После boot-grace: обычный батч 15 ─────────────────────────');
  // grace 30 мс → к моменту run окно истекло
  process.env.BOOT_GRACE_MIN = '0.0005';
  rawRows = makeRawRows(2);
  calls.length = 0;
  fresh('services/newsProcessor', 'services/bootSchedule');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const np2 = require('../services/newsProcessor');
  await sleep(300); // grace (30мс) истёк
  const cap2 = captureLogs();
  await np2.processRawArticles();
  cap2.restore();

  check('selectRawArticles вызван с LIMIT=15 (обычный батч)', selectLimit() === 15, selectLimit());
  check('лог `[BootGrace] active` ОТСУТСТВУЕТ', !cap2.lines.some(l => l.includes('[BootGrace]')), cap2.lines.filter(l => l.includes('BootGrace')));
  check('run завершился ([NewsProcessor] Done)', cap2.lines.some(l => l.includes('[NewsProcessor] Done')), cap2.lines.slice(-3));

  console.log('── 3. NEWS_PROCESSOR_BOOT_CHUNK через env (cap < обычного) ──────');
  // чит 8: батч min(15, 8) = 8; grace снова активен
  process.env.BOOT_GRACE_MIN = '1';
  process.env.NEWS_PROCESSOR_BOOT_CHUNK = '8';
  rawRows = makeRawRows(2);
  calls.length = 0;
  fresh('services/newsProcessor', 'services/bootSchedule');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const np3 = require('../services/newsProcessor');
  const cap3 = captureLogs();
  await np3.processRawArticles();
  cap3.restore();
  check('NEWS_PROCESSOR_BOOT_CHUNK=8 → LIMIT=8', selectLimit() === 8, selectLimit());
  check('лог grace с chunk=8', cap3.lines.some(l => l.includes('chunk=8')), cap3.lines.filter(l => l.includes('BootGrace')));
  delete process.env.NEWS_PROCESSOR_BOOT_CHUNK;
}

main()
  .then(() => {
    console.log(`\n══ newsProcessorGrace.tz290: ${passed} passed, ${failed} failed ══`);
    process.exit(failed > 0 ? 1 : 0);
  })
  .catch((err) => {
    console.error('UNEXPECTED:', err);
    process.exit(1);
  });

// Модуль — чтобы локальные имена (passed/failed/check/...) не ушли
// в глобальную область и пересекутся с другими *.test.ts без ES-import.
export {};
