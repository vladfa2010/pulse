-- ТЗ-243: источник duration_min у урока (0 = авто, 1 = ручное).
ALTER TABLE course_lessons ADD COLUMN IF NOT EXISTS duration_manual INTEGER NOT NULL DEFAULT 0;
