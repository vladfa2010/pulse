# ТЗ-281: образ терминала «ИИ хедж-фонд» (dsh-trading, HEAD d0eea95).
# Хост DSH — глобально (bin `dsh`); при офлайн-пересборке заменить на
# npm install -g /vendor/dsh-0.2.2-rc.1.tgz (vendor-стор: /opt/dsh-trading/vendor).
FROM node:24-bookworm-slim
RUN corepack enable && corepack prepare pnpm@11.9.0 --activate
RUN npm install -g @deepseek-ai/dsh@0.2.2-rc.1
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm build
# Тесты всех пакетов, кроме десктоп-апдейтера: у него один кейс
# («packages root locked») ломается под root — root игнорирует file-lock.
# Пакет в серверном контейнере не используется (desktop auto-update).
RUN pnpm --recursive --filter='!@dshtrading/client-ui-updater' test
ENV DSH_HOME=/opt/dsh-trading
EXPOSE 8888
COPY deploy/docker-entrypoint.sh /app/deploy/docker-entrypoint.sh
ENTRYPOINT ["/app/deploy/docker-entrypoint.sh"]
