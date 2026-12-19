'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { pipeline } = require('node:stream/promises');
const { ConfigStore, CONFIG_DIR, OPENCODE_USER_AGENT, atomicWrite, endpoint, normalizeBaseUrl } = require('./config.cjs');
const { createCredentialStorage } = require('./credentials.cjs');
const { request, readLimited, parseSSE, decodeStream } = require('./transport.cjs');
const { ResponsesAccumulator } = require('./relay.cjs');
const { compressResponsesInput } = require('./turn-guard.cjs');
const { responsesSessionKey } = require('./session-key.cjs');

const STATE_NAME = 'responses-adapter.json';
const CACHE_PAUSE_MESSAGE = 'The provider paused GPT models because the recent prompt-cache hit rate is below its limit. Wait for the pause window, check provider usage, or contact provider support.';
const CACHE_PAUSE_COOLDOWN_MS = 15 * 60 * 1000;
const runtimeFile = directory => path.join(directory, 'responses-adapter-runtime.json');
const adapterUrl = state => `http://127.0.0.1:${state.port}/${state.token}/v1`;

function reply(res, status, value) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

// A gateway may echo the request or an API key in an error. Keep only a fixed
// category, never arbitrary provider strings or the rejected input.
async function failureCategory(response) {
  try {
    const bytes = await readLimited(response, 64 * 1024);
    const text = bytes.toString('utf8');
    let data;
    try { data = JSON.parse(text); } catch { /* Some gateways return plain text. */ }
    const error = data?.error ?? data;
    const message = error && typeof error === 'object'
      ? [error.code, error.type, error.param, error.message].join(' ') : text;
    if (error?.code === 'session_turn_limit_exceeded' || /\bsession_turn_limit_exceeded\b/i.test(message)) return 'session_turn_limit';
    if (/low[_ -]?cache|cache.{0,32}(?:hit|rate|paused|disabled|blocked)|缓存命中/i.test(message)) return 'cache';
    if (/context[_ -](?:length|window)|too many tokens|maximum.*tokens|input.{0,30}too long|exceeds.{0,30}token|上下文/i.test(message)) return 'context_length';
    if (/request.{0,40}(?:large|size|limit)|body.{0,40}(?:large|limit)|payload too large|content length/i.test(message)) return 'request_size';
    if (/tool[_ -]?call|function[_ -]?call|call_id|tool output/i.test(message)) return 'tool_history';
    if (/image|media|base64/i.test(message)) return 'media';
    if (/quota|insufficient|balance|credit|rate_limit/i.test(message)) return 'quota';
    if (/max_output_tokens|reasoning|unsupported[_ -]parameter/i.test(message)) return 'parameter';
    if (/model_not_found|model.{0,24}(?:unavailable|not supported)/i.test(message)) return 'model';
    if (/unauthorized|authentication|invalid_api_key/i.test(message)) return 'authentication';
    if (/invalid_json|malformed|parse error/i.test(message)) return 'format';
  } catch { response.destroy(); }
  return 'unknown';
}

