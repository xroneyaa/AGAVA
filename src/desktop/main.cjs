'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { ConfigStore, CONFIG_DIR, LOGS_DIR, BACKUPS_DIR, runtimeDir, atomicWrite } = require('../core/config.cjs');
const { createCredentialStorage } = require('../core/credentials.cjs');
const patcher = require('../core/patcher.cjs');
const { ensureDataDirs, migrateLegacyData, dumpsDir } = require('../core/data-dir.cjs');
const { defaultLogger } = require('../core/logger.cjs');
const { checkForUpdate } = require('../core/updater.cjs');
const { restartAntigravity, stopAntigravity, launchAntigravity, isAsarUnlocked } = require('../core/antigravity-control.cjs');
const { createLauncherPatternsService } = require('../core/launcher-patterns.cjs');
const { normalizePatternSource } = require('../core/patterns.cjs');
const { readLauncherTheme } = require('../core/launcher-theme.cjs');
const { redactProxyUrl } = require('../core/net-proxy.cjs');
const { RUNTIME_VERSION } = require('../core/meta.cjs');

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
let currentPlan;
let launcherPatterns;
let language = 'ru';
let autoCloseAndRestart = true;
let patternSource = { mode: 'embedded', filePath: '' };
const preferencesPath = path.join(CONFIG_DIR, 'manager-preferences.json');
const antigravityRunning = targetDir => {
  try {
    const dir = typeof targetDir === 'string' && targetDir.trim() ? targetDir.trim() : patcher.discoverInstall();
    return patcher.isAntigravityRunning(dir);
  } catch { return false; }
};
const locale = (ru, en) => language === 'ru' ? ru : en;
function savePreferences(changes) {
  const next = { language, autoCloseAndRestart, patternSource, ...changes };
  next.autoCloseAndRestart = next.autoCloseAndRestart !== false;
  next.patternSource = normalizePatternSource(next.patternSource);
  atomicWrite(preferencesPath, JSON.stringify(next, null, 2));
  ({ language, autoCloseAndRestart, patternSource } = next);
}
function loadPreferences() {
  try {
    const value = JSON.parse(fs.readFileSync(preferencesPath, 'utf8'));
    language = value?.language === 'en' ? 'en' : 'ru';
    autoCloseAndRestart = value?.autoCloseAndRestart !== false;
    patternSource = normalizePatternSource(value?.patternSource);
    // Theme controls were removed from the 2.0.0 UI; use the fixed native background.
  } catch { /* Default Russian, auto-close enabled, and embedded patterns. */ }
}
function log(level, event, data = {}) {
  try { defaultLogger()[level](event, { module: 'launcher', ...data }); } catch { /* Logging must never block the launcher. */ }
}

if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => { if (window) { if (window.isMinimized()) window.restore(); window.show(); window.focus(); } });

function handle(channel, fn) {
  ipcMain.removeHandler(channel);
  ipcMain.handle(channel, async (event, ...args) => {
    if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('Invalid application window.');
    try { return { ok: true, value: await fn(...args) }; }
    catch (error) { return { ok: false, error: error?.message || String(error) }; }
  });
}

async function confirm(message, detail, accept, type = 'question') {
  const result = await dialog.showMessageBox(window, { type, buttons: [locale('Отмена', 'Cancel'), accept],
    defaultId: 0, cancelId: 0, message, detail });
  return result.response === 1;
}
async function ensureAntigravityClosed(targetDir, confirmCloseRunning) {
  const dir = typeof targetDir === 'string' && targetDir.trim() ? targetDir.trim() : patcher.discoverInstall();
  const asarPath = dir ? path.join(path.resolve(dir), 'resources', 'app.asar') : '';
  const isRunning = antigravityRunning(dir);
  const unlocked = asarPath ? isAsarUnlocked(asarPath) : true;
  if (!isRunning && unlocked) {
    // Run scoped stop/unlock verification anyway (no-op when already clean) so
    // renameReplace never races a lingering handle from a just-exited process.
    await stopAntigravity({ installDir: dir, asarPath, timeoutMs: 8000 });
    return true;
  }
  if (!confirmCloseRunning) {
    const ok = await confirm(
      locale('Antigravity сейчас запущена', 'Antigravity is running'),
      locale('Для выполнения операции запущенная Antigravity будет закрыта. Сохраните несохранённую работу перед продолжением.',
        'To continue this operation, AGAVA will close running Antigravity processes for this installation. Save your work before proceeding.'),
      locale('Закрыть и продолжить', 'Close Antigravity & continue'),
      'warning',
    );
    if (!ok) return false;
  }
  await stopAntigravity({ installDir: dir, isRunningImpl: () => antigravityRunning(dir), asarPath });
  return true;
}

