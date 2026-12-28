-- ═══════════════════════════════════════════════════════════════════════════
-- ТЗ-294 — Параллельный сборщик «Мнения» (брокеры + инфлюенсеры): отдельная БД
-- pulse_opinions (эпик ТЗ-182, этап 2). PostgreSQL-диалект. Идемпотентна
-- (IF NOT EXISTS). Boot-apply через oquery сразу после подключения poolOpinions
-- (M3). SQLite-зеркало — src/config/db-sqlite-opinions.ts (M4).
--
-- Изоляция: никаких FK/записей в таблицы основной БД (news/tg_posts);
-- added_by — UUID БЕЗ FK осознанно: users живёт в основной БД, FK между
-- базами невозможен (v1.2, правка тимлида).
-- ═══════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS opinion_channels (
  id           UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  rss_url      TEXT NOT NULL UNIQUE,             -- RSS-фид tgparsere (брокерская аналитика / инфлюенсеры)
  title        TEXT NOT NULL,
  username     TEXT,                             -- @username TG-канала, если известен (для permalink)
  author_type  TEXT NOT NULL CHECK (author_type IN ('broker','influencer','company','blogger','gov')),
  source_type  TEXT NOT NULL DEFAULT 'rss' CHECK (source_type IN ('rss','mtproto')),  -- mtproto — задел, не удалять
  is_active    BOOLEAN NOT NULL DEFAULT TRUE,
  last_fetch_at TIMESTAMPTZ,
  last_post_at  TIMESTAMPTZ,                     -- индикатор молчания
  last_error    TEXT,
  error_streak  INT NOT NULL DEFAULT 0,          -- персистентный стрик ошибок фида (предупреждение ≥3)
  added_by     UUID,                             -- БЕЗ REFERENCES users(id): users в основной БД, FK между БД невозможен
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS opinion_posts (
  id           UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  channel_id   UUID NOT NULL REFERENCES opinion_channels(id),
  external_id  TEXT,                             -- guid фида или message_id из t.me-ссылки
  content_hash TEXT NOT NULL,                    -- MD5(normalized text) — fallback-дедуп и детект правок
  text         TEXT NOT NULL,                    -- ПЕРВАЯ версия, никогда не UPDATE (immutable-архив, ТЗ-182 §4.7)
  edited_text  TEXT,                             -- если фид показал изменение — сюда, оригинал не трогаем
  edit_detected_at TIMESTAMPTZ,
  posted_at    TIMESTAMPTZ NOT NULL,
  fetched_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  permalink    TEXT,                             -- t.me/<канал>/<id>, если извлекается из фида; иначе NULL (не синтезировать)
  UNIQUE(channel_id, external_id),               -- работает при стабильном guid
  UNIQUE(channel_id, content_hash)               -- работает всегда
);
CREATE INDEX IF NOT EXISTS idx_op_posts_channel_date ON opinion_posts(channel_id, posted_at DESC);
CREATE INDEX IF NOT EXISTS idx_op_posts_posted_at ON opinion_posts(posted_at DESC);
