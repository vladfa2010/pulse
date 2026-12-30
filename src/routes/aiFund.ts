/**
 * =============================================================================
 * PULSE — AI-Fund Routes (ТЗ-293, Задачи 2/4/5)
 * =============================================================================
 *
 * Same-origin интеграция Node-панели TradingAgents (движок — отдельный
 * docker-стек, 127.0.0.1:7102, localhost-only, снаружи недостижим):
 *
 *   GET /ai-fund           — SPA панели (gate, html-апселл): index.html с
 *                            rewrite-мапой (три кавычки) "/api/→"/ta-api/",
 *                            `/api/→`/ta-api/`, '/api/→'/ta-api/' и аналогично
 *                            /lib/ → /ai-fund/lib/ + инжект авторизации перед
 *                            </head> (обёртка window.fetch с Bearer
 *                            localStorage.pulse_token, перехват window.open и
 *                            кликов по a[href^="/ta-api/"] → fetch(blob)+
 *                            objectURL для скачивания отчётов). Кэш по mtime.
 *   GET /ai-fund/lib/*     — статика ТОЛЬКО из panel/public/lib (traversal-защита).
 *   GET /api/ai-fund/access — {allowed, reason:'plan'|'club', eligible_plans}.
 *   /ta-api/*              — gate + квота на POST /api/run + лимит 30/15 мин
 *                            на чат (taChatLimiter, per userId) + http-прокси
 *                            на движок (X-TA-User: userId, X-TA-Shared:
 *                            общий секрет из env; Authorization и клиентский
 *                            x-ta-shared вырезаем, без буферизации, 120 с).
 *
 * Движок на проде поднимается отдельно — прокси не зависит от живого 7102:
 * недоступность движка → 502 ta_engine_unavailable (юнит-тесты мокают http).
 */

import { Router, Request, Response } from 'express';
import http from 'http';
import fs from 'fs';
import path from 'path';
import type { AuthRequest } from '../middleware/auth';
import { authMiddleware } from '../middleware/auth';
import { requireAiFundGate, checkAiFundAccess, getAiFundEligiblePlans } from '../middleware/requireAiFundGate';
import { aiFundRunQuota, decrementAiFundUsage } from '../middleware/aiFundQuota';
import { taChatLimiter } from '../middleware/rateLimit';
import { getUserSubscription } from '../services/subscription';

// ─── Конфигурация (env, читается лениво — тесты и деплой без пересборки) ────
export function getPanelPublicDir(): string {
  return process.env.TA_PANEL_PUBLIC_DIR || '/opt/tradingagents/build/panel/public';
}
export function getTaEngineUrl(): string {
  return process.env.TA_ENGINE_URL || 'http://127.0.0.1:7102';
}

