'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const { once } = require('node:events');
const { ConfigStore, validateModel, validateOrchestratorSettings, readOrchestratorConfig } = require('../src/core/config.cjs');
const {
  ROLES, validateModelRoles, resolveExecutorOverride, mergeFetchConfigRoles,
  mergeListExperimentsRoles, createRoutingLogger, DEFAULT_ROLE_LISTS,
} = require('../src/core/orchestrator.cjs');
const { startRouter } = require('../src/core/router.cjs');
const { parseArchive, readEntry } = require('../src/core/asar.cjs');
const { prepare, apply, restore, sha256, RUNTIME_CORE_FILES } = require('../src/core/patcher.cjs');

function mockStorage() {
  const key = crypto.randomBytes(32);
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'test',
    encryptString: value => {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const bytes = Buffer.concat([cipher.update(value), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), bytes]);
    },
    decryptString: bytes => {
      const cipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      cipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString();
    },
  };
}

function tmpDir(t, prefix = 'agava-orch-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function httpServer(t, handler) {
  const app = http.createServer(handler);
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => new Promise(resolve => { app.close(resolve); app.closeAllConnections(); }));
  return `http://127.0.0.1:${app.address().port}`;
}

async function readRaw(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}
function sendJson(res, value, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
}

test('roles configuration is backward-compatible and validates chat, executor, orchestrator and nativeRoles alias', t => {
  assert.deepEqual(ROLES, ['chat', 'executor', 'orchestrator']);
  assert.deepEqual(validateModelRoles(undefined), ['chat']);
  assert.deepEqual(validateModelRoles({}), ['chat']);
  assert.deepEqual(validateModelRoles({ roles: [] }), ['chat']);
  assert.deepEqual(validateModelRoles({ roles: 'executor, orchestrator' }), ['executor', 'orchestrator']);
  assert.deepEqual(validateModelRoles({ nativeRoles: ['executor'] }), ['executor']);
  assert.deepEqual(validateModelRoles({ nativeRoles: ['orchestrator'] }), ['orchestrator']);
  assert.deepEqual(validateModelRoles({ label: 'renamed' }, { roles: ['chat', 'executor'] }), ['chat', 'executor']);
  assert.deepEqual(validateModelRoles({ roles: 'invalid-role' }, undefined, { tolerant: true }), ['chat']);
  assert.throws(() => validateModelRoles({ roles: ['admin'] }), /Invalid model role/);

  const legacy = validateModel({ model: 'kimi-k3.2-flash', label: 'Kimi' }, undefined, 585);
  assert.deepEqual(legacy.roles, ['chat', 'executor', 'orchestrator']);
  assert.equal(legacy.slot, 585);
  assert.equal(legacy.source, 'custom');
  assert.equal(legacy.enabledInSelector, true);
  assert.equal(legacy.allowAsOrchestrator, true);
  assert.equal(legacy.allowAsExecutor, true);
  const execModel = validateModel({ model: 'kimi-k3.2-flash', nativeRoles: ['executor', 'orchestrator'] }, undefined, 585);
  assert.deepEqual(execModel.roles, ['chat', 'executor', 'orchestrator']);
  assert.equal(execModel.allowAsOrchestrator, true);
  assert.equal(execModel.allowAsExecutor, true);
  const roleOnlyOrch = validateModel({ model: 'm', roles: ['orchestrator'] }, undefined, 586);
  assert.deepEqual(roleOnlyOrch.roles, ['chat', 'orchestrator']);
  assert.equal(roleOnlyOrch.allowAsOrchestrator, true);
  assert.equal(roleOnlyOrch.allowAsExecutor, false);
  const explicitFlags = validateModel({ model: 'm2', allowAsOrchestrator: true, allowAsExecutor: false, enabledInSelector: false }, undefined, 587);
  assert.equal(explicitFlags.allowAsOrchestrator, true);
  assert.equal(explicitFlags.allowAsExecutor, false);
  assert.equal(explicitFlags.enabledInSelector, false);
  assert.deepEqual(explicitFlags.roles, ['chat', 'orchestrator']);

  const directory = tmpDir(t, 'agava-orch-cfg-');
  const store = new ConfigStore(mockStorage(), directory);
  const savedProfiles = store.save({
    name: 'CheapVibeCode', baseUrl: 'https://example.invalid/v1', apiKey: 'sk-roles-secret-123', apiMode: 'chat',
    models: [
      { model: 'kimi-k3.2-flash', label: 'Kimi K3.2 Flash', roles: ['chat', 'executor'] },
      { model: 'legacy-model', label: 'Legacy' },
    ],
  });
  assert.deepEqual(savedProfiles[0].models[0].roles, ['chat', 'executor']);
  assert.deepEqual(savedProfiles[0].models[1].roles, ['chat', 'executor', 'orchestrator']);
  assert.ok(store.resolvedModels().find(m => m.label === 'Kimi K3.2 Flash').roles.includes('executor'));

  assert.deepEqual(store.readOrchestrator(), {
    enabled: false, executorSlot: '', executorModelId: '', orchestratorModelId: '', nativeModels: {}, reasoningEffort: '',
    orchestratorEffort: '', executorEffort: '',
    routeLogEnabled: true, stripReasoningContent: true, injectFetchConfigRoles: true, hubPatchEnabled: true, contextWindowLimit: 0, orchestratorContextLimit: 0, executorContextLimit: 0,
  });
  const orch = store.saveOrchestrator({ enabled: true, executorSlot: 'gemini-4-hydrogen, MODEL_PLACEHOLDER_M525', executorModelId: savedProfiles[0].models[0].id, reasoningEffort: 'high' });
  assert.equal(orch.enabled, true);
  assert.equal(orch.executorSlot, 'gemini-4-hydrogen, MODEL_PLACEHOLDER_M525');
  assert.deepEqual(store.readOrchestrator(), orch);
  assert.deepEqual(readOrchestratorConfig(directory), orch);
  assert.throws(() => store.saveOrchestrator({ ...orch, executorSlot: 'bad slot id with spaces!!' }), /Invalid executor slot/);
  assert.throws(() => store.saveOrchestrator({ ...orch, reasoningEffort: 'ultra' }), /reasoning effort/);
  assert.throws(() => store.saveOrchestrator({ ...orch, orchestratorModelId: 'bad\nid' }), /Orchestrator model reference/);
  assert.throws(() => store.saveOrchestrator({ ...orch, nativeModels: { '-bad': { allowAsOrchestrator: true } } }), /native model ID/);
  assert.throws(() => store.saveOrchestrator({ ...orch, nativeModels: { 'gemini-4-neon': { allowAsOrchestrator: 'yes' } } }), /allowAsOrchestrator/);
  const validNative = store.saveOrchestrator({ ...orch, orchestratorModelId: 'gemini-4-neon-high', nativeModels: { 'gemini-4-neon': { allowAsExecutor: false, displayName: 'Neon' } } });
  assert.equal(validNative.orchestratorModelId, 'gemini-4-neon-high');
  assert.deepEqual(validNative.nativeModels['gemini-4-neon'], { allowAsOrchestrator: true, allowAsExecutor: false, displayName: 'Neon' });
  store.saveOrchestrator(orch);

  fs.writeFileSync(path.join(directory, 'config.json'), '{ broken json');
  assert.equal(readOrchestratorConfig(directory).enabled, false);
});

