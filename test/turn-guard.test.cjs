'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { compressResponsesInput, EARLY_COMPACTION_FEATURE_ENABLED } = require('../src/core/turn-guard.cjs');
const { toChatRequest, toResponsesRequest } = require('../src/core/protocol.cjs');

const turns = count => Array.from({ length: count }, (_, i) => [
  { role: 'user', content: `Question ${i}` },
  { role: 'assistant', content: `Answer ${i}` },
]).flat();

test('Early compaction is disabled for every Responses history', () => {
  assert.equal(EARLY_COMPACTION_FEATURE_ENABLED, false);
  for (const input of [turns(99), turns(100), turns(300), 'hello', null, undefined]) {
    const original = structuredClone(input);
    const output = compressResponsesInput(input, 'https://xingchiapi.com/v1');
    assert.strictEqual(output, input);
    assert.deepEqual(input, original);
  }
});

test('disabled compaction leaves Chat and Responses payloads unchanged', () => {
  const body = { contents: turns(100).map(item => ({ role: item.role === 'assistant' ? 'model' : 'user', parts: [{ text: item.content }] })) };
  const chat = toChatRequest(body, { model: 'test', maxOutputTokens: 8192 }, false).payload;
  const before = structuredClone(chat);
  const response = toResponsesRequest(chat);
  assert.deepEqual(toResponsesRequest(chat), response);
  assert.deepEqual(chat, before);
  assert.equal(response.input.length, 200);
});
