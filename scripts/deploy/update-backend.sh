#!/bin/bash
# PULSE — VPS backend deploy
#
# Каноническое обновление бэкенда на проде. Git pull, синхронизация Caddyfile,
# сборка и перезапуск контейнера. После деплоя — автоматические проверки.
#
# Запуск на сервере:
#   /opt/pulse/update-backend.sh [ветка]
#
# Источник правды — этот файл в git (scripts/deploy/update-backend.sh).

set -euo pipefail

# Само-инъекция: скрипт делает git pull, который перезаписывает этот же файл.
# bash читает скрипт по байтовому смещению — длинный прогон с заменённым
# файлом может пропустить/исказить хвост (факт 27.12.2026: readiness-гейт
# не отработал на первом прогоне). Решение: ре-экзек из неизменяемой копии.
if [ -z "${DEPLOY_SELF_COPY:-}" ]; then
  SELF_COPY=$(mktemp /tmp/update-backend.XXXXXX.sh)
  cp "$0" "$SELF_COPY"
  # Чистим копию при любом выходе (успех/ошибка/сигнал) — иначе мусор в /tmp
  # накапливается по копии на каждый прогон.
  trap 'rm -f "$SELF_COPY"' EXIT
  DEPLOY_SELF_COPY=1 exec bash "$SELF_COPY" "$@"
fi

BRANCH=${1:-main}
REPO=/opt/pulse/pulse

echo "[deploy-backend] branch=$BRANCH"

cd "$REPO"

# ─── Проверка отставания (§2 DEPLOYMENT.md) ─────────────────────────────────
echo "[deploy-backend] fetch origin"
git fetch origin
BEHIND=$(git log --oneline HEAD..origin/"$BRANCH" | wc -l | tr -d ' ')
HEAD_COMMIT=$(git rev-parse --short HEAD)
# Сверяем не только git, но и образ: pull мог пройти, а сборка умерть
# (инцидент 2026-12-07 — скрипт видел BEHIND=0 и оставлял старый контейнер)
IMAGE_COMMIT=$(docker inspect pulse-backend --format '{{index .Config.Labels "git_commit"}}' 2>/dev/null || echo none)
if [ "$BEHIND" = "0" ] && [ "$IMAGE_COMMIT" = "$HEAD_COMMIT" ]; then
  echo "[deploy-backend] backend уже актуален (HEAD = образ $HEAD_COMMIT) — пересборка не нужна"
  exit 0
fi
if [ "$BEHIND" = "0" ]; then
  echo "[deploy-backend] ⚠️  HEAD ($HEAD_COMMIT) != образ ($IMAGE_COMMIT) — принудительная пересборка"
else
  echo "[deploy-backend] $BEHIND новых коммитов:"
  git log --oneline HEAD..origin/"$BRANCH" | head -10
fi

# ─── Бэкап БД перед schema changes (§1 DEPLOYMENT.md) ───────────────────────
# Проверяем, есть ли в новых коммитах изменения схемы/миграций
SCHEMA_CHANGED=$(git diff --name-only HEAD..origin/"$BRANCH" -- 'src/models/schema.sql' 'src/migrations/' 'src/config/db-sqlite.ts' | wc -l | tr -d ' ')
if [ "$SCHEMA_CHANGED" -gt 0 ]; then
  echo "[deploy-backend] ⚠️  Обнаружены изменения схемы/миграций — делаю бэкап БД"
  BACKUP_FILE="/opt/pulse/backup-pre-deploy-$(date +%Y%m%d-%H%M%S).sql.gz"
  docker exec pulse-postgres pg_dump -U pulse_user pulse | gzip > "$BACKUP_FILE"
  echo "[deploy-backend] бэкап: $BACKUP_FILE ($(du -h "$BACKUP_FILE" | cut -f1))"
  # Ротация пред-деплойных бэкапов: храним только 2 последних (по образцу backup-nightly.sh)
  ls -1t /opt/pulse/backup-pre-deploy-*.sql.gz 2>/dev/null | tail -n +3 | xargs -r rm -f
fi

# ─── Git pull ────────────────────────────────────────────────────────────────
git checkout "$BRANCH"
git pull origin "$BRANCH"
# Пересчитываем ПОСЛЕ pull: иначе label уедет на коммит назад навсегда
HEAD_COMMIT=$(git rev-parse --short HEAD)

