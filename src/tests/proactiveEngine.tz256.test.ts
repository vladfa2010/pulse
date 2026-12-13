/**
 * =============================================================================
 * PULSE — ТЗ-256: unit-тесты Proactive engine (запрос, свежесть, SSRF, настройки)
 * =============================================================================
 *
 * Запуск: npx ts-node src/tests/proactiveEngine.tz256.test.ts
 */

import http from 'http';
import { buildProactiveQuery, isFreshEnough, isHttpSuccess, parseEnrichedData } from '../services/proactiveEngine';
import { isPrivateIp, isBlockedDomain, safeFetch, requestOnce, SafeFetchError } from '../services/safeFetch';
import { isValidFeedXml } from '../services/rssFetcher';
import { setProactiveSettings, ProactiveValidationError } from '../services/proactiveSettings';

let passed = 0;
let failed = 0;
const ok = (name: string) => { passed++; console.log(`  PASS  ${name}`); };
const bad = (name: string, detail?: any) => { failed++; console.log(`  FAIL  ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`); };
function check(name: string, cond: boolean, detail?: any) {
  if (cond) ok(name); else bad(name, detail);
}

async function main() {
  // ─── 1. buildProactiveQuery ──────────────────────────────────────────────
  {
    const tag = {
      tag_id: 'seligdar',
      tag_name: 'Селигдар',
      enriched_data: JSON.stringify({ ticker: 'SELG', synonyms_ru: ['ПАО Селигдар', 'Seligdar', 'золото Якутии', 'лишний4'] }),
      proactive_prompt: 'золотодобыча',
      proactive_rss: null,
    };
    const q = buildProactiveQuery(tag, '{tag_name} {ticker} {synonyms} {prompt}');
    check('шаблон раскрывает все 4 плейсхолдера, synonyms — первые 3',
      q === 'Селигдар SELG ПАО Селигдар Seligdar золото Якутии золотодобыча', q);
  }
  {
    const q = buildProactiveQuery(
      { tag_id: 'x', tag_name: 'Тест', enriched_data: null, proactive_prompt: null, proactive_rss: null },
      '  {tag_name}   {ticker}\n {synonyms}  ',
    );
    check('пустые плейсхолдеры схлопываются в один пробел', q === 'Тест', q);
  }
  {
    const longPrompt = 'а'.repeat(900);
    const q = buildProactiveQuery(
      { tag_id: 'x', tag_name: 'Тест', enriched_data: {}, proactive_prompt: longPrompt, proactive_rss: null },
      '{prompt}',
    );
    check('cap итогового запроса — 500 символов', q.length === 500, q.length);
  }
  {
    const q = buildProactiveQuery(
      { tag_id: 'x', tag_name: '', enriched_data: 'not json', proactive_prompt: null, proactive_rss: null },
      '{tag_name} {prompt}',
    );
    check('битый enriched_data + пустой тег → пустой запрос (skipped_empty_query)', q === '', q);
    check('parseEnrichedData(null) → {}', Object.keys(parseEnrichedData(null)).length === 0);
  }

  // ─── 2. isFreshEnough ────────────────────────────────────────────────────
  {
    const now = Date.now();
    check('свежая дата проходит', isFreshEnough(new Date(now - 3600_000).toISOString(), 7));
    check('старая дата отсекается', !isFreshEnough(new Date(now - 10 * 86_400_000).toISOString(), 7));
    check('date=null проходит к гейту', isFreshEnough(null, 7));
    check('NaN-дата проходит к гейту', isFreshEnough('не дата', 7));
    check('maxAgeDays=0 выключает фильтр возраста', isFreshEnough('2020-01-01', 0));
  }

  // ─── 2.1. isHttpSuccess (не-2xx при пробе → rejected_unreachable) ────────
  {
    check('HTTP 200 и 204 — успех', isHttpSuccess(200) && isHttpSuccess(204));
    check('HTTP 301/404/500 — не успех (не идут на платный гейт)', !isHttpSuccess(301) && !isHttpSuccess(404) && !isHttpSuccess(500));
  }

  // ─── 3. SSRF: isPrivateIp ────────────────────────────────────────────────
  {
    const privateIps = [
      '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1',
      '169.254.169.254', '0.0.0.0', '100.64.0.1', '192.0.0.1', '198.18.0.1',
      '224.0.0.1', '240.0.0.1', '::1', '::', 'fc00::1', 'fd12::1', 'fe80::1', 'ff02::1',
      '::ffff:127.0.0.1', '::ffff:a9fe:a9fe',
    ];
    for (const ip of privateIps) {
      check(`приватный/служебный IP заблокирован: ${ip}`, isPrivateIp(ip));
    }
    for (const ip of ['8.8.8.8', '1.1.1.1', '172.15.0.1', '172.32.0.1', '2606:4700:4700::1111']) {
      check(`публичный IP разрешён: ${ip}`, !isPrivateIp(ip));
    }
  }

  // ─── 4. blocked_domains ──────────────────────────────────────────────────
  {
    const blocked = ['youtube.com', 'x.com'];
    check('точное совпадение домена', isBlockedDomain('youtube.com', blocked));
    check('поддомен www.youtube.com заблокирован', isBlockedDomain('www.youtube.com', blocked));
    check('notyoutube.com НЕ заблокирован', !isBlockedDomain('notyoutube.com', blocked));
  }

  // ─── 5. isValidFeedXml ───────────────────────────────────────────────────
  {
    check('RSS 2.0 валиден', isValidFeedXml('<?xml version="1.0"?><rss version="2.0"><channel><title>T</title></channel></rss>'));
    check('Atom валиден', isValidFeedXml('<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>T</title></feed>'));
    check('HTML-страница не считается фидом', !isValidFeedXml('<!DOCTYPE html><html><body><rss>fake</rss></body></html>'));
    check('пустая строка не фид', !isValidFeedXml(''));
  }

  // ─── 6. Валидация настроек (до обращения к БД) ───────────────────────────
  const invalidPatches: Array<[string, Record<string, unknown>]> = [
    ['interval_min=3 → 400', { interval_min: 3 }],
    ['interval_min=10081 → 400', { interval_min: 10081 }],
    ['score_threshold=101 → 400', { score_threshold: 101 }],
    ['results_per_query=0 → 400', { results_per_query: 0 }],
    ['max_result_age_days=-1 → 400', { max_result_age_days: -1 }],
    ['tags_per_run=51 → 400', { tags_per_run: 51 }],
    ['blocked_domains="не домен" → 400', { blocked_domains: 'не домен' }],
    ['query_template с {unknown} → 400', { query_template: 'новости {unknown}' }],
    ['query_template без {tag_name}/{prompt} → 400', { query_template: 'свежие новости' }],
    ['пустой patch → 400', {}],
  ];
  for (const [name, patch] of invalidPatches) {
    let threw = false;
    try {
      await setProactiveSettings(patch);
    } catch (err) {
      threw = err instanceof ProactiveValidationError;
    }
    check(name, threw);
  }

  // ─── 7. safeFetch / requestOnce: дедлайн, лимит тела, обходы IP ──────────
  {
    const expectSafeError = async (name: string, fn: () => Promise<unknown>, msgPart: string, maxMs = 1500) => {
      const t0 = Date.now();
      try {
        await Promise.race([
          fn(),
          new Promise((_, rej) => setTimeout(() => rej(new Error('TEST_HANG')), maxMs)),
        ]);
        bad(name, 'ожидалась ошибка, но промис resolve');
      } catch (err: any) {
        const elapsed = Date.now() - t0;
        check(name, err instanceof SafeFetchError && String(err.message).includes(msgPart) && elapsed < maxMs,
          { msg: err?.message, elapsed });
      }
    };

    await expectSafeError('safeFetch блокирует decimal IPv4 (http://2130706433/)', () => safeFetch('http://2130706433/'), 'private host');
    await expectSafeError('safeFetch блокирует [::ffff:127.0.0.1]', () => safeFetch('http://[::ffff:127.0.0.1]/'), 'private host');
    await expectSafeError('safeFetch блокирует домен до сети', () => safeFetch('https://www.youtube.com/feed', { blockedDomains: ['youtube.com'] }), 'blocked domain');

    const server = http.createServer((req, res) => {
      if (req.url === '/ok') {
        res.writeHead(200, { 'Content-Type': 'text/xml' });
        res.end('<rss><channel><title>ok</title></channel></rss>');
      } else if (req.url === '/drip') {
        res.writeHead(200, { 'Content-Type': 'text/xml' });
        const iv = setInterval(() => {
          if (!res.writableEnded) res.write('<item>chunk</item>');
        }, 40);
        res.on('close', () => clearInterval(iv));
      } else if (req.url === '/big') {
        res.writeHead(200, { 'Content-Type': 'text/xml' });
        const iv = setInterval(() => {
          if (!res.writableEnded) res.write('x'.repeat(600));
        }, 20);
        res.on('close', () => clearInterval(iv));
      } else {
        res.writeHead(404).end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as any).port;
    const resolved = { address: '127.0.0.1', family: 4 };

    try {
      const okRes = await requestOnce(new URL(`http://127.0.0.1:${port}/ok`), resolved, {
        deadlineAt: Date.now() + 2000, readBody: true, maxBodyBytes: 10_000,
      });
      check('requestOnce читает валидное тело', okRes.status === 200 && (okRes.body || '').includes('<title>ok</title>'));
      const notFoundRes = await requestOnce(new URL(`http://127.0.0.1:${port}/missing`), resolved, {
        deadlineAt: Date.now() + 2000, readBody: false, maxBodyBytes: 10_000,
      });
      check('HTTP-проба 404 возвращает status=404 без throw → отсекается через isHttpSuccess', notFoundRes.status === 404 && !isHttpSuccess(notFoundRes.status));

      await expectSafeError(
        'requestOnce обрывает slow-drip по общему дедлайну',
        () => requestOnce(new URL(`http://127.0.0.1:${port}/drip`), resolved, {
          deadlineAt: Date.now() + 250, readBody: true, maxBodyBytes: 100_000,
        }),
        'timeout',
      );
      await expectSafeError(
        'requestOnce отклоняет промис при превышении maxBodyBytes (не висит)',
        () => requestOnce(new URL(`http://127.0.0.1:${port}/big`), resolved, {
          deadlineAt: Date.now() + 2000, readBody: true, maxBodyBytes: 1000,
        }),
        'body too large',
      );
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  console.log(`\nproactiveEngine.tz256: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

export {};
