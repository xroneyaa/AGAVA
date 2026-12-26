'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { toChatRequest, toResponsesRequest, fromChatResponse, StreamTranslator, mergeCatalog, allocateCatalogSlots, normalizeSchema, toolAlias, thinkingEffortFromModelId, matchesModel } = require('../src/core/protocol.cjs');
const { parseSSE } = require('../src/core/transport.cjs');

const model = { model: 'gpt-5-test', maxOutputTokens: 8192, tokenParameter: 'auto', supportsImages: true };

test('native Thinking grouping and selected effort route to all provider request formats per request', () => {
  const configured = { id: 'thinker', slot: 412, model: 'gateway/reasoner', label: 'Reasoner', contextWindow: 128000,
    maxOutputTokens: 8192, reasoningEffort: 'medium', supportsThinking: true, tokenParameter: 'auto' };
  const allocated = allocateCatalogSlots({ models: { google: { model: 'MODEL_PLACEHOLDER_M400' } } }, [configured]);
  const catalog = mergeCatalog({ models: { google: { model: 'MODEL_PLACEHOLDER_M400' } }, groupedModels: {},
    agentModelSorts: [{ groups: [{ modelIds: ['google'] }, { modelIds: [] }] }] }, allocated);
  const custom = catalog.models['bridge-thinker'];
  assert.equal(custom.supportsThinking, true);
  assert.equal(custom.modelId, 'bridge-thinker');
  assert.equal(custom.isCustom, undefined);
  assert.deepEqual(catalog.groupedModels['bridge-thinker'], {
    displayName: 'Reasoner',
    supportedThinkingLevels: [
      { thinkingSuffix: 'low', thinkingDisplayName: 'Low' },
      { thinkingSuffix: 'medium', thinkingDisplayName: 'Medium' },
      { thinkingSuffix: 'high', thinkingDisplayName: 'High' },
      { thinkingSuffix: 'extra-high', thinkingDisplayName: 'Extra High' },
    ],
    defaultThinkingSuffix: 'medium',
  });
  assert.deepEqual(catalog.agentModelSorts[0].groups[0].modelIds,
    ['google', 'bridge-thinker-low', 'bridge-thinker-medium', 'bridge-thinker-high', 'bridge-thinker-extra-high']);
  assert.deepEqual(catalog.agentModelSorts[0].groups[1].modelIds, []);
  for (const effort of ['low', 'medium', 'high', 'extra-high']) {
    const variant = catalog.models[`bridge-thinker-${effort}`];
    assert.equal(variant.modelId, `bridge-thinker-${effort}`);
    assert.match(variant.model, /^MODEL_PLACEHOLDER_M\d+$/);
    assert.equal(variant.isCustom, undefined);
  }
  assert.equal(new Set(Object.values(allocated[0].thinkingSlots)).size, 4);
  assert.deepEqual(allocateCatalogSlots({ models: { google: { model: 'MODEL_PLACEHOLDER_M400' } } }, allocated)[0].thinkingSlots,
    allocated[0].thinkingSlots, 'variant slots remain stable across catalog refreshes');
  assert.equal(catalog.models.google.model, 'MODEL_PLACEHOLDER_M400');
  assert.equal(thinkingEffortFromModelId('models/MODEL_PLACEHOLDER_M412-extra-high'), 'xhigh');
  assert.equal(matchesModel(configured, 'bridge-thinker-extra-high'), true);
  assert.equal(matchesModel({ ...configured, supportsThinking: false }, 'bridge-thinker-extra-high'), false);
  const body = { generationConfig: { maxOutputTokens: 8192 }, contents: [{ role: 'user', parts: [{ text: 'Think' }] }] };
  for (const [suffix, effort] of [['-low', 'low'], ['-medium', 'medium'], ['-high', 'high'], ['-extra-high', 'xhigh']]) {
    const model = { ...configured, requestThinkingEffort: thinkingEffortFromModelId('bridge-thinker' + suffix) };
    const chat = toChatRequest(body, model, false).payload;
    assert.equal(chat.reasoning_effort, effort);
    assert.deepEqual(toResponsesRequest(chat).reasoning, { effort });
  }
  assert.equal(toChatRequest(body, configured, false).payload.reasoning_effort, 'medium');
  const native = { generationConfig: { thinkingConfig: { thinkingLevel: 3 } }, contents: [{ role: 'user', parts: [{ text: 'Think' }] }] };
  assert.equal(toChatRequest(native, configured, false).payload.reasoning_effort, 'high');
});

test('tool history preserves parallel calls to the same function, mixed text, and replies without IDs', () => {
  const result = toChatRequest({ systemInstruction: { parts: [{ text: 'Follow project instructions.' }] },
    tools: [{ functionDeclarations: [{ name: 'read_file', parameters: { type: 'OBJECT', properties: { file: { type: 'STRING' } } } }] }],
    contents: [
      { role: 'user', parts: [{ text: 'Read both files' }] },
      { role: 'model', parts: [{ text: 'Opening them.' }, { functionCall: { name: 'read_file', args: { file: 'one' } } }, { functionCall: { name: 'read_file', args: { file: 'two' } } }] },
      { role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { text: 'one' } } }, { functionResponse: { name: 'read_file', response: { text: 'two' } } }, { text: 'Compare them.' }] },
    ] }, model, false);
  const calls = result.payload.messages[2].tool_calls;
  assert.equal(result.payload.messages[2].content, 'Opening them.');
  assert.notEqual(calls[0].id, calls[1].id);
  assert.equal(result.payload.messages[3].tool_call_id, calls[0].id);
  assert.equal(result.payload.messages[4].tool_call_id, calls[1].id);
  assert.equal(result.payload.messages[5].content, 'Compare them.');
  assert.equal(result.payload.max_completion_tokens, 8192);
  assert.equal(result.payload.tools[0].function.parameters.properties.file.type, 'string');
});

