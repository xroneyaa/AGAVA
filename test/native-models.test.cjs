'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  extractNativeModelsFromCatalog,
  mergeNativeCatalog,
  loadNativeModelCache,
  saveNativeModelCache,
  resolveUpstreamNativeModel,
  isPlaceholderModelId,
} = require('../src/core/native-models.cjs');
const { computeEffectiveOrchestratorWindow, mergeCatalog } = require('../src/core/protocol.cjs');
const { recordConversationUsage, getConversationUsage, clearConversationUsage, extractUsageFromGooglePayload } = require('../src/core/router.cjs');

test('extractNativeModelsFromCatalog discovers unknown future models and keeps real upstream IDs', () => {
  const catalog = {
    models: {
      'gemini-4-neon-high': {
        displayName: 'Gemini Neon (High)',
        model: 'MODEL_PLACEHOLDER_M532',
        modelId: 'gemini-4-neon-high',
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        maxTokens: 512000,
        supportsThinking: true,
        supportsImages: true,
      },
      'gemini-helium-high': {
        displayName: 'Gemini Helium (High)',
        model: 'MODEL_PLACEHOLDER_M556',
        modelId: 'gemini-helium-high',
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        maxTokens: 512000,
        supportsThinking: true,
        supportsImages: true,
      },
      'gemini-helium-low': {
        displayName: 'Gemini Helium (Low)',
        model: 'MODEL_PLACEHOLDER_M554',
        modelId: 'gemini-helium-low',
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        maxTokens: 512000,
        supportsThinking: true,
      },
      'gemini-5-xenon-high': {
        displayName: 'Gemini Xenon (High)',
        model: 'MODEL_PLACEHOLDER_M901',
        modelId: 'gemini-5-xenon-high',
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        maxTokens: 1000000,
        supportsThinking: true,
        supportsImages: true,
      },
      'gemini-pro-orchestrator-neon': {
        displayName: 'Orchestrator',
        model: 'MODEL_PLACEHOLDER_M537',
        isInternal: false,
      },
      'tab_jump_flash': { displayName: 'Tab', model: 'MODEL_PLACEHOLDER_M99' },
      'internal_secret': { displayName: 'Internal', model: 'MODEL_PLACEHOLDER_M98', isInternal: true },
    },
    groupedModels: {
      'gemini-helium': { defaultThinkingSuffix: 'high' },
    },
  };
  const extracted = extractNativeModelsFromCatalog(catalog);
  const ids = extracted.map(m => m.id);
  assert.ok(ids.includes('gemini-4-neon'));
  assert.ok(ids.includes('gemini-helium'));
  assert.ok(ids.includes('gemini-5-xenon'), 'Future unknown model discovered automatically');
  assert.equal(ids.includes('gemini-pro-orchestrator-neon'), false);
  assert.equal(ids.includes('tab_jump_flash'), false);
  assert.equal(ids.includes('internal_secret'), false);

  const helium = extracted.find(m => m.id === 'gemini-helium');
  assert.deepEqual(helium.thinkingLevels, ['low', 'high']);
  assert.equal(helium.variants.high.upstreamId, 'gemini-helium-high');
  assert.equal(helium.variants.high.enumSlot, 'MODEL_PLACEHOLDER_M556');
  assert.equal(helium.defaultEffort, 'high');

  // HTTP 404 regression fix: resolveUpstreamNativeModel NEVER returns MODEL_PLACEHOLDER_M*!
  assert.equal(resolveUpstreamNativeModel('gemini-helium', 'high', extracted), 'gemini-helium-high');
  assert.equal(resolveUpstreamNativeModel('gemini-4-helium', 'high', extracted), 'gemini-helium-high');
  assert.equal(resolveUpstreamNativeModel('MODEL_PLACEHOLDER_M556', 'high', extracted), 'gemini-helium-high');
  assert.equal(isPlaceholderModelId(resolveUpstreamNativeModel('gemini-5-xenon', 'high', extracted)), false);
  assert.equal(resolveUpstreamNativeModel('gemini-5-xenon', 'high', extracted), 'gemini-5-xenon-high');
});

