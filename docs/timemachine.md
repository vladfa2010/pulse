# TimeMachine — подключение фабрики данных (WSS) + вкладка в админке (ТЗ-278)

> Дата: 2026-12-16
> Бэкенд: `src/services/timemachine/{client,streams}.ts`, `src/routes/adminTimemachine.ts`, `timemachineLimiter` в `src/middleware/rateLimit.ts`
> Фронтенд: `src/pages/admin/TimeMachineTab.tsx`, 19-я вкладка в `src/pages/Admin.tsx` (`?tab=timemachine`)
> Зависимости: `ws@8.23.3`, `msgpackr@2.1.4` (`@types/ws@8.18.1`)

## 1. Назначение и границы

TimeMachine — admin-only наблюдение за внешней «фабрикой данных» (WSS + MessagePack).
По концепции PULSE относится к контуру маркет-даты (`docs/market-data.md`), а не к новостному конвейеру:

- **Только смотрим:** в пользовательский контур данные не отдаются, в БД не персистятся, миграций нет.
- Состояние живёт в памяти процесса бэкенда (cap 1000 строк монстров, guard 500 строк лидеров). При рестарте — переподписка и свежий снапшот.
- **Одно WSS-подключение на развёртывание:** backend на VPS работает в одном контейнере (`# backend: replicas = 1` в `docker-compose.yml`). **Нельзя** запускать локальный `npm run dev` с продовым `TIMEMACHINE_KEY` — два клиента с одним ключом устроят reconnect-войну.

## 2. Протокол фабрики (подтверждён живым probe 2026-12-16)

- **URL:** `wss://159.194.201.43.sslip.io/stream`, заголовок `Authorization: Bearer <TIMEMACHINE_KEY>`.
- **TLS:** строгий (`rejectUnauthorized: true`), цепочка валидна из контейнера `pulse-backend` без дополнительных CA (`socket.authorized === true`). Без ключа сервер отвечает HTTP `401`.
- **Кадры:** MessagePack в обе стороны (`pack`/`unpack`). JSON-текст отклоняется `{"type":"error","code":"bad_message"}`.
- **Подписка:** `pack({ op: 'sub', product, version: 1, partition: 'all' })` — поле именно `op: 'sub'` (не `type: 'sub'`).
- **Ответы:**
  - `{ type: 'ack', op: 'sub', product, version, partition }`
  - `{ type: 'error', code }`
  - `{ type: 'snapshot', product, seq, ts, payload: { rows } }`
  - `{ type: 'delta', product: 'level2monsters', seq, ts, payload: { action: 'add'|'update'|'remove', row } }`
  - `{ type: 'delta', product: 'leaders', seq, ts, payload: { action: 'replace', rows } }`
- **`seq` — per-product** (не общий на соединение!): у монстров и лидеров независимые шкалы `seq`. Дедуп хранится в `Map<product, seq>`, сбрасывается при каждом reconnect; `snapshot` перезаписывает `lastSeq` своего потока, `delta` применяется только при `seq > lastSeq`.
- **Схемы строк:**
  - `level2monsters`: `{ symbol: 'GTRK@MISX', side: 'bid'|'ask', price: '38.2', size: '8886', mult: 15.92 }` — `price` и `size` приходят **строками**, `mult` — числом. Ключ Map — `symbol:side:price` (один тикер бывает на нескольких ценах и сторонах).
  - `leaders`: `{ symbol, pct, last, change, turnover, volume }` — числа.
- **Латентность:** `ws.ping()` каждые 30 с → `pong` (RTT ~40 мс на проде) → `latency_ms`.

## 3. Жизненный цикл и устойчивость

- **Старт:** `startTimeMachine()` вызывается без `await` в колбэке `app.listen` (`src/index.ts`, канон TZ-20 — порт и `/health` открываются сразу, фабрика подключается в фоне). Заход в админку соединение не инициирует.
- **Без ключа:** статус `disabled`, одна info-строка `[TimeMachine] TIMEMACHINE_KEY not set — disabled`, сокет не создаётся.
- **Reconnect:** backoff 1 → 2 → 4 → … с cap 30 с + jitter 0…500 мс. В лог пишутся только смены стадий (первый обрыв, достижение cap 30 с, восстановление `online`), без спама на каждую попытку.
- **401/403 на upgrade:** событие `unexpected-response` → `status = 'auth_error'`, сокет терминируется, ретраи прекращаются до рестарта с новым ключом.
- **Лимиты и мусор:** `maxPayload` 8 МБ, `handshakeTimeout` 10 с. `update` несуществующей строки монстров трактуется как `add` (с тем же cap 1000 и вытеснением min `mult`), `remove` несуществующей — no-op; если в `remove` нет `price`, удаляются все уровни `symbol:side`. Все warn'ы аномалий троттлируются (не чаще 1 раза в 60 с на тип + счётчик подавленных).
- **Остановка:** `stopTimeMachine()` вызывается в `SIGTERM` — снимает таймеры реконнекта/ping и закрывает сокет.

