-- Migration: ai_fund_usage — учёт прогонов «ИИ-фонд» на пользователя (ТЗ-293, Задача 1в)
-- Run manually: docker exec -i pulse-postgres psql -U pulse_user -d pulse < src/migrations/ai_fund_usage_v1.sql
--
-- Ключ DeepSeek серверный (владельца, panel_config.json движка), поэтому прогоны
-- квотируются: premium 3/день, club 5/день, pro 10/день (env-конфигурируемо,
-- код мидлвара — Задача 1в, отдельным ПР). День — по МСК.
-- Инкремент атомарный, по образцу:
--   INSERT INTO ai_fund_usage (user_id, day, runs) VALUES ($1, $2, 1)
--   ON CONFLICT (user_id, day) DO UPDATE SET runs = ai_fund_usage.runs + 1, updated_at = NOW();

CREATE TABLE IF NOT EXISTS ai_fund_usage (
    user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    day        DATE NOT NULL,
    runs       INT  NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, day)
);

CREATE INDEX IF NOT EXISTS idx_ai_fund_usage_day ON ai_fund_usage (day);
