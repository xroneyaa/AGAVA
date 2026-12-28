'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const uiDir = path.join(__dirname, '../src/core/ui');

test('orchestrator UI uses 3 compact Model access multiselectors (no matrix table), no duplicate role chips, and manual Hub patch toggle', () => {
  const html = fs.readFileSync(path.join(uiDir, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(uiDir, 'style.css'), 'utf8');
  const rvCss = fs.readFileSync(path.join(uiDir, 'route-visualizer.css'), 'utf8');
  const i18n = require(path.join(uiDir, 'i18n.js'));

  // 1a: remove-settings-models must not exist.
  assert.equal(fs.existsSync(path.join(__dirname, '../src/core/patches/remove-settings-models.cjs')), false);

  // 3a: No duplicate .model-role chips in model template; single 3-switch group exists.
  assert.equal(html.includes('class="model-role"'), false);
  assert.ok(html.includes('class="model-enabled-in-selector"'));
  assert.ok(html.includes('class="model-allow-orchestrator"'));
  assert.ok(html.includes('class="model-allow-executor"'));

  // 6a: Manual Hub patch toggle exists.
  assert.ok(html.includes('id="orchestrator-hub-patch-enabled"'));

  // Model access: 3 compact multiselectors, old matrix table removed.
  for (const role of ['menu', 'orchestrator', 'executor']) {
    assert.ok(html.includes(`data-ms-role="${role}"`), `Missing multiselector ${role}`);
    assert.ok(html.includes(`id="ma-trigger-${role}"`), `Missing trigger ${role}`);
    assert.ok(html.includes(`id="ma-dropdown-${role}"`), `Missing dropdown ${role}`);
    assert.ok(html.includes(`id="ma-count-${role}"`), `Missing counter ${role}`);
  }
  for (const stale of ['orch-matrix-wrap', 'orch-matrix-custom', 'orch-matrix-native', 'orchestrator-custom-models', 'orchestrator-native-models']) {
    assert.equal(html.includes(stale), false, `Old matrix markup still present: ${stale}`);
  }
  assert.match(css, /\.ma-ms-list\s*\{[^}]*display:\s*grid/);
  assert.match(css, /\.ma-ms-dropdown\s*\{[^}]*position:\s*fixed[^}]*overflow-y:\s*auto/);
  assert.match(css, /\.ma-ms-chevron/);
  assert.match(css, /rotate\(180deg\)/);
  assert.match(css, /text-overflow:\s*ellipsis/);
  assert.ok(css.includes('var(--primary, var(--accent))'), 'Dropdown active accent uses var(--primary, var(--accent))');

  // 5a & theme compliance: zero var(--border) or hardcoded #16181d / #e6e9f0 / #fff.
  assert.equal(css.includes('var(--border'), false);
  assert.equal(css.includes('color: #fff;'), false);
  assert.equal(rvCss.includes('#16181d'), false);
  assert.equal(rvCss.includes('#e6e9f0'), false);
  assert.equal(rvCss.includes('#1b1e25'), false);
  assert.equal(rvCss.includes('#7cc7ff'), false);
  assert.ok(rvCss.includes('var(--panel)'));
  assert.ok(rvCss.includes('var(--foreground)'));
  assert.ok(rvCss.includes('var(--accent)'));
  assert.ok(rvCss.includes('var(--on-accent)'));

  // Every i18n key added in 2.2.0 must have both EN and RU strings.
  for (const key of ['orchHubPatchLabel', 'orchHubPatchHelp', 'orchMatrixColModel', 'orchContextOrchLabel', 'orchContextExecLabel', 'orchContextAutoShort', 'orchContextMaxHint', 'orchContextStatusPair', 'contextPresetsAria', 'contextPresetMax', 'detectedContextHint']) {
    assert.ok(Array.isArray(i18n.copy[key]) && i18n.copy[key].length === 2, `Missing i18n pair for ${key}`);
    assert.ok(i18n.copy[key][0].length > 0 && i18n.copy[key][1].length > 0, `Empty i18n string for ${key}`);
  }
});

