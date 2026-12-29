#!/bin/bash
# =============================================================================
# PULSE — ТЗ-295: probe приёмки «Базовая лента экспертов» (§3 ТЗ-295)
# Запуск на сервере ПОСЛЕ деплоя бэкенда и фронтенда (контейнеры живы).
#
#   BASE_URL    https://<домен>   (обяз.)
#   PG_CTN      имя контейнера postgres (default: pulse-postgres)
#   PG_USER     пользователь БД    (default: pulse_user)
#
#   ./probe_tz295.sh
#
# Продуктовые данные НЕ трогает: seed-канал/посты и временный юзер — только
# Решение 2026-12-29: лента читает контур «Мнения» (pulse_opinions: opinion_channels/
# opinion_posts) — новостный контур tg_* остаётся архивом под будущие сюжеты.
#
# Задел ТЗ-188 (саммари дня + фильтр type): в контуре мнений потребуется аналог
# tg_post_analysis (отдельная таблица в pulse_opinions, LLM-контур) — параметр
# type в API уже зарезервирован, контракт ломаться не будет.
# probe_* данные в конце жёстко удаляются (контур мнений продовых каналов кроме
# брокеров не содержит — seed детерминирован, проверки идут по нему).
# EXPLAIN-проверка на 10К строк — в транзакции с ROLLBACK, в БД не остаётся.
# =============================================================================
set -u

BASE_URL="${BASE_URL:?BASE_URL обязателен, вида https://pulse.example.com}"
PG_CTN="${PG_CTN:-pulse-postgres}"
PG_USER="${PG_USER:-pulse_user}"

PASS_N=0; FAIL_N=0
pass() { PASS_N=$((PASS_N+1)); echo "  PASS  $1"; }
fail() { FAIL_N=$((FAIL_N+1)); echo "  FAIL  $1"; }
step() { echo; echo "── $1 ─────────────────────────────────────────"; }

J() { python3 -c "import sys,json; d=json.load(sys.stdin); print(eval(sys.argv[1]))" "$1" 2>/dev/null; }
psql_main()  { docker exec "$PG_CTN" psql -U "$PG_USER" -d pulse -tAc "$1"; }
# Контур «Мнения» (ТЗ-294) — лента хаба читает pulse_opinions (решение 2026-12-29)
psql_opin()  { docker exec "$PG_CTN" psql -U "$PG_USER" -d pulse_opinions -tAc "$1"; }

# ─── Временный юзер (hub API — только authMiddleware, админ не нужен) ───────
step "Служебное: временный юзер + seed-канал с постами"
TS=$(date +%s)
TMP_EMAIL="probe-tz295-$TS@example.com"
TMP_USER="probe295$TS"
REG=$(curl -sS -X POST "$BASE_URL/api/auth/register" -H "Content-Type: application/json" \
  -d "{\"email\":\"$TMP_EMAIL\",\"username\":\"$TMP_USER\",\"password\":\"$(head -c 12 /dev/urandom | base64 | tr -dc 'a-zA-Z0-9')aA1\"}")
JWT_T=$(echo "$REG" | J "d.get('token','')")
[ -n "${JWT_T:-}" ] && pass "временный юзер зарегистрирован (JWT получен)" || { fail "регистрация юзера: $REG"; exit 1; }
TMP_UID=$(psql_main "SELECT id FROM users WHERE email='$TMP_EMAIL'")
hdr=(-H "Authorization: Bearer $JWT_T" -H "Content-Type: application/json")

