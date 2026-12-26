// Проба ТЗ-288 критерий 3: сверка JS-матчера со старым PG-regex (~* \m\M) на реальном корпусе.
// Запуск: docker cp scripts/maintenance/probe-matcher-parity.js pulse-backend:/tmp/ && docker exec pulse-backend node /tmp/probe-matcher-parity.js <tag_id>

// Parity probe: JS-матчер (ТЗ-288/291) vs старый PG-regex (~* с \m\M) на реальном теге.
(async () => {
  const { Client } = require('/app/node_modules/pg');
  const client = new Client({
    host: process.env.DB_HOST || 'postgres', port: 5432,
    database: process.env.DB_NAME || 'pulse', user: process.env.DB_USER || 'pulse_user',
    password: process.env.DB_PASSWORD,
  });
  await client.connect();
  const tagId = process.argv[2] || 'светофор';
  const tag = await client.query('SELECT keywords FROM user_defined_tags WHERE tag_id=$1', [tagId]);
  const keywords = (tag.rows[0]?.keywords || []).map(k => String(k).toLowerCase()).filter(Boolean);
  console.log('tag', tagId, 'keywords', keywords.length);

  // Старый PG-вариант: (concat) ~* '\m(kw1|kw2)\M'
  const escaped = keywords.map(k => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pgPattern = `\\m(${escaped.join('|')})\\M`;
  const pgRes = await client.query(
    `SELECT count(*)::int AS c FROM news
     WHERE published_at > now() - interval '180 days'
       AND (COALESCE(title_original, title_ru, '') || ' ' || COALESCE(summary_original, summary_ru, '')) ~* $1`,
    [pgPattern]);
  const pgCount = pgRes.rows[0].c;

  // Новый JS-вариант (идентично matchKeywordsCompiled)
  const tm = await import('/app/dist/services/smartTagMatcher.js');
  const { rows } = await client.query(
    `SELECT id, COALESCE(title_original, title_ru, '') || ' ' || COALESCE(summary_original, summary_ru, '') AS text
     FROM news WHERE published_at > now() - interval '180 days'`);
  const index = tm.compileKeywords({ [tagId]: keywords });
  let jsCount = 0;
  for (const r of rows) if (tm.matchKeywordsCompiled(r.text, index).includes(tagId)) jsCount++;
  console.log('PG count:', pgCount, '| JS count:', jsCount, '| rows:', rows.length, pgCount === jsCount ? 'PARITY OK' : 'PARITY MISMATCH');
  await client.end();
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
