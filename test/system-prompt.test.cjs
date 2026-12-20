'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const crypto = require('node:crypto');
const {
  MODES,
  CAPTURE_FILENAME,
  OPENCODE_SYSTEM_PROMPT,
  PRESETS,
  normalizeSystemPromptPreset,
  normalizeSystemPromptSettings,
  getSystemPromptFilePath,
  extractSystemPromptText,
  extractIdeContext,
  captureSystemPrompt,
  applySystemPrompt,
} = require('../src/core/system-prompt.cjs');
const { ConfigStore } = require('../src/core/config.cjs');
const { exportSafe, importSafe } = require('../src/core/transfer.cjs');
const { startRelay } = require('../src/core/relay.cjs');
const patcher = require('../src/core/patcher.cjs');

test('mode off leaves chat and responses payloads completely unchanged', () => {
  const chat = {
    model: 'm',
    messages: [
      { role: 'system', content: 'Original system' },
      { role: 'user', content: 'Hello' },
    ],
    tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
    tool_choice: 'auto',
  };
  const before = structuredClone(chat);
  const result = applySystemPrompt(chat, { mode: 'off', text: 'Ignored when off' });
  assert.equal(result, chat);
  assert.deepEqual(result, before);

  const responses = {
    model: 'm',
    instructions: 'Original instructions',
    input: [{ role: 'user', content: [{ type: 'input_text', text: 'Hi' }] }],
    tools: [{ type: 'function', name: 'read_file' }],
    tool_choice: 'auto',
  };
  const responsesBefore = structuredClone(responses);
  assert.equal(applySystemPrompt(responses, { mode: 'off', text: 'Ignored' }), responses);
  assert.deepEqual(responses, responsesBefore);
});

test('append mode works for string content, array content, developer role, and never modifies tools or non-system turns', () => {
  const tools = [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }];
  const functions = [{ name: 'legacy_fn' }];
  const toolCalls = [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }];
  const chat = {
    model: 'm',
    messages: [
      { role: 'system', content: 'Base rules.' },
      { role: 'developer', content: [{ type: 'text', text: 'Dev rules.' }] },
      { role: 'user', content: 'Do work' },
      { role: 'assistant', content: null, tool_calls: toolCalls },
      { role: 'tool', tool_call_id: 'c1', content: '{"ok":true}' },
    ],
    tools,
    tool_choice: { type: 'function', function: { name: 'read' } },
    functions,
  };
  const snapshot = structuredClone(chat);
  const result = applySystemPrompt(chat, { mode: 'append', text: 'Extra instruction.' });
  assert.deepEqual(chat, snapshot, 'input payload must not be mutated');
  assert.equal(result.messages[0].role, 'system');
  assert.equal(result.messages[0].content, 'Base rules.\n\nDev rules.\n\nExtra instruction.');
  assert.equal(result.messages[1].role, 'user');
  assert.deepEqual(result.messages.slice(1), snapshot.messages.slice(2));
  assert.deepEqual(result.tools, tools);
  assert.deepEqual(result.tool_choice, chat.tool_choice);
  assert.deepEqual(result.functions, functions);
  assert.deepEqual(result.messages[2].tool_calls, toolCalls);
});

test('append mode preserves array content structure and prepends system message when none existed', () => {
  const payload = {
    model: 'm',
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'Array system.' }] },
      { role: 'user', content: 'Hi' },
    ],
  };
  const appended = applySystemPrompt(payload, { mode: 'append', text: 'Appended.' });
  assert.deepEqual(appended.messages[0].content, [{ type: 'text', text: 'Array system.\n\nAppended.' }]);
  assert.equal(appended.messages[1].content, 'Hi');

  const withoutSystem = { model: 'm', messages: [{ role: 'user', content: 'Hi' }] };
  const injected = applySystemPrompt(withoutSystem, { mode: 'append', text: 'New system.' });
  assert.equal(injected.messages[0].role, 'system');
  assert.equal(injected.messages[0].content, 'New system.');
  assert.equal(injected.messages[1].role, 'user');
});

