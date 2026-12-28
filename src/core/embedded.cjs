'use strict';
const { normalizeIdeTheme, sanitizeTriggerRect, themeSnapshotScript } = require('./ui-theme.cjs');
const { writeThemeSnapshot } = require('./launcher-theme.cjs');
// Embedded AGAVA settings window controller that lives inside Antigravity.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { ConfigStore, CONFIG_DIR, LOGS_DIR, BACKUPS_DIR, runtimeDir, atomicWrite } = require('./config.cjs');
const { createCredentialStorage } = require('./credentials.cjs');
const { readGoogleSystemPromptSettings, writeGoogleSystemPromptSettings, providerRequest, providerHeaders } = require('./router.cjs');
const { runDiagnostics } = require('./diagnostics.cjs');
const { defaultLogger } = require('./logger.cjs');
const { probeProxy, redactProxyUrl } = require('./net-proxy.cjs');
const { resolveGoogleRouting } = require('./system-proxy.cjs');
const { PresetStore, providerPresets, modelDefaults, applyModelPreset } = require('./presets.cjs');
const { smartSetup } = require('./smart-setup.cjs');
const { diagnoseSignIn } = require('./login-doctor.cjs');
const { validateValidationUrl } = require('./oauth-url.cjs');
const { getSystemPromptFilePath } = require('./system-prompt.cjs');
const patternsModule = require('./patterns.cjs');
const { RUNTIME_VERSION } = require('./meta.cjs');
const { SUPPORTED_ANTIGRAVITY_VERSIONS, HOTKEY_KEYS, DEFAULT_HOTKEY, HOTKEY_OFF, HOTKEY_BLUR_RELEASE_MS, UI_PROFILE_EXPORT_FILENAME, SYSTEM_PROMPT_FILENAME } = require('./constants.cjs');
// Sidebar icon is inline SVG so strict host CSP img-src rules cannot hide it.
const PILL_ICON_DATA_URI = '';
let electron = null;
function el() {
  if (!electron) electron = require('electron');
  return electron;
}

let directStore = null;
function configStore() {
  if (!directStore) directStore = new ConfigStore(createCredentialStorage());
  return directStore;
}
const logger = () => defaultLogger();

let runtimeContext = null;
let patternsStore = null;
function getPatternsStore() {
  if (!patternsStore) patternsStore = patternsModule.createPatternsStore({ directory: CONFIG_DIR, logger: logger() });
  return patternsStore;
}
const TOGGLE_BUTTON_DEBOUNCE_MS = 180;
function ensureContext() {
  if (!runtimeContext) {
    runtimeContext = {
      inputCleanups: new Map(), hostWindowCleanups: new Map(), hostContentCleanups: new Map(), watchedCleanups: new Map(), injectTimers: new Set(), ipcRegistered: false, window: null, overlayView: null, overlayMode: false, overlayHost: null, overlayClosing: null, quitting: false, startedAt: Date.now(),
      installDir: '', iconPath: undefined, relayManager: null, hostContents: null,
      hostWindow: null, boundHostWindow: null, attachedContents: new WeakSet(), attachedInputs: new WeakSet(),
      watchedContents: new WeakSet(), hostTargets: new Set(), hostListeners: new WeakSet(), statusTimer: null, triggerUrl: null, triggerToken: null,
      triggerConsoleToken: null, quitListenersAttached: false, pillContents: null,
      lastButtonToggleAt: 0, handledClicks: new Map(), raiseTimer: null, raiseImmediate: null, raiseGeneration: 0,
      userPositioned: false, positionedHost: null, lastProgrammaticBounds: null, lastProgrammaticAt: 0,
      useAlwaysOnTopFallback: false, alwaysOnTopActive: false, appWindowListeners: null, webContentsListener: null,
      triggerMissingLogged: false, healthy: true,
      hotkeyRegistered: null, hotkeyError: null, lastHotkeyAt: 0, lastHotkeyHandledAt: 0, lastHotkeySource: null,
      hotkeyBlurTimer: null, hotkeySuspended: false,
      lastPillDiagnostics: null, lastFocusedElement: null,
      lastUpstreamError: null, routerController: null,
    };
  }
  return runtimeContext;
}

function normalizeHotkey(value) {
  if (value === undefined) return undefined;
  if (value === null || value === '' || value === HOTKEY_OFF || value === false) return HOTKEY_OFF;
  if (typeof value === 'string' && HOTKEY_KEYS.includes(value.toUpperCase())) return value.toUpperCase();
  return null;
}
function getHotkeyPreference() {
  const loaded = loadUiPreferences();
  if (loaded.hotkey === undefined) return DEFAULT_HOTKEY;
  return normalizeHotkey(loaded.hotkey) || DEFAULT_HOTKEY;
}
function isHotkeyEnabled(value = getHotkeyPreference()) {
  return HOTKEY_KEYS.includes(value);
}
function setHotkeyPreference(value) {
  const normalized = normalizeHotkey(value);
  if (!normalized) throw new Error(`Unsupported hotkey. Allowed: ${HOTKEY_KEYS.join(', ')}, ${HOTKEY_OFF}.`);
  saveUiPreferences({ hotkey: normalized });
  const ctx = ensureContext();
  clearHotkeyBlurTimer(ctx);
  logEmbeddedEvent('hotkey_changed', { hotkey: normalized });
  unregisterHotkey('changed');
  syncHotkeyForFocus();
  updatePillState();
  return normalized;
}
function processFocusedWindow(ctx = runtimeContext) {
  try {
    const { BaseWindow, BrowserWindow } = el();
    const focused = [];
    if (typeof BaseWindow?.getFocusedWindow === 'function') focused.push(BaseWindow.getFocusedWindow());
    if (typeof BrowserWindow?.getFocusedWindow === 'function') focused.push(BrowserWindow.getFocusedWindow());
    for (const win of focused) if (isValidHostWindow(win) && isWindowFocused(win)) return win;
    const all = [];
    if (typeof BaseWindow?.getAllWindows === 'function') all.push(...(BaseWindow.getAllWindows() || []));
    if (typeof BrowserWindow?.getAllWindows === 'function') all.push(...(BrowserWindow.getAllWindows() || []));
    for (const win of all) if (isValidHostWindow(win) && isWindowFocused(win)) return win;
  } catch { /* ignore */ }
  if (ctx) {
    if (isUsableWindow(ctx.window) && isWindowFocused(ctx.window)) return ctx.window;
    if (isValidHostWindow(ctx.hostWindow) && isWindowFocused(ctx.hostWindow)) return ctx.hostWindow;
    for (const contents of ctx.hostTargets || []) {
      const owner = hostWindowForContents(contents);
      if (isValidHostWindow(owner) && isWindowFocused(owner)) return owner;
    }
  }
  return null;
}
function isAppFocusedForHotkey(ctx = runtimeContext) {
  return Boolean(processFocusedWindow(ctx));
}
function clearHotkeyBlurTimer(ctx = ensureContext()) {
  if (ctx.hotkeyBlurTimer) {
    try { clearTimeout(ctx.hotkeyBlurTimer); } catch { /* ignore */ }
    ctx.hotkeyBlurTimer = null;
  }
}
function scheduleHotkeyBlurRelease() {
  const ctx = ensureContext();
  clearHotkeyBlurTimer(ctx);
  ctx.hotkeyBlurTimer = setTimeout(() => {
    ctx.hotkeyBlurTimer = null;
    const preference = getHotkeyPreference();
    if (!isHotkeyEnabled(preference)) { unregisterHotkey('button-only'); return; }
    if (isAppFocusedForHotkey(ctx)) { registerHotkey(); return; }
    unregisterHotkey('process-blur');
    logEmbeddedEvent('hotkey_blur_release_checked', { accelerator: preference, focused: false });
  }, HOTKEY_BLUR_RELEASE_MS);
  ctx.hotkeyBlurTimer.unref?.();
}
function unregisterHotkey(reason = 'blur') {
  const ctx = ensureContext();
  clearHotkeyBlurTimer(ctx);
  let accelerator = ctx.hotkeyRegistered || getHotkeyPreference();
  let registered = Boolean(ctx.hotkeyRegistered);
  try {
    const { globalShortcut } = el();
    if (globalShortcut && typeof globalShortcut.isRegistered === 'function') registered = registered || Boolean(globalShortcut.isRegistered(accelerator));
    if (registered && globalShortcut && typeof globalShortcut.unregister === 'function') globalShortcut.unregister(accelerator);
  } catch { /* ignore */ }
  const changed = Boolean(ctx.hotkeyRegistered) || registered;
  ctx.hotkeyRegistered = null;
  if (changed) logEmbeddedEvent('hotkey_unregistered', { accelerator, reason });
  return changed;
}
function registerHotkey() {
  const ctx = ensureContext();
  const preference = getHotkeyPreference();
  if (ctx.quitting || ctx.hotkeySuspended || !isHotkeyEnabled(preference)) return false;
  clearHotkeyBlurTimer(ctx);
  let globalShortcut;
  try { ({ globalShortcut } = el()); } catch { return false; }
  if (!globalShortcut || typeof globalShortcut.register !== 'function') {
    ctx.hotkeyError = 'globalShortcut is unavailable.';
    return false;
  }
  let actual = false;
  try { actual = typeof globalShortcut.isRegistered === 'function' && globalShortcut.isRegistered(preference); } catch { actual = false; }
  if (actual) {
    ctx.hotkeyRegistered = preference;
    ctx.hotkeyError = null;
    return true;
  }
  if (ctx.hotkeyRegistered && ctx.hotkeyRegistered !== preference) unregisterHotkey('re-register');
  ctx.hotkeyRegistered = null;
  try {
    const ok = globalShortcut.register(preference, () => {
      const current = runtimeContext;
      if (!current || !isAppFocusedForHotkey(current)) return;
      current.lastHotkeyAt = Date.now();
      current.lastHotkeySource = 'globalShortcut';
      logEmbeddedEvent('hotkey_pressed', { accelerator: preference, source: 'globalShortcut' });
      toggleEmbeddedWindow({ source: 'hotkey' });
    });
    let registered = ok;
    try { registered = registered || (typeof globalShortcut.isRegistered === 'function' && globalShortcut.isRegistered(preference)); } catch { /* ignore */ }
    if (registered) {
      ctx.hotkeyRegistered = preference;
      ctx.hotkeyError = null;
      logEmbeddedEvent('hotkey_registered', { accelerator: preference });
      return true;
    }
    ctx.hotkeyError = `globalShortcut.register returned false for ${preference}.`;
    logEmbeddedEvent('hotkey_register_failed', { accelerator: preference });
  } catch (error) {
    ctx.hotkeyError = error && error.message ? error.message : String(error);
    logEmbeddedEvent('hotkey_register_failed', { accelerator: preference, error: ctx.hotkeyError });
  }
  return false;
}
function hotkeyStatusPayload() {
  const ctx = ensureContext();
  const preference = getHotkeyPreference();
  let registered = Boolean(ctx.hotkeyRegistered);
  try {
    const { globalShortcut } = el();
    if (globalShortcut && typeof globalShortcut.isRegistered === 'function') registered = globalShortcut.isRegistered(preference);
  } catch { /* ignore */ }
  return {
    hotkey: preference,
    hotkeyEnabled: isHotkeyEnabled(preference),
    defaultHotkey: DEFAULT_HOTKEY,
    allowedHotkeys: [...HOTKEY_KEYS],
    registered,
    registeredAccelerator: registered ? preference : null,
    focused: isAppFocusedForHotkey(ctx),
    error: ctx.hotkeyError || null,
  };
}
function handleHotkeyFocus() {
  const ctx = ensureContext();
  clearHotkeyBlurTimer(ctx);
  if (!ctx.quitting && !ctx.hotkeySuspended) registerHotkey();
}
function syncHotkeyForFocus({ deferBlur = false } = {}) {
  const ctx = ensureContext();
  if (ctx.quitting || ctx.hotkeySuspended) { clearHotkeyBlurTimer(ctx); return false; }
  const preference = getHotkeyPreference();
  if (!isHotkeyEnabled(preference)) {
    clearHotkeyBlurTimer(ctx);
    ctx.hotkeyError = null;
    unregisterHotkey('button-only');
    return false;
  }
  if (isAppFocusedForHotkey(ctx)) {
    clearHotkeyBlurTimer(ctx);
    return registerHotkey();
  }
  ctx.hotkeyError = null;
  if (deferBlur) { scheduleHotkeyBlurRelease(); return false; }
  return unregisterHotkey('blur');
}

function agavaDir() { return CONFIG_DIR; }
function logsDir() { return LOGS_DIR; }
function backupsDir() { return BACKUPS_DIR; }
function runtimeDirPath() { return runtimeDir(); }
function dumpsDirPath() { return dataDirsDumpsDir(); }
function dataDirsDumpsDir() {
  try { return require('./data-dir.cjs').dumpsDir(); } catch { return path.join(CONFIG_DIR, 'dumps'); }
}

function readRuntimeBypass() {
  try { return configStore().readBypass(); } catch { return null; }
}
function routingBypass() {
  const bypass = configStore().readBypass();
  if (!bypass.proxyUrl) return bypass;
  return { ...bypass, proxyUrl: redactProxyUrl(bypass.proxyUrl) };
}
function routingSummary(bypass) {
  const routing = resolveGoogleRouting(bypass || configStore().readBypass());
  if (routing.mode === 'custom' && routing.proxy) return { mode: 'custom', proxy: redactProxyUrl(routing.proxy), strict: routing.strict === true };
  if (routing.mode === 'system' && routing.proxy) return { mode: 'system', proxy: redactProxyUrl(routing.proxy), strict: false };
  return { mode: 'direct', proxy: '', strict: false };
}

function preferencesFile() { return path.join(CONFIG_DIR, 'runtime-ui-preferences.json'); }
function loadUiPreferences() {
  try { return JSON.parse(fs.readFileSync(preferencesFile(), 'utf8')); } catch { return {}; }
}
function saveUiPreferences(changes) {
  const current = loadUiPreferences();
  const next = { ...current, ...changes };
  try { atomicWrite(preferencesFile(), JSON.stringify(next, null, 2)); } catch { /* best effort */ }
  return next;
}
function readGlobalSettings() {
  try { return configStore().readGlobalSettings(); } catch { return { debugLogging: false }; }
}

function integrateProfileStore() {
  const store = configStore();
  return {
    read: () => store.read(), list: () => store.list(), save: input => store.save(input),
    remove: id => store.remove(id), duplicate: (id, revision) => store.duplicate(id, revision),
    setModelsEnabled: (...args) => store.setModelsEnabled(...args), unseal: p => store.unseal(p),
    readBypass: () => store.readBypass(), saveBypass: input => store.saveBypass(input),
    readGlobalSettings: () => store.readGlobalSettings(), saveGlobalSettings: input => store.saveGlobalSettings(input),
    resolvedModels: () => store.resolvedModels(), readDebugLogging: () => store.readDebugLogging(),
    saveDebugLogging: enabled => store.saveDebugLogging(enabled),
    readSystemPrompt: () => store.readSystemPrompt(), saveSystemPrompt: input => store.saveSystemPrompt(input),
    exportSafe: () => store.exportSafe(), importSafe: doc => store.importSafe(doc), secureAvailable: () => store.secureAvailable(),
  };
}

function attachWindowGuards(window) {
  const contents = window.webContents || window;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const deny = event => event.preventDefault();
  contents.on('will-navigate', deny);
  contents.on('will-attach-webview', deny);
  try {
    contents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    contents.session.setPermissionCheckHandler(() => false);
  } catch { /* ignore */ }
  return () => { contents.removeListener('will-navigate', deny); contents.removeListener('will-attach-webview', deny); };
}

