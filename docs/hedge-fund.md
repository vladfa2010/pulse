# ИИ хедж-фонд — интеграция терминала dsh-trading

> **Дата:** 2026-12-25 · **Статус:** **СВЁРНУТО** (решение владельца 2026-12-25: dsh-trading не подошёл как продукт под «ИИ хедж-фонд», релиз/доделка не имеют смысла). Контур остановлен, публичный вход закрыт, меню/страница удалены из PULSE. Код (форк, диспетчер, ручки ТЗ-280, миграции) сохранён в git — пригоден для переиспользования (например, ручки `/api/market/*`).
> **История:** Терминал на прод-VDS, рынок `ru` живёт (PULSE + MOEX ISS fallback), изоляция per-user (диспетчер + SSO), два аудита ИБ (все находки закрыты), push/Telegram-уведомления, DNS + TLS production, DeepSeek-ключ работает (проверен chat-completion). Квоты сессий — не делаем (решение владельца); разрешение автора dsh-trading (PolyForm) — получено.
> **Спеки:** `ТЗ-280-282-пакет-ии-хедж-фонд_2026-12-24/` (ТЗ-280 — швы PULSE, ТЗ-281 — развёртывание терминала, ТЗ-282 — RU-коннектор, ТЗ-284 — изоляция per-user / отчёты / уведомления / история)
>
> ⚠️ **Документ — исторический.** Ниже §1–§9 описывают контур на момент 24–25.12.2026.
> Актуальное состояние: см. статус сверху и раздел «Открытие — состояние»; серверная
> часть демонтирована (DEPLOYMENT.md, раздел «Контейнер терминала — СВЁРНУТ»).
> **Код терминала:** форк `zhu1090093659/dsh-trading`, пин `d0eea95` (мёртвая линия, обновлений не будет), архив `integration-dsh-trading-pulse.zip`

---

## 1. Назначение и контур

Терминал dsh-trading — автономный блок «ИИ хедж-фонд»: ИИ-агенты симулируют пайплайн фонда (исследователь → трейдер → риск-ревьюер, мастер-координатор). Вся торговля **dry-run по умолчанию** (live-trading защищён отдельным авторизационным планом, который мы не выдаём). LLM-хост — DeepSeek (`@deepseek-ai/dsh@0.2.2-rc.1`, линия больше не обновляется).

**Контур — внутренний.** До готовности изоляции per-user (ТЗ-284) терминал закрыт basic-auth на весь хост и не открывается юзерам (даже Premium/Club). Лицензия upstream — PolyForm Noncommercial 1.0: внешнее открытие — только после письменного разрешения автора (зона владельца).

## 2. Архитектура

```
Пользователь PULSE (любой тариф видит пункт «Хедж-фонд»)
   │  клик → /hedge-fund (гейт-страница: гость → AuthModal,
   │  Free/Pro → PremiumPromptModal, Premium/Club → «Открыть терминал»)
   ▼
https://terminal.pulse.inside-trade.ru          ← Caddy (тот же, что у PULSE)
   │  basic-auth на весь хост · /dshtrading/api → 403 (мост bot-api закрыт)
   ▼
pulse-terminal (Docker на VPS 217.114.7.184)     ← 127.0.0.1:8888 только loopback
   │  dsh --profile trading-web --no-open · $DSH_HOME=/opt/dsh-trading
   │
   ├── RU-коннектор (ТЗ-282, ✅ на проде): primary ──► PULSE API
   │      GET /api/market/search|candles|quote  (гейт ai_fund, read-only)
   │      fallback: MOEX ISS (только MISX, без ключей)
   └── us/crypto/cn/hk/futures/global — собственные источники терминала
                                        (Yahoo/Binance/Tencent/…, без ключей)

PULSE-контур (задеплоено, ТЗ-280):
   - фича-флаг ai_fund: только premium/club (features_registry + планы)
   - middleware requireFeatureGate (обобщение requirePremium)
   - кэши: search 15 мин, candles 60 с; quote — только адаптерный (120 с)
   - документация ручек — раздел «Публичные ручки терминала» в docs/market-data.md
```

