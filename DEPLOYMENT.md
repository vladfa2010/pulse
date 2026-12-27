# PULSE — Deployment Guide

> Единый документ по инфраструктуре, деплою и окружению.
> 2026-12-27: ТЗ-288/291/289/290 выкатаны — закрыт класс инцидентов «после
> обновления VDS пользователи не могут залогиниться 15–28 минут» (корень:
> smartTagMatcher 73.4% CPU + единый пул БД под фоновым стадом). Подробности —
> статус-блок 2026-12-27 ниже и раздел «Расследование boot-штормов».
> 2026-11-13: ТЗ-215 — runbook чистой установки PostgreSQL (бутовый раннер
> schema.sql ломает свежий кластер; workaround — psql вручную). Выявлено при
> чистой установке тестового контура на VPS 217.114.7.184.
> Последнее обновление: 2026-12-04 (фикс деплоя фронта: update-frontend.sh
> теперь пересоздаёт backend-контейнер после обновления dist, т.к. бэкенд
> bind-mountит /opt/pulse/frontend/dist для SEO-пересборки ТЗ-164).
> Предыдущее: 2026-10-11 (статус: Render временно отключён, основа — VPS).
> Предыдущее: 2026-10-04 (Caddyfile унифицирован по образцу compose:
> источник правды — `deploy/Caddyfile` в git, update-backend.sh сам синхронизирует
> его с сервером и перезапускает caddy; см. раздел «Инцидент 2026-10-04»).
> До того: 2026-10-01 (инцидент «git pull снёс ручные правки
> compose» → compose унифицирован: боевой конфиг в git, на сервере symlinks,
> см. раздел «Инцидент 2026-10-01»; compose теперь безопасен из любого каталога).
>
> **⚡ СТАТУС (2026-12-27, вечер):** пакет доводки после двух проходов ревизии тимлида
> (всё в main, прод на HEAD `ee12090`): диспетчер таймеров подтверждён боем (все 38
> расписаний мигрированы, аудит всех 24 выражений через сам матчер — расхождений нет,
> dow=7 поддержан, storage-purge и флуш ТЗ-288 живут на диспетчере); ТЗ-288 проверен
> боем (батч 264 711 строк за 129 с, паритет матчеров PG=JS=33 на 264k строк, probes в
> `scripts/maintenance/`); дубль GIN `news(matched_tags)` дропнут (DROP INDEX
> CONCURRENTLY, план переключился на `_gin`, schema.sql почищен); admin enrich-роут
> переведён на merge (больше не стирает `_auto`/`_backfill`); регламент
> `docs/admin/tags.md`; ротация probe-пароля (32 символа); ключ Finam заменён
> (market-data 401 ушёл, справочник 16 723 инструмента); SSH — только ключи
> (`passwordauthentication no`, алиас `pulse-vps`); docker prune освободил ~2 ГБ
> (диск 75%, 11 ГБ свободно). ТЗ-292 (админ-таба «Система» с панелью «Таймеры»)
> выкачана 27.12. Открыто: S3-выгрузка бэкапов (креды ждут владельца).
>
> **⚡ СТАТУС (2026-12-27):** boot-окно закрыто пакетом ТЗ-288→291 (все в main,
> выкатаны на VPS 27.12, HEAD `dfd7e3f`). Диагноз класса «после рестарта логин
> лежит 15–28 минут»: (1) smartTagMatcher перемечивал no-tags статьи regex'ами
> на каждый вызов — 73.4% CPU main-thread (ТЗ-291: предкомпиляция + includes-гейт,
> бенч 6093→37 мс, в проде regex-тесты на 1000 статей ~3.3M → ~550);
> (2) единый пул БД (40/50) выжимался фоновым стадом первых тиков (ТЗ-289: пулы
> web 10/bg 25 через AsyncLocalStorage, application_name pulse-web/pulse-bg,
> getPoolMetrics, /debug/pools); (3) все контуры просыпались разом (ТЗ-290:
> quiet 10 мин + фазовые сдвиги тиков, grace 20 мин, boot CPU-профилирование
> BOOT_CPU_PROF, [Boot]/[BootGrace]/[BootReport] маркеры). Readiness-гейт
> update-backend.sh: login-probe + feed-probe (probe-учётка LOGIN_PROBE_*)
> — скрипт больше не «молчит о готовности». Три деплоя подряд (26–27.12) прошли
> без единого таймаута БД и без деградации login. ТЗ-292 (админ-таба «Система»
> с визуализацией метрик) — в очереди на реализацию.
>
> **⚡ СТАТУС (2026-11-21):** **основная и единственная продуктовая среда — VPS**
> `217.114.7.184` (переезд 15.11.2026 со старого 155.212.216.142 — тот умер ~06.11:
> зависание userland → полный офлайн; DNS-запись перенацелена, старый сервер более
> не существует). Характеристики нового: 2 vCPU / 4 GB RAM, swap 4G (используется
> ~1.6G под TEI+PG). Домен `pulse.inside-trade.ru` смотрит сюда, оплата здесь,
> обновление только вручную по процедуре из раздела «VPS». Push в `main` сам VPS
> **не** обновляет.
> **Render — отключён для PULSE-приложений** (по решению владельца,
> 2026-10-11, подтверждено 11.11: pulse-api отдаёт «Service Suspended»): автодеплой из `main` не является рабочим контуром, настройки/логи
> Render для PULSE не использовать. Разделы про Render ниже сохранены как справка
> на случай возврата.
> **Исключение — tgparser-web:** он живёт на Render и **работает** (проверено
> 2026-10-11: `tgparser-web.onrender.com` → 200). Это критичный источник
> телеграм-новостей (источник `news_sources.config.url` → `tgparser-web.onrender.com`).
> Отключение/возврат Render не должны задеть этот сервис.

> **⚠️ ВАЖНО:** Все сервисы развёрнуты на **платном тарифе Render**. Instance не засыпает, крон работает 24/7. Никакого «free tier» — не использовать как аргумент при отладке.

---

## Архитектура

### VPS: схема (с 2026-09-03)

```
┌──────────────────────────┐
│        ПОЛЬЗОВАТЕЛЬ      │
└────────────┬─────────────┘
             │ https://pulse.inside-trade.ru
             ▼
┌─────────────────────────────────────────────────────┐
│  VPS 217.114.7.184 (переезд 15.11.2026; апгрейд     │
│  24.12.2026 → 3 vCPU / 5.9GB RAM / 43GB SSD;        │
│  swap 4G — исторически под TEI+PG)                 │
│  Docker Compose (/opt/pulse):                       │
│                                                     │
│   pulse-caddy    :80/:443 — HTTPS (Let's Encrypt,   │
│                  авто-продление), статика фронта,   │
│                  прокси /api/* → backend            │
│   pulse-backend  Node.js 20 + Express               │
│                  node-cron ВНУТРИ процесса:         │
│                  RSS-парсер (15 мин), авто-продл.,  │
│                  уведомления, factcheck-воркер      │
│   pulse-postgres PostgreSQL 18 + pgvector, volume   │
│                  /var/lib/postgresql (НЕ /data!),   │
│                  PGDATA=/var/lib/postgresql/data/18/docker│
│   pulse-embeddings TEI + Qwen3-Embedding-0.6B       │
│                  (dim 1024, лимит 4500m RAM / 1.5 CPU,│
│                  порт наружу НЕ опубликован;        │
│                  бекенд ходит по http://embeddings:80)│
│                  NB: 2 CPU не тянут инференс в 8 с — │
│                  на сервере SEMANTIC_SEARCH_TIMEOUT_MS=45000 │
│                  (временно, до апгрейда CPU)        │
│   pulse-clamav   антивирус LMS-файлов (профиль av;  │
│                  не стартует без --profile av)      │
│   topics-worker  one-shot Python HDBSCAN-кластеризация│
│                  тем (профиль worker; cron 03:40)   │
│   pulse-terminal — СВЁРНУТ 25.12.2026 (решение     │
│                  владельца: dsh-trading не подошёл  │
│                  как продукт). Контейнер, образ,     │
│                  /opt/dsh-* удалены; блок Caddy      │
│                  снят; архив — deploy/terminal-archive│
│                  в git + docs/hedge-fund.md          │
│                                                     │
│  Порты наружу: 22/80/443 (ufw). PG закрыт снаружи.  │
└─────────────────────────────────────────────────────┘
             │ RSS-ленты (https://tgparser-web.onrender.com/rss и др.)
             │ Kimi API / Firebase / YooKassa / Telegram — по ключам из /opt/pulse/.env
             ▼
        внешние сервисы

⚠️ tgparser — ОТДЕЛЬНЫЙ сервис на Render (tgparser-web.onrender.com).
   Пока он там — VPS-прод зависит от Render для телеграм-новостей.
   При полном отказе от Render его нужно перенести и обновить
   news_sources.config.url.
```

### Render — вторая параллельная среда (основной пайплайн деплоя)

```
pulse-frontend-jt53.onrender.com  (Static Site, автодеплой из main)
pulse-api-bsov.onrender.com       (Web Service, Docker, автодеплой из main)
Managed PostgreSQL 18             (данные — снапшот на 2026-09-02, дрейфует)
```

Две копии идентичны по коду — различаются только IP/хостом и окружением.
Сервисы полноценны: при каждом push в `main` Render пересобирает и выкатывает
их автоматически (настройки Render всё делают сами). Домен на них не смотрит,
но они доступны по onrender-адресам. Остановка/удаление Render **не планируется**:
на нём держится tgparser-web, от которого зависит сбор телеграм-новостей.

---

## Render API и доступ к логам

Для диагностики деплоев у ассистента есть локальный Render API токен.

| Параметр | Значение |
|----------|----------|
| **Render API Token** | `<REDACTED>` |
| **Файл с токеном** | `.render-token` в корне проекта (не коммитить) |
| **Owner ID** | `tea-d8a2e528qa3s73efm1g0` |

### Service IDs

| Сервис | Render ID | URL |
|--------|-----------|-----|
| pulse-frontend (Static Site) | `srv-d8ao626k1jcs73856fbg` | https://pulse-frontend-jt53.onrender.com (custom domain pulse.inside-trade.ru зарегистрирован в Render, но DNS домена смотрит на VPS — фактически не используется) |
| pulse-api (Web Service) | `srv-d8a2fum7r5hc73e11pbg` | https://pulse-api-bsov.onrender.com |
| pulse-app (Static Site, legacy) | `srv-d8aafhrbc2fs73ak9790` | https://pulse-app-nfez.onrender.com |

### Чтение логов через API

```bash
TOKEN=$(cat .render-token)
curl -s -H "Authorization: Bearer $TOKEN" \
  "https://api.render.com/v1/logs?ownerId=tea-d8a2e528qa3s73efm1g0&resource=<SERVICE_ID>&direction=backward"
```

### Пагинация

Ответ содержит `hasMore`, `nextEndTime`, `nextStartTime`. Для получения более старых логов используй `nextEndTime`:

```bash
curl -s -H "Authorization: Bearer $TOKEN" \
  "https://api.render.com/v1/logs?ownerId=tea-d8a2e528qa3s73efm1g0&resource=<SERVICE_ID>&direction=backward&endTime=<nextEndTime>"
```

> ⚠️ **Безопасность:** Токен хранится локально и не должен попадать в git. Если `.render-token` случайно закоммичен — отозвать токен в Render Dashboard и создать новый.

---

## Frontend (Render Static Site)

> Основной деплой-контур: push в `main` → Render автоматически пересобирает и выкатывает.
> Доменный трафик обслуживает VPS, но сервис активен и доступен по onrender-адресу;
> настройки и логи Render используются как раньше.

### URL
**Production:** https://pulse.inside-trade.ru  
**Render URL:** https://pulse-frontend-jt53.onrender.com

### Render Settings
| Поле | Значение |
|------|----------|
| **Type** | Static Site |
| **Build Command** | `npm install && npm run build` |
| **Publish Directory** | `dist` |
| **Branch** | `main` |

### Environment Variables
| Variable | Value | Описание |
|----------|-------|----------|
| `VITE_API_URL` | `https://pulse-api-bsov.onrender.com` | URL backend API |

### Git Repository
- **URL:** https://github.com/vladfa2010/pulse-frontend
- **Branch:** `main`
- **Автодеплой:** Включен (при каждом push в `main`)

### Локальный запуск
```bash
cd /mnt/agents/projects/frontend
npm install
npm run dev     # localhost:5173
```

### Production build
```bash
npm run build   # выход в dist/
```

### Bundle и performance (TZ-23)

Бандл фронтенда разбит на чанки, чтобы ускорить первый экран:

| Чанк | Содержимое | Загрузка |
|------|------------|----------|
| `vendor-*.js` | `react`, `react-dom`, `react-router` | Первый экран |
| `index-*.js` | Layout, Home, hooks, API-клиент | Первый экран |
| `Admin-*.js` | Админка, графики, `recharts`/`echarts` | Только при `/admin` |
| `SentimentIndex-*.js` | `/sentiment`, `SentimentChartCard`, `recharts` | Только при `/sentiment` |
| `Profile-*.js`, `Pricing-*.js`, `NewsFeed-*.js`, `PortfolioPage-*.js` и др. | Соответствующие страницы | Только при переходе |

- **Lazy-маршруты:** `/admin`, `/sentiment`, `/pricing`, `/profile`, `/feed`, `/terms`, `/privacy`, `/portfolio`, `/download` загружаются через `React.lazy` + `Suspense`. (Страница `/instructions` — удалена 2026-10-19, коммит `94a35b2` в pulse-frontend.)
- **firebase/analytics:** не входит в начальный бандл; загружается динамически при первом вызове `initAnalytics()` / `logAnalyticsEvent()`.
- **echarts** используется только в админском `TagMarketTimeline` и подгружается динамически; **recharts** уехал в админский и сентимент-чанки через lazy-маршруты.
- **Цель:** основной чанк ≤ 300 КБ brotli; фактически ~307 КБ gzip (brotli ещё меньше).

> **Проверка:** `npm run build` → в `dist/assets/` несколько JS-чанков; главный `index-*.js` не содержит `echarts`/`recharts`/`firebase/analytics`.


---

## Backend (Render Web Service)

> Основной деплой-контур: push в `main` → Render автоматически пересобирает и выкатывает.
> Домен обслуживает VPS-бэкенд, но Render-экземпляр полноценен и обновляется из main.
> Раздел также служит справкой: описание health-эндпоинтов, graceful shutdown и
> env-переменных актуально и для VPS.

### URL
**https://pulse-api-bsov.onrender.com**

### Render Settings
| Поле | Значение |
|------|----------|
| **Type** | Web Service |
| **Runtime** | Docker |
| **Branch** | `main` |
| **Health Check Path** | `/api/health` | Лёгкий endpoint без запросов к БД, используется Render для проверки живости сервиса |
| **Health Check Path (legacy)** | `/health` | Подробный endpoint с проверкой cron, SSE, ENCRYPTION_KEY — для мониторинга, но не для Render health check |

> **Важно:** Render health check настроен на `/api/health`, а не на `/health`. `/health` делает запрос к PostgreSQL (cron-лог), и при всплесках нагрузки на БД может отвечать медленно — это провоцировало автоматические рестарты инстанса Render. `/api/health` лёгкий `{ ok: true, uptime }` и не зависит от базы.

