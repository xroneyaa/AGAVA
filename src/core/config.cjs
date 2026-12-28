'use strict';

const fs = require('node:fs');
const MAX_CONTEXT_WINDOW = 10000000;
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { normalizeProxyUrl, redactProxyUrl } = require('./net-proxy.cjs');
const dataDirs = require('./data-dir.cjs');
const { normalizeSystemPromptPreset, normalizeSystemPromptSettings, isKnownSystemPromptPreset } = require('./system-prompt.cjs');
const { LEGACY_THINKING_EFFORTS, THINKING_LEVEL_EFFORTS, normalizeThinkingEffort } = require('./protocol.cjs');
const { validateModelRoles, validateOrchestratorSettings, readOrchestratorConfig } = require('./orchestrator.cjs');
const { normalizeIconId } = require('./ui/model-icons.cjs');
const { readGeminiWebModelsCache } = require('./gemini-web/bridge.cjs');
const { validateSafetySettings, resolveSafetyProfile, SAFETY_PROFILE_NAMES } = require('./gemini-web/safety.cjs');

const CONFIG_DIR = dataDirs.dataDir();
const RUNTIME_DIR = dataDirs.runtimeDir();
const LOGS_DIR = dataDirs.logsDir();
const BACKUPS_DIR = dataDirs.backupsDir();
const EFFORTS = ['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const MODEL_PRESETS = ['provider-default', 'fast', 'balanced', 'deep'];
const API_MODES = ['chat', 'responses', 'anthropic'];
const OPENCODE_USER_AGENT = 'opencode/2.5.1';
const RESERVED_HEADERS = /^(host|content-length|connection|transfer-encoding|cookie|set-cookie|proxy-.*)$/i;

function atomicWrite(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temp, data, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

function normalizeBaseUrl(value) {
  const url = new URL(String(value).trim());
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('Base URL must not contain credentials, a query, or a fragment.');
  }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error('Use HTTPS, or HTTP on localhost for a local provider.');
  }
  url.pathname = url.pathname.replace(/\/(chat\/completions|responses|messages|models)\/?$/, '').replace(/\/+$/, '');
  return url.toString().replace(/\/$/, '');
}

function endpoint(baseUrl, operation) {
  return `${normalizeBaseUrl(baseUrl)}/${operation}`;
}

function validateHeaders(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Custom headers must be a JSON object.');
  }
  const result = {};
  for (const [key, val] of Object.entries(value)) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key) || RESERVED_HEADERS.test(key) || typeof val !== 'string' || /[\r\n]/.test(val)) {
      throw new Error('Invalid custom header. Host, cookies, proxy, and transport headers are reserved.');
    }
    result[key] = val;
  }
  return result;
}

function applyOpenCodeProfile(headers, enabled) {
  const result = { ...headers };
  if (enabled) {
    for (const name of Object.keys(result)) if (name.toLowerCase() === 'user-agent') delete result[name];
    result['User-Agent'] = OPENCODE_USER_AGENT;
  } else {
    for (const [name, value] of Object.entries(result)) {
      if (name.toLowerCase() === 'user-agent' && value === OPENCODE_USER_AGENT) delete result[name];
    }
  }
  return result;
}

function text(value, label, max = 200) {
  const result = String(value ?? '').trim();
  if (!result || result.length > max || /[\x00-\x1f\x7f]/.test(result)) throw new Error(`${label} is required (maximum ${max} characters).`);
  return result;
}

function integer(value, min, max, label) {
  if (!['number', 'string'].includes(typeof value)) throw new Error(`${label} must be an integer from ${min} to ${max}.`);
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`${label} must be an integer from ${min} to ${max}.`);
  return n;
}

function optionalNumber(value, min, max, label) {
  if (value === undefined || (typeof value === 'string' && !value.trim())) return undefined;
  const n = Number(value);
  if (!['number', 'string'].includes(typeof value) || !Number.isFinite(n) || n < min || n > max) {
    throw new Error(`${label} must be a finite number from ${min} to ${max}, or blank.`);
  }
  return n;
}

function boolean(value, fallback, label) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new Error(`${label} must be a boolean.`);
  return value;
}

function validateRelay(input) {
  if (input === undefined) input = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Relay settings must be an object.');
  const proxyMode = input.proxyMode === undefined ? 'direct' : input.proxyMode;
  if (!['direct', 'system', 'global', 'custom'].includes(proxyMode)) throw new Error('Invalid relay proxy mode.');
  if (input.proxyUrl !== undefined && typeof input.proxyUrl !== 'string') throw new Error('Relay proxy URL must be a string.');
  let proxyUrl = (input.proxyUrl ?? '').trim();
  if (proxyUrl) {
    if (/^[a-z][a-z0-9+.-]*:\/\/\*\*\*@/i.test(proxyUrl)) {
      throw new Error('Proxy URL contains masked credentials placeholder; re-enter the full proxy URL.');
    }
    let parsed;
    try { parsed = normalizeProxyUrl(proxyUrl); }
    catch (error) { throw new Error(`Invalid relay proxy URL: ${error.message}`); }
    // Canonical form omits the default port, so preserve explicit ports in the returned URL.
    proxyUrl = parsed;
  }
  if (proxyMode === 'custom' && !proxyUrl) throw new Error('A custom relay proxy requires a proxy URL.');
  // Whitelist only settings: no per-request destination, headers, or relay token.
  return {
    enabled: boolean(input.enabled, false, 'Relay enabled'),
    proxyMode, proxyUrl,
    forceStream: boolean(input.forceStream, false, 'Force stream'),
    filterPlaceholders: boolean(input.filterPlaceholders, false, 'Filter placeholders'),
    timeoutMs: integer(input.timeoutMs === undefined ? 180000 : input.timeoutMs, 5000, 600000, 'Relay timeout'),
  };
}

function modelRoleFlags(m, previous = undefined) {
  const source = m && typeof m === 'object' ? m : {};
  const rolesValidated = validateModelRoles(source, previous, { tolerant: true });
  const hasExplicitRoles = source.roles !== undefined || source.nativeRoles !== undefined;
  const enabledInSelector = source.enabledInSelector !== undefined ? source.enabledInSelector === true
    : (previous?.enabledInSelector !== undefined ? previous.enabledInSelector !== false : true);
  let allowAsOrchestrator;
  if (source.allowAsOrchestrator !== undefined) allowAsOrchestrator = source.allowAsOrchestrator === true;
  else if (hasExplicitRoles) allowAsOrchestrator = rolesValidated.includes('orchestrator');
  else if (previous?.allowAsOrchestrator !== undefined) allowAsOrchestrator = previous.allowAsOrchestrator === true;
  else allowAsOrchestrator = true;
  let allowAsExecutor;
  if (source.allowAsExecutor !== undefined) allowAsExecutor = source.allowAsExecutor === true;
  else if (hasExplicitRoles) allowAsExecutor = rolesValidated.includes('executor');
  else if (previous?.allowAsExecutor !== undefined) allowAsExecutor = previous.allowAsExecutor === true;
  else allowAsExecutor = rolesValidated.includes('executor') || rolesValidated.includes('chat');
  const roles = validateModelRoles({
    roles: ['chat', ...(allowAsExecutor ? ['executor'] : []), ...(allowAsOrchestrator ? ['orchestrator'] : [])],
  });
  return { roles, enabledInSelector, allowAsOrchestrator, allowAsExecutor };
}

