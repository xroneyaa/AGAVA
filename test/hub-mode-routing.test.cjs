'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { startRouter, resetHubMode, clearRouteTelemetry, getRouteTelemetrySnapshot } = require('../src/core/router.cjs');
const { validateOrchestratorSettings } = require('../src/core/orchestrator.cjs');

const HUB_TOKEN = 'f1e2d3c4b5a697887766554433221100f1e2d3c4b5a697887766554433221100';

async function httpServer(t, handler) {
  const app = http.createServer(handler);
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => new Promise(resolve => { app.close(resolve); app.closeAllConnections(); }));
  return { origin: `http://127.0.0.1:${app.address().port}`, port: app.address().port, server: app };
}

async function readRaw(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function sendJson(res, obj, status = 200) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(body.length) });
  res.end(body);
}

function rawHttp(port, { method = 'GET', path: reqPath = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers,
      setHost: headers.host === undefined,
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = JSON.parse(text); } catch { /* ignore */ }
        resolve({ status: res.statusCode, text, json: parsed });
      });
    });
    req.on('error', reject);
    if (body !== null && body !== undefined) req.write(body);
    req.end();
  });
}

test('hubMode orchestrator vs direct drives role routing, stripReasoningContent policy, telemetry and strict Origin guards', async t => {
  t.after(() => { resetHubMode(); clearRouteTelemetry(); });
  resetHubMode();
  clearRouteTelemetry();

  const googleBodies = [];
  const googleCatalog = {
    models: {
      'gemini-4-neon-high': { displayName: 'Gemini 4 Neon (High)', modelId: 'gemini-4-neon-high', model: 'MODEL_PLACEHOLDER_M532' },
      'gemini-pro-orchestrator-neon': { displayName: 'Orchestrator (Neon)', modelId: 'gemini-pro-orchestrator-neon', model: 'MODEL_PLACEHOLDER_M537' },
    },
    agentModelSorts: [{ groups: [{ modelIds: ['gemini-4-neon-high', 'gemini-pro-orchestrator-neon'] }] }],
  };
  const google = await httpServer(t, async (req, res) => {
    const raw = (await readRaw(req)).toString('utf8');
    if (req.url.includes('fetchAvailableModels')) {
      sendJson(res, structuredClone(googleCatalog));
      return;
    }
    googleBodies.push({ url: req.url, body: JSON.parse(raw) });
    sendJson(res, { response: { candidates: [{ content: { role: 'model', parts: [{ text: 'GOOGLE_OK' }] }, finishReason: 'STOP' }] } });
  });

  const providerBodies = [];
  const provider = await httpServer(t, async (req, res) => {
    const raw = (await readRaw(req)).toString('utf8');
    const body = JSON.parse(raw);
    providerBodies.push({ url: req.url, body });
    sendJson(res, { choices: [{ message: { role: 'assistant', content: 'KIMI_OK' }, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } });
  });

  const kimiModel = {
    id: 'kimi230', slot: 585, label: 'Kimi K3.2 Flash', profileName: 'CheapVibeCode',
    model: 'kimi-k3.2-flash', baseUrl: `${provider.origin}/v1`, apiKey: 'k-secret', apiMode: 'chat',
    contextWindow: 128000, maxOutputTokens: 4096, enabled: true,
    enabledInSelector: true, allowAsOrchestrator: true, allowAsExecutor: true,
    thinkingLevels: ['low', 'high', 'max'],
  };

  let orchState = validateOrchestratorSettings({
    enabled: true,
    orchestratorModelId: 'gemini-4-neon',
    orchestratorEffort: 'high',
    executorModelId: 'bridge-kimi230',
    executorEffort: 'medium',
    reasoningEffort: 'medium',
    executorSlot: '',
    stripReasoningContent: true,
    routeLogEnabled: false,
  });

  const router = await startRouter({
    loadModels: () => [kimiModel],
    cloudOrigin: google.origin,
    genaiOrigin: google.origin,
    orchestratorConfig: () => orchState,
    saveOrchestratorConfig: patch => {
      orchState = { ...orchState, ...patch };
      if (patch.executorEffort !== undefined && patch.reasoningEffort === undefined) orchState.reasoningEffort = patch.executorEffort;
      return orchState;
    },
    uiTrigger: { token: HUB_TOKEN, onTrigger() {} },
    googlePromptConfig: () => ({ enabled: false, capture: false }),
    bypassConfig: { proxyEnabled: false },
  });
  t.after(async () => { resetHubMode(); await router.close(); });

  const routerPort = Number(new URL(router.cloudUrl).port);
  const bridgePrefix = new URL(router.cloudUrl).pathname;

  // Populate nativeModelSlots from catalog.
  const catRes = await rawHttp(routerPort, {
    method: 'POST',
    path: `${bridgePrefix}/cloud/v1internal:fetchAvailableModels`,
    headers: { 'content-type': 'application/json', authorization: 'Bearer google-oauth' },
    body: '{}',
  });
  assert.equal(catRes.status, 200);

  const hubReq = (sub, method, payload, extraHeaders = {}) => {
    const body = payload !== undefined ? JSON.stringify(payload) : null;
    const headers = { 'content-type': 'application/json', ...extraHeaders };
    if (body !== null) headers['content-length'] = Buffer.byteLength(body);
    return rawHttp(routerPort, { method, path: `/agava-hub/${HUB_TOKEN}/${sub}`, headers, body });
  };

  const sendGen = (modelId, marker, withThought = true) => {
    const contents = [];
    if (withThought) {
      contents.push({ role: 'model', parts: [{ text: 'previous plan', thought: true }, { text: 'previous answer' }] });
    }
    contents.push({ role: 'user', parts: [{ text: marker }] });
    const body = JSON.stringify({ model: modelId, project: 'p1', request: { contents, generationConfig: { maxOutputTokens: 256 } } });
    return rawHttp(routerPort, {
      method: 'POST',
      path: `${bridgePrefix}/cloud/v1internal:generateContent`,
      headers: { 'content-type': 'application/json', authorization: 'Bearer google-oauth', 'content-length': Buffer.byteLength(body) },
      body,
    });
  };

  // 1. Mode endpoint validation + Origin / sec-fetch-site rejection
  const badMode = await hubReq('mode', 'POST', { mode: 'weird' });
  assert.equal(badMode.status, 400);
  const badJson = await hubReq('mode', 'POST', [1, 2]);
  assert.equal(badJson.status, 400);

  const originBlocked = await hubReq('mode', 'POST', { mode: 'direct' }, { Origin: 'http://evil.example' });
  assert.equal(originBlocked.status, 403);
  const secFetchBlocked = await hubReq('mode', 'POST', { mode: 'direct' }, { 'sec-fetch-site': 'same-origin' });
  assert.equal(secFetchBlocked.status, 403);

  // 2. Orchestrator mode: Kimi called as executor strips reasoning_content; native Neon on orchestrator slot tagged orchestrator.
  const modeOrchRes = await hubReq('mode', 'POST', { mode: 'orchestrator', selectedModelId: 'gemini-pro-orchestrator-neon' });
  assert.equal(modeOrchRes.status, 200);
  assert.equal(modeOrchRes.json.ok, true);
  assert.equal(modeOrchRes.json.hubMode.mode, 'orchestrator');

  providerBodies.length = 0;
  clearRouteTelemetry();
  const execRes = await sendGen('MODEL_PLACEHOLDER_M525', 'EXEC_HUBMODE_PROMPT', true);
  // Native Hydrogen M525 (executor slot) in orchestrator mode: executor override (bridge-kimi230) intercepts executor request!
  assert.equal(execRes.status, 200, execRes.text);
  assert.equal(providerBodies.length, 1, 'Kimi provider received executor override request');
  const execMsgs = providerBodies[0].body.messages;
  assert.ok(execMsgs.some(m => m.content === 'EXEC_HUBMODE_PROMPT'));
  assert.equal(execMsgs.some(m => m.reasoning_content !== undefined), false, 'reasoning_content stripped in orchestrator mode executor hop');
  let snap = getRouteTelemetrySnapshot();
  assert.equal(snap.entries.length, 1);
  assert.equal(snap.entries[0].role, 'executor');
  assert.equal(snap.entries[0].roleSource, 'executionModel');
  assert.equal(snap.entries[0].providerName, 'CheapVibeCode');
  assert.equal(snap.entries[0].displayName, 'Kimi K3.2 Flash');
  assert.equal(snap.hubMode, 'orchestrator');

  // Native Neon on orchestrator slot M537 (with orchestratorModelId = gemini-4-neon, effort high -> rewritten to Neon high slot or passthrough).
  clearRouteTelemetry();
  googleBodies.length = 0;
  const planRes = await sendGen('MODEL_PLACEHOLDER_M537', 'PLAN_HUBMODE_PROMPT', false);
  assert.equal(planRes.status, 200, planRes.text);
  assert.equal(googleBodies.length, 1, 'native Google target used for stock orchestrator');
  snap = getRouteTelemetrySnapshot();
  assert.equal(snap.entries.length, 1);
  assert.equal(snap.entries[0].role, 'orchestrator');
  assert.equal(snap.entries[0].roleSource, 'planModel');
  assert.equal(snap.entries[0].providerName, 'Google Native');

  // 3. Direct mode via /mode: same Kimi model receives thought/reasoning_content untouched and telemetry role=direct.
  const modeDirectRes = await hubReq('mode', 'POST', { mode: 'direct', selectedModelId: 'bridge-kimi230' });
  assert.equal(modeDirectRes.status, 200);
  assert.equal(modeDirectRes.json.hubMode.mode, 'direct');
  assert.equal(modeDirectRes.json.hubMode.selectedModelId, 'bridge-kimi230');

  providerBodies.length = 0;
  clearRouteTelemetry();
  const directRes = await sendGen('bridge-kimi230', 'DIRECT_HUBMODE_PROMPT', true);
  assert.equal(directRes.status, 200, directRes.text);
  assert.equal(providerBodies.length, 1, 'Kimi provider called directly in direct mode');
  const directMsgs = providerBodies[0].body.messages;
  assert.ok(directMsgs.some(m => m.content === 'DIRECT_HUBMODE_PROMPT'));
  assert.ok(directMsgs.some(m => m.reasoning_content === 'previous plan'), 'reasoning_content preserved in direct chat mode');

  // Direct request on native executor slot must NOT be overridden to Kimi in direct mode.
  googleBodies.length = 0;
  providerBodies.length = 0;
  clearRouteTelemetry();
  const directNativeRes = await sendGen('MODEL_PLACEHOLDER_M532', 'DIRECT_NATIVE_PROMPT', false);
  assert.equal(directNativeRes.status, 200, directNativeRes.text);
  assert.equal(providerBodies.length, 0, 'custom executor override skipped in direct mode');
  assert.equal(googleBodies.length, 1, 'native Neon received direct request');
  snap = getRouteTelemetrySnapshot();
  assert.equal(snap.entries[0].role, 'direct');
  assert.equal(snap.entries[0].roleSource, 'direct');
  assert.equal(snap.hubMode, 'direct');
  assert.equal(snap.roleCounts.direct >= 1, true);
});
