'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { startRouter, googleRequest } = require('../src/core/router.cjs');

async function server(t, handler) {
  const app = http.createServer(handler);
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => new Promise(resolve => { app.close(resolve); app.closeAllConnections(); }));
  return `http://127.0.0.1:${app.address().port}`;
}

async function read(req) { const chunks = []; for await (const chunk of req) chunks.push(chunk); return Buffer.concat(chunks).toString(); }
function send(res, value, status = 200) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); }
const nativeBody = model => ({ model, project: 'private-google-project', request: { contents: [{ role: 'user', parts: [{ text: 'Hello' }] }] } });

test('native model listing and custom generation isolate Google authorization and metadata', async t => {
  let googleCalls = 0;
  const google = await server(t, async (req, res) => {
    googleCalls++;
    assert.equal(req.headers.authorization, 'Bearer google-secret');
    if (req.url === '/v1internal:fetchAvailableModels') send(res, { models: { google: { model: 'GOOGLE', quotaInfo: { remainingFraction: .5 } } }, agentModelSorts: [{ groups: [{ modelIds: ['google'] }] }] });
    else send(res, { originalGoogleResponse: true });
  });
  let providerBody;
  const provider = await server(t, async (req, res) => {
    assert.equal(req.url, '/prefix/v1/chat/completions');
    assert.equal(req.headers.authorization, 'Bearer provider-secret');
    assert.equal(req.headers['x-goog-user-project'], undefined);
    assert.equal(req.headers['x-custom'], 'provider-header');
    assert.equal(req.headers['user-agent'], 'opencode/2.5.1');
    providerBody = await read(req);
    const data = JSON.parse(providerBody);
    assert.equal(data.model, 'upstream-model');
    send(res, { choices: [{ message: { content: 'Provider answer' }, finish_reason: 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 } });
  });
  const models = [{ id: 'abc', slot: 400, label: 'Custom', profileName: 'Provider', model: 'upstream-model', baseUrl: `${provider}/prefix/v1`, apiKey: 'provider-secret', headers: { 'x-custom': 'provider-header', 'User-Agent': 'another-client' }, spoofOpenCode: true, apiMode: 'chat', contextWindow: 128000, maxOutputTokens: 8192 }];
  const router = await startRouter({ loadModels: () => models, cloudOrigin: google, genaiOrigin: google });
  t.after(router.close);
  const headers = { 'content-type': 'application/json', authorization: 'Bearer google-secret', 'x-goog-user-project': 'private-google-project' };
  const catalog = await fetch(`${router.cloudUrl}/v1internal:fetchAvailableModels`, { method: 'POST', headers, body: '{}' }).then(r => r.json());
  assert.equal(catalog.models['bridge-abc'].displayName, 'Custom');
  assert.equal(catalog.models['bridge-abc'].supportsThinking, false);
  assert.equal(catalog.models.google.quotaInfo.remainingFraction, .5);
  const custom = await fetch(`${router.cloudUrl}/v1internal:generateContent`, { method: 'POST', headers, body: JSON.stringify(nativeBody('bridge-abc')) }).then(r => r.json());
  assert.equal(custom.response.candidates[0].content.parts[0].text, 'Provider answer');
  assert.ok(!providerBody.includes('private-google-project'));
  assert.ok(!providerBody.includes('google-secret'));
  const builtin = await fetch(`${router.cloudUrl}/v1internal:generateContent`, { method: 'POST', headers, body: JSON.stringify(nativeBody('google')) }).then(r => r.json());
  assert.equal(builtin.originalGoogleResponse, true);
  assert.equal(googleCalls, 2);
});

test('native Thinking catalog is served with model support, grouped variants, sorting and per-request effort', async t => {
  let providerPayload;
  const google = await server(t, async (req, res) => {
    if (req.url === '/v1internal:fetchAvailableModels') {
      send(res, { models: { builtin: { model: 'GOOGLE' } }, groupedModels: {},
        agentModelSorts: [{ groups: [{ modelIds: ['builtin'] }, { modelIds: [] }] }] });
      return;
    }
    send(res, { google: true });
  });
  const effortRequests = [];
  const provider = await server(t, async (req, res) => {
    providerPayload = JSON.parse(await read(req));
    effortRequests.push(providerPayload.reasoning_effort);
    send(res, { choices: [{ message: { content: 'Thinking answer' }, finish_reason: 'stop' }] });
  });
  const model = { id: 'reasoner', slot: 412, label: 'GPT Reasoner', profileName: 'Jarvis',
    model: 'gpt-6.1-sol', baseUrl: `${provider}/v1`, apiMode: 'chat', maxOutputTokens: 8192,
    contextWindow: 256000, supportsThinking: true, reasoningEffort: 'medium' };
  const router = await startRouter({ loadModels: () => [model], cloudOrigin: google, genaiOrigin: google });
  t.after(router.close);

  const catalog = await fetch(`${router.cloudUrl}/v1internal:fetchAvailableModels`, {
    method: 'POST', body: '{}',
  }).then(response => response.json());
  assert.equal(catalog.models['bridge-reasoner'].supportsThinking, true);
  assert.equal(catalog.models['bridge-reasoner'].modelId, 'bridge-reasoner');
  assert.equal(catalog.models['bridge-reasoner'].isCustom, undefined);
  assert.deepEqual(catalog.groupedModels['bridge-reasoner'], {
    displayName: 'GPT Reasoner',
    supportedThinkingLevels: [
      { thinkingSuffix: 'low', thinkingDisplayName: 'Low' },
      { thinkingSuffix: 'medium', thinkingDisplayName: 'Medium' },
      { thinkingSuffix: 'high', thinkingDisplayName: 'High' },
      { thinkingSuffix: 'extra-high', thinkingDisplayName: 'Extra High' },
    ],
    defaultThinkingSuffix: 'medium',
  });
  assert.deepEqual(catalog.agentModelSorts[0].groups[0].modelIds,
    ['builtin', 'bridge-reasoner-low', 'bridge-reasoner-medium', 'bridge-reasoner-high', 'bridge-reasoner-extra-high']);
  for (const effort of ['low', 'medium', 'high', 'extra-high']) {
    assert.equal(catalog.models[`bridge-reasoner-${effort}`].modelId, `bridge-reasoner-${effort}`);
  }
  await fetch(`${router.cloudUrl}/v1internal:fetchAvailableModels`, { method: 'POST', body: '{}' });
  const next = await fetch(`${router.cloudUrl}/v1internal:fetchAvailableModels`, { method: 'POST', body: '{}' }).then(response => response.json());
  for (const variant of ['low', 'medium', 'high', 'extra-high']) {
    assert.equal(next.models[`bridge-reasoner-${variant}`].model, catalog.models[`bridge-reasoner-${variant}`].model);
  }

  for (const [variant, expected] of [['low', 'low'], ['medium', 'medium'], ['high', 'high'], ['extra-high', 'xhigh']]) {
    const generated = await fetch(`${router.cloudUrl}/v1internal:generateContent`, {
      method: 'POST', body: JSON.stringify(nativeBody(catalog.models[`bridge-reasoner-${variant}`].model)),
    }).then(response => response.json());
    assert.equal(generated.response.candidates[0].content.parts[0].text, 'Thinking answer');
    assert.equal(providerPayload.model, 'gpt-6.1-sol');
    assert.equal(providerPayload.reasoning_effort, expected);
  }
  assert.deepEqual(effortRequests, ['low', 'medium', 'high', 'xhigh']);
});

test('streamed text and complete tool calls reach Antigravity in Cloud Code envelopes', async t => {
  const upstream = await server(t, async (req, res) => {
    await read(req);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const events = [
      { choices: [{ delta: { content: 'Hello 👋' } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'tool-one', function: { name: 'read', arguments: '{"path":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"README.md"}' } }] } }] },
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    ];
    const bytes = Buffer.from(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n');
    for (let i = 0; i < bytes.length; i += 3) res.write(bytes.subarray(i, i + 3));
    res.end();
  });
  const model = { id: 'stream', slot: 400, model: 'm', baseUrl: `${upstream}/v1`, apiMode: 'chat', apiKey: '', headers: {}, maxOutputTokens: 8192 };
  const router = await startRouter({ loadModels: () => [model] });
  t.after(router.close);
  const body = nativeBody('bridge-stream');
  body.request.tools = [{ functionDeclarations: [{ name: 'read', parameters: { type: 'OBJECT' } }] }];
  const response = await fetch(`${router.cloudUrl}/v1internal:streamGenerateContent?alt=sse`, { method: 'POST', body: JSON.stringify(body) });
  const events = (await response.text()).trim().split('\n\n').map(line => JSON.parse(line.slice(6)));
  assert.equal(events[0].response.candidates[0].content.parts[0].text, 'Hello 👋');
  assert.equal(events[1].response.candidates[0].content.parts[0].functionCall.args.path, 'README.md');
  assert.equal(events[1].response.candidates[0].content.parts[0].functionCall.id, 'tool-one');
});