function validateModel(input, previous, slot) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Model settings must be an object.');
  const contextWindow = integer(input.contextWindow ?? 128000, 4096, MAX_CONTEXT_WINDOW, 'Context window');
  const maxOutputTokens = integer(input.maxOutputTokens ?? 8192, 256, Math.floor(contextWindow / 2), 'Output tokens');
  let detectedContextWindow;
  if (input.detectedContextWindow !== undefined && input.detectedContextWindow !== null && input.detectedContextWindow !== '') {
    detectedContextWindow = integer(input.detectedContextWindow, 4096, MAX_CONTEXT_WINDOW, 'Detected context window');
  } else if (Number.isSafeInteger(previous?.detectedContextWindow) && previous.detectedContextWindow >= 4096 && previous.detectedContextWindow <= MAX_CONTEXT_WINDOW) {
    detectedContextWindow = previous.detectedContextWindow;
  }
  // Retain the legacy values for round-trip compatibility only. Runtime catalog
  // and request handling intentionally ignore them.
  const earlyCompaction = boolean(input.earlyCompaction, previous?.earlyCompaction === true, 'Early compaction');
  const compactionPercent = integer(input.compactionPercent === undefined ? previous?.compactionPercent ?? 80 : input.compactionPercent,
    50, 95, 'Compaction percent');
  const reasoningEffort = input.reasoningEffort ?? '';
  const tokenParameter = input.tokenParameter ?? 'auto';
  const parameterMode = input.parameterMode === undefined ? 'auto' : input.parameterMode;
  if (!EFFORTS.includes(reasoningEffort)) throw new Error('Unsupported reasoning effort.');
  if (!['auto', 'max_tokens', 'max_completion_tokens', 'none'].includes(tokenParameter)) throw new Error('Invalid token limit parameter.');
  if (!['auto', 'manual'].includes(parameterMode)) throw new Error('Invalid parameter mode.');
  const presetId = input.presetId === '' ? undefined : input.presetId;
  if (presetId !== undefined && !MODEL_PRESETS.includes(presetId)) throw new Error('Invalid model preset.');
  const temperature = optionalNumber(input.temperature, 0, 2, 'Temperature');
  const topP = optionalNumber(input.topP, 0, 1, 'Top P');
  const hasSampling = temperature !== undefined || topP !== undefined;
  const advancedParameters = input.advancedParameters !== undefined
    ? boolean(input.advancedParameters, false, 'Advanced model parameters')
    : (previous?.advancedParameters !== undefined ? previous.advancedParameters === true : hasSampling);
  let thinkingLevels;
  let supportsThinking;
  if (input.thinkingLevels !== undefined) {
    if (!Array.isArray(input.thinkingLevels)) throw new Error('Thinking levels must be an array.');
    const picked = new Set();
    for (const item of input.thinkingLevels) {
      const normalized = normalizeThinkingEffort(item);
      if (!THINKING_LEVEL_EFFORTS.includes(normalized)) throw new Error('Unsupported thinking level.');
      picked.add(normalized);
    }
    thinkingLevels = THINKING_LEVEL_EFFORTS.filter(level => picked.has(level));
    supportsThinking = thinkingLevels.length >= 2;
  } else if (Array.isArray(previous?.thinkingLevels)) {
    const picked = new Set(previous.thinkingLevels.map(item => normalizeThinkingEffort(item)).filter(level => THINKING_LEVEL_EFFORTS.includes(level)));
    thinkingLevels = THINKING_LEVEL_EFFORTS.filter(level => picked.has(level));
    supportsThinking = thinkingLevels.length >= 2;
  } else {
    supportsThinking = boolean(input.supportsThinking, previous?.supportsThinking === true, 'Thinking support');
    thinkingLevels = supportsThinking ? [...LEGACY_THINKING_EFFORTS] : [];
  }
  // Validate explicitly supplied roles first so invalid role names always reject.
  validateModelRoles(input, previous);
  const { roles, enabledInSelector, allowAsOrchestrator, allowAsExecutor } = modelRoleFlags(input, previous);
  return {
    id: previous?.id || crypto.randomBytes(8).toString('hex'),
    slot: previous?.slot ?? slot,
    source: 'custom',
    enabledInSelector,
    allowAsOrchestrator,
    allowAsExecutor,
    model: text(input.model, 'Model ID', 300),
    label: text(input.label || input.model, 'Model label', 120),
    icon: normalizeIconId(input.icon !== undefined ? input.icon : previous?.icon),
    contextWindow, maxOutputTokens, reasoningEffort, tokenParameter, parameterMode,
    ...(detectedContextWindow !== undefined ? { detectedContextWindow } : {}),
    roles,
    earlyCompaction,
    compactionPercent,
    ...(temperature === undefined ? {} : { temperature }),
    ...(topP === undefined ? {} : { topP }),
    ...(presetId === undefined ? {} : { presetId }),
    advancedParameters,
    supportsImages: boolean(input.supportsImages, false, 'Image support'),
    supportsThinking,
    thinkingLevels,
    enabled: boolean(input.enabled, true, 'Model enabled'),
  };
}

const BYPASS_MODES = ['custom', 'system', 'direct'];
const BYPASS_DEFAULTS = Object.freeze({
  proxyEnabled: false,
  proxyMode: 'custom',
  proxyUrl: '',
  injectChildProxyEnv: false,
  strictProxyNoFallback: false,
});

function validateBypass(input, { tolerant = false } = {}) {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  if (input !== undefined && (input === null || typeof input !== 'object' || Array.isArray(input)) && !tolerant) {
    throw new Error('Bypass settings must be an object.');
  }
  const proxyEnabled = raw.proxyEnabled === true;
  const proxyMode = BYPASS_MODES.includes(raw.proxyMode) ? raw.proxyMode : 'custom';
  let proxyUrl = '';
  if (typeof raw.proxyUrl === 'string' && raw.proxyUrl.trim()) {
    try { proxyUrl = normalizeProxyUrl(raw.proxyUrl); }
    catch (error) { if (!tolerant) throw error; proxyUrl = ''; }
  } else if (raw.proxyUrl !== undefined && raw.proxyUrl !== null && typeof raw.proxyUrl !== 'string' && !tolerant) {
    throw new Error('Proxy URL must be a string.');
  }
  if (!tolerant && typeof raw.proxyUrl === 'string' && /^[a-z][a-z0-9+.-]*:\/\/\*\*\*@/i.test(raw.proxyUrl.trim())) {
    throw new Error('Proxy URL contains masked credentials placeholder; re-enter the full proxy URL.');
  }
  const defaultsForCustom = proxyEnabled && proxyMode === 'custom';
  const boolOr = (value, fallback, label) => {
    if (value === undefined) return fallback;
    if (typeof value !== 'boolean') {
      if (!tolerant) throw new Error(`${label} must be a boolean.`);
      return fallback;
    }
    return value;
  };
  const injectChildProxyEnv = boolOr(raw.injectChildProxyEnv, defaultsForCustom, 'Inject child proxy environment');
  const strictProxyNoFallback = boolOr(raw.strictProxyNoFallback, defaultsForCustom, 'Strict proxy routing');
  if (!tolerant && proxyEnabled && proxyMode === 'custom' && !proxyUrl) {
    throw new Error('Custom proxy mode requires a proxy URL (http://127.0.0.1:7890 or socks5://...).');
  }
  return { proxyEnabled, proxyMode, proxyUrl, injectChildProxyEnv, strictProxyNoFallback };
}

