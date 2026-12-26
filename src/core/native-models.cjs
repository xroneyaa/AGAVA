'use strict';

// Dynamic native Google / Anthropic model catalog discovery, caching, and upstream ID resolution.
// Ensures Orchestrator sees new models after Antigravity updates and NEVER rewrites upstream
// Cloud Code model IDs into local LS placeholder enums (MODEL_PLACEHOLDER_M*).

const fs = require('node:fs');
const path = require('node:path');
const { baseThinkingModelId, thinkingEffortFromModelId, normalizeThinkingEffort } = require('./protocol.cjs');

const EFFORT_ORDER = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
const EFFORT_SUFFIX = Object.freeze({ low: 'low', medium: 'medium', high: 'high', xhigh: 'extra-high', max: 'max' });
const PLACEHOLDER_RE = /^(?:models\/)?MODEL_PLACEHOLDER_M\d+$/i;
const NATIVE_MODEL_CACHE_SCHEMA_VERSION = 2;

// Legacy alias map for user configs saved with older guessed IDs.
const LEGACY_NATIVE_ALIASES = Object.freeze({
  'gemini-4-helium': 'gemini-helium',
  'gemini-neon': 'gemini-4-neon',
  'gemini-carbon': 'gemini-4-carbon',
  'gemini-hydrogen': 'gemini-4-hydrogen',
  'gemini-argon': 'gemini-4-argon',
});

