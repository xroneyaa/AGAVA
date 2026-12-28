'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { slug, matchesModel, baseThinkingModelId, thinkingEffortFromModelId } = require('./protocol.cjs');
const dataDirs = require('./data-dir.cjs');
const { redactText } = require('./logger.cjs');

const ROLES = Object.freeze(['chat', 'executor', 'orchestrator']);
const ORCHESTRATOR_ROLES_FLAG = 'orchestrator-model-roles';
const ORCHESTRATOR_ENABLED_FLAG = 'enable-orchestrator-model-selection';

// Native defaults from Antigravity's built-in Mendel config for orchestrator-model-roles.
const DEFAULT_ROLE_LISTS = Object.freeze({
  orchestrators: Object.freeze(['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon', 'claude-opus-5-5']),
  executors: Object.freeze(['gemini-helium', 'gemini-4-hydrogen', 'gemini-4-neon', 'claude-sonnet-5-5']),
});

const ORCHESTRATOR_DEFAULTS = Object.freeze({
  enabled: false,
  executorSlot: '',
  executorModelId: '',
  orchestratorModelId: '',
  nativeModels: Object.freeze({}),
  reasoningEffort: '',
  orchestratorEffort: '',
  executorEffort: '',
  routeLogEnabled: true,
  stripReasoningContent: true,
  injectFetchConfigRoles: true,
  hubPatchEnabled: true,
  contextWindowLimit: 0,
  orchestratorContextLimit: 0,
  executorContextLimit: 0,
});

const DEFAULT_ORCHESTRATOR_MODEL_ID = 'gemini-4-neon';
const DEFAULT_ORCHESTRATOR_EFFORT = 'high';

