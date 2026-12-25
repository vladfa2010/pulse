# Маркет-дата (свечи и котировки)

> Последнее обновление: 2026-08-22 (TZ-3 / TZ-3.1 / TZ-3.1fix / TZ-3.2 / TZ-3.2fix / TZ-3.3 / TZ-3.4 / TZ-3.8 / TZ-3.9 — публичный график реакции цены, таймзоны бирж, матрица отображения, производительность, правки аудита, компактные поля и тикер в подписи).

## Активные провайдеры

Единственный активный провайдер маркет-данных — **Finam Trade API** (`https://api.finam.ru`).

В тегах и портфеле используются алиасы:

| Наша биржа | Finam MIC | Пример символа | IANA таймзона (TZ-3.1) |
|------------|-----------|----------------|------------------------|
| MOEX       | MISX      | `SBER@MISX`    | `Europe/Moscow`        |
| NASDAQ     | XNGS      | `MDLN@XNGS`    | `America/New_York`     |
| NYSE       | XNYS      | `SECZ@XNYS`    | `America/New_York`     |

Роутер также принимает **любой валидный MIC из справочника Finam** (`GET /v1/exchanges`)
напрямую, без предварительной регистрации алиаса. Например, `IMOEX@MISX` (индексы) или
`7203@XTKS` (Tokyo Stock Exchange) работают через тот же Finam-адаптер.

Адаптер MOEX ISS (`src/services/market/moexIssAdapter.ts`) сохранён в репозитории, но
**вынесен из реестра провайдеров** на период отладки Finam. Чтобы вернуть его как резерв,
достаточно импортировать `moexIssAdapter` в `marketRouter.ts` и добавить в `PROVIDERS`.

## Переменные окружения

```bash
# Service-level key for market data (quotes/candles). NOT a per-user broker key.
FINAM_MARKET_SECRET=tapi_sk_...
```

- Ключ — сервисный, один на всё приложение.
- Используется только на бэкенде, на фронт не уходит.
- Ротация: заменить значение в Render Environment и перезапустить сервис.
- **Не путать** с per-user ключами Finam из `broker_keys`, которые нужны для портфеля.

## Спецификация Finam

- Авторизация: `POST /v1/sessions` с `{ secret }` → JWT `token`.
- Свечи: `GET /v1/instruments/{symbol}/bars`
  - `symbol` — `{ticker}@{MIC}`, URL-encoded.
  - `timeframe` — `TIME_FRAME_D` (дневки), `TIME_FRAME_M5` (5 минут).
  - `interval.start_time` / `interval.end_time` — ISO UTC.
- Последняя цена: `GET /v1/instruments/{symbol}/quotes/latest`.
- Справочник торговых инструментов: `GET /v1/assets` (**только по HTTP/2** — см. раздел ниже).
- Справочник бирж: `GET /v1/exchanges`.

## Проверенные ловушки

- Числа приходят в объектах `{ value: "276.54" }`.
- Объём может быть в экспоненциальной записи (`"2.7871357E7"`) — используем `parseFloat`, не `parseInt`.
- Несуществующий тикер с валидным MIC возвращает **HTTP 404** `{ code: 5 }` — нормализуем в `finam_not_found`.
- Пустой `bars: []` при HTTP 200 означает «тикер валиден, в интервале нет торгов» (выходные, приостановка) — это валидный ответ.
- Символ без `@MIC` → HTTP 400.
- Индексы (`IMOEX@MISX`) работают через тот же `/bars`.
- Ежедневное техобслуживание Finam: **05:00–06:15 МСК**. В это окно роуты отдают 503 с кодом `finam_maintenance`.
- Rate limit: ~200 запросов в минуту на метод.
- `GET /v1/assets` возвращает ~3.5 МБ (~16 800 инструментов) одним ответом. По HTTP/1.1 Finam отдаёт **детерминированный 500** `"Response not transcoded because the transcoder's internal buffer size exceeds the configured limit"`. Node.js клиенты (axios, fetch, https) говорят по HTTP/1.1, поэтому этот эндпоинт ходит через встроенный модуль `http2` Node.js. Остальные эндпоинты мелкие и остаются на axios/HTTP/1.1.

## Транспорт для `/v1/assets`

Функция `getAssets()` в `src/services/market/finamMarketAdapter.ts` использует **HTTP/2**:

```ts
import http2 from 'http2';
// ...
const client = http2.connect(FINAM_BASE_URL);
const req = client.request({ ':path': '/v1/assets', ':method': 'GET', authorization: jwt });
```

