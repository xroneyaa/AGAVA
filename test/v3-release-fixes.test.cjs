'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const http = require('node:http');
const { once } = require('node:events');

const ROOT = path.resolve(__dirname, '..');
const { createChatStatsStore } = require('../src/core/chat-stats.cjs');
const { extractNativeModelsFromCatalog } = require('../src/core/native-models.cjs');
const { computeEffectiveOrchestratorWindow } = require('../src/core/protocol.cjs');
const { resolveExecutorOverride, validateOrchestratorSettings } = require('../src/core/orchestrator.cjs');
const AgavaRouteVisualizer = require('../src/core/ui/route-visualizer.js');
const { parse, settle } = require('./helpers/desktop-dom.cjs');
const { startRouter, getRouteTelemetrySnapshot, clearRouteTelemetry, recordConversationUsage, clearConversationUsage, resetHubMode } = require('../src/core/router.cjs');

function makeReactStub(hubStateRef) {
  const ReactLib = {
    Fragment: 'FRAG',
    createElement(type, props, ...children) {
      const p = { ...(props || {}) };
      if (children.length === 1) p.children = children[0];
      else if (children.length > 1) p.children = children;
      return { type, props: p, children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false && c !== true) };
    },
    useState(init) { return [typeof init === 'function' ? init() : init, () => {}]; },
    useRef(init) { return { current: init }; },
    useEffect() {},
    useMemo(fn) { return fn(); },
    useCallback(fn) { return fn; },
    useSyncExternalStore(_sub, getSnap) { return typeof getSnap === 'function' ? getSnap() : null; },
    useContext() { return null; },
  };
  return ReactLib;
}

function loadCtxRuntime(stateRef) {
  const src = fs.readFileSync(path.join(ROOT, 'src/core/patches/context-usage-runtime.js'), 'utf8');
  const factory = vm.runInNewContext(`(${src})`, {
    console, Date, Math, Number, String, Object, Array, JSON, RegExp, setTimeout, clearTimeout, setInterval, clearInterval,
    fetch: undefined,
    AgavaHub: {
      _getState: () => stateRef.current,
      subscribe: () => () => {},
      getSnapshot: () => JSON.stringify(stateRef.current || {}),
      formatModelDisplayName: s => String(s || ''),
    },
  });
  const D = {
    I: makeReactStub(),
    formatTokens: n => (n < 1000000 ? ((n / 1000).toFixed(1).replace(/\.0$/, '') + 'K') : ((n / 1000000).toFixed(2).replace(/\.?0+$/, '') + 'M')),
    modelEnum: { Model: { UNSPECIFIED: 0 } },
  };
  return factory(D);
}

function deepRender(node) {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(deepRender);
  if (typeof node.type === 'function' && !(node.type.prototype && node.type.prototype.render)) {
    return deepRender(node.type({ ...(node.props || {}), children: node.children }));
  }
  const propsChildren = node.props && node.props.children !== undefined
    ? (Array.isArray(node.props.children) ? node.props.children : [node.props.children])
    : (node.children || []);
  return { ...node, props: node.props ? { ...node.props } : node.props, children: propsChildren.map(deepRender) };
}

function collectText(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out;
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out; }
  if (Array.isArray(node)) { for (const c of node) collectText(c, out); return out; }
  if (typeof node === 'object') {
    if (node.props && node.props.children !== undefined) collectText(node.props.children, out);
    if (node.children) collectText(node.children, out);
  }
  return out;
}

function findByTestId(node, id, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { for (const c of node) findByTestId(c, id, out); return out; }
  if (node.props && node.props['data-testid'] === id) out.push(node);
  if (Array.isArray(node.children)) findByTestId(node.children, id, out);
  else if (node.props && node.props.children !== undefined) findByTestId(node.props.children, id, out);
  return out;
}

test('Fix 1: model-menu runtime uses Antigravity --primary theme accent everywhere and drops hardcoded blue accents', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/core/patches/model-menu-runtime.js'), 'utf8');
  assert.equal(src.includes('rgba(96, 165, 250'), false, 'No hardcoded blue rgba(96, 165, 250...)');
  assert.equal(src.includes('#7aa7ff'), false, 'No #7aa7ff');
  assert.equal(src.includes('#e2eeff'), false, 'No #e2eeff');
  assert.equal(src.includes('Applies to new chats'), false);
  assert.equal(src.includes('Применится в новом чате'), false);
  assert.equal(src.includes('renderNativeEffortFlyoutPanel'), false);

  const factory = vm.runInNewContext(`(${src})`, { console, setTimeout, clearTimeout, setInterval, clearInterval, globalThis: {} });
  const hub = factory({ I: makeReactStub() });
  assert.ok(String(hub.THEME_ACCENT).includes('--primary'), 'THEME_ACCENT resolves var(--primary, ...)');
  assert.ok(String(hub.THEME_ACCENT).includes('--vscode-button-background'), 'THEME_ACCENT falls back to --vscode-button-background');
});

