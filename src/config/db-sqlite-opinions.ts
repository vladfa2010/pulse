// ============================================================
// SQLite adapter (sql.js) для контура «Мнения» — ТЗ-294 M4.
// Отдельный файл БД (OPINIONS_SQLITE_FILE || './pulse_opinions.sqlite'),
// своё соединение/PRAGMA/saveDb — данные мнений не смешиваются с основным
// файлом даже в dev/CI. Копия адаптера db-sqlite.ts (рефакторинг в фабрику
// НЕ делался — риск регрессии основного контура, v1.2 M4).
// ============================================================
import initSqlJs from 'sql.js';
import fs from 'fs';

const DB_FILE = process.env.OPINIONS_SQLITE_FILE || './pulse_opinions.sqlite';

let db: any = null;

// Initialize SQLite database (opinions)
export async function initSQLiteOpinions(): Promise<void> {
  const SQL = await initSqlJs();

  if (fs.existsSync(DB_FILE)) {
    const filebuffer = fs.readFileSync(DB_FILE);
    db = new SQL.Database(filebuffer);
    console.log('[SQLite-Opinions] Loaded existing database:', DB_FILE);
  } else {
    db = new SQL.Database();
    console.log('[SQLite-Opinions] Created new database:', DB_FILE);
  }

  db.exec('PRAGMA foreign_keys = ON');

  process.on('exit', saveDbOpinions);
  process.on('SIGINT', () => { saveDbOpinions(); process.exit(0); });
  process.on('SIGTERM', () => { saveDbOpinions(); process.exit(0); });
}

// Save database to file
export function saveDbOpinions(): void {
  if (!db) return;
  const data = db.export();
  fs.writeFileSync(DB_FILE, Buffer.from(data));
  // db.export() сбрасывает PRAGMA foreign_keys (тот же факт, что в db-sqlite.ts)
  db.exec('PRAGMA foreign_keys = ON');
}

