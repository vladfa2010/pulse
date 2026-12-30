# Радио — персональное радио инвестора

Голосовой рендер поверх существующих данных Pulse: радио не производит контент,
а озвучивает то, что уже есть в тексте — непрочитанные новости юзера по его
тегам, инвест-пояснения (`tag_impact[].reasoning`), персональное/глобальное
саммари, календарь, котировки наблюдения.

Продуктовый контекст — `RADIO.md` (в пакете радио у владельца, v4).
ТЗ: **ТЗ-42 (backend)** ✅ · **ТЗ-43 (страница и данные)** ✅ ·
**ТЗ-44 (UI и голос)** ✅ · **ТЗ-45 (флаги в БД + админка)** ✅ ·
**ТЗ-46 (kill-switch сервиса)** ✅ · **ТЗ-47 (защита от потока «много голосов»)** ✅ ·
**ТЗ-49 (автоплей → SettingsPanel)** ✅ · **ТЗ-50 (синхронизация счётчика
непрочитанных)** ✅ · **ТЗ-53 (порядок блоков в автоэфире)** ✅ · **ТЗ-54
(гарантия порядка саммари + защита от race)** ✅ · **ТЗ-55 (кэш крона
бесплатно + свежий обзор отдельной кнопкой)** ✅ · **ТЗ-56 (watchlist через
Finam: тикеры из активных тегов портфеля)** ✅.
Ревью техлида: `REVIEW_RADIO_TZ42_V31_2026-09-21.md`
(блокеры Б1/Б2 закрыты в ТЗ-42). Аудит ТЗ-56 перед реализацией: 2 критичных
бага в исходном ТЗ (`req.user.id` вместо `userId`, прямой fetch с кукой
вместо api-клиента) — исправлены при реализации.

## Статус

| Этап | Состояние | Дата |
|---|---|---|
| ТЗ-42 backend: TTS-прокси, флаги, SSE из News Processor | ✅ на проде | 2026-09-21 |
| ТЗ-43 frontend: страница `/radio`, адаптеры, хуки | ✅ на проде (коммит `b176c5f` pulse-frontend) | 2026-09-21 |
| ТЗ-44 frontend: перенос UI и голосового движка | ✅ на проде (коммит `3db7434` pulse-frontend) | 2026-09-21 |
| ТЗ-45 флаги в БД `_radio_settings` + таба «Радио» в админке | ✅ на проде (backend `bd879bf`, frontend `fe9841b`) | 2026-09-22 |
| ТЗ-46 kill-switch `service_enabled` вместо `auto_read_enabled` | ✅ на проде (backend `dcceb60`, frontend `14bf695`) | 2026-09-22 |
| ТЗ-47 защита от потока «много голосов»: AUTO-бейдж + лимит очереди + кулдаун (дефолт autoRead был выкл) | ✅ на проде (frontend `08bd1f9`) | 2026-09-23 |
| 2026-09-23: дефолт автоплея снова **вкл** (`autoRead: true`, frontend `9294894`) — решение владельца; защита ТЗ-47 (кулдаун 30 с, лимит 30) сохранена | ✅ на проде | 2026-09-23 |
| ТЗ-49 автоплей перенесён из AdminPanel в SettingsPanel | ✅ на проде (frontend `05fbadb`) | 2026-09-23 |
| ТЗ-50 синхронизация счётчика непрочитанных (invalidate+debounce, focus, staleTime 30 с) | ✅ на проде (frontend `6d44727`) | 2026-09-23 |
| ТЗ-53 порядок автоэфира: приветствие → общее саммари → персональное → топ новостей → календарь | ✅ на проде (frontend `bfed6b5`) | 2026-09-23 |
| ТЗ-54 review-фиксы ТЗ-53: await саммари рынка (Promise из readMarketSummary), guard от двойного ▶ эфир, тест pickedIds | ✅ на проде (frontend `abc665b`) | 2026-09-23 |
| ТЗ-55 саммари рынка из кэша крона (0 LLM, `/summary-global/cached`) + «свежий обзор» отдельной кнопкой | ✅ на проде (backend `c7ecf7a`, frontend `ad614ed`) | 2026-09-23 |
| ТЗ-55 fix: спиннер кэша крона — fetchMarketCached переведён на api-клиент (Bearer; куку authMiddleware не читает) | ✅ на проде (frontend `24ded8f`) | 2026-09-23 |
| ТЗ-56 watchlist котировок через Finam: тикеры активных тегов портфеля, поллинг 60 с, удалён Binance-хук и фейк-sparkline | ✅ на проде (backend `be3c66a`, frontend `6893233`) | 2026-09-24 |
| ТЗ-57 v2 общая сводка как диалог host+guest через Minimax chat (`/api/market/market-dialog`, 6ч кэш, in-flight lock) | ✅ на проде (backend `5ae069d`, frontend `02a90c4`) | 2026-09-24 |
| ТЗ-58 персонажи Михаил/Татьяна, прощание «Продолжаем следить для вас за рынком», max_tokens 4000 | ✅ на проде (backend `640b276`) | 2026-09-24 |
| Hotfix `3fe6938`: парсер снимает `<think>/<answer>` (MiniMax-M2.5 — reasoning-модель) | ✅ на проде | 2026-09-24 |
| ТЗ-59 префетч mp3 диалога + конвейер с единым кешем (0 мс между репликами) | ✅ на проде (frontend `0c80ce4`) | 2026-09-25 |
| ТЗ-61 TTS `speech-02-hd` → `speech-2.8-hd` через env `MINIMAX_TTS_MODEL` | ✅ на проде (backend `77bc128`) | 2026-09-25 |
| ТЗ-61.5 sound tags `<#N#>` паузы (`<#0.5#>` в гостевом CTA `greeting.ts`; защищены от санитайзера в ТЗ-256) | ✅ на проде | 2026-12-11 |
| ТЗ-251/ТЗ-253 виральность и каскады в эфире (`viralAdapter.ts`, сворачивание кластеров, `cascade-chart`) | ✅ на проде | 2026-12-04…06 |
| ТЗ-254 пометка «прочитано» (введена по старту звука; с ТЗ-262 — по завершении карточки), `isCustom` не помечает | ✅ на проде (обновлено ТЗ-262) | 2026-12-06 |
| ТЗ-256 живое открытие эфира: IMOEX (`/api/market/index-quote`), сводки каскадов в приветствии, бакеты, санитайзер чисел/ссылок (`ttsSanitizer.ts`), `plural.ts`, TLS Минцифры для MOEX ISS | ✅ на проде (backend `be71f18`, frontend `7a4c8f6`) | 2026-12-11 |
| ТЗ-257 sentinel-бакет «Вчера» (`older`) исключён из шага «Пока вас не было» | ✅ на проде (frontend `99de7d8`) | 2026-12-11 |
| ТЗ-258 warm-start прелоад стартовых сегментов эфира (≤ 4 mp3 в `mp3Cache` в idle до первого ▶; `openingBlock.ts`, `getMinimaxVoiceParams`) | ✅ на проде | 2026-12-11 |
| ТЗ-261 одно приветствие на эфир: диалог сводки (`radioPodcast.ts`) и персональное саммари (`summary.ts`) начинаются сразу с темы, `helloWord` удалён из `greeting.ts` | ✅ на проде | 2026-12-13 |
| ТЗ-259 качество речи гостя: свои формулировки состояния/счётчика в `buildGreeting` («Собрал N главную новость / главные новости / главных новостей», `pluralMainNews`), новый CTA с `<#0.5#>`, гостевые котировки, кнопка «◉ моё саммари» открыта гостю (`buildGuestPersonalSummary` с финальной CTA входа, без 401 `/user/summary`) | ✅ на проде | 2026-12-13 |
| ТЗ-260 (2026-12-11, гостевой эфир) новости гостя из публичного `GET /api/news/global` (`['radio','feed','global']`), реальный счётчик N в приветствии, очередь по score/кластерам; гостю не шлются `POST /news/:id/read` и `GET /user/summary-global` | ✅ на проде | 2026-12-13 |
| ТЗ-262 автопоток SSE только в активном эфире (`started && !userStopped && current !== null`); пометка «прочитано» по натуральному завершении карточки (`useSpeech.onEntryEnd`), пауза/резюм/скип/стоп не помечают | ✅ на проде | 2026-12-13 |
| ТЗ-263 рамка шага «Пока вас не было»: вводный сегмент «Пока вас не было — пройдусь по времени, что накопилось.» + «<Слот>, пока вас не было, — N …» в каждом слоте (`bucketsAdapter.ts`) | ✅ на проде | 2026-12-14 |
| ТЗ-264 качество речи эфира: ординальные годы со склонением (`yearToOrdinalWords`), ед.ч. каскада при 1 доп. источнике, дедуп префикса заголовка (`textClean.ts` `stripTitlePrefix`), префикс «По вашей теме …» один раз на серию (`getTopUserTheme` + `lastUserThemeRef`), чистка эмодзи/markdown карточек (`cleanRadioText`) | ✅ на проде | 2026-12-16 |
| ТЗ-266 единый статус мини-плеера: `GlobalPlayerBar` показывает и контролирует активный контур (речь → музыка → IDLE), метаданные `currentTrack`, `skip()` трека (fade-out 0,3 с), ♪ = пауза трека | ✅ на проде | 2026-12-16 |

## Матрица переключателей (ТЗ-46)

| Переключатель | Владелец | Где живёт |
|---|---|---|
| Сервис радио целиком (kill-switch) | админ | `_radio_settings.service_enabled` → таба «Радио» |
| Авточтение новостей | юзер | `RadioLocalConfig.autoRead` (localStorage) → SettingsPanel (тумблер «Автоплей новых», ТЗ-49) |
| Провайдер, голоса, режим по умолчанию | админ | `_radio_settings` → таба «Радио» |
| Фоновая музыка между новостями (kill-switch) | админ | `_radio_settings.music_enabled` → таба «Радио» (ТЗ70; вкл локально юзером — иконка ♪/SettingsPanel, `localStorage.pulse_music_enabled`) |
| Режим сессии, browser-голоса, темп | юзер | localStorage/сессия → SettingsPanel |

Эффективное авточтение = только `blocks.autoRead` (юзер, **дефолт
вкл с 2026-09-23**, до этого выкл с ТЗ-47). Серверного флага
авточтения больше нет: серверный `radio_service_enabled=false` → заглушка
«Радио временно отключено» для всех (см. TTS ниже и useSpeech).

## Концепция подачи (как будет выглядеть эфир)

Три режима подачи карточки (реализация — ТЗ-44, здесь — контракт):

| Режим | Структура | Источник «мысли» |
|---|---|---|
| **текст** | 1 сегмент: [перепечатка] + заголовок + саммари + «Оценка N из десяти» | — |
| **мысли** (`reflect`) | 2 сегмента: новость + инвест-пояснение | `tag_impact[].reasoning` по тегам юзера → остальные теги → абзац 2 `sentiment_reasoning` → шаблонный фолбэк |
| **подкаст** | 5 сегментов: ведущий открывает → гость читает → вопрос → гость поясняет → закрытие | та же цепочка |

- **Оценка** — только число из LLM-разбора (`tag_impact[].score`, шкала
  −10…+10): для голоса и чипа берётся `max |score|` по тегам юзера. Цвет числа:
  ≥8.5 красный, ≥7 жёлтый, иначе серый. Словесных категорий нет. Оценки нет
  (LLM-фолбэк пайплайна) — ни чипа, ни фразы: не выдумываем.
- **Перепечатки:** `source_count > 1` → чип «ПЕРЕПЕЧАТКА ×N», диктор
  предупреждает, в счётчике свежих и саммари не участвуют.
- **Прочитанность = озвучка.** Каждая начатая карточка помечается прочитанной
  (`POST /api/news/:id/read`), **включая скипнутые после старта — осознанное
  решение v1, без opt-out** (зафиксировано в RADIO.md §3.1).
- **Пилик:** обычный двухтональный при новой SSE-новости; при оценке ≥8.5 —
  тройной сигнал. Раньше триггером была severity (удалена), теперь граница
  совпадает с красным чипом.

## Архитектура (ТЗ-42, что уже в проде)

```
pulse-backend
├── src/routes/radio.ts            POST /api/radio/tts, GET /api/radio/config
├── src/services/radioSettings.ts  флаги в БД _radio_settings (ТЗ-45): кэш TTL 60с,
│                                  сид дефолтов, whitelist-валидация, upsert PG/SQLite
├── src/services/radioMetrics.ts   in-memory метрики TTS (см. «Эксплуатация»)
├── src/services/newsProcessor.ts  broadcastProcessedArticle() — SSE news ПОСЛЕ UPDATE
├── src/services/sse.ts            payload события news (расширен ТЗ-42)
├── src/middleware/rateLimit.ts    radioTtsLimiter 100/мин per-user,
│                                  adminLimiter 900/15мин (админ-API, 3× apiLimiter)
└── src/index.ts                   app.use('/api/radio', radioRoutes); runRadioMigrations()
```

Зависимости данных (существующие эндпоинты Pulse — НЕ части радио):
`GET /api/news` (непрочитанные по тегам), `POST /api/news/:id/read`,
`GET /api/user/tags`, `GET /api/user/summary`, `GET /api/user/summary-global` (LLM, refresh), `GET /api/user/summary-global/cached` (read-only кэш крона, 204 если нет — ТЗ-55),
`GET /api/market/watchlist-quotes` (котировки наблюдения, auth, ТЗ-56),
`GET /api/calendar`, `GET /api/news/stream` (SSE). Источники контента и их
смыслы — в `cascades.md`, `topics.md`, ARCHITECTURE.md §News. Рынок —
`docs/market-data.md` (единый провайдер Finam, кэши TTL).

## Сквозная логика эфира (2026-09-26, актуальная)

Как данные превращаются в звук — полный путь от крона до колонок:

```
[крон 00/06/12/18 МСК] globalSummary.ts (Kimi, ~50 мин на 200 статей)
   → in-memory кэш сводки { summary: string, TTL 6ч10м }
        │  warm-up через 3 мин после boot; recreate контейнера = пустой кэш
        │  до следующей генерации (эфир в это время играет plain)
        │  после успешной генерации — primeMarketDialog(summary):
        │  диалог греется сразу, первый слушатель не ждёт LLM (аудит F1)
        ▼
[HTTP] GET /api/market/market-dialog (auth, Bearer)
   services/radioPodcast.ts:
   1. getCachedGlobalSummary() — нет кэша → null → 204 → фронт fallback plain
   2. in-memory кэш диалога 6ч30м (аудит F1), ключ = первые 200 символов сводки
   3. in-flight lock — конкурентные юзеры = один вызов LLM
   4. Minimax chat (MINIMAX_CHAT_MODEL=MiniMax-M2.5, env):
      SYSTEM_PROMPT (ТЗ-58: Михаил+Татьяна, 6-8 реплик)
      → max_tokens 4000 (reasoning-модель тратит лимит на <think>)
      → parseDialogResponse: снимает <think>/<answer>/```json,
        строгий whitelist ролей host|guest
   5. Ошибка/нет env → null → 204 (сервис никогда не бросает)
        ▼
[фронт] RadioPage
   1. Префетчи на mount: marketCached → fetchMarketDialog() → через 5 сек
      префетч (C) реплик в mp3Cache; fetchIndexQuote() (IMOEX);
      fetchTodayCascadesGreeting() (утро 5–12 / вечер 18–24); fetchViralTop()
   2. ▶ Эфир → startBroadcast() ставит в очередь шаги (ТЗ-256/ТЗ-257):
      Приветствие → IMOEX (если доступен) → ближайшее событие календаря →
      «Пока вас не было» (бакеты night/morning/day/evening, без older) →
      Саммари рынка (диалог → plain → молчит) → Виральность (за последние
      сутки) → Персональное саммари → топ непрочитанных → Повестка дня
      (или «Сегодня событий в вашем календаре нет»)
        ▼
[озвучка] useSpeech: enqueue / speakCustom
   0. Санитайзер (ТЗ-256): sanitizeForTts(text) — годы/целые ≥100/дробные
      прописью, удаление URL и markdown-ссылок, срез висячих предлогов;
      <#0.5#>, тикеры с латиницей, №, HH:MM и DD.MM.YYYY сохраняются.
      Выполняется ДО makeKey — Minimax и browser-фолбэк получают один текст.
   1. speakSegment(): конвейер (B) — следующий сегмент догружается в mp3Cache,
      пока играет текущий
   2. loadMp3(text, voice, speed, pitch) — cache hit → 0 мс,
      miss → POST /api/radio/tts
   3. POST /api/radio/tts (auth, лимит 100/мин/юзер) → Minimax T2A
      (MINIMAX_TTS_MODEL, дефолт speech-2.8-hd, env — ТЗ-61)
   4. Blob mp3 → Audio.play(); guest = presenter_female (+2 полутона
      если голоса совпадают), host = presenter_male
   5. После последнего сегмента записи (натуральное завершение): entry.onComplete?.()
      (архивация озвученных бакетов, ТЗ-256); пометка «прочитано» (ТЗ-262) —
      onEntryEnd(entry.item) только для новостей (!entry.isCustom). Пауза,
      резюм, скип и stopAll пометку не вызывают
   6. Ошибки: 503 radio_service_disabled → стоп эфира + заглушка;
      503 tts_not_configured → фолбэк на браузерный синтез;
      502 → сегмент пропускается, очередь идёт; reject play() → пауза без пометки