test('resolveExecutorOverride and role flag merging preserve native Google roles and add custom role bases', () => {
  const kimi = { id: 'kimi123', slot: 585, model: 'kimi-k3.2-flash', enabled: true, roles: ['chat', 'executor'] };
  const planner = { id: 'planner1', slot: 586, model: 'planner-x', enabled: true, nativeRoles: ['orchestrator'] };
  const disabledExec = { id: 'offexec', slot: 587, model: 'off-x', enabled: false, roles: ['executor'] };
  const models = [kimi, planner, disabledExec];

  assert.equal(resolveExecutorOverride('gemini-4-hydrogen-high', models, { enabled: true, executorSlot: 'gemini-4-hydrogen' }).match, true);
  assert.equal(resolveExecutorOverride('gemini-4-hydrogen', models, { enabled: true, executorSlot: 'gemini-4-hydrogen' }).match, true);
  assert.equal(resolveExecutorOverride('MODEL_PLACEHOLDER_M525', models, { enabled: true, executorSlot: 'MODEL_PLACEHOLDER_M525' }).match, true);
  assert.equal(resolveExecutorOverride('gemini-4-hydrogen-xhigh', models, { enabled: true, executorSlot: 'gemini-4-hydrogen' }).effort, 'xhigh');
  assert.equal(resolveExecutorOverride('gemini-4-hydrogen-high', models, { enabled: true, executorSlot: 'gemini-4-hydrogen', reasoningEffort: 'low' }).effort, 'low');

  const auto = resolveExecutorOverride('gemini-4-hydrogen-high', models, { enabled: true, executorSlot: 'gemini-4-hydrogen', executorModelId: '' });
  assert.equal(auto.match, true);
  assert.equal(auto.model.id, 'kimi123', 'Auto executor picks enabled model with executor role, skipping disabled ones');

  const neon = resolveExecutorOverride('MODEL_PLACEHOLDER_M532', models, { enabled: true, executorSlot: 'gemini-4-hydrogen' });
  assert.equal(neon.match, false);
  assert.equal(neon.reason, 'slot_not_matched');
  const direct = resolveExecutorOverride('bridge-kimi123', models, { enabled: true, executorSlot: 'gemini-4-hydrogen' });
  assert.equal(direct.match, false);
  assert.equal(direct.reason, 'custom_direct');
  const missing = resolveExecutorOverride('gemini-4-hydrogen-high', models, { enabled: true, executorSlot: 'gemini-4-hydrogen', executorModelId: 'nonexistent' });
  assert.equal(missing.match, false);
  assert.equal(missing.reason, 'target_missing');

  const fetchCfg = {
    experimentConfig: {
      experimentFlags: [{ name: 'orchestrator-model-roles', stringValue: '{"orchestrators":["gemini-4-neon"],"executors":["gemini-4-hydrogen"]}' }, { name: 'other-flag', boolValue: true }],
    },
  };
  mergeFetchConfigRoles(fetchCfg, models);
  const flags = fetchCfg.experimentConfig.experimentFlags;
  const rolesFlag = flags.find(f => f.name === 'orchestrator-model-roles');
  const parsedRoles = JSON.parse(rolesFlag.stringValue);
  assert.deepEqual(parsedRoles.orchestrators, ['gemini-4-neon', 'bridge-planner1']);
  assert.ok(parsedRoles.executors.includes('gemini-4-hydrogen'));
  assert.ok(parsedRoles.executors.includes('bridge-kimi123'));
  assert.ok(!parsedRoles.executors.includes('bridge-offexec'), 'disabled models never enter executor role list');
  assert.ok(flags.some(f => f.name === 'enable-orchestrator-model-selection' && f.boolValue === true));
  assert.ok(flags.some(f => f.name === 'other-flag'));

  // Idempotency: merging twice does not duplicate entries.
  mergeFetchConfigRoles(fetchCfg, models);
  assert.equal(fetchCfg.experimentConfig.experimentFlags.filter(f => f.name === 'orchestrator-model-roles').length, 1);

  const noRoles = mergeFetchConfigRoles({ experimentConfig: { experimentFlags: [] } }, [{ id: 'c1', model: 'm1', roles: ['chat'] }]);
  assert.deepEqual(noRoles, { experimentConfig: { experimentFlags: [] } });

  const listExp = mergeListExperimentsRoles({ flags: [{ name: 'orchestrator-model-roles', stringValue: JSON.stringify({ orchestrators: DEFAULT_ROLE_LISTS.orchestrators, executors: ['gemini-helium'] }) }] }, models);
  const listRoles = JSON.parse(listExp.flags.find(f => f.name === 'orchestrator-model-roles').stringValue);
  assert.ok(listRoles.executors.includes('bridge-kimi123'));
  assert.ok(listRoles.executors.includes('gemini-helium'));
});

