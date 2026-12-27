/**
 * =============================================================================
 * PULSE — RSS parsing helpers (ТЗ-184, 2026-12-28)
 * =============================================================================
 *
 * Чистые функции парсинга RSS/Atom, вынесенные из services/rssFetcher.ts
 * (ТЗ-184 §5.1: parseRSS/stripHtml/normalizePubDate/getAgentForUrl —
 * единый экземпляр, re-export из rssFetcher для обратной совместимости).
 * Поведение новостного флоу не меняется: rssFetcher использует эти же
 * функции через импорт.
 */

import http from 'http';
import https from 'https';
import { RssSource } from '../services/rssSources';

// ═══════════════════════════════════════════════════════════════════════════
// HTTP Keep-Alive Agent — reuse TCP connections across RSS fetches
// 36 sources → 1-2 TCP connections instead of 36 handshakes
// ═══════════════════════════════════════════════════════════════════════════
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 10 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 10 });

export function getAgentForUrl(url: string): http.Agent | https.Agent | undefined {
  if (url.startsWith('https:')) return httpsAgent;
  if (url.startsWith('http:')) return httpAgent;
  return undefined;
}

export interface ParsedArticle {
  title: string;
  summary: string;
  title_ru?: string;
  summary_ru?: string;
  url: string;
  publishedAt: Date;
  source: string;
  sourceId: string;
  lang: 'ru' | 'en';
}

// Normalize pubDate to UTC regardless of server timezone
// RSS sources may have: explicit offset (+0300), GMT, ISO 8601 (Z/+00:00), or no timezone
export function normalizePubDate(pubDate: string, sourceLang: 'ru' | 'en'): Date {
  const str = pubDate.trim();

  // ISO 8601 with Z: 2026-05-29T22:25:25Z — JavaScript parses correctly as UTC
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[Zz]$/.test(str)) {
    return new Date(str);
  }

  // ISO 8601 with offset: 2026-05-29T22:25:25+03:00 — JavaScript parses correctly
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/.test(str)) {
    return new Date(str);
  }

  // Already has timezone offset (+0300, GMT, UTC) — JavaScript parses correctly
  if (/[+-]\d{4}|\bGMT\b|\bUTC\b/i.test(str)) {
    return new Date(str);
  }

  // ISO format without timezone: 2026-05-29T22:25:25
  // Assume Moscow +0300 for RU sources, UTC for EN sources
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(str)) {
    const offset = sourceLang === 'ru' ? '+03:00' : '+00:00';
    return new Date(str + offset);
  }

  // RSS standard format without timezone: Fri, 29 May 2026 22:25:25
  if (/^\w{3},\s+\d{1,2}\s+\w{3}\s+\d{4}/.test(str)) {
    const offset = sourceLang === 'ru' ? ' +0300' : ' +0000';
    return new Date(str + offset);
  }

  // Fallback — try native parse (may depend on server timezone!)
  const fallback = new Date(str);
  if (!isNaN(fallback.getTime())) return fallback;

  // Ultimate fallback: now (so article isn't lost)
  console.warn(`[RSS] Unparseable date "${str.slice(0, 50)}", using now`);
  return new Date();
}

export function parseRSS(xml: string, source: RssSource): ParsedArticle[] {
  const articles: ParsedArticle[] = [];

  // Detect Atom vs RSS 2.0
  const isAtom = xml.includes('<feed') && xml.includes('<entry');
  const items = isAtom
    ? (xml.match(/<entry>[\s\S]*?<\/entry>/g) || [])
    : (xml.match(/<item>[\s\S]*?<\/item>/g) || []);

  for (const item of items.slice(0, 20)) {
    let title: string;
    let description: string;
    let link: string;
    let pubDate: string;

    if (isAtom) {
      // Atom format
      title = extractTag(item, 'title');
      description = extractTag(item, 'summary') || extractTag(item, 'content');
      link = extractTag(item, 'id');  // Atom uses <id> for URL
      if (!link || !link.startsWith('http')) {
        // Try to find href in <link>
        const linkMatch = item.match(/<link[^>]*href="([^"]*)"[^>]*\/?>/i);
        link = linkMatch ? linkMatch[1] : '';
      }
      pubDate = extractTag(item, 'updated') || extractTag(item, 'published');
    } else {
      // RSS 2.0 format
      title = extractTag(item, 'title');
      description = extractTag(item, 'description');
      link = extractTag(item, 'link');
      // RSS 2.0 — fallback for self-closing <link href="..."/>
      if (!link || !link.startsWith('http')) {
        const linkMatch = item.match(/<link[^>]*href="([^"]*)"[^>]*\/?>/i);
        link = linkMatch ? linkMatch[1] : '';
      }
      pubDate = extractTag(item, 'pubDate');
    }

    if (!title) continue;

    articles.push({
      title: stripHtml(title),
      summary: stripHtml(description || title),
      url: link || '',
      publishedAt: pubDate ? normalizePubDate(pubDate, source.lang) : new Date(),
      source: source.name,
      sourceId: source.id,
      lang: source.lang,
    });
  }

  return articles;
}

export function extractTag(xml: string, tag: string): string {
  // Try plain tag first: <title>Foo</title>
  const plainMatch = xml.match(new RegExp(`<${tag}>([^<]*)</${tag}>`, 'i'));
  if (plainMatch) return plainMatch[1].trim();

  // Try CDATA: <title><![CDATA[Foo]]></title>
  const cdataMatch = xml.match(new RegExp(`<${tag}>\\s*<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>\\s*</${tag}>`, 'i'));
  if (cdataMatch) return cdataMatch[1].trim();

  // Try with namespace: <dc:title>Foo</dc:title>
  const nsMatch = xml.match(new RegExp(`<[^:]*?:${tag}>([^<]*)</[^:]*?:${tag}>`, 'i'));
  if (nsMatch) return nsMatch[1].trim();

  return '';
}

export function stripHtml(html: string): string {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&nbsp;/g, ' ');
}
