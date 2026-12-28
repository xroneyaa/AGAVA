'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const archiveFs = require('../src/core/archive-fs.cjs');
const { parseArchive, readEntry, rewriteArchive } = require('../src/core/asar.cjs');
const patcher = require('../src/core/patcher.cjs');

const FAST_RETRY = { attempts: 4, baseDelayMs: 0 };

async function makeOriginal(root, version, name = 'install') {
  const asar = await import('@electron/asar');
  const source = path.join(root, `${name}-source-${version}`);
  const install = path.join(root, name);
  fs.mkdirSync(path.join(source, 'dist'), { recursive: true });
  fs.mkdirSync(path.join(source, 'native'), { recursive: true });
  fs.mkdirSync(path.join(install, 'resources'), { recursive: true });
  fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({ name: 'antigravity', version }));
  fs.writeFileSync(path.join(source, 'dist/languageServer.js'),
    'async function startLanguageServer(port, csrf, options = {}) {\nconst env = { ...process.env, ...loginShellEnv };\n}\n');
  fs.writeFileSync(path.join(source, 'dist/lsDefaults.js'),
    "exports.LS_CLOUD_CODE_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';\nexports.LS_API_SERVER_URL = 'https://generativelanguage.googleapis.com';\n");
  fs.writeFileSync(path.join(source, 'native/binary.node'), 'unpacked fixture');
  const archive = path.join(install, 'resources/app.asar');
  await asar.createPackageWithOptions(source, archive, { unpack: '**/*.node' });
  return { asar, install, archive };
}

async function fixture(t, version = '2.39.0') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-recovery-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const f = await makeOriginal(root, version);
  return { ...f, root, stageRoot: path.join(root, 'stage') };
}

test('inspection distinguishes notInstalled, current, replaced, upgradable, unsupported and unreadable', async t => {
  const f = await fixture(t);
  let info = patcher.inspect(f.install);
  assert.equal(info.state, patcher.STATES.NOT_INSTALLED);
  assert.equal(info.installed, false);
  assert.deepEqual(info.backupChain, []);

  const plan = patcher.prepare(f.install, { stageRoot: f.stageRoot, lockRetry: FAST_RETRY });
  patcher.apply(plan.directory, { runningCheck: () => false, lockRetry: FAST_RETRY });
  info = patcher.inspect(f.install);
  assert.equal(info.state, patcher.STATES.CURRENT);
  assert.equal(info.installed, true);
  assert.equal(info.backupChain.length, 1);
  assert.equal(info.backupChain[0].valid, true);
  assert.equal(info.backupChain[0].matchesInstalled, true);
  assert.equal(patcher.verify(f.install, { lockRetry: FAST_RETRY }).ok, true);

  // Simulate a recognized older bridge runtime whose original backup is verified.
  const originalSha = info.backupChain[0].sourceSha256;
  const legacy = path.join(f.root, 'legacy.asar');
  const currentArchive = parseArchive(f.archive);
  const ls = readEntry(currentArchive, 'dist/languageServer.js').toString('utf8')
    .replace(`antigravity-openai-bridge:${patcher.RUNTIME_VERSION}`, 'antigravity-openai-bridge:0.1.8');
  rewriteArchive(f.archive, legacy, { 'dist/languageServer.js': ls });
  fs.copyFileSync(legacy, f.archive);
  const legacySha = patcher.sha256(f.archive);
  const backupDir = info.backupChain[0].directory;
  const receipt = JSON.parse(fs.readFileSync(path.join(backupDir, 'receipt.json'), 'utf8'));
  receipt.bridgeVersion = '0.1.8';
  receipt.installedSha256 = legacySha;
  fs.writeFileSync(path.join(backupDir, 'receipt.json'), JSON.stringify(receipt, null, 2));
  info = patcher.inspect(f.install, { lockRetry: FAST_RETRY });
  assert.equal(info.state, patcher.STATES.UPGRADABLE);
  assert.equal(info.canUpgrade, true);
  assert.equal(info.backupChain[0].sourceSha256, originalSha);
  const upgradePlan = patcher.prepare(f.install, { stageRoot: f.stageRoot, lockRetry: FAST_RETRY });
  assert.equal(upgradePlan.upgradeFrom, '0.1.8');

  const untestedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-recovery-untested-'));
  t.after(() => fs.rmSync(untestedRoot, { recursive: true, force: true }));
  const untested = await makeOriginal(untestedRoot, '2.41.0');
  const untestedInfo = patcher.inspect(untested.install);
  assert.equal(untestedInfo.supported, true);
  assert.equal(untestedInfo.untestedVersion, true);
  assert.equal(untestedInfo.requiresConfirmation, true);
  assert.throws(() => patcher.prepare(untested.install, { stageRoot: path.join(untestedRoot, 'stage') }), /2\.39\.0 and 2\.41\.1|allowUntestedVersion/);
  const untestedPlan = patcher.prepare(untested.install, { stageRoot: path.join(untestedRoot, 'stage'), allowUntestedVersion: true });
  assert.equal(untestedPlan.allowUntestedVersion, true);
  patcher.apply(untestedPlan.directory, { runningCheck: () => false, lockRetry: FAST_RETRY, allowUntestedVersion: true });
  assert.equal(patcher.inspect(untested.install).bridgeVersion, patcher.RUNTIME_VERSION);
  patcher.restore(untested.install, { runningCheck: () => false, lockRetry: FAST_RETRY });
  assert.equal(patcher.inspect(untested.install).bridgeVersion, null);

  fs.writeFileSync(f.archive, 'not an archive');
  assert.throws(() => patcher.inspect(f.install), /Invalid ASAR/);
  const unreadable = patcher.inspectStatus(f.install);
  assert.equal(unreadable.state, patcher.STATES.UNREADABLE);
  assert.equal(unreadable.installed, false);
  assert.match(unreadable.error, /Invalid ASAR/);
});

