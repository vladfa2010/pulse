/**
 * =============================================================================
 * PULSE — RSS Cron Service (с защитой от дубликатов + подсчёт источников)
 * =============================================================================
 *
 * Логика:
 *   1. Загружаем RSS (32 источника, batch по 5)
 *   2. Переводим EN → RU
 *   3. Анализируем sentiment
 *   4. Нормализуем URL
 *   5. Считаем content_hash (MD5 от title_ru + summary_ru)
 *   6. Сохраняем в БД:
 *      - content_hash UNIQUE
 *      - ON CONFLICT (content_hash) DO UPDATE → добавляем источник в all_sources
 *      - Одна новость = одна запись, дубликаты обновляют all_sources
 *
 * Schedule: каждые 15 минут
 * First run: через 2 минуты после старта сервера
 */

import axios from 'axios';
import jwt from 'jsonwebtoken';
import { fetchAllRSS } from './rssFetcher';
import { query } from '../config/db';
import { normalizeUrl } from '../utils/normalizeUrl';
import crypto from 'crypto';

const USE_SQLITE = process.env.USE_SQLITE === 'true';

import { populateNewsTagLinksBatch, EnrichmentTask } from './enrichment';
import { sendSubscriptionReminders } from './subscription';
// ТЗ-42 задача 3: broadcastNews перенесён в News Processor — сырой broadcast
// при INSERT убран (событие news теперь приходит с заполненными тегами).
import { analyzeUnifiedBatch, UnifiedResult } from './smartTagMatcher';
import { freezeHeatmapRecentDays } from './heatmapDaily';
import { embedAndClusterBatch } from './clustering';      // ТЗ-92, задача 4
import { runStoryGrouping } from './storyGrouper';        // ТЗ-92, задача 5
import { closedBucketsSince } from './bucketTime';        // ТЗ-218
import { pregenBucketSummaries, cleanupBucketSummaries } from './bucketSummary'; // ТЗ-218
import { afterBootQuiet, logBootGraceOnce, bootGraceBatchCap, scheduleCronOnDispatcher } from './bootSchedule';  // ТЗ-290: первый тик фабрики после тихого окна; boot-grace cap LLM-батчей; ТЗ-290.5: все расписания — на диспетчере (длинные таймеры окружения мертвы)
import { sendBucketPushes } from './bucketPush'; // ТЗ-219
import { runViralityAnalytics } from './viralityAnalytics'; // ТЗ-185: аналитика виральности 05:30 МСК
import { runTagWeeklySummaryJob, isTagWeeklySummaryEnabled } from './tagWeeklySummary'; // TZ-283: «Итоги недели» по тегам, пн 06:30 МСК
import { runTagFactoryScan, isTagFactoryEnabled } from './tagFactory'; // TZ-286: фабрика автотегов из аномалий рынка, */10 мин
import { runSourceStatsDaily } from './sourceStatsDaily'; // ТЗ-186: срезы эффективности источников 05:40 МСК
import { matchUnprocessedNews } from './education/match'; // ТЗ-103, задача 3: cron-страховка мэтчинга курсов
import { rebuildKnowledgeGraph } from './education/knowledgeGraph'; // ТЗ-107 v3: ночной пересчёт графа знаний
import { sendMcpRotationReminderEmail } from './mcpEmails'; // ТЗ-183 Задача 5: напоминания о ротации токенов
import { chat } from './llm/client';
import { listAdapters, resolveActiveAdapter } from './llm/registry';
import { runMcpSecurityDaily } from './mcpSecurity'; // ТЗ-190: оценка безопасности /mcp, алертинг админу
import { auditClubAccess, isClubConfigured } from './club'; // TZ-197-club: ежедневный аудит доступа в канал «Клуб»
import { isEducationGraphEnabled } from '../config/knowledgeGraph'; // ТЗ-107 v3: фичефлаг графа
import { VERIFIER_MODEL_TEMPERATURE } from '../config/clustering'; // ТЗ-115: температура LLM по конвенции §9.1

// ═══════════════════════════════════════════════════════════════════════════
// analyzeSentiment — простой анализ на основе ключевых слов
// ═══════════════════════════════════════════════════════════════════════════
function analyzeSentiment(text: string): 'positive' | 'negative' | 'neutral' {
  const positiveWords = ['рост', 'прибыль', 'рекорд', 'превысил', 'успех', 'позитив', 'повышение', 'рост', 'рали', 'bull'];
  const negativeWords = ['падение', 'убыток', 'кризис', 'снижение', 'крах', 'негатив', 'санкции', 'bear', 'крах'];

  const lower = text.toLowerCase();
  let score = 0;

  positiveWords.forEach(w => { if (lower.includes(w)) score++ });
  negativeWords.forEach(w => { if (lower.includes(w)) score-- });

  if (score > 0) return 'positive';
  if (score < 0) return 'negative';
  return 'neutral';
}

// ═══════════════════════════════════════════════════════════════════════════
// processArticles — главная функция: fetch → translate → analyze → save
// ═══════════════════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════════════════
// Log cron run to database for monitoring
// ═══════════════════════════════════════════════════════════════════════════
async function logCronStart(taskName: string): Promise<number> {
  const USE_SQLITE = process.env.USE_SQLITE === 'true';
  try {
    if (USE_SQLITE) {
      const result = await query(`INSERT INTO cron_log (task_name, status) VALUES (?, 'running') RETURNING id`, [taskName]);
      return result.rows[0]?.id;
    } else {
      const result = await query(`INSERT INTO cron_log (task_name, status) VALUES ($1, 'running') RETURNING id`, [taskName]);
      return result.rows[0]?.id;
    }
  } catch {
    return 0; // Silent fail — don't break cron if logging fails
  }
}

async function logCronFinish(logId: number, fetched: number, saved: number, merged: number, errors: string[]) {
  if (!logId) return;
  const USE_SQLITE = process.env.USE_SQLITE === 'true';
  try {
    if (USE_SQLITE) {
      await query(
        `UPDATE cron_log SET finished_at = datetime('now'), articles_fetched = ?, articles_saved = ?, articles_merged = ?, errors = ?, status = ? WHERE id = ?`,
        [fetched, saved, merged, errors.join('; ') || null, errors.length > 0 ? 'warning' : 'success', logId]
      );
    } else {
      await query(
        `UPDATE cron_log SET finished_at = NOW(), articles_fetched = $1, articles_saved = $2, articles_merged = $3, errors = $4, status = $5 WHERE id = $6`,
        [fetched, saved, merged, errors.join('; ') || null, errors.length > 0 ? 'warning' : 'success', logId]
      );
    }
  } catch {
    // Silent fail
  }
}

export async function processArticles() {
  // 0. Check if any RSS sources are enabled — before acquiring lock
  try {
    const { query } = await import('../config/db');
    const enabledResult = await query(`
      SELECT COUNT(*) as count FROM news_sources WHERE type = 'rss' AND enabled = true
    `);
    if (parseInt(enabledResult.rows[0].count) === 0) {
      console.log('[Cron] No RSS sources enabled, skipping (no lock needed)');
      return;
    }
  } catch {
    // If query fails, continue to lock attempt
  }

  // Job lock: prevents parallel execution across instances
  const acquired = await acquireCronLock('rss-aggregator');
  if (!acquired) {
    console.log('[Cron] ⏳ Another instance is already running. Skipping.');
    return;
  }

  try {
    await processArticlesLocked();
  } finally {
    await releaseCronLock('rss-aggregator');
  }
}

