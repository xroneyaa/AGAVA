'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { ConfigStore, normalizeBaseUrl, endpoint, validateHeaders } = require('../src/core/config.cjs');

function mockStorage() {
  const key = crypto.randomBytes(32);
  return { isEncryptionAvailable: () => true,
    encryptString: value => { const iv = crypto.randomBytes(12); const cipher = crypto.createCipheriv('aes-256-gcm', key, iv); const bytes = Buffer.concat([cipher.update(value), cipher.final()]); return Buffer.concat([iv, cipher.getAuthTag(), bytes]); },
    decryptString: bytes => { const cipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12)); cipher.setAuthTag(bytes.subarray(12, 28)); return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString(); },
  };
}

test('URLs preserve provider prefixes and reject credential-bearing or insecure remote URLs', () => {
  assert.equal(normalizeBaseUrl('https://example.com/openai/v1/chat/completions/'), 'https://example.com/openai/v1');
  assert.equal(normalizeBaseUrl('https://api.anthropic.com/v1/messages/'), 'https://api.anthropic.com/v1');
  assert.equal(endpoint('http://localhost:11434/v1/', 'models'), 'http://localhost:11434/v1/models');
  for (const url of ['http://remote.example/v1', 'https://key@example.com/v1', 'https://example.com/v1?key=secret', 'file:///etc/keys']) assert.throws(() => normalizeBaseUrl(url));
  assert.throws(() => validateHeaders({ Host: 'external' }));
  assert.throws(() => validateHeaders({ 'x-key': 'value\r\ninjected: secret' }));
});

test('credentials and custom header secrets remain encrypted; editing and deletion preserve other profiles', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-config-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new ConfigStore(mockStorage(), directory);
  const input = { name: 'Account one', baseUrl: 'https://example.com/v1', apiKey: 'sk-test-123456', headers: { 'x-api-secret': 'private-header-value' }, models: [{ model: 'test-model' }] };
  const list = store.save(input);
  const id = list[0].id;
  const onDisk = fs.readFileSync(store.file, 'utf8');
  assert.ok(!onDisk.includes(input.apiKey));
  assert.ok(!onDisk.includes('private-header-value'));
  assert.ok(!JSON.stringify(list).includes('credentials'));
  store.save({ ...list[0], apiKey: '', name: 'Edited' });
  assert.equal(store.resolvedModels()[0].apiKey, input.apiKey);
  assert.equal(store.resolvedModels()[0].headers['x-api-secret'], 'private-header-value');
  assert.equal(store.list()[0].models[0].slot, 400);
  store.save({ ...input, name: 'Account two', baseUrl: 'http://127.0.0.1:1234/v1' });
  assert.equal(store.list()[1].models[0].slot, 401);
  store.remove(id);
  assert.equal(store.list().length, 1);
  assert.equal(store.list()[0].name, 'Account two');
});

test('unavailable or plaintext OS storage refuses to write keys', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-storage-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  for (const storage of [{ isEncryptionAvailable: () => false }, { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'basic_text' }]) {
    const store = new ConfigStore(storage, directory);
    assert.throws(() => store.save({ name: 'test', baseUrl: 'https://example.com', apiKey: 'secret', models: [{ model: 'm' }] }));
    assert.equal(fs.existsSync(store.file), false);
  }
});

test('a stale manager cannot restore an old endpoint, API mode, or model after an external repair', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-stale-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const storage = mockStorage();
  const manager = new ConfigStore(storage, directory);
  const repair = new ConfigStore(storage, directory);
  const stale = manager.save({ name: 'Gateway', baseUrl: 'https://example.com/v1', apiMode: 'chat', models: [{ model: 'provider/model' }] })[0];
  repair.save({ ...repair.list()[0], apiMode: 'responses', baseUrl: 'http://127.0.0.1:12345/v1', models: [{ ...stale.models[0], model: 'model' }] });
  const before = fs.readFileSync(manager.file);
  assert.throws(() => manager.save({ ...stale, name: 'Old editor' }), /changed in another window/);
  assert.deepEqual(fs.readFileSync(manager.file), before);
  const current = manager.list()[0];
  assert.equal(current.apiMode, 'responses');
  assert.equal(current.models[0].model, 'model');
  manager.save({ ...current, name: 'Refreshed editor' });
  assert.equal(manager.list()[0].name, 'Refreshed editor');
});

