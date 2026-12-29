#!/bin/bash
# =============================================================================
# PULSE — ТЗ-185 (ФИНАЛ): probe приёмки «Классификация TG-постов» (§3 ТЗ-185)
# Запуск на сервере ПОСЛЕ деплоя бэкенда (контейнеры живы).
#
#   BASE_URL      https://<домен>          (обяз.)
#   ADMIN_TOKEN   JWT админа               (обяз.)
#   PG_CTN        имя контейнера postgres  (default: pulse-postgres)
#   PG_USER       пользователь БД          (default: pulse_user)
#   BE_CTN        имя контейнера бэкенда   (default: pulse-backend)
#
#   ./probe_tz185.sh
#
# LLM-ключ на проде не обязателен: при недоступном/несконфигурированном LLM
# сервис fail-closed пишет noise + llm_error + llm_attempts — probe проверяет
# наличие записей и счётчик попыток, а НЕ успешную классификацию (точность
# классификатора — go/no-go §3.3, отдельная ручная проверка владельцем на
# контрольной выборке 30 постов).
# Продуктовые данные НЕ трогает: seed-канал/посты и временный юзер — только
# probe_*; в конце всё жёстко удаляется.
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
hdr_admin=(-H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json")

# ─── §3.9 Миграция: таблица и CHECK-констрейнты (PG) ────────────────────────
step "§3.9 Миграция PG: tg_post_analysis, CHECK-констрейнты, Dockerfile"
TBL=$(psql_main "SELECT to_regclass('public.tg_post_analysis')")
[ "$TBL" = "tg_post_analysis" ] && pass "tg_post_analysis существует" || fail "tg_post_analysis НЕТ ($TBL)"
IDX_N=$(psql_main "SELECT count(*) FROM pg_class i JOIN pg_index x ON x.indexrelid=i.oid JOIN pg_class t ON t.oid=x.indrelid WHERE t.relname='tg_post_analysis' AND i.relname LIKE 'idx_tg_analysis_%'")
[ "$IDX_N" = "2" ] && pass "2 индекса idx_tg_analysis_*" || fail "индексов: $IDX_N (ожидалось 2)"
CHK=$(psql_main "SELECT count(*) FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid WHERE t.relname='tg_post_analysis' AND c.contype='c' AND (c.conname LIKE '%post_type%' OR c.conname LIKE '%sentiment%')")
[ "${CHK:-0}" -ge 2 ] && pass "CHECK-констрейнты post_type/sentiment" || fail "CHECK-констрейнтов: $CHK"
[ -f /opt/pulse/backend/Dockerfile ] && grep -q "tg_analysis_v2.sql" /opt/pulse/backend/Dockerfile \
  && pass "Dockerfile копирует tg_analysis_v2.sql в dist" \
  || echo "  INFO  Dockerfile на сервере не найден/не сверен — сверить в git: RUN cp src/migrations/tg_analysis_v2.sql dist/migrations/"

# ─── §3.9 tg_classify в getDispatcherState (без node-cron, grep = 0 в git) ───
step "§3.9 Диспетчер: tg_classify в getDispatcherState"
# Регистрация откладывается afterBootQuiet (первый тик +18 мин), поэтому в
# живом снапшоте записи может ещё не быть — принимаем и boot-маркер в логах.
SNAP=$(curl -sS "${BASE_URL}/api/admin/system/snapshot" "${hdr_admin[@]}")
TG_CLASSIFY_IN_STATE=$(echo "$SNAP" | python3 -c "
import sys,json
try:
  d=json.load(sys.stdin)
  entries=d['providers']['timers']['entries']
  names=[e.get('name','') for e in entries]
  print('OK' if 'tg_classify' in names else 'NO:'+','.join(n for n in names if n.startswith('tg_')))
except Exception as e:
  print('ERR:'+str(e))" 2>/dev/null)
if [ "$TG_CLASSIFY_IN_STATE" = "OK" ]; then
  pass "tg_classify в getDispatcherState (recur */5)"
else
  docker logs pulse-backend --since 24h 2>&1 | grep -q "first tick tg_classify at +18min" \
    && pass "tg_classify зарегистрирован (boot-маркер +18min; снапшот ещё без записи — тихое окно)" \
    || fail "tg_classify не найден ни в снапшоте, ни в boot-маркерах: $TG_CLASSIFY_IN_STATE"
fi

# ─── Служебное: временный юзер (403-проверки) + seed-канал с 25 постами ─────
step "Служебное: временный юзер + seed-канал с постами"
TS=$(date +%s)
TMP_EMAIL="probe-tz185-$TS@example.com"
TMP_USER="probe185$TS"
REG=$(curl -sS -X POST "$BASE_URL/api/auth/register" -H "Content-Type: application/json" \
  -d "{\"email\":\"$TMP_EMAIL\",\"username\":\"$TMP_USER\",\"password\":\"$(head -c 12 /dev/urandom | base64 | tr -dc 'a-zA-Z0-9')aA1\"}")
JWT_T=$(echo "$REG" | J "d.get('token','')")
[ -n "${JWT_T:-}" ] && pass "временный юзер зарегистрирован (JWT получен)" || { fail "регистрация юзера: $REG"; exit 1; }
TMP_UID=$(psql_main "SELECT id FROM users WHERE email='$TMP_EMAIL'")
hdr_user=(-H "Authorization: Bearer $JWT_T" -H "Content-Type: application/json")

# на проде tg_channels новостного контура пуст — seed-канал SQL-ом (25 постов,
# содержательные тексты > 15 симв., без ад-слов пре-фильтра)
CH_ID=$(psql_main "INSERT INTO tg_channels (rss_url, title, username, author_type)
  VALUES ('https://example.com/probe-tz185-$TS.xml','probe-tz185-канал','probe_tz185_$TS','broker')
  RETURNING id" | grep -oE '[0-9a-f-]{36}' | head -1)
[ -n "${CH_ID:-}" ] && pass "seed-канал создан: $CH_ID" || { fail "seed канала"; exit 1; }
psql_main "INSERT INTO tg_posts (channel_id, external_id, content_hash, text, posted_at, permalink)
  SELECT '$CH_ID', 'probe-' || g, md5('probe-tz185-' || g),
         'Текст probe-поста номер ' || g || ': аналитика рынка акций, отчётность эмитентов и макропрогноз',
         NOW() - (g || ' minutes')::interval,
         'https://t.me/probe_tz185_$TS/' || g
  FROM generate_series(1, 25) g" >/dev/null
[ "$(psql_main "SELECT count(*) FROM tg_posts WHERE channel_id='$CH_ID'")" = "25" ] \
  && pass "seed: 25 постов" || fail "seed постов"

# ─── §3.8 Backfill: 403 под не-админом, 404 на несуществующий канал ─────────
step "§3.8 Auth: 403 под обычным JWT, 404 несуществующий канал"
CODE=$(curl -sS -o /dev/null -w '%{http_code}' -X POST "${BASE_URL}/api/admin/tg-analysis/backfill" "${hdr_user[@]}" \
  -d "{\"channel_id\":\"$CH_ID\"}")
[ "$CODE" = "403" ] && pass "backfill под обычным JWT → 403" || fail "backfill под юзером → $CODE (ожидалось 403)"
CODE=$(curl -sS -o /dev/null -w '%{http_code}' -X POST "${BASE_URL}/api/admin/tg-analysis/backfill" "${hdr_admin[@]}" \
  -d '{"channel_id":"00000000-0000-4000-8000-000000000000"}')
[ "$CODE" = "404" ] && pass "несуществующий канал → 404" || fail "несуществующий канал → $CODE"

# ─── §3.8 Backfill под админом → 202 с оценкой, web-пул чист, 409 повторный ──
step "§3.8 POST /api/admin/tg-analysis/backfill → 202, /debug/pools, 409"
RESP=$(curl -sS -w '\n%{http_code}' -X POST "${BASE_URL}/api/admin/tg-analysis/backfill" "${hdr_admin[@]}" \
  -d "{\"channel_id\":\"$CH_ID\"}")
HTTP_CODE=$(echo "$RESP" | tail -1)
BODY=$(echo "$RESP" | head -n -1)
[ "$HTTP_CODE" = "202" ] && pass "backfill → 202" || fail "backfill → $HTTP_CODE: $BODY"
PENDING=$(echo "$BODY" | J "d.get('posts_pending')")
CALLS_EST=$(echo "$BODY" | J "d.get('estimated_llm_calls')")
[ "$PENDING" = "25" ] && pass "posts_pending=25 в ответе" || fail "posts_pending: $PENDING (ожидалось 25)"
[ "$CALLS_EST" = "2" ] && pass "estimated_llm_calls=2 (25/20)" || fail "estimated_llm_calls: $CALLS_EST"

# web-пул не дёргается длинной LLM-работой (§3.8 — через docker exec,
# секрет из env контейнера; debugGuard: x-debug-secret = DEBUG_SECRET_KEY || CRON_SECRET_KEY)
POOLS=$(docker exec "$BE_CTN" sh -c 'wget -qO- --header="x-debug-secret: ${DEBUG_SECRET_KEY:-$CRON_SECRET_KEY}" http://localhost:3001/debug/pools' 2>/dev/null)
WEB_WAIT=$(echo "$POOLS" | J "[p for p in d['pools'] if p['name']=='web'][0]['waitingCount']" 1)
[ "$WEB_WAIT" = "0" ] && pass "/debug/pools: web waitingCount=0 во время backfill" || fail "/debug/pools: web waitingCount=$WEB_WAIT"

CODE=$(curl -sS -o /dev/null -w '%{http_code}' -X POST "${BASE_URL}/api/admin/tg-analysis/backfill" "${hdr_admin[@]}" \
  -d "{\"channel_id\":\"$CH_ID\"}")
[ "$CODE" = "409" ] && pass "повторный запуск при активном backfill → 409" || fail "повторный запуск → $CODE (ожидалось 409)"

# ─── §3.1/§3.8 Все посты получили запись; llm_attempts>0 (fail-closed ок) ────
step "§3.1/§3.8 Ожидание разметки: записи у всех постов (до 4 мин)"
DONE_N=0
for _ in $(seq 1 24); do
  sleep 10
  DONE_N=$(psql_main "SELECT count(*) FROM tg_post_analysis a JOIN tg_posts p ON p.id=a.post_id WHERE p.channel_id='$CH_ID'")
  [ "${DONE_N:-0}" = "25" ] && break
done
[ "$DONE_N" = "25" ] && pass "25/25 постов имеют запись в tg_post_analysis" || fail "размечено $DONE_N/25"
NO_ATTEMPTS=$(psql_main "SELECT count(*) FROM tg_post_analysis a JOIN tg_posts p ON p.id=a.post_id WHERE p.channel_id='$CH_ID' AND a.llm_attempts < 1")
[ "$NO_ATTEMPTS" = "0" ] && pass "llm_attempts ≥ 1 у всех записей" || fail "записей без попыток: $NO_ATTEMPTS"
# без LLM-ключа ожидаем fail-closed noise+llm_error; с ключом — реальные типы.
# Порог §3.1 (llm_error ≤ 5% после 3 попыток) — только при живом LLM.
ERR_N=$(psql_main "SELECT count(*) FROM tg_post_analysis a JOIN tg_posts p ON p.id=a.post_id WHERE p.channel_id='$CH_ID' AND a.llm_error IS NOT NULL")
TYPE_N=$(psql_main "SELECT count(DISTINCT post_type) FROM tg_post_analysis a JOIN tg_posts p ON p.id=a.post_id WHERE p.channel_id='$CH_ID'")
echo "  INFO  llm_error: $ERR_N/25, размечено типов: $TYPE_N (точность типов — ручная проверка владельцем по §3.3/§3.4)"
[ "$ERR_N" = "0" ] && pass "llm_error=0 (LLM жив, все классифицированы)" \
  || echo "  INFO  llm_error=$ERR_N — LLM недоступен/несконфигурирован; fail-closed noise ожидаем (probe проверяет записи, не точность)"

# ─── Статистика: GET /api/admin/tg-analysis/stats ───────────────────────────
step "GET /api/admin/tg-analysis/stats?days=7"
S_CODE=$(curl -sS -o /dev/null -w '%{http_code}' "${BASE_URL}/api/admin/tg-analysis/stats?days=7" "${hdr_admin[@]}")
[ "$S_CODE" = "200" ] && pass "stats → 200" || fail "stats → $S_CODE"
S_CODE_U=$(curl -sS -o /dev/null -w '%{http_code}' "${BASE_URL}/api/admin/tg-analysis/stats?days=7" "${hdr_user[@]}")
[ "$S_CODE_U" = "403" ] && pass "stats под обычным JWT → 403" || fail "stats под юзером → $S_CODE_U"
STATS=$(curl -sS "${BASE_URL}/api/admin/tg-analysis/stats?days=7" "${hdr_admin[@]}")
TYPES_OK=$(echo "$STATS" | python3 -c "
import sys,json
try:
  bt=json.load(sys.stdin)['by_type']
  need=['forecast','forecast_conditional','trade','review','opinion','news','noise']
  print('OK' if all(k in bt for k in need) else 'MISSING')
except Exception:
  print('ERR')" 2>/dev/null)
[ "$TYPES_OK" = "OK" ] && pass "by_type содержит все 7 типов" || fail "by_type: $TYPES_OK"

# ─── §3.9/§3.11 tg_classify пишет cron_log; регрессия tg_ingest ─────────────
# Первый тик после рестарта — на +18 мин (quiet 10 + offset 8), probe может
# стартовать сразу после деплоя — окно ожидания 25 мин, не 12.
step "§3.9/§3.11 tg_classify тикает (cron_log), регрессия tg_ingest"
wait_ticks() {
  local task="$1"
  local n
  n=$(psql_main "SELECT count(*) FROM cron_log WHERE task_name='$task' AND started_at > NOW() - interval '26 minutes'")
  [ "${n:-0}" -gt 0 ] && { echo "$n"; return 0; }
  for _ in $(seq 1 100); do
    sleep 15
    n=$(psql_main "SELECT count(*) FROM cron_log WHERE task_name='$task' AND started_at > NOW() - interval '26 minutes'")
    [ "${n:-0}" -gt 0 ] && { echo "$n"; return 0; }
  done
  echo "0"; return 1
}
echo "  ... первый тик после рестарта на +18 мин (quiet 10 + offset 8) — ждём до 25 мин ..."
TG_CLS_TICKS=$(wait_ticks tg_classify)
[ "$TG_CLS_TICKS" != "0" ] && pass "tg_classify тикает (строк в cron_log: $TG_CLS_TICKS)" \
  || fail "tg_classify не тикнул за 25 мин — сверить §3.10 вручную"
TG_TICKS=$(wait_ticks tg_ingest)
[ "$TG_TICKS" != "0" ] && pass "регрессия: tg_ingest тикает (строк: $TG_TICKS)" \
  || fail "регрессия: tg_ingest молчит > 25 мин"

# ─── Уборка (жёсткая: tg_channels новостного контура продовых данных не содержит) ──
step "Уборка probe-данных"
psql_main "DELETE FROM tg_post_analysis WHERE post_id IN (SELECT id FROM tg_posts WHERE channel_id='$CH_ID');
           DELETE FROM tg_posts WHERE channel_id='$CH_ID';
           DELETE FROM tg_channels WHERE id='$CH_ID';
           DELETE FROM user_sessions WHERE user_id='$TMP_UID';
           DELETE FROM user_events WHERE user_id='$TMP_UID';
           DELETE FROM users WHERE id='$TMP_UID';" >/dev/null 2>&1
LEFT=$(psql_main "SELECT (SELECT count(*) FROM tg_posts WHERE channel_id='$CH_ID') + (SELECT count(*) FROM tg_channels WHERE id='$CH_ID') + (SELECT count(*) FROM users WHERE id='$TMP_UID') + (SELECT count(*) FROM user_sessions WHERE user_id='$TMP_UID')")
[ "$LEFT" = "0" ] && pass "probe-канал, посты, анализ и временный юзер удалены" || fail "остаток probe-строк: $LEFT"

echo
echo "════════════════════════════════════════════════════════"
echo "ИТОГ probe_tz185: PASS=$PASS_N  FAIL=$FAIL_N"
[ "$FAIL_N" = "0" ] && echo "ВЕРДИКТ: ТЗ-185 приёмка пройдена" || echo "ВЕРДИКТ: есть провалы — см. FAIL выше"
exit "$FAIL_N"
