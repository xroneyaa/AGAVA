'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const { once } = require('node:events');
const {
  isGoogleGenerationRequest, isGoogleGenerationRoute, startRouter,
} = require('../src/core/router.cjs');
const { normalizeGoogleSystemPromptSettings } = require('../src/core/system-prompt.cjs');

function googleBody(model = 'gemini-2.5-pro') {
  return {
    model,
    request: {
      systemInstruction: { role: 'system', parts: [{ text: 'Old prompt' }] },
      contents: [{ role: 'user', parts: [{ text: 'Hello' }] }],
    },
  };
}

test('Google generation path matcher supports slash and colon endpoints in cloud and genai lanes', () => {
  for (const route of [
    '/v1internal:generateContent', '/v1internal:streamGenerateContent?alt=sse',
    '/v1beta/models/gemini-2.5-pro:generateContent', '/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
    '/models/gemini-2.5-pro:generateContent', '/v1internal/generateContent',
  ]) {
    assert.equal(isGoogleGenerationRequest('POST', route), true, route);
    assert.equal(isGoogleGenerationRoute(route), true, route);
  }
  for (const route of ['/v1internal:fetchAvailableModels', '/v1internal:loadCodeAssist', '/v1beta/models/gemini-2.5-pro', '/v1beta/models/gemini-2.5-pro:countTokens']) {
    assert.equal(isGoogleGenerationRequest('POST', route), false, route);
    assert.equal(isGoogleGenerationRoute(route), false, route);
  }
  assert.equal(isGoogleGenerationRequest('GET', '/v1internal:generateContent'), false);
});

test('Google passthrough uses the global custom proxy with priority over system proxy env, even when bypass mode changes at runtime', async t => {
  let proxyHits = 0;
  let directHits = 0;
  let lastRequest = null;
  const pkg = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-bypass-router-'));
  t.after(() => fs.rmSync(pkg, { recursive: true, force: true }));
  const proxy = http.createServer(async (req, res) => {
    proxyHits++;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    lastRequest = { method: req.method, url: req.url, body: Buffer.concat(chunks).toString('utf8') };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"proxied":true}');
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => new Promise(resolve => { proxy.close(resolve); proxy.closeAllConnections(); }));

  let cloudHits = 0;
  const cloud = http.createServer((req, res) => {
    directHits++;
    cloudHits++;
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"direct":true}');
  });
  cloud.listen(0, '127.0.0.1');
  await once(cloud, 'listening');
  t.after(() => new Promise(resolve => { cloud.close(resolve); cloud.closeAllConnections(); }));

  const origin = `http://127.0.0.1:${cloud.address().port}`;
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  let bypass = { proxyEnabled: true, proxyMode: 'custom', proxyUrl, injectChildProxyEnv: true, strictProxyNoFallback: true };
  const env = { HTTPS_PROXY: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1' };
  const router = await startRouter({
    loadModels: () => [], cloudOrigin: origin, genaiOrigin: origin,
    bypassConfig: () => bypass,
    environment: env,
  });
  t.after(router.close);

  const body = JSON.stringify(googleBody());
  const cloudResponse = await fetch(`${router.cloudUrl}/v1internal:streamGenerateContent?alt=sse`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body,
  });
  assert.equal(cloudResponse.status, 200);
  assert.deepEqual(await cloudResponse.json(), { proxied: true });
  assert.equal(proxyHits, 1);
  assert.equal(directHits, 0);
  assert.equal(lastRequest.method, 'POST');
  assert.equal(new URL(lastRequest.url).hostname, '127.0.0.1');
  assert.match(new URL(lastRequest.url).pathname, /\/v1internal:streamGenerateContent$/);
  assert.equal(JSON.parse(lastRequest.body).model, 'gemini-2.5-pro');

  // Official Gemini REST colon path through the genai lane is routed and rewritten as well.
  const genaiResponse = await fetch(`${router.genaiUrl}/v1beta/models/gemini-2.5-pro:generateContent`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(googleBody()),
  });
  assert.equal(genaiResponse.status, 200);
  assert.equal(proxyHits, 2);
  assert.equal(directHits, 0);

  // Disabling dedicated proxy returns to direct routing when no system/env proxy is set.
  bypass = { proxyEnabled: false, proxyMode: 'custom', proxyUrl: '', injectChildProxyEnv: false, strictProxyNoFallback: false };
  env.HTTPS_PROXY = '';
  env.HTTP_PROXY = '';
  const direct = await fetch(`${router.cloudUrl}/v1internal:generateContent`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(googleBody()),
  });
  assert.equal(direct.status, 200);
  assert.equal(directHits, 1);
  assert.equal(cloudHits, 1);
  assert.equal(proxyHits, 2);
});