test('schema normalization leaves user property names and enum values intact', () => {
  assert.deepEqual(normalizeSchema({ type: 'OBJECT', properties: { type: { type: 'STRING', enum: ['UPPER'] } }, propertyOrdering: ['type'] }),
    { type: 'object', properties: { type: { type: 'string', enum: ['UPPER'] } } });
  assert.deepEqual(normalizeSchema({ type: 'STRING', nullable: true }), { type: ['string', 'null'] });
  assert.deepEqual(normalizeSchema({ type: 'ARRAY', maxItems: '12', items: { type: 'INTEGER', minimum: '1' } }), { type: 'array', maxItems: 12, items: { type: 'integer', minimum: 1 } });
});

test('long native tool names map back to the exact declared function', () => {
  const name = 'mcp_' + 'very_long_tool_name_'.repeat(5);
  const { names } = toChatRequest({ tools: [{ functionDeclarations: [{ name }] }] }, model, false);
  const response = fromChatResponse({ choices: [{ message: { content: 'Reading', tool_calls: [{ id: 'call1', function: { name: toolAlias(name), arguments: '{"x":1}' } }] }, finish_reason: 'tool_calls' }] }, names);
  assert.ok(toolAlias(name).length <= 64);
  assert.equal(response.candidates[0].content.parts[1].functionCall.name, name);
  assert.throws(() => fromChatResponse({ choices: [{ message: { tool_calls: [{ function: { name: 'undeclared', arguments: '{}' } }] } }] }, names));
  assert.throws(() => fromChatResponse({ choices: [{ message: { tool_calls: [{ function: { name: toolAlias(name), arguments: '{' } }] } }] }, names));
});

test('images use proper multimodal blocks and file references are never read by the bridge', () => {
  const body = { contents: [{ role: 'user', parts: [{ text: 'Describe' }, { inlineData: { mimeType: 'image/png', data: 'AQID' } }] }] };
  const result = toChatRequest(body, model, true);
  assert.equal(result.payload.messages[0].content[1].image_url.url, 'data:image/png;base64,AQID');
  assert.throws(() => toChatRequest(body, { ...model, supportsImages: false }, false));
  assert.throws(() => toChatRequest({ contents: [{ parts: [{ fileData: { fileUri: 'file:///private' } }] }] }, model, false));
});

test('Responses API uses function call items and disables server-side conversation storage', () => {
  const request = toResponsesRequest({ model: 'test', stream: true, messages: [
    { role: 'system', content: 'Instructions' }, { role: 'user', content: 'Hi' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'id1', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'id1', content: 'result' },
  ], tools: [{ type: 'function', function: { name: 'read', parameters: {} } }], max_tokens: 100, reasoning_effort: 'high' });
  assert.equal(request.instructions, 'Instructions');
  assert.equal(request.input[1].type, 'function_call');
  assert.equal(request.input[2].call_id, 'id1');
  assert.equal(request.tools[0].name, 'read');
  assert.equal(request.store, false);
  assert.deepEqual(request.reasoning, { effort: 'high' });
});