test('hybrid routing: Gemini Neon passes through byte-for-byte, Kimi handles executor override, strips Gemini fields, retries reasoning_effort and round-trips tool_calls', async t => {
  const googleBodies = [];
  const google = await httpServer(t, async (req, res) => {
    const raw = await readRaw(req);
    googleBodies.push({ url: req.url, auth: req.headers.authorization, raw: raw.toString('utf8') });
    if (req.url.includes('streamGenerateContent')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"Neon native stream"}]}}]}}\n\n');
      res.end('data: {"response":{"candidates":[{"finishReason":"STOP"}]}}\n\n');
      return;
    }
    sendJson(res, { response: { candidates: [{ content: { role: 'model', parts: [{ text: 'Neon native reply', thoughtSignature: 'google-sig' }] } }] } });
  });

  const providerCalls = [];
  let rejectEffort = true;
  let rejectTemperature = false;
  const provider = await httpServer(t, async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer kimi-secret-key');
    assert.equal(req.headers['x-goog-user-project'], undefined);
    const body = JSON.parse((await readRaw(req)).toString('utf8'));
    providerCalls.push(body);
    if (rejectEffort && body.reasoning_effort !== undefined) {
      sendJson(res, { error: { message: "Unrecognized request argument supplied: reasoning_effort", type: 'invalid_request_error' } }, 400);
      return;
    }
    if (rejectTemperature) {
      sendJson(res, { error: { message: "Unsupported value for temperature: 1", type: 'invalid_request_error' } }, 400);
      return;
    }
    const hasToolResult = (body.messages || []).some(m => m.role === 'tool' && m.tool_call_id !== 'plan_call_1');
    if (!body.tools || !body.tools.length) {
      sendJson(res, { choices: [{ message: { role: 'assistant', content: 'Kimi direct text reply' }, finish_reason: 'stop' }] });
      return;
    }
    if (hasToolResult) {
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Kimi final summary after tool' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
      }
      sendJson(res, { choices: [{ message: { content: 'Kimi final summary after tool' }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 6, total_tokens: 26 } });
      return;
    }
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_exec_1', type: 'function', function: { name: 'read_file', arguments: '{"path":' } }] } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"src/a.js"}' } }] } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
      res.end('data: [DONE]\n\n');
      return;
    }
    sendJson(res, {
      choices: [{ message: { role: 'assistant', content: 'Kimi step reply', tool_calls: [{ id: 'call_exec_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/a.js"}' } }] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });
  });

  const logDir = tmpDir(t, 'agava-orch-logs-');
  const routeLogger = createRoutingLogger({ directory: logDir });
  const kimi = {
    id: 'kimiid01', slot: 585, label: 'Kimi K3.2 Flash', profileName: 'CheapVibeCode',
    model: 'kimi-k3.2-flash', baseUrl: `${provider}/v1`, apiKey: 'kimi-secret-key', apiMode: 'chat',
    contextWindow: 128000, maxOutputTokens: 8192, reasoningEffort: 'high', roles: ['chat', 'executor'],
  };
  let orchState = { enabled: true, executorSlot: 'gemini-4-hydrogen, MODEL_PLACEHOLDER_M525', executorModelId: '', reasoningEffort: '', routeLogEnabled: true, stripReasoningContent: true, injectFetchConfigRoles: true };
  const router = await startRouter({
    loadModels: () => [kimi],
    cloudOrigin: google, genaiOrigin: google,
    orchestratorConfig: () => orchState,
    routeLogger,
    googlePromptConfig: () => ({ enabled: false, capture: false }),
    bypassConfig: { proxyEnabled: false },
  });
  t.after(router.close);

  const headers = { 'content-type': 'application/json', authorization: 'Bearer google-oauth-token', 'x-goog-user-project': 'user-google-project' };

  // 1. Native Neon planner request with thoughtSignature & thinkingConfig -> exact byte-for-byte passthrough.
  const neonBody = JSON.stringify({
    model: 'MODEL_PLACEHOLDER_M532', project: 'user-google-project',
    request: {
      systemInstruction: { parts: [{ text: 'You are Gemini Neon orchestrator' }] },
      contents: [{ role: 'user', parts: [{ text: 'PLANNER_SECRET_PROMPT_MARKER', thoughtSignature: 'sig-user-123' }] }],
      generationConfig: { thinkingConfig: { thinkingLevel: 'HIGH', includeThoughts: true }, maxOutputTokens: 4096 },
    },
  });
  const neonRes = await fetch(`${router.cloudUrl}/v1internal:generateContent`, { method: 'POST', headers, body: neonBody });
  assert.equal(neonRes.status, 200);
  const neonJson = await neonRes.json();
  assert.equal(neonJson.response.candidates[0].content.parts[0].text, 'Neon native reply');
  const nativeCall = googleBodies.find(b => b.raw === neonBody);
  assert.ok(nativeCall, 'Google received the exact byte-for-byte Neon body');
  assert.equal(nativeCall.auth, 'Bearer google-oauth-token');
  assert.equal(providerCalls.length, 0, 'Native Neon never touched custom provider');

  // 2. Executor slot MODEL_PLACEHOLDER_M525 with planner context + thought parts + tool declarations.
  const plannerContext = {
    systemInstruction: { parts: [{ text: 'Execute the orchestrator plan using tools.' }] },
    contents: [
      { role: 'user', parts: [{ text: 'Read src/a.js as planned' }] },
      { role: 'model', parts: [{ thought: true, text: 'PLANNER_PRIVATE_THOUGHT_TEXT', thoughtSignature: 'planner-thought-sig' }, { text: 'Delegating to executor.', thoughtSignature: 'msg-sig-456' }] },
      { role: 'model', parts: [{ functionCall: { id: 'plan_call_1', name: 'read_file', args: { path: 'src/plan.md' } }, thoughtSignature: 'fc-sig-789' }] },
      { role: 'user', parts: [{ functionResponse: { id: 'plan_call_1', name: 'read_file', response: { output: 'plan contents' } } }] },
    ],
    tools: [{ functionDeclarations: [{ name: 'read_file', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }] }],
    generationConfig: { thinkingConfig: { thinkingLevel: 'HIGH', includeThoughts: true } },
  };

  // Non-stream executor call (also triggers reasoning_effort 400 retry).
  const execRes = await fetch(`${router.cloudUrl}/v1internal:generateContent`, {
    method: 'POST', headers, body: JSON.stringify({ model: 'MODEL_PLACEHOLDER_M525', request: plannerContext }),
  });
  assert.equal(execRes.status, 200, await execRes.clone().text());
  const execJson = await execRes.json();
  const parts = execJson.response.candidates[0].content.parts;
  assert.ok(parts.some(p => p.text === 'Kimi step reply'));
  const fc = parts.find(p => p.functionCall);
  assert.ok(fc, 'Executor tool_calls converted to Antigravity functionCall');
  assert.equal(fc.functionCall.name, 'read_file');
  assert.deepEqual(fc.functionCall.args, { path: 'src/a.js' });
  assert.ok(fc.functionCall.id);

  assert.equal(providerCalls.length, 2, 'One HTTP 400 retry without reasoning_effort');
  assert.ok(providerCalls[0].reasoning_effort, 'First attempt carried effort');
  assert.equal(providerCalls[1].reasoning_effort, undefined, 'Retry omitted reasoning_effort');
  const handoff = providerCalls[1];
  const serializedHandoff = JSON.stringify(handoff);
  assert.ok(!serializedHandoff.includes('thoughtSignature'));
  assert.ok(!serializedHandoff.includes('thinkingConfig'));
  assert.ok(!serializedHandoff.includes('PLANNER_PRIVATE_THOUGHT_TEXT'), 'Planner private reasoning stripped on handoff');
  assert.ok(serializedHandoff.includes('Execute the orchestrator plan using tools.'), 'System instructions preserved');
  assert.ok(serializedHandoff.includes('plan contents'), 'Prior tool results from planner preserved');
  assert.equal(handoff.tools[0].function.name, 'read_file');
  const priorCallMsg = handoff.messages.find(m => m.role === 'assistant' && Array.isArray(m.tool_calls));
  assert.equal(priorCallMsg.reasoning_content, undefined);

  // 3. Round-trip: planner returns functionResponse to the executor slot -> final answer streamed back via SSE.
  const followupContext = structuredClone(plannerContext);
  followupContext.contents.push({ role: 'model', parts: parts.filter(p => p.functionCall) });
  followupContext.contents.push({ role: 'user', parts: [{ functionResponse: { id: fc.functionCall.id, name: 'read_file', response: { content: 'console.log(1)' } } }] });
  const streamRes = await fetch(`${router.cloudUrl}/v1internal:streamGenerateContent`, {
    method: 'POST', headers, body: JSON.stringify({ model: 'gemini-4-hydrogen-high', request: followupContext }),
  });
  assert.equal(streamRes.status, 200);
  assert.match(streamRes.headers.get('content-type'), /text\/event-stream/);
  const sseText = await streamRes.text();
  assert.ok(sseText.includes('data: '), 'Stream returned SSE frames');
  assert.ok(sseText.includes('Kimi final summary after tool'), 'Final executor answer delivered over SSE');
  const lastCall = providerCalls[providerCalls.length - 1];
  assert.ok(lastCall.messages.some(m => m.role === 'tool' && m.tool_call_id === fc.functionCall.id), 'functionResponse translated to role:tool matching tool_call_id');

  // 4. Native Neon streaming stays pure Google SSE and never hits provider.
  const neonStream = await fetch(`${router.cloudUrl}/v1internal:streamGenerateContent`, { method: 'POST', headers, body: neonBody.replace('generateContent', 'streamGenerateContent') });
  assert.equal(neonStream.status, 200);
  assert.ok((await neonStream.text()).includes('Neon native stream'));

  // 5. Direct custom model selection routes to custom provider without override slots.
  const beforeDirect = providerCalls.length;
  const directRes = await fetch(`${router.cloudUrl}/v1internal:generateContent`, {
    method: 'POST', headers, body: JSON.stringify({ model: 'bridge-kimiid01', request: { contents: [{ role: 'user', parts: [{ text: 'Direct Kimi chat' }] }] } }),
  });
  assert.equal(directRes.status, 200);
  assert.ok(providerCalls.length > beforeDirect);
  assert.ok(providerCalls[beforeDirect].reasoning_effort, 'Fresh direct request sends configured reasoning_effort on first attempt');
  assert.equal(providerCalls[beforeDirect + 1].reasoning_effort, undefined, 'Fresh attemptModel resets omitReasoningEffort and retries cleanly');
  assert.equal(googleBodies.filter(b => b.raw.includes('Direct Kimi chat')).length, 0);

  // 6b. HTTP 401 is never retried.
  let count401 = 0;
  const provider401Count = await httpServer(t, async (req, res) => {
    count401++;
    await readRaw(req);
    sendJson(res, { error: { message: 'Invalid API key provided' } }, 401);
  });
  const router401b = await startRouter({
    loadModels: () => [{ ...kimi, baseUrl: `${provider401Count}/v1` }],
    cloudOrigin: google, genaiOrigin: google, orchestratorConfig: () => ({ enabled: false }),
    routeLogger, environment: {},
  });
  t.after(router401b.close);
  const res401 = await fetch(`${router401b.cloudUrl}/v1internal:generateContent`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'bridge-kimiid01', request: { contents: [{ role: 'user', parts: [{ text: 'auth check' }] }] } }),
  });
  assert.equal(res401.status, 401);
  assert.equal(count401, 1, 'HTTP 401 never retries');

  // 6c. Missing override target falls back to native Google passthrough instead of breaking execution.
  const missingTargetRes = await fetch(`${router.cloudUrl}/v1internal:generateContent`, {
    method: 'POST', headers, body: neonBody,
  });
  assert.equal(missingTargetRes.status, 200);

  // 6. Non-reasoning HTTP 400 (temperature) is NEVER retried, and 401 is never retried.
  rejectEffort = false;
  rejectTemperature = true;
  const callsBefore400 = providerCalls.length;
  const badTempRes = await fetch(`${router.cloudUrl}/v1internal:generateContent`, {
    method: 'POST', headers, body: JSON.stringify({ model: 'MODEL_PLACEHOLDER_M525', request: { contents: [{ role: 'user', parts: [{ text: 'Trigger temp 400' }] }] } }),
  });
  assert.equal(badTempRes.status, 400);
  assert.equal(providerCalls.length - callsBefore400, 1, 'Temperature 400 must not retry');
  rejectTemperature = false;

  // 7. AICode fetchConfig proxy merges executor role bases into experimentFlags and forwards auth to Google AICode.
  let aicodeSeenAuth = '';
  const aicode = await httpServer(t, async (req, res) => {
    aicodeSeenAuth = req.headers.authorization || '';
    await readRaw(req);
    sendJson(res, {
      experimentConfig: {
        experimentFlags: [{ name: 'orchestrator-model-roles', stringValue: '{"orchestrators":["gemini-4-neon"],"executors":["gemini-4-hydrogen"]}' }],
      },
    });
  });
  const routerWithAicode = await startRouter({
    loadModels: () => [kimi],
    cloudOrigin: google, genaiOrigin: google, aicodeOrigin: aicode,
    orchestratorConfig: () => orchState,
    routeLogger,
    bypassConfig: { proxyEnabled: false },
  });
  t.after(routerWithAicode.close);
  const cfgRes = await fetch(`${routerWithAicode.aicodeUrl}/v1main:fetchConfig`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ls-oauth-secret' }, body: '{"clientInfo":{}}',
  });
  assert.equal(cfgRes.status, 200);
  assert.equal(aicodeSeenAuth, 'Bearer ls-oauth-secret');
  const cfgJson = await cfgRes.json();
  const mergedRoles = JSON.parse(cfgJson.experimentConfig.experimentFlags.find(f => f.name === 'orchestrator-model-roles').stringValue);
  assert.ok(mergedRoles.executors.includes('bridge-kimiid01'));
  assert.ok(mergedRoles.orchestrators.includes('gemini-4-neon'));

  // 8. Routing log exists, records all route kinds and retries, and never leaks keys, auth headers or prompt text.
  const files = fs.readdirSync(logDir).filter(f => f.startsWith('routing-') && f.endsWith('.jsonl'));
  assert.equal(files.length, 1);
  const rawLog = fs.readFileSync(path.join(logDir, files[0]), 'utf8');
  const records = rawLog.trim().split('\n').map(line => JSON.parse(line));
  const kinds = new Set(records.map(r => r.routeKind));
  assert.ok(kinds.has('native_passthrough'), 'Log contains native_passthrough');
  assert.ok(kinds.has('custom_direct'), 'Log contains custom_direct');
  assert.ok(kinds.has('custom_executor_override'), 'Log contains custom_executor_override');
  assert.ok(records.some(r => r.routeKind === 'custom_executor_override' && r.matchedSlot === 'MODEL_PLACEHOLDER_M525'));
  assert.ok(records.some(r => r.reason === 'omit_reasoning_effort'), 'Log records reasoning_effort retry');
  assert.ok(!rawLog.includes('kimi-secret-key'));
  assert.ok(!rawLog.includes('ls-oauth-secret'));
  assert.ok(!rawLog.includes('google-oauth-token'));
  assert.ok(!rawLog.toLowerCase().includes('bearer'));
  assert.ok(!rawLog.includes('PLANNER_SECRET_PROMPT_MARKER'));
  assert.ok(!rawLog.includes('Read src/a.js as planned'));
});