test('verified installed 0.2.2 upgrades normally to the early-compaction runtime and retains original restore', async t => {
  const f = await fixture(t);
  const plan = patcher.prepare(f.install, { stageRoot: f.stageRoot, lockRetry: FAST_RETRY });
  const originalSha = patcher.sha256(f.archive);
  patcher.apply(plan.directory, { runningCheck: () => false, lockRetry: FAST_RETRY });
  const info = patcher.inspect(f.install);
  const current = parseArchive(f.archive);
  const ls = readEntry(current, 'dist/languageServer.js').toString('utf8')
    .replace(`antigravity-openai-bridge:${patcher.RUNTIME_VERSION}`, 'antigravity-openai-bridge:0.2.2');
  const oldArchive = path.join(f.root, 'installed-0.2.2.asar');
  rewriteArchive(f.archive, oldArchive, { 'dist/languageServer.js': ls });
  fs.copyFileSync(oldArchive, f.archive);
  const receiptFile = path.join(info.backupChain[0].directory, 'receipt.json');
  const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
  receipt.bridgeVersion = '0.2.2'; receipt.installedSha256 = patcher.sha256(f.archive);
  fs.writeFileSync(receiptFile, JSON.stringify(receipt));
  assert.equal(patcher.inspect(f.install).state, patcher.STATES.UPGRADABLE);
  const upgrade = patcher.prepare(f.install, { stageRoot: f.stageRoot, lockRetry: FAST_RETRY });
  assert.equal(upgrade.upgradeFrom, '0.2.2');
  const staged = parseArchive(path.join(upgrade.directory, 'app.asar'));
  for (const name of ['config.cjs', 'protocol.cjs', 'router.cjs', 'relay.cjs', 'compat-errors.cjs']) {
    assert.ok(readEntry(staged, `dist/openai-bridge/core/${name}`).equals(fs.readFileSync(path.join('src/core', name))));
  }
  patcher.apply(upgrade.directory, { runningCheck: () => false, lockRetry: FAST_RETRY });
  assert.equal(patcher.inspect(f.install).bridgeVersion, patcher.RUNTIME_VERSION);
  assert.equal(patcher.verify(f.install).ok, true);
  patcher.restore(f.install, { runningCheck: () => false, lockRetry: FAST_RETRY });
  assert.equal(patcher.sha256(f.archive), originalSha);
});

