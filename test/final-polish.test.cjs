'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const modelIcons = require('../src/core/ui/model-icons.cjs');
const { ConfigStore, validateModel, validateGlobalSettings } = require('../src/core/config.cjs');
const {
  NATIVE_MODEL_CACHE_SCHEMA_VERSION,
  extractNativeModelsFromCatalog,
  loadNativeModelCache,
  saveNativeModelCache,
} = require('../src/core/native-models.cjs');
const { mergeCatalog } = require('../src/core/protocol.cjs');
const { patchModelMenu } = require('../src/core/patches/model-menu-patch.cjs');
const { patchContextUsage } = require('../src/core/patches/context-usage-patch.cjs');
const { normalizeInstallRoot, installRootPrefixes, stopAntigravity, isAsarUnlocked } = require('../src/core/antigravity-control.cjs');

function makeHookReact() {
  const stateSlots = [];
  let cursor = 0;
  const ReactLib = {
    Fragment: 'Fragment',
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false) };
    },
    useState(initial) {
      const idx = cursor++;
      if (!(idx in stateSlots)) stateSlots[idx] = typeof initial === 'function' ? initial() : initial;
      const setState = next => { stateSlots[idx] = typeof next === 'function' ? next(stateSlots[idx]) : next; };
      return [stateSlots[idx], setState];
    },
    useRef(initial) {
      const idx = cursor++;
      if (!(idx in stateSlots)) stateSlots[idx] = { current: initial };
      return stateSlots[idx];
    },
    useEffect(fn) {
      cursor++;
      const cleanup = fn();
      if (typeof cleanup === 'function') cleanup();
    },
    useSyncExternalStore() { cursor++; },
    useContext() { cursor++; return null; },
  };
  return {
    ReactLib,
    render(Component, props) {
      cursor = 0;
      return Component(props);
    },
    reset() {
      stateSlots.length = 0;
      cursor = 0;
    },
  };
}

function walkTree(node, visit, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const c of node) walkTree(c, visit, out);
    return out;
  }
  if (node.props) visit(node, out);
  if (node.children) for (const c of node.children) walkTree(c, visit, out);
  return out;
}

function findAllByTestId(root, testId) {
  return walkTree(root, (el, out) => {
    if (el.props && el.props['data-testid'] === testId) out.push(el);
  }, []);
}

function findAllByType(root, type) {
  return walkTree(root, (el, out) => {
    if (el.type === type) out.push(el);
  }, []);
}

test('model-icons module exposes CSP-safe presets, auto-detection, and createSvg without innerHTML', () => {
  const expectedIds = ['auto', 'deepseek', 'kimi', 'qwen', 'gpt', 'claude', 'gemini', 'grok', 'glm', 'default'];
  for (const id of expectedIds) {
    assert.ok(modelIcons.ICON_PRESETS[id], `Missing preset ${id}`);
    assert.ok(modelIcons.ICON_IDS.includes(id));
  }
  assert.equal(modelIcons.detectIcon('deepseek/deepseek-v4'), 'deepseek');
  assert.equal(modelIcons.detectIcon('kimi-k3.2-flash'), 'kimi');
  assert.equal(modelIcons.detectIcon('qwen-max-latest'), 'qwen');
  assert.equal(modelIcons.detectIcon('gpt-5.4'), 'gpt');
  assert.equal(modelIcons.detectIcon('claude-sonnet-5-5'), 'claude');
  assert.equal(modelIcons.detectIcon('gemini-4-neon'), 'gemini');
  assert.equal(modelIcons.detectIcon('grok-4'), 'grok');
  assert.equal(modelIcons.detectIcon('glm-4.6'), 'glm');
  assert.equal(modelIcons.detectIcon('custom-unknown-xyz'), 'default');
  assert.equal(modelIcons.resolveIconId('qwen', 'deepseek'), 'qwen');
  assert.equal(modelIcons.resolveIconId('auto', 'deepseek'), 'deepseek');

  const created = [];
  const mockDoc = {
    createElementNS(ns, tag) {
      const el = {
        ns, tagName: tag, attrs: {}, children: [],
        setAttribute(k, v) { this.attrs[k] = String(v); },
        appendChild(c) { this.children.push(c); return c; },
      };
      created.push(el);
      return el;
    },
  };
  const svg = modelIcons.createSvg('claude', { size: 16, documentRef: mockDoc, className: 'ico' });
  assert.equal(svg.tagName, 'svg');
  assert.equal(svg.attrs.width, '16');
  assert.equal(svg.attrs.height, '16');
  assert.ok(svg.children.length >= 1);

  const miSrc = fs.readFileSync(path.join(__dirname, '../src/core/ui/model-icons.cjs'), 'utf8');
  const rtSrc = fs.readFileSync(path.join(__dirname, '../src/core/patches/model-menu-runtime.js'), 'utf8');
  assert.equal(/\binnerHTML\s*=/.test(miSrc), false);
  assert.equal(/\binnerHTML\s*=/.test(rtSrc), false);
  assert.equal(/https?:\/\/(?!www\.w3\.org)/.test(rtSrc), false, 'No external CDN URLs in model-menu-runtime');
  assert.equal(rtSrc.includes('trigger' + 'Token'), false);
});

test('config icon field and UI global toggles have backward-compatible defaults and validation', t => {
  assert.equal(validateModel({ model: 'm1' }, undefined, 401).icon, 'auto');
  assert.equal(validateModel({ model: 'm1', icon: 'qwen' }, undefined, 401).icon, 'qwen');
  assert.equal(validateGlobalSettings({}).hideUpgradeBanner, false);
  assert.equal(validateGlobalSettings({}).showUsageInChatCorner, true);
  assert.equal(validateGlobalSettings({}).showChatGoogleLimits, true);
  assert.equal(validateGlobalSettings({ showChatGoogleLimits: false }).showChatGoogleLimits, false);
  assert.throws(() => validateGlobalSettings({ hideUpgradeBanner: 'yes' }), /boolean/i);
  assert.throws(() => validateGlobalSettings({ showChatGoogleLimits: 'yes' }), /boolean/i);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-cfg-icon-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new ConfigStore({ isEncryptionAvailable: () => true, encryptString: s => Buffer.from(s), decryptString: b => Buffer.from(b).toString() }, dir);
  const profiles = store.save({
    name: 'P1', baseUrl: 'https://example.test/v1', apiMode: 'chat', icon: 'deepseek',
    models: [{ model: 'm1', label: 'M1' }, { model: 'm2', label: 'M2', icon: 'kimi' }],
  });
  const saved = profiles[profiles.length - 1];
  assert.equal(saved.icon, 'deepseek');
  assert.equal(saved.models[0].icon, 'auto');
  assert.equal(saved.models[1].icon, 'kimi');
  const resolved = store.resolvedModels().filter(m => m.profileId === saved.id);
  assert.equal(resolved.find(m => m.id === saved.models[0].id).icon, 'deepseek');
  assert.equal(resolved.find(m => m.id === saved.models[1].id).icon, 'kimi');

  const gs = store.saveGlobalSettings({ ...store.readGlobalSettings(), hideUpgradeBanner: true, showUsageInChatCorner: false, showChatGoogleLimits: false });
  assert.equal(gs.hideUpgradeBanner, true);
  assert.equal(gs.showUsageInChatCorner, false);
  assert.equal(gs.showChatGoogleLimits, false);
  assert.equal(store.readGlobalSettings().showChatGoogleLimits, false, 'showChatGoogleLimits=false persists in config.json');
});

