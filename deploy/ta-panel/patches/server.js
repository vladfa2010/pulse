#!/usr/bin/env node
/**
 * Веб-панель TradingAgents — сервер без внешних зависимостей.
 * Запускает анализы через CLI TradingAgents и показывает прогресс,
 * считывая секции отчёта, которые CLI пишет на диск по мере готовности.
 *
 * Аргументы: --port / -p (по умолчанию 7100), --host / -H (по умолчанию 127.0.0.1)
 *
 * ─── ПАТЧ МУЛЬТИТЕНАНТНОСТИ (ТЗ-293, Задача 1б) ────────────────────────────
 * Отличия от архивного server.js (v0.7.1) — см. deploy/ta-panel/patches/README.md:
 *   1. Каждый запрос обязан нести заголовок X-TA-User: <uid> (прокси PULSE ставит его
 *      из JWT). Без заголовка / с некорректным uid → 403. Исключения: OPTIONS и
 *      /api/healthz (для docker-healthcheck).
 *   2. Все пользовательские данные — в per-user каталоге DATA_ROOT/users/<uid>/
 *      (ленивое создание): run-slot, verdicts.jsonl, chat_log, panel_portfolio.json,
 *      memory/trading_memory.md, logs (прогоны CLI). Дочерний CLI получает
 *      TRADINGAGENTS_RESULTS_DIR / TRADINGAGENTS_CACHE_DIR / TRADINGAGENTS_MEMORY_LOG_PATH
 *      на per-user каталог — память и чекпоинты между запусками изолированы.
 *   3. Per-user слот прогона (как раньше — один активный прогон на пользователя,
 *      повторный запрос → 409) + глобальный семафор TA_MAX_CONCURRENT_RUNS (по
 *      умолчанию 2) одновременных Python-прогонов. При исчерпании семафора прогон
 *      встаёт в очередь runQueue, в /api/status виден state: "pending".
 *   4. LLM-ключ — только глобальный из panel_config.json (DATA_ROOT, права 600,
 *      ключ владельца). Per-user ключи из тела запроса игнорируются и в конфиг
 *      не сохраняются.
 *   5. ИБ-фикс (TZ-293 audit): общий секрет backend→движок — каждый запрос
 *      обязан нести заголовок `x-ta-shared` == env TA_SHARED_SECRET (его
 *      ставит прокси PULSE, клиенту значение неизвестно). Без заголовка /
 *      несовпадение / секрет не задан → 403 (без подробностей). Также строгая
 *      валидация тикера/даты (TICKER_RE/RUN_DATE_RE) в GET-эндпоинтах,
 *      строящих путь из query-параметров.
 * ───────────────────────────────────────────────────────────────────────────
 */
const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawn } = require("child_process");

const args = process.argv.slice(2);
function argVal(names, dflt) {
  for (let i = 0; i < args.length; i++) {
    if (names.includes(args[i]) && args[i + 1]) return args[i + 1];
    const eq = args[i].indexOf("=");
    if (eq > 0 && names.includes(args[i].slice(0, eq))) return args[i].slice(eq + 1);
  }
  return dflt;
}
const PORT = parseInt(argVal(["--port", "-p"], "7100"), 10);
const HOST = argVal(["--host", "-H"], "127.0.0.1");

// Путь к фреймворку: env TRADINGAGENTS_DIR — явно (в образе задан), без авто-поиска.
const TA_DIR = process.env.TRADINGAGENTS_DIR;
if (!TA_DIR || !fs.existsSync(path.join(TA_DIR, "cli", "main.py"))) {
  console.error("TRADINGAGENTS_DIR не задан или не содержит cli/main.py");
  process.exit(1);
}
const TA_BIN = path.join(TA_DIR, ".venv", "bin", "tradingagents");

// ─── Мультитенантность: DATA_ROOT (глобальный) и users/<uid> (per-user) ─────
const DATA_ROOT = process.env.TA_DATA_ROOT || path.join(os.homedir(), ".tradingagents");
const USERS_DIR = path.join(DATA_ROOT, "users");
// panel_config.json — ГЛОБАЛЬНЫЙ (ключи владельца, права 600 на volume)
const CONFIG_FILE = path.join(DATA_ROOT, "panel_config.json");
const LMS_LOGS_DIR = path.join(os.homedir(), ".lmstudio", "server-logs"); // отсюда считаем токены (local-провайдер)
const PUBLIC_DIR = path.join(__dirname, "public");
const MAX_CONCURRENT_RUNS = Math.max(1, parseInt(process.env.TA_MAX_CONCURRENT_RUNS || "2", 10) || 2);

const UID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
function sanitizeUid(raw) {
  const uid = String(raw || "").trim();
  if (!UID_RE.test(uid) || uid.includes("..")) return null;
  return uid;
}

// ─── ИБ-фикс (TZ-293 audit): общий секрет + валидация query-параметров ──────
// Секрет — общий для backend и движка (env TA_SHARED_SECRET, 32 байта hex,
// chmod 600 в .env обоих стеков). Значение знает только прокси PULSE: даже
// с подделанным X-TA-User без секрета движок отвечает 403. Секрет не задан —
// тоже 403 (fail closed, движок недоступен до настройки env).
const TA_SHARED_SECRET = process.env.TA_SHARED_SECRET || "";
// Тикер/дата из query в GET-эндпоинтах идут в путь на диск — без валидации
// возможен traversal/мусорный путь (qTicker поднимается в .toUpperCase()).
const TICKER_RE = /^[A-Z0-9.\-^_]{1,20}$/;
const RUN_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** true → ответ 400 уже отправлен (невалидный тикер/дата в query). */
function rejectBadTickerDate(res, qTicker, qDate) {
  if (qTicker && !TICKER_RE.test(qTicker)) { json(res, 400, { error: "bad ticker" }); return true; }
  if (qDate && !RUN_DATE_RE.test(qDate)) { json(res, 400, { error: "bad date" }); return true; }
  return false;
}

// --- настройки панели (глобальные: ключи LLM владельца, токен Finam) ---
function loadPanelConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")); } catch { return {}; }
}
function savePanelConfig(cfg) {
  try {
    fs.mkdirSync(DATA_ROOT, { recursive: true });
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  } catch {}
}

const PROVIDERS = {
  local: {
    label: "Локально (LM Studio)",
    models: "qwen3.8-27b-mlx",
    env: () => ({
      TRADINGAGENTS_LLM_PROVIDER: "openai_compatible",
      TRADINGAGENTS_LLM_BACKEND_URL: "http://localhost:1234/v1",
      TRADINGAGENTS_QUICK_THINK_LLM: "qwen3.8-27b-mlx",
      TRADINGAGENTS_DEEP_THINK_LLM: "qwen3.8-27b-mlx",
    }),
  },
  kimi: {
    label: "Kimi API (Moonshot)",
    models: "kimi-k3 / kimi-k2.6",
    env: (apiKey, preset) => ({
      TRADINGAGENTS_LLM_PROVIDER: "kimi",
      MOONSHOT_API_KEY: apiKey,
      TRADINGAGENTS_QUICK_THINK_LLM: preset.quick,
      TRADINGAGENTS_DEEP_THINK_LLM: preset.deep,
      // .env панели проекта задаёт backend_url для LM Studio; для kimi он мешает
      TRADINGAGENTS_LLM_BACKEND_URL: "",
    }),
  },
  deepseek: {
    label: "DeepSeek API",
    models: "deepseek-v4-pro / deepseek-flash",
    env: (apiKey, preset) => ({
      TRADINGAGENTS_LLM_PROVIDER: "deepseek",
      DEEPSEEK_API_KEY: apiKey,
      TRADINGAGENTS_QUICK_THINK_LLM: preset.quick,
      TRADINGAGENTS_DEEP_THINK_LLM: preset.deep,
      TRADINGAGENTS_LLM_BACKEND_URL: "",
    }),
  },
};

// Пресеты моделей Kimi: что ставить в ярусы deep (менеджеры, риск) и quick (аналитики, трейдер)
const KIMI_PRESETS = {
  k3_k26: { label: "kimi-k3 (deep) + kimi-k2.6 (quick) — рекомендуется", deep: "kimi-k3", quick: "kimi-k2.6" },
  k31pro: { label: "kimi-k3.1-pro — оба яруса (новый флагман)", deep: "kimi-k3.1-pro", quick: "kimi-k3.1-pro" },
  k31hs:  { label: "kimi-k3.1-pro-highspeed — оба яруса (быстрее в 2–3×)", deep: "kimi-k3.1-pro-highspeed", quick: "kimi-k3.1-pro-highspeed" },
  k3:     { label: "kimi-k3 — оба яруса", deep: "kimi-k3", quick: "kimi-k3" },
  k26:    { label: "kimi-k2.6 — оба яруса (дешевле/быстрее)", deep: "kimi-k2.6", quick: "kimi-k2.6" },
};

// Пресеты DeepSeek: v4-pro (флагман, deep) и flash (быстрый, quick)
const DEEPSEEK_PRESETS = {
  pro_flash: { label: "deepseek-v4-pro (deep) + deepseek-flash (quick) — рекомендуется", deep: "deepseek-v4-pro", quick: "deepseek-flash" },
  flash:     { label: "deepseek-flash — оба яруса (быстро и дёшево)", deep: "deepseek-flash", quick: "deepseek-flash" },
  pro:       { label: "deepseek-v4-pro — оба яруса (максимум качества)", deep: "deepseek-v4-pro", quick: "deepseek-v4-pro" },
};

const ANALYST_FILES = {
  market: "market_report.md",
  social: "sentiment_report.md",
  news: "news_report.md",
  fundamentals: "fundamentals_report.md",
};
const ANALYST_NAMES = {
  market: "Рыночный аналитик",
  social: "Сентимент-аналитик",
  news: "Новостной аналитик",
  fundamentals: "Фундаментальный аналитик",
};

// --- per-user контексты: uid → { dir, resultsDir, stateFile, run, ... } ---
const users = new Map();

function emptyRun() {
  return { pid: null, ticker: null, date: null, analysts: [], provider: "local", startedAt: null, finishedAt: null, exitCode: null, error: null, stdout: [], queued: false, queuedParams: null, queuedAt: null };
}

function adoptState(ctx) {
  try {
    const s = JSON.parse(fs.readFileSync(ctx.stateFile, "utf8"));
    if (!s || !s.ticker) return;
    if (s.pid && pidAlive(s.pid)) {
      ctx.run = { ...emptyRun(), ...s, stdout: [] };
    } else if (!s.finishedAt) {
      // прогон прервался (рестарт контейнера убил дочерний Python) —
      // resume только повторным запуском с теми же тикером/датой (чекпоинт на диске)
      ctx.run = { ...emptyRun(), ...s, finishedAt: Date.now(), exitCode: "unknown", stdout: [] };
    } else {
      ctx.run = { ...emptyRun(), ...s, stdout: [] }; // завершённый прогон — для статистики и токенов
    }
  } catch {}
}

function getUser(uid) {
  let ctx = users.get(uid);
  if (ctx) return ctx;
  const dir = path.join(USERS_DIR, uid);
  ctx = {
    uid,
    dir,
    resultsDir: path.join(dir, "logs"),
    stateFile: path.join(dir, "panel_state.json"),
    verdictsFile: path.join(dir, "verdicts.jsonl"),
    chatlogDir: path.join(dir, "chat_log"),
    tooluseFile: path.join(dir, "chat_log", "tool_use.json"),
    run: emptyRun(),
  };
  adoptState(ctx);
  users.set(uid, ctx);
  return ctx;
}

function saveState(ctx) {
  try {
    fs.mkdirSync(ctx.dir, { recursive: true });
    const r = ctx.run;
    fs.writeFileSync(ctx.stateFile, JSON.stringify({ pid: r.pid, ticker: r.ticker, date: r.date, analysts: r.analysts, provider: r.provider, models: r.models, runType: r.runType, startedAt: r.startedAt, finishedAt: r.finishedAt, exitCode: r.exitCode, error: r.error }));
  } catch {}
}
function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}
function syncRunState(ctx) {
  const r = ctx.run;
  if (r.queued) return;
  if (r.pid && r.finishedAt === null && !pidAlive(r.pid)) {
    r.finishedAt = Date.now();
    r.exitCode = r.exitCode ?? "unknown";
    saveState(ctx);
  }
}

