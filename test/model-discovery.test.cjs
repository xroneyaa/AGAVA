'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { extractDiscoveredModels, validateDiscoveredModelId } = require('../src/core/router.cjs');

test('Google model inspection remains bounded and secret-blind without persisting UI cache', () => {
  const result = extractDiscoveredModels({ models: [{ model: 'gemini-2.5-pro', displayName: 'Gemini Pro', apiKey: 'private' }, { model: 'https://invalid', displayName: 'bad' }, { model: '--cloud_code_endpoint', displayName: 'flag' }, { model: 'status_code', displayName: 'junk' }] });
  assert.equal(result.length, 1);
  assert.equal(result[0].id, 'gemini-2.5-pro');
  assert.equal(validateDiscoveredModelId('../bad'), null);
  assert.equal(validateDiscoveredModelId('--cloud_code_endpoint'), null);
  assert.equal(validateDiscoveredModelId('cloud_code_endpoint'), null);
  assert.equal(validateDiscoveredModelId('MODEL_PLACEHOLDER_M400'), 'MODEL_PLACEHOLDER_M400');
  assert.doesNotMatch(JSON.stringify(result), /private|apiKey/);
});
