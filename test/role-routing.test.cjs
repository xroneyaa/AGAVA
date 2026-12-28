'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const { once } = require('node:events');
const { startRouter, getRouteTelemetrySnapshot, getRouteTelemetry, clearRouteTelemetry, setPatchStatusProvider } = require('../src/core/router.cjs');
const { mergeCatalog, allocateCatalogSlots } = require('../src/core/protocol.cjs');
const { validateOrchestratorSettings } = require('../src/core/orchestrator.cjs');

const HUB_TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
const TELEMETRY_KEYS = [
  'displayName', 'effort', 'errorCode', 'errorHint', 'httpStatus', 'id', 'latencyMs', 'provider',
  'providerName', 'requestId', 'requestedRaw', 'requestedSlot', 'resolvedModel',
  'role', 'roleSource', 'status', 'targetType', 'ts',
].sort();

async function httpServer(t, handler) {
  const app = http.createServer(handler);
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => new Promise(resolve => { app.close(resolve); app.closeAllConnections(); }));
  return { origin: `http://127.0.0.1:${app.address().port}`, server: app };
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

function googleBody(model, marker) {
  return JSON.stringify({
    model,
    project: 'fixture-google-project',
    request: {
      contents: [{ role: 'user', parts: [{ text: marker }] }],
      generationConfig: { maxOutputTokens: 512 },
    },
  });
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
        resolve({ status: res.statusCode, headers: res.headers, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() });
      });
    });
    req.on('error', reject);
    if (body !== null && body !== undefined) req.write(body);
    req.end();
  });
}

const GOOGLE_CATALOG = {
  models: {
    'gemini-4-neon-high': { displayName: 'Gemini 4 Neon (High)', modelId: 'gemini-4-neon-high', model: 'MODEL_PLACEHOLDER_M532' },
    'gemini-4-neon-medium': { displayName: 'Gemini 4 Neon (Medium)', modelId: 'gemini-4-neon-medium', model: 'MODEL_PLACEHOLDER_M531' },
    'gemini-4-hydrogen-high': { displayName: 'Gemini 4 Hydrogen (High)', modelId: 'gemini-4-hydrogen-high', model: 'MODEL_PLACEHOLDER_M525' },
    'gemini-4-hydrogen-medium': { displayName: 'Gemini 4 Hydrogen (Medium)', modelId: 'gemini-4-hydrogen-medium', model: 'MODEL_PLACEHOLDER_M526' },
    'gemini-pro-orchestrator-neon': { displayName: 'Orchestrator (Neon)', modelId: 'gemini-pro-orchestrator-neon', model: 'MODEL_PLACEHOLDER_M537' },
  },
  agentModelSorts: [{ groups: [{ modelIds: ['gemini-4-neon-high', 'gemini-4-hydrogen-high', 'gemini-pro-orchestrator-neon'] }] }],
};

