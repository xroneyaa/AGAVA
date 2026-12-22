'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ConfigStore, validateModel } = require('../src/core/config.cjs');
const { mergeCatalog, toChatRequest, toResponsesRequest, EARLY_COMPACTION_FEATURE_ENABLED } = require('../src/core/protocol.cjs');
const { compressResponsesInput, EARLY_COMPACTION_FEATURE_ENABLED: TURN_GUARD_ENABLED } = require('../src/core/turn-guard.cjs');
const { exportSafe, importSafe } = require('../src/core/transfer.cjs');
const { applyModelPreset, PresetStore } = require('../src/core/presets.cjs');
const { smartSetup } = require('../src/core/smart-setup.cjs');
const H = require('../src/desktop/ui-helpers.js');

const example = { id: 'omni', slot: 400, model: 'gpt-6.1-sol', label: 'GPT test', contextWindow: 500000,
  maxOutputTokens: 128000, reasoningEffort: 'max' };

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-early-compaction-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const storage = { isEncryptionAvailable: () => true,
    encryptString: value => Buffer.from(value), decryptString: bytes => bytes.toString() };
  return new ConfigStore(storage, directory);
}

test('Early compaction feature gates are disabled and catalog metadata is untouched', () => {
  assert.equal(EARLY_COMPACTION_FEATURE_ENABLED, false);
  assert.equal(TURN_GUARD_ENABLED, false);
  const catalog = mergeCatalog({ models: {} }, [example]);
  const entry = catalog.models['bridge-omni'];
  assert.equal(entry.maxTokens, example.contextWindow);
  assert.equal(entry.maxOutputTokens, example.maxOutputTokens);
  assert.equal(entry.modelExperiments, undefined);
  for (const earlyCompaction of [false, true, 'true']) {
    const next = mergeCatalog({ models: {} }, [{ ...example, earlyCompaction }]).models['bridge-omni'];
    assert.deepEqual(next, entry);
  }
});

test('legacy fields round-trip without changing requests or budgets', () => {
  const body = { generationConfig: { maxOutputTokens: 128000 }, contents: [
    { role: 'user', parts: [{ text: 'Read the file.' }] },
    { role: 'model', parts: [{ text: 'Answer.' }] },
  ] };
  const normal = toChatRequest(body, example, false);
  for (const earlyCompaction of [false, true]) {
    for (const compactionPercent of [50, 70, 95]) {
      const configured = toChatRequest(body, { ...example, earlyCompaction, compactionPercent }, false);
      assert.deepEqual(configured, normal);
      assert.deepEqual(toResponsesRequest(configured.payload), toResponsesRequest(normal.payload));
    }
  }
  const long = Array.from({ length: 240 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', content: `turn-${index}` }));
  assert.strictEqual(compressResponsesInput(long, 'https://xingchiapi.com/v1'), long);
});

test('legacy model settings survive save, resolve, duplicate, presets and safe transfer', t => {
  const store = fixture(t);
  const source = { name: 'Legacy', baseUrl: 'https://example.invalid/v1', apiMode: 'responses', apiKey: 'synthetic',
    models: [{ ...example, id: undefined, earlyCompaction: true, compactionPercent: 95 }], headers: { Authorization: 'never-export' } };
  const profile = store.save(source)[0];
  assert.equal(profile.models[0].earlyCompaction, true);
  assert.equal(profile.models[0].compactionPercent, 95);
  assert.equal(store.resolvedModels()[0].earlyCompaction, true);
  assert.equal(store.resolvedModels()[0].compactionPercent, 95);
  const copy = store.duplicate(profile.id, profile.revision)[1];
  assert.equal(copy.models[0].earlyCompaction, true);
  assert.equal(copy.models[0].compactionPercent, 95);
  const safe = exportSafe([source]);
  assert.equal(safe.profiles[0].models[0].earlyCompaction, true);
  assert.equal(safe.profiles[0].models[0].compactionPercent, 95);
  assert.doesNotMatch(JSON.stringify(safe), /never-export|synthetic/);
  assert.equal(importSafe(safe, store)[0].models[0].earlyCompaction, true);
  const presets = new PresetStore(store.directory);
  assert.equal(presets.save({ name: 'Guard', profile: source })[0].profile.models[0].earlyCompaction, true);
  for (const mode of ['provider-default', 'fast', 'balanced', 'deep']) {
    assert.equal(applyModelPreset(mode, source.models[0], 'responses').earlyCompaction, true);
  }
  assert.equal(smartSetup(source).profile.models[0].earlyCompaction, true);
  assert.equal(H.profileInput(source).models[0].earlyCompaction, true);
  assert.equal(H.modelValues().earlyCompaction, false);
  assert.equal(validateModel({ model: 'default', earlyCompaction: true, compactionPercent: 95 }).earlyCompaction, true);
  const uiRoot = path.join(__dirname, '..', 'src', 'core', 'ui');
  const html = fs.readFileSync(path.join(uiRoot, 'index.html'), 'utf8');
  const renderer = fs.readFileSync(path.join(uiRoot, 'renderer.js'), 'utf8');
  assert.doesNotMatch(html, /early-compaction|earlyCompaction|compaction-percent|compactionPercentLabel/i,
    'Settings HTML must not expose Early compaction controls');
  assert.doesNotMatch(renderer, /(?:querySelector|closest)\(['"`][^'"`]*(?:early-compaction|compaction-percent)|compactionPercentLabel/i,
    'Renderer must not bind Early compaction controls');
  assert.match(fs.readFileSync(path.join(uiRoot, 'ui-helpers.js'), 'utf8'), /Inactive legacy fields round-trip/);
});

test('legacy configs load without migration and invalid compatibility values remain rejected', t => {
  const store = fixture(t);
  const profile = store.save({ name: 'Legacy', baseUrl: 'https://example.invalid/v1', models: [{ model: 'legacy' }] })[0];
  const data = store.read();
  delete data.profiles[0].models[0].earlyCompaction;
  delete data.profiles[0].models[0].compactionPercent;
  fs.writeFileSync(store.file, JSON.stringify(data));
  const bytes = fs.readFileSync(store.file);
  const legacyView = store.list()[0];
  assert.equal(legacyView.models[0].earlyCompaction, false);
  assert.equal(legacyView.models[0].compactionPercent, 80);
  assert.equal(store.list()[0].revision, legacyView.revision);
  assert.deepEqual(fs.readFileSync(store.file), bytes);
  const latest = store.list()[0];
  const invalid = H.profileInput({ ...latest, models: [{ ...latest.models[0], earlyCompaction: 'true' }] });
  assert.ok(H.validateDraft(invalid).includes('earlyCompactionInvalid'));
  assert.throws(() => store.save({ ...latest, models: [{ ...latest.models[0], compactionPercent: 96 }] }), /Compaction percent/);
});