Причина: `GET /v1/assets` — единственный эндпоинт с большим ответом (~3.5 МБ). Finam по HTTP/1.1 отдаёт для него детерминированный 500, retry не помогает. HTTP/2 сжимает/фрагментирует ответ и Finam отдаёт 200 стабильно.

Пробовавшиеся и отвергнутые варианты:
- Retry на 500 — бесполезен (ошибка детерминированная).
- `/v1/assets/all` (пагинация) — работает по HTTP/1.1, но возвращает 135 000+ инструментов включая архивные/OTC; полный обход не завершается за разумное время и `MDLN` находился только на ~43-й странице.

## Добавление новой биржи

Если биржа нужна только в админ-табе / ручных проверках — ничего делать не надо,
любой MIC из `GET /v1/exchanges` уже работает через `resolveMic()`.

Если биржа должна получить человекочитаемый алиас в тегах и портфеле:

1. Найти MIC через `GET /v1/exchanges` (или документацию Finam).
2. Добавить строку в `EXCHANGE_TO_MIC` в `src/services/market/finamMarketAdapter.ts`.
3. Добавить биржу в `SUPPORTED_EXCHANGES` и `PROVIDERS` в `src/services/market/marketRouter.ts`.
4. Добавить таймзону в `MIC_TIMEZONE` в `src/services/market/exchangeTimezones.ts`.
5. Перезапустить деплой.

## Таймзоны бирж (TZ-3.1)

Файл: `src/services/market/exchangeTimezones.ts`.

Каждому MIC сопоставлена IANA таймзона:

```ts
export const MIC_TIMEZONE: Record<string, string> = {
  MISX: 'Europe/Moscow', RUSX: 'Europe/Moscow', SPBX: 'Europe/Moscow',
  XNGS: 'America/New_York', XNYS: 'America/New_York', ARCX: 'America/New_York',
  // ...
};
```

Публичный график реакции цены (`/api/market/news-chart`) использует эту мапу:

- `dateInTz(iso, tz)` — дата публикации новости в таймзоне биржи инструмента.
- `zonedMidnightToUtc(date, tz)` — переводит полночь биржевого дня в UTC, корректно обрабатывая DST.
  Реализация (TZ-3.1fix): итеративное уточнение UTC-офсета через `Intl.DateTimeFormat.formatToParts`.  
  Это устойчиво к переходам DST и не опирается на парсинг строк `toLocaleString('sv-SE')`, который раньше приводил к `Invalid Date` для не-UTC таймзон.
- Неизвестный MIC → `UTC` + `console.warn` + счётчик попаданий для `/admin/market/timezones`.

Админ-таба Market Data показывает покрытие таймзон: `покрыто N из 38`, таблица `MIC | Биржа | Таймзона` и жёлтую плашку с MIC, для которых сработал fallback.

## Кэширование

Все кэши в памяти процесса:

| Данные | TTL |
|--------|-----|
| Дневные свечи | 15 мин |
| 5-минутные свечи сегодня | 1 мин |
| 5-минутные свечи прошлых дней | 1 год (неизменны) |
| Последняя цена | 1 мин |
| Пустой результат (нет тикера) | 15 мин |
| Справочник `/v1/assets` | 24 ч, прогрев при старте сервера (TZ-2.14), ручная инвалидация через админ-роут |
| Справочник бирж `/v1/exchanges` | 24 ч |

## Контракт API

### Публичные эндпоинты (TZ-3)

Монтируются под `/api/market`, не требуют авторизации, попадают под общий `apiLimiter`.

| Метод | Путь | Назначение |
|-------|------|------------|
| GET | `/api/market/news-chart?news_id=<uuid>` | 5-минутные свечи для тегов новости с моментом публикации |
| GET | `/api/market/index-quote` | ТЗ-256: `{ value, changePct }` индекса IMOEX из MOEX ISS (кэш 60 с; ошибка ISS → 502 `{ error: 'index_quote_unavailable' }`) |

**MOEX ISS и TLS Минцифры (ТЗ-256):** `iss.moex.com` отдаёт национальную TLS-цепочку `Russian Trusted Root CA`, которой нет в стандартном CA-store Node (`SELF_SIGNED_CERT_IN_CHAIN`). Все запросы к MOEX ISS (`services/market/moexIssAdapter.ts` и `services/imoexAdapter.ts` — крон Sentiment Index) идут через общий `moexHttpsAgent` (`https.Agent` со стандартными `tls.rootCertificates` + закреплённый официальный корень из `services/market/russianTrustedCa.ts`, источник `gu-st.ru`). Проверка TLS не отключается (`rejectUnauthorized` остаётся `true`).
У индексов (`/iss/engines/stock/markets/index/securities/IMOEX.json`) в `marketdata` нет биржевых полей акций `LAST`/`LASTCHANGEPRCNT`: `getIndexQuote` читает `CURRENTVALUE` (значение) и `LASTCHANGEPRC` (fallback `LAST`/`LASTCHANGEPRCNT`/`PREV_DAY_CLOSE_CHANGEPRC`). Тест: `src/tests/indexQuote.tz256.test.ts`.