async function processArticlesLocked() {
  // Cleanup zombie records: finished_at=null older than 15 min = dead processes
  if (!USE_SQLITE) {
    try {
      const cleanup = await query(
        `DELETE FROM cron_log 
         WHERE finished_at IS NULL 
           AND started_at < NOW() - INTERVAL '15 minutes'
         RETURNING id`
      );
      if (cleanup.rows.length > 0) {
        console.log(`[Cron] Cleaned up ${cleanup.rows.length} zombie records`);
      }
    } catch {
      // Silent fail — cleanup is best-effort
    }
  }

  const logId = await logCronStart('rss');
  const errors: string[] = [];
  let articles: any[] = [];
  let saved = 0;
  let merged = 0;

  try {
    console.log('[Cron] Starting RSS fetch at', new Date().toISOString());

    // 1. Fetch RSS — только enabled источники из news_sources
    try {
      const enabledResult = await query(`
        SELECT name, config->>'url' as url, config->>'lang' as lang, config->>'category' as category
        FROM news_sources
        WHERE type = 'rss' AND enabled = true
      `);
      if (enabledResult.rows.length === 0) {
        console.log('[Cron] No RSS sources enabled, skipping');
        return;
      }
      const { RSS_SOURCES } = await import('./rssSources');
      const enabledNames = new Set(enabledResult.rows.map((r: any) => r.name));
      const enabledSources = RSS_SOURCES.filter(s => enabledNames.has(s.id));
      console.log(`[Cron] ${enabledSources.length}/${RSS_SOURCES.length} RSS sources enabled`);

      articles = await fetchAllRSS(enabledSources);
    } catch (err: any) {
      console.error('[Cron] RSS fetch failed:', err.message);
      errors.push(`fetch: ${err.message}`);
      return;
    }

    // Limit to 100 freshest articles per run
    articles = articles
      .sort((a, b) => b.publishedAt.getTime() - a.publishedAt.getTime())
      .slice(0, 100);

    console.log(`[Cron] Fetched ${articles.length} articles (limited to 100 freshest)`);

    if (articles.length === 0) {
      console.warn('[Cron] ⚠️ ZERO articles fetched from ALL sources');
      errors.push('zero_articles: No articles fetched from any source');
      return;
    }

    // Update fetched count immediately
    await query(`UPDATE cron_log SET articles_fetched = $1 WHERE id = $2`, [articles.length, logId]);

    // 2. Save to DB — СЫРЫЕ (title_ru=null, sentiment=null, needs_translation=TRUE)
    // News Processor (Layer 1+2) обработает позже: translate → sentiment → tags
    saved = 0;
    merged = 0;
    const enrichmentTasks: EnrichmentTask[] = [];

    for (const a of articles) {
      try {
        const urlNormalized = normalizeUrl(a.url || '');
        const contentHash = crypto.createHash('md5').update(`${a.title}_${a.summary || ''}`.slice(0, 500)).digest('hex');

        if (USE_SQLITE) {
          // SQLite: проверяем content_hash → UPDATE или INSERT
          const existing = await query('SELECT id, all_sources FROM news WHERE content_hash = ? LIMIT 1', [contentHash]);
          if (existing.rows.length > 0) {
            // Дубликат — добавляем источник если новый
            const sources: string[] = JSON.parse(existing.rows[0].all_sources || '[]');
            if (!sources.includes(a.source)) {
              sources.push(a.source);
              await query(
                `UPDATE news SET all_sources = ?, source_count = ? WHERE id = ?`,
                [JSON.stringify(sources), sources.length, existing.rows[0].id]
              );
              merged++;
            }
          } else {
            // Новая новость — RU копируем сразу, EN — сырые (News Processor переведёт)
            const newId = crypto.randomUUID();
            const isRu = a.lang === 'ru';
            await query(
              `INSERT OR IGNORE INTO news (id, title_original, title_ru, summary_ru, source, source_id, url, url_normalized, content_hash, all_sources, source_count, published_at, lang_original, sentiment, sentiment_score, sentiment_reasoning, sentiment_source, llm_error, llm_attempts, llm_raw_preview, llm_batch_size, llm_results_count, is_political, article_type, matched_tags, tag_impact, needs_translation)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '[]', '[]', ?)`,
              [newId, a.title, isRu ? a.title : null, isRu ? a.summary : null, a.source, a.sourceId, a.url, urlNormalized, contentHash, JSON.stringify([a.source]), 1, a.publishedAt.toISOString(), a.lang, isRu ? 0 : 1]
            );
            saved++;
            // ТЗ-42 задача 3: сырой broadcast при INSERT убран — событие news
            // теперь формируется в News Processor с заполненными тегами.
          }
        } else {
          // PostgreSQL: INSERT с ON CONFLICT (content_hash) DO UPDATE
          const result = await query(
            `INSERT INTO news (title_original, title_ru, summary_ru, source, source_id, url, url_normalized, content_hash, all_sources, source_count, published_at, lang_original, sentiment, sentiment_score, sentiment_reasoning, sentiment_source, llm_error, llm_attempts, llm_raw_preview, llm_batch_size, llm_results_count, is_political, article_type, matched_tags, tag_impact, needs_translation)
             VALUES ($1, CASE WHEN $10 = 'ru' THEN $1 ELSE NULL END, CASE WHEN $10 = 'ru' THEN $11 ELSE NULL END, $2, $3, $4, $5, $6, $7::text[], $8, $9, $10, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '{}'::text[], '[]'::jsonb, CASE WHEN $10 = 'ru' THEN FALSE ELSE TRUE END)
             ON CONFLICT (content_hash) DO UPDATE
               SET all_sources = CASE
                 WHEN news.all_sources @> ARRAY[EXCLUDED.source]::text[] THEN news.all_sources
                 ELSE array_append(news.all_sources, EXCLUDED.source)
               END,
               source_count = CASE
                 WHEN news.all_sources @> ARRAY[EXCLUDED.source]::text[] THEN news.source_count
                 ELSE news.source_count + 1
               END
             RETURNING id, (xmax = 0) as is_insert`,
            [a.title, a.source, a.sourceId, a.url, urlNormalized, contentHash, [a.source], 1, a.publishedAt, a.lang, a.summary]
          );

          if (result.rows.length > 0 && result.rows[0].is_insert === true) {
            saved++;
            const newsId = result.rows[0].id;
            // ТЗ-42 задача 3: сырой broadcast при INSERT убран — событие news
            // теперь формируется в News Processor с заполненными тегами.

            // Batch enrichment placeholder (tags will be populated by News Processor)
            enrichmentTasks.push({
              newsId,
              matchedTags: [],
              tagImpacts: [],
            });
          } else {
            merged++;
          }
        }
      } catch (e: any) {
        console.error(`[Cron] Save error for article "${a.title?.slice(0, 40)}": ${e.message?.slice(0, 100)}`);
      }
    }

    console.log(`[Cron] Saved ${saved} new, merged ${merged} duplicates (total ${articles.length})`);

  } catch (err: any) {
    console.error(`[Cron] Fatal error in processArticlesLocked: ${err.message}`);
    if (err.stack) console.error('[Cron] Stack:', err.stack);
    errors.push(`fatal: ${err.message}`);
  } finally {
    await logCronFinish(logId, articles.length, saved, merged, errors);
    console.log(`[Cron] Finished. Logged: ${articles.length} fetched, ${saved} saved, ${merged} merged, ${errors.length} errors`);
  }
}

const LOCK_TTL_MINUTES = 10;
const INSTANCE_ID = `${process.env.RENDER_INSTANCE_ID || 'local'}-${process.pid}-${Date.now()}`;

const IS_SQLITE = process.env.USE_SQLITE === 'true';
const SQL_NOW = IS_SQLITE ? "datetime('now')" : 'NOW()';
const SQL_INTERVAL_10MIN = IS_SQLITE
  ? "datetime('now', '+10 minutes')"
  : "NOW() + INTERVAL '10 minutes'";

export async function acquireCronLock(jobName: string): Promise<boolean> {
  try {
    // Try to acquire: either the lock is free OR expired
    const result = await query(`
      INSERT INTO cron_locks (job_name, locked_at, locked_by, expires_at)
      VALUES ($1, ${SQL_NOW}, $2, ${SQL_INTERVAL_10MIN})
      ON CONFLICT (job_name) DO UPDATE
        SET locked_at = ${SQL_NOW},
            locked_by = EXCLUDED.locked_by,
            expires_at = ${SQL_INTERVAL_10MIN}
        WHERE cron_locks.expires_at < ${SQL_NOW}
      RETURNING locked_by
    `, [jobName, INSTANCE_ID]);

    const acquired = result.rows.length > 0 && result.rows[0].locked_by === INSTANCE_ID;
    if (acquired) {
      console.log(`[CronLock] ✅ Acquired lock for "${jobName}" (instance: ${INSTANCE_ID.slice(0, 30)}...)`);
    } else {
      console.log(`[CronLock] ⏳ Lock "${jobName}" is held by another instance. Skipping this run.`);
    }
    return acquired;
  } catch (err: any) {
    console.error(`[CronLock] Error acquiring lock: ${err.message?.slice(0, 100)}`);
    return false; // Fail-safe: don't run if lock fails
  }
}

