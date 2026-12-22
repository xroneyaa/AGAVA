'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { runDiagnostics } = require('../src/core/diagnostics.cjs');
const { toChatRequest, toResponsesRequest } = require('../src/core/protocol.cjs');
const { toAnthropicRequest } = require('../src/core/anthropic-protocol.cjs');

const MARKER = 'BRIDGE_DIAGNOSTIC_OK';
const ECHO = 'bridge_diagnostic_echo';
const SECRET = 'DO-NOT-EXPOSE-provider-secret-key-or-request';
const MODEL = Object.freeze({ model: 'fixture-model', apiMode: 'chat', baseUrl: 'https://fixture.invalid/v1',
  apiKey: SECRET, headers: Object.freeze({ 'x-private': SECRET }), maxOutputTokens: 8192,
  contextWindow: 128000, tokenParameter: 'auto', parameterMode: 'manual', temperature: 0.4,
  topP: 0.8, reasoningEffort: '', timeoutMs: 180000 });

function response(chunks, type = 'application/json', status = 200) {
  const stream = Readable.from(chunks.map(chunk => Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
  stream.statusCode = status;
  stream.headers = { 'content-type': type, 'x-secret': SECRET };
  return stream;
}

const json = data => response([JSON.stringify(data)]);
const sse = (events, split = false) => {
  const bytes = Buffer.from(events.map(event => `data: ${JSON.stringify(event)}\r\n\r\n`).join('') + 'data: [DONE]\r\n\r\n');
  return response(split ? [...bytes].map(byte => Buffer.from([byte])) : [bytes], 'Text/Event-Stream; charset=utf-8');
};
const chatText = (text = MARKER, finish = 'stop', usage) => ({ choices: [{ message: { content: text }, finish_reason: finish }], ...(usage ? { usage } : {}) });
const toolCall = (args = '{"value":42}', name = ECHO, id = 'call-fixture') => ({ id, type: 'function', function: { name, arguments: args } });
const chatTool = (preamble = '', calls = [toolCall()]) => ({ choices: [{ message: { content: preamble || null, tool_calls: calls }, finish_reason: 'tool_calls' }] });
const responsesText = (text = MARKER, usage) => ({ status: 'completed', output: [{ type: 'message', id: 'msg-fixture', content: [{ type: 'output_text', text }] }], ...(usage ? { usage } : {}) });
const responseCall = (args = '{"value":42}', name = ECHO) => ({ type: 'function_call', id: 'fc-fixture', call_id: 'call-fixture', name, arguments: args, status: 'completed' });
const responsesTool = (preamble = '') => ({ status: 'completed', output: [...(preamble ? [{ type: 'message', id: 'preamble-fixture', content: [{ type: 'output_text', text: preamble }] }] : []), responseCall()] });

function textFixture(mode, format, text = MARKER) {
  if (mode === 'chat') return format === 'json' ? json(chatText(text)) : sse([
    { choices: [{ delta: { content: text.slice(0, 3) } }] },
    { choices: [{ delta: { content: text.slice(3) } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
  ]);
  if (mode === 'anthropic') return format === 'json' ? json({
    type: 'message', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }],
    usage: { input_tokens: 4, output_tokens: 2 },
  }) : sse([
    { type: 'message_start', message: { type: 'message', role: 'assistant', content: [], usage: { input_tokens: 4, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(0, 3) } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(3) } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
    { type: 'message_stop' },
  ]);
  return format === 'json' ? json(responsesText(text)) : sse([
    { type: 'response.output_text.delta', output_index: 0, item_id: 'msg-fixture', delta: text.slice(0, 3) },
    { type: 'response.output_text.done', output_index: 0, item_id: 'msg-fixture', text },
    { type: 'response.completed', response: responsesText(text) },
  ]);
}

function toolFixture(mode, format, preamble = '') {
  if (mode === 'anthropic') {
    if (format === 'json') return json({
      type: 'message', role: 'assistant', stop_reason: 'tool_use',
      content: [
        ...(preamble ? [{ type: 'text', text: preamble }] : []),
        { type: 'tool_use', id: 'call-fixture', name: ECHO, input: { value: 42 } },
      ],
    });
    return sse([
      { type: 'message_start', message: { type: 'message', role: 'assistant', content: [], usage: { input_tokens: 4, output_tokens: 1 } } },
      ...(preamble ? [
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: preamble } },
        { type: 'content_block_stop', index: 0 },
      ] : []),
      { type: 'content_block_start', index: preamble ? 1 : 0, content_block: { type: 'tool_use', id: 'call-fixture', name: ECHO, input: {} } },
      { type: 'content_block_delta', index: preamble ? 1 : 0, delta: { type: 'input_json_delta', partial_json: '{"value":' } },
      { type: 'content_block_delta', index: preamble ? 1 : 0, delta: { type: 'input_json_delta', partial_json: '42}' } },
      { type: 'content_block_stop', index: preamble ? 1 : 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 3 } },
      { type: 'message_stop' },
    ]);
  }
  if (format === 'json') return json(mode === 'chat' ? chatTool(preamble) : responsesTool(preamble));
  if (mode === 'chat') return sse([
    ...(preamble ? [{ choices: [{ delta: { reasoning_content: 'Private fixture thought.' } }] }, { choices: [{ delta: { content: preamble } }] }] : []),
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-fixture', function: { name: ECHO, arguments: '{"value":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '42}' } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  ], true);
  // Regression fixture for local 0.1.8: terminal output can be empty after the
  // complete item/argument events. The protocol translator must retain the call.
  return sse([
    ...(preamble ? [{ type: 'response.output_text.delta', output_index: 0, item_id: 'preamble-fixture', delta: preamble }] : []),
    { type: 'response.output_item.added', output_index: 1, item: { ...responseCall(''), status: 'in_progress' } },
    { type: 'response.function_call_arguments.delta', item_id: 'fc-fixture', delta: '{"value":' },
    { type: 'response.function_call_arguments.delta', item_id: 'fc-fixture', delta: '42}' },
    { type: 'response.function_call_arguments.done', item_id: 'fc-fixture', arguments: '{"value":42}' },
    { type: 'response.output_item.done', output_index: 1, item: responseCall() },
    { type: 'response.completed', response: { status: 'completed', output: [] } },
  ], true);
}

function injected(reply, inspect = () => {}) {
  return async (model, native, stream, signal) => {
    const { payload: chat, names } = toChatRequest(native, model, stream);
    const payload = model.apiMode === 'anthropic' ? toAnthropicRequest(chat, model)
      : model.apiMode === 'responses' ? toResponsesRequest(chat) : chat;
    await inspect({ model, native, stream, signal, payload, names });
    return { response: await reply({ model, native, stream, signal, payload, names }), names };
  };
}

function assertSafe(report) {
  assert.equal(typeof report.ok, 'boolean');
  assert.equal(typeof report.summary, 'string');
  assert.ok(report.checks.length > 0 && report.checks.length <= 3);
  assert.ok(!JSON.stringify(report).includes(SECRET));
  assert.ok(!JSON.stringify(report).includes('fixture.invalid'));
  assert.ok(!JSON.stringify(report).includes('call-fixture'));
  assert.ok(!JSON.stringify(report).includes('Private fixture thought.'));
  for (const check of report.checks) {
    assert.equal(typeof check.name, 'string');
    assert.equal(typeof check.ok, 'boolean');
    assert.equal(typeof check.message, 'string');
    assert.ok(Number.isFinite(check.durationMs) && check.durationMs >= 0);
    assert.ok(Object.keys(check).every(key => ['name', 'ok', 'durationMs', 'status', 'format', 'finishReason', 'usage', 'category', 'message', 'detail', 'providerError'].includes(key)));
  }
}

test('diagnostics exports only runDiagnostics and does not eagerly load the router', () => {
  assert.deepEqual(Object.keys(require('../src/core/diagnostics.cjs')), ['runDiagnostics']);
  assert.equal(require.cache[require.resolve('../src/core/router.cjs')], undefined);
});

test('invalid model, kind and injection inputs fail without sending requests', async t => {
  for (const [model, options] of [
    [null, {}], [[], {}], [{ model: '' }, {}], [{ ...MODEL, apiMode: 'other' }, {}],
    [MODEL, { kind: SECRET }], [MODEL, { requestModel: SECRET }],
  ]) await t.test(JSON.stringify([typeof model, Object.keys(options)]), async () => {
    let calls = 0;
    const report = await runDiagnostics(model, { requestModel: async () => { calls++; }, ...options });
    assert.equal(calls, 0);
    assert.equal(report.ok, false);
    assert.equal(report.checks[0].category, 'invalid_input');
    assertSafe(report);
  });
});

test('text validates substantive JSON and SSE output through both existing protocols', async t => {
  for (const mode of ['chat', 'responses', 'anthropic']) for (const format of ['json', 'sse']) await t.test(`${mode} ${format}`, async () => {
    const original = { ...MODEL, apiMode: mode };
    const before = structuredClone(original);
    let calls = 0;
    const report = await runDiagnostics(original, { requestModel: injected(() => textFixture(mode, format), ({ model, native, stream, signal, payload }) => {
      calls++;
      assert.equal(stream, true);
      assert.equal(payload.stream, true);
      assert.ok(signal instanceof AbortSignal);
      assert.equal(signal.aborted, false);
      assert.ok(model.timeoutMs > 0 && model.timeoutMs <= 90000);
      assert.equal(model.maxOutputTokens, MODEL.maxOutputTokens);
      assert.equal(native.generationConfig.maxOutputTokens, 2048);
      assert.equal(payload[mode === 'responses' ? 'max_output_tokens' : 'max_tokens'], 2048);
      for (const key of ['baseUrl', 'headers', 'apiKey', 'apiMode', 'temperature', 'topP', 'reasoningEffort', 'parameterMode']) assert.deepEqual(model[key], original[key]);
    }) });
    assert.equal(report.ok, true);
    assert.equal(calls, 1);
    assert.deepEqual(original, before);
    assert.equal(report.checks[0].status, 200);
    assert.equal(report.checks[0].format, format);
    assert.equal(report.checks[0].finishReason, 'STOP');
    assertSafe(report);
  });
});

test('a smaller configured output budget is respected without adding sampling parameters', async () => {
  const report = await runDiagnostics({ ...MODEL, maxOutputTokens: 64 }, { kind: 'text', requestModel: injected(() => json(chatText()), ({ native }) => {
    assert.equal(native.generationConfig.maxOutputTokens, 64);
    assert.deepEqual(Object.keys(native.generationConfig), ['maxOutputTokens']);
  }) });
  assert.equal(report.ok, true);
});

test('JSON usage is projected to numeric native token counts only', async () => {
  const report = await runDiagnostics(MODEL, { requestModel: injected(() => json(chatText(MARKER, 'stop', {
    prompt_tokens: 8, completion_tokens: 4, total_tokens: 12, provider_secret: SECRET,
  }))) });
  assert.deepEqual(report.checks[0].usage, { promptTokenCount: 8, candidatesTokenCount: 4, totalTokenCount: 12 });
  assertSafe(report);
});

test('SSE usage following Chat completion is retained without leaking arbitrary fields', async () => {
  const report = await runDiagnostics(MODEL, { requestModel: injected(() => sse([
    { choices: [{ delta: { content: MARKER } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
    { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, secret: SECRET } },
  ])) });
  assert.equal(report.ok, true);
  assert.deepEqual(report.checks[0].usage, { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 });
  assertSafe(report);
});

test('Responses usage rejects strings, negatives and unsafe counts instead of echoing them', async () => {
  const report = await runDiagnostics({ ...MODEL, apiMode: 'responses' }, { requestModel: injected(() => json(responsesText(MARKER, {
    input_tokens: SECRET, output_tokens: -1, total_tokens: Number.MAX_SAFE_INTEGER + 1,
  }))) });
  assert.equal(report.ok, true);
  assert.equal(report.checks[0].usage, undefined);
  assertSafe(report);
});

test('HTTP 200 is insufficient for incorrect, empty or reasoning-only output', async t => {
  const fixtures = [
    ['chat', () => json(chatText(SECRET)), 'text_mismatch'],
    ['chat', () => json(chatText('')), 'empty_output'],
    ['chat', () => json({ choices: [{ message: { reasoning_content: SECRET }, finish_reason: 'stop' }] }), 'empty_output'],
    ['responses', () => json({ status: 'completed', output: [] }), 'empty_output'],
    ['chat', () => sse([{ choices: [{ delta: { reasoning_content: SECRET } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }]), 'empty_output'],
    ['responses', () => sse([{ type: 'response.completed', response: { status: 'completed', output: [{ type: 'reasoning', summary: [{ text: SECRET }] }] } }]), 'empty_output'],
    ['chat', () => json({ error: { message: SECRET } }), 'protocol'],
    ['chat', () => response([`{"bad": "${SECRET}"`]), 'protocol'],
    ['responses', () => json({ status: 'in_progress', output: [] }), 'protocol'],
  ];
  for (const [index, [mode, make, category]] of fixtures.entries()) await t.test(`${index} ${mode} ${category}`, async () => {
    let calls = 0;
    const report = await runDiagnostics({ ...MODEL, apiMode: mode }, { kind: 'sequence', requestModel: injected(() => { calls++; return make(); }) });
    assert.equal(report.ok, false);
    assert.equal(calls, 1);
    assert.equal(report.checks[0].category, category);
    assertSafe(report);
  });
});

test('truncation and safety finish reasons are reported as failures, not successful text', async t => {
  for (const [reason, finishReason, category] of [['length', 'MAX_TOKENS', 'incomplete'], ['content_filter', 'SAFETY', 'safety']]) await t.test(reason, async () => {
    const report = await runDiagnostics(MODEL, { requestModel: injected(() => json(chatText(MARKER, reason, { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 }))) });
    assert.equal(report.ok, false);
    assert.equal(report.checks[0].finishReason, finishReason);
    assert.equal(report.checks[0].category, category);
    assert.equal(report.checks[0].usage.totalTokenCount, 3);
    assertSafe(report);
  });
  for (const [reason, finishReason, category] of [['max_tokens', 'MAX_TOKENS', 'incomplete'], ['refusal', 'SAFETY', 'safety']]) await t.test(`anthropic ${reason}`, async () => {
    const report = await runDiagnostics({ ...MODEL, apiMode: 'anthropic' }, { requestModel: injected(() => json({
      type: 'message', role: 'assistant', stop_reason: reason,
      content: [{ type: 'text', text: MARKER }], usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
    })) });
    assert.equal(report.ok, false);
    assert.equal(report.checks[0].finishReason, finishReason);
    assert.equal(report.checks[0].category, category);
    assert.equal(report.checks[0].usage.totalTokenCount, 3);
    assertSafe(report);
  });
});

test('a stream must reach its protocol terminal event, not merely text or DONE', async t => {
  for (const [mode, make] of [
    ['chat', () => sse([{ choices: [{ delta: { content: MARKER } }] }])],
    ['responses', () => sse([{ type: 'response.output_text.delta', delta: MARKER }])],
    ['anthropic', () => sse([
      { type: 'message_start', message: { type: 'message', role: 'assistant', content: [], usage: {} } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: MARKER } },
    ])],
    ['chat', () => sse([])],
    ['anthropic', () => sse([])],
    ['anthropic', () => response(['data: {"type":"error","error":{"message":"' + SECRET + '"}}'], 'text/event-stream')],
    ['responses', () => response([`data: {"error":"${SECRET}"\n\n`], 'text/event-stream')],
  ]) await t.test(mode, async () => {
    const report = await runDiagnostics({ ...MODEL, apiMode: mode }, { requestModel: injected(make) });
    assert.equal(report.ok, false);
    assert.equal(report.checks[0].category, 'protocol');
    assertSafe(report);
  });
});

test('tools validates the single declared numeric echo with JSON and SSE in both modes', async t => {
  for (const mode of ['chat', 'responses', 'anthropic']) for (const format of ['json', 'sse']) await t.test(`${mode} ${format}`, async () => {
    let calls = 0;
    const report = await runDiagnostics({ ...MODEL, apiMode: mode }, { kind: 'tools', requestModel: injected(() => toolFixture(mode, format), ({ native, payload }) => {
      calls++;
      const declarations = native.tools.flatMap(group => group.functionDeclarations);
      assert.equal(declarations.length, 1);
      assert.equal(declarations[0].name, ECHO);
      assert.deepEqual(declarations[0].parameters, { type: 'object', properties: { value: { type: 'number', enum: [42] } }, required: ['value'], additionalProperties: false });
      assert.deepEqual(native.toolConfig.functionCallingConfig.allowedFunctionNames, [ECHO]);
      assert.equal(native.toolConfig.functionCallingConfig.mode, 'ANY');
      assert.equal(payload.tools.length, 1);
      assert.equal(payload.tool_choice[mode === 'chat' ? 'function' : 'name']?.name ?? payload.tool_choice.name, ECHO);
    }) });
    assert.equal(report.ok, true);
    assert.equal(calls, 1);
    assert.equal(report.checks[0].name, 'tools');
    assert.equal(report.checks[0].format, format);
    assertSafe(report);
  });
});

test('malformed, undeclared and semantically invalid calls never run a tool or trigger followup', async t => {
  const fixtures = [
    [() => json(chatTool('', [toolCall('{')])), 'protocol'],
    [() => json(chatTool('', [toolCall('   ')])), 'protocol'],
    [() => json(chatTool('', [toolCall('{"command":"' + SECRET + '"}', 'run_shell')])), 'protocol'],
    [() => json(chatTool('', [toolCall('{"value":"42"}')])), 'tool_mismatch'],
    [() => json(chatTool('', [toolCall('{"value":41}')])), 'tool_mismatch'],
    [() => json(chatTool('', [toolCall('{"value":42,"command":"' + SECRET + '"}')])), 'tool_mismatch'],
    [() => json(chatTool('', [toolCall(), toolCall('{"value":42}', ECHO, 'call-other')])), 'tool_mismatch'],
    [() => json(chatTool('', [toolCall('{}')])), 'tool_mismatch'],
    [() => json(chatText('I will run ' + SECRET)), 'tool_mismatch'],
    [() => sse([{ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: ECHO, arguments: '{"value":' } }] } }] }]), 'protocol'],
    [() => json({ choices: [{ message: { tool_calls: [toolCall()] }, finish_reason: 'length' }] }), 'protocol'],
  ];
  for (const [index, [make, category]] of fixtures.entries()) await t.test(`${index} ${category}`, async () => {
    let calls = 0;
    const report = await runDiagnostics(MODEL, { kind: 'tools', requestModel: injected(() => { calls++; return make(); }) });
    assert.equal(report.ok, false);
    assert.equal(calls, 1);
    assert.equal(report.checks[0].category, category);
    assertSafe(report);
  });
});

