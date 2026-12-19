'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const { once } = require('node:events');
const { RelayManager } = require('../src/core/relay-manager.cjs');

async function fixture(t, handler) {
  const server = http.createServer(async (req, res) => {
    try { req.resume(); await handler(req, res); }
    catch (error) { res.destroy(error); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return `http://127.0.0.1:${server.address().port}/v1`;
}

async function setup(t, handler, extra = {}) {
  const upstream = await fixture(t, handler);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-upstream-log-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const key = 'fixture-sensitive-api-key-123456';
  const profile = { id: 'diagnostic-fixture', enabled: true, baseUrl: upstream, relay: { enabled: true, proxyMode: 'direct', timeoutMs: 2000 } };
  const manager = new RelayManager({ directory, debugLogger: require('../src/core/debug-logger.cjs').createDebugLogger({ directory: path.join(directory, 'debug-logs') }),
    loadProfiles: () => [profile],
    loadCredentials: () => ({ apiKey: key, headers: { 'x-api-key': 'second-sensitive-key-987654' } }), ...extra });
  t.after(() => manager.close());
  const route = await manager.ensure(profile);
  // Use the supported internal HTTP client, not fetch's browser-origin headers.
  const request = () => new Promise((resolve, reject) => {
    const req = http.request(route.baseUrl + '/responses', { method: 'POST', headers: {
      authorization: `Bearer ${key}`, 'x-api-key': 'second-sensitive-key-987654', 'content-type': 'application/json',
    } }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode, text: async () => Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(JSON.stringify({ model: 'fixture-model', input: 'not logged request text', stream: false }));
  });
  return { manager, directory, key, request, log: path.join(directory, 'diagnostics/upstream-errors.jsonl'),
    debugDir: path.join(directory, 'debug-logs') };
}

test('relay logs the real upstream 400 before masking, redacts saved secrets, and preserves safe client diagnostics', async t => {
  let calls = 0;
  const upstreamBody = { error: { code: 'invalid_tool_history', message: 'Original provider reason: call_A has no output. Bearer fixture-sensitive-api-key-123456; second-sensitive-key-987654' } };
  const value = await setup(t, (_req, res) => {
    calls++;
    res.writeHead(400, { 'content-type': 'application/json', 'x-request-id': 'req_fixture_400', 'cf-ray': 'fixture-ray' });
    res.end(JSON.stringify(upstreamBody));
  });
  const response = await value.request();
  assert.equal(response.status, 400);
  const client = await response.text();
  assert.equal(JSON.parse(client).error.code, 'upstream_http');
  assert.doesNotMatch(client + JSON.stringify(value.manager.status()), /call_A|Original provider|fixture-sensitive|req_fixture_400/);
  const raw = fs.readFileSync(value.log, 'utf8');
  assert.equal(raw.trim().split('\n').length, 1);
  const record = JSON.parse(raw);
  assert.equal(record.status, 400);
  assert.equal(record.profileId, 'diagnostic-fixture');
  assert.equal(record.model, 'fixture-model');
  assert.equal(record.route, '/responses');
  assert.equal(record.requestId, 'req_fixture_400');
  assert.equal(record.cfRay, 'fixture-ray');
  assert.equal(record.truncated, false);
  assert.equal(record.readFailed, false);
  const error = JSON.parse(record.body).error;
  assert.equal(error.code, 'invalid_tool_history');
  assert.match(error.message, /Original provider reason: call_A has no output/);
  assert.match(error.message, /Bearer fixtur\.\.\.3456/);
  assert.match(error.message, /second\.\.\.7654/);
  assert.doesNotMatch(raw, /fixture-sensitive-api-key-123456|second-sensitive-key-987654|not logged request text/);
  assert.equal(calls, 1); // No replay or fallback.
  const debugFiles = fs.readdirSync(value.debugDir).filter(name => name.endsWith('.jsonl'));
  const events = debugFiles.flatMap(name => fs.readFileSync(path.join(value.debugDir, name), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)));
  assert.ok(events.some(event => event.event === 'provider_http_error_raw' && event.status === 400));
  const httpErrorEvent = events.find(event => event.event === 'provider_http_error_raw');
  assert.equal(httpErrorEvent.requestBody.input, 'not logged request text');
  assert.match(httpErrorEvent.rawResponse, /Original provider reason: call_A/);
  assert.doesNotMatch(JSON.stringify(events), /fixture-sensitive-api-key-123456|second-sensitive-key-987654/);
  const exchange = JSON.parse(fs.readFileSync(path.join(value.debugDir, 'last-error-exchange.json'), 'utf8'));
  assert.equal(exchange.response.status, 400);
  assert.match(exchange.response.body, /Original provider reason: call_A/);
  assert.doesNotMatch(JSON.stringify(exchange), /fixture-sensitive-api-key-123456|second-sensitive-key-987654/);
});

test('local diagnostics decode compressed provider errors without altering their text', async t => {
  const upstreamBody = '{"error":{"code":"context_length_exceeded","message":"Проверка: контекст превышен"}}';
  const value = await setup(t, (_req, res) => {
    res.writeHead(400, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
    res.end(zlib.gzipSync(upstreamBody));
  });
  const response = await value.request();
  assert.equal(response.status, 400);
  await response.text();
  assert.equal(JSON.parse(fs.readFileSync(value.log, 'utf8')).body, upstreamBody);
});

test('upstream diagnostic bodies and retained files are bounded and rotated', async t => {
  const value = await setup(t, (_req, res) => {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end('x'.repeat(80 * 1024));
  });
  fs.mkdirSync(path.dirname(value.log), { recursive: true });
  fs.writeFileSync(value.log, 'previous-log\n'.repeat(180000));
  const response = await value.request();
  assert.equal(response.status, 500);
  await response.text();
  const record = JSON.parse(fs.readFileSync(value.log, 'utf8'));
  assert.equal(record.truncated, true);
  assert.equal(Buffer.byteLength(record.body), 64 * 1024);
  assert.ok(fs.existsSync(value.log + '.1'));
  assert.ok(fs.statSync(value.log).size < 2 * 1024 * 1024);
});

test('diagnostic storage failure cannot hide the original HTTP status or cause a replay', async t => {
  let calls = 0;
  const value = await setup(t, (_req, res) => { calls++; res.writeHead(422); res.end('original validation error'); });
  fs.writeFileSync(path.join(value.directory, 'diagnostics'), 'not a directory');
  const response = await value.request();
  assert.equal(response.status, 422);
  assert.equal(JSON.parse(await response.text()).error.code, 'upstream_http');
  assert.equal(calls, 1);
});

test('successful provider responses do not create upstream error logs', async t => {
  const value = await setup(t, (_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"status":"completed","output":[]}'); });
  const response = await value.request();
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(fs.existsSync(value.log), false);
});


test('a stalled upstream error body retains its HTTP status and bounded partial diagnostic', { timeout: 5000 }, async t => {
  const value = await setup(t, (_req, res) => {
    res.writeHead(400, { 'content-type': 'text/plain' });
    res.write('partial original provider error');
    // Intentionally never finish the provider body; logger owns a short deadline.
  });
  const response = await value.request();
  assert.equal(response.status, 400);
  await response.text();
  const record = JSON.parse(fs.readFileSync(value.log, 'utf8'));
  assert.equal(record.status, 400);
  assert.equal(record.readFailed, true);
  assert.equal(record.body, 'partial original provider error');
});

test('backslash secrets stay masked in valid JSONL metadata and JSON error bodies', async t => {
  const secret = '\\abc';
  const value = await setup(t, (_req, res) => {
    res.writeHead(400, { 'content-type': 'application/json', 'x-request-id': secret });
    res.end(JSON.stringify({ error: { message: secret } }));
  }, { loadCredentials: () => ({ apiKey: 'fixture-sensitive-api-key-123456', headers: { 'x-api-key': secret } }) });
  // The fixture's ordinary second credential is intentionally replaced here.
  const route = await value.manager.ensure({ id: 'diagnostic-fixture' });
  const result = await new Promise((resolve, reject) => {
    const req = http.request(route.baseUrl + '/responses', { method: 'POST', headers: {
      authorization: 'Bearer fixture-sensitive-api-key-123456', 'x-api-key': secret,
    } }, response => { response.resume(); response.on('end', () => resolve(response.statusCode)); });
    req.on('error', reject); req.end('{"model":"fixture"}');
  });
  assert.equal(result, 400);
  const record = JSON.parse(fs.readFileSync(value.log, 'utf8'));
  assert.equal(record.requestId, '[REDACTED]');
  assert.equal(JSON.parse(record.body).error.message, '[REDACTED]');
});

test('a saved key cut by the diagnostic body limit cannot leak a long key prefix', async t => {
  const secret = 'fixture-sensitive-api-key-123456';
  const prefix = 'x'.repeat(64 * 1024 - 20);
  const value = await setup(t, (_req, res) => {
    res.writeHead(400, { 'content-type': 'text/plain' });
    res.end(prefix + secret + ' original provider reason');
  });
  const response = await value.request();
  assert.equal(response.status, 400);
  await response.text();
  const record = JSON.parse(fs.readFileSync(value.log, 'utf8'));
  assert.equal(record.truncated, true);
  assert.ok(record.body.endsWith('[REDACTED_PARTIAL_KEY]'));
  assert.doesNotMatch(record.body, /fixture-sensitive/);
});
