'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const {
  resolveContextUsageSymbols,
  patchContextUsage,
  CONTEXT_USAGE_PATCH_MARKER,
} = require('../src/core/patches/context-usage-patch.cjs');
const {
  patchHubMainJsDetailed,
  installHubBundlePatcher,
  buildCacheKey,
  isAllowedHubOrigin,
  PATCHER_SOURCE_HASH,
  CACHE_FORMAT_VERSION,
} = require('../src/core/hub-bundle-patcher.cjs');
const {
  resolveExecutorOverride,
} = require('../src/core/orchestrator.cjs');

function makeMinimalBundle(ids = {}) {
  const n = {
    I: ids.I || 'I',
    ctx: ids.ctx || 'Ab',
    summaryComp: ids.summaryComp || 'a9d',
    quotaComp: ids.quotaComp || 'b9d',
    popoverFn: ids.popoverFn || 'Z8d',
    usageHook: ids.usageHook || 'X8d',
    selFn: ids.selFn || 'S8d',
    eqFn: ids.eqFn || 'T8d',
    getStore: ids.getStore || 'zJ',
    useSel: ids.useSel || 'Nl',
    fmtTokens: ids.fmtTokens || 'U8d',
    normScope: ids.normScope || 'YOc',
    quotaApi: ids.quotaApi || '$D',
    fmtWin: ids.fmtWin || 'YAa',
    bx: ids.bx || 'BX',
    enumJ: ids.enumJ || 'J',
    popComp: ids.popComp || 'AU',
    sumVar: ids.sumVar || 'b',
    pctVar: ids.pctVar || 'k',
    showQVar: ids.showQVar || 'a',
    qScopeVar: ids.qScopeVar || 'c',
    convParam: ids.convParam || 'a',
  };
  return `(function(){'use strict';` +
    `var ${n.I}=globalThis.React;var ${n.ctx}=(0,${n.I}.createContext)(null);` +
    `function ${n.fmtWin}(a){var b=VAa(a.window);return b?b.kind==="timed"?\`\${b.amount}\${b.unit} limit\`:b.kind==="daily"?"Daily limit":"Weekly limit":a.displayName}` +
    `var x={fn:function(q){return q.choice.case==="model"?z.modelOrAlias.choice.value:${n.enumJ}.Model.UNSPECIFIED},supportedMimeTypes:new Map()};` +
    `var ${n.bx}=()=>{var r=(0,${n.I}.useContext)(${n.ctx});if(!r)throw Error("Missing ModelSelectorProvider");return r};` +
    `function cPc({scope:a,upgrade:b}){var c=${n.normScope}(a),d=Ll();({data:a}=${n.quotaApi}.endpoints.getModelQuota.useQueryState(c));return ${n.I}.createElement("div",{"data-testid":"model-quota-panel"})}` +
    `function ${n.fmtTokens}(a){return a<1E3?String(a):a<1E6?\`\${(a/1E3).toFixed(1)}K\`:\`\${(a/1E6).toFixed(1)}M\`}` +
    `function ${n.usageHook}(${n.convParam}){${n.convParam}=${n.getStore}(${n.convParam});return ${n.useSel}(${n.convParam},{selector:${n.selFn},equalityFn:${n.eqFn}})}` +
    `function ${n.popoverFn}({conversationId:${n.convParam}}){var ${n.sumVar}=${n.usageHook}(${n.convParam}),${n.qScopeVar}=BE();${n.showQVar}=HX(${n.convParam});${n.qScopeVar}=${n.qScopeVar}?${n.showQVar}:void 0;${n.showQVar}=!0;var ${n.pctVar}=50;return ${n.I}.createElement(${n.popComp},{"data-testid":"context-usage-popover"},${n.I}.createElement(${n.summaryComp},{summary:${n.sumVar},percent:${n.pctVar}}),${n.showQVar}&&${n.I}.createElement(${n.quotaComp},{quotaScope:${n.qScopeVar}}))}` +
    `function ${n.summaryComp}({summary:a}){return ${n.I}.createElement("div",{"data-testid":"context-usage-panel"})}` +
    `function ${n.quotaComp}(){return null}` +
    `})();`;
}

