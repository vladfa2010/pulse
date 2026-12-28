/**
 * =============================================================================
 * PULSE — ТЗ-294 v1.2: ротация дампов в backup-nightly.sh — bash-grep тест
 * =============================================================================
 *
 * Контур «Мнения» добавил дампы nightly-opinions-$STAMP.sql.gz. Ротация
 * основного дампа шаблоном nightly-*.sql.gz стала бы матчить и opinions-дампы
 * (двойной отсчёт лимита, преждевременное удаление). Правка: glob
 * nightly-[0-9]*.sql.gz — только датированные основные дампы.
 *
 * Проверяем исходник скрипта напрямую (как живые расписания — без bash-исполнения):
 *   1. Ротация основного дампа использует nightly-[0-9]*.sql.gz (+ .sha256).
 *   2. «Широкого» nightly-*.sql.gz в строках ротации нет.
 *   3. Opinions-дампы ротируются своим glob nightly-opinions-* (не задеты).
 *   4. DAILY_DB/DAILY_OPINIONS — по-прежнему поимённые nightly-$STAMP /
 *      nightly-opinions-$STAMP.
 *
 * Запуск: npx ts-node src/tests/backupNightly.tz294.test.ts
 */

// eslint-disable-next-line @typescript-eslint/no-var-requires
const fs = require('fs');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const path = require('path');

const SCRIPT_PATH = path.resolve(__dirname, '../../scripts/backup/backup-nightly.sh');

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

function main() {
  check('скрипт backup-nightly.sh существует', fs.existsSync(SCRIPT_PATH), SCRIPT_PATH);
  const src: string = fs.readFileSync(SCRIPT_PATH, 'utf-8');
  const lines = src.split('\n');

  const rotationLines = lines.filter((l) => l.includes('ls -1t') && l.includes('xargs'));
  check('строк ротации (ls -1t | xargs) найдено', rotationLines.length >= 5, rotationLines.length);

  check('основной дамп ротируется glob nightly-[0-9]*.sql.gz',
    rotationLines.some((l) => l.includes('"$BACKUP_DIR"/nightly-[0-9]*.sql.gz')));
  check('и его .sha256 — тоже nightly-[0-9]*.sql.gz.sha256',
    rotationLines.some((l) => l.includes('"$BACKUP_DIR"/nightly-[0-9]*.sql.gz.sha256')));
  check('«широкого» nightly-*.sql.gz в ротации нет (не матчит opinions-дампы)',
    !rotationLines.some((l) => l.includes('"$BACKUP_DIR"/nightly-*.sql.gz')));
  check('opinions-дампы ротируются своим glob nightly-opinions-*',
    rotationLines.some((l) => l.includes('"$BACKUP_DIR"/nightly-opinions-*.sql.gz')));
  check('имя основного дампа — nightly-$STAMP.sql.gz (поимённо, датированный)',
    src.includes('DAILY_DB="$BACKUP_DIR/nightly-$STAMP.sql.gz"'));
  check('имя opinions-дампа — nightly-opinions-$STAMP.sql.gz',
    src.includes('DAILY_OPINIONS="$BACKUP_DIR/nightly-opinions-$STAMP.sql.gz"'));
  check('weekly-копия основного дампа — weekly-$STAMP (glob weekly-* не матчит weekly-opinions-*)',
    src.includes('cp "$DAILY_DB" "$BACKUP_DIR/weekly-$STAMP.sql.gz"'));

  console.log('');
  console.log(`Результат: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main();
process.exit(failed > 0 ? 1 : 0);

export {};