function readBypassConfig(directory = CONFIG_DIR) {
  try {
    const file = path.join(directory, 'config.json');
    if (!fs.existsSync(file)) return validateBypass(undefined, { tolerant: true });
    const document = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return validateBypass(document && typeof document === 'object' ? document.bypass : undefined, { tolerant: true });
  } catch {
    return validateBypass(undefined, { tolerant: true });
  }
}

const SYSTEM_PROMPT_RULE_LIMIT = 100;
const GLOBAL_SETTINGS_DEFAULTS = Object.freeze({
  debugLogging: false,
  hideUpgradeBanner: false,
  hideClaudeQuota: false,
  showChatGoogleLimits: true,
  showGeminiWebUsage: true,
  showProviderInModelNames: false,
  routeHistoryLimit: 25,
  showUsageInChatCorner: true,
  systemPrompt: Object.freeze({
    enabled: false,
    mode: 'replace',
    preset: 'opencode',
    text: '',
    preserveIdeBase: true,
    googleEnabled: false,
    googleMode: 'replace',
    googlePreset: 'opencode',
    googleText: '',
    googlePreserveIdeBase: true,
    capture: false,
  }),
});

function validateGlobalSystemPrompt(input = {}, { tolerant = false } = {}) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const rawEnabled = source.enabled !== undefined ? source.enabled : source.systemPromptEnabled;
  const enabled = rawEnabled === undefined ? false : rawEnabled === true;
  const rawMode = source.mode !== undefined ? source.mode : source.systemPromptMode;
  const mode = ['replace', 'prepend', 'append', 'off'].includes(rawMode) ? (rawMode === 'off' ? 'replace' : rawMode) : 'replace';
  const rawPreset = source.preset !== undefined ? source.preset : source.systemPromptPreset;
  const preset = rawPreset === undefined ? 'opencode' : (isKnownSystemPromptPreset(rawPreset) && rawPreset !== 'inherit' ? normalizeSystemPromptPreset(rawPreset) : 'custom');
  if (!tolerant && rawPreset !== undefined && (!isKnownSystemPromptPreset(rawPreset) || rawPreset === 'inherit')) throw new Error('Invalid global system prompt preset.');
  const rawGooglePreset = source.googlePreset;
  const googlePreset = rawGooglePreset === undefined ? 'opencode' : (isKnownSystemPromptPreset(rawGooglePreset) && rawGooglePreset !== 'inherit' ? normalizeSystemPromptPreset(rawGooglePreset) : 'opencode');
  if (!tolerant && rawGooglePreset !== undefined && (!isKnownSystemPromptPreset(rawGooglePreset) || rawGooglePreset === 'inherit')) throw new Error('Invalid Google system prompt preset.');
  const text = typeof source.text === 'string' ? source.text : (typeof source.systemPromptText === 'string' ? source.systemPromptText : '');
  if (text.length > 200000) {
    if (!tolerant) throw new Error('Global system prompt text is too long (maximum 200000 characters).');
  }
  const preserveIdeBase = source.preserveIdeBase !== false;
  const googleEnabled = source.googleEnabled === undefined ? false : source.googleEnabled === true;
  if (!tolerant && source.googleEnabled !== undefined && typeof source.googleEnabled !== 'boolean') throw new Error('Google prompt enabled setting must be a boolean.');
  const rawGoogleMode = source.googleMode;
  const googleMode = ['replace', 'prepend', 'append', 'off'].includes(rawGoogleMode) ? (rawGoogleMode === 'off' ? 'replace' : rawGoogleMode) : 'replace';
  if (!tolerant && rawGoogleMode !== undefined && !['replace', 'prepend', 'append', 'off'].includes(rawGoogleMode)) throw new Error('Invalid Google system prompt mode.');
  // Never fall back from Google prompt text to Global default text.
  const googleText = typeof source.googleText === 'string' ? source.googleText : '';
  if (googleText.length > 200000) {
    if (!tolerant) throw new Error('Google system prompt text is too long (maximum 200000 characters).');
  }
  const googlePreserveIdeBase = source.googlePreserveIdeBase !== false;
  const capture = source.capture === true || source.captureSystemPrompt === true;
  // Legacy global modelRules are silently ignored/dropped on load and save.
  return {
    enabled,
    mode,
    preset,
    text,
    preserveIdeBase,
    googleEnabled,
    googleMode,
    googlePreset,
    googleText,
    googlePreserveIdeBase,
    capture,
  };
}

function validateGlobalSettings(input, { tolerant = false } = {}) {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  if (input !== undefined && (input === null || typeof input !== 'object' || Array.isArray(input)) && !tolerant) {
    throw new Error('Global settings must be an object.');
  }
  let debugLogging = false;
  if (raw.debugLogging !== undefined) {
    if (typeof raw.debugLogging !== 'boolean') {
      if (!tolerant) throw new Error('Debug logging setting must be a boolean.');
    } else debugLogging = raw.debugLogging;
  }
  if (raw.showUsageInChatCorner !== undefined && typeof raw.showUsageInChatCorner !== 'boolean' && !tolerant) {
    throw new Error('showUsageInChatCorner must be a boolean.');
  }
  if (raw.hideUpgradeBanner !== undefined && typeof raw.hideUpgradeBanner !== 'boolean' && !tolerant) {
    throw new Error('hideUpgradeBanner must be a boolean.');
  }
  if (raw.hideClaudeQuota !== undefined && typeof raw.hideClaudeQuota !== 'boolean' && !tolerant) {
    throw new Error('hideClaudeQuota must be a boolean.');
  }
  if (raw.showChatGoogleLimits !== undefined && typeof raw.showChatGoogleLimits !== 'boolean' && !tolerant) {
    throw new Error('showChatGoogleLimits must be a boolean.');
  }
  if (raw.showGeminiWebUsage !== undefined && typeof raw.showGeminiWebUsage !== 'boolean' && !tolerant) {
    throw new Error('showGeminiWebUsage must be a boolean.');
  }
  if (raw.showProviderInModelNames !== undefined && typeof raw.showProviderInModelNames !== 'boolean' && !tolerant) {
    throw new Error('showProviderInModelNames must be a boolean.');
  }
  let routeHistoryLimit = 25;
  if (raw.routeHistoryLimit !== undefined) {
    const rl = raw.routeHistoryLimit === '\u221e' || raw.routeHistoryLimit === 'all' || raw.routeHistoryLimit === 0 ? 'all' : Number(raw.routeHistoryLimit);
    if (rl === 25 || rl === 100 || rl === 'all') routeHistoryLimit = rl;
    else if (!tolerant) throw new Error('routeHistoryLimit must be 25, 100 or all.');
  }
  return {
    debugLogging,
    hideUpgradeBanner: raw.hideUpgradeBanner === true,
    hideClaudeQuota: raw.hideClaudeQuota === true,
    showChatGoogleLimits: raw.showChatGoogleLimits !== false,
    showGeminiWebUsage: raw.showGeminiWebUsage !== false,
    showProviderInModelNames: raw.showProviderInModelNames === true,
    routeHistoryLimit,
    showUsageInChatCorner: raw.showUsageInChatCorner !== false,
    systemPrompt: validateGlobalSystemPrompt(raw.systemPrompt, { tolerant }),
  };
}

