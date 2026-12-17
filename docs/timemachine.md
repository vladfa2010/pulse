# TimeMachine — подключение фабрики данных (WSS) + вкладка в админке (ТЗ-278)

> **Дата:** 2026-12-16 · **Статус:** ✅ реализовано и проверено на проде
> **Коммиты:** backend `2e165ce`, frontend `2968525`
> **Бэкенд:** `src/services/timemachine/{client,streams}.ts`, `src/routes/adminTimemachine.ts`, `timemachineLimiter` в `src/middleware/rateLimit.ts`
> **Фронтенд:** `src/pages/admin/TimeMachineTab.tsx`, 19-я вкладка в `src/pages/Admin.tsx` (`/admin?tab=timemachine`)
> **Зависимости:** `ws@8.23.3`, `msgpackr@2.1.4` (`@types/ws@8.18.1` в devDependencies)

---

## 1. Назначение и границы

TimeMachine — подключение к внешней «фабрике данных» (постоянный WSS-поток, MessagePack). Подключены три потока: крупные заявки в стакане (`level2monsters`), лидеры роста/падения (`leaders`) и корпоративный календарь (`calendar`, ТЗ-279).

По концепции PULSE модуль относится к контуру **маркет-даты** (`docs/market-data.md`), а не к новостному конвейеру (`ARCHITECTURE.md`):

