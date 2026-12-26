'use strict';

const fs = require('node:fs');
const path = require('node:path');

const CONTEXT_USAGE_PATCH_MARKER = '/* agava-context-usage-patch-v1 */';
const CONTEXT_USAGE_ANCHORS = Object.freeze({
  iife: "(function(){'use strict';",
  semanticLiterals: Object.freeze([
    '"data-testid":"context-usage-popover"',
    '"data-testid":"context-usage-panel"',
    '"data-testid":"model-quota-panel"',
    'endpoints.getModelQuota.useQueryState',
    'kind==="daily"?"Daily limit":"Weekly limit"',
    'a<1E3?String(a):a<1E6?',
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

function allIndices(text, sub) {
  const out = [];
  let i = 0;
  while ((i = text.indexOf(sub, i)) !== -1) {
    out.push(i);
    i += sub.length;
    if (out.length > 500) break;
  }
  return out;
}

function replaceOnce(text, anchor, replacement, id) {
  if (typeof anchor !== 'string' || !anchor || countOccurrences(text, anchor) !== 1) {
    throw new Error('Context usage anchor mismatch: ' + id);
  }
  return text.replace(anchor, () => replacement);
}

/**
 * Resolves all minified identifiers needed to extend the native Context Window & Usage
 * popover strictly from semantic literals and structural signatures.
 * No minified 2-3 letter name is hardcoded.
 *
 * @param {string} jsText full Hub main.js source text
 * @returns {Record<string, string>}
 */
function resolveContextUsageSymbols(jsText) {
  if (typeof jsText !== 'string' || jsText.length < 100) {
    throw new Error('Context usage anchor mismatch: bundle-empty');
  }

  function win(centerIdx, before, after) {
    return jsText.slice(Math.max(0, centerIdx - before), Math.min(jsText.length, centerIdx + after));
  }

  function collectUnique(sub, before, after, reStr, id) {
    const idxs = allIndices(jsText, sub);
    if (idxs.length === 0 || idxs.length > 500) {
      throw new Error('Context usage anchor mismatch: symbol-' + id);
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
      throw new Error('Context usage anchor mismatch: symbol-' + id + '-unique-' + found.size);
    }
    return [...found.values()][0];
  }

  const res = {};

  // 1. React namespace
  res.I = collectUnique('globalThis.React', 40, 120,
    `var\\s+(${ID})\\s*=\\s*globalThis\\.React\\s*;\\s*var\\s+${ID}\\s*=\\s*\\(0,\\s*\\1\\.createContext\\)\\(null\\)`, 'I').m[1];

  // 2. Context-usage popover component (Z8d)
  const popIdxs = allIndices(jsText, '"data-testid":"context-usage-popover"');
  if (popIdxs.length !== 1) throw new Error('Context usage anchor mismatch: popover-testid');
  const popPos = popIdxs[0];

  const popInnerWin = win(popPos, 120, 260);
  const innerMatch = new RegExp(
    `"data-testid":"context-usage-popover"\\},(${ID})\\.createElement\\((${ID}),\\{summary:(${ID}),percent:(${ID})\\}\\),(${ID})&&\\1\\.createElement\\((${ID}),\\{quotaScope:(${ID})\\}\\)\\)`
  ).exec(popInnerWin);
  if (!innerMatch) throw new Error('Context usage anchor mismatch: popover-inner');
  res.summaryComp = innerMatch[2];
  res.summaryVar = innerMatch[3];
  res.percentVar = innerMatch[4];
  res.showQuotaVar = innerMatch[5];
  res.quotaComp = innerMatch[6];
  res.quotaScopeVar = innerMatch[7];
  res.popoverInnerTarget = innerMatch[0];

  const popFnWin = win(popPos, 1600, 0);
  const fnRe = new RegExp(`function\\s+(${ID})\\(\\{conversationId:(${ID})\\}\\)\\{var\\s+${escapeRegExp(res.summaryVar)}=(${ID})\\(\\2\\)`, 'g');
  const fnMatches = [...popFnWin.matchAll(fnRe)];
  if (fnMatches.length !== 1) throw new Error('Context usage anchor mismatch: popover-fn-head');
  res.popoverFn = fnMatches[0][1];
  res.convIdProp = fnMatches[0][2];
  res.usageHookFn = fnMatches[0][3];
  res.popoverHeadTarget = fnMatches[0][0];

  // 3. zJ (conversation store getter) and Nl (store selector hook) from X8d
  const hookWin = win(popPos, 2600, 0);
  const hookRe = new RegExp(`function\\s+${escapeRegExp(res.usageHookFn)}\\((${ID})\\)\\{\\1=(${ID})\\(\\1\\);return\\s+(${ID})\\(\\1,\\{selector:${ID},equalityFn:${ID}\\}\\)\\}`, 'g');
  const hookMatches = [...hookWin.matchAll(hookRe)];
  if (hookMatches.length !== 1) throw new Error('Context usage anchor mismatch: usage-hook');
  res.getConvStore = hookMatches[0][2];
  res.useConvSelector = hookMatches[0][3];

  // 4. U8d token formatter
  res.formatTokens = collectUnique('a<1E3?String(a):a<1E6?', 40, 120,
    `function\\s+(${ID})\\((${ID})\\)\\{return\\s+\\2<1E3\\?String\\(\\2\\):\\2<1E6\\?`, 'formatTokens').m[1];

  // 5. Quota query API ($D) and scope helper (YOc) from cPc (model-quota-panel)
  const quotaHit = collectUnique('endpoints.getModelQuota.useQueryState', 200, 600,
    `function\\s+${ID}\\(\\{scope:${ID},upgrade:${ID}\\}\\)\\{var\\s+${ID}=(${ID})\\(${ID}\\),${ID}=${ID}\\(\\);\\(\\{data:${ID}\\}=(${ID})\\.endpoints\\.getModelQuota\\.useQueryState\\(`, 'quota-hook').m;
  res.normalizeQuotaScope = quotaHit[1];
  res.quotaApi = quotaHit[2];

  // 6. Quota window label formatter (YAa) and remaining fraction helper (aBa)
  res.formatQuotaWindow = collectUnique('kind==="daily"?"Daily limit":"Weekly limit"', 120, 80,
    `function\\s+(${ID})\\(${ID}\\)\\{var\\s+${ID}=${ID}\\(${ID}\\.window\\);return\\s+${ID}\\?${ID}\\.kind==="timed"\\?`, 'formatQuotaWindow').m[1];

  // 7. ModelSelectorProvider hook (BX) and Model enum (J) for resolving model names
  res.useModelSelector = collectUnique('"Missing ModelSelectorProvider"', 200, 150,
    `(${ID})\\s*=\\s*\\(\\s*\\)\\s*=>\\s*\\{\\s*var\\s+(${ID})\\s*=\\s*\\(0,\\s*${ID}\\.useContext\\)\\(\\s*${ID}\\s*\\)\\s*;\\s*if\\s*\\(\\s*!\\2\\s*\\)\\s*throw\\s+Error\\(\\s*"Missing ModelSelectorProvider"\\s*\\)\\s*;\\s*return\\s+\\2\\s*\\}`, 'BX').m[1];

  res.modelEnum = collectUnique('supportedMimeTypes:new Map', 400, 100,
    `choice\\.case==="model"\\?${ID}\\.modelOrAlias\\.choice\\.value\\s*:\\s*(${ID})\\.Model\\.UNSPECIFIED`, 'J').m[1];

  // 8. Main IIFE anchor
  res.iifeAnchor = CONTEXT_USAGE_ANCHORS.iife;
  if (allIndices(jsText, res.iifeAnchor).length !== 1) throw new Error('Context usage anchor mismatch: IIFE');

  return res;
}

function buildDepsDeclaration(res) {
  const keys = [
    'I', 'summaryComp', 'quotaComp', 'getConvStore', 'useConvSelector',
    'formatTokens', 'normalizeQuotaScope', 'quotaApi', 'formatQuotaWindow',
    'useModelSelector', 'modelEnum', 'usageHook', 'popoverComp',
  ];
  const keyNames = { usageHook: res.usageHookFn, popoverComp: res.popoverFn };
  const lines = keys.map((k) => `    get ${k}() { return ${keyNames[k] || res[k]}; }`);
  return `{\n${lines.join(',\n')}\n  }`;
}

/**
 * Applies the Context Window & Quota popover patch into the Hub main IIFE.
 * Idempotent by CONTEXT_USAGE_PATCH_MARKER. Completely independent of model-menu-patch.cjs.
 */
function patchContextUsage(sourceText) {
  if (typeof sourceText !== 'string') {
    throw new Error('Context usage anchor mismatch: non-string input');
  }
  if (sourceText.includes(CONTEXT_USAGE_PATCH_MARKER)) return sourceText;

  const res = resolveContextUsageSymbols(sourceText);
  const runtimeSource = fs.readFileSync(path.join(__dirname, 'context-usage-runtime.js'), 'utf8');
  if (!runtimeSource || runtimeSource.includes('trigger' + 'Token')) {
    throw new Error('Context usage runtime missing or contains forbidden token reference');
  }
  if (countOccurrences(sourceText, 'AgavaContextUsage') !== 0) {
    throw new Error('Context usage anchor mismatch: AgavaContextUsage name collision');
  }

  let text = sourceText;

  // 1. Capture conversationId prop before Z8d reassigns the parameter variable.
  const headRepl = `function ${res.popoverFn}({conversationId:${res.convIdProp}}){var __agavaConvId=${res.convIdProp},${res.summaryVar}=${res.usageHookFn}(${res.convIdProp}),__agavaActiveSync=AgavaContextUsage.useActiveChatSync(__agavaConvId,${res.summaryVar})`;
  text = replaceOnce(text, res.popoverHeadTarget, headRepl, 'popover-head');

  // 2. Replace popover inner body with AgavaContextUsage.renderPopoverContent (ErrorBoundary wraps native fallback).
  const innerRepl = `"data-testid":"context-usage-popover"},AgavaContextUsage.renderPopoverContent({conversationId:__agavaConvId,summary:${res.summaryVar},percent:${res.percentVar},showQuota:${res.showQuotaVar},quotaScope:${res.quotaScopeVar}}))`;
  text = replaceOnce(text, res.popoverInnerTarget, innerRepl, 'popover-inner');

  // 2a2. Optional chat-corner AU popover: disable max-h-96 scroll wrapper and apply soft viewport maxHeight ceiling.
  const popScrollAnchor = 'className:"w-80 !p-0",scrollable:!0,"data-testid":"context-usage-popover"';
  if (countOccurrences(text, popScrollAnchor) === 1) {
    const popScrollRepl = 'className:"w-80 !p-0",scrollable:!1,style:{maxHeight:"min(calc(100dvh - 48px), var(--available-height, calc(100dvh - 48px)))",overflowY:"auto"},"data-testid":"context-usage-popover"';
    text = replaceOnce(text, popScrollAnchor, popScrollRepl, 'popover-scrollable-clamp');
  }

  // 2a3. Optional Claude & GPT quota visibility toggle inside cPc (covers both Usage popover and View Usage >).
  const qgRe = new RegExp('(' + ID + ')=\\1\\?\\.filter\\((' + ID + ')=>\\2\\.buckets&&\\2\\.buckets\\.length>0\\|\\|!!\\2\\.description\\?\\.trim\\(\\)\\)\\?\\?\\[\\];', 'g');
  const qgMatches = [...text.matchAll(qgRe)];
  if (qgMatches.length === 1) {
    const qm = qgMatches[0];
    const qgRepl = `${qm[1]}=AgavaContextUsage.filterQuotaGroups(${qm[1]}?.filter(${qm[2]}=>${qm[2]}.buckets&&${qm[2]}.buckets.length>0||!!${qm[2]}.description?.trim())??[]);`;
    text = replaceOnce(text, qm[0], qgRepl, 'quota-groups-filter');
  }

  // 2b. Optional View Usage > extended submenu content (preserves stock rings inside renderNative()).
  const vuRe = new RegExp(`("data-testid":"model-selector-view-usage"[\\s\\S]{0,400}?)(${ID})\\.createElement\\((${ID}),\\{side:"right",align:"start",className:"w-80 max-h-80"\\},\\2\\.createElement\\((${ID}),\\{upgrade:(${ID})\\}\\)\\)`, 'g');
  const vuMatches = [...text.matchAll(vuRe)];
  if (vuMatches.length === 1) {
    const vm0 = vuMatches[0];
    const vuRepl = `${vm0[1]}${vm0[2]}.createElement(${vm0[3]},{side:"right",align:"start",offset:(typeof AgavaHub!=="undefined"&&AgavaHub.SUBPANEL_RM_OFFSET)||11,className:"w-80 rounded-xl overflow-y-auto",style:{maxHeight:"min(calc(100dvh - 48px), var(--available-height, calc(100dvh - 48px)))",overflowY:"auto"}},AgavaContextUsage.renderViewUsageContent({upgrade:${vm0[5]},renderNative:(hideUpg)=>${vm0[2]}.createElement(${vm0[4]},{upgrade:hideUpg?void 0:${vm0[5]}})}))`;
    text = replaceOnce(text, vm0[0], vuRepl, 'view-usage-extended');
  }

  // 2c. Optional instant chat-stats cleanup on native chat deletion RPC (deleteCascadeTrajectory).
  const delRe = /deleteCascadeTrajectory:async\s+([A-Za-z_$][\w$]{0,29})=>([A-Za-z_$][\w$]{0,29})\(async\s+([A-Za-z_$][\w$]{0,29})=>\{/g;
  const delMatches = [...text.matchAll(delRe)];
  if (delMatches.length === 1) {
    const dm = delMatches[0];
    const delRepl = `deleteCascadeTrajectory:async ${dm[1]}=>${dm[2]}(async ${dm[3]}=>{try{AgavaContextUsage.notifyChatDeleted(${dm[1]})}catch(e){}`;
    text = replaceOnce(text, dm[0], delRepl, 'delete-cascade-trajectory');
  }

  // Native contextUsageIndicator in the chat corner is intentionally left untouched (no floating pill).

  // 3. Inject deps + runtime right after `(function(){'use strict';` with lazy getters on D.
  const injection = `${CONTEXT_USAGE_PATCH_MARKER};var AgavaContextUsage;(function(){var D=${buildDepsDeclaration(res)};AgavaContextUsage=(${runtimeSource.trim()})(D);})();`;
  text = replaceOnce(text, res.iifeAnchor, res.iifeAnchor + injection, 'IIFE');

  return text;
}

module.exports = {
  patchContextUsage,
  resolveContextUsageSymbols,
  CONTEXT_USAGE_PATCH_MARKER,
  CONTEXT_USAGE_ANCHORS,
};