export async function releaseCronLock(jobName: string): Promise<void> {
  try {
    await query(`
      DELETE FROM cron_locks
      WHERE job_name = $1 AND locked_by = $2
    `, [jobName, INSTANCE_ID]);
    console.log(`[CronLock] 🔓 Released lock for "${jobName}" (row deleted)`);
  } catch (err: any) {
    console.error(`[CronLock] Error releasing lock: ${err.message?.slice(0, 100)}`);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// Start cron: every 5 minutes (first run delayed by 2 min)
// ═══════════════════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════════════════
// DEFERRED PROCESSOR — retry failed articles automatically (Stage 4)
// ═══════════════════════════════════════════════════════════════════════════

export async function processDeferredArticles(): Promise<void> {
  // Проверяем есть ли сконфигурированный LLM-провайдер (ТЗ-217)
  const llmAvailable = listAdapters().some(a => a.isConfigured());
  if (!llmAvailable) {
    return; // LLM выключен — нечего retry'ить
  }

  // Берём статьи с ошибкой, которые давно не пробовали и < 3 attempts
  const failed = await query(`
    SELECT id, title_ru, summary_ru, matched_tags
    FROM news
    WHERE llm_error IS NOT NULL
      AND llm_attempts IS NOT NULL
      AND llm_attempts < 3
      AND (last_retry_at IS NULL OR last_retry_at < NOW() - INTERVAL '30 minutes')
    ORDER BY published_at DESC
    LIMIT 20
  `);

  if (failed.rows.length === 0) return;

  console.log(`[Deferred] Processing ${failed.rows.length} failed articles (attempts < 3)`);
  let succeeded = 0;
  let failedAgain = 0;

  // Обрабатываем батчами по 10 (как обычный unified batch)
  for (let i = 0; i < failed.rows.length; i += 5) {
    const batch = failed.rows.slice(i, i + 5);
    try {
      const results = await analyzeUnifiedBatch(
        batch.map((a: any) => ({
          title: a.title_ru,
          summary: a.summary_ru,
          tags: a.matched_tags || [],
        }))
      );

      // UPDATE каждой статьи
      for (let j = 0; j < batch.length; j++) {
        const article = batch[j];
        const r = results[j];
        await query(`
          UPDATE news
          SET sentiment = $1,
              sentiment_score = $2,
              sentiment_reasoning = $3,
              sentiment_source = $4,
              llm_error = NULL,
              llm_provider = NULL,
              last_retry_at = NOW(),
              tag_impact = $5,
              is_political = $6,
              article_type = $7
          WHERE id = $8
        `, [r.sentiment, r.score, r.reasoning || null,
            (r as any)._llmSource || 'llm',
            JSON.stringify(r.tag_impacts || []),
            r.is_political, r.article_type || 'micro', article.id]);
        succeeded++;
      }
    } catch (err: any) {
      // Просто increment attempts — повторим позже
      const activeProviderId = (await resolveActiveAdapter()).id;
      for (const article of batch) {
        await query(`
          UPDATE news
          SET llm_attempts = COALESCE(llm_attempts, 0) + 1,
              last_retry_at = NOW(),
              llm_error = $1,
              llm_provider = $3
          WHERE id = $2
        `, [err.message?.slice(0, 200), article.id, activeProviderId]);
        failedAgain++;
      }
    }
  }

  console.log(`[Deferred] Done: ${succeeded} succeeded, ${failedAgain} failed again`);

  // Alert if too many failures
  if (failedAgain > succeeded && process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_ADMIN_CHAT_ID) {
    try {
      await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: process.env.TELEGRAM_ADMIN_CHAT_ID,
          text: `⚠️ Deferred Processor Alert\nFailed: ${failedAgain}, Succeeded: ${succeeded}\nCheck: /admin/llm-dashboard`,
        }),
      });
    } catch {
      // Silently fail — alert is best-effort
    }
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// CRON SETUP
// ═══════════════════════════════════════════════════════════════════════════

export function startCron() {
  console.log('[Cron] RSS aggregator scheduled every 5 minutes');

  // Subscription reminders & scheduled downgrades — once a day at 10:00 UTC
  scheduleCronOnDispatcher('0 10 * * *', async () => {
    try {
      const stats = await sendSubscriptionReminders();
      console.log('[Cron] Subscription reminders:', stats);
    } catch (err: any) {
      console.error('[Cron] Subscription reminders failed:', err.message);
    }
  }, { name: 'subscription-reminders' });
  console.log('[Cron] Subscription reminders scheduled daily at 10:00 UTC');

  scheduleCronOnDispatcher('*/5 * * * *', async () => {
    try {
      await processArticles();
    } catch (err: any) {
      console.error('[Cron] RSS process failed:', err.message);
    }
  }, { name: 'rss-process' });

  // ТЗ-218: прегенерация саммари бакетов на границах 06/12/18/00 МСК
  // (UTC+3 круглый год, DST отменён) = 03/09/15/21 UTC. CronLock не нужен —
  // один node-процесс; идемпотентность обеспечивает PK (user_id, tags_hash).
  scheduleCronOnDispatcher('0 3,9,15,21 * * *', async () => {
    try {
      const now = new Date();
      const closed = closedBucketsSince(now, new Date(now.getTime() - 24 * 3600 * 1000));
      const justClosed = closed.filter((b) => now.getTime() - b.end.getTime() <= 10 * 60 * 1000);
      for (const b of justClosed) {
        await pregenBucketSummaries(b.start, b.end, 'bucket', b.key);
        // ТЗ-219: пуши бакета — НЕЗАВИСИМО от результата LLM (при падении LLM
        // body собирается из топ-новости; каскадная привязка гасила бы пуши).
        // «Вечер» (закрытие 00:00) не пушим — ночной слот съедают тихие часы.
        if (b.key !== 'evening') {
          await sendBucketPushes({ key: b.key, rangeStart: b.start, rangeEnd: b.end })
            .catch((err: any) => console.error('[Cron] bucket push failed:', err.message));
        }
      }
      // в забеге 00:00 МСК (21:00 UTC) — прегенерация «Вчера» + уборка
      if (justClosed.some((b) => b.key === 'night')) {
        const olderEnd = new Date(now.getTime() - 24 * 3600 * 1000);
        await pregenBucketSummaries(new Date(0), olderEnd, 'older', null);
      }
      await cleanupBucketSummaries();
    } catch (err: any) {
      console.error('[Cron] bucket pregen failed:', err.message);
    }
  }, { name: 'bucket-summary-pregen' });
  console.log('[Cron] Bucket summary pregen scheduled at 03/09/15/21 UTC (06/12/18/00 MSK)');

  // Delayed first run: wait 2 minutes after startup
  setTimeout(() => {
    processArticles().catch((err: any) => {
      console.error('[Cron] Initial RSS fetch failed:', err.message);
    });
  }, 2 * 60 * 1000);

  // DEFERRED PROCESSOR: retry failed articles every 10 minutes
  console.log('[Cron] Deferred processor scheduled every 10 minutes');
  scheduleCronOnDispatcher('*/10 * * * *', async () => {
    try {
      await processDeferredArticles();
    } catch (err: any) {
      console.error('[Cron] Deferred processor failed:', err.message);
    }
  }, { name: 'deferred-processor' });
}