// Some coding gateways accept only streamed Responses requests. Keep the
// original API format for the native bridge, including its non-streaming
// context-compaction requests, while requesting a stream from the gateway.
async function startResponsesAdapter({ state, loadCredentials, onStatus = () => {} }) {
  const upstream = normalizeBaseUrl(state.upstreamBaseUrl);
  const counters = { requests: 0, streamed: 0, buffered: 0, failures: 0 };
  let cachePause = { hash: '', until: 0 };
  let address;
  const server = http.createServer(async (req, res) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), state.timeoutMs || 180000);
    timer.unref?.();
    res.on('close', () => { if (!res.writableEnded) controller.abort(); });
    try {
      const prefix = `/${state.token}/v1`;
      if (req.headers.origin || req.headers['sec-fetch-site'] || req.headers.host !== address || !req.url?.startsWith(prefix + '/')) {
        reply(res, 403, { error: { message: 'Adapter access denied.' } }); return;
      }
      const route = req.url.slice(prefix.length);
      if (req.method === 'GET' && route === '/status') {
        reply(res, 200, { adapter: 'responses-stream', profileId: state.profileId, pid: process.pid, ...counters }); return;
      }
      if (!(req.method === 'POST' && route === '/responses') && !(req.method === 'GET' && route === '/models')) {
        reply(res, 404, { error: { message: 'Unknown adapter route.' } }); return;
      }
      const credentials = loadCredentials();
      const customAuthorization = Object.entries(credentials.headers || {}).find(([name]) => name.toLowerCase() === 'authorization');
      const expected = customAuthorization?.[1] || (credentials.apiKey ? `Bearer ${credentials.apiKey}` : '');
      if (expected && req.headers.authorization !== expected) {
        reply(res, 401, { error: { message: 'Adapter authentication failed.' } }); return;
      }
      const credentialValue = customAuthorization?.[1] || (credentials.apiKey ? `Bearer ${credentials.apiKey}` : '');
      const credentialHash = credentialValue
        ? crypto.createHash('sha256').update(credentialValue).digest('hex').slice(0, 16) : '';
      let stream = false;
      let bytes;
      if (req.method === 'POST') {
        const data = JSON.parse((await readLimited(req, 32 * 1024 * 1024)).toString('utf8'));
        stream = data.stream === true;
        counters.requests++;
        counters[stream ? 'streamed' : 'buffered']++;
        if (credentialHash && cachePause.hash === credentialHash && cachePause.until > Date.now()) {
          counters.cacheBlocked = (counters.cacheBlocked || 0) + 1;
          reply(res, 429, { error: { code: 'cache_paused', message: CACHE_PAUSE_MESSAGE } }); return;
        }
        if (!data.prompt_cache_key) {
          const sessionKey = responsesSessionKey(data);
          if (sessionKey) data.prompt_cache_key = sessionKey;
        }
        const input = compressResponsesInput(data.input, upstream);
        if (input !== data.input) {
          counters.guarded = (counters.guarded || 0) + 1;
          data.input = input;
        }
        bytes = Buffer.from(JSON.stringify({ ...data, stream: true, store: false }));
      }
      const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
      if (credentials.apiKey) headers.authorization = `Bearer ${credentials.apiKey}`;
      for (const [name, value] of Object.entries(credentials.headers || {})) {
        if (name.toLowerCase() === 'user-agent' && value !== OPENCODE_USER_AGENT) continue;
        headers[name.toLowerCase()] = value;
      }
      if (bytes) headers['content-length'] = String(bytes.length);
      let response = await request(endpoint(upstream, route.slice(1)), {
        method: req.method, body: bytes, headers, signal: controller.signal, timeoutMs: state.timeoutMs,
      });
      if (response.statusCode < 200 || response.statusCode >= 300) {
        counters.failures++;
        const category = await failureCategory(response);
        if (category === 'cache') {
          counters.cachePauses = (counters.cachePauses || 0) + 1;
          if (credentialHash) cachePause = { hash: credentialHash, until: Date.now() + CACHE_PAUSE_COOLDOWN_MS };
        }
        counters.lastFailure = { status: response.statusCode, category,
          requestBytes: bytes?.length || 0, at: new Date().toISOString() };
        if (category === 'cache') {
          reply(res, 429, { error: { code: 'cache_paused', message: CACHE_PAUSE_MESSAGE } }); return;
        }
        reply(res, response.statusCode >= 400 ? response.statusCode : 502, { error: { message: `Coding gateway returned HTTP ${response.statusCode}.` } }); return;
      }
      response = decodeStream(response);
      const type = String(response.headers['content-type'] || 'application/json');
      const isSSE = type.split(';', 1)[0].trim().toLowerCase() === 'text/event-stream';
      // The transport's idle timeout remains active while the gateway streams.
      if (isSSE) clearTimeout(timer);
      if (req.method === 'GET' || stream || !isSSE) {
        res.writeHead(response.statusCode, { 'content-type': type, 'cache-control': 'no-store' });
        await pipeline(response, res, { signal: controller.signal });
      } else {
        const accumulator = new ResponsesAccumulator();
        for await (const event of parseSSE(response)) accumulator.accept(event);
        reply(res, response.statusCode, accumulator.finish());
      }
    } catch {
      counters.failures++;
      reply(res, controller.signal.aborted ? 504 : 502, { error: { message: controller.signal.aborted ? 'Coding gateway request canceled or timed out.' : 'Coding gateway request failed.' } });
    } finally { clearTimeout(timer); try { onStatus({ ...counters }); } catch { /* Diagnostics never interrupt requests. */ } }
  });
  server.requestTimeout = 600000;
  server.on('clientError', (_error, socket) => socket.destroy());
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(state.port || 0, '127.0.0.1', resolve); });
  address = `127.0.0.1:${server.address().port}`;
  return { url: `http://${address}/${state.token}/v1`, port: server.address().port,
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }) };
}

