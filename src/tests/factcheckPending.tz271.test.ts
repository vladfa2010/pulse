/**
 * =============================================================================
 * PULSE — ТЗ-271: готовый фактчек заказавшего пользователя в «Непрочитанном»
 * =============================================================================
 *
 * Прогон: USE_SQLITE=true npx ts-node --transpile-only src/tests/factcheckPending.tz271.test.ts
 *
 * Покрытие:
 *   - миграции: колонка result_seen_at + partial index idx_fc_jobs_user_unseen;
 *   - auth: гость → 401 на ленту, seen и read-all;
 *   - юзер без тегов видит checked-плашку (лёгкий payload без fact_check_result);
 *   - failed первой проверки и failed перепроверки успешной новости → плашка failed,
 *     GET /api/fact-check/:id и GET /api/fact-check/my отдают диагноз без старого result;
 *   - «вечный failed»: успешная проверка другим юзером позже сбоя → свежий checked;
 *   - перезаказ: created_at обновляется, result_seen_at сбрасывается, плашка возвращается;
 *   - TTL 7 дней, queued-статус без плашки, старый V3-результат пропускается (LIMIT 10 → 3);
 *   - seen: 404 для чужого/несуществующего, already:true при повторе, сгорание плашки;
 *   - read-all сжигает и новости, и плашки; unread-count плашки не считает.
 */

process.env.USE_SQLITE = 'true';
process.env.JWT_SECRET = 'tz271-test-secret';
process.env.RESEND_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_BASE64 = '';
process.env.VAPID_PUBLIC_KEY = '';
process.env.VAPID_PRIVATE_KEY = '';
process.env.FACT_CHECK_PREFILTER = 'false';

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean, detail?: any) {
  if (cond) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.error(`  FAIL ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`); }
}

function v4Result(score: number, label: string, checkedAt: string) {
  return JSON.stringify({
    version: 4,
    analysis: 'Анализ',
    sources: [],
    assessment: {
      credibility_score: score,
      credibility_label: label,
      tone: 'нейтральная',
      facts_verified: 'да',
      has_opinion_bias: false,
      missing_context: '',
      manipulation_risks: '',
      verdict: 'Вердикт',
    },
    checked_at: checkedAt,
    model: 'test-model',
    error: null,
  });
}