test('Responses routing uses the selected endpoint and translates final usage', async t => {
  const upstream = await server(t, async (req, res) => {
    assert.equal(req.url, '/v1/responses');
    const body = JSON.parse(await read(req));
    assert.equal(body.input[0].content[0].text, 'Hello');
    assert.equal(body.store, false);
    send(res, { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Responses answer' }] }], usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 } });
  });
  const router = await startRouter({ loadModels: () => [{ id: 'r', slot: 400, model: 'm', baseUrl: `${upstream}/v1`, apiMode: 'responses', maxOutputTokens: 8192 }] });
  t.after(router.close);
  const data = await fetch(`${router.cloudUrl}/v1internal:generateContent`, { method: 'POST', body: JSON.stringify(nativeBody('bridge-r')) }).then(r => r.json());
  assert.equal(data.response.candidates[0].content.parts[0].text, 'Responses answer');
  assert.equal(data.response.usageMetadata.totalTokenCount, 5);
});

test('Anthropic routing uses /v1/messages with x-api-key, anthropic-version, system extraction, tool round-trip and usage', async t => {
  const seenRequests = [];
  const upstream = await server(t, async (req, res) => {
    assert.equal(req.url, '/v1/messages');
    assert.equal(req.headers['x-api-key'], 'claude-secret');
    assert.equal(req.headers['anthropic-version'], '2023-06-01');
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers['user-agent'], 'opencode/2.5.1');
    const payload = JSON.parse(await read(req));
    seenRequests.push(payload);
    if (seenRequests.length === 1) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const events = [
        { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 6, output_tokens: 1 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Reading now.' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_read', name: 'read', input: {} } },
        { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"README.md"}' } },
        { type: 'content_block_stop', index: 1 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 4 } },
        { type: 'message_stop' },
      ];
      for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      res.end();
      return;
    }
    send(res, {
      id: 'msg_2', type: 'message', role: 'assistant',
      content: [{ type: 'thinking', thinking: 'Done' }, { type: 'text', text: 'Claude answer' }],
      stop_reason: 'end_turn', usage: { input_tokens: 7, output_tokens: 3 },
    });
  });
  const model = {
    id: 'claude', slot: 400, model: 'claude-test', baseUrl: `${upstream}/v1`, apiMode: 'anthropic',
    apiKey: 'claude-secret', headers: {}, spoofOpenCode: true, maxOutputTokens: 8192, supportsImages: true,
  };
  const router = await startRouter({ loadModels: () => [model] });
  t.after(router.close);
  const firstRequest = nativeBody('bridge-claude');
  firstRequest.request.systemInstruction = { parts: [{ text: 'System from IDE' }] };
  firstRequest.request.tools = [{ functionDeclarations: [{ name: 'read', parameters: { type: 'OBJECT', properties: { path: { type: 'STRING' } } } }] }];
  const streamText = await fetch(`${router.cloudUrl}/v1internal:streamGenerateContent?alt=sse`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(firstRequest),
  }).then(r => r.text());
  const mapped = streamText.split('\n').filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5)));
  const parts = mapped.flatMap(item => item.response.candidates[0].content.parts);
  assert.equal(parts.find(part => part.text)?.text, 'Reading now.');
  assert.deepEqual(parts.find(part => part.functionCall).functionCall, { name: 'read', args: { path: 'README.md' }, id: 'toolu_read' });
  assert.equal(seenRequests[0].model, 'claude-test');
  assert.equal(seenRequests[0].system, 'System from IDE');
  assert.equal(seenRequests[0].max_tokens, 8192);
  assert.equal(seenRequests[0].tools[0].name, 'read');
  assert.equal(seenRequests[0].tools[0].input_schema.type, 'object');

  const nextRequest = {
    ...firstRequest,
    request: {
      ...firstRequest.request,
      contents: [
        ...firstRequest.request.contents,
        { role: 'model', parts },
        { role: 'user', parts: [{ functionResponse: { name: 'read', id: 'toolu_read', response: { text: 'file body' } } }] },
      ],
    },
  };
  const reply = await fetch(`${router.cloudUrl}/v1internal:generateContent`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(nextRequest),
  }).then(r => r.json());
  assert.deepEqual(reply.response.candidates[0].content.parts, [
    { text: 'Done', thought: true },
    { text: 'Claude answer' },
  ]);
  assert.equal(reply.response.usageMetadata.totalTokenCount, 10);
  assert.equal(seenRequests[1].messages[2].content[0].type, 'tool_result');
  assert.equal(seenRequests[1].messages[2].content[0].tool_use_id, 'toolu_read');
});

