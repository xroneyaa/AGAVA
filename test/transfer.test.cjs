'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { ConfigStore } = require('../src/core/config.cjs');
const { exportSafe, importSafe } = require('../src/core/transfer.cjs');

function mockStorage() {
  const key = crypto.randomBytes(32);
  return { isEncryptionAvailable: () => true,
    encryptString: value => { const iv = crypto.randomBytes(12); const cipher = crypto.createCipheriv('aes-256-gcm', key, iv); const data = Buffer.concat([cipher.update(value), cipher.final()]); return Buffer.concat([iv, cipher.getAuthTag(), data]); },
    decryptString: bytes => { const decipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12)); decipher.setAuthTag(bytes.subarray(12, 28)); return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString(); },
  };
}

function fixture(t, storage = mockStorage()) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-transfer-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return new ConfigStore(storage, directory);
}

function profile(overrides = {}) {
  return { name: 'Portable settings', baseUrl: 'https://example.com/v1', apiMode: 'chat', enabled: true, timeoutMs: 180000,
    models: [{ model: 'gateway-model', label: 'Gateway model', contextWindow: 32768, maxOutputTokens: 4096, parameterMode: 'manual',
      temperature: 0, topP: 0.9, reasoningEffort: '', presetId: 'balanced', tokenParameter: 'max_tokens', supportsImages: false, enabled: true }], ...overrides };
}

function document(profiles) {
  return { format: 'antigravity-bridge-profiles', version: 1, profiles };
}

const forbidden = new Set(['apiKey', 'headers', 'keyHint', 'credentials', 'credentialFormat', 'hasCredentials', 'id', 'slot',
  'revision', 'token', 'pathToken', 'requestJson', 'extraBody']);
function assertSafe(value) {
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    assert.equal(forbidden.has(key), false, `Forbidden property: ${key}`);
    assertSafe(child);
  }
}

test('export uses a strict deep projection and never opens credentials', t => {
  const store = fixture(t);
  store.save({ ...profile(), apiKey: 'sk-private-value', headers: { 'x-secret': 'private-header-value' },
    relay: { enabled: true, proxyMode: 'custom', proxyUrl: 'http://127.0.0.1:7890', forceStream: true, filterPlaceholders: true, timeoutMs: 60000 } });
  const raw = store.read().profiles;
  const nested = raw[0].models[0];
  raw[0].extraBody = { api_key: 'private-extra' };
  nested.requestJson = { Authorization: 'private-model' };
  const before = JSON.stringify(raw);
  const exported = exportSafe(raw);
  assert.equal(exported.format, 'antigravity-bridge-profiles');
  assert.equal(exported.version, 1);
  assertSafe(exported);
  assert.equal(JSON.stringify(raw), before);
  assert.equal(JSON.stringify(exported).includes('private'), false);
  assert.equal(exported.profiles[0].models[0].temperature, 0);
  assert.equal(exported.profiles[0].models[0].presetId, 'balanced');
  assert.equal(exported.profiles[0].relay.proxyUrl, 'http://127.0.0.1:7890');
  assert.notStrictEqual(exported.profiles[0].models[0], nested);
  assert.notStrictEqual(exported.profiles[0].relay, raw[0].relay);
  store.unseal = () => { throw new Error('No credential access during export.'); };
  assertSafe(store.exportSafe());
});

test('safe URL projection rejects legacy local relay tokens and unknown remote identifier paths without leaking them', () => {
  const secret = 'never-copy-this-token';
  for (const baseUrl of [`http://127.0.0.1:8765/${secret}/v1`, `http://localhost:8765/relay/${secret}/v1`,
    `https://example.com/${secret}/v1`, `https://example.com/openai/deployments/${secret}/v1`,
    `https://example.com/v1?key=${secret}`, `https://${secret}@example.com/v1`,
    'https://example.com/%76%31', 'https://example.com/v1#', 'https://example.com/v1?',
    'https://example.com/v1\\private']) {
    assert.throws(() => exportSafe([profile({ baseUrl })]), error => {
      assert.equal(error.message.includes(secret), false);
      assert.match(error.message, /cannot be safely shared/);
      return true;
    });
  }
  for (const baseUrl of ['https://api.openai.com/v1', 'https://api.deepseek.com', 'https://example.com/openai/v1',
    'https://openrouter.ai/api/v1', 'https://example.com/v1beta/openai', 'http://localhost:11434/v1',
    'http://127.0.0.1:1234/v1', 'http://[::1]:1234/v1']) {
    assert.equal(exportSafe([profile({ baseUrl })]).profiles.length, 1);
  }
});