test('native-models extracts only active visible chat models from clientModelConfigs and drops polluted v1 cache', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-nm-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cacheFile = path.join(dir, 'native-cache.json');
  saveNativeModelCache(cacheFile, { models: [{ id: 'gemini-3-flash', label: 'Gemini 3 Flash' }] });
  assert.ok(loadNativeModelCache(cacheFile));

  fs.writeFileSync(cacheFile, JSON.stringify({ schemaVersion: NATIVE_MODEL_CACHE_SCHEMA_VERSION - 1, models: [{ id: 'gemini-3-flash', label: 'Gemini 3 Flash' }] }));
  assert.equal(loadNativeModelCache(cacheFile), null, 'Old cache schema must be rejected');

  const catalog = {
    models: {
      'gemini-4-neon-high': { model: 'MODEL_PLACEHOLDER_M531', modelId: 'gemini-4-neon-high', displayName: 'Gemini Neon (High)', maxTokens: 512000, supportsThinking: true },
      'gemini-4-carbon': { model: 'MODEL_PLACEHOLDER_M532', modelId: 'gemini-4-carbon', displayName: 'Gemini Carbon', maxTokens: 512000 },
      'gemini-4-helium': { model: 'MODEL_PLACEHOLDER_M533', modelId: 'gemini-4-helium', displayName: 'Gemini Helium', maxTokens: 512000 },
      'gemini-4-hydrogen': { model: 'MODEL_PLACEHOLDER_M534', modelId: 'gemini-4-hydrogen', displayName: 'Gemini Hydrogen', maxTokens: 1048576 },
      'claude-opus-5-5': { model: 'MODEL_PLACEHOLDER_M535', modelId: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', maxTokens: 256000 },
      'claude-sonnet-5-5': { model: 'MODEL_PLACEHOLDER_M536', modelId: 'claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5', maxTokens: 256000 },
      'gemini-3-flash': { model: 'MODEL_PLACEHOLDER_M537', modelId: 'gemini-3-flash', displayName: 'Gemini 3 Flash', maxTokens: 256000 },
      'gemini-3.1-flash-image': { model: 'MODEL_PLACEHOLDER_M538', modelId: 'gemini-3.1-flash-image', displayName: 'Gemini 3.1 Flash Image', maxTokens: 128000, isImageModel: true },
      'gemini-3.5-flash-lite': { model: 'MODEL_PLACEHOLDER_M539', modelId: 'gemini-3.5-flash-lite', displayName: 'Gemini 3.5 Flash Lite', maxTokens: 128000 },
      'gemini-3.5-flash-lite-b': { model: 'MODEL_PLACEHOLDER_M540', modelId: 'gemini-3.5-flash-lite-b', displayName: 'Gemini 3.5 Flash Lite', maxTokens: 128000 },
      'gemini-argon': { model: 'MODEL_PLACEHOLDER_M541', modelId: 'gemini-argon', displayName: 'Gemini Argon', maxTokens: 512000 },
    },
    clientModelConfigs: [
      { label: 'Gemini Carbon', modelId: 'gemini-4-carbon', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' } },
      { label: 'Gemini Helium', modelId: 'gemini-4-helium', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M533' } },
      { label: 'Gemini Hydrogen', modelId: 'gemini-4-hydrogen', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M534' } },
      { label: 'Claude Opus 5.5', modelId: 'claude-opus-5-5', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M535' } },
      { label: 'Claude Sonnet 5.5', modelId: 'claude-sonnet-5-5', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M536' } },
      { label: 'Gemini 3 Flash', modelId: 'gemini-3-flash', hidden: true, modelOrAlias: { model: 'MODEL_PLACEHOLDER_M537' } },
      { label: 'Gemini 3.1 Flash Image', modelId: 'gemini-3.1-flash-image', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M538' } },
      { label: 'Gemini 3.5 Flash Lite', modelId: 'gemini-3.5-flash-lite', disabled: true, modelOrAlias: { model: 'MODEL_PLACEHOLDER_M539' } },
      { label: 'Gemini Argon', modelId: 'gemini-argon', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M541' } },
      { label: 'Custom Bridge', modelId: 'bridge-custom1', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M450' } },
    ],
    clientModelSorts: [
      { groups: [{ modelLabels: ['Gemini Carbon', 'Gemini Helium', 'Gemini Hydrogen', 'Claude Opus 5.5', 'Claude Sonnet 5.5', 'Gemini Argon'] }] },
    ],
  };
  const extracted = extractNativeModelsFromCatalog(catalog);
  const labels = extracted.map(m => m.label);
  const ids = extracted.map(m => m.id);
  assert.ok(labels.includes('Gemini Carbon'));
  assert.ok(labels.includes('Gemini Argon'), 'New chat model in active menu must be auto-discovered');
  assert.ok(labels.includes('Claude Opus 5.5'));
  assert.equal(labels.includes('Gemini 3 Flash'), false);
  assert.equal(labels.includes('Gemini 3.1 Flash Image'), false);
  assert.equal(labels.filter(l => /flash lite/i.test(l)).length, 0);
  assert.equal(ids.some(id => id.startsWith('bridge-')), false);
  assert.ok(ids.includes('gemini-4-carbon'));
  assert.ok(extracted.find(m => m.id === 'gemini-4-carbon').maxTokens >= 512000);
});

test('mergeCatalog applies Окно (O) / Окно (E) to actual selected role models (maxTokens + CASCADE_USE_EXPERIMENT_CHECKPOINTER + clientModelConfigs)', () => {
  const ckpt = JSON.stringify({ max_token_limit: '512000', max_output_tokens: '64000', token_threshold: '50000' });
  const catalog = {
    models: {
      'gemini-4-neon-high': { model: 'MODEL_PLACEHOLDER_M533', modelId: 'gemini-4-neon-high', displayName: 'Gemini Neon (High)', maxTokens: 512000, modelExperiments: { experiments: { CASCADE_USE_EXPERIMENT_CHECKPOINTER: { stringValue: ckpt } } } },
      'gemini-flash-worker-agy': { model: 'MODEL_PLACEHOLDER_M540', modelId: 'gemini-flash-worker-agy', displayName: 'Flash Worker', maxTokens: 512000 },
      'kimi-exec1': { model: 'MODEL_PLACEHOLDER_M412', modelId: 'kimi-exec1', displayName: 'Exec Model', maxTokens: 500000 },
    },
    clientModelConfigs: [
      { label: 'Gemini Neon', modelId: 'gemini-4-neon', maxTokens: 512000, modelOrAlias: { model: 'MODEL_PLACEHOLDER_M533' } },
      { label: 'Exec Model', modelId: 'kimi-exec1', maxTokens: 500000, modelOrAlias: { model: 'MODEL_PLACEHOLDER_M412' } },
    ],
  };
  const merged = mergeCatalog(catalog, [], {
    orchestrator: {
      orchestratorModelId: 'gemini-4-neon',
      orchestratorContextLimit: 256000,
      executorModelId: 'kimi-exec1',
      executorContextLimit: 200000,
    },
  });
  assert.equal(merged.models['gemini-4-neon-high'].maxTokens, 256000);
  assert.equal(JSON.parse(merged.models['gemini-4-neon-high'].modelExperiments.experiments.CASCADE_USE_EXPERIMENT_CHECKPOINTER.stringValue).max_token_limit, '256000');
  const neonCfg = merged.clientModelConfigs.find(c => c.modelId === 'gemini-4-neon');
  assert.equal(neonCfg.maxTokens, 256000);
  assert.equal(merged.models['kimi-exec1'].maxTokens, 200000);
  assert.equal(merged.clientModelConfigs.find(c => c.modelId === 'kimi-exec1').maxTokens, 200000);
});

test('mergeCatalog hides stock model with enabledInSelector=false from selector sorts while preserving clientModelConfigs for roles', () => {
  const catalog = {
    models: {
      neon: { model: 'MODEL_NEON', modelId: 'gemini-4-neon', displayName: 'Gemini Neon' },
      helium: { model: 'MODEL_HELIUM', modelId: 'gemini-4-helium', displayName: 'Gemini Helium' },
    },
    agentModelSorts: [{ groups: [{ modelIds: ['gemini-4-neon', 'gemini-4-neon-high', 'gemini-4-helium'] }] }],
    clientModelSorts: [{ groups: [{ modelLabels: ['Gemini Neon', 'Gemini Neon (High)', 'Gemini Helium'] }] }],
    clientModelConfigs: [
      { label: 'Gemini Neon', modelId: 'gemini-4-neon', modelOrAlias: { model: 'MODEL_NEON' } },
      { label: 'Gemini Helium', modelId: 'gemini-4-helium', modelOrAlias: { model: 'MODEL_HELIUM' } },
    ],
  };
  const merged = mergeCatalog(catalog, [], {
    nativeModelRoles: {
      'gemini-4-neon': { allowAsOrchestrator: true, allowAsExecutor: true, enabledInSelector: false },
    },
  });
  const ids = merged.agentModelSorts[0].groups[0].modelIds;
  assert.equal(ids.includes('gemini-4-neon'), false);
  assert.equal(ids.includes('gemini-4-neon-high'), false);
  assert.ok(ids.includes('gemini-4-helium'));
  assert.equal(merged.clientModelSorts[0].groups[0].modelLabels.includes('Gemini Neon'), false);
  assert.ok(merged.clientModelSorts[0].groups[0].modelLabels.includes('Gemini Helium'));
  // clientModelConfigs stay intact so role tabs can still resolve hidden stock models.
  assert.ok(merged.clientModelConfigs.some(c => c.modelId === 'gemini-4-neon'));
});

test('model-menu-patch injects iconDefs, hideUpgradeBanner guard, and valid return on XBd footer with Orchestrator + View Usage', () => {
  const bundle =
    `(function(){'use strict';` +
    `var Rx_=globalThis.React;var Ctx_=(0,Rx_.createContext)(null);` +
    `function IsOrch_(m){return m?m==="gemini-pro-coordinator"||m==="gemini-pro-orchestrator"||m.startsWith("gemini-pro-orchestrator-"):!1}` +
    `function IsOrchRow_(o){return IsOrch_(o?.modelId)}` +
    `function FilterRoles_(a,b,c=DefRoles_){var d=new Set(b==="orchestrator"?c.orchestrators:c.executors);return a.filter(f=>!f.disabled)}` +
    `var EffRe_=/-(none|low|medium|high|xhigh|max)(?:-effort)?$/;` +
    `var UseMS_=()=>{var s=(0,Rx_.useContext)(Ctx_);if(!s)throw Error("Missing ModelSelectorProvider");return s};` +
    `var SetCtx_=(0,Rx_.createContext)(void 0),UseSet_=()=>{var s=(0,Rx_.useContext)(SetCtx_);if(!s)throw Error("useSettings must be used within a SettingsContext.Provider");return s},GetSetState_=()=>{var s=UseSet_();return(0,Rx_.useCallback)(()=>s.getState(),[s])};` +
    `var Prefs_={ORCHESTRATOR_MODEL:"orchestratorModel",ORCHESTRATOR_EXECUTOR_MODEL:"orchestratorExecutorModel"};` +
    `var x={fn:function(q){return q.choice.case==="model"?z.modelOrAlias.choice.value:MEnum_.Model.UNSPECIFIED},supportedMimeTypes:new Map()};` +
    `function MenuItem_({children:ch}){return Rx_.createElement("div",{"data-testid":"menu-item-check"},ch)}` +
    `function Sep_({className:cl}){return Rx_.createElement("div",sj("h-px bg-border my-1",cl))}` +
    `var RowComp_=({model:m})=>{var {setSelectedModel:sm}=UseMS_();return Rx_.createElement(Sub_,{title:x.effortGroup.base},Rx_.createElement(SubTrig_,{selected:x.baseActive,disabled:!1,"data-testid":"model-selector-effort-group-row"},Rx_.createElement(Icon_,{iconDetails:m.iconDetails,reserveSlot:!1})),Rx_.createElement(SubCont_,{side:"right",align:"start",className:"min-w-40 max-w-60"},Rx_.createElement(MenuItem_,{key:"k",selected:!1,onClick:()=>{},"data-testid":"model-selector-effort-option"})))};` +
    `var GroupComp_=({group:g})=>Rx_.createElement("div",{className:"flex flex-col gap-px"},g.options.map(o=>Rx_.createElement(RowComp_,{key:o.label,model:o})));` +
    `var SymIcon_=({name:nm,className:cl,size:sz=16,onClick:oc})=>Rx_.createElement("span",{className:"google-symbols"});` +
    `var EffIdx_=(a,b)=>{if(a.length===0)return new Map;return new Map()};` +
    `var GetEff_=(a,b)=>{var c=m.get(b);if(c)return c;if(c.byEffort.size<2)return null};` +
    `var render=hasG_?grpList_.map(gr=>gr.options.length>0&&Rx_.createElement(GroupComp_,{key:gr.groupName,group:gr})):Rx_.createElement("div",{"data-testid":"model-selector-empty"});` +
    `globalThis.__testXBd=(a_,p_,b_,c_,m_)=>{var u_=chrome.i18n.getMessage("8658516442183101445");return a_||p_||b_||c_||m_?Rx_.createElement("div",{className:"flex flex-col shrink-0"},(a_||p_||b_||c_||m_)&&Rx_.createElement(Sep_,null),Rx_.createElement("div",{className:"flex flex-col gap-0.5"},a_,p_&&Rx_.createElement("div",{"data-testid":"model-selector-view-usage"},"View Usage"),c_&&Rx_.createElement("div",{"data-testid":"model-selector-plan-footer"},"Upgrade to AI Ultra"),m_&&Rx_.createElement("div",{"data-testid":"model-selector-upgrade-banner"},"Upgrade to AI Ultra"))):Rx_.createElement(Rx_.Fragment,null)};` +
    `})();`;
  const patched = patchModelMenu(bundle);
  assert.ok(patched.includes('iconDefs'));
  assert.ok(patched.includes('side:"right",align:"start",offset:AgavaHub.SUBPANEL_RM_OFFSET,className:"min-w-40 max-w-60"'), 'Stock Thinking effort submenu receives uniform SUBPANEL_RM_OFFSET offset');
  assert.ok(patched.includes('if(AgavaHub.shouldHideUpgrade()){c_=void 0;m_=!1;}'));
  assert.ok(patched.includes('return (AgavaHub._orchInFooter=!0,('), 'XBd footer MUST keep the return keyword before the ternary');
  assert.doesNotThrow(() => new vm.Script(patched));

  const { ReactLib, render } = makeHookReact();
  const noop = () => null;
  const ctxVal = { modelOptions: [], selectedModel: null, setSelectedModel() {} };
  const ReactWithCtx = Object.assign({}, ReactLib, {
    useContext: () => ctxVal,
    createContext: () => ({ Provider: noop }),
    useCallback: (fn) => fn,
  });
  const sandbox = {
    console,
    fetch: undefined,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    chrome: { i18n: { getMessage: (k) => 'msg-' + k } },
    globalThis: { React: ReactWithCtx, ReactDOM: null },
    Sub_: (p) => ReactLib.createElement('div', { 'data-testid': 'sub' }, ...(Array.isArray(p.children) ? p.children : [p.children])),
    SubTrig_: (p) => ReactLib.createElement('div', { 'data-testid': p['data-testid'] }, ...(Array.isArray(p.children) ? p.children : [p.children])),
    SubCont_: (p) => ReactLib.createElement('div', { 'data-testid': p['data-testid'] }, ...(Array.isArray(p.children) ? p.children : [p.children])),
    Icon_: () => ReactLib.createElement('span', null),
    sj: (...xs) => xs.filter(Boolean).join(' '),
    DefRoles_: { orchestrators: [], executors: [] },
    MEnum_: { Model: { UNSPECIFIED: 0 } },
    hasG_: false,
    grpList_: [],
  };
  sandbox.globalThis.React = ReactWithCtx;
  vm.runInNewContext(patched.replace(/AgavaHub=\(/, 'AgavaHub=globalThis.__AgavaHub=('), sandbox);
  sandbox.globalThis.__AgavaHub._setStateForTest({ ok: true, language: 'ru', hideUpgradeBanner: true, uiSettings: { hideUpgradeBanner: true }, customModels: [], orchestrator: {} });
  const expand = (node) => {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(expand);
    if (typeof node.type === 'function') return expand(node.type(Object.assign({}, node.props || {}, { children: node.children || [] })));
    return Object.assign({}, node, { children: (node.children || []).map(expand) });
  };
  const out = expand(render(() => sandbox.globalThis.__testXBd(null, true, null, { name: 'Pro' }, true)));
  assert.ok(out, 'Patched XBd must return a React element (not undefined) when hideUpgradeBanner=true');
  const json = JSON.stringify(out);
  assert.ok(json.includes('agava-orchestrator-footer'), 'Patched XBd must render Orchestrator footer');
  assert.ok(json.includes('model-selector-orchestrator'), 'Patched XBd must render Orchestrator menu item');
  assert.ok(json.includes('model-selector-view-usage'), 'Patched XBd must render View Usage when p=true');
  assert.equal(json.includes('Upgrade to AI Ultra'), false, 'Patched XBd must hide Upgrade to AI Ultra when hideUpgradeBanner=true');
});

test('model-menu runtime renders unified native rows (provider suffix, real effort, colorful stock icons), left settings flyout with pill switches, and native effort flyout', () => {
  const { ReactLib, render } = makeHookReact();
  const D = {
    I: ReactLib,
    iconDefs: modelIcons.getAllIconSpecs(),
    BX: () => ({ modelOptions: [], selectedModel: null, setSelectedModel() {} }),
    uX: () => false,
    J: { Model: { UNSPECIFIED: 0, PLACEHOLDER_M412: 1412 } },
    zX: (p) => ReactLib.createElement('span', { 'data-testid': 'native-stock-icon-zx', 'data-icon-details': JSON.stringify(p.iconDetails), className: 'native-color-icon' }),
    ZM: (p) => ReactLib.createElement('div', { 'data-native-submenu': '1' }, ...(Array.isArray(p.children) ? p.children : [p.children])),
    RM: (p) => ReactLib.createElement('div', { className: p.className, 'data-testid': p['data-testid'], 'data-flyout-side': p['data-flyout-side'] }, ...(Array.isArray(p.children) ? p.children : [p.children])),
    $M: (p) => ReactLib.createElement('div', { 'data-testid': p['data-testid'], className: 'native-aN-row' }, ...(Array.isArray(p.children) ? p.children : [p.children])),
    SM: (p) => ReactLib.createElement('div', { 'data-testid': p['data-testid'] }, ...(Array.isArray(p.children) ? p.children : [p.children])),
    MBd: (p) => ReactLib.createElement('div', { 'data-testid': 'model-selector-effort-header', 'data-variant': p.variant, 'data-has-info-icon': '1' }, 'Thinking effort'),
    WM: () => ReactLib.createElement('hr'),
  };
  const src = fs.readFileSync(path.join(__dirname, '../src/core/patches/model-menu-runtime.js'), 'utf8');
  const factory = vm.runInNewContext(`(${src})`, { console, fetch: undefined, setTimeout, clearTimeout, setInterval, clearInterval, globalThis: { ReactDOM: null } });
  const hub = factory(D);

  hub._setStateForTest({
    ok: true,
    language: 'ru',
    hideUpgradeBanner: true,
    orchestrator: { nativeModels: { 'gemini-4-carbon': { enabledInSelector: false, allowAsExecutor: true } } },
    customModels: [{
      id: 'm1', slug: 'bridge-m1', label: 'kimi-k3.2-flash(cheapvibecode)', icon: 'kimi', profileId: 'p1', profileName: 'cheapvibecode',
      contextWindow: 500000, maxOutputTokens: 16384, supportsImages: true, reasoningEffort: 'max',
      variants: [
        { modelId: 'bridge-m1-low', label: 'kimi-k3.2-flash(cheapvibecode) (Low)', effort: 'low', model: 'MODEL_PLACEHOLDER_M411', wireModel: 'MODEL_PLACEHOLDER_M411', slot: 411 },
        { modelId: 'bridge-m1-high', label: 'kimi-k3.2-flash(cheapvibecode) (High)', effort: 'high', model: 'MODEL_PLACEHOLDER_M412', wireModel: 'MODEL_PLACEHOLDER_M412', slot: 412 },
        { modelId: 'bridge-m1-max', label: 'kimi-k3.2-flash(cheapvibecode) (Max)', effort: 'max', model: 'MODEL_PLACEHOLDER_M413', wireModel: 'MODEL_PLACEHOLDER_M413', slot: 413 },
      ],
    }],
  });
  assert.equal(hub.shouldHideUpgrade(), true);

  // Custom row: provider tag preserved, real reasoningEffort Max (not Low) shown right next to label, compact icon button.
  let settingsPos = null;
  const customRow = hub._AgavaCustomModelMenuItem({
    opt: { modelId: 'bridge-m1-max', label: 'kimi-k3.2-flash(cheapvibecode) (Max)', model: 'MODEL_PLACEHOLDER_M413' },
    cm: hub._getState().customModels[0],
    modelOptions: [
      { modelId: 'bridge-m1-low', label: 'kimi-k3.2-flash(cheapvibecode) (Low)', value: 1411, model: 'MODEL_PLACEHOLDER_M411' },
      { modelId: 'bridge-m1-high', label: 'kimi-k3.2-flash(cheapvibecode) (High)', value: 1412, model: 'MODEL_PLACEHOLDER_M412' },
      { modelId: 'bridge-m1-max', label: 'kimi-k3.2-flash(cheapvibecode) (Max)', value: 1413, model: 'MODEL_PLACEHOLDER_M413' },
    ],
    selectedModel: null,
    onOpenSettings: (_cm, pos) => { settingsPos = pos; },
  });
  function deepRender(node) {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(deepRender);
    if (typeof node.type === 'function' && !(node.type.prototype && node.type.prototype.render)) return deepRender(node.type({ ...(node.props || {}), children: node.children || [] }));
    return { ...node, children: (node.children || []).map(deepRender) };
  }
  const renderedCustomRow = deepRender(customRow);
  const rowTexts = findAllByType(renderedCustomRow, 'span').map(s => s.children.filter(c => typeof c === 'string').join('')).filter(Boolean);
  assert.ok(rowTexts.some(t => t.includes('kimi-k3.2-flash')), 'Clean model name must be rendered when showProviderInModelNames=false');
  assert.equal(rowTexts.some(t => t.includes('(cheapvibecode)')), false, 'Provider suffix hidden by default (showProviderInModelNames=false)');
  assert.ok(rowTexts.includes('Max'), 'Real configured effort Max must appear next to name');
  const mainLabelSpan = findAllByTestId(renderedCustomRow, 'agava-custom-model-select')[0];
  assert.equal(mainLabelSpan.props['data-model-label'], 'kimi-k3.2-flash', 'Main trigger label is clean without Low or provider suffix');
  const iconBtns = findAllByTestId(renderedCustomRow, 'agava-model-icon-settings-btn');
  assert.equal(findAllByTestId(renderedCustomRow, 'agava-custom-effort-list').length, 1, 'Custom model uses native D.RM submenu list');
  assert.equal(findAllByTestId(renderedCustomRow, 'model-selector-effort-header')[0].props['data-has-info-icon'], '1', 'Uses native D.MBd Thinking effort header with (i) info icon');
  assert.ok(rowTexts.length > 0 && !customRowSourceHasCustomEffortFlyout(), 'No custom effort flyout');
  function customRowSourceHasCustomEffortFlyout() { return src.includes('renderNativeEffortFlyoutPanel'); }
  assert.equal(iconBtns.length, 1);
  assert.equal(iconBtns[0].props.title, 'Настройки модели');
  assert.ok(iconBtns[0].props.className.includes('w-4 h-4'), 'Icon button must be compact (no big gap)');
  // Simulate left-side placement calculation: row inside menu at left=420
  iconBtns[0].props.onClick({ preventDefault() {}, stopPropagation() {} });
  assert.ok(settingsPos && settingsPos.left < 420 && settingsPos.side === 'left', 'Settings flyout must dock LEFT of Model menu');

  // Model settings flyout: compact left side, pure autosave (NO Save/Cancel buttons), RU strings.
  const flyout = hub._AgavaModelSettingsFlyout({
    cm: { id: 'm1', profileId: 'p1', label: 'DeepSeek V4', contextWindow: 200000, maxOutputTokens: 4096, supportsImages: true },
    pos: { top: 10, left: 40, side: 'left' },
    onClose: () => {},
  });
  assert.equal(flyout.props['data-flyout-side'], 'left');
  assert.equal(flyout.props.style.width, '228px', 'Panel width is compact 228px');
  assert.equal(flyout.props.style.padding, '10px 12px', 'Panel padding is compact 10px 12px');
  assert.equal(findAllByType(flyout, 'input').filter(i => i.props.type === 'checkbox').length, 0, 'No square checkboxes');
  assert.equal(findAllByTestId(flyout, 'agava-model-settings-save').length, 0, 'Save button completely removed');
  assert.equal(findAllByTestId(flyout, 'agava-model-settings-cancel').length, 0, 'Cancel button completely removed');
  assert.equal(findAllByTestId(flyout, 'agava-model-settings-footer').length, 0, 'Footer completely removed');
  assert.equal(findAllByTestId(flyout, 'agava-model-settings-close').length, 1, 'Compact close button present');
  assert.equal(findAllByTestId(flyout, 'agava-model-settings-saved').length, 1, 'Quiet autosave status indicator present');
  const switches = walkTree(flyout, (el, out) => { if (el.props && el.props.role === 'switch') out.push(el); }, []);
  assert.equal(switches.length, 2, 'Pill toggle switches used for images and advanced');
  assert.equal(switches[0].props.style.width, '28px');
  assert.equal(switches[0].props.style.height, '16px');
  assert.ok(String(switches[0].props.style.backgroundColor).includes('--primary'), 'Active switch track uses theme --primary accent');
  assert.equal(hub.THEME_ACCENT, switches[0].props.style.backgroundColor, 'Switch track backgroundColor matches exported THEME_ACCENT');
  assert.equal(src.includes('makeFlyoutAttachHandler'), false, 'Native event-blocking makeFlyoutAttachHandler removed');
  assert.equal(src.includes('bg-[#3b82f6]'), false, 'No non-existent bg-[#3b82f6] Tailwind class');
  assert.equal(src.includes('bg-muted-foreground/30'), false, 'No non-existent bg-muted-foreground/30 class');
  assert.equal(src.includes('rounded-[12px]'), false, 'No non-existent rounded-[12px] class');
  const allStrings = [];
  walkTree(flyout, el => {
    for (const ch of (el.children || [])) if (typeof ch === 'string') allStrings.push(ch);
  });
  for (const ru of ['Окно контекста (токены)', 'Максимум токенов ответа', 'Разрешить изображения', 'Дополнительные параметры моделей']) {
    assert.ok(allStrings.includes(ru), 'Missing Russian label: ' + ru + ' (got ' + JSON.stringify(allStrings) + ')');
  }
  assert.equal(allStrings.includes('Отмена'), false, 'Cancel label absent');
  assert.equal(allStrings.includes('Сохранить'), false, 'Save label absent');
  // Keyboard safety: Backspace stops propagation without preventDefault
  const numInputs = findAllByType(flyout, 'input').filter(i => i.props.type === 'number');
  assert.equal(numInputs[0].props.style.height, '28px', 'Number inputs have compact 28px height');
  let stopped = false, prevented = false;
  numInputs[0].props.onKeyDown({ key: 'Backspace', stopPropagation() { stopped = true; }, preventDefault() { prevented = true; } });
  assert.equal(stopped, true);
  assert.equal(prevented, false);

  // Role item: stock colorful icon via D.zX preferred; effort next to name; native Thinking effort flyout when expanded.
  render(() => {
    const roleItem = hub._AgavaRoleModelItem({
      item: {
        key: 'stock-gemini-4-neon', label: 'Gemini Neon', cm: null, baseId: 'gemini-4-neon',
        variants: [{ effort: 'medium', opt: { modelId: 'gemini-4-neon-medium', iconDetails: { kind: 'gemini' } } }, { effort: 'high', opt: { modelId: 'gemini-4-neon-high', iconDetails: { kind: 'gemini' } } }],
        defaultOpt: { modelId: 'gemini-4-neon-high', iconDetails: { kind: 'gemini' } },
      },
      role: 'orchestrator', modelOptions: [], expanded: true, onToggleExpand() {}, onPick() {},
    });
    function deepRender(node) {
      if (!node || typeof node !== 'object') return node;
      if (Array.isArray(node)) return node.map(deepRender);
      if (typeof node.type === 'function' && !(node.type.prototype && node.type.prototype.render)) return deepRender(node.type({ ...(node.props || {}), children: node.children || [] }));
      return { ...node, children: (node.children || []).map(deepRender) };
    }
    const renderedRoleItem = deepRender(roleItem);
    assert.ok(findAllByTestId(renderedRoleItem, 'native-stock-icon-zx').length >= 1, 'Stock model uses native colorful D.zX icon');
    const lists = findAllByTestId(renderedRoleItem, 'agava-role-effort-list');
    assert.equal(lists.length, 1);
    assert.ok(lists[0].props.className.includes('min-w-40'));
    const effHeader = findAllByTestId(lists[0], 'model-selector-effort-header');
    assert.equal(effHeader.length, 1, 'Native Thinking effort header present');
    assert.equal(effHeader[0].props['data-has-info-icon'], '1', 'Native MBd header includes info icon');
    assert.ok(findAllByTestId(renderedRoleItem, 'agava-role-effort-btn').length >= 2, 'Native D.SM effort items rendered');
    assert.equal(findAllByTestId(renderedRoleItem, 'agava-role-context-limit-note').length, 0, 'Restart note removed');
  });
});
test('Task 1 & Task 2: Custom API clicks never call D.BX outside render, select real Redux option, exit Orchestrator; role defaults/portal/effort persist natively', async () => {
  let inRender = false;
  const bxViolations = [];
  function strictBX() {
    if (!inRender) {
      const err = new Error('Invalid hook call: D.BX called outside render');
      bxViolations.push(err.message);
      throw err;
    }
    return currentCtx;
  }

  const fetchCalls = [];
  const mockFetch = (url, init) => {
    fetchCalls.push({ url: String(url), body: init && init.body ? JSON.parse(init.body) : null });
    return Promise.resolve({
      ok: true,
      json: () => Promise.resolve({ ok: true, orchestrator: (init && init.body ? JSON.parse(init.body) : {}) }),
    });
  };

  const stateSlots = [];
  let cursor = 0;
  const ReactLib = {
    Fragment: 'Fragment',
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false) };
    },
    useState(initial) {
      const idx = cursor++;
      if (!(idx in stateSlots)) stateSlots[idx] = typeof initial === 'function' ? initial() : initial;
      const setState = next => { stateSlots[idx] = typeof next === 'function' ? next(stateSlots[idx]) : next; };
      return [stateSlots[idx], setState];
    },
    useRef(initial) {
      const idx = cursor++;
      if (!(idx in stateSlots)) stateSlots[idx] = { current: initial };
      return stateSlots[idx];
    },
    useSyncExternalStore() { cursor++; },
    useContext(ctx) { cursor++; return ctx && ctx.__settingsStore ? ctx.__settingsStore : null; },
  };

  const D = {
    I: ReactLib,
    iconDefs: modelIcons.getAllIconSpecs(),
    BX: strictBX,
    uX: (o) => Boolean(o && typeof o.modelId === 'string' && o.modelId.startsWith('gemini-pro-orchestrator')),
    J: { Model: { UNSPECIFIED: 0, PLACEHOLDER_M412: 1412 } },
    ij: { ORCHESTRATOR_MODEL: 'orchestratorModel', ORCHESTRATOR_EXECUTOR_MODEL: 'orchestratorExecutorModel' },
    Pl: { __settingsStore: null },
    pCb: (p) => ReactLib.createElement('div', { 'data-testid': 'mock-menu-portal' }, ...(Array.isArray(p.children) ? p.children : [p.children])),
    zX: () => ReactLib.createElement('span', { 'data-testid': 'native-stock-icon-zx' }),
    ZM: (p) => ReactLib.createElement('div', { 'data-native-submenu': '1' }, ...(Array.isArray(p.children) ? p.children : [p.children])),
    RM: (p) => ReactLib.createElement('div', { className: p.className, style: p.style, 'data-testid': p['data-testid'] }, ...(Array.isArray(p.children) ? p.children : [p.children])),
    $M: (p) => ReactLib.createElement('div', { 'data-testid': p['data-testid'], 'data-model-label': p['data-model-label'], 'data-model-base': p['data-model-base'], 'data-selected-prop': String(p.selected), 'data-selected': p['data-selected'], onDesktopClick: p.onDesktopClick }, ...(Array.isArray(p.children) ? p.children : [p.children])),
    SM: (p) => ReactLib.createElement('div', { 'data-testid': p['data-testid'], 'data-effort': p['data-effort'], 'data-agava-role-item': p['data-agava-role-item'], 'data-model-label': p['data-model-label'], onClick: p.onClick }, ...(Array.isArray(p.children) ? p.children : [p.children])),
    MBd: () => ReactLib.createElement('div', { 'data-testid': 'model-selector-effort-header' }, 'Thinking effort'),
    WM: () => ReactLib.createElement('hr'),
  };
  const src = fs.readFileSync(path.join(__dirname, '../src/core/patches/model-menu-runtime.js'), 'utf8');
  const factory = vm.runInNewContext(`(${src})`, { console, fetch: mockFetch, setTimeout, clearTimeout, setInterval, clearInterval, Promise, globalThis: { ReactDOM: null } });
  const hub = factory(D);

  const dsCm = {
    id: 'ds1', slug: 'bridge-ds1', label: 'deepseek-v4.1-flash-1214(cheapvibecode)', icon: 'deepseek',
    contextWindow: 750000, maxOutputTokens: 16384, supportsImages: true, reasoningEffort: 'max',
    enabled: true, enabledInSelector: true, allowAsOrchestrator: true, allowAsExecutor: true,
    thinkingSlots: { low: 410, high: 412, max: 413 },
    variants: [
      { modelId: 'bridge-ds1-low', label: 'deepseek-v4.1-flash-1214(cheapvibecode) (Low)', effort: 'low', slot: 410, model: 'MODEL_PLACEHOLDER_M410', wireModel: 'MODEL_PLACEHOLDER_M410' },
      { modelId: 'bridge-ds1-high', label: 'deepseek-v4.1-flash-1214(cheapvibecode) (High)', effort: 'high', slot: 412, model: 'MODEL_PLACEHOLDER_M412', wireModel: 'MODEL_PLACEHOLDER_M412' },
      { modelId: 'bridge-ds1-max', label: 'deepseek-v4.1-flash-1214(cheapvibecode) (Max)', effort: 'max', slot: 413, model: 'MODEL_PLACEHOLDER_M413', wireModel: 'MODEL_PLACEHOLDER_M413' },
    ],
  };
  const kimiCm = {
    id: 'k1', slug: 'bridge-k1', label: 'kimi-k3.2-flash(TokenRouter)', icon: 'kimi', reasoningEffort: 'high',
    enabled: true, enabledInSelector: true, allowAsOrchestrator: true, allowAsExecutor: true,
    variants: [{ modelId: 'bridge-k1', label: 'kimi-k3.2-flash(TokenRouter)', effort: '', slot: 420, model: 'MODEL_PLACEHOLDER_M420', wireModel: 'MODEL_PLACEHOLDER_M420' }],
  };
  // Real Redux visibleModelConfigs (only High/Low/Max exist in v — synthetic entries are absent).
  const realReduxOpts = [
    { modelId: 'gemini-4-neon-low', label: 'Gemini Neon (Low)', value: 101, model: 'MODEL_PLACEHOLDER_M501' },
    { modelId: 'gemini-4-neon-medium', label: 'Gemini Neon (Medium)', value: 102, model: 'MODEL_PLACEHOLDER_M502' },
    { modelId: 'gemini-4-neon-high', label: 'Gemini Neon (High)', value: 103, model: 'MODEL_PLACEHOLDER_M503' },
    { modelId: 'gemini-pro-orchestrator-neon', label: 'Orchestrator', value: 537, model: 'MODEL_PLACEHOLDER_M537' },
    { modelId: 'bridge-ds1-low', label: 'deepseek-v4.1-flash-1214(cheapvibecode) (Low)', value: 1410, model: 'MODEL_PLACEHOLDER_M410' },
    { modelId: 'bridge-ds1-high', label: 'deepseek-v4.1-flash-1214(cheapvibecode) (High)', value: 1412, model: 'MODEL_PLACEHOLDER_M412' },
    { modelId: 'bridge-ds1-max', label: 'deepseek-v4.1-flash-1214(cheapvibecode) (Max)', value: 1413, model: 'MODEL_PLACEHOLDER_M413' },
  ];
  hub._setStateForTest({
    ok: true, language: 'ru', hubMode: 'orchestrator', customModels: [dsCm, kimiCm],
    orchestrator: { enabled: true, orchestratorModelId: 'gemini-4-neon', orchestratorEffort: 'low', executorModelId: 'bridge-k1', executorEffort: 'high', reasoningEffort: 'high' },
  });

  const selectedModels = [];
  const orchSelects = [];
  const settingsStore = {
    getState() {
      return {
        getPrefValue: () => 103,
        setPrefValue() {},
        setPrefValues(obj) { settingsStore.lastPrefValues = obj; },
      };
    },
  };
  let currentCtx = {
    modelOptions: realReduxOpts,
    selectedModel: { modelId: 'gemini-pro-orchestrator-neon', label: 'Orchestrator', value: 537 }, // Orchestrator mode active!
    setSelectedModel(m) { selectedModels.push(m); },
    orchestratorPick: { model: 103, select(v) { orchSelects.push(v); } }, // chat bar uses gemini-4-neon-high!
    userStatus: { cascadeModelConfigData: { groupedModels: { 'gemini-4-neon': { defaultThinkingSuffix: 'medium', supportedThinkingLevels: [{ thinkingSuffix: 'low' }, { thinkingSuffix: 'medium' }, { thinkingSuffix: 'high' }] } } } },
  };
  // Simulate patched selector provider calling prepareModelOptions(v, selectedModel).
  const prepared = hub.prepareModelOptions(currentCtx.modelOptions, currentCtx.selectedModel);
  assert.ok(prepared.some(o => o._agavaSynthetic), 'prepareModelOptions synthesizes missing role variants (for role lists)');
  const ctxWithSynthetic = Object.assign({}, currentCtx, { modelOptions: prepared });

  function renderWith(comp, props) {
    cursor = 0;
    inRender = true;
    try {
      return comp(props);
    } finally {
      inRender = false;
    }
  }
  function deepRenderOutside(node) {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(deepRenderOutside);
    if (typeof node.type === 'function' && !(node.type.prototype && node.type.prototype.render)) {
      const out = renderWith(node.type, { ...(node.props || {}), children: node.children || [] });
      return deepRenderOutside(out);
    }
    if (node.__portal) return deepRenderOutside(node.__portal);
    return { ...node, children: (node.children || []).map(deepRenderOutside) };
  }

  // 1. Custom API row click: passes real Redux option (in realReduxOpts!), posts mode=direct, never calls D.BX outside render.
  // Pass modelOptions with synthetic entries to prove resolveRealOption avoids them.
  const dsTreeRaw = renderWith(hub._AgavaCustomModelMenuItem, {
    opt: prepared.find(o => o.modelId === 'bridge-ds1-max'),
    cm: dsCm,
    modelOptions: prepared,
    selectedModel: currentCtx.selectedModel,
    onOpenSettings() {},
  });
  // Render without expanding children components so we can grab raw D.$M / D.SM props.
  const dsTrigger = walkTree(dsTreeRaw, (el, out) => { if (el.props && typeof el.props.onDesktopClick === 'function') out.push(el); }, [])[0];
  assert.ok(dsTrigger, 'Custom row has onDesktopClick trigger');
  dsTrigger.props.onDesktopClick();
  assert.equal(selectedModels.length, 1, 'Custom API row click calls ctx.setSelectedModel');
  assert.ok(realReduxOpts.includes(selectedModels[0]), 'Picked option is an exact object from real Redux modelOptions (so Vbe resolves it)');
  assert.equal(selectedModels[0].modelId, 'bridge-ds1-max', 'Picked variant matches current displayed effort Max');
  await new Promise(r => setTimeout(r, 10));
  const modePosts = fetchCalls.filter(c => c.url.includes('/__agava_hub__/mode'));
  assert.ok(modePosts.some(c => c.body && c.body.mode === 'direct'), 'Custom API click exits Orchestrator on router (POST /mode direct)');

  // Effort click picks specific effort real option without preventDefault (lets native menu close).
  const effRows = findAllByTestId(dsTreeRaw, 'model-selector-effort-option-row');
  const highEffRow = effRows.find(r => r.props['data-testid'] === 'model-selector-effort-option-row' && r.children[0] && JSON.stringify(r.children[0]).includes('high'));
  assert.ok(highEffRow, 'Effort row found');
  selectedModels.length = 0;
  highEffRow.props.onClick({ preventDefault() { throw new Error('must not preventDefault on effort row'); } });
  assert.equal(selectedModels.length, 1);
  assert.ok(realReduxOpts.includes(selectedModels[0]));
  assert.equal(selectedModels[0].modelId, 'bridge-ds1-high');

  // Gear click ONLY opens settings — never selects model.
  const gearBtn = findAllByTestId(dsTreeRaw, 'agava-model-icon-settings-btn')[0];
  selectedModels.length = 0;
  let gearOpened = 0;
  const dsTreeWithCb = renderWith(hub._AgavaCustomModelMenuItem, {
    opt: realReduxOpts[6], cm: dsCm, modelOptions: realReduxOpts, selectedModel: currentCtx.selectedModel,
    onOpenSettings() { gearOpened++; },
  });
  const gearBtn2 = findAllByTestId(dsTreeWithCb, 'agava-model-icon-settings-btn')[0];
  gearBtn2.props.onClick({ preventDefault() {}, stopPropagation() {} });
  assert.equal(gearOpened, 1, 'Gear opens settings');
  assert.equal(selectedModels.length, 0, 'Gear click never selects model');
  void gearBtn;

  // 2. Orchestrator panel: defaults, active effort synced with orchestratorPick, portal & chevron.
  D.Pl.__settingsStore = settingsStore;
  currentCtx = ctxWithSynthetic;
  const orchPanel = renderWith(hub._AgavaOrchestratorMenuItem, {});
  const renderedPanel = deepRenderOutside(orchPanel);
  const roleTriggers = findAllByTestId(renderedPanel, 'agava-role-model-item');
  const neonTrigger = roleTriggers.find(t => t.props['data-model-label'] === 'Gemini Neon');
  assert.ok(neonTrigger, 'Gemini Neon role row rendered');
  assert.equal(neonTrigger.props['data-selected-prop'], 'false', 'D.$M receives selected:false so chevron > is never hidden');
  assert.equal(neonTrigger.props['data-selected'], 'true', 'Active row marked data-selected=true');
  const neonText = JSON.stringify(neonTrigger);
  assert.ok(neonText.includes('High'), 'Active Gemini Neon row shows real High effort (synced with orchestratorPick, not Low from stale config)');

  // Executor tab check via deep traversal of React components: build role model groups defaults directly through rendered rows.
  const renderedStr = JSON.stringify(renderedPanel);
  assert.equal(renderedStr.includes('"agava-role-active-check"'), true, 'Active row renders inline check badge alongside chevron');
  assert.equal(renderedStr.includes('"mock-menu-portal"'), true, '3rd-level Thinking effort is portaled via D.pCb');
  const scrollList = findAllByTestId(renderedPanel, 'agava-role-scroll-list')[0];
  assert.ok(scrollList && scrollList.props.style && scrollList.props.style.overflowX === 'hidden', 'scrollList has overflowX hidden');

  // Inactive stock / custom defaults: switch to Executor tab to inspect custom defaults (Kimi High, DeepSeek Max) and stock Medium.
  // Re-render with activeTab switched: find header button and click it.
  const execTabBtn = findAllByTestId(renderedPanel, 'agava-role-tab-executor')[0];
  execTabBtn.props.onClick({ preventDefault() {}, stopPropagation() {} });
  const execPanel = deepRenderOutside(renderWith(hub._AgavaOrchestratorMenuItem, {}));
  const execTriggers = findAllByTestId(execPanel, 'agava-role-model-item');
  const dsRoleRow = execTriggers.find(t => t.props['data-model-label'] && t.props['data-model-label'].includes('deepseek-v4.1-flash'));
  assert.ok(dsRoleRow, 'DeepSeek row present in Executor tab');
  assert.ok(JSON.stringify(dsRoleRow).includes('Max'), 'Inactive DeepSeek custom model defaults to Max, not Low');
  const neonInExec = execTriggers.find(t => t.props['data-model-label'] === 'Gemini Neon');
  assert.ok(neonInExec && JSON.stringify(neonInExec).includes('Medium'), 'Inactive Gemini Neon defaults to Medium (defaultThinkingSuffix), not Low');
  const kimiSingle = findAllByTestId(execPanel, 'agava-role-model-item');
  void kimiSingle;
  const kimiTextRows = findAllByTestId(execPanel, 'agava-role-model-item').filter(d => d.props['data-model-label'] && d.props['data-model-label'].includes('kimi'));
  assert.ok(kimiTextRows.length >= 1 && JSON.stringify(kimiTextRows[0]).includes('High'), 'Inactive Kimi custom model defaults to High, not Low: ' + JSON.stringify(kimiTextRows));

  // 3. Role effort click: persists to /__agava_hub__/orchestrator AND native prefs setPrefValues AND orchestratorPick.select.
  const highEffBtn = findAllByTestId(execPanel, 'agava-role-effort-btn').find(b => b.props['data-effort'] === 'high');
  assert.ok(highEffBtn, 'Role effort High button exists');
  selectedModels.length = 0;
  highEffBtn.props.onClick({ preventDefault() {}, stopPropagation() {} });
  await new Promise(r => setTimeout(r, 20));
  const orchPosts = fetchCalls.filter(c => c.url.includes('/__agava_hub__/orchestrator'));
  assert.ok(orchPosts.some(c => c.body && c.body.executorEffort === 'high'), 'Role effort POSTed to /__agava_hub__/orchestrator');
  assert.ok(settingsStore.lastPrefValues && typeof settingsStore.lastPrefValues['orchestratorExecutorModel'] === 'number', 'Executor native pref updated via setPrefValues');
  void selectedModels;

  // Orchestrator role effort click updates orchestratorPick.select and ORCHESTRATOR_MODEL.
  const orchTabBtn = findAllByTestId(execPanel, 'agava-role-tab-orchestrator')[0];
  orchTabBtn.props.onClick({ preventDefault() {}, stopPropagation() {} });
  const orchPanel2 = deepRenderOutside(renderWith(hub._AgavaOrchestratorMenuItem, {}));
  const medEffBtn = findAllByTestId(orchPanel2, 'agava-role-effort-btn').find(b => b.props['data-effort'] === 'medium');
  medEffBtn.props.onClick({ preventDefault() {}, stopPropagation() {} });
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(orchSelects, [102], 'orchestratorPick.select called with Medium option value so chat bar updates');
  assert.equal(settingsStore.lastPrefValues['orchestratorModel'], 102, 'ORCHESTRATOR_MODEL native pref updated');

  // 4. hasCustomContent / hasOrchestratorRow must never throw or call D.BX outside render.
  assert.doesNotThrow(() => hub.hasCustomContent());
  assert.doesNotThrow(() => hub.hasOrchestratorRow());
  assert.deepEqual(bxViolations, [], 'Zero D.BX() calls outside React render');
});

test('Model settings flyout pure autosave: instant switch save, 350ms debounce + blur flush, close/unmount keepalive flush, invalid values never corrupt config', async () => {
  const slots = [];
  const effects = [];
  let cursor = 0;
  let pendingEffects = [];
  const ReactLib = {
    Fragment: 'Fragment',
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false) };
    },
    useState(initial) {
      const idx = cursor++;
      if (!(idx in slots)) slots[idx] = typeof initial === 'function' ? initial() : initial;
      return [slots[idx], (next) => { slots[idx] = typeof next === 'function' ? next(slots[idx]) : next; }];
    },
    useRef(initial) {
      const idx = cursor++;
      if (!(idx in slots)) slots[idx] = { current: initial };
      return slots[idx];
    },
    useEffect(fn, deps) {
      const idx = cursor++;
      const prev = slots[idx];
      const changed = !prev || !deps || deps.some((d, i) => !Object.is(d, prev.deps[i]));
      slots[idx] = { deps: deps || null, cleanup: prev && prev.cleanup };
      if (changed) pendingEffects.push(() => {
        if (prev && typeof prev.cleanup === 'function') prev.cleanup();
        const cleanup = fn();
        slots[idx].cleanup = typeof cleanup === 'function' ? cleanup : null;
      });
    },
    useSyncExternalStore() { cursor++; },
    useContext() { cursor++; return null; },
  };

  const posts = [];
  const savedModel = { id: 'm1', profileId: 'p1', label: 'DeepSeek V4', contextWindow: 200000, maxOutputTokens: 8192, supportsImages: true, advancedParameters: false };
  const savedModel2 = { id: 'm2', profileId: 'p1', label: 'Kimi Flash', contextWindow: 300000, maxOutputTokens: 12000, supportsImages: false, advancedParameters: false };
  let currentCustomModels = [savedModel, savedModel2];
  const mockFetch = (url, init) => {
    const body = JSON.parse(init.body);
    posts.push({ url: String(url), keepalive: Boolean(init.keepalive), body });
    const updated = currentCustomModels.map(m => m.id === body.modelId ? { ...m, ...body.changes } : m);
    currentCustomModels = updated;
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, customModels: updated }) });
  };
  const factory = vm.runInNewContext('(' + fs.readFileSync(path.join(__dirname, '../src/core/patches/model-menu-runtime.js'), 'utf8') + ')', {
    console, fetch: mockFetch, setTimeout, clearTimeout, setInterval, clearInterval, Promise,
    globalThis: { ReactDOM: { createPortal: (n) => n } },
  });
  const hub = factory({ I: ReactLib, BX: () => ({}), iconDefs: modelIcons.getAllIconSpecs() });
  hub._setStateForTest({ ok: true, language: 'ru', customModels: currentCustomModels, orchestrator: {} });

  const tick = (ms = 25) => new Promise(r => setTimeout(r, ms));
  let currentProps = {
    cm: savedModel,
    pos: { top: 10, left: 40, side: 'left' },
    onClose() { closedCount++; },
  };
  let closedCount = 0;
  function renderFlyout() {
    cursor = 0;
    pendingEffects = [];
    const out = hub._AgavaModelSettingsFlyout(currentProps);
    const effectsToRun = pendingEffects.slice();
    pendingEffects = [];
    for (const run of effectsToRun) run();
    return out;
  }
  function unmountFlyout() {
    for (const s of slots) {
      if (s && typeof s.cleanup === 'function') { const fn = s.cleanup; s.cleanup = null; fn(); }
    }
  }

  // 1. Switch toggle saves IMMEDIATELY (no debounce) with valid payload
  let tree = renderFlyout();
  const swImg = findAllByTestId(tree, 'agava-switch-images')[0];
  swImg.props.onClick({ stopPropagation() {} });
  await tick(20);
  assert.equal(posts.length, 1, 'Switch toggle immediately sends 1 POST');
  assert.equal(posts[0].url, '/__agava_hub__/model-settings');
  assert.deepEqual(posts[0].body, { profileId: 'p1', modelId: 'm1', changes: { supportsImages: false } });
  assert.equal(posts[0].keepalive, false);

  // Toggle advanced ON -> reveals compact Temperature & Top P inputs
  tree = renderFlyout();
  findAllByTestId(tree, 'agava-switch-advanced')[0].props.onClick({ stopPropagation() {} });
  await tick(20);
  assert.deepEqual(posts[posts.length - 1].body.changes, { advancedParameters: true });
  tree = renderFlyout();
  assert.ok(findAllByTestId(tree, 'agava-settings-advanced-fields').length === 1);
  const tempInput = findAllByTestId(tree, 'agava-input-temp')[0];
  assert.ok(tempInput && tempInput.props.style.height === '26px', 'Advanced input compact height 26px');

  // 2. Invalid / empty / out-of-range number values NEVER corrupt config
  const beforeInvalid = posts.length;
  const cwInput = findAllByTestId(tree, 'agava-input-cw')[0];
  cwInput.props.onChange({ target: { value: '' } });
  cwInput.props.onBlur({ target: { value: '' } });
  await tick(400); // let 350ms debounce elapse too
  assert.equal(posts.length, beforeInvalid, 'Empty contextWindow string never POSTed');

  cwInput.props.onChange({ target: { value: '100' } }); // below 4096
  cwInput.props.onBlur({ target: { value: '100' } });
  await tick(30);
  assert.equal(posts.length, beforeInvalid, 'Out-of-range contextWindow never POSTed');
  tree = renderFlyout();
  assert.ok(findAllByTestId(tree, 'agava-model-settings-error').length === 1, 'Validation message shown without sending invalid payload');

  // 3. Valid number edit: debounce ~350ms sends without blur; blur flushes immediately when still debouncing
  const cwInput2 = findAllByTestId(tree, 'agava-input-cw')[0];
  cwInput2.props.onChange({ target: { value: '256000' } });
  assert.equal(posts.length, beforeInvalid, 'Not sent synchronously on keystroke');
  cwInput2.props.onBlur({ target: { value: '256000' } });
  await tick(20);
  assert.equal(posts.length, beforeInvalid + 1, 'Blur flushes immediately');
  assert.deepEqual(posts[posts.length - 1].body.changes, { contextWindow: 256000 });

  // Debounce timer path (no blur)
  tree = renderFlyout();
  findAllByTestId(tree, 'agava-input-mo')[0].props.onChange({ target: { value: '16384' } });
  await tick(420);
  assert.equal(posts[posts.length - 1].body.changes.maxOutputTokens, 16384, '350ms debounce autosaved maxOutputTokens');

  // 4. Dirty edit + close (x) flushes with keepalive: true and calls onClose
  tree = renderFlyout();
  findAllByTestId(tree, 'agava-input-mo')[0].props.onChange({ target: { value: '20480' } });
  const postsBeforeClose = posts.length;
  findAllByTestId(tree, 'agava-model-settings-close')[0].props.onClick({ preventDefault() {}, stopPropagation() {} });
  await tick(20);
  assert.equal(posts.length, postsBeforeClose + 1, 'Close button flushes dirty changes immediately');
  assert.deepEqual(posts[posts.length - 1].body.changes, { maxOutputTokens: 20480 });
  assert.equal(posts[posts.length - 1].keepalive, true, 'Close flush uses keepalive: true');
  await tick(170);
  assert.equal(closedCount, 1, 'Exit animation finishes and calls onClose');

  // 5. Dirty edit + unmount (e.g. menu closes or model switches) flushes with keepalive: true
  unmountFlyout();
  slots.length = 0;
  currentProps = Object.assign({}, currentProps, { cm: savedModel, onClose() {} });
  tree = renderFlyout();
  findAllByTestId(tree, 'agava-input-cw')[0].props.onChange({ target: { value: '400000' } });
  const postsBeforeUnmount = posts.length;
  unmountFlyout();
  await tick(20);
  assert.equal(posts.length, postsBeforeUnmount + 1, 'Unmount cleanup flushes pending dirty changes');
  assert.deepEqual(posts[posts.length - 1].body.changes, { contextWindow: 400000 });
  assert.equal(posts[posts.length - 1].keepalive, true, 'Unmount flush uses keepalive: true');

  // 6. Switching to another model without remount resets draft to the new model's values
  slots.length = 0;
  currentProps = Object.assign({}, currentProps, { cm: savedModel2 });
  tree = renderFlyout();
  findAllByTestId(tree, 'agava-input-cw')[0].props.onChange({ target: { value: '310000' } });
  currentProps = Object.assign({}, currentProps, { cm: { ...savedModel, contextWindow: 500000 } });
  renderFlyout();
  tree = renderFlyout();
  assert.equal(findAllByTestId(tree, 'agava-input-cw')[0].props.value, '500000', 'Switching cm.id resets draft to new model');

  // 7. Native event-blocking listeners are NOT attached to flyout root (React root delegation works!)
  const nativeListeners = [];
  const fakeNode = {
    style: {},
    offsetWidth: 228,
    setAttribute() {}, removeAttribute() {}, hasAttribute() { return false; }, getAttribute() { return null; },
    addEventListener(type) { nativeListeners.push(type); },
  };
  const rootWithRef = tree;
  assert.equal(typeof rootWithRef.props.ref, 'function');
  rootWithRef.props.ref(fakeNode);
  assert.deepEqual(nativeListeners, [], 'No native addEventListener interceptors block bubbling on flyout root');
});

