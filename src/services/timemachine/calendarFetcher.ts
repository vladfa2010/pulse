/**
 * =============================================================================
 * PULSE — TimeMachine: изолированный загрузчик потока calendar → пайплайн (ТЗ-279 v2)
 * =============================================================================
 *
 * Почему отдельно от общего WSS-клиента (client.ts):
 * фабрика после отправки тяжёлого снапшота calendar (~1.75 МБ, >2000 инструментов)
 * закрывает соединение кодом 1013 (Try Again Later / slow consumer) через ~15 мс.
 * На общем сокете это роняло бы real-time потоки level2monsters и leaders.
 *
 * Устойчивость (ТЗ-279 v2 + аудит TL/AppSec):
 *   - весь handleMessage в try/catch + .catch на вызове — unhandled rejection не роняет Node;
 *   - входящие кадры сериализованы: пока идёт обработка, хранится только последний кадр;
 *   - проверка seq > lastSeq (сброс на open);
 *   - SHA-256 дедуп маппированных событий + минимальный интервал между ingest (15 мин)
 *     и дневной лимит (20) — защита БД, SSE и LLM-бюджета от шторма изменённых срезов;
 *   - backoff 60 с → 120 с → 300 с → 600 с → 900 с (+ jitter ≤ 2 с), сброс только после
 *     стабильного online ≥ 60 с или успешного ingest;
 *   - строгая проверка схемы wss: и санитайзинг переводов строк/ANSI в логах.
 */

import { createHash } from 'crypto';
import WebSocket from 'ws';
import { pack, unpack } from 'msgpackr';
import { mapCalendarRows, MappedCalendarSlice } from './calendarMapper';
import {
  getMskDateString,
  validateProviderSlice,
  ingestProviderSlice,
} from '../calendar';
import { toRawRows } from '../calendarAdapters';
import type { CalendarRawRow } from '../calendarAdapters';
import type { TimeMachineStreamStatus } from './client';

export const DEFAULT_TIMEMACHINE_URL = 'wss://159.194.201.43.sslip.io/stream';

/** Принимаем только wss:// — иначе Bearer-ключ мог бы уйти открытым текстом по ws://. */
export function resolveWssEndpoint(raw?: string): string {
  const candidate = (raw || '').trim() || DEFAULT_TIMEMACHINE_URL;
  try {
    if (new URL(candidate).protocol === 'wss:') return candidate;
  } catch { /* fallthrough */ }
  console.warn('[TimeMachine] invalid TIMEMACHINE_URL (требуется wss://), используется дефолтный endpoint');
  return DEFAULT_TIMEMACHINE_URL;
}

export function sanitizeLog(value: unknown): string {
  return String(value ?? '')
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 300);
}

const BOOT_DELAY_MS = 3_000;
const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
const HANDSHAKE_TIMEOUT_MS = 15_000;
const REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;
const BACKOFF_STEPS_MS = [60_000, 120_000, 300_000, 600_000, 900_000];
const STABLE_RESET_MS = 60_000;
const ANOMALY_THROTTLE_MS = 60_000;
const MIN_INGEST_INTERVAL_MS = 15 * 60 * 1000;
const MAX_INGESTS_PER_DAY = 20;

type WsLike = Pick<WebSocket, 'send' | 'close' | 'terminate' | 'on'>;
type IngestFn = (source: string, flatRows: CalendarRawRow[], dryRun: boolean, warnings: string[]) => Promise<unknown>;

interface QueuedFrame {
  data: Buffer;
  isBinary: boolean;
}

interface DeferredIngest {
  hash: string;
  mapped: MappedCalendarSlice;
  seq: number | null;
  warnings: string[];
}

export interface CalendarFetcherOptions {
  endpoint?: string;
  wsFactory?: (url: string, options: Record<string, unknown>) => WsLike;
  ingest?: IngestFn;
  serverDate?: () => Promise<string>;
  random?: () => number;
  now?: () => number;
  minIngestIntervalMs?: number;
  maxIngestsPerDay?: number;
}

export class CalendarFetcher {
  private readonly endpoint: string;
  private readonly wsFactory: (url: string, options: Record<string, unknown>) => WsLike;
  private readonly ingest: IngestFn;
  private readonly serverDate: () => Promise<string>;
  private readonly random: () => number;
  private readonly now: () => number;
  private readonly minIngestIntervalMs: number;
  private readonly maxIngestsPerDay: number;

