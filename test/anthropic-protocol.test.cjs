'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  ANTHROPIC_VERSION,
  DEFAULT_MAX_TOKENS,
  anthropicHeaders,
  toAnthropicRequest,
  fromAnthropicResponse,
  AnthropicStreamTranslator,
  mapStopReason,
} = require('../src/core/anthropic-protocol.cjs');

const names = new Map([['read_file', 'read_file'], ['view_image', 'view_image']]);
const model = { model: 'claude-test', maxOutputTokens: 4096 };

test('anthropicHeaders sends x-api-key, anthropic-version, OpenCode User-Agent, and preserves custom headers', () => {
  const body = Buffer.from('{}');
  const headers = anthropicHeaders({
    apiKey: 'sk-ant-test',
    spoofOpenCode: true,
    headers: { 'x-custom': 'value', 'User-Agent': 'ignored-client' },
  }, body);
  assert.equal(headers['x-api-key'], 'sk-ant-test');
  assert.equal(headers['anthropic-version'], ANTHROPIC_VERSION);
  assert.equal(headers['anthropic-version'], '2023-06-01');
  assert.equal(headers['content-type'], 'application/json');
  assert.equal(headers['user-agent'], 'opencode/2.5.1');
  assert.equal(headers['x-custom'], 'value');
  assert.equal(headers['content-length'], String(body.length));
  assert.equal(headers.authorization, undefined);
  const plain = anthropicHeaders({ apiKey: 'k', spoofOpenCode: false, headers: {} }, Buffer.from('{}'));
  assert.equal(plain['user-agent'], undefined);
});

test('toAnthropicRequest maps system, messages, text/images, tools, tool_choice, and max_tokens', () => {
  const request = toAnthropicRequest({
    model: 'claude-test',
    stream: true,
    messages: [
      { role: 'system', content: 'System A' },
      { role: 'developer', content: [{ type: 'text', text: 'System B' }] },
      { role: 'user', content: [
        { type: 'text', text: 'Look' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } },
      ] },
      { role: 'assistant', content: 'Working', tool_calls: [
        { id: 'call_a', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } },
        { id: 'call_b', type: 'function', function: { name: 'view_image', arguments: '{"path":"b.png"}' } },
      ] },
      { role: 'tool', tool_call_id: 'call_a', content: 'a-data' },
      { role: 'tool', tool_call_id: 'call_b', content: 'b-data' },
      { role: 'user', content: [{ type: 'text', text: 'Compare' }, { type: 'image_url', image_url: 'data:image/jpeg;base64,BBBB' }] },
    ],
    tools: [{ type: 'function', function: { name: 'read_file', description: 'Read', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }],
    tool_choice: { type: 'function', function: { name: 'read_file' } },
    max_completion_tokens: 1234,
    temperature: 0.2,
    top_p: 0.9,
  }, model);
  assert.equal(request.model, 'claude-test');
  assert.equal(request.stream, true);
  assert.equal(request.system, 'System A\n\nSystem B');
  assert.equal(request.max_tokens, 1234);
  assert.equal(request.temperature, 0.2);
  assert.equal(request.top_p, 0.9);
  assert.equal(request.tools.length, 1);
  assert.equal(request.tools[0].name, 'read_file');
  assert.equal(request.tools[0].description, 'Read');
  assert.deepEqual(request.tools[0].input_schema, { type: 'object', properties: { path: { type: 'string' } } });
  assert.deepEqual(request.tool_choice, { type: 'tool', name: 'read_file' });
  assert.equal(request.messages.length, 3);
  assert.equal(request.messages[0].role, 'user');
  assert.deepEqual(request.messages[0].content, [
    { type: 'text', text: 'Look' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AQID' } },
  ]);
  assert.equal(request.messages[1].role, 'assistant');
  assert.deepEqual(request.messages[1].content, [
    { type: 'text', text: 'Working' },
    { type: 'tool_use', id: 'call_a', name: 'read_file', input: { path: 'a.txt' } },
    { type: 'tool_use', id: 'call_b', name: 'view_image', input: { path: 'b.png' } },
  ]);
  assert.equal(request.messages[2].role, 'user');
  assert.deepEqual(request.messages[2].content, [
    { type: 'tool_result', tool_use_id: 'call_a', content: 'a-data' },
    { type: 'tool_result', tool_use_id: 'call_b', content: 'b-data' },
    { type: 'text', text: 'Compare' },
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'BBBB' } },
  ]);
});

test('Anthropic thinking effort uses adaptive mode and provider output_config mapping', () => {
  const { toAnthropicRequest } = require('../src/core/anthropic-protocol.cjs');
  for (const [effort, expected] of [['low', 'low'], ['medium', 'medium'], ['high', 'high'], ['xhigh', 'max']]) {
    const request = toAnthropicRequest({ model: 'claude-test', messages: [{ role: 'user', content: 'Think' }], max_tokens: 1000, reasoning_effort: effort }, { supportsThinking: true });
    assert.deepEqual(request.thinking, { type: 'adaptive' });
    assert.deepEqual(request.output_config, { effort: expected });
  }
});