test('context-usage removes corner pill completely and renders separate Orchestrator/Executor bars + O/E badges scoped to role records', () => {
  const cleanBundle = [
    `(function(){'use strict';`,
    `var I=globalThis.React;var Ctx=(0,I.createContext)(null);`,
    `function YAa(a){var b=VAa(a.window);return b?b.kind==="timed"?"5h limit":b.kind==="daily"?"Daily limit":"Weekly limit":a.displayName}`,
    `var x={fn:function(q){return q.choice.case==="model"?z.modelOrAlias.choice.value:J.Model.UNSPECIFIED},supportedMimeTypes:new Map()};`,
    `var BX=()=>{var r=(0,I.useContext)(Ctx);if(!r)throw Error("Missing ModelSelectorProvider");return r};`,
    `function cPc({scope:a,upgrade:b}){var c=YOc(a),d=Ll();({data:a}=$D.endpoints.getModelQuota.useQueryState(c));return I.createElement("div",{"data-testid":"model-quota-panel"})}`,
    `function U8d(a){return a<1E3?String(a):a<1E6?"K":"M"}`,
    `function X8d(a){a=zJ(a);return Nl(a,{selector:S8d,equalityFn:T8d})}`,
    `function Z8d({conversationId:a}){var b=X8d(a),c=BE();var d=HX(a);c=c?d:void 0;d=!0;var k=50;return I.createElement(AU,{"data-testid":"context-usage-popover"},I.createElement(a9d,{summary:b,percent:k}),d&&I.createElement(b9d,{quotaScope:c}))}`,
    `function a9d(){return null}function b9d(){return null}`,
    `function XBd(c){return I.createElement($M,null,I.createElement(aN,{"data-testid":"model-selector-view-usage"}),I.createElement(SM,{side:"right",align:"start",className:"w-80 max-h-80"},I.createElement(dPc,{upgrade:c})))}`,
    `var corner={contextUsageIndicator:seb&&d?I.createElement(Z8d,{conversationId:d}):void 0};`,
    `})();`,
  ].join('');

  const patched = patchContextUsage(cleanBundle);
  assert.ok(patched.includes('AgavaContextUsage.renderViewUsageContent'), 'View Usage > extended content still integrated');
  assert.equal(patched.includes('AgavaContextUsage.renderChatUsageControl'), false, 'Corner pill patch removed');
  assert.ok(patched.includes('contextUsageIndicator:seb&&d?I.createElement(Z8d,{conversationId:d}):void 0'), 'Stock native context circle preserved untouched');
  assert.doesNotThrow(() => new vm.Script(patched));

  const rtSrc = fs.readFileSync(path.join(__dirname, '../src/core/patches/context-usage-runtime.js'), 'utf8');
  assert.equal(rtSrc.includes('ChatCornerPill'), false);
  assert.equal(rtSrc.includes('agava-chat-corner-pill'), false);
  assert.equal(rtSrc.includes('renderChatUsageControl'), false);
  assert.equal(rtSrc.includes('Gemini used in chat'), false);
  assert.equal(rtSrc.includes('GeminiQuotaDeltaRow'), false);

  const { ReactLib } = makeHookReact();
  const stockRingNode = { type: 'div', props: { 'data-testid': 'stock-weekly-rings' }, children: [] };
  const stateObj = {
    language: 'ru',
    hubMode: 'orchestrator',
    effectiveOrchestratorRoleWindow: 256000,
    effectiveExecutorRoleWindow: 500000,
    orchestrator: {
      orchestratorModelId: 'gemini-4-neon',
      orchestratorContextLimit: 256000,
      executorModelId: 'bridge-kimi1',
      executorContextLimit: 0,
    },
    customModels: [{ id: 'kimi1', slug: 'bridge-kimi1', label: 'kimi-k3.2-flash(cheapvibecode)', contextWindow: 500000 }],
  };
  const D = {
    I: ReactLib,
    summaryComp: (p) => ReactLib.createElement('div', { 'data-testid': 'native-summary' }, JSON.stringify(p)),
    quotaComp: () => ReactLib.createElement('div', { 'data-testid': 'native-quota' }),
    formatTokens: n => (n < 1000000 ? ((n / 1000).toFixed(1).replace(/\.0$/, '') + 'K') : ((n / 1000000).toFixed(1) + 'M')),
  };
  const src = rtSrc;
  const factory = vm.runInNewContext(`(${src})`, {
    console, Date, Math, Number, String, Object, Array, JSON, RegExp, setTimeout, clearTimeout,
    globalThis: { ReactDOM: null },
    AgavaHub: { _getState: () => stateObj, formatModelDisplayName: s => s, subscribe: () => () => {}, getSnapshot: () => '1' },
  });
  const rt = factory(D);

  function renderDeepElement(el) {
    if (!el || typeof el !== 'object') return el;
    if (Array.isArray(el)) return el.map(renderDeepElement);
    if (typeof el.type === 'function' && !(el.type.prototype && el.type.prototype.render)) {
      return renderDeepElement(el.type(el.props || {}));
    }
    const nextCh = (el.children || []).map(c => renderDeepElement(c));
    return { ...el, children: nextCh };
  }

  const vuNode = renderDeepElement(rt.renderViewUsageContent({ upgrade: false, renderNative: () => stockRingNode }));
  assert.ok(findAllByTestId(vuNode, 'stock-weekly-rings').length >= 1, 'Stock Weekly/5h rings preserved in View Usage');

  // Simulate router usage: Orchestrator Gemini Neon at 348.1K, Executor kimi-k3.2-flash(cheapvibecode) at 192.5K,
  // plus a trajectory step metadata that lost its role tag ('direct') for Kimi and a summary.lastStep from Kimi (193.1K).
  const routerUsage = [
    { key: 'native:gemini-4-neon', label: 'Gemini Neon', modelId: 'gemini-4-neon-high', role: 'orchestrator', lastContextUsed: 348100, contextWindow: 256000, inputTokens: 340000, outputTokens: 8100, totalTokens: 348100, turns: 3, isGemini: true },
    { key: 'custom:kimi1', label: 'Kimi K3.2 Flash', modelId: 'kimi-k3.2-flash', role: 'executor', lastContextUsed: 192500, contextWindow: 500000, inputTokens: 185000, outputTokens: 7500, totalTokens: 192500, turns: 5, isGemini: false },
  ];
  const analysis = rt._analyzeTrajectory({ trajectorySlice: { generatorMetadatasInSlice: [], stepsInSlice: [] } }, [], stateObj.customModels, stateObj, routerUsage, { usedTokens: 193100, maxTokens: 256000 });
  assert.equal(analysis.orchestratorContext.usedTokens, 348100, 'Orchestrator bar uses Gemini Neon orchestrator context (348.1K), NOT executor/summary last step');
  assert.equal(analysis.orchestratorContext.maxTokens, 256000, 'Orchestrator bar respects Окно (O) = 256K limit');
  assert.equal(analysis.executorContext.usedTokens, 192500, 'Executor bar uses Kimi context (192.5K)');
  assert.equal(analysis.executorContext.maxTokens, 500000);

  const dualPanel = renderDeepElement(rt._DualContextPanel({ summary: { usedTokens: 193100, maxTokens: 256000 }, analysis, hubState: stateObj, modelOptions: [] }));
  const oBar = findAllByTestId(dualPanel, 'agava-context-orchestrator-bar')[0];
  const eBar = findAllByTestId(dualPanel, 'agava-context-executor-bar')[0];
  function collectStrings(node, out = []) {
    if (typeof node === 'string') out.push(node);
    else if (node && typeof node === 'object') for (const c of (node.children || [])) collectStrings(c, out);
    return out;
  }
  const oText = collectStrings(oBar).join(' ');
  const eText = collectStrings(eBar).join(' ');
  assert.ok(oText.includes('348.1K') && oText.includes('256K'), 'Orchestrator bar renders 348.1K / 256K, got: ' + oText);
  assert.ok(eText.includes('192.5K') && eText.includes('500K'), 'Executor bar renders 192.5K / 500K, got: ' + eText);

  // O / E badges in Models in this chat (test via _analyzeTrajectory role tags on models).
  const oModel = analysis.models.find(m => m.role === 'orchestrator');
  const eModel = analysis.models.find(m => m.role === 'executor');
  assert.ok(oModel && /Gemini Neon/.test(oModel.label), 'Orchestrator model tagged with role orchestrator (badge O)');
  assert.ok(eModel && /Kimi|kimi/.test(eModel.label), 'Executor model tagged with role executor (badge E)');
});