test('import copies profiles with new identities, empty keys and safe settings while retaining existing profiles exactly', t => {
  const store = fixture(t);
  store.save({ ...profile({ name: 'Existing' }), apiKey: 'keep-local-key', headers: { 'x-private': 'keep' } });
  const before = store.read().profiles[0];
  const source = { ...profile({ name: 'Imported' }), id: before.id, revision: 'old-revision', slot: 599, spoofOpenCode: true, normalizeCompatState: true,
    apiKey: 'do-not-copy', credentials: 'do-not-copy', credentialFormat: 'do-not-copy', keyHint: 'do-not-copy',
    hasCredentials: true, headers: { Authorization: 'do-not-copy' }, relay: { token: 'do-not-copy', headers: { Authorization: 'do-not-copy' } },
    models: [{ ...profile().models[0], id: before.models[0].id, slot: 400, apiKey: 'do-not-copy', requestJson: { secret: 'do-not-copy' } }] };
  const list = importSafe(document([source]), store);
  assert.equal(list.length, 2);
  assert.deepEqual(store.read().profiles[0], before);
  const copy = store.read().profiles[1];
  assert.notEqual(copy.id, before.id);
  assert.notEqual(copy.models[0].id, before.models[0].id);
  assert.equal(copy.models[0].slot, 401);
  assert.equal(copy.spoofOpenCode, true);
  assert.equal(copy.normalizeCompatState, true);
  assert.equal(copy.keyHint, '');
  assert.deepEqual(store.unseal(copy), { apiKey: '', headers: { 'User-Agent': 'opencode/2.5.1' } });
  assert.equal(copy.models[0].temperature, 0);
  assert.equal(copy.models[0].requestJson, undefined);
  assert.equal(JSON.stringify(copy).includes('do-not-copy'), false);
  assert.equal(store.resolvedModels().find(m => m.profileId === before.id).apiKey, 'keep-local-key');
  assert.equal(store.resolvedModels().find(m => m.profileId === copy.id).apiKey, '');
  const roundTrip = store.importSafe(store.exportSafe());
  assert.equal(roundTrip.length, 4);
  assert.equal(new Set(roundTrip.flatMap(p => p.models.map(m => m.slot))).size, 4);
});

test('import rejects a malformed later profile without creating or changing any config', t => {
  const store = fixture(t);
  const bad = [profile(), profile({ name: 'Invalid later row', models: [{ model: 'invalid', temperature: 3 }] })];
  assert.throws(() => importSafe(document(bad), store), /Temperature/);
  assert.equal(fs.existsSync(store.file), false);
  store.save(profile({ name: 'Keep me' }));
  const before = fs.readFileSync(store.file);
  for (const profiles of [bad, [profile(), profile({ baseUrl: 'http://insecure.example/v1' })],
    [profile(), profile({ relay: { proxyMode: 'custom', proxyUrl: 'http://remote.example' } })]]) {
    assert.throws(() => store.importSafe(document(profiles)));
    assert.deepEqual(fs.readFileSync(store.file), before);
  }
});

test('import validates total capacity before one atomic write', t => {
  const store = fixture(t);
  store.save(profile({ models: Array.from({ length: 199 }, (_, index) => ({ model: `m${index}` })) }));
  const before = fs.readFileSync(store.file);
  assert.throws(() => importSafe(document([profile(), profile()]), store), /200 models/);
  assert.deepEqual(fs.readFileSync(store.file), before);
  const list = store.importSafe(document([profile()]));
  assert.equal(list.flatMap(p => p.models).length, 200);
  assert.equal(list[1].models[0].slot, 599);
});

test('imports remain atomic when encryption fails after an earlier profile has sealed', t => {
  const storage = mockStorage();
  const store = fixture(t, storage);
  store.save(profile({ name: 'Original' }));
  const before = fs.readFileSync(store.file);
  const encrypt = storage.encryptString;
  let calls = 0;
  storage.encryptString = value => { if (++calls === 2) throw new Error('Fixture encryption failure.'); return encrypt(value); };
  assert.throws(() => store.importSafe(document([profile(), profile()])), /encryption failure/);
  assert.equal(calls, 2);
  assert.deepEqual(fs.readFileSync(store.file), before);
});

