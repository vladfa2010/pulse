/**
 * =============================================================================
 * PULSE — ТЗ-280: публичные ручки терминала «ИИ хедж-фонд» (гейт ai_fund)
 * =============================================================================
 *
 * Запуск: npm run build && npx ts-node --transpile-only src/tests/hedgeFund.tz280.test.ts
 * SQLite в /tmp + express + реальные JWT. Finam в тесте недоступен (без ключа) —
 * покрываем гейтинг, валидацию и маппинг ошибок (503 finam_no_key через
 * sendMarketError); успешные пути с живым Finam проверяются на проде (критерии §6).
 */

import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';

process.env.USE_SQLITE = 'true';
process.env.JWT_SECRET = 'tz280-test-jwt-secret';
process.env.RESEND_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_BASE64 = '';
process.env.VAPID_PUBLIC_KEY = '';
process.env.VAPID_PRIVATE_KEY = '';
delete process.env.FINAM_MARKET_SECRET;

const tmpDb = path.join(os.tmpdir(), `tz280_hf_${process.pid}.db`);
process.env.SQLITE_FILE = tmpDb;

let passed = 0;
let failed = 0;
const ok = (n: string) => { passed++; console.log(`  PASS  ${n}`); };
const bad = (n: string, d?: any) => { failed++; console.log(`  FAIL  ${n}${d !== undefined ? ' — ' + JSON.stringify(d).slice(0, 300) : ''}`); };
const check = (n: string, c: boolean, d?: any) => { if (c) ok(n); else bad(n, d); };