test('sequence makes at most three requests and preserves preamble, call ID and numeric result history', async t => {
  for (const mode of ['chat', 'responses', 'anthropic']) for (const format of ['json', 'sse']) await t.test(`${mode} ${format}`, async () => {
    let calls = 0;
    const signals = [];
    const report = await runDiagnostics({ ...MODEL, apiMode: mode }, { kind: 'sequence', requestModel: injected(({ native, payload, signal }) => {
      signals.push(signal);
      calls++;
      if (calls === 1) return textFixture(mode, format);
      if (calls === 2) {
        assert.equal(native.toolConfig.functionCallingConfig.mode, 'AUTO');
        return toolFixture(mode, format, 'Проверяю 👋.');
      }
      assert.equal(calls, 3);
      assert.equal(native.toolConfig.functionCallingConfig.mode, 'NONE');
      assert.equal(native.contents.length, 3);
      const parts = native.contents[1].parts;
      assert.equal(parts.filter(part => part.functionCall).length, 1);
      assert.equal(parts.filter(part => !part.thought).map(part => part.text || '').join(''), 'Проверяю 👋.');
      const call = parts.find(part => part.functionCall).functionCall;
      assert.deepEqual(call, { name: ECHO, args: { value: 42 }, id: 'call-fixture' });
      assert.deepEqual(native.contents[2].parts[0], { functionResponse: { name: ECHO, id: 'call-fixture', response: { value: 42 } } });
      if (mode === 'chat') {
        const assistant = payload.messages.find(message => message.tool_calls);
        const result = payload.messages.find(message => message.role === 'tool');
        assert.equal(assistant.content, 'Проверяю 👋.');
        assert.equal(result.tool_call_id, assistant.tool_calls[0].id);
        assert.equal(result.content, '{"value":42}');
      } else if (mode === 'anthropic') {
        assert.equal(payload.max_tokens, 2048);
        const assistant = payload.messages.find(message => Array.isArray(message.content) && message.content.some(block => block.type === 'tool_use'));
        const callUse = assistant.content.find(block => block.type === 'tool_use');
        const result = payload.messages.find(message => message.role === 'user' && Array.isArray(message.content) && message.content.some(block => block.type === 'tool_result'));
        assert.equal(callUse.id, 'call-fixture');
        assert.equal(result.content[0].type, 'tool_result');
        assert.equal(result.content[0].tool_use_id, 'call-fixture');
        assert.equal(result.content[0].content, '{"value":42}');
      } else {
        assert.equal(payload.store, false);
        const callItem = payload.input.find(item => item.type === 'function_call');
        const outputItem = payload.input.find(item => item.type === 'function_call_output');
        assert.equal(callItem.call_id, 'call-fixture');
        assert.equal(outputItem.call_id, callItem.call_id);
        assert.equal(outputItem.output, '{"value":42}');
      }
      return textFixture(mode, format, '42');
    }) });
    assert.equal(report.ok, true);
    assert.equal(calls, 3);
    assert.ok(signals.every(signal => signal === signals[0]));
    assert.deepEqual(report.checks.map(check => check.name), ['text', 'tools', 'sequence']);
    assert.ok(report.checks.every(check => check.ok));
    assertSafe(report);
  });
});

