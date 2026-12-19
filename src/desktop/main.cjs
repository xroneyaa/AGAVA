'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { ConfigStore, CONFIG_DIR, atomicWrite, endpoint } = require('../core/config.cjs');
const { createDebugLogger } = require('../core/debug-logger.cjs');
const { createCredentialStorage } = require('../core/credentials.cjs');
const patcher = require('../core/patcher.cjs');
const { IntegrationWatchdog } = require('../core/integration-watchdog.cjs');
const { request, readLimited } = require('../core/transport.cjs');
const { providerHeaders, providerRequest, readGoogleSystemPromptSettings, writeGoogleSystemPromptSettings } = require('../core/router.cjs');
const { RelayManager } = require('../core/relay-manager.cjs');
const { providerPresets, modelDefaults, applyModelPreset, PresetStore } = require('../core/presets.cjs');
const { runDiagnostics } = require('../core/diagnostics.cjs');
const { smartSetup } = require('../core/smart-setup.cjs');
const { auditCompatibility } = require('../core/compatibility.cjs');
const { diagnoseSignIn } = require('../core/login-doctor.cjs');
const { validateValidationUrl } = require('../core/oauth-url.cjs');
const { setContextUsageIndicator } = require('../core/native-settings.cjs');
const { LocalProxyBridge } = require('../core/local-proxy.cjs');
const { probeUpstreamProxy, readUpstreamProxy, saveUpstreamProxy, redactUpstreamProxy } = require('../core/upstream-proxy.cjs');
const { DnsRouter } = require('../core/dns-router.cjs');
const { getSystemPromptFilePath } = require('../core/system-prompt.cjs');
const { THEMES, normalizeTheme } = require('./ui-helpers.js');

// Keep Chromium state at the pre-AGAVA location for existing packaged installs.
// Development and explicitly supplied user/session-data paths (including smoke fixtures) stay untouched.
if (app.isPackaged) {
  const appData = app.getPath('appData');
  const userData = app.getPath('userData');
  const sessionData = app.getPath('sessionData');
  const defaultUserData = path.join(appData, app.getName());
  if (path.resolve(userData) === path.resolve(defaultUserData)) {
    const legacyUserData = path.join(appData, 'Antigravity OpenAI Bridge');
    fs.mkdirSync(legacyUserData, { recursive: true });
    app.setPath('userData', legacyUserData);
    if (path.resolve(sessionData) === path.resolve(userData)) app.setPath('sessionData', legacyUserData);
  }
}
if (process.platform === 'win32') app.setAppUserModelId('io.github.seidk3k.agava');

let window;
let store;
let relayManager;
let presets;
let localProxyBridge;
let dnsRouter;
let currentPlan;
let watchdog;
let language = 'ru';
let theme = 'purple';
let integrationAutoUpdate = false;
const DEBUG_BUILD = true;
const debugLogger = createDebugLogger({ appDataPath: app.getPath('appData') });
const locale = (ru, en) => language === 'ru' ? ru : en;
const preferencesPath = path.join(CONFIG_DIR, 'manager-preferences.json');
const antigravityRunning = () => { try { return patcher.isAntigravityRunning(); } catch { return false; } };
function savePreferences(changes) {
  const next = { language, theme, integrationAutoUpdate, ...changes };
  atomicWrite(preferencesPath, JSON.stringify(next, null, 2));
  // Commit in-memory preferences only after the atomic write succeeds.
  ({ language, theme, integrationAutoUpdate } = next);
}

if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => { if (window) { if (window.isMinimized()) window.restore(); window.show(); window.focus(); } });

function handle(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('Invalid application window.');
    try { return { ok: true, value: await fn(...args) }; }
    catch (error) { return { ok: false, error: error.message }; }
  });
}

function getProfile(id) {
  const profile = store.read().profiles.find(p => p.id === id);
  if (!profile) throw new Error('Save the profile first.');
  return { ...profile, ...store.unseal(profile) };
}

function getResolved(id, modelId) {
  const profile = getProfile(id);
  const model = profile.models.find(m => m.id === modelId);
  if (!model) throw new Error('Save the model first.');
  return { ...profile, ...model, profileId: profile.id, profileName: profile.name };
}

async function confirm(message, detail, accept) {
  const result = await dialog.showMessageBox(window, { type: 'question', buttons: [locale('Отмена', 'Cancel'), accept],
    defaultId: 0, cancelId: 0, message, detail });
  return result.response === 1;
}

