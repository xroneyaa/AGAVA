'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { parseArchive, readEntry } = require('../src/core/asar.cjs');
const { prepare, apply, restore, inspect, sha256, RUNTIME_VERSION } = require('../src/core/patcher.cjs');

async function fixture(t, version = '2.39.0') {
  const asar = await import('@electron/asar');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-archive-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  const install = path.join(root, 'install');
  fs.mkdirSync(path.join(source, 'dist'), { recursive: true });
  fs.mkdirSync(path.join(source, 'native'), { recursive: true });
  fs.mkdirSync(path.join(install, 'resources'), { recursive: true });
  fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({ name: 'antigravity', version }));
  fs.writeFileSync(path.join(source, 'dist/languageServer.js'), 'async function startLanguageServer(port, csrf, options = {}) {\nconst env = { ...process.env, ...loginShellEnv };\n}\n');
  fs.writeFileSync(path.join(source, 'dist/lsDefaults.js'), "exports.LS_CLOUD_CODE_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';\nexports.LS_API_SERVER_URL = 'https://generativelanguage.googleapis.com';\n");
  fs.writeFileSync(path.join(source, 'native/binary.node'), 'unpacked fixture');
  const archive = path.join(install, 'resources/app.asar');
  await asar.createPackageWithOptions(source, archive, { unpack: '**/*.node' });
  return { asar, root, install, archive };
}

test('ASAR rewrite is readable by Electron tooling and preserves unpacked files', async t => {
  const f = await fixture(t);
  const original = sha256(f.archive);
  const plan = prepare(f.install, { stageRoot: path.join(f.root, 'stage') });
  const stage = path.join(plan.directory, 'app.asar');
  const patched = parseArchive(stage);
  assert.match(readEntry(patched, 'dist/languageServer.js').toString(), /beforeStart\(\)/);
  assert.ok(readEntry(patched, 'dist/openai-bridge/core/turn-guard.cjs').equals(fs.readFileSync('src/core/turn-guard.cjs')));
  assert.ok(readEntry(patched, 'dist/openai-bridge/core/net-proxy.cjs').equals(fs.readFileSync('src/core/net-proxy.cjs')));
  assert.ok(readEntry(patched, 'dist/openai-bridge/core/system-proxy.cjs').equals(fs.readFileSync('src/core/system-proxy.cjs')));
  assert.equal(f.asar.extractFile(stage, path.join('dist', 'openai-bridge', 'bootstrap.cjs')).toString().includes('startRouter'), true);
  assert.equal(f.asar.statFile(stage, path.join('native', 'binary.node')).unpacked, true);
  assert.equal(sha256(f.archive), original);
  assert.throws(() => apply(plan.directory, { runningCheck: () => true }), /Antigravity is running/);
  assert.equal(sha256(f.archive), original);
  const receipt = apply(plan.directory, { runningCheck: () => false });
  assert.equal(inspect(f.install).installed, true);
  assert.equal(sha256(path.join(receipt.backupDir, 'app.asar')), original);
  assert.equal(fs.readFileSync(`${f.archive}.unpacked/native/binary.node`, 'utf8'), 'unpacked fixture');
  restore(f.install, { runningCheck: () => false });
  assert.equal(sha256(f.archive), original);
});

test('injected meta.cjs and bootstrap.cjs load safely without AGAVA package.json or reading Antigravity manifest', async t => {
  const f = await fixture(t, '2.41.1');
  const plan = prepare(f.install, { stageRoot: path.join(f.root, 'stage') });
  apply(plan.directory, { runningCheck: () => false });
  const extracted = path.join(f.root, 'extracted-app');
  f.asar.extractAll(f.archive, extracted);
  // Put an unrelated Antigravity-like package.json at dist/package.json (where ../../package.json resolves).
  fs.writeFileSync(path.join(extracted, 'dist', 'package.json'), JSON.stringify({ name: 'antigravity', version: '2.41.1' }));
  const probe = path.join(f.root, 'probe-meta.cjs');
  fs.writeFileSync(probe, `
'use strict';
const Module = require('node:module');
const path = require('node:path');
const assert = require('node:assert/strict');
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') {
    return { app: { isReady: () => true, whenReady: async () => {}, once: () => {}, getPath: () => process.env.AGAVA_DATA_DIR }, safeStorage: { isEncryptionAvailable: () => false } };
  }
  return origLoad.apply(this, arguments);
};
const root = ${JSON.stringify(extracted)};
const meta = require(path.join(root, 'dist', 'openai-bridge', 'core', 'meta.cjs'));
assert.equal(meta.APP_NAME, 'AGAVA');
assert.equal(meta.RUNTIME_VERSION, '3.0.0');
assert.notEqual(meta.RUNTIME_VERSION, '2.41.1');
const bootstrap = require(path.join(root, 'dist', 'openai-bridge', 'bootstrap.cjs'));
assert.equal(typeof bootstrap.beforeStart, 'function');
assert.equal(typeof bootstrap.childEnv, 'function');
console.log('META_BOOTSTRAP_OK');
`);
  const env = { ...process.env, AGAVA_DATA_DIR: path.join(f.root, 'data') };
  const output = execFileSync(process.execPath, [probe], { env, encoding: 'utf8' });
  assert.match(output, /META_BOOTSTRAP_OK/);
  // Also verify without any dist/package.json at all (exact patched app.asar layout).
  fs.unlinkSync(path.join(extracted, 'dist', 'package.json'));
  const outputMissing = execFileSync(process.execPath, [probe], { env, encoding: 'utf8' });
  assert.match(outputMissing, /META_BOOTSTRAP_OK/);
});