test('sequence requires a visible preamble, not just reasoning or a tool call', async t => {
  for (const mode of ['chat', 'responses', 'anthropic']) for (const format of ['json', 'sse']) await t.test(`${mode} ${format}`, async () => {
    let calls = 0;
    const report = await runDiagnostics({ ...MODEL, apiMode: mode }, { kind: 'sequence', requestModel: injected(() => ++calls === 1 ? textFixture(mode, format) : toolFixture(mode, format)) });
    assert.equal(report.ok, false);
    assert.equal(calls, 2);
    assert.equal(report.checks[1].category, 'preamble_missing');
    assertSafe(report);
  });
});

test('sequence rejects text after a tool even when the translator delays emitting the call', async t => {
  const fixtures = [
    ['chat', () => sse([
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-fixture', function: { name: ECHO, arguments: '{"value":42}' } }] } }] },
      { choices: [{ delta: { content: 'Too late.' } }] },
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    ])],
    ['responses', () => sse([
      { type: 'response.output_item.added', output_index: 0, item: responseCall() },
      { type: 'response.output_text.delta', output_index: 1, item_id: 'late-text', delta: 'Too late.' },
      { type: 'response.completed', response: { status: 'completed', output: [] } },
    ])],
    ['responses', () => sse([
      { type: 'response.output_item.added', item: responseCall() },
      { type: 'response.output_text.delta', item_id: 'late-text', delta: 'Too late.' },
      { type: 'response.completed', response: { status: 'completed', output: [] } },
    ])],
    ['responses', () => sse([
      { type: 'response.completed', response: { status: 'completed', output: [responseCall(), { type: 'message', id: 'late-text', content: [{ type: 'output_text', text: 'Too late.' }] }] } },
    ])],
  ];
  for (const [index, [mode, make]] of fixtures.entries()) await t.test(`${index} ${mode}`, async () => {
    let calls = 0;
    const report = await runDiagnostics({ ...MODEL, apiMode: mode }, { kind: 'sequence', requestModel: injected(() => ++calls === 1 ? textFixture(mode, 'json') : make()) });
    assert.equal(report.ok, false);
    assert.equal(calls, 2);
    assert.equal(report.checks[1].category, 'preamble_missing');
    assertSafe(report);
  });
});

