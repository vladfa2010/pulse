-- ТЗ-251: TODO-лист «дела урока».
-- lesson_todo_lists: 0..1 блок дел на урок (админ задаёт).
-- user_todo_progress: прогресс студента по каждому делу.
-- Идемпотентна: CREATE TABLE IF NOT EXISTS + CREATE INDEX IF NOT EXISTS.
-- Два диалекта: PG (JSONB) и SQLite (TEXT JSON) — паттерн lesson_tests.

-- lesson_todo_lists: блок дел урока (0..1 на урок)
-- PG-диалект: id колонок UUID (курс лекций lms_v1.sql); SQLite-копия в
-- db-sqlite.ts — TEXT (динамическая типизация, FK не строгие).
CREATE TABLE IF NOT EXISTS lesson_todo_lists (
  id          TEXT PRIMARY KEY,
  lesson_id   UUID NOT NULL UNIQUE REFERENCES course_lessons(id) ON DELETE CASCADE,
  items       JSONB NOT NULL DEFAULT '[]',
  created_at  TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMP NOT NULL DEFAULT NOW()
);

-- user_todo_progress: прогресс студента по делам
-- item_id — строковый id дела внутри JSON items (не FK), user_id — UUID.
CREATE TABLE IF NOT EXISTS user_todo_progress (
  user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id       TEXT NOT NULL,
  done_at       TIMESTAMP DEFAULT NULL,
  snoozed_until TIMESTAMP DEFAULT NULL,
  muted_at      TIMESTAMP DEFAULT NULL,
  created_at    TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMP NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, item_id)
);

CREATE INDEX IF NOT EXISTS idx_user_todo_progress_user ON user_todo_progress(user_id);
