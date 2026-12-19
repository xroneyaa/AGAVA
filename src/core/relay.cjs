'use strict';

const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const fs = require('node:fs');
const path = require('node:path');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { once } = require('node:events');
const { readLimited, parseSSE } = require('./transport.cjs');
const { OPENCODE_USER_AGENT } = require('./config.cjs');
const { systemProxy } = require('./system-proxy.cjs');
const { applySystemPrompt, normalizeSystemPromptSettings, extractSystemPromptText } = require('./system-prompt.cjs');
const { createDebugLogger } = require('./debug-logger.cjs');

const BODY_LIMIT = 16 * 1024 * 1024;
const STREAM_LIMIT = 32 * 1024 * 1024;
const ITEM_LIMIT = 4096;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const RESERVED_HEADER = /^(host|content-length|content-type|accept|accept-encoding|connection|keep-alive|transfer-encoding|te|trailer|upgrade|expect|cookie|set-cookie|origin|referer|forwarded|x-forwarded-.*|proxy-.*|sec-.*)$/i;
const AUTH_HEADER = /^(authorization|api-key|x-api-key|x-auth-token|x-access-token)$/i;
const MESSAGES = Object.freeze({
  configuration: 'Relay configuration is invalid.',
  access: 'Relay access denied.',
  authentication: 'Relay authentication failed.',
  credentials: 'Provider credentials are unavailable or invalid.',
  profile_unavailable: 'The relay profile is unavailable or changed. Resolve its route again.',
  closed: 'The relay manager is closed.',
  listen: 'The loopback relay could not start.',
  route: 'Unknown relay route or method.',
  request_format: 'The relay request must contain a JSON object.',
  request_size: 'The relay request exceeds the size limit.',
  response_size: 'The provider response exceeds the size limit.',
  upstream_authentication: 'The provider rejected authentication or access.',
  upstream_rate_limit: 'The provider rate limit or quota was reached.',
  upstream_redirect: 'The provider returned a redirect. Redirects are not followed.',
  upstream_http: 'The provider returned an unsuccessful HTTP status.',
  upstream_stream: 'The provider stream failed or ended without a terminal response.',
  upstream_format: 'The provider response format is invalid.',
  timeout: 'The provider request timed out.',
  canceled: 'The relay request was canceled.',
  network: 'The provider connection failed.',
});

class RelayError extends Error {
  constructor(category = 'network', status = 502) {
    const safeCategory = Object.hasOwn(MESSAGES, category) ? category : 'network';
    super(MESSAGES[safeCategory]);
    this.name = 'RelayError';
    this.category = safeCategory;
    this.status = status;
  }
}

function normalizeUpstream(value) {
  try {
    if (typeof value !== 'string' || !value.trim() || value.length > 8192 || /[\x00-\x20\x7f]/.test(value.trim())) throw new Error();
    const url = new URL(value.trim());
    if (url.username || url.password || url.search || url.hash ||
        (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname)))) throw new Error();
    url.pathname = url.pathname.replace(/\/(chat\/completions|responses|messages|models)\/?$/, '').replace(/\/+$/, '');
    return url.toString().replace(/\/$/, '');
  } catch { throw new RelayError('configuration', 400); }
}

function normalizeProxyUrl(value) {
  try {
    if (typeof value !== 'string' || !value.trim() || value.length > 2048 || /[\x00-\x20\x7f]/.test(value.trim())) throw new Error();
    const url = new URL(value.trim());
    if (!['http:', 'https:'].includes(url.protocol) || !LOOPBACK.has(url.hostname) ||
        url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error();
    return url.toString().replace(/\/$/, '');
  } catch { throw new RelayError('configuration', 400); }
}

function normalizeRelaySettings(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new RelayError('configuration', 400);
  const proxyMode = input.proxyMode ?? 'direct';
  if (!['direct', 'system', 'custom'].includes(proxyMode)) throw new RelayError('configuration', 400);
  for (const key of ['enabled', 'forceStream', 'filterPlaceholders']) {
    if (input[key] !== undefined && typeof input[key] !== 'boolean') throw new RelayError('configuration', 400);
  }
  const timeoutMs = input.timeoutMs ?? 180000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600000) throw new RelayError('configuration', 400);
  // Validate a saved proxy even when it is not selected. Never accept credentials,
  // remote proxies, URL paths, or PAC files through the custom-proxy setting.
  const proxyUrl = input.proxyUrl ? normalizeProxyUrl(input.proxyUrl) : '';
  if (proxyMode === 'custom' && !proxyUrl) throw new RelayError('configuration', 400);
  return { enabled: input.enabled === true, proxyMode, proxyUrl,
    forceStream: input.forceStream === true, filterPlaceholders: input.filterPlaceholders === true, timeoutMs };
}

