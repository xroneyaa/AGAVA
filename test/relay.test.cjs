'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { Readable } = require('node:stream');
const zlib = require('node:zlib');
const { startRelay, RelayError, normalizeRelaySettings, normalizeProxyUrl, normalizeUpstream,
  ResponsesAccumulator, isPlaceholderItem, isPlaceholderEvent, cleanResponse } = require('../src/core/relay.cjs');
const { parseSSE } = require('../src/core/transport.cjs');

async function fixture(t, handler) {
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch(error => {
      res.destroy(error);
      t.assert.fail(error.stack);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { server, origin: `http://127.0.0.1:${server.address().port}`, url: `http://127.0.0.1:${server.address().port}/v1` };
}

async function relayFixture(t, upstream, options = {}) {
  const relay = await startRelay({ upstreamBaseUrl: upstream, ...options });
  t.after(relay.close);
  return relay;
}

async function body(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function raw(url, { method = 'GET', headers = {}, data } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(url, { method, headers, agent: false }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    request.on('error', reject);
    request.end(data);
  });
}

const sse = events => events.map(event => `event: ${event.type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`).join('') + 'data: [DONE]\r\n\r\n';

function sparseEvents() {
  return [
    { type: 'response.created', response: { id: 'resp_fixture', object: 'response', created_at: 1, model: 'fixture', status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { id: 'reasoning_0', type: 'reasoning', summary: [], encrypted_content: 'fixture-reasoning' } },
    { type: 'response.reasoning_summary_part.added', output_index: 0, item_id: 'reasoning_0', summary_index: 0, part: { type: 'summary_text', text: '' } },
    { type: 'response.reasoning_summary_text.delta', output_index: 0, item_id: 'reasoning_0', summary_index: 0, delta: 'Plan.' },
    { type: 'response.output_item.added', output_index: 1, item: { id: 'message_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] } },
    { type: 'response.content_part.added', output_index: 1, item_id: 'message_1', content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', output_index: 1, item_id: 'message_1', content_index: 0, delta: 'Hello ' },
    { type: 'response.output_text.delta', output_index: 1, item_id: 'message_1', content_index: 0, delta: '世界' },
    { type: 'response.output_text.done', output_index: 1, item_id: 'message_1', content_index: 0, text: '' },
    { type: 'response.output_text.annotation.added', output_index: 1, item_id: 'message_1', content_index: 0, annotation_index: 0, annotation: { type: 'url_citation', url: 'https://example.invalid', title: 'Fixture' } },
    { type: 'response.content_part.added', output_index: 1, item_id: 'message_1', content_index: 1, part: { type: 'refusal', refusal: '' } },
    { type: 'response.refusal.delta', output_index: 1, item_id: 'message_1', content_index: 1, delta: 'No.' },
    { type: 'response.output_item.done', output_index: 1, item: { id: 'message_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '' }] } },
    { type: 'response.output_item.added', output_index: 2, item: { id: 'tool_2', type: 'function_call', call_id: 'call_2', name: 'bridge_diagnostic_echo', arguments: '', status: 'in_progress' } },
    { type: 'response.function_call_arguments.delta', output_index: 2, item_id: 'tool_2', delta: '{"value":' },
    { type: 'response.function_call_arguments.delta', output_index: 2, item_id: 'tool_2', delta: '42}' },
    { type: 'response.function_call_arguments.done', output_index: 2, item_id: 'tool_2', arguments: '' },
    { type: 'response.output_item.done', output_index: 2, item: { id: 'tool_2', type: 'function_call', call_id: 'call_2', name: 'bridge_diagnostic_echo', arguments: '', status: 'completed' } },
    // Final output omits other observed items and compresses the tool to index0.
    { type: 'response.completed', response: { id: 'resp_fixture', status: 'completed', output: [{ id: 'tool_2', type: 'function_call', arguments: '' }],
      usage: { input_tokens: 8, output_tokens: 7, total_tokens: 15, input_tokens_details: { cached_tokens: 2 } } } },
  ];
}

test('relay configuration validates upstreams and accepts http(s)/socks5 remote proxies with credentials', async () => {
  assert.deepEqual(normalizeRelaySettings(), { enabled: false, proxyMode: 'direct', proxyUrl: '', forceStream: false, filterPlaceholders: false, timeoutMs: 180000 });
  assert.equal(normalizeUpstream('https://provider.invalid/v1/responses/'), 'https://provider.invalid/v1');
  assert.equal(normalizeUpstream('http://[::1]:9999/v1/'), 'http://[::1]:9999/v1');
  assert.equal(normalizeProxyUrl('https://localhost:7890/'), 'https://localhost:7890');
  assert.equal(normalizeProxyUrl('socks5://127.0.0.1:1080'), 'socks5://127.0.0.1:1080');
  assert.equal(normalizeProxyUrl('socks5h://user:pass@proxy.invalid:1080'), 'socks5h://user:pass@proxy.invalid:1080');
  assert.equal(normalizeProxyUrl('http://user:pass@192.0.2.1:7890'), 'http://user:pass@192.0.2.1:7890');
  for (const upstream of ['http://remote.invalid/v1', 'https://key@provider.invalid/v1', 'https://provider.invalid/v1?key=x', 'https://provider.invalid/v1#x', 'file:///secret', 'https://provider.invalid/\nkey']) {
    assert.throws(() => normalizeUpstream(upstream), { category: 'configuration' });
  }
  for (const proxyUrl of ['http://127.0.0.1:7890?x=y', 'http://127.0.0.1:7890/#x', 'http://127.0.0.1:7890/proxy', 'ftp://127.0.0.1:21', 'http://127.0.0.1:99999', 'http://127.0.0.1:7890\r\nX: 1']) {
    assert.throws(() => normalizeRelaySettings({ proxyMode: 'custom', proxyUrl }), { category: 'configuration' });
  }
  for (const settings of [{ proxyMode: 'fallback' }, { forceStream: 'yes' }, { timeoutMs: -1 }, { timeoutMs: 600001 }, { proxyMode: 'custom' }]) {
    assert.throws(() => normalizeRelaySettings(settings), { category: 'configuration' });
  }
  await assert.rejects(startRelay({ upstreamBaseUrl: 'https://provider.invalid/v1', token: '../bad' }), { category: 'configuration' });
  await assert.rejects(startRelay({ upstreamBaseUrl: 'https://provider.invalid/v1', token: 'short' }), { category: 'configuration' });
});

test('relay binds only loopback and denies browser, Host, token, route, method and configured auth failures before upstream', async t => {
  let calls = 0;
  const upstream = await fixture(t, (req, res) => { calls++; req.resume(); res.end('{"data":[]}'); });
  const relay = await relayFixture(t, upstream.url, { credentials: () => ({ apiKey: 'fixture-key', headers: { 'x-api-key': 'fixture-second-key' } }) });
  assert.equal(new URL(relay.url).hostname, '127.0.0.1');
  assert.match(new URL(relay.url).pathname, /^\/[a-f0-9]{64}\/v1$/);
  const good = { authorization: 'Bearer fixture-key', 'x-api-key': 'fixture-second-key' };
  const tests = [
    [relay.url + '/models', { headers: { ...good, origin: 'https://untrusted.invalid' } }, 403],
    [relay.url + '/models', { headers: { ...good, origin: '' } }, 403],
    [relay.url + '/models', { headers: { ...good, 'sec-fetch-site': 'same-origin' } }, 403],
    [relay.url + '/models', { headers: { ...good, 'sec-fetch-mode': 'cors' } }, 403],
    [relay.url + '/models', { headers: { ...good, host: 'localhost:' + relay.port } }, 403],
    [relay.url.replace(/\/[a-f0-9]{64}\//, '/wrong-token/') + '/models', { headers: good }, 403],
    [relay.url + '/models?url=https://untrusted.invalid', { headers: good }, 404],
    [relay.url + '/responses/../../models', { headers: good }, 403],
    [relay.url + '/status', { headers: good }, 404],
    [relay.url + '/models', { method: 'POST', headers: good, data: '{}' }, 404],
    [relay.url + '/responses', { method: 'GET', headers: good }, 404],
    [relay.url + '/models', { method: 'OPTIONS', headers: good }, 404],
    [relay.url + '/models', { headers: {} }, 401],
    [relay.url + '/models', { headers: { ...good, authorization: 'Bearer wrong-key' } }, 401],
    [relay.url + '/models', { headers: { authorization: good.authorization } }, 401],
  ];
  for (const [url, options, expected] of tests) {
    const response = await raw(url, options);
    assert.equal(response.status, expected, url + ' ' + JSON.stringify(options));
    assert.doesNotMatch(response.text, /fixture-key|fixture-second-key/);
    assert.equal(response.headers['access-control-allow-origin'], undefined);
  }
  assert.equal(calls, 0);
  assert.equal((await raw(relay.url + '/models', { headers: good })).status, 200);
  assert.equal(calls, 1);
  assert.equal(relay.status().denied, tests.length);
  assert.doesNotMatch(JSON.stringify(relay.status()), /fixture-key|fixture-second-key|[a-f0-9]{64}/);
});

test('relay forwards only saved credentials and normal custom headers without client identity spoofing or destination injection', async t => {
  let captured;
  const upstream = await fixture(t, async (req, res) => {
    captured = { path: req.url, headers: req.headers, body: await body(req) };
    res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'provider-secret=1', 'x-request-id': 'private-echo' });
    res.end('{"id":"fixture","choices":[]}');
  });
  const relay = await relayFixture(t, upstream.url, { settings: { forceStream: true },
    credentials: () => ({ apiKey: 'fallback-key', headers: { Authorization: 'Bearer selected-key', 'OpenAI-Organization': 'fixture-org', 'X-Bridge-Fixture': 'ordinary', 'User-Agent': 'legacy-spoof' } }) });
  const payload = { model: 'fixture', stream: false, messages: [{ role: 'user', content: 'Keep my prompt.' }], temperature: 0.3, store: true };
  const response = await raw(relay.url + '/chat/completions', { method: 'POST', headers: {
    authorization: 'Bearer selected-key', 'x-target-url': 'https://untrusted.invalid', 'x-goog-user-project': 'google-secret',
    'x-api-key': 'incoming-secret', 'user-agent': 'incoming-spoof', 'x-bridge-fixture': 'incoming-value',
    cookie: 'private-cookie', 'proxy-authorization': 'incoming-proxy-key', forwarded: 'host=untrusted.invalid',
  }, data: JSON.stringify(payload) });
  assert.equal(response.status, 200);
  assert.equal(captured.path, '/v1/chat/completions');
  assert.deepEqual(captured.body, payload); // forceStream applies only to Responses.
  assert.equal(captured.headers.authorization, 'Bearer selected-key');
  assert.equal(captured.headers['openai-organization'], 'fixture-org');
  assert.equal(captured.headers['x-bridge-fixture'], 'ordinary');
  for (const name of ['x-api-key', 'x-target-url', 'x-goog-user-project', 'user-agent', 'cookie', 'proxy-authorization', 'forwarded']) {
    assert.equal(captured.headers[name], undefined, name);
  }
  assert.equal(captured.headers.host, new URL(upstream.origin).host);
  assert.equal(response.headers['set-cookie'], undefined);
  assert.equal(response.headers['x-request-id'], undefined);
});

test('relay forwards the saved OpenCode compatibility User-Agent without exposing incoming headers', async t => {
  let captured;
  const upstream = await fixture(t, async (req, res) => {
    captured = req.headers; req.resume();
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[]}');
  });
  const relay = await relayFixture(t, upstream.url, {
    credentials: () => ({ apiKey: 'fixture-key', headers: { 'User-Agent': 'opencode/2.5.1', 'x-normal': 'saved' } }) });
  const response = await raw(relay.url + '/models', { headers: { authorization: 'Bearer fixture-key', 'user-agent': 'incoming-client' } });
  assert.equal(response.status, 200);
  assert.equal(captured['user-agent'], 'opencode/2.5.1');
  assert.equal(captured['x-normal'], 'saved');
});

test('relay refuses reserved saved headers and sanitizes credential-loader errors', async t => {
  let calls = 0;
  const upstream = await fixture(t, (req, res) => { calls++; req.resume(); res.end('{}'); });
  for (const headers of [{ Host: 'evil.invalid' }, { 'Proxy-Authorization': 'private-key' }, { Cookie: 'private-key' }, { 'x-ok': 'private-key\r\nHost: evil.invalid' }, { Authorization: 'a', authorization: 'b' }]) {
    const relay = await relayFixture(t, upstream.url, { credentials: () => ({ headers }) });
    const response = await raw(relay.url + '/models');
    assert.equal(response.status, 503);
    assert.equal(JSON.parse(response.text).error.code, 'credentials');
    assert.doesNotMatch(response.text + JSON.stringify(relay.status()), /private-key|evil\.invalid/);
  }
  const relay = await relayFixture(t, upstream.url, { credentials: () => { throw new Error('private-path private-key private-prompt'); } });
  const response = await raw(relay.url + '/models');
  assert.equal(response.status, 503);
  assert.doesNotMatch(response.text + JSON.stringify(relay.status()), /private-path|private-key|private-prompt/);
  assert.equal(calls, 0);
});

test('relay uses fresh credentials on each request and supports token-only local providers', async t => {
  const seen = [];
  const upstream = await fixture(t, (req, res) => { seen.push(req.headers.authorization); req.resume(); res.end('{"data":[]}'); });
  let apiKey = 'key-first';
  const relay = await relayFixture(t, upstream.url, { credentials: () => ({ apiKey }) });
  assert.equal((await raw(relay.url + '/models', { headers: { authorization: 'Bearer key-first' } })).status, 200);
  apiKey = 'key-second';
  assert.equal((await raw(relay.url + '/models', { headers: { authorization: 'Bearer key-first' } })).status, 401);
  assert.equal((await raw(relay.url + '/models', { headers: { authorization: 'Bearer key-second' } })).status, 200);
  apiKey = '';
  assert.equal((await raw(relay.url + '/models', { headers: { authorization: 'Bearer incoming-not-forwarded' } })).status, 200);
  assert.deepEqual(seen, ['Bearer key-first', 'Bearer key-second', undefined]);
});

test('relay does not follow redirects or retry authentication, rate, provider, or proxy failures', async t => {
  let calls = 0;
  let leaked = 0;
  const destination = await fixture(t, (req, res) => { leaked++; req.resume(); res.end('{}'); });
  let status = 302;
  const upstream = await fixture(t, (req, res) => {
    calls++;
    req.resume();
    res.writeHead(status, { 'content-type': 'application/json', location: destination.url + '/responses', 'set-cookie': 'private-key' });
    res.end('{"error":{"message":"private-key private-prompt"}}');
  });
  const relay = await relayFixture(t, upstream.url, { credentials: () => ({ apiKey: 'private-key' }) });
  for (const [code, expected, category] of [[302, 502, 'upstream_redirect'], [401, 401, 'upstream_authentication'], [403, 403, 'upstream_authentication'], [429, 429, 'upstream_rate_limit'], [500, 500, 'upstream_http']]) {
    status = code;
    const response = await raw(relay.url + '/responses', { method: 'POST', headers: { authorization: 'Bearer private-key' }, data: '{"input":"private-prompt"}' });
    assert.equal(response.status, expected);
    assert.equal(JSON.parse(response.text).error.code, category);
    assert.equal(relay.status().lastFailure.category, category);
    assert.doesNotMatch(response.text + JSON.stringify(relay.status()), /private-key|location/);
    if (code >= 400 && code < 500) assert.match(JSON.parse(response.text).error.message, /private-prompt/);
    else assert.doesNotMatch(response.text, /private-prompt/);
    assert.equal(response.headers.location, undefined);
  }
  assert.equal(calls, 5);
  assert.equal(leaked, 0);
});

test('relay rejects malformed and oversized request bodies before contacting the provider', async t => {
  let calls = 0;
  const upstream = await fixture(t, (req, res) => { calls++; req.resume(); res.end('{}'); });
  const relay = await relayFixture(t, upstream.url);
  for (const data of ['{bad', 'null', '[]', '1', '{"stream":"yes"}']) {
    const response = await raw(relay.url + '/responses', { method: 'POST', data });
    assert.equal(response.status, 400);
    assert.equal(JSON.parse(response.text).error.code, 'request_format');
  }
  const encoded = await raw(relay.url + '/responses', { method: 'POST', headers: { 'content-encoding': 'gzip' }, data: '{}' });
  assert.equal(encoded.status, 400);
  const big = await raw(relay.url + '/responses', { method: 'POST', data: '{"input":"' + 'x'.repeat(16 * 1024 * 1024) + '"}' });
  assert.equal(big.status, 413);
  assert.equal(JSON.parse(big.text).error.code, 'request_size');
  assert.equal(calls, 0);
});

test('forceStream rewrites only Responses stream and reconstructs sparse final text, reasoning, tools, usage and ordering', async t => {
  let received;
  const upstream = await fixture(t, async (req, res) => {
    received = await body(req);
    res.writeHead(200, { 'content-type': 'Text/Event-Stream ; Charset=UTF-8' });
    // Arbitrary network fragmentation, including split UTF-8 sequences.
    const bytes = Buffer.from(sse(sparseEvents()));
    for (let i = 0; i < bytes.length; i += 31) res.write(bytes.subarray(i, i + 31));
    res.end();
  });
  const relay = await relayFixture(t, upstream.url, { settings: { forceStream: true } });
  const payload = { model: 'fixture', input: 'unchanged', stream: false, store: true, prompt_cache_key: 'explicit', tools: [{ type: 'function', name: 'bridge_diagnostic_echo' }] };
  const response = await raw(relay.url + '/responses', { method: 'POST', data: JSON.stringify(payload) });
  assert.equal(response.status, 200);
  assert.deepEqual(received, { ...payload, stream: true });
  assert.match(response.headers['content-type'], /application\/json/);
  const result = JSON.parse(response.text);
  assert.equal(result.id, 'resp_fixture');
  assert.equal(result.created_at, 1);
  assert.equal(result.model, 'fixture');
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.output.map(item => item.id), ['reasoning_0', 'message_1', 'tool_2']);
  assert.equal(result.output[0].summary[0].text, 'Plan.');
  assert.equal(result.output[0].encrypted_content, 'fixture-reasoning');
  assert.equal(result.output[1].content[0].text, 'Hello 世界');
  assert.equal(result.output[1].content[0].annotations[0].title, 'Fixture');
  assert.equal(result.output[1].content[1].refusal, 'No.');
  assert.equal(result.output[2].arguments, '{"value":42}');
  assert.equal(result.output[2].name, 'bridge_diagnostic_echo');
  assert.equal(result.output[2].call_id, 'call_2');
  assert.equal(result.output[2].status, 'completed');
  assert.equal(result.usage.total_tokens, 15);
  assert.equal(result.usage.input_tokens_details.cached_tokens, 2);
  assert.equal(relay.status().buffered, 1);
});

test('Responses accumulation accepts incomplete, delta-only items and custom tools but never fakes a completed failure or truncated stream', async () => {
  const accumulator = new ResponsesAccumulator();
  accumulator.accept({ type: 'response.output_text.delta', output_index: 3, item_id: 'message_3', content_index: 0, delta: 'Partial' });
  accumulator.accept({ type: 'response.custom_tool_call_input.delta', output_index: 5, item_id: 'custom_5', call_id: 'custom_call', name: 'fixture', delta: 'some input' });
  accumulator.accept({ type: 'response.incomplete', response: { id: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] } });
  const result = accumulator.finish();
  assert.equal(result.status, 'incomplete');
  assert.equal(result.incomplete_details.reason, 'max_output_tokens');
  assert.equal(result.output[0].content[0].text, 'Partial');
  assert.equal(result.output[1].input, 'some input');
  assert.equal(result.output[1].type, 'custom_tool_call');
  assert.throws(() => new ResponsesAccumulator().finish(), { category: 'upstream_stream' });
  for (const event of [{ type: 'error', message: 'private-prompt' }, { type: 'response.failed', response: { error: { message: 'private-key' } } }]) {
    assert.throws(() => new ResponsesAccumulator().accept(event), { category: 'upstream_stream' });
  }
  assert.throws(() => new ResponsesAccumulator().accept({ type: 'response.output_text.delta', output_index: 999999, delta: 'x' }), { category: 'upstream_format' });
});

test('non-streamed JSON and unfiltered SSE are unchanged when rewriting is disabled', async t => {
  let stream = false;
  const text = sse(sparseEvents());
  const seen = [];
  const upstream = await fixture(t, async (req, res) => {
    seen.push(await body(req));
    res.writeHead(200, { 'content-type': stream ? 'text/event-stream' : 'application/json' });
    res.end(stream ? text : '{ "id": "fixture", "output": [] }');
  });
  const relay = await relayFixture(t, upstream.url);
  const payload = { model: 'fixture', input: 'original' };
  let response = await raw(relay.url + '/responses', { method: 'POST', data: JSON.stringify(payload) });
  assert.equal(response.text, '{ "id": "fixture", "output": [] }');
  assert.deepEqual(seen[0], payload);
  stream = true;
  response = await raw(relay.url + '/responses', { method: 'POST', data: JSON.stringify({ ...payload, stream: true }) });
  assert.equal(response.text, text);
  assert.deepEqual(seen[1], { ...payload, stream: true });
});

test('optional placeholder filtering removes only explicit synthetic Responses items for streamed, buffered, and JSON replies', async t => {
  assert.equal(isPlaceholderItem({ id: 'msg_subfirst_fixture' }), true);
  assert.equal(isPlaceholderItem({ sub2api_placeholder: true }), true);
  assert.equal(isPlaceholderItem({ id: 'legitimate', sub2api_placeholder: false }), false);
  assert.equal(isPlaceholderEvent({ item_id: 'msg_subfirst_fixture' }), true);
  assert.deepEqual(cleanResponse({ output: [{ id: 'msg_subfirst_fixture' }, { id: 'legitimate', type: 'message' }] }), { output: [{ id: 'legitimate', type: 'message' }] });
  const events = [
    { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_subfirst_fixture', type: 'message', content: [] } },
    { type: 'response.output_text.delta', output_index: 0, item_id: 'msg_subfirst_fixture', delta: 'Synthetic' },
    { type: 'response.output_text.delta', output_index: 0, sub2api_placeholder: true, delta: 'Synthetic' },
    { type: 'response.output_item.done', output_index: 1, item: { id: 'legit_message', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Legitimate msg_subfirst_ in text' }] } },
    { type: 'response.output_item.done', output_index: 2, item: { id: 'legit_tool', type: 'function_call', call_id: 'call_1', name: 'fixture', arguments: '{}' } },
    { type: 'response.completed', response: { status: 'completed', output: [{ id: 'msg_subfirst_fixture', type: 'message', content: [] }, { sub2api_placeholder: true },
      { id: 'legit_message', type: 'message', content: [{ type: 'output_text', text: 'Legitimate msg_subfirst_ in text' }] },
      { id: 'legit_tool', type: 'function_call', call_id: 'call_1', name: 'fixture', arguments: '{}' }] } },
  ];
  let json = false;
  const upstream = await fixture(t, async (req, res) => {
    if (req.url.endsWith('/models')) { req.resume(); res.end('{"data":[{"id":"MODEL_PLACEHOLDER_M400"},{"id":"fixture"}]}'); return; }
    await body(req);
    res.writeHead(200, { 'content-type': json ? 'application/json' : 'text/event-stream' });
    res.end(json ? JSON.stringify(events.at(-1).response) : sse(events));
  });
  const filtered = await relayFixture(t, upstream.url, { settings: { filterPlaceholders: true } });
  const send = (relay, stream) => raw(relay.url + '/responses', { method: 'POST', data: JSON.stringify({ stream }) });
  const streamed = await send(filtered, true);
  const forwarded = [];
  for await (const event of parseSSE(Readable.from([streamed.text]))) forwarded.push(event);
  assert.deepEqual(forwarded.map(event => event.type), ['response.output_item.done', 'response.output_item.done', 'response.completed']);
  assert.match(streamed.text, /event: response\.completed/);
  assert.deepEqual(forwarded.at(-1).response.output.map(item => item.id), ['legit_message', 'legit_tool']);
  const buffered = JSON.parse((await send(filtered, false)).text);
  assert.deepEqual(buffered.output.map(item => item.id), ['legit_message', 'legit_tool']);
  assert.equal(buffered.output[0].content[0].text, 'Legitimate msg_subfirst_ in text');
  json = true;
  assert.deepEqual(JSON.parse((await send(filtered, false)).text).output.map(item => item.id), ['legit_message', 'legit_tool']);
  assert.equal(JSON.parse((await raw(filtered.url + '/models')).text).data.length, 2); // Never catalog filtering.
  const unfiltered = await relayFixture(t, upstream.url);
  assert.equal(JSON.parse((await send(unfiltered, false)).text).output.length, 4);
});

test('compressed SSE can be reconstructed without trusting provider error text', async t => {
  let fail = false;
  const upstream = await fixture(t, (req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' });
    res.end(zlib.gzipSync(fail ? 'data: {"type":"error","message":"private-key private-prompt"}\n\n' : sse(sparseEvents())));
  });
  const relay = await relayFixture(t, upstream.url, { settings: { forceStream: true } });
  let response = await raw(relay.url + '/responses', { method: 'POST', data: '{}' });
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.text).output[1].content[0].text, 'Hello 世界');
  assert.equal(response.headers['content-encoding'], undefined);
  fail = true;
  response = await raw(relay.url + '/responses', { method: 'POST', data: '{}' });
  assert.equal(response.status, 502);
  assert.equal(JSON.parse(response.text).error.code, 'upstream_stream');
  assert.doesNotMatch(response.text + JSON.stringify(relay.status()), /private-key|private-prompt/);
});

test('invalid, failed and terminal-missing buffered streams return categorized errors without partial successful JSON', async t => {
  let text;
  const upstream = await fixture(t, (req, res) => { req.resume(); res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(text); });
  const relay = await relayFixture(t, upstream.url);
  for (const [value, category] of [
    ['data: {not-json private-key}\n\n', 'upstream_format'],
    [sse([{ type: 'response.output_text.delta', delta: 'private-prompt' }]), 'upstream_stream'],
    [sse([{ type: 'response.failed', response: { error: { message: 'private-key' } } }]), 'upstream_stream'],
    [sse([{ type: 'response.completed', response: { status: 'in_progress', output: [] } }]), 'upstream_stream'],
    [sse([{ type: 'response.completed', response: { status: 'completed', error: { message: 'private-key' }, output: [] } }]), 'upstream_stream'],
  ]) {
    text = value;
    const response = await raw(relay.url + '/responses', { method: 'POST', data: '{}' });
    assert.equal(response.status, 502);
    assert.equal(JSON.parse(response.text).error.code, category);
    assert.doesNotMatch(response.text + JSON.stringify(relay.status()), /private-key|private-prompt/);
  }
});

test('direct mode ignores ambient proxies, custom mode uses only its loopback proxy, and system mode honors configured environment', { concurrency: false }, async t => {
  let directCalls = 0;
  const proxyCalls = [];
  const upstream = await fixture(t, (req, res) => { directCalls++; req.resume(); res.end('{"data":[]}'); });
  const proxy = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    proxyCalls.push({ url: req.url, host: req.headers.host, authorization: req.headers.authorization, bytes: Buffer.concat(chunks).toString('utf8') });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"data":[{"id":"from-proxy"}]}');
  });
  const original = {};
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'AG_BRIDGE_GOOGLE_PROXY']) original[key] = process.env[key];
  t.after(() => {
    for (const [key, value] of Object.entries(original)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  });
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy']) delete process.env[key];
  // On Windows environment names are case-insensitive: delete lowercase aliases
  // before setting uppercase values, otherwise the fixture proxy is deleted too.
  process.env.HTTP_PROXY = proxy.origin;
  process.env.HTTPS_PROXY = proxy.origin;
  process.env.NO_PROXY = '';
  process.env.AG_BRIDGE_GOOGLE_PROXY = 'http://127.0.0.1:1'; // Google-only override must never affect provider routing.
  const direct = await relayFixture(t, upstream.url, { settings: { proxyMode: 'direct' } });
  assert.equal((await raw(direct.url + '/models')).status, 200);
  assert.equal(directCalls, 1);
  assert.equal(proxyCalls.length, 0);
  // Explicit custom routing must not inherit environment NO_PROXY for loopback.
  process.env.NO_PROXY = '*';
  const custom = await relayFixture(t, upstream.url, { settings: { proxyMode: 'custom', proxyUrl: proxy.origin }, credentials: () => ({ apiKey: 'fixture-key' }) });
  const proxied = await raw(custom.url + '/responses', { method: 'POST', headers: { authorization: 'Bearer fixture-key' }, data: '{}' });
  assert.equal(proxied.status, 200);
  assert.equal(proxyCalls.length, 1);
  assert.equal(proxyCalls[0].url, upstream.url + '/responses');
  assert.equal(proxyCalls[0].host, new URL(upstream.origin).host);
  assert.equal(proxyCalls[0].authorization, 'Bearer fixture-key');
  assert.equal(proxyCalls[0].bytes, '{}');
  assert.equal(directCalls, 1);
  process.env.NO_PROXY = '';
  const system = await relayFixture(t, upstream.url, { settings: { proxyMode: 'system' } });
  assert.equal((await raw(system.url + '/models')).status, 200);
  assert.equal(proxyCalls.length, 2);
  assert.equal(directCalls, 1);
  process.env.NO_PROXY = '127.0.0.1';
  const bypass = await relayFixture(t, upstream.url, { settings: { proxyMode: 'system' } });
  assert.equal((await raw(bypass.url + '/models')).status, 200);
  assert.equal(proxyCalls.length, 2);
  assert.equal(directCalls, 2);
});

test('relay per-profile proxy works independently: Direct/System/Global/Custom with socks5 and credentials', { concurrency: false }, async t => {
  const net = require('node:net');
  // SOCKS5 proxy with user:pass auth forwarding to the actual target.
  const socksCalls = [];
  const socks = net.createServer(socket => {
    let buffer = Buffer.alloc(0);
    let stage = 'greeting';
    socket.on('error', () => {});
    socket.on('data', function onData(chunk) {
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === 'greeting') {
        if (buffer.length < 2 || buffer.length < 2 + buffer[1]) return;
        buffer = buffer.subarray(2 + buffer[1]);
        stage = 'auth';
        socket.write(Buffer.from([0x05, 0x02]));
      }
      if (stage === 'auth') {
        if (buffer.length < 2) return;
        const ulen = buffer[1];
        if (buffer.length < 2 + ulen + 1) return;
        const user = buffer.subarray(2, 2 + ulen).toString();
        const plen = buffer[2 + ulen];
        if (buffer.length < 3 + ulen + plen) return;
        const pass = buffer.subarray(3 + ulen, 3 + ulen + plen).toString();
        buffer = buffer.subarray(3 + ulen + plen);
        if (user !== 'relay-user' || pass !== 'relay-pass') { socket.end(Buffer.from([0x01, 0x01])); return; }
        stage = 'connect';
        socket.write(Buffer.from([0x01, 0x00]));
      }
      if (stage === 'connect') {
        if (buffer.length < 10) return;
        const atyp = buffer[3];
        if (atyp !== 1) { socket.destroy(); return; }
        const host = `${buffer[4]}.${buffer[5]}.${buffer[6]}.${buffer[7]}`;
        const port = buffer.readUInt16BE(8);
        const rest = buffer.subarray(10);
        socksCalls.push({ host, port });
        socket.removeListener('data', onData);
        const upstream = net.connect({ host, port }, () => {
          socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          if (rest.length) upstream.write(rest);
          socket.pipe(upstream); upstream.pipe(socket);
        });
        upstream.on('error', () => socket.destroy());
        socket.on('close', () => upstream.destroy());
      }
    });
  });
  socks.listen(0, '127.0.0.1');
  await once(socks, 'listening');
  t.after(() => new Promise(resolve => socks.close(resolve)));

  let directCalls = 0;
  const upstream = await fixture(t, (req, res) => { directCalls++; req.resume(); res.end('{"data":[{"id":"upstream"}]}'); });
  const settings = { proxyMode: 'custom', proxyUrl: `socks5://relay-user:relay-pass@127.0.0.1:${socks.address().port}` };
  const relay = await relayFixture(t, upstream.url, { settings, credentials: () => ({ apiKey: 'fixture-key' }) });
  assert.equal(relay.status().proxyMode, 'custom');
  assert.equal(relay.status().proxyUrl, `socks5://***@127.0.0.1:${socks.address().port}`);
  assert.match(relay.url, /^http:\/\/127\.0\.0\.1:/);
  const response = await raw(relay.url + '/models', { headers: { authorization: 'Bearer fixture-key' } });
  assert.equal(response.status, 200);
  assert.equal(response.text, '{"data":[{"id":"upstream"}]}');
  assert.equal(directCalls, 1);
  assert.equal(socksCalls.length, 1);
  assert.equal(socksCalls[0].port, upstream.server.address().port);
  assert.doesNotMatch(JSON.stringify(relay.status()), /relay-user|relay-pass/);

  // Global bypass proxy is used only by a profile set to Global; a Direct profile ignores it.
  const globalProxyCalls = [];
  const globalProxy = await fixture(t, (req, res) => {
    globalProxyCalls.push(req.url);
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"via":"global-proxy"}');
  });
  const globalBypass = { proxyEnabled: true, proxyMode: 'custom', proxyUrl: globalProxy.origin, injectChildProxyEnv: true, strictProxyNoFallback: true };
  const globalRelay = await relayFixture(t, upstream.url, {
    settings: { proxyMode: 'global' },
    globalProxy: globalBypass,
    credentials: () => ({ apiKey: 'fixture-key' }),
  });
  const viaGlobal = await raw(globalRelay.url + '/models', { headers: { authorization: 'Bearer fixture-key' } });
  assert.equal(viaGlobal.status, 200);
  assert.equal(viaGlobal.text, '{"via":"global-proxy"}');
  assert.equal(globalProxyCalls.length, 1);
  assert.equal(directCalls, 1);

  const directRelay = await relayFixture(t, upstream.url, { settings: { proxyMode: 'direct' } });
  const viaDirect = await raw(directRelay.url + '/models');
  assert.equal(viaDirect.status, 200);
  assert.equal(directCalls, 2);
  assert.equal(globalProxyCalls.length, 1);
});