# ─── Синхронизация Caddyfile ────────────────────────────────────────────────
# Источник правды — deploy/Caddyfile в репозитории.
# При изменении: бэкап старого + перезапуск caddy (caddy reload молча не
# применяет конфиг — см. инцидент 2026-10-04; restart надёжнее, даунтайм ~2-3 с).
if [ -f "$REPO/deploy/Caddyfile" ]; then
  NEW_MD5=$(md5sum "$REPO/deploy/Caddyfile" | awk '{print $1}')
  OLD_MD5=$(md5sum /opt/pulse/Caddyfile 2>/dev/null | awk '{print $1}' || true)
  if [ "$NEW_MD5" != "$OLD_MD5" ]; then
    cp /opt/pulse/Caddyfile "/opt/pulse/Caddyfile.bak-$(date +%Y%m%d-%H%M%S)" 2>/dev/null || true
    cp "$REPO/deploy/Caddyfile" /opt/pulse/Caddyfile
    docker restart pulse-caddy >/dev/null
    echo "[deploy-backend] Caddyfile: updated, caddy restarted"
  else
    echo "[deploy-backend] Caddyfile: unchanged"
  fi
else
  echo "[deploy-backend] Caddyfile: WARNING deploy/Caddyfile не найден в репозитории, серверный не тронут"
fi

# ─── Сборка и перезапуск ────────────────────────────────────────────────────
cd /opt/pulse
docker compose build --build-arg GIT_COMMIT="$HEAD_COMMIT" backend
docker compose up -d backend
docker image prune -f >/dev/null

COMMIT=$(git -C "$REPO" rev-parse --short HEAD)
echo "[deploy-backend] backend на $COMMIT (ветка $BRANCH)"

# ─── Проверки после деплоя (§4 DEPLOYMENT.md) ───────────────────────────────
echo ""
echo "[deploy-backend] === Проверки после деплоя ==="

