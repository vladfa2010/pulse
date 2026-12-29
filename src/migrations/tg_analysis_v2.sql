-- ═══════════════════════════════════════════════════════════════════════════
-- ТЗ-185 (ФИНАЛ) — Классификация TG-постов: тип, сентимент, темы (эпик ТЗ-182)
-- LLM-слой поверх immutable-архива tg_posts (ТЗ-184). PostgreSQL-диалект.
-- Идемпотентна (IF NOT EXISTS). SQLite-зеркало: блок CREATE TABLE в
-- src/config/db-sqlite.ts (initSQLiteSchema); boot-apply обеих диалектов —
-- стартовый массив миграций src/index.ts.
--
-- Маркер необработанности — ОТСУТСТВИЕ записи в tg_post_analysis (аналог
-- sentiment_source IS NULL у новостей). Посты с llm_error IS NOT NULL и
-- llm_attempts < 3 — retryable: следующий тик повторяет LLM-вызов;
-- llm_attempts >= 3 — fail-closed terminal (noise + llm_error), видны в
-- админке для ручной переобработки (удаление строки = повторный прогон).
-- ═══════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS tg_post_analysis (
  post_id           UUID PRIMARY KEY REFERENCES tg_posts(id) ON DELETE CASCADE,
  post_type         TEXT NOT NULL CHECK (post_type IN
                      ('forecast','forecast_conditional','trade','review','opinion','news','noise')),
  sentiment         TEXT NOT NULL CHECK (sentiment IN ('positive','negative','neutral')),
  sentiment_score   SMALLINT NOT NULL DEFAULT 0,    -- шкала -5..+5 как у новостей (smartTagMatcher.ts)
  topics            TEXT[] NOT NULL DEFAULT '{}',
  tickers_mentioned TEXT[] NOT NULL DEFAULT '{}',   -- грубая разметка; нормализация — ТЗ-186
  llm_model         TEXT NOT NULL,
  llm_attempts      INTEGER NOT NULL DEFAULT 0,
  llm_error         TEXT,
  analyzed_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_tg_analysis_type ON tg_post_analysis(post_type);
CREATE INDEX IF NOT EXISTS idx_tg_analysis_sentiment ON tg_post_analysis(sentiment);