test('Google failures are preserved and custom authorization failures never fall back', async t => {
  let googleCalls = 0;
  const google = await server(t, (_req, res) => { googleCalls++; send(res, { error: { message: 'Google quota exceeded' } }, 429); });
  let customCalls = 0;
  const custom = await server(t, (_req, res) => { customCalls++; send(res, { error: 'raw secret from untrusted provider' }, 401); });
  const router = await startRouter({ loadModels: () => [{ id: 'x', slot: 400, model: 'm', baseUrl: `${custom}/v1`, apiMode: 'chat', maxOutputTokens: 8192 }], cloudOrigin: google });
  t.after(router.close);
  const googleResponse = await fetch(`${router.cloudUrl}/v1internal:fetchAvailableModels`, { method: 'POST', body: '{}' });
  assert.equal(googleResponse.status, 429);
  assert.equal((await googleResponse.json()).error.message, 'Google quota exceeded');
  const customResponse = await fetch(`${router.cloudUrl}/v1internal:generateContent`, { method: 'POST', body: JSON.stringify(nativeBody('bridge-x')) });
  assert.equal(customResponse.status, 401);
  assert.match((await customResponse.json()).error.message, /raw secret/);
  assert.equal(customCalls, 1);
  assert.equal(googleCalls, 1);
});