test('toAnthropicRequest orders parallel tool_results before attachments across separate messages and uses safe max_tokens default', () => {
  const request = toAnthropicRequest({
    model: 'claude-test',
    messages: [
      { role: 'user', content: 'Go' },
      { role: 'assistant', content: null, tool_calls: [
        { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{}' } },
        { id: 'call_2', type: 'function', function: { name: 'read_file', arguments: '{}' } },
      ] },
      { role: 'tool', tool_call_id: 'call_1', content: [{ type: 'text', text: 'one' }, { type: 'image_url', image_url: 'data:image/png;base64,AAAA' }] },
      { role: 'user', content: [{ type: 'image_url', image_url: 'data:image/png;base64,CCCC' }] },
      { role: 'tool', tool_call_id: 'call_2', content: 'two' },
    ],
  }, model);
  assert.equal(request.max_tokens, DEFAULT_MAX_TOKENS);
  assert.equal(request.messages.length, 3);
  assert.equal(request.messages[2].role, 'user');
  assert.deepEqual(request.messages[2].content.map(block => block.type), ['tool_result', 'tool_result', 'image']);
  assert.equal(request.messages[2].content[0].tool_use_id, 'call_1');
  assert.equal(request.messages[2].content[1].tool_use_id, 'call_2');
  assert.deepEqual(request.messages[2].content[0].content, [
    { type: 'text', text: 'one' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
  ]);
  assert.equal(request.messages[2].content[2].source.data, 'CCCC');
});

test('toAnthropicRequest rejects orphan, incomplete and duplicate tool_use/tool_result history with ETOOLHISTORY', () => {
  assert.throws(() => toAnthropicRequest({ model: 'claude-test', messages: [
    { role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
    { role: 'user', content: 'interrupt' },
    { role: 'tool', tool_call_id: 'a', content: 'late' },
  ] }, model), error => error.code === 'ETOOLHISTORY');
  assert.throws(() => toAnthropicRequest({ model: 'claude-test', messages: [
    { role: 'tool', tool_call_id: 'orphan', content: 'no call' },
  ] }, model), error => error.code === 'ETOOLHISTORY');
  assert.throws(() => toAnthropicRequest({ model: 'claude-test', messages: [
    { role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
  ] }, model), error => error.code === 'ETOOLHISTORY');
});

test('toAnthropicRequest validates tool arguments and missing required fields', () => {
  assert.throws(() => toAnthropicRequest(null), { code: 'EPROVIDERFORMAT' });
  assert.throws(() => toAnthropicRequest({
    model: 'claude-test',
    messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'c', type: 'function', function: { name: 'read_file', arguments: '{' } }] }],
  }), { code: 'EINVALIDTOOLARGUMENTS' });
  assert.throws(() => toAnthropicRequest({
    model: 'claude-test',
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: 'file:///secret' }] }],
  }), { code: 'EATTACHMENTFORMAT' });
  assert.throws(() => toAnthropicRequest({
    model: 'claude-test',
    messages: [{ role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'read_file', arguments: '{}' } }] }],
  }), { code: 'EINVALIDTOOLARGUMENTS' });
});

test('fromAnthropicResponse maps text, thinking, tool_use, stop reasons, and usage', () => {
  const response = fromAnthropicResponse({
    type: 'message',
    content: [
      { type: 'thinking', thinking: 'Plan it' },
      { type: 'text', text: 'Checking.' },
      { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'a.txt' } },
    ],
    stop_reason: 'tool_use',
    usage: { input_tokens: 8, output_tokens: 5 },
  }, names);
  assert.equal(response.candidates[0].finishReason, 'STOP');
  assert.deepEqual(response.candidates[0].content.parts, [
    { text: 'Plan it', thought: true },
    { text: 'Checking.' },
    { functionCall: { name: 'read_file', args: { path: 'a.txt' }, id: 'toolu_1' } },
  ]);
  assert.deepEqual(response.usageMetadata, { promptTokenCount: 8, candidatesTokenCount: 5, totalTokenCount: 13 });
  assert.equal(mapStopReason('max_tokens'), 'MAX_TOKENS');
  assert.equal(mapStopReason('refusal'), 'SAFETY');
  assert.equal(mapStopReason('end_turn'), 'STOP');
});