async function ensureResponsesAdapter(directory = CONFIG_DIR) {
  const statePath = path.join(directory, STATE_NAME);
  if (!fs.existsSync(statePath)) return null;
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const healthy = async () => {
    try {
      const data = await fetch(adapterUrl(state) + '/status', { signal: AbortSignal.timeout(750) }).then(r => r.json());
      return data.adapter === 'responses-stream' && data.profileId === state.profileId;
    } catch { return false; }
  };
  if (state.port && await healthy()) return state;
  // Materialize only the independently written runtime, so a portable manager
  // can close without deleting files needed by its detached helper.
  const runtimeDir = path.join(directory, 'responses-adapter-runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });
  for (const name of ['turn-guard.cjs', 'session-key.cjs', 'config.cjs', 'credentials.cjs', 'transport.cjs', 'system-proxy.cjs', 'system-prompt.cjs', 'upstream-proxy.cjs', 'dns-router.cjs', 'relay.cjs', 'responses-adapter.cjs']) {
    fs.copyFileSync(path.join(__dirname, name), path.join(runtimeDir, name));
  }
  const child = spawn(process.execPath, [path.join(runtimeDir, 'responses-adapter.cjs'), directory], {
    detached: true, windowsHide: true, stdio: 'ignore', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  child.on('error', () => {});
  child.unref();
  for (let attempt = 0; attempt < 50; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    if (fs.existsSync(runtimeFile(directory))) {
      const status = JSON.parse(fs.readFileSync(runtimeFile(directory), 'utf8'));
      if (status.pid === child.pid && status.port) {
        state.port = status.port;
        if (await healthy()) { atomicWrite(statePath, JSON.stringify(state, null, 2)); return state; }
      }
    }
  }
  throw new Error('The Responses compatibility adapter could not start.');
}

async function enableResponsesAdapter(profileId, directory = CONFIG_DIR) {
  const store = new ConfigStore(createCredentialStorage(), directory);
  let profile = store.list().find(p => p.id === profileId);
  if (!profile) throw new Error('Provider profile was not found.');
  const statePath = path.join(directory, STATE_NAME);
  let state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : null;
  if (state && state.profileId !== profileId) throw new Error('A different provider already uses this adapter.');
  if (!state) {
    state = { profileId, upstreamBaseUrl: profile.baseUrl, token: crypto.randomBytes(32).toString('hex'), timeoutMs: profile.timeoutMs };
    atomicWrite(statePath, JSON.stringify(state, null, 2));
  }
  state = await ensureResponsesAdapter(directory);
  profile = store.list().find(p => p.id === profileId);
  store.save({ ...profile, apiMode: 'responses', baseUrl: adapterUrl(state) });
  return { profile: profile.name, upstreamBaseUrl: state.upstreamBaseUrl, ready: true };
}

function installAdapterStartup(directory = CONFIG_DIR) {
  if (process.platform !== 'win32') throw new Error('Automatic adapter startup is supported on Windows only.');
  if (!fs.existsSync(path.join(directory, STATE_NAME))) throw new Error('Configure the adapter before enabling startup.');
  const launcher = path.join(directory, 'start-responses-adapter.vbs');
  const command = `"${process.execPath}" "${path.join(directory, 'responses-adapter-runtime', 'responses-adapter.cjs')}" "${directory}"`;
  atomicWrite(launcher, 'CreateObject("WScript.Shell").Run "' + command.replaceAll('"', '""') + '", 0, False\r\n');
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  execFileSync(path.join(system, 'reg.exe'), ['ADD', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
    '/v', 'AntigravityOpenAIResponsesAdapter', '/t', 'REG_SZ', '/d', `"${path.join(system, 'wscript.exe')}" "${launcher}"`, '/f'], { windowsHide: true, stdio: 'pipe' });
}

async function disableResponsesAdapter(directory = CONFIG_DIR) {
  const statePath = path.join(directory, STATE_NAME);
  if (!fs.existsSync(statePath)) return;
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const store = new ConfigStore(createCredentialStorage(), directory);
  const profile = store.list().find(p => p.id === state.profileId);
  if (profile?.baseUrl === adapterUrl(state)) store.save({ ...profile, baseUrl: state.upstreamBaseUrl });
  if (process.platform === 'win32') {
    try {
      execFileSync('reg.exe', ['DELETE', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', 'AntigravityOpenAIResponsesAdapter', '/f'], { windowsHide: true, stdio: 'pipe' });
    } catch { /* A manual adapter may have no startup entry. */ }
  }
  fs.unlinkSync(statePath);
  // Stop only an adapter that proves its identity on the saved tokenized URL.
  try {
    const status = await fetch(adapterUrl(state) + '/status', { signal: AbortSignal.timeout(1000) }).then(r => r.json());
    if (status.adapter === 'responses-stream' && status.profileId === state.profileId && Number.isInteger(status.pid)) process.kill(status.pid);
  } catch { /* The profile is restored even when its helper is already closed. */ }
}

if (require.main === module) {
  const directory = process.argv[2] || CONFIG_DIR;
  const state = JSON.parse(fs.readFileSync(path.join(directory, STATE_NAME), 'utf8'));
  const store = new ConfigStore(createCredentialStorage(), directory);
  let source;
  let secrets;
  startResponsesAdapter({ state, loadCredentials: () => {
    const profile = store.read().profiles.find(p => p.id === state.profileId);
    if (!profile) throw new Error('Provider profile was removed.');
    if (source !== profile.credentials) { secrets = store.unseal(profile); source = profile.credentials; }
    return secrets;
  }, onStatus: counters => atomicWrite(runtimeFile(directory), JSON.stringify({ pid: process.pid, port: state.port, ...counters })) }).then(adapter => {
    state.port = adapter.port;
    atomicWrite(runtimeFile(directory), JSON.stringify({ pid: process.pid, port: adapter.port, requests: 0, failures: 0 }));
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { adapter.close().finally(() => process.exit()); });
  }).catch(() => process.exit(1));
}

module.exports = { startResponsesAdapter, ensureResponsesAdapter, enableResponsesAdapter, installAdapterStartup, disableResponsesAdapter };