function runDir(ctx) {
  const r = ctx.run;
  if (!r.ticker || !r.date) return null;
  return path.join(ctx.resultsDir, r.ticker, r.date);
}
function reportsDir(ctx) {
  const d = runDir(ctx);
  return d ? path.join(d, "reports") : null;
}
function tailFile(file, maxLines, maxChars) {
  try {
    const text = fs.readFileSync(file, "utf8");
    const lines = text.split("\n");
    let tail = lines.slice(-maxLines).join("\n");
    if (tail.length > maxChars) tail = tail.slice(-maxChars);
    return tail;
  } catch {
    return "";
  }
}
function readIfExists(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** Подсчёт токенов по логам LM Studio за окно прогона (глобально — только local-провайдер). */
let tokenCache = { at: 0, result: null, files: "" };
function countTokens(startMs, endMs) {
  const now = Date.now();
  let filesSignature = "";
  const logFiles = [];
  const walkLogs = (dir) => {
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f);
      const st = fs.statSync(p);
      if (st.isDirectory()) walkLogs(p);
      else if (f.endsWith(".log")) { logFiles.push(p); filesSignature += f + st.mtimeMs + "|"; }
    }
  };
  try { walkLogs(LMS_LOGS_DIR); } catch { return null; }
  if (tokenCache.result && now - tokenCache.at < 15000 && tokenCache.files === filesSignature) return tokenCache.result;

  let calls = 0, prompt = 0, completion = 0, reasoning = 0;
  for (const fp of logFiles) {
    let lines;
    try { lines = fs.readFileSync(fp, "utf8").split("\n"); } catch { continue; }
    let lastTs = null, lastModel = "";
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      const m = l.match(/^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\]/);
      if (m) lastTs = new Date(m[1].replace(" ", "T")).getTime();
      const mm = l.match(/"model":\s*"([^"]+)"/);
      if (mm) lastModel = mm[1];
      if (l.includes('"usage": {')) {
        const block = lines.slice(i, i + 8).join("\n");
        const p = block.match(/"prompt_tokens":\s*(\d+)/);
        const c = block.match(/"completion_tokens":\s*(\d+)/);
        const r = block.match(/"reasoning_tokens":\s*(\d+)/);
        if (p && c && lastTs !== null && lastTs >= startMs && lastTs <= endMs && lastModel.startsWith("qwen")) {
          calls++; prompt += +p[1]; completion += +c[1]; reasoning += r ? +r[1] : 0;
        }
      }
    }
  }
  const result = calls ? { calls, prompt, completion, reasoning, total: prompt + completion } : null;
  tokenCache = { at: now, result, files: filesSignature };
  return result;
}

/** Ищет complete_report.html прогона пользователя: в папке прогона и в logs/reports/<ТИКЕР>_… */
function findFullReport(ctx) {
  const r = ctx.run;
  if (!r.ticker) return null;
  const candidates = [];
  const walk = (dir) => {
    if (!dir || !fs.existsSync(dir)) return;
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f);
      const st = fs.statSync(p);
      if (st.isDirectory()) walk(p);
      else if (f === "complete_report.html") candidates.push({ p, mtime: st.mtimeMs });
    }
  };
  walk(runDir(ctx));
  try {
    const repRoot = path.join(ctx.resultsDir, "reports");
    for (const d of fs.readdirSync(repRoot)) {
      if (d.toUpperCase().startsWith(r.ticker.toUpperCase() + "_")) {
        const p = path.join(repRoot, d, "complete_report.html");
        if (fs.existsSync(p)) candidates.push({ p, mtime: fs.statSync(p).mtimeMs });
      }
    }
  } catch {}
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.mtime - a.mtime);
  return candidates[0].p;
}

/** Собирает снимок прогресса с диска (per-user). */
function collectStatus(ctx) {
  syncRunState(ctx);
  const r = ctx.run;
  const rd = reportsDir(ctx);
  const files = {};
  if (rd && fs.existsSync(rd)) {
    for (const f of fs.readdirSync(rd)) {
      if (f.endsWith(".md") || f.endsWith(".html")) {
        const st = fs.statSync(path.join(rd, f));
        files[f] = { size: st.size, mtime: st.mtimeMs };
      }
    }
  }
  const has = (f) => !!files[f];

  const analystStatus = {};
  for (const [key, fname] of Object.entries(ANALYST_FILES)) {
    if (r.analysts.includes(key)) analystStatus[key] = has(fname) ? "done" : "pending";
  }

  const plan = has("investment_plan.md");
  const trader = has("trader_investment_plan.md");
  const ftd = has("final_trade_decision.md");
  let risk = false, pm = false;
  const ftdText = rd && ftd ? readIfExists(path.join(rd, "final_trade_decision.md")) || "" : "";
  if (ftd) {
    // k2.6 не пишет заголовки ### — ищем и свободные вхождения
    risk = /###\s*(Aggressive|Conservative|Neutral)|(Aggressive|Conservative|Neutral)\s+(Analyst|analyst)/i.test(ftdText);
    pm = /###\s*Portfolio Manager Decision|Portfolio Manager|\*\*Price Target\*\*/i.test(ftdText);
    // процесс завершил работу, а файл решения есть — считаем этапы закрытыми
    if ((!pm || !risk) && r.finishedAt !== null && ftdText.length > 1500) { risk = true; pm = true; }
  }

  const logFile = runDir(ctx) ? path.join(runDir(ctx), "message_tool.log") : null;
  const msgLog = logFile ? tailFile(logFile, 80, 60000) : "";

  const htmlReport = findFullReport(ctx);

  const state = r.queued
    ? "pending"
    : r.pid && pidAlive(r.pid)
      ? "running"
      : r.error
        ? "error"
        : r.finishedAt !== null
          ? "done"
          : "idle";

  // очередь глобального семафора: позиция этого пользователя
  let queuePosition = null;
  if (r.queued) {
    const i = runQueue.findIndex((q) => q.ctx === ctx);
    queuePosition = i >= 0 ? i + 1 : null;
  }

  // токены: приоритет — stats.json от CLI (работает для любого провайдера, включая Kimi);
  // иначе для локальных прогонов считаем по логам LM Studio
  let tokens = null, wallTimes = null, totalsRounds = null;
  const statsFile = runDir(ctx) ? path.join(runDir(ctx), "stats.json") : null;
  if (statsFile) {
    try {
      const s = JSON.parse(fs.readFileSync(statsFile, "utf8"));
      if (s && (s.tokens_in || s.tokens_out)) {
        tokens = { calls: s.llm_calls || 0, prompt: s.tokens_in || 0, completion: s.tokens_out || 0, reasoning: 0, total: (s.tokens_in || 0) + (s.tokens_out || 0), source: "cli" };
      }
      if (s && s.analyst_wall_times && Object.keys(s.analyst_wall_times).length) wallTimes = s.analyst_wall_times;
      if (s && (s.debate_rounds || s.risk_rounds)) totalsRounds = { debate: s.debate_rounds, risk: s.risk_rounds };
    } catch {}
  }
  if (!tokens && r.startedAt && (r.provider || "local") === "local") {
    tokens = countTokens(r.startedAt, r.finishedAt || Date.now());
    if (tokens) tokens.source = "lms";
  }

  // живой прогресс: progress.json пишется CLI после каждого узла графа
  let progress = null;
  try {
    const pf = runDir(ctx) ? path.join(runDir(ctx), "progress.json") : null;
    if (pf && fs.existsSync(pf)) progress = JSON.parse(fs.readFileSync(pf, "utf8"));
  } catch {}

  // возобновление с чекпоинта — анонс CLI падает в message_tool.log
  const resumed = (msgLog || "").includes("Resuming the saved run");

  // прогресс бэктеста из stdout: строки вида [done/total] TICKER DATE
  let cellsProgress = null;
  if ((r.runType || "analysis") === "backtest" && r.stdout.length) {
    const m = r.stdout.join("\n").match(/\[(\d+)\/(\d+)\]/g);
    if (m) {
      const last = m[m.length - 1].match(/\[(\d+)\/(\d+)\]/);
      cellsProgress = { done: +last[1], total: +last[2] };
    }
  }

  // сторож зависания: секунды с последнего живого следа прогона
  let stallSec = null;
  if (state === "running" && runDir(ctx)) {
    let last = 0;
    for (const f of ["events.jsonl", "progress.json", "message_tool.log"]) {
      try { last = Math.max(last, fs.statSync(path.join(runDir(ctx), f)).mtimeMs); } catch {}
    }
    if (last) stallSec = Math.round((Date.now() - last) / 1000);
  }

  return {
    state,
    queuePosition,
    stallSec,
    run: r.ticker ? { ticker: r.ticker, date: r.date, analysts: r.analysts, provider: r.provider, providerLabel: (PROVIDERS[r.provider] || PROVIDERS.local).label, providerModels: r.models || (PROVIDERS[r.provider] || PROVIDERS.local).models, runType: r.runType || "analysis", cells: cellsProgress, startedAt: r.startedAt, queuedAt: r.queuedAt, finishedAt: r.finishedAt, exitCode: r.exitCode, error: r.error } : null,
    stages: { analysts: analystStatus, research: plan, trader, risk, pm },
    files,
    msgLog,
    stdout: r.stdout.slice(-80).join("\n"),
    htmlReport: htmlReport ? true : false,
    tokens,
    progress,
    resumed,
    wallTimes,
    totalsRounds,
  };
}

/** Дерево итогового отчёта для тикера (per-user): директория logs/reports/<ТИКЕР>_…
 *  Сначала точное совпадение по дате в имени (…_YYYYMMDD…), иначе свежайшая. */
function findReportDir(ctx, ticker, date) {
  const repRoot = path.join(ctx.resultsDir, "reports");
  let dirs = [];
  try {
    dirs = fs.readdirSync(repRoot)
      .filter((d) => d.toUpperCase().startsWith(ticker.toUpperCase() + "_"))
      .map((d) => ({ d, mtime: fs.statSync(path.join(repRoot, d)).mtimeMs }))
      .filter((x) => fs.existsSync(path.join(repRoot, x.d, "complete_report.html")));
  } catch { return null; }
  if (!dirs.length) return null;
  if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
    const stamp = date.replace(/-/g, "");
    const exact = dirs.find((x) => x.d.includes("_" + stamp));
    if (exact) return path.join(repRoot, exact.d, "complete_report.html");
  }
  dirs.sort((a, b) => b.mtime - a.mtime);
  return path.join(repRoot, dirs[0].d, "complete_report.html");
}

/** Список завершённых прогонов пользователя. */
function listRuns(ctx) {
  const out = [];
  try {
    for (const ticker of fs.readdirSync(ctx.resultsDir)) {
      if (ticker === "reports") continue;
      const td = path.join(ctx.resultsDir, ticker);
      if (!fs.statSync(td).isDirectory()) continue;
      for (const date of fs.readdirSync(td)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue; // только папки прогонов
        const rd = path.join(td, date);
        if (!fs.statSync(rd).isDirectory()) continue;
        const hasHtml = !!findReportDir(ctx, ticker, date);
        out.push({ ticker, date, mtime: fs.statSync(rd).mtimeMs, hasDecision: fs.existsSync(path.join(rd, "reports", "final_trade_decision.md")), hasHtml });
      }
    }
  } catch {}
  return out.sort((a, b) => b.mtime - a.mtime).slice(0, 50);
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(body);
}

// ─── Глобальный семафор конкурентности (ТЗ-293, п.3 Задачи 1б) ──────────────
let activeRuns = 0;                       // сколько Python-прогонов сейчас работает
const runQueue = [];                      // [{ctx, params, kind}] — ожидают семафора

/** LLM-ключ провайдера — только глобальный из panel_config.json (ключ владельца).
 *  Per-user ключи из тела запроса в v1 не используются и в конфиг не пишутся. */
