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
const { matchesModel, thinkingEffortFromModelId, thinkingEffortForModelId, baseThinkingModelId, allocateCatalogSlots, mergeCatalog, normalizeThinkingEffort, toChatRequest, toResponsesRequest, fromChatResponse, fromResponsesResponse, StreamTranslator } = require('./protocol.cjs');
const { anthropicHeaders, toAnthropicRequest, fromAnthropicResponse, AnthropicStreamTranslator } = require('./anthropic-protocol.cjs');
const { normalizeGoogleSystemPromptSettings, applyGoogleSystemPrompt, applySystemPrompt, extractGoogleSystemPromptText, captureSystemPrompt, normalizeSystemPromptSettings } = require('./system-prompt.cjs');
const { validateGlobalSettings, readGlobalSettingsConfig } = require('./config.cjs');
const { CONFIG_DIR } = require('./config.cjs');
const fs = require('node:fs');
const path = require('node:path');
const { defaultLogger, redactUrl, sanitizeHeaders, redactText } = require('./logger.cjs');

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

async function forwardCustom(model, body, stream, res, controller, relayManager, onDiagnostic, onErrorState = () => {}) {
  let phase = 'request';
  const requestId = crypto.randomUUID();
  const startedAt = Date.now();
  const debugOn = (() => { try { return defaultLogger().isDebugEnabled(); } catch { return false; } })();
  if (debugOn) logDebug({ event: 'custom_request', requestId, model: model.model, profile: model.profileName || model.profileId || null,
    url: redactUrl(endpoint(model.baseUrl, model.apiMode === 'anthropic' ? 'messages' : model.apiMode === 'responses' ? 'responses' : 'chat/completions')),
    stream, body: parseBodyForLog(body) });
  const timeout = setTimeout(() => controller.abort(), model.timeoutMs || 180000);
  timeout.unref?.();
  try {
    const { response, names, getUpstreamErrorDetail } = await providerRequest({ ...model, requestId }, body, stream, controller.signal, relayManager);
    if (response.statusCode < 200 || response.statusCode >= 300) {
      let errorBody = '';
      try { errorBody = (await readLimited(decodeStream(response), 64 * 1024)).toString('utf8'); } catch { /* Body detection is best effort. */ }
      response.destroy();
      const status = response.statusCode >= 400 && response.statusCode <= 599 ? response.statusCode : 502;
      onDiagnostic(`Custom provider returned HTTP ${response.statusCode}; stopped without retry or route changes.`);
      logDebug({ event: 'custom_response_error', level: 'error', requestId, status, durationMs: Date.now() - startedAt, errorBody: redactText(errorBody, [model.apiKey, ...Object.values(model.headers || {})]).slice(0, 16 * 1024) });
      const normalized = normalizeProviderError(status, errorBody, model);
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
      if (normalized.code === 'location_restricted') {
        json(res, status, { error: { code: normalized.code, reason: normalized.reason, message: `${normalized.message} (HTTP ${status})`, messageRu: normalized.messageRu } });
        return;
      }
      json(res, normalized.status, { error: { code: normalized.status, ...(normalized.geminiStatus ? { status: normalized.geminiStatus } : {}), message: normalized.message } });
      return;
    }
    const type = String(response.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
    const envelope = value => ({ response: value, traceId: '', metadata: {} });
    if (stream && type === 'text/event-stream') {
      phase = 'stream';
      // Once streaming starts, transport.request enforces socket inactivity.
      // A healthy response may take much longer than one timeout interval.
      clearTimeout(timeout);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
      const translator = model.apiMode === 'anthropic' ? new AnthropicStreamTranslator(names) : new StreamTranslator(model.apiMode, names);
      const rawEvents = [];
      for await (const event of parseSSE(response)) {
        if (debugOn) rawEvents.push(event);
        for (const value of translator.accept(event)) {
          if (!res.write(`data: ${JSON.stringify(envelope(value))}\n\n`)) await once(res, 'drain', { signal: controller.signal });
        }
      }
      translator.end();
      res.end();
      onErrorState(null);
      if (debugOn) logDebug({ event: 'custom_response_sse', requestId, status: response.statusCode, durationMs: Date.now() - startedAt, events: rawEvents.slice(0, 4000), eventCount: rawEvents.length });
    } else {
      phase = 'response';
      const bytes = await readLimited(response);
      let data;
      try { data = JSON.parse(bytes.toString('utf8')); }
      catch { throw Object.assign(new Error('Provider returned invalid JSON.'), { code: 'EINVALIDPROVIDERJSON' }); }
      if (debugOn) logDebug({ event: 'custom_response_body', requestId, status: response.statusCode, durationMs: Date.now() - startedAt, body: parseBodyForLog(bytes) });
      const mapped = model.apiMode === 'anthropic' ? fromAnthropicResponse(data, names)
        : model.apiMode === 'responses' ? fromResponsesResponse(data, names) : fromChatResponse(data, names);
      if (stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.end(`data: ${JSON.stringify(envelope(mapped))}\n\n`);
      } else json(res, 200, envelope(mapped));
      onErrorState(null);
    }
  } catch (error) {
    if (!error || typeof error !== 'object') error = new Error('Provider request failed.');
    error.bridgePhase = phase;
    logDebug({ event: 'custom_request_error', level: 'error', requestId, durationMs: Date.now() - startedAt, phase, error });
    const failure = providerFailure(error);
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

async function startRouter({ loadModels, relayManager, cloudOrigin = GOOGLE_CLOUD, genaiOrigin = GOOGLE_GENAI, onDiagnostic = () => {}, onUpstreamError = () => {}, googlePromptConfig = null, bypass = null, bypassConfig = null, environment = process.env, uiTrigger = null, uiStatus = null }) {
  const token = crypto.randomBytes(32).toString('hex');
  const prefix = `/bridge/${token}`;
  const triggerToken = uiTrigger && typeof uiTrigger.token === 'string' && /^[a-f0-9]{32,128}$/i.test(uiTrigger.token)
    ? uiTrigger.token : null;
  const triggerPath = triggerToken ? `/agava-ui/${triggerToken}` : null;
  const catalogSlots = new Map();
  const thinkingOverrides = new Map();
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
  let base;
  const server = http.createServer(async (req, res) => {
    const controller = new AbortController();
    res.on('close', () => { if (!res.writableEnded) controller.abort(); });
    const deadline = setTimeout(() => controller.abort(), 600000);
    deadline.unref?.();
    const requestId = crypto.randomUUID();
    const requestStartedAt = Date.now();
    let googleMetadata = false;
    let requestModelId = null;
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
      // No browser access and no externally supplied destination URL.
      if (req.headers.origin || req.headers['sec-fetch-site'] || req.headers.host !== new URL(base).host ||
          !req.url?.startsWith(`${prefix}/`)) {
        json(res, 403, { error: { message: 'Bridge access denied.' } });
        return;
      }
      const tail = req.url.slice(prefix.length);
      const lane = tail.startsWith('/cloud/') ? 'cloud' : tail.startsWith('/genai/') ? 'genai' : null;
      if (!lane || !['POST', 'GET'].includes(req.method)) { json(res, 404, { error: { message: 'Unknown bridge route.' } }); return; }
      const route = tail.slice(lane.length + 1);
      const raw = await readLimited(req, 32 * 1024 * 1024);
      const models = loadModels().map(m => ({ ...m, ...(catalogSlots.get(m.id) || {}) }));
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
          url: redactUrl(lane === 'cloud' ? cloudOrigin : genaiOrigin), model: requestModelId,
          proxyMode: routingNow.mode, proxy: redactUrl(routingNow.proxy || ''), strictProxyNoFallback: routingNow.strict === true,
          headers: headersForLog(req.headers), body: parseBodyForLog(raw),
        });
      } catch { /* Debug logging must never affect routing. */ }
      if (generation && req.method === 'POST') {
        const unpacked = decodeResponse(raw, req.headers['content-encoding']);
        const data = JSON.parse(unpacked.toString('utf8'));
        const id = data.model || data.modelId || data.model_id;
        requestModelId = typeof id === 'string' ? id : requestModelId;
        const model = models.find(m => matchesModel(m, id));
        const nativeEffort = model ? thinkingEffortForModelId(model, id) : '';
        const overrideEffort = model ? (thinkingOverrides.get(model.id) || '') : '';
        const requestThinkingEffort = overrideEffort || nativeEffort;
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
        if (routedModel) {
          clearTimeout(deadline); // forwardCustom owns the provider timeout.
          await forwardCustom(routedModel, data.request || data, route.includes('streamGenerateContent'), res, controller, relayManager, onDiagnostic, setUpstreamError);
          return;
        }
        if (typeof id === 'string' && (id.startsWith('bridge-') || [...catalogSlots.values()].some(model => [
          model.slot, ...Object.values(model.thinkingSlots || {}),
        ].some(slot => [`MODEL_PLACEHOLDER_M${slot}`, `models/MODEL_PLACEHOLDER_M${slot}`].includes(id))))) {
          json(res, 404, { error: { message: 'Custom model is disabled or has been removed. Choose an available model.' } });
          return;
        }
      }
      const origin = lane === 'cloud' ? cloudOrigin : genaiOrigin;
      const target = new URL(origin);
      // Assign only path/query: an absolute URL in req.url cannot change origin.
      const queryIndex = route.indexOf('?');
      target.pathname = queryIndex < 0 ? route : route.slice(0, queryIndex);
      target.search = queryIndex < 0 ? '' : route.slice(queryIndex);
      const headers = transportHeaders(req.headers);
      headers['accept-encoding'] = 'identity';
      const metadata = lane === 'cloud' && !generation;
      googleMetadata = !generation;
      let upstreamBody = raw;
      if (isGoogleGenerationRequest(req.method, route)) {
        const promptSettings = googlePrompt();
        try {
          const summary = summarizePrompt(JSON.parse(decodeResponse(raw, req.headers['content-encoding']).toString('utf8')), promptSettings, requestModelId);
          logDebug({ event: 'google_request_summary', requestId, model: requestModelId, route: route.split('?')[0], summary });
        } catch { /* best effort debug log */ }
        if (promptSettings.enabled || promptSettings.capture) {
          upstreamBody = rewriteGooglePassthroughBuffer(raw, req.headers, promptSettings, route);
        }
      }
      headers['content-length'] = String(upstreamBody.length);
      if (upstreamBody !== raw) delete headers['transfer-encoding'];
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
      if (metadata && upstream.statusCode === 200 && String(upstream.headers['content-type']).includes('json')) {
        let bytes = decodeResponse(await readLimited(upstream), upstream.headers['content-encoding']);
        logDebug({ event: 'google_response_body', requestId, url: redactUrl(target.href), status: upstream.statusCode,
          durationMs: Date.now() - requestStartedAt, contentType: upstream.headers['content-type'] || null, body: parseBodyForLog(bytes) });
        try {
          let data = JSON.parse(bytes.toString('utf8'));
          const discovered = extractDiscoveredModels(data);
          if (route.split('?')[0] === '/v1internal:fetchAvailableModels' && models.length) {
            const assigned = allocateCatalogSlots(data, models);
            data = mergeCatalog(data, assigned);
            for (const m of assigned) catalogSlots.set(m.id, { slot: m.slot, thinkingSlots: m.thinkingSlots });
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
        const chunks = [];
        let captured = 0;
        const limit = 1024 * 1024;
        if (debugEnabled) upstream.on('data', chunk => {
          if (captured >= limit) return;
          chunks.push(chunk);
          captured += chunk.length;
        });
        upstream.pipe(res);
        await new Promise(resolve => { upstream.once('end', resolve); upstream.once('close', resolve); });
        if (debugEnabled) {
          const raw = Buffer.concat(chunks);
          logDebug({ event: 'google_response_body', requestId, status: upstream.statusCode, durationMs: Date.now() - requestStartedAt,
            contentType: upstream.headers['content-type'] || null, body: parseBodyForLog(raw) });
        } else {
          logEvent({ module: 'router', event: 'google_request_completed', level: 'info', requestId, status: upstream.statusCode, route: target.pathname, durationMs: Date.now() - requestStartedAt });
        }
      }
    } catch (error) {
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
  return {
    cloudUrl: `${base}/cloud`, genaiUrl: `${base}/genai`,
    uiTriggerUrl: triggerPath ? `${originBase}${triggerPath}` : null,
    uiTriggerToken: triggerToken,
    getLastUpstreamError: () => lastUpstreamError ? { ...lastUpstreamError } : null,
    clearLastUpstreamError: () => setUpstreamError(null),
    setThinkingOverride: (modelId, effort) => {
      if (typeof modelId !== 'string' || !modelId) return;
      const normalized = normalizeThinkingEffort(effort);
      if (normalized) thinkingOverrides.set(modelId, normalized);
      else thinkingOverrides.delete(modelId);
    },
    getThinkingOverrides: () => Object.fromEntries(thinkingOverrides.entries()),
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }),
  };
}

module.exports = { startRouter, providerRequest, providerHeaders, providerFailure, googleRequest, GOOGLE_CLOUD, GOOGLE_GENAI,
  readGoogleSystemPromptSettings, writeGoogleSystemPromptSettings, googleViewFromUnified, rewriteGooglePassthroughBuffer, isGoogleGenerationRequest, isGoogleGenerationRoute,
  validateDiscoveredModelId, extractDiscoveredModels };