const ORCHESTRATOR_EFFORTS = Object.freeze(['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const SLOT_TOKEN_RE = /^(?:models\/)?(?:MODEL_PLACEHOLDER_M\d+|[A-Za-z0-9][A-Za-z0-9._-]{0,119})$/;

function validateModelRoles(input, previous, { tolerant = false } = {}) {
  const source = input && typeof input === 'object' ? input : {};
  let raw;
  if (source.roles !== undefined) raw = source.roles;
  else if (source.nativeRoles !== undefined) raw = source.nativeRoles;
  else if (previous && typeof previous === 'object') {
    raw = previous.roles !== undefined ? previous.roles : previous.nativeRoles;
  }

  if (raw === undefined) return ['chat'];
  if (typeof raw === 'string') raw = raw.split(',').map(part => part.trim()).filter(Boolean);
  if (!Array.isArray(raw)) {
    if (!tolerant) throw new Error('Model roles must be an array of strings (chat, executor, orchestrator).');
    return ['chat'];
  }

  const picked = new Set();
  for (const item of raw) {
    const role = typeof item === 'string' ? item.trim().toLowerCase() : '';
    if (ROLES.includes(role)) { picked.add(role); continue; }
    if (!tolerant) throw new Error('Invalid model role. Allowed roles: chat, executor, orchestrator.');
  }
  // An empty selection falls back to the default chat role so the model never disappears from the picker.
  if (!picked.size) return ['chat'];
  return ROLES.filter(role => picked.has(role));
}

function modelHasRole(model, role) {
  return validateModelRoles(model, undefined, { tolerant: true }).includes(role);
}

function parseExecutorSlots(value) {
  if (Array.isArray(value)) value = value.join(',');
  if (typeof value !== 'string') return [];
  return [...new Set(value.split(',').map(part => part.trim()).filter(Boolean))];
}

function slotMatchesRequest(slot, requestedId) {
  if (!slot || !requestedId) return false;
  const cleanSlot = String(slot).replace(/^models\//, '');
  const cleanReq = String(requestedId).replace(/^models\//, '');
  if (cleanSlot === cleanReq) return true;
  // Accept effort suffixes on native model IDs when the configured slot is the base model ID,
  // including both "-extra-high" (Antigravity suffix) and legacy "-xhigh".
  const base = baseThinkingModelId(cleanReq);
  if (base !== cleanReq && base === cleanSlot) return true;
  if (/-(?:low|medium|high|xhigh|max)$/.test(cleanReq)) {
    const legacyBase = cleanReq.replace(/-(?:low|medium|high|xhigh|max)$/, '');
    if (legacyBase === cleanSlot && legacyBase !== cleanReq) return true;
  }
  return false;
}

const NATIVE_MODEL_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

function isOrchestratorModeSlot(value) {
  if (value === undefined || value === null) return false;
  const clean = String(value).trim().replace(/^models\//, '');
  if (!clean) return false;
  return clean === 'gemini-pro-coordinator' || clean === 'gemini-pro-orchestrator' ||
    clean.startsWith('gemini-pro-orchestrator-') ||
    clean === 'MODEL_PLACEHOLDER_M537' || clean === 'MODEL_PLACEHOLDER_M667' ||
    clean === '537' || clean === '667' || clean === '1537' || clean === '1667';
}

function validateOrchestratorSettings(input, { tolerant = false } = {}) {
  if (input !== undefined && (input === null || typeof input !== 'object' || Array.isArray(input)) && !tolerant) {
    throw new Error('Orchestrator settings must be an object.');
  }
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const boolOr = (value, fallback, label) => {
    if (value === undefined) return fallback;
    if (typeof value !== 'boolean') {
      if (!tolerant) throw new Error(`${label} must be a boolean.`);
      return fallback;
    }
    return value;
  };

  const enabled = boolOr(raw.enabled, ORCHESTRATOR_DEFAULTS.enabled, 'Executor override enabled');

  let rawSlot = raw.executorSlot ?? ORCHESTRATOR_DEFAULTS.executorSlot;
  if (Array.isArray(rawSlot)) rawSlot = rawSlot.join(',');
  if (typeof rawSlot !== 'string' || rawSlot.length > 1000) {
    if (!tolerant) throw new Error('Executor slot must be a string up to 1000 characters.');
    rawSlot = '';
  }
  const slots = parseExecutorSlots(rawSlot);
  if (!tolerant) {
    for (const slot of slots) {
      if (!SLOT_TOKEN_RE.test(slot)) throw new Error('Invalid executor slot ID. Use a model ID such as gemini-4-hydrogen or MODEL_PLACEHOLDER_M525.');
    }
  }
  const executorSlot = slots.filter(s => SLOT_TOKEN_RE.test(s)).join(', ');

  let executorModelId = raw.executorModelId ?? ORCHESTRATOR_DEFAULTS.executorModelId;
  if (typeof executorModelId !== 'string' || executorModelId.length > 220 || /[\x00-\x1f\x7f]/.test(executorModelId)) {
    if (!tolerant) throw new Error('Executor model reference must be a string up to 220 characters.');
    executorModelId = '';
  }
  executorModelId = executorModelId.trim();

  let orchestratorModelId = raw.orchestratorModelId ?? ORCHESTRATOR_DEFAULTS.orchestratorModelId;
  if (typeof orchestratorModelId !== 'string' || orchestratorModelId.length > 220 || /[\x00-\x1f\x7f]/.test(orchestratorModelId)) {
    if (!tolerant) throw new Error('Orchestrator model reference must be a string up to 220 characters.');
    orchestratorModelId = '';
  }
  orchestratorModelId = orchestratorModelId.trim();

  const nativeModels = {};
  const rawNative = raw.nativeModels;
  if (rawNative !== undefined && rawNative !== null && (typeof rawNative !== 'object' || Array.isArray(rawNative))) {
    if (!tolerant) throw new Error('nativeModels must be an object.');
  } else if (rawNative && typeof rawNative === 'object' && !Array.isArray(rawNative)) {
    for (const [key, value] of Object.entries(rawNative)) {
      const keyOk = NATIVE_MODEL_KEY_RE.test(key) && key !== '__proto__';
      if (!keyOk || !value || typeof value !== 'object' || Array.isArray(value)) {
        if (!tolerant) throw new Error(!keyOk ? 'Invalid native model ID in nativeModels.' : 'Each nativeModels entry must be an object.');
        continue;
      }
      let allowAsOrchestrator = true;
      let allowAsExecutor = true;
      if (value.allowAsOrchestrator !== undefined) {
        if (typeof value.allowAsOrchestrator !== 'boolean') {
          if (!tolerant) throw new Error('nativeModels allowAsOrchestrator must be a boolean.');
        } else allowAsOrchestrator = value.allowAsOrchestrator;
      }
      if (value.allowAsExecutor !== undefined) {
        if (typeof value.allowAsExecutor !== 'boolean') {
          if (!tolerant) throw new Error('nativeModels allowAsExecutor must be a boolean.');
        } else allowAsExecutor = value.allowAsExecutor;
      }
      const entry = { allowAsOrchestrator, allowAsExecutor };
      if (value.enabledInSelector !== undefined) {
        if (typeof value.enabledInSelector !== 'boolean') {
          if (!tolerant) throw new Error('nativeModels enabledInSelector must be a boolean.');
        } else entry.enabledInSelector = value.enabledInSelector;
      }
      if (value.displayName !== undefined) {
        if (typeof value.displayName !== 'string' || value.displayName.length > 120 || /[\x00-\x1f\x7f]/.test(value.displayName)) {
          if (!tolerant) throw new Error('nativeModels displayName must be a string up to 120 characters.');
        } else if (value.displayName.trim()) {
          entry.displayName = value.displayName.trim();
        }
      }
      Object.defineProperty(nativeModels, key, { value: entry, enumerable: true, writable: true, configurable: true });
    }
  }

  let reasoningEffort = raw.reasoningEffort ?? ORCHESTRATOR_DEFAULTS.reasoningEffort;
  if (typeof reasoningEffort !== 'string' || !ORCHESTRATOR_EFFORTS.includes(reasoningEffort)) {
    if (!tolerant) throw new Error('Unsupported executor reasoning effort.');
    reasoningEffort = '';
  }
  let orchestratorEffort = raw.orchestratorEffort ?? ORCHESTRATOR_DEFAULTS.orchestratorEffort;
  if (typeof orchestratorEffort !== 'string' || !ORCHESTRATOR_EFFORTS.includes(orchestratorEffort)) {
    if (!tolerant) throw new Error('Unsupported orchestrator reasoning effort.');
    orchestratorEffort = '';
  }
  let executorEffort = raw.executorEffort !== undefined ? raw.executorEffort : (raw.reasoningEffort !== undefined ? reasoningEffort : ORCHESTRATOR_DEFAULTS.executorEffort);
  if (typeof executorEffort !== 'string' || !ORCHESTRATOR_EFFORTS.includes(executorEffort)) {
    if (!tolerant) throw new Error('Unsupported executor reasoning effort.');
    executorEffort = '';
  }
  reasoningEffort = executorEffort;

  const parseCtxLimit = (val, label) => {
    if (val === undefined || val === null || val === '' || val === 'auto' || val === 0 || val === '0') return 0;
    const n = Number(val);
    if (!Number.isSafeInteger(n) || n < 4096 || n > 10000000) {
      if (!tolerant) throw new Error(`${label} must be auto (0) or an integer from 4096 to 10000000.`);
      return 0;
    }
    return n;
  };
  const contextWindowLimit = parseCtxLimit(raw.contextWindowLimit, 'Orchestrator context window limit');
  const orchestratorContextLimit = parseCtxLimit(raw.orchestratorContextLimit !== undefined ? raw.orchestratorContextLimit : raw.contextWindowLimit, 'Orchestrator role context limit');
  const executorContextLimit = parseCtxLimit(raw.executorContextLimit !== undefined ? raw.executorContextLimit : raw.contextWindowLimit, 'Executor role context limit');

  return {
    enabled,
    executorSlot,
    executorModelId,
    orchestratorModelId,
    nativeModels,
    reasoningEffort,
    orchestratorEffort,
    executorEffort,
    contextWindowLimit,
    orchestratorContextLimit,
    executorContextLimit,
    routeLogEnabled: boolOr(raw.routeLogEnabled, ORCHESTRATOR_DEFAULTS.routeLogEnabled, 'Routing log enabled'),
    stripReasoningContent: boolOr(raw.stripReasoningContent, ORCHESTRATOR_DEFAULTS.stripReasoningContent, 'Strip reasoning content on handoff'),
    injectFetchConfigRoles: boolOr(raw.injectFetchConfigRoles, ORCHESTRATOR_DEFAULTS.injectFetchConfigRoles, 'Inject fetchConfig roles'),
    hubPatchEnabled: boolOr(raw.hubPatchEnabled, ORCHESTRATOR_DEFAULTS.hubPatchEnabled, 'Hub menu patch enabled'),
  };
}

function readOrchestratorConfig(directory = dataDirs.dataDir()) {
  try {
    const file = path.join(directory, 'config.json');
    if (!fs.existsSync(file)) return validateOrchestratorSettings(undefined, { tolerant: true });
    const document = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return validateOrchestratorSettings(document && typeof document === 'object' ? document.orchestrator : undefined, { tolerant: true });
  } catch {
    return validateOrchestratorSettings(undefined, { tolerant: true });
  }
}

const DEFAULT_EXECUTOR_PLACEHOLDERS = Object.freeze([
  'MODEL_PLACEHOLDER_M525', 'MODEL_PLACEHOLDER_M526', 'MODEL_PLACEHOLDER_M527', 'MODEL_PLACEHOLDER_M528',
]);

const DEFAULT_PLANNER_FALLBACK_SLOTS = Object.freeze([
  'gemini-4-neon', 'gemini-neon',
  'MODEL_PLACEHOLDER_M531', 'MODEL_PLACEHOLDER_M532', 'MODEL_PLACEHOLDER_M533', 'MODEL_PLACEHOLDER_M534',
]);

function isDefaultPlannerFallbackSlot(requestedId, nativeModelSlots) {
  if (!requestedId) return false;
  const clean = String(requestedId).trim().replace(/^models\//, '');
  if (!clean) return false;
  const base = baseThinkingModelId(clean).toLowerCase();
  if (base === 'gemini-4-neon' || base === 'gemini-neon') return true;
  if (DEFAULT_PLANNER_FALLBACK_SLOTS.includes(clean)) return true;
  if (nativeModelSlots && typeof nativeModelSlots.entries === 'function') {
    for (const [key, slot] of nativeModelSlots.entries()) {
      if (slot === clean) {
        const keyBase = baseThinkingModelId(String(key).replace(/^models\//, '')).toLowerCase();
        if (keyBase === 'gemini-4-neon' || keyBase === 'gemini-neon') return true;
      }
    }
  }
  return false;
}

function matchesModelReference(model, reference) {
  if (!model || typeof reference !== 'string' || !reference.trim()) return false;
  const ref = reference.trim().replace(/^models\//, '');
  return model.id === ref || slug(model) === ref || matchesModel(model, ref);
}

// Returns { model, matchedSlot, effort } or null. Never throws; callers fall back to native Google passthrough.
// Optional context: { orchestratorSlots?: string[], executorSlots?: string[] } from runtime catalog slots.
function resolveExecutorOverride(requestedId, models, settings, context = {}) {
  const list = Array.isArray(models) ? models : [];
  if (typeof requestedId !== 'string' || !requestedId.trim()) return { match: false, reason: 'no_model' };
  const cleanId = requestedId.trim().replace(/^models\//, '');
  // Direct custom models always win over slot overrides (they are handled before override lookup).
  if (list.some(m => matchesModel(m, requestedId))) return { match: false, reason: 'custom_direct' };

  const orch = validateOrchestratorSettings(settings, { tolerant: true });

  const findCustomTarget = () => {
    if (orch.executorModelId) {
      return list.find(m => m.enabled !== false && matchesModelReference(m, orch.executorModelId)) || null;
    }
    return list.find(m => m.enabled !== false && m.allowAsExecutor !== false &&
      (m.allowAsExecutor === true || modelHasRole(m, 'executor'))) || null;
  };

  const computeEffort = () => {
    const baseEffort = thinkingEffortFromModelId(cleanId) || (cleanId.endsWith('-xhigh') ? 'xhigh' : '');
    return orch.reasoningEffort || baseEffort || '';
  };

  const execRef = orch.executorModelId ? String(orch.executorModelId).trim().replace(/^models\//, '') : '';
  const isKnownNativeExecRef = () => {
    if (!execRef) return false;
    if (isOrchestratorModeSlot(execRef)) return false;
    const base = baseThinkingModelId(execRef);
    const knownIds = Array.isArray(context?.nativeModelIds) ? context.nativeModelIds : [];
    if (execRef in (orch.nativeModels || {}) || base in (orch.nativeModels || {})) return true;
    if (knownIds.some(id => id === execRef || id === base || slotMatchesRequest(id, execRef))) return true;
    return /^(?:MODEL_PLACEHOLDER_M\d+|MODEL_[A-Z0-9_]+|gemini-[a-z0-9]|claude-[a-z0-9])/i.test(execRef);
  };
  const findNativeExecSlotMatch = () => {
    if (!execRef || isOrchestratorModeSlot(cleanId)) return '';
    const contextOrchSlots = Array.isArray(context?.orchestratorSlots) ? context.orchestratorSlots : [];
    if (contextOrchSlots.some(slot => slotMatchesRequest(slot, cleanId))) return '';
    const orchRef = orch.orchestratorModelId ? String(orch.orchestratorModelId).trim().replace(/^models\//, '') : '';
    if (orchRef && (slotMatchesRequest(orchRef, cleanId) || baseThinkingModelId(orchRef) === baseThinkingModelId(cleanId))) return '';
    const nativeSlot = typeof context?.executorNativeSlot === 'string' ? context.executorNativeSlot : '';
    if (cleanId === execRef || slotMatchesRequest(execRef, cleanId)) return cleanId;
    if (nativeSlot && (cleanId === nativeSlot || slotMatchesRequest(nativeSlot, cleanId))) return cleanId;
    if (DEFAULT_EXECUTOR_PLACEHOLDERS.includes(cleanId)) return cleanId;
    if (slotMatchesRequest('gemini-4-hydrogen', cleanId)) return 'gemini-4-hydrogen';
    return '';
  };

  const slots = parseExecutorSlots(orch.executorSlot);
  if (slots.length) {
    const matchedSlot = slots.find(slot => slotMatchesRequest(slot, cleanId)) || findNativeExecSlotMatch();
    if (!matchedSlot) return { match: false, reason: 'slot_not_matched' };
    const target = findCustomTarget();
    if (target) return { match: true, model: target, matchedSlot, effort: computeEffort(), settings: orch };
    if (isKnownNativeExecRef()) {
      const baseNative = baseThinkingModelId(execRef);
      const nativeCfg = orch.nativeModels?.[execRef] || orch.nativeModels?.[baseNative];
      if (nativeCfg?.allowAsExecutor === false) return { match: false, reason: 'native_executor_disallowed', matchedSlot };
      return { match: true, nativeTarget: execRef, matchedSlot, effort: computeEffort(), settings: orch };
    }
    return { match: false, reason: 'target_missing', matchedSlot };
  }

  // Empty executorSlot: executorModelId still applies to native executor requests when explicitly
  // in orchestrator mode (never hijack direct single-chat requests when Hub mode is unknown/direct).
  if (!orch.executorModelId) return { match: false, reason: 'no_slot_configured' };
  if (context && context.inOrchestratorMode === false) return { match: false, reason: 'not_orchestrator_mode' };
  const matchedDefaultSlot = findNativeExecSlotMatch();
  if (!matchedDefaultSlot) return { match: false, reason: isOrchestratorModeSlot(cleanId) ? 'orchestrator_slot' : 'slot_not_matched' };
  const target = findCustomTarget();
  if (target) return { match: true, model: target, matchedSlot: matchedDefaultSlot, effort: computeEffort(), settings: orch };
  if (!isKnownNativeExecRef()) return { match: false, reason: 'target_missing', matchedSlot: matchedDefaultSlot };
  const baseNative = baseThinkingModelId(execRef);
  const nativeCfg = orch.nativeModels?.[execRef] || orch.nativeModels?.[baseNative];
  if (nativeCfg?.allowAsExecutor === false) return { match: false, reason: 'native_executor_disallowed', matchedSlot: matchedDefaultSlot };
  return { match: true, nativeTarget: execRef, matchedSlot: matchedDefaultSlot, effort: computeEffort(), settings: orch };
}

function modelHasRoleFlag(model, flagKey, role) {
  if (!model || typeof model !== 'object') return false;
  if (model[flagKey] === false) return false;
  if (model[flagKey] === true) return true;
  if (model.roles !== undefined || model.nativeRoles !== undefined) return modelHasRole(model, role);
  return true;
}

function roleBasesForModels(models) {
  const orchestrators = [];
  const executors = [];
  for (const model of Array.isArray(models) ? models : []) {
    if (!model || model.enabled === false || !model.id) continue;
    const base = slug(model);
    if (modelHasRoleFlag(model, 'allowAsOrchestrator', 'orchestrator') && !orchestrators.includes(base)) orchestrators.push(base);
    if (modelHasRoleFlag(model, 'allowAsExecutor', 'executor') && !executors.includes(base)) executors.push(base);
  }
  return { orchestrators, executors };
}

function mergeRoleLists(existing, models) {
  const custom = roleBasesForModels(models);
  const mergeList = (nativeList, fallback, extra) => {
    const base = Array.isArray(nativeList) ? nativeList.filter(item => typeof item === 'string' && item.trim()) : [...fallback];
    for (const item of extra) if (!base.includes(item)) base.push(item);
    return base;
  };
  return {
    orchestrators: mergeList(existing?.orchestrators, DEFAULT_ROLE_LISTS.orchestrators, custom.orchestrators),
    executors: mergeList(existing?.executors, DEFAULT_ROLE_LISTS.executors, custom.executors),
  };
}

function mergeOrchestratorRolesJson(jsonText, models) {
  let parsed = null;
  if (typeof jsonText === 'string' && jsonText.trim()) {
    try { parsed = JSON.parse(jsonText); } catch { parsed = null; }
  } else if (jsonText && typeof jsonText === 'object' && !Array.isArray(jsonText)) {
    parsed = jsonText;
  }
  const existing = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  const merged = mergeRoleLists(existing, models);
  return JSON.stringify({ ...existing, orchestrators: merged.orchestrators, executors: merged.executors });
}

function mergeExperimentFlagList(flags, models) {
  const list = Array.isArray(flags) ? flags.filter(f => f && typeof f === 'object' && f.name !== ORCHESTRATOR_ROLES_FLAG && f.name !== ORCHESTRATOR_ENABLED_FLAG) : [];
  const existingRoleFlag = Array.isArray(flags) ? flags.find(f => f && f.name === ORCHESTRATOR_ROLES_FLAG) : null;
  const stringValue = mergeOrchestratorRolesJson(existingRoleFlag?.stringValue, models);
  const enabledFlag = Array.isArray(flags) ? flags.find(f => f && f.name === ORCHESTRATOR_ENABLED_FLAG) : null;
  return [
    ...list,
    { name: ORCHESTRATOR_ROLES_FLAG, stringValue },
    { ...(enabledFlag && typeof enabledFlag === 'object' ? enabledFlag : {}), name: ORCHESTRATOR_ENABLED_FLAG, boolValue: true },
  ];
}

// Merges custom role base IDs into AICode / BAIC FetchConfig JSON responses.
// Supports both experimentConfig.experimentFlags ({name, stringValue, boolValue}) and experimentConfig.experiments ({keyString, string}).
function mergeFetchConfigRoles(data, models) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  const hasCustomRoles = (Array.isArray(models) ? models : []).some(m => m && m.enabled !== false &&
    (modelHasRoleFlag(m, 'allowAsExecutor', 'executor') || modelHasRoleFlag(m, 'allowAsOrchestrator', 'orchestrator')));
  if (!hasCustomRoles) return data;

  if (data.experimentConfig && typeof data.experimentConfig === 'object' && !Array.isArray(data.experimentConfig)) {
    if (Array.isArray(data.experimentConfig.experimentFlags) || data.experimentConfig.experimentFlags === undefined) {
      data.experimentConfig.experimentFlags = mergeExperimentFlagList(data.experimentConfig.experimentFlags, models);
    }
    // Also handle protojson/Go-shaped experiment lists if present.
    if (Array.isArray(data.experimentConfig.experiments)) {
      const expList = data.experimentConfig.experiments.filter(e => e && e.keyString !== ORCHESTRATOR_ROLES_FLAG && e.keyString !== ORCHESTRATOR_ENABLED_FLAG);
      const existing = Array.isArray(data.experimentConfig.experiments)
        ? data.experimentConfig.experiments.find(e => e && e.keyString === ORCHESTRATOR_ROLES_FLAG) : null;
      expList.push(
        { keyString: ORCHESTRATOR_ROLES_FLAG, string: mergeOrchestratorRolesJson(existing?.string, models), source: existing?.source || 'EXPERIMENT_SOURCE_LANGUAGE_SERVER' },
        { keyString: ORCHESTRATOR_ENABLED_FLAG, disabled: false, source: 'EXPERIMENT_SOURCE_LANGUAGE_SERVER' },
      );
      data.experimentConfig.experiments = expList;
    }
  } else {
    data.experimentConfig = { experimentFlags: mergeExperimentFlagList([], models) };
  }
  return data;
}

// BaseThinkingModelId helper re-export for callers that want slot bases.
function normalizeExecutorSlotBase(value) {
  return baseThinkingModelId(String(value || '').replace(/^models\//, ''));
}

// Append-only JSONL routing log with a strict field whitelist: no bodies, headers, prompts, or credentials can ever be written.
function createRoutingLogger({ directory = dataDirs.logsDir(), enabled = true } = {}) {
  let lastDate = '';
  let lastFile = '';
  return {
    log(entry) {
      try {
        if (!enabled || !entry || typeof entry !== 'object') return;
        const now = new Date();
        const day = now.toISOString().slice(0, 10);
        if (day !== lastDate) {
          lastDate = day;
          lastFile = path.join(directory, `routing-${day}.jsonl`);
        }
        const cleanStr = (value, max = 200) => typeof value === 'string' && value ? redactText(value).slice(0, max) : undefined;
        const record = { ts: now.toISOString() };
        const fields = {
          event: cleanStr(entry.event, 48),
          routeKind: cleanStr(entry.routeKind, 48),
          requestedModel: cleanStr(entry.requestedModel, 200),
          targetModel: cleanStr(entry.targetModel, 200),
          matchedSlot: cleanStr(entry.matchedSlot, 120),
          reason: cleanStr(entry.reason, 80),
          role: cleanStr(entry.role, 32),
          roleSource: cleanStr(entry.roleSource, 48),
          requestId: cleanStr(entry.requestId, 64),
          requestedSlot: cleanStr(entry.requestedSlot, 120),
          resolvedModel: cleanStr(entry.resolvedModel, 160),
          displayName: cleanStr(entry.displayName, 120),
          effort: cleanStr(entry.effort, 24),
          providerName: cleanStr(entry.providerName, 120),
          targetType: cleanStr(entry.targetType, 32),
          provider: cleanStr(entry.provider, 48),
          errorCode: cleanStr(entry.errorCode, 64),
          errorHint: cleanStr(entry.errorHint, 240),
        };
        for (const [k, v] of Object.entries(fields)) if (v !== undefined) record[k] = v;
        if (typeof entry.stream === 'boolean') record.stream = entry.stream;
        if (Number.isInteger(entry.attempt) && entry.attempt > 0) record.attempt = entry.attempt;
        if (Number.isInteger(entry.status)) record.status = entry.status;
        if (Number.isFinite(entry.durationMs) && entry.durationMs >= 0) record.durationMs = Math.round(entry.durationMs);
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        fs.appendFileSync(lastFile, JSON.stringify(record) + '\n', { mode: 0o600 });
      } catch { /* Routing logs must never break model traffic. */ }
    },
  };
}

// Merges custom role base IDs into v1internal:listExperiments response flags.
function mergeListExperimentsRoles(data, models) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  const hasCustomRoles = (Array.isArray(models) ? models : []).some(m => m && m.enabled !== false &&
    (modelHasRoleFlag(m, 'allowAsExecutor', 'executor') || modelHasRoleFlag(m, 'allowAsOrchestrator', 'orchestrator')));
  if (!hasCustomRoles) return data;
  data.flags = mergeExperimentFlagList(data.flags, models);
  return data;
}

module.exports = {
  ROLES,
  ORCHESTRATOR_DEFAULTS,
  DEFAULT_ORCHESTRATOR_MODEL_ID,
  DEFAULT_ORCHESTRATOR_EFFORT,
  DEFAULT_ROLE_LISTS,
  ORCHESTRATOR_ROLES_FLAG,
  ORCHESTRATOR_ENABLED_FLAG,
  validateModelRoles,
  modelHasRole,
  parseExecutorSlots,
  slotMatchesRequest,
  isOrchestratorModeSlot,
  DEFAULT_PLANNER_FALLBACK_SLOTS,
  isDefaultPlannerFallbackSlot,
  matchesModelReference,
  modelHasRoleFlag,
  validateOrchestratorSettings,
  readOrchestratorConfig,
  resolveExecutorOverride,
  roleBasesForModels,
  mergeRoleLists,
  mergeOrchestratorRolesJson,
  mergeFetchConfigRoles,
  mergeListExperimentsRoles,
  normalizeExecutorSlotBase,
  createRoutingLogger,
};