test('fromAnthropicResponse rejects empty, reasoning-only, undeclared, duplicate and incomplete tool calls', () => {
  assert.throws(() => fromAnthropicResponse({ type: 'message', content: [], stop_reason: 'end_turn' }, names), { code: 'EEMPTYPROVIDEROUTPUT' });
  assert.throws(() => fromAnthropicResponse({ type: 'message', content: [{ type: 'thinking', thinking: 'only' }], stop_reason: 'end_turn' }, names), { code: 'EEMPTYPROVIDEROUTPUT' });
  assert.throws(() => fromAnthropicResponse({ type: 'message', content: [{ type: 'tool_use', id: 't', name: 'other', input: {} }], stop_reason: 'tool_use' }, names), { code: 'EUNDECLAREDPROVIDERTOOL' });
  assert.throws(() => fromAnthropicResponse({ type: 'message', content: [
    { type: 'tool_use', id: 'dup', name: 'read_file', input: {} },
    { type: 'tool_use', id: 'dup', name: 'read_file', input: {} },
  ], stop_reason: 'tool_use' }, names), { code: 'EDUPLICATETOOLCALL' });
  assert.throws(() => fromAnthropicResponse({ type: 'message', content: [{ type: 'tool_use', id: 't', name: 'read_file', input: {} }], stop_reason: 'max_tokens' }, names), { code: 'EINCOMPLETETOOLCALL' });
  assert.throws(() => fromAnthropicResponse({ type: 'error', error: { type: 'invalid_request_error', status: 400, message: 'bad' } }, names), error => error.code === 'PROVIDERFAILED' || error.code === 'EPROVIDERFAILED');
  assert.throws(() => fromAnthropicResponse({ error: { type: 'overloaded_error', message: 'busy' } }, names), { code: 'EPROVIDERFAILED' });
  const refused = fromAnthropicResponse({ type: 'message', content: [{ type: 'text', text: 'Refused' }], stop_reason: 'refusal' }, names);
  assert.equal(refused.candidates[0].finishReason, 'SAFETY');
});

test('AnthropicStreamTranslator handles text, thinking, parallel tool_use JSON deltas, usage and terminal event', () => {
  const translator = new AnthropicStreamTranslator(names);
  const events = [
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 11, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Think.' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Checking ' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'now.' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_a', name: 'read_file', input: {} } },
    { type: 'content_block_start', index: 3, content_block: { type: 'tool_use', id: 'toolu_b', name: 'view_image', input: {} } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"path":' } },
    { type: 'content_block_delta', index: 3, delta: { type: 'input_json_delta', partial_json: '{"path":"b.png"}' } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"a.txt"}' } },
    { type: 'content_block_stop', index: 2 },
    { type: 'content_block_stop', index: 3 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } },
    { type: 'message_stop' },
  ];
  const output = [];
  for (const event of events) output.push(...translator.accept(event));
  translator.end();
  const parts = output.flatMap(item => item.candidates[0].content.parts);
  assert.deepEqual(parts.filter(part => part.thought), [{ text: 'Think.', thought: true }]);
  assert.equal(parts.filter(part => !part.thought && part.text).map(part => part.text).join(''), 'Checking now.');
  assert.deepEqual(parts.filter(part => part.functionCall).map(part => part.functionCall), [
    { name: 'read_file', args: { path: 'a.txt' }, id: 'toolu_a' },
    { name: 'view_image', args: { path: 'b.png' }, id: 'toolu_b' },
  ]);
  const final = output.at(-1);
  assert.equal(final.candidates[0].finishReason, 'STOP');
  assert.deepEqual(final.usageMetadata, { promptTokenCount: 11, candidatesTokenCount: 9, totalTokenCount: 20 });
});

test('AnthropicStreamTranslator detects errors, truncation, cross-format events, empty output, and incomplete tools', () => {
  assert.throws(() => new AnthropicStreamTranslator(names).accept({ choices: [{ delta: { content: 'x' } }] }), { code: 'EPROVIDERFORMAT' });
  assert.throws(() => new AnthropicStreamTranslator(names).accept({ type: 'response.completed', response: { output: [] } }), { code: 'EPROVIDERFORMAT' });
  assert.throws(() => new AnthropicStreamTranslator(names).accept({ type: 'error', error: { type: 'overloaded_error', message: 'private' } }), { code: 'EPROVIDERFAILED' });
  const truncated = new AnthropicStreamTranslator(names);
  truncated.accept({ type: 'message_start', message: { type: 'message', usage: {} } });
  truncated.accept({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  truncated.accept({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Partial' } });
  assert.throws(() => truncated.end(), { code: 'EPROVIDERTRUNCATED' });

  const empty = new AnthropicStreamTranslator(names);
  empty.accept({ type: 'message_start', message: { type: 'message', usage: {} } });
  empty.accept({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: 'only thought' } });
  assert.throws(() => empty.accept({ type: 'message_stop' }), { code: 'EEMPTYPROVIDEROUTPUT' });
  assert.equal(empty.finished, false);

  const incomplete = new AnthropicStreamTranslator(names);
  incomplete.accept({ type: 'message_start', message: { type: 'message', usage: {} } });
  incomplete.accept({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't1', name: 'read_file', input: {} } });
  incomplete.accept({ type: 'content_block_stop', index: 0 });
  incomplete.accept({ type: 'message_delta', delta: { stop_reason: 'max_tokens' } });
  assert.throws(() => incomplete.accept({ type: 'message_stop' }), /incomplete/i);
});
