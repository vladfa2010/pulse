# Админка — таба «Провайдеры» (ТЗ-217)

> Дата: 2026-12-06
> Коммиты: backend `fd1db72` → `ea90a32` → `d73e091` → `7aa49cb`, frontend `8444e0e` → `14b64dd`

## Обзор

Таба «Провайдеры» — центр управления LLM-провайдерами платформы. Позволяет:

- **Переключать активного LLM-провайдера** (Kimi ↔ DeepSeek) в рантайме, без деплоя
- **Проверять соединение** с каждым провайдером (тестовый вызов)
- **Включать/выключать DeepSeek-поиск** в фактчеке (A/B)
- **Просматривать статус голосовых провайдеров** (MiniMax — справочно)

Все LLM-вызовы бэкенда (21 точка: перевод, сентимент, теги, саммари, фактчек-префильтр, кластеризация, сводки бакетов и др.) идут через единый клиент и подчиняются выбору активного провайдера.

---

## Архитектура

### Паттерн адаптеров (D1)

```
┌─────────────────────────────────────────────────────────┐
│                    client.ts                             │
│  chat() / chatAs() / webSearch() / withLlmRetry()       │
│  (провайдер-агностичный, без имён и URL)                 │
└──────────────────────┬──────────────────────────────────┘
                       │
              ┌────────▼────────┐
              │   registry.ts    │
              │  ADAPTERS[]      │
              │  resolveActive() │
              └────────┬────────┘
                       │
          ┌────────────┼────────────┐
          ▼            ▼            ▼
   ┌────────────┐ ┌──────────┐ ┌──────────┐
   │ adapters/  │ │ adapters/│ │ adapters/│
   │ kimi.ts    │ │ deepseek │ │ future   │
   │            │ │ .ts      │ │ .ts      │
   │ base URL   │ │ base URL │ │          │
   │ API key    │ │ API key  │ │          │
   │ models     │ │ models   │ │          │
   │ pricing    │ │ pricing  │ │          │
   │ search     │ │ search   │ │          │
   └────────────┘ └──────────┘ └──────────┘
```

**Добавление провайдера** = новый файл в `adapters/` + одна строка в массиве `ADAPTERS` в `registry.ts`. Всё остальное (клиент, роуты, админ-таб, pricing) менять не нужно.

### Файлы модуля

| Файл | Назначение |
|---|---|
| `src/services/llm/types.ts` | Интерфейсы `LlmAdapter`, `LlmChatOptions`, `LlmChatResult`, `SearchSource`, `LlmPricing` |
| `src/services/llm/adapters/kimi.ts` | Адаптер Kimi (Moonshot): chat, search ($web_search), extractFileText (Files API), pricing |
| `src/services/llm/adapters/deepseek.ts` | Адаптер DeepSeek: chat, search (/v1/tools/search), pricing |
| `src/services/llm/registry.ts` | Реестр адаптеров: `listAdapters()`, `getAdapter(id)`, `resolveActiveAdapter()` |
| `src/services/llm/client.ts` | Единый клиент: `chat()`, `chatAs()`, `webSearch()`, `withLlmRetry()` |
| `src/services/llm/settings.ts` | Рантайм-настройки в БД (`_llm_settings`): активный провайдер, флаг deepseek-поиска |
| `src/services/llm/pricing.ts` | Расчёт стоимости через `pricing()` адаптера |
| `src/services/voice/types.ts` | Интерфейс `VoiceAdapter` (D7) |
| `src/services/voice/registry.ts` | Реестр голосовых адаптеров |
| `src/services/voice/adapters/minimax.ts` | Адаптер MiniMax (фасад, импорт констант из `config/radio.ts`) |
| `src/routes/adminLlm.ts` | Админ-эндпоинты (4 роута) |
| `pulse-frontend/src/pages/admin/ProvidersTab.tsx` | UI табы |

---

## Провайдеры

### Kimi (Moonshot) — дефолтный