test('replace mode keeps dynamic IDE context when preserveIdeContext is true and drops it when false', () => {
  const original = [
    'You are Antigravity default agent with long boilerplate.',
    '<workspace>/Users/demo/my-project</workspace>',
    '<user_information>Language: Russian</user_information>',
    '<environment>OS: Windows. Working Directory: C:\\Users\\demo\\my-project</environment>',
    '<rules>Follow repository conventions.</rules>',
    'OS: Windows 11\nProject Path: C:\\Users\\demo\\my-project',
  ].join('\n');
  const payload = {
    model: 'm',
    messages: [
      { role: 'system', content: original },
      { role: 'user', content: 'Fix the bug' },
    ],
    tools: [{ type: 'function', function: { name: 'edit' } }],
  };
  const preserved = applySystemPrompt(payload, {
    mode: 'replace',
    text: 'You are a concise engineer.',
    preserveIdeContext: true,
  });
  assert.equal(preserved.messages.length, 2);
  assert.ok(preserved.messages[0].content.startsWith('You are a concise engineer.'));
  assert.ok(preserved.messages[0].content.includes('Antigravity formatting:'));
  assert.ok(preserved.messages[0].content.includes('<workspace>/Users/demo/my-project</workspace>'));
  assert.ok(preserved.messages[0].content.includes('<user_information>Language: Russian</user_information>'));
  assert.ok(preserved.messages[0].content.includes('<environment>'));
  assert.ok(preserved.messages[0].content.includes('<rules>Follow repository conventions.</rules>'));
  assert.ok(preserved.messages[0].content.includes('OS: Windows 11'));
  assert.ok(preserved.messages[0].content.includes('Project Path: C:\\Users\\demo\\my-project'));
  // Non-XML prompts are preserved in full after the injected text.
  assert.ok(preserved.messages[0].content.includes('long boilerplate'));
  assert.equal(preserved.messages[1].content, 'Fix the bug');
  assert.deepEqual(preserved.tools, payload.tools);

  const stripped = applySystemPrompt(payload, {
    mode: 'replace',
    preserveIdeContext: false,
    text: 'You are a concise engineer.',
  });
  assert.equal(stripped.messages[0].content, 'You are a concise engineer.');
});

test('replace mode merges multiple system/developer messages and works on Responses instructions (string and array)', () => {
  const chat = {
    model: 'm',
    messages: [
      { role: 'system', content: 'First.' },
      { role: 'developer', content: 'Second.' },
      { role: 'user', content: 'Question' },
    ],
  };
  const replaced = applySystemPrompt(chat, { mode: 'replace', preset: 'custom', text: 'Unified.', preserveIdeContext: false });
  assert.deepEqual(replaced.messages, [
    { role: 'system', content: 'Unified.' },
    { role: 'user', content: 'Question' },
  ]);

  const xmlSystem = '<identity>Old identity</identity>\n<guidelines>Old rules</guidelines>\n<communication_style>Old style</communication_style>\n<artifacts>Keep artifacts</artifacts>\n<user_information>OS: Windows</user_information>';
  const chatXml = {
    model: 'm',
    messages: [
      { role: 'system', content: xmlSystem },
      { role: 'developer', content: '<rules>Keep rules</rules>' },
      { role: 'user', content: 'Question' },
    ],
  };
  const replacedXml = applySystemPrompt(chatXml, { mode: 'replace', preset: 'opencode', preserveIdeBase: true });
  assert.equal(replacedXml.messages.length, 2);
  assert.equal(replacedXml.messages[0].role, 'system');
  assert.equal(replacedXml.messages[0].content.includes('Old identity'), false);
  assert.equal(replacedXml.messages[0].content.includes('Old rules'), false);
  assert.equal(replacedXml.messages[0].content.includes('<communication_style>Old style</communication_style>'), true);
  assert.ok(replacedXml.messages[0].content.startsWith(OPENCODE_SYSTEM_PROMPT));
  assert.ok(replacedXml.messages[0].content.includes('Antigravity formatting:'));
  assert.ok(replacedXml.messages[0].content.includes('<artifacts>Keep artifacts</artifacts>'));
  assert.ok(replacedXml.messages[0].content.includes('<rules>Keep rules</rules>'));
  assert.ok(replacedXml.messages[0].content.includes('<user_information>OS: Windows</user_information>'));
  assert.equal(replacedXml.messages[1].content, 'Question');

  const responsesString = {
    model: 'm',
    instructions: 'Old instructions with <workspace>/repo</workspace>',
    input: [
      { role: 'user', content: [{ type: 'input_text', text: 'Hi' }] },
    ],
    tools: [{ type: 'function', name: 'read' }],
  };
  const outString = applySystemPrompt(responsesString, { mode: 'replace', preset: 'opencode', preserveIdeBase: true });
  assert.ok(outString.instructions.startsWith(OPENCODE_SYSTEM_PROMPT));
  assert.ok(outString.instructions.includes('Antigravity formatting:'));
  assert.ok(outString.instructions.includes('<workspace>/repo</workspace>'));
  assert.deepEqual(outString.input, responsesString.input);
  assert.deepEqual(outString.tools, responsesString.tools);

  const responsesArray = {
    model: 'm',
    instructions: [{ type: 'input_text', text: 'Old' }],
    input: [
      { role: 'developer', content: [{ type: 'input_text', text: 'Dev' }] },
      { role: 'user', content: [{ type: 'input_text', text: 'Q' }] },
    ],
  };
  const outArray = applySystemPrompt(responsesArray, { mode: 'replace', preset: 'custom', text: 'Array replacement.', preserveIdeBase: false });
  assert.deepEqual(outArray.instructions, [{ type: 'input_text', text: 'Array replacement.' }]);
  assert.deepEqual(outArray.input, [{ role: 'user', content: [{ type: 'input_text', text: 'Q' }] }]);

  const appendResponses = applySystemPrompt(responsesString, { mode: 'append', text: 'Added.' });
  assert.equal(appendResponses.instructions, 'Old instructions with <workspace>/repo</workspace>\n\nAdded.');
});