## 3. Компоненты и статус

| Компонент | Где | Статус |
|---|---|---|
| ТЗ-280: ручки `/api/market/*` + гейт `ai_fund` | `pulse-backend` (`627c6bc`+фиксы) | ✅ на проде, живой прогон §6 зелёный |
| ТЗ-280: меню «Хедж-фонд» + гейт-страница `/hedge-fund` | `pulse-frontend` | 🗑 удалено 25.12.2026 (меню/роут/страница/тест, коммит `c2305c8`) |
| ТЗ-281: контейнер `pulse-terminal` | VPS `/opt/dsh-build` + `/opt/dsh-trading` | 🗑 свёрнуто 25.12.2026 (каталоги удалены; архив в `deploy/terminal-archive/`) |
| ТЗ-282: RU-коннектор (pulse + moexiss + kit-ru) | форк `integration-dsh-trading-pulse` | 🗑 вместе с контуром (архив локально, zip в рабочей папке) |
| ТЗ-284: изоляция per-user, отчёты → PULSE, push/TG, история | PULSE repos | 🗑 свёрнуто вместе с контуром; код диспетчера в git (`deploy/terminal-dispatcher/`) |

## 4. Доступ

| Параметр | Значение |
|---|---|
| URL терминала | `https://terminal.pulse.inside-trade.ru` |
| Basic-auth | логин `terminal`, пароль — локально в `.vps-credentials` (корень рабочей папки), в git не коммитится |
| Публичный мост bot-api | `terminal.*/dshtrading/api*` → 403 (закрыт конфигом Caddy) |
| Страница в PULSE | `/hedge-fund` (пункт меню «Хедж-фонд» виден всем) |
| Тарифный гейт | фича-флаг `ai_fund` (premium/club), серверная проверка на каждый запрос |
| DNS | ~~A-запись добавлялась владельцем~~ → **владельцу: удалить запись `terminal.pulse` в Beget** (домен более не обслуживается) |

## 5. Сервисный доступ терминала → PULSE (ТЗ-280 §5.5)

- Учётка `svc-hedge-fund@pulse.local` (не-админ, тариф club) создана на проде; для неё выпущен долгоживущий JWT (`expiresIn 3650d`, базовые настройки JWT).
- Токен лежит в `/opt/dsh-trading/.credentials.yaml` (`PULSE_API_TOKEN`, chmod 600, вместе с `DEEPSEEK_API_KEY`).
- ⚠️ При ротации `JWT_SECRET` PULSE токен умирает → перевыпуск: `docker exec pulse-backend node -e "console.log(require('jsonwebtoken').sign({userId:'11111111-1111-4111-8111-00000000fd01',email:'svc-hedge-fund@pulse.local'},process.env.JWT_SECRET,{expiresIn:'3650d'}))"` → обновить `.credentials.yaml` → `docker restart pulse-terminal`.

## 6. Эксплуатация терминала (VPS)

### 6.1 Профиль trading-web и бандлы (включая ТЗ-282)

Профиль — «пустой» dsh-профиль (`bundles` в `profiles/trading-web/package.json`), куда
материализуются пакеты форка:

- `profiles/trading-web/package.json` — `dependencies` со всеми `@dshtrading/*`-бандлами
  через `file:/app/packages/*` (пути действуют внутри образа: `WORKDIR /app` + `COPY . .`),
  `dsh.profile.bundles` = `dsh-base` → `@dshtrading/*` → `dsh-web-app`;