| Параметр | Значение |
|---|---|
| id | `kimi` |
| Модель по умолчанию | `kimi-k2.6` (env `KIMI_MODEL`) |
| Фактчек-модель | `kimi-k2.6` (env `FACT_CHECK_MODEL`) |
| Base URL | `https://api.moonshot.ai/v1` (env `KIMI_BASE_URL`) |
| Ключ | env `KIMI_API_KEY` |
| Поиск | `$web_search` (builtin_function, forced tool_choice) |
| Files API | `POST /files` + `GET /files/{id}/content` (D8: Kimi-only) |
| Pricing | input $0.95/M, output $4.00/M, search $0.005/call |

### DeepSeek — второй провайдер

| Параметр | Значение |
|---|---|
| id | `deepseek` |
| Модель по умолчанию | `deepseek-flash` (env `DEEPSEEK_MODEL`) |
| Доступные модели | `deepseek-flash`, `deepseek-v4-pro` |
| Base URL | `https://api.deepseek.com/v1` |
| Ключ | env `DEEPSEEK_API_KEY` |
| Поиск | `POST /v1/tools/search` (до 50 результатов, rerank_score ≥ 1.5) |
| Files API | нет (undefined) |
| Pricing | input $0.30/M (peak), output $1.20/M (peak), search $0.00075/call |

**Экономия против Kimi:** в 3,2 раза дешевле в пике, в 6,3 — вне пика (off-peak: вне 01:00–04:00 и 06:00–10:00 UTC пн–пт, выходные — тоже off-peak, цены вдвое ниже).

**Особенности DeepSeek:**
- `thinking: { type: 'disabled' }` — формат идентичен Kimi (подтверждено живым вызовом)
- Пустой `content` → один повтор, затем throw (D6)
- Search: HTTP 429 → backoff до 3 попыток; пустой `results` → `[]` (не биллится)
- Лимиты конкурентности: 2500 (flash) / 500 (v4-pro) одновременных запросов на аккаунт

### MiniMax — голосовой провайдер (справочно)

| Параметр | Значение |
|---|---|
| id | `minimax` |
| TTS-модель | `speech-2.8-hd` (env `MINIMAX_TTS_MODEL`, импорт из `config/radio.ts`) |
| Чат подкаста | env `MINIMAX_CHAT_MODEL` |
| Ключ | env `MINIMAX_API_KEY` |
| Выбор | недоступен (`selectable: false`) — единственный голосовой провайдер |

---

## Рантайм-настройки (БД)

Таблица `_llm_settings` (key-value, lazy CREATE IF NOT EXISTS, кэш 30 с):

| Ключ | Дефолт | Описание |
|---|---|---|
| `provider` | `'kimi'` | id активного LLM-адаптера из реестра |
| `factcheck_deepseek_search` | `'false'` | движок deepseek в multi-engine поиске фактчека (D3) |

**Fail-closed:** id не найден в реестре или таблица пуста → адаптер `kimi`. Валидация значения — по ключам реестра на запись (route не хардкодит список).

---

## API-эндпоинты

Все роуты за `adminMiddleware` (перепроверка `is_admin` в БД на каждый запрос) + `adminLimiter`.

### `GET /api/admin/llm/providers`

Список всех провайдеров (LLM + voice). Перебором реестров, без хардкода имён.

**Ответ:**
```json
{
  "llm": {
    "active": "kimi",
    "factcheckDeepSeekSearch": false,
    "providers": [
      {
        "id": "kimi",
        "label": "Kimi (Moonshot)",
        "keyConfigured": true,
        "models": ["kimi-k2.6"],
        "defaultModel": "kimi-k2.6",
        "hasSearch": true,
        "pricing": { "inputUsdPerM": 0.95, "outputUsdPerM": 4.0, "searchUsdPerCall": 0.005 }
      },
      {
        "id": "deepseek",
        "label": "DeepSeek",
        "keyConfigured": true,
        "models": ["deepseek-flash", "deepseek-v4-pro"],
        "defaultModel": "deepseek-flash",
        "hasSearch": true,
        "pricing": { "inputUsdPerM": 0.3, "outputUsdPerM": 1.2, "searchUsdPerCall": 0.00075 }
      }
    ]
  },
  "radio": {
    "active": "minimax",
    "selectable": false,
    "providers": [
      {
        "id": "minimax",
        "label": "MiniMax",
        "keyConfigured": true,
        "ttsModel": "speech-2.8-hd",
        "chatModel": "MiniMax-M2.5",
        "hasChat": true
      }
    ]
  }
}
```