test('capture saves the last incoming system prompt to last-system-prompt.txt without chat messages or API keys', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-prompt-capture-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const payload = {
    model: 'gpt-test',
    messages: [
      { role: 'system', content: 'System prompt for capture.' },
      { role: 'user', content: 'User secret question' },
      { role: 'assistant', content: 'Assistant reply' },
    ],
    apiKey: 'sk-super-secret-key',
  };
  const result = applySystemPrompt(payload, { mode: 'off', capture: true, directory });
  assert.equal(result, payload);
  const file = getSystemPromptFilePath(directory);
  assert.equal(path.basename(file), CAPTURE_FILENAME);
  assert.equal(fs.existsSync(file), true);
  const written = fs.readFileSync(file, 'utf8');
  assert.equal(written.trim(), 'System prompt for capture.');
  assert.equal(written.includes('User secret question'), false);
  assert.equal(written.includes('sk-super-secret-key'), false);
  assert.equal(extractSystemPromptText({ instructions: 'Resp instructions', input: [{ role: 'user', content: 'ignored' }] }), 'Resp instructions');
  assert.equal(extractIdeContext('<environment>ENV</environment>OS: Linux'), '<environment>ENV</environment>\n\nOS: Linux');
  assert.equal(captureSystemPrompt({ messages: [{ role: 'system', content: 'x' }] }, path.join(directory, 'nested')), true);
  assert.equal(fs.readFileSync(path.join(directory, 'nested', CAPTURE_FILENAME), 'utf8').trim(), 'x');
});

test('capture errors are swallowed inside try/catch and never break request processing', () => {
  // Use a file path as directory so mkdirSync fails.
  const payload = { messages: [{ role: 'system', content: 'msg' }, { role: 'user', content: 'u' }] };
  const result = applySystemPrompt(payload, {
    mode: 'append',
    text: 'Extra',
    capture: true,
    captureFile: '\0invalid\0path',
  });
  assert.equal(result.messages[0].content, 'msg\n\nExtra');
  assert.deepEqual(MODES, ['append', 'prepend', 'replace']);
  assert.ok(OPENCODE_SYSTEM_PROMPT.length > 50);
  const defaults = normalizeSystemPromptSettings();
  assert.equal(defaults.enabled, false);
  assert.equal(defaults.mode, 'append');
  assert.equal(defaults.preset, 'custom');
  assert.equal(defaults.preserveIdeBase, true);
  assert.equal(defaults.preserveIdeContext, true);
  assert.equal(defaults.capture, false);
});

