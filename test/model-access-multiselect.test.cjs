'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { parse, settle } = require('./helpers/desktop-dom.cjs');

const ROOT = path.resolve(__dirname, '..');
const uiDir = path.join(ROOT, 'src/core/ui');

function makeBridge(stateOverrides = {}) {
  const calls = [];
  let runtimeListener = null;
  const profiles = [
    {
      id: 'p1', name: 'Cheapvibecode', baseUrl: 'https://cheapvibecode.example/v1', enabled: true,
      models: [
        { id: 'm-kimi', model: 'kimi-k3.2-flash(cheapvibecode)', label: 'kimi-k3.2-flash(cheapvibecode)', enabled: true, enabledInSelector: true, allowAsOrchestrator: true, allowAsExecutor: true },
        { id: 'm-ds', model: 'deepseek-v4.1-flash-1214', label: 'deepseek-v4.1-flash-1214', enabled: true, enabledInSelector: false, allowAsOrchestrator: true, allowAsExecutor: false },
      ],
    },
    {
      id: 'p2', name: 'TokenRouter', baseUrl: 'https://tokenrouter.example/v1', enabled: true,
      models: [
        { id: 'm-qwen', model: 'qwen4-35b-a3b', label: 'Qwen4 35B', enabled: true, enabledInSelector: true, allowAsOrchestrator: false, allowAsExecutor: true },
      ],
    },
  ];
  let orch = {
    enabled: false, executorSlot: '', executorModelId: '', orchestratorModelId: 'gemini-4-neon',
    nativeModels: { 'gemini-4-carbon': { allowAsOrchestrator: true, allowAsExecutor: true, enabledInSelector: false } },
    reasoningEffort: '', orchestratorEffort: '', executorEffort: '',
    routeLogEnabled: true, stripReasoningContent: true, injectFetchConfigRoles: true,
    hubPatchEnabled: true, contextWindowLimit: 0, orchestratorContextLimit: 0, executorContextLimit: 0,
    ...(stateOverrides.orchestrator || {}),
  };
  const bridge = {
    initial: async () => ({
      embedded: true, version: '3.0.0', runtimeVersion: '3.0.0', language: 'en',
      profiles: JSON.parse(JSON.stringify(profiles)), orchestrator: orch, stockCatalogModels: [],
      uiSettings: { hideUpgradeBanner: false, hideClaudeQuota: false },
      hotkey: { hotkey: 'F8', allowedHotkeys: ['F8'] },
    }),
    getUiSettings: async () => ({ hideUpgradeBanner: false, hideClaudeQuota: false }),
    saveUiSettings: async patch => ({ hideUpgradeBanner: false, hideClaudeQuota: false, ...patch }),
    getOrchestrator: async () => orch,
    saveOrchestrator: async input => { calls.push(['saveOrchestrator', input]); orch = JSON.parse(JSON.stringify(input)); return orch; },
    setModelFlags: async (profileId, modelId, flags) => {
      calls.push(['setModelFlags', profileId, modelId, flags]);
      const p = profiles.find(x => x.id === profileId);
      const m = p.models.find(x => x.id === modelId);
      Object.assign(m, flags, { roles: ['chat', ...(flags.allowAsExecutor ? ['executor'] : []), ...(flags.allowAsOrchestrator ? ['orchestrator'] : [])] });
      return JSON.parse(JSON.stringify(profiles));
    },
    getRouteTelemetry: async () => ({ entries: [] }),
    status: async () => ({ runtimeVersion: '3.0.0' }),
    setLanguage: async () => {},
    onRuntimeEvent: fn => { runtimeListener = fn; return () => { runtimeListener = null; }; },
    onOverlayState: () => () => {},
    emitRuntime: ev => { if (runtimeListener) runtimeListener(ev); },
  };
  return { bridge, calls, getOrch: () => orch };
}