test('model-menu-runtime has RU/EN i18n, fixed flyout height, native row layout, and no fake unicode gear icon', () => {
  const rt = fs.readFileSync(path.join(__dirname, '../src/core/patches/model-menu-runtime.js'), 'utf8');
  assert.equal(rt.includes("'⚙'"), false);
  assert.ok(rt.includes("tr('Auto', 'Авто')"));
  assert.ok(rt.includes("tr('Custom API', 'Свои API')"));
  assert.ok(rt.includes("data-agava-role-item"));
  assert.ok(rt.includes("agava-role-effort-list"));
  assert.ok(rt.includes("ReactLib.createElement(D.MBd, { variant: 'submenu' })"));
  assert.ok(rt.includes("ReactLib.createElement(D.ZM,"));
  assert.equal(rt.includes("renderNativeEffortFlyoutPanel"), false);
  assert.equal(rt.includes("agava-role-effort-toggle"), false);
  assert.equal(rt.includes("Applies to new chats"), false);
  assert.equal(rt.includes("Применится в новом чате"), false);
  assert.ok(rt.includes("matchCm && matchCm.cm ? Number(matchCm.cm.contextWindow)"));
  assert.ok(rt.includes("anchor: virtualAnchorRef.current"));
  assert.ok(rt.includes("bottom: 'auto'"));
  assert.ok(rt.includes("Math.min(440,"));
});

test('embedded model popover isolates click, focusout, and typing events from parent Antigravity menu', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/core/embedded.cjs'), 'utf8');
  assert.ok(src.includes("popHost.setAttribute('role', 'dialog')"));
  assert.ok(src.includes("popHost.setAttribute('data-window-controls', '')"));
  assert.ok(src.includes('isRelatedTargetInsidePopover'));
  assert.ok(src.includes("'beforeinput'"));
  assert.ok(src.includes("for (const evt of ['keydown', 'keyup', 'keypress'])"));
  assert.ok(src.includes("if (ev.key === 'Enter')"));
});

test('route-visualizer exposes Context badge instead of removed Settings badge and supports disabled state', () => {
  const rv = require(path.join(uiDir, 'route-visualizer.js'));
  assert.equal(rv.t('en', 'contextUsage'), 'Context');
  assert.equal(rv.t('ru', 'contextUsage'), 'Контекст');
  assert.equal(rv.t('en', 'patchOff'), 'OFF');
  assert.equal(rv.t('ru', 'patchOff'), 'ВЫКЛ');
});

test('route-visualizer stops polling immediately on destroy/unmount', async () => {
  const rv = require(path.join(uiDir, 'route-visualizer.js'));
  const makeEl = (tag) => {
    const el = {
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      attrs: {},
      children: [],
      listeners: {},
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k]; },
      append(...nodes) { this.children.push(...nodes); },
      replaceChildren(...nodes) { this.children = nodes; },
      addEventListener(ev, fn) { this.listeners[ev] = fn; },
    };
    return el;
  };
  const doc = { createElement: makeEl, defaultView: null };
  const host = makeEl('div');
  host.ownerDocument = doc;

  let calls = 0;
  const origSetInterval = global.setInterval;
  const origClearInterval = global.clearInterval;
  let capturedTick = null;
  let cleared = false;
  global.setInterval = (fn) => { capturedTick = fn; return { id: 1, unref() {} }; };
  global.clearInterval = () => { cleared = true; };
  try {
    const handle = rv.mount(host, {
      bridge: {
        getRouteTelemetry: async () => {
          calls += 1;
          return { entries: [], hubMode: 'orchestrator', patchStatus: { menu: 'active', contextUsage: 'active' } };
        },
      },
      getLanguage: () => 'en',
    });
    assert.equal(calls, 1);
    assert.equal(typeof capturedTick, 'function');
    handle.destroy();
    assert.equal(cleared, true);
    capturedTick();
    assert.equal(calls, 1);
  } finally {
    global.setInterval = origSetInterval;
    global.clearInterval = origClearInterval;
  }
});

test('model-menu-patch resolveMenuSymbols dynamically resolves mutated minified identifiers', () => {
  const vm = require('node:vm');
  const { resolveMenuSymbols, patchModelMenu, MODEL_MENU_PATCH_MARKER } = require('../src/core/patches/model-menu-patch.cjs');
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
    `})();`;

  const syms = resolveMenuSymbols(bundle);
  assert.equal(syms.I, 'Rx_');
  assert.equal(syms.uX, 'IsOrchRow_');
  assert.equal(syms.vX, 'FilterRoles_');
  assert.equal(syms.BX, 'UseMS_');
  assert.equal(syms.QBd, 'RowComp_');
  assert.equal(syms.RBd, 'GroupComp_');
  assert.equal(syms.wOc, 'EffIdx_');
  assert.equal(syms.SM, 'MenuItem_');
  assert.equal(syms.WM, 'Sep_');

  const patched = patchModelMenu(bundle);
  assert.ok(patched.includes(MODEL_MENU_PATCH_MARKER));
  assert.doesNotThrow(() => new vm.Script(patched));
});
