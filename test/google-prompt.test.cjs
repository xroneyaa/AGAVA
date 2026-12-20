'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const http = require('node:http');
const { once } = require('node:events');
const { normalizeGoogleSystemPromptSettings, applyGoogleSystemPrompt, extractGoogleSystemPromptText, PRESETS } = require('../src/core/system-prompt.cjs');
const { rewriteGooglePassthroughBuffer, isGoogleGenerationRequest, readGoogleSystemPromptSettings, writeGoogleSystemPromptSettings, startRouter } = require('../src/core/router.cjs');

function googleBody(model = 'gemini-2.5-pro') {
  return {
    model,
    request: {
      systemInstruction: { role: 'system', parts: [{ text: '<identity>Old identity</identity>\n<guidelines>Old guidelines</guidelines>\n<communication_style>Old style</communication_style>\n<artifacts>Keep artifacts</artifacts>\n<user_information>Keep user</user_information>' }] },
      contents: [{ role: 'user', parts: [{ text: 'Hello' }] }],
      tools: [{ functionDeclarations: [{ name: 'read', parameters: { type: 'OBJECT' } }] }],
      generationConfig: { temperature: 0.2 },
    },
  };
}

test('Google system prompt supports top-level and nested systemInstruction shapes and all presets', () => {
  const settings = normalizeGoogleSystemPromptSettings({ enabled: true, mode: 'replace', preset: 'opencode', preserveIdeBase: true });
  assert.equal(settings.enabled, true);
  assert.equal(settings.mode, 'replace');
  assert.equal(settings.preset, 'opencode');
  const nested = applyGoogleSystemPrompt(googleBody(), settings, { format: 'google-gemini' });
  const text = nested.request.systemInstruction.parts[0].text;
  assert.match(text, /OpenCode style/);
  assert.match(text, /<artifacts>Keep artifacts<\/artifacts>/);
  assert.match(text, /<user_information>Keep user<\/user_information>/);
  assert.doesNotMatch(text, /Old identity|Old guidelines/);
  assert.match(text, /<communication_style>Old style<\/communication_style>/);
  assert.equal(nested.request.systemInstruction.role, 'system');
  assert.equal(nested.request.contents[0].parts[0].text, 'Hello');
  assert.equal(nested.request.generationConfig.temperature, 0.2);

  const top = applyGoogleSystemPrompt({ system_instruction: 'Original', contents: [{ role: 'user', parts: [{ text: 'x' }] }] }, settings, { format: 'google-gemini' });
  assert.match(top.system_instruction.parts[0].text, /OpenCode style/);
  assert.equal(extractGoogleSystemPromptText(top).includes('OpenCode style'), true);
  for (const preset of Object.keys(PRESETS)) {
    if (preset === 'custom') continue;
    const out = applyGoogleSystemPrompt(googleBody(), { ...settings, preset }, { format: 'google-gemini' });
    assert.match(out.request.systemInstruction.parts[0].text, /Antigravity formatting:/, preset);
  }
  const raw = applyGoogleSystemPrompt(googleBody(), { ...settings, preset: 'custom', text: 'RAW ONLY', preserveIdeBase: false }, { format: 'google-gemini' });
  assert.equal(raw.request.systemInstruction.parts[0].text, 'RAW ONLY');
  const appended = applyGoogleSystemPrompt(googleBody(), { ...settings, mode: 'append' }, { format: 'google-gemini' });
  assert.match(appended.request.systemInstruction.parts[0].text, /^<identity>Old identity/);
  assert.equal(top.system_instruction.parts[0].text.length > 0, true);
});

