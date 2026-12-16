/**
 * =============================================================================
 * PULSE — ТЗ-278: unit-тесты TimeMachine (streams + client, без сети и БД)
 * =============================================================================
 *
 * Запуск: npx ts-node src/tests/timemachine.tz278.test.ts
 * Эмулятор фабрики существует только здесь (в продовом коде моков нет).
 */

import { EventEmitter } from 'events';
import { pack, unpack } from 'msgpackr';
import {
  monstersStream,
  leadersStream,
  MonsterState,
  LeadersState,
  MONSTERS_CAP,
} from '../services/timemachine/streams';
import { TimeMachineClient, maskApiKey } from '../services/timemachine/client';

let passed = 0;
let failed = 0;
const ok = (name: string) => { passed++; console.log(`  PASS  ${name}`); };
const bad = (name: string, detail?: any) => { failed++; console.log(`  FAIL  ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`); };
function check(name: string, cond: boolean, detail?: any) {
  if (cond) ok(name); else bad(name, detail);
}

const FULL_KEY = 'wp9xudTESTKEY00000000000000000000000026-g';
const ORIGINAL_ENV_KEY = process.env.TIMEMACHINE_KEY;

const mRow = (symbol: string, side: 'bid' | 'ask', price: string, mult: number) => ({
  symbol, side, price, size: '100', mult,
});
const lRow = (symbol: string, pct: number) => ({
  symbol, pct, last: 100, change: 1, turnover: 1000, volume: 10,
});