async function main(): Promise<void> {
  const os = await import('os');
  const path = await import('path');
  process.env.SQLITE_FILE = path.join(os.tmpdir(), `tz271-${Date.now()}.db`);
  const sqlite = await import('../config/db-sqlite');
  await sqlite.initSQLite();
  await sqlite.initSQLiteSchema();
  const { query } = await import('../config/db');
  const jwt = (await import('jsonwebtoken')).default;
  const express = (await import('express')).default;
  const newsRouter = (await import('../routes/news')).default;
  const factCheckRouter = (await import('../routes/factCheck')).default;
  const factCheckRequestsRouter = (await import('../routes/factCheckRequests')).default;
  const { createFactCheckJob } = await import('../services/factCheck');

  try { await query(`ALTER TABLE portfolios ADD COLUMN is_frozen INTEGER DEFAULT 0`, []); } catch { /* уже есть */ }
  for (const ddl of [
    `ALTER TABLE news ADD COLUMN slug TEXT`,
    `ALTER TABLE news ADD COLUMN sentiment_reasoning TEXT`,
    `ALTER TABLE news ADD COLUMN sentiment_source TEXT`,
    `ALTER TABLE news ADD COLUMN is_political INTEGER DEFAULT 0`,
    `ALTER TABLE news ADD COLUMN article_type TEXT DEFAULT 'micro'`,
    `ALTER TABLE news ADD COLUMN tag_impact TEXT`,
    `ALTER TABLE news ADD COLUMN source_count INTEGER DEFAULT 1`,
    `ALTER TABLE news ADD COLUMN all_sources TEXT`,
    `ALTER TABLE news ADD COLUMN embedding BLOB`,
  ]) {
    try { await query(ddl, []); } catch { /* уже есть */ }
  }
  await query(`CREATE TABLE IF NOT EXISTS user_bucket_reads (
    user_id TEXT NOT NULL, bucket_start TEXT NOT NULL, bucket_end TEXT, viewed_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, bucket_start))`, []);

  const cols = await query(`PRAGMA table_info(fact_check_jobs)`, []);
  check('миграция: колонка fact_check_jobs.result_seen_at существует',
    cols.rows.some((c: any) => c.name === 'result_seen_at'), cols.rows.map((c: any) => c.name));
  const idx = await query(`PRAGMA index_list(fact_check_jobs)`, []);
  check('миграция: индекс idx_fc_jobs_user_unseen существует',
    idx.rows.some((r: any) => r.name === 'idx_fc_jobs_user_unseen'), idx.rows);

  for (const u of ['u1', 'u2', 'u-notags']) {
    await query(`INSERT INTO users (id, email, username, password_hash) VALUES ($1, $2, $3, 'x')`, [
      u, `${u}@test.local`, u,
    ]);
  }
  await query(`INSERT INTO portfolios (id, user_id, tag_id, tag_name, tag_type) VALUES ('p1', 'u1', 'tag1', 'Тег 1', 'company')`, []);

  let seq = 0;
  async function seedNews(opts: {
    tags?: string[]; status?: string; result?: string | null; slug?: string;
  }): Promise<string> {
    seq++;
    const id = `11111111-1111-4111-8111-${String(seq).padStart(12, '0')}`;
    await query(
      `INSERT INTO news (id, title_ru, title_original, summary_ru, source, url, published_at, sentiment, matched_tags, fact_check_status, fact_check_result, slug)
       VALUES ($1, $2, '', 'Краткое содержание новости для проверки', 'test', $3, datetime('now'), 'neutral', $4, $5, $6, $7)`,
      [
        id, `Новость ${seq}`, `https://example.com/${seq}`,
        JSON.stringify(opts.tags ?? ['tag1']), opts.status ?? 'not_checked', opts.result ?? null,
        opts.slug ?? `news-${seq}`,
      ]
    );
    return id;
  }

  async function seedJob(opts: {
    newsId: string; userId: string; status: 'queued' | 'done' | 'failed';
    error?: string | null; createdAt?: string; updatedAt?: string; seenAt?: string | null;
  }): Promise<void> {
    await query(
      `INSERT INTO fact_check_jobs (news_id, user_id, status, error_message, attempts, created_at, updated_at, result_seen_at)
       VALUES ($1, $2, $3, $4, 1, COALESCE($5, datetime('now')), COALESCE($6, datetime('now')), $7)
       ON CONFLICT (news_id, user_id) DO UPDATE SET
         status = excluded.status, error_message = excluded.error_message,
         created_at = excluded.created_at, updated_at = excluded.updated_at, result_seen_at = excluded.result_seen_at`,
      [
        opts.newsId, opts.userId, opts.status, opts.error ?? null,
        opts.createdAt ?? null, opts.updatedAt ?? null, opts.seenAt ?? null,
      ]
    );
  }

  const sign = (uid: string) => jwt.sign({ userId: uid, email: `${uid}@test.local` }, process.env.JWT_SECRET!, { expiresIn: '1h' });
  const T1 = sign('u1');
  const T2 = sign('u2');
  const T0 = sign('u-notags');

  const app = express();
  app.use(express.json());
  app.use('/api/news', newsRouter);
  app.use('/api/news', factCheckRouter);
  app.use('/api/fact-check', factCheckRequestsRouter);
  const server = app.listen(0);
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as any).port}/api`;

  async function req(method: string, path: string, token?: string) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(method !== 'GET' ? { 'Content-Type': 'application/json' } : {}),
      },
      body: method !== 'GET' ? '{}' : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => ({})) as any };
  }

  try {
    // ── 1. Auth ────────────────────────────────────────────────────────────
    const nGuest = '11111111-1111-4111-8111-000000000099';
    check('гость: GET /news → 401', (await req('GET', '/news')).status === 401);
    check('гость: POST /news/:id/fact-check/seen → 401', (await req('POST', `/news/${nGuest}/fact-check/seen`)).status === 401);
    check('гость: POST /news/read-all → 401', (await req('POST', '/news/read-all')).status === 401);

    // ── 2. Юзер без тегов ──────────────────────────────────────────────────
    const nNoTags = await seedNews({
      tags: [], status: 'checked', slug: 'no-tags-news',
      result: v4Result(85, 'Высокая', '2026-12-11T09:00:00.000Z'),
    });
    await seedJob({ newsId: nNoTags, userId: 'u-notags', status: 'done' });
    const feedNoTags = await req('GET', '/news', T0);
    check('юзер без тегов: 200, articles=[], есть checked-плашка',
      feedNoTags.status === 200 && feedNoTags.data.articles.length === 0 &&
      feedNoTags.data.factcheck_pending?.length === 1 &&
      feedNoTags.data.factcheck_pending[0].news_id === nNoTags &&
      feedNoTags.data.factcheck_pending[0].status === 'checked' &&
      feedNoTags.data.factcheck_pending[0].score === 85 &&
      feedNoTags.data.factcheck_pending[0].label === 'Высокая',
      feedNoTags.data);
    check('лёгкий payload: поля result/fact_check_result в плашке нет',
      !('result' in feedNoTags.data.factcheck_pending[0]) && !('fact_check_result' in feedNoTags.data.factcheck_pending[0]));
    check('плашки не входят в unread-count (юзер без тегов → 0)',
      (await req('GET', '/news/unread-count', T0)).data.count === 0);

    // ── 3. Смешанный набор u1 ──────────────────────────────────────────────
    const nChecked = await seedNews({
      status: 'checked', slug: 'checked-news',
      result: v4Result(72, 'Средняя', '2026-12-11T10:00:00.000Z'),
    });
    await seedJob({ newsId: nChecked, userId: 'u1', status: 'done', createdAt: '2026-12-11 11:00:00' });

    const nFailedFirst = await seedNews({ status: 'not_checked', result: null, slug: 'failed-first' });
    await seedJob({
      newsId: nFailedFirst, userId: 'u1', status: 'failed', error: 'Kimi timeout after retries',
      createdAt: '2026-12-11 11:30:00', updatedAt: '2026-12-11 11:35:00',
    });

    const nFailedRecheck = await seedNews({
      status: 'checked', slug: 'failed-recheck',
      result: v4Result(90, 'Высокая', '2026-12-11T09:00:00.000Z'),
    });
    await seedJob({
      newsId: nFailedRecheck, userId: 'u1', status: 'failed', error: 'Search engine unavailable',
      createdAt: '2026-12-11 12:00:00', updatedAt: '2026-12-11 12:05:00',
    });

    const feed1 = await req('GET', '/news?limit=20&page=1', T1);
    const plates1 = feed1.data.factcheck_pending || [];
    check('u1: три плашки в порядке created_at DESC (failed-recheck, failed-first, checked)',
      plates1.length === 3 &&
      plates1[0].news_id === nFailedRecheck && plates1[0].status === 'failed' &&
      plates1[1].news_id === nFailedFirst && plates1[1].status === 'failed' &&
      plates1[2].news_id === nChecked && plates1[2].status === 'checked' && plates1[2].score === 72,
      plates1);
    await query(`INSERT OR IGNORE INTO user_news_reads (id, user_id, news_id)
                 SELECT lower(hex(randomblob(16))), 'u1', id FROM news`, []);
    const cntWithPlates = await req('GET', '/news/unread-count', T1);
    const feedWithPlates = await req('GET', '/news', T1);
    check('плашки не увеличивают unread-count (0 непрочитанных новостей при 3 плашках)',
      cntWithPlates.data.count === 0 && feedWithPlates.data.factcheck_pending.length === 3,
      { count: cntWithPlates.data.count, plates: feedWithPlates.data.factcheck_pending?.length });

    // ── 4. Приоритет failed в GET /fact-check/:id и /fact-check/my ─────────
    const detRecheck = await req('GET', `/fact-check/${nFailedRecheck}`, T1);
    check('GET /fact-check/:id: падение перепроверки → failed + диагноз, result=null',
      detRecheck.status === 200 && detRecheck.data.status === 'failed' &&
      detRecheck.data.result === null && detRecheck.data.error_message === 'Search engine unavailable',
      detRecheck.data);

    const my1 = await req('GET', '/fact-check/my', T1);
    const myRecheck = my1.data.items.find((x: any) => x.id === nFailedRecheck);
    check('GET /fact-check/my: падение перепроверки → failed, result=null, error_message есть',
      myRecheck?.status === 'failed' && myRecheck?.result === null &&
      myRecheck?.error_message === 'Search engine unavailable', myRecheck);

    // ── 5. «Вечный failed»: юзер u2 успешно проверил новость позже сбоя u1 ──
    const freshIso = '2026-12-11T13:00:00.000Z';
    await query(`UPDATE news SET fact_check_status = 'checked', fact_check_result = $1 WHERE id = $2`, [
      v4Result(95, 'Высокая', freshIso), nFailedRecheck,
    ]);
    await seedJob({
      newsId: nFailedRecheck, userId: 'u2', status: 'done',
      createdAt: '2026-12-11 12:50:00', updatedAt: '2026-12-11 13:00:00',
    });
    const feedAfterB = await req('GET', '/news', T1);
    check('после успешной проверки юзером B плашка «вечный failed» у A исчезает',
      !feedAfterB.data.factcheck_pending.some((p: any) => p.news_id === nFailedRecheck),
      feedAfterB.data.factcheck_pending);
    const detAfterB = await req('GET', `/fact-check/${nFailedRecheck}`, T1);
    check('GET /fact-check/:id у A после успеха B → свежий checked (95), а не failed',
      detAfterB.data.status === 'checked' && detAfterB.data.result?.assessment?.credibility_score === 95,
      detAfterB.data);
    const myAfterB = await req('GET', '/fact-check/my', T1);
    const myRecheckB = myAfterB.data.items.find((x: any) => x.id === nFailedRecheck);
    check('GET /fact-check/my у A после успеха B → checked со свежим результатом',
      myRecheckB?.status === 'checked' && myRecheckB?.result?.assessment?.credibility_score === 95,
      myRecheckB);

    // Ревью ТЗ-271: /seen не должен двигать job.updated_at, иначе старый failed
    // юзера A «оживает» поверх более свежего checked-результата юзера B.
    const jobUpdatedBeforeSeen = (await query(`SELECT updated_at FROM fact_check_jobs WHERE news_id = $1 AND user_id = 'u1'`, [nFailedRecheck])).rows[0].updated_at;
    await query(`UPDATE fact_check_jobs SET updated_at = '2026-12-11 12:05:00' WHERE news_id = $1 AND user_id = 'u1'`, [nFailedRecheck]);
    await req('POST', `/news/${nFailedRecheck}/fact-check/seen`, T1);
    const jobRowAfterSeen = (await query(`SELECT updated_at, result_seen_at FROM fact_check_jobs WHERE news_id = $1 AND user_id = 'u1'`, [nFailedRecheck])).rows[0];
    const detAfterSeenB = await req('GET', `/fact-check/${nFailedRecheck}`, T1);
    const myAfterSeenB = await req('GET', '/fact-check/my', T1);
    const myRecheckSeenB = myAfterSeenB.data.items.find((x: any) => x.id === nFailedRecheck);
    check('/seen после успеха B не меняет job.updated_at и не «оживляет» failed у A',
      String(jobRowAfterSeen.updated_at) === '2026-12-11 12:05:00' &&
      jobRowAfterSeen.result_seen_at != null &&
      detAfterSeenB.data.status === 'checked' &&
      myRecheckSeenB?.status === 'checked',
      { jobUpdatedBeforeSeen, jobRowAfterSeen, det: detAfterSeenB.data.status, my: myRecheckSeenB?.status });

    // ── 6. Границы: TTL 7 дней, queued, V3 ──────────────────────────────────
    const nOld = await seedNews({ status: 'checked', result: v4Result(80, 'Высокая', '2026-12-01T10:00:00.000Z') });
    await seedJob({ newsId: nOld, userId: 'u1', status: 'done' });
    await query(`UPDATE fact_check_jobs SET created_at = datetime('now', '-8 days') WHERE news_id = $1 AND user_id = 'u1'`, [nOld]);

    const nQueued = await seedNews({ status: 'in_progress' });
    await seedJob({ newsId: nQueued, userId: 'u1', status: 'queued' });

    const nV3 = await seedNews({
      status: 'checked',
      result: JSON.stringify({ version: 3, assessment: { credibility_score: 50 }, checked_at: '2026-12-11T12:00:00.000Z' }),
    });
    await seedJob({ newsId: nV3, userId: 'u1', status: 'done', createdAt: '2026-12-11 14:00:00' });

    const feedBounds = await req('GET', '/news', T1);
    const idsBounds = feedBounds.data.factcheck_pending.map((p: any) => p.news_id);
    check('TTL 7 дней: job старше 7 дней не попадает в плашки', !idsBounds.includes(nOld), idsBounds);
    check('queued-задача не даёт плашку', !idsBounds.includes(nQueued), idsBounds);
    check('старый V3-результат отфильтрован после парсинга', !idsBounds.includes(nV3), idsBounds);
    check('остались 2 валидные плашки (nFailedFirst и nChecked)',
      idsBounds.length === 2 && idsBounds.includes(nFailedFirst) && idsBounds.includes(nChecked), idsBounds);

    // ── 7. Перезаказ: created_at + сброс result_seen_at ─────────────────────
    const seenFirst = await req('POST', `/news/${nChecked}/fact-check/seen`, T1);
    check('seen: свой непросмотренный job → { ok: true, news_id }',
      seenFirst.status === 200 && seenFirst.data.ok === true && seenFirst.data.news_id === nChecked &&
      !('already' in seenFirst.data), seenFirst);
    const seenAgain = await req('POST', `/news/${nChecked}/fact-check/seen`, T1);
    check('seen: повтор → { ok: true, already: true }',
      seenAgain.status === 200 && seenAgain.data.ok === true && seenAgain.data.already === true, seenAgain.data);
    check('seen: чужой news_id (job только у u-notags) → 404',
      (await req('POST', `/news/${nNoTags}/fact-check/seen`, T1)).status === 404);
    check('seen: несуществующий news_id → 404',
      (await req('POST', `/news/${nGuest}/fact-check/seen`, T1)).status === 404);
    await req('POST', `/news/${nFailedFirst}/fact-check/seen`, T1);
    check('после seen всех своих job плашек у u1 нет',
      (await req('GET', '/news', T1)).data.factcheck_pending.length === 0);

    const oldCreated = (await query(`SELECT created_at FROM fact_check_jobs WHERE news_id = $1 AND user_id = 'u1'`, [nChecked])).rows[0].created_at;
    await query(`UPDATE fact_check_jobs SET created_at = datetime('now', '-2 hours') WHERE news_id = $1 AND user_id = 'u1'`, [nChecked]);
    const reJobId = await createFactCheckJob(nChecked, 'u1');
    const reRow = (await query(`SELECT status, created_at, result_seen_at, locked_at FROM fact_check_jobs WHERE news_id = $1 AND user_id = 'u1'`, [nChecked])).rows[0];
    check('перезаказ: job создан, created_at обновлён, result_seen_at=NULL, locked_at=NULL',
      !!reJobId && reRow.status === 'queued' && reRow.result_seen_at === null && reRow.locked_at === null &&
      String(reRow.created_at) >= String(oldCreated),
      { reJobId, reRow });
    await query(`UPDATE fact_check_jobs SET status = 'done', updated_at = datetime('now') WHERE id = $1`, [reJobId]);
    const feedInProgress = await req('GET', '/news', T1);
    check('во время перепроверки (news.in_progress) плашки нет (критерий №10)',
      feedInProgress.data.factcheck_pending.length === 0, feedInProgress.data.factcheck_pending);
    await query(`UPDATE news SET fact_check_status = 'checked' WHERE id = $1`, [nChecked]);
    const feedRe = await req('GET', '/news', T1);
    check('перезаказ → плашка появилась повторно с новым ordered_at',
      feedRe.data.factcheck_pending.length === 1 && feedRe.data.factcheck_pending[0].news_id === nChecked,
      feedRe.data.factcheck_pending);
    const quotaCnt = await query(
      `SELECT COUNT(*) as count FROM fact_check_jobs WHERE user_id = 'u1' AND created_at > datetime('now', '-1 hour')`, []
    );
    check('перезаказ учитывается в часовой квоте checkRateLimit', Number(quotaCnt.rows[0].count) >= 1, quotaCnt.rows[0]);

    // ── 8. SQLite-диалект сравнения дат: ' ' vs 'T' ─────────────────────────
    const nTz = await seedNews({
      status: 'checked',
      result: v4Result(60, 'Средняя', '2026-12-11T15:00:00.000Z'),
    });
    await seedJob({
      newsId: nTz, userId: 'u2', status: 'failed', error: 'late fail',
      createdAt: '2026-12-11 15:05:00', updatedAt: '2026-12-11 15:10:00',
    });
    const feedTz = await req('GET', '/news', T2);
    check('SQLite julianday: updated_at «YYYY-MM-DD HH:MM:SS» >= checked_at ISO → failed показан',
      feedTz.data.factcheck_pending.some((p: any) => p.news_id === nTz && p.status === 'failed'),
      feedTz.data.factcheck_pending);

    // ── 9. Прочитать всё сжигает новости и плашки ───────────────────────────
    await query(`INSERT OR IGNORE INTO user_news_reads (id, user_id, news_id)
                 SELECT lower(hex(randomblob(16))), 'u1', id FROM news`, []);
    const nUnread = await seedNews({ tags: ['tag1'], status: 'not_checked' });
    const beforeAll = await req('GET', '/news/unread-count', T1);
    check('до read-all есть 1 непрочитанная новость (плашки не считаются)', beforeAll.data.count === 1, beforeAll.data);
    const readAll = await req('POST', '/news/read-all', T1);
    check('read-all: 200, marked=1', readAll.status === 200 && readAll.data.marked === 1, readAll.data);
    const feedAfterAll = await req('GET', '/news', T1);
    check('после read-all: 0 непрочитанных новостей и 0 плашек',
      feedAfterAll.data.articles.length === 0 && feedAfterAll.data.factcheck_pending.length === 0,
      feedAfterAll.data);
    const readAllNoTags = await req('POST', '/news/read-all', T0);
    check('read-all при 0 непрочитанных новостях сжигает плашку юзера без тегов',
      readAllNoTags.status === 200 && readAllNoTags.data.marked === 0 &&
      (await req('GET', '/news', T0)).data.factcheck_pending.length === 0,
      readAllNoTags.data);

    // ── 10. Режимы all/history/page=2 не отдают плашки ──────────────────────
    await seedJob({ newsId: nChecked, userId: 'u1', status: 'done', seenAt: null });
    const allMode = await req('GET', '/news?all=true', T1);
    const page2 = await req('GET', '/news?page=2', T1);
    check('режим all=true и page=2 не запускают выборку плашек',
      (allMode.data.factcheck_pending || []).length === 0 && (page2.data.factcheck_pending || []).length === 0);
    void nUnread;
  } finally {
    server.close();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

export {};
