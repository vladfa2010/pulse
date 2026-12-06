/**
 * =============================================================================
 * PULSE — ТЗ-255: тест parseChangePct — watchlist changePct не всегда 0
 * =============================================================================
 *
 * Чистый юнит-прогон: без HTTP и БД.
 * Фикстура реального ответа Finam proto Quote: change (15), close (14).
 *
 * Запуск:  npx ts-node src/tests/finamChangePct.tz255.test.ts
 */

import { parseChangePct } from '../services/market/finamMarketAdapter';

let passed = 0;
let failed = 0;
const ok = (name: string) => { passed++; console.log(`  PASS  ${name}`); };
const bad = (name: string, detail?: any) => { failed++; console.log(`  FAIL  ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`); };

function check(name: string, cond: boolean, detail?: any) {
  if (cond) ok(name); else bad(name, detail);
}

// ─── 1. Реальная фикстура ───────────────────────────────────────────────────
{
  const quote = { change: { value: '1.5' }, close: { value: '276.54' } };
  const pct = parseChangePct(quote);
  check('change=1.5, close=276.54 → ~+0.54%', Math.abs(pct - 0.5425) < 0.01, pct);
}

// ─── 2. Отрицательное изменение ─────────────────────────────────────────────
{
  const quote = { change: { value: '-2.0' }, close: { value: '100.0' } };
  const pct = parseChangePct(quote);
  check('change=-2.0, close=100 → -2.0%', Math.abs(pct - (-2.0)) < 0.01, pct);
}

// ─── 3. Пустой quote → 0 ───────────────────────────────────────────────────
{
  check('null → 0', parseChangePct(null) === 0);
  check('undefined → 0', parseChangePct(undefined) === 0);
  check('{} → 0', parseChangePct({}) === 0);
}

// ─── 4. close = 0 → 0 (деление на ноль защищено) ───────────────────────────
{
  const quote = { change: { value: '1.5' }, close: { value: '0' } };
  check('close=0 → 0', parseChangePct(quote) === 0);
}

// ─── 5. Строковые значения без обёртки value ────────────────────────────────
{
  const quote = { change: '1.5', close: '276.54' };
  const pct = parseChangePct(quote);
  check('строки без value → ~+0.54%', Math.abs(pct - 0.5425) < 0.01, pct);
}

console.log(`\nfinamChangePct: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);

export {};