function providerEnvFor(provKey, kimiPreset, dsPreset) {
  const cfg = loadPanelConfig();
  if (provKey === "kimi") {
    const key = (cfg.kimiApiKey || "").trim();
    if (!key) return { error: "На сервере не задан ключ Kimi (panel_config.json)" };
    const preset = KIMI_PRESETS[kimiPreset] || KIMI_PRESETS.k3_k26;
    const env = PROVIDERS.kimi.env(key, preset);
    env._modelsLabel = preset.deep === preset.quick ? preset.deep : `${preset.deep} / ${preset.quick}`;
    return { env };
  }
  if (provKey === "deepseek") {
    const key = (cfg.deepseekApiKey || "").trim();
    if (!key) return { error: "На сервере не задан ключ DeepSeek (panel_config.json)" };
    const preset = DEEPSEEK_PRESETS[dsPreset] || DEEPSEEK_PRESETS.pro_flash;
    const env = PROVIDERS.deepseek.env(key, preset);
    env._modelsLabel = preset.deep === preset.quick ? preset.deep : `${preset.deep} / ${preset.quick}`;
    return { env };
  }
  const env = PROVIDERS.local.env();
  env._modelsLabel = PROVIDERS.local.models;
  return { env };
}

/** Per-user env для дочернего CLI: результаты/кэш/память — в каталог пользователя. */
function userEnv(ctx, base) {
  const env = { ...base };
  env.TRADINGAGENTS_RESULTS_DIR = ctx.resultsDir;
  env.TRADINGAGENTS_CACHE_DIR = path.join(ctx.dir, "cache");
  env.TRADINGAGENTS_MEMORY_LOG_PATH = path.join(ctx.dir, "memory", "trading_memory.md");
  try {
    fs.mkdirSync(ctx.resultsDir, { recursive: true });
    fs.mkdirSync(env.TRADINGAGENTS_CACHE_DIR, { recursive: true });
    fs.mkdirSync(path.dirname(env.TRADINGAGENTS_MEMORY_LOG_PATH), { recursive: true });
  } catch {}
  return env;
}

function validateBacktest(params) {
  const list = (params.tickers || "").split(",").map((t) => t.trim().toUpperCase()).filter((t) => /^[A-Z0-9.\-^_]+$/.test(t));
  if (!list.length) return { error: "Укажите тикеры через запятую" };
  if (list.length > 5) return { error: "Не более 5 тикеров за бэктест" };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(params.start || "") || !/^\d{4}-\d{2}-\d{2}$/.test(params.end || "")) return { error: "Даты YYYY-MM-DD" };
  if (params.start > params.end) return { error: "start позже end" };
  const step = parseInt(params.every, 10) || 7;
  if (step < 1 || step > 30) return { error: "Шаг 1–30 дней" };
  return { list };
}

function launchBacktest(ctx, params, list) {
  // ТЗ-298: LLM-провайдер — всегда DeepSeek (решение владельца 2026-12-30),
  // задаётся сервером; params.provider/kimiPreset игнорируются.
  const provKey = "deepseek";
  const p = providerEnvFor(provKey, params.kimiPreset, params.dsPreset);
  if (p.error) return { error: p.error };

  const env = userEnv(ctx, process.env);
  if (provKey === "local") delete env.MOONSHOT_API_KEY;
  Object.assign(env, p.env);
  delete env._modelsLabel;

  const cliArgs = ["backtest", list.join(","), "--start", params.start, "--end", params.end, "--every", String(parseInt(params.every, 10) || 7)];
  const validAn = (params.analysts || []).filter((a) => ANALYST_FILES[a]);
  if (validAn.length) cliArgs.push("--analysts", validAn.join(","));

  const proc = spawn(TA_BIN, cliArgs, { cwd: TA_DIR, env, detached: true });
  ctx.run = { ...emptyRun(), pid: proc.pid, ticker: list.join(","), date: params.start + " → " + params.end, analysts: validAn, provider: provKey, models: p.env._modelsLabel, runType: "backtest", startedAt: Date.now() };
  activeRuns++;
  saveState(ctx);
  attachProc(proc, ctx);
  return { ok: true };
}

function startBacktest(ctx, params) {
  syncRunState(ctx);
  if (ctx.run.queued) return { error: "Прогон уже ждёт в очереди — дождитесь его старта" };
  if (ctx.run.pid && pidAlive(ctx.run.pid)) return { error: "Уже идёт прогон — дождитесь завершения или остановите его" };
  const v = validateBacktest(params);
  if (v.error) return v;
  if (activeRuns >= MAX_CONCURRENT_RUNS) {
    ctx.run = { ...emptyRun(), queued: true, queuedParams: params, queuedAt: Date.now(), ticker: v.list.join(","), date: params.start + " → " + params.end, runType: "backtest" };
    runQueue.push({ ctx, params, kind: "backtest" });
    return { ok: true, queued: true };
  }
  return launchBacktest(ctx, params, v.list);
}

function attachProc(proc, ctx) {
  const onData = (buf) => {
    const lines = buf.toString().split("\n");
    for (const l of lines) {
      const clean = l.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "").trim();
      if (clean) ctx.run.stdout.push(clean);
    }
    if (ctx.run.stdout.length > 800) ctx.run.stdout = ctx.run.stdout.slice(-800);
  };
  proc.stdout.on("data", onData);
  proc.stderr.on("data", onData);
  proc.on("exit", (code, signal) => {
    if (ctx.run.pid === proc.pid) {
      ctx.run.pid = null;
      ctx.run.finishedAt = Date.now();
      ctx.run.exitCode = signal ? `signal ${signal}` : code;
      saveState(ctx);
    }
    activeRuns = Math.max(0, activeRuns - 1);
    drainQueue();
  });
  proc.on("error", (err) => {
    if (ctx.run.pid === proc.pid) {
      ctx.run.pid = null;
      ctx.run.finishedAt = Date.now();
      ctx.run.error = String(err);
      saveState(ctx);
    }
    activeRuns = Math.max(0, activeRuns - 1);
    drainQueue();
  });
  proc.unref();
}

/** После освобождения семафора — стартуем следующие прогоны из очереди. */
function drainQueue() {
  while (activeRuns < MAX_CONCURRENT_RUNS && runQueue.length) {
    const item = runQueue.shift();
    const ctx = item.ctx;
    if (!ctx.run.queued) continue; // отменён через /api/stop
    syncRunState(ctx);
    if (ctx.run.pid && pidAlive(ctx.run.pid)) continue; // слот занят — не должно случаться
    const params = ctx.run.queuedParams;
    ctx.run.queued = false;
    ctx.run.queuedParams = null;
    let r;
    if (item.kind === "backtest") {
      const v = validateBacktest(params);
      r = v.error ? v : launchBacktest(ctx, params, v.list);
    } else {
      const v = validateRun(params);
      r = v.error ? v : launchRun(ctx, params, v.chosen);
    }
    if (r.error) {
      ctx.run = { ...emptyRun(), error: r.error, finishedAt: Date.now() };
      saveState(ctx);
    }
  }
}

function validateRun(params) {
  if (!/^[A-Za-z0-9.\-^_]+$/.test(params.ticker || "")) return { error: "Некорректный тикер" };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(params.date || "")) return { error: "Дата должна быть YYYY-MM-DD" };
  const valid = Object.keys(ANALYST_FILES);
  const chosen = (params.analysts || []).filter((a) => valid.includes(a));
  if (!chosen.length) return { error: "Выберите хотя бы одного аналитика" };
  return { chosen };
}

function launchRun(ctx, params, chosen) {
  // ТЗ-298: провайдер форсируется сервером — всегда deepseek (дефолт UI «local»
  // обречён на проде: LM Studio нет; выбор юзера игнорируем).
  const provKey = "deepseek";
  const p = providerEnvFor(provKey, params.kimiPreset, params.dsPreset);
  if (p.error) return { error: p.error };

  const cliArgs = ["--ticker", params.ticker, "--date", params.date, "--analysts", chosen.join(","), "--save", "--no-show"];
  if (params.checkpoint) cliArgs.push("--checkpoint");

  // портфель: агенты считают объёмы от реальной книги
  let portfolioPath = null;
  const portfolio = params.portfolio;
  if (portfolio && Array.isArray(portfolio.positions) && portfolio.positions.length) {
    const clean = {
      cash: Number(portfolio.cash) || 0,
      currency: "USD",
      positions: portfolio.positions
        .filter((p) => p && /^[A-Za-z0-9.\-^_]+$/.test(p.ticker || "") && Number(p.quantity) > 0)
        .map((p) => ({ ticker: String(p.ticker).toUpperCase(), quantity: Number(p.quantity), average_price: Number(p.average_price) || 0 })),
    };
    if (clean.positions.length) {
      portfolioPath = path.join(ctx.dir, "panel_portfolio.json");
      try {
        fs.mkdirSync(ctx.dir, { recursive: true });
        fs.writeFileSync(portfolioPath, JSON.stringify(clean), { mode: 0o600 });
        cliArgs.push("--portfolio", portfolioPath);
      } catch { portfolioPath = null; }
    }
  }

  const env = userEnv(ctx, process.env);
  if (params.debateRounds) env.TRADINGAGENTS_MAX_DEBATE_ROUNDS = String(params.debateRounds);
  if (params.riskRounds) env.TRADINGAGENTS_MAX_RISK_ROUNDS = String(params.riskRounds);
  if (provKey === "local") delete env.MOONSHOT_API_KEY; // локальный прогон не должен тянуть облачный ключ
  Object.assign(env, p.env);
  const modelsLabel = env._modelsLabel;
  delete env._modelsLabel;

  const proc = spawn(TA_BIN, cliArgs, { cwd: TA_DIR, env, detached: true });
  ctx.run = { ...emptyRun(), pid: proc.pid, ticker: params.ticker, date: params.date, analysts: chosen, provider: provKey, models: modelsLabel, runType: "analysis", startedAt: Date.now() };
  activeRuns++;
  saveState(ctx);
  attachProc(proc, ctx);
  return { ok: true };
}

function startRun(ctx, params) {
  syncRunState(ctx);
  if (ctx.run.queued) return { error: "Прогон уже ждёт в очереди — дождитесь его старта" };
  if (ctx.run.pid && pidAlive(ctx.run.pid)) return { error: "Уже идёт прогон — дождитесь завершения или остановите его" };
  const v = validateRun(params);
  if (v.error) return v;
  if (activeRuns >= MAX_CONCURRENT_RUNS) {
    ctx.run = { ...emptyRun(), queued: true, queuedParams: params, queuedAt: Date.now(), ticker: params.ticker, date: params.date, analysts: v.chosen, runType: "analysis" };
    runQueue.push({ ctx, params, kind: "run" });
    return { ok: true, queued: true };
  }
  return launchRun(ctx, params, v.chosen);
}

const cache = {}; // общий кэш маршрутов (графики, Yahoo) — не пользовательские данные
const yahooFetchedAt = {}; // когда тикер рено обновлялся из сети (не кэш)

/** Российский департамент: Finam Trade API (глобальный токен из panel_config). */
const FINAM_ALIASES = {
  "СБЕР": "SBER", "СБЕРБАНК": "SBER", "SBER": "SBER",
  "ГАЗПРОМ": "GAZP", "GAZP": "GAZP",
  "ЯНДЕКС": "YDEX", "YDEX": "YDEX",
  "ЛУКОЙЛ": "LKOH", "LKOH": "LKOH",
  "РОСНЕФТЬ": "ROSN", "ROSN": "ROSN",
  "ВТБ": "VTBR", "VTBR": "VTBR",
  "ТИНЬКОФФ": "TCSG", "TCSG": "TCSG",
  "НОРНИКЕЛЬ": "GMKN", "GMKN": "GMKN",
  "МАГНИТ": "MGNT", "MGNT": "MGNT",
  "ТАТНЕФТЬ": "TATN", "TATN": "TATN",
  "ПОЛЮС": "PLZL", "PLZL": "PLZL",
  "СЕВЕРСТАЛЬ": "CHMF", "CHMF": "CHMF",
  "АЭРОФЛОТ": "AFLT", "AFLT": "AFLT",
  "МТС": "MTSS", "MTSS": "MTSS",
  "МЕГАФОН": "MFON", "MFON": "MFON",
  "РЖД": "RZHD", "РУСАЛ": "RUAL", "RUAL": "RUAL",
  "СОГЛАЗИЕ": "SNGS", "СБЕР СТРАХОВАНИЕ": "SBERP",
};
function moexTicker(input) {
  const q = String(input || "").trim().toUpperCase();
  if (FINAM_ALIASES[q]) return FINAM_ALIASES[q];
  const m = q.match(/^([A-Z0-9]{2,6})\.(ME|MCX|MOEX)$/);
  if (m) return m[1];
  if (/^[A-Z0-9]{2,6}$/.test(q)) return q; // латинский тикер MOEX
  return null;
}
let finamAssetsCache = { at: 0, assets: [] };
async function finamAssetsCached() {
  if (finamAssetsCache.assets.length && Date.now() - finamAssetsCache.at < 24 * 3600 * 1000) {
    return { assets: finamAssetsCache.assets };
  }
  const j = await finamRequest("/v1/assets");
  if (j.error) return { error: j.error };
  const assets = j.assets || [];
  if (assets.length) finamAssetsCache = { at: Date.now(), assets };
  return { assets };
}
function finamSymbol(ticker) { return moexTicker(ticker) + "@MISX"; }
/** ТЗ-298: обмен secret→JWT и кэш (как finamAuth.ts бэкенда, в миниатюре).
 *  finamToken в panel_config.json может быть secret (не начинается с eyJ) —
 *  Finam Trade API ждёт JWT; меняем сами, кэш 15 мин. */