async function patcherFixture(t, version = '2.41.1') {
  const asar = await import('@electron/asar');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-orch-patch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  const install = path.join(root, 'install');
  fs.mkdirSync(path.join(source, 'dist'), { recursive: true });
  fs.mkdirSync(path.join(source, 'native'), { recursive: true });
  fs.mkdirSync(path.join(install, 'resources'), { recursive: true });
  fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({ name: 'antigravity', version }));
  fs.writeFileSync(path.join(source, 'dist/languageServer.js'), 'async function startLanguageServer(port, csrf, options = {}) {\nconst env = { ...process.env, ...loginShellEnv };\n}\n');
  fs.writeFileSync(path.join(source, 'dist/lsDefaults.js'), "exports.LS_CLOUD_CODE_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';\nexports.LS_API_SERVER_URL = 'https://generativelanguage.googleapis.com';\n");
  fs.writeFileSync(path.join(source, 'native/binary.node'), 'unpacked fixture');
  const archive = path.join(install, 'resources/app.asar');
  await asar.createPackageWithOptions(source, archive, { unpack: '**/*.node' });
  return { asar, root, install, archive };
}

test('patcher stages orchestrator.cjs, creates durable app.asar.bak and cleanly restores via receipts, .bak fallback and rollback alias', async t => {
  const f = await patcherFixture(t);
  const originalSha = sha256(f.archive);
  assert.ok(RUNTIME_CORE_FILES.includes('orchestrator.cjs'));

  const plan = prepare(f.install, { stageRoot: path.join(f.root, 'stage') });
  const staged = parseArchive(path.join(plan.directory, 'app.asar'));
  assert.ok(readEntry(staged, 'dist/openai-bridge/core/orchestrator.cjs').length > 0, 'orchestrator.cjs packed inside app.asar');

  const receipt = apply(plan.directory, { runningCheck: () => false, cleanupTemps: false });
  assert.notEqual(sha256(f.archive), originalSha);
  assert.equal(sha256(`${f.archive}.bak`), originalSha, 'Sibling app.asar.bak matches clean original');
  const bakMeta = JSON.parse(fs.readFileSync(`${f.archive}.bak.json`, 'utf8'));
  assert.equal(bakMeta.sourceSha256, originalSha);
  assert.equal(bakMeta.installedSha256, receipt.installedSha256);

  // Re-patch over the already patched installation keeps original .bak intact.
  const plan2 = prepare(f.install, { stageRoot: path.join(f.root, 'stage2') });
  apply(plan2.directory, { runningCheck: () => false, cleanupTemps: false });
  assert.equal(sha256(`${f.archive}.bak`), originalSha, 'Re-patch never overwrites original app.asar.bak');

  // Standard rollback alias restores clean archive from backup chain.
  assert.equal(require('../src/core/patcher.cjs').rollback, restore);
  const restored1 = require('../src/core/patcher.cjs').rollback(f.install, { runningCheck: () => false, cleanupTemps: false });
  assert.equal(restored1.restored, true);
  assert.equal(sha256(f.archive), originalSha);

  // Fallback: re-apply, delete all backup receipt dirs in resources and mirror BACKUPS_DIR, restore from .bak.
  const plan3 = prepare(f.install, { stageRoot: path.join(f.root, 'stage3') });
  apply(plan3.directory, { runningCheck: () => false, cleanupTemps: false });
  const resDir = path.join(f.install, 'resources');
  for (const name of fs.readdirSync(resDir)) {
    if (name.startsWith('openai-bridge-backup-')) fs.rmSync(path.join(resDir, name), { recursive: true, force: true });
  }
  const { BACKUPS_DIR } = require('../src/core/config.cjs');
  if (fs.existsSync(BACKUPS_DIR)) {
    for (const name of fs.readdirSync(BACKUPS_DIR)) {
      fs.rmSync(path.join(BACKUPS_DIR, name), { recursive: true, force: true });
    }
  }
  const restored2 = restore(f.install, { runningCheck: () => false, cleanupTemps: false });
  assert.equal(restored2.backupId, 'app.asar.bak');
  assert.equal(sha256(f.archive), originalSha);

  // Refuses to overwrite an archive modified outside AGAVA even if .bak exists.
  const plan4 = prepare(f.install, { stageRoot: path.join(f.root, 'stage4') });
  apply(plan4.directory, { runningCheck: () => false, cleanupTemps: false });
  fs.appendFileSync(f.archive, Buffer.from('external-modification'));
  assert.throws(() => restore(f.install, { runningCheck: () => false, cleanupTemps: false }), /No matching backup/);
});
