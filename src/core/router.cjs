'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { once } = require('node:events');
const { endpoint, OPENCODE_USER_AGENT } = require('./config.cjs');
const { request, decodeStream, readLimited, parseSSE } = require('./transport.cjs');
const { systemProxy, resolveGoogleRouting } = require('./system-proxy.cjs');
const { compressResponsesInput } = require('./turn-guard.cjs');
const { normalizeCompatFlags, normalizeProviderError, extractProviderErrorDetail } = require('./compat-errors.cjs');
const { slug, matchesModel, thinkingEffortFromModelId, thinkingEffortForModelId, baseThinkingModelId, activeThinkingLevels, THINKING_LEVELS, allocateCatalogSlots, mergeCatalog, computeEffectiveOrchestratorWindow, normalizeThinkingEffort, toChatRequest, toResponsesRequest, fromChatResponse, fromResponsesResponse, StreamTranslator } = require('./protocol.cjs');
const { anthropicHeaders, toAnthropicRequest, fromAnthropicResponse, AnthropicStreamTranslator } = require('./anthropic-protocol.cjs');
const { normalizeGoogleSystemPromptSettings, applyGoogleSystemPrompt, applySystemPrompt, extractGoogleSystemPromptText, captureSystemPrompt, normalizeSystemPromptSettings } = require('./system-prompt.cjs');
const { validateGlobalSettings, readGlobalSettingsConfig } = require('./config.cjs');
const { CONFIG_DIR } = require('./config.cjs');
const { DEFAULT_ROLE_LISTS, DEFAULT_ORCHESTRATOR_MODEL_ID, DEFAULT_ORCHESTRATOR_EFFORT, modelHasRole, isOrchestratorModeSlot, isDefaultPlannerFallbackSlot, matchesModelReference, slotMatchesRequest, parseExecutorSlots, validateOrchestratorSettings, readOrchestratorConfig, resolveExecutorOverride, mergeFetchConfigRoles, mergeListExperimentsRoles, createRoutingLogger } = require('./orchestrator.cjs');
const { validateGeminiWebSettings, readGeminiWebConfig } = require('./config.cjs');
const { GeminiWebBridge, readGeminiWebModelsCache, readGeminiWebUsageCache } = require('./gemini-web/bridge.cjs');
const { scanChromiumBrowsers, validateBrowserExecutable } = require('./gemini-web/browser.cjs');
const { execFile } = require('node:child_process');
const {
  FALLBACK_NATIVE_MODELS,
  isPlaceholderModelId,
  extractNativeModelsFromCatalog,
  mergeNativeCatalog,
  loadNativeModelCache,
  saveNativeModelCache,
  resolveUpstreamNativeModel,
} = require('./native-models.cjs');
const fs = require('node:fs');
const path = require('node:path');
const { defaultLogger, redactUrl, sanitizeHeaders, redactText } = require('./logger.cjs');
const dataDirs = require('./data-dir.cjs');
const { createChatStatsStore, extractQuotaBucketsFromPayload, readAntigravityConversationIds, sanitizeChatId: safeChatIdForStats } = require('./chat-stats.cjs');

const GOOGLE_PROMPT_FILE = 'google-system-prompt.json';
const DISCOVERED_MODEL_ID = /^(?:projects\/[A-Za-z0-9._-]+\/models\/[A-Za-z0-9._-]+|models\/(?:gemini-\d[A-Za-z0-9._-]*|gemini-(?:pro|flash|ultra|exp|nano|lite|thinking)[A-Za-z0-9._-]*|MODEL_(?:PLACEHOLDER_M\d+|GOOGLE_[A-Z0-9_]+|GEMINI_[A-Z0-9_]+|CLAUDE_[A-Z0-9_]+|OPENAI_[A-Z0-9_]+))|gemini-\d[A-Za-z0-9._-]*|gemini-(?:pro|flash|ultra|exp|nano|lite|thinking)[A-Za-z0-9._-]*|MODEL_(?:PLACEHOLDER_M\d+|GOOGLE_[A-Z0-9_]+|GEMINI_[A-Z0-9_]+|CLAUDE_[A-Z0-9_]+|OPENAI_[A-Z0-9_]+))$/i;

function validateDiscoveredModelId(value) {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  if (!id || id.length > 300 || id.startsWith('-') || id.includes('..') || /[\x00-\x20\x7f]/.test(id)) return null;
  return DISCOVERED_MODEL_ID.test(id) ? id : null;
}

