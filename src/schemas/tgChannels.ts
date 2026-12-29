/**
 * =============================================================================
 * PULSE — Zod Schemas: TG-каналы (ТЗ-184, эпик ТЗ-182 этап 1)
 * =============================================================================
 *
 * Валидация входа admin API /api/admin/tg-channels (паттерн validate.ts:22).
 */

import { z } from 'zod';

export const TG_AUTHOR_TYPES = ['broker', 'company', 'blogger', 'gov'] as const;
export type TgAuthorType = (typeof TG_AUTHOR_TYPES)[number];

// ─── Создание канала ────────────────────────────────────────────────────────
export const CreateTgChannelSchema = z.object({
  rss_url: z.string()
    .min(1, 'RSS-URL обязателен')
    .max(1000, 'Максимум 1000 символов')
    .refine((u) => /^https?:\/\//i.test(u), 'Только http(s) URL'),
  title: z.string()
    .min(1, 'Название обязательно')
    .max(200, 'Максимум 200 символов'),
  author_type: z.enum(TG_AUTHOR_TYPES, {
    errorMap: () => ({ message: 'author_type: broker | company | blogger | gov' }),
  }),
  // @username TG-канала (опционально, для permalink) — без @, latin/digits/_
  username: z.string()
    .regex(/^[A-Za-z0-9_]{2,32}$/, 'username: 2–32 символа [A-Za-z0-9_], без @')
    .optional(),
});

// ─── Обновление канала ──────────────────────────────────────────────────────
export const UpdateTgChannelSchema = z.object({
  is_active: z.boolean().optional(),
  title: z.string().min(1, 'Название не может быть пустым').max(200).optional(),
  author_type: z.enum(TG_AUTHOR_TYPES, {
    errorMap: () => ({ message: 'author_type: broker | company | blogger | gov' }),
  }).optional(),
}).refine(
  (o) => o.is_active !== undefined || o.title !== undefined || o.author_type !== undefined,
  { message: 'Пустое обновление: передайте is_active и/или title и/или author_type' },
);

// ─── Просмотр архива постов (query) ─────────────────────────────────────────
export const TgPostsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

// ─── ТЗ-185: ручной backfill LLM-анализа по каналу (body) ──────────────────
export const TgAnalysisBackfillSchema = z.object({
  channel_id: z.string().uuid('channel_id: валидный UUID'),
});

// ─── ТЗ-185: статистика анализа (query) ─────────────────────────────────────
export const TgAnalysisStatsQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(90).default(7),
});