function loadRuntime(deps = {}) {
  const src = fs.readFileSync(path.join(__dirname, '../src/core/patches/context-usage-runtime.js'), 'utf8');
  const factory = vm.runInNewContext(`(${src})`, {
    console,
    Date,
    Math,
    Number,
    String,
    Object,
    Array,
    JSON,
    RegExp,
    sessionStorage: deps._sessionStorage || null,
    document: deps._document || undefined,
    AgavaHub: deps._hub || undefined,
  });
  return factory(deps);
}

test('resolveContextUsageSymbols resolves default and mutated minified identifiers dynamically', () => {
  const base = makeMinimalBundle();
  const s1 = resolveContextUsageSymbols(base);
  assert.equal(s1.popoverFn, 'Z8d');
  assert.equal(s1.summaryComp, 'a9d');
  assert.equal(s1.quotaComp, 'b9d');
  assert.equal(s1.getConvStore, 'zJ');
  assert.equal(s1.useConvSelector, 'Nl');
  assert.equal(s1.formatTokens, 'U8d');
  assert.equal(s1.quotaApi, '$D');
  assert.equal(s1.normalizeQuotaScope, 'YOc');
  assert.equal(s1.formatQuotaWindow, 'YAa');

  const mutated = makeMinimalBundle({
    I: 'Rx_',
    ctx: 'Cx_',
    summaryComp: 'SumPanel_',
    quotaComp: 'QPanel_',
    popoverFn: 'PopFn_',
    usageHook: 'UseHook_',
    getStore: 'GetSt_',
    useSel: 'UseSl_',
    fmtTokens: 'FmtTok_',
    normScope: 'NormSc_',
    quotaApi: 'QApi_',
    fmtWin: 'FmtWin_',
    bx: 'UseMS_',
    enumJ: 'MEnum_',
    popComp: 'WrapPop_',
    sumVar: 'sm_',
    pctVar: 'pc_',
    showQVar: 'sq_',
    qScopeVar: 'qs_',
    convParam: 'cid_',
  });
  const s2 = resolveContextUsageSymbols(mutated);
  assert.equal(s2.I, 'Rx_');
  assert.equal(s2.popoverFn, 'PopFn_');
  assert.equal(s2.summaryComp, 'SumPanel_');
  assert.equal(s2.quotaComp, 'QPanel_');
  assert.equal(s2.getConvStore, 'GetSt_');
  assert.equal(s2.useConvSelector, 'UseSl_');
  assert.equal(s2.formatTokens, 'FmtTok_');
  assert.equal(s2.quotaApi, 'QApi_');
  assert.equal(s2.normalizeQuotaScope, 'NormSc_');
  assert.equal(s2.formatQuotaWindow, 'FmtWin_');
  assert.equal(s2.useModelSelector, 'UseMS_');
  assert.equal(s2.modelEnum, 'MEnum_');

  const patched = patchContextUsage(mutated);
  assert.ok(patched.includes(CONTEXT_USAGE_PATCH_MARKER));
  assert.ok(patched.includes('var __agavaConvId=cid_'));
  assert.ok(patched.includes('AgavaContextUsage.renderPopoverContent'));
  assert.doesNotThrow(() => new vm.Script(patched));
  // Idempotent on second run.
  assert.equal(patchContextUsage(patched), patched);
});

test('patchHubMainJsDetailed runs menu and contextUsage independently with fail-safe fallback', () => {
  const ctxOnlyBundle = makeMinimalBundle();
  const res = patchHubMainJsDetailed(ctxOnlyBundle);
  assert.equal(res.patchStatus.menu, 'fallback');
  assert.equal(res.patchStatus.contextUsage, 'active');
  assert.ok(res.code.includes(CONTEXT_USAGE_PATCH_MARKER));
  assert.doesNotThrow(() => new vm.Script(res.code));

  const broken = '(function(){"use strict";var x=1;})();';
  const resBroken = patchHubMainJsDetailed(broken);
  assert.equal(resBroken.patchStatus.menu, 'fallback');
  assert.equal(resBroken.patchStatus.contextUsage, 'fallback');
  assert.equal(resBroken.code, broken);
});

