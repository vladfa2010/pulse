-- ТЗ-269: per-admin метки просмотра заказанных материалов «Детальнее».
-- Идемпотентна; применяется через POST /migrate-lms-expansions?secret=KEY.
-- ON DELETE CASCADE: hard delete материала (adminEducation.ts) чистит метки.

CREATE TABLE IF NOT EXISTS expansion_admin_seen (
  expansion_id UUID NOT NULL REFERENCES lesson_expansions(id) ON DELETE CASCADE,
  admin_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  seen_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (expansion_id, admin_id)
);

CREATE INDEX IF NOT EXISTS idx_expansion_admin_seen_admin ON expansion_admin_seen(admin_id);
