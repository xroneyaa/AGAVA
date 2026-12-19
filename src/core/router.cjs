'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { once } = require('node:events');
const { endpoint, OPENCODE_USER_AGENT } = require('./config.cjs');
const { request, decodeStream, readLimited, parseSSE } = require('./transport.cjs');
const { systemProxy, resolveGoogleRouting } = require('./system-proxy.cjs');
const { compressResponsesInput } = require('./turn-guard.cjs');
const { normalizeCompatFlags, normalizeProviderError } = require('./compat-errors.cjs');
const { matchesModel, allocateCatalogSlots, mergeCatalog, toChatRequest, toResponsesRequest, fromChatResponse, fromResponsesResponse, StreamTranslator } = require('./protocol.cjs');
const { anthropicHeaders, toAnthropicRequest, fromAnthropicResponse, AnthropicStreamTranslator } = require('./anthropic-protocol.cjs');
const { normalizeGoogleSystemPromptSettings, applyGoogleSystemPrompt, extractGoogleSystemPromptText, captureSystemPrompt } = require('./system-prompt.cjs');
const { CONFIG_DIR } = require('./config.cjs');
const fs = require('node:fs');
const path = require('node:path');

const GOOGLE_PROMPT_FILE = 'google-system-prompt.json';

function readGoogleSystemPromptSettings(directory = CONFIG_DIR) {
  try {
    const file = path.join(directory, GOOGLE_PROMPT_FILE);
    if (!fs.existsSync(file)) return normalizeGoogleSystemPromptSettings({ directory });
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return normalizeGoogleSystemPromptSettings({ ...parsed, directory });
  } catch {
    return normalizeGoogleSystemPromptSettings({ directory });
  }
}