app.whenReady().then(async () => {
  if (!app.hasSingleInstanceLock()) return;
  try { ensureDataDirs(); } catch { /* best effort */ }
  try {
    const migration = migrateLegacyData();
    if (migration.copied > 0) log('info', 'legacy_data_migrated', { copied: migration.copied, skipped: migration.skipped });
  } catch { /* Migration must never block startup. */ }
  loadPreferences();
  store = new ConfigStore(createCredentialStorage());
  log('info', 'launcher_started', { version: RUNTIME_VERSION });

  const readTheme = () => readLauncherTheme({ dataDirectory: CONFIG_DIR, installDir: patcher.discoverInstall() });
  const initialTheme = readTheme();
  window = new BrowserWindow({
    width: 900, height: 720, minWidth: 720, minHeight: 560, center: true,
    backgroundColor: initialTheme.theme?.background || '#0b0b0d',
    title: `AGAVA · ${app.getVersion()}`,
    icon: path.join(__dirname, 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, partition: 'agava-launcher' },
  });
  try { window.center(); } catch { /* ignore */ }
  window.on('focus', () => {
    try {
      if (!window || window.isDestroyed()) return;
      const latest = readTheme();
      if (latest.theme?.background) window.setBackgroundColor(latest.theme.background);
      window.webContents.send('bridge:theme-updated', latest);
    } catch { /* ignore */ }
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  try {
    window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    window.webContents.session.setPermissionCheckHandler(() => false);
  } catch { /* ignore */ }

  handle('bridge:initial', () => {
    const migration = { target: CONFIG_DIR };
    return {
      installDir: patcher.discoverInstall(),
      version: RUNTIME_VERSION,
      supportedVersion: patcher.SUPPORTED_VERSIONS.join(' / '),
      runtimeVersion: patcher.RUNTIME_VERSION,
      language,
      autoCloseAndRestart,
      dataDirectory: CONFIG_DIR,
      logsDirectory: LOGS_DIR,
      backupsDirectory: BACKUPS_DIR,
      runtimeDirectory: runtimeDir(),
      ideTheme: readTheme(),
    };
  });
  handle('bridge:get-theme', () => {
    const latest = readTheme();
    try { if (window && !window.isDestroyed() && latest.theme?.background) window.setBackgroundColor(latest.theme.background); } catch { /* ignore */ }
    return latest;
  });
  handle('bridge:set-language', value => {
    if (!['ru', 'en'].includes(value)) throw new Error('Unsupported language.');
    savePreferences({ language: value });
    try {
      const uiPrefFile = path.join(CONFIG_DIR, 'runtime-ui-preferences.json');
      const cur = JSON.parse(fs.readFileSync(uiPrefFile, 'utf8')) || {};
      atomicWrite(uiPrefFile, JSON.stringify({ ...cur, language: value, languageExplicit: true }, null, 2));
    } catch { /* Best-effort sync for Hub menu localization. */ }
    return language;
  });
  handle('bridge:set-auto-close-restart', value => {
    if (typeof value !== 'boolean') throw new Error('autoCloseAndRestart must be a boolean.');
    savePreferences({ autoCloseAndRestart: value });
    return autoCloseAndRestart;
  });
  handle('bridge:choose-install', async () => {
    const result = await dialog.showOpenDialog(window, { title: locale('Папка установки Antigravity', 'Select the Antigravity installation folder'), properties: ['openDirectory'] });
    return result.canceled ? null : result.filePaths[0];
  });
  handle('bridge:pick-browser', async () => {
    const result = await dialog.showOpenDialog(window, {
      title: locale('Выберите Chromium-браузер (.exe)', 'Select Chromium browser (.exe)'),
      properties: ['openFile'],
      filters: [{ name: locale('Исполняемые файлы (*.exe)', 'Executable files (*.exe)'), extensions: ['exe'] }],
    });
    return result.canceled || !result.filePaths?.[0] ? null : result.filePaths[0];
  });
  handle('bridge:inspect', directory => {
    let activePatterns = null;
    try { activePatterns = launcherPatterns?.resolveForPatch?.().patterns || null; } catch { activePatterns = null; }
    return { ...patcher.inspect(directory, { tolerant: true, patterns: activePatterns }), running: antigravityRunning(directory) };
  });
  handle('bridge:prepare', (directory, options) => {
    const allowUntestedVersion = Boolean(options && typeof options === 'object' && options.allowUntestedVersion === true);
    const resolved = launcherPatterns ? launcherPatterns.resolveForPatch() : { patterns: null, patternSource: { mode: 'embedded' } };
    log('info', 'patch_prepare_requested', { directory: String(directory || ''), patternSource: resolved.patternSource?.mode || 'embedded' });
    currentPlan = patcher.prepare(directory, {
      ...(allowUntestedVersion ? { allowUntestedVersion: true } : {}),
      patterns: resolved.patterns,
      patternSource: resolved.patternSource,
    });
    log('info', 'patch_prepared', { version: currentPlan.version, bridgeVersion: currentPlan.bridgeVersion, patternSource: currentPlan.patternSource?.mode || 'embedded' });
    return currentPlan;
  });
  handle('bridge:apply', async options => {
    if (!currentPlan) throw new Error('Prepare the integration first.');
    const allowUntestedVersion = Boolean(options && typeof options === 'object' && options.allowUntestedVersion === true);
    const confirmCloseRunning = Boolean(options && typeof options === 'object' && options.confirmCloseRunning === true);
    const alreadyConfirmed = Boolean(options && typeof options === 'object' && options.confirmed === true);
    const shouldRestart = options && typeof options === 'object' && typeof options.autoRestart === 'boolean'
      ? options.autoRestart : autoCloseAndRestart;
    if (currentPlan.untestedVersion === true && !allowUntestedVersion) {
      throw new Error(`Antigravity App ${currentPlan.version || 'unknown'} is not a verified version. Explicit confirmation (allowUntestedVersion: true) is required before applying.`);
    }
    const targetDir = currentPlan.installDir || path.dirname(currentPlan.directory || '');
    const asarPath = targetDir ? path.join(path.resolve(targetDir), 'resources', 'app.asar') : '';
    const wasRunning = antigravityRunning(targetDir) || (asarPath ? !isAsarUnlocked(asarPath) : false);
    const closed = await ensureAntigravityClosed(targetDir, confirmCloseRunning || alreadyConfirmed || !wasRunning);
    if (!closed) return { canceled: true };
    if (!wasRunning && !alreadyConfirmed) {
      const untestedDetail = currentPlan.untestedVersion === true
        ? `\n\nCAUTION: Antigravity ${currentPlan.version} — ${locale(`непроверенная версия (проверены ${patcher.SUPPORTED_VERSIONS.join(' / ')}).`, `untested version (verified: ${patcher.SUPPORTED_VERSIONS.join(' / ')}).`)}`
        : '';
      if (!await confirm(locale('Установить подготовленное обновление?', 'Install the prepared integration?'),
        `Antigravity ${currentPlan.version}\n${currentPlan.installDir}` + untestedDetail, locale('Установить', 'Install'))) return { canceled: true };
    }
    let result;
    try {
      result = patcher.apply(currentPlan.directory, currentPlan.untestedVersion === true ? { allowUntestedVersion: true } : undefined);
    } catch (err) {
      if (err && err.lockFailure && wasRunning) {
        // Last-chance recovery: a helper respawned after our stop; close scoped processes and retry once.
        await stopAntigravity({ installDir: targetDir, asarPath }).catch(() => {});
        result = patcher.apply(currentPlan.directory, currentPlan.untestedVersion === true ? { allowUntestedVersion: true } : undefined);
      } else {
        throw err;
      }
    }
    let restarted = false;
    if (wasRunning && shouldRestart) {
      try {
        launchAntigravity(targetDir);
        restarted = true;
      } catch (err) {
        log('error', 'patch_auto_restart_failed', { error: String(err?.message || err) });
      }
    }
    log('info', 'patch_applied', { version: currentPlan.version, bridgeVersion: result.bridgeVersion, restarted });
    return { ...result, restarted };
  });
  handle('bridge:restore', async (directory, backupId, options) => {
    const confirmCloseRunning = Boolean(options && typeof options === 'object' && options.confirmCloseRunning === true);
    const alreadyConfirmed = Boolean(options && typeof options === 'object' && options.confirmed === true);
    const shouldRestart = options && typeof options === 'object' && typeof options.autoRestart === 'boolean'
      ? options.autoRestart : autoCloseAndRestart;
    const restoreAsar = directory ? path.join(path.resolve(directory), 'resources', 'app.asar') : '';
    const wasRunning = antigravityRunning(directory) || (restoreAsar ? !isAsarUnlocked(restoreAsar) : false);
    const closed = await ensureAntigravityClosed(directory, confirmCloseRunning || alreadyConfirmed || !wasRunning);
    if (!closed) return { canceled: true };
    if (!wasRunning && !alreadyConfirmed && !await confirm(locale('Вернуть оригинальное приложение?', 'Restore the original application?'),
      locale('Интеграция AGAVA будет удалена. Профили и беседы сохраняются.',
        'The AGAVA integration will be removed. Profiles and conversations are kept.'), locale('Восстановить', 'Restore'))) return { canceled: true };
    let result;
    try {
      result = patcher.restore(directory, typeof backupId === 'string' && backupId ? { backupId } : undefined);
    } catch (err) {
      if (err && err.lockFailure) {
        await stopAntigravity({ installDir: directory, asarPath: restoreAsar }).catch(() => {});
        result = patcher.restore(directory, typeof backupId === 'string' && backupId ? { backupId } : undefined);
      } else {
        throw err;
      }
    }
    let restarted = false;
    if (wasRunning && shouldRestart) {
      try {
        launchAntigravity(directory);
        restarted = true;
      } catch (err) {
        log('error', 'restore_auto_restart_failed', { error: String(err?.message || err) });
      }
    }
    log('info', 'patch_restored', { version: result.version, backupId: result.backupId, restarted });
    return { ...result, restarted };
  });
  handle('bridge:restart-antigravity', async directory => {
    const target = typeof directory === 'string' && directory.trim() ? directory.trim() : patcher.discoverInstall();
    log('info', 'restart_antigravity_requested', { directory: target });
    const result = await restartAntigravity(target);
    log('info', 'restart_antigravity_done', { executable: result.executable, killed: result.killed });
    return result;
  });
  handle('bridge:check-update', () => checkForUpdate(RUNTIME_VERSION));
  handle('bridge:open-external', async rawUrl => {
    const value = String(rawUrl || '');
    const allowed = /^https:\/\/(?:github\.com\/xroneyaa\/AGAVA|api\.github\.com\/repos\/xroneyaa\/AGAVA|antigravity\.google)\//i.test(value);
    if (!allowed) throw new Error('Only AGAVA and Antigravity documentation links can be opened.');
    await shell.openExternal(value);
    return true;
  });
  handle('bridge:open-folder', key => {
    const folder = key === 'logs' ? LOGS_DIR : key === 'config' || key === 'data' ? CONFIG_DIR : key === 'backups' ? BACKUPS_DIR
      : key === 'chat-stats' || key === 'chat-metrics' ? require('../core/data-dir.cjs').chatStatsDir()
      : key === 'runtime' ? runtimeDir() : key === 'dumps' ? dumpsDir() : null;
    if (!folder) throw new Error('Unknown application folder.');
    try { fs.mkdirSync(folder, { recursive: true, mode: 0o700 }); } catch { /* ignore */ }
    return shell.openPath(folder);
  });
  handle('bridge:clear-chat-metrics', () => {
    const dir = require('../core/data-dir.cjs').chatStatsDir();
    try {
      if (fs.existsSync(dir)) {
        for (const name of fs.readdirSync(dir)) {
          if (typeof name === 'string' && (name.endsWith('.json') || name.startsWith('.tmp-'))) {
            try { fs.unlinkSync(path.join(dir, name)); } catch { /* ignore */ }
          }
        }
      }
    } catch { /* best effort */ }
    return { cleared: true, count: 0, size: 0 };
  });
  handle('bridge:reset-proxy-settings', () => {
    const config = store.read();
    let changed = false;
    if (config.bypass && typeof config.bypass === 'object') {
      const b = config.bypass;
      if (b.proxyEnabled !== false || b.proxyUrl || b.injectChildProxyEnv === true || b.strictProxyNoFallback === true || b.proxyMode !== 'custom') {
        config.bypass = { proxyEnabled: false, proxyMode: 'custom', proxyUrl: '', injectChildProxyEnv: false, strictProxyNoFallback: false };
        changed = true;
      }
    }
    for (const profile of Array.isArray(config.profiles) ? config.profiles : []) {
      if (profile && profile.relay && typeof profile.relay === 'object') {
        if (profile.relay.proxyMode && profile.relay.proxyMode !== 'direct' || profile.relay.proxyUrl) {
          profile.relay = { ...profile.relay, proxyMode: 'direct', proxyUrl: '' };
          changed = true;
        }
      }
    }
    if (changed) atomicWrite(store.file, JSON.stringify(config, null, 2) + '\n');
    log('info', 'proxy_settings_reset', { changed });
    return { changed };
  });

  launcherPatterns = createLauncherPatternsService({
    agavaVersion: RUNTIME_VERSION,
    initialSource: patternSource,
    onSourceChange: next => savePreferences({ patternSource: next }),
    onProgress: snapshot => {
      if (window && !window.isDestroyed()) window.webContents.send('bridge:patterns-progress', snapshot);
    },
  });
  const noPatternArgs = (args, fn) => {
    if (args.length) throw new Error('This patterns action takes no options.');
    return fn();
  };
  handle('bridge:patterns-status', (...args) => noPatternArgs(args, () => launcherPatterns.status()));
  handle('bridge:patterns-set-source', (...args) => {
    if (args.length !== 1) throw new Error('Invalid pattern source arguments.');
    return launcherPatterns.setSource(args[0]);
  });
  handle('bridge:patterns-choose-file', (...args) => noPatternArgs(args, async () => {
    const result = await dialog.showOpenDialog(window, {
      title: locale('Выберите файл паттернов (JSON)', 'Select patterns JSON file'),
      properties: ['openFile'],
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    return result.canceled || !result.filePaths?.[0] ? null : result.filePaths[0];
  }));
  handle('bridge:patterns-dump', (...args) => {
    if (args.length > 1) throw new Error('Invalid patterns dump arguments.');
    return launcherPatterns.dump(args[0]);
  });
  handle('bridge:patterns-update', (...args) => noPatternArgs(args, () => launcherPatterns.update()));
  handle('bridge:patterns-reset', (...args) => noPatternArgs(args, () => launcherPatterns.reset()));

  await window.loadFile(path.join(__dirname, 'index.html'));
}).catch((error) => {
  log('error', 'launcher_start_failed', { error: String(error?.message || error) });
  dialog.showErrorBox('AGAVA', 'The launcher could not start. Your saved profiles and Antigravity installation were not changed.');
  app.quit();
});

app.on('window-all-closed', () => app.quit());
