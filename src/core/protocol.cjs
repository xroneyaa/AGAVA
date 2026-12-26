'use strict';

const crypto = require('node:crypto');

const slug = model => `bridge-${model.id}`;
const placeholder = model => `MODEL_PLACEHOLDER_M${model.slot}`;
// Early compaction remains intentionally disabled for a future release. Legacy
// settings are still parsed and round-tripped, but never affect the catalog.
const EARLY_COMPACTION_FEATURE_ENABLED = false;
const THINKING_LEVELS = Object.freeze([
  { thinkingSuffix: 'low', thinkingDisplayName: 'Low', effort: 'low' },
  { thinkingSuffix: 'medium', thinkingDisplayName: 'Medium', effort: 'medium' },
  { thinkingSuffix: 'high', thinkingDisplayName: 'High', effort: 'high' },
  { thinkingSuffix: 'extra-high', thinkingDisplayName: 'Extra High', effort: 'xhigh' },
  { thinkingSuffix: 'max', thinkingDisplayName: 'Max', effort: 'max' },
]);
const LEGACY_THINKING_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh']);
const THINKING_LEVEL_EFFORTS = Object.freeze(THINKING_LEVELS.map(level => level.effort));
const THINKING_LEVELS_SUFFIX_FIRST = [...THINKING_LEVELS].sort((a, b) => b.thinkingSuffix.length - a.thinkingSuffix.length);

function normalizeThinkingLevels(value) {
  if (!Array.isArray(value)) return null;
  const picked = new Set();
  for (const item of value) {
    const effort = normalizeThinkingEffort(item);
    if (THINKING_LEVEL_EFFORTS.includes(effort)) picked.add(effort);
  }
  return THINKING_LEVEL_EFFORTS.filter(effort => picked.has(effort));
}

function activeThinkingLevels(model) {
  if (Array.isArray(model?.thinkingLevels)) {
    const selected = normalizeThinkingLevels(model.thinkingLevels) || [];
    if (selected.length >= 2) {
      return THINKING_LEVELS.filter(level => selected.includes(level.effort));
    }
    if (selected.length === 1) return [];
    const eff = normalizeThinkingEffort(model.reasoningEffort);
    if (eff) {
      const allowed = new Set(['low', 'high', eff]);
      return THINKING_LEVELS.filter(level => allowed.has(level.effort));
    }
    return [];
  }
  if (model?.supportsThinking === true) {
    return THINKING_LEVELS.filter(level => LEGACY_THINKING_EFFORTS.includes(level.effort));
  }
  return [];
}