test('sequence validates the final answer and stops without retrying a failed last turn', async () => {
  let calls = 0;
  const report = await runDiagnostics(MODEL, { kind: 'sequence', requestModel: injected(() => {
    calls++;
    if (calls === 1) return textFixture('chat', 'json');
    if (calls === 2) return toolFixture('chat', 'json', 'Checking.');
    return json(chatText(SECRET));
  }) });
  assert.equal(report.ok, false);
  assert.equal(calls, 3);
  assert.equal(report.checks[2].category, 'answer_mismatch');
  assertSafe(report);
});

test('401, 403 and 429 stop at any sequence stage and redact error bodies without changing compatibility flags', async t => {
  for (const status of [401, 403, 429]) for (const failAt of [1, 2, 3]) await t.test(`${status} stage ${failAt}`, async () => {
    let calls = 0;
    const denied = new Readable({ read() { this.push(Buffer.from(JSON.stringify({ error: { code: 'access_error', message: `Denied for ${SECRET}` } }))); this.push(null); } });
    denied.statusCode = status;
    denied.headers = { 'content-type': 'application/json' };
    const before = structuredClone(MODEL);
    const report = await runDiagnostics(MODEL, { kind: 'sequence', requestModel: injected(({ model }) => {
      calls++;
      assert.equal(model.apiKey, MODEL.apiKey);
      assert.equal(model.headers, MODEL.headers);
      assert.equal(model.baseUrl, MODEL.baseUrl);
      assert.equal(model.spoofOpenCode, MODEL.spoofOpenCode);
      if (calls === failAt) return denied;
      return calls === 1 ? textFixture('chat', 'json') : toolFixture('chat', 'json', 'Checking.');
    }) });
    assert.equal(report.ok, false);
    assert.equal(calls, failAt);
    assert.equal(report.checks.length, failAt);
    assert.equal(report.checks.at(-1).status, status);
    assert.equal(report.checks.at(-1).category, status === 429 ? 'rate_limit' : 'authentication');
    assert.match(report.checks.at(-1).detail, /access_error/);
    assert.match(report.checks.at(-1).detail, /\[REDACTED\]/);
    assert.equal(denied.destroyed, true);
    assert.deepEqual(MODEL, before);
    assertSafe(report);
  });
});