Значения ключей **никогда не возвращаются** — только `keyConfigured` (boolean).

### `PUT /api/admin/llm/providers/active`

Смена активного LLM-провайдера.

**Body:** `{ "provider": "deepseek" }`

**Валидация:** через `getAdapter(body.provider)` — unknown id → 400; голосовые id → 400.

**Ответ:** `{ "ok": true, "active": "deepseek" }`

**Аудит:** `[AdminLlm] Active provider changed to 'deepseek' by admin <userId>`

### `PUT /api/admin/llm/factcheck-deepseek-search`

Тумблер DeepSeek-поиска в фактчеке (D3).

**Body:** `{ "enabled": true }`

**Ответ:** `{ "ok": true, "factcheckDeepSeekSearch": true }`

При `true` — движок `deepseek` исполняется параллельно с kimi/yandex/serper в multi-engine поиске фактчека. При `false` (дефолт) — движок не исполняется и не показывается в статусах.

### `POST /api/admin/llm/test`

Проверка соединения с конкретным провайдером (C1).

**Body:** `{ "provider": "deepseek", "model?: "deepseek-flash" }`

**Ответ (успех):**
```json
{
  "available": true,
  "provider": "deepseek",
  "model": "deepseek-flash",
  "response": "OK",
  "usage": { "input": 8, "output": 1 }
}
```

**Ответ (ошибка):**
```json
{
  "available": false,
  "provider": "deepseek",
  "error": "Insufficient balance (402)",
  "status_code": 402
}
```

Таймаут: 10 с. Сообщение: `Say "OK"`, maxTokens: 10.

### `GET /test-model` (публичный, расширен)

Параметр `?provider=<id>` — тест конкретного адаптера. Без параметра — активный провайдер из настройки.

```
GET /test-model                    → активный провайдер
GET /test-model?provider=kimi     → kimi-k2.6
GET /test-model?provider=deepseek → deepseek-flash
GET /test-model?provider=unknown  → 400
```

### `GET /debug-env` (за debug-secret)

Провайдер-агностичный список из реестров:
```json
{
  "providers": {
    "llm": [
      { "id": "kimi", "key_set": true, "key_length": 51, "key_prefix": "sk-BbahFeXI3...", "model": "kimi-k2.6" },
      { "id": "deepseek", "key_set": true, "key_length": 35, "key_prefix": "sk-0efbf4a16...", "model": "deepseek-flash" }
    ],
    "voice": [
      { "id": "minimax", "key_set": true, "model": "speech-2.8-hd" }
    ]
  }
}
```

---

## Покрытие LLM-вызовов (реестр 2.1)

Все 21 LLM-вызов бэкенда идут через `client.chat()` и подчиняются выбору активного провайдера:

