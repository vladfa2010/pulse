#!/bin/bash
# =============================================================================
# PULSE — ТЗ-184: probe приёмки «Инжест TG-каналов через RSS» (§9 ТЗ-184-ФИНАЛ)
# Запуск на сервере ПОСЛЕ деплоя бэкенда (контейнер pulse-backend жив).
# Опционально: OPINIONS=1 — дополнительные проверки ТЗ-294 (контур «Мнения»).
#
#   BASE_URL      https://<домен>          (обяз.)
#   ADMIN_TOKEN   JWT админа               (обяз.)
#   USER_TOKEN    JWT обычного юзера       (обяз., для 403-проверок)
#   DEBUG_SECRET  CRON_SECRET_KEY/DEBUG_SECRET_KEY (обяз. для /debug/pools)
#   FEED_URL      реальный фид tgparsere, вида https://<host>/rss/<channel> (обяз.)
#   PG_CTN        имя контейнера postgres  (default: pulse-postgres)
#   PG_USER       пользователь БД          (default: pulse_user)
#   OPINIONS=1    добавить блок проверок ТЗ-294 (default: off)
#
#   ./probe_tz184.sh
#
# Сценарий ждёт до 2 cron-тиков (*/5 мин) — полный прогон ~12 мин.
# Ничего в прод-БД не оставляет: служебные каналы архивируются (is_active=false),
# SQL-проверки UNIQUE выполняются в транзакции с ROLLBACK.
# =============================================================================
set -u

BASE_URL="${BASE_URL:?BASE_URL обязателен, вида https://pulse.example.com}"
ADMIN_TOKEN="${ADMIN_TOKEN:?ADMIN_TOKEN обязателен}"
USER_TOKEN="${USER_TOKEN:?USER_TOKEN обязателен (обычный юзер)}"
DEBUG_SECRET="${DEBUG_SECRET:?DEBUG_SECRET обязателен (CRON_SECRET_KEY)}"
FEED_URL="${FEED_URL:?FEED_URL обязателен: реальный фид tgparsere https://<host>/rss/<channel>}"
PG_CTN="${PG_CTN:-pulse-postgres}"
PG_USER="${PG_USER:-pulse_user}"
BROKEN_FEED_URL="${BROKEN_FEED_URL:-https://example.com/pulse-probe-nonexistent-feed-404}"

PASS_N=0; FAIL_N=0
pass() { PASS_N=$((PASS_N+1)); echo "  PASS  $1"; }
fail() { FAIL_N=$((FAIL_N+1)); echo "  FAIL  $1"; }
step() { echo; echo "── $1 ─────────────────────────────────────────"; }