let finamJwtCache = { token: "", at: 0 };
function finamSession(secret) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ secret });
    const rq = https.request({ hostname: "api.finam.ru", path: "/v1/sessions", method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), "User-Agent": "tradingagents-panel" }, timeout: 15000 }, (rs) => {
      let b = "";
      rs.on("data", (c) => (b += c));
      rs.on("end", () => {
        if (rs.statusCode !== 200) return resolve({ error: "Finam sessions HTTP " + rs.statusCode });
        try {
          const j = JSON.parse(b);
          resolve(j.token ? { token: j.token } : { error: "Finam /v1/sessions не вернул token" });
        } catch { resolve({ error: "неразборчивый ответ Finam sessions" }); }
      });
    });
    rq.on("timeout", () => { rq.destroy(); resolve({ error: "таймаут Finam sessions" }); });
    rq.on("error", (e) => resolve({ error: "сбой связи с Finam: " + e.message }));
    rq.end(body);
  });
}
let finamJwtInflight = null; // single-flight: два параллельных запроса при пустом кэше → один обмен
async function finamJwt() {
  const cfg = loadPanelConfig();
  const tok = (cfg.finamToken || "").trim();
  if (!tok) return { error: "нет токена Finam — задайте finamToken в panel_config.json" };
  if (tok.startsWith("eyJ")) return { jwt: tok }; // уже JWT
  if (finamJwtCache.token && Date.now() - finamJwtCache.at < 15 * 60 * 1000) return { jwt: finamJwtCache.token };
  if (finamJwtInflight) return finamJwtInflight;
  finamJwtInflight = (async () => {
    try {
      const s = await finamSession(tok);
      if (s.error) return { error: s.error };
      finamJwtCache = { token: s.token, at: Date.now() };
      return { jwt: s.token };
    } finally {
      finamJwtInflight = null;
    }
  })();
  return finamJwtInflight;
}
async function finamRequest(path) {
  const jr = await finamJwt();
  if (jr.error) return { error: jr.error };
  return finamRequestWithJwt(path, jr.jwt, true);
}
function finamRequestWithJwt(path, jwt, canReauth) {
  return new Promise((resolve) => {
    const rq = https.request({ hostname: "api.finam.ru", path, headers: { "Authorization": jwt, "User-Agent": "tradingagents-panel" }, timeout: 15000 }, (rs) => {
      let b = "";
      rs.on("data", (c) => (b += c));
      rs.on("end", async () => {
        // ТЗ-298: re-mint при 401 / 500{code:2} — один retry (прецедент isAuthError)
        let authFailCode = 0;
        if (rs.statusCode === 401) authFailCode = 401;
        else if (rs.statusCode === 500) { try { if (JSON.parse(b).code === 2) authFailCode = 500; } catch {} }
        if (authFailCode) {
          console.error("[TA-DATA] finam auth failed:", authFailCode, "— re-mint JWT");
          if (canReauth) {
            finamJwtCache = { token: "", at: 0 };
            const again = await finamJwt();
            if (!again.error) return resolve(finamRequestWithJwt(path, again.jwt, false));
          }
          return resolve({ error: "авторизация Finam не пройдена (JWT отклонён, обмен secret не помог)" });
        }
        // ТЗ-299: HTTP≠200 — логируем код (тело не логируем)
        if (rs.statusCode !== 200) {
          console.error("[TA-DATA] finam http failed:", rs.statusCode, path.split("?")[0]);
          return resolve({ error: "Finam HTTP " + rs.statusCode });
        }
        try { resolve(JSON.parse(b)); } catch { resolve({ error: "неразборчивый ответ Finam (HTTP 200, не JSON)" }); }
      });
    });
    rq.on("timeout", () => { rq.destroy(); console.error("[TA-DATA] finam request failed:", path.split("?")[0], "timeout"); resolve({ error: "таймаут Finam" }); });
    rq.on("error", (e) => { console.error("[TA-DATA] finam request failed:", path.split("?")[0], e.code || e.message); resolve({ error: "сбой связи с Finam: " + e.message }); });
    rq.end();
  });
}
/** Дневные свечи с Finam: bars таймфрейм DAY. */
async function fetchFinamCandles(ticker) {
  const sym = finamSymbol(ticker);
  // Формат как в бэкенде (finamMarketAdapter): TIME_FRAME_D + обязательный
  // интервал — без него Finam отвечает 400.
  const to = new Date();
  const from = new Date(to.getTime() - 366 * 24 * 3600 * 1000);
  const qs = "timeframe=TIME_FRAME_D"
    + "&interval.start_time=" + encodeURIComponent(from.toISOString())
    + "&interval.end_time=" + encodeURIComponent(to.toISOString());
  const j = await finamRequest(`/v1/instruments/${encodeURIComponent(sym)}/bars?${qs}`);
  if (j.error) return { error: j.error };
  const bars = j.bars || [];
  const candles = bars.map((b) => ({
    time: Math.floor(new Date(b.timestamp).getTime() / 1000),
    open: +b.open.value, high: +b.high.value, low: +b.low.value, close: +b.close.value,
    volume: +(b.volume || 0),
  })).filter((c) => c.time && c.close).sort((a, b) => a.time - b.time);
  if (!candles.length) return { error: `Finam не вернул свечи по ${sym}` };
  finamFetchedAt[moexTicker(ticker)] = Date.now();
  return { ticker: moexTicker(ticker) + ".ME", currency: "RUB", candles, freshAt: Date.now() };
}
const finamFetchedAt = {};

/** Загрузка дневных свечей с Yahoo (1 год), с кэшем 10 минут.
 * ТЗ-299: ошибки больше не глотаем молча — лог [TA-DATA] + причина в /api/chart. */
const yahooErrors = {}; // ticker → { detail, at } — последняя причина неудачи
function fetchYahooCandles(ticker) {
  return new Promise((resolve) => {
    const cacheKey = "chart:" + ticker;
    if (cache[cacheKey] && Date.now() - cache[cacheKey].at < 600000) return resolve(cache[cacheKey].data);
    yahooFetchedAt[ticker] = 0; // помечаем «обновляется», чтобы не показывать ложную свежесть
    const fail = (detail) => {
      yahooErrors[ticker] = { detail, at: Date.now() };
      console.error("[TA-DATA] yahoo fetch failed:", ticker, detail);
      resolve(null);
    };
    const rq = https.request(
      { hostname: "query1.finance.yahoo.com", path: `/v8/finance/chart/${encodeURIComponent(ticker)}?range=1y&interval=1d`, headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36" }, timeout: 10000 },
      (rs) => {
        let b = "";
        rs.on("data", (c) => (b += c));
        rs.on("end", () => {
          try {
            const data = JSON.parse(b);
            const result = data && data.chart && data.chart.result && data.chart.result[0];
            if (!result) return fail("bad payload, http " + rs.statusCode);
            const ts = result.timestamp || [];
            const q = (result.indicators && result.indicators.quote && result.indicators.quote[0]) || {};
            const candles = [];
            for (let i = 0; i < ts.length; i++) {
              if (q.close && q.close[i] != null) {
                candles.push({ time: ts[i], open: q.open[i], high: q.high[i], low: q.low[i], close: q.close[i], volume: q.volume ? q.volume[i] : 0 });
              }
            }
            const payload = { ticker, currency: (result.meta && result.meta.currency) || "", candles };
            cache[cacheKey] = { at: Date.now(), data: payload };
            yahooFetchedAt[ticker] = Date.now();
            delete yahooErrors[ticker];
            resolve(payload);
          } catch { fail("bad json, http " + rs.statusCode); }
        });
      }
    );
    rq.on("timeout", () => { rq.destroy(); fail("timeout"); });
    rq.on("error", (e) => fail(e.code || e.message || "network error"));
    rq.end();
  });
}

/** Блок «предложение» из финального решения: формат Kimi (FINAL TRANSACTION PROPOSAL)
 *  или формат DeepSeek (Executive Summary → Investment Thesis). */
function extractProposal(ftdText) {
  const t = ftdText || "";
  return ((t.match(/FINAL TRANSACTION PROPOSAL:([\s\S]*?)(<!--|$)/i) || [])[1] || "")
      || ((t.match(/\*\*Executive Summary\*\*:([\s\S]*?)(\n\s*\n\*\*|$)/i) || [])[1] || "")
      || ((t.match(/\*\*Investment Thesis\*\*:([\s\S]*?)(\n\s*\n\*\*|$)/i) || [])[1] || "");
}

/** Извлекает уровни стопа и целей из FINAL TRANSACTION PROPOSAL (по ключевым словам). */
function parseLevelsFromDecision(ftdText) {
  const proposal = extractProposal(ftdText);
  const stops = [], targets = [];
  for (const chunk of proposal.split(/[;.]\s*/)) {
    const nums = [...chunk.matchAll(/\$?(\d{1,5}(?:[.,]\d+)?)/g)].map((m) => +m[1].replace(",", "."));
    if (/stop|стоп/i.test(chunk)) stops.push(...nums);
    if (/target|цель/i.test(chunk)) targets.push(...nums);
  }
  return { stops, targets };
}

/** Симуляция сделки по дневным свечам: стоп/цель/открытая позиция.
 *  bearish: стоп сверху, цели снизу; bullish — наоборот. В один день стоп проверяется первым (консервативно). */
function simulateSignal({ bearish, entry, candles, fromIndex, stops, targets }) {
  const adverse = (bearish ? stops.filter((s) => s > entry) : stops.filter((s) => s < entry));
  const favorable = (bearish ? targets.filter((t) => t < entry) : targets.filter((t) => t > entry));
  const stop = adverse.length ? (bearish ? Math.min(...adverse) : Math.max(...adverse)) : null;
  const target = favorable.length ? (bearish ? Math.max(...favorable) : Math.min(...favorable)) : null;
  for (let i = fromIndex; i < candles.length; i++) {
    const c = candles[i];
    if (stop !== null && (bearish ? c.high >= stop : c.low <= stop)) {
      return { effectPct: +(((bearish ? entry - stop : stop - entry) / entry) * 100).toFixed(2), status: "stop", exitPrice: stop };
    }
    if (target !== null && (bearish ? c.low <= target : c.high >= target)) {
      return { effectPct: +(((bearish ? entry - target : target - entry) / entry) * 100).toFixed(2), status: "target", exitPrice: target };
    }
  }
  const last = candles[candles.length - 1].close;
  return { effectPct: +(((bearish ? entry - last : last - entry) / entry) * 100).toFixed(2), status: "open", exitPrice: +last.toFixed(2) };
}

/** Парсит журнал памяти решений пользователя (memory/trading_memory.md — per-user). */
function parseMemoryLog(ctx) {
  const mem = readIfExists(path.join(ctx.dir, "memory", "trading_memory.md")) || "";
  const entries = [];
  const re = /\[(\d{4}-\d{2}-\d{2}) \| ([A-Z0-9.\-^_]+) \| ([^\]|]+) \| ([^\]]+)\]/g;
  let m;
  while ((m = re.exec(mem)) !== null) {
    entries.push({ date: m[1], ticker: m[2], rating: m[3].trim(), status: m[4].trim() });
  }
  return entries.reverse();
}