// ─── Rewrite-мапа (Задача 4 п.1, B4): все три кавычки × (/api/, /lib/) ───────
// Критерий приёмки 8: grep -c '["'`]/api/' на отданном HTML = 0.
// Плюс дизайн-ревью ТЗ-293 (всё строково — index.html панели НЕ правим):
//   - очередь «pending» (Задача 1б: глобальный семафор движка) — статус,
//     блокировка startBtn и видимость stopBtn;
//   - дружелюбная квота (Задача 1в): message прокси вместо сырого error;
//   - ребрендинг шапки под PULSE.
// Строки-мишени сверены с panel/public/index.html (архив/сервер, строки
// 405/406/1629/1652/1859/1894/1896).
const REWRITE_MAP: Array<[string, string]> = [
  // Пути API и статики — три кавычки.
  // ВАЖНО: «/api/» → «/ta-api/api/» (не «/ta-api/»): прокси снимает только
  // префикс /ta-api, движок ждёт полные пути /api/* — иначе всё уходит в
  // fallthrough-404 «not found» (инцидент 2026-12-30: дроплист тикеров,
  // статус-поллинг, запуск прогонов).
  ['"/api/', '"/ta-api/api/'],
  ['`/api/', '`/ta-api/api/'],
  ["'/api/", "'/ta-api/api/"],
  ['"/lib/', '"/ai-fund/lib/'],
  ['`/lib/', '`/ai-fund/lib/'],
  ["'/lib/", "'/ai-fund/lib/"],
  // 1б: статус «в очереди» — без маппинга панель рисовала бы undefined
  ['idle: "ожидание" }[st.state]',
   'pending: \'<span style="color:var(--amber)">в очереди\' + (st.queuePosition ? " · позиция " + st.queuePosition : "") + "</span>", idle: "ожидание" }[st.state]'],
  // 1б: кнопки — queued-прогон нельзя запустить повторно, стоп доступен
  ['$("startBtn").disabled = st.state === "running";',
   '$("startBtn").disabled = st.state === "running" || st.state === "pending";'],
  ['$("stopBtn").style.display = st.state === "running" ? "" : "none";',
   '$("stopBtn").style.display = st.state === "running" || st.state === "pending" ? "" : "none";'],
  // 1в: прокси отдаёт message по-русски (оба вхождения: run и backtest)
  ['if (j.error) { alert(j.error); return; }',
   'if (j.error) { alert(j.message || j.error); return; }'],
  // Ребрендинг шапки под PULSE (цвет инлайн — не зависим от .btnlink панели)
  ['<h1><span class="grad">TradingAgents</span> Panel</h1>',
   '<h1><span class="grad">ИИ хедж-фонд</span> <a class="btnlink" href="/" style="font-size:13px;vertical-align:middle;margin-left:10px;color:#00D4FF;text-decoration:none;">← в PULSE</a></h1>'],
  ['Мультиагентный анализ рынка · 5 этапов · локальные и облачные модели',
   'Мультиагентный анализ тикеров · 5 этапов · PULSE'],
];

export function rewritePanelHtml(html: string): string {
  let out = html;
  for (const [from, to] of REWRITE_MAP) {
    out = out.split(from).join(to);
  }
  return out;
}

// ─── CSS-оверрайд (дизайн-ревью): панель в фирменный стиль PULSE ────────────
// Поля ключей LLM скрываем целиком (обёртка = input + строка состояния):
// ключ серверный (M2), ввод пользователю не нужен; сохранение вырезано
// ранее (/api/settings → 403). finamToken — рабочее поле RU-департамента,
// НЕ скрываем — только width-фикс (сверено с panel/public/index.html:420-496).
//
// Дизайн-ревью 2 (владелец: «в архиве слишком широкая плашка»): карточка
// «Архив» в разметке панели лежит ВНЕ .wrap (index.html:591-593) и на десктопе
// растягивалась на 100vw. body>.card — единственная карточка-потомок body,
// это она. 1144px = 1140 (.wrap) + 4px: при padding 22px контент карточки
// совпадает с колонкой .wrap (1100px). Таблицы архива и «Эффективность»
// (8 колонок, nowrap-кнопки в ячейках) обрезались .card{overflow:hidden} —
// даём им внутренний горизонтальный скролл. Строка провайдеров чата и поле
// finam-токена без flex-wrap вылезали на 375px.
export const AUTH_INJECT_STYLE = `<style>
/* ТЗ-293 (дизайн-ревью): подгонка панели под PULSE */
#llmChip{display:none!important}
:root{--line:rgba(255,255,255,.08)!important}
input[type=text]:focus,input[type=password]:focus,select:focus{border-color:rgba(0,212,255,.55)!important;box-shadow:0 0 0 3px rgba(0,212,255,.14)!important;outline:none!important}
#dsKeyWrap,#kimiKeyWrap,#dsKey,#kimiKey{display:none!important}
#finamToken{width:100%!important;max-width:340px}
#dsModel,#kimiModel{width:100%!important;max-width:430px}
/* дизайн-ревью 2: «Архив» вне .wrap → выравниваем с сеткой панели */
body>.card{max-width:1144px;margin-left:auto;margin-right:auto}
/* широкие таблицы — скролл внутри блока, не обрезка glass-рамкой */
#archiveList,#perfTable{overflow-x:auto;-webkit-overflow-scrolling:touch}
/* переносы строк, которые панель не предусмотрела */
#chatDrawer .dhead+div{flex-wrap:wrap}
#finamTokenWrap{flex-wrap:wrap}
@media (max-width:640px){
.wrap{padding:16px 14px 64px!important}
.card{padding:16px!important}
body>.card{padding:16px 14px!important}
#archiveList td,#archiveList th{padding:6px 8px!important}
}
</style>`;

