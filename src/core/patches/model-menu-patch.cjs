'use strict';

const fs = require('fs');
const path = require('path');
const { getAllIconSpecs } = require('../ui/model-icons.cjs');

const MODEL_MENU_PATCH_MARKER = '/* agava-model-menu-patch-v1 */';
const MODEL_MENU_ANCHORS = Object.freeze({
  iife: "(function(){'use strict';",
  semanticLiterals: Object.freeze([
    'gemini-pro-orchestrator-',
    '"data-testid":"menu-item-check"',
    '"model-selector-effort-group-row"',
    'ORCHESTRATOR_MODEL:"orchestratorModel",ORCHESTRATOR_EXECUTOR_MODEL:"orchestratorExecutorModel"',
    'useSettings must be used within a SettingsContext.Provider',
    'Missing ModelSelectorProvider',
  ]),
});

const ID = '[A-Za-z_$][\\w$]{0,29}';

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function countOccurrences(text, needle) {
  if (!needle) return 0;
  let count = 0;
  let idx = 0;
  while ((idx = text.indexOf(needle, idx)) !== -1) {
    count += 1;
    idx += needle.length;
  }
  return count;
}

function replaceOnce(text, anchor, replacement, id) {
  if (typeof anchor !== 'string' || anchor.length === 0 || anchor.includes('\n') || countOccurrences(text, anchor) !== 1) {
    throw new Error('Model menu anchor mismatch: ' + id);
  }
  return text.replace(anchor, () => replacement);
}

function allIndices(text, sub) {
  const out = [];
  let i = 0;
  while ((i = text.indexOf(sub, i)) !== -1) {
    out.push(i);
    i += sub.length;
    if (out.length > 2000) break;
  }
  return out;
}

/**
 * Resolves current minified identifiers of the Hub bundle from stable semantic signatures.
 * No minified 2-3 letter name is hardcoded as a fixed assumption; every symbol is matched
 * by structure + string literal anchors and verified for uniqueness.
 *
 * @param {string} jsText full main.js source text
 * @returns {Record<string, any>} map of logical symbol keys -> actual identifier names
 */
