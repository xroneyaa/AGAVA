(function (D) {
  'use strict';

  var SUBPANEL_GAP_PX = 6;
  var SUBPANEL_RM_OFFSET = SUBPANEL_GAP_PX + 5;
  var ORCH_SUBPANEL_RM_OFFSET = SUBPANEL_GAP_PX + 7;
  var LEFT_FLYOUT_CSS_OFFSET = SUBPANEL_GAP_PX + 1;
  var THEME_ACCENT = 'var(--primary, var(--vscode-button-background, var(--vscode-focusBorder, var(--color-accent-emphasis, #3b82f6))))';
  var THEME_ON_ACCENT = 'var(--primary-foreground, var(--vscode-button-foreground, #ffffff))';
  var THEME_ACCENT_BG = 'color-mix(in srgb, ' + THEME_ACCENT + ' 14%, transparent)';
  var THEME_ACCENT_BG_CHIP = 'color-mix(in srgb, ' + THEME_ACCENT + ' 16%, transparent)';
  var THEME_ACCENT_BORDER = 'color-mix(in srgb, ' + THEME_ACCENT + ' 48%, transparent)';

  var NATIVE_EFFORT_RE = /-(?:none|low|medium|high|extra-high|xhigh|max)(?:-effort)?$/;
  var CUSTOM_EFFORT_SUFFIX_RE = /-(?:low|medium|high|extra-high|xhigh|max)$/i;
  var EFFORT_ALIASES = { 'extra-high': 'xhigh', 'extra_high': 'xhigh', 'xhigh': 'xhigh', low: 'low', medium: 'medium', high: 'high', max: 'max', minimal: 'low' };
  var EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];
  var EFFORT_SHORT = { low: 'L', medium: 'M', high: 'H', xhigh: 'XH', max: 'Max' };
  var EFFORT_DISPLAY = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Max' };

  var stateCache = null;
  var lastStateJson = null;
  var listeners = new Set();
  var started = false;
  var fetchInFlight = false;
  var pollTimer = null;
  var lastHubModeKey = null;
  var lastRawModelOptions = [];
  var userPickedRoleEffort = { orchestrator: false, executor: false };

  function currentLang() {
    var lang = stateCache && typeof stateCache.language === 'string' ? stateCache.language : '';
    if (!lang && typeof document !== 'undefined' && document.documentElement && typeof document.documentElement.lang === 'string') {
      lang = document.documentElement.lang;
    }
    if (!lang && typeof navigator !== 'undefined' && navigator.language) {
      lang = navigator.language;
    }
    return String(lang || '').toLowerCase().indexOf('ru') === 0 ? 'ru' : 'en';
  }

  function tr(en, ru) {
    return currentLang() === 'ru' ? ru : en;
  }

  function safeCall(fn, fallback) {
    try {
      return fn();
    } catch (e) {
      return fallback;
    }
  }

  function notifyListeners() {
    listeners.forEach(function (fn) {
      safeCall(function () { fn(); });
    });
  }

  function subscribe(fn) {
    listeners.add(fn);
    ensureStarted();
    return function () {
      listeners.delete(fn);
    };
  }

  function getSnapshot() {
    return lastStateJson || '';
  }

  function setStateData(next) {
    var json;
    try {
      json = JSON.stringify(next);
    } catch (e) {
      return false;
    }
    if (json === lastStateJson) return false;
    stateCache = next;
    lastStateJson = json;
    notifyListeners();
    return true;
  }

  function fetchState() {
    if (fetchInFlight) return Promise.resolve(false);
    if (typeof fetch !== 'function') return Promise.resolve(false);
    fetchInFlight = true;
    return Promise.resolve()
      .then(function () {
        return fetch('/__agava_hub__/state', { cache: 'no-store' });
      })
      .then(function (res) {
        if (!res || !res.ok) return null;
        return res.json();
      })
      .then(function (data) {
        fetchInFlight = false;
        if (data && typeof data === 'object' && Array.isArray(data.customModels)) {
          setStateData(data);
          return true;
        }
        return false;
      })
      .catch(function () {
        fetchInFlight = false;
        return false;
      });
  }

  function ensureModelMenuStyles() {
    safeCall(function () {
      if (typeof document === 'undefined' || !document.head || typeof document.getElementById !== 'function') return;
      if (document.getElementById('agava-model-menu-styles')) return;
      var style = document.createElement('style');
      style.id = 'agava-model-menu-styles';
      style.textContent = '[data-testid="model-selector-effort-group-row"] > span:first-child > [data-testid="model-selector-effort-group"] + span { order: 99 !important; margin-left: auto !important; padding-left: 6px; flex-shrink: 0; white-space: nowrap; }';
      document.head.appendChild(style);
    });
  }

  function ensureStarted() {
    ensureModelMenuStyles();
    if (started) return;
    started = true;
    safeCall(function () {
      fetchState();
      if (typeof setInterval === 'function') {
        pollTimer = setInterval(function () {
          fetchState();
        }, 2500);
        if (pollTimer && typeof pollTimer.unref === 'function') {
          safeCall(function () { pollTimer.unref(); });
        }
      }
    });
  }

  function postOrchestrator(patch) {
    if (typeof fetch !== 'function') return Promise.resolve(null);
    return Promise.resolve()
      .then(function () {
        return fetch('/__agava_hub__/orchestrator', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch || {})
        });
      })
      .then(function (res) {
        if (!res || !res.ok) return null;
        return res.json();
      })
      .then(function (data) {
        if (data && typeof data === 'object' && data.orchestrator && typeof data.orchestrator === 'object') {
          var base = stateCache || { ok: true, customModels: [], orchestrator: {} };
          setStateData(Object.assign({}, base, {
            orchestrator: Object.assign({}, base.orchestrator || {}, data.orchestrator)
          }));
        }
        return data;
      })
      .catch(function () {
        return null;
      });
  }

  function isOrchestratorRow(opt) {
    if (!opt) return false;
    if (typeof D.uX === 'function') {
      var viaHook = safeCall(function () { return D.uX(opt); }, false);
      if (viaHook) return true;
    }
    var mid = typeof opt.modelId === 'string' ? opt.modelId : '';
    if (mid === 'gemini-pro-coordinator' || mid === 'gemini-pro-orchestrator' || mid.indexOf('gemini-pro-orchestrator-') === 0) {
      return true;
    }
    var label = typeof opt.label === 'string' ? opt.label : '';
    return /^Orchestrator(?:\s*\(|$)/.test(label) && /^gemini-pro-/.test(mid);
  }

  function customSlugOf(cm) {
    if (!cm) return '';
    if (typeof cm.slug === 'string' && cm.slug) return cm.slug;
    if (cm.id !== undefined && cm.id !== null && String(cm.id)) return 'bridge-' + String(cm.id);
    return '';
  }

  function slotPlaceholder(slot) {
    if (slot === undefined || slot === null || slot === '') return '';
    var n = Number(slot);
    if (!Number.isInteger(n) || n <= 0) return '';
    return 'MODEL_PLACEHOLDER_M' + n;
  }

  function normalizeEffort(e) {
    if (e === undefined || e === null) return '';
    var s = String(e).trim().toLowerCase();
    return EFFORT_ALIASES[s] || s;
  }

  function effortFromModelId(mid) {
    if (typeof mid !== 'string') return '';
    var m = /-(low|medium|high|extra-high|xhigh|max)$/i.exec(mid);
    return m ? normalizeEffort(m[1]) : '';
  }

  function effortFromLabel(label) {
    if (typeof label !== 'string') return '';
    var m = /\((low|medium|high|extra high|xhigh|max)(?:\s+thinking)?\)\s*$/i.exec(label);
    return m ? normalizeEffort(m[1]) : '';
  }

  function variantEffort(variant, opt) {
    if (variant && variant.effort) {
      var ve = normalizeEffort(variant.effort);
      if (ve) return ve;
    }
    var fromId = effortFromModelId(opt && opt.modelId);
    if (fromId) return fromId;
    var fromVarId = effortFromModelId(variant && variant.modelId);
    if (fromVarId) return fromVarId;
    return effortFromLabel((opt && opt.label) || (variant && variant.label) || '');
  }

  function thinkingLabelForEffort(eff) {
    return EFFORT_DISPLAY[normalizeEffort(eff)] || '';
  }

  function slotNumberFromVariant(vr, cm) {
    if (vr) {
      if (Number.isInteger(Number(vr.slot)) && Number(vr.slot) > 0) return Number(vr.slot);
      var wm = vr.wireModel || vr.model;
      if (typeof wm === 'string') {
        var m = /^MODEL_PLACEHOLDER_M(\d+)$/.exec(wm);
        if (m) return Number(m[1]);
      }
      if (vr.effort && cm && cm.thinkingSlots && Number(cm.thinkingSlots[vr.effort]) > 0) {
        return Number(cm.thinkingSlots[vr.effort]);
      }
    }
    if (cm) {
      if (Number.isInteger(Number(cm.slot)) && Number(cm.slot) > 0) return Number(cm.slot);
      if (typeof cm.model === 'string') {
        var cm2 = /^MODEL_PLACEHOLDER_M(\d+)$/.exec(cm.model);
        if (cm2) return Number(cm2[1]);
      }
    }
    return null;
  }

  function enumValueForSlot(slotNum) {
    if (!Number.isInteger(slotNum) || slotNum <= 0) return 0;
    var viaJ = safeCall(function () {
      if (!D.J || !D.J.Model) return undefined;
      var v = D.J.Model['PLACEHOLDER_M' + slotNum];
      if (typeof v !== 'number') v = D.J.Model['MODEL_PLACEHOLDER_M' + slotNum];
      return v;
    }, undefined);
    if (typeof viaJ === 'number') return viaJ;
    return 1000 + slotNum;
  }

  function optionMatchesSlotNumber(o, slotNum) {
    if (!o || !Number.isInteger(slotNum) || slotNum <= 0) return false;
    var enumVal = enumValueForSlot(slotNum);
    if (typeof o.value === 'number' && (o.value === enumVal || o.value === 1000 + slotNum)) return true;
    var ph = slotPlaceholder(slotNum);
    if (!ph) return false;
    if (typeof o.model === 'string' && o.model === ph) return true;
    if (typeof o.modelId === 'string' && o.modelId === ph) return true;
    if (typeof o.modelAlias === 'string' && o.modelAlias === ph) return true;
    return false;
  }

  function matchCustomModel(opt, customModels) {
    if (!opt || !Array.isArray(customModels)) return null;
    var mid = typeof opt.modelId === 'string' ? opt.modelId : '';
    var mSlot = typeof opt.model === 'string' ? opt.model : '';
    var numValue = typeof opt.value === 'number' && Number.isInteger(opt.value) ? opt.value : null;
    var baseBridge = mid && mid.indexOf('bridge-') === 0 ? mid.replace(CUSTOM_EFFORT_SUFFIX_RE, '') : '';

    function slotMatchesNumber(slotNum) {
      if (!Number.isInteger(slotNum) || slotNum <= 0) return false;
      var enumVal = enumValueForSlot(slotNum);
      if (numValue !== null && (numValue === enumVal || numValue === 1000 + slotNum)) return true;
      var ph = slotPlaceholder(slotNum);
      return !!(ph && (mSlot === ph || mid === ph));
    }

    for (var i = 0; i < customModels.length; i++) {
      var cm = customModels[i];
      if (!cm || typeof cm !== 'object') continue;
      var slug = customSlugOf(cm);

      if (mid) {
        var variants = Array.isArray(cm.variants) ? cm.variants : [];
        for (var v = 0; v < variants.length; v++) {
          var vr = variants[v];
          if (!vr) continue;
          if (vr.modelId === mid || (vr.wireModel && vr.wireModel === mSlot)) return { cm: cm, variant: vr };
        }
      }
      if (slug && mid && mid === slug) {
        return { cm: cm, variant: null };
      }
      if (baseBridge && slug && baseBridge === slug) {
        var foundVar = null;
        var vs = Array.isArray(cm.variants) ? cm.variants : [];
        for (var k = 0; k < vs.length; k++) {
          if (vs[k] && (vs[k].modelId === mid || (vs[k].wireModel && vs[k].wireModel === mSlot))) { foundVar = vs[k]; break; }
        }
        return { cm: cm, variant: foundVar };
      }
      var slotsNums = [];
      if (cm.slot !== undefined) slotsNums.push(Number(cm.slot));
      if (cm.thinkingSlots && typeof cm.thinkingSlots === 'object') {
        for (var key in cm.thinkingSlots) {
          if (Object.prototype.hasOwnProperty.call(cm.thinkingSlots, key)) slotsNums.push(Number(cm.thinkingSlots[key]));
        }
      }
      for (var sn = 0; sn < slotsNums.length; sn++) {
        if (slotMatchesNumber(slotsNums[sn])) return { cm: cm, variant: null };
      }
      if ((mSlot && cm.model && mSlot === cm.model) || (mid && cm.model && mid === cm.model)) {
        return { cm: cm, variant: null };
      }
    }
    return null;
  }

  function isCustomOption(opt, state) {
    if (!opt) return false;
    var st = state === undefined ? stateCache : state;
    if (matchCustomModel(opt, st && st.customModels)) return true;
    var mid = typeof opt.modelId === 'string' ? opt.modelId : '';
    return mid.indexOf('bridge-') === 0;
  }

  function enrichModelOptions(opts) {
    ensureStarted();
    if (!Array.isArray(opts)) return opts;
    if (!stateCache || !Array.isArray(stateCache.customModels)) return opts;
    var out = opts.slice();
    for (var i = 0; i < stateCache.customModels.length; i++) {
      var cm = stateCache.customModels[i];
      if (!cm || cm.enabled === false) continue;
      if (cm.enabledInSelector !== true && !cm.allowAsOrchestrator && !cm.allowAsExecutor) continue;
      var variants = Array.isArray(cm.variants) && cm.variants.length ? cm.variants : [{ modelId: customSlugOf(cm), label: cm.label, effort: '', slot: cm.slot, model: cm.model, wireModel: cm.model }];
      for (var v = 0; v < variants.length; v++) {
        var vr = variants[v];
        if (!vr) continue;
        var vMid = typeof vr.modelId === 'string' && vr.modelId ? vr.modelId : customSlugOf(cm);
        var slotNum = slotNumberFromVariant(vr, cm);
        var enumVal = enumValueForSlot(slotNum);
        var wire = vr.wireModel || vr.model || slotPlaceholder(slotNum);
        var exists = false;
        for (var k = 0; k < out.length; k++) {
          var o = out[k];
          if (!o) continue;
          if (vMid && o.modelId === vMid) { exists = true; break; }
          if (slotNum && typeof o.value === 'number' && (o.value === enumVal || o.value === 1000 + slotNum)) { exists = true; break; }
        }
        if (exists) continue;
        var effLbl = thinkingLabelForEffort(vr.effort || effortFromModelId(vMid));
        var lbl = vr.label || (effLbl ? cm.label + ' (' + effLbl + ')' : cm.label);
        out.push({
          label: lbl,
          value: enumVal,
          modelId: vMid,
          model: wire,
          modelAlias: undefined,
          disabled: false,
          supportedMimeTypes: new Map(),
          supportsImages: !!cm.supportsImages,
          contextWindowOptions: undefined,
          _agavaSynthetic: true
        });
      }
    }
    var stockNative = Array.isArray(stateCache.nativeCatalogModels) ? stateCache.nativeCatalogModels : [];
    for (var sni = 0; sni < stockNative.length; sni++) {
      var snm = stockNative[sni];
      if (!snm || !snm.id) continue;
      if (!nativeRoleAllowed({ modelId: snm.id }, 'allowAsOrchestrator', stateCache) && !nativeRoleAllowed({ modelId: snm.id }, 'allowAsExecutor', stateCache)) continue;
      var snBase = stripNativeEffort(snm.id) || snm.id;
      var snLevels = Array.isArray(snm.thinkingLevels) && snm.thinkingLevels.length ? snm.thinkingLevels : ['low', 'medium', 'high'];
      for (var sl = 0; sl < snLevels.length; sl++) {
        var snEff = normalizeEffort(snLevels[sl]);
        var snSfx = snEff === 'xhigh' ? 'extra-high' : snEff;
        var snMid = snSfx ? (snBase + '-' + snSfx) : snBase;
        var snExists = false;
        for (var so = 0; so < out.length; so++) {
          var existingOpt = out[so];
          if (!existingOpt || existingOpt.disabled) continue;
          if (existingOpt.modelId === snMid) { snExists = true; break; }
          if (snMid === snBase && stripNativeEffort(existingOpt.modelId) === snBase) { snExists = true; break; }
        }
        if (snExists) continue;
        var snLabelBase = snm.label || formatModelDisplayName(snBase) || snBase;
        var snEffLbl = thinkingLabelForEffort(snEff);
        var snVar = snm.variants && snm.variants[snEff];
        var snSlotMatch = snVar && typeof snVar.enumSlot === 'string' ? /M(\d+)$/.exec(snVar.enumSlot) : null;
        var snSlotNum = snSlotMatch ? Number(snSlotMatch[1]) : 0;
        out.push({
          label: snEffLbl ? (snLabelBase + ' (' + snEffLbl + ')') : snLabelBase,
          value: snSlotNum ? enumValueForSlot(snSlotNum) : (0 - (sni * 10 + sl + 1)),
          modelId: snMid,
          model: (snVar && snVar.upstreamId) || snMid,
          modelAlias: undefined,
          disabled: false,
          supportedMimeTypes: new Map(),
          supportsImages: snm.supportsImages !== false,
          contextWindow: Number(snm.contextWindow || snm.checkpointLimit || snm.maxTokens) || 0,
          maxTokens: Number(snm.contextWindow || snm.checkpointLimit || snm.maxTokens) || 0,
          _agavaSyntheticStock: true
        });
      }
    }
    for (var m = 0; m < out.length; m++) {
      var item = out[m];
      if (!item) continue;
      if (isOrchestratorRow(item) && stateCache.effectiveOrchestratorContextWindow > 0) {
        out[m] = Object.assign({}, item, { contextWindow: stateCache.effectiveOrchestratorContextWindow, maxTokens: stateCache.effectiveOrchestratorContextWindow });
        continue;
      }
      var matchCm = matchCustomModel(item, stateCache.customModels);
      var customWin = matchCm && matchCm.cm ? Number(matchCm.cm.contextWindow) || 0 : 0;
      if (customWin > 0) {
        out[m] = Object.assign({}, item, { contextWindow: customWin, maxTokens: customWin });
      }
    }
    return out;
  }

  function stripNativeEffort(mid) {
    return typeof mid === 'string' ? mid.replace(NATIVE_EFFORT_RE, '') : '';
  }

  function findBestOptionForCustom(cm, modelOptions, state, forcedEffort) {
    if (!cm || !Array.isArray(modelOptions)) return null;
    var preferredEfforts = [];
    var fe = normalizeEffort(forcedEffort);
    if (fe) preferredEfforts.push(fe);
    else {
      var orch = (state && state.orchestrator) || {};
      var reasonEff = normalizeEffort(cm.reasoningEffort || '');
      if (reasonEff) preferredEfforts.push(reasonEff);
      if (preferredEfforts.indexOf('high') === -1) preferredEfforts.push('high');
      if (preferredEfforts.indexOf('medium') === -1) preferredEfforts.push('medium');
    }

    var variants = Array.isArray(cm.variants) ? cm.variants : [];
    var slug = customSlugOf(cm);

    var exactPairs = [];
    for (var i = 0; i < modelOptions.length; i++) {
      var o = modelOptions[i];
      if (!o || o.disabled) continue;
      var oMid = typeof o.modelId === 'string' ? o.modelId : '';
      var oMod = typeof o.model === 'string' ? o.model : '';
      for (var v = 0; v < variants.length; v++) {
        var vr = variants[v];
        if (!vr) continue;
        var vWire = vr.wireModel || vr.model || (cm.thinkingSlots && cm.thinkingSlots[vr.effort] ? slotPlaceholder(cm.thinkingSlots[vr.effort]) : '');
        var hit = (vr.modelId && oMid === vr.modelId) || (vWire && oMod === vWire) || (vWire && oMid === vWire);
        if (hit) {
          var dup = false;
          for (var d = 0; d < exactPairs.length; d++) { if (exactPairs[d].opt === o) dup = true; }
          if (!dup) exactPairs.push({ opt: o, effort: variantEffort(vr, o), variant: vr });
        }
      }
    }

    var slotPairs = [];
    if (exactPairs.length === 0) {
      for (var i2 = 0; i2 < modelOptions.length; i2++) {
        var o2 = modelOptions[i2];
        if (!o2 || o2.disabled) continue;
        var matchedVr = null;
        for (var v2 = 0; v2 < variants.length; v2++) {
          if (optionMatchesSlotNumber(o2, slotNumberFromVariant(variants[v2], cm))) { matchedVr = variants[v2]; break; }
        }
        if (!matchedVr && optionMatchesSlotNumber(o2, slotNumberFromVariant(null, cm))) matchedVr = null;
        else if (matchedVr !== null) slotPairs.push({ opt: o2, effort: variantEffort(matchedVr, o2) });
      }
    }

    var slugPairs = [];
    if (exactPairs.length === 0 && slotPairs.length === 0) {
      var cleanLabel = stripBaseLabel(cm.label || cm.displayName || '').toLowerCase();
      for (var i3 = 0; i3 < modelOptions.length; i3++) {
        var o3 = modelOptions[i3];
        if (!o3 || o3.disabled) continue;
        var oMid3 = typeof o3.modelId === 'string' ? o3.modelId : '';
        var lblBase = stripBaseLabel(o3.label || '').toLowerCase();
        var bySlug = slug && (oMid3 === slug || oMid3.indexOf(slug + '-') === 0 || oMid3.replace(CUSTOM_EFFORT_SUFFIX_RE, '') === slug);
        var byLabel = cleanLabel && lblBase === cleanLabel && (!oMid3 || oMid3.indexOf('bridge-') === 0 || !cm.id);
        if (bySlug || byLabel) {
          slugPairs.push({ opt: o3, effort: effortFromModelId(oMid3) || effortFromLabel(o3.label) });
        }
      }
    }

    var pool = exactPairs.length ? exactPairs : (slotPairs.length ? slotPairs : slugPairs);
    for (var p = 0; p < preferredEfforts.length; p++) {
      var want = preferredEfforts[p];
      for (var e = 0; e < pool.length; e++) {
        if (pool[e].effort === want && pool[e].opt) return pool[e].opt;
      }
    }
    if (pool.length > 0) return pool[0].opt;
    return null;
  }

  // Builds merged groupedModels so native vOc/wOc registers custom families in effortIndex (mX WeakMap).
  function buildEffortIndex(origWOc, opts, groupedModels) {
    ensureStarted();
    var enriched = Array.isArray(opts) ? enrichModelOptions(opts) : opts;
    var mergedGrouped = Object.assign({}, (groupedModels && typeof groupedModels === 'object') ? groupedModels : {});
    var cmList = (stateCache && Array.isArray(stateCache.customModels)) ? stateCache.customModels : [];

    // Collect candidate families: map baseSlug -> { cm, suffixMap: { effort: suffix }, baseLabel }
    var families = new Map();

    function registerVariant(baseSlug, baseLabel, mid, eff, cm) {
      if (!baseSlug || !eff) return;
      var suffix = mid.slice(baseSlug.length + 1);
      if (!suffix || suffix === mid) return;
      var fam = families.get(baseSlug);
      if (!fam) {
        fam = { baseSlug: baseSlug, baseLabel: baseLabel || baseSlug, suffixMap: {}, cm: cm || null };
        families.set(baseSlug, fam);
      }
      if (cm && !fam.cm) fam.cm = cm;
      if (!Object.prototype.hasOwnProperty.call(fam.suffixMap, eff)) fam.suffixMap[eff] = suffix;
    }

    for (var i = 0; i < cmList.length; i++) {
      var cm = cmList[i];
      if (!cm || cm.enabled === false) continue;
      var cslug = customSlugOf(cm);
      if (!cslug) continue;
      var cvs = Array.isArray(cm.variants) ? cm.variants : [];
      for (var v = 0; v < cvs.length; v++) {
        var vr = cvs[v];
        if (!vr || !vr.modelId) continue;
        var eff = variantEffort(vr, null);
        if (eff) registerVariant(cslug, cm.label || cm.displayName || cslug, vr.modelId, eff, cm);
      }
    }

    if (Array.isArray(enriched)) {
      for (var j = 0; j < enriched.length; j++) {
        var o = enriched[j];
        if (!o || o.disabled || typeof o.modelId !== 'string' || o.modelId.indexOf('bridge-') !== 0) continue;
        var oEff = effortFromModelId(o.modelId);
        if (!oEff) continue;
        var baseS = o.modelId.replace(CUSTOM_EFFORT_SUFFIX_RE, '');
        var lbl = stripBaseLabel(o.label || '') || baseS;
        var matched = matchCustomModel(o, cmList);
        registerVariant(baseS, (matched && matched.cm && matched.cm.label) || lbl, o.modelId, oEff, (matched && matched.cm) || null);
      }
    }

    families.forEach(function (fam, baseSlug) {
      var effs = EFFORT_ORDER.filter(function (e) { return Boolean(fam.suffixMap[e]); });
      if (effs.length < 2) return;
      var stl = effs.map(function (e) {
        return { thinkingSuffix: fam.suffixMap[e], thinkingDisplayName: EFFORT_DISPLAY[e] || e };
      });
      var existing = mergedGrouped[baseSlug] || {};
      var cfgEff = normalizeEffort((fam.cm && fam.cm.reasoningEffort) || '');
      var cfgSuffix = cfgEff ? fam.suffixMap[cfgEff] : '';
      var defSuffix = '';
      if (cfgSuffix && effs.some(function (e) { return fam.suffixMap[e] === cfgSuffix; })) {
        defSuffix = cfgSuffix;
      } else if (existing.defaultThinkingSuffix && stl.some(function (s) { return s.thinkingSuffix === existing.defaultThinkingSuffix; }) && existing.defaultThinkingSuffix !== 'low') {
        defSuffix = existing.defaultThinkingSuffix;
      } else if (fam.suffixMap.medium) {
        defSuffix = fam.suffixMap.medium;
      } else if (fam.suffixMap.high) {
        defSuffix = fam.suffixMap.high;
      } else {
        defSuffix = stl[0].thinkingSuffix;
      }
      mergedGrouped[baseSlug] = {
        displayName: (fam.cm && (fam.cm.label || fam.cm.displayName)) || existing.displayName || fam.baseLabel,
        supportedThinkingLevels: stl,
        defaultThinkingSuffix: defSuffix
      };
    });

    var res = safeCall(function () { return origWOc(enriched, mergedGrouped); }, null);
    if (!res || typeof res.get !== 'function') {
      res = safeCall(function () { return origWOc(opts, groupedModels); }, new Map());
    }
    return res;
  }

  var STOCK_NATIVE_ALIASES = {
    'gemini-4-helium': 'gemini-helium',
    'gemini-helium': 'gemini-4-helium',
    'gemini-4-neon': 'gemini-neon',
    'gemini-neon': 'gemini-4-neon',
    'gemini-4-carbon': 'gemini-carbon',
    'gemini-carbon': 'gemini-4-carbon',
    'gemini-4-hydrogen': 'gemini-hydrogen',
    'gemini-hydrogen': 'gemini-4-hydrogen',
    'gemini-4-argon': 'gemini-argon',
    'gemini-argon': 'gemini-4-argon'
  };

  function nativeModelEntry(nativeMap, modelId) {
    if (!nativeMap || typeof nativeMap !== 'object' || !modelId) return null;
    if (nativeMap[modelId]) return nativeMap[modelId];
    var baseId = stripNativeEffort(modelId) || modelId;
    if (nativeMap[baseId]) return nativeMap[baseId];
    var alias = STOCK_NATIVE_ALIASES[baseId];
    if (alias && nativeMap[alias]) return nativeMap[alias];
    return null;
  }

  function nativeRoleAllowed(opt, allowKey, state) {
    if (!opt || typeof opt.modelId !== 'string' || !opt.modelId) return false;
    var orch = (state && state.orchestrator) || {};
    var nativeMap = orch.nativeModels || {};
    if (!nativeMap || typeof nativeMap !== 'object') return true;
    var entry = nativeModelEntry(nativeMap, opt.modelId);
    if (entry && entry[allowKey] === false) return false;
    return true;
  }

  // Keeps ALL effort variants of allowed models in role candidate pool so native pX/FOc and
  // qBd planner label resolve exact variant opt.value without collapsing to 1 effort.
  function roleCandidates(origFn, a, b, c) {
    ensureStarted();
    var modelOptions = Array.isArray(a) ? a : [];
    if (stateCache === null) {
      return safeCall(function () { return origFn(a, b, c); }, modelOptions.filter(function (f) { return f && !f.disabled; }));
    }
    var modelOptionsAll = enrichModelOptions(modelOptions);
    var role = b === 'executor' ? 'executor' : 'orchestrator';
    var allowKey = role === 'executor' ? 'allowAsExecutor' : 'allowAsOrchestrator';
    var unspec = safeCall(function () { return D.J.Model.UNSPECIFIED; }, 0);
    var customModels = Array.isArray(stateCache.customModels) ? stateCache.customModels : [];

    var out = [];
    var seenValues = new Set();
    var allowedCustomSlugs = new Set();
    for (var c = 0; c < customModels.length; c++) {
      var cm = customModels[c];
      if (cm && cm.enabled !== false && cm[allowKey]) allowedCustomSlugs.add(customSlugOf(cm));
    }

    for (var i = 0; i < modelOptionsAll.length; i++) {
      var f = modelOptionsAll[i];
      if (!f || f.disabled || isOrchestratorRow(f)) continue;
      if (f.value === unspec) continue;
      if (f.modelId === undefined) continue;

      if (isCustomOption(f, stateCache)) {
        var matched = matchCustomModel(f, customModels);
        var slug = matched && matched.cm ? customSlugOf(matched.cm) : (typeof f.modelId === 'string' ? f.modelId.replace(CUSTOM_EFFORT_SUFFIX_RE, '') : '');
        if (!allowedCustomSlugs.has(slug)) continue;
        var ck = typeof f.value === 'number' ? 'v:' + f.value : 'm:' + f.modelId;
        if (!seenValues.has(ck)) { seenValues.add(ck); out.push(f); }
        continue;
      }

      if (nativeRoleAllowed(f, allowKey, stateCache)) {
        var nk = typeof f.value === 'number' ? 'v:' + f.value : 'm:' + f.modelId;
        if (!seenValues.has(nk)) { seenValues.add(nk); out.push(f); }
      }
    }
    return out;
  }

  function resolveModelLabel(idOrSlug, modelOptions, customModels) {
    var res = resolveRawModelLabel(idOrSlug, modelOptions, customModels);
    return formatModelDisplayName(res) || res;
  }

  function resolveRawModelLabel(idOrSlug, modelOptions, customModels) {
    if (!idOrSlug || typeof idOrSlug !== 'string') return tr('Default', 'По умолчанию');
    var raw = idOrSlug;
    var bare = raw.indexOf('bridge-') === 0 ? raw.slice('bridge-'.length) : raw;
    if (Array.isArray(customModels)) {
      for (var i = 0; i < customModels.length; i++) {
        var cm = customModels[i];
        if (!cm) continue;
        var slug = customSlugOf(cm);
        var baseNoEffort = raw.replace(CUSTOM_EFFORT_SUFFIX_RE, '');
        if (raw === cm.id || raw === slug || bare === String(cm.id || '') || baseNoEffort === slug) {
          return customDisplayLabelWithProvider(cm, cm.label || cm.displayName || raw, stateCache);
        }
        if (Array.isArray(cm.variants)) {
          for (var v = 0; v < cm.variants.length; v++) {
            if (cm.variants[v] && cm.variants[v].modelId === raw) {
              return customDisplayLabelWithProvider(cm, cm.label || cm.displayName || cm.variants[v].label || raw, stateCache);
            }
          }
        }
      }
    }
    if (Array.isArray(modelOptions)) {
      for (var j = 0; j < modelOptions.length; j++) {
        var o = modelOptions[j];
        if (!o) continue;
        if (o.modelId === raw || (o.model && o.model === raw)) {
          var baseLbl = stripBaseLabel(o.label);
          return baseLbl || o.label || raw;
        }
      }
      var baseRaw = stripNativeEffort(raw);
      if (baseRaw !== raw) {
        for (var k = 0; k < modelOptions.length; k++) {
          var o2 = modelOptions[k];
          if (o2 && o2.modelId && stripNativeEffort(o2.modelId) === baseRaw) {
            return stripBaseLabel(o2.label) || o2.label || baseRaw;
          }
        }
      }
    }
    var cleanRaw = stripNativeEffort(raw);
    if (cleanRaw !== raw && cleanRaw.length <= 28 && cleanRaw.indexOf('bridge-') !== 0) return cleanRaw;
    return raw.length > 28 ? raw.slice(0, 27) + '…' : raw;
  }

function stripBaseLabel(label) {
    if (typeof label !== 'string') return '';
    var m = /^(.*?)\s*\((?:none|minimal|low|medium|high|extra\s+high|xhigh|max)(?:\s+thinking)?\)\s*$/i.exec(label);
    return m ? m[1].trim() : label;
  }

  var GEAR_PATH_D = 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.77 1.02 1.42 1.09H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z';

  function detectIconId(modelId, label, provider) {
    var s = String(modelId || '') + ' ' + String(label || '') + ' ' + String(provider || '');
    if (/deepseek/i.test(s)) return 'deepseek';
    if (/kimi|moonshot/i.test(s)) return 'kimi';
    if (/qwen|qwq|tongyi/i.test(s)) return 'qwen';
    if (/claude|anthropic/i.test(s)) return 'claude';
    if (/gemini.*web|google[\s_-]*web|gemini-web-/i.test(s)) return 'gemini-web';
    if (/gemini|google/i.test(s)) return 'gemini';
    if (/grok|x-ai|xai/i.test(s)) return 'grok';
    if (/glm|chatglm|zhipu|z\.ai/i.test(s)) return 'glm';
    if (/(?:^|[/\-_\s])gpt(?:[-_\s]|\b)|openai|chatgpt|(?:^|[/\-_\s])o[134](?:[-_\s]|\b)|o[134]-mini|gpt-/i.test(s)) return 'gpt';
    return 'default';
  }

  var BRAND_ICON_COLORS = {
    deepseek: '#4d6bfe',
    kimi: '#c4b5fd',
    qwen: '#c084fc',
    gpt: '#10a37f',
    claude: '#d97757',
    gemini: '#60a5fa',
    'gemini-web': '#60a5fa',
    grok: '#e4e4e7',
    glm: '#60a5fa',
    'default': 'var(--foreground, #e4e4e7)'
  };

  function resolveIconId(explicit, modelId, label, provider) {
    if (explicit && explicit !== 'auto') {
      if (!D.iconDefs || D.iconDefs[explicit]) return explicit;
    }
    return detectIconId(modelId, label, provider);
  }

  function renderModelIcon(iconId, opts) {
    var size = (opts && opts.size) || 16;
    var id = iconId || 'default';
    var def = (D.iconDefs && D.iconDefs[id]) || { shapes: [] };
    if (!D.iconDefs || !D.iconDefs[id]) id = id || 'default';
    var shapes = (def.shapes || []).map(function (entry, idx) {
      var tag = entry[0];
      var attrs = Object.assign({ key: 'sh-' + idx }, entry[1] || {});
      return D.I.createElement(tag, attrs);
    });
    return D.I.createElement('svg', {
      viewBox: def.viewBox || '0 0 24 24',
      width: size,
      height: size,
      fill: 'none',
      'data-agava-brand-icon': id,
      'aria-hidden': 'true',
      focusable: 'false',
      className: (opts && opts.className) || 'shrink-0',
      style: { color: (opts && opts.color) || BRAND_ICON_COLORS[id] || BRAND_ICON_COLORS['default'], display: 'block' }
    }, shapes);
  }

  function renderOrchestratorIcon(size) {
    var sz = size || 16;
    return D.I.createElement('svg', {
      viewBox: '0 0 24 24',
      width: sz,
      height: sz,
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.8',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'data-agava-orchestrator-icon': '1',
      'aria-hidden': 'true',
      focusable: 'false',
      style: { display: 'block' }
    },
      D.I.createElement('circle', { cx: '12', cy: '5', r: '2.6' }),
      D.I.createElement('circle', { cx: '5.5', cy: '18.5', r: '2.6' }),
      D.I.createElement('circle', { cx: '18.5', cy: '18.5', r: '2.6' }),
      D.I.createElement('path', { d: 'M12 7.6v3.4m0 0-5 5m5-5 5 5' })
    );
  }

  function renderGearSvg(size) {
    var sz = size || 14;
    return D.I.createElement('svg', {
      viewBox: '0 0 24 24',
      width: sz,
      height: sz,
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.8',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
      focusable: 'false',
      className: 'shrink-0',
      style: { color: 'var(--foreground, #f4f4f6)', display: 'block' }
    },
      D.I.createElement('circle', { cx: '12', cy: '12', r: '3' }),
      D.I.createElement('path', { d: GEAR_PATH_D })
    );
  }

  function renderPortal(node) {
    return safeCall(function () {
      var doc = typeof document !== 'undefined' ? document : null;
      if (!doc || !doc.body) return node;
      var rdom = (D && D.ReactDOM && typeof D.ReactDOM.createPortal === 'function') ? D.ReactDOM
        : (typeof globalThis !== 'undefined' && globalThis.ReactDOM && typeof globalThis.ReactDOM.createPortal === 'function') ? globalThis.ReactDOM
        : null;
      if (rdom) return rdom.createPortal(node, doc.body);
      return node;
    }, node);
  }

  function renderPortalTo(node, targetEl) {
    return safeCall(function () {
      if (!targetEl) return node;
      var rdom = (D && D.ReactDOM && typeof D.ReactDOM.createPortal === 'function') ? D.ReactDOM
        : (typeof globalThis !== 'undefined' && globalThis.ReactDOM && typeof globalThis.ReactDOM.createPortal === 'function') ? globalThis.ReactDOM
        : null;
      if (rdom) return rdom.createPortal(node, targetEl);
      return node;
    }, node);
  }

  function computeSettingsFlyoutPos(anchorEl, flyoutW, flyoutH) {
    var fw = flyoutW || 228;
    var fh = flyoutH || 260;
    var winW = (typeof window !== 'undefined' && window.innerWidth) ? window.innerWidth : 1280;
    var winH = (typeof window !== 'undefined' && window.innerHeight) ? window.innerHeight : 800;
    var rowRect = safeCall(function () { return anchorEl && anchorEl.getBoundingClientRect ? anchorEl.getBoundingClientRect() : null; }, null)
      || { left: 420, right: 660, top: 80, bottom: 112, width: 240, height: 32 };
    var menuRect = null;
    var menuEl = null;
    safeCall(function () {
      if (anchorEl && typeof anchorEl.closest === 'function') {
        var found = anchorEl.closest('.agy-overlay, [data-testid="model-selector-content"], [role="menu"]');
        if (found && typeof found.getBoundingClientRect === 'function') {
          menuEl = found;
          menuRect = found.getBoundingClientRect();
        }
      }
    });
    if (!menuRect && anchorEl && anchorEl.parentElement) {
      safeCall(function () {
        var cur = anchorEl.parentElement;
        for (var hop = 0; cur && hop < 8; hop++, cur = cur.parentElement) {
          var r = cur.getBoundingClientRect ? cur.getBoundingClientRect() : null;
          if (r && r.width >= 180 && r.width < winW * 0.65 && r.left <= rowRect.left + 2 && r.right >= rowRect.right - 2) {
            menuRect = r;
          }
        }
      });
    }
    var menuLeft = menuRect && menuRect.width >= 150 ? menuRect.left : rowRect.left;
    var left = menuLeft - fw - SUBPANEL_GAP_PX;
    var side = 'left';
    if (left < 8) {
      var rightEdge = menuRect && menuRect.width >= 150 ? menuRect.right : rowRect.right;
      left = Math.min(rightEdge + SUBPANEL_GAP_PX, winW - fw - 8);
      side = 'right';
    }
    var topBase = menuRect && typeof menuRect.top === 'number' ? Math.min(rowRect.top, menuRect.top + 120) : rowRect.top;
    var top = Math.max(8, Math.min(topBase - 8, winH - fh - 8));
    var canMountInMenu = false;
    if (menuEl) {
      canMountInMenu = safeCall(function () {
        if (typeof getComputedStyle !== 'function') return true;
        var cs = getComputedStyle(menuEl);
        var ov = cs.overflow || '';
        var ox = cs.overflowX || '';
        var oy = cs.overflowY || '';
        return ov !== 'hidden' && ox !== 'hidden' && oy !== 'hidden';
      }, true);
    }
    return {
      left: Math.round(left),
      top: Math.round(top),
      side: side,
      menuEl: menuEl,
      menuRect: menuRect,
      localTop: menuRect ? Math.round(top - menuRect.top) : 0,
      canMountInMenu: Boolean(canMountInMenu)
    };
  }

  function isStockVisibleInMenu(opt, state) {
    if (!opt || typeof opt.modelId !== 'string') return true;
    var orch = (state && state.orchestrator) || {};
    var entry = nativeModelEntry(orch.nativeModels || {}, opt.modelId);
    return !(entry && entry.enabledInSelector === false);
  }

  var lastActiveModelsSig = '';
  var activeModelsPostInFlight = false;
  function reportActiveMenuModels(items) {
    if (!Array.isArray(items) || !items.length || typeof fetch !== 'function') return;
    var sig = items.map(function (it) { return it.id + ':' + it.label; }).join('|');
    if (!sig || sig === lastActiveModelsSig || activeModelsPostInFlight) return;
    activeModelsPostInFlight = true;
    Promise.resolve()
      .then(function () {
        return fetch('/__agava_hub__/active-models', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ models: items })
        });
      })
      .then(function (res) {
        activeModelsPostInFlight = false;
        if (res && res.ok) {
          lastActiveModelsSig = sig;
          if (res.json) return res.json().then(function (data) {
            if (data && Array.isArray(data.nativeCatalogModels)) {
              var base = stateCache || { ok: true, customModels: [], orchestrator: {} };
              setStateData(Object.assign({}, base, { nativeCatalogModels: data.nativeCatalogModels }));
            }
          }).catch(function () {});
        }
        return null;
      })
      .catch(function () { activeModelsPostInFlight = false; });
  }

  var KNOWN_BASE_MODEL_NAMES = {
    'gemini-4-neon': 'Gemini Neon',
    'gemini-neon': 'Gemini Neon',
    'gemini-4-carbon': 'Gemini Carbon',
    'gemini-carbon': 'Gemini Carbon',
    'gemini-4-helium': 'Gemini Helium',
    'gemini-helium': 'Gemini Helium',
    'gemini-4-hydrogen': 'Gemini Hydrogen',
    'gemini-hydrogen': 'Gemini Hydrogen',
    'gemini-4-argon': 'Gemini Argon',
    'gemini-argon': 'Gemini Argon',
    'claude-opus-5-5': 'Claude Opus 5.5',
    'claude-sonnet-5-5': 'Claude Sonnet 5.5',
    'claude-opus-4-6': 'Claude Opus 4.6',
    'claude-sonnet-4-6': 'Claude Sonnet 4.6'
  };

  function formatModelDisplayName(raw) {
    if (raw === undefined || raw === null) return '';
    var s0 = String(raw).trim();
    if (!s0) return '';
    if (s0.indexOf('bridge-') === 0) return s0;
    var base = stripNativeEffort(s0) || s0;
    var cleanBase = stripBaseLabel(base).trim() || base;
    var key = cleanBase.toLowerCase().replace(/^models\//, '');
    if (KNOWN_BASE_MODEL_NAMES[key]) return KNOWN_BASE_MODEL_NAMES[key];
    if (cleanBase.indexOf('-') === -1 && cleanBase.indexOf('_') === -1) return cleanBase;
    var spaced = cleanBase
      .replace(/-(\d+)-(\d+)$/g, '-$1.$2')
      .replace(/[_-]+/g, ' ')
      .replace(/\b(\w)/g, function (_, ch) { return ch.toUpperCase(); })
      .replace(/\bGpt\b/g, 'GPT');
    return spaced || cleanBase;
  }

  function stopMenuClose(e) {
    safeCall(function () { if (e && e.preventDefault) e.preventDefault(); });
    safeCall(function () { if (e && e.stopPropagation) e.stopPropagation(); });
  }

  function formatCtxShort(n) {
    var v = Number(n) || 0;
    if (v >= 1000000) return (Math.round(v / 100000) / 10) + 'M';
    if (v >= 1000) return Math.round(v / 1000) + 'k';
    return String(v);
  }

  function cmFromOption(opt) {
    var m = matchCustomModel(opt, (stateCache && stateCache.customModels) || []);
    return m ? m.cm : null;
  }

  function canonicalIdForOption(opt, cm) {
    if (cm) return customSlugOf(cm) || opt.modelId || opt.label;
    return stripNativeEffort(opt && opt.modelId) || (opt && (opt.modelId || opt.model)) || '';
  }

  function findActiveRoleEffort(role, modelOptions, ctx, settingsStore) {
    var orch = (stateCache && stateCache.orchestrator) || {};
    var id = role === 'orchestrator' ? (orch.orchestratorModelId || 'gemini-4-neon') : orch.executorModelId;
    var baseActiveId = id ? stripNativeEffort(String(id)) : '';
    if (!userPickedRoleEffort[role]) {
      var nativeVal = null;
      safeCall(function () {
        if (role === 'orchestrator' && ctx && ctx.orchestratorPick && typeof ctx.orchestratorPick.model === 'number' &&
            (!D.J || !D.J.Model || ctx.orchestratorPick.model !== D.J.Model.UNSPECIFIED)) {
          nativeVal = ctx.orchestratorPick.model;
          return;
        }
        if (settingsStore) {
          var st = typeof settingsStore.getState === 'function' ? settingsStore.getState() : settingsStore;
          var pKey = D.ij && (role === 'orchestrator' ? D.ij.ORCHESTRATOR_MODEL : D.ij.ORCHESTRATOR_EXECUTOR_MODEL);
          if (st && typeof st.getPrefValue === 'function' && pKey) {
            var pv = st.getPrefValue(pKey);
            if (typeof pv === 'number' && pv !== 0 && (!D.J || !D.J.Model || pv !== D.J.Model.UNSPECIFIED)) nativeVal = pv;
          }
        }
      });
      if (nativeVal !== null && Array.isArray(modelOptions)) {
        for (var ni = 0; ni < modelOptions.length; ni++) {
          var no = modelOptions[ni];
          if (no && no.value === nativeVal && no.modelId) {
            var noBase = no.modelId.indexOf('bridge-') === 0 ? no.modelId.replace(CUSTOM_EFFORT_SUFFIX_RE, '') : stripNativeEffort(no.modelId);
            var wantBase = baseActiveId && baseActiveId.indexOf('bridge-') === 0 ? baseActiveId.replace(CUSTOM_EFFORT_SUFFIX_RE, '') : baseActiveId;
            if (noBase === wantBase || String(id) === no.modelId) {
              var ne = variantEffort(null, no);
              if (ne) return ne;
            }
          }
        }
      }
    }
    var explicit = normalizeEffort(role === 'orchestrator' ? orch.orchestratorEffort : (orch.executorEffort || orch.reasoningEffort));
    if (explicit) return explicit;
    var fromId = effortFromModelId(id);
    if (fromId) return fromId;
    if (Array.isArray(modelOptions) && baseActiveId) {
      for (var i = 0; i < modelOptions.length; i++) {
        var o = modelOptions[i];
        if (o && o.modelId && stripNativeEffort(o.modelId) === baseActiveId) {
          var e = effortFromModelId(o.modelId) || effortFromLabel(o.label);
          if (e) return e;
        }
      }
    }
    return role === 'orchestrator' ? 'high' : '';
  }

  function formatRoleEffortShort(eff) {
    var e = normalizeEffort(eff);
    if (e === 'xhigh') return 'XHigh';
    return thinkingLabelForEffort(e);
  }

  function findActiveRoleLabel(role, modelOptions, customModels, ctx, settingsStore) {
    var orch = (stateCache && stateCache.orchestrator) || {};
    var id = role === 'orchestrator' ? (orch.orchestratorModelId || 'gemini-4-neon') : (orch.executorModelId || '');
    if (!id) return tr('Auto', 'Авто');
    var lbl = resolveModelLabel(id, modelOptions, customModels);
    var eff = findActiveRoleEffort(role, modelOptions, ctx, settingsStore);
    var effText = eff ? formatRoleEffortShort(eff) : '';
    return effText ? lbl + ' · ' + effText : lbl;
  }

  function findOrchestratorRow(modelOptions) {
    if (!Array.isArray(modelOptions)) return null;
    for (var i = 0; i < modelOptions.length; i++) {
      var o = modelOptions[i];
      if (o && o.modelId === 'gemini-pro-orchestrator-neon' && !o.disabled) return o;
    }
    for (var j = 0; j < modelOptions.length; j++) {
      var o2 = modelOptions[j];
      if (o2 && isOrchestratorRow(o2) && !o2.disabled) return o2;
    }
    return null;
  }

  function syncHubMode(selectedModel) {
    if (typeof fetch !== 'function') return;
    var mode = isOrchestratorRow(selectedModel) ? 'orchestrator' : 'direct';
    var selectedModelId = (selectedModel && typeof selectedModel.modelId === 'string') ? selectedModel.modelId : '';
    var key = mode + '|' + selectedModelId;
    if (key === lastHubModeKey) return;
    lastHubModeKey = key;
    Promise.resolve()
      .then(function () {
        return fetch('/__agava_hub__/mode', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: mode, selectedModelId: selectedModelId })
        });
      })
      .then(function (res) {
        if (res && res.ok) return res.json().catch(function () { return null; });
        lastHubModeKey = null;
        return null;
      })
      .catch(function () {
        lastHubModeKey = null;
      });
  }

  var pendingCustomPick = null;
  var lastCustomRefreshAt = 0;

  function findRealCustomOption(cm, targetOpt, effName) {
    var ctxOpts = [];
    safeCall(function () {
      var c = D.BX && D.BX();
      if (c && Array.isArray(c.modelOptions)) ctxOpts = c.modelOptions;
    });
    var realPool = [];
    var baseSrc = lastRawModelOptions.length ? lastRawModelOptions : ctxOpts;
    for (var i = 0; i < baseSrc.length; i++) {
      var po = baseSrc[i];
      if (po && !po.disabled && po._agavaSynthetic !== true && realPool.indexOf(po) === -1) realPool.push(po);
    }
    for (var q = 0; q < ctxOpts.length; q++) {
      var qo = ctxOpts[q];
      if (qo && !qo.disabled && qo._agavaSynthetic !== true && realPool.indexOf(qo) === -1) realPool.push(qo);
    }
    if (!cm) return null;
    var targetReal = targetOpt && targetOpt._agavaSynthetic !== true ? targetOpt : null;
    if (targetReal) {
      for (var a = 0; a < realPool.length; a++) if (realPool[a] === targetReal) return realPool[a];
      for (var a2 = 0; a2 < realPool.length; a2++) {
        var ra = realPool[a2];
        if ((targetReal.modelId && ra.modelId === targetReal.modelId) ||
            (targetReal.value !== undefined && ra.value === targetReal.value && ra.label === targetReal.label)) return ra;
      }
    }
    var cmOpts = [];
    try { cmOpts = enrichModelOptions(realPool); } catch (_) { cmOpts = realPool; }
    var best = null;
    try { best = findBestOptionForCustom(cm, cmOpts, stateCache, effName); } catch (_) { best = null; }
    if (best && best._agavaSynthetic !== true) return best;
    return null;
  }

  function requestPendingCustomPick(ctx, targetOpt, cm, effName) {
    if (!ctx || typeof ctx.setSelectedModel !== 'function') return false;
    var realNow = findRealCustomOption(cm, targetOpt, effName);
    if (realNow) {
      pendingCustomPick = null;
      safeCall(function () { ctx.setSelectedModel(realNow); syncHubMode(realNow); });
      return true;
    }
    pendingCustomPick = { cm: cm || null, targetOpt: targetOpt || null, effName: effName || '', ctx: ctx };
    var now = Date.now();
    if (now - lastCustomRefreshAt >= 4000) {
      lastCustomRefreshAt = now;
      var refreshFn = ctx.refreshModels || (ctx.catalog && ctx.catalog.refreshModels);
      if (typeof refreshFn === 'function') {
        safeCall(function () { refreshFn.call(ctx); });
      }
    }
    return false;
  }

  function flushPendingCustomPick(opts) {
    if (!pendingCustomPick) return;
    var list = Array.isArray(opts) ? opts : lastRawModelOptions;
    var realPool = [];
    for (var i = 0; i < list.length; i++) {
      var o = list[i];
      if (o && !o.disabled && o._agavaSynthetic !== true) realPool.push(o);
    }
    var pp = pendingCustomPick;
    var found = findRealCustomOption(pp.cm, pp.targetOpt, pp.effName);
    if (!found) {
      // Direct match in freshly delivered options pool
      if (pp.targetOpt) {
        for (var j = 0; j < realPool.length; j++) {
          var r = realPool[j];
          if ((pp.targetOpt.modelId && r.modelId === pp.targetOpt.modelId) ||
              (pp.targetOpt.value !== undefined && r.value === pp.targetOpt.value && r.label === pp.targetOpt.label)) { found = r; break; }
        }
      }
    }
    if (found) {
      pendingCustomPick = null;
      var pickCtx = pp.ctx || safeCall(function () { return D.BX && D.BX(); }, null) || {};
      if (typeof pickCtx.setSelectedModel === 'function') {
        safeCall(function () { pickCtx.setSelectedModel(found); syncHubMode(found); });
      }
    }
  }

  function prepareModelOptions(opts, selectedModel) {
    lastRawModelOptions = Array.isArray(opts) ? opts.slice() : [];
    safeCall(function () { syncHubMode(selectedModel); });
    var enriched = enrichModelOptions(opts);
    safeCall(function () { flushPendingCustomPick(enriched); });
    return enriched;
  }

  function prepareModelSorts(sorts) {
    ensureStarted();
    if (!Array.isArray(sorts) || !stateCache) return sorts;
    try {
      return sorts.map(function (s) {
        if (!s || !Array.isArray(s.groups)) return s;
        return Object.assign({}, s, {
          groups: s.groups.map(function (g) {
            if (!g || !Array.isArray(g.options)) return g;
            return Object.assign({}, g, {
              options: g.options.filter(function (o) {
                if (!o) return false;
                if (isCustomOption(o, stateCache)) return false;
                return isStockVisibleInMenu(o, stateCache);
              })
            });
          })
        });
      });
    } catch (_) {
      return sorts;
    }
  }

  function prepareGroupedModels(grouped) {
    ensureStarted();
    var out = Object.assign({}, (grouped && typeof grouped === 'object') ? grouped : {});
    var cms = (stateCache && Array.isArray(stateCache.customModels)) ? stateCache.customModels : [];
    for (var i = 0; i < cms.length; i++) {
      var cm = cms[i];
      if (!cm || cm.enabled === false) continue;
      var vs = Array.isArray(cm.variants) ? cm.variants : [];
      var levels = [];
      var seen = new Set();
      for (var v = 0; v < vs.length; v++) {
        var vr = vs[v];
        if (!vr || !vr.modelId) continue;
        var eff = variantEffort(vr, null);
        if (!eff || seen.has(eff)) continue;
        var mid = vr.modelId;
        var sfx = mid.indexOf('bridge-') === 0 ? mid.slice(customSlugOf(cm).length + 1) : '';
        if (!sfx) sfx = eff === 'xhigh' ? 'extra-high' : eff;
        seen.add(eff);
        levels.push({ eff: eff, thinkingSuffix: sfx, thinkingDisplayName: EFFORT_DISPLAY[eff] || eff });
      }
      if (levels.length < 2) continue;
      levels.sort(function (a, b) { return EFFORT_ORDER.indexOf(a.eff) - EFFORT_ORDER.indexOf(b.eff); });
      var cslug = customSlugOf(cm);
      var cfgEff = normalizeEffort(cm.reasoningEffort || '');
      var defSfx = levels[0].thinkingSuffix;
      for (var k = 0; k < levels.length; k++) { if (levels[k].eff === cfgEff) defSfx = levels[k].thinkingSuffix; }
      out[cslug] = {
        displayName: cm.label || cm.displayName || cslug,
        supportedThinkingLevels: levels.map(function (l) { return { thinkingSuffix: l.thinkingSuffix, thinkingDisplayName: l.thinkingDisplayName }; }),
        defaultThinkingSuffix: defSfx
      };
    }
    return out;
  }

  function handlePickRole(role, opt, cm, effort, ctx, settingsStore) {
    ensureStarted();
    if (!opt) return;
    if ((cm || (opt && opt._agavaSynthetic)) && opt._agavaSynthetic === true) {
      var resolvedReal = findRealCustomOption(cm, opt, effort);
      if (!resolvedReal) {
        requestPendingCustomPick(ctx || {}, opt, cm || (cmFromOption(opt)), effort);
      } else {
        opt = resolvedReal;
      }
    }
    if (userPickedRoleEffort) userPickedRoleEffort[role === 'executor' ? 'executor' : 'orchestrator'] = true;
    var modelOptions = enrichModelOptions((ctx && Array.isArray(ctx.modelOptions) && ctx.modelOptions.length ? ctx.modelOptions : lastRawModelOptions) || []);
    var b = ctx && ctx.setSelectedModel;
    var canonId = canonicalIdForOption(opt, cm);
    if (!canonId) return;

    var effNorm = normalizeEffort(effort || variantEffort(null, opt));
    if (effNorm === 'none' || effNorm === 'minimal') effNorm = '';

    var patch = role === 'orchestrator'
      ? { orchestratorModelId: canonId, orchestratorEffort: effNorm, enabled: true }
      : { executorModelId: canonId, executorEffort: effNorm, reasoningEffort: effNorm, enabled: true, executorSlot: '' };

    var baseState = stateCache || { ok: true, customModels: [], orchestrator: {} };
    setStateData(Object.assign({}, baseState, {
      orchestrator: Object.assign({}, baseState.orchestrator || {}, patch)
    }));

    postOrchestrator(patch);
    applyNativeRolePrefs(settingsStore, patch, modelOptions);

    safeCall(function () {
      var st = null;
      if (settingsStore && typeof settingsStore.getState === 'function') st = settingsStore.getState();
      else if (settingsStore && typeof settingsStore.setPrefValue === 'function') st = settingsStore;
      var prefKey = D.ij && (role === 'orchestrator' ? D.ij.ORCHESTRATOR_MODEL : D.ij.ORCHESTRATOR_EXECUTOR_MODEL);
      if (st && prefKey) {
        if (typeof st.setPrefValues === 'function') st.setPrefValues({ [prefKey]: opt.value });
        else if (typeof st.setPrefValue === 'function') st.setPrefValue(prefKey, opt.value);
      }
    });

    if (role === 'orchestrator') {
      safeCall(function () {
        var pick = ctx && ctx.orchestratorPick;
        if (pick && typeof pick.select === 'function') pick.select(opt.value);
      });
    }

    var orchRow = findOrchestratorRow(modelOptions);
    if (orchRow && typeof b === 'function' && !(ctx && ctx.selectedModel && isOrchestratorRow(ctx.selectedModel))) {
      safeCall(function () { b(orchRow); syncHubMode(orchRow); });
    }
  }

  function handlePickRoleContext(role, val) {
    ensureStarted();
    var patch = role === 'orchestrator' ? { orchestratorContextLimit: val } : { executorContextLimit: val };
    var baseState = stateCache || { ok: true, customModels: [], orchestrator: {} };
    setStateData(Object.assign({}, baseState, {
      orchestrator: Object.assign({}, baseState.orchestrator || {}, patch)
    }));
    postOrchestrator(patch);
  }

  function resolveRoleMaxContextWindow(role, modelOptions) {
    var orch = (stateCache && stateCache.orchestrator) || {};
    var id = role === 'orchestrator' ? (orch.orchestratorModelId || 'gemini-4-neon') : (orch.executorModelId || 'gemini-4-hydrogen');
    var raw = String(id || '');
    var customModels = (stateCache && Array.isArray(stateCache.customModels)) ? stateCache.customModels : [];
    for (var i = 0; i < customModels.length; i++) {
      var cm = customModels[i];
      if (!cm) continue;
      var cslug = customSlugOf(cm);
      if (raw === cslug || (cm.id && String(cm.id) === raw) || (cslug && raw.indexOf(cslug + '-') === 0)) {
        if (Number(cm.contextWindow) > 0) return Number(cm.contextWindow);
      }
    }
    var base = stripNativeEffort(raw);
    if (Array.isArray(modelOptions)) {
      for (var j = 0; j < modelOptions.length; j++) {
        var o = modelOptions[j];
        if (!o) continue;
        if (o.modelId === raw || (base && stripNativeEffort(o.modelId) === base)) {
          var w = Number(o.contextWindow || o.maxTokens) || 0;
          if (w >= 4096) return w;
        }
      }
    }
    var stMax = role === 'orchestrator' ? Number(stateCache && stateCache.orchestratorModelMaxWindow) : Number(stateCache && stateCache.executorModelMaxWindow);
    if (stMax >= 4096) return stMax;
    var nativeList = (stateCache && Array.isArray(stateCache.nativeCatalogModels)) ? stateCache.nativeCatalogModels : [];
    for (var n = 0; n < nativeList.length; n++) {
      var nm = nativeList[n];
      if (!nm) continue;
      if (nm.id === raw || (base && nm.id === base)) {
        var nw = Number(nm.contextWindow || nm.checkpointLimit || nm.maxTokens) || 0;
        if (nw >= 4096) return nw;
      }
    }
    if (/claude/i.test(raw)) return 256000;
    return 512000;
  }

  // Groups Stock and Custom API models into ONE entry per model family with effort variants list.
  function pickDefaultEffortKey(byEff, preferred) {
    var pref = normalizeEffort(preferred);
    if (pref && byEff.has(pref)) return pref;
    if (byEff.has('high')) return 'high';
    if (byEff.has('medium')) return 'medium';
    for (var i = 0; i < EFFORT_ORDER.length; i++) {
      var e = EFFORT_ORDER[i];
      if (e !== 'low' && byEff.has(e)) return e;
    }
    if (byEff.has('low')) return 'low';
    if (byEff.has('')) return '';
    return byEff.size ? byEff.keys().next().value : '';
  }

  function buildRoleModelGroups(role, modelOptions, state, groupedModels) {
    var allowKey = role === 'orchestrator' ? 'allowAsOrchestrator' : 'allowAsExecutor';
    var customModels = (state && Array.isArray(state.customModels)) ? state.customModels : [];
    modelOptions = Array.isArray(modelOptions) ? modelOptions : [];
    var gm = groupedModels || {};

    var stockMap = new Map();
    var stockOrder = [];

    for (var i = 0; i < modelOptions.length; i++) {
      var o = modelOptions[i];
      if (!o || o.disabled || o.modelId === undefined || o.modelId === '') continue;
      if (isOrchestratorRow(o)) continue;
      if (isCustomOption(o, state)) continue;
      if (typeof o.modelId === 'string' && o.modelId.indexOf('bridge-') === 0) continue;
      if (!nativeRoleAllowed(o, allowKey, state)) continue;
      var baseKey = stripNativeEffort(o.modelId) || o.modelId;
      if (!stockMap.has(baseKey)) {
        stockMap.set(baseKey, { cm: null, baseId: baseKey, label: formatModelDisplayName(baseKey) || stripBaseLabel(o.label || o.modelId) || baseKey, byEffort: new Map(), firstOpt: o });
        stockOrder.push(baseKey);
      }
      var grp = stockMap.get(baseKey);
      var eff = effortFromModelId(o.modelId) || effortFromLabel(o.label) || '';
      if (eff) {
        if (!grp.byEffort.has(eff)) grp.byEffort.set(eff, o);
      } else if (!grp.byEffort.has('')) {
        grp.byEffort.set('', o);
      }
    }

    function toStockItem(grp) {
      var variants = [];
      var ordered = EFFORT_ORDER.filter(function (e) { return grp.byEffort.has(e); });
      if (grp.byEffort.has('')) ordered.push('');
      for (var k = 0; k < ordered.length; k++) {
        var eff = ordered[k];
        var opt = grp.byEffort.get(eff);
        variants.push({
          effort: eff,
          shortLabel: EFFORT_SHORT[eff] || '',
          displayLabel: eff ? (grp.label + ' · ' + (EFFORT_DISPLAY[eff] || eff)) : grp.label,
          opt: opt
        });
      }
      var gmEntry = gm && typeof gm === 'object' ? gm[grp.baseId] : null;
      var gmDef = gmEntry && gmEntry.defaultThinkingSuffix ? normalizeEffort(gmEntry.defaultThinkingSuffix) : '';
      if (!gmDef || !grp.byEffort.has(gmDef)) gmDef = '';
      var defEff = gmDef || (grp.byEffort.has('medium') ? 'medium' : pickDefaultEffortKey(grp.byEffort, ''));
      var defOpt = grp.byEffort.get(defEff) || grp.firstOpt;
      return {
        key: 'stock-' + grp.baseId,
        cm: null,
        baseId: grp.baseId,
        label: grp.label,
        variants: variants,
        defaultEffort: defEff,
        defaultOpt: defOpt
      };
    }

    var stock = stockOrder.map(function (k) { return toStockItem(stockMap.get(k)); });
    var custom = [];
    var web = [];
    for (var c = 0; c < customModels.length; c++) {
      var cm = customModels[c];
      if (!cm || cm.enabled === false || !cm[allowKey]) continue;
      var vs = Array.isArray(cm.variants) ? cm.variants : [];
      var byEff = new Map();
      var firstOpt = null;
      for (var vi = 0; vi < vs.length; vi++) {
        var vr = vs[vi];
        if (!vr) continue;
        var vOpt = findBestOptionForCustom({ ...cm, variants: [vr] }, modelOptions, state);
        if (!vOpt || vOpt.disabled) continue;
        if (!firstOpt) firstOpt = vOpt;
        var vEff = variantEffort(vr, vOpt);
        if (!byEff.has(vEff)) byEff.set(vEff, vOpt);
      }
      if (!firstOpt) continue;
      if (vs.length < 2 && cm.reasoningEffort) {
        var extraVars = buildCustomEffortVariants(cm, modelOptions);
        for (var evi = 0; evi < extraVars.length; evi++) {
          var ev = extraVars[evi];
          if (ev && ev.opt && !byEff.has(ev.effort)) byEff.set(ev.effort, ev.opt);
        }
      }
      if (byEff.size === 0) byEff.set('', firstOpt);
      var cOrder = EFFORT_ORDER.filter(function (e) { return byEff.has(e); });
      if (byEff.has('')) cOrder.push('');
      var cVariants = cOrder.map(function (eff) {
        var opt = byEff.get(eff);
        var lbl = thinkingLabelForEffort(eff);
        return {
          effort: eff,
          shortLabel: EFFORT_SHORT[eff] || '',
          displayLabel: lbl ? (cm.label + ' · ' + lbl) : (opt.label || cm.label),
          opt: opt
        };
      });
      var defCEff = pickDefaultEffortKey(byEff, cm.reasoningEffort);
      var defOpt = byEff.get(defCEff) || firstOpt;
      var grpItem = {
        key: (cm.source === 'gemini-web' ? 'web-' : 'custom-') + (customSlugOf(cm) || cm.id || c),
        cm: cm,
        baseId: customSlugOf(cm),
        label: cm.label || cm.displayName || stripBaseLabel(firstOpt.label),
        variants: cVariants,
        defaultEffort: defCEff,
        defaultOpt: defOpt
      };
      if (cm.source === 'gemini-web') web.push(grpItem);
      else custom.push(grpItem);
    }

    return { stock: stock, custom: custom, web: web };
  }

  function optionIsActiveVariant(opt, role, state, modelOptions, ctx, settingsStore) {
    if (!opt || !opt.modelId) return false;
    var orch = (state && state.orchestrator) || {};
    var activeId = role === 'orchestrator' ? (orch.orchestratorModelId || 'gemini-4-neon') : orch.executorModelId;
    if (!activeId) return false;
    var cleanActive = String(activeId).replace(/^models\//, '');
    var optBase = opt.modelId.indexOf('bridge-') === 0 ? opt.modelId.replace(CUSTOM_EFFORT_SUFFIX_RE, '') : stripNativeEffort(opt.modelId);
    var activeBase = cleanActive.indexOf('bridge-') === 0 ? cleanActive.replace(CUSTOM_EFFORT_SUFFIX_RE, '') : stripNativeEffort(cleanActive);
    if (optBase !== activeBase && opt.modelId !== cleanActive) return false;
    var wantEff = findActiveRoleEffort(role, modelOptions, ctx, settingsStore);
    var thisEff = variantEffort(null, opt);
    if (wantEff && thisEff) return wantEff === thisEff;
    return true;
  }

  var NATIVE_ROW_BASE = 'agy-overlay-item group w-full pl-1.5 pr-2 py-1 text-left text-sm cursor-pointer select-none outline-none no-focus-ring transition-colors flex items-center rounded-md gap-1.5 bg-transparent border-0';
  var NATIVE_EFFORT_TEXT = 'shrink-0 opacity-70 text-sm font-normal';

  function shouldShowProviderInModelNames(st) {
    var s = st === undefined ? stateCache : st;
    if (!s || typeof s !== 'object') return false;
    return s.showProviderInModelNames === true || Boolean(s.uiSettings && s.uiSettings.showProviderInModelNames === true);
  }

  function escapeReLiteral(str) {
    return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function stripTrailingProviderSuffix(label, cm) {
    var raw = stripBaseLabel(String(label || '')).trim();
    if (!raw || (cm && cm.source === 'gemini-web')) return raw;
    var prof = cm && cm.profileName ? String(cm.profileName).trim() : '';
    if (prof) {
      var reProf = new RegExp('\\s*\\(\\s*' + escapeReLiteral(prof) + '\\s*\\)\\s*$', 'i');
      if (reProf.test(raw)) return raw.replace(reProf, '').trim();
      var compactProf = prof.replace(/\s+/g, '');
      if (compactProf && compactProf.toLowerCase() !== prof.toLowerCase()) {
        var reCompact = new RegExp('\\s*\\(\\s*' + escapeReLiteral(compactProf) + '\\s*\\)\\s*$', 'i');
        if (reCompact.test(raw)) return raw.replace(reCompact, '').trim();
      }
    }
    return raw;
  }

  function hasCleanNameCollision(cm, cleanBase, st) {
    var s = st === undefined ? stateCache : st;
    var list = (s && Array.isArray(s.customModels)) ? s.customModels : [];
    if (!cleanBase || list.length < 2) return false;
    var targetKey = cleanBase.toLowerCase();
    var myProv = String((cm && (cm.profileId || cm.profileName)) || '').toLowerCase();
    for (var i = 0; i < list.length; i++) {
      var other = list[i];
      if (!other || other.enabled === false || other.source === 'gemini-web') continue;
      if (other.id === cm.id) continue;
      var otherBase = stripTrailingProviderSuffix(other.label || other.displayName || '', other).toLowerCase();
      var otherProv = String(other.profileId || other.profileName || '').toLowerCase();
      if (otherBase === targetKey && otherProv !== myProv) return true;
    }
    return false;
  }

  function formatCustomDisplayParts(cm, fallbackLabel, st) {
    var s = st === undefined ? stateCache : st;
    var rawLbl = String((cm && (cm.label || cm.displayName)) || fallbackLabel || '').trim();
    var base = stripTrailingProviderSuffix(rawLbl, cm) || rawLbl;
    if (!base) return { name: '', badge: '', fullText: '' };
    if (cm && cm.source === 'gemini-web') {
      return { name: base, badge: '', fullText: base };
    }
    var prof = cm && cm.profileName ? String(cm.profileName).trim() : '';
    var showProv = shouldShowProviderInModelNames(s);
    if (showProv && prof) {
      var withProv = base + ' (' + prof + ')';
      return { name: withProv, badge: '', fullText: withProv };
    }
    if (prof && hasCleanNameCollision(cm, base, s)) {
      return { name: base, badge: prof, fullText: base + ' (' + prof + ')' };
    }
    return { name: base, badge: '', fullText: base };
  }

  function customDisplayLabelWithProvider(cm, fallbackLabel, st) {
    return formatCustomDisplayParts(cm, fallbackLabel, st).fullText;
  }

  function pickPreferredCustomVariant(effVariants, cm, selectedModel) {
    if (!effVariants || !effVariants.length) return null;
    if (selectedModel && selectedModel.modelId) {
      for (var i = 0; i < effVariants.length; i++) {
        if (effVariants[i].opt && effVariants[i].opt.modelId === selectedModel.modelId) return effVariants[i];
      }
    }
    var pref = normalizeEffort(cm && cm.reasoningEffort);
    if (pref) {
      for (var p = 0; p < effVariants.length; p++) {
        if (effVariants[p].effort === pref) return effVariants[p];
      }
    }
    for (var h = 0; h < effVariants.length; h++) { if (effVariants[h].effort === 'high') return effVariants[h]; }
    for (var m = 0; m < effVariants.length; m++) { if (effVariants[m].effort === 'medium') return effVariants[m]; }
    for (var n = 0; n < effVariants.length; n++) { if (effVariants[n].effort && effVariants[n].effort !== 'low') return effVariants[n]; }
    return effVariants[0];
  }

  function renderNativeEffortHeader() {
    var ReactLib = D.I;
    if (D.MBd) {
      return ReactLib.createElement(D.MBd, { variant: 'submenu' });
    }
    return ReactLib.createElement('div', {
      'data-testid': 'model-selector-effort-header',
      className: 'flex select-none items-center justify-between gap-1.5 px-2 py-1 text-sm font-medium text-muted-foreground'
    }, ReactLib.createElement('span', { className: 'whitespace-nowrap' }, tr('Thinking effort', 'Уровень размышлений')));
  }

  function effortLabelText(eff) {
    return thinkingLabelForEffort(eff) || formatRoleEffortShort(eff) || EFFORT_DISPLAY[eff] || eff;
  }

function AgavaRoleModelItem(props) {
    var ReactLib = D.I;
    var item = props.item || { variants: [], label: '' };
    var role = props.role === 'executor' ? 'executor' : 'orchestrator';
    var modelOptions = props.modelOptions || [];
    var ctxStore = safeCall(function () { return ReactLib.useContext(D.Pl); }, null);
    var ctxHook = safeCall(function () { return D.BX(); }, null);
    var ctx = props.ctx || ctxHook || {};
    var settingsStore = props.settingsStore || ctxStore;
    var onPick = typeof props.onPick === 'function' ? props.onPick : function () {};
    if (typeof ReactLib.useSyncExternalStore === 'function') {
      ReactLib.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
    }

    var variants = Array.isArray(item.variants) ? item.variants : [];
    var hasMultipleEfforts = variants.length >= 2 && variants.some(function (v) { return Boolean(v && v.effort); });

    var activeVariant = null;
    for (var vi = 0; vi < variants.length; vi++) {
      if (optionIsActiveVariant(variants[vi].opt, role, stateCache, modelOptions, ctx, settingsStore)) {
        activeVariant = variants[vi];
        break;
      }
    }
    var rowSelected = Boolean(activeVariant);
    var defaultVariant = null;
    if (item.defaultEffort) {
      for (var de = 0; de < variants.length; de++) {
        if (normalizeEffort(variants[de] && variants[de].effort) === normalizeEffort(item.defaultEffort)) { defaultVariant = variants[de]; break; }
      }
    }
    if (!defaultVariant && item.defaultOpt) {
      for (var di = 0; di < variants.length; di++) {
        if (variants[di] && variants[di].opt === item.defaultOpt) { defaultVariant = variants[di]; break; }
      }
    }
    if (!defaultVariant && item.defaultOpt) {
      var dOptEff = variantEffort(null, item.defaultOpt);
      for (var dj = 0; dj < variants.length; dj++) {
        if (variants[dj] && variantEffort(null, variants[dj].opt) === dOptEff) { defaultVariant = variants[dj]; break; }
      }
    }
    if (!defaultVariant) {
      for (var nl = 0; nl < variants.length; nl++) {
        if (variants[nl] && variants[nl].effort && variants[nl].effort !== 'low') { defaultVariant = variants[nl]; break; }
      }
    }
    if (!defaultVariant) defaultVariant = variants[0] || null;

    var pickVariant = activeVariant || defaultVariant || {
      effort: variantEffort(null, item.defaultOpt) || '',
      opt: item.defaultOpt || null
    };

    var iconNode = null;
    if (!item.cm) {
      var icDetails = (pickVariant.opt && pickVariant.opt.iconDetails)
        || (item.defaultOpt && item.defaultOpt.iconDetails)
        || (variants[0] && variants[0].opt && variants[0].opt.iconDetails)
        || null;
      if (icDetails && D.zX) {
        iconNode = safeCall(function () {
          return ReactLib.createElement(D.zX, { iconDetails: icDetails, reserveSlot: false });
        }, null);
      }
    }
    if (!iconNode) {
      var iid = item.cm
        ? resolveIconId(item.cm.icon, item.cm.model || item.baseId, item.label, item.cm.provider || item.cm.profileName)
        : detectIconId(item.baseId, item.label, '');
      iconNode = renderModelIcon(iid, { size: 15, className: 'shrink-0' });
    }

    var curEff = (activeVariant && activeVariant.effort) || pickVariant.effort || (item.cm ? normalizeEffort(item.cm.reasoningEffort) : '') || '';
    var currentEffortText = (curEff && curEff !== 'none') ? effortLabelText(curEff) : '';
    var nameParts = item.cm ? formatCustomDisplayParts(item.cm, item.label, stateCache) : { name: item.label, badge: '', fullText: item.label };
    var displayName = nameParts.fullText;

    var iconWrap = ReactLib.createElement('span', { 'data-icon': '', className: 'inline-flex shrink-0 w-4 h-4 items-center justify-center', style: { flex: '0 0 auto', flexShrink: 0 } }, iconNode);
    var nameSpan = ReactLib.createElement('span', {
      className: 'min-w-0 text-ellipsis whitespace-nowrap text-sm text-left',
      style: { flex: '1 1 0%', minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', fontWeight: 400, fontSize: '14px', lineHeight: '20px' }
    }, nameParts.name);
    var collisionBadge = nameParts.badge
      ? ReactLib.createElement('span', {
          'data-testid': 'agava-provider-collision-badge',
          className: 'text-xs opacity-70 whitespace-nowrap',
          style: { flex: '0 0 auto', flexShrink: 0, maxWidth: '38%', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', fontSize: '10.5px', opacity: 0.65, padding: '0 4px', borderRadius: '4px', backgroundColor: 'rgba(255,255,255,0.06)' }
        }, nameParts.badge)
      : null;
    var leftGroup = ReactLib.createElement('span', {
      key: 'agava-role-left',
      style: { display: 'flex', alignItems: 'center', gap: '6px', flex: '1 1 0%', minWidth: 0, overflow: 'hidden' }
    }, iconWrap, nameSpan, collisionBadge);

    var effortSpan = currentEffortText
      ? ReactLib.createElement('span', {
          'data-testid': 'agava-role-effort-label',
          className: NATIVE_EFFORT_TEXT,
          style: { flex: '0 0 auto', flexShrink: 0, whiteSpace: 'nowrap' }
        }, currentEffortText)
      : null;
    var activeCheckEl = (rowSelected && hasMultipleEfforts)
      ? ReactLib.createElement('svg', {
          key: 'agava-role-active-check',
          'data-testid': 'agava-role-active-check',
          width: '13', height: '13', viewBox: '0 0 16 16', fill: 'none',
          stroke: THEME_ACCENT, strokeWidth: '2', strokeLinecap: 'round', strokeLinejoin: 'round',
          className: 'shrink-0',
          style: { flex: '0 0 auto', flexShrink: 0, color: THEME_ACCENT }
        }, ReactLib.createElement('path', { d: 'M3 8.5l3.2 3.2L13 4.8' }))
      : null;
    var rightGroup = (effortSpan || activeCheckEl)
      ? ReactLib.createElement('span', {
          key: 'agava-role-right',
          style: { display: 'inline-flex', alignItems: 'center', gap: '4px', flex: '0 0 auto', flexShrink: 0, whiteSpace: 'nowrap', marginLeft: '4px' }
        }, effortSpan, activeCheckEl)
      : null;

    var keepNonBoldHover = function (e) {
      if (e && e.currentTarget && e.currentTarget.style) e.currentTarget.style.fontWeight = '400';
    };
    var rowBaseStyle = {
      display: 'flex',
      alignItems: 'center',
      gap: '6px',
      width: '100%',
      maxWidth: '100%',
      minHeight: '28px',
      height: '28px',
      padding: '4px 8px 4px 6px',
      fontSize: '14px',
      lineHeight: '20px',
      fontWeight: 400,
      boxSizing: 'border-box',
      overflow: 'hidden',
      flexShrink: 0
    };

    if (hasMultipleEfforts) {
      var trigger = ReactLib.createElement(D.$M, {
        selected: false,
        'data-testid': 'agava-role-model-item',
        'data-agava-role-item': '1',
        'data-model-label': displayName,
        'data-selected': rowSelected ? 'true' : 'false',
        className: rowSelected ? 'text-foreground' : '',
        style: rowSelected ? Object.assign({}, rowBaseStyle, { backgroundColor: THEME_ACCENT_BG }) : rowBaseStyle,
        onMouseEnter: keepNonBoldHover,
        onDesktopClick: function () { if (pickVariant.opt) onPick(role, pickVariant.opt, item.cm, curEff || pickVariant.effort); }
      }, leftGroup, rightGroup);

      var submenuItems = variants.map(function (v, idx) {
        if (!v || !v.opt) return null;
        var isAct = rowSelected && normalizeEffort(v.effort) === normalizeEffort(curEff);
        return ReactLib.createElement(D.SM, {
          key: (v.effort || 'default') + '-' + idx,
          selected: isAct,
          closeOnClick: false,
          'data-testid': 'agava-role-effort-btn',
          'data-effort': v.effort,
          style: { fontWeight: 400, fontSize: '12px' },
          onClick: function (e) {
            stopMenuClose(e);
            onPick(role, v.opt, item.cm, v.effort);
          }
        }, ReactLib.createElement('span', {
          'data-testid': 'model-selector-effort-option',
          'data-effort': v.effort,
          className: 'truncate'
        }, v.effort ? effortLabelText(v.effort) : tr('Default', 'По умолчанию')));
      });

      var submenu = ReactLib.createElement(D.RM, {
        side: 'right',
        align: 'start',
        offset: ORCH_SUBPANEL_RM_OFFSET,
        collisionBoundary: 'viewport',
        className: 'min-w-40 max-w-60',
        style: { zIndex: 7000 },
        'data-testid': 'agava-role-effort-list',
        onSelect: stopMenuClose
      }, renderNativeEffortHeader(), submenuItems);

      var portaledSubmenu = D.pCb
        ? ReactLib.createElement(D.pCb, { container: typeof document !== 'undefined' ? document.body : void 0, style: { zIndex: 7000 } }, submenu)
        : renderPortal(submenu);

      return ReactLib.createElement(D.ZM, { title: displayName }, trigger, portaledSubmenu);
    }

    return ReactLib.createElement(D.SM, {
      selected: rowSelected,
      closeOnClick: false,
      'data-testid': 'agava-role-model-item',
      'data-agava-role-item': '1',
      'data-model-label': displayName,
      className: 'gap-1.5 font-normal',
      style: rowBaseStyle,
      onMouseEnter: keepNonBoldHover,
      onClick: function (e) {
        stopMenuClose(e);
        if (pickVariant.opt) onPick(role, pickVariant.opt, item.cm, curEff || pickVariant.effort);
      }
    }, leftGroup, rightGroup);
  }

  function applyNativeRolePrefs(settingsStore, patch, modelOptions) {
    safeCall(function () {
      if (!settingsStore || !D.ij) return;
      var st = typeof settingsStore.getState === 'function' ? settingsStore.getState() : settingsStore;
      if (!st) return;
      var prefObj = {};
      if (patch.orchestratorModelId !== undefined && D.ij.ORCHESTRATOR_MODEL) {
        var oOpt = resolveRoleOptionValue(patch.orchestratorModelId, patch.orchestratorEffort, modelOptions);
        if (oOpt && oOpt.value !== undefined) prefObj[D.ij.ORCHESTRATOR_MODEL] = oOpt.value;
      }
      if (patch.executorModelId !== undefined && D.ij.ORCHESTRATOR_EXECUTOR_MODEL) {
        var eOpt = resolveRoleOptionValue(patch.executorModelId, patch.executorEffort || patch.reasoningEffort, modelOptions);
        if (eOpt && eOpt.value !== undefined) prefObj[D.ij.ORCHESTRATOR_EXECUTOR_MODEL] = eOpt.value;
      }
      if (Object.keys(prefObj).length) {
        if (typeof st.setPrefValues === 'function') st.setPrefValues(prefObj);
        else if (typeof st.setPrefValue === 'function') {
          Object.keys(prefObj).forEach(function (k) { st.setPrefValue(k, prefObj[k]); });
        }
      }
    });
  }

  function resolveRoleOptionValue(modelId, effort, modelOptions) {
    var srcOpts = Array.isArray(modelOptions) && modelOptions.length ? modelOptions : lastRawModelOptions;
    var modelOptionsResolved = enrichModelOptions(Array.isArray(srcOpts) ? srcOpts : []);
    var customModels = (stateCache && Array.isArray(stateCache.customModels)) ? stateCache.customModels : [];
    var cleanId = String(modelId || '').replace(/^models\//, '');
    if (!cleanId) return null;
    for (var i = 0; i < customModels.length; i++) {
      var cm = customModels[i];
      if (!cm) continue;
      var cslug = customSlugOf(cm);
      if (cleanId === cslug || String(cm.id) === cleanId || cleanId.indexOf(cslug + '-') === 0) {
        var cmOpts = modelOptionsResolved;
        return findBestOptionForCustom(cm, cmOpts, stateCache, effort || findRoleEffortFromRef(cleanId));
      }
    }
    var wantEff = normalizeEffort(effort) || effortFromModelId(cleanId) || '';
    var base = stripNativeEffort(cleanId);
    var enriched = modelOptionsResolved;
    if (wantEff) {
      for (var j = 0; j < enriched.length; j++) {
        var o = enriched[j];
        if (o && !o.disabled && o.modelId && stripNativeEffort(o.modelId) === base && (variantEffort(null, o) || effortFromModelId(o.modelId)) === wantEff) return o;
      }
    }
    for (var k = 0; k < enriched.length; k++) {
      var o2 = enriched[k];
      if (o2 && !o2.disabled && o2.modelId && (o2.modelId === cleanId || stripNativeEffort(o2.modelId) === base)) return o2;
    }
    return null;
  }

  function findRoleEffortFromRef(ref) {
    var e = effortFromModelId(ref);
    if (e) return e;
    var orch = (stateCache && stateCache.orchestrator) || {};
    return normalizeEffort(orch.executorEffort || orch.reasoningEffort || orch.orchestratorEffort) || 'high';
  }

  function activateOrchestratorMode(ctx, settingsStore, enable) {
    var orchState = (stateCache && stateCache.orchestrator) || {};
    var orchModelId = orchState.orchestratorModelId || 'gemini-4-neon';
    var execModelId = orchState.executorModelId || '';
    var patch = {
      enabled: enable !== false,
      orchestratorModelId: orchModelId,
      executorModelId: execModelId,
      executorSlot: ''
    };
    if (orchState.orchestratorEffort) patch.orchestratorEffort = orchState.orchestratorEffort;
    if (orchState.executorEffort || orchState.reasoningEffort) {
      patch.executorEffort = orchState.executorEffort || orchState.reasoningEffort;
      patch.reasoningEffort = patch.executorEffort;
    }
    var baseState = stateCache || { ok: true, customModels: [], orchestrator: {} };
    setStateData(Object.assign({}, baseState, {
      orchestrator: Object.assign({}, orchState, patch)
    }));
    postOrchestrator(patch);
    applyNativeRolePrefs(settingsStore, patch, (ctx && Array.isArray(ctx.modelOptions) && ctx.modelOptions.length) ? ctx.modelOptions : lastRawModelOptions);

    var modelOptions = enrichModelOptions((ctx && Array.isArray(ctx.modelOptions)) ? ctx.modelOptions : lastRawModelOptions);
    var target = null;
    if (enable !== false) {
      var oOpt = resolveRoleOptionValue(orchModelId, orchState.orchestratorEffort, modelOptions);
      var orchRow = findOrchestratorRow(modelOptions);
      // Select native Orchestrator row so Hub's planner/executor pair drives both models and bypasses direct mode.
      target = orchRow || oOpt;
    } else {
      target = resolveRoleOptionValue(orchModelId, orchState.orchestratorEffort, modelOptions);
    }
    if (target && ctx && typeof ctx.setSelectedModel === 'function') {
      safeCall(function () { ctx.setSelectedModel(target); });
      safeCall(function () { syncHubMode(target); });
    }
    if (enable !== false && typeof fetch === 'function') {
      safeCall(function () {
        fetch('/__agava_hub__/mode', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'orchestrator', selectedModelId: (target && target.modelId) || 'gemini-pro-orchestrator-neon' })
        });
      });
    }
  }

  var DEFAULT_MAIN_MENU_GEOM = { width: 280, padLeft: 4, padRight: 4, borderLeft: 1, borderRight: 1, rowWidth: 270, found: false };

  function measureMainModelMenuGeometry(anchorEl) {
    var fallback = Object.assign({}, DEFAULT_MAIN_MENU_GEOM);
    var doc = typeof document !== 'undefined' ? document : null;
    if (!doc) return fallback;
    var insideOrchSub = function (el) {
      if (!el || typeof el.closest !== 'function') return false;
      return Boolean(el.closest('[data-testid="agava-orchestrator-submenu"]'));
    };
    var findMainContainer = function () {
      var candidate = null;
      var orchTrig = null;
      if (anchorEl && !insideOrchSub(anchorEl)) {
        orchTrig = anchorEl;
      } else if (typeof doc.querySelector === 'function') {
        orchTrig = doc.querySelector('[data-testid="model-selector-orchestrator"]');
      }
      var panelFromTrig = safeCall(function () {
        if (!orchTrig || typeof orchTrig.closest !== 'function') return null;
        return orchTrig.closest('.agy-overlay, [role="menu"]') || orchTrig.closest('[data-testid="model-selector-panel"]');
      }, null);
      if (panelFromTrig && !insideOrchSub(panelFromTrig)) candidate = panelFromTrig;
      if (!candidate && typeof doc.querySelector === 'function') {
        var msp = doc.querySelector('[data-testid="model-selector-panel"]');
        if (msp && !insideOrchSub(msp)) {
          candidate = safeCall(function () { return msp.closest('.agy-overlay, [role="menu"]') || msp; }, msp);
        }
      }
      if (!candidate && typeof doc.querySelectorAll === 'function') {
        var overlays = doc.querySelectorAll('.agy-overlay, [role="menu"]');
        for (var i = 0; i < overlays.length; i++) {
          var ov = overlays[i];
          if (!ov || insideOrchSub(ov)) continue;
          if (ov.querySelector && (ov.querySelector('[data-testid="model-selector-panel"]') || ov.querySelector('[data-testid="model-selector-orchestrator"]') || ov.querySelector('[data-testid="model-selector-effort-group-row"]') || ov.querySelector('[data-testid="agava-custom-model-row"]'))) {
            candidate = ov;
            break;
          }
        }
      }
      return candidate;
    };
    var mainEl = findMainContainer();
    if (!mainEl || typeof mainEl.getBoundingClientRect !== 'function') return fallback;
    var rect = mainEl.getBoundingClientRect();
    if (!rect || !Number.isFinite(rect.width) || rect.width < 160 || rect.width > 600) return fallback;
    var cs = (typeof getComputedStyle === 'function') ? safeCall(function () { return getComputedStyle(mainEl); }, null) : null;
    var padLeft = cs ? (parseFloat(cs.paddingLeft) || 0) : 4;
    var padRight = cs ? (parseFloat(cs.paddingRight) || 0) : 4;
    var borderLeft = cs ? (parseFloat(cs.borderLeftWidth) || 0) : 0;
    var borderRight = cs ? (parseFloat(cs.borderRightWidth) || 0) : 0;
    var rowWidth = 0;
    safeCall(function () {
      if (!mainEl.querySelector) return;
      var sampleRow = mainEl.querySelector('[data-testid="model-selector-effort-group-row"], [data-testid="agava-custom-model-row"], [data-testid="model-selector-orchestrator"]');
      if (sampleRow && !insideOrchSub(sampleRow) && typeof sampleRow.getBoundingClientRect === 'function') {
        var rr = sampleRow.getBoundingClientRect();
        if (rr && rr.width >= 140 && rr.width <= rect.width + 0.5) rowWidth = rr.width;
      }
    });
    if (!rowWidth) rowWidth = Math.max(140, rect.width - borderLeft - borderRight - padLeft - padRight);
    return {
      width: Math.round(rect.width * 10) / 10,
      padLeft: Math.round(padLeft * 10) / 10,
      padRight: Math.round(padRight * 10) / 10,
      borderLeft: Math.round(borderLeft * 10) / 10,
      borderRight: Math.round(borderRight * 10) / 10,
      rowWidth: Math.round(rowWidth * 10) / 10,
      found: true,
      el: mainEl
    };
  }

  function renderUnifiedSectionHeading(ReactLib, key, testId, text) {
    return ReactLib.createElement('div', {
      key: key,
      'data-testid': testId,
      className: 'text-[11px] font-medium text-muted-foreground select-none shrink-0',
      style: {
        height: '20px',
        lineHeight: '16px',
        padding: '2px 8px',
        margin: 0,
        boxSizing: 'border-box',
        display: 'flex',
        alignItems: 'center',
        flexShrink: 0
      }
    }, text);
  }

  function applyExactPanelGeometry(panelEl, geom) {
    if (!panelEl || !geom || !geom.width) return;
    safeCall(function () {
      var w = geom.width;
      panelEl.style.width = w + 'px';
      panelEl.style.minWidth = w + 'px';
      panelEl.style.maxWidth = 'min(' + w + 'px, calc(100vw - 16px))';
      panelEl.style.boxSizing = 'border-box';
      var padL = geom.padLeft;
      var padR = geom.padRight;
      if (typeof getComputedStyle === 'function' && geom.rowWidth > 0) {
        var pcs = getComputedStyle(panelEl);
        var pBorderX = (parseFloat(pcs.borderLeftWidth) || 0) + (parseFloat(pcs.borderRightWidth) || 0);
        var targetInner = geom.rowWidth;
        var currentInner = w - pBorderX - padL - padR;
        if (Math.abs(currentInner - targetInner) > 0.5) {
          var symPad = Math.max(0, (w - pBorderX - targetInner) / 2);
          padL = Math.round(symPad * 10) / 10;
          padR = Math.round(symPad * 10) / 10;
        }
      }
      panelEl.style.paddingLeft = padL + 'px';
      panelEl.style.paddingRight = padR + 'px';
    });
  }

  function AgavaOrchestratorMenuItem(props) {
    var ReactLib = D.I;
    var ctx = safeCall(function () { return D.BX(); }, null) || {};
    var modelOptions = enrichModelOptions(Array.isArray(ctx.modelOptions) ? ctx.modelOptions : []);
    if (typeof ReactLib.useSyncExternalStore === 'function') ReactLib.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
    var selected = ctx.selectedModel;
    var activeTabState = ReactLib.useState('orchestrator');
    var activeTab = activeTabState[0];
    var setActiveTab = activeTabState[1];

    var triggerRef = typeof ReactLib.useRef === 'function' ? ReactLib.useRef(null) : { current: null };
    var panelRef = typeof ReactLib.useRef === 'function' ? ReactLib.useRef(null) : { current: null };
    var menuGeomState = ReactLib.useState(function () { return measureMainModelMenuGeometry(null); });
    var measuredGeom = menuGeomState[0];
    var setMeasuredGeom = menuGeomState[1];
    var liveGeom = measureMainModelMenuGeometry(triggerRef.current);
    var menuGeom = liveGeom.found ? liveGeom : (measuredGeom && measuredGeom.found ? measuredGeom : DEFAULT_MAIN_MENU_GEOM);
    var syncPanelGeometry = function () {
      var g = measureMainModelMenuGeometry(triggerRef.current);
      if (g.found && panelRef.current) applyExactPanelGeometry(panelRef.current, g);
      if (g.found && (!measuredGeom || !measuredGeom.found || Math.abs(g.width - measuredGeom.width) > 0.5 || Math.abs(g.rowWidth - measuredGeom.rowWidth) > 0.5)) {
        safeCall(function () { setMeasuredGeom(g); });
      }
    };
    if (typeof ReactLib.useEffect === 'function') {
      ReactLib.useEffect(function () {
        var g = measureMainModelMenuGeometry(triggerRef.current);
        if (g.found && panelRef.current) applyExactPanelGeometry(panelRef.current, g);
        if (g.found && (!measuredGeom || !measuredGeom.found || Math.abs(g.width - measuredGeom.width) > 0.5 || Math.abs(g.rowWidth - measuredGeom.rowWidth) > 0.5)) {
          safeCall(function () { setMeasuredGeom(g); });
        }
        var obs = null;
        if (g.found && g.el && typeof ResizeObserver === 'function') {
          safeCall(function () {
            obs = new ResizeObserver(function () {
              var next = measureMainModelMenuGeometry(triggerRef.current);
              if (next.found && panelRef.current) applyExactPanelGeometry(panelRef.current, next);
              if (next.found) safeCall(function () { setMeasuredGeom(next); });
            });
            obs.observe(g.el);
          });
        }
        return function () {
          if (obs && typeof obs.disconnect === 'function') safeCall(function () { obs.disconnect(); });
        };
      }, []);
    }

    var settingsStore = safeCall(function () { return ReactLib.useContext(D.Pl); }, null);
    var orchState = (stateCache && stateCache.orchestrator) || {};
    var customModels = (stateCache && stateCache.customModels) || [];
    var groupedModels = (ctx.userStatus && ctx.userStatus.cascadeModelConfigData && ctx.userStatus.cascadeModelConfigData.groupedModels) || {};
    var orchLabel = findActiveRoleLabel('orchestrator', modelOptions, customModels, ctx, settingsStore);
    var execLabel = findActiveRoleLabel('executor', modelOptions, customModels, ctx, settingsStore);
    var isOrchModeActive = (Boolean(selected && isOrchestratorRow(selected)) || stateCache && stateCache.hubMode === 'orchestrator') && stateCache !== null ? (Boolean(selected && isOrchestratorRow(selected)) || (stateCache && stateCache.hubMode === 'orchestrator' && !selected)) : Boolean(selected && isOrchestratorRow(selected));

    var iconEl = ReactLib.createElement('span', {
      'data-icon': '',
      className: 'inline-flex shrink-0 w-4 h-4 items-center justify-center text-foreground'
    }, renderOrchestratorIcon(15));

    var pairText = (orchLabel || '') + ' / ' + (execLabel || tr('Auto', 'Авто'));
    var triggerRow = ReactLib.createElement(D.$M, {
      ref: triggerRef,
      selected: Boolean(isOrchModeActive),
      'data-testid': 'model-selector-orchestrator',
      'data-model-label': 'Orchestrator',
      onPointerEnter: syncPanelGeometry,
      onFocus: syncPanelGeometry,
      onDesktopClick: function () { activateOrchestratorMode(ctx, settingsStore, true); }
    },
      iconEl,
      ReactLib.createElement('span', { key: 'agava-orch-title', className: 'shrink-0 text-sm text-left' }, 'Orchestrator'),
      ReactLib.createElement('span', {
        key: 'agava-orch-pair',
        className: 'ml-auto min-w-0 overflow-hidden text-ellipsis whitespace-nowrap opacity-70 text-xs max-w-40',
        title: pairText,
        'data-testid': 'agava-orchestrator-pair-badge'
      }, pairText)
    );

    var role = activeTab === 'executor' ? 'executor' : 'orchestrator';
    var otherRole = role === 'executor' ? 'orchestrator' : 'executor';
    var stateForGroups = stateCache || { customModels: [], orchestrator: {} };
    var orchLists = buildRoleModelGroups('orchestrator', modelOptions, stateForGroups, groupedModels);
    var execLists = buildRoleModelGroups('executor', modelOptions, stateForGroups, groupedModels);
    var lists = role === 'executor' ? execLists : orchLists;
    var otherLists = role === 'executor' ? orchLists : execLists;

    function listKeySig(grps) {
      var s = [];
      var secs = [grps && grps.stock, grps && grps.custom, grps && grps.web];
      for (var si = 0; si < secs.length; si++) {
        var arr = Array.isArray(secs[si]) ? secs[si] : [];
        s.push(arr.length + ':' + arr.map(function (it) { return it && it.key; }).join(','));
      }
      return s.join('|');
    }
    var listSig = listKeySig(orchLists) + '||' + listKeySig(execLists);

    function computeRoleListHeightPx(grps, rowH, headingH, dividerH) {
      var rh = rowH > 0 ? rowH : 28;
      var hh = headingH > 0 ? headingH : 20;
      var dh = dividerH > 0 ? dividerH : 7;
      var sections = [grps && grps.stock, grps && grps.custom, grps && grps.web];
      var childCount = 0;
      var h = 0;
      for (var si = 0; si < sections.length; si++) {
        var sec = Array.isArray(sections[si]) ? sections[si] : [];
        if (sec.length === 0) continue;
        if (childCount > 0) { h += dh; childCount += 1; }
        h += hh; childCount += 1;
        h += sec.length * rh; childCount += sec.length;
      }
      if (childCount === 0) { h += 26; childCount = 1; }
      if (childCount > 1) h += (childCount - 1) * 1;
      return Math.ceil(h);
    }
    var maxAllowedHeight = Math.max(120, Math.min(440, (typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 900) - 200));
    var activeListEstPx = computeRoleListHeightPx(lists);
    var maxBothListH = Math.min(maxAllowedHeight, Math.max(computeRoleListHeightPx(orchLists), computeRoleListHeightPx(execLists)));

    var scrollListRef = typeof ReactLib.useRef === 'function' ? ReactLib.useRef(null) : { current: null };
    var fixedTopRef = typeof ReactLib.useRef === 'function' ? ReactLib.useRef(null) : { current: null };
    var measuredTabHeightsRef = typeof ReactLib.useRef === 'function'
      ? ReactLib.useRef({ sig: '', orchestrator: 0, executor: 0 })
      : { current: { sig: '', orchestrator: 0, executor: 0 } };
    if (measuredTabHeightsRef.current.sig !== listSig) {
      measuredTabHeightsRef.current.sig = listSig;
      measuredTabHeightsRef.current.orchestrator = 0;
      measuredTabHeightsRef.current.executor = 0;
    }
    var cachedTabH = measuredTabHeightsRef.current[role] > 0 ? measuredTabHeightsRef.current[role] : activeListEstPx;
    var initialFits = cachedTabH <= maxAllowedHeight;

    function computeFixedTop() {
      if (fixedTopRef.current !== null) return fixedTopRef.current;
      var computed = null;
      safeCall(function () {
        var tr = triggerRef.current;
        var trRect = (tr && typeof tr.getBoundingClientRect === 'function') ? tr.getBoundingClientRect() : null;
        var mg = measureMainModelMenuGeometry(tr);
        var mRect = (mg.found && mg.el && typeof mg.el.getBoundingClientRect === 'function') ? mg.el.getBoundingClientRect() : null;
        var hasMain = Boolean(mRect && mRect.height > 0);
        var hasTrig = Boolean(trRect && trRect.height > 0);
        if (!hasMain && !hasTrig) return;
        var desiredTop = hasMain ? mRect.top : trRect.top;
        var worstPanelH = maxBothListH + 156;
        var vh = (typeof window !== 'undefined' && window.innerHeight) ? window.innerHeight : 900;
        var maxTop = Math.max(8, vh - 16 - worstPanelH);
        computed = Math.round(Math.max(8, Math.min(desiredTop, maxTop)));
        fixedTopRef.current = computed;
      });
      return computed;
    }

    var virtualAnchorRef = typeof ReactLib.useRef === 'function' ? ReactLib.useRef(null) : { current: null };
    if (!virtualAnchorRef.current) {
      virtualAnchorRef.current = {
        getBoundingClientRect: function () {
          var tr = triggerRef.current;
          var trRect = (tr && typeof tr.getBoundingClientRect === 'function') ? tr.getBoundingClientRect() : null;
          var mg = measureMainModelMenuGeometry(tr);
          var mRect = (mg.found && mg.el && typeof mg.el.getBoundingClientRect === 'function') ? mg.el.getBoundingClientRect() : trRect;
          var left = trRect ? trRect.left : (mRect ? mRect.left : 0);
          var right = trRect ? trRect.right : (mRect ? mRect.right : 280);
          var top = fixedTopRef.current !== null ? fixedTopRef.current : computeFixedTop();
          if (top === null) top = (mRect && mRect.top) ? mRect.top : 16;
          return { x: left, y: top, top: top, bottom: top + 28, left: left, right: right, width: Math.max(1, right - left), height: 28 };
        }
      };
    }

    function measureChildrenHeightPx(node) {
      var total = 0;
      var visibleCount = 0;
      var cs = (typeof getComputedStyle === 'function') ? safeCall(function () { return getComputedStyle(node); }, null) : null;
      var gap = cs ? (parseFloat(cs.rowGap || cs.gap) || 1) : 1;
      var padTop = cs ? (parseFloat(cs.paddingTop) || 0) : 0;
      var padBot = cs ? (parseFloat(cs.paddingBottom) || 0) : 0;
      var kids = node.children || [];
      for (var i = 0; i < kids.length; i++) {
        var ch = kids[i];
        if (!ch) continue;
        var kcs = (typeof getComputedStyle === 'function') ? safeCall(function () { return getComputedStyle(ch); }, null) : null;
        if (kcs && kcs.display === 'none') continue;
        var kr = typeof ch.getBoundingClientRect === 'function' ? ch.getBoundingClientRect() : null;
        var kh = kr && kr.height > 0 ? kr.height : (ch.offsetHeight || 0);
        var mt = kcs ? (parseFloat(kcs.marginTop) || 0) : 0;
        var mb = kcs ? (parseFloat(kcs.marginBottom) || 0) : 0;
        total += kh + mt + mb;
        visibleCount += 1;
      }
      if (visibleCount > 1) total += (visibleCount - 1) * gap;
      total += padTop + padBot;
      return Math.ceil(total);
    }

    function syncRoleListLayout(node) {
      if (!node || !node.isConnected) return;
      safeCall(function () {
        var realCur = measureChildrenHeightPx(node);
        var maxH = Math.max(120, Math.min(440, (typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 900) - 200));
        var targetHeight = Math.ceil(realCur > 0 ? realCur : activeListEstPx);
        measuredTabHeightsRef.current[role] = targetHeight;
        var desiredH = (targetHeight <= maxH ? targetHeight : maxH) + 'px';
        var desiredMaxH = maxH + 'px';
        var desiredOy = targetHeight <= maxH ? 'hidden' : 'auto';
        if (node.style.height !== desiredH) node.style.height = desiredH;
        if (node.style.maxHeight !== desiredMaxH) node.style.maxHeight = desiredMaxH;
        if (node.style.overflowY !== desiredOy) node.style.overflowY = desiredOy;
        if (desiredOy === 'hidden' && node.scrollTop !== 0) node.scrollTop = 0;
      });
    }

    var layoutHook = typeof ReactLib.useLayoutEffect === 'function' ? ReactLib.useLayoutEffect : ReactLib.useEffect;
    if (typeof layoutHook === 'function') {
      layoutHook(function () {
        if (scrollListRef.current) syncRoleListLayout(scrollListRef.current);
      }, [activeTab, listSig]);
    }
    if (typeof ReactLib.useEffect === 'function') {
      ReactLib.useEffect(function () {
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined;
        var onResize = function () {
          fixedTopRef.current = null;
          if (scrollListRef.current) syncRoleListLayout(scrollListRef.current);
        };
        window.addEventListener('resize', onResize);
        return function () { window.removeEventListener('resize', onResize); };
      }, []);
    }

    function makeHeaderButton(tabId, title, subtitle, testId) {
      var isActive = activeTab === tabId;
      return ReactLib.createElement('button', {
        key: 'tab-btn-' + tabId,
        type: 'button',
        'data-testid': testId,
        'data-role-tab': tabId,
        'aria-pressed': isActive ? 'true' : 'false',
        title: title + ': ' + subtitle,
        className: isActive
          ? 'flex flex-col items-start justify-center text-left px-2 py-1.5 rounded-lg bg-secondary text-foreground border border-border cursor-pointer min-w-0'
          : 'flex flex-col items-start justify-center text-left px-2 py-1.5 rounded-lg bg-transparent text-muted-foreground hover:bg-secondary border border-transparent cursor-pointer min-w-0',
        style: isActive
          ? { backgroundColor: THEME_ACCENT_BG, color: 'var(--foreground, #f4f4f6)', borderColor: THEME_ACCENT_BORDER, flexShrink: 0, padding: '4px 6px', gap: '0px', lineHeight: '14px', height: '38px', minWidth: 0, overflow: 'hidden', boxSizing: 'border-box' }
          : { backgroundColor: 'transparent', flexShrink: 0, padding: '4px 6px', gap: '0px', lineHeight: '14px', height: '38px', minWidth: 0, overflow: 'hidden', boxSizing: 'border-box' },
        onPointerDown: stopMenuClose,
        onSelect: stopMenuClose,
        onClick: function (e) {
          stopMenuClose(e);
          setActiveTab(tabId);
        }
      },
        ReactLib.createElement('span', { className: 'text-xs font-medium leading-tight truncate w-full' }, title),
        ReactLib.createElement('span', { className: 'text-[11px] opacity-70 leading-tight truncate w-full font-normal' }, subtitle)
      );
    }

    var listNodes = [];
    if (lists.stock.length > 0) {
      listNodes.push(renderUnifiedSectionHeading(ReactLib, 'agava-stock-heading', 'agava-orch-stock-heading', tr('Stock', 'Стоковые')));
      for (var i = 0; i < lists.stock.length; i++) {
        var it = lists.stock[i];
        listNodes.push(ReactLib.createElement(AgavaRoleModelItem, {
          key: 'stock-item-' + it.key,
          item: it,
          role: role,
          modelOptions: modelOptions,
          ctx: ctx,
          settingsStore: settingsStore,
          onPick: function (r, o, c, eff) {
            handlePickRole(r, o, c, eff, ctx, settingsStore);
          }
        }));
      }
    }

    if (lists.custom.length > 0) {
      if (lists.stock.length > 0) {
        listNodes.push(ReactLib.createElement(D.WM, { key: 'agava-custom-sep', className: 'shrink-0 my-1', style: { margin: '3px 0', height: '1px', borderWidth: 0, boxSizing: 'border-box' } }));
      }
      listNodes.push(renderUnifiedSectionHeading(ReactLib, 'agava-custom-heading', 'agava-orch-custom-heading', tr('Custom API', 'Свои API')));
      for (var c = 0; c < lists.custom.length; c++) {
        var cit = lists.custom[c];
        listNodes.push(ReactLib.createElement(AgavaRoleModelItem, {
          key: 'custom-item-' + cit.key,
          item: cit,
          role: role,
          modelOptions: modelOptions,
          ctx: ctx,
          settingsStore: settingsStore,
          onPick: function (r, o, cm, eff) {
            handlePickRole(r, o, cm, eff, ctx, settingsStore);
          }
        }));
      }
    }

    if (lists.web.length > 0) {
      if (lists.stock.length > 0 || lists.custom.length > 0) {
        listNodes.push(ReactLib.createElement(D.WM, { key: 'agava-web-sep', className: 'shrink-0 my-1', style: { margin: '3px 0', height: '1px', borderWidth: 0, boxSizing: 'border-box' } }));
      }
      listNodes.push(renderUnifiedSectionHeading(ReactLib, 'agava-web-heading', 'agava-orch-web-heading', tr('Google Web', 'Google Web')));
      for (var w = 0; w < lists.web.length; w++) {
        var wit = lists.web[w];
        listNodes.push(ReactLib.createElement(AgavaRoleModelItem, {
          key: 'web-item-' + wit.key,
          item: wit,
          role: role,
          modelOptions: modelOptions,
          ctx: ctx,
          settingsStore: settingsStore,
          onPick: function (r, o, cm, eff) {
            handlePickRole(r, o, cm, eff, ctx, settingsStore);
          }
        }));
      }
    }

    if (lists.stock.length === 0 && lists.custom.length === 0 && lists.web.length === 0) {
      listNodes.push(ReactLib.createElement('div', {
        key: 'agava-role-empty',
        className: 'px-2 text-xs text-muted-foreground',
        style: { height: '26px', lineHeight: '26px' }
      }, tr('No models available for this role', 'Нет доступных моделей для этой роли')));
    }

    var scrollList = ReactLib.createElement('div', {
      key: 'agava-role-scroll-list',
      'data-testid': 'agava-role-scroll-list',
      ref: function (node) {
        scrollListRef.current = node;
        if (!node) return;
        if (node.isConnected) {
          syncRoleListLayout(node);
        } else if (typeof queueMicrotask === 'function') {
          queueMicrotask(function () { if (scrollListRef.current === node) syncRoleListLayout(node); });
        }
      },
      className: 'overflow-x-hidden min-h-0 flex flex-col',
      style: {
        height: (initialFits ? cachedTabH : maxAllowedHeight) + 'px',
        minHeight: 0,
        maxHeight: maxAllowedHeight + 'px',
        width: '100%',
        maxWidth: '100%',
        boxSizing: 'border-box',
        overflowX: 'hidden',
        overflowY: initialFits ? 'hidden' : 'auto',
        gap: '1px',
        flex: '0 1 auto'
      }
    }, listNodes);

    function buildContextBar(ctxRole, rowKey) {
      var ctxMaxWin = resolveRoleMaxContextWindow(ctxRole, modelOptions);
      var curCtxLimit = Number(ctxRole === 'orchestrator' ? orchState.orchestratorContextLimit : orchState.executorContextLimit) || 0;
      var ctxPresets = (ctxMaxWin > 0 && ctxMaxWin < 128000)
        ? [
            { label: tr('Auto', 'Авто'), value: 0 },
            { label: '32k', value: 32000 },
            { label: '64k', value: 64000 },
            { label: '128k', value: 128000 },
            { label: '256k', value: 256000 }
          ]
        : [
            { label: tr('Auto', 'Авто'), value: 0 },
            { label: '128k', value: 128000 },
            { label: '256k', value: 256000 },
            { label: '512k', value: 512000 },
            { label: '1M', value: 1000000 }
          ];
      var ctxChipNodes = ctxPresets.map(function (preset) {
        var disabledChip = preset.value > 0 && ctxMaxWin > 0 && preset.value > ctxMaxWin;
        var activeChip = curCtxLimit === preset.value || (!curCtxLimit && preset.value === 0);
        return ReactLib.createElement('button', {
          key: rowKey + '-chip-' + preset.value,
          type: 'button',
          'data-testid': 'agava-role-context-chip',
          'data-role-context': ctxRole,
          'data-context-limit': String(preset.value),
          disabled: disabledChip,
          title: disabledChip
            ? tr('Exceeds model limit (' + formatCtxShort(ctxMaxWin) + ')', 'Превышает лимит модели (' + formatCtxShort(ctxMaxWin) + ')')
            : tr('Context limit: ' + preset.label, 'Лимит контекста: ' + preset.label),
          'aria-pressed': activeChip ? 'true' : 'false',
          className: 'px-1 py-0.5 rounded-md text-[10px] font-medium bg-secondary text-muted-foreground border border-border cursor-pointer leading-tight shrink-0',
          style: activeChip
            ? { backgroundColor: THEME_ACCENT_BG_CHIP, color: 'var(--foreground, #f4f4f6)', borderColor: THEME_ACCENT_BORDER, padding: '1px 4px', fontSize: '10px', lineHeight: '13px', boxSizing: 'border-box' }
            : (disabledChip
              ? { opacity: 0.35, cursor: 'not-allowed', backgroundColor: 'transparent', borderColor: 'transparent', padding: '1px 4px', fontSize: '10px', lineHeight: '13px', boxSizing: 'border-box' }
              : { backgroundColor: 'rgba(255, 255, 255, 0.05)', color: 'var(--muted-foreground, #a1a1aa)', borderColor: 'rgba(255, 255, 255, 0.08)', padding: '1px 4px', fontSize: '10px', lineHeight: '13px', boxSizing: 'border-box' }),
          onPointerDown: stopMenuClose,
          onSelect: stopMenuClose,
          onClick: function (e) {
            stopMenuClose(e);
            if (!disabledChip) handlePickRoleContext(ctxRole, preset.value);
          }
        }, preset.label);
      });
      return ReactLib.createElement('div', {
        key: rowKey,
        'data-testid': rowKey,
        'data-context-role': ctxRole,
        className: 'flex flex-wrap items-center gap-0.5 px-0.5 py-0.5 shrink-0',
        style: { gap: '3px', padding: '2px 2px', maxWidth: '100%', boxSizing: 'border-box', overflow: 'hidden' }
      },
        ReactLib.createElement('span', { className: 'text-[10.5px] text-muted-foreground shrink-0 whitespace-nowrap font-medium', style: { minWidth: '42px', marginRight: '2px', fontSize: '10.5px' } }, tr('Window (', 'Окно (') + (ctxRole === 'orchestrator' ? 'O' : 'E') + ')'),
        ReactLib.createElement('div', { className: 'flex flex-wrap items-center min-w-0 flex-1', style: { gap: '3px', minWidth: 0, maxWidth: '100%' } }, ctxChipNodes)
      );
    }

    var contextBars = ReactLib.createElement('div', {
      key: 'agava-role-context-bars',
      'data-testid': 'agava-role-context-bar',
      className: 'flex flex-col gap-0.5 pt-1 border-t border-border shrink-0'
    },
      buildContextBar('orchestrator', 'agava-role-context-bar-o'),
      buildContextBar('executor', 'agava-role-context-bar-e')
    );

    var flyoutChildren = [
      ReactLib.createElement('div', {
        key: 'agava-role-header-2col',
        className: 'grid grid-cols-2 gap-1 pb-1 shrink-0'
      },
        makeHeaderButton('orchestrator', 'Orchestrator', orchLabel, 'agava-role-tab-orchestrator'),
        makeHeaderButton('executor', 'Executor', execLabel, 'agava-role-tab-executor')
      ),
      scrollList,
      contextBars
    ];

    var panelW = menuGeom.width;
    var flyoutPanel = ReactLib.createElement(D.RM, {
      ref: function (node) {
        panelRef.current = node;
        if (!node) {
          fixedTopRef.current = null;
          return;
        }
        if (fixedTopRef.current === null) computeFixedTop();
        var g = measureMainModelMenuGeometry(triggerRef.current || node.parentElement);
        if (g.found) applyExactPanelGeometry(node, g);
      },
      anchor: virtualAnchorRef.current,
      side: 'right',
      align: 'start',
      offset: SUBPANEL_RM_OFFSET,
      'data-flyout-side': 'right',
      collisionBoundary: 'viewport',
      style: {
        width: panelW + 'px',
        minWidth: panelW + 'px',
        maxWidth: 'min(' + panelW + 'px, calc(100vw - 16px))',
        height: 'auto',
        minHeight: 0,
        bottom: 'auto',
        maxHeight: 'min(640px, var(--available-height, calc(100dvh - 16px)), calc(100dvh - 16px))',
        overflow: 'hidden',
        overflowX: 'hidden',
        overflowY: 'hidden',
        boxSizing: 'border-box',
        paddingTop: '4px',
        paddingBottom: '4px',
        paddingLeft: menuGeom.padLeft + 'px',
        paddingRight: menuGeom.padRight + 'px',
        backgroundColor: 'var(--card, #141418)',
        color: 'var(--foreground, #f4f4f6)'
      },
      className: 'flex flex-col overflow-hidden rounded-xl',
      'data-testid': 'agava-orchestrator-submenu',
      onSelect: stopMenuClose,
      onClick: function (e) { if (e && e.stopPropagation) e.stopPropagation(); }
    }, flyoutChildren);

    return ReactLib.createElement(D.ZM, { title: 'Orchestrator' }, triggerRow, flyoutPanel);
  }

  function buildCustomEffortVariants(cm, modelOptions) {
    var vs = Array.isArray(cm && cm.variants) ? cm.variants : [];
    var out = [];
    var seenEff = new Set();
    for (var i = 0; i < vs.length; i++) {
      var vr = vs[i];
      if (!vr) continue;
      var vOpt = findBestOptionForCustom(Object.assign({}, cm, { variants: [vr] }), modelOptions, stateCache);
      if (!vOpt || vOpt.disabled) continue;
      var eff = variantEffort(vr, vOpt);
      if (eff && seenEff.has(eff)) continue;
      if (eff) seenEff.add(eff);
      out.push({ effort: eff, label: formatRoleEffortShort(eff) || EFFORT_DISPLAY[eff] || eff, opt: vOpt });
    }
    if (out.length >= 2) return out;
    // Google Web models carry exact discovered efforts — if empty, never synthesize fake levels.
    if (cm && cm.source === 'gemini-web') return [];

    // Fallback for running routers that still publish a single variant for a model whose
    // configured reasoningEffort (e.g. "max") implies selectable Low / High / Max levels.
    var cfgEff = normalizeEffort(cm && cm.reasoningEffort);
    if (!cfgEff || cfgEff === 'none' || cfgEff === 'minimal') cfgEff = '';
    if (!cfgEff) return out;

    var wanted = [];
    var candEffs = ['low', 'high', cfgEff];
    for (var c = 0; c < candEffs.length; c++) {
      if (candEffs[c] && wanted.indexOf(candEffs[c]) === -1) wanted.push(candEffs[c]);
    }
    wanted.sort(function (a, b) { return EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b); });
    if (wanted.length < 2) return out;

    var cleanBase = stripBaseLabel((cm && (cm.label || cm.displayName)) || '').toLowerCase();
    var slugBase = customSlugOf(cm);
    var opts = Array.isArray(modelOptions) ? modelOptions : [];
    var resolved = [];
    var usedOpts = [];
    for (var w = 0; w < wanted.length; w++) {
      var effW = wanted[w];
      var found = null;
      for (var m = 0; m < opts.length; m++) {
        var mo = opts[m];
        if (!mo || mo.disabled || usedOpts.indexOf(mo) !== -1) continue;
        var mEff = variantEffort(null, mo) || effortFromLabel(mo.label) || effortFromModelId(mo.modelId);
        if (mEff !== effW) continue;
        var lblBase = stripBaseLabel(mo.label || '').toLowerCase();
        var midS = typeof mo.modelId === 'string' ? mo.modelId : '';
        var matchLabel = Boolean(cleanBase && lblBase === cleanBase);
        var matchSlug = Boolean(slugBase && (midS === slugBase || midS.indexOf(slugBase + '-') === 0));
        if (matchLabel || matchSlug) { found = mo; break; }
      }
      if (!found) {
        found = safeCall(function () { return findBestOptionForCustom(cm, opts, stateCache, effW); }, null);
        if (found && (variantEffort(null, found) || effortFromLabel(found.label)) !== effW) found = null;
      }
      if (found) {
        usedOpts.push(found);
        resolved.push({ effort: effW, label: formatRoleEffortShort(effW) || EFFORT_DISPLAY[effW] || effW, opt: found });
      }
    }
    if (resolved.length >= 2) {
      for (var r = 0; r < out.length; r++) {
        var dup = false;
        for (var q = 0; q < resolved.length; q++) { if (resolved[q].effort === out[r].effort) dup = true; }
        if (!dup) resolved.push(out[r]);
      }
      resolved.sort(function (a, b) {
        var ia = EFFORT_ORDER.indexOf(a.effort), ib = EFFORT_ORDER.indexOf(b.effort);
        return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
      });
      return resolved;
    }
    return out;
  }

  function computeFlyoutValidatedChanges(draft, lastSaved) {
    var changes = {};
    var nextSaved = {
      contextWindow: lastSaved.contextWindow,
      maxOutputTokens: lastSaved.maxOutputTokens,
      supportsImages: lastSaved.supportsImages,
      advancedParameters: lastSaved.advancedParameters,
      temperature: lastSaved.temperature,
      topP: lastSaved.topP
    };
    var error = '';
    var cwRaw = String(draft.cw === undefined || draft.cw === null ? '' : draft.cw).trim();
    var effectiveCw = Number(lastSaved.contextWindow) || 128000;
    if (cwRaw !== '') {
      var cwN = Number(cwRaw);
      if (Number.isFinite(cwN) && cwN >= 4096 && cwN <= 10000000) {
        cwN = Math.round(cwN);
        effectiveCw = cwN;
        if (cwN !== lastSaved.contextWindow) {
          changes.contextWindow = cwN;
          nextSaved.contextWindow = cwN;
        }
      } else {
        error = tr('Context window must be between 4096 and 10000000 tokens.', 'Окно контекста должно быть от 4096 до 10000000 токенов.');
      }
    }

    var moRaw = String(draft.mo === undefined || draft.mo === null ? '' : draft.mo).trim();
    if (moRaw !== '') {
      var moN = Number(moRaw);
      if (Number.isFinite(moN) && moN >= 256 && moN <= Math.floor(effectiveCw / 2)) {
        moN = Math.round(moN);
        if (moN !== lastSaved.maxOutputTokens) {
          changes.maxOutputTokens = moN;
          nextSaved.maxOutputTokens = moN;
        }
      } else if (!error) {
        error = tr('Max output tokens must be between 256 and half of context window.', 'Максимум токенов ответа: от 256 до половины окна контекста.');
      }
    } else if (changes.contextWindow !== undefined && Number(lastSaved.maxOutputTokens) > Math.floor(effectiveCw / 2)) {
      var clampedMo = Math.max(256, Math.floor(effectiveCw / 2));
      changes.maxOutputTokens = clampedMo;
      nextSaved.maxOutputTokens = clampedMo;
    }

    var wantImg = Boolean(draft.supportsImages);
    if (wantImg !== Boolean(lastSaved.supportsImages)) {
      changes.supportsImages = wantImg;
      nextSaved.supportsImages = wantImg;
    }
    var wantAdv = Boolean(draft.advancedParameters);
    if (wantAdv !== Boolean(lastSaved.advancedParameters)) {
      changes.advancedParameters = wantAdv;
      nextSaved.advancedParameters = wantAdv;
    }

    if (wantAdv) {
      var tRaw = String(draft.temperature === undefined || draft.temperature === null ? '' : draft.temperature).trim();
      if (tRaw === '') {
        if (lastSaved.temperature !== '') {
          changes.temperature = '';
          nextSaved.temperature = '';
        }
      } else {
        var tN = Number(tRaw);
        if (Number.isFinite(tN) && tN >= 0 && tN <= 2) {
          if (String(tN) !== String(lastSaved.temperature)) {
            changes.temperature = tN;
            nextSaved.temperature = String(tN);
          }
        } else if (!error) {
          error = tr('Temperature must be between 0 and 2.', 'Температура должна быть от 0 до 2.');
        }
      }

      var pRaw = String(draft.topP === undefined || draft.topP === null ? '' : draft.topP).trim();
      if (pRaw === '') {
        if (lastSaved.topP !== '') {
          changes.topP = '';
          nextSaved.topP = '';
        }
      } else {
        var pN = Number(pRaw);
        if (Number.isFinite(pN) && pN >= 0 && pN <= 1) {
          if (String(pN) !== String(lastSaved.topP)) {
            changes.topP = pN;
            nextSaved.topP = String(pN);
          }
        } else if (!error) {
          error = tr('Top P must be between 0 and 1.', 'Top P должен быть от 0 до 1.');
        }
      }
    }

    return { changes: changes, nextSaved: nextSaved, error: error };
  }

  function AgavaModelSettingsFlyout(props) {
    var ReactLib = D.I;
    if (typeof ReactLib.useSyncExternalStore === 'function') {
      ReactLib.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
    }
    var cm = props.cm || {};
    var pos = props.pos || { top: 80, left: 24, side: 'left' };
    var side = pos.side === 'right' ? 'right' : 'left';
    var onClose = props.onClose;

    var initCmRef = typeof ReactLib.useRef === 'function' ? ReactLib.useRef(null) : { current: null };
    var cwState = ReactLib.useState(function () { return String(cm.contextWindow || 128000); });
    var moState = ReactLib.useState(function () { return String(cm.maxOutputTokens || 8192); });
    var imgState = ReactLib.useState(Boolean(cm.supportsImages));
    var advState = ReactLib.useState(Boolean(cm.advancedParameters));
    var tempState = ReactLib.useState(function () { return cm.temperature === '' || cm.temperature === undefined || cm.temperature === null ? '' : String(cm.temperature); });
    var topPState = ReactLib.useState(function () { return cm.topP === '' || cm.topP === undefined || cm.topP === null ? '' : String(cm.topP); });
    var errState = ReactLib.useState('');
    var statusState = ReactLib.useState('');

    var cw = cwState[0], setCw = cwState[1];
    var mo = moState[0], setMo = moState[1];
    var supportsImages = imgState[0], setSupportsImages = imgState[1];
    var advancedParameters = advState[0], setAdvancedParameters = advState[1];
    var temperature = tempState[0], setTemperature = tempState[1];
    var topP = topPState[0], setTopP = topPState[1];
    var errMsg = errState[0], setErrMsg = errState[1];
    var saveStatus = statusState[0], setSaveStatus = statusState[1];

    var mkRef = function (val) { return typeof ReactLib.useRef === 'function' ? ReactLib.useRef(val) : { current: val }; };
    var closeRef = mkRef(onClose);
    closeRef.current = onClose;
    var cmRef = mkRef(cm);
    cmRef.current = cm;
    var mountedRef = mkRef(true);
    var closingRef = mkRef(false);
    var flyoutNodeRef = mkRef(null);
    var observerRef = mkRef(null);
    var debounceTimerRef = mkRef(null);
    var savedBadgeTimerRef = mkRef(null);
    var draftRef = mkRef(null);
    var lastSavedRef = mkRef(null);

    if (!draftRef.current || (initCmRef.current !== cm.id)) {
      draftRef.current = {
        cw: String(cm.contextWindow || 128000),
        mo: String(cm.maxOutputTokens || 8192),
        supportsImages: Boolean(cm.supportsImages),
        advancedParameters: Boolean(cm.advancedParameters),
        temperature: cm.temperature === '' || cm.temperature === undefined || cm.temperature === null ? '' : String(cm.temperature),
        topP: cm.topP === '' || cm.topP === undefined || cm.topP === null ? '' : String(cm.topP)
      };
      lastSavedRef.current = {
        contextWindow: Number(cm.contextWindow) || 128000,
        maxOutputTokens: Number(cm.maxOutputTokens) || 8192,
        supportsImages: Boolean(cm.supportsImages),
        advancedParameters: Boolean(cm.advancedParameters),
        temperature: cm.temperature === '' || cm.temperature === undefined || cm.temperature === null ? '' : String(cm.temperature),
        topP: cm.topP === '' || cm.topP === undefined || cm.topP === null ? '' : String(cm.topP)
      };
      var isFirstInit = initCmRef.current === null || initCmRef.current === undefined;
      initCmRef.current = cm.id || null;
      if (!isFirstInit) {
        if (debounceTimerRef.current) {
          safeCall(function () { clearTimeout(debounceTimerRef.current); });
          debounceTimerRef.current = null;
        }
        setCw(draftRef.current.cw);
        setMo(draftRef.current.mo);
        setSupportsImages(draftRef.current.supportsImages);
        setAdvancedParameters(draftRef.current.advancedParameters);
        setTemperature(draftRef.current.temperature);
        setTopP(draftRef.current.topP);
        setErrMsg('');
      }
    }

    var mountInMenu = Boolean(pos.canMountInMenu && pos.menuEl);

    function flushSave(useKeepalive) {
      if (debounceTimerRef.current) {
        safeCall(function () { clearTimeout(debounceTimerRef.current); });
        debounceTimerRef.current = null;
      }
      var res = computeFlyoutValidatedChanges(draftRef.current || {}, lastSavedRef.current || {});
      if (!useKeepalive && mountedRef.current) {
        setErrMsg(res.error || '');
      }
      var keys = Object.keys(res.changes);
      if (!keys.length) return false;
      var prevSaved = Object.assign({}, lastSavedRef.current);
      lastSavedRef.current = res.nextSaved;
      var doFetch = typeof fetch === 'function' ? fetch : null;
      if (!doFetch) {
        lastSavedRef.current = prevSaved;
        return false;
      }
      if (!useKeepalive && mountedRef.current) setSaveStatus('saving');
      var cmNow = cmRef.current || {};
      var opts = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        keepalive: Boolean(useKeepalive),
        body: JSON.stringify({
          profileId: cmNow.profileId || '',
          modelId: cmNow.id || '',
          changes: res.changes
        })
      };
      Promise.resolve()
        .then(function () { return doFetch('/__agava_hub__/model-settings', opts); })
        .then(function (resp) {
          return Promise.resolve(resp && typeof resp.json === 'function' ? resp.json() : {}).then(function (data) {
            return { ok: Boolean(resp && resp.ok), data: data || {} };
          });
        })
        .then(function (r) {
          if (r.ok && r.data && r.data.ok && Array.isArray(r.data.customModels)) {
            var base = stateCache || { ok: true, customModels: [], orchestrator: {} };
            setStateData(Object.assign({}, base, { customModels: r.data.customModels }));
            if (!useKeepalive && mountedRef.current) {
              setSaveStatus('saved');
              if (savedBadgeTimerRef.current) safeCall(function () { clearTimeout(savedBadgeTimerRef.current); });
              savedBadgeTimerRef.current = setTimeout(function () {
                savedBadgeTimerRef.current = null;
                if (mountedRef.current) setSaveStatus('');
              }, 1000);
            }
          } else {
            lastSavedRef.current = prevSaved;
            if (!useKeepalive && mountedRef.current) {
              setSaveStatus('');
              setErrMsg((r.data && r.data.error) || tr('Failed to save model settings.', 'Не удалось сохранить настройки модели.'));
            }
          }
        })
        .catch(function (err) {
          lastSavedRef.current = prevSaved;
          if (!useKeepalive && mountedRef.current) {
            setSaveStatus('');
            setErrMsg(String((err && err.message) || err || tr('Save failed.', 'Ошибка сохранения.')));
          }
        });
      return true;
    }

    function scheduleAutosave() {
      if (debounceTimerRef.current) safeCall(function () { clearTimeout(debounceTimerRef.current); });
      debounceTimerRef.current = setTimeout(function () {
        debounceTimerRef.current = null;
        flushSave(false);
      }, 350);
    }

    function applyExitStyle(node) {
      if (!node) return;
      safeCall(function () {
        node.setAttribute('data-ending-style', '');
        node.style.opacity = '0';
        node.style.transform = side === 'left' ? 'translateX(6px) scale(0.98)' : 'translateX(-6px) scale(0.98)';
      });
    }

    function requestClose() {
      flushSave(true);
      if (closingRef.current) return;
      closingRef.current = true;
      var node = flyoutNodeRef.current;
      if (observerRef.current) {
        safeCall(function () { observerRef.current.disconnect(); });
        observerRef.current = null;
      }
      if (node && typeof setTimeout === 'function') {
        applyExitStyle(node);
        setTimeout(function () {
          if (typeof closeRef.current === 'function') closeRef.current();
        }, 150);
      } else if (typeof closeRef.current === 'function') {
        closeRef.current();
      }
    }

    if (typeof ReactLib.useEffect === 'function') {
      ReactLib.useEffect(function () {
        mountedRef.current = true;
        return function () {
          mountedRef.current = false;
          flushSave(true);
          if (debounceTimerRef.current) {
            safeCall(function () { clearTimeout(debounceTimerRef.current); });
            debounceTimerRef.current = null;
          }
          if (savedBadgeTimerRef.current) {
            safeCall(function () { clearTimeout(savedBadgeTimerRef.current); });
            savedBadgeTimerRef.current = null;
          }
          if (observerRef.current) {
            safeCall(function () { observerRef.current.disconnect(); });
            observerRef.current = null;
          }
        };
      }, []);
    }

    function handleFlyoutRef(node) {
      flyoutNodeRef.current = node;
      if (!node) return;
      safeCall(function () {
        node.setAttribute('data-starting-style', '');
        void node.offsetWidth;
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(function () {
            if (!closingRef.current) node.removeAttribute('data-starting-style');
          });
        } else {
          node.removeAttribute('data-starting-style');
        }
      });
      if (!mountInMenu && pos.menuEl && typeof MutationObserver === 'function' && !observerRef.current) {
        safeCall(function () {
          var obs = new MutationObserver(function () {
            if (closingRef.current || !pos.menuEl) return;
            var st = pos.menuEl.getAttribute('data-state');
            if (pos.menuEl.hasAttribute('data-ending-style') || pos.menuEl.hasAttribute('data-closed') || st === 'closed') {
              flushSave(true);
              closingRef.current = true;
              applyExitStyle(flyoutNodeRef.current);
            }
          });
          obs.observe(pos.menuEl, { attributes: true, attributeFilter: ['data-ending-style', 'data-closed', 'data-state'] });
          observerRef.current = obs;
        });
      }
    }

    function inputKeyDown(e) {
      if (!e) return;
      if (e.key === 'Escape') {
        stopMenuClose(e);
        safeCall(function () { if (e.nativeEvent && e.nativeEvent.stopImmediatePropagation) e.nativeEvent.stopImmediatePropagation(); });
        requestClose();
        return;
      }
      if (e.key === 'Enter') {
        if (e.preventDefault) e.preventDefault();
        if (e.stopPropagation) e.stopPropagation();
        flushSave(false);
        return;
      }
      if (e.stopPropagation) e.stopPropagation();
    }

    function panelKeyDown(e) {
      if (!e) return;
      if (e.key === 'Escape') {
        stopMenuClose(e);
        requestClose();
        return;
      }
      if (e.stopPropagation) e.stopPropagation();
    }

    function stopBubble(e) {
      if (e && e.stopPropagation) e.stopPropagation();
    }

    function makeNumSetter(field, setter) {
      return function (nextVal) {
        var v = nextVal === undefined || nextVal === null ? '' : String(nextVal);
        if (draftRef.current) draftRef.current[field] = v;
        setter(v);
        scheduleAutosave();
      };
    }

    function makeSwitchToggle(field, setter) {
      return function (nextChecked) {
        var v = Boolean(nextChecked);
        if (draftRef.current) draftRef.current[field] = v;
        setter(v);
        flushSave(false);
      };
    }

    var inputStyleBase = {
      backgroundColor: 'rgba(255, 255, 255, 0.04)',
      color: 'var(--foreground, #f4f4f6)',
      borderColor: 'rgba(255, 255, 255, 0.09)',
      borderWidth: '1px',
      borderStyle: 'solid',
      height: '28px',
      padding: '0 8px',
      fontSize: '12px',
      fontWeight: 400,
      fontVariantNumeric: 'tabular-nums',
      borderRadius: '7px',
      boxSizing: 'border-box',
      minWidth: 0
    };

    function numField(key, draftKey, labelText, val, setter, min, max, step, isCompact) {
      var st = Object.assign({}, inputStyleBase);
      if (isCompact) {
        st.height = '26px';
        st.fontSize = '11.5px';
        st.padding = '0 7px';
      }
      return ReactLib.createElement('label', {
        key: key,
        'data-testid': 'agava-settings-field-' + key,
        className: 'flex flex-col',
        style: { flexShrink: 0, display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 }
      },
        ReactLib.createElement('span', {
          className: 'text-muted-foreground font-normal truncate',
          style: { fontSize: isCompact ? '11px' : '11px', fontWeight: 400, lineHeight: '14px', color: 'var(--muted-foreground, #8e8e98)' }
        }, labelText),
        ReactLib.createElement('input', {
          type: 'number',
          'data-testid': 'agava-input-' + key,
          min: min,
          max: max,
          step: step || 1,
          value: val,
          className: 'w-full outline-none transition-colors',
          style: st,
          onChange: function (e) { makeNumSetter(draftKey, setter)(e && e.target ? e.target.value : ''); },
          onFocus: function (e) { if (e && e.target && e.target.style) e.target.style.borderColor = 'color-mix(in srgb, ' + THEME_ACCENT + ' 65%, transparent)'; },
          onBlur: function (e) { if (e && e.target && e.target.style) e.target.style.borderColor = 'rgba(255, 255, 255, 0.09)'; flushSave(false); },
          onKeyDown: inputKeyDown,
          onKeyUp: stopBubble,
          onKeyPress: stopBubble
        })
      );
    }

    function switchRow(key, testId, draftKey, labelText, checked, onToggle) {
      var trackStyle = {
        backgroundColor: checked ? THEME_ACCENT : 'rgba(255, 255, 255, 0.14)',
        width: '28px', height: '16px', minWidth: '28px', maxWidth: '28px', borderRadius: '9999px', position: 'relative',
        borderWidth: '0', borderStyle: 'solid', borderColor: 'transparent',
        transition: 'background-color 150ms ease', padding: '0', boxSizing: 'border-box', flexShrink: 0
      };
      var thumbStyle = {
        backgroundColor: checked ? THEME_ON_ACCENT : '#ffffff',
        width: '12px', height: '12px', position: 'absolute', left: '0px', top: '2px',
        borderRadius: '9999px',
        transform: checked ? 'translateX(14px)' : 'translateX(2px)',
        transition: 'transform 150ms cubic-bezier(0.2, 0, 0, 1)'
      };
      var toggle = makeSwitchToggle(draftKey, onToggle);
      return ReactLib.createElement('div', {
        key: key,
        className: 'flex items-center justify-between cursor-pointer select-none rounded-md',
        style: { flexShrink: 0, display: 'flex', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: '8px', padding: '1px 0', minHeight: '20px' },
        onClick: function (e) { stopBubble(e); toggle(!checked); }
      },
        ReactLib.createElement('span', {
          className: 'text-foreground font-normal truncate',
          style: { fontSize: '12px', fontWeight: 400, lineHeight: '16px' }
        }, labelText),
        ReactLib.createElement('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': checked ? 'true' : 'false',
          'data-testid': testId,
          className: 'relative inline-flex items-center rounded-full shrink-0 border-0 cursor-pointer',
          style: trackStyle,
          onClick: function (e) { stopBubble(e); toggle(!checked); },
          onKeyDown: function (e) {
            if (!e) return;
            if (e.key === ' ') { if (e.preventDefault) e.preventDefault(); if (e.stopPropagation) e.stopPropagation(); toggle(!checked); }
            else if (e.stopPropagation) e.stopPropagation();
          }
        }, ReactLib.createElement('span', {
          className: 'inline-block rounded-full bg-white pointer-events-none',
          style: thumbStyle
        }))
      );
    }

    var winH = (typeof window !== 'undefined' && window.innerHeight) ? window.innerHeight : 800;
    var winW = (typeof window !== 'undefined' && window.innerWidth) ? window.innerWidth : 1280;
    var rawTop = Number(pos.top);
    var effectiveTop = Math.max(8, Math.min(Number.isFinite(rawTop) ? rawTop : 80, Math.max(8, winH - 320)));
    var localTopVal = Number(pos.localTop) || 0;
    var menuAbsTop = pos.menuRect && typeof pos.menuRect.top === 'number' ? pos.menuRect.top : 0;
    var panelViewportTop = mountInMenu ? (menuAbsTop + localTopVal) : effectiveTop;
    var maxHeightPx = Math.max(200, winH - panelViewportTop - 12);

    var posStyle = mountInMenu
      ? (side === 'left'
          ? { position: 'absolute', top: localTopVal + 'px', right: 'calc(100% + ' + LEFT_FLYOUT_CSS_OFFSET + 'px)', zIndex: 6050 }
          : { position: 'absolute', top: localTopVal + 'px', left: 'calc(100% + ' + LEFT_FLYOUT_CSS_OFFSET + 'px)', zIndex: 6050 })
      : { position: 'fixed', top: effectiveTop + 'px', left: Math.max(8, Math.min(Number(pos.left) || 0, winW - 236)) + 'px', zIndex: 2147483646 };

    var checkSvg = ReactLib.createElement('svg', {
      width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none',
      'aria-hidden': 'true', style: { display: 'block' }
    }, ReactLib.createElement('path', {
      d: 'M3.5 8.5l3 3 6-6.5', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round'
    }));

    var panelNode = ReactLib.createElement('div', {
      ref: handleFlyoutRef,
      'data-testid': 'agava-model-settings-flyout',
      'data-agava-ui': 'model-settings-flyout',
      'data-flyout-side': side,
      'data-side': side,
      'data-sync-container': mountInMenu ? 'menu-popup' : 'portal-observer',
      'data-save-status': saveStatus || 'idle',
      'data-state': 'open',
      'data-window-controls': '',
      role: 'dialog',
      'aria-modal': 'false',
      'aria-label': tr('Model settings', 'Настройки модели'),
      style: Object.assign({
        width: '228px',
        maxWidth: 'calc(100vw - 16px)',
        maxHeight: maxHeightPx + 'px',
        boxSizing: 'border-box',
        overflowY: 'auto',
        overflowX: 'hidden',
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
        padding: '10px 12px',
        borderRadius: '12px',
        borderWidth: '1px',
        borderStyle: 'solid',
        backgroundColor: 'var(--glass, var(--card, #19191c))',
        color: 'var(--foreground, #f4f4f6)',
        borderColor: 'var(--glass-border, var(--border, rgba(255,255,255,0.10)))',
        boxShadow: '0 10px 28px rgba(0,0,0,0.34)',
        opacity: 1,
        transition: 'opacity 150ms var(--ease-expo-out, cubic-bezier(0.16, 1, 0.3, 1)), transform 150ms var(--ease-expo-out, cubic-bezier(0.16, 1, 0.3, 1))',
        transformOrigin: side === 'left' ? 'right center' : 'left center'
      }, posStyle),
      className: 'agy-overlay surface-glass bg-card text-foreground rounded-xl border border-border shadow-md flex flex-col animate-slideIn',
      onSelect: stopBubble,
      onClick: stopBubble,
      onPointerDown: stopBubble,
      onMouseDown: stopBubble,
      onFocus: stopBubble,
      onKeyDown: panelKeyDown,
      onKeyUp: stopBubble,
      onKeyPress: stopBubble
    },
      ReactLib.createElement('div', {
        className: 'flex items-center justify-between shrink-0',
        style: {
          flexShrink: 0, display: 'flex', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
          gap: '6px', paddingBottom: '6px', borderBottomWidth: '1px', borderBottomStyle: 'solid', borderBottomColor: 'rgba(255, 255, 255, 0.07)'
        }
      },
        ReactLib.createElement('span', {
          className: 'text-foreground truncate',
          style: { fontSize: '12px', fontWeight: 500, lineHeight: '16px', minWidth: 0, flex: '1 1 auto' }
        }, customDisplayLabelWithProvider(cm, cm.label || cm.displayName)),
        ReactLib.createElement('div', {
          className: 'flex items-center shrink-0',
          style: { display: 'flex', flexDirection: 'row', alignItems: 'center', gap: '4px', flexShrink: 0 }
        },
          ReactLib.createElement('span', {
            'data-testid': 'agava-model-settings-saved',
            'aria-hidden': 'true',
            className: 'inline-flex items-center justify-center shrink-0',
            style: {
              width: '14px', height: '14px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
              opacity: saveStatus === 'saved' ? 0.85 : 0,
              color: THEME_ACCENT,
              transition: 'opacity 180ms ease'
            }
          }, checkSvg),
          ReactLib.createElement('button', {
            type: 'button',
            'data-testid': 'agava-model-settings-close',
            className: 'text-muted-foreground hover:text-foreground bg-transparent border-0 rounded-md cursor-pointer flex items-center justify-center shrink-0',
            'aria-label': tr('Close', 'Закрыть'),
            style: { width: '20px', height: '20px', fontSize: '13px', fontWeight: 400, lineHeight: '1', padding: '0' },
            onClick: function (e) { stopMenuClose(e); requestClose(); }
          }, '\u00d7')
        )
      ),
      numField('cw', 'cw', tr('Context window (tokens)', 'Окно контекста (токены)'), cw, setCw, 4096, 10000000, 1024, false),
      numField('mo', 'mo', tr('Max output tokens', 'Максимум токенов ответа'), mo, setMo, 256, 5000000, 256, false),
      switchRow('sw-img', 'agava-switch-images', 'supportsImages', tr('Allow images', 'Разрешить изображения'), supportsImages, setSupportsImages),
      switchRow('sw-adv', 'agava-switch-advanced', 'advancedParameters', tr('Advanced model parameters', 'Дополнительные параметры моделей'), advancedParameters, setAdvancedParameters),
      advancedParameters
        ? ReactLib.createElement('div', {
            'data-testid': 'agava-settings-advanced-fields',
            className: 'grid grid-cols-2 shrink-0',
            style: { flexShrink: 0, display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '6px', maxHeight: '120px', overflowY: 'auto' }
          },
            numField('temp', 'temperature', tr('Temperature', 'Температура'), temperature, setTemperature, 0, 2, 0.1, true),
            numField('topP', 'topP', 'Top P', topP, setTopP, 0, 1, 0.05, true)
          )
        : null,
      errMsg ? ReactLib.createElement('div', {
        'data-testid': 'agava-model-settings-error',
        className: 'text-muted-foreground break-words shrink-0',
        style: { flexShrink: 0, fontSize: '10.5px', lineHeight: '13px', color: 'var(--error, #e5534b)' }
      }, errMsg) : null
    );

    return mountInMenu ? renderPortalTo(panelNode, pos.menuEl) : renderPortal(panelNode);
  }