test('prepare embeds custom patterns document and records patternSource in plan and receipt', async t => {
  const f = await fixture(t, '2.41.1');
  const patternsModule = require('../src/core/patterns.cjs');
  const custom = { ...structuredClone(patternsModule.loadEmbeddedPatterns()), version: '2.0.77' };
  const plan = prepare(f.install, {
    stageRoot: path.join(f.root, 'stage'),
    patterns: custom,
    patternSource: { mode: 'file', version: '2.0.77', fileName: 'custom.json', filePath: 'C:\\custom.json' },
  });
  assert.equal(plan.patternSource.mode, 'file');
  assert.equal(plan.patternSource.version, '2.0.77');
  const staged = parseArchive(path.join(plan.directory, 'app.asar'));
  const embedded = JSON.parse(readEntry(staged, 'dist/openai-bridge/core/patterns.json').toString('utf8'));
  assert.equal(embedded.version, '2.0.77');
  const receipt = apply(plan.directory, { runningCheck: () => false });
  assert.equal(receipt.patternSource.mode, 'file');
  assert.equal(receipt.patternSource.version, '2.0.77');
});

test('Antigravity 2.41.1 layout is verified while untested versions require CAUTION confirmation', async t => {
  const supported = await fixture(t, '2.41.1');
  assert.equal(inspect(supported.install).supported, true);
  assert.equal(inspect(supported.install).verifiedVersion, true);
  assert.equal(inspect(supported.install).untestedVersion, false);
  const plan = prepare(supported.install, { stageRoot: path.join(supported.root, 'stage') });
  const staged = parseArchive(path.join(plan.directory, 'app.asar'));
  assert.match(readEntry(staged, 'dist/languageServer.js').toString(), new RegExp(`antigravity-openai-bridge:${RUNTIME_VERSION.replace(/\./g, '\\.')}`));
  apply(plan.directory, { runningCheck: () => false });
  assert.equal(inspect(supported.install).bridgeVersion, RUNTIME_VERSION);
  restore(supported.install, { runningCheck: () => false });
  assert.equal(inspect(supported.install).bridgeVersion, null);

  const untested = await fixture(t, '2.41.0');
  const info = inspect(untested.install);
  assert.equal(info.supported, true);
  assert.equal(info.verifiedVersion, false);
  assert.equal(info.untestedVersion, true);
  assert.equal(info.requiresConfirmation, true);
  assert.throws(() => prepare(untested.install, { stageRoot: path.join(untested.root, 'stage') }), /2\.39\.0 and 2\.41\.1|allowUntestedVersion/);
  const untestedPlan = prepare(untested.install, { stageRoot: path.join(untested.root, 'stage'), allowUntestedVersion: true });
  assert.equal(untestedPlan.untestedVersion, true);
  assert.equal(untestedPlan.allowUntestedVersion, true);
  assert.throws(() => apply(untestedPlan.directory, { runningCheck: () => false }), /allowUntestedVersion/);
  const untestedOriginalSha = sha256(untested.archive);
  const receipt = apply(untestedPlan.directory, { runningCheck: () => false, allowUntestedVersion: true });
  assert.equal(sha256(receipt.backupDir + '/app.asar'), untestedOriginalSha);
  assert.equal(inspect(untested.install).bridgeVersion, RUNTIME_VERSION);
  restore(untested.install, { runningCheck: () => false });
  assert.equal(inspect(untested.install).bridgeVersion, null);
});

