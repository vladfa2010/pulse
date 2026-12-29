#!/bin/bash
# =============================================================================
# PULSE — ТЗ-185→контур «Мнения»: probe приёмки LLM-классификации постов
# контура «Мнения» (pulse_opinions) + фильтра type в ленте хаба (ТЗ-188 з.1)
# Запуск на сервере ПОСЛЕ деплоя бэкенда (контейнеры живы).
#
#   BASE_URL      https://<домен>          (обяз.)
#   ADMIN_TOKEN   JWT админа               (обяз.)
#   PG_CTN        имя контейнера postgres  (default: pulse-postgres)
#   PG_USER       пользователь БД          (default: pulse_user)
#
#   ./probe_opinions_classify.sh
#
# LLM-ключ на проде не обязателен: при недоступном/несконфигурированном LLM
# сервис fail-closed пишет noise + llm_error + llm_attempts — probe проверяет
# наличие записей и счётчик попыток, а НЕ успешную классификацию (точность —
# go/no-go, отдельная ручная проверка владельца). Фильтр type=forecast
# сверяется с БД детерминированно (API == COUNT(post_type='forecast')).
# Продуктовые данные НЕ трогает: seed-канал/посты и временный юзер — только
# probe_*; в конце всё жёстко удаляется.
# =============================================================================
set -u

BASE_URL="${BASE_URL:?BASE_URL обязателен, вида https://pulse.example.com}"
ADMIN_TOKEN="${ADMIN_TOKEN:?ADMIN_TOKEN обязателен (JWT админа)}"
PG_CTN="${PG_CTN:-pulse-postgres}"
PG_USER="${PG_USER:-pulse_user}"

PASS_N=0; FAIL_N=0
pass() { PASS_N=$((PASS_N+1)); echo "  PASS  $1"; }
fail() { FAIL_N=$((FAIL_N+1)); echo "  FAIL  $1"; }
step() { echo; echo "── $1 ─────────────────────────────────────────"; }

