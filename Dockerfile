FROM node:20-alpine
WORKDIR /app
# ТЗ-184: fontconfig + DejaVu — без них sharp/libvips в alpine-контейнере не
# находит ни одного шрифта и кириллица рендерится квадратиками (подтверждено
# тестовым рендером на проде 2026-10-20). WOFF2-вариант не используем.
RUN apk add --no-cache fontconfig ttf-dejavu
COPY package*.json ./
RUN npm install
# Clear cache to ensure fresh source
RUN rm -rf src dist
COPY . .
RUN npx tsc
# Copy schema.sql to dist (tsc only compiles .ts files)
RUN mkdir -p dist/models && cp src/models/schema.sql dist/models/schema.sql
# ТЗ-100 v15: миграция LMS для POST /migrate-lms (читается из dist/migrations)
RUN mkdir -p dist/migrations && cp src/migrations/lms_v1.sql dist/migrations/lms_v1.sql
# ТЗ-102 v2: миграция UGC для POST /migrate-lms-ugc
RUN cp src/migrations/lms_v2_ugc.sql dist/migrations/lms_v2_ugc.sql
# ТЗ-103: миграция мэтчинга курсов для POST /migrate-lms-matching
RUN cp src/migrations/lms_v3_matching.sql dist/migrations/lms_v3_matching.sql
# ТЗ-123: материалы урока для POST /migrate-lms-lesson-materials
RUN cp src/migrations/lms_v4_lesson_materials.sql dist/migrations/lms_v4_lesson_materials.sql
# ТЗ-124: CTA-кнопки урока для POST /migrate-lms-lesson-buttons
RUN cp src/migrations/lms_v5_lesson_buttons.sql dist/migrations/lms_v5_lesson_buttons.sql
# ТЗ-157: идемпотентное создание урока для POST /migrate-lms-lesson-idempotency
RUN cp src/migrations/lms_v6_lesson_idempotency.sql dist/migrations/lms_v6_lesson_idempotency.sql
# ТЗ-105 v2: программы (плейлисты курсов) для POST /migrate-lms-paths
RUN cp src/migrations/lms_v7_paths.sql dist/migrations/lms_v7_paths.sql
# ТЗ-107 v3: граф знаний для POST /migrate-lms-kg
RUN cp src/migrations/lms_v8_knowledge_graph.sql dist/migrations/lms_v8_knowledge_graph.sql
# ТЗ-183/ТЗ-185: MCP-токены и аудит для POST /migrate-mcp
RUN cp src/migrations/mcp_v1.sql dist/migrations/mcp_v1.sql
# ТЗ-177: порог косинуса курса для POST /migrate-lms-course-threshold
RUN cp src/migrations/lms_v9_course_threshold.sql dist/migrations/lms_v9_course_threshold.sql
# ТЗ-191: снапшоты weekly_reports + magic-токены для POST /migrate-weekly-reports
RUN cp src/migrations/weekly_reports_v1.sql dist/migrations/weekly_reports_v1.sql
# ТЗ-187: разовый шеринг урока для POST /migrate-lms-lesson-shares
RUN cp src/migrations/lms_v10_lesson_shares.sql dist/migrations/lms_v10_lesson_shares.sql
# TZ-197-club: членство в закрытом канале «Клуб» (миграция авто-применяется из раннера; копия — по конвенции)
RUN cp src/migrations/telegram_club_v1.sql dist/migrations/telegram_club_v1.sql
# ТЗ-234: просмотры/скролл уроков для POST /migrate-lms-lesson-last-view
RUN cp src/migrations/lms_v11_lesson_last_view.sql dist/migrations/lms_v11_lesson_last_view.sql
# ТЗ-236: страница читалки для POST /migrate-lms-lesson-rm-page
RUN cp src/migrations/lms_v12_lesson_rm_page.sql dist/migrations/lms_v12_lesson_rm_page.sql
# ТЗ-237: выделения/заметки для POST /migrate-lms-highlights
RUN cp src/migrations/lms_v13_lesson_highlights.sql dist/migrations/lms_v13_lesson_highlights.sql
# ТЗ-243: источник duration_min у уроков для POST /migrate-lms-duration-manual
RUN cp src/migrations/lms_v14_lesson_duration_manual.sql dist/migrations/lms_v14_lesson_duration_manual.sql
RUN cp src/migrations/lms_v15_todo.sql dist/migrations/lms_v15_todo.sql
# ТЗ-259: «Детальнее» — общий ИИ-слой раскрытия выделений для POST /migrate-lms-expansions
RUN cp src/migrations/lms_v16_expansions.sql dist/migrations/lms_v16_expansions.sql
# ТЗ-264: рекурсия «Детальнее» (под-материалы, выделения в материалах)
RUN cp src/migrations/lms_v17_expansion_recursion.sql dist/migrations/lms_v17_expansion_recursion.sql
# ТЗ-269: per-admin метки просмотра заказанных материалов
RUN cp src/migrations/lms_v18_expansion_admin_seen.sql dist/migrations/lms_v18_expansion_admin_seen.sql
# ТЗ-256: Proactive engine для POST /migrate-proactive
RUN cp src/migrations/proactive_v1.sql dist/migrations/proactive_v1.sql
# ТЗ-184: инжест TG-каналов через RSS для POST /migrate-tg-ingest
RUN cp src/migrations/tg_ingest_v2.sql dist/migrations/tg_ingest_v2.sql
# ТЗ-185: классификация TG-постов (LLM-слой поверх tg_posts)
RUN cp src/migrations/tg_analysis_v2.sql dist/migrations/tg_analysis_v2.sql
RUN cp src/migrations/tg_analysis_v3.sql dist/migrations/tg_analysis_v3.sql
# ТЗ-294: boot-apply миграций контура «Мнения» в БД pulse_opinions (M3)
RUN cp src/migrations/opinions_v1.sql dist/migrations/opinions_v1.sql
# ТЗ-185→«Мнения»: LLM-классификация постов контура «Мнения»
RUN cp src/migrations/opinions_analysis_v1.sql dist/migrations/opinions_analysis_v1.sql
# ТЗ-188: саммари дня для ленты экспертов (основная БД)
RUN cp src/migrations/hub_summary_v1.sql dist/migrations/hub_summary_v1.sql
# Метка коммита для deploy-скрипта: update-backend.sh сверяет её с HEAD и
# принудительно пересобирает, если образ отстал (инцидент: pull прошёл,
# сборка умерла — следующий запрос скрипта видел BEHIND=0 и пропускал сборку)
ARG GIT_COMMIT=unknown
LABEL git_commit=$GIT_COMMIT
EXPOSE 3001
ENV BUILD_TIMESTAMP=1779922500
CMD ["node", "dist/index.js"]
