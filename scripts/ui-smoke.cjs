'use strict';
// Native Electron smoke for AGAVA 2.1.0: thin service launcher + embedded settings window.
// Usage: node scripts/ui-smoke.cjs [--app-root <source directory or packaged app.asar>]
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const flag = name => { const at = process.argv.indexOf(name); return at < 0 ? undefined : process.argv[at + 1]; };

if (!process.versions.electron || !flag('--smoke-fixture')) {
  const appRoot = path.resolve(flag('--app-root') || root);
  fs.mkdirSync(path.join(root, '.stage'), { recursive: true });
  const fixture = fs.mkdtempSync(path.join(root, '.stage', 'native-ui-smoke-'));
  const home = path.join(fixture, 'home');
  const launch = path.join(fixture, 'launch');
  const appData = path.join(home, 'AppData', 'Roaming');
  const localData = path.join(home, 'AppData', 'Local');
  for (const directory of [launch, appData, localData]) fs.mkdirSync(directory, { recursive: true });
  const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  fs.writeFileSync(path.join(launch, 'package.json'), JSON.stringify({ name: 'agava-native-ui-smoke', version, main: 'bootstrap.cjs' }));
  fs.writeFileSync(path.join(launch, 'bootstrap.cjs'), `process.argv.push('--smoke-fixture', ${JSON.stringify(fixture)}, '--app-root', ${JSON.stringify(appRoot)}); require(${JSON.stringify(__filename)});\n`);
  const electron = process.versions.electron ? process.execPath : require('electron');
  const env = { ...process.env, USERPROFILE: home, HOME: home, APPDATA: appData, LOCALAPPDATA: localData, AGAVA_DATA_DIR: path.join(localData, 'AGAVA') };
  delete env.ELECTRON_RUN_AS_NODE; // Electron must launch as an app, even when the parent shell runs Electron in Node mode.
  const result = spawnSync(electron, [launch], { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000, maxBuffer: 4 * 1024 * 1024, windowsHide: false });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) console.error(result.error);
  console.log(`Electron child result: status=${result.status} signal=${result.signal || 'none'} error=${result.error ? result.error.message : 'none'}`);
  if (result.status !== 0) process.exitCode = result.status || 1;
  const report = path.join(fixture, 'result.json');
  console.log(`Native UI evidence: ${report}`);
  process.exit(result.status === 0 && fs.existsSync(report) && JSON.parse(fs.readFileSync(report, 'utf8')).ok ? 0 : 1);
} else {
  void nativeSmoke();
}

