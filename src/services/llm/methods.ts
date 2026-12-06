/**
 * =============================================================================
 * PULSE — Каталог LLM-методов с промптами (ТЗ-253)
 * =============================================================================
 *
 * Read-only вьюха промптов для админ-таба «Провайдеры».
 * Промпты импортируются из файлов сервисов (R1: импорт, не копия).
 * Динамические промпты — статическая часть + пометка о динамике.
 */

// Импорты промптов из сервисных файлов (R1: импорт, не копия)
import { TRANSLATION_PROMPT } from '../translate';
import { buildTagPrompt, buildTagPromptBatch, buildRelatedTagsPrompt, buildSentimentBatchPrompt, buildTagImpactBatchPrompt, buildUnifiedBatchPrompt } from '../smartTagMatcher';
import { TAG_ENRICH_SYSTEM_PROMPT, buildTagTypeDetectPrompt } from '../tagManager';
import { CLUSTER_VERIFIER_PROMPT_TEMPLATE } from '../clusterVerifierPrompt';
import { STORY_GROUPING_PROMPT, fillTemplate } from '../storyGrouper';
import { VIRALITY_PROMPT } from '../viralityAnalytics';
import { RANK_PROMPT } from '../education/match';
import { buildWeeklyOverallPrompt, buildWeeklyTagPrompt } from '../notifications/weeklySummaryAI';
import { buildGlobalSummaryPrompt } from '../globalSummary';
import { TOPICS_NAMING_PROMPT } from '../cron';
import { PREFILTER_SYSTEM } from '../factCheckRequests';
import { SYSTEM_ANALYSIS, SYSTEM_SOURCES, SYSTEM_ASSESSMENT } from '../factCheck';
import { buildPrompt as buildBucketPrompt } from '../bucketSummary';

export interface LlmMethodInfo {
  id: string;
  task: string;
  title: string;
  contour: 'content' | 'factcheck' | 'admin';
  file: string;
  params: { temperature?: number | 'default'; maxTokens: string; timeoutMs: number; retry: string };
  promptKind: 'template' | 'dynamic' | 'none';
  getPrompt(): string;
}

/** Статическая часть динамического промпта + маркер */
function dynamicPrompt(staticPart: string): string {
  return staticPart + '\n\n---\n[Динамический контент подставляется в рантайме]';
}

