'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const packageJson = require('../package.json');
const meta = require('../src/core/meta.cjs');
const patcher = require('../src/core/patcher.cjs');

test('runtime metadata stays synchronized with package.json and runtime patch files include SSOT modules', () => {
  assert.equal(meta.RUNTIME_VERSION, packageJson.version);
  assert.equal(meta.APP_NAME, packageJson.build.productName);
  assert.ok(patcher.RUNTIME_CORE_FILES.includes('meta.cjs'));
  assert.ok(patcher.RUNTIME_CORE_FILES.includes('constants.cjs'));
});