## 4. API админки и rate-limit

Монтирование: `app.use('/api/admin/timemachine', timemachineLimiter, adminTimemachineRoutes)` (`src/index.ts`).
Все три эндпоинта за `adminMiddleware` (свежие `is_admin` + `is_blocked` из БД на каждый запрос; заблокированный админ получает 403 сразу).

| Метод/путь | Ответ |
|---|---|
| `GET /api/admin/timemachine/status` | статус, `key_configured`, `key_mask` (`первые 6 + … + последние 4`), `latency_ms?`, аптайм/reconnect/backoff, счётчики (`messages_total`, `deltas_applied`, `deltas_dropped_stale`, `evictions_total`), реестр `streams` с `last_seq`/`updated_at`/`row_count` |
| `GET /api/admin/timemachine/monsters` | `{ rows, updated_at }`, сортировка по `mult` desc |
| `GET /api/admin/timemachine/leaders` | `{ rows, updated_at }`, порядок фабрики |

До первого снапшота / при `disabled` / `auth_error` — `200 { rows: [], updated_at: null }`.
Полный ключ не возвращается никогда.

**Почему отдельный `timemachineLimiter` (200 запросов/мин на IP):** общий `adminLimiter` ограничивает 900 запросами / 15 мин по IP. Polling вкладки (status 5 с + monsters 2 с / leaders 10 с ≈ 0,8 rps) съедал бы до 720 запросов за 15 мин одной вкладкой и вызывал 429 во всей админке. В `adminLimiter.skip` путь `/api/admin/timemachine` исключён из двойного учёта.

## 5. Фронтенд — вкладка TimeMachine

- 19-я вкладка в `TAB_ORDER` (`src/pages/Admin.tsx`, `?tab=timemachine`), иконка `Waves`, временный бейдж `new`.
- Суб-табы: **«Обзор и ключи»** (пилюля статуса, соединение, маска ключа с копированием маски, подписанные потоки), **«Монстры стакана»** (BID `#34D399` / ASK `#F87171`, `× к среднему` `#FBBF24`, мягкая вспышка add/update/remove на 1,5 с), **«Лидеры рынка»** (секции «Победители» `pct >= 0` / «Проигравшие» `pct < 0`).
- **Опрос:** `/status` каждые 5 с; данные — только на активном суб-табе (монстры 2 с, лидеры 10 с). Цепочка `setTimeout` (без наложения запросов), пауза при `document.visibilityState === 'hidden'`, возобновление при возврате на вкладку, очистка при размонтировании. При `auth_error`/`disabled` запросы данных не отправляются.
- **Состояния:** «Ожидание первого снапшота…», «Нет доступа» (403, без разлогина), плашка 429, красный баннер 401 без таблиц, «данные на момент обрыва» при `reconnecting`, «Не настроен» при `disabled`.

## 6. Эксплуатация и ротация ключа

- Ключ хранится только в `/opt/pulse/.env` на VPS (chmod 600, бэкап `.env.bak-timemachine`) и проброшен в `docker-compose.yml` (`TIMEMACHINE_KEY: ${TIMEMACHINE_KEY:-}`). В `.env.example` — пустое значение.
- **Ротация:** обновить строку `TIMEMACHINE_KEY=` в `/opt/pulse/.env` и выполнить:
  ```bash
  cd /opt/pulse && docker compose up -d backend
  ```
  (`update-backend.sh` без новых коммитов завершается сразу и контейнер не пересоздаёт.)
- `/health` содержит поле `"timemachine": "online" | "connecting" | "reconnecting" | "auth_error" | "disabled"`. Контракт `/api/health` не изменён.
- Ключ передавался в переписке — по политике проекта перед выводом данных TimeMachine пользователям ключ следует ротировать у фабрики.

## 7. Тесты

- Бэкенд: `npx ts-node src/tests/timemachine.tz278.test.ts` — 33 проверки (редьюсеры, cap 1000, мусорные дельты, per-product дедуп, маскирование ключа, MessagePack-подписка, 401 без ретраев, backoff, stop).
- Фронтенд: `npx vitest run src/pages/admin/__tests__/timemachine.tz278.test.tsx` — 9 кейсов (статусы, отсутствие полного ключа в DOM, скрытие задержки до pong, ожидание снапшота, вспышки, секции лидеров, 401/403, пауза polling на скрытой вкладке).