test('Google placeholder model IDs stay on Google and custom slot collisions are reassigned', async t => {
  let googleGeneration = 0;
  const google = await server(t, async (req, res) => {
    if (req.url === '/v1internal:fetchAvailableModels') send(res, { models: { builtin: { model: 'MODEL_PLACEHOLDER_M400' } }, agentModelSorts: [{ groups: [{ modelIds: ['builtin'] }] }] });
    else { googleGeneration++; send(res, { google: true }); }
  });
  let customGeneration = 0;
  const custom = await server(t, async (_req, res) => { customGeneration++; send(res, { choices: [{ message: { content: 'Custom' }, finish_reason: 'stop' }] }); });
  const router = await startRouter({ loadModels: () => [{ id: 'x', slot: 400, model: 'm', baseUrl: `${custom}/v1`, apiMode: 'chat', maxOutputTokens: 8192 }], cloudOrigin: google });
  t.after(router.close);
  const catalog = await fetch(`${router.cloudUrl}/v1internal:fetchAvailableModels`, { method: 'POST', body: '{}' }).then(r => r.json());
  assert.equal(catalog.models.builtin.model, 'MODEL_PLACEHOLDER_M400');
  assert.equal(catalog.models['bridge-x'].model, 'MODEL_PLACEHOLDER_M599');
  const builtIn = await fetch(`${router.cloudUrl}/v1internal:generateContent`, { method: 'POST', body: JSON.stringify(nativeBody('MODEL_PLACEHOLDER_M400')) }).then(r => r.json());
  assert.equal(builtIn.google, true);
  const customResult = await fetch(`${router.cloudUrl}/v1internal:generateContent`, { method: 'POST', body: JSON.stringify(nativeBody('MODEL_PLACEHOLDER_M599')) }).then(r => r.json());
  assert.equal(customResult.response.candidates[0].content.parts[0].text, 'Custom');
  assert.equal(googleGeneration, 1);
  assert.equal(customGeneration, 1);
});

test('bridge rejects browser-origin requests, unknown paths, and removed custom models', async t => {
  const router = await startRouter({ loadModels: () => [] });
  t.after(router.close);
  assert.equal((await fetch(`${router.cloudUrl}/v1internal:fetchAvailableModels`, { headers: { origin: 'https://example.com' } })).status, 403);
  const origin = new URL(router.cloudUrl).origin;
  assert.equal((await fetch(`${origin}/v1internal:fetchAvailableModels`)).status, 403);
  assert.equal((await fetch(`${router.cloudUrl}/v1internal:generateContent`, { method: 'POST', body: JSON.stringify(nativeBody('bridge-removed')) })).status, 404);
});

test('provider redirects are not followed and cancellation aborts upstream work', async t => {
  let received = false;
  let redirectTargetCalled = false;
  let closePromise;
  const target = await server(t, (_req, res) => { redirectTargetCalled = true; send(res, {}); });
  const upstream = await server(t, async (req, res) => {
    await read(req);
    received = true;
    if (req.url.includes('/redirect/')) { res.writeHead(302, { location: `${target}/collect` }); res.end(); return; }
    closePromise = once(res, 'close');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"started"}}]}\n\n');
  });
  let prefix = 'redirect';
  const router = await startRouter({ loadModels: () => [{ id: 'x', slot: 400, model: 'm', baseUrl: `${upstream}/${prefix}/v1`, apiMode: 'chat', maxOutputTokens: 8192 }] });
  t.after(router.close);
  const redirected = await fetch(`${router.cloudUrl}/v1internal:generateContent`, { method: 'POST', body: JSON.stringify(nativeBody('bridge-x')) });
  assert.equal(redirected.status, 502);
  assert.equal(redirectTargetCalled, false);
  prefix = 'stream';
  const abort = new AbortController();
  const response = await fetch(`${router.cloudUrl}/v1internal:streamGenerateContent`, { method: 'POST', body: JSON.stringify(nativeBody('bridge-x')), signal: abort.signal });
  await response.body.getReader().read();
  abort.abort();
  assert.equal(received, true);
  await closePromise;
});

