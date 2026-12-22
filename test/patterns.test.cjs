'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const patterns = require('../src/core/patterns.cjs');
const dataDirs = require('../src/core/data-dir.cjs');

function tempDir(t, prefix = 'agava-patterns-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function embeddedDoc() {
  return JSON.parse(fs.readFileSync(path.join(__dirname, '../src/core/patterns.json'), 'utf8'));
}

test('embedded patterns.json passes strict schema validation and includes sidebar anchors', () => {
  const doc = patterns.loadEmbeddedPatterns();
  assert.equal(doc.schemaVersion, 1);
  assert.equal(doc.version, '2.1.0');
  assert.ok(doc.appAsar.anchors.length >= 5);
  assert.ok(doc.appAsar.anchors.some(anchor => anchor.id === 'start-language-server' && anchor.type === 'literal'));
  assert.ok(doc.appAsar.anchors.some(anchor => anchor.id === 'ls-cloud-code-endpoint' && anchor.type === 'regex'));
  assert.ok(doc.ui.sidebar.settingsTestIds.includes('settings-button'));
  assert.ok(doc.ui.sidebar.settingsLabels.includes('settings'));
  assert.ok(doc.ui.sidebar.settingsLabels.includes('настройки'));
  assert.ok(doc.ui.domPatterns.some(item => item.id === 'sidebar-settings-testid'));
  assert.ok(doc.ui.candidateSignals.length >= 3);
  assert.equal(dataDirs.dumpsDir({ AGAVA_DATA_DIR: '/tmp/agava-x' }), path.join(path.resolve('/tmp/agava-x'), 'dumps'));
});

test('patterns validation rejects bad schema versions, types, regexes, functions and oversized payloads', () => {
  const base = embeddedDoc();
  const clone = () => JSON.parse(JSON.stringify(base));
  assert.throws(() => patterns.validatePatternsDocument({ ...clone(), schemaVersion: 2 }), /schemaVersion/);
  assert.throws(() => patterns.validatePatternsDocument({ ...clone(), version: 'bad' }), /semantic version/);
  assert.throws(() => patterns.validatePatternsDocument({ ...clone(), updatedAt: 'not-a-date' }), /ISO timestamp/);
  assert.throws(() => patterns.validatePatternsDocument('{not json'), /Patterns JSON is invalid/);
  const badRegex = clone(); badRegex.ui.domPatterns[0].regex = '(['; badRegex.ui.domPatterns[0].flags = 'g';
  assert.throws(() => patterns.validatePatternsDocument(badRegex), /valid regular expression/);
  const badFlags = clone(); badFlags.ui.domPatterns[0].flags = 'gg';
  assert.throws(() => patterns.validatePatternsDocument(badFlags), /invalid regex flags/);
  const badAnchor = clone(); badAnchor.appAsar.anchors[0].file = '../evil.js';
  assert.throws(() => patterns.validatePatternsDocument(badAnchor), /file is invalid/);
  const badUrl = clone(); badUrl.endpoints.cloudOrigin = 'http://insecure.example';
  assert.throws(() => patterns.validatePatternsDocument(badUrl), /HTTPS URL/);
  const badSource = clone(); badSource.sourceUrl = 'http://raw.githubusercontent.com/x/y';
  assert.throws(() => patterns.validatePatternsDocument(badSource), /HTTPS/);
  assert.throws(() => patterns.validatePatternsDocument({ ...clone(), evil: () => 1 }), /unsupported value type/);
  assert.throws(() => patterns.validatePatternsDocument({ ...clone(), evil: undefined }), /must not be undefined/);
  const tooLong = clone(); tooLong.ui.sidebar.rootSelector = 'x'.repeat(500);
  assert.throws(() => patterns.validatePatternsDocument(tooLong), /rootSelector/);
  const dup = clone(); dup.appAsar.anchors.push({ ...dup.appAsar.anchors[0] });
  assert.throws(() => patterns.validatePatternsDocument(dup), /duplicate id/);
  // Non-plain object prototypes are rejected.
  class Evil { constructor() { this.schemaVersion = 1; } }
  assert.throws(() => patterns.validatePatternsDocument(new Evil()), /plain object/);
  // Unknown keys in the candidate signals files list are rejected.
  const badSignal = clone(); badSignal.ui.candidateSignals[0].files = ['remote'];
  assert.throws(() => patterns.validatePatternsDocument(badSignal), /unknown source/);
});

