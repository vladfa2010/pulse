/**
 * =============================================================================
 * PULSE — Настройки Proactive engine (ТЗ-256, задача 4.4)
 * =============================================================================
 *
 * Механика повторяет llm/settings.ts (ТЗ-217, D2): KV `_llm_settings` с префиксом
 * `proactive.`, lazy CREATE, кэш 30 с, env — только дефолты. llm/settings.ts
 * не импортируется и не изменяется.
 */
import { query, pool } from '../config/db';

const USE_SQLITE = process.env.USE_SQLITE === 'true';
const CACHE_TTL_MS = 30_000;
const PREFIX = 'proactive.';

export const PROACTIVE_SETTING_KEYS = [
  'tags_per_run',
  'interval_min',
  'score_threshold',
  'blocked_domains',
  'query_template',
  'results_per_query',
  'max_result_age_days',
] as const;

export type ProactiveSettingKey = typeof PROACTIVE_SETTING_KEYS[number];

export interface ProactiveSettings {
  tagsPerRun: number;
  intervalMin: number;
  scoreThreshold: number;
  blockedDomains: string[];
  queryTemplate: string;
  resultsPerQuery: number;
  maxResultAgeDays: number;
}

export type ProactiveSettingsPatch = Partial<Record<ProactiveSettingKey, unknown>>;

export class ProactiveValidationError extends Error {
  field: string;
  constructor(field: string, message: string) {
    super(message);
    this.name = 'ProactiveValidationError';
    this.field = field;
  }
}

const DEFAULT_BLOCKED_DOMAINS = 'youtube.com,tiktok.com,facebook.com,instagram.com,x.com,twitter.com';
const DEFAULT_QUERY_TEMPLATE = '{tag_name} {synonyms} {prompt}';
const ALLOWED_PLACEHOLDERS = new Set(['{tag_name}', '{ticker}', '{synonyms}', '{prompt}']);
const DOMAIN_RE = /^[a-z0-9.-]+\.[a-z]{2,}$/;

const cache = new Map<string, { value: string; at: number }>();
const versions = new Map<string, number>();

async function ensureTable(): Promise<void> {
  await query(`CREATE TABLE IF NOT EXISTS _llm_settings (
    key TEXT PRIMARY KEY,
    value TEXT
  )`);
}

async function readKey(key: string, defaultValue: string): Promise<string> {
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;

  const versionAtStart = versions.get(key) ?? 0;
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
    if ((versions.get(key) ?? 0) === versionAtStart) {
      cache.set(key, { value: defaultValue, at: Date.now() });
    }
    return defaultValue;
  }
  const value = String(r.rows[0].value);
  if ((versions.get(key) ?? 0) === versionAtStart) {
    cache.set(key, { value, at: Date.now() });
  }
  return value;
}

async function writeKey(key: string, value: string): Promise<void> {
  versions.set(key, (versions.get(key) ?? 0) + 1);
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

function parseIntInRange(raw: unknown, field: ProactiveSettingKey, min: number, max: number): number {
  const n = typeof raw === 'number' ? raw : (typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ProactiveValidationError(field, `${field}: целое число от ${min} до ${max}`);
  }
  return n;
}

function parseBlockedDomains(raw: unknown): string[] {
  if (typeof raw !== 'string') {
    throw new ProactiveValidationError('blocked_domains', 'blocked_domains: строка доменов через запятую');
  }
  const list = raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const deduped = [...new Set(list)];
  if (deduped.length > 20) {
    throw new ProactiveValidationError('blocked_domains', 'blocked_domains: не более 20 доменов');
  }
  for (const d of deduped) {
    if (!DOMAIN_RE.test(d)) {
      throw new ProactiveValidationError('blocked_domains', `blocked_domains: невалидный домен «${d}»`);
    }
  }
  return deduped;
}

function parseQueryTemplate(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new ProactiveValidationError('query_template', 'query_template: строка');
  }
  const tpl = raw.trim();
  if (tpl.length < 1 || tpl.length > 300) {
    throw new ProactiveValidationError('query_template', 'query_template: длина от 1 до 300 символов');
  }
  const placeholders = tpl.match(/\{[^}]*\}/g) || [];
  for (const ph of placeholders) {
    if (!ALLOWED_PLACEHOLDERS.has(ph)) {
      throw new ProactiveValidationError('query_template', `query_template: неизвестный плейсхолдер ${ph}`);
    }
  }
  if (!tpl.includes('{tag_name}') && !tpl.includes('{prompt}')) {
    throw new ProactiveValidationError('query_template', 'query_template: нужен {tag_name} или {prompt}');
  }
  return tpl;
}

