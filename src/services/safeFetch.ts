/**
 * =============================================================================
 * PULSE — SSRF-безопасный HTTP-клиент для Proactive engine (ТЗ-256 v12, п. 2.3)
 * =============================================================================
 *
 * - Проверка схемы и blocked_domains ДО любых сетевых вызовов.
 * - Ручная обработка редиректов (каждый хоп проверяется заново).
 * - DNS-резолв с проверкой всех адресов + передача проверенного IP в сокет
 *   через кастомный lookup (исключает DNS-rebinding/TOCTOU между проверкой и
 *   подключением). IPv4-mapped IPv6 (::ffff:127.0.0.1) проверяется как IPv4.
 * - Для проверки доступности тело не скачивается (res.destroy() после заголовков).
 */
import dns from 'dns';
import net from 'net';
import tls from 'tls';
import http from 'http';
import https from 'https';
import { RUSSIAN_TRUSTED_CA_PEM } from './market/russianTrustedCa';

export type SafeFetchErrorCode =
  | 'invalid_url'
  | 'blocked_domain'
  | 'private_host'
  | 'http_error'
  | 'network_error'
  | 'too_many_redirects';

export class SafeFetchError extends Error {
  code: SafeFetchErrorCode;
  status?: number;
  constructor(code: SafeFetchErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'SafeFetchError';
    this.code = code;
    this.status = status;
  }
}

export interface SafeFetchOptions {
  blockedDomains?: string[];
  timeoutMs?: number;
  maxRedirects?: number;
  readBody?: boolean;
  maxBodyBytes?: number;
  headers?: Record<string, string>;
}

export interface SafeFetchResult {
  status: number;
  url: string;
  body?: string;
}

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, oct) => ((acc << 8) | Number(oct)) >>> 0, 0) >>> 0;
}

function isPrivateIpv4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  const inCidr = (base: string, prefix: number) => {
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return (n & mask) === (ipv4ToInt(base) & mask);
  };
  return (
    inCidr('0.0.0.0', 8) ||
    inCidr('10.0.0.0', 8) ||
    inCidr('100.64.0.0', 10) ||
    inCidr('127.0.0.0', 8) ||
    inCidr('169.254.0.0', 16) ||
    inCidr('172.16.0.0', 12) ||
    inCidr('192.0.0.0', 24) ||
    inCidr('192.168.0.0', 16) ||
    inCidr('198.18.0.0', 15) ||
    inCidr('224.0.0.0', 4) ||
    inCidr('240.0.0.0', 4)
  );
}

function normalizeIpv6(ip: string): string {
  const lower = ip.toLowerCase();
  const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return mapped[1];
  const mappedHex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
  }
  return lower;
}

export function isPrivateIp(rawIp: string): boolean {
  const ip = normalizeIpv6(rawIp);
  if (net.isIPv4(ip)) return isPrivateIpv4(ip);
  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return true;
    if (/^f[cd][0-9a-f]{2}:/.test(ip)) return true;
    if (/^fe[89ab][0-9a-f]:/.test(ip)) return true;
    if (/^ff[0-9a-f]{2}:/.test(ip)) return true;
    return false;
  }
  return true;
}

export function isBlockedDomain(hostname: string, blockedDomains: string[]): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return blockedDomains.some((d) => {
    const dom = d.toLowerCase().replace(/\.$/, '');
    return host === dom || host.endsWith('.' + dom);
  });
}

async function resolveAndValidate(hostname: string, blockedDomains: string[]): Promise<{ address: string; family: number }> {
  const bare = hostname.replace(/^\[|\]$/g, '');
  if (isBlockedDomain(bare, blockedDomains)) {
    throw new SafeFetchError('blocked_domain', 'blocked domain');
  }

  let addresses: dns.LookupAddress[];
  if (net.isIP(bare)) {
    addresses = [{ address: bare, family: net.isIPv4(bare) ? 4 : 6 }];
  } else {
    try {
      addresses = await dns.promises.lookup(bare, { all: true, verbatim: true });
    } catch (err: any) {
      throw new SafeFetchError('network_error', `dns: ${err?.code || err?.message || 'lookup failed'}`);
    }
  }
  if (!addresses.length || addresses.some((a) => isPrivateIp(a.address))) {
    throw new SafeFetchError('private_host', 'private host');
  }
  return addresses[0];
}