// News heatmap freeze: recalculate the last 3 days of aggregates at 00:05 MSK.
// TZ-49: вынесено из отключённого startCron() — иначе freeze не запускался никогда.
// Идемпотентно (ON CONFLICT DO UPDATE), под cron-локом news_heatmap_freeze (TTL 10 мин).
export function startHeatmapFreezeCron(opts?: { isShuttingDown?: () => boolean }) {
  console.log('[Cron] News heatmap freeze scheduled daily at 00:05 Europe/Moscow');
  scheduleCronOnDispatcher('5 0 * * *', async () => {
    if (opts?.isShuttingDown?.()) return;
    const acquired = await acquireCronLock('news_heatmap_freeze');
    if (!acquired) {
      console.log('[CronLock] news_heatmap_freeze already running, skipping');
      return;
    }
    try {
      await freezeHeatmapRecentDays();
    } catch (err: any) {
      console.error('[Cron] News heatmap freeze failed:', err.message);
    } finally {
      await releaseCronLock('news_heatmap_freeze');
    }
  }, { timezone: 'Europe/Moscow', name: 'news-heatmap-freeze', isShuttingDown: opts?.isShuttingDown });
}


// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-92: реалтайм-кластеризация — догоняющий воркер пропусков + сюжеты
// ═══════════════════════════════════════════════════════════════════════════
// ВНИМАНИЕ: startCron() выше ОТКЛЮЧЁН (TZ_REMOVE_DUPLICATE_RSS_CRON) — этот
// блок живёт отдельным экспортом startClusteringCron() и подключается из
// index.ts под фиче-флагом CLUSTERING_ENABLED.
//
// Догоняющий воркер (задача 4): каждые 15 минут — до 200 новостей с
// embedding IS NULL за последние 7 суток. Закрывает: падение TEI, перезапуски
// бекенда, окно между этапами 1 и 2.
//
// Сюжеты (задача 5): раз в час — runStoryGrouping().

const CLUSTERING_ENABLED = process.env.CLUSTERING_ENABLED === 'true';
const CATCHUP_BATCH = 200;

export function startClusteringCron(opts?: { isShuttingDown?: () => boolean }) {
  if (!CLUSTERING_ENABLED) {
    console.log('[Cron] Clustering disabled (CLUSTERING_ENABLED != true) — catch-up and story cron not scheduled');
    return;
  }

  scheduleCronOnDispatcher('*/15 * * * *', async () => {
    if (opts?.isShuttingDown?.()) return;
    const acquired = await acquireCronLock('clustering-catchup');
    if (!acquired) return;
    try {
      // ТЗ-290 (boot-grace): в первые BOOT_GRACE_MIN минут кластеризуем
      // батчем max(CATCHUP_BATCH/2) — догоняющий контур не должен штормить
      // CPU/БД вместе с остальным boot-окном.
      const batch = bootGraceBatchCap(CATCHUP_BATCH, CATCHUP_BATCH);
      if (batch < CATCHUP_BATCH) {
        logBootGraceOnce('clustering catch-up', ` batch=${batch}`);
      }
      const res = await query(
        `SELECT id FROM news
         WHERE embedding IS NULL
           AND (title_ru IS NOT NULL OR title_original IS NOT NULL)
           AND published_at > NOW() - INTERVAL '30 days'
         ORDER BY published_at ASC
         LIMIT $1`,
        [batch]
      );
      if (res.rows.length > 0) {
        console.log(`[Cron] Clustering catch-up: ${res.rows.length} новостей без эмбеддинга`);
        await embedAndClusterBatch(res.rows.map((r: any) => r.id));
      }
    } catch (err: any) {
      console.error('[Cron] Clustering catch-up failed:', err.message);
    }
  }, { name: 'clustering-catchup', isShuttingDown: opts?.isShuttingDown });
  console.log('[Cron] Clustering catch-up scheduled every 15 minutes');

  scheduleCronOnDispatcher('0 * * * *', async () => {
    if (opts?.isShuttingDown?.()) return;
    const acquired = await acquireCronLock('story-grouping');
    if (!acquired) return;
    try {
      await runStoryGrouping();
    } catch (err: any) {
      console.error('[Cron] Story grouping failed:', err.message);
    }
  }, { name: 'story-grouping', isShuttingDown: opts?.isShuttingDown });
  console.log('[Cron] Story grouping scheduled hourly');
}

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-115, задача 3 — нейминг тем (topics-naming)
// ═══════════════════════════════════════════════════════════════════════════
// Кластеризацию делает Python-sidecar topics-worker (03:40 МСК) — здесь
// только LLM-имена для безымянных тем последнего done-прогона.
// Стоимость: 0 LLM на кластеризацию + ≤1 вызов на новую тему в сутки
// (сматченные через Jaccard темы наследуют имя бесплатно, LLM не дёргаем).
// Конвенции вызова — §9.1 Методологии (как storyGrouper): kimi-k2.6, temp из
// VERIFIER_MODEL_TEMPERATURE, thinking disabled для kimi-k*, response_format
// json_object, fail-closed (§9.3): невалидный JSON → тема остаётся unnamed.
const TOPICS_ENABLED = process.env.TOPICS_ENABLED === 'true';

const TOPICS_NAMING_LIMIT = 100;       // тем за запуск — разгребает накопленное после сбоев
const TOPICS_NAMING_TIMEOUT_MS = 60_000;
const TOPICS_NAMING_MAX_TOKENS = 500;  // {"name": "2–5 слов", "summary": "1 предложение"}

export const TOPICS_NAMING_PROMPT = `Ты — редактор новостной ленты PULSE. Дай короткое название теме новостей.

Заголовки новостей темы (top-8, максимум 2 на источник):
{{HEADLINES}}

Ключевые слова темы (TF-IDF):
{{KEYWORDS}}

Ответь строго JSON:
{"name": "2–5 слов", "summary": "одно предложение о предмете темы"}

Требования к name: КОНКРЕТИКА вместо общих слов. ЗАПРЕЩЕНЫ generic-имена вроде «Новости», «Экономика», «Рынки», «Политика» — бери доминирующий предмет темы (примеры хороших имён: «Госдолг США», «Курс юаня», «Санкции против банков», «Отчётность IT-гигантов»).`;

interface TopicToName {
  id: string;
  keywords: string[];
}

/** Один вызов LLM на тему. true — имя записано; false — fail-closed, тема остаётся unnamed.
 *  Экспортировано для разовых джобов ручного нейминга (например, после
 *  внепланового перезапуска кластеризации — см. баг 2026-09-18). */
export async function nameTopicWithLlm(topic: TopicToName): Promise<boolean> {
  if (!listAdapters().some(a => a.isConfigured())) return false;

  // top-8 заголовков, максимум 2 на источник — берём свежие, дальше режем в JS.
  // Fallback на title_original: свежие новости часто ещё без перевода (title_ru
  // NULL) — иначе headlines пуст и нейминг молча не срабатывает (ТЗ-196).
  const headRes = await query(
    `SELECT n.title_ru, n.title_original, n.source
     FROM topic_items ti
     JOIN news n ON n.id = ti.news_id
     WHERE ti.topic_id = $1
     ORDER BY n.published_at DESC
     LIMIT 24`,
    [topic.id]
  );
  const perSource: Record<string, number> = {};
  const headlines: string[] = [];
  for (const r of headRes.rows) {
    const src = r.source || '';
    perSource[src] = (perSource[src] || 0) + 1;
    if (perSource[src] > 2) continue;
    const title = String(r.title_ru || r.title_original || '').slice(0, 160);
    if (title) headlines.push(title);
    if (headlines.length >= 8) break;
  }
  if (headlines.length === 0) return false;

  const prompt = TOPICS_NAMING_PROMPT
    .split('{{HEADLINES}}').join(headlines.map((h) => `- «${h}»`).join('\n'))
    .split('{{KEYWORDS}}').join((topic.keywords || []).slice(0, 10).join(', '));

  let content = '';
  try {
    const result = await chat({
      task: 'TopicsNaming',
      messages: [{ role: 'user', content: prompt }],
      temperature: VERIFIER_MODEL_TEMPERATURE,
      maxTokens: TOPICS_NAMING_MAX_TOKENS,
      json: true,
      timeoutMs: TOPICS_NAMING_TIMEOUT_MS,
    });
    content = result.content;
  } catch (err: any) {
    console.warn(`[TopicsNaming] LLM-ошибка: ${err.message?.slice(0, 120)}`);
    return false;
  }

  // Парсинг по явным ключам; невалидный JSON → тема остаётся unnamed (fail-closed)
  let parsed: any = null;
  try {
    const raw = content.trim().replace(/^```json\s*/, '').replace(/\s*```$/, '');
    parsed = JSON.parse(raw);
  } catch {
    console.warn('[TopicsNaming] невалидный JSON — тема остаётся unnamed');
    return false;
  }

  const name = typeof parsed?.name === 'string' ? parsed.name.trim() : '';
  if (!name) return false;
  const summary = typeof parsed?.summary === 'string' ? parsed.summary.trim().slice(0, 2000) : '';
  // named=false — страховка от гонки с другим запуском: не затираем чужое имя.
  // OR name IS NULL — topics-worker иногда наследует named=true без имени
  // (Jaccard-матчинг с загрязнённой темой) — такие темы тоже чиним (ТЗ-196).
  await query(
    'UPDATE topics SET name = $1, summary = $2, named = true WHERE id = $3 AND (named = false OR name IS NULL)',
    [name.slice(0, 300), summary, topic.id]
  );
  return true;
}

