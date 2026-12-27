# ТЗ-293: all-in-one образ движка «ИИ-фонд» (TradingAgents Panel + Python-фреймворк).
# Контекст сборки: /opt/tradingagents/build (см. README.md — панель и фреймворк в git НЕ живут).
#   build/
#     Dockerfile
#     panel/      — 01-tradingagents-panel (server.js — ПАТЧЕННЫЙ, из deploy/ta-panel/patches/)
#     framework/  — 02-TradingAgents-framework (без .git, с .env из 06-настройки/framework.env)
#
# База python:3.12-slim (venv 3.12 — требование фреймворка) + Node 20 (панель — plain CJS,
# npm-зависимостей нет). Фолбэк на node-базу не потребовался: коду панели достаточно Node 20.

FROM python:3.12-slim-bookworm

# curl — для HEALTHCHECK; ca-certificates — для NodeSource/HTTPS; git не нужен.
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates \
 && curl -fsSL https://deb.nodesource.com/setup_20.x | bash - \
 && apt-get install -y --no-install-recommends nodejs \
 && apt-get clean \
 && rm -rf /var/lib/apt/lists/* \
 && node --version && python3.12 --version

WORKDIR /opt/ta

# ── Фреймворк ────────────────────────────────────────────────────────────────
COPY framework/ ./framework/
RUN python3.12 -m venv framework/.venv \
 && framework/.venv/bin/pip install --no-cache-dir -r framework/requirements-lock.txt \
 && framework/.venv/bin/pip install --no-cache-dir -e framework \
 && cp framework/tradingagents-wrapper.sh framework/.venv/bin/tradingagents \
 && chmod +x framework/.venv/bin/tradingagents \
 && framework/.venv/bin/python3.12 -c "import tradingagents; print('framework OK')"

# ── Панель (патченный server.js лежит в контексте поверх архивного) ──────────
COPY panel/ ./panel/

# TRADINGAGENTS_DIR — явно, без авто-поиска соседних каталогов.
ENV TRADINGAGENTS_DIR=/opt/ta/framework \
    TA_DATA_ROOT=/root/.tradingagents \
    TA_MAX_CONCURRENT_RUNS=2

EXPOSE 7102
WORKDIR /opt/ta/panel

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -sf http://127.0.0.1:7102/api/healthz || exit 1

CMD ["node", "server.js", "--port", "7102", "--host", "127.0.0.1"]
