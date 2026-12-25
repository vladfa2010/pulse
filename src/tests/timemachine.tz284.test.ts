/**
 * =============================================================================
 * PULSE — ТЗ-284: unit-тесты volume-потоков (volumeDay/Hour/15m)
 * =============================================================================
 *
 * Запуск: npx ts-node src/tests/timemachine.tz284.test.ts
 * Без сети и БД — только редьюсеры streams.ts.
 */

import {
  volumeDayStream,
  volumeHourStream,
  volume15mStream,
  VolumeState,
  VOLUME_CAP,
  VOLUME_WARN_THRESHOLD,
} from '../services/timemachine/streams';

let passed = 0;
let failed = 0;
const ok = (name: string) => { passed++; console.log(`  PASS  ${name}`); };
const bad = (name: string, detail?: any) => { failed++; console.log(`  FAIL  ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`); };
function check(name: string, cond: boolean, detail?: any) {
  if (cond) ok(name); else bad(name, detail);
}

const vRow = (symbol: string, overrides: Record<string, unknown> = {}) => ({
  symbol,
  ticker: symbol.split('@')[0],
  name: symbol,
  volume: 1_000_000,
  avg7d: 500_000,
  dayRatio: 2.5,
  hourVol: 100_000,
  hourRatio: 3.1,
  m15Vol: 10_000,
  m15Ratio: 4.2,
  ...overrides,
});

async function main() {
  console.log('── 1. Snapshot и replace-дельта ──────────────────────────────────');
  {
    const state: VolumeState = volumeDayStream.createState();
    const anomalies: string[] = [];
    const onA = (k: string) => anomalies.push(k);

    check('пустое состояние', state.rows.length === 0 && state.updated_at === null);
    volumeDayStream.onSnapshot({ rows: [vRow('SBER@MISX'), vRow('GAZP@MISX')] }, state, onA);
    check('snapshot применён (2 строки)', state.rows.length === 2);
    check('updated_at выставлен', typeof state.updated_at === 'string');
    check('числа нормализованы', state.rows[0].dayRatio === 2.5 && state.rows[0].volume === 1_000_000);

    volumeDayStream.onDelta({ action: 'replace', rows: [vRow('LKOH@MISX')] }, state, onA);
    check('replace заменяет набор', state.rows.length === 1 && state.rows[0].symbol === 'LKOH@MISX');

    const okDelta = volumeDayStream.onDelta({ action: 'replace', rows: [vRow('A@MISX')] }, state, onA);
    check('replace возвращает true', okDelta === true);
    const badDelta = volumeDayStream.onDelta({ action: 'add', row: vRow('B@MISX') }, state, onA);
    check('не-replace дельта отклонена (false + bad_action)', badDelta === false && anomalies.includes('bad_action'));
  }

  console.log('── 2. Отклонение невалидных строк ────────────────────────────────');
  {
    const state: VolumeState = volumeHourStream.createState();
    const anomalies: string[] = [];
    const onA = (k: string) => anomalies.push(k);
    volumeHourStream.onSnapshot({ rows: [
      vRow('OK@MISX'),
      vRow('BAD1@MISX', { dayRatio: 'abc' }),
      vRow('BAD2@MISX', { volume: NaN }),
      vRow('BAD3@MISX', { symbol: '' }),
      vRow('BAD4@MISX', { m15Ratio: null }),
      { ...vRow('BAD5@MISX'), ticker: 42 },
    ] }, state, onA);
    check('валидная строка прошла', state.rows.length === 1 && state.rows[0].symbol === 'OK@MISX');
    check('5 невалидных отклонены с bad_row', anomalies.filter((k) => k === 'bad_row').length >= 1);
    check('строковые числа принимаются', volumeHourStream.onSnapshot({ rows: [vRow('S@MISX', { dayRatio: '2.75' })] }, state, onA) && state.rows[0].dayRatio === 2.75);
  }

  console.log('── 3. Порог-предупреждение и кап 1000 ────────────────────────────');
  {
    const state: VolumeState = volume15mStream.createState();
    const anomalies: string[] = [];
    const onA = (k: string, d?: string) => anomalies.push(`${k}:${d ?? ''}`);

    const warnRows = Array.from({ length: VOLUME_WARN_THRESHOLD + 1 }, (_, i) => vRow(`W${i}@MISX`));
    volume15mStream.onSnapshot({ rows: warnRows }, state, onA);
    check(`over_guard при > ${VOLUME_WARN_THRESHOLD}`, anomalies.some((a) => a.startsWith('over_guard')));
    check('warn-набор целиком влез', state.rows.length === VOLUME_WARN_THRESHOLD + 1);

    const capRows = Array.from({ length: VOLUME_CAP + 100 }, (_, i) => vRow(`C${i}@MISX`));
    anomalies.length = 0;
    volume15mStream.onSnapshot({ rows: capRows }, state, onA);
    check(`кап ${VOLUME_CAP}`, state.rows.length === VOLUME_CAP, state.rows.length);
    check('cap_eviction зафиксирован', anomalies.some((a) => a.startsWith('cap_eviction')));
  }

  console.log('── 4. Три продукта зарегистрированы независимо ───────────────────');
  {
    const d = volumeDayStream.describe();
    const h = volumeHourStream.describe();
    const m = volume15mStream.describe();
    check('products volumeDay/Hour/15m', d.product === 'volumeDay' && h.product === 'volumeHour' && m.product === 'volume15m');
    const s1: VolumeState = volumeDayStream.createState();
    const s2: VolumeState = volumeHourStream.createState();
    volumeDayStream.onSnapshot({ rows: [vRow('X@MISX')] }, s1);
    volumeHourStream.onSnapshot({ rows: [vRow('Y@MISX'), vRow('Z@MISX')] }, s2);
    check('состояния независимы', s1.rows.length === 1 && s2.rows.length === 2);
    const meta = volumeDayStream.getMeta(s1);
    check('getMeta совпадает с getRows', meta.row_count === volumeDayStream.getRows(s1).row_count);
  }

  console.log(`\n${failed === 0 ? 'ALL PASSED' : 'FAILED'} — ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