function writeGoogleSystemPromptSettings(directory = CONFIG_DIR, input = {}) {
  const normalized = normalizeGoogleSystemPromptSettings(input);
  const file = path.join(directory, GOOGLE_PROMPT_FILE);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temp = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const data = JSON.stringify({
    enabled: normalized.enabled, mode: normalized.mode, preset: normalized.preset,
    text: normalized.text, preserveIdeBase: normalized.preserveIdeBase,
    captureSystemPrompt: normalized.capture,
  }, null, 2) + '\n';
  try {
    fs.writeFileSync(temp, data, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
  return normalizeGoogleSystemPromptSettings({ ...normalized, directory });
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
    const id = data?.model || data?.modelId || data?.model_id || data?.request?.model || '';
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
    const updated = applyGoogleSystemPrompt(data, settings, { format: 'google-gemini' });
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

function json(res, status, value) {
  if (res.writableEnded || res.destroyed) return;
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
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
    if (!relayManager) throw new Error('This provider requires the configured local relay. Start or update the bridge runtime.');
    model = { ...model, ...await relayManager.ensure(model) };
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
  const body = Buffer.from(JSON.stringify(payload));
  const response = await request(endpoint(model.baseUrl, operation), {
    method: 'POST', body, headers: providerHeaders(model, body), timeoutMs: model.timeoutMs, signal,
  });
  return { response: response.statusCode >= 200 && response.statusCode < 300 ? decodeStream(response) : response, names };
}

async function forwardCustom(model, body, stream, res, controller, relayManager, onDiagnostic) {
  let phase = 'request';
  const timeout = setTimeout(() => controller.abort(), model.timeoutMs || 180000);
  timeout.unref?.();
  try {
    const { response, names } = await providerRequest(model, body, stream, controller.signal, relayManager);
    if (response.statusCode < 200 || response.statusCode >= 300) {
      let errorBody = '';
      try { errorBody = (await readLimited(response, 64 * 1024)).toString('utf8'); } catch { /* Body detection is best effort. */ }
      response.destroy();
      const status = response.statusCode >= 400 && response.statusCode <= 599 ? response.statusCode : 502;
      onDiagnostic(`Custom provider returned HTTP ${response.statusCode}; stopped without retry or route changes.`);
      const normalized = normalizeProviderError(status, errorBody, model);
      if (normalized.code === 'location_restricted') {
        json(res, status, { error: { code: normalized.code, reason: normalized.reason, message: `${normalized.message} (HTTP ${status})`, messageRu: normalized.messageRu } });
        return;
      }
      json(res, status, { error: { code: status, message: `Custom provider returned HTTP ${response.statusCode}. Check the profile URL, key, model, and quota.` } });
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
      for await (const event of parseSSE(response)) {
        for (const value of translator.accept(event)) {
          if (!res.write(`data: ${JSON.stringify(envelope(value))}\n\n`)) await once(res, 'drain', { signal: controller.signal });
        }
      }
      translator.end();
      res.end();
    } else {
      phase = 'response';
      const bytes = await readLimited(response);
      let data;
      try { data = JSON.parse(bytes.toString('utf8')); }
      catch { throw Object.assign(new Error('Provider returned invalid JSON.'), { code: 'EINVALIDPROVIDERJSON' }); }
      const mapped = model.apiMode === 'anthropic' ? fromAnthropicResponse(data, names)
        : model.apiMode === 'responses' ? fromResponsesResponse(data, names) : fromChatResponse(data, names);
      if (stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.end(`data: ${JSON.stringify(envelope(mapped))}\n\n`);
      } else json(res, 200, envelope(mapped));
    }
  } catch (error) {
    if (!error || typeof error !== 'object') error = new Error('Provider request failed.');
    error.bridgePhase = phase;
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

async function startRouter({ loadModels, relayManager, cloudOrigin = GOOGLE_CLOUD, genaiOrigin = GOOGLE_GENAI, onDiagnostic = () => {}, googlePromptConfig = null, bypass = null, bypassConfig = null, environment = process.env }) {
  const token = crypto.randomBytes(32).toString('hex');
  const prefix = `/bridge/${token}`;
  const catalogSlots = new Map();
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
    let googleMetadata = false;
    try {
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
      const models = loadModels().map(m => ({ ...m, slot: catalogSlots.get(m.id) ?? m.slot }));
      const generation = isGoogleGenerationRoute(route);
      if (generation && req.method === 'POST') {
        const unpacked = decodeResponse(raw, req.headers['content-encoding']);
        const data = JSON.parse(unpacked.toString('utf8'));
        const id = data.model || data.modelId || data.model_id;
        const model = models.find(m => matchesModel(m, id));
        if (model) {
          clearTimeout(deadline); // forwardCustom owns the provider timeout.
          await forwardCustom(model, data.request || data, route.includes('streamGenerateContent'), res, controller, relayManager, onDiagnostic);
          return;
        }
        if (typeof id === 'string' && (id.startsWith('bridge-') || [...catalogSlots.values()].some(slot => [
          `MODEL_PLACEHOLDER_M${slot}`, `models/MODEL_PLACEHOLDER_M${slot}`,
        ].includes(id)))) {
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
        if (promptSettings.enabled || promptSettings.capture) {
          upstreamBody = rewriteGooglePassthroughBuffer(raw, req.headers, promptSettings, route);
        }
      }
      headers['content-length'] = String(upstreamBody.length);
      if (upstreamBody !== raw) delete headers['transfer-encoding'];
      const routing = googleRouting();
      const proxy = routing.proxy;
      const strictProxy = routing.strict === true;
      const upstream = await googleRequest(target, { method: req.method, body: upstreamBody, headers, signal: controller.signal,
        timeoutMs: 180000 }, proxy, metadata && !strictProxy, strictProxy);
      if (metadata && upstream.statusCode === 200 && String(upstream.headers['content-type']).includes('json')) {
        let bytes = decodeResponse(await readLimited(upstream), upstream.headers['content-encoding']);
        try {
          let data = JSON.parse(bytes.toString('utf8'));
          if (route.split('?')[0] === '/v1internal:fetchAvailableModels' && models.length) {
            const assigned = allocateCatalogSlots(data, models);
            data = mergeCatalog(data, assigned);
            for (const m of assigned) catalogSlots.set(m.id, m.slot);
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
        upstream.pipe(res);
        await new Promise(resolve => { upstream.once('end', resolve); upstream.once('close', resolve); });
      }
    } catch (error) {
      const canceled = error.name === 'AbortError';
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
  base = `http://127.0.0.1:${server.address().port}${prefix}`;
  return {
    cloudUrl: `${base}/cloud`, genaiUrl: `${base}/genai`,
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }),
  };
}

module.exports = { startRouter, providerRequest, providerHeaders, providerFailure, googleRequest, GOOGLE_CLOUD, GOOGLE_GENAI,
  readGoogleSystemPromptSettings, writeGoogleSystemPromptSettings, rewriteGooglePassthroughBuffer, isGoogleGenerationRequest, isGoogleGenerationRoute };
