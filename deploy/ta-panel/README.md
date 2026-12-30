# deploy/ta-panel — движок «ИИ-фонд» (TradingAgents) для PULSE, ТЗ-293

Отдельный docker-стек (прецедент `deploy/terminal-archive`), **localhost-only**:
PULSE обращается к панели same-origin через прокси бэкенда (`/ta-api/*`), снаружи
движок недостижим (`127.0.0.1:7102` на хосте).

## Что в git

- `Dockerfile` — all-in-one образ: `python:3.12-slim-bookworm` (venv 3.12) + Node 20
  (NodeSource; панель — plain CJS, npm-зависимостей нет). Ставит `requirements-lock.txt`
  целиком, `pip install -e .`, копирует `tradingagents-wrapper.sh → .venv/bin/tradingagents`.
  `ENV TRADINGAGENTS_DIR=/opt/ta/framework` — явно, без авто-поиска.
- `docker-compose.yml` — `command: node server.js --port 7102 --host 127.0.0.1`,
  `127.0.0.1:7102:7102`, `restart: unless-stopped`, `mem_limit: 1.2G`,
  `memswap_limit: 1.2G`, `cpus: 1.2`, bind-mount `/opt/tradingagents/data:/root/.tradingagents`
  (попадает в nightly-tar, см. M4), json-file логи 50m×2, healthcheck `/api/healthz`.
  **Сеть — только `ta_internal`** (ИБ-фикс ТЗ-293): движок достижим исключительно
  из контейнера бэкенда, в общей сети PULSE (`pulse_default`, postgres) его нет.
  **Shared-secret:** env `TA_SHARED_SECRET` (общий с backend, из
  `/opt/tradingagents/build/.env`) — движок требует заголовок `x-ta-shared` на
  каждый запрос, без него 403 (fail closed). Без значения в .env compose не
  поднимет стек (`:?` — защита от деплоя без секрета).
- `patches/server.js` — ПАТЧЕННЫЙ server.js панели (мультитенантность, Задача 1б;
  ТЗ-298: форс-провайдер deepseek в launchRun/launchBacktest/чате, обмен Finam
  secret→JWT с кэшем 15 мин и re-mint на 401; ТЗ-299: лог [TA-DATA] причин и
  502 {error,detail,source} в /api/chart).
- `patches/index.html` — ПАТЧЕННЫЙ index.html панели (ТЗ-298: селектор LLM
  удалён, провайдер зашит в тела POST; ТЗ-299: бейдж ошибки с деталями/повтором).
  Копировать поверх `panel/public/index.html` при обновлении движка из архива,
  как server.js — иначе правки слетят.
  Докопируется в образ поверх архивного. См. `patches/README.md`.
- `patches/README.md` — список отличий патча (для будущих обновлений движка).

**В git НЕ живут** (и не должны): панель и фреймворк из архива, ключи
(`git grep -i "tapi_sk\|sk-" deploy/ta-panel` — пусто), `panel_config.json`.

## Сервер: /opt/tradingagents

```
/opt/tradingagents/
├── build/            # контекст сборки образа (готовится из архива, см. ниже)
│   ├── Dockerfile            # = deploy/ta-panel/Dockerfile
│   ├── docker-compose.yml    # = deploy/ta-panel/docker-compose.yml
│   ├── panel/                # 01-tradingagents-panel + ПАТЧЕННЫЙ server.js поверх
│   └── framework/            # 02-TradingAgents-framework без .git/.venv + .env
└── data/             # bind-mount /root/.tradingagents (пользователи, ключи, логи)
    └── panel_config.json     # глобальный ключ LLM владельца, chmod 600
```

### Первичное развёртывание (из архива `TradingAgents-архив-2026-12-25.zip`)

```bash
ssh pulse-vps
sudo mkdir -p /opt/tradingagents/{build,data}
cd /tmp && unzip "<архив>" -d /tmp/ta-src   # папка Архив-ИИ-фонд-2026-12-25

# панель (патченный server.js поверх архивного)
cp -r "/tmp/ta-src/.../01-tradingagents-panel" /opt/tradingagents/build/panel
# фреймворк без .git/.venv
rsync -a --exclude .git --exclude .venv "/tmp/ta-src/.../02-TradingAgents-framework" /opt/tradingagents/build/framework/
# .env фреймворка — только FRED и дефолты, БЕЗ чужих LLM-ключей
cp "/tmp/ta-src/.../06-настройки/framework.env" /opt/tradingagents/build/framework/.env

# деплой-файлы из git (deploy/ta-panel/)
cp deploy/ta-panel/Dockerfile deploy/ta-panel/docker-compose.yml /opt/tradingagents/build/
cp deploy/ta-panel/patches/server.js /opt/tradingagents/build/panel/server.js

# глобальный LLM-ключ владельца в data-volume, права 600 (в git не попадает)
cp "/tmp/ta-src/.../06-настройки/panel_config.json" /opt/tradingagents/data/panel_config.json
chmod 600 /opt/tradingagents/data/panel_config.json

cd /opt/tradingagents/build
docker compose build            # pip install ~84 пина, 10–20 мин
docker compose up -d
curl -s 127.0.0.1:7102/api/healthz
```

### Обновление движка (новая версия панели/фреймворка из архива)

1. Обновить `build/panel/` и `build/framework/` из нового архива (как выше).
2. Наложить `patches/server.js` поверх: изменения движка в server.js перенести
   в патч (см. `patches/README.md` — список точек наложения).
3. `docker compose build && docker compose up -d`.
4. Данные в `/opt/tradingagents/data` сохраняются (bind-mount).

### Эксплуатация

```bash
cd /opt/tradingagents/build
docker compose ps / logs -f ta-panel / restart ta-panel
docker stats ta-panel          # RAM: бюджет 1.2G; TEI/бэкенд в приоритете (изоляция)
```

### ИБ-фикс (ТЗ-293): сегментация сети + shared-secret

- **Сеть.** Бэкенд подключён к двум сетям: `pulse_default` (БД/Caddy) и
  `ta_internal` (только backend ↔ ta-panel). Сеть создаётся боевым compose
  PULSE (`name: ta_internal`), ta-panel ссылается на неё как external.
  Порядок первого подъёма: `up -d` боевого стека (или
  `docker network create ta_internal`) → затем `up -d` ta-panel.
- **Shared-secret.** `TA_SHARED_SECRET` (одинаковый) в `/opt/pulse/.env` и
  `/opt/tradingagents/build/.env` (оба chmod 600). Генерация:
  `openssl rand -hex 32`. Патч `patches/server.js` требует заголовок
  `x-ta-shared` на каждый запрос (кроме `OPTIONS` и `/api/healthz`);
  прокси бэкенда ставит его из env и вырезает клиентский.
- Smoke после деплоя: `curl -H 'X-TA-User: x' 127.0.0.1:7102/api/status` → 403;
  с верным `x-ta-shared` → 200.

- Resume-чекпоинт: прерванный рестартом прогон помечается `exitCode: "unknown"`;
  продолжение — повторным запуском с теми же тикером/датой (`--checkpoint` у CLI).
- Per-user данные: `data/users/<uid>/{logs,cache,memory,chat_log,...}`.
- Бэкап: `/opt/tradingagents/data` входит в `files-*.tar.gz` (`scripts/backup/backup-nightly.sh`).