### Environment Variables (Render Dashboard)
| Variable | Value | Описание |
|----------|-------|----------|
| `USE_SQLITE` | `false` | `false` = PostgreSQL (production), `true` = SQLite (local) |
| `DATABASE_URL` | `(скрыт)` | PostgreSQL Internal Database URL от Render |
| `JWT_SECRET` | `(скрыт)` | Секрет для JWT токенов |
| `FRONTEND_URL` | `https://pulse.inside-trade.ru` | URL фронтенда для редиректов и ссылок в письмах |
| `YOOKASSA_SHOP_ID` | `(скрыт)` | ЮKassa shop ID (demo: 54401) |
| `YOOKASSA_SECRET_KEY` | `(скрыт)` | ЮKassa secret key |
| `KIMI_API_KEY` | `(скрыт)` | Kimi API (api.moonshot.ai) для перевода EN→RU, sentiment analysis, tag matching |
| `CRON_SECRET_KEY` | `(скрыт)` | Секрет для manual triggers (/trigger-rss, /backfill-tags, /backfill-translate) |
| `DEBUG_SECRET_KEY` | `(скрыт)` | Guard для `/debug*`-эндпоинтов (ТЗ-186, ИБ-аудит 19.10 — Medium): все `/debug*` кроме allowlist (`/debug/mcp`, `/debug/version`) требуют заголовок `x-debug-secret`. Fallback на `CRON_SECRET_KEY` — переходный период один релиз; оба пустые → fail-closed (все `/debug*` → 404, error в boot-логе). Генерировать: `openssl rand -hex 32`. Задан на VPS 21.11.2026. |
| `EMAIL_PROVIDER` | `(скрыт)` | `resend` / `none` (ТЗ-09: Yandex-провайдер удалён — мёртвый код) |
| `EMAIL_FROM` | `(скрыт)` | Адрес отправителя (`noreply@pulse.inside-trade.ru`) |
| `RESEND_API_KEY` | `(скрыт)` | Resend API ключ |
| `TELEGRAM_BOT_TOKEN` | `(скрыт)` | Telegram Bot токен |
| `TELEGRAM_CLUB_CHAT_ID` | `(скрыт)` — прописан на новом VPS 18.11 (`.env.bak-clubchat`) | ID закрытой **группы** «Клуб» (`-100xxxxxxxxxx`). TZ-197-club: без него контур деградирует мягко — `/api/club/status` работает, invite/leave и admin-kick → 503 `club_not_configured`, webhook `chat_member` — no-op, крон-аудит — пропуск с логом. **Правка-1 к v3 (27.10) — настройка группы:** «Клуб» — закрытая (private) **группа** с обсуждением, не канал. При создании: Управление группой → Права участников → **«Добавление участников» — выключено** (иначе любой член клуба пригласит кого угодно мимо тарифа; побочный эффект — группа станет супергруппой, это и нужно для Bot API). Бот — администратор с правами **«Приглашать по ссылкам»** и **«Удалять участников»**. Chat id группы: `-1003809125366` (получен владельцем 27.10 из web.telegram.org). После настройки владелец проверяет глазами: участник группы (не админ) не видит кнопки «Добавить участников». |
| `ENCRYPTION_KEY` | `(скрыт)` | 64 hex-символов (32 байта) для AES-256-GCM шифрования API-токенов брокеров. Обязателен для фичи портфелей. |
| `MINIMAX_API_KEY` | `(скрыт)` | Minimax TTS для радио (`POST /api/radio/tts`, ТЗ-42). Установлен 2026-09-21 (в `.env` И в `environment:` backend-сервиса; бэкап `.env.bak-minimax`). Boot-лог: `[Radio] MINIMAX ready` / `...not set, /api/radio/tts returns 503`. Метрики: `GET /api/admin/metrics?section=radio`. ⚠️ Ключ передавался в чате — сгенерировать новый и ротировать до публичного релиза радио. |
| `TIMEMACHINE_KEY` | `(скрыт)` — прописан на VPS 16.12 (бэкап `.env.bak-timemachine`) | WSS-ключ фабрики данных TimeMachine (ТЗ-278, `wss://159.194.201.43.sslip.io/stream`). Пусто → статус `disabled`, одна info-строка в лог. Статус в `/health` (`timemachine`) и вкладке админки TimeMachine (`/api/admin/timemachine/*`, свой `timemachineLimiter` 200/мин). Backend строго в 1 реплике; локально с продовым ключом не запускать. Ротация: правка `/opt/pulse/.env` + `docker compose up -d backend`. Подробнее — `docs/timemachine.md`. |
| `TRUSTED_PROXY` | — (не задан) | Доверять клиентским IP-заголовкам `cf-connecting-ip`/`true-client-ip` только при значении `cloudflare`. На VPS с Caddy НЕ задавать — иначе webhook-фильтр ЮKassa обходится поддельным заголовком (SECURITY_AUDIT_PAYMENTS_2026-10-13, S1a; коммит `71a5601`). |
| `EDU_SEO_ENABLED` / `EDU_SEO_DIST` / `EDU_SEO_REBUILD_DEBOUNCE_SEC` | `true` / `/opt/pulse/frontend/dist` / `60` | SEO-пересборка курсов при сохранении (ТЗ-164, `services/education/seoRebuild.ts`): перегенерация витрины/карточек/sitemap прямо в dist, дебаунс + не чаще раза в 5 мин. На VPS дефолты корректны, задавать не нужно. Подробнее — `docs/education.md` (раздел ТЗ-164) и `pulse-frontend/docs/seo.md`. |
| `EDUCATION_MATCH_ENABLED` / `EDUCATION_MATCH_LLM_DAILY_LIMIT` | `false` / `500` | Фичефлаг мэтчинга курсов↔новости (ТЗ-103) и суточный лимит LLM-батчей. Выключатель LLM-ранкера в рантайме — ключ `match_llm_enabled` в `_education_settings` (таб «Образование», ТЗ-172/174). Подробнее — `docs/education.md`. |

### Почта и системные алерты (ТЗ-09, 2026-09-16)

**Принципы работы почты:**
- Единственный провайдер — Resend API (`EMAIL_PROVIDER=resend`); Yandex SMTP удалён
  как мёртвый код (опечатка `createTransporter` — отправка падала всегда, ошибка
  глоталась). `EMAIL_PROVIDER=none` — письма молча пропускаются (страховка).
- `EMAIL_FROM` обязан быть на верифицированном в Resend домене:
  `noreply@pulse.inside-trade.ru`. Дефолт в коде — тот же адрес (инцидент:
  дефолт `pulse.app` отклонялся Resend 403, сбой был невидим).
- При старте бэкенд пишет boot-лог `[Email] Config: provider=..., from=...,
  resend_key=set|MISSING` и WARNING error-уровня, если провайдер не задан или
  ключ отсутствует. Потеря env видна в логах сразу, не по жалобам пользователей.
- Сбой доставки письма НЕ пробрасывается пользователю: `sendEmail()` → false,
  для кода восстановления есть TG-fallback. Анти-перебор (одинаковый ответ для
  существующего/несуществующего email) не ломается никогда.

**Системные алерты** — `notifyAdminsSystemAlert(text)` в `src/services/adminAlerts.ts`:
рассылает ВСЕМ активным админам (`admin_tg_settings.is_active`) независимо от
подписок на event_types (в отличие от `notifyAdmins` — тот фильтрует; операционный
инцидент не должен зависеть от галочки в настройках). Точка вызова: провал
доставки кода восстановления пароля (email + TG-fallback). Вызов всегда
fire-and-forget (`.catch(() => {})`), ответ пользователю не задерживает.

### Git Repository
- **URL:** https://github.com/vladfa2010/pulse
- **Branch:** `main`

### Жизненный цикл деплоя (TZ-20)

#### Startup: сначала порт, потом миграции

Бэкенд открывает HTTP-порт и начинает отвечать на `/health` **до** запуска миграций и фоновых задач. Это позволяет Render считать сервис живым и направлять на него трафик, пока идёт инициализация.

- `GET /health` возвращает `200 OK` сразу после старта процесса.
- Миграции БД, инициализация cron-задач, SSE и фоновые воркеры стартуют после того, как сервер начал слушать порт.
- Ожидаемый лог на старте: `PULSE backend running on port ...`.

#### Graceful shutdown

При получении `SIGTERM` (Render останавливает контейнер при деплое или ручном рестарте):

1. Вызывается `markProcessorShutdown()` — news processor получает сигнал остановки: новые запуски блокируются, активный `AbortController` отменяет текущие LLM-запросы (перевод, теги, sentiment).
2. Вызывается `stopTimeMachine()` (ТЗ-278) — закрывается исходящий WSS к фабрике TimeMachine, снимаются таймеры reconnect/ping.
3. Закрывается HTTP-сервер (`server.close()`), прекращается приём новых соединений.
4. Закрываются активные SSE-подключения.
5. Сервер ждёт до **8 секунд** (drain timeout), чтобы завершить текущие запросы и корректно завершить или откатить чанк новостей.
6. Процесс завершается с кодом `0`.

Ожидаемые логи при shutdown:
```
[Shutdown] SIGTERM received, draining…
[Processor] shutdown in progress, run skipped   # если тик пришёл во время drain
[Processor] Run aborted (shutdown)              # если прогон был активен и отменён
[SSE] Closed X SSE connection(s) during shutdown   # только если были активные SSE-подписчики
```

> **Важно:** если graceful shutdown не завершился вовремя, Render пришлёт `SIGKILL`. News processor теперь обрабатывает SIGTERM корректно через `AbortController`: активный LLM-вызов прерывается, текущий чанк не сохраняется, следующий тик не стартует.

### Мониторинг и observability (TZ-22)

#### Health endpoints

| Endpoint | URL | Назначение | Работа при исчерпанном лимите |
|----------|-----|------------|-------------------------------|
| `/health` | `https://pulse-api-bsov.onrender.com/health` | Render health check; проверяет cron, SSE, ENCRYPTION_KEY | ✅ Отвечает 200 (не под лимитером) |
| `/api/health` | `https://pulse-api-bsov.onrender.com/api/health` | Внешний мониторинг (UptimeRobot, cron-job.org); лёгкий, без запросов к БД | ✅ Отвечает 200 (не под лимитером) |

**Логика:** оба эндпоинта зарегистрированы **до** `app.use(apiLimiter)`, поэтому не расходуют общий пул 300 req/15 мин и не получают 429. Это важно для избежания ложных алертов «сервис лежит».

- Настрой внешний мониторинг на `GET /api/health`.
- Ожидаемый ответ: `{ "ok": true, "uptime": 123.45 }`.
- Алерт при недоступности > 2 мин.

#### Лог медленных запросов

Middleware замеряет длительность каждого запроса (кроме health-эндпоинтов). Если запрос длился >3000 мс, в логах Render появляется:

```
[SLOW] GET /api/news 200 4123
```

Назначение — измерять частоту и длительность медленных окон (деплои, cron, пул PostgreSQL). При необходимости порог можно поднять до 5000 мс.

```bash
cd /mnt/agents/projects/backend
npm install
npm run build
npm start       # localhost:3000
```

### Docker (локально)

Локальный стек — тот же `docker-compose.yml`, что и на VPS: **PostgreSQL 18 + pgvector**,
**embeddings (TEI, Qwen3-Embedding-0.6B)** и **backend** (caddy/clamav — опционально).
SQLite-режим (`USE_SQLITE=true`) — фолбэк для изолированных демо/CI: семантический поиск
(ТЗ-161) и каскады работают только на PostgreSQL.

```bash
# Минимум для ленты, поиска, кластеризации и курсов:
docker compose up -d postgres embeddings backend

# USE_SQLITE=false в .env (см. .env.example), backend ходит в PG через DATABASE_URL/DB_*.
```

Миграции на пустой базе — вручную (не через раннер):

```bash
# Эмбеддинги (ТЗ-91) + страж HNSW-индекса (ТЗ-161, источник правды для новых окружений):
docker exec -i pulse-postgres psql -U pulse_user -d pulse -f - < src/migrations/news_embeddings_v1.sql
docker exec -i pulse-postgres psql -U pulse_user -d pulse -f - < src/migrations/news_embedding_hnsw.sql
# Ночная аналитика каскадов (ТЗ-185/186, как news_embeddings_v1.sql — вручную через psql):
docker exec -i pulse-postgres psql -U pulse_user -d pulse -f - < src/migrations/virality_reports_v1.sql
docker exec -i pulse-postgres psql -U pulse_user -d pulse -f - < src/migrations/source_stats_daily_v1.sql
```

### ⚠️ 2026-11-13: чистая БД PostgreSQL — бутовый раннер schema.sql портит схему (фикс: ТЗ-215)

**Факт.** Чистая установка на новый VPS `217.114.7.184` (тестовый контур, доступ
только по `https://217.114.7.184.sslip.io`) выявила: бутовый раннер схемы
(`src/index.ts` ~3942–3968) делает наивный `schema.split(';')` **без вырезания
SQL-комментариев** (в отличие от `/migrate-lms`, где вырезание есть — `index.ts`
~959–968). В `schema.sql` комментарии содержат `;` («…получают индекс сразу; на
существующих базах…») → split разрезает statements → часть CREATE TABLE молча
не создаётся (users, payments, courses…), бэкенд стартует с WARN'ами
(`syntax error at or near "на"`), воркеры сыплют `relation does not exist`
(fact_check_jobs, fact_check_requests). На проде не проявляется — там схема
из дампа Render, раннер работает в no-op. Поэтому баг до 2026-11-13 не ловился.

**Workaround (применён на 217.114.7.184)** — свежий кластер собирается руками:

```bash
# 1. Базовая схема — строго через psql, НЕ бутовым раннером:
docker exec -i pulse-postgres psql -U pulse_user -d pulse -f - < src/models/schema.sql
# 2. Все миграции src/migrations/ подряд (алфавитный порядок: lms_v10 первым
#    проходом падает на отсутствующих course_lessons/lesson_shares — норма,
#    лечится пунктом 3):
cd src/migrations && for f in *.sql; do
  docker exec -i pulse-postgres psql -U pulse_user -d pulse -q -f - < $f
done
# 3. lms_v10 повторно — после lms_v1..v9:
docker exec -i pulse-postgres psql -U pulse_user -d pulse -q -f - < src/migrations/lms_v10_lesson_shares.sql
# 4. Перезапуск бэкенда: бутовые миграции (ALTER TABLE IF NOT EXISTS / кодовые)
#    идемпотентны и доставят остаток. Контроль: /health → db-сигнатура объектом
#    { news, users, courses }, не строкой "error".
docker restart pulse-backend
```

**Класс инцидента** — тот же, что 2026-10-01 (compose) и 2026-10-04 (Caddyfile):
штатный путь «из кода» молча деградирует, потому что прод его не упражняет.
После фикса ТЗ-215 (раннер вырезает комментарии до split — копипаста из
/migrate-lms) этот workaround не нужен: свежий кластер соберёт бут сам.

В проде `news_embedding_hnsw` уже существует (построен вручную по ТЗ-91 задача 6,
подтверждено разведкой ТЗ-160) — страж-миграция там no-op.

---

## VPS (русская параллельная среда)

### Доступ

| Параметр | Значение |
|----------|----------|
| **URL** | https://pulse.inside-trade.ru (прод); fallback `https://217.114.7.184.sslip.io` (см. сайт-блок в Caddyfile) |
| **IP** | 217.114.7.184 (с 15.11.2026; старый 155.212.216.142 мёртв с ~06.11) |
| **SSH** | `ssh pulse-vps` (алиас) или `ssh -i ~/.ssh/pulse_vps_key root@217.114.7.184`. **Только ключи** с 27.12.2026: `passwordauthentication no` (парольный вход отключён, авария — консоль хостера) |
| **Доступы** | Ключ: `~/.ssh/pulse_vps_key` (ed25519, без пароля — автоматизация). Справочно: `.vps-credentials` (корень рабочей директории, `chmod 600`, в `.gitignore`; root-пароль там — НЕ работает для SSH) |
| **ОС** | Ubuntu; **апгрейд 24.12.2026: 3 vCPU / 5.9 ГБ RAM / 43 ГБ SSD** (до апгрейда 2 vCPU / 4 ГБ + swap 4 ГБ) |
| **Расположение** | Россия — сервер доступен **без VPN** для русских пользователей |
| **Назначение** | **Основная и единственная продуктовая среда**; здесь обслуживается **оплата** (подписки) |

### Структура на сервере

