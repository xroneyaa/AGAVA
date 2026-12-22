'use strict';

const { performance } = require('node:perf_hooks');
const { readLimited, parseSSE, decodeStream } = require('./transport.cjs');
const { fromChatResponse, fromResponsesResponse, StreamTranslator } = require('./protocol.cjs');
const { fromAnthropicResponse, AnthropicStreamTranslator } = require('./anthropic-protocol.cjs');
const { detectLocationRestriction, extractProviderErrorDetail } = require('./compat-errors.cjs');
const { DIAGNOSTICS_MAX_DURATION_MS: MAX_DURATION_MS } = require('./constants.cjs');
const MAX_REQUESTS = 3;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 64 * 1024;
const ERROR_BODY_TIMEOUT_MS = 2000;
const MAX_OUTPUT_TOKENS = 2048;
const ECHO_NAME = 'bridge_diagnostic_echo';
const ECHO_VALUE = 42;
const TEXT_MARKER = 'BRIDGE_DIAGNOSTIC_OK';

// Reports are a strict projection. Neither exception messages nor provider text,
// headers, tool IDs, arguments, model IDs, or URLs may cross this boundary.
const MESSAGES = Object.freeze({
  invalid_input: 'Choose a saved model and a supported diagnostic kind.',
  authentication: 'Provider authentication or access was denied. Diagnostics stopped; no further requests were sent.',
  location: 'The provider reported a location restriction. Diagnostics stopped; no route or client-profile changes were made.',
  rate_limit: 'Provider quota or rate limit was reached. Diagnostics stopped; no further requests were sent.',
  http: 'Provider returned an unsuccessful HTTP status. Diagnostics stopped without retrying.',
  network: 'The provider connection failed. Diagnostics stopped without retrying.',
  timeout: 'The diagnostic time limit was reached or the request timed out. No further requests were sent.',
  protocol: 'Provider output did not pass bridge protocol validation. No further requests were sent.',
  empty_output: 'Provider returned no visible text or tool calls. No further requests were sent.',
  incomplete: 'Provider output was truncated before the diagnostic completed. No further requests were sent.',
  safety: 'Provider output was blocked by a safety filter. No further requests were sent.',
  text_mismatch: 'Provider did not return the requested diagnostic text. No further requests were sent.',
  tool_mismatch: 'Provider did not return exactly the declared echo call with the requested numeric value. No further requests were sent.',
  preamble_missing: 'Provider did not return visible preamble text before the echo call. No further requests were sent.',
  answer_mismatch: 'Provider did not return the expected answer after the echo result. No further requests were sent.',
  request_limit: 'The diagnostic request limit was reached. No further requests were sent.',
  configuration: 'The saved provider configuration or credentials could not be used. No provider request was sent.',
});
const SUCCESSES = Object.freeze({
  text: 'Requested diagnostic text was returned and validated.',
  tools: 'The declared numeric echo call was returned and validated.',
  sequence: 'The echo result was followed by the expected final answer.',
});
const SUMMARIES = Object.freeze({
  text: 'Text diagnostic passed.',
  tools: 'Tool-call diagnostic passed.',
  sequence: 'Text and two-turn tool sequence diagnostics passed.',
});
const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ERR_HTTP_REQUEST_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
const NETWORK_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'EPROTO', 'ERR_STREAM_PREMATURE_CLOSE', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED', 'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT']);

class DiagnosticFailure extends Error {
  constructor(category, status, providerError = null) {
    super(MESSAGES[category]);
    this.category = category;
    this.status = status;
    this.providerError = providerError || null;
  }
}

async function readErrorBody(response) {
  let timer;
  try {
    const stream = decodeStream(response);
    const work = readLimited(stream, MAX_ERROR_BODY_BYTES).then(buf => buf.toString('utf8'));
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => { destroy(stream); destroy(response); resolve(''); }, ERROR_BODY_TIMEOUT_MS);
      timer.unref?.();
    });
    return await Promise.race([work.catch(() => ''), timeout]);
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

