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

const router = Router();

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