```
/opt/pulse/
├── docker-compose.yml   # ← SYMLINK на /opt/pulse/pulse/docker-compose.yml
│                        # (единый боевой конфиг, источник правды — git)
├── .env                 # секреты (НЕ в git, chmod 600)
├── Caddyfile            # ← СИНХРОНИЗИРУЕТСЯ из git: deploy/Caddyfile в клоне
│                        # (единый источник правды, см. «Инцидент 2026-10-04»).
│                        # Два домена (прод + sslip), прокси /api, статика фронта,
│                        # /media/* → backend (mediaGuard), исключения
│                        # /media/tile-reveal/* и /media/hero-video-2.mp4 → dist,
│                        # + ТЗ-183/187: прокси MCP — @mcp path /mcp /mcp/* +
│                        # handle @mcp (точный матч; wildcard /mcp* теневил бы
│                        # SPA-маршруты /mcp-…), + /debug/mcp (мониторинг MCP).
│                        # + ТЗ-118: временный блок @adminLegacyApi (УДАЛИТЬ в
│                        # Задаче 3 ТЗ-118). Бэкапы: Caddyfile.bak-*
├── frontend/dist/       # собранный фронт (API_BASE захардкожен → pulse.inside-trade.ru)
├── pulse/               # git-клон этого репозитория (источник сборки backend)
│   ├── docker-compose.yml  # боевой стек целиком, закоммичен (caddy/postgres/
│                        # embeddings/topics-worker + ClamAV-профиль; пути абсолютные)
│   ├── deploy/Caddyfile # боевой Caddyfile, закоммичен (источник правды для
│   │                        # /opt/pulse/Caddyfile; синхронизируется update-backend.sh)
│   └── .env             # ← SYMLINK на /opt/pulse/.env (интерполяция ${VAR} compose)
├── music/, sfx/, uploads/  # bind-mount'ы backend (треки радио, SFX, файлы LMS)
├── update-backend.sh    # каноническое обновление бэкенда (git pull + build из /opt/pulse)
├── update-frontend.sh   # ← SYMLINK на /opt/pulse/pulse/scripts/deploy/update-frontend.sh
│                        # (каноническое обновление фронта, источник правды — git)
├── logs/                # логи бэкенда (volume)
├── backup-nightly.sh    # ночной дамп (cron 02:30) — см. «Бэкапы» ниже
├── backups/             # nightly-*/files-* (ротация 3 daily + 2 weekly)
├── backup-pre-deploy-*.sql.gz  # авто-дамп перед миграциями из update-backend.sh
│                        # (ротация: хранятся только 2 последних — с 2026-12-10)
└── dump.sql.gz          # дамп БД от миграции с Render (2026-09-02, 56 МБ)
```

### Контейнер терминала «ИИ хедж-фонд» — СВЁРНУТ (25.12.2026)

Контур dsh-trading развёртывался 24.12.2026 (ТЗ-281) и **полностью демонтирован
25.12.2026** — решение владельца: продукт не подошёл, релиз/доделка не имеют
смысла. Удалены: контейнер `pulse-terminal`, образ `pulse-terminal:latest`,
`/opt/dsh-build`, `/opt/dsh-trading`, `/opt/dsh-dispatcher`, cron-задача бэкапа,
бэкапы `dsh-home-*.tar.gz`, блок `terminal.pulse` в `deploy/Caddyfile`.
Осталось за владельцем: удалить A-запись `terminal.pulse` в панели Beget.

Сохранено в git: **архив серверных файлов** — `deploy/terminal-archive/`
(Dockerfile, docker-entrypoint.sh, dsh-setup-profile.sh); диспетчер per-user
изоляции — `deploy/terminal-dispatcher/`; полная история и уроки —
`docs/hedge-fund.md`. **Переиспользуемые швы ТЗ-280 остаются работать**:
ручки `/api/market/search|candles|quote` (гейт `ai_fund`) — см. `docs/market-data.md`.

Практические следствия сворачивания:
- Секрет `TERMINAL_SSO_SECRET` в `/opt/pulse/.env` больше ни кем не используется
  (эндпоинт launch-token остался, но недостижим из UI) — можно удалить при
  следующей ротации env.
- Ключ `DEEPSEEK_API_KEY` (sk-1ee2…) хранился только в удалённом
  `/opt/dsh-trading/.credentials.yaml` — **рекомендация владельцу: отозвать/заменить
  ключ в консоли DeepSeek** (копий в git нет, но ключ более не мониторится).
- Сервисная учётка `svc-hedge-fund@pulse.local` и таблица `hedge_fund_reports`
  оставлены — безвредны, пригодятся при новом контуре фонда.

### Ключевые особенности

- **Переезд 15.11.2026**: контейнеры, БД (244k новостей, все эмбеддинги),
  `.env` и бэкапы перенесены со старого VPS; `.env` — 38 ключей, бэкапы
  `.env.bak-*` (20260909, clubchat, debugguard, timeout, minimax).
- **Redis отсутствует** — в коде не используется (только в package.json).
- **Секреты свои**: `DB_PASSWORD`, `JWT_SECRET`, `CRON_SECRET_KEY`, `ENCRYPTION_KEY`,
  `DEBUG_SECRET_KEY` (ТЗ-186, сгенерирован на новом VPS 21.11) сгенерированы
  отдельно от Render. ⚠️ Перегенерация JWT_SECRET инвалидирует все
  сессии, ENCRYPTION_KEY делает нечитаемыми сохранённые broker-ключи. Не менять.
- **Остальные ключи сервисов** (KIMI, YooKassa, Telegram, Finnhub, Finam, Firebase,
  VAPID, Resend, Serper, Yandex Search) — перенесены со старого VPS в рамках
  переезда (источник изначально — Render API, доставлены на старый VPS 2026-09-09,
  бэкап `.env.bak-20260909`).
- ✅ **Секреты в контейнер**: compose с 2026-10-01 подключает `/opt/pulse/.env`
  через `env_file` (проброс всех ключей) + symlink `.env` в project dir
  (интерполяция `${VAR}` в `environment:`). Новый ключ в .env виден контейнеру
  без правки compose. До 2026-10-01 передавался только явный список — новый
  ключ молча терялся (это предупреждение тогда было критичным).
- ⚠️ **YuKassa webhook**: автопостановка требует OAuth-токена (его нет) — webhook
  добавляется вручную в кабинете ЮKassa: `https://pulse.inside-trade.ru/api/webhook/yookassa`.
  Проверить, что старая точка на Render отключена — иначе уведомления об оплатах
  продолжат уходить на Render-бэкенд.
- **Сессии Render↔VPS несовместимы** (разные JWT_SECRET + разные домены) —
  пользователь логинится заново, пароль тот же (хэши мигрированы).
- **YooKassa**: при пустых `YOOKASSA_SHOP_ID`/`YOOKASSA_SECRET_KEY` код работает
  в ДЕМО-режиме (`demo: true`, фейковый /payment/return?demo=1). Реальные платежи
  включаются постановкой ключей. Боевые ключи доставлены на VPS 2026-09-09 —
  см. замечание про webhook выше. На Render ключи остаются (там своя копия).
- **Крон в процессе бэкенда → всегда ровно 1 инстанс backend.**
- **БД — снапшот Render на 2026-09-02.** Новые регистрации/действия пользователей
  на Render после этой даты на VPS не попали. Репликации нет (Render managed PG
  не даёт прав на logical replication) — только повторные дампы.
- **Бэкапы автоматические, ночные** (настроены 2026-10-01): cron `30 2 * * *`
  запускает `/opt/pulse/backup-nightly.sh` (симлинк на закоммиченный
  `scripts/backup/backup-nightly.sh`; старая копия — `backup-nightly.sh.bak-20261010`)
  → `/opt/pulse/backups/`: `nightly-*.sql.gz` (plain-SQL дамп БД, **~1.3 ГБ**
  на 23.10 и растёт — сентябрьские были 60–370 МБ, рост = эмбеддинги новостей
  ТЗ-162; + `.sha256`), `files-*.tar.gz` (uploads + music + sfx, ~64 МБ, +
  `.sha256`). Ротация: 3 daily + 2 weekly (копия по понедельникам), `.sha256`
  удаляются вместе с архивами (с 23.10, до этого оставляли сирот). Лог:
  `/opt/pulse/logs/backup.log`. Перед любыми рискованными операциями всё равно
  делать ручной дамп (§1 ниже) — ночной бэкап может быть до 24 ч старше данных.
- **Бэкап терминала (ТЗ-281, с 12.2026):** `/opt/dsh-trading/backup.sh` — tar `$DSH_HOME`
  ежедневно в 04:30 (после backup.sh PULSE), ротация 7 дней; архивы — в тот же
  `/opt/pulse/backups/` (общий носитель + ночная выгрузка в S3 тем же cron-обвязом).
- **Диск (актуально 27.12.2026): 75% занято, ~11 ГБ свободно.** История: 95%/2.3 ГБ
  (23.10) → 83%/6.8 ГБ → 26.12 переполнение 100% из-за пяти pre-deploy дампов по 1.7 ГБ
  (ENOSPC сорвал сборку фронта; удалены, оставлен свежий) → 27.12 `docker builder prune`
  + `docker image prune -a` (~2 ГБ; образ `node:20` докачается при следующем деплое фронта).
  Следить: дамп ~1.7 ГБ и растёт; при <2 ГБ свободного — чистить заранее. Регламент:
  после деплоев ручные `backup-pre-deploy-*.sql.gz` не копить — держать 1–2 свежих,
  nightly-цепочка покрывает историю.
- **Внешняя копия в S3 (ТЗ-152, настроено 2026-10-10).** Каждую ночь после
  дампа cron `15 3 * * *` выгружает свежий `nightly-*.sql.gz` (+`.sha256`),
  `files-*.tar.gz` (+`.sha256`) и `/opt/pulse/.env` (как версионируемый
  `env-backup-<дата>`, держим последние 5) в бакет хостера
  `s3://0fa1c3a824ae-pulses3/pulse/` (endpoint `https://s3.ru1.storage.beget.cloud`,
  AWS-совместимое API, path-style). Скрипт: `scripts/backup/s3-upload-backup.sh`,
  лог: `/opt/pulse/logs/s3-upload.log`. Креды — только в `~/.aws/credentials`
  (профиль `pulse-s3`, chmod 600), в скриптах и git ключей нет. Ротация объектов
  старше 30 дней — lifecycle-правило `pulse-30d-retention` на бакете (задано
  через `aws s3api put-bucket-lifecycle-configuration`). Telegram-маячок в
  скрипте выключен до закрытия nit по кредам (тот же nit, что у incident-watch).
  **Регламент:** раз в квартал вручную `S3_CHECK=1 bash scripts/maintenance/test-restore.sh`
  — скачивает последний дамп из S3, сверяет sha256 и гоняет restore-сценарий
  с него; даты прогонов фиксировать здесь: первый прогон — 2026-10-10 (хэш
  дампа в S3 сверен с локальным, совпал).
- ⚠️ **Пробел после переезда (2026-11-21):** на новом VPS работает только
  локальный `backup-nightly.sh` (02:30, дампы на диск сервера). **S3-выгрузка
  не настроена:** скрипт `s3-upload-backup.sh` в репо на месте
  (`/opt/pulse/pulse/scripts/backup/`), но отсутствуют cron-запись `15 3 * * *`
  и креды — каталог `~/.aws/` отсутствует целиком. Бэкапы живут на том же
  диске, что и БД.
  **Восстановить:** (1) `~/.aws/credentials` — профиль `pulse-s3` (chmod 600,
  endpoint/bucket — в шапке скрипта, креды из панели хостера); (2) cron:
  `15 3 * * * /opt/pulse/pulse/scripts/backup/s3-upload-backup.sh`; (3) прогнать
  `S3_CHECK=1 bash /opt/pulse/pulse/scripts/maintenance/test-restore.sh`.
- ✅ **Cron-мониторинг восстановлен 21.11** (потерян при переезде, возвращён
  из git-скриптов): `incident-watch.sh` (минутный страж AIO-зависаний/
  коррупции), `weekly-integrity.sh` (вс 04:00), `test-restore.sh` (1-е числа
  03:00), `backfill-watchdog.sh` (каждые 5 мин — дожим эмбеддингов). Лог стража:
  `/var/log/pulse/incident-watch.log`.
- ✅ **root по паролю → SSH-ключи (27.12.2026):** `passwordauthentication no`, `permitrootlogin prohibit-password`
  (дроп-ин `/etc/ssh/sshd_config.d/60-pulse-keys-only.conf`; cloud-init-овский `50-cloud-init.conf` очищен,
  бэкап рядом). Ключ автоматизации: `~/.ssh/pulse_vps_key` (ed25519) у владельца, публичный — в
  `/root/.ssh/authorized_keys`. Вход: `ssh pulse-vps`. Пароль SSH больше не работает (авария — консоль хостера).
- ⚠️ **Compose-инвариант разрушен при переезде (факт 21.11):**
  `/opt/pulse/docker-compose.yml` — обычный файл (НЕ symlink на git),
  md5 ≠ git-версии; рядом недокументированный
  `/opt/pulse/docker-compose.override.yml` (создан 13.11 под тестовый контур,
  фактически задаёт лимиты прод-TEI: **3000m / 1.5 cpu / RAYON_NUM_THREADS=2**,
  swap-limit 6g). Отличия от git: RAYON=2 (git 1), TEI 3000m (git 4500m),
  `EDUCATION_GRAPH_ENABLED/MATCH_ENABLED` добавлены локально (в git никогда
  не были; спасает env_file-проброс из .env, где оба = true).
  **Не приводить к symlink на git без апгрейда CPU** — вернутся лимиты
  4500m/RAYON=1 на 4-гигабайтном хосте (риск OOM-киллера TEI). Приведение
  инварианта: заодно с апгрейдом до ≥4 CPU — прописать фактические значения
  в git-версию и пересоздать symlink.

### ТЗ-91 (2026-09-10..11): семантические эмбеддинги новостей — фактическое состояние

- **Compose — ЕДИНЫЙ, в git** (с 2026-10-01): история — до 2026-10-01
  существовали ДВА разных compose (боевой в /opt/pulse с ручными правками +
  упрощённый в клоне), оба давали проекту имя `pulse` и управляли теми же
  контейнерами с разным
  конфигом — повод для инцидентов 2026-09-15 и 2026-10-01 (см. выше).
  Бэкап прежнего боевого compose: `/opt/pulse/docker-compose.yml.bak-20261001`.
- **Postgres: `pgvector/pgvector:pg18`** (ТЗ-91, задача 2; в ТЗ было pg16 — фактический
  кластер 18.6, мажорная версия образа обязана совпадать с кластером).
  ⚠️ **`PGDATA: /var/lib/postgresql/18/docker` задан явно** — кластер лежит в подкаталоге
  volume `pulse_postgres_data` (mount у боевого compose: `/var/lib/postgresql`,
  у клона был `/var/lib/postgresql/data` — путаница mount'ов чуть не привела к
  инициализации пустого кластера). Без явного PGDATA контейнер падает с
  «initdb: directory exists but is not empty» или молча поднимает пустую БД.
  Миграция `src/migrations/news_embeddings_v1.sql` применена (vector, embedding,
  clusters, cluster_items). Бэкап до: `/opt/pulse/pulse/backup_pre_tz91.sql` (228 МБ;
  удалён при чистке диска 2026-12-10 — период покрыт nightly-цепочкой).
