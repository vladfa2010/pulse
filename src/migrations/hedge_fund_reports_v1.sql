-- ============================================================
-- Migration: ТЗ-284 — отчёты и сессии терминала «ИИ хедж-фонд»
-- Таблица hedge_fund_reports: одна строка на сессию (session_id UNIQUE),
-- жизненный цикл running → completed|failed (upsert из терминала).
-- Доступ: запись — только сервисный токен (учётка svc-hedge-fund, ТЗ-280 §5.5),
-- чтение — владелец (user_id). Продовая база догоняется boot-списком
-- src/index.ts (hedge_fund_reports*), этот файл — источник истины для свежих
-- установок (PostgreSQL-диалект).
-- ============================================================

CREATE TABLE IF NOT EXISTS hedge_fund_reports (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  session_id VARCHAR(64) NOT NULL UNIQUE,
  status VARCHAR(20) NOT NULL DEFAULT 'running',
  summary TEXT NOT NULL DEFAULT '',
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_hedge_fund_reports_user_created
  ON hedge_fund_reports (user_id, created_at DESC);
