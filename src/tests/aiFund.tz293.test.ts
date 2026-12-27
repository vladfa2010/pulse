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

// ─── Фейк 'pg' ─────────────────────────────────────────────────────────────
const USERS: Record<string, { plan: string }> = {
  'u-premium': { plan: 'premium' },
  'u-club': { plan: 'club' },
  'u-pro': { plan: 'pro' },
  'u-free': { plan: 'free' },
  'u-club-manual': { plan: 'free' }, // ручная клубная выдача админа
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
          subscription_active: true,
          subscription_expires_at: new Date(Date.now() + 30 * 86400000),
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
  check('rewrite: три кавычки заменены (двойные, backtick, одинарные)',
    rewritten.includes('"/ta-api/status"') &&
    rewritten.includes('`/ta-api/run`') &&
    rewritten.includes("'/ta-api/lib'"));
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
    check('прокси: Authorization движку НЕ уходит',
      call.headers.authorization === undefined, call.headers);
    check('прокси: path/query сохранены', call.url === '/api/run?deep=1', call.url);
    check('прокси: body raw (непересобранный)', call.body === '{"ticker":"SBER"}', call.body);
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
  }

  await new Promise<void>((resolve) => engine.close(() => resolve()));

  console.log('── 5. checkAiFundAccess (контракт /api/ai-fund/access) ────────────');

  let access = await gateMod.checkAiFundAccess('u-premium');
  check('access: premium → {allowed:true, reason:plan}', access.allowed && access.reason === 'plan', access);
  access = await gateMod.checkAiFundAccess('u-club-manual');
  check('access: manual-club → {allowed:true, reason:club}', access.allowed && access.reason === 'club', access);
  access = await gateMod.checkAiFundAccess('u-free');
  check('access: free → {allowed:false}', !access.allowed && access.reason === null, access);

  console.log('');
  console.log(`Результат: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Unexpected error:', err);
  process.exit(1);
});

export {};