function proxyEnvironment(mode, custom) {
  if (mode === 'direct') return {}; // An explicit empty environment also overrides NODE_USE_ENV_PROXY.
  if (mode === 'custom') return { HTTP_PROXY: custom, HTTPS_PROXY: custom, NO_PROXY: '',
    http_proxy: custom, https_proxy: custom, no_proxy: '' };
  const environment = {};
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy']) {
    if (typeof process.env[key] === 'string') environment[key] = process.env[key];
  }
  if (!environment.HTTP_PROXY && !environment.HTTPS_PROXY && !environment.http_proxy && !environment.https_proxy) {
    // Keep the Google-only override out of provider routing. The existing helper
    // reads the Windows system proxy (read-only) and then the IDE proxy setting.
    const proxy = systemProxy({ AG_LS_PROXY: process.env.AG_LS_PROXY });
    if (proxy) { environment.HTTP_PROXY = proxy; environment.HTTPS_PROXY = proxy; }
  }
  return environment;
}

function credentialHeaders(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      (value.apiKey !== undefined && typeof value.apiKey !== 'string')) throw new RelayError('credentials', 503);
  const result = Object.create(null);
  if (value.apiKey) result.authorization = `Bearer ${value.apiKey}`;
  if (value.headers !== undefined && (!value.headers || typeof value.headers !== 'object' || Array.isArray(value.headers))) {
    throw new RelayError('credentials', 503);
  }
  const seen = new Set();
  try {
    for (const [name, text] of Object.entries(value.headers || {})) {
      const key = name.toLowerCase();
      http.validateHeaderName(name);
      if (typeof text !== 'string') throw new Error();
      http.validateHeaderValue(name, text);
      if (seen.has(key)) throw new Error();
      seen.add(key);
      // Forward only the explicitly saved OpenCode compatibility User-Agent.
      // Incoming client headers and arbitrary saved identities are never forwarded.
      if (key === 'user-agent') {
        if (text !== OPENCODE_USER_AGENT) continue;
        result[key] = text;
        continue;
      }
      if (RESERVED_HEADER.test(key)) throw new Error();
      result[key] = text;
    }
    for (const [name, text] of Object.entries(result)) http.validateHeaderValue(name, text);
  } catch { throw new RelayError('credentials', 503); }
  return result;
}

function equalSecret(actual, expected) {
  if (typeof actual !== 'string') return false;
  return crypto.timingSafeEqual(crypto.createHash('sha256').update(actual).digest(), crypto.createHash('sha256').update(expected).digest());
}

function reply(res, status, value) {
  if (res.writableEnded || res.destroyed) return;
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(JSON.stringify(value));
}

function readRequest(req, signal) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const clean = () => { req.off('data', data); req.off('end', end); req.off('error', error); req.off('aborted', aborted); signal?.removeEventListener('abort', error); };
    const data = chunk => {
      size += chunk.length;
      if (size > BODY_LIMIT) { clean(); req.pause(); reject(new RelayError('request_size', 413)); }
      else chunks.push(chunk);
    };
    const end = () => { clean(); resolve(Buffer.concat(chunks)); };
    const error = () => { clean(); reject(new RelayError('canceled', 499)); };
    const aborted = error;
    req.on('data', data); req.once('end', end); req.once('error', error); req.once('aborted', aborted);
    signal?.addEventListener('abort', error, { once: true });
    if (signal?.aborted) error();
  });
}

function openRequest(target, { method, headers, body, signal, timeoutMs, agent, onTimeout, onError }) {
  return new Promise((resolve, reject) => {
    const client = target.protocol === 'https:' ? https : http;
    const req = client.request(target, { method, headers, signal, agent }, resolve);
    req.setTimeout(timeoutMs, () => { onTimeout(); req.destroy(new RelayError('timeout', 504)); });
    req.once('error', error => { try { onError?.(error); } catch { /* Diagnostics are best-effort. */ } reject(error); });
    req.end(body);
  });
}

function decoded(response) {
  const encoding = String(response.headers['content-encoding'] || '').trim().toLowerCase();
  if (!encoding || encoding === 'identity') return response;
  const decompress = encoding === 'gzip' ? zlib.createGunzip() : encoding === 'deflate' ? zlib.createInflate()
    : encoding === 'br' ? zlib.createBrotliDecompress() : null;
  if (!decompress) throw new RelayError('upstream_format');
  // The response owns the decompressor's lifetime, including errors/abort. The
  // request's idle timeout remains attached to the original upstream socket.
  response.on('error', error => decompress.destroy(error));
  decompress.on('close', () => { if (!response.complete) response.destroy(); });
  return response.pipe(decompress);
}

function mergePartial(previous, next) {
  if (next === undefined || next === null) return previous ?? next;
  if (typeof next === 'string') {
    if (typeof previous === 'string' && (!next || previous.startsWith(next))) return previous;
    return next;
  }
  if (Array.isArray(next)) {
    const result = Array.isArray(previous) ? previous.slice() : [];
    if (next.length > ITEM_LIMIT) throw new RelayError('response_size');
    next.forEach((value, index) => { result[index] = mergePartial(result[index], value); });
    return result;
  }
  if (typeof next === 'object') {
    const result = previous && typeof previous === 'object' && !Array.isArray(previous) ? { ...previous } : {};
    for (const [key, value] of Object.entries(next)) {
      if (['__proto__', 'constructor', 'prototype'].includes(key)) continue;
      result[key] = mergePartial(result[key], value);
    }
    return result;
  }
  return next;
}