test('Google metadata falls back directly when the proxy gateway fails, without replaying generation', async t => {
  let directCalls = 0;
  const directServer = http.createServer(async (req, res) => {
    directCalls++;
    await read(req);
    send(res, { direct: true });
  });
  directServer.listen(0, '0.0.0.0');
  await once(directServer, 'listening');
  t.after(() => new Promise(resolve => { directServer.close(resolve); directServer.closeAllConnections(); }));
  // 127.0.0.2 bypasses the transport's 127.0.0.1 NO_PROXY entry so the proxy is exercised.
  const direct = `http://127.0.0.2:${directServer.address().port}`;
  let proxyCalls = 0;
  const proxy = await server(t, (req, res) => {
    proxyCalls++;
    req.resume();
    send(res, { error: 'proxy gateway failed' }, 502);
  });
  const options = { method: 'POST', body: Buffer.from('{}'), headers: { 'content-type': 'application/json' } };
  const metadata = await googleRequest(`${direct}/v1internal:loadCodeAssist`, options, proxy, true);
  assert.equal(metadata.statusCode, 200);
  const chunks = [];
  for await (const chunk of metadata) chunks.push(chunk);
  assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), { direct: true });
  assert.equal(proxyCalls, 1);
  assert.equal(directCalls, 1);

  const generation = await googleRequest(`${direct}/v1internal:generateContent`, options, proxy, false);
  assert.equal(generation.statusCode, 502);
  generation.resume();
  await once(generation, 'end');
  assert.equal(proxyCalls, 2);
  assert.equal(directCalls, 1);
});

test('Google metadata reports a routing failure when both proxy and direct fail', async t => {
  const directServer = http.createServer((req, res) => { req.resume(); send(res, { error: 'down' }, 503); });
  directServer.listen(0, '0.0.0.0');
  await once(directServer, 'listening');
  t.after(() => new Promise(resolve => { directServer.close(resolve); directServer.closeAllConnections(); }));
  const direct = `http://127.0.0.2:${directServer.address().port}`;
  const proxy = await server(t, (req, res) => { req.resume(); send(res, { error: 'proxy down' }, 502); });
  await assert.rejects(
    googleRequest(`${direct}/v1internal:loadCodeAssist`, { method: 'POST', body: Buffer.from('{}') }, proxy, true),
    error => error.code === 'EGOOGLEROUTE' && /proxy HTTP 502; direct HTTP 503/.test(error.message),
  );
});

test('Google account metadata failures are explained separately from provider failures', async t => {
  const dead = http.createServer((_req, res) => res.end());
  dead.listen(0, '127.0.0.1');
  await once(dead, 'listening');
  const deadOrigin = `http://127.0.0.1:${dead.address().port}`;
  await new Promise(resolve => { dead.close(resolve); });
  const diagnostics = [];
  const model = { id: 'x', slot: 400, model: 'm', baseUrl: `${deadOrigin}/v1`, apiMode: 'chat', maxOutputTokens: 8192 };
  const router = await startRouter({ loadModels: () => [model], cloudOrigin: deadOrigin, genaiOrigin: deadOrigin,
    onDiagnostic: message => diagnostics.push(message) });
  t.after(router.close);

  const metadata = await fetch(`${router.cloudUrl}/v1internal:loadCodeAssist`, { method: 'POST', body: '{}' });
  assert.equal(metadata.status, 502);
  const metadataBody = await metadata.json();
  assert.match(metadataBody.error.message, /Google account service is unreachable/);
  assert.doesNotMatch(metadataBody.error.message, /provider settings/);
  assert.ok(diagnostics.some(message => message.includes('Google account request failed')));

  const provider = await fetch(`${router.cloudUrl}/v1internal:generateContent`, { method: 'POST', body: JSON.stringify(nativeBody('bridge-x')) });
  assert.equal(provider.status, 502);
  const providerBody = await provider.json();
  assert.match(providerBody.error.message, /The provider connection failed or closed early/);
  assert.equal(providerBody.error.reason, 'EPROVIDERNETWORK');
});