  private status: 'connecting' | 'online' | 'reconnecting' | 'auth_error' | 'disabled' = 'connecting';
  private lastSeq: number | null = null;
  private lastProcessedHash: string | null = null;
  private lastRejectedKey: string | null = null;
  private lastIngestAt = 0;
  private lastIngestIso: string | null = null;
  private lastError: string | null = null;
  private ingestDay = '';
  private ingestsToday = 0;
  private rowCount = 0;
  private ws: WsLike | null = null;
  private started = false;
  private stopped = false;
  private processing = false;
  private queuedFrame: QueuedFrame | null = null;
  private deferred: DeferredIngest | null = null;
  private bootTimer: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private ingestTimer: NodeJS.Timeout | null = null;
  private refreshTimer: NodeJS.Timeout | null = null;
  private backoffIdx = 0;
  private openedAt = 0;
  private anomalyWarnAt = new Map<string, number>();

  constructor(options: CalendarFetcherOptions = {}) {
    this.endpoint = options.endpoint || resolveWssEndpoint(process.env.TIMEMACHINE_URL);
    this.wsFactory = options.wsFactory || ((url, opts) => new WebSocket(url, opts) as unknown as WsLike);
    this.ingest = options.ingest || ingestProviderSlice;
    this.serverDate = options.serverDate || getMskDateString;
    this.random = options.random || Math.random;
    this.now = options.now || Date.now;
    this.minIngestIntervalMs = options.minIngestIntervalMs ?? MIN_INGEST_INTERVAL_MS;
    this.maxIngestsPerDay = options.maxIngestsPerDay ?? MAX_INGESTS_PER_DAY;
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
    if (this.ingestTimer) clearTimeout(this.ingestTimer);
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.bootTimer = null;
    this.retryTimer = null;
    this.ingestTimer = null;
    this.refreshTimer = null;
    this.queuedFrame = null;
    this.deferred = null;
    const socket = this.ws;
    this.ws = null;
    try {
      socket?.close(1000, 'shutdown');
    } catch {
      /* noop */
    }
  }

  private warnAnomaly = (kind: string, detail: string): void => {
    const now = this.now();
    const prev = this.anomalyWarnAt.get(kind) || 0;
    if (now - prev < ANOMALY_THROTTLE_MS) return;
    this.anomalyWarnAt.set(kind, now);
    console.warn(`[TimeMachine] ${kind}: ${sanitizeLog(detail)}`);
  };

