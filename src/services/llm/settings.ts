/**
 * =============================================================================
 * PULSE — LLM-провайдер: рантайм-настройки (ТЗ-217, D2)
 * =============================================================================
 *
 * Key-value таблица `_llm_settings` (паттерн education/settings.ts, ТЗ-172):
 * значения в БД, не в env — меняются из админки без редеплоя.
 * Чтение с in-memory кэшем 30 с. Lazy CREATE IF NOT EXISTS.
 *
 * Ключи:
 *   provider ('kimi' по умолчанию) — id активного LLM-адаптера из реестра.
 *   factcheck_deepseek_search ('false' по умолчанию) — движок deepseek в
 *   multi-engine поиске фактчека (D3: сначала ручной A/B).
 */
import { query } from '../../config/db';

const USE_SQLITE = process.env.USE_SQLITE === 'true';
const CACHE_TTL_MS = 30_000;

const cache = new Map<string, { value: string; at: number }>();

async function ensureTable(): Promise<void> {
  await query(`CREATE TABLE IF NOT EXISTS _llm_settings (
    key TEXT PRIMARY KEY,
    value TEXT
  )`);
}

async function readKey(key: string, defaultValue: string): Promise<string> {
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;

  await ensureTable();
  const r = await query(`SELECT value FROM _llm_settings WHERE key = $1`, [key]);
  if (r.rows.length === 0) {
    if (USE_SQLITE) {
      await query(`INSERT OR IGNORE INTO _llm_settings (key, value) VALUES (?, ?)`, [key, defaultValue]);
    } else {
      await query(
        `INSERT INTO _llm_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`,
        [key, defaultValue],
      );
    }
    cache.set(key, { value: defaultValue, at: Date.now() });
    return defaultValue;
  }
  const value = String(r.rows[0].value);
  cache.set(key, { value, at: Date.now() });
  return value;
}

async function writeKey(key: string, value: string): Promise<void> {
  await ensureTable();
  if (USE_SQLITE) {
    await query(`INSERT OR REPLACE INTO _llm_settings (key, value) VALUES (?, ?)`, [key, value]);
  } else {
    await query(
      `INSERT INTO _llm_settings (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = $2`,
      [key, value],
    );
  }
  cache.delete(key);
}

/** id активного LLM-провайдера (fail-closed на 'kimi' — валидация в registry). */
export async function getActiveProviderId(): Promise<string> {
  return readKey('provider', 'kimi');
}

/** Установить активного провайдера (валидация id — в вызывающем route). */
export async function setActiveProvider(id: string): Promise<void> {
  await writeKey('provider', id);
}

/** Движок deepseek в multi-engine поиске фактчека (D3). */
export async function isFactCheckDeepSeekSearch(): Promise<boolean> {
  const v = await readKey('factcheck_deepseek_search', 'false');
  return v === 'true';
}

export async function setFactCheckDeepSeekSearch(enabled: boolean): Promise<void> {
  await writeKey('factcheck_deepseek_search', String(enabled));
}