function logEmbeddedEvent(event, data = {}) {
  try { logger().info(event, { module: 'embedded', ...data }); } catch { /* Logging must never block the window controller. */ }
}
function isUsableWindow(win) {
  if (!win) return false;
  try { return !(typeof win.isDestroyed === 'function' && win.isDestroyed()); } catch { return false; }
}
function isOwnWindow(win) { return Boolean(win && runtimeContext?.window === win); }
function isValidHostWindow(win) {
  if (!isUsableWindow(win) || isOwnWindow(win)) return false;
  let BrowserWindow;
  try { ({ BrowserWindow } = el()); } catch { /* fall through to duck typing */ }
  if (BrowserWindow && typeof BrowserWindow === 'function') {
    try { if (win instanceof BrowserWindow) return true; } catch { /* ignore */ }
  }
  return typeof win.getBounds === 'function' && typeof win.isFocused === 'function' &&
    (win.webContents != null || typeof win.setParentWindow === 'function');
}
function hostWindowForContents(contents) {
  if (!contents || (typeof contents.isDestroyed === 'function' && contents.isDestroyed())) return null;
  try {
    if (typeof contents.getOwnerBrowserWindow === 'function') {
      const owner = contents.getOwnerBrowserWindow();
      if (isValidHostWindow(owner)) return owner;
    }
  } catch { /* ignore */ }
  try {
    const { BaseWindow, BrowserWindow } = el();
    const matches = win => {
      if (!win || !isValidHostWindow(win)) return false;
      try {
        if (typeof win.webContents !== 'undefined' && win.webContents === contents) return true;
      } catch { /* ignore */ }
      return false;
    };
    if (BaseWindow && typeof BaseWindow.getAllWindows === 'function') {
      const found = BaseWindow.getAllWindows().find(matches);
      if (found) return found;
    }
    if (BrowserWindow && typeof BrowserWindow.getAllWindows === 'function') {
      const found = BrowserWindow.getAllWindows().find(matches);
      if (found) return found;
    }
  } catch { /* ignore */ }
  return null;
}
function isPlausibleHostWindow(win) {
  if (!isValidHostWindow(win)) return false;
  const ctx = runtimeContext;
  if (!ctx) return false;
  if (ctx.hostWindow === win) return true;
  if (ctx.hostTargets) {
    for (const contents of ctx.hostTargets) {
      if (hostWindowForContents(contents) === win) return true;
    }
  }
  if (ctx.hostContents && hostWindowForContents(ctx.hostContents) === win) return true;
  try {
    if (win.webContents && isHubContents(win.webContents)) return true;
  } catch { /* ignore */ }
  return false;
}
function callWindow(win, method, ...args) {
  try { if (win && typeof win[method] === 'function') return win[method](...args); } catch { /* best effort */ }
  return undefined;
}
function isWindowFocused(win) { return Boolean(callWindow(win, 'isFocused')); }
function isWindowVisible(win) { return Boolean(callWindow(win, 'isVisible')); }
function normalizeWindowBounds(value) {
  if (!value || typeof value !== 'object') return null;
  const { x, y, width, height } = value;
  if (![x, y, width, height].every(Number.isFinite) || width < 320 || height < 240) return null;
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}
function sameBounds(a, b) {
  return Boolean(a && b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height);
}
function getDisplayAreas() {
  try {
    const { screen } = el();
    if (screen && typeof screen.getAllDisplays === 'function') {
      const displays = screen.getAllDisplays();
      if (Array.isArray(displays)) {
        const areas = displays.map(d => d && (d.workArea || d.bounds))
          .filter(a => a && [a.x, a.y, a.width, a.height].every(Number.isFinite) && a.width > 0 && a.height > 0);
        if (areas.length) return areas;
      }
    }
  } catch { /* ignore */ }
  return null;
}
function isBoundsVisibleOnDisplays(bounds, areas = getDisplayAreas()) {
  const rect = normalizeWindowBounds(bounds);
  if (!rect) return false;
  if (!areas || !areas.length) return true;
  return areas.some(area => {
    const overlapX = Math.min(rect.x + rect.width, area.x + area.width) - Math.max(rect.x, area.x);
    const overlapY = Math.min(rect.y + rect.height, area.y + area.height) - Math.max(rect.y, area.y);
    return overlapX >= 64 && overlapY >= 32;
  });
}
function setAlwaysOnTopSafe(win, enabled, level) {
  if (!isUsableWindow(win) || typeof win.setAlwaysOnTop !== 'function') return;
  try {
    if (enabled) win.setAlwaysOnTop(true, level || 'floating');
    else win.setAlwaysOnTop(false);
    ensureContext().alwaysOnTopActive = Boolean(enabled);
  } catch { /* fallback must never break window control */ }
}
function syncAlwaysOnTopFallback() {
  const ctx = ensureContext();
  const win = ctx.window;
  if (!isUsableWindow(win)) return;
  if (!ctx.useAlwaysOnTopFallback) {
    if (ctx.alwaysOnTopActive) setAlwaysOnTopSafe(win, false);
    return;
  }
  const host = ctx.hostWindow;
  const focused = isWindowFocused(win) || (isValidHostWindow(host) && isWindowFocused(host));
  if (isWindowVisible(win) && focused) setAlwaysOnTopSafe(win, true, 'floating');
  else if (ctx.alwaysOnTopActive) setAlwaysOnTopSafe(win, false);
}
function attachHostWindowListeners(host) {
  const ctx = ensureContext();
  if (!isValidHostWindow(host) || ctx.hostListeners.has(host)) return;
  ctx.hostListeners.add(host);
  const onFocus = () => {
    if (runtimeContext?.hostWindow === host) {
      bindHostWindow(host);
      syncAlwaysOnTopFallback();
    }
    handleHotkeyFocus();
  };
  const onShow = () => { if (runtimeContext?.hostWindow === host) bindHostWindow(host); };
  const onBlur = () => {
    if (runtimeContext?.hostWindow === host) syncAlwaysOnTopFallback();
    syncHotkeyForFocus({ deferBlur: true });
  };
  const onHidden = () => {
    const current = runtimeContext;
    if (current?.hostWindow === host && isUsableWindow(current.window)) setAlwaysOnTopSafe(current.window, false);
  };
  const onClosed = () => {
    const current = runtimeContext;
    if (current && current.hostWindow === host) {
      current.hostWindow = null;
      current.boundHostWindow = null;
      if (isUsableWindow(current.window) && typeof current.window.setParentWindow === 'function') {
        try { current.window.setParentWindow(null); } catch { /* ignore */ }
      }
      if (isUsableWindow(current.window)) setAlwaysOnTopSafe(current.window, false);
    }
  };
  try {
    host.on('focus', onFocus); host.on('show', onShow); host.on('blur', onBlur);
    host.on('hide', onHidden); host.on('minimize', onHidden); host.on('closed', onClosed);
  } catch { /* ignore */ }
  ctx.hostWindowCleanups.set(host, () => {
    for (const [event, fn] of [['focus',onFocus],['show',onShow],['blur',onBlur],['hide',onHidden],['minimize',onHidden],['closed',onClosed]]) host.removeListener?.(event, fn);
    ctx.hostListeners.delete(host);
  });
}
function bindHostWindow(host, { force = false } = {}) {
  const ctx = ensureContext();
  const win = ctx.window;
  if (!isValidHostWindow(host)) return false;
  const changed = ctx.hostWindow !== host;
  ctx.hostWindow = host;
  attachHostWindowListeners(host);
  if (win?.overlay) { win.setHost(host); ctx.boundHostWindow = host; ctx.useAlwaysOnTopFallback = false; return true; }
  if (isUsableWindow(win) && (force || changed || ctx.boundHostWindow !== host)) {
    let bound = false;
    if (typeof win.setParentWindow === 'function') {
      try { win.setParentWindow(host); bound = true; } catch { bound = false; }
    }
    ctx.boundHostWindow = bound ? host : null;
    ctx.useAlwaysOnTopFallback = !bound;
    if (bound && ctx.alwaysOnTopActive) setAlwaysOnTopSafe(win, false);
  }
  syncAlwaysOnTopFallback();
  return true;
}
function ensureAppWindowListeners() {
  const ctx = ensureContext();
  if (ctx.appWindowListeners) return;
  let app;
  try { ({ app } = el()); } catch { return; }
  if (!app || typeof app.on !== 'function') return;
  const onFocus = (_event, focused) => {
    const current = runtimeContext;
    if (!current) return;
    handleHotkeyFocus();
    if (focused === current.window) { syncAlwaysOnTopFallback(); return; }
    if (isPlausibleHostWindow(focused)) {
      bindHostWindow(focused);
      syncAlwaysOnTopFallback();
    } else if (focused && focused !== current.hostWindow && isUsableWindow(current.window)) {
      setAlwaysOnTopSafe(current.window, false);
    }
  };
  const onBlur = (_event, blurred) => {
    const current = runtimeContext;
    if (!current || !isUsableWindow(current.window)) { syncHotkeyForFocus({ deferBlur: true }); return; }
    if (blurred === current.window || blurred === current.hostWindow) setAlwaysOnTopSafe(current.window, false);
    syncHotkeyForFocus({ deferBlur: true });
  };
  const onCreated = (_event, created) => {
    const current = runtimeContext;
    if (!current || !isUsableWindow(current.window)) return;
    // BaseWindow host windows do not emit browser-window-created; bind any
    // newly created hub window as a parent candidate when none is active yet.
    if (!current.hostWindow && isPlausibleHostWindow(created)) bindHostWindow(created);
  };
  try {
    app.on('browser-window-focus', onFocus);
    app.on('browser-window-blur', onBlur);
    app.on('browser-window-created', onCreated);
    ctx.appWindowListeners = { onFocus, onBlur, onCreated };
  } catch { /* ignore */ }
}
function attachInputListener(contents) {
  const ctx = ensureContext();
  if (!contents || typeof contents.on !== 'function' || ctx.attachedInputs.has(contents)) return false;
  ctx.attachedInputs.add(contents);
  const inputListener = (event, input) => {
    const own = runtimeContext?.window?.webContents === contents;
    const configured = getHotkeyPreference();
    const actualRegistered = () => {
      try {
        const { globalShortcut } = el();
        return Boolean(globalShortcut && typeof globalShortcut.isRegistered === 'function' && globalShortcut.isRegistered(configured));
      } catch { return false; }
    };
    if (isHotkeyEnabled(configured) && isHotkeyInput(input, configured)) {
      // globalShortcut is authoritative. Never run a renderer fallback while it
      // is registered, regardless of callback/event ordering.
      const current = runtimeContext || ensureContext();
      const now = Date.now();
      if (actualRegistered()) {
        try { if (event && typeof event.preventDefault === 'function') event.preventDefault(); } catch { /* ignore */ }
        return;
      }
      try { if (event && typeof event.preventDefault === 'function') event.preventDefault(); } catch { /* ignore */ }
      current.lastHotkeyHandledAt = now;
      current.lastHotkeySource = 'before-input-event';
      logEmbeddedEvent('hotkey_pressed', { accelerator: configured, source: 'before-input-event' });
      toggleEmbeddedWindow({ source: 'hotkey' });
      return;
    }
    if (own && isEscapeInput(input)) {
      try { if (event && typeof event.preventDefault === 'function') event.preventDefault(); } catch { /* ignore */ }
      hideEmbeddedWindow();
    }
  };
  contents.on('before-input-event', inputListener);
  ctx.inputCleanups.set(contents, () => { contents.removeListener('before-input-event', inputListener); ctx.attachedInputs.delete(contents); ctx.inputCleanups.delete(contents); });
  return true;
}
function isHotkeyInput(input, key = getHotkeyPreference()) {
  if (!input || input.type !== 'keyDown' || input.isAutoRepeat) return false;
  if (input.control || input.shift || input.alt || input.meta) return false;
  if (!HOTKEY_KEYS.includes(key)) return false;
  return input.key === key || input.code === key;
}
function isEscapeInput(input) {
  return Boolean(input && input.type === 'keyDown' && !input.isAutoRepeat && input.key === 'Escape');
}
function attachShortcuts(window) {
  if (!window) return;
  attachInputListener(window.webContents || window);
}

function findOpenWindow() {
  try {
    const { BaseWindow, BrowserWindow } = el();
    const own = runtimeContext?.window;
    const candidates = [];
    const add = win => {
      if (!win || win === own || candidates.includes(win) || !isValidHostWindow(win)) return;
      candidates.push(win);
    };
    const hostContents = runtimeContext?.hostContents;
    if (hostContents) add(hostWindowForContents(hostContents));
    if (runtimeContext?.hostTargets) {
      for (const contents of runtimeContext.hostTargets) add(hostWindowForContents(contents));
    }
    const focused = typeof BaseWindow?.getFocusedWindow === 'function' ? BaseWindow.getFocusedWindow()
      : typeof BrowserWindow?.getFocusedWindow === 'function' ? BrowserWindow.getFocusedWindow() : null;
    add(focused);
    if (BaseWindow && typeof BaseWindow.getAllWindows === 'function') {
      for (const win of BaseWindow.getAllWindows()) add(win);
    }
    if (BrowserWindow && typeof BrowserWindow.getAllWindows === 'function') {
      for (const win of BrowserWindow.getAllWindows()) add(win);
    }
    const plausible = candidates.filter(isPlausibleHostWindow);
    const pool = plausible.length ? plausible : candidates;
    const focusedCandidate = pool.find(win => isWindowFocused(win));
    const visible = pool.find(win => isWindowVisible(win));
    return focusedCandidate || visible || pool[0] || null;
  } catch { return null; }
}

function positionOverHost(window, host, ctx = runtimeContext) {
  try {
    if (!host || !isUsableWindow(host) || typeof host.getBounds !== 'function' || typeof window.setBounds !== 'function') return false;
    const bounds = host.getBounds();
    if (!bounds || bounds.width < 320 || bounds.height < 240) return false;
    const width = Math.min(1040, Math.max(720, bounds.width - 80));
    const height = Math.min(760, Math.max(520, bounds.height - 80));
    const x = Math.round(bounds.x + Math.max(0, (bounds.width - width) / 2));
    const y = Math.round(bounds.y + Math.max(0, (bounds.height - height) / 2));
    const next = { x, y, width, height };
    if (ctx) { ctx.lastProgrammaticBounds = { ...next }; ctx.lastProgrammaticAt = Date.now(); ctx.userPositioned = false; }
    window.setBounds(next);
    return true;
  } catch { return false; }
}

