/**
 * =============================================================================
 * PULSE — ТЗ-277: клубные курсы (привязка к активному плану 'club')
 * =============================================================================
 *
 * Единая точка проверки клубной привязки для витрины (routes/education.ts) и
 * поиска «Курсы по теме» (routes/news.ts, ТЗ-214). План считается клубным только
 * если он существует и активен в subscription_plans (is_active, deleted_at IS NULL).
 */

import { query } from '../../config/db';
import { getActivePlans, getUserSubscription } from '../subscription';

export const CLUB_PLAN_ID = 'club';

/** id клубного плана, если он активен на момент запроса; иначе null. */
export async function getActiveClubPlanId(): Promise<string | null> {
  const plans = await getActivePlans();
  const club = plans.find((p: any) => p.id === CLUB_PLAN_ID);
  return club ? club.id : null;
}

/** Множество id курсов из courseIds, привязанных к активному плану 'club'. Кросс-диалектно (SQLite/PG). */
export async function loadClubFlags(courseIds: string[]): Promise<Set<string>> {
  const result = new Set<string>();
  if (courseIds.length === 0) return result;
  const clubPlanId = await getActiveClubPlanId();
  if (!clubPlanId) return result;

  if (process.env.USE_SQLITE === 'true') {
    const ph = courseIds.map((_, i) => `$${i + 1}`).join(',');
    const rows = await query(
      `SELECT DISTINCT course_id FROM course_tariffs WHERE plan_id = $${courseIds.length + 1} AND course_id IN (${ph})`,
      [...courseIds, clubPlanId],
    );
    for (const r of rows.rows) result.add(r.course_id);
    return result;
  }

  const rows = await query(
    `SELECT DISTINCT course_id FROM course_tariffs WHERE plan_id = $2 AND course_id = ANY($1)`,
    [courseIds, clubPlanId],
  );
  for (const r of rows.rows) result.add(r.course_id);
  return result;
}

/** Активная подписка пользователя на клубный план (и сам план активен). */
export async function hasActiveClubSubscription(userId: string): Promise<boolean> {
  const sub = await getUserSubscription(userId);
  if (!sub.active || sub.plan !== CLUB_PLAN_ID) return false;
  return (await getActiveClubPlanId()) !== null;
}
