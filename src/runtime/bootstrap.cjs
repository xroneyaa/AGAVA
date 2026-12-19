'use strict';

const { app } = require('electron');
const path = require('node:path');
const { ConfigStore, CONFIG_DIR, atomicWrite } = require('./core/config.cjs');
const { createCredentialStorage } = require('./core/credentials.cjs');
const { startRouter } = require('./core/router.cjs');
const { RelayManager } = require('./core/relay-manager.cjs');
const { normalizeProxyUrlSafe } = require('./core/net-proxy.cjs');

const CHILD_NO_PROXY = '127.0.0.1,localhost,::1';

let store;
let pending;
let router;
let environment = {};

function readBypass() {
  try {
    if (store && typeof store.readBypass === 'function') return store.readBypass();
    return null;
  } catch {
    return null;
  }
}

function childProxyEnv(bypass) {
  if (!bypass || typeof bypass !== 'object') return {};
  if (bypass.proxyEnabled !== true) return {};
  if (bypass.proxyMode !== 'custom') return {};
  if (bypass.injectChildProxyEnv !== true) return {};
  const proxyUrl = normalizeProxyUrlSafe(bypass.proxyUrl);
  if (!proxyUrl) return {};
  return {
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    ALL_PROXY: proxyUrl,
    NO_PROXY: CHILD_NO_PROXY,
    no_proxy: CHILD_NO_PROXY,
  };
}

async function beforeStart() {
  if (!pending) pending = (async () => {
    if (!app.isReady()) await app.whenReady();
    store = new ConfigStore(createCredentialStorage());
    // A missing or corrupt credential must fail explicitly, never route custom
    // traffic to a different provider or read Google's sign-in storage.
    const loadModels = () => {
      try { return store.resolvedModels(); }
      catch { console.warn('[OpenAI Bridge] Custom profiles are unavailable. Google models remain available. Re-enter the provider credentials in the manager.'); return []; }
    };
    const relayManager = new RelayManager({ directory: CONFIG_DIR,
      loadProfiles: () => store.list(),
      loadCredentials: id => {
        const profile = store.read().profiles.find(p => p.id === id);
        if (!profile) throw new Error('Relay provider profile was removed.');
        return store.unseal(profile);
      },
    });
    router = await startRouter({ loadModels, relayManager,
      bypassConfig: readBypass,
      onDiagnostic: message => console.warn(`[OpenAI Bridge] ${message}`) });
    const defaults = require('../lsDefaults.js');
    defaults.LS_CLOUD_CODE_ENDPOINT = router.cloudUrl;
    defaults.LS_API_SERVER_URL = router.genaiUrl;
    environment = { CLOUD_CODE_URL: router.cloudUrl };
    process.env.CLOUD_CODE_URL = router.cloudUrl;
    try { atomicWrite(path.join(CONFIG_DIR, 'runtime.json'), JSON.stringify({ version: '1.2.1', pid: process.pid, startedAt: new Date().toISOString() })); }
    catch { console.warn('[OpenAI Bridge] Runtime status could not be saved.'); }
    app.once('will-quit', () => { void router.close(); void relayManager.close(); });
  })().catch(() => { console.warn('[OpenAI Bridge] Integration could not start. Continuing with the original Google routing.'); });
  return pending;
}

function childEnv() { return { ...environment, ...childProxyEnv(readBypass()) }; }

module.exports = { beforeStart, childEnv };