function resolveIconPath() {
  const candidates = [
    path.join(__dirname, 'ui', 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    path.join(__dirname, 'ui', 'assets', 'icon.png'),
  ];
  for (const candidate of candidates) {
    try { if (fs.existsSync(candidate)) return candidate; } catch { /* ignore */ }
  }
  return undefined;
}

function overlayHostBounds(host) {
  try {
    const bounds = typeof host.getContentBounds === 'function' ? host.getContentBounds() : host.getBounds?.();
    if (!bounds) return { x: 0, y: 0, width: 1, height: 1 };
    return { x: 0, y: 0, width: Math.max(1, bounds.width), height: Math.max(1, bounds.height) };
  } catch { return { x: 0, y: 0, width: 1, height: 1 }; }
}

function createEmbeddedOverlay(initialHost, uiDir, ctx) {
  let view, cleanupOnFailure;
  try {
    const { WebContentsView } = el();
    if (ctx.overlayDisabled || typeof WebContentsView !== 'function' || !initialHost?.contentView?.addChildView) return null;
    const { EventEmitter } = require('node:events');
    view = new WebContentsView({ webPreferences: {
      preload: path.join(uiDir, 'preload.cjs'), contextIsolation: true, nodeIntegration: false,
      sandbox: true, partition: 'agava-runtime',
    } });
    view.setBackgroundColor?.('#00000000');
    view.webContents.setBackgroundColor?.('#00000000');
    const events = new EventEmitter();
    let host = initialHost, visible = false, detached = true, destroyed = false, closeTimer = null, themeTimer = null;
    let loaded = false, themeGeneration = 0, lastTheme = '', rect = null;
    const hostListeners = [];
    const removeGuards = attachWindowGuards(view.webContents);
    attachShortcuts(view.webContents);
    const bounds = () => overlayHostBounds(host);
    const payload = () => ({ open: visible, overlay: true, rect: rect || { x: 12, y: Math.max(0,bounds().height - 56), width: 28, height: 28 },
      theme: normalizeIdeTheme(ctx.nativeTheme), reducedMotion: ctx.nativeReducedMotion === true });
    const sendState = () => { if (loaded && !destroyed) { try { view.webContents.send('agava:overlay-state', payload()); } catch {} } };
    const stopTheme = () => { ++themeGeneration; if (themeTimer) clearInterval(themeTimer); themeTimer = null; };
    const refreshTheme = async () => {
      if (destroyed || !visible) return;
      const generation = ++themeGeneration;
      const contents = ctx.hostContents && hostWindowForContents(ctx.hostContents) === host ? ctx.hostContents : host?.webContents;
      try {
        if (!contents?.executeJavaScript) return;
        const snapshot = await contents.executeJavaScript(themeSnapshotScript, true);
        if (destroyed || !visible || generation !== themeGeneration) return;
        const theme = normalizeIdeTheme(snapshot);
        ctx.nativeTheme = theme; ctx.nativeReducedMotion = snapshot?.reducedMotion === true;
        try { writeThemeSnapshot(theme, { dataDirectory: CONFIG_DIR }); } catch { /* Best-effort cache for standalone launcher. */ }
        const next = JSON.stringify([theme,ctx.nativeReducedMotion]);
        if (next !== lastTheme) { lastTheme = next; sendState(); }
      } catch { /* Use the exact static palette when the IDE has no usable styles yet. */ }
    };
    const detach = (focus = true) => {
      if (detached) return;
      try { host.contentView.removeChildView(view); } catch {}
      detached = true;
      if (focus) { try { host.focus?.(); (ctx.hostContents || host.webContents)?.focus?.(); } catch {} }
    };
    const cancelClose = () => { if (closeTimer) clearTimeout(closeTimer); closeTimer = null; };
    const show = options => {
      if (destroyed) return false;
      const reopening = !visible;
      cancelClose(); rect = sanitizeTriggerRect(options?.rect) || (reopening ? null : rect);
      if (detached) { host.contentView.addChildView(view); detached = false; }
      visible = true; view.setBounds(bounds()); sendState();
      if (!themeTimer) { void refreshTheme(); themeTimer = setInterval(refreshTheme, 750); themeTimer.unref?.(); }
      events.emit('show'); return true;
    };
    const hide = () => {
      if (!visible || destroyed) return;
      visible = false; stopTheme(); sendState(); events.emit('hide');
      cancelClose(); closeTimer = setTimeout(() => { closeTimer = null; if (!visible && !destroyed) detach(); }, ctx.nativeReducedMotion ? 0 : 155);
      closeTimer.unref?.();
    };
    const clearHostListeners = () => { for (const [event,fn] of hostListeners.splice(0)) host.removeListener?.(event,fn); };
    const listenHost = () => {
      const resize = () => { if (!destroyed && !detached) { try { view.setBounds(bounds()); } catch {} } };
      for (const event of ['resize','maximize','unmaximize','enter-full-screen','leave-full-screen']) {
        host.on?.(event,resize); hostListeners.push([event,resize]);
      }
      host.on?.('closed',destroy); hostListeners.push(['closed',destroy]);
    };
    const setHost = next => {
      if (destroyed || next === host || !next?.contentView?.addChildView) return false;
      const attached = !detached;
      detach(false); clearHostListeners(); host = next; ctx.overlayHost = next; listenHost();
      if (attached) { host.contentView.addChildView(view); detached = false; view.setBounds(bounds()); }
      if (visible) { void refreshTheme(); sendState(); }
      return true;
    };
    const didLoad = () => { loaded = true; sendState(); };
    const contentsDestroyed = () => destroy();
    const destroy = () => {
      if (destroyed) return;
      cancelClose(); stopTheme(); detach(false); visible = false; destroyed = true; clearHostListeners();
      view.webContents.removeListener?.('dom-ready',didLoad);
      view.webContents.removeListener?.('did-finish-load',didLoad); view.webContents.removeListener?.('destroyed',contentsDestroyed); removeGuards(); ctx.inputCleanups.get(view.webContents)?.();
      try { if (typeof view.webContents.close === 'function') view.webContents.close(); else view.webContents.destroy?.(); } catch {}
      if (ctx.window === shim) { ctx.window = null; ctx.overlayView = null; ctx.overlayHost = null; ctx.overlayMode = false; }
      events.emit('closed'); events.removeAllListeners();
    };
    const shim = { overlay: true, webContents: view.webContents, isDestroyed: () => destroyed || Boolean(view.webContents.isDestroyed?.()),
      isVisible: () => visible, isClosing: () => Boolean(closeTimer), isFocused: () => Boolean(view.webContents.isFocused?.()),
      isMinimized: () => false, isAlwaysOnTop: () => false, getParentWindow: () => host,
      show, hide, setHost, destroy, getOverlayState: payload, refreshTheme,
      focus: () => view.webContents.focus?.(), moveTop: () => {}, getBounds: bounds, setBounds: () => view.setBounds(bounds()),
      on: (...args) => { events.on(...args); return shim; }, removeListener: (...args) => { events.removeListener(...args); return shim; },
    };
    cleanupOnFailure = destroy;
    ctx.overlayView = view; ctx.overlayHost = host; ctx.overlayMode = true; ctx.window = shim; ctx.boundHostWindow = host;
    view.webContents.on('dom-ready',didLoad); view.webContents.on('did-finish-load',didLoad); view.webContents.on('destroyed',contentsDestroyed); listenHost();
    const loading = view.webContents.loadFile(path.join(uiDir,'index.html'));
    loading?.catch?.(() => { const reopen = visible; ctx.overlayDisabled = true; destroy(); if (reopen && !ctx.quitting) showEmbeddedWindow(ctx.overlayOpenOptions || {}); });
    return shim;
  } catch {
    try { if (cleanupOnFailure) cleanupOnFailure(); else view?.webContents?.close?.(); } catch {}
    return null;
  }
}

function createEmbeddedWindow({ parent, iconPath } = {}) {
  const ctx = ensureContext();
  if (ctx.window && !ctx.window.isDestroyed()) return ctx.window;
  const { BrowserWindow } = el();
  const uiCandidates = [path.join(__dirname, 'ui'), path.join(__dirname, '..', 'ui')];
  const uiDir = uiCandidates.find(dir => fs.existsSync(path.join(dir, 'index.html'))) || uiCandidates[0];
  const loaded = loadUiPreferences();
  const host = isValidHostWindow(parent) ? parent : findOpenWindow();
  const savedBounds = normalizeWindowBounds(loaded.windowBounds);
  const savedVisible = savedBounds ? isBoundsVisibleOnDisplays(savedBounds) : false;
  ctx.hostWindow = host || null;
  ctx.boundHostWindow = null;
  ctx.useAlwaysOnTopFallback = !host;
  ctx.positionedHost = null;
  if (host) {
    const overlay = createEmbeddedOverlay(host, uiDir, ctx);
    if (overlay) {
      ensureAppWindowListeners();
      attachHostWindowListeners(host);
      return overlay;
    }
  }
  let window;
  const baseOptions = {
    width: 1040, height: 760, minWidth: 880, minHeight: 600, show: false, frame: false,
    modal: false, movable: true, resizable: true, minimizable: true, maximizable: false,
    backgroundColor: '#111214', title: 'AGAVA', icon: iconPath || ctx.iconPath || resolveIconPath(),
    webPreferences: {
      preload: path.join(uiDir, 'preload.cjs'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
      partition: 'agava-runtime',
    },
  };
  try {
    window = new BrowserWindow({ ...baseOptions, ...(host ? { parent: host } : {}) });
    if (host) { ctx.boundHostWindow = host; ctx.useAlwaysOnTopFallback = false; }
  } catch {
    // Some BaseWindow hosts reject Electron parent binding; keep the window
    // usable and fall back to focus-scoped always-on-top instead.
    window = new BrowserWindow(baseOptions);
    ctx.useAlwaysOnTopFallback = true;
  }
  ctx.window = window;
  ensureAppWindowListeners();
  if (host) {
    positionOverHost(window, host, ctx);
    ctx.positionedHost = host;
  } else {
    callWindow(window, 'center');
  }
  attachWindowGuards(window);
  attachShortcuts(window);
  window.on('close', event => {
    if (!ctx.quitting) { event.preventDefault(); hideEmbeddedWindow(); }
  });
  window.on('closed', () => {
    clearHotkeyBlurTimer(ctx);
    if (ctx.window === window) { ctx.window = null; ctx.boundHostWindow = null; ctx.raiseGeneration++; }
    syncHotkeyForFocus({ deferBlur: true });
  });
  window.on('focus', () => { syncAlwaysOnTopFallback(); handleHotkeyFocus(); });
  window.on('blur', () => {
    if (ctx.useAlwaysOnTopFallback || ctx.alwaysOnTopActive) setAlwaysOnTopSafe(window, false);
    syncHotkeyForFocus({ deferBlur: true });
  });
  window.on('show', () => { if (ctx.hostWindow) bindHostWindow(ctx.hostWindow); syncAlwaysOnTopFallback(); });
  window.on('hide', () => {
    if (ctx.alwaysOnTopActive || ctx.useAlwaysOnTopFallback) setAlwaysOnTopSafe(window, false);
    syncHotkeyForFocus({ deferBlur: true });
  });
  const rememberMoved = () => {
    if (!isUsableWindow(window)) return;
    const rect = normalizeWindowBounds(callWindow(window, 'getBounds'));
    if (!rect) return;
    if (ctx.lastProgrammaticBounds && sameBounds(rect, ctx.lastProgrammaticBounds) && Date.now() - ctx.lastProgrammaticAt < 500) return;
    ctx.userPositioned = true;
    ctx.positionedHost = ctx.hostWindow || ctx.positionedHost;
    saveUiPreferences({ windowBounds: rect });
  };
  window.on('moved', rememberMoved);
  window.on('resized', rememberMoved);
  if (host) attachHostWindowListeners(host);
  if (typeof window.loadFile === 'function') window.loadFile(path.join(uiDir, 'index.html')).catch(() => {});
  // Electron can emit browser-window-focus/created before a window is bound;
  // re-check after creation so a BaseWindow host is never missed.
  if (host) bindHostWindow(host, { force: false });
  return window;
}

let embeddedWindow = null;
let runtimeState = { quitting: false, startedAt: Date.now() };

function getEmbeddedWindow(options = {}) {
  const ctx = ensureContext();
  if (!ctx.window || ctx.window.isDestroyed()) {
    ctx.window = createEmbeddedWindow(options);
    embeddedWindow = ctx.window;
    registerIpcHandlers();
  }
  return ctx.window;
}

function hostBounds() {
  try {
    const host = runtimeContext?.hostWindow || findOpenWindow();
    if (host && typeof host.getBounds === 'function') return host.getBounds();
  } catch { /* ignore */ }
  return null;
}

function raiseEmbeddedWindow(window) {
  const ctx = ensureContext();
  if (!isUsableWindow(window)) return;
  if (window.overlay) { window.show(ctx.overlayOpenOptions); window.focus(); return; }
  if (callWindow(window, 'isMinimized')) callWindow(window, 'restore');
  callWindow(window, 'show');
  callWindow(window, 'moveTop');
  callWindow(window, 'focus');
  syncAlwaysOnTopFallback();
  const generation = ++ctx.raiseGeneration;
  const refocus = () => {
    if (!runtimeContext || runtimeContext.raiseGeneration !== generation) return;
    if (!isUsableWindow(window) || !isWindowVisible(window)) return;
    callWindow(window, 'moveTop');
    callWindow(window, 'focus');
    syncAlwaysOnTopFallback();
  };
  if (ctx.raiseImmediate && typeof clearImmediate === 'function') { try { clearImmediate(ctx.raiseImmediate); } catch { /* ignore */ } }
  if (ctx.raiseTimer) { try { clearTimeout(ctx.raiseTimer); } catch { /* ignore */ } }
  if (typeof setImmediate === 'function') ctx.raiseImmediate = setImmediate(refocus);
  ctx.raiseTimer = setTimeout(refocus, 0);
}

function showEmbeddedWindow(options = {}) {
  const ctx = ensureContext();
  ctx.overlayOpenOptions = options;
  const window = getEmbeddedWindow();
  if (!isUsableWindow(window)) return;
  const host = findOpenWindow();
  if (host) {
    bindHostWindow(host);
    if (!window.overlay) {
      positionOverHost(window, host, ctx);
      ctx.positionedHost = host;
    }
  } else if (!window.overlay) {
    callWindow(window, 'center');
  }
  raiseEmbeddedWindow(window);
  sendRuntimeEvent({ type: 'state-changed', visible: true });
  updatePillState();
}

function hideEmbeddedWindow() {
  const ctx = ensureContext();
  if (ctx.raiseTimer) { try { clearTimeout(ctx.raiseTimer); } catch { /* ignore */ } ctx.raiseTimer = null; }
  if (ctx.raiseImmediate && typeof clearImmediate === 'function') { try { clearImmediate(ctx.raiseImmediate); } catch { /* ignore */ } ctx.raiseImmediate = null; }
  ctx.raiseGeneration++;
  if (isUsableWindow(ctx.window)) {
    callWindow(ctx.window, 'hide');
    if (ctx.alwaysOnTopActive || ctx.useAlwaysOnTopFallback) setAlwaysOnTopSafe(ctx.window, false);
  }
  sendRuntimeEvent({ type: 'state-changed', visible: false });
  updatePillState();
}

function toggleEmbeddedWindow(options = {}) {
  const ctx = ensureContext();
  const config = typeof options === 'string' ? { source: options } : (options && typeof options === 'object' ? options : {});
  const source = typeof config.source === 'string' ? config.source : 'toggle';
  const clickId = typeof config.clickId === 'string' ? config.clickId : '';
  const now = Date.now();
  if (clickId) {
    if (ctx.handledClicks.has(clickId)) {
      logEmbeddedEvent('ui_toggle_duplicate_click', { source, clickId });
      return false;
    }
    ctx.handledClicks.set(clickId, now);
    for (const [id, at] of ctx.handledClicks) if (now - at > 3000) ctx.handledClicks.delete(id);
  }
  const debounceMs = Number.isFinite(config.debounceMs) ? Math.max(0, config.debounceMs)
    : source === 'button' ? TOGGLE_BUTTON_DEBOUNCE_MS : 0;
  if (source === 'button' && !ctx.window?.isClosing?.() && debounceMs > 0 && now - ctx.lastButtonToggleAt < debounceMs) {
    logEmbeddedEvent('ui_toggle_debounced', { source, clickId: clickId || null });
    return false;
  }
  if (source === 'button') ctx.lastButtonToggleAt = now;
  const win = ctx.window;
  const usable = isUsableWindow(win);
  const visible = usable && isWindowVisible(win);
  const focused = usable && isWindowFocused(win);
  const minimized = usable && Boolean(callWindow(win, 'isMinimized'));
  let action;
  if (source === 'button') {
    // Clicking the sidebar button focuses the IDE, so isFocused() is false even
    // when the AGAVA window is visibly open. Button clicks must close it.
    if (visible && !minimized) { hideEmbeddedWindow(); action = 'hide'; }
    else { showEmbeddedWindow({ ...config, source }); action = 'show'; }
  } else if (source === 'hotkey') {
    const parent = typeof win?.getParentWindow === 'function' ? callWindow(win, 'getParentWindow') : ctx.boundHostWindow;
    const onTop = typeof win?.isAlwaysOnTop === 'function' ? callWindow(win, 'isAlwaysOnTop') : ctx.alwaysOnTopActive;
    const attachedAboveHost = isValidHostWindow(parent) || Boolean(onTop);
    if (visible && !minimized && (focused || attachedAboveHost)) { hideEmbeddedWindow(); action = 'hide'; }
    else { showEmbeddedWindow({ ...config, source }); action = 'show'; }
  } else {
    if (visible && !minimized && focused) { hideEmbeddedWindow(); action = 'hide'; }
    else { showEmbeddedWindow({ ...config, source }); action = 'show'; }
  }
  logEmbeddedEvent('ui_toggle', { source, clickId: clickId || null, action, visibleBefore: visible, focusedBefore: focused });
  return true;
}

function isVisible() {
  try { return Boolean(runtimeContext?.window && !runtimeContext.window.isDestroyed() && runtimeContext.window.isVisible()); }
  catch { return false; }
}

function sendRuntimeEvent(payload) {
  try {
    if (runtimeContext?.window && !runtimeContext.window.isDestroyed()) runtimeContext.window.webContents.send('agava:event', payload);
  } catch { /* ignore */ }
}
function sendHostEvent(payload) {
  try {
    if (runtimeContext?.hostContents && !runtimeContext.hostContents.isDestroyed()) runtimeContext.hostContents.send('agava:host-event', payload);
  } catch { /* best effort */ }
}

function setRouterController(controller) {
  const ctx = ensureContext();
  ctx.routerController = controller || null;
}

function sanitizeUpstreamError(error) {
  if (!error || typeof error !== 'object') return null;
  const timestamp = Number.isFinite(error.timestamp) ? error.timestamp : Date.now();
  const status = Number.isInteger(error.status) && error.status >= 100 && error.status <= 599 ? error.status : undefined;
  const code = typeof error.code === 'string' ? error.code.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 64) : '';
  const type = typeof error.type === 'string' ? error.type.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 64) : '';
  const providerName = typeof error.providerName === 'string' ? error.providerName.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 120) : '';
  const modelId = typeof error.modelId === 'string' ? error.modelId.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 200) : '';
  const message = typeof error.message === 'string' ? error.message.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 1500) : '';
  if (!status && !code && !type && !message) return null;
  return { timestamp, providerName, modelId, ...(status !== undefined ? { status } : {}), code, type, message };
}

function setLastUpstreamError(error) {
  const ctx = ensureContext();
  ctx.lastUpstreamError = sanitizeUpstreamError(error);
  sendRuntimeEvent({ type: 'upstream-error', error: ctx.lastUpstreamError });
  updatePillState();
  return ctx.lastUpstreamError;
}

function getLastUpstreamError() {
  const ctx = ensureContext();
  if (ctx.lastUpstreamError) return { ...ctx.lastUpstreamError };
  const fromRouter = ctx.routerController?.getLastUpstreamError?.();
  return fromRouter ? sanitizeUpstreamError(fromRouter) : null;
}

function pickerModelsPayload() {
  try {
    const profiles = configStore().list();
    const overrides = runtimeContext?.routerController?.getThinkingOverrides?.() || {};
    const result = [];
    for (const profile of profiles) {
      if (profile.enabled === false) continue;
      for (const model of profile.models || []) {
        if (model.enabled === false) continue;
        const hasSampling = (model.temperature !== undefined && model.temperature !== '') || (model.topP !== undefined && model.topP !== '');
        const thinkingLevels = Array.isArray(model.thinkingLevels) ? model.thinkingLevels : (model.supportsThinking === true ? ['low', 'medium', 'high', 'xhigh'] : []);
        result.push({
          id: String(model.id || ''),
          profileId: String(profile.id || ''),
          profileName: String(profile.name || ''),
          model: String(model.model || ''),
          label: String(model.label || model.model || ''),
          icon: (model.icon && model.icon !== 'auto') ? model.icon : (profile.icon || 'auto'),
          contextWindow: Number(model.contextWindow) || 128000,
          maxOutputTokens: Number(model.maxOutputTokens) || 8192,
          temperature: model.temperature === undefined || model.temperature === null || model.temperature === '' ? '' : Number(model.temperature),
          topP: model.topP === undefined || model.topP === null || model.topP === '' ? '' : Number(model.topP),
          supportsImages: model.supportsImages === true,
          advancedParameters: model.advancedParameters !== undefined ? model.advancedParameters === true : hasSampling,
          reasoningEffort: String(model.reasoningEffort || ''),
          thinkingLevels,
          supportsThinking: thinkingLevels.length >= 2,
          thinkingOverride: typeof overrides[model.id] === 'string' ? overrides[model.id] : '',
        });
      }
    }
    return result;
  } catch {
    return [];
  }
}

function handlePickerCommand(raw) {
  let command;
  try { command = JSON.parse(raw); } catch { return { ok: false, error: 'invalid_json' }; }
  if (!command || typeof command !== 'object' || Array.isArray(command)) return { ok: false, error: 'invalid_command' };
  if (command.type === 'thinking-override') {
    const modelId = typeof command.modelId === 'string' ? command.modelId : '';
    const effort = command.effort === 'max' ? 'max' : '';
    if (!modelId) return { ok: false, error: 'missing_model_id' };
    try { runtimeContext?.routerController?.setThinkingOverride?.(modelId, effort); } catch { /* ignore */ }
    logEmbeddedEvent('picker_thinking_override', { modelId, effort: effort || null });
    updatePillState();
    return { ok: true, modelId, effort };
  }
  if (command.type === 'update-model') {
    const profileId = typeof command.profileId === 'string' ? command.profileId : '';
    const modelId = typeof command.modelId === 'string' ? command.modelId : '';
    const changes = command.changes && typeof command.changes === 'object' && !Array.isArray(command.changes) ? command.changes : null;
    if (!profileId || !modelId || !changes) return { ok: false, error: 'invalid_update' };
    try {
      const store = configStore();
      const profile = store.list().find(item => item.id === profileId);
      if (!profile) return { ok: false, error: 'profile_not_found' };
      const target = (profile.models || []).find(item => item.id === modelId);
      if (!target) return { ok: false, error: 'model_not_found' };
      // Strict allowlist: never touch credentials, headers, relay, tokenParameter, or thinkingLevels.
      const patch = {};
      if (Object.prototype.hasOwnProperty.call(changes, 'contextWindow')) patch.contextWindow = changes.contextWindow;
      if (Object.prototype.hasOwnProperty.call(changes, 'maxOutputTokens')) patch.maxOutputTokens = changes.maxOutputTokens;
      if (Object.prototype.hasOwnProperty.call(changes, 'supportsImages')) patch.supportsImages = changes.supportsImages === true;
      if (Object.prototype.hasOwnProperty.call(changes, 'advancedParameters')) patch.advancedParameters = changes.advancedParameters === true;
      if (Object.prototype.hasOwnProperty.call(changes, 'temperature')) {
        patch.temperature = changes.temperature === '' || changes.temperature === null ? undefined : changes.temperature;
      }
      if (Object.prototype.hasOwnProperty.call(changes, 'topP')) {
        patch.topP = changes.topP === '' || changes.topP === null ? undefined : changes.topP;
      }
      if (Object.prototype.hasOwnProperty.call(changes, 'icon')) patch.icon = changes.icon;
      const nextModels = profile.models.map(item => item.id === modelId ? { ...item, ...patch } : item);
      const updated = store.save({
        id: profile.id,
        revision: profile.revision,
        name: profile.name,
        baseUrl: profile.baseUrl,
        apiMode: profile.apiMode,
        icon: profile.icon,
        enabled: profile.enabled,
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
      sendRuntimeEvent({ type: 'profiles-changed', profiles: updated });
      updatePillState();
      logEmbeddedEvent('picker_model_updated', { profileId, modelId, fields: Object.keys(patch) });
      return { ok: true };
    } catch (error) {
      logEmbeddedEvent('picker_model_update_failed', { profileId, modelId, error: String(error?.message || error).slice(0, 200) });
      return { ok: false, error: String(error?.message || error) };
    }
  }
  return { ok: false, error: 'unknown_command' };
}

function chatMetricsDirPath() {
  return require('./data-dir.cjs').chatStatsDir();
}

function chatMetricsSummary() {
  const dir = chatMetricsDirPath();
  let count = 0;
  let size = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (typeof name !== 'string' || !name.endsWith('.json') || name.startsWith('_') || name.startsWith('.')) continue;
      try {
        const st = fs.statSync(path.join(dir, name));
        if (st.isFile()) { count += 1; size += st.size; }
      } catch { /* ignore */ }
    }
  } catch { /* missing directory */ }
  return { chatMetricsDirectory: dir, chatMetricsCount: count, chatMetricsSize: size };
}

function debugStatusPayload() {
  const settings = readGlobalSettings();
  const info = logger().fileList();
  return {
    ...chatMetricsSummary(),
    debugLogging: settings.debugLogging === true,
    logsDirectory: logsDir(),
    logsSize: info.reduce((sum, item) => sum + item.size, 0),
    logsCount: info.length,
    dataDirectory: agavaDir(),
    backupsDirectory: backupsDir(),
    runtimeDirectory: runtimeDirPath(),
    dumpsDirectory: dumpsDirPath(),
    runtimeVersion: RUNTIME_VERSION,
  };
}