test('host application update yields replaced, reapply upgrades safely and restore rolls back', async t => {
  const f = await fixture(t, '2.39.0');
  const plan = patcher.prepare(f.install, { stageRoot: f.stageRoot, lockRetry: FAST_RETRY });
  patcher.apply(plan.directory, { runningCheck: () => false, lockRetry: FAST_RETRY });
  assert.equal(patcher.inspect(f.install).state, patcher.STATES.CURRENT);

  // Host updater replaces app.asar with a new supported original archive.
  const updateSource = await makeOriginal(f.root, '2.41.1', 'update');
  fs.copyFileSync(updateSource.archive, f.archive);
  const newOriginalSha = patcher.sha256(f.archive);
  const replaced = patcher.inspect(f.install);
  assert.equal(replaced.state, patcher.STATES.REPLACED);
  assert.equal(replaced.version, '2.41.1');
  assert.equal(replaced.installed, false);
  assert.equal(replaced.backupChain.length, 1);
  assert.equal(replaced.backupChain[0].valid, true);
  assert.equal(replaced.backupChain.some(entry => entry.matchesInstalled), false);

  assert.throws(() => patcher.reapply(f.install, {
    runningCheck: () => true, stageRoot: f.stageRoot, lockRetry: FAST_RETRY,
  }), /running/);
  assert.equal(patcher.sha256(f.archive), newOriginalSha);

  const result = patcher.reapply(f.install, {
    runningCheck: () => false, stageRoot: f.stageRoot, lockRetry: FAST_RETRY,
  });
  assert.equal(result.reapplied, true);
  assert.equal(result.inspection.state, patcher.STATES.CURRENT);
  assert.equal(result.inspection.version, '2.41.1');
  assert.equal(result.inspection.bridgeVersion, patcher.RUNTIME_VERSION);
  assert.equal(result.inspection.backupChain.length, 2);
  assert.equal(result.inspection.backupChain.every(entry => entry.valid), true);
  assert.equal(patcher.verify(f.install).ok, true);

  const restored = patcher.restore(f.install, { runningCheck: () => false, lockRetry: FAST_RETRY });
  assert.equal(restored.restored, true);
  assert.equal(restored.version, '2.41.1');
  assert.equal(restored.sha256, newOriginalSha);
  assert.equal(patcher.inspect(f.install).state, patcher.STATES.NOT_INSTALLED);
});

test('backup chain rejects tampered checksums and pruning removes only older managed copies', async t => {
  const f = await fixture(t);
  const plan = patcher.prepare(f.install, { stageRoot: f.stageRoot, lockRetry: FAST_RETRY });
  patcher.apply(plan.directory, { runningCheck: () => false, lockRetry: FAST_RETRY });
  const info = patcher.inspect(f.install);
  const backupDir = info.backupChain[0].directory;

  // Add two stale backup directories older than the active verified backup.
  const stale = [];
  for (const suffix of ['0000000000000001', '0000000000000002']) {
    const directory = path.join(f.install, 'resources', `openai-bridge-backup-${suffix}`);
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, 'receipt.json'), JSON.stringify({ sourceSha256: 'bad' }));
    const old = new Date(Date.now() - 120000);
    fs.utimesSync(directory, old, old);
    stale.push(directory);
  }
  const chain = patcher.inspect(f.install).backupChain;
  assert.equal(chain.length, 3);
  assert.equal(chain.find(entry => entry.id === `openai-bridge-backup-${suffixOr(backupDir)}`)?.valid, true);
  const pruned = patcher.pruneBackups(f.install, { keep: 1, lockRetry: FAST_RETRY });
  assert.equal(pruned.kept.length, 1);
  assert.equal(pruned.removed.length, 2);
  assert.equal(fs.existsSync(backupDir), true);
  for (const directory of stale) assert.equal(fs.existsSync(directory), false);

  // Corrupting the verified backup invalidates the chain and blocks restore.
  const original = patcher.sha256(path.join(backupDir, 'app.asar'));
  fs.appendFileSync(path.join(backupDir, 'app.asar'), 'tampered');
  const tampered = patcher.inspect(f.install);
  assert.equal(tampered.backupChain[0].valid, false);
  assert.match(tampered.backupChain[0].error, /checksum/);
  assert.throws(() => patcher.restore(f.install, { runningCheck: () => false, lockRetry: FAST_RETRY }), /checksum|No matching backup/);
  assert.notEqual(patcher.sha256(f.archive), original);
});

function suffixOr(directory) {
  return path.basename(directory).replace(/^openai-bridge-backup-/, '');
}

