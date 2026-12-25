-- ============================================================
-- Migration: ТЗ-284 — фича-флаг l2monsters (монстры стакана)
-- Доступ: только тарифы premium и club (решение владельца).
-- Продовая база догоняется boot-списком src/index.ts
-- (features_registry_l2monsters, subscription_plans_l2monsters) —
-- этот файл источник истины для свежих установок.
-- ============================================================

INSERT INTO features_registry (id, label, description, integration_status)
VALUES ('l2monsters', 'Монстры стакана L2', 'Монстры стакана на странице «Где активность»', 'integrated')
ON CONFLICT (id) DO NOTHING;

UPDATE subscription_plans
SET features = features || '{"l2monsters":true}'::jsonb, updated_at = NOW()
WHERE id IN ('premium', 'club') AND features->>'l2monsters' IS NULL;
