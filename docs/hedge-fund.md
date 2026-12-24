# ИИ хедж-фонд — интеграция терминала dsh-trading

> **Дата:** 2026-12-24 · **Статус:** Этап 1 — терминал **поднят на прод-VDS** (GUI отвечает, 401 без токена), внутренний контур, юзерам закрыт. Ожидают: DNS-запись (владелец), новый ключ DeepSeek (владелец), ТЗ-282 (RU-коннектор), ТЗ-284 (изоляция per-user).
> **Спеки:** `ТЗ-280-282-пакет-ии-хедж-фонд_2026-12-24/` (ТЗ-280 — швы PULSE, ТЗ-281 — развёртывание терминала, ТЗ-282 — RU-коннектор, ТЗ-284 — изоляция per-user / отчёты / уведомления / история)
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
   ├── RU-коннектор (ТЗ-282, в разработке): primary ──► PULSE API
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
| ТЗ-280: меню «Хедж-фонд» + гейт-страница `/hedge-fund` | `pulse-frontend` (`344bc42`) | ✅ на проде; `VITE_HEDGE_FUND_URL` проставим после поднятия терминала |
| ТЗ-281: контейнер `pulse-terminal` | VPS `/opt/dsh-build` + `/opt/dsh-trading` | 🔧 сборка образа (vendor 78 tarball'ов готов, образ `pulse-terminal:latest`) |
| ТЗ-282: RU-коннектор (pulse + moexiss + kit-ru) | в дереве форка | ⏳ не начат, после стабилизации ТЗ-281 |
| ТЗ-284: изоляция per-user, отчёты → PULSE, push/TG, история | PULSE repos | ⏳ блокер открытия юзерам; стартует с оценки кода форка |

## 4. Доступ

| Параметр | Значение |
|---|---|
| URL терминала | `https://terminal.pulse.inside-trade.ru` |
| Basic-auth | логин `terminal`, пароль — локально в `.vps-credentials` (корень рабочей папки), в git не коммитится |
| Публичный мост bot-api | `terminal.*/dshtrading/api*` → 403 (закрыт конфигом Caddy) |
| Страница в PULSE | `/hedge-fund` (пункт меню «Хедж-фонд» виден всем) |
| Тарифный гейт | фича-флаг `ai_fund` (premium/club), серверная проверка на каждый запрос |
| DNS | **A-запись `terminal.pulse` → 217.114.7.184 добавляется владельцем в панели Beget** (без неё хост не резолвится; TLS не выпустится) |

## 5. Сервисный доступ терминала → PULSE (ТЗ-280 §5.5)

- Учётка `svc-hedge-fund@pulse.local` (не-админ, тариф club) создана на проде; для неё выпущен долгоживущий JWT (`expiresIn 3650d`, базовые настройки JWT).
- Токен лежит в `/opt/dsh-trading/.credentials.yaml` (`PULSE_API_TOKEN`, chmod 600, вместе с `DEEPSEEK_API_KEY`).
- ⚠️ При ротации `JWT_SECRET` PULSE токен умирает → перевыпуск: `docker exec pulse-backend node -e "console.log(require('jsonwebtoken').sign({userId:'11111111-1111-4111-8111-00000000fd01',email:'svc-hedge-fund@pulse.local'},process.env.JWT_SECRET,{expiresIn:'3650d'}))"` → обновить `.credentials.yaml` → `docker restart pulse-terminal`.

## 6. Эксплуатация терминала (VPS)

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
docker run -d --name pulse-terminal --restart always \
  --network host \
  -v /opt/dsh-trading:/opt/dsh-trading \
  pulse-terminal:latest
# entrypoint: dsh --profile trading-web --port 8888 --no-open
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

## 7. Секреты (всё на VPS, вне git)

| Секрет | Где | Статус |
|---|---|---|
| Basic-auth пароль терминала | `.vps-credentials` (локально у владельца) + хэш bcrypt в `deploy/Caddyfile` (git) | ✅ задан |
| `PULSE_API_TOKEN` (сервисный JWT) | `/opt/dsh-trading/.credentials.yaml` | ✅ выпущен |
| `DEEPSEEK_API_KEY` (новый) | `/opt/dsh-trading/.credentials.yaml` | ⏳ **заглушка `REPLACE_ME_NEW_DEEPSEEK_KEY` — ждём ключ от владельца** (прежний засвечен 20.12, ротация обязательна). Без ключа агентские сессии не отвечают, GUI и данные рынков работают |

## 8. Открытие пользователям — чек-лист (ТЗ-284)

1. Изоляция per-user в терминале (оценка кода форка → механизм; минимум — per-user токен-вход).
2. SSO/вход из PULSE без отдельного пароля.
3. Приём отчётов сессий: `POST /api/hedge-fund/reports` (сервисный токен, таблица `hedge_fund_reports`).
4. Уведомления: push + Telegram по готовности отчёта.
5. Страница `/hedge-fund`: статус сессии, история отчётов.
6. Квоты сессий/стоимость DeepSeek по тарифам.
7. Письменное разрешение автора dsh-trading (PolyForm Noncommercial).
8. DNS-запись (см. §4) — обязательна в любом случае.

## 9. Риски и ограничения

- **Один инстанс = общее состояние** до ТЗ-284 (вотчлисты/позиции/журнал общие) — поэтому внутренний контур.
- **LLM-стоимость**: каждая агентская сессия ходит в DeepSeek → квоты до открытия юзерам.
- **Мёртвая линия хоста 0.2.2-rc.1**: без vendor-стора пересборка невозможна — бэкап `/opt/dsh-trading/vendor` важен (входит в dsh-home архив).
- **JWT_SECRET ротация** убивает сервисный токен — см. §5.
- Ручки `/api/market/*` — только read-only; торговых операций в контуре PULSE нет и не планируется (ТЗ-280 правило 3).
