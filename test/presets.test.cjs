'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { providerPresets, modelDefaults, applyModelPreset, PresetStore } = require('../src/core/presets.cjs');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-presets-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return new PresetStore(directory);
}

function profile(overrides = {}) {
  return { name: 'Custom provider', baseUrl: 'https://example.com/v1', apiMode: 'chat',
    models: [{ model: 'model', contextWindow: 32768, maxOutputTokens: 4096 }], ...overrides };
}

const unsafe = new Set(['apiKey', 'headers', 'keyHint', 'credentials', 'credentialFormat', 'hasCredentials', 'slot', 'revision', 'token', 'requestJson']);
function assertSafe(value) {
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) { assert.equal(unsafe.has(key), false, key); assertSafe(child); }
}

test('built-in provider presets cover supported providers bilingually without credentials or fabricated capabilities', () => {
  const presets = providerPresets();
  assert.deepEqual(presets.map(p => p.id), ['openai-responses', 'openai-chat', 'anthropic-claude', 'compatible-chat', 'deepseek-chat', 'openrouter', 'ollama', 'lmstudio']);
  assert.equal(new Set(presets.map(p => p.id)).size, 8);
  for (const preset of presets) {
    assert.ok(preset.name && preset.nameRu && preset.description && preset.descriptionRu);
    assert.ok(['chat', 'responses', 'anthropic'].includes(preset.apiMode));
    assert.ok(Array.isArray(preset.models));
    assertSafe(preset);
    for (const model of preset.models) {
      assert.ok(model.model && model.contextWindow >= 4096 && model.maxOutputTokens <= model.contextWindow / 2);
      assert.equal(model.reasoningEffort, '');
      assert.equal(model.temperature, undefined);
      assert.equal(model.topP, undefined);
      assert.equal(model.parameterMode, 'auto');
    }
  }
  assert.equal(presets.find(p => p.id === 'openai-responses').baseUrl, 'https://api.openai.com/v1');
  assert.equal(presets.find(p => p.id === 'openai-responses').apiMode, 'responses');
  assert.equal(presets.find(p => p.id === 'openai-chat').apiMode, 'chat');
  assert.equal(presets.find(p => p.id === 'anthropic-claude').baseUrl, 'https://api.anthropic.com/v1');
  assert.equal(presets.find(p => p.id === 'anthropic-claude').apiMode, 'anthropic');
  assert.equal(presets.find(p => p.id === 'deepseek-chat').baseUrl, 'https://api.deepseek.com/v1');
  assert.equal(presets.find(p => p.id === 'openrouter').baseUrl, 'https://openrouter.ai/api/v1');
  assert.equal(presets.find(p => p.id === 'ollama').baseUrl, 'http://127.0.0.1:11434/v1');
  assert.equal(presets.find(p => p.id === 'lmstudio').baseUrl, 'http://127.0.0.1:1234/v1');
  assert.equal(presets.find(p => p.id === 'compatible-chat').baseUrl, '');
  assert.deepEqual(presets.find(p => p.id === 'compatible-chat').models, []);
  presets[0].models[0].model = 'mutated';
  assert.notEqual(providerPresets()[0].models[0].model, 'mutated');
});

test('model defaults are conservative, isolated suggestions and unknown gateway IDs remain generic', () => {
  for (const id of ['unknown', 'gateway-gpt-5.2', 'company/gpt-5', 'company/openai/gpt-5', 'my-o3', 'my-deepseek-chat',
    'anthropic/claude-whatever', 'llama3.2', 'gpt-4.1-custom/unsafe']) {
    const defaults = modelDefaults(id, 'chat');
    assert.equal(defaults.source, 'generic', id);
    assert.equal(defaults.values.reasoningEffort, '');
    assert.equal(defaults.values.supportsImages, false);
    assert.equal(defaults.values.tokenParameter, 'auto');
    assert.equal(defaults.values.temperature, undefined);
    assert.equal(defaults.values.topP, undefined);
    assert.match(defaults.note, /not provider-discovered/);
    assert.ok(defaults.noteRu);
  }
  for (const id of ['o1', 'o1-mini', 'o3', 'o4-mini', 'gpt-5', 'gpt-5.2', 'gpt-6.1', 'openai/gpt-5.2']) {
    const defaults = modelDefaults(id, 'chat');
    assert.equal(defaults.source, 'family', id);
    assert.equal(defaults.values.tokenParameter, 'max_completion_tokens');
    assert.equal(defaults.values.reasoningEffort, '');
    assert.equal(defaults.values.parameterMode, 'auto');
    assert.equal(modelDefaults(id, 'responses').values.tokenParameter, 'auto');
  }
  for (const id of ['gpt-4.1', 'gpt-4o', 'gpt-4o-mini', 'openai/gpt-4.1-mini']) {
    assert.equal(modelDefaults(id).values.supportsImages, true);
    assert.equal(modelDefaults(id).source, 'family');
  }
  assert.equal(modelDefaults('deepseek-chat').source, 'family');
  assert.equal(modelDefaults('deepseek-reasoner').values.reasoningEffort, '');
  const first = modelDefaults('gpt-5');
  first.values.contextWindow = 1;
  assert.equal(modelDefaults('gpt-5').values.contextWindow, 32768);
  assert.throws(() => modelDefaults('m', 'unsupported'), /Invalid API mode/);
});

