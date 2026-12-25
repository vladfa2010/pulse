/**
 * =============================================================================
 * PULSE — ТЗ-285: unit-тесты нормализации символов stripMic
 * =============================================================================
 * Запуск: npx ts-node src/tests/marketMap.tz285.test.ts
 */

// routes тянут auth (JWT_SECRET на этапе импорта) — задаём заглушку до require.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { stripMic } = require('../routes/marketMap');

let passed = 0;
let failed = 0;
const ok = (name: string) => { passed++; console.log(`  PASS  ${name}`); };
const bad = (name: string, detail?: any) => { failed++; console.log(`  FAIL  ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`); };
function check(name: string, cond: boolean, detail?: any) {
  if (cond) ok(name); else bad(name, detail);
}

console.log('── stripMic (@MISX → тикер) ─────────────────────────────────────');
check('GTRK@MISX → GTRK', stripMic('GTRK@MISX') === 'GTRK');
check('SBER@MISX → SBER', stripMic('SBER@MISX') === 'SBER');
check('TSLA-RM@MISX → TSLA-RM (дефис сохраняется)', stripMic('TSLA-RM@MISX') === 'TSLA-RM');
check('BABA-RM → BABA-RM (без суффикса как есть)', stripMic('BABA-RM') === 'BABA-RM');
check('идемпотентность: stripMic(stripMic(x)) === stripMic(x)', stripMic(stripMic('GAZP@MISX')) === 'GAZP');
check('@ в начале не режет пустоту', stripMic('@MISX') === '@MISX');
check('пустая строка', stripMic('') === '');

console.log(`\n${failed === 0 ? 'ALL PASSED' : 'FAILED'} — ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);

export {};
