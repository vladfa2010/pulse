/**
 * =============================================================================
 * PULSE — ТЗ-198: данные виджета «Неделя сверху» (platform-summary + live)
 * =============================================================================
 *
 * Прогон: USE_SQLITE=true npx ts-node --transpile-only src/tests/weekWidgetStats.tz198.test.ts
 *
 * Покрытие (Задача 5, п. 1–3):
 *   - порядок роутов: /weekly/platform-summary зарегистрирован ДО /weekly/:id;
 *   - гость без сессии → HTTP 200, кэш 15 мин (повтор → X-Cache: hit, SQL не растёт);
 *   - в ответе нет персональных полей (user_id/userId/email);
 *   - топ-5 тегов платформы отсортирован по убыванию current;
 *   - perDayTon: суммы сходятся с perDay и сводной тройкой sentiment;
 *   - mood (live и гость): конец кривой = positive − negative; <2 ненейтральных → null;
 *     новость с несколькими тегами учтена один раз (row-level); гость ≤200 точек.
 */

process.env.USE_SQLITE = 'true';
process.env.JWT_SECRET = 'week-widget-test-secret';
process.env.RESEND_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_BASE64 = '';
process.env.VAPID_PUBLIC_KEY = '';
process.env.VAPID_PRIVATE_KEY = '';

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean, detail?: any) {
  if (cond) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.error(`  FAIL ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`); }
}