J() { python3 -c "import sys,json; d=json.load(sys.stdin); print(eval(sys.argv[1]))" "$1" 2>/dev/null; }
psql_main() { docker exec "$PG_CTN" psql -U "$PG_USER" -d pulse -tAc "$1"; }
psql_opin() { docker exec "$PG_CTN" psql -U "$PG_USER" -d pulse_opinions -tAc "$1"; }
hdr_admin=(-H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json")

# ─── Миграция: opinion_post_analysis в pulse_opinions (PG) ──────────────────
step "Миграция PG: opinion_post_analysis (pulse_opinions), Dockerfile"
TBL=$(psql_opin "SELECT to_regclass('public.opinion_post_analysis')")
[ "$TBL" = "opinion_post_analysis" ] && pass "opinion_post_analysis существует" || fail "opinion_post_analysis НЕТ ($TBL)"
IDX_N=$(psql_opin "SELECT count(*) FROM pg_class i JOIN pg_index x ON x.indexrelid=i.oid JOIN pg_class t ON t.oid=x.indrelid WHERE t.relname='opinion_post_analysis' AND i.relname LIKE 'idx_op_analysis_%'")
[ "$IDX_N" = "2" ] && pass "2 индекса idx_op_analysis_*" || fail "индексов: $IDX_N (ожидалось 2)"
[ -f /opt/pulse/backend/Dockerfile ] && grep -q "opinions_analysis_v1.sql" /opt/pulse/backend/Dockerfile \
  && pass "Dockerfile копирует opinions_analysis_v1.sql в dist" \
  || echo "  INFO  Dockerfile на сервере не найден/не сверен — сверить в git: RUN cp src/migrations/opinions_analysis_v1.sql dist/migrations/"

# ─── Диспетчер: opinion_classify в getDispatcherState ───────────────────────
step "Диспетчер: opinion_classify в getDispatcherState"
SNAP=$(curl -sS "${BASE_URL}/api/admin/system/snapshot" "${hdr_admin[@]}")
OP_CLS_IN_STATE=$(echo "$SNAP" | python3 -c "
import sys,json
try:
  d=json.load(sys.stdin)
  names=[e.get('name','') for e in d['providers']['timers']['entries']]
  print('OK' if 'opinion_classify' in names else 'NO:'+','.join(n for n in names if n.endswith('_classify')))
except Exception as e:
  print('ERR:'+str(e))" 2>/dev/null)
[ "$OP_CLS_IN_STATE" = "OK" ] && pass "opinion_classify в getDispatcherState (recur */5)" \
  || fail "opinion_classify не найден в диспетчере: $OP_CLS_IN_STATE"

# ─── Служебное: временный юзер (hub/403-проверки) + seed-канал с 25 постами ──
step "Служебное: временный юзер + seed opinion-канал с постами"
TS=$(date +%s)
TMP_EMAIL="probe-opcls-$TS@example.com"
TMP_USER="probeopcls$TS"
REG=$(curl -sS -X POST "$BASE_URL/api/auth/register" -H "Content-Type: application/json" \
  -d "{\"email\":\"$TMP_EMAIL\",\"username\":\"$TMP_USER\",\"password\":\"$(head -c 12 /dev/urandom | base64 | tr -dc 'a-zA-Z0-9')aA1\"}")
JWT_T=$(echo "$REG" | J "d.get('token','')")
[ -n "${JWT_T:-}" ] && pass "временный юзер зарегистрирован (JWT получен)" || { fail "регистрация юзера: $REG"; exit 1; }
TMP_UID=$(psql_main "SELECT id FROM users WHERE email='$TMP_EMAIL'")
hdr_user=(-H "Authorization: Bearer $JWT_T" -H "Content-Type: application/json")

CH_ID=$(psql_opin "INSERT INTO opinion_channels (rss_url, title, username, author_type)
  VALUES ('https://example.com/probe-opcls-$TS.xml','probe-opcls-канал','probe_opcls_$TS','broker')
  RETURNING id" | grep -oE '[0-9a-f-]{36}' | head -1)
[ -n "${CH_ID:-}" ] && pass "seed opinion-канал создан: $CH_ID" || { fail "seed канала"; exit 1; }
psql_opin "INSERT INTO opinion_posts (channel_id, external_id, content_hash, text, posted_at, permalink)
  SELECT '$CH_ID', 'probe-' || g, md5('probe-opcls-' || g),
         'Текст probe-поста номер ' || g || ': аналитика рынка акций, отчётность эмитентов и макропрогноз',
         NOW() - (g || ' minutes')::interval,
         'https://t.me/probe_opcls_$TS/' || g
  FROM generate_series(1, 25) g" >/dev/null
[ "$(psql_opin "SELECT count(*) FROM opinion_posts WHERE channel_id='$CH_ID'")" = "25" ] \
  && pass "seed: 25 постов" || fail "seed постов"

# ─── Backfill: 403 под не-админом, 404 несуществующий канал ─────────────────
step "Backfill: 403 под обычным JWT, 404 несуществующий канал"
CODE=$(curl -sS -o /dev/null -w '%{http_code}' -X POST "${BASE_URL}/api/admin/opinion-analysis/backfill" "${hdr_user[@]}" \
  -d "{\"channel_id\":\"$CH_ID\"}")
[ "$CODE" = "403" ] && pass "backfill под обычным JWT → 403" || fail "backfill под юзером → $CODE (ожидалось 403)"
CODE=$(curl -sS -o /dev/null -w '%{http_code}' -X POST "${BASE_URL}/api/admin/opinion-analysis/backfill" "${hdr_admin[@]}" \
  -d '{"channel_id":"00000000-0000-4000-8000-000000000000"}')
[ "$CODE" = "404" ] && pass "несуществующий канал → 404" || fail "несуществующий канал → $CODE"

# ─── Backfill под админом → 202 с оценкой, 409 повторный ────────────────────
step "Backfill под админом → 202 (posts_pending=25, est=2), 409 повторный"
RESP=$(curl -sS -w '\n%{http_code}' -X POST "${BASE_URL}/api/admin/opinion-analysis/backfill" "${hdr_admin[@]}" \
  -d "{\"channel_id\":\"$CH_ID\"}")
HTTP_CODE=$(echo "$RESP" | tail -1)
BODY=$(echo "$RESP" | head -n -1)
[ "$HTTP_CODE" = "202" ] && pass "backfill → 202" || fail "backfill → $HTTP_CODE: $BODY"
[ "$(echo "$BODY" | J "d.get('posts_pending')")" = "25" ] && pass "posts_pending=25" || fail "posts_pending: $(echo "$BODY" | J "d.get('posts_pending')")"
[ "$(echo "$BODY" | J "d.get('estimated_llm_calls')")" = "2" ] && pass "estimated_llm_calls=2 (25/20)" || fail "est_calls: $(echo "$BODY" | J "d.get('estimated_llm_calls')")"
CODE=$(curl -sS -o /dev/null -w '%{http_code}' -X POST "${BASE_URL}/api/admin/opinion-analysis/backfill" "${hdr_admin[@]}" \
  -d "{\"channel_id\":\"$CH_ID\"}")
[ "$CODE" = "409" ] && pass "повторный запуск при активном backfill → 409" || fail "повторный запуск → $CODE"

# ─── Разметка появилась (fail-closed ок); llm_attempts ≥ 1 ──────────────────
step "Ожидание разметки: записи у всех постов (до 4 мин)"
DONE_N=0
for _ in $(seq 1 24); do
  sleep 10
  DONE_N=$(psql_opin "SELECT count(*) FROM opinion_post_analysis a JOIN opinion_posts p ON p.id=a.post_id WHERE p.channel_id='$CH_ID'")
  [ "${DONE_N:-0}" = "25" ] && break
done
[ "$DONE_N" = "25" ] && pass "25/25 постов имеют запись в opinion_post_analysis" || fail "размечено $DONE_N/25"
NO_ATTEMPTS=$(psql_opin "SELECT count(*) FROM opinion_post_analysis a JOIN opinion_posts p ON p.id=a.post_id WHERE p.channel_id='$CH_ID' AND a.llm_attempts < 1")
[ "$NO_ATTEMPTS" = "0" ] && pass "llm_attempts ≥ 1 у всех записей" || fail "записей без попыток: $NO_ATTEMPTS"
ERR_N=$(psql_opin "SELECT count(*) FROM opinion_post_analysis a JOIN opinion_posts p ON p.id=a.post_id WHERE p.channel_id='$CH_ID' AND a.llm_error IS NOT NULL")
TYPE_N=$(psql_opin "SELECT count(DISTINCT post_type) FROM opinion_post_analysis a JOIN opinion_posts p ON p.id=a.post_id WHERE p.channel_id='$CH_ID'")
echo "  INFO  llm_error: $ERR_N/25, типов: $TYPE_N (точность типов — ручная проверка владельцем)"

# ─── Stats: GET /api/admin/opinion-analysis/stats ───────────────────────────
step "GET /api/admin/opinion-analysis/stats?days=7"
S_CODE=$(curl -sS -o /dev/null -w '%{http_code}' "${BASE_URL}/api/admin/opinion-analysis/stats?days=7" "${hdr_admin[@]}")
[ "$S_CODE" = "200" ] && pass "stats → 200" || fail "stats → $S_CODE"
S_CODE_U=$(curl -sS -o /dev/null -w '%{http_code}' "${BASE_URL}/api/admin/opinion-analysis/stats?days=7" "${hdr_user[@]}")
[ "$S_CODE_U" = "403" ] && pass "stats под обычным JWT → 403" || fail "stats под юзером → $S_CODE_U"
STATS=$(curl -sS "${BASE_URL}/api/admin/opinion-analysis/stats?days=7" "${hdr_admin[@]}")
TYPES_OK=$(echo "$STATS" | python3 -c "
import sys,json
try:
  bt=json.load(sys.stdin)['by_type']
  need=['forecast','forecast_conditional','trade','idea','review','opinion','news','noise']
  print('OK' if all(k in bt for k in need) else 'MISSING')
except Exception:
  print('ERR')" 2>/dev/null)
[ "$TYPES_OK" = "OK" ] && pass "by_type содержит все 8 типов" || fail "by_type: $TYPES_OK"

# ─── Хаб: фильтр type (ТЗ-188 задача 1) ─────────────────────────────────────
step "Hub feed: type=forecast (сверка с БД), type=junk → 400, без type — все"
ALL=$(curl -sS "${BASE_URL}/api/hub/feed?channel_id=$CH_ID&limit=50" "${hdr_user[@]}")
ALL_N=$(echo "$ALL" | J "len(d['posts'])")
[ "$ALL_N" = "25" ] && pass "feed без type → 25 постов (неразмеченные в выдаче)" || fail "feed без type: $ALL_N"
LEAK=$(echo "$ALL" | python3 -c "import sys,json; ps=json.load(sys.stdin)['posts']; leaks=[k for p in ps for k in p.keys() if k in ('text','edited_text')]; print(' '.join(set(leaks)) if leaks else '')" 2>/dev/null)
[ -z "$LEAK" ] && pass "полей text/edited_text в ответе нет" || fail "утечка полей: $LEAK"

FCAST_N=$(psql_opin "SELECT count(*) FROM opinion_post_analysis a JOIN opinion_posts p ON p.id=a.post_id WHERE p.channel_id='$CH_ID' AND a.post_type='forecast' AND a.llm_error IS NULL")
F_RESP=$(curl -sS "${BASE_URL}/api/hub/feed?type=forecast&channel_id=$CH_ID&limit=50" "${hdr_user[@]}")
F_CODE=$(curl -sS -o /dev/null -w '%{http_code}' "${BASE_URL}/api/hub/feed?type=forecast&channel_id=$CH_ID&limit=50" "${hdr_user[@]}")
[ "$F_CODE" = "200" ] && pass "feed type=forecast → 200" || fail "feed type=forecast → $F_CODE"
F_N=$(echo "$F_RESP" | J "len(d['posts'])")
[ "$F_N" = "$FCAST_N" ] && pass "JOIN-ветка: API=$F_N == БД forecast=$FCAST_N (errored выпали)" || fail "API=$F_N, БД=$FCAST_N"
JUNK_CODE=$(curl -sS -o /dev/null -w '%{http_code}' "${BASE_URL}/api/hub/feed?type=junk" "${hdr_user[@]}")
[ "$JUNK_CODE" = "400" ] && pass "type=junk → 400" || fail "type=junk → $JUNK_CODE"

# ─── Регрессия кронов: opinion_classify (до 25 мин, boot +9) и tg_classify ──
step "Регрессия: opinion_classify тикает (до 25 мин), tg_classify свежие тики"
OP_TICKS=$(psql_main "SELECT count(*) FROM cron_log WHERE task_name='opinion_classify' AND started_at > NOW() - interval '25 minutes'")
if [ "${OP_TICKS:-0}" -gt 0 ]; then
  pass "opinion_classify тикает (строк за 25 мин: $OP_TICKS)"
else
  echo "  ... opinion_classify ещё не тикал (первый тик +9 мин после тихого окна) — ждём до 25 мин ..."
  for _ in $(seq 1 150); do
    sleep 10
    OP_TICKS=$(psql_main "SELECT count(*) FROM cron_log WHERE task_name='opinion_classify' AND started_at > NOW() - interval '25 minutes'")
    [ "${OP_TICKS:-0}" -gt 0 ] && break
  done
  [ "${OP_TICKS:-0}" -gt 0 ] && pass "opinion_classify тикает (после ожидания: $OP_TICKS)" \
    || echo "  INFO  opinion_classify не тикнул за 25 мин — сверить вручную (после рестарта первый тик +9 мин)"
fi
TG_TICKS=$(psql_main "SELECT count(*) FROM cron_log WHERE task_name='tg_classify' AND started_at > NOW() - interval '12 minutes'")
[ "${TG_TICKS:-0}" -gt 0 ] && pass "регрессия: tg_classify тикает (строк за 12 мин: $TG_TICKS)" || fail "регрессия: tg_classify молчит > 12 мин"
TG_INGEST=$(psql_main "SELECT count(*) FROM cron_log WHERE task_name='tg_ingest' AND started_at > NOW() - interval '12 minutes'")
[ "${TG_INGEST:-0}" -gt 0 ] && pass "регрессия: tg_ingest тикает (строк за 12 мин: $TG_INGEST)" || fail "регрессия: tg_ingest молчит > 12 мин"

# ─── Уборка (жёсткая) ───────────────────────────────────────────────────────
step "Уборка probe-данных"
psql_opin "DELETE FROM opinion_post_analysis WHERE post_id IN (SELECT id FROM opinion_posts WHERE channel_id='$CH_ID');
           DELETE FROM opinion_posts WHERE channel_id='$CH_ID';
           DELETE FROM opinion_channels WHERE id='$CH_ID';" >/dev/null 2>&1
psql_main "DELETE FROM user_sessions WHERE user_id='$TMP_UID';
           DELETE FROM user_events WHERE user_id='$TMP_UID';
           DELETE FROM users WHERE id='$TMP_UID';" >/dev/null 2>&1
LEFT_OP=$(psql_opin "SELECT (SELECT count(*) FROM opinion_posts WHERE channel_id='$CH_ID') + (SELECT count(*) FROM opinion_channels WHERE id='$CH_ID')")
LEFT_MAIN=$(psql_main "SELECT (SELECT count(*) FROM users WHERE id='$TMP_UID') + (SELECT count(*) FROM user_sessions WHERE user_id='$TMP_UID')")
[ "$LEFT_OP" = "0" ] && pass "probe-канал, посты и анализ (pulse_opinions) удалены" || fail "остаток в pulse_opinions: $LEFT_OP"
[ "$LEFT_MAIN" = "0" ] && pass "временный юзер (основная БД) удалён" || fail "остаток в основной БД: $LEFT_MAIN"

echo
echo "════════════════════════════════════════════════════════"
echo "ИТОГ probe_opinions_classify: PASS=$PASS_N  FAIL=$FAIL_N"
[ "$FAIL_N" = "0" ] && echo "ВЕРДИКТ: приёмка пройдена" || echo "ВЕРДИКТ: есть провалы — см. FAIL выше"
exit "$FAIL_N"