test('context-usage runtime analyzes per-model tokens and Orchestrator/Executor split accurately', () => {
  const rt = loadRuntime({
    modelEnum: { Model: { UNSPECIFIED: 0, PLACEHOLDER_M537: 1537, PLACEHOLDER_M525: 1525, PLACEHOLDER_M400: 1400 } },
    _hub: {
      _getState: () => ({
        language: 'ru',
        hubMode: 'orchestrator',
        customModels: [{ id: 'abc', slug: 'bridge-abc', label: 'My Kimi', slot: 400, contextWindow: 1000000 }],
      }),
    },
  });
  const opts = [
    { value: 1537, modelId: 'gemini-4-neon-high', label: 'Gemini Neon (High)', contextWindow: 512000 },
    { value: 1525, modelId: 'gemini-4-hydrogen-high', label: 'Gemini Hydrogen (High)', contextWindow: 512000 },
  ];
  const convState = {
    trajectorySlice: {
      generatorMetadatasInSlice: [
        {
          plannerConfig: { planModel: 1537, planExecuteConfig: { executionModel: 1400 } },
          metadata: { case: 'chatModel', value: { model: 1537, usage: { inputTokens: 12000, cacheReadTokens: 3000, outputTokens: 1500, model: 1537 } } },
        },
        {
          plannerConfig: { planModel: 1537, planExecuteConfig: { executionModel: 1400 } },
          metadata: { case: 'chatModel', value: { model: 1400, usage: { inputTokens: 25000, outputTokens: 4000, model: 1400 } } },
        },
      ],
    },
  };
  const a = rt._analyzeTrajectory(convState, opts, [{ id: 'abc', slug: 'bridge-abc', label: 'My Kimi', slot: 400, contextWindow: 1000000 }], { hubMode: 'orchestrator' });
  assert.equal(a.isOrchestratorChat, true);
  assert.equal(a.totalGeminiTurns, 1);
  assert.equal(a.models.length, 2);
  // Latest used model is first (My Kimi).
  assert.equal(a.models[0].label, 'My Kimi');
  assert.equal(a.models[0].inputTokens, 25000);
  assert.equal(a.models[0].outputTokens, 4000);
  assert.equal(a.models[0].totalTokens, 29000);
  assert.equal(a.models[1].label, 'Gemini Neon');
  assert.equal(a.models[1].inputTokens, 15000);
  assert.equal(a.models[1].outputTokens, 1500);
  assert.equal(a.orchestratorContext.usedTokens, 15000);
  assert.equal(a.executorContext.usedTokens, 25000);
});

test('Gemini used-in-chat delta row is completely removed from context-usage runtime and View Usage renders cleanly', () => {
  const rtSrc = fs.readFileSync(path.join(__dirname, '../src/core/patches/context-usage-runtime.js'), 'utf8');
  assert.equal(rtSrc.includes('GeminiQuotaDeltaRow'), false);
  assert.equal(rtSrc.includes('updateGeminiQuotaDelta'), false);
  assert.equal(rtSrc.includes('Gemini used in chat'), false);
  assert.equal(rtSrc.includes('Расход Gemini в чате'), false);
  assert.equal(rtSrc.includes('agava-gemini-chat-quota'), false);

  const { ReactLib, render } = (() => {
    let currentHooks = [], idx = 0;
    const R = {
      createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children: children.flat(Infinity).filter(c => c !== null && c !== undefined) }, children: children.flat(Infinity).filter(c => c !== null && c !== undefined) }),
      useState: (init) => { const i = idx++; if (!(i in currentHooks)) currentHooks[i] = typeof init === 'function' ? init() : init; return [currentHooks[i], v => { currentHooks[i] = v; }]; },
      useEffect: () => {}, useRef: () => ({ current: null }), useMemo: f => f(),
      useSyncExternalStore: () => 'snap', Fragment: 'fragment',
    };
    return { ReactLib: R, render: fn => { currentHooks = []; idx = 0; return fn(); } };
  })();

  const hideState = { hideUpgradeBanner: true, uiSettings: { hideUpgradeBanner: true } };
  const rt = loadRuntime({
    I: ReactLib,
    _hub: { _getState: () => hideState, shouldHideUpgrade: () => true, subscribe: () => () => {}, getSnapshot: () => '1' },
    summaryComp: () => ReactLib.createElement('div', { 'data-testid': 'native-summary' }),
    quotaComp: () => ReactLib.createElement('div', { 'data-testid': 'native-quota' }),
    usageHook: () => ({ usedTokens: 10, maxTokens: 100 }),
    formatTokens: n => String(n),
  });
  rt._resetQuotaTracker();
  let receivedHideUpg = null;
  const node = render(() => rt.renderViewUsageContent({ upgrade: { planName: 'Google AI Pro' }, renderNative: (hideUpg) => { receivedHideUpg = hideUpg; return hideUpg ? null : ReactLib.createElement('div', { 'data-testid': 'upgrade-banner' }, 'Upgrade to AI Ultra'); } }));
  function invokeFns(n) {
    if (!n || typeof n !== 'object') return n;
    if (Array.isArray(n)) return n.map(invokeFns);
    if (typeof n.type === 'function') {
      const rendered = render(() => n.type({ ...(n.props || {}), children: n.children }));
      return invokeFns(rendered);
    }
    const ch = n.children || (n.props && n.props.children) || [];
    return { ...n, children: (Array.isArray(ch) ? ch : [ch]).map(invokeFns) };
  }
  const renderedTree = invokeFns(node);
  assert.equal(receivedHideUpg, true, 'renderNative must receive hideUpg=true when shouldHideUpgrade() is true');
  const json = JSON.stringify(renderedTree);
  assert.equal(json.includes('Upgrade to AI Ultra'), false, 'Upgrade to AI Ultra must be absent inside View Usage when hideUpgradeBanner is on');
  assert.equal(json.includes('Gemini used in chat'), false);
});