test('strictProxyNoFallback never falls back to direct for metadata or generation when the custom proxy is unavailable', async t => {
  let directHits = 0;
  const direct = http.createServer((req, res) => {
    directHits++;
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"direct":true}');
  });
  direct.listen(0, '127.0.0.1');
  await once(direct, 'listening');
  t.after(() => new Promise(resolve => { direct.close(resolve); direct.closeAllConnections(); }));

  const temporary = net.createServer();
  temporary.listen(0, '127.0.0.1');
  await once(temporary, 'listening');
  const closedPort = temporary.address().port;
  await new Promise(resolve => temporary.close(resolve));

  const origin = `http://127.0.0.1:${direct.address().port}`;
  const router = await startRouter({
    loadModels: () => [], cloudOrigin: origin, genaiOrigin: origin,
    bypass: { proxyEnabled: true, proxyMode: 'custom', proxyUrl: `http://127.0.0.1:${closedPort}`,
      injectChildProxyEnv: true, strictProxyNoFallback: true },
  });
  t.after(router.close);

  for (const request of [
    { path: `${router.cloudUrl}/v1internal:loadCodeAssist`, body: '{}' },
    { path: `${router.cloudUrl}/v1internal:generateContent`, body: JSON.stringify(googleBody()) },
  ]) {
    const response = await fetch(request.path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: request.body });
    assert.equal(response.status, 502);
    const payload = await response.json();
    assert.equal(payload.error.code, 'EPROXYUNAVAILABLE');
    assert.match(payload.error.message, /Dedicated proxy is unavailable/);
    assert.doesNotMatch(JSON.stringify(payload), new RegExp(String(closedPort)));
  }
  assert.equal(directHits, 0);

  // With strict fallback disabled, metadata still falls back to direct as before (legacy behaviour).
  const lenient = await startRouter({
    loadModels: () => [], cloudOrigin: origin, genaiOrigin: origin,
    bypass: { proxyEnabled: true, proxyMode: 'custom', proxyUrl: `http://127.0.0.1:${closedPort}`,
      injectChildProxyEnv: true, strictProxyNoFallback: false },
  });
  t.after(lenient.close);
  const metadata = await fetch(`${lenient.cloudUrl}/v1internal:loadCodeAssist`, { method: 'POST', body: '{}' });
  assert.equal(metadata.status, 200);
  assert.deepEqual(await metadata.json(), { direct: true });
  assert.equal(directHits, 1);
});

test('Google passthrough rewrites colon-style genai endpoints via googlePromptConfig', async t => {
  const received = [];
  const google = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push({ url: req.url, body: Buffer.concat(chunks).toString('utf8') });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  google.listen(0, '127.0.0.1');
  await once(google, 'listening');
  t.after(() => new Promise(resolve => { google.close(resolve); google.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${google.address().port}`;
  const promptConfig = { enabled: true, mode: 'replace', preset: 'opencode', preserveIdeBase: true };
  const router = await startRouter({
    loadModels: () => [], cloudOrigin: origin, genaiOrigin: origin,
    googlePromptConfig: () => promptConfig,
    bypass: { proxyEnabled: false, proxyMode: 'custom', proxyUrl: '', injectChildProxyEnv: false, strictProxyNoFallback: false },
  });
  t.after(router.close);
  const response = await fetch(`${router.genaiUrl}/v1beta/models/gemini-2.5-pro:generateContent`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(googleBody()),
  });
  assert.equal(response.status, 200);
  assert.equal(received.length, 1);
  assert.match(received[0].url, /:generateContent$/);
  assert.match(JSON.parse(received[0].body).request.systemInstruction.parts[0].text, /OpenCode style/);
});

test('socks5 global proxy carries Google passthrough traffic in strict mode', async t => {
  // Minimal SOCKS5 server: handshake and connect to the requested target, then tunnel bytes.
  const proxy = net.createServer(socket => {
    let stage = 'greeting';
    let buffer = Buffer.alloc(0);
    const onData = chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === 'greeting') {
        if (buffer.length < 2) return;
        buffer = buffer.subarray(2 + buffer[1]);
        stage = 'connect';
        socket.write(Buffer.from([0x05, 0x00]));
      }
      if (stage === 'connect') {
        if (buffer.length < 10) return;
        const atyp = buffer[3];
        if (atyp !== 1) { socket.destroy(); return; }
        const port = buffer.readUInt16BE(8);
        const host = `${buffer[4]}.${buffer[5]}.${buffer[6]}.${buffer[7]}`;
        const rest = buffer.subarray(10);
        socket.removeListener('data', onData);
        const upstream = net.createConnection({ host, port });
        upstream.once('connect', () => {
          socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          if (rest.length) upstream.write(rest);
          socket.pipe(upstream);
          upstream.pipe(socket);
        });
        upstream.once('error', () => socket.destroy());
        socket.once('close', () => upstream.destroy());
      }
    };
    socket.on('data', onData);
    socket.on('error', () => {});
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => new Promise(resolve => proxy.close(resolve)));

  let googleHits = 0;
  const google = http.createServer((req, res) => {
    googleHits++;
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"socks":true}');
  });
  google.listen(0, '127.0.0.1');
  await once(google, 'listening');
  t.after(() => new Promise(resolve => { google.close(resolve); google.closeAllConnections(); }));

  const router = await startRouter({
    loadModels: () => [], cloudOrigin: `http://127.0.0.1:${google.address().port}`, genaiOrigin: `http://127.0.0.1:${google.address().port}`,
    bypass: { proxyEnabled: true, proxyMode: 'custom', proxyUrl: `socks5://127.0.0.1:${proxy.address().port}`,
      injectChildProxyEnv: true, strictProxyNoFallback: true },
  });
  t.after(router.close);
  const response = await fetch(`${router.cloudUrl}/v1internal:loadCodeAssist`, { method: 'POST', body: '{}' });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { socks: true });
  assert.equal(googleHits, 1);
});