test('diagnostics returns full sanitized HTTP 503 JSON and HTML/plain error details up to ~1500 chars', async () => {
  const longReason = 'Service temporarily paused: ' + 'detail '.repeat(300) + `Bearer ${SECRET} sk-test-secret-123456`;
  const report = await runDiagnostics(MODEL, { kind: 'text', requestModel: injected(() => response([
    JSON.stringify({ error: { message: longReason, type: 'service_paused', code: 'service_paused' } }),
  ], 'application/json', 503)) });
  assert.equal(report.ok, false);
  assert.equal(report.checks[0].status, 503);
  assert.equal(report.checks[0].providerError.code, 'service_paused');
  assert.equal(report.checks[0].providerError.type, 'service_paused');
  assert.ok(report.checks[0].providerError.message.length <= 1500);
  assert.match(report.checks[0].detail, /HTTP 503 \(service_paused\): Service temporarily paused/);
  assert.doesNotMatch(report.checks[0].detail, /sk-test-secret/);
  assertSafe(report);

  const htmlReport = await runDiagnostics(MODEL, { kind: 'text', requestModel: injected(() => response([
    `<html><body><h1>502 Bad Gateway</h1><p>Upstream down key=${SECRET}</p></body></html>`,
  ], 'text/html', 502)) });
  assert.equal(htmlReport.ok, false);
  assert.match(htmlReport.checks[0].detail, /HTTP 502: 502 Bad Gateway Upstream down/);
  assert.doesNotMatch(htmlReport.checks[0].detail, /<html>/);
  assertSafe(htmlReport);
});

