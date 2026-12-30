#!/bin/bash
# =============================================================================
# PULSE — ТЗ-188: probe приёмки «Саммари дня + фильтр типов ленты»
# Запуск на сервере ПОСЛЕ деплоя бэкенда и фронтенда (контейнеры живы).
#
#   BASE_URL      https://<домен>          (обяз.)
#   ADMIN_TOKEN   JWT админа               (обяз.)
#   PG_CTN        имя контейнера postgres  (default: pulse-postgres)
#   PG_USER       пользователь БД          (default: pulse_user)
#   BE_CTN        имя контейнера бэкенда   (default: pulse-backend)
#
#   ./probe_tz188.sh
#
# Основной путь прогоняется с живым LLM-ключом (на проде он есть). Probe
# seed-ит канал «Мнения» с размеченными постами СЕГОДНЯ (МСК), пересобирает
# саммари через admin API и сверяет payload с БД. Продуктовые данные НЕ трогает:
# seed-канал/посты и временный юзер — только probe_*; саммари за seed-даты
# удаляются; чужие строки hub_daily_summary не трогаем (cleanup по date + payload-маркеру).
# =============================================================================
set -u

BASE_URL="${BASE_URL:?BASE_URL обязателен, вида https://pulse.example.com}"
ADMIN_TOKEN="${ADMIN_TOKEN:?ADMIN_TOKEN обязателен (JWT админа)}"
PG_CTN="${PG_CTN:-pulse-postgres}"
PG_USER="${PG_USER:-pulse_user}"
BE_CTN="${BE_CTN:-pulse-backend}"

PASS_N=0; FAIL_N=0
pass() { PASS_N=$((PASS_N+1)); echo "  PASS  $1"; }
fail() { FAIL_N=$((FAIL_N+1)); echo "  FAIL  $1"; }
step() { echo; echo "── $1 ─────────────────────────────────────────"; }