function resolveMenuSymbols(jsText) {
  if (typeof jsText !== 'string' || jsText.length < 100) {
    throw new Error('Model menu anchor mismatch: bundle-empty');
  }

  function win(centerIdx, before, after) {
    return jsText.slice(Math.max(0, centerIdx - before), Math.min(jsText.length, centerIdx + after));
  }
  function matchOneIn(text, reStr, id) {
    const m = [...text.matchAll(new RegExp(reStr, 'g'))];
    if (m.length !== 1) throw new Error('Model menu anchor mismatch: symbol-' + id + '-count-' + m.length);
    return m[0];
  }
  function collectUnique(sub, before, after, reStr, id) {
    const idxs = allIndices(jsText, sub);
    if (idxs.length === 0 || idxs.length > 500) {
      throw new Error('Model menu anchor mismatch: symbol-' + id);
    }
    const found = new Map();
    for (const i of idxs) {
      const w = win(i, before, after);
      const m = new RegExp(reStr, 'g').exec(w);
      if (m) {
        const key = m.slice(1).join('|');
        if (!found.has(key)) found.set(key, { m, idx: i });
      }
    }
    if (found.size !== 1) {
      throw new Error('Model menu anchor mismatch: symbol-' + id + '-unique-' + found.size);
    }
    return [...found.values()][0];
  }

  const res = {};

  res.I = collectUnique('globalThis.React', 40, 120,
    `var\\s+(${ID})\\s*=\\s*globalThis\\.React\\s*;\\s*var\\s+${ID}\\s*=\\s*\\(0,\\s*\\1\\.createContext\\)\\(null\\)`, 'I').m[1];

  const txHit = collectUnique('gemini-pro-orchestrator-', 260, 80,
    `function\\s+(${ID})\\s*\\(\\s*(${ID})\\s*\\)\\s*\\{\\s*return\\s*\\2\\s*\\?\\s*\\2\\s*===\\s*"gemini-pro-coordinator"\\|\\|\\s*\\2\\s*===\\s*"gemini-pro-orchestrator"\\|\\|\\s*\\2\\s*\\.startsWith\\("gemini-pro-orchestrator-"\\)\\s*:\\s*!1\\s*\\}`, 'tX');
  const tXName = txHit.m[1];
  const uxM = new RegExp(`function\\s+(${ID})\\s*\\(\\s*(${ID})\\s*\\)\\s*\\{\\s*return\\s+${escapeRegExp(tXName)}\\(\\s*\\2\\?\\.modelId\\s*\\)\\s*\\}`, 'g')
    .exec(win(txHit.idx, 400, 400));
  if (!uxM) throw new Error('Model menu anchor mismatch: symbol-uX');
  res.uX = uxM[1];

  const vxM = collectUnique('c.orchestrators:c.executors', 220, 120,
    `function\\s+(${ID})\\s*\\(\\s*(${ID})\\s*,\\s*(${ID})\\s*,\\s*(${ID})\\s*=\\s*(${ID})\\s*\\)\\s*\\{var\\s+${ID}\\s*=\\s*new\\s+Set\\(\\s*\\3\\s*===\\s*"orchestrator"\\s*\\?\\s*\\4\\.orchestrators\\s*:\\s*\\4\\.executors\\s*\\)`, 'vX');
  res.vX = vxM.m[1];
  res.vXDefaultRoles = vxM.m[5];
  res.vXArgs = vxM.m[2] + ',' + vxM.m[3] + ',' + vxM.m[4];

  const vxHeadPos = jsText.indexOf(vxM.m[0]);
  const vFullSlice = (() => {
    const start = vxHeadPos;
    if (start < 0) return '';
    let depth = 0;
    let inStr = null;
    let esc = false;
    let started = false;
    const bodyStart = jsText.indexOf('{', start);
    for (let k = bodyStart; k < jsText.length && k < bodyStart + 2500; k++) {
      const ch = jsText[k];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === inStr) inStr = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
      if (ch === '{') { depth++; started = true; }
      else if (ch === '}') { depth--; if (started && depth === 0) return jsText.slice(start, k + 1); }
    }
    return '';
  })();
  if (!vFullSlice || allIndices(jsText, vFullSlice).length !== 1 || vFullSlice.includes('\n')) {
    throw new Error('Model menu anchor mismatch: vX-full');
  }
  res.vXFullSlice = vFullSlice;

  res.EOc = collectUnique('none|low|medium|high|xhigh|max', 40, 160,
    `(?:var\\s+|,)\\s*(${ID})\\s*=\\s*\\/-\\(none\\|low\\|medium\\|high\\|xhigh\\|max\\)\\(\\?:-effort\\)\\?\\$\\/`, 'EOc').m[1];

  res.BX = collectUnique('"Missing ModelSelectorProvider"', 200, 150,
    `(${ID})\\s*=\\s*\\(\\s*\\)\\s*=>\\s*\\{\\s*var\\s+(${ID})\\s*=\\s*\\(0,\\s*${ID}\\.useContext\\)\\(\\s*${ID}\\s*\\)\\s*;\\s*if\\s*\\(\\s*!\\2\\s*\\)\\s*throw\\s+Error\\(\\s*"Missing ModelSelectorProvider"\\s*\\)\\s*;\\s*return\\s+\\2\\s*\\}`, 'BX').m[1];

  const plM = collectUnique('useSettings must be used within a SettingsContext.Provider', 300, 700,
    `(?:var\\s+|,)\\s*(${ID})\\s*=\\s*\\(0,\\s*(${ID})\\.createContext\\)\\(\\s*void\\s+0\\s*\\)\\s*,\\s*(${ID})\\s*=\\s*\\(\\s*\\)\\s*=>\\s*\\{\\s*var\\s+(${ID})\\s*=\\s*\\(0,\\s*\\2\\.useContext\\)\\(\\s*\\1\\s*\\)\\s*;\\s*if\\s*\\(\\s*!\\4\\s*\\)\\s*throw\\s+Error\\(\\s*"useSettings must be used within a SettingsContext\\.Provider"\\s*\\)`, 'Pl').m;
  res.Pl = plM[1];
  const qlName = plM[3];
  const iPl = jsText.indexOf('useSettings must be used within a SettingsContext.Provider');
  const slM = matchOneIn(win(iPl, 0, 900),
    `(${ID})\\s*=\\s*\\(\\s*\\)\\s*=>\\s*\\{\\s*var\\s+(${ID})\\s*=\\s*${escapeRegExp(qlName)}\\(\\s*\\)\\s*;\\s*return\\s*\\(0,\\s*${ID}\\.useCallback\\)\\(\\(\\)\\s*=>\\s*\\2\\.getState\\(\\)\\s*,\\s*\\[\\s*\\2\\s*\\]\\s*\\)\\s*\\}`, 'Sl');
  res.Sl = slM[1];

  const needleIj = 'ORCHESTRATOR_MODEL:"orchestratorModel",ORCHESTRATOR_EXECUTOR_MODEL:"orchestratorExecutorModel"';
  const iIjArr = allIndices(jsText, needleIj);
  if (iIjArr.length !== 1) throw new Error('Model menu anchor mismatch: symbol-ij-literal');
  const iIj = iIjArr[0];
  const backIj = jsText.slice(Math.max(0, iIj - 10000), iIj);
  const lastOpenBrace = backIj.lastIndexOf('{');
  const beforeBrace = backIj.slice(Math.max(0, lastOpenBrace - 80), lastOpenBrace);
  const declMatch = new RegExp(`(?:var\\s+|,)\\s*(${ID})\\s*=\\s*$`).exec(beforeBrace);
  if (!declMatch) throw new Error('Model menu anchor mismatch: symbol-ij-decl');
  res.ij = declMatch[1];

  res.J = collectUnique('supportedMimeTypes:new Map', 400, 100,
    `choice\\.case==="model"\\?${ID}\\.modelOrAlias\\.choice\\.value\\s*:\\s*(${ID})\\.Model\\.UNSPECIFIED`, 'J').m[1];

  res.SM = collectUnique('"data-testid":"menu-item-check"', 3200, 60,
    `function\\s+(${ID})\\s*\\(\\s*\\{children:[\\s\\S]{0,3000}?"data-testid":"menu-item-check"`, 'SM').m[1];

  res.WM = collectUnique('"h-px bg-border my-1"', 220, 80,
    `function\\s+(${ID})\\s*\\(\\s*\\{\\s*className:\\s*${ID}\\s*\\}\\s*\\)\\s*\\{[^{}]{0,250}?"h-px bg-border my-1"`, 'WM').m[1];

  const efrIdxs = allIndices(jsText, '"model-selector-effort-group-row"');
  if (efrIdxs.length !== 1) throw new Error('Model menu anchor mismatch: effort-group-row');
  const iRow = efrIdxs[0];
  const qbdBody = win(iRow, 4200, 5200);
  const qbdHeadWin = win(iRow, 12000, 0);
  res.QBd = matchOneIn(qbdHeadWin,
    `(?:var\\s+|,)\\s*(${ID})\\s*=\\s*\\(\\s*\\{\\s*model:\\s*${ID}\\s*\\}\\s*\\)\\s*=>\\s*\\{var\\s*\\{setSelectedModel:`, 'QBd')[1];
  res.$M = matchOneIn(qbdBody,
    `${ID}\\.createElement\\(\\s*(${ID})\\s*,\\s*\\{\\s*selected:\\s*${ID}\\.baseActive\\s*,\\s*disabled:[^,]{1,60},\\s*"data-testid":\\s*"model-selector-effort-group-row"`, '$M')[1];
  res.ZM = matchOneIn(qbdBody,
    `return\\s+${ID}\\.createElement\\(\\s*(${ID})\\s*,\\s*\\{\\s*title:\\s*${ID}\\.effortGroup\\.base\\s*\\}`, 'ZM')[1];
  res.RM = matchOneIn(qbdBody,
    `${ID}\\.createElement\\(\\s*(${ID})\\s*,\\s*\\{\\s*side:\\s*"right"\\s*,\\s*align:\\s*"start"\\s*,\\s*className:\\s*"min-w-40 max-w-60"\\s*\\}`, 'RM')[1];
  const mbdMatch = new RegExp(`${ID}\\.createElement\\(\\s*(${ID})\\s*,\\s*\\{\\s*variant:\\s*"submenu"\\s*\\}\\)`).exec(qbdBody);
  res.MBd = mbdMatch ? mbdMatch[1] : null;
  const smEffMatches = [...qbdBody.matchAll(new RegExp(`${ID}\\.createElement\\(\\s*(${ID})\\s*,\\s*\\{\\s*key:[^,]{1,40},\\s*selected:[^,]{1,40},\\s*onClick:[\\s\\S]{0,150}?"model-selector-effort-option"`, 'g'))];
  const smEffNames = new Set(smEffMatches.map(m => m[1]));
  if (smEffNames.size > 1 || (smEffNames.size === 1 && !smEffNames.has(res.SM))) {
    throw new Error('Model menu anchor mismatch: SM-crosscheck');
  }

  const zxMatches = [...qbdBody.matchAll(new RegExp(`${ID}\\.createElement\\(\\s*(${ID})\\s*,\\s*\\{\\s*iconDetails:[^,]{1,40},\\s*reserveSlot:`, 'g'))];
  const zxNames = new Set(zxMatches.map(m => m[1]));
  if (zxNames.size !== 1) throw new Error('Model menu anchor mismatch: zX');
  res.zX = [...zxNames][0];

  const rbHit = collectUnique('"flex flex-col gap-px"', 80, 400,
    `(${ID})\\s*=\\s*\\(\\s*\\{\\s*group:\\s*(${ID})\\s*\\}\\s*\\)\\s*=>\\s*(${ID})\\.createElement\\(\\s*"div"\\s*,\\s*\\{\\s*className:\\s*"flex flex-col gap-px"\\s*\\}\\s*,\\s*\\2\\.options\\.map\\(\\s*(${ID})\\s*=>\\s*\\3\\.createElement\\(\\s*(${ID})\\s*,\\s*\\{\\s*key:\\s*\\4\\.label\\s*,\\s*model:\\s*\\4\\s*\\}\\s*\\)\\s*\\)\\s*\\)`, 'RBd');
  res.RBd = rbHit.m[1];
  if (rbHit.m[5] !== res.QBd) throw new Error('Model menu anchor mismatch: RBd-QBd-crosscheck');

  const qmapM = collectUnique('options.length>0&&', 120, 220,
    `(${ID})\\?(${ID})\\.map\\(\\s*(${ID})\\s*=>\\s*\\3\\.options\\.length\\s*>\\s*0\\s*&&\\s*(${ID})\\.createElement\\(\\s*(${ID})\\s*,\\s*\\{\\s*key:\\s*\\3\\.groupName\\s*,\\s*group:\\s*\\3\\s*\\}\\s*\\)\\s*\\)`, 'VBd-map');
  res.vbdAnchor = qmapM.m[0];
  res.vbdTVar = qmapM.m[1];
  res.vbdQVar = qmapM.m[2];
  if (qmapM.m[5] !== res.RBd) throw new Error('Model menu anchor mismatch: VBd-RBd-crosscheck');
  const tPrefix = res.vbdTVar + '?';
  if (!res.vbdAnchor.startsWith(tPrefix)) throw new Error('Model menu anchor mismatch: vbd-ternary-prefix');
  res.vbdThenAnchor = res.vbdAnchor.slice(tPrefix.length);
  if (res.vbdThenAnchor.includes('\n') || allIndices(jsText, res.vbdThenAnchor).length !== 1) {
    throw new Error('Model menu anchor mismatch: vbd-then-anchor');
  }

  res.cy = collectUnique('"google-symbols"', 900, 80,
    `(?:var\\s+|,)\\s*(${ID})\\s*=\\s*\\(\\s*\\{\\s*name:\\s*${ID}\\s*,\\s*className:\\s*${ID}\\s*,\\s*size:\\s*${ID}\\s*=\\s*16\\s*,\\s*onClick:`, 'cy').m[1];

  res.wOc = collectUnique('return new Map', 160, 40,
    `(?:var\\s+|,)\\s*(${ID})\\s*=\\s*\\(\\s*(${ID})\\s*,\\s*(${ID})\\s*\\)\\s*=>\\s*\\{if\\s*\\(\\s*\\2\\.length\\s*===\\s*0\\s*\\)\\s*return\\s+new\\s+Map`, 'wOc').m[1];

  (() => {
    const re = new RegExp(`(?:var\\s+|,)${escapeRegExp(res.wOc)}\\s*=\\s*`, 'g');
    const found = new Map();
    let m;
    while ((m = re.exec(jsText)) !== null) {
      const start = m.index;
      const prefix = m[0].startsWith('var') ? 'var ' : ',';
      let p = start + m[0].length;
      const bodyStart = jsText.indexOf('{', p);
      if (bodyStart < 0 || bodyStart - p > 40) continue;
      const header = jsText.slice(p, bodyStart);
      if (!/^\s*(?:\([^)]*\)|[A-Za-z_$][\w$]{0,29})\s*=>\s*$/.test(header)) continue;
      let depth = 0, inStr = null, esc = false, end = -1;
      for (let k = bodyStart; k < jsText.length && k < bodyStart + 8000; k++) {
        const ch = jsText[k];
        if (inStr) {
          if (esc) esc = false;
          else if (ch === '\\') esc = true;
          else if (ch === inStr) inStr = null;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
        if (ch === '{') depth++;
        else if (ch === '}') { depth--; if (depth === 0) { end = k + 1; break; } }
      }
      if (end < 0) continue;
      const slice = jsText.slice(start, end);
      const arrow = jsText.slice(p, end);
      found.set(slice, { slice, prefix, arrow });
    }
    if (found.size !== 1) throw new Error('Model menu anchor mismatch: wOc-full-count-' + found.size);
    const hit = [...found.values()][0];
    if (hit.slice.includes('\n') || allIndices(jsText, hit.slice).length !== 1) {
      throw new Error('Model menu anchor mismatch: wOc-full-slice');
    }
    res.wOcDeclPrefix = hit.prefix;
    res.wOcFullSlice = hit.slice;
    res.wOcArrowBody = hit.arrow;
  })();
  res.pX = collectUnique('byEffort.size<2', 260, 40,
    `(?:var\\s+|,)\\s*(${ID})\\s*=\\s*\\(\\s*(${ID})\\s*,\\s*(${ID})\\s*\\)\\s*=>\\s*\\{var\\s+${ID}\\s*=\\s*${ID}\\.get\\(\\s*\\3\\s*\\)\\s*;if\\s*\\(\\s*${ID}\\s*\\)\\s*return[\\s\\S]{0,120}?byEffort\\.size<2`, 'pX').m[1];

  const rdomM = new RegExp(`var\\s+(${ID})\\s*=\\s*globalThis\\.ReactDOM\\s*;`).exec(jsText);
  res.ReactDOM = rdomM ? rdomM[1] : null;

  const pcbIdxs = allIndices(jsText, 'Base UI: <Menu.Portal> is missing.');
  if (pcbIdxs.length === 1) {
    const pcbWin = win(pcbIdxs[0], 0, 280);
    const pcbM = new RegExp(`(?:var\\s+|,)\\s*(${ID})\\s*=\\s*${escapeRegExp(res.I)}\\.forwardRef\\(function\\(`).exec(pcbWin);
    res.pCb = pcbM ? pcbM[1] : null;
  } else {
    res.pCb = null;
  }

  res.iifeAnchor = MODEL_MENU_ANCHORS.iife;
  if (allIndices(jsText, res.iifeAnchor).length !== 1) throw new Error('Model menu anchor mismatch: IIFE');

  return res;
}