// Query helper — compatible with pg interface (конвертер скопирован из db-sqlite.ts)
export async function query(text: string, params?: any[]): Promise<{ rows: any[]; rowCount?: number }> {
  if (!db) throw new Error('SQLite-Opinions not initialized');

  // Convert PostgreSQL $1, $2 → SQLite ?1, ?2
  let sql = text;
  if (params) {
    for (let i = params.length; i >= 1; i--) {
      sql = sql.replace(new RegExp(`\\$${i}`, 'g'), `?${i}`);
    }
  }

  // Convert PostgreSQL-specific syntax
  sql = sql
    .replace(/UUID PRIMARY KEY DEFAULT uuid_generate_v4\(\)/g, 'TEXT PRIMARY KEY')
    .replace(/UUID REFERENCES/g, 'TEXT REFERENCES')
    .replace(/UUID/g, 'TEXT')
    .replace(/BOOLEAN/g, 'INTEGER')
    .replace(/TEXT\[\]/g, 'TEXT')
    .replace(/TIMESTAMP/g, 'TEXT')
    .replace(/DEFAULT NOW\(\)/g, "DEFAULT (datetime('now'))")
    .replace(/DEFAULT TRUE/g, 'DEFAULT 1')
    .replace(/DEFAULT FALSE/g, 'DEFAULT 0')
    .replace(/SERIAL/g, 'INTEGER')
    .replace(/::text\[\]/g, '')
    .replace(/::jsonb/g, '')
    .replace(/COALESCE\(/g, 'COALESCE(')
    .replace(/INTERVAL '/g, '')
    .replace(/' days'/g, " days")
    .replace(/' hours'/g, " hours")
    .replace(/NOW\(\) \+ /g, "datetime('now', '+")
    .replace(/NOW\(\) - INTERVAL '/g, "datetime('now', '-")
    .replace(/' \+ INTERVAL '/g, ", '")
    .replace(/CURRENT_TIMESTAMP \+ INTERVAL '/g, "datetime('now', '")
    .replace(/NOW\(\)/g, "datetime('now')")
    .replace(/\s*USING GIN\s*/g, ' ');

  const alterMatch = sql.match(/^\s*ALTER\s+TABLE\s+([\w"]+)\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+([\w"]+)\s+(.+?);?\s*$/i);
  if (alterMatch) {
    const tableName = alterMatch[1].replace(/"/g, '');
    const colName = alterMatch[2].replace(/"/g, '');
    const colInfo = db.exec(`PRAGMA table_info("${tableName}")`)[0];
    const existing = colInfo ? colInfo.values.map((v: any[]) => String(v[1])) : [];
    if (existing.includes(colName)) {
      return { rows: [], rowCount: 0 };
    }
    sql = `ALTER TABLE "${tableName}" ADD COLUMN "${colName}" ${alterMatch[3]}`;
  }

  // ON CONFLICT DO NOTHING → INSERT OR IGNORE
  if (/^\s*INSERT\b/i.test(sql) && /\bON CONFLICT\b/i.test(sql)) {
    sql = sql
      .replace(/\s*ON CONFLICT(\s*\([^)]*\))?\s*DO NOTHING\s*;?\s*$/i, '')
      .replace(/^\s*INSERT\b/i, 'INSERT OR IGNORE');
  }

  try {
    const isWrite = /^(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|BEGIN|COMMIT|ROLLBACK)/i.test(sql.trim());

    const flatParams: any[] = [];
    if (params) {
      for (const p of params) {
        if (Array.isArray(p)) {
          flatParams.push(JSON.stringify(p));
        } else if (typeof p === 'boolean') {
          flatParams.push(p ? 1 : 0);
        } else if (p instanceof Date) {
          flatParams.push(p.toISOString());
        } else {
          flatParams.push(p);
        }
      }
    }

    let result: any[] = [];

    let rowsModified = 0;
    const hasReturning = /\bRETURNING\b/i.test(sql);
    if (isWrite && !hasReturning) {
      db.run(sql, flatParams);
      rowsModified = db.getRowsModified();
    } else {
      const stmt = db.prepare(sql);
      stmt.bind(flatParams);
      while (stmt.step()) {
        result.push(stmt.getAsObject());
      }
      stmt.free();
    }

    if (isWrite && !/^(BEGIN|COMMIT|ROLLBACK)/i.test(sql.trim())) {
      saveDbOpinions();
    }

    return { rows: result, rowCount: isWrite ? rowsModified : 0 };
  } catch (err: any) {
    console.error('[SQLite-Opinions] Query ERROR:', err.message);
    console.error('[SQLite-Opinions] Failed SQL:', sql.trim().slice(0, 200));
    return { rows: [] };
  }
}

// Initialize schema for SQLite (зеркало src/migrations/opinions_v1.sql, M4):
// те же таблицы по паттерну ТЗ-184 — TEXT PK (id генерит бэкенд),
// BOOLEAN→INTEGER, NOW()→datetime('now'). error_streak из v1.2.
export async function initSQLiteOpinionsSchema(): Promise<void> {
  const schema = `
    CREATE TABLE IF NOT EXISTS opinion_channels (
      id TEXT PRIMARY KEY,
      rss_url TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      username TEXT,
      author_type TEXT NOT NULL CHECK (author_type IN ('broker','influencer','company','blogger','gov')),
      source_type TEXT NOT NULL DEFAULT 'rss' CHECK (source_type IN ('rss','mtproto')),
      is_active INTEGER NOT NULL DEFAULT 1,
      last_fetch_at TEXT,
      last_post_at TEXT,
      last_error TEXT,
      error_streak INTEGER NOT NULL DEFAULT 0,
      added_by TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS opinion_posts (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL REFERENCES opinion_channels(id),
      external_id TEXT,
      content_hash TEXT NOT NULL,
      text TEXT NOT NULL,
      edited_text TEXT,
      edit_detected_at TEXT,
      posted_at TEXT NOT NULL,
      fetched_at TEXT NOT NULL DEFAULT (datetime('now')),
      permalink TEXT,
      UNIQUE(channel_id, external_id),
      UNIQUE(channel_id, content_hash)
    );
    CREATE INDEX IF NOT EXISTS idx_op_posts_channel_date ON opinion_posts(channel_id, posted_at DESC);
    CREATE INDEX IF NOT EXISTS idx_op_posts_posted_at ON opinion_posts(posted_at DESC);

    -- ═══════════════════════════════════════════════════════════════════════
    -- ТЗ-185→контур «Мнения»: LLM-классификация постов (PG-зеркало:
    -- src/migrations/opinions_analysis_v1.sql). UUID→TEXT, TIMESTAMPTZ→TEXT
    -- datetime('now'), TEXT[]→JSON-строка (паритет с tg_post_analysis).
    -- ═══════════════════════════════════════════════════════════════════════
    CREATE TABLE IF NOT EXISTS opinion_post_analysis (
      post_id TEXT PRIMARY KEY REFERENCES opinion_posts(id) ON DELETE CASCADE,
      post_type TEXT NOT NULL CHECK (post_type IN
        ('forecast','forecast_conditional','trade','idea','review','opinion','news','noise')),
      sentiment TEXT NOT NULL CHECK (sentiment IN ('positive','negative','neutral')),
      sentiment_score INTEGER NOT NULL DEFAULT 0,  -- шкала -5..+5
      topics TEXT NOT NULL DEFAULT '[]',           -- JSON-строка (TEXT[] в PG)
      tickers_mentioned TEXT NOT NULL DEFAULT '[]',-- JSON-строка (TEXT[] в PG)
      llm_model TEXT NOT NULL,
      llm_attempts INTEGER NOT NULL DEFAULT 0,
      llm_error TEXT,
      analyzed_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_op_analysis_type ON opinion_post_analysis(post_type);
    CREATE INDEX IF NOT EXISTS idx_op_analysis_sentiment ON opinion_post_analysis(sentiment);
  `;

  const statements = schema.split(';').filter(s => s.trim());
  for (const stmt of statements) {
    db.run(stmt + ';');
  }

  saveDbOpinions();
  console.log('[SQLite-Opinions] Schema initialized');
}

export default { query, initSQLiteOpinions, initSQLiteOpinionsSchema, saveDbOpinions };