test('v3.0.0 uniform 6px gaps, adaptive Orchestrator height, unclipped Usage popups, and honest >100% quota UI', () => {
  const menuRtSrc = fs.readFileSync(path.join(__dirname, '../src/core/patches/model-menu-runtime.js'), 'utf8');
  assert.ok(menuRtSrc.includes('var SUBPANEL_GAP_PX = 6;'), 'SUBPANEL_GAP_PX = 6 constant defined');
  assert.ok(menuRtSrc.includes('offset: SUBPANEL_RM_OFFSET'), 'SUBPANEL_RM_OFFSET applied to D.RM flyouts');
  assert.ok(menuRtSrc.includes('offset: ORCH_SUBPANEL_RM_OFFSET'), 'ORCH_SUBPANEL_RM_OFFSET applied to nested role effort');
  assert.ok(menuRtSrc.includes("maxHeight: 'min(440px, calc(100dvh - 200px))'"), 'Orchestrator scroll list maxHeight ceiling raised to 440px');
  assert.ok(menuRtSrc.includes('computeRoleListHeightPx'), 'Orchestrator scroll list uses fixed shared height across tabs');
  assert.equal(menuRtSrc.includes('flex-1 overflow-y-auto'), false, 'No flex-1 stretching on Orchestrator scroll list');

  const ctxBundle = [
    `(function(){'use strict';`,
    `var I=globalThis.React;var Ctx=(0,I.createContext)(null);`,
    `function YAa(a){var b=VAa(a.window);return b?b.kind==="timed"?"5h limit":b.kind==="daily"?"Daily limit":"Weekly limit":a.displayName}`,
    `var x={fn:function(q){return q.choice.case==="model"?z.modelOrAlias.choice.value:J.Model.UNSPECIFIED},supportedMimeTypes:new Map()};`,
    `var BX=()=>{var r=(0,I.useContext)(Ctx);if(!r)throw Error("Missing ModelSelectorProvider");return r};`,
    `function cPc({scope:a,upgrade:b}){var c=YOc(a),d=Ll();({data:a}=$D.endpoints.getModelQuota.useQueryState(c));return I.createElement("div",{"data-testid":"model-quota-panel"})}`,
    `function U8d(a){return a<1E3?String(a):a<1E6?"K":"M"}`,
    `function X8d(a){a=zJ(a);return Nl(a,{selector:S8d,equalityFn:T8d})}`,
    `function Z8d({conversationId:a}){var b=X8d(a),c=BE();var d=HX(a);c=c?d:void 0;d=!0;var k=50;return I.createElement(AU,{className:"w-80 !p-0",scrollable:!0,"data-testid":"context-usage-popover"},I.createElement(a9d,{summary:b,percent:k}),d&&I.createElement(b9d,{quotaScope:c}))}`,
    `function a9d(){return null}function b9d(){return null}`,
    `function XBd(c){return I.createElement($M,null,I.createElement(aN,{"data-testid":"model-selector-view-usage"}),I.createElement(SM,{side:"right",align:"start",className:"w-80 max-h-80"},I.createElement(dPc,{upgrade:c})))}`,
    `var cascadeApi={deleteCascadeTrajectory:async z=>n(async B=>{var x=1;try{await B(z)}finally{x=0}})};`,
    `})();`,
  ].join('');
  const ctxPatched = patchContextUsage(ctxBundle);
  assert.ok(ctxPatched.includes('className:"w-80 !p-0",scrollable:!1,style:{maxHeight:"min(calc(100dvh - 48px), var(--available-height, calc(100dvh - 48px)))",overflowY:"auto"},"data-testid":"context-usage-popover"'), 'Context popover uses scrollable:!1 and soft viewport maxHeight');
  assert.equal(ctxPatched.includes('scrollable:!0,"data-testid":"context-usage-popover"'), false, 'Artificial max-h-96 scroll wrapper disabled');
  assert.equal(ctxPatched.includes('32rem'), false, 'No 32rem maxHeight clamp remains');
  assert.ok(ctxPatched.includes('offset:(typeof AgavaHub!=="undefined"&&AgavaHub.SUBPANEL_RM_OFFSET)||11'), 'View Usage submenu offset matches SUBPANEL_RM_OFFSET');
  assert.ok(ctxPatched.includes('try{AgavaContextUsage.notifyChatDeleted(z)}catch(e){}'), 'deleteCascadeTrajectory hook calls notifyChatDeleted');
  assert.doesNotThrow(() => new vm.Script(ctxPatched));

  const ctxRtSrc = fs.readFileSync(path.join(__dirname, '../src/core/patches/context-usage-runtime.js'), 'utf8');
  assert.equal(ctxRtSrc.includes('max-h-44'), false, 'No inner max-h-44 clamp on model usage list');
  assert.equal(ctxRtSrc.includes('32rem'), false, 'No 32rem in context-usage runtime');

  const { ReactLib } = makeHookReact();
  const stateObj = { language: 'ru', customModels: [], orchestrator: {} };
  const factory = vm.runInNewContext(`(${ctxRtSrc})`, {
    console, Date, Math, Number, String, Object, Array, JSON, RegExp, setTimeout, clearTimeout,
    AgavaHub: { _getState: () => stateObj, subscribe: () => () => {}, getSnapshot: () => '1' },
  });
  const rt = factory({
    I: ReactLib,
    formatTokens: (n) => String(n),
    modelEnum: { Model: { UNSPECIFIED: 0 } },
  });

  function collectStrings(node, out = []) {
    if (node === null || node === undefined || node === false || node === true) return out;
    if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out; }
    if (Array.isArray(node)) { for (const c of node) collectStrings(c, out); return out; }
    if (typeof node === 'object') {
      if (node.props && node.props.children !== undefined) collectStrings(node.props.children, out);
      if (node.children) collectStrings(node.children, out);
    }
    return out;
  }

  const quotaTree = rt._ChatQuotaSpendSection({
    googleQuota: {
      gemini: { spent5hPct: 125, spentWeeklyPct: 12 },
      claude: { spent5hPct: 0, spentWeeklyPct: 3.5 },
    },
  });
  const allText = collectStrings(quotaTree).join(' ');
  assert.ok(allText.includes('Gemini в этом чате'), 'RU Gemini label rendered');
  assert.ok(allText.includes('5ч: 125%'), '125% rendered honestly without clamping to 100%');
  assert.ok(allText.includes('Неделя: 12%'), 'Weekly spend rendered');
  assert.ok(allText.includes('Claude в этом чате'), 'Claude row rendered when weekly non-zero');
  assert.ok(allText.includes('Неделя: 3.5%'), 'Decimal weekly Claude spend formatted to 0.1%');
  const claudeRow = findAllByTestId(quotaTree, 'agava-chat-quota-claude')[0];
  assert.ok(claudeRow, 'Claude testid present');
  assert.ok(collectStrings(claudeRow).join(' ').includes('5ч: 0%'), 'Zero 5h bucket shown honestly as 5ч: 0% on Claude row when Claude has spend');

  assert.equal(rt._ChatQuotaSpendSection({ googleQuota: { gemini: { spent5hPct: 0, spentWeeklyPct: 0 }, claude: { spent5hPct: 0, spentWeeklyPct: 0 } } }), null, 'Returns null when all quotas zero');

  const gemOnly = rt._ChatQuotaSpendSection({ googleQuota: { gemini: { spent5hPct: 0, spentWeeklyPct: 4.25 }, claude: { spent5hPct: 0, spentWeeklyPct: 0 } } });
  assert.equal(findAllByTestId(gemOnly, 'agava-chat-quota-claude').length, 0, 'Claude row omitted when all Claude buckets are zero');
  assert.equal(rt._formatQuotaPctText(0.5), '0.5%', 'Small non-zero fraction shows 0.5% rather than fake <1%');
});

