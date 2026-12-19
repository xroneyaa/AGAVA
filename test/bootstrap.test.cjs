'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function bootstrap(startRouter) {
  const defaults = { LS_CLOUD_CODE_ENDPOINT: 'original-cloud', LS_API_SERVER_URL: 'original-genai' };
  const logs = [];
  const modules = {
    electron: { app: { isReady: () => true, once: () => {}, getPath: () => '.' } },
    'node:path': path,
    './core/config.cjs': { ConfigStore: class { resolvedModels() { throw new Error('Unreadable encrypted profile'); } }, CONFIG_DIR: '.', atomicWrite: () => {} },
    './core/credentials.cjs': { createCredentialStorage: () => ({}) },
    './core/router.cjs': { startRouter },
    './core/relay-manager.cjs': { RelayManager: class { close() {} } },
    './core/debug-logger.cjs': { createDebugLogger: () => ({ directory: '.', write: () => null }) },
    '../lsDefaults.js': defaults,
  };
  const context = { require: name => modules[name], module: { exports: {} }, process: { env: {}, pid: 1 }, console: { warn: text => logs.push(text) } };
  vm.runInNewContext(fs.readFileSync('src/runtime/bootstrap.cjs', 'utf8'), context);
  return { exported: context.module.exports, defaults, logs };
}

test('unreadable custom keys do not prevent Antigravity from starting with its Google models', async () => {
  const runtime = bootstrap(async ({ loadModels }) => {
    assert.equal(loadModels().length, 0);
    return { cloudUrl: 'local-cloud', genaiUrl: 'local-genai', close: async () => {} };
  });
  await runtime.exported.beforeStart();
  assert.equal(runtime.defaults.LS_CLOUD_CODE_ENDPOINT, 'local-cloud');
  assert.ok(runtime.logs.some(x => x.includes('Google models remain available')));
});

test('router startup failure keeps original Google endpoints and does not fail app startup', async () => {
  const runtime = bootstrap(async () => { throw new Error('Port allocation failed'); });
  await runtime.exported.beforeStart();
  assert.equal(runtime.defaults.LS_CLOUD_CODE_ENDPOINT, 'original-cloud');
  assert.equal(runtime.defaults.LS_API_SERVER_URL, 'original-genai');
  assert.equal(Object.keys(runtime.exported.childEnv()).length, 0);
});