**Ответ `/api/market/news-chart`:**

```json
{
  "published_at": "2026-08-20T10:15:00Z",
  "instruments": [
    {
      "tag_id": "sber",
      "tag_name": "Сбербанк",
      "symbol": "SBER@MISX",
      "date": "2026-08-20",
      "shifted": false,
      "timezone": "Europe/Moscow",
      "exchange_mic": "MISX",
      "exchange_name": "Московская биржа",
      "times": ["2026-08-20T07:00:00.000Z", "..."],
      "ohlc": [[273.1, 273.5, 273.0, 273.6], "..."],
      "volumes": [12345, "..."]
    }
  ]
}
```

- Возвращает до 3 инструментов в порядке `matched_tags` новости.
- `shifted: true` — новость вышла вне торговой сессии; `date` указывает на ближайший торговый день (сначала ищем назад, потом вперёд).
- Если у новости нет тегов с инструментом → `{ instruments: [] }`.
- Глобальные ошибки Finam (нет ключа, техобслуживание, rate limit) → 503 `{ error: 'market_unavailable' }`.

### Админские эндпоинты

Все под `adminMiddleware`, требуют авторизации администратора:

| Метод | Путь | Назначение |
|-------|------|------------|
| GET | `/admin/market/candles_daily?ticker=SBER&exchange=MOEX&days=90` | Дневные свечи |
| GET | `/admin/market/candles_intraday?ticker=SBER&exchange=MOEX&date=2026-08-18` | 5-минутные свечи |
| GET | `/admin/market/providers` | Реестр провайдеров и их роли |
| GET | `/admin/market/providers/status` | Живой health-check Finam |
| GET | `/admin/market/test?ticker=SBER&exchange=MOEX&tf=daily` | Тест-запрос через роутер |
| GET | `/admin/market/resolve?ticker=MDLN` | Точный резолвер по тикеру |
| GET | `/admin/market/exchanges` | Список бирж Finam `{mic, name}` |
| GET | `/admin/market/search?q=SB` | Автокомплит по тикерам/названиям |
| GET | `/admin/market/timezones` | Покрытие таймзон бирж (TZ-3.1) |
| POST | `/admin/market/cache/invalidate` | Сбросить кэш `/v1/assets` |

Параметр `exchange` понимает алиасы (`MOEX`, `NASDAQ`, `NYSE`) и любой валидный MIC
из справочника Finam. Исторический параметр `?provider=MOEX` в URL воспринимается как
алиас для `exchange`; реальный источник данных всегда в поле `provider` ответа.

### Маппинг ошибок Finam → HTTP

| Код ошибки | HTTP | Текст |
|------------|------|-------|
| `finam_no_key` | 503 | Маркет-данные не настроены на сервере |
| `finam_auth_failed` | 503 | Ошибка авторизации в источнике данных |
| `finam_rate_limited` | 503 | Превышен лимит запросов |
| `finam_maintenance` | 503 | Техобслуживание 05:00–06:15 МСК |
| `finam_not_found` | 404 | Инструмент не найден |
| `finam_bad_exchange` | 400 | Биржа не поддерживается |
| остальные | 502 | Сообщение из ошибки |

## График реакции цены в карточке новости (TZ-3 / TZ-3.1 / TZ-3.2 / TZ-3.3 / TZ-3.4 / TZ-3.8 / TZ-3.9)

Файлы:
- Бэкенд: `src/routes/marketPublic.ts`.
- Фронт: `src/components/NewsCard.tsx`, `src/components/NewsReactionChart.tsx`, `src/components/CandleChart.tsx`, `src/pages/NewsFeed.tsx`.

Логика:

1. `NewsCard` запрашивает `/api/market/news-chart?news_id=<id>` только если call-site передал `showChart={true}`. Матрица отображения:
   - `AllNewsCarousel` («Вся лента») — `true`.
   - `NewsFeed.tsx` (страница «Лента») — `true`.
   - `UnreadNewsCarousel` («Это вы ещё не видели») — `false`.
   - `GlobalNewsCarousel` («Общая лента») — `false`.
