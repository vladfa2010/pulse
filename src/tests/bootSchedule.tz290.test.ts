/**
 * =============================================================================
 * PULSE — ТЗ-290 Задача 1/3: bootSchedule (тихое окно, boot-grace, BootReport)
 * =============================================================================
 *
 * Критерии ТЗ-290 §6:
 *   2. Первые тики контуров по таблице (grep '[Boot] first tick').
 *   4. [BootReport] приходит через ~25 мин после рестарта.
 *   3. Ротация .cpuprofile оставляет 3 последних.
 *
 * Покрытие:
 *   - isBootQuiet / isBootGrace: границы окна (env BOOT_QUIET_MIN/BOOT_GRACE_MIN);
 *   - afterBootQuiet: лог-маркер `[Boot] first tick`, не firing при shuttingDown;
 *   - bootGraceBatchCap: min(обычный, reference/2) в grace, обычный вне;
 *   - rotateCpuProfiles: ротация 3 последних .cpuprofile (tmp-каталог);
 *   - buildBootReport: фазы listen/migrations, maxRss, пулы.
 *
 * Без PostgreSQL: модуль не имеет зависимостей от config/db.
 * Перечитываем bootSchedule из require.cache при смене env (паттерн dbPools.tz289).
 *
 * Запуск: npx ts-node src/tests/bootSchedule.tz290.test.ts
 */

// ─── Env ДО любых require ───────────────────────────────────────────────────
process.env.BOOT_QUIET_MIN = '0.05';   // 3 сек — тихое окно
process.env.BOOT_GRACE_MIN = '1';      // 60 сек — boot-grace (тест идёт ~15с)

// ─── Test runner ────────────────────────────────────────────────────────────
let passed = 0;
let failed = 0;
const ok = (name: string) => { passed++; console.log(`  PASS  ${name}`); };
const bad = (name: string, detail?: any) => {
  failed++;
  console.log(`  FAIL  ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`);
};
function check(name: string, cond: boolean, detail?: any) {
  if (cond) ok(name); else bad(name, detail);
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function freshBootSchedule() {
  for (const key of Object.keys(require.cache)) {
    if (key.includes('services/bootSchedule')) delete require.cache[key];
  }
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require('../services/bootSchedule');
}

/** Перехват console.log: возвращает список строк и функцию restore(). */
function captureLogs(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: any[]) => { lines.push(args.map(String).join(' ')); };
  return { lines, restore: () => { console.log = orig; } };
}