const GEMINI_WEB_DEFAULTS = Object.freeze({
  enabled: false,
  autoStart: false,
  autoHide: true,
  safeMode: true,
  chromePath: '',
  cdpPort: 9333,
  modelFlags: Object.freeze({}),
});

function validateGeminiWebSettings(input, { tolerant = false } = {}) {
  if (input !== undefined && (input === null || typeof input !== 'object' || Array.isArray(input)) && !tolerant) {
    throw new Error('Google Web settings must be an object.');
  }
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const enabled = raw.enabled === true;
  if (!tolerant && raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
    throw new Error('Google Web enabled must be a boolean.');
  }
  if (!tolerant && raw.autoStart !== undefined && typeof raw.autoStart !== 'boolean') {
    throw new Error('Google Web autoStart must be a boolean.');
  }
  const autoStart = raw.autoStart === undefined ? GEMINI_WEB_DEFAULTS.autoStart : (raw.autoStart === true);
  if (!tolerant && raw.autoHide !== undefined && typeof raw.autoHide !== 'boolean') {
    throw new Error('Google Web autoHide must be a boolean.');
  }
  const autoHide = raw.autoHide === undefined ? GEMINI_WEB_DEFAULTS.autoHide : (raw.autoHide !== false);
  const safeMode = raw.safeMode === undefined ? GEMINI_WEB_DEFAULTS.safeMode : (raw.safeMode === true);
  if (!tolerant && raw.safeMode !== undefined && typeof raw.safeMode !== 'boolean') {
    throw new Error('Google Web safeMode must be a boolean.');
  }
  const hasExplicitSafetyProfile = Boolean(raw.safety && typeof raw.safety === 'object' && typeof raw.safety.profile === 'string' && SAFETY_PROFILE_NAMES.includes(raw.safety.profile.trim().toLowerCase()));
  let safetyInput = raw.safety;
  if (!hasExplicitSafetyProfile) {
    safetyInput = { ...(raw.safety && typeof raw.safety === 'object' ? raw.safety : {}), profile: safeMode ? 'balanced' : 'fast' };
  }
  const safety = validateSafetySettings(safetyInput, { tolerant, safeMode });
  const effectiveSafeMode = hasExplicitSafetyProfile ? (safety.profile !== 'fast') : safeMode;
  let chromePath = '';
  if (typeof raw.chromePath === 'string') {
    chromePath = raw.chromePath.trim();
    if (chromePath.length > 1000 || /[\x00-\x1f\x7f]/.test(chromePath)) {
      if (!tolerant) throw new Error('Invalid browser executable path.');
      chromePath = '';
    }
  } else if (raw.chromePath !== undefined && raw.chromePath !== null && !tolerant) {
    throw new Error('Browser executable path must be a string.');
  }
  let cdpPort = GEMINI_WEB_DEFAULTS.cdpPort;
  if (raw.cdpPort !== undefined && raw.cdpPort !== null && raw.cdpPort !== '') {
    const p = Number(raw.cdpPort);
    if (!Number.isSafeInteger(p) || p < 1024 || p > 65535) {
      if (!tolerant) throw new Error('CDP port must be an integer from 1024 to 65535.');
    } else {
      cdpPort = p;
    }
  }
  const modelFlags = {};
  if (raw.modelFlags && typeof raw.modelFlags === 'object' && !Array.isArray(raw.modelFlags)) {
    for (const [key, val] of Object.entries(raw.modelFlags)) {
      if (!key || key === '__proto__' || typeof val !== 'object' || val === null || Array.isArray(val)) continue;
      modelFlags[key] = {
        enabledInSelector: val.enabledInSelector !== false,
        allowAsOrchestrator: val.allowAsOrchestrator !== false,
        allowAsExecutor: val.allowAsExecutor !== false,
      };
    }
  }
  return { enabled, autoStart, autoHide, safeMode: effectiveSafeMode, chromePath, cdpPort, modelFlags, safety };
}

function readGeminiWebConfig(directory = CONFIG_DIR) {
  try {
    const file = path.join(directory, 'config.json');
    if (!fs.existsSync(file)) return validateGeminiWebSettings(undefined, { tolerant: true });
    const document = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return validateGeminiWebSettings(document && typeof document === 'object' ? document.geminiWeb : undefined, { tolerant: true });
  } catch {
    return validateGeminiWebSettings(undefined, { tolerant: true });
  }
}

function nextWebSlot(used) {
  let slot = 900;
  while (used.has(slot) && slot < 999) slot++;
  if (slot >= 999) {
    slot = 400;
    while (used.has(slot) && slot < 999) slot++;
  }
  used.add(slot);
  return slot;
}

function readGlobalSettingsConfig(directory = CONFIG_DIR) {
  try {
    const file = path.join(directory, 'config.json');
    if (!fs.existsSync(file)) return validateGlobalSettings(undefined, { tolerant: true });
    const document = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return validateGlobalSettings(document && typeof document === 'object' ? document.settings : undefined, { tolerant: true });
  } catch {
    return validateGlobalSettings(undefined, { tolerant: true });
  }
}