function httpStatus(value) {
  return Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

function statusCategory(status) {
  if (status === 401 || status === 403) return 'authentication';
  if (status === 429) return 'rate_limit';
  return 'http';
}

function errorStatus(error) {
  return httpStatus(error?.statusCode) ?? httpStatus(error?.status) ?? httpStatus(error?.response?.statusCode);
}

function errorCategory(error) {
  const value = error?.category ?? error?.code;
  if (typeof value !== 'string') return null;
  if (['authentication', 'upstream_authentication', 'access'].includes(value)) return 'authentication';
  if (['rate_limit', 'upstream_rate_limit'].includes(value)) return 'rate_limit';
  if (['timeout', 'canceled'].includes(value)) return 'timeout';
  if (['network', 'listen'].includes(value)) return 'network';
  if (['configuration', 'credentials', 'profile_unavailable', 'closed', 'request_format', 'request_size'].includes(value)) return 'configuration';
  if (['upstream_format', 'upstream_stream', 'upstream_redirect'].includes(value)) return 'protocol';
  return null;
}

function classify(error, phase, aborted, model = {}) {
  if (aborted) return new DiagnosticFailure('timeout');
  if (error instanceof DiagnosticFailure) return error;
  const status = errorStatus(error);
  const category = errorCategory(error);
  if (status !== undefined) {
    // Structured adapters may attach the already-received error body or a
    // pre-classified location flag; no extra network read happens here.
    const body = error?.body ?? error?.data ?? error?.response?.body ?? error?.response?.data;
    const providerError = typeof body !== 'undefined' ? extractProviderErrorDetail(status, body, model) : null;
    if (error?.locationRestricted === true && (status === 400 || status === 403)) return new DiagnosticFailure('location', status, providerError);
    if (typeof body !== 'undefined' && detectLocationRestriction(status, body)) return new DiagnosticFailure('location', status, providerError);
    if (['authentication', 'rate_limit', 'configuration', 'network', 'timeout'].includes(category)) return new DiagnosticFailure(category, status, providerError);
    return new DiagnosticFailure(statusCategory(status), status, providerError);
  }
  if (category) return new DiagnosticFailure(category);
  if (error?.name === 'AbortError' || TIMEOUT_CODES.has(error?.code)) return new DiagnosticFailure('timeout');
  if (error?.code === 'EEMPTYPROVIDEROUTPUT') return new DiagnosticFailure('empty_output');
  if (NETWORK_CODES.has(error?.code) || phase === 'request') return new DiagnosticFailure('network');
  return new DiagnosticFailure('protocol');
}

function destroy(response) {
  try { response?.destroy?.(); } catch { /* Cleanup must never expose provider errors. */ }
}

function safeUsage(metadata) {
  if (!metadata || typeof metadata !== 'object') return undefined;
  const usage = {};
  for (const key of ['promptTokenCount', 'candidatesTokenCount', 'totalTokenCount']) {
    if (Number.isSafeInteger(metadata[key]) && metadata[key] >= 0) usage[key] = metadata[key];
  }
  return Object.keys(usage).length ? usage : undefined;
}

function acceptNative(value, result, details) {
  const candidate = value.candidates?.[0];
  if (!candidate || !Array.isArray(candidate.content?.parts)) throw new DiagnosticFailure('protocol');
  for (const part of candidate.content.parts) {
    // Coalesce adjacent stream deltas while retaining thought/preamble/call order
    // in the private history used for the second turn.
    const previous = result.parts.at(-1);
    if (typeof part.text === 'string' && previous && typeof previous.text === 'string' && !!previous.thought === !!part.thought) previous.text += part.text;
    else result.parts.push(structuredClone(part));
  }
  if (candidate.finishReason !== undefined) {
    if (!['STOP', 'MAX_TOKENS', 'SAFETY'].includes(candidate.finishReason)) throw new DiagnosticFailure('protocol');
    details.finishReason = candidate.finishReason;
  }
  const usage = safeUsage(value.usageMetadata);
  if (usage) details.usage = usage;
}

function streamFailure(event, model = {}) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) throw new DiagnosticFailure('protocol');
  if (!event.error && !['error', 'response.failed'].includes(event.type) && !event.response?.error) return;
  const status = errorStatus(event) ?? errorStatus(event.error) ?? httpStatus(event.error?.code)
    ?? errorStatus(event.response?.error) ?? httpStatus(event.response?.error?.code);
  const errorPayload = event.error ?? event.response?.error ?? event;
  const providerError = extractProviderErrorDetail(status, typeof errorPayload === 'string' ? errorPayload : { error: errorPayload }, model);
  throw new DiagnosticFailure(status === undefined ? 'protocol' : statusCategory(status), status,
    providerError.message || providerError.code || providerError.type ? providerError : null);
}