async function main() {
  const { initSQLite, initSQLiteSchema } = require('../config/db-sqlite');
  const { query } = require('../config/db');
  const { invalidateFeaturesRegistryCache } = require('../services/subscription');
  await initSQLite();
  await initSQLiteSchema();

  console.log('── 0. Источники флага: boot-список + миграция ────────────────────');
  {
    const indexSrc = fs.readFileSync(path.join(__dirname, '..', 'index.ts'), 'utf8');
    check('boot-список index.ts содержит features_registry_ai_fund и subscription_plans_ai_fund',
      indexSrc.includes('features_registry_ai_fund') && indexSrc.includes('subscription_plans_ai_fund'));
    check('миграция src/migrations/hedge_fund_v1.sql существует и содержит ai_fund',
      fs.existsSync(path.join(__dirname, '..', 'migrations', 'hedge_fund_v1.sql')) &&
      fs.readFileSync(path.join(__dirname, '..', 'migrations', 'hedge_fund_v1.sql'), 'utf8').includes('ai_fund'));
  }

  console.log('── 1. Применение флага (SQL из boot-списка) и сидинг юзеров ──────');
  // Дублируем SQL boot-записей (initSQLiteSchema без boot-списка index.ts)
  await query(`INSERT OR IGNORE INTO features_registry (id, label, description) VALUES ('ai_fund', 'ИИ хедж-фонд', 'Доступ к терминалу ИИ хедж-фонда')`);
  await query(`UPDATE subscription_plans SET features = json_set(features, '$.ai_fund', json('true')) WHERE id IN ('premium', 'club') AND json_extract(features, '$.ai_fund') IS NULL`);
  invalidateFeaturesRegistryCache();

  const flagRow = await query(`SELECT is_active FROM features_registry WHERE id = 'ai_fund'`);
  const planFeature = async (id: string) => JSON.parse((await query(`SELECT features FROM subscription_plans WHERE id = $1`, [id])).rows[0]?.features || '{}');
  check('флаг ai_fund в реестре (is_active=1) и включён в premium как boolean true',
    flagRow.rows[0]?.is_active === 1 && (await planFeature('premium')).ai_fund === true,
    { flag: flagRow.rows[0] });
  check('club=true, free/pro без флага',
    (await planFeature('club')).ai_fund === true &&
    !(await planFeature('free')).ai_fund && !(await planFeature('pro')).ai_fund);

  const future = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
  await query(`INSERT INTO users (id, email, username, password_hash, is_admin, is_blocked, subscription_plan, subscription_expires_at) VALUES ('u-free', 'free@test.local', 'free', 'x', 0, 0, 'free', NULL)`);
  await query(`INSERT INTO users (id, email, username, password_hash, is_admin, is_blocked, subscription_plan, subscription_expires_at) VALUES ('u-premium', 'premium@test.local', 'premium', 'x', 0, 0, 'premium', $1)`, [future]);
  await query(`INSERT INTO users (id, email, username, password_hash, is_admin, is_blocked, subscription_plan, subscription_expires_at) VALUES ('u-club', 'club@test.local', 'club', 'x', 0, 0, 'club', $1)`, [future]);

  console.log('── 2. API: гейт 401/403, валидация, маппинг ошибок ───────────────');
  const express = require('express');
  const jwt = require('jsonwebtoken');
  const marketPublicRoutes = require('../routes/marketPublic').default;
  const app = express();
  app.use(express.json());
  app.use('/api/market', marketPublicRoutes);
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as any).port as number;
  const base = `http://127.0.0.1:${port}/api/market`;
  const token = (uid: string) => jwt.sign({ userId: uid, email: `${uid}@test.local` }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const getJson = async (url: string, t?: string): Promise<{ status: number; body: any; headers: any }> => {
    const res = await fetch(url, { headers: t ? { Authorization: `Bearer ${t}` } : {} });
    return { status: res.status, body: (await res.json()) as any, headers: res.headers };
  };

  const noAuthSearch = await getJson(`${base}/search?q=SBER`);
  const noAuthCandles = await getJson(`${base}/candles?symbol=SBER@MISX&tf=daily`);
  const noAuthQuote = await getJson(`${base}/quote?symbol=SBER@MISX`);
  check('гость → 401 на search/candles/quote',
    noAuthSearch.status === 401 && noAuthCandles.status === 401 && noAuthQuote.status === 401,
    { s: noAuthSearch.status, c: noAuthCandles.status, q: noAuthQuote.status });

  const freeSearch = await getJson(`${base}/search?q=SBER`, token('u-free'));
  const freeCandles = await getJson(`${base}/candles?symbol=SBER@MISX&tf=daily`, token('u-free'));
  const freeQuote = await getJson(`${base}/quote?symbol=SBER@MISX`, token('u-free'));
  check('Free → 403 с upgrade_required/min_plan=premium/min_price на всех трёх ручках',
    freeSearch.status === 403 && freeSearch.body?.upgrade_required === true &&
    freeSearch.body?.min_plan === 'premium' && typeof freeSearch.body?.min_price === 'number' &&
    freeSearch.body?.error?.includes('ИИ хедж-фонд') &&
    freeCandles.status === 403 && freeQuote.status === 403, freeSearch.body);

  const premSearch = await getJson(`${base}/search?q=SBER`, token('u-premium'));
  check('Premium без ключа Finam → гейт пройден, 503 finam_no_key через sendMarketError',
    premSearch.status === 503 && premSearch.body?.code === 'finam_no_key', premSearch.body);

  const shortQ = await getJson(`${base}/search?q=s`, token('u-premium'));
  check('search q<2 → 400', shortQ.status === 400, shortQ.body);

  const badSymbol = await getJson(`${base}/candles?symbol=SBER&tf=daily`, token('u-premium'));
  const badSymbolQuote = await getJson(`${base}/quote?symbol=a@b@c`, token('u-premium'));
  check('candles/quote: невалидный symbol → 400',
    badSymbol.status === 400 && badSymbolQuote.status === 400, { badSymbol: badSymbol.status, badSymbolQuote: badSymbolQuote.status });

  const m1 = await getJson(`${base}/candles?symbol=SBER@MISX&tf=m1`, token('u-premium'));
  check('tf=m1 → 400 unsupported_tf', m1.status === 400 && String(m1.body?.error || '').includes('unsupported_tf'), m1.body);

  const badDate = await getJson(`${base}/candles?symbol=SBER@MISX&tf=m5&date=24-12-2026`, token('u-premium'));
  const isoDate = await getJson(`${base}/candles?symbol=SBER@MISX&tf=m5&date=2026-12-24T10:00:00`, token('u-premium'));
  check('m5 с кривой датой и ISO-датetime → 400 (строгий формат YYYY-MM-DD)',
    badDate.status === 400 && isoDate.status === 400, { badDate: badDate.status, isoDate: isoDate.status });

  const m5NoKey = await getJson(`${base}/candles?symbol=SBER@MISX&tf=m5`, token('u-premium'));
  check('m5 без ключа Finam → 503 finam_no_key (дефолт даты отработал до провайдера)',
    m5NoKey.status === 503 && m5NoKey.body?.code === 'finam_no_key', m5NoKey.body);

  const quoteNoKey = await getJson(`${base}/quote?symbol=SBER@MISX`, token('u-premium'));
  check('quote без ключа Finam → 503 finam_no_key (пречек hasFinamKey, не 404)',
    quoteNoKey.status === 503 && quoteNoKey.body?.code === 'finam_no_key', quoteNoKey.body);

  const clubSearch = await getJson(`${base}/search?q=SBER`, token('u-club'));
  check('Club проходит гейт (503 finam_no_key, не 403)',
    clubSearch.status === 503 && clubSearch.body?.code === 'finam_no_key', clubSearch.body);

  console.log('── 3. is_active фичи отключает доступ (grace без перелогина) ─────');
  await query(`UPDATE features_registry SET is_active = 0 WHERE id = 'ai_fund'`);
  invalidateFeaturesRegistryCache();
  const disabledSearch = await getJson(`${base}/search?q=SBER`, token('u-premium'));
  check('is_active=0 → даже Premium получает 403 (проверка на каждый запрос)',
    disabledSearch.status === 403 && disabledSearch.body?.upgrade_required === true, disabledSearch.body);
  await query(`UPDATE features_registry SET is_active = 1 WHERE id = 'ai_fund'`);
  invalidateFeaturesRegistryCache();
  const restored = await getJson(`${base}/search?q=SBER`, token('u-premium'));
  check('возврат is_active=1 → снова 503 finam_no_key (гейт пройден)',
    restored.status === 503 && restored.body?.code === 'finam_no_key', restored.body);

  console.log('── 4. requireFeatureGate + strict quote (коллизия имён / маскировка ошибок) ──');
  {
    const mw = require('../middleware/requireFeatureGate');
    const sub = require('../services/subscription');
    const mrouter = require('../services/market/marketRouter');
    check('marketRouter.getCurrentPriceStrict пробрасывает finam_no_key (не маскирует под 404)',
      typeof mrouter.getCurrentPriceStrict === 'function' &&
      await mrouter.getCurrentPriceStrict('MISX', 'SBER').then(() => false).catch((e: any) => e?.code === 'finam_no_key'));
    check('getCurrentPriceStrict через алиас MOEX тоже пробрасывает код ошибки',
      await mrouter.getCurrentPriceStrict('MOEX', 'SBER').then(() => false).catch((e: any) => e?.code === 'finam_no_key'));
    check('middleware/requireFeatureGate экспортирует requireFeatureGate; subscription.requireFeature — другой контракт',
      typeof mw.requireFeatureGate === 'function' && typeof sub.requireFeature === 'function' &&
      mw.requireFeatureGate !== sub.requireFeature);
    const gate = mw.requireFeatureGate('ai_fund', 'ИИ хедж-фонд');
    const fakeRes: any = { statusCode: 0, body: null as any, status(c: number) { this.statusCode = c; return this; }, json(b: any) { this.body = b; return this; } };
    let nexted = false;
    await gate({ user: { userId: 'u-free', email: 'f@t' } } as any, fakeRes, () => { nexted = true; });
    check('requireFeatureGate прямым вызовом: Free → 403 + upgrade-поля, next не вызван',
      !nexted && fakeRes.statusCode === 403 && fakeRes.body?.upgrade_required === true, fakeRes.body);
  }

  server.close();
  try { fs.unlinkSync(tmpDb); } catch { /* noop */ }
  console.log(`\nИтого: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