test('native model cache round-trip and merge preserve live entries over fallback', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-nm-'));
  const file = path.join(dir, 'native-models-cache.json');
  try {
    const models = [{ id: 'gemini-5-xenon', label: 'Gemini Xenon', provider: 'google', thinkingLevels: ['high'], contextWindow: 1000000, variants: { high: { upstreamId: 'gemini-5-xenon-high', enumSlot: 'MODEL_PLACEHOLDER_M901' } } }];
    assert.equal(saveNativeModelCache(file, { antigravityVersion: '2.43.0', source: 'live', models }), true);
    const loaded = loadNativeModelCache(file);
    assert.equal(loaded.antigravityVersion, '2.43.0');
    assert.equal(loaded.models[0].id, 'gemini-5-xenon');

    const merged = mergeNativeCatalog({ liveModels: [], cachedModels: loaded.models });
    assert.deepEqual(merged.map(m => m.id), ['gemini-5-xenon']);

    const fallbackOnly = mergeNativeCatalog({ liveModels: [], cachedModels: [] });
    assert.ok(fallbackOnly.length >= 4);
    assert.ok(fallbackOnly.some(m => m.id === 'gemini-helium'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('computeEffectiveOrchestratorWindow & mergeCatalog handle 64k, 2M, manual clamping, and token_threshold', () => {
  const catalog = {
    models: {
      'gemini-pro-orchestrator-neon': {
        model: 'MODEL_PLACEHOLDER_M537',
        maxTokens: 512000,
        modelExperiments: { experiments: { CASCADE_USE_EXPERIMENT_CHECKPOINTER: { stringValue: JSON.stringify({ max_token_limit: '512000', max_output_tokens: '65536', token_threshold: '50000' }) } } },
      },
      'gemini-flash-worker-agy': {
        model: 'MODEL_PLACEHOLDER_M525',
        maxTokens: 512000,
        modelExperiments: { experiments: { CASCADE_USE_EXPERIMENT_CHECKPOINTER: { stringValue: JSON.stringify({ max_token_limit: '512000', max_output_tokens: '65536', token_threshold: '50000' }) } } },
      },
    },
    agentModelSorts: [{ groups: [{ modelIds: [] }] }],
  };
  const models = [
    { id: 'small64', label: 'Small 64k', slot: 410, contextWindow: 64000, maxOutputTokens: 8192, enabled: true, enabledInSelector: true, allowAsOrchestrator: true, allowAsExecutor: true },
    { id: 'big2m', label: 'Big 2M', slot: 411, contextWindow: 2000000, maxOutputTokens: 32768, enabled: true, enabledInSelector: true, allowAsOrchestrator: true, allowAsExecutor: true },
  ];

  // Auto mode with 64k orchestrator and 2M executor -> exact model windows.
  const autoInfo = computeEffectiveOrchestratorWindow(catalog, models, {
    orchestratorModelId: 'bridge-small64',
    executorModelId: 'bridge-big2m',
    orchestratorContextLimit: 0,
    executorContextLimit: 0,
  });
  assert.equal(autoInfo.effectiveOrchestratorRoleWindow, 64000);
  assert.equal(autoInfo.effectiveExecutorRoleWindow, 2000000);
  assert.equal(autoInfo.effectiveWindow, 64000);

  // Manual 256k cap on 64k model clamps DOWN to 64k; manual 256k cap on 2M model clamps to 256k.
  const clampedInfo = computeEffectiveOrchestratorWindow(catalog, models, {
    orchestratorModelId: 'bridge-small64',
    executorModelId: 'bridge-big2m',
    orchestratorContextLimit: 256000,
    executorContextLimit: 256000,
  });
  assert.equal(clampedInfo.effectiveOrchestratorRoleWindow, 64000);
  assert.equal(clampedInfo.effectiveExecutorRoleWindow, 256000);

  const merged = mergeCatalog(catalog, models, {
    orchestrator: {
      orchestratorModelId: 'bridge-small64',
      executorModelId: 'bridge-big2m',
      orchestratorContextLimit: 128000,
      executorContextLimit: 512000,
    },
  });
  const orchCkpt = JSON.parse(merged.models['gemini-pro-orchestrator-neon'].modelExperiments.experiments.CASCADE_USE_EXPERIMENT_CHECKPOINTER.stringValue);
  assert.equal(orchCkpt.max_token_limit, '64000');
  assert.equal(orchCkpt.max_output_tokens, '32000');
  assert.equal(orchCkpt.token_threshold, '12800');
  assert.equal(merged.models['gemini-flash-worker-agy'].maxTokens, 512000);
});

test('router conversation usage tracker isolates chats and parses Google usageMetadata', () => {
  clearConversationUsage();
  const parsed = extractUsageFromGooglePayload({
    usageMetadata: { promptTokenCount: 12000, candidatesTokenCount: 800, cachedContentTokenCount: 4000, thoughtsTokenCount: 200, totalTokenCount: 13000 },
  });
  assert.deepEqual(parsed, { inputTokens: 12000, outputTokens: 1000, cachedTokens: 4000, totalTokens: 13000, lastContextUsed: 12000 });

  recordConversationUsage('conv-1', { key: 'native:gemini-4-neon', label: 'Gemini Neon', isGemini: true, role: 'orchestrator', contextWindow: 512000, ...parsed });
  recordConversationUsage('conv-1', { key: 'custom:ds1', label: 'DeepSeek', isGemini: false, role: 'executor', contextWindow: 256000, inputTokens: 5000, outputTokens: 500, cachedTokens: 0, totalTokens: 5500, lastContextUsed: 5000 });
  recordConversationUsage('conv-2', { key: 'native:gemini-helium', label: 'Gemini Helium', isGemini: true, role: 'direct', contextWindow: 512000, inputTokens: 1000, outputTokens: 100, cachedTokens: 0, totalTokens: 1100, lastContextUsed: 1000 });

  const c1 = getConversationUsage('conv-1');
  const c2 = getConversationUsage('conv-2');
  assert.equal(c1.length, 2);
  assert.equal(c2.length, 1);
  assert.equal(c2[0].label, 'Gemini Helium');
  assert.equal(c1.some(m => m.label === 'Gemini Helium'), false);
  clearConversationUsage();
});
