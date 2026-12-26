// Проба ТЗ-288: боевой прогон backfillTagsBatch на пачке тегов (критерий 5 ТЗ-288).
// Запуск: docker cp scripts/maintenance/probe-backfill-batch.js pulse-backend:/tmp/ && docker exec pulse-backend node /tmp/probe-backfill-batch.js <tag1> <tag2> ...

import('/app/dist/services/tagBackfill.js').then(async (m) => {
  const t0 = Date.now();
  const r = await m.backfillTagsBatch(['iгенетико', 'national_bankshares_inc', 'чмк_ао']);
  console.log('RESULT', JSON.stringify(r), 'wallMs', Date.now() - t0);
}).catch(e => { console.error('FAIL', e.message); process.exit(1); });