function extractDiscoveredModels(document) {
  const found = new Map();
  const visited = new Set();
  let nodes = 0;
  const visit = (value, depth = 0) => {
    if (!value || typeof value !== 'object' || depth > 12 || nodes++ > 20000 || visited.has(value)) return;
    visited.add(value);
    if (Array.isArray(value)) { for (const item of value) visit(item, depth + 1); return; }
    const id = validateDiscoveredModelId(value.model || value.modelId || value.model_id || value.name);
    if (id) {
      const label = [value.displayName, value.display_name, value.label].find(item => typeof item === 'string' && item.length <= 160 && !/[\x00-\x1f\x7f]/.test(item));
      const old = found.get(id) || { id, labels: [] };
      if (label && !old.labels.includes(label.trim()) && old.labels.length < 8) old.labels.push(label.trim());
      found.set(id, old);
    }
    for (const [key, child] of Object.entries(value)) {
      if (/token|secret|credential|authorization|api.?key|cookie|header/i.test(key)) continue;
      visit(child, depth + 1);
    }
  };
  visit(document);
  return [...found.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function googleViewFromUnified(systemPrompt, directory) {
  const sp = systemPrompt && typeof systemPrompt === 'object' ? systemPrompt : {};
  return normalizeGoogleSystemPromptSettings({
    googleEnabled: sp.googleEnabled === true,
    googleMode: sp.googleMode || 'replace',
    googlePreset: sp.googlePreset || 'opencode',
    googleText: typeof sp.googleText === 'string' ? sp.googleText : '',
    googlePreserveIdeBase: sp.googlePreserveIdeBase !== false,
    capture: sp.capture === true,
    directory,
  });
}

function readGoogleSystemPromptSettings(directory = CONFIG_DIR) {
  try {
    const configFile = path.join(directory, 'config.json');
    if (fs.existsSync(configFile)) {
      const document = JSON.parse(fs.readFileSync(configFile, 'utf8').replace(/^\uFEFF/, ''));
      if (document && typeof document === 'object' && document.settings && typeof document.settings.systemPrompt === 'object' && document.settings.systemPrompt !== null) {
        const sp = document.settings.systemPrompt;
        const hasGoogleFields = ['googleEnabled', 'googlePreset', 'googleMode', 'googleText', 'googlePreserveIdeBase'].some(key => Object.prototype.hasOwnProperty.call(sp, key));
        if (hasGoogleFields) {
          const normalized = googleViewFromUnified(sp, directory);
          return { ...normalized, captureSystemPrompt: normalized.capture };
        }
        // Do NOT leak global prompt settings (enabled/mode/preset/text) into built-in Google models.
        const normalized = normalizeGoogleSystemPromptSettings({ capture: sp.capture === true, directory });
        return { ...normalized, captureSystemPrompt: normalized.capture };
      }
    }
    const legacy = path.join(directory, GOOGLE_PROMPT_FILE);
    if (fs.existsSync(legacy)) {
      const parsed = JSON.parse(fs.readFileSync(legacy, 'utf8').replace(/^\uFEFF/, ''));
      const normalized = normalizeGoogleSystemPromptSettings({ ...parsed, directory });
      return { ...normalized, captureSystemPrompt: normalized.capture };
    }
  } catch { /* Fall through to defaults. */ }
  const normalized = normalizeGoogleSystemPromptSettings({ directory });
  return { ...normalized, captureSystemPrompt: normalized.capture };
}

function writeGoogleSystemPromptSettings(directory = CONFIG_DIR, input = {}) {
  const configFile = path.join(directory, 'config.json');
  let document = { schemaVersion: 1, profiles: [] };
  try {
    if (fs.existsSync(configFile)) {
      const parsed = JSON.parse(fs.readFileSync(configFile, 'utf8').replace(/^\uFEFF/, ''));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) document = parsed;
    }
  } catch { /* Use fresh config. */ }
  const current = validateGlobalSettings(document.settings, { tolerant: true });
  const normalized = normalizeGoogleSystemPromptSettings(input);
  const source = input && typeof input === 'object' ? input : {};
  const next = validateGlobalSettings({
    ...current,
    systemPrompt: {
      ...current.systemPrompt,
      googleEnabled: source.googleEnabled !== undefined ? source.googleEnabled === true : normalized.enabled === true,
      googleMode: normalized.mode,
      googlePreset: normalized.preset === 'inherit' ? 'opencode' : normalized.preset,
      googleText: typeof source.googleText === 'string' ? source.googleText : normalized.text,
      googlePreserveIdeBase: source.googlePreserveIdeBase !== undefined ? source.googlePreserveIdeBase !== false : normalized.preserveIdeBase,
      capture: normalized.capture,
    },
  });
  document.settings = next;
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temp = path.join(directory, `config.json.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const data = JSON.stringify(document, null, 2) + '\n';
  try {
    fs.writeFileSync(temp, data, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, configFile);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
  const result = googleViewFromUnified(next.systemPrompt, directory);
  return { ...result, captureSystemPrompt: result.capture };
}

function isGoogleGenerationRequest(method, route) {
  if (method !== 'POST') return false;
  const clean = String(route || '').split('?', 1)[0];
  return /(?:^|\/|:)(?:streamGenerateContent|generateContent)$/i.test(clean);
}

function routeModelFromRoute(route) {
  const match = /\/models\/([^/:?]+)/i.exec(String(route || ''));
  return match ? match[1] : '';
}

function isGoogleGenerationRoute(route) {
  const clean = String(route || '').split('?', 1)[0];
  return /(?:^|\/|:)(?:streamGenerateContent|generateContent)$/i.test(clean);
}

function proxyUnavailableError(cause) {
  const error = new Error('Dedicated proxy is unavailable. Start the proxy client (for example FlClashX on 127.0.0.1:7890) or disable the dedicated proxy in Bypass.');
  error.code = 'EPROXYUNAVAILABLE';
  if (cause) error.cause = cause;
  return error;
}

function logEvent(entry, options) {
  try { return defaultLogger().write(entry, [], options); } catch { return null; }
}
function logDebug(entry) {
  try { return defaultLogger().write({ ...entry, module: entry.module || 'router' }, [], { debug: true }); } catch { return null; }
}
function headersForLog(headers) { return sanitizeHeaders(headers); }
function parseBodyForLog(body) {
  if (!body) return undefined;
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  if (buffer.length > 1024 * 1024) return `[body omitted: ${buffer.length} bytes]`;
  try { return JSON.parse(buffer.toString('utf8')); } catch { return redactText(buffer.toString('utf8')).slice(0, 64 * 1024); }
}
function resolvePromptForLog(settings, modelId) {
  try {
    const { resolvePromptForModel } = require('./system-prompt.cjs');
    const resolved = resolvePromptForModel(settings, modelId);
    const { resolvePromptText } = require('./system-prompt.cjs');
    return { preset: resolved.preset, mode: resolved.mode, enabled: resolved.enabled === true, source: resolved.source || 'group-default',
      matchedModelId: resolved.matchedModelId || null, instruction: resolvePromptText(resolved) };
  } catch { return { preset: settings?.preset, mode: settings?.mode, enabled: settings?.enabled === true, source: 'group-default' }; }
}
function summarizePrompt(payload, settings, model) {
  try {
    const isGoogle = payload && typeof payload === 'object' && (Object.prototype.hasOwnProperty.call(payload, 'systemInstruction') || Object.prototype.hasOwnProperty.call(payload, 'system_instruction'));
    const instruction = isGoogle ? extractGoogleSystemPromptText(payload) : '';
    return {
      preset: settings.preset,
      googlePreset: settings.googlePreset,
      mode: settings.mode,
      enabled: settings.enabled,
      model: model || null,
      systemInstruction: instruction ? redactText(instruction).slice(0, 64 * 1024) : undefined,
      parameters: payload && typeof payload === 'object' ? {
        generationConfig: payload.generationConfig || payload.generation_config || payload.request?.generationConfig,
        temperature: payload.temperature,
        top_p: payload.top_p,
        max_tokens: payload.max_tokens,
        tools: Array.isArray(payload.tools) ? payload.tools.length : (Array.isArray(payload.request?.tools) ? payload.request.tools.length : undefined),
      } : undefined,
    };
  } catch { return undefined; }
}

function isBuiltInClaudeModel(id) {
  return /claude/i.test(String(id || ''));
}

function rewriteGooglePassthroughBuffer(raw, headers, settings, route) {
  if (!settings || (settings.enabled !== true && settings.capture !== true)) return raw;
  if (!isGoogleGenerationRequest('POST', route)) return raw;
  try {
    const encoding = String(headers['content-encoding'] || '').trim().toLowerCase();
    const unpacked = encoding && encoding !== 'identity' ? decodeResponse(raw, encoding) : raw;
    const data = JSON.parse(unpacked.toString('utf8'));
    const routeModel = /\/models\/([^/:?]+)/i.exec(String(route || ''))?.[1] || '';
    const id = data?.model || data?.modelId || data?.model_id || data?.request?.model || data?.request?.modelId || routeModel;
    if (isBuiltInClaudeModel(id)) return raw;
    const hasGoogleShape = data && typeof data === 'object' &&
      (Object.prototype.hasOwnProperty.call(data, 'systemInstruction') ||
       Object.prototype.hasOwnProperty.call(data, 'system_instruction') ||
       (data.request && typeof data.request === 'object' &&
        (Object.prototype.hasOwnProperty.call(data.request, 'systemInstruction') ||
         Object.prototype.hasOwnProperty.call(data.request, 'system_instruction'))));
    if (!hasGoogleShape && !Array.isArray(data?.contents) && !Array.isArray(data?.request?.contents)) return raw;
    const incoming = extractGoogleSystemPromptText(data);
    if (settings.capture && incoming) {
      try { captureSystemPrompt(incoming, settings.directory, settings.captureFile); } catch { /* Optional capture. */ }
    }
    if (settings.enabled !== true) return raw;
    const updated = applyGoogleSystemPrompt(data, settings, { format: 'google-gemini', modelId: id });
    if (updated === data) return raw;
    const serialized = Buffer.from(JSON.stringify(updated), 'utf8');
    if (encoding === 'gzip') return zlib.gzipSync(serialized);
    if (encoding === 'deflate') return zlib.deflateSync(serialized);
    if (encoding === 'br') return zlib.brotliCompressSync(serialized);
    return serialized;
  } catch {
    return raw;
  }
}

// Live Route Monitor telemetry: module-level in-memory ring buffer (last 25 requests, oldest-first).
// Never persisted; never stores prompt/response bodies or credentials. Entries carry ONLY the 11 contract fields.
const TELEMETRY_LIMIT = 5000;
const DEFAULT_TELEMETRY_SNAPSHOT_LIMIT = 25;
const routeTelemetryBuffer = [];
let routeTelemetryCounter = 0;
let modulePatchStatusProvider = null;
let lastTelemetryOrch = null;
let lastTelemetryModels = [];
const lastTelemetryNativeLabels = new Map();
const liveHubMode = { mode: null, selectedModelId: '', updatedAt: 0 };
let lastCatalogOrchContext = null;
let lastRawCatalogForCtx = null;
let lastAssignedModelsForCtx = [];
let roleCountsState = { orchestrator: 0, executor: 0, direct: 0 };
const stockCatalogByBase = new Map();
const nativeSlotToUpstream = new Map(); // MODEL_PLACEHOLDER_M* -> real upstream model ID
const MAX_TRACKED_CONVERSATIONS = 50;
const conversationUsageMap = new Map(); // conversationId -> Map<modelKey, usageRecord>
let lastActiveHubChatId = '';
let _chatStatsStore = null;
let _chatStatsDirCached = '';
function getChatStatsStore() {
  try {
    const dir = dataDirs.chatStatsDir();
    if (!_chatStatsStore || _chatStatsDirCached !== dir) {
      if (_chatStatsStore) { try { _chatStatsStore.close(); } catch { /* ignore */ } }
      _chatStatsStore = createChatStatsStore({ statsDir: dir });
      _chatStatsDirCached = dir;
    }
    return _chatStatsStore;
  } catch {
    return null;
  }
}
const observedNativeWindows = new Map();
function recordObservedNativeWindow(key, label, contextWindow) {
  const cw = Number(contextWindow);
  if (!Number.isFinite(cw) || cw < 4096 || cw > 10000000) return 0;
  const clean = s => String(s || '').trim().toLowerCase().replace(/^models\//, '').replace(/^(?:native|custom):/, '');
  const stripEff = s => clean(s).replace(/-(?:none|low|medium|high|extra-high|xhigh|max)(?:-effort)?$/i, '');
  const normLbl = s => stripEff(s).replace(/\s*\([^)]*\)\s*$/g, '').replace(/[^a-z0-9]+/g, '');
  const keys = [clean(key), stripEff(key), clean(label), normLbl(label)].filter(Boolean);
  for (const k of keys) observedNativeWindows.set(k, cw);
  return cw;
}
function lookupObservedNativeWindow(entry) {
  if (!entry || typeof entry !== 'object') return 0;
  const clean = s => String(s || '').trim().toLowerCase().replace(/^models\//, '').replace(/^(?:native|custom):/, '');
  const stripEff = s => clean(s).replace(/-(?:none|low|medium|high|extra-high|xhigh|max)(?:-effort)?$/i, '');
  const normLbl = s => stripEff(s).replace(/\s*\([^)]*\)\s*$/g, '').replace(/[^a-z0-9]+/g, '');
  const probes = [
    clean(entry.key), stripEff(entry.key), stripEff(entry.modelId),
    clean(entry.modelId), clean(entry.label), normLbl(entry.label),
  ];
  for (const p of probes) {
    if (p && observedNativeWindows.has(p)) return observedNativeWindows.get(p);
  }
  return 0;
}
function mergeUsageModelLists(memoryList, persistedList) {
  const out = new Map();
  const pickWindow = (ex, m) => {
    const mW = Number(m.contextWindow || m.maxTokens) || 0;
    const exW = Number(ex.contextWindow || ex.maxTokens) || 0;
    const mCustom = m.source === 'custom' || String(m.key).startsWith('custom:');
    if (mCustom || m.hasRealWindow === true) return mW > 0 ? mW : exW;
    if (mW === 256000 && exW > 256000 && ex.hasRealWindow === true) return exW;
    if ((m.updatedAt || 0) >= (ex.updatedAt || 0) && mW > 0) return mW;
    return exW > 0 ? exW : mW;
  };
  const put = (m) => {
    if (!m || !m.key) return;
    const mCustom = m.source === 'custom' || String(m.key).startsWith('custom:') || String(m.key).startsWith('bridge-');
    const ex = out.get(m.key);
    if (!ex) {
      const copy = { ...m };
      if (!mCustom) {
        const obs = lookupObservedNativeWindow(copy);
        if (obs > 0) { copy.contextWindow = obs; copy.maxTokens = obs; copy.hasRealWindow = true; }
      }
      out.set(m.key, copy);
      return;
    }
    let cw = pickWindow(ex, m);
    if (!mCustom) {
      const obs = lookupObservedNativeWindow(m);
      if (obs > 0) cw = obs;
    }
    out.set(m.key, {
      ...ex,
      label: m.label || ex.label,
      modelId: m.modelId || ex.modelId,
      role: (m.role === 'orchestrator' || m.role === 'executor') ? m.role : ex.role,
      inputTokens: Math.max(ex.inputTokens || 0, m.inputTokens || 0),
      outputTokens: Math.max(ex.outputTokens || 0, m.outputTokens || 0),
      cachedTokens: Math.max(ex.cachedTokens || 0, m.cachedTokens || 0),
      totalTokens: Math.max(ex.totalTokens || 0, m.totalTokens || 0),
      lastContextUsed: Math.max(ex.lastContextUsed || 0, m.lastContextUsed || 0),
      contextWindow: cw,
      maxTokens: cw,
      hasRealWindow: ex.hasRealWindow === true || m.hasRealWindow === true || (!mCustom && lookupObservedNativeWindow(m) > 0),
      turns: Math.max(ex.turns || 0, m.turns || 0),
      updatedAt: Math.max(ex.updatedAt || 0, m.updatedAt || 0),
    });
  };
  for (const m of (Array.isArray(persistedList) ? persistedList : [])) put(m);
  for (const m of (Array.isArray(memoryList) ? memoryList : [])) put(m);
  return [...out.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}
const NATIVE_MODELS_CACHE_FILE = path.join(CONFIG_DIR, 'runtime', 'native-models-cache.json');

function loadCachedStockCatalog() {
  try {
    const cached = loadNativeModelCache(NATIVE_MODELS_CACHE_FILE);
    if (!cached || !Array.isArray(cached.models)) return;
    for (const entry of cached.models) {
      if (!entry || !entry.id) continue;
      stockCatalogByBase.set(entry.id, {
        ...entry,
        thinkingLevels: Array.isArray(entry.thinkingLevels) ? [...entry.thinkingLevels] : [],
        variants: entry.variants && typeof entry.variants === 'object' ? { ...entry.variants } : {},
        enumSlots: Array.isArray(entry.enumSlots) ? [...entry.enumSlots] : [],
      });
      for (const v of Object.values(entry.variants || {})) {
        if (v && v.enumSlot && v.upstreamId && !isPlaceholderModelId(v.upstreamId)) {
          nativeSlotToUpstream.set(v.enumSlot, v.upstreamId);
        }
      }
    }
  } catch { /* Best effort cache preload. */ }
}
loadCachedStockCatalog();

function extractConversationId(req, data) {
  const clean = value => {
    if (typeof value !== 'string') return '';
    const s = value.trim();
    if (!s || s.length > 160 || /[\x00-\x1f\x7f]/.test(s)) return '';
    return s;
  };
  const fromHeader = clean(req?.headers?.['x-conversation-id'] || req?.headers?.['x-cascade-id'] || req?.headers?.['x-session-id'] || '');
  if (fromHeader) return fromHeader;
  const fromBody = clean(
    data?.metadata?.conversationId ||
    data?.metadata?.cascadeId ||
    data?.metadata?.sessionId ||
    data?.metadata?.session_id ||
    data?.metadata?.conversation_id ||
    data?.request?.session_id ||
    data?.request?.sessionId ||
    data?.request?.cascadeId ||
    data?.request?.cascade_id ||
    data?.request?.conversationId ||
    data?.session_id ||
    data?.sessionId ||
    data?.conversationId ||
    data?.conversation_id ||
    data?.cascadeId ||
    data?.cascade_id ||
    ''
  );
  if (fromBody) return fromBody;
  const promptId = clean(data?.user_prompt_id || data?.request?.user_prompt_id || '');
  if (promptId) {
    const uuidMatch = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(promptId);
    if (uuidMatch) return uuidMatch[1];
  }
  return '';
}

function recordConversationUsage(convId, entry) {
  if (!convId || !entry || !entry.key) return;
  let modelsMap = conversationUsageMap.get(convId);
  if (!modelsMap) {
    if (conversationUsageMap.size >= MAX_TRACKED_CONVERSATIONS) {
      const oldestKey = conversationUsageMap.keys().next().value;
      if (oldestKey !== undefined) conversationUsageMap.delete(oldestKey);
    }
    modelsMap = new Map();
    conversationUsageMap.set(convId, modelsMap);
  }
  const inputTokens = Math.max(0, Number(entry.inputTokens) || 0);
  const outputTokens = Math.max(0, Number(entry.outputTokens) || 0);
  const cachedTokens = Math.max(0, Number(entry.cachedTokens) || 0);
  const totalTokens = Math.max(0, Number(entry.totalTokens) || (inputTokens + outputTokens));
  const lastContextUsed = Math.max(0, Number(entry.lastContextUsed) || inputTokens);
  const prev = modelsMap.get(entry.key) || {
    key: entry.key,
    label: entry.label || entry.key,
    modelId: entry.modelId || entry.key,
    source: entry.source || 'native',
    role: entry.role || 'direct',
    isGemini: Boolean(entry.isGemini),
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    totalTokens: 0,
    lastContextUsed: 0,
    contextWindow: Number(entry.contextWindow) || 0,
    turns: 0,
    updatedAt: 0,
  };
  prev.label = entry.label || prev.label;
  prev.modelId = entry.modelId || prev.modelId;
  const nextRole = entry.role || '';
  if (nextRole === 'orchestrator' || nextRole === 'executor' || !prev.role || prev.role === 'direct') {
    prev.role = nextRole || prev.role || 'direct';
  }
  prev.isGemini = prev.isGemini || Boolean(entry.isGemini);
  prev.inputTokens += inputTokens;
  prev.outputTokens += outputTokens;
  prev.cachedTokens += cachedTokens;
  prev.totalTokens += totalTokens;
  if (lastContextUsed > 0) prev.lastContextUsed = lastContextUsed;
  const entryCustom = entry.source === 'custom' || String(entry.key).startsWith('custom:') || String(entry.key).startsWith('bridge-');
  const obsWin = !entryCustom ? lookupObservedNativeWindow(entry) : 0;
  const effWin = obsWin > 0 ? obsWin : (Number(entry.contextWindow) || 0);
  if (effWin > 0) {
    if (entryCustom || obsWin > 0 || entry.hasRealContextWindow === true || prev.hasRealWindow !== true || effWin >= prev.contextWindow) {
      prev.contextWindow = effWin;
      if (obsWin > 0 || entry.hasRealContextWindow === true) prev.hasRealWindow = true;
    }
  }
  prev.turns += 1;
  prev.updatedAt = Date.now();
  modelsMap.set(entry.key, prev);
  try { getChatStatsStore()?.recordModelUsage(convId, { ...entry, contextWindow: effWin || prev.contextWindow, hasRealContextWindow: Boolean(prev.hasRealWindow && effWin > 0) }); } catch { /* Best-effort persistence. */ }
}

function getConversationUsage(convId) {
  if (!convId || !conversationUsageMap.has(convId)) return [];
  return [...conversationUsageMap.get(convId).values()]
    .map(item => ({ ...item }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

function clearConversationUsage(convId) {
  if (convId) conversationUsageMap.delete(convId);
  else conversationUsageMap.clear();
}

function extractUsageFromGooglePayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const u = payload.usageMetadata || payload.response?.usageMetadata || null;
  if (!u || typeof u !== 'object') return null;
  const prompt = Math.max(0, Number(u.promptTokenCount ?? u.inputTokenCount) || 0);
  const cand = Math.max(0, Number(u.candidatesTokenCount ?? u.outputTokenCount) || 0);
  const thoughts = Math.max(0, Number(u.thoughtsTokenCount) || 0);
  const cached = Math.max(0, Number(u.cachedContentTokenCount) || 0);
  const total = Math.max(0, Number(u.totalTokenCount) || (prompt + cand + thoughts));
  if (prompt === 0 && cand === 0 && total === 0) return null;
  return { inputTokens: prompt, outputTokens: cand + thoughts, cachedTokens: cached, totalTokens: total, lastContextUsed: prompt };
}

const EFFORT_LABEL_DISPLAY = Object.freeze({ low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra High', 'extra-high': 'Extra High', max: 'Max', none: 'None', minimal: 'Minimal' });

function effortDisplayLabel(eff) {
  const clean = String(eff || '').trim().toLowerCase();
  return EFFORT_LABEL_DISPLAY[clean] || '';
}

function splitDisplayEffort(label, effortHint = '') {
  const raw = String(label || '').trim();
  const m = /^(.*?)\s*\((low|medium|high|extra\s+high|xhigh|max)(?:\s+thinking)?\)\s*$/i.exec(raw);
  if (m) {
    const effKey = m[2].toLowerCase().replace(/\s+/g, ' ') === 'extra high' || m[2].toLowerCase() === 'xhigh' ? 'xhigh' : m[2].toLowerCase();
    return { name: m[1].trim(), effort: EFFORT_LABEL_DISPLAY[effKey] || effortHint };
  }
  return { name: raw, effort: effortDisplayLabel(effortHint) || effortHint || '' };
}

function setHubMode(input) {
  const mode = input && input.mode;
  if (mode !== 'orchestrator' && mode !== 'direct') throw new Error("mode must be 'orchestrator' or 'direct'.");
  let selectedModelId = input.selectedModelId === undefined ? '' : input.selectedModelId;
  if (typeof selectedModelId !== 'string' || selectedModelId.length > 220 || /[\x00-\x1f\x7f]/.test(selectedModelId)) {
    throw new Error('selectedModelId must be a string up to 220 characters.');
  }
  liveHubMode.mode = mode;
  liveHubMode.selectedModelId = selectedModelId.trim();
  liveHubMode.updatedAt = Date.now();
  return { ...liveHubMode };
}

function getHubMode() {
  return { ...liveHubMode };
}

function resetHubMode() {
  liveHubMode.mode = null;
  liveHubMode.selectedModelId = '';
  liveHubMode.updatedAt = 0;
}

function getStockCatalogModels() {
  if (!stockCatalogByBase.size) {
    return FALLBACK_NATIVE_MODELS.map(item => ({ ...item, thinkingLevels: [...item.thinkingLevels], variants: {}, enumSlots: [] }));
  }
  return [...stockCatalogByBase.values()].map(item => ({
    ...item,
    thinkingLevels: Array.isArray(item.thinkingLevels) ? [...item.thinkingLevels] : [],
    variants: item.variants && typeof item.variants === 'object' ? { ...item.variants } : {},
    enumSlots: Array.isArray(item.enumSlots) ? [...item.enumSlots] : [],
  }));
}

function recordStockCatalogModel(key, val) {
  if (!key || key.startsWith('bridge-') || !val || typeof val !== 'object' || typeof val.model !== 'string') return;
  if (val.isInternal === true) return;
  if (!isPlaceholderModelId(key)) nativeSlotToUpstream.set(val.model, key);
  const extracted = extractNativeModelsFromCatalog({ models: { [key]: val } });
  for (const item of extracted) {
    const prev = stockCatalogByBase.get(item.id);
    if (!prev) {
      stockCatalogByBase.set(item.id, item);
    } else {
      const merged = mergeNativeCatalog({ liveModels: [item], cachedModels: [prev], fallbackModels: [] });
      if (merged[0]) stockCatalogByBase.set(item.id, merged[0]);
    }
  }
}

let activeMenuFilterPending = false;

function formatBaseLabelFallback(id) {
  return String(id || '').replace(/-(\d+)-(\d+)$/g, '-$1.$2').replace(/[_-]+/g, ' ').replace(/\b(\w)/g, (_, ch) => ch.toUpperCase());
}

function ingestActiveMenuModels(activeItems) {
  if (!Array.isArray(activeItems) || !activeItems.length) return getStockCatalogModels();
  const cleanItems = activeItems.filter(it => it && typeof it === 'object' && (it.label || it.id) && !it.custom).slice(0, 40);
  if (!cleanItems.length) return getStockCatalogModels();
  const catalogExtracted = lastRawCatalogForCtx && lastRawCatalogForCtx.models
    ? extractNativeModelsFromCatalog(lastRawCatalogForCtx, { source: 'active-menu' })
    : [];
  const nextMap = new Map();
  // Preserve existing stock models disabled in "In menu" so hiding from main menu never drops them from Orchestrator/Executor.
  const curOrch = lastTelemetryOrch || (() => { try { return readOrchestratorConfig(CONFIG_DIR); } catch { return {}; } })();
  const nativeRolesMap = curOrch && curOrch.nativeModels && typeof curOrch.nativeModels === 'object' ? curOrch.nativeModels : {};
  const isHiddenInMenu = id => {
    const clean = String(id || '').replace(/^models\//, '').replace(/-(?:none|low|medium|high|extra-high|xhigh|max)$/i, '');
    const aliasMap = { 'gemini-4-helium': 'gemini-helium', 'gemini-helium': 'gemini-4-helium', 'gemini-4-neon': 'gemini-neon', 'gemini-neon': 'gemini-4-neon', 'gemini-4-carbon': 'gemini-carbon', 'gemini-carbon': 'gemini-4-carbon' };
    const entry = nativeRolesMap[id] || nativeRolesMap[clean] || (aliasMap[clean] && nativeRolesMap[aliasMap[clean]]);
    return Boolean(entry && entry.enabledInSelector === false);
  };
  for (const [prevId, prevRec] of stockCatalogByBase.entries()) {
    if (prevRec && (isHiddenInMenu(prevId) || catalogExtracted.some(c => c && c.id === prevId))) {
      nextMap.set(prevId, prevRec);
    }
  }
  for (const item of cleanItems) {
    const lbl = String(item.label || '').replace(/\s*\([^)]*\)\s*$/, '').trim();
    const rawId = String(item.id || '').replace(/^models\//, '').replace(/-(?:none|low|medium|high|extra-high|xhigh|max)$/i, '');
    if (/image|banana|imagen|flash[\s_-]*lite/i.test(lbl) || /^MODEL_PLACEHOLDER_M/i.test(rawId)) continue;
    let found = null;
    for (const cand of catalogExtracted) {
      if ((rawId && cand.id.toLowerCase() === rawId.toLowerCase()) || (lbl && cand.label.toLowerCase() === lbl.toLowerCase())) { found = cand; break; }
    }
    if (!found) {
      for (const cand of stockCatalogByBase.values()) {
        if ((rawId && cand.id.toLowerCase() === rawId.toLowerCase()) || (lbl && cand.label.toLowerCase() === lbl.toLowerCase())) { found = cand; break; }
      }
    }
    if (!found && (rawId || lbl)) {
      const id = rawId || lbl.toLowerCase().replace(/\s+/g, '-');
      found = { id, label: lbl || formatBaseLabelFallback(id), provider: /claude/i.test(id) ? 'anthropic' : 'google', thinkingLevels: ['low', 'medium', 'high'], defaultEffort: 'high', contextWindow: /claude/i.test(id) ? 256000 : 512000, maxTokens: 0, checkpointLimit: 0, supportsThinking: true, supportsImages: true, variants: {}, enumSlots: [], source: 'active-menu' };
    }
    if (found && found.id) {
      const dupKey = [...nextMap.values()].some(v => v.id === found.id || v.label.toLowerCase() === String(found.label).toLowerCase());
      if (!dupKey) nextMap.set(found.id, found);
    }
  }
  if (nextMap.size > 0) {
    stockCatalogByBase.clear();
    activeMenuFilterPending = true;
    for (const [id, rec] of nextMap.entries()) {
      stockCatalogByBase.set(id, rec);
      for (const v of Object.values(rec.variants || {})) {
        if (v && v.enumSlot && v.upstreamId && !isPlaceholderModelId(v.upstreamId)) nativeSlotToUpstream.set(v.enumSlot, v.upstreamId);
      }
    }
    try { saveNativeModelCache(NATIVE_MODELS_CACHE_FILE, { source: 'active-menu', models: getStockCatalogModels() }); } catch { /* ignore */ }
  }
  return getStockCatalogModels();
}

function ingestLiveNativeCatalog(catalogData) {
  const extracted = extractNativeModelsFromCatalog(catalogData, { source: 'live' });
  if (!extracted.length) return [];
  const hasActiveConfigs = Boolean(catalogData && (Array.isArray(catalogData.clientModelConfigs) || Array.isArray(catalogData.cascadeModelConfigData && catalogData.cascadeModelConfigData.clientModelConfigs)));
  if (hasActiveConfigs || stockCatalogByBase.size === 0) {
    stockCatalogByBase.clear();
  }
  for (const item of extracted) {
    const prev = stockCatalogByBase.get(item.id);
    const merged = prev ? (mergeNativeCatalog({ liveModels: [item], cachedModels: [prev], fallbackModels: [] })[0] || item) : item;
    stockCatalogByBase.set(item.id, merged);
    for (const v of Object.values(merged.variants || {})) {
      if (v && v.enumSlot && v.upstreamId && !isPlaceholderModelId(v.upstreamId)) {
        nativeSlotToUpstream.set(v.enumSlot, v.upstreamId);
      }
    }
  }
  try {
    saveNativeModelCache(NATIVE_MODELS_CACHE_FILE, {
      source: 'live',
      models: getStockCatalogModels(),
    });
  } catch { /* Non-fatal cache persistence. */ }
  return extracted;
}

function safePatchStatus(localFn) {
  const fn = typeof localFn === 'function' ? localFn : (typeof modulePatchStatusProvider === 'function' ? modulePatchStatusProvider : null);
  if (!fn) return null;
  try {
    const value = fn();
    return value && typeof value === 'object' ? { ...value } : null;
  } catch { return null; }
}

function setPatchStatusProvider(fn) {
  modulePatchStatusProvider = typeof fn === 'function' ? fn : null;
}

function createRouteTelemetry({ role, roleSource, requestedSlot, resolvedModel, targetType, providerName, effort, requestId }) {
  const now = Date.now();
  const split = splitDisplayEffort(resolvedModel, effort);
  const targetLabel = targetType === 'gemini-web' ? 'Google Web' : (targetType === 'custom-api' ? 'Custom API' : 'Google Native');
  const entry = {
    id: `req-${now}-${++routeTelemetryCounter}`,
    ts: now,
    role,
    roleSource,
    requestedSlot: String(requestedSlot || ''),
    resolvedModel: String(resolvedModel || ''),
    targetType,
    provider: targetLabel,
    status: 'pending',
    httpStatus: 0,
    latencyMs: 0,
    requestId: String(requestId || ''),
    requestedRaw: String(requestedSlot || ''),
    displayName: split.name || String(resolvedModel || ''),
    effort: split.effort || effortDisplayLabel(effort),
    providerName: String(providerName || targetLabel),
    errorCode: '',
    errorHint: '',
  };
  if (Object.prototype.hasOwnProperty.call(roleCountsState, role)) roleCountsState[role] += 1;
  routeTelemetryBuffer.push(entry);
  while (routeTelemetryBuffer.length > TELEMETRY_LIMIT) routeTelemetryBuffer.shift();
  let settled = false;
  return {
    entry,
    settle(httpStatus, okOverride, meta = null) {
      if (meta && meta.errorCode) entry.errorCode = String(meta.errorCode);
      if (meta && meta.errorHint) entry.errorHint = String(meta.errorHint);
      if (settled) return;
      settled = true;
      const code = Number.isInteger(httpStatus) ? httpStatus : 0;
      entry.httpStatus = code;
      entry.status = okOverride !== undefined ? (okOverride ? 'ok' : 'error') : (code >= 200 && code < 300 ? 'ok' : 'error');
      entry.latencyMs = Math.max(0, Date.now() - now);
    },
  };
}

function resolveTelemetryLabel(ref, models, nativeLabels, orch) {
  const clean = typeof ref === 'string' ? ref.trim() : '';
  if (!clean) return '';
  const list = Array.isArray(models) ? models : [];
  const foundCustom = list.find(m => m && (m.id === clean || slug(m) === clean || matchesModelReference(m, clean)));
  if (foundCustom) return String(foundCustom.label || foundCustom.model || clean);
  if (nativeLabels.has(clean)) return nativeLabels.get(clean);
  const base = baseThinkingModelId(clean);
  const effort = thinkingEffortFromModelId(clean) || (orch?.reasoningEffort || 'high');
  const suffixMap = { low: 'low', medium: 'medium', high: 'high', xhigh: 'extra-high', max: 'max' };
  const candidate = `${base}-${suffixMap[effort] || 'high'}`;
  if (nativeLabels.has(candidate)) return nativeLabels.get(candidate);
  return nativeLabels.get(base) || clean;
}

function resolveRoleProvider(ref, models, orch, defaultTarget) {
  const clean = typeof ref === 'string' ? ref.trim() : '';
  if (clean) {
    const foundCustom = (models || []).find(m => m && (m.id === clean || slug(m) === clean || matchesModelReference(m, clean)));
    if (foundCustom) return foundCustom.source === 'gemini-web' ? 'Google Web' : String(foundCustom.profileName || 'Custom API');
  }
  if (!clean && defaultTarget) {
    const foundDefault = (models || []).find(m => m && slug(m) === defaultTarget);
    if (foundDefault) return foundDefault.source === 'gemini-web' ? 'Google Web' : String(foundDefault.profileName || 'Custom API');
  }
  return 'Google Native';
}

function normalizeTelemetryLimit(limitOrOpts) {
  const raw = (limitOrOpts && typeof limitOrOpts === 'object') ? limitOrOpts.limit : limitOrOpts;
  if (raw === 'all' || raw === '\u221e' || raw === Infinity || raw === 0 || raw === '0') return TELEMETRY_LIMIT;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) return Math.min(TELEMETRY_LIMIT, Math.floor(n));
  return DEFAULT_TELEMETRY_SNAPSHOT_LIMIT;
}

function getRouteTelemetrySnapshot(limitOrOpts) {
  const limit = normalizeTelemetryLimit(limitOrOpts);
  let orch = lastTelemetryOrch;
  if (!orch) {
    try { orch = readOrchestratorConfig(CONFIG_DIR); } catch { orch = validateOrchestratorSettings(undefined, { tolerant: true }); }
  }
  const orchRef = orch.orchestratorModelId || DEFAULT_ORCHESTRATOR_MODEL_ID;
  const configuredOrchestrator = orch.orchestratorModelId || '';
  const configuredExecutor = orch.executorModelId || orch.executorSlot || '';
  const orchEff = orch.orchestratorEffort || DEFAULT_ORCHESTRATOR_EFFORT;
  const execEff = orch.executorEffort || orch.reasoningEffort || '';
  const resolvedMode = liveHubMode.mode || (orch.enabled ? 'orchestrator' : 'direct');
  return {
    entries: routeTelemetryBuffer.slice(Math.max(0, routeTelemetryBuffer.length - limit)).map(item => ({ ...item })),
    configuredOrchestrator,
    configuredExecutor,
    orchestratorLabels: {
      orchestrator: resolveTelemetryLabel(orchRef, lastTelemetryModels, lastTelemetryNativeLabels, orch) || 'Gemini Neon',
      executor: resolveTelemetryLabel(configuredExecutor, lastTelemetryModels, lastTelemetryNativeLabels, orch),
    },
    patchStatus: safePatchStatus(null),
    hubMode: resolvedMode,
    selectedModelId: liveHubMode.selectedModelId || '',
    orchestratorEfforts: {
      orchestrator: effortDisplayLabel(orchEff) || 'High',
      executor: effortDisplayLabel(execEff) || '',
    },
    orchestratorProviders: {
      orchestrator: resolveRoleProvider(orch.orchestratorModelId, lastTelemetryModels, orch, DEFAULT_ORCHESTRATOR_MODEL_ID),
      executor: resolveRoleProvider(configuredExecutor, lastTelemetryModels, orch, ''),
    },
    roleCounts: { ...roleCountsState },
  };
}

function getRouteTelemetry(limitOrOpts) {
  return getRouteTelemetrySnapshot(limitOrOpts);
}

function clearRouteTelemetry(limitOrOpts) {
  routeTelemetryBuffer.length = 0;
  roleCountsState = { orchestrator: 0, executor: 0, direct: 0 };
  return getRouteTelemetrySnapshot(limitOrOpts);
}

function clearAllChatStats() {
  conversationUsageMap.clear();
  const store = getChatStatsStore();
  const summary = store ? store.clearAll() : { directory: dataDirs.chatStatsDir(), count: 0, size: 0 };
  return { directory: summary.directory || dataDirs.chatStatsDir(), count: 0, size: 0 };
}

function isModelAllowedForRole(model, role) {
  if (!model || model.enabled === false) return false;
  const flag = role === 'orchestrator' ? model.allowAsOrchestrator : model.allowAsExecutor;
  if (flag !== undefined) return flag === true;
  if (role === 'orchestrator') {
    if (Array.isArray(model.roles) && !model.roles.includes('orchestrator')) return false;
    return true;
  }
  return modelHasRole(model, 'executor') || modelHasRole(model, 'chat') || !Array.isArray(model.roles);
}

const GOOGLE_CLOUD = 'https://daily-cloudcode-pa.googleapis.com';
const GOOGLE_GENAI = 'https://generativelanguage.googleapis.com';
const HOP_HEADERS = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'];

function json(res, status, value, extraHeaders = null) {
  if (res.writableEnded || res.destroyed) return;
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...(extraHeaders || {}) });
  res.end(JSON.stringify(value));
}

function transportHeaders(source) {
  const headers = { ...source };
  for (const name of HOP_HEADERS) delete headers[name];
  for (const name of String(source.connection || '').split(',')) delete headers[name.trim().toLowerCase()];
  delete headers.host;
  delete headers.origin;
  delete headers.referer;
  return headers;
}

function providerHeaders(model, body) {
  if (model.apiMode === 'anthropic') return anthropicHeaders(model, body);
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  if (model.apiKey) headers.authorization = `Bearer ${model.apiKey}`;
  for (const [name, value] of Object.entries(model.headers || {})) {
    if (name.toLowerCase() === 'user-agent') continue;
    headers[name.toLowerCase()] = value;
  }
  if (normalizeCompatFlags(model).spoofOpenCode) headers['user-agent'] = OPENCODE_USER_AGENT;
  headers['content-length'] = String(body.length);
  return headers;
}

async function providerRequest(model, nativeBody, stream, signal, relayManager) {
  if (model.relay?.enabled) {
    if (!relayManager) {
      throw Object.assign(
        new Error('This provider requires the configured local relay. Start or update the bridge runtime.'),
        { category: 'configuration' },
      );
    }
    const ensureOptions = model.diagnosticAllowDisabled === true ? { allowDisabled: true } : undefined;
    model = { ...model, ...(ensureOptions ? await relayManager.ensure(model, ensureOptions) : await relayManager.ensure(model)) };
  }
  const { payload: chat, names } = toChatRequest(nativeBody, model, stream);
  let payload;
  let operation;
  if (model.apiMode === 'anthropic') {
    payload = toAnthropicRequest(chat, model);
    operation = 'messages';
  } else if (model.apiMode === 'responses') {
    payload = toResponsesRequest(chat);
    payload.input = compressResponsesInput(payload.input, model.baseUrl);
    operation = 'responses';
  } else {
    payload = chat;
    operation = 'chat/completions';
  }
  if (!model.relay?.enabled) {
    const promptSettings = normalizeSystemPromptSettings({
      enabled: model.systemPromptEnabled,
      mode: model.systemPromptMode,
      preset: model.systemPromptPreset,
      text: model.systemPromptText,
      preserveIdeBase: model.preserveIdeBase,
      capture: model.captureSystemPrompt,
      directory: CONFIG_DIR,
    });
    if (promptSettings.enabled || promptSettings.capture) {
      const modeFormat = model.apiMode === 'anthropic' ? 'chat' : model.apiMode === 'responses' ? 'responses' : 'chat';
      payload = applySystemPrompt(payload, { ...promptSettings, enabled: model.apiMode === 'responses' ? false : promptSettings.enabled }, { format: model.apiMode === 'anthropic' ? 'chat' : modeFormat, modelId: model.model });
    }
  }
  const body = Buffer.from(JSON.stringify(payload));
  const headers = providerHeaders(model, body);
  const targetUrl = endpoint(model.baseUrl, operation);
  const startedAt = Date.now();
  logDebug({
    event: 'provider_request', requestId: model.requestId || null,
    route: model.relay?.enabled ? 'relay' : 'direct', url: redactUrl(targetUrl), model: model.model,
    profile: model.profileName || model.profileId || null, apiMode: model.apiMode,
    headers: headersForLog(headers), body: parseBodyForLog(body),
  });
  let response;
  try {
    response = await request(targetUrl, { method: 'POST', body, headers, timeoutMs: model.timeoutMs, signal });
  } catch (error) {
    logDebug({ event: 'provider_request_error', level: 'error', requestId: model.requestId || null, url: redactUrl(targetUrl), durationMs: Date.now() - startedAt, error });
    throw error;
  }
  logDebug({
    event: 'provider_response_headers', requestId: model.requestId || null, url: redactUrl(targetUrl),
    status: response.statusCode, durationMs: Date.now() - startedAt, headers: headersForLog(response.headers),
  });
  const isRelay = Boolean(model.relay?.enabled);
  const originalProfileId = model.profileId;
  return {
    response: response.statusCode >= 200 && response.statusCode < 300 ? decodeStream(response) : response,
    names,
    getUpstreamErrorDetail: isRelay && relayManager && typeof relayManager.getLastUpstreamError === 'function'
      ? () => relayManager.getLastUpstreamError(originalProfileId)
      : null,
  };
}

// Detects provider 400 errors caused by optional reasoning parameters that can be dropped safely
// before streaming starts. Returns a list of corrective reasons to apply on retry.
function reasoningRetryReasons(status, errorBody, attemptModel) {
  if (status !== 400 || typeof errorBody !== 'string') return [];
  const reasons = [];
  const contentError = /reasoning[_ -]?content|thought[_ -]?signature|thinking[_ -]?config/i.test(errorBody);
  const cleaned = errorBody.replace(/reasoning[_ -]?content/gi, 'field');
  const effortParam = /reasoning[_ -]?effort/i.test(cleaned);
  const reasoningObject = /["']reasoning["']|\breasoning\b(?!\s+(?:content|effort))/i.test(cleaned) &&
    /extra_forbidden|unrecognized|unknown|unsupported|not supported|unexpected|invalid|not allowed/i.test(cleaned);
  const effortInvalid = effortParam &&
    /extra_forbidden|unrecognized|unknown|unsupported|not supported|invalid|unexpected|not allowed|must be one of|enum/i.test(cleaned);
  if ((effortInvalid || reasoningObject) && attemptModel.omitReasoningEffort !== true) reasons.push('omit_reasoning_effort');
  if (contentError && attemptModel.stripReasoningContent !== true) reasons.push('strip_reasoning_content');
  return reasons;
}

async function forwardCustom(model, body, stream, res, controller, relayManager, onDiagnostic, onErrorState = () => {}, routeMeta = null) {
  let phase = 'request';
  const requestId = crypto.randomUUID();
  const startedAt = Date.now();
  const routeKind = routeMeta?.routeKind || 'custom_direct';
  const logRoute = fields => {
    try {
      if (routeMeta?.routeLogEnabled === false) return;
      routeMeta?.routeLogger?.log({
        event: 'orchestrator_route',
        routeKind,
        requestId: routeMeta?.hubRequestId || requestId,
        requestedModel: routeMeta?.requestedModel || model.model,
        targetModel: model.model,
        matchedSlot: routeMeta?.matchedSlot || undefined,
        role: routeMeta?.role,
        roleSource: routeMeta?.roleSource,
        requestedSlot: routeMeta?.requestedSlot || routeMeta?.requestedModel,
        resolvedModel: routeMeta?.resolvedModel || model.label || model.model,
        displayName: routeMeta?.displayName,
        effort: routeMeta?.effort,
        providerName: routeMeta?.providerName || model.profileName || 'Custom API',
        targetType: 'custom-api',
        provider: 'Custom API',
        stream,
        ...fields,
      });
    } catch { /* Routing logs never affect forwarding. */ }
  };
  const debugOn = (() => { try { return defaultLogger().isDebugEnabled(); } catch { return false; } })();
  if (debugOn) logDebug({ event: 'custom_request', requestId, model: model.model, profile: model.profileName || model.profileId || null,
    url: redactUrl(endpoint(model.baseUrl, model.apiMode === 'anthropic' ? 'messages' : model.apiMode === 'responses' ? 'responses' : 'chat/completions')),
    stream, body: parseBodyForLog(body) });
  const timeout = setTimeout(() => controller.abort(), model.timeoutMs || 180000);
  timeout.unref?.();
  try {
    let attemptModel = { ...model };
    let lastFailure = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const { response, names, getUpstreamErrorDetail } = await providerRequest({ ...attemptModel, requestId }, body, stream, controller.signal, relayManager);
      if (response.statusCode < 200 || response.statusCode >= 300) {
        let errorBody = '';
        try { errorBody = (await readLimited(decodeStream(response), 64 * 1024)).toString('utf8'); } catch { /* Body detection is best effort. */ }
        response.destroy();

        const reasons = attempt < 3 && !controller.signal.aborted
          ? reasoningRetryReasons(response.statusCode, errorBody, attemptModel) : [];
        if (reasons.length) {
          if (reasons.includes('omit_reasoning_effort')) attemptModel.omitReasoningEffort = true;
          if (reasons.includes('strip_reasoning_content')) attemptModel.stripReasoningContent = true;
          logRoute({ reason: reasons.join('+'), attempt, status: response.statusCode });
          logDebug({ event: 'custom_reasoning_retry', requestId, attempt, status: response.statusCode, reasons });
          continue;
        }

        const status = response.statusCode >= 400 && response.statusCode <= 599 ? response.statusCode : 502;
        const normalized = normalizeProviderError(status, errorBody, model);
        const isCtxErr = normalized.code === 'context_length_exceeded';
        const ctxHint = isCtxErr ? 'Context limit exceeded — lower Context Window for this model in AGAVA (F8).' : '';
        try { routeMeta?.onStatus?.(response.statusCode, isCtxErr ? { errorCode: 'context_length_exceeded', errorHint: ctxHint } : undefined); } catch { /* Telemetry never breaks routing. */ }
        onDiagnostic(isCtxErr
          ? 'Context limit exceeded (HTTP 400) — lower Context Window for this model in AGAVA (F8).'
          : `Custom provider returned HTTP ${response.statusCode}; stopped without retry or route changes.`);
        logDebug({ event: 'custom_response_error', level: 'error', requestId, status, durationMs: Date.now() - startedAt, errorBody: redactText(errorBody, [model.apiKey, ...Object.values(model.headers || {})]).slice(0, 16 * 1024) });
        const relayDetail = typeof getUpstreamErrorDetail === 'function' ? getUpstreamErrorDetail() : null;
        const detail = relayDetail && relayDetail.status === status ? relayDetail : extractProviderErrorDetail(status, errorBody, model);
        onErrorState({
          timestamp: Date.now(),
          providerName: String(model.profileName || model.profileId || ''),
          modelId: String(model.model || model.id || ''),
          status,
          code: detail.code || normalized.code || '',
          type: detail.type || '',
          message: detail.message || normalized.message || '',
        });
        logRoute(isCtxErr
          ? { status, attempt, reason: 'context_length_exceeded', errorCode: 'context_length_exceeded', errorHint: ctxHint, durationMs: Date.now() - startedAt }
          : { status, attempt, durationMs: Date.now() - startedAt });
        if (normalized.code === 'location_restricted') {
          json(res, status, { error: { code: normalized.code, reason: normalized.reason, message: `${normalized.message} (HTTP ${status})`, messageRu: normalized.messageRu } });
          return;
        }
        json(res, normalized.status, { error: { code: normalized.status, ...(normalized.geminiStatus ? { status: normalized.geminiStatus } : {}), message: normalized.message } });
        return;
      }

      try { routeMeta?.onStatus?.(response.statusCode); } catch { /* Telemetry never breaks routing. */ }
      const type = String(response.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
      const envelope = value => ({ response: value, traceId: '', metadata: {} });
      if (stream && type === 'text/event-stream') {
        phase = 'stream';
        // Once streaming starts, transport.request enforces socket inactivity.
        // A healthy response may take much longer than one timeout interval.
        clearTimeout(timeout);
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
        const translator = model.apiMode === 'anthropic' ? new AnthropicStreamTranslator(names) : new StreamTranslator(attemptModel.apiMode, names);
        const rawEvents = [];
        let streamError = null;
        let lastCustomUsage = null;
        try {
          for await (const event of parseSSE(response)) {
            if (debugOn) rawEvents.push(event);
            for (const value of translator.accept(event)) {
              const u = extractUsageFromGooglePayload(value);
              if (u) lastCustomUsage = u;
              if (!res.write(`data: ${JSON.stringify(envelope(value))}\n\n`)) await once(res, 'drain', { signal: controller.signal });
            }
          }
          translator.end();
        } catch (error) {
          streamError = error;
        }
        if (lastCustomUsage && routeMeta?.conversationId) {
          recordConversationUsage(routeMeta.conversationId, {
            key: `custom:${model.id || model.model}`,
            label: model.label || model.model,
            modelId: model.model,
            source: 'custom',
            role: routeMeta.role || 'direct',
            isGemini: false,
            contextWindow: Number(model.contextWindow) || 0,
            ...lastCustomUsage,
          });
        }
        if (!res.writableEnded && !res.destroyed) {
          if (streamError) {
            // Always close SSE explicitly with a terminal error frame instead of hanging the IDE.
            const failure = providerFailure(streamError);
            try {
              res.write(`data: ${JSON.stringify({ error: { code: streamError.name === 'AbortError' ? 504 : 502, status: streamError.name === 'AbortError' ? 'DEADLINE_EXCEEDED' : 'INTERNAL', reason: failure.reason, message: failure.message } })}\n\n`);
            } catch { /* Socket may already be gone. */ }
          }
          res.end();
        }
        if (streamError) {
          logRoute({ status: 502, attempt, durationMs: Date.now() - startedAt, reason: 'stream_error' });
          throw streamError;
        }
        onErrorState(null);
        logRoute({ status: 200, attempt, durationMs: Date.now() - startedAt });
        if (debugOn) logDebug({ event: 'custom_response_sse', requestId, status: response.statusCode, durationMs: Date.now() - startedAt, events: rawEvents.slice(0, 4000), eventCount: rawEvents.length });
        return;
      }

      phase = 'response';
      const bytes = await readLimited(response);
      let data;
      try { data = JSON.parse(bytes.toString('utf8')); }
      catch { throw Object.assign(new Error('Provider returned invalid JSON.'), { code: 'EINVALIDPROVIDERJSON' }); }
      if (debugOn) logDebug({ event: 'custom_response_body', requestId, status: response.statusCode, durationMs: Date.now() - startedAt, body: parseBodyForLog(bytes) });
      const mapped = model.apiMode === 'anthropic' ? fromAnthropicResponse(data, names)
        : model.apiMode === 'responses' ? fromResponsesResponse(data, names) : fromChatResponse(data, names);
      const nonStreamUsage = extractUsageFromGooglePayload(mapped);
      if (nonStreamUsage && routeMeta?.conversationId) {
        recordConversationUsage(routeMeta.conversationId, {
          key: `custom:${model.id || model.model}`,
          label: model.label || model.model,
          modelId: model.model,
          source: 'custom',
          role: routeMeta.role || 'direct',
          isGemini: false,
          contextWindow: Number(model.contextWindow) || 0,
          ...nonStreamUsage,
        });
      }
      if (stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.end(`data: ${JSON.stringify(envelope(mapped))}\n\n`);
      } else json(res, 200, envelope(mapped));
      onErrorState(null);
      logRoute({ status: 200, attempt, durationMs: Date.now() - startedAt });
      return;
    }
  } catch (error) {
    if (!error || typeof error !== 'object') error = new Error('Provider request failed.');
    error.bridgePhase = phase;
    logDebug({ event: 'custom_request_error', level: 'error', requestId, durationMs: Date.now() - startedAt, phase, error });
    const failure = providerFailure(error);
    try { routeMeta?.onError?.(error); } catch { /* Telemetry never breaks routing. */ }
    const canceled = error.name === 'AbortError';
    onErrorState({
      timestamp: Date.now(),
      providerName: String(model.profileName || model.profileId || ''),
      modelId: String(model.model || model.id || ''),
      status: Number.isInteger(error.statusCode) ? error.statusCode : (Number.isInteger(error.status) ? error.status : (canceled ? 504 : 502)),
      code: canceled ? 'ECANCELED' : failure.reason,
      type: '',
      message: canceled ? 'Request was canceled or timed out.' : failure.message,
    });
    throw error;
  } finally { clearTimeout(timeout); }
}

// Fixed, finite diagnostic vocabulary. Do not expose arbitrary error messages or
// codes: a SyntaxError can contain provider text and a socket error can contain
// an endpoint, proxy URL, or other identifying request data.
const PROVIDER_ERRORS = Object.freeze({
  EEMPTYPROVIDEROUTPUT: 'Provider returned no visible text or tool calls (empty or reasoning-only response). Check provider API compatibility.',
  EPROVIDERTRUNCATED: 'Provider stream ended before its completion event.',
  EINVALIDPROVIDERJSON: 'Provider response contained invalid JSON or SSE data.',
  EPROVIDERENCODING: 'Provider response used an invalid or unsupported content encoding.',
  EPROVIDERFORMAT: 'Provider response did not match the selected API format.',
  EPROVIDERFAILED: 'Provider reported a failed response or stream.',
  EPROVIDERNOTTERMINAL: 'Provider did not return a terminal response.',
  EINCOMPLETETOOLCALL: 'Provider returned an incomplete function call. No tool was executed.',
  EINVALIDTOOLARGUMENTS: 'Provider returned invalid tool arguments. No tool was executed.',
  EUNDECLAREDPROVIDERTOOL: 'Provider returned an undeclared tool. No tool was executed.',
  EDUPLICATETOOLCALL: 'Provider returned duplicate function call IDs. No tool was executed.',
  EPROVIDERIDENTITY: 'Provider changed output item identity during the stream. No tool was executed.',
  EPROVIDERTEXTMISMATCH: 'Provider changed text already emitted in the stream.',
  EPROVIDERLIMIT: 'Provider response exceeded a bridge size limit.',
  ETOOLHISTORY: 'A tool result did not match the preceding call in conversation history.',
  ETOOLNAMECOLLISION: 'Declared tool names collided during request conversion.',
  EIMAGESDISABLED: 'This model is configured without image support.',
  EATTACHMENTFORMAT: 'An attachment format is unsupported. Use the agent file tools.',
});
const NETWORK_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'EPROTO', 'ERR_STREAM_PREMATURE_CLOSE']);
const TLS_CODES = new Set(['ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED', 'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT']);
function providerFailure(error) {
  let code = error?.code;
  let detail = Object.hasOwn(PROVIDER_ERRORS, code) ? PROVIDER_ERRORS[code] : '';
  if (!detail && ['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ERR_HTTP_REQUEST_TIMEOUT'].includes(code)) { code = 'ETIMEDOUT'; detail = 'The provider connection timed out.'; }
  if (!detail && NETWORK_CODES.has(code)) { code = 'EPROVIDERNETWORK'; detail = 'The provider connection failed or closed early.'; }
  if (!detail && TLS_CODES.has(code)) { code = 'EPROVIDERTLS'; detail = 'Provider TLS certificate validation failed. TLS verification remains enabled.'; }
  if (!detail) { code = 'EPROVIDERUNKNOWN'; detail = 'Bridge request failed. Check the provider settings, model support, and protocol.'; }
  const phase = ['request', 'stream', 'response'].includes(error?.bridgePhase) ? error.bridgePhase : 'routing';
  return { reason: code, message: detail + ' [BRIDGE:' + code + '; phase=' + phase + ']' };
}

function decodeResponse(bytes, encoding) {
  const options = { maxOutputLength: 16 * 1024 * 1024 };
  if (encoding === 'gzip') return zlib.gunzipSync(bytes, options);
  if (encoding === 'br') return zlib.brotliDecompressSync(bytes, options);
  if (encoding === 'deflate') return zlib.inflateSync(bytes, options);
  return bytes;
}

function googleHost(hostname) {
  return /(^|\.)googleapis\.com$/i.test(hostname) || /(^|\.)google\.com$/i.test(hostname);
}

async function googleRequest(target, options, proxy, fallbackDirect, strictProxy = false) {
  if (!proxy) return request(target, options);
  if (strictProxy || !fallbackDirect) {
    try {
      return await request(target, { ...options, proxy });
    } catch (error) {
      if (error.name === 'AbortError' || options.signal?.aborted) throw error;
      if (strictProxy) throw proxyUnavailableError(error);
      throw error;
    }
  }
  let proxyFailure = '';
  try {
    const upstream = await request(target, { ...options, proxy });
    // A proxy that answered with its own gateway error must not hide a direct
    // Google route. Generation requests are never replayed.
    if (upstream.statusCode < 500) return upstream;
    proxyFailure = `proxy HTTP ${upstream.statusCode}`;
    upstream.destroy();
  } catch (error) {
    if (error.name === 'AbortError' || options.signal?.aborted) throw error;
    proxyFailure = `proxy ${error.code || error.message}`;
  }
  let directFailure = '';
  try {
    const upstream = await request(target, options);
    if (upstream.statusCode < 500) return upstream;
    directFailure = `direct HTTP ${upstream.statusCode}`;
    upstream.destroy();
  } catch (error) {
    if (error.name === 'AbortError' || options.signal?.aborted) throw error;
    directFailure = `direct ${error.code || error.message}`;
  }
  const error = new Error(`Google metadata request failed (${proxyFailure}; ${directFailure}).`);
  error.code = 'EGOOGLEROUTE';
  throw error;
}

function isLoopbackAddress(addr) {
  const value = String(addr || '');
  return value === '127.0.0.1' || value === '::1' || value === '::ffff:127.0.0.1';
}

function buildHubStatePayload(models, catalogSlots, orch, patchStatus, language = 'en') {
  const customModels = (Array.isArray(models) ? models : []).filter(m => m && m.enabled !== false).map(m => {
    const rt = catalogSlots.get(m.id) || {};
    const slot = rt.slot || m.slot;
    const thinkingSlots = rt.thinkingSlots || m.thinkingSlots || {};
    const allowAsOrchestrator = m.allowAsOrchestrator !== undefined ? m.allowAsOrchestrator === true
      : (Array.isArray(m.roles) ? m.roles.includes('orchestrator') : true);
    const allowAsExecutor = m.allowAsExecutor !== undefined ? m.allowAsExecutor === true
      : (m.roles === undefined ? true : (modelHasRole(m, 'executor') || modelHasRole(m, 'chat')));
    const roles = ['chat',
      ...(allowAsExecutor ? ['executor'] : []),
      ...(allowAsOrchestrator ? ['orchestrator'] : [])];
    const levels = activeThinkingLevels(m);
    const variants = levels.length >= 2
      ? levels.map(level => {
        const vslot = thinkingSlots[level.effort] || slot;
        return {
          modelId: `bridge-${m.id}-${level.thinkingSuffix}`,
          label: `${m.label} (${level.thinkingDisplayName})`,
          effort: level.effort,
          slot: vslot,
          model: `MODEL_PLACEHOLDER_M${vslot}`,
          wireModel: `MODEL_PLACEHOLDER_M${vslot}`,
        };
      })
      : [{ modelId: `bridge-${m.id}`, label: m.label, effort: '', slot, model: `MODEL_PLACEHOLDER_M${slot}`, wireModel: `MODEL_PLACEHOLDER_M${slot}` }];
    return {
      id: m.id,
      slug: slug(m),
      label: m.label,
      displayName: m.label,
      source: m.source === 'gemini-web' ? 'gemini-web' : 'custom',
      ...(m.source === 'gemini-web' ? { webName: m.webName || m.label, webEfforts: Array.isArray(m.webEfforts) ? [...m.webEfforts] : [] } : {}),
      enabled: m.enabled !== false,
      enabledInSelector: m.enabledInSelector !== false,
      allowAsOrchestrator,
      allowAsExecutor,
      roles: [...new Set(roles)],
      slot,
      model: `MODEL_PLACEHOLDER_M${slot}`,
      thinkingSlots: { ...thinkingSlots },
      variants,
      profileName: m.profileName || 'Custom API',
      reasoningEffort: m.reasoningEffort || '',
      contextWindow: Number(m.contextWindow) || 0,
      maxOutputTokens: Number(m.maxOutputTokens) || 0,
      supportsImages: m.supportsImages === true,
      advancedParameters: m.advancedParameters === true,
      ...(m.temperature !== undefined ? { temperature: m.temperature } : {}),
      ...(m.topP !== undefined ? { topP: m.topP } : {}),
      icon: typeof m.icon === 'string' && m.icon ? m.icon : 'auto',
      profileId: typeof m.profileId === 'string' ? m.profileId : '',
      ...(m.detectedContextWindow ? { detectedContextWindow: m.detectedContextWindow } : {}),
    };
  });
  const validatedOrch = validateOrchestratorSettings(orch, { tolerant: true });
  const resolvedLang = String(language || '').toLowerCase().startsWith('ru') ? 'ru' : 'en';
  return {
    ok: true,
    language: resolvedLang,
    orchestrator: validatedOrch,
    customModels,
    nativeDefaults: {
      orchestrators: [...DEFAULT_ROLE_LISTS.orchestrators],
      executors: [...DEFAULT_ROLE_LISTS.executors],
    },
    patchStatus,
    hubMode: liveHubMode.mode || (validatedOrch.enabled ? 'orchestrator' : 'direct'),
    selectedModelId: liveHubMode.selectedModelId || '',
    effectiveOrchestratorModelId: validatedOrch.orchestratorModelId || DEFAULT_ORCHESTRATOR_MODEL_ID,
    effectiveOrchestratorEffort: validatedOrch.orchestratorEffort || DEFAULT_ORCHESTRATOR_EFFORT,
    effectiveOrchestratorContextWindow: lastCatalogOrchContext?.effectiveWindow || 0,
    effectiveOrchestratorRoleWindow: lastCatalogOrchContext?.effectiveOrchestratorRoleWindow || lastCatalogOrchContext?.effectiveWindow || 0,
    effectiveExecutorRoleWindow: lastCatalogOrchContext?.effectiveExecutorRoleWindow || lastCatalogOrchContext?.effectiveWindow || 0,
    orchestratorModelMaxWindow: lastCatalogOrchContext?.orchestratorWindow || 0,
    executorModelMaxWindow: lastCatalogOrchContext?.executorWindow || 0,
    nativeCatalogModels: getStockCatalogModels(),
    ...(() => {
      const gs = readGlobalSettingsConfig(CONFIG_DIR);
      const gwCfg = (() => { try { return readGeminiWebConfig(CONFIG_DIR); } catch { return { enabled: false }; } })();
      const gwUsage = readGeminiWebUsageCache(CONFIG_DIR);
      const gwSafety = (() => {
        try {
          const sf = path.join(CONFIG_DIR, 'gemini-web-safety.json');
          if (!fs.existsSync(sf)) return null;
          const parsed = JSON.parse(fs.readFileSync(sf, 'utf8'));
          return parsed && parsed.breaker && parsed.breaker.state === 'PAUSED_SAFETY' ? parsed.breaker : null;
        } catch { return null; }
      })();
      return {
        hideUpgradeBanner: gs.hideUpgradeBanner === true,
        hideClaudeQuota: gs.hideClaudeQuota === true,
        showChatGoogleLimits: gs.showChatGoogleLimits !== false,
        showGeminiWebUsage: gs.showGeminiWebUsage !== false,
        showProviderInModelNames: gs.showProviderInModelNames === true,
        geminiWebEnabled: gwCfg.enabled === true,
        geminiWebAutoStart: gwCfg.autoStart === true,
        geminiWebAutoHide: gwCfg.autoHide !== false,
        geminiWeb: {
          enabled: gwCfg.enabled === true,
          autoStart: gwCfg.autoStart === true,
          autoHide: gwCfg.autoHide !== false,
        },
        geminiWebUsage: gwUsage,
        geminiWebSafetyBreaker: gwSafety,
        uiSettings: {
          hideUpgradeBanner: gs.hideUpgradeBanner === true,
          hideClaudeQuota: gs.hideClaudeQuota === true,
          showChatGoogleLimits: gs.showChatGoogleLimits !== false,
          showGeminiWebUsage: gs.showGeminiWebUsage !== false,
          showProviderInModelNames: gs.showProviderInModelNames === true,
          routeHistoryLimit: gs.routeHistoryLimit === 'all' ? 'all' : (Number(gs.routeHistoryLimit) === 100 ? 100 : 25),
        },
      };
    })(),
  };
}

const HUB_ORCHESTRATOR_KEYS = Object.freeze([
  'enabled', 'executorSlot', 'executorModelId', 'orchestratorModelId', 'reasoningEffort',
  'orchestratorEffort', 'executorEffort',
  'routeLogEnabled', 'stripReasoningContent', 'injectFetchConfigRoles', 'hubPatchEnabled', 'nativeModels', 'contextWindowLimit',
  'orchestratorContextLimit', 'executorContextLimit',
]);

function resolveNativeTargetModel(ref, effort, _nativeModelSlots) {
  // Always resolve to the REAL upstream Cloud Code model ID (e.g. "gemini-helium-high"),
  // never a local LS placeholder enum ("MODEL_PLACEHOLDER_M556") which Google rejects with HTTP 404.
  return resolveUpstreamNativeModel(ref, effort, getStockCatalogModels(), nativeSlotToUpstream);
}

function rewriteGoogleModelBody(raw, headers, newModel) {
  const unpacked = decodeResponse(raw, headers['content-encoding']);
  const data = JSON.parse(unpacked.toString('utf8'));
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Request body must be a JSON object.');
  data.model = newModel;
  if (data.request && typeof data.request === 'object' && !Array.isArray(data.request) &&
      (Object.prototype.hasOwnProperty.call(data.request, 'model') || Object.prototype.hasOwnProperty.call(data.request, 'modelId'))) {
    data.request.model = newModel;
  }
  const out = Buffer.from(JSON.stringify(data), 'utf8');
  const enc = String(headers['content-encoding'] || '').trim().toLowerCase();
  if (enc === 'gzip') return zlib.gzipSync(out);
  if (enc === 'deflate') return zlib.deflateSync(out);
  if (enc === 'br') return zlib.brotliCompressSync(out);
  return out;
}

function pickBrowserDialogPowerShell() {
  if (process.platform !== 'win32') return Promise.resolve(null);
  const psScript = `
Add-Type -AssemblyName System.Windows.Forms
$form = New-Object System.Windows.Forms.Form
$form.TopMost = $true
$form.StartPosition = 'CenterScreen'
$form.Width = 1; $form.Height = 1
$form.ShowInTaskbar = $false
$dlg = New-Object System.Windows.Forms.OpenFileDialog
$dlg.Title = 'Select Chromium browser executable'
$dlg.Filter = 'Executable files (*.exe)|*.exe|All files (*.*)|*.*'
$dlg.CheckFileExists = $true
try {
  $res = $dlg.ShowDialog($form)
  if ($res -eq [System.Windows.Forms.DialogResult]::OK) {
    [Console]::Out.WriteLine($dlg.FileName)
  }
} finally {
  $form.Dispose()
}
`;
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  return new Promise(resolve => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { windowsHide: true, timeout: 120000, encoding: 'utf8' },
      (err, stdout) => {
        if (err) { resolve(null); return; }
        const chosen = String(stdout || '').trim().split(/\r?\n/)[0]?.trim() || '';
        resolve(chosen || null);
      },
    );
  });
}

const GWEB_RETRY_TTL_MS = 420000;
const GWEB_RETRY_MAX_ENTRIES = 64;
const geminiWebRecentFailures = new Map();

function recordGeminiWebFailure(conversationId, now = Date.now()) {
  const key = String(conversationId || 'default').trim();
  for (const [k, v] of geminiWebRecentFailures) {
    if (!v || now - v.lastAt > GWEB_RETRY_TTL_MS) geminiWebRecentFailures.delete(k);
  }
  while (geminiWebRecentFailures.size >= GWEB_RETRY_MAX_ENTRIES && !geminiWebRecentFailures.has(key)) {
    const oldest = geminiWebRecentFailures.keys().next().value;
    if (oldest === undefined) break;
    geminiWebRecentFailures.delete(oldest);
  }
  const prev = geminiWebRecentFailures.get(key);
  const next = prev && now - prev.lastAt <= GWEB_RETRY_TTL_MS
    ? { count: prev.count + 1, lastAt: now }
    : { count: 1, lastAt: now };
  geminiWebRecentFailures.set(key, next);
  return next.count;
}

function clearGeminiWebFailures(conversationId) {
  geminiWebRecentFailures.delete(String(conversationId || 'default').trim());
}

async function forwardGeminiWeb(model, body, stream, res, controller, geminiWebBridge, onDiagnostic, onErrorState = () => {}, routeMeta = null) {
  const startedAt = Date.now();
  const convId = String(routeMeta?.conversationId || 'default');
  const envelope = value => ({ response: value, traceId: '', metadata: {} });
  const { payload: chat, names } = toChatRequest(body, model, stream);
  const roleKey = routeMeta?.role === 'orchestrator' ? 'orchestrator' : (routeMeta?.role === 'executor' ? 'executor' : 'direct');
  let sseStarted = false;
  let heartbeatTimer = null;
  const onClientAbort = () => {
    try {
      const { defaultLogger } = require('./logger.cjs');
      defaultLogger().warn('gweb_client_disconnected', { module: 'gemini-web', conversationId: convId, waitedMs: Date.now() - startedAt });
    } catch { /* ignore */ }
  };
  if (controller?.signal && typeof controller.signal.addEventListener === 'function') {
    controller.signal.addEventListener('abort', onClientAbort, { once: true });
  }
  const ensureSse = () => {
    if (sseStarted) return;
    sseStarted = true;
    if (stream && !res.headersSent && !res.writableEnded && !res.destroyed) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
    }
  };
  // Keep SSE connection alive while Chrome/Gemini Web is thinking or streaming.
  // Pre-send safety/limit checks finish in <1s before the first heartbeat fires, so early 429/403 still return real HTTP status.
  if (stream) {
    heartbeatTimer = setInterval(() => {
      try {
        if (res.writableEnded || res.destroyed) return;
        ensureSse();
        res.write(': ping\n\n');
      } catch { /* ignore */ }
    }, 10000);
    if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();
  }
  try {
    const streamedChunks = [];
    const completion = await geminiWebBridge.completeChat(chat, {
      conversationId: convId,
      roleKey,
      webModelId: model.id,
      webName: model.webName || model.label,
      webLabel: model.label,
      webEfforts: model.webEfforts,
      effort: model.requestThinkingEffort || model.reasoningEffort || '',
      signal: controller.signal,
      timeoutMs: Math.max(Number(model.timeoutMs) || 0, 300000),
      onTextChunk: stream ? delta => {
        streamedChunks.push(delta);
        const partial = {
          candidates: [{ index: 0, content: { role: 'model', parts: [{ text: delta }] } }],
        };
        try {
          ensureSse();
          if (!res.writableEnded && !res.destroyed) {
            res.write(`data: ${JSON.stringify(envelope(partial))}\n\n`);
          }
        } catch { /* ignore */ }
      } : undefined,
    });
    clearGeminiWebFailures(convId);
    const mapped = fromChatResponse(completion, names);
    const usage = extractUsageFromGooglePayload(mapped) || (completion?.usage ? {
      inputTokens: Number(completion.usage.prompt_tokens) || 0,
      outputTokens: Number(completion.usage.completion_tokens) || 0,
      cachedTokens: 0,
      totalTokens: Number(completion.usage.total_tokens) || 0,
      lastContextUsed: Number(completion.usage.prompt_tokens) || 0,
    } : null);
    if (usage && routeMeta?.conversationId) {
      recordConversationUsage(routeMeta.conversationId, {
        key: `gemini-web:${model.id || model.model}`,
        label: model.label || model.model,
        modelId: model.model || model.id,
        source: 'gemini-web',
        role: routeMeta.role || 'direct',
        isGemini: false,
        contextWindow: Number(model.contextWindow) || 1000000,
        ...usage,
      });
    }
    try { routeMeta?.onStatus?.(200); } catch { /* ignore */ }
    if (stream) {
      // Avoid duplicating text already emitted via onTextChunk when no tool calls occurred.
      const msg = completion?.choices?.[0]?.message || {};
      const hasTools = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
      const finalParts = [];
      if (hasTools) {
        const mappedCand = mapped?.candidates?.[0]?.content?.parts || [];
        for (const p of mappedCand) {
          if (p && p.functionCall) finalParts.push(p);
        }
      } else if (streamedChunks.length === 0 && msg.content) {
        finalParts.push({ text: String(msg.content) });
      }
      const finalPayload = {
        candidates: [{
          index: 0,
          finishReason: 'STOP',
          content: { role: 'model', parts: finalParts },
        }],
        ...(mapped?.usageMetadata ? { usageMetadata: mapped.usageMetadata } : {}),
      };
      if (!res.writableEnded && !res.destroyed) {
        ensureSse();
        res.write(`data: ${JSON.stringify(envelope(finalPayload))}\n\n`);
        res.end();
      }
    } else {
      json(res, 200, envelope(mapped));
    }
    onErrorState(null);
    try {
      if (routeMeta?.routeLogEnabled !== false) {
        routeMeta?.routeLogger?.log({
          event: 'orchestrator_route',
          routeKind: routeMeta?.routeKind || 'gemini_web_direct',
          requestId: routeMeta?.hubRequestId,
          requestedModel: routeMeta?.requestedModel,
          targetModel: model.model || model.id,
          role: routeMeta?.role,
          roleSource: routeMeta?.roleSource,
          resolvedModel: model.label || model.model,
          displayName: routeMeta?.displayName,
          effort: routeMeta?.effort,
          providerName: 'Google Web',
          targetType: 'gemini-web',
          provider: 'Google Web',
          stream,
          status: 200,
          durationMs: Date.now() - startedAt,
        });
      }
    } catch { /* ignore */ }
  } catch (error) {
    const canceled = error?.name === 'AbortError';
    const errCodeStr = String(error?.code || (canceled ? 'ECANCELED' : 'EGEMINIWEBERROR'));
    let status = Number.isInteger(error?.statusCode) ? error.statusCode : (canceled ? 504 : 502);
    let errMsg = String(error?.message || 'Google Web request failed.');
    if (errCodeStr === 'EGEMINIWEBLOGIN') status = 401;
    else if (errCodeStr === 'EGEMINIWEBSAFETY') status = 403;
    else if (errCodeStr === 'EGEMINIWEBMODEL') status = 400;
    else if (['EGEMINIWEBSTUCK', 'EGEMINIWEBEMPTY', 'EGEMINIWEBUPSTREAM', 'EGEMINIWEBUNSENT'].includes(errCodeStr)) {
      const failCount = recordGeminiWebFailure(convId);
      if (failCount >= 2) {
        status = 400;
        errMsg = `${errMsg} (Repeated failure x${failCount} — stopping automatic retries.)`;
      }
    }
    try { routeMeta?.onError?.(Object.assign(error || new Error('Google Web error'), { statusCode: status })); } catch { /* ignore */ }
    onDiagnostic(errMsg);
    onErrorState({
      timestamp: Date.now(),
      providerName: 'Google Web',
      modelId: String(model.model || model.id || ''),
      status,
      code: errCodeStr,
      type: '',
      message: errMsg,
    });
    const is429 = status === 429;
    const errStatus = is429
      ? 'RESOURCE_EXHAUSTED'
      : status === 401
        ? 'UNAUTHENTICATED'
        : status === 403
          ? 'PERMISSION_DENIED'
          : status === 400
            ? 'FAILED_PRECONDITION'
            : (canceled ? 'DEADLINE_EXCEEDED' : 'INTERNAL');
    const retryHeaders = Number(error?.retryAfterSec) > 0 ? { 'Retry-After': String(error.retryAfterSec) } : null;
    if (res.headersSent && !res.writableEnded && !res.destroyed) {
      res.end(`data: ${JSON.stringify({ error: { code: status, status: errStatus, reason: errCodeStr, message: errMsg } })}\n\n`);
    } else if (!res.writableEnded && !res.destroyed) {
      json(res, status, { error: { code: status, status: errStatus, reason: errCodeStr, message: errMsg, ...(error?.retryAfterSec ? { retryAfterSec: error.retryAfterSec } : {}) } }, retryHeaders);
    }
  } finally {
    if (controller?.signal && typeof controller.signal.removeEventListener === 'function') {
      controller.signal.removeEventListener('abort', onClientAbort);
    }
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
  }
}

async function startRouter({ loadModels, relayManager, cloudOrigin = GOOGLE_CLOUD, genaiOrigin = GOOGLE_GENAI, aicodeOrigin = 'https://aicode.googleapis.com', baicodeOrigin = 'https://businessaicode.googleapis.com', onDiagnostic = () => {}, onUpstreamError = () => {}, googlePromptConfig = null, bypass = null, bypassConfig = null, orchestratorConfig = null, geminiWebConfig = null, geminiWebBridge: injectedGeminiWebBridge = null, pickBrowserDialog = null, routeLogger = null, environment = process.env, uiTrigger = null, uiStatus = null, saveOrchestratorConfig = null, getPatchStatus = null, getLanguage = null, onOrchestratorSaved = null, saveModelSettings = null, saveUiSettings = null }) {
  const token = crypto.randomBytes(32).toString('hex');
  const prefix = `/bridge/${token}`;
  const triggerToken = uiTrigger && typeof uiTrigger.token === 'string' && /^[a-f0-9]{32,128}$/i.test(uiTrigger.token)
    ? uiTrigger.token : null;
  const triggerPath = triggerToken ? `/agava-ui/${triggerToken}` : null;
  const catalogSlots = new Map();
  const resolveRoutableModels = () => {
    const rawList = (loadModels() || []).map(m => m);
    try {
      const missingSlot = rawList.some(m => m && m.source === 'gemini-web' && !catalogSlots.has(m.id));
      if (missingSlot) {
        const assigned = allocateCatalogSlots(lastRawCatalogForCtx || { models: {} }, rawList);
        for (const m of assigned) catalogSlots.set(m.id, { slot: m.slot, thinkingSlots: m.thinkingSlots });
      }
    } catch { /* fall back to model.slot */ }
    return rawList.map(m => ({ ...m, ...(catalogSlots.get(m.id) || {}) }));
  };
  const thinkingOverrides = new Map();
  const nativeModelSlots = new Map(); // native modelId -> MODEL_PLACEHOLDER_... slot string
  if (typeof getPatchStatus === 'function') setPatchStatusProvider(getPatchStatus);
  const safeGetPatchStatus = () => safePatchStatus(getPatchStatus);
  let lastUpstreamError = null;
  const setUpstreamError = next => {
    lastUpstreamError = next && typeof next === 'object' ? { ...next } : null;
    try { onUpstreamError(lastUpstreamError ? { ...lastUpstreamError } : null); } catch { /* Listener must never affect routing. */ }
  };
  const readBypass = () => {
    if (typeof bypassConfig === 'function') {
      try { return bypassConfig(); } catch { return null; }
    }
    return bypass;
  };
  const googleRouting = () => {
    try { return resolveGoogleRouting(readBypass(), environment); }
    catch { return resolveGoogleRouting(null, environment); }
  };
  const googlePrompt = () => googlePromptConfig ? normalizeGoogleSystemPromptSettings(googlePromptConfig()) : readGoogleSystemPromptSettings();
  const hasExplicitRouteLogger = Boolean(routeLogger);
  const defaultRoutingLogger = routeLogger || createRoutingLogger({ directory: path.join(CONFIG_DIR, 'logs') });
  const isRouteLoggingEnabled = orch => {
    try {
      if (hasExplicitRouteLogger) return orch && orch.routeLogEnabled !== false;
      return readGlobalSettingsConfig(CONFIG_DIR).debugLogging === true;
    } catch { return false; }
  };
  const readOrchestrator = () => {
    try {
      if (typeof orchestratorConfig === 'function') return orchestratorConfig();
      if (orchestratorConfig && typeof orchestratorConfig === 'object') return orchestratorConfig;
      return readOrchestratorConfig(CONFIG_DIR);
    } catch { return validateOrchestratorSettings(undefined, { tolerant: true }); }
  };
  const readGeminiWeb = () => {
    try {
      if (typeof geminiWebConfig === 'function') return validateGeminiWebSettings(geminiWebConfig(), { tolerant: true });
      if (geminiWebConfig && typeof geminiWebConfig === 'object') return validateGeminiWebSettings(geminiWebConfig, { tolerant: true });
      return readGeminiWebConfig(CONFIG_DIR);
    } catch { return validateGeminiWebSettings(undefined, { tolerant: true }); }
  };
  let geminiWebBridgeInstance = injectedGeminiWebBridge || null;
  const getGeminiWebBridge = () => {
    if (!geminiWebBridgeInstance) {
      geminiWebBridgeInstance = new GeminiWebBridge({
        dataDir: CONFIG_DIR,
        getConfig: readGeminiWeb,
      });
    }
    return geminiWebBridgeInstance;
  };
  const writeRouteLog = (orch, entry) => {
    try {
      if (!isRouteLoggingEnabled(orch)) return;
      defaultRoutingLogger?.log({ event: 'orchestrator_route', ...entry });
    } catch { /* Logging must never affect routing. */ }
  };
  let base;
  const chatStatsStoreRef = getChatStatsStore();
  const server = http.createServer(async (req, res) => {
    const controller = new AbortController();
    res.on('close', () => { if (!res.writableEnded) controller.abort(); });
    const deadline = setTimeout(() => controller.abort(), 600000);
    deadline.unref?.();
    const requestId = crypto.randomUUID();
    const requestStartedAt = Date.now();
    let googleMetadata = false;
    let requestModelId = null;
    let nativeRouteContext = null;
    let telemetryHandle = null;
    let orchestratorRewrittenBody = null;
    let orchestratorRouteKind = 'native_passthrough';
    try {
      // IDE pill trigger: loopback only, POST only, per-session random token and
      // loopback Host + Origin/Referer verification. No user data crosses it.
      if (triggerPath && req.url === triggerPath) {
        const remote = String(req.socket?.remoteAddress || '');
        const loopbackRemote = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
        const host = String(req.headers.host || '');
        const hostOk = host === new URL(base).host;
        const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
        const referer = typeof req.headers.referer === 'string' ? req.headers.referer : '';
        const loopbackOrigin = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;
        const hostOrigin = value => !value || loopbackOrigin.test(value) || value === 'null' ||
          value === 'vscode-file://vscode-app' || value === 'file://';
        const hostReferer = value => !value || loopbackOrigin.test(value) ||
          /^vscode-file:\/\/vscode-app(?:\/|$)/i.test(value) || /^file:\/\//i.test(value);
        // A loopback Origin is authoritative; IDE wrappers may supply a nonstandard Referer.
        // Opaque/file origins still require an IDE/file Referer. Host, peer and POST token remain mandatory.
        const originOk = hostOrigin(origin) && (loopbackOrigin.test(origin) || hostReferer(referer));
        const corsOrigin = originOk && (origin || referer)
          ? (origin || (loopbackOrigin.test(referer) ? new URL(referer).origin : 'null'))
          : '*';
        const corsHeaders = originOk ? {
          'Access-Control-Allow-Origin': corsOrigin,
          'Access-Control-Allow-Headers': 'x-agava-trigger, content-type',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Max-Age': '600',
          ...(corsOrigin !== '*' ? { Vary: 'Origin' } : {}),
        } : {};
        const originClass = !origin ? 'empty' : origin === 'null' ? 'null' : loopbackOrigin.test(origin) ? 'loopback' :
          origin === 'vscode-file://vscode-app' ? 'vscode-file' : origin === 'file://' ? 'file' : 'other';
        const refererClass = !referer ? 'empty' : loopbackOrigin.test(referer) ? 'loopback' :
          /^vscode-file:\/\/vscode-app(?:\/|$)/i.test(referer) ? 'vscode-file' : /^file:\/\//i.test(referer) ? 'file' : 'other';
        // Browser CORS preflight from the Antigravity hub renderer (custom header).
        if (req.method === 'OPTIONS') {
          if (loopbackRemote && hostOk && originOk) {
            res.writeHead(204, { ...corsHeaders, 'Cache-Control': 'no-store' });
            res.end();
            return;
          }
          logEvent({ module: 'router', event: 'ui_trigger_preflight_denied', level: 'warn',
            remote: loopbackRemote ? 'loopback' : 'other', hostOk, origin: originClass, referer: refererClass });
          json(res, 403, { error: { message: 'Bridge UI trigger denied.' } });
          return;
        }
        let supplied = String(req.headers['x-agava-trigger'] || '');
        let clickId = '';
        let triggerRect = null;
        if (req.method === 'POST') {
          try {
            const body = (await readLimited(req, 2048)).toString('utf8');
            const separator = body.indexOf(':');
            if (!supplied) supplied = separator < 0 ? body : body.slice(0, separator);
            if (separator >= 0) {
              const [candidate, geometry] = body.slice(separator + 1).split('|', 2);
              if (/^[A-Za-z0-9_-]{1,64}$/.test(candidate)) clickId = candidate;
              if (geometry) {
                try {
                  const rect = JSON.parse(geometry);
                  if (['x', 'y', 'width', 'height'].every(key => Number.isFinite(rect[key]) && Math.abs(rect[key]) <= 100000)
                    && rect.width >= 0 && rect.height >= 0) triggerRect = rect;
                } catch { /* Optional geometry never grants access. */ }
              }
            }
          } catch { if (!supplied) supplied = ''; }
        }
        let tokenOk = false;
        try {
          const a = Buffer.from(supplied);
          const b = Buffer.from(triggerToken);
          tokenOk = a.length === b.length && crypto.timingSafeEqual(a, b);
        } catch { tokenOk = false; }
        const remoteLoopback = loopbackRemote;
        if (req.method !== 'POST' || !remoteLoopback || !hostOk || !originOk || !tokenOk) {
          const reason = req.method !== 'POST' ? 'method' : !remoteLoopback ? 'remote' : !hostOk ? 'host' :
            !hostOrigin(origin) ? 'origin' : !hostReferer(referer) ? 'referer' : 'token';
          logEvent({ module: 'router', event: 'ui_trigger_denied', level: 'warn', reason, method: req.method,
            remote: remoteLoopback ? 'loopback' : 'other', hostOk, origin: originClass, referer: refererClass });
          json(res, 403, { error: { message: 'Bridge UI trigger denied.' } }, corsHeaders);
          return;
        }
        logEvent({ module: 'router', event: 'ui_trigger_accepted', level: 'info', origin: originClass, referer: refererClass, clickId: clickId || null });
        try { if (typeof uiTrigger.onTrigger === 'function') uiTrigger.onTrigger({ clickId , rect: triggerRect }); } catch { /* trigger best effort */ }
        json(res, 200, { ok: true }, corsHeaders);
        return;
      }
      // Internal Hub state/orchestrator API for main-process proxying (strictly no Origin, no CORS, server-to-server).
      if (String(req.url || '').startsWith('/agava-hub/')) {
        const hubJsonHeaders = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
        if (!triggerToken) { json(res, 404, { ok: false, error: 'Not found.' }, hubJsonHeaders); return; }
        const remoteOk = isLoopbackAddress(req.socket?.remoteAddress);
        const hostOk = req.headers.host === new URL(base).host;
        if (!remoteOk || !hostOk || req.headers.origin || req.headers['sec-fetch-site']) {
          json(res, 403, { ok: false, error: 'Forbidden.' }, hubJsonHeaders);
          return;
        }
        const match = /^\/agava-hub\/([^/]+)\/(state|orchestrator|mode|usage|model-settings|active-models|ui-settings|chat-stats|chat-quota|chat-deleted|chat-sync|active-chat|pick-browser|gemini-web\/status|gemini-web\/scan|gemini-web\/sync-models|gemini-web\/usage\/refresh|gemini-web\/action|gemini-web\/safety|gemini-web\/safety\/reset-breaker|gemini-web\/safety\/reset-counters)\/?$/.exec(String(req.url).split('?')[0]);
        if (!match) { json(res, 404, { ok: false, error: 'Not found.' }, hubJsonHeaders); return; }
        let tokenOk = false;
        try {
          const a = Buffer.from(match[1]);
          const b = Buffer.from(triggerToken);
          tokenOk = a.length === b.length && crypto.timingSafeEqual(a, b);
        } catch { tokenOk = false; }
        if (!tokenOk) { json(res, 403, { ok: false, error: 'Forbidden.' }, hubJsonHeaders); return; }
        if (match[2] === 'usage' || match[2] === 'chat-stats') {
          if (req.method !== 'GET') { json(res, 405, { ok: false, error: 'Method not allowed.' }, hubJsonHeaders); return; }
          const parsedUrl = new URL(String(req.url), originBase);
          const convId = String(parsedUrl.searchParams.get('conversationId') || parsedUrl.searchParams.get('chatId') || '').trim().slice(0, 160);
          if (!convId || !safeChatIdForStats(convId)) {
            json(res, 400, { ok: false, error: 'Valid chatId/conversationId is required.' }, hubJsonHeaders);
            return;
          }
          if (safeChatIdForStats(convId)) lastActiveHubChatId = convId;
          const store = getChatStatsStore();
          let persisted = [];
          let googleQuota = { gemini: { spent5hPct: 0, spentWeeklyPct: 0 }, claude: { spent5hPct: 0, spentWeeklyPct: 0 } };
          let nativeFamilies = { gemini: false, claude: false };
          try {
            persisted = store ? store.getModelsList(convId) : [];
            if (store) {
              googleQuota = store.getGoogleQuota(convId);
              nativeFamilies = store.getNativeFamilies(convId);
            }
          } catch { /* best effort */ }
          const mergedModels = mergeUsageModelLists(getConversationUsage(convId), persisted);
          json(res, 200, { ok: true, conversationId: convId, models: mergedModels, googleQuota, nativeFamilies }, hubJsonHeaders);
          return;
        }
        if (match[2] === 'state') {
          if (req.method !== 'GET') { json(res, 405, { ok: false, error: 'Method not allowed.' }, hubJsonHeaders); return; }
          let currentModels = [];
          try {
            const rawList = loadModels() || [];
            const missingSlot = rawList.some(m => m && m.source === 'gemini-web' && !catalogSlots.has(m.id));
            if (missingSlot) {
              const assigned = allocateCatalogSlots(lastRawCatalogForCtx || { models: {} }, rawList);
              for (const m of assigned) catalogSlots.set(m.id, { slot: m.slot, thinkingSlots: m.thinkingSlots });
            }
            currentModels = rawList.map(m => ({ ...m, ...(catalogSlots.get(m.id) || {}) }));
            lastTelemetryModels = currentModels;
          } catch { currentModels = []; }
          const orch = validateOrchestratorSettings(readOrchestrator(), { tolerant: true });
          lastTelemetryOrch = orch;
          const lang = (() => {
            try {
              if (typeof getLanguage === 'function') {
                const l = getLanguage();
                if (l === 'ru' || l === 'en') return l;
              }
            } catch { /* fall through to preference files */ }
            for (const pf of ['runtime-ui-preferences.json', 'manager-preferences.json']) {
              try {
                const obj = JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, pf), 'utf8'));
                if (obj && (obj.language === 'ru' || obj.language === 'en')) return obj.language;
              } catch { /* try next */ }
            }
            return 'en';
          })();
          const stPayload = buildHubStatePayload(currentModels, catalogSlots, orch, safeGetPatchStatus(), lang);
          try {
            const liveGwCfg = readGeminiWeb();
            stPayload.geminiWebEnabled = liveGwCfg && liveGwCfg.enabled === true;
            const liveDataDir = process.env.AGAVA_DATA_DIR || CONFIG_DIR;
            stPayload.geminiWebUsage = geminiWebBridgeInstance && typeof geminiWebBridgeInstance.getCachedUsage === 'function'
              ? geminiWebBridgeInstance.getCachedUsage()
              : readGeminiWebUsageCache(liveDataDir);
            if (geminiWebBridgeInstance && typeof geminiWebBridgeInstance.getSafetyStatus === 'function') {
              const s = geminiWebBridgeInstance.getSafetyStatus();
              stPayload.geminiWebSafetyBreaker = s && s.breaker && s.breaker.state === 'PAUSED_SAFETY' ? s.breaker : null;
            }
          } catch { /* ignore */ }
          json(res, 200, stPayload, hubJsonHeaders);
          return;
        }
        if (match[2] === 'gemini-web/status') {
          const bridge = getGeminiWebBridge();
          const st = await bridge.status({ withUsage: false, manual: false });
          json(res, 200, { ok: true, status: st, config: readGeminiWeb(), models: readGeminiWebModelsCache(CONFIG_DIR).models }, hubJsonHeaders);
          return;
        }
        if (match[2] === 'gemini-web/scan') {
          const browsers = scanChromiumBrowsers();
          json(res, 200, { ok: true, browsers }, hubJsonHeaders);
          return;
        }
        if (match[2] === 'gemini-web/safety') {
          if (req.method !== 'GET') { json(res, 405, { ok: false, error: 'Method not allowed.' }, hubJsonHeaders); return; }
          json(res, 200, { ok: true, safety: getGeminiWebBridge().getSafetyStatus() }, hubJsonHeaders);
          return;
        }
        if (match[2] === 'pick-browser') {
          if (req.method !== 'POST') { json(res, 405, { ok: false, error: 'Method not allowed.' }, hubJsonHeaders); return; }
          const picked = typeof pickBrowserDialog === 'function' ? await pickBrowserDialog() : await pickBrowserDialogPowerShell();
          const validation = picked ? validateBrowserExecutable(picked) : null;
          json(res, 200, { ok: true, path: picked || null, canceled: !picked, validation }, hubJsonHeaders);
          return;
        }
        if (req.method !== 'POST') { json(res, 405, { ok: false, error: 'Method not allowed.' }, hubJsonHeaders); return; }
        let rawBody = '';
        let totalBytes = 0;
        let tooLarge = false;
        try {
          for await (const chunk of req) {
            totalBytes += chunk.length;
            if (totalBytes > 64 * 1024) { tooLarge = true; continue; }
            rawBody += chunk.toString('utf8');
          }
        } catch {
          json(res, 400, { ok: false, error: 'Failed to read request body.' }, hubJsonHeaders);
          return;
        }
        if (tooLarge) { json(res, 413, { ok: false, error: 'Request body exceeds 64 KB limit.' }, hubJsonHeaders); return; }
        if (match[2] === 'gemini-web/safety/reset-breaker' || match[2] === 'gemini-web/safety/reset-counters') {
          try {
            const bridge = getGeminiWebBridge();
            const safety = match[2].endsWith('reset-breaker') ? bridge.resetSafetyBreaker() : bridge.resetSendCounters();
            json(res, 200, { ok: true, safety }, hubJsonHeaders);
          } catch (err) {
            json(res, 400, { ok: false, error: String(err?.message || 'Google Web safety reset failed.') }, hubJsonHeaders);
          }
          return;
        }
        let parsed;
        try { parsed = JSON.parse(rawBody); } catch { parsed = null; }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          json(res, 400, { ok: false, error: 'Body must be a JSON object.' }, hubJsonHeaders);
          return;
        }
        if (match[2] === 'gemini-web/usage/refresh') {
          try {
            const bridge = getGeminiWebBridge();
            const out = await bridge.refreshUsageManual({ force: parsed.force !== false });
            json(res, 200, { ...out, ok: Boolean(out && out.ok) }, hubJsonHeaders);
          } catch (err) {
            json(res, 200, { ok: false, error: String(err?.message || 'Failed to refresh Google Web limits.') }, hubJsonHeaders);
          }
          return;
        }
        if (match[2] === 'gemini-web/sync-models') {
          try {
            const bridge = getGeminiWebBridge();
            const synced = await bridge.syncModels();
            if (!synced || synced.ok === false || !Array.isArray(synced.models) || synced.models.length === 0) {
              json(res, 200, { ok: false, models: synced?.models || [], error: String(synced?.error || 'No Google Web models found. Sign in to Gemini Web and try again.') }, hubJsonHeaders);
              return;
            }
            json(res, 200, { ok: true, ...synced }, hubJsonHeaders);
          } catch (err) {
            json(res, 200, { ok: false, error: String(err?.message || 'Failed to sync Google Web models.') }, hubJsonHeaders);
          }
          return;
        }
        if (match[2] === 'gemini-web/action') {
          try {
            const bridge = getGeminiWebBridge();
            const act = String(parsed.action || '').trim();
            let result;
            if (act === 'show') result = await bridge.showBrowser();
            else if (act === 'hide') result = await bridge.hideBrowser();
            else if (act === 'stop') result = await bridge.stopGeneration();
            else if (act === 'close') result = await bridge.close();
            else if (act === 'sync-models') {
              const synced = await bridge.syncModels();
              result = (!synced || synced.ok === false || !Array.isArray(synced.models) || synced.models.length === 0)
                ? { ok: false, models: synced?.models || [], error: String(synced?.error || 'No Google Web models found. Sign in to Gemini Web and try again.') }
                : { ok: true, ...synced };
            }
            else if (act === 'set-model-enabled') result = bridge.setModelEnabled(parsed.modelId, parsed.enabled === true);
            else if (act === 'usage') result = await bridge.browser.getUsage({ force: parsed.force === true, manual: true });
            else if (act === 'safety') result = bridge.getSafetyStatus();
            else if (act === 'reset-breaker') result = bridge.resetSafetyBreaker();
            else if (act === 'reset-counters') result = bridge.resetSendCounters();
            else result = await bridge.status({ withUsage: true, manual: parsed.manual !== false, forceUsage: parsed.force === true });
            json(res, 200, (act === 'sync-models' && result?.ok === false) ? { ok: false, action: act, result, error: result.error } : { ok: true, action: act, result }, hubJsonHeaders);
          } catch (err) {
            json(res, 400, { ok: false, error: String(err?.message || 'Google Web action failed.') }, hubJsonHeaders);
          }
          return;
        }
        if (match[2] === 'chat-deleted') {
          const chatId = String(parsed.chatId || parsed.conversationId || '').trim().slice(0, 256);
          if (!chatId) { json(res, 400, { ok: false, error: 'chatId is required.' }, hubJsonHeaders); return; }
          try { await getChatStatsStore()?.deleteChat(chatId); } catch { /* ignore */ }
          try { geminiWebBridgeInstance?.deleteChat(chatId); } catch { /* ignore */ }
          clearConversationUsage(chatId);
          json(res, 200, { ok: true, deleted: chatId }, hubJsonHeaders);
          return;
        }
        if (match[2] === 'active-chat') {
          const convId = String(parsed.conversationId || parsed.chatId || '').trim().slice(0, 160);
          if (convId && safeChatIdForStats(convId)) lastActiveHubChatId = convId;
          json(res, 200, { ok: true, conversationId: lastActiveHubChatId }, hubJsonHeaders);
          return;
        }
        if (match[2] === 'chat-quota') {
          try {
            const store = getChatStatsStore();
            const convId = String(parsed.conversationId || parsed.chatId || '').trim().slice(0, 160);
            if (convId && safeChatIdForStats(convId)) lastActiveHubChatId = convId;
            if (store) {
              if (convId && parsed.nativeRequest === true) {
                store.noteNativeRequest(convId, typeof parsed.modelId === 'string' ? parsed.modelId : '');
              }
              if (convId && parsed.nativeFamilies && typeof parsed.nativeFamilies === 'object') {
                // UI trajectory flags (nativeFamilies) are display hints only — never mark native requests or touch baseline.
                if (parsed.nativeFamilies.gemini === true) store.markNativeFamily(convId, 'gemini');
                if (parsed.nativeFamilies.claude === true) store.markNativeFamily(convId, 'claude');
              }
              if (parsed.nativeContextWindow && typeof parsed.nativeContextWindow === 'object') {
                const ncw = Number(parsed.nativeContextWindow.contextWindow);
                const nKey = String(parsed.nativeContextWindow.key || '');
                const nLbl = String(parsed.nativeContextWindow.label || '');
                const appliedCw = recordObservedNativeWindow(nKey, nLbl, ncw);
                if (appliedCw > 0) {
                  if (convId) {
                    const mmap = conversationUsageMap.get(convId);
                    if (mmap) {
                      const probeEntry = { key: nKey, label: nLbl, modelId: nKey };
                      for (const mItem of mmap.values()) {
                        if (!mItem || mItem.source === 'custom' || String(mItem.key).startsWith('custom:') || String(mItem.key).startsWith('bridge-')) continue;
                        const mW = lookupObservedNativeWindow({ key: mItem.key, label: mItem.label, modelId: mItem.modelId });
                        const directMatch = (nKey && (mItem.key === nKey || mItem.key === 'native:' + nKey || mItem.modelId === nKey)) ||
                          (mW === appliedCw && (lookupObservedNativeWindow(probeEntry) === appliedCw));
                        if (directMatch) { mItem.contextWindow = appliedCw; mItem.hasRealWindow = true; }
                      }
                    }
                    if (store && typeof store.updateModelContextWindow === 'function') {
                      if (nKey) store.updateModelContextWindow(convId, nKey, appliedCw);
                      if (nLbl) store.updateModelContextWindow(convId, nLbl, appliedCw);
                    }
                  }
                }
              }
              const buckets = Array.isArray(parsed.buckets) ? parsed.buckets : extractQuotaBucketsFromPayload(parsed);
              store.ingestQuotaSnapshot(buckets, { fallbackChatId: convId || undefined });
            }
            const googleQuota = store && convId ? store.getGoogleQuota(convId) : { gemini: { spent5hPct: 0, spentWeeklyPct: 0 }, claude: { spent5hPct: 0, spentWeeklyPct: 0 } };
            const nativeFamilies = store && convId ? store.getNativeFamilies(convId) : { gemini: false, claude: false };
            json(res, 200, { ok: true, googleQuota, nativeFamilies }, hubJsonHeaders);
          } catch (error) {
            json(res, 400, { ok: false, error: String(error?.message || 'Invalid quota snapshot.').slice(0, 300) }, hubJsonHeaders);
          }
          return;
        }
        if (match[2] === 'chat-sync') {
          const chatIds = Array.isArray(parsed.chatIds) ? parsed.chatIds.filter(id => typeof id === 'string' && id).slice(0, 5000) : [];
          const store = getChatStatsStore();
          const result = store ? await store.pruneOrphaned(chatIds) : { deleted: 0, skipped: 0 };
          json(res, 200, { ok: true, deleted: result.deleted, skipped: result.skipped }, hubJsonHeaders);
          return;
        }
        if (match[2] === 'mode') {
          try {
            const hm = setHubMode(parsed);
            json(res, 200, { ok: true, hubMode: hm }, hubJsonHeaders);
          } catch (error) {
            json(res, 400, { ok: false, error: String(error?.message || 'Invalid mode.').slice(0, 300) }, hubJsonHeaders);
          }
          return;
        }
        if (match[2] === 'active-models') {
          try {
            const list = ingestActiveMenuModels(parsed.models || parsed.activeModels || []);
            json(res, 200, { ok: true, nativeCatalogModels: list }, hubJsonHeaders);
          } catch (error) {
            json(res, 400, { ok: false, error: String(error?.message || 'Invalid active models.').slice(0, 300) }, hubJsonHeaders);
          }
          return;
        }
        if (match[2] === 'ui-settings') {
          try {
            const { ConfigStore } = require('./config.cjs');
            const st = new ConfigStore(null, CONFIG_DIR);
            const cur = st.readGlobalSettings();
            const patch = {};
            if (typeof parsed.hideUpgradeBanner === 'boolean') patch.hideUpgradeBanner = parsed.hideUpgradeBanner;
            if (typeof parsed.hideClaudeQuota === 'boolean') patch.hideClaudeQuota = parsed.hideClaudeQuota;
            if (typeof parsed.showChatGoogleLimits === 'boolean') patch.showChatGoogleLimits = parsed.showChatGoogleLimits;
            if (typeof parsed.showGeminiWebUsage === 'boolean') patch.showGeminiWebUsage = parsed.showGeminiWebUsage;
            if (typeof parsed.showProviderInModelNames === 'boolean') patch.showProviderInModelNames = parsed.showProviderInModelNames;
            if (parsed.routeHistoryLimit !== undefined) {
              const rl = parsed.routeHistoryLimit === 'all' || parsed.routeHistoryLimit === '\u221e' ? 'all' : Number(parsed.routeHistoryLimit);
              if (rl === 25 || rl === 100 || rl === 'all') patch.routeHistoryLimit = rl;
            }
            const next = typeof saveUiSettings === 'function' ? saveUiSettings(patch) : st.saveGlobalSettings({ ...cur, ...patch });
            json(res, 200, { ok: true, settings: { hideUpgradeBanner: next.hideUpgradeBanner === true, hideClaudeQuota: next.hideClaudeQuota === true, showChatGoogleLimits: next.showChatGoogleLimits !== false, showGeminiWebUsage: next.showGeminiWebUsage !== false, showProviderInModelNames: next.showProviderInModelNames === true, routeHistoryLimit: next.routeHistoryLimit || 25 } }, hubJsonHeaders);
          } catch (error) {
            json(res, 400, { ok: false, error: String(error?.message || 'Invalid UI settings.').slice(0, 300) }, hubJsonHeaders);
          }
          return;
        }
        if (match[2] === 'model-settings') {
          try {
            const { ConfigStore } = require('./config.cjs');
            const store = new ConfigStore(null, CONFIG_DIR);
            const targetProfileId = typeof parsed.profileId === 'string' ? parsed.profileId : '';
            const targetModelId = typeof parsed.modelId === 'string' ? parsed.modelId : '';
            const changes = parsed.changes && typeof parsed.changes === 'object' && !Array.isArray(parsed.changes) ? parsed.changes : {};
            if (!targetModelId) throw new Error('modelId is required.');
            let targetProfile = targetProfileId ? store.list().find(p => p.id === targetProfileId) : null;
            if (!targetProfile) targetProfile = store.list().find(p => (p.models || []).some(m => m.id === targetModelId || m.model === targetModelId));
            if (!targetProfile) throw new Error('Model profile not found.');
            const targetModel = (targetProfile.models || []).find(m => m.id === targetModelId || m.model === targetModelId);
            if (!targetModel) throw new Error('Model not found.');
            const patch = {};
            if (Object.prototype.hasOwnProperty.call(changes, 'contextWindow')) patch.contextWindow = changes.contextWindow;
            if (Object.prototype.hasOwnProperty.call(changes, 'maxOutputTokens')) patch.maxOutputTokens = changes.maxOutputTokens;
            if (Object.prototype.hasOwnProperty.call(changes, 'supportsImages')) patch.supportsImages = changes.supportsImages === true;
            if (Object.prototype.hasOwnProperty.call(changes, 'advancedParameters')) patch.advancedParameters = changes.advancedParameters === true;
            if (Object.prototype.hasOwnProperty.call(changes, 'temperature')) patch.temperature = changes.temperature === '' || changes.temperature === null ? undefined : Number(changes.temperature);
            if (Object.prototype.hasOwnProperty.call(changes, 'topP')) patch.topP = changes.topP === '' || changes.topP === null ? undefined : Number(changes.topP);
            if (Object.prototype.hasOwnProperty.call(changes, 'icon')) patch.icon = changes.icon;
            const nextModels = targetProfile.models.map(m => (m.id === targetModel.id ? { ...m, ...patch } : m));
            if (typeof saveModelSettings === 'function') {
              saveModelSettings(targetProfile.id, nextModels);
            } else {
              store.save({
                id: targetProfile.id,
                revision: targetProfile.revision,
                name: targetProfile.name,
                baseUrl: targetProfile.baseUrl,
                apiMode: targetProfile.apiMode,
                enabled: targetProfile.enabled,
                icon: targetProfile.icon,
                timeoutMs: targetProfile.timeoutMs,
                spoofOpenCode: targetProfile.spoofOpenCode,
                relay: targetProfile.relay,
                systemPromptEnabled: targetProfile.systemPromptEnabled,
                systemPromptMode: targetProfile.systemPromptMode,
                systemPromptPreset: targetProfile.systemPromptPreset,
                systemPromptText: targetProfile.systemPromptText,
                preserveIdeBase: targetProfile.preserveIdeBase,
                captureSystemPrompt: targetProfile.captureSystemPrompt,
                models: nextModels,
              });
            }
            const freshModels = (loadModels() || []).map(m => ({ ...m, ...(catalogSlots.get(m.id) || {}) }));
            const orchNow = validateOrchestratorSettings(readOrchestrator(), { tolerant: true });
            const lang = (() => {
            try {
              if (typeof getLanguage === 'function') {
                const l = getLanguage();
                if (l === 'ru' || l === 'en') return l;
              }
            } catch { /* fall through to preference files */ }
            for (const pf of ['runtime-ui-preferences.json', 'manager-preferences.json']) {
              try {
                const obj = JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, pf), 'utf8'));
                if (obj && (obj.language === 'ru' || obj.language === 'en')) return obj.language;
              } catch { /* try next */ }
            }
            return 'en';
          })();
            json(res, 200, { ok: true, customModels: buildHubStatePayload(freshModels, catalogSlots, orchNow, safeGetPatchStatus(), lang).customModels }, hubJsonHeaders);
          } catch (error) {
            json(res, 400, { ok: false, error: String(error?.message || 'Invalid model settings.').slice(0, 400) }, hubJsonHeaders);
          }
          return;
        }
        const allowedPatch = {};
        for (const key of HUB_ORCHESTRATOR_KEYS) {
          if (Object.prototype.hasOwnProperty.call(parsed, key)) allowedPatch[key] = parsed[key];
        }
        if (Object.prototype.hasOwnProperty.call(allowedPatch, 'executorEffort') && !Object.prototype.hasOwnProperty.call(allowedPatch, 'reasoningEffort')) {
          allowedPatch.reasoningEffort = allowedPatch.executorEffort;
        } else if (Object.prototype.hasOwnProperty.call(allowedPatch, 'reasoningEffort') && !Object.prototype.hasOwnProperty.call(allowedPatch, 'executorEffort')) {
          allowedPatch.executorEffort = allowedPatch.reasoningEffort;
        }
        let current;
        try { current = validateOrchestratorSettings(readOrchestrator(), { tolerant: true }); }
        catch { current = validateOrchestratorSettings(undefined, { tolerant: true }); }
        let saved;
        try {
          const merged = validateOrchestratorSettings({ ...current, ...allowedPatch });
          if (typeof saveOrchestratorConfig === 'function') {
            saved = saveOrchestratorConfig(allowedPatch);
          } else {
            const { ConfigStore } = require('./config.cjs');
            saved = new ConfigStore(null, CONFIG_DIR).saveOrchestrator(merged);
          }
          saved = validateOrchestratorSettings(saved || merged, { tolerant: true });
        } catch (error) {
          json(res, 400, { ok: false, error: String(error?.message || 'Invalid orchestrator settings.').slice(0, 500) }, hubJsonHeaders);
          return;
        }
        lastTelemetryOrch = saved;
        try { lastCatalogOrchContext = computeEffectiveOrchestratorWindow(lastRawCatalogForCtx, lastAssignedModelsForCtx, saved, getStockCatalogModels()); } catch { /* ignore */ }
        try { if (typeof onOrchestratorSaved === 'function') onOrchestratorSaved(saved, allowedPatch); } catch { /* ignore */ }
        json(res, 200, { ok: true, orchestrator: saved }, hubJsonHeaders);
        return;
      }

      // No browser access and no externally supplied destination URL.
      if (req.headers.origin || req.headers['sec-fetch-site'] || req.headers.host !== new URL(base).host ||
          !req.url?.startsWith(`${prefix}/`)) {
        json(res, 403, { error: { message: 'Bridge access denied.' } });
        return;
      }
      const tail = req.url.slice(prefix.length);
      const lane = tail.startsWith('/cloud/') ? 'cloud' : tail.startsWith('/genai/') ? 'genai' :
        tail.startsWith('/aicode/') ? 'aicode' : tail.startsWith('/baicode/') ? 'baicode' : null;
      if (!lane || !['POST', 'GET'].includes(req.method)) { json(res, 404, { error: { message: 'Unknown bridge route.' } }); return; }
      const route = tail.slice(lane.length + 1);
      const isConfigFetchRoute = (lane === 'aicode' || lane === 'baicode') && req.method === 'POST' && /:fetchConfig$/i.test(route.split('?')[0]);
      const isListExperimentsRoute = lane === 'cloud' && req.method === 'POST' && /\/listExperiments$/i.test(route.split('?')[0]);
      const raw = await readLimited(req, 32 * 1024 * 1024);
      const models = resolveRoutableModels();
      lastTelemetryModels = models;
      const generation = isGoogleGenerationRoute(route);
      if (req.method === 'POST' && raw.length) {
        try {
          const parsedForModel = JSON.parse(decodeResponse(raw, req.headers['content-encoding']).toString('utf8'));
          requestModelId = parsedForModel && typeof parsedForModel === 'object'
            ? (parsedForModel.model || parsedForModel.modelId || parsedForModel.model_id || parsedForModel.request?.model || parsedForModel.request?.modelId || null)
            : null;
        } catch { /* Non-JSON body */ }
      }
      try {
        const routingNow = googleRouting();
        logDebug({
          event: 'google_request', requestId, method: req.method, lane, route: route.split('?')[0],
          url: redactUrl(lane === 'cloud' ? cloudOrigin : lane === 'genai' ? genaiOrigin : lane === 'aicode' ? aicodeOrigin : baicodeOrigin), model: requestModelId,
          proxyMode: routingNow.mode, proxy: redactUrl(routingNow.proxy || ''), strictProxyNoFallback: routingNow.strict === true,
          headers: headersForLog(req.headers), body: parseBodyForLog(raw),
        });
      } catch { /* Debug logging must never affect routing. */ }
      let conversationId = '';
      if (generation && req.method === 'POST') {
        const unpacked = decodeResponse(raw, req.headers['content-encoding']);
        const data = JSON.parse(unpacked.toString('utf8'));
        conversationId = extractConversationId(req, data);
        if (!conversationId && lastActiveHubChatId) conversationId = lastActiveHubChatId;
        const id = data.model || data.modelId || data.model_id;
        requestModelId = typeof id === 'string' ? id : requestModelId;
        const findModelForRequest = (reqId) => {
          if (!reqId) return null;
          const direct = models.find(m => matchesModel(m, reqId));
          if (direct) return direct;
          // Also match model id / bridge-<id> / bridge-<id>-<effort> and catalogSlots placeholders explicitly.
          const clean = String(reqId).replace(/^models\//, '');
          const byRef = models.find(m => m && (m.id === clean || m.model === clean || slug(m) === clean || matchesModelReference(m, clean)));
          if (byRef) return byRef;
          const phMatch = /^(?:models\/)?MODEL_PLACEHOLDER_M(\d+)$/.exec(clean);
          if (phMatch) {
            const slotNum = Number(phMatch[1]);
            const owner = models.find(m => m && (Number(m.slot) === slotNum || Object.values(m.thinkingSlots || {}).some(s => Number(s) === slotNum)));
            if (owner) return owner;
          }
          return null;
        };
        const model = findModelForRequest(id);
        const nativeEffort = model ? thinkingEffortForModelId(model, id) : '';
        const refSuffixEffort = model ? thinkingEffortFromModelId(String(id || '')) : '';
        const validRefSuffix = refSuffixEffort && (
          (Array.isArray(model.thinkingLevels) && model.thinkingLevels.includes(refSuffixEffort)) ||
          (model.thinkingSlots && Object.prototype.hasOwnProperty.call(model.thinkingSlots, refSuffixEffort))
        ) ? refSuffixEffort : '';
        const explicitEffort = nativeEffort || validRefSuffix;
        const overrideEffort = model && !explicitEffort ? (thinkingOverrides.get(model.id) || '') : '';
        const requestThinkingEffort = explicitEffort || overrideEffort || (model?.requestThinkingEffort || '');
        const routedModel = model && requestThinkingEffort ? { ...model, requestThinkingEffort } : model;
        try {
          const promptNow = googlePrompt();
          const promptForLog = resolvePromptForLog(promptNow, requestModelId);
          logDebug({
            event: 'google_prompt_summary', requestId, model: requestModelId, route: route.split('?')[0],
            prompt: promptForLog, systemInstruction: promptForLog.instruction ? redactText(promptForLog.instruction).slice(0, 64 * 1024) : undefined,
            parameters: summarizePrompt(data.request || data, promptNow, requestModelId)?.parameters,
          });
        } catch { /* Debug logging must never affect routing. */ }
        const orch = readOrchestrator();
        lastTelemetryOrch = orch;
        const inDirectMode = liveHubMode.mode === 'direct';
        const inOrchestratorMode = liveHubMode.mode === 'orchestrator';
        const inSlotOrchestratorMode = !inDirectMode && (liveHubMode.mode === 'orchestrator' || (liveHubMode.mode === null && orch.enabled));

        const makeLogMeta = ({ role, roleSource, requestedSlot, resolvedModel, targetType, providerName, effort, targetModel, matchedSlot }) => {
          const sp = splitDisplayEffort(resolvedModel, effort);
          const resolvedType = targetType || 'native-google';
          const defaultProv = resolvedType === 'gemini-web' ? 'Google Web' : (resolvedType === 'custom-api' ? 'Custom API' : 'Google Native');
          return {
            hubRequestId: requestId, requestId, role, roleSource,
            requestedSlot: String(requestedSlot || ''), requestedModel: String(requestedSlot || ''),
            targetModel: String(targetModel || ''), matchedSlot: matchedSlot || undefined,
            resolvedModel: String(resolvedModel || ''), displayName: sp.name || String(targetModel || ''), effort: sp.effort || effortDisplayLabel(effort),
            providerName: providerName || defaultProv,
            targetType: resolvedType, provider: defaultProv,
            stream: route.includes('streamGenerateContent'),
          };
        };

        if (routedModel) {
          const refMatches = ref => {
            if (!ref) return false;
            const cleanRef = String(ref).trim().replace(/^models\//, '');
            return matchesModel(routedModel, cleanRef) || matchesModel(routedModel, `bridge-${cleanRef}`) ||
              cleanRef === `bridge-${routedModel.id}` || cleanRef === routedModel.id;
          };
          let directRole = { role: 'direct', roleSource: 'direct' };
          let routeKindCustom = routedModel.source === 'gemini-web' ? 'gemini_web_direct' : 'custom_direct';
          if (inSlotOrchestratorMode) {
            if (refMatches(orch.orchestratorModelId)) { directRole = { role: 'orchestrator', roleSource: 'planModel' }; routeKindCustom = routedModel.source === 'gemini-web' ? 'gemini_web_orchestrator_route' : 'custom_orchestrator_route'; }
            else if (refMatches(orch.executorModelId) || (orch.executorSlot && parseExecutorSlots(orch.executorSlot).some(s => slotMatchesRequest(s, id)))) {
              directRole = { role: 'executor', roleSource: 'executionModel' }; routeKindCustom = routedModel.source === 'gemini-web' ? 'gemini_web_executor_override' : 'custom_executor_override';
            }
          }
          const effForRole = explicitEffort || requestThinkingEffort;
          const targetEffortCustom = directRole.role === 'orchestrator'
            ? (explicitEffort || orch.orchestratorEffort || requestThinkingEffort)
            : directRole.role === 'executor' ? (explicitEffort || orch.executorEffort || orch.reasoningEffort || requestThinkingEffort) : effForRole;
          const directCustomModel = directRole.role !== 'direct'
            ? { ...routedModel, ...(targetEffortCustom ? { requestThinkingEffort: targetEffortCustom } : {}), stripReasoningContent: orch.stripReasoningContent !== false }
            : routedModel;
          const isWeb = routedModel.source === 'gemini-web';
          const logMeta = makeLogMeta({
            ...directRole,
            requestedSlot: typeof id === 'string' ? id : routedModel.model,
            resolvedModel: routedModel.label || routedModel.model,
            targetType: isWeb ? 'gemini-web' : 'custom-api',
            providerName: isWeb ? 'Google Web' : (routedModel.profileName || 'Custom API'),
            effort: targetEffortCustom, targetModel: routedModel.model,
          });
          telemetryHandle = createRouteTelemetry(logMeta);
          writeRouteLog(orch, { routeKind: routeKindCustom, ...logMeta, reason: directRole.role === 'direct' ? 'dispatch' : `role_${directRole.role}` });
          clearTimeout(deadline); // forwardCustom / forwardGeminiWeb own the timeout.
          if (isWeb) {
            await forwardGeminiWeb(directCustomModel, data.request || data, route.includes('streamGenerateContent'), res, controller, getGeminiWebBridge(), onDiagnostic, setUpstreamError, {
              routeKind: routeKindCustom, requestedModel: logMeta.requestedModel, requestedSlot: logMeta.requestedSlot,
              conversationId,
              role: logMeta.role, roleSource: logMeta.roleSource, displayName: logMeta.displayName, effort: logMeta.effort,
              resolvedModel: logMeta.resolvedModel, providerName: 'Google Web', hubRequestId: requestId,
              routeLogger: defaultRoutingLogger, routeLogEnabled: isRouteLoggingEnabled(orch),
              onStatus: (code, meta) => telemetryHandle?.settle(code, undefined, meta),
              onError: err => telemetryHandle?.settle(Number.isInteger(err?.statusCode) ? err.statusCode : 502, false),
            });
            return;
          }
          await forwardCustom(directCustomModel, data.request || data, route.includes('streamGenerateContent'), res, controller, relayManager, onDiagnostic, setUpstreamError, {
            routeKind: routeKindCustom, requestedModel: logMeta.requestedModel, requestedSlot: logMeta.requestedSlot,
            conversationId,
            role: logMeta.role, roleSource: logMeta.roleSource, displayName: logMeta.displayName, effort: logMeta.effort,
            resolvedModel: logMeta.resolvedModel, providerName: logMeta.providerName, hubRequestId: requestId,
            routeLogger: defaultRoutingLogger, routeLogEnabled: isRouteLoggingEnabled(orch),
            onStatus: (code, meta) => telemetryHandle?.settle(code, undefined, meta),
            onError: err => telemetryHandle?.settle(Number.isInteger(err?.statusCode) ? err.statusCode : 502, false),
          });
          return;
        }
        if (typeof id === 'string' && (id.startsWith('bridge-') || [...catalogSlots.values()].some(model => [
          model.slot, ...Object.values(model.thinkingSlots || {}),
        ].some(slot => [`MODEL_PLACEHOLDER_M${slot}`, `models/MODEL_PLACEHOLDER_M${slot}`].includes(id))))) {
          json(res, 404, { error: { message: 'Custom model is disabled or has been removed. Choose an available model.' } });
          return;
        }

        // Orchestrator Model override on wire: route orchestrator-row AND default native planner fallback requests
        // to configured external (Custom API / Google Web) or native orchestratorModelId.
        const cleanReqId = typeof id === 'string' ? id.replace(/^models\//, '') : '';
        const onOrchestratorSlot = isOrchestratorModeSlot(cleanReqId);
        const effOrchId = orch.orchestratorModelId || DEFAULT_ORCHESTRATOR_MODEL_ID;
        const effOrchEffort = orch.orchestratorEffort || DEFAULT_ORCHESTRATOR_EFFORT;
        const orchTarget = models.find(m => matchesModelReference(m, effOrchId));
        const execRefEarly = orch.executorModelId ? String(orch.executorModelId).replace(/^models\//, '') : '';
        const execNativeSlotEarly = execRefEarly ? (nativeModelSlots.get(execRefEarly) || '') : '';
        const matchesExecEarly = Boolean(execRefEarly) && (
          execRefEarly === cleanReqId || slotMatchesRequest(execRefEarly, cleanReqId) ||
          (Boolean(execNativeSlotEarly) && (execNativeSlotEarly === cleanReqId || slotMatchesRequest(execNativeSlotEarly, cleanReqId))) ||
          (orch.executorSlot && parseExecutorSlots(orch.executorSlot).some(s => slotMatchesRequest(s, cleanReqId)))
        );
        const shouldRouteAsOrchestrator =
          (inSlotOrchestratorMode && onOrchestratorSlot) ||
          (inOrchestratorMode && Boolean(orchTarget) && isModelAllowedForRole(orchTarget, 'orchestrator') && !matchesExecEarly && isDefaultPlannerFallbackSlot(cleanReqId, nativeModelSlots));
        if (shouldRouteAsOrchestrator) {
          if (orchTarget && isModelAllowedForRole(orchTarget, 'orchestrator')) {
            const cleanOrch = String(effOrchId).replace(/^models\//, '');
            const targetEffort = effOrchEffort || thinkingEffortFromModelId(cleanReqId) || thinkingEffortFromModelId(cleanOrch) || '';
            const overrideTarget = {
              ...orchTarget,
              ...(targetEffort ? { requestThinkingEffort: targetEffort } : {}),
              stripReasoningContent: orch.stripReasoningContent !== false,
            };
            const isWebOrch = orchTarget.source === 'gemini-web';
            const orchKind = isWebOrch ? 'gemini_web_orchestrator_route' : 'custom_orchestrator_route';
            const orchMeta = makeLogMeta({
              role: 'orchestrator', roleSource: 'planModel', requestedSlot: cleanReqId,
              resolvedModel: orchTarget.label || orchTarget.model,
              targetType: isWebOrch ? 'gemini-web' : 'custom-api',
              providerName: isWebOrch ? 'Google Web' : (orchTarget.profileName || 'Custom API'),
              effort: targetEffort, targetModel: orchTarget.model,
            });
            telemetryHandle = createRouteTelemetry(orchMeta);
            writeRouteLog(orch, { routeKind: orchKind, ...orchMeta, reason: onOrchestratorSlot ? 'orchestrator_model_id' : 'orchestrator_planner_fallback' });
            clearTimeout(deadline);
            if (isWebOrch) {
              await forwardGeminiWeb(overrideTarget, data.request || data, route.includes('streamGenerateContent'), res, controller, getGeminiWebBridge(), onDiagnostic, setUpstreamError, {
                routeKind: orchKind, requestedModel: cleanReqId, matchedSlot: cleanReqId,
                conversationId,
                role: 'orchestrator', roleSource: 'planModel', displayName: orchMeta.displayName, effort: orchMeta.effort,
                resolvedModel: orchMeta.resolvedModel, providerName: 'Google Web', hubRequestId: requestId,
                routeLogger: defaultRoutingLogger, routeLogEnabled: isRouteLoggingEnabled(orch),
                onStatus: (code, meta) => telemetryHandle?.settle(code, undefined, meta),
                onError: err => telemetryHandle?.settle(Number.isInteger(err?.statusCode) ? err.statusCode : 502, false),
              });
              return;
            }
            await forwardCustom(overrideTarget, data.request || data, route.includes('streamGenerateContent'), res, controller, relayManager, onDiagnostic, setUpstreamError, {
              routeKind: orchKind, requestedModel: cleanReqId, matchedSlot: cleanReqId,
              conversationId,
              role: 'orchestrator', roleSource: 'planModel', displayName: orchMeta.displayName, effort: orchMeta.effort,
              resolvedModel: orchMeta.resolvedModel, providerName: orchMeta.providerName, hubRequestId: requestId,
              routeLogger: defaultRoutingLogger, routeLogEnabled: isRouteLoggingEnabled(orch),
              onStatus: (code, meta) => telemetryHandle?.settle(code, undefined, meta),
              onError: err => telemetryHandle?.settle(Number.isInteger(err?.statusCode) ? err.statusCode : 502, false),
            });
            return;
          }
          // Stock/native orchestrator target: rewrite data.model in Google passthrough body.
          if (!orchTarget) {
            const baseOrchRef = baseThinkingModelId(String(effOrchId).replace(/^models\//, ''));
            const nativeCfg = orch.nativeModels?.[effOrchId] || orch.nativeModels?.[baseOrchRef];
            const nativeAllowed = nativeCfg?.allowAsOrchestrator !== false;
            const nativeModelValue = resolveNativeTargetModel(effOrchId, effOrchEffort, nativeModelSlots);
            if (nativeAllowed && nativeModelValue && !isPlaceholderModelId(nativeModelValue) && nativeModelValue !== cleanReqId) {
              orchestratorRewrittenBody = rewriteGoogleModelBody(raw, req.headers, nativeModelValue);
              orchestratorRouteKind = 'native_orchestrator_route';
              requestModelId = nativeModelValue;
              const label = resolveTelemetryLabel(effOrchId, models, lastTelemetryNativeLabels, orch) || nativeModelValue;
              const orchMeta = makeLogMeta({ role: 'orchestrator', roleSource: 'planModel', requestedSlot: cleanReqId, resolvedModel: label, targetType: 'native-google', effort: effOrchEffort, targetModel: nativeModelValue });
              telemetryHandle = createRouteTelemetry(orchMeta);
              writeRouteLog(orch, { routeKind: 'native_orchestrator_route', ...orchMeta, reason: 'orchestrator_model_override' });
            }
          }
        }

        // Executor Override: intercept configured native executor slots (or default executor slots when executorSlot is empty).
        const execRefForCtx = orch.executorModelId ? String(orch.executorModelId).replace(/^models\//, '') : '';
        const execContext = {
          orchestratorSlots: models.filter(m => orch.orchestratorModelId && matchesModelReference(m, orch.orchestratorModelId))
            .flatMap(m => [`MODEL_PLACEHOLDER_M${m.slot}`, ...Object.values(m.thinkingSlots || {}).map(s => `MODEL_PLACEHOLDER_M${s}`)]),
          executorNativeSlot: execRefForCtx ? (nativeModelSlots.get(execRefForCtx) || '') : '',
          nativeModelIds: [...nativeModelSlots.keys()],
          inOrchestratorMode,
        };
        const decision = (inDirectMode || orchestratorRewrittenBody) ? { match: false, reason: 'orchestrator_model_route' } : resolveExecutorOverride(id, models, orch, execContext);
        if (decision.match && decision.nativeTarget) {
          const cleanExecIn = typeof id === 'string' ? id.replace(/^models\//, '') : '';
          const nativeExecValue = resolveNativeTargetModel(decision.nativeTarget, decision.effort || orch.reasoningEffort, nativeModelSlots);
          const isValidUpstream = Boolean(nativeExecValue) && !isPlaceholderModelId(nativeExecValue);
          if (isValidUpstream && nativeExecValue !== cleanExecIn) {
            orchestratorRewrittenBody = rewriteGoogleModelBody(raw, req.headers, nativeExecValue);
            orchestratorRouteKind = 'native_executor_route';
            requestModelId = nativeExecValue;
          }
          if (!telemetryHandle) {
            const execLabel = resolveTelemetryLabel(decision.nativeTarget, models, lastTelemetryNativeLabels, orch) || nativeExecValue || decision.nativeTarget;
            const execMeta = makeLogMeta({ role: 'executor', roleSource: 'executionModel', requestedSlot: cleanExecIn || decision.matchedSlot, resolvedModel: execLabel, targetType: 'native-google', effort: decision.effort, targetModel: nativeExecValue || decision.nativeTarget });
            telemetryHandle = createRouteTelemetry(execMeta);
            writeRouteLog(orch, { routeKind: 'native_executor_route', ...execMeta, reason: 'executor_model_override' });
          }
        } else if (decision.match && decision.model) {
          const target = decision.model;
          const isWebExec = target.source === 'gemini-web';
          const execKind = isWebExec ? 'gemini_web_executor_override' : 'custom_executor_override';
          const overrideModel = {
            ...target,
            ...(decision.effort ? { requestThinkingEffort: decision.effort } : {}),
            stripReasoningContent: orch.stripReasoningContent !== false,
          };
          const ovMeta = makeLogMeta({ role: 'executor', roleSource: 'executionModel', requestedSlot: typeof id === 'string' ? id : decision.matchedSlot, resolvedModel: target.label || target.model, targetType: isWebExec ? 'gemini-web' : 'custom-api', providerName: isWebExec ? 'Google Web' : (target.profileName || 'Custom API'), effort: decision.effort, targetModel: target.model });
          writeRouteLog(orch, { routeKind: execKind, ...ovMeta, reason: 'override_dispatch' });
          telemetryHandle = createRouteTelemetry(ovMeta);
          clearTimeout(deadline); // forwardCustom / forwardGeminiWeb own the timeout.
          if (isWebExec) {
            await forwardGeminiWeb(overrideModel, data.request || data, route.includes('streamGenerateContent'), res, controller, getGeminiWebBridge(), onDiagnostic, setUpstreamError, {
              routeKind: execKind, requestedModel: ovMeta.requestedModel,
              conversationId,
              matchedSlot: decision.matchedSlot, role: 'executor', roleSource: 'executionModel',
              displayName: ovMeta.displayName, effort: ovMeta.effort, resolvedModel: ovMeta.resolvedModel,
              providerName: 'Google Web', hubRequestId: requestId,
              routeLogger: defaultRoutingLogger, routeLogEnabled: isRouteLoggingEnabled(orch),
              onStatus: (code, meta) => telemetryHandle?.settle(code, undefined, meta),
              onError: err => telemetryHandle?.settle(Number.isInteger(err?.statusCode) ? err.statusCode : 502, false),
            });
            return;
          }
          await forwardCustom(overrideModel, data.request || data, route.includes('streamGenerateContent'), res, controller, relayManager, onDiagnostic, setUpstreamError, {
            routeKind: execKind, requestedModel: ovMeta.requestedModel,
            conversationId,
            matchedSlot: decision.matchedSlot, role: 'executor', roleSource: 'executionModel',
            displayName: ovMeta.displayName, effort: ovMeta.effort, resolvedModel: ovMeta.resolvedModel,
            providerName: ovMeta.providerName, hubRequestId: requestId,
            routeLogger: defaultRoutingLogger, routeLogEnabled: isRouteLoggingEnabled(orch),
            onStatus: (code, meta) => telemetryHandle?.settle(code, undefined, meta),
            onError: err => telemetryHandle?.settle(Number.isInteger(err?.statusCode) ? err.statusCode : 502, false),
          });
          return;
        }
        nativeRouteContext = {
          conversationId,
          requestedModel: typeof id === 'string' ? id : (routeModelFromRoute(route) || ''),
          requestedSlot: typeof id === 'string' ? id : cleanReqId,
          stream: route.includes('streamGenerateContent'),
          orch,
          routeKind: orchestratorRouteKind,
          matchedSlot: decision.reason === 'target_missing' ? decision.matchedSlot : undefined,
          reason: orchestratorRouteKind === 'native_executor_route' ? 'executor_model_override'
            : (orchestratorRewrittenBody ? 'orchestrator_model_override' : (decision.reason === 'target_missing' ? 'override_target_missing' : undefined)),
        };
        if (!telemetryHandle) {
          const execRef = orch.executorModelId ? String(orch.executorModelId).replace(/^models\//, '') : '';
          const execNativeSlot = execRef ? (nativeModelSlots.get(execRef) || '') : '';
          const matchesExecRef = Boolean(execRef) && (
            execRef === cleanReqId || slotMatchesRequest(execRef, cleanReqId) ||
            (Boolean(execNativeSlot) && (execNativeSlot === cleanReqId || slotMatchesRequest(execNativeSlot, cleanReqId)))
          );
          const effOrchRef = orch.orchestratorModelId || (inOrchestratorMode ? DEFAULT_ORCHESTRATOR_MODEL_ID : '');
          const matchesOrchRef = Boolean(effOrchRef) && !matchesExecRef && (
            slotMatchesRequest(effOrchRef, cleanReqId) || baseThinkingModelId(effOrchRef) === baseThinkingModelId(cleanReqId) ||
            (nativeModelSlots.get(effOrchRef) || '') === cleanReqId
          );
          const telemetryRole = inDirectMode
            ? { role: 'direct', roleSource: 'direct' }
            : ((inOrchestratorMode && (isOrchestratorModeSlot(cleanReqId) || matchesOrchRef || orchestratorRouteKind === 'native_orchestrator_route'))
              ? { role: 'orchestrator', roleSource: 'planModel' }
              : ((inOrchestratorMode || (orch.enabled && orch.executorModelId)) && (matchesExecRef || orchestratorRouteKind === 'native_executor_route' ||
                  (orch.executorSlot && parseExecutorSlots(orch.executorSlot).some(s => slotMatchesRequest(s, cleanReqId))))
                ? { role: 'executor', roleSource: 'executionModel' }
                : { role: 'direct', roleSource: 'direct' }));
          const cleanNative = orchestratorRewrittenBody ? requestModelId : (cleanReqId || routeModelFromRoute(route));
          const rawLabel = lastTelemetryNativeLabels.get(cleanNative) || resolveTelemetryLabel(cleanNative, models, lastTelemetryNativeLabels, orch) || cleanNative;
          const natMeta = makeLogMeta({ ...telemetryRole, requestedSlot: cleanReqId || cleanNative, resolvedModel: rawLabel, targetType: 'native-google', targetModel: cleanNative });
          nativeRouteContext.logMeta = natMeta;
          telemetryHandle = createRouteTelemetry(natMeta);
        }
      }
      const origin = lane === 'cloud' ? cloudOrigin : lane === 'genai' ? genaiOrigin : lane === 'aicode' ? aicodeOrigin : baicodeOrigin;
      const target = new URL(origin);
      // Assign only path/query: an absolute URL in req.url cannot change origin.
      const queryIndex = route.indexOf('?');
      const routePath = queryIndex < 0 ? route : route.slice(0, queryIndex);
      const originBasePath = target.pathname && target.pathname !== '/' ? target.pathname.replace(/\/+$/, '') : '';
      target.pathname = `${originBasePath}${routePath.startsWith('/') ? routePath : `/${routePath}`}`;
      target.search = queryIndex < 0 ? '' : route.slice(queryIndex);
      const headers = transportHeaders(req.headers);
      headers['accept-encoding'] = 'identity';
      const metadata = (lane === 'cloud' && !generation) || isConfigFetchRoute || isListExperimentsRoute;
      googleMetadata = !generation;
      let upstreamBody = orchestratorRewrittenBody || raw;
      if (!orchestratorRewrittenBody && isGoogleGenerationRequest(req.method, route)) {
        const promptSettings = googlePrompt();
        try {
          const summary = summarizePrompt(JSON.parse(decodeResponse(raw, req.headers['content-encoding']).toString('utf8')), promptSettings, requestModelId);
          logDebug({ event: 'google_request_summary', requestId, model: requestModelId, route: route.split('?')[0], summary });
        } catch { /* best effort debug log */ }
        if (promptSettings.enabled || promptSettings.capture) {
          upstreamBody = rewriteGooglePassthroughBuffer(upstreamBody, req.headers, promptSettings, route);
        }
      }
      headers['content-length'] = String(upstreamBody.length);
      if (upstreamBody !== raw) {
        delete headers['transfer-encoding'];
        if (req.headers['content-encoding']) headers['content-encoding'] = req.headers['content-encoding'];
        else delete headers['content-encoding'];
      }
      const routing = googleRouting();
      const proxy = routing.proxy;
      const strictProxy = routing.strict === true;
      logDebug({ event: 'google_upstream_request', requestId, url: redactUrl(target.href), method: req.method, model: requestModelId,
        proxyMode: routing.mode, proxy: redactUrl(proxy || ''), strictProxyNoFallback: strictProxy,
        headers: headersForLog(headers), body: parseBodyForLog(upstreamBody), rewroteBody: upstreamBody !== raw });
      let upstream;
      try {
        upstream = await googleRequest(target, { method: req.method, body: upstreamBody, headers, signal: controller.signal,
          timeoutMs: 180000 }, proxy, metadata && !strictProxy, strictProxy);
      } catch (error) {
        logDebug({ event: 'google_upstream_error', level: 'error', requestId, url: redactUrl(target.href), durationMs: Date.now() - requestStartedAt, error });
        throw error;
      }
      logDebug({ event: 'google_response_headers', requestId, url: redactUrl(target.href), status: upstream.statusCode,
        durationMs: Date.now() - requestStartedAt, headers: headersForLog(upstream.headers) });
      if (telemetryHandle) telemetryHandle.settle(upstream.statusCode);
      if (nativeRouteContext && nativeRouteContext.conversationId && upstream.statusCode === 200) {
        try {
          const natModel = (nativeRouteContext.logMeta && nativeRouteContext.logMeta.targetModel) || requestModelId || nativeRouteContext.requestedModel || '';
          getChatStatsStore()?.noteNativeRequest(nativeRouteContext.conversationId, natModel);
        } catch { /* best effort */ }
      }
      if (nativeRouteContext) {
        writeRouteLog(nativeRouteContext.orch, {
          routeKind: nativeRouteContext.routeKind || 'native_passthrough', requestedModel: nativeRouteContext.requestedModel,
          stream: nativeRouteContext.stream, status: upstream.statusCode, durationMs: Date.now() - requestStartedAt,
          matchedSlot: nativeRouteContext.matchedSlot, reason: nativeRouteContext.reason,
          ...(nativeRouteContext.logMeta || {}), requestId,
        });
      }
      if (isConfigFetchRoute && upstream.statusCode === 200 && String(upstream.headers['content-type']).includes('json')) {
        // Enrich AICode / BAIC FetchConfig flags with custom model role base IDs, leaving everything else intact.
        let bytes = decodeResponse(await readLimited(upstream), upstream.headers['content-encoding']);
        try {
          const orch = readOrchestrator();
          let data = JSON.parse(bytes.toString('utf8'));
          data = mergeFetchConfigRoles(data, models);
          bytes = Buffer.from(JSON.stringify(data));
        } catch {
          onDiagnostic('Orchestrator roles could not be merged into fetchConfig; the original Google response was preserved.');
        }
        const responseHeaders = transportHeaders(upstream.headers);
        delete responseHeaders['content-encoding'];
        delete responseHeaders.etag;
        responseHeaders['content-length'] = String(bytes.length);
        res.writeHead(upstream.statusCode, responseHeaders);
        res.end(bytes);
      } else if (metadata && (lane === 'cloud') && upstream.statusCode === 200 && String(upstream.headers['content-type']).includes('json')) {
        let bytes = decodeResponse(await readLimited(upstream), upstream.headers['content-encoding']);
        logDebug({ event: 'google_response_body', requestId, url: redactUrl(target.href), status: upstream.statusCode,
          durationMs: Date.now() - requestStartedAt, contentType: upstream.headers['content-type'] || null, body: parseBodyForLog(bytes) });
        try {
          let data = JSON.parse(bytes.toString('utf8'));
          if (isListExperimentsRoute) {
            const orch = readOrchestrator();
            data = mergeListExperimentsRoles(data, models);
          }
          const discovered = extractDiscoveredModels(data);
          if (route.split('?')[0] === '/v1internal:fetchAvailableModels') {
            // Do NOT ingest per-model fetchAvailableModels quotaInfo into chat quota spend:
            // it is a non-canonical source whose per-model buckets oscillate independently.
            if (data.models && typeof data.models === 'object' && !Array.isArray(data.models)) {
              for (const [key, val] of Object.entries(data.models)) {
                if (!val || typeof val !== 'object' || key.startsWith('bridge-') || typeof val.model !== 'string') continue;
                nativeModelSlots.set(key, val.model);
                if (!isPlaceholderModelId(key)) nativeSlotToUpstream.set(val.model, key);
                if (typeof val.modelId === 'string' && val.modelId) nativeModelSlots.set(val.modelId, val.model);
                const disp = typeof val.displayName === 'string' && val.displayName.trim() ? val.displayName.trim() : key;
                lastTelemetryNativeLabels.set(key, disp);
                lastTelemetryNativeLabels.set(val.model, disp);
                if (typeof val.modelId === 'string') lastTelemetryNativeLabels.set(val.modelId, disp);
              }
            }
            ingestLiveNativeCatalog(data);
          }
          if (route.split('?')[0] === '/v1internal:fetchAvailableModels') {
            const orchForCat = readOrchestrator();
            const liveNativeList = getStockCatalogModels();
            lastRawCatalogForCtx = structuredClone(data);
            lastAssignedModelsForCtx = models.length ? allocateCatalogSlots(data, models) : [];
            lastCatalogOrchContext = computeEffectiveOrchestratorWindow(lastRawCatalogForCtx, lastAssignedModelsForCtx, orchForCat, liveNativeList);
            if (models.length) {
              const assigned = lastAssignedModelsForCtx;
              data = mergeCatalog(data, assigned, { orchestrator: orchForCat, nativeModels: liveNativeList, nativeModelRoles: orchForCat.nativeModels });
              for (const m of assigned) catalogSlots.set(m.id, { slot: m.slot, thinkingSlots: m.thinkingSlots });
            } else if (Number(orchForCat.contextWindowLimit) > 0 || Number(orchForCat.orchestratorContextLimit) > 0 || Number(orchForCat.executorContextLimit) > 0) {
              data = mergeCatalog(data, [], { orchestrator: orchForCat, nativeModels: liveNativeList, nativeModelRoles: orchForCat.nativeModels });
            }
          }
          bytes = Buffer.from(JSON.stringify(data).split(GOOGLE_CLOUD).join(`${base}/cloud`).split(GOOGLE_GENAI).join(`${base}/genai`));
        } catch (error) {
          let shape = '';
          try {
            const data = JSON.parse(bytes.toString('utf8'));
            shape = ` Fields: ${Object.keys(data).join(', ')}. models: ${typeof data.models}; sorts: ${Array.isArray(data.agentModelSorts) ? 'array' : typeof data.agentModelSorts}.`;
          } catch { /* Only schema names are logged; never a response body. */ }
          onDiagnostic(`Model catalog format changed; the original Google response was preserved.${shape}`);
        }
        const responseHeaders = transportHeaders(upstream.headers);
        delete responseHeaders['content-encoding'];
        delete responseHeaders.etag;
        responseHeaders['content-length'] = String(bytes.length);
        res.writeHead(upstream.statusCode, responseHeaders);
        res.end(bytes);
      } else {
        // Preserve real Google status, quota, billing, and streaming behavior.
        res.writeHead(upstream.statusCode, transportHeaders(upstream.headers));
        upstream.on('error', () => res.destroy());
        const debugEnabled = (() => { try { return defaultLogger().isDebugEnabled(); } catch { return false; } })();
        const trackNativeUsage = Boolean(generation && upstream.statusCode === 200 && nativeRouteContext?.conversationId);
        const chunks = [];
        let captured = 0;
        const limit = 1024 * 1024;
        let usageTail = '';
        let latestGoogleUsage = null;
        if (debugEnabled || trackNativeUsage) upstream.on('data', chunk => {
          if (debugEnabled && captured < limit) {
            chunks.push(chunk);
            captured += chunk.length;
          }
          if (trackNativeUsage) {
            try {
              usageTail = (usageTail + chunk.toString('utf8')).slice(-32768);
              if (usageTail.includes('"usageMetadata"')) {
                const re = /"usageMetadata"\s*:\s*(\{[^{}]{1,600}\})/g;
                let m;
                while ((m = re.exec(usageTail)) !== null) {
                  try {
                    const u = extractUsageFromGooglePayload({ usageMetadata: JSON.parse(m[1]) });
                    if (u) latestGoogleUsage = u;
                  } catch { /* Partial JSON chunk; will re-parse on next chunk. */ }
                }
              }
            } catch { /* Non-UTF8 / gzip chunk must never break streaming. */ }
          }
        });
        upstream.pipe(res);
        await new Promise(resolve => { upstream.once('end', resolve); upstream.once('close', resolve); });
        if (trackNativeUsage && latestGoogleUsage) {
          const targetId = String(nativeRouteContext.logMeta?.targetModel || requestModelId || nativeRouteContext.requestedModel || '');
          const baseKey = baseThinkingModelId(targetId.replace(/^models\//, '')) || targetId;
          const catHit = stockCatalogByBase.get(baseKey);
          const obsNativeWin = lookupObservedNativeWindow({ key: baseKey, label: catHit?.label, modelId: targetId });
          const catIsClaude = catHit?.provider === 'anthropic' || /claude/i.test(baseKey);
          const catWin = (catIsClaude && Number(catHit?.maxTokens) > Number(catHit?.checkpointLimit || 0))
            ? Number(catHit.maxTokens)
            : (Number(catHit?.contextWindow || catHit?.checkpointLimit || catHit?.maxTokens) || 0);
          recordConversationUsage(nativeRouteContext.conversationId, {
            key: `native:${baseKey}`,
            label: catHit?.label || nativeRouteContext.logMeta?.displayName || baseKey,
            modelId: targetId,
            source: 'native',
            role: nativeRouteContext.logMeta?.role || 'direct',
            isGemini: /gemini/i.test(baseKey),
            contextWindow: obsNativeWin || catWin,
            ...latestGoogleUsage,
          });
        }
        if (debugEnabled) {
          const raw = Buffer.concat(chunks);
          logDebug({ event: 'google_response_body', requestId, status: upstream.statusCode, durationMs: Date.now() - requestStartedAt,
            contentType: upstream.headers['content-type'] || null, body: parseBodyForLog(raw) });
        } else {
          logEvent({ module: 'router', event: 'google_request_completed', level: 'info', requestId, status: upstream.statusCode, route: target.pathname, durationMs: Date.now() - requestStartedAt });
        }
      }
    } catch (error) {
      if (telemetryHandle) telemetryHandle.settle(Number.isInteger(error?.statusCode) ? error.statusCode : 502, false);
      const canceled = error.name === 'AbortError';
      logDebug({ event: 'request_error', level: 'error', requestId: typeof requestId === 'string' ? requestId : null,
        url: base ? 'bridge' : undefined, durationMs: typeof requestStartedAt === 'number' ? Date.now() - requestStartedAt : undefined, error });
      if (error.code === 'EPROXYUNAVAILABLE') {
        onDiagnostic('Dedicated proxy is unavailable. Start the proxy client or disable the dedicated proxy in Bypass.');
        json(res, 502, { error: { code: 'EPROXYUNAVAILABLE', reason: 'EPROXYUNAVAILABLE',
          message: error.message, messageRu: 'Отдельный прокси недоступен. Запустите прокси-клиент или отключите отдельный прокси во вкладке «Обходы».' } });
      } else if (googleMetadata) {
        const code = NETWORK_CODES.has(error.code) || TLS_CODES.has(error.code) || ['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ERR_HTTP_REQUEST_TIMEOUT'].includes(error.code) ? ` (${error.code})` : '';
        onDiagnostic(canceled ? 'Google account request was canceled or timed out.'
          : `Google account request failed${code}. Check the proxy or VPN connection and retry sign-in.`);
        json(res, canceled ? 504 : 502, { error: { message: canceled ? 'Google account request canceled or timed out.'
          : 'Google account service is unreachable. Check the proxy or VPN connection, then retry sign-in.' } });
      } else {
        const failure = providerFailure(error);
        const detail = failure.message;
        onDiagnostic(canceled ? 'Request was canceled or timed out.' : detail);
        if (res.headersSent && !res.writableEnded && !res.destroyed) {
          // Preserve an explicit failed stream instead of a silent EOF after a
          // preamble. Never turn malformed/empty output into a successful STOP,
          // fabricate a tool, or replay a request whose text was already sent.
          res.end(`data: ${JSON.stringify({ error: { code: canceled ? 504 : 502, status: canceled ? 'DEADLINE_EXCEEDED' : 'INTERNAL', reason: canceled ? 'ECANCELED' : failure.reason, message: canceled ? 'Request canceled or timed out.' : detail } })}\n\n`);
        } else json(res, canceled ? 504 : 502, { error: { reason: canceled ? 'ECANCELED' : failure.reason, message: canceled ? 'Request canceled or timed out.' : detail } });
      }
    } finally { clearTimeout(deadline); }
  });
  server.requestTimeout = 600000;
  server.headersTimeout = 30000;
  server.maxHeadersCount = 100;
  server.on('clientError', (_error, socket) => socket.destroy());
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const originBase = `http://127.0.0.1:${server.address().port}`;
  base = `${originBase}${prefix}`;
  const runDiskReconcile = () => {
    try {
      const ids = readAntigravityConversationIds();
      const store = getChatStatsStore();
      if (Array.isArray(ids) && ids.length > 0 && store) {
        store.pruneOrphaned(ids).catch(() => {});
      }
      if (Array.isArray(ids) && ids.length > 0 && geminiWebBridgeInstance) {
        try { geminiWebBridgeInstance.pruneOrphaned(ids); } catch { /* ignore */ }
      }
    } catch { /* Disk reconcile is strictly best-effort. */ }
  };
  const initialSweepTimer = setTimeout(runDiskReconcile, 15000);
  if (initialSweepTimer.unref) initialSweepTimer.unref();
  const reconcileTimer = setInterval(runDiskReconcile, 5 * 60 * 1000);
  if (reconcileTimer.unref) reconcileTimer.unref();
  let gwebAutoStartTimer = null;
  const gwebAutoStartBlocked = environment.NODE_ENV === 'test' || environment.AGAVA_DISABLE_GWEB_AUTOSTART === '1' || Boolean(environment.NODE_TEST_CONTEXT);
  if (!gwebAutoStartBlocked) {
    gwebAutoStartTimer = setTimeout(() => {
      try {
        const bridge = getGeminiWebBridge();
        if (bridge && typeof bridge.maybeAutoStart === 'function') {
          bridge.maybeAutoStart({ env: environment }).catch(() => {});
        }
      } catch { /* Auto-start must never break router startup. */ }
    }, 1800);
    if (gwebAutoStartTimer.unref) gwebAutoStartTimer.unref();
  }
  return {
    cloudUrl: `${base}/cloud`, genaiUrl: `${base}/genai`,
    aicodeUrl: `${base}/aicode`, baicodeUrl: `${base}/baicode`,
    uiTriggerUrl: triggerPath ? `${originBase}${triggerPath}` : null,
    uiTriggerToken: triggerToken,
    getLastUpstreamError: () => lastUpstreamError ? { ...lastUpstreamError } : null,
    clearLastUpstreamError: () => setUpstreamError(null),
    getRouteTelemetry: (opts) => getRouteTelemetrySnapshot(opts),
    getRouteTelemetrySnapshot: (opts) => getRouteTelemetrySnapshot(opts),
    clearRouteTelemetry: () => { clearRouteTelemetry(); return getRouteTelemetrySnapshot(); },
    setHubMode: patch => setHubMode(patch),
    getHubMode: () => getHubMode(),
    getGeminiWebBridge: () => getGeminiWebBridge(),
    setThinkingOverride: (modelId, effort) => {
      if (typeof modelId !== 'string' || !modelId) return;
      const normalized = normalizeThinkingEffort(effort);
      if (normalized) thinkingOverrides.set(modelId, normalized);
      else thinkingOverrides.delete(modelId);
    },
    getThinkingOverrides: () => Object.fromEntries(thinkingOverrides.entries()),
    close: () => new Promise(resolve => {
      clearTimeout(initialSweepTimer);
      clearInterval(reconcileTimer);
      if (gwebAutoStartTimer) { clearTimeout(gwebAutoStartTimer); gwebAutoStartTimer = null; }
      const closingStore = getChatStatsStore();
      try { closingStore?.flushAll(); } catch { /* ignore */ }
      const closingGweb = geminiWebBridgeInstance;
      geminiWebBridgeInstance = null;
      const finishClose = () => server.close(() => {
        try { closingStore?.close(); } catch { /* ignore */ }
        if (_chatStatsStore === closingStore) { _chatStatsStore = null; _chatStatsDirCached = ''; }
        resolve();
      });
      if (closingGweb && typeof closingGweb.close === 'function') {
        Promise.resolve(closingGweb.close()).catch(() => {}).finally(() => {
          finishClose();
          server.closeAllConnections();
        });
      } else {
        finishClose();
        server.closeAllConnections();
      }
    }),
  };
}

module.exports = { startRouter, providerRequest, providerHeaders, providerFailure, googleRequest, GOOGLE_CLOUD, GOOGLE_GENAI,
  getRouteTelemetrySnapshot, getRouteTelemetry, clearRouteTelemetry, setPatchStatusProvider,
  setHubMode, getHubMode, resetHubMode, getStockCatalogModels,
  ingestLiveNativeCatalog, ingestActiveMenuModels, resolveNativeTargetModel,
  recordConversationUsage, getConversationUsage, clearConversationUsage, clearAllChatStats, extractConversationId, extractUsageFromGooglePayload,
  readGoogleSystemPromptSettings, writeGoogleSystemPromptSettings, googleViewFromUnified, rewriteGooglePassthroughBuffer, isGoogleGenerationRequest, isGoogleGenerationRoute,
  validateDiscoveredModelId, extractDiscoveredModels, _buildHubStatePayload: buildHubStatePayload };