- **Сервис `embeddings`** (TEI + Qwen3-Embedding-0.6B, dim 1024): образ закреплён
  по digest (`cpu-1.9@sha256:ad950d30…`), порт наружу не опубликован, бекенд ходит
  по `http://embeddings:80`. Апгрейд VDS до 24 ядер / 10 ГБ RAM (2026-09-10):
  лимиты **8G RAM / 22 CPU**, `RAYON_NUM_THREADS=22`, `--tokenization-workers 12`,
  `--max-client-batch-size 32`, `--max-batch-tokens 4096`. Возврат VDS на 2 ядра /
  4 ГБ RAM (2026-09-12): лимиты **3G RAM / 2 CPU**, `RAYON_NUM_THREADS=4`,
  `--tokenization-workers 4` (`--max-batch-tokens 4096` без изменений; warmup-аллокация
  TEI ~2,6–2,8 ГБ почти не зависит от числа потоков — при 2,5G лимите был рестарт-луп,
  при 3G healthy, прогрев ~8 мин).
  ⚠️ **Отклонение от ТЗ:** `--max-batch-tokens 4096` вместо 16384 — 16384 требует
  ~16 ГБ RAM warmup-аллокации; 8192 при 22 потоках не влезают даже в 7.5G
  (рестарт-луп, проверено). 4096 проверено, RSS ~2,7 ГБ, прогрев ~3 мин.
  ⚠️ **`RAYON_NUM_THREADS` обязателен**: без ограничения warmup-спайк RSS превышает
  лимит и процесс молча умирает (ExitCode 0, рестарт-луп).
  ⚠️ **Актуальная конфигурация VDS — 3 CPU / 6 ГБ RAM (ресайз владельца
  14.10.2026).** Инцидент того же дня: RAM-лимит TEI **9G был ошибкой** (выше
  физической памяти хоста) — хостовый OOM-killer уничтожал TEI (anon-rss
  ~5.7 ГБ) каждые ~25 мин под нагрузкой (global_oom в dmesg). Лечение, закреплено
  в compose: **лимит 4500m / 1.5 CPU**, `RAYON_NUM_THREADS=1`,
  `--tokenization-workers 4`, healthcheck `/health` с **timeout 30 с** (раньше 5 с:
  под нагрузкой /health отвечал 6–21 с при 1 выделенном ядре и статус мигал
  unhealthy, хотя сервис работал). Решение владельца: 1 инференс-поток candle =
  1 ядро, чтобы TEI не отнимал CPU у сайта; 1.5 CPU — запас для токенизаторов
  и HTTP. Воркеры бэкфилла при этом обязаны слать батч ≤ 8
  (`scripts/.../backfill-watchdog.sh`): батч 32 под длительной нагрузкой раздувает
  RSS candle выше лимита.
- **factCheck:** OpenAI/Kimi-клиент создаётся лениво — без `KIMI_API_KEY` бекенд
  не падает при старте (fix 2026-09-10, c44c5df). Раньше модуль валил весь бекенд
  на VPS при пересборке.
- **Бэкфилл завершён 2026-09-11** (задача 5 ТЗ-91). Ферма: `/opt/pulse/backfill_farm.sh`
  — 4 резюмируемых воркера под watchdog (партиции по `((hashtext(id::text)::bigint
  % 4) + 4) % 4 = REM`, батч 16, таймаут клиента 600 с).
  ⚠️ Фактический объём — **53361 новость с `title_ru`** (EN-новости без перевода
  эмбеддинг не получают; осознанно: один канонический язык для кластеризации).
  Скорость 33–88/мин в зависимости от длины текстов (CPU-инференс candle,
  потолок ~22 потока ≈ 2200% CPU). Итог: `embedding IS NULL AND title_ru IS NOT NULL` = 0,
  skipped-батчей 0.
- ⚠️ **Инциденты бэкфилла (все исправлены, коммиты 5b2eb02 → d4b107f):**
  1. `hashtext()` возвращает int4 **со знаком**, `%` в Postgres сохраняет знак
     (-5 % 4 = -1) → диапазон остатков -3..3 вместо 0..3; воркеры 0..3 обработали
     только положительные бакеты (~75%) и «завершились» досрочно. Лечение:
     нормализация `((hashtext(...)::bigint % MOD) + MOD) % MOD`.
  2. Таймаут клиента 300 с < латентность очереди TEI (~290–300 с) → батчи
     улетали в skipped. Лечение: 600 с.
  3. Непарные Unicode-суррогаты в текстах новостей → serde_json TEI отклонял
     весь батч (HTTP 400). Лечение: `stripLoneSurrogates` в `embeddings.ts`.
  4. 8 воркеров/батч 32 перегружали очередь TEI без прироста (CPU-bound) —
     стабильная схема 4 воркера/батч 16.
- **После бэкфилла (2026-09-11):** HNSW-индекс
  `news_embedding_hnsw ON news USING hnsw (embedding vector_cosine_ops)`
  (CONCURRENTLY; maintenance_work_mem 32M → постройка ~20–40 мин),
  `ANALYZE news`. Калибровочные пары: `dumpCalibrationPairs.ts` →
  `/opt/pulse/calibration_pairs.csv` (11884 пары: 3607 позитивов из кластеров +
  8277 негативов, sim = косинусная близость).
- Swap: `/swapfile` 2G + `/swapfile2` 2G (fstab, pri=-2), итого 4G.

### ⚠️ Инцидент 2026-09-11: wipe БД через `docker compose down -v`

Вечером 2026-09-11 (20:13–20:18 UTC) при ручных операциях на сервере
контейнеры были пересозданы с удалением именованных volumes
(`down -v` / `docker volume rm`) — **все данные postgres и TEI удалены**:
53 361 эмбеддинг, HNSW-индекс, 1568 импортных кластеров, продуктовые
данные. Без флага `-v` данные переживают пересоздание контейнера.

**Восстановление (2026-09-12):**
- БД пересоздана из `backup-2026-09-10.sql.gz` (данные на 10.09 12:51;
  `DROP DATABASE pulse WITH (FORCE)` → `CREATE` → заливка, 0 ошибок).
- Миграции `news_embeddings_v1.sql` + `news_embeddings_v2.sql` применены заново.
- `calibration_pairs.csv` уцелел (лежал вне volume) — калибровка порогов не потеряна.
- Бэкфилл эмбеддингов перезапущен фермой `/opt/pulse/backfill_farm.sh`
  (4 воркера, ~30–40 векторов/мин на 2 ядрах → ~30 ч). HNSW-индекс
  строится ПОСЛЕ завершения бэкфилла (иначе вставки в разы медленнее).
- Импорт исторических каскадов перезапущен (`importCascadeSnapshot.ts`,
  2026-09-12): 1568 кластеров / 4225 связей восстановлены (217 id вне news —
  как при первом импорте).
- Правило: **никогда не использовать `docker compose down -v` на проде**;
  перед любыми операциями с volumes — свежий дамп (`backup-*.sql.gz`).

### ⚠️ Инцидент 2026-10-01: git pull снёс ручные правки compose (env, volumes, музыка радио)

Повторение инцидента 2026-09-15 по той же схеме: деплой запущен из git-клона
(`cd /opt/pulse/pulse && docker compose up -d --build backend`), при этом
боевой compose `/opt/pulse/docker-compose.yml` содержал **незакоммиченные**
ручные правки (volume `/opt/pulse/music` для Music Library, LMS-env,
тюнинг postgres). `git pull` в клоне перезаписал его урещённой версией из
репозитория → контейнер пересоздался без `ENCRYPTION_KEY`, `SIGNED_URL_SECRET`,
MINIMAX и пр. → crash-loop. Отдельными симптомами оказались: «пропавший»
трек радио (файл цел на хосте, mount потерян) и отсутствующие LMS-таблицы
(прод-миграции `/migrate-lms*` применяются вручную и не были зафиксированы).

**Лечение и устранение класса инцидента (сделано 2026-10-01):**
1. **Compose унифицирован** — боевой стек целиком закоммичен в git
   (`pulse-backend/docker-compose.yml`): caddy + postgres + embeddings +
   topics-worker + ClamAV-профиль, volumes music/sfx/uploads/clamav_run,
   `env_file: /opt/pulse/.env`. Все пути абсолютные — конфиг не зависит от
   каталога запуска. Redis-сервис удалён (в коде не используется).
2. **Symlinks на сервере**: `/opt/pulse/docker-compose.yml` →
   `/opt/pulse/pulse/docker-compose.yml` и `/opt/pulse/pulse/.env` →
   `/opt/pulse/.env`. Compose из `/opt/pulse` и из клона — это ОДИН файл.
   Золотое правило «только из /opt/pulse» больше не критично, но скрипты
   (`update-backend.sh`, cron topics-worker) по-прежнему работают из /opt/pulse.
3. **Правило: любые правки compose на сервере — немедленным коммитом в git.**
   Ручной патч «на потом» = гарантированная потеря при следующем pull.
4. `.env` обслуживает compose дважды: `env_file` (проброс в контейнер) и
   symlink в project dir (интерполяция `${VAR}` в `environment:` — без symlink
   явные ключи получили бы дефолты и перекрыли env_file).
5. LMS-миграции (`/migrate-lms`, `/migrate-lms-ugc`, `/migrate-lms-matching`,
   POST `?secret=CRON_SECRET_KEY`) применены на проде; runbook — в
   `docs/education.md`.

**⚠️ В ДОПОЛНЕНИЕ — находка: ДВА кластера PostgreSQL в одном volume.**
Именованный volume `pulse_postgres_data` содержит два независимых кластера:
- `_data/data/18/docker` — **боевой** (создан при восстановлении после wipe
  2026-09-11; полная история новостей с 2024-06, 52 юзера, LMS-таблицы,
  курс «Обучение по платформе PULSE»). Активен: боевой compose монтирует
  volume в `/var/lib/postgresql`, PGDATA=`/var/lib/postgresql/data/18/docker`.
- `_data/18/docker` — **спящий** (создан 2026-09-02 при миграции с Render;
  видел мастером postgres только пока контейнер крутился из конфига клона:
  mount `/var/lib/postgresql/data` + PGDATA=`/var/lib/postgresql/data/18/docker`).
  Снимок состояния на момент инцидента: 38 юзеров, 159k новостей, без LMS.

Эта двойственность — настоящая причина «пропажи» первого курса: пока контейнер
postgres работал из конфига клона (окно инцидента ~10:00–14:04 UTC), бэкенд
писал и читал СПЯЩИЙ кластер — отсюда «LMS-таблиц нет» (миграции сессии ТЗ-101
жили в боевом), «юзеров 38», свежие новости росли в никуда. После унификации
compose postgres вернулся к боевому кластеру — курс «вернулся».

**Слияние окна (сделано 2026-10-01):** новости за окно инцидента перенесены
из спящего кластера в боевой через временный контейнер
(`docker run ... -e PGDATA=/var/lib/postgresql/18/docker -p 5433`) +
staging-таблицы + `INSERT ... ON CONFLICT DO NOTHING` (дедуп по content_hash
поймал 318 дублей): **+461 новость, +285 news_tag_links**. Эмбеддинги для
них досчитает catch-up крон кластеризации. Спящий кластер НЕ удалён
(единственная копия состояния 02–11.09) — с ним ничего общего больше нет,
ни один compose его не поднимает.

### ⚠️ Инцидент 2026-10-04: Caddyfile вне git — статика фронта 404 + caddy reload не применяет конфиг

Третий инцидент того же класса, что 2026-09-15 и 2026-10-01: **боевой
конфиг вне git**. Правило ТЗ-100 `handle /media/* → backend:3001` когда-то
завезено руками на сервер и закоммичено не было. Оно теневит статику фронта
`public/media/` (`tile-reveal/life-*.jpg`, `hero-video-2.mp4`) → после
пересборки/перезапуска caddy эти URL стали отдавать 404 («битые» картинки
на главной). Отдельная находка: **`docker exec pulse-caddy caddy reload`
отвечал «config is unchanged» и НЕ применял правки** — конфиг реально
применяется только `docker restart pulse-caddy` (проверено через admin API
`localhost:2019/config`: после reload — старый конфиг, после restart — новый).

**Лечение и устранение класса инцидента (сделано 2026-10-04, commit 923503d):**
1. **Caddyfile унифицирован по образцу compose** — боевой конфиг закоммичен
   как `pulse-backend/deploy/Caddyfile` (полный: оба домена, /api, /media,
   исключения tile-reveal/hero-video, ТЗ-118-блок). Шапка файла фиксирует
   статус «единственный источник правды».
2. **`update-backend.sh` синхронизирует Caddyfile**: после `git pull`
   md5-сравнение `deploy/Caddyfile` с `/opt/pulse/Caddyfile`; при расхождении —
   бэкап `Caddyfile.bak-<дата>` + копирование + `docker restart pulse-caddy`
   (не `caddy reload`, см. находку выше; даунтайм ~2–3 с только при реальном
   изменении). Лог: `Caddyfile: unchanged` / `Caddyfile: updated, caddy restarted`.
3. **Правило: любые правки маршрутизации — только через git** (commit + push +
   деплой бэкенда). Ручной патч Caddyfile на сервере перезаписывается
   следующим деплоем. Фронт Caddyfile не меняет — синхронизация живёт
   только в backend-деплое.
4. Smoke после деплоя со статикой: `curl -sI https://pulse.inside-trade.ru/
   media/tile-reveal/life-1.jpg` → 200, `/media/hero-video-2.mp4` → 200,
   обложка курса `/media/courses/<uuid>.png` → 200 (бэкенд, mediaGuard).

### ⚠️ Инцидент 2026-09-15: сборка из git-клона уронила env бэкенда

При деплое ТЗ-104 сборка была запущена из `/opt/pulse/pulse` (`docker compose
up -d --build backend`) вместо `/opt/pulse`. Оба каталога дают проекту имя
`pulse`, поэтому compose из клона пересоздал **боевые** контейнеры своим
упрощённым конфигом — без `CRON_SECRET_KEY` и остальных секретов. Бэкенд
ушёл в crash-loop (`Error: CRON_SECRET_KEY environment variable is required`).
Данные postgres не пострадали (volume не тронут, пересоздание контейнера
данные сохраняет), но сам контейнер postgres тоже был пересоздан чужим
конфигом (mount/PGDATA совпали, кластер поднялся штатно).

**Лечение:** пересборка строго из `/opt/pulse` (штатный compose + `.env`) —
контейнер поднялся с полным env.

**Правила, добавленные после инцидента:**
1. Золотое правило: `docker compose` на проде — только из `/opt/pulse`
   (закреплено в «Операции» и в шаге 2 процедуры обновления).
2. Канонические скрипты `/opt/pulse/update-backend.sh` /
   `/opt/pulse/update-frontend.sh` — оба тянут код из клона, но собирают
   из `/opt/pulse`. `update-frontend.sh` — symlink на
   `/opt/pulse/pulse/scripts/deploy/update-frontend.sh`; править только в git
   (как `docker-compose.yml` и `Caddyfile`).
3. Длинные команды (сборка, дамп) — через `nohup ... &` + контроль короткими
   вызовами: SSH-соединение с сервером нестабильно (Connection reset by peer).

### ТЗ-92 (2026-09-12): реалтайм-кластеризация — фактическое состояние

- Фиче-флаг `CLUSTERING_ENABLED` (env backend'а, в `.env` сервера = true;
  дефолт в compose `false` — мгновенный откат без деплоя).
- **Задача 1** — хук в `newsProcessor.ts` после `populateNewsTagLinksBatch`:
  fire-and-forget `embedAndClusterBatch(chunk)`, не блокирует чанк.
- **Задача 2** — `src/services/clustering.ts`: embed (формат ТЗ-91) → top-10
  по HNSW в окне 48 ч → **числовое вето до зон** (значимые числа: длина ≥ 2,
  годы исключены; сводки ПВО разных дней sim до 0.944 — без вето авто-склейка
  слипала бы разные дни) → рубрик-чёрный список → трёхзонная логика
  (T1=0.80 авто-склейка / T2=0.55 LLM-верификатор, пороги откалиброваны
  ТЗ-91, в `src/config/clustering.ts`) → приклеивание транзакцией с
  блокировкой строки-кандидата; окно жизни кластера 36 ч.
- **Задача 3** — `src/services/clusterVerifier.ts` + промпт по Методологии
  §9.4 (ключ `same_fact`); парсинг по explicit keys, fail-closed (§9.3);
  суточный лимит 2000 вызовов; каждый вызов логируется (аудит качества).