test('4 role combinations (Stock/Custom x Stock/Custom) route planner and executor to distinct targets with priority over wire slots', async t => {
  t.after(() => { clearRouteTelemetry(); setPatchStatusProvider(null); });
  clearRouteTelemetry();

  const googleGenCalls = [];
  const google = await httpServer(t, async (req, res) => {
    const raw = (await readRaw(req)).toString('utf8');
    if (req.url === '/v1internal:fetchAvailableModels') {
      sendJson(res, structuredClone(GOOGLE_CATALOG));
      return;
    }
    googleGenCalls.push({ url: req.url, raw, body: JSON.parse(raw), auth: req.headers.authorization });
    sendJson(res, {
      response: {
        candidates: [{ content: { role: 'model', parts: [{ text: `GOOGLE_REPLY:${JSON.parse(raw).model}` }] }, finishReason: 'STOP' }],
      },
    });
  });

  const customOrchCalls = [];
  const customOrch = await httpServer(t, async (req, res) => {
    const raw = (await readRaw(req)).toString('utf8');
    const body = JSON.parse(raw);
    customOrchCalls.push({ url: req.url, auth: req.headers.authorization, body });
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'CUSTOM_ORCH_STREAM_OK' } }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
      return;
    }
    sendJson(res, { choices: [{ message: { role: 'assistant', content: 'CUSTOM_ORCH_OK' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } });
  });

  const customExecCalls = [];
  const customExec = await httpServer(t, async (req, res) => {
    const raw = (await readRaw(req)).toString('utf8');
    const body = JSON.parse(raw);
    customExecCalls.push({ url: req.url, auth: req.headers.authorization, body });
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'CUSTOM_EXEC_STREAM_OK' } }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
      return;
    }
    sendJson(res, { choices: [{ message: { role: 'assistant', content: 'CUSTOM_EXEC_OK' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } });
  });

  const models = [
    {
      id: 'kimiorch1', slot: 585, label: 'Kimi K3.2 Flash', profileName: 'OrchProvider',
      model: 'kimi-k3.2-flash', baseUrl: `${customOrch.origin}/v1`, apiKey: 'orch-secret-key', apiMode: 'chat',
      contextWindow: 128000, maxOutputTokens: 8192, enabled: true,
      enabledInSelector: false, allowAsOrchestrator: true, allowAsExecutor: false, roles: ['chat', 'orchestrator'],
    },
    {
      id: 'dsexec001', slot: 588, label: 'DeepSeek V4 Flash', profileName: 'ExecProvider',
      model: 'deepseek-v4-flash', baseUrl: `${customExec.origin}/v1`, apiKey: 'exec-secret-key', apiMode: 'chat',
      contextWindow: 128000, maxOutputTokens: 8192, enabled: true,
      enabledInSelector: true, allowAsOrchestrator: false, allowAsExecutor: true, roles: ['chat', 'executor'],
    },
  ];

  let orchState = validateOrchestratorSettings({
    enabled: true, routeLogEnabled: false,
    orchestratorModelId: '', executorModelId: '', executorSlot: '',
  }, { tolerant: true });

  const router = await startRouter({
    loadModels: () => models,
    cloudOrigin: google.origin,
    genaiOrigin: google.origin,
    orchestratorConfig: () => orchState,
    googlePromptConfig: () => ({ enabled: false, capture: false }),
    bypassConfig: { proxyEnabled: false },
  });
  t.after(router.close);
  router.setHubMode({ mode: 'orchestrator' });

  const headers = { 'content-type': 'application/json', authorization: 'Bearer google-oauth-token' };

  // Populate catalogSlots (runtime slots) and nativeModelSlots cache.
  const catalogRes = await fetch(`${router.cloudUrl}/v1internal:fetchAvailableModels`, { method: 'POST', headers, body: '{}' });
  assert.equal(catalogRes.status, 200);
  await catalogRes.json();

  const combinations = [
    { name: 'Stock+Stock', orchId: 'gemini-4-neon-high', execId: 'gemini-4-hydrogen-high', execSlot: '', plannerIn: 'MODEL_PLACEHOLDER_M537' },
    { name: 'Stock+Custom', orchId: 'gemini-4-neon-high', execId: 'bridge-dsexec001', execSlot: '', plannerIn: 'gemini-pro-orchestrator-neon' },
    { name: 'Custom+Stock', orchId: 'bridge-kimiorch1', execId: 'gemini-4-hydrogen-high', execSlot: '', plannerIn: 'MODEL_PLACEHOLDER_M537' },
    { name: 'Custom+Custom', orchId: 'bridge-kimiorch1', execId: 'dsexec001', execSlot: '', plannerIn: 'MODEL_PLACEHOLDER_M667' },
  ];

  for (const combo of combinations) {
    orchState = validateOrchestratorSettings({
      enabled: true,
      orchestratorModelId: combo.orchId,
      executorModelId: combo.execId,
      executorSlot: combo.execSlot, // Deliberately empty: executorModelId must work on its own!
      reasoningEffort: '',
      routeLogEnabled: false,
    });
    clearRouteTelemetry();
    router.setHubMode({ mode: 'orchestrator' });
    googleGenCalls.length = 0;
    customOrchCalls.length = 0;
    customExecCalls.length = 0;

    // 1) Planner hop on the native orchestrator row slot -> must land in target orchestrator.
    const planMarker = `PLAN_${combo.name}_PROMPT`;
    const planRes = await fetch(`${router.cloudUrl}/v1internal:generateContent`, {
      method: 'POST', headers, body: googleBody(combo.plannerIn, planMarker),
    });
    assert.equal(planRes.status, 200, `${combo.name} planner HTTP`);
    await planRes.json();

    // 2) Executor hop on native Hydrogen slot -> must land in target executor.
    const execMarker = `EXEC_${combo.name}_PROMPT`;
    const execRes = await fetch(`${router.cloudUrl}/v1internal:generateContent`, {
      method: 'POST', headers, body: googleBody('MODEL_PLACEHOLDER_M525', execMarker),
    });
    assert.equal(execRes.status, 200, `${combo.name} executor HTTP`);
    await execRes.json();

    // Verify planner destination
    if (combo.orchId.startsWith('bridge-') || combo.orchId === 'kimiorch1') {
      assert.equal(customOrchCalls.length, 1, `${combo.name}: custom orch got planner`);
      assert.equal(customOrchCalls[0].auth, 'Bearer orch-secret-key');
      assert.equal(customOrchCalls[0].body.model, 'kimi-k3.2-flash');
      assert.ok(JSON.stringify(customOrchCalls[0].body.messages).includes(planMarker));
      assert.ok(!googleGenCalls.some(c => c.raw.includes(planMarker)), `${combo.name}: planner prompt never leaked to Google`);
    } else {
      assert.equal(customOrchCalls.length, 0, `${combo.name}: custom orch not called for stock orch`);
      const planGoogle = googleGenCalls.filter(c => c.raw.includes(planMarker));
      assert.equal(planGoogle.length, 1, `${combo.name}: Google got planner once`);
      assert.equal(planGoogle[0].body.model, 'gemini-4-neon-high', `${combo.name}: native orch model rewritten on wire to real upstream Neon high ID (never placeholder enum)`);
      assert.equal(planGoogle[0].auth, 'Bearer google-oauth-token');
    }

    // Verify executor destination
    if (combo.execId.includes('dsexec001')) {
      assert.equal(customExecCalls.length, 1, `${combo.name}: custom exec got executor`);
      assert.equal(customExecCalls[0].auth, 'Bearer exec-secret-key');
      assert.equal(customExecCalls[0].body.model, 'deepseek-v4-flash');
      assert.ok(JSON.stringify(customExecCalls[0].body.messages).includes(execMarker));
      assert.ok(!googleGenCalls.some(c => c.raw.includes(execMarker)), `${combo.name}: executor prompt never leaked to Google`);
      assert.ok(!customOrchCalls.some(c => JSON.stringify(c.body).includes(execMarker)), `${combo.name}: executor prompt never went to orch target`);
    } else {
      assert.equal(customExecCalls.length, 0, `${combo.name}: custom exec not called for stock exec`);
      const execGoogle = googleGenCalls.filter(c => c.raw.includes(execMarker));
      assert.equal(execGoogle.length, 1, `${combo.name}: Google got executor once`);
      assert.equal(execGoogle[0].body.model, 'gemini-4-hydrogen-high', `${combo.name}: native executor resolved to real upstream Hydrogen ID (never placeholder enum)`);
    }

    // Verify telemetry entries for both hops
    const snap = getRouteTelemetrySnapshot();
    assert.equal(snap.entries.length, 2, `${combo.name}: 2 telemetry entries`);
    assert.equal(snap.configuredOrchestrator, combo.orchId);
    assert.equal(snap.configuredExecutor, combo.execId);
    if (combo.orchId === 'bridge-kimiorch1') assert.equal(snap.orchestratorLabels.orchestrator, 'Kimi K3.2 Flash');

    const [tPlan, tExec] = snap.entries;
    for (const entry of snap.entries) {
      assert.deepEqual(Object.keys(entry).sort(), TELEMETRY_KEYS, 'strict 18 telemetry fields');
      assert.equal(entry.status, 'ok');
      assert.equal(entry.httpStatus, 200);
      assert.ok(Number.isFinite(entry.latencyMs) && entry.latencyMs >= 0);
    }
    assert.equal(tPlan.role, 'orchestrator');
    assert.equal(tPlan.roleSource, 'planModel');
    assert.equal(tExec.role, 'executor');
    assert.equal(tExec.roleSource, 'executionModel');
    if (combo.orchId.startsWith('bridge-')) {
      assert.equal(tPlan.targetType, 'custom-api');
      assert.equal(tPlan.provider, 'Custom API');
    } else {
      assert.equal(tPlan.targetType, 'native-google');
      assert.equal(tPlan.provider, 'Google Native');
    }
    if (combo.execId.includes('dsexec001')) {
      assert.equal(tExec.targetType, 'custom-api');
      assert.equal(tExec.provider, 'Custom API');
    } else {
      assert.equal(tExec.targetType, 'native-google');
      assert.equal(tExec.provider, 'Google Native');
    }
  }

  // Explicit alias by bare model id also works for orchestratorModelId
  orchState = validateOrchestratorSettings({ enabled: true, orchestratorModelId: 'kimiorch1', routeLogEnabled: false });
  clearRouteTelemetry();
  customOrchCalls.length = 0;
  const bareRes = await fetch(`${router.cloudUrl}/v1internal:generateContent`, {
    method: 'POST', headers, body: googleBody('gemini-pro-orchestrator', 'BARE_ID_PLAN'),
  });
  assert.equal(bareRes.status, 200);
  await bareRes.json();
  assert.equal(customOrchCalls.length, 1);
  assert.equal(getRouteTelemetrySnapshot().entries[0].role, 'orchestrator');
});