// Экспортирован для изолированных unit-тестов таймаутов/лимита тела (в проде вызывается только из safeFetch).
export function requestOnce(
  target: URL,
  resolved: { address: string; family: number },
  opts: Required<Pick<SafeFetchOptions, 'readBody' | 'maxBodyBytes'>> & Pick<SafeFetchOptions, 'headers'> & { deadlineAt: number },
): Promise<{ status: number; location?: string; body?: string }> {
  return new Promise((resolve, reject) => {
    const lib = target.protocol === 'https:' ? https : http;
    let settled = false;
    let req: http.ClientRequest;

    const succeed = (val: { status: number; location?: string; body?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      resolve(val);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      req?.destroy();
      reject(err);
    };

    // Общий дедлайн на запрос + чтение тела (req.setTimeout ловит только простой сокета)
    const remainingMs = Math.max(1, opts.deadlineAt - Date.now());
    const deadlineTimer = setTimeout(() => {
      fail(new SafeFetchError('network_error', 'timeout'));
    }, remainingMs);

    const lookup = (_hostname: string, _options: any, callback: any) => {
      if (_options?.all) {
        callback(null, [resolved]);
      } else {
        callback(null, resolved.address, resolved.family);
      }
    };

    req = lib.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        path: target.pathname + target.search,
        method: 'GET',
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; PULSE Proactive Bot/1.0)',
          Accept: '*/*',
          ...opts.headers,
        },
        lookup,
        servername: net.isIP(target.hostname.replace(/^\[|\]$/g, '')) ? undefined : target.hostname,
        ca: [...tls.rootCertificates, RUSSIAN_TRUSTED_CA_PEM],
      } as https.RequestOptions,
      (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          succeed({ status, location: res.headers.location });
          return;
        }
        if (!opts.readBody) {
          res.destroy();
          succeed({ status });
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          if (settled) return;
          total += chunk.length;
          if (total > opts.maxBodyBytes) {
            res.removeAllListeners('data');
            res.destroy();
            fail(new SafeFetchError('network_error', 'body too large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          succeed({ status, body: Buffer.concat(chunks).toString('utf-8') });
        });
        res.on('error', (err) => fail(new SafeFetchError('network_error', err.message)));
      },
    );

    req.setTimeout(remainingMs, () => {
      fail(new SafeFetchError('network_error', 'timeout'));
    });
    req.on('error', (err: any) => {
      fail(err instanceof SafeFetchError ? err : new SafeFetchError('network_error', err?.message || 'request failed'));
    });
    req.end();
  });
}

export async function safeFetch(rawUrl: string, options: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  const blockedDomains = options.blockedDomains || [];
  const timeoutMs = options.timeoutMs ?? 10_000;
  const deadlineAt = Date.now() + timeoutMs;
  const maxRedirects = options.maxRedirects ?? 5;
  const readBody = options.readBody ?? false;
  const maxBodyBytes = options.maxBodyBytes ?? 2_000_000;

  let current: URL;
  try {
    current = new URL(rawUrl);
  } catch {
    throw new SafeFetchError('invalid_url', 'invalid url');
  }

  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (current.protocol !== 'http:' && current.protocol !== 'https:') {
      throw new SafeFetchError('invalid_url', 'invalid protocol');
    }
    const resolved = await resolveAndValidate(current.hostname, blockedDomains);
    const res = await requestOnce(current, resolved, { deadlineAt, readBody, maxBodyBytes, headers: options.headers });
    if (res.location !== undefined) {
      try {
        current = new URL(res.location, current);
      } catch {
        throw new SafeFetchError('invalid_url', 'invalid redirect url');
      }
      continue;
    }
    return { status: res.status, url: current.toString(), body: res.body };
  }
  throw new SafeFetchError('too_many_redirects', 'too many redirects');
}