test('redirects and other HTTP errors fail closed without alternate routes or body logging', async t => {
  for (const status of [302, 400, 404, 408, 500, 503]) await t.test(String(status), async () => {
    let calls = 0;
    const report = await runDiagnostics(MODEL, { kind: 'sequence', requestModel: injected(() => {
      calls++;
      return response([SECRET], 'text/plain', status);
    }) });
    assert.equal(calls, 1);
    assert.equal(report.ok, false);
    assert.equal(report.checks[0].status, status);
    assert.equal(report.checks[0].category, 'http');
    assertSafe(report);
  });
});

test('numeric auth and quota errors in an HTTP 200 stream also stop all diagnostics', async t => {
  for (const [mode, event, status] of [
    ['chat', { error: { status: 401, message: SECRET } }, 401],
    ['chat', { error: { code: 429, message: SECRET } }, 429],
    ['responses', { type: 'response.failed', response: { error: { statusCode: 403, message: SECRET } } }, 403],
  ]) await t.test(`${mode} ${status}`, async () => {
    let calls = 0;
    const report = await runDiagnostics({ ...MODEL, apiMode: mode }, { kind: 'sequence', requestModel: injected(() => { calls++; return sse([event]); }) });
    assert.equal(report.ok, false);
    assert.equal(calls, 1);
    assert.equal(report.checks[0].status, status);
    assert.equal(report.checks[0].category, status === 429 ? 'rate_limit' : 'authentication');
    assertSafe(report);
  });
});

