/**
 * =============================================================================
 * PULSE — ТЗ-269: глобальная витрина «Материалы» + per-admin метки просмотра
 * =============================================================================
 *
 * Проверяет countUnseenExpansions / markExpansionSeen / listExpansions на
 * SQLite in-memory (таблица expansion_admin_seen создаётся в тесте, как в
 * mcpSecurity.test.ts; прод-миграция — lms_v18_expansion_admin_seen.sql).
 *
 * Прогон: USE_SQLITE=true npx ts-node --transpile-only src/tests/expansionAdminSeen.tz269.test.ts
 */

process.env.USE_SQLITE = 'true';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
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
  process.env.SQLITE_FILE = require('os').tmpdir() + `/expansion-admin-seen-${Date.now()}.db`;
  const sqlite = await import('../config/db-sqlite');
  await sqlite.initSQLite();
  await sqlite.initSQLiteSchema();
  const { query } = await import('../config/db');
  const { listExpansions, countUnseenExpansions, markExpansionSeen } = await import('../services/education/expansions');

  await query(`CREATE TABLE IF NOT EXISTS expansion_admin_seen (
    expansion_id TEXT NOT NULL REFERENCES lesson_expansions(id) ON DELETE CASCADE,
    admin_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    seen_at TIMESTAMP NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (expansion_id, admin_id)
  )`);

  const admin1 = '11111111-1111-1111-1111-111111111111';
  const admin2 = '22222222-2222-2222-2222-222222222222';
  const course1 = '33333333-3333-3333-3333-333333333333';
  const course2 = '44444444-4444-4444-4444-444444444444';
  const lesson1 = '55555555-5555-5555-5555-555555555555';
  const lesson2 = '66666666-6666-6666-6666-666666666666';
  const exp1 = '77777777-7777-7777-7777-777777777777';

  for (const [id, email] of [[admin1, 'a1@test.ru'], [admin2, 'a2@test.ru']]) {
    await query(
      `INSERT INTO users (id, email, username, password_hash, is_admin) VALUES ($1, $2, $3, 'x', 1)`,
      [id, email, email.split('@')[0]],
    );
  }
  await query(`INSERT INTO courses (id, title, slug, status) VALUES ($1, 'Курс один', 'course-one', 'published')`, [course1]);
  await query(`INSERT INTO courses (id, title, slug, status) VALUES ($1, 'Курс два', 'course-two', 'published')`, [course2]);
  await query(`INSERT INTO course_lessons (id, course_id, position, title) VALUES ($1, $2, 1, 'Урок 1')`, [lesson1, course1]);
  await query(`INSERT INTO course_lessons (id, course_id, position, title) VALUES ($1, $2, 1, 'Урок 1')`, [lesson2, course2]);
  await query(
    `INSERT INTO lesson_expansions (id, lesson_id, fragment_hash, exact_text, title, status, requested_by)
     VALUES ($1, $2, 'hash1', 'фрагмент', 'Материал 1', 'ready', $3)`,
    [exp1, lesson1, admin2],
  );

  // 1. До просмотра — счётчик 1 у обоих админов
  check('initial unseen = 1 (admin1)', (await countUnseenExpansions(admin1)) === 1);
  check('initial unseen = 1 (admin2)', (await countUnseenExpansions(admin2)) === 1);

  // 2. Глобальный список — course_id/course_title + seen_at = null
  const before = await listExpansions(null, admin1);
  check('global list returns course_title + seen_at=null',
    before.length === 1 && before[0].course_title === 'Курс один' && before[0].course_id === course1 && before[0].seen_at == null,
    before[0]);

  // 3. Отметка admin1 — его счётчик 0, у admin2 остаётся 1
  await markExpansionSeen(exp1, admin1);
  check('after mark: unseen = 0 (admin1)', (await countUnseenExpansions(admin1)) === 0);
  check('after mark: unseen = 1 (admin2)', (await countUnseenExpansions(admin2)) === 1);

  // 4. Повторный upsert идемпотентен — одна строка на пару (expansion, admin)
  await markExpansionSeen(exp1, admin1);
  const rows = await query(`SELECT count(*) AS c FROM expansion_admin_seen WHERE expansion_id = $1 AND admin_id = $2`, [exp1, admin1]);
  check('repeat upsert keeps 1 row per (expansion, admin)', Number(rows.rows[0]?.c) === 1, rows.rows[0]);

  // 5. seen_at виден admin1 и не виден admin2
  const seen1 = await listExpansions(null, admin1);
  const seen2 = await listExpansions(null, admin2);
  check('listExpansions(null, admin1) has seen_at', !!seen1[0]?.seen_at, seen1[0]?.seen_at);
  check('listExpansions(null, admin2) seen_at still null', seen2[0]?.seen_at == null);

  // 6. Курсовой фильтр
  check('listExpansions(course1) returns item', (await listExpansions(course1, admin1)).length === 1);
  check('listExpansions(course2) returns empty', (await listExpansions(course2, admin1)).length === 0);

  // 7. Удалённый (deleted_at) материал не попадает ни в счётчик, ни в список
  await query(`UPDATE lesson_expansions SET deleted_at = datetime('now') WHERE id = $1`, [exp1]);
  check('soft-deleted excluded from unseen (admin2)', (await countUnseenExpansions(admin2)) === 0);
  check('soft-deleted excluded from list', (await listExpansions(null, admin2)).length === 0);

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

export {};
