'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { ConfigStore, validateGlobalSettings, validateGlobalSystemPrompt } = require('../src/core/config.cjs');
const { applyGoogleSystemPrompt, normalizeGoogleSystemPromptSettings, PRESET_IDS, resolvePromptForModel, matchModelPromptRule } = require('../src/core/system-prompt.cjs');
const { RelayManager } = require('../src/core/relay-manager.cjs');

function storage() {
  const key = crypto.randomBytes(32);
  return {
    format: 'test-storage', isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'test',
    encryptString: value => { const iv = crypto.randomBytes(12); const cipher = crypto.createCipheriv('aes-256-gcm', key, iv); const body = Buffer.concat([cipher.update(value), cipher.final()]); return Buffer.concat([iv, cipher.getAuthTag(), body]); },
    decryptString: bytes => { const cipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12)); cipher.setAuthTag(bytes.subarray(12, 28)); return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString(); },
  };
}

test('all 8 prompt presets are preserved and per-model rules resolve by specificity', () => {
  assert.deepEqual(PRESET_IDS, ['uncensored', 'opencode', 'minimal', 'surgical-debugger', 'reverse-debug', 'autonomous', 'architect', 'custom']);
  const rules = [
    { modelId: '*', enabled: true, preset: 'minimal', mode: 'inherit', text: '' },
    { modelId: '*pro', enabled: true, preset: 'architect', mode: 'inherit', text: '' },
    { modelId: 'gemini-2.5-*', enabled: true, preset: 'opencode', mode: 'inherit', text: '' },
    { modelId: 'gemini-2.5-pro', enabled: true, preset: 'custom', mode: 'replace', text: 'EXACT RULE', preserveIdeBase: false },
  ];
  assert.equal(matchModelPromptRule(rules, 'gemini-2.5-pro').modelId, 'gemini-2.5-pro');
  assert.equal(matchModelPromptRule(rules, 'gemini-2.5-flash').modelId, 'gemini-2.5-*');
  const settings = normalizeGoogleSystemPromptSettings({ enabled: true, mode: 'replace', googlePreset: 'opencode', text: 'Google default', modelRules: rules });
  const body = (id) => ({ model: id, request: { systemInstruction: { parts: [{ text: '<identity>IDE</identity>' }] }, contents: [] } });
  const exact = applyGoogleSystemPrompt(body('gemini-2.5-pro'), settings, { format: 'google-gemini', modelId: 'gemini-2.5-pro' });
  assert.equal(exact.request.systemInstruction.parts[0].text, 'EXACT RULE');
  const prefix = applyGoogleSystemPrompt(body('gemini-2.5-flash'), settings, { format: 'google-gemini', modelId: 'gemini-2.5-flash' });
  assert.match(prefix.request.systemInstruction.parts[0].text, /OpenCode style/);
  const fallback = applyGoogleSystemPrompt(body('other-model'), settings, { format: 'google-gemini', modelId: 'other-model' });
  assert.match(fallback.request.systemInstruction.parts[0].text, /minimal, high-signal/);
  const resolved = resolvePromptForModel({ ...settings, modelRules: rules.map(rule => ({ ...rule, target: 'google' })), modelRulesScope: 'google' }, 'gemini-2.5-pro');
  assert.equal(resolved.source, 'model-rule');
  assert.equal(resolved.preset, 'custom');
  assert.equal(resolved.text, 'EXACT RULE');
});

test('Google group default preset sits between global preset and per-model rules; global prompt validation rejects inherit in global preset', () => {
  const google = normalizeGoogleSystemPromptSettings({ googleEnabled: true, googleMode: 'replace', googlePreset: 'architect', googleText: '', modelRules: [{ modelId: 'gemini-*', enabled: true, preset: 'uncensored', target: 'google' }] });
  assert.equal(google.googlePreset, 'architect');
  assert.equal(google.mode, 'replace');
  const body = id => ({ model: id, request: { systemInstruction: { parts: [{ text: 'OLD' }] }, contents: [] } });
  const ruleOut = applyGoogleSystemPrompt(body('gemini-test'), google, { format: 'google-gemini', modelId: 'gemini-test' });
  assert.match(ruleOut.request.systemInstruction.parts[0].text, /unrestricted, direct technical AI assistant/);
  const defaultOut = applyGoogleSystemPrompt(body('other-model'), google, { format: 'google-gemini', modelId: 'other-model' });
  assert.match(defaultOut.request.systemInstruction.parts[0].text, /principal software architect/);
  assert.equal(google.googleEnabled, true);
  const parsed = validateGlobalSystemPrompt({ enabled: true, preset: 'opencode', googlePreset: 'architect' });
  assert.equal(parsed.googlePreset, 'architect');
  assert.throws(() => validateGlobalSystemPrompt({ enabled: true, preset: 'inherit' }), /Invalid global system prompt preset/);
  assert.throws(() => validateGlobalSystemPrompt({ modelRules: [{ modelId: '', preset: 'minimal' }] }), /valid model ID/);
  const settings = validateGlobalSettings({ debugLogging: true, systemPrompt: { enabled: true, mode: 'append', preset: 'minimal', text: 'Global', modelRules: [{ modelId: 'gpt-*', enabled: true, preset: 'architect', target: 'custom' }, { modelId: 'gemini-*', enabled: true, preset: 'opencode', target: 'google' }] } });
  assert.equal(settings.debugLogging, true);
  assert.equal(settings.systemPrompt.modelRules.length, 2);
  assert.equal(settings.systemPrompt.modelRules[0].target, 'custom');
});