export function startTopicsNamingCron(opts?: { isShuttingDown?: () => boolean }) {
  if (!TOPICS_ENABLED) {
    console.log('[Cron] Topics disabled (TOPICS_ENABLED != true) — topics-naming cron not scheduled');
    return;
  }

  scheduleCronOnDispatcher('10 4 * * *', async () => {
    if (opts?.isShuttingDown?.()) return;
    const acquired = await acquireCronLock('topics-naming');
    if (!acquired) return;
    try {
      const res = await query(
        `SELECT t.id, t.keywords
         FROM topics t
         WHERE t.run_id = (
           SELECT id FROM topic_runs
           WHERE status = 'done'
           ORDER BY finished_at DESC NULLS LAST
           LIMIT 1
         )
           AND (t.named = false OR t.name IS NULL)
         ORDER BY t.news_count DESC
         LIMIT $1`,
        [TOPICS_NAMING_LIMIT]
      );
      let named = 0;
      for (const row of res.rows) {
        try {
          if (await nameTopicWithLlm({ id: row.id, keywords: row.keywords || [] })) named++;
        } catch (err: any) {
          console.warn(`[TopicsNaming] тема ${row.id}: ${err.message?.slice(0, 100)}`);
        }
      }
      console.log(`[TopicsNaming] безымянных тем: ${res.rows.length}, названо: ${named}`);
    } catch (err: any) {
      console.error('[Cron] Topics naming failed:', err.message);
    }
  }, { timezone: 'Europe/Moscow', name: 'topics-naming', isShuttingDown: opts?.isShuttingDown });
  console.log('[Cron] Topics naming scheduled daily at 04:10 Europe/Moscow');
}

// ═══════════════════════════════════════════════════════════════════════════
// TZ-283, задача 3 — «Итоги недели» по тегам (LLM-саммари новостей недели)
// ═══════════════════════════════════════════════════════════════════════════
// Понедельник 06:30 МСК — после техокна Finam (05:00–06:15). Суммаризирует
// предыдущую календарную неделю (пн–вс) по тегам с привязанным инструментом
// (enriched_data.symbol), ≥5 новостей. Рубильник — TAG_WEEKLY_SUMMARY_ENABLED
// (default true): выкл → роут 404, job не гоняется. Ручной прогон на проде:
// docker exec pulse-backend node -e "import('./dist/services/tagWeeklySummary.js').then(m=>m.runTagWeeklySummaryJob()).then(r=>console.log(r)).catch(e=>{console.error(e);process.exit(1)})"

export function startTagWeeklySummaryCron(opts?: { isShuttingDown?: () => boolean }) {
  if (!isTagWeeklySummaryEnabled()) {
    console.log('[Cron] Tag weekly summary disabled (TAG_WEEKLY_SUMMARY_ENABLED=false) — cron not scheduled');
    return;
  }

  scheduleCronOnDispatcher('30 6 * * 1', async () => {
    if (opts?.isShuttingDown?.()) return;
    const acquired = await acquireCronLock('tag-weekly-summary');
    if (!acquired) return;
    try {
      await runTagWeeklySummaryJob();
    } catch (err: any) {
      console.error('[Cron] Tag weekly summary failed:', err.message);
    }
  }, { timezone: 'Europe/Moscow', name: 'tag-weekly-summary', isShuttingDown: opts?.isShuttingDown });
  console.log('[Cron] Tag weekly summary scheduled Monday 06:30 Europe/Moscow');
}

// ═══════════════════════════════════════════════════════════════════════════
// TZ-286 — Фабрика тегов (автотеги из аномалий рынка, 5 потоков TimeMachine)
// ═══════════════════════════════════════════════════════════════════════════
// Скан каждые 10 мин (синхронно с циклом replace leaders) + первый прогон
// после тихого окна (ТЗ-290, +1 мин — был 60 с и попадал в boot-стадо). Создания тегов — через
// throttle-очередь (TAG_FACTORY_PER_MIN/мин), поэтому дочерняя работа (LLM-обогащение,
// ретроскан) размазана и не штормит БД. Флаг TAG_FACTORY_ENABLED (default true).

export function startTagFactoryCron(opts?: { isShuttingDown?: () => boolean }) {
  if (!isTagFactoryEnabled()) {
    console.log('[Cron] Tag factory disabled (TAG_FACTORY_ENABLED=false) — cron not scheduled, queue not initialized');
    return;
  }

  const scan = async () => {
    if (opts?.isShuttingDown?.()) return;
    const acquired = await acquireCronLock('tag-factory');
    if (!acquired) return;
    try {
      await runTagFactoryScan();
    } catch (err: any) {
      console.error('[Cron] Tag factory scan failed:', err.message);
    }
  };

  // ТЗ-290: первый прогон — после тихого окна (+1 мин), не в boot-стадо
  // (ТЗ-290.5: afterBootQuiet возвращает void — очистка через реестр диспетчера не нужна)
  afterBootQuiet('tag-factory', scan, 1, opts?.isShuttingDown);

  scheduleCronOnDispatcher('*/10 * * * *', scan, { name: 'tag-factory', isShuttingDown: opts?.isShuttingDown });
  console.log('[Cron] Tag factory scheduled every 10 minutes (first run after quiet window +1min)');
}

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-185, задача 3 — аналитика виральности (топ-20 каскадов/сюжетов/тем)
// ═══════════════════════════════════════════════════════════════════════════
// Ежедневно 05:30 МСК — после topics-нейминга 04:10 (темы успевают получить
// имена). 3 LLM-вызова/сутки. Без фиче-флага: каскады/сюжеты работают и на
// Render; скоуп topics внутри runViralityAnalytics мягко пропускается при
// TOPICS_ENABLED != 'true'. Падение одного скоупа не отменяет остальные
// (try/catch внутри сервиса), старый отчёт при сбое LLM остаётся (fail-closed).

export function startViralityCron(opts?: { isShuttingDown?: () => boolean }) {
  scheduleCronOnDispatcher('30 5 * * *', async () => {
    if (opts?.isShuttingDown?.()) return;
    const acquired = await acquireCronLock('virality-analytics');
    if (!acquired) return;
    try {
      await runViralityAnalytics();
    } catch (err: any) {
      console.error('[Cron] Virality analytics failed:', err.message);
    } finally {
      await releaseCronLock('virality-analytics');
    }
  }, { timezone: 'Europe/Moscow', name: 'virality-analytics', isShuttingDown: opts?.isShuttingDown });
  console.log('[Cron] Virality analytics scheduled daily at 05:30 Europe/Moscow');
}

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-186, задача 3 — ночные срезы эффективности источников (source_stats_daily)
// ═══════════════════════════════════════════════════════════════════════════
// Ежедневно 05:40 МСК — после виральности 05:30 (ТЗ-185), до MCP 06:20.
// Без фиче-флага: таблица clusters есть на любом окружении, LLM не
// используется. Джоба read-only кроме source_stats_daily, пересчитывает
// последние 3 среза (каскады дорисовываются часами — см. sourceStatsDaily).