async function bootUi(bridge) {
  const document = parse(fs.readFileSync(path.join(uiDir, 'index.html'), 'utf8'));
  const events = new EventEmitter();
  const window = {
    document, bridge, innerWidth: 1080, innerHeight: 780, confirm: () => true,
    addEventListener: (n, f) => events.on(n, f),
    requestAnimationFrame: fn => setImmediate(fn), cancelAnimationFrame: () => {},
  };
  const context = vm.createContext({
    window, document, console, URL, Intl, Date, Map, Set, RangeError, Number, JSON, Object, Array, String,
    setTimeout, clearTimeout, setInterval, clearInterval,
    requestAnimationFrame: window.requestAnimationFrame, cancelAnimationFrame: window.cancelAnimationFrame,
    navigator: { clipboard: { writeText: async () => {} } },
  });
  for (const name of ['ui-helpers.js', 'i18n.js']) {
    vm.runInContext(fs.readFileSync(path.join(uiDir, name), 'utf8'), context, { filename: name });
  }
  window.BridgeUI = context.BridgeUI;
  window.BridgeI18n = context.BridgeI18n;
  vm.runInContext(fs.readFileSync(path.join(uiDir, 'renderer.js'), 'utf8'), context, { filename: 'renderer.js' });
  await settle();
  const click = async node => {
    node.dispatchEvent({ type: 'click', bubbles: true });
    await settle();
  };
  document.querySelector('[data-page="orchestrator"]').dispatchEvent({ type: 'click', bubbles: true });
  await settle();
  return { document, window, click };
}