# Ждём старт backend: миграции и прогревы занимают до 2–3 минут,
# health-чек крутим до 180 секунд, прежде чем признавать FAIL.
# URL — публичный: порт 3001 в хост не опубликован (localhost:3001 всегда
# refused → под set -e незащищённый curl убивал скрипт до проверок), а
# публичный URL проверяет реальный путь отдачи через caddy.
HEALTH=""
for i in $(seq 1 36); do
  HEALTH=$(curl -sf -m 5 https://pulse.inside-trade.ru/api/health 2>/dev/null || true)
  if echo "$HEALTH" | grep -q '"ok":true'; then break; fi
  [ "$i" = "36" ] && HEALTH='{"ok":false,"error":"timeout 180s"}'
  sleep 5
done
if echo "$HEALTH" | grep -q '"ok":true'; then
  echo "[deploy-backend] ✅ /api/health: OK"
else
  echo "[deploy-backend] ❌ /api/health: FAIL — $HEALTH"
  echo "[deploy-backend] логи: docker logs pulse-backend --tail 30"
fi

# ─── Readiness-гейт: login-probe + feed-probe (ТЗ-290, §4 DEPLOYMENT.md) ────
# Readiness = /api/health + login-probe (POST /api/auth/login) + feed-probe
# (GET /api/news/feed?limit=1 с токеном). /api/health отвечает OK уже в начале
# бута (listen стартует до миграций) — реальную готовность ловит только
# полноценный логин + лента (инцидент 26.12: скрипт «повис и промолчал»).
#
# Учётка probe: LOGIN_PROBE_EMAIL / LOGIN_PROBE_PASSWORD из /opt/pulse/.env
# (fallback — READINESS_PROBE_LOGIN / READINESS_PROBE_PASSWORD). Учётка
# техническая, registration_source='monitoring-probe', исключена из
# админ-алертов. КАЖДАЯ успешная попытка логина пишет строки в
# user_logins/users (activity_log) — число попыток минимизируем: строгий
# backoff 15с между попытками, максимум 20, прогресс каждые 30с, глобальный
# таймаут блока 8 мин (SECONDS). Без env — warn + skip (старое поведение).
PROBE_LOGIN=""
PROBE_PASSWORD=""

# Снять окружающие кавычки и CR со значения строки KEY=VALUE из env-файла
strip_env_value() {
  local v="$1"
  v="${v%$'\r'}"
  case "$v" in
    \"*\") v="${v#\"}"; v="${v%\"}" ;;
    \'*\') v="${v#\'}"; v="${v%\'}" ;;
  esac
  printf '%s' "$v"
}

if [ -f /opt/pulse/.env ]; then
  PROBE_LOGIN=$(strip_env_value "$(grep -E '^LOGIN_PROBE_EMAIL=' /opt/pulse/.env | tail -1 | cut -d= -f2-)")
  PROBE_PASSWORD=$(strip_env_value "$(grep -E '^LOGIN_PROBE_PASSWORD=' /opt/pulse/.env | tail -1 | cut -d= -f2-)")
  if [ -z "$PROBE_LOGIN" ]; then
    PROBE_LOGIN=$(strip_env_value "$(grep -E '^READINESS_PROBE_LOGIN=' /opt/pulse/.env | tail -1 | cut -d= -f2-)")
  fi
  if [ -z "$PROBE_PASSWORD" ]; then
    PROBE_PASSWORD=$(strip_env_value "$(grep -E '^READINESS_PROBE_PASSWORD=' /opt/pulse/.env | tail -1 | cut -d= -f2-)")
  fi
fi

if [ -z "$PROBE_LOGIN" ] || [ -z "$PROBE_PASSWORD" ]; then
  echo "[deploy-backend] ⚠️  readiness probe: LOGIN_PROBE_EMAIL/LOGIN_PROBE_PASSWORD (или READINESS_PROBE_*) не заданы в /opt/pulse/.env — пропускаю (старое поведение)"
else
  echo "[deploy-backend] readiness-гейт: login-probe + feed-probe (до 20×15с, таймаут 8 мин)"
  PROBE_OK=0
  GATE_START=$SECONDS
  LAST_PROGRESS=0
  for attempt in $(seq 1 20); do
    if [ $((SECONDS - GATE_START)) -ge 480 ]; then
      echo "[deploy-backend] ⏱ readiness-гейт: глобальный таймаут 8 мин"
      break
    fi
    LOGIN_RESP=$(curl -sS -m 8 -X POST https://pulse.inside-trade.ru/api/auth/login \
      -H 'Content-Type: application/json' \
      -d "{\"email\":\"$PROBE_LOGIN\",\"password\":\"$PROBE_PASSWORD\"}" 2>/dev/null || true)
    TOKEN=$(printf '%s' "$LOGIN_RESP" | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
    if [ -n "$TOKEN" ]; then
      FEED_CODE=$(curl -s -o /dev/null -w '%{http_code}' -m 8 \
        "https://pulse.inside-trade.ru/api/news?limit=1&all=true" \
        -H "Authorization: Bearer $TOKEN" 2>/dev/null || echo "000")
      if [ "$FEED_CODE" = "200" ]; then
        echo "[deploy-backend] ✅ readiness: login + feed 200 (попытка $attempt, +$((SECONDS - GATE_START))s)"
        PROBE_OK=1
        break
      fi
    fi
    ELAPSED=$((SECONDS - GATE_START))
    if [ "$attempt" = "1" ] || [ $((ELAPSED - LAST_PROGRESS)) -ge 30 ]; then
      echo "[deploy-backend] readiness: попытка $attempt/20 не удалась, жду 15с (прошло ${ELAPSED}s)"
      LAST_PROGRESS=$ELAPSED
    fi
    sleep 15
  done
  if [ "$PROBE_OK" != "1" ]; then
    echo "[deploy-backend] ❌ ДЕПЛОЙ НЕ ГОТОВ — трафик не готов (login-probe/feed-probe FAIL после $((SECONDS - GATE_START))s)"
    docker logs pulse-backend --tail 50 || true
    exit 1
  fi
fi

# 4.3.1 SEO dist mount (ТЗ-164)
if docker exec pulse-backend ls /opt/pulse/frontend/dist/index.html >/dev/null 2>&1; then
  echo "[deploy-backend] ✅ SEO dist mount: OK"
else
  echo "[deploy-backend] ❌ SEO dist mount: BROKEN — backend не видит /opt/pulse/frontend/dist"
fi

# 4.4. DB data signature
DB_SIG=$(docker exec pulse-postgres psql -U pulse_user -d pulse -tAc \
  "SELECT (SELECT count(*) FROM news) as news, (SELECT count(*) FROM users) as users, (SELECT count(*) FROM courses) as courses" 2>/dev/null || echo "error")
if [ "$DB_SIG" != "error" ]; then
  NEWS_COUNT=$(echo "$DB_SIG" | cut -d'|' -f1 | tr -d ' ')
  USERS_COUNT=$(echo "$DB_SIG" | cut -d'|' -f2 | tr -d ' ')
  COURSES_COUNT=$(echo "$DB_SIG" | cut -d'|' -f3 | tr -d ' ')
  echo "[deploy-backend] ✅ DB signature: news=$NEWS_COUNT users=$USERS_COUNT courses=$COURSES_COUNT"
  if [ "$NEWS_COUNT" -lt 100000 ] 2>/dev/null; then
    echo "[deploy-backend] ⚠️  news < 100k — проверь, не подключился ли backend к другому кластеру PG"
  fi
else
  echo "[deploy-backend] ⚠️  DB signature: не удалось проверить"
fi

# 4.3.2 Статика /media
MEDIA_CODE=$(curl -sf -o /dev/null -w '%{http_code}' https://pulse.inside-trade.ru/media/tile-reveal/life-1.jpg 2>/dev/null || echo "000")
if [ "$MEDIA_CODE" = "200" ]; then
  echo "[deploy-backend] ✅ /media/tile-reveal: 200"
else
  echo "[deploy-backend] ⚠️  /media/tile-reveal: $MEDIA_CODE (проверь Caddyfile)"
fi

echo ""
echo "[deploy-backend] OK: backend на $COMMIT (ветка $BRANCH)"