test('a stalled event stream still times out and closes the provider connection', async t => {
  const upstream = await server(t, (req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"started"}}]}\n\n');
  });
  const model = { id: 'stall', model: 'm', apiMode: 'chat', baseUrl: upstream, timeoutMs: 300, maxOutputTokens: 8192 };
  const router = await startRouter({ loadModels: () => [model] });
  t.after(router.close);
  const guard = AbortSignal.timeout(5000);
  const response = await fetch(`${router.cloudUrl}/v1internal:streamGenerateContent`, { method: 'POST',
    body: JSON.stringify(nativeBody('bridge-stall')), signal: guard });
  assert.equal(response.status, 200);
  const events=(await response.text()).split('\n').filter(l=>l.startsWith('data:')).map(l=>JSON.parse(l.slice(5)));
  assert.equal(events[0].response.candidates[0].content.parts[0].text, 'started');
  assert.equal(events.at(-1).error.code, 502);
  assert.equal(events.some(e=>e.response?.candidates?.[0]?.finishReason==='STOP'), false);
  assert.equal(guard.aborted, false);
});

test('Responses sparse completion delivers preamble plus native tools and accepts their next-turn result', async t => {
  const requests=[];
  const provider=await server(t,async(req,res)=>{
    const payload=JSON.parse(await read(req));requests.push(payload);
    res.writeHead(200,{'content-type':'text/event-stream'});
    const events=requests.length===1 ? [
      {type:'response.output_text.delta',item_id:'m1',output_index:0,content_index:0,delta:'Checking now.'},
      {type:'response.output_item.added',output_index:1,item:{id:'fc1',type:'function_call',name:'read',call_id:'call1',arguments:'',status:'in_progress'}},
      {type:'response.function_call_arguments.delta',item_id:'fc1',output_index:1,delta:'{"path":"a.txt"}'},
      {type:'response.function_call_arguments.done',item_id:'fc1',output_index:1,arguments:'{"path":"a.txt"}'},
      {type:'response.completed',response:{status:'completed',output:[],usage:{input_tokens:2,output_tokens:3}}},
    ] : [
      {type:'response.output_text.delta',item_id:'m2',output_index:0,delta:'The result is 42.'},
      {type:'response.completed',response:{status:'completed',output:[],usage:{input_tokens:3,output_tokens:4}}},
    ];
    for(const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  const model={id:'sparse',slot:400,model:'m',baseUrl:`${provider}/v1`,apiMode:'responses',apiKey:'',headers:{},maxOutputTokens:8192};
  const router=await startRouter({loadModels:()=>[model]}); t.after(router.close);
  const decl={tools:[{functionDeclarations:[{name:'read',parameters:{type:'OBJECT',properties:{path:{type:'STRING'}}}}]}]};
  const firstRequest={model:'bridge-sparse',request:{...decl,contents:[{role:'user',parts:[{text:'Read the file.'}]}]}};
  const first=await fetch(`${router.cloudUrl}/v1internal:streamGenerateContent?alt=sse`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(firstRequest)}).then(r=>r.text());
  const mapped=first.split('\n').filter(l=>l.startsWith('data:')).map(l=>JSON.parse(l.slice(5)));
  const parts=mapped.flatMap(x=>x.response.candidates[0].content.parts);
  assert.equal(parts.find(p=>p.text)?.text,'Checking now.');
  assert.deepEqual(parts.find(p=>p.functionCall).functionCall,{name:'read',args:{path:'a.txt'},id:'call1'});
  const nextRequest={model:'bridge-sparse',request:{...decl,contents:[...firstRequest.request.contents,{role:'model',parts},{role:'user',parts:[{functionResponse:{name:'read',id:'call1',response:{text:'42'}}}]}]}};
  const next=await fetch(`${router.cloudUrl}/v1internal:streamGenerateContent?alt=sse`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(nextRequest)}).then(r=>r.text());
  assert.ok(next.includes('The result is 42.'));
  assert.ok(requests[1].input.some(x=>x.type==='function_call_output' && x.call_id==='call1'));
  assert.equal(requests.length,2);
});

test('reasoning-only provider output yields an explicit error with no fabricated text, tool, or retry', async t => {
  let calls=0;
  const provider=await server(t,async(req,res)=>{
    calls++;await read(req);
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.end(`data: ${JSON.stringify({type:'response.completed',response:{status:'completed',output:[{type:'reasoning',summary:[]}],usage:{input_tokens:10,output_tokens:188}}})}\n\n`);
  });
  const model={id:'empty',slot:400,model:'m',baseUrl:`${provider}/v1`,apiMode:'responses',apiKey:'',headers:{},maxOutputTokens:8192};
  const diagnostics=[];
  const router=await startRouter({loadModels:()=>[model],onDiagnostic:s=>diagnostics.push(s)});t.after(router.close);
  const text=await fetch(`${router.cloudUrl}/v1internal:streamGenerateContent?alt=sse`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(nativeBody('bridge-empty'))}).then(r=>r.text());
  const event=JSON.parse(text.split('\n').find(l=>l.startsWith('data:')).slice(5));
  assert.equal(event.error.code,502);assert.match(event.error.message,/no visible text or tool calls/i);
  assert.equal(event.response,undefined);assert.equal(calls,1);
  assert.match(diagnostics[0],/empty or reasoning-only/i);
});

