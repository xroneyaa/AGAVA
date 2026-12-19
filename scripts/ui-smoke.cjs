'use strict';
// Native Electron smoke: real main/preload/IPC and synthetic, disposable data only.
// Usage: node scripts/ui-smoke.cjs [--app-root <source directory or packaged app.asar>]
// Only the native model-diagnostic confirmation is stubbed, always to Cancel.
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
  // A fixture manifest supplies the real release version through normal Electron startup.
  const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  fs.writeFileSync(path.join(launch, 'package.json'), JSON.stringify({ name: 'bridge-native-ui-smoke', version, main: 'bootstrap.cjs' }));
  fs.writeFileSync(path.join(launch, 'bootstrap.cjs'), `process.argv.push('--smoke-fixture', ${JSON.stringify(fixture)}, '--app-root', ${JSON.stringify(appRoot)}); require(${JSON.stringify(__filename)});\n`);
  const electron = process.versions.electron ? process.execPath : require('electron');
  const env = { ...process.env, USERPROFILE: home, HOME: home, APPDATA: appData, LOCALAPPDATA: localData };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(electron, [launch], { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 75000, maxBuffer: 4 * 1024 * 1024, windowsHide: false });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) console.error(result.error);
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
  const evidence = { ok: false, appRoot, fixture, screenshots: [], assertions: [], rendererErrors: [], nativeConfirmations: [], limits: [
    'Synthetic example.invalid endpoint only; no provider request, discovery, relay start, install, restore, context setting, file picker or external link is invoked.',
    'The native cost confirmation is stubbed to Cancel, not visually user-tested.',
    'Main-window IPC works through the real sandboxed preload; foreign sender rejection is exercised. The frame guard is source-asserted because production CSP blocks subframes.',
    'Keyboard tab semantics are exercised through DOM key events, not an accessibility-tree or screen-reader audit.',
  ] };
  // Set and assert the fixture home BEFORE loading any application module.
  process.env.USERPROFILE = home;
  process.env.HOME = home;
  process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
  process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
  assert.equal(path.resolve(os.homedir()), home, 'os.homedir must be the isolated fixture');
  assert.equal(path.dirname(fixture), path.join(root, '.stage'));
  const { app, BrowserWindow, dialog } = require('electron');
  const resultFile = path.join(fixture, 'result.json');
  const pass = label => { evidence.assertions.push(label); console.log(`PASS ${label}`); };
  let finished = false;
  const finish = (ok, error) => {
    if (finished) return;
    finished = true;
    clearTimeout(watchdog);
    evidence.ok = ok;
    if (error) { evidence.error = String(error.stack || error); console.error(evidence.error); }
    fs.writeFileSync(resultFile, JSON.stringify(evidence, null, 2) + '\n');
    console.log(`Native UI smoke ${ok ? 'passed' : 'failed'}: ${resultFile}`);
    app.exit(ok ? 0 : 1);
  };
  // Execution deadline only, not a process/status polling loop.
  const watchdog = setTimeout(() => finish(false, new Error('Native UI smoke exceeded the 60 second execution deadline.')), 60000);
  process.on('uncaughtException', error => finish(false, error));
  process.on('unhandledRejection', error => finish(false, error));
  try {
    for (const [key, directory] of [['userData', path.join(fixture, 'electron-user-data')], ['sessionData', path.join(fixture, 'electron-session-data')]]) {
      fs.mkdirSync(directory, { recursive: true }); app.setPath(key, directory);
      assert.equal(app.getPath(key), directory);
    }
    app.setPath('home', home);
    app.setPath('appData', process.env.APPDATA);
    const configModule = path.join(appRoot, 'src', 'core', 'config.cjs');
    const { CONFIG_DIR } = require(configModule);
    assert.equal(CONFIG_DIR, path.join(home, '.antigravity-openai-bridge'));
    assert.equal(fs.existsSync(CONFIG_DIR), false, 'No pre-existing fixture config');
    const mainFile = path.join(appRoot, 'src', 'desktop', 'main.cjs');
    const mainSource = fs.readFileSync(mainFile, 'utf8');
    assert.match(mainSource, /event\.sender\s*!==\s*window\.webContents\s*\|\|\s*event\.senderFrame\s*!==\s*window\.webContents\.mainFrame/);
    const diagnosticSource = mainSource.slice(mainSource.indexOf("handle('bridge:test-model'"), mainSource.indexOf("handle('bridge:relay-status'"));
    assert.ok(diagnosticSource.indexOf('await confirm(') < diagnosticSource.indexOf('getResolved('));
    assert.match(diagnosticSource, /return \{ canceled: true, checks: \[\] \}/);
    dialog.showMessageBox = async (_window, options) => {
      assert.match(options.message, /model diagnostics|диагностику модели/i, 'Only model diagnostics may open a native confirmation in this smoke');
      assert.equal(options.defaultId, 0); assert.equal(options.cancelId, 0);
      evidence.nativeConfirmations.push({ message: options.message, detail: options.detail, response: 0 });
      return { response: 0, checkboxChecked: false };
    };
    const loaded = new Promise((resolve, reject) => {
      app.once('browser-window-created', (_event, window) => {
        const wc = window.webContents;
        wc.on('preload-error', (_event, preload, error) => { evidence.rendererErrors.push(`preload ${preload}: ${error.message}`); reject(error); });
        wc.on('console-message', details => {
          if (details.level === 'error') evidence.rendererErrors.push(details.message);
        });
        wc.once('did-fail-load', (_event, code, message) => reject(new Error(`Load failed ${code}: ${message}`)));
        wc.once('did-finish-load', () => resolve(window));
      });
    });
    require(mainFile); // Actual production main, handlers and BrowserWindow. No IPC mocks.
    const window = await loaded;
    const wc = window.webContents;
    const preferences = wc.getLastWebPreferences();
    assert.equal(preferences.sandbox, true); assert.equal(preferences.contextIsolation, true); assert.equal(preferences.nodeIntegration, false);
    assert.equal(window.getSize()[0], 1260); assert.equal(window.getSize()[1], 900);
    pass('Actual main starts the production 1260x900 sandboxed, context-isolated window');
    const dom = source => wc.executeJavaScript(`(async () => {
      const $ = selector => document.querySelector(selector);
      const $$ = selector => [...document.querySelectorAll(selector)];
      const check = (value, message) => { if (!value) throw new Error(message); };
      const input = (selector, value, type = 'input') => {
        const node = $(selector); check(node, 'Missing ' + selector);
        if (typeof value === 'boolean') node.checked = value; else node.value = value;
        node.dispatchEvent(new Event(type, { bubbles: true }));
      };
      const waitFor = predicate => new Promise(resolve => {
        if (predicate()) return resolve();
        const observer = new MutationObserver(() => { if (predicate()) { observer.disconnect(); resolve(); } });
        observer.observe(document.documentElement, { subtree: true, attributes: true, childList: true, characterData: true });
      });
      const idle = () => waitFor(() => !document.body.hasAttribute('aria-busy'));
      ${source}
    })()`, true);
    const initial = await dom(`await idle();
      check(typeof window.bridge?.initial === 'function', 'Native preload bridge missing');
      check(typeof require === 'undefined' && typeof process === 'undefined', 'Node leaked to renderer');
      check(!$('#empty').hidden && $$('.profile-card').length === 0, 'Expected empty initial state');
      check(document.documentElement.lang === 'ru', 'Russian must be default');
      check($('#app-version').textContent === 'v1.2.0', 'Expected real release version');
      return await bridge.initial();`);
    assert.deepEqual(initial.profiles, []); assert.deepEqual(initial.customPresets, []); assert.equal(initial.installDir, '');
    assert.equal(initial.version, '1.2.0'); assert.equal(initial.secureStorage, true);
    assert.equal(fs.existsSync(CONFIG_DIR), false);
    pass('Native preload and authenticated main-frame IPC load an empty fixture without config writes or Node exposure');
    const screenshot = async (name, selector) => {
      evidence.screenshotStates ||= {};
      evidence.screenshotStates[name] = await dom(`await idle();
        document.activeElement?.blur();
        if (${JSON.stringify(selector || null)}) {
          await new Promise(resolve => requestAnimationFrame(resolve));
          $(${JSON.stringify(selector || null)}).scrollIntoView({ behavior: 'instant', block: 'center' });
        }
        const state = { busy: document.body.getAttribute('aria-busy'), dialog: $('#profile-dialog').open,
          disabled: $('#save-profile').disabled, modelDetails: $('.model-details')?.open, dimensions: [innerWidth, innerHeight] };
        document.body.getBoundingClientRect();
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        if (${JSON.stringify(selector || null)}) {
          const node = $(${JSON.stringify(selector || null)});
          const bounds = node.getBoundingClientRect();
          const footer = $('.dialog-footer').getBoundingClientRect();
          state.target = { top: bounds.top, bottom: bounds.bottom, height: bounds.height, footer: footer.top,
            scrollTop: $('#profile-dialog').scrollTop };
          check(bounds.height > 0 && bounds.top >= 0 && bounds.bottom <= footer.top, 'Screenshot target outside visible dialog area');
        }
        return state;`);
      assert.equal(evidence.screenshotStates[name].busy, null);
      assert.equal(evidence.screenshotStates[name].disabled, false);
      const file = path.join(fixture, `${name}.png`);
      const image = await wc.capturePage(); assert.ok(!image.isEmpty()); fs.writeFileSync(file, image.toPNG()); evidence.screenshots.push(file);
    };
    await screenshot('empty-ru');
    await dom(`$('#add-profile').click();
      check($('#profile-dialog').open && document.activeElement.id === 'provider-name', 'Editor focus');
      input('#provider-name', 'Synthetic Example Provider'); input('#base-url', 'https://example.invalid/v1');
      input('.model-id', 'example/manual-model'); input('.model-label', 'Synthetic manual model');
      input('.parameter-mode', 'manual'); input('.context-window', '64000'); input('.output-tokens', '7000');
      input('.temperature', '0'); input('.top-p', '0'); input('.reasoning-effort', 'high'); input('.token-parameter', 'max_completion_tokens');
      input('.supports-images', true); input('#api-key', 'SMOKE-SYNTHETIC-ONLY');
      check(!$('.early-compaction').checked && $('.compaction-percent').disabled, 'Early compaction must default off with a disabled slider');
      check($('.compaction-percent').min === '50' && $('.compaction-percent').max === '95' && $('.compaction-percent').step === '1', 'Slider bounds');
      check($('.compaction-percent').closest('label').control === $('.compaction-percent'), 'Slider label association');
      input('.early-compaction', true, 'change');
      check(!$('.compaction-percent').disabled && $('.compaction-percent').value === '70', 'Default slider state');
      input('.compaction-percent', '50'); check($('.compaction-percent-value').textContent === '50%', 'Slider minimum label');
      input('.compaction-percent', '95'); check($('.compaction-percent-value').textContent === '95%', 'Slider maximum label');
      input('.compaction-percent', '85');
      input('#custom-headers', '{"X-Smoke-Fixture":"synthetic-only"}');
      $('#editor-tab-connection').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      check($('#editor-tab-models').getAttribute('aria-selected') === 'true' && document.activeElement.id === 'editor-tab-models', 'Arrow tab semantics');
      $('#editor-tab-models').dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
      check($('#editor-tab-advanced').getAttribute('aria-selected') === 'true', 'End tab semantics');
      input('#editor-language', 'en', 'change'); await idle();
      $('#editor-tab-models').click();
      check($('.temperature').value === '0' && $('.top-p').value === '0' && $('.context-window').value === '64000', 'Language/tabs rewrote manual values');
      check($('#api-key').value === 'SMOKE-SYNTHETIC-ONLY' && $('#draft-status').textContent.includes('Unsaved changes'), 'Lost draft');
      input('.output-tokens', '40000'); $('#profile-form').requestSubmit(); await idle();
      check(!$('#form-error').hidden && $('#profile-dialog').open, 'Invalid token budget saved');
      input('.output-tokens', '7000');
      $('#smart-setup').click(); await idle(); check(!$('#smart-preview').hidden, 'No real smart preview');
      check($('.temperature').value === '0' && $('.output-tokens').value === '7000', 'Preview changed draft');
      check(!$('#smart-preview').textContent.includes('SMOKE-SYNTHETIC-ONLY') && !$('#smart-preview').textContent.includes('X-Smoke-Fixture'), 'Preview leaked secret');
      $('#dismiss-smart-setup').click();
      input('#custom-preset-name', 'Synthetic safe preset'); $('#save-preset').click(); await idle();
      check($$('#preset option').some(option => option.value.startsWith('custom:')), 'Custom preset not returned');`);
    const presetText = fs.readFileSync(path.join(CONFIG_DIR, 'presets.json'), 'utf8');
    const preset = JSON.parse(presetText).presets[0];
    assert.doesNotMatch(presetText, /SMOKE-SYNTHETIC-ONLY|X-Smoke-Fixture|credentials|keyHint|"slot"/);
    assert.equal(preset.profile.models[0].id, undefined); assert.equal(preset.profile.models[0].temperature, 0); assert.equal(preset.profile.models[0].topP, 0);
    assert.equal(fs.existsSync(path.join(CONFIG_DIR, 'config.json')), false);
    pass('RU/EN draft retention, keyboard tabs, token validation, secret-free smart preview and safe saved preset use real IPC');
    await dom(`$('#form-error').hidden = true; $('#editor-tab-models').click(); $('.model-details').open = true; $('#editor-tab-models').scrollIntoView({ block: 'start' });`);
    await screenshot('editor-en');
    await screenshot('early-compaction-en', '.compaction-percent');
    await dom(`$('#profile-form').requestSubmit(); await idle();
      check(!$('#profile-dialog').open && $$('.profile-card').length === 1, 'Profile save failed');
      check($('#api-key').value === '' && $('#custom-headers').value === '', 'Secrets not cleared from editor');`);
    let saved = await dom('return (await bridge.initial()).profiles[0];');
    assert.equal(saved.name, 'Synthetic Example Provider'); assert.equal(saved.baseUrl, 'https://example.invalid/v1');
    assert.equal(saved.models[0].temperature, 0); assert.equal(saved.models[0].topP, 0); assert.equal(saved.models[0].parameterMode, 'manual');
    assert.equal(saved.models[0].contextWindow, 64000); assert.equal(saved.models[0].maxOutputTokens, 7000); assert.equal(saved.models[0].reasoningEffort, 'high');
    assert.equal(saved.models[0].earlyCompaction, true);
    assert.equal(saved.models[0].compactionPercent, 85);
    const ids = { provider: saved.id, model: saved.models[0].id, slot: saved.models[0].slot };
    const configText = fs.readFileSync(path.join(CONFIG_DIR, 'config.json'), 'utf8');
    assert.doesNotMatch(configText, /SMOKE-SYNTHETIC-ONLY|synthetic-only/);
    assert.equal(JSON.parse(configText).profiles[0].credentialFormat, 'windows-dpapi-current-user-v1');
    pass('Real ConfigStore saves synthetic credentials using Windows CurrentUser DPAPI and exact manual zero values');
    await dom(`$('.card-actions').children[1].click();
      check($('.model-form').dataset.id && $('.temperature').value === '0' && $('.top-p').value === '0', 'Saved model values/IDs changed');
      $('#editor-tab-advanced').click();
      check($('#api-key').value === '' && $('#key-help').textContent.includes('saved key'), 'Saved secret exposed');
      $('#profile-form').requestSubmit(); await idle();
      check(!$('#profile-dialog').open, 'Roundtrip save failed');`);
    saved = await dom('return (await bridge.initial()).profiles[0];');
    assert.deepEqual({ provider: saved.id, model: saved.models[0].id, slot: saved.models[0].slot }, ids);
    assert.equal(saved.models[0].temperature, 0); assert.equal(saved.models[0].topP, 0); assert.equal(saved.models[0].maxOutputTokens, 7000);
    assert.equal(saved.models[0].earlyCompaction, true);
    assert.equal(saved.models[0].compactionPercent, 85);
    pass('Edit/save roundtrip preserves saved IDs/slots, manual settings and encrypted credentials');
    await dom(`$('.card-actions').children[1].click();
      check($('.early-compaction').checked && $('.compaction-percent').value === '85', 'Slider value not restored');
      input('.early-compaction', false, 'change');
      check($('.compaction-percent').disabled && $('.compaction-percent').value === '85', 'Disabled slider lost percentage');
      $('#profile-form').requestSubmit(); await idle();
      check(!$('#profile-dialog').open, 'Opt-out save failed');`);
    saved = await dom('return (await bridge.initial()).profiles[0];');
    assert.equal(saved.models[0].earlyCompaction, false);
    assert.equal(saved.models[0].compactionPercent, 85);
    await dom(`$('.card-actions').children[1].click();
      check(!$('.early-compaction').checked && $('.compaction-percent').disabled && $('.compaction-percent').value === '85', 'Opt-out did not roundtrip');
      $('#cancel-editor').click();`);
    pass('Native slider covers 50–95%, preserves the selected percentage, and remains disabled after saved opt-out');
    await dom(`$('#notice').hidden = true; $('[data-page="providers"]').click(); window.scrollTo(0, 0);`);
    await screenshot('providers-en');
    await dom(`$('[data-page="diagnostics"]').click();
      $('#run-diagnostics').click(); await idle();
      check($('#diagnostic-report').textContent.includes('Diagnostic cancelled'), 'Native cancellation not neutral');
      check($('#diagnostic-report').textContent.includes('No provider requests were sent'), 'Missing cancel explanation');
      check(!$('#diagnostic-report').querySelector('.error-text, .success-text, .warning-text'), 'Cancel styled as a result/failure');
      input('#language', 'ru', 'change'); await idle();
      check($('#diagnostic-report').textContent.includes('Диагностика отменена'), 'Cancellation not localized');
      input('#language', 'en', 'change'); await idle();`);
    assert.equal(evidence.nativeConfirmations.length, 1);
    pass('Run diagnostics reaches mandatory native cost confirmation; Cancel produces neutral localized report before any provider resolution/request');
    await screenshot('diagnostics-cancelled-en');
    await dom(`$('[data-page="integration"]').click(); await idle();
      check($('#install-dir').value === '', 'Fixture discovered an outside install');
      check($('#prepare').disabled && $('#apply').disabled && $('#restore').disabled, 'Uninspected integration actions enabled');
      $('#tab-runtime').click();
      check($('#tab-runtime').getAttribute('aria-selected') === 'true', 'Integration tabs failed');
      $('#refresh-relays').click(); await idle();
      check($('#relay-statuses').textContent.includes('No manager diagnostic relay running'), 'Unexpected relay state');
      $('#tab-install').click();`);
    pass('Integration stays uninspected and disabled; read-only local relay status reports no listener');
    await screenshot('integration-en');
    // Exercise the actual handler's sender rejection without replacing IPC or relaxing security.
    const outsider = new BrowserWindow({ show: false, webPreferences: { preload: path.join(appRoot, 'src', 'desktop', 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
    await outsider.loadFile(path.join(appRoot, 'src', 'desktop', 'index.html'));
    const rejection = await outsider.webContents.executeJavaScript(`bridge.initial().then(() => 'UNEXPECTED_ACCEPT', error => error.message)`);
    assert.match(rejection, /Invalid application window/);
    outsider.destroy();
    pass('Foreign sandboxed window is rejected by the real sender/main-frame IPC access guard');
    assert.equal(evidence.rendererErrors.length, 0, evidence.rendererErrors.join('\n'));
    assert.deepEqual(fs.readdirSync(CONFIG_DIR).sort(), ['config.json', 'manager-preferences.json', 'presets.json']);
    evidence.releaseVersion = initial.version;
    evidence.isolation = { home: os.homedir(), configDir: CONFIG_DIR, userData: app.getPath('userData'), sessionData: app.getPath('sessionData') };
    finish(true);
  } catch (error) { finish(false, error); }
}
