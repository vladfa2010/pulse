-- ТЗ-259: «Детальнее» — ИИ-слой раскрытия выделенного фрагмента урока.
-- Материал — ОБЩИЙ слой курса: привязка к уроку + фрагменту, не к юзеру.
-- Дедуп по нормализованному тексту (нижний регистр, \s+ → один пробел, trim)
-- в рамках урока: UNIQUE (lesson_id, fragment_hash).
-- Идемпотентна: CREATE TABLE IF NOT EXISTS + CREATE INDEX IF NOT EXISTS.
-- PG-диалект (UUID-паттерн lms-линейки, uuid-ossp из lms_v1);
-- SQLite-копия — db-sqlite.ts (JSON-паттерн как lesson_todo_lists).

CREATE TABLE IF NOT EXISTS lesson_expansions (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  lesson_id UUID NOT NULL REFERENCES course_lessons(id) ON DELETE CASCADE,
  -- нормализованный текст фрагмента (нижний регистр, схлопнутые пробелы, trim)
  fragment_hash TEXT NOT NULL,
  -- W3C TextQuoteSelector-якоря — по образцу lesson_highlights (ТЗ-237)
  exact_text TEXT NOT NULL,
  prefix VARCHAR(64),
  suffix VARCHAR(64),
  pos_hint INTEGER,
  title TEXT NOT NULL DEFAULT '',
  body_md TEXT NOT NULL DEFAULT '',
  -- generating | ready | failed | hidden
  status TEXT NOT NULL DEFAULT 'generating',
  -- [{url, title, verdict: supports|refutes|unclear}]
  factcheck_refs JSONB NOT NULL DEFAULT '[]',
  -- verified | partial | failed | null
  factcheck_status TEXT,
  requested_by UUID NOT NULL REFERENCES users(id),
  requests_count INTEGER NOT NULL DEFAULT 1,
  opens_count INTEGER NOT NULL DEFAULT 0,
  edited_by UUID,
  edited_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  failed_at TIMESTAMPTZ,
  -- soft-delete для hidden; каскад из редактора урока — hard delete (решение 7)
  deleted_at TIMESTAMPTZ,
  UNIQUE (lesson_id, fragment_hash)
);
CREATE INDEX IF NOT EXISTS idx_expansions_lesson_status ON lesson_expansions(lesson_id, status);

-- Жалобы на материалы. UNIQUE (expansion_id, user_id) — «один раз на материал
-- на юзера» декларативно (ревью ТЗ-259: без него дыра спама и гонка).
CREATE TABLE IF NOT EXISTS expansion_reports (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  expansion_id UUID NOT NULL REFERENCES lesson_expansions(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (expansion_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_expansion_reports_expansion ON expansion_reports(expansion_id);
