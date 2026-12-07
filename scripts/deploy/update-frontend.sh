#!/bin/bash
# PULSE — VPS frontend deploy
#
# Каноническое обновление фронтенда на проде. Собирает pulse-frontend в Docker,
# копирует dist на хост и пересоздаёт backend-контейнер, т.к. backend bind-mountит
# /opt/pulse/frontend/dist для SEO-пересборки курсов (ТЗ-164).
# После деплоя — автоматические проверки.
#
# Запуск на сервере:
#   /opt/pulse/update-frontend.sh [ветка]
#
# Источник правды — этот файл в git (scripts/deploy/update-frontend.sh).

set -euo pipefail

BRANCH=${1:-main}
SRC=/opt/pulse/pulse-frontend

echo "[deploy-frontend] branch=$BRANCH"

if [ ! -d "$SRC" ]; then
  echo "[deploy-frontend] clone $SRC"
  git clone https://github.com/vladfa2010/pulse-frontend.git "$SRC"
fi

cd "$SRC"

# ─── Проверка отставания ────────────────────────────────────────────────────
# Сверяем не только git, но и артефакт: pull мог пройти, а сборка умерть
# (инцидент 2026-12-07 у backend-скрипта) — тогда HEAD уехал, а dist старый.
echo "[deploy-frontend] fetch origin"
git fetch origin
BEHIND=$(git log --oneline HEAD..origin/"$BRANCH" | wc -l | tr -d ' ')
HEAD_COMMIT=$(git rev-parse --short HEAD)
BUILT_COMMIT=$(cat /opt/pulse/frontend/dist/.built-commit 2>/dev/null || echo none)
if [ "$BEHIND" = "0" ] && [ "$BUILT_COMMIT" = "$HEAD_COMMIT" ]; then
  echo "[deploy-frontend] frontend уже актуален (HEAD = собранный $HEAD_COMMIT) — пересборка не нужна"
  exit 0
fi
if [ "$BEHIND" = "0" ]; then
  echo "[deploy-frontend] ⚠️  HEAD ($HEAD_COMMIT) != собранный ($BUILT_COMMIT) — принудительная пересборка"
else
  echo "[deploy-frontend] $BEHIND новых коммитов:"
  git log --oneline HEAD..origin/"$BRANCH" | head -10
fi

git checkout "$BRANCH"
git pull origin "$BRANCH"
# COMMIT нужен уже на шаге rsync (маркер .built-commit) — вычисляем сразу после pull
COMMIT=$(git -C "$SRC" rev-parse --short HEAD)

# ─── Сборка в контейнере node:20 ────────────────────────────────────────────
# .env.production из репо уже содержит VITE_FRONTEND_URL и VITE_TOPICS_ENABLED.
echo "[deploy-frontend] build"
docker run --rm -v "$SRC":/app -w /app node:20 sh -c '
  set -e
  npm ci --no-audit --no-fund >/dev/null
  npm run build >/dev/null
'

# ─── Копирование в хостовый dist ────────────────────────────────────────────
# --delete убирает старые чанки, но не трогает сам каталог (bind-mount).
echo "[deploy-frontend] rsync dist -> /opt/pulse/frontend/dist"
rsync -a --delete "$SRC"/dist/ /opt/pulse/frontend/dist/
# Маркер собранного коммита для skip-check выше (rsync следующего деплоя его сотрёт)
echo "$COMMIT" > /opt/pulse/frontend/dist/.built-commit

# ─── Пересоздание backend (ТЗ-164: SEO dist mount) ──────────────────────────
echo "[deploy-frontend] recreate backend (SEO dist mount)"
cd /opt/pulse
docker compose up -d --force-recreate --no-deps backend

# ─── Проверки после деплоя (§4 DEPLOYMENT.md) ───────────────────────────────
echo ""
echo "[deploy-frontend] === Проверки после деплоя ==="

# Ждём старт backend
sleep 5

# 4.1. Хэш главного чанка
LOCAL_CHUNK=$(grep -o 'assets/index-[^"]*\.js' "$SRC/dist/index.html" | head -1)
REMOTE_CHUNK=$(curl -sf https://pulse.inside-trade.ru/ 2>/dev/null | grep -o 'assets/index-[^"]*\.js' | head -1 || echo "fetch-failed")
if [ "$LOCAL_CHUNK" = "$REMOTE_CHUNK" ]; then
  echo "[deploy-frontend] ✅ chunk hash: $LOCAL_CHUNK"
else
  echo "[deploy-frontend] ❌ chunk MISMATCH: local=$LOCAL_CHUNK remote=$REMOTE_CHUNK"
fi

# 4.2. VPS-домен в JS, onrender отсутствует
if [ "$REMOTE_CHUNK" != "fetch-failed" ]; then
  # grep -c при нуле совпадений печатает «0» и возвращает exit 1 — «|| echo 0»
  # дублировал ноль («0\n0») и портил сравнение; «|| true» оставляет один «0»
  VPS_COUNT=$(curl -sf "https://pulse.inside-trade.ru/$REMOTE_CHUNK" 2>/dev/null | grep -c "pulse.inside-trade.ru/api" || true)
  RENDER_COUNT=$(curl -sf "https://pulse.inside-trade.ru/$REMOTE_CHUNK" 2>/dev/null | grep -c "pulse-api-bsov.onrender.com" || true)
  if [ "$VPS_COUNT" -gt 0 ] && [ "$RENDER_COUNT" = "0" ]; then
    echo "[deploy-frontend] ✅ API URL: VPS-домен ($VPS_COUNT), onrender отсутствует"
  else
    echo "[deploy-frontend] ⚠️  API URL: vps=$VPS_COUNT onrender=$RENDER_COUNT (проверь сборку)"
  fi
fi

# 4.3. Backend health
HEALTH=$(curl -sf https://pulse.inside-trade.ru/api/health 2>/dev/null || echo '{"ok":false}')
if echo "$HEALTH" | grep -q '"ok":true'; then
  echo "[deploy-frontend] ✅ /api/health: OK"
else
  echo "[deploy-frontend] ❌ /api/health: FAIL"
fi

# 4.3.1 SEO dist mount (ТЗ-164)
if docker exec pulse-backend ls /opt/pulse/frontend/dist/index.html >/dev/null 2>&1; then
  echo "[deploy-frontend] ✅ SEO dist mount: OK"
else
  echo "[deploy-frontend] ❌ SEO dist mount: BROKEN"
fi

# 4.3.2 Статика /media
MEDIA_CODE=$(curl -sf -o /dev/null -w '%{http_code}' https://pulse.inside-trade.ru/media/tile-reveal/life-1.jpg 2>/dev/null || echo "000")
if [ "$MEDIA_CODE" = "200" ]; then
  echo "[deploy-frontend] ✅ /media/tile-reveal: 200"
else
  echo "[deploy-frontend] ⚠️  /media/tile-reveal: $MEDIA_CODE"
fi

echo ""
echo "[deploy-frontend] OK: frontend на $COMMIT (ветка $BRANCH)"
