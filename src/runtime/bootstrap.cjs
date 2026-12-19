'use strict';

const { app } = require('electron');
const path = require('node:path');
const { ConfigStore, CONFIG_DIR, atomicWrite } = require('./core/config.cjs');
const { createCredentialStorage } = require('./core/credentials.cjs');
const { startRouter } = require('./core/router.cjs');
const { RelayManager } = require('./core/relay-manager.cjs');
const { createDebugLogger } = require('./core/debug-logger.cjs');

let pending;
let router;
let environment = {};

async function beforeStart() {
  if (!pending) pending = (async () => {
    if (!app.isReady()) await app.whenReady();
    const store = new ConfigStore(createCredentialStorage());
    // A missing or corrupt credential must fail explicitly, never route custom
    // traffic to a different provider or read Google's sign-in storage.
    const loadModels = () => {
      try { return store.resolvedModels(); }
      catch { console.warn('[OpenAI Bridge] Custom profiles are unavailable. Google models remain available. Re-enter the provider credentials in the manager.'); return []; }
    };
    const debugLogger = createDebugLogger({ appDataPath: app.getPath('appData') });
    const relayManager = new RelayManager({ directory: CONFIG_DIR, debugLogger,
      loadProfiles: () => store.list(),
      loadCredentials: id => {
        const profile = store.read().profiles.find(p => p.id === id);
        if (!profile) throw new Error('Relay provider profile was removed.');
        return store.unseal(profile);
      },
    });
    router = await startRouter({ loadModels, relayManager,
      onDiagnostic: message => console.warn(`[OpenAI Bridge] ${message}`) });
    const defaults = require('../lsDefaults.js');
    defaults.LS_CLOUD_CODE_ENDPOINT = router.cloudUrl;
    defaults.LS_API_SERVER_URL = router.genaiUrl;
    environment = { CLOUD_CODE_URL: router.cloudUrl };
    process.env.CLOUD_CODE_URL = router.cloudUrl;
    try { atomicWrite(path.join(CONFIG_DIR, 'runtime.json'), JSON.stringify({ version: '1.2.0', pid: process.pid, startedAt: new Date().toISOString() })); }
    catch { console.warn('[OpenAI Bridge] Runtime status could not be saved.'); }
    app.once('will-quit', () => { void router.close(); void relayManager.close(); });
  })().catch(() => { console.warn('[OpenAI Bridge] Integration could not start. Continuing with the original Google routing.'); });
  return pending;
}

function childEnv() { return { ...environment }; }

module.exports = { beforeStart, childEnv };