test('invalid token budgets and duplicate models cannot corrupt saved configuration', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-budget-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new ConfigStore(mockStorage(), directory);
  const input = { name: 'test', baseUrl: 'https://example.com', models: [{ model: 'm', contextWindow: 4096, maxOutputTokens: 8192 }] };
  assert.throws(() => store.save(input));
  store.save({ ...input, models: [{ model: 'm' }] });
  const before = fs.readFileSync(store.file);
  const profile = store.list()[0];
  assert.throws(() => store.save({ ...profile, models: [profile.models[0], profile.models[0]] }));
  assert.deepEqual(fs.readFileSync(store.file), before);
});

test('optional OpenCode compatibility profile materializes client headers and can be toggled', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-opencode-profile-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const storage = mockStorage();
  const store = new ConfigStore(storage, directory);
  const input = { name: 'OpenCode gateway', baseUrl: 'https://example.com/v1', models: [{ model: 'test-model', reasoningEffort: 'max' }] };
  let saved = store.save({ ...input, spoofOpenCode: true })[0];
  assert.equal(saved.spoofOpenCode, true);
  let resolved = store.resolvedModels()[0];
  assert.equal(resolved.spoofOpenCode, true);
  assert.equal(resolved.headers['User-Agent'], 'opencode/2.5.1');
  assert.equal(store.unseal(store.read().profiles[0]).headers['User-Agent'], 'opencode/2.5.1');
  assert.equal(resolved.reasoningEffort, 'max');

  // Existing profiles with the legacy flag keep working without a file rewrite
  // on passive reads, and an untouched edit does not decrypt credentials.
  const legacy = store.read();
  legacy.profiles[0].credentials = store.seal({ apiKey: 'fixture-key', headers: { 'uSeR-aGeNt': 'opencode/2.5.1', 'x-custom-secret': 'preserved' } });
  fs.writeFileSync(store.file, JSON.stringify(legacy));
  const beforeRead = fs.readFileSync(store.file);
  let profile = store.list()[0];
  resolved = store.resolvedModels()[0];
  assert.equal(profile.spoofOpenCode, true);
  assert.equal(resolved.spoofOpenCode, true);
  assert.equal(resolved.headers['User-Agent'], 'opencode/2.5.1');
  assert.equal(resolved.headers['x-custom-secret'], 'preserved');
  assert.deepEqual(fs.readFileSync(store.file), beforeRead);
  const blob = store.read().profiles[0].credentials;
  const decrypt = storage.decryptString;
  storage.decryptString = () => { throw new Error('An untouched edit must not decrypt credentials.'); };
  profile = store.save({ ...profile, name: 'Edited' })[0];
  assert.equal(store.read().profiles[0].credentials, blob);
  assert.equal(store.read().profiles[0].spoofOpenCode, true);
  storage.decryptString = decrypt;

  saved = store.save({ ...profile, spoofOpenCode: false })[0];
  assert.equal(saved.spoofOpenCode, false);
  resolved = store.resolvedModels()[0];
  assert.equal(resolved.spoofOpenCode, false);
  assert.equal(Object.keys(resolved.headers).some(k => k.toLowerCase() === 'user-agent'), false);
  assert.equal(resolved.headers['x-custom-secret'], 'preserved');
  assert.equal(store.unseal(store.read().profiles[0]).headers['User-Agent'], undefined);
  assert.equal(store.unseal(store.read().profiles[0]).headers['uSeR-aGeNt'], undefined);
  assert.throws(() => store.save({ ...saved, spoofOpenCode: 'yes' }), /OpenCode compatibility profile/);
});