- `pnpm install` в каталоге профиля (setup-контейнер: `-v /opt/dsh-trading:/opt/dsh-trading
  -w <profile>`) — разворачивает `node_modules/@dshtrading/*` (symlink'и на `/app/packages/*`);
- `file:`-override'ы в `pnpm-workspace.yaml` профиля (`node scripts/sync-profile-overrides.mjs
  --profile trading-web` из `/opt/dsh-build`) — конвертируют `workspace:*`-deps форка
  в `file:` при установке (иначе `ERR_PNPM_WORKSPACE_PKG_NOT_FOUND`);
- рынок `ru`: настройка маршрутизации `dshtrading.markets.ru.provider: pulse` —
  `/opt/dsh-trading/settings.yaml` (dsh импортирует файл в своё хранилище при boot,
  оригинал переименовывается в `settings.yaml.imported`).

⚠️ Установка бандлов через `dsh plugin add` с npm **не работает**: опубликованные
`@dshtrading/*@0.12.8` требуют dsh `>=0.3.0-rc.1`, гейт версий их отклоняет
(лог: `profiles/trading-web/.plugin-manager/logs/`). Только `file:`-путь (см. выше).

### 6.2 TLS Минцифры для MOEX ISS (ТЗ-282 fallback)

`iss.moex.com` отдаёт национальную цепочку Минцифры (корень отсутствует в CA-store Node —
та же причина, что в `src/services/market/russianTrustedCa.ts` бэкенда). Решение без кода:
PEM Russian Trusted Root CA лежит в `/opt/dsh-trading/russian-trusted-ca.pem` (chmod 644),
контейнер стартует с `NODE_EXTRA_CA_CERTS=/opt/dsh-trading/russian-trusted-ca.pem`
(Node читает переменную на старте и добавляет корень к системным).

### 6.3 Сборка / запуск

```bash
# Сборка образа (build context — /opt/dsh-build, Dockerfile там же)
docker build -t pulse-terminal:latest /opt/dsh-build
#   В образе: node:24-bookworm-slim + pnpm 11.9.0 (corepack) + @deepseek-ai/dsh
#   глобально + pnpm install --frozen-lockfile + pnpm build + тесты всех пакетов,
#   кроме @dshtrading/client-ui-updater (один кейс ломается под root —
#   file-lock для root не работает; пакет — десктопный автоапдейтер, в
#   серверном контейнере не используется).

# Запуск (контейнер). --network host ОБЯЗАТЕЛЕН: DSH web-хост принимает только
# loopback-соединения (через -p/docker-proxy пакеты идут на eth0 — TCP рвётся).
# --restart always: docker kill в Docker 29 не триггерит рестарт-политики.
# NODE_EXTRA_CA_CERTS — MOEX ISS fallback (§6.2).
docker run -d --name pulse-terminal --restart always \
  --network host \
  -e NODE_EXTRA_CA_CERTS=/opt/dsh-trading/russian-trusted-ca.pem \
  -v /opt/dsh-trading:/opt/dsh-trading \
  pulse-terminal:latest
# entrypoint: sync-profile-overrides + dsh --profile trading-web --port 8888 --no-open
# Проверка: curl http://127.0.0.1:8888/ → 401; с токеном из docker logs (строка
# «dsh web: http://127.0.0.1:8888/?token=…») → 303 → 200 (шелл «DeepSeek Harness»)

# Журналы / состояние
docker logs -f pulse-terminal
docker ps | grep pulse-terminal

# Бэкап состояния
/opt/dsh-trading/backup.sh        # cron ежедневно 04:30 → /opt/pulse/backups/dsh-home-*.tar.gz (ротация 7 дн.)

# Пересборка с нуля без npmjs (воспроизводимость, ТЗ-281 Задача 1+9):
# tarball'ы когорты @deepseek-ai/*@0.2.2-rc.1 — в /opt/dsh-trading/vendor (78 шт., MANIFEST.txt)
```

**Сборка тяжёлая** (62 пакета + тесты): только серийно, не параллельно с другими тяжёлыми job'ами; на время сборки — swap 2–4 ГБ (сейчас на хосте swap 4 ГБ есть). Требование хоста Node 24 — в хост-систему НЕ устанавливать, всё внутри образа.

### 6.4 Приёмка ТЗ-282 (2026-12-24, зелёная)

Живой прогон внутри `pulse-terminal` (сервис-уровень `@dshtrading/connector-pulse`):

| # | Проверка | Результат |
|---|---|---|
| 1 | `getTicker SBER@MISX` → PULSE | ✅ `provider=pulse`, price 277.15 RUB |
| 2 | `getKlines 1d` → PULSE | ✅ `provider=pulse`, 3 свечи, ascending |
| 3 | `searchInstruments «Сбер»` | ✅ `SBER@MISX`, `source=finam` |
| 4 | mock PULSE 503 `finam_maintenance` → fallback | ✅ `provider=moex-iss`, price 276.57 (реальный MOEX ISS, TLS Минцифры через `NODE_EXTRA_CA_CERTS`) |
| 5 | fallback klines `5m` | ✅ `provider=moex-iss`, 5 свечей |
| 6 | mock 404 `finam_not_found` | ✅ `TRADING_UNSUPPORTED_SYMBOL`, без подмены |
| 7 | preset `ru-trader` (installer contribution) | ✅ `market=ru`, строки pulse/moexiss/kit на месте; каталог пресета материализуется при первом preset-сессии (как у crypto/us/cn) |

Регрессия рынков us/crypto/cn: бандлы материализованы единым `file:`-deps списком (§6.1),
контейнер стартует без фатальных ошибок (единственная ошибка в логах — транзиентный
file-lock индикаторов на первом буте, записи нет, ретрай ленивый). Полный прогон тестов
форка (`pnpm --recursive --filter='!@dshtrading/client-ui-updater' test`) и `pnpm build` —
зелёные (59 новых тестов коннекторов/kit-ru + базовая линия).

Инструменты агента с пресетом `ru-trader`: `ru_get_ticker` / `ru_get_klines` /
`ru_search` / `ru_place_order` (dry-run гейт) + skill `ru-risk-checklist`. Маршрутизация:
`dshtrading.markets.ru.provider` (`pulse` активен, `moex-iss` — внутренний fallback-источник
pulse-коннектора; смена provider'а на `moex-iss` делает его прямым источником).

## 7. Секреты (всё на VPS, вне git)

| Секрет | Где | Статус |
|---|---|---|
| Basic-auth пароль терминала | `.vps-credentials` (локально у владельца) + хэш bcrypt в `deploy/Caddyfile` (git) | ✅ задан |
| `PULSE_API_TOKEN` (сервисный JWT) | `/opt/dsh-trading/.credentials.yaml` | ✅ выпущен |
| Russian Trusted Root CA (Минцифры) для MOEX ISS | `/opt/dsh-trading/russian-trusted-ca.pem` + `NODE_EXTRA_CA_CERTS` в контейнере | ✅ задан (§6.2) |
| `DEEPSEEK_API_KEY` (новый) | `/opt/dsh-trading/.credentials.yaml` | ✅ задан 2026-12-24 (проверен против api.deepseek.com — 200). Бэкап старого файла: `.credentials.yaml.bak-20261224` |

## 8. ТЗ-284 — изоляция per-user, отчёты, уведомления (✅ на проде, приёмка зелёная 2026-12-24)

**Оценка форка (Задача 1):** dsh-хост 0.2.2-rc.1 одноинстансовый — один `DSH_HOME` на
процесс, бут-токен = общая сессия, users/tenants нет. Выбран механизм **(a): per-user
`DSH_HOME` + диспетчер внутри одного контейнера**.

### 8.1 Диспетчер (`/opt/dsh-dispatcher/index.mjs`, в git `pulse-backend/deploy/terminal-dispatcher/`)

Zero-dep Node (stdlib + HMAC-JWT из node:crypto). Слушает 8888 (Caddy → него же).

- **SSO-вход**: `GET /?launch=<jwt>` → верификация HS256 (`TERMINAL_SSO_SECRET`, exp 10 мин,
  выдаёт PULSE `GET /api/hedge-fund/launch-token` с гейтом ai_fund) → клон template-home
  при первом входе → spawn `dsh --profile trading-web --port 18xxx` с `DSH_HOME=
  /opt/dsh-trading/users/<uid>` → 302 с бут-токеном инстанса + HttpOnly-кука `pt_user`.
- **Прокси**: HTTP/SSE/WebSocket в инстанс пользователя (кука диспетчера вырезается,
  куки dsh сохраняются). Без куки/launch — 401.
- **Жизненный цикл**: TTL простоя 15 мин → SIGTERM; кап 6 инстансов (LRU-вытеснение).
- **Отчётность**: при готовности инстанса POST `/api/hedge-fund/sessions` (сервисный
  токен из `.credentials.yaml`) → строка `running`; env `PULSE_SESSION_ID/PULSE_USER_ID/
  PULSE_REPORTS_URL` передаются инстансу; bridge-плагин `@dshtrading/pulse-bridge`
  (в форке, строка в `@dshtrading/ru`) по событию `workspace/session-stop` шлёт
  `POST /reports` (status=completed) — upsert по session_id, терминальные отчёты заморожены.
- На старте удаляет `/root/.dsh` из образа (иначе каждый дом «мигрировал» наследие сборки).

### 8.2 Backend (PULSE)

- `POST /api/hedge-fund/reports` — **только сервисный токен** (гейт по UUID svc-учётки;
  пользовательский JWT → 401). Идемпотентность `ON CONFLICT (session_id)`.
- `POST /api/hedge-fund/sessions` — открытие сессии (running), сервисный токен.
- `GET /api/hedge-fund/reports` — свой список (пользовательский JWT).
- `GET /api/hedge-fund/launch-token` — SSO-JWT (пользовательский JWT + гейт ai_fund).
- Уведомления: продукт `hedge_fund` в матрице (push + Telegram, дефолт включены,
  quiet hours push соблюдаются) — `src/services/hedgeFundNotifications.ts`.
- Миграция: таблица `hedge_fund_reports` (boot-список + `src/migrations/hedge_fund_reports_v1.sql`).

### 8.3 Frontend

`/hedge-fund`: гейты как в ТЗ-280; Premium/Club — кнопка «Открыть терминал»
(launch-token → window.open с SSO), статус running-сессии, история отчётов, пустое состояние.

### 8.4 Приёмка (2026-12-24, TZ284_ACCEPTANCE_PASSED 11/11)

launch-token (200/403/401) · SSO 302 + token-вход · два независимых инстанса (разные
дома/порты/процессы) · POST /sessions → running · completed upsert · idempotency
(повторный POST не дублирует и не перезаписывает терминальный отчёт) · пользовательский
JWT на запись → 401 · чужие отчёты не видны.

### 8.5 Аудит ИБ (2026-12-24) — блокеры закрыты

Проведён аудит кибербезопасности контура. Закрыто:

- **C-1** svc-токен больше не кладётся в per-user дома: в домах только ключ
  DeepSeek; PULSE-вызовы (отчёты + рынок) идут через **egress-прокси диспетчера**
  (127.0.0.1:8799, allowlist `/reports` `/sessions` `/market/*`) — svc-токен
  инжектится там и не попадает в user land. Существующие дома вычищены автоматически.
- **C-2** spawn дочерних dsh — строгий whitelist env (без TERMINAL_SSO_SECRET и
  прочих секретов контейнера). Проверено: в env инстансов секретов нет.
- **H-1 (частично)** дома chmod 700; экземпляры dsh слушают loopback с бут-токеном
  (чужой инстанс без токена недоступен). Полная netns-изоляция — принятый риск.
- **H-2** security-заголовки на terminal.pulse (HSTS, X-Frame-Options DENY,
  Referrer-Policy no-referrer — закрывает утечку `?token=` через Referer, nosniff,
  Permissions-Policy).
- **H-3** `ss` подтверждает: host:8888/8799 не опубликованы (только compose-сеть).
- **H-4** `POST /reports` принимает только известные session_id (строка открыта
  через `/sessions` диспетчером) — подделка чужой сессии невозможна без uuid.
- **M-1/M-3/M-5/L-1** Secure-кука, in-flight лок против гонки spawn, launch-JWT
  с одноразовым jti (TTL 5 мин), /healthz только для приватных источников,
  jwt.verify с явным `algorithms: ['HS256']`.
- Коннектор-pulse: env `PULSE_MARKET_BASE` (egress) как baseUrl; токен опционален
  (null → без заголовка, авторизацию делает прокси). Тесты 35/35 зелёные.
- Публичная приёмка после правок: TZ284_ACCEPTANCE_PASSED + TZ284_PUBLIC_PASSED.

### 8.5.1 Аудит ИБ — раунд 2 (2026-12-24, остаток закрыт)

- **H-1** per-user egress: свой loopback-порт на инстанс, диспетчер принудительно
  подставляет user_id владельца. Проверено: подмена VICTIM отклонена (H1_FIX_PASSED).
- **M-1** кука pt_user 60 мин + тариф-поллер диспетчера (каждые 10 мин через
  `GET /api/hedge-fund/user-feature`, svc-токен): отзыв подписки гасит сессию и
  инстанс за ≤10 мин.
- **M-2 (вне контура)** SSRF-защита fact-check: приватные/loopback/link-local/CGNAT
  диапазоны блокируются (IP-литералы + DNS), `guarded lookup` перепроверяет каждое
  соединение (редиректы, DNS-rebind), `beforeRedirect` валидирует схему. Проверено:
  127.0.0.1 и 172.18.0.1 → «Ссылка на приватный адрес недопустима».
- **M-3** scrub svc-кредов безусловный (не зависит от доступности ключа DeepSeek).
- **M-4** инстансы запускаются от uid/gid 1001 (DISPATCHER_INSTANCE_UID): дома
  chown 1001:1001 (700), дочерние процессы не читают /proc/environ диспетчера.
- **L-1** per-user rate-limit на `/?launch`: 5 запусков / 10 мин → 429.
- **L-8** guard платной фичи: `ai_fund` требует plan_level ≥ 1 — ошибочная
  отметка в free-плане не откроет терминал.

### 8.5 Открытие — состояние (2026-12-24)

✅ **Открыто.** Квоты сессий не делаем (решение владельца); разрешение автора dsh-trading
получено. Мониторинг оператора: `docker logs pulse-terminal` (диспетчер), `docker stats`
(RAM на инстанс ~0.3–0.6 ГБ, кап 6), revoke подписки гасит инстанс ≤10 мин (поллинг).
При росте базы: per-user контейнеры (полная netns-изоляция) + webhook-ревокации.

История открытия:
1. ~~Квоты сессий~~ — не делаем (решение владельца 2026-12-24).
2. ~~Разрешение автора~~ — получено.
3. ~~DNS-запись~~ ✅ добавлена владельцем 2026-12-24; публичная приёмка `TZ284_PUBLIC_PASSED`
   (TLS Let’s Encrypt production, аноним → 401 диспетчера, SSO-вход через домен).
   Диспетчер живёт в compose-сети (`pulse_default`, алиас `pulse-terminal`) — Caddy ходит
   по имени; host:8888 закрыт UFW (INPUT DROP).
4. ~~Новый ключ DeepSeek~~ ✅ задан (§7).
5. Нагрузочная проверка: RAM на инстанс (~0.5–1 ГБ) — кап 6 на текущем VPS 5.9 ГБ.

## 9. Риски и ограничения

- **Один инстанс = общее состояние** до ТЗ-284 (вотчлисты/позиции/журнал общие) — поэтому внутренний контур.
- **LLM-стоимость**: каждая агентская сессия ходит в DeepSeek → квоты до открытия юзерам.
- **Мёртвая линия хоста 0.2.2-rc.1**: без vendor-стора пересборка невозможна — бэкап `/opt/dsh-trading/vendor` важен (входит в dsh-home архив).
- **JWT_SECRET ротация** убивает сервисный токен — см. §5.
- Ручки `/api/market/*` — только read-only; торговых операций в контуре PULSE нет и не планируется (ТЗ-280 правило 3).