function registerIpcHandlers() {
  const ctx = ensureContext();
  if (ctx.ipcRegistered) return;
  ctx.ipcRegistered = true;
  const { ipcMain, dialog, shell, app } = el();

  const validSender = event => {
    const win = runtimeContext?.window;
    return Boolean(win && !win.isDestroyed() && event && event.sender === win.webContents &&
      event.senderFrame === win.webContents.mainFrame);
  };
  const handle = (channel, fn) => {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (event, ...args) => {
      if (!validSender(event)) throw new Error('Invalid AGAVA embedded window.');
      try { return { ok: true, value: await fn(...args) }; }
      catch (error) { return { ok: false, error: error?.message || String(error) }; }
    });
  };

  const store = () => configStore();
  const presets = () => new PresetStore(CONFIG_DIR);
  const localDir = CONFIG_DIR;
  const initial = () => ({
    profiles: store().list(),
    secureStorage: store().secureAvailable(),
    version: RUNTIME_VERSION,
    language: getLanguage(),
    overlay: runtimeContext?.window?.overlay === true,
    overlayState: runtimeContext?.window?.getOverlayState?.() || null,
    runtimeVersion: RUNTIME_VERSION,
    systemPrompt: store().readSystemPrompt(),
    googleSystemPrompt: readGoogleSystemPromptSettings(localDir),
    bypass: routingBypass(),
    orchestrator: store().readOrchestrator(),
    geminiWeb: store().readGeminiWeb(),
    geminiWebSafety: (() => { try { return getEmbeddedGwebBridge().getSafetyStatus(); } catch { return null; } })(),
    geminiWebModels: (() => { try { return require('./gemini-web/bridge.cjs').readGeminiWebModelsCache(CONFIG_DIR).models; } catch { return []; } })(),
    uiSettings: (() => {
      const gs = store().readGlobalSettings();
      return {
        hideUpgradeBanner: gs.hideUpgradeBanner === true,
        hideClaudeQuota: gs.hideClaudeQuota === true,
        showChatGoogleLimits: gs.showChatGoogleLimits !== false,
        showGeminiWebUsage: gs.showGeminiWebUsage !== false,
        showProviderInModelNames: gs.showProviderInModelNames === true,
        routeHistoryLimit: gs.routeHistoryLimit === 'all' ? 'all' : (Number(gs.routeHistoryLimit) === 100 ? 100 : 25),
      };
    })(),
    stockCatalogModels: (() => { try { return require('./router.cjs').getStockCatalogModels(); } catch { return []; } })(),
    providerPresets: providerPresets(),
    customPresets: presets().list(),
    installDir: runtimeContext?.installDir || '',
    supportedVersion: SUPPORTED_ANTIGRAVITY_VERSIONS.join(' / '),
    integrationAutoUpdate: false,
    watchdog: null,
    embedded: true,
    hotkey: hotkeyStatusPayload(),

  });

  handle('agava:initial', () => initial());
  handle('agava:save', input => { const result = store().save(input); updatePillState(); return result; });
  handle('agava:delete', async id => { if (runtimeContext?.relayManager) await runtimeContext.relayManager.stop(id).catch(() => {}); const result = store().remove(id); updatePillState(); return result; });
  handle('agava:duplicate', (id, revision) => { const result = store().duplicate(id, revision); updatePillState(); return result; });
  handle('agava:set-models-enabled', (id, models, enabled, revision) => { const result = store().setModelsEnabled(id, models, enabled, revision); updatePillState(); return result; });
  handle('agava:model-defaults', (id, mode) => modelDefaults(id, mode));
  handle('agava:set-model-flags', (profileId, modelId, flags) => {
    const result = store().setModelFlags(profileId, modelId, flags);
    sendRuntimeEvent({ type: 'profiles-changed', profiles: result });
    updatePillState();
    return result;
  });
  handle('agava:apply-model-preset', (id, model, mode) => applyModelPreset(id, model, mode));
  handle('agava:list-models', async id => {
    const rawProfile = store().read().profiles.find(item => item.id === id);
    if (!rawProfile) throw new Error('Save the provider first.');
    let resolved = store().resolveProfileModel(rawProfile, rawProfile.models?.[0] || {});
    const { request: transportRequest, decodeStream, readLimited } = require('./transport.cjs');
    const { systemProxy } = require('./system-proxy.cjs');
    const { OPENCODE_USER_AGENT } = require('./config.cjs');
    const relayEnabled = Boolean(resolved.relay?.enabled);
    const temporaryRelay = relayEnabled && rawProfile.enabled === false && Boolean(runtimeContext?.relayManager);
    let proxy = '';
    let direct = false;
    let headers = { accept: 'application/json' };
    try {
      if (relayEnabled && runtimeContext?.relayManager) {
        const relayTarget = await runtimeContext.relayManager.ensure(resolved, temporaryRelay ? { allowDisabled: true } : undefined);
        resolved = { ...resolved, ...relayTarget };
        direct = true;
      } else {
        const mode = resolved.relay?.proxyMode || 'direct';
        if (mode === 'custom' && resolved.relay?.proxyUrl) proxy = resolved.relay.proxyUrl;
        else if (mode === 'global') proxy = resolveGoogleRouting(store().readBypass()).proxy || '';
        else if (mode === 'system') proxy = systemProxy() || '';
        else direct = true;
        if (resolved.apiMode === 'anthropic') {
          if (resolved.apiKey) headers['x-api-key'] = resolved.apiKey;
          headers['anthropic-version'] = '2023-06-01';
        } else if (resolved.apiKey) {
          headers.authorization = `Bearer ${resolved.apiKey}`;
        }
        for (const [name, value] of Object.entries(resolved.headers || {})) {
          if (name.toLowerCase() === 'user-agent') continue;
          headers[name.toLowerCase()] = value;
        }
        if (resolved.spoofOpenCode) headers['user-agent'] = OPENCODE_USER_AGENT;
      }
      if (relayEnabled && runtimeContext?.relayManager && resolved.spoofOpenCode) {
        headers['user-agent'] = OPENCODE_USER_AGENT;
      }
      const base = String(resolved.baseUrl || '').replace(/\/+$/, '');
      const url = `${base}/models`;
      const started = Date.now();
      const response = await transportRequest(url, { method: 'GET', headers, timeoutMs: 20000, proxy, direct });
      const stream = decodeStream(response);
      const chunks = await readLimited(stream, 8 * 1024 * 1024);
      if (response.statusCode < 200 || response.statusCode >= 300) throw new Error(`Model listing returned HTTP ${response.statusCode}.`);
      let data; try { data = JSON.parse(chunks.toString('utf8')); } catch { throw new Error('Provider returned invalid model JSON.'); }
      if (!Array.isArray(data.data)) throw new Error('Provider did not return an OpenAI-compatible models list.');
      return { models: data.data.map(item => {
        if (typeof item?.id !== 'string') return null;
        const cwCandidates = [item.context_length, item.max_model_len, item.context_window, item.max_context_length, item.max_context_tokens, item.max_input_tokens, item.input_token_limit, item.contextWindow, item.top_provider?.context_length, item.limits?.context_window, item.meta?.context_length];
        const moCandidates = [item.max_output_tokens, item.max_completion_tokens, item.output_token_limit, item.maxOutputTokens, item.top_provider?.max_completion_tokens];
        const cw = cwCandidates.find(v => Number.isSafeInteger(v) && v >= 4096 && v <= 10000000);
        const mo = moCandidates.find(v => Number.isSafeInteger(v) && v >= 256 && v <= 5000000);
        return { id: item.id, ...(cw ? { contextWindow: cw } : {}), ...(mo ? { maxOutputTokens: mo } : {}) };
      }).filter(Boolean).sort((a, b) => a.id.localeCompare(b.id)), latencyMs: Date.now() - started, statusCode: response.statusCode };
    } finally {
      if (temporaryRelay && typeof runtimeContext?.relayManager?.stop === 'function') await runtimeContext.relayManager.stop(id).catch(() => {});
    }
  });
  handle('agava:test-model', async (profileId, modelId, kind) => {
    if (!['text', 'tools', 'sequence'].includes(kind)) throw new Error('Invalid diagnostic kind.');
    const rawProfile = store().read().profiles.find(item => item.id === profileId);
    let model;
    try {
      model = store().resolvedModel(profileId, modelId);
    } catch (error) {
      // Configuration/credential failures are local and safe to surface as a fixed category.
      const message = error?.message || '';
      const cause = /decrypt|credential|encryption|windows could not access|different key storage/i.test(message)
        ? 'Provider credentials are unavailable or invalid.'
        : 'The saved provider configuration is invalid.';
      return {
        ok: false,
        checks: [{ name: 'input', ok: false, durationMs: 0, category: 'configuration', message: cause }],
        summary: cause,
      };
    }
    const russian = loadUiPreferences().language === 'ru';
    const accepted = await confirmDialog(
      russian ? 'Запустить живую проверку модели?' : 'Run a live model check?',
      russian
        ? 'Будут отправлены реальные запросы к провайдеру, возможна оплата. Автоматических запросов нет.'
        : 'This sends real provider requests and may cost money. No request runs automatically.',
      russian ? 'Запустить' : 'Run check');
    if (!accepted) return { canceled: true, checks: [] };
    const allowDisabled = rawProfile?.enabled === false;
    const temporaryRelay = allowDisabled && Boolean(model.relay?.enabled) && Boolean(runtimeContext?.relayManager);
    try {
      return await runDiagnostics(model, {
        kind,
        requestModel: (requestModel, nativeBody, stream, signal) =>
          providerRequest(
            temporaryRelay ? { ...requestModel, diagnosticAllowDisabled: true } : requestModel,
            nativeBody,
            stream,
            signal,
            runtimeContext?.relayManager,
          ),
      });
    } finally {
      if (temporaryRelay && typeof runtimeContext?.relayManager?.stop === 'function') await runtimeContext.relayManager.stop(profileId).catch(() => {});
    }
  });
  handle('agava:save-preset', input => presets().save(input));
  handle('agava:remove-preset', id => presets().remove(id));

  handle('agava:export-profiles', async () => {
    const data = store().exportSafe();
    const parent = dialogParent();
    const options = {
      title: 'Export profiles', defaultPath: path.join(agavaDir(), UI_PROFILE_EXPORT_FILENAME),
      filters: [{ name: 'JSON', extensions: ['json'] }],
    };
    const result = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return { canceled: true };
    atomicWrite(result.filePath, JSON.stringify(data, null, 2) + '\n');
    return { canceled: false, path: result.filePath };
  });
  handle('agava:import-profiles', async () => {
    const parent = dialogParent();
    const options = {
      title: 'Import profiles', properties: ['openFile'], filters: [{ name: 'JSON', extensions: ['json'] }],
    };
    const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths[0]) return { canceled: true };
    const file = result.filePaths[0];
    if (fs.statSync(file).size > 1024 * 1024) throw new Error('Import exceeds the 1 MB limit.');
    const input = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const ok = await confirmDialog('Add imported profiles?', 'Existing profiles are not replaced. Keys and headers are not imported.', 'Add');
    if (!ok) return { canceled: true };
    return { canceled: false, profiles: store().importSafe(input) };
  });

  handle('agava:set-language', value => {
    if (!['ru', 'en'].includes(value)) throw new Error('Unsupported language.');
    saveUiPreferences({ language: value, languageExplicit: true });
    try {
      const managerPrefFile = path.join(CONFIG_DIR, 'manager-preferences.json');
      const cur = JSON.parse(fs.readFileSync(managerPrefFile, 'utf8')) || {};
      atomicWrite(managerPrefFile, JSON.stringify({ ...cur, language: value }, null, 2));
    } catch { /* Desktop launcher preferences optional. */ }
    updatePillState();
    return value;
  });
  handle('agava:smart-setup', input => smartSetup(input));
  handle('agava:system-prompt-get', () => store().readSystemPrompt());
  handle('agava:system-prompt-save', input => store().saveSystemPrompt(input));
  handle('agava:google-system-prompt-get', () => readGoogleSystemPromptSettings(localDir));
  handle('agava:google-system-prompt-save', input => {
    const normalized = writeGoogleSystemPromptSettings(localDir, input);
    return { ...normalized, captureSystemPrompt: normalized.capture };
  });

  handle('agava:orchestrator-get', () => store().readOrchestrator());
  handle('agava:orchestrator-save', input => {
    const prev = store().readOrchestrator();
    const saved = store().saveOrchestrator(input);
    if (prev.hubPatchEnabled !== saved.hubPatchEnabled) {
      try {
        const patcher = require('./hub-bundle-patcher.cjs');
        if (patcher && typeof patcher.clearDiskCache === 'function') patcher.clearDiskCache(path.join(runtimeDirPath(), 'hub-bundle-cache'));
      } catch { /* ignore */ }
    }
    sendRuntimeEvent({ type: 'orchestrator-changed', orchestrator: saved });
    updatePillState();
    return saved;
  });

  const emptyRouteTelemetrySnapshot = () => ({
    entries: [], configuredOrchestrator: '', configuredExecutor: '',
    orchestratorLabels: { orchestrator: 'Gemini Neon', executor: '' }, patchStatus: null,
    hubMode: 'direct', selectedModelId: '', orchestratorEfforts: { orchestrator: 'High', executor: '' },
    orchestratorProviders: { orchestrator: 'Google Native', executor: '' },
    roleCounts: { orchestrator: 0, executor: 0, direct: 0 },
  });
  handle('agava:route-telemetry', (_event, limit) => {
    try {
      const controller = ensureContext().routerController;
      if (controller && typeof controller.getRouteTelemetry === 'function') return controller.getRouteTelemetry(limit);
      return require('./router.cjs').getRouteTelemetrySnapshot(limit);
    } catch {
      return emptyRouteTelemetrySnapshot();
    }
  });
  handle('agava:route-telemetry-clear', () => {
    try {
      const routerModule = require('./router.cjs');
      routerModule.clearRouteTelemetry();
      return routerModule.getRouteTelemetrySnapshot();
    } catch {
      return emptyRouteTelemetrySnapshot();
    }
  });

  handle('agava:bypass-get', () => routingBypass());
  handle('agava:bypass-save', input => {
    const current = store().readBypass();
    if (input && typeof input === 'object' && typeof input.proxyUrl === 'string' && current.proxyUrl &&
        input.proxyUrl.trim() === redactProxyUrl(current.proxyUrl) && /@/.test(current.proxyUrl)) {
      input = { ...input, proxyUrl: current.proxyUrl };
    }
    const saved = store().saveBypass(input);
    sendRuntimeEvent({ type: 'bypass-changed', route: routingSummary(store().readBypass()) });
    updatePillState();
    return { ...saved, proxyUrl: redactProxyUrl(saved.proxyUrl) };
  });
  handle('agava:proxy-probe', async (value, options) => {
    let target = value;
    const current = store().readBypass();
    if (typeof target === 'string' && current.proxyUrl && /@/.test(current.proxyUrl) &&
        target.trim() === redactProxyUrl(current.proxyUrl)) target = current.proxyUrl;
    const probeOptions = options && typeof options === 'object' ? options : {};
    return probeProxy(target, {
      timeoutMs: Number.isFinite(probeOptions.timeoutMs) ? probeOptions.timeoutMs : 5000,
      targetHost: typeof probeOptions.targetHost === 'string' ? probeOptions.targetHost : undefined,
      targetPort: Number.isInteger(probeOptions.targetPort) ? probeOptions.targetPort : undefined,
      trace: probeOptions.trace !== false,
    });
  });

  handle('agava:login-doctor', () => diagnoseSignIn({ directory: localDir }));
  handle('agava:open-validation-url', async url => {
    const valid = validateValidationUrl(url);
    if (!valid) throw new Error('The verification URL is not a valid Google HTTPS URL.');
    await shell.openExternal(valid);
    return true;
  });
  handle('agava:open-support', () => shell.openExternal('https://antigravity.google/support'));
  handle('agava:open-folder', key => {
    const folder = key === 'logs' ? logsDir() : key === 'config' || key === 'data' ? agavaDir() : key === 'backups' ? backupsDir()
      : key === 'chat-stats' || key === 'chat-metrics' ? chatMetricsDirPath()
      : key === 'runtime' ? runtimeDirPath() : key === 'dumps' ? dumpsDirPath() : null;
    if (!folder) throw new Error('Unknown application folder.');
    try { fs.mkdirSync(folder, { recursive: true, mode: 0o700 }); } catch { /* ignore */ }
    return shell.openPath(folder);
  });
  handle('agava:open-system-prompt-file', async () => {
    const file = getSystemPromptFilePath(localDir);
    if (!fs.existsSync(file)) {
      await shell.openPath(localDir);
      throw new Error(`${SYSTEM_PROMPT_FILENAME} has not been created yet. Enable saving and send a request.`);
    }
    return shell.openPath(file);
  });
  handle('agava:open-docs', () => shell.openExternal('https://github.com/xroneyaa/AGAVA#readme'));

  handle('agava:debug-status', () => debugStatusPayload());
  handle('agava:ui-settings-get', () => {
    const s = store().readGlobalSettings();
    return {
      hideUpgradeBanner: s.hideUpgradeBanner === true,
      hideClaudeQuota: s.hideClaudeQuota === true,
      showChatGoogleLimits: s.showChatGoogleLimits !== false,
      showGeminiWebUsage: s.showGeminiWebUsage !== false,
      showProviderInModelNames: s.showProviderInModelNames === true,
      routeHistoryLimit: s.routeHistoryLimit === 'all' ? 'all' : (Number(s.routeHistoryLimit) === 100 ? 100 : 25),
    };
  });
  handle('agava:ui-settings-save', input => {
    const cur = store().readGlobalSettings();
    const patch = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const next = { ...cur };
    if (Object.prototype.hasOwnProperty.call(patch, 'hideUpgradeBanner')) next.hideUpgradeBanner = patch.hideUpgradeBanner === true;
    if (Object.prototype.hasOwnProperty.call(patch, 'hideClaudeQuota')) next.hideClaudeQuota = patch.hideClaudeQuota === true;
    if (Object.prototype.hasOwnProperty.call(patch, 'showChatGoogleLimits')) next.showChatGoogleLimits = patch.showChatGoogleLimits !== false;
    if (Object.prototype.hasOwnProperty.call(patch, 'showGeminiWebUsage')) next.showGeminiWebUsage = patch.showGeminiWebUsage !== false;
    if (Object.prototype.hasOwnProperty.call(patch, 'showProviderInModelNames')) next.showProviderInModelNames = patch.showProviderInModelNames === true;
    if (Object.prototype.hasOwnProperty.call(patch, 'routeHistoryLimit')) {
      const rl = patch.routeHistoryLimit === 'all' || patch.routeHistoryLimit === '\u221e' ? 'all' : Number(patch.routeHistoryLimit);
      if (rl === 25 || rl === 100 || rl === 'all') next.routeHistoryLimit = rl;
    }
    const saved = store().saveGlobalSettings(next);
    const payload = {
      hideUpgradeBanner: saved.hideUpgradeBanner === true,
      hideClaudeQuota: saved.hideClaudeQuota === true,
      showChatGoogleLimits: saved.showChatGoogleLimits !== false,
      showGeminiWebUsage: saved.showGeminiWebUsage !== false,
      showProviderInModelNames: saved.showProviderInModelNames === true,
      routeHistoryLimit: saved.routeHistoryLimit === 'all' ? 'all' : (Number(saved.routeHistoryLimit) === 100 ? 100 : 25),
    };
    sendRuntimeEvent({ type: 'ui-settings-changed', ...payload });
    return payload;
  });

  // Google Web (Chromium CDP) IPC endpoints
  let _embeddedGwebBridge = null;
  const getEmbeddedGwebBridge = () => {
    const ctrl = ensureContext().routerController;
    if (ctrl && typeof ctrl.getGeminiWebBridge === 'function') {
      const rb = ctrl.getGeminiWebBridge();
      if (rb) return rb;
    }
    if (!_embeddedGwebBridge) {
      const { GeminiWebBridge } = require('./gemini-web/bridge.cjs');
      _embeddedGwebBridge = new GeminiWebBridge({
        dataDir: localDir,
        getConfig: () => store().readGeminiWeb(),
      });
    }
    return _embeddedGwebBridge;
  };
  handle('agava:gemini-web-get', () => {
    const { readGeminiWebModelsCache } = require('./gemini-web/bridge.cjs');
    const { validateBrowserExecutable } = require('./gemini-web/browser.cjs');
    const cfg = store().readGeminiWeb();
    const cache = readGeminiWebModelsCache(localDir);
    const validation = cfg.chromePath ? validateBrowserExecutable(cfg.chromePath) : null;
    const geminiWebSafety = getEmbeddedGwebBridge().getSafetyStatus();
    return { config: cfg, models: cache.models, syncedAt: cache.syncedAt, validation, geminiWebSafety };
  });
  handle('agava:gemini-web-save', input => {
    const { validateBrowserExecutable } = require('./gemini-web/browser.cjs');
    const { readGeminiWebModelsCache } = require('./gemini-web/bridge.cjs');
    const saved = store().saveGeminiWeb(input);
    const cache = readGeminiWebModelsCache(localDir);
    const validation = saved.chromePath ? validateBrowserExecutable(saved.chromePath) : null;
    const geminiWebSafety = getEmbeddedGwebBridge().getSafetyStatus();
    sendRuntimeEvent({ type: 'gemini-web-changed', config: saved, models: cache.models, syncedAt: cache.syncedAt, geminiWebSafety });
    updatePillState();
    return { config: saved, models: cache.models, syncedAt: cache.syncedAt, validation, geminiWebSafety };
  });
  handle('agava:gemini-web-scan', () => {
    const { scanChromiumBrowsers } = require('./gemini-web/browser.cjs');
    return { browsers: scanChromiumBrowsers() };
  });
  handle('agava:gemini-web-pick-browser', async () => {
    const { validateBrowserExecutable } = require('./gemini-web/browser.cjs');
    const russian = loadUiPreferences().language === 'ru';
    const parent = dialogParent();
    const options = {
      title: russian ? 'Выберите Chromium-браузер (.exe)' : 'Select Chromium browser (.exe)',
      properties: ['openFile'],
      filters: [{ name: russian ? 'Исполняемые файлы (*.exe)' : 'Executable files (*.exe)', extensions: ['exe'] }],
    };
    const res = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
    if (res.canceled || !res.filePaths?.[0]) return { canceled: true, path: null, validation: null };
    const picked = res.filePaths[0];
    return { canceled: false, path: picked, validation: validateBrowserExecutable(picked) };
  });
  handle('agava:gemini-web-action', async (action, payload = {}) => {
    const { readGeminiWebModelsCache } = require('./gemini-web/bridge.cjs');
    const bridge = getEmbeddedGwebBridge();
    const act = String(action || '').trim();
    if (act === 'show') return bridge.showBrowser();
    if (act === 'hide') return bridge.hideBrowser();
    if (act === 'stop') return bridge.stopGeneration();
    if (act === 'close') return bridge.close();
    if (act === 'usage') return bridge.browser.getUsage({ force: payload?.force === true, manual: true });
    if (act === 'safety') return bridge.getSafetyStatus();
    if (act === 'reset-breaker' || act === 'reset-counters') {
      const safety = act === 'reset-breaker' ? bridge.resetSafetyBreaker() : bridge.resetSendCounters();
      const cache = readGeminiWebModelsCache(localDir);
      sendRuntimeEvent({ type: 'gemini-web-changed', config: store().readGeminiWeb(), models: cache.models, syncedAt: cache.syncedAt, geminiWebSafety: safety });
      return safety;
    }
    if (act === 'sync-models') {
      const res = await bridge.syncModels();
      if (!res || res.ok === false || !Array.isArray(res.models) || res.models.length === 0) {
        const errMsg = res?.error || 'No Google Web models found. Sign in to Gemini Web and try again.';
        sendRuntimeEvent({ type: 'gemini-web-sync-error', error: errMsg });
        return { ok: false, error: errMsg, models: res?.models || [] };
      }
      sendRuntimeEvent({ type: 'gemini-web-changed', config: store().readGeminiWeb(), models: res.models, syncedAt: res.syncedAt });
      return res;
    }
    if (act === 'set-model-enabled') {
      const saved = bridge.setModelEnabled(payload?.modelId, payload?.enabled === true);
      sendRuntimeEvent({ type: 'gemini-web-changed', config: store().readGeminiWeb(), models: saved.models, syncedAt: saved.syncedAt });
      return saved;
    }
    return bridge.status({ withUsage: true, manual: payload?.manual !== false, forceUsage: payload?.force === true });
  });
  handle('agava:set-debug-logging', enabled => {
    if (typeof enabled !== 'boolean') throw new Error('Debug logging must be a boolean.');
    store().saveDebugLogging(enabled);
    logger().info(enabled ? 'debug_logging_enabled' : 'debug_logging_disabled', { module: 'runtime' });
    sendRuntimeEvent({ type: 'debug-changed', debugLogging: enabled });
    updatePillState();
    return debugStatusPayload();
  });
  handle('agava:clear-logs', () => {
    const cleared = logger().clear();
    if (!cleared) throw new Error('Logs could not be cleared.');
    logger().info('logs_cleared', { module: 'runtime' });
    return debugStatusPayload();
  });
  handle('agava:clear-chat-metrics', () => {
    require('./router.cjs').clearAllChatStats();
    logger().info('chat_metrics_cleared', { module: 'runtime' });
    return debugStatusPayload();
  });

  handle('agava:restart-antigravity', async () => restartAntigravity());
  handle('agava:close-window', () => { hideEmbeddedWindow(); return true; });

  handle('agava:status', () => ({ ...debugStatusPayload(), route: routingSummary(store().readBypass()) }));
  handle('agava:get-hotkey', () => hotkeyStatusPayload());
  handle('agava:set-hotkey', value => { setHotkeyPreference(value); return hotkeyStatusPayload(); });
  handle('agava:last-upstream-error', () => getLastUpstreamError());

}

