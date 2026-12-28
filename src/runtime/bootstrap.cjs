'use strict';

const { app } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { ConfigStore, CONFIG_DIR, atomicWrite } = require('./core/config.cjs');
const { createCredentialStorage } = require('./core/credentials.cjs');
const { startRouter } = require('./core/router.cjs');
const { RelayManager } = require('./core/relay-manager.cjs');
const { normalizeProxyUrlSafe } = require('./core/net-proxy.cjs');
const { ensureDataDirs, migrateLegacyData, runtimeDir } = require('./core/data-dir.cjs');
const { RUNTIME_VERSION } = require('./core/meta.cjs');
const { defaultLogger } = require('./core/logger.cjs');

const CHILD_NO_PROXY = '127.0.0.1,localhost,::1';

let store;
let pending;
let router;
let environment = {};
let embedded = null;
let runtimeLogger = null;
let hubPatcherHandle = null;
let hubPatcherModule = null;

function safeLogger() {
  try { if (!runtimeLogger) runtimeLogger = defaultLogger(); return runtimeLogger; } catch { return null; }
}
function logEvent(event, data) {
  try { const l = safeLogger(); if (l) l.info(event, { module: 'bootstrap', ...data }); } catch { /* Logging must never block startup. */ }
}

function readBypass() {
  try {
    if (store && typeof store.readBypass === 'function') return store.readBypass();
    return null;
  } catch { return null; }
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

function discoverInstall() {
  try {
    const local = process.env.LOCALAPPDATA || '';
    if (local) {
      const candidate = path.join(local, 'Programs', 'Antigravity', 'resources');
      if (fs.existsSync(path.join(candidate, 'app.asar'))) return candidate;
    }
  } catch { /* best effort */ }
  return '';
}

async function start(options = {}) {
  try { ensureDataDirs(); } catch { /* best effort */ }
  try {
    const migration = migrateLegacyData();
    if (migration.copied > 0) logEvent('legacy_data_migrated', { copied: migration.copied, skipped: migration.skipped });
  } catch { /* Migration must never block startup. */ }
  try { if (app && typeof app.isReady === 'function' && !app.isReady() && typeof app.whenReady === 'function') await app.whenReady(); } catch { /* ignore */ }
  store = new ConfigStore(createCredentialStorage());
  // A missing or corrupt credential must fail explicitly, never route custom
  // traffic to a different provider or read Google's sign-in storage.
  const loadModels = () => {
    try { return store.resolvedModels(); }
    catch { console.warn('[AGAVA] Custom profiles are unavailable. Google models remain available. Re-enter the provider credentials in the AGAVA window.'); return []; }
  };
  const relayManager = new RelayManager({ directory: CONFIG_DIR,
    loadProfiles: () => store.list(),
    loadCredentials: id => {
      const profile = store.read().profiles.find(p => p.id === id);
      if (!profile) throw new Error('Relay provider profile was removed.');
      return store.unseal(profile);
    },
  });
  try {
    embedded = require('./core/embedded.cjs');
    embedded.buildRuntimeContext({ installDir: discoverInstall(), relayManager });
  } catch { embedded = null; }
  const triggerToken = embedded && typeof embedded.createLoopbackTriggerToken === 'function' ? embedded.createLoopbackTriggerToken() : null;
  const saveOrchestratorConfig = patch => {
    const saved = store.saveOrchestrator({ ...store.readOrchestrator(), ...(patch || {}) });
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'hubPatchEnabled')) {
      try { hubPatcherHandle?.invalidateCache?.(); } catch { /* ignore */ }
    }
    return saved;
  };
  let routerModule = null;
  try { routerModule = require('./core/router.cjs'); } catch { routerModule = null; }
  const getPatchStatus = () => {
    try { return hubPatcherModule && typeof hubPatcherModule.getPatchStatus === 'function' ? hubPatcherModule.getPatchStatus() : null; }
    catch { return null; }
  };
  const getLanguage = () => {
    try { return embedded && typeof embedded.getLanguage === 'function' ? embedded.getLanguage() : 'en'; }
    catch { return 'en'; }
  };
  router = await startRouter({ loadModels, relayManager,
    bypassConfig: readBypass,
    orchestratorConfig: () => {
      try { return store.readOrchestrator(); } catch { return null; }
    },
    geminiWebConfig: () => {
      try { return store.readGeminiWeb(); } catch { return null; }
    },
    pickBrowserDialog: async () => {
      try {
        const { dialog } = require('electron');
        const lang = getLanguage();
        const result = await dialog.showOpenDialog({
          title: lang === 'ru' ? 'Выберите Chromium-браузер (.exe)' : 'Select Chromium browser (.exe)',
          properties: ['openFile'],
          filters: [{ name: lang === 'ru' ? 'Исполняемые файлы (*.exe)' : 'Executable files (*.exe)', extensions: ['exe'] }],
        });
        return result.canceled || !result.filePaths?.[0] ? null : result.filePaths[0];
      } catch {
        return null;
      }
    },
    saveOrchestratorConfig,
    saveModelSettings: (profileId, nextModels) => {
      const profile = store.list().find(p => p.id === profileId);
      if (!profile) throw new Error('Model profile not found.');
      const updated = store.save({
        id: profile.id,
        revision: profile.revision,
        name: profile.name,
        baseUrl: profile.baseUrl,
        apiMode: profile.apiMode,
        enabled: profile.enabled,
        icon: profile.icon,
        timeoutMs: profile.timeoutMs,
        spoofOpenCode: profile.spoofOpenCode,
        relay: profile.relay,
        systemPromptEnabled: profile.systemPromptEnabled,
        systemPromptMode: profile.systemPromptMode,
        systemPromptPreset: profile.systemPromptPreset,
        systemPromptText: profile.systemPromptText,
        preserveIdeBase: profile.preserveIdeBase,
        captureSystemPrompt: profile.captureSystemPrompt,
        models: nextModels,
      });
      try {
        if (embedded && typeof embedded.sendRuntimeEvent === 'function') embedded.sendRuntimeEvent({ type: 'profiles-changed', profiles: updated });
        if (embedded && typeof embedded.updatePillState === 'function') embedded.updatePillState();
      } catch { /* ignore */ }
      return updated;
    },
    saveUiSettings: (patch) => {
      const cur = store.readGlobalSettings();
      return store.saveGlobalSettings({ ...cur, ...(patch || {}) });
    },
    getPatchStatus,
    getLanguage,
    onOrchestratorSaved: (_saved, patch) => {
      if (patch && Object.prototype.hasOwnProperty.call(patch, 'hubPatchEnabled')) {
        try { hubPatcherHandle?.invalidateCache?.(); } catch { /* ignore */ }
      }
    },
    onUpstreamError: err => {
      try { if (embedded && typeof embedded.setLastUpstreamError === 'function') embedded.setLastUpstreamError(err); } catch { /* ignore */ }
    },
    uiTrigger: triggerToken && embedded ? { token: triggerToken, onTrigger: payload => {
      try {
        if (typeof embedded.toggleEmbeddedWindow === 'function') {
          embedded.toggleEmbeddedWindow({ source: 'button', clickId: payload && payload.clickId, rect: payload && payload.rect });
        }
      } catch { /* ignore */ }
    } } : null,
    onDiagnostic: message => console.warn(`[AGAVA] ${message}`) });
  if (embedded && typeof embedded.setRouterController === 'function') {
    try { embedded.setRouterController(router); } catch { /* ignore */ }
  }
  const defaults = require('../lsDefaults.js');
  defaults.LS_CLOUD_CODE_ENDPOINT = router.cloudUrl;
  defaults.LS_API_SERVER_URL = router.genaiUrl;
  environment = { CLOUD_CODE_URL: router.cloudUrl };
  process.env.CLOUD_CODE_URL = router.cloudUrl;
  try {
    if (store.readOrchestrator().injectFetchConfigRoles !== false && router.aicodeUrl) {
      environment.AICODE_ENDPOINT_URL = router.aicodeUrl;
    }
  } catch { /* Optional FetchConfig role injection. */ }
  try {
    const dir = runtimeDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    atomicWrite(path.join(dir, 'runtime.json'), JSON.stringify({
      version: RUNTIME_VERSION, pid: process.pid, startedAt: new Date().toISOString(),
      dataDirectory: CONFIG_DIR, cloudUrl: router.cloudUrl, genaiUrl: router.genaiUrl,
    }));
  } catch { console.warn('[AGAVA] Runtime status could not be saved.'); }
  logEvent('runtime_started', { version: RUNTIME_VERSION, dataDirectory: CONFIG_DIR });
  if (embedded && typeof embedded.attachHost === 'function') {
    try {
      embedded.attachHost({ relayManager, installDir: discoverInstall(), triggerUrl: router.uiTriggerUrl, triggerToken: router.uiTriggerToken });
    } catch { /* UI host attachment is optional; routing continues. */ }
  }
  try {
    hubPatcherModule = require('./core/hub-bundle-patcher.cjs');
    if (hubPatcherModule && typeof hubPatcherModule.installHubBundlePatcher === 'function') {
      const routerPort = (() => { try { return Number(new URL(router.cloudUrl).port); } catch { return 0; } })();
      const activeToken = router.uiTriggerToken || triggerToken || null;
      const getTriggerToken = () => activeToken;
      const getRouterTarget = () => ({ port: routerPort, token: activeToken, url: routerPort && activeToken ? `http://127.0.0.1:${routerPort}/agava-hub/${activeToken}` : null });
      const getActiveHubPort = () => {
        try {
          const authBootstrap = require('../authBootstrap.js');
          if (authBootstrap && typeof authBootstrap.getActiveLsPort === 'function') {
            return Number(authBootstrap.getActiveLsPort()) || 0;
          }
        } catch { /* Outside Antigravity runtime. */ }
        return 0;
      };
      const isPatchEnabled = () => {
        try { return store.readOrchestrator().hubPatchEnabled !== false; }
        catch { return true; }
      };
      hubPatcherHandle = hubPatcherModule.installHubBundlePatcher({
        electron: require('electron'),
        cacheDir: path.join(runtimeDir(), 'hub-bundle-cache'),
        routerUrl: routerPort ? `http://127.0.0.1:${routerPort}` : undefined,
        routerPort,
        getTriggerToken,
        getRouterTarget,
        getActiveHubPort,
        isPatchEnabled,
        log: msg => { try { logEvent('hub_bundle_patch', { detail: String(msg || '').slice(0, 300) }); } catch { /* ignore */ } },
      });
      if (typeof routerModule?.setPatchStatusProvider === 'function') {
        try { routerModule.setPatchStatusProvider(() => hubPatcherModule?.getPatchStatus?.() || hubPatcherHandle?.getPatchStatus?.() || null); } catch { /* ignore */ }
      }
      if (!hubPatcherHandle || hubPatcherHandle.installed === false) {
        const reason = String(hubPatcherHandle?.reason || 'unknown').slice(0, 200);
        try { console.error(`[AGAVA] Hub bundle patcher not installed: ${reason}`); } catch { /* ignore */ }
        logEvent('hub_bundle_patch_not_installed', { reason });
      }
    }
  } catch (error) {
    try { console.error('[AGAVA] Hub bundle patcher install failed:', String(error?.stack || error?.message || error)); } catch { /* ignore */ }
    try {
      const l = safeLogger();
      if (l && typeof l.error === 'function') l.error('hub_bundle_patch_install_failed', { module: 'bootstrap', error: String(error?.message || error) });
      else logEvent('hub_bundle_patch_install_failed', { error: String(error?.message || error) });
    } catch { /* ignore */ }
  }
  if (app && typeof app.once === 'function') {
    app.once('will-quit', () => {
      try { if (hubPatcherHandle && typeof hubPatcherHandle.dispose === 'function') hubPatcherHandle.dispose(); } catch { /* ignore */ }
      try { if (embedded && typeof embedded.detachHost === 'function') embedded.detachHost(); } catch { /* ignore */ }
      void router.close();
      void relayManager.close();
    });
  }
}

async function beforeStart() {
  if (!pending) {
    pending = start().catch((error) => {
      try { logEvent('runtime_start_failed', { error: String(error?.message || error) }); } catch { /* ignore */ }
      console.warn('[AGAVA] Integration could not start. Continuing with the original Google routing.');
    });
  }
  return pending;
}

function childEnv() { return { ...environment, ...childProxyEnv(readBypass()) }; }

module.exports = { beforeStart, childEnv, childProxyEnv };