// Responses streams sometimes finish with output:[] or sparse items whose
// text/arguments are empty. Retain the authoritative per-item stream data and
// merge terminal metadata instead of discarding already delivered output.
class ResponsesAccumulator {
  constructor() {
    this.items = new Map();
    this.byId = new Map();
    this.response = {};
    this.terminal = false;
    this.bytes = 0;
  }

  index(index, id) {
    if (index !== undefined && (!Number.isSafeInteger(index) || index < 0 || index >= ITEM_LIMIT)) throw new RelayError('upstream_format');
    if (id !== undefined && (typeof id !== 'string' || !id.trim() || id.length > 256)) throw new RelayError('upstream_format');
    if (id && this.byId.has(id)) return this.byId.get(id);
    if (id && this.byId.size >= ITEM_LIMIT) throw new RelayError('response_size');
    const result = index ?? 0;
    if (id) this.byId.set(id, result);
    return result;
  }

  item(index, id, value = {}) {
    const key = this.index(index, id);
    const previous = this.items.get(key);
    for (const field of ['id', 'type', 'name', 'call_id']) {
      const next = field === 'id' ? (id ?? value.id) : value[field];
      if (next === undefined) continue;
      if (typeof next !== 'string' || !next.trim() || next.length > 256 ||
          (previous?.[field] !== undefined && previous[field] !== next)) throw new RelayError('upstream_format');
    }
    if (!previous && this.items.size >= ITEM_LIMIT) throw new RelayError('response_size');
    this.items.set(key, mergePartial(previous, { ...value, ...(id ? { id } : {}) }));
    const item = this.items.get(key);
    if (item.id) this.byId.set(item.id, key);
    return item;
  }

  part(item, field, index, value) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= ITEM_LIMIT) throw new RelayError('upstream_format');
    if (!Array.isArray(item[field])) item[field] = [];
    item[field][index] = mergePartial(item[field][index], value);
    return item[field][index];
  }

  absorb(response) {
    if (!response || typeof response !== 'object' || Array.isArray(response)) throw new RelayError('upstream_format');
    const { output, ...metadata } = response;
    this.response = mergePartial(this.response, metadata);
    if (output === undefined) return;
    if (!Array.isArray(output) || output.length > ITEM_LIMIT) throw new RelayError('upstream_format');
    output.forEach((item, index) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return;
      let key = item.id && this.byId.has(item.id) ? this.byId.get(item.id) : index;
      const old = this.items.get(key);
      // A compact/sparse final array need not retain the original output index.
      // Never overwrite a different observed item merely because its index fits.
      if (old && ((old.id && item.id && old.id !== item.id) || (old.type && item.type && old.type !== item.type))) {
        key = this.items.size ? Math.max(...this.items.keys()) + 1 : 0;
      }
      this.item(key, item.id, item);
    });
  }

  accept(event) {
    if (!event || typeof event !== 'object' || Array.isArray(event)) throw new RelayError('upstream_format');
    this.bytes += Buffer.byteLength(JSON.stringify(event));
    if (this.bytes > STREAM_LIMIT) throw new RelayError('response_size');
    const type = event.type;
    if (type === 'error' || type === 'response.failed' || event.response?.error || event.response?.status === 'failed') throw new RelayError('upstream_stream');
    if (['response.created', 'response.in_progress', 'response.completed', 'response.incomplete'].includes(type)) {
      const terminal = type === 'response.completed' || type === 'response.incomplete';
      if (terminal && event.response?.status !== undefined && !['completed', 'incomplete'].includes(event.response.status)) throw new RelayError('upstream_stream');
      this.absorb(event.response);
      if (terminal) {
        this.terminal = true;
        this.response.status = type === 'response.incomplete' || event.response.status === 'incomplete' ? 'incomplete' : 'completed';
      }
      return;
    }
    if (type === 'response.output_item.added' || type === 'response.output_item.done') {
      if (!event.item || typeof event.item !== 'object' || Array.isArray(event.item)) throw new RelayError('upstream_format');
      this.item(event.output_index, event.item.id || event.item_id, event.item);
      return;
    }
    if (type === 'response.content_part.added' || type === 'response.content_part.done') {
      if (!event.part || typeof event.part !== 'object' || Array.isArray(event.part)) throw new RelayError('upstream_format');
      for (const field of ['text', 'refusal']) {
        if (event.part[field] !== undefined && typeof event.part[field] !== 'string') throw new RelayError('upstream_format');
      }
      const item = this.item(event.output_index, event.item_id, { type: 'message', role: 'assistant' });
      this.part(item, 'content', event.content_index ?? 0, event.part);
      return;
    }
    if (type === 'response.reasoning_summary_part.added' || type === 'response.reasoning_summary_part.done') {
      const item = this.item(event.output_index, event.item_id, { type: 'reasoning' });
      this.part(item, 'summary', event.summary_index ?? 0, event.part);
      return;
    }
    if (type === 'response.output_text.annotation.added') {
      const item = this.item(event.output_index, event.item_id, { type: 'message', role: 'assistant' });
      const part = this.part(item, 'content', event.content_index ?? 0, { type: 'output_text' });
      this.part(part, 'annotations', event.annotation_index ?? 0, event.annotation);
      return;
    }
    const match = /^response\.(output_text|refusal|reasoning_summary_text|reasoning_text|function_call_arguments|custom_tool_call_input)\.(delta|done)$/.exec(type || '');
    if (!match) return;
    const [, kind, phase] = match;
    const isArguments = kind === 'function_call_arguments';
    const isInput = kind === 'custom_tool_call_input';
    const reasoning = kind.startsWith('reasoning_');
    const item = this.item(event.output_index, event.item_id, {
      type: isArguments ? 'function_call' : isInput ? 'custom_tool_call' : reasoning ? 'reasoning' : 'message',
      ...(!isArguments && !isInput && !reasoning ? { role: 'assistant' } : {}),
      ...(event.call_id !== undefined ? { call_id: event.call_id } : {}), ...(event.name !== undefined ? { name: event.name } : {}),
    });
    let target = item;
    let field = isArguments ? 'arguments' : isInput ? 'input' : kind === 'refusal' ? 'refusal' : 'text';
    if (!isArguments && !isInput) {
      target = this.part(item, kind === 'reasoning_summary_text' ? 'summary' : 'content',
        (kind === 'reasoning_summary_text' ? event.summary_index : event.content_index) ?? 0,
        { type: kind === 'reasoning_summary_text' ? 'summary_text' : kind });
    }
    const value = phase === 'delta' ? event.delta : event[field];
    if (typeof value !== 'string') throw new RelayError('upstream_format');
    target[field] = phase === 'delta' ? (target[field] || '') + value : mergePartial(target[field], value);
  }

  finish() {
    if (!this.terminal || !['completed', 'incomplete'].includes(this.response.status)) throw new RelayError('upstream_stream');
    const output = [...this.items.entries()].sort(([a], [b]) => a - b).map(([, item]) => {
      if (item.status === 'in_progress') item.status = this.response.status;
      for (const key of ['content', 'summary']) if (Array.isArray(item[key])) item[key] = item[key].filter(Boolean);
      return item;
    });
    return { ...this.response, output };
  }
}