test('native executorModelId rewrites data.model across stale executorSlot and custom_direct reports role telemetry', async t => {
  t.after(() => { clearRouteTelemetry(); setPatchStatusProvider(null); });
  clearRouteTelemetry();

  const googleGenCalls = [];
  const catalog = {
    models: {
      ...GOOGLE_CATALOG.models,
      'gemini-4-carbon-high': { displayName: 'Gemini 4 Carbon (High)', modelId: 'gemini-4-carbon-high', model: 'MODEL_PLACEHOLDER_M540' },
    },
    agentModelSorts: [{ groups: [{ modelIds: ['gemini-4-neon-high', 'gemini-4-hydrogen-high', 'gemini-pro-orchestrator-neon'] }] }],
  };
  const google = await httpServer(t, async (req, res) => {
    const raw = (await readRaw(req)).toString('utf8');
    if (req.url === '/v1internal:fetchAvailableModels') {
      sendJson(res, structuredClone(catalog));
      return;
    }
    googleGenCalls.push({ url: req.url, raw, body: JSON.parse(raw), auth: req.headers.authorization });
    sendJson(res, { response: { candidates: [{ content: { role: 'model', parts: [{ text: 'OK' }] }, finishReason: 'STOP' }] } });
  });

  const customExecCalls = [];
  const customExec = await httpServer(t, async (req, res) => {
    const body = JSON.parse((await readRaw(req)).toString('utf8'));
    customExecCalls.push({ body });
    sendJson(res, { choices: [{ message: { role: 'assistant', content: 'EXEC_OK' }, finish_reason: 'stop' }] });
  });

  const models = [
    {
      id: 'roleexec1', slot: 588, label: 'RoleExec', profileName: 'ExecP',
      model: 'role-exec-model', baseUrl: `${customExec.origin}/v1`, apiKey: 'exec-secret', apiMode: 'chat',
      contextWindow: 128000, maxOutputTokens: 8192, enabled: true,
      enabledInSelector: false, allowAsOrchestrator: false, allowAsExecutor: true, roles: ['chat', 'executor'],
    },
  ];

  let orchState = validateOrchestratorSettings({
    enabled: true,
    orchestratorModelId: 'gemini-4-neon-high',
    executorModelId: 'gemini-4-carbon-high',
    executorSlot: 'gemini-4-hydrogen', // Deliberately stale/non-matching incoming slot below
    routeLogEnabled: false,
  });

  const router = await startRouter({
    loadModels: () => models,
    cloudOrigin: google.origin,
    genaiOrigin: google.origin,
    orchestratorConfig: () => orchState,
    googlePromptConfig: () => ({ enabled: false, capture: false }),
    bypassConfig: { proxyEnabled: false },
  });
  t.after(router.close);
  router.setHubMode({ mode: 'orchestrator' });

  const headers = { 'content-type': 'application/json', authorization: 'Bearer google-oauth-token' };
  const cat = await fetch(`${router.cloudUrl}/v1internal:fetchAvailableModels`, { method: 'POST', headers, body: '{}' });
  assert.equal(cat.status, 200);
  await cat.json();

  // 1. Native executorModelId works even when incoming request is on default executor slot M525 and executorSlot differs.
  const r1 = await fetch(`${router.cloudUrl}/v1internal:generateContent`, {
    method: 'POST', headers, body: googleBody('MODEL_PLACEHOLDER_M525', 'NATIVE_EXEC_REWRITE'),
  });
  assert.equal(r1.status, 200);
  await r1.json();
  const rewritten = googleGenCalls.find(c => c.raw.includes('NATIVE_EXEC_REWRITE'));
  assert.ok(rewritten, 'native executor request reached Google');
  assert.equal(rewritten.body.model, 'gemini-4-carbon-high', 'data.model rewritten to real upstream native executorModelId (never placeholder enum)');
  const execTelemetry = getRouteTelemetrySnapshot().entries.find(e => e.requestedSlot === 'MODEL_PLACEHOLDER_M525');
  assert.equal(execTelemetry.role, 'executor');
  assert.equal(execTelemetry.roleSource, 'executionModel');
  assert.equal(execTelemetry.targetType, 'native-google');

  // 2. Non-default slot matching executorModelId's native slot (e.g. M526 or direct execRef) also routes.
  clearRouteTelemetry();
  const r1b = await fetch(`${router.cloudUrl}/v1internal:generateContent`, {
    method: 'POST', headers, body: googleBody('gemini-4-carbon-high', 'DIRECT_NATIVE_EXEC_REF'),
  });
  assert.equal(r1b.status, 200);
  await r1b.json();
  const directNat = googleGenCalls.find(c => c.raw.includes('DIRECT_NATIVE_EXEC_REF'));
  assert.ok(directNat);
  assert.equal(directNat.body.model, 'gemini-4-carbon-high');
  assert.equal(getRouteTelemetrySnapshot().entries[0].role, 'executor');

  // 3. Custom executorModelId with non-empty stale executorSlot: custom slot hits custom_direct with role='executor' + stripReasoningContent.
  clearRouteTelemetry();
  customExecCalls.length = 0;
  orchState = validateOrchestratorSettings({
    enabled: true,
    orchestratorModelId: 'gemini-4-neon-high',
    executorModelId: 'bridge-roleexec1',
    executorSlot: 'gemini-4-hydrogen',
    stripReasoningContent: true,
    routeLogEnabled: false,
  });
  const r2 = await fetch(`${router.cloudUrl}/v1internal:generateContent`, {
    method: 'POST', headers, body: JSON.stringify({
      model: 'MODEL_PLACEHOLDER_M588',
      request: {
        contents: [{ role: 'user', parts: [{ text: 'CUSTOM_EXEC_SLOT_DIRECT' }] }, { role: 'model', parts: [{ thought: true, text: 'PRIVATE_THOUGHT' }] }],
      },
    }),
  });
  assert.equal(r2.status, 200);
  await r2.json();
  assert.equal(customExecCalls.length, 1, 'custom executor received direct slot request');
  assert.equal(customExecCalls[0].body.model, 'role-exec-model');
  assert.ok(!JSON.stringify(customExecCalls[0].body.messages).includes('PRIVATE_THOUGHT'), 'stripReasoningContent applied to role on custom_direct');
  const snap2 = getRouteTelemetrySnapshot();
  assert.equal(snap2.entries[0].role, 'executor');
  assert.equal(snap2.entries[0].roleSource, 'executionModel');
  assert.equal(snap2.entries[0].targetType, 'custom-api');
});

