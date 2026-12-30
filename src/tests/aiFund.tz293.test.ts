/**
 * =============================================================================
 * PULSE — ТЗ-293: «ИИ-фонд» (TradingAgents) — gate, квоты, rewrite-мапа, прокси
 * =============================================================================
 *
 * Критерии ТЗ-293 §7:
 *   2.  Gate: premium да / club (тариф+ручная выдача) да / free нет (403
 *       ai_fund_locked) / гость 401.
 *   8.  Rewrite-мапа полна: '["'`]/api/' на отданном HTML = 0, инжект на месте.
 *   1в. Квота: 10-й прогон premium ок, 11-й → 429 ai_fund_quota (+resets_at),
 *       сброс дня; club — 15 (решение владельца ТЗ-293 v3.1); env-override
 *       AI_FUND_QUOTA_PREMIUM.
 *
 * Без docker-PG: 'pg' подменяется фейком через Module._load (паттерн
 * dbPools.tz289). Прокси тестируется против локального http-сервера на
 * ephemeral-порту (живой 7102 не нужен) + 502 при недоступном движке.
 *
 * Запуск: npx ts-node src/tests/aiFund.tz293.test.ts
 */

// ─── Env ДО любых require ───────────────────────────────────────────────────
process.env.USE_SQLITE = 'false';
process.env.DATABASE_URL = 'postgres://pulse:secret@localhost:5432/pulse_tz293';
process.env.JWT_SECRET = 'tz293-test-secret';
// ИБ-фикс (ТЗ-293): общий секрет backend→движок — прокси должен ставить
// заголовок x-ta-shared из env; патч в смоуке тоже его требует.
process.env.TA_SHARED_SECRET = 'tz293-test-shared-secret';

// ─── Фейк 'pg' ─────────────────────────────────────────────────────────────
const USERS: Record<string, { plan: string; expiresAt?: Date }> = {
  'u-premium': { plan: 'premium' },
  'u-club': { plan: 'club' },
  'u-pro': { plan: 'pro' },
  'u-free': { plan: 'free' },
  'u-club-manual': { plan: 'free' }, // ручная клубная выдача админа
  // grace-aware лимит (ревизия архитектора): подписка истекла, но в grace (3 дня)
  'u-premium-grace': { plan: 'premium', expiresAt: new Date(Date.now() - 24 * 3600 * 1000) },
  // подписка истекла давно — grace кончился
  'u-premium-dead': { plan: 'premium', expiresAt: new Date(Date.now() - 10 * 24 * 3600 * 1000) },
};
const MANUAL_CLUB = new Set(['u-club-manual']);
const PLANS: Array<Record<string, any>> = [
  { id: 'free', name: 'Free', price: 0, plan_level: 0, display_order: 1, is_active: true, deleted_at: null, features: {} },
  { id: 'premium', name: 'Premium', price: 990, plan_level: 2, display_order: 3, is_active: true, deleted_at: null, features: { ai_fund: true } },
  { id: 'club', name: 'Club', price: 2500, plan_level: 3, display_order: 4, is_active: true, deleted_at: null, features: { ai_fund: true, club_access: true } },
  { id: 'pro', name: 'Pro', price: 2500, plan_level: 4, display_order: 5, is_active: true, deleted_at: null, features: { ai_fund: true } },
];

class FakePool {
  static instances: FakePool[] = [];
  static usage = new Map<string, number>(); // userId → runs сегодня (симуляция дня)

  options: any;
  queries: Array<{ text: string; params?: any[] }> = [];
  totalCount = 0;
  idleCount = 0;
  waitingCount = 0;

  constructor(options: any) {
    this.options = options;
    FakePool.instances.push(this);
  }

  on(_event: string, _cb: (...args: any[]) => void): void {}

