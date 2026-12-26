'use strict';

const { normalizeBaseUrl, validateModel, validateRelay } = require('./config.cjs');
const { redactProxyUrl } = require('./net-proxy.cjs');
const { normalizeSystemPromptSettings, isKnownSystemPromptPreset, normalizeSystemPromptPreset } = require('./system-prompt.cjs');

const FORMAT = 'antigravity-bridge-profiles';
const VERSION = 1;
// An unfamiliar path can be a legacy relay token, remote API key, tenant ID,
// or deployment identifier. There is no safe way to guess: report and stop.
const PUBLIC_API_PATHS = new Set(['', '/', '/v1', '/v2', '/v1beta', '/v1beta1', '/openai', '/openai/v1',
  '/api', '/api/v0', '/api/v1', '/api/v2', '/api/openai/v1', '/v1beta/openai', '/v1beta1/openai']);

function record(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object.`);
  return value;
}

function safeText(value, label, max) {
  if (typeof value !== 'string') throw new Error(`${label} must be a string.`);
  const result = value.trim();
  if (!result || result.length > max || /[\x00-\x1f\x7f]/.test(result)) throw new Error(`Invalid ${label.toLowerCase()}.`);
  return result;
}

function safeBaseUrl(value) {
  try {
    if (typeof value !== 'string' || value.length > 2048 || /[\x00-\x20\x7f\\]/.test(value.trim()) || /[@?#]/.test(value)) throw new Error();
    const url = normalizeBaseUrl(value);
    if (!PUBLIC_API_PATHS.has(new URL(url).pathname)) throw new Error();
    return url;
  } catch {
    // Never echo a potentially secret URL into a dialog or log.
    throw new Error('This profile URL cannot be safely shared. Use a public API base path without credentials, identifiers, or relay tokens.');
  }
}

function safeBoolean(value, fallback, label) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new Error(`${label} must be a boolean.`);
  return value;
}

function safeTimeout(value) {
  const timeout = value ?? 180000;
  if (typeof timeout !== 'number' || !Number.isSafeInteger(timeout) || timeout < 5000 || timeout > 600000) {
    throw new Error('Timeout must be an integer from 5000 to 600000.');
  }
  return timeout;
}

function projectModel(input) {
  record(input, 'Model settings');
  // Pass only named settings, never IDs, slots, headers or arbitrary request JSON.
  const candidate = {
    model: safeText(input.model, 'Model ID', 300),
    label: input.label === undefined ? undefined : safeText(input.label, 'Model label', 120),
    contextWindow: input.contextWindow,
    ...(input.detectedContextWindow !== undefined ? { detectedContextWindow: input.detectedContextWindow } : {}),
    maxOutputTokens: input.maxOutputTokens,
    earlyCompaction: input.earlyCompaction,
    compactionPercent: input.compactionPercent,
    reasoningEffort: input.reasoningEffort,
    tokenParameter: input.tokenParameter,
    parameterMode: input.parameterMode,
    temperature: input.temperature,
    topP: input.topP,
    presetId: input.presetId,
    supportsImages: input.supportsImages,
    supportsThinking: input.supportsThinking,
    thinkingLevels: input.thinkingLevels,
    advancedParameters: input.advancedParameters,
    enabled: input.enabled,
    enabledInSelector: input.enabledInSelector,
    allowAsOrchestrator: input.allowAsOrchestrator,
    allowAsExecutor: input.allowAsExecutor,
    roles: input.roles !== undefined ? input.roles : input.nativeRoles,
  };
  const { id, slot, ...model } = validateModel(candidate, undefined, undefined);
  return model;
}

function projectProfile(input) {
  record(input, 'Profile settings');
  const rawApiMode = input.apiMode ?? 'chat';
  const apiMode = rawApiMode === 'anthropic-messages' ? 'anthropic' : rawApiMode;
  if (!['chat', 'responses', 'anthropic'].includes(apiMode)) throw new Error('Invalid API mode.');
  if (!Array.isArray(input.models) || input.models.length === 0 || input.models.length > 200) {
    throw new Error('A shared profile must contain from 1 to 200 models.');
  }
  if (input.systemPromptMode !== undefined && !['off', 'append', 'replace'].includes(input.systemPromptMode)) {
    throw new Error('Invalid system prompt mode.');
  }
  if (input.systemPromptPreset !== undefined && !isKnownSystemPromptPreset(input.systemPromptPreset)) {
    throw new Error('Invalid system prompt preset.');
  }
  const systemPromptText = input.systemPromptText === undefined ? '' : input.systemPromptText;
  if (typeof systemPromptText !== 'string' || systemPromptText.length > 200000) throw new Error('Invalid system prompt text.');
  const systemPromptEnabled = safeBoolean(input.systemPromptEnabled,
    input.systemPromptMode === 'append' || input.systemPromptMode === 'replace', 'Enable system prompt');
  const preserveSource = input.preserveIdeBase !== undefined ? input.preserveIdeBase
    : input.preserveIdeContext !== undefined ? input.preserveIdeContext
      : input.preserveIdeToolsPrompt !== undefined ? input.preserveIdeToolsPrompt : true;
  const preserveIdeBase = safeBoolean(preserveSource, true, 'Preserve IDE context / Preserve IDE base');
  const captureSystemPrompt = safeBoolean(input.captureSystemPrompt, false, 'Capture system prompt');
  const systemPromptPreset = normalizeSystemPromptPreset(input.systemPromptPreset);
  const prompt = normalizeSystemPromptSettings({
    enabled: input.systemPromptEnabled === undefined ? systemPromptEnabled : input.systemPromptEnabled,
    mode: input.systemPromptMode,
    preset: systemPromptPreset,
    text: systemPromptText,
    preserveIdeBase: systemPromptPreset === 'custom' ? preserveIdeBase : true,
    capture: captureSystemPrompt,
  });
  return {
    name: safeText(input.name, 'Profile name', 100),
    baseUrl: safeBaseUrl(input.baseUrl),
    apiMode,
    enabled: safeBoolean(input.enabled, true, 'Profile enabled'),
    spoofOpenCode: safeBoolean(input.spoofOpenCode, false, 'OpenCode compatibility profile'),
    normalizeCompatState: safeBoolean(input.normalizeCompatState, false, 'Client state compatibility normalization'),
    timeoutMs: safeTimeout(input.timeoutMs),
    systemPromptEnabled: prompt.enabled,
    systemPromptMode: prompt.mode,
    systemPromptPreset: prompt.preset,
    systemPromptText: prompt.text,
    preserveIdeBase: prompt.preserveIdeBase,
    preserveIdeContext: prompt.preserveIdeBase,
    captureSystemPrompt: prompt.capture,
    // validateRelay accepts http(s)/socks5 proxy URLs; profiles are exported with
    // masked proxy credentials so passwords never leave the machine. Already
    // masked preset exports are validated with a placeholder username.
    relay: (() => {
      const rawRelay = input.relay && typeof input.relay === 'object' && !Array.isArray(input.relay) ? input.relay : {};
      const rawUrl = typeof rawRelay.proxyUrl === 'string' ? rawRelay.proxyUrl.trim() : '';
      const masked = /^[a-z][a-z0-9+.-]*:\/\/\*\*\*@/i.test(rawUrl);
      const candidate = masked ? rawUrl.replace(/^(\s*[a-z][a-z0-9+.-]*:\/\/)\*\*\*@/i, '$1mask@') : rawUrl;
      const relay = validateRelay({ ...rawRelay, proxyUrl: candidate });
      return { ...relay, proxyUrl: redactProxyUrl(relay.proxyUrl) };
    })(),
    models: input.models.map(projectModel),
  };
}

function exportSafe(profiles) {
  if (!Array.isArray(profiles) || profiles.length > 200) throw new Error('Profiles must be an array of at most 200 profiles.');
  const projected = profiles.map(projectProfile);
  if (projected.reduce((count, p) => count + p.models.length, 0) > 200) throw new Error('The bridge supports up to 200 models.');
  return { format: FORMAT, version: VERSION, profiles: projected };
}

function importSafe(document, store) {
  record(document, 'Import document');
  if (document.format !== FORMAT || document.version !== VERSION || !Array.isArray(document.profiles)) {
    throw new Error('Unsupported bridge profiles format.');
  }
  if (!store || typeof store._importProfiles !== 'function') throw new Error('A transactional ConfigStore is required.');
  // Re-project even purportedly safe documents. Credentials, keys, hints,
  // transport headers, IDs and unknown properties are dropped, never copied.
  const profiles = exportSafe(document.profiles).profiles;
  return store._importProfiles(profiles);
}

module.exports = { exportSafe, importSafe, projectProfile };