test('hub-bundle-patcher enforces activeHubPort scoping, Origin check, manual disable toggle, and source hash cache key', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-hub-iso-'));
  try {
    let registered = null;
    const fakeSession = {
      protocol: {
        isProtocolHandled: () => false,
        handle: (scheme, fn) => { registered = fn; },
        unhandle: () => { registered = null; },
      },
    };
    let netFetchCalls = [];
    let mainGetCalls = 0;
    let enabled = true;

    const handle = installHubBundlePatcher({
      session: fakeSession,
      net: { fetch: async (req) => { netFetchCalls.push(req.url); return new Response('passthrough-ok'); } },
      cacheDir: dir,
      routerPort: 41000,
      getActiveHubPort: () => 52000,
      isPatchEnabled: () => enabled,
      httpGet: async () => {
        mainGetCalls += 1;
        return { statusCode: 200, headers: {}, body: Buffer.from(makeMinimalBundle(), 'utf8') };
      },
    });
    assert.equal(handle.installed, true);

    // 1. Unrelated loopback dev server port MUST bypass patcher & passthroughLoopback completely.
    const devRes = await registered(new Request('http://127.0.0.1:3000/main.js'));
    assert.equal(await devRes.text(), 'passthrough-ok');
    assert.equal(mainGetCalls, 0);

    // 2. Router port MUST bypass.
    const rRes = await registered(new Request('http://127.0.0.1:41000/health'));
    assert.equal(await rRes.text(), 'passthrough-ok');

    // 3. Cross-origin request to /__agava_hub__/state MUST be rejected with 403.
    const badOriginReq = new Request('http://127.0.0.1:52000/__agava_hub__/state', {
      headers: { Origin: 'http://127.0.0.1:9999' },
    });
    const badOriginRes = await registered(badOriginReq);
    assert.equal(badOriginRes.status, 403);
    assert.equal(isAllowedHubOrigin(new Request('http://127.0.0.1:52000/__agava_hub__/state', { headers: { Origin: 'http://127.0.0.1:52000' } }), new URL('http://127.0.0.1:52000/__agava_hub__/state')), true);

    // 4. Active Hub LS port /main.js gets patched.
    const patchedRes = await registered(new Request('http://127.0.0.1:52000/main.js'));
    const patchedText = await patchedRes.text();
    assert.ok(patchedText.includes(CONTEXT_USAGE_PATCH_MARKER));
    assert.equal(handle.getPatchStatus().contextUsage, 'active');

    // 5. Cache key embeds PATCHER_SOURCE_HASH.
    const key = buildCacheKey('a'.repeat(64));
    assert.ok(key.includes(`-${CACHE_FORMAT_VERSION}-${PATCHER_SOURCE_HASH}`));
    assert.notEqual(buildCacheKey('a'.repeat(64), 'deadbeef0000'), key);

    // 6. Manual toggle OFF immediately serves original untouched main.js.
    enabled = false;
    const origRes = await registered(new Request('http://127.0.0.1:52000/main.js'));
    const origText = await origRes.text();
    assert.equal(origText.includes(CONTEXT_USAGE_PATCH_MARKER), false);
    assert.equal(handle.getPatchStatus().menu, 'disabled');
    assert.equal(handle.getPatchStatus().contextUsage, 'disabled');

    handle.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveExecutorOverride does NOT hijack direct gemini-4-hydrogen when Hub mode is unknown/direct', () => {
  const models = [{ id: 'k1', slot: 400, model: 'kimi', label: 'Kimi', enabled: true, allowAsExecutor: true }];
  const orch = { enabled: true, executorSlot: '', executorModelId: 'bridge-k1' };

  const dUnknown = resolveExecutorOverride('gemini-4-hydrogen-high', models, orch, { inOrchestratorMode: false });
  assert.equal(dUnknown.match, false);
  assert.equal(dUnknown.reason, 'not_orchestrator_mode');

  const dOrch = resolveExecutorOverride('gemini-4-hydrogen-high', models, orch, { inOrchestratorMode: true });
  assert.equal(dOrch.match, true);
  assert.equal(dOrch.model.id, 'k1');
});