function chatLogFile(ctx, ticker, date, agent) { return path.join(ctx.chatlogDir, `${ticker}_${date}`, `${agent}.json`); }
function appendChatLog(ctx, ticker, date, agent, userMsg, reply, model) {
  try {
    fs.mkdirSync(path.join(ctx.chatlogDir, `${ticker}_${date}`), { recursive: true });
    const f = chatLogFile(ctx, ticker, date, agent);
    let arr = [];
    try { arr = JSON.parse(fs.readFileSync(f, "utf8")); } catch {}
    arr.push({ role: "user", content: String(userMsg || "").slice(0, 2000), ts: Date.now() });
    arr.push({ role: "assistant", content: reply, ts: Date.now(), model });
    fs.writeFileSync(f, JSON.stringify(arr.slice(-200)));
  } catch {}
}
function toolUseRecord(ctx, tool, ticker) {
  try {
    let m = {};
    try { m = JSON.parse(fs.readFileSync(ctx.tooluseFile, "utf8")); } catch {}
    const k = `${tool}:${ticker}`;
    const e = m[k] || { count: 0 };
    m[k] = { at: Date.now(), count: e.count + 1 };
    fs.writeFileSync(ctx.tooluseFile, JSON.stringify(m));
  } catch {}
}
function toolUseFor(ctx, ticker) {
  try {
    const m = JSON.parse(fs.readFileSync(ctx.tooluseFile, "utf8")) || {};
    const fresh = {};
    for (const [k, v] of Object.entries(m)) {
      const i = k.lastIndexOf(":");
      if (i > 0 && k.slice(i + 1) === ticker) fresh[k.slice(0, i)] = v;
    }
    return fresh;
  } catch { return {}; }
}
/** Трудовой след аналитика из events.jsonl (per-user run dir). */
const NOTES_NODE_PREFIX = { market: "Market Analyst", news: "News Analyst", fundamentals: "Fundamentals Analyst", social: "Sentiment Analyst" };
function agentNotes(ctx, ticker, date, agent) {
  const prefix = NOTES_NODE_PREFIX[agent];
  if (!prefix) return { notes: null, reason: "Пошаговый след сохраняется только у аналитиков (events.jsonl). Остальные агенты оставляют итоговые документы — они подгружены выше." };
  const ef = path.join(ctx.resultsDir, ticker, date, "events.jsonl");
  if (!fs.existsSync(ef)) return { notes: null, reason: "events.jsonl прогона не найден" };
  const lines = [];
  for (const line of fs.readFileSync(ef, "utf8").split("\n").filter(Boolean)) {
    let e; try { e = JSON.parse(line); } catch { continue; }
    const node = e.node || "";
    if (!node.startsWith(prefix)) continue;
    const ts = e.ts || "";
    if (e.kind === "tool_call") {
      for (const t of (e.tools || []).slice(0, 3)) lines.push(`${ts} → ${t.name}(${String(t.args || "").slice(0, 90)})`);
    } else if (e.kind === "tool_result") {
      lines.push(`${ts} ← ${String(e.text || "").replace(/\s+/g, " ").slice(0, 140)}`);
    }
    if (lines.length >= 40) break;
  }
  if (!lines.length) return { notes: null, reason: `В events.jsonl нет событий узла «${prefix}» (прогон восстановлен из чекпоинта — след частично потерян)` };
  return { notes: lines.join("\n") };
}

const TA_PYTHON = path.join(TA_DIR, ".venv", "bin", "python3.12");
const capturesInFlight = new Set(); // ключи "<uid>|<ticker>|<date>"

/** Кэш аутентичных промптов агентов прогона (interview.py фреймворка).
 *  При первом запросе запускает захват фоном; повторные чаты — мгновенно. */
function ensureInterviewPrompts(ctx, ticker, date) {
  const rd = path.join(ctx.resultsDir, ticker, date);
  const out = path.join(rd, "interview_prompts.json");
  if (fs.existsSync(out)) return out;
  const key = ctx.uid + "|" + ticker + "|" + date;
  if (!capturesInFlight.has(key) && fs.existsSync(path.join(rd, "reports", "final_trade_decision.md"))) {
    capturesInFlight.add(key);
    const proc = spawn(TA_PYTHON, ["-m", "tradingagents.agents.interview", ticker, date, path.join(rd, "reports"), out], { cwd: TA_DIR, detached: true });
    proc.on("exit", () => capturesInFlight.delete(key));
    proc.stdout.on("data", () => {});
    proc.stderr.on("data", () => {});
    proc.unref();
  }
  return out;
}

const CHAT_PREAMBLE = "РЕЖИМ ИНТЕРВЬЮ. Ты — агент из завершённого прогона анализа. Ниже — твои оригинальные инструкции и материалы прогона, ровно так, как ты их видел. Отвечай на вопросы пользователя, оставаясь в роли: в твоём стиле, в рамках твоего кругозора. Если чего-то нет в материалах — так и скажи. Отвечай по-русски, ёмко (до ~200 слов). Не выдумывай цифры. Если для ответа нужны данные после даты анализа (текущая цена, свежие новости), вызови инструмент — сведения после даты анализа бери только из инструментов.";

/** Инструменты чата-допроса: свежие данные для агента, «замороженного» на дате анализа. */
const CHAT_TOOLS = [
  { type: "function", function: { name: "get_quote", description: "Текущая цена тикера и динамика (быстрый, Yahoo)", parameters: { type: "object", properties: { ticker: { type: "string" } }, required: ["ticker"] } } },
  { type: "function", function: { name: "get_news", description: "Свежие заголовки по тикеру (быстрый, Yahoo)", parameters: { type: "object", properties: { ticker: { type: "string" } }, required: ["ticker"] } } },
  { type: "function", function: { name: "get_stock_data", description: "Свечи OHLCV за период (фреймворк)", parameters: { type: "object", properties: { symbol: { type: "string" }, start_date: { type: "string" }, end_date: { type: "string" } } } } },
  { type: "function", function: { name: "get_verified_market_snapshot", description: "Проверенный снимок рынка: последний OHLCV, индикаторы, закрытия — источник истины для точных утверждений о ценах", parameters: { type: "object", properties: { symbol: { type: "string" }, look_back_days: { type: "integer" } } } } },
  { type: "function", function: { name: "get_indicators", description: "Технический индикатор (rsi, macd, bbands, sma и др.) — по одному за вызов", parameters: { type: "object", properties: { symbol: { type: "string" }, indicator: { type: "string" }, look_back_days: { type: "integer" } }, required: ["indicator"] } } },
  { type: "function", function: { name: "get_fundamentals", description: "Комплексные фундаментальные данные по компании", parameters: { type: "object", properties: { ticker: { type: "string" } } } } },
  { type: "function", function: { name: "get_income_statement", description: "Отчёт о прибылях и убытках", parameters: { type: "object", properties: { ticker: { type: "string" }, freq: { type: "string", enum: ["annual", "quarterly"] } } } } },
  { type: "function", function: { name: "get_balance_sheet", description: "Баланс", parameters: { type: "object", properties: { ticker: { type: "string" }, freq: { type: "string", enum: ["annual", "quarterly"] } } } } },
  { type: "function", function: { name: "get_cashflow", description: "Отчёт о движении денежных средств", parameters: { type: "object", properties: { ticker: { type: "string" }, freq: { type: "string", enum: ["annual", "quarterly"] } } } } },
  { type: "function", function: { name: "get_insider_transactions", description: "Сделки инсайдеров", parameters: { type: "object", properties: { ticker: { type: "string" } } } } },
  { type: "function", function: { name: "get_macro_indicators", description: "Макроиндикатор FRED: cpi, core_pce, unemployment, fed_funds_rate, 10y_treasury, yield_curve, real_gdp, vix и др.", parameters: { type: "object", properties: { indicator: { type: "string" }, curr_date: { type: "string" }, look_back_days: { type: "integer" } }, required: ["indicator"] } } },
  { type: "function", function: { name: "get_global_news", description: "Глобальные новости за последние дни", parameters: { type: "object", properties: { curr_date: { type: "string" }, look_back_days: { type: "integer" }, limit: { type: "integer" } } } } },
  { type: "function", function: { name: "get_prediction_markets", description: "Рыночно-подразумеваемые вероятности событий (Polymarket): ФРС, рецессия, выборы, крипто", parameters: { type: "object", properties: { topic: { type: "string" }, limit: { type: "integer" } }, required: ["topic"] } } },
];
async function toolGetQuote(ticker) {
  const t = String(ticker || "").toUpperCase().trim();
  if (!/^[A-Z0-9.\-^_]+$/.test(t)) return "некорректный тикер";
  const data = await fetchYahooCandles(t);
  if (!data || !data.candles.length) return `нет данных по ${t}`;
  const c = data.candles;
  const last = c[c.length - 1], prev = c[c.length - 2] || last;
  const chg = ((last.close / prev.close - 1) * 100).toFixed(2);
  const recent = c.slice(-5).map((x) => `${new Date(x.time * 1000).toISOString().slice(0, 10)}: ${x.close}`).join("; ");
  return `Цена ${t}: $${last.close} (${chg}% к прошлому закрытию). Последние закрытия: ${recent}`;
}
function toolGetNews(ticker) {
  const t = String(ticker || "").toUpperCase().trim();
  if (!/^[A-Z0-9.\-^_]+$/.test(t)) return Promise.resolve("некорректный тикер");
  return new Promise((resolve) => {
    const rq = https.get({ hostname: "query1.finance.yahoo.com", path: "/v1/finance/search?q=" + encodeURIComponent(t) + "&quotesCount=0&newsCount=6", headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36" }, timeout: 8000 }, (rs) => {
      let b = "";
      rs.on("data", (x) => (b += x));
      rs.on("end", () => {
        try {
          const news = JSON.parse(b).news || [];
          if (!news.length) return resolve(`свежих новостей по ${t} не нашлось`);
          resolve(news.slice(0, 6).map((n) => `- ${n.title} (${n.publisher || "?"})`).join("\n"));
        } catch { resolve("не удалось разобрать ответ новостей"); }
      });
    });
    rq.on("timeout", () => { rq.destroy(); resolve("таймаут запроса новостей"); });
    rq.on("error", () => resolve("ошибка запроса новостей"));
  });
}

/** Демон-мост к Python-инструментам фреймворка (tools_bridge.py): spawn лениво, JSON-строки через stdin/stdout.
 *  Глобальный — состояния между вызовами не хранит (ctx передаётся с каждым вызовом). */
let bridgeProc = null, bridgeSeq = 0;
const bridgePending = new Map();
function bridgeEnsure() {
  if (bridgeProc && !bridgeProc.killed) return;
  bridgeProc = spawn(TA_PYTHON, [path.join(TA_DIR, "tools_bridge.py")], { cwd: TA_DIR });
  let buf = "";
  bridgeProc.stdout.on("data", (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      try {
        const j = JSON.parse(line);
        const p = bridgePending.get(j.id);
        if (p) { bridgePending.delete(j.id); p(j); }
      } catch {}
    }
  });
  bridgeProc.stderr.on("data", () => {});
  bridgeProc.on("exit", () => {
    bridgeProc = null;
    for (const p of bridgePending.values()) p({ ok: false, error: "мост к инструментам упал" });
    bridgePending.clear();
  });
}
function bridgeCall(tool, args, ctx, timeoutMs = 90000) {
  return new Promise((resolve) => {
    try { bridgeEnsure(); } catch { resolve({ ok: false, error: "не удалось запустить мост" }); return; }
    const id = ++bridgeSeq;
    bridgePending.set(id, resolve);
    setTimeout(() => { if (bridgePending.delete(id)) resolve({ ok: false, error: "таймаут инструмента" }); }, timeoutMs);
    try {
      bridgeProc.stdin.write(JSON.stringify({ id, tool, args, ctx }) + "\n");
    } catch {
      bridgePending.delete(id);
      resolve({ ok: false, error: "мост недоступен" });
    }
  });
}

