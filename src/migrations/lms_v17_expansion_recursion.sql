-- ТЗ-264: «Детальнее» — рекурсия. Под-материалы (глубина 2) и выделения
-- внутри материалов. Идемпотентность — через эндпоинт /migrate-lms-expansions
-- (глотает already exists; ADD CONSTRAINT без IF NOT EXISTS — повтор напрямую
-- через psql упадёт).
-- Порядок важен: бэкфилл dedup_key/depth ДО замены UNIQUE, иначе старый
-- ключ UNIQUE(lesson_id, fragment_hash) физически запретит одинаковый
-- фрагмент в двух материалах одного урока (критерий 2 ТЗ-264).

-- lesson_expansions: дерево
ALTER TABLE lesson_expansions ADD COLUMN IF NOT EXISTS parent_expansion_id UUID REFERENCES lesson_expansions(id) ON DELETE CASCADE;
ALTER TABLE lesson_expansions ADD COLUMN IF NOT EXISTS depth INTEGER NOT NULL DEFAULT 1;
ALTER TABLE lesson_expansions ADD COLUMN IF NOT EXISTS dedup_key TEXT;

-- бэкфилл существующих корней
UPDATE lesson_expansions SET depth = 1 WHERE depth IS NULL;
UPDATE lesson_expansions SET dedup_key = 'L:' || lesson_id WHERE dedup_key IS NULL;

-- дети живут без lesson_id (корни держат lesson_id; удаление урока каскадит
-- корни, дети — по parent_expansion_id, выделения — по expansion_id)
ALTER TABLE lesson_expansions ALTER COLUMN lesson_id DROP NOT NULL;

-- замена дедуп-ключа: дроп старого, добавление нового
ALTER TABLE lesson_expansions DROP CONSTRAINT IF EXISTS lesson_expansions_lesson_id_fragment_hash_key;
ALTER TABLE lesson_expansions ADD CONSTRAINT lesson_expansions_dedup_key UNIQUE (dedup_key, fragment_hash);
CREATE INDEX IF NOT EXISTS idx_expansions_parent ON lesson_expansions(parent_expansion_id);
CREATE INDEX IF NOT EXISTS idx_expansions_lesson_status ON lesson_expansions(lesson_id, status);

-- lesson_highlights: выделения и в материалах
ALTER TABLE lesson_highlights ADD COLUMN IF NOT EXISTS expansion_id UUID REFERENCES lesson_expansions(id) ON DELETE CASCADE;
ALTER TABLE lesson_highlights ALTER COLUMN lesson_id DROP NOT NULL;
CREATE INDEX IF NOT EXISTS idx_highlights_expansion ON lesson_highlights(expansion_id);