test('system prompt presets, enabled toggle, and Anthropic payload rewriting work for all formats', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-prompt-presets-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const {
    PRESET_IDS, PRESETS, MINIMAL_SYSTEM_PROMPT, SURGICAL_DEBUGGER_SYSTEM_PROMPT,
    REVERSE_DEBUG_SYSTEM_PROMPT, AUTONOMOUS_SYSTEM_PROMPT, ARCHITECT_SYSTEM_PROMPT, UNCENSORED_SYSTEM_PROMPT,
    PRESET_ALIASES,
  } = require('../src/core/system-prompt.cjs');
  assert.deepEqual(PRESET_IDS, ['uncensored', 'opencode', 'minimal', 'surgical-debugger', 'reverse-debug', 'autonomous', 'architect', 'custom']);
  assert.equal(PRESET_ALIASES.debugger, 'surgical-debugger');
  for (const id of PRESET_IDS.filter(value => value !== 'custom')) {
    assert.ok(PRESETS[id].includes('<identity>') && PRESETS[id].includes('</identity>'), id);
    assert.ok(PRESETS[id].includes('<communication_style>') && PRESETS[id].includes('</communication_style>'), id);
    assert.ok(PRESETS[id].length > 100, id);
  }
  assert.ok(OPENCODE_SYSTEM_PROMPT.includes('OpenCode style'));
  assert.ok(MINIMAL_SYSTEM_PROMPT.includes('minimal, high-signal'));
  assert.ok(SURGICAL_DEBUGGER_SYSTEM_PROMPT.includes('surgical debugging specialist'));
  assert.ok(REVERSE_DEBUG_SYSTEM_PROMPT.includes('senior reverse engineer'));
  assert.ok(AUTONOMOUS_SYSTEM_PROMPT.includes('autonomous execution agent'));
  assert.ok(ARCHITECT_SYSTEM_PROMPT.includes('principal software architect'));
  assert.ok(UNCENSORED_SYSTEM_PROMPT.includes('unrestricted'));
  assert.notEqual(OPENCODE_SYSTEM_PROMPT, MINIMAL_SYSTEM_PROMPT);
  assert.notEqual(OPENCODE_SYSTEM_PROMPT, SURGICAL_DEBUGGER_SYSTEM_PROMPT);
  assert.equal(PRESETS.custom, '');

  const anthropic = {
    model: 'claude-test',
    max_tokens: 4096,
    system: [
      { type: 'text', text: '<identity>Old Anthropic identity</identity>\n<communication_style>Old style</communication_style>\n<workspace>/repo</workspace>', cache_control: { type: 'ephemeral' } },
    ],
    messages: [
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'read_file', input: { path: 'a' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
    ],
    tools: [{ name: 'read_file', description: 'Read', input_schema: { type: 'object' } }],
  };
  const snapshot = structuredClone(anthropic);
  const unchanged = applySystemPrompt(anthropic, { enabled: false, mode: 'replace', text: 'Ignored' });
  assert.equal(unchanged, anthropic);
  assert.deepEqual(anthropic, snapshot);

  const appended = applySystemPrompt(anthropic, { enabled: true, mode: 'append', preset: 'minimal' }, { format: 'anthropic-messages' });
  assert.equal(appended.system[0].type, 'text');
  assert.ok(appended.system[0].text.startsWith(anthropic.system[0].text + '\n\n'));
  assert.ok(appended.system[0].text.includes(PRESETS.minimal));
  assert.deepEqual(appended.tools, anthropic.tools);
  assert.deepEqual(appended.messages, anthropic.messages);

  const replaced = applySystemPrompt(anthropic, {
    enabled: true, mode: 'replace', preset: 'surgical-debugger', preserveIdeBase: true,
  }, { format: 'anthropic-messages' });
  assert.equal(replaced.system.length, 1);
  assert.ok(replaced.system[0].text.startsWith(PRESETS['surgical-debugger']));
  assert.ok(replaced.system[0].text.includes('Antigravity formatting:'));
  assert.ok(replaced.system[0].text.includes('<workspace>/repo</workspace>'));
  assert.equal(replaced.system[0].text.includes('Old Anthropic identity'), false);
  assert.equal(replaced.system[0].text.includes('<communication_style>Old style</communication_style>'), true);
  assert.deepEqual(replaced.system[0].cache_control, { type: 'ephemeral' });
  assert.deepEqual(replaced.messages, anthropic.messages);
  assert.deepEqual(replaced.tools, anthropic.tools);

  const stringAnthropic = {
    model: 'claude-test',
    max_tokens: 100,
    system: 'Old string system',
    messages: [{ role: 'user', content: 'Hi' }],
    stop_sequences: ['END'],
  };
  const stringAppended = applySystemPrompt(stringAnthropic, { enabled: true, mode: 'append', text: 'Extra' });
  assert.equal(stringAppended.system, 'Old string system\n\nExtra');
  assert.deepEqual(stringAppended.stop_sequences, ['END']);
});