test('v3.0.0 Visual showChatGoogleLimits toggle hides Google limits block in ChatQuotaSpendSection, Usage popover and View Usage', async (t) => {
  // 1) Markup & i18n
  const html = fs.readFileSync(path.join(__dirname, '../src/core/ui/index.html'), 'utf8');
  assert.ok(html.includes('id="ui-show-chat-google-limits"'), 'Visual page contains #ui-show-chat-google-limits checkbox');
  assert.ok(html.includes('data-i18n="showChatGoogleLimitsLabel"') && html.includes('data-i18n="showChatGoogleLimitsHelp"'), 'Localized label & help keys wired');

  const i18nSrc = fs.readFileSync(path.join(__dirname, '../src/core/ui/i18n.js'), 'utf8');
  assert.ok(i18nSrc.includes("showChatGoogleLimitsLabel: ['Show Google limits in chat', 'Показывать расход лимитов Google в чате']"), 'Exact EN and RU toggle labels present');

  const rendererSrc = fs.readFileSync(path.join(__dirname, '../src/core/ui/renderer.js'), 'utf8');
  assert.ok(rendererSrc.includes("saveVisualUiSetting('showChatGoogleLimits'"), 'renderer.js persists showChatGoogleLimits via saveVisualUiSetting');

  const embeddedSrc = fs.readFileSync(path.join(__dirname, '../src/core/embedded.cjs'), 'utf8');
  assert.ok(embeddedSrc.includes('showChatGoogleLimits: s.showChatGoogleLimits !== false') && embeddedSrc.includes('showChatGoogleLimits: saved.showChatGoogleLimits !== false'), 'embedded.cjs IPC get/save includes showChatGoogleLimits');

  // 2) Runtime component + both popups
  const ctxRtSrc = fs.readFileSync(path.join(__dirname, '../src/core/patches/context-usage-runtime.js'), 'utf8');
  const stateObj = {
    language: 'en',
    customModels: [],
    orchestrator: {},
    showChatGoogleLimits: true,
    uiSettings: { showChatGoogleLimits: true },
  };
  const mkShim = () => {
    const slots = [];
    let cursor = 0;
    let pendingEffects = [];
    const allCleanups = [];
    const api = {
      Fragment: 'Fragment',
      _resetCursor() { cursor = 0; pendingEffects = []; },
      _flushEffects() {
        const batch = pendingEffects.slice();
        pendingEffects = [];
        for (const ef of batch) {
          const clean = ef();
          if (typeof clean === 'function') allCleanups.push(clean);
        }
        return batch.length;
      },
      _runAllCleanups() { for (const c of allCleanups.splice(0)) { try { c(); } catch {} } },
      createElement(type, props, ...children) {
        return { type, props: props || {}, children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false) };
      },
      useState(initial) {
        const idx = cursor++;
        if (!(idx in slots)) slots[idx] = typeof initial === 'function' ? initial() : initial;
        return [slots[idx], (next) => { slots[idx] = typeof next === 'function' ? next(slots[idx]) : next; }];
      },
      useRef(initial) {
        const idx = cursor++;
        if (!(idx in slots)) slots[idx] = { current: initial };
        return slots[idx];
      },
      useEffect(fn) { pendingEffects.push(fn); cursor++; },
      useMemo(fn) { cursor++; return fn(); },
      useSyncExternalStore(_sub, getSnap) { cursor++; return typeof getSnap === 'function' ? getSnap() : null; },
      useContext() { cursor++; return null; },
      Component: null,
    };
    return api;
  };
  const shim = mkShim();
  t.after(() => shim._runAllCleanups());
  const fakeFetch = () => Promise.resolve({
    ok: true,
    json: () => Promise.resolve({
      ok: true,
      models: [{ key: 'native:gemini-4-neon', label: 'Gemini Neon', source: 'native', isGemini: true, maxTokens: 512000, contextWindow: 512000 }],
      googleQuota: { gemini: { spent5hPct: 12.5, spentWeeklyPct: 3.1 }, claude: { spent5hPct: 0, spentWeeklyPct: 0 } },
      nativeFamilies: { gemini: true, claude: false },
    }),
  });
  const factory = vm.runInNewContext(`(${ctxRtSrc})`, {
    console, Date, Math, Number, String, Object, Array, JSON, RegExp, setTimeout, clearTimeout, setInterval, clearInterval,
    fetch: fakeFetch,
    AgavaHub: { _getState: () => stateObj, subscribe: () => () => {}, getSnapshot: () => JSON.stringify(stateObj) },
  });
  const rt = factory({
    I: shim,
    summaryComp: (p) => ({ type: 'div', props: { 'data-testid': 'native-summary', ...p }, children: [] }),
    quotaComp: () => ({ type: 'div', props: { 'data-testid': 'native-quota' }, children: [] }),
    usageHook: () => ({ usedTokens: 1200, maxTokens: 10000 }),
    formatTokens: (n) => String(n),
    modelEnum: { Model: { UNSPECIFIED: 0 } },
  });

  function renderFull(node, depth = 0) {
    if (node === null || node === undefined || node === false || node === true) return null;
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(n => renderFull(n, depth + 1)).filter(x => x !== null);
    if (typeof node.type === 'function') {
      return renderFull(node.type(Object.assign({}, node.props || {}, { children: node.children })), depth + 1);
    }
    if (node.type === 'Fragment') return renderFull(node.children, depth + 1);
    const kids = (node.children && node.children.length ? node.children : (node.props && node.props.children !== undefined ? [node.props.children] : []));
    return { type: node.type, props: node.props || {}, children: kids.map(k => renderFull(k, depth + 1)) };
  }

  function renderPopupSync(kind) {
    shim._resetCursor();
    const tree = kind === 'pop'
      ? rt.renderPopoverContent({ conversationId: 'gl-chat-fixed', summary: { usedTokens: 1200, maxTokens: 10000 }, percent: 12, showQuota: true })
      : rt.renderViewUsageContent({ renderNative: () => null });
    return renderFull(tree);
  }

  async function warmCache() {
    for (let i = 0; i < 4; i++) {
      renderPopupSync('pop');
      shim._flushEffects();
      await new Promise(r => setTimeout(r, 10));
    }
  }

  const quotaProps = {
    googleQuota: { gemini: { spent5hPct: 12.5, spentWeeklyPct: 3.1 }, claude: { spent5hPct: 0, spentWeeklyPct: 0 } },
    nativeFamilies: { gemini: true, claude: false },
    models: [{ key: 'native:gemini-4-neon', label: 'Gemini Neon', source: 'native', isGemini: true }],
  };

  // Default ON (also when keys absent).
  assert.ok(rt._ChatQuotaSpendSection(quotaProps), 'ChatQuotaSpendSection visible by default');
  stateObj.showChatGoogleLimits = undefined;
  stateObj.uiSettings = {};
  assert.equal(rt._shouldShowChatGoogleLimits(), true, 'Default showChatGoogleLimits is true when omitted from config/state');
  assert.ok(rt._ChatQuotaSpendSection(quotaProps), 'Default ChatQuotaSpendSection visible when omitted from state');

  // Warm routerUsageCache for 'gl-chat-fixed' once.
  await warmCache();

  const popOnDefault = renderPopupSync('pop');
  assert.equal(findAllByTestId(popOnDefault, 'agava-chat-quota-spend').length, 1, 'Usage popover shows Google limits block by default');
  const vuOnDefault = renderPopupSync('vu');
  assert.equal(findAllByTestId(vuOnDefault, 'agava-chat-quota-spend').length, 1, 'View Usage > shows Google limits block by default');

  // OFF via top-level or uiSettings -> hidden in section, Usage popover and View Usage.
  for (const stOff of [
    { ...stateObj, showChatGoogleLimits: false, uiSettings: { showChatGoogleLimits: false } },
    { language: 'en', customModels: [], orchestrator: {}, uiSettings: { showChatGoogleLimits: false } },
    { language: 'en', customModels: [], orchestrator: {}, showChatGoogleLimits: false, uiSettings: {} },
  ]) {
    Object.keys(stateObj).forEach(k => delete stateObj[k]);
    Object.assign(stateObj, stOff);
    assert.equal(rt._shouldShowChatGoogleLimits(), false);
    assert.equal(rt._ChatQuotaSpendSection(quotaProps), null, 'ChatQuotaSpendSection returns null when showChatGoogleLimits=false');

    const popTree = renderPopupSync('pop');
    assert.equal(findAllByTestId(popTree, 'agava-chat-quota-spend').length, 0, 'Usage popover (AgavaContextPopoverBody) hides agava-chat-quota-spend when OFF');

    const vuTree = renderPopupSync('vu');
    assert.equal(findAllByTestId(vuTree, 'agava-chat-quota-spend').length, 0, 'View Usage > (ExtendedChatSection) hides agava-chat-quota-spend when OFF');
  }

  // Back ON -> visible in section, Usage popover and View Usage.
  stateObj.showChatGoogleLimits = true;
  stateObj.uiSettings = { showChatGoogleLimits: true };
  assert.equal(rt._shouldShowChatGoogleLimits(), true);
  assert.ok(rt._ChatQuotaSpendSection(quotaProps), 'ChatQuotaSpendSection restored when toggled back ON');
  const popOn = renderPopupSync('pop');
  assert.equal(findAllByTestId(popOn, 'agava-chat-quota-spend').length, 1, 'Usage popover shows Google limits block again when ON');
  const vuOn = renderPopupSync('vu');
  assert.equal(findAllByTestId(vuOn, 'agava-chat-quota-spend').length, 1, 'View Usage > shows Google limits block again when ON');
});
test('antigravity-control path scoping and EPERM lock timeout report concise lock holder and never touch unrelated processes', async () => {
  assert.equal(normalizeInstallRoot('C:\\Apps\\AG\\resources'), 'C:\\Apps\\AG');
  assert.equal(normalizeInstallRoot('c:/apps/ag/'), 'c:\\apps\\ag');
  const prefixes = installRootPrefixes('C:\\Apps\\AG');
  assert.ok(prefixes[0].toLowerCase().endsWith('apps\\ag\\'));

  const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-lock-test-'));
  try {
    const asarPath = path.join(targetDir, 'app.asar');
    fs.writeFileSync(asarPath, 'fixture-asar');
    assert.equal(isAsarUnlocked(asarPath), true);

    const gracefulPids = [];
    const forcedPids = [];
    await assert.rejects(
      () => stopAntigravity({
        installDir: targetDir,
        asarPath,
        platform: 'win32',
        pollMs: 10,
        gracefulMs: 10,
        timeoutMs: 40,
        findPidsImpl: () => [{ pid: 43210, name: 'Antigravity.exe' }],
        gracefulCloseImpl: pids => { gracefulPids.push(...pids); },
        killPidImpl: pid => { forcedPids.push(pid); },
        isUnlockedImpl: () => false,
        findLockersImpl: () => [{ pid: 43210, name: 'Antigravity.exe' }],
      }),
      err => {
        assert.match(err.message, /EPERM/);
        assert.match(err.message, /Locked by: Antigravity\.exe \(PID 43210\)/);
        return true;
      },
    );
    assert.ok(gracefulPids.includes(43210));
    assert.ok(forcedPids.includes(43210));
  } finally {
    fs.rmSync(targetDir, { recursive: true, force: true });
  }
});