- **Задача 4** — `startClusteringCron` (cron.ts, под флагом): catch-up
  `*/15` — до 200 новостей с `embedding IS NULL` за 7 суток.
- **Задача 5** — `src/services/storyGrouper.ts`: ежечасно, кандидаты
  size ≥ 8 или жизнь > 24 ч без story_id; батч-LLM назначает существующий
  или новый сюжет; миграция `news_embeddings_v2.sql` (stories + clusters.story_id).
- **Задача 6** — API в `marketPublic.ts`: `GET /api/market/cascades?window=`
  (TTL 60 с), `GET /api/market/cascade-chart?cluster_id=` (TTL 15 мин,
  свечи по тегам кластера + метки новостей), `GET /api/market/stories`
  (TTL 15 мин). Инструменты свечей переиспользуют `buildInstrumentsForTags`
  (общий хелпер с news-chart, логика без изменений).
- Юнит-тест: `src/tests/clusteringVeto.test.ts` (15 кейсов вето/рубрик).
  ⚠️ Заменён ТЗ-95: jest-раннера в репо нет, файл не запускался → удалён,
  покрытие перенесено в `scripts/clustering-veto-verify.js`
  (`npm run verify:clusteringVeto`, 15 проверок, без БД; функции вынесены
  в `src/services/clusteringRules.ts`).
- **ТЗ-95 (2026-09-13, коммит c5e47cf) — доработки по ревью:**
  1. Advisory-xact-лок `hashtextextended('cluster:' || news_id, 42)` на всю
     обработку новости (гонка NewsProcessor ↔ catch-up cron → skip с логом);
     идемпотентный size (INSERT … ON CONFLICT DO NOTHING первым, UPDATE
     clusters только при rowCount=1); fail-loud вместо молчаливого пропуска
     при pool === null. Проверено гоночным тестом на прод-БД (синтетическая
     пара, cleanup после): два параллельных вызова → 1 кластер, size=2,
     items=2, второй вызов отскочил advisory-локом.
  2. verdict обновляется только при ранге не ниже текущего (не деградирует
     против max_sim). Бэкап перед деплоем: `backup-2026-09-13-pre-tz95.sql.gz`.
  3. Верификатор: {{SUMMARY_B_BLOCK}} — summary кандидата в промпте.
- **ТЗ-97 (2026-09-13, backend a93141d, frontend 3af7f7a) — многодневный
  график каскада + сверка size:**
  1. `getIntraday5minRange(ticker, exchange, startDate, endDate)` в
     `finamMarketAdapter.ts` (один диапазонный fetchBars M5, кэш
     `m5r_` + TTL_INTRADAY_PAST_MS / TTL_EMPTY_MS) + проброс в
     `marketRouter.ts`. `/cascade-chart`: пост-обработка после
     buildInstrumentsForTags — d0=instrument.date, d1=last_seen_at в тз
     инструмента, крышка CASCADE_CHART_MAX_RANGE_DAYS=14 (truncated),
     пустой диапазон → range_fallback (однодневный payload). Новые поля:
     dates / covered_until / truncated. `buildInstrumentsForTags` и
     `/news-chart` не тронуты.
  2. Фронт: подписи границ дней (DD.MM) у markLine, клиппинг маркеров
     [первая свеча−30мин; covered_until+30мин] + чип «+N вне графика»,
     группировка маркеров-дублей на одной свече (символ с числом,
     тултип-список). Тесты vitest 41/41 (4 новых).
  3. **Сверка `clusters.size` (разовый дата-фикс, прод=тест — одна БД):**
     до: `count(size <> items)` = **285** →
     `UPDATE clusters SET size = cnt FROM (per-cluster count)…` →
     **UPDATE 285** → после: **0**. Кластер-пример
     a17f5bd1 (Песков/Уиткофф): size 35 → 21 (21 строка cluster_items).
     Новые кластеры после ТЗ-95 считаются корректно (идемпотентный
     INSERT-first), миграции не нужны.
  4. Проверка после деплоя (VPS): `/cascade-chart?cluster_id=a17f5bd1-…`
     — 419 свечей 05–07.09, times[0]=2026-09-05T06:55Z,
     covered_until=2026-09-07T20:45Z, dates=[05,06,07], truncated=false.
     Регрессия `/news-chart`: будни — однодневный payload без новых полей;
     выходная новость — сдвиг prefer-previous-session как раньше.
- **Исторический проход (2026-09-13, коммиты 82c5842 → c41c694)** —
  задним числом по всем новостям с вектором и `cluster_id IS NULL`
  (realtime охватывает только 7 суток). Runbook:
  ```bash
  # перед запуском — дамп!
  docker exec pulse-postgres pg_dump -U pulse_user -d pulse | gzip > /opt/pulse/backup-$(date +%F).sql.gz
  # запуск (фон, лог):
  nohup docker exec pulse-backend npx ts-node --transpile-only \
    src/scripts/backfillClusters.ts > /opt/pulse/logs/backfill_clusters.log 2>&1 &
  # контроль:
  docker exec pulse-backend sh -c "pgrep -f 'backfill[C]lusters' || echo DEAD"
  docker exec pulse-postgres psql -U pulse_user -d pulse -tAc \
    "SELECT count(*) FROM news WHERE embedding IS NOT NULL AND cluster_id IS NULL"
  ```
  Идемпотентен (фильтр `cluster_id IS NULL`), батчи по 200, обход от свежих
  к старым. Серая зона упирается в суточный лимит LLM-верификатора
  (2000/сутки) — повторные прогоны на следующие дни; исчерпание лимита =
  fail-closed, остаток одиночками. Наблюдение: cron */30 проверяет процесс
  и перезапускает при падении (watchdog-лог /opt/pulse/logs/backfill_clusters.log).
- **Состояние инфраструктуры 2026-09-13:** HNSW-индекс перестроен после
  wipe 11.09 (`CREATE INDEX CONCURRENTLY`, ~33 мин, замечание
  «graph no longer fits into maintenance_work_mem» — не ошибка, только
  замедление; warm top-10 = 4 мс). Дамп перед проходом:
  `backup-2026-09-13.sql.gz` (338 МБ, gzip-проверка пройдена).

### ТЗ-115 (2026-09-15): Темы — HDBSCAN-кластеризация эмбеддингов — фактическое состояние

Третий уровень пирамиды (ТЕМА недели–месяцы → СЮЖЕТ → КАСКАД), методология §6.2.
**Темы живут ТОЛЬКО на VPS-проде** — на Render таблиц нет, ручки отвечают
`404 {"error":"topics_disabled"}`, вкладка скрыта флагом сборки.

- **Миграция:** `src/migrations/topics_v1.sql` (таблицы `topic_runs`, `topics`,
  `topic_items`) применена вручную на VPS 2026-09-15. На Render-БД НЕ применять.
- **Сервис `topics-worker`** (5-й в compose, Python-sidecar): one-shot через
  `docker compose --profile worker run --rm topics-worker` — в обычный
  `compose up -d` не входит (profile). Хостовый cron VPS:
  `40 3 * * * cd /opt/pulse && docker compose --profile worker run --rm topics-worker`
  (03:40 МСК, после heatmap-крона 00:05). `mem_limit: 2g`, `restart: "no"`.
  Параметры env: `TOPICS_WINDOW_DAYS` (14), `TOPICS_MIN_CLUSTER_SIZE` (8),
  `TOPICS_MIN_SAMPLES` (3), `TOPICS_PCA_DIMS` (50), `TOPICS_JACCARD_THRESHOLD` (0.3),
  `TOPICS_CLUSTER_SELECTION_METHOD` (`leaf`; EOM бистабилен — плотные мосты
  схлопывали 96% новостей в мега-кластер, баг 2026-09-18).
  Падение воркера сайт не затрагивает: в `topic_runs` строка `error`, UI показывает
  прошлый прогон, следующая попытка — следующую ночь.
- **Нейминг:** Node-cron `topics-naming` (04:10 МСК) под флагом
  `TOPICS_ENABLED=true` в `/opt/pulse/.env` (на Render переменной нет — крон не
  регистрируется). LLM ≤1 вызов на новую тему в сутки (сматченные через Jaccard
  наследуют имя бесплатно).
- **API:** `GET /api/market/topics` (последний done-прогон) и
  `GET /api/market/topic?id=<uuid>` (деталка), кэш TTL 15 мин.
- **Документация:** полное описание пайплайна, таблиц, API, флагов и
  инцидентов — `docs/topics.md` в этом репозитории.
- **Фронт:** вкладка «Темы» (позиция 3: Каскады → Сюжеты → Темы) только в
  VPS-сборке с `VITE_TOPICS_ENABLED=true`; на Render Static Site флаг не
  проставлен — вкладки нет, `?tab=topics` откатывается на «Каскады».
  ⚠️ Флаги затрагивают ТОЛЬКО «Темы»: вкладки «Каскады»/«Сюжеты» и их API
  (`/api/clusters*`, `/api/stories`) от env не зависят — работают всегда и
  везде. Второй флаг страницы, `VITE_CASCADE_EXPAND` (ТЗ-101), по умолчанию
  включён (выключается явным `'false'`).

### ТЗ-185/186 (2026-10-19): ночная аналитика каскадов — фактическое состояние

Две ночные LLM/срезовые джобы поверх пайплайна каскадов (детали —
`docs/cascades.md`):

- **Аналитика виральности (ТЗ-185, backend `393d03b`, frontend `c85906d`):**
  `src/services/viralityAnalytics.ts`, таблица `virality_reports`
  (миграция `src/migrations/virality_reports_v1.sql` — **применять вручную
  через psql**, как `news_embeddings_v1.sql`). Cron `startViralityCron`
  ежедневно **05:30 МСК** (после topics-нейминга 04:10, до source stats 05:40;
  лок `acquireCronLock('virality-analytics')`). Три скоупа — `cascades_24h`,
  `stories_7d`, `topics` (на Render без `TOPICS_ENABLED` мягко пропускается).
  API: `GET /api/market/virality` — публичный, read-only, кэш 15 мин.
  **Таблица нужна и на VPS, и на Render** (скоупы каскадов/сюжетов работают
  на обеих сборках).
- **Динамика эффективности источников (ТЗ-186, backend `5b58368` + fix
  `521adfa`, frontend `61dd031`):** `src/services/sourceStatsDaily.ts`, таблица
  `source_stats_daily` (миграция `src/migrations/source_stats_daily_v1.sql` —
  **вручную через psql**). Cron `startSourceStatsCron` ежедневно **05:40 МСК**
  (после виральности 05:30, до MCP-крона 06:20; лок
  `acquireCronLock('source-stats-daily')`). LLM нет, фиче-флагов нет.
  API: `GET /api/market/source-stats?days=30` — публичный, read-only,
  кэш 15 мин.
- **Фронт:** новые вкладки страницы `/cascades` (без флагов сборки, работают
  и на Render): «Аналитика» — строго между «Темы» и «Граф»; «Динамика» —
  строго между «Ресерч» и «Методология»; в ресерч-таблице — колонка
  «Тренд 30д» (скрывается, пока срезов < 7 или API не отвечает).
- **Caddy (ТЗ-187, backend `c2b4c86`):** wildcard `handle /mcp*` в
  `deploy/Caddyfile` заменён на `@mcp path /mcp /mcp/*` + `handle @mcp` —
  `handle` не принимает список путей даже в Caddy 2.11.4 (матчинг через
  named matcher); точный матч не перехватывает будущие SPA-маршруты вида
  `/mcp-…`. Деплой — обычный (`update-backend.sh` сам синхронизирует
  Caddyfile).

### Операции

```bash
ssh root@217.114.7.184
cd /opt/pulse

docker compose ps                              # статус основных сервисов
docker compose --profile av --profile worker ps  # + clamav и topics-worker
docker logs pulse-backend --tail 100 -f        # логи
docker compose restart backend                 # рестарт

# Проверка моунта dist у backend (ТЗ-164):
docker inspect pulse-backend --format '{{range .Mounts}}{{.Source}} -> {{.Destination}}{{"\n"}}{{end}}' | grep frontend/dist

# Ручная SEO-пересборка (live-verification после фронтового деплоя):
docker exec pulse-backend node -e "require('/app/dist/services/education/seoRebuild.js').rebuildEducationSeoNow().then(r => console.log(JSON.stringify(r, null, 2))).catch(e => { console.error(e); process.exit(1); })"
```

> **Compose — один файл (с 2026-10-01):** `/opt/pulse/docker-compose.yml` —
> symlink на закоммиченный конфиг в git-клоне, поэтому `docker compose` из
> `/opt/pulse` и из `/opt/pulse/pulse` использует один и тот же конфиг.
> Историческая справка (инциденты 2026-09-15 и 2026-10-01): раньше файлы
> различались, и пересоздание контейнера из «не того» каталога молча теряло
> переменные (`CRON_SECRET_KEY`, `ENCRYPTION_KEY`, Firebase и пр.) → crash-loop.
> Канонические скрипты обновления на сервере (оба — symlinks на git):
> `/opt/pulse/update-backend.sh` → `scripts/deploy/update-backend.sh`,
> `/opt/pulse/update-frontend.sh` → `scripts/deploy/update-frontend.sh`.
>
> **Оба скрипта включают автоматические проверки (§4):**
> - Pre-build: пропуск пересборки только при совпадении HEAD с артефактом
>   (backend — label `git_commit` в образе, frontend — `dist/.built-commit`;
>   инцидент 2026-12-07: pull прошёл, сборка умерла, «0 коммитов позади»
>   оставлял прод на старом контейнере)
> - Pre-build (backend): авто-бэкап БД при изменениях schema.sql/migrations
>   (`/opt/pulse/backup-pre-deploy-*.sql.gz`, ротация — 2 последних, с 2026-12-10)
> - Post-deploy: `/api/health`, SEO dist mount, DB signature, `/media` static
> - Post-deploy (frontend): chunk hash, API URL check
>
> ⚠️ `update-frontend.sh` после копирования dist пересоздаёт `pulse-backend`
> (`docker compose up -d --force-recreate --no-deps backend`), потому что бэкенд
> bind-mountит `/opt/pulse/frontend/dist` для SEO-пересборки (ТЗ-164) и может
> увидеть старый inode каталога.

> **Автоподъём после ребута хоста (проверено 2026-10-10):** политики
> `restart: unless-stopped` у postgres/backend/embeddings/caddy уже в compose
> (`topics-worker` — пакетный воркер, `restart: "no"` осознанно). Системный
> уровень: `systemctl is-enabled docker` → **enabled** — Docker стартует при
> загрузке хоста и сам поднимает контейнеры, стек оживает без ручного
> `docker compose up` (~1–2 мин). Проверка фактического политик:
> `docker inspect -f '{{.Name}} {{.HostConfig.RestartPolicy.Name}}' $(docker ps -aq)`.
>
> ⚠️ **Питфолл `restart: unless-stopped`:** Docker поднимает **старые**
> определения контейнеров, а не актуальный compose. После любой правки compose,
> ручного изменения Caddyfile/`.env` или ребута хоста обязательно:
> `cd /opt/pulse && docker compose up -d`. Иначе контейнер продолжит работать
> с устаревшими моунтами/env (как случилось 2026-12-04: backend не видел dist
> после фронтового деплоя, SEO-пересборка падала с «SEO-шелл не найден»).
> После `up -d` сверить моунты: `docker inspect pulse-backend --format '{{range .Mounts}}{{.Source}} -> {{.Destination}}{{"\n"}}{{end}}'`.
>
> Правило, остающееся в силе: **правки compose на сервере — только через git**
> (коммит + push + pull), ручные патчи запрещены. То же с 2026-10-04 для
> **Caddyfile** (`deploy/Caddyfile` в репозитории): update-backend.sh сам
> синхронизирует его с `/opt/pulse/Caddyfile` и перезапускает caddy.
> ⚠️ `caddy reload` внутри контейнера конфиг НЕ применяет (молча «unchanged») —
> только `docker restart pulse-caddy` (инцидент 2026-10-04).