  query(text: string, params?: any[]) {
    this.queries.push({ text, params });
    const p = params || [];

    if (/^SHOW statement_timeout/.test(text)) {
      return Promise.resolve({ rows: [{ statement_timeout: '30s' }], rowCount: 1 });
    }
    // getUserSubscription: SELECT subscription_plan, ... FROM users WHERE id = $1
    if (text.includes('FROM users WHERE id = $1')) {
      const u = USERS[String(p[0])];
      if (!u) return Promise.resolve({ rows: [], rowCount: 0 }); // гость/неизвестный
      return Promise.resolve({
        rows: [{
          subscription_plan: u.plan,
          subscription_active: !u.expiresAt || u.expiresAt.getTime() > Date.now(),
          subscription_expires_at: u.expiresAt || new Date(Date.now() + 30 * 86400000),
          subscription_auto_renew: false,
          scheduled_plan_downgrade: null,
        }],
        rowCount: 1,
      });
    }
    // getAllPlansCached / getActivePlans: SELECT * FROM subscription_plans ...
    if (text.includes('FROM subscription_plans')) {
      return Promise.resolve({ rows: PLANS, rowCount: PLANS.length });
    }
    // loadFeaturesRegistry
    if (text.includes('FROM features_registry')) {
      return Promise.resolve({
        rows: [
          { id: 'ai_fund', label: 'ИИ-фонд', description: 'x', is_active: true },
          { id: 'club_access', label: 'Club доступ', description: 'x', is_active: true },
        ],
        rowCount: 2,
      });
    }
    // Ручная клубная выдача (hasClubAccess)
    if (text.includes('FROM telegram_club_members')) {
      return Promise.resolve({
        rows: MANUAL_CLUB.has(String(p[0])) ? [{ ok: 1 }] : [],
        rowCount: 0,
      });
    }
    // ─── Квоты (ТЗ-293 Задача 1в) ────────────────────────────────────────
    if (text.includes('UPDATE ai_fund_usage')) {
      // refund квоты (ревизия архитектора): декремент не ниже 0
      const userId = String(p[0]);
      const used = FakePool.usage.get(userId) || 0;
      FakePool.usage.set(userId, Math.max(0, used - 1));
      return Promise.resolve({ rows: [], rowCount: 0 });
    }
    if (text.includes('INSERT INTO ai_fund_usage')) {
      const userId = String(p[0]);
      const limit = Number(p[1]);
      const used = FakePool.usage.get(userId) || 0;
      if (used >= limit) return Promise.resolve({ rows: [], rowCount: 0 });
      FakePool.usage.set(userId, used + 1);
      return Promise.resolve({ rows: [{ runs: used + 1 }], rowCount: 1 });
    }
    if (text.includes('SELECT runs FROM ai_fund_usage')) {
      return Promise.resolve({ rows: [{ runs: FakePool.usage.get(String(p[0])) || 0 }], rowCount: 1 });
    }
    if (text.includes('date_trunc')) { // next-midnight MSK
      return Promise.resolve({ rows: [{ resets_at: new Date('2026-12-28T00:00:00+03:00') }], rowCount: 1 });
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  }

  connect() {
    return Promise.resolve({
      query: (_t: string, _p?: any[]) => Promise.resolve({ rows: [], rowCount: 0 }),
      release: () => {},
    });
  }
}

const fakePg = { Pool: FakePool };

// eslint-disable-next-line @typescript-eslint/no-var-requires
const Module = require('module');
const origLoad = Module._load;
Module._load = function (request: string, parent: any, isMain: boolean) {
  if (request === 'pg') return fakePg;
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

/** Минимальный mock Express-ответа. */
function makeRes() {
  const res: any = {
    statusCode: 200,
    body: undefined as any,
    headers: {} as Record<string, string>,
    headersSent: false,
    status(code: number) { res.statusCode = code; return res; },
    json(payload: any) { res.body = payload; res.headersSent = true; return res; },
    send(payload: any) { res.body = payload; res.headersSent = true; return res; },
    setHeader(k: string, v: string) { res.headers[k] = v; },
    end() { res.headersSent = true; },
    destroy() {},
  };
  return res;
}

/** Вызывает middleware и ждёт завершения (next/response). */
function runMiddleware(mw: any, req: any): Promise<{ statusCode: number; body: any; nexted: boolean }> {
  return new Promise((resolve, reject) => {
    const res = makeRes();
    const t = setTimeout(() => reject(new Error('middleware timeout')), 3000);
    mw(req, res, () => {
      clearTimeout(t);
      resolve({ statusCode: res.statusCode, body: res.body, nexted: true });
    });
    // json/send резолвятся микротаской позже await'ов внутри middleware
    setImmediate(() => {
      setImmediate(() => {
        if (res.headersSent) {
          clearTimeout(t);
          resolve({ statusCode: res.statusCode, body: res.body, nexted: false });
        }
      });
    });
  });
}

async function main() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const gateMod = require('../middleware/requireAiFundGate');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const quotaMod = require('../middleware/aiFundQuota');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const aiFund = require('../routes/aiFund');

  console.log('── 1. Gate (ТЗ-293 Задача 2): premium/club/manual/free/guest ──────');

  const gate = gateMod.requireAiFundGate();

  let r = await runMiddleware(gate, { user: { userId: 'u-premium' } });
  check('premium: next() (доступ по флагу ai_fund)', r.nexted === true, r);

  r = await runMiddleware(gate, { user: { userId: 'u-club' } });
  check('club (тариф): next()', r.nexted === true, r);

  r = await runMiddleware(gate, { user: { userId: 'u-pro' } });
  check('pro: next()', r.nexted === true, r);

  r = await runMiddleware(gate, { user: { userId: 'u-club-manual' } });
  check('ручная клубная выдача (free + manual): next()', r.nexted === true, r);

  r = await runMiddleware(gate, { user: { userId: 'u-free' } });
  check('free: 403 ai_fund_locked',
    !r.nexted && r.statusCode === 403 && r.body?.error === 'ai_fund_locked', r);
  check('free: upgrade_required + eligible_plans (premium/club/pro)',
    r.body?.upgrade_required === true &&
    Array.isArray(r.body?.eligible_plans) &&
    ['premium', 'club', 'pro'].every((id) => r.body.eligible_plans.includes(id)),
    r.body);
  check('free: reuse-паттерн requirePremium (min_plan/min_price)',
    r.body?.min_plan === 'premium' && typeof r.body?.min_price === 'number', r.body);

  r = await runMiddleware(gate, {});
  check('гость (без токена): 401 Unauthorized',
    !r.nexted && r.statusCode === 401, r);

  const gateHtml = gateMod.requireAiFundGate({ html: true });
  r = await runMiddleware(gateHtml, {});
  check('гость html-режим: 401 + апселл-HTML (не JSON)',
    !r.nexted && r.statusCode === 401 && typeof r.body === 'string' &&
    r.body.includes('<!DOCTYPE html>') && r.body.includes('auth=login'), r);

  r = await runMiddleware(gateHtml, { user: { userId: 'u-free' } });
  check('free html-режим: 403 + апселл-HTML', !r.nexted && r.statusCode === 403 &&
    typeof r.body === 'string' && r.body.includes('/pricing'), r);

  console.log('── 2. Квоты (Задача 1в): 10/15/15, env-override, сброс дня ─────────');

  const quota = quotaMod.aiFundRunQuota();

  // premium: 10 ок, 11-й 429
  for (let i = 1; i <= 10; i++) {
    r = await runMiddleware(quota, { user: { userId: 'u-premium' } });
    if (i === 10) check('premium: прогон 10/10 → next()', r.nexted === true, r);
  }
  r = await runMiddleware(quota, { user: { userId: 'u-premium' } });
  check('premium: 11-й прогон → 429 ai_fund_quota',
    !r.nexted && r.statusCode === 429 && r.body?.error === 'ai_fund_quota', r);
  check('premium: 429 содержит limit=10 и resets_at',
    r.body?.limit === 10 && typeof r.body?.resets_at === 'string', r.body);

  // сброс дня (полночь МСК) — симуляция: счётчик нового дня пуст
  FakePool.usage.delete('u-premium');
  r = await runMiddleware(quota, { user: { userId: 'u-premium' } });
  check('premium: после сброса дня прогон снова разрешён', r.nexted === true, r);

  // club: лимит 15
  for (let i = 1; i <= 15; i++) {
    r = await runMiddleware(quota, { user: { userId: 'u-club' } });
    if (i === 15) check('club: 15-й прогон → next()', r.nexted === true, r);
  }
  r = await runMiddleware(quota, { user: { userId: 'u-club' } });
  check('club: 16-й прогон → 429', !r.nexted && r.statusCode === 429 && r.body?.limit === 15, r);

  // ручная клубная выдача — как club (15)
  for (let i = 1; i <= 15; i++) {
    r = await runMiddleware(quota, { user: { userId: 'u-club-manual' } });
  }
  check('manual-club: 15 прогонов ok', r.nexted === true, r);
  r = await runMiddleware(quota, { user: { userId: 'u-club-manual' } });
  check('manual-club: 16-й → 429 (лимит как club)', !r.nexted && r.statusCode === 429, r);

  // pro: 15
  check('quotaLimitForPlan: дефолты 10/15/15 (v3.1)',
    quotaMod.quotaLimitForPlan('premium') === 10 &&
    quotaMod.quotaLimitForPlan('club') === 15 &&
    quotaMod.quotaLimitForPlan('pro') === 15);
  check('quotaLimitForPlan: неизвестный план → 0', quotaMod.quotaLimitForPlan('free') === 0);

  // env-override
  process.env.AI_FUND_QUOTA_PREMIUM = '1';
  FakePool.usage.delete('u-premium');
  r = await runMiddleware(quota, { user: { userId: 'u-premium' } });
  check('env AI_FUND_QUOTA_PREMIUM=1: 1-й прогон ok', r.nexted === true, r);
  r = await runMiddleware(quota, { user: { userId: 'u-premium' } });
  check('env AI_FUND_QUOTA_PREMIUM=1: 2-й → 429', !r.nexted && r.statusCode === 429 && r.body?.limit === 1, r);
  delete process.env.AI_FUND_QUOTA_PREMIUM;

  // free: лимит 0 → 429 сразу
  r = await runMiddleware(quota, { user: { userId: 'u-free' } });
  check('free: лимит 0 → 429 без инкремента',
    !r.nexted && r.statusCode === 429 && r.body?.error === 'ai_fund_quota', r);

  // grace-aware лимит (ревизия архитектора): gate grace-aware пропускает —
  // лимит не должен обнуляться в grace-периоде
  const limActive = await quotaMod.resolveAiFundLimit('u-premium');
  check('grace: активная подписка → лимит 10', limActive === 10, limActive);
  const limGrace = await quotaMod.resolveAiFundLimit('u-premium-grace');
  check('grace: подписка в grace (истекла 1 день назад) → лимит 10',
    limGrace === 10, limGrace);
  const limDead = await quotaMod.resolveAiFundLimit('u-premium-dead');
  check('grace: после grace (10 дней) → лимит 0', limDead === 0, limDead);

  // backtest — тот же квотный проход, что и run (1 прогон на вызов)
  FakePool.usage.clear();
  r = await runMiddleware(quota, { user: { userId: 'u-premium' }, path: '/api/backtest', method: 'POST' });
  check('backtest: квота считает запуск (1 прогон)', r.nexted === true && FakePool.usage.get('u-premium') === 1, r);
  check('isRunStart: POST /api/run и /api/backtest — прогоны, чат/GET — нет',
    aiFund.isRunStart({ method: 'POST', path: '/api/run' } as any) === true &&
    aiFund.isRunStart({ method: 'POST', path: '/api/backtest' } as any) === true &&
    aiFund.isRunStart({ method: 'POST', path: '/api/chat' } as any) === false &&
    aiFund.isRunStart({ method: 'GET', path: '/api/run' } as any) === false);

  console.log('── 2г. Чат-лимитер (ИБ-фикс): 30 сообщений/15 мин на userId ──────');

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const rateMod = require('../middleware/rateLimit');
  const chatReq = (uid: string, ip: string) => ({ user: { userId: uid }, ip, path: '/api/chat', method: 'POST' });
  for (let i = 1; i <= 30; i++) {
    r = await runMiddleware(rateMod.taChatLimiter, chatReq('u-chat', '203.0.113.50'));
    if (i === 30) check('чат-лимит: сообщение 30/30 → next()', r.nexted === true, r);
  }
  r = await runMiddleware(rateMod.taChatLimiter, chatReq('u-chat', '203.0.113.50'));
  check('чат-лимит: 31-е сообщение → 429 с понятным сообщением',
    !r.nexted && r.statusCode === 429 && /чат/i.test(String(r.body?.error || '')), r);
  r = await runMiddleware(rateMod.taChatLimiter, chatReq('u-chat-2', '203.0.113.50'));
  check('чат-лимит: per-user — другой userId с того же IP не заблокирован',
    r.nexted === true, r);

  console.log('── 3. Rewrite-мапа + инжект (Задача 4, критерий 8) ───────────────');

  const sampleHtml = [
    '<!DOCTYPE html><html><head>',
    '<script src="/lib/main.js"></script>',
    '<link rel="stylesheet" href="/lib/app.css">',
    '</head><body><script>',
    'fetch("/api/status");',
    'run(`/api/run`);',
    'get(\'/api/lib\');',
    'open("/lib/report.pdf");',
    '</script></body></html>',
  ].join('\n');

  const rewritten = aiFund.rewritePanelHtml(sampleHtml);
  check('rewrite: ни одной /api/ с кавычкой (критерий grep=0)',
    !/["'`]\/api\//.test(rewritten), rewritten.match(/["'`]\/api\//g));
  check('rewrite: ни одной /lib/ с кавычкой',
    !/["'`]\/lib\//.test(rewritten));
  check('rewrite: три кавычки заменены (двойные, backtick, одинарные) — /api/ сохраняется',
    rewritten.includes('"/ta-api/api/status"') &&
    rewritten.includes('`/ta-api/api/run`') &&
    rewritten.includes("'/ta-api/api/lib'"));
  check('rewrite: /lib/ → /ai-fund/lib/ (двойные кавычки)',
    rewritten.includes('"/ai-fund/lib/main.js"'));

  console.log('── 3б. Дизайн-ревью: pending-очередь, квота-алерт, ребрендинг ────');

  // Фрагменты реального panel/public/index.html (архив = сервер)
  const panelFragment = [
    'const stateTxt = { running: `<span style="color:var(--amber)">выполняется…</span>`, done: `<span style="color:var(--accent)">завершён</span>`, error: \'<span class="err">ошибка</span>\', idle: "ожидание" }[st.state];',
    '$("startBtn").disabled = st.state === "running";',
    '$("stopBtn").style.display = st.state === "running" ? "" : "none";',
    'if (j.error) { alert(j.error); return; }',
    'if (j.error) { alert(j.error); return; }',
    '<h1><span class="grad">TradingAgents</span> Panel</h1>',
    '<div class="sub">Мультиагентный анализ рынка · 5 этапов · локальные и облачные модели</div>',
  ].join('\n');

  const rewrittenPanel = aiFund.rewritePanelHtml(panelFragment);
  check('1б: pending-маппинг в stateTxt (оранжевый, позиция очереди)',
    rewrittenPanel.includes('pending:') &&
    rewrittenPanel.includes('в очереди') &&
    rewrittenPanel.includes('st.queuePosition') &&
    rewrittenPanel.includes('color:var(--amber)'),
    rewrittenPanel.match(/pending:[^\n]*/)?.[0]);
  check('1б: startBtn блокируется и в pending',
    rewrittenPanel.includes('$("startBtn").disabled = st.state === "running" || st.state === "pending";'));
  check('1б: stopBtn виден и в pending',
    rewrittenPanel.includes('st.state === "running" || st.state === "pending" ? "" : "none"'));
  check('1в: alert заменён в ОБОИХ вхождениях (message || error)',
    (rewrittenPanel.match(/alert\(j\.message \|\| j\.error\)/g) || []).length === 2 &&
    !rewrittenPanel.includes('alert(j.error)'));
  check('ребрендинг: H1 «ИИ хедж-фонд» + ссылка «← в PULSE»',
    rewrittenPanel.includes('<h1><span class="grad">ИИ хедж-фонд</span>') &&
    rewrittenPanel.includes('href="/"') && rewrittenPanel.includes('← в PULSE') &&
    !rewrittenPanel.includes('TradingAgents'));
  check('ребрендинг: подзаголовок «…· 5 этапов · PULSE»',
    rewrittenPanel.includes('Мультиагентный анализ тикеров · 5 этапов · PULSE'));

  const injected = aiFund.injectAuthScript(rewritten);
  check('инжект: style+script перед </head>',
    injected.includes('</head>') && injected.indexOf('pulse_token') < injected.toLowerCase().indexOf('</head>'));
  check('инжект: обёртка window.fetch + Bearer',
    aiFund.AUTH_INJECT_SCRIPT.includes('window.fetch') &&
    aiFund.AUTH_INJECT_SCRIPT.includes("Bearer ") &&
    aiFund.AUTH_INJECT_SCRIPT.includes('pulse_token'));
  check('инжект: перехват window.open и a[href^="/ta-api/"]',
    aiFund.AUTH_INJECT_SCRIPT.includes('window.open') &&
    aiFund.AUTH_INJECT_SCRIPT.includes('a[href^="/ta-api/"]') &&
    aiFund.AUTH_INJECT_SCRIPT.includes('createObjectURL'));
  check('CSS-инжект: #llmChip скрыт, --line под PULSE, фокус-акцент, мобильное',
    aiFund.AUTH_INJECT_STYLE.includes('#llmChip{display:none!important}') &&
    aiFund.AUTH_INJECT_STYLE.includes('--line:rgba(255,255,255,.08)') &&
    aiFund.AUTH_INJECT_STYLE.includes('rgba(0,212,255,.55)') &&
    aiFund.AUTH_INJECT_STYLE.includes('@media (max-width:640px)'));
  check('CSS-инжект: плашка «Архив» (body>.card вне .wrap) ограничена сеткой 1144px и центрирована',
    aiFund.AUTH_INJECT_STYLE.includes('body>.card{max-width:1144px;margin-left:auto;margin-right:auto}'));
  check('инжект: баннер при 502 ta_engine_unavailable',
    aiFund.AUTH_INJECT_SCRIPT.includes('ta_engine_unavailable') &&
    aiFund.AUTH_INJECT_SCRIPT.includes('taShowEngineBanner') &&
    aiFund.AUTH_INJECT_SCRIPT.includes('временно недоступен'));

  console.log('── 3в. Апселл-HTML (дизайн-ревью) ────────────────────────────────');

  const guestHtml = gateMod.aiFundUpsellHtml({ guest: true });
  check('апселл: Inter (Google Fonts) подключён',
    guestHtml.includes('fonts.googleapis.com/css2?family=Inter'));
  check('апселл: логотип PULSE над заголовком',
    guestHtml.includes('class="logo"') && guestHtml.includes('PULSE'));
  check('апселл: гостю кнопка «Войти» с returnUrl на /ai-fund',
    guestHtml.includes('href="/?auth=login&returnUrl=/ai-fund"') &&
    guestHtml.includes('Войти'));
  const deniedHtml = gateMod.aiFundUpsellHtml();
  check('апселл: без доступа — CTA тарифов (без кнопки входа)',
    deniedHtml.includes('href="/pricing"') && !deniedHtml.includes('auth=login'));

  console.log('── 4. Прокси /ta-api → движок (http, живой сервер на ephemeral) ───');

  const http = require('http');
  const { PassThrough, Writable } = require('stream');

  const engineCalls: any[] = [];
  const engine = http.createServer((req: any, res: any) => {
    let body = '';
    req.on('data', (c: any) => (body += c));
    req.on('end', () => {
      engineCalls.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Disposition': 'attachment; filename="report.md"',
      });
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((resolve) => engine.listen(0, '127.0.0.1', resolve));
  const enginePort = (engine.address() as any).port;

  function makeReqRes(body: string, url: string) {
    const reqStream: any = new PassThrough();
    reqStream.headers = {
      authorization: 'Bearer user-jwt-must-not-pass',
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(body)),
    };
    reqStream.method = 'POST';
    reqStream.url = url;
    reqStream.originalUrl = url;
    reqStream.ip = '203.0.113.7';
    const chunks: Buffer[] = [];
    const resStream: any = new Writable({
      write(chunk: any, _enc: any, cb: any) { chunks.push(Buffer.from(chunk)); cb(); },
    });
    resStream.headers = {};
    resStream.status = (code: number) => { resStream.statusCode = code; return resStream; };
    resStream.setHeader = (k: string, v: string) => { resStream.headers[k.toLowerCase()] = v; };
    resStream.json = (payload: any) => {
      resStream.setHeader('content-type', 'application/json');
      resStream.end(JSON.stringify(payload));
      return resStream;
    };
    const done = new Promise<void>((resolve) => resStream.on('finish', resolve));
    process.nextTick(() => { reqStream.end(body); });
    return { req: reqStream, res: resStream, done, body: () => Buffer.concat(chunks).toString('utf-8') };
  }

  {
    const { req, res, done, body } = makeReqRes('{"ticker":"SBER"}', '/ta-api/api/run?deep=1');
    req.headers['x-ta-shared'] = 'client-forged-must-not-pass'; // ИБ-фикс: клиентский секрет вырезается
    aiFund.proxyToEngine(req, res, 'u-premium', `http://127.0.0.1:${enginePort}`);
    await done;
    const call = engineCalls[engineCalls.length - 1];
    check('прокси: статус проброшен', res.statusCode === 200, res.statusCode);
    check('прокси: Content-Type/Content-Disposition проброшены',
      res.headers['content-type'] === 'application/json' &&
      res.headers['content-disposition'] === 'attachment; filename="report.md"', res.headers);
    check('прокси: X-Accel-Buffering=no (запрет буферизации)',
      res.headers['x-accel-buffering'] === 'no');
    check('прокси: тело движка доставлено целиком', body() === '{"ok":true}', body());
    check('прокси: X-TA-User добавлен (мультитенантность движка)',
      call.headers['x-ta-user'] === 'u-premium', call.headers);
    check('прокси: X-TA-Shared добавлен из env (общий секрет), клиентский перезаписан',
      call.headers['x-ta-shared'] === process.env.TA_SHARED_SECRET &&
      call.headers['x-ta-shared'] !== 'client-forged-must-not-pass',
      { got: call.headers['x-ta-shared'], expected: process.env.TA_SHARED_SECRET });
    check('прокси: Authorization движку НЕ уходит',
      call.headers.authorization === undefined, call.headers);
    check('прокси: path/query сохранены', call.url === '/api/run?deep=1', call.url);
    check('прокси: body raw (непересобранный)', call.body === '{"ticker":"SBER"}', call.body);
  }

  {
    // Таймаут по пути (ревизия архитектора): /api/chat — 600 с, остальные — 120 с.
    // Ловим опции http.request (тот же объект модуля, что видит aiFund).
    const httpMod = require('http');
    const origRequest = httpMod.request;
    const captured: any[] = [];
    httpMod.request = function (opts: any, cb: any) {
      captured.push(opts);
      return origRequest.call(httpMod, opts, cb);
    };
    try {
      const chat = makeReqRes('{"messages":[]}', '/ta-api/api/chat');
      aiFund.proxyToEngine(chat.req, chat.res, 'u-premium', `http://127.0.0.1:${enginePort}`);
      await chat.done;
      const status = makeReqRes('', '/ta-api/api/status');
      aiFund.proxyToEngine(status.req, status.res, 'u-premium', `http://127.0.0.1:${enginePort}`);
      await status.done;
    } finally {
      httpMod.request = origRequest;
    }
    check('таймаут: константы 600000/120000',
      aiFund.TA_TIMEOUT_CHAT_MS === 600000 && aiFund.TA_TIMEOUT_DEFAULT_MS === 120000);
    check('таймаут: /api/chat → 600 с, /api/status → 120 с',
      captured.length === 2 && captured[0].timeout === 600000 && captured[1].timeout === 120000,
      captured.map((o: any) => o.timeout));
  }

  {
    // Refund квоты (ревизия архитектора): движок ответил 409 → квота возвращена
    const engine409 = http.createServer((req: any, res: any) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end('{"error":"run already active"}');
      });
    });
    await new Promise<void>((resolve) => engine409.listen(0, '127.0.0.1', resolve));
    const port409 = (engine409.address() as any).port;

    // run-старт с refundQuota → 409 возвращает квоту
    FakePool.usage.set('u-premium', 3);
    const runReq = makeReqRes('{"ticker":"SBER"}', '/ta-api/api/run');
    aiFund.proxyToEngine(runReq.req, runReq.res, 'u-premium', `http://127.0.0.1:${port409}`, { refundQuota: true });
    await runReq.done;
    check('refund: 409 на старте run → квота возвращена (3 → 2)',
      runReq.res.statusCode === 409 && FakePool.usage.get('u-premium') === 2,
      { status: runReq.res.statusCode, usage: FakePool.usage.get('u-premium') });

    // обычный запрос (не старт прогона) — 409 квоту не трогает
    FakePool.usage.set('u-premium', 3);
    const plainReq = makeReqRes('', '/ta-api/api/status');
    aiFund.proxyToEngine(plainReq.req, plainReq.res, 'u-premium', `http://127.0.0.1:${port409}`);
    await plainReq.done;
    check('refund: не-старт прогона — квота не тронута',
      FakePool.usage.get('u-premium') === 3, FakePool.usage.get('u-premium'));

    // 502 (движок недоступен) при старте → квота тоже возвращается
    FakePool.usage.set('u-premium', 3);
    const downReq = makeReqRes('{"ticker":"SBER"}', '/ta-api/api/run');
    aiFund.proxyToEngine(downReq.req, downReq.res, 'u-premium', 'http://127.0.0.1:1', { refundQuota: true });
    await downReq.done;
    check('refund: 502 (движок недоступен) на старте → квота возвращена',
      downReq.res.statusCode === 502 && FakePool.usage.get('u-premium') === 2,
      { status: downReq.res.statusCode, usage: FakePool.usage.get('u-premium') });

    await new Promise<void>((resolve) => engine409.close(() => resolve()));
  }

  {
    // Движок недоступен (порт закрыт) → 502 ta_engine_unavailable, не 5xx-краш
    const { req, res, done, body } = makeReqRes('{}', '/ta-api/api/status');
    aiFund.proxyToEngine(req, res, 'u-premium', 'http://127.0.0.1:1');
    await done;
    const payload = JSON.parse(body());
    check('движок недоступен: 502 ta_engine_unavailable',
      res.statusCode === 502 && payload.error === 'ta_engine_unavailable',
      { status: res.statusCode, payload });
    check('движок недоступен: без detail (ИБ-фикс — не палим внутреннюю ошибку)',
      payload.detail === undefined, payload);
  }

  await new Promise<void>((resolve) => engine.close(() => resolve()));

  console.log('── 5. checkAiFundAccess (контракт /api/ai-fund/access) ────────────');

  let access = await gateMod.checkAiFundAccess('u-premium');
  check('access: premium → {allowed:true, reason:plan}', access.allowed && access.reason === 'plan', access);
  access = await gateMod.checkAiFundAccess('u-club-manual');
  check('access: manual-club → {allowed:true, reason:club}', access.allowed && access.reason === 'club', access);
  access = await gateMod.checkAiFundAccess('u-free');
  check('access: free → {allowed:false}', !access.allowed && access.reason === null, access);

  console.log('── 6. Патч движка server.js: /api/settings 403, лимит тела 413 ─────');

  {
    const { spawn } = require('child_process');
    const os = require('os');
    const fsMod = require('fs');
    const patchPath = require('path').resolve(__dirname, '../../deploy/ta-panel/patches/server.js');

    // синтаксическая валидность патча
    try {
      require('child_process').execSync(`node --check "${patchPath}"`, { stdio: 'pipe' });
      check('патч: node --check проходит', true);
    } catch (e: any) {
      check('патч: node --check проходит', false, e?.stderr?.toString());
    }

    // поведенческий прогон: stub-окружение (cli/main.py, DATA_ROOT во временных каталогах)
    const taDir = fsMod.mkdtempSync(require('path').join(os.tmpdir(), 'ta-dir-'));
    fsMod.mkdirSync(require('path').join(taDir, 'cli'));
    fsMod.writeFileSync(require('path').join(taDir, 'cli', 'main.py'), '# stub\n');
    const dataDir = fsMod.mkdtempSync(require('path').join(os.tmpdir(), 'ta-data-'));
    const patchPort = 17000 + Math.floor(Math.random() * 20000);
    const child = spawn('node', [patchPath, '--port', String(patchPort), '--host', '127.0.0.1'], {
      env: { ...process.env, TRADINGAGENTS_DIR: taDir, TA_DATA_ROOT: dataDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let childOut = '';
    let childErr = '';
    child.stdout.on('data', (c: any) => { childOut += c; });
    child.stderr.on('data', (c: any) => { childErr += c; });

    try {
      // ждём listen-строку (сервер печатает заявленный порт, а не ephemeral)
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('patch server listen timeout: ' + childErr)), 15000);
        child.stdout.on('data', () => {
          if (childOut.includes(`http://127.0.0.1:${patchPort}`)) { clearTimeout(t); resolve(); }
        });
        child.on('exit', (code: any) => reject(new Error('patch server exited ' + code + ': ' + childErr)));
      });
      const port = patchPort;

      const base = `http://127.0.0.1:${port}`;
      // ИБ-фикс: каждый аутентифицированный запрос несёт и uid, и общий секрет
      const SHARED: string = process.env.TA_SHARED_SECRET || '';
      const hdrs = {
        'X-TA-User': 'u-test',
        'X-TA-Shared': SHARED,
        'Content-Type': 'application/json',
      };

      // ── Shared-secret (ИБ-фикс ТЗ-293): fail closed, без подробностей ──
      const noSecret = await fetch(`${base}/api/status`, { headers: { 'X-TA-User': 'u-test' } });
      const noSecretJ: any = await noSecret.json().catch(() => ({}));
      check('патч: без x-ta-shared → 403 forbidden (без подробностей)',
        noSecret.status === 403 && noSecretJ.error === 'forbidden',
        { status: noSecret.status, body: noSecretJ });
      const badSecret = await fetch(`${base}/api/status`, { headers: { ...hdrs, 'x-ta-shared': 'wrong-secret' } });
      check('патч: неверный x-ta-shared → 403', badSecret.status === 403, badSecret.status);
      const noUid = await fetch(`${base}/api/status`, { headers: { 'x-ta-shared': SHARED } });
      check('патч: без X-TA-User → 403 (контракт мультитенантности)', noUid.status === 403, noUid.status);
      const healthz = await fetch(`${base}/api/healthz`);
      check('патч: /api/healthz открыт без секрета (docker-healthcheck)', healthz.status === 200, healthz.status);

      // ── Валидация тикера/даты в GET-эндпоинтах (ИБ-фикс) ──
      const badTicker = await fetch(`${base}/api/report?file=x.md&ticker=..%2F..%2Fetc&date=2026-01-01`, { headers: hdrs });
      check('патч: /api/report traversal-тикер → 400', badTicker.status === 400, badTicker.status);
      const badDateEv = await fetch(`${base}/api/events?ticker=MSFT&date=not-a-date`, { headers: hdrs });
      check('патч: /api/events невалидная дата → 400', badDateEv.status === 400, badDateEv.status);
      const badTickerInd = await fetch(`${base}/api/indicators?ticker=AAPL$&date=2026-01-02`, { headers: hdrs });
      check('патч: /api/indicators невалидный тикер → 400', badTickerInd.status === 400, badTickerInd.status);
      const badTickerVerdict = await fetch(`${base}/api/verdict?ticker=BAD%23&date=2026-01-02`, { headers: hdrs });
      check('патч: /api/verdict невалидный тикер → 400', badTickerVerdict.status === 400, badTickerVerdict.status);
      // валидные кейсы e2e (MSFT/AAPL, YYYY-MM-DD) не сломаны
      const okEvents = await fetch(`${base}/api/events?ticker=MSFT&date=2026-01-02`, { headers: hdrs });
      check('патч: /api/events валидный тикер/дата → 200', okEvents.status === 200, okEvents.status);
      const okIndicators = await fetch(`${base}/api/indicators?ticker=AAPL&date=2026-01-02`, { headers: hdrs });
      check('патч: /api/indicators валидный тикер/дата → 200', okIndicators.status === 200, okIndicators.status);
      const okVerdict = await fetch(`${base}/api/verdict?ticker=MSFT&date=2026-01-02`, { headers: hdrs });
      check('патч: /api/verdict валидный тикер/дата → не 400 (404 — решения нет)',
        okVerdict.status === 404, okVerdict.status);
      const okReport = await fetch(`${base}/api/report?file=market_report.md&ticker=MSFT&date=2026-01-02`, { headers: hdrs });
      check('патч: /api/report валидный тикер/дата → не 400 (404 — файла нет)',
        okReport.status === 404, okReport.status);
      // режим «без query» (текущий прогон) — по-прежнему работает
      const noQuery = await fetch(`${base}/api/events`, { headers: hdrs });
      check('патч: /api/events без query → 200 (текущий прогон)', noQuery.status === 200, noQuery.status);

      const settingsGet = await fetch(`${base}/api/settings`, { headers: hdrs });
      const settingsGetJ: any = await settingsGet.json();
      check('патч: GET /api/settings → 403 settings_forbidden (ключ серверный)',
        settingsGet.status === 403 && settingsGetJ.error === 'settings_forbidden',
        { status: settingsGet.status, body: settingsGetJ });

      const settingsPost = await fetch(`${base}/api/settings`, {
        method: 'POST', headers: hdrs, body: JSON.stringify({ deepseekApiKey: 'hacked' }),
      });
      const settingsPostJ: any = await settingsPost.json();
      check('патч: POST /api/settings → 403 (нельзя перезаписать ключ владельца)',
        settingsPost.status === 403 && settingsPostJ.error === 'settings_forbidden',
        { status: settingsPost.status, body: settingsPostJ });

      // конфиг владельца не тронут
      const cfgFile = require('path').join(dataDir, 'panel_config.json');
      const cfgContents = fsMod.existsSync(cfgFile) ? fsMod.readFileSync(cfgFile, 'utf8') : '';
      check('патч: panel_config.json не создан/не изменен запросами', !cfgContents.includes('hacked'), cfgContents);

      const bigBody = 'x'.repeat(1024 * 1024 + 16); // чуть больше 1 МБ
      const tooBig = await fetch(`${base}/api/verdict`, {
        method: 'POST', headers: hdrs, body: bigBody,
      });
      let tooBigJ: any = null;
      try { tooBigJ = await tooBig.json(); } catch { /* сетевой обрыв — проверим ниже */ }
      check('патч: тело >1 МБ → 413 payload_too_large',
        tooBig.status === 413 && tooBigJ?.error === 'payload_too_large',
        { status: tooBig.status, body: tooBigJ });

      const small = await fetch(`${base}/api/verdict`, {
        method: 'POST', headers: hdrs, body: JSON.stringify({ ticker: 'SBER', date: 'bad' }),
      });
      const smallJ: any = await small.json();
      check('патч: малое тело доходит до хендлера (400 bad params, не 413)',
        small.status === 400 && String(smallJ.error).includes('bad'),
        { status: small.status, body: smallJ });
    } finally {
      child.kill('SIGKILL');
      try { fsMod.rmSync(taDir, { recursive: true, force: true }); } catch { /* ignore */ }
      try { fsMod.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  console.log('── 7. Финал: auth-mount (блокер e2e), plan в /access, UX-детали ──');

  {
    // A. Блокер e2e: /ai-fund и /ta-api монтируются С аутентификацией.
    // Bearer → optionalAuth ставит req.user → gate (html) пускает premium.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const jwt = require('jsonwebtoken');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const optionalAuth = require('../middleware/optionalAuth').optionalAuth;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const authMw = require('../middleware/auth').authMiddleware;

    // Хелпер: прогоняет middleware до next() и возвращает req (user после successful auth)
    const passThrough = (mw: any, req: any): Promise<any> =>
      new Promise((resolve) => mw(req, makeRes(), () => resolve(req)));

    const token = jwt.sign(
      { userId: 'u-premium', email: 'p@example.ru' },
      process.env.JWT_SECRET,
      { algorithm: 'HS256' }
    );

    const authedReq = await passThrough(optionalAuth, { headers: { authorization: `Bearer ${token}` }, query: {} });
    const gateR = await runMiddleware(gateMod.requireAiFundGate({ html: true }), authedReq);
    check('mount: Bearer → optionalAuth ставит req.user → gate пускает premium (блокер e2e)',
      authedReq.user?.userId === 'u-premium' && gateR.nexted === true,
      { user: authedReq.user, gateR });

    // Гость на /ai-fund: optionalAuth пропускает → gate отдаёт html-апселл 401
    const guestReq = await passThrough(optionalAuth, { headers: {}, query: {} });
    const guestGate = await runMiddleware(gateMod.requireAiFundGate({ html: true }), guestReq);
    check('mount: гость /ai-fund → html-апселл 401 (не JSON из authMiddleware)',
      guestGate.nexted === false && guestGate.statusCode === 401 &&
      typeof guestGate.body === 'string' && guestGate.body.includes('auth=login'),
      guestGate);

    // /ta-api: authMiddleware строгий — гость 401 JSON, Bearer пускает
    const taGuest = await runMiddleware(authMw, { headers: {}, query: {} });
    check('mount: гость /ta-api → 401 JSON от authMiddleware',
      taGuest.nexted === false && taGuest.statusCode === 401, taGuest);
    const taAuthed = await passThrough(authMw, { headers: { authorization: `Bearer ${token}` }, query: {} });
    check('mount: Bearer /ta-api → authMiddleware ставит req.user и пускает',
      taAuthed.user?.userId === 'u-premium', taAuthed.user);

    // Cookie-аутентификация (блокер архитектора, раунд 2): навигация без
    // Authorization — токен идёт из cookie pulse_token.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const authTs = require('../middleware/auth');
    const cookieReq = await passThrough(optionalAuth, {
      headers: { cookie: `other=1; pulse_token=${encodeURIComponent(token)}` },
      query: {},
    });
    const cookieGate = await runMiddleware(gateMod.requireAiFundGate({ html: true }), cookieReq);
    check('cookie: запрос с Cookie pulse_token (без заголовка) доходит до gate как пользователь',
      cookieReq.user?.userId === 'u-premium' && cookieGate.nexted === true,
      { user: cookieReq.user, gate: { status: cookieGate.statusCode, nexted: cookieGate.nexted } });

    const bothTok = authTs.extractToken({
      headers: { authorization: 'Bearer header-token', cookie: 'pulse_token=cookie-token' },
      query: {},
      path: '/api/user/tags',
    });
    check('cookie: приоритет Authorization выше cookie', bothTok === 'header-token', bothTok);
    // ИБ-фикс (ТЗ-293): ?token= принимается ТОЛЬКО на SSE-путях (EventSource
    // не умеет заголовки); вне SSE query-токен игнорируется.
    const queryTokSse = authTs.extractToken({
      headers: { cookie: 'pulse_token=cookie-token' },
      query: { token: 'query-token' },
      path: '/api/news/stream',
    });
    check('ИБ: на SSE-пути приоритет ?token= выше cookie', queryTokSse === 'query-token', queryTokSse);
    const queryTokPlain = authTs.extractToken({
      headers: { cookie: 'pulse_token=cookie-token' },
      query: { token: 'query-token' },
      path: '/api/user/tags',
    });
    check('ИБ: вне SSE ?token= игнорируется (берётся cookie)', queryTokPlain === 'cookie-token', queryTokPlain);
    const queryTokPlainNoCookie = authTs.extractToken({
      headers: {},
      query: { token: 'query-token' },
      path: '/api/user/tags',
    });
    check('ИБ: вне SSE ?token= без cookie → undefined (query-auth отключён)',
      queryTokPlainNoCookie === undefined, queryTokPlainNoCookie);
    const noTok = authTs.extractToken({ headers: { cookie: 'other=1; session=abc' }, query: {}, path: '/ai-fund' });
    check('cookie: без pulse_token → undefined (чужие cookie игнорируются)',
      noTok === undefined, noTok);

    const cookieRes: any = { headers: {} as Record<string, string>, setHeader(k: string, v: string) { cookieRes.headers[k.toLowerCase()] = v; } };
    authTs.setPulseTokenCookie(cookieRes, 'jwt.token.here');
    check('cookie: Set-Cookie на выдаче (Path=/, SameSite=Lax, Max-Age=7д, без Secure/HttpOnly)',
      cookieRes.headers['set-cookie'].includes('pulse_token=jwt.token.here') &&
      cookieRes.headers['set-cookie'].includes('Path=/') &&
      cookieRes.headers['set-cookie'].includes('SameSite=Lax') &&
      cookieRes.headers['set-cookie'].includes('Max-Age=604800') &&
      !cookieRes.headers['set-cookie'].includes('Secure') &&
      !cookieRes.headers['set-cookie'].includes('HttpOnly'),
      cookieRes.headers['set-cookie']);
    authTs.clearPulseTokenCookie(cookieRes);
    check('cookie: очистка (Max-Age=0)', cookieRes.headers['set-cookie'].includes('Max-Age=0'), cookieRes.headers['set-cookie']);

    // B1. plan в контракте /api/ai-fund/access (pro видит «Pro»)
    const accessPro = await aiFund.buildAiFundAccess('u-pro');
    check('access: pro → {allowed, reason:plan, plan:pro}',
      accessPro.allowed && accessPro.reason === 'plan' && accessPro.plan === 'pro', accessPro);
    const accessPremium = await aiFund.buildAiFundAccess('u-premium');
    check('access: premium → plan:premium', accessPremium.plan === 'premium', accessPremium);
    const accessClubManual = await aiFund.buildAiFundAccess('u-club-manual');
    check('access: manual-club → plan:null (клубное плечо не раскрывает план)',
      accessClubManual.allowed && accessClubManual.reason === 'club' && accessClubManual.plan === null,
      accessClubManual);
  }

  {
    // B2/B3/B4/B6. UX-детали инжекта и апселла
    check('UX: поля ключей LLM скрыты целиком (wrap+input), finamToken — только width-фикс',
      aiFund.AUTH_INJECT_STYLE.includes('#dsKeyWrap,#kimiKeyWrap,#dsKey,#kimiKey{display:none!important}') &&
      aiFund.AUTH_INJECT_STYLE.includes('#finamToken{width:100%!important;max-width:340px}') &&
      !aiFund.AUTH_INJECT_STYLE.includes('#dsKey,#kimiKey,#finamToken{width'),
      aiFund.AUTH_INJECT_STYLE);
    check('UX: focus-оверрайд сужен (не ловит чекбоксы)',
      aiFund.AUTH_INJECT_STYLE.includes('input[type=text]:focus,input[type=password]:focus,select:focus') &&
      !aiFund.AUTH_INJECT_STYLE.includes('input:focus,select:focus'));
    check('UX: широкие таблицы архива/эффективности — внутренний скролл, строки провайдеров чата и finam переносятся',
      aiFund.AUTH_INJECT_STYLE.includes('#archiveList,#perfTable{overflow-x:auto') &&
      aiFund.AUTH_INJECT_STYLE.includes('#chatDrawer .dhead+div{flex-wrap:wrap}') &&
      aiFund.AUTH_INJECT_STYLE.includes('#finamTokenWrap{flex-wrap:wrap}') &&
      aiFund.AUTH_INJECT_STYLE.includes('#archiveList td,#archiveList th{padding:6px 8px!important}'));
    const rebranded = aiFund.rewritePanelHtml(
      '<h1><span class="grad">TradingAgents</span> Panel</h1>'
    );
    check('UX: ссылка «← в PULSE» с инлайн-цветом (не зависит от .btnlink)',
      rebranded.includes('color:#00D4FF;text-decoration:none'));
    check('UX: баннер 502 с кнопкой закрытия (×, cursor:pointer)',
      aiFund.AUTH_INJECT_SCRIPT.includes("close.textContent = '×'") &&
      aiFund.AUTH_INJECT_SCRIPT.includes('cursor:pointer') &&
      aiFund.AUTH_INJECT_SCRIPT.includes('close.onclick'));
    const guestUpsell = gateMod.aiFundUpsellHtml({ guest: true });
    check('UX: гостевой апселл — CTA «Войти» + «Начать» (register)',
      guestUpsell.includes('href="/?auth=login&returnUrl=/ai-fund"') &&
      guestUpsell.includes('href="/?auth=register&returnUrl=/ai-fund"') &&
      guestUpsell.includes('Начать'));
  }

  console.log('');
  console.log(`Результат: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Unexpected error:', err);
  process.exit(1);
});

export {};