test('incompatible module layout is rejected with a clear error even with allowUntestedVersion', async t => {
  const f = await fixture(t, '2.50.0');
  const { rewriteArchive } = require('../src/core/asar.cjs');
  const broken = path.join(f.root, 'broken.asar');
  rewriteArchive(f.archive, broken, { 'dist/languageServer.js': 'class LanguageServer { start() {} }\n' });
  fs.copyFileSync(broken, f.archive);
  const info = inspect(f.install);
  assert.equal(info.supported, false);
  assert.equal(info.layoutSupported, false);
  assert.match(info.layoutError, /startLanguageServer/);
  assert.throws(() => prepare(f.install, { stageRoot: path.join(f.root, 'stage'), allowUntestedVersion: true }), /required module layout anchors/);
});

test('archive operations bypass Electron asar-aware fs interception', async t => {
  const f = await fixture(t);
  const original = sha256(f.archive);
  const script = path.join(f.root, 'electron-fs-probe.cjs');
  fs.writeFileSync(script, `'use strict';
if (process.versions.electron) { try { process.noAsar = true; } catch {} }
const Module = require('node:module');
const rawFs = require('node:fs');
const path = require('node:path');
const guard = new Proxy(rawFs, {
  get(target, prop) {
    const value = Reflect.get(target, prop);
    if (typeof value !== 'function') return value;
    return (...args) => {
      for (const arg of args) {
        if (typeof arg === 'string' && /\\.asar$/i.test(arg)) throw new Error('ENOENT, not found in ' + arg);
      }
      return value.apply(target, args);
    };
  },
});
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'original-fs') return rawFs;
  if (request === 'fs' || request === 'node:fs') return guard;
  return originalLoad.call(this, request, parent, isMain);
};
const archive = ${JSON.stringify(f.archive)};
let intercepted = false;
try { guard.readFileSync(archive); } catch (error) { intercepted = /ENOENT, not found in/.test(error.message); }
const patcher = require(${JSON.stringify(require.resolve('../src/core/patcher.cjs'))});
const install = ${JSON.stringify(f.install)};
const info = patcher.inspect(install);
const plan = patcher.prepare(install, { stageRoot: ${JSON.stringify(path.join(f.root, 'stage'))} });
const receipt = patcher.apply(plan.directory, { runningCheck: () => false });
const installed = patcher.inspect(install);
patcher.restore(install, { runningCheck: () => false });
const restored = patcher.inspect(install);
process.stdout.write(JSON.stringify({ intercepted, version: info.version, installedVersion: installed.bridgeVersion,
  restoredVersion: restored.bridgeVersion, restoredSha: restored.sha256, backup: path.join(receipt.backupDir, 'app.asar') }));
`);
  const output = JSON.parse(execFileSync(process.execPath, [script], { encoding: 'utf8', timeout: 30000 }));
  assert.equal(output.intercepted, true);
  assert.equal(output.version, '2.39.0');
  assert.equal(output.installedVersion, RUNTIME_VERSION);
  assert.equal(output.restoredVersion, null);
  assert.equal(output.restoredSha, original);
  assert.equal(sha256(output.backup), original);
  assert.equal(sha256(f.archive), original);
});

test('changed source, changed stage, and unsupported versions cannot be overwritten', async t => {
  const f = await fixture(t);
  const plan = prepare(f.install, { stageRoot: path.join(f.root, 'stage') });
  fs.appendFileSync(path.join(plan.directory, 'app.asar'), 'changed');
  assert.throws(() => apply(plan.directory, { runningCheck: () => false }), /changed/);
  assert.equal(inspect(f.install).installed, false);
  fs.writeFileSync(f.archive, 'not an archive');
  assert.throws(() => inspect(f.install), /Invalid ASAR/);
});

test('restore refuses to overwrite external application modifications', async t => {
  const f = await fixture(t);
  const plan = prepare(f.install, { stageRoot: path.join(f.root, 'stage') });
  apply(plan.directory, { runningCheck: () => false });
  fs.appendFileSync(f.archive, 'external change');
  const changed = sha256(f.archive);
  assert.throws(() => restore(f.install, { runningCheck: () => false }), /No matching backup/);
  assert.equal(sha256(f.archive), changed);
});