⚠️ **ЗАПРЕЩЕНО на проде:** `docker compose down -v`, `docker volume rm`,
`docker compose up -V` — удаляют данные postgres/TEI (инцидент 2026-09-11,
восстановление из бэкапа + ~30 ч пересчёта эмбеддингов). Перед любыми
операциями с volumes делать дамп:
`docker exec pulse-postgres pg_dump -U pulse_user -d pulse | gzip > /opt/pulse/backup-$(date +%F).sql.gz`

### Расследование boot-штормов (ТЗ-290, 2026-12-26)

Инцидент 26.12: после каждого рестарта бэкенда login/лента лежали 15–28 минут
(все фоновые контуры просыпались одновременно → пул выжат, CPU 100%). ТЗ-290
ввёл наблюдаемость и развод первых тиков; инструменты расследования:

**Маркеры в логе контейнера** (`docker logs pulse-backend | grep -E '\[Boot|\[BootGrace|\[BootReport]'`):
- `[Boot] listen` / `[Boot] migrations done` — длительности фаз старта;
- `[Boot] quiet window start/end` — тихое окно (BOOT_QUIET_MIN, default 10 мин):
  HTTP живёт сразу, первые тики тяжёлых контуров перенесены за окно;
- `[Boot] first tick <контур> at +Tmin` — фактическое время первого тика каждого
  контура (warm-пересчёты, фабрика тегов, NSM, NewsProcessor, FactCheck, …);
- `[BootGrace] active (<контур>)` — контур тикает в boot-grace (BOOT_GRACE_MIN,
  default 20 мин) и работает щадяще (батчи вдвое меньше, паузы между чанками);
- `[BootReport]` — разовый отчёт через ~25 мин после старта: длительности фаз,
  max RSS (VmHWM) и счётчики пулов web/bg (waiting/acquireTimeouts — см. ТЗ-289).

**Дефект длинных таймеров окружения (27.12).** Факт, подтверждённый на проде:
в этом контейнере `setTimeout` с задержкой > 600 000 мс (10 мин) НЕ срабатывает,
≤10 мин — работает штатно. Погибло: afterBootQuiet +12/15/16/+25 мин, BootReport
(25 мин), reschedule node-cron каждые 10 мин (ровно 600 с), все почасовые/
суточные/недельные расписания (digest, weekly-report, clustering */15,
portfolio sync */15, GlobalSummary */6ч). Короткие (≤10 мин) setTimeout и
повторяющиеся короткие setInterval живы. Root cause — окружение Node, не код,
не закрыт. До починки окружения действует закон: **НОВЫЕ setTimeout с delay
> 9 мин запрещены** — использовать `scheduleCronOnDispatcher` / `afterBootQuiet`.

Что сделано (ТЗ-290.5): ВСЕ `cron.schedule(...)` мигрированы на
`scheduleCronOnDispatcher(expr, fn, {timezone, name, isShuttingDown})` — единый
диспетчер `setInterval(BOOT_DISPATCH_TICK_MS, default 30 с)` + реестр задач +
мини-cron-матчер (5 полей: `*`, `*/n`, `n`, `n,m`, `a-b`, `a-b/n`). afterBootQuiet,
scheduleBootReport (включая алерт acquireTimeouts админам) и маркеры тихого окна
живут в том же реестре (не setTimeout). Короткие setTimeout ≤9 мин и короткие
setInterval допустимы. Реализация: `src/services/bootSchedule.ts`.

**CPU-профиль boot-окна** (флаг выключен по умолчанию):
1. В `/opt/pulse/.env` добавить `BOOT_CPU_PROF_ENABLED=1`.
2. Применить без пересборки (NODE_OPTIONS собирается compose-интерполяцией
   `${BOOT_CPU_PROF_ENABLED:+...}`): `cd /opt/pulse && docker compose up -d --force-recreate backend`.
   Профайл включается `BOOT_CPU_PROF_ENABLED=1`, НЕ `BOOT_CPU_PROF=false`: для
   интерполяции `${VAR:+...}` любое непустое значение (включая 'false') —
   включение. `BOOT_CPU_PROF` (без ENABLED) — отдельный boolean приложения
   (ротация .cpuprofile в index.ts), на NODE_OPTIONS не влияет.
3. Через ~25 мин после старта забрать файл: `.cpuprofile` лежит в volume
   `/opt/pulse/data/prof` (на хосте тот же путь); ротация держит 3 последних.
   Забрать: `.kimi/vps-scp.exp` не умеет с сервера → на сервере
   `cp /opt/pulse/data/prof/*.cpuprofile /opt/pulse/` и scp оттуда.
4. Открыть: https://www.speedscope.app (drag&drop) или `chrome://tracing`
   (загрузить как JSON — формат совместим).
5. После расследования УБРАТЬ переменную из .env (значение `=false` НЕ выключит
   профайл — непустое = включено) и снова `up -d --force-recreate backend`.

### Админ-таба «Система» (ТЗ-292, выкатана 2026-12-27)

Единый экран системных метрик (админка → «Система», автообновление 10 с):
- **Карточки**: uptime, RSS, heap, event loop lag, boot-статус (quiet/grace/normal), acquireTimeouts web/bg.
- **Пулы БД** (ТЗ-289): занятость web/bg, idle/waiting; жёлтый при waiting>0, красный бейдж при acquireTimeouts>0.
- **PG-активность**: counts по application_name/state.
- **Таймеры** (ТЗ-290.5): реестр диспетчера — имя, тип (once/recur), dueAt/cron-expr, lastFiredAt, fireCount; мёртвые расписания красным (recur: fireCount=0 и >3×периода; once: dueAt в прошлом и pending), живые зелёным. Регрессионный датчик класса «длинные таймеры мертвы» — проверять первым при «новости не приходят».
- **Графики** (recharts): web/bg waiting, RSS, heap — история 30 мин (ring buffer в памяти).

Backend: `GET /api/admin/system/snapshot` (снапшот всех провайдеров, кэш 5 с, сбор
в runInBg — не ест web-пул) и `GET /api/admin/system/series?points=N` (≤60 точек).
Реестр провайдеров `src/services/systemMetrics.ts` — новая метрика = одна регистрация
`registerMetricProvider` + карточка в `SystemTab.tsx`.

### Обновление версии (процедура v2, проверена 2026-09-10)

> ⚠️ В отличие от Render, push в `main` **сам VPS не обновляет** — выкатка только вручную
> по этой процедуре. Push обновляет лишь Render-контур (и git-клон на VPS при `git pull`).
>
> Локальные грабли, которые эта версия процедуры закрывает (все пойманы на практике):
> - **ДОСТУП 27.12: только SSH-ключ** (`ssh pulse-vps` / `-i ~/.ssh/pulse_vps_key`) —
>   `sshpass` и пароль больше НЕ работают (`passwordauthentication no`);
> - в `.vps-credentials` значение `VPS_PASSWORD` в кавычках — хелперы их снимают,
>   ручной парсинг «как есть» даёт Permission denied (актуально лишь для консоли хостера);
> - `scp` сохраняет **basename** локального файла — имя архива на сервере = локальному,
>   поэтому имя фиксируем `dist.tar.gz` и никуда его не «переименовываем»;
> - `tar` из macOS пишет xattr-заголовки (`LIBARCHIVE.xattr…` warnings на сервере) —
>   безвредно, но лечится `COPYFILE_DISABLE=1`;
> - backend мог уже быть актуален — сначала проверка `git log HEAD..origin/main`,
>   пустая = пересборка НЕ нужна (экономия 5–10 мин на 1 vCPU).

#### 0. Доступ с локальной машины (macOS)

В корне рабочей директории лежат хелперы (локально, НЕ в git):

```bash
.kimi/vps-ssh.exp "<одна shell-команда для сервера>"   # пароль берёт из .vps-credentials
.kimi/vps-scp.exp <local-file> <remote-path>           # то же для копирования
```

Оба парсят `VPS_HOST` / `VPS_USER` / `VPS_PASSWORD` из `.vps-credentials`
(обрамляющие кавычки снимаются), пароль в вывод и history не попадает.
Проверка доступа: `.kimi/vps-ssh.exp "hostname && docker compose -f /opt/pulse/docker-compose.yml ps"`.

#### 1. Бэкап БД — обязательно перед любыми изменениями

```bash
.kimi/vps-ssh.exp "docker exec pulse-postgres pg_dump -U pulse_user pulse | gzip > /opt/pulse/backup-\$(date +%F).sql.gz && ls -la /opt/pulse/backup-*.sql.gz | tail -1"
```

> Ночные автобэкапы (`/opt/pulse/backups/nightly-*.sql.gz`, см. раздел
> «ТЗ-91 → фактическое состояние») существуют, но могут быть до 24 ч
> старше — перед рискованными операциями (миграции, правки volumes/compose,
> слияние кластеров) ручной дамп обязателен. Восстановление из любого
> plain-SQL дампа — §«Восстановление БД из бэкапа» ниже.

#### 2. Backend — только если есть новые коммиты

> Compose единый (symlink), сборку можно запускать из `/opt/pulse` или клона —
> конфиг одинаковый. Канонический вариант одной командой: `/opt/pulse/update-backend.sh`.
> Скрипт после `git pull` **сам синхронизирует Caddyfile** (md5 → бэкап →
> `docker restart pulse-caddy` при изменении) — ручные правки Caddyfile
> на сервере не нужны и будут перезаписаны (инцидент 2026-10-04).
> Если бэкенд после пересборки в статусе `Restarting` — смотреть
> `docker logs pulse-backend --tail 30`; падение с `... environment variable
> is required` = потерян env (см. инцидент 2026-10-01: env_file + symlink .env).

```bash
# Проверка отставания (fetch + сколько коммитов позади):
.kimi/vps-ssh.exp "cd /opt/pulse/pulse && git fetch origin && git status -sb && git log --oneline HEAD..origin/main | head -20"

# Если список пуст — backend актуален, ШАГИ 3–4 ПРОПУСТИТЬ.
# Иначе (~5-10 мин на 1 vCPU). Сборку запускаем через nohup: SSH-соединение
# с сервером периодически обрывается (Connection reset by peer) — без nohup
# обрыв убьёт процесс сборки посередине.
.kimi/vps-ssh.exp "cd /opt/pulse/pulse && git pull"
.kimi/vps-ssh.exp "cd /opt/pulse && nohup docker compose up -d --build backend > /tmp/build.log 2>&1 &"
# ждать ~2 мин, затем контроль:
.kimi/vps-ssh.exp "tail -5 /tmp/build.log; docker ps --format '{{.Names}} {{.Status}}'"
.kimi/vps-ssh.exp "docker logs pulse-backend --tail 30"   # старт и миграции без ошибок
```

> ⚠️ Ручная цепочка `git pull` + `docker compose up` выше **не синхронизирует
> Caddyfile** — это делает только `update-backend.sh`. Если в коммитах было
> изменение `deploy/Caddyfile`, запускайте канонический скрипт (или повторите
> его Caddyfile-блок руками: md5 → cp с бэкапом → `docker restart pulse-caddy`).

> После выкатки с миграциями (новые таблицы) проверить, что они применены:
> миграции LMS — вручную `POST /migrate-lms{,-ugc,-matching,-lesson-idempotency,-todo,-expansions}?secret=CRON_SECRET_KEY`
> из контейнера (`docker exec pulse-backend node -e "fetch(...)“`),
> см. `docs/education.md`; остальные накатываются при boot из schema.sql.
>
> ⚠️ Статус на 2026-10-10: миграция `lms_v6_lesson_idempotency.sql`
> (ТЗ-157, частичный уникальный индекс `course_lessons_idem_key` против дублей
> уроков) применена на проде через `/migrate-lms-lesson-idempotency`. Миграция
> `users_username_lower_unique_idx` (уникальность username, ТЗ-157) НЕ применена:
> в БД есть дубли username (test ×11, max ×2, …). Порядок: владелец чистит дубли
> вручную → перезапуск backend-контейнера (миграция доезжает при boot).

#### 3. Frontend — собирается НЕ на сервере (1 ГБ RAM не тянет сборку)

> **Канонический путь:** запустить на сервере `/opt/pulse/update-frontend.sh`
> (источник правды — `scripts/deploy/update-frontend.sh` в git). Он сам клонирует
> `pulse-frontend`, собирает в контейнере `node:20`, копирует `dist` и пересоздаёт
> `pulse-backend` для актуализации bind-mount'а ТЗ-164. Ручные шаги ниже — для
> понимания/отладки.

```bash
cd pulse-frontend
# 3.1. (устарело ~2026-10) Патч API URL больше НЕ нужен: VPS-домен
# захардкожен в git (src/lib/api.ts, DownloadPage.tsx). Проверка:
grep -rn "pulse.inside-trade.ru/api" src/   # > 0, onrender-адресов нет
# (.env.production уже содержит VITE_FRONTEND_URL=https://pulse.inside-trade.ru
#  и VITE_TOPICS_ENABLED=true — проверить)

# 3.2. Собрать и упаковать (COPYFILE_DISABLE убирает macOS-xattr из tar).
# VITE_TOPICS_ENABLED=true уже задан в .env.production; при сборке вне репо
# передайте явно, чтобы вкладка «Темы» не пропала (ТЗ-115).
npm run build && COPYFILE_DISABLE=1 tar czf dist.tar.gz -C dist .

# 3.3. (устарело) Откат патча больше не нужен — патча нет, рабочее дерево чисто:
git status --short   # должно быть пусто (только dist/ и dist.tar.gz — игнорируются)

# 3.4. Залить (scp сохранит имя dist.tar.gz):
.kimi/vps-scp.exp dist.tar.gz /opt/pulse/
rm dist.tar.gz

# 3.5. Распаковать на сервере (именно /* — НЕ удалять сам каталог, bind-mount caddy/backend):
.kimi/vps-ssh.exp "rm -rf /opt/pulse/frontend/dist/* && tar xzf /opt/pulse/dist.tar.gz -C /opt/pulse/frontend/dist && rm /opt/pulse/dist.tar.gz && du -sh /opt/pulse/frontend/dist"
# ⚠️ ТЗ-164: backend тоже bind-mountит /opt/pulse/frontend/dist для SEO-пересборки.
# Если каталог dist пересоздавался — bind-mount теряет inode у обоих контейнеров.
# Лечение: пересоздать и backend, и caddy:
#   cd /opt/pulse && docker compose up -d --force-recreate --no-deps backend caddy
# Канонический /opt/pulse/update-frontend.sh делает это сам после rsync.
```

#### 4. Проверка после выкатки (с локальной машины)

