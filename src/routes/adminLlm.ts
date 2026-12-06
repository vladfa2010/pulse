/**
 * =============================================================================
 * PULSE — Админ-роуты LLM-провайдеров (ТЗ-217, Задача 3.1)
 * =============================================================================
 *
 * Провайдер-агностичные эндпоинты: перебор реестров, без хардкода имён.
 * Все роуты за adminMiddleware (перепроверка is_admin в БД на каждый запрос).
 * Значения ключей НИКОГДА не возвращаются — только факт наличия.
 */
import { Router } from 'express';
import { adminMiddleware } from './admin';
import { listAdapters, getAdapter, resolveActiveAdapter } from '../services/llm/registry';
import { listVoiceAdapters, defaultVoiceAdapterId } from '../services/voice/registry';
import { getActiveProviderId, setActiveProvider, isFactCheckDeepSeekSearch, setFactCheckDeepSeekSearch } from '../services/llm/settings';
import { chatAs } from '../services/llm/client';
import { listMethods } from '../services/llm/methods';
import { query } from '../config/db';
import { computeCostUsd } from '../services/llm/pricing';
import { normalizeTask } from '../services/llm/usage';

const router = Router();
const USE_SQLITE = process.env.USE_SQLITE === 'true';

// ═══════════════════════════════════════════════════════════════════════════
// GET /api/admin/llm/methods — каталог LLM-методов с промптами (ТЗ-253)
// ═══════════════════════════════════════════════════════════════════════════
router.get('/methods', adminMiddleware, async (_req, res) => {
  try {
    const methods = listMethods().map((m) => ({
      id: m.id,
      task: m.task,
      title: m.title,
      contour: m.contour,
      file: m.file,
      params: m.params,
      promptKind: m.promptKind,
      prompt: m.getPrompt(),
    }));
    res.json({ methods });
  } catch (err: any) {
    console.error('[AdminLlm] methods error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// GET /api/admin/llm/usage?period=today|7d|30d|month — расход LLM за период (ТЗ-253)
// ═══════════════════════════════════════════════════════════════════════════
router.get('/usage', adminMiddleware, async (req, res) => {
  try {
    const period = (req.query.period as string) || 'month';
    // Периоды вычисляем в JS (UTC) — диалектно-нейтрально
    const now = new Date();
    let from: Date;
    switch (period) {
      case 'today':
        from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
        break;
      case '7d':
        from = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
        break;
      case '30d':
        from = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
        break;
      case 'month':
      default:
        from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
        break;
    }
    const to = now;
    const fromIso = from.toISOString();
    const toIso = to.toISOString();

    // Агрегаты из llm_usage
    const totalsRes = await query(
      `SELECT COUNT(*) as calls,
              COALESCE(SUM(input_tokens), 0) as input_tokens,
              COALESCE(SUM(output_tokens), 0) as output_tokens,
              COALESCE(SUM(search_calls), 0) as search_calls,
              COALESCE(SUM(cost_usd), 0) as cost_usd
       FROM llm_usage WHERE created_at >= $1 AND created_at <= $2`,
      [fromIso, toIso],
    );
    const t = totalsRes.rows[0];

    // По провайдерам
    const byProviderRes = await query(
      `SELECT provider, COUNT(*) as calls,
              COALESCE(SUM(input_tokens), 0) as input_tokens,
              COALESCE(SUM(output_tokens), 0) as output_tokens,
              COALESCE(SUM(search_calls), 0) as search_calls,
              COALESCE(SUM(cost_usd), 0) as cost_usd
       FROM llm_usage WHERE created_at >= $1 AND created_at <= $2
       GROUP BY provider ORDER BY cost_usd DESC`,
      [fromIso, toIso],
    );

    // По методам (с нормализацией task)
    const byMethodRes = await query(
      `SELECT task, COUNT(*) as calls,
              COALESCE(SUM(search_calls), 0) as search_calls,
              COALESCE(SUM(cost_usd), 0) as cost_usd
       FROM llm_usage WHERE created_at >= $1 AND created_at <= $2
       GROUP BY task ORDER BY cost_usd DESC`,
      [fromIso, toIso],
    );
    // Нормализация task-лейблов в коде (не в SQL)
    const methodMap = new Map<string, { calls: number; search_calls: number; cost_usd: number }>();
    for (const row of byMethodRes.rows) {
      const normalized = normalizeTask(row.task);
      const existing = methodMap.get(normalized) || { calls: 0, search_calls: 0, cost_usd: 0 };
      existing.calls += Number(row.calls);
      existing.search_calls += Number(row.search_calls);
      existing.cost_usd += Number(row.cost_usd);
      methodMap.set(normalized, existing);
    }
    const byMethod = [...methodMap.entries()]
      .map(([method, data]) => ({ method, ...data }))
      .sort((a, b) => b.cost_usd - a.cost_usd);

    // Пайплайн фактчека (V4) — из fact_check_sessions
    const fcRes = await query(
      `SELECT COUNT(*) as sessions,
              COALESCE(SUM(tokens_input), 0) as input_tokens,
              COALESCE(SUM(tokens_output), 0) as output_tokens
       FROM fact_check_sessions
       WHERE started_at >= $1 AND started_at <= $2 AND status = 'completed'`,
      [fromIso, toIso],
    );
    const fc = fcRes.rows[0];
    // Конвенция searchCalls: 1 на сессию с токенами (factCheck.ts:1119)
    const fcSearchCalls = Number(fc.sessions) > 0 ? Number(fc.sessions) : 0;
    const fcCost = computeCostUsd('kimi', Number(fc.input_tokens), Number(fc.output_tokens), fcSearchCalls);

    res.json({
      period: { from: fromIso, to: toIso },
      totals: {
        calls: Number(t.calls),
        input_tokens: Number(t.input_tokens),
        output_tokens: Number(t.output_tokens),
        search_calls: Number(t.search_calls),
        cost_usd: Number(t.cost_usd),
      },
      by_provider: byProviderRes.rows.map((r: any) => ({
        provider: r.provider,
        calls: Number(r.calls),
        input_tokens: Number(r.input_tokens),
        output_tokens: Number(r.output_tokens),
        search_calls: Number(r.search_calls),
        cost_usd: Number(r.cost_usd),
      })),
      by_method: byMethod,
      factcheck_pipeline: {
        sessions: Number(fc.sessions),
        input_tokens: Number(fc.input_tokens),
        output_tokens: Number(fc.output_tokens),
        cost_usd: fcCost,
      },
    });
  } catch (err: any) {
    console.error('[AdminLlm] usage error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// GET /api/admin/llm/providers — список провайдеров (LLM + voice)
// ═══════════════════════════════════════════════════════════════════════════
router.get('/providers', adminMiddleware, async (req, res) => {
  try {
    const activeId = await getActiveProviderId();
    const fcDeepseek = await isFactCheckDeepSeekSearch();

    const llmProviders = listAdapters().map((a) => ({
      id: a.id,
      label: a.label,
      keyConfigured: a.isConfigured(),
      models: a.availableModels(),
      defaultModel: a.defaultModel(),
      hasSearch: !!a.search,
      pricing: a.pricing(),
    }));

    const voiceProviders = listVoiceAdapters().map((a) => ({
      id: a.id,
      label: a.label,
      keyConfigured: a.isConfigured(),
      ttsModel: a.ttsModel(),
      chatModel: a.chatModel(),
      hasChat: a.hasChat(),
    }));

    res.json({
      llm: {
        active: activeId,
        factcheckDeepSeekSearch: fcDeepseek,
        providers: llmProviders,
      },
      radio: {
        active: defaultVoiceAdapterId,
        selectable: false,
        providers: voiceProviders,
      },
    });
  } catch (err: any) {
    console.error('[AdminLlm] providers error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// PUT /api/admin/llm/providers/active — смена активного LLM-провайдера
// ═══════════════════════════════════════════════════════════════════════════
router.put('/providers/active', adminMiddleware, async (req, res) => {
  try {
    const { provider } = req.body;
    if (!provider || typeof provider !== 'string') {
      return res.status(400).json({ error: 'provider (string) required' });
    }
    const adapter = getAdapter(provider);
    if (!adapter) {
      return res.status(400).json({ error: `Unknown LLM provider: '${provider}'` });
    }
    await setActiveProvider(provider);
    console.log(`[AdminLlm] Active provider changed to '${provider}' by admin ${(req as any).user?.id}`);
    res.json({ ok: true, active: provider });
  } catch (err: any) {
    console.error('[AdminLlm] set active error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// PUT /api/admin/llm/factcheck-deepseek-search — тумблер deepseek в фактчеке
// ═══════════════════════════════════════════════════════════════════════════
router.put('/factcheck-deepseek-search', adminMiddleware, async (req, res) => {
  try {
    const { enabled } = req.body;
    if (typeof enabled !== 'boolean') {
      return res.status(400).json({ error: 'enabled (boolean) required' });
    }
    await setFactCheckDeepSeekSearch(enabled);
    console.log(`[AdminLlm] factcheck_deepseek_search=${enabled} by admin ${(req as any).user?.id}`);
    res.json({ ok: true, factcheckDeepSeekSearch: enabled });
  } catch (err: any) {
    console.error('[AdminLlm] factcheck-deepseek-search error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// POST /api/admin/llm/test — проверка соединения с провайдером (C1)
// ═══════════════════════════════════════════════════════════════════════════
router.post('/test', adminMiddleware, async (req, res) => {
  try {
    const { provider, model } = req.body;
    if (!provider || typeof provider !== 'string') {
      return res.status(400).json({ error: 'provider (string) required' });
    }
    const adapter = getAdapter(provider);
    if (!adapter) {
      return res.status(400).json({ error: `Unknown LLM provider: '${provider}'` });
    }
    if (!adapter.isConfigured()) {
      return res.json({ available: false, provider, error: `${provider} API key not configured` });
    }

    const result = await chatAs(provider, {
      task: 'AdminLlmTest',
      messages: [{ role: 'user', content: 'Say "OK"' }],
      maxTokens: 10,
      modelOverride: model || undefined,
      timeoutMs: 10000,
    });

    res.json({
      available: true,
      provider: result.provider,
      model: result.model,
      response: result.content,
      usage: result.usage,
    });
  } catch (err: any) {
    const status = err?.status || err?.response?.status;
    res.json({
      available: false,
      provider: req.body?.provider,
      error: status === 402 ? 'Insufficient balance (402)' :
             status === 401 ? 'Unauthorized (401)' :
             err.message,
      status_code: status || null,
    });
  }
});

export default router;
