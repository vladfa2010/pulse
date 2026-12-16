/**
 * =============================================================================
 * PULSE — ТЗ-277: клубные флаги витрины (in_club, filter=club, club_unlocked)
 * =============================================================================
 *
 * Прогон: npx ts-node --transpile-only src/tests/clubShowcase.tz277.test.ts
 * Работает на временной SQLite (/tmp/pulse-tz277-test.sqlite), рабочую БД не трогает.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';

process.env.USE_SQLITE = 'true';
process.env.JWT_SECRET = 'tz277-test-secret';
process.env.SIGNED_URL_SECRET = 'tz277-test-signed-url-secret-32bytes';
const TMP_DB = path.join(os.tmpdir(), `pulse-tz277-${process.pid}.sqlite`);
process.env.SQLITE_FILE = TMP_DB;

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean, detail?: any) {
  if (cond) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.error(`  FAIL ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`); }
}

async function main(): Promise<void> {
  const express = (await import('express')).default;
  const jwt = (await import('jsonwebtoken')).default;
  const { initSQLite, query } = await import('../config/db-sqlite');
  const { invalidateEducationCache } = await import('../services/education/cache');
  const { invalidatePlansCache } = await import('../services/subscription');
  const { loadClubFlags, hasActiveClubSubscription } = await import('../services/education/club');
  const educationRouter = (await import('../routes/education')).default;

  await initSQLite();
  await query(`CREATE TABLE subscription_plans (
    id TEXT PRIMARY KEY, name TEXT, price REAL, plan_level INTEGER DEFAULT 0,
    is_active INTEGER DEFAULT 1, deleted_at TEXT, display_order INTEGER DEFAULT 0, features TEXT DEFAULT '{}'
  )`);
  await query(`CREATE TABLE course_tariffs (course_id TEXT, plan_id TEXT)`);
  await query(`CREATE TABLE courses (
    id TEXT PRIMARY KEY, slug TEXT, title TEXT, type TEXT DEFAULT 'course', size TEXT DEFAULT 'standard',
    price REAL DEFAULT 0, badges TEXT DEFAULT '[]', cover_url TEXT, category_id TEXT, author TEXT DEFAULT 'PULSE',
    source_type TEXT, source_news_id TEXT, relevant_until TEXT, status TEXT DEFAULT 'published',
    visibility TEXT DEFAULT 'public', deleted_at TEXT, created_at TEXT DEFAULT '2026-12-16T00:00:00Z'
  )`);
  await query(`CREATE TABLE news (id TEXT PRIMARY KEY, title_ru TEXT)`);
  await query(`CREATE TABLE course_categories (id TEXT PRIMARY KEY, name TEXT)`);
  await query(`CREATE TABLE course_tags (course_id TEXT, tag_id TEXT)`);
  await query(`CREATE TABLE user_defined_tags (tag_id TEXT PRIMARY KEY, tag_name TEXT)`);
  await query(`CREATE TABLE course_lessons (id TEXT PRIMARY KEY, course_id TEXT, duration_min INTEGER DEFAULT 10)`);
  await query(`CREATE TABLE course_enrollments (user_id TEXT, course_id TEXT, source TEXT)`);
  await query(`CREATE TABLE users (
    id TEXT PRIMARY KEY, subscription_plan TEXT DEFAULT 'free', subscription_active INTEGER DEFAULT 0,
    subscription_expires_at TEXT, subscription_auto_renew INTEGER DEFAULT 0, scheduled_plan_downgrade TEXT
  )`);

  await query(`INSERT INTO subscription_plans (id, name, price, plan_level) VALUES
    ('free', 'Free', 0, 0), ('premium', 'Premium', 990, 2), ('club', 'Club', 2500, 3), ('pro', 'Pro', 2500, 4)`);
  await query(`INSERT INTO courses (id, slug, title, price, badges, status) VALUES
    ('c-club', 'c-club', 'Клубный курс', 1990, '[]', 'published'),
    ('c-both', 'c-both', 'Клуб + Premium', 4990, '[]', 'published'),
    ('c-free-club', 'c-free-club', 'Бесплатный клубный', 0, '[]', 'published'),
    ('c-prem', 'c-prem', 'Только Premium', 990, '[]', 'published'),
    ('c-plain', 'c-plain', 'Без тарифов', 500, '[]', 'published'),
    ('c-draft-club', 'c-draft-club', 'Черновик клуба', 100, '[]', 'draft')`);
  await query(`INSERT INTO course_tariffs (course_id, plan_id) VALUES
    ('c-club', 'club'), ('c-both', 'club'), ('c-both', 'premium'),
    ('c-free-club', 'club'), ('c-prem', 'premium'), ('c-draft-club', 'club')`);
  await query(`INSERT INTO users (id, subscription_plan, subscription_active) VALUES
    ('u-club', 'club', 1), ('u-prem', 'premium', 1), ('u-expired-club', 'club', 0), ('u-plain', 'free', 0)`);

  const app = express();
  app.use(express.json());
  app.use('/api/education', educationRouter);
  const server = app.listen(0);
  await new Promise<void>((r) => server.once('listening', () => r()));
  const port = (server.address() as any).port;
  const base = `http://127.0.0.1:${port}/api/education/courses`;
  const token = (uid: string) => jwt.sign({ userId: uid, email: `${uid}@test.local` }, process.env.JWT_SECRET!);
  const get = async (filter = 'all', uid?: string) => {
    const res = await fetch(`${base}?filter=${filter}`, {
      headers: uid ? { Authorization: `Bearer ${token(uid)}` } : {},
    });
    return { status: res.status, data: await res.json() };
  };
  const allCards = (d: any) => [...d.shelves.hot, ...d.shelves.recommended, ...d.shelves.fresh, ...d.catalog];
  const byId = (d: any, id: string) => allCards(d).find((c: any) => c.id === id);

  try {
    // 1. Гость: безликий in_club, без club_unlocked
    const guest = await get('all');
    check('гость 200', guest.status === 200, guest.status);
    check('in_club=true у клубных курсов', ['c-club', 'c-both', 'c-free-club'].every((id) => byId(guest.data, id)?.in_club === true));
    check('in_club=false у Premium/обычного курса', byId(guest.data, 'c-prem')?.in_club === false && byId(guest.data, 'c-plain')?.in_club === false);
    check('draft-курс с клубной привязкой не попадает на витрину', byId(guest.data, 'c-draft-club') === undefined);
    check('курс «Клуб + Premium» хранит cheapest tariff_name=Premium, но in_club=true', byId(guest.data, 'c-both')?.tariff_name === 'Premium' && byId(guest.data, 'c-both')?.in_club === true);
    check('у гостя club_unlocked не выставлен', allCards(guest.data).every((c: any) => !c.club_unlocked));

    // 2. filter=club
    const clubFilter = await get('club');
    const clubIds = allCards(clubFilter.data).map((c: any) => c.id).sort();
    check('filter=club возвращает только клубные курсы (включая бесплатный клубный)',
      JSON.stringify(clubIds) === JSON.stringify(['c-both', 'c-club', 'c-free-club']), clubIds);
    const badFilter = await get('bogus');
    check('невалидный filter → 400', badFilter.status === 400, badFilter.status);

    // 3. Персональный club_unlocked + изоляция от кэша каталога
    const clubUser = await get('all', 'u-club');
    check('клубник: club_unlocked=true на клубных (включая «Клуб + Premium» и бесплатный)',
      ['c-club', 'c-both', 'c-free-club'].every((id) => byId(clubUser.data, id)?.club_unlocked === true));
    check('клубник: club_unlocked=false на неклубных курсах',
      byId(clubUser.data, 'c-prem')?.club_unlocked === false && byId(clubUser.data, 'c-plain')?.club_unlocked === false);
    const guestAfter = await get('all');
    check('после запроса клубника гость НЕ получает club_unlocked из кэша', allCards(guestAfter.data).every((c: any) => !c.club_unlocked));
    const premUser = await get('all', 'u-prem');
    check('после запроса клубника Premium-юзер получает club_unlocked=false', allCards(premUser.data).every((c: any) => c.club_unlocked === false));
    check('неактивный клубник: hasActiveClubSubscription=false', (await hasActiveClubSubscription('u-expired-club')) === false);

    // 4. Деактивация и soft-delete плана club
    const resetCaches = () => { invalidateEducationCache(); invalidatePlansCache(); };
    await query(`UPDATE subscription_plans SET is_active = 0 WHERE id = 'club'`);
    resetCaches();
    const inactiveGuest = await get('all');
    check('план club неактивен → in_club=false у всех', allCards(inactiveGuest.data).every((c: any) => c.in_club === false));
    const inactiveFilter = await get('club');
    check('план club неактивен → filter=club пуст', allCards(inactiveFilter.data).length === 0);
    const inactiveClubUser = await get('all', 'u-club');
    check('план club неактивен → club_unlocked=false даже у клубника', allCards(inactiveClubUser.data).every((c: any) => c.club_unlocked === false));

    await query(`UPDATE subscription_plans SET is_active = 1, deleted_at = '2026-12-16' WHERE id = 'club'`);
    resetCaches();
    check('план club в soft-delete → loadClubFlags пуст', (await loadClubFlags(['c-club', 'c-both'])).size === 0);
    await query(`UPDATE subscription_plans SET deleted_at = NULL WHERE id = 'club'`);
    resetCaches();
    check('план club восстановлен → loadClubFlags снова находит 2 курса', (await loadClubFlags(['c-club', 'c-both', 'c-plain'])).size === 2);
  } finally {
    server.close();
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.unlinkSync(TMP_DB + suffix); } catch { /* ignore */ }
    }
  }

  console.log(`\nИтого: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