// ─── Инжект авторизации (B2): fetch-обёртка + скачивание отчётов ────────────
// Перед </head> — CSS-оверрайд (AUTH_INJECT_STYLE) + этот скрипт. Без nonce:
// CSP пока report-only (ТЗ-188); при enforce-фазе нужен nonce/хэш —
// зависимость зафиксирована в ТЗ-293 §8.
export const AUTH_INJECT_SCRIPT = `<script>
(function () {
  var token = null;
  try { token = window.localStorage.getItem('pulse_token'); } catch (e) {}

  // 0) Баннер «движок недоступен»: прокси отдаёт 502
  //    {error:'ta_engine_unavailable'} — панель иначе рисовала бы ложный статус.
  var taBannerShown = false;
  function taShowEngineBanner() {
    if (taBannerShown || document.getElementById('taEngineBanner')) return;
    taBannerShown = true;
    var d = document.createElement('div');
    d.id = 'taEngineBanner';
    d.setAttribute('role', 'alert');
    d.style.cssText = 'position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:99999;max-width:92vw;padding:12px 18px;border-radius:12px;background:rgba(20,14,6,.95);border:1px solid rgba(249,115,22,.5);color:#fff;font:14px/1.5 system-ui,-apple-system,sans-serif;display:flex;gap:14px;align-items:center;box-shadow:0 8px 30px rgba(0,0,0,.5)';
    d.innerHTML = '<span>Движок «ИИ хедж-фонд» временно недоступен — попробуйте позже.</span><a href="/" style="color:#00D4FF;white-space:nowrap">← в PULSE</a>';
    var close = document.createElement('span');
    close.textContent = '×';
    close.title = 'Закрыть';
    close.style.cssText = 'cursor:pointer;color:rgba(255,255,255,.6);font-size:18px;line-height:1;padding:0 2px';
    close.onclick = function () { d.remove(); };
    d.appendChild(close);
    document.body.appendChild(d);
  }
  function taWatch502(promise) {
    return promise.then(function (r) {
      if (r && r.status === 502) {
        try {
          r.clone().json().then(function (j) {
            if (j && j.error === 'ta_engine_unavailable') taShowEngineBanner();
          }).catch(function () {});
        } catch (e) {}
      }
      return r;
    });
  }

  // 1) Bearer к same-origin /ta-api/* (+ баннер при лежачем движке)
  var origFetch = window.fetch;
  window.fetch = function (input, init) {
    try {
      var url = typeof input === 'string' ? input : String((input && input.url) || '');
      var sameOrigin = false;
      var pathname = '';
      if (url.charAt(0) === '/') { sameOrigin = true; pathname = url; }
      else {
        try {
          var u = new URL(url, window.location.href);
          sameOrigin = u.origin === window.location.origin;
          pathname = u.pathname + u.search;
        } catch (e) {}
      }
      if (sameOrigin && pathname.indexOf('/ta-api/') === 0 && token) {
        init = init || {};
        var baseHeaders = init.headers || (typeof input !== 'string' ? input.headers : undefined);
        var headers = new Headers(baseHeaders || {});
        if (!headers.has('Authorization')) headers.set('Authorization', 'Bearer ' + token);
        init.headers = headers;
        if (typeof input !== 'string') input = new Request(input, init);
      }
    } catch (e) {}
    return taWatch502(origFetch.call(this, input, init));
  };

  // 2) Скачивание отчётов: отчёты открываются голыми ссылками (window.open /
  // <a href="/ta-api/...">) — токен в URL положить нельзя, качаем через
  // fetch(blob) + objectURL с тем же именем файла из Content-Disposition.
  function taDownload(url) {
    var headers = token ? { Authorization: 'Bearer ' + token } : {};
    origFetch.call(window, url, { headers: headers })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        var cd = r.headers.get('Content-Disposition') || '';
        var m = /filename\\*?=(?:UTF-8''|")?([^";]+)/i.exec(cd);
        var name = m ? decodeURIComponent(m[1].replace(/"$/, '')) : 'report';
        return r.blob().then(function (b) { return { blob: b, name: name }; });
      })
      .then(function (x) {
        var a = document.createElement('a');
        a.href = URL.createObjectURL(x.blob);
        a.download = x.name;
        document.body.appendChild(a);
        a.click();
        setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 5000);
      })
      .catch(function () { window.location.href = url; });
  }

  var origOpen = window.open;
  window.open = function (url, target, features) {
    if (typeof url === 'string' && url.indexOf('/ta-api/') === 0) {
      taDownload(url);
      return null;
    }
    return origOpen.apply(this, arguments);
  };
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a[href^="/ta-api/"]') : null;
    if (!a) return;
    e.preventDefault();
    taDownload(a.getAttribute('href'));
  }, true);
})();
</script>`;