test('deprecated client-state normalization is safely ignored, including malformed legacy values', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-compat-normalize-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const storage = mockStorage();
  const store = new ConfigStore(storage, directory);
  const input = { name: 'Normalize gateway', baseUrl: 'https://example.com/v1', models: [{ model: 'test-model' }] };
  let saved = store.save({ ...input, normalizeCompatState: true })[0];
  assert.equal(saved.normalizeCompatState, false);
  assert.equal(saved.spoofOpenCode, false);
  let resolved = store.resolvedModels()[0];
  assert.equal(Object.hasOwn(resolved, 'normalizeCompatState'), false);
  assert.equal(Object.keys(resolved.headers).some(k => k.toLowerCase() === 'user-agent'), false);
  const blob = store.read().profiles[0].credentials;
  saved = store.save({ ...saved, name: 'Edited' })[0];
  assert.equal(saved.normalizeCompatState, false);
  assert.equal(store.read().profiles[0].credentials, blob);
  saved = store.save({ ...saved, normalizeCompatState: false })[0];
  assert.equal(saved.normalizeCompatState, false);
  assert.equal(Object.hasOwn(store.resolvedModels()[0], 'normalizeCompatState'), false);
  assert.equal(store.save({ ...saved, normalizeCompatState: 'yes' })[0].normalizeCompatState, false);
});


test('model parameter settings validate optional ranges, preserve zero, and do not inject request JSON', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-parameters-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new ConfigStore(mockStorage(), directory);
  let profile = store.save({ name: 'Parameters', baseUrl: 'https://example.com/v1', models: [{ model: 'unknown-gateway-id',
    parameterMode: 'manual', temperature: '0', topP: 0, presetId: 'balanced', reasoningEffort: 'max',
    contextWindow: 64000, maxOutputTokens: 12000, requestJson: { injected: true } }] })[0];
  assert.equal(profile.models[0].parameterMode, 'manual');
  assert.equal(profile.models[0].temperature, 0);
  assert.equal(profile.models[0].topP, 0);
  assert.equal(profile.models[0].presetId, 'balanced');
  assert.equal(profile.models[0].requestJson, undefined);
  profile = store.save({ ...profile, models: [{ ...profile.models[0], parameterMode: 'auto', temperature: ' ', topP: undefined }] })[0];
  assert.equal(profile.models[0].reasoningEffort, 'max');
  assert.equal(profile.models[0].contextWindow, 64000);
  assert.equal(profile.models[0].maxOutputTokens, 12000);
  assert.equal(Object.hasOwn(profile.models[0], 'temperature'), false);
  assert.equal(Object.hasOwn(profile.models[0], 'topP'), false);
  const before = fs.readFileSync(store.file);
  for (const invalid of [{ temperature: -0.1 }, { temperature: 2.1 }, { temperature: Infinity }, { temperature: null },
    { temperature: true }, { temperature: 'NaN' }, { topP: -0.1 }, { topP: 1.1 }, { topP: [0.5] },
    { contextWindow: [32768] }, { maxOutputTokens: [4096] }, { parameterMode: null }, { parameterMode: 'unsafe' }, { presetId: 'magic' }]) {
    assert.throws(() => store.save({ ...profile, models: [{ ...profile.models[0], ...invalid }] }));
    assert.deepEqual(fs.readFileSync(store.file), before);
  }
  store.save({ ...profile, models: [{ ...profile.models[0], temperature: 2, topP: 1 }] });
  assert.equal(store.resolvedModels()[0].temperature, 2);
  assert.equal(store.resolvedModels()[0].topP, 1);
});

