/**
 * =============================================================================
 * PULSE — ТЗ-256: GET /api/market/index-quote (IMOEX через MOEX ISS)
 * =============================================================================
 *
 * Прогон: USE_SQLITE=true npx ts-node --transpile-only src/tests/indexQuote.tz256.test.ts
 *
 * Покрытие:
 *   - парсинг реальной схемы индексов MOEX ISS (CURRENTVALUE + LASTCHANGEPRC);
 *   - fallback на биржевые поля LAST + LASTCHANGEPRCNT;
 *   - кэш 60 с (повторный HTTP-запрос не дёргает ISS);
 *   - ошибка/таймаут ISS → HTTP 502 { error }, процесс не падает;
 *   - TLS-агент сохраняет строгую проверку сертификатов (rejectUnauthorized !== false).
 */

process.env.USE_SQLITE = 'true';
process.env.JWT_SECRET = 'tz256-test-secret';

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean, detail?: any) {
  if (cond) { passed++; console.log(`  ok  ${name}`); }
  else { failed++; console.error(`  FAIL ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`); }
}

async function main(): Promise<void> {
  const axios = (await import('axios')).default;
  const express = (await import('express')).default;
  const { moexHttpsAgent, getIndexQuote } = await import('../services/market/moexIssAdapter');
  const marketPublicRouter = (await import('../routes/marketPublic')).default;

  check('TLS-агент НЕ отключает проверку сертификатов',
    moexHttpsAgent.options.rejectUnauthorized !== false, moexHttpsAgent.options.rejectUnauthorized);

  const origGet = axios.get;
  let issCalls = 0;
  let mode: 'index' | 'stock-fields' | 'error' = 'index';

  axios.get = (async (url: string, config: any) => {
    if (String(url).includes('/markets/index/securities/IMOEX')) {
      issCalls++;
      check(`запрос к ISS идёт через moexHttpsAgent (${issCalls})`, config?.httpsAgent === moexHttpsAgent);
      if (mode === 'error') throw new Error('timeout of 8000ms exceeded');
      if (mode === 'stock-fields') {
        return {
          data: {
            marketdata: {
              columns: ['SECID', 'LAST', 'LASTCHANGEPRCNT'],
              data: [['IMOEX', 2200.5, 0.4]],
            },
          },
        };
      }
      // Реальная схема markets/index (замер 2026-12-11): LAST отсутствует
      return {
        data: {
          marketdata: {
            columns: ['SECID', 'BOARDID', 'LASTVALUE', 'CURRENTVALUE', 'LASTCHANGEPRC', 'PREV_DAY_CLOSE_CHANGEPRC'],
            data: [['IMOEX', 'SNDX', 2243.7, 2212.31, -1.4, -1.38]],
          },
        },
      };
    }
    return origGet(url, config);
  }) as any;

  const app = express();
  app.use('/api/market', marketPublicRouter);
  const server = app.listen(0);
  await new Promise(r => server.once('listening', r));
  const url = `http://127.0.0.1:${(server.address() as any).port}/api/market/index-quote`;

  try {
    const q1 = await getIndexQuote();
    check('getIndexQuote: реальная схема индекса (CURRENTVALUE + LASTCHANGEPRC)',
      q1.value === 2212.31 && q1.changePct === -1.4, q1);

    const r1 = await fetch(url);
    const j1: any = await r1.json();
    check('GET /index-quote: 200 + { value, changePct } (из кэша адаптера, ISS не дёргался повторно)',
      r1.status === 200 && j1.value === 2212.31 && j1.changePct === -1.4 && issCalls === 1,
      { status: r1.status, j1, issCalls });

    const r2 = await fetch(url);
    check('GET /index-quote: повтор — X-Cache: hit, ISS не вызывается',
      r2.headers.get('x-cache') === 'hit' && issCalls === 1, { cache: r2.headers.get('x-cache'), issCalls });

    mode = 'stock-fields';
    const q2 = await getIndexQuote('IMOEX_TEST');
    check('getIndexQuote: fallback на LAST + LASTCHANGEPRCNT',
      q2.value === 2200.5 && q2.changePct === 0.4, q2);

    mode = 'error';
    let threw = false;
    try { await getIndexQuote('IMOEX_ERR'); } catch { threw = true; }
    check('getIndexQuote: ошибка ISS → throw (без кэширования ошибки)', threw);

    // Для проверки 502 на роуте сбрасываем модульный кэш роута через отдельный secid нельзя —
    // проверяем 502 на свежем инстансе роутера после истечения TTL роута через подмену Date.now.
    const realNow = Date.now;
    Date.now = () => realNow() + 61_000;
    try {
      const r3 = await fetch(url);
      const j3: any = await r3.json();
      check('GET /index-quote: недоступность ISS → 502 { error }',
        r3.status === 502 && typeof j3.error === 'string', { status: r3.status, j3 });
    } finally {
      Date.now = realNow;
    }
  } finally {
    axios.get = origGet;
    server.close();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

export {};