export function injectAuthScript(html: string): string {
  return html.replace(/<\/head>/i, `${AUTH_INJECT_STYLE}${AUTH_INJECT_SCRIPT}</head>`);
}

// ─── SPA: кэш index.html по mtime ───────────────────────────────────────────
let spaCache: { mtimeMs: number; html: string } | null = null;

export async function loadSpaHtml(): Promise<string> {
  const indexPath = path.join(getPanelPublicDir(), 'index.html');
  const stat = await fs.promises.stat(indexPath);
  if (!spaCache || spaCache.mtimeMs !== stat.mtimeMs) {
    const raw = await fs.promises.readFile(indexPath, 'utf-8');
    spaCache = { mtimeMs: stat.mtimeMs, html: injectAuthScript(rewritePanelHtml(raw)) };
  }
  return spaCache.html;
}

// ─── Роутер /ai-fund (gate монтируется снаружи с html:true) ─────────────────
export const aiFundSpaRouter = Router();

aiFundSpaRouter.get('/', async (_req, res) => {
  try {
    const html = await loadSpaHtml();
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.send(html);
  } catch (err: any) {
    console.error('[AI-FUND] panel index.html unavailable:', err?.message);
    res.status(503).send(
      '<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><title>PULSE</title></head>' +
        '<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;' +
        'background:#060606;color:#fff;font-family:system-ui,sans-serif">' +
        '<div style="text-align:center;max-width:480px;padding:24px">' +
        '<h1 style="font-size:22px">Сервис временно недоступен</h1>' +
        '<p style="color:rgba(255,255,255,.7)">Панель «ИИ хедж-фонд» ещё запускается. Попробуйте обновить страницу через минуту.</p>' +
        '<a href="/" style="color:#00D4FF">На главную</a></div></body></html>'
    );
  }
});

