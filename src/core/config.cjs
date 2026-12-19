'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { normalizeUpstreamProxy, redactUpstreamProxy } = require('./upstream-proxy.cjs');
const { normalizeDnsServers } = require('./dns-router.cjs');
const { normalizeSystemPromptPreset, normalizeSystemPromptSettings, isKnownSystemPromptPreset } = require('./system-prompt.cjs');

const CONFIG_DIR = path.join(os.homedir(), '.antigravity-openai-bridge');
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
  if (!['direct', 'system', 'custom'].includes(proxyMode)) throw new Error('Invalid relay proxy mode.');
  if (input.proxyUrl !== undefined && typeof input.proxyUrl !== 'string') throw new Error('Relay proxy URL must be a string.');
  let proxyUrl = (input.proxyUrl ?? '').trim();
  if (proxyUrl) {
    let url;
    try { url = new URL(proxyUrl); } catch { throw new Error('Use an HTTP or HTTPS loopback proxy URL without credentials, a path, a query, or a fragment.'); }
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if (!['http:', 'https:'].includes(url.protocol) || !local || url.username || url.password ||
        /[@?#\x00-\x20\x7f]/.test(proxyUrl) || url.pathname !== '/') {
      throw new Error('Use an HTTP or HTTPS loopback proxy URL without credentials, a path, a query, or a fragment.');
    }
    proxyUrl = url.origin;
  }
  if (proxyMode === 'custom' && !proxyUrl) throw new Error('A custom relay proxy requires a loopback proxy URL.');
  // Whitelist only settings: no per-request destination, headers, or relay token.
  return {
    enabled: boolean(input.enabled, false, 'Relay enabled'),
    proxyMode, proxyUrl,
    forceStream: boolean(input.forceStream, false, 'Force stream'),
    filterPlaceholders: boolean(input.filterPlaceholders, false, 'Filter placeholders'),
    timeoutMs: integer(input.timeoutMs === undefined ? 180000 : input.timeoutMs, 5000, 600000, 'Relay timeout'),
  };
}

function validateModel(input, previous, slot) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Model settings must be an object.');
  const contextWindow = integer(input.contextWindow ?? 128000, 4096, 4000000, 'Context window');
  const maxOutputTokens = integer(input.maxOutputTokens ?? 8192, 256, Math.floor(contextWindow / 2), 'Output tokens');
  const earlyCompaction = boolean(input.earlyCompaction, previous?.earlyCompaction === true, 'Early compaction');
  const compactionPercent = integer(input.compactionPercent === undefined ? previous?.compactionPercent ?? 70 : input.compactionPercent,
    50, 95, 'Compaction percent');
  if (earlyCompaction && Math.max(4096, Math.floor(contextWindow * compactionPercent / 100)) <= maxOutputTokens) {
    throw new Error('Early compaction budget must exceed maximum output tokens. Increase the percentage or lower the output budget.');
  }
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
  return {
    id: previous?.id || crypto.randomBytes(8).toString('hex'),
    slot: previous?.slot ?? slot,
    model: text(input.model, 'Model ID', 300),
    label: text(input.label || input.model, 'Model label', 120),
    contextWindow, maxOutputTokens, reasoningEffort, tokenParameter, parameterMode,
    earlyCompaction, compactionPercent,
    ...(temperature === undefined ? {} : { temperature }),
    ...(topP === undefined ? {} : { topP }),
    ...(presetId === undefined ? {} : { presetId }),
    supportsImages: boolean(input.supportsImages, false, 'Image support'),
    enabled: boolean(input.enabled, true, 'Model enabled'),
  };
}

function validateUpstreamProxy(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new Error('Upstream proxy must be a string.');
  if (!value.trim()) return '';
  return normalizeUpstreamProxy(value);
}

function validateUpstreamDns(value) {
  if (value === undefined || value === null || value === '') return '';
  const servers = normalizeDnsServers(value);
  return servers.join(',');
}