function AgavaCustomModelMenuItem(props) {
    var ReactLib = D.I;
    if (typeof ReactLib.useSyncExternalStore === 'function') {
      ReactLib.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
    }
    var ctx = safeCall(function () { return D.BX(); }, null) || {};
    var opt = props.opt || {};
    var cm = props.cm || {};
    var modelOptions = props.modelOptions || [];
    var selectedModel = props.selectedModel;
    var onOpenSettings = props.onOpenSettings;

    var iconRef = typeof ReactLib.useRef === 'function' ? ReactLib.useRef(null) : { current: null };
    var hoverState = ReactLib.useState(false);
    var iconHovered = hoverState[0], setIconHovered = hoverState[1];
    var localEffortState = ReactLib.useState('');
    var localEffort = localEffortState[0], setLocalEffort = localEffortState[1];
    var localSettingsState = ReactLib.useState(null);
    var localSettings = localSettingsState[0], setLocalSettings = localSettingsState[1];

    var effVariants = buildCustomEffortVariants(cm, modelOptions);
    var hasMultipleEfforts = effVariants.length >= 2;
    var pickedVariant = pickPreferredCustomVariant(effVariants, cm, selectedModel);
    var effOpt = (pickedVariant && pickedVariant.opt) || opt;

    var isSelected = false;
    if (selectedModel) {
      if ((opt.modelId && selectedModel.modelId === opt.modelId) ||
          (opt.value !== undefined && selectedModel.value !== undefined && selectedModel.value === opt.value && opt.label && selectedModel.label === opt.label) ||
          (selectedModel.model && opt.model && selectedModel.model === opt.model && selectedModel.label === opt.label)) {
        isSelected = true;
      }
      if (effVariants.length) {
        for (var vi = 0; vi < effVariants.length; vi++) {
          var vo = effVariants[vi].opt;
          if (vo && ((selectedModel.modelId && vo.modelId === selectedModel.modelId) ||
              (selectedModel.label && vo.label === selectedModel.label && selectedModel.value !== undefined && vo.value === selectedModel.value) ||
              (selectedModel.model && vo.model === selectedModel.model && selectedModel.label === vo.label))) {
            isSelected = true;
            if (!localEffort) {
              pickedVariant = effVariants[vi];
              effOpt = vo;
            }
            break;
          }
        }
      }
    }

    if (localEffort && effVariants.length) {
      for (var le = 0; le < effVariants.length; le++) {
        if (normalizeEffort(effVariants[le].effort) === normalizeEffort(localEffort)) {
          effOpt = effVariants[le].opt;
          break;
        }
      }
    }

    var curEff = normalizeEffort(localEffort) ||
      (pickedVariant && pickedVariant.effort) ||
      normalizeEffort(cm.reasoningEffort) ||
      effortFromModelId(effOpt && effOpt.modelId) || '';
    var currentEffortText = (curEff && curEff !== 'none') ? effortLabelText(curEff) : '';

    function resolveRealOption(targetOpt, effName) {
      var wantEff = normalizeEffort(effName) || '';
      var ctxOpts = Array.isArray(ctx.modelOptions) ? ctx.modelOptions.filter(function (o) { return o && !o._agavaSynthetic; }) : [];
      var baseSrc = lastRawModelOptions.length ? lastRawModelOptions : ctxOpts;
      var realPool = [];
      for (var pi = 0; pi < baseSrc.length; pi++) {
        var po = baseSrc[pi];
        if (po && !po.disabled && po._agavaSynthetic !== true && realPool.indexOf(po) === -1) realPool.push(po);
      }
      for (var qi = 0; qi < ctxOpts.length; qi++) {
        if (realPool.indexOf(ctxOpts[qi]) === -1) realPool.push(ctxOpts[qi]);
      }
      var cmBaseLbl = stripBaseLabel(cm.label || '').toLowerCase();
      var slugS = customSlugOf(cm);
      function belongsToCm(r) {
        if (!r) return false;
        if (matchCustomModel(r, [cm])) return true;
        if (cmBaseLbl && stripBaseLabel(r.label || '').toLowerCase() === cmBaseLbl) return true;
        if (slugS && typeof r.modelId === 'string' && r.modelId.indexOf(slugS) === 0) return true;
        if (optionMatchesSlotNumber(r, slotNumberFromVariant(null, cm))) return true;
        return false;
      }
      var i, r;
      if (targetOpt) {
        for (i = 0; i < realPool.length; i++) {
          r = realPool[i];
          if (targetOpt.modelId && r.modelId && r.modelId === targetOpt.modelId) return r;
        }
        for (i = 0; i < realPool.length; i++) {
          r = realPool[i];
          if (targetOpt.value !== undefined && r.value === targetOpt.value && r.label === targetOpt.label) return r;
        }
      }
      if (wantEff) {
        var wantSlot = cm.thinkingSlots && Number(cm.thinkingSlots[wantEff]) > 0 ? Number(cm.thinkingSlots[wantEff]) : 0;
        for (i = 0; i < realPool.length; i++) {
          r = realPool[i];
          if (!belongsToCm(r)) continue;
          var rEff = variantEffort(null, r) || effortFromLabel(r.label) || effortFromModelId(r.modelId);
          if (rEff === wantEff || (wantSlot && optionMatchesSlotNumber(r, wantSlot))) return r;
        }
      }
      if (targetOpt && targetOpt.label) {
        for (i = 0; i < realPool.length; i++) {
          if (realPool[i].label === targetOpt.label) return realPool[i];
        }
      }
      for (i = 0; i < realPool.length; i++) {
        if (belongsToCm(realPool[i])) return realPool[i];
      }
      return targetOpt;
    }

    function pickCustom(targetOpt, effName) {
      if (effName) setLocalEffort(effName);
      var realOpt = resolveRealOption(targetOpt, effName);
      if (realOpt && realOpt._agavaSynthetic !== true) {
        pendingCustomPick = null;
        safeCall(function () { syncHubMode(realOpt); });
        if (typeof ctx.setSelectedModel === 'function') {
          safeCall(function () { ctx.setSelectedModel(realOpt); });
        }
        return;
      }
      requestPendingCustomPick(ctx, targetOpt, cm, effName);
    }

    var isWebModel = cm.source === 'gemini-web';
    var iconId = resolveIconId(cm.icon, cm.model || cm.label, cm.label, cm.provider || cm.profileName);
    var innerIcon = (!isWebModel && iconHovered) ? renderGearSvg(14) : renderModelIcon(iconId, { size: 14, className: 'shrink-0' });

    var settingsTip = tr('Model settings', 'Настройки модели');
    var iconBtn = isWebModel
      ? ReactLib.createElement('span', {
          'data-icon': '',
          'data-testid': 'agava-web-model-icon',
          className: 'inline-flex shrink-0 items-center justify-center w-4 h-4',
          style: { width: '14px', height: '14px', flex: '0 0 auto', pointerEvents: 'none' }
        }, innerIcon)
      : (ReactLib.createElement('button', {
      ref: iconRef,
      type: 'button',
      'data-testid': 'agava-model-icon-settings-btn',
      'data-icon': '',
      'data-model-id': String(cm.id || ''),
      'aria-label': settingsTip,
      title: settingsTip,
      'aria-haspopup': 'dialog',
      className: 'inline-flex shrink-0 items-center justify-center w-4 h-4 p-0 m-0 rounded border-0 cursor-pointer transition-colors bg-transparent text-foreground',
      style: { width: '14px', height: '14px' },
      onPointerDown: function (e) { if (e && e.stopPropagation) e.stopPropagation(); },
      onMouseDown: function (e) { stopMenuClose(e); },
      onSelect: stopMenuClose,
      onMouseEnter: function (e) { if (e && e.stopPropagation) e.stopPropagation(); setIconHovered(true); },
      onMouseLeave: function (e) { if (e && e.stopPropagation) e.stopPropagation(); setIconHovered(false); },
      onClick: function (e) {
        stopMenuClose(e);
        var anchorEl = null;
        if (iconRef.current) {
          anchorEl = iconRef.current.closest
            ? (iconRef.current.closest('[data-testid="agava-custom-model-row"]') || iconRef.current.closest('[role="menuitem"]') || iconRef.current)
            : iconRef.current;
        } else if (e && e.currentTarget) {
          anchorEl = e.currentTarget.closest
            ? (e.currentTarget.closest('[data-testid="agava-custom-model-row"]') || e.currentTarget)
            : e.currentTarget;
        }
        var flyPos = computeSettingsFlyoutPos(anchorEl, 228, 260);
        if (typeof onOpenSettings === 'function') {
          onOpenSettings(cm, flyPos);
        } else {
          setLocalSettings({ cm: cm, pos: flyPos });
        }
      }
    }, innerIcon));


    var labelParts = formatCustomDisplayParts(cm, (effOpt && effOpt.label) || opt.label || cm.label, stateCache);
    var labelText = labelParts.fullText;
    var nameSpan = ReactLib.createElement('span', {
      'data-testid': 'agava-custom-model-select',
      'data-model-label': labelText,
      className: 'min-w-0 overflow-x-clip text-ellipsis whitespace-nowrap text-sm text-left',
      style: { flex: '0 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }
    }, labelParts.name);
    var collisionBadge = labelParts.badge
      ? ReactLib.createElement('span', {
          'data-testid': 'agava-provider-collision-badge',
          className: 'text-xs opacity-70 whitespace-nowrap shrink-0',
          style: { flex: '0 0 auto', fontSize: '10.5px', opacity: 0.65, padding: '0 4px', borderRadius: '4px', backgroundColor: 'rgba(255,255,255,0.06)' }
        }, labelParts.badge)
      : null;
    var effortSpan = currentEffortText
      ? ReactLib.createElement('span', {
          'data-testid': 'agava-custom-effort-label',
          className: NATIVE_EFFORT_TEXT,
          style: { flex: '0 0 auto', flexShrink: 0, whiteSpace: 'nowrap', marginLeft: 'auto', paddingLeft: '6px' }
        }, currentEffortText)
      : null;

    var rowNode = null;
    if (hasMultipleEfforts) {
      var trigger = ReactLib.createElement(D.$M, {
        selected: isSelected,
        'data-testid': 'agava-custom-model-row',
        'data-model-label': labelText,
        'data-model-base': labelText,
        onDesktopClick: function () { pickCustom(effOpt, curEff); }
      }, iconBtn, nameSpan, collisionBadge, effortSpan);

      var items = effVariants.map(function (v) {
        var isAct = normalizeEffort(v.effort) === normalizeEffort(curEff) && (isSelected || Boolean(localEffort));
        return ReactLib.createElement(D.SM, {
          key: v.effort,
          selected: isAct,
          'data-testid': 'model-selector-effort-option-row',
          onClick: function (e) {
            pickCustom(v.opt, v.effort);
          }
        }, ReactLib.createElement('span', {
          'data-testid': 'model-selector-effort-option',
          'data-effort': v.effort,
          className: 'truncate'
        }, effortLabelText(v.effort)));
      });

      var submenu = ReactLib.createElement(D.RM, {
        side: 'right',
        align: 'start',
        offset: SUBPANEL_RM_OFFSET,
        collisionBoundary: 'viewport',
        className: 'min-w-40 max-w-60',
        'data-testid': 'agava-custom-effort-list',
        onSelect: stopMenuClose
      }, renderNativeEffortHeader(), items);

      rowNode = ReactLib.createElement(D.ZM, { title: labelText }, trigger, submenu);
    } else {
      rowNode = ReactLib.createElement(D.SM, {
        selected: isSelected,
        'data-testid': 'agava-custom-model-row',
        'data-model-label': labelText,
        icon: iconBtn,
        className: 'gap-1.5',
        onClick: function () { pickCustom(effOpt, curEff); }
      }, nameSpan, collisionBadge, effortSpan);
    }

    if (!isWebModel && localSettings && localSettings.cm) {
      return ReactLib.createElement(ReactLib.Fragment, null,
        rowNode,
        ReactLib.createElement(AgavaModelSettingsFlyout, {
          cm: localSettings.cm,
          pos: localSettings.pos,
          onClose: function () { setLocalSettings(null); }
        })
      );
    }
    return rowNode;
  }

  function renderStockFallback(q) {
    return safeCall(function () {
      var groups = Array.isArray(q) ? q : [];
      var out = [];
      for (var i = 0; i < groups.length; i++) {
        var gr = groups[i];
        if (gr && Array.isArray(gr.options) && gr.options.length > 0) {
          out.push(D.I.createElement(D.RBd, { key: 'agava-fallback-group-' + (gr.groupName || i), group: gr }));
        }
      }
      return D.I.createElement(D.I.Fragment, null, out);
    }, null);
  }

  function createMenuErrorBoundary(ReactLib) {
    if (!ReactLib || typeof ReactLib.Component !== 'function') return null;
    function AgavaMenuErrorBoundary(props) {
      if (!(this instanceof AgavaMenuErrorBoundary)) {
        return props ? props.children : null;
      }
      this.props = props || {};
      this.state = { hasError: false, error: null };
    }
    AgavaMenuErrorBoundary.prototype = Object.create(ReactLib.Component.prototype);
    AgavaMenuErrorBoundary.prototype.constructor = AgavaMenuErrorBoundary;
    if (!AgavaMenuErrorBoundary.prototype.isReactComponent) {
      AgavaMenuErrorBoundary.prototype.isReactComponent = {};
    }
    AgavaMenuErrorBoundary.getDerivedStateFromError = function (error) {
      return { hasError: true, error: error || new Error('Unknown menu error') };
    };
    AgavaMenuErrorBoundary.prototype.componentDidCatch = function (error, info) {
      safeCall(function () {
        if (typeof console !== 'undefined' && typeof console.error === 'function') {
          console.error('[AGAVA Menu Fallback]', error, (info && info.componentStack) || '');
        }
      });
    };
    AgavaMenuErrorBoundary.prototype.render = function () {
      if (this.state && this.state.hasError) {
        if (typeof this.props.renderFallback === 'function') {
          return safeCall(this.props.renderFallback, null);
        }
        return this.props.fallback || null;
      }
      return this.props.children;
    };
    return AgavaMenuErrorBoundary;
  }

  var MenuErrorBoundary = null;
  function getMenuErrorBoundary() {
    if (!MenuErrorBoundary) MenuErrorBoundary = createMenuErrorBoundary(D.I);
    return MenuErrorBoundary;
  }

  function AgavaMenuBody(props) {
    ensureStarted();
    ensureModelMenuStyles();
    var ReactLib = D.I;
    ReactLib.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

    var ctx = safeCall(function () { return D.BX(); }, null) || {};
    var modelOptions = enrichModelOptions(Array.isArray(ctx.modelOptions) ? ctx.modelOptions : []);
    var selectedModel = ctx.selectedModel;
    var q = Array.isArray(props && props.q) ? props.q : (Array.isArray(ctx.groups) ? ctx.groups : []);
    var customModels = (stateCache && Array.isArray(stateCache.customModels)) ? stateCache.customModels : [];
    var settingsState = ReactLib.useState(null);
    var openSettings = settingsState[0];
    var setOpenSettings = settingsState[1];

    // Build stock report from UNFILTERED ctx.modelOptions / lastRawModelOptions (NOT prepareModelSorts-filtered q!)
    // so hiding a stock model from "In menu" never removes it from the router's nativeCatalogModels.
    var rawStockForReport = [];
    var seenStockReportIds = new Set();
    var unfilteredSource = (Array.isArray(ctx.modelOptions) && ctx.modelOptions.length)
      ? ctx.modelOptions
      : (Array.isArray(lastRawModelOptions) ? lastRawModelOptions : []);
    for (var ro = 0; ro < unfilteredSource.length; ro++) {
      var rOpt = unfilteredSource[ro];
      if (!rOpt || rOpt.disabled || !rOpt.modelId || rOpt._agavaSynthetic || rOpt._agavaSyntheticStock) continue;
      if (isOrchestratorRow(rOpt) || isCustomOption(rOpt, stateCache)) continue;
      if (typeof rOpt.modelId === 'string' && rOpt.modelId.indexOf('bridge-') === 0) continue;
      var rBase = stripNativeEffort(rOpt.modelId) || rOpt.modelId;
      if (seenStockReportIds.has(rBase)) continue;
      seenStockReportIds.add(rBase);
      rawStockForReport.push({ id: rBase, label: stripBaseLabel(rOpt.label) || formatModelDisplayName(rBase) || rBase });
    }
    if (typeof ReactLib.useEffect === 'function') {
      var reportKey = rawStockForReport.map(function (it) { return it.id; }).join('|');
      ReactLib.useEffect(function () {
        if (rawStockForReport.length) reportActiveMenuModels(rawStockForReport);
      }, [reportKey]);
    }

    var nodes = [];

    // 1. Native stock groups via native RBd (filtered by В меню enabledInSelector)
    for (var g = 0; g < q.length; g++) {
      var group = q[g];
      if (!group || !Array.isArray(group.options)) continue;
      var stockOpts = [];
      for (var o = 0; o < group.options.length; o++) {
        var opt = group.options[o];
        if (!opt) continue;
        if (isOrchestratorRow(opt)) continue;
        if (isCustomOption(opt, stateCache)) continue;
        if (!isStockVisibleInMenu(opt, stateCache)) continue;
        stockOpts.push(opt);
      }
      if (stockOpts.length > 0) {
        var nextGroup = Object.assign({}, group, { options: stockOpts });
        nodes.push(ReactLib.createElement(D.RBd, {
          key: 'agava-stock-group-' + (group.groupName || g),
          group: nextGroup
        }));
      }
    }

    // 2. Custom API + Google Web sections (kept separate so Google Web renders under its own Google Web heading)
    var customSelectorOpts = [];
    var webSelectorOpts = [];
    var seenCustomSlugs = new Set();
    for (var c = 0; c < customModels.length; c++) {
      var cm = customModels[c];
      if (!cm || cm.enabled === false) continue;
      if (cm.enabledInSelector !== true) continue;
      var slug = customSlugOf(cm) || String(cm.id || c);
      if (seenCustomSlugs.has(slug)) continue;
      seenCustomSlugs.add(slug);
      var cOpt = null;
      // Prefer currently selected variant's exact object if this model is selected so baseActive works.
      if (selectedModel && selectedModel.modelId && typeof selectedModel.modelId === 'string' && selectedModel.modelId.indexOf(slug) === 0) {
        for (var mi = 0; mi < modelOptions.length; mi++) {
          if (modelOptions[mi] && modelOptions[mi].modelId === selectedModel.modelId) { cOpt = modelOptions[mi]; break; }
        }
      }
      if (!cOpt) cOpt = findBestOptionForCustom(cm, modelOptions, stateCache);
      if (cm.source === 'gemini-web') {
        if (!cOpt || cOpt.disabled) cOpt = enrichModelOptions([]).find(function (o) { return matchCustomModel(o, [cm]); }) || { modelId: customSlugOf(cm), label: cm.label, _agavaSynthetic: true };
        if (cOpt && !cOpt.disabled) webSelectorOpts.push({ opt: cOpt, cm: cm });
      } else if (cOpt && !cOpt.disabled) {
        customSelectorOpts.push({ opt: cOpt, cm: cm });
      }
    }

    if (typeof ReactLib.useEffect === 'function') {
      var realKey = modelOptions.filter(function (o) { return o && !o._agavaSynthetic; }).map(function (o) { return String(o.modelId || o.value || ''); }).join('|');
      ReactLib.useEffect(function () {
        if (pendingCustomPick) flushPendingCustomPick(modelOptions);
      }, [realKey]);
    }

    if (customSelectorOpts.length > 0) {
      nodes.push(ReactLib.createElement('div', {
        key: 'agava-custom-api-section',
        'data-testid': 'agava-custom-api-section',
        className: 'flex flex-col',
        style: { display: 'flex', flexDirection: 'column', flexShrink: 0, gap: '0px' }
      },
        ReactLib.createElement(D.WM, { key: 'agava-custom-divider', className: 'my-1.5 !mx-0 shrink-0' }),
        renderUnifiedSectionHeading(ReactLib, 'agava-custom-label', 'agava-custom-section-heading', tr('Custom API', 'Свои API')),
        ReactLib.createElement('div', {
          key: 'agava-custom-list',
          className: 'flex flex-col',
          style: { display: 'flex', flexDirection: 'column', gap: '1px', marginTop: '2px' }
        },
          customSelectorOpts.map(function (entry, idx) {
            return ReactLib.createElement(AgavaCustomModelMenuItem, {
              key: 'agava-custom-row-' + (customSlugOf(entry.cm) || idx),
              opt: entry.opt,
              cm: entry.cm,
              modelOptions: modelOptions,
              selectedModel: selectedModel,
              onOpenSettings: function (cmArg, posArg) {
                setOpenSettings(function (prev) {
                  return prev && prev.cm && prev.cm.id === cmArg.id ? null : { cm: cmArg, pos: posArg };
                });
              }
            });
          })
        )
      ));
    }

    if (webSelectorOpts.length > 0) {
      nodes.push(ReactLib.createElement('div', {
        key: 'agava-google-web-section',
        'data-testid': 'agava-google-web-section',
        className: 'flex flex-col',
        style: { display: 'flex', flexDirection: 'column', flexShrink: 0, gap: '0px' }
      },
        ReactLib.createElement(D.WM, { key: 'agava-web-divider', className: 'my-1.5 !mx-0 shrink-0' }),
        renderUnifiedSectionHeading(ReactLib, 'agava-web-label', 'agava-web-section-heading', tr('Google Web', 'Google Web')),
        ReactLib.createElement('div', {
          key: 'agava-web-list',
          className: 'flex flex-col',
          style: { display: 'flex', flexDirection: 'column', gap: '1px', marginTop: '2px' }
        },
          webSelectorOpts.map(function (entry, idx) {
            return ReactLib.createElement(AgavaCustomModelMenuItem, {
              key: 'agava-web-row-' + (customSlugOf(entry.cm) || idx),
              opt: entry.opt,
              cm: entry.cm,
              modelOptions: modelOptions,
              selectedModel: selectedModel
            });
          })
        )
      ));
    }

    if (openSettings && openSettings.cm) {
      nodes.push(ReactLib.createElement(AgavaModelSettingsFlyout, {
        key: 'agava-settings-flyout-' + String(openSettings.cm.id || openSettings.cm.slug || 'root'),
        cm: openSettings.cm,
        pos: openSettings.pos,
        onClose: function () { setOpenSettings(null); }
      }));
    }

    // 3. Orchestrator bottom section (skipped when pinned in native XBd footer above View Usage)
    if (!AgavaHub._pinnedOrchestratorFooter) {
      var orchRow = findOrchestratorRow(modelOptions);
      if (orchRow || stateCache) {
        nodes.push(ReactLib.createElement(D.WM, { key: 'agava-orch-divider-top', className: 'my-1.5 shrink-0' }));
        nodes.push(ReactLib.createElement(AgavaOrchestratorMenuItem, { key: 'agava-orch-item' }));
        nodes.push(ReactLib.createElement(D.WM, { key: 'agava-orch-divider-bottom', className: 'my-1.5 shrink-0' }));
      }
    }

    return ReactLib.createElement('div', { 'data-agava-native-menu-root': '1', className: 'contents' }, nodes);
  }

  function resolveTriggerDisplay(info) {
    ensureStarted();
    if (!info || typeof info !== 'object') return info;
    var st = stateCache;
    if (!st) return info;
    if (info.isOrchestrator && st.orchestrator) {
      var orch = st.orchestrator;
      var orchId = String(orch.orchestratorModelId || 'gemini-4-neon').replace(/^models\//, '');
      var orchEff = normalizeEffort(orch.orchestratorEffort || '');
      var cms = Array.isArray(st.customModels) ? st.customModels : [];
      var matchedCm = null;
      for (var i = 0; i < cms.length; i++) {
        var cm = cms[i];
        if (!cm) continue;
        var slug = customSlugOf(cm);
        if (orchId === cm.id || orchId === slug || (slug && orchId.indexOf(slug + '-') === 0)) {
          matchedCm = cm;
          break;
        }
      }
      if (matchedCm) {
        var cmName = customDisplayLabelWithProvider(matchedCm, matchedCm.label, st);
        var effText = orchEff ? effortLabelText(orchEff) : '';
        var pLbl = effText ? (cmName + ' ' + effText) : cmName;
        return Object.assign({}, info, { label: 'Orchestrator', plannerLabel: pLbl });
      }
      if (orch.orchestratorModelId) {
        var stockLbl = resolveRawModelLabel(orchId, lastRawModelOptions, cms);
        var niceName = formatModelDisplayName(stockLbl || orchId) || stockLbl || orchId;
        var sEffText = orchEff ? effortLabelText(orchEff) : '';
        var stockPlanner = sEffText ? (niceName + ' ' + sEffText) : niceName;
        return Object.assign({}, info, { label: 'Orchestrator', plannerLabel: stockPlanner });
      }
      return info;
    }
    if (info.selectedModel) {
      var mHit = matchCustomModel(info.selectedModel, st.customModels);
      if (mHit && mHit.cm) {
        var directName = customDisplayLabelWithProvider(mHit.cm, info.label, st);
        return Object.assign({}, info, { label: directName });
      }
    }
    return info;
  }

  var AgavaHub = {
    SUBPANEL_GAP_PX: SUBPANEL_GAP_PX,
    THEME_ACCENT: THEME_ACCENT,
    SUBPANEL_RM_OFFSET: SUBPANEL_RM_OFFSET,
    ORCH_SUBPANEL_RM_OFFSET: ORCH_SUBPANEL_RM_OFFSET,
    LEFT_FLYOUT_CSS_OFFSET: LEFT_FLYOUT_CSS_OFFSET,
    _orchInFooter: false,
    _pinnedOrchestratorFooter: false,
    hasOrchestratorFooter: function () {
      ensureStarted();
      return true;
    },
    renderOrchestratorFooter: function () {
      ensureStarted();
      var RL = D.I;
      var wmProps = { className: 'my-1 shrink-0' };
      return RL.createElement('div', { className: 'flex flex-col shrink-0', 'data-testid': 'agava-orchestrator-footer' },
        RL.createElement(D.WM, wmProps),
        RL.createElement(AgavaOrchestratorMenuItem, {}),
        RL.createElement(D.WM, { className: 'my-1 shrink-0' })
      );
    },
    renderMenuGroups: function (q, t) {
      ensureStarted();
      var groups = q || [];
      var Boundary = getMenuErrorBoundary();
      var body = D.I.createElement(AgavaMenuBody, { q: groups });
      if (!Boundary) return body;
      return D.I.createElement(Boundary, {
        renderFallback: function () { return renderStockFallback(groups); }
      }, body);
    },
    hasOrchestratorRow: function () {
      ensureStarted();
      return Boolean(findOrchestratorRow(lastRawModelOptions)) || Boolean(stateCache && stateCache.orchestrator);
    },
    hasCustomContent: function () {
      ensureStarted();
      if (!stateCache || !Array.isArray(stateCache.customModels)) return false;
      var modelOptions = enrichModelOptions(lastRawModelOptions);
      for (var i = 0; i < stateCache.customModels.length; i++) {
        var cm = stateCache.customModels[i];
        if (!cm || cm.enabled === false) continue;
        if (cm.enabledInSelector !== true && !cm.allowAsOrchestrator && !cm.allowAsExecutor) continue;
        if (findBestOptionForCustom(cm, modelOptions, stateCache)) return true;
      }
      return false;
    },
    roleCandidates: roleCandidates,
    buildEffortIndex: buildEffortIndex,
    enrichModelOptions: enrichModelOptions,
    prepareModelOptions: prepareModelOptions,
    prepareModelSorts: prepareModelSorts,
    prepareGroupedModels: prepareGroupedModels,
    syncHubMode: syncHubMode,
    subscribe: subscribe,
    getSnapshot: getSnapshot,
    formatModelDisplayName: formatModelDisplayName,
    formatCustomDisplayName: customDisplayLabelWithProvider,
    formatCustomDisplayParts: formatCustomDisplayParts,
    resolveTriggerDisplay: resolveTriggerDisplay,
    isOrchestratorRow: isOrchestratorRow,
    resolveModelLabel: resolveModelLabel,
    stripNativeEffort: stripNativeEffort,
    customSlugOf: customSlugOf,
    _getState: function () { return stateCache; },
    _refreshNow: fetchState,
    shouldHideUpgrade: function () {
      ensureStarted();
      return Boolean(stateCache && (stateCache.hideUpgradeBanner === true || (stateCache.uiSettings && stateCache.uiSettings.hideUpgradeBanner === true)));
    },
    isStockVisibleInMenu: isStockVisibleInMenu,
    _AgavaModelSettingsFlyout: AgavaModelSettingsFlyout,
    _AgavaCustomModelMenuItem: AgavaCustomModelMenuItem,
    _AgavaRoleModelItem: AgavaRoleModelItem,
    _AgavaOrchestratorMenuItem: AgavaOrchestratorMenuItem,
    _AgavaMenuBody: AgavaMenuBody,
    _renderModelIcon: renderModelIcon,
    _resolveIconId: resolveIconId,
    _setStateForTest: function (next) { setStateData(next); },
    _matchCustom: matchCustomModel,
    _findBestForCustom: function (cm, opts, st) { return findBestOptionForCustom(cm, opts, st); }
  };

  return AgavaHub;
})
