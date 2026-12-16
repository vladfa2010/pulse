/**
 * =============================================================================
 * PULSE — Админка TimeMachine (ТЗ-278, Задача 4)
 * =============================================================================
 *
 * Read-only диагностика фабрики данных из памяти процесса (в БД за данными
 * не ходим). Все роуты за adminMiddleware (свежие is_admin + is_blocked на
 * каждый запрос, конвенция ТЗ-120).
 *
 * Монтирование: app.use('/api/admin/timemachine', timemachineLimiter, adminTimemachineRoutes)
 * Отдельный timemachineLimiter — polling 2с/10с не съедает общий adminLimiter.
 */

import { Router } from 'express';
import type { Request, Response } from 'express';
import { adminMiddleware } from '../middleware/admin';
import { timeMachineClient } from '../services/timemachine/client';

const router = Router();

router.get('/status', adminMiddleware, (_req: Request, res: Response) => {
  res.json(timeMachineClient.getStatus());
});

router.get('/monsters', adminMiddleware, (_req: Request, res: Response) => {
  res.json(timeMachineClient.getRows('level2monsters'));
});

router.get('/leaders', adminMiddleware, (_req: Request, res: Response) => {
  res.json(timeMachineClient.getRows('leaders'));
});

export default router;