export function startSourceStatsCron(opts?: { isShuttingDown?: () => boolean }) {
  scheduleCronOnDispatcher('40 5 * * *', async () => {
    if (opts?.isShuttingDown?.()) return;
    const acquired = await acquireCronLock('source-stats-daily');
    if (!acquired) return;
    try {
      await runSourceStatsDaily();
    } catch (err: any) {
      console.error('[Cron] Source stats daily failed:', err.message);
    } finally {
      await releaseCronLock('source-stats-daily');
    }
  }, { timezone: 'Europe/Moscow', name: 'source-stats-daily', isShuttingDown: opts?.isShuttingDown });
  console.log('[Cron] Source stats daily scheduled daily at 05:40 Europe/Moscow');
}

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-103, задача 3 — страховка мэтчинга курсов (education-match catch-up)
// ═══════════════════════════════════════════════════════════════════════════
// Раз в час: новости за последние 2 часа без ни одной строки в
// course_match_suggestions догоняются мэтчингом — закрывает окно, если
// асинхронный хук в newsProcessor упал. Под фичефлагом
// EDUCATION_MATCH_ENABLED (default 'false'): выключен — джоба не планируется,
// а matchUnprocessedNews() сам no-op (Задача 6).

const EDUCATION_MATCH_ENABLED = process.env.EDUCATION_MATCH_ENABLED === 'true';

export function startEducationMatchCron(opts?: { isShuttingDown?: () => boolean }) {
  if (!EDUCATION_MATCH_ENABLED) {
    console.log('[Cron] Education match disabled (EDUCATION_MATCH_ENABLED != true) — match catch-up cron not scheduled');
    return;
  }

  scheduleCronOnDispatcher('0 * * * *', async () => {
    if (opts?.isShuttingDown?.()) return;
    const acquired = await acquireCronLock('education-match-catchup');
    if (!acquired) return;
    try {
      await matchUnprocessedNews();
    } catch (err: any) {
      console.error('[Cron] Education match catch-up failed:', err.message);
    } finally {
      await releaseCronLock('education-match-catchup');
    }
  }, { name: 'education-match-catchup', isShuttingDown: opts?.isShuttingDown });
  console.log('[Cron] Education match catch-up scheduled hourly');
}

/**
 * ТЗ-237 этап 3: дэйли-ревью «Повторение выделений» — 09:00 МСК (06:00 UTC).
 * НОВАЯ функция с CronLock по образцу startEducationMatchCron (startCron
 * отключён — техлид-ревью). Получатели: юзеры с due-хайлайтами × подписка
 * lesson_review × push × enabled; тихие часы — внутри sendPushNotification.
 * Email-канал — отдельной подзадачей (форматтер дайджеста, план этапа 3).
 */
export function startLessonReviewCron(opts?: { isShuttingDown?: () => boolean }) {
  scheduleCronOnDispatcher('0 6 * * *', async () => {
    if (opts?.isShuttingDown?.()) return;
    const acquired = await acquireCronLock('lesson-review-daily');
    if (!acquired) return;
    const startedAt = Date.now();
    try {
      const { listReviewDueUserIds, getReviewToday } = await import('./education/highlights');
      const { getEnabledSubscriptions, markSent } = await import('./notifications/subscriptions');
      const { sendPushNotification } = await import('./push');
      const userIds = await listReviewDueUserIds();
      let sent = 0;
      for (const userId of userIds) {
        const subs = await getEnabledSubscriptions(userId, 'lesson_review');
        if (!subs.some(s => s.channel === 'push')) continue;
        const cards = await getReviewToday(userId);
        if (cards.length === 0) continue;
        const first = cards[0].exact_text;
        const body = cards.length > 1
          ? `«${first.slice(0, 80)}${first.length > 80 ? '…' : ''}» — и ещё ${cards.length - 1}`
          : `«${first.slice(0, 100)}${first.length > 100 ? '…' : ''}»`;
        const ok = await sendPushNotification(userId, 'Повторение выделений', body, {
          url: '/education/review?utm_source=push&utm_campaign=lesson_review',
        });
        if (ok) {
          await markSent(userId, 'lesson_review', 'push');
          sent++;
        }
      }
      console.log(`[Cron] Lesson review daily: users=${userIds.length}, sent=${sent}, ${Date.now() - startedAt}ms`);
    } catch (err: any) {
      console.error('[Cron] Lesson review daily failed:', err.message);
    } finally {
      await releaseCronLock('lesson-review-daily');
    }
  }, { name: 'lesson-review-daily', isShuttingDown: opts?.isShuttingDown });
  console.log('[Cron] Lesson review daily scheduled at 06:00 UTC (09:00 MSK)');}

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-251 Задача 5 — ежедневные пуш-напоминания о «делах урока» (10:00 МСК).
// Кандидаты: открытые активные дела (не done/muted/snoozed) уроков, пройденных
// студентом, с дедлайном «через 2 дня» (день-гранулярность по МСК — та же
// семантика, что у чипов виджета) или просроченные на ≥1 день (первый
// просрочный пуш — на +1 день после дедлайна, НЕ в день просрочки). Дедуп:
// ≤1 пуша в день на дело — метка todo_push_sent {item_id, date} в user_events.
// Текст — §6.5 ТЗ; тап → урок-владелец (d.url); web-push action-кнопка
// «Отложить на 3 дня» (Android Chrome; iOS Safari actions не поддерживает —
// тап по телу ведёт на урок). Существующие push-джобы новостей не трогаем.
// ═══════════════════════════════════════════════════════════════════════════

const TODO_REMINDER_DAY_MS = 24 * 60 * 60 * 1000;
const TODO_REMINDER_MSK_MS = 3 * 60 * 60 * 1000;

/** Дата в Europe/Moscow как YYYY-MM-DD из epoch ms (без запроса к БД). */
function todoReminderMskDate(ms: number): string {
  return new Date(ms + TODO_REMINDER_MSK_MS).toISOString().slice(0, 10);
}

function todoReminderMs(value: any): number {
  if (!value) return 0;
  const s = String(value);
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(s) ? s.replace(' ', 'T') + 'Z' : s;
  const t = new Date(normalized).getTime();
  return Number.isFinite(t) ? t : 0;
}