2. Запрос лениво загружается через `IntersectionObserver` (`rootMargin: 200px`) и кэшируется в React Query (`['newsChart', article.id]`, `staleTime: 5 мин`).
3. Если у новости есть теги с инструментом (`symbol` или `ticker`+`mic`) — рисуется свёрнутый 5-минутный график высотой 180px.
4. `CandleChart` получает опциональный `markTime` (UTC ISO публикации) и рисует янтарную точку на свече, ближайшей к моменту публикации.
5. Подписи оси и выбор торгового дня используют таймзону биржи инструмента (TZ-3.1).
6. Бэкенд возвращает до 3 инструментов в порядке `matched_tags`; при обработке цикл останавливается после 3 собранных инструментов, чтобы не ходить в Finam за лишними (TZ-3.4).
7. Если инструментов несколько — табы переключения по тикеру.
8. Если новость вне сессии — пометка «вне сессии — показан ближайший день YYYY-MM-DD» и точка не рисуется.
9. **Компактные поля графика (TZ-3.8):** `CandleChart` использует `grid.left: 30, grid.right: 6` вместо `56/16`. Поле свечей в карточке 243px растёт с ~171px до ~207px (+21%), подписи цен слева остаются читаемыми и не перекрывают свечи.
10. **Тикер в подписи под графиком (TZ-3.9):** подпись имеет вид `{TICKER} · {Биржа} · время биржи`. Тикер выделен `font-semibold` и берётся как `symbol.split('@')[0]` — консистентно с табами переключения инструментов. При переключении табов подпись обновляется.

### Кэширование ответа `news-chart` (TZ-3.3 / TZ-3.4)

- Бэкенд кэширует полный ответ в памяти процесса (`newsChartCache` в `src/routes/marketPublic.ts`).
- TTL зависит от данных:
  - `60 сек` — инструмент за сегодня в его биржевой таймзоне и `!shifted`.
  - `15 мин` — пустой `instruments: []`.
  - `24 ч` — исторические / сдвинутые данные.
- При превышении 5000 записей вытесняются 20% самых старых.
- Заголовок `X-Cache: hit|miss`.

### Оптимизации рендера (TZ-3.3 / TZ-3.4)

- `CandleChart` обёрнут в `React.memo`.
- Метки осей и `markPoint` мемоизированы через `useMemo`.
- Двойной поиск ближайшей свечи убран.
- Ресайз слушает `ResizeObserver` на DOM-контейнере, cleanup синхронно отключает observer и уничтожает инстанс ECharts при размонтировании.

## Отделение от brokerApi/finamAdapter.ts

Файлы `services/market/finamAuth.ts` и `services/brokerApi/finamAdapter.ts` сознательно
не объединены в общий модуль:

- Маркет-дата — сервисный ключ, публичные котировки, кэширование, другие сценарии отказа.
- Брокерский адаптер — per-user ключ, приватный портфель, обогащение названий бумаг, свои retry-политики.

### Прогрев при старте (TZ-2.14)

В `src/index.ts`, внутри колбэка `app.listen`, сервер fire-and-forget прогревает кэш `/v1/assets`:

```ts
if (process.env.FINAM_MARKET_SECRET) {
  import('./services/market/marketRouter').then((m) =>
    m.getAssets().then((a) => console.log(`[market] assets cache warmed: ${a.length} instruments`))
      .catch((e) => console.warn('[market] assets warmup failed (lazy load will retry):', e.message))
  );
}
```

- Старт сервера не блокируется.
- Без `FINAM_MARKET_SECRET` прогрев пропускается.
- При ошибке прогрева ленивая загрузка при первом запросе остаётся fallback.

## Админ-таба Market Data

Файл фронта: `src/pages/admin/MarketDataTab.tsx`.

Вкладка содержит:
1. **Реестр провайдеров** — Finam (primary) и MOEX ISS (disabled, код сохранён).
2. **Health-check** — живой запрос `quotes/latest SBER@MISX` с latency; в maintenance-окно
   отображается как жёлтое «ожидаемо».
3. **Таймзоны бирж** (TZ-3.1) — сворачиваемый блок с таблицей `MIC | Биржа | Таймзона` и
   жёлтой плашкой fallback-MIC из `warnings`.
4. **Тест-запрос свечей** — выбор тикера, биржи (алиасы + 38 MIC из Finam) и таймфрейма
   (`daily` / `m5`), результат с `provider: "finam"`.
5. **Автокомплит тикеров** — локальный поиск по кэшированному `/v1/assets`, debounce 300 мс,
   `< 2` символов не ищет. Выбор варианта подставляет тикер и биржу в тест-форму.
