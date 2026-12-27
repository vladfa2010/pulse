# Патч мультитенантности server.js (ТЗ-293, Задача 1б)

Панель из архива однопользовательская: глобальный run-slot и общие state-файлы в
`~/.tradingagents`. Патч-слой изолирует пользователей по заголовку `X-TA-User`
(его ставит прокси бэкенда PULSE из JWT, движок снаружи недостижим).

**Как применяется:** при сборке образа этот файл (`patches/server.js`) целиком
копируется поверх архивного `panel/server.js`. При обновлении движка —
перенести изменения апстрима в этот файл, сохранив точки патча ниже.

## Точки патча

7. **GET/POST /api/settings → 403** (`settings_forbidden`) — глобальный panel_config (ключи владельца) недоступен юзерам.
8. **`readBodyLimited`, MAX_BODY 1 МБ → 413** — лимит тела всех POST-хендлеров. (что искать при мерже с новой версией движка)
9. **ИБ-фикс (shared-secret).** Рядом с проверкой `X-TA-User`: заголовок
   `x-ta-shared` обязан равняться env `TA_SHARED_SECRET` (общий секрет
   backend→движок, ставит прокси PULSE из env). Без заголовка/несовпадение/
   секрет не задан → 403 `forbidden` (без подробностей, fail closed).
   `OPTIONS` и `/api/healthz` — по-прежнему неаутентифицированы (docker-
   healthcheck). Env проброшен в compose (`TA_SHARED_SECRET: ${...}` из
   `/opt/tradingagents/build/.env`).
10. **ИБ-фикс (валидация query).** `TICKER_RE = /^[A-Z0-9.\-^_]{1,20}$/`,
    `RUN_DATE_RE`, хелпер `rejectBadTickerDate(res, qTicker, qDate)` → 400 —
    в GET-эндпоинтах, строящих путь из query: `/api/report`, `/api/events`,
    `/api/indicators`, `/api/verdict` (GET). Без них тикер/дата шли в
    `path.join` без проверки.

1. **Аутентификация.** После обработки `OPTIONS` и перед всеми роутами:
   `sanitizeUid(req.headers["x-ta-user"])` → без валидного uid `403`.
   Исключения: `OPTIONS` и `/api/healthz` (неаутентифицированный эндпоинт для
   docker-healthcheck — добавлен патчем). Регекс uid: `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`
   + запрет `..` (защита от traversal).
2. **DATA_DIR → per-user.** Глобальные `DATA_DIR`, `RESULTS_DIR`, `STATE_FILE`,
   `VERDICTS_FILE`, `CHATLOG_DIR`, `TOOLUSE_FILE` заменены полями контекста
   пользователя `ctx` (каталог `DATA_ROOT/users/<uid>/`, ленивое создание в
   `getUser()`). Все функции, раньше читавшие глобальные пути, получили `ctx`
   первым аргументом: `saveState/adoptState/syncRunState/runDir/reportsDir/
   collectStatus/findFullReport/findReportDir/listRuns/parseMemoryLog/
   appendChatLog/chatLogFile/toolUseRecord/toolUseFor/agentNotes/
   ensureInterviewPrompts/startRun/startBacktest/attachProc`.
3. **Дочерний CLI — per-user env.** Перед `spawn()` в `userEnv()` выставляются
   `TRADINGAGENTS_RESULTS_DIR`, `TRADINGAGENTS_CACHE_DIR`,
   `TRADINGAGENTS_MEMORY_LOG_PATH` в каталог пользователя — без этого CLI писал
   бы логи/память/чекпоинты в общий `~/.tradingagents` (memory между запусками
   обязана быть per-user).
4. **run → per-user + семафор.** Глобальный объект `run` заменён `users = Map`
   и `ctx.run`. Глобальный семафор: `activeRuns` / `runQueue` /
   `MAX_CONCURRENT_RUNS` (env `TA_MAX_CONCURRENT_RUNS`, дефолт 2). Логика
   `startRun/startBacktest`: валидация → занятость слота пользователя (409) →
   семафор (иначе `queued:true`, state `"pending"`, `queuePosition` в
   `/api/status`) → `launchRun/launchBacktest`. Освобождение — в `attachProc`
   (`exit/error`) через `drainQueue()`. `/api/stop` снимает и queued-прогоны.
   `adoptState` — лениво в `getUser()`; прерванный прогон → `exitCode "unknown"`.
5. **LLM-ключ — только глобальный.** В `providerEnvFor()` ключ берётся только из
   `panel_config.json` (DATA_ROOT, права 600); ключи из тела запроса
   (`apiKey`/`dsKey`) игнорируются и в конфиг не сохраняются. В `/api/chat`
   аналогично. `CONFIG_FILE` живёт в DATA_ROOT, не в per-user каталоге.
6. **Глобальным остаётся** (не пользовательские данные): кэши Yahoo/Finam,
   мост `tools_bridge.py` (без состояния), подсчёт токенов LM Studio.

## Регрессионные проверки патча (выполнены при приёмке)

- Без `X-TA-User` → 403; `X-TA-User: ../evil` → 403.
- Два пользователя: независимые прогоны/статусы/чаты, каталоги `users/<uid>` разделены.
- Третий прогон при занятом семафоре → `{ok:true, queued:true}`, state `pending`,
  стартует после освобождения слота.
