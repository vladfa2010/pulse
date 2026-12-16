/**
 * =============================================================================
 * PULSE — TimeMachine: изолированный загрузчик потока calendar → пайплайн (ТЗ-279 v2)
 * =============================================================================
 *
 * Почему отдельно от общего WSS-клиента (client.ts):
 * фабрика после отправки тяжёлого снапшота calendar (~1.75 МБ, >2000 инструментов)
 * закрывает соединение кодом 1013 (Try Again Later / slow consumer) через ~15 мс.
 * На общем сокете это роняло бы real-time потоки level2monsters и leaders и
 * запускало бы ingest каждые ~1.5 с.
 *
 * Здесь calendar живёт в собственном сокете с:
 *   - SHA-256 дедупом маппированных событий: неизменившийся срез НЕ вызывает ingest
 *     и фоновую пересборку канона;
 *   - бережным backoff 60 с → 120 с → 300 с → 600 с → 900 с (+ jitter ≤ 2 с);
 *   - страховочным обновлением раз в 6 ч, если фабрика держит сокет открытым;
 *   - экспортом статуса в /api/admin/timemachine/status (поток виден в админке).
 *
 * Запись — ТОЛЬКО через штатный пайплайн календаря:
 *   mapCalendarRows → validateProviderSlice → ingestProviderSlice('timemachine', …)
 * (который сам обновляет calendar_events_raw + calendar_sources и ставит в очередь
 * фоновую пересборку канона со SSE calendar:refresh).
 */

import { createHash } from 'crypto';
import WebSocket from 'ws';
import { pack, unpack } from 'msgpackr';
import { mapCalendarRows } from './calendarMapper';
import {
  getMskDateString,
  validateProviderSlice,
  ingestProviderSlice,
} from '../calendar';
import { toRawRows } from '../calendarAdapters';
import type { CalendarRawRow } from '../calendarAdapters';
import type { TimeMachineStreamStatus } from './client';

const ENDPOINT = process.env.TIMEMACHINE_URL || 'wss://159.194.201.43.sslip.io/stream';
const BOOT_DELAY_MS = 3_000;
const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
const HANDSHAKE_TIMEOUT_MS = 15_000;
const REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;
const BACKOFF_STEPS_MS = [60_000, 120_000, 300_000, 600_000, 900_000];
const STABLE_RESET_MS = 60_000;
const ANOMALY_THROTTLE_MS = 60_000;

type WsLike = Pick<WebSocket, 'send' | 'close' | 'terminate' | 'on'>;
type IngestFn = (source: string, flatRows: CalendarRawRow[], dryRun: boolean, warnings: string[]) => Promise<unknown>;

export interface CalendarFetcherOptions {
  wsFactory?: (url: string, options: Record<string, unknown>) => WsLike;
  ingest?: IngestFn;
  serverDate?: () => Promise<string>;
  random?: () => number;
}

export class CalendarFetcher {
  private readonly wsFactory: (url: string, options: Record<string, unknown>) => WsLike;
  private readonly ingest: IngestFn;
  private readonly serverDate: () => Promise<string>;
  private readonly random: () => number;

  private status: 'connecting' | 'online' | 'reconnecting' | 'auth_error' | 'disabled' = 'connecting';
  private lastSeq: number | null = null;
  private lastProcessedHash: string | null = null;
  private rowCount = 0;
  private updatedAt: string | null = null;
  private ws: WsLike | null = null;
  private started = false;
  private stopped = false;
  private bootTimer: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private refreshTimer: NodeJS.Timeout | null = null;
  private backoffIdx = 0;
  private openedAt = 0;
  private anomalyWarnAt = new Map<string, number>();

  constructor(options: CalendarFetcherOptions = {}) {
    this.wsFactory = options.wsFactory || ((url, opts) => new WebSocket(url, opts) as unknown as WsLike);
    this.ingest = options.ingest || ingestProviderSlice;
    this.serverDate = options.serverDate || getMskDateString;
    this.random = options.random || Math.random;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    if (!(process.env.TIMEMACHINE_KEY || '').trim()) {
      this.status = 'disabled';
      return;
    }
    this.status = 'connecting';
    this.bootTimer = setTimeout(() => {
      this.bootTimer = null;
      this.connect();
    }, BOOT_DELAY_MS);
  }