6. **Обновить справочник** — ручной сброс кэша `/v1/assets`.

### Resolve-first + MIC passthrough

Flow табы построен на resolve-first:
- админ вводит тикер в автокомплите;
- система находит бумагу и её MIC;
- клик автозаполняет форму тест-запроса;
- если MIC покрыт алиасом (MISX/XNGS/XNYS) — используется алиас, иначе — сам MIC.

Роутер (`marketRouter.ts`) пропускает любой валидный MIC к Finam-адаптеру через
`resolveProvider()` / `resolveMic()`, поэтому ручной ввод MIC тоже работает.

## Потребители роутера: графики еженедельного отчёта (ТЗ-191)

Эндпоинты `GET /api/reports/weekly/:id/chart` и `GET /api/reports/weekly/current/chart`
(`src/routes/reports.ts`) вызывают `getIntraday5minRange(mic, ticker, d0, d1)` с окном
7 дней недели отчёта. Ticker/MIC берутся **строго из данных тега** из payload отчёта
(SSRF-гард — пользовательский ввод в маркет-запрос не попадает). Деградация:
200 `{chart: null}` / `{chart: null, reason: 'market_unavailable'}`. Поведение роутера
не меняется. Подробности — [docs/weekly-report.md](weekly-report.md), п.8.

## Связанные файлы

- `pulse-backend/src/routes/marketPublic.ts`
- `pulse-backend/src/routes/market.ts`
- `pulse-backend/src/services/market/marketRouter.ts`
- `pulse-backend/src/services/market/finamMarketAdapter.ts`
- `pulse-backend/src/services/market/exchangeTimezones.ts`
- `pulse-backend/src/routes/reports.ts` (графики еженедельного отчёта)
- `pulse-frontend/src/components/NewsCard.tsx`
- `pulse-frontend/src/components/NewsReactionChart.tsx`
- `pulse-frontend/src/components/CandleChart.tsx`
- `pulse-frontend/src/pages/admin/MarketDataTab.tsx`

> Смежный контур: **TimeMachine (ТЗ-278)** — потоковая WSS-фабрика данных (крупные заявки стакана `level2monsters` и лидеры `leaders`), admin-only, in-memory без записи в БД. Документация — [`docs/timemachine.md`](timemachine.md).

## Smoke-тест

```bash
FINAM_MARKET_SECRET=tapi_sk_... npx ts-node --transpile-only src/scripts/testFinamMarket.ts
```

## Ручки рыночных данных (ТЗ-280)

Read-only ручки `/api/market/search|candles|quote`. Изначально созданы для RU-коннектора терминала dsh-trading (ТЗ-282); **терминал свёрнут 25.12.2026, ручки остаются работать** как платформа рыночных данных (потребители — продуктовые фичи PULSE). Монтированы в `marketPublicRoutes`. **Авторизация: обязательный JWT (`authMiddleware`) + тарифный гейт** — фича-флаг `ai_fund` (только premium/club; `src/middleware/requireFeatureGate.ts` — обобщение `requirePremium`). Аноним → 401, Free/Pro → 403 (upgrade-поля).

| Ручка | Контракт | Кэш |
|---|---|---|
| `GET /api/market/search?q=&limit=` | `{results:[{symbol:"SBER@MISX",ticker,name,mic,exchange,market,source:"finam",isin}]}`, 4 группы совпадений как в admin-поиске, limit ≤ 15 | 15 мин, `X-Cache` |
| `GET /api/market/candles?symbol=&tf=daily\|w\|m5&limit=&date=` | `{provider,currency,candles:[{time,open,high,low,close,volume}]}`; `tf=m1` → 400 `unsupported_tf`; `date` опционален для m5 (дефолт — последний будний день, см. Задачу 4 ТЗ-280) | 60 с, `X-Cache` |
| `GET /api/market/quote?symbol=` | `{price,changePct,currency,asOf,provider}`; серверный кэш отсутствует (адаптерный TTL_PRICE_MS=120 с) | — |

- Данные — только через discovery-хелперы/методы `marketRouter` (адаптер напрямую не импортируется).
- Ошибки — только через `sendMarketError`: 400 (`finam_bad_exchange`/валидация), 404 `finam_not_found`, 503 `finam_no_key|finam_maintenance|finam_rate_limited|finam_auth_failed`, 502 прочее; 401 без JWT; 403 без флага (`upgrade_required/min_plan/min_price`).
- Сервисный доступ терминала — долгоживущий JWT сервисной учётки (ТЗ-280 §5.5).
- Этап 2 (отчёты/уведомления/история) — ТЗ-284.
