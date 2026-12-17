/**
 * =============================================================================
 * PULSE — TimeMachine: WSS-клиент фабрики данных (ТЗ-278, Задачи 1 и 3)
 * =============================================================================
 *
 * Один исходящий WSS на развёртывание (backend — 1 контейнер на VPS).
 * Старт — startTimeMachine() из колбэка app.listen без await (канон TZ-20:
 * порт и /health открываются сразу, фабрика подключается в фоне).
 * Остановка — stopTimeMachine() из SIGTERM.
 *
 * Протокол (раздел 2.1 ТЗ-278, проверен живым probe):
 *   - кадры MessagePack в обе стороны;
 *   - подписка: pack({ op: 'sub', product, version, partition });
 *   - seq — PER-PRODUCT (не общий на соединение!), дедуп по Map<product, seq>,
 *     принимаются только конечные числа (Number.isFinite);
 *   - 401/403 на upgrade (событие unexpected-response) → auth_error без ретраев;
 *   - ping/pong каждые 30 с → latency_ms (при обрыве сбрасывается).
 *
 * Ключ только из env TIMEMACHINE_KEY. В логи и API попадает только маска.
 */

import WebSocket from 'ws';
import { pack, unpack } from 'msgpackr';
import { STREAMS, StreamDefinition, AnomalyHandler } from './streams';
import { getCalendarSyncStatus } from './calendarFetcher';

export const TIMEMACHINE_ENDPOINT = 'wss://159.194.201.43.sslip.io/stream';
const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const PING_INTERVAL_MS = 30_000;
const PONG_TIMEOUT_MS = 10_000;
const MAX_BACKOFF_MS = 30_000;
const WARN_THROTTLE_MS = 60_000;

export type TimeMachineConnectionStatus =
  | 'connecting'
  | 'online'
  | 'reconnecting'
  | 'auth_error'
  | 'disabled';

interface StreamEntry {
  def: StreamDefinition;
  state: any;
  lastSeq: number | null;
}

export interface TimeMachineStreamStatus {
  product: string;
  version: number;
  partition: string;
  mode: string;
  last_seq: number | null;
  updated_at: string | null;
  row_count: number;
  last_ingest_at?: string | null;
  last_error?: string | null;
}

export interface TimeMachineStatus {
  status: TimeMachineConnectionStatus;
  key_configured: boolean;
  key_mask: string | null;
  endpoint: string;
  transport: string;
  latency_ms?: number;
  connected_at: string | null;
  disconnected_at: string | null;
  last_reconnect_at: string | null;
  reconnect_count: number;
  backoff_ms: number;
  last_message_at: string | null;
  messages_total: number;
  deltas_applied: number;
  deltas_dropped_stale: number;
  evictions_total: number;
  streams: TimeMachineStreamStatus[];
}

/** Маска ключа: первые 6 + … + последние 4 (для ключей ≥ 24 символов). Короткие не раскрываем. */
export function maskApiKey(key: string | undefined | null): string | null {
  const trimmed = (key || '').trim();
  if (!trimmed) return null;
  if (trimmed.length < 24) return '***';
  return `${trimmed.slice(0, 6)}…${trimmed.slice(-4)}`;
}

function resolveWssUrl(raw?: string): string {
  const candidate = (raw || '').trim() || TIMEMACHINE_ENDPOINT;
  try {
    if (new URL(candidate).protocol === 'wss:') return candidate;
  } catch {
    /* fallthrough */
  }
  console.warn('[TimeMachine] endpoint должен использовать wss://, используется дефолтный endpoint');
  return TIMEMACHINE_ENDPOINT;
}

type WsLike = Pick<WebSocket, 'send' | 'close' | 'terminate' | 'ping' | 'on'>;

export interface TimeMachineClientOptions {
  endpoint?: string;
  wsFactory?: (url: string, options: Record<string, unknown>) => WsLike;
  random?: () => number;
  now?: () => number;
}