test('custom proxy failure is surfaced with no direct fallback or repeated generation', async t => {
  let direct = 0;
  let proxyCalls = 0;
  const upstream = await fixture(t, (req, res) => { direct++; req.resume(); res.end('{}'); });
  const proxy = await fixture(t, (req, res) => { proxyCalls++; req.resume(); res.writeHead(502); res.end('private-key private-prompt'); });
  const relay = await relayFixture(t, upstream.url, { settings: { proxyMode: 'custom', proxyUrl: proxy.origin } });
  const response = await raw(relay.url + '/responses', { method: 'POST', data: '{}' });
  assert.equal(response.status, 502);
  assert.doesNotMatch(response.text, /private-key|private-prompt/);
  assert.equal(direct, 0);
  assert.equal(proxyCalls, 1);
});

test('active streamed and reconstructed Responses outlive total timeout while socket inactivity is still bounded', async t => {
  const upstream = await fixture(t, (req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"type":"response.output_text.delta","output_index":0,"delta":"a"}\n\n');
    let remaining = 8;
    const interval = setInterval(() => {
      if (--remaining) res.write('data: {"type":"response.output_text.delta","output_index":0,"delta":"a"}\n\n');
      else { clearInterval(interval); res.end(sse([{ type: 'response.completed', response: { status: 'completed', output: [] } }])); }
    }, 60);
    res.on('close', () => clearInterval(interval));
  });
  const relay = await relayFixture(t, upstream.url, { settings: { timeoutMs: 300, forceStream: true } });
  const response = await raw(relay.url + '/responses', { method: 'POST', data: '{}' });
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.text).output[0].content[0].text, 'aaaaaaaa');
  const streamed = await raw(relay.url + '/responses', { method: 'POST', data: '{"stream":true}' });
  assert.equal(streamed.status, 200);
  assert.match(streamed.text, /response.completed/);
});