  private connect(): void {
    if (this.stopped) return;
    const key = (process.env.TIMEMACHINE_KEY || '').trim();
    if (!key) {
      this.status = 'disabled';
      return;
    }

    this.openedAt = 0;
    let authRejected = false;
    let socket: WsLike;
    try {
      socket = this.wsFactory(this.endpoint, {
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
        this.lastError = `HTTP ${res.statusCode}`;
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
      this.openedAt = this.now();
      this.lastSeq = null;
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
      // Коалесцинг: пока идёт обработка/запись, храним только последний кадр
      if (this.processing) {
        this.queuedFrame = { data, isBinary };
        return;
      }
      void this.processFrame({ data, isBinary });
    });

    socket.on('error', () => {
      /* close последует следом */
    });

    socket.on('close', (code: number) => {
      if (this.refreshTimer) clearInterval(this.refreshTimer);
      this.refreshTimer = null;
      if (this.openedAt > 0 && this.now() - this.openedAt >= STABLE_RESET_MS) this.backoffIdx = 0;
      this.openedAt = 0;
      if (!this.stopped && !authRejected && this.status !== 'auth_error') {
        this.scheduleRetry(code);
      }
    });
  }

  private async processFrame(frame: QueuedFrame): Promise<void> {
    this.processing = true;
    try {
      await this.handleMessage(frame.data, frame.isBinary);
    } catch (err: any) {
      this.lastError = sanitizeLog(err?.message || err);
      console.error('[timemachine] calendar handleMessage failed:', this.lastError);
    } finally {
      this.processing = false;
      const next = this.queuedFrame;
      this.queuedFrame = null;
      if (next && !this.stopped) void this.processFrame(next);
    }
  }

  private async handleMessage(data: Buffer, isBinary: boolean): Promise<void> {
    let msg: any;
    try {
      msg = isBinary ? unpack(data) : JSON.parse(data.toString());
    } catch {
      this.warnAnomaly('decode_error', 'cannot decode calendar frame');
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (Number.isFinite(msg.seq) && this.lastSeq !== null && msg.seq <= this.lastSeq) {
      return; // stale-кадр
    }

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

    const serverDate = await this.serverDate();
    const mapped = mapCalendarRows(rows, { serverDate, onAnomaly: this.warnAnomaly });
    const hash = createHash('sha256').update(JSON.stringify(mapped.events)).digest('hex');
    if (hash === this.lastProcessedHash) {
      if (Number.isFinite(msg.seq)) this.lastSeq = msg.seq;
      return;
    }

    const validation = validateProviderSlice('timemachine', mapped.events, serverDate);
    if (validation.reject) {
      const rejectKey = `${serverDate}:${hash}`;
      if (this.lastRejectedKey !== rejectKey) {
        this.lastRejectedKey = rejectKey;
        this.lastError = `reject: ${validation.reject}`;
        console.error(`[timemachine] calendar ingest rejected: ${sanitizeLog(validation.reject)}`);
      }
      if (Number.isFinite(msg.seq)) this.lastSeq = msg.seq;
      return;
    }

    const warnings = [...mapped.warnings, ...validation.warnings];
    const seq = Number.isFinite(msg.seq) ? msg.seq : null;

    // Rate-limit изменённых срезов: не чаще minIngestIntervalMs (первый ingest после старта — сразу)
    const elapsed = this.now() - this.lastIngestAt;
    if (this.lastIngestAt > 0 && elapsed < this.minIngestIntervalMs) {
      this.deferred = { hash, mapped, seq, warnings };
      this.scheduleDeferredIngest(this.minIngestIntervalMs - elapsed);
      if (seq !== null) this.lastSeq = seq;
      return;
    }

    await this.runIngest({ hash, mapped, seq, warnings });
  }

  private scheduleDeferredIngest(delayMs: number): void {
    if (this.ingestTimer || this.stopped) return;
    this.ingestTimer = setTimeout(() => {
      this.ingestTimer = null;
      const job = this.deferred;
      this.deferred = null;
      if (!job || this.stopped) return;
      void this.runIngest(job).catch((err: any) => {
        this.lastError = sanitizeLog(err?.message || err);
        console.error('[timemachine] calendar deferred ingest failed:', this.lastError);
      });
    }, Math.max(0, delayMs));
  }

  private async runIngest(job: DeferredIngest): Promise<void> {
    const today = new Date(this.now()).toISOString().slice(0, 10);
    if (this.ingestDay !== today) {
      this.ingestDay = today;
      this.ingestsToday = 0;
    }
    if (this.ingestsToday >= this.maxIngestsPerDay) {
      this.lastError = `daily ingest cap reached (${this.maxIngestsPerDay})`;
      console.error(`[timemachine] calendar ingest skipped: ${this.lastError}`);
      return;
    }

    try {
      await this.ingest('timemachine', toRawRows(job.mapped.events, 'timemachine'), false, job.warnings);
      this.ingestsToday += 1;
      this.lastIngestAt = this.now();
      this.lastIngestIso = new Date(this.lastIngestAt).toISOString();
      this.lastProcessedHash = job.hash;
      this.lastRejectedKey = null;
      this.lastError = null;
      this.rowCount = job.mapped.instruments;
      if (job.seq !== null) this.lastSeq = job.seq;
      this.backoffIdx = 0;
      console.log(`[timemachine] calendar ingested: ${job.mapped.events.length} событий, ${job.mapped.instruments} инструментов`);
    } catch (err: any) {
      this.lastError = sanitizeLog(err?.message || err);
      console.error('[timemachine] calendar ingest failed:', this.lastError);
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

    if (wasOnline || closeCode === 1013 || this.backoffIdx === 1) {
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
      updated_at: this.lastIngestIso,
      row_count: this.rowCount,
      last_ingest_at: this.lastIngestIso,
      last_error: this.lastError,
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