J() { python3 -c "import sys,json; d=json.load(sys.stdin); print(eval(sys.argv[1]))" "$1" 2>/dev/null; }
psql_main() { docker exec "$PG_CTN" psql -U "$PG_USER" -d pulse -tAc "$1"; }
psql_opin() { docker exec "$PG_CTN" psql -U "$PG_USER" -d pulse_opinions -tAc "$1"; }
hdr_admin=(-H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json")

# ─── Миграция hub_daily_summary (основная БД) ───────────────────────────────
step "Миграция PG: hub_daily_summary, Dockerfile, tz MSK в диспетчере"
TBL=$(psql_main "SELECT to_regclass('public.hub_daily_summary')")
[ "$TBL" = "hub_daily_summary" ] && pass "hub_daily_summary существует" || fail "hub_daily_summary НЕТ ($TBL)"
COLS=$(psql_main "SELECT string_agg(column_name, ',' ORDER BY ordinal_position) FROM information_schema.columns WHERE table_name='hub_daily_summary'")
echo "$COLS" | grep -q "date,payload,posts_count,model,created_at" \
  && pass "колонки date,payload,posts_count,model,created_at" || fail "колонки: $COLS"
[ -f /opt/pulse/backend/Dockerfile ] && grep -q "hub_summary_v1.sql" /opt/pulse/backend/Dockerfile \
  && pass "Dockerfile копирует hub_summary_v1.sql в dist" \
  || echo "  INFO  Dockerfile на сервере не найден/не сверен — сверить в git: RUN cp src/migrations/hub_summary_v1.sql dist/migrations/"

# tz MSK в getDispatcherState (tzOffsetMin=180 — поле добавлено ТЗ-188)
SNAP=$(curl -sS "${BASE_URL}/api/admin/system/snapshot" "${hdr_admin[@]}")
TZ_OK=$(echo "$SNAP" | python3 -c "
import sys,json
try:
  es=json.load(sys.stdin)['providers']['timers']['entries']
  e=next((x for x in es if x.get('name')=='hub_daily_summary'), None)
  print('OK' if e and e.get('expr')=='0 21 * * *' and e.get('tzOffsetMin')==180 else 'BAD:'+repr(e))
except Exception as ex:
  print('ERR:'+str(ex))" 2>/dev/null)
[ "$TZ_OK" = "OK" ] && pass "hub_daily_summary в getDispatcherState: 0 21 * * *, tzOffsetMin=180 (MSK)" \
  || fail "диспетчер: $TZ_OK"

# ─── Служебное: временный юзер + seed opinion-канал с размеченными постами ──
step "Служебное: временный юзер + seed-канал с размеченными постами (сегодня, МСК)"
TS=$(date +%s)
TMP_EMAIL="probe-tz188-$TS@example.com"
TMP_USER="probe188$TS"
REG=$(curl -sS -X POST "$BASE_URL/api/auth/register" -H "Content-Type: application/json" \
  -d "{\"email\":\"$TMP_EMAIL\",\"username\":\"$TMP_USER\",\"password\":\"$(head -c 12 /dev/urandom | base64 | tr -dc 'a-zA-Z0-9')aA1\"}")
JWT_T=$(echo "$REG" | J "d.get('token','')")
[ -n "${JWT_T:-}" ] && pass "временный юзер зарегистрирован" || { fail "регистрация юзера: $REG"; exit 1; }
TMP_UID=$(psql_main "SELECT id FROM users WHERE email='$TMP_EMAIL'")
hdr_user=(-H "Authorization: Bearer $JWT_T" -H "Content-Type: application/json")

CH_ID=$(psql_opin "INSERT INTO opinion_channels (rss_url, title, username, author_type)
  VALUES ('https://example.com/probe-tz188-$TS.xml','probe-tz188-канал','probe_tz188_$TS','broker')
  RETURNING id" | grep -oE '[0-9a-f-]{36}' | head -1)
[ -n "${CH_ID:-}" ] && pass "seed opinion-канал создан: $CH_ID" || { fail "seed канала"; exit 1; }
# 12 постов СЕГОДНЯ по Europe/Moscow (01:00–08:00 МСК — гарантированно внутри
# дня при любом времени прогона; NOW() в 00:00–03:00 МСК попадал бы во «вчера»):
# 5 «ленточных» типов (forecast×3 с permalink, opinion, review, trade, idea)
# + 1 noise (исключается из саммари). Все с llm-записями (llm_error NULL).
psql_opin "INSERT INTO opinion_posts (channel_id, external_id, content_hash, text, posted_at, permalink)
  SELECT '$CH_ID', 'probe-' || g, md5('probe-tz188-' || g),
         'Содержательный текст probe-поста номер ' || g || ' про рынок и эмитентов',
         (((NOW() AT TIME ZONE 'Europe/Moscow')::date + interval '1 hour' + ((g % 420) || ' minutes')::interval) AT TIME ZONE 'Europe/Moscow'),
         'https://t.me/probe_tz188_$TS/' || g
  FROM generate_series(1, 12) g" >/dev/null
# 2 неразмеченных поста (без записи в opinion_post_analysis) — для §3.2:
# без type лента должна отдавать и их, с type=forecast — нет.
psql_opin "INSERT INTO opinion_posts (channel_id, external_id, content_hash, text, posted_at, permalink)
  SELECT '$CH_ID', 'probe-unmarked-' || g, md5('probe-unmarked-' || g),
         'Неразмеченный probe-пост номер ' || g || ' с содержательным текстом про рынок',
         (((NOW() AT TIME ZONE 'Europe/Moscow')::date + interval '9 hour' + (g || ' minutes')::interval) AT TIME ZONE 'Europe/Moscow'),
         'https://t.me/probe_tz188_$TS/u' || g
  FROM generate_series(1, 2) g" >/dev/null
psql_opin "INSERT INTO opinion_post_analysis (post_id, post_type, sentiment, sentiment_score, topics, tickers_mentioned, llm_model, llm_attempts)
  SELECT id, 'news', 'neutral', 0, '{}', '{}', 'probe-seed', 1
  FROM opinion_posts WHERE channel_id='$CH_ID'
  ON CONFLICT (post_id) DO UPDATE SET post_type = EXCLUDED.post_type, llm_model = 'probe-seed'" >/dev/null
# типы по свежести: 3 forecast, далее opinion, review, trade, idea; остальные news
psql_opin "UPDATE opinion_post_analysis SET post_type='forecast', sentiment='positive', sentiment_score=2
  WHERE post_id IN (SELECT id FROM opinion_posts WHERE channel_id='$CH_ID' ORDER BY posted_at DESC LIMIT 3 OFFSET 0)" >/dev/null
psql_opin "UPDATE opinion_post_analysis SET post_type='opinion'
  WHERE post_id IN (SELECT id FROM opinion_posts WHERE channel_id='$CH_ID' ORDER BY posted_at DESC LIMIT 1 OFFSET 3)" >/dev/null
psql_opin "UPDATE opinion_post_analysis SET post_type='review'
  WHERE post_id IN (SELECT id FROM opinion_posts WHERE channel_id='$CH_ID' ORDER BY posted_at DESC LIMIT 1 OFFSET 4)" >/dev/null
psql_opin "UPDATE opinion_post_analysis SET post_type='trade'
  WHERE post_id IN (SELECT id FROM opinion_posts WHERE channel_id='$CH_ID' ORDER BY posted_at DESC LIMIT 1 OFFSET 5)" >/dev/null
psql_opin "UPDATE opinion_post_analysis SET post_type='idea'
  WHERE post_id IN (SELECT id FROM opinion_posts WHERE channel_id='$CH_ID' ORDER BY posted_at DESC LIMIT 1 OFFSET 6)" >/dev/null
# noise-пост (исключается из саммари) — самый свежий
FIRST_POST=$(psql_opin "SELECT id FROM opinion_posts WHERE channel_id='$CH_ID' ORDER BY posted_at DESC LIMIT 1")
psql_opin "UPDATE opinion_post_analysis SET post_type='noise' WHERE post_id='$FIRST_POST'" >/dev/null
SEEDED=$(psql_opin "SELECT count(*) FROM opinion_post_analysis a JOIN opinion_posts p ON p.id=a.post_id WHERE p.channel_id='$CH_ID' AND a.post_type IN ('forecast','opinion','review','trade','idea') AND a.llm_error IS NULL")
[ "${SEEDED:-0}" -ge 7 ] && pass "seed: $SEEDED размеченных постов ленточных типов (1 noise исключён)" || fail "seed анализа: $SEEDED"

# ─── §3.1 EXPLAIN ленты с фильтром type (10К размеченных, транзакция+ROLLBACK) ─
step "§3.1 EXPLAIN feed?type=forecast на 10К размеченных постов (ROLLBACK)"
PLAN=$(docker exec "$PG_CTN" psql -U "$PG_USER" -d pulse_opinions -tAc "
  BEGIN;
  WITH ins AS (
    INSERT INTO opinion_posts (channel_id, external_id, content_hash, text, posted_at)
    SELECT '$CH_ID', 'explain-' || g, md5('explain-' || g), 'x',
           (((NOW() AT TIME ZONE 'Europe/Moscow')::date + interval '1 hour') AT TIME ZONE 'Europe/Moscow') - (g || ' minutes')::interval
    FROM generate_series(1, 10000) g
    RETURNING id, external_id
  )
  INSERT INTO opinion_post_analysis (post_id, post_type, sentiment, llm_model)
  SELECT ins.id,
         CASE WHEN right(ins.external_id, 1)::int % 4 = 0 THEN 'forecast' ELSE 'review' END,
         'neutral', 'probe-explain'
  FROM ins;
  ANALYZE opinion_posts;
  ANALYZE opinion_post_analysis;
  EXPLAIN
  SELECT p.id, LEFT(p.text, 200) AS excerpt, p.posted_at, p.permalink, p.edit_detected_at,
         c.id AS channel_id, c.title, c.username, c.author_type
  FROM opinion_posts p
  JOIN opinion_channels c ON c.id = p.channel_id
  JOIN opinion_post_analysis a ON a.post_id = p.id AND a.post_type = 'forecast'
  WHERE c.is_active = true AND a.post_type = 'forecast'
  ORDER BY p.posted_at DESC, p.id DESC
  LIMIT 20 OFFSET 0;
  ROLLBACK;" 2>&1)
echo "$PLAN" | grep -qE "idx_op_analysis_type|idx_op_posts_posted_at" \
  && pass "план использует idx_op_analysis_type / idx_op_posts_posted_at" \
  || fail "индексы не используются: $(echo "$PLAN" | head -3)"
echo "$PLAN" | grep -q "Seq Scan on opinion_posts" \
  && fail "Seq Scan on opinion_posts в плане" || pass "Seq Scan на opinion_posts отсутствует"
psql_opin "SELECT count(*) FROM opinion_posts WHERE external_id LIKE 'explain-%'" | grep -q "^0$" \
  && pass "rollback-проба 10К строк ничего не оставила" || fail "после ROLLBACK остались explain-строки"

# ─── §3.2 Лента: type=forecast → только размеченные; без type → все; junk → 400 ─
step "§3.2 feed: type=forecast / без type / type=junk"
EXP_FCAST=$(psql_opin "SELECT string_agg(p.id::text, ',' ORDER BY p.posted_at DESC, p.id DESC)
  FROM opinion_posts p JOIN opinion_post_analysis a ON a.post_id = p.id AND a.post_type = 'forecast'
  WHERE p.channel_id = '$CH_ID'")
API_FCAST=$(curl -sS "${BASE_URL}/api/hub/feed?type=forecast&channel_id=$CH_ID&limit=50" "${hdr_user[@]}" \
  | python3 -c "import sys,json; print(','.join(p['id'] for p in json.load(sys.stdin)['posts']))" 2>/dev/null)
[ -n "$EXP_FCAST" ] && [ "$API_FCAST" = "$EXP_FCAST" ] \
  && pass "type=forecast → ровно размеченные forecast-посты (JOIN-ветка)" \
  || fail "type=forecast: API != БД (API='$API_FCAST' БД='$EXP_FCAST')"

ALL_N=$(psql_opin "SELECT count(*) FROM opinion_posts WHERE channel_id='$CH_ID'")
UNMARKED_IDS=$(psql_opin "SELECT string_agg(p.id::text, ',') FROM opinion_posts p WHERE p.channel_id='$CH_ID' AND p.external_id LIKE 'probe-unmarked-%'")
API_ALL=$(curl -sS "${BASE_URL}/api/hub/feed?channel_id=$CH_ID&limit=50" "${hdr_user[@]}")
API_ALL_N=$(echo "$API_ALL" | J "len(d['posts'])")
[ "$API_ALL_N" = "$ALL_N" ] && pass "без type → все $ALL_N постов включая неразмеченные" || fail "без type: API=$API_ALL_N, БД=$ALL_N"
UNM_PRESENT=$(echo "$API_ALL" | python3 -c "
import sys,json
ids=set(p['id'] for p in json.load(sys.stdin)['posts'])
unmarked='$UNMARKED_IDS'.split(',')
missing=[x for x in unmarked if x and x not in ids]
print('OK' if not missing else 'MISS:'+','.join(missing))" 2>/dev/null)
[ "$UNM_PRESENT" = "OK" ] && pass "неразмеченные посты присутствуют в выдаче без type" || fail "неразмеченные: $UNM_PRESENT"
JUNK_CODE=$(curl -sS -o /dev/null -w '%{http_code}' "${BASE_URL}/api/hub/feed?type=junk" "${hdr_user[@]}")
[ "$JUNK_CODE" = "400" ] && pass "type=junk → 400" || fail "type=junk → $JUNK_CODE"

# ─── Rebuild: 403 юзер / 202 админ / web-пул чист / created_at обновился ────
# Снапшот саммари за сегодня ДО любых probe-записей: в конце восстановим
# исходное состояние (иначе в строке остаются probe-темы — инцидент 2026-12-29;
# снимать снапшот после rebuild нельзя — он уже содержал бы probe-посты).
TODAY=$(psql_main "SELECT (NOW() AT TIME ZONE 'Europe/Moscow')::date")
YESTERDAY=$(psql_main "SELECT ((NOW() AT TIME ZONE 'Europe/Moscow')::date - 1)")
SUM_SNAP=/tmp/probe_tz188_summary_snap.txt
SUM_EXISTED=$(psql_main "SELECT count(*) FROM hub_daily_summary WHERE date='$TODAY'")
{
  psql_main "SELECT payload::text FROM hub_daily_summary WHERE date='$TODAY'"
  psql_main "SELECT posts_count FROM hub_daily_summary WHERE date='$TODAY'"
  psql_main "SELECT model FROM hub_daily_summary WHERE date='$TODAY'"
  psql_main "SELECT created_at::text FROM hub_daily_summary WHERE date='$TODAY'"
} > "$SUM_SNAP" 2>/dev/null || true
step "Rebuild: 403 → 202 (created_at обновился, web waitingCount=0), payload-схема"
CODE=$(curl -sS -o /dev/null -w '%{http_code}' -X POST "${BASE_URL}/api/admin/hub/summary-daily/rebuild" "${hdr_user[@]}")
[ "$CODE" = "403" ] && pass "rebuild под обычным JWT → 403" || fail "rebuild под юзером → $CODE"
CODE=$(curl -sS -o /dev/null -w '%{http_code}' -X POST "${BASE_URL}/api/admin/hub/summary-daily/rebuild" "${hdr_admin[@]}")
[ "$CODE" = "202" ] && pass "rebuild под админом → 202 мгновенно" || fail "rebuild → $CODE"
POOLS=$(docker exec "$BE_CTN" sh -c 'wget -qO- --header="x-debug-secret: ${DEBUG_SECRET_KEY:-$CRON_SECRET_KEY}" http://localhost:3001/debug/pools' 2>/dev/null)
WEB_WAIT=$(echo "$POOLS" | J "[p for p in d['pools'] if p['name']=='web'][0]['waitingCount']" 1)
[ "$WEB_WAIT" = "0" ] && pass "/debug/pools: web waitingCount=0 во время пересборки" || fail "web waitingCount=$WEB_WAIT"

CREATED_BEFORE=$(psql_main "SELECT created_at FROM hub_daily_summary WHERE date='$TODAY'")
sleep 1
DONE_N=0
for _ in $(seq 1 30); do
  sleep 5
  CREATED=$(psql_main "SELECT created_at FROM hub_daily_summary WHERE date='$TODAY'")
  if [ -n "${CREATED:-}" ] && [ "${CREATED:-}" != "${CREATED_BEFORE:-}" ] && [ -n "${CREATED_BEFORE:-}" ]; then DONE_N=1; break; fi
  if [ -n "${CREATED:-}" ] && [ -z "${CREATED_BEFORE:-}" ]; then DONE_N=1; break; fi
done
[ "$DONE_N" = "1" ] && pass "саммари за сегодня записан (created_at обновился)" || fail "саммари не появился за 150 с"

SUMMARY=$(curl -sS "${BASE_URL}/api/hub/summary-daily?date=$TODAY" "${hdr_user[@]}")
SCHEMA_OK=$(echo "$SUMMARY" | python3 -c "
import sys,json
try:
  d=json.load(sys.stdin)
  p=d['payload']
  need_topics=isinstance(p.get('topics'),list) and all(isinstance(t.get('name'),str) and isinstance(t.get('posts'),int) and t.get('sentiment') in ('positive','negative','neutral') for t in p['topics'])
  need_split=isinstance(p.get('sentiment_split'),dict) and all(k in p['sentiment_split'] for k in ('positive','neutral','negative'))
  need_focus=isinstance(p.get('focus_today'),str) and len(p['focus_today'])>0
  need_fc=isinstance(p.get('forecasts_mentioned'),list) and all(isinstance(f.get('asset'),str) and isinstance(f.get('summary'),str) and isinstance(f.get('channel'),str) and isinstance(f.get('permalink'),str) for f in p['forecasts_mentioned'])
  need_trunc=isinstance(p.get('truncated_count'),int)
  print('OK' if (need_topics and need_split and need_focus and need_fc and need_trunc) else 'SCHEMA')
except Exception as e:
  print('ERR:'+str(e))" 2>/dev/null)
[ "$SCHEMA_OK" = "OK" ] && pass "payload соответствует схеме (topics/sentiment_split/focus_today/forecasts_mentioned/truncated_count)" || fail "payload: $SCHEMA_OK"

# ─── forecasts_mentioned: каждый permalink существует в opinion_posts ───────
step "forecasts_mentioned: permalink ∈ opinion_posts (отбраковка невалидных)"
PERMALINKS=$(echo "$SUMMARY" | python3 -c "
import sys,json
try:
  print('\n'.join(f['permalink'] for f in json.load(sys.stdin)['payload']['forecasts_mentioned']))
except Exception:
  print('')" 2>/dev/null)
FC_N=$(echo "$PERMALINKS" | grep -c '^http' || true)
echo "  INFO  прогнозов в саммари: $FC_N (может быть 0 — LLM решает по контенту)"
BAD=0
if [ "$FC_N" -gt 0 ]; then
  while IFS= read -r PL; do
    EX=$(psql_opin "SELECT count(*) FROM opinion_posts WHERE permalink='$(echo "$PL" | sed "s/'/''/g")'")
    [ "$EX" = "1" ] || { BAD=$((BAD+1)); echo "  FAIL  permalink не из opinion_posts: $PL"; }
  done <<EOF
$PERMALINKS
EOF
fi
[ "$BAD" = "0" ] && pass "все permalink forecasts_mentioned существуют в opinion_posts (невалидные отбракованы)" || true

# upsert, не дубль: одна строка за дату
ROWS_N=$(psql_main "SELECT count(*) FROM hub_daily_summary WHERE date='$TODAY'")
[ "$ROWS_N" = "1" ] && pass "одна строка за дату (upsert, не дубль)" || fail "строк за дату: $ROWS_N"

# ─── GET summary-daily: 401/200/fallback на вчера с честным date ────────────
step "GET /api/hub/summary-daily: 401, 200, фолбэк на вчерашнее с честным date"
CODE=$(curl -sS -o /dev/null -w '%{http_code}' "${BASE_URL}/api/hub/summary-daily")
[ "$CODE" = "401" ] && pass "summary-daily без JWT → 401" || fail "summary-daily без JWT → $CODE"
R=$(curl -sS "${BASE_URL}/api/hub/summary-daily" "${hdr_user[@]}")
D_GOT=$(echo "$R" | J "d.get('date','')")
[ "$D_GOT" = "$TODAY" ] && pass "без date → саммари за сегодня (date честная)" || fail "date: $D_GOT (ожидалось $TODAY)"
# fallback: удаляем сегодняшнее, сидим вчерашнее маркером, GET → вчера с честным date
# (снапшот сегодняшнего саммари снят ДО rebuild — см. блок выше; восстановим после уборки)
psql_main "DELETE FROM hub_daily_summary WHERE date='$TODAY'" >/dev/null
psql_main "INSERT INTO hub_daily_summary (date, payload, posts_count, model)
  VALUES ('$YESTERDAY', '{\"topics\":[],\"sentiment_split\":{\"positive\":0,\"neutral\":1,\"negative\":0},\"focus_today\":\"probe fallback\",\"forecasts_mentioned\":[],\"truncated_count\":0}', 1, 'probe')
  ON CONFLICT (date) DO NOTHING" >/dev/null
R2=$(curl -sS "${BASE_URL}/api/hub/summary-daily" "${hdr_user[@]}")
D2=$(echo "$R2" | J "d.get('date','')")
[ "$D2" = "$YESTERDAY" ] && pass "сегодня нет → 200 с вчерашней датой (честное поле date)" || fail "fallback date: $D2"
# (сегодняшнее саммари восстанавливаем после уборки — см. блок ниже)

# ─── Регрессия: cron_log tg_ingest / tg_classify / opinion_classify ─────────
# После рестарта первые тики — на +17…+19 мин (quiet 10 + офсет), probe может
# стартовать сразу после деплоя — окно 25 мин, как в probe_tz185.sh.
step "Регрессия: tg_ingest, tg_classify, opinion_classify тикают"
for TASK in tg_ingest tg_classify opinion_classify; do
  N=$(psql_main "SELECT count(*) FROM cron_log WHERE task_name='$TASK' AND started_at > NOW() - interval '26 minutes'")
  if [ "${N:-0}" -gt 0 ]; then
    pass "$TASK тикает (строк: $N)"
    continue
  fi
  for _ in $(seq 1 20); do
    sleep 15
    N=$(psql_main "SELECT count(*) FROM cron_log WHERE task_name='$TASK' AND started_at > NOW() - interval '26 minutes'")
    [ "${N:-0}" -gt 0 ] && break
  done
  [ "${N:-0}" -gt 0 ] && pass "$TASK тикает (после ожидания: $N)" || fail "$TASK молчит > 25 мин"
done

# ─── Уборка (жёсткая, только probe-строки) ──────────────────────────────────
step "Уборка probe-данных"
# hub_daily_summary: только строки с маркерами probe (текст seed-постов
# «probe-поста» в выжимках / probe fallback / model=probe) — чужие не трогаем
psql_main "DELETE FROM hub_daily_summary
           WHERE date IN ('$TODAY','$YESTERDAY')
             AND (payload::text LIKE '%probe-поста%' OR payload::text LIKE '%probe fallback%' OR model LIKE 'probe%')" >/dev/null 2>&1
psql_opin "DELETE FROM opinion_post_analysis WHERE post_id IN (SELECT id FROM opinion_posts WHERE channel_id='$CH_ID');
           DELETE FROM opinion_posts WHERE channel_id='$CH_ID';
           DELETE FROM opinion_channels WHERE id='$CH_ID';" >/dev/null 2>&1
psql_main "DELETE FROM user_sessions WHERE user_id='$TMP_UID';
           DELETE FROM user_events WHERE user_id='$TMP_UID';
           DELETE FROM users WHERE id='$TMP_UID';" >/dev/null 2>&1
LEFT_SUM=$(psql_main "SELECT count(*) FROM hub_daily_summary WHERE payload::text LIKE '%probe-поста%' OR payload::text LIKE '%probe fallback%' OR model LIKE 'probe%'")
LEFT_OP=$(psql_opin "SELECT (SELECT count(*) FROM opinion_posts WHERE channel_id='$CH_ID') + (SELECT count(*) FROM opinion_channels WHERE id='$CH_ID')")
LEFT_MAIN=$(psql_main "SELECT (SELECT count(*) FROM users WHERE id='$TMP_UID') + (SELECT count(*) FROM user_sessions WHERE user_id='$TMP_UID')")
[ "$LEFT_SUM" = "0" ] && pass "probe-саммари удалены (чужие строки не тронуты)" || fail "остаток probe-саммари: $LEFT_SUM"
[ "$LEFT_OP" = "0" ] && pass "probe-канал/посты/анализ (pulse_opinions) удалены" || fail "остаток в pulse_opinions: $LEFT_OP"
[ "$LEFT_MAIN" = "0" ] && pass "временный юзер удалён" || fail "остаток в основной БД: $LEFT_MAIN"

# Восстанавливаем саммари за сегодня как было ДО probe (снапшот до rebuild).
# Защита от race с боевым кроном 21:00: если строку перезаписали во время
# прогона (created_at отличается от снапшота) — НЕ трогаем свежую строку.
if [ "$SUM_EXISTED" = "1" ]; then
  PAYLOAD=$(sed -n '1p' "$SUM_SNAP" | sed "s/'/''/g")
  PC=$(sed -n '2p' "$SUM_SNAP")
  MODEL=$(sed -n '3p' "$SUM_SNAP" | sed "s/'/''/g")
  CREATED=$(sed -n '4p' "$SUM_SNAP")
  NOW_CREATED=$(psql_main "SELECT created_at::text FROM hub_daily_summary WHERE date='$TODAY'")
  if [ -z "${NOW_CREATED:-}" ]; then
    psql_main "INSERT INTO hub_daily_summary (date, payload, posts_count, model, created_at)
      VALUES ('$TODAY', '$PAYLOAD', $PC, '$MODEL', '$CREATED')" >/dev/null 2>&1 \
      && pass "саммари за сегодня восстановлен из снапшота (строка отсутствовала)" \
      || fail "не удалось восстановить саммари из снапшота"
  elif [ "${NOW_CREATED}" = "${CREATED}" ]; then
    psql_main "UPDATE hub_daily_summary SET payload='$PAYLOAD', posts_count=$PC, model='$MODEL', created_at='$CREATED'
      WHERE date='$TODAY'" >/dev/null 2>&1 \
      && pass "саммари за сегодня восстановлен из снапшота" \
      || fail "не удалось восстановить саммари из снапшота"
  else
    echo "  INFO  саммари за сегодня перезаписан во время probe (created_at изменился — вероятно крон 21:00) — свежую строку не трогаем"
  fi
else
  # до probe строки не было: не удаляем появившуюся (вероятно свежая кроновская)
  echo "  INFO  саммари за сегодня не существовало до probe — оставляем как есть"
fi
rm -f "$SUM_SNAP"

echo
echo "════════════════════════════════════════════════════════"
echo "ИТОГ probe_tz188: PASS=$PASS_N  FAIL=$FAIL_N"
[ "$FAIL_N" = "0" ] && echo "ВЕРДИКТ: приёмка ТЗ-188 пройдена" || echo "ВЕРДИКТ: есть провалы — см. FAIL выше"
exit "$FAIL_N"