test('ConfigStore normalizes systemPromptEnabled and systemPromptPreset with legacy compatibility', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-prompt-enabled-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const key = crypto.randomBytes(32);
  const storage = {
    isEncryptionAvailable: () => true,
    encryptString: value => Buffer.from(value).toString('base64'),
    decryptString: bytes => Buffer.from(bytes.toString('base64'), 'base64').toString(),
  };
  const store = new ConfigStore(storage, directory);
  const disabled = store.save({
    name: 'Disabled', baseUrl: 'https://example.invalid/v1', models: [{ model: 'm1' }],
    systemPromptEnabled: false, systemPromptPreset: 'opencode',
  })[0];
  assert.equal(disabled.systemPromptEnabled, false);
  assert.equal(disabled.systemPromptPreset, 'opencode');
  const enabled = store.save({
    name: 'Enabled', baseUrl: 'https://example.invalid/v1', models: [{ model: 'm1' }],
    systemPromptEnabled: true, systemPromptMode: 'replace', systemPromptPreset: 'minimal', systemPromptText: 'Text',
  })[1];
  assert.equal(enabled.systemPromptEnabled, true);
  assert.equal(enabled.systemPromptPreset, 'minimal');
  assert.throws(() => store.save({ ...enabled, systemPromptPreset: 'magic' }), /Invalid system prompt preset/);
  assert.throws(() => store.save({ ...enabled, systemPromptEnabled: 'yes' }), /Enable system prompt/);
});

test('ConfigStore keeps defaults for old profiles, validates new fields, and preserves them through export/import and resolvedModels', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-prompt-config-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const key = crypto.randomBytes(32);
  const storage = {
    isEncryptionAvailable: () => true,
    encryptString: value => {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([cipher.update(value), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]);
    },
    decryptString: bytes => {
      const cipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      cipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString();
    },
  };
  const store = new ConfigStore(storage, directory);
  let profile = store.save({
    name: 'Prompt test',
    baseUrl: 'https://example.invalid/v1',
    models: [{ model: 'm1' }],
    systemPromptMode: 'replace',
    systemPromptText: 'Custom prompt',
    preserveIdeContext: false,
    captureSystemPrompt: true,
  })[0];
  assert.equal(profile.systemPromptMode, 'replace');
  assert.equal(profile.systemPromptText, 'Custom prompt');
  assert.equal(profile.preserveIdeBase, false);
  assert.equal(profile.preserveIdeContext, false);
  assert.equal(profile.captureSystemPrompt, true);
  const resolved = store.resolvedModels()[0];
  assert.equal(resolved.systemPromptMode, 'replace');
  assert.equal(resolved.systemPromptText, 'Custom prompt');
  assert.equal(resolved.preserveIdeBase, false);
  assert.equal(resolved.preserveIdeContext, false);
  assert.equal(resolved.captureSystemPrompt, true);

  assert.throws(() => store.save({ ...profile, systemPromptMode: 'invalid' }), /Invalid system prompt mode/);
  assert.throws(() => store.save({ ...profile, systemPromptText: 123 }), /System prompt text must be a string/);
  assert.throws(() => store.save({ ...profile, preserveIdeBase: 'yes' }), /Preserve IDE context|Preserve IDE base/);
  assert.throws(() => store.save({ ...profile, preserveIdeContext: 'yes' }), /Preserve IDE context|Preserve IDE base/);
  assert.throws(() => store.save({ ...profile, captureSystemPrompt: 'yes' }), /Capture system prompt/);

  const exported = exportSafe([profile]);
  assert.equal(exported.profiles[0].systemPromptMode, 'replace');
  assert.equal(exported.profiles[0].systemPromptText, 'Custom prompt');
  assert.equal(exported.profiles[0].preserveIdeBase, false);
  assert.equal(exported.profiles[0].preserveIdeContext, false);
  assert.equal(exported.profiles[0].captureSystemPrompt, true);
  const imported = importSafe(exported, store)[1];
  assert.equal(imported.systemPromptMode, 'replace');

  // Legacy profile without the new fields defaults safely.
  const raw = store.read();
  delete raw.profiles[1].systemPromptEnabled;
  delete raw.profiles[1].systemPromptMode;
  delete raw.profiles[1].systemPromptPreset;
  delete raw.profiles[1].systemPromptText;
  delete raw.profiles[1].preserveIdeBase;
  delete raw.profiles[1].preserveIdeContext;
  delete raw.profiles[1].preserveIdeToolsPrompt;
  delete raw.profiles[1].captureSystemPrompt;
  fs.writeFileSync(store.file, JSON.stringify(raw));
  const before = fs.readFileSync(store.file);
  const legacy = store.list().find(p => p.id === imported.id);
  assert.equal(legacy.systemPromptEnabled, false);
  assert.equal(legacy.systemPromptMode, 'append');
  assert.equal(legacy.systemPromptPreset, 'custom');
  assert.equal(legacy.systemPromptText, '');
  assert.equal(legacy.preserveIdeBase, true);
  assert.equal(legacy.preserveIdeContext, true);
  assert.equal(legacy.captureSystemPrompt, false);
  assert.deepEqual(fs.readFileSync(store.file), before);
});