function dialogParent() {
  const win = runtimeContext?.window;
  const candidate = win?.overlay ? win.getParentWindow?.() : win;
  return isValidHostWindow(candidate) || (!win?.overlay && isUsableWindow(candidate)) ? candidate : undefined;
}

async function confirmDialog(message, detail, accept) {
  const { dialog } = el();
  const cancel = loadUiPreferences().language === 'ru' ? 'Отмена' : 'Cancel';
  const parent = dialogParent();
  const options = {
    type: 'question', buttons: [cancel, accept], defaultId: 0, cancelId: 0, message, detail,
  };
  const result = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
  return result.response === 1;
}

function restartAntigravity() {
  const { app } = el();
  logger().info('restart_antigravity_requested', { module: 'runtime' });
  try { app.relaunch(); } catch { /* ignore */ }
  runtimeState.quitting = true;
  if (runtimeContext) runtimeContext.quitting = true;
  try { app.quit(); } catch { /* ignore */ }
  return true;
}

// ---- Pill injection into Antigravity hub renderer (isolated world + Shadow DOM) ----
const PILL_WORLD_ID = 1001;
const PILL_STYLE = `
:host { all: initial; display: flex; align-items: center; min-width: 0; }
* { box-sizing: border-box; }
.agava-pill { position: static; display: inline-flex; align-items: center; gap: 6px;
  height: 28px; min-width: 28px; max-width: 100%; padding: 0 8px; border-radius: 8px;
  border: 1px solid transparent; background: transparent; color: var(--secondary-foreground, #c8cbd2);
  font: 500 12px/1 "Segoe UI Variable", "Segoe UI", system-ui, -apple-system, sans-serif;
  letter-spacing: 0; cursor: pointer; box-shadow: none; user-select: none; overflow: hidden;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease; }
.agava-pill:hover { background: var(--sidebar-muted, rgba(128, 128, 128, 0.16)); color: var(--foreground, #e8e9ec); }
.agava-pill:focus-visible { outline: 2px solid #0078d4; outline-offset: 2px; }
.agava-pill[disabled] { opacity: 0.5; cursor: default; }
.agava-pill.agava-standalone { border-color: rgba(232, 233, 236, 0.14); background: #1b1d22; color: #e6e7ea;
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.32); }
.agava-pill.agava-standalone:hover { background: #23262d; border-color: rgba(232, 233, 236, 0.24); }
.agava-icon-wrap { position: relative; display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; flex: none; }
.agava-icon { display: block; width: 16px; height: 16px; color: currentColor; flex: none; }
.agava-icon path { fill: currentColor; stroke: currentColor; }
.agava-dot { width: 6px; height: 6px; border-radius: 50%; background: #53b67a; flex: none; margin-left: 2px; }
.agava-dot.offline { background: #c05a5a; }
.agava-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.agava-compact .agava-label, .agava-compact .agava-debug { display: none; }
.agava-compact { padding: 0 5px; gap: 0; min-width: 36px; }
.agava-debug { margin-left: 0; padding: 2px 4px; border-radius: 4px;
  border: 1px solid rgba(214, 168, 74, 0.35); color: #d9b262;
  font: 600 9px/1 "Segoe UI Variable", "Segoe UI", system-ui, sans-serif; letter-spacing: 0; }
.agava-pill .agava-count { opacity: 0.55; font-weight: 500; }
`;
function pillScript(payload) {
  const state = JSON.stringify(payload);
  return `(() => {
    const rootId = 'agava-shadow-host';
    const data = ${state};
    const existing = document.getElementById(rootId);
    if (existing && existing.shadowRoot) {
      const dot = existing.shadowRoot.querySelector('.agava-dot');
      const dbg = existing.shadowRoot.querySelector('.agava-debug');
      if (dot) dot.className = 'agava-dot' + (data.healthy ? '' : ' offline');
      if (dbg) dbg.hidden = !data.debug;
      existing.dataset.route = data.route || '';
      if (typeof existing._agavaRefresh === 'function') existing._agavaRefresh(data);
      return true;
    }
    const host = document.createElement('div');
    host.id = rootId;
    host.style.cssText = 'all: initial; display: flex; align-items: center; min-width: 0; height: 28px;';
    const shadow = host.attachShadow({ mode: 'open' });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(${JSON.stringify(PILL_STYLE)});
    shadow.adoptedStyleSheets = [sheet];
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'agava-pill';
    button.setAttribute('aria-label', 'Open AGAVA settings');
    const hotkeyText = () => (data.hotkey && data.hotkey !== 'off' ? ' (' + data.hotkey + ')' : ' (button only)');
    button.title = 'AGAVA' + hotkeyText();
    const iconWrap = document.createElement('span');
    iconWrap.className = 'agava-icon-wrap';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'agava-icon');
    svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '16');
    svg.setAttribute('height', '16');
    svg.setAttribute('fill', 'currentColor');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '0.55');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const leaf = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    leaf.setAttribute('d', 'M8 11.8C5.9 8.1 6.4 4.5 8 1 9.6 4.5 10.1 8.1 8 11.8ZM8 11.8C4.5 10.6 2.8 7.8 1.6 4.7 4.7 6 7.3 8.2 8 11.8ZM8 11.8C11.5 10.6 13.2 7.8 14.4 4.7 11.3 6 8.7 8.2 8 11.8ZM8 11.8C4.9 13 2.8 11.7 1 10.4 3.6 9.8 5.8 10.2 8 11.8ZM8 11.8C11.1 13 13.2 11.7 15 10.4 12.4 9.8 10.2 10.2 8 11.8ZM8 11.8C7 14.1 5.3 14.5 3.9 14.9 5 13.1 6.2 12.1 8 11.8ZM8 11.8C9 14.1 10.7 14.5 12.1 14.9 11 13.1 9.8 12.1 8 11.8ZM7.7 11.7H8.3L8.5 15.2H7.5Z');
    leaf.setAttribute('fill', 'currentColor');
    leaf.setAttribute('stroke', 'currentColor');
    svg.append(leaf);
    iconWrap.append(svg);
    const dot = document.createElement('span');
    dot.className = 'agava-dot' + (data.healthy ? '' : ' offline');
    dot.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.className = 'agava-label';
    label.textContent = 'AGAVA';
    const dbg = document.createElement('span');
    dbg.className = 'agava-debug';
    dbg.textContent = 'DBG';
    dbg.hidden = !data.debug;
    button.append(iconWrap, label, dot, dbg);
    const sendTrigger = () => {
      const rawRect = button.getBoundingClientRect();
      const triggerRect = { x: rawRect.left, y: rawRect.top, width: rawRect.width, height: rawRect.height };
      const clickId = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
      // The console bridge carries only the per-session token; it bypasses CSP
      // connect-src and file/vscode-file Origin restrictions without exposing
      // credentials or settings. The HTTP POST remains a secondary path with
      // the same clickId so the main process deduplicates both channels.
      let consoleSent = false;
      if (data.consoleToken) {
        try { console.info('[AGAVA_TRIGGER:' + data.consoleToken + ':' + clickId + ':' + JSON.stringify(triggerRect) + ']'); consoleSent = true; }
        catch (error) { console.warn('[AGAVA] UI trigger console channel failed: ' + (error && error.name ? String(error.name) : 'unknown')); }
      }
      if (!data.triggerUrl || !data.triggerToken) {
        if (!consoleSent) console.warn('[AGAVA] UI trigger unavailable: missing session trigger');
        return;
      }
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timeout = controller ? setTimeout(() => { try { controller.abort(); } catch (_) {} }, 3000) : null;
      try {
        fetch(data.triggerUrl, { method: 'POST', headers: { 'x-agava-trigger': data.triggerToken },
          body: data.triggerToken + ':' + clickId + '|' + JSON.stringify(triggerRect),
          credentials: 'omit', cache: 'no-store', ...(controller ? { signal: controller.signal } : {}) })
          .then(response => {
            if (!response || !response.ok) console.warn('[AGAVA] UI trigger rejected (HTTP ' + (response ? response.status : 'unknown') + ')');
          })
          .catch(error => {
            const name = error && error.name ? String(error.name) : 'network';
            console.warn('[AGAVA] UI trigger fetch failed (' + name + '); check CSP connect-src, Origin: null, vscode-file:// or file://');
          })
          .finally(() => { if (timeout) clearTimeout(timeout); });
      } catch (error) {
        if (timeout) clearTimeout(timeout);
        console.warn('[AGAVA] UI trigger fetch threw (' + (error && error.name ? String(error.name) : 'unknown') + ')');
      }
    };
    button.addEventListener('click', sendTrigger);
    shadow.append(button);
    const cfg = data.sidebar && typeof data.sidebar === 'object' ? data.sidebar : {};
    const normalize = value => String(value || '').replace(/\\s+/g, ' ').trim().toLowerCase();
    const settingsLabels = (Array.isArray(cfg.settingsLabels) && cfg.settingsLabels.length ? cfg.settingsLabels : ['settings', 'настройки'])
      .map(value => normalize(value)).filter(Boolean);
    const isSettingsLabel = value => {
      const normalized = normalize(value);
      if (!normalized) return false;
      return settingsLabels.some(label => normalized === label || normalized.startsWith(label + ' '));
    };
    const testIds = Array.isArray(cfg.settingsTestIds) && cfg.settingsTestIds.length ? cfg.settingsTestIds : ['settings-button'];
    const viewport = () => ({
      w: window.innerWidth || document.documentElement.clientWidth || 1280,
      h: window.innerHeight || document.documentElement.clientHeight || 800,
    });
    const visibleRect = rect => Boolean(rect && rect.width > 0 && rect.height > 0);
    const inSidebarZone = rect => {
      const vp = viewport();
      return rect.left <= Math.max(24, vp.w * 0.4) && rect.bottom >= vp.h * 0.35;
    };
    const findSidebarRoot = () => {
      const selectors = [];
      if (cfg.rootSelector) selectors.push(cfg.rootSelector);
      selectors.push('[role="navigation"][aria-label="Sidebar"]', '[role="navigation"][aria-label]', '[data-sidebar-root]');
      for (const selector of selectors) {
        try {
          for (const node of document.querySelectorAll(selector)) {
            if (node === host || node.contains(host)) continue;
            const rect = node.getBoundingClientRect();
            const vp = viewport();
            if (visibleRect(rect) && rect.left <= 24 && rect.width >= 100 && rect.width <= Math.min(460, vp.w * 0.5)) return node;
          }
        } catch (_) {}
      }
      return null;
    };
    const sidebarFor = row => {
      if (!row) return null;
      const root = findSidebarRoot();
      if (root && root.contains(row)) return root;
      let node = row.parentElement;
      let best = null;
      while (node && node !== document.body) {
        const rect = node.getBoundingClientRect();
        const vp = viewport();
        const cls = typeof node.className === 'string' ? node.className : '';
        const classHint = cfg.rootClassHint ? String(cfg.rootClassHint).split(/\\s+/)[0] : '';
        const classHit = classHint && cls.includes(classHint);
        if (visibleRect(rect) && rect.left <= 8 && rect.width >= 100 && rect.width <= Math.min(460, vp.w * 0.5)) {
          best = node;
          if (classHit || /sidebar/i.test(cls)) return node;
        }
        node = node.parentElement;
      }
      return best || root;
    };
    const findSettings = () => {
      for (const testId of testIds) {
        let nodes = [];
        try { nodes = [...document.querySelectorAll('[data-testid="' + testId + '"]')]; } catch (_) { nodes = []; }
        const matches = nodes.filter(node => node !== host && !node.contains(host) && visibleRect(node.getBoundingClientRect()) && inSidebarZone(node.getBoundingClientRect()));
        if (matches.length) {
          matches.sort((a, b) => {
            const ra = a.getBoundingClientRect(); const rb = b.getBoundingClientRect();
            return (rb.bottom - ra.bottom) || (ra.width * ra.height - rb.width * rb.height);
          });
          return matches[0];
        }
      }
      const nodes = [...document.querySelectorAll('button, a, [role="button"], [role="menuitem"], [role="tab"], li, span, div')];
      const matches = [];
      for (const node of nodes) {
        if (node === host || node.contains(host)) continue;
        const label = normalize(node.getAttribute('aria-label') || node.getAttribute('title') || node.textContent);
        if (!isSettingsLabel(label)) continue;
        const rect = node.getBoundingClientRect();
        if (!visibleRect(rect) || !inSidebarZone(rect)) continue;
        matches.push({ node, rect, area: rect.width * rect.height });
      }
      matches.sort((a, b) => a.area - b.area);
      return matches[0] ? matches[0].node : null;
    };
    const diagnostics = { anchorMissing: false, footerCandidates: [], sidebarCandidates: [] };
    const collectDiagnostics = () => {
      const footerHints = String(cfg.footerClassHint || '').split(/\\s+/).filter(Boolean).slice(0, 2);
      const rootHint = cfg.rootClassHint ? String(cfg.rootClassHint).split(/\\s+/)[0] : '';
      const sidebarNodes = [];
      const footerNodes = [];
      for (const node of document.querySelectorAll('div, nav, aside')) {
        if (node === host || node.contains(host)) continue;
        const rect = node.getBoundingClientRect();
        if (!visibleRect(rect)) continue;
        const vp = viewport();
        const cls = typeof node.className === 'string' ? node.className : '';
        const inLeft = rect.left <= 24 && rect.width >= 100 && rect.width <= Math.min(460, vp.w * 0.5);
        if (!inLeft) continue;
        if (sidebarNodes.length < 6 && (/sidebar/i.test(cls) || (rootHint && cls.includes(rootHint)) || node.getAttribute('role') === 'navigation')) {
          sidebarNodes.push({ tag: node.tagName.toLowerCase(), role: node.getAttribute('role') || '', cls: cls.slice(0, 120), rect: [Math.round(rect.left), Math.round(rect.top), Math.round(rect.width), Math.round(rect.height)] });
        }
        if (footerNodes.length < 6 && footerHints.length && footerHints.every(hint => cls.includes(hint))) {
          footerNodes.push({ tag: node.tagName.toLowerCase(), cls: cls.slice(0, 120), rect: [Math.round(rect.left), Math.round(rect.top), Math.round(rect.width), Math.round(rect.height)], children: node.children.length });
        }
      }
      diagnostics.sidebarCandidates = sidebarNodes;
      diagnostics.footerCandidates = footerNodes;
      if (!diagnostics.anchorMissing) {
        diagnostics.anchorMissing = true;
        try { console.warn('[AGAVA] pill anchor diagnostics: ' + JSON.stringify({ testIds, footerCandidates: footerNodes, sidebarCandidates: sidebarNodes })); } catch (_) {}
      }
    };
    let placement = null;
    const restoreRowPadding = () => {
      if (placement && placement.kind === 'overlay' && placement.row && placement.row.style) {
        try { placement.row.style.paddingRight = placement.previousPaddingRight || ''; } catch (_) {}
      }
    };
    const clearHostStyles = () => {
      host.style.position = ''; host.style.left = ''; host.style.top = ''; host.style.right = ''; host.style.bottom = '';
      host.style.zIndex = ''; host.style.marginLeft = ''; host.style.flex = ''; host.style.maxWidth = ''; host.style.width = '';
    };
    const setStandalone = standalone => {
      if (standalone) button.classList.add('agava-standalone'); else button.classList.remove('agava-standalone');
    };
    const updateCompact = () => {
      if (!placement || placement.kind !== 'overlay') return;
      const width = host.getBoundingClientRect().width || 0;
      const sidebarRect = placement.sidebar ? placement.sidebar.getBoundingClientRect() : null;
      const available = sidebarRect ? Math.max(36, sidebarRect.right - placement.rowRect.left - 18) : 120;
      const compact = available < 144 || (sidebarRect && sidebarRect.width < 220) || width > available + 2;
      button.classList.toggle('agava-compact', compact);
      if (placement.row && placement.row.style) {
        const pillWidth = compact ? 36 : Math.min(Math.max(92, width || 92), Math.max(36, available));
        try { placement.row.style.paddingRight = Math.ceil(pillWidth + 12) + 'px'; } catch (_) {}
      }
    };
    const place = () => {
      try {
        const settings = findSettings();
        const sidebarRoot = findSidebarRoot() || (settings ? sidebarFor(settings) : null);
        if (!settings) {
          restoreRowPadding();
          placement = null;
          collectDiagnostics();
          const vp = viewport();
          const margin = Number.isFinite(cfg.fallbackMarginPx) ? cfg.fallbackMarginPx : 8;
          const height = Number.isFinite(cfg.fallbackHeightPx) ? cfg.fallbackHeightPx : 32;
          if (host.parentElement !== document.body) document.body.append(host);
          clearHostStyles();
          host.style.position = 'fixed';
          host.style.zIndex = '2147483000';
          host.dataset.placement = sidebarRoot ? 'fallback-sidebar-bottom' : 'fallback-viewport-bottom';
          if (sidebarRoot) {
            const srect = sidebarRoot.getBoundingClientRect();
            host.style.left = Math.round(Math.max(4, srect.left + margin)) + 'px';
            host.style.top = Math.round(Math.min(vp.h - height - 4, srect.bottom - height - margin)) + 'px';
          } else {
            host.style.left = Math.round(margin + 4) + 'px';
            host.style.top = Math.round(vp.h - height - margin) + 'px';
          }
          setStandalone(true);
          button.classList.remove('agava-compact');
          return;
        }
        diagnostics.anchorMissing = false;
        const row = settings.closest('button, a, [role="button"], [role="menuitem"], [role="tab"], li') || settings;
        const rowRect = row.getBoundingClientRect();
        const sidebar = sidebarFor(row) || sidebarRoot || row.parentElement;
        const sidebarRect = sidebar ? sidebar.getBoundingClientRect() : { left: 0, right: 260, top: 0, bottom: viewport().h };
        const parent = row.parentElement;
        const parentStyle = parent && typeof getComputedStyle === 'function' ? getComputedStyle(parent) : null;
        const parentCls = parent && typeof parent.className === 'string' ? parent.className : '';
        const wslHints = String(cfg.wslRowClassHint || 'flex items-center min-w-0').split(/\\s+/).filter(Boolean);
        const isRowFlex = parent && parentStyle && /flex/.test(parentStyle.display || '') && /row/.test(parentStyle.flexDirection || 'row');
        const isWslRow = parent && (wslHints.every(token => parentCls.includes(token)) || (isRowFlex && rowRect.width < (sidebarRect.width - 24)));
        if (isWslRow && parent) {
          restoreRowPadding();
          if (host.parentElement !== parent) parent.append(host);
          clearHostStyles();
          host.style.position = 'static';
          host.style.marginLeft = '4px';
          host.style.flex = '0 0 auto';
          host.style.maxWidth = Math.max(36, Math.round(sidebarRect.right - rowRect.right - 10)) + 'px';
          host.style.height = Math.max(24, Math.min(32, Math.round(rowRect.height || 28))) + 'px';
          host.dataset.placement = 'sidebar';
          setStandalone(false);
          placement = { kind: 'inline', row, sidebar };
          button.classList.toggle('agava-compact', sidebarRect.right - rowRect.right < 84);
          return;
        }
        // Footer column: mount the pill inside the Settings footer container,
        // absolutely aligned to the Settings row's right edge (same height and
        // radius). Reserve right padding on the Settings button so its label
        // truncates instead of overlapping the pill.
        const footer = parent || sidebar || document.body;
        if (host.parentElement !== footer) footer.append(host);
        if (footer !== document.body && footer.style) {
          try {
            const footerStyle = typeof getComputedStyle === 'function' ? getComputedStyle(footer) : null;
            if (!footerStyle || footerStyle.position === 'static' || !footerStyle.position) footer.style.position = 'relative';
          } catch (_) { try { footer.style.position = 'relative'; } catch (_) {} }
        }
        clearHostStyles();
        host.style.position = 'absolute';
        host.style.right = '8px';
        host.style.top = Math.round(Math.max(0, rowRect.top - footer.getBoundingClientRect().top + (rowRect.height - 28) / 2)) + 'px';
        host.style.zIndex = '5';
        host.style.height = Math.max(24, Math.min(32, Math.round(rowRect.height || 28))) + 'px';
        host.dataset.placement = 'sidebar-row';
        setStandalone(false);
        const previousPaddingRight = row.style ? row.style.paddingRight : '';
        placement = { kind: 'overlay', row, footer, sidebar, rowRect, previousPaddingRight };
        updateCompact();
      } catch (error) {
        try {
          restoreRowPadding();
          placement = null;
          const vp = viewport();
          if (host.parentElement !== document.body) document.body.append(host);
          clearHostStyles();
          host.style.position = 'fixed';
          host.style.left = '12px';
          host.style.top = Math.round(vp.h - 44) + 'px';
          host.style.zIndex = '2147483000';
          host.dataset.placement = 'fallback-viewport-bottom';
          setStandalone(true);
          console.warn('[AGAVA] pill placement failed: ' + (error && error.message ? String(error.message) : 'unknown'));
        } catch (_) {}
      }
    };
    host._agavaRefresh = next => {
      if (next && typeof next === 'object') {
        if (next.triggerUrl) data.triggerUrl = next.triggerUrl;
        if (next.triggerToken) data.triggerToken = next.triggerToken;
        if (next.consoleToken) data.consoleToken = next.consoleToken;
        if (typeof next.debug === 'boolean') data.debug = next.debug;
        if (typeof next.healthy === 'boolean') data.healthy = next.healthy;
        if (typeof next.hotkey === 'string') data.hotkey = next.hotkey;
        if (next.icon) data.icon = next.icon;
        if (typeof next.language === 'string') data.language = next.language;
        if (Array.isArray(next.models)) { data.models = next.models; }
        if (Object.prototype.hasOwnProperty.call(next, 'lastUpstreamError')) data.lastUpstreamError = next.lastUpstreamError;
        button.title = 'AGAVA' + hotkeyText();
      }
      place();
      if (typeof window._agavaSyncPopover === 'function') window._agavaSyncPopover();
      if (typeof window._agavaSyncExtras === 'function') window._agavaSyncExtras();
    };
    const sendCmd = payload => {
      if (!data.consoleToken) return;
      try { console.info('[AGAVA_CMD:' + data.consoleToken + ':' + JSON.stringify(payload) + ']'); }
      catch (_) {}
    };
    const getThemeVars = () => {
      const rootStyle = typeof getComputedStyle === 'function' ? getComputedStyle(document.documentElement) : null;
      const bodyStyle = typeof getComputedStyle === 'function' && document.body ? getComputedStyle(document.body) : null;
      const pick = (...names) => {
        for (const name of names) {
          const v = (rootStyle && rootStyle.getPropertyValue(name) || '').trim() || (bodyStyle && bodyStyle.getPropertyValue(name) || '').trim();
          if (v && v !== 'transparent' && v !== 'rgba(0, 0, 0, 0)') return v;
        }
        return '';
      };
      const contrastThumb = c => {
        const s = String(c || '').trim();
        let r = 0, g = 0, b = 0, ok = false;
        const h6 = /^#([0-9a-f]{6})$/i.exec(s);
        const h3 = /^#([0-9a-f]{3})$/i.exec(s);
        const rgb = /^rgba?\\(\\s*(\\d+)[,\\s]+(\\d+)[,\\s]+(\\d+)/i.exec(s);
        if (h6) { r = parseInt(h6[1].slice(0,2),16); g = parseInt(h6[1].slice(2,4),16); b = parseInt(h6[1].slice(4,6),16); ok = true; }
        else if (h3) { r = parseInt(h3[1][0]+h3[1][0],16); g = parseInt(h3[1][1]+h3[1][1],16); b = parseInt(h3[1][2]+h3[1][2],16); ok = true; }
        else if (rgb) { r = Number(rgb[1]); g = Number(rgb[2]); b = Number(rgb[3]); ok = true; }
        if (!ok) return '#ffffff';
        const lum = [r,g,b].map(v => v/255).map(v => v <= 0.04045 ? v/12.92 : Math.pow((v+0.055)/1.055,2.4));
        const l = 0.2126*lum[0] + 0.7152*lum[1] + 0.0722*lum[2];
        return l > 0.42 ? '#111111' : '#ffffff';
      };
      const bg = pick('--vscode-editorWidget-background', '--popover', '--card', '--vscode-editor-background', '--background') || '#1b1d22';
      const fg = pick('--vscode-foreground', '--popover-foreground', '--foreground') || '#e6e7ea';
      const muted = pick('--vscode-descriptionForeground', '--muted-foreground') || 'color-mix(in srgb, ' + fg + ' 62%, transparent)';
      const border = pick('--vscode-widget-border', '--border', '--vscode-panel-border') || 'color-mix(in srgb, ' + fg + ' 16%, transparent)';
      const borderStrong = pick('--vscode-input-border', '--vscode-widget-border', '--border', '--vscode-panel-border') || 'color-mix(in srgb, ' + fg + ' 26%, transparent)';
      const inputBg = pick('--vscode-input-background', '--input', '--secondary') || 'color-mix(in srgb, ' + fg + ' 7%, transparent)';
      const accent = pick('--vscode-button-background', '--primary', '--ring') || '#0078d4';
      const onAccent = pick('--vscode-button-foreground', '--primary-foreground') || contrastThumb(accent);
      const font = (bodyStyle && bodyStyle.fontFamily) || '"Segoe UI", system-ui, sans-serif';
      const errColor = pick('--vscode-errorForeground', '--destructive') || '#f48771';
      return { bg, fg, muted, border, borderStrong, inputBg, accent, onAccent, font, errColor };
    };
    const POPOVER_HOST_ID = 'agava-model-popover-host';
    const ERROR_BANNER_ID = 'agava-upstream-error';
    const ERROR_MAX_AGE_MS = 5 * 60 * 1000;
    const tr = (en, ru) => (data.language === 'ru' ? ru : en);
    let activePopover = null;
    let saveTimers = new Map();
    const isEventInsidePopover = ev => {
      if (!activePopover || !ev) return false;
      const path = typeof ev.composedPath === 'function' ? ev.composedPath() : null;
      if (Array.isArray(path) && path.length) {
        return path.includes(activePopover.host) || path.includes(activePopover.anchorBtn);
      }
      const t = ev.target;
      if (!t) return false;
      if (t === activePopover.host || t === activePopover.anchorBtn) return true;
      if (activePopover.host && activePopover.host.contains && activePopover.host.contains(t)) return true;
      if (activePopover.anchorBtn && activePopover.anchorBtn.contains && activePopover.anchorBtn.contains(t)) return true;
      return false;
    };
    const closePopover = () => {
      const existingPop = document.getElementById(POPOVER_HOST_ID);
      if (existingPop) existingPop.remove();
      activePopover = null;
    };
    const syncOpenPopover = () => {
      if (!activePopover) return;
      const models = Array.isArray(data.models) ? data.models : [];
      const fresh = models.find(m => m && m.id === activePopover.modelId);
      if (!fresh) return;
      activePopover.model = fresh;
      const cv = activePopover.currentValues;
      const ctrls = activePopover.controls;
      const focused = activePopover.shadow && activePopover.shadow.activeElement;
      const nextCw = Number(fresh.contextWindow) || 128000;
      const nextMo = Number(fresh.maxOutputTokens) || 8192;
      const nextTemp = fresh.temperature === '' || fresh.temperature === undefined || fresh.temperature === null ? '' : fresh.temperature;
      const nextTopP = fresh.topP === '' || fresh.topP === undefined || fresh.topP === null ? '' : fresh.topP;
      const nextImg = fresh.supportsImages === true;
      const nextAdv = fresh.advancedParameters === true;
      cv.contextWindow = nextCw;
      cv.maxOutputTokens = nextMo;
      cv.temperature = nextTemp;
      cv.topP = nextTopP;
      cv.supportsImages = nextImg;
      cv.advancedParameters = nextAdv;
      if (ctrls.contextWindow && focused !== ctrls.contextWindow) ctrls.contextWindow.value = String(nextCw);
      if (ctrls.maxOutputTokens && focused !== ctrls.maxOutputTokens) ctrls.maxOutputTokens.value = String(nextMo);
      if (ctrls.temperature && focused !== ctrls.temperature) ctrls.temperature.value = nextTemp === '' ? '' : String(nextTemp);
      if (ctrls.topP && focused !== ctrls.topP) ctrls.topP.value = nextTopP === '' ? '' : String(nextTopP);
      if (ctrls.supportsImages) ctrls.supportsImages.checked = nextImg;
      if (ctrls.advancedParameters) ctrls.advancedParameters.checked = nextAdv;
      if (ctrls.tempField) ctrls.tempField.hidden = !nextAdv;
      if (ctrls.topPField) ctrls.topPField.hidden = !nextAdv;
    };
    const stopAll = ev => {
      ev.stopPropagation();
      if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
    };
    const openModelPopover = (model, anchorBtn) => {
      if (activePopover && activePopover.modelId === model.id) { closePopover(); return; }
      closePopover();
      const theme = getThemeVars();
      const popHost = document.createElement('div');
      popHost.id = POPOVER_HOST_ID;
      popHost.setAttribute('data-agava-ui', 'popover');
      popHost.setAttribute('role', 'dialog');
      popHost.setAttribute('aria-modal', 'false');
      popHost.setAttribute('data-agava-popover', '1');
      // Prevent Base UI outside-press / blur-idle guards in Antigravity from dismissing parent picker.
      popHost.setAttribute('data-window-controls', '');
      popHost.style.cssText = 'all: initial; position: fixed; z-index: 2147483640; left: 0; top: 0;';
      const popShadow = popHost.attachShadow({ mode: 'open' });
      let stockRadius = '12px';
      try {
        const stockMenu = document.querySelector('[role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]');
        const stockTarget = stockMenu && stockMenu.firstElementChild && getComputedStyle(stockMenu.firstElementChild).borderRadius !== '0px' ? stockMenu.firstElementChild : stockMenu;
        if (stockTarget) {
          const cs = getComputedStyle(stockTarget);
          if (cs && cs.borderRadius && cs.borderRadius !== '0px') stockRadius = cs.borderRadius;
        }
      } catch (_) {}
      const ctrlRadius = '8px';
      const popSheet = new CSSStyleSheet();
      popSheet.replaceSync(
        ':host{all:initial}*{box-sizing:border-box}' +
        '.pop{width:268px;max-width:calc(100vw - 16px);max-height:calc(100vh - 16px);overflow:auto;padding:10px 12px;border-radius:' + stockRadius + ';border:1px solid ' + theme.border + ';background:' + theme.bg + ';color:' + theme.fg + ';font:12px/1.4 ' + theme.font + ';box-shadow:0 10px 30px rgba(0,0,0,0.42);}' +
        '.hdr{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px;padding-bottom:6px;border-bottom:1px solid ' + theme.border + ';}' +
        '.title{font-weight:600;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}' +
        '.close{border:0;background:transparent;color:' + theme.muted + ';cursor:pointer;font-size:15px;line-height:1;padding:2px 5px;border-radius:4px;}' +
        '.close:hover{background:rgba(128,128,128,0.18);color:' + theme.fg + ';}' +
        '.fld{display:flex;flex-direction:column;gap:3px;margin-bottom:8px;}' +
        '.fld[hidden]{display:none;}' +
        '.fld label{font-size:11px;color:' + theme.muted + ';}' +
        '.fld input{width:100%;height:26px;padding:2px 7px;border-radius:' + ctrlRadius + ';border:1px solid ' + theme.border + ';background:' + theme.inputBg + ';color:' + theme.fg + ';font:12px/1.2 ' + theme.font + ';outline:none;}' +
        '.fld input:focus{border-color:' + theme.accent + ';}' +
        '.chk{display:flex;align-items:center;gap:8px;margin:7px 0;font-size:11.5px;color:' + theme.fg + ';cursor:pointer;user-select:none;line-height:1.35;}' +
        '.chk-ctrl{position:relative;display:inline-flex;align-items:center;justify-content:center;width:30px;height:17px;flex:0 0 30px;}' +
        '.chk input[type="checkbox"]{-webkit-appearance:none;appearance:none;position:relative;width:30px;height:17px;min-width:30px;margin:0;padding:0;border-radius:999px;border:1px solid ' + theme.borderStrong + ';background:' + theme.inputBg + ';cursor:pointer;outline:none;transition:background-color 0.16s ease,border-color 0.16s ease,box-shadow 0.16s ease;}' +
        '.chk input[type="checkbox"]::after{content:"";position:absolute;top:2px;left:2px;width:11px;height:11px;border-radius:50%;background:' + theme.muted + ';transform:translateX(0);transition:transform 0.16s ease,background-color 0.16s ease;}' +
        '.chk:hover input[type="checkbox"]:not(:disabled):not(:checked){border-color:' + theme.accent + ';background:color-mix(in srgb,' + theme.fg + ' 10%,' + theme.inputBg + ');}' +
        '.chk input[type="checkbox"]:checked{background:' + theme.accent + ';border-color:' + theme.accent + ';}' +
        '.chk:hover input[type="checkbox"]:checked:not(:disabled){background:color-mix(in srgb,' + theme.accent + ' 88%,' + theme.onAccent + ');border-color:color-mix(in srgb,' + theme.accent + ' 88%,' + theme.onAccent + ');}' +
        '.chk input[type="checkbox"]:checked::after{transform:translateX(13px);background:' + theme.onAccent + ';}' +
        '.chk input[type="checkbox"]:focus-visible{outline:none;box-shadow:0 0 0 3px color-mix(in srgb,' + theme.accent + ' 32%,transparent);}' +
        '.chk input[type="checkbox"]:disabled{opacity:0.45;cursor:not-allowed;}' +
        '.err{margin-top:4px;font-size:11px;color:' + theme.errColor + ';white-space:pre-wrap;word-break:break-word;}'
      );
      popShadow.adoptedStyleSheets = [popSheet];
      const box = document.createElement('div');
      box.className = 'pop';
      box.setAttribute('role', 'dialog');
      box.setAttribute('aria-label', tr('Model settings', 'Настройки модели'));
      const hdr = document.createElement('div'); hdr.className = 'hdr';
      const title = document.createElement('span'); title.className = 'title'; title.textContent = model.label || model.model;
      const closeBtn = document.createElement('button'); closeBtn.type = 'button'; closeBtn.className = 'close'; closeBtn.textContent = '×';
      closeBtn.setAttribute('aria-label', tr('Close', 'Закрыть'));
      closeBtn.addEventListener('click', ev => { stopAll(ev); ev.preventDefault(); closePopover(); });
      hdr.append(title, closeBtn);
      box.append(hdr);
      const errNode = document.createElement('div'); errNode.className = 'err'; errNode.hidden = true;
      const currentValues = {
        contextWindow: Number(model.contextWindow) || 128000,
        maxOutputTokens: Number(model.maxOutputTokens) || 8192,
        temperature: model.temperature === '' || model.temperature === undefined || model.temperature === null ? '' : model.temperature,
        topP: model.topP === '' || model.topP === undefined || model.topP === null ? '' : model.topP,
        supportsImages: model.supportsImages === true,
        advancedParameters: model.advancedParameters === true,
      };
      const sendUpdate = (changes, immediate = false) => {
        const key = model.id;
        if (saveTimers.has(key)) { clearTimeout(saveTimers.get(key)); saveTimers.delete(key); }
        const dispatch = () => {
          const liveModel = (activePopover && activePopover.modelId === key && activePopover.model) || model;
          errNode.hidden = true; errNode.textContent = '';
          const cw = Number(currentValues.contextWindow);
          const mo = Number(currentValues.maxOutputTokens);
          if (!Number.isSafeInteger(cw) || cw < 4096 || cw > 10000000) {
            errNode.textContent = tr('Context window: 4096–10000000', 'Окно контекста: 4096–10000000'); errNode.hidden = false; return;
          }
          if (!Number.isSafeInteger(mo) || mo < 256 || mo > Math.floor(cw / 2)) {
            errNode.textContent = tr('Max output: 256 to half of context', 'Макс. ответ: от 256 до половины контекста'); errNode.hidden = false; return;
          }
          if (currentValues.temperature !== '') {
            const t = Number(currentValues.temperature);
            if (!Number.isFinite(t) || t < 0 || t > 2) { errNode.textContent = tr('Temperature: 0–2', 'Температура: 0–2'); errNode.hidden = false; return; }
          }
          if (currentValues.topP !== '') {
            const p = Number(currentValues.topP);
            if (!Number.isFinite(p) || p < 0 || p > 1) { errNode.textContent = tr('Top P: 0–1', 'Top P: 0–1'); errNode.hidden = false; return; }
          }
          Object.assign(liveModel, changes);
          sendCmd({ type: 'update-model', profileId: liveModel.profileId, modelId: liveModel.id, changes });
        };
        if (immediate) dispatch();
        else saveTimers.set(key, setTimeout(() => { saveTimers.delete(key); dispatch(); }, 180));
      };
      const makeNumField = (labelText, key, attrs) => {
        const wrap = document.createElement('div'); wrap.className = 'fld';
        const lbl = document.createElement('label'); lbl.textContent = labelText;
        const inp = document.createElement('input'); inp.type = 'number';
        inp.setAttribute('data-field', key);
        for (const [k, v] of Object.entries(attrs)) inp.setAttribute(k, String(v));
        inp.value = currentValues[key] === '' ? '' : String(currentValues[key]);
        inp.addEventListener('input', ev => {
          stopAll(ev);
          const raw = inp.value.trim();
          currentValues[key] = raw === '' ? '' : Number(raw);
          sendUpdate({ [key]: currentValues[key] }, false);
        });
        inp.addEventListener('change', ev => {
          stopAll(ev);
          const raw = inp.value.trim();
          currentValues[key] = raw === '' ? '' : Number(raw);
          sendUpdate({ [key]: currentValues[key] }, true);
        });
        inp.addEventListener('keydown', ev => {
          if (ev.key === 'Escape') { ev.preventDefault(); stopAll(ev); closePopover(); return; }
          if (ev.key === 'Enter') {
            ev.preventDefault();
            stopAll(ev);
            const raw = inp.value.trim();
            currentValues[key] = raw === '' ? '' : Number(raw);
            sendUpdate({ [key]: currentValues[key] }, true);
            return;
          }
          stopAll(ev);
        });
        wrap.append(lbl, inp);
        return wrap;
      };
      const cwField = makeNumField(tr('Context window (tokens)', 'Окно контекста (токены)'), 'contextWindow', { min: 4096, max: 10000000, step: 1 });
      const moField = makeNumField(tr('Max output tokens', 'Максимум токенов ответа'), 'maxOutputTokens', { min: 256, max: 5000000, step: 1 });
      const tempField = makeNumField(tr('Temperature (optional)', 'Температура (необязательно)'), 'temperature', { min: 0, max: 2, step: 'any', placeholder: '0–2' });
      const topPField = makeNumField(tr('Top P (optional)', 'Top P (необязательно)'), 'topP', { min: 0, max: 1, step: 'any', placeholder: '0–1' });
      tempField.hidden = !currentValues.advancedParameters;
      topPField.hidden = !currentValues.advancedParameters;
      const makeCheck = (labelText, key, onToggle) => {
        const lbl = document.createElement('label'); lbl.className = 'chk';
        const ctrl = document.createElement('span'); ctrl.className = 'chk-ctrl';
        const inp = document.createElement('input'); inp.type = 'checkbox'; inp.checked = currentValues[key] === true;
        inp.setAttribute('data-field', key);
        inp.addEventListener('change', ev => {
          stopAll(ev);
          currentValues[key] = inp.checked === true;
          if (onToggle) onToggle(currentValues[key]);
          sendUpdate({ [key]: currentValues[key] }, true);
        });
        ctrl.append(inp);
        const span = document.createElement('span'); span.textContent = labelText;
        lbl.append(ctrl, span);
        return lbl;
      };
      const imgCheck = makeCheck(tr('Allow images', 'Разрешить изображения'), 'supportsImages');
      const advCheck = makeCheck(tr('Advanced model parameters', 'Дополнительные параметры моделей'), 'advancedParameters', show => {
        tempField.hidden = !show;
        topPField.hidden = !show;
      });
      box.append(cwField, moField, tempField, topPField, imgCheck, advCheck, errNode);
      for (const evt of ['mousedown', 'pointerdown', 'mouseup', 'pointerup', 'click', 'dblclick', 'keydown', 'keyup', 'keypress', 'input', 'beforeinput', 'change', 'wheel', 'focusin', 'focusout']) {
        popHost.addEventListener(evt, ev => {
          if (evt === 'keydown' && ev.key === 'Escape') { ev.preventDefault(); stopAll(ev); closePopover(); return; }
          stopAll(ev);
        });
      }
      popShadow.append(box);
      document.body.append(popHost);
      const vp = viewport();
      const ar = anchorBtn.getBoundingClientRect();
      const menu = anchorBtn.closest('[role="menu"], [role="listbox"], [data-radix-popper-content-wrapper], [data-floating-ui-portal]');
      const mr = menu ? menu.getBoundingClientRect() : ar;
      const popW = 268;
      const popH = Math.min(vp.h - 16, 320);
      // Prefer placing to the left of the picker menu to never collide with Thinking effort submenu on the right.
      let left = mr.left - popW - 8;
      if (left < 8) left = Math.min(vp.w - popW - 8, mr.right + 8);
      if (left < 8) left = 8;
      let top = Math.max(8, Math.min(vp.h - popH - 8, ar.top - 8));
      popHost.style.left = Math.round(left) + 'px';
      popHost.style.top = Math.round(top) + 'px';
      const controls = {
        contextWindow: cwField.querySelector ? cwField.querySelector('input') : null,
        maxOutputTokens: moField.querySelector ? moField.querySelector('input') : null,
        temperature: tempField.querySelector ? tempField.querySelector('input') : null,
        topP: topPField.querySelector ? topPField.querySelector('input') : null,
        supportsImages: imgCheck.querySelector ? imgCheck.querySelector('input') : null,
        advancedParameters: advCheck.querySelector ? advCheck.querySelector('input') : null,
        tempField,
        topPField,
      };
      activePopover = { modelId: model.id, model, anchorBtn, menu, host: popHost, shadow: popShadow, currentValues, controls };
    };
    window._agavaSyncPopover = syncOpenPopover;
    const isThinkingLabel = text => /^(?:low|medium|high|extra[\\s-]?high|max)[\\s>›▸»→✓]*$/i.test(text);
    const LEVEL_SUFFIX_RE = /^(?:[\\s·•–—-]*(?:\\(?(?:low|medium|high|extra[\\s-]?high|max)\\)?))?(?:[\\s>›▸»→✓]*)$/i;
    const normText = value => String(value || '').replace(/\\s+/g, ' ').trim();
    const rowSelector = '[role="menuitem"], [role="menuitemradio"], [role="option"], button, li';
    const matchModelForRow = (row, sortedModels) => {
      const rawText = normText(row.textContent);
      if (!rawText || isThinkingLabel(rawText)) return null;
      // Avoid attaching twice to both an outer container and an inner menu item.
      if (row.querySelector) {
        const nested = [...row.querySelectorAll(rowSelector)].filter(n => n !== row && !(n.getAttribute && n.getAttribute('data-agava-ui')) && !(n.closest && n.closest('[data-agava-ui]')));
        if (nested.some(n => visibleRect(n.getBoundingClientRect()) && matchModelForRow(n, sortedModels))) return null;
      }
      for (const model of sortedModels) {
        const label = normText(model.label);
        if (!label) continue;
        if (rawText === label) return model;
        if (rawText.startsWith(label)) {
          const rest = rawText.slice(label.length);
          if (LEVEL_SUFFIX_RE.test(rest)) return model;
        }
      }
      // Fallback: match when an inner text element equals the model displayName exactly
      // (covers rows with adjacent level labels without spaces or trailing icons/badges).
      if (row.querySelectorAll) {
        const textNodes = [...row.querySelectorAll('span, div, p')].filter(n => !(n.getAttribute && n.getAttribute('data-agava-ui')) && !(n.closest && n.closest('[data-agava-ui]')));
        for (const model of sortedModels) {
          const label = normText(model.label);
          if (!label) continue;
          if (textNodes.some(n => normText(n.textContent) === label)) return model;
        }
      }
      return null;
    };
    const findLabelElement = (row, label) => {
      if (!row.querySelectorAll) return null;
      const target = normText(label);
      const nodes = [...row.querySelectorAll('span, div, p')].filter(n => !(n.getAttribute && n.getAttribute('data-agava-ui')) && !(n.closest && n.closest('[data-agava-ui]')));
      let exact = null;
      let prefix = null;
      for (const n of nodes) {
        const t = normText(n.textContent);
        if (t === target) exact = n;
        else if (t.startsWith(target) && LEVEL_SUFFIX_RE.test(t.slice(target.length))) prefix = n;
      }
      return exact || prefix;
    };
    const isIconSlot = el => {
      if (!el || (el.getAttribute && el.getAttribute('data-agava-ui'))) return false;
      if (normText(el.textContent)) return false;
      const tag = String(el.tagName || '').toLowerCase();
      if (tag === 'svg' || tag === 'img') return false;
      if (el.querySelector && el.querySelector('svg, img')) return false;
      const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      if (r && r.width > 0 && r.width <= 28 && r.height > 0 && r.height <= 28) return true;
      const cls = typeof el.className === 'string' ? el.className : '';
      return /(?:^|\\s)(?:w-[345]|size-[345]|icon)(?:\\s|$)/i.test(cls);
    };
    const mountGearInRow = (row, btn, model) => {
      const labelEl = findLabelElement(row, model.label);
      if (labelEl && labelEl.parentElement && row.contains(labelEl.parentElement)) {
        const container = labelEl.parentElement;
        const prev = labelEl.previousElementSibling;
        if (isIconSlot(prev)) {
          btn.style.margin = '0';
          prev.style.display = 'inline-flex';
          prev.style.alignItems = 'center';
          prev.style.justifyContent = 'center';
          prev.append(btn);
          return;
        }
        // If there's a sibling flex wrapper directly inside row holding the icon slot and text wrapper,
        // align with the row's left slot instead of shifting text inside the inner label span.
        if (container !== row && container.previousElementSibling && isIconSlot(container.previousElementSibling)) {
          const slot = container.previousElementSibling;
          btn.style.margin = '0';
          slot.style.display = 'inline-flex';
          slot.style.alignItems = 'center';
          slot.style.justifyContent = 'center';
          slot.append(btn);
          return;
        }
        if (container !== row) {
          container.insertBefore(btn, labelEl);
          return;
        }
        row.insertBefore(btn, labelEl);
        return;
      }
      const firstEl = row.firstElementChild || row.firstChild;
      if (isIconSlot(firstEl)) {
        btn.style.margin = '0';
        firstEl.style.display = 'inline-flex';
        firstEl.style.alignItems = 'center';
        firstEl.style.justifyContent = 'center';
        firstEl.append(btn);
        return;
      }
      row.insertBefore(btn, row.firstChild);
    };
    const syncModelGearIcons = () => {
      if (data.hubPatchEnabled !== false && (document.querySelectorAll('[data-agava-native-menu-root]').length > 0)) {
        for (const g of document.querySelectorAll('[data-agava-ui="gear"]')) {
          try { g.remove(); } catch (_) {}
        }
        if (activePopover) closePopover();
        return;
      }
      const models = Array.isArray(data.models) ? data.models : [];
      if (!models.length) {
        if (activePopover) closePopover();
        return;
      }
      const sortedModels = [...models].filter(m => m && m.label).sort((a, b) => String(b.label).length - String(a.label).length);
      const menus = document.querySelectorAll('[role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]');
      for (const menu of menus) {
        if (menu.id === POPOVER_HOST_ID || (menu.closest && menu.closest('[data-agava-ui]'))) continue;
        const rect = menu.getBoundingClientRect();
        if (!visibleRect(rect)) continue;
        const rows = menu.querySelectorAll(rowSelector);
        for (const row of rows) {
          if (row.getAttribute && (row.getAttribute('data-agava-ui') || row.getAttribute('data-agava-role-item'))) continue;
          if (row.closest && row.closest('[data-agava-ui], [data-testid="agava-orchestrator-submenu"], [data-agava-role-item], [data-agava-native-menu-root]')) continue;
          const nativeBtn = row.querySelector && (row.querySelector('[data-testid="agava-model-icon-settings-btn"]') || row.querySelector('[data-agava-orchestrator-icon]'));
          if (nativeBtn) {
            for (const stray of row.querySelectorAll('[data-agava-ui="gear"]')) {
              try { stray.remove(); } catch (_) {}
            }
            continue;
          }
          const rr = row.getBoundingClientRect();
          if (!visibleRect(rr)) continue;
          const matched = matchModelForRow(row, sortedModels);
          if (!matched) continue;
          const existingGear = row.querySelector('[data-agava-ui="gear"]');
          if (existingGear) {
            if (existingGear.getAttribute('data-agava-model-id') === matched.id) {
              if (activePopover && activePopover.modelId === matched.id) activePopover.anchorBtn = existingGear;
              continue;
            }
            existingGear.remove();
          }
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'agava-model-gear-btn';
          btn.setAttribute('data-agava-ui', 'gear');
          btn.setAttribute('data-agava-model-id', matched.id);
          btn.setAttribute('aria-haspopup', 'dialog');
          const tip = tr('Model settings', 'Настройки модели');
          btn.title = tip;
          btn.setAttribute('aria-label', tip);
          btn.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;min-width:16px;padding:0;margin:0 6px 0 0;border:0;border-radius:4px;background:transparent;color:currentColor;opacity:0.62;cursor:pointer;flex:none;vertical-align:middle;';
          const gearSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
          gearSvg.setAttribute('width', '14');
          gearSvg.setAttribute('height', '14');
          gearSvg.setAttribute('viewBox', '0 0 24 24');
          gearSvg.setAttribute('fill', 'none');
          gearSvg.setAttribute('stroke', 'currentColor');
          gearSvg.setAttribute('stroke-width', '1.7');
          gearSvg.setAttribute('stroke-linecap', 'round');
          gearSvg.setAttribute('stroke-linejoin', 'round');
          gearSvg.setAttribute('aria-hidden', 'true');
          for (const d of ['M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z', 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.77 1.02 1.42 1.09H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z']) {
            const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            p.setAttribute('d', d);
            gearSvg.append(p);
          }
          btn.append(gearSvg);
          btn.addEventListener('mouseenter', () => { btn.style.opacity = '1'; btn.style.background = 'rgba(128,128,128,0.18)'; });
          btn.addEventListener('mouseleave', () => { btn.style.opacity = '0.62'; btn.style.background = 'transparent'; });
          for (const evName of ['pointerdown', 'mousedown']) {
            btn.addEventListener(evName, ev => { ev.preventDefault(); stopAll(ev); });
          }
          for (const evName of ['pointerup', 'mouseup']) {
            btn.addEventListener(evName, ev => { stopAll(ev); });
          }
          btn.addEventListener('click', ev => {
            ev.preventDefault();
            stopAll(ev);
            const liveModel = (Array.isArray(data.models) ? data.models.find(m => m && m.id === matched.id) : null) || matched;
            openModelPopover(liveModel, btn);
          });
          mountGearInRow(row, btn, matched);
          if (activePopover && activePopover.modelId === matched.id) activePopover.anchorBtn = btn;
        }
      }
    };
    const formatUpstreamError = err => {
      if (!err || typeof err !== 'object') return '';
      if (!Number.isFinite(err.timestamp) || (Date.now() - err.timestamp) > ERROR_MAX_AGE_MS) return '';
      const head = err.status ? 'HTTP ' + err.status : '';
      const tags = [err.code, err.type && err.type !== err.code ? err.type : ''].filter(Boolean).join(', ');
      const meta = head ? (tags ? head + ' (' + tags + ')' : head) : tags;
      const msg = String(err.message || '').trim();
      if (!meta && !msg) return '';
      return 'AGAVA · ' + (meta && msg ? meta + ': ' + msg : (meta || msg));
    };
    const RETRY_STATUS_RE = /^Model unavailable(?:,\\s*retrying in\\s+\\d+(?:\\.\\d+)?\\s*(?:ms|s|m)(?:\\s*\\(attempt\\s+\\d+(?:\\s*\\/\\s*\\d+)?\\))?)?[.…!]*$/i;
    const IGNORED_RETRY_ANCESTOR_SEL = '[data-agava-ui], #' + POPOVER_HOST_ID + ', #agava-shadow-host, #' + ERROR_BANNER_ID + ', pre, code, textarea, input, [contenteditable="true"], [contenteditable=""], [data-message-role], [data-testid*="message" i], [data-testid*="queued" i], [aria-label*="queued" i], [class*="queued" i], [class*="markdown" i], [class*="prose" i]';
    const isInsideQueuedSection = node => {
      let cur = node.parentElement;
      for (let depth = 0; cur && cur !== document.body && depth < 5; depth++) {
        const heading = cur.querySelector ? cur.querySelector('h1, h2, h3, h4, [role="heading"]') : null;
        if (heading && /queued\\s+messages/i.test(String(heading.textContent || ''))) return true;
        const firstChild = cur.children && cur.children[0];
        if (firstChild && firstChild !== node && !firstChild.contains(node)) {
          const ft = String(firstChild.textContent || '').trim();
          if (ft.length <= 40 && /^queued\\s+messages\\b/i.test(ft)) return true;
        }
        cur = cur.parentElement;
      }
      return false;
    };
    const findRetryNode = () => {
      if (!document.body) return null;
      const candidates = document.querySelectorAll('div, p, span');
      let best = null;
      let bestLen = Infinity;
      for (const node of candidates) {
        if (node.id === ERROR_BANNER_ID) continue;
        if (node.closest && node.closest(IGNORED_RETRY_ANCESTOR_SEL)) continue;
        const text = String(node.textContent || '').replace(/\\s+/g, ' ').trim();
        if (text.length < 17 || text.length > 120) continue;
        if (!RETRY_STATUS_RE.test(text)) continue;
        // Skip wrapper nodes when a child element already matches the status line.
        if (node.querySelectorAll) {
          const childMatches = [...node.querySelectorAll('div, p, span')].some(c => c !== node && RETRY_STATUS_RE.test(String(c.textContent || '').replace(/\\s+/g, ' ').trim()));
          if (childMatches) continue;
        }
        if (isInsideQueuedSection(node)) continue;
        const rect = node.getBoundingClientRect();
        if (!visibleRect(rect)) continue;
        if (text.length <= bestLen) { best = node; bestLen = text.length; }
      }
      return best;
    };
    const syncUpstreamErrorBanner = () => {
      const retryNode = findRetryNode();
      const text = formatUpstreamError(data.lastUpstreamError);
      const existingBanner = document.getElementById(ERROR_BANNER_ID);
      if (!retryNode || !text || !retryNode.parentElement) {
        if (existingBanner) existingBanner.remove();
        return;
      }
      const banner = existingBanner || document.createElement('div');
      if (!existingBanner) {
        const theme = getThemeVars();
        banner.id = ERROR_BANNER_ID;
        banner.setAttribute('data-agava-ui', 'upstream-error');
        banner.setAttribute('role', 'status');
        banner.style.cssText = 'box-sizing:border-box;width:100%;max-width:100%;min-width:0;max-height:120px;overflow-y:auto;overflow-x:hidden;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;font-size:12px;line-height:1.4;padding:6px 10px;margin:0 0 4px 0;border-radius:6px;border:1px solid rgba(229,83,75,0.38);background:rgba(229,83,75,0.09);color:' + theme.errColor + ';font-family:' + theme.font + ';';
      }
      if (banner.textContent !== text) banner.textContent = text;
      if (banner.nextSibling !== retryNode) {
        retryNode.parentElement.insertBefore(banner, retryNode);
      }
    };
    window._agavaSyncExtras = () => {
      try { syncModelGearIcons(); } catch (_) {}
      try { syncUpstreamErrorBanner(); } catch (_) {}
    };
    const isRelatedTargetInsidePopover = ev => {
      if (!activePopover || !ev || !ev.relatedTarget) return false;
      const rt = ev.relatedTarget;
      return rt === activePopover.host ||
        (activePopover.host && activePopover.host.contains && activePopover.host.contains(rt)) ||
        (activePopover.shadow && activePopover.shadow.contains && activePopover.shadow.contains(rt));
    };
    if (typeof window.addEventListener === 'function') {
      for (const evt of ['focusin', 'focusout']) {
        window.addEventListener(evt, ev => {
          if (activePopover && (isEventInsidePopover(ev) || isRelatedTargetInsidePopover(ev))) stopAll(ev);
        }, true);
      }
      for (const evt of ['keydown', 'keyup', 'keypress']) {
        window.addEventListener(evt, ev => {
          if (!activePopover || !isEventInsidePopover(ev)) return;
          if (evt === 'keydown' && ev.key === 'Escape') { ev.preventDefault(); stopAll(ev); closePopover(); return; }
          // Stop capture-phase listeners (menu typeahead / dismiss) without blocking native input editing.
          stopAll(ev);
        }, true);
      }
      for (const evt of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
        window.addEventListener(evt, ev => {
          if (activePopover && isEventInsidePopover(ev)) stopAll(ev);
        }, true);
      }
    }
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('pointerdown', ev => {
        if (!activePopover) return;
        if (isEventInsidePopover(ev)) return;
        if (activePopover.anchorBtn && ev.target && activePopover.anchorBtn.contains && activePopover.anchorBtn.contains(ev.target)) return;
        closePopover();
      }, true);
      document.addEventListener('keydown', ev => {
        if (ev.key === 'Escape' && activePopover) { ev.preventDefault(); stopAll(ev); closePopover(); }
      }, true);
    }
    let pending = false;
    const schedule = () => {
      if (pending) return;
      pending = true;
      const run = () => { pending = false; place(); if (typeof window._agavaSyncExtras === 'function') window._agavaSyncExtras(); };
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
      else setTimeout(run, 80);
    };
    if (typeof MutationObserver === 'function' && document.body) {
      const observer = new MutationObserver(records => {
        if (records.every(record => record.target === host || (record.target && host.contains(record.target)) || (record.target && record.target.id === ERROR_BANNER_ID) || (record.target && record.target.closest && record.target.closest('[data-agava-ui], #' + POPOVER_HOST_ID)))) return;
        schedule();
        if (placement && host.isConnected && placement.row && placement.row.isConnected) {
          // Fast path: verify anchor is still visible; full rescan only if it moved/hid.
          const rect = placement.row.getBoundingClientRect();
          if (!visibleRect(rect)) return;
          if (placement.kind === 'overlay') {
            const footerRect = placement.footer ? placement.footer.getBoundingClientRect() : { top: 0 };
            host.style.top = Math.round(Math.max(0, rect.top - footerRect.top + (rect.height - 28) / 2)) + 'px';
            updateCompact();
          } else updateCompact();
          return;
        }
      });
      observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'aria-label', 'title'] });
    }
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, true);
    const attach = () => { if (document.body) { place(); if (typeof window._agavaSyncExtras === 'function') window._agavaSyncExtras(); } else setTimeout(attach, 200); };
    attach();
    return true;
  })();`;
}