// Minimal static fallback used ONLY before any live LS fetchAvailableModels or cache exists.
const FALLBACK_NATIVE_MODELS = Object.freeze([
  { id: 'gemini-4-neon', label: 'Gemini Neon', provider: 'google', thinkingLevels: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', contextWindow: 512000, maxTokens: 512000, checkpointLimit: 512000, supportsThinking: true, supportsImages: true, variants: {}, enumSlots: [], source: 'fallback' },
  { id: 'gemini-4-carbon', label: 'Gemini Carbon', provider: 'google', thinkingLevels: ['low', 'medium', 'high'], defaultEffort: 'high', contextWindow: 512000, maxTokens: 512000, checkpointLimit: 512000, supportsThinking: true, supportsImages: true, variants: {}, enumSlots: [], source: 'fallback' },
  { id: 'gemini-4-hydrogen', label: 'Gemini Hydrogen', provider: 'google', thinkingLevels: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', contextWindow: 512000, maxTokens: 512000, checkpointLimit: 512000, supportsThinking: true, supportsImages: true, variants: {}, enumSlots: [], source: 'fallback' },
  { id: 'gemini-helium', label: 'Gemini Helium', provider: 'google', thinkingLevels: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', contextWindow: 512000, maxTokens: 512000, checkpointLimit: 512000, supportsThinking: true, supportsImages: true, variants: {}, enumSlots: [], source: 'fallback' },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', provider: 'anthropic', thinkingLevels: ['low', 'medium', 'high'], defaultEffort: 'high', contextWindow: 256000, maxTokens: 256000, checkpointLimit: 256000, supportsThinking: true, supportsImages: true, variants: {}, enumSlots: [], source: 'fallback' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', provider: 'anthropic', thinkingLevels: ['low', 'medium', 'high'], defaultEffort: 'high', contextWindow: 256000, maxTokens: 256000, checkpointLimit: 256000, supportsThinking: true, supportsImages: true, variants: {}, enumSlots: [], source: 'fallback' },
]);

function isPlaceholderModelId(value) {
  return typeof value === 'string' && PLACEHOLDER_RE.test(value.trim());
}

function splitDisplayEffort(rawLabel) {
  const raw = String(rawLabel || '').trim();
  const m = /^(.*?)\s*\((low|medium|high|extra\s+high|xhigh|max)(?:\s+thinking)?\)\s*$/i.exec(raw);
  return m ? m[1].trim() : raw;
}

function formatBaseLabel(baseId) {
  const clean = String(baseId || '').trim().replace(/^models\//, '');
  if (!clean) return '';
  return clean
    .replace(/-(\d+)-(\d+)$/g, '-$1.$2')
    .replace(/[_-]+/g, ' ')
    .replace(/\b(\w)/g, (_, ch) => ch.toUpperCase())
    .replace(/\bGpt\b/g, 'GPT');
}

function inferProvider(id, val) {
  const s = `${id || ''} ${val?.modelProvider || ''} ${val?.apiProvider || ''}`.toLowerCase();
  if (/anthropic|claude/.test(s)) return 'anthropic';
  if (/openai|gpt|o1|o3|o4/.test(s)) return 'openai';
  if (/gemini|google/.test(s)) return 'google';
  return 'other';
}

function extractCheckpointLimit(val) {
  const ckptRaw = val?.modelExperiments?.experiments?.CASCADE_USE_EXPERIMENT_CHECKPOINTER?.stringValue;
  if (typeof ckptRaw === 'string') {
    try {
      const parsed = JSON.parse(ckptRaw);
      const n = Number(parsed?.max_token_limit);
      if (Number.isSafeInteger(n) && n >= 4096) return n;
    } catch { /* ignore malformed experiment JSON */ }
  }
  return 0;
}

function isPublicNativeModel(key, val, { allowBareGeminiFlash = false } = {}) {
  const id = String(key || '').trim().toLowerCase().replace(/^models\//, '');
  if (!id || id.startsWith('bridge-') || id.startsWith('tab_') || id.startsWith('tab-')) return false;
  if (val && typeof val === 'object') {
    if (val.isInternal === true || val.disabled === true || val.hidden === true || val.deprecated === true || val.isImageModel === true) return false;
    if (typeof val.modality === 'string' && /^image$/i.test(val.modality)) return false;
  }
  if (isPlaceholderModelId(id)) return false;
  if (/(?:^gemini-pro-orchestrator|^gemini-pro-coordinator|^gemini-flash-worker|nano_banana|banana|imagen|image|-sonar|-tiered|flash-lite|flash_lite)/i.test(id)) return false;
  if (!allowBareGeminiFlash && baseThinkingModelId(id) === 'gemini-3-flash') return false;
  const disp = String(val?.displayName || val?.label || '');
  if (/\(Orchestrator\)|image|banana|imagen|flash[\s_-]*lite/i.test(disp)) return false;
  return true;
}

function normalizeSortLabels(catalog) {
  const sorts = Array.isArray(catalog.clientModelSorts)
    ? catalog.clientModelSorts
    : (Array.isArray(catalog.cascadeModelConfigData?.clientModelSorts) ? catalog.cascadeModelConfigData.clientModelSorts : []);
  const labels = [];
  for (const sort of sorts) {
    for (const grp of (Array.isArray(sort?.groups) ? sort.groups : [])) {
      for (const lbl of (Array.isArray(grp?.modelLabels) ? grp.modelLabels : [])) {
        if (typeof lbl === 'string' && lbl.trim() && !labels.includes(lbl.trim())) labels.push(lbl.trim());
      }
    }
  }
  return labels;
}

function normalizeAgentSortModelIds(catalog) {
  const sorts = Array.isArray(catalog.agentModelSorts) ? catalog.agentModelSorts : [];
  const ids = [];
  for (const sort of sorts) {
    for (const grp of (Array.isArray(sort?.groups) ? sort.groups : [])) {
      for (const mid of (Array.isArray(grp?.modelIds) ? grp.modelIds : [])) {
        if (typeof mid === 'string' && mid.trim() && !ids.includes(mid.trim())) ids.push(mid.trim());
      }
    }
  }
  return ids;
}

function extractNativeModelsFromCatalog(catalog, { source = 'live' } = {}) {
  if (!catalog || typeof catalog !== 'object') return [];
  const modelsObj = (catalog.models && typeof catalog.models === 'object' && !Array.isArray(catalog.models))
    ? catalog.models : null;
  const grouped = (catalog.groupedModels && typeof catalog.groupedModels === 'object' && !Array.isArray(catalog.groupedModels))
    ? catalog.groupedModels : {};
  const byBase = new Map();
  const byLabel = new Map();

  const registerEntry = (upstreamKey, val, { forceAllowBareFlash = false } = {}) => {
    if (!val || typeof val !== 'object') return null;
    if (!isPublicNativeModel(upstreamKey, val, { allowBareGeminiFlash: forceAllowBareFlash })) return null;
    const rawKey = String(upstreamKey || '').trim().replace(/^models\//, '');
    const upstreamId = isPlaceholderModelId(rawKey)
      ? (typeof val.modelId === 'string' && !isPlaceholderModelId(val.modelId) ? val.modelId.trim() : '')
      : rawKey;
    if (!upstreamId) return null;
    const enumSlot = typeof val.model === 'string' ? val.model.trim() : '';
    const baseId = baseThinkingModelId(upstreamId);
    if (!baseId || !isPublicNativeModel(baseId, val, { allowBareGeminiFlash: forceAllowBareFlash })) return null;

    const eff = thinkingEffortFromModelId(upstreamId) || '';
    const dispRaw = typeof val.displayName === 'string' && val.displayName.trim() ? val.displayName.trim() : '';
    const cleanLabel = splitDisplayEffort(dispRaw) || formatBaseLabel(baseId);
    const labelKey = cleanLabel.trim().toLowerCase();
    const prov = inferProvider(baseId, val);
    const maxTokens = Number(val.maxTokens) || 0;
    const explicitCw = Number(val.contextWindow) || 0;
    const checkpointLimit = extractCheckpointLimit(val);
    const contextWindow = explicitCw >= 4096 ? explicitCw
      : ((prov === 'anthropic' && maxTokens > checkpointLimit) ? maxTokens : (checkpointLimit || maxTokens || 0));

    // Deduplicate by baseId OR clean display label so two enum families never surface as duplicate labels.
    let rec = byBase.get(baseId);
    if (!rec && labelKey && byLabel.has(labelKey)) rec = byLabel.get(labelKey);
    if (!rec) {
      rec = {
        id: baseId,
        label: cleanLabel || baseId,
        provider: prov,
        thinkingLevels: [],
        defaultEffort: '',
        contextWindow: 0,
        maxTokens: 0,
        checkpointLimit: 0,
        supportsThinking: false,
        supportsImages: false,
        variants: {},
        enumSlots: [],
        source,
      };
      byBase.set(baseId, rec);
      if (labelKey) byLabel.set(labelKey, rec);
    } else {
      byBase.set(baseId, rec);
      if (!byBase.has(rec.id)) byBase.set(rec.id, rec);
      if (labelKey) byLabel.set(labelKey, rec);
    }
    if (cleanLabel && (!rec.label || rec.label === baseId)) rec.label = cleanLabel;
    if (val.supportsThinking === true) rec.supportsThinking = true;
    if (val.supportsImages === true) rec.supportsImages = true;
    if (maxTokens > rec.maxTokens) rec.maxTokens = maxTokens;
    if (checkpointLimit > rec.checkpointLimit) rec.checkpointLimit = checkpointLimit;
    if (contextWindow > rec.contextWindow) rec.contextWindow = contextWindow;
    if (enumSlot && !rec.enumSlots.includes(enumSlot)) rec.enumSlots.push(enumSlot);
    if (eff && !rec.thinkingLevels.includes(eff)) rec.thinkingLevels.push(eff);
    rec.variants[eff || 'default'] = {
      upstreamId,
      enumSlot,
      displayName: dispRaw || cleanLabel,
      maxTokens,
      checkpointLimit,
      contextWindow,
    };
    return rec;
  };

  // Build lookup indexes over catalog.models by enum slot, modelId, and clean label.
  const modelEntriesByEnum = new Map();
  const modelEntriesByMid = new Map();
  const modelEntriesByLabel = new Map();
  const allModelEntries = [];
  if (modelsObj) {
    for (const [key, val] of Object.entries(modelsObj)) {
      if (!val || typeof val !== 'object') continue;
      allModelEntries.push([key, val]);
      if (typeof val.model === 'string' && val.model.trim()) {
        const list = modelEntriesByEnum.get(val.model.trim()) || [];
        list.push([key, val]);
        modelEntriesByEnum.set(val.model.trim(), list);
      }
      const mid = typeof val.modelId === 'string' && val.modelId.trim() ? val.modelId.trim() : String(key).replace(/^models\//, '');
      if (mid) {
        const list = modelEntriesByMid.get(mid.toLowerCase()) || [];
        list.push([key, val]);
        modelEntriesByMid.set(mid.toLowerCase(), list);
      }
      const lblKey = splitDisplayEffort(val.displayName || val.label || '').trim().toLowerCase();
      if (lblKey) {
        const list = modelEntriesByLabel.get(lblKey) || [];
        list.push([key, val]);
        modelEntriesByLabel.set(lblKey, list);
      }
    }
  }

  const configs = Array.isArray(catalog.clientModelConfigs)
    ? catalog.clientModelConfigs
    : (Array.isArray(catalog.cascadeModelConfigData?.clientModelConfigs) ? catalog.cascadeModelConfigData.clientModelConfigs : []);

  if (configs.length > 0) {
    // Primary source of truth: active, visible clientModelConfigs rendered by the real Model menu.
    let activeConfigs = configs.filter(cfg => cfg && typeof cfg === 'object' && !cfg.disabled && !cfg.hidden && !cfg.isInternal);
    const sortLabels = normalizeSortLabels(catalog);
    if (sortLabels.length > 0) {
      const sortSet = new Set(sortLabels.map(l => l.toLowerCase()));
      const inSorts = activeConfigs.filter(cfg => cfg.label && sortSet.has(String(cfg.label).trim().toLowerCase()));
      if (inSorts.length > 0) activeConfigs = inSorts;
      activeConfigs.sort((a, b) => {
        const ia = sortLabels.indexOf(String(a.label || '').trim());
        const ib = sortLabels.indexOf(String(b.label || '').trim());
        return (ia < 0 ? 9999 : ia) - (ib < 0 ? 9999 : ib);
      });
    }

    const seenCfgLabels = new Set();
    for (const cfg of activeConfigs) {
      const cfgLabel = splitDisplayEffort(cfg.label || cfg.displayName || '').trim();
      const labelKey = cfgLabel.toLowerCase();
      if (labelKey && seenCfgLabels.has(labelKey)) continue;
      if (labelKey && /image|banana|imagen|flash[\s_-]*lite/i.test(cfgLabel)) continue;

      const mid = typeof cfg.modelId === 'string' ? cfg.modelId.trim() : '';
      const ref = typeof cfg.modelOrAlias?.model === 'string' ? cfg.modelOrAlias.model.trim()
        : (typeof cfg.model === 'string' ? cfg.model.trim() : '');
      const refChoiceRaw = cfg.modelOrAlias?.choice?.case === 'model' ? cfg.modelOrAlias.choice.value : undefined;
      const refChoice = typeof refChoiceRaw === 'string' && refChoiceRaw.trim() ? refChoiceRaw.trim()
        : (typeof refChoiceRaw === 'number' && refChoiceRaw >= 1000 ? `MODEL_PLACEHOLDER_M${refChoiceRaw - 1000}` : '');
      const enumRef = ref && !/^\d+$/.test(ref) ? ref : (refChoice || '');

      const matched = new Map();
      const addMatches = list => { for (const pair of (list || [])) matched.set(pair[0], pair); };
      if (enumRef) addMatches(modelEntriesByEnum.get(enumRef));
      if (mid && !isPlaceholderModelId(mid)) addMatches(modelEntriesByMid.get(mid.toLowerCase()));
      if (labelKey) addMatches(modelEntriesByLabel.get(labelKey));

      let baseRegistered = null;
      if (matched.size > 0) {
        for (const [mKey, mVal] of matched.values()) {
          const r = registerEntry(mKey, mVal);
          if (r && !baseRegistered) baseRegistered = r;
        }
      } else if (mid && !isPlaceholderModelId(mid) && cfgLabel) {
        baseRegistered = registerEntry(mid, {
          model: enumRef || undefined,
          modelId: mid,
          displayName: cfgLabel,
          supportsImages: cfg.supportsImages !== false,
          supportsThinking: cfg.supportsThinking === true,
          maxTokens: Number(cfg.maxTokens) || 0,
          contextWindow: Number(cfg.contextWindow) || 0,
        });
      }
      if (baseRegistered) {
        if (cfgLabel) baseRegistered.label = cfgLabel;
        seenCfgLabels.add(baseRegistered.label.trim().toLowerCase());
        seenCfgLabels.add(baseRegistered.id);
      }
    }
  } else {
    // No clientModelConfigs: use fetchAvailableModels `models` (optionally filtered by agentModelSorts when non-empty).
    const agentIds = normalizeAgentSortModelIds(catalog);
    let pool = allModelEntries;
    if (agentIds.length > 0) {
      const idSet = new Set(agentIds.map(s => s.replace(/^models\//, '').toLowerCase()));
      const baseSet = new Set(agentIds.map(s => baseThinkingModelId(s).toLowerCase()));
      const filtered = allModelEntries.filter(([k, v]) => {
        const cleanK = String(k).replace(/^models\//, '').toLowerCase();
        if (idSet.has(cleanK) || baseSet.has(cleanK) || baseSet.has(baseThinkingModelId(cleanK).toLowerCase())) return true;
        if (v.model && agentIds.includes(v.model)) return true;
        if (typeof v.modelId === 'string' && idSet.has(v.modelId.toLowerCase())) return true;
        return false;
      });
      if (filtered.length > 0) pool = filtered;
    }
    for (const [key, val] of pool) {
      registerEntry(key, val);
    }
  }

  // Sort thinking levels and assign defaultEffort from groupedModels metadata
  const out = [];
  const seenFinalIds = new Set();
  const seenFinalLabels = new Set();
  for (const rec of byBase.values()) {
    if (!rec || seenFinalIds.has(rec.id)) continue;
    const lblKey = String(rec.label || '').trim().toLowerCase();
    if (lblKey && seenFinalLabels.has(lblKey)) continue;
    seenFinalIds.add(rec.id);
    if (lblKey) seenFinalLabels.add(lblKey);
    rec.thinkingLevels = EFFORT_ORDER.filter(e => rec.thinkingLevels.includes(e));
    if (rec.thinkingLevels.length > 0) rec.supportsThinking = true;
    const grp = grouped[rec.id];
    const grpDef = grp && typeof grp.defaultThinkingSuffix === 'string' ? normalizeThinkingEffort(grp.defaultThinkingSuffix) : '';
    if (grpDef && rec.thinkingLevels.includes(grpDef)) rec.defaultEffort = grpDef;
    else if (rec.thinkingLevels.includes('high')) rec.defaultEffort = 'high';
    else if (rec.thinkingLevels.includes('medium')) rec.defaultEffort = 'medium';
    else rec.defaultEffort = rec.thinkingLevels[0] || '';
    if (!rec.contextWindow) rec.contextWindow = rec.checkpointLimit || rec.maxTokens || (rec.provider === 'anthropic' ? 256000 : 512000);
    out.push(rec);
  }
  return out.sort((a, b) => a.provider.localeCompare(b.provider) || a.label.localeCompare(b.label));
}

function extractNativeModelsFromMainJs(jsText) {
  if (typeof jsText !== 'string' || !jsText) return [];
  const found = new Map();
  const add = (rawId) => {
    const clean = String(rawId || '').trim().toLowerCase();
    if (!clean || !/^(?:gemini|claude|gpt|o[1-9])-[a-z0-9._-]+$/i.test(clean)) return;
    if (!isPublicNativeModel(clean, null)) return;
    const baseId = baseThinkingModelId(clean);
    if (!baseId || !isPublicNativeModel(baseId, null)) return;
    const eff = thinkingEffortFromModelId(clean);
    const rec = found.get(baseId) || {
      id: baseId,
      label: formatBaseLabel(baseId),
      provider: inferProvider(baseId, null),
      thinkingLevels: [],
      defaultEffort: '',
      contextWindow: /claude/i.test(baseId) ? 256000 : 512000,
      maxTokens: 0,
      checkpointLimit: 0,
      supportsThinking: false,
      supportsImages: true,
      variants: {},
      enumSlots: [],
      source: 'main-js',
    };
    if (eff && !rec.thinkingLevels.includes(eff)) rec.thinkingLevels.push(eff);
    if (eff) {
      rec.supportsThinking = true;
      rec.variants[eff] = { upstreamId: clean, enumSlot: '', displayName: rec.label, maxTokens: 0, checkpointLimit: 0, contextWindow: rec.contextWindow };
    }
    found.set(baseId, rec);
  };

  // Scan orchestrator-model-roles default arrays if present
  const rolesIdx = jsText.indexOf('orchestrator-model-roles');
  if (rolesIdx >= 0) {
    const slice = jsText.slice(Math.max(0, rolesIdx - 1200), Math.min(jsText.length, rolesIdx + 800));
    for (const m of slice.matchAll(/["']((?:gemini|claude|gpt)-[a-z0-9._-]{2,60})["']/gi)) add(m[1]);
  }
  return [...found.values()].map(rec => ({
    ...rec,
    thinkingLevels: EFFORT_ORDER.filter(e => rec.thinkingLevels.includes(e)),
    defaultEffort: rec.thinkingLevels.includes('high') ? 'high' : (rec.thinkingLevels[0] || ''),
  }));
}

function mergeNativeCatalog({ liveModels = [], cachedModels = [], fallbackModels = FALLBACK_NATIVE_MODELS } = {}) {
  const map = new Map();
  const ingest = (list, priority) => {
    for (const item of Array.isArray(list) ? list : []) {
      if (!item || typeof item !== 'object' || !item.id) continue;
      const id = String(item.id).trim();
      const prev = map.get(id);
      if (!prev) {
        map.set(id, {
          ...item,
          id,
          label: item.label || formatBaseLabel(id),
          provider: item.provider || inferProvider(id, item),
          thinkingLevels: Array.isArray(item.thinkingLevels) ? [...new Set(item.thinkingLevels)] : [],
          variants: item.variants && typeof item.variants === 'object' ? { ...item.variants } : {},
          enumSlots: Array.isArray(item.enumSlots) ? [...new Set(item.enumSlots)] : [],
          _priority: priority,
        });
        continue;
      }
      if (priority >= prev._priority) {
        const mergedVariants = { ...(prev.variants || {}), ...(item.variants || {}) };
        const mergedLevels = EFFORT_ORDER.filter(e =>
          (Array.isArray(item.thinkingLevels) && item.thinkingLevels.includes(e)) ||
          (Array.isArray(prev.thinkingLevels) && prev.thinkingLevels.includes(e))
        );
        const mergedSlots = [...new Set([...(prev.enumSlots || []), ...(item.enumSlots || [])])];
        map.set(id, {
          ...prev,
          ...item,
          id,
          label: item.label || prev.label || formatBaseLabel(id),
          thinkingLevels: mergedLevels.length ? mergedLevels : (item.thinkingLevels || prev.thinkingLevels || []),
          contextWindow: Number(item.contextWindow) || Number(prev.contextWindow) || 0,
          maxTokens: Number(item.maxTokens) || Number(prev.maxTokens) || 0,
          checkpointLimit: Number(item.checkpointLimit) || Number(prev.checkpointLimit) || 0,
          variants: mergedVariants,
          enumSlots: mergedSlots,
          _priority: priority,
        });
      }
    }
  };
  // If we have live or cached models, use fallback only when both are empty so stale
  // fallback entries never pollute a newer Antigravity release catalog.
  if (liveModels.length === 0 && cachedModels.length === 0) {
    ingest(fallbackModels, 1);
  }
  ingest(cachedModels, 2);
  ingest(liveModels, 3);
  return [...map.values()].map(({ _priority, ...rest }) => rest);
}

function loadNativeModelCache(cacheFile) {
  if (!cacheFile || typeof cacheFile !== 'string') return null;
  try {
    if (!fs.existsSync(cacheFile)) return null;
    const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.models)) return null;
    if (Number(parsed.schemaVersion) !== NATIVE_MODEL_CACHE_SCHEMA_VERSION) return null;
    return {
      schemaVersion: Number(parsed.schemaVersion) || NATIVE_MODEL_CACHE_SCHEMA_VERSION,
      antigravityVersion: typeof parsed.antigravityVersion === 'string' ? parsed.antigravityVersion : '',
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
      source: typeof parsed.source === 'string' ? parsed.source : 'cache',
      models: parsed.models.filter(m => m && typeof m.id === 'string' && m.id.trim()),
    };
  } catch {
    return null;
  }
}

function saveNativeModelCache(cacheFile, { antigravityVersion = '', source = 'live', models = [] } = {}) {
  if (!cacheFile || typeof cacheFile !== 'string' || !Array.isArray(models) || !models.length) return false;
  try {
    const dir = path.dirname(cacheFile);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const payload = {
      schemaVersion: NATIVE_MODEL_CACHE_SCHEMA_VERSION,
      antigravityVersion: String(antigravityVersion || ''),
      updatedAt: new Date().toISOString(),
      source: String(source || 'live'),
      models,
    };
    const tmp = `${cacheFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, cacheFile);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves a model reference (base ID, upstream variant ID, legacy alias, or LS placeholder enum)
 * + effort into the real upstream Cloud Code model ID string (e.g. "gemini-helium-high").
 * NEVER returns MODEL_PLACEHOLDER_M*.
 */
function resolveUpstreamNativeModel(ref, effort, catalogModels = [], slotToUpstreamMap = null) {
  const clean = String(ref || '').trim().replace(/^models\//, '');
  if (!clean) return '';

  // 1. If ref is a placeholder enum, reverse-map to real upstream ID.
  if (isPlaceholderModelId(clean)) {
    if (slotToUpstreamMap && typeof slotToUpstreamMap.get === 'function') {
      const hit = slotToUpstreamMap.get(clean);
      if (hit && !isPlaceholderModelId(hit)) return hit;
    }
    for (const entry of Array.isArray(catalogModels) ? catalogModels : []) {
      if (!entry || typeof entry !== 'object') continue;
      for (const v of Object.values(entry.variants || {})) {
        if (v && v.enumSlot === clean && v.upstreamId && !isPlaceholderModelId(v.upstreamId)) {
          return v.upstreamId;
        }
      }
    }
    return '';
  }

  const list = Array.isArray(catalogModels) ? catalogModels : [];
  const rawEffort = thinkingEffortFromModelId(clean) || normalizeThinkingEffort(effort) || '';
  const suffix = rawEffort ? (EFFORT_SUFFIX[rawEffort] || rawEffort) : '';
  const rawBase = baseThinkingModelId(clean);

  const findEntry = (id) => list.find(e => e && e.id === id) || null;
  let entry = findEntry(rawBase);
  if (!entry && LEGACY_NATIVE_ALIASES[rawBase]) {
    entry = findEntry(LEGACY_NATIVE_ALIASES[rawBase]);
  }
  if (!entry && slotToUpstreamMap && typeof slotToUpstreamMap.get === 'function') {
    // Also match when clean is an exact variant upstreamId recorded on another entry
    for (const e of list) {
      for (const v of Object.values(e?.variants || {})) {
        if (v && v.upstreamId === clean) return clean;
      }
    }
  }

  if (entry) {
    const variants = entry.variants && typeof entry.variants === 'object' ? entry.variants : {};
    // Exact effort match
    if (rawEffort && variants[rawEffort]?.upstreamId && !isPlaceholderModelId(variants[rawEffort].upstreamId)) {
      return variants[rawEffort].upstreamId;
    }
    // Exact clean string match
    for (const v of Object.values(variants)) {
      if (v && v.upstreamId === clean && !isPlaceholderModelId(v.upstreamId)) return clean;
    }
    // Default effort or fallback order
    const defEff = entry.defaultEffort || '';
    if (defEff && variants[defEff]?.upstreamId && !isPlaceholderModelId(variants[defEff].upstreamId)) {
      return variants[defEff].upstreamId;
    }
    for (const fb of ['high', 'medium', 'low', 'xhigh', 'max', 'default']) {
      if (variants[fb]?.upstreamId && !isPlaceholderModelId(variants[fb].upstreamId)) {
        return variants[fb].upstreamId;
      }
    }
    // Construct upstream ID if entry has no detailed variants yet (e.g. fallback mode)
    if (suffix && Array.isArray(entry.thinkingLevels) && entry.thinkingLevels.includes(rawEffort)) {
      return `${entry.id}-${suffix}`;
    }
    return entry.id;
  }

  // No catalog entry: apply known legacy alias if applicable, else return non-placeholder ref as-is.
  const aliasedBase = LEGACY_NATIVE_ALIASES[rawBase] || rawBase;
  if (rawEffort && clean === rawBase && aliasedBase !== rawBase && suffix) {
    return `${aliasedBase}-${suffix}`;
  }
  if (aliasedBase !== rawBase && suffix && clean.endsWith(`-${suffix}`)) {
    return `${aliasedBase}-${suffix}`;
  }
  return clean;
}

module.exports = {
  NATIVE_MODEL_CACHE_SCHEMA_VERSION,
  EFFORT_ORDER,
  EFFORT_SUFFIX,
  LEGACY_NATIVE_ALIASES,
  FALLBACK_NATIVE_MODELS,
  isPlaceholderModelId,
  isPublicNativeModel,
  extractNativeModelsFromCatalog,
  extractNativeModelsFromMainJs,
  mergeNativeCatalog,
  loadNativeModelCache,
  saveNativeModelCache,
  resolveUpstreamNativeModel,
};