async function confirmDebugLogsClear() {
  return confirm(locale('Очистить все локальные debug-логи?', 'Clear all local debug logs?'), '', locale('Очистить', 'Clear'));
}

function loadPreferences() {
  try {
    const value = JSON.parse(fs.readFileSync(preferencesPath, 'utf8'));
    language = value?.language === 'en' ? 'en' : 'ru';
    theme = normalizeTheme(value?.theme);
    integrationAutoUpdate = value?.integrationAutoUpdate === true;
  } catch { /* Default Russian and purple; loading never writes preferences or provider configuration. */ }
}

app.whenReady().then(async () => {
  if (!app.hasSingleInstanceLock()) return;
  loadPreferences();
  store = new ConfigStore(createCredentialStorage());
  presets = new PresetStore(CONFIG_DIR);
  relayManager = new RelayManager({ directory: CONFIG_DIR, debugLogger, loadProfiles: () => store.list(), loadCredentials: id => {
    const profile = store.read().profiles.find(p => p.id === id);
    if (!profile) throw new Error('Provider profile was removed.');
    return store.unseal(profile);
  } });
  localProxyBridge = new LocalProxyBridge({ directory: CONFIG_DIR, upstreamProxy: readUpstreamProxy(CONFIG_DIR) });
  dnsRouter = new DnsRouter();
  window = new BrowserWindow({ width: 1260, height: 900, minWidth: 960, minHeight: 700,
    backgroundColor: { purple: '#101015', green: '#101410', blue: '#101318' }[theme],
    title: `AGAVA · ${app.getVersion()}${DEBUG_BUILD ? ' [DEBUG]' : ''}`,
    icon: path.join(__dirname, 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  watchdog = new IntegrationWatchdog({
    installDir: patcher.discoverInstall(),
    autoUpdate: integrationAutoUpdate,
    onEvent: event => {
      try { debugLogger.write({ module: 'watchdog', event: event.type || 'event', level: event.type === 'error' ? 'error' : 'info', detail: event }); } catch { /* Optional diagnostics. */ }
      if (window && !window.isDestroyed()) window.webContents.send('bridge:integration-event', event);
    },
  });
  handle('bridge:initial', () => ({ profiles: store.list(), secureStorage: store.secureAvailable(),
    installDir: patcher.discoverInstall(), version: app.getVersion(), supportedVersion: patcher.SUPPORTED_VERSIONS.join(' / '),
    providerPresets: providerPresets(), customPresets: presets.list(), language, theme, runtimeVersion: patcher.RUNTIME_VERSION,
    debug: DEBUG_BUILD, debugLogsPath: debugLogger.directory,
    googleSystemPrompt: readGoogleSystemPromptSettings(CONFIG_DIR),
    integrationAutoUpdate, watchdog: watchdog.status() }));
  handle('bridge:set-language', value => {
    if (!['ru', 'en'].includes(value)) throw new Error('Unsupported language.');
    savePreferences({ language: value });
    return language;
  });
  handle('bridge:set-theme', value => {
    if (!THEMES.includes(value)) throw new Error('Unsupported theme.');
    savePreferences({ theme: value });
    return theme;
  });
  handle('bridge:save', async input => {
    const result = store.save(input);
    if (input.id) await relayManager.stop(input.id); // Only this manager's own diagnostic listener.
    return result;
  });
  handle('bridge:delete', async id => { await relayManager.stop(id); return store.remove(id); });
  handle('bridge:duplicate', (id, revision) => store.duplicate(id, revision));
  handle('bridge:set-models-enabled', (id, models, enabled, revision) => store.setModelsEnabled(id, models, enabled, revision));
  handle('bridge:model-defaults', (id, mode) => modelDefaults(id, mode));
  handle('bridge:apply-model-preset', (id, model, mode) => applyModelPreset(id, model, mode));
  handle('bridge:save-preset', input => presets.save(input));
  handle('bridge:remove-preset', id => presets.remove(id));
  handle('bridge:export-profiles', async () => {
    const data = store.exportSafe(); // Strictly projected; never exports credentials or headers.
    const result = await dialog.showSaveDialog(window, { title: locale('Экспорт профилей без ключей', 'Export profiles without keys'),
      defaultPath: 'bridge-profiles.json', filters: [{ name: 'JSON', extensions: ['json'] }] });
    if (result.canceled || !result.filePath) return { canceled: true };
    atomicWrite(result.filePath, JSON.stringify(data, null, 2) + '\n');
    return { canceled: false, path: result.filePath };
  });
  handle('bridge:import-profiles', async () => {
    const result = await dialog.showOpenDialog(window, { title: locale('Импорт профилей без ключей', 'Import profiles without keys'),
      properties: ['openFile'], filters: [{ name: 'JSON', extensions: ['json'] }] });
    if (result.canceled || !result.filePaths[0]) return { canceled: true };
    const file = result.filePaths[0];
    if (fs.statSync(file).size > 1024 * 1024) throw new Error('Import exceeds the 1 MB limit.');
    const input = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (!await confirm(locale('Добавить импортированные профили?', 'Add imported profiles?'),
      locale('Существующие профили не заменяются. Ключи и заголовки не импортируются. Проверьте URL перед вводом ключа.',
        'Existing profiles are not replaced. Keys and headers are not imported. Review provider URLs before entering a key.'), locale('Добавить', 'Add'))) return { canceled: true };
    return { canceled: false, profiles: store.importSafe(input) };
  });
  handle('bridge:smart-setup', input => smartSetup(input));
  handle('bridge:login-doctor', () => diagnoseSignIn());
  handle('bridge:open-validation-url', async url => {
    const valid = validateValidationUrl(url);
    if (!valid) throw new Error('The verification URL is not a valid Google HTTPS URL.');
    await shell.openExternal(valid);
    return true;
  });
  handle('bridge:open-support', () => shell.openExternal('https://antigravity.google/support'));
  handle('bridge:compatibility', () => auditCompatibility({ profiles: store.list() }));
  handle('bridge:enable-context', () => setContextUsageIndicator(true));
  handle('bridge:choose-install', async () => {
    const result = await dialog.showOpenDialog(window, { title: locale('Папка установки Antigravity', 'Select the Antigravity installation folder'), properties: ['openDirectory'] });
    return result.canceled ? null : result.filePaths[0];
  });
  handle('bridge:inspect', directory => {
    if (typeof directory === 'string' && directory.trim()) {
      try { watchdog?.configure({ installDir: directory.trim() }); } catch { /* Optional watcher only. */ }
    }
    return { ...patcher.inspect(directory, { tolerant: true }), running: antigravityRunning() };
  });
  handle('bridge:prepare', (directory, options) => {
    const allowUntestedVersion = Boolean(options && typeof options === 'object' && options.allowUntestedVersion === true);
    currentPlan = patcher.prepare(directory, allowUntestedVersion ? { allowUntestedVersion: true } : undefined);
    try { watchdog?.configure({ installDir: currentPlan.installDir }); } catch { /* Optional watcher only. */ }
    return currentPlan;
  });
  handle('bridge:apply', async options => {
    if (!currentPlan) throw new Error('Prepare the integration first.');
    if (antigravityRunning()) throw new Error(locale('Antigravity работает. Полностью закройте его, включая трей.', 'Antigravity is running. Exit it completely, including the tray.'));
    const allowUntestedVersion = Boolean(options && typeof options === 'object' && options.allowUntestedVersion === true);
    if (currentPlan.untestedVersion === true && !allowUntestedVersion) {
      throw new Error(`Antigravity App ${currentPlan.version || 'unknown'} is not a verified version. Explicit confirmation (allowUntestedVersion: true) is required before applying.`);
    }
    const untestedDetail = currentPlan.untestedVersion === true
      ? `\n\nCAUTION: Antigravity ${currentPlan.version} — ${locale(`непроверенная версия (проверены ${patcher.SUPPORTED_VERSIONS.join(' / ')}). Установка на ваш риск.`, `untested version (verified: ${patcher.SUPPORTED_VERSIONS.join(' / ')}). Install at your own risk.`)}`
      : '';
    if (!await confirm(locale('Установить подготовленное обновление?', 'Install the prepared integration?'),
      `Antigravity ${currentPlan.version}\n${currentPlan.installDir}\n\n` + locale('Проверяются оригинальная резервная копия и контрольные суммы. Программа не закрывает и не запускает Antigravity.',
        'The original backup and checksums are verified. This program does not close or launch Antigravity.') + untestedDetail, locale('Установить', 'Install'))) return { canceled: true };
    const result = patcher.apply(currentPlan.directory, currentPlan.untestedVersion === true ? { allowUntestedVersion: true } : undefined);
    watchdog?.resetDetection();
    return result;
  });
  handle('bridge:restore', async (directory, backupId) => {
    if (antigravityRunning()) throw new Error(locale('Полностью закройте Antigravity перед восстановлением.', 'Close Antigravity completely before restoring.'));
    if (!await confirm(locale('Вернуть оригинальное приложение?', 'Restore the original application?'),
      locale('Интеграция моста будет удалена. Профили и беседы сохраняются. Проверяется SHA256 резервной копии.',
        'The bridge integration will be removed. Profiles and conversations are kept. The backup SHA256 is verified.'), locale('Восстановить', 'Restore'))) return { canceled: true };
    const result = patcher.restore(directory, typeof backupId === 'string' && backupId ? { backupId } : undefined);
    watchdog?.resetDetection();
    return result;
  });
  handle('bridge:prune-backups', (directory, keep) => {
    const parsed = Number(keep);
    return patcher.pruneBackups(directory, keep === undefined ? undefined : { keep: Number.isSafeInteger(parsed) ? parsed : 2 });
  });
  handle('bridge:integration-settings', () => ({ autoUpdate: integrationAutoUpdate, watchdog: watchdog?.status() || null }));
  handle('bridge:set-integration-auto-update', value => {
    if (typeof value !== 'boolean') throw new Error('Automatic integration update must be a boolean.');
    savePreferences({ integrationAutoUpdate: value });
    if (watchdog) {
      watchdog.configure({ autoUpdate: value, installDir: patcher.discoverInstall() || watchdog.installDir });
      if (value) {
        watchdog.start();
        setImmediate(() => { try { watchdog.pollNow(); } catch { /* Poll errors are reported to the UI. */ } });
      } else watchdog.stop();
    }
    return { autoUpdate: integrationAutoUpdate, watchdog: watchdog?.status() || null };
  });
  handle('bridge:list-models', async id => {
    const profile = getProfile(id);
    const route = profile.relay?.enabled ? await relayManager.ensure(profile) : {};
    const response = await request(endpoint(route.baseUrl || profile.baseUrl, 'models'), { method: 'GET', headers: providerHeaders(profile, Buffer.alloc(0)),
      signal: AbortSignal.timeout(20000), timeoutMs: 20000 });
    if (response.statusCode !== 200) { response.destroy(); throw new Error(`Model listing returned HTTP ${response.statusCode}. Check access or enter a model ID manually. No retry or fallback was attempted.`); }
    const data = JSON.parse((await readLimited(response, 4 * 1024 * 1024)).toString('utf8'));
    if (!Array.isArray(data.data)) throw new Error('Provider did not return an OpenAI-compatible models list. Enter the model ID manually.');
    return data.data.filter(m => typeof m.id === 'string').map(m => ({ id: m.id,
      ...(Number.isSafeInteger(m.context_window) && m.context_window >= 4096 && m.context_window <= 4000000 ? { contextWindow: m.context_window } : {}),
      ...(Number.isSafeInteger(m.max_output_tokens) && m.max_output_tokens >= 256 && m.max_output_tokens <= 2000000 ? { maxOutputTokens: m.max_output_tokens } : {}),
    })).sort((a, b) => a.id.localeCompare(b.id));
  });
  handle('bridge:test-model', async (profileId, modelId, kind = 'text') => {
    if (!['text', 'tools', 'sequence'].includes(kind)) throw new Error('Invalid diagnostic kind.');
    if (!await confirm(locale('Запустить диагностику модели?', 'Run model diagnostics?'),
      locale('Будет отправлено до трёх оплачиваемых API-запросов. Тестовый инструмент только возвращает число, не читает файлы и не выполняет команды.',
        'Up to three billable API requests will be sent. The dummy tool only returns a number; it never reads files or executes commands.'), locale('Проверить', 'Run test'))) return { canceled: true, checks: [] };
    const model = getResolved(profileId, modelId);
    return runDiagnostics(model, { kind, requestModel: (m, body, stream, signal) => providerRequest(m, body, stream, signal, relayManager) });
  });
  handle('bridge:relay-status', () => relayManager.status());
  handle('bridge:test-relay', async id => {
    const profile = store.list().find(p => p.id === id);
    if (!profile) throw new Error('Save the profile first.');
    if (!profile.relay?.enabled) throw new Error('Enable and save the local relay first.');
    await relayManager.ensure(profile);
    return relayManager.status(); // Starts only a loopback listener: no external probe.
  });
  handle('bridge:stop-relay', id => relayManager.stop(id));
  handle('bridge:local-proxy-status', () => localProxyBridge.status());
  handle('bridge:local-proxy-start', async input => {
    const options = input && typeof input === 'object' && !Array.isArray(input) ? { ...input } : {};
    if (options.profileId) {
      const profile = store.list().find(p => p.id === options.profileId);
      if (!profile) throw new Error('Save the profile first.');
      options.connectTarget = profile.connectTarget || {};
      options.upstreamProxy = profile.upstreamProxy || readUpstreamProxy(CONFIG_DIR);
      delete options.profileId;
    }
    return localProxyBridge.start(options);
  });
  handle('bridge:local-proxy-stop', () => localProxyBridge.stop());
  handle('bridge:upstream-proxy-probe', (value, options) => probeUpstreamProxy(value, options && typeof options === 'object' ? options : {}));
  handle('bridge:upstream-proxy-get', () => redactUpstreamProxy(readUpstreamProxy(CONFIG_DIR)));
  handle('bridge:upstream-proxy-save', value => {
    const saved = saveUpstreamProxy(CONFIG_DIR, value);
    if (localProxyBridge) localProxyBridge.configure({ upstreamProxy: saved || null });
    return redactUpstreamProxy(saved);
  });
  handle('bridge:dns-probe', async (host, options) => {
    if (typeof host !== 'string' || !host.trim()) throw new Error('A hostname or IP address is required.');
    const safeOptions = options && typeof options === 'object' ? options : {};
    if (safeOptions.upstreamDns !== undefined) dnsRouter.setUpstreamDns(safeOptions.upstreamDns);
    return dnsRouter.probeHost(host.trim(), {
      port: safeOptions.port, timeoutMs: safeOptions.timeoutMs, force: safeOptions.force === true,
    });
  });
  handle('bridge:dns-feedback', (host, ip, answered) => dnsRouter.feedback(host, ip, answered));
  handle('bridge:open-folder', key => {
    const folder = key === 'config' ? CONFIG_DIR : key === 'release' ? path.dirname(app.getPath('exe')) : key === 'debug-logs' ? debugLogger.directory : null;
    if (!folder) throw new Error('Unknown application folder.');
    return shell.openPath(folder);
  });
  handle('bridge:debug-logs-info', () => ({ directory: debugLogger.directory }));
  handle('bridge:debug-logs-confirm-clear', () => confirmDebugLogsClear());
  handle('bridge:debug-logs-clear', () => {
    const cleared = debugLogger.clear();
    if (!cleared) throw new Error('Debug logs could not be cleared.');
    debugLogger.write({ module: 'main', level: 'info', event: 'debug_logs_cleared' });
    return true;
  });
  handle('bridge:google-system-prompt-get', () => readGoogleSystemPromptSettings(CONFIG_DIR));
  handle('bridge:google-system-prompt-save', input => writeGoogleSystemPromptSettings(CONFIG_DIR, input));
  handle('bridge:open-system-prompt-file', async () => {
    const file = getSystemPromptFilePath(CONFIG_DIR);
    if (!fs.existsSync(file)) {
      await shell.openPath(CONFIG_DIR);
      throw new Error(locale('Файл last-system-prompt.txt ещё не создан. Включите сохранение и отправьте запрос.', 'last-system-prompt.txt has not been created yet. Enable saving and send a request.'));
    }
    return shell.openPath(file);
  });
  handle('bridge:open-docs', () => shell.openExternal('https://github.com/xroneyaa/AGAVA#readme'));
  await window.loadFile(path.join(__dirname, 'index.html'));
  if (integrationAutoUpdate && watchdog) {
    watchdog.start();
    setImmediate(() => { try { watchdog.pollNow(); } catch { /* Poll errors are reported to the UI. */ } });
  }
}).catch(error => {
  try { debugLogger.write({ module: 'main', level: 'error', event: 'startup_failed', error }); } catch { /* Logging is optional. */ }
  dialog.showErrorBox('AGAVA', 'The manager could not start. Your saved profiles and Antigravity installation were not changed.');
  app.quit();
});

process.on('uncaughtException', error => {
  try { debugLogger.write({ module: 'main', level: 'error', event: 'uncaughtException', error }); } catch { /* Logging must not mask the original error. */ }
});
process.on('unhandledRejection', reason => {
  try { debugLogger.write({ module: 'main', level: 'error', event: 'unhandledRejection', error: reason }); } catch { /* Logging must not mask the original rejection. */ }
});

app.on('before-quit', () => {
  if (watchdog) watchdog.stop();
  if (relayManager) void relayManager.close();
  if (localProxyBridge) void localProxyBridge.stop();
});
app.on('window-all-closed', () => app.quit());