test('named model presets resolve explicit visible budgets and bounded effort rather than magic updates', () => {
  const model = { id: 'editing-row', model: 'gpt-5.2', label: 'My model', contextWindow: 64000, supportsImages: true,
    parameterMode: 'manual', temperature: 0.6, topP: 0.5, reasoningEffort: 'max', enabled: false, apiKey: 'secret',
    slot: 400, requestJson: { secret: 'secret' } };
  const before = structuredClone(model);
  const modes = ['provider-default', 'fast', 'balanced', 'deep'];
  const budgets = [4096, 2048, 4096, 8192];
  const efforts = ['', 'low', 'medium', 'high'];
  for (let n = 0; n < modes.length; n++) {
    const result = applyModelPreset(modes[n], model, 'chat');
    assert.equal(result.id, model.id);
    assert.equal(result.model, model.model);
    assert.equal(result.label, model.label);
    assert.equal(result.contextWindow, 64000);
    assert.equal(result.maxOutputTokens, budgets[n]);
    assert.equal(result.reasoningEffort, efforts[n]);
    assert.equal(result.tokenParameter, 'max_completion_tokens');
    assert.equal(result.supportsImages, true);
    assert.equal(result.enabled, false);
    assert.equal(result.presetId, modes[n]);
    assert.equal(result.parameterMode, 'auto');
    assert.equal(result.temperature, undefined);
    assert.equal(result.topP, undefined);
    assertSafe(result);
  }
  assert.deepEqual(model, before);
  assert.equal(applyModelPreset('deep', model, 'responses').tokenParameter, 'auto');
  assert.equal(applyModelPreset('deep', { model: 'gpt-5', contextWindow: 4096 }).maxOutputTokens, 2048);
  const newRow = applyModelPreset('fast', { model: 'gpt-4.1' });
  assert.equal(newRow.id, undefined);
  assert.equal(newRow.supportsImages, true);
  assert.equal(newRow.contextWindow, 32768);
});

test('unrecognized model aliases and legacy reasoning models never get aggressive effort from presets', () => {
  for (const model of ['gateway/o3', 'company-gpt-5', 'unknown', 'deepseek-chat', 'deepseek-reasoner', 'o1-mini', 'o1-preview']) {
    for (const mode of ['provider-default', 'fast', 'balanced', 'deep']) {
      const result = applyModelPreset(mode, { model, reasoningEffort: 'max', temperature: 1 });
      assert.equal(result.reasoningEffort, '', model);
      assert.equal(result.temperature, undefined);
      assert.ok(result.maxOutputTokens <= result.contextWindow / 2);
    }
  }
  assert.throws(() => applyModelPreset('magic', { model: 'm' }), /Invalid model preset/);
  assert.throws(() => applyModelPreset('deep', null));
  assert.throws(() => applyModelPreset('deep', { model: 'm', contextWindow: 1 }));
  assert.throws(() => applyModelPreset('deep', { model: 'm', contextWindow: Infinity }));
});