const METHODS: LlmMethodInfo[] = [
  // ═══ Контент-контур (A1-A21) ═══
  {
    id: 'A1', task: 'TranslateBatch{N}', title: 'Перевод заголовков EN→RU',
    contour: 'content', file: 'services/translate.ts',
    params: { temperature: 0.6, maxTokens: '4000', timeoutMs: 60000, retry: '×3' },
    promptKind: 'template',
    getPrompt: () => TRANSLATION_PROMPT,
  },
  {
    id: 'A2', task: 'SmartTags', title: 'Матчинг тегов (одиночный)',
    contour: 'content', file: 'services/smartTagMatcher.ts',
    params: { temperature: 0.6, maxTokens: '200', timeoutMs: 30000, retry: 'нет' },
    promptKind: 'template',
    getPrompt: () => buildTagPrompt('{{title}}', '{{summary}}', ['{{availableTags}}']),
  },
  {
    id: 'A3', task: 'SmartTagsBatch', title: 'Матчинг тегов (батч)',
    contour: 'content', file: 'services/smartTagMatcher.ts',
    params: { temperature: 0.6, maxTokens: '200×n', timeoutMs: 30000, retry: '×3' },
    promptKind: 'template',
    getPrompt: () => buildTagPromptBatch([{ title: '{{title}}', summary: '{{summary}}' }], ['{{availableTags}}']),
  },
  {
    id: 'A4', task: 'RelatedTags', title: 'Связанные теги',
    contour: 'content', file: 'services/smartTagMatcher.ts',
    params: { temperature: 0.6, maxTokens: '150', timeoutMs: 15000, retry: 'нет' },
    promptKind: 'template',
    getPrompt: () => buildRelatedTagsPrompt('{{tagId}}', ['{{otherTags}}']),
  },
  {
    id: 'A5', task: 'SentimentBatchChunk', title: 'Сентимент-батч',
    contour: 'content', file: 'services/smartTagMatcher.ts',
    params: { temperature: 0.6, maxTokens: '200×n', timeoutMs: 30000, retry: '×3' },
    promptKind: 'template',
    getPrompt: () => buildSentimentBatchPrompt(0, '{{articlesText}}'),
  },
  {
    id: 'A6', task: 'TagImpactBatchChunk', title: 'Tag impact батч',
    contour: 'content', file: 'services/smartTagMatcher.ts',
    params: { temperature: 0.6, maxTokens: '300×n', timeoutMs: 30000, retry: '×3' },
    promptKind: 'template',
    getPrompt: () => buildTagImpactBatchPrompt(0, '{{articlesText}}'),
  },
  {
    id: 'A7', task: 'UnifiedBatchChunk', title: 'Unified-анализ (Bridgewater)',
    contour: 'content', file: 'services/smartTagMatcher.ts',
    params: { temperature: 0.6, maxTokens: '3000×n', timeoutMs: 60000, retry: '×3' },
    promptKind: 'template',
    getPrompt: () => buildUnifiedBatchPrompt(0, '{{articlesText}}'),
  },
  {
    id: 'A8', task: 'TagEnrichSearch', title: 'Обогащение тега, раунд 1 — поиск',
    contour: 'content', file: 'services/tagManager.ts',
    params: { temperature: 'default', maxTokens: '—', timeoutMs: 30000, retry: '×3' },
    promptKind: 'none',
    getPrompt: () => 'Промпт отсутствует — вызов webSearch() с динамическим query.',
  },
  {
    id: 'A9', task: 'TagEnrichFinal', title: 'Обогащение тега, раунд 2 — финал',
    contour: 'content', file: 'services/tagManager.ts',
    params: { temperature: 'default', maxTokens: '2000', timeoutMs: 30000, retry: '×3' },
    promptKind: 'template',
    getPrompt: () => TAG_ENRICH_SYSTEM_PROMPT,
  },
  {
    id: 'A10', task: 'TagTypeDetect', title: 'Классификация типа тега',
    contour: 'content', file: 'services/tagManager.ts',
    params: { temperature: 'default', maxTokens: '10', timeoutMs: 10000, retry: 'нет' },
    promptKind: 'template',
    getPrompt: () => buildTagTypeDetectPrompt('{{tagName}}'),
  },
  {
    id: 'A11', task: 'ClusterVerifier', title: 'Верификатор пар кластеров',
    contour: 'content', file: 'services/clusterVerifier.ts',
    params: { temperature: 0.6, maxTokens: '512', timeoutMs: 60000, retry: 'нет' },
    promptKind: 'template',
    getPrompt: () => CLUSTER_VERIFIER_PROMPT_TEMPLATE,
  },
  {
    id: 'A12', task: 'StoryGrouper', title: 'Группировка сюжетов',
    contour: 'content', file: 'services/storyGrouper.ts',
    params: { temperature: 0.6, maxTokens: '4000', timeoutMs: 180000, retry: 'нет' },
    promptKind: 'template',
    getPrompt: () => fillTemplate(STORY_GROUPING_PROMPT, { CLUSTERS: '{{clustersText}}', STORIES: '{{storiesText}}' }),
  },
  {
    id: 'A13', task: 'Virality', title: 'Виральность',
    contour: 'content', file: 'services/viralityAnalytics.ts',
    params: { temperature: 0.6, maxTokens: '2000', timeoutMs: 60000, retry: 'нет' },
    promptKind: 'template',
    getPrompt: () => VIRALITY_PROMPT.split('{{ENTITIES}}').join('{{entitiesText}}'),
  },
  {
    id: 'A14', task: 'EducationMatch', title: 'Ранкинг «новость↔курс»',
    contour: 'content', file: 'services/education/match.ts',
    params: { temperature: 0.6, maxTokens: '1024', timeoutMs: 60000, retry: 'нет' },
    promptKind: 'template',
    getPrompt: () => RANK_PROMPT.split('{{PAIRS}}').join('{{pairsText}}'),
  },
  {
    id: 'A15', task: 'WeeklySummaryAI', title: 'Weekly-отчёт',
    contour: 'content', file: 'services/notifications/weeklySummaryAI.ts',
    params: { temperature: 0.6, maxTokens: '600', timeoutMs: 180000, retry: 'нет' },
    promptKind: 'dynamic',
    getPrompt: () => dynamicPrompt(
      'Общий промпт:\n' + buildWeeklyOverallPrompt('{{period}}', [], { compact: false }) +
      '\n\nПер-теговый промпт:\n' + buildWeeklyTagPrompt('{{tagName}}', [], { compact: false })
    ),
  },
  {
    id: 'A16', task: 'SummaryLLM', title: 'Сводки advisor-контура',
    contour: 'content', file: 'services/userSummary.ts',
    params: { temperature: 0.6, maxTokens: '600', timeoutMs: 30000, retry: 'нет' },
    promptKind: 'dynamic',
    getPrompt: () => dynamicPrompt('Промпт приходит аргументом от потребителей (advisor/summaries.ts, advisor/weekly.ts, routes/user.ts). Строители: buildSummaryPrompt(tagNames, articles, hours).'),
  },
  {
    id: 'A17', task: 'GlobalSummary', title: 'Глобальная сводка (основной)',
    contour: 'content', file: 'services/globalSummary.ts',
    params: { temperature: 0.6, maxTokens: '600', timeoutMs: 180000, retry: 'нет' },
    promptKind: 'dynamic',
    getPrompt: () => dynamicPrompt(buildGlobalSummaryPrompt([], { compact: false })),
  },
  {
    id: 'A18', task: 'GlobalSummary', title: 'Глобальная сводка (compact-retry)',
    contour: 'content', file: 'services/globalSummary.ts',
    params: { temperature: 0.6, maxTokens: '600', timeoutMs: 180000, retry: 'нет' },
    promptKind: 'dynamic',
    getPrompt: () => dynamicPrompt(buildGlobalSummaryPrompt([], { compact: true })),
  },
  {
    id: 'A19', task: 'TopicsNaming', title: 'Названия тем',
    contour: 'content', file: 'services/cron.ts',
    params: { temperature: 0.6, maxTokens: '500', timeoutMs: 60000, retry: 'нет' },
    promptKind: 'template',
    getPrompt: () => TOPICS_NAMING_PROMPT.split('{{HEADLINES}}').join('{{headlines}}').split('{{KEYWORDS}}').join('{{keywords}}'),
  },
  {
    id: 'A20', task: 'AdminLlmTest', title: 'Admin-тест соединения /test',
    contour: 'admin', file: 'routes/adminLlm.ts',
    params: { temperature: 'default', maxTokens: '10', timeoutMs: 10000, retry: 'нет' },
    promptKind: 'template',
    getPrompt: () => 'Say "OK"',
  },
  {
    id: 'A21', task: 'BucketSummary', title: 'Сводки бакетов',
    contour: 'content', file: 'services/bucketSummary.ts',
    params: { temperature: 0.6, maxTokens: '500', timeoutMs: 30000, retry: 'нет' },
    promptKind: 'dynamic',
    getPrompt: () => dynamicPrompt(buildBucketPrompt('bucket', '{{bucketKey}}', [{ title: '{{title}}', source: '{{source}}' }])),
  },

  // ═══ Фактчек-контур (B1-B3) ═══
  {
    id: 'B1', task: 'FactCheck', title: 'Пайплайн V4 (4 стадии)',
    contour: 'factcheck', file: 'services/factCheck.ts',
    params: { temperature: 'default', maxTokens: '16384', timeoutMs: 0, retry: '×2 (KIMI_MAX_RETRIES)' },
    promptKind: 'dynamic',
    getPrompt: () => dynamicPrompt(
      'Analysis:\n' + SYSTEM_ANALYSIS +
      '\n\nSources:\n' + SYSTEM_SOURCES +
      '\n\nAssessment:\n' + SYSTEM_ASSESSMENT
    ),
  },
  {
    id: 'B2', task: 'FactCheckPrefilter', title: 'Prefilter (классификация)',
    contour: 'factcheck', file: 'services/factCheckRequests.ts',
    params: { temperature: 0, maxTokens: '10', timeoutMs: 30000, retry: 'нет' },
    promptKind: 'template',
    getPrompt: () => PREFILTER_SYSTEM,
  },
  {
    id: 'B3', task: 'FilesAPI', title: 'Files API (экстракция)',
    contour: 'factcheck', file: 'services/factCheckRequests.ts',
    params: { temperature: 'default', maxTokens: '—', timeoutMs: 120000, retry: 'нет' },
    promptKind: 'none',
    getPrompt: () => 'Промпт отсутствует — тело запроса = текст файла (Kimi Files API, D8: Kimi-only).',
  },
];

export function listMethods(): LlmMethodInfo[] {
  return METHODS;
}
