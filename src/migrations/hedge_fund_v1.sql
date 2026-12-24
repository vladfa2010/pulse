-- ============================================================
-- Migration: ТЗ-280 — фича-флаг ai_fund (терминал «ИИ хедж-фонд»)
-- Доступ: только тарифы premium и club (решение владельца 2026-12-21).
-- Для существующих баз строки также догоняются boot-списком src/index.ts
-- (features_registry_ai_fund, subscription_plans_ai_fund) — этот файл
-- источник истины для свежих установок.
-- ============================================================

INSERT INTO features_registry (id, label, description)
VALUES ('ai_fund', 'ИИ хедж-фонд', 'Доступ к терминалу ИИ хедж-фонда')
ON CONFLICT (id) DO NOTHING;

UPDATE subscription_plans
SET features = features || '{"ai_fund": true}'::jsonb
WHERE id IN ('premium', 'club');
