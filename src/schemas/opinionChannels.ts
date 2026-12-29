/**
 * =============================================================================
 * PULSE — Zod Schemas: каналы «Мнения» (ТЗ-294, эпик ТЗ-182 этап 2)
 * =============================================================================
 *
 * Валидация входа admin API /api/admin/opinion-channels (паттерн validate.ts:22,
 * зеркало schemas/tgChannels.ts ТЗ-184). author_type расширен инфлюенсерами:
 * broker | influencer | company | blogger | gov.
 */

import { z } from 'zod';

export const OPINION_AUTHOR_TYPES = ['broker', 'influencer', 'company', 'blogger', 'gov'] as const;
export type OpinionAuthorType = (typeof OPINION_AUTHOR_TYPES)[number];

// ─── Создание канала ────────────────────────────────────────────────────────
export const CreateOpinionChannelSchema = z.object({
  rss_url: z.string()
    .min(1, 'RSS-URL обязателен')
    .max(1000, 'Максимум 1000 символов')
    .refine((u) => /^https?:\/\//i.test(u), 'Только http(s) URL'),
  title: z.string()
    .min(1, 'Название обязательно')
    .max(200, 'Максимум 200 символов'),
  author_type: z.enum(OPINION_AUTHOR_TYPES, {
    errorMap: () => ({ message: 'author_type: broker | influencer | company | blogger | gov' }),
  }),
  // @username TG-канала (опционально, для permalink) — без @, latin/digits/_
  username: z.string()
    .regex(/^[A-Za-z0-9_]{2,32}$/, 'username: 2–32 символа [A-Za-z0-9_], без @')
    .optional(),
});

// ─── Обновление канала ──────────────────────────────────────────────────────
export const UpdateOpinionChannelSchema = z.object({
  is_active: z.boolean().optional(),
  title: z.string().min(1, 'Название не может быть пустым').max(200).optional(),
  author_type: z.enum(OPINION_AUTHOR_TYPES, {
    errorMap: () => ({ message: 'author_type: broker | influencer | company | blogger | gov' }),
  }).optional(),
}).refine(
  (o) => o.is_active !== undefined || o.title !== undefined || o.author_type !== undefined,
  { message: 'Пустое обновление: передайте is_active и/или title и/или author_type' },
);

// ─── Просмотр архива постов (query) ─────────────────────────────────────────
export const OpinionPostsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

// ─── ТЗ-185→«Мнения»: ручной backfill LLM-анализа по каналу (body) ─────────
export const OpinionAnalysisBackfillSchema = z.object({
  channel_id: z.string().uuid('channel_id: валидный UUID'),
});

// ─── ТЗ-185→«Мнения»: статистика анализа (query) ────────────────────────────
export const OpinionAnalysisStatsQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(90).default(7),
});