function thinkingEffortFromModelId(name) {
  if (typeof name !== 'string') return '';
  const normalized = name.replace(/^models\//, '');
  for (const level of THINKING_LEVELS_SUFFIX_FIRST) if (normalized.endsWith(`-${level.thinkingSuffix}`)) return level.effort;
  return '';
}

function baseThinkingModelId(name) {
  if (typeof name !== 'string') return name;
  const normalized = name.replace(/^models\//, '');
  for (const level of THINKING_LEVELS_SUFFIX_FIRST) if (normalized.endsWith(`-${level.thinkingSuffix}`)) return normalized.slice(0, -level.thinkingSuffix.length - 1);
  return normalized;
}

function thinkingVariantId(model, effort) {
  const level = THINKING_LEVELS.find(item => item.effort === normalizeThinkingEffort(effort));
  return level ? `${slug(model)}-${level.thinkingSuffix}` : slug(model);
}

function thinkingEffortForModelId(model, name) {
  const levels = activeThinkingLevels(model);
  if (typeof name !== 'string' || levels.length < 2) return '';
  const normalized = name.replace(/^models\//, '');
  const suffixEffort = thinkingEffortFromModelId(normalized);
  if (suffixEffort && levels.some(level => level.effort === suffixEffort && normalized === `${slug(model)}-${level.thinkingSuffix}`)) return suffixEffort;
  for (const level of levels) {
    const slot = model.thinkingSlots?.[level.effort];
    if (Number.isInteger(slot) && normalized === placeholder({ slot })) return level.effort;
  }
  return '';
}

function matchesModel(model, name) {
  if (typeof name !== 'string') return false;
  const normalized = name.replace(/^models\//, '');
  if ([slug(model), placeholder(model)].includes(normalized)) return true;
  return Boolean(thinkingEffortForModelId(model, normalized));
}

function allocateCatalogSlots(catalog, models) {
  if (!catalog.models || Array.isArray(catalog.models)) throw new Error('Unrecognized Antigravity model catalog.');
  const used = new Set(Object.values(catalog.models).map(m => m.model).filter(value => typeof value === 'string'));
  const MAX_SLOT = 1650;
  const reserve = slot => {
    if (!Number.isInteger(slot) || slot < 400 || slot > MAX_SLOT || used.has(placeholder({ slot }))) return false;
    used.add(placeholder({ slot }));
    return true;
  };
  let nextSlot = 599;
  let overflowSlot = 600;
  const findFreeSlot = () => {
    while (nextSlot >= 400 && used.has(placeholder({ slot: nextSlot }))) nextSlot--;
    if (nextSlot >= 400) {
      const slot = nextSlot--;
      used.add(placeholder({ slot }));
      return slot;
    }
    while (overflowSlot <= MAX_SLOT && used.has(placeholder({ slot: overflowSlot }))) overflowSlot++;
    if (overflowSlot > MAX_SLOT) throw new Error('No unused native custom-model slots remain.');
    const slot = overflowSlot++;
    used.add(placeholder({ slot }));
    return slot;
  };
  // Pass 1: keep stable existing slots first so a reassigned model never steals
  // another model's previously allocated slot.
  const prepared = models.map(model => {
    const levels = activeThinkingLevels(model);
    const slot = reserve(model.slot) ? model.slot : null;
    const thinkingSlots = {};
    for (const level of levels) {
      const existing = model.thinkingSlots?.[level.effort];
      if (reserve(existing)) thinkingSlots[level.effort] = existing;
    }
    return { model, levels, slot, thinkingSlots };
  });
  // Pass 2: assign free slots to any missing or colliding entries.
  return prepared.map(({ model, levels, slot, thinkingSlots }) => {
    const assignedSlot = slot ?? findFreeSlot();
    for (const level of levels) {
      if (thinkingSlots[level.effort] === undefined) thinkingSlots[level.effort] = findFreeSlot();
    }
    return { ...model, slot: assignedSlot, thinkingSlots };
  });
}

function checkpointExperiment(model) {
  const limit = model.contextWindow;
  return { stringValue: JSON.stringify({
    enabled: true,
    strategy: 'CHECKPOINT_STRATEGY_SAME_MODEL',
    checkpoint_model: placeholder(model),
    use_last_planner_model: true,
    is_sync: true,
    max_token_limit: String(limit),
    max_output_tokens: String(Math.min(model.maxOutputTokens, 32768, Math.floor(limit / 4))),
    token_threshold: String(Math.min(50000, Math.floor(limit / 5))),
    max_overhead_ratio: '0.15',
    max_user_requests: 10,
    include_last_user_message: true,
    include_running_task_snapshots: true,
    include_subagent_snapshots: true,
    include_artifact_snapshots: true,
    use_model_reported_token_count: true,
  }) };
}

function catalogModelFlags(m) {
  const rawRoles = Array.isArray(m?.roles) ? m.roles : (Array.isArray(m?.nativeRoles) ? m.nativeRoles : null);
  const hasOrchRole = rawRoles ? rawRoles.includes('orchestrator') : true;
  const hasExecRole = rawRoles ? (rawRoles.includes('executor') || rawRoles.includes('chat')) : true;
  const enabledInSelector = m?.enabledInSelector !== false;
  const allowAsOrchestrator = m?.allowAsOrchestrator !== undefined ? m.allowAsOrchestrator === true : hasOrchRole;
  const allowAsExecutor = m?.allowAsExecutor !== undefined ? m.allowAsExecutor === true : hasExecRole;
  return {
    enabledInSelector,
    allowAsOrchestrator,
    allowAsExecutor,
    includeInCatalog: m?.enabled !== false && (enabledInSelector || allowAsOrchestrator || allowAsExecutor),
  };
}

function extractCatalogEntryWindow(entry, keyHint) {
  let ckpt = 0;
  const raw = entry?.modelExperiments?.experiments?.CASCADE_USE_EXPERIMENT_CHECKPOINTER?.stringValue;
  if (typeof raw === 'string') {
    try {
      const p = JSON.parse(raw);
      const n = Number(p.max_token_limit);
      if (Number.isSafeInteger(n) && n >= 4096) ckpt = n;
    } catch { /* Ignore malformed experiment JSON. */ }
  }
  const mt = Number(entry?.maxTokens);
  const validMt = Number.isSafeInteger(mt) && mt >= 4096 ? mt : 0;
  const isClaude = /claude|anthropic/i.test(String(keyHint || '') + ' ' + String(entry?.apiProvider || '') + ' ' + String(entry?.modelId || '') + ' ' + String(entry?.displayName || ''));
  if (isClaude && validMt > ckpt) return validMt;
  if (ckpt > 0) return ckpt;
  return validMt;
}

function computeEffectiveOrchestratorWindow(catalog, models, orch, nativeModels = []) {
  const list = Array.isArray(models) ? models : [];
  const nativeList = Array.isArray(nativeModels) ? nativeModels : [];
  const catModels = catalog && catalog.models && typeof catalog.models === 'object' ? catalog.models : {};
  const cleanRef = value => String(value || '').trim().replace(/^models\//, '');
  const LEGACY_ALIASES = {
    'gemini-4-helium': 'gemini-helium',
    'gemini-neon': 'gemini-4-neon',
    'gemini-carbon': 'gemini-4-carbon',
    'gemini-hydrogen': 'gemini-4-hydrogen',
    'gemini-argon': 'gemini-4-argon',
  };
  const orchId = cleanRef(orch?.orchestratorModelId) || 'gemini-4-neon';
  const execId = cleanRef(orch?.executorModelId);

  const lookupNativeList = ref => {
    const base = baseThinkingModelId(ref);
    const alias = LEGACY_ALIASES[base] || '';
    const hit = nativeList.find(n => n && (n.id === ref || n.id === base || (alias && n.id === alias)));
    if (!hit) return 0;
    const isClaudeHit = hit.provider === 'anthropic' || /claude/i.test(hit.id || ref);
    const win = (isClaudeHit && Number(hit.maxTokens) > Number(hit.checkpointLimit || 0))
      ? Number(hit.maxTokens)
      : (Number(hit.contextWindow || hit.checkpointLimit || hit.maxTokens) || 0);
    return win >= 4096 ? win : 0;
  };

  const lookupWindow = (ref, fallbackKeys) => {
    if (!ref) return 0;
    const custom = list.find(m => m && (slug(m) === ref || m.id === ref || m.model === ref || matchesModel(m, ref) || `${slug(m)}-${String(ref).split('-').pop()}` === ref));
    if (custom) {
      return Number(custom.contextWindow) || 0;
    }
    if (catModels[ref]) {
      const w = extractCatalogEntryWindow(catModels[ref], ref);
      if (w > 0) return w;
    }
    const base = baseThinkingModelId(ref);
    const alias = LEGACY_ALIASES[base] || '';
    const keys = [
      `${ref}-high`, `${ref}-medium`, `${ref}-low`, `${ref}-extra-high`,
      ...(alias ? [alias, `${alias}-high`, `${alias}-medium`] : []),
      ...(Array.isArray(fallbackKeys) ? fallbackKeys : []),
    ];
    for (const k of keys) {
      if (catModels[k]) {
        const w = extractCatalogEntryWindow(catModels[k], k);
        if (w > 0) return w;
      }
    }
    return lookupNativeList(ref);
  };

  const orchWin = lookupWindow(orchId, ['gemini-4-neon-high', 'gemini-pro-orchestrator-neon']) || 0;
  const execWin = execId
    ? (lookupWindow(execId, ['gemini-helium-high', 'gemini-4-hydrogen-high', 'gemini-flash-worker-agy']) || 0)
    : (lookupWindow('gemini-4-hydrogen-high', ['gemini-helium-high', 'gemini-flash-worker-agy']) || 0);
  const pairWindow = (orchWin > 0 && execWin > 0) ? Math.min(orchWin, execWin) : (orchWin || execWin || 0);
  const rawLegacy = Number(orch?.contextWindowLimit) || 0;
  const legacyLimit = rawLegacy >= 4096 ? rawLegacy : 0;
  const rawOrchL = orch?.orchestratorContextLimit !== undefined ? Number(orch.orchestratorContextLimit) : legacyLimit;
  const rawExecL = orch?.executorContextLimit !== undefined ? Number(orch.executorContextLimit) : legacyLimit;
  const orchestratorLimit = rawOrchL >= 4096 ? rawOrchL : 0;
  const executorLimit = rawExecL >= 4096 ? rawExecL : 0;
  const effectiveOrchestratorRoleWindow = orchestratorLimit > 0 ? (orchWin > 0 ? Math.min(orchWin, orchestratorLimit) : orchestratorLimit) : orchWin;
  const effectiveExecutorRoleWindow = executorLimit > 0 ? (execWin > 0 ? Math.min(execWin, executorLimit) : executorLimit) : execWin;
  const effectiveWindow = (effectiveOrchestratorRoleWindow > 0 && effectiveExecutorRoleWindow > 0)
    ? Math.min(effectiveOrchestratorRoleWindow, effectiveExecutorRoleWindow)
    : (effectiveOrchestratorRoleWindow || effectiveExecutorRoleWindow || 0);
  return {
    orchestratorWindow: orchWin,
    executorWindow: execWin,
    pairWindow,
    manualLimit: legacyLimit,
    orchestratorLimit,
    executorLimit,
    effectiveOrchestratorRoleWindow,
    effectiveExecutorRoleWindow,
    effectiveWindow,
  };
}

function mergeCatalog(catalog, models, options = null) {
  const result = structuredClone(catalog);
  if (!result.models || Array.isArray(result.models)) throw new Error('Unrecognized Antigravity model catalog. Built-in catalog was preserved.');
  const reserved = new Set(Object.values(result.models).map(m => m.model));
  const includedModels = [];
  for (const model of models) {
    const flags = catalogModelFlags(model);
    if (!flags.includeInCatalog) continue;
    includedModels.push(model);
    if (reserved.has(placeholder(model))) throw new Error('A custom model slot conflicts with the Google catalog.');
    const levels = activeThinkingLevels(model);
    const hasThinkingMenu = levels.length >= 2;
    const baseId = slug(model);
    reserved.add(placeholder(model));
    result.models[baseId] = {
      displayName: model.label,
      description: String(model.profileName || '') + ' - ' + String(model.model || ''),
      model: placeholder(model),
      modelId: baseId,
      apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
      modelProvider: 'MODEL_PROVIDER_GOOGLE',
      tokenizerType: 'LLAMA_WITH_SPECIAL',
      maxTokens: model.contextWindow,
      maxOutputTokens: model.maxOutputTokens,
      supportsThinking: hasThinkingMenu,
      ...(EARLY_COMPACTION_FEATURE_ENABLED && model.contextWindow ? { modelExperiments: { experiments: {
        CASCADE_USE_EXPERIMENT_CHECKPOINTER: checkpointExperiment(model),
      } } } : {}),
      supportsImages: model.supportsImages,
      recommended: false,
    };
    if (!hasThinkingMenu) {
      delete result.groupedModels?.[baseId];
      continue;
    }
    const configured = normalizeThinkingEffort(model.reasoningEffort);
    const defaultLevel = levels.find(level => level.effort === configured)
      || levels.find(level => level.effort === 'medium')
      || levels.find(level => level.effort === 'high')
      || levels[0];
    const supportedThinkingLevels = levels.map(level => {
      const variantId = thinkingVariantId(model, level.effort);
      const slot = model.thinkingSlots?.[level.effort];
      if (!Number.isInteger(slot) || slot < 400 || reserved.has(placeholder({ slot }))) {
        throw new Error('Thinking variant slots must be allocated uniquely before catalog merge.');
      }
      reserved.add(placeholder({ slot }));
      result.models[variantId] = {
        ...result.models[baseId],
        displayName: model.label + ' (' + level.thinkingDisplayName + ')',
        description: String(model.profileName || '') + ' - ' + String(model.model || '') + ' (' + level.thinkingDisplayName + ')',
        model: placeholder({ slot }),
        modelId: variantId,
        supportsThinking: true,
        recommended: false,
      };
      return { thinkingSuffix: level.thinkingSuffix, thinkingDisplayName: level.thinkingDisplayName };
    });
    result.groupedModels = result.groupedModels && typeof result.groupedModels === 'object' && !Array.isArray(result.groupedModels)
      ? result.groupedModels : {};
    result.groupedModels[baseId] = {
      displayName: model.label,
      supportedThinkingLevels,
      defaultThinkingSuffix: defaultLevel.thinkingSuffix,
    };
  }
  const sorts = Array.isArray(result.agentModelSorts) ? result.agentModelSorts : Object.values(result.agentModelSorts || {});
  for (const sort of sorts) {
    const group = Array.isArray(sort.groups) ? sort.groups.find(item => Array.isArray(item?.modelIds)) : undefined;
    if (!group) continue;
    for (const model of includedModels) {
      if (catalogModelFlags(model).enabledInSelector !== true) continue;
      const levels = activeThinkingLevels(model);
      const ids = levels.length >= 2
        ? levels.map(level => thinkingVariantId(model, level.effort))
        : [slug(model)];
      for (const id of ids) if (!group.modelIds.includes(id)) group.modelIds.push(id);
    }
  }
  // If catalog carries clientModelConfigs (LS GetCascadeModelConfigData shape), mirror visibility rules there too.
  if (Array.isArray(result.clientModelConfigs)) {
    const customSlots = new Set();
    const customSlotNums = new Set();
    const slotOwner = new Map();
    for (const model of models) {
      if (!model || typeof model !== 'object') continue;
      const mSlot = Number(model.slot);
      if (Number.isInteger(mSlot) && mSlot > 0) { customSlotNums.add(mSlot); slotOwner.set(mSlot, model); }
      customSlots.add(placeholder(model));
      for (const value of Object.values(model.thinkingSlots || {})) {
        const n = Number(value);
        if (Number.isInteger(n) && n > 0) { customSlots.add(`MODEL_PLACEHOLDER_M${n}`); customSlotNums.add(n); slotOwner.set(n, model); }
      }
    }
    const slotFromRef = (refStr) => {
      const m = /^(?:models\/)?(?:MODEL_)?PLACEHOLDER_M(\d+)$/i.exec(String(refStr || '').trim());
      return m ? Number(m[1]) : 0;
    };
    const refOf = (entry) => {
      const moa = entry?.modelOrAlias;
      if (!moa || typeof moa !== 'object') return '';
      if (moa.choice && typeof moa.choice === 'object' && moa.choice.case === 'model') {
        const cv = moa.choice.value;
        if (typeof cv === 'number' && cv >= 1000) return `MODEL_PLACEHOLDER_M${cv - 1000}`;
        if (typeof cv === 'string' && cv) return cv.startsWith('PLACEHOLDER_M') ? `MODEL_${cv}` : cv;
      }
      if (typeof moa.model === 'string' && moa.model) return moa.model.startsWith('PLACEHOLDER_M') ? `MODEL_${moa.model}` : moa.model;
      if (typeof moa.model === 'number' && moa.model >= 1000) return `MODEL_PLACEHOLDER_M${moa.model - 1000}`;
      return '';
    };
    const kept = result.clientModelConfigs.filter(entry => {
      const ref = refOf(entry);
      const mid = typeof entry?.modelId === 'string' ? entry.modelId : '';
      const slotNum = slotFromRef(ref);
      const owner = slotNum && slotOwner.get(slotNum) ? slotOwner.get(slotNum) : null;
      const isCustomEntry = Boolean(owner) || mid.startsWith('bridge-') || customSlots.has(ref) || customSlotNums.has(slotNum);
      if (!isCustomEntry) return true;
      if (owner) {
        if (!catalogModelFlags(owner).includeInCatalog) return false;
        return !mid || mid.startsWith('bridge-') || mid === slug(owner) || mid.startsWith(`${slug(owner)}-`) || slotNum === Number(owner.slot);
      }
      return models.some(model => catalogModelFlags(model).includeInCatalog &&
        (mid === slug(model) || mid.startsWith(`${slug(model)}-`) || placeholder(model) === ref));
    });
    const existingKeys = new Set(kept.map(entry => `${entry?.modelId || ''}|${refOf(entry)}`));
    const pushCfg = (modelId, label, modelRef, model) => {
      const k = `${modelId}|${modelRef}`;
      if (existingKeys.has(k)) return;
      existingKeys.add(k);
      const slotNum = slotFromRef(modelRef) || Number(model && model.slot) || 0;
      const enumNum = slotNum >= 1 ? 1000 + slotNum : 0;
      kept.push({
        label,
        modelId,
        modelOrAlias: { choice: { case: 'model', value: enumNum } },
        supportsImages: Boolean(model && model.supportsImages),
        supportsThinking: true,
        disabled: false,
        ...(model && Number(model.contextWindow) > 0 ? { maxTokens: Number(model.contextWindow) } : {}),
        contextWindowOptions: [],
        supportedMimeTypes: {},
      });
    };
    const visibleCustomLabels = [];
    for (const model of includedModels) {
      const flags = catalogModelFlags(model);
      if (!flags.includeInCatalog) continue;
      const levels = activeThinkingLevels(model);
      if (levels.length >= 2) {
        for (const level of levels) {
          const vslot = model.thinkingSlots?.[level.effort] || model.slot;
          const vLabel = `${model.label} (${level.thinkingDisplayName})`;
          pushCfg(thinkingVariantId(model, level.effort), vLabel, placeholder({ slot: vslot }), model);
          if (flags.enabledInSelector === true) visibleCustomLabels.push(vLabel);
        }
      } else {
        pushCfg(slug(model), model.label, placeholder(model), model);
        if (flags.enabledInSelector === true) visibleCustomLabels.push(model.label);
      }
    }
    result.clientModelConfigs = kept;
    if (Array.isArray(result.clientModelSorts)) {
      for (const sort of result.clientModelSorts) {
        for (const group of (Array.isArray(sort?.groups) ? sort.groups : [])) {
          if (!Array.isArray(group?.modelLabels)) continue;
          group.modelLabels = group.modelLabels.filter(label => {
            for (const model of models) {
              const flags = catalogModelFlags(model);
              if (flags.includeInCatalog && flags.enabledInSelector) continue;
              if (label === model.label || (typeof label === 'string' && label.startsWith(`${model.label} (`))) return false;
            }
            return true;
          });
          for (const lbl of visibleCustomLabels) {
            if (!group.modelLabels.includes(lbl)) group.modelLabels.push(lbl);
          }
        }
      }
    }
  }
  // Hide stock models whose `В меню` (enabledInSelector) toggle is off from selector sort lists.
  const nativeRoles = options && options.nativeModelRoles && typeof options.nativeModelRoles === 'object' ? options.nativeModelRoles : null;
  if (nativeRoles) {
    const hiddenBaseIds = new Set();
    const hiddenLabels = new Set();
    for (const [k, v] of Object.entries(nativeRoles)) {
      if (!v || v.enabledInSelector !== false) continue;
      const cleanKey = String(k).replace(/^models\//, '').replace(/-(?:none|low|medium|high|extra-high|xhigh|max)$/i, '');
      if (cleanKey) hiddenBaseIds.add(cleanKey.toLowerCase());
      if (typeof v.displayName === 'string' && v.displayName.trim()) hiddenLabels.add(v.displayName.trim().toLowerCase());
    }
    // Enrich hiddenLabels from catalog metadata so clientModelSorts entries without displayName in nativeRoles also hide.
    const cleanEff = s => String(s || '').replace(/^models\//, '').replace(/-(?:none|low|medium|high|extra-high|xhigh|max)$/i, '').trim().toLowerCase();
    const cleanLbl = s => String(s || '').replace(/\s*\([^)]*\)\s*$/, '').trim().toLowerCase();
    for (const [, val] of Object.entries(result.models || {})) {
      if (!val || typeof val !== 'object') continue;
      if (hiddenBaseIds.has(cleanEff(val.modelId))) {
        if (val.displayName) { hiddenLabels.add(cleanLbl(val.displayName)); hiddenLabels.add(String(val.displayName).trim().toLowerCase()); }
        if (val.label) { hiddenLabels.add(cleanLbl(val.label)); hiddenLabels.add(String(val.label).trim().toLowerCase()); }
      }
    }
    for (const cfg of (Array.isArray(result.clientModelConfigs) ? result.clientModelConfigs : [])) {
      if (!cfg || typeof cfg !== 'object') continue;
      if (hiddenBaseIds.has(cleanEff(cfg.modelId)) && cfg.label) {
        hiddenLabels.add(cleanLbl(cfg.label));
        hiddenLabels.add(String(cfg.label).trim().toLowerCase());
      }
    }
    if (hiddenBaseIds.size || hiddenLabels.size) {
      const isHiddenLabel = label => {
        const clean = String(label || '').replace(/\s*\([^)]*\)\s*$/, '').trim().toLowerCase();
        return hiddenLabels.has(clean) || hiddenLabels.has(String(label || '').trim().toLowerCase());
      };
      for (const sort of (Array.isArray(result.agentModelSorts) ? result.agentModelSorts : Object.values(result.agentModelSorts || {}))) {
        for (const group of (Array.isArray(sort?.groups) ? sort.groups : [])) {
          if (Array.isArray(group?.modelIds)) {
            group.modelIds = group.modelIds.filter(mid => {
              const clean = String(mid || '').replace(/^models\//, '');
              const base = clean.replace(/-(?:none|low|medium|high|extra-high|xhigh|max)$/i, '').toLowerCase();
              return !hiddenBaseIds.has(base) && !hiddenBaseIds.has(clean.toLowerCase());
            });
          }
        }
      }
      if (Array.isArray(result.clientModelSorts)) {
        for (const sort of result.clientModelSorts) {
          for (const group of (Array.isArray(sort?.groups) ? sort.groups : [])) {
            if (Array.isArray(group?.modelLabels)) group.modelLabels = group.modelLabels.filter(l => !isHiddenLabel(l));
          }
        }
      }
    }
  }
  if (options && options.orchestrator && typeof options.orchestrator === 'object') {
    const ctxInfo = computeEffectiveOrchestratorWindow(result, models, options.orchestrator, options.nativeModels);
    const applyWindow = (entry, win) => {
      if (!entry || typeof entry !== 'object' || !(win >= 4096)) return;
      entry.maxTokens = win;
      if (!entry.modelExperiments || typeof entry.modelExperiments !== 'object') entry.modelExperiments = {};
      if (!entry.modelExperiments.experiments || typeof entry.modelExperiments.experiments !== 'object') entry.modelExperiments.experiments = {};
      const exps = entry.modelExperiments.experiments;
      let exp = exps.CASCADE_USE_EXPERIMENT_CHECKPOINTER;
      if (!exp || typeof exp !== 'object') {
        exp = { stringValue: JSON.stringify({ max_token_limit: String(win), token_threshold: String(Math.min(50000, Math.max(4096, Math.floor(win / 5)))) }) };
        exps.CASCADE_USE_EXPERIMENT_CHECKPOINTER = exp;
      } else {
        try {
          const parsed = typeof exp.stringValue === 'string' && exp.stringValue.trim() ? JSON.parse(exp.stringValue) : {};
          if (parsed && typeof parsed === 'object') {
            parsed.max_token_limit = String(win);
            if (Number(parsed.max_output_tokens) > Math.floor(win / 2)) {
              parsed.max_output_tokens = String(Math.floor(win / 2));
            }
            const maxThreshold = Math.max(4096, Math.min(50000, Math.floor(win / 5)));
            if (parsed.token_threshold !== undefined && Number(parsed.token_threshold) > maxThreshold) {
              parsed.token_threshold = String(maxThreshold);
            }
            exp.stringValue = JSON.stringify(parsed);
          }
        } catch { /* Leave unparseable experiment string untouched. */ }
      }
    };
    const applyWindowToRef = (ref, win) => {
      const rawRef = String(ref || '').trim().replace(/^models\//, '');
      if (!rawRef) return;
      const baseRef = baseThinkingModelId(rawRef).toLowerCase();
      const legacyAlias = { 'gemini-4-helium': 'gemini-helium', 'gemini-neon': 'gemini-4-neon', 'gemini-carbon': 'gemini-4-carbon', 'gemini-hydrogen': 'gemini-4-hydrogen' };
      const altBase = legacyAlias[baseRef] || '';
      for (const [key, entry] of Object.entries(result.models || {})) {
        if (!entry || typeof entry !== 'object') continue;
        const kClean = String(key).replace(/^models\//, '');
        const kBase = baseThinkingModelId(kClean).toLowerCase();
        const eMidBase = baseThinkingModelId(String(entry.modelId || '').replace(/^models\//, '')).toLowerCase();
        const matched = kClean === rawRef || kBase === baseRef || (altBase && (kBase === altBase || kClean === altBase)) || eMidBase === baseRef;
        if (matched) applyWindow(entry, win);
      }
      for (const list of [result.clientModelConfigs, result.cascadeModelConfigData?.clientModelConfigs]) {
        if (!Array.isArray(list)) continue;
        for (const cfg of list) {
          if (!cfg || typeof cfg !== 'object') continue;
          const cMid = String(cfg.modelId || '').replace(/^models\//, '');
          const cBase = baseThinkingModelId(cMid).toLowerCase();
          const refModel = String(cfg.modelOrAlias?.model || cfg.model || '');
          if (cMid === rawRef || cBase === baseRef || (altBase && cBase === altBase) || refModel === rawRef) {
            cfg.maxTokens = win;
            applyWindow(cfg, win);
          }
        }
      }
    };
    for (const key of Object.keys(result.models)) {
      if (key === 'gemini-pro-orchestrator' || key === 'gemini-pro-coordinator' || key.startsWith('gemini-pro-orchestrator-')) {
        applyWindow(result.models[key], ctxInfo.effectiveOrchestratorRoleWindow);
      }
    }
    applyWindow(result.models['gemini-flash-worker-agy'], ctxInfo.effectiveExecutorRoleWindow);
    // Also clamp the ACTUAL selected role models so LS enforces Окно (O) / Окно (E) on them too.
    if (ctxInfo.orchestratorLimit >= 4096) {
      applyWindowToRef(options.orchestrator.orchestratorModelId || 'gemini-4-neon', ctxInfo.effectiveOrchestratorRoleWindow);
    }
    if (ctxInfo.executorLimit >= 4096 && options.orchestrator.executorModelId) {
      applyWindowToRef(options.orchestrator.executorModelId, ctxInfo.effectiveExecutorRoleWindow);
    }
  }
  return result;
}

function normalizeThinkingEffort(value) {
  // The native GenerationConfig.ThinkingConfig enum in the inspected Antigravity
  // binary is LOW=1, MEDIUM=2, HIGH=3, MINIMAL=4, EXTRA_HIGH=5, XHIGH=6, MAX=7.
  if (typeof value === 'number') return ({ 1: 'low', 2: 'medium', 3: 'high', 4: 'minimal', 5: 'xhigh', 6: 'xhigh', 7: 'max' })[value] || '';
  const level = String(value ?? '').trim().toLowerCase().replace(/[ -]+/g, '_');
  return ({ minimal: 'low', low: 'low', medium: 'medium', high: 'high', extra: 'xhigh', extra_high: 'xhigh', xhigh: 'xhigh', max: 'max' })[level] || '';
}

function normalizeSchema(schema) {
  if (Array.isArray(schema)) return schema.map(normalizeSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const result = {};
  for (const [key, value] of Object.entries(schema)) {
    if (['propertyOrdering', 'nullable'].includes(key)) continue;
    if (key === 'type') result.type = Array.isArray(value) ? value.map(v => String(v).toLowerCase()) : String(value).toLowerCase();
    else if (['minItems', 'maxItems', 'minProperties', 'maxProperties', 'minLength', 'maxLength', 'minimum', 'maximum', 'multipleOf'].includes(key) && typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) result[key] = Number(value);
    else if (['properties', '$defs', 'definitions', 'patternProperties'].includes(key)) {
      result[key] = Object.fromEntries(Object.entries(value).map(([name, child]) => [name, normalizeSchema(child)]));
    } else if (['items', 'additionalProperties', 'anyOf', 'allOf', 'oneOf', 'not'].includes(key)) result[key] = normalizeSchema(value);
    else result[key] = value;
  }
  if (schema.nullable && result.type) result.type = [...new Set([].concat(result.type, 'null'))];
  return result;
}

function toolAlias(name) {
  if (/^[A-Za-z0-9_-]{1,64}$/.test(name)) return name;
  return `${name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 46)}_${crypto.createHash('sha256').update(name).digest('hex').slice(0, 12)}`;
}

function contentParts(parts, supportsImages) {
  const result = [];
  for (const part of parts || []) {
    if (part.thought || part.functionCall || part.functionResponse) continue;
    if (typeof part.text === 'string' && part.text) result.push({ type: 'text', text: part.text });
    const inline = part.inlineData || part.inline_data;
    if (inline) {
      const mime = inline.mimeType || inline.mime_type || '';
      if (mime.startsWith('image/')) {
        if (!supportsImages) throw protocolError('EIMAGESDISABLED', 'This model is configured without image support. Enable images for a vision-capable model.');
        result.push({ type: 'image_url', image_url: { url: `data:${mime};base64,${inline.data}` } });
      } else if (/^(text\/|application\/json$)/.test(mime)) result.push({ type: 'text', text: Buffer.from(inline.data, 'base64').toString('utf8') });
      else throw protocolError('EATTACHMENTFORMAT', 'Unsupported inline attachment type. Use Antigravity file tools to read it.');
    }
    if (part.fileData || part.file_data) throw protocolError('EATTACHMENTFORMAT', 'Remote and local file references require Antigravity file tools. The bridge does not read files outside the agent tool flow.');
  }
  return result.every(p => p.type === 'text') ? result.map(p => p.text).join('\n') : result;
}

function toChatRequest(body, model, stream) {
  const messages = [];
  const names = new Map();
  const pending = [];
  let activeBatch = null;
  const flushBatch = batch => {
    if (!batch) return;
    if (batch.tools.length) messages.push(...batch.tools);
    for (const attachment of batch.attachments) messages.push({ role: 'user', content: attachment });
    for (const extra of batch.extraContents) messages.push({ role: 'user', content: extra });
  };
  const ensureBatchComplete = () => {
    if (activeBatch && activeBatch.calls.some(call => !call.resolved)) {
      throw protocolError('ETOOLHISTORY', 'Incomplete tool call history: missing tool result for a preceding tool call. Start a new conversation after switching providers.');
    }
  };
  const instructions = body.systemInstruction || body.system_instruction;
  if (instructions?.parts) messages.push({ role: 'system', content: instructions.parts.map(p => p.text || '').join('\n') });
  const tools = (body.tools || []).flatMap(group => (group.functionDeclarations || group.function_declarations || []).map(fn => {
    const alias = toolAlias(fn.name);
    if (names.has(alias) && names.get(alias) !== fn.name) throw protocolError('ETOOLNAMECOLLISION', 'Tool name collision.');
    names.set(alias, fn.name);
    return { type: 'function', function: { name: alias, description: fn.description || '',
      parameters: normalizeSchema(fn.parametersJsonSchema || fn.parameters || { type: 'object', properties: {} }) } };
  }));
  for (const [index, item] of (body.contents || []).entries()) {
    const parts = item.parts || [];
    const callParts = parts.filter(p => p.functionCall);
    const responseParts = parts.filter(p => p.functionResponse);
    if (callParts.length) {
      ensureBatchComplete();
      if (activeBatch) { flushBatch(activeBatch); activeBatch = null; }
    }
    const calls = callParts.map((p, callIndex) => {
      const fn = p.functionCall;
      const id = fn.id || `call_${crypto.createHash('sha256').update(JSON.stringify([index, callIndex, fn])).digest('hex').slice(0, 24)}`;
      pending.push({ name: fn.name, id, resolved: false });
      return { id, type: 'function', function: { name: toolAlias(fn.name), arguments: typeof fn.args === 'string' ? fn.args : JSON.stringify(fn.args || {}) } };
    });
    const content = contentParts(parts, model.supportsImages);
    const hasContent = Array.isArray(content) ? content.length > 0 : Boolean(content);
    const thought = parts.filter(p => p.thought).map(p => p.text || '').join('');
    if (calls.length) {
      const message = { role: 'assistant', content: content || null, tool_calls: calls };
      if (thought && model.stripReasoningContent !== true) message.reasoning_content = thought;
      messages.push(message);
      activeBatch = { calls: pending.slice(-calls.length), tools: [], attachments: [], extraContents: [] };
    }
    if (responseParts.length) {
      const toolResponses = [];
      for (const part of responseParts) {
        const fn = part.functionResponse;
        const match = pending.find(p => !p.resolved && (fn.id ? p.id === fn.id : p.name === fn.name));
        if (!match) throw protocolError('ETOOLHISTORY', 'Tool result does not match a preceding tool call. Start a new conversation after switching providers.');
        match.resolved = true;
        toolResponses.push({ role: 'tool', tool_call_id: match.id, content: typeof fn.response === 'string' ? fn.response : JSON.stringify(fn.response ?? {}) });
      }
      const attachments = [];
      for (const part of responseParts) {
        const fn = part.functionResponse;
        if (fn.parts?.length) {
          const attachment = contentParts(fn.parts, model.supportsImages);
          if (Array.isArray(attachment) ? attachment.length : attachment) attachments.push(attachment);
        }
      }
      if (!activeBatch) {
        messages.push(...toolResponses);
        for (const attachment of attachments) messages.push({ role: 'user', content: attachment });
        if (hasContent && item.role !== 'model') messages.push({ role: 'user', content });
      } else {
        activeBatch.tools.push(...toolResponses);
        activeBatch.attachments.push(...attachments);
        if (hasContent && item.role !== 'model') activeBatch.extraContents.push(content);
        if (activeBatch.calls.every(call => call.resolved)) {
          flushBatch(activeBatch);
          activeBatch = null;
        }
      }
      continue;
    }
    if (calls.length) continue;
    if (activeBatch) {
      ensureBatchComplete();
    }
    if (hasContent) {
      const message = { role: item.role === 'model' ? 'assistant' : 'user', content };
      if (thought && message.role === 'assistant' && model.stripReasoningContent !== true) message.reasoning_content = thought;
      messages.push(message);
    } else if (thought && item.role === 'model' && model.stripReasoningContent !== true) {
      messages.push({ role: 'assistant', content: '', reasoning_content: thought });
    }
  }
  ensureBatchComplete();
  if (activeBatch) flushBatch(activeBatch);
  const payload = { model: model.model, messages, stream };
  if (tools.length) payload.tools = tools;
  const config = body.generationConfig || body.generation_config || {};
  const thinkingConfig = config.thinkingConfig || config.thinking_config || {};
  const selectedThinking = normalizeThinkingEffort(thinkingConfig.thinkingLevel ?? thinkingConfig.thinking_level ?? config.thinkingLevel ?? config.thinking_level ?? body.thinkingLevel ?? body.thinking_level);
  const hasThinkingMenu = activeThinkingLevels(model).length >= 2;
  const reasoningEffort = hasThinkingMenu
    ? (model.requestThinkingEffort || selectedThinking || model.reasoningEffort)
    : (model.requestThinkingEffort || model.reasoningEffort);
  const outputLimit = Math.min(config.maxOutputTokens || config.max_output_tokens || model.maxOutputTokens, model.maxOutputTokens);
  const reasoning = /(^|\/)(o[134](?:-|$)|gpt-(?:5|6)(?:[.-]|$))/i.test(model.model);
  const tokenParameter = model.tokenParameter === 'auto' || !model.tokenParameter ? (reasoning ? 'max_completion_tokens' : 'max_tokens') : model.tokenParameter;
  if (tokenParameter !== 'none') payload[tokenParameter] = outputLimit;
  if (reasoningEffort && model.omitReasoningEffort !== true) payload.reasoning_effort = reasoningEffort;
  // Blank optional fields mean provider defaults, not zero. Existing explicit
  // reasoning settings remain intact; auto mode only avoids conflicting
  // sampling parameters on known thinking families. Manual mode is deliberate.
  const samplingAllowed = model.parameterMode === 'manual' || (!reasoning && !reasoningEffort);
  const temperature = model.temperature ?? config.temperature;
  if (samplingAllowed && temperature !== '' && temperature !== null && Number.isFinite(temperature)) payload.temperature = temperature;
  if (samplingAllowed && model.topP !== '' && model.topP !== null && Number.isFinite(model.topP)) payload.top_p = model.topP;
  const mode = body.toolConfig?.functionCallingConfig;
  if (tools.length && mode?.mode === 'NONE') payload.tool_choice = 'none';
  else if (tools.length && mode?.mode === 'ANY') {
    const allowed = mode.allowedFunctionNames;
    payload.tool_choice = allowed?.length === 1 ? { type: 'function', function: { name: toolAlias(allowed[0]) } } : 'required';
  }
  if (config.responseMimeType === 'application/json') {
    payload.response_format = config.responseSchema ? { type: 'json_schema', json_schema: { name: 'response', schema: normalizeSchema(config.responseSchema), strict: false } } : { type: 'json_object' };
  }
  return { payload, names };
}

function toResponsesRequest(chat) {
  const input = [];
  const instructions = [];
  const pendingCalls = new Set();
  const pushInput = item => {
    if (item.type === 'function_call') {
      if (pendingCalls.has(item.call_id)) {
        throw protocolError('ETOOLHISTORY', 'Duplicate tool call ID in conversation history.');
      }
      pendingCalls.add(item.call_id);
    } else if (item.type === 'function_call_output') {
      if (!pendingCalls.has(item.call_id)) {
        throw protocolError('ETOOLHISTORY', 'Tool result does not match a preceding tool call. Start a new conversation after switching providers.');
      }
      pendingCalls.delete(item.call_id);
    } else if (pendingCalls.size > 0) {
      throw protocolError('ETOOLHISTORY', 'Incomplete tool call history: missing tool result for a preceding tool call. Start a new conversation after switching providers.');
    }
    input.push(item);
  };
  for (const msg of chat.messages) {
    if (msg.role === 'system') instructions.push(msg.content);
    else if (msg.role === 'tool') pushInput({ type: 'function_call_output', call_id: msg.tool_call_id, output: msg.content });
    else {
      if (msg.content) {
        const content = (Array.isArray(msg.content) ? msg.content : [{ type: 'text', text: msg.content }]).map(p => p.type === 'image_url'
          ? { type: 'input_image', image_url: p.image_url.url }
          : { type: msg.role === 'assistant' ? 'output_text' : 'input_text', text: p.text });
        pushInput({ role: msg.role, content });
      }
      for (const call of msg.tool_calls || []) pushInput({ type: 'function_call', call_id: call.id, name: call.function.name, arguments: call.function.arguments });
    }
  }
  if (pendingCalls.size > 0) {
    throw protocolError('ETOOLHISTORY', 'Incomplete tool call history: missing tool result for a preceding tool call. Start a new conversation after switching providers.');
  }
  const result = { model: chat.model, input, stream: chat.stream, store: false };
  if (instructions.length) result.instructions = instructions.join('\n\n');
  if (chat.tools) result.tools = chat.tools.map(t => ({ type: 'function', ...t.function, strict: false }));
  if (chat.max_tokens || chat.max_completion_tokens) result.max_output_tokens = chat.max_tokens || chat.max_completion_tokens;
  if (chat.reasoning_effort) result.reasoning = { effort: chat.reasoning_effort };
  if (chat.temperature !== undefined) result.temperature = chat.temperature;
  if (chat.top_p !== undefined) result.top_p = chat.top_p;
  if (chat.tool_choice) result.tool_choice = typeof chat.tool_choice === 'object' ? { type: 'function', name: chat.tool_choice.function.name } : chat.tool_choice;
  if (chat.response_format) {
    const format = chat.response_format;
    result.text = { format: format.type === 'json_schema' ? { type: 'json_schema', ...format.json_schema } : format };
  }
  return result;
}

// Stable codes are diagnostic categories only. Never log an upstream payload,
// raw parser error, tool name, arguments, model ID, or request URL.
function protocolError(code, message) {
  return Object.assign(new Error(message), { code });
}

function functionPart(call, names) {
  if (!call || typeof call !== 'object' || Array.isArray(call)) throw protocolError('EPROVIDERFORMAT', 'Provider returned an invalid function call.');
  const fn = call.function || call;
  const name = names.get(fn.name);
  if (!name) throw protocolError('EUNDECLAREDPROVIDERTOOL', 'Provider returned a tool that was not declared in this request.');
  let args;
  try { args = typeof fn.arguments === 'string' ? JSON.parse(fn.arguments || '{}') : (fn.arguments || {}); }
  catch { throw protocolError('EINVALIDTOOLARGUMENTS', 'Provider returned invalid JSON tool arguments.'); }
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw protocolError('EINVALIDTOOLARGUMENTS', 'Tool arguments must be a JSON object.');
  return { functionCall: { name, args, id: call.call_id || call.id || `call_${crypto.randomBytes(12).toString('hex')}` } };
}

function nativeResponse(parts, finishReason, usage) {
  const response = { candidates: [{ index: 0, content: { role: 'model', parts } }] };
  if (finishReason) response.candidates[0].finishReason = finishReason;
  if (usage) {
    const promptTokens = usage.prompt_tokens ?? usage.input_tokens ?? 0;
    const outputTokens = usage.completion_tokens ?? usage.output_tokens ?? 0;
    const cachedTokens = usage.prompt_tokens_details?.cached_tokens ?? usage.cache_read_input_tokens ?? usage.cached_tokens ?? 0;
    response.usageMetadata = {
      promptTokenCount: promptTokens,
      candidatesTokenCount: outputTokens,
      totalTokenCount: usage.total_tokens ?? (promptTokens + outputTokens),
      ...(cachedTokens > 0 ? { cachedContentTokenCount: cachedTokens } : {}),
    };
  }
  return response;
}

const finish = reason => reason === 'length' ? 'MAX_TOKENS' : reason === 'content_filter' ? 'SAFETY' : 'STOP';

function fromChatResponse(data, names) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.choices)) throw protocolError('EPROVIDERFORMAT', 'Provider did not return a Chat Completions message.');
  const choice = data.choices?.[0];
  if (!choice?.message) throw protocolError('EPROVIDERFORMAT', 'Provider did not return a Chat Completions message.');
  const parts = [];
  const msg = choice.message;
  if (typeof msg !== 'object' || Array.isArray(msg) || (msg.tool_calls !== undefined && !Array.isArray(msg.tool_calls))) throw protocolError('EPROVIDERFORMAT', 'Provider returned an invalid Chat Completions message.');
  if (msg.reasoning_content || msg.reasoning) parts.push({ text: msg.reasoning_content || msg.reasoning, thought: true });
  if (typeof msg.content === 'string' && msg.content) parts.push({ text: msg.content });
  if (msg.refusal) parts.push({ text: msg.refusal });
  for (const call of msg.tool_calls || []) {
    if (choice.finish_reason === 'length' || choice.finish_reason === 'content_filter') throw protocolError('EINCOMPLETETOOLCALL', 'Provider returned an incomplete function call.');
    if (typeof call.function?.arguments !== 'string' || !call.function.arguments.trim()) throw protocolError('EINCOMPLETETOOLCALL', 'Provider returned incomplete tool arguments.');
    parts.push(functionPart(call, names));
  }
  if (finish(choice.finish_reason) !== 'SAFETY') assertVisibleOutput(parts);
  return nativeResponse(parts, finish(choice.finish_reason), data.usage);
}

const MAX_STREAM_VALUE = 8 * 1024 * 1024;

const hasVisiblePart = parts => parts.some(p => p.functionCall || (!p.thought && typeof p.text === 'string' && p.text.trim()));

function assertVisibleOutput(parts, alreadyVisible = false) {
  if (!alreadyVisible && !hasVisiblePart(parts)) {
    const error = new Error('Provider returned no visible text or tool calls (empty or reasoning-only response).');
    error.code = 'EEMPTYPROVIDEROUTPUT';
    throw error;
  }
}

function responseParts(data, names) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || (data.output !== undefined && !Array.isArray(data.output))) throw protocolError('EPROVIDERFORMAT', 'Provider returned an invalid Responses output.');
  if (data.error || data.status === 'failed') throw protocolError('EPROVIDERFAILED', 'Responses API reported a failed response.');
  if (data.status && !['completed', 'incomplete'].includes(data.status)) throw protocolError('EPROVIDERNOTTERMINAL', 'Responses API did not return a terminal response.');
  const parts = [];
  for (const item of data.output || []) {
    if (item.type === 'function_call') {
      if (item.status && item.status !== 'completed') throw protocolError('EINCOMPLETETOOLCALL', 'Provider returned an incomplete function call.');
      if (typeof item.arguments !== 'string' || !item.arguments.trim()) throw protocolError('EINCOMPLETETOOLCALL', 'Provider returned incomplete tool arguments.');
      parts.push(functionPart(item, names));
    }
    if (item.type === 'message') for (const p of item.content || []) {
      if (p.type === 'output_text') parts.push({ text: p.text || '' });
      if (p.type === 'refusal') parts.push({ text: p.refusal || '' });
    }
  }
  return parts;
}

function responsesFinish(data) {
  if (data.status !== 'incomplete') return 'STOP';
  return data.incomplete_details?.reason === 'content_filter' ? 'SAFETY' : 'MAX_TOKENS';
}

function fromResponsesResponse(data, names) {
  const parts = responseParts(data, names);
  if (responsesFinish(data) !== 'SAFETY') assertVisibleOutput(parts);
  return nativeResponse(parts, responsesFinish(data), data.usage);
}

class StreamTranslator {
  constructor(mode, names) {
    this.mode = mode;
    this.names = names;
    this.calls = new Map();
    this.finished = false;
    this.sawVisible = false;
    this.items = new Map();
    this.itemIds = new Map();
    this.itemIndexes = new Map();
    this.texts = new Map();
    this.nextItemKey = 0;
  }

  responseItem(data, item = {}) {
    const id = item.id || data.item_id;
    const index = Number.isInteger(data.output_index) ? data.output_index : undefined;
    let key = id ? this.itemIds.get(id) : undefined;
    if (key === undefined && index !== undefined) key = this.itemIndexes.get(index);
    if (key === undefined) key = `item-${this.nextItemKey++}`;
    const record = this.items.get(key) || { key, item: {} };
    if (id) this.itemIds.set(id, key);
    if (index !== undefined) { this.itemIndexes.set(index, key); record.index = index; }
    for (const field of ['type', 'name', 'call_id']) {
      if (item[field] === undefined) continue;
      if (typeof item[field] !== 'string' || !item[field].trim() || item[field].length > 256) throw protocolError('EPROVIDERFORMAT', 'Provider returned invalid output item identity.');
      if (record.item[field] !== undefined && record.item[field] !== item[field]) throw protocolError('EPROVIDERIDENTITY', 'Provider changed output item identity during the stream.');
    }
    record.item = { ...record.item, ...item, ...(id ? { id } : {}) };
    this.items.set(key, record);
    return record;
  }

  textKey(data, kind = 'text') {
    const record = this.responseItem(data.item_id || Number.isInteger(data.output_index) ? data : { ...data, output_index: 0 });
    return `${record.key}:${data.content_index ?? 0}:${kind}`;
  }

  emitText(outputs, text, thought = false) {
    if (typeof text !== 'string' || !text) return;
    if (!thought && text.trim()) this.sawVisible = true;
    outputs.push(nativeResponse([{ text, ...(thought ? { thought: true } : {}) }]));
  }

  responseText(outputs, data, text, snapshot = false, kind = 'text') {
    if (typeof text !== 'string') return;
    const key = this.textKey(data, kind);
    const previous = this.texts.get(key) || '';
    const complete = snapshot ? text : previous + text;
    if (complete.length > MAX_STREAM_VALUE) throw protocolError('EPROVIDERLIMIT', 'Stream text exceeds the bridge limit.');
    if (snapshot && !complete.startsWith(previous)) throw protocolError('EPROVIDERTEXTMISMATCH', 'Provider changed text already emitted in the stream.');
    this.texts.set(key, complete);
    this.emitText(outputs, complete.slice(previous.length));
  }

  responseSnapshotText(outputs, data, item) {
    if (item.type !== 'message') return;
    for (const [content_index, part] of (item.content || []).entries()) {
      const target = { ...data, item_id: item.id || data.item_id, content_index };
      if (part.type === 'output_text') this.responseText(outputs, target, part.text, true);
      else if (part.type === 'refusal') this.responseText(outputs, target, part.refusal, true, 'refusal');
    }
  }

  acceptResponses(data) {
    if (data.type === 'error' || data.type === 'response.failed') throw protocolError('EPROVIDERFAILED', 'Responses API stream failed.');
    const outputs = [];
    if (data.type === 'response.output_text.delta') this.responseText(outputs, data, data.delta);
    else if (data.type === 'response.refusal.delta') this.responseText(outputs, data, data.delta, false, 'refusal');
    else if (data.type === 'response.output_text.done') this.responseText(outputs, data, data.text, true);
    else if (data.type === 'response.refusal.done') this.responseText(outputs, data, data.refusal, true, 'refusal');
    else if (data.type === 'response.content_part.done') {
      if (!data.part || typeof data.part !== 'object') throw protocolError('EPROVIDERFORMAT', 'Responses stream returned an invalid content part.');
      if (data.part.type === 'output_text') this.responseText(outputs, data, data.part.text, true);
      else if (data.part.type === 'refusal') this.responseText(outputs, data, data.part.refusal, true, 'refusal');
    }
    else if (data.type === 'response.output_item.added' || data.type === 'response.output_item.done') {
      if (!data.item || typeof data.item !== 'object') throw protocolError('EPROVIDERFORMAT', 'Responses stream returned an invalid output item.');
      const record = this.responseItem(data, data.item);
      record.done = data.type === 'response.output_item.done';
      if (record.done && (!record.item.status || record.item.status === 'in_progress')) record.item.status = 'completed';
      if (record.item.type === 'function_call' && typeof record.item.arguments === 'string' && record.item.arguments.length > MAX_STREAM_VALUE) throw protocolError('EPROVIDERLIMIT', 'Tool arguments exceed the bridge limit.');
      if (record.done) this.responseSnapshotText(outputs, data, record.item);
    } else if (data.type === 'response.function_call_arguments.delta' || data.type === 'response.function_call_arguments.done') {
      const record = this.responseItem(data, { type: 'function_call',
        ...(data.name !== undefined ? { name: data.name } : {}),
        ...(data.call_id !== undefined ? { call_id: data.call_id } : {}),
      });
      const args = data.type.endsWith('.delta') ? (record.item.arguments || '') + (data.delta || '') : data.arguments;
      if (typeof args !== 'string' || args.length > MAX_STREAM_VALUE) throw protocolError('EPROVIDERLIMIT', 'Invalid or oversized streamed tool arguments.');
      record.item.arguments = args;
      if (data.type.endsWith('.done')) {
        record.argumentsDone = true;
        if (!record.item.status || record.item.status === 'in_progress') record.item.status = 'completed';
      }
    } else if (data.type === 'response.completed' || data.type === 'response.incomplete') {
      const response = data.response;
      if (!response || typeof response !== 'object' || Array.isArray(response) || (response.output !== undefined && !Array.isArray(response.output))) throw protocolError('EPROVIDERFORMAT', 'Provider returned an invalid Responses output.');
      if (response.error || response.status === 'failed') throw protocolError('EPROVIDERFAILED', 'Responses API reported a failed response.');
      if (response.status && !['completed', 'incomplete'].includes(response.status)) throw protocolError('EPROVIDERNOTTERMINAL', 'Responses API did not return a terminal response.');
      // A few compatible gateways send completed.output=[] but have already
      // sent full output_item/arguments events. Preserve those items until the
      // WHOLE response completes: never execute a tool early or retry a turn.
      for (const [output_index, item] of (response.output || []).entries()) {
        this.responseItem({ output_index }, {
          ...item,
          ...(item.type === 'function_call' && response.status !== 'incomplete' && data.type === 'response.completed' && !item.status ? { status: 'completed' } : {}),
        });
      }
      const records = [...this.items.values()].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      const calls = [];
      const callIds = new Set();
      const completed = response.status !== 'incomplete' && data.type !== 'response.incomplete';
      for (const record of records) {
        const item = record.item;
        this.responseSnapshotText(outputs, {
          ...(record.index !== undefined ? { output_index: record.index } : {}),
          ...(item.id ? { item_id: item.id } : {}),
        }, item);
        if (item.type !== 'function_call') continue;
        if (!completed && !record.done && !record.argumentsDone) throw protocolError('EINCOMPLETETOOLCALL', 'Provider returned an incomplete function call.');
        if (item.status && item.status !== 'completed') throw protocolError('EINCOMPLETETOOLCALL', 'Provider returned an incomplete function call.');
        if (typeof item.arguments !== 'string' || !item.arguments.trim()) throw protocolError('EINCOMPLETETOOLCALL', 'Provider returned incomplete tool arguments.');
        const part = functionPart(item, this.names);
        const id = item.call_id || item.id;
        if (id && callIds.has(id)) throw protocolError('EDUPLICATETOOLCALL', 'Provider returned duplicate function call IDs.');
        if (id) callIds.add(id);
        calls.push(part);
      }
      const finishReason = responsesFinish({ ...response, status: completed ? 'completed' : 'incomplete' });
      if (finishReason !== 'SAFETY') assertVisibleOutput(calls, this.sawVisible);
      outputs.push(nativeResponse(calls, finishReason, response.usage));
      this.finished = true;
    }
    return outputs;
  }

  accept(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw protocolError('EPROVIDERFORMAT', 'Provider stream returned an invalid event.');
    if ((this.mode === 'responses' && Array.isArray(data.choices)) ||
        (this.mode !== 'responses' && typeof data.type === 'string' && data.type.startsWith('response.'))) throw protocolError('EPROVIDERFORMAT', 'Provider stream did not match the selected API format.');
    if (this.finished) {
      if (this.mode === 'chat' && data.usage) return [nativeResponse([], undefined, data.usage)];
      return [];
    }
    if (this.mode === 'responses') return this.acceptResponses(data);
    if (data.error) throw protocolError('EPROVIDERFAILED', 'Chat Completions stream reported an error.');
    const outputs = [];
    const choice = data.choices?.[0];
    if (!choice) return data.usage ? [nativeResponse([], undefined, data.usage)] : [];
    const delta = choice.delta || {};
    this.emitText(outputs, delta.reasoning_content || delta.reasoning, true);
    this.emitText(outputs, delta.content);
    this.emitText(outputs, delta.refusal);
    for (const call of delta.tool_calls || []) {
      const previous = this.calls.get(call.index ?? 0) || { id: '', function: { name: '', arguments: '' } };
      if (call.id) previous.id = call.id;
      previous.function.name += call.function?.name || '';
      previous.function.arguments += call.function?.arguments || '';
      if (previous.function.arguments.length > MAX_STREAM_VALUE) throw protocolError('EPROVIDERLIMIT', 'Tool arguments exceed the bridge limit.');
      this.calls.set(call.index ?? 0, previous);
    }
    if (choice.finish_reason) {
      const calls = [...this.calls.values()].map(call => {
        if (choice.finish_reason === 'length' || choice.finish_reason === 'content_filter') throw protocolError('EINCOMPLETETOOLCALL', 'Provider returned an incomplete function call.');
        if (!call.function.arguments.trim()) throw protocolError('EINCOMPLETETOOLCALL', 'Provider returned incomplete tool arguments.');
        return functionPart(call, this.names);
      });
      if (finish(choice.finish_reason) !== 'SAFETY') assertVisibleOutput(calls, this.sawVisible);
      outputs.push(nativeResponse(calls, finish(choice.finish_reason), data.usage));
      this.finished = true;
    }
    return outputs;
  }

  end() {
    if (!this.finished) throw protocolError('EPROVIDERTRUNCATED', 'Provider stream ended before its completion event.');
  }
}

module.exports = { slug, placeholder, matchesModel, THINKING_LEVELS, THINKING_LEVEL_EFFORTS, LEGACY_THINKING_EFFORTS, normalizeThinkingLevels, activeThinkingLevels, thinkingEffortFromModelId, thinkingEffortForModelId, baseThinkingModelId, allocateCatalogSlots, mergeCatalog, extractCatalogEntryWindow, computeEffectiveOrchestratorWindow, checkpointExperiment, EARLY_COMPACTION_FEATURE_ENABLED, normalizeThinkingEffort, normalizeSchema, toolAlias, toChatRequest, toResponsesRequest,
  fromChatResponse, fromResponsesResponse, StreamTranslator, nativeResponse };
