# Архив терминала «ИИ хедж-фонд» (СВЁРНУТО 2026-12-25)

dsh-trading не подошёл как продукт (решение владельца). Контур демонтирован.
Здесь сохранены невосполнимые серверные файлы (не были в git):

- `Dockerfile` — образ `pulse-terminal` (node:24 + dsh 0.2.2-rc.1 + форк; build context — /opt/dsh-build)
- `docker-entrypoint.sh` — sync-profile-overrides + dsh web
- `dsh-setup-profile.sh` — первичный сетап профиля trading-web

Рабочий код: `deploy/terminal-dispatcher/` (диспетчер per-user изоляции),
ручки ТЗ-280 `/api/market/*` в backend, документация `docs/hedge-fund.md`.