test('idle and pre-header timeouts have a fixed category and no retry', async t => {
  let calls = 0;
  let sendHeaders = false;
  const upstream = await fixture(t, (req, res) => {
    calls++;
    req.resume();
    if (sendHeaders) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': heartbeat\n\n'); }
  });
  const relay = await relayFixture(t, upstream.url, { settings: { timeoutMs: 100 } });
  for (const value of [false, true]) {
    sendHeaders = value;
    const response = await raw(relay.url + '/responses', { method: 'POST', data: '{}' });
    assert.equal(response.status, 504);
    assert.equal(JSON.parse(response.text).error.code, 'timeout');
  }
  assert.equal(calls, 2);
});

test('client cancellation aborts its upstream and close is idempotent', { timeout: 5000 }, async t => {
  let began;
  const started = new Promise(resolve => { began = resolve; });
  let ended;
  const closed = new Promise(resolve => { ended = resolve; });
  const upstream = await fixture(t, (req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"type":"response.output_text.delta","delta":"x"}\n\n');
    res.once('close', ended);
    began();
  });
  const relay = await relayFixture(t, upstream.url, { settings: { timeoutMs: 2000 } });
  const request = http.request(relay.url + '/responses', { method: 'POST', agent: false }, response => response.resume());
  request.on('error', () => {});
  request.end('{}');
  await started;
  request.destroy();
  await closed;
  await Promise.all([relay.close(), relay.close()]);
  assert.equal(relay.status().running, false);
  await assert.rejects(raw(relay.url + '/models'));
});