| # | Метод | Файл | Retry | Параметры |
|---|---|---|---|---|
| A1 | translateWithKimi | translate.ts | да (3) | batch 3, temp 0.6, maxTokens 4000, 60с |
| A2 | callLLMForTags | smartTagMatcher.ts | нет | temp 0.6, maxTokens 200, json, 30с |
| A3 | callLLMForTagsBatch | smartTagMatcher.ts | да (3) | temp 0.6, maxTokens 200×n, json, 30с |
| A4 | getRelatedTags | smartTagMatcher.ts | нет | temp 0.6, maxTokens 150, json, 15с |
| A5 | analyzeSentimentBatchChunk | smartTagMatcher.ts | да (3) | temp 0.6, maxTokens 200×n, json, 30с |
| A6 | analyzeTagImpactBatchChunk | smartTagMatcher.ts | да (3) | temp 0.6, maxTokens 300×n, json, 30с |
| A7 | analyzeUnifiedBatchChunk | smartTagMatcher.ts | да (3) | temp 0.6, maxTokens **3000×n**, json, 60с |
| A8 | enrichTagViaLLM раунд 1 | tagManager.ts | да (3) | webSearch() вместо forced $web_search |
| A9 | enrichTagViaLLM раунд 2 | tagManager.ts | да (3) | chat json, 2000, 30с |
| A10 | detectTagTypeViaLLM | tagManager.ts | нет | maxTokens 10, без json, 10с |
| A11 | verifyPair | clusterVerifier.ts | нет | temp 0.6, maxTokens 512, json, 60с |
| A12 | runStoryGrouping | storyGrouper.ts | нет | temp 0.6, maxTokens 4000, json, 180с |
| A13 | analyzeAndStore | viralityAnalytics.ts | нет | temp 0.6, maxTokens 2000, json, 60с |
| A14 | llmRankBatch | education/match.ts | нет | temp 0.6, maxTokens 1024, json, 60с |
| A15 | callKimi weekly | weeklySummaryAI.ts | нет | temp 0.6, maxTokens 600, 180с, compact-retry |
| A16 | callSummaryLLM | userSummary.ts | нет | temp 0.6, maxTokens 600, 30с |
| A17 | generateGlobalSummary | globalSummary.ts | нет | temp 0.6, maxTokens 600, 180с |
| A18 | globalSummary compact-retry | globalSummary.ts | нет | retry при 400 с ужатым промптом |
| A19 | nameTopicWithLlm | cron.ts | нет | temp 0.6, maxTokens 500, json, 60с |
| A20 | /test-model | index.ts | нет | chatAs, maxTokens 10, 10с |
| A21 | callLlm bucketSummary | bucketSummary.ts | нет | temp 0.6, maxTokens 500, 30с |
| B2 | prefilterVerifiableText | factCheckRequests.ts | нет | temp 0, maxTokens 10, 30с, fail-open |

**Retry-дисциплина:** ровно 7 вызовов с `withLlmRetry` (A1, A3, A5–A9). Остальные — одиночная попытка, ошибка обрабатывается локально (fail-open/fail-closed/compact-retry).

**Что НЕ мигрировано (осознанно):**
- `factCheck.ts` kimiChat (B1) — пайплайн V4, отдельная правка
- Kimi Files API (B3) — D8: Kimi-only, через `kimiAdapter.extractFileText`
- Radio/MiniMax (TTS, подкаст) — D7: VoiceAdapter, не LLM
- Embeddings (TEI) — self-hosted, не LLM

---

## 4 gate'а доступности

Все проверки `!!KIMI_API_KEY` заменены на `listAdapters().some(a => a.isConfigured())`:

| Файл | Строка | Назначение |
|---|---|---|
| `cron.ts` | :353 | deferred processor (retry failed articles) |
| `newsProcessor.ts` | :357 | sentiment dedup |
| `adminLegacy.ts` | :223 | manual retry |
| `user.ts` | :794 | advisor summaries |

При переключении на deepseek с снятым `KIMI_API_KEY` все 4 gate'а продолжают работать (deepseek configured → true).

---

## Атрибуция провайдера

### `news.llm_provider`

Колонка `VARCHAR(20) DEFAULT 'kimi'` в таблице `news`. Пишется при ошибке LLM:
- UPDATE при ошибке → `llm_provider = <id активного адаптера>`
- UPDATE при успехе → `llm_provider = NULL` (вместе с `llm_error`)

Читается в `/api/admin/llm-errors` → таб «LLM Metrics» фронта. Старые строки — `'kimi'` (корректно).

### `fact_check_sessions.llm_provider`

Колонка `VARCHAR(20) DEFAULT 'kimi'` в таблице `fact_check_sessions`. Аудит-провайдер сессии фактчека.

### Аудит в cron-задачах

`weeklySummaryAI` и `weeklyReportGenerate` возвращают поле `provider` (id фактического адаптера) в результатах.

---

## DeepSeek-поиск в фактчеке (D3)

При `factcheck_deepseek_search = true`:
- Движок `deepseek` исполняется параллельно с kimi/yandex/serper
- Вызов через `deepseekAdapter.search()` напрямую (НЕ через активный адаптер)
- Источники получают `engine: 'deepseek'`
- В `EngineStatus` появляется запись `{ engine: 'deepseek', status: 'ok'|'error', sources: N }`
- Фронт отображает иконку 🐋 и лейбл «DeepSeek»