function updatePillState() {
  const ctx = runtimeContext;
  if (!ctx) return;
  let sidebarConfig = null;
  try {
    const patterns = getPatternsStore().resolve().patterns;
    sidebarConfig = patterns && patterns.ui ? patterns.ui.sidebar : null;
  } catch { sidebarConfig = null; }
  const status = { healthy: ctx.healthy !== false, debug: readGlobalSettings().debugLogging === true,
    route: (() => { try { return routingSummary().mode; } catch { return 'direct'; } })(),
    triggerUrl: ctx.triggerUrl || '', triggerToken: ctx.triggerToken || '', consoleToken: ctx.triggerConsoleToken || '',
    hotkey: getHotkeyPreference(), icon: PILL_ICON_DATA_URI, sidebar: sidebarConfig,
    language: getLanguage(),
    hubPatchEnabled: (() => { try { return store().readOrchestrator().hubPatchEnabled !== false; } catch { return true; } })(),
    models: pickerModelsPayload(),
    lastUpstreamError: getLastUpstreamError() };
  const targets = new Set();
  if (ctx.hostTargets) for (const contents of ctx.hostTargets) {
    if (!contents || (typeof contents.isDestroyed === 'function' && contents.isDestroyed())) {
      ctx.hostTargets.delete(contents);
      continue;
    }
    targets.add(contents);
  }
  if (ctx.pillContents && (typeof ctx.pillContents.isDestroyed !== 'function' || !ctx.pillContents.isDestroyed())) targets.add(ctx.pillContents);
  const run = contents => {
    if (!contents || (typeof contents.isDestroyed === 'function' && contents.isDestroyed())) return;
    try {
      if (typeof contents.executeJavaScriptInIsolatedWorld === 'function' && contents.mainFrame) {
        contents.executeJavaScriptInIsolatedWorld(PILL_WORLD_ID, [{ code: pillScript(status) }]).catch(error => {
          logEmbeddedEvent('pill_inject_failed', { error: error && error.message ? error.message : String(error) });
        });
      } else if (typeof contents.executeJavaScript === 'function') {
        contents.executeJavaScript(pillScript(status), true).catch(error => {
          logEmbeddedEvent('pill_inject_failed', { error: error && error.message ? error.message : String(error) });
        });
      }
    } catch (error) { logEmbeddedEvent('pill_inject_failed', { error: error && error.message ? error.message : String(error) }); }
  };
  for (const target of targets) run(target);
}

