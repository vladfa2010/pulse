#!/bin/bash
# PULSE — VPS frontend deploy
#
# Каноническое обновление фронтенда на проде. Собирает pulse-frontend в Docker,
# копирует dist на хост и пересоздаёт backend-контейнер, т.к. backend bind-mountит
# /opt/pulse/frontend/dist для SEO-пересборки курсов (ТЗ-164).
#
# Запуск на сервере:
#   /opt/pulse/update-frontend.sh [ветка]
#
# Источник правды — этот файл в git. На сервере /opt/pulse/update-frontend.sh
# должен быть symlink сюда или копироваться при деплое инфраструктуры.

set -euo pipefail

BRANCH=${1:-main}
SRC=/opt/pulse/pulse-frontend

echo "[deploy-frontend] branch=$BRANCH"

if [ ! -d "$SRC" ]; then
  echo "[deploy-frontend] clone $SRC"
  git clone https://github.com/vladfa2010/pulse-frontend.git "$SRC"
fi

cd "$SRC"

echo "[deploy-frontend] pull origin/$BRANCH"
git fetch origin
git checkout "$BRANCH"
git pull origin "$BRANCH"

# Сборка в контейнере node:20. .env.production из репо уже содержит
# VITE_FRONTEND_URL=https://pulse.inside-trade.ru и VITE_TOPICS_ENABLED=true.
echo "[deploy-frontend] build"
docker run --rm -v "$SRC":/app -w /app node:20 sh -c '
  set -e
  npm ci --no-audit --no-fund >/dev/null
  npm run build >/dev/null
'

# Копируем билд в хостовый dist. --delete убирает старые чанки, но не трогает
# сам каталог (Caddy и backend bind-mountят его).
echo "[deploy-frontend] rsync dist -> /opt/pulse/frontend/dist"
rsync -a --delete "$SRC"/dist/ /opt/pulse/frontend/dist/

# ТЗ-164: backend тоже bind-mountит /opt/pulse/frontend/dist для SEO-пересборки.
# Если dist получил новый inode (mv/rm+mkdir, rsync в некоторых сценариях и т.п.),
# backend продолжит смотреть на старый inode и не увидит dist. Пересоздаём.
echo "[deploy-frontend] recreate backend (SEO dist mount)"
cd /opt/pulse
docker compose up -d --force-recreate --no-deps backend

echo "OK: frontend на $(git -C "$SRC" rev-parse --short HEAD) (ветка $BRANCH)"