export function startLessonTodoRemindersCron(opts?: { isShuttingDown?: () => boolean }) {
  scheduleCronOnDispatcher('0 10 * * *', async () => {
    if (opts?.isShuttingDown?.()) return;
    const acquired = await acquireCronLock('lesson-todo-reminders');
    if (!acquired) return;
    const startedAt = Date.now();
    try {
      const { getMskDateString } = await import('./calendar');
      const { sendPushNotification } = await import('./push');
      const { sendWebPushToUser } = await import('./webPush');
      const { logUserEvent } = await import('./activityLog');

      const todayMsk = await getMskDateString();
      const todayMs = Date.parse(`${todayMsk}T00:00:00Z`);

      // Все пройденные у записанных студентов уроки с блоками дел (одним
      // запросом; items разворачиваем в JS — JSONB/TEXT-поле, кросс-диалектно).
      const rowsR = await query(
        `SELECT ce.user_id,
                l.id AS lesson_id, l.position AS lesson_position, l.title AS lesson_title,
                c.slug AS course_slug,
                tl.items, lp.completed_at
           FROM course_enrollments ce
           JOIN course_lessons l ON l.course_id = ce.course_id
           JOIN lesson_todo_lists tl ON tl.lesson_id = l.id
           JOIN courses c ON c.id = ce.course_id AND c.deleted_at IS NULL
           LEFT JOIN lesson_progress lp ON lp.lesson_id = l.id AND lp.user_id = ce.user_id
          WHERE lp.completed_at IS NOT NULL`,
      );

      interface Cand {
        user_id: string; course_slug: string;
        lesson_id: string; lesson_position: number; lesson_title: string;
        item_id: string; text: string; days_left: number; // 2 = скоро, <=-1 = просрочка
      }
      const userIds = [...new Set(rowsR.rows.map((r: any) => String(r.user_id)))];
      const progMap = new Map<string, { done: boolean; muted: boolean; snoozed: boolean }>();
      if (userIds.length > 0) {
        const ph = userIds.map((_, i) => `$${i + 1}`).join(',');
        const progR = await query(
          `SELECT user_id, item_id, done_at, muted_at, snoozed_until
             FROM user_todo_progress
            WHERE user_id IN (${ph})`,
          userIds,
        );
        for (const p of progR.rows) {
          progMap.set(`${p.user_id}:${p.item_id}`, {
            done: !!p.done_at,
            muted: !!p.muted_at,
            snoozed: p.snoozed_until ? todoReminderMs(p.snoozed_until) > Date.now() : false,
          });
        }
      }

      const byUser = new Map<string, Cand[]>();
      for (const row of rowsR.rows) {
        const completedMs = todoReminderMs(row.completed_at);
        if (!completedMs) continue;
        const items = parseTodoItemsJson(row.items);
        for (const it of items) {
          const itemId = String(it.id);
          const prog = progMap.get(`${row.user_id}:${itemId}`);
          if (prog?.done || prog?.muted || prog?.snoozed) continue;
          // день-гранулярность по МСК: «осталось N дней» как в чипах виджета
          const dueMs = completedMs + Number(it.deadline_days) * TODO_REMINDER_DAY_MS;
          const daysLeft = Math.round(
            (Date.parse(`${todoReminderMskDate(dueMs)}T00:00:00Z`) - todayMs) / TODO_REMINDER_DAY_MS,
          );
          if (daysLeft !== 2 && daysLeft > -1) continue; // только «через 2 дня» или просрочка ≥1 дня
          const cand: Cand = {
            user_id: String(row.user_id),
            course_slug: row.course_slug,
            lesson_id: row.lesson_id,
            lesson_position: Number(row.lesson_position),
            lesson_title: row.lesson_title,
            item_id: itemId,
            text: String(it.text),
            days_left: daysLeft,
          };
          if (!byUser.has(cand.user_id)) byUser.set(cand.user_id, []);
          byUser.get(cand.user_id)!.push(cand);
        }
      }

      let sent = 0;
      for (const [userId, cands] of byUser) {
        // Дедуп ≤1 пуша в день на дело: метка todo_push_sent за сегодня
        const ph = cands.map((_, i) => `$${i + 3}`).join(',');
        const sentR = await query(
          `SELECT event_data->>'item_id' AS item_id
             FROM user_events
            WHERE user_id = $1 AND event_type = 'todo_push_sent'
              AND event_data->>'date' = $2
              AND event_data->>'item_id' IN (${ph})`,
          [userId, todayMsk, ...cands.map((c) => c.item_id)],
        );
        const alreadySent = new Set(sentR.rows.map((r: any) => String(r.item_id)));

        for (const cand of cands) {
          if (alreadySent.has(cand.item_id)) continue;
          // «2 дня» фиксировано окном триггера (days_left === 2); просрочка —
          // с плюрализацией (UX-ревью ТЗ-251: «1 дней назад»)
          const overdueDays = -cand.days_left;
          const daysWord = overdueDays % 10 === 1 && overdueDays % 100 !== 11
            ? 'день'
            : overdueDays % 10 >= 2 && overdueDays % 10 <= 4 && (overdueDays % 100 < 10 || overdueDays % 100 >= 20)
              ? 'дня'
              : 'дней';
          const body = cand.days_left === 2
            ? `${cand.text}. Осталось 2 дня — успей до срока.`
            : `${cand.text}. Срок вышел ${overdueDays} ${daysWord} назад — открой урок ${cand.lesson_position} и закрой его.`;
          const data = {
            type: 'lesson_todo',
            item_id: cand.item_id,
            url: `/education/lesson/${cand.lesson_id}`,
            // ТЗ-251: action-кнопка SW шлёт fetch без Authorization (SW не видит
            // localStorage) — подписываем scoped-токен: только snooze этого дела,
            // 2 суток. Гард scope — в роуте /todo/:itemId/snooze.
            snooze_token: jwt.sign(
              { userId, email: '', scope: 'todo_snooze', item_id: cand.item_id },
              process.env.JWT_SECRET!,
              { expiresIn: '2d' },
            ),
          };
          const actions = [{ action: 'todo_snooze', title: '↷ Отложить на 3 дня' }];
          const [fcmOk, vapidCount] = await Promise.all([
            sendPushNotification(userId, 'Дело ждёт', body, data),
            sendWebPushToUser(userId, 'Дело ждёт', body, data, actions),
          ]);
          if (!fcmOk && vapidCount === 0) continue;
          sent++;
          // Метка дедупа — только после реальной отправки (§7 ТЗ, fire-and-forget)
          logUserEvent(userId, 'todo_push_sent', {
            slug: cand.course_slug, item_id: cand.item_id, date: todayMsk,
          }).catch(() => undefined);
        }
      }
      console.log(`[Cron] Lesson todo reminders: candidates=${[...byUser.values()].reduce((n, a) => n + a.length, 0)}, sent=${sent}, ${Date.now() - startedAt}ms`);
    } catch (err: any) {
      console.error('[Cron] Lesson todo reminders failed:', err.message);
    } finally {
      await releaseCronLock('lesson-todo-reminders');
    }
  }, { timezone: 'Europe/Moscow', name: 'lesson-todo-reminders', isShuttingDown: opts?.isShuttingDown });
  console.log('[Cron] Lesson todo reminders scheduled daily at 10:00 Europe/Moscow');
}

/** JSON items блока дел (SQLite отдаёт TEXT, PG — объект). */
function parseTodoItemsJson(raw: unknown): { id: string; text: string; deadline_days: number }[] {
  if (raw === null || raw === undefined) return [];
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw); } catch { return []; }
  }
  return Array.isArray(parsed) ? (parsed as any[]) : [];
}

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-150 задача 7 — ежедневный ANALYZE news
// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-150 задача 7: ежедневный ANALYZE news (инцидент 2026-10-08 — устаревшая
// статистика планировщика: n_live_tup 559 при сотнях тысяч строк). Только
// ANALYZE, не VACUUM FULL. Задача лёгкая (ShareUpdateExclusiveLock — читатели
// и писатели не блокируются), distributed lock
// не нужен — как у соседей, try/catch + cron_log. ANALYZE news без списка
// колонок (полный) — валиден и в SQLite, и в PostgreSQL.

export function startAnalyzeNewsCron(opts?: { isShuttingDown?: () => boolean }) {
  scheduleCronOnDispatcher('30 4 * * *', async () => {
    if (opts?.isShuttingDown?.()) return;
    const logId = await logCronStart('analyze_news');
    try {
      console.log('[Cron] Starting ANALYZE news at', new Date().toISOString());
      await query('ANALYZE news');
      console.log('[Cron] ANALYZE news done');
      await logCronFinish(logId, 0, 0, 0, []);
    } catch (err: any) {
      console.error('[Cron] ANALYZE news failed:', err.message);
      await logCronFinish(logId, 0, 0, 0, [err.message]);
    }
  }, { timezone: 'Europe/Moscow', name: 'analyze-news', isShuttingDown: opts?.isShuttingDown });
  console.log('[Cron] ANALYZE news scheduled daily at 04:30 Europe/Moscow');
}

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-107 v3 — ночная джоба графа знаний (rebuildKnowledgeGraph)
// ═══════════════════════════════════════════════════════════════════════════
// Расписание: ежедневно 04:50 Europe/Moscow. Отступление от буквы ТЗ (04:30):
// 04:30 уже занят ANALYZE news (см. выше) — разносим, чтобы не конкурировать
// за соединение к БД. Под фичефлагом EDUCATION_GRAPH_ENABLED (default false):
// выключен — no-op с записью в лог, расписание не регистрируется.