function isPlaceholderItem(item) {
  return Boolean(item && typeof item === 'object' &&
    (item.sub2api_placeholder === true || (typeof item.id === 'string' && item.id.startsWith('msg_subfirst_'))));
}

function isPlaceholderEvent(event) {
  return Boolean(event && typeof event === 'object' &&
    (event.sub2api_placeholder === true || isPlaceholderItem(event.item) ||
      (typeof event.item_id === 'string' && event.item_id.startsWith('msg_subfirst_'))));
}

function cleanResponse(response) {
  if (!response || typeof response !== 'object' || !Array.isArray(response.output)) return response;
  return { ...response, output: response.output.filter(item => !isPlaceholderItem(item)) };
}

function cleanEvent(event) {
  return event?.response ? { ...event, response: cleanResponse(event.response) } : event;
}

// Local-only diagnostics: retain provider error text before the public error is
// normalized. Never serialize requests or auth headers. Upstream error bodies
// can echo private request data; these local logs must still be kept private.
const ERROR_BODY_LIMIT = 64 * 1024;
const ERROR_READ_TIMEOUT_MS = 1000;
const ERROR_LOG_LIMIT = 2 * 1024 * 1024;

function redactDiagnostic(text, saved, partial = false) {
  const mask = value => value.length > 10 ? `${value.slice(0, 6)}...${value.slice(-4)}` : '[REDACTED]';
  const secrets = [];
  for (const [name, value] of Object.entries(saved)) {
    if (!/authorization|key|token|secret|credential/i.test(name) || !value) continue;
    secrets.push(value);
    const bearer = /^Bearer\s+(.+)$/i.exec(value);
    if (bearer) secrets.push(bearer[1]);
  }
  for (const secret of [...new Set(secrets)].sort((a, b) => b.length - a.length)) {
    const bearer = /^Bearer\s+(.+)$/i.exec(secret);
    const replacement = bearer ? `Bearer ${mask(bearer[1])}` : mask(secret);
    // Replace the JSON-escaped form first so a backslash in a saved secret
    // cannot leave an invalid escape in a provider's JSON error body.
    const encoded = JSON.stringify(secret).slice(1, -1);
    if (partial) for (const variant of [encoded, secret]) {
      // A truncated body may end halfway through an echoed saved key. Redact
      // that suffix too; never persist more than six leading key characters.
      const index = text.lastIndexOf(variant.slice(0, 7));
      if (index >= 0) {
        const suffix = text.slice(index);
        if (suffix.length > 6 && suffix.length < variant.length && variant.startsWith(suffix)) {
          text = text.slice(0, index) + '[REDACTED_PARTIAL_KEY]';
        }
      }
    }
    text = text.split(encoded).join(JSON.stringify(replacement).slice(1, -1));
    text = text.split(secret).join(replacement);
  }
  return text;
}

