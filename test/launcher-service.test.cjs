'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { compareVersions, selectAsset, parseRelease, checkForUpdate } = require('../src/core/updater.cjs');
const { findAntigravityExecutable, stopAntigravity, restartAntigravity } = require('../src/core/antigravity-control.cjs');
const { load, parse } = require('./helpers/desktop-dom.cjs');

test('update checker compares versions and selects Windows x64 portable asset from GitHub release payload', async () => {
  assert.equal(compareVersions('2.0.3', '1.2.1'), 1);
  assert.equal(compareVersions('v2.0.3', '2.0.3'), 0);
  assert.equal(compareVersions('1.2.1', '2.0.3'), -1);
  const payload = { tag_name: 'v2.1.0', name: 'AGAVA 2.1.0', prerelease: false, published_at: '2026-12-20T10:00:00Z', body: 'Notes',
    html_url: 'https://github.com/xroneyaa/AGAVA/releases/tag/v2.1.0',
    assets: [{ name: 'AGAVA-2.1.0-windows-x64.exe', browser_download_url: 'https://github.com/xroneyaa/AGAVA/releases/download/v2.1.0/AGAVA-2.1.0-windows-x64.exe', size: 123 }] };
  const parsed = parseRelease(payload, '2.0.3');
  assert.equal(parsed.updateAvailable, true);
  assert.equal(parsed.latestVersion, '2.1.0');
  assert.match(parsed.downloadUrl, /AGAVA-2\.1\.0-windows-x64\.exe$/);
  assert.equal(parseRelease({ ...payload, tag_name: 'v2.0.3' }, '2.0.3').updateAvailable, false);
  assert.equal(selectAsset(payload.assets, 'win32').name, 'AGAVA-2.1.0-windows-x64.exe');
  const offline = await checkForUpdate('2.0.3', { requestImpl: () => { throw new Error('offline'); } });
  assert.equal(offline.ok, false);
  assert.equal(offline.updateAvailable, false);
  assert.equal(offline.releasesUrl, 'https://github.com/xroneyaa/AGAVA/releases');
  const ok = await checkForUpdate('2.0.3', { releaseUrl: 'https://example.invalid/k',
    requestImpl: (url, options, callback) => { const { Readable } = require('node:stream'); const res = Readable.from([Buffer.from(JSON.stringify(payload))]); res.statusCode = 200; callback(res); return { on() {} }; } });
  assert.equal(ok.ok, true);
  assert.equal(ok.updateAvailable, true);
});

test('clean restart finds Antigravity executable, kills IDE/language_server processes and relaunches detached', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-antigravity-'));
  const resources = path.join(dir, 'resources');
  fs.mkdirSync(resources, { recursive: true });
  fs.writeFileSync(path.join(dir, 'Antigravity.exe'), 'exe');
  assert.equal(findAntigravityExecutable(dir), path.join(dir, 'Antigravity.exe'));
  assert.equal(findAntigravityExecutable(resources), path.join(dir, 'Antigravity.exe'));
  assert.equal(findAntigravityExecutable(path.join(dir, 'missing')), null);
  const killed = []; const spawned = []; let waited = 0;
  const result = await restartAntigravity(dir, {
    platform: 'win32', delayMs: 10, waitImpl: async ms => { waited += ms; },
    killImpl: image => { killed.push(image); return { status: 0 }; },
    spawnImpl: (exe, args, options) => { spawned.push({ exe, args, options }); return { pid: 4242, unref() {} }; },
  });
  assert.equal(result.restarted, true);
  assert.equal(result.pid, 4242);
  assert.deepEqual(killed, ['Antigravity.exe', 'language_server.exe', 'language_server_windows_x64.exe']);
  assert.equal(spawned[0].exe, path.join(dir, 'Antigravity.exe'));
  assert.equal(spawned[0].args.length, 0);
  assert.equal(spawned[0].options.detached, true);
  assert.equal(waited, 10);
  await assert.rejects(() => restartAntigravity(path.join(dir, 'missing'), { killImpl: () => ({ status: 0 }), spawnImpl: () => ({ unref() {} }) }), /Antigravity\.exe was not found/);
});