```bash
# 4.1. Прод отдаёт свежий билд — хэш главного чанка совпал с локальным dist:
LOCAL=$(grep -o 'assets/index-[^"]*\.js' dist/index.html | head -1)
REMOTE=$(curl -s https://pulse.inside-trade.ru/ | grep -o 'assets/index-[^"]*\.js' | head -1)
[ "$LOCAL" = "$REMOTE" ] && echo OK || echo "MISMATCH — на проде старый билд"

# 4.2. В JS зашит VPS-домен, onrender отсутствует:
curl -s "https://pulse.inside-trade.ru/$REMOTE" | grep -c "pulse.inside-trade.ru/api"   # > 0
curl -s "https://pulse.inside-trade.ru/$REMOTE" | grep -c "pulse-api-bsov.onrender.com" # 0

# 4.3. Backend жив через caddy:
curl -s https://pulse.inside-trade.ru/api/health   # {"ok":true,...}

# 4.3.0 Readiness-гейт (ТЗ-290): update-backend.sh после /api/health сам гоняет
# login-probe + feed-probe (POST /api/auth/login с probe-учёткой, затем
# GET /api/news/feed?limit=1 с токеном; оба 200). До 20 попыток × 15с с
# прогресс-выводом каждые 30с, глобальный таймаут 8 мин. FAIL → логи
# контейнера (--tail 50) + exit 1: деплой признаётся НЕ готовым, а не
# «молча повисает» (инцидент 26.12). Учётка probe: LOGIN_PROBE_EMAIL /
# LOGIN_PROBE_PASSWORD в /opt/pulse/.env (та же, что у incident-watch.sh;
# в БД registration_source='monitoring-probe' — исключена из админ-алертов;
# каждая успешная попытка пишет user_logins/activity_log, поэтому backoff
# строгий). Fallback-имена — READINESS_PROBE_LOGIN / READINESS_PROBE_PASSWORD.
# Env не задан → warn + skip (обратная совместимость).
# ⚠️ БЕЗОПАСНОСТЬ (27.12): probe-учётка обходит authLimiter (байпас по email —
# иначе гейт трипит 429 и дедит бакет с incident-watch). Это значит, что
# лимитер БОЛЬШЕ НЕ защищает именно эту учётку от брутфорса: пароль
# LOGIN_PROBE_PASSWORD обязан быть длинным (≥20 символов, случайный) и
# НЕ использоваться нигде больше. Учётка без привилегий (monitoring-probe,
# исключена из алертов), компрометация даёт только возможность читать ленту
# от технического юзера — но пароль всё равно держим строгим. Ротация:
# сгенерировать новый, обновить хэш в users и /opt/pulse/.env одним махом.

# 4.3.1 SEO-пересборка курсов видит dist (ТЗ-164):
# backend-контейнер должен видеть /opt/pulse/frontend/dist/index.html;
# если нет — пересоздать backend: docker compose up -d --force-recreate --no-deps backend
docker exec pulse-backend ls /opt/pulse/frontend/dist/index.html >/dev/null && echo OK || echo "BACKEND MOUNT BROKEN"

# 4.3.2 Статика /media не разбита (обе ветки: файл-сервер dist и бэкенд mediaGuard):
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' \
  https://pulse.inside-trade.ru/media/tile-reveal/life-1.jpg      # 200 image/jpeg
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' \
  https://pulse.inside-trade.ru/media/hero-video-2.mp4            # 200 video/mp4
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' \
  https://pulse.inside-trade.ru/media/courses/<uuid-обложки>.png  # 200 image/* (из /api/education/courses)

# 4.4. Сигнатура данных БД (инцидент 2026-10-01 — «не тот» кластер PG):
curl -s https://pulse.inside-trade.ru/health | python3 -m json.tool | grep -A4 '"db"'
#    Эталон порядка: news ~190k, users ~50, courses ~3.
#    Резкое падение (напр. news <160k или courses=0 на проде с курсами)
#    = бэкенд подключился НЕ к боевому кластеру. НЕ продолжать работу,
#    смотреть docker-compose.yml: mount postgres_data + PGDATA.
#    Тот же показатель логируется при старте: docker logs pulse-backend | grep 'data signature'
```

### Восстановление БД из бэкапа

Бэкапы — plain-SQL дампы: `/opt/pulse/backup-*.sql.gz`. Восстановление = 2-3 минуты простоя.

```bash
cd /opt/pulse

# 1. Остановить бэкенд (чтобы не писал в базу во время восстановления)
docker compose stop backend

# 2. Пересоздать базу (чистая, пустая)
docker exec pulse-postgres psql -U pulse_user -d postgres \
  -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='pulse' AND pid <> pg_backend_pid();"
docker exec pulse-postgres dropdb -U pulse_user pulse
docker exec pulse-postgres createdb -U pulse_user -O pulse_user pulse

# 3. Залить дамп (укажите нужный файл)
zcat backup-2026-09-05.sql.gz | docker exec -i pulse-postgres psql -U pulse_user -d pulse -q

# 4. Контроль: таблицы и счётчики на месте?
docker exec pulse-postgres psql -U pulse_user -d pulse \
  -tc "select count(*) from information_schema.tables where table_schema='public';
       select count(*) from news; select count(*) from users;"

# 5. Запустить бэкенд (схема применится идемпотентно поверх дампа)
docker compose start backend
docker logs pulse-backend --tail 20
```

⚠️ Восстанавливать только в пересозданную (пустую) базу — заливка дампа
поверх живой базы даст конфликты `duplicate key` / `already exists`.

### Откат версии

Если обновление сломало прод:

```bash
# 1. Найти последний рабочий коммит
cd /opt/pulse/pulse && git log --oneline -10

# 2. Откатить код (пример: на один коммит назад)
git reset --hard origin/main~1        # или конкретный sha: git reset --hard 9f2aead

# 3. Пересобрать и перезапустить (~5-10 мин)
cd /opt/pulse && docker compose up -d --build backend

# 4. Frontend при необходимости: в клоне pulse-frontend сделать
#    git reset --hard <тот же/совместимый sha>, пропатчить API URL,
#    собрать и залить dist (см. «Обновление версии», шаг 2)

# 5. Когда разобрались с причиной — вернуться на актуальную main:
cd /opt/pulse/pulse && git reset --hard origin/main
```

⚠️ Если сломанное обновление успело поменять схему/данные в БД —
сначала восстановите предобновочный бэкап (раздел выше), потом откатывайте код.
Именно поэтому шаг 0 «Бэкап перед обновлением» обязателен.

### Если кончилось место на диске (ENOSPC при сборке)

Диск 38 ГБ, ночной дамп БД ~1.6 ГБ. Симптом: сборка падает на `npm install` /
`pg_dump` с ENOSPC. Чистка (безопасно):

```bash
docker image prune -af      # неиспользуемые образы (старые postgres и пр.)
docker builder prune -af    # кэш сборок
rm -f /opt/pulse/dump.sql.gz /opt/pulse/*.log   # старые дампы/логи (бэкап БД не трогать!)
# Старые пред-деплойные дампы сверх 2 последних (обычно самый крупный выигрыш, ~1.6 ГБ/шт):
ls -1t /opt/pulse/backup-pre-deploy-*.sql.gz 2>/dev/null | tail -n +3 | xargs -r rm -f
df -h /                     # проверить
```

С 2026-12-10 `update-backend.sh` сам ротирует `backup-pre-deploy-*.sql.gz`
(оставляет 2 последних). Чистка 2026-12-10 удалила 4 дампа за 7–8.12 и
сентябрьский `pulse/backup_pre_tz91.sql` — свободно стало 9.2 ГБ (76% занято).

### Ограничения среды

- 1 vCPU / 1 ГБ RAM: для прода под нагрузкой апгрейдить до 2+ ГБ.
- Диск 8,6 ГБ — впритык: БД ~300 МБ + образы Docker ~1 ГБ + бэкапы.
  При ENOSPC — см. «Если кончилось место на диске». Рекомендуется 20+ ГБ.
- API_BASE фронта захардкожен в git на VPS-домен (`src/lib/api.ts`,
  `DownloadPage.tsx`) — смена домена = правка + пересборка. Патч домена
  при сборке (бывшие шаги 3.1/3.3) с ~2026-10 не нужен — домен в git.
- Без боевых ключей молча отключены: LLM (перевод/сентимент/фактчек), Telegram,
  платежи (демо), пуши.

---

## Тестовый логин

- **Email:** `vladfa@ya.ru`
- **Password:** `!1234567890`
- **URL:** https://pulse.inside-trade.ru

**Техническая учётка пробника логина** (мониторинг incident-watch, ТЗ-150):
- `vladfa@ya2.ru` / `!1234567890`, username `test2`, помечена в БД
  `registration_source='monitoring-probe'`; TG-алерты для неё подавлены
  целиком — пропускаются ВСЕ типы алертов, не только «Вход»
  (`src/services/adminAlerts.ts`, `notifyAdmins`), следы проб стираются из
  `user_logins`/`users`. Креды в `/opt/pulse/.env`
  (`LOGIN_PROBE_EMAIL`/`LOGIN_PROBE_PASSWORD`), проба раз в 5 минут.
  Не использовать для ручных тестов без необходимости — следы удаляются.

---

## Git Workflow

### Sandbox (локальная среда)
```
/mnt/agents/projects/
├── backend/     ← git: vladfa2010/pulse (main)
└── frontend/    ← git: vladfa2010/pulse-frontend (main)
```

### Push-доступ
- **Frontend:** `origin → https://TOKEN@github.com/vladfa2010/pulse-frontend.git`
- **Backend:** `origin → https://TOKEN@github.com/vladfa2010/pulse.git`

### Push workaround (sandbox)
```bash
cd /mnt/agents/projects/backend
GIT_HTTP_LOW_SPEED_TIME=300 git push origin main
```
При ошибке GnuTLS — повторить через 3 секунды (`rm -f .git/index.lock` если нужно)

### Правило синхронного обновления
- Backend и frontend — один проект
- Commit'ы должны идти парами (если изменения касаются обоих)
- Указывать hash обоих commit'ей после push
- ❌ ЗАПРЕЩЕНО push'ить только один репозиторий

### Команды
```bash
# Frontend
cd /mnt/agents/projects/frontend
git add -A
git commit -m "type: description"
git push origin main

# Backend
cd /mnt/agents/projects/backend
git add -A
git commit -m "type: description"
git push origin main
```

---

## Graphify — knowledge graph проекта

В проекте используется **Graphify** для построения интерактивного графа кодовой базы и документации. Это часть нашего технологического стека: с помощью графа можно исследовать архитектуру, находить связи между модулями и проводить аудит.

### Расположение

- `pulse-backend/graphify-out/` — основная папка с артефактами графа, версионируется в git.
- В корне проекта есть symlink: `graphify-out -> pulse-backend/graphify-out`, чтобы запускать команды из корня.

### Что хранится в git

Полезные артефакты:
- `graph.json`, `graph.html`, `GRAPH_REPORT.md` — основной граф и отчёт.
- `manifest.json`, `cost.json` — метаданные сборки.
- `pulse-kode-callflow.html` — callflow-визуализация.
- `*-flow.html`, `*-flow.mmd`, `*-flow.svg` — диаграммы отдельных фич.
- `generate_callflow_html.py`, `merge_semantic.py`, `update_manifest_cost.py` — вспомогательные скрипты.

Игнорируются git-ом (но остаются локально):
- `cache/` — AST-кэш.
- `.chunk_*` — промежуточные чанки.
- `.graphify_*`, `.semantic_merge_summary.json` — служебные файлы.
- `20*/` — датированные снапшоты.

### Автообновление после коммита

В `.git/hooks/post-commit` и `.git/hooks/post-checkout` настроены хуки для `pulse-backend` и `pulse-frontend`:

```bash
graphify update .
```

После каждого коммита локально пересобирается кодовый граф:
- Обновляются `graph.json`, `graph.html`, `GRAPH_REPORT.md`, `pulse-kode-callflow.html`.
- Названия коммьюнити сохраняются.
- Документы (`TZ_*.md` и пр.) **автоматически не пересобираются** — для этого нужен полный `graphify extract .`.

### Основные команды

```bash
# Инкрементальное обновление кодового графа
graphify update .

# Полнная перестройка с семантической экстракцией документов
graphify extract .

# Задать вопрос графу
graphify query "как работает апгрейд подписки?"

# Кратчайший путь между двумя сущностями
graphify path "activateSubscription" "YooKassa"

# Объяснить узел
graphify explain "processAutoRenewals"

# Что затрагивает изменение
graphify affected "activateSubscription" --relation calls
```

### Когда коммитить граф

Обычный коммит с кодом **не включает** изменения графа. Хук только пересобирает файлы локально. Чтобы отправить обновлённый граф в git, нужен отдельный коммит:

```bash
git add graphify-out/
git commit -m "chore(graphify): update graph"
git push
```

---

## Telegram-уведомления о коммитах

При каждом push в `main` в репозиториях `pulse-frontend` и `pulse` GitHub Actions отправляет алерт в Telegram.

### Workflow

- **Файл:** `.github/workflows/telegram-notify.yml`
- **Триггер:** `push` в ветку `main`
- **Реализация:** Python-скрипт внутри workflow, шлёт `POST` к `https://api.telegram.org/bot<TOKEN>/sendMessage`
- **Цель:** оперативно уведомлять о новых коммитах в проекте

### Необходимые секреты

В обоих репозиториях должны быть добавлены Secrets (`Settings → Secrets and variables → Actions`):

| Secret | Описание |
|--------|----------|
| `TELEGRAM_BOT_TOKEN` | Токен Telegram-бота из @BotFather |
| `TELEGRAM_CHAT_ID` | ID чата или пользователя, куда отправлять алерты |

> Секреты задаются **отдельно для каждого репозитория** — GitHub не наследует их между репами.

### Содержание сообщения

Каждый алерт содержит:

- 🚀 PULSE push
- Репозиторий
- Ветка (`main`)
- Автор коммита
- Короткий хэш коммита
- Сообщение коммита
- Ссылку на коммит на GitHub

### Проверка

После push в `main` workflow запускается автоматически. Статус можно посмотреть в `Actions` → `Telegram Notify`.

---

## Проблемы и решения

### Frontend: белая страница
**Причина:** Неправильный `base` в `vite.config.ts`
**Решение:** `base` должен быть `'/'` для Render, `'/pulse-frontend/'` для GitHub Pages

### VPS: «битые» картинки /media/*.jpg|mp4 (инцидент 2026-10-04)
**Причина:** правило `handle /media/* → backend:3001` (ТЗ-100) теневит статику
фронта из `public/media/` (tile-reveal, hero-video). Исключения —
`handle /media/tile-reveal/* { file_server }` и `handle /media/hero-video-2.mp4
{ file_server }` в `deploy/Caddyfile`. Дополнительно `caddy reload` внутри
контейнера конфиг не применяет — только `docker restart pulse-caddy`.
**Решение:** деплой через `update-backend.sh` (сам синхронизирует Caddyfile
и рестартует caddy); ручная правка — `docker restart pulse-caddy` после
изменения `/opt/pulse/Caddyfile`, в git — коммит в `deploy/Caddyfile`.

### Backend: 30-sec warmup / 504 Gateway Timeout
**Причина:** Раньше Render переключал трафик только после полной инициализации миграций и фоновых задач, из-за чего первый запрос мог занимать ~30 сек.
**Решение:** Начиная с TZ-20 бэкенд открывает порт и отвечает на `/health` **до** миграций. Render считает сервис готовым раньше, и переключение трафика происходит без длительного таймаута. Платный тариф — instance не засыпает.

### Git push: timeout
**Причина:** GnuTLS error в sandbox
**Решение:** Git config `http.version HTTP/1.1`

### Google Translate blocked on Render
**Причина:** Google Translate API недоступен с серверов Render
**Решение:** Использовать Kimi API (api.moonshot.ai)

### Render не обновляется после push
**Причина:** Render игнорирует empty commits
**Решение:** Делать реальные изменения (не empty commits), менять версию в `/health`

### VPS: сайт 404 после деплоя фронта (Caddy)
**Причина:** Bind-mount Caddy смотрит на **inode каталога**, а не на путь. Если при деплое сделать `mv dist dist.old && mkdir dist && tar -xzf` — контейнер продолжает смотреть на старый (удалённый) inode, `/srv/dist` пуст → Caddy отдаёт 404 на всё. Инцидент 2026-09-15.
**Решение:** после распаковки в пересозданный каталог обязателен `docker restart pulse-caddy` (mount пересоздаётся по пути). Либо распаковывать поверх существующего каталога без `mv/mkdir`. Дополнительно: macOS-тар добавляет `._*` AppleDouble-файлы — паковать `COPYFILE_DISABLE=1 tar -czf ...`, на сервере чистить `find dist -name '._*' -delete`. Проверка после деплоя: `curl -w '%{http_code}' https://pulse.inside-trade.ru/` (ожидается 200).

---

## Переменные окружения (.env.example)

### Frontend
```env
VITE_API_URL=https://pulse-api-bsov.onrender.com
```

### Backend
Полный актуальный шаблон — `.env.example` в корне репозитория. Ключевые группы:

