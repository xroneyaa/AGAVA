'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ConfigStore, validateModel } = require('../src/core/config.cjs');
const { mergeCatalog, allocateCatalogSlots, toChatRequest, toResponsesRequest } = require('../src/core/protocol.cjs');
const { exportSafe, importSafe } = require('../src/core/transfer.cjs');
const { applyModelPreset, PresetStore } = require('../src/core/presets.cjs');
const { smartSetup } = require('../src/core/smart-setup.cjs');
const H = require('../src/desktop/ui-helpers.js');

const example = { id: 'omni', slot: 400, model: 'gpt-6.1-sol', label: 'GPT test', contextWindow: 500000,
  maxOutputTokens: 128000, reasoningEffort: 'max' };
const checkpoint = entry => JSON.parse(entry.modelExperiments.experiments.CASCADE_USE_EXPERIMENT_CHECKPOINTER.stringValue);
const entryFor = model => mergeCatalog({ models: {} }, [model]).models[`bridge-${model.id}`];

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-early-compaction-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  // Synthetic credential fixture only; never touch the user's real configuration.
  const storage = { isEncryptionAvailable: () => true,
    encryptString: value => Buffer.from(value), decryptString: bytes => bytes.toString() };
  return new ConfigStore(storage, directory);
}

test('early compaction is opt-in and leaves the complete default checkpoint configuration unchanged', () => {
  const expected = {
    enabled: true, strategy: 'CHECKPOINT_STRATEGY_SAME_MODEL', checkpoint_model: 'MODEL_PLACEHOLDER_M400',
    use_last_planner_model: true, is_sync: true, max_token_limit: '500000', max_output_tokens: '32768',
    token_threshold: '50000', max_overhead_ratio: '0.15', max_user_requests: 10,
    include_last_user_message: true, include_running_task_snapshots: true, include_subagent_snapshots: true,
    include_artifact_snapshots: true, use_model_reported_token_count: true,
  };
  const normal = entryFor(example);
  for (const compactionPercent of [50, 70, 95]) {
    assert.deepEqual(entryFor({ ...example, earlyCompaction: false, compactionPercent }), normal);
  }
  assert.equal(normal.modelExperiments.experiments.CASCADE_USE_EXPERIMENT_CHECKPOINTER.stringValue, JSON.stringify(expected));
  assert.deepEqual(entryFor({ ...example, earlyCompaction: false }), normal);
  assert.deepEqual(entryFor({ ...example, earlyCompaction: 'true' }), normal);
  const early = entryFor({ ...example, earlyCompaction: true });
  assert.deepEqual(checkpoint(early), { ...expected, max_token_limit: '400000', use_model_reported_token_count: false });
  assert.equal(early.maxTokens, 500000);
  assert.equal(early.maxOutputTokens, 128000);
});

test('early checkpoint budgets stay bounded for small windows, half-window output and maximum supported context', () => {
  for (const contextWindow of [4096, 4097, 8192, 32768, 128000, 500000, 4000000]) {
    for (const maxOutputTokens of [256, Math.floor(contextWindow / 2)]) {
      for (const compactionPercent of [50, 51, 70, 95]) {
        const model = { ...example, contextWindow, maxOutputTokens, earlyCompaction: true, compactionPercent };
        const result = checkpoint(entryFor(model));
        const limit = Math.max(4096, Math.floor(contextWindow * compactionPercent / 100));
        assert.equal(result.max_token_limit, String(limit));
        assert.equal(result.max_output_tokens, String(Math.min(maxOutputTokens, 32768, Math.floor(limit / 4))));
        assert.equal(result.token_threshold, String(Math.min(50000, Math.floor(limit / 5))));
        assert.ok(limit <= contextWindow && limit >= maxOutputTokens);
        assert.ok(Number(result.token_threshold) + Number(result.max_output_tokens) < limit);
        assert.equal(result.use_model_reported_token_count, false);
      }
    }
  }
});

test('opt-in checkpoint metadata is isolated by model and keeps original Google catalog and remapped slots intact', () => {
  const catalog = { models: { builtin: { model: 'MODEL_PLACEHOLDER_M400', privateMetadata: { keep: true } } },
    agentModelSorts: [{ groups: [{ modelIds: ['builtin'] }] }] };
  const before = structuredClone(catalog);
  const models = allocateCatalogSlots(catalog, [{ ...example, earlyCompaction: true }, { ...example, id: 'default', slot: 401 }]);
  const result = mergeCatalog(catalog, models);
  assert.deepEqual(catalog, before);
  assert.deepEqual(result.models.builtin, before.models.builtin);
  assert.equal(checkpoint(result.models['bridge-omni']).checkpoint_model, result.models['bridge-omni'].model);
  assert.notEqual(result.models['bridge-omni'].model, before.models.builtin.model);
  assert.equal(checkpoint(result.models['bridge-default']).max_token_limit, '500000');
  assert.equal(checkpoint(result.models['bridge-default']).use_model_reported_token_count, true);
});


