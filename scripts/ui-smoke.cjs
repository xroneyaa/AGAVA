'use strict';
// Native Electron smoke for AGAVA 3.0.0: thin service launcher + embedded settings window.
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
  const env = { ...process.env, USERPROFILE: home, HOME: home, APPDATA: appData, LOCALAPPDATA: localData, AGAVA_DATA_DIR: path.join(localData, 'AGAVA'), AGAVA_DISABLE_GWEB_AUTOSTART: '1' };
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
    try { const { shell } = require('electron'); shell.openPath = async () => ''; shell.openExternal = async () => {}; } catch (_) {}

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
    const packageVersion = require('../package.json').version;
    const launcher = await dom(wc, `await idle();
      check(typeof window.bridge?.initial === 'function', 'Launcher preload bridge missing');
      check(typeof require === 'undefined' && typeof process === 'undefined', 'Node leaked to launcher renderer');
      check(document.documentElement.lang === 'ru', 'Russian must be default');
      check(document.title === 'AGAVA ' + ${JSON.stringify(packageVersion)}, 'Launcher title/version');
      check($('#app-version').textContent === 'v' + ${JSON.stringify(packageVersion)}, 'Launcher version label');
      check(!$('.hint-strip').textContent.match(/undefined/), 'Hint copy missing');
      check($('#prepare').disabled && $('#apply').disabled && $('#restore').disabled, 'Uninspected actions enabled');
      const brandIcon = $('.brand img');
      check(brandIcon && brandIcon.complete && brandIcon.naturalWidth > 0, 'Launcher brand icon failed to load');
      return await bridge.initial();`);
    assert.equal(launcher.version, packageVersion);
    assert.equal(launcher.dataDirectory, path.join(process.env.LOCALAPPDATA, 'AGAVA'));
    assert.equal(launcher.logsDirectory, path.join(process.env.LOCALAPPDATA, 'AGAVA', 'logs'));
    pass(`Launcher preload and authenticated IPC load the ${packageVersion} thin service UI without Node exposure; brand icon renders (naturalWidth > 0)`);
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
    assert.equal(initialPatterns.version, packageVersion);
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
      check($$('.nav').length === 8, 'Expected 8 embedded tabs including model checks, orchestrator, visual, and route');
      check(!$('#providers-page').hidden, 'Providers tab hidden by default');
      const closeButton = $('#window-close');
      check(closeButton && closeButton.getAttribute('aria-label') === 'Закрыть', 'Window close control missing');
      const brandIcon = $('.brand-icon');
      check(brandIcon && brandIcon.getAttribute('src') === 'assets/icon-64.png', 'Brand icon src');
      check(brandIcon.complete && brandIcon.naturalWidth > 0, 'Brand icon failed to load');
      return await bridge.initial();`);
    assert.equal(initial.embedded, true);
    assert.equal(initial.version, packageVersion);
    assert.equal(initial.runtimeVersion, packageVersion);
    assert.equal(initial.hotkey.hotkey, 'F8');
    pass('Embedded AGAVA window loads 8 tabs through sandboxed preload; close control and brand icon render (naturalWidth > 0)');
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
      check($('#status-debug-warning').hidden, 'Debug warning did not hide');
      check($('#chat-metrics-panel') && $('#chat-metrics-panel').querySelector('#open-chat-metrics') && $('#chat-metrics-panel').querySelector('#clear-chat-metrics.danger'), 'Chat metrics panel with Open and red Clear buttons present in Status & logs');
      check($('#chat-metrics-panel').previousElementSibling && $('#chat-metrics-panel').previousElementSibling.querySelector('#status-debug-toggle'), 'Chat metrics panel placed directly below Logging');
      $('[data-page="visual"]').click(); await idle();
      check(!$('#visual-page').hidden, 'Visual tab opens');
      check($('#ui-hide-upgrade-banner') && $('#ui-hide-claude-quota') && $('#orchestrator-hub-patch-enabled'), 'Visual tab contains Hide AI Ultra/Pro, Hide Claude & GPT limits, and Hub patch toggle');
      check($('#ui-show-chat-google-limits') && $('#ui-show-chat-google-limits').checked === true, 'Show Google limits in chat toggle present and ON by default');
      check($('#ui-show-provider-in-model-names') && $('#ui-show-provider-in-model-names').checked === false, 'Show provider in model names toggle present and OFF by default');
      input('#ui-show-provider-in-model-names', true, 'change'); await idle();
      check($('#ui-show-provider-in-model-names').checked === true, 'Show provider in model names toggled ON');
      input('#ui-show-provider-in-model-names', false, 'change'); await idle();
      check($('#ui-show-provider-in-model-names').checked === false, 'Show provider in model names restored OFF');
      input('#ui-hide-claude-quota', true, 'change'); await idle();
      check($('#ui-hide-claude-quota').checked === true, 'Hide Claude & GPT limits toggled ON');
      input('#ui-hide-claude-quota', false, 'change'); await idle();
      check($('#ui-hide-claude-quota').checked === false, 'Hide Claude & GPT limits toggled back OFF');
      input('#ui-show-chat-google-limits', false, 'change'); await idle();
      check($('#ui-show-chat-google-limits').checked === false, 'Show Google limits in chat toggled OFF for persistence assertion');
      $('[data-page="orchestrator"]').click(); await idle();
      check(!$('#orchestrator-enabled') && !$('#orchestrator-route-log') && !$('#orchestrator-inject-roles') && !$('#orchestrator-page').querySelector('#ui-hide-upgrade-banner') && !$('#orchestrator-page').querySelector('#orchestrator-hub-patch-enabled'), 'Removed Orchestrator switches absent from Orchestrator tab');
      $('[data-page="route"]').click(); await idle();
      check(document.querySelectorAll('.rv-limit-btn').length === 3, 'Route has 25 / 100 / ∞ limit pills');
      document.querySelector('.rv-limit-btn[data-limit="100"]').click(); await idle();
      check(document.querySelector('.rv-limit-btn[data-limit="100"]').className.includes('active'), '100 limit pill becomes active');
      document.querySelector('.rv-limit-btn[data-limit="25"]').click(); await idle();
      document.querySelector('.rv-clear').click(); await idle();
      check(document.querySelector('.rv-hops-count') && document.querySelector('.rv-hops-count').textContent === '0', 'Route Clear resets counter to 0');
      $('[data-page="status"]').click(); await idle();
      $('#clear-chat-metrics').click(); await idle();
      check($('#status-chat-metrics-count').textContent === '0' && $('#status-chat-metrics-size').textContent === '0 B', 'Clear chat metrics resets count and size to 0 / 0 B');`);
    await waitFor(() => configStore.readGlobalSettings().showChatGoogleLimits === false, 6000, 'showChatGoogleLimits=false persisted to isolated config.json');
    assert.equal(configStore.readGlobalSettings().showChatGoogleLimits, false, 'showChatGoogleLimits toggle persisted false to isolated config.json via IPC');
    await dom(ewc, `await idle();
      $('[data-page="visual"]').click(); await idle();
      input('#ui-show-chat-google-limits', true, 'change'); await idle();
      check($('#ui-show-chat-google-limits').checked === true, 'Show Google limits in chat restored ON');`);
    await waitFor(() => configStore.readGlobalSettings().showChatGoogleLimits === true, 6000, 'showChatGoogleLimits=true persisted to isolated config.json');
    assert.equal(configStore.readGlobalSettings().showChatGoogleLimits, true, 'showChatGoogleLimits toggle persisted true back to isolated config.json via IPC');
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
    fs.writeFileSync(path.join(CONFIG_DIR, 'gemini-web-models.json'), JSON.stringify({
      schemaVersion: 1,
      syncedAt: Date.now(),
      models: [
        { id: 'gemini-web-neon', webName: 'Gemini Neon', label: 'Gemini Neon', locked: false, lockReason: '', efforts: ['low', 'medium', 'high', 'extra_high'], enabled: true },
        { id: 'gemini-web-fast', webName: 'Fast', label: 'Fast', locked: false, lockReason: '', efforts: [], enabled: true },
        { id: 'gemini-web-carbon', webName: 'Gemini Carbon', label: 'Gemini Carbon', locked: true, lockReason: 'upgrade_required', efforts: [], enabled: false },
      ],
    }, null, 2), 'utf8');
    await dom(ewc, `$('[data-page="providers"]').click(); input('#language', 'en', 'change'); await idle();
      const gwebPanel = $('#google-web-panel');
      const profilesEl = $('#profiles');
      check(gwebPanel && profilesEl && (gwebPanel.compareDocumentPosition(profilesEl) & Node.DOCUMENT_POSITION_FOLLOWING), 'Google Web section sits above API providers list');
      check($('#gweb-scan') && $('#gweb-browse') && $('#gweb-chrome-path') && $('#gweb-sync-models'), 'Google Web controls present');
      check($('#gweb-auto-start') && $('#gweb-auto-hide'), 'Google Web auto-start and auto-hide toggles present');
      check($('#gweb-auto-start').checked === false && $('#gweb-auto-hide').checked === true, 'Google Web autoStart defaults false and autoHide defaults true');
      check(/Auto-start browser with Antigravity/i.test(gwebPanel.textContent) && /Auto-hide browser window/i.test(gwebPanel.textContent), 'EN localization for auto-start/auto-hide');
      input('#language', 'ru', 'change'); await idle();
      check(/Автозапуск браузера при старте Antigravity/i.test(gwebPanel.textContent) && /Автоматически скрывать окно браузера/i.test(gwebPanel.textContent), 'RU localization for auto-start/auto-hide');
      input('#language', 'en', 'change'); await idle();
      input('#gweb-auto-start', true, 'change'); await new Promise(r => setTimeout(r, 100));
      let afterAuto = (await bridge.getGeminiWeb()).config;
      check(afterAuto.autoStart === true && afterAuto.autoHide === true, 'autoStart toggle persisted true');
      input('#gweb-auto-hide', false, 'change'); await new Promise(r => setTimeout(r, 100));
      afterAuto = (await bridge.getGeminiWeb()).config;
      check(afterAuto.autoStart === true && afterAuto.autoHide === false, 'autoHide toggle persisted false');
      input('#gweb-auto-start', false, 'change'); input('#gweb-auto-hide', true, 'change'); await new Promise(r => setTimeout(r, 100));
      check(!$('#gweb-safe-mode'), 'Legacy #gweb-safe-mode checkbox removed in favor of Safety profiles');
      check($('#gweb-safety-profiles'), 'Google Web Safety profile selector (#gweb-safety-profiles) present');
      const pills = $$('#gweb-safety-profiles [data-safety-profile]').map(b => b.getAttribute('data-safety-profile'));
      check(pills.join(',') === 'fast,balanced,conservative,custom', 'Exactly 4 safety profile pills in order fast/balanced/conservative/custom: ' + pills.join(','));
      check($('[data-safety-profile="balanced"]').getAttribute('aria-pressed') === 'true', 'Default safety profile pill is balanced (aria-pressed=true)');
      check($('[data-safety-profile="fast"]').getAttribute('aria-pressed') === 'false', 'Fast profile pill inactive by default');
      check(/chromium/i.test(gwebPanel.textContent) && /firefox/i.test(gwebPanel.textContent), 'Google Web Chromium requirement hint present');
      check(/100%|primary|основной/i.test(gwebPanel.textContent), 'Google Web Safety honest disclaimer present');
      check($('#gweb-safety-counters') && /15m/.test($('#gweb-safety-counters').textContent), 'Safety sliding-window counters (#gweb-safety-counters) visible');
      check($('#gweb-safety-drawer') && $('#gweb-safety-drawer').open === false, 'Safety advanced drawer (<details id="gweb-safety-drawer">) is closed by default');
      check($('#gweb-safety-banner') && $('#gweb-safety-banner').hidden === true, 'Safety breaker banner hidden initially');

      // Fix C: verify badge spacing geometry for efforts / Standard / Locked badges seeded from disk cache.
      await bridge.saveGeminiWeb({});
      await new Promise(r => setTimeout(r, 120));
      const modelRows = $$('#gweb-models-list .gweb-model-row');
      check(modelRows.length >= 3, 'Seeded Google Web models rendered in #gweb-models-list: count=' + modelRows.length);
      let badgeSpacingChecked = 0;
      for (const row of modelRows) {
        const labelEl = row.querySelector('.gweb-model-name');
        const badges = Array.from(row.querySelectorAll('.gweb-effort-badge, .gweb-locked-badge'));
        check(labelEl && badges.length >= 1, 'Model row has label and badge(s)');
        for (const badge of badges) {
          const labelRect = labelEl.getBoundingClientRect();
          const badgeRect = badge.getBoundingClientRect();
          check(labelRect.width > 0 && badgeRect.width > 0, 'Label and badge have positive rendered geometry');
          check(badgeRect.left >= labelRect.right + 4, 'Fix C badge spacing >= 4px after model label: badge.left=' + badgeRect.left + ' label.right=' + labelRect.right);
          badgeSpacingChecked += 1;
        }
      }
      check(badgeSpacingChecked >= 3, 'Checked badge spacing on efforts, Standard, and Locked rows: ' + badgeSpacingChecked);

      // Preset switch: click fast -> safeMode === false saved in config.
      $('[data-safety-profile="fast"]').click();
      for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 50));
        const cfgNow = (await bridge.getGeminiWeb()).config;
        if (cfgNow.safeMode === false && cfgNow.safety && cfgNow.safety.profile === 'fast') break;
      }
      let afterFast = (await bridge.getGeminiWeb()).config;
      check(afterFast.safeMode === false && afterFast.safety && afterFast.safety.profile === 'fast', 'Clicking fast preset saves safeMode=false and safety.profile=fast');
      check($('[data-safety-profile="fast"]').getAttribute('aria-pressed') === 'true', 'Fast pill aria-pressed=true after click');

      // Switch back to balanced -> safeMode === true, then click custom pill -> opens drawer.
      $('[data-safety-profile="balanced"]').click();
      for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 50));
        const cfgNow = (await bridge.getGeminiWeb()).config;
        if (cfgNow.safeMode === true && cfgNow.safety && cfgNow.safety.profile === 'balanced') break;
      }
      $('[data-safety-profile="custom"]').click();
      await new Promise(r => setTimeout(r, 200));
      check($('#gweb-safety-drawer').open === true, 'Clicking custom profile opens #gweb-safety-drawer');

      // Edit a drawer field -> profile becomes custom and persists.
      input('#gweb-safety-cd-min', '3.5');
      check($('[data-safety-profile="custom"]').getAttribute('aria-pressed') === 'true', 'Drawer edit immediately marks custom pill active');
      for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 50));
        const cfgNow = (await bridge.getGeminiWeb()).config;
        if (cfgNow.safety && cfgNow.safety.profile === 'custom' && Array.isArray(cfgNow.safety.cooldownMs) && cfgNow.safety.cooldownMs[0] === 3500) break;
      }
      const afterDrawer = (await bridge.getGeminiWeb()).config;
      check(afterDrawer.safety && afterDrawer.safety.profile === 'custom' && afterDrawer.safety.cooldownMs[0] === 3500, 'Drawer edit persisted profile=custom and cooldownMs[0]=3500');

      // Restore balanced profile for clean state afterwards.
      $('[data-safety-profile="balanced"]').click();
      for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 50));
        const cfgNow = (await bridge.getGeminiWeb()).config;
        if (cfgNow.safety && cfgNow.safety.profile === 'balanced') break;
      }
      const lockedRowCheck = await bridge.getGeminiWeb();
      check(Array.isArray(lockedRowCheck.models), 'getGeminiWeb returns models array');
      $('#add-profile').click();
      input('#provider-name', 'Synthetic Example Provider'); input('#base-url', 'https://example.invalid/v1');
      input('.model-id', 'example/manual-model'); input('.model-label', 'Synthetic manual model'); input('#api-key', 'SMOKE-SYNTHETIC-ONLY');
      input('#relay-proxy-mode', 'custom', 'change'); input('#relay-proxy-url', 'socks5://user:pass@proxy.example:1080');
      $('#profile-form').requestSubmit(); await idle();
      check(!$('#profile-dialog').open, 'Profile save failed: ' + $('#form-error').textContent);
      check($$('.profile-card').length === 1, 'Saved profile not listed');`);
    // Safety PAUSED_SAFETY banner appears and clears via #gweb-safety-reset-breaker (in-memory + disk state verified).
    {
      const { GeminiWebSafetyManager } = require(path.join(appRoot, 'src', 'core', 'gemini-web', 'safety.cjs'));
      const localSafety = new GeminiWebSafetyManager({ dataDir: CONFIG_DIR });
      localSafety.tripBreaker('http_429', 'Too many requests', configStore.readGeminiWeb().safety);
      const liveBridge = {
        getSafetyStatus: () => localSafety.getSafetyStatus(configStore.readGeminiWeb().safety),
        resetSafetyBreaker: () => localSafety.resetSafetyBreaker(),
        resetSendCounters: () => localSafety.resetSendCounters(),
        status: async () => ({ running: false }),
      };
      embedded.setRouterController({ getGeminiWebBridge: () => liveBridge });
      embedded.sendRuntimeEvent({ type: 'gemini-web-changed', config: configStore.readGeminiWeb(), geminiWebSafety: liveBridge.getSafetyStatus() });
      const bannerShown = await dom(ewc, `await idle();
        for (let i = 0; i < 40 && document.body.hasAttribute('aria-busy'); i++) await idle();
        await new Promise(r => setTimeout(r, 150));
        const b = $('#gweb-safety-banner');
        check(b && b.hidden === false, 'PAUSED_SAFETY banner becomes visible');
        check((b.textContent || '').trim().length > 5, 'PAUSED_SAFETY banner text populated');
        await idle();
        check($('#gweb-safety-reset-breaker').disabled !== true, 'Reset breaker button enabled before click');
        $('#gweb-safety-reset-breaker').click();
        for (let i = 0; i < 80; i++) {
          await idle();
          await new Promise(r => setTimeout(r, 50));
          if ($('#gweb-safety-banner').hidden && !document.body.hasAttribute('aria-busy')) break;
        }
        check($('#gweb-safety-banner').hidden === true, 'Banner hides after clicking #gweb-safety-reset-breaker (notice=' + ($('#notice') && $('#notice').textContent) + ')');
        const st = await window.bridge.geminiWebAction('safety');
        check(st && st.breaker && st.breaker.state === 'OK', 'safety.breaker.state === OK after reset');
        return true;`);
      assert.equal(bannerShown, true);
      const diskSafety = JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, 'gemini-web-safety.json'), 'utf8'));
      assert.equal(diskSafety.breaker.state, 'OK', 'gemini-web-safety.json breaker.state persisted as OK');
      embedded.setRouterController(null);
      pass('Safety Suite UI: 4 profiles (balanced default), safeMode sync, custom drawer autosave, PAUSED_SAFETY banner reset persisted to disk');
    }
    const saved = configStore.list()[0];
    assert.equal(saved.relay.proxyUrl, 'socks5://***@proxy.example:1080');
    // Compact provider cards: no bulk model panel, no expanded model rows, only toggle + icon actions + model counter.
    await dom(ewc, `$('[data-page="providers"]').click(); await idle();
      check($$('.profile-card').length === 1, 'Compact provider card missing');
      check($('.card-title h2').textContent === 'Synthetic Example Provider', 'Provider name missing');
      check($('.model-count').textContent === '1/1 models active', 'Model counter mismatch: ' + $('.model-count').textContent);
      check($('#profiles .provider-toggle-input').checked === true, 'Provider toggle not checked');
      check(!!$('.edit-provider[aria-label]') && !!$('.edit-provider[title]') && !!$('.edit-provider svg'), 'Edit icon missing');
      check(!!$('.duplicate-provider[aria-label]') && !!$('.duplicate-provider svg'), 'Duplicate icon missing');
      check(!!$('.delete-provider[aria-label]') && !!$('.delete-provider svg'), 'Delete icon missing');
      check(!$('.model-toolbar') && !$('.model-row') && !$('.badges') && !$('#model-filter'), 'Removed bulk/model markup still present');`);
    pass('Embedded Providers tab renders minimalist cards with model counter, toggle and inline SVG icon actions');
    // Compact card toggle persists without touching other profile fields.
    await dom(ewc, `$('#profiles .provider-toggle-input').click(); await idle();
      check($('#profiles .provider-toggle-input').checked === false, 'Provider toggle did not persist off state');`);
    assert.equal(configStore.list()[0].enabled, false);
    const rawConfig = fs.readFileSync(path.join(CONFIG_DIR, 'config.json'), 'utf8');
    assert.match(rawConfig, /socks5:\/\/user:pass@proxy\.example:1080/);
    assert.doesNotMatch(rawConfig, /SMOKE-SYNTHETIC-ONLY/);
    pass('Embedded Providers tab saves a profile with masked socks5 proxy credentials preserved in real config');
    // --- Model access 3 compact multiselectors (Menu / Orchestrator / Executor) in real embedded window ---
    const maSmoke = await dom(ewc, `await idle();
      input('#language', 'en', 'change'); await idle();
      $('[data-page="orchestrator"]').click(); await idle();
      check(!$('#orchestrator-page').hidden, 'Orchestrator page visible');
      check($$('#model-access-multiselect .ma-ms').length === 3, 'Exactly 3 multiselectors rendered');
      check(!$('.orch-matrix-wrap') && !$('#orchestrator-custom-models') && !$('#orchestrator-native-models'), 'Old Model access matrix removed');
      check($('#ma-trigger-menu .ma-ms-title').textContent === 'Show in Menu', 'Menu label EN');
      check($('#ma-trigger-orchestrator .ma-ms-title').textContent === 'Show in Orchestrator', 'Orchestrator label EN');
      check($('#ma-trigger-executor .ma-ms-title').textContent === 'Show in Executor', 'Executor label EN');

      const parseColor = (c) => {
        const s = String(c || '');
        let m = s.match(/rgba?\\(\\s*([\\d.]+)[\\s,]+([\\d.]+)[\\s,]+([\\d.]+)(?:[\\s,/]+([\\d.]+))?\\s*\\)/i);
        if (m) return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] !== undefined ? Number(m[4]) : 1 };
        m = s.match(/color\\(srgb\\s+([\\d.]+)\\s+([\\d.]+)\\s+([\\d.]+)(?:\\s*\\/\\s*([\\d.]+))?\\s*\\)/i);
        if (m) return { r: Number(m[1]) * 255, g: Number(m[2]) * 255, b: Number(m[3]) * 255, a: m[4] !== undefined ? Number(m[4]) : 1 };
        return null;
      };
      const isPinkHue = (c, minA) => {
        const p = parseColor(c);
        return Boolean(p && p.r >= 180 && p.g <= 110 && p.r >= p.b + 40 && p.a > (minA || 0.03));
      };
      const isPinkBg = (c) => {
        const p = parseColor(c);
        if (!p || p.a < 0.03) return false;
        return (p.r >= 180 && p.g <= 110 && p.r >= p.b + 40) || (p.r >= p.g + 20 && p.r >= p.b + 10);
      };

      document.documentElement.style.setProperty('--primary', '#ff2a78');
      $('#ma-trigger-menu').click(); await idle();
      await new Promise(r => setTimeout(r, 60));
      const dd = $('#ma-dropdown-menu');
      check(dd && !dd.hidden, 'Menu dropdown open');
      check($('#ma-trigger-menu').getAttribute('aria-expanded') === 'true', 'Trigger aria-expanded true');
      check(dd.parentElement === document.body, 'Dropdown portaled to body to avoid overflow clipping');
      const csDd = getComputedStyle(dd);
      const rect = dd.getBoundingClientRect();
      const geomOk = rect.height > 0 && rect.width > 0 && rect.top >= -1 && rect.bottom <= window.innerHeight + 1 && rect.left >= -1 && rect.right <= window.innerWidth + 1;
      check(geomOk, 'Dropdown real geometry inside viewport: ' + JSON.stringify({ top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, h: rect.height, w: rect.width, ih: window.innerHeight, iw: window.innerWidth }));
      check(csDd.position === 'fixed' && parseInt(csDd.zIndex, 10) >= 1000, 'Dropdown fixed high z-index: ' + csDd.position + ' / ' + csDd.zIndex);
      check(csDd.maxHeight !== 'none' && parseFloat(csDd.maxHeight) <= 281, 'Dropdown max-height capped: ' + csDd.maxHeight);
      const groups = $$('.ma-ms-group-label', dd).map(n => n.textContent);
      check(groups.includes('Google / Stock') && groups.includes('Custom API'), 'Both Stock and Custom API groups present: ' + groups.join(', '));
      check(Boolean(dd.querySelector('[role="separator"]')), 'Separator between Stock and Custom API groups present');

      const activeOpt = dd.querySelector('.ma-ms-option[aria-selected="true"]');
      check(Boolean(activeOpt), 'At least one active stock/custom option exists');
      const checkEl = activeOpt.querySelector('.ma-ms-check');
      check(checkEl && checkEl.textContent === '✓', 'Active option renders ✓ check');
      const labelEl = activeOpt.querySelector('.ma-ms-option-label');
      check(labelEl && labelEl.textContent.trim().length > 0 && getComputedStyle(labelEl).color !== getComputedStyle(dd).backgroundColor, 'Dropdown option label is visible and contrasts with background');
      const customLabelSample = dd.querySelector('.ma-ms-option[data-ms-kind="custom"] .ma-ms-option-provider');
      check(Boolean(customLabelSample && customLabelSample.textContent.trim().length > 0), 'Custom API option renders muted provider badge');
      const checkColor = getComputedStyle(checkEl).color;
      const optBg = getComputedStyle(activeOpt).backgroundColor;
      check(isPinkHue(checkColor, 0.5), 'Active ✓ check color uses pink --primary #ff2a78 (got ' + checkColor + ')');
      check(isPinkBg(optBg), 'Active row highlight uses pink --primary accent (got ' + optBg + ')');

      // Click Custom API option: must toggle without closing, update counter and persist to config.json.
      const customOpt = dd.querySelector('.ma-ms-option[data-ms-kind="custom"]');
      check(Boolean(customOpt), 'Custom API model option rendered');
      const customId = customOpt.getAttribute('data-custom-id');
      const customWasSelected = customOpt.getAttribute('aria-selected') === 'true';
      const countBefore = $('#ma-count-menu').textContent;
      customOpt.click();
      await new Promise(r => setTimeout(r, 160));
      await idle();
      check(!$('#ma-dropdown-menu').hidden && $('#ma-trigger-menu').getAttribute('aria-expanded') === 'true', 'Dropdown stays OPEN after clicking a custom model');
      const customAfter = $('#ma-dropdown-menu').querySelector('.ma-ms-option[data-custom-id="' + customId + '"]');
      const customNowSelected = customAfter.getAttribute('aria-selected') === 'true';
      check(customNowSelected === !customWasSelected, 'Custom option aria-selected toggled');
      const countAfter = $('#ma-count-menu').textContent;
      check(countAfter !== countBefore, 'Counter updated after custom toggle: ' + countBefore + ' -> ' + countAfter);

      // Only 1 selector open at a time.
      $('#ma-trigger-orchestrator').click(); await idle();
      check($('#ma-dropdown-menu').hidden && !$('#ma-dropdown-orchestrator').hidden, 'Opening Orchestrator closes Menu (max 1 open)');
      check($$('#ma-dropdown-menu, #ma-dropdown-orchestrator, #ma-dropdown-executor').filter(d => !d.hidden).length === 1, 'Exactly one dropdown open at a time');

      // Escape closes and focuses trigger.
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await idle();
      check($('#ma-dropdown-orchestrator').hidden && $('#ma-trigger-orchestrator').getAttribute('aria-expanded') === 'false', 'Escape closes dropdown');
      check(document.activeElement === $('#ma-trigger-orchestrator'), 'Escape returns focus to trigger');

      // Outside click closes.
      $('#ma-trigger-executor').click(); await idle();
      check(!$('#ma-dropdown-executor').hidden, 'Executor dropdown opened');
      document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await idle();
      check($('#ma-dropdown-executor').hidden, 'Outside click closes dropdown');

      // Flip-up check when trigger sits near bottom of viewport.
      $('#ma-trigger-executor').style.position = 'fixed';
      $('#ma-trigger-executor').style.left = '40px';
      $('#ma-trigger-executor').style.top = (window.innerHeight - 50) + 'px';
      $('#ma-trigger-executor').click(); await idle();
      await new Promise(r => setTimeout(r, 40));
      const ddEx = $('#ma-dropdown-executor');
      const rEx = ddEx.getBoundingClientRect();
      const flippedAbove = !ddEx.hidden && rEx.bottom <= window.innerHeight + 1 && rEx.top >= -1 && rEx.height > 0;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      $('#ma-trigger-executor').style.position = '';
      $('#ma-trigger-executor').style.left = '';
      $('#ma-trigger-executor').style.top = '';
      document.documentElement.style.removeProperty('--primary');
      return { customId, customWasSelected, customNowSelected, countBefore, countAfter, checkColor, optBg, flippedAbove, triggerRestoredOpen: $('#ma-dropdown-executor').hidden };
    `);
    assert.equal(maSmoke.flippedAbove, true, 'Dropdown flips upward instead of overflowing bottom of viewport');
    let customSavedModel = null;
    for (const p of configStore.list()) {
      const found = (p.models || []).find(m => String(m.id) === String(maSmoke.customId));
      if (found) customSavedModel = found;
    }
    assert.ok(customSavedModel, 'Toggled custom model exists in real configStore');
    assert.equal(customSavedModel.enabledInSelector, !maSmoke.customWasSelected, 'Custom model enabledInSelector persisted to real configStore');
    assert.equal(maSmoke.customNowSelected, !maSmoke.customWasSelected);
    pass('Model access 3 multiselectors: 2 groups + separator, pink --primary #ff2a78 accent via getComputedStyle, toggle without close + persist, exclusivity, Escape/outside close and upward flip');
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

    // Real getComputedStyle verification of AgavaModelSettingsFlyout (compact autosave, switches on/off, inputs, no Save/Cancel/footer).
    const { patchModelMenu: patchMenuForSmoke } = require(path.join(appRoot, 'src', 'core', 'patches', 'model-menu-patch.cjs'));
    const xbdSmokeBundle =
      `(function(){'use strict';` +
      `var Rx_=globalThis.React;var Ctx_=(0,Rx_.createContext)(null);` +
      `function IsOrch_(m){return m?m==="gemini-pro-coordinator"||m==="gemini-pro-orchestrator"||m.startsWith("gemini-pro-orchestrator-"):!1}` +
      `function IsOrchRow_(o){return IsOrch_(o?.modelId)}` +
      `function FilterRoles_(a,b,c=DefRoles_){var d=new Set(b==="orchestrator"?c.orchestrators:c.executors);return a.filter(f=>!f.disabled)}` +
      `var EffRe_=/-(none|low|medium|high|xhigh|max)(?:-effort)?$/;` +
      `var UseMS_=()=>{var s=(0,Rx_.useContext)(Ctx_);if(!s)throw Error("Missing ModelSelectorProvider");return s};` +
      `var SetCtx_=(0,Rx_.createContext)(void 0),UseSet_=()=>{var s=(0,Rx_.useContext)(SetCtx_);if(!s)throw Error("useSettings must be used within a SettingsContext.Provider");return s},GetSetState_=()=>{var s=UseSet_();return(0,Rx_.useCallback)(()=>s.getState(),[s])};` +
      `var Prefs_={ORCHESTRATOR_MODEL:"orchestratorModel",ORCHESTRATOR_EXECUTOR_MODEL:"orchestratorExecutorModel"};` +
      `var x={fn:function(q){return q.choice.case==="model"?z.modelOrAlias.choice.value:MEnum_.Model.UNSPECIFIED},supportedMimeTypes:new Map()};` +
      `function MenuItem_({children:ch}){return Rx_.createElement("div",{"data-testid":"menu-item-check"},ch)}` +
      `function Sep_({className:cl}){return Rx_.createElement("hr",sj("h-px bg-border my-1",cl))}` +
      `var RowComp_=({model:m})=>{var {setSelectedModel:sm}=UseMS_();return Rx_.createElement(Sub_,{title:x.effortGroup.base},Rx_.createElement(SubTrig_,{selected:x.baseActive,disabled:!1,"data-testid":"model-selector-effort-group-row"},Rx_.createElement(Icon_,{iconDetails:m.iconDetails,reserveSlot:!1})),Rx_.createElement(SubCont_,{side:"right",align:"start",className:"min-w-40 max-w-60"},Rx_.createElement(MenuItem_,{key:"k",selected:!1,onClick:()=>{},"data-testid":"model-selector-effort-option"})))};` +
      `var GroupComp_=({group:g})=>Rx_.createElement("div",{className:"flex flex-col gap-px"},g.options.map(o=>Rx_.createElement(RowComp_,{key:o.label,model:o})));` +
      `var SymIcon_=({name:nm,className:cl,size:sz=16,onClick:oc})=>Rx_.createElement("span",{className:"google-symbols"});` +
      `var EffIdx_=(a,b)=>{if(a.length===0)return new Map;return new Map()};` +
      `var GetEff_=(a,b)=>{var c=m.get(b);if(c)return c;if(c.byEffort.size<2)return null};` +
      `var render=hasG_?grpList_.map(gr=>gr.options.length>0&&Rx_.createElement(GroupComp_,{key:gr.groupName,group:gr})):Rx_.createElement("div",{"data-testid":"model-selector-empty"});` +
      `globalThis.__agavaSmokeXBd=(a_,p_,b_,c_,m_)=>{var u_=chrome.i18n.getMessage("8658516442183101445");return a_||p_||b_||c_||m_?Rx_.createElement("div",{className:"flex flex-col shrink-0"},(a_||p_||b_||c_||m_)&&Rx_.createElement(Sep_,null),Rx_.createElement("div",{className:"flex flex-col gap-0.5"},a_,p_&&Rx_.createElement(Sub_,{title:"Usage"},Rx_.createElement(SubTrig_,{"data-testid":"model-selector-view-usage"},Rx_.createElement("span",null,"View Usage"))),b_,c_&&Rx_.createElement("div",{"data-testid":"model-selector-plan-footer"},"Upgrade to AI Ultra"),m_&&Rx_.createElement("div",{"data-testid":"model-selector-upgrade-banner"},"Upgrade to AI Ultra"))):Rx_.createElement(Rx_.Fragment,null)};` +
      `})();`;
    const patchedXbdSmokeSrc = 'function(){' + patchMenuForSmoke(xbdSmokeBundle).replace('AgavaHub=(', 'AgavaHub=globalThis.__agavaSmokeHub=(') + '}';
    const menuRuntimeSrc = fs.readFileSync(path.join(appRoot, 'src', 'core', 'patches', 'model-menu-runtime.js'), 'utf8');
    const ctxRuntimeSrc = fs.readFileSync(path.join(appRoot, 'src', 'core', 'patches', 'context-usage-runtime.js'), 'utf8');
    const computedChecksFn = async function (menuSrcFactory, menuSrc, ctxSrc, runPatchedXbd, ctxSrcFactory) {
      const prevReactDOM = globalThis.ReactDOM;
      const prevFetch = globalThis.fetch;
      const intervals = [];
      const origSetInterval = window.setInterval.bind(window);
      const rootStyle = document.documentElement.style;
      for (const [k, v] of [['--card', '#141418'], ['--secondary', '#27272c'], ['--border', '#3a3a44'], ['--foreground', '#f4f4f6']]) {
        if (!getComputedStyle(document.documentElement).getPropertyValue(k).trim()) rootStyle.setProperty(k, v);
      }
      rootStyle.setProperty('--primary', '#ff2a78');
      rootStyle.setProperty('--color-accent-emphasis', '#2563eb');
      const isPinkish = (c) => {
        if (!c) return false;
        const mRgb = String(c).match(/rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+))?\s*\)/i);
        if (mRgb) {
          const r = Number(mRgb[1]), g = Number(mRgb[2]), b = Number(mRgb[3]), a = mRgb[4] !== undefined ? Number(mRgb[4]) : 1;
          return r >= 230 && g <= 75 && b >= 95 && b <= 155 && a > 0.05;
        }
        const mSrgb = String(c).match(/color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\s*\)/i);
        if (mSrgb) {
          const r = Number(mSrgb[1]) * 255, g = Number(mSrgb[2]) * 255, b = Number(mSrgb[3]) * 255, a = mSrgb[4] !== undefined ? Number(mSrgb[4]) : 1;
          return r >= 230 && g <= 75 && b >= 95 && b <= 155 && a > 0.05;
        }
        return false;
      };
      const shim = {
        Fragment: '__frag__',
        createElement(type, props, ...children) {
          return { type, props: props || {}, children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false && c !== true) };
        },
        useState(init) { return [typeof init === 'function' ? init() : init, function () {}]; },
        useRef(init) { return { current: init }; },
        useEffect() {},
        useMemo(fn) { return fn(); },
        useSyncExternalStore(_sub, getSnap) { return typeof getSnap === 'function' ? getSnap() : null; },
        useContext() { return null; },
        Component: null,
      };
      function mount(node, depth) {
        if (node === null || node === undefined || node === false || node === true) return document.createDocumentFragment();
        if (depth > 30) return document.createDocumentFragment();
        if (typeof node === 'string' || typeof node === 'number') return document.createTextNode(String(node));
        if (Array.isArray(node)) {
          const frag = document.createDocumentFragment();
          for (const c of node) frag.appendChild(mount(c, depth + 1));
          return frag;
        }
        if (node && node.__portal === true) {
          const host = node.target || document.body;
          const target = host === document.body ? document.createElement('div') : host;
          if (host === document.body) {
            target.setAttribute('data-agava-portal-host', '1');
            document.body.appendChild(target);
          }
          target.appendChild(mount(node.node, depth + 1));
          const ph = document.createElement('span');
          ph.style.display = 'none';
          ph.setAttribute('data-portal-anchor', '1');
          return ph;
        }
        if (typeof node.type === 'function') {
          const out = node.type(Object.assign({}, node.props || {}, { children: node.children || [] }));
          return mount(out, depth + 1);
        }
        if (node.type === '__frag__' || node.type === Symbol.for('react.fragment')) {
          return mount(node.children || [], depth + 1);
        }
        const el = document.createElement(typeof node.type === 'string' ? node.type : 'div');
        const p = node.props || {};
        for (const k of Object.keys(p)) {
          const v = p[k];
          if (k === 'children' || k === 'ref' || k.startsWith('on')) continue;
          if (k === 'style' && v && typeof v === 'object') {
            for (const sk of Object.keys(v)) {
              if (v[sk] !== undefined && v[sk] !== null) el.style[sk] = String(v[sk]);
            }
          } else if (k === 'className') {
            if (typeof v === 'string') el.className = v;
          } else if (k === 'value') {
            el.value = v === undefined || v === null ? '' : String(v);
          } else if (k === 'disabled') {
            el.disabled = Boolean(v);
            if (v) el.setAttribute('disabled', '');
          } else if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
            el.setAttribute(k, String(v));
          }
        }
        if (p.ref && typeof p.ref === 'object') p.ref.current = el;
        if (typeof p.ref === 'function') p.ref(el);
        const kids = node.children || [];
        for (const c of kids) el.appendChild(mount(c, depth + 1));
        return el;
      }
      const result = {};
      const wrapper = document.createElement('div');
      try {
        globalThis.ReactDOM = { createPortal: (n) => n };
        globalThis.fetch = function () { return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, customModels: [], orchestrator: {} }) }); };
        window.setInterval = function (fn, ms) { const id = origSetInterval(fn, ms); intervals.push(id); return id; };
        const factory = menuSrcFactory;
        const mkEl = (tag) => (p) => shim.createElement(tag, p, ...((p && p.children) || []));
        const D = {
          I: shim, iconDefs: {},
          BX: () => ({ modelOptions: [], selectedModel: null, setSelectedModel() {} }),
          uX: () => false, J: { Model: { UNSPECIFIED: 0 } },
          zX: (p) => shim.createElement('span', p), ZM: (p) => shim.createElement('div', p, ...(p.children || [])),
          RM: (p) => shim.createElement('div', p, ...(p.children || [])), $M: (p) => shim.createElement('div', p, ...(p.children || [])),
          SM: (p) => shim.createElement('div', p, ...(p.children || [])), MBd: null, WM: mkEl('hr'),
        };
        const hub = factory(D);
        hub._setStateForTest({ ok: true, language: 'ru', hideUpgradeBanner: true, customModels: [], orchestrator: {} });
        result.hideUpgWhenTrue = hub.shouldHideUpgrade() === true;
        hub._setStateForTest({ ok: true, language: 'ru', hideUpgradeBanner: false, uiSettings: { hideUpgradeBanner: false }, customModels: [], orchestrator: {} });
        result.hideUpgWhenFalse = hub.shouldHideUpgrade() === false;
        hub._setStateForTest({ ok: true, language: 'ru', hideUpgradeBanner: true, uiSettings: { hideUpgradeBanner: true }, customModels: [], orchestrator: {} });

        const tree = hub._AgavaModelSettingsFlyout({
          cm: { id: 'm1', label: 'Kimi K3.2 Flash', contextWindow: 256000, maxOutputTokens: 8192, supportsImages: true, advancedParameters: false },
          pos: { top: 20, left: 20, side: 'left' },
          onClose() {},
        });
        wrapper.appendChild(mount(tree, 0));
        document.body.appendChild(wrapper);
        void wrapper.offsetHeight;

        const isOpaque = (c) => Boolean(c) && c !== 'transparent' && c !== 'rgba(0, 0, 0, 0)';
        const closeBtn = wrapper.querySelector('[data-testid="agava-model-settings-close"]');
        const savedBadge = wrapper.querySelector('[data-testid="agava-model-settings-saved"]');
        const swOn = wrapper.querySelector('[data-testid="agava-switch-images"]');
        const swOff = wrapper.querySelector('[data-testid="agava-switch-advanced"]');
        const numInput = wrapper.querySelector('[data-testid="agava-input-cw"]');
        const panel = wrapper.querySelector('[data-testid="agava-model-settings-flyout"]');
        result.noSaveCancelButtons = !wrapper.querySelector('[data-testid="agava-model-settings-save"]')
          && !wrapper.querySelector('[data-testid="agava-model-settings-cancel"]')
          && !wrapper.querySelector('[data-testid="agava-model-settings-footer"]');
        result.hasSavedBadge = Boolean(savedBadge);
        result.swOnChecked = swOn && swOn.getAttribute('aria-checked');
        result.swOffChecked = swOff && swOff.getAttribute('aria-checked');
        result.swOnBg = swOn ? getComputedStyle(swOn).backgroundColor : '';
        result.swOffBg = swOff ? getComputedStyle(swOff).backgroundColor : '';
        result.swTracksDistinctOpaque = isOpaque(result.swOnBg) && isOpaque(result.swOffBg) && result.swOnBg !== result.swOffBg;
        result.swOnPink = isPinkish(result.swOnBg) && !String(result.swOnBg).includes('96, 165, 250');
        if (numInput) {
          const localFind = (n) => {
            if (!n || typeof n !== 'object') return null;
            if (Array.isArray(n)) { for (const x of n) { const r = localFind(x); if (r) return r; } return null; }
            if (n.props && n.props['data-testid'] === 'agava-input-cw') return n;
            if (n.__portal) { const rp = localFind(n.__portal); if (rp) return rp; }
            return localFind(n.children || (n.props && n.props.children) || null);
          };
          const inVNode = localFind(tree);
          if (inVNode && typeof inVNode.props.onFocus === 'function') {
            inVNode.props.onFocus({ target: numInput });
            result.inputFocusBorderPinkVal = getComputedStyle(numInput).borderTopColor;
            result.inputFocusBorderPink = isPinkish(result.inputFocusBorderPinkVal);
            if (typeof inVNode.props.onBlur === 'function') inVNode.props.onBlur({ target: numInput });
          } else result.inputFocusBorderPink = false;
        } else result.inputFocusBorderPink = false;
        result.inputBg = numInput ? getComputedStyle(numInput).backgroundColor : '';
        result.inputBorderWidth = numInput ? parseFloat(getComputedStyle(numInput).borderTopWidth) : 0;
        result.inputOk = Boolean(numInput) && isOpaque(result.inputBg) && result.inputBorderWidth > 0;
        result.panelBg = panel ? getComputedStyle(panel).backgroundColor : '';
        result.panelOpaque = isOpaque(result.panelBg);
        const txt = (wrapper.textContent || '');
        result.hasRuStrings = txt.includes('Окно контекста') && txt.includes('Разрешить изображения') && !txt.includes('Сохранить') && !txt.includes('Отмена');
        result.noForbiddenText = !txt.includes('Upgrade to AI Ultra') && !txt.includes('Gemini used in chat') && !txt.includes('Applies to new chats') && !txt.includes('Применится в новом чате');
        result.srcClean = !ctxSrc.includes('Gemini used in chat') && !ctxSrc.includes('Расход Gemini в чате') && !ctxSrc.includes('GeminiQuotaDeltaRow')
          && !ctxSrc.includes('max-h-44') && !ctxSrc.includes('32rem')
          && !menuSrc.includes('Applies to new chats') && !menuSrc.includes('Применится в новом чате') && !menuSrc.includes('renderNativeEffortFlyoutPanel');

        const inspectBtnGeometry = (rootEl, pEl, btnEl) => {
          if (!btnEl || !pEl) return { ok: false, reason: 'missing element' };
          const r = btnEl.getBoundingClientRect();
          const pr = pEl.getBoundingClientRect();
          const cs = getComputedStyle(btnEl);
          const pcs = getComputedStyle(pEl);
          const visible = cs.display !== 'none' && cs.visibility !== 'hidden' && pcs.display !== 'none' && pcs.visibility !== 'hidden';
          const sizeOk = r.width > 0 && r.height > 0;
          const inViewport = r.left >= -0.5 && r.top >= -0.5 && r.right <= window.innerWidth + 0.5 && r.bottom <= window.innerHeight + 0.5
            && pr.left >= -0.5 && pr.top >= -0.5 && pr.right <= window.innerWidth + 0.5 && pr.bottom <= window.innerHeight + 0.5;
          const inPanel = r.left >= pr.left - 0.5 && r.right <= pr.right + 0.5 && r.top >= pr.top - 0.5 && r.bottom <= pr.bottom + 0.5;
          return { ok: visible && sizeOk && inViewport && inPanel, rect: { x: r.x, y: r.y, w: r.width, h: r.height }, panel: { x: pr.x, y: pr.y, w: pr.width, h: pr.height }, visible, sizeOk, inViewport, inPanel };
        };
        result.baseCloseGeom = inspectBtnGeometry(wrapper, panel, closeBtn);
        result.baseInputGeom = inspectBtnGeometry(wrapper, panel, numInput);
        result.baseSwitchGeom = inspectBtnGeometry(wrapper, panel, swOn);
        result.basePanelWidth = panel ? Math.round(panel.getBoundingClientRect().width) : 0;
        result.baseInputHeight = numInput ? Math.round(numInput.getBoundingClientRect().height) : 0;

        // Mount a second flyout with advancedParameters=true AND near bottom of viewport to ensure footer still fits.
        if (wrapper.parentNode) wrapper.parentNode.removeChild(wrapper);
        const wrapper2 = document.createElement('div');
        const treeAdv = hub._AgavaModelSettingsFlyout({
          cm: { id: 'm2', label: 'deepseek-v4.1-flash-1214(cheapvibecode)', contextWindow: 750000, maxOutputTokens: 16384, supportsImages: true, advancedParameters: true, temperature: 0.5, topP: 0.9 },
          pos: { top: Math.max(8, window.innerHeight - 180), left: Math.max(8, Math.floor(window.innerWidth / 2) - 460), side: 'left' },
          onClose() {},
        });
        wrapper2.appendChild(mount(treeAdv, 0));
        document.body.appendChild(wrapper2);
        void wrapper2.offsetHeight;
        const panel2 = wrapper2.querySelector('[data-testid="agava-model-settings-flyout"]');
        const close2 = wrapper2.querySelector('[data-testid="agava-model-settings-close"]');
        result.advNoSaveCancel = !wrapper2.querySelector('[data-testid="agava-model-settings-save"]') && !wrapper2.querySelector('[data-testid="agava-model-settings-cancel"]');
        result.advCloseGeom = inspectBtnGeometry(wrapper2, panel2, close2);
        result.advFieldsPresent = Boolean(wrapper2.querySelector('[data-testid="agava-settings-advanced-fields"]'));
        result.advTempInput = Boolean(wrapper2.querySelector('[data-testid="agava-input-temp"]')) && Boolean(wrapper2.querySelector('[data-testid="agava-input-topP"]'));
        result.advPanelOpaque = panel2 ? isOpaque(getComputedStyle(panel2).backgroundColor) : false;
        if (wrapper2.parentNode) wrapper2.parentNode.removeChild(wrapper2);

        // Verify Custom API row with brand icon, Max effort fallback, native effort submenu, and pinned Orchestrator footer.
        const deepseekCm = {
          id: 'ds1', slug: 'bridge-ds1', label: 'deepseek-v4.1-flash-1214(cheapvibecode)', icon: 'deepseek', profileId: 'p1',
          contextWindow: 750000, maxOutputTokens: 8192, reasoningEffort: 'max', enabled: true, enabledInSelector: true,
          allowAsOrchestrator: true, allowAsExecutor: true,
          variants: [{ modelId: 'bridge-ds1', label: 'deepseek-v4.1-flash-1214(cheapvibecode)', effort: '', slot: 408, model: 'MODEL_PLACEHOLDER_M408', wireModel: 'MODEL_PLACEHOLDER_M408' }],
        };
        hub._setStateForTest({ ok: true, language: 'ru', hubMode: 'orchestrator', customModels: [deepseekCm], orchestrator: { orchestratorModelId: 'gemini-4-neon', executorModelId: 'bridge-ds1', executorEffort: 'high' } });
        const dsOpts = [
          { modelId: 'bridge-ds1-low', label: 'deepseek-v4.1-flash-1214(cheapvibecode) (Low)', value: 1408, model: 'MODEL_PLACEHOLDER_M408' },
          { modelId: 'bridge-ds1-high', label: 'deepseek-v4.1-flash-1214(cheapvibecode) (High)', value: 1412, model: 'MODEL_PLACEHOLDER_M412' },
          { modelId: 'bridge-ds1-max', label: 'deepseek-v4.1-flash-1214(cheapvibecode) (Max)', value: 1413, model: 'MODEL_PLACEHOLDER_M413' },
        ];
        const dsRowTree = hub._AgavaCustomModelMenuItem({ opt: dsOpts[2], cm: deepseekCm, modelOptions: dsOpts, selectedModel: null });
        const wrapDs = document.createElement('div');
        wrapDs.appendChild(mount(dsRowTree, 0));
        document.body.appendChild(wrapDs);
        result.dsHasBrandIcon = Boolean(wrapDs.querySelector('[data-agava-brand-icon="deepseek"]'));
        result.dsHasMaxLabel = (wrapDs.textContent || '').includes('Max');
        result.dsHasNativeEffortList = Boolean(wrapDs.querySelector('[data-testid="agava-custom-effort-list"]'));
        if (wrapDs.parentNode) wrapDs.parentNode.removeChild(wrapDs);

        const wrapFooter = document.createElement('div');
        wrapFooter.appendChild(mount(hub.renderOrchestratorFooter(), 0));
        document.body.appendChild(wrapFooter);
        result.footerHasOrch = Boolean(wrapFooter.querySelector('[data-testid="agava-orchestrator-footer"]'));
        result.footerHasIcon = Boolean(wrapFooter.querySelector('[data-agava-orchestrator-icon]'));
        result.footerHasPair = Boolean(wrapFooter.querySelector('[data-testid="agava-orchestrator-pair-badge"]'));
        result.footerSeparatorCount = wrapFooter.querySelectorAll('hr').length;
        if (wrapFooter.parentNode) wrapFooter.parentNode.removeChild(wrapFooter);

        // Execute really patched XBd with hideUpgradeBanner: true and confirm BOTH Orchestrator and View Usage exist in DOM.
        const prevReact = globalThis.React;
        const prevChrome = globalThis.chrome;
        const prevSub = globalThis.Sub_, prevSubTrig = globalThis.SubTrig_, prevSubCont = globalThis.SubCont_;
        const prevIcon = globalThis.Icon_, prevDefRoles = globalThis.DefRoles_, prevMEnum = globalThis.MEnum_;
        const prevHasG = globalThis.hasG_, prevGrpList = globalThis.grpList_;
        const xbdWrap = document.createElement('div');
        try {
          const ctxVal = { modelOptions: [], selectedModel: null, setSelectedModel() {} };
          globalThis.React = Object.assign({}, shim, {
            createContext: () => ({ Provider: (p) => shim.createElement(shim.Fragment, null, ...(p.children || [])) }),
            useContext: () => ctxVal,
            useCallback: (fn) => fn,
          });
          globalThis.chrome = { i18n: { getMessage: (k) => 'msg-' + k } };
          globalThis.Sub_ = (p) => shim.createElement('div', p, ...(p.children || []));
          globalThis.SubTrig_ = (p) => shim.createElement('div', p, ...(p.children || []));
          globalThis.SubCont_ = (p) => shim.createElement('div', p, ...(p.children || []));
          globalThis.Icon_ = () => shim.createElement('span', null);
          globalThis.DefRoles_ = { orchestrators: [], executors: [] };
          globalThis.MEnum_ = { Model: { UNSPECIFIED: 0 } };
          globalThis.sj = (c) => ({ className: c });
          globalThis.hasG_ = false;
          globalThis.grpList_ = [];
          runPatchedXbd();
          globalThis.__agavaSmokeHub._setStateForTest({ ok: true, language: 'ru', hideUpgradeBanner: true, uiSettings: { hideUpgradeBanner: true }, customModels: [], orchestrator: { orchestratorModelId: 'gemini-4-neon', executorModelId: 'bridge-ds1', executorEffort: 'high' } });
          const xbdTree = globalThis.__agavaSmokeXBd(null, true, null, { name: 'Pro' }, true);
          xbdWrap.appendChild(mount(xbdTree, 0));
          document.body.appendChild(xbdWrap);
          const xbdTxt = xbdWrap.textContent || '';
          result.patchedXbdHasOrch = Boolean(xbdWrap.querySelector('[data-testid="model-selector-orchestrator"]'));
          result.patchedXbdHasOrchIcon = Boolean(xbdWrap.querySelector('[data-agava-orchestrator-icon]'));
          result.patchedXbdHasViewUsage = Boolean(xbdWrap.querySelector('[data-testid="model-selector-view-usage"]')) && xbdTxt.includes('View Usage');
          result.patchedXbdHidesUpgrade = !xbdTxt.includes('Upgrade to AI Ultra') && !xbdWrap.querySelector('[data-testid="model-selector-plan-footer"]') && !xbdWrap.querySelector('[data-testid="model-selector-upgrade-banner"]');
          result.patchedXbdSeparators = xbdWrap.querySelectorAll('hr').length;
        } finally {
          if (xbdWrap.parentNode) xbdWrap.parentNode.removeChild(xbdWrap);
          globalThis.React = prevReact;
          globalThis.chrome = prevChrome;
          globalThis.Sub_ = prevSub; globalThis.SubTrig_ = prevSubTrig; globalThis.SubCont_ = prevSubCont;
          globalThis.Icon_ = prevIcon; globalThis.DefRoles_ = prevDefRoles; globalThis.MEnum_ = prevMEnum;
          globalThis.hasG_ = prevHasG; globalThis.grpList_ = prevGrpList;
          delete globalThis.__agavaSmokeXBd; delete globalThis.__agavaSmokeHub;
        }

        // === Task 1 & Task 2 & Task 3 extended smoke checks ===
        globalThis.ReactDOM = { createPortal: (n, target) => ({ __portal: true, node: n, target }) };
        let menuPopup = null;
        const prevUseContext = shim.useContext;
        const prevDPl = D.Pl, prevDIj = D.ij, prevDPcb = D.pCb, prevDJ = D.J, prevDBX = D.BX;
        try {
          menuPopup = document.createElement('div');
          menuPopup.className = 'agy-overlay surface-glass animate-slideIn';
          menuPopup.style.cssText = 'position:fixed;left:560px;top:70px;width:300px;height:420px;overflow:visible;padding:4px;background:rgb(24,24,28);border:1px solid rgb(58,58,68);box-sizing:border-box;';
          document.body.appendChild(menuPopup);

          const settingsTree = hub._AgavaModelSettingsFlyout({
            cm: { id: 'm1', label: 'Kimi K3.2 Flash', contextWindow: 256000, maxOutputTokens: 8192, supportsImages: true, advancedParameters: false },
            pos: { top: 90, left: 280, localTop: 20, side: 'left', menuEl: menuPopup, canMountInMenu: true },
            onClose() {},
          });
          menuPopup.appendChild(mount(settingsTree, 0));
          void menuPopup.offsetHeight;
          const syncPanel = menuPopup.querySelector('[data-testid="agava-model-settings-flyout"]');
          result.settingsInMenuPopup = Boolean(syncPanel) && syncPanel.getAttribute('data-sync-container') === 'menu-popup';
          result.settingsPanelWidth = syncPanel ? Math.round(syncPanel.getBoundingClientRect().width) : 0;
          result.settingsPanelTransition = syncPanel ? getComputedStyle(syncPanel).transitionDuration : '';
          result.settingsNoFooterButtons = Boolean(syncPanel)
            && !syncPanel.querySelector('[data-testid="agava-model-settings-save"]')
            && !syncPanel.querySelector('[data-testid="agava-model-settings-cancel"]')
            && !syncPanel.querySelector('[data-testid="agava-model-settings-footer"]');
          const syncClose = syncPanel && syncPanel.querySelector('[data-testid="agava-model-settings-close"]');
          const syncInput = syncPanel && syncPanel.querySelector('[data-testid="agava-input-cw"]');
          const syncSw = syncPanel && syncPanel.querySelector('[data-testid="agava-switch-images"]');
          const syncSwRect = syncSw ? syncSw.getBoundingClientRect() : { width: 0, height: 0 };
          result.settingsSwitchSize = { w: Math.round(syncSwRect.width), h: Math.round(syncSwRect.height) };
          result.settingsCloseGeom = inspectBtnGeometry(menuPopup, syncPanel, syncClose);
          result.settingsInputGeom = inspectBtnGeometry(menuPopup, syncPanel, syncInput);
          let reachedMenuPopup = 0;
          const onMenuClick = () => { reachedMenuPopup += 1; };
          menuPopup.addEventListener('click', onMenuClick);
          if (syncSw) syncSw.dispatchEvent(new MouseEvent('click', { bubbles: true }));
          menuPopup.removeEventListener('click', onMenuClick);
          result.settingsClickBubblesToRoot = reachedMenuPopup === 1;
          // Measure exact outer-border-to-outer-border left flyout gap (6px) after disabling entrance animations.
          if (syncPanel) {
            menuPopup.style.animation = 'none';
            menuPopup.style.transform = 'none';
            syncPanel.style.animation = 'none';
            syncPanel.style.transition = 'none';
            syncPanel.style.transform = 'none';
            void menuPopup.offsetHeight;
            result.settingsLeftGapPx = Math.round((menuPopup.getBoundingClientRect().left - syncPanel.getBoundingClientRect().right) * 10) / 10;
          }
          menuPopup.innerHTML = '';

          let bxDepth = 0;
          const strictCtx = {
            modelOptions: [],
            selectedModel: { modelId: 'gemini-pro-orchestrator-neon', label: 'Orchestrator', value: 537 },
            setSelectedModel(opt) { result.customSelectedOpt = opt; },
            orchestratorPick: { model: 103, select(v) { result.orchSelectedValue = v; } },
            userStatus: { cascadeModelConfigData: { groupedModels: { 'gemini-4-neon': { defaultThinkingSuffix: 'medium' }, 'gemini-4-carbon': { defaultThinkingSuffix: 'medium' } } } },
          };
          const prefWrites = [];
          const settingsStoreMock = {
            getState: () => ({
              getPrefValue: (k) => (k === 'orchestratorModel' ? 103 : 1412),
              setPrefValue: (k, v) => prefWrites.push({ k, v }),
              setPrefValues: (obj) => prefWrites.push(obj),
            }),
          };
          const SETTINGS_CTX = { __settings: settingsStoreMock };
          shim.useContext = (c) => (c === SETTINGS_CTX ? settingsStoreMock : null);
          D.Pl = SETTINGS_CTX;
          D.ij = { ORCHESTRATOR_MODEL: 'orchestratorModel', ORCHESTRATOR_EXECUTOR_MODEL: 'orchestratorExecutorModel' };
          D.pCb = (p) => ({ __portal: true, node: p.children, target: document.body });
          D.J = { Model: { UNSPECIFIED: 0 } };
          D.BX = () => {
            if (bxDepth <= 0) throw new Error('Invalid hook call: D.BX outside render');
            return strictCtx;
          };

          const customCm = {
            id: 'ds1', slug: 'bridge-ds1', label: 'deepseek-v4.1-flash-1214(cheapvibecode)', icon: 'deepseek',
            contextWindow: 750000, maxOutputTokens: 8192, reasoningEffort: 'max', enabled: true, enabledInSelector: true,
            allowAsOrchestrator: true, allowAsExecutor: true,
            thinkingSlots: { low: 410, high: 412, max: 413 },
            variants: [
              { modelId: 'bridge-ds1-low', label: 'deepseek-v4.1-flash-1214(cheapvibecode) (Low)', effort: 'low', slot: 410, model: 'MODEL_PLACEHOLDER_M410', wireModel: 'MODEL_PLACEHOLDER_M410' },
              { modelId: 'bridge-ds1-high', label: 'deepseek-v4.1-flash-1214(cheapvibecode) (High)', effort: 'high', slot: 412, model: 'MODEL_PLACEHOLDER_M412', wireModel: 'MODEL_PLACEHOLDER_M412' },
              { modelId: 'bridge-ds1-max', label: 'deepseek-v4.1-flash-1214(cheapvibecode) (Max)', effort: 'max', slot: 413, model: 'MODEL_PLACEHOLDER_M413', wireModel: 'MODEL_PLACEHOLDER_M413' },
            ],
          };
          const realCustomOpts = [
            { modelId: 'bridge-ds1-low', label: 'deepseek-v4.1-flash-1214(cheapvibecode) (Low)', value: 1410, model: 'MODEL_PLACEHOLDER_M410' },
            { modelId: 'bridge-ds1-high', label: 'deepseek-v4.1-flash-1214(cheapvibecode) (High)', value: 1412, model: 'MODEL_PLACEHOLDER_M412' },
            { modelId: 'bridge-ds1-max', label: 'deepseek-v4.1-flash-1214(cheapvibecode) (Max)', value: 1413, model: 'MODEL_PLACEHOLDER_M413' },
          ];
          strictCtx.modelOptions = realCustomOpts;
          const postedBodies = [];
          globalThis.fetch = function (url, init) {
            if (init && init.body) postedBodies.push({ url: String(url), body: JSON.parse(init.body) });
            return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, customModels: [customCm], orchestrator: {} }) });
          };
          hub._setStateForTest({
            ok: true, language: 'ru', hubMode: 'orchestrator', customModels: [customCm],
            orchestrator: { orchestratorModelId: 'gemini-4-neon', orchestratorEffort: 'low', executorModelId: 'bridge-ds1', executorEffort: 'high' },
          });

          bxDepth++;
          let customRowTree;
          try {
            customRowTree = hub._AgavaCustomModelMenuItem({ opt: realCustomOpts[2], cm: customCm, modelOptions: realCustomOpts, selectedModel: strictCtx.selectedModel });
          } finally { bxDepth--; }

          function findVirtual(node, pred, out) {
            out = out || [];
            if (!node || typeof node !== 'object') return out;
            if (Array.isArray(node)) { for (const c of node) findVirtual(c, pred, out); return out; }
            if (node.__portal) { findVirtual(node.__portal, pred, out); return out; }
            if (node.props && pred(node)) out.push(node);
            for (const ch of (node.children || [])) findVirtual(ch, pred, out);
            return out;
          }

          const triggerNode = findVirtual(customRowTree, (n) => typeof n.props.onDesktopClick === 'function')[0];
          result.customRowTriggerFound = Boolean(triggerNode);
          if (triggerNode) {
            bxDepth = 0;
            triggerNode.props.onDesktopClick();
            result.customClickSelected = result.customSelectedOpt === realCustomOpts[2];
            await new Promise((r) => setTimeout(r, 10));
            result.customClickModeDirect = postedBodies.some((b) => b.url.includes('/__agava_hub__/mode') && b.body && b.body.mode === 'direct');
          }
          const effOptNode = findVirtual(customRowTree, (n) => n.props && n.props['data-testid'] === 'model-selector-effort-option-row')[0];
          result.customEffortOptFound = Boolean(effOptNode);
          if (effOptNode) {
            result.customSelectedOpt = null;
            let prevented = false;
            bxDepth = 0;
            effOptNode.props.onClick({ preventDefault() { prevented = true; } });
            result.customEffortSelected = Boolean(result.customSelectedOpt) && realCustomOpts.includes(result.customSelectedOpt);
            result.customEffortNotPrevented = prevented === false;
          }

          const stockOpts = [
            { modelId: 'gemini-4-neon-low', label: 'Gemini Neon (Low)', value: 101 },
            { modelId: 'gemini-4-neon-medium', label: 'Gemini Neon (Medium)', value: 102 },
            { modelId: 'gemini-4-neon-high', label: 'Gemini Neon (High)', value: 103 },
            { modelId: 'gemini-4-carbon-low', label: 'Gemini Carbon (Low)', value: 111 },
            { modelId: 'gemini-4-carbon-medium', label: 'Gemini Carbon (Medium)', value: 112 },
            { modelId: 'gemini-4-carbon-high', label: 'Gemini Carbon (High)', value: 113 },
          ];
          strictCtx.modelOptions = stockOpts.concat(realCustomOpts);
          bxDepth++;
          let orchTree;
          try { orchTree = hub._AgavaOrchestratorMenuItem({}); } finally { bxDepth--; }
          const orchHost = document.createElement('div');
          orchHost.style.cssText = 'position:fixed;left:560px;top:70px;width:340px;height:440px;';
          menuPopup.appendChild(orchHost);
          orchHost.appendChild(mount(orchTree, 0));
          void orchHost.offsetHeight;

          const scrollEl = orchHost.querySelector('[data-testid="agava-role-scroll-list"]');
          result.orchScrollHiddenX = scrollEl ? getComputedStyle(scrollEl).overflowX === 'hidden' && scrollEl.scrollWidth <= scrollEl.clientWidth : false;
          const allEffLists = Array.from(document.querySelectorAll('[data-testid="agava-role-effort-list"]'));
          result.orchPortaledEffortLists = allEffLists.length;
          result.orchEffortOutsideScroll = allEffLists.length > 0 && allEffLists.every((el) => (!scrollEl || !scrollEl.contains(el)) && el.getBoundingClientRect().width > 0);
          const activeRoleRow = orchHost.querySelector('[data-testid="agava-role-model-item"][data-selected="true"]');
          result.orchActiveHasCheck = Boolean(activeRoleRow && activeRoleRow.querySelector('[data-testid="agava-role-active-check"]'));
          result.orchActiveText = activeRoleRow ? activeRoleRow.textContent : '';
          const allRoleRows = Array.from(orchHost.querySelectorAll('[data-testid="agava-role-model-item"]'));
          const carbonRow = allRoleRows.find((r) => (r.textContent || '').includes('Gemini Carbon'));
          result.orchCarbonText = carbonRow ? carbonRow.textContent : '';
          const dsRoleRow = allRoleRows.find((r) => (r.textContent || '').includes('deepseek'));
          result.orchDsText = dsRoleRow ? dsRoleRow.textContent : '';
          const activeChip = orchHost.querySelector('[data-testid="agava-role-context-chip"][aria-pressed="true"]');
          result.orchActiveChipBg = activeChip ? getComputedStyle(activeChip).backgroundColor : '';
          result.orchActiveChipPink = activeChip ? (isPinkish(getComputedStyle(activeChip).backgroundColor) || isPinkish(getComputedStyle(activeChip).borderColor)) : false;
          const activeTabBtn = orchHost.querySelector('[data-role-tab="orchestrator"]');
          result.orchActiveTabPink = activeTabBtn ? isPinkish(getComputedStyle(activeTabBtn).borderColor) : false;
          const activeCheckSvg = orchHost.querySelector('[data-testid="agava-role-active-check"]');
          result.orchActiveCheckPink = activeCheckSvg ? isPinkish(getComputedStyle(activeCheckSvg).color) : false;
          result.orchActiveRowPink = activeRoleRow ? isPinkish(getComputedStyle(activeRoleRow).backgroundColor) : false;

          const roleItemVNodes = findVirtual(orchTree, (n) => n.props && typeof n.props.onPick === 'function');
          const neonVNode = roleItemVNodes.find((n) => n.props.item && n.props.item.label === 'Gemini Neon') || roleItemVNodes[0];
          if (neonVNode) {
            const variants = neonVNode.props.item.variants || [];
            const highV = variants.find((v) => v.effort === 'high' && v.opt && v.opt.value === 103) || variants.find((v) => v.effort === 'high') || variants[0];
            bxDepth = 0;
            neonVNode.props.onPick('orchestrator', highV.opt, neonVNode.props.item.cm || null, highV.effort);
            result.roleEffortSavedPref = prefWrites.length > 0;
            result.roleEffortSelectedPick = result.orchSelectedValue === highV.opt.value;
          }

          // === Uniform gap constants and D.RM offset props ===
          result.gapConstsOk = hub.SUBPANEL_GAP_PX === 6 && hub.SUBPANEL_RM_OFFSET === 11
            && hub.ORCH_SUBPANEL_RM_OFFSET === 13 && hub.LEFT_FLYOUT_CSS_OFFSET === 7;
          const orchSubVNodes = findVirtual(orchTree, (n) => n.props && n.props['data-testid'] === 'agava-orchestrator-submenu');
          result.orchSubVNodeOk = orchSubVNodes.length === 1
            && orchSubVNodes[0].props.offset === 11
            && orchSubVNodes[0].props.style && orchSubVNodes[0].props.style.height === 'auto'
            && orchSubVNodes[0].props.style.minHeight === 0
            && typeof orchSubVNodes[0].props.style.maxHeight === 'string'
            && (orchSubVNodes[0].props.style.maxHeight.indexOf('min(440px') === 0 || orchSubVNodes[0].props.style.maxHeight.indexOf('min(640px') === 0);
          const roleItemNodes = findVirtual(orchTree, (n) => typeof n.type === 'function' && n.props && n.props.item && n.props.onPick);
          let roleEffVNodes = [];
          for (const rn of roleItemNodes.slice(0, 4)) {
            try {
              bxDepth++;
              const renderedItem = hub._AgavaRoleModelItem(Object.assign({}, rn.props));
              roleEffVNodes = roleEffVNodes.concat(findVirtual(renderedItem, (n) => n.props && n.props['data-testid'] === 'agava-role-effort-list'));
            } catch (_) {} finally { bxDepth--; }
          }
          result.roleEffOffsetsOk = roleEffVNodes.length > 0 && roleEffVNodes.every((n) => n.props.offset === 13);

          // Render custom effort list inside D.ZM via mount to inspect rendered props or deep invoke D.RM children.
          // customRowTree -> D.ZM vnode props children or node.children contain submenu vnode.
          const customEffVNodes = findVirtual(customRowTree, (n) => n.props && n.props['data-testid'] === 'agava-custom-effort-list');
          result.customEffOffsetsOk = customEffVNodes.length === 1 && customEffVNodes[0].props.offset === 11;

          // === Orchestrator fixed height across tabs + no right-edge clipping (Fixes 3 & 4) ===
          const execTabBtn = orchHost.querySelector('[data-role-tab="executor"]');
          const orchTabTopBefore = activeTabBtn ? activeTabBtn.getBoundingClientRect().top : 0;
          const scrollHBefore = scrollEl ? scrollEl.getBoundingClientRect().height : 0;
          if (execTabBtn) execTabBtn.click();
          await new Promise((r) => setTimeout(r, 20));
          const scrollHAfter = scrollEl ? scrollEl.getBoundingClientRect().height : 0;
          const orchTabTopAfter = activeTabBtn ? activeTabBtn.getBoundingClientRect().top : 0;
          result.orchSmallScrollOk = Boolean(scrollEl)
            && getComputedStyle(scrollEl).overflowY === 'hidden'
            && scrollEl.scrollHeight <= scrollEl.clientHeight
            && scrollHBefore > 0
            && scrollHAfter > 0
            && Math.abs(orchTabTopAfter - orchTabTopBefore) <= 1;
          result.orchSmallHeightPx = Math.round(scrollHBefore);
          if (activeTabBtn) activeTabBtn.click();
          await new Promise((r) => setTimeout(r, 20));
          const panelRect = orchHost.getBoundingClientRect();
          const rowItems = Array.from(orchHost.querySelectorAll('[data-testid="agava-role-model-item"]'));
          result.orchNoRightClip = rowItems.length > 0 && rowItems.every((row) => {
            const eff = row.querySelector('[data-testid="agava-role-effort-label"]') || row.lastElementChild;
            if (!eff) return true;
            return eff.getBoundingClientRect().right <= panelRect.right + 1.5;
          });

          // === Fix B + Fix D: Google Web separate section, clickability, role groups, compact role rows ===
          try {
            const prevHubStForWeb = hub._getState();
            const webCmPlain = {
              id: 'gemini-web-fast', slug: 'bridge-gemini-web-fast', model: 'gemini-web-fast', label: 'Fast (Web)', source: 'gemini-web',
              enabled: true, enabledInSelector: true, allowAsOrchestrator: true, allowAsExecutor: true,
              slot: 820, thinkingSlots: {},
              variants: [{ modelId: 'bridge-gemini-web-fast', label: 'Fast (Web)', effort: '', slot: 820, model: 'MODEL_PLACEHOLDER_M820', wireModel: 'MODEL_PLACEHOLDER_M820' }],
            };
            const webCmEff = {
              id: 'gemini-web-neon', slug: 'bridge-gemini-web-neon', model: 'gemini-web-neon', label: 'Gemini Neon (Web)', source: 'gemini-web',
              enabled: true, enabledInSelector: true, allowAsOrchestrator: true, allowAsExecutor: true,
              slot: 821, thinkingSlots: { low: 822, high: 823 }, reasoningEffort: 'high', webEfforts: ['low', 'high'],
              variants: [
                { modelId: 'bridge-gemini-web-neon-low', label: 'Gemini Neon (Web) (Low)', effort: 'low', slot: 822, model: 'MODEL_PLACEHOLDER_M822', wireModel: 'MODEL_PLACEHOLDER_M822' },
                { modelId: 'bridge-gemini-web-neon-high', label: 'Gemini Neon (Web) (High)', effort: 'high', slot: 823, model: 'MODEL_PLACEHOLDER_M823', wireModel: 'MODEL_PLACEHOLDER_M823' },
              ],
            };
            const realWebPlain = { modelId: 'bridge-gemini-web-fast', label: 'Fast (Web)', value: 1820, model: 'MODEL_PLACEHOLDER_M820' };
            const realWebLow = { modelId: 'bridge-gemini-web-neon-low', label: 'Gemini Neon (Web) (Low)', value: 1822, model: 'MODEL_PLACEHOLDER_M822' };
            const realWebHigh = { modelId: 'bridge-gemini-web-neon-high', label: 'Gemini Neon (Web) (High)', value: 1823, model: 'MODEL_PLACEHOLDER_M823' };
            const webModelOpts = [realWebPlain, realWebLow, realWebHigh];
            strictCtx.modelOptions = stockOpts.concat(realCustomOpts, webModelOpts);
            const prevFetchWeb = globalThis.fetch;
            globalThis.fetch = function (url, init) {
              if (init && init.body) postedBodies.push({ url: String(url), body: JSON.parse(init.body) });
              return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, customModels: [customCm, webCmPlain, webCmEff], orchestrator: {} }) });
            };
            const webState = {
              ok: true, language: 'en', hubMode: 'orchestrator',
              customModels: [customCm, webCmPlain, webCmEff],
              orchestrator: { orchestratorModelId: 'bridge-gemini-web-neon', orchestratorEffort: 'high', executorModelId: 'bridge-ds1', executorEffort: 'high' },
            };
            hub._setStateForTest(webState);
            await new Promise((r) => setTimeout(r, 15));
            hub._setStateForTest(webState);

            let menuBodyTree;
            bxDepth++;
            try { menuBodyTree = hub._AgavaMenuBody({ q: [] }); } finally { bxDepth--; }
            const webSections = findVirtual(menuBodyTree, (n) => n.props && n.props['data-testid'] === 'agava-google-web-section');
            result.webSectionPresent = webSections.length === 1;
            const webSectionRows = webSections.length ? findVirtual(webSections[0], (n) => n.props && n.props.cm && n.props.cm.source === 'gemini-web') : [];
            result.webSectionHasLabels = webSections.length ? findVirtual(webSections[0], (n) => Array.isArray(n.children) && n.children.includes('Google Web')).length > 0 : false;
            const customListNodes = findVirtual(menuBodyTree, (n) => (n.props && n.props.key === 'agava-custom-list'));
            const customListWebCount = customListNodes.reduce((acc, n) => acc + findVirtual(n, (c) => c.props && c.props.cm && c.props.cm.source === 'gemini-web').length, 0);
            result.webSeparatedFromCustom = webSectionRows.length === 2 && customListWebCount === 0;

            // Task 2: Measure exact section-heading -> first-row vertical spacing in main Model menu
            const spHost = document.createElement('div');
            spHost.style.cssText = 'position:fixed;left:40px;top:40px;width:288px;padding:4px;box-sizing:border-box;';
            spHost.appendChild(mount(menuBodyTree, 0));
            document.body.appendChild(spHost);
            try {
              const cHead = spHost.querySelector('[data-testid="agava-custom-section-heading"]');
              const cSec = spHost.querySelector('[data-testid="agava-custom-api-section"]');
              const cRow = cSec ? cSec.querySelector('[data-testid="agava-custom-model-row"]') : null;
              const wHead = spHost.querySelector('[data-testid="agava-web-section-heading"]');
              const wSec = spHost.querySelector('[data-testid="agava-google-web-section"]');
              const wRow = wSec ? wSec.querySelector('[data-testid="agava-custom-model-row"]') : null;
              const customGap = (cHead && cRow) ? Math.round((cRow.getBoundingClientRect().top - cHead.getBoundingClientRect().bottom) * 10) / 10 : -1;
              const webGap = (wHead && wRow) ? Math.round((wRow.getBoundingClientRect().top - wHead.getBoundingClientRect().bottom) * 10) / 10 : -1;
              result.menuSectionSpacing = { customGap, webGap, delta: Math.abs(customGap - webGap), ok: customGap >= 0 && webGap >= 0 && Math.abs(customGap - webGap) <= 1 };
            } finally {
              if (spHost.parentNode) spHost.parentNode.removeChild(spHost);
            }

            let plainRowTree, effRowTree;
            bxDepth++;
            try {
              plainRowTree = hub._AgavaCustomModelMenuItem({ opt: realWebPlain, cm: webCmPlain, modelOptions: strictCtx.modelOptions, selectedModel: null });
              effRowTree = hub._AgavaCustomModelMenuItem({ opt: realWebHigh, cm: webCmEff, modelOptions: strictCtx.modelOptions, selectedModel: null });
            } finally { bxDepth--; }

            const findWithIconProp = (node, pred, out) => {
              out = out || [];
              if (!node || typeof node !== 'object') return out;
              if (Array.isArray(node)) { for (const c of node) findWithIconProp(c, pred, out); return out; }
              if (node.props && pred(node)) out.push(node);
              for (const ch of (node.children || [])) findWithIconProp(ch, pred, out);
              if (node.props && node.props.icon && typeof node.props.icon === 'object') findWithIconProp(node.props.icon, pred, out);
              return out;
            };
            result.webIconNotSettings = findWithIconProp(plainRowTree, (n) => n.props && n.props['data-testid'] === 'agava-model-icon-settings-btn').length === 0
              && findWithIconProp(plainRowTree, (n) => n.props && n.props['data-testid'] === 'agava-web-model-icon').length === 1
              && findWithIconProp(effRowTree, (n) => n.props && n.props['data-testid'] === 'agava-model-icon-settings-btn').length === 0
              && findWithIconProp(effRowTree, (n) => n.props && n.props['data-testid'] === 'agava-web-model-icon').length === 1;

            result.customSelectedOpt = null;
            const plainClickNode = findVirtual(plainRowTree, (n) => typeof (n.props && n.props.onClick) === 'function' && n.props && n.props['data-testid'] === 'agava-custom-model-row')[0];
            if (plainClickNode) { bxDepth = 0; plainClickNode.props.onClick({ preventDefault() {} }); }
            const plainPicked = result.customSelectedOpt;
            result.webPlainClickValid = Boolean(plainPicked && plainPicked._agavaSynthetic !== true
              && (plainPicked.value === 1820 || plainPicked.model === 'MODEL_PLACEHOLDER_M820' || plainPicked.modelId === 'bridge-gemini-web-fast'));

            result.customSelectedOpt = null;
            const effTrigger = findVirtual(effRowTree, (n) => n.props && typeof n.props.onDesktopClick === 'function')[0];
            if (effTrigger) { bxDepth = 0; effTrigger.props.onDesktopClick(); }
            const effPicked = result.customSelectedOpt;
            result.webEffTriggerValid = Boolean(effPicked && effPicked._agavaSynthetic !== true && webModelOpts.includes(effPicked));

            result.customSelectedOpt = null;
            const effOptNodes = findVirtual(effRowTree, (n) => n.props && n.props['data-testid'] === 'model-selector-effort-option-row');
            const highEffNode = effOptNodes.find((n) => findVirtual(n, (c) => c.props && c.props['data-effort'] === 'high').length > 0) || effOptNodes[0];
            if (highEffNode) { bxDepth = 0; highEffNode.props.onClick({ preventDefault() {} }); }
            result.webEffItemValid = Boolean(result.customSelectedOpt && result.customSelectedOpt._agavaSynthetic !== true && webModelOpts.includes(result.customSelectedOpt));

            strictCtx.modelOptions = stockOpts.concat(realCustomOpts, webModelOpts);
            bxDepth++;
            let webOrchTree;
            try { webOrchTree = hub._AgavaOrchestratorMenuItem({}); } finally { bxDepth--; }
            const webRoleItems = findVirtual(webOrchTree, (n) => n.props && n.props.item && n.props.item.cm && n.props.item.cm.source === 'gemini-web');
            const webHeadingNodes = findVirtual(webOrchTree, (n) => n.key === 'agava-web-heading' || (n.props && n.props.key === 'agava-web-heading'));
            result.webRoleGroupOk = webHeadingNodes.length === 1 && webRoleItems.length === 2;

            const webOrchHost = document.createElement('div');
            webOrchHost.style.cssText = 'position:fixed;left:560px;top:40px;width:340px;height:440px;';
            document.body.appendChild(webOrchHost);
            try {
              webOrchHost.appendChild(mount(webOrchTree, 0));
              void webOrchHost.offsetHeight;
              const webRowsDom = Array.from(webOrchHost.querySelectorAll('[data-testid="agava-role-model-item"]'));
              result.webRoleRowCompact = webRowsDom.length >= 2 && webRowsDom.every((r) => {
                const cs = getComputedStyle(r);
                const h = r.getBoundingClientRect().height;
                return (r.style.height === '26px' || h <= 28.5) && parseFloat(cs.fontWeight) <= 400;
              });
              const wsEl = webOrchHost.querySelector('[data-testid="agava-role-scroll-list"]');
              const gapAfter = (headEl) => {
                if (!headEl || !headEl.nextElementSibling) return -1;
                return Math.round((headEl.nextElementSibling.getBoundingClientRect().top - headEl.getBoundingClientRect().bottom) * 10) / 10;
              };
              const oStockGap = gapAfter(webOrchHost.querySelector('[data-testid="agava-orch-stock-heading"]'));
              const oCustomGap = gapAfter(webOrchHost.querySelector('[data-testid="agava-orch-custom-heading"]'));
              const oWebGap = gapAfter(webOrchHost.querySelector('[data-testid="agava-orch-web-heading"]'));
              result.orchSectionSpacing = {
                oStockGap, oCustomGap, oWebGap,
                ok: oStockGap >= 0 && oCustomGap >= 0 && oWebGap >= 0
                  && Math.abs(oStockGap - oCustomGap) <= 1
                  && Math.abs(oCustomGap - oWebGap) <= 1
                  && Math.abs(oStockGap - oWebGap) <= 1,
              };
              const wsTopBefore = wsEl ? wsEl.getBoundingClientRect().top : 0;
              const wsBefore = wsEl ? wsEl.getBoundingClientRect().height : 0;
              const wExecTab = webOrchHost.querySelector('[data-role-tab="executor"]');
              if (wExecTab) wExecTab.click();
              await new Promise((r) => setTimeout(r, 20));
              const wsTopAfter = wsEl ? wsEl.getBoundingClientRect().top : 0;
              const wsAfter = wsEl ? wsEl.getBoundingClientRect().height : 0;
              result.webRoleTabStable = wsBefore > 0 && wsAfter > 0 && Math.abs(wsTopAfter - wsTopBefore) <= 1 && getComputedStyle(wsEl).overflowY === 'hidden';
            } finally {
              if (webOrchHost.parentNode) webOrchHost.parentNode.removeChild(webOrchHost);
            }

            globalThis.fetch = prevFetchWeb;
            hub._setStateForTest(prevHubStForWeb);
            strictCtx.modelOptions = stockOpts.concat(realCustomOpts);
          } catch (webErr) {
            result.webFixError = String((webErr && webErr.stack) || webErr);
          }

          const prevModelOptions = strictCtx.modelOptions;
          let largeHost = null;
          try {
            const manyStock = [];
            for (let i = 0; i < 40; i++) {
              manyStock.push({ modelId: 'gemini-4-neon-low-' + i, label: 'Model ' + i + ' (Low)', value: 5000 + i * 3 });
              manyStock.push({ modelId: 'gemini-4-neon-medium-' + i, label: 'Model ' + i + ' (Medium)', value: 5001 + i * 3 });
              manyStock.push({ modelId: 'gemini-4-neon-high-' + i, label: 'Model ' + i + ' (High)', value: 5002 + i * 3 });
            }
            strictCtx.modelOptions = manyStock;
            bxDepth++;
            let largeTree;
            try { largeTree = hub._AgavaOrchestratorMenuItem({}); } finally { bxDepth--; }
            largeHost = document.createElement('div');
            largeHost.style.cssText = 'position:fixed;left:900px;top:40px;width:340px;height:auto;overflow:visible;';
            document.body.appendChild(largeHost);
            largeHost.appendChild(mount(largeTree, 0));
            void largeHost.offsetHeight;
            const largeScroll = largeHost.querySelector('[data-testid="agava-role-scroll-list"]');
            const lcs = largeScroll ? getComputedStyle(largeScroll) : null;
            const lh = largeScroll ? largeScroll.getBoundingClientRect().height : 0;
            result.orchLargeScrollOk = Boolean(largeScroll)
              && lh <= Math.min(440, window.innerHeight - 200) + 0.5 && lh >= Math.min(440, window.innerHeight - 200) - 8
              && largeScroll.scrollHeight > largeScroll.clientHeight + 10
              && lcs.overflowY === 'auto'
              && lcs.overflowX === 'hidden';
            result.orchLargeHeightPx = Math.round(lh * 10) / 10;
          } finally {
            strictCtx.modelOptions = prevModelOptions;
            if (largeHost && largeHost.parentNode) largeHost.parentNode.removeChild(largeHost);
          }

          // === AGAVA 3.1.0: Compact v3.0.0 panel, no scrollbar on 7-8 models, scrollbar on 16+, stable tabs, no right clip ===
          try {
            const prevCms = (hub._getState() && hub._getState().customModels) || [];
            const prevSt = hub._getState();
            const prevOpts = strictCtx.modelOptions;
            const prevUseState3 = shim.useState;

            const makeCustomFixture = (count, prefix, roleMask) => {
              const cms = [];
              const opts = [];
              for (let ci = 0; ci < count; ci++) {
                const slugId = prefix + '-cm-' + ci;
                const cm = {
                  id: slugId, slug: 'bridge-' + slugId, model: slugId, label: (prefix === 'web' ? 'Gemini Web M' : 'Custom Model ') + ci,
                  source: prefix === 'web' ? 'gemini-web' : 'custom', profileName: 'Prov',
                  enabled: true, enabledInSelector: true,
                  allowAsOrchestrator: roleMask !== 'exec', allowAsExecutor: roleMask !== 'orch',
                  slot: 900 + ci, thinkingSlots: { low: 2000 + ci * 4, high: 2001 + ci * 4 }, reasoningEffort: 'high',
                  variants: [
                    { modelId: 'bridge-' + slugId + '-low', label: 'Label (Low)', effort: 'low', slot: 2000 + ci * 4, model: 'MODEL_PLACEHOLDER_M' + (2000 + ci * 4), wireModel: 'MODEL_PLACEHOLDER_M' + (2000 + ci * 4) },
                    { modelId: 'bridge-' + slugId + '-high', label: 'Label (High)', effort: 'high', slot: 2001 + ci * 4, model: 'MODEL_PLACEHOLDER_M' + (2001 + ci * 4), wireModel: 'MODEL_PLACEHOLDER_M' + (2001 + ci * 4) },
                  ],
                };
                cms.push(cm);
                opts.push({ modelId: cm.variants[0].modelId, label: cm.label + ' (Low)', value: 9000 + ci * 4, model: cm.variants[0].model });
                opts.push({ modelId: cm.variants[1].modelId, label: cm.label + ' (High)', value: 9001 + ci * 4, model: cm.variants[1].model });
              }
              return { cms, opts };
            };

            const buildStockFixture = (count) => {
              const baseNames = ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-helium', 'gemini-4-argon'];
              const opts = [];
              for (let si = 0; si < count; si++) {
                const b = baseNames[si % baseNames.length] + (si >= 4 ? '-' + Math.floor(si / 4) : '');
                opts.push({ modelId: b + '-low', label: 'Stock ' + si + ' (Low)', value: 300 + si * 10 });
                opts.push({ modelId: b + '-medium', label: 'Stock ' + si + ' (Medium)', value: 301 + si * 10 });
                opts.push({ modelId: b + '-high', label: 'Stock ' + si + ' (High)', value: 302 + si * 10 });
              }
              return opts;
            };

            const mountPanelWithHooks = (hostEl, initialTab) => {
              const states = [initialTab || 'orchestrator'];
              let cursor = 0;
              shim.useState = (init) => {
                const idx = cursor++;
                if (idx >= states.length) states[idx] = typeof init === 'function' ? init() : init;
                return [states[idx], (v) => { states[idx] = typeof v === 'function' ? v(states[idx]) : v; }];
              };
              const renderFresh = () => {
                cursor = 0;
                bxDepth++;
                let t;
                try { t = hub._AgavaOrchestratorMenuItem({}); } finally { bxDepth--; }
                hostEl.innerHTML = '';
                // Mount with native chevron simulation on role rows to verify chevronRect.right <= panelRect.right
                hostEl.appendChild(mountWithChevron(t));
                void hostEl.offsetHeight;
              };
              const mountWithChevron = (node, depth) => {
                const el = mount(node, depth || 0);
                if (el && el.nodeType === 1 && el.getAttribute && el.getAttribute('data-testid') === 'agava-role-model-item') {
                  const ch = document.createElement('span');
                  ch.setAttribute('data-testid', 'agava-native-chevron-sim');
                  ch.textContent = '>';
                  ch.style.cssText = 'display:inline-flex;flex:0 0 auto;flex-shrink:0;width:12px;font-size:12px;line-height:14px;margin-left:2px;';
                  el.appendChild(ch);
                } else if (el && el.childNodes) {
                  for (const c of Array.from(el.childNodes)) {
                    if (c.nodeType === 1) {
                      const sub = mountWithChevron; // children already mounted; walk below
                    }
                  }
                  const walkAppend = (rootNode) => {
                    if (!rootNode.querySelectorAll) return;
                    for (const row of rootNode.querySelectorAll('[data-testid="agava-role-model-item"]')) {
                      if (row.querySelector('[data-testid="agava-native-chevron-sim"]')) continue;
                      const ch = document.createElement('span');
                      ch.setAttribute('data-testid', 'agava-native-chevron-sim');
                      ch.textContent = '>';
                      ch.style.cssText = 'display:inline-flex;flex:0 0 auto;flex-shrink:0;width:12px;font-size:12px;line-height:14px;margin-left:2px;';
                      row.appendChild(ch);
                    }
                  };
                  walkAppend(el);
                }
                return el;
              };
              renderFresh();
              shim.useState = prevUseState3;
              return {
                switchTab: (tabId) => {
                  shim.useState = (init) => {
                    const idx = cursor++;
                    if (idx >= states.length) states[idx] = typeof init === 'function' ? init() : init;
                    return [states[idx], (v) => { states[idx] = typeof v === 'function' ? v(states[idx]) : v; }];
                  };
                  cursor = 0;
                  bxDepth++;
                  let t;
                  try { t = hub._AgavaOrchestratorMenuItem({}); } finally { bxDepth--; }
                  const btnV = findVirtual(t, (n) => n.props && n.props['data-role-tab'] === tabId)[0];
                  if (btnV && btnV.props.onClick) btnV.props.onClick({ preventDefault() {}, stopPropagation() {} });
                  renderFresh();
                  shim.useState = prevUseState3;
                },
              };
            };

            const setupListScenario = async (stockCount, customCount, webCount, execOnlyCustomCount) => {
              const st = buildStockFixture(stockCount);
              // Stock options should be allowed by role; ensure nativeRoleAllowed defaults true
              const cmA = makeCustomFixture(customCount, 'c', 'both');
              const webA = makeCustomFixture(webCount, 'web', 'both');
              const execCms = makeCustomFixture(execOnlyCustomCount || 0, 'cex', 'exec');
              // Disambiguate exec-only custom models base names so they don't overlap slugIds
              for (const cm of execCms.cms) {
                cm.variants.forEach((vr, vi) => { vr.modelId = vr.modelId.replace('cex-cm-', 'cex2-cm-'); });
                cm.slug = cm.slug.replace('cex-cm-', 'cex2-cm-');
                cm.id = cm.id.replace('cex-cm-', 'cex2-cm-');
              }
              execCms.opts.forEach((o) => { o.modelId = o.modelId.replace('cex-cm-', 'cex2-cm-'); });
              // Rebuild cex properly with distinct label so stock/custom keys don't collide
              const cmsAll = cmA.cms.concat(webA.cms).concat(execCms.cms);
              const optsAll = st.concat(cmA.opts).concat(webA.opts).concat(execCms.opts);
              strictCtx.modelOptions = optsAll;
              hub._setStateForTest({
                ok: true, language: 'en', hubMode: 'orchestrator',
                customModels: cmsAll,
                orchestrator: { orchestratorModelId: 'gemini-4-neon', orchestratorEffort: 'high', executorModelId: 'bridge-c-cm-0', executorEffort: 'high' },
              });
              await new Promise((r) => setTimeout(r, 10));
            };

            // Case A: 4 Stock + 3 Custom API (+1 Google Web = 8 models total) -> no scrollbar, overflowY hidden, scrollTop stays 0
            await setupListScenario(4, 3, 1, 0);
            const noScrollHost = document.createElement('div');
            noScrollHost.style.cssText = 'position:fixed;left:120px;top:20px;width:336px;height:auto;overflow:visible;z-index:9999;';
            document.body.appendChild(noScrollHost);
            try {
              const ctl = mountPanelWithHooks(noScrollHost, 'orchestrator');
              const sl = noScrollHost.querySelector('[data-testid="agava-role-scroll-list"]');
              const pan = noScrollHost.querySelector('[data-testid="agava-orchestrator-submenu"]');
              const oy = sl ? getComputedStyle(sl).overflowY : '';
              const beforeScrollTop = sl ? sl.scrollTop : -1;
              if (sl) sl.scrollTop = 50;
              const afterScrollTop = sl ? sl.scrollTop : -1;
              result.noScrollCount8 = sl ? sl.querySelectorAll('[data-testid="agava-role-model-item"]').length : 0;
              result.noScroll8Ok = Boolean(sl && pan)
                && oy === 'hidden'
                && sl.scrollHeight <= sl.clientHeight
                && pan.scrollHeight <= pan.clientHeight
                && afterScrollTop === 0
                && getComputedStyle(sl).overflowX === 'hidden';
              result.noScroll8Geom = sl ? {
                overflowY: oy,
                scrollH: sl.scrollHeight,
                clientH: sl.clientHeight,
                panelScrollH: pan.scrollHeight,
                panelClientH: pan.clientHeight,
                beforeScrollTop,
                afterScrollTop,
                rowH: sl.querySelector('[data-testid="agava-role-model-item"]')?.getBoundingClientRect().height,
              } : null;
            } finally { if (noScrollHost.parentNode) noScrollHost.parentNode.removeChild(noScrollHost); }

            // Case B: 18 models -> scrollbar appears, overflowY auto, scrollTop > 0, no right-edge clipping
            await setupListScenario(6, 8, 4, 0);
            const manyHost = document.createElement('div');
            manyHost.style.cssText = 'position:fixed;left:120px;top:16px;width:336px;height:auto;overflow:visible;z-index:9999;';
            document.body.appendChild(manyHost);
            try {
              mountPanelWithHooks(manyHost, 'orchestrator');
              const sl = manyHost.querySelector('[data-testid="agava-role-scroll-list"]');
              const pan = manyHost.querySelector('[data-testid="agava-orchestrator-submenu"]');
              const pr = pan.getBoundingClientRect();
              if (sl) sl.scrollTop = 50;
              const manyAfterScrollTop = sl ? sl.scrollTop : 0;
              result.manyModelCount = sl.querySelectorAll('[data-testid="agava-role-model-item"]').length;
              result.manyScrollOk = sl.scrollHeight > sl.clientHeight + 1
                && getComputedStyle(sl).overflowY === 'auto'
                && manyAfterScrollTop > 0
                && pr.top >= -1 && pr.bottom <= window.innerHeight + 1 && pr.right <= window.innerWidth + 1
                && sl.getBoundingClientRect().height <= Math.min(440, window.innerHeight - 200) + 1;
              result.manyScrollGeom = { overflowY: getComputedStyle(sl).overflowY, scrollH: sl.scrollHeight, clientH: sl.clientHeight, scrollTopAfter50: manyAfterScrollTop, panelH: pr.height, panelBottom: pr.bottom, innerH: window.innerHeight };
              const effLabels = manyHost.querySelectorAll('[data-testid="agava-role-effort-label"]');
              result.manyRightClipOk = Array.from(effLabels).every((el) => el.getBoundingClientRect().right <= pr.right)
                && Array.from(manyHost.querySelectorAll('[data-testid="agava-native-chevron-sim"]')).every((el) => el.getBoundingClientRect().right <= pr.right);
            } finally { if (manyHost.parentNode) manyHost.parentNode.removeChild(manyHost); }

            // Case C: Orchestrator (2 models) <-> Executor (7 models) height/top stability
            // 2 Stock for orchestrator (restricted via nativeModels map), 5 Custom + 2 Stock = 7 for executor
            const cTwo = buildStockFixture(2);
            const cSeven = makeCustomFixture(5, 'exec7', 'exec');
            // Allow 2 stock only in orchestrator and all 5 custom + 2 stock in executor:
            strictCtx.modelOptions = cTwo.concat(cSeven.opts);
            const stC = {
              ok: true, language: 'en', hubMode: 'orchestrator',
              customModels: cSeven.cms.map((cm) => Object.assign({}, cm, { allowAsOrchestrator: false, allowAsExecutor: true })),
              orchestrator: {
                orchestratorModelId: 'gemini-4-neon', orchestratorEffort: 'high',
                executorModelId: cSeven.cms[0] ? 'bridge-' + cSeven.cms[0].id : '', executorEffort: 'high',
                nativeModels: { 'gemini-4-neon': { allowAsOrchestrator: true, allowAsExecutor: true } },
              },
            };
            hub._setStateForTest(stC);
            await new Promise((r) => setTimeout(r, 10));
            const switchHost = document.createElement('div');
            switchHost.style.cssText = 'position:fixed;left:120px;top:30px;width:336px;height:auto;overflow:visible;z-index:9999;';
            document.body.appendChild(switchHost);
            try {
              const ctl = mountPanelWithHooks(switchHost, 'orchestrator');
              const panElA = switchHost.querySelector('[data-testid="agava-orchestrator-submenu"]');
              const panA = panElA.getBoundingClientRect();
              const panBottomStyleA = panElA.style.bottom;
              const tabsA = switchHost.querySelector('[data-role-tab="orchestrator"]').getBoundingClientRect();
              const slA = switchHost.querySelector('[data-testid="agava-role-scroll-list"]');
              const rectSA = slA.getBoundingClientRect();
              const overflowA = getComputedStyle(slA).overflowY;
              slA.scrollTop = 50;
              const scrollTopA = slA.scrollTop;
              const rowsA = slA.querySelectorAll('[data-testid="agava-role-model-item"]').length;
              ctl.switchTab('executor');
              const panElB = switchHost.querySelector('[data-testid="agava-orchestrator-submenu"]');
              const panB = panElB.getBoundingClientRect();
              const panBottomStyleB = panElB.style.bottom;
              const tabsB = switchHost.querySelector('[data-role-tab="orchestrator"]').getBoundingClientRect();
              const slB = switchHost.querySelector('[data-testid="agava-role-scroll-list"]');
              const rectSB = slB.getBoundingClientRect();
              const overflowB = getComputedStyle(slB).overflowY;
              slB.scrollTop = 50;
              const scrollTopB = slB.scrollTop;
              const rowsB = slB.querySelectorAll('[data-testid="agava-role-model-item"]').length;
              ctl.switchTab('orchestrator');
              const panA2 = switchHost.querySelector('[data-testid="agava-orchestrator-submenu"]').getBoundingClientRect();
              const slA2 = switchHost.querySelector('[data-testid="agava-role-scroll-list"]');
              const rectSA2 = slA2.getBoundingClientRect();
              result.tabSwitchRows = { rowsA, rowsB };
              result.tabSwitchStable = Math.abs(panA.top - panB.top) <= 1
                && Math.abs(tabsA.top - tabsB.top) <= 1
                && panBottomStyleA === 'auto' && panBottomStyleB === 'auto'
                && panA.height < panB.height - 20
                && panA.bottom < panB.bottom - 20
                && Math.abs(panA2.height - panA.height) <= 1
                && Math.abs(rectSA2.height - rectSA.height) <= 1
                && overflowA === 'hidden' && overflowB === 'hidden'
                && scrollTopA === 0 && scrollTopB === 0;
              result.tabSwitchMetrics = {
                topA: panA.top, topB: panB.top,
                tabsTopA: tabsA.top, tabsTopB: tabsB.top,
                bottomStyleA: panBottomStyleA, bottomStyleB: panBottomStyleB,
                hA: panA.height, hB: panB.height,
                bottomA: panA.bottom, bottomB: panB.bottom,
                shA: rectSA.height, shB: rectSB.height,
                overflowA, overflowB, scrollTopA, scrollTopB,
              };
              const prB = switchHost.querySelector('[data-testid="agava-orchestrator-submenu"]').getBoundingClientRect();
              result.tabSwitchRightOk = Array.from(slB.querySelectorAll('[data-testid="agava-role-effort-label"]')).every((el) => el.getBoundingClientRect().right <= prB.right)
                && Array.from(slB.querySelectorAll('[data-testid="agava-native-chevron-sim"]')).every((el) => el.getBoundingClientRect().right <= prB.right);
            } finally {
              if (switchHost.parentNode) switchHost.parentNode.removeChild(switchHost);
              strictCtx.modelOptions = prevOpts;
              hub._setStateForTest(prevSt || { ok: true, language: 'en', customModels: prevCms, orchestrator: {} });
              await new Promise((r) => setTimeout(r, 10));
            }

            // Case D: Exact 1-to-1 width sync between Main Model menu and Orchestrator panel (288px and compact 260px)
            const measureExactWidthCase = (targetMenuW) => {
              const mm = document.createElement('div');
              mm.className = 'agy-overlay';
              mm.setAttribute('data-testid', 'model-selector-panel');
              mm.style.cssText = `position:fixed;left:80px;top:40px;width:${targetMenuW}px;padding:4px;border:1px solid rgb(60,60,70);box-sizing:border-box;overflow:visible;z-index:9999;`;
              const mmRow = document.createElement('button');
              mmRow.setAttribute('data-testid', 'model-selector-effort-group-row');
              mmRow.style.cssText = 'display:flex;width:100%;height:28px;padding:4px 8px 4px 6px;box-sizing:border-box;border:0;';
              mmRow.textContent = 'Gemini Neon';
              mm.appendChild(mmRow);
              const orchWrap = document.createElement('div');
              orchWrap.style.cssText = 'width:100%;box-sizing:border-box;';
              mm.appendChild(orchWrap);
              document.body.appendChild(mm);
              try {
                mountPanelWithHooks(orchWrap, 'orchestrator');
                const op = orchWrap.querySelector('[data-testid="agava-orchestrator-submenu"]');
                const orow = op ? op.querySelector('[data-testid="agava-role-model-item"]') : null;
                const mmRect = mm.getBoundingClientRect();
                const opRect = op ? op.getBoundingClientRect() : { width: 0, right: 0 };
                const mmRowRect = mmRow.getBoundingClientRect();
                const orowRect = orow ? orow.getBoundingClientRect() : { width: 0 };
                const insideChecks = op ? Array.from(op.querySelectorAll('[data-testid="agava-role-context-chip"], [data-role-tab], [data-testid="agava-role-effort-label"], [data-testid="agava-native-chevron-sim"]'))
                  .every((el) => el.getBoundingClientRect().right <= opRect.right + 1) : false;
                return {
                  mainMenuWidth: Math.round(mmRect.width * 10) / 10,
                  orchPanelWidth: Math.round(opRect.width * 10) / 10,
                  mainMenuRowWidth: Math.round(mmRowRect.width * 10) / 10,
                  orchRowWidth: Math.round(orowRect.width * 10) / 10,
                  panelMatch: Math.abs(opRect.width - mmRect.width) <= 2,
                  rowMatch: Math.abs(orowRect.width - mmRowRect.width) <= 2,
                  insideChecks,
                };
              } finally {
                if (mm.parentNode) mm.parentNode.removeChild(mm);
              }
            };
            result.widthSync288 = measureExactWidthCase(288);
            result.widthSync260 = measureExactWidthCase(260);

            // Case E: Unified right-aligned effort column in main Model menu (Stock vs Custom API vs Google Web at 288px and 260px)
            const measureEffortAlign = (menuW) => {
              const host = document.createElement('div');
              host.style.cssText = `position:fixed;left:40px;top:40px;width:${menuW}px;padding:4px;box-sizing:border-box;overflow:visible;z-index:9999;display:flex;flex-direction:column;gap:2px;`;
              const makeStockRow = (name, eff) => {
                const btn = document.createElement('button');
                btn.setAttribute('data-testid', 'model-selector-effort-group-row');
                btn.style.cssText = 'display:flex;align-items:center;justify-content:space-between;width:100%;height:28px;padding:4px 8px 4px 6px;box-sizing:border-box;border:0;gap:6px;';
                const inner = document.createElement('span');
                inner.style.cssText = 'display:flex;align-items:center;gap:6px;min-width:0;flex:1 1 0%;overflow:hidden;';
                const n = document.createElement('span');
                n.setAttribute('data-testid', 'model-selector-effort-group');
                n.textContent = name;
                n.style.cssText = 'min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:14px;';
                const e = document.createElement('span');
                e.textContent = eff;
                e.style.cssText = 'flex-shrink:0;opacity:0.7;font-size:14px;';
                const badge = document.createElement('span');
                badge.textContent = 'New';
                badge.style.cssText = 'flex-shrink:0;font-size:10px;';
                inner.append(n, e, badge);
                const chev = document.createElement('span');
                chev.setAttribute('data-testid', 'align-chev');
                chev.textContent = '>';
                chev.style.cssText = 'flex:0 0 auto;width:12px;margin-left:4px;text-align:center;';
                btn.append(inner, chev);
                return { btn, effEl: e, chevEl: chev };
              };
              const makeAgavaRow = (name, eff, isWeb) => {
                const btn = document.createElement('button');
                btn.setAttribute('data-testid', 'agava-custom-model-row');
                btn.style.cssText = 'display:flex;align-items:center;justify-content:space-between;width:100%;height:28px;padding:4px 8px 4px 6px;box-sizing:border-box;border:0;gap:6px;';
                const inner = document.createElement('span');
                inner.style.cssText = 'display:flex;align-items:center;gap:6px;min-width:0;flex:1 1 0%;overflow:hidden;';
                const n = document.createElement('span');
                n.textContent = name;
                n.style.cssText = 'flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:14px;';
                const e = document.createElement('span');
                e.setAttribute('data-testid', 'agava-custom-effort-label');
                e.textContent = eff;
                e.style.cssText = 'flex:0 0 auto;flex-shrink:0;white-space:nowrap;margin-left:auto;padding-left:6px;opacity:0.7;font-size:14px;';
                inner.append(n, e);
                const chev = document.createElement('span');
                chev.setAttribute('data-testid', 'align-chev');
                chev.textContent = '>';
                chev.style.cssText = 'flex:0 0 auto;width:12px;margin-left:4px;text-align:center;';
                btn.append(inner, chev);
                return { btn, effEl: e, chevEl: chev };
              };
              const s = makeStockRow('Gemini Neon', 'Medium');
              const c = makeAgavaRow('Kimi K3.2 Flash', 'High', false);
              const w = makeAgavaRow('Neon (Web)', 'High', true);
              host.append(s.btn, c.btn, w.btn);
              document.body.appendChild(host);
              try {
                const gap = (r) => Math.round((r.chevEl.getBoundingClientRect().left - r.effEl.getBoundingClientRect().right) * 10) / 10;
                const sGap = gap(s);
                const cGap = gap(c);
                const wGap = gap(w);
                const hr = host.getBoundingClientRect();
                const noClip = [s, c, w].every((r) => r.chevEl.getBoundingClientRect().right <= hr.right + 1 && r.effEl.getBoundingClientRect().right <= r.chevEl.getBoundingClientRect().left + 1);
                return {
                  menuW,
                  stockGap: sGap,
                  customGap: cGap,
                  webGap: wGap,
                  deltaStockCustom: Math.abs(sGap - cGap),
                  deltaStockWeb: Math.abs(sGap - wGap),
                  ok: Math.abs(sGap - cGap) <= 4 && Math.abs(sGap - wGap) <= 4 && noClip,
                  noClip,
                };
              } finally {
                if (host.parentNode) host.parentNode.removeChild(host);
              }
            };
            result.effortAlign288 = measureEffortAlign(288);
            result.effortAlign260 = measureEffortAlign(260);
          } catch (pErr) {
            result.v310PanelError = String((pErr && pErr.stack) || pErr);
          }

          // === Usage / Context Window extended quota spend UI ===
          const prevAgavaHubGlobal = globalThis.AgavaHub;
          try {
            globalThis.AgavaHub = hub;
            const ctxFactory = ctxSrcFactory;
            const ctxRt = ctxFactory({
              I: shim,
              formatTokens: (n) => String(n),
              modelEnum: { Model: { UNSPECIFIED: 0 } },
            });
            const qNode = ctxRt._ChatQuotaSpendSection({
              googleQuota: {
                gemini: { spent5hPct: 125, spentWeeklyPct: 12 },
                claude: { spent5hPct: 0, spentWeeklyPct: 3.5 },
              },
            });
            const qHost = document.createElement('div');
            qHost.appendChild(mount(qNode, 0));
            const qText = qHost.textContent || '';
            const gRow = qHost.querySelector('[data-testid="agava-chat-quota-gemini"]');
            const cRow = qHost.querySelector('[data-testid="agava-chat-quota-claude"]');
            result.quotaUi125Ok = qText.includes('Gemini в этом чате')
              && Boolean(gRow) && gRow.textContent.includes('5ч: 125%') && gRow.textContent.includes('Неделя: 12%')
              && Boolean(cRow) && cRow.textContent.includes('Неделя: 3.5%') && cRow.textContent.includes('5ч: 0%');
            const prevStQ = hub._getState();
            hub._setStateForTest(Object.assign({}, prevStQ, { hideClaudeQuota: true, uiSettings: { hideClaudeQuota: true } }));
            const groupsIn = [{ displayName: 'Gemini Models', buckets: [{ displayName: '5h' }] }, { displayName: 'Claude and GPT models', buckets: [{ displayName: 'Claude 5h' }] }];
            result.hideClaudeGroupsOk = typeof ctxRt.filterQuotaGroups === 'function' && ctxRt.filterQuotaGroups(groupsIn).length === 1 && ctxRt.filterQuotaGroups(groupsIn)[0].displayName === 'Gemini Models';
            const qHiddenNode = ctxRt._ChatQuotaSpendSection({ googleQuota: { gemini: { spent5hPct: 0.4, spentWeeklyPct: 1 }, claude: { spent5hPct: 2, spentWeeklyPct: 3 } } });
            const qHiddenHost = document.createElement('div');
            qHiddenHost.appendChild(mount(qHiddenNode, 0));
            result.hideClaudeRowOk = !qHiddenHost.querySelector('[data-testid="agava-chat-quota-claude"]') && Boolean(qHiddenHost.querySelector('[data-testid="agava-chat-quota-gemini"]'));
            hub._setStateForTest(prevStQ);
            // showChatGoogleLimits toggle in real Usage popover and View Usage > mounted trees.
            const prevFetchForGl = globalThis.fetch;
            globalThis.fetch = function (url) {
              if (String(url || '').includes('/__agava_hub__/usage')) {
                return Promise.resolve({ ok: true, json: () => Promise.resolve({
                  ok: true,
                  models: [{ key: 'native:gemini-4-neon', label: 'Gemini Neon', source: 'native', isGemini: true }],
                  googleQuota: { gemini: { spent5hPct: 7.5, spentWeeklyPct: 1.8 }, claude: { spent5hPct: 0, spentWeeklyPct: 0 } },
                  nativeFamilies: { gemini: true, claude: false },
                }) });
              }
              return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true }) });
            };
            try {
              // Prime routerUsageCache for gl-chat-toggle via persistent hook slots and real effects.
              const glSlots = [];
              let glCur = 0;
              let glPending = [];
              const glCleanups = [];
              const glShim = Object.assign({}, shim, {
                useState(init) { const i = glCur++; if (!(i in glSlots)) glSlots[i] = typeof init === 'function' ? init() : init; return [glSlots[i], n => { glSlots[i] = typeof n === 'function' ? n(glSlots[i]) : n; }]; },
                useRef(init) { const i = glCur++; if (!(i in glSlots)) glSlots[i] = { current: init }; return glSlots[i]; },
                useEffect(fn) { glPending.push(fn); glCur++; },
                useMemo(fn) { glCur++; return fn(); },
                useSyncExternalStore(_sub, getSnap) { glCur++; return typeof getSnap === 'function' ? getSnap() : null; },
                useContext() { glCur++; return null; },
              });
              const glCtxRt = ctxSrcFactory({ I: glShim, summaryComp: (p) => ({ type: 'div', props: { 'data-testid': 'gl-summary', ...p }, children: [] }), quotaComp: () => ({ type: 'div', props: { 'data-testid': 'gl-quota' }, children: [] }), usageHook: () => ({ usedTokens: 1200, maxTokens: 10000 }), formatTokens: (n) => String(n), modelEnum: { Model: { UNSPECIFIED: 0 } } });
              const renderGlDom = (node, depth = 0) => {
                if (node === null || node === undefined || node === false || node === true) return document.createDocumentFragment();
                if (depth > 40) return document.createDocumentFragment();
                if (typeof node === 'string' || typeof node === 'number') return document.createTextNode(String(node));
                if (Array.isArray(node)) {
                  const frag = document.createDocumentFragment();
                  for (const c of node) frag.appendChild(renderGlDom(c, depth + 1));
                  return frag;
                }
                if (typeof node.type === 'function') {
                  return renderGlDom(node.type(Object.assign({}, node.props || {}, { children: node.children || [] })), depth + 1);
                }
                if (node.type === '__frag__' || node.type === Symbol.for('react.fragment') || typeof node.type === 'symbol') {
                  return renderGlDom(node.children || (node.props && node.props.children) || [], depth + 1);
                }
                if (typeof node.type !== 'string') return renderGlDom(node.children || [], depth + 1);
                return mount(node, depth);
              };
              const renderGlSync = (kind) => {
                glCur = 0;
                glPending = [];
                const tree = kind === 'pop'
                  ? glCtxRt.renderPopoverContent({ conversationId: 'gl-chat-toggle', summary: { usedTokens: 1200, maxTokens: 10000 }, percent: 12, showQuota: false })
                  : glCtxRt.renderViewUsageContent({ renderNative: null });
                const host = document.createElement('div');
                host.appendChild(renderGlDom(tree, 0));
                return host;
              };
              const flushGlEffects = () => {
                const batch = glPending.slice();
                glPending = [];
                for (const fn of batch) { try { const c = fn(); if (typeof c === 'function') glCleanups.push(c); } catch {} }
              };
              try {
                for (let wi = 0; wi < 4; wi++) {
                  renderGlSync('pop'); flushGlEffects();
                  await new Promise(r => setTimeout(r, 15));
                }

                hub._setStateForTest(Object.assign({}, prevStQ, { showChatGoogleLimits: true, uiSettings: Object.assign({}, prevStQ.uiSettings || {}, { showChatGoogleLimits: true }) }));
                result.googleLimitsShownWhenOnOk = Boolean(renderGlSync('pop').querySelector('[data-testid="agava-chat-quota-spend"]'))
                  && Boolean(renderGlSync('vu').querySelector('[data-testid="agava-chat-quota-spend"]'))
                  && glCtxRt._shouldShowChatGoogleLimits() === true;

                hub._setStateForTest(Object.assign({}, prevStQ, { showChatGoogleLimits: false, uiSettings: Object.assign({}, prevStQ.uiSettings || {}, { showChatGoogleLimits: false }) }));
                result.googleLimitsHiddenDirectOk = glCtxRt._ChatQuotaSpendSection({ googleQuota: { gemini: { spent5hPct: 5, spentWeeklyPct: 2 } }, nativeFamilies: { gemini: true } }) === null;
                result.googleLimitsHiddenPopupsOk = !renderGlSync('pop').querySelector('[data-testid="agava-chat-quota-spend"]')
                  && !renderGlSync('vu').querySelector('[data-testid="agava-chat-quota-spend"]');

                hub._setStateForTest(Object.assign({}, prevStQ, { showChatGoogleLimits: true, uiSettings: Object.assign({}, prevStQ.uiSettings || {}, { showChatGoogleLimits: true }) }));
                result.googleLimitsRestoredAfterOffOk = Boolean(renderGlSync('pop').querySelector('[data-testid="agava-chat-quota-spend"]'));
              } finally {
                for (const c of glCleanups.splice(0)) { try { c(); } catch {} }
              }
            } finally {
              globalThis.fetch = prevFetchForGl;
              hub._setStateForTest(prevStQ);
            }
            const a840 = ctxRt._analyzeTrajectory({ trajectorySlice: { generatorMetadatasInSlice: [], stepsInSlice: [] } }, [], [], { language: 'ru', nativeCatalogModels: [] }, [{ key: 'native:claude-opus-5-5', label: 'Claude Opus 5.5', contextWindow: 256000, lastContextUsed: 26100, totalTokens: 26100, inputTokens: 26000, outputTokens: 100 }], { usedTokens: 26500, maxTokens: 840000 });
            result.native840KOk = Boolean(a840 && a840.models && a840.models[0] && a840.models[0].maxTokens === 840000);
            result.quotaZeroNullOk = ctxRt._ChatQuotaSpendSection({
              googleQuota: { gemini: { spent5hPct: 0, spentWeeklyPct: 0 }, claude: { spent5hPct: 0, spentWeeklyPct: 0 } },
            }) === null;
            result.notifyChatDeletedFnOk = typeof ctxRt.notifyChatDeleted === 'function';

            // === Task 1: Google Web Usage block inside native Usage (manual-only refresh, rings, updated label, Visual toggle) ===
            const prevFetchGw = globalThis.fetch;
            const prevStGw = hub._getState();
            let gwRefreshCalls = 0;
            const gwSlots = [];
            let gwCur = 0;
            const gwShim = Object.assign({}, shim, {
              useState(init) { const i = gwCur++; if (!(i in gwSlots)) gwSlots[i] = typeof init === 'function' ? init() : init; return [gwSlots[i], n => { gwSlots[i] = typeof n === 'function' ? n(gwSlots[i]) : n; }]; },
              useSyncExternalStore(_sub, getSnap) { gwCur++; return typeof getSnap === 'function' ? getSnap() : null; },
              useEffect() { gwCur++; },
            });
            const gwCtxRt = ctxSrcFactory({ I: gwShim, formatTokens: (n) => String(n), modelEnum: { Model: { UNSPECIFIED: 0 } } });
            globalThis.fetch = function (url) {
              if (String(url || '').includes('/__agava_hub__/gemini-web/usage/refresh')) {
                gwRefreshCalls += 1;
                return Promise.resolve({ ok: true, json: () => Promise.resolve({
                  ok: true,
                  usage: {
                    checkedAt: Date.now(),
                    plan: 'Google AI Pro',
                    windows: [
                      { id: 'current', label: 'Current usage', usedPct: 45, leftPct: 55, resetText: 'Resets at 15:08' },
                      { id: 'weekly', label: 'Weekly limit', usedPct: 70, leftPct: 30, resetText: 'Resets Dec 29' },
                    ],
                  },
                }) });
              }
              return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true }) });
            };
            try {
              hub._setStateForTest(Object.assign({}, prevStGw, {
                language: 'en',
                geminiWebEnabled: true,
                showGeminiWebUsage: true,
                uiSettings: Object.assign({}, prevStGw.uiSettings || {}, { showGeminiWebUsage: true }),
                geminiWebUsage: {
                  checkedAt: Date.now() - 4 * 60 * 1000,
                  plan: 'Google AI Pro',
                  windows: [
                    { id: 'current', label: 'Current usage', usedPct: 42, leftPct: 58, resetText: 'Лимит сбросится в 15:08' },
                    { id: 'weekly', label: 'Weekly limit', usedPct: 67, leftPct: 33, resetText: 'Лимит сбросится 29 дек. в 2:08' },
                  ],
                },
                geminiWebSafetyBreaker: null,
              }));
              gwCur = 0;
              const gwTree1 = gwCtxRt._GeminiWebUsageSection();
              const gwHost = document.createElement('div');
              gwHost.appendChild(mount(gwTree1, 0));
              const autoCallsOnMount = gwRefreshCalls;
              const textBeforeRef = gwHost.textContent || '';
              const rowEls1 = Array.from(gwHost.querySelectorAll('[data-testid="agava-gweb-usage-row"]'));
              const firstRowText = rowEls1[0] ? rowEls1[0].textContent : '';
              const secondRowText = rowEls1[1] ? rowEls1[1].textContent : '';
              const hasCyrillicInEn = /[а-яё]/i.test(textBeforeRef);
              const rings1 = gwHost.querySelectorAll('[data-testid="agava-gweb-quota-ring"]').length;
              const updText1 = gwHost.querySelector('[data-testid="agava-gweb-usage-updated"]')?.textContent || '';
              const refBtnV = findVirtual(gwTree1, (n) => n.props && n.props['data-testid'] === 'agava-gweb-usage-refresh')[0];
              if (refBtnV && refBtnV.props.onClick) refBtnV.props.onClick({ preventDefault() {}, stopPropagation() {} });
              await new Promise((r) => setTimeout(r, 30));
              gwCur = 0;
              const gwTree2 = gwCtxRt._GeminiWebUsageSection();
              const gwHost2 = document.createElement('div');
              gwHost2.appendChild(mount(gwTree2, 0));
              const textAfterRef = gwHost2.textContent || '';
              hub._setStateForTest(Object.assign({}, prevStGw, {
                geminiWebEnabled: true,
                showGeminiWebUsage: false,
                uiSettings: Object.assign({}, prevStGw.uiSettings || {}, { showGeminiWebUsage: false }),
              }));
              gwCur = 0;
              const gwHidden = gwCtxRt._GeminiWebUsageSection();
              result.gwUsageBlockOk = autoCallsOnMount === 0
                && rings1 === 2
                && updText1.includes('4m ago')
                && firstRowText.includes('Weekly limit')
                && secondRowText.includes('5h limit')
                && !textBeforeRef.includes('Current usage')
                && !hasCyrillicInEn
                && gwRefreshCalls === 1
                && textAfterRef.includes('55% left')
                && gwHidden === null;
              result.gwUsageInfo = { autoCallsOnMount, rings1, updText1, firstRowText, secondRowText, hasCyrillicInEn, gwRefreshCalls, hiddenNull: gwHidden === null };
            } finally {
              globalThis.fetch = prevFetchGw;
              hub._setStateForTest(prevStGw);
            }
          } finally {
            if (prevAgavaHubGlobal === undefined) delete globalThis.AgavaHub;
            else globalThis.AgavaHub = prevAgavaHubGlobal;
          }

          // === Pure autosave verification with persistent hook slots ===
          const prevDIForAuto = D.I;
          const prevFetchForAuto = globalThis.fetch;
          const prevReactDOMForAuto = globalThis.ReactDOM;
          const autoSlots = [];
          let autoCursor = 0;
          const autoCleanups = [];
          const autoPosts = [];
          const statefulShim = {
            Fragment: '__frag__',
            createElement(type, p, ...children) {
              const merged = Object.assign({}, p || {});
              if (children.length === 1) merged.children = children[0];
              else if (children.length > 1) merged.children = children;
              return { type, props: merged, children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false && c !== true) };
            },
            useState(init) {
              const idx = autoCursor++;
              if (!(idx in autoSlots)) autoSlots[idx] = { val: typeof init === 'function' ? init() : init };
              const slot = autoSlots[idx];
              return [slot.val, (next) => { slot.val = typeof next === 'function' ? next(slot.val) : next; }];
            },
            useRef(init) {
              const idx = autoCursor++;
              if (!autoSlots[idx]) autoSlots[idx] = { current: init };
              return autoSlots[idx];
            },
            useEffect(fn) {
              const idx = autoCursor++;
              if (!autoSlots[idx]) {
                autoSlots[idx] = { ran: true };
                const cleanup = fn();
                if (typeof cleanup === 'function') autoCleanups.push(cleanup);
              }
            },
            useMemo(fn) { return fn(); },
            useSyncExternalStore(_sub, getSnap) { return typeof getSnap === 'function' ? getSnap() : null; },
            useContext() { return null; },
          };
          const autoProps = {
            cm: { id: 'auto1', profileId: 'p1', label: 'Kimi', contextWindow: 256000, maxOutputTokens: 8192, supportsImages: true, advancedParameters: false },
            pos: { top: 20, left: 20, side: 'left' },
            onClose() {},
          };
          const renderAuto = () => {
            autoCursor = 0;
            const out = hub._AgavaModelSettingsFlyout(autoProps);
            return out && out.__portal ? out.node : out;
          };
          const waitMs = (ms) => new Promise((r) => setTimeout(r, ms));
          try {
            D.I = statefulShim;
            globalThis.ReactDOM = { createPortal: (n, target) => ({ __portal: true, node: n, target }) };
            globalThis.fetch = function (url, init) {
              const urlStr = String(url || '');
              if (urlStr.includes('/__agava_hub__/model-settings')) {
                autoPosts.push({
                  url: urlStr,
                  body: init && init.body ? JSON.parse(init.body) : null,
                  keepalive: Boolean(init && init.keepalive),
                });
              }
              return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, customModels: [autoProps.cm], orchestrator: {} }) });
            };
            // 1. Switch toggles save immediately.
            const swVNode = findVirtual(renderAuto(), (n) => n.props && n.props['data-testid'] === 'agava-switch-images')[0];
            if (swVNode) swVNode.props.onClick({ stopPropagation() {} });
            await waitMs(20);
            result.autoSwitchSaved = autoPosts.length === 1
              && autoPosts[0].body && autoPosts[0].body.changes && autoPosts[0].body.changes.supportsImages === false
              && autoPosts[0].keepalive === false;

            // 2. Invalid / empty numeric input is never POSTed (both onBlur and debounce window).
            const cwEmptyVNode = findVirtual(renderAuto(), (n) => n.props && n.props['data-testid'] === 'agava-input-cw')[0];
            if (cwEmptyVNode) {
              cwEmptyVNode.props.onChange({ target: { value: '' } });
              cwEmptyVNode.props.onBlur();
            }
            await waitMs(400);
            result.autoInvalidIgnored = autoPosts.length === 1;

            // 3. Valid numeric input flushes on onBlur with keepalive=false.
            const cwValidVNode = findVirtual(renderAuto(), (n) => n.props && n.props['data-testid'] === 'agava-input-cw')[0];
            if (cwValidVNode) {
              cwValidVNode.props.onChange({ target: { value: '300000' } });
              cwValidVNode.props.onBlur();
            }
            await waitMs(25);
            result.autoBlurSaved = autoPosts.length === 2
              && autoPosts[1].body && autoPosts[1].body.changes && autoPosts[1].body.changes.contextWindow === 300000
              && autoPosts[1].keepalive === false;

            // 4. Dirty numeric field flushes on close (x) with keepalive: true, and unmount does not double-post.
            const cwDirtyVNode = findVirtual(renderAuto(), (n) => n.props && n.props['data-testid'] === 'agava-input-cw')[0];
            if (cwDirtyVNode) cwDirtyVNode.props.onChange({ target: { value: '350000' } });
            const closeVNode = findVirtual(renderAuto(), (n) => n.props && n.props['data-testid'] === 'agava-model-settings-close')[0];
            if (closeVNode) closeVNode.props.onClick({ preventDefault() {}, stopPropagation() {} });
            await waitMs(25);
            result.autoCloseKeepalive = autoPosts.length === 3
              && autoPosts[2].body && autoPosts[2].body.changes && autoPosts[2].body.changes.contextWindow === 350000
              && autoPosts[2].keepalive === true;
            for (const cleanup of autoCleanups) {
              try { cleanup(); } catch (_) {}
            }
            await waitMs(25);
            result.autoNoDuplicateOnUnmount = autoPosts.length === 3;
            result.autoPostsCount = autoPosts.length;

            // 5. Backspace on input stops propagation without preventDefault.
            let bsStopped = false, bsPrevented = false;
            const cwKeyVNode = findVirtual(renderAuto(), (n) => n.props && n.props['data-testid'] === 'agava-input-cw')[0];
            if (cwKeyVNode) {
              cwKeyVNode.props.onKeyDown({
                key: 'Backspace',
                stopPropagation() { bsStopped = true; },
                preventDefault() { bsPrevented = true; },
              });
            }
            result.backspaceSafe = bsStopped && !bsPrevented;
          } finally {
            for (const cleanup of autoCleanups) {
              try { cleanup(); } catch (_) {}
            }
            D.I = prevDIForAuto;
            globalThis.fetch = prevFetchForAuto;
            globalThis.ReactDOM = prevReactDOMForAuto;
          }
        } catch (err2) {
          result.extendedError = String((err2 && err2.stack) || err2);
        } finally {
          shim.useContext = prevUseContext;
          D.Pl = prevDPl; D.ij = prevDIj; D.pCb = prevDPcb; D.J = prevDJ; D.BX = prevDBX;
          if (menuPopup && menuPopup.parentNode) menuPopup.parentNode.removeChild(menuPopup);
          const portalHosts = document.querySelectorAll('[data-agava-portal-host]');
          for (const h of portalHosts) if (h.parentNode) h.parentNode.removeChild(h);
        }
      } catch (err) {
        result.error = String((err && err.stack) || err);
      } finally {
        rootStyle.removeProperty('--primary');
        for (const id of intervals) clearInterval(id);
        window.setInterval = origSetInterval;
        globalThis.ReactDOM = prevReactDOM;
        globalThis.fetch = prevFetch;
        if (wrapper.parentNode) wrapper.parentNode.removeChild(wrapper);
      }
      return result;
    };
    const computedChecks = await hostWindow.webContents.executeJavaScript(
      '(' + computedChecksFn.toString() + ')(' +
      menuRuntimeSrc + ',\n' +
      JSON.stringify(menuRuntimeSrc) + ',\n' +
      JSON.stringify(ctxRuntimeSrc) + ',\n' +
      patchedXbdSmokeSrc + ',\n' +
      ctxRuntimeSrc +
      ')'
    );
    assert.ifError(computedChecks.error ? new Error(computedChecks.error) : null);
    assert.equal(computedChecks.hideUpgWhenTrue, true, 'shouldHideUpgrade() true when hideUpgradeBanner=true');
    assert.equal(computedChecks.hideUpgWhenFalse, true, 'shouldHideUpgrade() false when hideUpgradeBanner=false');
    assert.equal(computedChecks.noSaveCancelButtons, true, 'Flyout has no Save/Cancel buttons or footer container');
    assert.equal(computedChecks.hasSavedBadge, true, 'Flyout has quiet fixed-size autosave status indicator');
    assert.equal(computedChecks.swOnChecked, 'true', 'images switch initially ON');
    assert.equal(computedChecks.swOffChecked, 'false', 'advanced switch initially OFF');
    assert.equal(computedChecks.swTracksDistinctOpaque, true, 'active and inactive switch tracks have distinct non-transparent computed backgrounds: ' + JSON.stringify(computedChecks));
    assert.equal(computedChecks.swOnPink, true, 'Active switch track computed background uses pink --primary #ff2a78 (not blue): ' + computedChecks.swOnBg);
    assert.equal(computedChecks.inputFocusBorderPink, true, 'Focused input border computed color uses pink --primary accent');
    assert.equal(computedChecks.orchActiveChipPink, true, 'Active Window (O) chip uses pink theme accent');
    assert.equal(computedChecks.orchActiveTabPink, true, 'Active Orchestrator tab border uses pink theme accent');
    assert.equal(computedChecks.orchActiveCheckPink, true, 'Active model checkmark ✓ color uses pink --primary');
    assert.equal(computedChecks.orchActiveRowPink, true, 'Active model row highlight uses pink theme accent');
    assert.equal(computedChecks.hideClaudeGroupsOk && computedChecks.hideClaudeRowOk, true, 'hideClaudeQuota hides Claude & GPT group and Claude row while keeping Gemini');
    assert.equal(computedChecks.googleLimitsHiddenDirectOk && computedChecks.googleLimitsHiddenPopupsOk, true, 'showChatGoogleLimits=false hides Google limits in chat section, Usage popover and View Usage >');
    assert.equal(computedChecks.googleLimitsShownWhenOnOk && computedChecks.googleLimitsRestoredAfterOffOk, true, 'showChatGoogleLimits=true shows Google limits block in Usage popover and View Usage > (before and after OFF)');
    assert.equal(computedChecks.native840KOk, true, 'Claude Opus 5.5 Models in this chat reconciles 256K catalog checkpoint to real 840K context window');
    assert.equal(computedChecks.inputOk, true, 'number input non-transparent background and non-zero border: ' + JSON.stringify(computedChecks));
    assert.equal(computedChecks.panelOpaque, true, 'flyout panel non-transparent background: ' + JSON.stringify(computedChecks));
    assert.equal(computedChecks.hasRuStrings, true, 'flyout localized to RU when language=ru: ' + JSON.stringify(computedChecks));
    assert.equal(computedChecks.noForbiddenText, true, 'no Upgrade banner or removed notes in flyout');
    assert.equal(computedChecks.srcClean, true, 'runtime sources free of removed banners/rows/custom effort popups');
    assert.ok(computedChecks.baseCloseGeom && computedChecks.baseCloseGeom.ok, 'Close button real geometry inside panel & viewport (base): ' + JSON.stringify(computedChecks.baseCloseGeom));
    assert.ok(computedChecks.baseInputGeom && computedChecks.baseInputGeom.ok, 'Input real geometry inside panel & viewport (base): ' + JSON.stringify(computedChecks.baseInputGeom));
    assert.ok(computedChecks.baseSwitchGeom && computedChecks.baseSwitchGeom.ok, 'Switch real geometry inside panel & viewport (base): ' + JSON.stringify(computedChecks.baseSwitchGeom));
    assert.equal(computedChecks.basePanelWidth, 228, 'Base flyout width is compact 228px');
    assert.ok(computedChecks.baseInputHeight <= 28 && computedChecks.baseInputHeight >= 24, 'Base input height is compact 28px: ' + computedChecks.baseInputHeight);
    assert.equal(computedChecks.advNoSaveCancel, true, 'Advanced flyout also has no Save/Cancel buttons');
    assert.ok(computedChecks.advCloseGeom && computedChecks.advCloseGeom.ok, 'Close button real geometry inside panel & viewport (advancedParameters=true): ' + JSON.stringify(computedChecks.advCloseGeom));
    assert.equal(computedChecks.advFieldsPresent && computedChecks.advTempInput, true, 'Advanced flyout renders temperature and Top P fields');
    assert.equal(computedChecks.advPanelOpaque, true, 'advancedParameters=true panel non-transparent background');
    assert.equal(computedChecks.dsHasBrandIcon, true, 'Custom model renders DeepSeek brand icon instead of gear');
    assert.equal(computedChecks.dsHasMaxLabel, true, 'Custom model with reasoningEffort=max renders Max label');
    assert.equal(computedChecks.dsHasNativeEffortList, true, 'Custom model renders native Thinking effort submenu (chevron >)');
    assert.equal(computedChecks.footerHasOrch, true, 'Pinned Orchestrator footer section rendered');
    assert.equal(computedChecks.footerHasIcon, true, 'Orchestrator row has local SVG icon');
    assert.equal(computedChecks.footerHasPair, true, 'Orchestrator row shows active pair badge');
    assert.ok(computedChecks.footerSeparatorCount >= 2, 'Orchestrator footer section has native separators above and below');
    assert.equal(computedChecks.patchedXbdHasOrch, true, 'Patched XBd renders Orchestrator in DOM with hideUpgradeBanner=true');
    assert.equal(computedChecks.patchedXbdHasOrchIcon, true, 'Patched XBd renders Orchestrator SVG icon in DOM');
    assert.equal(computedChecks.patchedXbdHasViewUsage, true, 'Patched XBd renders View Usage in DOM with hideUpgradeBanner=true');
    assert.equal(computedChecks.patchedXbdHidesUpgrade, true, 'Patched XBd hides Upgrade to AI Ultra with hideUpgradeBanner=true');
    assert.ok(computedChecks.patchedXbdSeparators >= 2, 'Patched XBd renders native separators around Orchestrator');
    assert.ifError(computedChecks.extendedError ? new Error(computedChecks.extendedError) : null);
    assert.equal(computedChecks.settingsInMenuPopup, true, 'Settings panel portals inside .agy-overlay menu popup (menu-popup sync)');
    assert.equal(computedChecks.settingsPanelWidth, 228, 'Settings panel compact width 228px');
    assert.ok(String(computedChecks.settingsPanelTransition || '').includes('0.15s'), 'Settings panel has non-zero 150ms transition: ' + computedChecks.settingsPanelTransition);
    assert.deepEqual(computedChecks.settingsSwitchSize, { w: 28, h: 16 }, 'Switch track geometry is compact 28x16');
    assert.equal(computedChecks.settingsNoFooterButtons, true, 'Menu-mounted settings panel has no Save/Cancel/footer');
    assert.ok(computedChecks.settingsCloseGeom && computedChecks.settingsCloseGeom.ok, 'Close button visible inside menu-mounted panel: ' + JSON.stringify(computedChecks.settingsCloseGeom));
    assert.ok(computedChecks.settingsInputGeom && computedChecks.settingsInputGeom.ok, 'Input visible inside menu-mounted panel: ' + JSON.stringify(computedChecks.settingsInputGeom));
    assert.equal(computedChecks.settingsClickBubblesToRoot, true, 'Clicks on switch inside flyout bubble natively up to root container (React delegation unblocked)');
    assert.equal(computedChecks.srcClean, true, 'Usage runtime has no max-h-44 or 32rem clamps and no removed rows');
    assert.equal(computedChecks.gapConstsOk, true, 'Gap constants are SUBPANEL_GAP_PX=6, SUBPANEL_RM_OFFSET=11, ORCH_SUBPANEL_RM_OFFSET=13, LEFT_FLYOUT_CSS_OFFSET=7');
    assert.ok(Math.abs(Number(computedChecks.settingsLeftGapPx) - 6) <= 0.5, 'Left settings flyout outer-border-to-outer-border gap equals 6px, got: ' + computedChecks.settingsLeftGapPx);
    assert.equal(computedChecks.orchSubVNodeOk, true, 'Orchestrator flyout D.RM has offset=11, height:auto, minHeight:0, maxHeight starting with min(440px');
    assert.equal(computedChecks.roleEffOffsetsOk, true, 'Nested role Thinking effort D.RM flyouts all have offset=13');
    assert.equal(computedChecks.customEffOffsetsOk, true, 'Custom API Thinking effort D.RM flyout has offset=11');
    assert.equal(computedChecks.orchSmallScrollOk, true, 'Orchestrator scroll list keeps fixed height across Orchestrator/Executor tab switches; h=' + computedChecks.orchSmallHeightPx);
    assert.equal(computedChecks.orchNoRightClip, true, 'Orchestrator rows do not clip effort/chevron past panel right edge');
    assert.equal(computedChecks.orchLargeScrollOk, true, 'Orchestrator large model list caps at 440px maxHeight with overflowY:auto scroll; h=' + computedChecks.orchLargeHeightPx);
    assert.ifError(computedChecks.v310PanelError ? new Error('v3.1.0 panel checks threw: ' + computedChecks.v310PanelError) : null);
    assert.equal(computedChecks.noScroll8Ok, true, 'No scrollbar for 4 Stock + 3 Custom + 1 Google Web (8 models): ' + JSON.stringify(computedChecks.noScroll8Geom));
    assert.equal(computedChecks.manyScrollOk && computedChecks.manyRightClipOk, true, 'Scrollbar appears on 16+ models without viewport overflow or right-edge clipping: ' + JSON.stringify(computedChecks.manyScrollGeom));
    assert.ok(computedChecks.tabSwitchRows && computedChecks.tabSwitchRows.rowsA === 2 && computedChecks.tabSwitchRows.rowsB >= 7, 'Orchestrator vs Executor role-filtered rows match expected counts: ' + JSON.stringify(computedChecks.tabSwitchRows));
    assert.equal(computedChecks.tabSwitchStable && computedChecks.tabSwitchRightOk, true, 'Switching Orchestrator (2) <-> Executor (7) keeps panel top/height within 1px and right edge unclipped: ' + JSON.stringify(computedChecks.tabSwitchMetrics));
    console.log('No-scroll 8 models:', JSON.stringify(computedChecks.noScroll8Geom));
    console.log('Many-scroll 18 models:', JSON.stringify(computedChecks.manyScrollGeom));
    console.log('Tab switch stability:', JSON.stringify(computedChecks.tabSwitchMetrics));
    assert.ok(computedChecks.widthSync288 && computedChecks.widthSync288.panelMatch && computedChecks.widthSync288.rowMatch && computedChecks.widthSync288.insideChecks, 'Exact 1-to-1 width sync at 288px main menu: ' + JSON.stringify(computedChecks.widthSync288));
    assert.ok(computedChecks.widthSync260 && computedChecks.widthSync260.panelMatch && computedChecks.widthSync260.rowMatch && computedChecks.widthSync260.insideChecks, 'Exact 1-to-1 width sync at 260px main menu: ' + JSON.stringify(computedChecks.widthSync260));
    console.log('Width sync 288px:', JSON.stringify(computedChecks.widthSync288));
    console.log('Width sync 260px:', JSON.stringify(computedChecks.widthSync260));
    assert.ok(computedChecks.effortAlign288 && computedChecks.effortAlign288.ok, 'Unified right-aligned effort column at 288px: ' + JSON.stringify(computedChecks.effortAlign288));
    assert.ok(computedChecks.effortAlign260 && computedChecks.effortAlign260.ok, 'Unified right-aligned effort column at 260px: ' + JSON.stringify(computedChecks.effortAlign260));
    console.log('Effort align 288px:', JSON.stringify(computedChecks.effortAlign288));
    console.log('Effort align 260px:', JSON.stringify(computedChecks.effortAlign260));
    assert.equal(computedChecks.quotaUi125Ok && computedChecks.quotaZeroNullOk && computedChecks.notifyChatDeletedFnOk, true, 'Usage UI renders honest 125% Gemini / Claude weekly-only quota rows and returns null on zero quota');
    assert.equal(computedChecks.autoSwitchSaved, true, 'Autosave: switch toggles POST immediately without keepalive; count=' + computedChecks.autoPostsCount);
    assert.equal(computedChecks.autoInvalidIgnored, true, 'Autosave: empty/invalid numeric input never POSTs corrupt config; count=' + computedChecks.autoPostsCount);
    assert.equal(computedChecks.autoBlurSaved, true, 'Autosave: valid numeric input flushes on onBlur; count=' + computedChecks.autoPostsCount);
    assert.equal(computedChecks.autoCloseKeepalive && computedChecks.autoNoDuplicateOnUnmount, true, 'Autosave: close flushes with keepalive=true and unmount does not double-POST; count=' + computedChecks.autoPostsCount);
    assert.equal(computedChecks.backspaceSafe, true, 'Backspace in input stops propagation without preventDefault');
    assert.equal(computedChecks.customRowTriggerFound, true, 'Custom API row trigger rendered');
    assert.equal(computedChecks.customClickSelected, true, 'Custom API row click selects real Redux option without calling D.BX outside render');
    assert.equal(computedChecks.customClickModeDirect, true, 'Custom API row click posts mode=direct to exit Orchestrator');
    assert.equal(computedChecks.customEffortSelected && computedChecks.customEffortNotPrevented, true, 'Custom API effort click selects real option and allows menu close');
    assert.equal(computedChecks.orchScrollHiddenX, true, 'Orchestrator scrollList overflowX=hidden and no horizontal overflow');
    assert.ok(computedChecks.orchPortaledEffortLists >= 1 && computedChecks.orchEffortOutsideScroll, 'Role Thinking effort lists are portaled outside scrollList with positive geometry');
    assert.equal(computedChecks.orchActiveHasCheck, true, 'Active role row renders check badge alongside chevron');
    assert.ok(computedChecks.orchActiveText.includes('High') && !computedChecks.orchActiveText.includes('Low'), 'Active role row shows real High effort (not Low): ' + computedChecks.orchActiveText);
    assert.ok(computedChecks.orchCarbonText.includes('Medium') && !computedChecks.orchCarbonText.includes('Low'), 'Inactive Gemini Carbon defaults to Medium: ' + computedChecks.orchCarbonText);
    assert.ok(computedChecks.orchDsText.includes('Max') && !computedChecks.orchDsText.includes('Low'), 'Inactive DeepSeek defaults to Max: ' + computedChecks.orchDsText);
    assert.notEqual(computedChecks.orchActiveChipBg, 'rgba(96, 165, 250, 0.16)', 'Active context chip no longer uses hardcoded blue');
    assert.equal(computedChecks.roleEffortSavedPref && computedChecks.roleEffortSelectedPick, true, 'Role effort click persists native pref and calls orchestratorPick.select');
    assert.ifError(computedChecks.webFixError ? new Error('Google Web menu checks failed: ' + computedChecks.webFixError) : null);
    assert.equal(computedChecks.webSectionPresent && computedChecks.webSeparatedFromCustom && computedChecks.webSectionHasLabels, true, 'Fix B: agava-google-web-section renders separately from Custom API in model menu');
    assert.equal(computedChecks.webIconNotSettings, true, 'Fix B: Google Web icon is a static icon (no agava-model-icon-settings-btn settings button)');
    assert.equal(computedChecks.webPlainClickValid, true, 'Fix B: Google Web model without efforts calls setSelectedModel with real non-synthetic option');
    assert.equal(computedChecks.webEffTriggerValid && computedChecks.webEffItemValid, true, 'Fix B: Google Web model with efforts calls setSelectedModel with real non-synthetic option from trigger and effort item');
    assert.equal(computedChecks.webRoleGroupOk, true, 'Fix B: Orchestrator role groups include a Google Web section with both web models');
    assert.equal(computedChecks.webRoleRowCompact && computedChecks.webRoleTabStable, true, 'Fix D: role model rows are compact 26px non-bold and Orchestrator/Executor switch keeps height stable');
    assert.ok(computedChecks.menuSectionSpacing && computedChecks.menuSectionSpacing.ok, 'Task 2: Custom API vs Google Web section spacing matches within 1px: ' + JSON.stringify(computedChecks.menuSectionSpacing));
    assert.ok(computedChecks.orchSectionSpacing && computedChecks.orchSectionSpacing.ok, 'Task 2: Orchestrator section spacing matches within 1px: ' + JSON.stringify(computedChecks.orchSectionSpacing));
    assert.equal(computedChecks.gwUsageBlockOk, true, 'Task 1: Google Web Usage block renders rings, timestamp, manual-only refresh, and hides when disabled: ' + JSON.stringify(computedChecks.gwUsageInfo));
    console.log('Section spacing (Model menu):', JSON.stringify(computedChecks.menuSectionSpacing));
    console.log('Section spacing (Orchestrator):', JSON.stringify(computedChecks.orchSectionSpacing));
    console.log('Google Web Usage block:', JSON.stringify(computedChecks.gwUsageInfo));

    // Pattern dumper smoke check (runs read-only inside Electron Node context; must never throw on partial/broken bundles).
    const dumperSmoke = require(path.join(appRoot, 'src', 'core', 'pattern-dumper.cjs'));
    const pdRes = dumperSmoke.checkHubPatchResolvers(xbdSmokeBundle);
    assert.ok(pdRes && pdRes.summary && Array.isArray(pdRes.checks) && pdRes.checks.length > 0 && pdRes.dryRun, 'Pattern dumper returns structured summary/checks/dryRun');
    assert.ok(pdRes.checks.every((c) => c.status === 'ok' || typeof c.snippet === 'string'), 'Non-ok pattern dumper checks include snippet field');
    const pdFull = await dumperSmoke.dumpHubBundle({ hubSourceText: xbdSmokeBundle });
    assert.equal(pdFull.ok, false, 'Pattern dumper flags incomplete hub bundle as not ok without throwing');
    assert.equal(pdFull.reportPath, undefined, 'Pattern dumper hub-only check is read-only by default');
    pass('Pattern dumper: checkHubPatchResolvers + read-only dumpHubBundle structured diagnostics verified');

    evidence.computedChecks = computedChecks;
    pass('getComputedStyle + getBoundingClientRect + autosave: compact 228px flyout without Save/Cancel, bubbling clicks, pure autosave with keepalive close flush, brand icons, Max fallback, Orchestrator footer');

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
