-- ═══════════════════════════════════════════════════════════════════════════
-- ТЗ-185→контур «Мнения» — LLM-классификация постов контура «Мнения»
-- (эпик ТЗ-182, этап 3; БД pulse_opinions, ТЗ-294). PostgreSQL-диалект.
-- Зеркало tg_post_analysis (ТЗ-185) на таблицах opinion_channels/opinion_posts.
-- Идемпотентна (IF NOT EXISTS). SQLite-зеркало: initSQLiteOpinionsSchema() в
-- src/config/db-sqlite-opinions.ts; boot-apply — блок «ТЗ-294 M3» в src/index.ts.
--
-- Маркер необработанности — ОТСУТСТВИЕ записи (аналог sentiment_source IS NULL
-- у новостей). llm_error IS NOT NULL AND llm_attempts < 3 — retryable: следующий
-- тик повторяет LLM-вызов; llm_attempts >= 3 — fail-closed terminal (noise +
-- llm_error), видны в админке для ручной переобработки (удаление строки =
-- повторный прогон). Таксономия — 8 типов (forecast, forecast_conditional,
-- trade, idea, review, opinion, news, noise), промпт TG_CLASSIFY_PROMPT общий
-- с новостным контуром (src/services/tgPostProcessor.ts, go/no-go пройден).
-- ═══════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS opinion_post_analysis (
  post_id           UUID PRIMARY KEY REFERENCES opinion_posts(id) ON DELETE CASCADE,
  post_type         TEXT NOT NULL CHECK (post_type IN
                      ('forecast','forecast_conditional','trade','idea','review','opinion','news','noise')),
  sentiment         TEXT NOT NULL CHECK (sentiment IN ('positive','negative','neutral')),
  sentiment_score   SMALLINT NOT NULL DEFAULT 0,    -- шкала -5..+5 как у новостей
  topics            TEXT[] NOT NULL DEFAULT '{}',
  tickers_mentioned TEXT[] NOT NULL DEFAULT '{}',   -- грубая разметка; нормализация — ТЗ-186
  llm_model         TEXT NOT NULL,
  llm_attempts      INTEGER NOT NULL DEFAULT 0,
  llm_error         TEXT,
  analyzed_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_op_analysis_type ON opinion_post_analysis(post_type);
CREATE INDEX IF NOT EXISTS idx_op_analysis_sentiment ON opinion_post_analysis(sentiment);