export class TimeMachineClient {
  private readonly endpoint: string;
  private readonly wsFactory: (url: string, options: Record<string, unknown>) => WsLike;
  private readonly random: () => number;
  private readonly now: () => number;
  private readonly entries = new Map<string, StreamEntry>();

  private status: TimeMachineConnectionStatus = 'connecting';
  private ws: WsLike | null = null;
  private started = false;
  private stopped = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private pongTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private reconnectCount = 0;
  private currentBackoffMs = 0;
  private capLogged = false;
  private connectedAt: string | null = null;
  private disconnectedAt: string | null = null;
  private lastReconnectAt: string | null = null;
  private latencyMs: number | undefined;
  private pingSentAt = 0;
  private messagesTotal = 0;
  private deltasApplied = 0;
  private deltasDroppedStale = 0;
  private lastMessageAt: string | null = null;
  /** suppressed — число подавленных повторов после последнего залогированного warn'а. */
  private warnState = new Map<string, { suppressed: number; lastWarnAt: number }>();

  constructor(options: TimeMachineClientOptions = {}) {
    this.endpoint = resolveWssUrl(options.endpoint || process.env.TIMEMACHINE_URL);
    this.wsFactory = options.wsFactory || ((url, opts) => new WebSocket(url, opts) as unknown as WsLike);
    this.random = options.random || Math.random;
    this.now = options.now || Date.now;
    for (const def of STREAMS) {
      this.entries.set(def.product, { def, state: def.createState(), lastSeq: null });
    }
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    const key = (process.env.TIMEMACHINE_KEY || '').trim();
    if (!key) {
      this.status = 'disabled';
      console.log('[TimeMachine] TIMEMACHINE_KEY not set — disabled');
      return;
    }
    this.status = 'connecting';
    this.connect(key);
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopPing();
    const socket = this.ws;
    this.ws = null;
    if (socket) {
      try {
        socket.close(1000, 'shutdown');
      } catch {
        /* сокет уже закрыт */
      }
    }
  }

  private connect(key: string): void {
    if (this.stopped) return;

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
      this.scheduleReconnect();
      return;
    }
    this.ws = socket;

    socket.on('unexpected-response', (_req: unknown, res: { statusCode?: number; resume?: () => void }) => {
      res?.resume?.();
      if (res?.statusCode === 401 || res?.statusCode === 403) {
        authRejected = true;
        this.status = 'auth_error';
        this.disconnectedAt = new Date(this.now()).toISOString();
        this.latencyMs = undefined;
        this.pingSentAt = 0;
        this.stopPing();
        console.error(`[TimeMachine] auth_error: factory rejected TIMEMACHINE_KEY (HTTP ${res.statusCode})`);
      }
      try {
        socket.terminate();
      } catch {
        /* noop */
      }
      if (!authRejected) this.scheduleReconnect();
    });

    socket.on('open', () => {
      if (this.stopped) return;
      const isReconnect = this.connectedAt !== null;
      this.reconnectAttempts = 0;
      this.currentBackoffMs = 0;
      this.capLogged = false;
      if (isReconnect) {
        this.reconnectCount += 1;
        this.lastReconnectAt = new Date(this.now()).toISOString();
      }
      this.connectedAt = new Date(this.now()).toISOString();
      this.disconnectedAt = null;
      this.status = 'online';
      this.flushSuppressedWarnings('reconnect');

      // Новое поколение соединения — свежие снапшоты, старые seq не действуют.
      for (const entry of this.entries.values()) entry.lastSeq = null;

      const subscribed: string[] = [];
      for (const entry of this.entries.values()) {
        const { product, version, partition } = entry.def;
        socket.send(pack({ op: 'sub', product, version, partition }));
        subscribed.push(product);
      }
      console.log(`[TimeMachine] online${isReconnect ? ' (reconnected)' : ''}, subscribed: ${subscribed.join(', ')}`);
      this.startPing();
    });

    socket.on('pong', () => {
      if (this.pongTimer) {
        clearTimeout(this.pongTimer);
        this.pongTimer = null;
      }
      if (!this.stopped && this.status === 'online' && this.pingSentAt > 0) {
        this.latencyMs = Math.max(0, this.now() - this.pingSentAt);
      }
    });