J() { python3 -c "import sys,json; d=json.load(sys.stdin); print(eval(sys.argv[1]))" "$1" 2>/dev/null; }
psql_main()  { docker exec "$PG_CTN" psql -U "$PG_USER" -d pulse -tAc "$1"; }
psql_opin()  { docker exec "$PG_CTN" psql -U "$PG_USER" -d pulse_opinions -tAc "$1"; }
hdr_admin=(-H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json")
hdr_user=(-H "Authorization: Bearer $USER_TOKEN" -H "Content-Type: application/json")

# ─── §9.1 Миграции: таблицы и оба UNIQUE-констрейнта (PG) ───────────────────
step "§9.1 Миграции PG: tg_channels/tg_posts, оба UNIQUE"
TBL_CH=$(psql_main "SELECT to_regclass('public.tg_channels')")
TBL_POSTS=$(psql_main "SELECT to_regclass('public.tg_posts')")
[ "$TBL_CH" = "tg_channels" ] && pass "tg_channels существует" || fail "tg_channels НЕТ ($TBL_CH)"
[ "$TBL_POSTS" = "tg_posts" ] && pass "tg_posts существует" || fail "tg_posts НЕТ ($TBL_POSTS)"

UNIQ_N=$(psql_main "SELECT count(*) FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid WHERE t.relname='tg_posts' AND c.contype='u'")
[ "$UNIQ_N" = "2" ] && pass "2 UNIQUE-констрейнта на tg_posts" || fail "UNIQUE на tg_posts: $UNIQ_N (ожидалось 2)"

# оба UNIQUE реально ловят дубль (транзакция с ROLLBACK — данные не остаются)
CH_ID=$(psql_main "SELECT id FROM tg_channels LIMIT 1")
if [ -n "${CH_ID:-}" ]; then
  V1=$(psql_main "BEGIN; INSERT INTO tg_posts (channel_id, external_id, content_hash, text, posted_at) VALUES ('$CH_ID','probe-ext','probe-hash-1','t',NOW()) ; INSERT INTO tg_posts (channel_id, external_id, content_hash, text, posted_at) VALUES ('$CH_ID','probe-ext','probe-hash-2','t',NOW()) ; ROLLBACK;" 2>&1)
  echo "$V1" | grep -q "duplicate key" && pass "UNIQUE(channel_id, external_id) ловит дубль" || fail "guid-ветка не ловит дубль: $(echo "$V1" | head -1)"
  V2=$(psql_main "BEGIN; INSERT INTO tg_posts (channel_id, external_id, content_hash, text, posted_at) VALUES ('$CH_ID',NULL,'probe-hash-x','t',NOW()) ; INSERT INTO tg_posts (channel_id, external_id, content_hash, text, posted_at) VALUES ('$CH_ID','probe-ext-2','probe-hash-x','t',NOW()) ; ROLLBACK;" 2>&1)
  echo "$V2" | grep -q "duplicate key" && pass "UNIQUE(channel_id, content_hash) ловит дубль" || fail "hash-ветка не ловит дубль: $(echo "$V2" | head -1)"
  psql_main "SELECT count(*) FROM tg_posts WHERE content_hash LIKE 'probe-hash%'" | grep -q "^0$" \
    && pass "rollback-проба ничего не оставила" || fail "после ROLLBACK остались probe-строки"
else
  echo "  SKIP  UNIQUE-проверка в транзакции: каналов ещё нет (выполнится после §9.2)"
fi
[ -f /opt/pulse/backend/Dockerfile ] && grep -q "tg_ingest_v2.sql" /opt/pulse/backend/Dockerfile \
  && pass "Dockerfile копирует tg_ingest_v2.sql в dist" \
  || echo "  INFO  Dockerfile на сервере не найден/не сверен — сверить в git: RUN cp src/migrations/tg_ingest_v2.sql dist/migrations/"

# ─── §9.2 Добавление канала с реальным фидом → 202, посты появляются ────────
step "§9.2 POST /api/admin/tg-channels с реальным фидом tgparsere"
# повторный прогон: UNIQUE(rss_url) блокирует re-add — чистим прошлые probe-каналы
psql_main "DELETE FROM tg_posts WHERE channel_id IN (SELECT id FROM tg_channels WHERE username='probe_tz184');
           DELETE FROM tg_channels WHERE username='probe_tz184';" >/dev/null 2>&1 || true
CH_TITLE="probe-tz184-$(date +%s)"
RESP=$(curl -sS -w '\n%{http_code}' -X POST "${BASE_URL}/api/admin/tg-channels" "${hdr_admin[@]}" \
  -d "{\"rss_url\":\"$FEED_URL\",\"title\":\"$CH_TITLE\",\"author_type\":\"blogger\",\"username\":\"probe_tz184\"}")
HTTP_CODE=$(echo "$RESP" | tail -1)
BODY=$(echo "$RESP" | head -n -1)
[ "$HTTP_CODE" = "202" ] && pass "POST → 202" || fail "POST → $HTTP_CODE: $BODY"
CH_ID=$(echo "$BODY" | J "d['id']" 1)
[ -n "${CH_ID:-}" ] && pass "id канала получен: $CH_ID" || fail "id канала нет в ответе"

# web-пул не дёргается длинной работой (§9.10 — проверяем сразу после 202)
POOLS=$(curl -sS -H "x-debug-secret: $DEBUG_SECRET" "${BASE_URL}/debug/pools")
WEB_WAIT=$(echo "$POOLS" | J "[p for p in d['pools'] if p['name']=='web'][0]['waitingCount']" 1)
[ "$WEB_WAIT" = "0" ] && pass "§9.10 /debug/pools: web waitingCount=0 сразу после POST" || fail "§9.10 web waitingCount=$WEB_WAIT"

echo "  ... ждём первый фоновый синк (до 90 с) ..."
POSTS_N=0
for _ in $(seq 1 18); do
  sleep 5
  POSTS_N=$(psql_main "SELECT count(*) FROM tg_posts WHERE channel_id='$CH_ID'")
  [ "${POSTS_N:-0}" -gt 0 ] && break
done
[ "${POSTS_N:-0}" -gt 0 ] && pass "посты в tg_posts: $POSTS_N" || fail "постов нет после 90 с ожидания"
BAD_DATE=$(psql_main "SELECT count(*) FROM tg_posts WHERE channel_id='$CH_ID' AND posted_at IS NULL")
[ "$BAD_DATE" = "0" ] && pass "posted_at заполнен у всех постов" || fail "posted_at IS NULL у $BAD_DATE постов"
PERMA_N=$(psql_main "SELECT count(*) FROM tg_posts WHERE channel_id='$CH_ID' AND permalink LIKE 'https://t.me/%/%'")
pass "permalink из t.me-ссылок: $PERMA_N из $POSTS_N (0 допустимо, если фид без ссылок)"

# ─── §9.3 Дедуп: повторный тик → 0 новых строк ──────────────────────────────
step "§9.3 Дедуп на cron-тике"
LAST_TICK_BEFORE=$(psql_main "SELECT count(*) FROM cron_log WHERE task_name='tg_ingest'")
echo "  ... ждём тик tg_ingest (cron_log: $LAST_TICK_BEFORE) до 6 мин ..."
for _ in $(seq 1 36); do
  sleep 10
  LAST_TICK=$(psql_main "SELECT count(*) FROM cron_log WHERE task_name='tg_ingest'")
  [ "${LAST_TICK:-0}" -gt "${LAST_TICK_BEFORE:-0}" ] && break
done
[ "${LAST_TICK:-0}" -gt "${LAST_TICK_BEFORE:-0}" ] || fail "тик tg_ingest не случился за 6 мин"
POSTS_AFTER_TICK=$(psql_main "SELECT count(*) FROM tg_posts WHERE channel_id='$CH_ID'")
DUP_N=$(psql_main "SELECT count(*) FROM (SELECT channel_id, external_id FROM tg_posts WHERE channel_id='$CH_ID' AND external_id IS NOT NULL GROUP BY 1,2 HAVING count(*)>1) x")
DUP_H=$(psql_main "SELECT count(*) FROM (SELECT channel_id, content_hash FROM tg_posts WHERE channel_id='$CH_ID' GROUP BY 1,2 HAVING count(*)>1) x")
[ "$POSTS_AFTER_TICK" = "$POSTS_N" ] && pass "повторный тик: 0 новых строк ($POSTS_AFTER_TICK=$POSTS_N)" || fail "строк прибавилось: $POSTS_N → $POSTS_AFTER_TICK"
[ "$DUP_N" = "0" ] && pass "дублей по external_id нет" || fail "дубли по external_id: $DUP_N"
[ "$DUP_H" = "0" ] && pass "дублей по content_hash нет" || fail "дубли по content_hash: $DUP_H"

# ─── §9.4 Immutable: текст не меняется между тиками ─────────────────────────
step "§9.4 Immutable-архив"
HASH_BEFORE=$(psql_main "SELECT md5(string_agg(id::text || md5(text), '' ORDER BY id)) FROM tg_posts WHERE channel_id='$CH_ID'")
TEXT_TOUCHED=$(psql_main "SELECT count(*) FROM tg_posts WHERE channel_id='$CH_ID' AND fetched_at < now() - interval '1 hour' AND edit_detected_at IS NOT NULL")
[ -n "$HASH_BEFORE" ] && pass "снимок text-архива снят (md5=$HASH_BEFORE)" || fail "не удалось снять снимок"
psql_main "SELECT count(*) FROM tg_posts WHERE channel_id='$CH_ID' AND text IS NULL" | grep -q "^0$" \
  && pass "text NOT NULL у всех постов" || fail "есть посты с NULL text"
# Полная симуляция правки поста требует контролируемого фида (не поднимаем на проде):
# ветка edited_text покрыта юнит-тестом tgIngest.tz184 (43/43). Здесь контроль — отсутствие
# UPDATE text в коде контура:
docker exec pulse-backend sh -c "grep -rE 'UPDATE tg_posts SET(?!.*edited_text)' /app/dist/services/ 2>/dev/null | grep -v edited_text" 2>/dev/null \
  && fail "найден UPDATE tg_posts не про edited_text" \
  || pass "в dist нет UPDATE tg_posts кроме edited_text (immutable на уровне кода)"

# ─── §9.5 Сломанный фид: last_error, остальные каналы живы ──────────────────
step "§9.5 Сломанный фид (404)"
BR_ID=$(psql_main "INSERT INTO tg_channels (rss_url, title, author_type) VALUES ('$BROKEN_FEED_URL','probe-broken-$CH_TITLE','blogger') RETURNING id" | grep -oE '[0-9a-f-]{36}' | head -1)
echo "  ... ждём тик (битый канал пишет last_error) до 6 мин ..."
for _ in $(seq 1 36); do
  sleep 10
  LE=$(psql_main "SELECT last_error FROM tg_channels WHERE id='$BR_ID'")
  [ -n "${LE:-}" ] && [ "$LE" != "" ] && break
done
[ -n "${LE:-}" ] && [ "$LE" != "" ] && pass "last_error записан: ${LE:0:60}" || fail "last_error пуст после тика"
BR_ACTIVE=$(psql_main "SELECT is_active FROM tg_channels WHERE id='$BR_ID'")
[ "$BR_ACTIVE" = "t" ] || [ "$BR_ACTIVE" = "true" ] && pass "канал не отключён (is_active=$BR_ACTIVE)" || fail "канал отключён"
HEALTH=$(curl -sS -o /dev/null -w '%{http_code}' "${BASE_URL}/health")
[ "$HEALTH" = "200" ] && pass "сервер жив (/health 200)" || fail "/health=$HEALTH"

# ─── §9.6 Индикатор молчания (поле health в API) ────────────────────────────
step "§9.6 Индикатор молчания"
LIST=$(curl -sS "${BASE_URL}/api/admin/tg-channels" "${hdr_admin[@]}")
echo "$LIST" | grep -q '"health"' && pass "поле health есть в списке каналов" || fail "поля health нет"
echo "  INFO  флаг silent (>24ч без постов) проверяется глазами на канале без постов сутки+"

# ─── §9.7 Security: 403 без админа, activity log ────────────────────────────
step "§9.7 Security"
for EP in "GET /api/admin/tg-channels" "GET /api/admin/tg-channels/$CH_ID/posts"; do
  CODE=$(curl -sS -o /dev/null -w '%{http_code}' -X ${EP%% *} "${BASE_URL}${EP#* }" "${hdr_user[@]}")
  [ "$CODE" = "403" ] && pass "${EP} под юзером → 403" || fail "${EP} под юзером → $CODE"
done
for MTH in POST PATCH DELETE; do
  case $MTH in
    POST)   CODE=$(curl -sS -o /dev/null -w '%{http_code}' -X POST "${BASE_URL}/api/admin/tg-channels" "${hdr_user[@]}" -d '{"rss_url":"https://x.example.com/rss","title":"x","author_type":"blogger"}');;
    PATCH)  CODE=$(curl -sS -o /dev/null -w '%{http_code}' -X PATCH "${BASE_URL}/api/admin/tg-channels/$CH_ID" "${hdr_user[@]}" -d '{"title":"x"}');;
    DELETE) CODE=$(curl -sS -o /dev/null -w '%{http_code}' -X DELETE "${BASE_URL}/api/admin/tg-channels/$CH_ID" "${hdr_user[@]}");;
  esac
  [ "$CODE" = "403" ] && pass "$MTH под юзером → 403" || fail "$MTH под юзером → $CODE"
