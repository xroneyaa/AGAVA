'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { rewriteArchive } = require('../src/core/asar.cjs');
const patcher = require('../src/core/patcher.cjs');
const patterns = require('../src/core/patterns.cjs');
const { createLauncherPatternsService, validateDumpOptions, validateSourceInput, runDumpWorker } = require('../src/core/launcher-patterns.cjs');
const { selectDumpArchive, performDump } = require('../src/core/launcher-patterns-worker.cjs');
const { load } = require('./helpers/desktop-dom.cjs');

function temp(t) {
  const parent = process.env.AGAVA_TEST_ARTIFACT_DIR || os.tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  const directory = fs.mkdtempSync(path.join(parent, 'agava-launcher-patterns-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}
function fixture(t) {
  const directory = temp(t);
  const installDir = path.join(directory, 'Antigravity');
  const archivePath = path.join(installDir, 'resources', 'app.asar');
  const backupRoot = path.join(directory, 'data', 'backups');
  const dumps = path.join(directory, 'data', 'dumps');
  fs.mkdirSync(path.dirname(archivePath), { recursive: true });
  fs.mkdirSync(backupRoot, { recursive: true });
  const base = path.join(directory, 'base.asar');
  const json = Buffer.from(JSON.stringify({ files: {} }));
  const padded = Math.ceil((json.length + 4) / 4) * 4;
  const pickle = Buffer.alloc(4 + padded);
  pickle.writeUInt32LE(padded); pickle.writeUInt32LE(json.length, 4); json.copy(pickle, 8);
  const prefix = Buffer.alloc(8); prefix.writeUInt32LE(4); prefix.writeUInt32LE(pickle.length, 4);
  fs.writeFileSync(base, Buffer.concat([prefix, pickle]));
  const entries = {
    'package.json': JSON.stringify({ name: 'antigravity', version: '2.41.1' }),
    'dist/languageServer.js': 'async function startLanguageServer(port, csrf, options = {}) {}\nconst env = { ...process.env, ...loginShellEnv };\n',
    'dist/lsDefaults.js': "exports.LS_CLOUD_CODE_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';\nexports.LS_API_SERVER_URL = 'https://generativelanguage.googleapis.com';\n",
    'dist/utils.js': 'function getHubWebContents(win) { return win; }\n',
    'dist/keybindings.js': "hubContents?.on('before-input-event', handleBeforeInput);\n",
    'dist/menu.js': "const item = { accelerator: 'CmdOrCtrl+Shift+N' };\n",
  };
  rewriteArchive(base, archivePath, entries);
  return { directory, installDir, archivePath, backupRoot, dumps, entries };
}
function backup(f, changes = {}, { patched = false, suffix = '' } = {}) {
  const clean = path.join(f.directory, `clean${suffix}.asar`);
  if (patched) rewriteArchive(f.archivePath, clean, { 'dist/languageServer.js': f.entries['dist/languageServer.js'] + '\n' + patcher.MARKER });
  else if (suffix) rewriteArchive(f.archivePath, clean, { 'dist/utils.js': 'function getHubWebContents(win) { return win; }\n//' + suffix });
  else fs.copyFileSync(f.archivePath, clean);
  const sourceSha256 = patcher.sha256(clean);
  const id = 'openai-bridge-backup-' + sourceSha256.slice(0, 16);
  const directory = path.join(f.backupRoot, id);
  fs.mkdirSync(directory, { recursive: true });
  fs.copyFileSync(clean, path.join(directory, 'app.asar'));
  const receipt = { version: '2.41.1', installDir: f.installDir, sourceSha256,
    installedSha256: patcher.sha256(f.archivePath), preparedAt: '2026-12-19T00:00:00.000Z', ...changes };
  fs.writeFileSync(path.join(directory, 'receipt.json'), JSON.stringify(receipt));
  return { id, directory, archivePath: path.join(directory, 'app.asar'), receipt };
}
function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
function status(overrides = {}) {
  return {
    source: 'embedded', schemaVersion: 1, version: '2.0.3', updatedAt: '2026-12-19T00:00:00.000Z',
    fetchedAt: null, busy: null, phase: null, error: null, lastDump: null,
    selection: { mode: 'embedded', filePath: '' },
    activePatternSource: { mode: 'embedded', ok: true, error: null, filePath: '', fileName: '', version: '2.0.3', schemaVersion: 1, updatedAt: '2026-12-19T00:00:00.000Z' },
    latestDumpFile: null,
    ...overrides,
  };
}
function dumpResult(overrides = {}) { return { antigravityVersion: '2.41.1', summary: { total: 13, ok: 10, missing: 2, ambiguous: 1 },
  brokenAnchorIds: ['missing-id', 'ambiguous-id'], archiveSource: 'backup', archivePath: 'C:\\Data\\backup\\app.asar',
  reportPath: 'C:\\Data\\dumps\\report.json', draftPath: 'C:\\Data\\dumps\\draft.json', ...overrides }; }

test('launcher dump options reject non-records, unknown keys, control characters and relative paths', () => {
  for (const bad of [null, [], '', true, { archivePath: 'C:\\other' }, { installDir: {} }, { installDir: 'relative' }, { installDir: 'C:\\a\n' }]) {
    assert.throws(() => validateDumpOptions(bad), /Invalid|Unknown|absolute/);
  }
  assert.deepEqual(validateDumpOptions(), {});
  assert.deepEqual(validateDumpOptions({ installDir: '  ' }), {});
  const installDir = path.resolve('fixture');
  assert.deepEqual(validateDumpOptions({ installDir }), { installDir });
});

test('read-only mirror verifier enforces installation, checksum, clean archive, version and backup ID', t => {
  const f = fixture(t); const b = backup(f);
  const before = fs.readFileSync(f.archivePath);
  assert.equal(patcher.verifyBackup(b.directory, f.installDir, b.receipt.installedSha256).valid, true);
  assert.equal(patcher.verifyBackup(b.directory, path.join(f.directory, 'other'), b.receipt.installedSha256).valid, false);
  fs.appendFileSync(b.archivePath, 'corrupt');
  assert.match(patcher.verifyBackup(b.directory, f.installDir).error, /checksum/);
  fs.copyFileSync(path.join(f.directory, 'clean.asar'), b.archivePath);
  fs.writeFileSync(path.join(b.directory, 'receipt.json'), JSON.stringify({ ...b.receipt, version: '2.39.0' }));
  assert.equal(patcher.verifyBackup(b.directory, f.installDir).valid, false);
  fs.writeFileSync(path.join(b.directory, 'receipt.json'), JSON.stringify(b.receipt));
  const renamed = path.join(f.backupRoot, 'openai-bridge-backup-0000000000000000'); fs.renameSync(b.directory, renamed);
  assert.equal(patcher.verifyBackup(renamed, f.installDir).valid, false);
  const dirty = backup(f, {}, { patched: true, suffix: 'dirty' });
  assert.equal(patcher.verifyBackup(dirty.directory, f.installDir).valid, false);
  assert.deepEqual(fs.readFileSync(f.archivePath), before);
});

test('dump source prefers a valid clean matching AGAVA mirror, not a newer unrelated or corrupt backup', t => {
  const f = fixture(t); const good = backup(f);
  const unrelated = backup(f, { installDir: path.join(f.directory, 'other') }, { suffix: 'unrelated' });
  const changedHash = backup(f, { installedSha256: 'a'.repeat(64) }, { suffix: 'hash-mismatch' });
  const corrupt = backup(f, {}, { suffix: 'corrupt' }); fs.appendFileSync(corrupt.archivePath, 'changed');
  const source = selectDumpArchive({ installDir: f.installDir, backupsDirectory: f.backupRoot });
  assert.equal(source.archiveSource, 'backup'); assert.equal(source.backupId, good.id); assert.equal(source.archivePath, good.archivePath);
  assert.ok(unrelated.id !== changedHash.id);
  fs.rmSync(good.directory, { recursive: true });
  const fallback = selectDumpArchive({ installDir: f.installDir, backupsDirectory: f.backupRoot });
  assert.equal(fallback.archiveSource, 'current'); assert.equal(fallback.archivePath, f.archivePath);
});

test('mirror matching permits previous installed hash and the restored original source hash, otherwise falls back', t => {
  const f = fixture(t); const hash = patcher.sha256(f.archivePath);
  const b = backup(f, { installedSha256: 'a'.repeat(64), previousInstalledSha256: hash }, { suffix: 'previous' });
  assert.equal(selectDumpArchive({ installDir: f.installDir, backupsDirectory: f.backupRoot }).backupId, b.id);
  fs.rmSync(b.directory, { recursive: true });
  const restored = backup(f, { installedSha256: 'b'.repeat(64) });
  assert.equal(selectDumpArchive({ installDir: f.installDir, backupsDirectory: f.backupRoot }).backupId, restored.id);
  fs.rmSync(restored.directory, { recursive: true });
  assert.equal(selectDumpArchive({ installDir: f.installDir, backupsDirectory: f.backupRoot }).archiveSource, 'current');
});

test('dump source discovers only through supplied discovery, rejects non-Antigravity archives and missing installations', t => {
  const f = fixture(t); let discovered = 0;
  const selected = selectDumpArchive({ backupsDirectory: f.backupRoot }, { discoverInstall: () => { discovered++; return f.installDir; } });
  assert.equal(discovered, 1); assert.equal(selected.installDir, f.installDir);
  assert.throws(() => selectDumpArchive({ backupsDirectory: f.backupRoot }, { discoverInstall: () => '' }), /Select/);
  rewriteArchive(f.archivePath, f.archivePath + '.other', { 'package.json': JSON.stringify({ name: 'other', version: '2.41.1' }) });
  fs.renameSync(f.archivePath + '.other', f.archivePath);
  assert.throws(() => selectDumpArchive({ installDir: f.installDir, backupsDirectory: f.backupRoot }), /identify Antigravity/);
});

test('launcher dump explicitly disables hub discovery and returns compact broken anchor IDs', async () => {
  let options; const phases = [];
  const result = await performDump({ dumpsDirectory: 'fixture-dumps', patterns: {}, agavaVersion: '2.0.3' }, phase => phases.push(phase), {
    selectArchive: () => ({ archivePath: 'fixture.asar', archiveSource: 'current', backupId: null }),
    dumpImpl: async value => { options = value; return { ...dumpResult(), archivePath: 'fixture.asar',
      checks: [{ id: 'a', status: 'ok' }, { id: 'b', status: 'missing' }, { id: 'c', status: 'ambiguous' }], patternsVersion: '2.0.3', schemaVersion: 1 }; },
  });
  assert.equal(options.hubSourceText, ''); assert.equal(Object.hasOwn(options, 'hubUrl'), false);
  assert.deepEqual(phases, ['selecting', 'scanning']); assert.deepEqual(result.brokenAnchorIds, ['b', 'c']);
});

test('pattern source selector resolves embedded, latest valid dump and custom file with validation', t => {
  const directory = temp(t);
  const dumpsDir = path.join(directory, 'dumps');
  fs.mkdirSync(dumpsDir, { recursive: true });
  const persisted = [];
  const service = createLauncherPatternsService({
    directory,
    dumpsDirectory: dumpsDir,
    onSourceChange: next => persisted.push(next),
  });
  assert.equal(service.status().selection.mode, 'embedded');
  assert.equal(service.status().activePatternSource.ok, true);
  assert.equal(service.resolveForPatch().patternSource.mode, 'embedded');

  // Switch to latest-dump when no dumps exist -> clearly unavailable.
  const noDump = service.setSource({ mode: 'latest-dump' });
  assert.equal(noDump.selection.mode, 'latest-dump');
  assert.equal(noDump.activePatternSource.ok, false);
  assert.throws(() => service.resolveForPatch(), /No valid pattern dump/);

  // Write invalid JSON, report JSON, older draft and newer draft.
  const base = patterns.loadEmbeddedPatterns();
  const oldDraft = { ...structuredClone(base), version: '2.0.3' };
  const newDraft = { ...structuredClone(base), version: '2.0.3' };
  const oldPath = path.join(dumpsDir, 'patterns-draft-2026-12-19-old.json');
  const newPath = path.join(dumpsDir, 'patterns-draft-2026-12-20-new.json');
  fs.writeFileSync(oldPath, JSON.stringify(oldDraft));
  fs.writeFileSync(newPath, JSON.stringify(newDraft));
  fs.writeFileSync(path.join(dumpsDir, 'patterns-report-2026-12-20.json'), JSON.stringify({ summary: {} }));
  fs.writeFileSync(path.join(dumpsDir, 'broken.json'), '{not-json');
  const tOld = new Date('2026-12-19T10:00:00Z');
  const tNew = new Date('2026-12-20T10:00:00Z');
  fs.utimesSync(oldPath, tOld, tOld);
  fs.utimesSync(newPath, tNew, tNew);

  const picked = service.status();
  assert.equal(picked.activePatternSource.ok, true);
  assert.equal(picked.activePatternSource.version, '2.0.3');
  assert.equal(picked.activePatternSource.fileName, 'patterns-draft-2026-12-20-new.json');
  assert.equal(service.resolveForPatch().patternSource.version, '2.0.3');

  // Custom file validation: reject missing/broken/invalid mode.
  assert.throws(() => validateSourceInput({ mode: 'unknown' }), /Unsupported/);
  assert.throws(() => service.setSource({ mode: 'file', filePath: path.join(directory, 'missing.json') }), /not found/);
  const badFile = path.join(directory, 'bad.json');
  fs.writeFileSync(badFile, JSON.stringify({ schemaVersion: 99 }));
  assert.throws(() => service.setSource({ mode: 'file', filePath: badFile }), /schemaVersion/);

  const customFile = path.join(directory, 'custom-patterns.json');
  const customDoc = { ...structuredClone(base), version: '2.0.9' };
  fs.writeFileSync(customFile, JSON.stringify(customDoc));
  const customStatus = service.setSource({ mode: 'file', filePath: customFile });
  assert.equal(customStatus.selection.mode, 'file');
  assert.equal(customStatus.activePatternSource.ok, true);
  assert.equal(customStatus.activePatternSource.version, '2.0.9');
  assert.equal(service.resolveForPatch().patternSource.filePath, path.resolve(customFile));
  assert.equal(persisted.at(-1).mode, 'file');
});

test('dedicated worker writes only synthetic report/draft while main event loop remains asynchronous', async t => {
  const f = fixture(t); const b = backup(f); const before = fs.readFileSync(f.archivePath); const embedded = fs.readFileSync(patterns.embeddedPatternsFile());
  const progress = []; let returned = false;
  const pending = runDumpWorker({ installDir: f.installDir, backupsDirectory: f.backupRoot, dumpsDirectory: f.dumps,
    patterns: patterns.loadEmbeddedPatterns(), agavaVersion: '2.0.3' }, phase => progress.push(phase)).then(value => { returned = true; return value; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(returned, false);
  const result = await pending;
  assert.equal(result.archiveSource, 'backup'); assert.equal(result.archivePath, b.archivePath);
  assert.ok(progress.includes('scanning')); assert.equal(result.summary.total, patterns.loadEmbeddedPatterns().appAsar.anchors.length);
  for (const file of [result.reportPath, result.draftPath]) { assert.equal(path.dirname(file), f.dumps); assert.equal(fs.existsSync(file), true); }
  const report = JSON.parse(fs.readFileSync(result.reportPath));
  assert.equal(report.agavaVersion, '2.0.3'); assert.equal(report.archivePath, b.archivePath);
  assert.deepEqual(fs.readFileSync(f.archivePath), before); assert.deepEqual(fs.readFileSync(patterns.embeddedPatternsFile()), embedded);
});

test('worker failures and nonzero exits reject without hanging or leaving a worker', async () => {
  class BrokenWorker extends EventEmitter { constructor() { super(); setImmediate(() => this.emit('exit', 9)); } async terminate() { this.terminated = true; } }
  await assert.rejects(() => runDumpWorker({}, () => {}, { WorkerImpl: BrokenWorker }), /without a result/);
  class FailedWorker extends EventEmitter { constructor() { super(); setImmediate(() => this.emit('message', { type: 'failure', error: 'synthetic failure' })); } async terminate() {} }
  await assert.rejects(() => runDumpWorker({}, () => {}, { WorkerImpl: FailedWorker }), /synthetic failure/);
  class ThrowingWorker { constructor() { throw new Error('cannot start'); } }
  await assert.rejects(() => runDumpWorker({}, () => {}, { WorkerImpl: ThrowingWorker }), /cannot start/);
});

test('patterns service exposes busy/progress, rejects concurrent actions and preserves last dump after failures', async t => {
  const directory = temp(t); const pending = deferred(); const events = [];
  let work = () => pending.promise;
  const service = createLauncherPatternsService({ directory, runDump: (...args) => work(...args), onProgress: value => events.push(value) });
  const dumping = service.dump({ installDir: path.resolve(directory, 'fixture') });
  assert.equal(service.status().busy, 'dump'); assert.equal(service.status().phase, 'selecting');
  await assert.rejects(() => service.dump(), /already in progress/);
  await assert.rejects(() => service.update(), /already in progress/);
  await assert.rejects(() => service.reset(), /already in progress/);
  pending.resolve(dumpResult()); const completed = await dumping;
  assert.equal(completed.busy, null); assert.equal(completed.lastDump.summary.ok, 10);
  completed.lastDump.summary.ok = 999; assert.equal(service.status().lastDump.summary.ok, 10);
  work = async () => { throw new Error('synthetic scan error'); };
  await assert.rejects(() => service.dump(), /synthetic scan error/);
  assert.equal(service.status().busy, null); assert.equal(service.status().lastDump.summary.ok, 10);
  assert.match(service.status().error, /synthetic scan error/); assert.ok(events.length >= 4);
});

test('validated GitHub update caches, reports provenance, invalid update preserves cache, reset uses embedded', async t => {
  const directory = temp(t); const document = patterns.loadEmbeddedPatterns(); const next = structuredClone(document); next.version = '2.1.99';
  let payload = next;
  const store = patterns.createPatternsStore({ directory, fetchImpl: async () => payload });
  const service = createLauncherPatternsService({ directory, patternsStore: store });
  assert.equal(service.status().source, 'embedded');
  const updated = await service.update(); assert.equal(updated.updateOk, true); assert.equal(updated.source, 'github'); assert.equal(updated.version, next.version);
  const fresh = createLauncherPatternsService({ directory, patternsStore: patterns.createPatternsStore({ directory, fetchImpl: async () => { throw new Error('offline'); } }) });
  assert.equal(fresh.status().source, 'cache');
  payload = { schemaVersion: 999 };
  const failed = await service.update(); assert.equal(failed.updateOk, false); assert.equal(failed.source, 'cache'); assert.equal(failed.version, next.version); assert.ok(failed.error);
  const reset = await service.reset(); assert.equal(reset.source, 'embedded'); assert.equal(reset.version, document.version); assert.equal(reset.error, null);
  assert.equal(reset.selection.mode, 'embedded');
  assert.equal(fs.existsSync(patterns.patternsCacheFile(directory)), false);
});

test('preload exposes only fixed patterns channels without google model dump channels', async () => {
  const calls = []; let api; const emitter = new EventEmitter();
  const ipcRenderer = { invoke: async (...args) => { calls.push(args); return { ok: true, value: status() }; },
    on: (...args) => emitter.on(...args), removeListener: (...args) => emitter.removeListener(...args) };
  const source = fs.readFileSync(path.join(__dirname, '../src/desktop/preload.cjs'), 'utf8');
  vm.runInNewContext(source, { require: name => { assert.equal(name, 'electron'); return { contextBridge: { exposeInMainWorld: (key, value) => { assert.equal(key, 'bridge'); api = value; } }, ipcRenderer }; } });
  assert.equal(api.googleModelsStatus, undefined);
  assert.equal(api.dumpGoogleModels, undefined);
  await api.patternsStatus(); await api.setPatternSource({ mode: 'latest-dump' }); await api.choosePatternFile();
  await api.dumpPatterns({ installDir: 'fixture' }); await api.updatePatterns(); await api.resetPatterns();
  assert.deepEqual(calls.map(call => call[0]), [
    'bridge:patterns-status', 'bridge:patterns-set-source', 'bridge:patterns-choose-file',
    'bridge:patterns-dump', 'bridge:patterns-update', 'bridge:patterns-reset',
  ]);
  const values = []; const stop = api.onPatternsProgress((...args) => values.push(args));
  const event = { sender: 'secret' }; const snapshot = status({ busy: 'dump' }); emitter.emit('bridge:patterns-progress', event, snapshot);
  assert.equal(values[0].length, 1); assert.equal(values[0][0], snapshot); stop(); emitter.emit('bridge:patterns-progress', event, snapshot); assert.equal(values.length, 1);
  assert.throws(() => api.onPatternsProgress('invalid'), /listener/);
  ipcRenderer.invoke = async () => ({ ok: false, error: 'synthetic IPC error' });
  await assert.rejects(() => api.patternsStatus(), /synthetic IPC error/);
});

test('new IPC handlers retain sender/frame guard, reject arbitrary options and remove google model dump handlers', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/desktop/main.cjs'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(source, /event\.sender !== window\.webContents \|\| event\.senderFrame !== window\.webContents\.mainFrame/);
  assert.match(source, /key === 'dumps' \? dumpsDir\(\)/);
  assert.doesNotMatch(source, /bridge:models-status|bridge:models-dump/);
  const handlers = {}; const calls = [];
  const begin = source.indexOf('  const noPatternArgs ='); const end = source.indexOf('\n\n  await window.loadFile', begin);
  vm.runInNewContext(source.slice(begin, end), {
    handle: (channel, fn) => { handlers[channel] = fn; },
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: ['C:\\patterns.json'] }) },
    window: {},
    locale: (_ru, en) => en,
    launcherPatterns: {
      status: () => 'status',
      setSource: value => { calls.push(value); return 'set-source'; },
      dump: options => { calls.push(options); return 'dump'; },
      update: () => 'update',
      reset: () => 'reset',
    },
  });
  assert.equal(handlers['bridge:patterns-status'](), 'status');
  for (const channel of ['status', 'update', 'reset', 'choose-file']) assert.throws(() => handlers['bridge:patterns-' + channel]({ path: 'arbitrary' }), /takes no options/);
  assert.throws(() => handlers['bridge:patterns-set-source'](), /arguments/);
  assert.equal(handlers['bridge:patterns-set-source']({ mode: 'latest-dump' }), 'set-source');
  assert.equal(await handlers['bridge:patterns-choose-file'](), 'C:\\patterns.json');
  assert.throws(() => handlers['bridge:patterns-dump']({}, {}), /arguments/);
  assert.equal(handlers['bridge:patterns-dump']({ installDir: 'selected' }), 'dump');
  assert.equal(calls.length, 2);
});

test('patterns renderer switches pattern source, browses custom file, updates status line and resets to embedded', async () => {
  const calls = [];
  let current = status();
  const bridge = {
    initial: async () => ({ version: '2.0.3', language: 'ru', installDir: 'C:\\Antigravity' }),
    patternsStatus: async () => current,
    choosePatternFile: async () => 'C:\\Custom\\patterns.json',
    setPatternSource: async input => {
      calls.push(input);
      if (input.mode === 'latest-dump') {
        current = status({
          source: 'latest-dump',
          selection: { mode: 'latest-dump', filePath: '' },
          activePatternSource: { mode: 'latest-dump', ok: true, error: null, filePath: 'C:\\Data\\dumps\\patterns-draft-latest.json', fileName: 'patterns-draft-latest.json', version: '2.0.3', schemaVersion: 1, updatedAt: '2026-12-20T00:00:00.000Z' },
        });
      } else if (input.mode === 'file') {
        current = status({
          source: 'file',
          selection: { mode: 'file', filePath: input.filePath },
          activePatternSource: { mode: 'file', ok: Boolean(input.filePath), error: input.filePath ? null : 'Select a patterns JSON file path.', filePath: input.filePath, fileName: path.basename(input.filePath || ''), version: '2.0.9', schemaVersion: 1, updatedAt: '2026-12-20T00:00:00.000Z' },
        });
      } else {
        current = status();
      }
      return current;
    },
    dumpPatterns: async () => current, updatePatterns: async () => current,
    resetPatterns: async () => { current = status(); return current; },
    setLanguage: async value => value,
  };
  const ui = await load(bridge, { uiDir: 'src/desktop' });
  assert.equal(ui.document.querySelector('#models-dump'), null);
  await ui.input('#patterns-source-mode', 'latest-dump', 'change');
  assert.equal(ui.find('#patterns-source-detail').hidden, false);
  assert.match(ui.find('#patterns-source-detail').textContent, /patterns-draft-latest\.json/);
  assert.match(ui.find('#patterns-meta').textContent, /Последний дамп/);
  await ui.input('#patterns-source-mode', 'file', 'change');
  assert.equal(ui.find('#patterns-source-file-row').hidden, false);
  await ui.click('#patterns-source-browse');
  assert.equal(ui.find('#patterns-source-path').value, 'C:\\Custom\\patterns.json');
  assert.match(ui.find('#patterns-meta').textContent, /patterns\.json/);
  await ui.click('#patterns-reset');
  assert.equal(ui.find('#patterns-source-mode').value, 'embedded');
  assert.equal(ui.find('#patterns-source-file-row').hidden, true);
  assert.match(ui.find('#patterns-meta').textContent, /Встроенные/);
});

test('patterns renderer renders progress immediately, blocks repeat clicks and uses textContent for untrusted paths', async () => {
  const pending = deferred(); const calls = []; let progress;
  const bridge = { initial: async () => ({ version: '2.0.3', language: 'ru' }), patternsStatus: async () => status(),
    dumpPatterns: async options => { calls.push(options); return pending.promise; },
    updatePatterns: async () => status(), resetPatterns: async () => status(), openFolder: async key => calls.push(key),
    onPatternsProgress: listener => { progress = listener; return () => {}; }, setLanguage: async value => value };
  const ui = await load(bridge, { uiDir: 'src/desktop' });
  assert.match(ui.find('#patterns-title').textContent, /Паттерны и дамп/);
  const clicking = ui.click('#patterns-dump');
  assert.equal(ui.find('#patterns-dump').disabled, true); assert.equal(ui.find('#patterns-update').disabled, true);
  assert.equal(ui.find('#install-dir').disabled, true); assert.equal(ui.find('#patterns-progress').hidden, false);
  assert.match(ui.find('#patterns-progress').textContent, /Проверка архива/);
  ui.find('#patterns-dump').dispatchEvent({ type: 'click' }); assert.equal(calls.length, 1);
  progress(status({ busy: 'dump', phase: 'scanning' })); assert.match(ui.find('#patterns-progress').textContent, /Поиск паттернов/);
  const untrusted = '<img src=x onerror=alert(1)>';
  pending.resolve(status({ lastDump: dumpResult({ reportPath: untrusted }) })); await clicking; await ui.settle();
  assert.equal(ui.find('#patterns-dump').disabled, false); assert.equal(ui.find('#install-dir').disabled, false);
  assert.equal(ui.find('#patterns-progress').hidden, true); assert.equal(ui.find('#patterns-result').hidden, false);
  assert.match(ui.find('#patterns-report').textContent, /<img/); assert.equal(ui.find('#patterns-report').children.length, 0);
  assert.match(ui.find('#patterns-broken').textContent, /missing-id/); assert.match(ui.find('#patterns-archive').textContent, /Проверенная копия/);
  await ui.click('#patterns-open'); assert.equal(calls.at(-1), 'dumps');
  await ui.input('#language', 'en', 'change'); assert.equal(ui.find('#patterns-title').textContent, 'Patterns & Dump');
  assert.match(ui.find('#patterns-summary').textContent, /missing 2/); assert.match(ui.find('#patterns-meta').textContent, /schema 1/);
});

test('patterns renderer keeps the last dump on update failure, resets source, and disables missing backends', async () => {
  let mode = 'initial';
  const ui = await load({ initial: async () => ({ version: '2.0.3', language: 'en' }), patternsStatus: async () => status({ source: 'cache', lastDump: dumpResult() }),
    updatePatterns: async () => { mode = 'failed'; return status({ source: 'cache', lastDump: dumpResult(), updateOk: false, error: 'synthetic offline' }); },
    resetPatterns: async () => { mode = 'reset'; return status({ lastDump: dumpResult() }); },
  }, { uiDir: 'src/desktop' });
  assert.equal(ui.find('#patterns-dump').disabled, true); assert.equal(ui.find('#patterns-open').disabled, true);
  await ui.click('#patterns-update'); assert.equal(mode, 'failed'); assert.equal(ui.find('#patterns-error').hidden, false);
  assert.match(ui.find('#patterns-error').textContent, /offline/); assert.equal(ui.find('#patterns-result').hidden, false);
  await ui.click('#patterns-reset'); assert.equal(mode, 'reset'); assert.equal(ui.find('#patterns-error').hidden, true); assert.match(ui.find('#patterns-meta').textContent, /Embedded/);
});

test('sender and main-frame guard reject untrusted patterns IPC before calling the service', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/desktop/main.cjs'), 'utf8').replace(/\r\n/g, '\n');
  const handlers = {}; const webContents = { mainFrame: {} }; let called = 0;
  const begin = source.indexOf('function handle(channel, fn)'); const end = source.indexOf('\nasync function confirm', begin);
  const context = { window: { webContents }, ipcMain: { removeHandler() {}, handle(channel, fn) { handlers[channel] = fn; } } };
  vm.runInNewContext(source.slice(begin, end) + "\nhandle('bridge:patterns-dump', () => { called++; return 'trusted'; });", { ...context, get called() { return called; }, set called(value) { called = value; } });
  const handler = handlers['bridge:patterns-dump'];
  await assert.rejects(() => handler({ sender: {}, senderFrame: webContents.mainFrame }), /Invalid application window/);
  await assert.rejects(() => handler({ sender: webContents, senderFrame: {} }), /Invalid application window/);
  assert.equal(called, 0);
  const result = await handler({ sender: webContents, senderFrame: webContents.mainFrame });
  assert.equal(result.ok, true); assert.equal(result.value, 'trusted');
});

test('renderer recovers after rejected dump and re-enables existing release links', async () => {
  const ui = await load({ initial: async () => ({ version: '2.0.3', language: 'en' }), patternsStatus: async () => status(),
    dumpPatterns: async () => { throw new Error('synthetic archive locked'); },
    checkUpdate: async () => ({ ok: true, updateAvailable: true, currentVersion: '2.0.3', latestVersion: '2.1.2', releaseUrl: 'https://github.com/xroneyaa/AGAVA/releases/tag/v2.1.2' }),
    openExternalSafe: async () => {},
  }, { uiDir: 'src/desktop' });
  await ui.click('#check-update');
  await ui.click('#patterns-dump');
  assert.equal(ui.find('#patterns-progress').hidden, true); assert.equal(ui.find('#patterns-error').hidden, false);
  assert.match(ui.find('#patterns-error').textContent, /archive locked/); assert.equal(ui.find('#patterns-dump').disabled, false);
  assert.equal(ui.find('#update-result').querySelector('button').disabled, false);
});
