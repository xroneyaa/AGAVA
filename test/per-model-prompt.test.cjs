'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { ConfigStore, validateGlobalSettings, validateGlobalSystemPrompt } = require('../src/core/config.cjs');
const { applyGoogleSystemPrompt, normalizeGoogleSystemPromptSettings, PRESET_IDS } = require('../src/core/system-prompt.cjs');
const { readGoogleSystemPromptSettings, rewriteGooglePassthroughBuffer } = require('../src/core/router.cjs');
const { RelayManager } = require('../src/core/relay-manager.cjs');

function storage() {
  const key = crypto.randomBytes(32);
  return {
    format: 'test-storage', isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'test',
    encryptString: value => { const iv = crypto.randomBytes(12); const cipher = crypto.createCipheriv('aes-256-gcm', key, iv); const body = Buffer.concat([cipher.update(value), cipher.final()]); return Buffer.concat([iv, cipher.getAuthTag(), body]); },
    decryptString: bytes => { const cipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12)); cipher.setAuthTag(bytes.subarray(12, 28)); return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString(); },
  };
}

test('all 8 prompt presets are preserved and Global default never leaks into built-in Google settings', () => {
  assert.deepEqual(PRESET_IDS, ['uncensored', 'opencode', 'minimal', 'surgical-debugger', 'reverse-debug', 'autonomous', 'architect', 'custom']);
  // Global enabled (text A) + Google disabled -> Google request stays completely untouched.
  const combinedDisabled = {
    enabled: true, mode: 'replace', preset: 'custom', text: 'GLOBAL_A',
    googleEnabled: false, googleMode: 'replace', googlePreset: 'custom', googleText: '',
  };
  const body = () => ({ model: 'gemini-2.5-pro', request: { systemInstruction: { parts: [{ text: '<identity>IDE</identity>' }] }, contents: [] } });
  const untouched = applyGoogleSystemPrompt(body(), combinedDisabled, { format: 'google-gemini' });
  assert.equal(untouched.request.systemInstruction.parts[0].text, '<identity>IDE</identity>');

  // Global enabled (text A) + Google enabled (empty text, opencode preset) -> Google uses ONLY its own preset, never GLOBAL_A.
  const combinedOwn = {
    enabled: true, mode: 'append', preset: 'custom', text: 'GLOBAL_A',
    googleEnabled: true, googleMode: 'replace', googlePreset: 'opencode', googleText: '',
  };
  const googleOnly = applyGoogleSystemPrompt(body(), combinedOwn, { format: 'google-gemini' });
  const text = googleOnly.request.systemInstruction.parts[0].text;
  assert.equal(text.includes('GLOBAL_A'), false);
  assert.match(text, /OpenCode style/);

  // Global enabled (text A) + Google enabled (text B) -> Google gets text B only.
  const combinedB = { ...combinedOwn, googlePreset: 'custom', googleText: 'GOOGLE_B' };
  const googleB = applyGoogleSystemPrompt(body(), combinedB, { format: 'google-gemini' });
  assert.equal(googleB.request.systemInstruction.parts[0].text.includes('GLOBAL_A'), false);
  assert.match(googleB.request.systemInstruction.parts[0].text, /^GOOGLE_B/);

  // Google enabled + empty custom text -> stays untouched (never falls back to global text).
  const googleEmpty = applyGoogleSystemPrompt(body(), { ...combinedOwn, googlePreset: 'custom', googleText: '' }, { format: 'google-gemini' });
  assert.equal(googleEmpty.request.systemInstruction.parts[0].text, '<identity>IDE</identity>');

  // Validation rejects inherit in global preset and silently drops legacy modelRules.
  assert.throws(() => validateGlobalSystemPrompt({ enabled: true, preset: 'inherit' }), /Invalid global system prompt preset/);
  const parsed = validateGlobalSettings({
    debugLogging: true,
    systemPrompt: {
      enabled: true, mode: 'append', preset: 'minimal', text: 'GLOBAL_TEXT',
      modelRules: [{ modelId: '', preset: 'minimal' }, { modelId: 'gemini-*', preset: 'opencode' }],
    },
  });
  assert.equal(parsed.debugLogging, true);
  assert.equal(parsed.systemPrompt.googleText, '');
  assert.equal(parsed.systemPrompt.googleEnabled, false);
  assert.equal(Object.hasOwn(parsed.systemPrompt, 'modelRules'), false);
});

