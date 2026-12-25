import { Router } from 'express';
import { adminMiddleware } from './admin';
import { getTagNewsDaily, getTagArticlesByDay } from '../services/tagActivity'; // TZ-283: SQL в сервисе

const router = Router({ mergeParams: true });

/**
 * GET /admin/tags/:tagId/news-daily
 * Возвращает количество новостей, привязанных к тегу, по каждому дню (MSK).
 * Период: last N days (default 90).
 * TZ-283: SQL вынесен в services/tagActivity.ts (публичные обёртки тег-ленты),
 * выдача не изменилась.
 */
router.get('/news-daily', adminMiddleware, async (req, res) => {
  try {
    const { tagId } = req.params;
    const days = Math.min(parseInt(req.query.days as string, 10) || 90, 365);

    if (!tagId) {
      return res.status(400).json({ error: 'tagId is required' });
    }

    const data = await getTagNewsDaily(tagId, days);
    return res.json({ tagId, days, data });
  } catch (err: any) {
    console.error('[TagMarket] news-daily error:', err);
    return res.status(500).json({ error: 'Internal server error', details: err?.message });
  }
});

/**
 * GET /admin/tags/:tagId/articles-by-day?date=YYYY-MM-DD
 * Возвращает список новостей за конкретный день (MSK) для тега.
 */
router.get('/articles-by-day', adminMiddleware, async (req, res) => {
  try {
    const { tagId } = req.params;
    const { date } = req.query;

    if (!tagId || !date || typeof date !== 'string') {
      return res.status(400).json({ error: 'tagId and date (YYYY-MM-DD) are required' });
    }

    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
    }

    const articles = await getTagArticlesByDay(tagId, date);
    return res.json({ tagId, date, articles });
  } catch (err: any) {
    console.error('[TagMarket] articles-by-day error:', err);
    return res.status(500).json({ error: 'Internal server error', details: err?.message });
  }
});

export default router;