  stop(): void {
    this.stopped = true;
    if (this.bootTimer) clearTimeout(this.bootTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.bootTimer = null;
    this.retryTimer = null;
    this.refreshTimer = null;
    const socket = this.ws;
    this.ws = null;
    try {
      socket?.close(1000, 'shutdown');
    } catch {
      /* noop */
    }
  }

  private warnAnomaly = (kind: string, detail: string): void => {
    const now = Date.now();
    const prev = this.anomalyWarnAt.get(kind) || 0;
    if (now - prev < ANOMALY_THROTTLE_MS) return;
    this.anomalyWarnAt.set(kind, now);
    console.warn(`[TimeMachine] ${kind}: ${detail}`);
  };

  private connect(): void {
    if (this.stopped) return;
    const key = (process.env.TIMEMACHINE_KEY || '').trim();
    if (!key) {
      this.status = 'disabled';
      return;
    }

    let authRejected = false;
    let socket: WsLike;
    try {
      socket = this.wsFactory(ENDPOINT, {
        headers: { Authorization: `Bearer ${key}` },
        rejectUnauthorized: true,
        maxPayload: MAX_PAYLOAD_BYTES,
        handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
      });
    } catch {
      this.scheduleRetry();
      return;
    }
    this.ws = socket;

    socket.on('unexpected-response', (_req: unknown, res: { statusCode?: number; resume?: () => void }) => {
      res?.resume?.();
      if (res?.statusCode === 401 || res?.statusCode === 403) {
        authRejected = true;
        this.status = 'auth_error';
        console.error(`[TimeMachine] calendar auth_error (HTTP ${res.statusCode})`);
      }
      try {
        socket.terminate();
      } catch {
        /* noop */
      }
      if (!authRejected) this.scheduleRetry();
    });

    socket.on('open', () => {
      if (this.stopped) return;
      this.openedAt = Date.now();
      this.status = 'online';
      this.refreshTimer = setInterval(() => {
        try {
          socket.close(1000, 'scheduled refresh');
        } catch {
          /* noop */
        }
      }, REFRESH_INTERVAL_MS);
      socket.send(pack({ op: 'sub', product: 'calendar', version: 1, partition: 'all' }));
    });

    socket.on('message', (data: Buffer, isBinary: boolean) => {
      if (this.stopped) return;
      void this.handleMessage(data, isBinary);
    });

    socket.on('error', () => {
      /* close последует следом */
    });

    socket.on('close', (code: number) => {
      if (this.refreshTimer) clearInterval(this.refreshTimer);
      this.refreshTimer = null;
      if (Date.now() - this.openedAt >= STABLE_RESET_MS) this.backoffIdx = 0;
      if (!this.stopped && !authRejected && this.status !== 'auth_error') {
        this.scheduleRetry(code);
      }
    });
  }

  private async handleMessage(data: Buffer, isBinary: boolean): Promise<void> {
    let msg: any;
    try {
      msg = isBinary ? unpack(data) : JSON.parse(data.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    let rows: unknown;
    if (msg.type === 'snapshot') {
      rows = msg.payload?.rows;
    } else if (msg.type === 'delta' && msg.payload?.action === 'replace') {
      rows = msg.payload?.rows;
    } else {
      return;
    }
    if (!Array.isArray(rows)) {
      this.warnAnomaly('bad_snapshot', 'calendar payload.rows is not an array');
      return;
    }

    const mapped = mapCalendarRows(rows, this.warnAnomaly);
    const hash = createHash('sha256').update(JSON.stringify(mapped.events)).digest('hex');
    if (hash === this.lastProcessedHash) return;

    const serverDate = await this.serverDate();
    const validation = validateProviderSlice('timemachine', mapped.events, serverDate);
    if (validation.reject) {
      // Детерминированный reject: одинаковый бедный срез не перепроверяем каждые 60 с
      this.lastProcessedHash = hash;
      console.error(`[timemachine] calendar ingest rejected: ${validation.reject}`);
      return;
    }

    try {
      const warnings = [...mapped.warnings, ...validation.warnings];
      await this.ingest('timemachine', toRawRows(mapped.events, 'timemachine'), false, warnings);
      this.lastProcessedHash = hash;
      this.rowCount = mapped.instruments;
      this.updatedAt = new Date().toISOString();
      if (Number.isFinite(msg.seq)) this.lastSeq = msg.seq;
      this.backoffIdx = 0;
      console.log(`[timemachine] calendar ingested: ${mapped.events.length} событий, ${mapped.instruments} инструментов`);
    } catch (err: any) {
      console.error('[timemachine] calendar ingest failed:', err?.message || err);
    }
  }

  private scheduleRetry(closeCode?: number): void {
    if (this.stopped || this.status === 'auth_error' || this.retryTimer) return;
    const wasOnline = this.status === 'online';
    this.status = 'reconnecting';
    const base = BACKOFF_STEPS_MS[Math.min(this.backoffIdx, BACKOFF_STEPS_MS.length - 1)];
    const jitter = Math.floor(this.random() * 2000);
    const delay = base + jitter;
    this.backoffIdx = Math.min(this.backoffIdx + 1, BACKOFF_STEPS_MS.length - 1);

    if (wasOnline || closeCode === 1013) {
      console.warn(`[TimeMachine] calendar disconnected${closeCode ? ` (code ${closeCode})` : ''}, next sync in ${Math.round(delay / 1000)}s`);
    }

    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, delay);
  }

  getStatus(): TimeMachineStreamStatus {
    return {
      product: 'calendar',
      version: 1,
      partition: 'all',
      mode: 'snapshot + replace / 24h → ingestProviderSlice',
      last_seq: this.lastSeq,
      updated_at: this.updatedAt,
      row_count: this.rowCount,
    };
  }
}

export const calendarFetcher = new CalendarFetcher();

export function startCalendarSync(): void {
  calendarFetcher.start();
}

export function stopCalendarSync(): void {
  calendarFetcher.stop();
}

export function getCalendarSyncStatus(): TimeMachineStreamStatus {
  return calendarFetcher.getStatus();
}