test('request exceptions are sanitized and classified without replaying', async t => {
  const failures = [
    [{ statusCode: 401 }, 'authentication'], [{ status: 403 }, 'authentication'],
    [{ response: { statusCode: 429, body: SECRET } }, 'rate_limit'],
    [{ statusCode: 403, body: 'unrelated denied body' }, 'authentication'],
    [{ code: 'ECONNRESET' }, 'network'], [{ code: 'ETIMEDOUT' }, 'timeout'],
    [{ name: 'AbortError' }, 'timeout'], [{ code: SECRET }, 'network'],
    [{ statusCode: 400, body: '{"error":{"message":"User location is not supported for the API use."}}' }, 'location'],
    [{ statusCode: 403, body: '{"error":{"reason":"unsupported_location"}}' }, 'location'],
    [{ statusCode: 403, body: 'Your location is not eligible for this service.' }, 'location'],
    [{ statusCode: 403, locationRestricted: true }, 'location'],
  ];
  for (const [props, category] of failures) await t.test(category, async () => {
    let calls = 0;
    const report = await runDiagnostics(MODEL, { kind: 'sequence', requestModel: async () => {
      calls++;
      throw Object.assign(new Error(SECRET), props);
    } });
    assert.equal(calls, 1);
    assert.equal(report.ok, false);
    assert.equal(report.checks[0].category, category);
    assertSafe(report);
  });
});