/** Модели, реально загруженные в LM Studio (кэш 30 с): id первой — рабочая. */
let lmsModelsCache = { at: 0, models: [] };
function lmsModels() {
  if (Date.now() - lmsModelsCache.at < 30000) return Promise.resolve(lmsModelsCache.models);
  return new Promise((resolve) => {
    const rq = http.get("http://localhost:1234/v1/models", { timeout: 4000 }, (rs) => {
      let b = "";
      rs.on("data", (c) => (b += c));
      rs.on("end", () => {
        try {
          const models = JSON.parse(b).data.map((m) => m.id);
          lmsModelsCache = { at: Date.now(), models };
          resolve(models);
        } catch { resolve(lmsModelsCache.models); }
      });
    });
    rq.on("timeout", () => { rq.destroy(); resolve(lmsModelsCache.models); });
    rq.on("error", () => resolve(lmsModelsCache.models));
  });
}

/** Стриминговый вызов chat completions (OpenAI-совместимо: LM Studio и Moonshot).
 *  Возвращает {text, usage} — usage приходит в финальном чанке (stream_options). */
function chatCompletion({ endpoint, apiKey, model, messages, tools, timeoutMs = 150000 }) {
  return new Promise((resolve, reject) => {
    const isHttps = endpoint.startsWith("https");
    const lib = isHttps ? https : http;
    const url = new URL(endpoint + "/chat/completions");
    const body = JSON.stringify({ model, messages, stream: true, stream_options: { include_usage: true }, ...(tools ? { tools } : {}) }); // без temperature: у Kimi она фиксирована
    const rq = lib.request(
      { hostname: url.hostname, port: url.port || (isHttps ? 443 : 80), path: url.pathname, method: "POST", headers: { "Content-Type": "application/json", "Authorization": "Bearer " + apiKey, "User-Agent": "tradingagents-panel" }, timeout: timeoutMs },
      (rs) => {
        let acc = "";
        let usage = null;
        const tcs = {}; // tool_calls приходят фрагментами: склейка по index
        let carry = ""; // SSE-строки режутся границами TCP-чанков — склеиваем
        rs.on("data", (chunk) => {
          carry += chunk.toString();
          const lines = carry.split("\n");
          carry = lines.pop();
          for (const line of lines) {
            const t = line.trim();
            if (!t.startsWith("data:")) continue;
            const payload = t.slice(5).trim();
            if (payload === "[DONE]") continue;
            try {
              const j = JSON.parse(payload);
              const delta = j.choices && j.choices[0] && j.choices[0].delta && j.choices[0].delta.content;
              if (delta) acc += delta;
              const dtc = j.choices && j.choices[0] && j.choices[0].delta && j.choices[0].delta.tool_calls;
              if (dtc) for (const t of dtc) {
                const idx = t.index || 0;
                if (!tcs[idx]) tcs[idx] = { id: "", name: "", args: "" };
                if (t.id) tcs[idx].id += t.id;
                if (t.function && t.function.name) tcs[idx].name += t.function.name;
                if (t.function && t.function.arguments) tcs[idx].args += t.function.arguments;
              }
              if (j.usage) usage = j.usage;
            } catch {}
          }
        });
        rs.on("end", () => resolve({
          text: acc, usage,
          toolCalls: Object.keys(tcs).length
            ? Object.values(tcs).map((x) => ({ id: x.id, type: "function", function: { name: x.name, arguments: x.args } }))
            : null,
        }));
      }
    );
    rq.on("timeout", () => { rq.destroy(); reject(new Error("timeout")); });
    rq.on("error", reject);
    rq.end(body);
  });
}

/**
 * Чтение тела POST с лимитом 1 МБ (ревизия архитектора ТЗ-293): раньше
 * хендлеры копили body безгранично — OOM-риск в контейнере (mem_limit 1.2G).
 * Превышение → 413, сокет закрываем.
 */