for (const legacy of ['0.1.0', '0.1.3', '0.1.4', '0.1.5', '0.1.6', '0.1.7', '0.1.8', '0.2.0', '1.0.0', '1.1.0', '1.2.1', '2.0.0', '2.0.1', '2.0.2']) test(`a ${legacy} installation prepares its update from a checksum-verified original backup`, async t => {
  const f = await fixture(t);
  const originalSha = sha256(f.archive);
  const legacyDirectory = path.join(f.install, 'resources', `openai-bridge-backup-${originalSha.slice(0, 16)}`);
  fs.mkdirSync(legacyDirectory);
  fs.copyFileSync(f.archive, path.join(legacyDirectory, 'app.asar'));
  const legacySource = readEntry(parseArchive(f.archive), 'dist/languageServer.js').toString();
  const legacyLs = legacySource.replace('async function startLanguageServer(port, csrf, options = {}) {',
    `async function startLanguageServer(port, csrf, options = {}) {\n    /* antigravity-openai-bridge:${legacy} */\n    await require('./openai-bridge/bootstrap.cjs').beforeStart();`)
    .replace('const env = { ...process.env, ...loginShellEnv };',
      "const env = { ...process.env, ...loginShellEnv };\n        Object.assign(env, require('./openai-bridge/bootstrap.cjs').childEnv());");
  const legacyArchive = path.join(f.root, 'legacy.asar');
  const { rewriteArchive } = require('../src/core/asar.cjs');
  rewriteArchive(f.archive, legacyArchive, { 'dist/languageServer.js': legacyLs });
  fs.copyFileSync(legacyArchive, f.archive);
  const legacySha = sha256(f.archive);
  const receiptPath = path.join(legacyDirectory, 'receipt.json');
  fs.writeFileSync(receiptPath, JSON.stringify({ schemaVersion: 1, bridgeVersion: legacy,
    version: '2.39.0', installDir: f.install, sourceSha256: originalSha, installedSha256: legacySha }));
  if (legacy === '0.1.5' && process.platform === 'win32') {
    fs.writeFileSync(receiptPath, JSON.stringify({ schemaVersion: 1, bridgeVersion: legacy,
      version: '2.39.0', installDir: f.install.toUpperCase(), sourceSha256: originalSha, installedSha256: legacySha }));
  }
  assert.equal(inspect(f.install).bridgeVersion, legacy);
  const plan = prepare(f.install, { stageRoot: path.join(f.root, 'stage') });
  assert.equal(plan.upgradeFrom, legacy);
  assert.equal(plan.sourceSha256, originalSha);
  assert.equal(inspect(f.install).sha256, legacySha);
  restore(f.install, { runningCheck: () => false });
  assert.equal(inspect(f.install).sha256, originalSha);
  const receipt = apply(plan.directory, { runningCheck: () => false });
  assert.equal(inspect(f.install).bridgeVersion, RUNTIME_VERSION);
  assert.equal(receipt.sourceSha256, originalSha);
  // Clean original backup is present, so the same runtime can be re-patched safely from it.
  const repatch = prepare(f.install, { stageRoot: path.join(f.root, 'stage') });
  assert.equal(repatch.sourceSha256, originalSha);
  assert.equal(repatch.upgradeFrom, RUNTIME_VERSION);
});

for (const legacy of ['0.1.7','0.1.8']) test(`a ${legacy} installation upgrades atomically without removing the bridge first`, async t => {
  const f=await fixture(t,'2.41.1');
  const original=sha256(f.archive);
  const backupDir=path.join(f.install,'resources',`openai-bridge-backup-${original.slice(0,16)}`);
  fs.mkdirSync(backupDir);fs.copyFileSync(f.archive,path.join(backupDir,'app.asar'));
  const {rewriteArchive}=require('../src/core/asar.cjs');
  const ls=readEntry(parseArchive(f.archive),'dist/languageServer.js').toString().replace('async function startLanguageServer(port, csrf, options = {}) {',
    `async function startLanguageServer(port, csrf, options = {}) {\n/* antigravity-openai-bridge:${legacy} */\nawait require('./openai-bridge/bootstrap.cjs').beforeStart();`);
  const oldFile=path.join(f.root,'old.asar');rewriteArchive(f.archive,oldFile,{'dist/languageServer.js':ls});fs.copyFileSync(oldFile,f.archive);
  const old=sha256(f.archive);
  fs.writeFileSync(path.join(backupDir,'receipt.json'),JSON.stringify({schemaVersion:1,bridgeVersion:legacy,version:'2.41.1',installDir:f.install,sourceSha256:original,installedSha256:old}));
  const plan=prepare(f.install,{stageRoot:path.join(f.root,'stage')});
  assert.equal(plan.installedSourceSha256,old);
  assert.throws(()=>apply(plan.directory,{runningCheck:()=>true}),/Antigravity is running/);
  assert.equal(sha256(f.archive),old);
  const receipt=apply(plan.directory,{runningCheck:()=>false});
  assert.equal(receipt.previousInstalledSha256,old);assert.equal(sha256(f.archive),plan.stagedSha256);
  assert.equal(sha256(path.join(backupDir,`previous-${old.slice(0,16)}.asar`)),old);
  for(const name of ['relay.cjs','relay-manager.cjs','net-proxy.cjs','transfer.cjs']) assert.ok(readEntry(parseArchive(f.archive),'dist/openai-bridge/core/'+name).equals(fs.readFileSync('src/core/'+name)));
  restore(f.install,{runningCheck:()=>false});assert.equal(sha256(f.archive),original);
});