function isHubContents(contents) {
  if (!contents || (typeof contents.isDestroyed === 'function' && contents.isDestroyed())) return false;
  try {
    const own = runtimeContext?.window?.webContents;
    if (own && contents === own) return false;
    const url = typeof contents.getURL === 'function' ? contents.getURL() : '';
    if (!url || url.startsWith('file://') || url.startsWith('devtools://')) return false;
    if (/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(url)) return true;
    if (/^vscode-file:\/\/vscode-app(?:\/|$)/i.test(url)) return true;
    if (/antigravity|windsurf|codeium/i.test(url)) return true;
    if (!url.startsWith('http')) return false;
    return false;
  } catch { return false; }
}

const SHORTCUT_HANDLER = Symbol('agavaShortcut');
function sameToken(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  try {
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    return left.length === right.length && crypto.timingSafeEqual(left, right);
  } catch { return false; }
}
function extractConsoleMessage(...args) {
  for (const value of args) {
    if (typeof value === 'string') return value;
    if (value && typeof value === 'object' && typeof value.message === 'string') return value.message;
  }
  return '';
}
function attachHostContents(contents) {
  const ctx = ensureContext();
  if (!contents) return;
  attachInputListener(contents);
  if (!isHubContents(contents)) {
    // web-contents-created fires before the first navigation commits. Re-check
    // once the hub URL is available so the pill is injected on cold start.
    if (!ctx.watchedContents) ctx.watchedContents = new WeakSet();
    if (!ctx.watchedContents.has(contents) && typeof contents.on === 'function') {
      ctx.watchedContents.add(contents);
      const retry = () => { try { attachHostContents(contents); } catch { /* ignore */ } };
      contents.on('did-finish-load', retry);
      contents.on('did-navigate', retry);
      contents.on('did-navigate-in-page', retry);
      ctx.watchedCleanups.set(contents, () => {
        for (const event of ['did-finish-load','did-navigate','did-navigate-in-page']) contents.removeListener(event,retry);
        ctx.watchedContents.delete(contents);
      });
    }
    return;
  }
  if (ctx.attachedContents.has(contents)) return;
  ctx.watchedCleanups.get(contents)?.(); ctx.watchedCleanups.delete(contents);
  ctx.attachedContents.add(contents);
  ctx.hostTargets.add(contents);
  ctx.pillContents = contents;
  ctx.hostContents = contents;
  const owner = hostWindowForContents(contents);
  if (owner) bindHostWindow(owner);
  if (typeof contents.on === 'function') {
    const consoleListener = (...args) => {
      const message = extractConsoleMessage(...args);
      if (!message) return;
      const trigger = /^\[AGAVA_TRIGGER:([a-f0-9]{32,128})(?::([A-Za-z0-9_-]{1,64}))?(?::(\{[^\r\n]{1,256}\}))?\]$/.exec(message);
      if (trigger) {
        if (sameToken(trigger[1], runtimeContext?.triggerConsoleToken)) {
          logEmbeddedEvent('ui_trigger_console_accepted', { clickId: trigger[2] || null });
          let rect = null;
          try { rect = sanitizeTriggerRect(JSON.parse(trigger[3] || 'null')); } catch {}
          toggleEmbeddedWindow({ source: 'button', clickId: trigger[2] || '', rect });
        } else {
          logEmbeddedEvent('ui_trigger_console_denied', { reason: 'token' });
        }
        return;
      }
      const cmd = /^\[AGAVA_CMD:([a-f0-9]{32,128}):(\{[^\r\n]{1,4096}\})\]$/.exec(message);
      if (cmd) {
        if (sameToken(cmd[1], runtimeContext?.triggerConsoleToken)) {
          handlePickerCommand(cmd[2]);
        } else {
          logEmbeddedEvent('ui_cmd_console_denied', { reason: 'token' });
        }
        return;
      }
      if (message.startsWith('[AGAVA]')) logEmbeddedEvent('ui_trigger_client', { detail: message.slice(0, 280) });
    };
    contents.on('console-message',consoleListener);
    const scheduleInject = () => {
      for (const delay of [800,2500]) {
        const timer = setTimeout(() => { ctx.injectTimers.delete(timer); if (ctx.hostTargets.has(contents)) updatePillState(); },delay);
        ctx.injectTimers.add(timer); timer.unref?.();
      }
    };
    contents.on('did-finish-load', scheduleInject);
    contents.on('did-navigate', scheduleInject);
    contents.on('did-navigate-in-page', scheduleInject);
    const onDestroyed = () => {
      ctx.hostContentCleanups.get(contents)?.(); ctx.hostContentCleanups.delete(contents);
      ctx.inputCleanups.get(contents)?.();
      ctx.hostTargets.delete(contents);
      if (ctx.pillContents === contents) ctx.pillContents = null;
      if (ctx.hostContents === contents) ctx.hostContents = null;
    };
    contents.on('destroyed',onDestroyed);
    ctx.hostContentCleanups.set(contents, () => {
      contents.removeListener('console-message',consoleListener); contents.removeListener('destroyed',onDestroyed);
      for (const event of ['did-finish-load','did-navigate','did-navigate-in-page']) contents.removeListener(event,scheduleInject);
      ctx.attachedContents.delete(contents);
    });
  }
  updatePillState();
}

