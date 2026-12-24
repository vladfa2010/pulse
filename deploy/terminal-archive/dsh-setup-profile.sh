#!/bin/bash
# ТЗ-281: разовое развёртывание профиля trading-web в $DSH_HOME (volume).
# Запуск: одноразовый контейнер образа pulse-terminal (не на живом инстансе!).
# CLI `dsh plugin install` по нотам форка (2026-10-21) может зависать после
# «pnpm Done» — поэтому add под timeout, а переустановка копий идёт через
# refresh-profile.sh (прямой pnpm install в каталоге профиля, без CLI).
set -e
export DSH_HOME=/opt/dsh-trading
PROFILE=trading-web
cd /app

echo "== 1. dsh plugin add (timeout 300s; зависание после Done — ожидаемо) =="
timeout 300 dsh plugin --profile "$PROFILE" add \
  @dshtrading/base @dshtrading/crypto @dshtrading/us @dshtrading/cn @dshtrading/hk \
  @dshtrading/futures @dshtrading/global @dshtrading/gui @dshtrading/bot-api \
  || echo "(add rc=$? — проверяем состояние профиля)"

[ -d "$DSH_HOME/profiles/$PROFILE" ] || { echo "FAIL: профиль $PROFILE не создан"; exit 1; }
ls "$DSH_HOME/profiles/$PROFILE" | head -n 8

echo "== 2. вставка @deepseek-ai/dsh-web-app в dsh.profile.bundles после dsh-base =="
node -e "const f=process.env.DSH_HOME+'/profiles/trading-web/package.json',fs=require('fs'),m=JSON.parse(fs.readFileSync(f,'utf8'));m.dsh.profile.bundles.includes('@deepseek-ai/dsh-web-app')||m.dsh.profile.bundles.splice(1,0,'@deepseek-ai/dsh-web-app');fs.writeFileSync(f,JSON.stringify(m,null,2)+'\n')"

echo "== 3. sync-profile-overrides (file: снимки всех пакетов форка) =="
node scripts/sync-profile-overrides.mjs --profile "$PROFILE"

echo "== 4. refresh-profile (preflight + прямой pnpm install + symlink хост-пакетов) =="
./scripts/refresh-profile.sh --profile "$PROFILE" \
  --host-root /usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai

echo "SETUP_DONE"
