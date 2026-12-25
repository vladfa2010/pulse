/**
 * =============================================================================
 * PULSE — TZ-283: unit-тесты маппинга тег→инструмент и недельной математики
 * =============================================================================
 * Запуск: npx ts-node src/tests/tagFeed.tz283.test.ts
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { parseTagInstrument } = require('../services/tagInstrument');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { previousWeekStartMsk, mskTodayOf } = require('../services/tagWeeklySummary');

let passed = 0;
let failed = 0;
const ok = (name: string) => { passed++; console.log(`  PASS  ${name}`); };
const bad = (name: string, detail?: any) => { failed++; console.log(`  FAIL  ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`); };
function check(name: string, cond: boolean, detail?: any) {
  if (cond) ok(name); else bad(name, detail);
}

console.log('── parseTagInstrument (enriched_data → инструмент) ──────────────');
check('symbol TICKER@MIC', JSON.stringify(parseTagInstrument({ symbol: 'BZ@SPBX' })) === JSON.stringify({ ticker: 'BZ', mic: 'SPBX' }));
check('ticker+mic', JSON.stringify(parseTagInstrument({ ticker: 'SBER', mic: 'MISX' })) === JSON.stringify({ ticker: 'SBER', mic: 'MISX' }));
check('JSON-строка enriched_data', JSON.stringify(parseTagInstrument('{"symbol":"GOLD@SPBX"}')) === JSON.stringify({ ticker: 'GOLD', mic: 'SPBX' }));
check('symbol без @ → null', parseTagInstrument({ symbol: 'BZ' }) === null);
check('symbol с лишним @ → null', parseTagInstrument({ symbol: 'A@B@C' }) === null);
check('пустой объект → null', parseTagInstrument({}) === null);
check('null → null', parseTagInstrument(null) === null);
check('битый JSON-строка → null', parseTagInstrument('{oops') === null);
check('только ticker без mic → null', parseTagInstrument({ ticker: 'SBER' }) === null);

console.log('── previousWeekStartMsk (пн предыдущей недели, MSK) ─────────────');
// 2026-12-25 — пятница (UTC). В МСК тоже 25.12 при дневном времени.
const fri = new Date('2026-12-25T12:00:00Z');
check('пятница 25.12 → пн 14.12', previousWeekStartMsk(fri) === '2026-12-14', previousWeekStartMsk(fri));
const mon = new Date('2026-12-21T06:00:00Z'); // 09:00 МСК понедельник
check('понедельник 21.12 (утро МСК) → пн 14.12', previousWeekStartMsk(mon) === '2026-12-14', previousWeekStartMsk(mon));
const sun = new Date('2026-12-27T20:00:00Z'); // 23:00 МСК воскресенье
check('воскресенье 27.12 (вечер МСК) → пн 14.12', previousWeekStartMsk(sun) === '2026-12-14', previousWeekStartMsk(sun));
const monLate = new Date('2026-12-21T21:30:00Z'); // 00:30 МСК вторника
check('вторник 00:30 МСК → пн 14.12', previousWeekStartMsk(monLate) === '2026-12-14', previousWeekStartMsk(monLate));

console.log('── mskTodayOf ───────────────────────────────────────────────────');
check('UTC 21:30 21.12 → 22.12 МСК', mskTodayOf(new Date('2026-12-21T21:30:00Z')) === '2026-12-22', mskTodayOf(new Date('2026-12-21T21:30:00Z')));
check('UTC 12:00 21.12 → 21.12 МСК', mskTodayOf(new Date('2026-12-21T12:00:00Z')) === '2026-12-21');

console.log(`\n${failed === 0 ? 'ALL PASSED' : 'FAILED'} — ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);

export {};