async function logUpstreamError(diagnostics, response, route, model, saved, onChunk) {
  if (!diagnostics?.directory) return;
  const chunks = [];
  let length = 0;
  let truncated = false;
  let readFailed = false;
  let stream;
  // Optional diagnostics must not wait for a provider that sent an HTTP error
  // and then stalled its body, or keep the original request alive indefinitely.
  const deadline = setTimeout(() => {
    readFailed = true;
    stream?.destroy();
    response.destroy();
  }, ERROR_READ_TIMEOUT_MS);
  deadline.unref?.();
  try {
    stream = decoded(response);
    for await (const chunk of stream) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      try { onChunk?.(bytes); } catch { /* Optional raw-body capture. */ }
      const available = ERROR_BODY_LIMIT - length;
      chunks.push(bytes.subarray(0, available));
      length += Math.min(bytes.length, available);
      if (bytes.length > available) { truncated = true; stream.destroy(); break; }
    }
  } catch { readFailed = true; }
  finally { clearTimeout(deadline); }
  try {
    const bounded = value => typeof value === 'string' ? value.slice(0, 512) : undefined;
    const record = {
      at: new Date().toISOString(), event: 'upstream_http_error',
      profileId: bounded(diagnostics.profileId), model: bounded(model), route, status: response.statusCode,
      requestId: response.headers['x-request-id'], clientRequestId: response.headers['x-client-request-id'],
      cfRay: response.headers['cf-ray'], truncated, readFailed,
      body: redactDiagnostic(Buffer.concat(chunks).toString('utf8'), saved, truncated || readFailed),
    };
    // Redact plain values before JSON encoding, including echoed request IDs.
    // Never replace substrings in the encoded JSONL container itself.
    const line = JSON.stringify(record, (_key, value) => typeof value === 'string' ? redactDiagnostic(value, saved) : value) + '\n';
    fs.mkdirSync(diagnostics.directory, { recursive: true, mode: 0o700 });
    const file = path.join(diagnostics.directory, 'upstream-errors.jsonl');
    if (fs.existsSync(file) && fs.statSync(file).size + Buffer.byteLength(line) > ERROR_LOG_LIMIT) {
      fs.rmSync(`${file}.1`, { force: true });
      fs.renameSync(file, `${file}.1`);
    }
    fs.appendFileSync(file, line, { mode: 0o600 });
  } catch { /* A diagnostic disk error must not replace the provider's status. */ }
}

function captureRawStream(stream, onChunk) {
  const capture = new Transform({
    transform(chunk, encoding, callback) {
      try { onChunk?.(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding)); } catch { /* Optional raw-body capture. */ }
      callback(null, chunk);
    },
  });
  stream.once('error', error => capture.destroy(error));
  stream.once('aborted', () => capture.destroy(new Error('Provider stream aborted.')));
  stream.once('close', () => { if (!stream.readableEnded && !capture.destroyed) capture.destroy(); });
  stream.pipe(capture);
  return capture;
}