test('an update racing with application startup preserves the previous runtime and a usable recovery receipt', async t=>{
  const f=await fixture(t);const plan=prepare(f.install,{stageRoot:path.join(f.root,'stage')});
  const original=sha256(f.archive);let calls=0;
  assert.throws(()=>apply(plan.directory,{runningCheck:()=>++calls>1}),/started during installation/);
  assert.equal(sha256(f.archive),original);
  assert.ok(fs.existsSync(path.join(f.install,'resources',`openai-bridge-backup-${original.slice(0,16)}`,'receipt.json')));
});

test('re-patch on an already patched installation builds from the clean backup without double injection and preserves restore', async t => {
  const f = await fixture(t);
  const original = sha256(f.archive);
  const firstPlan = prepare(f.install, { stageRoot: path.join(f.root, 'stage') });
  apply(firstPlan.directory, { runningCheck: () => false });
  const firstState = inspect(f.install);
  assert.equal(firstState.state, 'current');
  assert.equal(firstState.canRepatch, true);
  const backupDir = firstState.backupChain[0].directory;
  const backupFile = path.join(backupDir, 'app.asar');
  const backupBefore = sha256(backupFile);
  const receiptBefore = fs.readFileSync(path.join(backupDir, 'receipt.json'), 'utf8');

  // Second prepare + apply strictly from the verified clean original backup.
  const secondPlan = prepare(f.install, { stageRoot: path.join(f.root, 'stage') });
  assert.equal(secondPlan.sourceSha256, original);
  assert.equal(secondPlan.upgradeFrom, RUNTIME_VERSION);
  const secondReceipt = apply(secondPlan.directory, { runningCheck: () => false });
  assert.equal(secondReceipt.sourceSha256, original);
  assert.equal(sha256(backupFile), backupBefore, 'clean original backup must never be overwritten');
  assert.equal(JSON.parse(fs.readFileSync(path.join(backupDir, 'receipt.json'), 'utf8')).sourceSha256, original);

  // No double injection in languageServer.js and only one patched runtime tree.
  const patchedArchive = parseArchive(f.archive);
  const ls = readEntry(patchedArchive, 'dist/languageServer.js').toString('utf8');
  assert.equal((ls.match(/antigravity-openai-bridge:/g) || []).length, 1);
  assert.equal((ls.match(/require\('\.\/openai-bridge\/bootstrap\.cjs'\)\.beforeStart\(\)/g) || []).length, 1);
  assert.equal((ls.match(/require\('\.\/openai-bridge\/bootstrap\.cjs'\)\.childEnv\(\)/g) || []).length, 1);
  assert.equal(inspect(f.install).state, 'current');
  assert.equal(inspect(f.install).canRepatch, true);

  // Restore after re-patch still returns the original clean archive.
  restore(f.install, { runningCheck: () => false });
  assert.equal(sha256(f.archive), original);
  assert.equal(inspect(f.install).state, 'notInstalled');
});

test('patched installation without a valid clean backup blocks re-patch with a clear message', async t => {
  const f = await fixture(t);
  const firstPlan = prepare(f.install, { stageRoot: path.join(f.root, 'stage') });
  apply(firstPlan.directory, { runningCheck: () => false });
  const info = inspect(f.install);
  const backupDir = info.backupChain[0].directory;
  fs.appendFileSync(path.join(backupDir, 'app.asar'), 'tampered');
  const tampered = inspect(f.install);
  assert.equal(tampered.state, 'current');
  assert.equal(tampered.canRepatch, false);
  assert.throws(() => prepare(f.install, { stageRoot: path.join(f.root, 'stage') }), /verified clean original backup|restore the original/i);
});
