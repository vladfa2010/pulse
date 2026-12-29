/**
 * =============================================================================
 * PULSE — Zod Schemas: Хаб экспертов (ТЗ-295, эпик ТЗ-182 этап 2)
 * =============================================================================
 *
 * Валидация query GET /api/hub/feed (паттерн validate.ts:22, GET → req.query).
 */

import { z } from 'zod';

// Контур «Мнения» (ТЗ-294): broker | influencer | company | blogger | gov
export const HUB_AUTHOR_TYPES = ['broker', 'influencer', 'company', 'blogger', 'gov'] as const;

// channel_id: PG uuid (36 симв. с дефисами) или SQLite hex(16) (32 симв.) —
// обе диалектные ветки таблиц opinion_* контура «Мнения» (паттерн db-sqlite-opinions.ts).
const CHANNEL_ID_RE = /^[0-9a-fA-F]{32}$|^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export const HubFeedQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  offset: z.coerce.number().int().min(0).default(0),
  channel_id: z.string()
    .regex(CHANNEL_ID_RE, 'channel_id: UUID')
    .optional(),
  author_type: z.enum(HUB_AUTHOR_TYPES, {
    errorMap: () => ({ message: 'author_type: broker | influencer | company | blogger | gov' }),
  }).optional(),
  // Зарезервирован под ТЗ-185 (классификация) — принимаем и игнорируем.
  type: z.string().max(50).optional(),
});