test('relay settings accept http(s)/socks5 proxies including remote hosts and credentials, and preserve the upstream URL', t => {
  const { validateRelay } = require('../src/core/config.cjs');
  assert.deepEqual(validateRelay(), { enabled: false, proxyMode: 'direct', proxyUrl: '', forceStream: false, filterPlaceholders: false, timeoutMs: 180000 });
  assert.equal(validateRelay({ proxyMode: 'custom', proxyUrl: 'http://remote.example:7890' }).proxyUrl, 'http://remote.example:7890');
  assert.equal(validateRelay({ proxyMode: 'custom', proxyUrl: 'socks5://127.0.0.1:1080' }).proxyUrl, 'socks5://127.0.0.1:1080');
  assert.equal(validateRelay({ proxyMode: 'custom', proxyUrl: 'socks5h://user:pass@proxy.example:1080' }).proxyUrl, 'socks5h://user:pass@proxy.example:1080');
  assert.equal(validateRelay({ proxyMode: 'custom', proxyUrl: 'http://key@localhost:7890' }).proxyUrl, 'http://key@localhost:7890');
  for (const proxyUrl of ['http://localhost:7890?key=secret', 'http://localhost:7890#secret', 'http://localhost:7890?', 'http://localhost:7890#',
    'http://localhost:7890/private', 'ftp://127.0.0.1:7890', 'file:///secrets', 'http://127.0.0.1:99999',
    'http://***@127.0.0.1:7890', 'socks5://***@127.0.0.1:1080']) {
    assert.throws(() => validateRelay({ proxyMode: 'custom', proxyUrl }));
  }
  for (const invalid of [null, [], 'enabled', { enabled: 'true' }, { forceStream: 1 }, { filterPlaceholders: 'false' },
    { proxyMode: null }, { proxyMode: 'remote' }, { proxyMode: 'custom' }, { proxyUrl: 123 }, { timeoutMs: [180000] }, { timeoutMs: 4999 }, { timeoutMs: 600001 }]) {
    assert.throws(() => validateRelay(invalid));
  }
  assert.equal(validateRelay({ proxyMode: 'custom', proxyUrl: 'https://[::1]:7890/' }).proxyUrl, 'https://[::1]:7890');
  assert.equal(validateRelay({ proxyMode: 'custom', proxyUrl: 'http://127.0.0.1:7890' }).proxyUrl, 'http://127.0.0.1:7890');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-relay-config-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new ConfigStore(mockStorage(), directory);
  const relay = { enabled: true, proxyMode: 'custom', proxyUrl: 'http://127.0.0.1:7890/', forceStream: true,
    filterPlaceholders: true, timeoutMs: 5000, baseUrl: 'https://injected.example', headers: { Authorization: 'secret' }, token: 'secret' };
  const profile = store.save({ name: 'Relay', baseUrl: 'https://example.com/openai/v1', relay, models: [{ model: 'm' }] })[0];
  assert.equal(profile.baseUrl, 'https://example.com/openai/v1');
  assert.deepEqual(store.resolvedModels()[0].relay, validateRelay(relay));
  assert.equal(store.resolvedModels()[0].baseUrl, profile.baseUrl);
  assert.equal(profile.relay.headers, undefined);
  const { relay: omitted, ...legacyEditor } = profile;
  store.save({ ...legacyEditor, name: 'Edited' });
  assert.deepEqual(store.list()[0].relay, validateRelay(relay));
});