test('listen failures expose a safe category rather than raw errors', async t => {
  const occupied = await fixture(t, (_req, res) => res.end('{}'));
  await assert.rejects(startRelay({ upstreamBaseUrl: occupied.url, port: occupied.server.address().port }), error => {
    assert.ok(error instanceof RelayError);
    assert.equal(error.category, 'listen');
    assert.doesNotMatch(error.message, /EADDRINUSE|127\.0\.0\.1/);
    return true;
  });
});

test('Responses snapshots preserve content text and refusal and arguments-done can complete missing tool identity', () => {
  const accumulator = new ResponsesAccumulator();
  accumulator.accept({ type: 'response.output_text.delta', output_index: 0, item_id: 'message', delta: 'Hello ' });
  accumulator.accept({ type: 'response.content_part.done', output_index: 0, item_id: 'message', content_index: 0,
    part: { type: 'output_text', text: 'Hello snapshot' } });
  accumulator.accept({ type: 'response.content_part.done', output_index: 0, item_id: 'message', content_index: 1,
    part: { type: 'refusal', refusal: 'Refusal snapshot' } });
  accumulator.accept({ type: 'response.function_call_arguments.delta', output_index: 1, item_id: 'tool', delta: '{"value":' });
  accumulator.accept({ type: 'response.function_call_arguments.done', output_index: 1, item_id: 'tool',
    name: 'fixture', call_id: 'fixture-call', arguments: '{"value":42}' });
  assert.throws(() => accumulator.finish(), { category: 'upstream_stream' }); // Never return a tool before a response terminal.
  accumulator.accept({ type: 'response.completed', response: { status: 'completed', output: [] } });
  const result = accumulator.finish();
  assert.equal(result.output[0].content[0].text, 'Hello snapshot');
  assert.equal(result.output[0].content[1].refusal, 'Refusal snapshot');
  assert.equal(result.output[1].name, 'fixture');
  assert.equal(result.output[1].call_id, 'fixture-call');
  assert.equal(result.output[1].arguments, '{"value":42}');
  for (const field of ['name', 'call_id']) {
    for (const value of ['', ' ', 1, 'x'.repeat(257), 'changed']) {
      const invalid = new ResponsesAccumulator();
      invalid.accept({ type: 'response.output_item.added', output_index: 0,
        item: { type: 'function_call', id: 'tool', name: 'fixture', call_id: 'fixture-call', arguments: '' } });
      assert.throws(() => invalid.accept({ type: 'response.function_call_arguments.done', output_index: 0, item_id: 'tool',
        [field]: value, arguments: '{}' }), { category: 'upstream_format' });
    }
  }
  const matching = new ResponsesAccumulator();
  matching.accept({ type: 'response.output_item.added', output_index: 0,
    item: { type: 'function_call', id: 'tool', name: 'fixture', call_id: 'fixture-call', arguments: '' } });
  matching.accept({ type: 'response.function_call_arguments.done', output_index: 0, item_id: 'tool', name: 'fixture', call_id: 'fixture-call', arguments: '{}' });
  matching.accept({ type: 'response.completed', response: { output: [] } });
  assert.equal(matching.finish().output[0].name, 'fixture');
});

test('Responses accumulation rejects explicit nonterminal response statuses and never upgrades incomplete to completed', () => {
  for (const type of ['response.completed', 'response.incomplete']) {
    for (const status of ['in_progress', 'queued', 'canceled', '', false]) {
      assert.throws(() => new ResponsesAccumulator().accept({ type, response: { status, output: [] } }), { category: 'upstream_stream' });
    }
  }
  const incomplete = new ResponsesAccumulator();
  incomplete.accept({ type: 'response.completed', response: { status: 'incomplete', output: [] } });
  assert.equal(incomplete.finish().status, 'incomplete');
});

test('relay recognizes only the normalized exact SSE MIME type', async t => {
  const json = '{"output":[]}';
  const upstream = await fixture(t, (req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json; note=text/event-stream' });
    res.end(json);
  });
  const relay = await relayFixture(t, upstream.url, { settings: { forceStream: true } });
  const response = await raw(relay.url + '/responses', { method: 'POST', data: '{}' });
  assert.equal(response.status, 200);
  assert.equal(response.text, json);
});