test('Fix 2 & Visual: filterQuotaGroups and ChatQuotaSpendSection honor hideClaudeQuota, show 0% and fractions, and hide on pure Custom API', () => {
  const stateRef = { current: { language: 'ru', hideClaudeQuota: false, uiSettings: { hideClaudeQuota: false } } };
  const rt = loadCtxRuntime(stateRef);
  const ctxSrc = fs.readFileSync(path.join(ROOT, 'src/core/patches/context-usage-runtime.js'), 'utf8');
  for (const bad of ['Gemini used in chat', 'Расход Gemini в чате', 'GeminiQuotaDeltaRow', 'updateGeminiQuotaDelta', 'agava-gemini-chat-quota', 'max-h-44', '32rem']) {
    assert.equal(ctxSrc.includes(bad), false, 'Forbidden string absent: ' + bad);
  }

  const groups = [
    { displayName: 'Gemini Models', buckets: [{ displayName: 'Gemini 5h', bucketId: 'gem-5h', window: '5h', remainingFraction: 0.95 }, { displayName: 'Gemini Weekly', bucketId: 'gem-wk', window: 'weekly', remainingFraction: 0.88 }] },
    { displayName: 'Claude and GPT models', buckets: [{ displayName: 'Claude 5h', bucketId: 'claude-5h', window: '5h', remainingFraction: 0.9 }, { displayName: 'Claude Weekly', bucketId: 'claude-wk', window: 'weekly', remainingFraction: 0.8 }] },
  ];
  assert.equal(rt.filterQuotaGroups(groups).length, 2, 'Both quota groups shown when hideClaudeQuota=false');

  stateRef.current = { language: 'ru', hideClaudeQuota: true, uiSettings: { hideClaudeQuota: true } };
  const filtered = rt.filterQuotaGroups(groups);
  assert.equal(filtered.length, 1, 'Claude & GPT group filtered out when hideClaudeQuota=true');
  assert.equal(filtered[0].displayName, 'Gemini Models');
  assert.equal(rt.filterQuotaGroups([{ displayName: 'Claude and GPT models' }, { displayName: 'Gemini Models' }]).length, 1, 'Group header hidden even with empty buckets');

  // Claude spend + hideClaudeQuota=true -> Claude row hidden in chat quota section too.
  const claudeHiddenQuota = rt._ChatQuotaSpendSection({
    googleQuota: {
      gemini: { spent5hPct: 0.4, spentWeeklyPct: 1.2 },
      claude: { spent5hPct: 2, spentWeeklyPct: 5 },
    },
  });
  assert.equal(findByTestId(claudeHiddenQuota, 'agava-chat-quota-claude').length, 0, 'Claude row hidden when hideClaudeQuota=true');
  assert.equal(findByTestId(claudeHiddenQuota, 'agava-chat-quota-gemini').length, 1, 'Gemini row stays visible');

  stateRef.current = { language: 'ru', hideClaudeQuota: false };
  // Gemini in chat at zero spend shows 0% / 0%.
  const zeroGem = rt._ChatQuotaSpendSection({
    googleQuota: { gemini: { spent5hPct: 0, spentWeeklyPct: 0 }, claude: { spent5hPct: 0, spentWeeklyPct: 0 } },
    models: [{ key: 'native:gemini-4-neon', label: 'Gemini Neon', source: 'native', isGemini: true }],
    nativeFamilies: { gemini: false, claude: false },
  });
  const gemTxt = collectText(findByTestId(zeroGem, 'agava-chat-quota-gemini')[0]).join(' ');
  assert.ok(gemTxt.includes('Gemini в этом чате'), 'RU Gemini label: ' + gemTxt);
  assert.ok(gemTxt.includes('5ч: 0%') && gemTxt.includes('Неделя: 0%'), 'Zero spend renders 0%: ' + gemTxt);

  // Native families flag alone (even without model list) renders Gemini 0% row.
  stateRef.current = { language: 'en', hideClaudeQuota: false };
  const nfGem = rt._ChatQuotaSpendSection({ googleQuota: {}, nativeFamilies: { gemini: true, claude: false } });
  const nfTxt = collectText(nfGem).join(' ');
  assert.ok(nfTxt.includes('Gemini in this chat') && nfTxt.includes('5h: 0%') && nfTxt.includes('Weekly: 0%'), 'EN 0% row from nativeFamilies: ' + nfTxt);

  // Pure Custom API chat with zero spend -> null.
  assert.equal(rt._ChatQuotaSpendSection({
    googleQuota: { gemini: { spent5hPct: 0, spentWeeklyPct: 0 }, claude: { spent5hPct: 0, spentWeeklyPct: 0 } },
    models: [{ key: 'custom:kimi', label: 'Kimi K3.2', source: 'custom' }, { key: 'bridge-ds', label: 'DeepSeek', source: 'custom' }],
    nativeFamilies: { gemini: false, claude: false },
  }), null, 'Pure Custom API chat with 0 spend returns null');

  assert.equal(rt._formatQuotaPctText(0.4, true), '0.4%');
  assert.equal(rt._formatQuotaPctText(0.04, true), '0.1%');
  assert.equal(rt._formatQuotaPctText(125, true), '125%');
  assert.equal(rt._formatQuotaPctText(0, true), '0%');
});