async function nativeSmoke() {
  const fixture = path.resolve(flag('--smoke-fixture'));
  const appRoot = path.resolve(flag('--app-root') || root);
  const home = path.join(fixture, 'home');
  const evidence = { ok: false, appRoot, fixture, screenshots: [], assertions: [], rendererErrors: [], limits: [
    'Synthetic fixture only; no provider request, install, restore, update download or external link is invoked.',
  ] };
  process.env.USERPROFILE = home;
  process.env.HOME = home;
  process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
  process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
  process.env.AGAVA_DATA_DIR = path.join(process.env.LOCALAPPDATA, 'AGAVA');
  const { app, BrowserWindow, dialog, globalShortcut } = require('electron');
  app.setPath('home', home);
  app.setPath('appData', process.env.APPDATA);
  try {
    assert.equal(path.resolve(os.homedir()), home, 'os.homedir must be the isolated fixture');
    assert.equal(path.dirname(fixture), path.join(root, '.stage'));
  } catch (error) {
    fs.writeFileSync(path.join(fixture, 'result.json'), JSON.stringify({ ok: false, appRoot, fixture, error: String(error.stack || error) }, null, 2));
    console.error(error.stack || error);
    app.exit(1);
    return;
  }
  const resultFile = path.join(fixture, 'result.json');
  const pass = label => { evidence.assertions.push(label); console.log('PASS ' + label); };
  let finished = false;
  const finish = (ok, error) => {
    if (finished) return;
    finished = true;
    clearTimeout(watchdog);
    evidence.ok = ok;
    if (error) { evidence.error = String(error.stack || error); console.error(evidence.error); }
    fs.writeFileSync(resultFile, JSON.stringify(evidence, null, 2) + '\n');
    console.log('Native UI smoke ' + (ok ? 'passed' : 'failed') + ': ' + resultFile);
    app.exit(ok ? 0 : 1);
  };
  const watchdog = setTimeout(() => finish(false, new Error('Native UI smoke exceeded the execution deadline.')), 105000);
  process.on('uncaughtException', error => finish(false, error));
  process.on('unhandledRejection', error => finish(false, error));
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const waitFor = async (check, timeout = 6000, label = 'condition') => {
    const started = Date.now();
    for (;;) {
      let value = false;
      try { value = await check(); } catch { value = false; }
      if (value) return value;
      if (Date.now() - started > timeout) throw new Error('Timed out waiting for ' + label);
      await delay(40);
    }
  };
  try {
    for (const [key, directory] of [['userData', path.join(fixture, 'electron-user-data')], ['sessionData', path.join(fixture, 'electron-session-data')]]) {
      fs.mkdirSync(directory, { recursive: true });
      app.setPath(key, directory);
      assert.equal(app.getPath(key), directory);
    }
    const { CONFIG_DIR, LOGS_DIR } = require(path.join(appRoot, 'src', 'core', 'config.cjs'));
    assert.equal(CONFIG_DIR, path.join(process.env.LOCALAPPDATA, 'AGAVA'));
    assert.equal(fs.existsSync(path.join(CONFIG_DIR, 'config.json')), false, 'No pre-existing fixture config');
    const { defaultLogger } = require(path.join(appRoot, 'src', 'core', 'logger.cjs'));
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });

    const { rewriteArchive } = require(path.join(appRoot, 'src', 'core', 'asar.cjs'));
    const fixtureInstall = path.join(fixture, 'Antigravity');
    const fixtureResources = path.join(fixtureInstall, 'resources');
    fs.mkdirSync(fixtureResources, { recursive: true });
    const baseAsar = path.join(fixture, 'base.asar');
    const header = { files: { 'package.json': {}, dist: { files: { 'languageServer.js': {}, 'lsDefaults.js': {}, 'utils.js': {}, 'keybindings.js': {}, 'menu.js': {} } } } };
    const headerJson = Buffer.from(JSON.stringify(header));
    const padded = Math.ceil((headerJson.length + 4) / 4) * 4;
    const pickle = Buffer.alloc(4 + padded);
    pickle.writeUInt32LE(padded, 0); pickle.writeUInt32LE(headerJson.length, 4); headerJson.copy(pickle, 8);
    const prefix = Buffer.alloc(8); prefix.writeUInt32LE(4, 0); prefix.writeUInt32LE(pickle.length, 4);
    let rawFs;
    try { rawFs = require('original-fs'); } catch { rawFs = fs; }
    rawFs.writeFileSync(baseAsar, Buffer.concat([prefix, pickle, Buffer.from('x')]));
    rewriteArchive(baseAsar, path.join(fixtureResources, 'app.asar'), {
      'package.json': JSON.stringify({ name: 'antigravity', version: '2.41.1' }),
      'dist/languageServer.js': 'async function startLanguageServer(port, csrf, options = {}) {}\nconst env = { ...process.env, ...loginShellEnv };\n',
      'dist/lsDefaults.js': "exports.LS_CLOUD_CODE_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';\nexports.LS_API_SERVER_URL = 'https://generativelanguage.googleapis.com';\n",
      'dist/utils.js': 'function getHubWebContents(win) { return win; }\n',
      'dist/keybindings.js': "hubContents?.on('before-input-event', handleBeforeInput);\n",
      'dist/menu.js': "const item = { accelerator: 'CmdOrCtrl+Shift+N' };\n",
    });

    // --- Thin launcher smoke ---
    const mainFile = path.join(appRoot, 'src', 'desktop', 'main.cjs');
    const mainSource = fs.readFileSync(mainFile, 'utf8');
    assert.match(mainSource, /event\.sender !== window\.webContents \|\| event\.senderFrame !== window\.webContents\.mainFrame/);
    assert.doesNotMatch(mainSource, /handle\('bridge:(save|delete|test-model|list-models|save-preset|google-system-prompt)/);
    const loaded = new Promise((resolve, reject) => {
      app.once('browser-window-created', (_event, window) => {
        const wc = window.webContents;
        wc.on('preload-error', (_event, preload, error) => { evidence.rendererErrors.push('preload ' + preload + ': ' + error.message); reject(error); });
        wc.on('console-message', details => { if (details.level === 'error') evidence.rendererErrors.push(details.message); });
        wc.once('did-fail-load', (_event, code, message) => reject(new Error('Load failed ' + code + ': ' + message)));
        wc.once('did-finish-load', () => resolve(window));
      });
    });
    require(mainFile);
    const window = await loaded;
    const wc = window.webContents;
    const preferences = wc.getLastWebPreferences();
    assert.equal(preferences.sandbox, true); assert.equal(preferences.contextIsolation, true); assert.equal(preferences.nodeIntegration, false);
    assert.equal(window.getSize()[0], 900); assert.equal(window.getSize()[1], 720);
    pass('Thin launcher starts a 900x720 sandboxed, context-isolated service window');
    const dom = (webContents, source) => webContents.executeJavaScript(`(async () => {
      const $ = selector => document.querySelector(selector);
      const $$ = selector => [...document.querySelectorAll(selector)];
      const check = (value, message) => { if (!value) throw new Error(message); };
      const input = (selector, value, type = 'input') => {
        const node = $(selector); check(node, 'Missing ' + selector);
        if (typeof value === 'boolean') node.checked = value; else node.value = value;
        node.dispatchEvent(new Event(type, { bubbles: true }));
      };
      const idle = () => new Promise(resolve => { const started = Date.now(); const tick = () => { if (!document.body.hasAttribute('aria-busy') || Date.now() - started > 4000) resolve(); else setTimeout(tick, 25); }; tick(); });
      ${source}
    })()`, true);
    const launcher = await dom(wc, `await idle();
      check(typeof window.bridge?.initial === 'function', 'Launcher preload bridge missing');
      check(typeof require === 'undefined' && typeof process === 'undefined', 'Node leaked to launcher renderer');
      check(document.documentElement.lang === 'ru', 'Russian must be default');
      check(document.title === 'AGAVA 2.1.0', 'Launcher title/version');
      check($('#app-version').textContent === 'v2.1.0', 'Launcher version label');
      check(!$('.hint-strip').textContent.match(/undefined/), 'Hint copy missing');
      check($('#prepare').disabled && $('#apply').disabled && $('#restore').disabled, 'Uninspected actions enabled');
      const brandIcon = $('.brand img');
      check(brandIcon && brandIcon.complete && brandIcon.naturalWidth > 0, 'Launcher brand icon failed to load');
      return await bridge.initial();`);
    assert.equal(launcher.version, '2.1.0');
    assert.equal(launcher.dataDirectory, path.join(process.env.LOCALAPPDATA, 'AGAVA'));
    assert.equal(launcher.logsDirectory, path.join(process.env.LOCALAPPDATA, 'AGAVA', 'logs'));
    pass('Launcher preload and authenticated IPC load the 2.1.0 thin service UI without Node exposure; brand icon renders (naturalWidth > 0)');
    try {
      const launcherShot = await wc.capturePage();
      if (launcherShot && !launcherShot.isEmpty()) {
        const launcherPng = path.join(fixture, 'launcher-ru.png');
        fs.writeFileSync(launcherPng, launcherShot.toPNG());
        evidence.screenshots.push(launcherPng);
      }
    } catch (error) { evidence.captureNotes = [String(error && error.message || error)]; }
    await dom(wc, `input('#language', 'en', 'change'); await idle();
      check(document.documentElement.lang === 'en', 'Launcher language switch');
      check($('.hint-strip strong').textContent.includes('inside Antigravity'), 'Launcher EN hint');
      check($('.hint-strip').textContent.includes('F8'), 'Launcher EN hint mentions F8 hotkey');
      input('#language', 'ru', 'change'); await idle();`);
    const outsider = new BrowserWindow({ show: false, webPreferences: { preload: path.join(appRoot, 'src', 'desktop', 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, partition: 'agava-outsider' } });
    await outsider.loadFile(path.join(appRoot, 'src', 'desktop', 'index.html'));
    const rejection = await outsider.webContents.executeJavaScript("bridge.initial().then(() => 'UNEXPECTED_ACCEPT', error => error.message)");
    assert.match(rejection, /Invalid application window/);
    outsider.destroy();
    pass('Foreign sandboxed window is rejected by the launcher sender/main-frame IPC guard');
    // Launcher compatibility tools must remain usable even when embedded UI is broken.
    const patternsModule = require(path.join(appRoot, 'src', 'core', 'patterns.cjs'));
    const patcher = require(path.join(appRoot, 'src', 'core', 'patcher.cjs'));
    const currentArchive = path.join(fixtureResources, 'app.asar');
    const currentBefore = patcher.sha256(currentArchive);
    const embeddedPatternsBefore = fs.readFileSync(patternsModule.embeddedPatternsFile(), 'utf8');
    const checkLauncherLayout = async (locale, label) => dom(wc, `
      input('#language', '${locale}', 'change'); await idle();
      const page = document.scrollingElement;
      check(page.scrollHeight <= innerHeight + 1, 'Launcher vertical overflow: ' + page.scrollHeight + '/' + innerHeight);
      check(page.scrollWidth <= innerWidth + 1, 'Launcher horizontal overflow');
      const box = $('#patterns-panel').getBoundingClientRect();
      check(box.width > 200 && box.right <= innerWidth && box.bottom <= innerHeight, 'Patterns panel outside viewport');
      check($('#patterns-title').textContent === '${label}', 'Patterns locale label');
      for (const id of ['patterns-dump','patterns-update','patterns-open','patterns-reset']) {
        const b = $('#' + id); check(b && b.offsetWidth >= 80 && b.offsetHeight >= 28, 'Missing/small ' + id);
        check(b.scrollWidth <= b.clientWidth + 1, 'Button text overflow ' + id);
      }
      return { width: innerWidth, height: innerHeight, scrollHeight: page.scrollHeight, locale: document.documentElement.lang };
    `);
    const initialPatterns = await dom(wc, `await idle();
      check(typeof bridge.patternsStatus === 'function' && typeof bridge.dumpPatterns === 'function' && typeof bridge.onPatternsProgress === 'function', 'Launcher patterns preload');
      const status = await bridge.patternsStatus();
      check(status.source === 'embedded' && status.schemaVersion === 1, 'Embedded launcher patterns status');
      check($('#patterns-meta').textContent.includes(status.version), 'Patterns status version missing');
      window.patternsSmokePhases = [];
      bridge.onPatternsProgress(value => window.patternsSmokePhases.push(value.phase));
      return status;`);
    assert.equal(initialPatterns.version, '2.1.0');
    await dom(wc, `input('#install-dir', ${JSON.stringify(fixtureInstall)});
      $('#patterns-dump').click();
      check($('#patterns-dump').disabled && $('#patterns-update').disabled && $('#patterns-reset').disabled, 'Dump actions must disable synchronously');
      check(!$('#patterns-progress').hidden, 'Missing async progress');`);
    await waitFor(async () => dom(wc, `return !$('#patterns-result').hidden && !document.body.hasAttribute('aria-busy');`), 12000, 'launcher current archive dump');
    const currentDump = await dom(wc, `const status = await bridge.patternsStatus();
      check(status.lastDump && status.lastDump.archiveSource === 'current', 'Current archive fallback not used');
      check(status.lastDump.summary.ok === 7 && status.lastDump.summary.missing === 0, 'Fixture scan counts');
      check($('#patterns-summary').textContent.includes('2.41.1'), 'Launcher dump version missing');
      check($('#patterns-report').textContent.includes('patterns-report-'), 'Launcher report path missing');
      check($('#patterns-draft').textContent.includes('patterns-draft-'), 'Launcher draft path missing');
      check(window.patternsSmokePhases.includes('scanning'), 'Worker progress event missing');
      return status.lastDump;`);
    assert.equal(fs.existsSync(currentDump.reportPath), true);
    assert.equal(fs.existsSync(currentDump.draftPath), true);
    pass('Launcher uses production guarded IPC/preload and asynchronous worker to dump the selected current archive, with progress and saved report/draft');
    // Build only a synthetic matching verified durable backup; do not apply a patch.
    const backupId = 'openai-bridge-backup-' + currentBefore.slice(0, 16);
    const mirror = path.join(CONFIG_DIR, 'backups', backupId);
    fs.mkdirSync(mirror, { recursive: true });
    rawFs.copyFileSync(currentArchive, path.join(mirror, 'app.asar'));
    fs.writeFileSync(path.join(mirror, 'receipt.json'), JSON.stringify({ version: '2.41.1', installDir: fixtureInstall,
      sourceSha256: currentBefore, installedSha256: currentBefore, preparedAt: new Date().toISOString() }));
    const cachedDocument = patternsModule.loadEmbeddedPatterns();
    patternsModule.writeCachedPatterns({ ...cachedDocument, version: '2.1.98' }, { directory: CONFIG_DIR, fetchedAt: '2026-12-20T00:00:00.000Z' });
    const cacheStatus = await dom(wc, `return await bridge.patternsStatus();`);
    assert.equal(cacheStatus.source, 'cache'); assert.equal(cacheStatus.version, '2.1.98');
    await dom(wc, `$('#patterns-reset').click();`);
    await waitFor(async () => dom(wc, `const status = await bridge.patternsStatus(); return !status.busy && status.source === 'embedded';`), 6000, 'launcher reset embedded');
    await dom(wc, `$('#patterns-dump').click();`);
    await waitFor(async () => dom(wc, `const status = await bridge.patternsStatus(); return !status.busy && status.lastDump?.archiveSource === 'backup';`), 12000, 'launcher verified backup dump');
    const backupDump = await dom(wc, `return (await bridge.patternsStatus()).lastDump;`);
    assert.equal(backupDump.archivePath, path.join(mirror, 'app.asar'));
    assert.equal(patcher.sha256(currentArchive), currentBefore);
    assert.equal(fs.readFileSync(patternsModule.embeddedPatternsFile(), 'utf8'), embeddedPatternsBefore);
    pass('Launcher reads a checksum-verified matching clean backup first, resets cached patterns, and never mutates app.asar or working patterns.json');
    evidence.launcherLayouts = [await checkLauncherLayout('ru', 'Паттерны и дамп'), await checkLauncherLayout('en', 'Patterns & Dump')];
    for (const lang of ['ru', 'en']) {
      await dom(wc, `input('#language', '${lang}', 'change'); await idle();`);
      const shot = await wc.capturePage();
      if (shot && !shot.isEmpty()) { const target = path.join(fixture, 'launcher-patterns-' + lang + '.png'); fs.writeFileSync(target, shot.toPNG()); evidence.screenshots.push(target); }
    }
    await dom(wc, `input('#language', 'ru', 'change'); await idle();`);
    pass('Graphite launcher with completed dump fits 900x720 without page scrolling or clipped action labels in RU and EN');

    // --- Embedded settings UI smoke (real embedded.cjs + preload + production UI assets) ---
    const embedded = require(path.join(appRoot, 'src', 'core', 'embedded.cjs'));
    const configStore = embedded.configStore();
    configStore.saveDebugLogging(false);
    configStore.saveBypass({ proxyEnabled: false, proxyMode: 'custom', proxyUrl: '', injectChildProxyEnv: false, strictProxyNoFallback: false });
    // Icon assets packaged inside the app (source or app.asar).
    for (const asset of ['assets/icon.ico', 'assets/icon.png', 'assets/icon-256.png', 'assets/icon-64.png', 'assets/icon-32.png']) {
      const iconFile = path.join(appRoot, 'src', 'core', 'ui', asset);
      assert.equal(fs.existsSync(iconFile), true, 'Missing packaged icon ' + asset);
      assert.ok(fs.statSync(iconFile).size > 100, 'Empty packaged icon ' + asset);
    }
    const ico = fs.readFileSync(path.join(appRoot, 'src', 'core', 'ui', 'assets', 'icon.ico'));
    let has256 = false;
    for (let i = 0; i < ico.readUInt16LE(4); i++) {
      const off = 6 + i * 16;
      if ((ico[off] === 0 ? 256 : ico[off]) === 256 && (ico[off + 1] === 0 ? 256 : ico[off + 1]) === 256) has256 = true;
    }
    assert.equal(has256, true, 'icon.ico must contain a 256x256 entry');
    assert.equal(embedded.resolveIconPath(), path.join(appRoot, 'src', 'core', 'ui', 'assets', 'icon.ico'));
    pass('Packaged icon.ico (with 256x256) and PNG variants exist and resolve for BrowserWindow.icon');
    // Create the embedded BrowserWindow via the production module (no Electron mocks).
    // Destroy the launcher window first so the embedded window is not auto-closed
    // as a child of its temporary host. Suppress the launcher's window-all-closed
    // quit handler while swapping the fixture windows.
    const windowAllClosed = app.listeners('window-all-closed');
    app.removeAllListeners('window-all-closed');
    window.destroy();
    const embeddedWindow = embedded.getEmbeddedWindow();
    assert.ok(embeddedWindow && !embeddedWindow.isDestroyed());
    await new Promise(resolve => {
      if (!embeddedWindow.webContents.isLoading()) return resolve();
      embeddedWindow.webContents.once('did-finish-load', resolve);
      setTimeout(resolve, 5000);
    });
    const ewc = embeddedWindow.webContents;
    const embeddedPrefs = ewc.getLastWebPreferences();
    assert.equal(embeddedPrefs.sandbox, true); assert.equal(embeddedPrefs.contextIsolation, true); assert.equal(embeddedPrefs.nodeIntegration, false);
    const initial = await dom(ewc, `await idle();
      check(typeof window.bridge?.initial === 'function', 'Embedded preload bridge missing');
      check(typeof require === 'undefined' && typeof process === 'undefined', 'Node leaked to embedded renderer');
      check($$('.nav').length === 5, 'Expected 5 embedded tabs including model checks');
      check(!$('#providers-page').hidden, 'Providers tab hidden by default');
      const closeButton = $('#window-close');
      check(closeButton && closeButton.getAttribute('aria-label') === 'Закрыть', 'Window close control missing');
      const brandIcon = $('.brand-icon');
      check(brandIcon && brandIcon.getAttribute('src') === 'assets/icon-64.png', 'Brand icon src');
      check(brandIcon.complete && brandIcon.naturalWidth > 0, 'Brand icon failed to load');
      return await bridge.initial();`);
    assert.equal(initial.embedded, true);
    const packageVersion = require('../package.json').version;
    assert.equal(initial.version, packageVersion);
    assert.equal(initial.runtimeVersion, packageVersion);
    assert.equal(initial.hotkey.hotkey, 'F8');
    pass('Embedded AGAVA window loads 5 tabs through sandboxed preload; close control and brand icon render (naturalWidth > 0)');
    await ewc.executeJavaScript('window.confirm = () => true; 0');
    await dom(ewc, `$('[data-page="system-prompt"]').click(); await idle();
      check(!$('#system-prompt-page').hidden, 'System prompt page not visible');
      check($('#global-prompt-preset').options.length >= 8, '8 presets expected');
      check($('#google-prompt-default-preset').options.length >= 7, 'Google default presets expected');
      check(!$('#add-google-rule') && !$('#google-model-rules'), 'Per-model prompt rules section removed');
      check($('#global-prompt-text').value.trim().length > 0, 'Global default preset text populated on initial load');
      input('#google-prompt-enabled', true, 'change');
      input('#google-prompt-default-preset', 'minimal', 'change');
      $('#save-google-prompt').click(); await idle();
      input('#global-prompt-enabled', true, 'change');
      input('#global-prompt-mode', 'replace', 'change');
      input('#global-prompt-preset', 'minimal', 'change');
      check($('#global-prompt-text').value.trim().length > 0 && $('#global-prompt-text').value !== 'Global raw smoke prompt', 'Global default fills built-in preset text on change');
      const minimalText = $('#global-prompt-text').value;
      input('#global-prompt-preset', 'uncensored', 'change');
      check($('#global-prompt-text').value.trim().length > 0 && $('#global-prompt-text').value !== minimalText, 'Global default updates preset text when switching presets');
      input('#global-prompt-preset', 'custom', 'change');
      check(!$('#global-prompt-preserve-row').hidden && !$('#global-prompt-preserve').disabled, 'Global preserve base checkbox visible for Replace + Custom');
      input('#global-prompt-preserve', false, 'change');
      input('#global-prompt-text', 'Global raw smoke prompt');
      $('#save-global-prompt').click(); await idle();
      check($('#global-prompt-preserve').checked === false, 'Global preserve base persisted false');
      input('#global-prompt-mode', 'append', 'change');
      check($('#global-prompt-preserve-row').hidden && $('#global-prompt-preserve').disabled, 'Global preserve base hidden for Append');
      input('#global-prompt-preset', 'architect', 'change');
      input('#global-prompt-text', 'Global smoke prompt');
      $('#save-global-prompt').click(); await idle();
      $('[data-page="status"]').click(); await idle();
      check(!$('#status-page').hidden, 'Status page not visible');
      check($('#status-runtime-version').textContent === ${JSON.stringify(packageVersion)}, 'Runtime version label');
      check($('#status-debug-warning').hidden, 'Debug warning shown while off');
      check($('#hotkey-select').value === 'F8', 'Default hotkey selector value');
      input('#status-debug-toggle', true, 'change'); await idle();
      check(!$('#status-debug-warning').hidden, 'Debug warning not shown when enabled');
      input('#status-debug-toggle', false, 'change'); await idle();
      check($('#status-debug-warning').hidden, 'Debug warning did not hide');`);
    const savedPrompt = configStore.readSystemPrompt();
    assert.equal(savedPrompt.enabled, true, JSON.stringify(savedPrompt));
    assert.equal(savedPrompt.mode, 'append');
    assert.equal(savedPrompt.preset, 'architect');
    assert.equal(savedPrompt.text, 'Global smoke prompt');
    assert.equal(savedPrompt.googleEnabled, true);
    assert.equal(savedPrompt.googlePreset, 'minimal');
    assert.equal(configStore.readDebugLogging(), false);
    pass('System prompt tab saves Google default, global prompt and rules; Status tab shows runtime version and hotkey F8, and toggles Full Debug Logging live');
    // Hotkey preference is configurable and persists; restore F8 afterwards.
    await dom(ewc, `input('#hotkey-select', 'F6', 'change'); await idle();
      check($('#hotkey-select').value === 'F6', 'Hotkey F6 not applied');
      input('#hotkey-select', 'off', 'change'); await idle();
      check($('#hotkey-select').value === 'off', 'Button-only mode not applied');
      input('#hotkey-select', 'F8', 'change'); await idle();
      check($('#hotkey-select').value === 'F8', 'Hotkey F8 not restored');`);
    const prefsFile = path.join(CONFIG_DIR, 'runtime-ui-preferences.json');
    assert.equal(JSON.parse(fs.readFileSync(prefsFile, 'utf8')).hotkey, 'F8');
    assert.equal(embedded.hotkeyStatusPayload().hotkey, 'F8');
    pass('Hotkey selector switches F8 → F6 → button-only → F8 and persists in runtime-ui-preferences.json');
    // Debug log on writes debug file, then off suppresses it.
    await dom(ewc, `input('#status-debug-toggle', true, 'change'); await idle();`);
    assert.equal(configStore.readDebugLogging(), true);
    defaultLogger().write({ module: 'smoke', event: 'smoke_debug', body: { hello: 'world' } }, [], { debug: true });
    const debugFiles = fs.readdirSync(LOGS_DIR).filter(name => /^debug-traffic-/.test(name));
    assert.ok(debugFiles.length >= 1, 'Debug traffic log missing');
    await dom(ewc, `$('#clear-logs').click(); await idle();`);
    await dom(ewc, `input('#status-debug-toggle', false, 'change'); await idle();`);
    assert.equal(configStore.readDebugLogging(), false);
    const afterClear = fs.readdirSync(LOGS_DIR).filter(name => /^debug-traffic-/.test(name));
    assert.equal(afterClear.length, 0, 'Debug traffic files remained: ' + afterClear.join(','));
    pass('Full Debug Logging writes debug-traffic JSONL immediately and Clear logs removes it');
    await dom(ewc, `$('[data-page="bypass"]').click(); await idle();
      check(!$('#bypass-page').hidden, 'Bypass page not visible');
      input('#bypass-proxy-mode', 'custom', 'change'); await new Promise(r => setTimeout(r, 250));
      input('#bypass-proxy-url', 'http://127.0.0.1:7890', 'change'); await new Promise(r => setTimeout(r, 250));
      document.querySelector('#bypass-inject-env').checked = true;
      document.querySelector('#bypass-strict').checked = true;
      input('#bypass-proxy-enabled', true, 'change'); await new Promise(r => setTimeout(r, 300));
      check($('#bypass-route').textContent.includes('127.0.0.1:7890'), 'Active route not rendered: ' + $('#bypass-route').textContent + ' | notice=' + $('#notice').textContent + ' | url=' + $('#bypass-proxy-url').value + ' | checked=' + $('#bypass-proxy-enabled').checked);`);
    const bypass = configStore.readBypass();
    assert.equal(bypass.proxyEnabled, true);
    assert.equal(bypass.proxyUrl, 'http://127.0.0.1:7890');
    assert.equal(bypass.injectChildProxyEnv, true);
    assert.equal(bypass.strictProxyNoFallback, true);
    pass('Embedded Bypass tab saves dedicated proxy settings and shows active route');
    try {
      const embShot = await ewc.capturePage();
      if (embShot && !embShot.isEmpty()) {
        const embPng = path.join(fixture, 'embedded-bypass-en.png');
        fs.writeFileSync(embPng, embShot.toPNG());
        evidence.screenshots.push(embPng);
      }
    } catch (error) { (evidence.captureNotes ||= []).push(String(error && error.message || error)); }
    await dom(ewc, `$('[data-page="providers"]').click(); input('#language', 'en', 'change'); await idle();
      $('#add-profile').click();
      input('#provider-name', 'Synthetic Example Provider'); input('#base-url', 'https://example.invalid/v1');
      input('.model-id', 'example/manual-model'); input('.model-label', 'Synthetic manual model'); input('#api-key', 'SMOKE-SYNTHETIC-ONLY');
      input('#relay-proxy-mode', 'custom', 'change'); input('#relay-proxy-url', 'socks5://user:pass@proxy.example:1080');
      $('#profile-form').requestSubmit(); await idle();
      check(!$('#profile-dialog').open, 'Profile save failed: ' + $('#form-error').textContent);
      check($$('.profile-card').length === 1, 'Saved profile not listed');`);
    const saved = configStore.list()[0];
    assert.equal(saved.relay.proxyUrl, 'socks5://***@proxy.example:1080');
    // Compact provider cards: no bulk model panel, no expanded model rows, only toggle + icon actions + model counter.
    await dom(ewc, `$('[data-page="providers"]').click(); await idle();
      check($$('.profile-card').length === 1, 'Compact provider card missing');
      check($('.card-title h2').textContent === 'Synthetic Example Provider', 'Provider name missing');
      check($('.model-count').textContent === '1/1 models active', 'Model counter mismatch: ' + $('.model-count').textContent);
      check($('.provider-toggle-input').checked === true, 'Provider toggle not checked');
      check(!!$('.edit-provider[aria-label]') && !!$('.edit-provider[title]') && !!$('.edit-provider svg'), 'Edit icon missing');
      check(!!$('.duplicate-provider[aria-label]') && !!$('.duplicate-provider svg'), 'Duplicate icon missing');
      check(!!$('.delete-provider[aria-label]') && !!$('.delete-provider svg'), 'Delete icon missing');
      check(!$('.model-toolbar') && !$('.model-row') && !$('.badges') && !$('#model-filter'), 'Removed bulk/model markup still present');`);
    pass('Embedded Providers tab renders minimalist cards with model counter, toggle and inline SVG icon actions');
    // Compact card toggle persists without touching other profile fields.
    await dom(ewc, `$('.provider-toggle-input').click(); await idle();
      check($('.provider-toggle-input').checked === false, 'Provider toggle did not persist off state');`);
    assert.equal(configStore.list()[0].enabled, false);
    const rawConfig = fs.readFileSync(path.join(CONFIG_DIR, 'config.json'), 'utf8');
    assert.match(rawConfig, /socks5:\/\/user:pass@proxy\.example:1080/);
    assert.doesNotMatch(rawConfig, /SMOKE-SYNTHETIC-ONLY/);
    pass('Embedded Providers tab saves a profile with masked socks5 proxy credentials preserved in real config');
    // --- Sidebar button + trigger cycle with a synthetic local hub page and fixture Antigravity app.asar ---
    const http = require('node:http');
    const hubHtml = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src 'none'; connect-src 'self'; object-src 'none'; base-uri 'none'"><title>Hub fixture</title></head>
      <body style="margin:0;background:#111;color:#eee;font:12px sans-serif">
      <div role="navigation" aria-label="Sidebar" class="h-full w-full flex flex-col pb-2 bg-sidebar" style="position:fixed;left:0;top:0;width:260px;height:800px;display:flex;flex-direction:column;background:#181818">
        <div style="flex:1;padding:8px">Hub content</div>
        <div class="mx-2 h-px shrink-0" style="height:1px;background:#333"></div>
        <div class="flex flex-col gap-px pt-2 px-2" style="display:flex;flex-direction:column;gap:1px;padding:8px">
          <button data-testid="settings-button" aria-label="Settings" style="height:28px;display:flex;align-items:center;gap:6px;padding:0 8px;background:transparent;border:0;color:#ddd;text-align:left"><span style="width:16px;height:16px;display:inline-block"></span><span>Settings</span></button>
        </div>
      </div></body></html>`;
    const triggerToken = embedded.createLoopbackTriggerToken();
    const triggerPath = '/agava-ui/' + triggerToken;
    const triggerHits = [];
    const hubServer = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === triggerPath) {
        const chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          const [clickId, geometry] = (body.includes(':') ? body.slice(body.indexOf(':') + 1) : '').split('|',2);
          let rect; try { rect = JSON.parse(geometry); } catch {}
          triggerHits.push(clickId);
          if (req.headers['x-agava-trigger'] === triggerToken) embedded.toggleEmbeddedWindow({ source: 'button', clickId, rect });
          res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end('{"ok":true}');
        });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(hubHtml);
    });
    await new Promise(resolve => hubServer.listen(0, '127.0.0.1', resolve));
    const hubPort = hubServer.address().port;
    const hostWindow = new BrowserWindow({ width: 1280, height: 800, show: true, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, partition: 'agava-hub-fixture' } });
    const hostErrors = [];
    hostWindow.webContents.on('console-message', details => { if (details.level === 'error') hostErrors.push(details.message); });
    await hostWindow.loadURL(`http://127.0.0.1:${hubPort}/`);
    embedded.attachHost({
      installDir: fixtureInstall,
      triggerUrl: `http://127.0.0.1:${hubPort}${triggerPath}`,
      triggerToken,
    });
    const isolated = code => hostWindow.webContents.executeJavaScriptInIsolatedWorld(embedded.PILL_WORLD_ID, [{ code }]);
    await waitFor(async () => isolated(`(() => { const h = document.getElementById('agava-shadow-host'); return !!(h && h.dataset.placement); })()`), 8000, 'pill injection');
    const pillProbe = () => isolated(`(() => {
      const h = document.getElementById('agava-shadow-host');
      if (!h?.shadowRoot) return null;
      const svg = h.shadowRoot.querySelector('.agava-icon');
      const btn = h.shadowRoot.querySelector('.agava-pill');
      const dot = h.shadowRoot.querySelector('.agava-dot');
      if (!svg || !btn || !dot) return null;
      const r = svg.getBoundingClientRect(), b = btn.getBoundingClientRect(), d = dot.getBoundingClientRect();
      const style = getComputedStyle(svg), dotStyle = getComputedStyle(dot);
      const contained = r.left >= b.left && r.right <= b.right && d.left >= b.left && d.right <= b.right;
      return { placement: h.dataset.placement, parentClass: h.parentElement?.className || '', title: btn.title,
        namespace: svg.namespaceURI, tag: svg.tagName.toLowerCase(), width: r.width, height: r.height, pathLength: svg.querySelector('path')?.getAttribute('d')?.length || 0,
        buttonWidth: b.width, buttonHeight: b.height, dotWidth: d.width, dotHeight: d.height, dotColor: dotStyle.backgroundColor,
        color: style.color, display: style.display, visibility: style.visibility, contained, images: h.shadowRoot.querySelectorAll('img').length,
        compact: btn.classList.contains('agava-compact'), rowPadding: document.querySelector('[data-testid="settings-button"]').style.paddingRight };
    })()`);
    const pillInfo = await waitFor(async () => { const info = await pillProbe(); return info?.width > 0 ? info : false; }, 6000, 'inline SVG leaf');
    const assertLeaf = info => {
      assert.equal(info.tag, 'svg'); assert.equal(info.namespace, 'http://www.w3.org/2000/svg');
      assert.equal(info.width, 16); assert.equal(info.height, 16); assert.ok(info.pathLength > 100);
      assert.ok(info.buttonWidth >= 28 && info.buttonHeight >= 28); assert.ok(info.dotWidth >= 6 && info.dotHeight >= 6);
      assert.equal(info.contained, true, 'leaf + dot cannot be clipped'); assert.equal(info.images, 0);
      assert.equal(info.display, 'block'); assert.equal(info.visibility, 'visible');
      assert.notEqual(info.color, 'rgba(0, 0, 0, 0)'); assert.equal(info.title, 'AGAVA (F8)');
    };
    assertLeaf(pillInfo);
    assert.equal(pillInfo.placement, 'sidebar-row');
    assert.match(pillInfo.parentClass, /flex flex-col gap-px pt-2 px-2/);
    assert.ok(pillInfo.rowPadding.endsWith('px'));
    evidence.pill = pillInfo;
    await isolated(`(() => { const root = document.querySelector('[aria-label="Sidebar"]'); root.style.width = '120px'; const h = document.getElementById('agava-shadow-host'); h._agavaRefresh({}); window.dispatchEvent(new Event('resize')); })()`);
    const narrowPill = await waitFor(async () => { const info = await pillProbe(); return info?.compact ? info : false; }, 6000, 'compact narrow sidebar');
    assertLeaf(narrowPill); evidence.narrowPill = narrowPill;
    await isolated(`(() => { const root = document.querySelector('[aria-label="Sidebar"]'); root.style.width = '260px'; const h = document.getElementById('agava-shadow-host'); h._agavaRefresh({}); window.dispatchEvent(new Event('resize')); return true; })()`);
    pass('Inline SVG AGAVA leaf and status dot remain visible and unclipped at 16x16 in normal/narrow Settings footer under strict img-src none CSP; no raster images');
    const clickPill = () => isolated(`(() => { const h = document.getElementById('agava-shadow-host'); const btn = h.shadowRoot.querySelector('.agava-pill'); btn.click(); return true; })()`);
    // Cycle: open via button -> click in IDE -> close via button -> open via button -> drag -> close via X.
    assert.equal(embedded.isVisible(), false);
    await clickPill();
    await waitFor(() => embedded.isVisible(), 4000, 'open via button');
    await delay(200);
    assert.equal(embedded.isVisible(), true);
    pass('Cycle 1/6: AGAVA window opens via the sidebar button (console + loopback trigger channels)');
    hostWindow.focus();
    await delay(250);
    evidence.focusAfterIdeClick = { hostFocused: hostWindow.isFocused(), agavaFocused: embeddedWindow.isFocused() };
    await clickPill();
    await waitFor(() => !embedded.isVisible(), 4000, 'close via button after IDE click');
    pass('Cycle 2/6: clicking in the IDE (focus loss) then clicking the sidebar button closes the visible window');
    await delay(220);
    await clickPill();
    await waitFor(() => embedded.isVisible(), 4000, 'reopen via button');
    await delay(200);
    assert.equal(embedded.isVisible(), true);
    pass('Cycle 3/6: second button click reopens the AGAVA window');
    embeddedWindow.setBounds({ x: 260, y: 190, width: 960, height: 680 });
    embeddedWindow.emit('moved');
    await delay(150);
    const movedPrefs = JSON.parse(fs.readFileSync(prefsFile, 'utf8'));
    assert.deepEqual(movedPrefs.windowBounds, { x: 260, y: 190, width: 960, height: 680 });
    pass('Cycle 4/6: dragging/moving the AGAVA window persists windowBounds in runtime-ui-preferences.json');
    await dom(ewc, `$('#window-close').click(); await new Promise(r => setTimeout(r, 150));`);
    await waitFor(() => !embedded.isVisible(), 4000, 'close via titlebar X');
    pass('Cycle 5/6: titlebar close button (X) hides the AGAVA window');
    await delay(220);
    await clickPill();
    await waitFor(() => embedded.isVisible(), 4000, 'reopen for patterns dump');
    await delay(150);
    // Patterns are launcher-only; embedded UI has no pattern dumper controls.
    const workingPatterns = fs.readFileSync(path.join(appRoot, 'src', 'core', 'patterns.json'), 'utf8');
    await dom(ewc, `$('[data-page="status"]').click(); await idle();
      check(!$('#patterns-dump') && !$('#patterns-update') && !$('#patterns-reset'), 'Embedded UI must not expose pattern dumper controls');`);
    assert.equal(fs.readFileSync(path.join(appRoot, 'src', 'core', 'patterns.json'), 'utf8'), workingPatterns);
    pass('Embedded UI exposes no pattern dumper controls and leaves working patterns.json untouched');
    assert.equal(hostErrors.length, 0, 'Hub fixture console errors: ' + hostErrors.join('\n'));
    evidence.triggerHits = triggerHits.length;
    assert.ok(triggerHits.length >= 1, 'Loopback trigger channel was not hit');
    // Cycle 6/6: close via titlebar X at the end.
    await dom(ewc, `$('#window-close').click(); await new Promise(r => setTimeout(r, 150));`);
    await waitFor(() => !embedded.isVisible(), 4000, 'final close via X');
    pass('Cycle 6/6: AGAVA window closes via titlebar X; hub fixture rendered with no CSP/console errors');
    // Same-process windows must not be mistaken for another application.
    hostWindow.focus();
    app.emit('browser-window-focus', {}, hostWindow);
    await waitFor(() => globalShortcut.isRegistered('F8'), 3000, 'F8 on host focus');
    embedded.showEmbeddedWindow();
    await waitFor(() => embeddedWindow.isFocused(), 3000, 'embedded focus');
    hostWindow.focus();
    await waitFor(() => hostWindow.isFocused(), 3000, 'host focus transfer');
    assert.equal(globalShortcut.isRegistered('F8'), true);
    embedded.toggleEmbeddedWindow({ source: 'hotkey' });
    assert.equal(embedded.isVisible(), false, 'F8 hides visible attached window while IDE focused');
    embedded.toggleEmbeddedWindow({ source: 'hotkey' }); assert.equal(embedded.isVisible(), true);
    embedded.toggleEmbeddedWindow({ source: 'hotkey' }); assert.equal(embedded.isVisible(), false, 'rapid open-close has no cooldown');
    const other = new BrowserWindow({ width: 320, height: 200, show: true, title: 'Same-process focus probe' });
    other.focus();
    await waitFor(() => other.isFocused(), 3000, 'same-process focus probe');
    await delay(180);
    assert.equal(globalShortcut.isRegistered('F8'), true, 'all process windows retain the registration');
    other.hide();
    hostWindow.hide();
    embeddedWindow.hide();
    await delay(220);
    assert.equal(globalShortcut.isRegistered('F8'), false, 'deferred process-blur release');
    hostWindow.show();
    hostWindow.focus();
    await waitFor(() => hostWindow.isFocused(), 3000, 'host refocus');
    await waitFor(() => globalShortcut.isRegistered('F8'), 3000, 'F8 focus registration');
    globalShortcut.unregister('F8');
    app.emit('browser-window-focus', {}, hostWindow);
    assert.equal(globalShortcut.isRegistered('F8'), true, 'focus repairs actual lost registration');
    embedded.setHotkeyPreference('off'); assert.equal(globalShortcut.isRegistered('F8'), false);
    app.emit('browser-window-focus', {}, hostWindow); assert.equal(globalShortcut.isRegistered('F8'), false);
    embedded.setHotkeyPreference('F8'); hostWindow.focus();
    await waitFor(() => globalShortcut.isRegistered('F8'), 3000, 'F8 re-enabled');
    other.destroy();
    pass('F8 survives host/AGAVA/other process-window focus transfers, releases after true process blur, repairs lost registration, and toggles attached window immediately');
    embedded.detachHost();
    embeddedWindow.destroy();
    hostWindow.show(); hostWindow.focus();
    embedded.attachHost({ installDir: fixtureInstall, triggerUrl: 'http://127.0.0.1:' + hubPort + triggerPath, triggerToken });
    const childWindow = embedded.getEmbeddedWindow({ parent: hostWindow });
    assert.equal(childWindow.overlay,true,'Real WebContentsView must be available in Electron 45');
    const childContents = childWindow.webContents;
    childContents.on('console-message', details => {
      if (details?.level === 'error') evidence.rendererErrors.push('overlay: ' + details.message);
    });
    childContents.on('preload-error', (_event, preload, error) => evidence.rendererErrors.push('overlay preload ' + preload + ': ' + error.message));
    await waitFor(() => dom(childContents, `return document.readyState === 'complete' && typeof window.bridge?.onOverlayState === 'function';`),6000,'overlay renderer load');
    await hostWindow.webContents.executeJavaScript("document.documentElement.style.setProperty('--vscode-editor-background','#1f1f1f'); document.documentElement.style.setProperty('--vscode-foreground','#cccccc'); true");
    const triggerGeometry = await isolated(`(() => { const r = document.getElementById('agava-shadow-host').shadowRoot.querySelector('.agava-pill').getBoundingClientRect(); return { x:r.left,y:r.top,width:r.width,height:r.height }; })()`);
    await clickPill();
    await waitFor(() => embedded.isVisible(),4000,'real overlay open');
    await waitFor(async () => dom(childContents,`return $('#overlay-shell').classList.contains('is-open');`),6000,'overlay open animation');
    await delay(240);
    const childState = childWindow.getOverlayState();
    assert.ok(Math.abs(childState.rect.x-triggerGeometry.x)<1); assert.ok(Math.abs(childState.rect.y-triggerGeometry.y)<1);
    const overlayLayout = await dom(childContents,`await idle();
      const shell=$('#overlay-shell'), box=shell.getBoundingClientRect();
      check(shell.contains($('.sidebar')) && shell.contains($('main')),'All settings content must be inside window-shell');
      check(getComputedStyle(document.body).backgroundColor==='rgba(0, 0, 0, 0)','Overlay body must be transparent');
      check(Number(getComputedStyle(shell).opacity)===1,'Theme event must not cancel opening animation');
      check(getComputedStyle(document.documentElement).getPropertyValue('--background').trim()==='#1f1f1f','Live IDE dark background');
      check(getComputedStyle($('.nav')).height==='30px','Native compact nav height');
      $('[data-page="diagnostics"]').click();check(!$('#diagnostics-page').hidden,'Sidebar model checks open');
      $('[data-page="system-prompt"]').click(); check(!$('#system-prompt-page').hidden,'System prompt page opens without Google model dumper controls');
      return { x:box.x,y:box.y,width:box.width,height:box.height, navHeight:getComputedStyle($('.nav')).height, origin:getComputedStyle(shell).transformOrigin };
    `);
    evidence.overlay = overlayLayout;
    const firstOverlayView=embedded.buildRuntimeContext().overlayView;
    assert.equal(hostWindow.contentView.children.includes(firstOverlayView),true);
    hostWindow.setSize(1120,760); await delay(80);
    assert.equal(firstOverlayView.getBounds().width,hostWindow.getContentBounds().width);
    await hostWindow.webContents.executeJavaScript("document.documentElement.style.setProperty('--vscode-editor-background','#ffffff'); document.documentElement.style.setProperty('--vscode-foreground','#202020'); document.querySelector('[aria-label=Sidebar]').style.backgroundColor='#f4f4f4'; true");
    await waitFor(async () => dom(childContents,`return getComputedStyle(document.documentElement).getPropertyValue('--background').trim()==='#ffffff' && getComputedStyle(document.documentElement).colorScheme==='light';`),4000,'live light IDE theme');
    const dragPoint=await dom(childContents,`const r=$('.sidebar .brand-icon').getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)};`);
    childContents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...dragPoint});
    childContents.sendInputEvent({type:'mouseMove',x:5000,y:5000,movementX:5000-dragPoint.x,movementY:5000-dragPoint.y});
    childContents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,x:5000,y:5000});await delay(80);
    await dom(childContents,`const r=$('#overlay-shell').getBoundingClientRect();check(r.left>=-.5 && r.top>=-.5 && r.right<=innerWidth+.5 && r.bottom<=innerHeight+.5,'JS drag clamps shell inside IDE');`);
    embedded.hideEmbeddedWindow();assert.equal(childWindow.isVisible(),false);assert.ok(hostWindow.contentView.children.includes(firstOverlayView),'Detach must be deferred');
    embedded.toggleEmbeddedWindow({source:'hotkey'});assert.equal(childWindow.isVisible(),true);await delay(200);assert.ok(hostWindow.contentView.children.includes(firstOverlayView),'Fast toggle cancels removal');
    await dom(childContents,`$('#overlay-backdrop').click();`);await waitFor(()=>!childWindow.isVisible(),3000,'backdrop closes overlay');await delay(180);
    assert.equal(hostWindow.contentView.children.includes(firstOverlayView),false);
    embedded.showEmbeddedWindow();await delay(230);
    childContents.sendInputEvent({type:'keyDown',keyCode:'Escape'});childContents.sendInputEvent({type:'keyUp',keyCode:'Escape'});
    await waitFor(()=>!childWindow.isVisible(),3000,'Escape closes overlay');await delay(180);
    embedded.showEmbeddedWindow();await delay(230);
    try { const image=await childContents.capturePage();if(!image.isEmpty()){const file=path.join(fixture,'embedded-overlay-auto-light.png');fs.writeFileSync(file,image.toPNG());evidence.screenshots.push(file);} } catch(error){evidence.captureNotes=(evidence.captureNotes||[]).concat(String(error.message));}
    const overlayHost2=new BrowserWindow({width:1100,height:760,show:true,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false}});
    await overlayHost2.loadURL('http://127.0.0.1:'+hubPort+'/');embedded.bindHostWindow(overlayHost2);
    assert.equal(hostWindow.contentView.children.includes(firstOverlayView),false);assert.ok(overlayHost2.contentView.children.includes(firstOverlayView));
    embedded.detachHost();assert.equal(overlayHost2.contentView.children.includes(firstOverlayView),false);
    await waitFor(()=>childContents.isDestroyed(),3000,'child WebContents destruction');
    overlayHost2.destroy();
    pass('Real transparent WebContentsView: button geometry, dark/light live theme, compact shell, model checks/picker, clamped JS drag, backdrop/Escape, resize, delayed detach, fast-toggle cancellation, host rebinding and cleanup');
    hostWindow.destroy();
    await new Promise(resolve => hubServer.close(resolve));
    // IPC sender guard on embedded window.
    const outsider2 = new BrowserWindow({ show: false, webPreferences: { preload: path.join(appRoot, 'src', 'core', 'ui', 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, partition: 'agava-outsider2' } });
    await outsider2.loadFile(path.join(appRoot, 'src', 'core', 'ui', 'index.html'));
    const embeddedReject = await outsider2.webContents.executeJavaScript("bridge.initial().then(() => 'UNEXPECTED_ACCEPT', error => error.message)");
    assert.ok(/Invalid AGAVA embedded window|AGAVA runtime request failed/i.test(embeddedReject), embeddedReject);
    outsider2.destroy();
    pass('Foreign window cannot call agava:* IPC handlers');
    assert.equal(evidence.rendererErrors.length, 0, evidence.rendererErrors.join('\n'));
    evidence.releaseVersion = initial.version;
    evidence.isolation = { home: os.homedir(), dataDir: CONFIG_DIR, userData: app.getPath('userData'), sessionData: app.getPath('sessionData') };
    const launcherConfig = path.join(CONFIG_DIR, 'config.json');
    assert.equal(fs.existsSync(launcherConfig), true);
    finish(true);
  } catch (error) { finish(false, error); }
}