test('context-usage runtime merges stepsInSlice.modelUsage + router usage and provides honest estimate fallback', () => {
  const rt = loadRuntime({
    modelEnum: { Model: { UNSPECIFIED: 0, PLACEHOLDER_M532: 1532 } },
    _hub: {
      _getState: () => ({
        language: 'ru',
        hubMode: 'direct',
        selectedModelId: 'gemini-4-neon-high',
        nativeCatalogModels: [{ id: 'gemini-4-neon', label: 'Gemini Neon', contextWindow: 512000, enumSlots: ['MODEL_PLACEHOLDER_M532'] }],
        customModels: [],
      }),
    },
  });

  const convState = {
    trajectorySlice: {
      generatorMetadatasInSlice: [
        { metadata: { case: 'chatModel', value: { model: 1532, usage: { messageId: 'm1', inputTokens: 10000, outputTokens: 1000, model: 1532 } } } },
      ],
      stepsInSlice: [
        { metadata: { modelUsage: { messageId: 'm1', inputTokens: 10000, outputTokens: 1000, model: 1532 } } },
        { metadata: { modelUsage: { messageId: 'm2', inputTokens: 12000, outputTokens: 500, model: 1532 } } },
      ],
    },
  };
  const a1 = rt._analyzeTrajectory(convState, [], [], { nativeCatalogModels: [{ id: 'gemini-4-neon', label: 'Gemini Neon', contextWindow: 512000, enumSlots: ['MODEL_PLACEHOLDER_M532'] }] }, []);
  assert.equal(a1.models.length, 1);
  assert.equal(a1.models[0].inputTokens, 22000);
  assert.equal(a1.models[0].outputTokens, 1500);
  assert.equal(a1.models[0].totalTokens, 23500);

  const a2 = rt._analyzeTrajectory(convState, [], [], { hubMode: 'direct', nativeCatalogModels: [{ id: 'gemini-4-neon', label: 'Gemini Neon', contextWindow: 512000, enumSlots: ['MODEL_PLACEHOLDER_M532'] }] }, [
    { key: 'custom:ds', label: 'DeepSeek', inputTokens: 8000, outputTokens: 1200, cachedTokens: 2000, totalTokens: 9200, lastContextUsed: 8000, contextWindow: 256000, role: 'direct', isGemini: false, turns: 1 },
  ]);
  assert.equal(a2.models.length, 2);
  assert.ok(a2.models.some(m => m.label === 'DeepSeek' && m.cachedTokens === 2000));

  const a3 = rt._analyzeTrajectory({ trajectorySlice: { generatorMetadatasInSlice: [], stepsInSlice: [] } }, [], [], { selectedModelId: 'gemini-4-neon-high' }, [], { usedTokens: 96500, maxTokens: 256000 });
  assert.equal(a3.models.length, 1);
  assert.equal(a3.models[0].isEstimate, true);
  assert.equal(a3.models[0].lastContextUsed, 96500);
  assert.equal(a3.models[0].maxTokens, 256000);
});