test('thinkingLevels selector supports Max, 0/1/N levels, defaultThinkingSuffix, and overflow slot allocation without collisions', () => {
  const base = { id: 'sel', slot: 410, model: 'gateway/reasoner', label: 'Selector', contextWindow: 128000, maxOutputTokens: 8192, tokenParameter: 'auto' };
  // 0 levels + configured reasoningEffort 'max' -> Low / High / Max submenu (3 slots) so native effort picker shows Max + >
  const zero = { ...base, reasoningEffort: 'max', thinkingLevels: [] };
  const allocZero = allocateCatalogSlots({ models: {} }, [zero]);
  const catZero = mergeCatalog({ models: {}, groupedModels: {}, agentModelSorts: [{ groups: [{ modelIds: [] }] }] }, allocZero);
  assert.equal(Object.keys(allocZero[0].thinkingSlots).length, 3);
  assert.deepEqual(catZero.groupedModels['bridge-sel'], {
    displayName: 'Selector',
    supportedThinkingLevels: [
      { thinkingSuffix: 'low', thinkingDisplayName: 'Low' },
      { thinkingSuffix: 'high', thinkingDisplayName: 'High' },
      { thinkingSuffix: 'max', thinkingDisplayName: 'Max' },
    ],
    defaultThinkingSuffix: 'max',
  });
  assert.deepEqual(catZero.agentModelSorts[0].groups[0].modelIds, ['bridge-sel-low', 'bridge-sel-high', 'bridge-sel-max']);
  assert.equal(toChatRequest({ contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] }, zero, false).payload.reasoning_effort, 'max');
  // 0 levels + empty reasoningEffort -> 1 slot, no submenu
  const zeroNoEff = { ...base, reasoningEffort: '', thinkingLevels: [] };
  const allocZeroNoEff = allocateCatalogSlots({ models: {} }, [zeroNoEff]);
  const catZeroNoEff = mergeCatalog({ models: {}, groupedModels: {}, agentModelSorts: [{ groups: [{ modelIds: [] }] }] }, allocZeroNoEff);
  assert.equal(Object.keys(allocZeroNoEff[0].thinkingSlots).length, 0);
  assert.equal(catZeroNoEff.groupedModels['bridge-sel'], undefined);
  assert.deepEqual(catZeroNoEff.agentModelSorts[0].groups[0].modelIds, ['bridge-sel']);
  // 1 level -> 1 slot, no submenu
  const one = { ...base, reasoningEffort: 'high', thinkingLevels: ['max'] };
  const allocOne = allocateCatalogSlots({ models: {} }, [one]);
  const catOne = mergeCatalog({ models: {}, groupedModels: {}, agentModelSorts: [{ groups: [{ modelIds: [] }] }] }, allocOne);
  assert.equal(Object.keys(allocOne[0].thinkingSlots).length, 0);
  assert.equal(catOne.groupedModels['bridge-sel'], undefined);
  assert.equal(toChatRequest({ contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] }, one, false).payload.reasoning_effort, 'high');
  // 3 levels including Extra High and Max -> only 3 variants, defaultThinkingSuffix uses suffix ('extra-high')
  const multi = { ...base, reasoningEffort: 'xhigh', thinkingLevels: ['low', 'xhigh', 'max'] };
  const allocMulti = allocateCatalogSlots({ models: {} }, [multi]);
  const catMulti = mergeCatalog({ models: {}, groupedModels: {}, agentModelSorts: [{ groups: [{ modelIds: [] }] }] }, allocMulti);
  assert.deepEqual(catMulti.groupedModels['bridge-sel'], {
    displayName: 'Selector',
    supportedThinkingLevels: [
      { thinkingSuffix: 'low', thinkingDisplayName: 'Low' },
      { thinkingSuffix: 'extra-high', thinkingDisplayName: 'Extra High' },
      { thinkingSuffix: 'max', thinkingDisplayName: 'Max' },
    ],
    defaultThinkingSuffix: 'extra-high',
  });
  assert.deepEqual(catMulti.agentModelSorts[0].groups[0].modelIds, ['bridge-sel-low', 'bridge-sel-extra-high', 'bridge-sel-max']);
  assert.equal(thinkingEffortFromModelId('bridge-sel-max'), 'max');
  assert.equal(matchesModel(multi, 'bridge-sel-max'), true);
  assert.equal(matchesModel(multi, 'bridge-sel-medium'), false);
  // Request mapping for Max without mutating base model
  const snapshot = structuredClone(multi);
  const req = toChatRequest({ contents: [{ role: 'user', parts: [{ text: 'Think' }] }] }, { ...multi, requestThinkingEffort: 'max' }, false).payload;
  assert.equal(req.reasoning_effort, 'max');
  assert.deepEqual(toResponsesRequest(req).reasoning, { effort: 'max' });
  assert.deepEqual(multi, snapshot);
  // Overflow past 599 into 600..1650 for many models with 5 thinking levels (45 * 6 = 270 slots)
  const many = Array.from({ length: 45 }, (_, i) => ({
    ...base, id: `m${i}`, slot: undefined, label: `M${i}`, thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  }));
  const allocMany = allocateCatalogSlots({ models: { google: { model: 'MODEL_PLACEHOLDER_M400' } } }, many);
  const allSlots = allocMany.flatMap(m => [m.slot, ...Object.values(m.thinkingSlots)]);
  assert.equal(allSlots.length, 270);
  assert.equal(new Set(allSlots).size, 270);
  assert.ok(allSlots.some(slot => slot >= 600));
});

test('max reasoning is passed unchanged to Chat Completions and Responses', () => {
  const { payload } = toChatRequest({ contents: [{ role: 'user', parts: [{ text: 'Analyze this code.' }] }] }, { ...model, reasoningEffort: 'max' }, true);
  assert.equal(payload.reasoning_effort, 'max');
  assert.deepEqual(toResponsesRequest(payload).reasoning, { effort: 'max' });
});

test('SSE handles split UTF-8, CRLF, multiline data, and a final event without newline', async () => {
  const text = 'data: {"word":\r\ndata: "Привет 👋"}\r\n\r\ndata: {"last":true}';
  const bytes = Buffer.from(text);
  const chunks = [...bytes].map(b => Buffer.from([b]));
  const output = [];
  for await (const event of parseSSE(Readable.from(chunks))) output.push(event);
  assert.deepEqual(output, [{ word: 'Привет 👋' }, { last: true }]);
});

test('concurrent streams with the same provider ID keep tool arguments separate', () => {
  const names = new Map([['read', 'read']]);
  const one = new StreamTranslator('chat', names);
  const two = new StreamTranslator('chat', names);
  const delta = (id, args) => ({ id: 'provider-shared-id', choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name: 'read', arguments: args } }] } }] });
  one.accept(delta('first', '{"n":1'));
  two.accept(delta('second', '{"n":2'));
  one.accept({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '}' } }] } }] });
  two.accept({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '}' } }] } }] });
  const end = { choices: [{ delta: {}, finish_reason: 'tool_calls' }] };
  assert.deepEqual(one.accept(end)[0].candidates[0].content.parts[0].functionCall.args, { n: 1 });
  assert.deepEqual(two.accept(end)[0].candidates[0].content.parts[0].functionCall.args, { n: 2 });
  one.end(); two.end();
  assert.throws(() => new StreamTranslator('chat', names).end());
});

test('catalog injection preserves Google models and quota fields byte-for-byte as JSON values', () => {
  const builtIn = { displayName: 'Google model', model: 'MODEL_GEMINI', quotaInfo: { remainingFraction: .25 }, disabled: true };
  const catalog = { models: { google: builtIn }, agentModelSorts: [{ groups: [{ modelIds: ['google'] }] }], quota: { credits: 12 }, userTier: 'PRO' };
  const result = mergeCatalog(catalog, [{ id: '123', slot: 400, label: 'Custom', model: 'upstream', profileName: 'API', contextWindow: 128000, maxOutputTokens: 8192 }]);
  assert.deepEqual(result.models.google, builtIn);
  assert.deepEqual(result.quota, catalog.quota);
  assert.equal(result.models['bridge-123'].model, 'MODEL_PLACEHOLDER_M400');
  assert.deepEqual(catalog.agentModelSorts[0].groups[0].modelIds, ['google']);
  assert.ok(result.agentModelSorts[0].groups[0].modelIds.includes('bridge-123'));
});