test('custom presets persist only a strict projection of safe settings and never mutate the input', t => {
  const store = fixture(t);
  const input = { name: ' Team settings ', profile: profile({ id: 'profile-local-id', revision: 'old', apiKey: 'sk-private',
    credentials: 'encrypted-private', credentialFormat: 'private-format', keyHint: 'hint-private', hasCredentials: true,
    headers: { Authorization: 'header-private' }, spoofOpenCode: true, normalizeCompatState: true, requestJson: { key: 'extra-private' },
    relay: { enabled: true, proxyMode: 'custom', proxyUrl: 'http://127.0.0.1:7890', token: 'relay-private', headers: { key: 'private' } },
    models: [{ model: 'gateway-model', id: 'model-local-id', slot: 400, contextWindow: 65536, maxOutputTokens: 8192,
      parameterMode: 'manual', temperature: 0, topP: 1, presetId: 'fast', credentials: 'model-private', requestJson: { key: 'model-private' } }] }) };
  const before = structuredClone(input);
  const list = store.save(input);
  assert.equal(list.length, 1);
  assert.match(list[0].id, /^[a-f0-9]{16}$/);
  assert.equal(list[0].name, 'Team settings');
  assertSafe(list);
  assert.equal(list[0].profile.id, undefined);
  assert.equal(list[0].profile.models[0].id, undefined);
  assert.equal(list[0].profile.models[0].temperature, 0);
  assert.equal(list[0].profile.models[0].presetId, 'fast');
  assert.equal(list[0].profile.spoofOpenCode, true);
  assert.equal(list[0].profile.normalizeCompatState, true);
  assert.deepEqual(input, before);
  const saved = fs.readFileSync(store.file, 'utf8');
  assert.equal(saved.includes('private'), false);
  assert.equal(saved.includes('profile-local-id'), false);
  assert.equal(saved.includes('model-local-id'), false);
  assert.equal(fs.existsSync(path.join(store.directory, 'config.json')), false);
  list[0].profile.models[0].model = 'changed in memory';
  assert.equal(store.list()[0].profile.models[0].model, 'gateway-model');
  assert.equal(store.save({ name: 'Second', profile: profile() }).length, 2);
  assert.equal(store.remove(list[0].id).length, 1);
  assert.deepEqual(store.remove(store.list()[0].id), []);
});

test('invalid custom presets and URL tokens never write or alter the safe preset file', t => {
  const store = fixture(t);
  assert.deepEqual(store.list(), []);
  for (const input of [{ name: '', profile: profile() }, { name: 'x'.repeat(101), profile: profile() },
    { name: 'bad\nname', profile: profile() }, { name: 'Token', profile: profile({ baseUrl: 'http://127.0.0.1:9000/sensitive-token/v1' }) },
    { name: 'Invalid', profile: profile({ models: [{ model: 'm', topP: 2 }] }) }]) {
    assert.throws(() => store.save(input));
    assert.equal(fs.existsSync(store.file), false);
  }
  store.save({ name: 'Good', profile: profile() });
  const before = fs.readFileSync(store.file);
  assert.throws(() => store.save({ name: 'Bad', profile: profile({ baseUrl: 'https://secret@example.com/v1' }) }));
  assert.deepEqual(fs.readFileSync(store.file), before);
});

test('custom preset reads reproject unexpected properties and reject unsupported or duplicate IDs', t => {
  const store = fixture(t);
  store.save({ name: 'Safe', profile: profile() });
  const saved = JSON.parse(fs.readFileSync(store.file, 'utf8'));
  saved.presets[0].profile.apiKey = 'unexpected-private';
  saved.presets[0].credentials = 'unexpected-private';
  fs.writeFileSync(store.file, JSON.stringify(saved));
  assertSafe(store.list());
  assert.equal(JSON.stringify(store.list()).includes('unexpected-private'), false);
  store.save({ name: 'Next', profile: profile() });
  assert.equal(fs.readFileSync(store.file, 'utf8').includes('unexpected-private'), false);
  const valid = JSON.parse(fs.readFileSync(store.file, 'utf8'));
  fs.writeFileSync(store.file, JSON.stringify({ ...valid, schemaVersion: 2 }));
  assert.throws(() => store.list(), /Unsupported/);
  fs.writeFileSync(store.file, JSON.stringify({ schemaVersion: 1, presets: [valid.presets[0], valid.presets[0]] }));
  assert.throws(() => store.list(), /Invalid custom preset ID/);
});

test('custom preset limits and atomic write failures leave prior settings untouched', t => {
  const store = fixture(t);
  store.save({ name: 'First', profile: profile() });
  const before = fs.readFileSync(store.file);
  const rename = fs.renameSync;
  t.after(() => { fs.renameSync = rename; });
  fs.renameSync = (from, to) => { if (to === store.file) throw new Error('Fixture write failure'); return rename(from, to); };
  assert.throws(() => store.save({ name: 'Second', profile: profile() }), /write failure/);
  assert.deepEqual(fs.readFileSync(store.file), before);
  assert.deepEqual(fs.readdirSync(store.directory), ['presets.json']);
  fs.renameSync = rename;
  const document = JSON.parse(before);
  document.presets = Array.from({ length: 100 }, (_, index) => ({ ...document.presets[0], id: index.toString(16).padStart(16, '0') }));
  fs.writeFileSync(store.file, JSON.stringify(document));
  const full = fs.readFileSync(store.file);
  assert.equal(store.list().length, 100);
  assert.throws(() => store.save({ name: 'Too many', profile: profile() }), /100 custom presets/);
  assert.deepEqual(fs.readFileSync(store.file), full);
});