```env
PORT=3001
USE_SQLITE=false
DATABASE_URL=postgresql://pulse_user:password@localhost:5432/pulse
JWT_SECRET=your-secret-key
JWT_EXPIRES_IN=7d
FRONTEND_URL=https://pulse.inside-trade.ru
BACKEND_URL=https://pulse.inside-trade.ru

# PostgreSQL (на VPS compose задаёт DB_* отдельно; env_file пробрасывает всё)
DB_HOST=localhost
DB_PORT=5432
DB_NAME=pulse
DB_USER=pulse_user
DB_PASSWORD=your_password

# Telegram
TELEGRAM_BOT_TOKEN=your-telegram-bot-token
TELEGRAM_CLUB_CHAT_ID=-100xxxxxxxxxx   # TZ-197; пусто = мягкая деградация

# Payments
YOOKASSA_SHOP_ID=your_shop_id
YOOKASSA_SECRET_KEY=your_secret_key

# Email
EMAIL_PROVIDER=resend
EMAIL_FROM=noreply@pulse.inside-trade.ru
RESEND_API_KEY=re_xxxxxxxx

# LLM / fact-check / перевод
KIMI_API_KEY=your-kimi-api-key
FACT_CHECK_MODEL=kimi-k2.6
TRANSLATION_API_KEY=your_translation_api_key

# Push-уведомления
FIREBASE_SERVICE_ACCOUNT_BASE64=base64-service-account-json
VAPID_PUBLIC_KEY=your_vapid_public_key
VAPID_PRIVATE_KEY=your_vapid_private_key
VAPID_SUBJECT=mailto:admin@pulse.app

# Encryption (портфели брокеров)
ENCRYPTION_KEY=64-hex-chars
SIGNED_URL_SECRET=another-secret

# Admin / cron / debug
ADMIN_EMAILS=admin@pulse.app
CRON_SECRET_KEY=your-cron-secret
DEBUG_SECRET_KEY=openssl-rand-hex-32

# Market data
FINAM_MARKET_SECRET=your-finam-secret
FINNHUB_API_KEY=your-finnhub-key

# Search
YANDEX_SEARCH_API_KEY=your-yandex-key
SERPER_API_KEY=your-serper-key
YANDEX_API_KEY=your-yandex-key

# Фиче-флаги
TOPICS_ENABLED=true
CLUSTERING_ENABLED=true
EDU_SEO_ENABLED=true
EDU_SEO_DIST=/opt/pulse/frontend/dist
EDUCATION_MATCH_ENABLED=false
SEARCH_COURSES_ENABLED=true
SEARCH_LESSONS_ENABLED=true

# ТЗ-288 (ретроскан тегов): глубина авто-тегов по маркеру _auto (дней), дренаж фабрики
TAG_AUTO_LOOKBACK_DAYS=180
TAG_FACTORY_BACKFILL_FLUSH_MIN=15
TAG_FACTORY_BACKFILL_BATCH_CAP=100
TAG_BACKFILL_CHUNK_SIZE=5000

# ТЗ-289 (пулы web/bg): размеры пулов (сумма ≤ PG max_connections=50 с резервом)
DB_POOL_WEB_MAX=10
DB_POOL_BG_MAX=25

# ТЗ-290 (boot-окно): тихое окно / grace, чанки процессора в grace, CPU-профиль
BOOT_QUIET_MIN=10
BOOT_GRACE_MIN=20
NEWS_PROCESSOR_BOOT_CHUNK=5
BOOT_PROCESSOR_DELAY_MS=2000
# ТЗ-290.5 (диспетчер таймеров): тик диспетчера расписаний — обход дефекта
# длинных setTimeout окружения (см. «Дефект длинных таймеров окружения (27.12)»)
BOOT_DISPATCH_TICK_MS=30000
# CPU-профиль включается BOOT_CPU_PROF_ENABLED=1 (НЕ BOOT_CPU_PROF=false —
# для compose-интерполяции ${VAR:+...} непустое значение = включение);
# BOOT_CPU_PROF (без ENABLED) — boolean приложения для ротации .cpuprofile
BOOT_CPU_PROF_ENABLED=false
BOOT_CPU_PROF=false

# ТЗ-290 (readiness-гейт update-backend.sh): probe-учётка (monitoring-probe)
LOGIN_PROBE_EMAIL=probe@pulse.local
LOGIN_PROBE_PASSWORD=***
```

---

## Инцидент 2026-10-08 и превентивный мониторинг (ТЗ-150)

**Инцидент:** PostgreSQL 18 на ядре хоста 7.0 зависал в AIO (io_uring) — IO worker'ы
крутились на 100% CPU, запросы висли на `AioIoCompletion` до statement_timeout
(логин отдавался через 30.1 с с пустыми тегами), плюс физическое повреждение 17 страниц
heap таблицы `news` (контрольные суммы). Восстановлено VACUUM FULL, потеряно 129 старых
новостей (список URL — `docs/incident-2026-10-08-lost-news.md`). Подробный postmortem — `docs/incident-2026-10-08-corrupt-news-aio.md`.

Превентивные скрипты (bash, запуск root'ом с хоста, алерты в Telegram через
`TELEGRAM_BOT_TOKEN` / `TELEGRAM_ADMIN_CHAT_ID` из `/opt/pulse/.env` — уже есть):

### Cron-записи (root crontab на VPS)

```
* * * * * /opt/pulse/pulse/scripts/health/incident-watch.sh
0 4 * * 0 /opt/pulse/pulse/scripts/maintenance/weekly-integrity.sh
0 3 1 * * /opt/pulse/pulse/scripts/maintenance/test-restore.sh
15 3 * * * /opt/pulse/pulse/scripts/backup/s3-upload-backup.sh
*/5 * * * * /opt/pulse/backfill-watchdog.sh
```

(путь к клону репо на сервере — `/opt/pulse/pulse`)

**ТЗ-152:** внешняя копия бэкапов в S3 — cron-строка `15 3 * * *` выше, состав
и регламент квартальной проверки — в разделе «Внешняя копия в S3» выше
(в блоке про ночные бэкапы).

### Скрипты и логи

| Скрипт | Задача | Лог |
|--------|--------|-----|
| `/opt/pulse/backfill-watchdog.sh` (источник `scripts/backfill-watchdog.sh`) | Каждые 5 минут: если есть новости без эмбеддинга (`missing > 0`), а воркеров внутри `pulse-backend` нет — поднимает двух воркеров (`BACKFILL_MOD=2`, `REM=0/1`). Воркеры погибают при любом пересоздании контейнера бэкенда (деплой) — без watchdog прогон простаивал до часа. Защиты: пропуск при прогреве бэкенда (<5 мин после старта), восстановление TEI-лимитов (`cpus=1.5 memory=4500m memory-swap=6g`, сбрасываются при пересоздании контейнера), молчание при живых воркерах и при `missing=0`. Воркеры стартуют с `BACKFILL_BATCH_SIZE=8` (не 32: на 1 ядре батч 32 стоял в очереди TEI ~4 мин и раздувал RSS candle — хостовый OOM-killer убивал TEI, факт 14.10.2026). После завершения бэкфилла (14.10.2026) работает как постоянный дожим свежих новостей: прилетающие новости без вектора подхватываются в течение ~5 мин. Проверен end-to-end. | `/opt/pulse/backfill-watchdog.log` |

**Бэкфилл эмбеддингов ТЗ-162 — ЗАВЕРШЁН 14.10.2026.** Верификация (задача 3 ТЗ):
`missing = 0` (все новости с `title_ru`/`title_original` имеют вектор, 210 507 шт.),
`ANALYZE news` выполнен, `pg_relation_size('news_embedding_hnsw')` = 1 725 177 856 байт (~1.61 GB),
кNN-топ-10 против случайного свежего вектора — 21.8 мс (критерий <500 мс),
`logs/backfill_embeddings_skipped.json` отсутствует (ни одного пропущенного батча).
Итог прогона: ~66k → 210.5k векторов, ~2.5 суток на 22 CPU (темп ~40–50/мин,
CPU-bound candle-инференс). Постоянный режим TEI (факт на новом VPS 21.11,
override-файл): **1.5 CPU / 3000m RAM / RAYON_NUM_THREADS=2 / memory-swap 6g**.
На 2-CPU/4GB-хосте swap активно используется (~1.6G) — апгрейд до ≥4 CPU
снимет и узкое место семантики (таймаут 45 с вернуть к 8–15 с), и свопинг.
История режима: 14.10.2026 на старом хосте (3 CPU / 6 ГБ) лимит 9G был выше
физической памяти — хостовый OOM-killer уничтожал TEI каждые ~25 мин под
бэкфиллом; лечилось 4500m/1.5 CPU. Текущие значения отличаются от git-версии
compose (4500m/RAYON=1) — см. предупреждение о compose-инварианте выше.
Инференс candle ограничен
`RAYON_NUM_THREADS` (факт на новом VPS = 2; git-значение 1 — см. compose-инвариант
выше), 1.5 CPU — запас для токенизаторов/HTTP, иначе
/health отвечал 6–21 с и healthcheck мигал unhealthy (timeout поднят до 30 с).
Воркеры бэкфилла — батч ≤ 8.
| `scripts/health/incident-watch.sh` | Каждую минуту: зависшие IO-запросы (>60 с), io worker'ы postgres (>50% CPU), свежие повреждения страниц в логе контейнера. Проба логина — каждые 5 минут, техническая учётка `LOGIN_PROBE_EMAIL/PASSWORD` из `/opt/pulse/.env` (в БД помечена `registration_source='monitoring-probe'`), следы проб стираются из `user_logins`/`users`, чтобы не попадать в статистику; алерт при >5 с или недоступности. Дедупликация алертов — 1 на условие за 30 мин. Формат: `[PULSE-WATCH] <условие>: <детали>`. Exit 0 всегда. | `/var/log/pulse/incident-watch.log` |
| `scripts/maintenance/weekly-integrity.sh` | Воскресенье 04:00: `bt_index_check()` каждого btree-индекса `news` (HNSW/GIN не трогаем), затем read-only свеп контрольных сумм всех пользовательских таблиц (`zero_damaged_pages=on`). Алерты: `[PULSE-INTEGRITY] ...`. | `/var/log/pulse/weekly-integrity.log` |
| `scripts/maintenance/test-restore.sh` | 1-е числа 03:00: restore последнего nightly-бэкапа в изолированный контейнер `pulse-postgres-restore-test` (pgvector/pgvector:pg18, порт 55433, volume `restore_test_data`, прод не трогается; cleanup через trap). Проверки: 0 строк ERROR при restore, 0 `invalid page` после свипа чексумм, count(*) users/portfolios/news — FAIL только если в проде меньше строк, чем в бэкапе (потеря данных); положительная разница (регистрации/публикации после снятия бэкапа) — INFO. Запускать вне пика (zcat/restore не оборачиваются в nice/ionice — запускать вручную как `nice -n 10 ionice -c3 ...` при необходимости). Дифф потерянных новостей инцидента → `docs/incident-2026-10-08-lost-news.md`. | `/var/log/pulse/test-restore.log` |

### Restore-тест: результат первого прогона

Дата прогона: 2026-10-09, бэкап `nightly-2026-10-08.sql.gz` (425 МБ, снят 02:31 до инцидента). Итог: **OK** (второй прогон после фикса допусков count).

| Проверка | Результат |
|----------|-----------|
| Restore в изолированный контейнер, ERROR-строк | 0 |
| Свеп чексумм в restore-контейнере, `invalid page` | 0 |
| count users (прод / бэкап) | 60 / 59 (+1 — регистрация после снятия бэкапа) |
| count portfolios (прод / бэкап) | 136 / 134 (+2 — новые портфели после бэкапа) |
| count news (прод / бэкап, разница) | 202119 / 200365 (+1754 — свежие публикации) |
| Потерянные новости 2026-10-08 (URL в бэкапе, нет в проде) | **129** → список в `docs/incident-2026-10-08-lost-news.md` |

Важно: бэкап до инцидента восстанавливается без повреждённых страниц — повреждение касалось только живого кластера, бэкапная цепочка целостна.

---

### ⚠️ Инцидент 2026-12-26: backend heap-limit OOM — «не логинится»

**Симптом:** вечером 25–26.12 бэкенд падал с `FATAL ERROR: Reached heap limit
Allocation failed - JavaScript heap out of memory` через 7–20 минут после
старта (видно два фатала в логах: ~457 с и ~1251 с аптайма). Пользователи
видели обрывы: login/API-таймауты (бэкенд либо лежал, либо event loop был
захвачен boot-задачами). RSS в момент фатала ~278 МБ.

**Корневая причина:** лимит контейнера `backend: 448M` стоял ещё с эпохи
4 ГБ RAM; V8 адаптирует heap-limit под cgroup → old-space потолок ~240 МБ.
Накопившиеся фоновые контура (фабрика тегов + LLM-обогащение + ретросканы,
тег-графики TZ-283, тепловая карта TZ-287) суммарно переросли потолок.

**Лечение (2026-12-26):**
1. `backend: deploy.resources.limits.memory: 448M → 1G` (хост после апгрейда
   24.12: 5.9 ГБ RAM, запас есть).
2. `NODE_OPTIONS: --max-old-space-size=768` — явный heap-лимит, V8 не сжимает
   под cgroup сам.
3. Расхождение compose устранено: ручные правки серверной эпохи апгрейда
   (EDUCATION_GRAPH/MATCH_ENABLED, embeddings 5000m/2cpu, RAYON_NUM_THREADS=2)
   догнаны в git-версию; `/opt/pulse/docker-compose.yml` снова **symlink**
   на клон (по правилу 2026-10-01 «compose править только через git»).
   Бэкапы прежних копий: `docker-compose.yml.bak-20261226`,
   `docker-compose.yml.bak-prefinal-20261226`.

**Правила, добавленные:**
- Лимит памяти backend правится только в git-версии compose (как Caddyfile).
- После смены compose на сервере — `docker compose config --quiet` из
  `/opt/pulse` (золотое правило каталога не нарушается symlink'ом).

### Стек ta-panel — «ИИ хедж-фонд» (ТЗ-293, 27.12.2026)

Отдельный docker-стек движка TradingAgents (мультиагентный анализ тикеров). PULSE ходит к нему same-origin: бэкенд отдаёт SPA на `/ai-fund` (rewrite+инжект) и проксирует `/ta-api/*` → движок.

- **Развёртывание:** `deploy/ta-panel/` (Dockerfile, docker-compose.yml, patches/ — мультитенантный патч: per-user изоляция по `X-TA-User`, семафор 2 прогонов, `/api/settings`→403, лимит тела 1МБ). На сервере: `/opt/tradingagents/build/` (контекст сборки) + `/opt/tradingagents/data/` (bind-mount, в ночном бэкапе). Команды: `cd /opt/tradingagents/build && docker compose up -d --build`. Подробности — `deploy/ta-panel/README.md`.
- **Связь с бэкендом:** общая сеть `pulse_default` (external в compose ta-panel); бэкенд видит движок как `http://ta-panel:7102` (env `TA_ENGINE_URL` в `/opt/pulse/.env`), SPA — volume `/opt/tradingagents/build/panel/public` в backend-контейнер + `TA_PANEL_PUBLIC_DIR`. Движок снаружи недоступен (публикация только 127.0.0.1:7102).
- **Доступ:** фича `ai_fund` (features_registry) на тарифах premium/club/pro ИЛИ членство в Клубе (TZ-197); free — апселл. **Квоты прогонов/день (МСК): premium 10, club 15, pro 15** (env `AI_FUND_QUOTA_<PLAN>`), refund при не-2xx; бэктест = 1 прогон.
- **LLM:** серверный ключ DeepSeek владельца в `/opt/tradingagents/data/.tradingagents/panel_config.json` (600, в git НЕТ). Пользовательские ключи отключены.
- **Операционно:** лимиты контейнера 1.2G RAM / 1.2 CPU (пики прогонов ~400 МБ); лежачий движок → 502 `ta_engine_unavailable` (баннер в SPA); прокси-чат таймаут 600 с; taLimiter 600/15мин (skip общего apiLimiter).