test('missing new fields are defaults without rewriting legacy settings, IDs or revisions', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-legacy-config-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new ConfigStore(mockStorage(), directory);
  store.save({ name: 'Legacy', baseUrl: 'https://example.com/v1', models: [{ model: 'alias', reasoningEffort: 'xhigh', contextWindow: 128000, maxOutputTokens: 8192 }] });
  const legacy = store.read();
  delete legacy.profiles[0].relay;
  delete legacy.profiles[0].models[0].parameterMode;
  fs.writeFileSync(store.file, JSON.stringify(legacy));
  const before = fs.readFileSync(store.file);
  const profile = store.list()[0];
  const resolved = store.resolvedModels()[0];
  assert.equal(profile.models[0].id, legacy.profiles[0].models[0].id);
  assert.equal(profile.models[0].slot, legacy.profiles[0].models[0].slot);
  assert.equal(profile.models[0].parameterMode, 'auto');
  assert.equal(resolved.parameterMode, 'auto');
  assert.equal(resolved.reasoningEffort, 'xhigh');
  assert.equal(resolved.relay.enabled, false);
  assert.deepEqual(fs.readFileSync(store.file), before);
  store.save({ ...profile, name: 'Explicitly edited' });
  assert.equal(store.list()[0].models[0].reasoningEffort, 'xhigh');
});

test('duplicate assigns fresh identities and slots while keeping the original encrypted local secrets', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-duplicate-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const storage = mockStorage();
  const store = new ConfigStore(storage, directory);
  const original = store.save({ name: 'Local copy', baseUrl: 'https://example.com/v1', apiKey: 'local-only-secret',
    headers: { 'x-local': 'private' }, relay: { enabled: true }, models: [{ model: 'm', parameterMode: 'manual', temperature: 0.5, presetId: 'fast' }, { model: 'm2', enabled: false }] })[0];
  const raw = store.read().profiles[0];
  // Duplicate must not rely on OS decryption or replace the encrypted blob.
  const decrypt = storage.decryptString;
  const encrypt = storage.encryptString;
  storage.decryptString = () => { throw new Error('Must not decrypt.'); };
  storage.encryptString = () => { throw new Error('Must not encrypt.'); };
  const copy = store.duplicate(original.id, original.revision)[1];
  assert.notEqual(copy.id, original.id);
  assert.notEqual(copy.models[0].id, original.models[0].id);
  assert.deepEqual(copy.models.map(m => m.slot), [402, 403]);
  assert.equal(copy.models[0].temperature, 0.5);
  assert.equal(copy.models[0].presetId, 'fast');
  assert.equal(copy.models[1].enabled, false);
  assert.equal(copy.keyHint, original.keyHint);
  assert.deepEqual(copy.relay, original.relay);
  assert.deepEqual(store.read().profiles[0], raw);
  assert.equal(store.read().profiles[1].credentials, raw.credentials);
  assert.equal(store.read().profiles[1].credentialFormat, raw.credentialFormat);
  storage.decryptString = decrypt;
  storage.encryptString = encrypt;
  assert.equal(store.resolvedModels().find(m => m.profileId === copy.id).apiKey, 'local-only-secret');
  const before = fs.readFileSync(store.file);
  assert.throws(() => store.duplicate(original.id, 'stale'), /changed in another window/);
  assert.throws(() => store.duplicate('missing'), /no longer exists/);
  assert.deepEqual(fs.readFileSync(store.file), before);
});

test('bulk model enable edits require current revision, unique membership, and preserve unrelated data', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-bulk-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new ConfigStore(mockStorage(), directory);
  const first = store.save({ name: 'First', baseUrl: 'https://example.com/v1', apiKey: 'private', models: [{ model: 'one' }, { model: 'two' }, { model: 'three' }] })[0];
  const second = store.save({ name: 'Second', baseUrl: 'https://example.com/v1', models: [{ model: 'foreign' }] })[1];
  const original = store.read();
  const all = store.setModelsEnabled(first.id, first.models.slice(0, 2).map(m => m.id), false, first.revision);
  const updated = all.find(p => p.id === first.id);
  assert.deepEqual(updated.models.map(m => m.enabled), [false, false, true]);
  assert.equal(store.read().profiles[0].credentials, original.profiles[0].credentials);
  assert.deepEqual(store.read().profiles[1], original.profiles[1]);
  assert.equal(store.resolvedModels().filter(m => m.profileId === first.id).length, 1);
  const before = fs.readFileSync(store.file);
  for (const ids of [[], ['unknown'], [second.models[0].id], [updated.models[0].id, updated.models[0].id], 'one']) {
    assert.throws(() => store.setModelsEnabled(first.id, ids, true, updated.revision));
  }
  assert.throws(() => store.setModelsEnabled(first.id, [updated.models[0].id], 'false', updated.revision));
  assert.throws(() => store.setModelsEnabled(first.id, [updated.models[0].id], true, first.revision), /changed in another window/);
  assert.throws(() => store.setModelsEnabled(first.id, [updated.models[0].id], true), /changed in another window/);
  assert.throws(() => store.setModelsEnabled('missing', [updated.models[0].id], true, updated.revision));
  assert.deepEqual(fs.readFileSync(store.file), before);
  store.setModelsEnabled(first.id, updated.models.map(m => m.id), true, updated.revision);
  assert.ok(store.list().find(p => p.id === first.id).models.every(m => m.enabled));
});