function readBodyLimited(req, res, cb) {
  const MAX_BODY = 1024 * 1024; // 1 МБ
  let size = 0;
  let body = "";
  let aborted = false;
  req.on("data", (c) => {
    if (aborted) return;
    size += c.length;
    if (size > MAX_BODY) {
      aborted = true;
      json(res, 413, { error: "payload_too_large", message: "Тело запроса больше 1 МБ." });
      req.resume(); // вычитываем и выбрасываем остаток — корректное закрытие
      return;
    }
    body += c;
  });
  req.on("end", () => { if (!aborted) cb(body); });
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://${HOST}:${PORT}`);
  const route = u.pathname;
  // React-фронты (pulse-frontend и др.) читают статус напрямую
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-TA-User");
  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }

  // Неаутентифицированный эндпоинт для docker-healthcheck
  if (route === "/api/healthz" && req.method === "GET") {
    return json(res, 200, { ok: true, activeRuns, queued: runQueue.length, maxConcurrent: MAX_CONCURRENT_RUNS });
  }

  // ─── Идентификация (ТЗ-293 Задача 1б, п.1 + ИБ-фикс shared-secret) ───
  // Порядок: сначала общий секрет (без него даже валидный uid не проходит),
  // затем мультитенантный uid. Оба отказа — 403 без деталей (не палить,
  // какой именно слой не прошёл).
  if (!TA_SHARED_SECRET || req.headers["x-ta-shared"] !== TA_SHARED_SECRET) {
    return json(res, 403, { error: "forbidden" });
  }
  const uid = sanitizeUid(req.headers["x-ta-user"]);
  if (!uid) return json(res, 403, { error: "forbidden" });
  const ctx = getUser(uid);

  if (route.startsWith("/lib/") && req.method === "GET") {
    const libFile = path.basename(route);
    const libPath = path.join(PUBLIC_DIR, "lib", libFile);
    try {
      const content = fs.readFileSync(libPath, "utf8");
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" });
      res.end(content);
    } catch { json(res, 404, { error: "not found" }); }
    return;
  }

  if (route === "/" || route === "/index.html") {
    try {
      const html = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(html);
    } catch (e) {
      res.writeHead(500);
      res.end("index.html not found: " + e);
    }
    return;
  }

  if (route === "/api/status" && req.method === "GET") {
    const r = ctx.run;
    if (r.finishedAt && !r.error && r.ticker && r.date && /^\d{4}-\d{2}-\d{2}$/.test(r.date)) {
      ensureInterviewPrompts(ctx, r.ticker, r.date);
    }
    return json(res, 200, collectStatus(ctx));
  }

  // ТЗ-293 (ревизия архитектора): /api/settings закрыт целиком. Ключ LLM —
  // серверный (panel_config в volume, права 600, M2): GET светил хвосты
  // ключей, POST позволял любому юзеру перезаписать/удалить глобальный
  // deepseekApiKey владельца. Пользователь ключ НЕ вводит.
  if (route === "/api/settings" && (req.method === "GET" || req.method === "POST")) {
    return json(res, 403, { error: "settings_forbidden", message: "Ключ API управляется сервером PULSE." });
  }

  if (route === "/api/runs" && req.method === "GET") return json(res, 200, { runs: listRuns(ctx) });

  if (route === "/api/backtest" && req.method === "POST") {
    readBodyLimited(req, res, (body) => {
      try {
        const result = startBacktest(ctx, JSON.parse(body || "{}"));
        if (result.error) return json(res, 409, result);
        json(res, 200, result);
      } catch (e) { json(res, 400, { error: String(e) }); }
    });
    return;
  }

  if (route === "/api/run" && req.method === "POST") {
    readBodyLimited(req, res, (body) => {
      try {
        const params = JSON.parse(body || "{}");
        const result = startRun(ctx, params);
        if (result.error) return json(res, 409, result);
        json(res, 200, result);
      } catch (e) {
        json(res, 400, { error: String(e) });
      }
    });
    return;
  }

  if (route === "/api/indicators" && req.method === "GET") {
    const qTicker = (u.searchParams.get("ticker") || "").toUpperCase();
    const qDate = u.searchParams.get("date") || "";
    if (rejectBadTickerDate(res, qTicker, qDate)) return;
    let rd;
    if (qTicker && RUN_DATE_RE.test(qDate)) rd = path.join(ctx.resultsDir, qTicker, qDate);
    else rd = runDir(ctx);
    const ef = rd ? path.join(rd, "events.jsonl") : null;
    const indicators = {};
    try {
      if (ef && fs.existsSync(ef)) {
        const lines = fs.readFileSync(ef, "utf8").split("\n").filter(Boolean);
        for (const line of lines) {
          let e;
          try { e = JSON.parse(line); } catch { continue; }
          if (e.kind !== "tool_result" || !e.tool || !/indicators/.test(e.tool) || !e.text) continue;
          const blocks = e.text.match(/## ([a-z0-9_]+) values from [0-9-]+ to [0-9-]+:[\s\S]*?(?=\n## |\n\n## |$)/g) || [];
          for (const block of blocks) {
            const nameMatch = block.match(/## ([a-z0-9_]+) values/);
            if (!nameMatch) continue;
            const name = nameMatch[1];
            const series = [];
            const pairs = block.matchAll(/(\d{4}-\d{2}-\d{2}):\s*(-?[\d.]+)/g);
            for (const m of pairs) series.push({ d: m[1], v: +m[2] });
            if (series.length) indicators[name] = series.slice(-150);
          }
        }
      }
    } catch {}
    return json(res, 200, { indicators });
  }

  if (route === "/api/chart" && req.method === "GET") {
    const ticker = (u.searchParams.get("ticker") || "").toUpperCase();
    const dept = u.searchParams.get("dept") || "world";
    if (dept === "ru" || /\.(ME|MCX|MOEX)$/.test(ticker)) {
      const payload = await fetchFinamCandles(ticker);
      if (payload.error) return json(res, 502, { error: String(payload.error), source: "finam" });
      return json(res, 200, payload);
    }
    if (!/^[A-Z0-9.\-^_]+$/.test(ticker)) return json(res, 400, { error: "bad ticker" });
    const payload = await fetchYahooCandles(ticker);
    if (!payload) {
      // ТЗ-299: честная причина вместо агрегата «не ответил»
      const yf = yahooErrors[ticker];
      return json(res, 502, {
        error: "yahoo_unavailable",
        detail: yf ? yf.detail : "unknown",
        at: yf ? yf.at : null,
        source: "yahoo",
      });
    }
    return json(res, 200, { ...payload, freshAt: yahooFetchedAt[ticker] || null });
  }

  /** Карточка решения для прогона: рейтинг, уровни, выдержка, сделанный выбор (per-user verdicts). */
  async function buildVerdictPayload(ticker, date) {
    const rd = path.join(ctx.resultsDir, ticker, date);
    const ftd = readIfExists(path.join(rd, "reports", "final_trade_decision.md"));
    if (!ftd) return null;
    const ratingM = ftd.match(/\*\*Rating\*\*:\s*([A-Za-zА-Яа-я]+)/);
    const proposal = extractProposal(ftd).trim().slice(0, 600);
    // уровни: приоритет числам с $ или десятичной частью (цены), а не процентам/объёмам
    const dataNow = await fetchYahooCandles(ticker);
    const lastPrice = dataNow && dataNow.candles.length ? dataNow.candles[dataNow.candles.length - 1].close : null;
    const all = [...proposal.matchAll(/\$?(\d{1,5}(?:[.,]\d+)?)/g)]
      .map((m) => ({ v: +m[1].replace(",", "."), pri: m[0].startsWith("$") ? 0 : /[.,]/.test(m[0]) ? 1 : 2 }))
      .filter((x) => x.v > 1);
    let levels = all.sort((a, b) => a.pri - b.pri).map((x) => x.v);
    if (lastPrice) levels = levels.filter((v) => v > lastPrice * 0.3 && v < lastPrice * 3);
    levels = [...new Set(levels)].slice(0, 8);
    const bearish = /sell|underweight|reduce|short/i.test(ratingM ? ratingM[1] : "");
    let existing = null;
    try {
      for (const line of fs.readFileSync(ctx.verdictsFile, "utf8").split("\n").filter(Boolean)) {
        const v = JSON.parse(line);
        if (v.ticker === ticker && v.date === date) existing = v;
      }
    } catch {}
    return { ticker, date, rating: ratingM ? ratingM[1] : "?", proposal, levels, bearish, existing };
  }


  if (route === "/api/chat" && req.method === "POST") {
    readBodyLimited(req, res, async (body) => {
      try {
        const params = JSON.parse(body || "{}");
        const ticker = (params.ticker || "").toUpperCase();
        const date = params.date || "";
        const agent = params.agent;
        if (!/^[A-Z0-9.\-^_]+$/.test(ticker) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return json(res, 400, { error: "bad run" });
        const promptsFile = ensureInterviewPrompts(ctx, ticker, date);
        if (!fs.existsSync(promptsFile)) {
          const hasDecision = fs.existsSync(path.join(ctx.resultsDir, ticker, date, "reports", "final_trade_decision.md"));
          if (!hasDecision) return json(res, 404, { error: "у прогона нет итогового решения — допрос агентов недоступен" });
          return json(res, 202, { preparing: true, message: "Персона агента готовится (первый запуск, ~1–3 мин)…" });
        }
        const prompts = JSON.parse(fs.readFileSync(promptsFile, "utf8"));
        const agentPrompts = prompts[agent];
        if (!agentPrompts || !agentPrompts.length) return json(res, 404, { error: "персона не найдена" });
        const personaText = agentPrompts.map((m) => m.content).join("\n\n---\n\n");
        let endpoint, apiKey, model, personaCap;
        if (params.provider === "kimi") {
          const cfg = loadPanelConfig();
          apiKey = (cfg.kimiApiKey || "").trim(); // только глобальный ключ владельца
          if (!apiKey) return json(res, 400, { error: "нет ключа Kimi" });
          const preset = KIMI_PRESETS[params.kimiPreset] || KIMI_PRESETS.k3_k26;
          endpoint = "https://api.moonshot.ai/v1";
          model = preset.quick;
          personaCap = 80000; // контекст 128K+ — персона целиком
        } else if (params.provider === "deepseek") {
          const cfg2 = loadPanelConfig();
          apiKey = (cfg2.deepseekApiKey || "").trim(); // только глобальный ключ владельца
          if (!apiKey) return json(res, 400, { error: "нет ключа DeepSeek" });
          endpoint = "https://api.deepseek.com";
          model = "deepseek-flash";
          personaCap = 80000; // контекст 1M — персона целиком
        } else {
          // ТЗ-298: дефолт/чужой provider → DeepSeek (LM Studio на проде нет;
          // ветка local остаётся в PROVIDERS для отладки, но из ручек недостижима).
          const cfgD = loadPanelConfig();
          apiKey = (cfgD.deepseekApiKey || "").trim();
          if (!apiKey) return json(res, 400, { error: "нет ключа DeepSeek" });
          endpoint = "https://api.deepseek.com";
          model = "deepseek-flash";
          personaCap = 64000; // контекст 128K — с запасом под персону
        }
        const messages = [{ role: "system", content: CHAT_PREAMBLE + "\n\n=== ОРИГИНАЛЬНЫЕ ИНСТРУКЦИИ И МАТЕРИАЛЫ ===\n\n" + personaText.slice(0, personaCap) }];
        for (const m of (params.messages || []).slice(-12)) {
          if (m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim()) {
            messages.push({ role: m.role, content: m.content.slice(0, 2000) });
          }
        }
        let reply = "";
        let lastUsage = null;
        const usedTools = [];
        for (let round = 0; round < 3; round++) {
          const r = await chatCompletion({ endpoint, apiKey, model, messages, tools: CHAT_TOOLS });
          if (r.usage) lastUsage = r.usage;
          if (r.toolCalls && r.toolCalls.length) {
            messages.push({ role: "assistant", content: r.text || "", tool_calls: r.toolCalls });
            for (const tc of r.toolCalls) {
              const args = (() => { try { return JSON.parse(tc.function.arguments || "{}"); } catch { return {}; } })();
              let result;
              if (tc.function.name === "get_quote") result = await toolGetQuote(args.ticker);
              else if (tc.function.name === "get_news") result = await toolGetNews(args.ticker);
              else {
                // фреймворковые инструменты — через Python-мост (свежие данные, trade_date пуст)
                const r = await bridgeCall(tc.function.name, args, { company: ticker, today: new Date().toLocaleDateString("sv-SE") });
                result = r.ok ? r.result : "инструмент вернул ошибку: " + r.error;
              }
              usedTools.push(tc.function.name + "(" + (args.ticker || "") + ")");
              toolUseRecord(ctx, tc.function.name, String(args.ticker || args.symbol || ticker).toUpperCase());
              messages.push({ role: "tool", tool_call_id: tc.id, content: String(result).slice(0, 3000) });
            }
            continue;
          }
          reply = r.text;
          break;
        }
        if (!reply.trim()) return json(res, 502, { error: "модель вернула пустой ответ" });
        const lastUser = (params.messages || []).slice(-1)[0];
        if (lastUser && lastUser.role === "user") appendChatLog(ctx, ticker, date, agent, lastUser.content, reply, model);
        json(res, 200, {
          reply, model, usedTools,
          usage: lastUsage ? {
            prompt: lastUsage.prompt_tokens || 0,
            completion: lastUsage.completion_tokens || 0,
            total: lastUsage.total_tokens || ((lastUsage.prompt_tokens || 0) + (lastUsage.completion_tokens || 0)),
          } : null,
        });
      } catch (e) {
        json(res, 500, { error: String(e.message || e) });
      }
    });
    return;
  }

  if (route === "/api/chat-history" && req.method === "GET") {
    const ticker = (u.searchParams.get("ticker") || "").toUpperCase();
    const date = u.searchParams.get("date") || "";
    const agent = u.searchParams.get("agent") || "";
    if (!/^[A-Z0-9.\-^_]+$/.test(ticker) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return json(res, 400, { error: "bad run" });
    let messages = [];
    try { messages = JSON.parse(fs.readFileSync(chatLogFile(ctx, ticker, date, agent), "utf8")); } catch {}
    return json(res, 200, { messages: (messages || []).slice(-100), toolUse: toolUseFor(ctx, ticker) });
  }

  if (route === "/api/agent-notes" && req.method === "GET") {
    const ticker = (u.searchParams.get("ticker") || "").toUpperCase();
    const date = u.searchParams.get("date") || "";
    const agent = u.searchParams.get("agent") || "";
    if (!/^[A-Z0-9.\-^_]+$/.test(ticker) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return json(res, 400, { error: "bad run" });
    return json(res, 200, agentNotes(ctx, ticker, date, agent));
  }

  if (route === "/api/tape" && req.method === "GET") {
    // индексы + тикеры из недавних прогонов пользователя и раундов дуэли
    const tickers = ["^GSPC", "^IXIC", "^DJI"];
    try {
      for (const t of fs.readdirSync(ctx.resultsDir)) {
        if (t === "reports" || !/^[A-Z0-9.\-^_]+$/i.test(t)) continue;
        const td = path.join(ctx.resultsDir, t);
        if (!fs.statSync(td).isDirectory()) continue;
        tickers.push(t.toUpperCase());
      }
    } catch {}
    const uniq = [...new Set(tickers)].slice(0, 12);
    const items = [];
    await Promise.all(uniq.map(async (t) => {
      const data = await fetchYahooCandles(t);
      if (!data || data.candles.length < 2) return;
      const c = data.candles;
      const price = c[c.length - 1].close;
      const prev = c[c.length - 2].close;
      items.push({ symbol: t, price: +price.toFixed(2), changePct: +(((price / prev) - 1) * 100).toFixed(2) });
    }));
    const order = { "^GSPC": 0, "^IXIC": 1, "^DJI": 2 };
    items.sort((a, b) => (order[a.symbol] ?? 10) - (order[b.symbol] ?? 10));
    const stamps = uniq.map((t) => yahooFetchedAt[t]).filter(Boolean);
    const freshAt = stamps.length ? Math.min(...stamps) : null;
    return json(res, 200, { items, freshAt });
  }

  if (route === "/api/suggest" && req.method === "GET") {
    if (u.searchParams.get("dept") === "ru") {
      // ТЗ-298 доп.: живой справочник Finam /v1/assets (кэш 24 ч, как в бэкенде),
      // а не только статичные FINAM_ALIASES.
      const qRaw = (u.searchParams.get("q") || "").trim();
      if (qRaw.length < 1 || qRaw.length > 20) return json(res, 200, { quotes: [] }); // как в US-ветке
      const q = qRaw.toUpperCase();
      const qRu = qRaw.toLowerCase();
      const assets = await finamAssetsCached();
      if (!assets.error) {
        const starts = [], contains = [], named = [];
        for (const a of assets.assets) {
          if (a.is_archived) continue;
          const t = String(a.ticker || a.code || "").toUpperCase();
          const nm = String(a.name || "").toLowerCase();
          if (!t) continue;
          if (t.startsWith(q)) starts.push(a);
          else if (t.includes(q)) contains.push(a);
          else if (qRu.length >= 3 && nm.includes(qRu)) named.push(a);
          if (starts.length >= 8) break;
        }
        const quotes = [...starts, ...contains, ...named].slice(0, 8)
          .map((a) => ({ symbol: String(a.ticker || a.code).toUpperCase() + ".ME", name: String(a.name || ""), exch: "MOEX" }));
        return json(res, 200, { quotes });
      }
      // фолбэк при недоступности справочника — статичные алиасы
      const out = [];
      for (const [alias, tic] of Object.entries(FINAM_ALIASES)) {
        if (q && alias.includes(q) && !out.some((x) => x.symbol === tic + ".ME")) out.push({ symbol: tic + ".ME", name: alias, exch: "MOEX" });
      }
      const direct = moexTicker(q);
      if (direct && !out.some((x) => x.symbol === direct + ".ME")) out.unshift({ symbol: direct + ".ME", name: "MOEX:" + direct, exch: "MOEX" });
      return json(res, 200, { quotes: out.slice(0, 8) });
    }
    const q = (u.searchParams.get("q") || "").trim();
    if (q.length < 1 || q.length > 20) return json(res, 200, { quotes: [] });
    const rq = https.request(
      { hostname: "query1.finance.yahoo.com", path: "/v1/finance/search?q=" + encodeURIComponent(q) + "&quotesCount=6&newsCount=0&listsCount=0", headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36" }, timeout: 8000 },
      (rs) => {
        let b = "";
        rs.on("data", (c) => (b += c));
        rs.on("end", () => {
          try {
            const data = JSON.parse(b);
            const quotes = (data.quotes || [])
              .filter((x) => x.symbol && x.quoteType && ["EQUITY", "ETF", "CRYPTOCURRENCY", "INDEX", "MUTUALFUND"].includes(x.quoteType))
              .slice(0, 6)
              .map((x) => ({ symbol: x.symbol, name: x.shortname || x.longname || "", exch: x.exchDisp || x.fullExchangeName || "" }));
            json(res, 200, { quotes });
          } catch { json(res, 200, { quotes: [] }); }
        });
      }
    );
    rq.on("timeout", () => { rq.destroy(); json(res, 200, { quotes: [] }); });
    rq.on("error", () => json(res, 200, { quotes: [] }));
    rq.end();
    return;
  }

  if (route === "/api/verdict/pending" && req.method === "GET") {
    const entries = parseMemoryLog(ctx);
    let chosen = new Set();
    try {
      for (const line of fs.readFileSync(ctx.verdictsFile, "utf8").split("\n").filter(Boolean)) {
        const v = JSON.parse(line);
        chosen.add(v.ticker + "|" + v.date);
      }
    } catch {}
    const pending = [];
    for (const e of entries.slice(0, 20)) {
      if (chosen.has(e.ticker + "|" + e.date)) continue;
      const payload = await buildVerdictPayload(e.ticker, e.date);
      if (payload && !payload.existing) pending.push(payload);
    }
    return json(res, 200, { pending });
  }

  if (route === "/api/verdict" && req.method === "GET") {
    const qTicker = (u.searchParams.get("ticker") || "").toUpperCase();
    const qDate = u.searchParams.get("date") || "";
    if (rejectBadTickerDate(res, qTicker, qDate)) return;
    const ticker = (qTicker || ctx.run.ticker || "").toUpperCase();
    const date = qDate || ctx.run.date || "";
    if (!ticker || !date) return json(res, 404, { error: "нет прогона" });
    const payload = await buildVerdictPayload(ticker, date);
    if (!payload) return json(res, 404, { error: "решения ещё нет" });
    return json(res, 200, payload);
  }

  if (route === "/api/verdict" && req.method === "POST") {
    readBodyLimited(req, res, async (body) => {
      try {
        const params = JSON.parse(body || "{}");
        const ticker = (params.ticker || "").toUpperCase();
        const date = params.date || "";
        const choice = params.choice;
        if (!/^[A-Z0-9.\-^_]+$/.test(ticker) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return json(res, 400, { error: "bad params" });
        if (!["agree", "against", "partial"].includes(choice)) return json(res, 400, { error: "bad choice" });
        // дедупликация: один выбор на прогон
        let lines = [];
        try { lines = fs.readFileSync(ctx.verdictsFile, "utf8").split("\n").filter(Boolean); } catch {}
        const out = lines.filter((l) => {
          try { const v = JSON.parse(l); return !(v.ticker === ticker && v.date === date); } catch { return true; }
        });
        const data = await fetchYahooCandles(ticker);
        const price = data && data.candles.length ? data.candles[data.candles.length - 1].close : null;
        out.push(JSON.stringify({ ts: new Date().toISOString(), ticker, date, choice, price, rating: params.rating || "" }));
        fs.mkdirSync(ctx.dir, { recursive: true });
        fs.writeFileSync(ctx.verdictsFile, out.join("\n") + "\n", { mode: 0o600 });
        json(res, 200, { ok: true, price });
      } catch (e) { json(res, 400, { error: String(e) }); }
    });
    return;
  }

  if (route === "/api/verdicts" && req.method === "GET") {
    let lines = [];
    try { lines = fs.readFileSync(ctx.verdictsFile, "utf8").split("\n").filter(Boolean); } catch {}
    const verdicts = [];
    for (const line of lines.slice(-50)) {
      let v;
      try { v = JSON.parse(line); } catch { continue; }
      const data = await fetchYahooCandles(v.ticker);
      const now = data && data.candles.length ? data.candles[data.candles.length - 1].close : null;
      if (v.price && now) {
        const bearish = /sell|underweight|reduce|short/i.test(v.rating || "");
        // симуляция от цены выбора с уровнями стопа/целей из решения этого прогона
        let systemPct, trade = null;
        const ftd = readIfExists(path.join(ctx.resultsDir, v.ticker, v.date, "reports", "final_trade_decision.md"));
        let fromIndex = 0;
        if (data) {
          const t0 = Math.floor(new Date(v.ts).getTime() / 1000);
          fromIndex = data.candles.length - 1; // по умолчанию — только последний бар
          for (let i = 0; i < data.candles.length; i++) {
            if (data.candles[i].time >= t0) { fromIndex = i; break; }
          }
        }
        if (ftd && data) {
          const { stops, targets } = parseLevelsFromDecision(ftd);
          trade = simulateSignal({ bearish, entry: v.price, candles: data.candles, fromIndex, stops, targets });
          systemPct = trade.effectPct;
        } else {
          const movePct = (now / v.price - 1) * 100;
          systemPct = +(bearish ? -movePct : movePct).toFixed(2);
        }
        const userPct = v.choice === "agree" ? systemPct : v.choice === "against" ? -systemPct : v.choice === "partial" ? +(systemPct * 0.5).toFixed(2) : 0;
        verdicts.push({ ...v, now: +now.toFixed(2), systemPct, userPct: +userPct.toFixed(2), trade });
      } else {
        verdicts.push(v);
      }
    }
    // счёт дуэли: каждой стороне — очко за свой положительный итог (при согласии итоги совпадают)
    let sysWins = 0, userWins = 0;
    for (const v of verdicts) {
      if (v.systemPct === undefined) continue;
      if (v.systemPct > 0) sysWins++;
      if (v.userPct !== undefined && v.choice !== "partial" && v.userPct > 0) userWins++;
    }
    return json(res, 200, { verdicts: verdicts.reverse(), score: { system: sysWins, user: userWins } });
  }

  if (route === "/api/performance" && req.method === "GET") {
    const entries = parseMemoryLog(ctx);
    const signals = await Promise.all(entries.slice(0, 30).map(async (e) => {
      const data = await fetchYahooCandles(e.ticker);
      if (!data || !data.candles.length) return { ...e, error: "нет данных" };
      const target = Math.floor(Date.parse(e.date + "T00:00:00Z") / 1000);
      let priceThen = null, entryIdx = -1;
      for (let i = 0; i < data.candles.length; i++) {
        if (data.candles[i].time >= target) { priceThen = data.candles[i].close; entryIdx = i; break; }
      }
      const priceNow = data.candles[data.candles.length - 1].close;
      if (priceThen === null) { priceThen = priceNow; entryIdx = data.candles.length - 1; }
      const movePct = (priceNow / priceThen - 1) * 100;
      const bearish = /sell|underweight|reduce|short/i.test(e.rating);
      const days = Math.max(0, Math.round((Date.now() / 1000 - target) / 86400));
      // симуляция сделки по стопу/целям из решения
      const ftd = readIfExists(path.join(ctx.resultsDir, e.ticker, e.date, "reports", "final_trade_decision.md"));
      let trade = null;
      if (ftd) {
        const { stops, targets } = parseLevelsFromDecision(ftd);
        trade = simulateSignal({ bearish, entry: priceThen, candles: data.candles, fromIndex: entryIdx, stops, targets });
      }
      const signalPct = trade ? trade.effectPct : (bearish ? -movePct : movePct);
      return { ...e, priceThen: +priceThen.toFixed(2), priceNow: +priceNow.toFixed(2), movePct: +movePct.toFixed(2), signalPct: +signalPct.toFixed(2), days, trade };
    }));
    return json(res, 200, { signals });
  }

  if (route === "/api/events" && req.method === "GET") {
    const qTicker = (u.searchParams.get("ticker") || "").toUpperCase();
    const qDate = u.searchParams.get("date") || "";
    if (rejectBadTickerDate(res, qTicker, qDate)) return;
    let rd;
    if (qTicker && RUN_DATE_RE.test(qDate)) rd = path.join(ctx.resultsDir, qTicker, qDate);
    else rd = runDir(ctx);
    const ef = rd ? path.join(rd, "events.jsonl") : null;
    let events = [];
    try {
      if (ef && fs.existsSync(ef)) {
        const lines = fs.readFileSync(ef, "utf8").split("\n").filter(Boolean);
        for (const line of lines.slice(-300)) {
          try { events.push(JSON.parse(line)); } catch {}
        }
      }
    } catch {}
    return json(res, 200, { events });
  }

  if (route === "/api/run-report" && req.method === "GET") {
    const ticker = (u.searchParams.get("ticker") || "").toUpperCase();
    const date = u.searchParams.get("date") || "";
    if (!/^[A-Z0-9.\-^_]+$/.test(ticker)) return json(res, 400, { error: "bad ticker" });
    const reportPath = findReportDir(ctx, ticker, date);
    if (!reportPath) return json(res, 404, { error: "HTML-отчёт для этого прогона не найден" });
    try {
      const content = fs.readFileSync(reportPath, "utf8");
      const download = u.searchParams.get("download") === "1";
      const headers = { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" };
      if (download) headers["Content-Disposition"] = `attachment; filename="TradingAgents_${ticker}_${date || "report"}.html"`;
      res.writeHead(200, headers);
      res.end(content);
    } catch (e) {
      json(res, 500, { error: String(e) });
    }
    return;
  }

  if (route === "/api/full-report" && req.method === "GET") {
    const reportPath = findFullReport(ctx);
    if (!reportPath) return json(res, 404, { error: "HTML-отчёт не найден — прогон ещё не завершён" });
    try {
      const content = fs.readFileSync(reportPath, "utf8");
      const download = u.searchParams.get("download") === "1";
      const headers = {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      };
      if (download) {
        const fname = `TradingAgents_${ctx.run.ticker}_${ctx.run.date || "report"}.html`;
        headers["Content-Disposition"] = `attachment; filename="${fname}"`;
      }
      res.writeHead(200, headers);
      res.end(content);
    } catch (e) {
      json(res, 500, { error: String(e) });
    }
    return;
  }

  if (route === "/api/stop" && req.method === "POST") {
    if (ctx.run.queued) {
      // снять из очереди семафора
      const i = runQueue.findIndex((q) => q.ctx === ctx);
      if (i >= 0) runQueue.splice(i, 1);
      ctx.run = emptyRun();
      saveState(ctx);
      return json(res, 200, { ok: true, cancelled: "queued" });
    }
    syncRunState(ctx);
    if (ctx.run.pid && pidAlive(ctx.run.pid)) {
      try { process.kill(ctx.run.pid, "SIGTERM"); } catch {}
      ctx.run.error = "Остановлено пользователем";
      ctx.run.pid = null;
      ctx.run.finishedAt = Date.now();
      saveState(ctx);
    }
    return json(res, 200, { ok: true });
  }

  if (route === "/api/report" && req.method === "GET") {
    const file = path.basename(u.searchParams.get("file") || "");
    const qTicker = (u.searchParams.get("ticker") || "").toUpperCase();
    const qDate = u.searchParams.get("date") || "";
    if (rejectBadTickerDate(res, qTicker, qDate)) return;
    let rd;
    if (qTicker && RUN_DATE_RE.test(qDate)) {
      rd = path.join(ctx.resultsDir, qTicker, qDate, "reports"); // архивный прогон
    } else {
      rd = reportsDir(ctx); // текущий прогон
    }
    if (!rd || !file) return json(res, 404, { error: "not found" });
    const content = readIfExists(path.join(rd, file));
    if (content === null) return json(res, 404, { error: "not found" });
    if (file.endsWith(".html")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(content);
      return;
    }
    return json(res, 200, { file, content });
  }

  if (route === "/api/run-files" && req.method === "GET") {
    const qTicker = (u.searchParams.get("ticker") || "").toUpperCase();
    const qDate = u.searchParams.get("date") || "";
    if (!/^[A-Z0-9.\-^_]+$/.test(qTicker) || !/^\d{4}-\d{2}-\d{2}$/.test(qDate)) {
      return json(res, 400, { error: "bad params" });
    }
    const rd = path.join(ctx.resultsDir, qTicker, qDate, "reports");
    const files = {};
    try {
      if (fs.existsSync(rd)) {
        for (const f of fs.readdirSync(rd)) {
          if (f.endsWith(".md") || f.endsWith(".html")) {
            const st = fs.statSync(path.join(rd, f));
            files[f] = { size: st.size, mtime: st.mtimeMs };
          }
        }
      }
    } catch {}
    return json(res, 200, { files });
  }

  if (route === "/api/history" && req.method === "GET") {
    const mem = readIfExists(path.join(ctx.dir, "memory", "trading_memory.md")) || "";
    return json(res, 200, { content: mem.slice(-40000) });
  }

  if (route === "/api/llm" && req.method === "GET") {
    const rq = http.get("http://localhost:1234/v1/models", { timeout: 3000 }, (rs) => {
      let b = "";
      rs.on("data", (c) => (b += c));
      rs.on("end", () => {
        try {
          const models = JSON.parse(b).data.map((m) => m.id);
          json(res, 200, { online: true, models });
        } catch {
          json(res, 200, { online: false, models: [] });
        }
      });
    });
    rq.on("timeout", () => { rq.destroy(); json(res, 200, { online: false, models: [] }); });
    rq.on("error", () => json(res, 200, { online: false, models: [] }));
    return;
  }

  json(res, 404, { error: "not found" });
});

process.on("unhandledRejection", (err) => { try { console.error("unhandled:", err); } catch {} });
server.listen(PORT, HOST, () => {
  fs.mkdirSync(USERS_DIR, { recursive: true });
  console.log(`TradingAgents Panel (multitenant patch TZ-293): http://${HOST}:${PORT}`);
  console.log(`DATA_ROOT=${DATA_ROOT}, users=${USERS_DIR}, maxConcurrent=${MAX_CONCURRENT_RUNS}`);
});