test('a never-resolving injected request is bounded by 90 seconds even when it ignores abort', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  let signal;
  let settled = false;
  const pending = runDiagnostics({ ...MODEL, timeoutMs: 600000 }, { kind: 'sequence', requestModel: async (_model, _native, _stream, received) => {
    calls++;
    signal = received;
    return new Promise(() => {});
  } }).then(report => { settled = true; return report; });
  t.mock.timers.tick(89900);
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(100);
  const report = await pending;
  assert.equal(report.ok, false);
  assert.equal(calls, 1);
  assert.equal(signal.aborted, true);
  assert.equal(report.checks[0].category, 'timeout');
  assertSafe(report);
});

test('the shared deadline is not reset between successful requests', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const report = await runDiagnostics(MODEL, { kind: 'sequence', requestModel: injected(() => {
    calls++;
    t.mock.timers.tick(30000);
    if (calls === 1) return textFixture('chat', 'json');
    if (calls === 2) return toolFixture('chat', 'json', 'Checking.');
    return textFixture('chat', 'json', '42');
  }) });
  assert.equal(report.ok, false);
  assert.equal(calls, 3);
  assert.equal(report.checks[2].category, 'timeout');
  assertSafe(report);
});

test('a shorter model timeout aborts an ongoing stream and destroys its response', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let started;
  const reading = new Promise(resolve => { started = resolve; });
  const stalled = new Readable({ read() { this.push(Buffer.from(`data: ${JSON.stringify({ choices: [{ delta: { content: MARKER } }] })}\n\n`)); started(); this._read = () => {}; } });
  stalled.statusCode = 200;
  stalled.headers = { 'content-type': 'text/event-stream' };
  const pending = runDiagnostics({ ...MODEL, timeoutMs: 50 }, { requestModel: injected(() => stalled) });
  await reading;
  t.mock.timers.tick(50);
  const report = await pending;
  assert.equal(report.ok, false);
  assert.equal(report.checks[0].category, 'timeout');
  assert.equal(stalled.destroyed, true);
  assertSafe(report);
});

test('a late response after timeout is closed, not consumed or used for further requests', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let release;
  let calls = 0;
  const pending = runDiagnostics({ ...MODEL, timeoutMs: 25 }, { kind: 'sequence', requestModel: () => {
    calls++;
    return new Promise(resolve => { release = resolve; });
  } });
  t.mock.timers.tick(25);
  const report = await pending;
  const late = json(chatText());
  release({ response: late, names: new Map() });
  await Promise.resolve();
  assert.equal(late.destroyed, true);
  assert.equal(calls, 1);
  assert.equal(report.checks[0].category, 'timeout');
  assertSafe(report);
});

test('the default request implementation is loaded lazily and delegates to providerRequest', async t => {
  const router = require('../src/core/router.cjs');
  const stub = t.mock.method(router, 'providerRequest', injected(({ model }) => textFixture(model.apiMode, 'json')));
  const report = await runDiagnostics(MODEL, { kind: 'text' });
  assert.equal(report.ok, true);
  assert.equal(stub.mock.callCount(), 1);
  const args = stub.mock.calls[0].arguments;
  assert.equal(args[0].baseUrl, MODEL.baseUrl);
  assert.equal(args[0].apiKey, MODEL.apiKey);
  assert.equal(args[2], true);
  assert.ok(args[3] instanceof AbortSignal);
  assertSafe(report);
});

test('oversized JSON and SSE diagnostic bodies fail with a fixed protocol message', async t => {
  for (const format of ['json', 'sse']) await t.test(format, async () => {
    const bytes = Buffer.alloc(4 * 1024 * 1024 + 1, 'x');
    const report = await runDiagnostics(MODEL, { requestModel: injected(() => response([bytes], format === 'sse' ? 'text/event-stream' : 'application/json')) });
    assert.equal(report.ok, false);
    assert.equal(report.checks[0].category, 'protocol');
    assertSafe(report);
  });
});