function attachHost({ relayManager, installDir, iconPath, triggerUrl, triggerToken } = {}) {
  const ctx = ensureContext();
  ctx.hotkeySuspended = false;
  ctx.relayManager = relayManager || ctx.relayManager;
  ctx.installDir = installDir || ctx.installDir;
  ctx.iconPath = iconPath || ctx.iconPath;
  ctx.triggerUrl = triggerUrl || ctx.triggerUrl;
  ctx.triggerToken = triggerToken || ctx.triggerToken;
  if (!ctx.triggerConsoleToken) ctx.triggerConsoleToken = crypto.randomBytes(24).toString('hex');
  ctx.healthy = true;
  if (!ctx.iconPath) ctx.iconPath = resolveIconPath();
  ensureAppWindowListeners();
  const { app, webContents } = el();
  if (app && typeof app.once === 'function' && !ctx.quitListenersAttached) {
    ctx.quitListenersAttached = true;
    ctx.beforeQuitListener = () => {
      ctx.quitting = true;
      runtimeState.quitting = true;
      clearHotkeyBlurTimer(ctx);
      unregisterHotkey('quit');
      if (ctx.statusTimer) { try { clearInterval(ctx.statusTimer); } catch { /* ignore */ } }
      if (ctx.window && !ctx.window.isDestroyed()) { try { ctx.window.destroy(); } catch { /* ignore */ } }
    };
    app.once('before-quit',ctx.beforeQuitListener);
    app.on('will-quit', () => {
      ctx.quitting = true;
      runtimeState.quitting = true;
      clearHotkeyBlurTimer(ctx);
      unregisterHotkey('quit');
      if (ctx.window && !ctx.window.isDestroyed()) { try { ctx.window.destroy(); } catch { /* ignore */ } }
    });
  }
  const onCreated = (_event, contents) => {
    try { attachHostContents(contents); } catch { /* ignore */ }
  };
  if (app && typeof app.on === 'function' && !ctx.webContentsListener) {
    app.on('web-contents-created', onCreated);
    ctx.webContentsListener = onCreated;
  }
  try {
    const contents = [];
    if (webContents && typeof webContents.getAllWebContents === 'function') {
      for (const item of webContents.getAllWebContents()) contents.push(item);
    }
    const appContents = typeof app?.webContents?.getAllWebContents === 'function' ? app.webContents.getAllWebContents() : null;
    if (appContents) for (const item of appContents) if (!contents.includes(item)) contents.push(item);
    for (const item of contents) attachHostContents(item);
    if (!ctx.hostWindow) {
      const focused = findOpenWindow();
      if (focused) bindHostWindow(focused);
    }
  } catch { /* ignore */ }
  syncHotkeyForFocus();
  // Periodically refresh inject for late-created hub views and status changes.
  if (!ctx.statusTimer) {
    ctx.statusTimer = setInterval(() => {
      try {
        if (webContents && typeof webContents.getAllWebContents === 'function') {
          for (const contents of webContents.getAllWebContents()) attachHostContents(contents);
        }
        updatePillState();
      } catch { /* ignore */ }
    }, 15000);
    ctx.statusTimer.unref?.();
  }
  // Poll health from runtime state file if present.
  try {
    const statusFile = path.join(runtimeDir(), 'runtime.json');
    if (fs.existsSync(statusFile)) {
      const info = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
      ctx.healthy = info && info.version ? true : true;
    }
  } catch { /* ignore */ }
  return ctx;
}

function detachHost() {
  const ctx = runtimeContext;
  if (!ctx) return;
  ctx.hotkeySuspended = true;
  if (ctx.window?.overlay) ctx.window.destroy();
  for (const cleanup of ctx.inputCleanups.values()) cleanup();
  for (const cleanup of ctx.hostWindowCleanups.values()) cleanup();
  ctx.hostWindowCleanups.clear();
  for (const cleanup of ctx.hostContentCleanups.values()) cleanup(); ctx.hostContentCleanups.clear();
  for (const cleanup of ctx.watchedCleanups.values()) cleanup(); ctx.watchedCleanups.clear();
  for (const timer of ctx.injectTimers) clearTimeout(timer); ctx.injectTimers.clear();
  if (ctx.raiseTimer) clearTimeout(ctx.raiseTimer); ctx.raiseTimer = null;
  if (ctx.raiseImmediate) clearImmediate(ctx.raiseImmediate); ctx.raiseImmediate = null; ctx.raiseGeneration++;
  clearHotkeyBlurTimer(ctx);
  unregisterHotkey('detach');
  if (ctx.statusTimer) { try { clearInterval(ctx.statusTimer); } catch { /* ignore */ } ctx.statusTimer = null; }
  try {
    const { app } = el();
    if (app && ctx.beforeQuitListener) app.removeListener('before-quit',ctx.beforeQuitListener);
    ctx.beforeQuitListener = null; ctx.quitListenersAttached = false;
    if (app && ctx.webContentsListener) app.removeListener('web-contents-created', ctx.webContentsListener);
    if (app && ctx.appWindowListeners) {
      app.removeListener('browser-window-focus', ctx.appWindowListeners.onFocus);
      app.removeListener('browser-window-blur', ctx.appWindowListeners.onBlur);
      app.removeListener('browser-window-created', ctx.appWindowListeners.onCreated);
    }
  } catch { /* ignore */ }
  ctx.webContentsListener = null;
  ctx.appWindowListeners = null;
  ctx.hostWindow = null;
  ctx.boundHostWindow = null;
  ctx.hostTargets.clear();
  ctx.pillContents = null;
  ctx.hostContents = null;
}

function buildRuntimeContext(options = {}) {
  const ctx = ensureContext();
  Object.assign(ctx, {
    installDir: options.installDir || ctx.installDir || '',
    iconPath: options.iconPath || ctx.iconPath || undefined,
    relayManager: options.relayManager || ctx.relayManager || null,
  });
  return ctx;
}

function getLanguage() {
  const prefs = loadUiPreferences() || {};
  if (prefs.languageExplicit === true && (prefs.language === 'ru' || prefs.language === 'en')) return prefs.language;
  try {
    const mgr = JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, 'manager-preferences.json'), 'utf8'));
    if (mgr && (mgr.language === 'ru' || mgr.language === 'en')) return mgr.language;
  } catch { /* fall back to runtime-ui-preferences */ }
  return prefs.language === 'en' ? 'en' : 'ru';
}

function createLoopbackTriggerToken() {
  return crypto.randomBytes(24).toString('hex');
}

module.exports = {
  RUNTIME_VERSION, PILL_WORLD_ID, HOTKEY_KEYS, DEFAULT_HOTKEY, HOTKEY_OFF,
  agavaDir, logsDir, backupsDir, runtimeDirPath, dumpsDirPath,
  readRuntimeBypass, routingBypass, routingSummary, configStore, integrateProfileStore,
  loadUiPreferences, saveUiPreferences, getLanguage, readGlobalSettings, debugStatusPayload,
  createEmbeddedWindow, getEmbeddedWindow, showEmbeddedWindow, hideEmbeddedWindow, toggleEmbeddedWindow, isVisible,
  registerIpcHandlers, attachWindowGuards, attachShortcuts, attachHost, attachHostContents, detachHost, updatePillState,
  attachInputListener, isHotkeyInput, isEscapeInput, normalizeHotkey, getHotkeyPreference, setHotkeyPreference, hotkeyStatusPayload,

  bindHostWindow, syncAlwaysOnTopFallback, ensureAppWindowListeners,
  findOpenWindow, positionOverHost, pillScript, PILL_STYLE, resolveIconPath, PILL_ICON_DATA_URI,
  buildRuntimeContext, sendRuntimeEvent, sendHostEvent, restartAntigravity, createLoopbackTriggerToken,
  setRouterController, setLastUpstreamError, getLastUpstreamError, sanitizeUpstreamError, pickerModelsPayload, handlePickerCommand,
  runtimeState, runtimeContext,
};