При `false` (дефолт): движок не исполняется и не показывается.

**Включение:** таб «Провайдеры» → тумблер «DeepSeek-поиск в фактчеке». Рекомендуется после A/B сравнения качества сниппетов.

---

## Как добавить нового провайдера

1. Создать файл `src/services/llm/adapters/<name>.ts` с реализацией интерфейса `LlmAdapter`:
   ```ts
   import type { LlmAdapter } from '../types';
   export const myAdapter: LlmAdapter = {
     id: 'myprovider',
     label: 'My Provider',
     isConfigured: () => !!process.env.MYPROVIDER_API_KEY,
     defaultModel: () => process.env.MYPROVIDER_MODEL || 'model-v1',
     availableModels: () => ['model-v1', 'model-v2'],
     chat: async (opts) => { /* OpenAI-совместимый вызов */ },
     search: async (query, count, task) => { /* опционально */ },
     pricing: () => ({ inputUsdPerM: 0, outputUsdPerM: 0, searchUsdPerCall: 0 }),
   };
   ```
2. Добавить одну строку в `registry.ts`:
   ```ts
   import { myAdapter } from './adapters/myprovider';
   const ADAPTERS: LlmAdapter[] = [kimiAdapter, deepseekAdapter, myAdapter];
   ```
3. Добавить ключ в `.env`: `MYPROVIDER_API_KEY=...`

Всё остальное (клиент, роуты, админ-таб, pricing, gates, /debug-env) подхватит новый провайдер автоматически через реестр.

---

## UI табы «Провайдеры»

### Секция LLM

- **Карточки провайдеров** — перебором `data.llm.providers`, без хардкода имён в JSX
- Каждая карточка: label, статус ключа (✓/✗), модели, цены, кнопки
- **Активный провайдер** — подсвечен рамкой `#00D4FF` и бейджем «Активен»
- **«Сделать активным»** — `PUT /providers/active`, disabled без ключа
- **«Проверить»** — `POST /test`, инлайн-результат (✓ model: response / ✗ error)
- **Тумблер «DeepSeek-поиск в фактчеке»** — с подписью «выкл. по умолчанию; включать после A/B»

### Секция «Радио (голос)»

- Карточки голосовых провайдеров — справочно
- TTS-модель, чат подкаста, статус ключа
- При `selectable: false` — инфо-плашка «Единственный голосовой провайдер — выбор недоступен»

---

## Env-переменные

| Переменная | Описание | Дефолт |
|---|---|---|
| `KIMI_API_KEY` | Ключ Kimi (Moonshot) | — |
| `KIMI_MODEL` | Модель Kimi | `kimi-k2.6` |
| `KIMI_BASE_URL` | Base URL Kimi | `https://api.moonshot.ai/v1` |
| `FACT_CHECK_MODEL` | Модель фактчека | `kimi-k2.6` |
| `DEEPSEEK_API_KEY` | Ключ DeepSeek | — |
| `DEEPSEEK_MODEL` | Модель DeepSeek | `deepseek-flash` |
| `MINIMAX_API_KEY` | Ключ MiniMax (голос) | — |
| `MINIMAX_TTS_MODEL` | TTS-модель MiniMax | `speech-2.8-hd` |
| `MINIMAX_CHAT_MODEL` | Модель чата подкаста | — |

---

## Операционные замечания

- **Баланс DeepSeek:** пополнение только за свой счёт; 402-guard (без ретрая) и эдвайзер в админ-табе при 402
- **Баланс Kimi:** при исчерпании — HTTP 429 suspended; переключение на DeepSeek решает проблему мгновенно
- **Пик/off-peak DeepSeek:** учёт консервативен (peak-цены); off-peak вдвое дешевле + выходные/китайские праздники — тоже off-peak
- **Переключение провайдера:** мгновенное (кэш настроек 30 с), без деплоя и рестарта
- **Откат:** один `PUT /providers/active {"provider":"kimi"}` — все вызовы вернутся на Kimi