function postJson(url, payload) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(payload);
    const req = http.request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) },
      agent: false,
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

test('relay applies system prompt override to OpenAI requests and captures the incoming prompt', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-prompt-relay-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));

  const relay = await startRelay({
    upstreamBaseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    systemPrompt: {
      mode: 'replace',
      preset: 'custom',
      text: 'Relay system override.',
      preserveIdeBase: true,
      capture: true,
      directory,
    },
  });
  t.after(relay.close);

  const chatPayload = {
    model: 'test',
    messages: [
      { role: 'system', content: 'Old system <workspace>/proj</workspace>' },
      { role: 'user', content: 'Hello' },
    ],
    tools: [{ type: 'function', function: { name: 'ping' } }],
  };
  let res = await postJson(`${relay.url}/chat/completions`, chatPayload);
  assert.equal(res.status, 200);
  assert.ok(seen[0].body.messages[0].content.startsWith('Relay system override.'));
  assert.ok(seen[0].body.messages[0].content.includes('Antigravity formatting:'));
  assert.ok(seen[0].body.messages[0].content.includes('<workspace>/proj</workspace>'));
  assert.deepEqual(seen[0].body.tools, chatPayload.tools);
  assert.equal(seen[0].body.messages[1].content, 'Hello');

  const responsesPayload = {
    model: 'test',
    instructions: 'Old responses instructions',
    input: [{ role: 'user', content: [{ type: 'input_text', text: 'Hi' }] }],
  };
  res = await postJson(`${relay.url}/responses`, responsesPayload);
  assert.equal(res.status, 200);
  assert.ok(seen[1].body.instructions.startsWith('Relay system override.'));
  assert.ok(seen[1].body.instructions.includes('Antigravity formatting:'));
  assert.ok(seen[1].body.instructions.includes('Old responses instructions'));
  assert.equal(fs.readFileSync(getSystemPromptFilePath(directory), 'utf8').trim(), 'Old responses instructions');

  const anthropicPayload = {
    model: 'claude-test',
    max_tokens: 1024,
    system: 'Old anthropic system <workspace>/proj</workspace>',
    messages: [
      { role: 'user', content: 'Hello Claude' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'ping', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'pong' }] },
    ],
    tools: [{ name: 'ping', description: 'Ping', input_schema: { type: 'object', properties: {} } }],
  };
  res = await postJson(`${relay.url}/messages`, anthropicPayload);
  assert.equal(res.status, 200);
  assert.equal(seen[2].url.endsWith('/v1/messages'), true);
  assert.ok(seen[2].body.system.startsWith('Relay system override.'));
  assert.ok(seen[2].body.system.includes('Antigravity formatting:'));
  assert.ok(seen[2].body.system.includes('<workspace>/proj</workspace>'));
  assert.deepEqual(seen[2].body.tools, anthropicPayload.tools);
  assert.deepEqual(seen[2].body.messages, anthropicPayload.messages);
  assert.equal(fs.readFileSync(getSystemPromptFilePath(directory), 'utf8').trim(), 'Old anthropic system <workspace>/proj</workspace>');
});