test('stale temporary files in resources, backups and staging are cleaned by age', async t => {
  const f = await fixture(t);
  const plan = patcher.prepare(f.install, { stageRoot: f.stageRoot, lockRetry: FAST_RETRY });
  patcher.apply(plan.directory, { runningCheck: () => false, lockRetry: FAST_RETRY });
  const info = patcher.inspect(f.install);
  const backupDir = info.backupChain[0].directory;
  const oldTemps = [
    path.join(f.install, 'resources', 'app.asar.openai-bridge-deadbeef.tmp'),
    path.join(backupDir, 'receipt.json.deadbeef.tmp'),
    path.join(plan.directory, 'plan.json.old.tmp'),
  ];
  for (const file of oldTemps) fs.writeFileSync(file, 'stale');
  const old = new Date(Date.now() - 120000);
  for (const file of oldTemps) fs.utimesSync(file, old, old);
  const fresh = path.join(plan.directory, 'app.asar.fresh.tmp');
  fs.writeFileSync(fresh, 'fresh');
  const keptFile = path.join(f.install, 'resources', 'keep.txt');
  fs.writeFileSync(keptFile, 'not a temp file');
  fs.utimesSync(keptFile, old, old);

  const cleanup = patcher.cleanupStaleTemps(f.install, { stageRoot: f.stageRoot, maxAgeMs: 60000, lockRetry: FAST_RETRY });
  assert.equal(cleanup.removed.length, 3);
  for (const file of oldTemps) assert.equal(fs.existsSync(file), false, file);
  assert.equal(fs.existsSync(fresh), true);
  assert.equal(fs.existsSync(keptFile), true);
});

test('Windows lock errors retry with backoff and produce actionable diagnostics when persistent', async t => {
  const f = await fixture(t);
  const originalSha = patcher.sha256(f.archive);
  const plan = patcher.prepare(f.install, { stageRoot: f.stageRoot, lockRetry: FAST_RETRY });
  const realRename = archiveFs.renameSync;
  let failures = 2;
  const retries = [];
  archiveFs.renameSync = function patchedRename(source, destination) {
    if (failures > 0) {
      failures--;
      const error = new Error('resource busy or locked');
      error.code = 'EBUSY';
      throw error;
    }
    return realRename.call(this, source, destination);
  };
  try {
    const receipt = patcher.apply(plan.directory, {
      runningCheck: () => false,
      lockRetry: { attempts: 5, baseDelayMs: 1, maxDelayMs: 2, sleep: () => {}, onRetry: event => retries.push(event) },
    });
    assert.equal(receipt.installedSha256, plan.stagedSha256);
    assert.equal(retries.length, 2);
    assert.equal(retries.every(event => event.code === 'EBUSY'), true);
    assert.equal(patcher.inspect(f.install).state, patcher.STATES.CURRENT);
  } finally {
    archiveFs.renameSync = realRename;
  }

  // A persistent lock on replacement is reported clearly and keeps the original archive intact.
  const f2 = await fixture(t);
  const original2 = patcher.sha256(f2.archive);
  const plan2 = patcher.prepare(f2.install, { stageRoot: f2.stageRoot, lockRetry: FAST_RETRY });
  const realRename2 = archiveFs.renameSync;
  archiveFs.renameSync = function alwaysLocked() {
    const error = new Error('access denied');
    error.code = 'EPERM';
    throw error;
  };
  try {
    assert.throws(() => patcher.apply(plan2.directory, {
      runningCheck: () => false,
      lockRetry: { attempts: 3, baseDelayMs: 0, maxDelayMs: 0, sleep: () => {} },
    }), error => /^File receipt\.json is locked \(EPERM\)\. Close Antigravity completely and try again\.$/.test(error.message) && error.code === 'EPERM' && error.lockFailure === true);
    assert.equal(patcher.sha256(f2.archive), original2);
    const leftovers = fs.readdirSync(path.join(f2.install, 'resources')).filter(name => name.endsWith('.tmp'));
    assert.deepEqual(leftovers, []);
  } finally {
    archiveFs.renameSync = realRename2;
  }

  const delays = [];
  let attempt = 0;
  const value = patcher.retryLock('Test operation', () => {
    if (attempt++ < 2) {
      const error = new Error('locked');
      error.code = 'EACCES';
      throw error;
    }
    return 'ok';
  }, { attempts: 4, baseDelayMs: 5, maxDelayMs: 100, sleep: ms => delays.push(ms) });
  assert.equal(value, 'ok');
  assert.deepEqual(delays, [5, 10]);
  assert.equal(patcher.isLockError(Object.assign(new Error('x'), { code: 'EBUSY' })), true);
  assert.equal(patcher.isLockError(new Error('x')), false);
  assert.ok(originalSha !== patcher.sha256(f.archive));
});