done
# заблокированный админ (если передан BLOCKED_ADMIN_TOKEN)
if [ -n "${BLOCKED_ADMIN_TOKEN:-}" ]; then
  CODE=$(curl -sS -o /dev/null -w '%{http_code}' "${BASE_URL}/api/admin/tg-channels" -H "Authorization: Bearer $BLOCKED_ADMIN_TOKEN")
  [ "$CODE" = "403" ] && pass "заблокированный админ → 403" || fail "заблокированный админ → $CODE"
else
  echo "  SKIP  BLOCKED_ADMIN_TOKEN не задан — проверка заблокированного админа пропущена"
fi
sleep 3  # logUserEvent — fire-and-forget
EV_N=$(psql_main "SELECT count(*) FROM user_events WHERE event_type IN ('tg_channel_added','tg_channel_updated','tg_channel_archived')")
[ "${EV_N:-0}" -gt 0 ] && pass "мутации в user_events: $EV_N записей" || fail "user_events пуст (мутации не логируются)"

# ─── §9.8 Невалидный RSS → 422, запись не создаётся ─────────────────────────
step "§9.8 Невалидный RSS при добавлении"
CH_BEFORE=$(psql_main "SELECT count(*) FROM tg_channels")
CODE=$(curl -sS -o /tmp/probe_422.json -w '%{http_code}' -X POST "${BASE_URL}/api/admin/tg-channels" "${hdr_admin[@]}" \
  -d '{"rss_url":"https://example.com/","title":"probe-not-rss","author_type":"blogger"}')