async function main() {
  console.log('── 1. Маскирование ключа ─────────────────────────────────────────');
  check('маска первые 6 + … + последние 4', maskApiKey(FULL_KEY) === 'wp9xud…26-g', maskApiKey(FULL_KEY));
  check('пустой ключ → null', maskApiKey('') === null && maskApiKey(undefined) === null);
  check('короткий ключ → ***', maskApiKey('abc123') === '***');

  console.log('── 2. Редьюсер монстров ──────────────────────────────────────────');
  {
    const state = monstersStream.createState();
    const anomalies: string[] = [];
    const onA = (k: string) => anomalies.push(k);
    monstersStream.onSnapshot({
      rows: [
        mRow('GTRK@MISX', 'bid', '38.2', 15.9),
        mRow('GTRK@MISX', 'ask', '39.0', 12.1),
        mRow('GTRK@MISX', 'bid', '37.5', 18.4),
      ],
    }, state, onA);
    check('одинаковый symbol на разных ценах/сторонах не схлопывается', state.rows.size === 3, state.rows.size);
    const sorted = monstersStream.getRows(state).rows as Array<{ mult: number }>;
    check('сортировка по mult desc', sorted[0].mult === 18.4 && sorted[2].mult === 12.1);

    monstersStream.onDelta({ action: 'update', row: mRow('GTRK@MISX', 'bid', '38.2', 20.5) }, state, onA);
    check('update существующей строки меняет mult', state.rows.get('GTRK@MISX:bid:38.2')?.mult === 20.5);

    monstersStream.onDelta({ action: 'update', row: mRow('UPRO@MISX', 'ask', '1.0', 11.0) }, state, onA);
    check('update несуществующей трактуется как add', state.rows.has('UPRO@MISX:ask:1.0') && anomalies.includes('update_missing'));

    monstersStream.onDelta({ action: 'remove', row: mRow('UPRO@MISX', 'ask', '1.0', 11.0) }, state, onA);
    check('remove существующей удаляет строку', !state.rows.has('UPRO@MISX:ask:1.0'));

    monstersStream.onDelta({ action: 'remove', row: mRow('NOPE@MISX', 'bid', '1.0', 1) }, state, onA);
    check('remove несуществующей — no-op с аномалией', state.rows.size === 3 && anomalies.includes('remove_missing'));

    monstersStream.onDelta({ action: 'remove', row: { symbol: 'GTRK@MISX', side: 'bid' } }, state, onA);
    check('remove без price удаляет все уровни symbol:side', state.rows.size === 1 && !state.rows.has('GTRK@MISX:bid:38.2'));
  }

  {
    const state: MonsterState = monstersStream.createState();
    const rows = [];
    for (let i = 1; i <= MONSTERS_CAP; i++) rows.push(mRow(`T${i}@MISX`, 'bid', '10', i));
    monstersStream.onSnapshot({ rows }, state);
    check('snapshot на 1000 строк принимается целиком', state.rows.size === MONSTERS_CAP);

    monstersStream.onDelta({ action: 'add', row: mRow('BIG@MISX', 'bid', '10', 5000) }, state);
    check('add сверх cap вытесняет min mult и держит 1000', state.rows.size === MONSTERS_CAP && !state.rows.has('T1@MISX:bid:10') && state.evictions_total === 1);

    monstersStream.onDelta({ action: 'update', row: mRow('BIG2@MISX', 'ask', '10', 6000) }, state);
    check('update→add сверх cap тоже вытесняет min mult', state.rows.size === MONSTERS_CAP && !state.rows.has('T2@MISX:bid:10') && state.evictions_total === 2);
  }

  console.log('── 3. Редьюсер лидеров ───────────────────────────────────────────');
  {
    const state: LeadersState = leadersStream.createState();
    const anomalies: string[] = [];
    const onA = (k: string) => anomalies.push(k);
    const initial = [lRow('A@MISX', 9.7), lRow('B@MISX', -3.2)];
    leadersStream.onSnapshot({ rows: initial }, state, onA);
    check('snapshot сохраняет порядок фабрики', (leadersStream.getRows(state).rows as any[])[0].symbol === 'A@MISX');

    leadersStream.onDelta({ action: 'replace', rows: [lRow('C@MISX', 1.1)] }, state, onA);
    check('replace заменяет массив целиком, не мерджит', state.rows.length === 1 && state.rows[0].symbol === 'C@MISX');

    const big = Array.from({ length: 501 }, (_, i) => lRow(`L${i}@MISX`, i % 2 ? 1 : -1));
    leadersStream.onDelta({ action: 'replace', rows: big }, state, onA);
    check('guard > 500: отдаём как есть + аномалия over_guard', state.rows.length === 501 && anomalies.includes('over_guard'));

    const okUnknown = leadersStream.onDelta({ action: 'merge', rows: [] }, state, onA);
    check('неизвестный action → false (seq не двигаем)', okUnknown === false);
  }

  console.log('── 4. Per-product дедуп и маскирование в client ─────────────────');
  process.env.TIMEMACHINE_KEY = FULL_KEY;
  {
    const client = new TimeMachineClient();
    const send = (msg: unknown) => client.handleRawMessage(pack(msg), true);

    send({ type: 'snapshot', product: 'level2monsters', seq: 100, payload: { rows: [mRow('GTRK@MISX', 'bid', '38.2', 15)] } });
    send({ type: 'snapshot', product: 'leaders', seq: 90, payload: { rows: [lRow('GTRK@MISX', 9.7)] } });
    check('snapshot лидеров с seq=90 не отбрасывается после монстров с seq=100', client.getRows('leaders').rows.length === 1);

    send({ type: 'delta', product: 'level2monsters', seq: 101, payload: { action: 'add', row: mRow('STSBP@MISX', 'bid', '3.985', 15.1) } });
    send({ type: 'delta', product: 'level2monsters', seq: 101, payload: { action: 'add', row: mRow('DUP@MISX', 'bid', '1', 99) } });
    send({ type: 'delta', product: 'level2monsters', seq: 99, payload: { action: 'add', row: mRow('OLD@MISX', 'bid', '1', 99) } });
    check('дельта seq=101 применена, повтор 101 и stale 99 отброшены', client.getRows('level2monsters').rows.length === 2 && client.getStatus().deltas_dropped_stale === 2);

    send({ type: 'delta', product: 'leaders', seq: 95, payload: { action: 'replace', rows: [lRow('NEW@MISX', 5)] } });
    check('дельта лидеров seq=95 применяется по своей шкале seq', (client.getRows('leaders').rows as any[])[0].symbol === 'NEW@MISX');

    send({ type: 'snapshot', product: 'level2monsters', seq: 50, payload: { rows: [mRow('FRESH@MISX', 'ask', '2', 30)] } });
    send({ type: 'delta', product: 'level2monsters', seq: 51, payload: { action: 'add', row: mRow('NEXT@MISX', 'bid', '2', 10) } });
    check('snapshot перезаписывает lastSeq потока (50 → 51)', client.getRows('level2monsters').rows.length === 2);

    const status = client.getStatus();
    check('статус содержит только маску, полный ключ не утекает', status.key_mask === 'wp9xud…26-g' && !JSON.stringify(status).includes(FULL_KEY));
    check('evictions_total и счётчики сообщений на месте', status.messages_total === 8 && status.deltas_applied === 3);
  }

  console.log('── 5. Жизненный цикл сокета (fake WebSocket) ─────────────────────');
  {
    delete process.env.TIMEMACHINE_KEY;
    let factoryCalls = 0;
    const disabled = new TimeMachineClient({ wsFactory: () => { factoryCalls++; throw new Error('no'); } });
    disabled.start();
    check('без TIMEMACHINE_KEY → disabled, сокет не создаётся', disabled.getStatus().status === 'disabled' && factoryCalls === 0);
  }

  {
    process.env.TIMEMACHINE_KEY = FULL_KEY;
    class FakeWs extends EventEmitter {
      sent: Buffer[] = [];
      opts: any;
      terminated = false;
      closed = false;
      constructor(opts: any) { super(); this.opts = opts; }
      send(data: Buffer) { this.sent.push(data); }
      ping() { this.emit('pong'); }
      close() { this.closed = true; }
      terminate() { this.terminated = true; }
    }
    const sockets: FakeWs[] = [];
    const client = new TimeMachineClient({
      random: () => 0,
      wsFactory: (_url, opts) => {
        const s = new FakeWs(opts);
        sockets.push(s);
        return s as any;
      },
    });
    client.start();
    check('при старте статус connecting', client.getStatus().status === 'connecting');
    check('TLS строгий + maxPayload заданы', sockets[0].opts.rejectUnauthorized === true && sockets[0].opts.maxPayload === 8 * 1024 * 1024);

    sockets[0].emit('open');
    const subs = sockets[0].sent.map((b) => unpack(b));
    check('open → две real-time MessagePack-подписки с op=sub (monsters, leaders; calendar — в CalendarFetcher)', client.getStatus().status === 'online' && subs.length === 2 && subs.every((s: any) => s.op === 'sub' && s.version === 1 && s.partition === 'all') && client.getStatus().streams.length === 3, subs);

    sockets[0].emit('close');
    const st = client.getStatus();
    check('close → reconnecting с backoff 1000 мс (jitter=0)', st.status === 'reconnecting' && st.backoff_ms === 1000, st.backoff_ms);

    await new Promise((r) => setTimeout(r, 1050));
    check('после backoff создано новое соединение', sockets.length === 2);
    sockets[1].emit('open');
    check('повторный open → online, reconnect_count=1', client.getStatus().status === 'online' && client.getStatus().reconnect_count === 1);

    sockets[1].emit('unexpected-response', null, { statusCode: 401, resume() {} });
    check('401 на upgrade → auth_error, сокет терминирован', client.getStatus().status === 'auth_error' && sockets[1].terminated);
    await new Promise((r) => setTimeout(r, 1100));
    check('после auth_error бесконечных ретраев нет', sockets.length === 2);
    client.stop();
    check('stop() закрывает активный сокет', sockets[1].closed);
  }

  console.log('── 6. Ревью: NaN/Infinity seq, битый snapshot, валидация чисел ───');
  {
    const client = new TimeMachineClient();
    const send = (msg: unknown) => client.handleRawMessage(pack(msg), true);
    send({ type: 'snapshot', product: 'level2monsters', seq: 100, payload: { rows: [mRow('A@MISX', 'bid', '10', 15)] } });

    send({ type: 'delta', product: 'level2monsters', seq: Infinity, payload: { action: 'add', row: mRow('INF@MISX', 'bid', '1', 99) } });
    send({ type: 'delta', product: 'level2monsters', seq: NaN, payload: { action: 'add', row: mRow('NAN@MISX', 'bid', '1', 99) } });
    send({ type: 'delta', product: 'level2monsters', seq: 101, payload: { action: 'add', row: mRow('OK@MISX', 'bid', '1', 12) } });
    check('seq=Infinity/NaN отброшены и не ломают lastSeq (101 применяется)', client.getRows('level2monsters').rows.length === 2 && client.getStatus().streams[0].last_seq === 101);

    send({ type: 'snapshot', product: 'level2monsters', seq: 200, payload: { rows: 'BAD' } });
    check('битый snapshot не затирает строки и не двигает lastSeq', client.getRows('level2monsters').rows.length === 2 && client.getStatus().streams[0].last_seq === 101);

    send({ type: 'snapshot', product: 'level2monsters', payload: { rows: [mRow('NOSEQ@MISX', 'bid', '5', 20)] } });
    check('snapshot без seq применяет строки, но сохраняет lastSeq', client.getRows('level2monsters').rows.length === 1 && client.getStatus().streams[0].last_seq === 101);

    const mState = monstersStream.createState();
    const badRows: string[] = [];
    const okAdd = monstersStream.onDelta({ action: 'add', row: { symbol: 'X@MISX', side: 'bid', price: 'abc', size: 'x', mult: null } }, mState, (k) => badRows.push(k));
    check('мусорные price/mult монстра отклонены (null не становится 0)', okAdd === false && mState.rows.size === 0 && badRows.includes('bad_row'));

    monstersStream.onSnapshot({ rows: [mRow('A@MISX', 'bid', '10', 5), mRow('B@MISX', 'ask', '11', 6)] }, mState);
    monstersStream.onDelta({ action: 'remove', row: { symbol: 'A@MISX', side: 'bid', price: '' } }, mState);
    check('remove с price="" удаляет по префиксу symbol:side', mState.rows.size === 1 && !mState.rows.has('A@MISX:bid:10'));

    const lState = leadersStream.createState();
    leadersStream.onSnapshot({ rows: [lRow('GOOD@MISX', 1.5), { symbol: 'BAD@MISX', pct: '', last: 'abc', change: 0, turnover: 10, volume: Infinity }] }, lState);
    check('лидер с нечисловыми полями отфильтрован целиком', lState.rows.length === 1 && lState.rows[0].symbol === 'GOOD@MISX');
  }

  {
    const state: MonsterState = monstersStream.createState();
    const rows = Array.from({ length: MONSTERS_CAP }, (_, i) => mRow(`T${i}@MISX`, 'bid', '10', 100 + i));
    monstersStream.onSnapshot({ rows }, state);
    monstersStream.onDelta({ action: 'add', row: mRow('TINY@MISX', 'bid', '10', 1) }, state);
    check('cap 1000: мелкая заявка (mult=1) не вытесняет min из топ-1000 (mult=100)', state.rows.size === MONSTERS_CAP && state.rows.has('T0@MISX:bid:10') && !state.rows.has('TINY@MISX:bid:10'));
  }

  console.log('── 7. Ревью: warnThrottled, 401 до open, stop до open, originalUrl ──');
  {
    let clock = 1_000_000;
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (msg: string) => { warnings.push(String(msg)); };
    try {
      const client = new TimeMachineClient({ now: () => clock, random: () => 0 });
      for (let i = 0; i < 60; i++) (client as any).warnThrottled('bad_row', 'x');
      clock += 60_000;
      (client as any).warnThrottled('bad_row', 'x');
      check('warnThrottled: 59 подавленных + событие на 60-й сек → suppressed 59 (без off-by-one)', warnings.some((w) => w.includes('(suppressed 59 repeats)')), warnings);

      for (let i = 0; i < 3; i++) (client as any).warnThrottled('bad_row', 'x');
      (client as any).flushSuppressedWarnings('reconnect');
      check('warnThrottled: накопленные повторы сбрасываются в лог при reconnect', warnings.some((w) => w.includes('3 suppressed repeat(s) (reconnect)')));
    } finally {
      console.warn = origWarn;
    }
  }

  {
    process.env.TIMEMACHINE_KEY = FULL_KEY;
    class FakeWs extends EventEmitter {
      closed = false;
      terminated = false;
      send() {}
      ping() {}
      close() { this.closed = true; }
      terminate() { this.terminated = true; }
    }
    const sockets: FakeWs[] = [];
    const client = new TimeMachineClient({ random: () => 0, wsFactory: () => { const s = new FakeWs(); sockets.push(s); return s as any; } });
    client.start();
    sockets[0].emit('unexpected-response', null, { statusCode: 401, resume() {} });
    sockets[0].emit('close');
    check('401 ДО open + последующий close → auth_error без ретраев', client.getStatus().status === 'auth_error' && sockets[0].terminated);
    await new Promise((r) => setTimeout(r, 1050));
    check('после 401 до open повторный коннект не создаётся', sockets.length === 1);
    client.stop();

    const client2 = new TimeMachineClient({ random: () => 0, wsFactory: () => { const s = new FakeWs(); sockets.push(s); return s as any; } });
    client2.start();
    sockets[1].emit('open');
    (client2 as any).latencyMs = 15;
    sockets[1].emit('close');
    check('при обрыве latency_ms сбрасывается и выставляется disconnected_at', client2.getStatus().latency_ms === undefined && client2.getStatus().disconnected_at !== null);
    client2.stop();
    sockets[2]?.emit('open');
    check('stop() до open: поздний open игнорируется, reconnect не планируется', client2.getStatus().status !== 'online');
  }

  {
    const { isTimeMachineAdminPath } = require('../middleware/rateLimit');
    check('adminLimiter.skip использует originalUrl при обрезанном req.path', isTimeMachineAdminPath('/api/admin/timemachine/unknown?x=1') === true && isTimeMachineAdminPath('/api/admin/users') === false);
  }

  if (ORIGINAL_ENV_KEY === undefined) delete process.env.TIMEMACHINE_KEY;
  else process.env.TIMEMACHINE_KEY = ORIGINAL_ENV_KEY;

  console.log(`\nИтого: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