test('Chat stats store accumulates fractional quota deltas (round3), marks native families, summarizes and clears files', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-cs-v3-'));
  t.after(() => { try { store.clearAll(); } catch {} fs.rmSync(tmp, { recursive: true, force: true }); });
  const store = createChatStatsStore({ statsDir: tmp, debounceMs: 10 });
  t.after(() => store.close());

  const chatId = '11111111-2222-3333-4444-555555555555';
  store.noteNativeRequest(chatId, 'claude-opus-5-5-high');
  // Establish baseline at 100% first, then apply small fractional drops of 0.08% each.
  store.ingestQuotaSnapshot([
    { family: 'claude', window: '5h', bucketKey: 'claude-5h', remainingPct: 100 },
    { family: 'claude', window: 'weekly', bucketKey: 'claude-wk', remainingPct: 100 },
  ]);
  store.noteNativeRequest(chatId, 'claude-opus-5-5-high');
  store.ingestQuotaSnapshot([{ family: 'claude', window: '5h', bucketKey: 'claude-5h', remainingPct: 99.92 }]);
  store.noteNativeRequest(chatId, 'claude-opus-5-5-high');
  store.ingestQuotaSnapshot([{ family: 'claude', window: '5h', bucketKey: 'claude-5h', remainingPct: 99.84 }]);
  store.noteNativeRequest(chatId, 'claude-opus-5-5-high');
  store.ingestQuotaSnapshot([{ family: 'claude', window: 'weekly', bucketKey: 'claude-wk', remainingPct: 99.75 }]);
  const q = store.getGoogleQuota(chatId);
  assert.ok(q.claude.spent5hPct > 0.1 && q.claude.spent5hPct < 0.2, 'Fractional 5h spend accumulated without rounding to 0: ' + q.claude.spent5hPct);
  assert.ok(q.claude.spentWeeklyPct > 0.2 && q.claude.spentWeeklyPct < 0.3, 'Fractional weekly spend accumulated: ' + q.claude.spentWeeklyPct);

  store.markNativeFamily(chatId, 'gemini');
  assert.deepEqual(store.getNativeFamilies(chatId), { gemini: true, claude: true });

  // 840K real window override persists and stale 256000 never clobbers hasRealWindow.
  store.recordModelUsage(chatId, { key: 'native:claude-opus-5-5', label: 'Claude Opus 5.5', modelId: 'claude-opus-5-5-high', source: 'native', inputTokens: 26000, totalTokens: 26100, lastContextUsed: 26100, contextWindow: 256000 });
  assert.equal(store.updateModelContextWindow(chatId, 'native:claude-opus-5-5', 840000), true);
  store.recordModelUsage(chatId, { key: 'native:claude-opus-5-5', label: 'Claude Opus 5.5', modelId: 'claude-opus-5-5-high', source: 'native', inputTokens: 100, totalTokens: 100, contextWindow: 256000 });
  const models = store.getModelsList(chatId);
  const cm = models.find(m => m.key === 'native:claude-opus-5-5');
  assert.equal(cm.contextWindow, 840000, 'Real 840K window is not clobbered by stale 256K catalog checkpoint limit');

  store.flushAll();
  const sumBefore = store.getStatsSummary();
  assert.equal(sumBefore.count, 1, 'One chat stats JSON file counted');
  assert.ok(sumBefore.size > 0, 'Non-zero size reported');
  assert.equal(sumBefore.directory, tmp);

  const sumAfter = store.clearAll();
  assert.equal(sumAfter.count, 0);
  assert.equal(sumAfter.size, 0);
  assert.equal(fs.readdirSync(tmp).filter(f => f.endsWith('.json')).length, 0, 'All json stats files removed');
});