- **`level2monsters` и `leaders` — только смотрим (admin-only):** в пользовательский контур не отдаются, в БД не персистятся. Состояние живёт в памяти процесса (cap 1000 строк монстров, guard 500 строк лидеров).
- **`calendar` (ТЗ-279 v2) — импортируется в календарь как источник `timemachine`:** живёт в изолированном `calendarFetcher.ts` (фабрика закрывает сокет кодом **1013** через ~15 мс после снапшота `calendar` ~1,75 МБ, поэтому на общем сокете роняла бы `monsters`/`leaders`). При изменении SHA-256 среза вызывает `mapCalendarRows` → `validateProviderSlice` → `ingestProviderSlice('timemachine', …)` (штатный пайплайн `calendar_events_raw` → канон; отозванная таблица `corp_events` удалена). Backoff 60 с → 15 мин. Подробнее — [`docs/calendar.md`](calendar.md#автозаполнение-из-timemachine-тз-279-v2).
- **Одно WSS-подключение на развёртывание:** backend на VPS работает в одном контейнере (`# backend: replicas = 1 (timemachine WSS — один инстанс)` в `docker-compose.yml`).
  **Важно:** не запускать локальный `npm run dev` с продовым `TIMEMACHINE_KEY` — два клиента с одним ключом устроят reconnect-войну с продом. Локально ключ не задаётся (`disabled`).
- **REST-polling в админке, а не SSE:** пользовательский SSE в PULSE авторизуется через `?token=` в URL (`EventSource` не умеет заголовки). Для админского JWT это неприемлемо; `adminRequest` передаёт Bearer и корректно различает 401/403/429.

```
фабрика данных ──WSS/MessagePack──► TimeMachineClient (в процессе pulse-backend, 1 контейнер)
                                          │  in-memory Map/массивы + метаданные (0 запросов в БД)
                                          ▼  HTTP, adminMiddleware + timemachineLimiter (200/мин)
                              GET /api/admin/timemachine/* ──► вкладка TimeMachine (polling 2с/5с/10с)
```

## 2. Протокол фабрики (подтверждён живым probe 2026-12-16)

- **URL:** `wss://159.194.201.43.sslip.io/stream`, заголовок `Authorization: Bearer <TIMEMACHINE_KEY>` на WS-upgrade.
- **TLS:** строгий (`rejectUnauthorized: true`), цепочка валидна из контейнера `pulse-backend` без дополнительных CA (`socket.authorized === true`). Без ключа сервер отвечает HTTP `401`.
- **Кадры:** MessagePack в обе стороны (`pack`/`unpack` из `msgpackr`). JSON-текст в запросе отклоняется `{"type":"error","code":"bad_message"}`.
- **Подписка (клиент → фабрика):**
  ```js
  pack({ op: 'sub', product: 'level2monsters' | 'leaders', version: 1, partition: 'all' })
  ```
  Поле именно **`op: 'sub'`** — на `type: 'sub'` фабрика отвечает `bad_message`.
- **Ответы (фабрика → клиент):**
  - `ack`: `{ type: 'ack', op: 'sub', product, version: 1, partition: 'all' }` (без `seq`/`ts`).
  - `error`: `{ type: 'error', code: 'bad_message' | ... }`.
  - `snapshot`: `{ type: 'snapshot', product, version: 1, partition: 'all', seq, ts, payload: { rows } }` (`payload` — объект с полем `rows`, не массив).
  - `delta` монстров: `{ type: 'delta', product: 'level2monsters', seq, ts, payload: { action: 'add'|'update'|'remove', row } }` (`row` — полная строка).
  - `delta` лидеров: `{ type: 'delta', product: 'leaders', seq, ts, payload: { action: 'replace', rows } }` (раз в 10 минут).
- **`seq` — PER-PRODUCT, не общий на соединение!** У монстров и лидеров независимые шкалы `seq` (в проде: монстры `…495083`, лидеры `…495071`). Дедуп хранится в `Map<product, seq>`, сбрасывается при каждом reconnect; `snapshot` перезаписывает `lastSeq` своего потока, `delta` применяется только при `seq > lastSeq`, иначе `deltas_dropped_stale++`.
- **Схемы строк:**
  - `level2monsters`:
    ```json
    { "symbol": "GTRK@MISX", "side": "bid", "price": "38.2", "size": "8886", "mult": 15.9275855888152 }
    ```
    `price` и `size` приходят **строками**, `mult` — числом. Ключ хранилища — **`symbol:side:price`** (один тикер бывает на нескольких ценах и на обеих сторонах).
  - `leaders`:
    ```json
    { "symbol": "GTRK@MISX", "pct": 9.770114942528735, "last": 38.2, "change": 3.4, "turnover": 12118098, "volume": 323510 }
    ```
    Все числовые поля — числа.
- **Латентность:** `ws.ping()` каждые 30 с → `pong` (RTT **2 мс** с VPS, ~42 мс из внешней сети) → `latency_ms`. До первого `pong` поле отсутствует.

## 3. Жизненный цикл и устойчивость

- **Старт:** `startTimeMachine()` вызывается без `await` в колбэке `app.listen` (`src/index.ts`, канон TZ-20 — порт и `/health` открываются сразу, фабрика подключается в фоне). Заход в админку соединение не инициирует.
- **Без ключа:** статус `disabled`, одна info-строка `[TimeMachine] TIMEMACHINE_KEY not set — disabled`, сокет не создаётся.
- **Reconnect:** backoff 1 → 2 → 4 → … с cap 30 с + jitter 0…500 мс. В лог пишутся только смены стадий (первый обрыв, достижение cap 30 с, восстановление `online`), без спама на каждую попытку. При обрыве `latency_ms` сбрасывается, выставляется `disconnected_at` (аптайм на фронте замирает). При `open` `lastSeq` всех потоков сбрасывается и отправляются свежие `sub`.
- **401/403 на upgrade:** событие `unexpected-response` → `status = 'auth_error'`, сокет терминируется, ретраи прекращаются до рестарта бэкенда с новым ключом (включая 401 до первого `open`).
- **Лимиты и мусорные дельты (после TL/UX-ревью 2026-12-17):**
  - `maxPayload` 8 МБ, `handshakeTimeout` 10 с.
  - `seq` принимается только конечным числом (`Number.isFinite`): `NaN`/`Infinity` отбрасываются и не портят `lastSeq`.
  - `onSnapshot` возвращает `boolean`: битый снапшот (`rows` не массив) не затирает прежние строки и не двигает `lastSeq`; снапшот без конечного `seq` применяет строки, но сохраняет прежний `lastSeq`.
  - Числовые поля валидируются строго (`null`, `''`, `NaN`, `Infinity` не превращаются в `0`/`null` в JSON).
  - `update` несуществующей строки монстров трактуется как `add` (с тем же cap 1000).
  - Cap 1000 держит **топ-1000 по `mult`**: при переполнении вытесняется строка с min `mult`, а входящая заявка с `mult <= minMult` отклоняется (не вытесняет более крупную), `evictions_total++`.
  - `remove` несуществующей — no-op; если в `remove.row` нет `price` (или `price === ''`), удаляются все уровни с префиксом `symbol:side:`.
  - `leaders` с `rows.length > 500` логирует warn `over_guard`; жёсткий cap — **1000** валидных строк (`LEADERS_CAP`).
  - Снапшот `monsters` > 1000 строк сортируется по `mult` desc и обрезается до топ-1000 за один проход O(N log N) (без O(N×1000) поиска min на каждой строке).
  - **Watchdog `pong`:** если после `ws.ping()` нет `pong` в течение 10 с, сокет принудительно терминируется (`pong_timeout`) → штатный reconnect (защита от «зависшего» полуоткрытого TCP).
  - **Только `wss://`:** `ws://` или невалидный `TIMEMACHINE_URL`/endpoint заменяется на дефолтный `wss://` с warn — Bearer-ключ не уйдёт открытым текстом.
  - **Маска ключа:** ключи короче 24 символов отображаются как `***` (раньше порог был 12 — 10 символов 12-значного ключа утекали бы в API).
  - Все warn'ы аномалий троттлируются: не чаще 1 раза в 60 с на тип + точный счётчик подавленных повторов (сбрасывается в лог при reconnect).
  - `/status` читает лёгкие `getMeta()` без сортировки таблицы на каждый запрос.
- **Остановка:** `stopTimeMachine()` вызывается в `SIGTERM` — снимает таймеры реконнекта/ping и закрывает сокет.

## 4. API админки и rate-limit

Монтирование: `app.use('/api/admin/timemachine', timemachineLimiter, adminTimemachineRoutes)` (`src/index.ts`).
Все три эндпоинта за `adminMiddleware` (свежие `is_admin` + `is_blocked` из БД на каждый запрос; заблокированный админ получает 403 сразу, без перелогина).

| Метод/путь | Ответ |
|---|---|
| `GET /api/admin/timemachine/status` | метаданные соединения + реестр потоков (пример ниже) |
| `GET /api/admin/timemachine/monsters` | `{ rows, updated_at }`, сортировка по `mult` desc |
| `GET /api/admin/timemachine/leaders` | `{ rows, updated_at }`, порядок фабрики |

До первого снапшота / при `disabled` / `auth_error` — `200 { rows: [], updated_at: null }`. Без JWT — `401`, не-админ или заблокированный админ — `403`. Полный ключ не возвращается никогда.

### Пример `GET /api/admin/timemachine/status` (прод, 2026-12-16)

```json
{
  "status": "online",
  "key_configured": true,
  "key_mask": "wp9xud…26-g",
  "endpoint": "wss://159.194.201.43.sslip.io/stream",
  "transport": "MessagePack · TLS",
  "latency_ms": 2,
  "connected_at": "2026-12-16T18:41:35.083Z",
  "last_reconnect_at": null,
  "reconnect_count": 0,
  "backoff_ms": 0,
  "last_message_at": "2026-12-16T18:45:06.816Z",
  "messages_total": 8,
  "deltas_applied": 2,
  "deltas_dropped_stale": 0,
  "evictions_total": 0,
  "streams": [
    {
      "product": "level2monsters",
      "version": 1,
      "partition": "all",
      "mode": "snapshot + add/update/remove",
      "last_seq": 1797446495083,
      "updated_at": "2026-12-16T18:41:35.100Z",
      "row_count": 11
    },
    {
      "product": "leaders",
      "version": 1,
      "partition": "all",
      "mode": "snapshot + replace / 10 min",
      "last_seq": 1797446495071,
      "updated_at": "2026-12-16T18:41:35.102Z",
      "row_count": 113
    }
  ]
}
```

### Пример `GET /api/admin/timemachine/monsters`

```json
{
  "updated_at": "2026-12-16T18:41:35.100Z",
  "rows": [
    { "symbol": "TSLA-RM@MISX", "side": "bid", "price": "11500.0", "size": "700", "mult": 19.099590723055936 }
  ]
}
```

### Почему отдельный `timemachineLimiter` (200 запросов/мин на IP)

Общий `adminLimiter` (`src/middleware/rateLimit.ts`) ограничивает **900 запросами / 15 мин по IP** (он висит до `adminMiddleware`, поэтому `req.user` недоступен). Polling вкладки TimeMachine (status 5 с + monsters 2 с / leaders 10 с ≈ 0,8 rps) съедал бы до 720 запросов за 15 мин одной вкладкой и вызывал 429 во всей админке. Выделенный `timemachineLimiter` (200/мин, read-only из памяти) решает это; в `adminLimiter.skip` путь `/api/admin/timemachine` исключён из двойного учёта по строгой границе (`isTimeMachineAdminPath`: точное совпадение `/api/admin/timemachine` или префикс `/api/admin/timemachine/` — соседние пути вида `/api/admin/timemachineXYZ` под skip не попадают).

## 5. Фронтенд — вкладка TimeMachine

- 19-я вкладка в `TAB_ORDER` (`src/pages/Admin.tsx`, `?tab=timemachine`), иконка `Waves`, временный бейдж `new` (снимается отдельной правкой).
- **Суб-табы:**
  1. **«Обзор и ключи»:** пилюля статуса, карточка «Соединение» (эндпоинт, транспорт, задержка — только при наличии `latency_ms`, аптайм — замирает при обрыве по `disconnected_at`, последнее сообщение, последний reconnect, счётчики), карточка «Ключ доступа» (маска + копирование маски с fallback `execCommand`; кнопки показа полного ключа нет), «Подписанные потоки» (`row_count`, **`seq`**, «обновлено X назад»).
  2. **«Монстры стакана»:** тикер + MIC, BID `#34D399` / ASK `#F87171`, цена/объём, `× к среднему` `#FBBF24`; мягкая вспышка add/update (`#34D399`) и remove (`#F87171`, 1,5 с, удалённые строки приглушённо внизу). База сравнения создаётся только при `updated_at != null` и сбрасывается при переключении суб-таба.
  3. **«Лидеры рынка»:** секции «Победители» (`pct >= 0`, для `0%` нейтральный цвет) и «Проигравшие» (`pct < 0`), пустая секция скрыта, ключ строки `symbol:index`, оборот в тыс./млн/млрд ₽.
- **Опрос:** `/status` каждые 5 с; данные — только на активном суб-табе (монстры 2 с, лидеры 10 с). Цепочка `setTimeout` + флаг `inFlight` (нет параллельных запросов даже при быстром `hidden → visible` во время полёта), пауза при `document.visibilityState === 'hidden'`, очистка при размонтировании. При `auth_error`/`disabled` запросы данных не отправляются.
- **Состояния:** «Ожидание первого снапшота…», «Нет доступа» (403, без разлогина), плашки 429 и «Нет связи с сервером» (таймаут/сбой сети/5xx — вместо вечного спиннера), красный баннер «Ключ фабрики отклонён (401)» без таблиц, «данные на момент обрыва» при `reconnecting`, «TimeMachine не настроен» при `disabled`.
- **A11y и вёрстка:** суб-табы `role="tablist"/"tab"` (`aria-selected`), баннеры `role="status"/"alert"`, таблицы в `overflow-x-auto` с `min-w-*` и `scope="col"`, ключевые подписи контрастом `#9CA3AF` (WCAG AA).

## 6. Как добавить новый поток фабрики

1. В `src/services/timemachine/streams.ts` описать тип строки, `createState()`, чистые `onSnapshot`/`onDelta` (возвращают `boolean`), `getRows`, `getMeta` и добавить `StreamDefinition` в массив `STREAMS` (`describe()` — для вкладки «Обзор»).
2. Подписка, дедуп `lastSeq`, reconnect и метрики подхватятся автоматически — `client.ts` менять не нужно.
3. Если потоку нужна отдельная таблица: добавить read-only роут `GET /api/admin/timemachine/<name>` в `src/routes/adminTimemachine.ts` через `timeMachineClient.getRows('<product>')` и суб-таб в `TimeMachineTab.tsx`.
4. Добавить unit-тест редьюсера в `src/tests/timemachine.tz278.test.ts`.

## 7. Эксплуатация и ротация ключа

- Ключ хранится только в `/opt/pulse/.env` на VPS (chmod 600, бэкап `.env.bak-timemachine`) и проброшен в `docker-compose.yml` (`TIMEMACHINE_KEY: ${TIMEMACHINE_KEY:-}`). В `.env.example` — пустое значение.
- **Ротация:**
  ```bash
  # обновить TIMEMACHINE_KEY=... в /opt/pulse/.env, затем:
  cd /opt/pulse && docker compose up -d backend
  ```
  (`update-backend.sh` без новых коммитов завершается сразу и контейнер не пересоздаёт.)
- `/health` содержит поле `"timemachine": "online" | "connecting" | "reconnecting" | "auth_error" | "disabled"`. Контракт `/api/health` не изменён.
- Ключ передавался в переписке — по политике проекта (`docs/radio.md`, «ключи в чате = скомпрометированы») перед выводом данных TimeMachine пользователям ключ следует ротировать у фабрики.

### Диагностика неисправностей

| Симптом | Причина | Действие |
|---|---|---|
| `/health` → `timemachine: disabled` | Нет `TIMEMACHINE_KEY` в env контейнера | Проверить `/opt/pulse/.env`, выполнить `docker compose up -d backend` |
| `auth_error`, баннер 401 в админке | Ключ отозван/неверен; ретраи остановлены | Ротировать ключ у фабрики, обновить `.env`, `docker compose up -d backend` |
| `reconnecting`, растёт `backoff_ms` | Сеть/DNS/недоступность фабрики | Проверить `curl -v https://159.194.201.43.sslip.io/` с VPS; после восстановления клиент сам вернётся в `online` |
| `online`, но `row_count = 0` | Рынок закрыт / нет крупных заявок, либо ещё не было снапшота | Смотреть `updated_at` и `messages_total`: если `messages_total` не растёт — проверить логи `[TimeMachine]` |
| Растёт `deltas_dropped_stale` | Повторы/переупорядочивание кадров или рассинхрон `seq` | Проверить, не подключён ли второй клиент с тем же ключом (локальный dev) |
| Растёт `evictions_total` | Фабрика прислала > 1000 активных монстров | Штатная защита памяти (вытесняются строки с min `mult`); проверить аномалию источника |
| 429 в админке | Путь не попал под `timemachineLimiter` или > 200 запр./мин | Проверить монтирование роута в `src/index.ts` (до `adminRoutes`) |

## 8. Тесты и фактическая приёмка на проде (2026-12-16)

- **Автотесты:**
  - Бэкенд: `npx ts-node src/tests/timemachine.tz278.test.ts` — **47 проверок** (редьюсеры, топ-1000, строгая валидация чисел, per-product дедуп, `NaN`/`Infinity` и битый `snapshot`, троттлинг warn'ов, маскирование ключа, MessagePack-подписка, 401 до/после `open` без ретраев, backoff, stop, `originalUrl` в `skip`). Сборка `npm run build` зелёная.
  - Фронтенд: `npx vitest run src/pages/admin/__tests__/timemachine.tz278.test.tsx` — **15 кейсов** (включая `seq` в UI, 429, обрыв связи, пустой снапшот online, вспышки add/update/remove и сброс базы, гонку `hidden → visible`, ноль/млрд/дубли в лидерах, копирование с fallback, размонтирование); полный прогон **116 файлов / 958 тестов** + `vite build` зелёные.
- **Живой прод:**
  - Boot-лог: `[TimeMachine] online, subscribed: level2monsters, leaders`; `/health` → `"timemachine": "online"`.
  - `/status` → HTTP 200, `online`, `latency_ms = 2`, маска `wp9xud…26-g`; `/monsters` → 11 строк (сортировка `mult` desc, топ `TSLA-RM@MISX` ×19,1); `/leaders` → 113 строк (65 победителей, топ `GTRK@MISX` +9,77%).
  - Без JWT → 401; обычный пользователь → 403 на всех трёх эндпоинтах.
  - Полный ключ отсутствует в ответах API, `docker logs`, исходниках/git и живом чанке `Admin-*.js` (0 совпадений grep).
  - Память `pulse-backend` после подключения — **178 МБ из 448 МБ (40%)**.