// Translators intentionally hold tool calls until terminal completion. Track
// output order separately so that text sent after a call cannot masquerade as
// the preamble. This only records order/visibility; protocol.cjs still owns all
// parsing, completed-call validation, reconciliation and response translation.
function preambleOrder(mode) {
  let step = 0;
  let chatSawCall = false;
  let chatPreamble = false;
  const ids = new Map();
  const indexes = new Map();
  const records = new Set();
  function item(data, value = {}) {
    const id = value.id || data.item_id;
    const index = Number.isInteger(data.output_index) ? data.output_index : undefined;
    let record = (id ? ids.get(id) : undefined) ?? (index === undefined ? undefined : indexes.get(index));
    if (!record) { record = {}; records.add(record); }
    if (id) ids.set(id, record);
    if (index !== undefined) { indexes.set(index, record); record.index = index; }
    return record;
  }
  function text(record, value) {
    if (typeof value === 'string' && value.trim() && record.textAt === undefined) record.textAt = step;
  }
  function call(record) {
    if (record.callAt === undefined) record.callAt = step;
  }
  function snapshot(data, value) {
    const record = item(data, value);
    if (value.type === 'function_call') call(record);
    if (value.type === 'message') for (const part of value.content || []) {
      if (part.type === 'output_text') text(record, part.text);
      if (part.type === 'refusal') text(record, part.refusal);
    }
  }
  return {
    accept(data) {
      step++;
      if (mode === 'anthropic') {
        if (data.type === 'content_block_start') {
          const block = data.content_block;
          if (block?.type === 'text' && !chatSawCall && typeof block.text === 'string' && block.text.trim()) chatPreamble = true;
          if (block?.type === 'tool_use') chatSawCall = true;
          return;
        }
        if (data.type === 'content_block_delta') {
          const delta = data.delta;
          if (!chatSawCall && delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text.trim()) chatPreamble = true;
          if (delta?.type === 'input_json_delta') chatSawCall = true;
        }
        return;
      }
      if (mode !== 'responses') {
        const delta = data.choices?.[0]?.delta;
        if (!delta) return;
        if (!chatSawCall && [delta.content, delta.refusal].some(value => typeof value === 'string' && value.trim())) chatPreamble = true;
        if (delta.tool_calls?.length) chatSawCall = true;
        return;
      }
      if (['response.output_item.added', 'response.output_item.done'].includes(data.type) && data.item) snapshot(data, data.item);
      else if (['response.function_call_arguments.delta', 'response.function_call_arguments.done'].includes(data.type)) call(item(data));
      else if (['response.output_text.delta', 'response.output_text.done', 'response.refusal.delta', 'response.refusal.done'].includes(data.type)) {
        const target = data.item_id || Number.isInteger(data.output_index) ? data : { ...data, output_index: 0 };
        text(item(target), data.delta ?? data.text ?? data.refusal);
      } else if (['response.completed', 'response.incomplete'].includes(data.type)) {
        for (const [output_index, value] of (data.response?.output || []).entries()) snapshot({ output_index }, value);
      }
    },
    hasPreamble() {
      if (mode !== 'responses') return chatPreamble;
      const calls = [...records].filter(record => record.callAt !== undefined);
      return calls.length > 0 && [...records].some(record => record.textAt !== undefined && calls.every(tool => {
        if (record === tool) return false;
        if (record.index !== undefined && tool.index !== undefined) return record.index < tool.index;
        return record.textAt < tool.callAt;
      }));
    },
  };
}

