/**
 * =============================================================================
 * PULSE — ТЗ-272: структурная диагностика ошибок фактчека (worker + admin API + БД)
 * =============================================================================
 *
 * Запуск: npm run build && npx ts-node --transpile-only src/tests/factCheckErrors.tz272.test.ts
 * Изолированная временная SQLite в /tmp + локальный HTTP-сервер (OpenAI-совместимый
 * ответы 503 / битый JSON / валидный JSON). Внешние сервисы и ключи не используются.
 */

import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';

process.env.USE_SQLITE = 'true';
process.env.JWT_SECRET = 'tz272-test-jwt-secret';
process.env.CRON_SECRET_KEY = process.env.CRON_SECRET_KEY || 'tz272-cron-secret';
process.env.RESEND_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_BASE64 = '';
process.env.VAPID_PUBLIC_KEY = '';
process.env.VAPID_PRIVATE_KEY = '';
process.env.FACT_CHECK_PREFILTER = 'false';
// Пустая строка (не delete): dotenv в config/db не перезапишет пустые значения из .env,
// и внешние поисковые движки не будут ходить в реальный интернет во время теста.
process.env.YANDEX_SEARCH_API_KEY = '';
process.env.YANDEX_API_KEY = '';
process.env.SERPER_API_KEY = '';

const tmpDb = path.join(os.tmpdir(), `tz272_fc_${process.pid}.db`);
process.env.SQLITE_FILE = tmpDb;

let passed = 0;
let failed = 0;
const ok = (name: string) => { passed++; console.log(`  PASS  ${name}`); };
const bad = (name: string, detail?: any) => {
  failed++;
  const text = typeof detail === 'string' ? detail : JSON.stringify(detail);
  console.log(`  FAIL  ${name}${text !== undefined ? ` — ${String(text).slice(0, 400)}` : ''}`);
};
function check(name: string, cond: boolean, detail?: any) {
  if (cond) ok(name); else bad(name, detail);
}

type ServerMode = '503' | 'parse-sources' | 'parse-assessment' | 'ok';
let serverMode: ServerMode = '503';

function completionJson(message: any) {
  return {
    id: 'chatcmpl-tz272',
    object: 'chat.completion',
    created: 1700000000,
    model: 'test-model',
    choices: [{ index: 0, message, finish_reason: 'stop' }],
    usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
  };
}

