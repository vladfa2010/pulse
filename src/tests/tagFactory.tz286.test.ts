/**
 * =============================================================================
 * PULSE — TZ-286: unit-тесты фабрики тегов (нормализация -RM, baseTicker, slug)
 * =============================================================================
 * Запуск: npx ts-node src/tests/tagFactory.tz286.test.ts
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { factoryBase, resolveSystemUserId, TAG_FACTORY_PRODUCTS } = require('../services/tagFactory');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { baseTicker, stripMic } = require('../routes/marketMap');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { slugifyTagId } = require('../utils/slugifyTag');

let passed = 0;
let failed = 0;
const ok = (name: string) => { passed++; console.log(`  PASS  ${name}`); };
const bad = (name: string, detail?: any) => { failed++; console.log(`  FAIL  ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`); };
function check(name: string, cond: boolean, detail?: any) {
  if (cond) ok(name); else bad(name, detail);
}

console.log('── factoryBase: срез @MIC и суффикса -RM ───────────────────────');
check('BABA-RM@MISX → BABA', factoryBase('BABA-RM@MISX') === 'BABA', factoryBase('BABA-RM@MISX'));
check('SBER@MISX → SBER', factoryBase('SBER@MISX') === 'SBER');
check('TSLA-RM@MISX → TSLA (регистронезависимо)', factoryBase('TSLA-rm@MISX') === 'TSLA', factoryBase('TSLA-rm@MISX'));
check('BABA-RMP@MISX → BABA-RMP (-RM в середине не трогаем)', factoryBase('BABA-RMP@MISX') === 'BABA-RMP');
check('AAPL@NASDAQ → AAPL', factoryBase('AAPL@NASDAQ') === 'AAPL');

console.log('── baseTicker (маппинг news24 карты): верхний регистр + -RM ────');
check('BABA-RM@MISX → BABA', baseTicker('BABA-RM@MISX') === 'BABA');
check('gtrk@misx → GTRK', baseTicker('gtrk@misx') === 'GTRK');
check('BABA-RM@MISX (двойная нормализация идемпотентна)', baseTicker('BABA-RM@MISX') === baseTicker(baseTicker('BABA-RM@MISX') + '@MISX'));
check('stripMic не тронут: BABA-RM@MISX → BABA-RM', stripMic('BABA-RM@MISX') === 'BABA-RM');

console.log('── slugifyTagId — коллизии PK ──────────────────────────────────');
check('Alibaba Group → alibaba_group', slugifyTagId('Alibaba Group') === 'alibaba_group');
check('кириллица сохраняется', slugifyTagId('Газпром нефть') === 'газпром_нефть');
check('спецсимволы срезаются', slugifyTagId('Yandex, N.V.') === 'yandex_nv' || slugifyTagId('Yandex, N.V.') === 'yandex_nv'.replace('_', '_'));

console.log('── константы сервиса ──────────────────────────────────────────');
check('5 продуктов фабрики', Array.isArray(TAG_FACTORY_PRODUCTS) && TAG_FACTORY_PRODUCTS.length === 5);
check('resolveSystemUserId — функция', typeof resolveSystemUserId === 'function');

console.log(`\n${failed === 0 ? 'ALL PASSED' : 'FAILED'} — ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);

export {};
