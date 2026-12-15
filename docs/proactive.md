# Proactive engine — проактивный поиск новостей по тегам (ТЗ-265, ранее ТЗ-256 v12)

> Дата: 2026-12-12
> Бэкенд: `src/services/proactiveEngine.ts`, `src/services/proactiveSettings.ts`, `src/services/safeFetch.ts`
> Миграция: `src/migrations/proactive_v1.sql` → `POST /migrate-proactive?secret=KEY`
> Фронтенд: `src/pages/admin/RadarTab.tsx`, блок в `TagDetailModal.tsx`, чип «Радар» в `NewsFeed.tsx`
> Статус: ✅ реализовано и проверено на проде (`040bf44` backend, `868adfc` frontend).

---

## 1. Назначение и границы

Пассивный `NewsSourceManager` (RSS + Finnhub каждые 5 минут) приносит только то, что отдали агрегаторы. Proactive engine ищет новости **под конкретный тег** (`user_defined_tags.proactive_enabled = TRUE`), проверяет находки и кладёт в общий пул `news` с точной привязкой `matched_tags = [tag_id]` и `news_tag_links.link_source = 'proactive'`.

Блок изолирован:
- `NewsSourceManager`, `llm/settings.ts`, реестр адаптеров ТЗ-217 и тип `SearchSource` не изменяются.
- Единственная запись в пул — INSERT в `news` (`source='proactive'`, `source_type='api_search'`, `source_id='proactive'`).
- Реверт: выключить теги / остановить cron — уже сохранённые новости остаются валидными записями пула.

## 2. Конвейер одного забега (`runProactiveCycle`)

1. **Очередь:** `proactive_enabled = TRUE` и `proactive_last_run_at IS NULL OR < NOW() - interval_min`, сортировка `last_run_at ASC NULLS FIRST` (форма `IS NOT NULL` едина для PG/SQLite), `LIMIT tags_per_run`. Module-level `isRunning` + распределённый `cron_locks('proactive-engine')` (TTL 10 мин). Дедлайн цикла — 8 минут (проверяется и между тегами, и внутри циклов находок/RSS через `shouldStop`). В начале забега `lastResult` и `lastError` сбрасываются.
2. **Запрос (`buildProactiveQuery`):** шаблон `query_template` с плейсхолдерами `{tag_name} {ticker} {synonyms} {prompt}` (`synonyms` — первые 3 из `synonyms_ru`), схлопывание пробелов, cap **500 символов**. Пустой запрос → служебная запись `skipped_empty_query` (`provider='-'`).
3. **Каскад поиска** (остановка на первой непустой выдаче; ошибка канала логируется и переключает на следующий):
   - Шаг 1: `webSearch({ task: 'ProactiveSearch' })` (активный адаптер, usage автоматически).
   - Шаг 2: другой сконфигурированный search-адаптер (`adapter.search` + ручной `recordUsage` с `searchCalls=1`).
   - Шаг 3: `yandexSearch(query, 'SEARCH_TYPE_RU')` (`engine='yandex_ru'`, `date` из XML при наличии). Если ни один сконфигурированный канал не завершился штатно (`anyChannelOk === false`) → `tag_error` для тега.
