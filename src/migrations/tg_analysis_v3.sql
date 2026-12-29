-- ТЗ-185 v2 (2026-12-29): таксономия расширена типом idea (8 типов) —
-- решение владельца после ручной разметки (go/no-go). CHECK-констрейнт
-- post_type пересоздаём идемпотентно (имя дефолтного констрейнта PG).
ALTER TABLE tg_post_analysis DROP CONSTRAINT IF EXISTS tg_post_analysis_post_type_check;
ALTER TABLE tg_post_analysis ADD CONSTRAINT tg_post_analysis_post_type_check
  CHECK (post_type IN ('forecast','forecast_conditional','trade','idea','review','opinion','news','noise'));