async function* limitedStream(response) {
  let length = 0;
  for await (const chunk of response) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += bytes.length;
    if (length > MAX_RESPONSE_BYTES) throw new DiagnosticFailure('protocol');
    yield bytes;
  }
}

async function consume(response, names, mode, details, model = {}) {
  const result = { parts: [] };
  const type = String(response.headers?.['content-type'] || '').toLowerCase();
  if (type.includes('text/event-stream')) {
    details.format = 'sse';
    const translator = mode === 'anthropic' ? new AnthropicStreamTranslator(names) : new StreamTranslator(mode, names);
    const order = preambleOrder(mode);
    for await (const event of parseSSE(limitedStream(response))) {
      streamFailure(event, model);
      const values = translator.accept(event);
      order.accept(event);
      for (const value of values) acceptNative(value, result, details);
    }
    result.preambleBeforeCall = order.hasPreamble();
    // A preamble, a tool delta, or [DONE] without the protocol's terminal event
    // is not a successful test. Preserve the local 0.1.8 translator behavior.
    translator.end();
  } else {
    details.format = 'json';
    const data = JSON.parse((await readLimited(response, MAX_RESPONSE_BYTES)).toString('utf8'));
    streamFailure(data, model);
    const value = mode === 'anthropic' ? fromAnthropicResponse(data, names)
      : mode === 'responses' ? fromResponsesResponse(data, names) : fromChatResponse(data, names);
    acceptNative(value, result, details);
  }
  return result;
}

function assertComplete(details) {
  if (details.finishReason === 'MAX_TOKENS') throw new DiagnosticFailure('incomplete');
  if (details.finishReason === 'SAFETY') throw new DiagnosticFailure('safety');
  if (details.finishReason !== 'STOP') throw new DiagnosticFailure('protocol');
}

function visibleText(parts) {
  return parts.filter(part => !part.thought && typeof part.text === 'string').map(part => part.text).join('').trim();
}

function validateText(result, details, expected, category) {
  assertComplete(details);
  if (result.parts.some(part => part.functionCall) || visibleText(result.parts) !== expected) throw new DiagnosticFailure(category);
}

function validateTool(result, details, requirePreamble) {
  assertComplete(details);
  const calls = result.parts.filter(part => part.functionCall).map(part => part.functionCall);
  const call = calls[0];
  if (calls.length !== 1 || call.name !== ECHO_NAME || !call.args || typeof call.args !== 'object' || Array.isArray(call.args)
      || Object.keys(call.args).length !== 1 || !Object.hasOwn(call.args, 'value') || call.args.value !== ECHO_VALUE
      || typeof call.id !== 'string' || !call.id.trim() || call.id.length > 512) throw new DiagnosticFailure('tool_mismatch');
  const callIndex = result.parts.findIndex(part => part.functionCall);
  if (requirePreamble && (!visibleText(result.parts.slice(0, callIndex)) || result.preambleBeforeCall === false)) throw new DiagnosticFailure('preamble_missing');
  return call;
}

function textRequest() {
  return {
    contents: [{ role: 'user', parts: [{ text: `Reply with exactly ${TEXT_MARKER}. Do not add any other text or tool calls.` }] }],
    generationConfig: { maxOutputTokens: MAX_OUTPUT_TOKENS },
  };
}