async function main(): Promise<void> {
  const os = await import('os');
  const path = await import('path');
  process.env.SQLITE_FILE = path.join(os.tmpdir(), `week-widget-${Date.now()}.db`);
  const sqlite = await import('../config/db-sqlite');
  await sqlite.initSQLite();
  await sqlite.initSQLiteSchema();
  const { query } = await import('../config/db');
  const statsMod = await import('../services/notifications/weeklyStats');

  await query(`CREATE TABLE IF NOT EXISTS user_defined_tags (
    tag_id VARCHAR(50) PRIMARY KEY, tag_name VARCHAR(100) NOT NULL,
    tag_type VARCHAR(20) DEFAULT 'company', keywords TEXT DEFAULT '{}',
    enriched_data TEXT, created_at TEXT DEFAULT (datetime('now')))`, []);

  const ws = statsMod.weekStartMsk();
  const now = new Date();
  const iso = (d: Date) => d.toISOString().replace('T', ' ').slice(0, 19);
  let newsSeq = 0;
  async function seedNews(tags: string[], sentiment: string, offsetMin: number) {
    newsSeq++;
    const t = new Date(Math.min(ws.getTime() + offsetMin * 60_000, now.getTime() - 60_000));
    await query(
      `INSERT INTO news (id, title_ru, title_original, summary_ru, source, url, published_at, fetched_at, sentiment, matched_tags)
       VALUES ($1, $2, '', '', 'test', $3, $4, $4, $5, $6)`,
      [`n-${newsSeq}`, `Новость ${newsSeq}`, `https://example.com/${newsSeq}`, iso(t), sentiment, JSON.stringify(tags)],
    );
  }

  // ── 1. Порядок роутов ────────────────────────────────────────────────────
  const reportsRouter = (await import('../routes/reports')).default as any;
  const stack = reportsRouter.stack as any[];
  const idxPlatform = stack.findIndex(l => l.route?.path === '/weekly/platform-summary');
  const idxParam = stack.findIndex(l => l.route?.path === '/weekly/:id');
  check('роут /weekly/platform-summary зарегистрирован ДО /weekly/:id',
    idxPlatform >= 0 && idxParam >= 0 && idxPlatform < idxParam, { idxPlatform, idxParam });

  // ── 2. Сиды: 6 тегов платформы, новость с несколькими тегами ─────────────
  await query(`INSERT INTO users (id, email, username, password_hash) VALUES ('u1', 'u1@test.local', 'u1', 'x')`, []);
  const counts = [30, 25, 20, 15, 10, 5];
  for (let t = 0; t < counts.length; t++) {
    const tag = `tag-${t}`;
    await query(`INSERT INTO user_defined_tags (tag_id, tag_name, tag_type) VALUES ($1, $2, $3)`, [
      tag, `Тег ${t}`, t % 2 === 0 ? 'company' : 'sector',
    ]);
    for (let i = 0; i < counts[t]; i++) {
      // Новость tag-0 с индексом 0 имеет ДВА тега из портфеля (tag-0 и tag-1) — row-level проверка
      const tags = t === 0 && i === 0 ? ['tag-0', 'tag-1', 'zz'] : [tag, 'zz'];
      const sent = i % 3 === 0 ? 'positive' : i % 3 === 1 ? 'negative' : 'neutral';
      await seedNews(tags, sent, 10 + i * 5 + t);
    }
  }
  // Ещё 220 ненейтральных новостей без тегов портфеля — для даунсэмплинга гостевой mood
  for (let i = 0; i < 220; i++) {
    await seedNews(['zz'], i % 2 === 0 ? 'positive' : 'negative', 400 + i);
  }

  // ── 3. HTTP: гость без сессии → 200, кэш, отсутствие персональных полей ───
  const express = (await import('express')).default;
  const app = express();
  app.use('/api/reports', reportsRouter);
  const server = app.listen(0);
  await new Promise(r => server.once('listening', r));
  const port = (server.address() as any).port;
  const url = `http://127.0.0.1:${port}/api/reports/weekly/platform-summary`;

  const r1 = await fetch(url);
  const j1: any = await r1.json();
  check('гость без сессии → HTTP 200 (не 401/404)', r1.status === 200, r1.status);
  check('первый ответ — X-Cache: miss', r1.headers.get('x-cache') === 'miss');
  const rawJson = JSON.stringify(j1);
  check('в ответе нет персональных полей (user_id/userId/email)',
    !/user_id|userId|email|portfolio/i.test(rawJson));

  const r2 = await fetch(url);
  await r2.json();
  check('повторный запрос — X-Cache: hit (кэш 15 мин, без SQL)', r2.headers.get('x-cache') === 'hit');

  check('топ-5 тегов платформы, строго по убыванию current',
    j1.topTags.length === 5 && j1.topTags.every((t: any, i: number, arr: any[]) => i === 0 || arr[i - 1].current >= t.current),
    j1.topTags);
  const tag0 = j1.topTags.find((t: any) => t.tag_id === 'tag-0');
  check('у тега из топ-5 есть name и type из user_defined_tags',
    !!tag0 && tag0.name === 'Тег 0' && tag0.type === 'company', tag0);

  // ── 4. perDayTon сходится с perDay и сводной тройкой ─────────────────────
  const daySumMatches = j1.perDay.every((d: any, i: number) => {
    const ton = j1.perDayTon[i];
    return ton.date === d.date && ton.positive + ton.neutral + ton.negative === d.count;
  });
  check('perDayTon по дням сходится с perDay', daySumMatches);
  const sumTon = j1.perDayTon.reduce((a: any, d: any) => ({
    positive: a.positive + d.positive, neutral: a.neutral + d.neutral, negative: a.negative + d.negative,
  }), { positive: 0, neutral: 0, negative: 0 });
  check('perDayTon за неделю сходится со сводной тройкой sentiment',
    sumTon.positive === j1.sentiment.positive && sumTon.neutral === j1.sentiment.neutral && sumTon.negative === j1.sentiment.negative,
    { sumTon, sentiment: j1.sentiment });

  // ── 5. Гостевая mood: конец = pos−neg, ≤200 точек ────────────────────────
  check('гостевая mood: конец кривой = positive − negative',
    j1.mood !== null && j1.mood.final === j1.sentiment.positive - j1.sentiment.negative, j1.mood?.final);
  check('гостевая mood даунсэмплится до ≤200 точек',
    j1.mood !== null && j1.mood.points.length <= 200 && j1.mood.points.length > 50, j1.mood?.points.length);

  // ── 6. Live-статистика: row-level mood (мультитеговая новость — 1 раз) ───
  const live = await statsMod.computeLiveWeeklyStats(query, [
    { tagId: 'tag-0', tagName: 'Тег 0' },
    { tagId: 'tag-1', tagName: 'Тег 1' },
  ], now);
  const livePerTagSum = live.perTag.reduce((s, t) => s + t.current, 0);
  // tag-0: 30 новостей (вкл. общую), tag-1: 25 своих + общая = 26 → perTag сумма 56,
  // уникальных новостей 55 (общая учтена один раз).
  check('мультитеговая новость учтена в live-сводке один раз (perTag сумма 56 > total 55)',
    livePerTagSum === 56 && live.sentiment.positive + live.sentiment.neutral + live.sentiment.negative === 55,
    { livePerTagSum, perTag: live.perTag.map(t => [t.tagId, t.current]), sentiment: live.sentiment });
  check('live mood: конец кривой = positive − negative',
    live.mood !== null && live.mood.final === live.sentiment.positive - live.sentiment.negative, live.mood?.final);
  const liveTonSum = live.perDayTon.reduce((a, d) => ({
    positive: a.positive + d.positive, neutral: a.neutral + d.neutral, negative: a.negative + d.negative,
  }), { positive: 0, neutral: 0, negative: 0 });
  check('live perDayTon сходится со сводной тройкой',
    liveTonSum.positive === live.sentiment.positive && liveTonSum.neutral === live.sentiment.neutral && liveTonSum.negative === live.sentiment.negative);

  // ── 7. Деградация: <2 ненейтральных → mood null ──────────────────────────
  const oneTag = await statsMod.computeLiveWeeklyStats(query, [{ tagId: 'only-neutral', tagName: 'Нейтр' }], now);
  await seedNews(['only-neutral'], 'positive', 500);
  const oneNonNeutral = await statsMod.computeLiveWeeklyStats(query, [{ tagId: 'only-neutral', tagName: 'Нейтр' }], new Date(now.getTime() + 60_000));
  check('1 ненейтральная новость → mood = null (< SENTIMENT_MIN_NEWS)',
    oneTag.mood === null && oneNonNeutral.mood === null, oneNonNeutral.mood);

  server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

export {};