test('optional OpenCode profile sends only the OpenCode User-Agent; arbitrary client headers stay blocked',()=>{
  const {providerHeaders}=require('../src/core/router.cjs');
  let h=providerHeaders({apiKey:'own-key',spoofOpenCode:true,headers:{'User-Agent':'another-client','x-normal':'value'}},Buffer.alloc(0));
  assert.equal(h['user-agent'],'opencode/2.5.1');assert.equal(h['x-normal'],'value');assert.equal(h.authorization,'Bearer own-key');
  h=providerHeaders({apiKey:'own-key',spoofOpenCode:false,headers:{'User-Agent':'opencode/2.5.1','x-normal':'value'}},Buffer.alloc(0));
  assert.equal(h['user-agent'],undefined);assert.equal(h['x-normal'],'value');
});


test('early-compaction opt-in leaves direct and relay Responses generation unchanged with no replay', async t => {
  const { RelayManager } = require('../src/core/relay-manager.cjs');
  const requests = [];
  const upstream = await server(t, async (req, res) => {
    requests.push(JSON.parse(await read(req)));
    send(res, { status: 'completed', output: [{ type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: 'Same ordinary answer' }] }], usage: { input_tokens: 100, output_tokens: 8 } });
  });
  const manager = new RelayManager({ loadCredentials: () => ({ apiKey: 'synthetic' }) });
  t.after(() => manager.close());
  const models = [false, true].flatMap((enabled, index) => [false, true].map((earlyCompaction, variant) => ({
    id: `context-${index}-${variant}`, profileId: `p${index}`, model: 'gpt-6.1-sol',
    baseUrl: `${upstream}/v1`, apiMode: 'responses', maxOutputTokens: 128000, reasoningEffort: 'max',
    contextWindow: 500000, earlyCompaction, apiKey: 'synthetic', relay: { enabled } })));
  const router = await startRouter({ loadModels: () => models, relayManager: manager });
  t.after(router.close);
  const replies = [];
  for (const model of models) {
    const response = await fetch(`${router.cloudUrl}/v1internal:generateContent`, { method: 'POST', body: JSON.stringify(nativeBody(`bridge-${model.id}`)) });
    assert.equal(response.status, 200);
    replies.push(await response.json());
  }
  assert.equal(requests.length, 4, 'One upstream call per explicit client request; no replay.');
  for (const request of requests) assert.deepEqual(request, requests[0]);
  for (const reply of replies) assert.deepEqual(reply, replies[0]);
  assert.equal(requests[0].max_output_tokens, 128000);
  assert.deepEqual(requests[0].reasoning, { effort: 'max' });
  assert.ok(requests[0].input.some(item => item.role === 'user'));
});

test('safe provider failure projection uses only allowlisted reason and phase values', () => {
  const { providerFailure } = require('../src/core/router.cjs');
  const projected = providerFailure({ code: 'EVIL_SECRET_https://private.invalid/token', message: 'Bearer private-secret', bridgePhase: 'private-phase' });
  assert.equal(projected.reason, 'EPROVIDERUNKNOWN');
  assert.doesNotMatch(projected.message, /EVIL|private|Bearer|https:/);
  assert.match(projected.message, /phase=routing/);
  const known = providerFailure({ code: 'EINVALIDTOOLARGUMENTS', message: 'private-secret', bridgePhase: 'stream' });
  assert.equal(known.reason, 'EINVALIDTOOLARGUMENTS'); assert.match(known.message, /phase=stream/);
  assert.doesNotMatch(known.message, /private-secret/);
});

test('mixed-case SSE MIME with BOM and CR framing reaches native text without replay', async t => {
  let calls = 0;
  const upstream = await server(t, async (req, res) => {
    calls++; await read(req);
    res.writeHead(200, { 'content-type': 'Text/Event-Stream; charset=UTF-8' });
    res.end('\uFEFFdata: {"choices":[{"delta":{"content":"Valid framed answer"}}]}\r\rdata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\r\rdata: [DONE]\r\r');
  });
  const router = await startRouter({ loadModels: () => [{ id: 'framing', model: 'm', baseUrl: `${upstream}/v1`, apiMode: 'chat', maxOutputTokens: 8192 }] }); t.after(router.close);
  const response = await fetch(`${router.cloudUrl}/v1internal:streamGenerateContent`, { method: 'POST', body: JSON.stringify(nativeBody('bridge-framing')) });
  const text = await response.text();
  assert.match(text, /Valid framed answer/); assert.match(text, /STOP/); assert.doesNotMatch(text, /"error"/); assert.equal(calls, 1);
});