export function startKnowledgeGraphCron(opts?: { isShuttingDown?: () => boolean }) {
  if (!isEducationGraphEnabled()) {
    console.log('[Cron] Knowledge graph disabled (EDUCATION_GRAPH_ENABLED != true) — KG cron not scheduled');
    return;
  }

  scheduleCronOnDispatcher('50 4 * * *', async () => {
    if (opts?.isShuttingDown?.()) return;
    const acquired = await acquireCronLock('education-knowledge-graph');
    if (!acquired) return;
    try {
      await rebuildKnowledgeGraph();
    } catch (err: any) {
      // rebuildKnowledgeGraph уже журналирует в cron_log и логирует в консоль
      console.error('[Cron] Knowledge graph rebuild failed:', err.message);
    } finally {
      await releaseCronLock('education-knowledge-graph');
    }
  }, { timezone: 'Europe/Moscow', name: 'knowledge-graph-rebuild', isShuttingDown: opts?.isShuttingDown });
  console.log('[Cron] Knowledge graph rebuild scheduled daily at 04:50 Europe/Moscow');
}

// ─── MCP-обслуживание (ТЗ-183 Задача 5 / ТЗ-185) ───────────────────────────

/**
 * Очистка mcp_audit_log старше 90 дней (ИБ-5) + каскадное удаление токенов
 * (отозванных/истёкших старше 90 дней) + ежедневные напоминания о ротации
 * (expires_at в окне 7 дней, ИБ-1). Ротационные напоминания идемпотентны по
 * сути: окно «до 7 дней» узкое, повторное письмо в соседние дни допустимо.
 */
export function startMcpCron(opts?: { isShuttingDown?: () => boolean }) {
  // 06:20 МСК — после ночных джоб, до утреннего трафика
  scheduleCronOnDispatcher('20 6 * * *', async () => {
    if (opts?.isShuttingDown?.()) return;
    const acquired = await acquireCronLock('mcp-maintenance');
    if (!acquired) return;
    try {
      // 1. Аудит старше 90 дней (ИБ-5)
      const audit = await query(
        `DELETE FROM mcp_audit_log WHERE created_at < ${USE_SQLITE
          ? "datetime('now', '-90 days')"
          : "NOW() - INTERVAL '90 days'"}`,
      );
      if (audit.rowCount) console.log(`[Cron] MCP audit cleanup: ${audit.rowCount} rows`);

      // 2. Токены: отозванные/истёкшие старше 90 дней (история реестра — 90 дней)
      const tokens = await query(
        `DELETE FROM mcp_tokens
         WHERE (revoked_at IS NOT NULL OR expires_at <= ${USE_SQLITE ? "datetime('now')" : 'NOW()'})
           AND COALESCE(revoked_at, expires_at) < ${USE_SQLITE
             ? "datetime('now', '-90 days')"
             : "NOW() - INTERVAL '90 days'"}`,
      );
      if (tokens.rowCount) console.log(`[Cron] MCP tokens cleanup: ${tokens.rowCount} rows`);

      // 3. Напоминания о ротации (expires_at в окне 7 дней, только активные)
      const expiring = await query(
        `SELECT id, user_id, name, expires_at FROM mcp_tokens
         WHERE revoked_at IS NULL AND expires_at > ${USE_SQLITE ? "datetime('now')" : 'NOW()'}
           AND expires_at <= ${USE_SQLITE
             ? "datetime('now', '+7 days')"
             : "NOW() + INTERVAL '7 days'"}
         LIMIT 500`,
      );
      for (const t of expiring.rows) {
        try {
          await sendMcpRotationReminderEmail(t.user_id, t.name, String(t.expires_at));
        } catch (e: any) {
          console.warn('[Cron] MCP rotation reminder failed:', e.message);
        }
      }
      if (expiring.rows.length > 0) {
        console.log(`[Cron] MCP rotation reminders sent: ${expiring.rows.length}`);
      }
    } catch (err: any) {
      console.error('[Cron] MCP maintenance failed:', err.message);
    } finally {
      await releaseCronLock('mcp-maintenance');
    }
  }, { timezone: 'Europe/Moscow', name: 'mcp-maintenance', isShuttingDown: opts?.isShuttingDown });
  console.log('[Cron] MCP maintenance scheduled daily at 06:20 Europe/Moscow');
}

// ТЗ-190: ежедневная оценка безопасности /mcp — базовая линия, алертинг
export function startMcpSecurityCron(opts?: { isShuttingDown?: () => boolean }) {
  // 06:40 МСК — после MCP-обслуживания (06:20), до утреннего трафика
  scheduleCronOnDispatcher('40 6 * * *', async () => {
    if (opts?.isShuttingDown?.()) return;
    const acquired = await acquireCronLock('mcp-security-daily');
    if (!acquired) return;
    try {
      await runMcpSecurityDaily();
    } catch (err: any) {
      console.error('[Cron] MCP security daily failed:', err.message);
    } finally {
      await releaseCronLock('mcp-security-daily');
    }
  }, { timezone: 'Europe/Moscow', name: 'mcp-security-daily', isShuttingDown: opts?.isShuttingDown });
  console.log('[Cron] MCP security daily scheduled at 06:40 Europe/Moscow');
}

// ═══════════════════════════════════════════════════════════════════════════
// TZ-197-club Задача 4 (+v2/v3) — ежедневный аудит доступа в канал «Клуб»
// ═══════════════════════════════════════════════════════════════════════════
// '7 10 * * *' — 10:07 UTC сразу после жизненного цикла подписок (10:00 UTC):
// grace/даунгрейды уже применены. Без env TELEGRAM_CLUB_CHAT_ID — пропуск с
// логом (мягкая деградация). Статистика { checked, kicked, invitesRevoked,
// errors } уходит в cron_log через logCronStart/logCronFinish.

export function startClubAuditCron(opts?: { isShuttingDown?: () => boolean }) {
  scheduleCronOnDispatcher('7 10 * * *', async () => {
    if (opts?.isShuttingDown?.()) return;
    if (!isClubConfigured()) {
      console.log('[Club] TELEGRAM_CLUB_CHAT_ID not set — access audit skipped');
      return;
    }
    const acquired = await acquireCronLock('club_access_audit');
    if (!acquired) return;
    const logId = await logCronStart('club_access_audit');
    try {
      const stats = await auditClubAccess();
      console.log('[Club] Access audit done:', JSON.stringify(stats));
      await logCronFinish(logId, stats.checked, stats.kicked, stats.invitesRevoked, stats.errors);
    } catch (err: any) {
      console.error('[Cron] Club access audit failed:', err.message);
      await logCronFinish(logId, 0, 0, 0, [err.message]);
    } finally {
      await releaseCronLock('club_access_audit');
    }
  }, { name: 'club-access-audit', isShuttingDown: opts?.isShuttingDown });
  console.log('[Cron] Club access audit scheduled daily at 10:07 UTC');
}

// ═══════════════════════════════════════════════════════════════════════════
// ТЗ-256, задача 3 — Proactive engine (проактивный поиск новостей по тегам)
// ═══════════════════════════════════════════════════════════════════════════
// Каждые 30 минут под рубильником PROACTIVE_ENABLED (по умолчанию выключен).
// Общий cron-лок 'proactive-engine' разделяется с ручным запуском из админки.

export function startProactiveCron(opts?: { isShuttingDown?: () => boolean }) {
  if (process.env.PROACTIVE_ENABLED !== 'true') {
    console.log('[Cron] Proactive engine disabled (PROACTIVE_ENABLED != true) — cron not scheduled');
    return;
  }
  scheduleCronOnDispatcher('*/30 * * * *', async () => {
    if (opts?.isShuttingDown?.()) return;
    const { runProactiveCycle } = await import('./proactiveEngine');
    const acquired = await acquireCronLock('proactive-engine');
    if (!acquired) return;
    try {
      await runProactiveCycle();
    } catch (err: any) {
      console.error('[Cron] Proactive cycle failed:', err.message);
    } finally {
      await releaseCronLock('proactive-engine');
    }
  }, { name: 'proactive-engine', isShuttingDown: opts?.isShuttingDown });
  console.log('[Cron] Proactive engine scheduled every 30 minutes');
}