function toolRequest(sequence) {
  return {
    systemInstruction: { parts: [{ text: 'This is a short bridge compatibility diagnostic. The declared tool is a pure numeric echo with no side effects.' }] },
    tools: [{ functionDeclarations: [{
      name: ECHO_NAME,
      description: 'Return the supplied numeric value unchanged. This tool has no access to files, commands, or the network.',
      parameters: { type: 'object', properties: { value: { type: 'number', enum: [ECHO_VALUE] } }, required: ['value'], additionalProperties: false },
    }] }],
    toolConfig: { functionCallingConfig: { mode: sequence ? 'AUTO' : 'ANY', allowedFunctionNames: [ECHO_NAME] } },
    contents: [{ role: 'user', parts: [{ text: sequence
      ? `First write a short visible preamble, then call ${ECHO_NAME} exactly once with {"value":${ECHO_VALUE}}. Wait for its result before answering.`
      : `Call ${ECHO_NAME} exactly once with {"value":${ECHO_VALUE}}. Do not call any other tool.` }] }],
    generationConfig: { maxOutputTokens: MAX_OUTPUT_TOKENS },
  };
}

// Deliberately not an extensible tool dispatcher: the only local operation is a
// validated numeric identity function. Provider-selected commands are never run.
function echo(value) {
  return value;
}

function followupRequest(first, result, call) {
  return {
    ...first,
    toolConfig: { functionCallingConfig: { mode: 'NONE' } },
    contents: [
      ...first.contents,
      { role: 'model', parts: result.parts },
      { role: 'user', parts: [
        { functionResponse: { name: ECHO_NAME, id: call.id, response: { value: echo(call.args.value) } } },
        { text: `Using the echo result, reply with exactly ${ECHO_VALUE}. Do not add any other text or tool calls.` },
      ] },
    ],
  };
}

function reportCheck(name, ok, started, details, failure) {
  const providerError = failure?.providerError;
  const detail = providerError && (providerError.formatted || providerError.message)
    ? String(providerError.formatted || providerError.message).slice(0, 1700)
    : undefined;
  return {
    name, ok, durationMs: Math.max(0, Math.round(performance.now() - started)),
    ...(details.status === undefined ? {} : { status: details.status }),
    ...(details.format ? { format: details.format } : {}),
    ...(details.finishReason ? { finishReason: details.finishReason } : {}),
    ...(details.usage ? { usage: details.usage } : {}),
    ...(failure ? { category: failure.category } : {}),
    ...(detail ? { detail } : {}),
    ...(providerError ? { providerError } : {}),
    message: failure ? MESSAGES[failure.category] : SUCCESSES[name],
  };
}

/**
 * Run only on explicit user action: real provider requests can incur usage cost.
 * requestModel has providerRequest(model, nativeBody, stream, signal)'s shape
 * and returns { response: IncomingMessage, names: Map }. Both JSON and SSE are
 * accepted on the same configured API mode; stream=true is always requested.
 *
 * text/tools each make one request. sequence makes a standalone text request,
 * then a two-turn preamble + echo call / echo result + answer exchange (3 total).
 * Stop at the first failure, with no retries, protocol fallback, or automatic
 * changes to the saved route or optional client compatibility flags (OpenCode User-Agent, client-state normalization). The whole run, including streaming, has one <=90-second deadline.
 */