function profileSettings(input, previous) {
  const rawApiMode = input.apiMode ?? 'chat';
  const apiMode = rawApiMode === 'anthropic-messages' ? 'anthropic' : rawApiMode;
  if (!API_MODES.includes(apiMode)) throw new Error('Invalid API mode.');
  const spoofOpenCode = input.spoofOpenCode === undefined
    ? previous?.spoofOpenCode === true
    : boolean(input.spoofOpenCode, false, 'OpenCode compatibility profile');
  // Deprecated configuration is intentionally ignored (including malformed legacy values).
  const normalizeCompatState = false;
  const rawSystemPromptMode = input.systemPromptMode === undefined
    ? (previous?.systemPromptMode === undefined ? 'append' : previous.systemPromptMode)
    : input.systemPromptMode;
  if (!['off', 'append', 'prepend', 'replace'].includes(rawSystemPromptMode)) {
    throw new Error('Invalid system prompt mode.');
  }
  const systemPromptMode = rawSystemPromptMode === 'off' ? 'append' : rawSystemPromptMode;
  const explicitPromptInput = input.systemPromptPreset !== undefined || input.systemPromptMode !== undefined ||
    input.systemPromptText !== undefined || input.systemPromptEnabled !== undefined || input.captureSystemPrompt !== undefined ||
    input.preserveIdeBase !== undefined || input.preserveIdeContext !== undefined || input.preserveIdeToolsPrompt !== undefined;
  const rawSystemPromptPreset = input.systemPromptPreset === undefined
    ? (previous?.systemPromptPreset || (explicitPromptInput ? 'custom' : 'inherit'))
    : input.systemPromptPreset;
  if (rawSystemPromptPreset !== 'inherit' && !isKnownSystemPromptPreset(rawSystemPromptPreset)) {
    throw new Error('Invalid system prompt preset.');
  }
  const systemPromptPreset = rawSystemPromptPreset === 'inherit' ? 'inherit' : normalizeSystemPromptPreset(rawSystemPromptPreset);
  const rawSystemPromptEnabled = input.systemPromptEnabled;
  let systemPromptEnabled;
  if (rawSystemPromptMode === 'off') {
    systemPromptEnabled = false;
  } else if (rawSystemPromptEnabled !== undefined) {
    systemPromptEnabled = boolean(rawSystemPromptEnabled, false, 'Enable system prompt');
  } else if (input.systemPromptMode === 'append' || input.systemPromptMode === 'prepend' || input.systemPromptMode === 'replace') {
    systemPromptEnabled = true;
  } else if (previous?.systemPromptEnabled !== undefined && systemPromptPreset !== 'inherit') {
    systemPromptEnabled = previous.systemPromptEnabled === true;
  } else if ((previous?.systemPromptMode === 'append' || previous?.systemPromptMode === 'prepend' || previous?.systemPromptMode === 'replace') && systemPromptPreset !== 'inherit') {
    systemPromptEnabled = true;
  } else {
    // Default profile inherits the global prompt configuration unless explicitly disabled.
    systemPromptEnabled = systemPromptPreset === 'inherit';
  }
  const systemPromptTextInput = input.systemPromptText === undefined
    ? (typeof previous?.systemPromptText === 'string' ? previous.systemPromptText : '')
    : input.systemPromptText;
  if (typeof systemPromptTextInput !== 'string') throw new Error('System prompt text must be a string.');
  if (systemPromptTextInput.length > 200000) throw new Error('System prompt text is too long (maximum 200000 characters).');
  const preserveFields = [input.preserveIdeBase, input.preserveIdeContext, input.preserveIdeToolsPrompt];
  let validatedPreserve = undefined;
  for (const candidate of preserveFields) {
    if (candidate === undefined) continue;
    const value = boolean(candidate, true, 'Preserve IDE context / Preserve IDE base');
    if (validatedPreserve === undefined) validatedPreserve = value;
  }
  const preserveSource = input.preserveIdeBase !== undefined ? input.preserveIdeBase
    : input.preserveIdeContext !== undefined ? input.preserveIdeContext
      : input.preserveIdeToolsPrompt !== undefined ? input.preserveIdeToolsPrompt
        : previous?.preserveIdeBase !== undefined ? previous.preserveIdeBase
          : previous?.preserveIdeContext !== undefined ? previous.preserveIdeContext
            : previous?.preserveIdeToolsPrompt !== undefined ? previous.preserveIdeToolsPrompt
              : true;
  const parsedPreserveIdeBase = validatedPreserve !== undefined ? validatedPreserve : boolean(preserveSource, true, 'Preserve IDE context / Preserve IDE base');
  const preserveIdeBase = systemPromptPreset === 'custom' ? parsedPreserveIdeBase : true;
  const captureSystemPrompt = input.captureSystemPrompt === undefined
    ? previous?.captureSystemPrompt === true
    : boolean(input.captureSystemPrompt, false, 'Capture system prompt');
  return {
    name: text(input.name, 'Profile name', 100),
    baseUrl: normalizeBaseUrl(input.baseUrl),
    apiMode,
    enabled: boolean(input.enabled, true, 'Profile enabled'),
    icon: normalizeIconId(input.icon !== undefined ? input.icon : previous?.icon),
    timeoutMs: integer(input.timeoutMs ?? 180000, 5000, 600000, 'Timeout'),
    relay: validateRelay(input.relay === undefined ? previous?.relay : input.relay),
    spoofOpenCode,
    normalizeCompatState,
    systemPromptEnabled,
    systemPromptMode,
    systemPromptPreset,
    systemPromptText: systemPromptTextInput,
    preserveIdeBase,
    captureSystemPrompt,
  };
}

const profileRevision = profile => crypto.createHash('sha256').update(JSON.stringify(profile)).digest('hex');
const revisionError = () => new Error('This provider changed in another window. Close this editor and reopen it to load the latest settings.');
const newId = () => crypto.randomBytes(8).toString('hex');

function visibleProfiles(profiles) {
  return profiles.map(profile => {
    const { credentials, localProxyEnabled, upstreamProxy, upstreamDns, connectTarget, ...p } = profile;
    const prompt = normalizeSystemPromptSettings({
      enabled: p.systemPromptEnabled,
      mode: p.systemPromptMode,
      preset: p.systemPromptPreset,
      text: p.systemPromptText,
      preserveIdeBase: p.preserveIdeBase,
      preserveIdeContext: p.preserveIdeContext,
      preserveIdeToolsPrompt: p.preserveIdeToolsPrompt,
      capture: p.captureSystemPrompt,
    });
    if (p.systemPromptPreset === 'inherit') prompt.preset = 'inherit';
    const relay = validateRelay(p.relay);
    return { ...p, spoofOpenCode: p.spoofOpenCode === true, normalizeCompatState: false,
      systemPromptEnabled: prompt.enabled,
      systemPromptMode: prompt.mode,
      systemPromptPreset: prompt.preset,
      systemPromptText: prompt.text,
      preserveIdeBase: prompt.preserveIdeBase,
      preserveIdeContext: prompt.preserveIdeBase,
      captureSystemPrompt: prompt.capture,
      relay: { ...relay, proxyUrl: redactProxyUrl(relay.proxyUrl) },
      models: p.models.map(m => {
        const hasSampling = (m.temperature !== undefined && m.temperature !== '') || (m.topP !== undefined && m.topP !== '');
        const thinkingLevels = Array.isArray(m.thinkingLevels)
          ? THINKING_LEVEL_EFFORTS.filter(level => m.thinkingLevels.map(normalizeThinkingEffort).includes(level))
          : (m.supportsThinking === true ? [...LEGACY_THINKING_EFFORTS] : []);
        const supportsThinking = Array.isArray(m.thinkingLevels) ? thinkingLevels.length >= 2 : m.supportsThinking === true;
        return {
          ...m,
          icon: normalizeIconId(m.icon),
          parameterMode: m.parameterMode ?? 'auto',
          earlyCompaction: m.earlyCompaction === true,
          compactionPercent: m.compactionPercent ?? 80,
          advancedParameters: m.advancedParameters !== undefined ? m.advancedParameters === true : hasSampling,
          supportsThinking,
          thinkingLevels,
          ...modelRoleFlags(m),
          source: 'custom',
        };
      }),
      keyHint: p.keyHint || '', hasCredentials: Boolean(credentials), revision: profileRevision(profile) };
  });
}

function nextSlot(used) {
  let slot = 400;
  while (used.has(slot) && slot < 600) slot++;
  if (slot >= 600) throw new Error('The bridge supports up to 200 models.');
  used.add(slot);
  return slot;
}

class ConfigStore {
  constructor(safeStorage, directory = CONFIG_DIR) {
    this.safeStorage = safeStorage;
    this.directory = directory;
    this.file = path.join(directory, 'config.json');
  }

  read() {
    if (!fs.existsSync(this.file)) return { schemaVersion: 1, profiles: [] };
    const value = JSON.parse(fs.readFileSync(this.file, 'utf8').replace(/^\uFEFF/, ''));
    if (value.schemaVersion !== 1 || !Array.isArray(value.profiles)) throw new Error('Unsupported bridge configuration format.');
    return value;
  }