test('catalog slot remapping preserves Early compaction checkpoint metadata', () => {
  const model = { ...example, id: 'guarded', slot: 400, earlyCompaction: true, compactionPercent: 80 };
  const catalog = { models: { builtin: { model: 'MODEL_PLACEHOLDER_M400' } } };
  const [assigned] = allocateCatalogSlots(catalog, [model]);
  assert.notEqual(assigned.slot, model.slot);
  const entry = mergeCatalog(catalog, [assigned]).models['bridge-guarded'];
  assert.equal(entry.model, `MODEL_PLACEHOLDER_M${assigned.slot}`);
  const budget = checkpoint(entry);
  assert.equal(budget.checkpoint_model, entry.model);
  assert.equal(budget.max_token_limit, '400000');
  assert.equal(budget.use_model_reported_token_count, false);
});
test('early compaction never changes upstream Chat/Responses payloads, history, output or reasoning settings', () => {
  const body = { contents: [
    { role: 'user', parts: [{ text: 'Read the file.' }] },
    { role: 'model', parts: [{ text: 'Planning', thought: true }, { text: 'I will read it.' },
      { functionCall: { name: 'read', id: 'call-test', args: { path: 'example.txt' } } }] },
    { role: 'user', parts: [{ functionResponse: { name: 'read', id: 'call-test', response: { value: 'fixture' } } }] },
  ], tools: [{ functionDeclarations: [{ name: 'read', parameters: { type: 'OBJECT' } }] }] };
  const before = structuredClone(body);
  for (const stream of [true, false]) {
    const normal = toChatRequest(body, example, stream);
    for (const earlyCompaction of [true, false]) {
      for (const compactionPercent of [50, 70, 95]) {
        const configured = toChatRequest(body, { ...example, earlyCompaction, compactionPercent }, stream);
        assert.deepEqual(configured, normal);
        assert.deepEqual(toResponsesRequest(configured.payload), toResponsesRequest(normal.payload));
        assert.equal(toResponsesRequest(configured.payload).max_output_tokens, 128000);
        assert.deepEqual(toResponsesRequest(configured.payload).reasoning, { effort: 'max' });
      }
    }
  }
  assert.deepEqual(body, before);
});

test('early compaction saves, resolves, duplicates and toggles independently without changing credentials or other models', t => {
  const store = fixture(t);
  let profile = store.save({ name: 'Gateway fixture', baseUrl: 'https://example.invalid/v1', apiMode: 'responses', apiKey: 'synthetic',
    models: [{ ...example, id: undefined, earlyCompaction: true, compactionPercent: 85 }, { model: 'unrelated' }] })[0];
  const originalIds = profile.models.map(model => model.id);
  const sealed = store.read().profiles[0].credentials;
  assert.equal(store.resolvedModels()[0].earlyCompaction, true);
  assert.equal(profile.models[1].earlyCompaction, false);
  const beforeRead = fs.readFileSync(store.file);
  store.list(); store.resolvedModels();
  assert.deepEqual(fs.readFileSync(store.file), beforeRead);
  const { earlyCompaction, compactionPercent, ...oldEditorModel } = profile.models[0];
  profile = store.save({ ...profile, models: [oldEditorModel, profile.models[1]] })[0];
  assert.equal(profile.models[0].earlyCompaction, true, 'An editor that omits the flag must not disable it.');
  assert.equal(profile.models[0].compactionPercent, 85);
  const copy = store.duplicate(profile.id, profile.revision)[1];
  assert.equal(copy.models[0].earlyCompaction, true);
  assert.equal(copy.models[0].compactionPercent, 85);
  const originalProfileId = profile.id;
  profile = store.save({ ...profile, models: [{ ...profile.models[0], earlyCompaction: false }, profile.models[1]] })
    .find(item => item.id === originalProfileId);
  assert.deepEqual(profile.models.map(model => model.id), originalIds);
  assert.equal(store.resolvedModels().find(model => model.profileId === profile.id).earlyCompaction, false);
  assert.equal(profile.models[1].earlyCompaction, false);
  assert.equal(store.read().profiles.find(item => item.id === profile.id).credentials, sealed);
  for (const earlyCompaction of [null, 0, 1, 'true', 'false', {}, []]) {
    const before = fs.readFileSync(store.file);
    assert.throws(() => store.save({ ...profile, models: [{ ...profile.models[0], earlyCompaction }] }), /Early compaction/);
    assert.deepEqual(fs.readFileSync(store.file), before);
  }
  assert.equal(validateModel({ model: 'default' }).earlyCompaction, false);
});

