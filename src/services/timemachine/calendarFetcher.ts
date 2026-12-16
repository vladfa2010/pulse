/**
 * =============================================================================
 * PULSE — TimeMachine: изолированный загрузчик потока calendar → corp_events (ТЗ-279)
 * =============================================================================
 *
 * Почему отдельно от общего WSS-клиента (client.ts):
 * фабрика после отправки тяжёлого снапшота calendar (~1.75 МБ, >2000 инструментов)
 * закрывает соединение кодом 1013 (Try Again Later / slow consumer) через ~15 мс.
 * На общем сокете это роняло бы real-time потоки level2monsters и leaders и
 * запускало бы полный resync БД каждые ~1.5 с.
 *
 * Здесь calendar живёт в собственном сокете с:
 *   - SHA-256 дедупом нормализованных событий: неизменившийся снапшот НЕ пишется в БД;
 *   - бережным backoff 60 с → 120 с → 300 с → 600 с → 900 с (+ jitter ≤ 2 с);
 *   - страховочным обновлением раз в 6 ч, если фабрика держит сокет открытым;
 *   - экспортом статуса в /api/admin/timemachine/status (поток виден в админке).
 */

import { createHash } from 'crypto';
import WebSocket from 'ws';
import { pack, unpack } from 'msgpackr';
import { calendarStream, CalendarStreamState } from './streams';
import { resyncCorpEventsNow } from './corpEventsSync';
import { invalidateCalendarCache } from '../calendar';
import { broadcastCalendarRefresh } from '../sse';
import type { TimeMachineStreamStatus } from './client';

const ENDPOINT = process.env.TIMEMACHINE_URL || 'wss://159.194.201.43.sslip.io/stream';
const BOOT_DELAY_MS = 3_000;
const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
const HANDSHAKE_TIMEOUT_MS = 15_000;
const REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;
const BACKOFF_STEPS_MS = [60_000, 120_000, 300_000, 600_000, 900_000];
const STABLE_RESET_MS = 60_000;

type WsLike = Pick<WebSocket, 'send' | 'close' | 'terminate' | 'on'>;

export interface CalendarFetcherOptions {
  wsFactory?: (url: string, options: Record<string, unknown>) => WsLike;
  resync?: (events: CalendarStreamState['events']) => Promise<number>;
  random?: () => number;
}

export class CalendarFetcher {
  private readonly wsFactory: (url: string, options: Record<string, unknown>) => WsLike;
  private readonly resync: (events: CalendarStreamState['events']) => Promise<number>;
  private readonly random: () => number;
  private readonly state: CalendarStreamState = calendarStream.createState();

  private status: 'connecting' | 'online' | 'reconnecting' | 'auth_error' | 'disabled' = 'connecting';
  private lastSeq: number | null = null;
  private lastSyncedHash: string | null = null;
  private ws: WsLike | null = null;
  private started = false;
  private stopped = false;
  private bootTimer: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private refreshTimer: NodeJS.Timeout | null = null;
  private backoffIdx = 0;
  private openedAt = 0;

  constructor(options: CalendarFetcherOptions = {}) {
    this.wsFactory = options.wsFactory || ((url, opts) => new WebSocket(url, opts) as unknown as WsLike);
    this.resync = options.resync || resyncCorpEventsNow;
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
        // Фабрика шлёт replace раз в сутки; если сокет остался открытым — переподключаемся за свежим срезом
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

    let applied = false;
    if (msg.type === 'snapshot') {
      applied = calendarStream.onSnapshot(msg.payload, this.state);
    } else if (msg.type === 'delta') {
      applied = calendarStream.onDelta(msg.payload, this.state);
    }
    if (!applied) return;

    if (Number.isFinite(msg.seq)) this.lastSeq = msg.seq;
    const hash = createHash('sha256').update(JSON.stringify(this.state.events)).digest('hex');
    if (hash === this.lastSyncedHash) return;

    try {
      const count = await this.resync(this.state.events);
      this.lastSyncedHash = hash;
      this.backoffIdx = 0;
      invalidateCalendarCache();
      broadcastCalendarRefresh();
      console.log(`[TimeMachine] corp_events resync: ${count} строк`);
    } catch (err: any) {
      console.error('[TimeMachine] corp_events resync failed:', err?.message || err);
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
      ...calendarStream.describe(),
      last_seq: this.lastSeq,
      updated_at: this.state.updated_at,
      row_count: this.state.instruments.length,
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