  secureAvailable() {
    return this.safeStorage.isEncryptionAvailable() && this.safeStorage.getSelectedStorageBackend?.() !== 'basic_text';
  }

  seal(value) {
    if (!this.secureAvailable()) throw new Error('OS credential encryption is unavailable. No secrets were saved.');
    return this.safeStorage.encryptString(JSON.stringify(value)).toString('base64');
  }

  unseal(profile) {
    if (!profile.credentials) return { apiKey: '', headers: {} };
    if (this.safeStorage.format && profile.credentialFormat !== this.safeStorage.format) throw new Error('This profile uses a different key storage format. Delete the profile and re-enter its key.');
    if (!this.secureAvailable()) throw new Error('OS credential encryption is unavailable.');
    return JSON.parse(this.safeStorage.decryptString(Buffer.from(profile.credentials, 'base64')));
  }

  list() {
    return visibleProfiles(this.read().profiles);
  }

  save(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Profile settings must be an object.');
    const config = this.read();
    const previous = config.profiles.find(p => p.id === input.id);
    if (input.id && !previous) throw new Error('Profile no longer exists. Refresh the window.');
    if (previous && input.revision !== profileRevision(previous)) throw revisionError();
    // Restore unchanged masked proxy credentials before validation so editing
    // unrelated profile fields never erases or corrupts the saved proxy URL.
    let effectiveInput = input;
    if (previous?.relay?.proxyUrl && input.relay && typeof input.relay === 'object' && !Array.isArray(input.relay)) {
      const incoming = typeof input.relay.proxyUrl === 'string' ? input.relay.proxyUrl.trim() : '';
      if (incoming && incoming === redactProxyUrl(previous.relay.proxyUrl)) {
        effectiveInput = { ...input, relay: { ...input.relay, proxyUrl: previous.relay.proxyUrl } };
      }
    }
    const settings = profileSettings(effectiveInput, previous);
    const used = new Set(config.profiles.filter(p => p.id !== input.id).flatMap(p => p.models.map(m => m.slot)));
    for (const m of previous?.models || []) used.add(m.slot);
    if (!Array.isArray(input.models) || input.models.length === 0) throw new Error('Add at least one model.');
    const seenIds = new Set();
    const models = input.models.map(m => {
      if (!m || typeof m !== 'object' || Array.isArray(m)) throw new Error('Model settings must be an object.');
      const old = previous?.models.find(item => item.id === m.id);
      if (m.id && !old) throw new Error('Unknown model ID.');
      if (old && seenIds.has(old.id)) throw new Error('Duplicate model entry.');
      if (old) seenIds.add(old.id);
      return validateModel(m, old, old ? old.slot : nextSlot(used));
    });
    if (input.apiKey !== undefined && typeof input.apiKey !== 'string') throw new Error('API key must be a string.');
    if (/[\r\n]/.test(input.apiKey || '')) throw new Error('API key contains a line break.');
    const { spoofOpenCode } = settings;
    const credentialsUnchanged = previous && !input.clearKey && !input.apiKey?.trim() && input.headers === undefined &&
      (previous.spoofOpenCode === true) === spoofOpenCode;
    let credentialSettings;
    if (credentialsUnchanged) {
      // Untouched ciphertext is not decrypted or resealed.
      credentialSettings = { credentials: previous.credentials, credentialFormat: previous.credentialFormat, keyHint: previous.keyHint || '' };
    } else {
      const oldSecrets = previous ? this.unseal(previous) : { apiKey: '', headers: {} };
      const apiKey = input.clearKey ? '' : (input.apiKey?.trim() || oldSecrets.apiKey);
      if (/[\r\n]/.test(apiKey)) throw new Error('API key contains a line break.');
      // Materialize the optional OpenCode compatibility headers so the
      // installed runtime and detached adapter can use them without an update.
      const headers = applyOpenCodeProfile(validateHeaders(input.headers === undefined ? oldSecrets.headers : input.headers), spoofOpenCode);
      credentialSettings = { credentials: this.seal({ apiKey, headers }), credentialFormat: this.safeStorage.format || 'test-storage',
        keyHint: apiKey ? `...${apiKey.slice(-4)}` : '' };
    }
    const profile = {
      id: previous?.id || newId(),
      ...settings,
      ...credentialSettings,
      models,
    };
    config.profiles = config.profiles.filter(p => p.id !== profile.id).concat(profile);
    atomicWrite(this.file, JSON.stringify(config, null, 2) + '\n');
    return this.list();
  }

  duplicate(id, revision) {
    const config = this.read();
    const previous = config.profiles.find(p => p.id === id);
    if (!previous) throw new Error('Profile no longer exists. Refresh the window.');
    if (revision !== undefined && revision !== profileRevision(previous)) throw revisionError();
    const used = new Set(config.profiles.flatMap(p => p.models.map(m => m.slot)));
    const profile = { ...previous, id: newId(), name: `${previous.name.slice(0, 93)} (copy)`,
      models: previous.models.map(m => validateModel(m, undefined, nextSlot(used))) };
    // Keep the encrypted blob on this machine without ever unsealing it.
    config.profiles.push(profile);
    atomicWrite(this.file, JSON.stringify(config, null, 2) + '\n');
    return this.list();
  }

  setModelFlags(profileId, modelId, flags = {}) {
    const config = this.read();
    const profile = config.profiles.find(p => p.id === profileId);
    if (!profile) throw new Error('Profile no longer exists. Refresh the window.');
    const target = (profile.models || []).find(m => String(m.id) === String(modelId));
    if (!target) throw new Error('Model no longer exists in this profile.');
    if (!flags || typeof flags !== 'object' || Array.isArray(flags)) throw new Error('Model flags must be an object.');
    const next = { ...target };
    for (const key of ['enabledInSelector', 'allowAsOrchestrator', 'allowAsExecutor']) {
      if (flags[key] !== undefined) {
        if (typeof flags[key] !== 'boolean') throw new Error(`${key} must be a boolean.`);
        next[key] = flags[key];
      }
    }
    const mergedFlags = modelRoleFlags(next, target);
    Object.assign(target, mergedFlags);
    atomicWrite(this.file, JSON.stringify(config, null, 2) + '\n');
    return this.list();
  }

  setModelsEnabled(profileId, modelIds, enabled, revision) {
    const config = this.read();
    const profile = config.profiles.find(p => p.id === profileId);
    if (!profile) throw new Error('Profile no longer exists. Refresh the window.');
    if (revision !== profileRevision(profile)) throw revisionError();
    if (!Array.isArray(modelIds) || modelIds.length === 0 || new Set(modelIds).size !== modelIds.length ||
        modelIds.some(id => typeof id !== 'string' || !profile.models.some(m => m.id === id))) {
      throw new Error('Select unique model IDs belonging to this profile.');
    }
    if (typeof enabled !== 'boolean') throw new Error('Model enabled must be a boolean.');
    const selected = new Set(modelIds);
    profile.models = profile.models.map(m => selected.has(m.id) ? { ...m, enabled } : m);
    atomicWrite(this.file, JSON.stringify(config, null, 2) + '\n');
    return this.list();
  }