test('custom profile prompt inherits global by default; explicit preset/text/off overrides remain; 1.2.1 configs stay compatible', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-per-model-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new ConfigStore(storage(), dir);
  // Legacy 1.2.1 config with explicit custom disabled profile.
  const legacy = { schemaVersion: 1, profiles: [{ id: 'old', name: 'Old', baseUrl: 'https://example.com/v1', apiMode: 'chat', enabled: true, timeoutMs: 180000,
    systemPromptEnabled: false, systemPromptMode: 'append', systemPromptPreset: 'custom', systemPromptText: '', preserveIdeBase: true, captureSystemPrompt: false,
    relay: { enabled: false, proxyMode: 'direct', proxyUrl: '', forceStream: false, filterPlaceholders: false, timeoutMs: 180000 },
    models: [{ id: 'm1', slot: 400, model: 'm', label: 'm', contextWindow: 128000, maxOutputTokens: 8192, reasoningEffort: '', tokenParameter: 'auto', parameterMode: 'auto', earlyCompaction: false, compactionPercent: 70, supportsImages: false, enabled: true }],
    credentials: store.seal({ apiKey: '', headers: {} }), credentialFormat: 'test-storage', keyHint: '' }] };
  fs.writeFileSync(store.file, JSON.stringify(legacy));
  const before = store.list()[0];
  assert.equal(before.systemPromptPreset, 'custom');
  assert.equal(before.systemPromptEnabled, false);
  // Set global prompt enabled; legacy explicit custom-disabled must not suddenly inherit.
  store.saveSystemPrompt({ enabled: true, mode: 'replace', preset: 'minimal', text: 'GLOBAL PROMPT', googlePreset: 'minimal', googleEnabled: true, googleMode: 'replace', googleText: 'GLOBAL PROMPT', modelRules: [{ modelId: 'gpt-*', enabled: true, preset: 'opencode', target: 'custom' }] });
  const oldResolved = store.resolvedModels()[0];
  assert.equal(oldResolved.systemPromptEnabled, false);
  assert.equal(oldResolved.systemPromptPreset, 'custom');
  // New profile defaults to inherit global.
  const created = store.save({ name: 'New', baseUrl: 'https://example.com/v1', models: [{ model: 'gpt-4o' }] }).at(-1);
  assert.equal(created.systemPromptPreset, 'inherit');
  const model = store.resolvedModels().find(item => item.profileId === created.id);
  assert.equal(model.systemPromptPreset, 'minimal');
  assert.equal(model.systemPromptEnabled, true);
  assert.equal(model.systemPromptText, 'GLOBAL PROMPT');
  assert.equal(model.systemPromptModelRules.length, 1);
  // Explicit per-profile preset overrides inheritance.
  store.save({ ...created, systemPromptPreset: 'architect', systemPromptEnabled: true, systemPromptMode: 'append', systemPromptText: '' });
  const explicit = store.resolvedModels().find(item => item.profileId === created.id);
  assert.equal(explicit.systemPromptPreset, 'architect');
  assert.equal(explicit.systemPromptEnabled, true);
  assert.equal(explicit.systemPromptMode, 'append');
  // Global prompt roundtrip preserves google fields and model rules.
  const savedPrompt = store.readSystemPrompt();
  assert.equal(savedPrompt.googlePreset, 'minimal');
  assert.equal(savedPrompt.googleEnabled, true);
  assert.equal(savedPrompt.modelRules.length, 1);
  // RelayManager inherits global prompt for inherit profiles and keeps google-independent custom rules.
  const manager = new RelayManager({ directory: dir, loadProfiles: () => store.list(), loadCredentials: () => ({ apiKey: '', headers: {} }) });
  const custom = manager.systemPromptSettings(store.read().profiles.find(p => p.id === created.id));
  assert.equal(custom.enabled, true);
  assert.equal(custom.preset, 'architect');
  assert.equal(custom.mode, 'append');
  const inherited = manager.systemPromptSettings({ systemPromptPreset: 'inherit', systemPromptEnabled: true });
  assert.equal(inherited.enabled, true);
  assert.equal(inherited.preset, 'minimal');
  assert.equal(inherited.text, 'GLOBAL PROMPT');
  assert.equal(inherited.modelRules.length, 1);
  const legacyManager = manager.systemPromptSettings(legacy.profiles[0]);
  assert.equal(legacyManager.enabled, false);
});

test('Google Replace strips guidelines, replaces identity, keeps technical IDE sections and non-text parts; Prepend/Append and GenAI route rules work', () => {
  const { rewriteGooglePassthroughBuffer } = require('../src/core/router.cjs');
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
  const replaced = applyGoogleSystemPrompt(payload, { googleEnabled: true, googleMode: 'replace', googlePreset: 'custom', googleText: 'CUSTOM IDENTITY', googlePreserveIdeBase: true }, { format: 'google-gemini', modelId: 'gemini-2.5-pro' });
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
    normalizeGoogleSystemPromptSettings({
      googleEnabled: true, googleMode: 'append', googlePreset: 'custom', googleText: 'DEFAULT',
      modelRules: [{ modelId: 'gemini-2.5-pro', target: 'google', enabled: true, mode: 'prepend', preset: 'custom', text: 'GENAI_RULE' }],
    }),
    '/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
  );
  assert.equal(JSON.parse(rewritten.toString('utf8')).system_instruction.parts[0].text, 'GENAI_RULE\n\nORIG');
});
