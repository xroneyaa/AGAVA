(function (D) {
  'use strict';

  var EMPTY_ARR = [];
  var EMPTY_SLICE = { steps: EMPTY_ARR, gens: EMPTY_ARR };
  var routerUsageCache = Object.create(null); // convId -> { ts, models, googleQuota }
  var DEFAULT_GOOGLE_QUOTA = { gemini: { spent5hPct: 0, spentWeeklyPct: 0 }, claude: { spent5hPct: 0, spentWeeklyPct: 0 } };
  var lastActiveConversationId = '';
  var DEFAULT_NATIVE_FAMILIES = { gemini: false, claude: false };
  var lastQuotaFetchByChat = Object.create(null);
  var lastActivePostedChatId = '';

  function safeCall(fn, fallback) {
    try {
      return fn();
    } catch (e) {
      return fallback;
    }
  }

  function getHub() {
    if (typeof AgavaHub === 'object' && AgavaHub) return AgavaHub;
    return null;
  }

  function getHubState() {
    var hub = getHub();
    if (hub && typeof hub._getState === 'function') {
      return safeCall(function () { return hub._getState(); }, null);
    }
    return null;
  }

  function currentLang() {
    var st = getHubState();
    var lang = st && typeof st.language === 'string' ? st.language : '';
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

  function fmtTokens(n) {
    var v = Math.max(0, Math.round(Number(n) || 0));
    if (typeof D.formatTokens === 'function') {
      var viaNative = safeCall(function () { return D.formatTokens(v); }, null);
      if (typeof viaNative === 'string' && viaNative) return viaNative;
    }
    if (v < 1000) return String(v);
    if (v < 1000000) return (v / 1000).toFixed(1).replace(/\.0$/, '') + 'K';
    return (v / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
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
    'claude-sonnet-4-6': 'Claude Sonnet 4.6',
  };

  function formatDisplayName(raw) {
    var hub = getHub();
    if (hub && typeof hub.formatModelDisplayName === 'function') {
      var viaHub = safeCall(function () { return hub.formatModelDisplayName(raw); }, '');
      if (viaHub) return viaHub;
    }
    var s = String(raw || '').trim();
    if (!s) return tr('Unknown', 'Неизвестно');
    s = s.replace(/^models\//, '').replace(/-(?:none|low|medium|high|extra-high|xhigh|max)$/i, '');
    var key = s.toLowerCase();
    if (KNOWN_BASE_MODEL_NAMES[key]) return KNOWN_BASE_MODEL_NAMES[key];
    if (s.indexOf('-') === -1 && s.indexOf('_') === -1) return s;
    return s.replace(/-(\d+)-(\d+)$/g, '-$1.$2').replace(/[_-]+/g, ' ').replace(/\b(\w)/g, function (_, ch) { return ch.toUpperCase(); }).replace(/\bGpt\b/g, 'GPT');
  }

  function stripBaseLabel(label) {
    if (typeof label !== 'string') return '';
    var m = /^(.*?)\s*\([^)]*\)\s*$/.exec(label);
    return m ? m[1].trim() : label.trim();
  }

  function safeNum(v) {
    if (typeof v === 'bigint') {
      var bn = Number(v);
      return Number.isFinite(bn) && bn > 0 ? bn : 0;
    }
    var n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  function lookupCatalogWindow(keyOrId, hubState) {
    var nativeList = hubState && Array.isArray(hubState.nativeCatalogModels) ? hubState.nativeCatalogModels : EMPTY_ARR;
    var clean = String(keyOrId || '').replace(/^native:/, '').replace(/^models\//, '').replace(/-(?:none|low|medium|high|extra-high|xhigh|max)$/i, '');
    for (var i = 0; i < nativeList.length; i++) {
      var nm = nativeList[i];
      if (!nm) continue;
      if (nm.id === clean || nm.id === keyOrId) {
        var isClaudeNm = nm.provider === 'anthropic' || /claude/i.test(String(nm.id || '') + ' ' + String(nm.label || ''));
        if (isClaudeNm && Number(nm.maxTokens) > Number(nm.checkpointLimit || 0)) return Number(nm.maxTokens);
        return Number(nm.contextWindow || nm.checkpointLimit || nm.maxTokens) || 0;
      }
    }
    return 0;
  }

  function resolveModelInfoFromEnum(modelVal, modelOptions, customModels, hubState, hintInfo) {
    var unspec = safeCall(function () { return D.modelEnum && D.modelEnum.Model ? D.modelEnum.Model.UNSPECIFIED : 0; }, 0);
    var opts = Array.isArray(modelOptions) ? modelOptions : EMPTY_ARR;
    var cms = Array.isArray(customModels) ? customModels : EMPTY_ARR;
    var nativeList = hubState && Array.isArray(hubState.nativeCatalogModels) ? hubState.nativeCatalogModels : EMPTY_ARR;

    if (hintInfo && hintInfo.displayName) {
      var hintMid = hintInfo.modelId || hintInfo.modelName || hintInfo.displayName;
      var hintBase = String(hintMid).replace(/^models\//, '').replace(/-(?:none|low|medium|high|extra-high|xhigh|max)$/i, '');
      if (hintBase && !/^MODEL_PLACEHOLDER_M\d+$/i.test(hintBase) && !/^PLACEHOLDER_M\d+$/i.test(hintBase)) {
        return {
          key: hintBase,
          label: stripBaseLabel(hintInfo.displayName) || formatDisplayName(hintBase),
          isGemini: /gemini/i.test(hintBase + ' ' + hintInfo.displayName),
          maxTokens: safeNum(hintInfo.maxTokens) || lookupCatalogWindow(hintBase, hubState),
          isCustom: false,
        };
      }
    }

    if (modelVal === undefined || modelVal === null || modelVal === 0 || modelVal === unspec) {
      return { key: 'unknown', label: tr('Model', 'Модель'), isGemini: false, maxTokens: 0 };
    }

    // 1. Check custom models by numeric enum / slot value first
    for (var ci = 0; ci < cms.length; ci++) {
      var cm = cms[ci];
      if (!cm) continue;
      var slotNums = [];
      if (Number.isInteger(Number(cm.slot)) && Number(cm.slot) > 0) slotNums.push(Number(cm.slot));
      if (cm.thinkingSlots && typeof cm.thinkingSlots === 'object') {
        for (var tk in cm.thinkingSlots) {
          if (Object.prototype.hasOwnProperty.call(cm.thinkingSlots, tk)) {
            var sn = Number(cm.thinkingSlots[tk]);
            if (Number.isInteger(sn) && sn > 0) slotNums.push(sn);
          }
        }
      }
      var enumHit = false;
      for (var si = 0; si < slotNums.length; si++) {
        var phName = 'PLACEHOLDER_M' + slotNums[si];
        var phEnum = safeCall(function () { return D.modelEnum && D.modelEnum.Model ? D.modelEnum.Model[phName] : undefined; }, undefined);
        if (modelVal === phEnum || modelVal === 1000 + slotNums[si] || modelVal === ('MODEL_' + phName)) {
          enumHit = true;
          break;
        }
      }
      if (enumHit) {
        var isWebCm = cm.source === 'gemini-web';
        return {
          key: (isWebCm ? 'gemini-web:' : 'custom:') + (cm.slug || cm.id || cm.label),
          label: formatCustomLabelWithHub(cm, cm.label || cm.displayName || tr('Custom model', 'Кастомная модель')),
          isGemini: false,
          source: isWebCm ? 'gemini-web' : 'custom',
          maxTokens: Number(cm.contextWindow) || 0,
          isCustom: true,
        };
      }
    }

    // 2. Match against nativeCatalogModels (works outside ModelSelectorProvider!)
    var enumStr = '';
    if (typeof modelVal === 'string') {
      enumStr = modelVal;
    } else if (typeof modelVal === 'number') {
      enumStr = safeCall(function () { return D.modelEnum && D.modelEnum.Model ? D.modelEnum.Model[modelVal] : ''; }, '') || '';
    }
    var enumNormalized = enumStr ? (enumStr.indexOf('MODEL_') === 0 ? enumStr : ('MODEL_' + enumStr)) : '';
    for (var ni = 0; ni < nativeList.length; ni++) {
      var nm = nativeList[ni];
      if (!nm) continue;
      var slotHit = Array.isArray(nm.enumSlots) && enumNormalized && nm.enumSlots.indexOf(enumNormalized) !== -1;
      var idHit = typeof modelVal === 'string' && (nm.id === modelVal || modelVal.indexOf(nm.id + '-') === 0);
      if (slotHit || idHit) {
        return {
          key: 'native:' + nm.id,
          label: nm.label || formatDisplayName(nm.id),
          isGemini: /gemini/i.test(nm.id + ' ' + (nm.label || '')),
          maxTokens: lookupCatalogWindow(nm.id, hubState) || Number(nm.contextWindow || nm.maxTokens) || 0,
          isCustom: false,
        };
      }
    }

    // 3. Match against optional selector modelOptions (when supplied by caller/tests)
    for (var oi = 0; oi < opts.length; oi++) {
      var o = opts[oi];
      if (!o) continue;
      var optVal = o.value;
      var match = optVal === modelVal ||
        (typeof modelVal === 'string' && (o.modelId === modelVal || o.model === modelVal));
      if (match) {
        var mid = typeof o.modelId === 'string' ? o.modelId : '';
        var baseKey = mid ? mid.replace(/-(?:none|low|medium|high|extra-high|xhigh|max)$/i, '') : String(optVal);
        var cleanLabel = mid.indexOf('bridge-') === 0
          ? (stripBaseLabel(o.label) || o.label || tr('Custom model', 'Кастомная модель'))
          : (formatDisplayName(mid || stripBaseLabel(o.label)) || stripBaseLabel(o.label) || o.label);
        var isGem = mid.indexOf('bridge-') !== 0 && /gemini/i.test(mid + ' ' + (o.label || ''));
        var isCustomOpt = mid.indexOf('bridge-') === 0 || mid.indexOf('custom:') === 0 || o.isCustom === true || o.source === 'custom';
        return {
          key: baseKey || cleanLabel,
          label: cleanLabel,
          isGemini: isGem,
          maxTokens: Number(o.contextWindow || o.maxTokens) || 0,
          isCustom: isCustomOpt,
        };
      }
    }

    // 4. Fallback to proto enum reverse name
    if (enumStr && !/^MODEL_PLACEHOLDER_M\d+$/i.test(enumStr) && !/^PLACEHOLDER_M\d+$/i.test(enumStr)) {
      var stripped = enumStr.replace(/^MODEL_GOOGLE_/i, '').replace(/^MODEL_/i, '').toLowerCase().replace(/_/g, '-');
      return {
        key: 'native:' + stripped,
        label: formatDisplayName(stripped),
        isGemini: /gemini/i.test(stripped),
        maxTokens: lookupCatalogWindow(stripped, hubState),
        isCustom: false,
      };
    }
    return { key: 'model-' + String(modelVal), label: tr('Model', 'Модель'), isGemini: false, maxTokens: 0 };
  }

  function extractChatModel(entry) {
    if (!entry || typeof entry !== 'object') return null;
    if (entry.metadata && entry.metadata.case === 'chatModel' && entry.metadata.value) return entry.metadata.value;
    if (entry.chatModel && typeof entry.chatModel === 'object') return entry.chatModel;
    return null;
  }

  function normalizeModelMatchName(s) {
    return String(s || '')
      .toLowerCase()
      .replace(/^(?:native|custom):/, '')
      .replace(/^models\//, '')
      .replace(/\s*\([^)]*\)\s*$/g, ' ')
      .replace(/-(?:none|low|medium|high|extra-high|xhigh|max)(?:-effort)?$/i, '')
      .replace(/[^a-z0-9]+/g, '');
  }

  function canonicalMergeKey(key, label) {
    var k = normalizeModelMatchName(key);
    if (k && k !== 'unknown') return k;
    return normalizeModelMatchName(label || 'unknown');
  }

  function formatCustomLabelWithHub(cm, fallbackLabel) {
    var hub = getHub();
    if (hub && typeof hub.formatCustomDisplayName === 'function') {
      var viaHub = safeCall(function () { return hub.formatCustomDisplayName(cm, fallbackLabel, getHubState()); }, '');
      if (viaHub) return viaHub;
    }
    return String((cm && (cm.label || cm.displayName)) || fallbackLabel || '').trim();
  }

  function isCustomModelRec(m) {
    if (!m) return false;
    if (m.isCustom === true || m.source === 'custom' || m.source === 'gemini-web') return true;
    var k = String(m.key || '');
    return k.indexOf('custom:') === 0 || k.indexOf('bridge-') === 0 || k.indexOf('gemini-web:') === 0;
  }

  function ensureModelRecord(byKey, order, info, role) {
    var recKey = info.key || 'unknown';
    var isCust = Boolean(info.isCustom || info.source === 'custom' || recKey.indexOf('custom:') === 0 || recKey.indexOf('bridge-') === 0);
    if (!byKey[recKey]) {
      byKey[recKey] = {
        key: recKey,
        label: info.label || tr('Model', 'Модель'),
        isGemini: Boolean(info.isGemini),
        role: role || '',
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
        lastContextUsed: 0,
        turns: 0,
        lastIndex: -1,
        maxTokens: Number(info.maxTokens) || 0,
        isCustom: isCust,
        hasRealContextLimit: Boolean(info.hasRealContextLimit),
        isEstimate: false,
      };
      order.push(recKey);
    }
    var rec = byKey[recKey];
    if (isCust) rec.isCustom = true;
    if (info.hasRealContextLimit) rec.hasRealContextLimit = true;
    if (info.label && (rec.label === 'Model' || rec.label === 'Модель')) rec.label = info.label;
    var inMax = Number(info.maxTokens) || 0;
    if (inMax > rec.maxTokens && (isCust || !rec.hasRealContextLimit || inMax >= rec.maxTokens || inMax !== 256000)) {
      if (!rec.hasRealContextLimit || inMax >= rec.maxTokens) rec.maxTokens = inMax;
    }
    if (role && !rec.role) rec.role = role;
    return rec;
  }

  function analyzeTrajectory(convState, modelOptions, customModels, hubState, routerUsageModels, summary) {
    var slice = (convState && convState.trajectorySlice) || {};
    var genList = Array.isArray(slice.generatorMetadatasInSlice) ? slice.generatorMetadatasInSlice : EMPTY_ARR;
    var stepList = Array.isArray(slice.stepsInSlice) ? slice.stepsInSlice : EMPTY_ARR;

    var byKey = Object.create(null);
    var order = [];
    var seenUsageIds = Object.create(null);
    var totalGeminiTurns = 0;
    var isOrchChat = false;
    var lastPlanExecCfg = null;
    var lastOrchContext = null;
    var lastExecContext = null;
    var latestModelKey = '';
    var unspec = safeCall(function () { return D.modelEnum && D.modelEnum.Model ? D.modelEnum.Model.UNSPECIFIED : 0; }, 0);
    var seq = 0;

    function recordTurn(info, u, cwm, roleHint, idx) {
      var inRaw = safeNum(u && (u.inputTokens !== undefined ? u.inputTokens : u.promptTokenCount));
      var cacheRead = safeNum(u && (u.cacheReadTokens !== undefined ? u.cacheReadTokens : u.cachedContentTokenCount));
      var cacheWrite = safeNum(u && u.cacheWriteTokens);
      var inputTotal = inRaw + cacheRead + cacheWrite;
      var outputTotal = safeNum(u && (u.outputTokens !== undefined ? u.outputTokens : u.candidatesTokenCount));
      if (!outputTotal && u) outputTotal = safeNum(u.thinkingOutputTokens) + safeNum(u.responseOutputTokens);
      var turnTotal = inputTotal + outputTotal;
      var estUsed = safeNum(cwm && cwm.estimatedTokensUsed);
      var realCtx = safeNum(cwm && cwm.maxContextTokens);
      var maxCtx = realCtx || safeNum(info.maxTokens);

      var dedupeId = u && (u.messageId || u.responseId || '');
      if (dedupeId) {
        if (seenUsageIds[dedupeId]) return;
        seenUsageIds[dedupeId] = true;
      }

      if (info.isGemini && (turnTotal > 0 || estUsed > 0)) totalGeminiTurns += 1;
      if (turnTotal <= 0 && estUsed <= 0 && info.key === 'unknown') return;

      var rec = ensureModelRecord(byKey, order, { key: info.key, label: info.label, isGemini: info.isGemini, maxTokens: maxCtx, isCustom: info.isCustom, hasRealContextLimit: realCtx > 0 }, roleHint);
      rec.inputTokens += inputTotal;
      rec.outputTokens += outputTotal;
      rec.cachedTokens += cacheRead;
      rec.totalTokens += turnTotal;
      if (estUsed > 0) rec.lastContextUsed = estUsed;
      else if (inputTotal > 0) rec.lastContextUsed = inputTotal;
      if (realCtx > 0) { rec.hasRealContextLimit = true; rec.maxTokens = realCtx; }
      else if (maxCtx > 0 && (!rec.hasRealContextLimit || maxCtx >= rec.maxTokens)) { rec.maxTokens = maxCtx; }
      rec.turns += 1;
      rec.lastIndex = idx;
      if (turnTotal > 0 || estUsed > 0) latestModelKey = rec.key;
    }

    // Source A: generatorMetadatasInSlice (plannerConfig + chatModel.usage + contextWindowMetadata)
    for (var i = 0; i < genList.length; i++) {
      var gm = genList[i];
      if (!gm || typeof gm !== 'object') continue;
      var pc = gm.plannerConfig;
      var execEnum = pc && pc.planExecuteConfig ? pc.planExecuteConfig.executionModel : undefined;
      var planEnum = pc ? pc.planModel : undefined;
      if (execEnum !== undefined && execEnum !== unspec && execEnum !== 0) {
        isOrchChat = true;
        lastPlanExecCfg = { planModel: planEnum, executionModel: execEnum };
      }
      var cm = extractChatModel(gm);
      if (!cm) continue;
      var u = cm.usage || {};
      var modelVal = (u.model !== undefined && u.model !== 0 && u.model !== unspec) ? u.model : cm.model;
      var hint = cm.modelDisplayName ? { displayName: cm.modelDisplayName } : null;
      var info = resolveModelInfoFromEnum(modelVal, modelOptions, customModels, hubState, hint);
      var roleHint = '';
      if (lastPlanExecCfg) {
        roleHint = (modelVal === lastPlanExecCfg.executionModel) ? 'executor' : 'orchestrator';
      }
      var cwm = cm.contextWindowMetadata || null;
      recordTurn(info, u, cwm, roleHint, seq++);

      var ctxUsed = safeNum(cwm && cwm.estimatedTokensUsed) ||
        (safeNum(u.inputTokens) + safeNum(u.cacheReadTokens) + safeNum(u.cacheWriteTokens));
      if (lastPlanExecCfg && ctxUsed > 0) {
        if (modelVal === lastPlanExecCfg.executionModel) {
          lastExecContext = { usedTokens: ctxUsed, label: info.label, maxTokens: safeNum(cwm && cwm.maxContextTokens) || info.maxTokens || 0 };
        } else {
          lastOrchContext = { usedTokens: ctxUsed, label: info.label, maxTokens: safeNum(cwm && cwm.maxContextTokens) || info.maxTokens || 0 };
        }
      }
    }

    // Source B: stepsInSlice.metadata.modelUsage (captures per-step model usage in Antigravity 2.43.0)
    for (var s = 0; s < stepList.length; s++) {
      var st = stepList[s];
      var md = st && st.metadata;
      if (!md || typeof md !== 'object') continue;
      var mu = md.modelUsage;
      if (!mu || typeof mu !== 'object') continue;
      var stepModelVal = (mu.model !== undefined && mu.model !== 0 && mu.model !== unspec)
        ? mu.model
        : ((md.generatorModel !== undefined && md.generatorModel !== unspec) ? md.generatorModel : undefined);
      var stepHint = md.modelInfo && (md.modelInfo.displayName || md.modelInfo.modelName)
        ? { displayName: md.modelInfo.displayName || md.modelInfo.modelName, modelId: md.modelInfo.modelId, maxTokens: md.modelInfo.maxTokens }
        : null;
      var stepInfo = resolveModelInfoFromEnum(stepModelVal, modelOptions, customModels, hubState, stepHint);
      var stepRole = lastPlanExecCfg ? (stepModelVal === lastPlanExecCfg.executionModel ? 'executor' : 'orchestrator') : '';
      recordTurn(stepInfo, mu, md.contextWindowMetadata || null, stepRole, seq++);
    }

    // Source C: router /__agava_hub__/usage?conversationId=... (exact HTTP/SSE usage for both custom & native)
    if (Array.isArray(routerUsageModels) && routerUsageModels.length > 0) {
      for (var r = 0; r < routerUsageModels.length; r++) {
        var rm = routerUsageModels[r];
        if (!rm || !rm.key) continue;
        var normRmKey = canonicalMergeKey(rm.key, rm.label);
        var existingKey = null;
        for (var ek = 0; ek < order.length; ek++) {
          if (canonicalMergeKey(order[ek], byKey[order[ek]].label) === normRmKey) {
            existingKey = order[ek];
            break;
          }
        }
        if (existingKey) {
          var ex = byKey[existingKey];
          // Prefer whichever source observed higher cumulative tokens (never double-count).
          if (safeNum(rm.totalTokens) > ex.totalTokens) {
            ex.inputTokens = safeNum(rm.inputTokens);
            ex.outputTokens = safeNum(rm.outputTokens);
            ex.cachedTokens = safeNum(rm.cachedTokens);
            ex.totalTokens = safeNum(rm.totalTokens);
          } else if (safeNum(rm.cachedTokens) > ex.cachedTokens) {
            ex.cachedTokens = safeNum(rm.cachedTokens);
          }
          if (safeNum(rm.lastContextUsed) > ex.lastContextUsed) ex.lastContextUsed = safeNum(rm.lastContextUsed);
          var rmIsCustom = isCustomModelRec({ key: rm.key, source: rm.source, isCustom: rm.isCustom });
          if (rmIsCustom) ex.isCustom = true;
          var rmWin = safeNum(rm.contextWindow || rm.maxTokens);
          if (rmWin > 0) {
            if (rm.hasRealWindow === true) { ex.maxTokens = rmWin; ex.hasRealContextLimit = true; }
            else if (rmIsCustom || !ex.hasRealContextLimit || rmWin >= ex.maxTokens) ex.maxTokens = rmWin;
          }
          if (rm.role === 'orchestrator' || rm.role === 'executor') {
            ex.role = rm.role;
          } else if (rm.role && !ex.role) {
            ex.role = rm.role;
          }
          if (rm.label && (ex.label === 'Model' || ex.label === 'Модель')) ex.label = rm.label;
        } else {
          var rRec = ensureModelRecord(byKey, order, {
            key: rm.key,
            label: rm.label || formatDisplayName(rm.modelId || rm.key),
            isGemini: Boolean(rm.isGemini),
            maxTokens: safeNum(rm.contextWindow || rm.maxTokens),
            isCustom: isCustomModelRec({ key: rm.key, source: rm.source }),
            hasRealContextLimit: rm.hasRealWindow === true,
          }, rm.role || '');
          rRec.inputTokens = safeNum(rm.inputTokens);
          rRec.outputTokens = safeNum(rm.outputTokens);
          rRec.cachedTokens = safeNum(rm.cachedTokens);
          rRec.totalTokens = safeNum(rm.totalTokens) || (rRec.inputTokens + rRec.outputTokens);
          rRec.lastContextUsed = safeNum(rm.lastContextUsed) || rRec.inputTokens;
          rRec.turns = safeNum(rm.turns) || 1;
          rRec.lastIndex = seq++;
          if (rRec.isGemini && rRec.totalTokens > 0) totalGeminiTurns += rRec.turns;
          if (!latestModelKey) latestModelKey = rRec.key;
        }
      }
    }

    var models = order
      .map(function (k) { return byKey[k]; })
      .filter(function (m) { return m.totalTokens > 0 || m.lastContextUsed > 0; })
      .sort(function (a, b) { return b.lastIndex - a.lastIndex; });

    // Source D: honest active-window estimate fallback if LS omitted cumulative token usage.
    if (models.length === 0 && summary && safeNum(summary.usedTokens) > 0) {
      var activeId = (hubState && hubState.selectedModelId) ||
        (hubState && hubState.orchestrator && hubState.orchestrator.orchestratorModelId) ||
        '';
      var fallbackLabel = activeId ? formatDisplayName(activeId) : tr('Active model', 'Текущая модель');
      if (hubState && Array.isArray(hubState.customModels) && activeId) {
        for (var fci = 0; fci < hubState.customModels.length; fci++) {
          var fcm = hubState.customModels[fci];
          if (fcm && (fcm.slug === activeId || activeId.indexOf(fcm.slug + '-') === 0 || fcm.id === activeId)) {
            fallbackLabel = fcm.label || fallbackLabel;
            break;
          }
        }
      }
      models.push({
        key: activeId ? ('active:' + activeId) : 'active',
        label: fallbackLabel,
        isGemini: /gemini/i.test(activeId + ' ' + fallbackLabel),
        role: (hubState && hubState.hubMode === 'orchestrator') ? 'orchestrator' : '',
        inputTokens: safeNum(summary.usedTokens),
        outputTokens: 0,
        cachedTokens: 0,
        totalTokens: safeNum(summary.usedTokens),
        lastContextUsed: safeNum(summary.usedTokens),
        turns: 1,
        lastIndex: 0,
        maxTokens: safeNum(summary.maxTokens),
        isCustom: /^(?:bridge-|custom:)/.test(activeId),
        isEstimate: true,
      });
    }

    if (!latestModelKey && models.length > 0) latestModelKey = models[0].key;
    if (hubState && hubState.hubMode === 'orchestrator') isOrchChat = true;

    // Infer O / E roles for records whose trajectory metadata lacked explicit role tags (e.g. native planner).
    var orchCfg = (hubState && hubState.orchestrator) || {};
    if (isOrchChat) {
      var customCms = (hubState && Array.isArray(hubState.customModels)) ? hubState.customModels : EMPTY_ARR;
      var matchRoleForRec = function (m) {
        var candidates = [m.key, m.label];
        for (var ci2 = 0; ci2 < customCms.length; ci2++) {
          var cm2 = customCms[ci2];
          if (!cm2) continue;
          if (normalizeModelMatchName(cm2.label) === normalizeModelMatchName(m.label) ||
              normalizeModelMatchName(cm2.slug) === normalizeModelMatchName(m.key) ||
              String(cm2.id || '') === String(m.key || '').replace(/^custom:/, '')) {
            candidates.push(cm2.slug, cm2.label, 'custom:' + (cm2.slug || cm2.id));
          }
        }
        var refList = function (ref) {
          if (!ref) return [];
          var r = String(ref).replace(/^bridge-/, '');
          var outR = [normalizeModelMatchName(ref), normalizeModelMatchName(r)];
          for (var c3 = 0; c3 < customCms.length; c3++) {
            var cm3 = customCms[c3];
            if (cm3 && (cm3.slug === r || cm3.slug === ref || String(cm3.id) === r)) {
              outR.push(normalizeModelMatchName(cm3.label), normalizeModelMatchName(cm3.slug));
            }
          }
          return outR.filter(Boolean);
        };
        var eNorms = refList(orchCfg.executorModelId);
        var oNorms = refList(orchCfg.orchestratorModelId);
        for (var ci3 = 0; ci3 < candidates.length; ci3++) {
          var cn = normalizeModelMatchName(candidates[ci3]);
          if (!cn) continue;
          for (var ei2 = 0; ei2 < eNorms.length; ei2++) {
            if (eNorms[ei2] && (cn === eNorms[ei2] || cn.indexOf(eNorms[ei2]) !== -1)) return 'executor';
          }
        }
        for (var oi2 = 0; oi2 < oNorms.length; oi2++) {
          if (!oNorms[oi2]) continue;
          for (var ci4 = 0; ci4 < candidates.length; ci4++) {
            var cn2 = normalizeModelMatchName(candidates[ci4]);
            if (cn2 && (cn2 === oNorms[oi2] || cn2.indexOf(oNorms[oi2]) !== -1)) return 'orchestrator';
          }
        }
        return '';
      };
      for (var mi = 0; mi < models.length; mi++) {
        if (!models[mi].role || models[mi].role === 'direct') {
          var inferred = matchRoleForRec(models[mi]);
          if (inferred) models[mi].role = inferred;
        }
      }
    }

    // Reconcile native vs Custom API context windows with real Antigravity window (summary.maxTokens)
    // and provider contextWindow, plus manual Orchestrator/Executor chip limits (128k/256k/512k) ONLY when set.
    var manualGlobalLim = Number(orchCfg.contextWindowLimit) || 0;
    var cmsForWin = (hubState && Array.isArray(hubState.customModels)) ? hubState.customModels : (Array.isArray(customModels) ? customModels : EMPTY_ARR);
    var nativeRows = models.filter(function (mm) { return !isCustomModelRec(mm); });
    for (var mci = 0; mci < models.length; mci++) {
      var mItem = models[mci];
      var manLim = isOrchChat
        ? (mItem.role === 'orchestrator' ? (Number(orchCfg.orchestratorContextLimit) || manualGlobalLim || 0)
          : (mItem.role === 'executor' ? (Number(orchCfg.executorContextLimit) || manualGlobalLim || 0) : 0))
        : 0;
      if (isCustomModelRec(mItem)) {
        mItem.isCustom = true;
        if (!(mItem.maxTokens > 0)) {
          for (var cmIdx = 0; cmIdx < cmsForWin.length; cmIdx++) {
            var cmx = cmsForWin[cmIdx];
            if (!cmx) continue;
            if (String(mItem.label) === String(cmx.label) || String(mItem.key).indexOf(String(cmx.slug || cmx.id || '___')) !== -1) {
              mItem.maxTokens = Number(cmx.contextWindow) || 0;
              break;
            }
          }
        }
        if (manLim >= 4096) mItem.maxTokens = mItem.maxTokens > 0 ? Math.min(mItem.maxTokens, manLim) : manLim;
        continue;
      }
      var sumMax = summary && safeNum(summary.maxTokens);
      if (sumMax >= 4096) {
        if (!isOrchChat || mItem.key === latestModelKey || nativeRows.length === 1 || mItem.hasRealContextLimit !== true) {
          mItem.maxTokens = sumMax;
          mItem.hasRealContextLimit = true;
        }
      } else {
        var catNm = null;
        var nativeListAll = (hubState && Array.isArray(hubState.nativeCatalogModels)) ? hubState.nativeCatalogModels : EMPTY_ARR;
        for (var niW = 0; niW < nativeListAll.length; niW++) {
          var nmx = nativeListAll[niW];
          if (nmx && (nmx.id === mItem.key || nmx.id === String(mItem.key).replace(/^native:/, '') ||
              normalizeModelMatchName(nmx.label) === normalizeModelMatchName(mItem.label))) { catNm = nmx; break; }
        }
        if (catNm) {
          var cwFallback = lookupCatalogWindow(catNm.id, hubState);
          if (cwFallback > mItem.maxTokens) mItem.maxTokens = cwFallback;
        }
      }
      if (manLim >= 4096) mItem.maxTokens = mItem.maxTokens > 0 ? Math.min(mItem.maxTokens, manLim) : manLim;
    }

    // Role-attributed last-context for the two role bars: NEVER borrow the other role's last step.
    var pickRoleBar = function (roleKey, fallbackObj) {
      var best = null;
      for (var bi2 = 0; bi2 < models.length; bi2++) {
        var mRec = models[bi2];
        if (mRec.role !== roleKey || mRec.lastContextUsed <= 0) continue;
        if (!best || mRec.lastIndex >= best.lastIndex) best = mRec;
      }
      if (best) {
        var limMax = Number(best.maxTokens) || 0;
        var manualLim = roleKey === 'orchestrator' ? (Number(orchCfg.orchestratorContextLimit) || Number(orchCfg.contextWindowLimit) || 0) : (Number(orchCfg.executorContextLimit) || Number(orchCfg.contextWindowLimit) || 0);
        if (manualLim >= 4096) limMax = manualLim;
        return { usedTokens: best.lastContextUsed, label: best.label, maxTokens: limMax };
      }
      if (fallbackObj && fallbackObj.usedTokens > 0) {
        var fMan = roleKey === 'orchestrator' ? (Number(orchCfg.orchestratorContextLimit) || Number(orchCfg.contextWindowLimit) || 0) : (Number(orchCfg.executorContextLimit) || Number(orchCfg.contextWindowLimit) || 0);
        return {
          usedTokens: fallbackObj.usedTokens,
          label: fallbackObj.label || (roleKey === 'orchestrator' ? formatDisplayName(orchCfg.orchestratorModelId || 'gemini-4-neon') : formatDisplayName(orchCfg.executorModelId || '')),
          maxTokens: fMan >= 4096 ? fMan : (Number(fallbackObj.maxTokens) || 0),
        };
      }
      return null;
    };
    lastOrchContext = pickRoleBar('orchestrator', lastOrchContext);
    lastExecContext = pickRoleBar('executor', lastExecContext);

    return {
      models: models,
      latestModelKey: latestModelKey,
      totalGeminiTurns: totalGeminiTurns,
      isOrchestratorChat: isOrchChat,
      orchestratorContext: lastOrchContext,
      executorContext: lastExecContext,
      planExecCfg: lastPlanExecCfg,
    };
  }

  function createErrorBoundary(ReactLib) {
    if (!ReactLib || typeof ReactLib.Component !== 'function') return null;
    function AgavaContextErrorBoundary(props) {
      if (!(this instanceof AgavaContextErrorBoundary)) return props ? props.children : null;
      this.props = props || {};
      this.state = { hasError: false };
    }
    AgavaContextErrorBoundary.prototype = Object.create(ReactLib.Component.prototype);
    AgavaContextErrorBoundary.prototype.constructor = AgavaContextErrorBoundary;
    if (!AgavaContextErrorBoundary.prototype.isReactComponent) {
      AgavaContextErrorBoundary.prototype.isReactComponent = {};
    }
    AgavaContextErrorBoundary.getDerivedStateFromError = function () {
      return { hasError: true };
    };
    AgavaContextErrorBoundary.prototype.componentDidCatch = function (err) {
      safeCall(function () {
        if (typeof console !== 'undefined' && typeof console.error === 'function') {
          console.error('[AGAVA Context Fallback]', err);
        }
      });
    };
    AgavaContextErrorBoundary.prototype.render = function () {
      if (this.state && this.state.hasError) {
        return typeof this.props.renderFallback === 'function' ? safeCall(this.props.renderFallback, null) : null;
      }
      return this.props.children;
    };
    return AgavaContextErrorBoundary;
  }

  var ContextErrorBoundary = null;
  function getErrorBoundary() {
    if (!ContextErrorBoundary) ContextErrorBoundary = createErrorBoundary(D.I);
    return ContextErrorBoundary;
  }

  function RoleBar(props) {
    var ReactLib = D.I;
    var used = Math.max(0, Number(props.used) || 0);
    var max = Math.max(0, Number(props.max) || 0);
    var pct = max > 0 ? Math.min(100, Math.round((used / max) * 100)) : 0;
    var barClass = pct >= 80 ? 'h-full bg-warning' : 'h-full bg-foreground/70';

    return ReactLib.createElement('div', {
      'data-testid': props.testId,
      className: 'flex flex-col gap-1'
    },
      ReactLib.createElement('div', { className: 'flex items-center justify-between gap-2 text-xs' },
        ReactLib.createElement('span', { className: 'font-medium text-foreground truncate min-w-0' }, props.roleLabel + (props.modelName ? ' · ' + props.modelName : '')),
        ReactLib.createElement('span', { className: 'tabular-nums text-muted-foreground shrink-0' }, max > 0 ? (pct + '%') : '—')
      ),
      ReactLib.createElement('div', {
        className: 'flex h-1.5 w-full overflow-hidden rounded-full bg-muted',
        role: 'img',
        'aria-label': props.roleLabel + ' ' + pct + '%'
      },
        ReactLib.createElement('div', { className: barClass, style: { width: pct + '%' } })
      ),
      ReactLib.createElement('div', { className: 'flex items-center justify-between text-[11px] text-muted-foreground tabular-nums' },
        ReactLib.createElement('span', null, fmtTokens(used) + ' / ' + (max > 0 ? fmtTokens(max) : '—')),
        max > 0 ? ReactLib.createElement('span', null, tr('Free: ', 'Свободно: ') + fmtTokens(Math.max(0, max - used))) : null
      )
    );
  }

  function DualContextPanel(props) {
    var ReactLib = D.I;
    var summary = props.summary || {};
    var analysis = props.analysis;
    var hubState = props.hubState;
    var orch = (hubState && hubState.orchestrator) || {};
    var hub = getHub();

    var resolveRoleName = function (role, ctxObj) {
      var ref = role === 'orchestrator' ? (orch.orchestratorModelId || 'gemini-4-neon') : (orch.executorModelId || '');
      var cms = (hubState && Array.isArray(hubState.customModels)) ? hubState.customModels : EMPTY_ARR;
      if (ref) {
        var cleanRef = String(ref).replace(/^models\//, '');
        for (var ci = 0; ci < cms.length; ci++) {
          var cm = cms[ci];
          if (!cm) continue;
          var slug = cm.slug || (cm.id ? 'bridge-' + cm.id : '');
          if (cleanRef === cm.id || cleanRef === slug || (slug && cleanRef.indexOf(slug + '-') === 0)) {
            return formatCustomLabelWithHub(cm, (ctxObj && ctxObj.label) || cm.label);
          }
        }
      }
      if (ctxObj && ctxObj.label) return ctxObj.label;
      if (hub && typeof hub.resolveModelLabel === 'function' && ref) {
        return hub.resolveModelLabel(ref, props.modelOptions, cms);
      }
      return ref ? formatDisplayName(ref) : tr('Auto', 'Авто');
    };

    var findRoleCustomMax = function (role) {
      var ref = role === 'orchestrator' ? (orch.orchestratorModelId || '') : (orch.executorModelId || '');
      if (!ref) return 0;
      var cleanRef = String(ref).replace(/^models\//, '');
      var cms = (hubState && Array.isArray(hubState.customModels)) ? hubState.customModels : EMPTY_ARR;
      for (var ci = 0; ci < cms.length; ci++) {
        var cm = cms[ci];
        if (!cm) continue;
        var slug = cm.slug || (cm.id ? 'bridge-' + cm.id : '');
        if (cleanRef === cm.id || cleanRef === slug || (slug && cleanRef.indexOf(slug + '-') === 0)) {
          return Number(cm.contextWindow) || 0;
        }
      }
      return 0;
    };

    var manO = Number(orch.orchestratorContextLimit || orch.contextWindowLimit) || 0;
    var manE = Number(orch.executorContextLimit || orch.contextWindowLimit) || 0;
    var rawO = findRoleCustomMax('orchestrator') || (analysis.orchestratorContext && analysis.orchestratorContext.maxTokens) || (hubState && Number(hubState.orchestratorModelMaxWindow)) || (hubState && Number(hubState.effectiveOrchestratorRoleWindow)) || Number(summary.maxTokens) || 0;
    var rawE = findRoleCustomMax('executor') || (analysis.executorContext && analysis.executorContext.maxTokens) || (hubState && Number(hubState.executorModelMaxWindow)) || (hubState && Number(hubState.effectiveExecutorRoleWindow)) || Number(summary.maxTokens) || 0;
    var orchMax = manO >= 4096 ? (rawO > 0 ? Math.min(rawO, manO) : manO) : rawO;
    var execMax = manE >= 4096 ? (rawE > 0 ? Math.min(rawE, manE) : manE) : rawE;
    var orchUsed = analysis.orchestratorContext ? analysis.orchestratorContext.usedTokens : (analysis.executorContext ? 0 : (Number(summary.usedTokens) || 0));
    var execUsed = analysis.executorContext ? analysis.executorContext.usedTokens : 0;

    return ReactLib.createElement('div', {
      className: 'flex flex-col gap-2.5 p-3 text-sm',
      'data-testid': 'context-usage-panel'
    },
      ReactLib.createElement('div', { className: 'font-medium text-muted-foreground' }, tr('Context Window', 'Окно контекста')),
      ReactLib.createElement(RoleBar, {
        testId: 'agava-context-orchestrator-bar',
        roleLabel: 'Orchestrator',
        modelName: resolveRoleName('orchestrator', analysis.orchestratorContext),
        used: orchUsed,
        max: orchMax,
      }),
      ReactLib.createElement(RoleBar, {
        testId: 'agava-context-executor-bar',
        roleLabel: 'Executor',
        modelName: resolveRoleName('executor', analysis.executorContext),
        used: execUsed,
        max: execMax,
      }),
      summary.compactedSinceLastCall ? ReactLib.createElement('p', { className: 'text-xs text-muted-foreground' }, tr('Context compacted since last call.', 'Контекст сжат с последнего шага.')) : null
    );
  }

  function ChatModelUsageSection(props) {
    var ReactLib = D.I;
    var models = props.models || EMPTY_ARR;
    var expandedState = ReactLib.useState(false);
    var expanded = expandedState[0];
    var setExpanded = expandedState[1];

    if (!models.length) return null;
    var collapseNeeded = models.length > 4;
    var visible = (collapseNeeded && !expanded) ? models.slice(0, 4) : models;

    var rows = visible.map(function (m) {
      var roleTag = m.role === 'orchestrator' ? 'O' : (m.role === 'executor' ? 'E' : '');
      var ctxStr = (m.lastContextUsed > 0 && m.maxTokens > 0)
        ? (fmtTokens(m.lastContextUsed) + ' / ' + fmtTokens(m.maxTokens))
        : (m.lastContextUsed > 0 ? fmtTokens(m.lastContextUsed) : '');
      var totalStr = '';
      if (m.isEstimate) {
        totalStr = tr('~' + fmtTokens(m.totalTokens) + ' (window est.)', '~' + fmtTokens(m.totalTokens) + ' (оценка по окну)');
      } else {
        totalStr = fmtTokens(m.totalTokens) + ' (' + fmtTokens(m.inputTokens) + ' / ' + fmtTokens(m.outputTokens) + ')' +
          (m.cachedTokens > 0 ? (' · ' + tr('cache ', 'кэш ') + fmtTokens(m.cachedTokens)) : '');
      }
      return ReactLib.createElement('div', {
        key: 'mu-' + m.key,
        'data-testid': 'agava-chat-model-usage-row',
        className: 'flex flex-col gap-0.5 py-1 border-b border-border/40 last:border-b-0'
      },
        ReactLib.createElement('div', { className: 'flex items-center justify-between gap-2 text-xs' },
          ReactLib.createElement('span', { className: 'flex items-center gap-1.5 text-foreground truncate min-w-0 font-medium' },
            roleTag ? ReactLib.createElement('span', {
              className: 'inline-flex items-center justify-center px-1 rounded text-[10px] font-semibold bg-secondary text-muted-foreground shrink-0'
            }, roleTag) : null,
            ReactLib.createElement('span', { className: 'truncate min-w-0' }, m.label)
          ),
          ctxStr ? ReactLib.createElement('span', { className: 'tabular-nums text-[11px] text-muted-foreground shrink-0' }, ctxStr) : null
        ),
        ReactLib.createElement('div', { className: 'flex items-center justify-between gap-2 text-[11px] text-muted-foreground tabular-nums' },
          ReactLib.createElement('span', null, tr('Chat total', 'Всего за чат')),
          ReactLib.createElement('span', { className: 'shrink-0' }, totalStr)
        )
      );
    });

    return ReactLib.createElement('div', {
      'data-testid': 'agava-chat-model-usage',
      className: 'border-t border-border px-3 py-2 flex flex-col gap-1'
    },
      ReactLib.createElement('div', { className: 'flex items-center justify-between gap-2' },
        ReactLib.createElement('span', { className: 'text-xs font-medium text-muted-foreground' }, tr('Models in this chat', 'Модели в этом чате')),
        collapseNeeded ? ReactLib.createElement('button', {
          type: 'button',
          'data-testid': 'agava-chat-model-usage-toggle',
          'aria-expanded': expanded ? 'true' : 'false',
          className: 'text-[11px] text-muted-foreground hover:text-foreground cursor-pointer bg-transparent border-0 p-0',
          onClick: function () { setExpanded(!expanded); }
        }, (expanded ? tr('Hide', 'Свернуть') : tr('All (' + models.length + ')', 'Все (' + models.length + ')')) + (expanded ? ' ▴' : ' ▾')) : null
      ),
      ReactLib.createElement('div', { className: 'flex flex-col' }, rows)
    );
  }

  function shouldHideClaudeQuota() {
    var st = getHubState();
    if (!st) return false;
    return st.hideClaudeQuota === true || (st.uiSettings && st.uiSettings.hideClaudeQuota === true);
  }

  function shouldShowChatGoogleLimits() {
    var st = getHubState();
    if (!st) return true;
    if (st.showChatGoogleLimits === false) return false;
    if (st.uiSettings && st.uiSettings.showChatGoogleLimits === false) return false;
    return true;
  }

  function shouldShowGeminiWebUsage() {
    var st = getHubState();
    if (!st) return false;
    if (st.geminiWebEnabled !== true) return false;
    if (st.showGeminiWebUsage === false) return false;
    if (st.uiSettings && st.uiSettings.showGeminiWebUsage === false) return false;
    return true;
  }

  function formatRelativeCheckedTime(checkedAt, nowMs) {
    var ts = Number(checkedAt) || 0;
    if (!(ts > 0)) return tr('Not checked', 'Не проверялось');
    var now = Number(nowMs) || Date.now();
    var diffSec = Math.max(0, Math.floor((now - ts) / 1000));
    if (diffSec < 45) return tr('just now', 'только что');
    var mins = Math.floor(diffSec / 60);
    if (mins < 60) return tr('Updated ' + mins + 'm ago', 'Обновлено ' + mins + ' мин назад');
    var hrs = Math.floor(mins / 60);
    if (hrs < 24) return tr('Updated ' + hrs + 'h ago', 'Обновлено ' + hrs + ' ч назад');
    var days = Math.floor(hrs / 24);
    return tr('Updated ' + days + 'd ago', 'Обновлено ' + days + ' дн назад');
  }

  function localizeWebWindowLabel(w) {
    if (!w) return '';
    var id = String(w.kind || w.id || '').toLowerCase();
    var lbl = String(w.label || '').trim();
    if (id === 'weekly' || /weekly|недельн/i.test(lbl)) return tr('Weekly limit', 'Недельный лимит');
    if (id === '5h' || id === 'current' || /5[- ]?h|current|текущ/i.test(lbl)) return tr('5h limit', 'Лимит 5ч');
    return tr('Limit', 'Лимит');
  }

  function parseUsageResetTimeClient(rawText, refNowMs) {
    var text = String(rawText || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
    if (!text) return { resetAt: null, fallbackHHMM: '' };
    var refMs = Number(refNowMs) > 0 ? Number(refNowMs) : Date.now();
    var ref = new Date(refMs);
    var relD = /(\d+)\s*(?:d(?:ays?)?|д(?:н(?:ей|я|\.)?|ней)?)(?=\s|$|[.,])/i.exec(text);
    var relH = /(\d+)\s*(?:h(?:ours?|rs?)?|ч(?:ас(?:а|ов)?|\.)?)(?=\s|$|[.,])/i.exec(text);
    var relM = /(\d+)\s*(?:m(?:in(?:utes?|s)?)?|мин(?:ут[ыа]?|\.)?)(?=\s|$|[.,])/i.exec(text);
    if ((/(?:\bin\b|через)/i.test(text)) && (relD || relH || relM)) {
      var delta = (((relD ? Number(relD[1]) : 0) * 24 + (relH ? Number(relH[1]) : 0)) * 60 + (relM ? Number(relM[1]) : 0)) * 60000;
      if (delta > 0) return { resetAt: refMs + delta, fallbackHHMM: '' };
    }
    var months = {
      янв: 0, фев: 1, мар: 2, апр: 3, май: 4, мая: 4, маю: 4, мае: 4, июн: 5, июл: 6, авг: 7, сен: 8, окт: 9, ноя: 10, дек: 11,
      jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11,
    };
    var findM = function (s) {
      var c = String(s || '').toLowerCase().replace(/\.$/, '').trim();
      for (var k in months) { if (Object.prototype.hasOwnProperty.call(months, k) && (c === k || c.indexOf(k) === 0)) return months[k]; }
      return -1;
    };
    var parseClock = function (hh, mm, ap) {
      var h = Number(hh); var m = Number(mm);
      if (!isFinite(h) || !isFinite(m) || m < 0 || m > 59) return null;
      var a = String(ap || '').toLowerCase().replace(/\./g, '').trim();
      if (a === 'pm' && h < 12) h += 12; else if (a === 'am' && h === 12) h = 0;
      if (h < 0 || h > 23) return null;
      return { h: h, m: m, fmt: (h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m };
    };
    var ruDt = /(\d{1,2})\s+([а-яё]+\.?)(?:\s+(\d{4}))?\s+(?:в\s+)?(\d{1,2}):(\d{2})(?:\s*(am|pm))?/i.exec(text);
    if (ruDt) {
      var rm = findM(ruDt[2]); var rCl = parseClock(ruDt[4], ruDt[5], ruDt[6]);
      if (rm >= 0 && rCl) {
        var rDt = new Date(ruDt[3] ? Number(ruDt[3]) : ref.getFullYear(), rm, Number(ruDt[1]), rCl.h, rCl.m, 0, 0);
        if (!ruDt[3] && rDt.getTime() < refMs - 12 * 3600000) rDt = new Date(ref.getFullYear() + 1, rm, Number(ruDt[1]), rCl.h, rCl.m, 0, 0);
        return { resetAt: rDt.getTime(), fallbackHHMM: rCl.fmt };
      }
    }
    var enDt = /([a-z]{3,9}\.?)\s+(\d{1,2})(?:,?\s+(\d{4}))?(?:,|\s+at)?\s+(\d{1,2}):(\d{2})\s*(am|pm)?/i.exec(text);
    if (enDt) {
      var em = findM(enDt[1]); var eCl = parseClock(enDt[4], enDt[5], enDt[6]);
      if (em >= 0 && eCl) {
        var eDt = new Date(enDt[3] ? Number(enDt[3]) : ref.getFullYear(), em, Number(enDt[2]), eCl.h, eCl.m, 0, 0);
        if (!enDt[3] && eDt.getTime() < refMs - 12 * 3600000) eDt = new Date(ref.getFullYear() + 1, em, Number(enDt[2]), eCl.h, eCl.m, 0, 0);
        return { resetAt: eDt.getTime(), fallbackHHMM: eCl.fmt };
      }
    }
    var tm = /(\d{1,2}):(\d{2})\s*(am|pm)?/i.exec(text);
    if (tm) {
      var tCl = parseClock(tm[1], tm[2], tm[3]);
      if (tCl) {
        var tDt = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate(), tCl.h, tCl.m, 0, 0);
        if (tDt.getTime() <= refMs) tDt.setDate(tDt.getDate() + 1);
        return { resetAt: tDt.getTime(), fallbackHHMM: tCl.fmt };
      }
    }
    return { resetAt: null, fallbackHHMM: '' };
  }

  function formatLocalizedResetSubtext(w, checkedAt, nowMs) {
    if (!w) return '';
    var now = Number(nowMs) > 0 ? Number(nowMs) : Date.now();
    var resetAt = Number(w.resetAt) > 0 ? Number(w.resetAt) : null;
    var fallbackHHMM = (typeof w.fallbackHHMM === 'string' && /^\d{2}:\d{2}$/.test(w.fallbackHHMM)) ? w.fallbackHHMM : '';
    if (!resetAt && w.resetText) {
      var parsed = parseUsageResetTimeClient(w.resetText, Number(checkedAt) > 0 ? Number(checkedAt) : now);
      resetAt = parsed.resetAt;
      if (!fallbackHHMM) fallbackHHMM = parsed.fallbackHHMM;
    }
    if (resetAt !== null && isFinite(resetAt)) {
      var diffMs = resetAt - now;
      if (diffMs <= 0) return tr('Reset due — click ↻', 'Лимит сброшен — нажмите ↻');
      var totalMins = Math.max(1, Math.ceil(diffMs / 60000));
      var days = Math.floor(totalMins / 1440);
      var hrs = Math.floor((totalMins % 1440) / 60);
      var mins = totalMins % 60;
      if (days > 0) return tr('Resets in ' + days + 'd ' + hrs + 'h', 'Сброс через ' + days + 'д ' + hrs + 'ч');
      if (hrs > 0) return tr('Resets in ' + hrs + 'h ' + mins + 'm', 'Сброс через ' + hrs + 'ч ' + mins + 'м');
      return tr('Resets in ' + mins + 'm', 'Сброс через ' + mins + 'м');
    }
    if (fallbackHHMM) return tr('Resets at ' + fallbackHHMM, 'Сброс в ' + fallbackHHMM);
    return '';
  }

  function QuotaProgressRing(props) {
    var ReactLib = D.I;
    var leftPct = Math.max(0, Math.min(100, Number(props.leftPct) || 0));
    var frac = leftPct / 100;
    var circ = 2 * Math.PI * 13;
    var offset = circ - frac * circ;
    var strokeColor = frac < 0.1 ? '#ef4444' : (frac < 0.25 ? '#eab308' : '#22c55e');
    var strokeClass = frac < 0.1
      ? 'stroke-red-500 dark:stroke-red-600'
      : (frac < 0.25 ? 'stroke-yellow-500 dark:stroke-yellow-600' : 'stroke-green-500 dark:stroke-green-600');
    return ReactLib.createElement('div', {
      'data-testid': 'agava-gweb-quota-ring',
      className: 'relative rounded-full bg-muted/20 dark:bg-muted/10 flex items-center justify-center flex-shrink-0 w-4 h-4',
      style: { width: '16px', height: '16px', position: 'relative', flexShrink: 0 },
    },
      ReactLib.createElement('svg', {
        'aria-hidden': 'true',
        viewBox: '0 0 32 32',
        shapeRendering: 'geometricPrecision',
        className: 'w-full h-full transform -rotate-90',
        style: { width: '16px', height: '16px', transform: 'rotate(-90deg)', display: 'block' },
      },
        ReactLib.createElement('circle', {
          cx: '16', cy: '16', r: '13', fill: 'transparent',
          stroke: 'currentColor', strokeOpacity: '0.4',
          className: 'text-muted-foreground', strokeWidth: '3',
        }),
        ReactLib.createElement('circle', {
          'data-testid': 'quota-progress-circle',
          cx: '16', cy: '16', r: '13', fill: 'transparent',
          className: strokeClass, stroke: strokeColor,
          strokeWidth: '4', strokeDasharray: String(circ), strokeDashoffset: String(offset),
          strokeLinecap: 'butt',
        })
      )
    );
  }

  function GeminiWebUsageSection() {
    var ReactLib = D.I;
    var h = getHub();
    if (h && typeof h.subscribe === 'function' && ReactLib && typeof ReactLib.useSyncExternalStore === 'function') {
      safeCall(function () { ReactLib.useSyncExternalStore(h.subscribe, h.getSnapshot, h.getSnapshot); }, null);
    }
    var loadingState = ReactLib.useState(false);
    var loading = loadingState[0];
    var setLoading = loadingState[1];
    var localUsageState = ReactLib.useState(null);
    var localUsage = localUsageState[0];
    var setLocalUsage = localUsageState[1];
    var statusErrState = ReactLib.useState('');
    var statusErr = statusErrState[0];
    var setStatusErr = statusErrState[1];

    if (!shouldShowGeminiWebUsage()) return null;

    var st = getHubState() || {};
    var usage = localUsage || st.geminiWebUsage || null;
    var breaker = st.geminiWebSafetyBreaker || null;
    var isPaused = Boolean(breaker && breaker.state === 'PAUSED_SAFETY');
    var rawWindows = (usage && Array.isArray(usage.windows) && usage.windows.length)
      ? usage.windows
      : [
          usage && usage.weekly && Number.isFinite(Number(usage.weekly.leftPct))
            ? { id: 'weekly', kind: 'weekly', label: 'Weekly limit', leftPct: Number(usage.weekly.leftPct), usedPct: Number(usage.weekly.usedPct) || (100 - Number(usage.weekly.leftPct)), resetAt: usage.weekly.resetAt || null, fallbackHHMM: usage.weekly.fallbackHHMM || '', resetText: usage.weekly.resetText || '' }
            : null,
          usage && usage.current && Number.isFinite(Number(usage.current.leftPct))
            ? { id: '5h', kind: '5h', label: '5h limit', leftPct: Number(usage.current.leftPct), usedPct: Number(usage.current.usedPct) || (100 - Number(usage.current.leftPct)), resetAt: usage.current.resetAt || null, fallbackHHMM: usage.current.fallbackHHMM || '', resetText: usage.current.resetText || '' }
            : null,
        ].filter(Boolean);
    var windows = rawWindows.slice().sort(function (a, b) {
      var rank = function (x) {
        var k = String((x && (x.kind || x.id)) || '').toLowerCase();
        var l = String((x && x.label) || '').toLowerCase();
        if (k === 'weekly' || /weekly|недельн/.test(l)) return 0;
        if (k === '5h' || k === 'current' || /5[- ]?h|current|текущ/.test(l)) return 1;
        return 2;
      };
      return rank(a) - rank(b);
    });
    var checkedAt = usage && (usage.checkedAt || usage.fetchedAt) ? Number(usage.checkedAt || usage.fetchedAt) : 0;

    var onRefreshClick = function (e) {
      safeCall(function () { if (e && e.preventDefault) e.preventDefault(); });
      safeCall(function () { if (e && e.stopPropagation) e.stopPropagation(); });
      if (loading || typeof fetch !== 'function') return;
      setLoading(true);
      setStatusErr('');
      Promise.resolve(fetch('/__agava_hub__/gemini-web/usage/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: true }),
      }))
        .then(function (res) { return res && typeof res.json === 'function' ? res.json() : null; })
        .then(function (data) {
          setLoading(false);
          if (!data) { setStatusErr(tr('Could not refresh web limits', 'Не удалось обновить лимиты')); return; }
          if (data.usage && typeof data.usage === 'object') setLocalUsage(data.usage);
          if (data.pausedSafety || data.state === 'paused_safety') {
            setStatusErr(tr('Paused by safety guard', 'Пауза защиты безопасности'));
          } else if (data.state === 'stopped') {
            setStatusErr(tr('Browser is not running', 'Браузер не запущен'));
          } else if (data.state === 'login_required') {
            setStatusErr(tr('Sign in to Google Web first', 'Войдите в Google Web'));
          } else if (data.ok === false && data.error) {
            setStatusErr(String(data.error).slice(0, 90));
          }
          if (h && typeof h._refreshNow === 'function') safeCall(function () { h._refreshNow(); }, null);
        })
        .catch(function () {
          setLoading(false);
          setStatusErr(tr('Refresh failed', 'Ошибка обновления'));
        });
    };

    var refreshSvg = ReactLib.createElement('svg', {
      viewBox: '0 0 24 24',
      width: '12',
      height: '12',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: '2',
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
      style: {
        display: 'block',
        transition: 'transform 0.2s ease',
        animation: loading ? 'spin 0.9s linear infinite' : 'none',
      },
    },
      ReactLib.createElement('path', { d: 'M21 12a9 9 0 1 1-2.64-6.36' }),
      ReactLib.createElement('polyline', { points: '21 3 21 9 15 9' })
    );

    var headerRow = ReactLib.createElement('div', {
      className: 'flex items-center justify-between gap-2 px-2 pb-1',
      style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', padding: '0 8px 4px 8px' },
    },
      ReactLib.createElement('span', {
        className: 'text-xs font-semibold text-foreground shrink-0',
        style: { fontWeight: 600, whiteSpace: 'nowrap' },
      }, 'Google Web'),
      ReactLib.createElement('span', {
        className: 'flex items-center gap-1.5 min-w-0',
        style: { display: 'inline-flex', alignItems: 'center', gap: '6px', minWidth: 0 },
      },
        ReactLib.createElement('span', {
          'data-testid': 'agava-gweb-usage-updated',
          className: 'text-[11px] text-muted-foreground truncate',
          style: { fontSize: '11px', opacity: 0.72, whiteSpace: 'nowrap' },
        }, formatRelativeCheckedTime(checkedAt)),
        ReactLib.createElement('button', {
          type: 'button',
          'data-testid': 'agava-gweb-usage-refresh',
          disabled: loading,
          title: tr('Refresh Google Web limits (manual)', 'Обновить лимиты Google Web (вручную)'),
          'aria-label': tr('Refresh Google Web limits (manual)', 'Обновить лимиты Google Web (вручную)'),
          className: 'inline-flex items-center justify-center rounded border-0 bg-transparent text-muted-foreground hover:text-foreground cursor-pointer p-0.5 shrink-0',
          style: { width: '18px', height: '18px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', cursor: loading ? 'wait' : 'pointer', opacity: loading ? 0.6 : 0.85, background: 'transparent', border: 0, padding: 0 },
          onClick: onRefreshClick,
        }, refreshSvg)
      )
    );

    var bodyNodes = [];
    if (isPaused) {
      bodyNodes.push(ReactLib.createElement('div', {
        key: 'gw-paused',
        'data-testid': 'agava-gweb-usage-paused',
        className: 'px-2 py-1 text-[11px] text-warning',
        style: { padding: '2px 8px', fontSize: '11px', color: '#eab308' },
      }, tr('Paused by safety guard', 'Пауза защиты безопасности')));
    }
    if (windows.length > 0) {
      for (var wi = 0; wi < windows.length; wi++) {
        var w = windows[wi];
        var leftPct = Math.round(Math.max(0, Math.min(100, Number(w.leftPct) || 0)));
        var isLow = leftPct <= 20;
        var leftLabel = tr(leftPct + '% left', 'осталось ' + leftPct + '%');
        var resetSubtext = formatLocalizedResetSubtext(w, checkedAt);
        bodyNodes.push(ReactLib.createElement('div', {
          key: 'gw-win-' + (w.id || wi),
          'data-testid': 'agava-gweb-usage-row',
          'data-window-kind': String(w.kind || w.id || ''),
          className: 'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-2 py-1 rounded-md text-sm',
          style: { display: 'grid', gridTemplateColumns: 'minmax(0,1fr) auto', alignItems: 'center', columnGap: '12px', padding: '4px 8px' },
        },
          ReactLib.createElement('div', { className: 'flex flex-col min-w-0', style: { display: 'flex', flexDirection: 'column', minWidth: 0 } },
            ReactLib.createElement('span', { className: 'truncate text-muted-foreground text-xs', style: { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, localizeWebWindowLabel(w)),
            resetSubtext ? ReactLib.createElement('span', { 'data-testid': 'agava-gweb-usage-reset', className: 'truncate text-[11px] text-muted-foreground/75', style: { fontSize: '11px', opacity: 0.72, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, resetSubtext) : null
          ),
          ReactLib.createElement('span', {
            className: 'flex items-center justify-end gap-1.5 shrink-0',
            style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'flex-end', gap: '6px', flexShrink: 0 },
          },
            ReactLib.createElement('span', {
              className: isLow ? 'font-medium text-warning text-xs tabular-nums' : 'text-muted-foreground text-xs tabular-nums',
              style: { whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' },
            }, leftLabel),
            ReactLib.createElement(QuotaProgressRing, { leftPct: leftPct })
          )
        ));
      }
      if (statusErr && !isPaused) {
        bodyNodes.push(ReactLib.createElement('div', {
          key: 'gw-err-note',
          'data-testid': 'agava-gweb-usage-status',
          className: 'px-2 py-0.5 text-[11px] text-muted-foreground',
          style: { padding: '2px 8px', fontSize: '11px', opacity: 0.78 },
        }, statusErr));
      }
    } else if (statusErr) {
      bodyNodes.push(ReactLib.createElement('div', {
        key: 'gw-err',
        'data-testid': 'agava-gweb-usage-status',
        className: 'px-2 py-1 text-[11px] text-muted-foreground',
        style: { padding: '2px 8px', fontSize: '11px', opacity: 0.8 },
      }, statusErr));
    } else if (!isPaused) {
      bodyNodes.push(ReactLib.createElement('div', {
        key: 'gw-empty',
        'data-testid': 'agava-gweb-usage-empty',
        className: 'px-2 py-1 text-[11px] text-muted-foreground',
        style: { padding: '2px 8px', fontSize: '11px', opacity: 0.75 },
      }, tr('Click ↻ to check web limits', 'Нажмите ↻ для проверки лимитов')));
    }

    return ReactLib.createElement('div', {
      'data-testid': 'agava-gweb-usage-section',
      className: 'border-t border-border/60 mt-1 pt-2 pb-1 flex flex-col gap-0.5',
      style: { borderTop: '1px solid var(--border, rgba(255,255,255,0.08))', marginTop: '4px', paddingTop: '8px', paddingBottom: '4px', display: 'flex', flexDirection: 'column', gap: '2px' },
    }, headerRow, bodyNodes);
  }

  function isClaudeQuotaGroup(g) {
    if (!g || typeof g !== 'object') return false;
    var name = String(g.displayName || '') + ' ' + String(g.groupId || '') + ' ' + String(g.label || '');
    if (/gemini/i.test(name) && !/claude|gpt/i.test(name)) return false;
    if (/claude|gpt|openai|anthropic/i.test(name)) return true;
    if (Array.isArray(g.buckets) && g.buckets.length > 0) {
      var nonClaude = 0;
      for (var i = 0; i < g.buckets.length; i++) {
        var b = g.buckets[i] || {};
        var bh = String(b.displayName || '') + ' ' + String(b.bucketId || '');
        if (!/claude|gpt|openai|anthropic/i.test(bh)) nonClaude++;
      }
      return nonClaude === 0;
    }
    return false;
  }

  function filterQuotaGroups(groups) {
    var h = getHub();
    if (h && typeof h.subscribe === 'function' && D.I && typeof D.I.useSyncExternalStore === 'function') {
      safeCall(function () { D.I.useSyncExternalStore(h.subscribe, h.getSnapshot, h.getSnapshot); }, null);
    }
    if (!Array.isArray(groups)) return groups;
    if (!shouldHideClaudeQuota()) return groups;
    return groups.filter(function (g) { return !isClaudeQuotaGroup(g); });
  }

  // Always-mounted hook inside chat context indicator Z8d: keeps active chatId known to router
  // and continuously syncs Google quota buckets even when the popover is closed.
  function useActiveChatSync(convId, summary) {
    var ReactLib = D.I;
    if (!ReactLib || typeof ReactLib.useEffect !== 'function') return;
    var scopeObj = safeCall(function () {
      return typeof D.normalizeQuotaScope === 'function' ? D.normalizeQuotaScope(undefined) : null;
    }, null);
    var used = safeNum(summary && summary.usedTokens);
    var scopeFn = scopeObj && typeof scopeObj.retrieveUserQuotaSummary === 'function' ? scopeObj.retrieveUserQuotaSummary : null;

    ReactLib.useEffect(function () {
      if (!convId) return undefined;
      lastActiveConversationId = convId;
      if (lastActivePostedChatId !== convId && typeof fetch === 'function') {
        lastActivePostedChatId = convId;
        Promise.resolve(fetch('/__agava_hub__/active-chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ conversationId: convId }),
        })).catch(function () { lastActivePostedChatId = ''; });
      }
      if (typeof scopeFn !== 'function' || typeof fetch !== 'function') return undefined;
      var disposed = false;
      var pull = function (force) {
        var now = Date.now();
        if (!force && lastQuotaFetchByChat[convId] && now - lastQuotaFetchByChat[convId] < 15000) return;
        lastQuotaFetchByChat[convId] = now;
        safeCall(function () {
          return Promise.resolve(scopeFn(false)).then(function (res) {
            if (disposed || !res) return;
            var groups = (res.response && Array.isArray(res.response.groups)) ? res.response.groups
              : (Array.isArray(res.groups) ? res.groups : null);
            if (groups && groups.length) {
              var buckets = extractCompactQuotaBuckets(groups);
              if (!buckets.length) return;
              return Promise.resolve(fetch('/__agava_hub__/chat-quota', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ conversationId: convId, buckets: buckets }),
              })).then(function (r) { return r && r.ok ? r.json() : null; }).then(function (data) {
                if (disposed || !data || !data.googleQuota) return;
                var prev = routerUsageCache[convId] || {};
                routerUsageCache[convId] = {
                  ts: Date.now(),
                  models: prev.models || EMPTY_ARR,
                  googleQuota: data.googleQuota,
                  nativeFamilies: data.nativeFamilies || prev.nativeFamilies || DEFAULT_NATIVE_FAMILIES,
                };
              }).catch(function () {});
            }
            return null;
          }).catch(function () {});
        }, null);
      };
      pull(true);
      var timer = typeof setInterval === 'function' ? setInterval(function () { pull(false); }, 20000) : null;
      if (timer && typeof timer.unref === 'function') timer.unref();
      return function () {
        disposed = true;
        if (timer !== null && typeof clearInterval === 'function') clearInterval(timer);
      };
    }, [convId, used, scopeFn]);
  }

  function formatQuotaPctText(v, showZero) {
    var n = Number(v) || 0;
    if (!(n > 0.00001)) return showZero ? '0%' : '';
    if (n < 0.05) return '0.1%';
    var r = Math.round(n * 10) / 10;
    return String(r) + '%';
  }

  function familyQuotaParts(q, showZero) {
    if (!q || typeof q !== 'object') return [];
    var parts = [];
    var h5 = formatQuotaPctText(q.spent5hPct, showZero === true);
    var wk = formatQuotaPctText(q.spentWeeklyPct, showZero === true);
    if (h5) parts.push(tr('5h: ', '5ч: ') + h5);
    if (wk) parts.push(tr('Weekly: ', 'Неделя: ') + wk);
    return parts;
  }

  function hasAnyQuotaSpend(googleQuota) {
    if (!googleQuota || typeof googleQuota !== 'object') return false;
    return familyQuotaParts(googleQuota.gemini).length > 0 || familyQuotaParts(googleQuota.claude).length > 0;
  }

  function modelsUsedFamily(models, fam) {
    if (!Array.isArray(models)) return false;
    for (var i = 0; i < models.length; i++) {
      var m = models[i];
      if (!m || typeof m !== 'object') continue;
      var key = String(m.key || '');
      if (m.source === 'custom' || key.indexOf('custom:') === 0 || key.indexOf('bridge-') === 0) continue;
      var text = String(m.modelId || '') + ' ' + String(m.label || '') + ' ' + key;
      if (fam === 'gemini' && (m.isGemini === true || /gemini/i.test(text)) && !/claude|gpt/i.test(text)) return true;
      if (fam === 'claude' && /claude|anthropic/i.test(text)) return true;
    }
    return false;
  }

  function ChatQuotaSpendSection(props) {
    var ReactLib = D.I;
    var h = getHub();
    if (h && typeof h.subscribe === 'function' && ReactLib && typeof ReactLib.useSyncExternalStore === 'function') {
      safeCall(function () { ReactLib.useSyncExternalStore(h.subscribe, h.getSnapshot, h.getSnapshot); }, null);
    }
    if (!shouldShowChatGoogleLimits()) return null;
    var p = props || {};
    var gq = p.googleQuota || {};
    var nf = p.nativeFamilies || {};
    var gqGem = gq.gemini || {};
    var gqCl = gq.claude || {};
    var gHasSpend = (Number(gqGem.spent5hPct) || 0) > 0 || (Number(gqGem.spentWeeklyPct) || 0) > 0;
    var cHasSpend = (Number(gqCl.spent5hPct) || 0) > 0 || (Number(gqCl.spentWeeklyPct) || 0) > 0;
    var showGemini = gHasSpend || nf.gemini === true || modelsUsedFamily(p.models, 'gemini');
    var showClaude = !shouldHideClaudeQuota() && (cHasSpend || nf.claude === true || modelsUsedFamily(p.models, 'claude'));
    if (!showGemini && !showClaude) return null;

    var rows = [];
    if (showGemini) {
      var gParts = familyQuotaParts(gqGem, true);
      rows.push(ReactLib.createElement('div', {
        key: 'agava-quota-gemini',
        'data-testid': 'agava-chat-quota-gemini',
        className: 'flex items-center justify-between gap-2 text-[11px]'
      },
        ReactLib.createElement('span', { className: 'text-muted-foreground shrink-0' }, tr('Gemini in this chat', 'Gemini в этом чате')),
        ReactLib.createElement('span', { className: 'text-foreground font-medium tabular-nums shrink-0' }, gParts.join(' · '))
      ));
    }
    if (showClaude) {
      var cParts = familyQuotaParts(gqCl, true);
      rows.push(ReactLib.createElement('div', {
        key: 'agava-quota-claude',
        'data-testid': 'agava-chat-quota-claude',
        className: 'flex items-center justify-between gap-2 text-[11px]'
      },
        ReactLib.createElement('span', { className: 'text-muted-foreground shrink-0' }, tr('Claude in this chat', 'Claude в этом чате')),
        ReactLib.createElement('span', { className: 'text-foreground font-medium tabular-nums shrink-0' }, cParts.join(' · '))
      ));
    }

    return ReactLib.createElement('div', {
      'data-testid': 'agava-chat-quota-spend',
      className: 'border-t border-border/60 px-3 py-2 flex flex-col gap-1'
    },
      ReactLib.createElement('div', { className: 'text-xs font-medium text-muted-foreground pb-0.5' },
        tr('Google limits in this chat', 'Лимиты Google в этом чате')),
      ReactLib.createElement('div', { className: 'flex flex-col gap-0.5' }, rows)
    );
  }

  function readQuotaResetIso(b) {
    if (!b || typeof b !== 'object') return null;
    var raw = b.resetTime !== undefined ? b.resetTime : (b.resetTimeMs !== undefined ? b.resetTimeMs : b.resetTimestamp);
    var ms = NaN;
    if (typeof raw === 'number' && isFinite(raw)) ms = raw < 1e11 ? raw * 1000 : raw;
    else if (raw && typeof raw === 'object' && raw.seconds !== undefined) {
      ms = Number(raw.seconds) * 1000 + Math.round((Number(raw.nanos) || 0) / 1e6);
    } else if (typeof raw === 'string' && raw.trim()) {
      ms = /^\d+(?:\.\d+)?$/.test(raw.trim()) ? Number(raw.trim()) : Date.parse(raw);
      if (ms < 1e11 && /^\d+(?:\.\d+)?$/.test(raw.trim())) ms = ms * 1000;
    }
    if (!isFinite(ms) || ms <= 0) return null;
    try { return new Date(ms).toISOString(); } catch (e) { return null; }
  }

  function extractCompactQuotaBuckets(groups) {
    var out = [];
    if (!Array.isArray(groups)) return out;
    for (var i = 0; i < groups.length; i++) {
      var g = groups[i];
      if (!g || !Array.isArray(g.buckets)) continue;
      var gName = String(g.displayName || '');
      for (var j = 0; j < g.buckets.length; j++) {
        var b = g.buckets[j];
        if (!b) continue;
        var hint = String(b.displayName || '') + ' ' + String(b.bucketId || '') + ' ' + gName;
        var fam = /claude|gpt|anthropic|openai/i.test(hint) ? 'claude' : (/gemini|google/i.test(hint) ? 'gemini' : '');
        if (!fam) continue;
        var rawW = b.window;
        var w = String(typeof rawW === 'string' ? rawW : ((rawW && (rawW.kind || rawW.type)) || '')).toLowerCase().trim();
        var label = (String(b.displayName || '') + ' ' + String(b.bucketId || '')).toLowerCase();
        var win = '';
        if (w === 'weekly' || w === 'daily' || w === '7d' || /^(?:[2-9]\d|\d{3,})h$/.test(w) || /week|weekly|daily/.test(w) || /week|weekly|daily/.test(label)) {
          win = 'weekly';
        } else if (w === '5h' || /5h|5-hour|5 hour/.test(w) || /5h|5-hour|5 hour/.test(label) || w === 'timed') {
          win = '5h';
        }
        if (!win) continue;
        var frac = (b.remaining && b.remaining.case === 'remainingFraction') ? Number(b.remaining.value)
          : (typeof b.remainingFraction === 'number' ? Number(b.remainingFraction)
            : (b.quotaInfo && typeof b.quotaInfo.remainingFraction === 'number' ? Number(b.quotaInfo.remainingFraction) : NaN));
        if (!isFinite(frac)) continue;
        out.push({
          family: fam,
          window: win,
          bucketKey: String(b.bucketId || b.displayName || win).slice(0, 120),
          remainingPct: Math.round((frac <= 1 ? frac * 100 : frac) * 1000) / 1000,
          resetTime: readQuotaResetIso(b),
          source: 'summary',
        });
      }
    }
    return out;
  }

  function quotaGroupsSignature(buckets) {
    if (!Array.isArray(buckets) || !buckets.length) return '';
    var parts = [];
    for (var i = 0; i < buckets.length; i++) {
      var b = buckets[i];
      if (!b) continue;
      parts.push(b.family + ':' + b.window + '=' + String(b.remainingPct));
    }
    return parts.join('|');
  }

  function useChatUsageData(convId, summary, quotaScope, modelOptions) {
    var ReactLib = D.I;
    var hub = getHub();
    if (hub && typeof hub.subscribe === 'function' && typeof ReactLib.useSyncExternalStore === 'function') {
      ReactLib.useSyncExternalStore(hub.subscribe, hub.getSnapshot, hub.getSnapshot);
    }

    var routerUsageState = ReactLib.useState(function () {
      return (convId && routerUsageCache[convId] && Array.isArray(routerUsageCache[convId].models))
        ? routerUsageCache[convId].models : EMPTY_ARR;
    });
    var routerUsageModels = routerUsageState[0];
    var setRouterUsageModels = routerUsageState[1];

    var quotaSpendState = ReactLib.useState(function () {
      return (convId && routerUsageCache[convId] && routerUsageCache[convId].googleQuota)
        ? routerUsageCache[convId].googleQuota : DEFAULT_GOOGLE_QUOTA;
    });
    var googleQuota = quotaSpendState[0];
    var setGoogleQuota = quotaSpendState[1];

    var nativeFamState = ReactLib.useState(function () {
      return (convId && routerUsageCache[convId] && routerUsageCache[convId].nativeFamilies)
        ? routerUsageCache[convId].nativeFamilies : DEFAULT_NATIVE_FAMILIES;
    });
    var nativeFamilies = nativeFamState[0];
    var setNativeFamilies = nativeFamState[1];

    // Unconditionally call getModelQuota.useQueryState on every render (hook order stability).
    var liveQuotaGroups = safeCall(function () {
      var qa = D.quotaApi && D.quotaApi.endpoints && D.quotaApi.endpoints.getModelQuota;
      if (!qa || typeof qa.useQueryState !== 'function') return null;
      var sc = typeof D.normalizeQuotaScope === 'function' ? D.normalizeQuotaScope(quotaScope) : quotaScope;
      var st = qa.useQueryState(sc);
      return (st && st.data && Array.isArray(st.data.groups)) ? st.data.groups : null;
    }, null);

    if (typeof ReactLib.useEffect === 'function') {
      ReactLib.useEffect(function () {
        if (!convId) {
          setRouterUsageModels(EMPTY_ARR);
          setGoogleQuota(DEFAULT_GOOGLE_QUOTA);
          setNativeFamilies(DEFAULT_NATIVE_FAMILIES);
          return undefined;
        }
        lastActiveConversationId = convId;
        var cached = routerUsageCache[convId];
        setRouterUsageModels(cached && Array.isArray(cached.models) ? cached.models : EMPTY_ARR);
        setGoogleQuota(cached && cached.googleQuota ? cached.googleQuota : DEFAULT_GOOGLE_QUOTA);
        setNativeFamilies(cached && cached.nativeFamilies ? cached.nativeFamilies : DEFAULT_NATIVE_FAMILIES);
        if (typeof fetch === 'function') {
          Promise.resolve(fetch('/__agava_hub__/active-chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ conversationId: convId }),
          })).catch(function () {});
        }
        if (typeof fetch !== 'function') return undefined;
        var cancelled = false;
        var loadUsage = function () {
          return fetch('/__agava_hub__/usage?conversationId=' + encodeURIComponent(convId), { cache: 'no-store' })
            .then(function (res) { return res && res.ok ? res.json() : null; })
            .then(function (data) {
              if (cancelled || !data) return;
              var models = Array.isArray(data.models) ? data.models : (cached && cached.models) || EMPTY_ARR;
              var gq = data.googleQuota && typeof data.googleQuota === 'object' ? data.googleQuota : (cached && cached.googleQuota) || DEFAULT_GOOGLE_QUOTA;
              var nf = data.nativeFamilies && typeof data.nativeFamilies === 'object' ? data.nativeFamilies : (cached && cached.nativeFamilies) || DEFAULT_NATIVE_FAMILIES;
              routerUsageCache[convId] = { ts: Date.now(), models: models, googleQuota: gq, nativeFamilies: nf };
              setRouterUsageModels(models);
              setGoogleQuota(gq);
              setNativeFamilies(nf);
            })
            .catch(function () { /* Router usage endpoint is best-effort enrichment. */ });
        };
        loadUsage();
        var refreshId = typeof setInterval === 'function' ? setInterval(loadUsage, 20000) : null;
        return function () {
          cancelled = true;
          if (refreshId !== null && typeof clearInterval === 'function') clearInterval(refreshId);
        };
      }, [convId]);

      var compactBuckets = extractCompactQuotaBuckets(liveQuotaGroups);
    }

    var convStore = safeCall(function () { return D.getConvStore && convId ? D.getConvStore(convId) : null; }, null);
    var sliceData = EMPTY_SLICE;
    if (convStore && typeof D.useConvSelector === 'function') {
      var selectedSlice = safeCall(function () {
        return D.useConvSelector(convStore, {
          selector: function (st) {
            var ts = st && st.trajectorySlice;
            var gens = (ts && Array.isArray(ts.generatorMetadatasInSlice)) ? ts.generatorMetadatasInSlice : EMPTY_ARR;
            var steps = (ts && Array.isArray(ts.stepsInSlice)) ? ts.stepsInSlice : EMPTY_ARR;
            if (!gens.length && !steps.length) return EMPTY_SLICE;
            return { gens: gens, steps: steps };
          },
          equalityFn: function (a, b) {
            if (a === b) return true;
            if (!a || !b) return false;
            return a.gens.length === b.gens.length &&
              a.steps.length === b.steps.length &&
              a.gens[a.gens.length - 1] === b.gens[b.gens.length - 1] &&
              a.steps[a.steps.length - 1] === b.steps[b.steps.length - 1];
          },
        });
      }, null);
      if (selectedSlice && typeof selectedSlice === 'object') sliceData = selectedSlice;
    }

    // Do NOT call D.useModelSelector() here: Z8d mounts outside ModelSelectorProvider.
    var safeModelOptions = Array.isArray(modelOptions) ? modelOptions : EMPTY_ARR;
    var hubState = getHubState();
    var customModels = (hubState && Array.isArray(hubState.customModels)) ? hubState.customModels : EMPTY_ARR;

    var analysis = analyzeTrajectory(
      { trajectorySlice: { generatorMetadatasInSlice: sliceData.gens, stepsInSlice: sliceData.steps } },
      safeModelOptions,
      customModels,
      hubState,
      routerUsageModels,
      summary
    );

    var isOrchMode = analysis.isOrchestratorChat || Boolean(hubState && hubState.hubMode === 'orchestrator');
    var detectedGemini = modelsUsedFamily(analysis.models, 'gemini') || Boolean(nativeFamilies && nativeFamilies.gemini);
    var detectedClaude = modelsUsedFamily(analysis.models, 'claude') || Boolean(nativeFamilies && nativeFamilies.claude);
    var compactBuckets2 = extractCompactQuotaBuckets(liveQuotaGroups);
    var latestNativeRec = null;
    for (var lni = 0; lni < analysis.models.length; lni++) {
      if (!isCustomModelRec(analysis.models[lni])) {
        if (!latestNativeRec || (analysis.models[lni].lastIndex || 0) >= (latestNativeRec.lastIndex || 0)) latestNativeRec = analysis.models[lni];
      }
    }
    var nativeCwSync = (!isOrchMode && latestNativeRec && summary && safeNum(summary.maxTokens) >= 4096) ? safeNum(summary.maxTokens) : 0;
    var famSig = (detectedGemini ? 'G1' : 'G0') + (detectedClaude ? 'C1' : 'C0');
    var sig = quotaGroupsSignature(compactBuckets2) + '#' + famSig + ':cw' + nativeCwSync;
    var lastPostedSigRef = typeof ReactLib.useRef === 'function' ? ReactLib.useRef('') : { current: '' };
    if (typeof ReactLib.useEffect === 'function') {
      ReactLib.useEffect(function () {
        if (!convId || typeof fetch !== 'function') return undefined;
        if ((!compactBuckets2.length && !detectedGemini && !detectedClaude && !nativeCwSync) || lastPostedSigRef.current === sig) return undefined;
        lastPostedSigRef.current = sig;
        var cancelled = false;
        var bodyPayload = {
          conversationId: convId,
          buckets: compactBuckets2,
          nativeFamilies: { gemini: detectedGemini, claude: detectedClaude },
        };
        if (nativeCwSync && latestNativeRec) {
          bodyPayload.nativeContextWindow = { key: latestNativeRec.key, label: latestNativeRec.label, contextWindow: nativeCwSync };
        }
        fetch('/__agava_hub__/chat-quota', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(bodyPayload),
        })
          .then(function (res) { return res && res.ok ? res.json() : null; })
          .then(function (data) {
            if (cancelled || !data || !data.googleQuota) return;
            var prevCached = routerUsageCache[convId] || {};
            var nf = data.nativeFamilies && typeof data.nativeFamilies === 'object' ? data.nativeFamilies : nativeFamilies;
            routerUsageCache[convId] = { ts: Date.now(), models: prevCached.models || EMPTY_ARR, googleQuota: data.googleQuota, nativeFamilies: nf };
            setGoogleQuota(data.googleQuota);
            setNativeFamilies(nf);
          })
          .catch(function () { lastPostedSigRef.current = ''; });
        return function () { cancelled = true; };
      }, [convId, sig]);
    }

    return {
      analysis: analysis,
      googleQuota: googleQuota,
      nativeFamilies: nativeFamilies,
      hubState: hubState,
      modelOptions: safeModelOptions,
      isOrchMode: isOrchMode
    };
  }

  function AgavaContextPopoverBody(props) {
    var ReactLib = D.I;
    var convId = props.conversationId || '';
    if (convId) lastActiveConversationId = convId;
    var data = useChatUsageData(convId, props.summary, props.quotaScope, props.modelOptions);
    var analysis = data.analysis;
    var isOrchMode = data.isOrchMode;

    return ReactLib.createElement(ReactLib.Fragment, null,
      isOrchMode
        ? ReactLib.createElement(DualContextPanel, { summary: props.summary, analysis: analysis, hubState: data.hubState, modelOptions: data.modelOptions })
        : ReactLib.createElement(D.summaryComp, { summary: props.summary, percent: props.percent }),
      ReactLib.createElement(ChatModelUsageSection, { models: analysis.models }),
      shouldShowChatGoogleLimits() ? ReactLib.createElement(ChatQuotaSpendSection, { googleQuota: data.googleQuota, models: analysis.models, nativeFamilies: data.nativeFamilies }) : null,
      props.showQuota ? ReactLib.createElement(D.quotaComp, { quotaScope: props.quotaScope }) : null,
      props.showQuota ? ReactLib.createElement(GeminiWebUsageSection, {}) : null
    );
  }

  function renderNativeFallback(props) {
    return safeCall(function () {
      return D.I.createElement(D.I.Fragment, null,
        D.I.createElement(D.summaryComp, { summary: props.summary, percent: props.percent }),
        props.showQuota ? D.I.createElement(D.quotaComp, { quotaScope: props.quotaScope }) : null
      );
    }, null);
  }

  function ExtendedChatSection(props) {
    var ReactLib = D.I;
    var data = props.data;
    var summary = props.summary || {};
    var pct = summary.percent !== undefined ? Number(summary.percent) : (summary.maxTokens > 0 ? Math.round((summary.usedTokens || 0) / summary.maxTokens * 100) : 0);
    return ReactLib.createElement('div', { className: 'flex flex-col' },
      data.isOrchMode
        ? ReactLib.createElement(DualContextPanel, { summary: summary, analysis: data.analysis, hubState: data.hubState, modelOptions: data.modelOptions })
        : ReactLib.createElement('div', { className: 'px-3 pt-1.5 pb-0.5 flex flex-col gap-1' },
            ReactLib.createElement('div', { className: 'flex items-center justify-between text-[11px] text-muted-foreground' },
              ReactLib.createElement('span', null, tr('This chat context', 'Контекст этого чата')),
              ReactLib.createElement('span', { className: 'tabular-nums' }, fmtTokens(summary.usedTokens) + ' / ' + (summary.maxTokens ? fmtTokens(summary.maxTokens) : '—') + (Number.isFinite(pct) ? (' · ' + pct + '%') : ''))
            ),
            ReactLib.createElement('div', { className: 'flex h-1.5 w-full overflow-hidden rounded-full bg-muted' },
              ReactLib.createElement('div', { className: 'h-full bg-foreground/70', style: { width: Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 0)) + '%' } })
            )
          ),
      ReactLib.createElement(ChatModelUsageSection, { models: data.analysis.models }),
      shouldShowChatGoogleLimits() ? ReactLib.createElement(ChatQuotaSpendSection, { googleQuota: data.googleQuota, models: data.analysis.models, nativeFamilies: data.nativeFamilies }) : null,
    );
  }

  function AgavaViewUsageExtended(props) {
    var ReactLib = D.I;
    var convId = lastActiveConversationId || '';
    var summary = {};
    if (typeof D.usageHook === 'function' && convId) {
      summary = safeCall(function () { return D.usageHook(convId); }, null) || {};
    }
    var data = useChatUsageData(convId, summary, undefined, EMPTY_ARR);
    var hideUpg = safeCall(function () { var h = getHub(); return Boolean(h && typeof h.shouldHideUpgrade === 'function' && h.shouldHideUpgrade()); }, false);
    var stockNode = safeCall(function () { return typeof props.renderNative === 'function' ? props.renderNative(hideUpg) : null; }, null);
    var hasExtended = Boolean(convId) && (data.analysis.models.length > 0 || data.isOrchMode || (shouldShowChatGoogleLimits() && hasAnyQuotaSpend(data.googleQuota)));
    return ReactLib.createElement('div', {
      'data-testid': 'agava-view-usage-extended',
      className: 'flex flex-col w-full min-w-0'
    },
      stockNode ? ReactLib.createElement('div', { className: 'agava-stock-usage text-xs' }, stockNode) : null,
      ReactLib.createElement(GeminiWebUsageSection, {}),
      hasExtended ? ReactLib.createElement('div', { className: 'border-t border-border/60 mt-0.5 pt-0.5' },
        ReactLib.createElement('div', { className: 'px-3 pt-1 text-[11px] font-medium text-muted-foreground' }, tr('Current chat', 'Текущий чат')),
        ReactLib.createElement(ExtendedChatSection, { data: data, summary: summary })
      ) : null
    );
  }

  var AgavaContextUsage = {
    filterQuotaGroups: filterQuotaGroups,
    useActiveChatSync: useActiveChatSync,
    _shouldHideClaudeQuota: shouldHideClaudeQuota,
    _shouldShowChatGoogleLimits: shouldShowChatGoogleLimits,
    _shouldShowGeminiWebUsage: shouldShowGeminiWebUsage,
    _formatRelativeCheckedTime: formatRelativeCheckedTime,
    _formatLocalizedResetSubtext: formatLocalizedResetSubtext,
    _GeminiWebUsageSection: GeminiWebUsageSection,
    renderPopoverContent: function (props) {
      if (props && props.conversationId) lastActiveConversationId = props.conversationId;
      var Boundary = getErrorBoundary();
      var body = D.I.createElement(AgavaContextPopoverBody, props);
      if (!Boundary) return body;
      return D.I.createElement(Boundary, {
        renderFallback: function () { return renderNativeFallback(props); },
      }, body);
    },
    renderViewUsageContent: function (props) {
      var Boundary = getErrorBoundary();
      var body = D.I.createElement(AgavaViewUsageExtended, props || {});
      if (!Boundary) return body;
      return D.I.createElement(Boundary, {
        renderFallback: function () { return safeCall(function () { return props && props.renderNative ? props.renderNative() : null; }, null); },
      }, body);
    },
    notifyChatDeleted: function (chatId) {
      try {
        if (!chatId || typeof chatId !== 'string') return;
        if (routerUsageCache[chatId]) delete routerUsageCache[chatId];
        if (lastActiveConversationId === chatId) lastActiveConversationId = '';
        if (typeof fetch === 'function') {
          Promise.resolve(fetch('/__agava_hub__/chat-deleted', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chatId: chatId }),
            keepalive: true,
          })).catch(function () {});
        }
      } catch (e) { /* Never interfere with chat deletion RPC. */ }
    },
    _analyzeTrajectory: analyzeTrajectory,
    _DualContextPanel: DualContextPanel,
    _ChatQuotaSpendSection: ChatQuotaSpendSection,
    _formatQuotaPctText: formatQuotaPctText,
    _extractCompactQuotaBuckets: extractCompactQuotaBuckets,
    _resetQuotaTracker: function () {
      for (var r in routerUsageCache) delete routerUsageCache[r];
    },
  };

  return AgavaContextUsage;
})