test('thin launcher static UI keeps strict CSP, unique IDs, localization and Antigravity-style palette', () => {
  const desktop = path.resolve(__dirname, '../src/desktop');
  const html = fs.readFileSync(path.join(desktop, 'index.html'), 'utf8');
  const renderer = fs.readFileSync(path.join(desktop, 'renderer.js'), 'utf8');
  const css = fs.readFileSync(path.join(desktop, 'style.css'), 'utf8');
  const I = require('../src/desktop/i18n.js');
  const document = parse(html);
  const ids = document.querySelectorAll('[id]').map(node => node.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ['install-dir', 'inspect', 'prepare', 'apply', 'backups', 'restore', 'restart-antigravity', 'check-update', 'open-data', 'open-logs', 'reset-proxy', 'version-caution', 'caution-confirm']) assert.ok(document.querySelector('#' + id), id);
  for (const removed of ['profiles', 'bypass-page', 'google-panel', 'system-prompt-page', 'relay-proxy-mode']) assert.equal(document.querySelector('#' + removed), null, removed);
  assert.match(html, /script-src 'self'/);
  assert.match(html, /connect-src 'none'/);
  assert.doesNotMatch(html, /unsafe-inline|unsafe-eval|style="/i);
  assert.doesNotMatch(html, /\son[a-z]+="/i);
  assert.doesNotMatch(renderer, /innerHTML|outerHTML|insertAdjacentHTML|\beval\s*\(|XMLHttpRequest/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /#111214|--background: #111214/);
  for (const locale of ['ru', 'en']) assert.match(I.t(locale, 'insideHintBody'), /AGAVA.*F8.*AGAVA/);
  assert.deepEqual(['patternsDump', 'patternsUpdate', 'patternsOpen', 'patternsReset'].map(key => I.t('en', key)),
    ['Dump patterns', 'Update from GitHub', 'Open dumps/', 'Reset']);
  assert.deepEqual(['patternsDump', 'patternsUpdate', 'patternsOpen', 'patternsReset'].map(key => I.t('ru', key)),
    ['Снять дамп паттернов', 'Обновить с GitHub', 'Открыть dumps/', 'Сбросить']);
  const keys = [...html.matchAll(/data-i18n(?:-aria|-placeholder|-title)?="([^"]+)"/g)].map(match => match[1]);
  keys.push(...[...renderer.matchAll(/\bt\('([\w]+)'/g)].map(match => match[1]));
  for (const key of keys) assert.ok(I.copy[key], 'Missing launcher translation ' + key);
  for (const key of ['insideHintTitle', 'insideHintBody', 'patchTitle', 'backupTitle', 'restartAntigravity', 'checkUpdates', 'openDataFolder', 'openLogsFolder', 'resetProxy']) assert.ok(I.copy[key], key);
});

test('launcher renderer checks installation, prepares/applies with CAUTION confirmation, restores, updates and resets proxy', async () => {
  const calls = [];
  const track = (method, handler) => async (...args) => { calls.push([method, ...args]); return handler ? handler(...args) : undefined; };
  let inspected = { version: '2.50.0', supported: true, layoutSupported: true, verifiedVersion: false, untestedVersion: true, requiresConfirmation: true,
    installed: false, canUpgrade: false, running: false, backupChain: [] };
  const bridge = {
    initial: track('initial', () => ({ installDir: 'C:\\Antigravity', version: '2.0.3', supportedVersion: '2.39.0 / 2.41.1', language: 'ru', theme: 'purple', dataDirectory: 'C:\\Data', logsDirectory: 'C:\\Data\\logs' })),
    setLanguage: track('setLanguage', value => value), setTheme: track('setTheme', value => value),
    chooseInstall: track('chooseInstall', () => 'C:\\Other\\Antigravity'),
    inspect: track('inspect', () => inspected),
    prepare: track('prepare', () => ({ version: inspected.version, directory: 'stage', files: ['dist/languageServer.js'], sourceSha256: 'abc', stagedSha256: 'def' })),
    apply: track('apply', () => ({ canceled: false })),
    restore: track('restore', () => ({ canceled: false })), restore: track('restore', () => ({ canceled: false })),
    restartAntigravity: track('restartAntigravity', () => ({ restarted: true })),
    checkUpdate: track('checkUpdate', () => ({ ok: true, updateAvailable: true, latestVersion: '2.1.0', currentVersion: '2.0.3', releaseUrl: 'https://github.com/xroneyaa/AGAVA/releases/tag/v2.1.0', downloadUrl: 'https://github.com/xroneyaa/AGAVA/releases/download/v2.1.0/AGAVA-2.1.0-windows-x64.exe' })),
    openExternalSafe: track('openExternalSafe'), openFolder: track('openFolder'), resetProxySettings: track('resetProxySettings', () => ({ changed: true })),
  };
  const ui = await load(bridge, { uiDir: 'src/desktop' });
  assert.equal(ui.document.title, 'AGAVA 2.0.3');
  assert.equal(ui.find('#version-caution').hidden, false);
  assert.match(ui.find('#version-caution-text').textContent, /2\.50\.0/);
  assert.equal(ui.find('#prepare').disabled, true);
  assert.equal(ui.find('#apply').disabled, true);
  await ui.input('#caution-confirm', true, 'change');
  assert.equal(ui.find('#prepare').disabled, false);
  await ui.click('#prepare');
  assert.equal(calls.filter(call => call[0] === 'prepare')[0][2].allowUntestedVersion, true);
  assert.equal(ui.find('#apply').disabled, false);
  await ui.click('#apply');
  assert.equal(calls.filter(call => call[0] === 'apply')[0][1].allowUntestedVersion, true);

  inspected = { version: '2.41.1', supported: true, verifiedVersion: true, untestedVersion: false, installed: true, canUpgrade: false, canRepatch: true, running: false,
    backupChain: [
      { id: 'openai-bridge-backup-0123456789abcdef', valid: true, version: '2.41.1', sourceSha256: '0123456789abcdef0123' },
      { id: 'openai-bridge-backup-fedcba9876543210', valid: true, version: '2.41.1', sourceSha256: 'fedcba9876543210fedc' },
    ] };
  await ui.click('#refresh-backups');
  assert.equal(ui.find('#version-caution').hidden, true);
  // Installed current runtime with a verified clean backup stays re-patchable from that backup.
  assert.equal(ui.find('#prepare').disabled, false);
  assert.match(ui.find('#prepare').textContent, /Переустановить патч/);
  assert.match(ui.find('#inspect-summary').textContent, /чистого бэкапа/);
  assert.equal(ui.find('#backups').querySelectorAll('button').length, 0);
  const backupRows = ui.find('#backups').querySelectorAll('.backup-row');
  assert.equal(backupRows.length, 2);
  assert.equal(backupRows[0].getAttribute('aria-selected'), 'true');
  assert.equal(backupRows[1].getAttribute('aria-selected'), 'false');
  await ui.click(backupRows[1]);
  assert.equal(ui.find('#backups').querySelectorAll('.backup-row')[1].getAttribute('aria-selected'), 'true');
  assert.equal(ui.find('#restore').disabled, false);
  await ui.click('#restore');
  const restoreCall = calls.find(call => call[0] === 'restore');
  assert.ok(restoreCall);
  assert.equal(restoreCall[2], 'openai-bridge-backup-fedcba9876543210');
  await ui.click('#restart-antigravity');
  assert.equal(calls.filter(call => call[0] === 'restartAntigravity').length, 1);
  await ui.click('#check-update');
  assert.match(ui.find('#update-result').textContent, /2\.1\.0/);
  const updateButtons = ui.find('#update-result').querySelectorAll('button');
  assert.ok(updateButtons.length >= 2);
  await ui.click(updateButtons[1]);
  assert.ok(calls.some(call => call[0] === 'openExternalSafe' && /windows-x64\.exe/.test(call[1])));
  await ui.click('#reset-proxy');
  assert.equal(calls.filter(call => call[0] === 'resetProxySettings').length, 1);
  await ui.click('#open-data'); await ui.click('#open-logs');
  assert.deepEqual(calls.filter(call => call[0] === 'openFolder').map(call => call[1]), ['data', 'logs']);
  await ui.input('#language', 'en', 'change');
  assert.match(ui.find('.hint-strip strong').textContent, /inside Antigravity/);
});

test('stopAntigravity kills only Antigravity processes, waits for exit/unlock, and rejects on timeout', async () => {
  const killed = [];
  let runningChecks = 0;
  let unlockChecks = 0;
  const ok = await stopAntigravity({
    platform: 'win32',
    killImpl: image => { killed.push(image); return { status: 0 }; },
    isRunningImpl: () => (++runningChecks < 2),
    isUnlockedImpl: () => (++unlockChecks >= 2),
    asarPath: 'C:\\Antigravity\\resources\\app.asar',
    waitImpl: async () => {},
    pollMs: 5,
    timeoutMs: 2000,
  });
  assert.equal(ok.stopped, true);
  assert.deepEqual(killed, ['Antigravity.exe', 'language_server.exe', 'language_server_windows_x64.exe']);
  assert.ok(runningChecks >= 2);
  await assert.rejects(
    () => stopAntigravity({
      platform: 'win32',
      killImpl: () => ({ status: 0 }),
      isRunningImpl: () => true,
      waitImpl: async () => {},
      pollMs: 0,
      timeoutMs: 0,
    }),
    /Could not close Antigravity processes in time/
  );
});

test('stopAntigravity scopes graceful shutdown and force PID fallback strictly to installDir', async () => {
  const gracefulCalls = [];
  const killedPids = [];
  let poll = 0;
  const ok = await stopAntigravity({
    platform: 'win32',
    installDir: 'C:\\Temp\\agava-sandbox\\app',
    findPidsImpl: () => {
      poll++;
      if (poll <= 2) return [{ pid: 4100, name: 'Antigravity.exe', executablePath: 'C:\\Temp\\agava-sandbox\\app\\Antigravity.exe' }];
      if (poll === 3) return [{ pid: 4100, name: 'Antigravity.exe', executablePath: 'C:\\Temp\\agava-sandbox\\app\\Antigravity.exe' }];
      return [];
    },
    gracefulCloseImpl: pids => { gracefulCalls.push([...pids]); },
    killPidImpl: pid => { killedPids.push(pid); return { status: 0 }; },
    isUnlockedImpl: () => true,
    waitImpl: async () => {},
    gracefulMs: 0,
    pollMs: 5,
    timeoutMs: 2000,
  });
  assert.equal(ok.stopped, true);
  assert.deepEqual(gracefulCalls, [[4100]]);
  assert.deepEqual(killedPids, [4100]);
  assert.deepEqual(ok.killed, ['4100']);
});

test('launcher keeps patch/re-patch/restore active while Antigravity is running and shows caution modal', async () => {
  const calls = [];
  const track = (method, handler) => async (...args) => { calls.push([method, ...args]); return handler ? handler(...args) : undefined; };
  let running = true;
  const backup = { id: 'openai-bridge-backup-0123456789abcdef', valid: true, version: '2.41.1', sourceSha256: '0123456789abcdef0123' };
  const bridge = {
    initial: track('initial', () => ({ installDir: 'C:\\Antigravity', version: '3.0.0', supportedVersion: '2.39.0 / 2.41.1', language: 'ru', dataDirectory: 'C:\\Data', logsDirectory: 'C:\\Data\\logs' })),
    inspect: track('inspect', () => ({ version: '2.41.1', supported: true, verifiedVersion: true, untestedVersion: false, installed: true, canUpgrade: true, canRepatch: true, running, backupChain: [backup] })),
    prepare: track('prepare', () => ({ version: '2.41.1', directory: 'stage', files: ['dist/languageServer.js'], sourceSha256: 'abc', stagedSha256: 'def' })),
    apply: track('apply', () => { running = false; return { canceled: false }; }),
    restore: track('restore', () => ({ canceled: false })),
  };
  const ui = await load(bridge, { uiDir: 'src/desktop' });
  const modal = ui.find('#close-caution-modal');
  assert.equal(modal.hidden, true);
  assert.equal(ui.find('#prepare').disabled, false);
  assert.equal(ui.find('#restore').disabled, false);
  await ui.click('#prepare');
  assert.equal(ui.find('#apply').disabled, false, 'Apply must stay active while Antigravity is running');

  // Cancel on caution modal aborts apply without touching Antigravity
  await ui.click('#apply');
  assert.equal(modal.hidden, false, 'Caution modal must open when applying with running Antigravity');
  await ui.click('#close-caution-cancel');
  assert.equal(modal.hidden, true);
  assert.equal(calls.filter(c => c[0] === 'apply').length, 0);

  // Restore while running also opens caution modal; Cancel aborts restore
  await ui.click('#restore');
  assert.equal(modal.hidden, false);
  await ui.click('#close-caution-cancel');
  assert.equal(modal.hidden, true);
  assert.equal(calls.filter(c => c[0] === 'restore').length, 0);

  // Agree on caution modal proceeds with confirmCloseRunning: true
  await ui.click('#apply');
  assert.equal(modal.hidden, false);
  await ui.click('#close-caution-confirm');
  assert.equal(modal.hidden, true);
  const applyCalls = calls.filter(c => c[0] === 'apply');
  assert.equal(applyCalls.length, 1);
  assert.equal(applyCalls[0][1].confirmCloseRunning, true);

  // When Antigravity is closed, caution modal does NOT open and apply runs immediately
  await ui.click('#prepare');
  await ui.click('#apply');
  assert.equal(modal.hidden, true);
  assert.equal(calls.filter(c => c[0] === 'apply').length, 2);
});