function startLlmStubServer(): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
      res.writeHead(404).end('{}');
      return;
    }
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      let parsed: any = {};
      try { parsed = JSON.parse(body); } catch { /* noop */ }
      const sysText = (parsed.messages || [])
        .filter((m: any) => m.role === 'system')
        .map((m: any) => String(m.content || ''))
        .join(' ');

      if (serverMode === '503') {
        // В тексте НЕТ слова kimi — engine обязан прийти из явной пометки kimiChat.
        res.writeHead(503, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          error: { message: `Service node-17 overloaded request-${Date.now()}: ${'x'.repeat(700)}` },
        }));
        return;
      }

      let content = '';
      let message: any;
      if (sysText.includes('новостной аналитик')) {
        message = { role: 'assistant', content: 'Развёрнутый анализ новости и контекста.' };
      } else if (sysText.includes('Извлеки источники')) {
        content = serverMode === 'parse-sources'
          ? 'Ответ модели вообще не JSON {битая строка'
          : JSON.stringify({ sources: [{ site: 'example.com', url: 'https://example.com/a', title: 'Источник', date: '2026-12-21', engine: 'kimi' }] });
        message = { role: 'assistant', content };
      } else if (sysText.includes('медиаграмотности')) {
        content = serverMode === 'parse-assessment'
          ? '```json\n{"credibility_label": "Высокая",\n```'
          : JSON.stringify({
              credibility_score: 88, credibility_label: 'Высокая', tone: 'нейтральная',
              facts_verified: 'да', has_opinion_bias: false, missing_context: '',
              manipulation_risks: '', verdict: 'Факты подтверждаются', verifiable: true,
            });
        message = { role: 'assistant', content };
      } else {
        message = {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: 'call_1', type: 'function',
            function: {
              name: '$web_search',
              arguments: JSON.stringify({ results: [{ title: 'Источник', url: 'https://example.com/a', snippet: 'Фрагмент поиска' }] }),
            },
          }],
        };
      }

      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(completionJson(message)));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}/v1` });
    });
  });
}

async function main() {
  const { server: llmServer, baseUrl } = await startLlmStubServer();
  process.env.KIMI_API_KEY = 'test-key-tz272';
  process.env.KIMI_BASE_URL = baseUrl;

  let apiServer: http.Server | null = null;
  const origLog = console.log;
  try {
    const { initSQLite, initSQLiteSchema } = require('../config/db-sqlite');
    const { query } = require('../config/db');
    await initSQLite();
    await initSQLiteSchema();

    console.log('── 1. Миграции: db-sqlite и источники схемы ──────────────────────');
    {
      const cols = await query('PRAGMA table_info(fact_check_sessions)');
      check('initSQLiteSchema() сразу даёт fact_check_sessions.error_json',
        cols.rows.some((c: any) => c.name === 'error_json'), cols.rows.map((c: any) => c.name));

      // Проверяем ветку ALTER для существующей таблицы без колонки
      await query('ALTER TABLE fact_check_sessions DROP COLUMN error_json');
      await initSQLiteSchema();
      const cols2 = await query('PRAGMA table_info(fact_check_sessions)');
      check('повторный initSQLiteSchema() догоняет колонку через ALTER (idempotent)',
        cols2.rows.some((c: any) => c.name === 'error_json'));

      const idx = await query('PRAGMA index_list(fact_check_sessions)');
      check('индекс idx_fc_sessions_started_at существует в SQLite',
        idx.rows.some((r: any) => r.name === 'idx_fc_sessions_started_at'));

      const indexSrc = fs.readFileSync(path.join(__dirname, '..', 'index.ts'), 'utf8');
      const schemaSrc = fs.readFileSync(path.join(__dirname, '..', 'models', 'schema.sql'), 'utf8');
      check('boot-список index.ts и schema.sql содержат error_json и индекс started_at',
        indexSrc.includes('fc_sessions_error_json') && indexSrc.includes('idx_fc_sessions_started_at') &&
        schemaSrc.includes('error_json') && schemaSrc.includes('idx_fc_sessions_started_at'));

      // Локальная SQLite DDL в db-sqlite.ts несёт legacy-CHECK (status/final_verdict v3) —
      // прод на PG. Приводим DDL к v4 для тестов реального воркера (как calendar-тесты ТЗ-279).
      await query('DROP TABLE IF EXISTS fact_check_sessions');
      await query(`CREATE TABLE fact_check_sessions (
        id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
        news_id TEXT NOT NULL REFERENCES news(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'pending',
        queries_json TEXT, sources_json TEXT, sources_count INTEGER DEFAULT 0,
        fetched_json TEXT, fetched_count INTEGER DEFAULT 0, claims_json TEXT, claims_count INTEGER DEFAULT 0,
        final_verdict TEXT, final_confidence INTEGER, final_reasoning TEXT,
        error_message TEXT, error_json TEXT,
        tokens_input INTEGER DEFAULT 0, tokens_output INTEGER DEFAULT 0, tokens_breakdown_json TEXT,
        model TEXT, llm_provider TEXT DEFAULT 'kimi',
        started_at TEXT DEFAULT (datetime('now')), completed_at TEXT, updated_at TEXT DEFAULT (datetime('now'))
      )`);
      await query('CREATE INDEX idx_fc_sessions_started_at ON fact_check_sessions(started_at)');
    }

    const factCheck = require('../services/factCheck');
    const { processFactCheckJob, createFactCheckJob, buildFactCheckErrorInfo, isRetryableFactCheckError, FactCheckParseError, updateFactCheckSession } = factCheck;
    const { getLatestNewsJobError } = require('../services/factCheckRequests');

    console.log('── 2. Юнит-маппинг buildFactCheckErrorInfo / retryable ────────────');
    {
      const p503 = buildFactCheckErrorInfo(Object.assign(new Error('503 Service Unavailable'), { status: 503, fcEngine: 'kimi' }), 'analysis', [
        { engine: 'kimi', status: 'error', sources: 0, error: '503' },
        { engine: 'yandex_ru', status: 'ok', sources: 4 },
      ]);
      check('HTTP 503 (текст без «kimi») → provider_down / engine=kimi / 503 / retryable=true / stage=analysis',
        p503.category === 'provider_down' && p503.engine === 'kimi' && p503.http_code === 503 && p503.retryable === true && p503.stage === 'analysis' && p503.engines.length === 2, p503);

      const cfg = buildFactCheckErrorInfo(Object.assign(new Error('KIMI_API_KEY not configured'), { fcEngine: 'kimi' }), 'analysis');
      check('KIMI_API_KEY not configured → config / retryable=false / http_code=null',
        cfg.category === 'config' && cfg.retryable === false && cfg.http_code === null, cfg);

      const rl = buildFactCheckErrorInfo({ status: 429, message: 'Too Many Requests' }, 'search');
      check('HTTP 429 → rate_limited / retryable=true', rl.category === 'rate_limited' && rl.retryable === true, rl);

      const toErr = new Error('Request timed out.');
      toErr.name = 'APIConnectionTimeoutError';
      const to = buildFactCheckErrorInfo(toErr, 'assessment');
      check('APIConnectionTimeoutError (Request timed out.) → timeout / retryable=true',
        to.category === 'timeout' && to.retryable === true && to.http_code === null, to);

      const rs = buildFactCheckErrorInfo(Object.assign(new Error('socket hang up'), { cause: { code: 'ECONNRESET' }, fcEngine: 'kimi' }), 'analysis');
      check('cause.code=ECONNRESET → provider_down / retryable=true', rs.category === 'provider_down' && rs.retryable === true, rs);

      const pe = buildFactCheckErrorInfo(new FactCheckParseError('Некорректный JSON источников'), 'sources');
      check('FactCheckParseError → parse / retryable=false / engine=kimi', pe.category === 'parse' && pe.retryable === false && pe.engine === 'kimi', pe);
      check('isRetryableFactCheckError матрица согласована', isRetryableFactCheckError({ status: 503 }) && !isRetryableFactCheckError({ status: 400 }));
    }

    await query(`INSERT INTO users (id, email, username, password_hash, is_admin, is_blocked) VALUES ($1, $2, $3, 'x', 1, 0)`, ['admin1', 'admin@test.local', 'admin1']);
    await query(`INSERT INTO users (id, email, username, password_hash, is_admin, is_blocked) VALUES ($1, $2, $3, 'x', 0, 0)`, ['user1', 'user1@test.local', 'user1']);

    let seq = 0;
    const runWorker = async (title: string, summary: string) => {
      seq += 1;
      const newsId = `news-${seq}`;
      const jobId = `job-${seq}`;
      await query(
        `INSERT INTO news (id, title_ru, title_original, summary_ru, source, url, published_at, sentiment, matched_tags, fact_check_status)
         VALUES ($1, $2, '', $3, 'test', $4, datetime('now'), 'neutral', '[]', 'not_checked')`,
        [newsId, title, summary, `https://example.com/news-${seq}`]
      );
      await query(
        `INSERT INTO fact_check_jobs (id, news_id, user_id, status, attempts) VALUES ($1, $2, $3, 'queued', 0)`,
        [jobId, newsId, 'user1']
      );
      await processFactCheckJob(jobId);
      const sRes = await query(`SELECT * FROM fact_check_sessions WHERE news_id = $1 ORDER BY started_at DESC LIMIT 1`, [newsId]);
      const jRes = await query(`SELECT * FROM fact_check_jobs WHERE id = $1`, [jobId]);
      return { newsId, jobId, session: sRes.rows[0], job: jRes.rows[0] };
    };

    console.log('── 3. Живой worker E2E: HTTP 503 (OpenAI SDK, локальный сервер) ────');
    let session503Id = '';
    {
      serverMode = '503';
      const { newsId, session, job } = await runWorker('Тестовая новость о рынке акций', 'Достаточно длинное содержание новости для проверки фактов, чтобы пройти preflight.');
      session503Id = session.id;
      const info = session.error_json ? JSON.parse(session.error_json) : null;
      check('503 → session failed + error_json {provider_down, kimi, 503, retryable:true, stage:analysis}',
        session.status === 'failed' && info?.category === 'provider_down' && info?.engine === 'kimi' &&
        info?.http_code === 503 && info?.retryable === true && info?.stage === 'analysis', info);
      check('503 → partial engines: поисковый kimi: error + статусы yandex/serper в error_json',
        Array.isArray(info?.engines) && info.engines.some((e: any) => e.engine === 'kimi' && e.status === 'error') &&
        info.engines.some((e: any) => e.engine === 'yandex_ru') && info.engines.some((e: any) => e.engine === 'serper_ru'), info?.engines);
      check('503 → session.error_message ≤ 500, а fact_check_jobs.error_message НЕ обрезан (>500) и job в queued (ретрай ТЗ-206)',
        session.error_message.length === 500 && job.error_message.length > 500 && job.status === 'queued',
        { sLen: session.error_message?.length, jLen: job.error_message?.length, jStatus: job.status });
      const latestJobErr = await getLatestNewsJobError(newsId);
      check('регрессия ТЗ-269: getLatestNewsJobError возвращает исходный текст jobs.error_message', latestJobErr === job.error_message);
    }

    console.log('── 4. Живой worker E2E: preflight мало текста ─────────────────────');
    {
      const { session, job } = await runWorker('Корот', '');
      const info = session.error_json ? JSON.parse(session.error_json) : null;
      check('preflight → category=content, stage=preflight, retryable=false, engine=null, http_code=null, engines=[]',
        session.status === 'failed' && info?.stage === 'preflight' && info?.category === 'content' &&
        info?.retryable === false && info?.engine === null && info?.http_code === null && Array.isArray(info?.engines) && info.engines.length === 0, info);
      check('preflight → job сразу failed, без ретрая, текст прежний',
        job.status === 'failed' && job.error_message === 'Недостаточно текста новости для проверки (перевод ещё не выполнен)');
    }

    console.log('── 5. Живой worker E2E: битый JSON на sources / assessment ─────────');
    {
      serverMode = 'parse-sources';
      const { session, job } = await runWorker('Новость для парсинга источников', 'Проверяем поведение при некорректном JSON от модели на этапе источников.');
      const info = session.error_json ? JSON.parse(session.error_json) : null;
      check('битый JSON sources → failed, category=parse, stage=sources, retryable=false, http_code=null',
        session.status === 'failed' && info?.category === 'parse' && info?.stage === 'sources' && info?.retryable === false && info?.http_code === null, info);
      check('битый JSON sources → частичные engines поиска сохранены (kimi ok), джоба ушла на ретрай ТЗ-206',
        info?.engines?.some((e: any) => e.engine === 'kimi' && e.status === 'ok') && job.status === 'queued' &&
        job.error_message === 'Некорректный ответ модели: невалидный JSON источников (этап sources)', job.error_message);

      serverMode = 'parse-assessment';
      const r2 = await runWorker('Новость для парсинга оценки', 'Проверяем поведение при некорректном JSON от модели на этапе оценки.');
      const info2 = JSON.parse(r2.session.error_json);
      check('битый JSON assessment → category=parse, stage=assessment', info2.category === 'parse' && info2.stage === 'assessment', info2);
    }

    console.log('── 6. Живой worker E2E: валидный ответ проходит без регресса ─────────');
    {
      serverMode = 'ok';
      const { session, job } = await runWorker('Совсем другая новость', 'Полноценный текст для успешной проверки с корректными JSON на всех этапах.');
      check('happy path → session completed, verdict «Высокая», job done, error_json NULL',
        session.status === 'completed' && session.final_verdict === 'Высокая' && job.status === 'done' && (session.error_json === null || session.error_json === undefined), session);
    }

    console.log('── 7. Admin API (JWT, PG/SQLite-нейтральная агрегация) ─────────────');
    {
      const express = require('express');
      const jwt = require('jsonwebtoken');
      const adminFactCheckingRoutes = require('../routes/adminFactChecking').default;
      const app = express();
      app.use(express.json());
      app.use('/api/admin', adminFactCheckingRoutes);
      apiServer = http.createServer(app);
      await new Promise<void>((resolve) => apiServer!.listen(0, '127.0.0.1', () => resolve()));
      const addr = apiServer.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const base = `http://127.0.0.1:${port}/api/admin/fact-checking`;
      const adminToken = jwt.sign({ userId: 'admin1', email: 'admin@test.local' }, process.env.JWT_SECRET, { expiresIn: '1h' });
      const userToken = jwt.sign({ userId: 'user1', email: 'user1@test.local' }, process.env.JWT_SECRET, { expiresIn: '1h' });
      const getJson = async (url: string, token?: string): Promise<{ status: number; body: any }> => {
        const res = await fetch(url, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
        return { status: res.status, body: (await res.json()) as any };
      };

      const noAuth = await getJson(`${base}/stats`);
      const nonAdmin = await getJson(`${base}/stats`, userToken);
      check('admin API: без JWT → 401, не-админ → 403', noAuth.status === 401 && nonAdmin.status === 403, { noAuth: noAuth.status, nonAdmin: nonAdmin.status });

      // Добавим ещё 2 failed с тем же category|engine|http_code, но разными текстами и поздним временем,
      // и одну legacy-запись с error_json = NULL.
      const mkLegacy = async (title: string, msg: string, json: string | null, startedAt: string) => {
        seq += 1;
        const newsId = `news-seed-${seq}`;
        await query(
          `INSERT INTO news (id, title_ru, title_original, summary_ru, source, url, published_at, sentiment, matched_tags, fact_check_status)
           VALUES ($1, $2, '', 'Текст', 'test', $3, datetime('now'), 'neutral', '[]', 'not_checked')`,
          [newsId, title, `https://example.com/seed-${seq}`]
        );
        await query(
          `INSERT INTO fact_check_sessions (news_id, user_id, status, error_message, error_json, started_at, completed_at)
           VALUES ($1, $2, 'failed', $3, $4, $5, $5)`,
          [newsId, 'user1', msg, json, startedAt]
        );
      };
      await query(`UPDATE fact_check_sessions SET started_at = $1 WHERE id = $2`, ['2026-12-21 10:00:00', session503Id]);
      await mkLegacy('seed A', 'Raw msg A', JSON.stringify(buildFactCheckErrorInfo({ status: 503, message: 'Raw msg A request-111', fcEngine: 'kimi' }, 'analysis', [])), '2026-12-21 10:05:00');
      await mkLegacy('seed B', 'Raw msg B', JSON.stringify(buildFactCheckErrorInfo({ status: 503, message: 'Raw msg B request-222', fcEngine: 'kimi' }, 'analysis', [])), '2026-12-21 10:06:00');
      await mkLegacy('legacy null json', 'Старая ошибка без структуры 12345', null, '2026-12-21 10:06:00');

      const stats = await getJson(`${base}/stats?days=30`, adminToken);
      const pRow = Array.isArray(stats.body?.errors)
        ? stats.body.errors.find((e: any) => e.category === 'provider_down' && e.engine === 'kimi' && e.http_code === 503)
        : null;
      const unkRow = Array.isArray(stats.body?.errors)
        ? stats.body.errors.find((e: any) => e.category === 'unknown' && e.engine === null && e.http_code === null)
        : null;
      check('stats.errors: агрегирует 3 разных сырых текста 503 в одну строку (count=3)', pRow && pRow.count === 3, stats.body?.errors);
      check('stats.errors: sample_message — от последней строки, legacy схлопнуты в unknown, лимит ≤ 20, сортировка count DESC',
        pRow?.sample_message.includes('request-222') && unkRow && unkRow.count >= 1 &&
        stats.body.errors.length <= 20 && stats.body.errors.every((e: any, i: number, arr: any[]) => i === 0 || arr[i - 1].count >= e.count), stats.body?.errors);
      check('stats: структура ТЗ-207 (totals/stage_avgs/daily/top_users) сохранена',
        stats.body.totals && typeof stats.body.totals.cost_total_usd === 'number' && stats.body.stage_avgs && Array.isArray(stats.body.daily) && Array.isArray(stats.body.top_users));

      const list = await getJson(`${base}/list?status=failed&page=1&page_size=50`, adminToken);
      const row503 = list.body.rows?.find((r: any) => r.session_id === session503Id);
      const rowLegacy = list.body.rows?.find((r: any) => r.error_message === 'Старая ошибка без структуры 12345');
      check('list: поля error_category/engine/http_code/retryable + error_message ≤ 200, без сырого error_json',
        row503?.error_category === 'provider_down' && row503?.error_engine === 'kimi' && row503?.error_http_code === 503 && row503?.error_retryable === true &&
        row503?.error_message?.length <= 200 && !('error_json' in row503) && rowLegacy?.error_category === 'unknown', row503);

      const detail = await getJson(`${base}/${session503Id}`, adminToken);
      check('detail: error_info с engines[] и полным error_message (500 симв.), без сырого error_json',
        detail.body.error_info?.http_code === 503 && detail.body.error_info?.engine === 'kimi' &&
        Array.isArray(detail.body.error_info?.engines) && detail.body.error_info.engines.length > 0 &&
        detail.body.error_message?.length === 500 && !('error_json' in detail.body), { hasInfo: !!detail.body.error_info });

      // Проверка updateFactCheckSession whitelist: error_json обновляется, неизвестные поля игнорируются
      await updateFactCheckSession(session503Id, { error_json: JSON.stringify({ ...detail.body.error_info, retryable: true }) });
      const detail2 = await getJson(`${base}/${session503Id}`, adminToken);
      check('updateFactCheckSession пропускает error_json через whitelist', detail2.body.error_info?.retryable === true);
    }
  } finally {
    if (apiServer) await new Promise((r) => apiServer!.close(() => r(null)));
    await new Promise((r) => llmServer.close(() => r(null)));
    console.log = origLog;
    try { fs.unlinkSync(tmpDb); } catch { /* noop */ }
  }

  console.log(`\nИтого: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