test('Native 840K context window fix: native-models, protocol, analyzeTrajectory and DualContextPanel prefer real window over 256K checkpointer', () => {
  const catalog = {
    models: {
      'claude-opus-5-5-high': {
        model: 'MODEL_PLACEHOLDER_M400', modelId: 'claude-opus-5-5-high', displayName: 'Claude Opus 5.5 (High)',
        apiProvider: 'API_PROVIDER_ANTHROPIC', maxTokens: 840000,
        modelExperiments: { experiments: { CASCADE_USE_EXPERIMENT_CHECKPOINTER: { stringValue: JSON.stringify({ max_token_limit: '256000' }) } } },
      },
      'gemini-4-neon-high': {
        model: 'MODEL_PLACEHOLDER_M532', modelId: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)',
        maxTokens: 1048576,
        modelExperiments: { experiments: { CASCADE_USE_EXPERIMENT_CHECKPOINTER: { stringValue: JSON.stringify({ max_token_limit: '512000' }) } } },
      },
    },
    clientModelConfigs: [
      { label: 'Claude Opus 5.5', modelId: 'claude-opus-5-5-high', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M400' } },
      { label: 'Gemini Neon', modelId: 'gemini-4-neon-high', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' } },
    ],
  };
  const nativeList = extractNativeModelsFromCatalog(catalog);
  const opus = nativeList.find(m => m.id === 'claude-opus-5-5');
  assert.ok(opus, 'Claude Opus 5.5 extracted');
  assert.equal(opus.contextWindow, 840000, 'Claude contextWindow prefers real maxTokens (840K) over 256K compaction checkpointer');
  assert.equal(opus.checkpointLimit, 256000, 'Checkpoint limit still preserved for compaction metadata');

  const gem = nativeList.find(m => m.id === 'gemini-4-neon');
  assert.equal(gem.contextWindow, 512000, 'Gemini still uses effective checkpointer window (512K)');

  const pair = computeEffectiveOrchestratorWindow(catalog, [], { orchestratorModelId: 'claude-opus-5-5', executorModelId: 'claude-opus-5-5' }, nativeList);
  assert.equal(pair.orchestratorWindow, 840000, 'Orchestrator window for Claude Opus 5.5 uses 840K, not 256K');

  const stateRef = { current: {
    language: 'en',
    hubMode: 'direct',
    nativeCatalogModels: nativeList,
    orchestrator: { orchestratorModelId: 'gemini-4-neon', orchestratorContextLimit: 0, executorContextLimit: 0 },
    customModels: [{ id: 'kimi1', slug: 'bridge-kimi1', label: 'Kimi K3.2', contextWindow: 500000 }],
  } };
  const rt = loadCtxRuntime(stateRef);

  // Case 1: User bug repro — native Claude Opus 5.5 chat where router recorded 256K from catalog, summary.maxTokens=840000.
  const routerUsage = [
    { key: 'native:claude-opus-5-5', label: 'Claude Opus 5.5', modelId: 'claude-opus-5-5-high', source: 'native', lastContextUsed: 26100, contextWindow: 256000, inputTokens: 26000, outputTokens: 100, totalTokens: 26100, turns: 2 },
  ];
  const a1 = rt._analyzeTrajectory({ trajectorySlice: { generatorMetadatasInSlice: [], stepsInSlice: [] } }, [], [], stateRef.current, routerUsage, { usedTokens: 26500, maxTokens: 840000 });
  assert.equal(a1.models.length, 1);
  assert.equal(a1.models[0].maxTokens, 840000, 'Models in this chat maxTokens reconciles to 840K matching native header');
  const panel = deepRender(rt._DualContextPanel({ summary: { usedTokens: 26500, maxTokens: 840000 }, analysis: a1, hubState: stateRef.current, modelOptions: [] }));
  assert.ok(panel, 'DualContextPanel renders');

  // Case 2: Custom API model keeps its own provider contextWindow, never native 840K.
  const mixedUsage = routerUsage.concat([
    { key: 'custom:kimi1', label: 'Kimi K3.2', modelId: 'kimi-k3.2-flash', source: 'custom', lastContextUsed: 12000, contextWindow: 500000, inputTokens: 12000, outputTokens: 500, totalTokens: 12500, turns: 1 },
  ]);
  stateRef.current.hubMode = 'orchestrator';
  stateRef.current.orchestrator.orchestratorModelId = 'claude-opus-5-5';
  stateRef.current.orchestrator.executorModelId = 'bridge-kimi1';
  const a2 = rt._analyzeTrajectory({ trajectorySlice: { generatorMetadatasInSlice: [], stepsInSlice: [] } }, [], stateRef.current.customModels, stateRef.current, mixedUsage, { usedTokens: 26500, maxTokens: 840000 });
  const kimiRec = a2.models.find(m => m.isCustom || String(m.key).startsWith('custom:'));
  assert.ok(kimiRec && kimiRec.maxTokens === 500000, 'Custom API model keeps provider contextWindow 500K (got ' + (kimiRec && kimiRec.maxTokens) + ')');

  // Case 3: Manual Orchestrator chip 256K caps native model to 256K; Auto (0) uses 840K.
  stateRef.current.orchestrator.orchestratorContextLimit = 256000;
  const a3 = rt._analyzeTrajectory({ trajectorySlice: { generatorMetadatasInSlice: [], stepsInSlice: [] } }, [], stateRef.current.customModels, stateRef.current, routerUsage, { usedTokens: 26500, maxTokens: 840000 });
  assert.equal(a3.models.find(m => !m.isCustom).maxTokens, 256000, 'Manual chip 256K overrides window only when explicitly selected');
  stateRef.current.orchestrator.orchestratorContextLimit = 0;
  stateRef.current.hubMode = 'direct';
});

test('Router HTTP: active-chat tracking, chat-quota nativeContextWindow + nativeFamilies, and ui-settings round-trip', async t => {
  t.after(() => { clearConversationUsage(); resetHubMode(); });
  clearConversationUsage();
  resetHubMode();

  const router = await startRouter({
    loadModels: () => [],
    cloudOrigin: 'http://127.0.0.1:9',
    genaiOrigin: 'http://127.0.0.1:9',
    orchestratorConfig: () => ({ enabled: false }),
    googlePromptConfig: () => ({ enabled: false, capture: false }),
    bypassConfig: { proxyEnabled: false },
    uiTrigger: { token: 'b'.repeat(48), onTrigger() {} },
  });
  t.after(async () => {
    try {
      await fetch(`${origin}/agava-hub/${token}/ui-settings`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hideClaudeQuota: false, routeHistoryLimit: 25 }),
      });
    } catch {}
    clearConversationUsage(); resetHubMode();
    await router.close();
  });
  const origin = new URL(router.cloudUrl).origin;
  const token = router.uiTriggerToken || 'b'.repeat(48);
  assert.ok(token, 'Router exposes uiTriggerToken for internal Hub API');
  const baseHub = `${origin}/agava-hub/${token}`;

  const chatA = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const r1 = await fetch(`${baseHub}/active-chat`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ conversationId: chatA }),
  });
  assert.equal(r1.status, 200, 'POST active-chat status: ' + r1.status);

  const r2 = await fetch(`${baseHub}/chat-quota`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      conversationId: chatA,
      buckets: [{ family: 'gemini', window: '5h', bucketKey: 'g5', remainingPct: 99.6 }],
      nativeFamilies: { gemini: true, claude: false },
      nativeContextWindow: { key: 'native:claude-opus-5-5', label: 'Claude Opus 5.5', contextWindow: 840000 },
    }),
  });
  assert.equal(r2.status, 200);
  const j2 = await r2.json();
  assert.equal(j2.ok, true);
  assert.equal(j2.nativeFamilies.gemini, true);

  // Record a native model row with stale 256K contextWindow -> mergeUsageModelLists applies observed 840K.
  recordConversationUsage(chatA, {
    key: 'native:claude-opus-5-5', label: 'Claude Opus 5.5', modelId: 'claude-opus-5-5-high',
    source: 'native', inputTokens: 26100, outputTokens: 100, totalTokens: 26200, contextWindow: 256000,
  });
  const uRes = await fetch(`${baseHub}/usage?conversationId=${encodeURIComponent(chatA)}`);
  assert.equal(uRes.status, 200, 'GET usage status: ' + uRes.status);
  const uJson = await uRes.json();
  assert.equal(uJson.ok, true);
  const um = uJson.models.find(m => m.key === 'native:claude-opus-5-5');
  assert.ok(um && um.contextWindow === 840000, 'GET /usage returns reconciled 840K contextWindow (got ' + (um && um.contextWindow) + ')');

  // Route telemetry limit parameter via snapshot.
  const snap25 = getRouteTelemetrySnapshot();
  assert.equal(snap25.entries.length <= 25, true);
  // ui-settings round-trip + state payload visibility
  const usRes = await fetch(`${baseHub}/ui-settings`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hideClaudeQuota: true, routeHistoryLimit: 100 }),
  });
  assert.equal(usRes.status, 200);
  const usJson = await usRes.json();
  assert.equal(usJson.settings.hideClaudeQuota, true);
  assert.equal(usJson.settings.routeHistoryLimit, 100);
  const stRes = await fetch(`${baseHub}/state`);
  const stJson = await stRes.json();
  assert.equal(stJson.hideClaudeQuota, true, '/state exposes hideClaudeQuota');

  const usOff = await fetch(`${baseHub}/ui-settings`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ showChatGoogleLimits: false }),
  });
  assert.equal(usOff.status, 200);
  assert.equal((await usOff.json()).settings.showChatGoogleLimits, false, 'ui-settings saves showChatGoogleLimits=false');
  assert.equal((await (await fetch(`${baseHub}/state`)).json()).showChatGoogleLimits, false, '/state exposes showChatGoogleLimits=false');
  await fetch(`${baseHub}/ui-settings`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ showChatGoogleLimits: true }),
  });

  // Executor override always active in Orchestrator mode even when legacy enabled=false, never hijacks direct mode.
  const cmTarget = { id: 'm1', slug: 'bridge-m1', model: 'kimi', enabled: true, allowAsExecutor: true, contextWindow: 500000 };
  const ovOrch = resolveExecutorOverride('MODEL_PLACEHOLDER_M525', [cmTarget], { enabled: false, executorModelId: 'bridge-m1' }, { inOrchestratorMode: true });
  assert.equal(ovOrch.match, true, 'Executor override active when inOrchestratorMode=true despite legacy enabled=false');
  const ovDirect = resolveExecutorOverride('gemini-4-hydrogen', [cmTarget], { enabled: false, executorModelId: 'bridge-m1' }, { inOrchestratorMode: false });
  assert.notEqual(ovDirect.match, true, 'Direct mode (inOrchestratorMode=false) is never hijacked');

  assert.deepEqual(Object.keys(snap25).sort(), [
    'configuredExecutor', 'configuredOrchestrator', 'entries', 'hubMode',
    'orchestratorEfforts', 'orchestratorLabels', 'orchestratorProviders',
    'patchStatus', 'roleCounts', 'selectedModelId',
  ].sort(), 'Snapshot keys remain backward-compatible');
});

