/**
 * TZ-283 Задача 1 — маппинг тег → инструмент.
 *
 * Источник истины: user_defined_tags.enriched_data. Админ-редактор этих полей —
 * adminLegacy (jsonbFields symbol/mic/ticker/exchange). Резолв по образцу
 * buildInstrumentsForTags (marketPublic.ts): symbol в формате TICKER@MIC,
 * либо пара ticker+mic. Нет привязки → null (роуты отдают 404 no_instrument,
 * фронт блок графика не рендерит). Один тег — один инструмент.
 */

import { query } from '../config/db';

export interface TagInstrument {
  tag_id: string;
  tag_name: string;
  ticker: string;
  mic: string;
}

export function parseTagInstrument(enrichedData: any): { ticker: string; mic: string } | null {
  let data = enrichedData;
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch { data = {}; }
  }
  if (!data || typeof data !== 'object') return null;

  const symbol = data.symbol || null;
  const ticker = data.ticker || null;
  const mic = data.mic || null;

  if (symbol) {
    const parts = String(symbol).split('@');
    if (parts.length !== 2) return null;
    return { ticker: parts[0], mic: parts[1] };
  }
  if (ticker && mic) {
    return { ticker: String(ticker), mic: String(mic) };
  }
  return null;
}

export async function getTagInstrument(tagId: string): Promise<TagInstrument | null> {
  const res = await query(
    'SELECT tag_id, tag_name, enriched_data FROM user_defined_tags WHERE tag_id = $1',
    [tagId]
  );
  if (res.rows.length === 0) return null;
  const row = res.rows[0];
  const parsed = parseTagInstrument(row.enriched_data);
  if (!parsed) return null;
  return { tag_id: row.tag_id, tag_name: row.tag_name, ticker: parsed.ticker, mic: parsed.mic };
}

/** Все теги с привязанным инструментом (cron саммари недели). */
export async function getAllTagInstruments(): Promise<TagInstrument[]> {
  const res = await query(
    'SELECT tag_id, tag_name, enriched_data FROM user_defined_tags'
  );
  const out: TagInstrument[] = [];
  for (const row of res.rows) {
    const parsed = parseTagInstrument(row.enriched_data);
    if (parsed) out.push({ tag_id: row.tag_id, tag_name: row.tag_name, ticker: parsed.ticker, mic: parsed.mic });
  }
  return out;
}