// Статика ТОЛЬКО из panel/public/lib — traversal (.., %2e, абсолютные пути)
// отсекается сверкой с корнем каталога.
aiFundSpaRouter.get('/lib/*', (req, res) => {
  const rel = String((req.params as any)[0] || '');
  const root = path.resolve(getPanelPublicDir(), 'lib');
  let filePath: string;
  try {
    filePath = path.resolve(root, decodeURIComponent(rel));
  } catch {
    res.status(400).json({ error: 'bad_path' });
    return;
  }
  if (filePath !== root && !filePath.startsWith(root + path.sep)) {
    res.status(403).json({ error: 'forbidden' });
    return;
  }
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const mime: Record<string, string> = {
      '.js': 'application/javascript; charset=utf-8',
      '.mjs': 'application/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.map': 'application/json',
      '.json': 'application/json',
      '.png': 'image/png',
      '.svg': 'image/svg+xml',
      '.ico': 'image/x-icon',
      '.woff': 'font/woff',
      '.woff2': 'font/woff2',
      '.html': 'text/html; charset=utf-8',
    };
    if (mime[ext]) res.setHeader('Content-Type', mime[ext]);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    fs.createReadStream(filePath).pipe(res);
  });
});

// ─── GET /api/ai-fund/access (authMiddleware — гостю 401, тихо на фронте) ───
export const aiFundAccessRouter = Router();

/**
 * Контракт доступа для меню фронта: реальный план (pro-владелец видит
 * «Pro», а не ярлык «Premium» — UX-ревью ТЗ-293). plan — только для
 * тарифного плеча (reason 'plan'); клубное плечо без клубного плана
 * не раскрывает план.
 */
export async function buildAiFundAccess(userId: string): Promise<{
  allowed: boolean;
  reason: 'plan' | 'club' | null;
  plan: string | null;
  eligible_plans?: string[];
}> {
  const access = await checkAiFundAccess(userId);
  let plan: string | null = null;
  if (access.allowed && access.reason === 'plan') {
    plan = (await getUserSubscription(userId)).plan;
  }
  return {
    allowed: access.allowed,
    reason: access.reason,
    plan,
    eligible_plans: access.allowed ? undefined : (await getAiFundEligiblePlans()).map((p) => p.id),
  };
}

aiFundAccessRouter.get('/access', authMiddleware, async (req: AuthRequest, res) => {
  res.json(await buildAiFundAccess(req.user!.userId));
});

// ─── Прокси /ta-api → движок (http.request pipe, без зависимостей) ──────────
export interface TaProxyResult {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
}

// Таймауты (ревизия архитектора): /api/chat — до 3 раундов LLM × 150 с +
// инструменты, остальное — 120 с.
export const TA_TIMEOUT_DEFAULT_MS = 120 * 1000;
export const TA_TIMEOUT_CHAT_MS = 600 * 1000;

/**
 * Проксирует запрос на движок. req — непрочитанный поток (body-parser
 * для /ta-api отключён в index.ts), поэтому body идёт raw- pipe'ом.
 * Пробрасываются: статус, Content-Type, Content-Disposition, Content-Length.
 * Буферизация запрещена (X-Accel-Buffering: no).
 * opts.refundQuota: запрос — старт прогона (квота уже инкрементирована);
 * при НЕ-2xx от движка (400/409/502 — прогон не стартовал) квота возвращается
 * (decrementAiFundUsage, не ниже 0, best-effort).
 */