async function runDiagnostics(model, options = {}) {
  const started = performance.now();
  const kind = options?.kind ?? 'text';
  // Resolve the default only when making a request, not at module import time:
  // the router may itself load diagnostics during desktop/runtime integration.
  const requestModel = options?.requestModel === undefined
    ? (...args) => require('./router.cjs').providerRequest(...args) : options.requestModel;
  if (!['text', 'tools', 'sequence'].includes(kind) || !model || typeof model !== 'object' || Array.isArray(model)
      || typeof model.model !== 'string' || !model.model.trim() || ![undefined, 'chat', 'responses', 'anthropic'].includes(model.apiMode)
      || typeof requestModel !== 'function') {
    const failure = new DiagnosticFailure('invalid_input');
    return { ok: false, checks: [reportCheck('input', false, started, {}, failure)], summary: MESSAGES.invalid_input };
  }

  const budget = Number.isFinite(model.timeoutMs) && model.timeoutMs > 0 ? Math.min(MAX_DURATION_MS, model.timeoutMs) : MAX_DURATION_MS;
  const deadline = started + budget;
  const controller = new AbortController();
  const checks = [];
  let activeResponse;
  let calls = 0;
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      destroy(activeResponse);
      reject(new DiagnosticFailure('timeout'));
    }, Math.max(0, deadline - performance.now()));
  });

  async function check(name, native, validate) {
    const checkStarted = performance.now();
    const details = {};
    let phase = 'request';
    try {
      if (controller.signal.aborted || performance.now() >= deadline) throw new DiagnosticFailure('timeout');
      if (calls >= MAX_REQUESTS) throw new DiagnosticFailure('request_limit');
      calls++;
      // Only reduce the timeout/output budget. Credentials, route, headers,
      // protocol, reasoning and sampling settings stay exactly as configured.
      const resolved = { ...model, timeoutMs: Math.max(1, Math.ceil(deadline - performance.now())) };
      native.generationConfig.maxOutputTokens = Number.isFinite(model.maxOutputTokens) && model.maxOutputTokens > 0
        ? Math.min(MAX_OUTPUT_TOKENS, model.maxOutputTokens) : MAX_OUTPUT_TOKENS;
      const work = (async () => {
        let response;
        try {
          const requested = await requestModel(resolved, native, true, controller.signal);
          response = requested?.response;
          if (controller.signal.aborted) throw new DiagnosticFailure('timeout');
          activeResponse = response;
          const status = httpStatus(response?.statusCode);
          if (status === undefined) throw new DiagnosticFailure('protocol');
          details.status = status;
          if (status < 200 || status >= 300) {
            const errorBody = await readErrorBody(response);
            const relayDetail = typeof requested?.getUpstreamErrorDetail === 'function' ? requested.getUpstreamErrorDetail() : null;
            const parsedDetail = extractProviderErrorDetail(status, errorBody, model);
            const providerError = relayDetail && relayDetail.status === status && (relayDetail.message || relayDetail.code || relayDetail.type)
              ? relayDetail
              : parsedDetail;
            const location = detectLocationRestriction(status, errorBody);
            throw new DiagnosticFailure(location ? 'location' : statusCategory(status), status,
              providerError.message || providerError.code || providerError.type ? providerError : null);
          }
          phase = 'protocol';
          if (!(requested.names instanceof Map)) throw new DiagnosticFailure('protocol');
          const result = await consume(response, requested.names, model.apiMode, details, model);
          if (controller.signal.aborted || performance.now() >= deadline) throw new DiagnosticFailure('timeout');
          return result;
        } finally {
          destroy(response);
          if (activeResponse === response) activeResponse = undefined;
        }
      })();
      const result = await Promise.race([work, expired]);
      validate(result, details);
      if (controller.signal.aborted || performance.now() >= deadline) throw new DiagnosticFailure('timeout');
      checks.push(reportCheck(name, true, checkStarted, details));
      return result;
    } catch (error) {
      const failure = classify(error, phase, controller.signal.aborted, model);
      if (failure.status !== undefined) details.status = failure.status;
      checks.push(reportCheck(name, false, checkStarted, details, failure));
      return null;
    }
  }

  try {
    if (kind === 'text' || kind === 'sequence') {
      if (!await check('text', textRequest(), (result, details) => validateText(result, details, TEXT_MARKER, 'text_mismatch'))) {
        return { ok: false, checks, summary: checks.at(-1).message };
      }
    }
    if (kind === 'tools' || kind === 'sequence') {
      const first = toolRequest(kind === 'sequence');
      let call;
      const result = await check('tools', first, (value, details) => { call = validateTool(value, details, kind === 'sequence'); });
      if (!result) return { ok: false, checks, summary: checks.at(-1).message };
      if (kind === 'sequence' && !await check('sequence', followupRequest(first, result, call), (value, details) => validateText(value, details, String(ECHO_VALUE), 'answer_mismatch'))) {
        return { ok: false, checks, summary: checks.at(-1).message };
      }
    }
    return { ok: true, checks, summary: SUMMARIES[kind] };
  } finally {
    clearTimeout(timer);
    destroy(activeResponse);
  }
}

module.exports = { runDiagnostics };