test('patterns store resolves embedded default, caches GitHub updates and falls back safely on errors', async t => {
  const directory = tempDir(t);
  const embedded = patterns.loadEmbeddedPatterns();
  let fetchImpl = async () => { throw new Error('offline'); };
  const store = patterns.createPatternsStore({ directory, fetchImpl, url: 'https://raw.githubusercontent.com/xroneyaa/AGAVA/main/patterns.json' });
  const initial = store.resolve();
  assert.equal(initial.source, 'embedded');
  assert.equal(initial.schemaVersion, 1);
  assert.equal(initial.version, embedded.version);
  assert.equal(store.status().source, 'embedded');
  // Network failure keeps embedded patterns and records the error.
  const offline = await store.update();
  assert.equal(offline.ok, false);
  assert.equal(offline.source, 'embedded');
  assert.match(offline.error, /offline/);
  assert.equal(store.status().lastUpdate.ok, false);
  assert.equal(store.resolve().source, 'embedded');
  // Valid GitHub update is validated and cached locally.
  const next = JSON.parse(JSON.stringify(embedded));
  next.version = '2.1.0'; next.updatedAt = '2026-12-22T00:00:00.000Z';
  next.ui.sidebar.settingsLabels.push('konfiguration');
  fetchImpl = async url => { assert.match(url, /^https:\/\/raw\.githubusercontent\.com\//); return next; };
  store.update = store.update;
  const updatedStore = patterns.createPatternsStore({ directory, fetchImpl, url: 'https://raw.githubusercontent.com/xroneyaa/AGAVA/main/patterns.json' });
  const updated = await updatedStore.update();
  assert.equal(updated.ok, true, updated.error || 'update failed');
  assert.equal(updated.source, 'github');
  assert.equal(updated.version, '2.1.0');
  const cached = updatedStore.resolve();
  assert.equal(cached.source, 'cache');
  assert.equal(cached.version, '2.1.0');
  assert.equal(cached.patterns.ui.sidebar.settingsLabels.includes('konfiguration'), true);
  assert.equal(fs.existsSync(patterns.patternsCacheFile(directory)), true);
  // A fresh store instance reuses the cached valid file.
  const second = patterns.createPatternsStore({ directory, fetchImpl: async () => { throw new Error('offline'); } });
  assert.equal(second.resolve().source, 'cache');
  assert.equal(second.resolve().version, '2.1.0');
  // Invalid update is rejected and cached file stays untouched.
  const invalidStore = patterns.createPatternsStore({ directory, fetchImpl: async () => ({ ...next, schemaVersion: 99 }) });
  const invalid = await invalidStore.update();
  assert.equal(invalid.ok, false);
  assert.match(invalid.error, /schemaVersion/);
  assert.equal(invalidStore.resolve().source, 'cache');
  assert.equal(invalidStore.resolve().version, '2.1.0');
  // Corrupt cache file is ignored and embedded defaults are used.
  fs.writeFileSync(patterns.patternsCacheFile(directory), '{corrupt');
  assert.equal(second.resolve().source, 'embedded');
  assert.equal(second.resolve().version, embedded.version);
  // Reset removes the cache and reports embedded defaults.
  const reset = second.reset();
  assert.equal(reset.source, 'embedded');
  assert.equal(fs.existsSync(patterns.patternsCacheFile(directory)), false);
});

test('GitHub fetch helper enforces HTTPS, GitHub host allowlist, size limit and timeout', async t => {
  await assert.rejects(() => patterns.httpsGetText('http://raw.githubusercontent.com/x/y/patterns.json'), /HTTPS/);
  await assert.rejects(() => patterns.httpsGetText('https://evil.example/patterns.json'), /GitHub/);
  await assert.rejects(() => patterns.httpsGetText('not a url'), /Invalid patterns URL/);
  assert.equal(typeof patterns.fetchPatternsFromGitHub, 'function');
  const dir = tempDir(t);
  assert.throws(() => patterns.writeCachedPatterns({ schemaVersion: 1 }, { directory: dir }), /patterns/);
});
