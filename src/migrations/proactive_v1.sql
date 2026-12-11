-- ТЗ-256 v12: Proactive engine (проактивный поиск новостей по тегам)
-- Применение: POST /migrate-proactive?secret=KEY (идемпотентно).
-- CREATE INDEX CONCURRENTLY выполняется в автокоммите pool.query (без BEGIN),
-- чтобы не блокировать запись в news со стороны NewsSourceManager/NewsProcessor.

ALTER TABLE user_defined_tags
  ADD COLUMN IF NOT EXISTS proactive_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS proactive_prompt TEXT,
  ADD COLUMN IF NOT EXISTS proactive_rss TEXT,
  ADD COLUMN IF NOT EXISTS proactive_last_run_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS proactive_last_found_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS proactive_log (
  id           UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  run_id       UUID NOT NULL,
  tag_id       VARCHAR(50) NOT NULL,
  provider     VARCHAR(20) NOT NULL,
  query        TEXT,
  found_url    TEXT,
  found_title  TEXT,
  decision     VARCHAR(30) NOT NULL,
  score        INTEGER,
  news_id      UUID,
  error        TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_proactive_log_tag ON proactive_log(tag_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_proactive_log_run ON proactive_log(run_id);
CREATE INDEX IF NOT EXISTS idx_proactive_log_created ON proactive_log(created_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_news_url_normalized ON news(url_normalized);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_news_proactive_published ON news(published_at DESC) WHERE source = 'proactive';
