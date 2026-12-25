/**
 * TZ-283 Задача 3 — «Итоги недели»: LLM-саммари новостей тега за календарную
 * неделю (пн–вс, MSK). Cron — понедельник 06:30 МСК (после техокна Finam,
 * cron.ts startTagWeeklySummaryCron). Рубильник отката — env
 * TAG_WEEKLY_SUMMARY_ENABLED (default true): выкл → роут 404, job не гоняется.
 *
 * Контракт с LLM: строгий JSON { bullets: [{ text, refs: [article_id] }] } —
 * 5 буллитов, refs ТОЛЬКО из выданного набора. Бэкенд валидирует: галлюцинаторные
 * refs отбрасываются; буллит без валидных refs допустим (текст без ссылок).
 * Ретраи: 1 повтор при невалидном JSON; после второй неудачи — пропуск недели
 * (пустышка в таблицу НЕ пишется).
 *
 * Ручной прогон на проде (документация критерия приёмки №4):
 *   docker exec pulse-backend node -e \
 *     "import('./dist/services/tagWeeklySummary.js').then(m=>m.runTagWeeklySummaryJob()).then(r=>console.log(r)).catch(e=>{console.error(e);process.exit(1)})"
 */

import { query } from '../config/db';
import { chat } from './llm/client';
import { listAdapters, resolveActiveAdapter } from './llm/registry';
import { getAllTagInstruments, type TagInstrument } from './tagInstrument';

const USE_SQLITE = process.env.NODE_ENV !== 'production' && !process.env.DATABASE_URL;

const MIN_NEWS_PER_WEEK = 5;
const BULLETS_COUNT = 5;
const PROMPT_NEWS_LIMIT = 60;
const LLM_TIMEOUT_MS = 120_000;

export function isTagWeeklySummaryEnabled(): boolean {
  return (process.env.TAG_WEEKLY_SUMMARY_ENABLED || 'true').toLowerCase() !== 'false';
}

