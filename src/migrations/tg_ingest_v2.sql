-- ═══════════════════════════════════════════════════════════════════════════
-- ТЗ-184 — Инжест TG-каналов через RSS (tgparsere) + immutable-архив
-- (эпик ТЗ-182, этап 1). PostgreSQL-диалект. Идемпотентна (IF NOT EXISTS).
-- SQLite-зеркало: блок CREATE TABLE в src/config/db-sqlite.ts (initSQLiteSchema).
-- ═══════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS tg_channels (
  id           UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  rss_url      TEXT NOT NULL UNIQUE,             -- RSS-фид tgparsere
  title        TEXT NOT NULL,
  username     TEXT,                             -- @username TG-канала, если известен (для permalink)
  author_type  TEXT NOT NULL CHECK (author_type IN ('broker','company','blogger','gov')),
  source_type  TEXT NOT NULL DEFAULT 'rss' CHECK (source_type IN ('rss','mtproto')),  -- mtproto — задел, не удалять
  is_active    BOOLEAN NOT NULL DEFAULT TRUE,
  last_fetch_at TIMESTAMPTZ,
  last_post_at  TIMESTAMPTZ,                     -- индикатор молчания
  last_error    TEXT,
  added_by     UUID REFERENCES users(id),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tg_posts (
  id           UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  channel_id   UUID NOT NULL REFERENCES tg_channels(id),
  external_id  TEXT,                             -- guid фида или message_id из t.me-ссылки
  content_hash TEXT NOT NULL,                    -- MD5(normalized text) — fallback-дедуп и детект правок
  text         TEXT NOT NULL,                    -- ПЕРВАЯ версия, никогда не UPDATE
  edited_text  TEXT,                             -- если фид показал изменение — сюда, оригинал не трогаем
  edit_detected_at TIMESTAMPTZ,
  posted_at    TIMESTAMPTZ NOT NULL,
  fetched_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  permalink    TEXT,                             -- t.me/<канал>/<id>, если извлекается из фида; иначе NULL (не синтезировать)
  UNIQUE(channel_id, external_id),               -- работает при стабильном guid
  UNIQUE(channel_id, content_hash)               -- работает всегда
);
CREATE INDEX IF NOT EXISTS idx_tg_posts_channel_date ON tg_posts(channel_id, posted_at DESC);
CREATE INDEX IF NOT EXISTS idx_tg_posts_posted_at ON tg_posts(posted_at DESC);  -- глобальная лента (ТЗ-188)

-- Бэкпорт ТЗ-294 v1.2: персистентный error_streak вместо in-memory Map.
-- Идемпотентно; SQLite-шим runMigration дедупит по PRAGMA table_info.
ALTER TABLE tg_channels ADD COLUMN IF NOT EXISTS error_streak INT NOT NULL DEFAULT 0;