test('custom slots avoid placeholder IDs already used by Google and each other', () => {
  const catalog = { models: { google: { model: 'MODEL_PLACEHOLDER_M400' }, another: { model: 'MODEL_PLACEHOLDER_M599' } } };
  const allocated = allocateCatalogSlots(catalog, [{ id: 'a', slot: 400 }, { id: 'b', slot: 599 }]);
  assert.equal(allocated[0].slot, 598);
  assert.equal(allocated[1].slot, 597);
  assert.equal(catalog.models.google.model, 'MODEL_PLACEHOLDER_M400');
});

test('custom catalog injection keeps full budgets and omits disabled checkpoint metadata', () => {
  const builtin = { model: 'MODEL_PLACEHOLDER_M400', modelExperiments: { experiments: {
    CASCADE_USE_EXPERIMENT_CHECKPOINTER: { stringValue: '{"max_token_limit":"256000"}' },
  } } };
  const catalog = { models: { builtin } };
  const models = allocateCatalogSlots(catalog, [
    { id: 'large', slot: 400, contextWindow: 1050000, maxOutputTokens: 128000 },
    { id: 'small', slot: 401, contextWindow: 4096, maxOutputTokens: 512 },
  ]);
  const merged = mergeCatalog(catalog, models);
  assert.deepEqual(merged.models.builtin, builtin);
  for (const model of models) {
    const entry = merged.models[`bridge-${model.id}`];
    assert.equal(entry.maxTokens, model.contextWindow);
    assert.equal(entry.maxOutputTokens, model.maxOutputTokens);
    assert.equal(entry.modelExperiments, undefined);
  }
});

test('Responses stream emits text once and tools only from a completed response', () => {
  const translator = new StreamTranslator('responses', new Map([['read', 'read']]));
  assert.equal(translator.accept({ type: 'response.output_text.delta', delta: 'Hello' })[0].candidates[0].content.parts[0].text, 'Hello');
  const final = translator.accept({ type: 'response.completed', response: { status: 'completed', output: [
    { type: 'message', content: [{ type: 'output_text', text: 'Hello' }] }, { type: 'function_call', call_id: 'resp-call', name: 'read', arguments: '{}' },
  ], usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 } } })[0];
  assert.equal(final.candidates[0].content.parts.length, 1);
  assert.equal(final.candidates[0].content.parts[0].functionCall.id, 'resp-call');
  assert.equal(final.usageMetadata.totalTokenCount, 7);
  translator.end();
});

// Compatibility fixtures: no network, no tools executed.
test('Responses preserves tool items when completion omits the output array', () => {
  const tr = new StreamTranslator('responses', new Map([['read', 'read_file']]));
  tr.accept({ type: 'response.output_text.delta', item_id: 'msg-1', output_index: 0, content_index: 0, delta: 'Checking now.' });
  tr.accept({ type: 'response.output_item.added', output_index: 1, item: { id: 'fc-1', type: 'function_call', name: 'read', call_id: 'call-1', arguments: '' } });
  tr.accept({ type: 'response.function_call_arguments.delta', item_id: 'fc-1', output_index: 1, delta: '{"path":' });
  tr.accept({ type: 'response.function_call_arguments.delta', item_id: 'fc-1', output_index: 1, delta: '"a.txt"}' });
  tr.accept({ type: 'response.function_call_arguments.done', item_id: 'fc-1', output_index: 1, arguments: '{"path":"a.txt"}' });
  tr.accept({ type: 'response.output_item.done', output_index: 1, item: { id: 'fc-1', type: 'function_call', name: 'read', call_id: 'call-1', arguments: '{"path":"a.txt"}' } });
  const final = tr.accept({ type: 'response.completed', response: { status: 'completed', output: [] } });
  assert.deepEqual(final.flatMap(r => r.candidates[0].content.parts).filter(p => p.functionCall), [{ functionCall: { name: 'read_file', id: 'call-1', args: { path: 'a.txt' } } }]);
  tr.end();
});

test('Responses retains complete argument events even without output_item.done', () => {
  const tr = new StreamTranslator('responses', new Map([['read', 'read']]));
  tr.accept({ type: 'response.output_item.added', output_index: 0, item: { id: 'fc-1', type: 'function_call', name: 'read', call_id: 'call-1', arguments: '' } });
  tr.accept({ type: 'response.function_call_arguments.done', item_id: 'fc-1', arguments: '{"path":"a.txt"}' });
  const final = tr.accept({ type: 'response.completed', response: { status: 'completed' } });
  assert.equal(final[0].candidates[0].content.parts[0].functionCall.args.path, 'a.txt');
});

test('Responses reconciles streamed text per item instead of dropping every terminal message', () => {
  const tr = new StreamTranslator('responses', new Map());
  const first = tr.accept({ type: 'response.output_text.delta', item_id: 'msg-1', output_index: 0, content_index: 0, delta: 'Checking.' });
  const final = tr.accept({ type: 'response.completed', response: { status: 'completed', output: [
    { id: 'msg-1', type: 'message', content: [{ type: 'output_text', text: 'Checking.' }] },
    { id: 'msg-2', type: 'message', content: [{ type: 'output_text', text: 'Done: 42.' }] },
  ] } });
  assert.equal([...first, ...final].flatMap(r => r.candidates[0].content.parts).map(p => p.text || '').join(''), 'Checking.Done: 42.');
});