async function startRelay({ upstreamBaseUrl, credentials = () => ({}), settings = {}, port = 0, diagnostics,
  systemPrompt = {}, apiMode = 'chat', token = crypto.randomBytes(32).toString('hex'), debugLogger } = {}) {
  const upstream = normalizeUpstream(upstreamBaseUrl);
  const options = normalizeRelaySettings(settings);
  const promptOptions = normalizeSystemPromptSettings(systemPrompt);
  const profileMode = apiMode === 'anthropic' ? 'anthropic' : apiMode === 'responses' ? 'responses' : 'chat';
  if (typeof credentials !== 'function' || !Number.isSafeInteger(port) || port < 0 || port > 65535 ||
      typeof token !== 'string' || !/^[A-Za-z0-9_-]{16,256}$/.test(token)) throw new RelayError('configuration', 400);
  const environment = proxyEnvironment(options.proxyMode, options.proxyUrl);
  let agents;
  try {
    agents = { 'http:': new http.Agent({ keepAlive: true, proxyEnv: environment }),
      'https:': new https.Agent({ keepAlive: true, proxyEnv: environment }) };
  } catch { throw new RelayError('configuration', 400); }
  const counters = { requests: 0, streamed: 0, buffered: 0, failures: 0, denied: 0, filtered: 0 };
  const active = new Set();
  let address;
  let running = true;
  let closing;
  const prefix = `/${token}/v1`;
  const debug = debugLogger || createDebugLogger();
  const server = http.createServer(async (req, res) => {
    const requestId = crypto.randomUUID();
    const startedAt = Date.now();
    let debugRequest = { method: req.method, path: '', protocol: null, model: null, requestBody: null };
    let rawResponse = '';
    let rawResponseBytes = 0;
    let upstreamStatus = null;
    let knownSecrets = [];
    let lastTargetUrl = null;
    let errorExchangeSaved = false;
    const log = (event, data = {}, level = 'info') => {
      try { debug.write({ requestId, module: 'relay', level, event, ...data }, knownSecrets); } catch { /* Logging must never affect routing. */ }
    };
    const saveErrorExchange = (status, headers = {}, body = rawResponse, extra = {}) => {
      if (errorExchangeSaved) return;
      errorExchangeSaved = true;
      try {
        debug.writeErrorExchange({
          timestamp: new Date().toISOString(), requestId, module: 'relay', protocol: debugRequest.protocol,
          url: lastTargetUrl, ...extra,
          request: { method: req.method, headers: debugRequest.requestHeaders || {}, body: debugRequest.requestBody },
          response: { status, headers, body },
        }, knownSecrets);
      } catch { /* Best-effort dump. */ }
    };
    const controller = new AbortController();
    active.add(controller);
    let timedOut = false;
    const timeout = () => { timedOut = true; controller.abort(); };
    const timer = setTimeout(timeout, options.timeoutMs);
    timer.unref?.();
    const cancel = () => controller.abort();
    req.once('aborted', cancel);
    res.once('close', () => { if (!res.writableEnded) cancel(); });
    let response;
    try {
      if (!running || !address || req.headers.host !== address || req.headersDistinct.host?.length !== 1 ||
          Object.keys(req.headers).some(name => name === 'origin' || name.startsWith('sec-fetch-')) ||
          !req.url?.startsWith(prefix + '/')) throw new RelayError('access', 403);
      const route = req.url.slice(prefix.length);
      debugRequest.path = route;
      if (!(req.method === 'GET' && route === '/models') &&
          !(req.method === 'POST' && (route === '/responses' || route === '/chat/completions' || route === '/messages'))) throw new RelayError('route', 404);
      let saved;
      try { saved = credentialHeaders(await credentials()); }
      catch (error) { throw error instanceof RelayError ? error : new RelayError('credentials', 503); }
      knownSecrets = Object.values(saved);
      const routeFormat = route === '/messages' ? 'anthropic-messages' : route === '/responses' ? 'openai-responses' : route === '/chat/completions' ? 'openai-chat' : null;
      debugRequest.protocol = routeFormat;
      debugRequest.requestHeaders = req.headers;
      log('ide_request_received', { method: req.method, path: route, protocol: routeFormat, headers: req.headers, requestId });
      // Anthropic Messages uses x-api-key and anthropic-version. A profile in
      // Anthropic mode also uses those headers for GET /models; other profiles
      // keep the original strict Authorization handling.
      const anthropicRoute = route === '/messages' || (profileMode === 'anthropic' && route === '/models');
      const upstreamHeaders = { ...saved };
      if (anthropicRoute) {
        if (typeof upstreamHeaders.authorization === 'string' && /^Bearer\s+/i.test(upstreamHeaders.authorization) && !upstreamHeaders['x-api-key']) {
          const raw = upstreamHeaders.authorization.replace(/^Bearer\s+/i, '');
          if (raw) upstreamHeaders['x-api-key'] = raw;
        }
        if (upstreamHeaders['x-api-key']) delete upstreamHeaders.authorization;
        if (!upstreamHeaders['anthropic-version']) upstreamHeaders['anthropic-version'] = '2023-06-01';
      }
      if (anthropicRoute) {
        const savedAuth = typeof saved.authorization === 'string' ? saved.authorization : undefined;
        const savedX = saved['x-api-key'];
        const raw = savedAuth && /^Bearer\s+/i.test(savedAuth) ? savedAuth.replace(/^Bearer\s+/i, '') : savedAuth;
        const effective = savedX || raw;
        if (effective) {
          for (const name of ['x-api-key', 'api-key', 'authorization']) {
            if ((req.headersDistinct[name]?.length || 0) > 1) throw new RelayError('authentication', 401);
          }
          const reqAuth = req.headers.authorization;
          const candidates = [req.headers['x-api-key'], req.headers['api-key'], reqAuth,
            typeof reqAuth === 'string' && /^Bearer\s+/i.test(reqAuth) ? reqAuth.replace(/^Bearer\s+/i, '') : undefined];
          if (!candidates.some(candidate => equalSecret(candidate, effective))) throw new RelayError('authentication', 401);
        }
        for (const [name, expected] of Object.entries(saved)) {
          if (!AUTH_HEADER.test(name) || ['authorization', 'x-api-key'].includes(name)) continue;
          if (req.headers[name] !== expected || req.headersDistinct[name]?.length > 1) {
            throw new RelayError('authentication', 401);
          }
        }
      } else {
        for (const [name, expected] of Object.entries(saved)) {
          if (AUTH_HEADER.test(name) && (!equalSecret(req.headers[name], expected) || req.headersDistinct[name]?.length !== 1)) {
            throw new RelayError('authentication', 401);
          }
        }
      }
      let body;
      let model;
      let wantsStream = false;
      if (req.method === 'POST') {
        if (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity') throw new RelayError('request_format', 400);
        const bytes = await readRequest(req, controller.signal);
        let data;
        try { data = JSON.parse(bytes.toString('utf8')); } catch { throw new RelayError('request_format', 400); }
        if (!data || typeof data !== 'object' || Array.isArray(data) || (data.stream !== undefined && typeof data.stream !== 'boolean')) {
          throw new RelayError('request_format', 400);
        }
        wantsStream = data.stream === true;
        if (typeof data.model === 'string') model = data.model;
        debugRequest.model = model || null;
        debugRequest.requestBody = data;
        const incomingSystemPrompt = extractSystemPromptText(data);
        if (incomingSystemPrompt) debug.dump('last-system-prompt.txt', incomingSystemPrompt, knownSecrets);
        if (route === '/responses' && options.forceStream) data.stream = true;
        if (routeFormat) {
          data = applySystemPrompt(data, promptOptions, { format: routeFormat });
          const effectiveSystemPrompt = extractSystemPromptText(data);
          if (effectiveSystemPrompt) debug.dump('last-effective-system-prompt.txt', effectiveSystemPrompt, knownSecrets);
          log('system_prompt_applied', { protocol: routeFormat, enabled: promptOptions.enabled, mode: promptOptions.mode,
            preset: promptOptions.preset, systemPrompt: effectiveSystemPrompt || incomingSystemPrompt });
        }
        // Preserve store, tools, prompts, cache keys, sampling parameters, and
        // provider identity exactly as configured except optional system-prompt override.
        body = Buffer.from(JSON.stringify(data));
      } else if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) > 0) {
        throw new RelayError('request_format', 400);
      }
      counters.requests++;
      counters[wantsStream ? 'streamed' : 'buffered']++;
      const headers = { ...upstreamHeaders, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'accept-encoding': 'identity' };
      if (body) headers['content-length'] = String(body.length);
      const target = new URL(upstream + route);
      lastTargetUrl = target.toString();
      debugRequest.requestHeaders = headers;
      const effectiveProxy = environment.HTTPS_PROXY || environment.https_proxy || environment.HTTP_PROXY || environment.http_proxy || null;
      log('provider_request', { url: target.toString(), method: req.method, headers, proxyMode: options.proxyMode,
        proxy: effectiveProxy, dns: { systemResolver: true, configuredProxy: Boolean(effectiveProxy) }, protocol: routeFormat,
        model });
      if (body) log('provider_request_body', { url: target.toString(), protocol: routeFormat, model, requestBody: debugRequest.requestBody });
      response = await openRequest(target, {
        method: req.method, headers, body, signal: controller.signal, timeoutMs: options.timeoutMs,
        agent: agents[target.protocol], onTimeout: timeout,
        onError: error => log('provider_network_error', { error, url: target.toString(), protocol: routeFormat, model }, 'error'),
      });
      upstreamStatus = response.statusCode;
      const status = response.statusCode;
      response.once('aborted', () => {
        log('provider_response_aborted', { status, rawResponse, protocol: routeFormat, model }, 'error');
        saveErrorExchange(status, response.headers, rawResponse, { event: 'provider_response_aborted' });
      });
      response.once('error', error => {
        log('provider_response_stream_error', { status, error, rawResponse, protocol: routeFormat, model }, 'error');
        saveErrorExchange(status, response.headers, rawResponse, { event: 'provider_response_stream_error', error });
      });
      log('provider_response_headers', { status, headers: response.headers, protocol: routeFormat, model });
      if (status < 200 || status >= 300) {
        await logUpstreamError(diagnostics, response, route, model, saved, bytes => {
          const remaining = 16 * 1024 * 1024 - rawResponseBytes;
          if (remaining > 0) { const captured = bytes.subarray(0, remaining); rawResponse += captured.toString('utf8'); rawResponseBytes += captured.length; }
        });
        log('provider_http_error_raw', { status, headers: response.headers, protocol: routeFormat, model,
          requestBody: debugRequest.requestBody, rawResponse, url: target.toString() }, 'error');
        saveErrorExchange(status, response.headers, rawResponse, { event: 'provider_http_error_raw' });
        response.destroy();
        const category = status === 401 || status === 403 ? 'upstream_authentication' : status === 429 ? 'upstream_rate_limit'
          : status >= 300 && status < 400 ? 'upstream_redirect' : 'upstream_http';
        throw new RelayError(category, status >= 400 && status <= 599 ? status : 502);
      }
      const type = String(response.headers['content-type'] || 'application/json');
      const stream = captureRawStream(decoded(response), bytes => {
        const remaining = 16 * 1024 * 1024 - rawResponseBytes;
        if (remaining > 0) { const captured = bytes.subarray(0, remaining); rawResponse += captured.toString('utf8'); rawResponseBytes += captured.length; }
      });
      stream.once('error', error => log('provider_stream_decode_error', { status, error, rawResponse, protocol: routeFormat, model }, 'error'));
      stream.once('end', () => log('provider_response_raw', { status, rawResponse, truncated: rawResponseBytes >= 16 * 1024 * 1024,
        protocol: routeFormat, model, durationMs: Date.now() - startedAt }));
      const isSSE = type.split(';', 1)[0].trim().toLowerCase() === 'text/event-stream';
      // Preserve the 0.1.8 behavior: an active stream is bounded by socket
      // inactivity, not total generation time, including buffered reconstruction.
      if (isSSE) clearTimeout(timer);
      if (route === '/responses' && isSSE && (!wantsStream || options.filterPlaceholders)) {
        const accumulator = wantsStream ? null : new ResponsesAccumulator();
        if (wantsStream) res.writeHead(status, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        try {
          for await (let event of parseSSE(stream)) {
            if (options.filterPlaceholders) {
              if (isPlaceholderEvent(event)) { counters.filtered++; continue; }
              const cleaned = cleanEvent(event);
              counters.filtered += (event.response?.output?.length || 0) - (cleaned.response?.output?.length || 0);
              event = cleaned;
            }
            if (accumulator) accumulator.accept(event);
            else {
              const name = typeof event.type === 'string' && /^[a-zA-Z0-9_.-]+$/.test(event.type) ? `event: ${event.type}\n` : '';
              if (!res.write(`${name}data: ${JSON.stringify(event)}\n\n`)) await once(res, 'drain', { signal: controller.signal });
            }
          }
        } catch (error) { throw error instanceof RelayError ? error : new RelayError('upstream_format'); }
        if (accumulator) reply(res, status, accumulator.finish());
        else res.end();
      } else if (route === '/responses' && options.filterPlaceholders && !isSSE) {
        let value;
        try { value = JSON.parse((await readLimited(stream, BODY_LIMIT)).toString('utf8')); }
        catch { throw new RelayError('upstream_format'); }
        const result = cleanResponse(value);
        counters.filtered += (value.output?.length || 0) - (result.output?.length || 0);
        reply(res, status, result);
      } else {
        res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        await pipeline(stream, res, { signal: controller.signal });
      }
      log('provider_response_completed', { status, protocol: routeFormat, model, durationMs: Date.now() - startedAt,
        rawBytes: rawResponseBytes });
    } catch (error) {
      if (upstreamStatus === null && error) {
        log('provider_transport_error', { error, protocol: debugRequest.protocol, model: debugRequest.model,
          requestBody: debugRequest.requestBody, rawResponse, url: lastTargetUrl }, 'error');
      }
      response?.destroy();
      let safe = error instanceof RelayError ? error : new RelayError('network');
      const upstreamHttp = ['upstream_authentication', 'upstream_rate_limit', 'upstream_redirect', 'upstream_http'].includes(safe.category);
      // A known upstream HTTP status takes precedence over an abort while
      // reading its optional diagnostic body; do not turn a 400 into a 504.
      if (controller.signal.aborted && !upstreamHttp) safe = new RelayError(timedOut ? 'timeout' : 'canceled', timedOut ? 504 : 499);
      if (['access', 'authentication', 'route'].includes(safe.category)) counters.denied++;
      else counters.failures++;
      counters.lastFailure = { category: safe.category, status: safe.status, at: new Date().toISOString() };
      log('request_failed', { level: 'error', category: safe.category, status: safe.status, durationMs: Date.now() - startedAt,
        protocol: debugRequest.protocol, model: debugRequest.model, rawResponse, error });
      saveErrorExchange(upstreamStatus ?? safe.status, {}, rawResponse, { event: 'request_failed', category: safe.category, status: safe.status, error });
      if (!res.headersSent) res.setHeader('connection', 'close');
      reply(res, safe.status, { error: { code: safe.category, message: safe.message } });
    } finally {
      if (res.writableEnded) log('request_completed', { status: res.statusCode, durationMs: Date.now() - startedAt,
        protocol: debugRequest.protocol, model: debugRequest.model });
      clearTimeout(timer);
      req.off('aborted', cancel);
      active.delete(controller);
    }
  });
  server.requestTimeout = Math.max(options.timeoutMs, 30000);
  server.headersTimeout = Math.min(server.requestTimeout, 30000);
  server.maxHeadersCount = 128;
  server.on('clientError', (_error, socket) => socket.destroy());
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
    });
  } catch {
    for (const agent of Object.values(agents)) agent.destroy();
    throw new RelayError('listen', 503);
  }
  address = `127.0.0.1:${server.address().port}`;
  return { url: `http://${address}${prefix}`, port: server.address().port,
    status: () => ({ running, port: Number(address.split(':')[1]), proxyMode: options.proxyMode,
      forceStream: options.forceStream, filterPlaceholders: options.filterPlaceholders, ...counters,
      ...(counters.lastFailure ? { lastFailure: { ...counters.lastFailure } } : {}) }),
    close: () => {
      if (!closing) {
        running = false;
        for (const controller of active) controller.abort();
        for (const agent of Object.values(agents)) agent.destroy();
        closing = new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
      }
      return closing;
    } };
}

module.exports = { startRelay, RelayError, normalizeRelaySettings, normalizeProxyUrl, normalizeUpstream,
  ResponsesAccumulator, isPlaceholderItem, isPlaceholderEvent, cleanResponse };