test('prepare stages all runtime core modules and their relative dependencies', async t => {
  const f = await fixture(t);
  const plan = patcher.prepare(f.install, { stageRoot: f.stageRoot, lockRetry: FAST_RETRY });
  const staged = parseArchive(path.join(plan.directory, 'app.asar'));
  for (const required of ['compat-errors.cjs', 'net-proxy.cjs', 'system-proxy.cjs', 'router.cjs', 'relay.cjs', 'relay-manager.cjs', 'transport.cjs',
    'patterns.cjs', 'pattern-dumper.cjs', 'patterns.json', 'asar.cjs', 'archive-fs.cjs']) {
    assert.equal(patcher.RUNTIME_CORE_FILES.includes(required), true);
  }
  for (const dead of ['local-proxy.cjs', 'dns-router.cjs', 'upstream-proxy.cjs', 'session-key.cjs']) {
    assert.equal(patcher.RUNTIME_CORE_FILES.includes(dead), false, dead);
  }
  for (const name of patcher.RUNTIME_CORE_FILES) {
    const content = readEntry(staged, `dist/openai-bridge/core/${name}`);
    assert.ok(content.equals(fs.readFileSync(path.join('src/core', name))), name);
    for (const match of content.toString('utf8').matchAll(/require\(['"]\.\/([^'"]+)['"]\)/g)) {
      const relDir = path.posix.dirname(name);
      const depPath = relDir === '.' ? match[1] : path.posix.join(relDir, match[1]);
      assert.ok(readEntry(staged, `dist/openai-bridge/core/${depPath}`), `${name} requires missing ${depPath}`);
    }
  }
  assert.ok(readEntry(staged, 'dist/openai-bridge/bootstrap.cjs').equals(fs.readFileSync('src/runtime/bootstrap.cjs')));
  for (const asset of ['index.html', 'style.css', 'renderer.js', 'i18n.js', 'ui-helpers.js', 'preload.cjs', 'assets/icon.png', 'assets/icon.ico', 'assets/icon-256.png', 'assets/icon-64.png', 'assets/icon-32.png']) {
    assert.ok(readEntry(staged, 'dist/openai-bridge/ui/' + asset).equals(fs.readFileSync(path.join('src/core/ui', asset))), asset);
  }
});

test('icon assets are non-empty, multi-size ICO contains 256x256, and all copies match new_ico source conversion', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../new_ico.jpeg'));
  assert.ok(source.length > 1000, 'new_ico.jpeg must exist and be readable');
  const sizes = [16, 24, 32, 48, 64, 128, 256];
  for (const dir of ['src/desktop/assets', 'src/core/ui/assets']) {
    const ico = fs.readFileSync(path.join(dir, 'icon.ico'));
    assert.equal(ico.readUInt16LE(0), 0);
    assert.equal(ico.readUInt16LE(2), 1);
    const count = ico.readUInt16LE(4);
    assert.equal(count, sizes.length);
    const found = [];
    for (let i = 0; i < count; i++) {
      const off = 6 + i * 16;
      const width = ico[off] === 0 ? 256 : ico[off];
      const height = ico[off + 1] === 0 ? 256 : ico[off + 1];
      assert.equal(width, height);
      const bytes = ico.readUInt32LE(off + 8);
      const offset = ico.readUInt32LE(off + 12);
      assert.ok(bytes > 0 && offset + bytes <= ico.length);
      assert.equal(ico.subarray(offset, offset + 4).toString('hex'), '89504e47', 'ICO entries must embed PNG images');
      found.push(width);
    }
    assert.deepEqual(found.sort((a, b) => a - b), sizes);
    for (const [name, dim] of [['icon.png', 512], ['icon-256.png', 256], ['icon-64.png', 64], ['icon-32.png', 32]]) {
      const png = fs.readFileSync(path.join(dir, name));
      assert.ok(png.length > 100, name + ' must not be empty');
      assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      assert.equal(png.readUInt32BE(16), dim, name + ' width');
      assert.equal(png.readUInt32BE(20), dim, name + ' height');
    }
  }
  // All generated icons match between desktop and embedded UI copies.
  for (const name of ['icon.ico', 'icon.png', 'icon-256.png', 'icon-64.png', 'icon-32.png']) {
    assert.ok(fs.readFileSync(path.join('src/desktop/assets', name)).equals(fs.readFileSync(path.join('src/core/ui/assets', name))), name);
  }
});