test('custom profile prompt inherits global by default; explicit preset/text/off overrides remain; legacy modelRules ignored', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-prompt-scope-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new ConfigStore(storage(), dir);
  const legacy = {
    schemaVersion: 1,
    settings: {
      debugLogging: false,
      systemPrompt: {
        enabled: true, mode: 'replace', preset: 'custom', text: 'LEGACY_GLOBAL',
        modelRules: [{ modelId: 'gemini-*', target: 'google', preset: 'uncensored', enabled: true }],
      },
    },
    profiles: [{
      id: 'old', name: 'Old', baseUrl: 'https://example.com/v1', apiMode: 'chat', enabled: true, timeoutMs: 180000,
      systemPromptEnabled: false, systemPromptMode: 'append', systemPromptPreset: 'custom', systemPromptText: '', preserveIdeBase: true, captureSystemPrompt: false,
      relay: { enabled: false, proxyMode: 'direct', proxyUrl: '', forceStream: false, filterPlaceholders: false, timeoutMs: 180000 },
      models: [{ id: 'm1', slot: 400, model: 'm', label: 'm', contextWindow: 128000, maxOutputTokens: 8192, reasoningEffort: '', tokenParameter: 'auto', parameterMode: 'auto', earlyCompaction: false, compactionPercent: 80, supportsImages: false, enabled: true }],
      credentials: store.seal({ apiKey: '', headers: {} }), credentialFormat: 'test-storage', keyHint: '',
    }],
  };
  fs.writeFileSync(store.file, JSON.stringify(legacy));
  // Legacy config with only global enabled + modelRules must NOT leak into Google.
  const googleView = readGoogleSystemPromptSettings(dir);
  assert.equal(googleView.enabled, false);
  assert.equal(googleView.text, '');
  // Legacy modelRules dropped cleanly without throwing.
  assert.equal(Object.hasOwn(store.readSystemPrompt(), 'modelRules'), false);

  const before = store.list()[0];
  assert.equal(before.systemPromptPreset, 'custom');
  assert.equal(before.systemPromptEnabled, false);

  store.saveSystemPrompt({ enabled: true, mode: 'replace', preset: 'minimal', text: 'GLOBAL PROMPT', googlePreset: 'architect', googleEnabled: false, googleMode: 'replace', googleText: '' });
  assert.equal(readGoogleSystemPromptSettings(dir).enabled, false);
  assert.equal(readGoogleSystemPromptSettings(dir).text, '');

  const oldResolved = store.resolvedModels()[0];
  assert.equal(oldResolved.systemPromptEnabled, false);
  assert.equal(oldResolved.systemPromptPreset, 'custom');

  // New custom provider defaults to inherit global and gets GLOBAL PROMPT.
  const created = store.save({ name: 'New', baseUrl: 'https://example.com/v1', models: [{ model: 'gpt-4o' }] }).at(-1);
  assert.equal(created.systemPromptPreset, 'inherit');
  const model = store.resolvedModels().find(item => item.profileId === created.id);
  assert.equal(model.systemPromptPreset, 'minimal');
  assert.equal(model.systemPromptEnabled, true);
  assert.equal(model.systemPromptText, 'GLOBAL PROMPT');

  // Explicit per-profile preset overrides inheritance.
  store.save({ ...created, systemPromptPreset: 'architect', systemPromptEnabled: true, systemPromptMode: 'append', systemPromptText: 'PROFILE_CUSTOM' });
  const explicit = store.resolvedModels().find(item => item.profileId === created.id);
  assert.equal(explicit.systemPromptPreset, 'architect');
  assert.equal(explicit.systemPromptEnabled, true);
  assert.equal(explicit.systemPromptMode, 'append');
  assert.equal(explicit.systemPromptText, 'PROFILE_CUSTOM');

  const manager = new RelayManager({ directory: dir, loadProfiles: () => store.list(), loadCredentials: () => ({ apiKey: '', headers: {} }) });
  const custom = manager.systemPromptSettings(store.read().profiles.find(p => p.id === created.id));
  assert.equal(custom.enabled, true);
  assert.equal(custom.preset, 'architect');
  assert.equal(custom.mode, 'append');
  assert.equal(custom.text, 'PROFILE_CUSTOM');
  const inherited = manager.systemPromptSettings({ systemPromptPreset: 'inherit', systemPromptEnabled: true });
  assert.equal(inherited.enabled, true);
  assert.equal(inherited.preset, 'minimal');
  assert.equal(inherited.text, 'GLOBAL PROMPT');
  const legacyManager = manager.systemPromptSettings(legacy.profiles[0]);
  assert.equal(legacyManager.enabled, false);
});

