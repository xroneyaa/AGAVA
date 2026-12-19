'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function bootstrap(startRouter, bypass = null) {
  const defaults = { LS_CLOUD_CODE_ENDPOINT: 'original-cloud', LS_API_SERVER_URL: 'original-genai' };
  const logs = [];
  const modules = {
    electron: { app: { isReady: () => true, once: () => {} } },
    'node:path': path,
    './core/config.cjs': { ConfigStore: class { resolvedModels() { throw new Error('Unreadable encrypted profile'); } readBypass() { return bypass || { proxyEnabled: false, proxyMode: 'custom', proxyUrl: '', injectChildProxyEnv: false, strictProxyNoFallback: false }; } }, CONFIG_DIR: '.', atomicWrite: () => {} },
    './core/credentials.cjs': { createCredentialStorage: () => ({}) },
    './core/router.cjs': { startRouter },
    './core/relay-manager.cjs': { RelayManager: class { close() {} } },
    './core/net-proxy.cjs': { normalizeProxyUrlSafe: value => {
      const text = String(value || '').trim();
      if (!text) return '';
      try {
        const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`);
        if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(url.protocol)) return '';
        return url.href.replace(/\/$/, '');
      } catch { return ''; }
    } },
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

test('enabled dedicated custom proxy is injected into childEnv with loopback NO_PROXY', async () => {
  const bypass = { proxyEnabled: true, proxyMode: 'custom', proxyUrl: 'http://127.0.0.1:7890', injectChildProxyEnv: true, strictProxyNoFallback: true };
  const runtime = bootstrap(async () => ({ cloudUrl: 'local-cloud', genaiUrl: 'local-genai', close: async () => {} }), bypass);
  await runtime.exported.beforeStart();
  const env = runtime.exported.childEnv();
  assert.equal(env.CLOUD_CODE_URL, 'local-cloud');
  assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:7890');
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7890');
  assert.equal(env.ALL_PROXY, 'http://127.0.0.1:7890');
  assert.equal(env.NO_PROXY, '127.0.0.1,localhost,::1');
  assert.equal(env.no_proxy, '127.0.0.1,localhost,::1');
});

test('disabled or non-custom bypass does not inject proxy variables into childEnv', async () => {
  for (const bypass of [
    { proxyEnabled: false, proxyMode: 'custom', proxyUrl: 'http://127.0.0.1:7890', injectChildProxyEnv: true, strictProxyNoFallback: true },
    { proxyEnabled: true, proxyMode: 'custom', proxyUrl: 'http://127.0.0.1:7890', injectChildProxyEnv: false, strictProxyNoFallback: true },
    { proxyEnabled: true, proxyMode: 'system', proxyUrl: 'http://127.0.0.1:7890', injectChildProxyEnv: true, strictProxyNoFallback: true },
  ]) {
    const runtime = bootstrap(async () => ({ cloudUrl: 'local-cloud', genaiUrl: 'local-genai', close: async () => {} }), bypass);
    await runtime.exported.beforeStart();
    const env = runtime.exported.childEnv();
    assert.equal(env.HTTPS_PROXY, undefined);
    assert.equal(env.HTTP_PROXY, undefined);
    assert.equal(env.NO_PROXY, undefined);
  }
});