function buildDepsDeclaration(res) {
  const keys = [
    'I', 'uX', 'SM', 'WM', '$M', 'ZM', 'RM', 'QBd', 'RBd',
    'BX', 'J', 'ij', 'EOc', 'Sl', 'Pl', 'cy', 'zX', 'wOc', 'pX',
  ];
  const lines = keys.map((k) => `    get ${k}() { return ${res[k]}; }`);
  lines.push(`    get MBd() { return ${res.MBd || 'null'}; }`);
  lines.push(`    get ReactDOM() { return ${res.ReactDOM || 'null'}; }`);
  lines.push(`    get pCb() { return ${res.pCb || 'null'}; }`);
  lines.push(`    get iconDefs() { return ${JSON.stringify(getAllIconSpecs())}; }`);
  return `{\n${lines.join(',\n')}\n  }`;
}

/**
 * Applies the model menu patch into the Hub main IIFE.
 * Idempotent by MODEL_MENU_PATCH_MARKER.
 * No secrets or router tokens are embedded.
 */
function patchModelMenu(sourceText) {
  if (typeof sourceText !== 'string') {
    throw new Error('Model menu anchor mismatch: non-string input');
  }
  if (sourceText.includes(MODEL_MENU_PATCH_MARKER)) return sourceText;

  const res = resolveMenuSymbols(sourceText);
  const runtimeSource = fs.readFileSync(path.join(__dirname, 'model-menu-runtime.js'), 'utf8');
  if (!runtimeSource || runtimeSource.includes('trigger' + 'Token')) {
    throw new Error('Model menu runtime missing or contains forbidden token reference');
  }

  // Choose a non-colliding name for the original vX reference and the hub handle.
  let origVxName = '__agavaOrigRoleFilter';
  let suffix = 0;
  while (sourceText.includes(origVxName)) {
    suffix += 1;
    origVxName = '__agavaOrigRoleFilter' + suffix;
  }
  if (countOccurrences(sourceText, 'AgavaHub') !== 0) {
    throw new Error('Model menu anchor mismatch: AgavaHub name collision');
  }

  let text = sourceText;

  // 1. Rename original vX to origVxName and add a thin delegating wrapper function vX(a,b,c)
  const headPrefix = 'function ' + res.vX + '(';
  if (!res.vXFullSlice.startsWith(headPrefix)) {
    throw new Error('Model menu anchor mismatch: vX-head-prefix');
  }
  const restAfterVxName = res.vXFullSlice.slice('function '.length + res.vX.length);
  const origFnDecl = 'function ' + origVxName + restAfterVxName;
  const wrapperFnDecl = `function ${res.vX}(${res.vXArgs}){return AgavaHub.roleCandidates(${origVxName},${res.vXArgs})}`;
  text = replaceOnce(text, res.vXFullSlice, wrapperFnDecl + origFnDecl, 'vX');

  // 1b. Wrap wOc so groupedModels includes all custom effort families and defaults never stick to Low.
  let origWocName = '__agavaOrigEffortIndex';
  let wSuffix = 0;
  while (sourceText.includes(origWocName)) {
    wSuffix += 1;
    origWocName = '__agavaOrigEffortIndex' + wSuffix;
  }
  const wocWrapper = `${res.wOcDeclPrefix}${origWocName}=${res.wOcArrowBody},${res.wOc}=(a,b)=>AgavaHub.buildEffortIndex(${origWocName},a,b)`;
  text = replaceOnce(text, res.wOcFullSlice, wocWrapper, 'wOc-wrap');

  // 2. Replace VBd's `t ? q.map(...) : empty` so AGAVA menu renders even when stock groups are empty.
  const emptyBranchRe = new RegExp(
    escapeRegExp(res.vbdTVar) + '\\?' + escapeRegExp(res.vbdThenAnchor) +
    ':([A-Za-z_$][\\w$]{0,29})\\.createElement\\("div",\\{"data-testid":"model-selector-empty"',
  );
  const emptyMatch = emptyBranchRe.exec(text);
  if (!emptyMatch || text.indexOf(emptyMatch[0]) !== text.lastIndexOf(emptyMatch[0])) {
    throw new Error('Model menu anchor mismatch: VBd-empty-branch');
  }
  const replacementTernary =
    `(${res.vbdTVar}||AgavaHub.hasCustomContent()||AgavaHub.hasOrchestratorRow())?AgavaHub.renderMenuGroups(${res.vbdQVar},${res.vbdTVar}):${emptyMatch[1]}.createElement("div",{"data-testid":"model-selector-empty"`;
  text = replaceOnce(text, emptyMatch[0], replacementTernary, 'VBd-then');

  // 2b. Optionally enrich selector context modelOptions with role-only custom variants missing from cascadeModelConfigData.
  // Kept optional so minimal test bundles without the selector provider literal still patch cleanly.
  const ctxOptRe = /modelOptions:([A-Za-z_$][\w$]{0,29})\.modelOptions,selectedModel:\1\.selectedModel,/g;
  const ctxMatches = [...text.matchAll(ctxOptRe)];
  if (ctxMatches.length === 1) {
    const vName = ctxMatches[0][1];
    const anchor = ctxMatches[0][0];
    const repl = `modelOptions:AgavaHub.prepareModelOptions(${vName}.modelOptions,${vName}.selectedModel),selectedModel:${vName}.selectedModel,`;
    text = replaceOnce(text, anchor, repl, 'selector-modelOptions-prepare');
  }
  const rpcSortsRe = /([A-Za-z_$][\w$]{0,29})=([A-Za-z_$][\w$]{0,29})\(([A-Za-z_$][\w$]{0,29})\.modelSorts\),([A-Za-z_$][\w$]{0,29})=\3\.groupedModels\?\?\3\.userStatus\?\.cascadeModelConfigData\?\.groupedModels,/g;
  const rpcSortsMatches = [...text.matchAll(rpcSortsRe)];
  if (rpcSortsMatches.length === 1) {
    const m = rpcSortsMatches[0];
    const repl = `${m[1]}=${m[2]}(AgavaHub.prepareModelSorts(${m[3]}.modelSorts)),${m[4]}=AgavaHub.prepareGroupedModels(${m[3]}.groupedModels??${m[3]}.userStatus?.cascadeModelConfigData?.groupedModels),`;
    text = replaceOnce(text, m[0], repl, 'rpc-sorts-grouped-prepare');
  }

  // 2c. Optional hideUpgradeBanner support on XBd (Google AI Pro / Upgrade to AI Ultra footer).
  // Guarded by exact regex uniqueness so minimal test bundles skip cleanly.
  let pinnedOrchFooter = false;
  const bannerRe = /([A-Za-z_$][\w$]{0,29})=chrome\.i18n\.getMessage\("8658516442183101445"\);return\s+([A-Za-z_$][\w$]{0,29})\|\|([A-Za-z_$][\w$]{0,29})\|\|([A-Za-z_$][\w$]{0,29})\|\|([A-Za-z_$][\w$]{0,29})\|\|([A-Za-z_$][\w$]{0,29})\?/g;
  const bannerMatches = [...text.matchAll(bannerRe)];
  if (bannerMatches.length === 1) {
    const bm = bannerMatches[0];
    const bRepl = `${bm[1]}=chrome.i18n.getMessage("8658516442183101445");if(typeof ${res.I}.useSyncExternalStore==="function")${res.I}.useSyncExternalStore(AgavaHub.subscribe,AgavaHub.getSnapshot,AgavaHub.getSnapshot);if(AgavaHub.shouldHideUpgrade()){${bm[5]}=void 0;${bm[6]}=!1;}return ${bm[2]}||${bm[3]}||${bm[4]}||${bm[5]}||${bm[6]}?`;
    text = replaceOnce(text, bm[0], bRepl, 'XBd-hide-upgrade');

    // 2d. Optional pinned Orchestrator section inside XBd footer above View Usage (native D.WM separators above/below).
    const condPat = `${escapeRegExp(bm[2])}\\|\\|${escapeRegExp(bm[3])}\\|\\|${escapeRegExp(bm[4])}\\|\\|${escapeRegExp(bm[5])}\\|\\|${escapeRegExp(bm[6])}`;
    const orchFooterRe = new RegExp(
      `return ${condPat}\\?([A-Za-z_$][\\w$]{0,29})\\.createElement\\("div",\\{className:"flex flex-col shrink-0"\\},\\(${condPat}\\)&&\\1\\.createElement\\(${escapeRegExp(res.WM)},null\\),\\1\\.createElement\\("div",\\{className:"flex flex-col gap-0\\.5"\\},${escapeRegExp(bm[2])},`
    );
    const orchFooterM = orchFooterRe.exec(text);
    if (orchFooterM && text.indexOf(orchFooterM[0]) === text.lastIndexOf(orchFooterM[0])) {
      const condRaw = `${bm[2]}||${bm[3]}||${bm[4]}||${bm[5]}||${bm[6]}`;
      const rc = orchFooterM[1];
      const orchRepl =
        `return (AgavaHub._orchInFooter=!0,(${condRaw}||AgavaHub.hasOrchestratorFooter()))` +
        `?${rc}.createElement("div",{className:"flex flex-col shrink-0"},` +
        `((${condRaw})&&!AgavaHub.hasOrchestratorFooter())&&${rc}.createElement(${res.WM},null),` +
        `${rc}.createElement("div",{className:"flex flex-col gap-0.5"},${bm[2]},` +
        `AgavaHub.renderOrchestratorFooter(${bm[3]}),`;
      text = text.replace(orchFooterM[0], () => orchRepl);
      pinnedOrchFooter = true;
    }
  }

  // 2e. Optional uniform sideOffset on stock Thinking effort SM (D.RM reads `offset`, not `sideOffset`).
  const stockEffortSmAnchor = 'side:"right",align:"start",className:"min-w-40 max-w-60"';
  if (countOccurrences(text, stockEffortSmAnchor) === 1) {
    text = replaceOnce(text, stockEffortSmAnchor, 'side:"right",align:"start",offset:AgavaHub.SUBPANEL_RM_OFFSET,className:"min-w-40 max-w-60"', 'stock-effort-side-offset');
  }

  // 2f. Optional qBd bottom chat trigger display patch so external (Custom API / Google Web) Orchestrator
  // models & showProviderInModelNames reflect live inside the trigger button under the chat input.
  const qbdRe = new RegExp(
    'var\\s+\\{label:(' + ID + '),tooltipContent:(' + ID + '),effortLabel:(' + ID + '),hasEffort:(' + ID + '),plannerLabel:(' + ID + '),triggerIconDetails:(' + ID + ')\\}=\\(0,(' + ID + ')\\.useMemo\\)\\(\\(\\)=>\\{var\\s+(' + ID + ')=chrome\\.i18n\\.getMessage\\("8769321861848199692"\\);([\\s\\S]{1,1200}?)return\\{label:\\8,tooltipContent:(' + ID + '),effortLabel:(' + ID + '),hasEffort:(' + ID + '),plannerLabel:(' + ID + '),triggerIconDetails:(' + ID + ')\\}\\},\\[([^\\]]+)\\]\\)',
    'g',
  );
  const qbdMatches = [...text.matchAll(qbdRe)];
  if (qbdMatches.length === 1) {
    const qm = qbdMatches[0];
    const body = qm[9];
    const lm = new RegExp('(' + ID + ')&&\\((' + ID + ')\\?\\([^=]+="Orchestrator"').exec(body);
    const gm = new RegExp('groups:(' + ID + '),').exec(body);
    const sm = new RegExp('selectedModel:(' + ID + '),').exec(body);
    if (lm && gm && sm) {
      const reactVar = qm[7];
      const nVar = lm[1];
      const isOrchVar = lm[2];
      const groupsVar = gm[1];
      const mVar = sm[1];
      const snapVar = '__agavaTrigSnap';
      const repl =
        `var ${snapVar}=typeof ${reactVar}.useSyncExternalStore==="function"?${reactVar}.useSyncExternalStore(AgavaHub.subscribe,AgavaHub.getSnapshot,AgavaHub.getSnapshot):null;` +
        `var {label:${qm[1]},tooltipContent:${qm[2]},effortLabel:${qm[3]},hasEffort:${qm[4]},plannerLabel:${qm[5]},triggerIconDetails:${qm[6]}}=(0,${reactVar}.useMemo)(()=>{var ${qm[8]}=chrome.i18n.getMessage("8769321861848199692");${body}` +
        `return AgavaHub.resolveTriggerDisplay({isOrchestrator:Boolean(${isOrchVar}),selectedModel:${nVar}||${mVar},groups:${groupsVar},label:${qm[8]},tooltipContent:${qm[10]},effortLabel:${qm[11]},hasEffort:${qm[12]},plannerLabel:${qm[13]},triggerIconDetails:${qm[14]}})},[${qm[15]},${snapVar}])`;
      if (countOccurrences(text, qm[0]) !== 1) throw new Error('Model menu anchor mismatch: qBd-trigger-display');
      text = text.replace(qm[0], () => repl);
    }
  }

  // 3. Inject deps + runtime INSIDE the main IIFE right after `(function(){'use strict';`.
  // All references to resolved Closure vars are inside lazy getters on `D`, so TDZ/hoisting is safe.
  const injection = `${MODEL_MENU_PATCH_MARKER};var AgavaHub;(function(){var D=${buildDepsDeclaration(res)};AgavaHub=(${runtimeSource.trim()})(D);AgavaHub._pinnedOrchestratorFooter=${pinnedOrchFooter ? 'true' : 'false'};})();`;
  text = replaceOnce(text, res.iifeAnchor, res.iifeAnchor + injection, 'IIFE');

  return text;
}

module.exports = {
  patchModelMenu,
  resolveMenuSymbols,
  resolveSymbols: resolveMenuSymbols,
  MODEL_MENU_PATCH_MARKER,
  MODEL_MENU_ANCHORS,
};