# Seed: активный брокерский канал (25 постов, один edited, один без permalink)
# + неактивный канал (должен быть исключён из /api/hub/channels).
CH_ID=$(psql_opin "INSERT INTO opinion_channels (rss_url, title, username, author_type)
  VALUES ('https://example.com/probe-tz295-$TS.xml','probe-hub-канал','probe_hub_$TS','broker')
  RETURNING id" | grep -oE '[0-9a-f-]{36}' | head -1)
psql_opin "INSERT INTO opinion_channels (rss_url, title, author_type, is_active)
  VALUES ('https://example.com/probe-tz295-inactive-$TS.xml','probe-inactive','blogger',false)" >/dev/null
LONG_TEXT=$(python3 -c "print('А'*300)")
psql_opin "INSERT INTO opinion_posts (channel_id, external_id, content_hash, text, posted_at, permalink, edit_detected_at)
  SELECT '$CH_ID', 'probe-' || g, md5('probe-' || g),
         CASE WHEN g = 1 THEN '$LONG_TEXT' ELSE 'Текст probe-поста номер ' || g END,
         NOW() - (g || ' minutes')::interval,
         CASE WHEN g = 2 THEN NULL ELSE 'https://t.me/probe_hub_$TS/' || g END,
         CASE WHEN g = 1 THEN NOW() ELSE NULL END
  FROM generate_series(1, 25) g" >/dev/null
[ "$(psql_opin "SELECT count(*) FROM opinion_posts WHERE channel_id='$CH_ID'")" = "25" ] \
  && pass "seed: 25 постов (1 длинный, 1 без permalink, 1 edited)" || fail "seed постов"

# ─── §3.1 EXPLAIN: индекс idx_op_posts_posted_at, нет seq scan (10К, ROLLBACK) ─
step "§3.1 EXPLAIN ленты на 10К строк (транзакция + ROLLBACK)"
PLAN=$(docker exec "$PG_CTN" psql -U "$PG_USER" -d pulse_opinions -tAc "
  BEGIN;
  INSERT INTO opinion_posts (channel_id, external_id, content_hash, text, posted_at)
    SELECT '$CH_ID', 'explain-' || g, md5('explain-' || g), 'x', NOW() - (g || ' minutes')::interval
    FROM generate_series(1, 10000) g;
  EXPLAIN SELECT p.id, LEFT(p.text, 200) AS excerpt, p.posted_at, p.permalink, p.edit_detected_at,
                 c.id, c.title, c.username, c.author_type
          FROM opinion_posts p JOIN opinion_channels c ON c.id = p.channel_id
          WHERE c.is_active = true
          ORDER BY p.posted_at DESC, p.id DESC LIMIT 20 OFFSET 0;
  ROLLBACK;" 2>&1)
echo "$PLAN" | grep -q "idx_op_posts_posted_at" \
  && pass "план использует idx_op_posts_posted_at" || fail "индекс не используется: $(echo "$PLAN" | head -3)"
echo "$PLAN" | grep -q "Seq Scan on opinion_posts" \
  && fail "Seq Scan on opinion_posts в плане" || pass "Seq Scan отсутствует"

# ─── §3.2 Лента: сортировка, выжимка ≤200, нет text/edited_text, permalink ───
step "§3.2 GET /api/hub/feed под JWT"
RESP=$(curl -sS "${BASE_URL}/api/hub/feed?limit=50&channel_id=$CH_ID" "${hdr[@]}")
CODE_FEED=$(curl -sS -o /dev/null -w '%{http_code}' "${BASE_URL}/api/hub/feed" "${hdr[@]}")
[ "$CODE_FEED" = "200" ] && pass "feed → 200" || fail "feed → $CODE_FEED"
N=$(echo "$RESP" | J "len(d['posts'])")
[ "$N" = "25" ] && pass "постов 25 (limit=50, seed-канал)" || fail "постов: $N (ожидалось 25)"
SORTED=$(echo "$RESP" | python3 -c "import sys,json; ps=json.load(sys.stdin)['posts']; print(all(ps[i-1]['posted_at']>=ps[i]['posted_at'] for i in range(1,len(ps))))")
[ "$SORTED" = "True" ] && pass "сортировка posted_at DESC" || fail "сортировка нарушена"
MAXLEN=$(echo "$RESP" | python3 -c "import sys,json; ps=json.load(sys.stdin)['posts']; print(max(len(p['excerpt']) for p in ps))")
[ "$MAXLEN" -le 200 ] && pass "все excerpt ≤ 200 симв. (max=$MAXLEN)" || fail "excerpt > 200: $MAXLEN"
LEAK=$(echo "$RESP" | python3 -c "
import sys,json
ps=json.load(sys.stdin)['posts']
leaks=[k for p in ps for k in p.keys() if k in ('text','edited_text')]
print(' '.join(set(leaks)) if leaks else '')")
[ -z "$LEAK" ] && pass "полей text/edited_text в ответе нет" || fail "утечка полей: $LEAK"
PERMA=$(echo "$RESP" | python3 -c "import sys,json; ps=json.load(sys.stdin)['posts']; print(next((p['permalink'] for p in ps if p['permalink'] is None), 'ALL_SET'))")
[ "$PERMA" = "ALL_SET" ] && fail "permalink NULL не прозрачен" || pass "permalink NULL проходит как null (не синтезируется)"
echo "$RESP" | python3 -c "import sys,json; ps=json.load(sys.stdin)['posts']; p=ps[0]; ok=isinstance(p.get('edited'),bool) and p['channel'].get('author_type')=='broker' and p['channel'].get('title'); print('OK' if ok else 'BAD')" | grep -q OK \
  && pass "shape карточки (edited bool, channel.author_type/title)" || fail "shape карточки"

# ─── §3.3 Auth и фильтры ────────────────────────────────────────────────────
step "§3.3 Без JWT → 401; фильтры; невалидный author_type → 400"
CODE=$(curl -sS -o /dev/null -w '%{http_code}' "${BASE_URL}/api/hub/feed")
[ "$CODE" = "401" ] && pass "feed без JWT → 401" || fail "feed без JWT → $CODE"
CODE=$(curl -sS -o /dev/null -w '%{http_code}' "${BASE_URL}/api/hub/channels")
[ "$CODE" = "401" ] && pass "channels без JWT → 401" || fail "channels без JWT → $CODE"
# Фильтры детерминированы seed-каналом (без него счётчики поплывут при живых каналах)
F1R=$(curl -sS "${BASE_URL}/api/hub/feed?author_type=broker&channel_id=$CH_ID&limit=50" "${hdr[@]}")
F1=$(echo "$F1R" | J "len(d['posts'])")
F1T=$(echo "$F1R" | python3 -c "import sys,json; ps=json.load(sys.stdin)['posts']; print('OK' if all(p['channel']['author_type']=='broker' for p in ps) else 'BAD')")
{ [ "$F1" = "25" ] && [ "$F1T" = "OK" ]; } && pass "author_type=broker → 25 постов, все broker" || fail "author_type=broker → $F1/$F1T"
F2=$(curl -sS "${BASE_URL}/api/hub/feed?channel_id=$CH_ID&limit=50" "${hdr[@]}" | J "len(d['posts'])")
[ "$F2" = "25" ] && pass "channel_id → 25 постов" || fail "channel_id → $F2"
F3=$(curl -sS "${BASE_URL}/api/hub/feed?channel_id=$CH_ID&author_type=broker&limit=50" "${hdr[@]}" | J "len(d['posts'])")
[ "$F3" = "25" ] && pass "комбинация фильтров → 25" || fail "комбинация → $F3"
F4=$(curl -sS "${BASE_URL}/api/hub/feed?channel_id=$CH_ID&author_type=gov&limit=50" "${hdr[@]}" | J "len(d['posts'])")
[ "$F4" = "0" ] && pass "комбинация без пересечений → 0" || fail "gov+channel → $F4"
CODE=$(curl -sS -o /dev/null -w '%{http_code}' "${BASE_URL}/api/hub/feed?author_type=analyst" "${hdr[@]}")
[ "$CODE" = "400" ] && pass "невалидный author_type → 400" || fail "невалидный author_type → $CODE"
CODE=$(curl -sS -o /dev/null -w '%{http_code}' "${BASE_URL}/api/hub/feed?channel_id=junk" "${hdr[@]}")
[ "$CODE" = "400" ] && pass "невалидный channel_id → 400" || fail "невалидный channel_id → $CODE"

# ─── §3.4 Пагинация без пересечений и пропусков ───────────────────────────────
step "§3.4 Пагинация offset 0 / 20"
P1=$(curl -sS "${BASE_URL}/api/hub/feed?limit=20&offset=0&channel_id=$CH_ID" "${hdr[@]}" | python3 -c "import sys,json; print(' '.join(p['id'] for p in json.load(sys.stdin)['posts']))")
P2=$(curl -sS "${BASE_URL}/api/hub/feed?limit=20&offset=20&channel_id=$CH_ID" "${hdr[@]}" | python3 -c "import sys,json; print(' '.join(p['id'] for p in json.load(sys.stdin)['posts']))")
N1=$(echo "$P1" | wc -w | tr -d ' '); N2=$(echo "$P2" | wc -w | tr -d ' ')
OVERLAP=$(echo "$P1 $P2" | tr ' ' '\n' | sort | uniq -d | wc -l | tr -d ' ')
[ "$N1" = "20" ] && [ "$N2" = "5" ] && [ "$OVERLAP" = "0" ] \
  && pass "offset 0/20: 20+5, пересечений 0" || fail "пагинация: $N1+$N2, overlap=$OVERLAP"

# ─── §3.5 Каналы для фильтра ────────────────────────────────────────────────
step "§3.5 GET /api/hub/channels"
CHS=$(curl -sS "${BASE_URL}/api/hub/channels" "${hdr[@]}")
HAS_PROBE=$(echo "$CHS" | python3 -c "import sys,json; cs=json.load(sys.stdin)['channels']; print('OK' if any(c['title']=='probe-hub-канал' for c in cs) else 'NO')")
[ "$HAS_PROBE" = "OK" ] && pass "активный seed-канал в списке" || fail "seed-канала нет в списке"
NO_INACTIVE=$(echo "$CHS" | python3 -c "import sys,json; cs=json.load(sys.stdin)['channels']; print('OK' if not any(c['title']=='probe-inactive' for c in cs) else 'BAD')")
[ "$NO_INACTIVE" = "OK" ] && pass "неактивный канал исключён" || fail "неактивный канал в списке!"
SHAPE_OK=$(echo "$CHS" | python3 -c "
import sys,json
cs=json.load(sys.stdin)['channels']
c=next((x for x in cs if x['title']=='probe-hub-канал'), None)
print('OK' if c and isinstance(c['author_type'],str) and isinstance(c['post_count_30d'],int) else 'BAD')")
[ "$SHAPE_OK" = "OK" ] && pass "у канала author_type и post_count_30d — число" || fail "shape канала"

# ─── §3.6 Фронтенд: роут и пункт меню в собранном бандле ────────────────────
step "§3.6 Фронтенд: /experts в бандле"
DIST_ROOT=$(docker exec pulse-caddy sh -c 'ls /srv/dist' 2>/dev/null | head -1)
ASSET=$(docker exec pulse-caddy sh -c "grep -rhoE '/assets/[A-Za-z0-9_.-]+\.js' /srv/dist/index.html | head -3 | tr '\n' ' '" 2>/dev/null)
FOUND=0
for a in $ASSET; do
  if docker exec pulse-caddy sh -c "grep -lq 'Эксперты' '/srv/dist$a' 2>/dev/null" && \
     docker exec pulse-caddy sh -c "grep -lq '/experts' '/srv/dist$a' 2>/dev/null"; then FOUND=1; break; fi
done
[ "$FOUND" = "1" ] && pass "пункт «Эксперты» и роут /experts в JS-бандле" \
  || fail "пункт/роут не найдены в бандле (деплой фронта состоялся?)"

# ─── §3.7 Регрессия ─────────────────────────────────────────────────────────
step "§3.7 Регрессия новостного контура"
CODE=$(curl -sS -o /dev/null -w '%{http_code}' "${BASE_URL}/api/news?limit=1&all=true" "${hdr[@]}")
[ "$CODE" = "200" ] && pass "новостная лента → 200" || fail "новостная лента → $CODE"
TG_TICKS=$(psql_main "SELECT count(*) FROM cron_log WHERE task_name='tg_ingest' AND started_at > NOW() - interval '12 minutes'")
[ "${TG_TICKS:-0}" -gt 0 ] && pass "tg_ingest тикает (строк в cron_log за 12 мин: $TG_TICKS)" || fail "tg_ingest молчит > 12 мин"

# ─── Уборка (жёсткая: контура продовых данных нет — probe только наш) ───────
step "Уборка probe-данных"
psql_opin "DELETE FROM opinion_posts WHERE channel_id='$CH_ID';
           DELETE FROM opinion_channels WHERE id='$CH_ID';
           DELETE FROM opinion_channels WHERE rss_url LIKE 'https://example.com/probe-tz295-inactive-%';" >/dev/null 2>&1
psql_main "DELETE FROM user_sessions WHERE user_id='$TMP_UID';
           DELETE FROM user_events WHERE user_id='$TMP_UID';
           DELETE FROM users WHERE id='$TMP_UID';" >/dev/null 2>&1
LEFT=$(($(psql_opin "SELECT (SELECT count(*) FROM opinion_posts WHERE channel_id='$CH_ID') + (SELECT count(*) FROM opinion_channels WHERE id='$CH_ID')") + $(psql_main "SELECT (SELECT count(*) FROM users WHERE id='$TMP_UID') + (SELECT count(*) FROM user_sessions WHERE user_id='$TMP_UID')")))
[ "$LEFT" = "0" ] && pass "probe-канал, посты и временный юзер удалены" || fail "остаток probe-строк: $LEFT"

echo
echo "════════════════════════════════════════════════════════"
echo "ИТОГ probe_tz295: PASS=$PASS_N  FAIL=$FAIL_N"
[ "$FAIL_N" = "0" ] && echo "ВЕРДИКТ: ТЗ-295 приёмка пройдена" || echo "ВЕРДИКТ: есть провалы — см. FAIL выше"
exit "$FAIL_N"