async function main() {
  console.log('── 1. Константы окна из env ─────────────────────────────────────');
  const bs = freshBootSchedule();
  check('BOOT_QUIET_MIN=0.05 из env', bs.BOOT_QUIET_MIN === 0.05, bs.BOOT_QUIET_MIN);
  check('BOOT_GRACE_MIN=1 из env', bs.BOOT_GRACE_MIN === 1, bs.BOOT_GRACE_MIN);
  check('BOOT_REPORT_MIN default 25', bs.BOOT_REPORT_MIN === 25, bs.BOOT_REPORT_MIN);
  check('bootTs ≈ now на загрузке модуля', Math.abs(Date.now() - bs.bootTs) < 2000, Date.now() - bs.bootTs);

  console.log('── 2. isBootQuiet: границы окна ─────────────────────────────────');
  const quietMs = 0.05 * 60_000;
  check('isBootQuiet(now=bootTs) → true', bs.isBootQuiet(bs.bootTs) === true);
  check('isBootQuiet(now=bootTs+quietMs-1) → true', bs.isBootQuiet(bs.bootTs + quietMs - 1) === true);
  check('isBootQuiet(now=bootTs+quietMs) → false (граница)', bs.isBootQuiet(bs.bootTs + quietMs) === false);
  check('isBootQuiet(now=bootTs+quietMs+60000) → false', bs.isBootQuiet(bs.bootTs + quietMs + 60_000) === false);

  console.log('── 3. isBootGrace: границы окна ─────────────────────────────────');
  const graceMs = 1 * 60_000;
  check('isBootGrace(now=bootTs) → true', bs.isBootGrace(bs.bootTs) === true);
  check('isBootGrace(now=bootTs+graceMs-1) → true', bs.isBootGrace(bs.bootTs + graceMs - 1) === true);
  check('isBootGrace(now=bootTs+graceMs) → false (граница)', bs.isBootGrace(bs.bootTs + graceMs) === false);
  check('quiet ⊂ grace: grace длиннее quiet', graceMs > quietMs);

  console.log('── 4. afterBootQuiet: лог-маркер и firing ───────────────────────');
  {
    let fired = 0;
    const cap = captureLogs();
    bs.afterBootQuiet('warmPublicEfficiency', () => { fired++; }, 0.05); // quiet(3с)+0.05мин(3с)=6с
    const markerAtSchedule = cap.lines.some(l => l.includes('[Boot] first tick'));
    check('маркер НЕ пишется в момент планирования (только при тике)', markerAtSchedule === false, cap.lines);
    await sleep(7000);
    cap.restore();
    check('fn вызвана после quiet+offset', fired === 1, fired);
    check('лог `[Boot] first tick warmPublicEfficiency at +0.1min`', cap.lines.some(l =>
      l.includes('[Boot] first tick warmPublicEfficiency') && l.includes('at +0.1min')), cap.lines);
  }

  console.log('── 5. afterBootQuiet: не firing при shuttingDown ─────────────────');
  {
    let fired = 0;
    const cap = captureLogs();
    const t = bs.afterBootQuiet('deferredAnalyzeNews', () => { fired++; }, 0.05, () => true);
    await sleep(7000);
    cap.restore();
    clearTimeout(t);
    check('fn НЕ вызвана при shuttingDown', fired === 0, fired);
    check('лог skip с именем контура', cap.lines.some(l =>
      l.includes('first tick deferredAnalyzeNews') && l.includes('shutdown')), cap.lines);
  }

  console.log('── 6. bootGraceBatchCap: cap = min(обычный, reference/2) ────────');
  check('в grace: cap(200,200) = 100', bs.bootGraceBatchCap(200, 200, Date.now()) === 100);
  check('в grace: cap(15,200) = 15 (обычный меньше половины)', bs.bootGraceBatchCap(15, 200, Date.now()) === 15);
  check('в grace: cap(500,200) = 100 (половина меньше)', bs.bootGraceBatchCap(500, 200, Date.now()) === 100);
  check('после grace: обычный батч', bs.bootGraceBatchCap(200, 200, bs.bootTs + graceMs) === 200);
  check('после grace: без изменений для 500', bs.bootGraceBatchCap(500, 200, bs.bootTs + graceMs + 1) === 500);

  console.log('── 7. logBootGraceOnce: один раз на контур ──────────────────────');
  {
    const cap = captureLogs();
    const r1 = bs.logBootGraceOnce('news-processor', ' chunk=5');
    const r2 = bs.logBootGraceOnce('news-processor', ' chunk=5');
    cap.restore();
    check('оба вызова видят grace → true', r1 === true && r2 === true);
    check('лог `[BootGrace] active (news-processor)` ровно один', cap.lines.filter(l => l.includes('[BootGrace] active (news-processor)')).length === 1, cap.lines);
    check('контур-суффикс в логе', cap.lines.some(l => l.includes('chunk=5')));
  }

  console.log('── 8. rotateCpuProfiles: держит 3 последних ─────────────────────');
  {
    const fs = require('fs');
    const path = require('path');
    const os = require('os');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tz290-prof-'));
    for (let i = 1; i <= 5; i++) {
      const f = path.join(dir, `CPU.20261226_${i}.cpuprofile`);
      fs.writeFileSync(f, '{}');
      const t = new Date(Date.now() - (5 - i) * 60_000);
      fs.utimesSync(f, t, t);
    }
    fs.writeFileSync(path.join(dir, 'not-a-profile.txt'), 'x'); // не трогаем
    const deleted = bs.rotateCpuProfiles(dir, 3);
    const remaining = fs.readdirSync(dir).filter((f: string) => f.endsWith('.cpuprofile')).sort();
    check('удалено 2 старших', deleted.length === 2, deleted);
    check('осталось 3 .cpuprofile', remaining.length === 3, remaining);
    check('остались самые свежие (4,5 + ещё один свежий)', remaining.some((f: string) => f.includes('_5')) && remaining.some((f: string) => f.includes('_4')), remaining);
    check('сторонний файл не тронут', fs.existsSync(path.join(dir, 'not-a-profile.txt')));
    check('несуществующий каталог → [], без throw', JSON.stringify(bs.rotateCpuProfiles(path.join(dir, 'nope'))) === '[]');
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('── 9. buildBootReport: фазы, RSS, пулы ──────────────────────────');
  {
    bs.markBootEvent('listen');
    bs.markBootEvent('migrations');
    const report = bs.buildBootReport([
      { name: 'web', max: 10, totalCount: 3, idleCount: 2, waitingCount: 0, acquireTimeouts: 0 },
      { name: 'bg', max: 25, totalCount: 20, idleCount: 18, waitingCount: 1, acquireTimeouts: 2 },
    ]);
    check('префикс [BootReport]', report.startsWith('[BootReport]'));
    check('фаза listen отмечена (+Ns)', /listen=\+\d+s/.test(report), report);
    check('фаза migrations отмечена (+Ns)', /migrations=\+\d+s/.test(report), report);
    check('quiet=0.05min в отчёте', report.includes('quiet=0.05min'), report);
    check('maxRss присутствует (VmHWM на macOS не читается → n/a допустимо)',
      /maxRss=(\d+MB|n\/a)/.test(report), report);
    check('пул web с waiting/acquireTimeouts', report.includes('web:{max=10') && report.includes('acquireTimeouts=0'), report);
    check('пул bg с acquireTimeouts=2', report.includes('bg:{max=25') && report.includes('acquireTimeouts=2'), report);
    check('первая метка не перезаписывается', (() => {
      const before = bs.getBootEvents().get('listen');
      bs.markBootEvent('listen', Date.now() + 99999);
      return bs.getBootEvents().get('listen') === before;
    })());
  }

  console.log('── 10. scheduleBootReport: firing с getPoolMetrics ──────────────');
  {
    const cap = captureLogs();
    bs.scheduleBootReport({
      getPoolMetrics: () => [{ name: 'web', max: 10, totalCount: 1, idleCount: 1, waitingCount: 0, acquireTimeouts: 0 }],
      delayMin: 0.001, // ~60мс — форсируем для теста
    });
    await sleep(400);
    cap.restore();
    check('[BootReport] записан по таймеру', cap.lines.some(l => l.startsWith('[BootReport]')), cap.lines);
  }

  console.log('── 11. Дефолты окна без env (паттерн прод-контракта) ────────────');
  {
    const savedQ = process.env.BOOT_QUIET_MIN;
    const savedG = process.env.BOOT_GRACE_MIN;
    delete process.env.BOOT_QUIET_MIN;
    delete process.env.BOOT_GRACE_MIN;
    const bs2 = freshBootSchedule();
    check('BOOT_QUIET_MIN default 10', bs2.BOOT_QUIET_MIN === 10, bs2.BOOT_QUIET_MIN);
    check('BOOT_GRACE_MIN default 20', bs2.BOOT_GRACE_MIN === 20, bs2.BOOT_GRACE_MIN);
    check('isBootQuiet(now=bootTs+10мин-1с) → true', bs2.isBootQuiet(bs2.bootTs + 10 * 60_000 - 1000) === true);
    check('isBootQuiet(now=bootTs+10мин) → false', bs2.isBootQuiet(bs2.bootTs + 10 * 60_000) === false);
    check('isBootGrace(now=bootTs+20мин) → false', bs2.isBootGrace(bs2.bootTs + 20 * 60_000) === false);
    process.env.BOOT_QUIET_MIN = savedQ;
    process.env.BOOT_GRACE_MIN = savedG;
    freshBootSchedule(); // вернуть закэшированный модуль с тестовыми env
  }
}

main()
  .then(() => {
    console.log(`\n══ bootSchedule.tz290: ${passed} passed, ${failed} failed ══`);
    process.exit(failed > 0 ? 1 : 0);
  })
  .catch((err) => {
    console.error('UNEXPECTED:', err);
    process.exit(1);
  });

// Модуль — чтобы локальные имена (passed/failed/check/...) не ушли
// в глобальную область и пересекутся с другими *.test.ts без ES-import.
export {};