export function proxyToEngine(
  req: Request,
  res: Response,
  userId: string,
  engineUrl: string = getTaEngineUrl(),
  opts: { refundQuota?: boolean } = {}
): void {
  let target: URL;
  try {
    target = new URL(engineUrl);
  } catch {
    res.status(502).json({ error: 'ta_engine_misconfigured' });
    return;
  }

  const headers: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    const k = key.toLowerCase();
    // host/authorization/x-ta-user ставим сами; x-ta-shared вырезаем — общий
    // секрет знает только сервер (ИБ-фикс ТЗ-293): клиентский заголовок
    // не должнен доходить до движка (перезапишем своим из env); content-length
    // пересчитаем из потока; accept-encoding вырезаем — движку отдаём identity,
    // иначе gzip-тело ушло бы клиенту без Content-Encoding (мы его не пробрасываем).
    if (['host', 'authorization', 'x-ta-user', 'x-ta-shared', 'connection', 'content-length', 'accept-encoding'].includes(k)) {
      continue;
    }
    headers[key] = value;
  }
  headers['X-TA-User'] = userId;
  // Общий секрет backend→движок (ИБ-фикс ТЗ-293): движок требует его на каждый
  // запрос (иначе 403). Берём из env; если не задан — не шлём пустое/мусорное
  // значение: движок ответит 403 → юзер увидит баннер недоступности (fail closed).
  const taShared = process.env.TA_SHARED_SECRET;
  if (taShared) headers['X-TA-Shared'] = taShared;
  headers['X-Forwarded-For'] = req.ip || '';

  const relPath = (req.originalUrl || req.url || '/').replace(/^\/ta-api/, '') || '/';
  const timeoutMs = relPath.split('?')[0] === '/api/chat' ? TA_TIMEOUT_CHAT_MS : TA_TIMEOUT_DEFAULT_MS;
  // Не-2xx движка при старте прогона → возврат квоты (прогон не начался).
  const refund = () => {
    if (!opts.refundQuota) return;
    decrementAiFundUsage(userId).catch((e: any) =>
      console.warn('[AI-FUND] quota refund failed:', e?.message)
    );
  };
  const proxyReq = http.request(
    {
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: relPath,
      method: req.method,
      headers,
      timeout: timeoutMs,
    },
    (proxyRes) => {
      const code = proxyRes.statusCode || 502;
      if (code < 200 || code >= 300) refund();
      res.status(code);
      const h = proxyRes.headers;
      if (h['content-type']) res.setHeader('Content-Type', h['content-type']);
      if (h['content-disposition']) res.setHeader('Content-Disposition', h['content-disposition']);
      if (h['content-length']) res.setHeader('Content-Length', h['content-length']);
      res.setHeader('X-Accel-Buffering', 'no');
      proxyRes.pipe(res);
    }
  );

  proxyReq.on('timeout', () => {
    proxyReq.destroy(new Error('ta_engine_timeout'));
  });
  proxyReq.on('error', (err: any) => {
    refund(); // движок недоступен/таймаут — 502, квота возвращается
    if (!res.headersSent) {
      // ИБ-фикс (ТЗ-293): без деталей ошибки — err.message палит внутреннее
      // (ETIMEDOUT/ECONNREFUSED/хосты). Статичный текст + error-код для баннера.
      res.status(502).json({
        error: 'ta_engine_unavailable',
        message: 'Движок «ИИ хедж-фонд» недоступен. Попробуйте позже.',
      });
    } else {
      res.destroy();
    }
  });

  req.pipe(proxyReq);
}

// Пути старта полного прогона — на них квота (ТЗ-293 §2в п.5: чат/drawer не
// считаются; бэктест — тоже «вариант прогона», считается как 1 прогон: до
// 5 тикеров × даты = десятки прогонов фреймворка за один вызов).
export function isRunStart(req: Request): boolean {
  if (req.method !== 'POST') return false;
  return req.path === '/api/run' || req.path === '/api/backtest';
}

// ─── Роутер /ta-api (gate json + taLimiter монтируются снаружи) ─────────────
export const taApiRouter = Router();

taApiRouter.use(requireAiFundGate());
taApiRouter.use((req: AuthRequest, res, next) => {
  if (!isRunStart(req)) return next();
  aiFundRunQuota()(req, res, next);
});
// ИБ-фикс (ТЗ-293): чат — LLM-расход на ключ владельца, квота прогонов его
// не покрывает. 30 сообщений/15 мин на userId (taChatLimiter, key userId||IP).
taApiRouter.use('/api/chat', taChatLimiter);
taApiRouter.all('*', (req: AuthRequest, res) => {
  // refundQuota: квота инкрементирована выше (isRunStart) — вернём при не-2xx.
  proxyToEngine(req, res, req.user!.userId, undefined, { refundQuota: isRunStart(req) });
});