test('Responses recovers a final-only suffix and text.done without a duplicate prefix', () => {
  const tr = new StreamTranslator('responses', new Map());
  const all = [];
  all.push(...tr.accept({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Hel' }));
  all.push(...tr.accept({ type: 'response.output_text.done', output_index: 0, content_index: 0, text: 'Hello' }));
  all.push(...tr.accept({ type: 'response.completed', response: { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Hello' }] }] } }));
  assert.equal(all.flatMap(r => r.candidates[0].content.parts).map(p => p.text || '').join(''), 'Hello');
});

test('Responses does not emit the same function call at item.done and completion', () => {
  const tr = new StreamTranslator('responses', new Map([['read','read']]));
  const item = { type: 'function_call', id: 'fc1', call_id: 'call1', name: 'read', arguments: '{}' };
  assert.equal(tr.accept({ type: 'response.output_item.done', output_index: 0, item }).length, 0);
  const final = tr.accept({ type: 'response.completed', response: { status: 'completed', output: [item] } });
  assert.equal(final.flatMap(r => r.candidates[0].content.parts).filter(p => p.functionCall).length, 1);
  assert.deepEqual(tr.accept({ type: 'response.completed', response: { status: 'completed', output: [item] } }), []);
});

test('Responses never executes partial function arguments on an incomplete response', () => {
  const tr = new StreamTranslator('responses', new Map([['read','read']]));
  tr.accept({ type: 'response.output_item.added', output_index: 0, item: { id: 'fc1', type: 'function_call', call_id: 'call1', name: 'read', arguments: '' } });
  tr.accept({ type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"path":' });
  assert.throws(() => tr.accept({ type: 'response.incomplete', response: { status: 'incomplete', output: [] } }), /incomplete|arguments/i);
});

test('thought-only and truly empty streams do not masquerade as successful answers', () => {
  const responseTr = new StreamTranslator('responses', new Map());
  assert.throws(() => responseTr.accept({ type: 'response.completed', response: { status: 'completed', output: [{ type: 'reasoning', summary: [{ type: 'summary_text', text: 'Need to use a tool.' }] }] } }), /no.*text|no.*visible|empty|reasoning.only/i);
  const chatTr = new StreamTranslator('chat', new Map());
  chatTr.accept({ choices: [{ delta: { reasoning_content: 'Need a tool.' } }] });
  assert.throws(() => chatTr.accept({ choices: [{ delta: {}, finish_reason: 'stop' }] }), /no.*text|no.*visible|empty|reasoning.only/i);
});

test('a legitimate text-only final answer still completes normally', () => {
  for (const mode of ['responses', 'chat']) {
    const tr = new StreamTranslator(mode, new Map());
    const delta = mode === 'responses' ? { type: 'response.output_text.delta', delta: 'Done.' } : { choices: [{ delta: { content: 'Done.' } }] };
    const final = mode === 'responses' ? { type: 'response.completed', response: { status: 'completed', output: [] } } : { choices: [{ delta: {}, finish_reason: 'stop' }] };
    tr.accept(delta);
    assert.equal(tr.accept(final)[0].candidates[0].finishReason, 'STOP');
    tr.end();
  }
});

test('Responses parallel calls with interleaved deltas retain independent IDs and arguments', () => {
  const tr = new StreamTranslator('responses', new Map([['read', 'read']]));
  for (const [i,id] of [[0,'a'],[1,'b']]) tr.accept({ type: 'response.output_item.added', output_index: i, item: { id, type: 'function_call', call_id: 'call-'+id, name: 'read', arguments: '' } });
  tr.accept({ type: 'response.function_call_arguments.delta', item_id: 'a', delta: '{"n":1' });
  tr.accept({ type: 'response.function_call_arguments.delta', item_id: 'b', delta: '{"n":2' });
  tr.accept({ type: 'response.function_call_arguments.delta', item_id: 'a', delta: '}' });
  tr.accept({ type: 'response.function_call_arguments.delta', item_id: 'b', delta: '}' });
  const parts = tr.accept({ type: 'response.completed', response: { status: 'completed', output: [] } })[0].candidates[0].content.parts;
  assert.deepEqual(parts.map(p=>[p.functionCall.id,p.functionCall.args]), [['call-a',{n:1}],['call-b',{n:2}]]);
});

test('non-streaming empty providers fail with a meaningful diagnostic', () => {
  const { fromResponsesResponse } = require('../src/core/protocol.cjs');
  assert.throws(()=>fromResponsesResponse({status:'completed',output:[]}, new Map()), /no.*text|no.*visible|empty/i);
  assert.throws(()=>fromChatResponse({choices:[{message:{reasoning_content:'thinking'},finish_reason:'stop'}]},new Map()), /no.*text|no.*visible|empty/i);
});

test('Responses id-only deltas do not overwrite output indices or combine separate messages', () => {
  for (const added of [true, false]) {
    const tr = new StreamTranslator('responses', new Map());
    const all=[];
    if (added) for (const [i,id] of [[0,'m1'],[1,'m2']]) tr.accept({type:'response.output_item.added',output_index:i,item:{type:'message',id,content:[]}});
    all.push(...tr.accept({type:'response.output_text.delta',item_id:'m1',delta:'First.'}));
    all.push(...tr.accept({type:'response.output_text.delta',item_id:'m2',delta:'Second.'}));
    all.push(...tr.accept({type:'response.completed',response:{status:'completed',output:[{id:'m1',type:'message',content:[{type:'output_text',text:'First.'}]},{id:'m2',type:'message',content:[{type:'output_text',text:'Second.'}]}]}}));
    assert.equal(all.flatMap(r=>r.candidates[0].content.parts).map(p=>p.text||'').join(''),'First.Second.');
  }
});

test('Responses arguments.done clears stale in_progress tool status and preserves explicit failures', () => {
  const tr=new StreamTranslator('responses',new Map([['read','read']]));
  tr.accept({type:'response.output_item.added',output_index:0,item:{type:'function_call',id:'fc',call_id:'call',name:'read',arguments:'',status:'in_progress'}});
  tr.accept({type:'response.function_call_arguments.done',item_id:'fc',arguments:'{}'});
  assert.equal(tr.accept({type:'response.completed',response:{status:'completed',output:[]}})[0].candidates[0].content.parts[0].functionCall.name,'read');
  const failed=new StreamTranslator('responses',new Map([['read','read']]));
  failed.accept({type:'response.output_item.done',output_index:0,item:{type:'function_call',id:'fc',call_id:'call',name:'read',arguments:'{}',status:'incomplete'}});
  assert.throws(()=>failed.accept({type:'response.completed',response:{status:'completed',output:[]}}),/incomplete/i);
});

test('Responses rejects in_progress terminal responses and maps content-filter finish reason', () => {
  assert.throws(()=>new StreamTranslator('responses',new Map()).accept({type:'response.completed',response:{status:'in_progress',output:[]}}),/terminal/i);
  const tr=new StreamTranslator('responses',new Map());
  const result=tr.accept({type:'response.incomplete',response:{status:'incomplete',incomplete_details:{reason:'content_filter'},output:[]}});
  assert.equal(result[0].candidates[0].finishReason,'SAFETY');
});

test('Chat never executes a syntactically valid but token-truncated function call', () => {
  const names = new Map([['read','read']]);
  const tr=new StreamTranslator('chat',names);
  tr.accept({choices:[{delta:{tool_calls:[{index:0,id:'call1',function:{name:'read',arguments:'{}'}}]}}]});
  assert.throws(()=>tr.accept({choices:[{delta:{},finish_reason:'length'}]}),/incomplete/i);
  assert.throws(()=>fromChatResponse({choices:[{message:{tool_calls:[{id:'call1',function:{name:'read',arguments:'{}'}}]},finish_reason:'length'}]},names),/incomplete/i);
});

test('Responses full terminal calls clear stale status when snapshot omits item status', () => {
  const tr=new StreamTranslator('responses',new Map([['read','read']]));
  tr.accept({type:'response.output_item.added',output_index:0,item:{id:'fc',type:'function_call',name:'read',call_id:'call',arguments:'',status:'in_progress'}});
  const result=tr.accept({type:'response.completed',response:{status:'completed',output:[{id:'fc',type:'function_call',name:'read',call_id:'call',arguments:'{}'}]}});
  assert.equal(result[0].candidates[0].content.parts[0].functionCall.id,'call');
});

// 0.2.0: optional request settings retain provider defaults unless selected.
test('sampling options preserve zero and omit blanks, with explicit manual reasoning override', () => {
  const body={contents:[{role:'user',parts:[{text:'Hello'}]}],generationConfig:{temperature:0.8}};
  const base={...model,model:'compatible-model',parameterMode:'manual',temperature:0,topP:0.75};
  const chat=toChatRequest(body,base,false).payload;
  assert.equal(chat.temperature,0);assert.equal(chat.top_p,0.75);
  const responses=toResponsesRequest(chat);assert.equal(responses.temperature,0);assert.equal(responses.top_p,0.75);
  const auto=toChatRequest(body,{...base,model:'gpt-6.1-sol',parameterMode:'auto',reasoningEffort:'high'},false).payload;
  assert.equal(auto.temperature,undefined);assert.equal(auto.top_p,undefined);assert.equal(auto.max_completion_tokens,8192);
  const blank=toChatRequest({contents:[]},{...base,temperature:undefined,topP:undefined},false).payload;
  assert.equal(blank.temperature,undefined);assert.equal(blank.top_p,undefined);
  assert.equal(toChatRequest(body,{...base,model:'deepseek-reasoner',reasoningEffort:'high'},false).payload.temperature,0);
});


test('SSE accepts one leading BOM and CR/LF/CRLF framing at every byte boundary', async () => {
  for (const separator of ['\r', '\n', '\r\n']) {
    const bytes = Buffer.from(`\uFEFFdata: {"first":"Привет 👋"}${separator}${separator}data: {"last":true}${separator}${separator}data: [DONE]${separator}${separator}`);
    const output = [];
    for await (const event of parseSSE(Readable.from([...bytes].map(byte => Buffer.from([byte]))))) output.push(event);
    assert.deepEqual(output, [{ first: 'Привет 👋' }, { last: true }]);
  }
});

test('malformed SSE exposes a stable reason, never parser payload text', async () => {
  await assert.rejects(async () => { for await (const _ of parseSSE(Readable.from([Buffer.from('data: {"private-secret":not-json}\n\n')]))) {} },
    error => error.code === 'EINVALIDPROVIDERJSON' && !error.message.includes('private-secret'));
});

test('Responses content-part snapshots preserve sparse final suffixes and refusals without duplication', () => {
  const translator = new StreamTranslator('responses', new Map());
  const values = [
    translator.accept({ type: 'response.output_text.delta', item_id: 'm', output_index: 0, content_index: 0, delta: 'Checking. ' }),
    translator.accept({ type: 'response.content_part.done', item_id: 'm', output_index: 0, content_index: 0, part: { type: 'output_text', text: 'Checking. Finished.' } }),
    translator.accept({ type: 'response.content_part.done', item_id: 'm', output_index: 0, content_index: 0, part: { type: 'output_text', text: 'Checking. Finished.' } }),
    translator.accept({ type: 'response.content_part.done', item_id: 'm', output_index: 0, content_index: 1, part: { type: 'refusal', refusal: 'Cannot do that.' } }),
    translator.accept({ type: 'response.completed', response: { status: 'completed', output: [] } }),
  ].flat();
  translator.end();
  assert.equal(values.flatMap(value => value.candidates[0].content.parts).map(part => part.text || '').join(''), 'Checking. Finished.Cannot do that.');
  assert.equal(values.at(-1).candidates[0].finishReason, 'STOP');
});

test('Responses argument-done metadata recovers sparse tool identity only at terminal completion', () => {
  const translator = new StreamTranslator('responses', new Map([['read', 'native_read']]));
  const done = translator.accept({ type: 'response.function_call_arguments.done', item_id: 'fc', output_index: 0, name: 'read', call_id: 'call1', arguments: '{"value":42}' });
  assert.equal(done.length, 0);
  const result = translator.accept({ type: 'response.completed', response: { status: 'completed', output: [] } });
  assert.deepEqual(result[0].candidates[0].content.parts[0].functionCall, { name: 'native_read', args: { value: 42 }, id: 'call1' });
});

test('Responses rejects changed established tool identity and absent metadata, without early calls', () => {
  for (const change of [{ name: 'other' }, { call_id: 'other-call' }]) {
    const translator = new StreamTranslator('responses', new Map([['read', 'read']]));
    translator.accept({ type: 'response.output_item.added', output_index: 0, item: { id: 'fc', type: 'function_call', name: 'read', call_id: 'call1', arguments: '' } });
    assert.throws(() => translator.accept({ type: 'response.function_call_arguments.done', item_id: 'fc', output_index: 0, name: 'read', call_id: 'call1', arguments: '{}', ...change }), error => error.code === 'EPROVIDERIDENTITY');
  }
  const missing = new StreamTranslator('responses', new Map([['read', 'read']]));
  missing.accept({ type: 'response.function_call_arguments.done', item_id: 'fc', output_index: 0, arguments: '{}' });
  assert.throws(() => missing.accept({ type: 'response.completed', response: { status: 'completed', output: [] } }), error => error.code === 'EUNDECLAREDPROVIDERTOOL');
});

test('crossed API shapes fail explicitly instead of changing selected request mode', () => {
  assert.throws(() => new StreamTranslator('responses', new Map()).accept({ choices: [{ delta: { content: 'Hi' } }] }), error => error.code === 'EPROVIDERFORMAT');
  assert.throws(() => new StreamTranslator('chat', new Map()).accept({ type: 'response.completed', response: { output: [] } }), error => error.code === 'EPROVIDERFORMAT');
  assert.throws(() => new StreamTranslator('chat', new Map()).accept(null), error => error.code === 'EPROVIDERFORMAT');
});

test('stream EOF, invalid tool args and text mutation have distinct fixed codes', () => {
  assert.throws(() => new StreamTranslator('responses', new Map()).end(), error => error.code === 'EPROVIDERTRUNCATED');
  assert.throws(() => fromChatResponse({ choices: [{ message: { tool_calls: [{ function: { name: 'read', arguments: '{bad' } }] }, finish_reason: 'tool_calls' }] }, new Map([['read', 'read']])), error => error.code === 'EINVALIDTOOLARGUMENTS');
  const translator = new StreamTranslator('responses', new Map());
  translator.accept({ type: 'response.output_text.delta', output_index: 0, delta: 'Already emitted' });
  assert.throws(() => translator.accept({ type: 'response.output_text.done', output_index: 0, text: 'Changed' }), error => error.code === 'EPROVIDERTEXTMISMATCH');
});

test('parallel tool calls with image attachments keep all tool results before the image user message', () => {
  const result = toChatRequest({
    tools: [{ functionDeclarations: [{ name: 'read_file' }, { name: 'view_file' }] }],
    contents: [
      { role: 'user', parts: [{ text: 'Inspect both files' }] },
      { role: 'model', parts: [
        { thought: true, text: 'I will inspect both.' },
        { text: 'Checking both files.' },
        { functionCall: { id: 'call_a', name: 'read_file', args: { path: 'a.png' } } },
        { functionCall: { id: 'call_b', name: 'view_file', args: { path: 'b.txt' } } },
      ] },
      { role: 'user', parts: [
        { functionResponse: { id: 'call_a', name: 'read_file', response: { text: 'ok-a' }, parts: [
          { text: 'caption-a' },
          { inlineData: { mimeType: 'image/png', data: 'AQID' } },
        ] } },
        { functionResponse: { id: 'call_b', name: 'view_file', response: { text: 'ok-b' } } },
        { text: 'Compare them.' },
      ] },
    ],
  }, model, true);
  const messages = result.payload.messages;
  assert.deepEqual(messages.map(m => m.role), ['user', 'assistant', 'tool', 'tool', 'user', 'user']);
  assert.equal(messages[0].content, 'Inspect both files');
  assert.equal(messages[1].content, 'Checking both files.');
  assert.equal(messages[1].reasoning_content, 'I will inspect both.');
  assert.deepEqual(messages[1].tool_calls.map(c => c.id), ['call_a', 'call_b']);
  assert.equal(messages[2].role, 'tool');
  assert.equal(messages[2].tool_call_id, 'call_a');
  assert.equal(messages[2].content, '{"text":"ok-a"}');
  assert.equal(messages[3].role, 'tool');
  assert.equal(messages[3].tool_call_id, 'call_b');
  assert.equal(messages[3].content, '{"text":"ok-b"}');
  assert.equal(messages[4].role, 'user');
  assert.deepEqual(messages[4].content, [
    { type: 'text', text: 'caption-a' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } },
  ]);
  assert.deepEqual(messages[5], { role: 'user', content: 'Compare them.' });
});

test('parallel tool calls whose results arrive in separate contents entries keep attachments after all tool messages', () => {
  const result = toChatRequest({
    tools: [{ functionDeclarations: [{ name: 'read_file' }] }],
    contents: [
      { role: 'user', parts: [{ text: 'Read two images' }] },
      { role: 'model', parts: [
        { functionCall: { id: 'call_1', name: 'read_file', args: { file: '1.png' } } },
        { functionCall: { id: 'call_2', name: 'read_file', args: { file: '2.png' } } },
      ] },
      { role: 'user', parts: [
        { functionResponse: { id: 'call_1', name: 'read_file', response: { text: 'one' }, parts: [
          { inlineData: { mimeType: 'image/png', data: 'AAAA' } },
        ] } },
      ] },
      { role: 'user', parts: [
        { functionResponse: { id: 'call_2', name: 'read_file', response: { text: 'two' }, parts: [
          { inlineData: { mimeType: 'image/png', data: 'BBBB' } },
        ] } },
      ] },
    ],
  }, model, true);
  const messages = result.payload.messages;
  assert.deepEqual(messages.map(m => m.role), ['user', 'assistant', 'tool', 'tool', 'user', 'user']);
  assert.equal(messages[2].tool_call_id, 'call_1');
  assert.equal(messages[2].content, '{"text":"one"}');
  assert.equal(messages[3].tool_call_id, 'call_2');
  assert.equal(messages[3].content, '{"text":"two"}');
  assert.deepEqual(messages[4].content, [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }]);
  assert.deepEqual(messages[5].content, [{ type: 'image_url', image_url: { url: 'data:image/png;base64,BBBB' } }]);
});

test('incomplete tool history without a matching preceding call fails explicitly with ETOOLHISTORY', () => {
  const body = {
    tools: [{ functionDeclarations: [{ name: 'read_file' }] }],
    contents: [
      { role: 'user', parts: [{ text: 'Read it' }] },
      { role: 'user', parts: [{ functionResponse: { id: 'orphan', name: 'read_file', response: { text: 'stale' } } }] },
    ],
  };
  assert.throws(() => toChatRequest(body, model, false), error => error.code === 'ETOOLHISTORY');

  const extraResponse = {
    tools: [{ functionDeclarations: [{ name: 'read_file' }] }],
    contents: [
      { role: 'model', parts: [{ functionCall: { id: 'call_1', name: 'read_file', args: {} } }] },
      { role: 'user', parts: [{ functionResponse: { id: 'call_1', name: 'read_file', response: { text: 'ok' } } }] },
      { role: 'user', parts: [{ functionResponse: { id: 'call_1', name: 'read_file', response: { text: 'duplicate' } } }] },
    ],
  };
  assert.throws(() => toChatRequest(extraResponse, model, false), error => error.code === 'ETOOLHISTORY');
});

test('text before tool calls and truncated stream errors remain intact', () => {
  const names = new Map([['read_file', 'read_file']]);
  const translator = new StreamTranslator('chat', names);
  const textEvents = translator.accept({ choices: [{ delta: { content: 'Checking now.' } }] });
  assert.equal(textEvents[0].candidates[0].content.parts[0].text, 'Checking now.');
  const deltaEvents = translator.accept({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_text', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }] } }] });
  assert.equal(deltaEvents.length, 0);
  const final = translator.accept({ choices: [{ delta: { content: 'Done checking.' }, finish_reason: 'tool_calls' }] });
  assert.equal(final[0].candidates[0].content.parts[0].text, 'Done checking.');
  assert.deepEqual(final[1].candidates[0].content.parts[0].functionCall, { name: 'read_file', args: { path: 'a.txt' }, id: 'call_text' });
  translator.end();

  const truncated = new StreamTranslator('chat', names);
  truncated.accept({ choices: [{ delta: { content: 'Partial text' } }] });
  assert.throws(() => truncated.end(), error => error.code === 'EPROVIDERTRUNCATED');
});

test('Responses API enforces contiguous parallel function_call history and rejects ETOOLHISTORY', () => {
  const request = toResponsesRequest({ model: 'test', stream: false, messages: [
    { role: 'user', content: 'go' },
    { role: 'assistant', content: null, tool_calls: [
      { id: 'a', function: { name: 'read', arguments: '{}' } },
      { id: 'b', function: { name: 'read', arguments: '{}' } },
    ] },
    { role: 'tool', tool_call_id: 'a', content: 'one' },
    { role: 'tool', tool_call_id: 'b', content: 'two' },
  ] });
  assert.deepEqual(request.input.map(item => item.type || item.role), ['user', 'function_call', 'function_call', 'function_call_output', 'function_call_output']);
  assert.throws(() => toResponsesRequest({ model: 'test', messages: [
    { role: 'assistant', content: null, tool_calls: [{ id: 'a', function: { name: 'read', arguments: '{}' } }] },
    { role: 'user', content: 'interrupt' },
    { role: 'tool', tool_call_id: 'a', content: 'late' },
  ] }), error => error.code === 'ETOOLHISTORY');
  assert.throws(() => toResponsesRequest({ model: 'test', messages: [
    { role: 'tool', tool_call_id: 'orphan', content: 'no call' },
  ] }), error => error.code === 'ETOOLHISTORY');
});