function addDaysIso(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function mondayOf(isoDate: string): string {
  const dow = new Date(`${isoDate}T00:00:00Z`).getUTCDay(); // 0=вс … 6=сб
  return addDaysIso(isoDate, -((dow + 6) % 7));
}

/** Начало предыдущей календарной недели (пн, MSK) — что суммаризируем в пн 06:30. */
export function previousWeekStartMsk(now: Date = new Date()): string {
  return addDaysIso(mondayOf(mskTodayOf(now)), -7);
}

/** YYYY-MM-DD для произвольной даты в МСК (тестируемо; по умолчанию — сейчас). */
export function mskTodayOf(d: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

interface WeekNewsRow {
  id: string;
  title: string | null;
  summary: string | null;
  slug: string | null;
}

function selectWeekNews(tagId: string, weekStart: string, weekEnd: string): Promise<WeekNewsRow[]> {
  const startUtc = new Date(new Date(`${weekStart}T00:00:00Z`).getTime() - 3 * 3600 * 1000).toISOString();
  const endUtc = new Date(new Date(`${weekEnd}T00:00:00Z`).getTime() - 3 * 3600 * 1000).toISOString();
  if (USE_SQLITE) {
    return query(
      `SELECT id, title_ru AS title, summary_ru AS summary, slug
       FROM news
       WHERE (
           matched_tags LIKE '%"${tagId}"%'
           OR matched_tags LIKE '%[${tagId},%'
           OR matched_tags LIKE '%,${tagId}]%'
           OR matched_tags = ?
         )
         AND published_at >= ? AND published_at < ?
       ORDER BY published_at DESC
       LIMIT ${PROMPT_NEWS_LIMIT}`,
      [tagId, startUtc, endUtc]
    ).then((r) => r.rows || []);
  }
  return query(
    `SELECT id, title_ru AS title, summary_ru AS summary, slug
     FROM news
     WHERE matched_tags @> ARRAY[$1]::text[]
       AND published_at >= $2 AND published_at < $3
     ORDER BY published_at DESC
     LIMIT ${PROMPT_NEWS_LIMIT}`,
    [tagId, startUtc, endUtc]
  ).then((r) => r.rows || []);
}

function buildPrompt(tagName: string, weekStart: string, weekEnd: string, news: WeekNewsRow[]): string {
  const lines = news
    .map((n) => `${n.id}\t«${n.title || ''}»${n.summary ? ` — ${n.summary.slice(0, 220)}` : ''}`)
    .join('\n');
  return (
    `Ты — инвестиционный аналитик PULSE. Ниже новости тега «${tagName}» за неделю ${weekStart} — ${weekEnd}. ` +
    `Напиши ${BULLETS_COUNT} итогов недели на русском: каждый буллит — одно связное предложение без markdown-выделений, ` +
    `только главное для инвестора, без выдуманных фактов. Поле refs — массив id новостей (первое поле строки), ` +
    `на которых основан буллит; ссылайся ТОЛЬКО на id из списка. Буллит без подходящей новости допустим (пустой refs). ` +
    `Ответь строгим JSON вида {"bullets":[{"text":"…","refs":["id"]}]}\n\n${lines}`
  );
}

interface LlmBullet {
  text: string;
  refs: string[];
}

function normalizeBullets(raw: any, validIds: Set<string>): LlmBullet[] | null {
  if (!raw || !Array.isArray(raw.bullets)) return null;
  const bullets: LlmBullet[] = [];
  for (const b of raw.bullets) {
    if (!b || typeof b.text !== 'string' || !b.text.trim()) return null;
    const refs = Array.isArray(b.refs)
      ? b.refs.map((r: unknown) => String(r)).filter((id: string) => validIds.has(id))
      : [];
    bullets.push({ text: b.text.trim().replace(/\*\*/g, '').replace(/^#+\s*/, ''), refs });
    if (bullets.length >= BULLETS_COUNT) break;
  }
  return bullets.length >= BULLETS_COUNT ? bullets : null;
}

async function callLlmJson(prompt: string): Promise<any | null> {
  if (!listAdapters().some((a) => a.isConfigured())) {
    console.log('[TagWeeklySummary] no LLM provider configured');
    return null;
  }
  try {
    const result = await chat({
      task: 'TagWeeklySummary',
      messages: [{ role: 'user', content: prompt }],
      json: true,
      maxRetries: 0,
      maxTokens: 1200,
      temperature: 0.4,
      timeoutMs: LLM_TIMEOUT_MS,
    });
    return JSON.parse(result.content);
  } catch (err: any) {
    console.warn(`[TagWeeklySummary] LLM-ошибка: ${err.message?.slice(0, 120)}`);
    return null;
  }
}

async function storeSummary(tagId: string, weekStart: string, bullets: LlmBullet[], model: string): Promise<void> {
  const bulletsJson = JSON.stringify(bullets);
  await query(
    `INSERT INTO tag_weekly_summaries (tag_id, week_start, bullets, model)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (tag_id, week_start) DO UPDATE SET
       bullets = excluded.bullets,
       model = excluded.model,
       created_at = ${USE_SQLITE ? "datetime('now')" : 'NOW()'}`,
    [tagId, weekStart, bulletsJson, model]
  );
}

/** Генерация саммари для одного тега за неделю. true — запись появилась/обновлена. */
async function generateForWeek(tag: TagInstrument, weekStart: string): Promise<boolean> {
  const weekEnd = addDaysIso(weekStart, 7);
  const news = await selectWeekNews(tag.tag_id, weekStart, weekEnd);
  if (news.length < MIN_NEWS_PER_WEEK) return false;

  const validIds = new Set(news.map((n) => String(n.id)));
  const prompt = buildPrompt(tag.tag_name, weekStart, addDaysIso(weekEnd, -1), news);

  let bullets: LlmBullet[] | null = null;
  for (let attempt = 0; attempt < 2 && !bullets; attempt++) {
    if (attempt > 0) console.log(`[TagWeeklySummary] retry ${attempt} для ${tag.tag_id}`);
    const raw = await callLlmJson(prompt);
    if (raw) bullets = normalizeBullets(raw, validIds);
  }
  if (!bullets) return false;

  const model = (await resolveActiveAdapter()).id;
  await storeSummary(tag.tag_id, weekStart, bullets, model);
  return true;
}

export interface TagWeeklySummaryJobResult {
  tags: number;
  written: number;
}

/** Полный прогон: все теги с инструментом, предыдущая календарная неделя. */
export async function runTagWeeklySummaryJob(weekStart?: string): Promise<TagWeeklySummaryJobResult> {
  const targetWeek = weekStart || previousWeekStartMsk();
  const instruments = await getAllTagInstruments();
  let written = 0;
  for (const tag of instruments) {
    try {
      if (await generateForWeek(tag, targetWeek)) written++;
    } catch (err: any) {
      console.error(`[TagWeeklySummary] ${tag.tag_id} failed:`, err.message);
    }
  }
  const result = { tags: instruments.length, written };
  console.log(`[TagWeeklySummary] неделя ${targetWeek}: тегов ${result.tags}, записано ${written}`);
  return result;
}