test('mergeCatalog honors enabledInSelector / allowAsOrchestrator / allowAsExecutor visibility rules', () => {
  const baseCatalog = {
    models: { native: { model: 'MODEL_PLACEHOLDER_M532', displayName: 'Native' } },
    groupedModels: {},
    agentModelSorts: [{ groups: [{ modelIds: ['native'] }] }],
    clientModelConfigs: [
      { label: 'Native', modelId: 'native', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' } },
      { label: 'SelectorOnly (High)', modelId: 'bridge-m1-high', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M450' } },
      { label: 'SelectorOnly (Medium)', modelId: 'bridge-m1-medium', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M451' } },
      { label: 'RoleOnlyHiddenFromSelector (High)', modelId: 'bridge-m2-high', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M460' } },
      { label: 'RoleOnlyHiddenFromSelector', modelId: 'bridge-m2', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M461' } },
      { label: 'CompletelyHidden (High)', modelId: 'bridge-m3-high', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M470' } },
      { label: 'DisabledModel (High)', modelId: 'bridge-m4-high', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M480' } },
    ],
    clientModelSorts: [{ groups: [{ groupName: 'Recommended', modelLabels: [
      'Native',
      'SelectorOnly (High)',
      'RoleOnlyHiddenFromSelector (High)',
      'RoleOnlyHiddenFromSelector',
      'CompletelyHidden (High)',
      'DisabledModel (High)',
    ] }] }],
  };
  const thinkingLevels = ['low', 'medium', 'high', 'xhigh'];
  const models = [
    { id: 'm1', slot: 450, label: 'SelectorOnly', model: 'm1', enabled: true, enabledInSelector: true, allowAsOrchestrator: false, allowAsExecutor: false, thinkingLevels },
    { id: 'm2', slot: 460, label: 'RoleOnlyHiddenFromSelector', model: 'm2', enabled: true, enabledInSelector: false, allowAsOrchestrator: true, allowAsExecutor: false, thinkingLevels },
    { id: 'm3', slot: 470, label: 'CompletelyHidden', model: 'm3', enabled: true, enabledInSelector: false, allowAsOrchestrator: false, allowAsExecutor: false, thinkingLevels },
    { id: 'm4', slot: 480, label: 'DisabledModel', model: 'm4', enabled: false, enabledInSelector: true, allowAsOrchestrator: true, allowAsExecutor: true, thinkingLevels },
  ];
  const allocated = allocateCatalogSlots(baseCatalog, models);
  const merged = mergeCatalog(baseCatalog, allocated);
  assert.ok(merged.models['bridge-m1']);
  assert.ok(merged.models['bridge-m2'], 'model with role but hidden from selector still present in catalog map');
  assert.ok(!merged.models['bridge-m3'], 'model with all flags false omitted');
  assert.ok(!merged.models['bridge-m4'], 'disabled model omitted');
  const sortIds = merged.agentModelSorts[0].groups[0].modelIds;
  assert.ok(sortIds.includes('native'));
  assert.ok(sortIds.some(id => id.startsWith('bridge-m1')));
  assert.ok(!sortIds.some(id => id.startsWith('bridge-m2')), 'selector-hidden model never added to agentModelSorts');
  assert.ok(!sortIds.some(id => id.startsWith('bridge-m3')));

  // Blocker 1 regression: clientModelConfigs MUST keep m2 so BX().modelOptions (SAa(clientModelConfigs)) has it for role tabs,
  // while selector groups (clientModelSorts modelLabels) MUST hide m2/m3/m4.
  const cfgIds = merged.clientModelConfigs.map(c => c.modelId);
  assert.ok(cfgIds.some(id => id && id.startsWith('bridge-m2')), 'm2 remains in clientModelConfigs for BX().modelOptions');
  assert.ok(!cfgIds.some(id => id && id.startsWith('bridge-m3')), 'm3 removed from clientModelConfigs');
  assert.ok(!cfgIds.some(id => id && id.startsWith('bridge-m4')), 'm4 removed from clientModelConfigs');
  const labels = merged.clientModelSorts[0].groups[0].modelLabels;
  assert.ok(labels.includes('Native'));
  assert.ok(labels.includes('SelectorOnly (High)'));
  assert.ok(!labels.some(l => l.startsWith('RoleOnlyHiddenFromSelector')));
  assert.ok(!labels.some(l => l.startsWith('CompletelyHidden')));
  assert.ok(!labels.some(l => l.startsWith('DisabledModel')));
});

test('Live Route Monitor telemetry: pending->ok before stream end, error statuses, 25-entry ring buffer, clear & snapshot labels', async t => {
  t.after(() => { clearRouteTelemetry(); setPatchStatusProvider(null); });
  clearRouteTelemetry();

  let releaseStream = null;
  const streamGate = new Promise(resolve => { releaseStream = resolve; });
  let streamStartedResolve;
  const streamStarted = new Promise(resolve => { streamStartedResolve = resolve; });

  const provider = await httpServer(t, async (req, res) => {
    const body = JSON.parse((await readRaw(req)).toString('utf8'));
    if (body.model === 'slow-stream-model') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'First chunk' } }] })}\n\n`);
      streamStartedResolve();
      await streamGate;
      if (!res.writableEnded) {
        res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: ' end' } }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
      }
      return;
    }
    if (body.model === 'fail-500-model') {
      sendJson(res, { error: { message: 'upstream internal failure' } }, 500);
      return;
    }
    sendJson(res, { choices: [{ message: { role: 'assistant', content: 'ok reply' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  });

  const google = await httpServer(t, async (req, res) => {
    await readRaw(req);
    if (req.url === '/v1internal:fetchAvailableModels') {
      sendJson(res, structuredClone(GOOGLE_CATALOG));
      return;
    }
    sendJson(res, { error: { message: 'Google rate limit' } }, 429);
  });

  const baseModel = { id: 'sm1', slot: 590, label: 'Slow Streamer', model: 'slow-stream-model', baseUrl: `${provider.origin}/v1`, apiKey: 'secret-key-not-for-telemetry', apiMode: 'chat', contextWindow: 64000, maxOutputTokens: 4096 };
  const failModel = { id: 'fm1', slot: 591, label: 'Failer 500', model: 'fail-500-model', baseUrl: `${provider.origin}/v1`, apiKey: 'secret-key-not-for-telemetry', apiMode: 'chat', contextWindow: 64000, maxOutputTokens: 4096 };
  const okModel = { id: 'ok1', slot: 592, label: 'OK Model', model: 'ok-model', baseUrl: `${provider.origin}/v1`, apiKey: 'secret-key-not-for-telemetry', apiMode: 'chat', contextWindow: 64000, maxOutputTokens: 4096 };

  let patchStatus = { menu: 'active', settings: 'fallback', reason: 'fixture-reason' };
  const router = await startRouter({
    loadModels: () => [baseModel, failModel, okModel],
    cloudOrigin: google.origin,
    genaiOrigin: google.origin,
    orchestratorConfig: () => ({ enabled: true, orchestratorModelId: 'bridge-ok1', executorModelId: '', executorSlot: 'gemini-4-hydrogen', routeLogEnabled: false }),
    googlePromptConfig: () => ({ enabled: false, capture: false }),
    bypassConfig: { proxyEnabled: false },
    getPatchStatus: () => patchStatus,
  });
  t.after(router.close);
  router.setHubMode({ mode: 'direct' });
  setPatchStatusProvider(() => patchStatus);

  await fetch(`${router.cloudUrl}/v1internal:fetchAvailableModels`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });

  // 1. Open stream -> telemetry becomes 'ok' as soon as headers/first frame arrive, BEFORE stream completes.
  const streamPromise = (async () => {
    const res = await fetch(`${router.cloudUrl}/v1internal:streamGenerateContent`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: googleBody('bridge-sm1', 'stream me'),
    });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    return { reader, first };
  })();

  await streamStarted;
  const { reader } = await streamPromise;
  const duringSnap = router.getRouteTelemetry();
  assert.equal(duringSnap.entries.length, 1);
  assert.equal(duringSnap.entries[0].status, 'ok', 'entry settled to ok before stream end');
  assert.equal(duringSnap.entries[0].httpStatus, 200);
  assert.equal(duringSnap.entries[0].role, 'direct');
  assert.equal(duringSnap.entries[0].roleSource, 'direct');
  assert.equal(duringSnap.entries[0].targetType, 'custom-api');
  assert.equal(duringSnap.orchestratorLabels.orchestrator, 'OK Model');
  assert.deepEqual(duringSnap.patchStatus, patchStatus);
  releaseStream();
  await reader.cancel().catch(() => {});
  await new Promise(r => setTimeout(r, 50));

  // 2. Custom HTTP 500 -> error with httpStatus 500; secrets never present in snapshot.
  clearRouteTelemetry();
  const failRes = await fetch(`${router.cloudUrl}/v1internal:generateContent`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: googleBody('bridge-fm1', 'fail me'),
  });
  await failRes.json();
  const afterFail = getRouteTelemetrySnapshot();
  assert.equal(afterFail.entries.length, 1);
  assert.equal(afterFail.entries[0].status, 'error');
  assert.equal(afterFail.entries[0].httpStatus, 500);
  assert.ok(!JSON.stringify(afterFail).includes('secret-key-not-for-telemetry'));
  assert.ok(!JSON.stringify(afterFail).includes('fail me'));

  // 3. Google HTTP 429 -> native-google telemetry error with httpStatus 429.
  clearRouteTelemetry();
  const gFail = await fetch(`${router.cloudUrl}/v1internal:generateContent`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: googleBody('MODEL_PLACEHOLDER_M532', 'google fail'),
  });
  await gFail.json();
  const afterGoogleFail = getRouteTelemetrySnapshot();
  assert.equal(afterGoogleFail.entries.length, 1);
  assert.equal(afterGoogleFail.entries[0].status, 'error');
  assert.equal(afterGoogleFail.entries[0].httpStatus, 429);
  assert.equal(afterGoogleFail.entries[0].targetType, 'native-google');
  assert.equal(afterGoogleFail.entries[0].provider, 'Google Native');

  // 4. Ring buffer keeps exactly last 25 requests, oldest-first.
  clearRouteTelemetry();
  for (let i = 0; i < 30; i++) {
    const r = await fetch(`${router.cloudUrl}/v1internal:generateContent`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: googleBody('bridge-ok1', `ring-${i}`),
    });
    await r.json();
  }
  const ringSnap = getRouteTelemetrySnapshot();
  assert.equal(ringSnap.entries.length, 25);
  assert.equal(new Set(ringSnap.entries.map(e => e.id)).size, 25);
  assert.equal(getRouteTelemetry().entries.length, 25);
  assert.equal(router.getRouteTelemetrySnapshot().entries.length, 25);

  // 5. Router method clear + module clear.
  const cleared = router.clearRouteTelemetry();
  assert.deepEqual(cleared.entries, []);
  assert.equal(getRouteTelemetrySnapshot().entries.length, 0);

  // 6. Network failure to unreachable upstream settles to error (not stuck pending).
  const unreachable = await startRouter({
    loadModels: () => [{ ...okModel, baseUrl: 'http://127.0.0.1:1/v1' }],
    cloudOrigin: google.origin,
    orchestratorConfig: () => ({ enabled: false, routeLogEnabled: false }),
    bypassConfig: { proxyEnabled: false },
  });
  t.after(unreachable.close);
  const netFail = await fetch(`${unreachable.cloudUrl}/v1internal:generateContent`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: googleBody('bridge-ok1', 'net fail'),
  });
  await netFail.json();
  const netEntries = getRouteTelemetrySnapshot().entries;
  assert.equal(netEntries.length, 1);
  assert.equal(netEntries[0].status, 'error');
  assert.ok(netEntries[0].latencyMs >= 0);
});

test('Hub internal HTTP endpoints /agava-hub/<token>/state and /orchestrator enforce strict security and whitelist', async t => {
  const upstreamHits = [];
  const google = await httpServer(t, async (req, res) => {
    upstreamHits.push(req.url);
    if (req.url === '/v1internal:fetchAvailableModels') {
      // Occupy slot 450 so custom model config slot 450 is reassigned to a runtime catalog slot!
      sendJson(res, {
        models: { occupied: { model: 'MODEL_PLACEHOLDER_M450' } },
        agentModelSorts: [{ groups: [{ modelIds: ['occupied'] }] }],
      });
      return;
    }
    sendJson(res, { ok: true });
  });

  const customModels = [
    {
      id: 'k1abc', slot: 450, label: 'Kimi K3.2 Flash', model: 'kimi-k3.2-flash',
      baseUrl: 'https://secret-provider.invalid/v1', apiKey: 'sk-super-secret-999', apiMode: 'chat',
      contextWindow: 128000, maxOutputTokens: 8192, enabled: true, supportsThinking: true, thinkingLevels: ['low', 'medium', 'high', 'xhigh'],
      enabledInSelector: false, allowAsOrchestrator: true, allowAsExecutor: true, roles: ['chat', 'executor', 'orchestrator'],
    },
    {
      id: 'plain1', slot: 460, label: 'Plain Exec', model: 'plain-exec',
      baseUrl: 'https://secret-provider.invalid/v1', apiKey: 'sk-super-secret-999', apiMode: 'chat',
      contextWindow: 64000, maxOutputTokens: 4096, enabled: true,
      enabledInSelector: true, allowAsOrchestrator: false, allowAsExecutor: true, roles: ['chat', 'executor'],
    },
    {
      id: 'off1', slot: 470, label: 'Disabled', model: 'off-m', enabled: false, baseUrl: 'https://x.invalid/v1', apiMode: 'chat',
    },
  ];

  let currentOrch = validateOrchestratorSettings({ enabled: false, executorSlot: 'gemini-4-hydrogen' });
  const savedPatches = [];
  let patchStatus = { menu: 'active', settings: 'active' };

  const router = await startRouter({
    loadModels: () => customModels,
    cloudOrigin: google.origin,
    genaiOrigin: google.origin,
    orchestratorConfig: () => currentOrch,
    saveOrchestratorConfig: patch => {
      savedPatches.push({ ...patch });
      currentOrch = validateOrchestratorSettings({ ...currentOrch, ...patch });
      return currentOrch;
    },
    getPatchStatus: () => patchStatus,
    uiTrigger: { token: HUB_TOKEN, onTrigger() {} },
    googlePromptConfig: () => ({ enabled: false, capture: false }),
    bypassConfig: { proxyEnabled: false },
  });
  t.after(router.close);

  const routerPort = Number(new URL(router.cloudUrl).port);
  const originBase = `http://127.0.0.1:${routerPort}`;

  // Allocate runtime catalog slots via fetchAvailableModels.
  const catRes = await fetch(`${router.cloudUrl}/v1internal:fetchAvailableModels`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(catRes.status, 200);
  const catJson = await catRes.json();
  // Check mergeCatalog invariants via router pipeline as well:
  assert.ok(catJson.models['bridge-k1abc']);
  assert.ok(!catJson.agentModelSorts[0].groups[0].modelIds.some(id => String(id).startsWith('bridge-k1abc')));

  // 1. GET /state happy path
  const stateRes = await rawHttp(routerPort, { method: 'GET', path: `/agava-hub/${HUB_TOKEN}/state` });
  assert.equal(stateRes.status, 200);
  assert.equal(stateRes.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(stateRes.headers['cache-control'], 'no-store');
  assert.equal(stateRes.headers['access-control-allow-origin'], undefined);
  const state = stateRes.json;
  assert.equal(state.ok, true);
  assert.equal(state.orchestrator.executorSlot, 'gemini-4-hydrogen');
  assert.equal(typeof state.orchestrator.orchestratorModelId, 'string');
  assert.deepEqual(state.patchStatus, { menu: 'active', settings: 'active' });
  assert.ok(Array.isArray(state.nativeDefaults.orchestrators) && state.nativeDefaults.orchestrators.includes('gemini-4-neon'));
  assert.ok(Array.isArray(state.nativeDefaults.executors) && state.nativeDefaults.executors.includes('gemini-4-hydrogen'));
  assert.equal(state.customModels.length, 2, 'only enabled custom models included');

  const cm1 = state.customModels.find(m => m.id === 'k1abc');
  assert.ok(cm1);
  assert.equal(cm1.slug, 'bridge-k1abc');
  assert.equal(cm1.source, 'custom');
  assert.equal(cm1.enabledInSelector, false);
  assert.equal(cm1.allowAsOrchestrator, true);
  assert.equal(cm1.allowAsExecutor, true);
  assert.notEqual(cm1.slot, 450, 'runtime catalog slot used instead of occupied config slot');
  assert.equal(cm1.model, `MODEL_PLACEHOLDER_M${cm1.slot}`);
  assert.equal(cm1.variants.length, 4);
  for (const v of cm1.variants) {
    assert.equal(typeof v.modelId, 'string');
    assert.ok(v.modelId.startsWith('bridge-k1abc-'));
    assert.equal(typeof v.label, 'string');
    assert.equal(typeof v.effort, 'string');
    assert.ok(Number.isInteger(v.slot));
    assert.equal(v.model, `MODEL_PLACEHOLDER_M${v.slot}`);
  }
  const cm2 = state.customModels.find(m => m.id === 'plain1');
  assert.equal(cm2.variants.length, 1);
  assert.equal(cm2.variants[0].effort, '');

  assert.ok(!stateRes.text.includes('sk-super-secret-999'), 'no API keys in /state');
  assert.ok(!stateRes.text.includes('secret-provider.invalid'), 'no baseUrl in /state');
  assert.equal(upstreamHits.filter(u => u !== '/v1internal:fetchAvailableModels').length, 0, 'hub state never forwarded upstream');

  // 2. POST /orchestrator partial update, whitelist filtering, persistence callback
  patchStatus = { menu: 'fallback', settings: 'active', reason: 'menu-unsupported' };
  const postBody = JSON.stringify({
    orchestratorModelId: 'bridge-k1abc',
    executorModelId: 'plain1',
    enabled: true,
    nativeModels: { 'gemini-4-neon': { allowAsOrchestrator: true, allowAsExecutor: false } },
    apiKey: 'ATTACKER_KEY_SHOULD_BE_IGNORED',
    unknownKey: 'should-be-ignored',
  });
  const postRes = await rawHttp(routerPort, {
    method: 'POST',
    path: `/agava-hub/${HUB_TOKEN}/orchestrator`,
    headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(postBody) },
    body: postBody,
  });
  assert.equal(postRes.status, 200);
  assert.equal(postRes.headers['access-control-allow-origin'], undefined);
  assert.equal(postRes.json.ok, true);
  assert.equal(postRes.json.orchestrator.orchestratorModelId, 'bridge-k1abc');
  assert.equal(postRes.json.orchestrator.executorModelId, 'plain1');
  assert.equal(postRes.json.orchestrator.enabled, true);
  assert.equal(postRes.json.orchestrator.nativeModels['gemini-4-neon'].allowAsExecutor, false);
  assert.equal(postRes.json.orchestrator.apiKey, undefined);
  assert.equal(savedPatches.length, 1);
  assert.deepEqual(Object.keys(savedPatches[0]).sort(), ['enabled', 'executorModelId', 'nativeModels', 'orchestratorModelId']);
  assert.ok(!postRes.text.includes('ATTACKER_KEY'));

  // Verify /state reflects updated orchestrator and patchStatus
  const stateAfter = (await rawHttp(routerPort, { method: 'GET', path: `/agava-hub/${HUB_TOKEN}/state` })).json;
  assert.equal(stateAfter.orchestrator.orchestratorModelId, 'bridge-k1abc');
  assert.deepEqual(stateAfter.patchStatus, { menu: 'fallback', settings: 'active', reason: 'menu-unsupported' });

  // 3. Security negative matrix (no upstream calls!)
  const beforeCount = savedPatches.length;
  const badToken = 'b'.repeat(64);
  const checks = [
    // Wrong token -> 403
    { opts: { method: 'GET', path: `/agava-hub/${badToken}/state` }, status: 403 },
    // Missing Origin / wrong Host -> 403
    { opts: { method: 'GET', path: `/agava-hub/${HUB_TOKEN}/state`, headers: { origin: 'http://127.0.0.1:12345' } }, status: 403 },
    { opts: { method: 'POST', path: `/agava-hub/${HUB_TOKEN}/orchestrator`, body: '{}', headers: { origin: 'https://evil.example' } }, status: 403 },
    { opts: { method: 'GET', path: `/agava-hub/${HUB_TOKEN}/state`, headers: { 'sec-fetch-site': 'same-origin' } }, status: 403 },
    { opts: { method: 'GET', path: `/agava-hub/${HUB_TOKEN}/state`, headers: { host: 'evil.example' } }, status: 403 },
    // Browser CORS preflight -> NOT 204, no CORS headers
    { opts: { method: 'OPTIONS', path: `/agava-hub/${HUB_TOKEN}/orchestrator`, headers: { origin: 'http://localhost' } }, status: 403 },
    // Wrong HTTP methods -> 405
    { opts: { method: 'POST', path: `/agava-hub/${HUB_TOKEN}/state`, body: '{}' }, status: 405 },
    { opts: { method: 'GET', path: `/agava-hub/${HUB_TOKEN}/orchestrator` }, status: 405 },
    { opts: { method: 'PUT', path: `/agava-hub/${HUB_TOKEN}/orchestrator`, body: '{}' }, status: 405 },
    // Malformed JSON / non-object -> 400
    { opts: { method: 'POST', path: `/agava-hub/${HUB_TOKEN}/orchestrator`, body: '{bad json' }, status: 400 },
    { opts: { method: 'POST', path: `/agava-hub/${HUB_TOKEN}/orchestrator`, body: '[1,2,3]' }, status: 400 },
    { opts: { method: 'POST', path: `/agava-hub/${HUB_TOKEN}/orchestrator`, body: 'null' }, status: 400 },
    // Validation failures -> 400 { ok: false, error }
    { opts: { method: 'POST', path: `/agava-hub/${HUB_TOKEN}/orchestrator`, body: JSON.stringify({ enabled: 'yes' }) }, status: 400 },
    { opts: { method: 'POST', path: `/agava-hub/${HUB_TOKEN}/orchestrator`, body: JSON.stringify({ orchestratorModelId: 'bad\nid' }) }, status: 400 },
    // Unknown subpath -> 404
    { opts: { method: 'GET', path: `/agava-hub/${HUB_TOKEN}/unknown` }, status: 404 },
  ];
  for (const item of checks) {
    const bodyStr = item.opts.body === undefined ? null : item.opts.body;
    const headers = { ...(item.opts.headers || {}) };
    if (bodyStr !== null) headers['content-length'] = Buffer.byteLength(bodyStr);
    const res = await rawHttp(routerPort, { ...item.opts, headers, body: bodyStr });
    assert.equal(res.status, item.status, `expected ${item.status} for ${item.opts.method} ${item.opts.path}, got ${res.status} (${res.text})`);
    assert.equal(res.headers['access-control-allow-origin'], undefined, 'never emit CORS headers');
    if (item.status === 400) assert.equal(res.json?.ok, false);
  }
  assert.equal(savedPatches.length, beforeCount, 'rejected requests never call saveOrchestratorConfig');

  // 64 KB limit -> 413
  const bigBody = JSON.stringify({ executorSlot: 'x'.repeat(70 * 1024) });
  const bigRes = await rawHttp(routerPort, {
    method: 'POST',
    path: `/agava-hub/${HUB_TOKEN}/orchestrator`,
    headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(bigBody) },
    body: bigBody,
  });
  assert.equal(bigRes.status, 413);
  assert.equal(savedPatches.length, beforeCount);

  // 4. Router without uiTrigger -> 404 on /agava-hub/*
  const routerNoTrigger = await startRouter({
    loadModels: () => [],
    cloudOrigin: google.origin,
    orchestratorConfig: () => ({ enabled: false }),
    bypassConfig: { proxyEnabled: false },
  });
  t.after(routerNoTrigger.close);
  const ntPort = Number(new URL(routerNoTrigger.cloudUrl).port);
  const ntRes = await rawHttp(ntPort, { method: 'GET', path: `/agava-hub/${HUB_TOKEN}/state` });
  assert.equal(ntRes.status, 404);

  assert.equal(upstreamHits.filter(u => u !== '/v1internal:fetchAvailableModels').length, 0, 'no hub endpoint request ever proxied to upstream');
  assert.ok(originBase.includes('127.0.0.1'));
});

test('Embedded IPC handlers agava:route-telemetry and agava:route-telemetry-clear return snapshot and enforce sender', async t => {
  t.after(() => { clearRouteTelemetry(); setPatchStatusProvider(null); });
  clearRouteTelemetry();
  const routerModule = require('../src/core/router.cjs');
  // Populate one entry via a real mini router or module snapshot check after IPC
  const fakeApp = new EventEmitter();
  fakeApp.relaunch = () => {};
  fakeApp.quit = () => {};
  const fakeIpc = { handlers: new Map(), removeHandler(c) { this.handlers.delete(c); }, handle(c, fn) { this.handlers.set(c, fn); } };
  class FakeBrowserWindow extends EventEmitter {
    constructor(options = {}) {
      super();
      this.options = options;
      const wc = new EventEmitter();
      wc.mainFrame = {};
      wc.id = Math.floor(Math.random() * 100000) + 1;
      wc.isDestroyed = () => false;
      wc.setWindowOpenHandler = () => {};
      wc.setBackgroundColor = () => {};
      wc.loadFile = () => { queueMicrotask(() => wc.emit('did-finish-load')); return Promise.resolve(); };
      wc.focus = () => {};
      wc.send = () => {};
      this.webContents = wc;
      this.visible = false;
    }
    isDestroyed() { return false; }
    isVisible() { return this.visible; }
    isMinimized() { return false; }
    show() { this.visible = true; }
    showInactive() { this.visible = true; }
    focus() {}
    hide() { this.visible = false; }
    close() { this.emit('closed'); }
    destroy() {}
    setMenu() {}
    removeMenu() {}
    setMenuBarVisibility() {}
    setAlwaysOnTop() {}
    setBounds() {}
    getBounds() { return { x: 0, y: 0, width: 1000, height: 700 }; }
    getContentBounds() { return { x: 0, y: 0, width: 1000, height: 700 }; }
  }
  const fakeElectron = {
    app: fakeApp,
    ipcMain: fakeIpc,
    BrowserWindow: FakeBrowserWindow,
    BaseWindow: FakeBrowserWindow,
    WebContentsView: class { constructor() { this.webContents = new FakeBrowserWindow().webContents; } setBounds() {} },
    dialog: { showMessageBox: async () => ({ response: 0 }), showOpenDialog: async () => ({ canceled: true }) },
    shell: { openExternal: async () => {}, openPath: async () => '' },
    screen: { getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }], getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }), getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) },
    globalShortcut: { register: () => true, unregister: () => {}, unregisterAll: () => {} },
  };

  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return fakeElectron;
    return originalLoad.apply(this, arguments);
  };
  const embeddedPath = require.resolve('../src/core/embedded.cjs');
  delete require.cache[embeddedPath];
  let embedded;
  try {
    embedded = require(embeddedPath);
    embedded.buildRuntimeContext({ relayManager: { stop: async () => {}, status: () => [] } });
    const hostWin = new FakeBrowserWindow({});
    const win = embedded.getEmbeddedWindow({ parent: hostWin });
    embedded.registerIpcHandlers();

    const getHandler = fakeIpc.handlers.get('agava:route-telemetry');
    const clearHandler = fakeIpc.handlers.get('agava:route-telemetry-clear');
    assert.equal(typeof getHandler, 'function');
    assert.equal(typeof clearHandler, 'function');

    // Invalid sender rejected by existing validSender guard
    await assert.rejects(() => getHandler({ sender: {}, senderFrame: {} }), /Invalid AGAVA embedded window/);
    await assert.rejects(() => clearHandler({ sender: {}, senderFrame: {} }), /Invalid AGAVA embedded window/);

    const validEvent = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    const snapRes = await getHandler(validEvent);
    assert.equal(snapRes.ok, true);
    assert.ok(Array.isArray(snapRes.value.entries));
    assert.deepEqual(Object.keys(snapRes.value).sort(), ['configuredExecutor', 'configuredOrchestrator', 'entries', 'hubMode', 'orchestratorEfforts', 'orchestratorLabels', 'orchestratorProviders', 'patchStatus', 'roleCounts', 'selectedModelId']);

    const clearRes = await clearHandler(validEvent);
    assert.equal(clearRes.ok, true);
    assert.deepEqual(clearRes.value.entries, []);
    assert.equal(getRouteTelemetrySnapshot().entries.length, 0);
  } finally {
    try { embedded?.detachHost(); } catch { /* ignore */ }
    Module._load = originalLoad;
    delete require.cache[embeddedPath];
    void routerModule;
  }
});
test('Role Thinking effort POST /__agava_hub__/orchestrator persists and applies orchestratorEffort/executorEffort to Custom API and stock requests', async t => {
  t.after(() => { clearRouteTelemetry(); setPatchStatusProvider(null); routerRef?.setHubMode?.({ mode: 'direct' }); });
  let routerRef = null;
  clearRouteTelemetry();

  const googleGenCalls = [];
  const google = await httpServer(t, async (req, res) => {
    const raw = (await readRaw(req)).toString('utf8');
    if (req.url === '/v1internal:fetchAvailableModels') {
      sendJson(res, structuredClone(GOOGLE_CATALOG));
      return;
    }
    googleGenCalls.push({ url: req.url, body: JSON.parse(raw) });
    sendJson(res, { response: { candidates: [{ content: { role: 'model', parts: [{ text: 'OK' }] }, finishReason: 'STOP' }] } });
  });

  const customOrchCalls = [];
  const customOrch = await httpServer(t, async (req, res) => {
    const body = JSON.parse((await readRaw(req)).toString('utf8'));
    customOrchCalls.push(body);
    sendJson(res, { choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } });
  });
  const customExecCalls = [];
  const customExec = await httpServer(t, async (req, res) => {
    const body = JSON.parse((await readRaw(req)).toString('utf8'));
    customExecCalls.push(body);
    sendJson(res, { choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } });
  });

  const models = [
    {
      id: 'dsorch001', slot: 581, thinkingSlots: { low: 591, medium: 592, high: 593, max: 594 },
      thinkingLevels: ['low', 'medium', 'high', 'max'],
      label: 'DeepSeek V4 Flash', profileName: 'Cheap', model: 'deepseek-v4.1-flash-1214',
      baseUrl: `${customOrch.origin}/v1`, apiKey: 'sk-orch', apiMode: 'chat',
      contextWindow: 128000, maxOutputTokens: 8192, enabled: true, enabledInSelector: true,
      allowAsOrchestrator: true, allowAsExecutor: true, roles: ['chat', 'orchestrator', 'executor'],
    },
    {
      id: 'kimiorch2', slot: 582, label: 'Kimi K3.2 Flash', profileName: 'Cheap',
      model: 'kimi-k3.2-flash', baseUrl: `${customExec.origin}/v1`, apiKey: 'sk-exec', apiMode: 'chat',
      contextWindow: 128000, maxOutputTokens: 8192, enabled: true, enabledInSelector: true,
      allowAsOrchestrator: false, allowAsExecutor: true, roles: ['chat', 'executor'],
    },
  ];

  let orchState = validateOrchestratorSettings({
    enabled: true, routeLogEnabled: false,
    orchestratorModelId: 'dsorch001', orchestratorEffort: 'medium',
    executorModelId: 'kimiorch2', executorEffort: 'low', reasoningEffort: 'low',
  }, { tolerant: true });

  const router = await startRouter({
    loadModels: () => models,
    cloudOrigin: google.origin,
    genaiOrigin: google.origin,
    orchestratorConfig: () => orchState,
    saveOrchestratorConfig: (patch) => {
      orchState = validateOrchestratorSettings({ ...orchState, ...patch }, { tolerant: true });
      return orchState;
    },
    googlePromptConfig: () => ({ enabled: false, capture: false }),
    bypassConfig: { proxyEnabled: false },
    uiTrigger: { token: HUB_TOKEN },
  });
  routerRef = router;
  t.after(router.close);
  t.after(() => { try { router.setHubMode({ mode: 'direct' }); } catch {} });
  router.setHubMode({ mode: 'orchestrator' });

  const routerPort = Number(new URL(router.cloudUrl).port);
  const postRes = await rawHttp(routerPort, {
    method: 'POST',
    path: `/agava-hub/${HUB_TOKEN}/orchestrator`,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ orchestratorEffort: 'max', executorEffort: 'high' }),
  });
  assert.equal(postRes.status, 200);
  assert.equal(postRes.json.orchestrator.orchestratorEffort, 'max');
  assert.equal(postRes.json.orchestrator.executorEffort, 'high');
  assert.equal(orchState.orchestratorEffort, 'max');
  assert.equal(orchState.executorEffort, 'high');
  assert.equal(orchState.reasoningEffort, 'high', 'reasoningEffort synced with executorEffort');

  const headers = { 'content-type': 'application/json', authorization: 'Bearer google-oauth-token' };
  const catRes = await fetch(`${router.cloudUrl}/v1internal:fetchAvailableModels`, { method: 'POST', headers, body: '{}' });
  await catRes.json();

  // 1) Executor hop on Hydrogen native slot -> custom executor receives executorEffort ('high') in reasoning_effort.
  const execRes = await fetch(`${router.cloudUrl}/v1internal:generateContent`, {
    method: 'POST', headers, body: googleBody('MODEL_PLACEHOLDER_M525', 'EXEC_EFFORT_OVERRIDE_TEST'),
  });
  assert.equal(execRes.status, 200);
  await execRes.json();
  assert.equal(customExecCalls.length, 1, 'Custom executor target called');
  assert.equal(customExecCalls[0].reasoning_effort, 'high', 'Custom executor receives executorEffort=high in reasoning_effort');

  // 2) Planner hop on orchestrator slot -> custom orchestrator receives orchestratorEffort ('max').
  const orchRes = await fetch(`${router.cloudUrl}/v1internal:generateContent`, {
    method: 'POST', headers, body: googleBody('gemini-pro-orchestrator-neon', 'ORCH_EFFORT_SLOT_TEST'),
  });
  assert.equal(orchRes.status, 200);
  await orchRes.json();
  assert.equal(customOrchCalls.length, 1, 'Custom orchestrator target called');
  assert.equal(customOrchCalls[0].reasoning_effort, 'max', 'Custom orchestrator receives orchestratorEffort=max in reasoning_effort');

  // 3) Stock orchestrator target rewritten with effort suffix from orchestratorEffort.
  orchState = validateOrchestratorSettings({
    ...orchState,
    orchestratorModelId: 'gemini-4-neon',
    orchestratorEffort: 'high',
  }, { tolerant: true });
  googleGenCalls.length = 0;
  const nativeOrchRes = await fetch(`${router.cloudUrl}/v1internal:generateContent`, {
    method: 'POST', headers, body: googleBody('gemini-pro-orchestrator-neon', 'NATIVE_ORCH_EFFORT_TEST'),
  });
  assert.equal(nativeOrchRes.status, 200);
  await nativeOrchRes.json();
  assert.equal(googleGenCalls.length, 1);
  assert.equal(googleGenCalls[0].body.model, 'gemini-4-neon-high', 'Stock orchestrator target rewritten with chosen effort suffix (-high)');
});