test('legacy configs read as opt-out without migration or revision changes', t => {
  const store = fixture(t);
  store.save({ name: 'Legacy', baseUrl: 'https://example.invalid/v1', models: [{ model: 'legacy' }] });
  const data = store.read();
  delete data.profiles[0].models[0].earlyCompaction;
  delete data.profiles[0].models[0].compactionPercent;
  fs.writeFileSync(store.file, JSON.stringify(data));
  const bytes = fs.readFileSync(store.file);
  const before = store.list()[0];
  assert.equal(before.models[0].earlyCompaction, false);
  assert.equal(before.models[0].compactionPercent, 80);
  assert.equal(store.resolvedModels()[0].compactionPercent, 80);
  assert.equal(store.resolvedModels()[0].earlyCompaction, false);
  assert.equal(store.list()[0].revision, before.revision);
  assert.deepEqual(fs.readFileSync(store.file), bytes);
});

test('safe transfer, presets, model modes, Smart setup and UI projections retain an explicitly enabled guard', t => {
  const store = fixture(t);
  const source = { name: 'Opt-in', baseUrl: 'https://example.invalid/v1', apiMode: 'responses',
    models: [{ ...example, earlyCompaction: true, compactionPercent: 95 }], apiKey: 'never-export', headers: { Authorization: 'never-export' } };
  const safe = exportSafe([source]);
  assert.equal(safe.profiles[0].models[0].earlyCompaction, true);
  assert.equal(safe.profiles[0].models[0].compactionPercent, 95);
  assert.doesNotMatch(JSON.stringify(safe), /never-export/);
  const imported = importSafe(safe, store)[0];
  assert.equal(imported.models[0].earlyCompaction, true);
  assert.equal(imported.models[0].compactionPercent, 95);
  const presets = new PresetStore(store.directory);
  const savedPreset = presets.save({ name: 'Guard', profile: source });
  assert.equal(savedPreset[0].profile.models[0].earlyCompaction, true);
  assert.equal(presets.list()[0].profile.models[0].earlyCompaction, true);
  assert.equal(presets.list()[0].profile.models[0].compactionPercent, 95);
  for (const mode of ['provider-default', 'fast', 'balanced', 'deep']) {
    assert.equal(applyModelPreset(mode, source.models[0], 'responses').earlyCompaction, true);
    assert.equal(applyModelPreset(mode, source.models[0], 'responses').compactionPercent, 95);
    assert.equal(applyModelPreset(mode, { model: 'default' }).earlyCompaction, false);
  }
  assert.equal(smartSetup(source).profile.models[0].earlyCompaction, true);
  assert.equal(smartSetup(source).profile.models[0].compactionPercent, 95);
  assert.equal(H.profileInput(source).models[0].earlyCompaction, true);
  assert.equal(H.presetProfile(source).models[0].earlyCompaction, true);
  assert.equal(H.modelValues().earlyCompaction, false);
  const invalid = H.profileInput(source);
  invalid.models[0].earlyCompaction = 'true';
  assert.ok(H.validateDraft(invalid).includes('earlyCompactionInvalid'));
  const before = fs.readFileSync(store.file);
  const malformed = structuredClone(safe);
  malformed.profiles[0].models[0].earlyCompaction = 'true';
  assert.throws(() => importSafe(malformed, store), /Early compaction/);
  assert.deepEqual(fs.readFileSync(store.file), before);
});

test('compaction percentage accepts only whole 50–95 values and enabled budgets must leave room for input', t => {
  const store = fixture(t);
  let profile = store.save({ name: 'Slider', baseUrl: 'https://example.invalid/v1',
    models: [{ model: 'm', contextWindow: 64000, maxOutputTokens: 8000 }] })[0];
  assert.equal(profile.models[0].compactionPercent, 80);
  for (const compactionPercent of [50, 70, 95]) {
    profile = store.save({ ...profile, models: [{ ...profile.models[0], earlyCompaction: true, compactionPercent }] })[0];
    assert.equal(store.resolvedModels()[0].compactionPercent, compactionPercent);
    assert.equal(checkpoint(entryFor(store.resolvedModels()[0])).max_token_limit, String(Math.floor(64000 * compactionPercent / 100)));
  }
  for (const compactionPercent of [null, false, true, 49, 96, 50.5, NaN, [], {}, 'oops']) {
    const before = fs.readFileSync(store.file);
    assert.throws(() => store.save({ ...profile, models: [{ ...profile.models[0], compactionPercent }] }), /Compaction percent/);
    assert.deepEqual(fs.readFileSync(store.file), before);
  }
  assert.equal(validateModel({ model: 'm', compactionPercent: '85' }).compactionPercent, 85);
  const half = { model: 'm', contextWindow: 64000, maxOutputTokens: 32000, compactionPercent: 50 };
  assert.equal(validateModel({ ...half, earlyCompaction: false }).compactionPercent, 50);
  assert.throws(() => validateModel({ ...half, earlyCompaction: true }), /budget must exceed/);
  assert.equal(validateModel({ ...half, compactionPercent: 51, earlyCompaction: true }).compactionPercent, 51);
  const draft = H.profileInput(profile);
  draft.models = [{ ...half, earlyCompaction: true }];
  assert.ok(H.validateDraft(draft).includes('compactionBudgetInvalid'));
  draft.models[0].compactionPercent = 96;
  assert.ok(H.validateDraft(draft).includes('compactionPercentInvalid'));
});