4. **Свежесть (линия 1):** `max_result_age_days > 0` и валидная `date` старше порога → молча пропускается. `date = null` / NaN → идёт к гейту.
5. **Проверка находки (последовательно):**
   - `blocked_domains` (строковая проверка `host === d || host.endsWith('.'+d)`) **до сети** → `rejected_unreachable` (`blocked domain`).
   - `safeFetch` (SSRF): схема `http/https`, DNS-резолв всех адресов + проверка приватных/служебных CIDR (включая `0.0.0.0/8`, CGNAT, IPv4-mapped IPv6 `::ffff:`), проверенный IP передаётся в сокет через кастомный `lookup` (анти-TOCTOU), ручные редиректы ≤ 5 (каждый хоп проверяется). Общий дедлайн (`deadlineAt`) действует на всю цепочку запрос + чтение тела + редиректы (защита от slow-drip), а при превышении `maxBodyBytes` промис явно отклоняется (`body too large`), не зависая. Для проверки находок тело не скачивается (`res.destroy()` после заголовков); финальный ответ не 2xx (`isHttpSuccess`) → `rejected_unreachable` (`HTTP <status>`), на дедуп и платный гейт находка не идёт.
   - **Дедуп до платного гейта:** три индексных запроса (`url`, `content_hash = sha256(title+'\n'+snippet)`, `url_normalized`). При совпадении → `rejected_duplicate` (`score = NULL`, гейт не вызывается), `all_sources` не трогаем, но тег привязываем (`matched_tags` + `news_tag_links`).
   - **LLM-гейт (`ProactiveGate`):** `chat({ json: true, timeoutMs: 20000, maxRetries: 0 })`, контекст = `proactive_prompt || description_ru || tag_name`, вход = заголовок + сниппет + дата. Строгий JSON `{score, reason}`, валидация `Number.isFinite` + clamp `0..100`, один повтор при невалидном JSON. Ниже `score_threshold` или `score = NULL` → `rejected_low_score`.
   - **Вставка:** `title_original`, `summary_original (≤2000)`, `all_sources=[domain]`, `published_at = min(date, NOW())` (даты из будущего клампятся), `needs_translation = TRUE`, `sentiment_source = NULL`. Язык по кириллице: RU → `title_ru/summary_ru` заполнены, `lang_original='ru'`; иначе `lang_original='en'`, `title_ru=NULL`. Это гарантирует, что `NewsProcessor` (`newsProcessor.ts:249`) возьмёт статью, посчитает сентимент, `tag_impact`, `slug` и отправит пуш.
   - **Гонки:** `ON CONFLICT (url)` мёржит `EXCLUDED.all_sources` и `matched_tags` (не перезаписывая `source` и `fetched_at`); `xmax <> 0` и catch `23505` → повторный SELECT → `rejected_duplicate` с привязкой тега.
6. **RSS-канал:** explicit `proactive_rss` или автообнаружение `/feed`, `/rss`, `/news/rss`, `/rss.xml` по всем `websites[]` через `fetchSingleRSS` + `safeFetch` (без записи в `rss_source_meta`).
   - Победивший URL сохраняется в `proactive_rss` движком напрямую.
   - Валидный фид без новых статей → 0 находок, без лога.
   - Только 404/410 или не-XML при автообнаружении → `rss_not_found` + негатив-кэш 7 дней в `proactive_log`; временные 5xx и сетевые сбои → `rss_fetch_fail` без 7-дневного бана.
   - Сбой explicit-фида → служебный `rss_fetch_fail`, поле не очищается.
7. **Финал тега:** `proactive_last_run_at = NOW()` обновляется всегда (включая `skipped_empty_query` и `tag_error`). При `accepted > 0` → `broadcastRefresh()`.

### TLS российских сайтов
`safeFetch` использует строгую проверку сертификатов (`rejectUnauthorized` не отключается) с дополнительным корнем `RUSSIAN_TRUSTED_CA_PEM` (`services/market/russianTrustedCa.ts`, как у MOEX ISS) — иначе сайты на национальной TLS-цепочке Минцифры (`sberbank.ru`, `tbank.ru` и др.) падали бы с `SELF_SIGNED_CERT_IN_CHAIN`. Сайты с неполной цепочкой на их сервере (без intermediate CA, например `acra-ratings.ru`) честно получают `rejected_unreachable`.

## 3. Хранилище

- **`user_defined_tags`:** `proactive_enabled` (bool, default false), `proactive_prompt` (text ≤ 2000), `proactive_rss` (text ≤ 500), `proactive_last_run_at`, `proactive_last_found_at` (timestamptz). Все плоские — переживают re-enrichment.
- **`proactive_log`:** `id, run_id, tag_id, provider(20), query, found_url, found_title, decision(30), score, news_id, error, created_at (timestamptz)`.
  - Индексы: `(tag_id, created_at DESC)`, `(run_id)`, `(created_at DESC)`.
  - Findings-решения (знаменатель accept rate): `accepted`, `rejected_duplicate`, `rejected_low_score`, `rejected_unreachable`, `rejected_fetch_fail`.
  - Служебные (вне accept rate): `rss_not_found`, `rss_fetch_fail`, `skipped_empty_query`, `tag_error`.