  readBypass() {
    const config = this.read();
    return validateBypass(config.bypass, { tolerant: true });
  }

  saveBypass(input) {
    const config = this.read();
    const bypass = validateBypass(input);
    config.bypass = bypass;
    atomicWrite(this.file, JSON.stringify(config, null, 2) + '\n');
    return bypass;
  }

  readOrchestrator() {
    const config = this.read();
    return validateOrchestratorSettings(config.orchestrator, { tolerant: true });
  }

  saveOrchestrator(input) {
    const config = this.read();
    const orchestrator = validateOrchestratorSettings(input);
    config.orchestrator = orchestrator;
    atomicWrite(this.file, JSON.stringify(config, null, 2) + '\n');
    return orchestrator;
  }

  readGlobalSettings() {
    const config = this.read();
    return validateGlobalSettings(config.settings, { tolerant: true });
  }

  saveGlobalSettings(input) {
    const config = this.read();
    const settings = validateGlobalSettings(input);
    config.settings = settings;
    atomicWrite(this.file, JSON.stringify(config, null, 2) + '\n');
    return settings;
  }

  readSystemPrompt() {
    return this.readGlobalSettings().systemPrompt;
  }

  saveSystemPrompt(input) {
    const config = this.read();
    const current = validateGlobalSettings(config.settings, { tolerant: true });
    const changes = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const merged = { ...current.systemPrompt, ...changes };
    const settings = validateGlobalSettings({ ...current, systemPrompt: merged });
    config.settings = settings;
    atomicWrite(this.file, JSON.stringify(config, null, 2) + '\n');
    return settings.systemPrompt;
  }

  readDebugLogging() {
    return this.readGlobalSettings().debugLogging === true;
  }

  saveDebugLogging(enabled) {
    if (typeof enabled !== 'boolean') throw new Error('Debug logging setting must be a boolean.');
    const config = this.read();
    const current = validateGlobalSettings(config.settings, { tolerant: true });
    const settings = validateGlobalSettings({ ...current, debugLogging: enabled });
    config.settings = settings;
    atomicWrite(this.file, JSON.stringify(config, null, 2) + '\n');
    return settings.debugLogging;
  }

  readGeminiWeb() {
    const config = this.read();
    return validateGeminiWebSettings(config.geminiWeb, { tolerant: true });
  }

  saveGeminiWeb(input) {
    const config = this.read();
    const cur = validateGeminiWebSettings(config.geminiWeb, { tolerant: true });
    const patch = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const merged = {
      ...cur,
      ...patch,
      modelFlags: patch.modelFlags && typeof patch.modelFlags === 'object' && !Array.isArray(patch.modelFlags)
        ? { ...cur.modelFlags, ...patch.modelFlags }
        : cur.modelFlags,
    };
    const explicitSafetyProfile = patch.safety && typeof patch.safety === 'object' && typeof patch.safety.profile === 'string' && SAFETY_PROFILE_NAMES.includes(patch.safety.profile.trim().toLowerCase());
    if (!explicitSafetyProfile && typeof patch.safeMode === 'boolean') {
      const nextProfile = patch.safeMode === false ? 'fast' : (cur.safety?.profile === 'fast' ? 'balanced' : (cur.safety?.profile || 'balanced'));
      merged.safety = { ...(cur.safety || {}), ...(patch.safety && typeof patch.safety === 'object' ? patch.safety : {}), profile: nextProfile };
      merged.safeMode = nextProfile !== 'fast';
    } else if (patch.safety && typeof patch.safety === 'object') {
      merged.safety = { ...(cur.safety || {}), ...patch.safety };
    }
    const geminiWeb = validateGeminiWebSettings(merged);
    config.geminiWeb = geminiWeb;
    atomicWrite(this.file, JSON.stringify(config, null, 2) + '\n');
    return geminiWeb;
  }

  // Per-profile inheritance: profile.systemPromptPreset === 'inherit' falls back to global settings.
  resolveProfilePrompt(profile, globalPrompt) {
    const inherit = profile?.systemPromptPreset === 'inherit' || profile?.systemPromptEnabled === undefined && profile?.systemPromptPreset === undefined;
    const global = globalPrompt || this.readSystemPrompt();
    if (inherit) {
      if (profile?.systemPromptEnabled === false) {
        return { ...normalizeSystemPromptSettings(global), enabled: false };
      }
      return normalizeSystemPromptSettings({
        enabled: global.enabled === true && profile?.systemPromptEnabled !== false,
        mode: global.mode,
        preset: global.preset,
        text: global.text,
        preserveIdeBase: global.preserveIdeBase,
        capture: profile?.captureSystemPrompt === true || global.capture === true,
      });
    }
    return normalizeSystemPromptSettings({
      enabled: profile?.systemPromptEnabled,
      mode: profile?.systemPromptMode,
      preset: profile?.systemPromptPreset,
      text: profile?.systemPromptText,
      preserveIdeBase: profile?.preserveIdeBase,
      preserveIdeContext: profile?.preserveIdeContext,
      preserveIdeToolsPrompt: profile?.preserveIdeToolsPrompt,
      capture: profile?.captureSystemPrompt,
    });
  }

  exportSafe() {
    return require('./transfer.cjs').exportSafe(this.read().profiles);
  }

  importSafe(document) {
    return require('./transfer.cjs').importSafe(document, this);
  }