```

Ключевые кеши и их границы:

| Кеш | Где | TTL | Инвалидция |
|---|---|---|---|
| Сводка рынка | бэк in-memory | 6ч10м | recreate контейнера (до warm-up 3 мин + ~50 мин генерации) |
| Диалог (JSON сегментов) | бэк in-memory | 6ч30м | recreate; генерится кроном сводки (`primeMarketDialog`), стохастическая перегенерация после протухания TTL |
| IMOEX `/api/market/index-quote` | бэк in-memory + фронт `indexAdapter` | 60 с | по TTL; ошибка ISS не кэшируется на фронте |
| Каскады 24h для радио | бэк `/market/cascades` (60 с) + фронт `viralAdapter` (60 с) | 60 с | по TTL; общий кэш для топа виральности, сводки в приветствии и утреннего фолбэка |
| mp3 сегментов (бэк) | бэк in-memory | 24ч | лениво при cacheGet; `POST /clear` из админки |
| mp3 сегментов (фронт) | браузер in-memory (Map) | сессия | LRU 64; ключ = sanitizeForTts(text)+voice+speed+pitch; непереживает reload |

Отказоустойчивость (каждый шаг деградирует, ничего не падает):
MOEX ISS недоступен/ошибка TLS → 502 → шаг IMOEX молча пропускается;
204/ошибка диалога → plain-монолог кэша крона → нет кэша крона → шаг 2 молчит,
остальные шаги эфира идут. Minimax TTS недоступен → браузерный синтез →
голосовой движок недоступен → текст на экране.

## API радио

### `POST /api/radio/tts` — прокси Minimax TTS

Прямых вызовов Minimax из браузера нет: ключ живёт на сервере, фронт ходит
сюда. Minimax-ветка фронта (ТЗ-44) при 503 `tts_not_configured` уходит в
авто-фолбэк на браузерный SpeechSynthesis; при 502 на сегменте — сегмент
пропускается, очередь продолжается. При 503 `radio_service_disabled`
(ТЗ-46, kill-switch админа) — **стоп эфира без фолбэка**, фронт показывает
заглушку (иначе выключенное радио звучало бы браузерным голосом в обход).

- **Auth:** Bearer (401 без токена). Лимитер — внутри handler при cache miss
  (см. «Лимитер» ниже).
- **Body:** `{ text, voice_id?, speed?, pitch? }`
- **Ответ:** 200 `audio/mpeg` (mp3 бинарно); Minimax отдаёт hex в `data.audio`
  — декодируем сервером.
- **Ограничения:** `text` 1…2000 символов (иначе 400 `invalid_text`);
  `speed` 0.5–2.0 (400 `invalid_speed`); `pitch` −12…+12 (400 `invalid_pitch`);
  `voice_id` — только из белого списка (400 `invalid_voice_id` со списком
  `allowed`). Дефолт voice_id — `radio_minimax_host_voice` из конфига.
- **Апстрим:** `POST https://api.minimax.io/v1/t2a_v2`, модель по умолчанию
  `speech-2.8-hd` (ТЗ-61; выбор через env `MINIMAX_TTS_MODEL`),
  таймаут 30 с (AbortController внутри fetcher'а). Разрыв соединения с клиентом
  upstream **не** гасит (ТЗ-63 аудит замечание 2): single-flight fetch общий,
  abort одного ждущего завалил бы всех; результат дописывается в кэш.
  `audio_setting`: mp3 / 32 kHz / 128 kbps.
- **Модели TTS** (проверены боевым ключом, обе отвечают 200 на `t2a_v2`):

  | Модель | Статус | Языки | Эмоции | Sound tags |
  |---|---|---|---|---|
  | `speech-2.8-hd` (дефолт) | current | 40 | 10 | ✅ |
  | `speech-02-hd` | legacy | 24 | 7 | ❌ |

  Откат: `MINIMAX_TTS_MODEL=speech-02-hd` в env → recreate, без деплоя.
  Boot-лог: `[Radio] MINIMAX ready (model=…, voices=10)`.
- **Ошибки:** 502 `tts_upstream` (HTTP-статус, `base_resp.status_code != 0`,
  нет `data.audio`, таймаут, сетевой сбой); 503 `tts_not_configured`
  (нет `MINIMAX_API_KEY`); 503 `radio_service_disabled` (сервис выключен
  админом, ТЗ-46 — проверка `service_enabled` в начале handler, до валидации
  входа и проверки ключа; в TTS-метрики НЕ пишется — не ошибка upstream,
  учёт таких запросов — ТЗ-47).
- **Голоса (whitelist, 10 шт.):** `presenter_male`, `presenter_female`,
  `audiobook_male_1/2`, `audiobook_female_1/2`, `male-qn-qingse`,
  `female-shaonv`, `male-qn-jingying`, `female-yujie`. Одинаковый голос на обе
  роли подкаста → аналитик выше на +2 полутона (подача темпом/питчем, ТЗ-44).
- **Лимитер:** 100 запросов/минуту **per-user** (key по `userId`). ТЗ-63:
  лимитер больше не middleware — handler вызывает его через `checkRateLimit()`
  **только при cache miss** (cache hit бесплатен). Подкаст = 5 сегментов × 8
  новостей = 40 запросов за сессию — проходит с запасом 2.5×. Устойчивый абуз
  упирается в 429.
- **Кеш:** `X-Radio-Cache: HIT | MISS` в ответе (диагностика, фронт игнорирует).
  Детали — раздел «Backend mp3-кеш» ниже.
- **Латентность:** базовая p95 ≈ 2.3 с на коротком тексте (замер 2026-09-21);
  cache hit — миллисекунды.

### `GET /api/radio/config` — серверные флаги радио

- **Auth:** Bearer (401 без токена). **Не** `adminMiddleware` — флаги нужны
  каждому юзеру страницы `/radio` (блокер Б2 ревью). Публичный
  `GET /api/features` не подходит — boolean-only registry, строковые флаги
  туда не ложатся.
- **Cache-Control:** `public, max-age=300` (= TTL useQuery 5 мин, ТЗ-43).
- **Ответ (ТЗ-45, значения из БД `_radio_settings` через сервис
  `src/services/radioSettings.ts`, формат контракта ТЗ-42 не менялся):**

```json
{
  "radio_service_enabled": true,
  "radio_voice_provider": "browser",
  "radio_minimax_host_voice": "presenter_male",
  "radio_minimax_guest_voice": "presenter_female",
  "radio_default_mode": "reflect",
  "minimax_configured": true
}
```

`minimax_configured` = `!!process.env.MINIMAX_API_KEY` — индикатор для админки
и фолбэка фронта (фронт v1 игнорирует неизвестное поле).
`radio_service_enabled` — kill-switch сервиса целиком (ТЗ-46; до ТЗ-46 поле
называлось `radio_auto_read_enabled` и ошибочно управляло авточтением —
авточтение переехало в чисто юзерскую настройку `blocks.autoRead`).
Ключ `auto_read_enabled` может физически остаться в `_radio_settings`
(вариант A без миграции) — код его игнорирует, в API не просачивается.

Управление значениями — таба «Радио» в админке Pulse (ТЗ-45, ниже). Голос
по умолчанию для TTS-запросов без `voice_id` — `radio_minimax_host_voice`
из этих же флагов.

## Управление флагами из админки (ТЗ-45)

Флаги живут в БД, меняются без деплоя. Паттерн — `calendar_settings`:
key/value-таблица + ensure-миграция из кода + upsert в двух диалектах.

- **Таблица `_radio_settings`** (PG и SQLite; конвенция — всё радио с префиксом
  `_radio_`). Ключи в БД — БЕЗ префикса `radio_`, префикс добавляет код ответа.
- **Сервис `src/services/radioSettings.ts`:**
  - `getRadioFlags()` — эффективные значения (БД + дефолты на недостающие
    ключи), кэш в памяти TTL 60 с. При первом обращении на пустую таблицу —
    идемпотентный сид 5 дефолтов (INSERT по PK + ON CONFLICT, конкурентные
    сиды безопасны).
  - `setRadioFlag(key, value, changedBy)` — whitelist ключей + валидация
    (`service_enabled`: boolean; `voice_provider`: browser|minimax;
    голоса: 10 id из whitelist; `default_mode`: text|reflect|podcast),
    upsert, инвалидация кэша, запись в activityLog.
  - `resetRadioFlags(changedBy)` — DELETE всех строк, дефолты применятся сами.
- **Admin endpoints** (`src/routes/admin.ts`, рядом с calendar/settings,
  все под `adminMiddleware`):
  - `GET /api/admin/radio-flags` → `{ flags, minimax_configured, allowed_voices }`
    (список голосов с бэка — админка whitelist не хардкодит).
  - `PUT /api/admin/radio-flags` body `{ key, value }` → 200 + `{ success, key,
    old_value, new_value, flags }`; 400 на невалидный ключ/значение;
    не-админ → 403.
  - `POST /api/admin/radio-flags/reset` → дефолты.
- **ActivityLog:** каждая смена/сброс пишет событие `admin_radio_flag_changed`
  в `user_events` с `key`, `old_value`, `new_value`, `changed_by` (+ TG-алерт
  админам штатно через notifyAdmins).
- **UI:** `pulse-frontend/src/pages/admin/RadioTab.tsx` (таба «Радио» в
  Admin.tsx рядом с «Календарь»). 5 контролов: тумблер «Сервис радио»
  (kill-switch, ТЗ-46) + жёлтая плашка «Сервис радио выключен. Все юзеры
  видят заглушку» при выключенном, селект
  провайдера, два селекта голосов (видны при провайдере minimax), селект
  режима, кнопка сброса. Красная плашка «MINIMAX_API_KEY не задан» — ровно
  при `voice_provider === 'minimax' && !minimax_configured`.
- **Раскатка изменений (двойной кэш):** сервисный TTL 60 с + фронт useQuery
  5 мин → худший случай ~6 минут до подхвата юзерами. Подсказка об этом есть
  в UI админки; «чинить» немедленным push не требуется (зафиксировано в ТЗ).

## Dashboard MP3-кеша в админке (ТЗ-65)

Расширение таба «Радио»: dashboard поверх backend-кеша (ТЗ-63). In-memory,
без миграций БД. Компонент `pulse-frontend/src/components/admin/Mp3CacheDashboard.tsx`,
вставлен в `RadioTab.tsx`; роут `src/routes/adminRadioCache.ts`, монтируется
в `index.ts` сразу после adminMetricsRoutes (все endpoint'ы под `adminMiddleware`).

**Endpoint'ы** (`/api/admin/radio/mp3-cache/*`):
- `GET /stats` — live: `getRadioMp3CacheStats()` + `getRadioTtsMetrics()` +
  cumulative hitRate. Polling фронтом каждые 5 сек.
- `GET /history` — ring buffer snapshot'ов за 24ч (`getHistory()`).
- `GET /top-keys?limit=N` — top-N ключей по hit count (`getTopKeys()`).
- `POST /clear` — `clearRadioMp3Cache()` (сбрасывает и topKeys) + лог с userId
  админа. Poison recovery за 1 клик.
- `POST /prewarm` — прогрев (`prewarmCommonSegments()`): стандартные сегменты
  + **текущий диалог сводки** (getMarketDialog, 9 реплик — каждая голосом
  своей роли host/guest). Темп 1.05 = дефолт плеера юзера. **Pitch повторяет
  правило плеера** (аудит F2): если обе роли — один голос, аналитик греется
  с pitch 2, иначе 0; ключ дедупа включает pitch. Параллелизм 3,
  upstream — тот же `fetchAndDecodeMinimax` (radio.ts), счётчики hit/miss не
  засоряются.

**Сервисы:**
- `radioMp3CacheHistory.ts` — ring buffer 1440 точек (24ч × 60 мин),
  snapshot каждую минуту (setInterval, не node-cron — per-process, локи
  не нужны). hitRate в точке — delta-based за минуту.
- `radioCacheAlerts.ts` — каждые 5 мин проверка порогов → TG через
  `notifyAdminsSystemAlert`, debounce 1ч на тип. Env:
  `RADIO_CACHE_ALERT_ENABLED` (def true), `_HIT_RATE_MIN` (50, алерт только
  при total > 100 — иначе холодный старт после recreate дал бы ложные),
  `_BYTES_MAX_PCT` (90), `_INFLIGHT_MAX` (50).
- `radioMp3CacheMaintenance.ts` — `startRadioCacheMaintenance({isShuttingDown})`,
  регистрируется в index.ts рядом с остальными кронами.
- Правка `radioMp3Cache.ts` — `topKeys: Map<key, hitCount>`, инкремент в
  `cacheGet` на hit, сброс в `clearRadioMp3Cache()`.

**UI:** live-карточки (записи/размер/inflight + прогресс-бары cyan/amber/red),
lifetime-статистика (hit/miss/total/p95), график recharts 24ч (hit rate слева
0–100%, entries/inflight справа), таблица top-10 текстов (в ключе берётся
только `parts[1]` — текст без MODEL/voice/speed/pitch), кнопки «Прогреть
кэш» / «Обновить всё» / «Очистить кэш» с confirm-диалогами.

**Долги (вне ТЗ-65):** история > 24ч и persist в БД (Д1/Д2), кастомные пороги
алертов через UI (Д3), prewarm кастомных текстов (Д4), графики per-key (Д5),
периодический reset topKeys (Р2 — Map растёт ~500-2000 ключей/день, при
recreate очищается). Verify: `npm run verify:radioCacheDashboard` (11 проверок).
- **Диалекты:** upsert строго по паттерну calendar/settings — SQLite
  `INSERT OR REPLACE`, PG `ON CONFLICT (key) DO UPDATE`.

## SSE-пайплайн и событие `news`

До ТЗ-42 `broadcastNews` вызывался из `cron.ts` при сыром INSERT — событие
приходило с `sentiment: null, matched_tags: []` и без `tag_impact`: клиентская
фильтрация по тегам была мертва (для радио и потенциально для сайта).

Теперь событие формируется в **News Processor после UPDATE** обработанных
полей (`broadcastProcessedArticle`, оба пути записи: bulk и per-article
fallback). Payload:

```json
{
  "id": "uuid", "title_ru": "…", "summary_ru": "…", "source": "…",
  "published_at": "ISO", "sentiment": "neutral",
  "matched_tags": ["втб", "путин"],
  "tag_impact": [{"tag": "втб", "score": 0, "reasoning": ""}],
  "sentiment_reasoning": "…3 абзаца…",
  "source_count": 1,
  "url": "https://…"
}
```

- Новости без тегов (`markNoTags`) в broadcast не идут — радио их всё равно
  отфильтрует, сайт обновляется по `refresh`.
- Событие `refresh` (конец цикла коллектора) не тронуто — сайт по-прежнему
  перезапрашивает ленту по нему; `useSseNews` (pulse-frontend) карточку из
  `news`-события не рендерит (только бейдж+чип), поэтому перенос broadcast
  безопасен (проверено до мержа).
- Осознанное упрощение: событие `news` теперь приходит ПОЗЖЕ `refresh`
  (процессор с LLM-батчингом) — при одновременно висящем сайте возможен
  второй инкремент бейджа на статью с разрывом в минуты. Не исправлялось
  (front-задача, некритично); отслеживать при полировке ТЗ-43/44.
- SSE остаётся публичным (CORS `*`): payload — публичная LLM-аналитика новости
  без user_id. Авторизация SSE (токен в query, как у фактчека) — отдельная
  задача, не блокирует.

## Watchlist котировок через Finam (ТЗ-56, backend `be3c66a`, frontend `6893233`)

До ТЗ-56 наблюдение в `/radio` было хардкодом 4 крипт (BTC/ETH/SOL/BNB) с
прямым поллингом Binance раз в 5 с и фейковым sparkline (`Math.sin`) — техдолг
с TODO в коде. Теперь watchlist строится на **тикерах активных тегов портфеля**
юзера и идёт через единый market-провайдер.

### Бэкенд

- **Роут `GET /api/market/watchlist-quotes`** (`src/routes/marketPublic.ts`,
  authMiddleware):
  1. Активные теги юзера: `portfolios JOIN user_defined_tags`,
     `is_frozen = FALSE`, порядок — алфавит по `tag_name`
     (индекс `idx_portfolios_user_frozen`, UNIQUE(user_id, tag_id) — дублей нет).
  2. Резолв инструмента из `enriched_data` — тот же паттерн, что
     `buildInstrumentsForTags` (news-chart): `symbol` («TICKER@MIC») или пара
     `ticker + mic`; повреждённый JSON → тег пропускается.
  3. Цены батчем `marketRouter.getCurrentPricesBatch` (Finam, concurrency 10,
     дедуп по `TICKER@MIC`), кэш ответа **2 мин по user_id** (in-memory Map).
  4. `currency` по MIC для озвучки: `MISX → RUB`, `XNGS/XNYS → USD`, иначе null.
  - **Pre-check до батча:** нет ключа Finam или окно обслуживания
    (05:00–06:15 МСК) → сразу **503 `market_unavailable`** (иначе batch глотал
    бы ошибки и maintenance выглядел бы как «пустой список»).
  - Тикер без цены от Finam — пропускается (частичный ответ, 200).
  - Без активных тегов / без тикеров → 200 `{ quotes: [] }` (фронт показывает
    подсказку «Добавьте теги в портфеле»).
- **`getCurrentPrice` теперь возвращает `{ price, changePct }`**
  (`finamMarketAdapter.QuoteWithChange`): `change_pct` из Finam
  `/quotes/latest`, фолбэк `change / prev_close * 100`, иначе 0.
  Кэш цен `TTL_PRICE_MS` 1 мин → **2 мин** (по запросу владельца; синхрон с
  кэшем роута). Потребители обновлены: `marketRouter` (single + batch),
  `brokerPortfolioService` (`PositionWithPrice.changePct` — для будущего UI
  портфеля). MOEX ISS adapter не зарегистрирован в роутере — его сигнатура
  старая, TODO при возврате (Д3 ТЗ-56). Admin healthcheck `/providers/status`
  не затронут (probe игнорирует возврат).

### Фронтенд

- **`useFinamWatchlist(isLoggedIn)`** (`src/hooks/useFinamWatchlist.ts`) —
  опрос раз в **60 с через единый api-клиент** (`api.get` — Bearer-заголовок).
  ⚠️ Прямой `fetch` с `credentials: 'include'` НЕ работает: authMiddleware
  читает токен только из заголовка (тот же баг, что был в fetchMarketCached
  ТЗ-55). Гейт по `isLoggedIn` — гостю запросы не нужны.
  Состояния: `quotes / offline / empty / lastUpdate / error`. Ошибка
  (network, 5xx, 503) → последний успешный ответ + плашка «офлайн с HH:MM».
  Пустой список → `empty` (подсказка про теги портфеля). Опрос не паузится на
  скрытой вкладке (Chrome может дросселировать setInterval до 1/мин — с
  периодом 60 с незаметно).
- **`Watchlist.tsx`** принимает `state: WatchlistState`: без sparkline и без
  подписи про источник. `live` в Header = `!offline && lastUpdate !== null`
  («котировки live» / «котировки офлайн»).
- **Озвучка (`buildQuotesSegments`, `lib/radio/summary.ts`):** все тикеры
  подряд (порядок — алфавит tag_name из API) + финальная фраза «лидер дня /
  слабее всех». Валюта из `RadioQuote.currency` («рублей/долларов» — раньше
  было захардкожено «долларов»). Если у всех `changePct === 0` — фраза
  «заметных колебаний нет» вместо случайных лидеров (edge 17 ТЗ-56).
- **`useMarket.ts` удалён** (Binance-поллинг + симуляция), `formatPrice`
  переехал в существующий `src/lib/format.ts`. Тесты:
  `useFinamWatchlist.test.ts` (5, jsdom + @testing-library/react — devDeps),
  currency/all-flat в `radioScripts.test.ts`.

### Эксплуатационные риски

- Лимит Finam 200 req/min: кэш 2 мин на символ = 0.5 req/мин/символ;
  30 уникальных тикеров = ~15 req/min суммарно по всем юзерам — запас большой.
- Эфир «Котировки наблюдения» при ~30 тикерах — 5–7 мин озвучки; решение
  владельца (топ-N — отдельная задача, если станет тяжело).
- `watchlistCache` in-memory: после ребута VDS первый запрос юзера = miss
  (SQL + Finam), дальше штатно.

## Эксплуатация

- **`MINIMAX_API_KEY`** — env, только сервер. При установке: `.env` сервера И
  явный `environment:` backend-сервиса в `docker-compose.yml` (ключ в `.env` без
  правки compose контейнеру недоступен — см. DEPLOYMENT.md). Boot-лог:
  `[Radio] MINIMAX ready (model=…, voices=10)` / `[Radio] MINIMAX_API_KEY not
  set, /api/radio/tts returns 503`.
- **`MINIMAX_TTS_MODEL`** — env (ТЗ-61), дефолт `speech-2.8-hd`. Модель Minimax
  TTS. Откат на legacy: `speech-02-hd`. Проверено ключом: обе 200 на `t2a_v2`.
  В `docker-compose.yml` проброшен как `MINIMAX_TTS_MODEL: ${MINIMAX_TTS_MODEL:-}`.
- **`MINIMAX_CHAT_MODEL`** — env (ТЗ-57 v2), без дефолта: chat-модель для диалога
  сводки (`/api/market/market-dialog`). Не задана → 204 → plain fallback.
- **Метрики:** `GET /api/admin/metrics?section=radio` (adminMiddleware) —
  `total/ok/err_502/err_503`, `rate_502_pct`, `rate_503_pct`, `p95_latency_ms`,
  `avg_latency_ms`; окно латентности — последние 500 попыток, in-memory с
  момента старта процесса. Эксплуатационный summary каждый 100-й запрос:
  `[RadioTTS] stats: …` в docker logs.
- **Стоимость TTS:** дефолтный режим «мысли» = 2 сегмента на карточку;
  авто-поток глобально управляется юзерским `blocks.autoRead` (ТЗ-46; дефолт
  вкл с 2026-09-23 — решение владельца; расход Minimax растёт, ловим аномалии
  метриками);
  kill-switch всего сервиса — `service_enabled` админом (503 на TTS,
  заглушка на странице). Hardcap не делали —
  аномалию ловят метрики (`rate_502`, рост `total` вне эфира).
- **`validate.trustProxy: false`** в лимитере корректен для прямого VDS
  (Caddy → backend). При появлении CDN/Cloudflare перед Caddy — переключить на
  доверенный proxy-конфиг, иначе лимит станет считать по IP CDN.
- **Мёртвый ключ `auto_read_enabled`** — после ТЗ-46 остался в
  `_radio_settings` (вариант A без миграции), код его игнорирует. TODO:
  удалить руками при следующем удобном случае (`DELETE FROM _radio_settings
  WHERE key = 'auto_read_enabled'`).
- **Ключи в чате = скомпрометированы.** Ключ прототипа radio-app не использовался
  никогда; боевой ключ установлен 2026-09-21 (бэкап `.env.bak-minimax`),
  баланс кабинета Minimax держать под контролем, при ротации — правка одной
  строки в `.env` + `docker compose up -d backend`.

## Фронтенд (ТЗ-43, в проде)

Репо `pulse-frontend`. Всё радио-специфичное — под `src/lib/radio/`, `src/types/radio.ts`,
`src/hooks/useRadio*`, `src/pages/RadioPage.tsx`. Роут `/radio` (lazy-чанк) в App.tsx.
Пункт «Радио» присутствует в основном меню `Navbar.tsx`; в `Footer.tsx` скрыт.

### Адаптеры (`src/lib/radio/`)

Единственное место, где Pulse-DTO превращается в радио-модель; тесты —
`__tests__/radioAdapters.test.ts` (22 кейса).

- **`tagMap.ts`** — `fetchUserTags()` (`GET /api/user/tags`), `buildTagMap()`,
  `tagName()` (неизвестный id → сам id, ничего не ломаем).
- **`newsAdapter.ts` — `adaptPulseToNewsItem(article, userTagIds, tagMap)`.**
  Ключевое правило score (RADIO.md):
  1. Берём `tag_impact` **только по тегам юзера**, score = max |score|;
  2. если у юзера по этой новости нет impacts → `|sentiment_score| ?? 0`;
  3. **решающее правило:** если impacts по тегам юзера есть, но score = 0
     (LLM-фолбэк на бэке), оставляем 0 — sentiment НЕ подставляем (иначе фолбэк
     выглядел бы как реальная оценка).
  `reprint = source_count > 1`. `buildImpactLines()` — строки «<тег>: +N — reasoning»:
  пустые reasoning пропускаются, теги юзера идут первыми по |score|.
  После `stripHtml` `title`/`text` проходят `cleanRadioText()` (ТЗ-264, задача 5) —
  чистый текст и в `QueuePanel`, и в озвучке.
- **`textClean.ts` (ТЗ-264, задачи 3 и 5, с правками ревью):**
  - `cleanRadioText(s)` — снимает эмодзи/ZWJ/Variation Selectors и markdown-разметку
    (`**bold**`, в т.ч. TG-вариант с пробелами `**Резаи: **`, `*italic*`, `[text](url)` → `text`,
    `# Заголовок` → `Заголовок`), схлопывает двойные пробелы; хэштеги `#тег` и подчёркивания
    внутри слов/тегов сохраняет. `stripHtml` в `newsAdapter.ts` декодирует и HTML-сущности
    (`&#xA0;`, `&amp;`) даже при отсутствии тегов `<`;
  - `formatTitleWithBody(title, text)` — собирает `core` в `buildSegments` и `titleWithText`
    (`buildPersonalSummary`/`buildMarketSummary`). Заголовок и текст нормализуются **одним**
    посимвольным проходом `toNormChars` (дефисы/пунктуация/эмодзи не дают расхождения).
    Если текст начинается с заголовка на границе предложения/абзаца — повтор первого
    предложения срезается (текст без финальной точки и `.Текст` без пробела сохраняются);
    если заголовок перетекает в то же предложение (обрезан посреди слова/фразы или короткая
    тема) — снимается только повторённый префикс, продолжение склеивается без потери слов.
    Короткие заголовки (< 4 букв/цифр) и mid-word совпадения коротких слов («Сбер»/«Сбербанк»)
    не дедуплицируются; двойная точка «..» не ставится.
- **`calendarAdapter.ts`** — `adaptCalendarToday()`: события дня `date === server_date`
  из ответа `GET /api/calendar`, плоский список, время из заголовка regex
  `/(\d{1,2})[:.](\d{2})/` → `HH:MM`, без времени — в конец сортировки.
- **`buildReflectReasoning.ts`** — цепочка фразы «Что это значит»: ① reasoning по тегу
  юзера (с префиксом «По вашей теме <name>: ») → ② чужой тег с max |score| →
  ③ второй абзац `sentiment_reasoning` (сплит по `\n\n`) → ④ детерминированный
  дефолт (хэш от id, фразы из прототипа `scripts.ts`). ТЗ-264 (задача 4):
  `getTopUserTheme(item, userTagIds)` + 4-й параметр `prevUserTheme` — в серии новостей
  одной темы префикс звучит только на первой (`lastUserThemeRef` в `useSpeech`,
  сбрасывается в `stopAll`).
- **`adapters/indexAdapter.ts` (ТЗ-256)** — `fetchIndexQuote()` (`GET /api/market/index-quote`,
  кэш 60 с, ошибка → `null`) и `buildIndexSegments()`.
- **`adapters/bucketsAdapter.ts` (ТЗ-256/ТЗ-257)** — `buildBucketStep(buckets)` из поля `buckets`
  ответа `GET /api/news`: до 3 закрытых непросмотренных 6-часовых слотов в хронологии
  (`night` → `morning` → `day` → `evening`; sentinel «Вчера» `older` исключён по ТЗ-257 —
  не озвучивается и не архивируется), остаток сворачивается в
  «И ещё K слотов…»; возвращает `{ segments, spokenKeys }`.

### Хуки (`src/hooks/`)

- **`useRadioConfig`** — `useQuery(['radio','config'])`, staleTime 5 мин
  (фронт не чаще раза в 5 минут, критерий приёмки); `DEFAULT_RADIO_CONFIG`
  идентичен серверному дефолту. Сейчас прогревает кэш, значения заберёт движок ТЗ-44.
- **`useRadioSse`** — `EventSource(API_BASE + '/news/stream')`; событие `news`
  пропускается только если `matched_tags ∩ userTagIds` непуст; `refresh` →
  `invalidateQueries(['radio','feed'])`; `ping`/`connected` игнор; reconnect 5 с.
  StrictMode-safe: колбэк в ref, cleanup `es.close()`.
- **`useFinamWatchlist`** — котировки наблюдения (ТЗ-56, см. отдельный раздел
  ниже): `/api/market/watchlist-quotes` раз в 60 с через api-клиент,
  offline-fallback на последний успешный ответ. Заменил удалённый
  `useMarket` (Binance).

### Страница (`src/pages/RadioPage.tsx`)

- **Гость (ТЗ-64, ТЗ-259, ТЗ-260 от 2026-12-11)** → полноценный общий эфир без login-gate:
  лента из публичного `GET /api/news/global`, приветствие (`buildGreeting` без «у вас N
  непрочитанных»: «Смотрю без персонализации…» при N=0 или «Собрал N главную новость /
  главные новости / главных новостей…» (`pluralMainNews`) при N>0 + гостевой CTA с `<#0.5#>`),
  диалог сводки, виральность, топ глобальных новостей, календарь.
  Tags/SSE guarded по `isLoggedIn`, watchlist при `false` = INITIAL без запросов.
  Кнопка «◉ моё саммари» видна гостю (`SummaryBar`): `/user/summary` не вызывается —
  `buildGuestPersonalSummary` даёт общую картину с финальной фразой «Войдите в аккаунт — и я
  начну саммари с того, что важно именно вам.» при непустой ленте или CTA «Персональное
  саммари доступно после входа…» при пустой. Свежий обзор рынка для гостя строится локально
  (`/user/summary-global` не вызывается — роут под `authMiddleware`). Пустые котировки
  (`buildQuotesSegments(…, false)`) озвучивают CTA «Наблюдение за активами — после входа…».
  Кнопка «Войти» — в шапке (не блок).
- **Авторизован без тегов** → заглушка «Радио молчит» + CTA в `/portfolio`
  (настройки тегов) + «послушать общее саммари» (`GET /api/user/summary-global`).
- **Лента:** baseFeed для авторизованного = `GET /api/news` (`useQuery(['radio','feed'])`,
  `enabled: isLoggedIn && userTags.length > 0`, staleTime 30 с) + liveItems из SSE; из того же
  ответа читается `buckets` для шага «Пока вас не было» (ТЗ-256/257). Для гостя (ТЗ-260) —
  `GET /api/news/global` (`useQuery(['radio','feed','global'])`, `enabled: !isLoggedIn`,
  staleTime 30 с, `buckets` отсутствуют), маппинг тем же `adaptPulseToNewsItem` с пустым
  `userTagIds` → score = `|sentiment_score|`, кластеры `cluster_*` сворачиваются штатно.
  Склейка: live сверху, дедуп по id через `seenIdsRef`, лимит 40 (`MAX_FEED`). Свежая
  SSE-новость подсвечивается 4 с (`FRESH_HIGHLIGHT_MS`, периодическая чистка setInterval 1 с).
- **Карточка** (`RadioCard`): score-чип цветом — ≥8.5 красный, ≥7 жёлтый, иначе серый;
  при score = 0 чипа нет. Чип «ПЕРЕПЕЧАТКА ×N» при `source_count > 1`. Блок
  «Что это значит»: абзацы `sentiment_reasoning` + строки `buildImpactLines()`,
  пустые поля не рендерятся. Кнопка «▶ слушать» ставит карточку в очередь.
- **Автопоток SSE (ТЗ-262):** `handleSseNews` всегда обновляет `liveItems`, `freshIds`,
  `freshAcc` и beep, но в очередь озвучки (`enqueue(item, 'автоэфир', …)`) ставит новость
  только при активном эфире: `startedRef.current && !speech.userStopped && speech.current !== null`
  + `blocks.autoRead` + кулдаун ТЗ-47 (30 с после ▶). После ■ стопа или естественного
  окончания очереди (`current === null`) звук сам не запускается и пометок нет. На паузе
  внутри эфира (`current !== null`, `speakingRef === true`) `enqueue` лишь пополняет
  очередь — звук стартует только по resume.
- **Прочитанность (ТЗ-262 + ТЗ-251, заменила старт-семантику ТЗ-254):** пометка происходит
  **по натуральному завершении карточки**: `useSpeech` вызывает `onEntryEnd(item)` один раз,
  когда доиграл последний сегмент (`audio.onended` / `utterance.onend` → `!seg` в `speakSegment`).
  Пауза, resume в `togglePause`, `skip()` и `stopAll()` пометку НЕ вызывают — недослушанная
  карточка остаётся непрочитанной и вернётся в следующий эфир. `speakCustom`
  (`isCustom: true` — приветствие, саммари, бакеты, календарь) новости не помечает.
  `handleEntryEnd(id)` собирает `idsToMark` — саму новость + все новости того же `clusterId`
  из ленты (дослушанный свёрнутый каскад закрывает все перепечатки), оптимистично пишет в
  `readIds`; для гостя (`!isLoggedIn`) на этом выход — `POST /api/news/:id/read` не
  отправляется (ТЗ-260, нет 401-шторма). Авторизованному — `POST /api/news/:id/read`
  для каждого id, при ошибке — revert.
  После успешного POST — дебаунс-инвалидация `['radio','feed']` и `['tagUnreadCounts']`
  (1 с, ТЗ-50 и ТЗ-260 от 2026-12-07), плюс рефетч ленты по focus окна и `staleTime` 30 с.
  Прочитанные выпадают из ленты мгновенно.
- **`scorePhrase(score)`** (экспорт) — «Оценка N из десяти», `null` при 0;
  переиспользует голосовой движок ТЗ-44.

### Гейты и деплой фронта

Перед коммитом: `npx tsc --noEmit` + `npx vitest run src/` (на 2026-12-16 — **918 тестов
в 111 файлах**, из них **190** в `src/lib/radio/`, `useSpeech.marking.tz254.test.ts`,
`radioWarmStart.tz258.test.tsx`, `summaryBar.tz259.test.tsx`, `radioGuestFeed.tz260.test.tsx`,
`radioAutoplayGate.tz262.test.tsx` и `speechQuality.tz264.test.tsx`; тест `radioTz256.test.ts`
детерминирован по дате/TZ).
Прод-деплой на VPS — скриптом `/opt/pulse/update-frontend.sh` по `DEPLOYMENT.md`:
сборка в Docker `node:20` (`tsc && vite build && patch-build-meta && seo-prerender`
с `VITE_TOPICS_ENABLED=true`), rsync в `/opt/pulse/frontend/dist`, маркер
`.built-commit`, recreate `pulse-backend` (RW-моунт для SEO) и post-deploy проверки
(chunk hash, отсутствие `onrender`, `/api/health`, SEO dist mount). Ручной sed-патч
и tar/scp не используются. Android APK собирается GitHub Actions
(`.github/workflows/android-release.yml`) при пуше в `main` с bump версии.

## Голосовой движок и UI эфира (ТЗ-44, в проде)

Порт отлаженного прототипа `radio-app/` на тему Pulse. Ключевой код —
`src/hooks/useSpeech.ts` (genRef!), `src/lib/radio/scripts.ts`, 10 компонентов
`src/components/radio/`.

### useSpeech — очередь озвучки с поколениями (genRef)

Перенесён ЦЕЛИКОМ из прототипа: `genRef` бампится на любом stopAll/скипе;
все async-колбэки (fetch .then/.catch, audio.onended/onerror, utterance
onend/onerror) с устаревшей генерацией выходят молча. Ревью-правило: любое
«упрощение» колбэков — блокер (ТЗ-44 §5).

- **Санитайзер (ТЗ-256):** все сегменты (`enqueue` и `speakCustom`) проходят
  `sanitizeForTts()` при постановке в очередь — до `loadMp3`/`makeKey` и до
  браузерного `SpeechSynthesisUtterance`.
- **Minimax-ветка** — `POST /api/radio/tts` через `lib/radio/ttsApi.ts`
  (`serverTTS`), ключ в браузере не существует. Провайдер и голоса ролей —
  из серверного конфига. Пауза/резюме — `audioRef.pause/play`.
- **503 tts_not_configured** → авто-фолбэк на браузерный SpeechSynthesis в
  рамках того же сегмента, наружу — `minimaxDown` (пометка в настройках).
- **503 radio_service_disabled** (ТЗ-46, блокер ревью) → **стоп эфира БЕЗ
  фолбэка** (очередь чистится, genRef бампится) + колбэк `onServiceDisabled`:
  RadioPage инвалидирует `useRadioConfig` → перечитывание флагов → заглушка
  «Радио временно отключено». Без этого выключенное админом радио в течение
  5-минутного кэша фронта продолжало бы звучать браузерным голосом.
  Различие по телу ответа: `RadioTtsError.message` несёт серверный `error`-код.
- **502 tts_upstream** → сегмент пропускается, очередь продолжается.
- **skip = вся новость** (не сегмент) — зафиксировано поведение прототипа;
  `onComplete` при skip/stopAll не вызывается.
- `enqueue(item, label, mode)` дедупит по id карточки; hard cap очереди
  `MAX_QUEUE = 30` (ТЗ-47: warn + drop при переполнении); `speakCustom(label,
  segments, onComplete?)` — саммари/приветствие/бакеты (пустой `segments`
  игнорируется; `onComplete` вызывается один раз после последнего сегмента,
  ТЗ-256); reasoning для режима «мысли» строится через `buildReflectReasoning()`
  (ТЗ-43) на момент постановки в очередь.
- Браузерная ветка: RU-голоса (auto = первый/второй русский), при общем
  голосе на обе роли аналитик тембром ниже (pitch 0.82); пауза/резюме —
  `speechSynthesis.pause/resume`.

### Режимы и тексты (`lib/radio/`)

- `plural.ts` (ТЗ-256) — единая русская плюрализация (`pluralRu`, `pluralSources`,
  `unreadWord`, `percentWordForIndex` и др.); `scripts.ts` реэкспортирует `pluralSources`.
- `ttsSanitizer.ts` (ТЗ-256, ТЗ-264) — текстовый санитайзер чисел/годов/дробных и ссылок
  перед TTS (без SSML); годы со словом «год» — порядковые со склонением.
- `scripts.ts` — `buildSegments(item, mode, reflectReasoning)`:
  text (1 сегмент) / reflect (новость + reasoning) / podcast (5 сегментов,
  host+guest; открывающая реплика по bucket-у score ≥8.5/≥7/иное; «Размышление. »
  срезается из реплики аналитика). `scorePhrase` — «Оценка N и N из десяти»
  (8.5 → «8 и 5»), score = 0 → фразы нет. Сборка заголовка и тела — через
  `formatTitleWithBody` (ТЗ-264): при `text === title`, пустом `text` или префиксе
  заголовка повтор убирается без потери продолжения и без двойной точки; при
  `clusterSize = 2` глагол в ед.ч. («Сюжет подал ещё один источник.»); при
  `clusterGrowing` — префикс «Сюжет развивается прямо сейчас: ».
- `greeting.ts` — `buildGreeting(unreadCount, pickedCount, d, isLoggedIn, moodOverride?)`
  (ТЗ-256: плюрализация, связка «P главных из U», сводка каскадов вместо MOOD
  утром/вечером), `sound.ts`, `share.ts`.
- `summary.ts` — клиентский фолбэк, когда LLM-эндпоинты недоступны:
  buildPersonalSummary (различение причин пустоты, без смешанных ординалов),
  buildMarketSummary (прогноз по темпу `accumulatedMs`), buildQuotesSegments
  («к закрытию вчерашнего дня», ТЗ-256). Сюжетность = `!reprint`.
- `viralAdapter.ts` (ТЗ-251/253/256) — общий 60-с кэш `/market/cascades?window=24h`,
  топ виральности («за последние сутки»), `fetchTodayCascadesGreeting()` для приветствия.
- `adapters/indexAdapter.ts` (ТЗ-256) и `adapters/bucketsAdapter.ts` (ТЗ-256/257) —
  шаги IMOEX и «Пока вас не было» (без `older`).
- `config.ts` — локальный конфиг `pulse-radio-config-v1`: blocks (8, включая `viral`),
  threshold, newsPace, broadcastLimit, summaryTopN.
- `calendarAdapter.ts` — `adaptCalendarToday`, `buildCalendarSegments` (пустой
  календарь проговаривается, ТЗ-256) / `nextEventLine` (ближайшее событие после IMOEX).

### Компоненты (`components/radio/`, 10 шт.)

Header, TickerBar, Watchlist (ТЗ-56: state от useFinamWatchlist, плашка
«офлайн», без sparkline), NewsFeed (score-чип ≥8.5 красный / ≥7 жёлтый /
серый, при 0 нет чипа; «Что это значит» из ТЗ-43), QueuePanel, CalendarPanel
(данные calendarAdapter, статус past/soon по сравнению с текущим времени),
SummaryBar (4 кнопки → эндпоинты; прогресс накопления свежих), PlayerBar
(транспорт ▶ Эфир·N / ⏸ / ⏭ / ■ / очередь / ↗ / ⚙; ТЗ-47: бейдж AUTO рядом
с ON AIR при включённом авто-потоке), SettingsPanel (тумблер «Автоплей
новых» — ТЗ-49, режим на
сессию, browser-голоса, темп, «пилик», пометка minimaxDown; browser-голоса
заблокированы и приглушены, пока жив серверный Minimax — это фолбэк, а не
дубль серверных голосов из `_radio_settings`), AdminPanel
(блоки + параметры; тумблер авто-потока убран в ТЗ-49 — он теперь в
SettingsPanel; дефолт вкл с 2026-09-23).
CSS-переменные прототипа заменены на тему Pulse; keyframes эфира
(radio-ticker, radio-news-in, radio-onair-dot, radio-live-dot, radio-eq-bar)
— в `src/index.css`.

### Сценарии RadioPage (финальная сборка)

1. **Запуск (ТЗ-53):** ▶ Эфир за один клик — приветствие (время суток, день,
   счётчик) → общее саммари рынка (только кэш крона `marketCached`, 0 LLM;
   нет кэша — шаг молчит) →
   персональное саммари (API → фолбэк; без интересов шаг пропускается) →
   топ непрочитанных по убыванию score (лимит 5/8/12, новости из саммари
   исключены — `pickedIds`), label «эфир · N из M» — только визуальный →
   полный календарь («Повестка дня», если `blocks.calendar`). Кнопки
   саммари/календаря/котировок остаются для ручного запроса.
2. **Фон:** SSE-новость → подсветка 4 с + пилик (≥8.5 тройной) → авточтение
   при `blocks.autoRead` (юзер, дефолт вкл с 2026-09-23) + кулдаун 30 с после ▶
   Эфир (приветствие не перебивается; визуал SSE не затрагивается);
   фильтра важности нет.
3. **Саммари (ТЗ-55):** «Моё» → `/api/user/summary?hours=12`; «Саммари рынка»
   (жёлтая) → read-only кэш крона `/api/user/summary-global/cached` (0 LLM,
   обновляется раз в 6ч, спиннер + ретрай 30с до 30 мин пока кэш греется);
   «Свежий обзор» (циан) → `/api/user/summary-global` (накопление свежих
   non-reprint до threshold, LLM; повтор без refresh=1 — в логах бэка
   `cached: true`); при ошибке эндпоинтов — клиентский фолбэк summary.ts.
   «Что сегодня» — buildCalendarSegments; «Котировки» — buildQuotesSegments
   (watchlist). В эфире звучит только кэш крона — LLM-триггера нет.
4. **Плеер:** быстрые «стоп→эфир→стоп→эфир» = один голос (genRef-регрессия).
5. **Watchlist** — Finam через `useFinamWatchlist` (ТЗ-56): тикеры активных
   тегов портфеля, поллинг 60 с, offline-плашка; Binance-хук удалён.

### Гейты

`npx vitest run` — 167 тестов (радио: adapters 22, scripts/summary 29,
useFinamWatchlist 5, cascadeChart 7, factCheckInput 20);
`npm run build` (tsc + vite). Деплой фронта — по регламенту DEPLOYMENT.md
(sed-патч → VITE_TOPICS_ENABLED=true → grep-проверки → tar/scp → распаковка
поверх /opt/pulse/frontend/dist).

## Настройки

### Серверные (этот документ: контракт `GET /api/radio/config` + раздел
«Управление флагами из админки», ТЗ-45)

Глобальные, одинаковые для всех юзеров, меняются из табы «Радио» админки
(без деплоя), хранятся в `_radio_settings`.

### Юзерские (план, реализация — ТЗ-43/44; localStorage `pulse-radio-config-v1`)

| Настройка | Значения | Дефолт |
|---|---|---|
| Блоки эфира (6): бегущая строка, наблюдение, календарь, панель эфира, панель саммари, «пилик» | вкл/выкл каждый | все вкл |
| Автоплей новых (ТЗ-49, живёт в SettingsPanel; из блоков эфира убран) | юзерская настройка авто-потока; **дефолт вкл** (с 2026-09-23) — каждая новая новость сама встаёт в очередь озвучки; выкл — только ручной запуск ▶ Эфир / ▶ на карточке | **вкл** |
| Порог саммари рынка | 25 / 50 / 100 свежих | 50 |
| Скорость ленты | быстро / норма / медленно | норма |
| Длина запуска эфира | 5 / 8 / 12 | 8 |
| Сюжетов в своём саммари | 3 / 4 / 5 | 4 |
| Режим воспроизведения | текст / мысли / подкаст | из server flag |
| Browser-голоса ведущего/аналитика (фолбэк при недоступности серверного TTS; заблокированы в UI, пока жив Minimax) | авто + системные | авто |
| Темп | 0.70–1.60× | 1.00 |
| «Пилик» | вкл/выкл | вкл |

Авточтение = только `blocks.autoRead` (юзер, тумблер «Автоплей новых» в
SettingsPanel, ТЗ-49; **дефолт вкл с 2026-09-23** — решение владельца,
до этого выкл с ТЗ-47).
Серверного флага авточтения больше нет: серверный `service_enabled=false`
выключает радио целиком (заглушка + 503 на TTS). Фильтра важности при
авточтении нет: все новости по тегам или никаких (осознанное упрощение v1).

### Что удалено из прототипа намеренно

- Severity и словесные категории (только число `score`).
- `minimaxKey` в localStorage (ключ — только сервер).
- `handleSpike` в watchlist (алерты — вне ТЗ-42/43/44; watchlist был временным
  на Binance — удалён целиком в ТЗ-56, заменён Finam-версией через
  `/api/market/watchlist-quotes`).
- Прямой вызов Minimax из фронта (`lib/minimax.ts` прототипа не переносится).

## Сценарии эфира (актуальный контракт: ТЗ-53/57/251/254/256/257)

1. **Запуск:** приветствие (время суток; утром 5–12 / вечером 18–24 — сводка каскадов
   с 00:00 МСК вместо MOOD; «P главных из U непрочитанных» или «зачитаю все») →
   IMOEX (`/api/market/index-quote`, при сбое молча пропускается) → ближайшее событие
   календаря (`nextEventLine`) → бакеты «Пока вас не было» (только night/morning/day/evening,
   без `older`; архивация по `onComplete` после озвучки) → общее саммари рынка
   (**ТЗ-57:** диалог host+guest через Minimax chat, fallback на plain text кэша) →
   «Самое обсуждаемое за последние сутки» (виральность, при включённом блоке) →
   персональное саммари (без интересов — пропуск) → топ непрочитанных по убыванию score
   (после коллапса каскадов, лимит `broadcastLimit` 5/8/12, без новостей из саммари) →
   полный календарь (при пустом — «Сегодня событий в вашем календаре нет.»).
   Анонс «эфир · N из M» — только визуальный label плеера. Подробный разбор —
   в разделе «Живое открытие эфира и контекстность реплик — ТЗ-256» в конце документа.
2. **Фон:** SSE-новость по тегам → подсветка 4 с + пилик (≥8.5 — тройной) →
   авточтение при юзерском `blocks.autoRead` (ТЗ-46; дефолт вкл с 2026-09-23;
   кулдаун 30 с после запуска эфира).
3. **Саммари-кнопки:** «Моё саммари» → `/api/user/summary?hours=12`;
   «Саммари рынка» → `/api/user/summary-global/cached` (кэш крона, 0 LLM);
  «Свежий обзор» → `/api/user/summary-global` (LLM, кэш 6 ч, повтор без `refresh=1`);
   «Что сегодня» → `/api/calendar`; «Котировки» → watchlist (ТЗ-56: тикеры
   активных тегов портфеля через Finam). Клиентский `summary.ts` — фолбэк,
   когда LLM-эндпоинты недоступны.
4. **Юзер без тегов:** заглушка «Радио молчит, потому что не знает ваших
   интересов» + CTA в настройки тегов Pulse + «послушать общее саммари»
   (`/api/user/summary-global`) — воронка лендинга.

## Диалог общей сводки рынка (ТЗ-57, в проде)

Шаг 2 эфира озвучивает общую сводку не plain text одним голосом, а **диалогом**
ведущий+аналитик (6-8 реплик, голоса по `role` через существующий T2A).

**Пайплайн:** кэш крона (`globalSummary.ts`, Kimi, бесплатно) → `services/radioPodcast.ts`
 берёт `cached.summary` (строка), дёргает **Minimax chat**
(`POST https://api.minimax.io/v1/chat/completions`, нативный fetch, как в `routes/radio.ts`),
промпт требует вернуть `{"dialog":[{role,text}]}` → парсится строгим `parseDialogResponse`
(whitelist ролей host/guest, снимается ```json-обёртка) → кэш 6ч30м в in-memory Map
(аудит F1; греется кроном сводки через `primeMarketDialog`, не лениво),
ключ — первые 200 символов сводки → фронт озвучивает `speakCustom('Саммари: диалог', segments)`.

- **Endpoint:** `GET /api/market/market-dialog` (**публичный с ТЗ-64** — optionalAuth,
  Bearer опционален). 204 если: кэша
  крона нет / не задан `MINIMAX_API_KEY` или `MINIMAX_CHAT_MODEL` / Minimax
  ошибся. Сервис никогда не бросает — fallback на plain text во фронте.
- **Env:** `MINIMAX_CHAT_MODEL` (новая) — имя chat-модели, **не хардкодится**
  (список моделей Minimax меняется; проверить `GET /api.minimax.io/v1/models`
  с тем же ключом). Boot-лог: `logRadioPodcastConfig()` из `index.ts`.
- **In-flight lock:** конкурентные запросы = один вызов LLM (паттерн globalSummary).
- **Фронт:** `lib/radio/fetchMarketDialog.ts` — через api-клиент (Bearer при
  наличии токена; ТЗ-64 endpoint публичный — гость дёргает без токена).
  Префетч в стейт `marketDialog` при появлении `marketCached` — к запуску эфира
  диалог уже готов. В `startBroadcast` страховочный `await fetchMarketDialog()`.
- **Гейты:** бэк `npm run verify:radioPodcast` (11 проверок чистых функций,
  включая съём `<think>` и `<answer>`);
  фронт `fetchMarketDialog.test.ts` (5 тестов, мок api-клиента).
- Исправленная спека: `TZ-57_RADIO_MARKET_DIALOG_v2.md` (аудит v1 нашёл: fetch
  с `credentials:'include'` → вечный 401; неверный путь импорта типа; непроверенная
  модель `M2-her`; тесты на отсутствующем vitest-бэке).

### Персонажи (ТЗ-58)

С 2026-09-24 в эфире постоянные ведущие: **Михаил** (host) и **Татьяна** (guest).

- ТЗ-261: приветствие звучит один раз на эфир (шаг 1 `greeting.ts`). Диалог сводки играет в середине эфира, поэтому:
  - Михаил начинает с короткого перехода к темам сводки — без приветствий и представлений гостя (ведущие постоянные).
  - Татьяна сразу переходит к первой теме, без ответного приветствия.
  - Персональное саммари (`summary.ts`) также начинается сразу с «Персональное саммари. …» / «Ваши интересы пока не заданы…»; неиспользуемый хелпер `helloWord` удалён из `greeting.ts`.
- 6-8 реплик, естественный разговорный ритм. Имена — только при обращении друг к другу.
- Финальная реплика Михаила: «Продолжаем следить для вас за рынком.»
- `max_tokens: 4000` (reasoning-модель M2.x тратит лимит на `<think>`; обрезка
  JSON → молчаливый fallback). Парсер снимает `<think>`, `<answer>`, ```json.

Изменить имена/прощание — одна строка в `SYSTEM_PROMPT` (`services/radioPodcast.ts`).
Важно: при деплое правок промпта — `recreate` контейнера (не `restart`), иначе
in-memory кэш 6ч отдаст старые диалоги. Голоса host/guest — прежние
(presenter_male/female, ТЗ-44), имена звучат только в тексте.

### Кеш mp3: префетч (C) + конвейер (B) — ТЗ-59

Проблема: каждый сегмент ждал TTFB Minimax (1-3 сек) прямо во время эфира —
9-27 сек тишины на диалоге. Решение — единый кеш mp3 с двумя путями наполнения:

- **`lib/radio/mp3Cache.ts`** — `Map<key, Promise<Blob>>`, ключ =
  `text + voice_id + speed + pitch` (pitch в ключе, иначе фолбэк тембром +2
  ломал дедупликацию). LRU 32 записи (~10 МБ), failed-промисы вытесняются
  для retry, параллельные `load()` с одним ключом = один сетевой запрос.
  Abort-signal намеренно не поддерживается: общий промис нельзя оборвать
  одному потребителю — стоп/скиp отбрасывает результат через gen-check.
- **Префетч (C), `RadioPage`** — через 5 сек после появления `marketDialog`
  все сегменты грузятся параллельно (`Promise.all`). Голоса берутся из
  серверного конфига (`/api/radio/config`), темп — текущий `speech.rate` —
  ключи совпадают с плеером, кеш общий.
- **Конвейер (B), `useSpeech.speakSegment`** — пока играет текущий сегмент,
  догружается следующий (включая первый сегмент следующей карточки очереди).
  Playback идёт через `loadMp3` — cache hit = 0 мс между репликами.

Итог: залогиненный юзер жмёт ▶ Эфир через 5+ сек после входа — диалог играет
вплотную. Сразу после входа — первый сегмент ждёт TTFB, остальное подхватывает
конвейер. Тесты: `mp3Cache.test.ts` (6 тестов: дедуп, eviction, retry, pitch).

### Модель TTS — ТЗ-61

Модель озвучки выбирается env `MINIMAX_TTS_MODEL`, дефолт `speech-2.8-hd`
(проверено ключом: обе модели 200 на `t2a_v2`). Откат на `speech-02-hd` —
одна строка в `/opt/pulse/.env` + recreate, без деплоя. Boot-лог:
`[Radio] MINIMAX ready (model=…, voices=10)`. Фронт модель не знает —
выбирает бэк. Тембр Михаила/Татьяны может отличаться от 02-hd (риск Р1 ТЗ-61).

### Backend mp3-кеш — ТЗ-63

Зачем: `POST /api/radio/tts` дёргал Minimax на каждый запрос (TTFB 1–3 с + деньги).
При масштабировании радио на гостей (ТЗ-64) это $-критично. Решение —
per-process in-memory кеш (`src/services/radioMp3Cache.ts`), один сегмент для
всех юзеров генерируется 1 раз за TTL. Только радио: ни таблиц БД, ни миграций.

- **Ключ:** `MODEL \x00 text.trim() \x00 voice_id \x00 speed \x00 pitch`.
  MODEL в ключе (аудит зам. 3) — защита от hot-swap модели: mp3 старой модели
  не отдаются под новой. `MINIMAX_TTS_MODEL` — единый источник в
  `config/radio.ts` (ТЗ-66-lite), `radioMp3Cache.ts`/`radio.ts` импортируют.
- **TTL 24ч** (аудит F4) — mp3 живёт дольше сводки/диалога (6ч): диалог
  меняется, но общие фразы и повторяющиеся тексты продолжают отдаваться из
  кэша; MODEL в ключе защищает от рассинхрона при смене модели.
  Протухшие вытесняются лениво при `cacheGet`. **Лимиты:** 256 записей / 80 МБ
  (≈14 диалогов: 9 сегм × 2 голоса × ~300 КБ), FIFO eviction с LRU-touch.
- **Single-flight:** `inflight Map` — N параллельных miss с одним ключом = 1
  upstream-вызов; на error кэш **не** пишется (инвариант «не отравить»).
- **Цепочка handler:** kill-switch → валидация → apiKey → cache hit? (отдать,
  `recordTtsResult('ok', lat, 'hit')`, лимитер не трогаем) → `checkRateLimit`
  (ТОЛЬКО на miss) → `getOrFetchMp3` → `fetchAndDecodeMinimax` (бросает при
  ошибке → 502, кэш не пишется). Ответ маркируется `X-Radio-Cache: HIT|MISS`.
- **Лимитер** (`checkRateLimit` в `rateLimit.ts`): обёртка над лимитером с
  промисом; false резолвится только при `res.headersSent` (лимитер реально
  отправил 429), иначе ждём второй тик (аудит зам. 1 — защита от тайминга
  express-rate-limit). Худший кейс — лишний 429, а не пропущенный miss.
- **AbortController** создаётся внутри fetcher'а (аудит зам. 2): shared
  single-flight fetch не отменяется по disconnect отдельных ждущих; отключение
  клиента во время T2A (1–3 с) upstream не рубит — результат дописывается в
  кэш. Предохранитель — таймаут 30 с.
- **Метрики:** `recordTtsResult` принимает `source: 'hit'|'miss'|'unknown'`
  (дефолт 'unknown' — старые call-sites валидны); в админке
  `/api/admin/metrics?section=radio` появились `cache_hit`, `cache_miss`;
  эксплуатационный лог каждые 100 запросов печатает `cache(hit/miss)=N/M`.
- **Клиентский кеш ТЗ-59 не тронут** — он убирает сетевой RTT, серверный —
  деньги/TTFB на shared-сегментах; дублирование оправдано.
- **Долги ТЗ-63 (вне его скоупа):** pre-warm при boot (Д3, кеш пуст после
  recreate ~до первого эфира). ~~admin-endpoint для `clearRadioMp3Cache()` (Д2)~~
  и ~~stats кеша в админке (Д4)~~ — **сделано в ТЗ-65** (dashboard MP3-кеша,
  см. ниже).
- **Воспроизводимость:** при recreate контейнера кеш пуст (in-memory) — первый
  эфир после рестарта снова платный, дальше hit. Verify:
  `npm run verify:radioMp3Cache` (17 проверок: miss/hit, single-flight,
  различие ключей, eviction 80 МБ, error-инвариант).

## Аудит кеша радио — F1–F5 + ТЗ-66-lite (2026-09-26)

Экономика кеша: цель — максимум ответов из кэша при минимуме запросов к
Minimax. Пять находок аудита и архитектурная правка:

- **F1 — диалог греется вместе со сводкой.** Раньше диалог (`getMarketDialog`)
  генерировался лениво по первому запросу юзера → каждый раз после протухания
  TTL первый слушатель ждал chat-генерацию. Теперь крон `globalSummary` после
  успешной генерации сводки вызывает `primeMarketDialog(summary)`
  (`radioPodcast.ts`) — диалог готов до первого юзера. TTL диалога поднят
  6ч → **6ч30м**: крон перегенерирует сводку не в момент протухания, а в
  половине часа, а оставшиеся ~30 мин стохастически доигрывают старый диалог
  (сглаживание burst-генераций). Ошибка диалога не ломает крон (локальный
  try/catch, лог `dialog priming skipped`).
- **F2 — prewarm грел неверный pitch.** Плеер при равных голосах ролей
  просит pitch 2 для «аналитика», prewarm грел pitch 0 → гарантированный MISS
  на каждой реплике. Теперь pitch считается по правилу плеера и входит в
  ключ дедупа (`text\x00voice\x00pitch`).
- **F3 — race hit/miss в метриках.** При single-flight N параллельных miss с
  одним ключом: один ушёл в upstream, остальные дождались и получили
  `{hit: true}` — но handler писал 'miss' и заголовок `X-Radio-Cache: MISS`.
  Теперь handler берёт флаг `racedHit` из результата `getOrFetchMp3` —
  метрика и заголовок отражают реальный источник.
- **F4 — TTL mp3-кэша 6ч → 24ч.** Синхронизация TTL mp3 с TTL диалога не
  давала экономии на повторах: диалог менялся раз в 6ч, mp3 протухал вместе
  с ним. Общие фразы и неизменные сегменты теперь живут сутки; MODEL в ключе
  страхует от выдачи старой модели.
- **F5 — фронт LRU 32 → 64.** Эфир префетчит до ~40 сегментов (5 блоков × 8
  новостей), при лимите 32 LRU вытеснял ещё горячие сегменты. 64 ≈ 20 МБ —
  безопасно для мобильных.
- **ТЗ-66-lite — единый конфиг.** Статические константы Minimax (URL, модель,
  белый список голосов) собраны в `src/config/radio.ts`; `routes/radio.ts`,
  `services/radioMp3Cache.ts`, `services/radioSettings.ts` импортируют оттуда.
  `adminMiddleware` перенесён из `routes/admin.ts` в
  `src/middleware/admin.ts` (re-export сохранён). Намеренно **не** сделано:
  metricsCenter / cronRegistry (проблемы 3/4/6 ТЗ-66) — ROI низкий, текущие
  логи достаточны.

## Публичный эфир для гостей — ТЗ-64 (2026-09-27)

Радио открыто гостям: снят login-gate с `/radio`, гость слушает общий эфир
(приветствие с гостевым CTA → диалог сводки → календарь). Персональные блоки
деградируют сами по `isLoggedIn`-guard'ам. Prerequisite — ТЗ-63 (mp3-кеш):
без него 1000 гостей = 9000 upstream T2A, с ним hit rate ~99% после первого эфира.

- **`src/middleware/optionalAuth.ts`** — пропускает без токена; валидный токен →
  `req.user`; битый/протухший → молча как гость (НЕ 401). Извлечение токена —
  общий хелпер `extractToken` из `auth.ts` (не дублируем логику).
- **Публичные роуты:** `/api/radio/tts`, `/api/radio/config`,
  `/api/market/market-dialog` — `authMiddleware` → `optionalAuth`.
  Лимитер `/tts` без изменений: `userId || IP` (гость → по IP, 100/мин на miss).
  Kill-switch `service_enabled` первым check в handler — гостей тоже отключает.
- **Сводка гостю — НОВЫЙ роут НЕ нужен:** публичный `/api/public/summary-global`
  (ТЗ-55) уже отдаёт тот же кэш (`getCachedGlobalSummary`, read-only, 404 если
  пусто). `fetchMarketCached` ходит туда для всех — единый кодовый путь без
  ветки по токену.
- **Фронт:** login-gate убран; `buildGreeting(unread, d, isLoggedIn)` — гостю
  после стандартного приветствия добавляется CTA-блок со sound tag `<#0.5#>`
  (пауза speech-2.8-hd, ключ кеша включает текст); календарь греется для гостя
  (`/api/calendar` публичный); «◉ моё саммари» скрыт (`SummaryBar isLoggedIn`).
- **LLM-расход:** гость НЕ триггерит генерацию — globalSummary read-only,
  диалог общий с in-flight lock (аудит F1: греется кроном вообще до юзеров).
- **Долги:** CAPTCHA/анти-abuse, аналитика гостей, гостевые настройки голоса —
  вне ТЗ-64.

## Глобальный мини-плеер — ТЗ-67 (2026-09-27, фронт)

Эфир не прерывается при навигации: `useSpeech()` поднят в единый `SpeechProvider`
(App.tsx), Audio живёт в нём. На всех страницах, кроме `/radio`, плавает
`GlobalPlayerBar` (fixed bottom): ON AIR / ПАУЗА / IDLE, крестик ✕ = стоп + скрыть.
Клик по плееру → навигация на `/radio`. Cyan-ребрендинг (рамка, эквалайзер,
play/pause, hover крестика); legacy PlayerBar на `/radio` не тронут (red).

- **Отступ от патча ТЗ:** опции useSpeech (onEntryEnd, provider, голоса,
  tagMap) живут в RadioPage — провайдер создаёт хук без опций, RadioPage
  прокидывает их через `speech.updateOptions()` (паттерн latest-ref, ТЗ-67
  это упустило — без правки сломалась бы отметка прочитанных).
- **Видимость:** плеер появляется после первого запуска эфира (не сразу —
  иначе IDLE-плашка висела бы у всех посетителей; нестыковка жизненного
  цикла в ТЗ). `dismissed` сбрасывается при новом ▶ на /radio — плеер
  возвращается (в ТЗ сброса не было, «вернуть плеер» не работало бы).
- **Контент внизу:** `padding-bottom: 80px` на body пока плеер виден (Р2 ТЗ).
- **ТЗ-67-HOTFIX (`310147d`):** (1) `everStarted` — sticky ref: после ■ плеер
  остаётся в IDLE, исчезает только по ✕; (2) убран race в `useSpeech`:
  присваивания opts-ref'ов на каждом ре-рендере затирали `updateOptions`
  дефолтами → после навигации provider сбрасывался в browser и голос менялся.
  `updateOptions` — единственный writer.
- **ТЗ-67-FIX (`9b2d373`):** iOS safe area — `bottom: calc(16px +
  env(safe-area-inset-bottom))`, не перекрывает home indicator.
- **ТЗ-67-HOTFIX-2 (`c7a156d`):** `transform: translateZ(0)` у `.gpu-content`
  (main) создавал containing block для `position: fixed` — плеер висел в конце
  документа, а не внизу viewport. Плеер вынесен sibling Layout (вне main).
  Аудит: ~30 fixed-модалок внутри main теоретически подвержены той же
  особенности (покрыты inset-0, latent) — отдельный долг.
- **Долги:** persistence после F5 (Д1), drag-to-dismiss (Д2), split Context
  на state/actions при росте потребителей (Д6), горячие клавиши (Д4).

## Выбор голосов в админке — ТЗ68 (2026-09-28)

В табе «Радио» админки — `VoicePicker`: сетка голосов по семействам с ▶
превью, фильтр «Все/Доступные», красная метка для голосов вне тарифа,
сохранение в runtime-флаги (`PUT /api/admin/radio-flags`, тот же механизм
что и в ТЗ-45 — юзеры подхватывают за ~5 мин без деплоя).

- **`src/config/radio.ts`** — словарь `MINIMAX_VOICES` (15 голосов:
  presenter/audiobook/qn/English_Graceful_Lady) с метаданными
  (labelRu/labelEn/gender/age/language/tone). Только реально существующие
  голоса: словарь одновременно является production-whitelist'ом
  (`MINIMAX_VOICE_IDS`/`_SET` — производные; валидация флагов в
  `radioSettings.ts` и `/tts` продолжает работать). В словарь нельзя
  добавлять голосы «по документации» без probe'а — 10 English_* из ранней
  редакции ТЗ вернули 2054 и были удалены (`e4edeb1`).
- **`src/services/radioVoices.ts`** — `getAvailableVoices()`: POST
  `/v1/get_voice` × 3 типа (system/voice_cloning/voice_generation), кэш 24ч
  in-memory, fallback на статический словарь (source: 'static'). Парсинг
  ответа — `pickVoiceList`: реальный API кладёт список под `system_voice`
  (332 голоса), клонированные под `voice_cloning`, `voice_generation` может
  быть null. **Каталог ≠ доступные аккаунту**: словарные голоса
  (presenter_male и др.) в каталоге ОТСУТСТВУЮТ, но работают через t2a_v2 —
  поэтому словарь всегда добавляется поверх каталога (дедуп по id).
  Probe: для всех словарных голосов тихий t2a_v2 («Тест», concurrency 8,
  ~24 платных символа раз в сутки) → `inAccount` true/2054→false/undefined.
  `generatePreviewMp3` — синхронный TTS без кэша; 2054 бросает
  `VoiceNotInAccountError` (HEX-декодирование audio, не base64).
- **Роуты (`src/routes/admin.ts`, adminMiddleware):**
  `GET /api/admin/radio/voices` ({voices, source, count}),
  `POST /api/admin/radio/voices/preview` (mp3; 400 на пустой/>1000 text;
  503 minimax_not_configured; 503 voice_not_in_account для 2054),
  `GET /api/admin/radio/voices/custom` (cloned/generated, заглушка ТЗ69).
  Rate-limit на preview нет — adminMiddleware достаточно (доверенная среда).
  Жёсткий whitelist voice_id НЕ применяем — смысл ТЗ в пробе голосов вне
  списка; защиту эфира держит словарь (сохранение недоступного голоса
  заблокировано на фронте кнопкой save disabled).
- **Фронт:** `components/admin/VoicePicker.tsx` (превью через
  `adminApi.postBlob` — POST с Blob-ответом, таймаут 60с, единая точка
  auth/401/429; без хардкода URL), чистые helpers в
  `lib/admin/voicePickerUtils.ts` (группировка/фильтр, 5 юнит-тестов).
- **Гейты:** `npm run verify:radioVoices` — 17 проверок (словарь, merge,
  эвристики, кэш, fallback, hex, 2054) со стаббингом fetch.
- **Смоук на VDS (`e4edeb1`):** /voices 200 (343 голоса: 332 каталог + 15
  словаря − пересечения, source minimax), превью presenter_male 200
  (ID3-заголовок), Russian_Reliable_Man → 503 voice_not_in_account, пустой
  text → 400, без токена → 401.
- **Известная особенность:** probe ~11–15 из 15 словарных голосов за первый
  заход (нестабильные сетевые ошибки → inAccount undefined = без метки,
  перезамер при рефетче кэша раз в сутки).

## Фоновая музыка в эфире — TZ70 (2026-09-28)

Между блоками новостей, когда юзер всё прочитал и ждёт следующую новость,
в эфире играет случайный трек из локальной папки `/opt/pulse/music` на VDS.
v1: без WebAudio API, без адаптивности (shuffle), файлы загружает админ.

- **Триггер (все условия):** `radio_flags.music_enabled` (админ, kill-switch)
  && `localStorage.pulse_music_enabled` (юзер, дефолт вкл) &&
  `!speech.isSpeaking` && `unreadCount === 0`. Глобально на всех страницах
  (дух ТЗ-67 «слушать и изучать платформу`), не только /radio.
- **Сценарий:** fetch `/api/radio/music/next` → `{ url: null }` → тишина,
  **без интро-фразы** (graceful degradation, юзер не узнает о функции).
  Трек есть → один раз за idle-сессию фраза ведущего (`speakCustom`,
  голос minimax_host_voice) → `<audio>.play()`. Трек доиграл → следующий
  (без фразы). Прерывание (SSE-новость / ▶ эфира / флаг выкл) → fade-out
  volume 1.0→0 за 1.5 с (30 шагов × 50 мс), затем pause. Новая idle-сессия
  после прерывания начинается снова с фразы.
- **Бэк:**
  - `src/config/radio.ts` — `PULSE_MUSIC_DIR` (env, дефолт /opt/pulse/music),
    regex имени `N_title_YY_tempo_genre.mp3` (genre `[a-z0-9]+`), лимиты:
    50 файлов / 10 МБ на файл / 2 ГБ папка (disk-cap H-1) / 200 символов
    имени / 10 range-parts.
  - `src/services/radioMusic.ts` — `listMusicFiles()` (in-memory кэш TTL 30 с,
    заодно shuffle-order round-robin без повторов), `pickRandomMusic()`,
    `parseMusicFilename()`, `validateMusicFilename()` (H-4: null byte /
    separator / length / hidden / regex — единая точка для всех роутов),
    `getMusicFolderSize()` (H-1), `hasMp3MagicBytes()` (ID3 / 0xFFFB /
    0xFFF3 / 0xFFF2 — второй слой поверх nosniff), `ensureMusicDir()`
    (mkdir при старте, idempotent).
  - Публичные роуты (`routes/radio.ts`, optionalAuth + radioMusicLimiter
    100/мин, ключ userId||IP): `GET /music/next` (пусто → 200 `{url:null}`,
    не 404), `GET /music/list` (админ-диагностика), `GET /music/file/:filename`
    (Range support, `nosniff` + `inline` + `Accept-Ranges`, Cache-Control
    1 ч; Content-Length НЕ ставим руками — sendFile сам, иначе конфликт с 206;
    >10 range-parts → 416).
  - Админ-роуты (`routes/admin.ts`, adminMiddleware): `POST /music/upload`
    (multer, field 'file'; fileFilter = validateMusicFilename → 400
    invalid_filename; duplicate → 409 (H-3, fs.access в diskStorage.filename);
    magic bytes → 400 not_an_mp3; 413 file_too_large / folder_too_large;
    count > 50 → 400 too_many_files), `DELETE /music/:filename`,
    `PATCH /music/:filename` (rename, target exists → 409).
  - Флаг `music_enabled: boolean` в `RadioFlags` (radioSettings.ts), дефолт
    true; публично отдаётся как `radio_music_enabled` в `/api/radio/config`.
  - **Лимитер** `radioMusicLimiter` в `middleware/rateLimit.ts`.
- **Инфраструктура (критично):** `/opt/pulse/docker-compose.yml` — bind-mount
  `/opt/pulse/music:/opt/pulse/music` у backend (без него треки писались бы в
  overlay-слой контейнера и терялись при recreate). Бэкап compose:
  `docker-compose.yml.bak-tz70`. Папка создаётся кодом при старте, но mount
  должен быть в compose. Загрузка руками: `scp` в `/opt/pulse/music/`.
- **Фронт:**
  - `src/lib/radio/musicUserFlag.ts` — единый `localStorage
    .pulse_music_enabled` (дефолт вкл) + событие `pulse_music_toggled`
    (текущее окно) + `storage` (другие табы); `useMusicUserFlag()` реактивен.
  - `src/hooks/useMusicOnIdle.ts` — машина состояний (см. сценарий выше);
    deps эффекта сужены до isSpeaking/speakCustom (весь объект speech давал
    бы перезапуски на каждый рендер контекста).
  - `src/components/MusicOnIdleWrapper.tsx` — тонкий wrapper, монтируется в
    App.tsx sibling'ом к GlobalPlayerBar внутри SpeechProvider (где есть и
    UnreadCountContext).
  - Иконка ♪ в `GlobalPlayerBar` (быстрый toggle) + секция «Музыка в эфире»
    в `SettingsPanel` — оба пишут в общий ключ и реактивно синхронизированы.
  - `components/admin/MusicLibraryTab.tsx` — вкладка в табе «Радио»
    (между VoicePicker и Mp3CacheDashboard): drop-zone upload (multipart,
    `adminApi.postForm` — Content-Type НЕ ставим руками, boundary браузер),
    rename/delete, превью через публичный `/api/radio/music/file/...`,
    polling 30 с (M-3 аудита). Toggle kill-switch в блоке флагов RadioTab.
  - `adminApi.postForm` в `lib/api.ts` — multipart POST, таймаут 120 с,
    err.code/err.reason из тела ошибки.
- **Лимитер админки:** админ-API (`/api/admin/*`, включая upload музыки/SFX,
  метрики, mp3-cache dashboard) идёт через отдельный `adminLimiter`
  (`middleware/rateLimit.ts`): 900 запросов / 15 мин (3× от общего apiLimiter
  300/15min). apiLimiter для `/api/admin` не считает (skip), иначе двойной
  учёт съедал бы выигрыш. Ключ — `userId || IP` (adminMiddleware внутри
  роутов отрабатывает позже, поэтому фактически ключ по IP).
- **Гейты:** бэк `node scripts/verify-radio-music.js` — 22 проверки (парсер,
  валидация H-4, magic bytes, флаги, presence роутов, заголовки, лимитер).
  Фронт: 6 юнит-тестов `musicUserFlag.test.tsx` (итого 188/188), tsc.
- **Смоук на VDS (23/23, `809efa1` + volume):** пустая папка → list `[]` /
  next `{url:null}`; трек на хосте виден через bind-mount (list/next/file
  200/206, nosniff + accept-ranges); traversal/hidden → 400; 11 range-parts →
  416; upload bad name → 400, fake mp3 (HTML) → 400 not_an_mp3, duplicate →
  409, guest → 401; delete → 200 / повторно 404; флаг `music_enabled` в
  config + PUT radio-flags false/true работает.
- **Особенности эксплуатации:** список треков кэшируется 30 с (после scp на
  хост трек появится в next/list до 30 с — TTL; upload через админку
  инвалидирует кэш мгновенно). Rate-limit 100/мин на юзера — за NAT все
  юзеры одним IP делят лимит (v1 приемлемо, гости редко слушают музыку).
  Без треков — полная тишина, никаких следов функционала в UI.
- **Security (аудит SECURITY_TZ70_AUDIT):** закрыто H-1 (disk-cap 2 ГБ),
  H-2 (nosniff + inline), H-3 (duplicate 409), H-4 (validateMusicFilename),
  M-1 (rate-limit + range-parts лимит), M-2 (masked logging — только коды,
  без путей), M-3 (polling 30 с). Magic bytes — дополнение поверх аудита.

## WebAudio pipeline + SFX-библиотека — TZ71 (2026-09-28)

Единый `AudioContext` на сессию вместо разрозненных `<audio>`: музыка (TZ70)
и TTS (useSpeech) раньше жили в двух независимых элементах — музыка просто
обрывалась на новости. Теперь три gain-канала в одном миксе.

- **Архитектура (`pulse-frontend/src/services/audioContext.ts`):** singleton
  `AudioContext` + `musicGain` (0.3) / `sfxGain` (1.0) / `ttsGain` (1.0) →
  destination. Персистентные `<audio>`-элементы каналов (`getMusicElement` /
  `getSfxElement` / `getTtsElement`) — по одному `MediaElementAudioSourceNode`
  на элемент (создавать source на каждый `new Audio()` утекало бы узлами).
  `fadeOutMusic(onComplete?, durationMs = MUSIC_FADE_OUT_MS)` / `fadeInMusic(target)` —
  `linearRamp` на audio thread (sample-precise вместо setInterval по volume),
  перед каждым fade — `cancelScheduledValues` (иначе рампы суммировались бы).
  `stopMusicGain` — мгновенный ноль (тумблер OFF / отмена skip).
- **Жизненный цикл (`contexts/AudioContextContext.tsx`):** lazy init по первому
  user gesture (click/keydown/touchstart) + `resumeAudio()` на
  `visibilitychange` (Chrome суспендит контекст фоновых вкладок — без resume
  gain-рампы не двигаются: `currentTime` заморожен). Provider — обёртка над
  SpeechProvider в App.tsx.
- **Музыка (`useMusicOnIdle`):** fade-out 1.5 с при прерывании, далее `pause()`
  **без сброса src/currentTime** — возврат в idle resume того же трека с того
  же места (fade-in 3 с, решение TZ71 #9/#10). Новый fetch `/music/next` только
  при естественном окончании трека.
- **TTS (`useSpeech`):** минимакс-сегменты играют персистентным ttsGain-элементом
  (`audio.src = blobUrl` per segment, lifecycle/genRef не менялись).
- **SFX-cue:** `lib/radio/sfx.ts` `playSfxCueFromLibrary()` — `GET /radio/sfx/next`
  → случайный файл из библиотеки через sfxGain; **фолбэк на синтетический
  `beep()`** (sound.ts) при пустой папке/ошибке сети. RadioPage: обычная новость
  → SFX-файл (beep как фолбэк), важная (score ≥ 8.5) → прежний `beepCritical()`.
  sound.ts теперь тоже идёт через общий контекст/sfxGain (единый уровень громкости).
- **Бэк (симметрично TZ70, отдельный сервис — НЕ обобщение radioMusic):**
  - `src/config/radio.ts` — `PULSE_SFX_DIR` (env, дефолт /opt/pulse/sfx), regex
    `[a-z0-9_]+.(mp3|wav|ogg)` (i), лимиты: 20 файлов / 2 МБ на файл / 100 МБ
    папка (H-1) / 100 символов имени / 10 range-parts.
  - `src/services/radioSfx.ts` — `listSfxFiles()` (кэш TTL 30 с), `pickRandomSfx()`
    (true-random, повторы допустимы), `validateSfxFilename()` (H-4 — единая точка),
    `getSfxFolderSize()` (H-1), `hasSfxMagicBytes(buf, filename)` — сигнатура
    **по расширению**: mp3 (ID3 / 0xFFFB / 0xFFF3 / 0xFFF2), wav (RIFF+WAVE,
    ≥12 байт), ogg (OggS), `ensureSfxDir()`.
  - Публичные роуты (optionalAuth + radioMusicLimiter): `GET /sfx/next`,
    `/sfx/list`, `/sfx/file/:filename` (Content-Type по расширению: audio/mpeg,
    audio/wav, audio/ogg; Range/nosniff/inline как у music).
  - Админ-роуты: `POST/DELETE/PATCH /radio/sfx/{...}` — upload через multer
    (fileFilter = validateSfxFilename → 400 invalid_filename; duplicate → 409;
    magic bytes по формату → 400 not_an_audio; 413 file_too_large (2 МБ) /
    folder_too_large (100 МБ); count > 20 → 400 too_many_files).
  - Почему отдельный сервис, а не `radioAudio.ts` из ТЗ: у music метаданные
    в имени + round-robin, у sfx — нет; обобщение сломало бы TZ70
    verify-скрипт и размазало различия по kind-ветвлениям.
- **Инфраструктура:** bind-mount `/opt/pulse/sfx:/opt/pulse/sfx` в compose
  (бэкап `docker-compose.yml.bak-tz71`); папка создаётся кодом при старте.
- **Фронт-админка:** `components/admin/SfxLibraryTab.tsx` (upload с
  progress-bar TZ70 v3, rename/delete, превью; polling 30 с) — в табе «Радио»
  над Music Library.
- **Гейты:** бэк `verify-radio-music.js` — 32 проверки (music 22 + sfx 10).
  Фронт: `sfx.test.ts` (+5: склейка URL, фолбэки), итого 193/193, tsc.
- **Аудит ТЗ (отклонения от TZ71):** хук `useNewsCue` со своим SSE-подключением
  и своей очередью новостей **не реализован** — он дублировал бы существующие
  `useRadioSse` + авточтение (ТЗ-47) и приводил бы к двойной озвучке; очередь
  новостей уже решает speech-контекст (MAX_QUEUE 30). SFX-cue встроен в
  существующий `handleSseNews`. Fade/очередь «новость дочитывается» достигаются
  существующей машиной: isSpeaking → interrupt музыки → idle → resume.

## Music-on-Idle: исправление автозапуска музыки — TZ73 (2026-09-29, фронт)

Репорт «музыку залил, галочка включена, новости прослушал — тишина». Два
независимых root cause (оба фронт):

- **Bug #1 — idle никогда не наступал.** Условие было `!isSpeaking &&
  unreadCount === 0`, но `unreadCount` (UnreadCountContext) инкрементится
  SSE-событиями и НЕ сбрасывается после прослушивания эфира — после первой
  пачки новостей idle стабильно false. **S-1:** источник истины заменён на
  реальную очередь эфира — `idle = !isSpeaking && speech.queue.length === 0`.
  Важно: собственная интро-фраза тоже лежит в queue (speakCustom кладёт её
  туда же), поэтому сброс introPlayedRef идёт только по **реальным новостям**
  (`queue.some(e => !e.item.id.startsWith('custom-'))`), а не по длине очереди
  и не по `!isSpeaking` — оба варианта (включая диф ТЗ) давали бесконечный
  цикл «музыкальная пауза» ×N вместо запуска трека.
- **Bug #2 — autoplay-policy бесшумно.** `audio.play()` reject'ился без
  логов. **S-2:** `console.warn/error` на все ветки (NotAllowedError,
  пустая папка `{url:null}`, сеть, resume) — причина тишины видна в DevTools.

Улучшения UX (вторым слоем того же коммита):

- **S-3 `components/radio/MusicGate.tsx`** — обёртка плеера: любой клик
  (onClickCapture, без stopPropagation — штатные действия плеера не ломаем)
  резюмит AudioContext; пока контекст не готов, над плеером висит чип
  «🔇 КЛИК → ЗВУК».
- **S-4** `useRadioConfig`: `refetchOnWindowFocus: true` — админский toggle
  флага виден юзеру при возврате на вкладку, а не через 5 минут staleTime.
- **S-5** `lib/radio/radioFlagsSync.ts` — cross-tab broadcast через
  localStorage `storage`-событие + CustomEvent: RadioTab и VoicePicker зовут
  `broadcastRadioFlagsChange()` после PUT `/api/admin/radio-flags`, открытые
  вкладки инвалидируют `['radio','config']` мгновенно. Private mode — try/catch.
  Полноценная замена — SSE flags-changed (TZ-72 P1-1), слои совместимы.

Файлы: `hooks/useMusicOnIdle.ts` (S-1+S-2), `components/radio/MusicGate.tsx`
(новый), `components/radio/GlobalPlayerBar.tsx` (обёртка), `hooks/useRadioConfig.ts`
(S-4+S-5), `lib/radio/radioFlagsSync.ts` (новый), `pages/admin/RadioTab.tsx` +
`components/admin/VoicePicker.tsx` (broadcast). Опциональный `resetUnread` в
`useSpeech.stopAll` из ТЗ не внесён — useMusicOnIdle больше не зависит от
UnreadCountContext вообще.

## Роадмап

- **v1 (ТЗ-42+43+44):** страница `/radio` (прямая ссылка; пункт в NavBar/Footer
  убран временно — см. выше).
- **v2:** виджет на главной, алерты котировок/портфеля (когда появится общий
  поток алертов Pulse). ~~Управление серверными флагами из админки~~ — сделано в ТЗ-45.
- **v3:** пуши «новое в эфире», утренний ритуал в TG/email, авторизация SSE.
- **Далёкое:** крупные сделки и IPO, экспорт подкаста дня в файл.

## Дизайн-решения и почему

| Решение | Почему |
|---|---|
| Тонкий рендер, радио не производит контент | Весь контент уже существует и персонализован; радио быстрее обычного эфира — нет сетки вещания и повторов |
| Прочитанность = озвучка, включая скип после старта | Иначе «эфир на вечер» разрастался бы бесконечно; v1 без opt-out осознанно |
| Оценка только числом, без словесных категорий | Число уже есть в БД (`tag_impact[].score`), категории — выдумка поверх данных |
| `GET /api/radio/config` с authMiddleware, не admin | Флаги нужны каждому юзеру страницы; `/api/features` boolean-only |
| Broadcast `news` из News Processor, не из cron | Иначе payload пустой и фильтрация по тегам мертва (блокер Б1 ревью) |
| Флаги в БД `_radio_settings` + таба «Радио» в админке (ТЗ-45) | Изменение без деплоя, аудит смен в activityLog; цена — двойной кэш, раскатка ~6 мин |
| Дефолт авточтения выкл + AUTO-бейдж + лимит очереди 30 + кулдаун 30 с (ТЗ-47) | Баг «нажал плей — прилетело прямо много»: каждая SSE-новость вставала в очередь поверх эфира. RADIO.md §4.1 (дефолт «важные») противоречил коду («все») — действует дефолт «выкл», юзер включает сам; существующие localStorage не мигрируем |
| Автоплей — в SettingsPanel, не в AdminPanel (ТЗ-49) | Юзерская настройка в конструкторе эфира — путаница: у обычного юзера нет доступа в админку, это его персональное радио. Тумблер «Автоплей новых» — первой секцией в настройках эфира; из BLOCK_META убран, хранение то же (`blocks.autoRead`) |
| Browser-голоса заблокированы, пока жив Minimax (frontend `3e7a9cd`) | Селекты «Голос ведущего/аналитика» — фолбэк на speechSynthesis при 503 tts_not_configured, а не дубль серверных голосов из `_radio_settings`. При живом провайдере выглядели дублем админки и сбивали юзера — теперь приглушены (opacity-40, disabled) с подписью, при фолбэке разблокируются автоматически |
| Порядок автоэфира: приветствие → общее → персональное → новости → календарь (ТЗ-53, frontend `bfed6b5`) | Один клик ▶ Эфир = полный сценарий «контекст → личная выжимка → детали → что смотреть дальше»; `market` не формируется заново (кэш, иначе fire-and-forget); новости из персонального саммари исключены из топа (`pickedIds`), чтобы не озвучивать дважды; calLine убрана из приветствия — календарь звучит целиком в конце |
| Шаг 2 эфира — `await readMarketSummary()`, guard `speech.isSpeaking` (ТЗ-54, frontend `abc665b`) | Ревью ТЗ-53: fire-and-forget вклинивал саммари рынка в конец эфира (IIFE не возвращался наружу — await ждал undefined); двойное ▶ эфир гоняло два эфира параллельно. Guard readMarketSummary по `segments?.length` — market с пустыми сегментами рефетчится, а не молчит. ⚠️ Частично отменено ТЗ-55: await больше не нужен — шаг 2 перешёл на кэш крона, LLM из эфира исключён; guard `isSpeaking` оставлен |
| Два источника саммари рынка: `marketCached` (кэш крона, 0 LLM) и `marketFresh` (LLM, порог свежих) — ТЗ-55, backend `c7ecf7a`, frontend `ad614ed` | Одна кнопка серая до 50 свежих = юзер без контекста + платный LLM на каждый клик. Разделение: жёлтая кнопка живёт с первого крона (~3 мин после boot), эфир использует только её (0 списаний Kimi); циановая «свежий обзор» — LLM. Read-only эндпоинт без лимитера (O(1) in-memory), 204 → фронт ретраит 30с × 60 попыток |
| Watchlist котировок — Finam по активным тегам портфеля, не Binance-хардкод (ТЗ-56) | Крипто-хардкод с симуляцией цен — техдолг с TODO. Единый провайдер Finam уже обслуживает графики новостей и портфели — watchlist встаёт в ту же инфраструктуру (кэш 2 мин, лимит 200 req/min держится кэшем). Персонализация бесплатно: тикеры уже резолвятся в `enriched_data` тегов. Прямой fetch с кукой отвергнут — authMiddleware читает только Bearer, опрос строго через api-клиент |
| Счётчик непрочитанных: optimistic readIds + invalidate ['radio','feed'] с дебаунсом 1 с + focus-рефетч, staleTime 30 с (ТЗ-50) | Баг «прослушал всё — плеер показывает непрочитано 40»: POST /read уходил на сервер, но кэш ленты (2 мин staleTime) не инвалидировался. Дебаунс — один рефетч после эфира вместо N; focus — актуальный счётчик при возврате на вкладку |
| Minimax через серверный прокси | Ключ в браузере = скомпрометирован; плюс единая точка метрик/лимитов |

## Связи

- DEPLOYMENT.md — env-таблица (`MINIMAX_API_KEY`), правила установки ключей.
- ARCHITECTURE.md §Real-time Updates (SSE) — payload `news` и история фикса.
- RADIO.md (пакет радио) — продуктовый контекст и сценарии.
- `docs/market-data.md` — market-провайдеры Finam (watchlist ТЗ-56, алиасы
  MOEX→MISX/NASDAQ→XNGS/NYSE→XNYS) и MOEX ISS (`/api/market/index-quote` ТЗ-256,
  TLS-агент с корнем Минцифры для MOEX ISS и крона Sentiment Index).
- ТЗ-42…61, 251/253/254/255/256/257 (выполненные ТЗ — в `сделанные тз/` у владельца;
  разделы по ТЗ-251…257 — в конце этого документа), REVIEW_RADIO_TZ42_V31.
- Прототип-донор `radio-app/` — песочница, в прод не переносится целиком
  (переносятся 10 компонентов, useSpeech с genRef, greeting/scripts/share/sound/
  summary/config — карта в ТЗ-44 задача 3).

## Дедупликация speakCustom — TZ74 (2026-09-30, фронт)

Репорт: «жму next — в очереди три Персональное саммари, не исчезают». Причина:
кнопки ▶ у блоков SummaryBar (Персональное саммари, Повестка дня, котировки)
зовут `speech.speakCustom`, который клал блок в очередь БЕЗ проверки на дубль —
N кликов = N полных копий, дослушивать их по кругу. Играющая запись до конца
сегментов остаётся `queueRef.current[0]`, поэтому дедупликация по `label`
(`queueRef.current.some(e => e.label === label) → no-op`) покрывает и текущую
карточку, и ожидающие. Легальные повторы не пострадали: `startBroadcast` делает
`stopAll()` перед построением (очередь пуста → дедуп не мешает), а после
прочтения блока очередь освобождается и блок можно слушать снова. Новости
(`enqueue`) дедупились по `item.id` и раньше. Коммит `4459693`.

## Стоп эфира = тишина — TZ75 (2026-09-30, фронт)

Репорт: «жму ■ стоп — начинает играть музыка». `stopAll` очищал очередь →
useMusicOnIdle видел `!isSpeaking && queue.length === 0` = idle → запускал
музыку. Семантика «стоп значит стоп»: музыка-on-idle должна играть только
после ЕСТЕСТВЕННОГО доигрывания эфира, не после ручного останова. Фикс:
флаг `userStopped` в useSpeech (`stopAll` → true; любой `enqueue`/`speakCustom`
→ false), хук музыки добавил `!userStopped` в условие idle. Пропуск через ⏭
до конца эфира музыку НЕ блокирует — это не «стоп», юзер остаётся в контексте
прослушивания. Коммит `dd994e2`.

## Эпохи воспроизведения озвучки уроков — ТЗ-178 (2026-10-17, фронт)

Репорт: при быстрой навигации между блоками озвучки урока несколько потоков
воспроизведения наслаивались друг на друга. Корень: озвучка уроков держалась
в ref'ах отдельных кнопок; при пересборке DOM (раскрытие/скрытие блоков,
перерисовка страницы) ref терялся, новая кнопка получала новый аудиоэлемент,
а старый поток продолжал играть без ссылки на него — его уже невозможно было
остановить из интерфейса. Фикс (`pulse-frontend/src/lib/useLessonAudio.ts`,
коммит `7f02f06`): единый модуль с эпохами — `startAudio` при каждом новом
запуске инкрементирует `generation`, а внутри `.then` загрузки проверяет
`if (generation !== current) return` до `audio.play()`. Одна живая аудиоцепочка
на весь модуль, гонка потоков закрыта. Тест: `src/lib/__tests__/useLessonAudio.race.test.ts`.

## Пауза во время загрузки minimax-сегмента — ТЗ-178 доп. (2026-10-17, фронт)

Дефект в `useSpeech.ts`: пауза, нажатая во время загрузки minimax-сегмента,
игнорировалась — звук стартовал на «узе». Фикс `ad90bcf`: флаг `pausedRef`
ставится синхронно в `pause()`, а в `.then` загрузки сегмента перед `play()`
проверяется `pausedRef` — если юзер уже нажал паузу, сегмент кладётся в
ожидание и не играет. Флаг `genRef` не трогаем: он отвечает за эпохи и
отмену, пауза — отдельная семантика (продолжить с того же места).

## Живое открытие эфира и контекстность реплик — ТЗ-256 (2026-12-11)

### Порядок шагов `startBroadcast` (`RadioPage.tsx`)

1. **Приветствие** (`greeting.ts buildGreeting(unreadCount, pickedCount, d, isLoggedIn, moodOverride?)`):
   - время суток + день/часы; утром (5–12) и вечером (18–24) случайный `MOOD`
     заменяется сводкой каскадов с 00:00 МСК (`fetchTodayCascadesGreeting` из
     общего 60-с кэша `/market/cascades?window=24h`; пусто → обычный `MOOD`,
     утренний пул расширен: чай, стакан воды, «Утренняя смена эфира на месте»);
   - число в эфире = реальной очереди новостей после коллапса каскадов и
     `broadcastLimit`: при `unreadCount === pickedCount` → «У вас N непрочитанная/непрочитанных —
     зачитаю все.», иначе «Собрал для вас P главных из ваших U непрочитанных.».
2. **Шаг 1.5 «Ситуация на рынках» (IMOEX):** `GET /api/market/index-quote` →
   «Индекс Мосбиржи — {round(value)}, {плюс|минус} percentToWords(pct) {процента|процентов}.»
   (ТЗ-267: «плюс ноль и четыре процента», не «ноль целых четыре десятых»).
   При недоступности MOEX ISS шаг молча пропускается (502 → `null`).
3. **Ближайшее событие календаря** (`nextEventLine`): «Ближайшее в календаре — в N часов: …»
   при ровных часах (минуты 00), иначе «в HH:MM: …» (ТЗ-267: «в 10 часов», не «в десять ноль ноль»);
   голосом — только `company.name` (`voiceName`, тикер остаётся в UI-title).
4. **«Пока вас не было» (бакеты):** из `buckets` ответа `GET /api/news`.
   Шаг открывается вводным сегментом (ТЗ-263): «Пока вас не было — пройдусь по времени,
   что накопилось.». Реплика по слоту (ТЗ-263): «Ночью, пока вас не было, — N новостей
   [, настрой позитивный/настрой негативный при |pos−neg| ≥ 3]. {summary}. [Виральных сюжетов: K.]»;
   без `summary` — фолбэк «…, главное: {top_news[0].title}.», без текста — только заголовок слота.
   До 3 полных слотов, остаток — «И ещё K слотов — полная сводка на главной.».
   Архивация `POST /news/buckets/{key}/read` для **озвученных** ключей (`spokenKeys`,
   вводная в них не входит) выполняется по `onComplete` записи в `useSpeech` —
   **после** проигрывания последнего сегмента шага (при skip/stop не архивируется).
5. Общее саммари рынка (диалог ТЗ-57 → plain-кэш → молчит) → 6. «Самое обсуждаемое
   за последние сутки» (виральность) → 7. Персональное саммари → 8. Топ новостей →
   9. Полный календарь (при пустом — «Сегодня событий в вашем календаре нет.»).

### Контекстность реплик (`summary.ts`, `scripts.ts`)

- Персональное саммари различает пустоту: «всё прочитано» / «интересы не заданы» /
  «гость без ленты» (`opts: { isLoggedIn, hasAnyItems }`).
- В персональном режиме убраны смешанные ординалы: блок «ваша тема» без нумерации,
  затем «Остальное в ленте»; CTA про перепечатки сохранён. В общем режиме без тегов
  единый рейтинг с ординалами сохранён.
- Котировки: «процента к закрытию вчерашнего дня» вместо «за сутки» (Finam `changePct`
  считается от закрытия предыдущей сессии).
- Прогноз саммари (`buildMarketSummary(..., accumulatedMs)`): при известном темпе
  «Следующее саммари — примерно через H час/часа/часов при текущем темпе ленты.»
  (`H = max(1, round(threshold / (freshCount / hours)))`), иначе прежний текст.
- Новость с `text === title`, пустым `text` или текстом, начинающимся с заголовка
  (`stripTitlePrefix`, ТЗ-264), читается один раз во всех режимах
  (`text`, `reflect`, `podcast`, саммари). При `clusterGrowing === true` каскадная
  реплика начинается с «Сюжет развивается прямо сейчас: ». При одном дополнительном
  источнике каскада (`clusterSize = 2`) глагол в ед.ч.: «Сюжет подал ещё один источник.» /
  «…перепечатал ещё один источник.» (ТЗ-264).

### Санитайзер речи (`ttsSanitizer.ts`) и плюрализация (`plural.ts`)

- Единый `plural.ts` (`pluralRu`, `pluralSources`, `unreadWord`, `percentWordForIndex` и др.);
  `scripts.ts` реэкспортирует `pluralSources` для совместимости.
- `sanitizeForTts` вызывается на входе сегментов в `useSpeech` (`enqueue`/`speakCustom`)
  и в префетче диалога — то есть **до** `makeKey` в `mp3Cache`, одинаково для Minimax
  и браузерного фолбэка:
  - годы со словом `год/года/году/годе` — порядковые со склонением (`yearToOrdinalWords`,
    ТЗ-264): «в 2027 году» → «в две тысячи двадцать седьмом году», «к 2026 году» →
    «к две тысячи двадцать шестому году», «2026 года» → «две тысячи двадцать шестого года»,
    «в 2000 году» → «в двухтысячном году», «к 2100 году» → «к две тысячи сотому году»;
    без слова «год» — кардинальные, как раньше (`2026` → «две тысячи двадцать шесть»,
    `1998` → «тысяча девятьсот девяносто восемь»); прочие целые ≥ 100 (включая `3 152`
    с NBSP/пробелом) — тоже кардинальные прописью;
  - дробные — прописью в женском роде (`152,7` → «сто пятьдесят две целых семь десятых»,
    `0,54` → «ноль целых пятьдесят четыре сотых») — **кроме процентов**: котировки и
    IMOEX озвучиваются через `percentToWords` (ТЗ-267) — целое прописью + дробная часть
    1 знак через «и» (`1,2` → «плюс один и два процента», `2,0` → «плюс два процента»,
    округление до 1 знака внутри хелпера);
  - счётчики 1–99 остаются цифрами; не трогаем `<#0.5#>`, токены с латиницей
    (`USD000UTSTOM`, `COVID-19`), `№ …`, время `HH:MM` и даты `DD.MM.YYYY`;
  - markdown-ссылки `[текст](url)` → текст, голые URL удаляются, схлопываются двойные
    пробелы, срезаются висячие предлоги/союзы/тире (и запятая перед ними) в конце сегмента.

Тесты: фронт `src/lib/radio/__tests__/radioTz256.test.ts` (22 кейса);
бэк `src/tests/indexQuote.tz256.test.ts` (11 проверок). Механика ТЗ-254 на тот момент
не менялась (позже заменена на пометку по завершении карточки в ТЗ-262).

## Warm-start прелоад стартовых сегментов — ТЗ-258 (2026-12-11, фронт)

Пауза 2–5 с между ▶ Эфир и первым звуком возникала потому, что конвейер ТЗ-59 B
начинает грузить `N+1` только после старта `N`, а следующие `speakCustom` (IMOEX,
календарь, бакеты) встают в очередь уже после синхронного старта приветствия.
Fetch mp3 жеста не требует (жест нужен только для `audio.play()`), поэтому
стартовые сегменты прогреваются в `mp3Cache` при открытии `/radio` в idle.

- **`src/lib/radio/openingBlock.ts` (чистый модуль):**
  - `pickBroadcastNews(feed, broadcastLimit)` — свёртка каскадов + max score +
    лимит (единый код для `pickedCount` в приветствии и шага 4 `startBroadcast`);
  - `buildOpeningBlock({ feed, broadcastLimit, now, isLoggedIn, moodOverride, indexQuote, calendarEvents, buckets })`
    — приветствие, IMOEX, календарная строка, полный `bucketStep` и плоский
    `preloadSegments` = `[greeting, imoex?, calendarLine?, bucketStep.segments[0]?]`
    (≤ 4 сегментов; полный шаг бакетов в прелоад не входит; с ТЗ-263 `segments[0]` —
    вводная реплика бакетов, а первый слот конвейер ТЗ-59 B догружает, пока звучит вводная).
    Сам модуль не вызывает `new Date()` и `Math.random()`;
  - `withOpeningMeta(prev, { indexQuote, calendarEvents, now })` — прогрессивная
    догрузка IMOEX/календаря ДО клика: приветствие (со случайным MOOD) и бакеты
    не пересобираются, их ключи остаются прежними.
- **`getMinimaxVoiceParams(role, hostVoice, guestVoice)` в `mp3Cache.ts`** — единый
  расчёт `voiceId`/`pitch` (+2 полутона гостю при совпадающих голосах) для
  `useSpeech`, warm-start прелоада и префетча диалога ТЗ-59 C (у префетча диалога
  добавлен гейт `provider === 'minimax'`).
- **Жизненный цикл в `RadioPage.tsx`:**
  - `openingSessionRef = { date, built, consumed }` — единый снэпшот времени на визит;
    первая сборка ждёт settle `fetchTodayCascadesGreeting()` (чтобы не менять MOOD
    на сводку каскадов после прелоада) и `openingReady`:
    `radio_service_enabled && (isLoggedIn ? (tagsLoaded && userTags.length > 0 && feedResponse !== undefined) : (feedResponse !== undefined || guestFeedError))`
    (на заглушках «Радио молчит» / kill-switch и при `provider === 'browser'` TTS не вызывается;
    с ТЗ-260 гость дожидается `/news/global`, чтобы в прогретом приветствии был реальный N,
    но при ошибке публичной ленты не зависает);
  - прелоад выполняется только в idle до первого ▶ (`!consumed && !isSpeaking && !paused`);
    новых запросов к данным нет — только уже загруженные react-query/props-данные и `loadMp3`
    (single-flight по `sanitizeForTts(text)\0voice\0rate\0pitch`);
  - при первом `startBroadcast` `consumed = true`, шаги 1/1.5/1.6/1.7 берутся из
    `openingRef` байт-в-байт (в `speakCustom('Пока вас не было')` передаётся полный
    `bucketStep` со своими `spokenKeys`); если снэпшота нет (холодный react-query)
    или это повторный ▶ — работает прежний свежий fallback-путь.

Тесты: `src/lib/radio/__tests__/openingBlock.tz258.test.ts` (7 кейсов) и
`src/pages/__tests__/radioWarmStart.tz258.test.tsx` (6 интеграционных кейсов,
включая регрессию на смену `Math.random()` при позднем IMOEX и гейты заглушек).

## Гостевой эфир из `/news/global` — ТЗ-260 (2026-12-11, фронт)

До ТЗ-260 гость слышал только приветствие с CTA, сводку, виральность и календарь — без единой
новости (`GET /api/news` выключен для гостя). Теперь гость получает демо-эфир с реальными новостями.

- **Источник:** `useQuery(['radio', 'feed', 'global'])` → публичный `GET /api/news/global`
  (`news.ts:78`, без `authMiddleware`, те же поля `NewsArticle`, включая `tag_impact`,
  `sentiment_score` и `cluster_*`, без `buckets`). Ключ `['radio', 'feed']` авторизованного
  не изменён — на него опираются `useRadioSse`, `scheduleFeedInvalidate` и warm-start тесты.
- **Маппинг и очередь:** общий `adaptPulseToNewsItem(a, userTagIds, tagMap)` с пустым
  `userTagIds` → `score = |sentiment_score|`; свёртка кластеров и сортировка `pickBroadcastNews`
  работают без изменений. Бакеты у гостя пусты — шаг «Пока вас не было» молчит штатно.
- **Warm-start (ТЗ-258):** `openingReady` гостя ждёт `feedResponse !== undefined || guestFeedError`,
  поэтому прогретое приветствие содержит реальное «Собрал N главных новостей…», а при сбое `/news/global`
  не блокирует эфир.
- **Защита от 401:** обработчик завершения карточки (`handleEntryEnd`, до ТЗ-262 —
  `handleEntryStart`) при `!isLoggedIn` помечает новость (и кластер) только локально в
  `readIds` на сессию, `POST /news/:id/read` не вызывается; `readMarketSummary`
  при `!isLoggedIn` сразу уходит в клиентский `buildMarketSummary` без `GET /user/summary-global`.
  Шаг 3 (персональное саммари) пропускается (`userTagNames` пуст), SSE выключен.
- **Тесты:** `src/pages/__tests__/radioGuestFeed.tz260.test.tsx` (3 кейса: гостевая лента +
  кластеры + очередь + ноль POST/401, ошибка `/news/global` без зависания, регрессия
  авторизованного `/news` + `POST /news/:id/read`).

## Гейт автопотока SSE + пометка по завершении — ТЗ-262 (2026-12-13, фронт)

Закрывает два дефекта одного сценария «поставил на паузу / ушёл — радио само включилось
и пометило дневные новости прочитанными»:

- **Гейт автопотока (`RadioPage.tsx` → `handleSseNews`):** визуальная часть (`liveItems`,
  `freshIds`, `freshAcc`, beep) работает всегда. Постановка в очередь озвучки — только при
  `startedRef.current && !speechRef.current.userStopped && speechRef.current.current !== null`
  (плюс прежние `blocks.autoRead` и кулдаун 30 с ТЗ-47). Все флаги читаются из ref, без
  stale-замыкания. После ■ (`userStopped = true`) и после доигрывания очереди (`current = null`)
  новости остаются только в ленте — самозапуск невозможен до явного ▶. На паузе внутри эфира
  `current !== null` и `speakingRef === true`, поэтому `enqueue` разрешён и только пополняет
  очередь, не запуская `speakSegment()` до resume.
- **End-семантика (`useSpeech.ts`):** `SpeechOptions.onEntryStart` заменён на `onEntryEnd`.
  Колбэк вызывается один раз в ветке `!seg` функции `speakSegment()` (после `audio.onended`
  или `utterance.onend` последнего сегмента) и только для `!entry.isCustom`. Удалены
  `entryMarkedRef`, `markEntryIfNeeded`, пометка в `utterance.onstart`, `audio.play().then(...)`
  и resume-ветке `togglePause`. `stopAll`, `skip` и смена `genRef` до ветки `!seg` не доходят —
  недослушанная карточка остаётся непрочитанной. Архивация бакетов (`entry.onComplete`) не изменена.
- **RadioPage:** `handleEntryStart` переименован в `handleEntryEnd` без изменения логики
  (id карточки + все id её `clusterId` → локальный `readIds` → `POST /news/:id/read`
  для авторизованного, revert при ошибке, дебаунс-инвалидация ленты и бейджей облака).
- **Тесты:** `src/hooks/__tests__/useSpeech.marking.tz254.test.ts` переписан под end-семантику
  (10 кейсов: Minimax и browser, многосегментная карточка, пауза/резюм, пауза во время загрузки
  сегмента + enqueue + resume, reject play, stopAll с устаревшим onended, skip, isCustom).
  Новый `src/pages/__tests__/radioAutoplayGate.tz262.test.tsx`
  (5 интеграционных кейсов на реальном `SpeechProvider`: гейт при `!started`/`userStopped`,
  сценарий владельца после окончания очереди, пауза внутри эфира + FIFO-дочитывание SSE,
  отсутствие POST при паузе/резюме/скипе/стопе и пометка всей кластерной группы после дослушивания,
  откат `readIds` при reject `POST /news/:id/read`).

## Единый статус мини-плеера: речь + музыка — ТЗ-266 (2026-12-16, фронт)

Два контура воспроизведения (`useSpeech` и `useMusicOnIdle`) остаются раздельными
(вариант А, слияние очередей не делалось). До ТЗ-266 `GlobalPlayerBar` читал только
`useSpeechContext()`: во время фоновой музыки показывал «IDLE / Эфир остановлен»
с серым эквалайзером, ⏸ вёл на `/radio`, ⏭ и ■ были задизейблены, а ♪ переключала
`localStorage`-флаг вместо паузы трека.

- **Единый статус (`components/radio/GlobalPlayerBar.tsx`):** состояние музыки
  приходит из `useMusic()` (оба экземпляра плеера — App-level и `radioMode` —
  рендерятся под `MusicProvider`). Приоритет отображения:
  1. Речь активна (`speech.isSpeaking || speech.paused || speech.current`) —
     прежний вид: ON AIR / ПАУЗА, спикер-бейдж, заголовок карточки.
  2. Музыка активна (`music.isPlaying || music.paused`) — красный ON AIR (или
     жёлтый ПАУЗА на паузе), анимированный циановый эквалайзер, бейдж `♪ МУЗЫКА`,
     в центре название трека; на ≥sm рядом «· жанр, год» (при наличии), на <sm —
     только название.
  3. Иначе — прежний IDLE («Эфир остановлен» / «Эфир свободен · непрочитано N»).
- **Кнопки управляют активным контуром:**
  - `⏸/▶`: речь → `speech.togglePause()`; музыка → `music.togglePause()`;
    тишина → `handleLaunchFromIdle()`.
  - `⏭`: речь → `speech.skip()`; музыка → `music.skip()`; в тишине disabled.
  - `■`: `speech.stopAll()` (доступен и при игре музыки) — по TZ-75 ставит
    `userStopped = true`, и `useMusicOnIdle` гасит трек без автовозобновления.
  - `♪`: пауза/продолжение текущего трека (`music.togglePause()`), акцентная при
    активной музыке/паузе, disabled в тишине. Тумблер включения фоновой музыки
    (`pulse_music_enabled`) остался только в `SettingsPanel`.
- **Метаданные трека (`hooks/useMusicOnIdle.ts`):** `currentTrackTitle: string | null`
  заменён на `currentTrack: { title: string | null; year?: number; genre?: string;
  tempo?: string } | null` (заполняется из `GET /api/radio/music/next`). При
  прерывании новостью `currentTrack` сохраняется вместе с `src`/`currentTime`,
  поэтому возврат в idle резюмит трек с названием. При ручном `■` (`userStopped`)
  сессия музыки завершается полностью (`resumePendingRef = false`, `src` и
  `currentTrack` сбрасываются) — старый трек не всплывёт после следующего эфира.
- **Skip трека (`useMusicOnIdle.skip`):** быстрый `fadeOutMusic(cb, 300)` →
  `audio.pause()`, `removeAttribute('src')`, `setCurrentTrack(null)` → fetch
  `/radio/music/next` → старт следующего трека с обычным `fadeInMusic()`.
  `introPlayedRef` не сбрасывается (интро-фраза звучит раз за idle-сессию).
  Защита от гонок: `skipInFlightRef` блокирует параллельный fetch в idle-эффекте
  и повторный `skip`/`togglePause`, а счётчик `skipGenRef` инвалидирует отложенный
  fetch при `interrupt` / `■` / размонтировании. В тишине (нет загруженного трека)
  `skip()` — no-op.
- **Тесты (12 новых кейсов):** `src/hooks/__tests__/useMusicOnIdle.tz266.test.ts`
  (7 кейсов: метаданные `currentTrack`, skip без повтора интро, no-op в тишине,
  ручная пауза/продолжение, interrupt → resume с метаданными, `■` во время музыки,
  `■` во время skip) и `src/components/radio/__tests__/globalPlayerBar.tz266.test.tsx`
  (5 кейсов: ON AIR + `♪ МУЗЫКА` + эквалайзер, кнопки во время музыки, пауза музыки,
  приоритет речи, IDLE с disabled-кнопками). Полный прогон фронтенда: 115 файлов,
  943 теста — зелёные.

## Склейки и дубли реплик эфира — ТЗ-267 v3 (2026-12-24/30, фронт)

Реплики ведущего без механических повторов (аудиты «склейки/дубли» + «под
микрофоном»): growing-каскад без двойного «Сюжет» (4 ветки: «Сюжет развивается
прямо сейчас — его подали ещё N источников.» / «— первым подал X, перепечатали…»);
персональное саммари без «тема-тема» («Разбираю по порядку», «Первая:»,
«— N из них», хвост «Ещё K сюжетов по вашим темам ждут в ленте»); связка
саммари → топ («Теперь подробнее — главное непрочитанное.»); вечерний/ночной
MOOD без «вечер/ночь»; «наблюдение» — один раз за эфир (котировки саммари —
«В вашем списке:»); интро музыки «Эфир на паузе — заполним её треком.».
Проценты по-радио: `percentToWords` (plural.ts) — целое прописью + дробная
часть 1 знак через «и» («плюс один и два процента», «плюс два процента»);
санитайзер («целых N десятых») не трогали — общий случай для цен. Тикеры не
голосом: `RadioCalendarEvent.voiceName` (речь — company.name, UI-title с тикером
прежний), виральность голосом по tag_name (symbol — fallback). Ровные часы:
«в 10 часов» при минутах 00, иначе как есть. D3-сводка рынка без металога
(«Сводка рынка. За период — N свежих новостей, повторы убрал.» + клозер про
следующую сводку; «саммари» ≤ 1 в блоке). Бакеты — «, настрой позитивный».
Рамка «, пока вас не было, —» в слотах и утренний пул MOOD — осознанно не
тронуты (решение владельца). Ключи mp3Cache пересчитываются автоматически
(прелоад ТЗ-258 прогреет новые). Тесты: `src/lib/radio/__tests__/tz267.test.ts`
(20 кейсов) + обновлены radioScripts/radioTz256/speechQuality/viralAdapter.