test('Route visualizer: 25 | 100 | ∞ pills, persistence via onLimitChange/localStorage, scroll CSS and Clear', async () => {
  const document = parse('<html><body><div id="host"></div></body></html>');
  document.defaultView = null;
  const container = document.querySelector('#host');
  const calls = [];
  let entries = Array.from({ length: 120 }, (_, i) => ({
    id: 'r' + i, ts: 1700000000000 + i, role: 'direct', requestedRaw: 'MODEL_PLACEHOLDER_M' + (600 + i),
    displayName: 'Model ' + i, targetType: 'native', status: 'ok', httpStatus: 200, latencyMs: 10,
  }));
  const bridge = {
    async getRouteTelemetry(limit) { calls.push(['get', limit]); return { entries: entries.slice(), roleCounts: {} }; },
    async clearRouteTelemetry() { calls.push(['clear']); entries = []; return { entries: [] }; },
  };
  const savedLimits = [];
  const storeMap = new Map();
  globalThis.localStorage = { getItem: k => storeMap.get(k) || null, setItem: (k, v) => storeMap.set(k, String(v)) };
  try {
    const handle = AgavaRouteVisualizer.mount(container, {
      bridge, language: 'en', initialLimit: 25,
      onLimitChange: lim => savedLimits.push(lim),
    });
    await settle();
    const limitBtns = container.querySelectorAll('.rv-limit-btn');
    assert.equal(limitBtns.length, 3, 'Exactly 3 limit pills (25, 100, ∞)');
    assert.equal(limitBtns[0].getAttribute('data-limit'), '25');
    assert.equal(limitBtns[1].getAttribute('data-limit'), '100');
    assert.equal(limitBtns[2].getAttribute('data-limit'), 'all');
    assert.equal(container.querySelectorAll('.rv-hop').length, 25, 'Shows 25 hops at default limit');

    await (async () => { limitBtns[1].dispatchEvent({ type: 'click' }); await settle(); })();
    assert.equal(handle.getLimit(), 100);
    assert.equal(savedLimits[savedLimits.length - 1], 100);
    assert.equal(storeMap.get('agava-route-limit'), '100');
    assert.equal(container.querySelectorAll('.rv-hop').length, 100, 'Shows 100 hops after clicking 100');

    await (async () => { limitBtns[2].dispatchEvent({ type: 'click' }); await settle(); })();
    assert.equal(handle.getLimit(), 'all');
    assert.equal(savedLimits[savedLimits.length - 1], 'all');
    assert.equal(container.querySelectorAll('.rv-hop').length, 120, '∞ shows all hops');

    assert.ok(container.querySelector('.rv-clear'), 'Clear button present');
    container.querySelector('.rv-clear').dispatchEvent({ type: 'click' });
    await settle();
    assert.equal(container.querySelectorAll('.rv-hop').length, 0, 'Clear empties hop list');
    assert.equal(container.querySelector('.rv-hops-count').textContent, '0', 'Counter resets to 0');

    handle.destroy();
    const css = fs.readFileSync(path.join(ROOT, 'src/core/ui/route-visualizer.css'), 'utf8');
    assert.ok(/\.rv-hops\s*\{[^}]*overflow-y:\s*auto/s.test(css), '.rv-hops has vertical scroll CSS');
  } finally {
    delete globalThis.localStorage;
  }
});