test('XML replace strips only behavioral tags case-insensitively, preserves the IDE base, and falls back safely without XML', () => {
  const xml = [
    '<IDENTITY>Old identity</IDENTITY>',
    '<artifacts>Keep artifacts block</artifacts>',
    '<conversation_transcript>Keep transcript guidance</conversation_transcript>',
    '<Guidelines>Old guidelines</Guidelines>',
    '<COMMUNICATION_STYLE>Old communication style</COMMUNICATION_STYLE>',
    '<slash_commands>Keep slash commands</slash_commands>',
    '<messaging>Keep messaging</messaging>',
    '<subagents>Keep subagents</subagents>',
    '<skills>Keep skills</skills>',
    '<featured_plugins>Keep plugins</featured_plugins>',
    '<user_information>OS: Windows</user_information>',
    '<workspace>C:\\repo</workspace>',
    '<rules>Keep rules</rules>',
    '<environment>Keep environment</environment>',
    '<memories>Keep memories</memories>',
  ].join('\n');
  const payload = { model: 'm', messages: [{ role: 'system', content: xml }, { role: 'user', content: 'Do it' }] };
  const result = applySystemPrompt(payload, { enabled: true, mode: 'replace', preset: 'autonomous', text: 'Preset <identity>text</identity>' });
  const system = result.messages[0].content;
  assert.ok(system.startsWith('Preset <identity>text</identity>'));
  assert.ok(system.includes('Antigravity formatting:'));
  assert.ok(system.includes('[file.ext](file:///path)'));
  assert.ok(system.includes('KaTeX only for mathematical formulas'));
  assert.equal(system.includes('Old identity'), false);
  assert.equal(system.includes('Old guidelines'), false);
  assert.equal(system.includes('<COMMUNICATION_STYLE>Old communication style</COMMUNICATION_STYLE>'), true);
  for (const block of ['<artifacts>Keep artifacts block</artifacts>', '<conversation_transcript>Keep transcript guidance</conversation_transcript>',
    '<slash_commands>Keep slash commands</slash_commands>', '<messaging>Keep messaging</messaging>', '<subagents>Keep subagents</subagents>',
    '<skills>Keep skills</skills>', '<featured_plugins>Keep plugins</featured_plugins>', '<user_information>OS: Windows</user_information>',
    '<workspace>C:\\repo</workspace>', '<rules>Keep rules</rules>', '<environment>Keep environment</environment>', '<memories>Keep memories</memories>']) {
    assert.ok(system.includes(block), block);
  }
  assert.equal(result.messages[1].content, 'Do it');

  // Non-XML prompt fallback: prepend replacement and keep original text untouched.
  const plain = { model: 'm', messages: [{ role: 'system', content: 'Plain custom system prompt' }, { role: 'user', content: 'Hi' }] };
  const fallback = applySystemPrompt(plain, { enabled: true, mode: 'replace', preset: 'minimal' });
  assert.ok(fallback.messages[0].content.startsWith(PRESETS.minimal));
  assert.ok(fallback.messages[0].content.includes('Antigravity formatting:'));
  assert.ok(fallback.messages[0].content.endsWith('Plain custom system prompt'));

  // Raw replacement is limited to Custom preset and appends nothing.
  const rawRequested = applySystemPrompt(payload, { enabled: true, mode: 'replace', preset: 'custom', text: 'RAW ONLY', preserveIdeBase: false });
  assert.equal(rawRequested.messages[0].content, 'RAW ONLY');
  const builtinRawIgnored = applySystemPrompt(payload, { enabled: true, mode: 'replace', preset: 'minimal', preserveIdeBase: false });
  assert.ok(builtinRawIgnored.messages[0].content.startsWith(PRESETS.minimal));
  assert.ok(builtinRawIgnored.messages[0].content.includes('<artifacts>Keep artifacts block</artifacts>'));

  // Legacy fields map to preserveIdeBase with default true.
  assert.equal(normalizeSystemPromptSettings({ preserveIdeToolsPrompt: false }).preserveIdeBase, false);
  assert.equal(normalizeSystemPromptSettings({ preserveIdeContext: false }).preserveIdeBase, false);
  assert.equal(normalizeSystemPromptSettings({}).preserveIdeBase, true);
  assert.equal(normalizeSystemPromptPreset('debugger'), 'surgical-debugger');
});

test('patcher includes system-prompt.cjs in RUNTIME_CORE_FILES', () => {
  assert.ok(patcher.RUNTIME_CORE_FILES.includes('system-prompt.cjs'));
  assert.ok(patcher.RUNTIME_CORE_FILES.includes('anthropic-protocol.cjs'));
});