    socket.on('message', (data: Buffer, isBinary: boolean) => {
      if (this.stopped) return;
      this.handleRawMessage(data, isBinary);
    });

    socket.on('error', (err: Error) => {
      // ws всегда следом эмитит close (или unexpected-response). Заголовки не логируем.
      if (!this.stopped && this.status !== 'auth_error') {
        this.warnThrottled('socket_error', err?.message || 'socket error');
      }
    });

    socket.on('close', (code: number) => {
      this.stopPing();
      this.latencyMs = undefined;
      this.pingSentAt = 0;
      if (!this.stopped && !authRejected && this.status !== 'auth_error') {
        this.scheduleReconnect(code);
      }
    });
  }

  private scheduleReconnect(closeCode?: number): void {
    if (this.stopped || this.status === 'auth_error' || this.reconnectTimer) return;
    this.status = 'reconnecting';
    this.disconnectedAt = new Date(this.now()).toISOString();
    this.latencyMs = undefined;
    this.pingSentAt = 0;
    const base = Math.min(1000 * 2 ** this.reconnectAttempts, MAX_BACKOFF_MS);
    const jitter = Math.floor(this.random() * 500);
    this.currentBackoffMs = base + jitter;
    this.reconnectAttempts += 1;

    if (base >= MAX_BACKOFF_MS) {
      if (!this.capLogged) {
        this.capLogged = true;
        console.warn(`[TimeMachine] reconnecting: backoff reached cap ${MAX_BACKOFF_MS}ms`);
      }
    } else if (this.reconnectAttempts === 1) {
      console.warn(`[TimeMachine] reconnecting: connection lost${closeCode ? ` (code ${closeCode})` : ''}, retry in ${this.currentBackoffMs}ms`);
    }

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      const key = (process.env.TIMEMACHINE_KEY || '').trim();
      if (!key || this.stopped) return;
      this.connect(key);
    }, this.currentBackoffMs);
  }

  private startPing(): void {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      if (this.stopped || this.status !== 'online' || !this.ws) return;
      try {
        this.pingSentAt = this.now();
        const pingSocket = this.ws;
        pingSocket.ping();
        if (this.pongTimer) clearTimeout(this.pongTimer);
        this.pongTimer = setTimeout(() => {
          this.pongTimer = null;
          this.warnThrottled('pong_timeout', `no pong within ${PONG_TIMEOUT_MS}ms — terminating stale socket`);
          try {
            pingSocket.terminate();
          } catch {
            /* noop */
          }
        }, PONG_TIMEOUT_MS);
      } catch {
        /* noop */
      }
    }, PING_INTERVAL_MS);
  }

  private stopPing(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }

  private flushSuppressedWarnings(reason: string): void {
    for (const [kind, w] of this.warnState) {
      if (w.suppressed > 0) {
        console.warn(`[TimeMachine] ${kind}: ${w.suppressed} suppressed repeat(s) (${reason})`);
      }
    }
    this.warnState.clear();
  }

  private warnThrottled = (kind: string, detail: string): void => {
    const now = this.now();
    const prev = this.warnState.get(kind);
    if (!prev) {
      this.warnState.set(kind, { suppressed: 0, lastWarnAt: now });
      console.warn(`[TimeMachine] ${kind}: ${detail}`);
      return;
    }
    if (now - prev.lastWarnAt >= WARN_THROTTLE_MS) {
      const suppressed = prev.suppressed;
      prev.suppressed = 0;
      prev.lastWarnAt = now;
      console.warn(`[TimeMachine] ${kind}: ${detail}${suppressed > 0 ? ` (suppressed ${suppressed} repeats)` : ''}`);
    } else {
      prev.suppressed += 1;
    }
  };

  /** Разбор кадра фабрики (вынесен для unit-тестов без сети). */
  handleRawMessage(data: Buffer, isBinary: boolean): void {
    let msg: any;
    try {
      msg = isBinary ? unpack(data) : JSON.parse(data.toString());
    } catch {
      this.warnThrottled('decode_error', 'cannot decode frame');
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    this.messagesTotal += 1;
    this.lastMessageAt = new Date(this.now()).toISOString();

    if (msg.type === 'ack') return;
    if (msg.type === 'error') {
      this.warnThrottled('factory_error', String(msg.code || 'unknown'));
      return;
    }

    const entry = typeof msg.product === 'string' ? this.entries.get(msg.product) : undefined;
    if (!entry) return;

    const onAnomaly: AnomalyHandler = (kind, detail) => this.warnThrottled(kind, detail);
    const hasFiniteSeq = Number.isFinite(msg.seq);

    if (msg.type === 'snapshot') {
      const applied = entry.def.onSnapshot(msg.payload, entry.state, onAnomaly);
      // Битый снапшот lastSeq не трогает; снапшот без конечного seq применяем,
      // но счётчик не сбрасываем (консервативно против старых дельт).
      if (applied && hasFiniteSeq) entry.lastSeq = msg.seq;
      else if (!hasFiniteSeq) this.warnThrottled('bad_seq', `snapshot ${entry.def.product} without finite seq`);
      return;
    }

    if (msg.type === 'delta') {
      if (!hasFiniteSeq) {
        this.deltasDroppedStale += 1;
        this.warnThrottled('bad_seq', `delta ${entry.def.product} without finite seq`);
        return;
      }
      const prevSeq = entry.lastSeq ?? -Infinity;
      if (msg.seq <= prevSeq) {
        this.deltasDroppedStale += 1;
        return;
      }
      const applied = entry.def.onDelta(msg.payload, entry.state, onAnomaly);
      if (applied) {
        entry.lastSeq = msg.seq;
        this.deltasApplied += 1;
      } else {
        this.deltasDroppedStale += 1;
      }
    }
  }

  getStatus(): TimeMachineStatus {
    const key = process.env.TIMEMACHINE_KEY;
    const monsters = this.entries.get('level2monsters')?.state;
    const realtimeStreams = Array.from(this.entries.values()).map((entry) => {
      const meta = entry.def.getMeta(entry.state);
      return {
        ...entry.def.describe(),
        last_seq: entry.lastSeq,
        updated_at: meta.updated_at,
        row_count: meta.row_count,
      };
    });
    return {
      status: this.status,
      key_configured: Boolean(key && key.trim()),
      key_mask: maskApiKey(key),
      endpoint: this.endpoint,
      transport: 'MessagePack · TLS',
      ...(this.latencyMs !== undefined ? { latency_ms: this.latencyMs } : {}),
      connected_at: this.connectedAt,
      disconnected_at: this.disconnectedAt,
      last_reconnect_at: this.lastReconnectAt,
      reconnect_count: this.reconnectCount,
      backoff_ms: this.currentBackoffMs,
      last_message_at: this.lastMessageAt,
      messages_total: this.messagesTotal,
      deltas_applied: this.deltasApplied,
      deltas_dropped_stale: this.deltasDroppedStale,
      evictions_total: monsters?.evictions_total ?? 0,
      // calendar живёт в отдельном загрузчике (calendarFetcher), но виден в админке
      streams: [...realtimeStreams, getCalendarSyncStatus()],
    };
  }

  getRows(product: string): { rows: unknown[]; updated_at: string | null } {
    const entry = this.entries.get(product);
    if (!entry) return { rows: [], updated_at: null };
    const view = entry.def.getRows(entry.state);
    return { rows: view.rows, updated_at: view.updated_at };
  }
}

/** Singleton на процесс бэкенда (реплика = 1). */
export const timeMachineClient = new TimeMachineClient();

export function startTimeMachine(): void {
  timeMachineClient.start();
}

export function stopTimeMachine(): void {
  timeMachineClient.stop();
}

export function getTimeMachineStatus(): TimeMachineStatus {
  return timeMachineClient.getStatus();
}