test('Google Replace strips guidelines, replaces identity, keeps technical IDE sections and non-text parts; Prepend/Append work on GenAI route', () => {
  const fullXml = [
    '<identity>Stock Antigravity identity</identity>',
    '<guidelines>Stock conflicting guidelines</guidelines>',
    '<communication_style>Stock communication style</communication_style>',
    '<artifacts>Artifacts section</artifacts>',
    '<conversation_transcript>Transcript section</conversation_transcript>',
    '<slash_commands>Slash commands section</slash_commands>',
    '<messaging>Messaging section</messaging>',
    '<subagents>Subagents section</subagents>',
    '<skills>Skills section</skills>',
    '<featured_plugins>Plugins section</featured_plugins>',
    '<user_information>User OS: Windows</user_information>',
  ].join('\n');
  const payload = {
    model: 'gemini-2.5-pro',
    request: {
      systemInstruction: { parts: [{ text: fullXml }, { inlineData: { mimeType: 'text/plain', data: 'abc' } }] },
      contents: [{ role: 'user', parts: [{ text: 'Hello' }] }],
    },
  };
  const replaced = applyGoogleSystemPrompt(payload, { googleEnabled: true, googleMode: 'replace', googlePreset: 'custom', googleText: 'CUSTOM IDENTITY', googlePreserveIdeBase: true }, { format: 'google-gemini' });
  const text = replaced.request.systemInstruction.parts[0].text;
  assert.ok(text.startsWith('CUSTOM IDENTITY'));
  assert.equal(text.includes('Stock Antigravity identity'), false);
  assert.equal(text.includes('Stock conflicting guidelines'), false);
  for (const kept of [
    '<communication_style>Stock communication style</communication_style>',
    '<artifacts>Artifacts section</artifacts>',
    '<conversation_transcript>Transcript section</conversation_transcript>',
    '<slash_commands>Slash commands section</slash_commands>',
    '<messaging>Messaging section</messaging>',
    '<subagents>Subagents section</subagents>',
    '<skills>Skills section</skills>',
    '<featured_plugins>Plugins section</featured_plugins>',
    '<user_information>User OS: Windows</user_information>',
  ]) assert.ok(text.includes(kept), `missing preserved block: ${kept}`);
  assert.deepEqual(replaced.request.systemInstruction.parts[1], { inlineData: { mimeType: 'text/plain', data: 'abc' } });

  const prepended = applyGoogleSystemPrompt({ systemInstruction: { parts: [{ text: 'BASE' }] }, contents: [] },
    { googleEnabled: true, googleMode: 'prepend', googlePreset: 'custom', googleText: 'TOP' }, { format: 'google-gemini' });
  assert.equal(prepended.systemInstruction.parts[0].text, 'TOP\n\nBASE');

  const appended = applyGoogleSystemPrompt({ systemInstruction: { parts: [{ text: 'BASE' }] }, contents: [] },
    { googleEnabled: true, googleMode: 'append', googlePreset: 'custom', googleText: 'BOTTOM' }, { format: 'google-gemini' });
  assert.equal(appended.systemInstruction.parts[0].text, 'BASE\n\nBOTTOM');

  const genaiRaw = Buffer.from(JSON.stringify({ system_instruction: { parts: [{ text: 'ORIG' }] }, contents: [] }));
  const rewritten = rewriteGooglePassthroughBuffer(
    genaiRaw,
    {},
    normalizeGoogleSystemPromptSettings({ googleEnabled: true, googleMode: 'prepend', googlePreset: 'custom', googleText: 'GENAI_TOP' }),
    '/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
  );
  assert.equal(JSON.parse(rewritten.toString('utf8')).system_instruction.parts[0].text, 'GENAI_TOP\n\nORIG');
});