test('Model access 3 multiselectors: open/close exclusivity, 2 groups + separator, toggle without closing, persistence, Escape & outside click', async () => {
  const { bridge, calls, getOrch } = makeBridge();
  const { document, click } = await bootUi(bridge);

  // 3 multiselectors exist, old matrix containers do not.
  assert.equal(document.querySelectorAll('#model-access-multiselect .ma-ms').length, 3);
  assert.equal(document.querySelector('#orchestrator-custom-models'), null);
  assert.equal(document.querySelector('#orchestrator-native-models'), null);
  assert.equal(document.querySelector('.orch-matrix-wrap'), null);

  // 6 stock (fallback STOCK_ROLE_CANDIDATES) + 3 custom = 9 items per dropdown.
  // Menu: gemini-4-carbon disabled in nativeModels + m-ds disabled in profile -> 7 / 9.
  assert.equal(document.querySelector('#ma-count-menu').textContent, '7 / 9');
  assert.equal(document.querySelector('#ma-count-orchestrator').textContent, '8 / 9'); // m-qwen allowAsOrchestrator=false
  assert.equal(document.querySelector('#ma-count-executor').textContent, '8 / 9'); // m-ds allowAsExecutor=false

  // Open Menu dropdown.
  await click(document.querySelector('#ma-trigger-menu'));
  const ddMenu = document.querySelector('#ma-dropdown-menu');
  assert.equal(ddMenu.hidden, false, 'Menu dropdown opened');
  assert.equal(document.querySelector('#ma-trigger-menu').getAttribute('aria-expanded'), 'true');
  assert.ok(document.querySelector('[data-ms-role="menu"]').className.includes('is-open'), 'Trigger wrap has is-open');
  assert.equal(ddMenu.parentElement, document.body, 'Open dropdown portaled to document.body so overflow never clips it');

  const groupLabels = Array.from(ddMenu.querySelectorAll('.ma-ms-group-label')).map(n => n.textContent);
  assert.deepEqual(groupLabels, ['Google / Stock', 'Custom API']);
  assert.ok(ddMenu.querySelector('[role="separator"]'), 'Separator between Stock and Custom groups exists');
  assert.equal(ddMenu.querySelectorAll('.ma-ms-option').length, 9);
  assert.ok(Array.from(ddMenu.querySelectorAll('.ma-ms-option-label')).some(n => n.textContent === 'kimi-k3.2-flash(cheapvibecode)'));
  assert.ok(Array.from(ddMenu.querySelectorAll('.ma-ms-option-provider')).some(n => n.textContent === 'Cheapvibecode'));

  // Click enabled stock option -> toggles OFF, calls saveOrchestrator, dropdown stays OPEN.
  const neonStock = ddMenu.querySelector('.ma-ms-option[data-stock-id="gemini-4-neon"]');
  assert.equal(neonStock.getAttribute('aria-selected'), 'true');
  await click(neonStock);
  assert.equal(document.querySelector('#ma-dropdown-menu').hidden, false, 'Dropdown still open after stock click');
  assert.equal(document.querySelector('#ma-trigger-menu').getAttribute('aria-expanded'), 'true');
  assert.equal(document.querySelector('#ma-count-menu').textContent, '6 / 9', 'Counter decremented after stock toggle');
  assert.ok(calls.some(c => c[0] === 'saveOrchestrator' && c[1].nativeModels['gemini-4-neon'] && c[1].nativeModels['gemini-4-neon'].enabledInSelector === false), 'Stock flag persisted via saveOrchestrator');
  assert.equal(document.querySelector('#ma-dropdown-menu').scrollTop >= 0, true);
  assert.equal(getOrch().nativeModels['gemini-4-neon'].enabledInSelector, false);

  // Click custom model option -> calls setModelFlags, stays OPEN, survives profiles-changed event.
  const kimiCustom = document.querySelector('#ma-dropdown-menu .ma-ms-option[data-custom-id="m-kimi"]');
  assert.equal(kimiCustom.getAttribute('aria-selected'), 'true');
  await click(kimiCustom);
  assert.equal(document.querySelector('#ma-dropdown-menu').hidden, false, 'Dropdown stays open after custom model click');
  const flagCalls = calls.filter(c => c[0] === 'setModelFlags' && c[1] === 'p1' && c[2] === 'm-kimi');
  assert.equal(flagCalls.length, 1);
  assert.equal(flagCalls[0][3].enabledInSelector, false, 'Only enabledInSelector toggled');
  assert.equal(flagCalls[0][3].allowAsOrchestrator, true, 'allowAsOrchestrator untouched');
  assert.equal(flagCalls[0][3].allowAsExecutor, true, 'allowAsExecutor untouched');
  assert.equal(document.querySelector('#ma-count-menu').textContent, '5 / 9');
  assert.equal(document.querySelector('#ma-dropdown-menu .ma-ms-option[data-custom-id="m-kimi"]').getAttribute('aria-selected'), 'false');

  // Simulate embedded runtime event profiles-changed -> must NOT close the open dropdown.
  bridge.emitRuntime({ type: 'profiles-changed', profiles: await bridge.initial().then(r => r.profiles) });
  await settle();
  assert.equal(document.querySelector('#ma-dropdown-menu').hidden, false, 'Dropdown stays open across profiles-changed event');
  assert.equal(document.querySelector('#ma-count-menu').textContent, '5 / 9');

  // Click Orchestrator trigger -> Menu closes, Orchestrator opens (only 1 open at a time).
  await click(document.querySelector('#ma-trigger-orchestrator'));
  assert.equal(document.querySelector('#ma-dropdown-menu').hidden, true, 'Menu dropdown closed when Orchestrator opens');
  assert.equal(document.querySelector('#ma-trigger-menu').getAttribute('aria-expanded'), 'false');
  assert.equal(document.querySelector('#ma-dropdown-orchestrator').hidden, false, 'Orchestrator dropdown opened');
  assert.equal(document.querySelector('#ma-trigger-orchestrator').getAttribute('aria-expanded'), 'true');
  const openDropdowns = Array.from(document.querySelectorAll('.ma-ms-dropdown')).filter(d => !d.hidden);
  assert.equal(openDropdowns.length, 1, 'Exactly 1 dropdown open');

  // Escape closes and returns focus to the trigger.
  document.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true });
  await settle();
  assert.equal(document.querySelector('#ma-dropdown-orchestrator').hidden, true, 'Escape closes dropdown');
  assert.equal(document.querySelector('#ma-trigger-orchestrator').getAttribute('aria-expanded'), 'false');
  assert.equal(document.activeElement, document.querySelector('#ma-trigger-orchestrator'), 'Focus returned to trigger after Escape');

  // Outside click closes.
  await click(document.querySelector('#ma-trigger-executor'));
  assert.equal(document.querySelector('#ma-dropdown-executor').hidden, false);
  await click(document.querySelector('#orchestrator-title'));
  assert.equal(document.querySelector('#ma-dropdown-executor').hidden, true, 'Outside click closes dropdown');

  // RU localization of trigger titles.
  const langSel = document.querySelector('#language');
  langSel.value = 'ru';
  langSel.dispatchEvent({ type: 'change', bubbles: true });
  await settle();
  assert.equal(document.querySelector('#ma-trigger-menu .ma-ms-title').textContent, 'Отображать в меню');
  assert.equal(document.querySelector('#ma-trigger-orchestrator .ma-ms-title').textContent, 'Отображать в Orchestrator');
  assert.equal(document.querySelector('#ma-trigger-executor .ma-ms-title').textContent, 'Отображать в Executor');
});