test('imports perform a single config rename and recover from a failed atomic replacement', t => {
  const store = fixture(t);
  store.save(profile({ name: 'Original' }));
  const before = fs.readFileSync(store.file);
  const rename = fs.renameSync;
  let writes = 0;
  t.after(() => { fs.renameSync = rename; });
  fs.renameSync = (from, to) => { if (to === store.file) { writes++; throw new Error('Fixture replacement failure.'); } return rename(from, to); };
  assert.throws(() => store.importSafe(document([profile(), profile()])), /replacement failure/);
  assert.equal(writes, 1);
  assert.deepEqual(fs.readFileSync(store.file), before);
  assert.deepEqual(fs.readdirSync(store.directory), ['config.json']);
  writes = 0;
  fs.renameSync = (from, to) => { if (to === store.file) writes++; return rename(from, to); };
  store.importSafe(document([profile(), profile()]));
  assert.equal(writes, 1);
  assert.equal(store.list().length, 3);
});

test('import validates the document shape, bounded arrays and empty documents without side effects', t => {
  const store = fixture(t);
  for (const invalid of [null, [], {}, { format: 'other', version: 1, profiles: [] },
    { format: 'antigravity-bridge-profiles', version: 2, profiles: [] }, document(null),
    document([{}]), document([profile({ models: [] })]), document([profile({ apiMode: 'magic' })]),
    document([profile({ enabled: 'false' })]), document([profile({ timeoutMs: '180000' })]),
    document([profile({ models: Array.from({ length: 201 }, () => ({ model: 'm' })) })]),
    document(Array.from({ length: 201 }, () => profile()))]) {
    assert.throws(() => importSafe(invalid, store));
    assert.equal(fs.existsSync(store.file), false);
  }
  assert.deepEqual(store.importSafe(document([])), []);
  assert.equal(fs.existsSync(store.file), false);
  assert.throws(() => importSafe(document([profile()]), { save() { throw new Error('Unsafe nontransactional save'); } }), /transactional ConfigStore/);
});


test('import preflights its result so malformed existing metadata cannot cause a post-commit error', t => {
  const store = fixture(t);
  store.save(profile({ name: 'Legacy fixture' }));
  const legacy = store.read();
  legacy.profiles[0].relay = { proxyMode: 'custom', proxyUrl: 'https://invalid-remote-proxy.example' };
  fs.writeFileSync(store.file, JSON.stringify(legacy));
  const before = fs.readFileSync(store.file);
  assert.throws(() => store.importSafe(document([profile()])), /loopback proxy/);
  assert.deepEqual(fs.readFileSync(store.file), before);
});

test('transfer exports and imports Anthropic mode and complete system prompt settings without weakening validation', t => {
  const store = fixture(t);
  const source = profile({ apiMode: 'anthropic', baseUrl: 'https://api.anthropic.com/v1/messages',
    systemPromptEnabled: true, systemPromptMode: 'replace', systemPromptPreset: 'custom',
    systemPromptText: 'Investigate first', preserveIdeBase: false, captureSystemPrompt: true });
  const exported = exportSafe([source]);
  assert.equal(exported.profiles[0].apiMode, 'anthropic');
  assert.equal(exported.profiles[0].baseUrl, 'https://api.anthropic.com/v1');
  assert.equal(exported.profiles[0].systemPromptEnabled, true);
  assert.equal(exported.profiles[0].systemPromptMode, 'replace');
  assert.equal(exported.profiles[0].systemPromptPreset, 'custom');
  assert.equal(exported.profiles[0].systemPromptText, 'Investigate first');
  assert.equal(exported.profiles[0].preserveIdeBase, false);
  assert.equal(exported.profiles[0].preserveIdeContext, false);
  assert.equal(exported.profiles[0].captureSystemPrompt, true);
  const imported = importSafe(exported, store).at(-1);
  assert.equal(imported.apiMode, 'anthropic');
  assert.equal(imported.systemPromptEnabled, true);
  assert.equal(imported.systemPromptMode, 'replace');
  assert.equal(imported.systemPromptPreset, 'custom');
  assert.equal(imported.systemPromptText, 'Investigate first');
  assert.equal(imported.preserveIdeBase, false);
  assert.equal(imported.captureSystemPrompt, true);
  const builtin = exportSafe([profile({ systemPromptPreset: 'surgical-debugger', preserveIdeBase: false })]);
  assert.equal(builtin.profiles[0].systemPromptPreset, 'surgical-debugger');
  assert.equal(builtin.profiles[0].preserveIdeBase, true);
  const before = fs.readFileSync(store.file);
  for (const bad of [profile({ preserveIdeBase: 'yes' }), profile({ preserveIdeContext: 'yes' }), profile({ captureSystemPrompt: 1 }),
    profile({ systemPromptMode: 'bogus' }), profile({ systemPromptPreset: 'invalid' })]) {
    assert.throws(() => importSafe(document([bad]), store));
    assert.deepEqual(fs.readFileSync(store.file), before);
  }
});