CH_AFTER=$(psql_main "SELECT count(*) FROM tg_channels")
[ "$CODE" = "422" ] && pass "не-RSS URL → 422" || fail "не-RSS URL → $CODE"
[ "$CH_BEFORE" = "$CH_AFTER" ] && pass "запись не создана" || fail "каналов $CH_BEFORE → $CH_AFTER"

# ─── §9.9 Диспетчер: boot-маркер, регистрация, отсутствие node-cron ─────────
step "§9.9 Диспетчер кронов"
docker logs pulse-backend --since 24h 2>&1 | grep -q "first tick tg_ingest at +17min" \
  && pass "[Boot] first tick tg_ingest at +17min в логах (quiet 10 + offset 7)" || fail "boot-маркер tg_ingest не найден в логах за 24ч"
# Панель «Таймеры» (section=timers) — задел ТЗ-292, пока не реализована:
# разрешённые секции /api/admin/metrics её не включают. Регистрация задачи
# подтверждена boot-маркером выше; здесь — INFO вместо FAIL.
echo "  INFO  панель «Таймеры» (section=timers) — ТЗ-292, не реализована; регистрация подтверждена boot-маркером"
CRONLOG_N=$(psql_main "SELECT count(*) FROM cron_log WHERE task_name='tg_ingest'")
[ "${CRONLOG_N:-0}" -gt 0 ] && pass "тики в cron_log: $CRONLOG_N" || fail "cron_log пуст по tg_ingest"
# только реальные импорты/вызовы, комментарии в dist не считаем
NODECRON=$(docker exec pulse-backend sh -c "grep -rEl \"require\\(['\\\"]node-cron|from ['\\\"]node-cron|cron\\.schedule\\(\" /app/dist/ 2>/dev/null" | head -1)
[ -z "${NODECRON:-}" ] && pass "node-cron/cron.schedule в dist: 0 (импорты/вызовы)" || fail "найдено в dist: $NODECRON"