function validateConnectTarget(value) {
  if (value === undefined || value === null || value === '') return {};
  if (typeof value === 'string') {
    const raw = value.trim();
    if (!raw) return {};
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch {
      parsed = {};
      for (const pair of raw.split(/[,\n;]+/)) {
        if (!pair.trim()) continue;
        const index = pair.indexOf('=');
        if (index < 1) throw new Error('Connect target mapping must be a JSON object or host=target pairs.');
        parsed[pair.slice(0, index).trim()] = pair.slice(index + 1).trim();
      }
    }
    value = parsed;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Connect target mapping must be an object.');
  }
  const result = {};
  for (const [key, val] of Object.entries(value)) {
    if (typeof key !== 'string' || !key.trim() || key.trim().length > 255 || /[\x00-\x1f\x7f\s/\\@?#]/.test(key.trim())) {
      throw new Error('Connect target source host is invalid.');
    }
    if (typeof val !== 'string' || !val.trim() || val.trim().length > 255 || /[\x00-\x1f\x7f\s/\\@?#]/.test(val.trim())) {
      throw new Error('Connect target destination is invalid.');
    }
    result[key.trim()] = val.trim();
  }
  return result;
}

function profileSettings(input, previous) {
  const rawApiMode = input.apiMode ?? 'chat';
  const apiMode = rawApiMode === 'anthropic-messages' ? 'anthropic' : rawApiMode;
  if (!API_MODES.includes(apiMode)) throw new Error('Invalid API mode.');
  const spoofOpenCode = input.spoofOpenCode === undefined
    ? previous?.spoofOpenCode === true
    : boolean(input.spoofOpenCode, false, 'OpenCode compatibility profile');
  const normalizeCompatState = input.normalizeCompatState === undefined
    ? previous?.normalizeCompatState === true
    : boolean(input.normalizeCompatState, false, 'Client state compatibility normalization');
  const nestedLocalProxy = input.localProxy && typeof input.localProxy === 'object' && !Array.isArray(input.localProxy)
    ? input.localProxy : {};
  const localProxyEnabled = input.localProxyEnabled !== undefined
    ? boolean(input.localProxyEnabled, false, 'Local proxy bridge')
    : typeof input.localProxy === 'boolean'
      ? boolean(input.localProxy, false, 'Local proxy bridge')
      : nestedLocalProxy.enabled !== undefined
        ? boolean(nestedLocalProxy.enabled, false, 'Local proxy bridge')
        : previous?.localProxyEnabled === true;
  const upstreamProxyInput = input.upstreamProxy !== undefined ? input.upstreamProxy
    : nestedLocalProxy.upstreamProxy !== undefined ? nestedLocalProxy.upstreamProxy : previous?.upstreamProxy;
  const upstreamDnsInput = input.upstreamDns !== undefined ? input.upstreamDns
    : nestedLocalProxy.upstreamDns !== undefined ? nestedLocalProxy.upstreamDns
      : nestedLocalProxy.dns !== undefined ? nestedLocalProxy.dns : previous?.upstreamDns;
  const connectTargetInput = input.connectTarget !== undefined ? input.connectTarget
    : nestedLocalProxy.connectTarget !== undefined ? nestedLocalProxy.connectTarget : previous?.connectTarget;
  const rawSystemPromptMode = input.systemPromptMode === undefined
    ? (previous?.systemPromptMode === undefined ? 'append' : previous.systemPromptMode)
    : input.systemPromptMode;
  if (!['off', 'append', 'replace'].includes(rawSystemPromptMode)) {
    throw new Error('Invalid system prompt mode.');
  }
  const systemPromptMode = rawSystemPromptMode === 'off' ? 'append' : rawSystemPromptMode;
  const rawSystemPromptEnabled = input.systemPromptEnabled;
  let systemPromptEnabled;
  if (rawSystemPromptMode === 'off') {
    systemPromptEnabled = false;
  } else if (rawSystemPromptEnabled !== undefined) {
    systemPromptEnabled = boolean(rawSystemPromptEnabled, false, 'Enable system prompt');
  } else if (input.systemPromptMode === 'append' || input.systemPromptMode === 'replace') {
    systemPromptEnabled = true;
  } else if (previous?.systemPromptEnabled !== undefined) {
    systemPromptEnabled = previous.systemPromptEnabled === true;
  } else if (previous?.systemPromptMode === 'append' || previous?.systemPromptMode === 'replace') {
    systemPromptEnabled = true;
  } else {
    systemPromptEnabled = false;
  }
  const rawSystemPromptPreset = input.systemPromptPreset === undefined
    ? (previous?.systemPromptPreset || 'custom')
    : input.systemPromptPreset;
  if (!isKnownSystemPromptPreset(rawSystemPromptPreset)) {
    throw new Error('Invalid system prompt preset.');
  }
  const systemPromptPreset = normalizeSystemPromptPreset(rawSystemPromptPreset);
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
    timeoutMs: integer(input.timeoutMs ?? 180000, 5000, 600000, 'Timeout'),
    relay: validateRelay(input.relay === undefined ? previous?.relay : input.relay),
    spoofOpenCode,
    normalizeCompatState,
    localProxyEnabled,
    upstreamProxy: validateUpstreamProxy(upstreamProxyInput),
    upstreamDns: validateUpstreamDns(upstreamDnsInput),
    connectTarget: validateConnectTarget(connectTargetInput),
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

function safeVisibleNetwork(profile) {
  let upstreamProxy = '';
  try { upstreamProxy = validateUpstreamProxy(profile.upstreamProxy); } catch { upstreamProxy = ''; }
  let upstreamDns = '';
  try { upstreamDns = validateUpstreamDns(profile.upstreamDns); } catch { upstreamDns = ''; }
  let connectTarget = {};
  try { connectTarget = validateConnectTarget(profile.connectTarget); } catch { connectTarget = {}; }
  return { localProxyEnabled: profile.localProxyEnabled === true, upstreamProxy, upstreamDns, connectTarget };
}

function visibleProfiles(profiles) {
  return profiles.map(profile => {
    const { credentials, ...p } = profile;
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
    return { ...p, spoofOpenCode: p.spoofOpenCode === true, normalizeCompatState: p.normalizeCompatState === true,
      systemPromptEnabled: prompt.enabled,
      systemPromptMode: prompt.mode,
      systemPromptPreset: prompt.preset,
      systemPromptText: prompt.text,
      preserveIdeBase: prompt.preserveIdeBase,
      preserveIdeContext: prompt.preserveIdeBase,
      captureSystemPrompt: prompt.capture,
      ...safeVisibleNetwork(p), relay: validateRelay(p.relay),
      models: p.models.map(m => ({ ...m, parameterMode: m.parameterMode ?? 'auto', earlyCompaction: m.earlyCompaction === true, compactionPercent: m.compactionPercent ?? 70 })),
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
    const settings = profileSettings(input, previous);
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

  readUpstreamProxy() {
    return require('./upstream-proxy.cjs').readUpstreamProxy(this.directory);
  }

  saveUpstreamProxy(value) {
    return require('./upstream-proxy.cjs').saveUpstreamProxy(this.directory, value);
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

  resolvedModels() {
    const source = fs.existsSync(this.file) ? fs.readFileSync(this.file, 'utf8') : '';
    if (this.resolvedCache?.source === source) return this.resolvedCache.models;
    const models = this.read().profiles.filter(p => p.enabled).flatMap(p => {
      const secrets = this.unseal(p);
      const spoofOpenCode = p.spoofOpenCode === true;
      const normalizeCompatState = p.normalizeCompatState === true;
      const headers = applyOpenCodeProfile(validateHeaders(secrets.headers), spoofOpenCode);
      const network = safeVisibleNetwork(p);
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
      return p.models.filter(m => m.enabled).map(m => ({ ...m, parameterMode: m.parameterMode ?? 'auto', earlyCompaction: m.earlyCompaction === true, compactionPercent: m.compactionPercent ?? 70, profileId: p.id, profileName: p.name,
        baseUrl: normalizeBaseUrl(p.baseUrl), apiMode: p.apiMode, timeoutMs: p.timeoutMs, spoofOpenCode, normalizeCompatState,
        systemPromptEnabled: prompt.enabled,
        systemPromptMode: prompt.mode,
        systemPromptPreset: prompt.preset,
        systemPromptText: prompt.text,
        preserveIdeBase: prompt.preserveIdeBase,
        preserveIdeContext: prompt.preserveIdeBase,
        captureSystemPrompt: prompt.capture,
        ...network, relay: validateRelay(p.relay), apiKey: secrets.apiKey, headers: { ...headers } }));
    });
    this.resolvedCache = { source, models };
    return models;
  }
}

module.exports = { ConfigStore, CONFIG_DIR, OPENCODE_USER_AGENT, API_MODES, applyOpenCodeProfile, atomicWrite, normalizeBaseUrl, endpoint, validateHeaders, validateModel, validateRelay,
  validateUpstreamProxy, validateUpstreamDns, validateConnectTarget, redactUpstreamProxy };