test('Fix 5 & Visual tab: embedded UI has 8 sidebar tabs, Visual settings work, Orchestrator keeps 2 switches, Chat metrics Open/Clear work', async () => {
  const uiDir = path.join(ROOT, 'src/core/ui');
  const document = parse(fs.readFileSync(path.join(uiDir, 'index.html'), 'utf8'));
  const navButtons = Array.from(document.querySelectorAll('.nav'));
  assert.equal(navButtons.length, 8, '8 sidebar nav buttons in embedded UI');
  const pages = navButtons.map(b => b.getAttribute('data-page'));
  assert.ok(pages.includes('visual'), 'visual tab present in sidebar');
  assert.equal(pages[pages.indexOf('visual') + 1], 'status', 'visual sits immediately before Status & logs');

  // Orchestrator advanced block only has executor-slot and strip-reasoning.
  const advBody = document.querySelector('#orchestrator-advanced .orch-advanced-body');
  assert.ok(advBody, 'orchestrator-advanced body exists');
  assert.equal(advBody.querySelector('#orchestrator-enabled'), null);
  assert.equal(advBody.querySelector('#orchestrator-route-log'), null);
  assert.equal(advBody.querySelector('#orchestrator-inject-roles'), null);
  assert.equal(advBody.querySelector('#orchestrator-hub-patch-enabled'), null);
  assert.equal(advBody.querySelector('#ui-hide-upgrade-banner'), null);
  assert.ok(advBody.querySelector('#orchestrator-executor-slot') && advBody.querySelector('#orchestrator-strip-reasoning'));

  // Visual page controls
  const vp = document.querySelector('#visual-page');
  assert.ok(vp.querySelector('#ui-hide-upgrade-banner') && vp.querySelector('#ui-hide-claude-quota') && vp.querySelector('#orchestrator-hub-patch-enabled') && vp.querySelector('#ui-show-chat-google-limits'));

  // Status page Chat metrics panel sits immediately below Logging panel and has red danger Clear button.
  const cmPanel = document.querySelector('#chat-metrics-panel');
  assert.ok(cmPanel, 'Chat metrics panel present in Status & logs');
  assert.equal(cmPanel.parentElement.id, 'status-page');
  assert.ok(cmPanel.querySelector('#open-chat-metrics') && cmPanel.querySelector('#clear-chat-metrics'));
  assert.ok(cmPanel.querySelector('#clear-chat-metrics').className.split(/\s+/).includes('danger'), 'Clear chat metrics button has danger class');

  // Live renderer smoke for Visual + Chat metrics via desktop-dom load.
  const { EventEmitter } = require('node:events');
  const calls = [];
  const savedUi = { hideUpgradeBanner: false, hideClaudeQuota: false, showChatGoogleLimits: true, routeHistoryLimit: 25 };
  const bridge = {
    initial: async () => ({
      embedded: true, version: '3.0.0', runtimeVersion: '3.0.0',
      profiles: [], settings: {}, orchestrator: { hubPatchEnabled: true, orchestratorModelId: 'gemini-4-neon', stripReasoningContent: true },
      uiSettings: { ...savedUi }, language: 'en', hotkey: { hotkey: 'F8', allowedHotkeys: ['F8'] },
    }),
    getUiSettings: async () => ({ ...savedUi }),
    saveUiSettings: async patch => { calls.push(['saveUiSettings', patch]); Object.assign(savedUi, patch); return { ...savedUi }; },
    getOrchestrator: async () => ({ hubPatchEnabled: true }),
    saveOrchestrator: async input => { calls.push(['saveOrchestrator', input]); return input; },
    getRouteTelemetry: async limit => { calls.push(['getRouteTelemetry', limit]); return { entries: [] }; },
    clearRouteTelemetry: async () => ({ entries: [] }),
    status: async () => ({ runtimeVersion: '3.0.0', logsDirectory: '/tmp/logs', logsSize: 2048, chatMetricsDirectory: '/tmp/chat-stats', chatMetricsCount: 3, chatMetricsSize: 4096 }),
    getDebugStatus: async () => ({ runtimeVersion: '3.0.0', logsDirectory: '/tmp/logs', logsSize: 2048, chatMetricsDirectory: '/tmp/chat-stats', chatMetricsCount: 3, chatMetricsSize: 4096 }),
    getHotkey: async () => ({ hotkey: 'F8' }),
    openFolder: async key => { calls.push(['openFolder', key]); return ''; },
    clearChatMetrics: async () => { calls.push(['clearChatMetrics']); return { chatMetricsCount: 0, chatMetricsSize: 0, chatMetricsDirectory: '/tmp/chat-stats' }; },
    onRuntimeEvent: () => () => {},
    onOverlayState: () => () => {},
  };
  // Re-use desktop.test.cjs loader pattern directly.
  const vmCtx = (() => {
    const events = new EventEmitter();
    const window = { document, bridge, confirm: () => true, addEventListener: (n, f) => events.on(n, f), requestAnimationFrame: fn => setImmediate(fn), cancelAnimationFrame: () => {} };
    const context = vm.createContext({ window, document, console, URL, Intl, Date, Map, Set, RangeError, Number, JSON, Object, Array, String, setTimeout, clearTimeout, setInterval, clearInterval,
      requestAnimationFrame: window.requestAnimationFrame, cancelAnimationFrame: window.cancelAnimationFrame, navigator: { clipboard: { writeText: async () => {} } } });
    for (const name of ['ui-helpers.js', 'i18n.js', 'custom-select.js', 'route-visualizer.js', 'model-icons.cjs']) {
      const fp = path.join(uiDir, name);
      if (fs.existsSync(fp) && name !== 'model-icons.cjs') vm.runInContext(fs.readFileSync(fp, 'utf8'), context, { filename: name });
    }
    window.BridgeUI = context.BridgeUI; window.BridgeI18n = context.BridgeI18n;
    window.AgavaCustomSelect = context.AgavaCustomSelect;
    vm.runInContext(fs.readFileSync(path.join(uiDir, 'renderer.js'), 'utf8'), context, { filename: 'renderer.js' });
    return { window, events };
  })();
  await settle();
  document.querySelector('[data-page="visual"]').dispatchEvent({ type: 'click', bubbles: true });
  await settle();
  assert.equal(document.querySelector('#visual-page').hidden, false, 'Visual page opens');

  await (async () => {
    const el = document.querySelector('#ui-hide-claude-quota');
    el.checked = true;
    el.dispatchEvent({ type: 'change', bubbles: true });
    await settle();
  })();
  assert.ok(calls.some(c => c[0] === 'saveUiSettings' && c[1] && c[1].hideClaudeQuota === true), 'Toggling Hide Claude & GPT limits persists via saveUiSettings');

  await (async () => {
    const el = document.querySelector('#ui-show-chat-google-limits');
    assert.equal(el.checked, true, 'Show Google limits in chat checkbox initially checked (default true)');
    el.checked = false;
    el.dispatchEvent({ type: 'change', bubbles: true });
    await settle();
  })();
  assert.ok(calls.some(c => c[0] === 'saveUiSettings' && c[1] && c[1].showChatGoogleLimits === false), 'Toggling Show Google limits in chat OFF persists false via saveUiSettings');

  document.querySelector('[data-page="status"]').dispatchEvent({ type: 'click', bubbles: true });
  await settle();
  assert.equal(document.querySelector('#status-chat-metrics-count').textContent, '3', 'Chat metrics count rendered from status');
  await (async () => { document.querySelector('#open-chat-metrics').dispatchEvent({ type: 'click', bubbles: true }); await settle(); })();
  assert.ok(calls.some(c => c[0] === 'openFolder' && c[1] === 'chat-stats'), 'Open chat metrics calls openFolder(chat-stats)');
  await (async () => { document.querySelector('#clear-chat-metrics').dispatchEvent({ type: 'click', bubbles: true }); await settle(); })();
  assert.ok(calls.some(c => c[0] === 'clearChatMetrics'), 'Clear chat metrics calls clearChatMetrics');
  assert.equal(document.querySelector('#status-chat-metrics-count').textContent, '0', 'Count resets to 0 after clear');
  assert.equal(document.querySelector('#status-chat-metrics-size').textContent, '0 B', 'Size resets to 0 B after clear');
});