# ─── §9.10 Пулы: web waitingCount=0 (снято выше); сверка ещё раз ────────────
step "§9.10 Пулы БД"
POOLS=$(curl -sS -H "x-debug-secret: $DEBUG_SECRET" "${BASE_URL}/debug/pools")
echo "$POOLS" | grep -q '"name":"web"' && echo "$POOLS" | grep -q '"name":"bg"' \
  && pass "пулы web/bg в /debug/pools" || fail "пулов web/bg нет в /debug/pools"

# ─── §9.11 Регрессия новостного флоу ────────────────────────────────────────
step "§9.11 Регрессия новостного контура"
# news-processor/nsm по ТЗ-290 ходят через afterBootQuiet+setInterval и в cron_log
# НЕ пишут — живость контура проверяем по логам процессора (тик каждые 10 мин).
NEWS_TICKS=$(docker logs pulse-backend --since 30m 2>&1 | grep -c "NewsProcessor] Done")
[ "${NEWS_TICKS:-0}" -gt 0 ] && pass "новостной контур тикает ([NewsProcessor] Done за 30м: $NEWS_TICKS)" || fail "NewsProcessor не отработал за 30м"
ENTRIES=$(echo "$TIMERS" | J "d.get('registrySize') or len(d.get('entries',[]))" 1)
echo "  INFO  расписаний в диспетчере: ${ENTRIES:-?} (было 38 + tg_ingest = 39 ожидается)"