test('global Custom + Replace preserveIdeBase toggles Antigravity XML base vs Raw replacement and stays isolated from Google', t => {
  const { applySystemPrompt } = require('../src/core/system-prompt.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-global-preserve-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new ConfigStore(storage(), dir);

  // Old config without preserveIdeBase defaults safely to true.
  const oldConfig = {
    schemaVersion: 1,
    settings: {
      debugLogging: false,
      systemPrompt: {
        enabled: true, mode: 'replace', preset: 'custom', text: 'GLOBAL_CUSTOM',
        googleEnabled: false, googleMode: 'replace', googlePreset: 'opencode', googleText: '',
      },
    },
    profiles: [],
  };
  fs.writeFileSync(store.file, JSON.stringify(oldConfig));
  const loadedOld = store.readSystemPrompt();
  assert.equal(loadedOld.preserveIdeBase, true);
  assert.equal(loadedOld.googlePreserveIdeBase, true);

  // Save preserveIdeBase: false on Global while Google stays true and disabled.
  const saved = store.saveSystemPrompt({
    enabled: true, mode: 'replace', preset: 'custom', text: 'GLOBAL_RAW', preserveIdeBase: false,
    googleEnabled: true, googleMode: 'replace', googlePreset: 'custom', googleText: 'GOOGLE_KEEP', googlePreserveIdeBase: true,
  });
  assert.equal(saved.preserveIdeBase, false);
  assert.equal(saved.googlePreserveIdeBase, true);
  assert.equal(store.readSystemPrompt().preserveIdeBase, false);
  assert.equal(store.readSystemPrompt().googlePreserveIdeBase, true);

  // Inheriting custom profile receives preserveIdeBase: false; Google reader still sees true.
  const created = store.save({ name: 'CustomAPI', baseUrl: 'https://example.com/v1', models: [{ model: 'gpt-4o' }] }).at(-1);
  const resolvedFalse = store.resolvedModels().find(m => m.profileId === created.id);
  assert.equal(resolvedFalse.systemPromptPreset, 'custom');
  assert.equal(resolvedFalse.systemPromptMode, 'replace');
  assert.equal(resolvedFalse.preserveIdeBase, false);
  const manager = new RelayManager({ directory: dir, loadProfiles: () => store.list(), loadCredentials: () => ({ apiKey: '', headers: {} }) });
  const profileRecord = store.read().profiles.find(p => p.id === created.id);
  const relaySettingsFalse = manager.systemPromptSettings(profileRecord);
  assert.equal(relaySettingsFalse.preserveIdeBase, false);
  assert.equal(readGoogleSystemPromptSettings(dir).preserveIdeBase, true);

  const xmlSystem = [
    '<identity>Stock Antigravity identity</identity>',
    '<guidelines>Stock conflicting guidelines</guidelines>',
    '<artifacts>Keep artifacts</artifacts>',
    '<subagents>Keep subagents</subagents>',
    '<user_information>OS: Windows</user_information>',
  ].join('\n');
  const chatPayload = {
    model: 'gpt-4o',
    messages: [{ role: 'system', content: xmlSystem }, { role: 'user', content: 'Hi' }],
  };

  // preserveIdeBase: false -> Raw replacement only, no Antigravity base.
  const rawResult = applySystemPrompt(chatPayload, relaySettingsFalse);
  assert.equal(rawResult.messages[0].content, 'GLOBAL_RAW');
  assert.equal(rawResult.messages[0].content.includes('<artifacts>'), false);
  assert.equal(rawResult.messages[0].content.includes('<subagents>'), false);

  // Flip Global preserveIdeBase back to true -> identity replaced, guidelines stripped, technical base kept.
  store.saveSystemPrompt({ ...saved, preserveIdeBase: true });
  const relaySettingsTrue = manager.systemPromptSettings(profileRecord);
  assert.equal(relaySettingsTrue.preserveIdeBase, true);
  const keptResult = applySystemPrompt(chatPayload, relaySettingsTrue);
  assert.ok(keptResult.messages[0].content.startsWith('GLOBAL_RAW'));
  assert.equal(keptResult.messages[0].content.includes('Stock Antigravity identity'), false);
  assert.equal(keptResult.messages[0].content.includes('Stock conflicting guidelines'), false);
  assert.ok(keptResult.messages[0].content.includes('<artifacts>Keep artifacts</artifacts>'));
  assert.ok(keptResult.messages[0].content.includes('<subagents>Keep subagents</subagents>'));
  assert.ok(keptResult.messages[0].content.includes('<user_information>OS: Windows</user_information>'));

  // Google request stays unaffected by Global preserveIdeBase: false.
  store.saveSystemPrompt({ ...saved, preserveIdeBase: false, googlePreserveIdeBase: true });
  const googleOut = applyGoogleSystemPrompt(
    { model: 'gemini-2.5-pro', request: { systemInstruction: { parts: [{ text: xmlSystem }] }, contents: [] } },
    store.readSystemPrompt(),
    { format: 'google-gemini' },
  );
  const googleText = googleOut.request.systemInstruction.parts[0].text;
  assert.ok(googleText.startsWith('GOOGLE_KEEP'));
  assert.ok(googleText.includes('<artifacts>Keep artifacts</artifacts>'));
  assert.equal(googleText.includes('Stock conflicting guidelines'), false);
});