  // Transaction boundary used by transfer: validate and seal EVERY new profile
  // before a single write. Never use repeated save() calls for an import.
  _importProfiles(inputs) {
    if (!Array.isArray(inputs)) throw new Error('Imported profiles must be an array.');
    const config = this.read();
    if (inputs.length === 0) return this.list();
    const used = new Set(config.profiles.flatMap(p => p.models.map(m => m.slot)));
    const additions = inputs.map(input => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Profile settings must be an object.');
      const settings = profileSettings(input);
      if (!Array.isArray(input.models) || input.models.length === 0) throw new Error('Add at least one model.');
      const models = input.models.map(m => validateModel(m, undefined, nextSlot(used)));
      return { id: newId(), ...settings, models };
    });
    // Encryption failures must also leave the existing file untouched.
    for (const profile of additions) {
      profile.credentials = this.seal({ apiKey: '', headers: applyOpenCodeProfile({}, profile.spoofOpenCode === true) });
      profile.credentialFormat = this.safeStorage.format || 'test-storage';
      profile.keyHint = '';
    }
    config.profiles.push(...additions);
    // Also validate the result projection before committing: a malformed legacy
    // row must not cause a post-write error that looks like a failed import.
    const result = visibleProfiles(config.profiles);
    atomicWrite(this.file, JSON.stringify(config, null, 2) + '\n');
    return result;
  }

  remove(id) {
    const config = this.read();
    config.profiles = config.profiles.filter(p => p.id !== id);
    atomicWrite(this.file, JSON.stringify(config, null, 2) + '\n');
    return this.list();
  }

  resolveProfileModel(profile, model, context = null) {
    if (!profile || !model) return null;
    const secrets = context?.secrets || this.unseal(profile);
    const spoofOpenCode = profile.spoofOpenCode === true;
    const headers = context?.headers || applyOpenCodeProfile(validateHeaders(secrets.headers), spoofOpenCode);
    const prompt = context?.prompt || this.resolveProfilePrompt(profile);
    const hasSampling = (model.temperature !== undefined && model.temperature !== '') || (model.topP !== undefined && model.topP !== '');
    const thinkingLevels = Array.isArray(model.thinkingLevels)
      ? THINKING_LEVEL_EFFORTS.filter(level => model.thinkingLevels.map(normalizeThinkingEffort).includes(level))
      : (model.supportsThinking === true ? [...LEGACY_THINKING_EFFORTS] : []);
    const supportsThinking = Array.isArray(model.thinkingLevels) ? thinkingLevels.length >= 2 : model.supportsThinking === true;
    return {
      ...model,
      icon: normalizeIconId(model.icon && model.icon !== 'auto' ? model.icon : profile.icon),
      profileId: profile.id,
      ...modelRoleFlags(model),
      source: 'custom',
      parameterMode: model.parameterMode ?? 'auto',
      advancedParameters: model.advancedParameters !== undefined ? model.advancedParameters === true : hasSampling,
      supportsThinking,
      thinkingLevels,
      earlyCompaction: model.earlyCompaction === true,
      compactionPercent: model.compactionPercent ?? 80,
      profileId: profile.id,
      profileName: profile.name,
      baseUrl: normalizeBaseUrl(profile.baseUrl),
      apiMode: profile.apiMode,
      timeoutMs: profile.timeoutMs,
      spoofOpenCode,
      systemPromptEnabled: prompt.enabled,
      systemPromptMode: prompt.mode,
      systemPromptPreset: prompt.preset,
      systemPromptText: prompt.text,
      preserveIdeBase: prompt.preserveIdeBase,
      preserveIdeContext: prompt.preserveIdeBase,
      captureSystemPrompt: prompt.capture,
      relay: validateRelay(profile.relay),
      apiKey: secrets.apiKey,
      headers: { ...headers },
    };
  }

  // Diagnostics may explicitly check a disabled provider/model without mutating saved state.
  resolvedModel(profileId, modelId) {
    const profile = this.read().profiles.find(p => p.id === profileId);
    if (!profile) throw new Error('Save the model first.');
    const model = profile.models.find(m => m.id === modelId);
    if (!model) throw new Error('Save the model first.');
    return this.resolveProfileModel(profile, model);
  }

  resolvedModels() {
    const source = fs.existsSync(this.file) ? fs.readFileSync(this.file, 'utf8') : '';
    const webCacheFile = path.join(this.directory, 'gemini-web-models.json');
    const webSource = fs.existsSync(webCacheFile) ? fs.readFileSync(webCacheFile, 'utf8') : '';
    const cacheKey = source + '\0' + webSource;
    if (this.resolvedCache?.source === cacheKey) return this.resolvedCache.models;
    const config = this.read();
    const models = config.profiles.filter(p => p.enabled).flatMap(p => {
      const secrets = this.unseal(p);
      const spoofOpenCode = p.spoofOpenCode === true;
      const context = {
        secrets,
        headers: applyOpenCodeProfile(validateHeaders(secrets.headers), spoofOpenCode),
        prompt: this.resolveProfilePrompt(p),
        spoofOpenCode,
      };
      return p.models.filter(m => m.enabled).map(m => this.resolveProfileModel(p, m, context));
    });
    const gweb = validateGeminiWebSettings(config.geminiWeb, { tolerant: true });
    if (gweb.enabled === true) {
      const usedSlots = new Set(models.map(m => Number(m.slot)).filter(n => Number.isInteger(n) && n > 0));
      const allocWebSlot = () => {
        const s = nextWebSlot(usedSlots);
        usedSlots.add(s);
        return s;
      };
      const webCache = readGeminiWebModelsCache(this.directory);
      for (const wm of webCache.models) {
        if (!wm || wm.locked === true || wm.enabled === false) continue;
        const thinkingLevels = THINKING_LEVEL_EFFORTS.filter(level =>
          (Array.isArray(wm.efforts) ? wm.efforts : []).map(normalizeThinkingEffort).includes(level)
        );
        const supportsThinking = thinkingLevels.length >= 2;
        const thinkingSlots = {};
        if (supportsThinking) {
          for (const lvl of thinkingLevels) thinkingSlots[lvl] = allocWebSlot();
        }
        const baseSlot = allocWebSlot();
        const defaultEffort = thinkingLevels.includes('high') ? 'high' : (thinkingLevels.includes('medium') ? 'medium' : (thinkingLevels[0] || ''));
        const flags = gweb.modelFlags?.[wm.id] || {};
        const enabledInSelector = flags.enabledInSelector !== false;
        const allowAsOrchestrator = flags.allowAsOrchestrator !== false;
        const allowAsExecutor = flags.allowAsExecutor !== false;
        const displayLabel = /\(\s*web\s*\)/i.test(wm.label) ? wm.label : `${wm.label} (Web)`;
        models.push({
          id: wm.id,
          slot: baseSlot,
          thinkingSlots,
          model: wm.id,
          webName: wm.webName || wm.label,
          webEfforts: Array.isArray(wm.efforts) ? [...wm.efforts] : [],
          label: displayLabel,
          icon: 'gemini-web',
          profileId: 'google-web',
          profileName: 'Google Web',
          source: 'gemini-web',
          enabled: true,
          enabledInSelector,
          allowAsOrchestrator,
          allowAsExecutor,
          roles: ['chat', ...(allowAsExecutor ? ['executor'] : []), ...(allowAsOrchestrator ? ['orchestrator'] : [])],
          contextWindow: 1000000,
          maxOutputTokens: 65536,
          reasoningEffort: defaultEffort,
          tokenParameter: 'auto',
          parameterMode: 'auto',
          advancedParameters: false,
          supportsImages: true,
          supportsThinking,
          thinkingLevels,
          earlyCompaction: false,
          compactionPercent: 80,
          apiMode: 'chat',
          baseUrl: 'https://gemini.google.com/app',
          timeoutMs: 180000,
          relay: { enabled: false, proxyMode: 'direct', proxyUrl: '', forceStream: false, filterPlaceholders: false, timeoutMs: 180000 },
          apiKey: '',
          headers: {},
        });
      }
    }
    this.resolvedCache = { source: cacheKey, models };
    return models;
  }
}

module.exports = { MAX_CONTEXT_WINDOW, ConfigStore, CONFIG_DIR, LOGS_DIR, BACKUPS_DIR, RUNTIME_DIR, runtimeDir: dataDirs.runtimeDir, GLOBAL_SETTINGS_DEFAULTS, GEMINI_WEB_DEFAULTS, SYSTEM_PROMPT_RULE_LIMIT, OPENCODE_USER_AGENT, API_MODES, BYPASS_DEFAULTS, BYPASS_MODES, applyOpenCodeProfile, atomicWrite, normalizeBaseUrl, endpoint, validateHeaders, validateModel, validateRelay,
  validateBypass, readBypassConfig, validateOrchestratorSettings, readOrchestratorConfig, validateModelRoles, validateGlobalSystemPrompt, validateGlobalSettings, readGlobalSettingsConfig, validateGeminiWebSettings, readGeminiWebConfig, redactProxyUrl, normalizeProxyUrl };