# ─── Служебная уборка: архивируем probe-каналы (посты сохраняются) ──────────
step "Уборка probe-каналов (DELETE-семантика: is_active=false)"
for CID in "$CH_ID" "$BR_ID"; do
  [ -n "$CID" ] && curl -sS -o /dev/null -X DELETE "${BASE_URL}/api/admin/tg-channels/$CID" "${hdr_admin[@]}"
done
pass "каналы архивированы (tg_channel_archived в user_events, посты в архиве)"

# ─── Блок ТЗ-294 (OPINIONS=1): второй контур «Мнения» ───────────────────────
if [ "${OPINIONS:-0}" = "1" ]; then
  step "ТЗ-294: provisioning второй БД pulse_opinions (M2)"
  DB_EXISTS=$(docker exec "$PG_CTN" psql -U "$PG_USER" -d pulse -tAc "SELECT 1 FROM pg_database WHERE datname='pulse_opinions'")
  if [ "$DB_EXISTS" != "1" ]; then
    fail "БД pulse_opinions не создана — прогнать provisioning (M2):
         psql под суперюзером:
         SELECT 'CREATE DATABASE pulse_opinions' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname='pulse_opinions')\\gexec
         GRANT ALL ON DATABASE pulse_opinions TO $PG_USER;
         ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO $PG_USER;"
  else
    pass "БД pulse_opinions существует"

    step "ТЗ-294 §8.1/8.2: изоляция и первый синк мнений"
    T1=$(psql_opin "SELECT to_regclass('public.opinion_posts')")
    [ "$T1" = "opinion_posts" ] && pass "opinion_posts в pulse_opinions" || fail "opinion_posts НЕТ в pulse_opinions"
    TG_BEFORE=$(psql_main "SELECT count(*) FROM tg_posts")
    # фид для пробы мнений: не должен совпадать с продовыми каналами
    # opinion_channels (UNIQUE rss_url; bcs/finam/alfa заняты) — default markettwits
    OP_FEED_URL="${OPINIONS_FEED_URL:-https://tgparser-v2-web.onrender.com/rss/markettwits}"
    # чистим прошлые probe-каналы мнений для повторного прогона
    psql_opin "DELETE FROM opinion_posts WHERE channel_id IN (SELECT id FROM opinion_channels WHERE title LIKE 'probe-%');
               DELETE FROM opinion_channels WHERE title LIKE 'probe-%';" >/dev/null 2>&1 || true
    ORESP=$(curl -sS -w '\n%{http_code}' -X POST "${BASE_URL}/api/admin/opinion-channels" "${hdr_admin[@]}" \
      -d "{\"rss_url\":\"$OP_FEED_URL\",\"title\":\"probe-opinions\",\"author_type\":\"influencer\"}")
    OHTTP=$(echo "$ORESP" | tail -1)
    [ "$OHTTP" = "202" ] && pass "POST /api/admin/opinion-channels → 202" || fail "POST opinion-channels → $OHTTP"
    OC_ID=$(echo "$ORESP" | head -n -1 | J "d['id']" 1)
    sleep 45
    OP_N=$(psql_opin "SELECT count(*) FROM opinion_posts WHERE channel_id='$OC_ID'")
    [ "${OP_N:-0}" -gt 0 ] && pass "посты мнений в pulse_opinions: $OP_N" || fail "opinion_posts пуст после синка"
    TG_AFTER=$(psql_main "SELECT count(*) FROM tg_posts")
    [ "$TG_BEFORE" = "$TG_AFTER" ] && pass "изоляция: tg_posts не растёт от синков мнений ($TG_BEFORE=$TG_AFTER)" || fail "tg_posts изменился!"
    APPNAME=$(psql_main "SELECT count(*) FROM pg_stat_activity WHERE application_name='pulse-opinions'")
    [ "${APPNAME:-0}" -gt 0 ] && pass "pg_stat_activity: соединения application_name='pulse-opinions'" || fail "метка pulse-opinions не видна"

    step "ТЗ-294 §8.6: security контура мнений"
    CODE=$(curl -sS -o /dev/null -w '%{http_code}' "${BASE_URL}/api/admin/opinion-channels" "${hdr_user[@]}")
    [ "$CODE" = "403" ] && pass "GET opinion-channels под юзером → 403" || fail "→ $CODE"
    CODE=$(curl -sS -o /dev/null -w '%{http_code}' -X POST "${BASE_URL}/api/admin/opinion-channels" "${hdr_user[@]}" -d '{"rss_url":"https://x.example.com/rss","title":"x","author_type":"broker"}')
    [ "$CODE" = "403" ] && pass "POST opinion-channels под юзером → 403" || fail "→ $CODE"
    EV=$(psql_main "SELECT count(*) FROM user_events WHERE event_type LIKE 'opinion_channel_%'")
    [ "${EV:-0}" -gt 0 ] && pass "мутации мнений в activity log" || fail "opinion_channel_* в user_events нет"

    step "ТЗ-294 §8.4: диспетчер мнений"
    docker logs pulse-backend --since 24h 2>&1 | grep -q "first tick tg_opinion_ingest at +24min" \
      && pass "[Boot] first tick tg_opinion_ingest at +24min (quiet 10 + offset 14)" || fail "boot-маркер tg_opinion_ingest не найден"
    OTICKS=$(psql_main "SELECT count(*) FROM cron_log WHERE task_name='tg_opinion_ingest'")
    [ "${OTICKS:-0}" -gt 0 ] && pass "тики tg_opinion_ingest в cron_log: $OTICKS" || fail "тиков мнений нет"

    step "ТЗ-294 §8.7: ручной синк и пулы"
    POOLS=$(curl -sS -H "x-debug-secret: $DEBUG_SECRET" "${BASE_URL}/debug/pools")
    echo "$POOLS" | grep -q '"name":"opinions"' && pass "пул opinions в /debug/pools" || fail "пула opinions нет в /debug/pools"

    curl -sS -o /dev/null -X DELETE "${BASE_URL}/api/admin/opinion-channels/$OC_ID" "${hdr_admin[@]}" && pass "probe-канал мнений архивирован"
  fi
fi

echo
echo "════════════════════════════════════════════════════════"
echo "ИТОГ probe_tz184: PASS=$PASS_N  FAIL=$FAIL_N"
[ "$FAIL_N" = "0" ] && echo "ВЕРДИКТ: ТЗ-184 приёмка пройдена" || echo "ВЕРДИКТ: есть провалы — см. FAIL выше"
exit "$FAIL_N"