test('v3.1.0 Fixes 1-5: independent role filtering, clean names + collision suffix, fixed height, flex layout, external trigger display', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/core/patches/model-menu-runtime.js'), 'utf8');
  const factory = vm.runInNewContext(`(${src})`, { console, setTimeout, clearTimeout, setInterval, clearInterval, globalThis: {} });
  const hub = factory({ I: makeReactStub() });

  // Fix 1: Gemini Carbon hidden in In menu (enabledInSelector: false) but allowed in Orchestrator.
  const stateRef = {
    ok: true,
    language: 'en',
    showProviderInModelNames: false,
    nativeCatalogModels: [
      { id: 'gemini-4-neon', label: 'Gemini Neon', thinkingLevels: ['low', 'medium', 'high'] },
      { id: 'gemini-4-carbon', label: 'Gemini Carbon', thinkingLevels: ['low', 'medium', 'high'] },
      { id: 'gemini-4-helium', label: 'Gemini Helium', thinkingLevels: ['low', 'medium', 'high'] },
    ],
    nativeModels: {
      'gemini-4-carbon': { enabledInSelector: false, allowAsOrchestrator: true, allowAsExecutor: true },
      'gemini-4-helium': { enabledInSelector: true, allowAsOrchestrator: false, allowAsExecutor: true },
    },
    customModels: [
      { id: 'kimi-1', slug: 'bridge-kimi-1', label: 'Kimi K3.2 Flash', model: 'kimi-k3.2', profileName: 'ProviderA', allowAsOrchestrator: true, allowAsExecutor: true, enabledInSelector: true },
      { id: 'kimi-2', slug: 'bridge-kimi-2', label: 'Kimi K3.2 Flash', model: 'kimi-k3.2', profileName: 'ProviderB', allowAsOrchestrator: true, allowAsExecutor: true, enabledInSelector: true },
      { id: 'ds-1', slug: 'bridge-ds-1', label: 'DeepSeek V4.1 Flash Free', model: 'deepseek-v4.1', profileName: 'TokenRouter', allowAsOrchestrator: true, allowAsExecutor: true, enabledInSelector: true },
    ],
    orchestrator: {
      enabled: true,
      orchestratorModelId: 'bridge-ds-1',
      orchestratorEffort: 'high',
      executorModelId: 'bridge-kimi-1',
      executorEffort: 'medium',
    },
    hubMode: 'orchestrator',
  };
  hub._setStateForTest(stateRef);

  // Verify enrichModelOptions keeps Carbon available for roles even if missing from filtered raw options.
  const rawOpts = [
    { modelId: 'gemini-4-neon-high', label: 'Gemini Neon (High)', value: 101 },
    { modelId: 'gemini-4-helium-high', label: 'Gemini Helium (High)', value: 102 },
  ];
  const enriched = typeof hub.enrichModelOptions === 'function' ? hub.enrichModelOptions(rawOpts) : rawOpts;
  assert.ok(enriched.some(o => /carbon/i.test(String(o.modelId || o.label || ''))), 'Hidden-in-menu Gemini Carbon synthesized for roles');

  // Fix 2: Clean names by default, smart collision suffix ONLY for identical names across providers, (Provider) when ON.
  const dsLabel = hub.formatCustomDisplayName(stateRef.customModels[2]);
  assert.equal(dsLabel, 'DeepSeek V4.1 Flash Free', 'No provider suffix when showProviderInModelNames=false and unique');
  const k1Parts = hub.formatCustomDisplayParts ? hub.formatCustomDisplayParts(stateRef.customModels[0]) : { name: hub.formatCustomDisplayName(stateRef.customModels[0]), badge: '' };
  const k2Parts = hub.formatCustomDisplayParts ? hub.formatCustomDisplayParts(stateRef.customModels[1]) : { name: hub.formatCustomDisplayName(stateRef.customModels[1]), badge: '' };
  if (hub.formatCustomDisplayParts) {
    assert.ok(k1Parts.badge && k2Parts.badge && k1Parts.badge !== k2Parts.badge, 'Collision disambiguates duplicate names from different providers');
  }
  hub._setStateForTest({ ...stateRef, showProviderInModelNames: true });
  const dsLabelWithProv = hub.formatCustomDisplayName(stateRef.customModels[2]);
  assert.ok(dsLabelWithProv.includes('TokenRouter'), 'Provider shown when showProviderInModelNames=true: ' + dsLabelWithProv);

  // Fix 3: Fixed height uses max of Orchestrator vs Executor tabs.
  if (typeof hub.computeRoleListHeightPx === 'function') {
    const h = hub.computeRoleListHeightPx({ orchItemsCount: 2, execItemsCount: 6, orchSections: 1, execSections: 2 });
    const hSwap = hub.computeRoleListHeightPx({ orchItemsCount: 6, execItemsCount: 2, orchSections: 2, execSections: 1 });
    assert.equal(h, hSwap, 'computeRoleListHeightPx returns identical height for both tabs');
  }

  // Fix 4: Strict flex layout styles present in model-menu-runtime.js.
  assert.ok(src.includes("flex: '1 1 0%'") || src.includes('flex:"1 1 0%"') || src.includes("flex: '1 1 0%'"), 'Left label flex: 1 1 0%');
  assert.ok(src.includes('minWidth: 0'), 'minWidth: 0 on flex label');
  assert.ok(src.includes("textOverflow: 'ellipsis'"), 'ellipsis truncation');
  assert.ok(src.includes('flexShrink: 0'), 'right effort/chevron non-shrinking');

  // Fix 5: resolveTriggerDisplay returns external Orchestrator model + effort instead of Gemini Neon.
  hub._setStateForTest({ ...stateRef, showProviderInModelNames: false });
  assert.equal(typeof hub.resolveTriggerDisplay, 'function', 'resolveTriggerDisplay exported on AgavaHub');
  const trig = hub.resolveTriggerDisplay({ isOrchestrator: true, label: 'Orchestrator', plannerLabel: 'Gemini Neon High' });
  assert.equal(trig.label, 'Orchestrator', 'Trigger label stays Orchestrator');
  assert.ok(trig.plannerLabel && trig.plannerLabel.includes('DeepSeek V4.1 Flash Free'), 'Trigger shows external Orchestrator name: ' + trig.plannerLabel);
  assert.ok(trig.plannerLabel.includes('High'), 'Trigger shows Orchestrator effort: ' + trig.plannerLabel);
  assert.equal(/Gemini Neon/i.test(trig.plannerLabel), false, 'Trigger must not show stock Gemini Neon when external Orchestrator is selected');

  // Google Web Orchestrator trigger display.
  hub._setStateForTest({
    ...stateRef,
    customModels: [
      { id: 'gemini-web-gemini-neon', slug: 'bridge-gemini-web-gemini-neon', source: 'gemini-web', label: 'Gemini Neon (Web)', model: 'gemini-web-gemini-neon', profileName: 'Google Web', allowAsOrchestrator: true, allowAsExecutor: true, enabledInSelector: true },
    ],
    orchestrator: { enabled: true, orchestratorModelId: 'bridge-gemini-web-gemini-neon', orchestratorEffort: 'high', executorModelId: 'bridge-kimi-1' },
  });
  const webTrig = hub.resolveTriggerDisplay({ isOrchestrator: true, label: 'Orchestrator', plannerLabel: 'Gemini Neon Medium' });
  assert.ok(webTrig.plannerLabel && webTrig.plannerLabel.includes('Gemini Neon (Web)') && webTrig.plannerLabel.includes('High'), 'Google Web trigger display: ' + webTrig.plannerLabel);
});