function envInt(name: string, fallback: number, min: number, max: number): number {
  try {
    return parseIntInRange(process.env[name], 'tags_per_run', min, max);
  } catch {
    return fallback;
  }
}

function envBlockedDomains(): string {
  try {
    return parseBlockedDomains(process.env.PROACTIVE_BLOCKED_DOMAINS ?? DEFAULT_BLOCKED_DOMAINS).join(',');
  } catch {
    return DEFAULT_BLOCKED_DOMAINS;
  }
}

function envQueryTemplate(): string {
  try {
    return parseQueryTemplate(process.env.PROACTIVE_QUERY_TEMPLATE ?? DEFAULT_QUERY_TEMPLATE);
  } catch {
    return DEFAULT_QUERY_TEMPLATE;
  }
}

function validateField(key: ProactiveSettingKey, raw: unknown): string {
  switch (key) {
    case 'tags_per_run':
      return String(parseIntInRange(raw, key, 1, 50));
    case 'interval_min':
      return String(parseIntInRange(raw, key, 5, 10080));
    case 'score_threshold':
      return String(parseIntInRange(raw, key, 0, 100));
    case 'results_per_query':
      return String(parseIntInRange(raw, key, 1, 20));
    case 'max_result_age_days':
      return String(parseIntInRange(raw, key, 0, 90));
    case 'blocked_domains':
      return parseBlockedDomains(raw).join(',');
    case 'query_template':
      return parseQueryTemplate(raw);
  }
}

export async function getProactiveSettings(): Promise<ProactiveSettings> {
  const defaults: Record<ProactiveSettingKey, string> = {
    tags_per_run: String(envInt('PROACTIVE_TAGS_PER_RUN', 10, 1, 50)),
    interval_min: String(envInt('PROACTIVE_INTERVAL_MIN', 240, 5, 10080)),
    score_threshold: String(envInt('PROACTIVE_SCORE_THRESHOLD', 60, 0, 100)),
    blocked_domains: envBlockedDomains(),
    query_template: envQueryTemplate(),
    results_per_query: String(envInt('PROACTIVE_RESULTS_PER_QUERY', 10, 1, 20)),
    max_result_age_days: String(envInt('PROACTIVE_MAX_RESULT_AGE_DAYS', 7, 0, 90)),
  };

  const values = {} as Record<ProactiveSettingKey, string>;
  for (const key of PROACTIVE_SETTING_KEYS) {
    const raw = await readKey(PREFIX + key, defaults[key]);
    try {
      values[key] = validateField(key, raw);
    } catch {
      values[key] = defaults[key];
    }
  }

  return {
    tagsPerRun: Number(values.tags_per_run),
    intervalMin: Number(values.interval_min),
    scoreThreshold: Number(values.score_threshold),
    blockedDomains: values.blocked_domains ? values.blocked_domains.split(',') : [],
    queryTemplate: values.query_template,
    resultsPerQuery: Number(values.results_per_query),
    maxResultAgeDays: Number(values.max_result_age_days),
  };
}

export async function setProactiveSettings(patch: ProactiveSettingsPatch): Promise<ProactiveSettings> {
  const keys = Object.keys(patch) as ProactiveSettingKey[];
  for (const k of keys) {
    if (!PROACTIVE_SETTING_KEYS.includes(k)) {
      throw new ProactiveValidationError(k, `Неизвестная настройка: ${k}`);
    }
  }
  if (keys.length === 0) {
    throw new ProactiveValidationError('settings', 'Нет полей для обновления');
  }

  const validated = new Map<string, string>();
  for (const key of keys) {
    validated.set(PREFIX + key, validateField(key, patch[key]));
  }

  if (pool && !USE_SQLITE) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const [k, v] of validated) {
        versions.set(k, (versions.get(k) ?? 0) + 1);
        await client.query(
          `INSERT INTO _llm_settings (key, value) VALUES ($1, $2)
           ON CONFLICT (key) DO UPDATE SET value = $2`,
          [k, v],
        );
      }
      await client.query('COMMIT');
      for (const k of validated.keys()) cache.delete(k);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  } else {
    for (const [k, v] of validated) {
      await writeKey(k, v);
    }
  }

  return getProactiveSettings();
}