test('malformed upstream SSE reports its safe cause without payload or fabricated STOP', async t => {
  let calls = 0;
  const diagnostics = [];
  const upstream = await server(t, async (req, res) => {
    calls++; await read(req); res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"private-key":not-json}\n\n');
  });
  const router = await startRouter({ loadModels: () => [{ id: 'malformed', model: 'm', baseUrl: `${upstream}/v1`, apiMode: 'chat', maxOutputTokens: 8192 }], onDiagnostic: message => diagnostics.push(message) }); t.after(router.close);
  const text = await fetch(`${router.cloudUrl}/v1internal:streamGenerateContent`, { method: 'POST', body: JSON.stringify(nativeBody('bridge-malformed')) }).then(r => r.text());
  assert.match(text, /EINVALIDPROVIDERJSON/); assert.doesNotMatch(text, /private-key|not-json|STOP/);
  assert.match(diagnostics[0], /phase=stream/); assert.doesNotMatch(diagnostics[0], /private-key/); assert.equal(calls, 1);
});

test('HTTP access and quota denials produce status-only diagnostics and no retry', async t => {
  for (const status of [401, 403, 429]) {
    let calls = 0; const diagnostics = [];
    const upstream = await server(t, async (req, res) => { calls++; await read(req); send(res, { error: { message: 'private-denial-detail' } }, status); });
    const router = await startRouter({ loadModels: () => [{ id: 'denied', model: 'm', baseUrl: `${upstream}/v1`, apiMode: 'chat', maxOutputTokens: 8192 }], onDiagnostic: message => diagnostics.push(message) }); t.after(router.close);
    const response = await fetch(`${router.cloudUrl}/v1internal:streamGenerateContent`, { method: 'POST', body: JSON.stringify(nativeBody('bridge-denied')) });
    assert.equal(response.status, status); assert.equal(calls, 1); assert.match(diagnostics[0], new RegExp(`HTTP ${status}`));
    assert.doesNotMatch(diagnostics[0], /private|http:\/\//); assert.match((await response.json()).error.message, /private-denial-detail/);
  }
});


test('compressed provider JSON and SSE decode incrementally with native output intact', async t => {
  const zlib = require('node:zlib');
  for (const [encoding, compress] of [['gzip', zlib.gzipSync], ['br', zlib.brotliCompressSync], ['deflate', zlib.deflateSync]]) {
    for (const stream of [true, false]) {
      const upstream = await server(t, async (req, res) => {
        await read(req);
        const text = stream ? 'data: {"choices":[{"delta":{"content":"Decoded answer"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'
          : JSON.stringify({ choices: [{ message: { content: 'Decoded answer' }, finish_reason: 'stop' }] });
        const compressed = compress(Buffer.from(text));
        res.writeHead(200, { 'content-type': stream ? 'TEXT/EVENT-STREAM; charset=UTF-8' : 'application/json', 'content-encoding': encoding, 'content-length': String(compressed.length) });
        for (const byte of compressed) res.write(Buffer.from([byte]));
        res.end();
      });
      const router = await startRouter({ loadModels: () => [{ id: 'encoded', model: 'm', baseUrl: `${upstream}/v1`, apiMode: 'chat', maxOutputTokens: 8192 }] }); t.after(router.close);
      const text = await fetch(`${router.cloudUrl}/v1internal:${stream ? 'streamGenerateContent' : 'generateContent'}`, { method: 'POST', body: JSON.stringify(nativeBody('bridge-encoded')) }).then(r => r.text());
      assert.match(text, /Decoded answer/); assert.match(text, /STOP/); assert.doesNotMatch(text, /"error"/);
    }
  }
});

test('invalid and unknown provider content encodings fail explicitly without replay', async t => {
  for (const encoding of ['gzip', 'unknown', '__proto__']) {
    let calls = 0;
    const upstream = await server(t, async (req, res) => { calls++; await read(req); res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': encoding }); res.end('private-invalid-compression'); });
    const router = await startRouter({ loadModels: () => [{ id: 'badencoding', model: 'm', baseUrl: `${upstream}/v1`, apiMode: 'chat', maxOutputTokens: 8192 }] }); t.after(router.close);
    const response = await fetch(`${router.cloudUrl}/v1internal:generateContent`, { method: 'POST', body: JSON.stringify(nativeBody('bridge-badencoding')) });
    assert.equal(response.status, 502); const body = await response.json();
    assert.equal(body.error.reason, 'EPROVIDERENCODING'); assert.doesNotMatch(body.error.message, /private-invalid/); assert.equal(calls, 1);
  }
});