- **Индексы `news`:** `idx_news_url_normalized (url_normalized)` (неуникальный!), частичный `idx_news_proactive_published (published_at DESC) WHERE source = 'proactive'`.
- **KV `_llm_settings` (префикс `proactive.`, кэш 30 с, защита от гонки чтения/записи):**
  `tags_per_run` (10, 1..50), `interval_min` (240, 5..10080), `score_threshold` (60, 0..100), `blocked_domains` (≤20), `query_template` (`{tag_name} {synonyms} {prompt}`), `results_per_query` (10, 1..20), `max_result_age_days` (7, 0..90). Env `PROACTIVE_*` — только дефолты.

## 4. API

Все `/api/admin/proactive/*` — за `adminMiddleware`:

| Метод | Путь | Описание |
|---|---|---|
| `POST` | `/api/admin/proactive/run` | Асинхронный запуск под общим cron-локом → `202 {started:true}` или `409 {error:'already_running'}` |
| `GET` | `/api/admin/proactive/status` | `{running, started_at, run_id, last_result, last_error}` (фронт опрашивает каждые 5 с) |
| `GET` / `PUT` | `/api/admin/proactive/settings` | Чтение / частичное обновление 7 настроек (400 `{error, field}` при невалидном поле) |
| `GET` | `/api/admin/proactive/stats` | Все теги: enabled, даты забегов, `subscribers_count`, метрики 7д и 30д |
| `GET` | `/api/admin/proactive/log?limit=50&tag_id=&decision=` | Журнал находок (limit 1..100, whitelist `decision`) |
| `GET` | `/api/admin/tags/:tagId/proactive-autofill` | Детерминированный промпт из карточки тега (без LLM) |
| `GET` / `PUT` | `/api/admin/tags/:tagId` | Возвращают и принимают `proactive_*`; GET дополнительно отдаёт `proactive_summary` |
| `GET` | `/api/news?all=true&source=proactive` | Фильтр ленты (также `/api/news/tags/:tagId` и `/api/news/tags/:tagId/unread`) |

## 5. Cron и эксплуатация

- Крон `startProactiveCron` (`*/30 * * * *`) регистрируется только при `PROACTIVE_ENABLED=true` (по умолчанию выключен). Ручной запуск из админки работает независимо от рубильника.
- Вкладка админки `/admin?tab=radar`: настройки с клиентской и серверной валидацией, запуск с polling 5 с (`last_error` имеет приоритет над `last_result`), добавление любого тега через поиск (outside-click/Escape), предупреждение при `subscribers_count = 0` (в `/feed` новость видна только подписчикам тега), журнал с раскрытием текста ошибки по тапу на бейдж и локальным открытием `NewsDetailModal`. После закрытия карточки тега таблица перечитывается (`refreshKey`).
- В пользовательской ленте `/feed` чип «Радар» (`focusable`, доступен с пульта Android TV) фильтрует все три ветки загрузки; при текстовом поиске чип переходит в «приостановленное» состояние (поиск идёт по всем источникам, повторный клик снимает чип).
- На карточках (`max-w-[130px]` + `title`) и в модалке новости вместо технического `proactive` выводится «Радар · {домен}» (`displayNewsSource`).

## 6. Проверки

- Backend: `npx tsc --noEmit`, `USE_SQLITE=true npx ts-node --transpile-only src/tests/proactiveEngine.tz256.test.ts` (58 кейсов, включая slow-drip дедлайн, лимит тела и SSRF-обходы на локальном HTTP-сервере), `npm run verify:db:schema`.
- Frontend: `npx tsc --noEmit`, `npx vitest run src/` (`feedParams.test.ts`, `newsSource.test.ts`, `newsfeedRadar.tz256.test.tsx`, `radartab.tz256.test.tsx`).
- Прод: `POST /migrate-proactive` (идемпотентен) → `probe_tz256.sql` (7 KV-ключей, accept rate совпадает с `/stats`).