test('duplicate capacity errors do not partially write or reallocate existing slots', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-copy-capacity-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new ConfigStore(mockStorage(), directory);
  const original = store.save({ name: 'Full', baseUrl: 'https://example.com/v1', models: Array.from({ length: 200 }, (_, n) => ({ model: `m${n}` })) })[0];
  const before = fs.readFileSync(store.file);
  assert.throws(() => store.duplicate(original.id), /200 models/);
  assert.deepEqual(fs.readFileSync(store.file), before);
  assert.deepEqual(store.list()[0].models.map(m => m.slot), Array.from({ length: 200 }, (_, n) => n + 400));
});

test('Anthropic API mode is saved, normalized from anthropic-messages, and projected with credentials', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-anthropic-mode-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new ConfigStore(mockStorage(), directory);
  const saved = store.save({ name: 'Claude', baseUrl: 'https://api.anthropic.com/v1/messages', apiMode: 'anthropic-messages',
    apiKey: 'sk-ant-test', models: [{ model: 'claude-sonnet-4-20250514' }] })[0];
  assert.equal(saved.apiMode, 'anthropic');
  assert.equal(saved.baseUrl, 'https://api.anthropic.com/v1');
  assert.equal(store.resolvedModels()[0].apiMode, 'anthropic');
  assert.equal(store.resolvedModels()[0].apiKey, 'sk-ant-test');
  assert.throws(() => store.save({ ...saved, apiMode: 'unknown' }), /Invalid API mode/);
});

test('resolvedModel decrypts a single disabled model with profile settings for diagnostics', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-resolved-model-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new ConfigStore(mockStorage(), directory);
  const profile = store.save({ name: 'Disabled relay', baseUrl: 'https://example.com/v1/', apiMode: 'responses',
    apiKey: 'single-model-secret', headers: { 'x-custom': 'value' }, enabled: false, spoofOpenCode: true,
    relay: { enabled: true, proxyMode: 'direct' },
    models: [{ model: 'disabled-model', enabled: false, earlyCompaction: true, compactionPercent: 80 }] })[0];
  assert.equal(store.resolvedModels().length, 0);
  const resolved = store.resolvedModel(profile.id, profile.models[0].id);
  assert.equal(resolved.model, 'disabled-model');
  assert.equal(resolved.apiKey, 'single-model-secret');
  assert.equal(resolved.headers['x-custom'], 'value');
  assert.equal(resolved.headers['User-Agent'], 'opencode/2.5.1');
  assert.equal(resolved.baseUrl, 'https://example.com/v1');
  assert.equal(resolved.apiMode, 'responses');
  assert.equal(resolved.profileId, profile.id);
  assert.equal(resolved.relay.enabled, true);
  assert.equal(resolved.earlyCompaction, true);
  assert.equal(resolved.compactionPercent, 80);
  assert.throws(() => store.resolvedModel('missing', profile.models[0].id), /Save the model first/);
  assert.throws(() => store.resolvedModel(profile.id, 'missing'), /Save the model first/);
});