test('Google passthrough rewrite is byte-identical when disabled, handles gzip, bypasses claude and service routes, and fails open', () => {
  const raw = Buffer.from(JSON.stringify(googleBody()));
  const disabled = normalizeGoogleSystemPromptSettings({ enabled: false, mode: 'replace', preset: 'opencode' });
  assert.equal(rewriteGooglePassthroughBuffer(raw, {}, disabled, '/v1internal:streamGenerateContent'), raw);

  const enabled = normalizeGoogleSystemPromptSettings({ enabled: true, mode: 'replace', preset: 'opencode' });
  assert.equal(isGoogleGenerationRequest('POST', '/v1internal:streamGenerateContent?alt=sse'), true);
  assert.equal(isGoogleGenerationRequest('POST', '/v1internal:fetchAvailableModels'), false);
  assert.equal(isGoogleGenerationRequest('GET', '/v1internal:generateContent'), false);
  const rewritten = rewriteGooglePassthroughBuffer(raw, {}, enabled, '/v1internal:streamGenerateContent');
  assert.notEqual(rewritten, raw);
  assert.match(JSON.parse(rewritten.toString()).request.systemInstruction.parts[0].text, /OpenCode style/);

  const gz = zlib.gzipSync(raw);
  const gzOut = rewriteGooglePassthroughBuffer(gz, { 'content-encoding': 'gzip' }, enabled, '/v1internal:generateContent');
  assert.match(JSON.parse(zlib.gunzipSync(gzOut).toString()).request.systemInstruction.parts[0].text, /OpenCode style/);

  const claudeRaw = Buffer.from(JSON.stringify(googleBody('claude-3-7-sonnet')));
  assert.equal(rewriteGooglePassthroughBuffer(claudeRaw, {}, enabled, '/v1internal:generateContent'), claudeRaw);
  assert.equal(rewriteGooglePassthroughBuffer(raw, {}, enabled, '/v1internal:fetchAvailableModels'), raw);
  const broken = Buffer.from('{broken json');
  assert.equal(rewriteGooglePassthroughBuffer(broken, {}, enabled, '/v1internal:generateContent'), broken);
});

test('Google prompt settings persist atomically with defaults for old installs', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-google-prompt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const defaults = readGoogleSystemPromptSettings(dir);
  assert.deepEqual({ enabled: defaults.enabled, mode: defaults.mode, preset: defaults.preset, text: defaults.text, preserveIdeBase: defaults.preserveIdeBase, capture: defaults.capture },
    { enabled: false, mode: 'replace', preset: 'opencode', text: '', preserveIdeBase: true, capture: false });
  const saved = writeGoogleSystemPromptSettings(dir, { enabled: true, mode: 'append', preset: 'minimal', text: 'hello', preserveIdeBase: false, captureSystemPrompt: true });
  assert.equal(saved.enabled, true); assert.equal(saved.mode, 'append'); assert.equal(saved.preset, 'minimal');
  const reloaded = readGoogleSystemPromptSettings(dir);
  assert.equal(reloaded.enabled, true); assert.equal(reloaded.capture, true); assert.equal(reloaded.preserveIdeBase, false);
});

test('router passthrough modifies Google generation requests and preserves service requests and claude models', async t => {
  const received = [];
  const google = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  google.listen(0, '127.0.0.1'); await once(google, 'listening');
  t.after(() => new Promise(resolve => { google.close(resolve); google.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${google.address().port}`;
  const promptConfig = { enabled: true, mode: 'replace', preset: 'opencode', preserveIdeBase: true };
  const router = await startRouter({ loadModels: () => [], cloudOrigin: origin, genaiOrigin: origin, googlePromptConfig: () => promptConfig });
  t.after(router.close);

  const body = JSON.stringify(googleBody('gemini-2.5-pro'));
  const res1 = await fetch(`${router.cloudUrl}/v1internal:streamGenerateContent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  assert.equal(res1.status, 200); await res1.text();
  assert.match(JSON.parse(received.at(-1).body.toString()).request.systemInstruction.parts[0].text, /OpenCode style/);
  assert.equal(Number(received.at(-1).headers['content-length']), received.at(-1).body.length);

  const claudeBody = JSON.stringify(googleBody('claude-3-7-sonnet'));
  await (await fetch(`${router.cloudUrl}/v1internal:generateContent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: claudeBody })).text();
  assert.equal(received.at(-1).body.toString(), claudeBody);

  await (await fetch(`${router.cloudUrl}/v1internal:fetchAvailableModels`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).text();
  assert.equal(received.at(-1).body.toString(), '{}');

  const gz = zlib.gzipSync(body);
  await (await fetch(`${router.cloudUrl}/v1internal:generateContent`, { method: 'POST', headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' }, body: gz })).text();
  assert.match(JSON.parse(zlib.gunzipSync(received.at(-1).body).toString()).request.systemInstruction.parts[0].text, /OpenCode style/);
  assert.equal(received.at(-1).headers['content-encoding'], 'gzip');
});
