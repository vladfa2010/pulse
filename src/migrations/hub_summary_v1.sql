-- ═══════════════════════════════════════════════════════════════════════════
-- ТЗ-188 (ФИНАЛ) — Саммари дня «что в фокусе» для ленты экспертов (хаб)
-- (эпик ТЗ-182, этап 3). PostgreSQL-диалект. Идемпотентна (IF NOT EXISTS).
-- SQLite-зеркало: блок CREATE TABLE в src/config/db-sqlite.ts
-- (initSQLiteSchema, JSONB→TEXT); boot-apply — стартовый массив миграций
-- src/index.ts (основная БД — query-фасад, НЕ pulse_opinions).
--
-- Upsert по date: повторный тик/пересборка перезаписывают (поздние посты
-- дня попадают). Правовая рамка (ТЗ-182 §8): в payload — только выжимки и
-- permalink'ы; полного текста постов нет.
-- ═══════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS hub_daily_summary (
  date         DATE PRIMARY KEY,
  payload      JSONB NOT NULL,        -- структура: topics/sentiment_split/focus_today/forecasts_mentioned/truncated_count; SQLite — JSON-строка
  posts_count  INTEGER NOT NULL,
  model        TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
