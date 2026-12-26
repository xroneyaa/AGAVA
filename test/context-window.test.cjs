'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const path = require('node:path');

const { validateModel, MAX_CONTEXT_WINDOW } = require('../src/core/config.cjs');
const { mergeCatalog, computeEffectiveOrchestratorWindow } = require('../src/core/protocol.cjs');
const { startRouter, getRouteTelemetrySnapshot, clearRouteTelemetry, resetHubMode } = require('../src/core/router.cjs');
const { createRoutingLogger } = require('../src/core/orchestrator.cjs');
const AgavaRouteVisualizer = require('../src/core/ui/route-visualizer.js');
const { parse, settle } = require('./helpers/desktop-dom.cjs');

const ckptEntry = (maxTokens, limit, extra = {}) => ({
  maxTokens,
  maxOutputTokens: 32768,
  modelExperiments: {
    experiments: {
      CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
        stringValue: JSON.stringify({ max_token_limit: String(limit), token_threshold: '50000', max_output_tokens: '32768', ...extra }),
      },
    },
  },
});

const baseCatalog = () => ({
  models: {
    'gemini-4-neon-high': { displayName: 'Gemini 4 Neon (High)', model: 'MODEL_PLACEHOLDER_M532', ...ckptEntry(1048576, 512000) },
    'gemini-4-hydrogen-high': { displayName: 'Gemini 4 Hydrogen (High)', model: 'MODEL_PLACEHOLDER_M525', ...ckptEntry(1048576, 512000) },
    'gemini-pro-orchestrator-neon': { displayName: 'Orchestrator (Neon)', model: 'MODEL_PLACEHOLDER_M537', ...ckptEntry(1048576, 512000) },
    'gemini-pro-orchestrator': { displayName: 'Orchestrator', model: 'MODEL_PLACEHOLDER_M667', ...ckptEntry(1048576, 512000) },
  },
  agentModelSorts: [{ groups: [{ modelIds: ['gemini-4-neon-high', 'gemini-4-hydrogen-high', 'gemini-pro-orchestrator-neon'] }] }],
});

const customModel = (over = {}) => ({
  id: 'kimi001', slot: 585, model: 'kimi-k3.2-flash', label: 'Kimi K3.2 Flash',
  contextWindow: 1000000, maxOutputTokens: 64000, enabled: true,
  enabledInSelector: true, allowAsOrchestrator: true, allowAsExecutor: true,
  thinkingLevels: ['low', 'high', 'max'], ...over,
});

function readCheckpointLimit(entry) {
  return JSON.parse(entry.modelExperiments.experiments.CASCADE_USE_EXPERIMENT_CHECKPOINTER.stringValue).max_token_limit;
}

test('validateModel allows contextWindow up to 10M, detectedContextWindow round-trip and rejects >10M', () => {
  assert.equal(MAX_CONTEXT_WINDOW, 10000000);
  for (const cw of [128000, 500000, 1000000, 2000000, 10000000]) {
    const m = validateModel({ model: 'test/m', contextWindow: cw, maxOutputTokens: 4096 }, undefined, 1);
    assert.equal(m.contextWindow, cw);
    assert.equal(Object.prototype.hasOwnProperty.call(m, 'detectedContextWindow'), false);
  }
  const withDet = validateModel({ model: 'test/m', contextWindow: 500000, detectedContextWindow: 1000000, maxOutputTokens: 8192 }, undefined, 2);
  assert.equal(withDet.contextWindow, 500000);
  assert.equal(withDet.detectedContextWindow, 1000000);
  const preserved = validateModel({ model: 'test/m', contextWindow: 1000000, maxOutputTokens: 8192 }, withDet, 2);
  assert.equal(preserved.detectedContextWindow, 1000000);
  assert.throws(() => validateModel({ model: 'test/m', contextWindow: 10000001, maxOutputTokens: 4096 }, undefined, 1), /Context window/);
  assert.throws(() => validateModel({ model: 'test/m', contextWindow: 1000000, detectedContextWindow: 10000001, maxOutputTokens: 4096 }, undefined, 1), /Detected context window/);
});

test('mergeCatalog with options.orchestrator computes pair min window and manual contextWindowLimit override', () => {
  const kimi = customModel({ id: 'kimi001', contextWindow: 1000000 });
  const ds = customModel({ id: 'ds001', slot: 586, model: 'deepseek-v4', label: 'DeepSeek V4', contextWindow: 1000000, thinkingLevels: [] });

  // Kimi custom entry maxTokens is 1,000,000 (no 256k clamp on custom catalog entries).
  const mergedKimi = mergeCatalog(baseCatalog(), allocate([kimi]), { orchestrator: { orchestratorModelId: 'bridge-kimi001', executorModelId: '' } });
  assert.equal(mergedKimi.models['bridge-kimi001'].maxTokens, 1000000);
  assert.equal(mergedKimi.models['bridge-kimi001-high'].maxTokens, 1000000);

  // Neon (512k from checkpoint) + Kimi (1M) -> min = 512k.
  const stockPlusKimi = mergeCatalog(baseCatalog(), allocate([kimi]), {
    orchestrator: { orchestratorModelId: 'gemini-4-neon', executorModelId: 'bridge-kimi001', contextWindowLimit: 0 },
  });
  assert.equal(stockPlusKimi.models['gemini-pro-orchestrator-neon'].maxTokens, 512000);
  assert.equal(readCheckpointLimit(stockPlusKimi.models['gemini-pro-orchestrator-neon']), '512000');
  const info1 = computeEffectiveOrchestratorWindow(baseCatalog(), allocate([kimi]), { orchestratorModelId: 'gemini-4-neon', executorModelId: 'bridge-kimi001' });
  assert.equal(info1.orchestratorWindow, 512000);
  assert.equal(info1.executorWindow, 1000000);
  assert.equal(info1.effectiveWindow, 512000);

  // Kimi (1M) + DeepSeek (1M) -> 1M.
  const both1M = mergeCatalog(baseCatalog(), allocate([kimi, ds]), {
    orchestrator: { orchestratorModelId: 'bridge-kimi001', executorModelId: 'bridge-ds001', contextWindowLimit: 0 },
  });
  assert.equal(both1M.models['gemini-pro-orchestrator-neon'].maxTokens, 1000000);
  assert.equal(readCheckpointLimit(both1M.models['gemini-pro-orchestrator-neon']), '1000000');
  assert.equal(readCheckpointLimit(both1M.models['gemini-pro-orchestrator']), '1000000');

  // Manual limit 256k caps 1M pair to 256k.
  const manual256 = mergeCatalog(baseCatalog(), allocate([kimi, ds]), {
    orchestrator: { orchestratorModelId: 'bridge-kimi001', executorModelId: 'bridge-ds001', contextWindowLimit: 256000 },
  });
  assert.equal(manual256.models['gemini-pro-orchestrator-neon'].maxTokens, 256000);
  assert.equal(readCheckpointLimit(manual256.models['gemini-pro-orchestrator-neon']), '256000');

  // Without options.orchestrator: builtin orchestrator entry untouched byte-for-byte.
  const orig = baseCatalog();
  const origJson = JSON.stringify(orig.models['gemini-pro-orchestrator-neon']);
  const mergedNoOpts = mergeCatalog(orig, allocate([kimi]));
  assert.equal(JSON.stringify(mergedNoOpts.models['gemini-pro-orchestrator-neon']), origJson);
});

function allocate(models) {
  // Deterministic test slot/thinkingSlots assignment without needing real catalog slot allocator.
  return models.map((m, i) => ({
    ...m,
    thinkingSlots: m.thinkingSlots || { low: 700 + i * 10, high: 701 + i * 10, max: 702 + i * 10 },
  }));
}

async function httpServer(t, handler) {
  const app = http.createServer(handler);
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => new Promise(resolve => { app.close(resolve); app.closeAllConnections(); }));
  return { origin: `http://127.0.0.1:${app.address().port}`, server: app };
}

test('router records context_length_exceeded telemetry/log hint and forwards 500KB prompts intact', async t => {
  t.after(() => { resetHubMode(); clearRouteTelemetry(); });
  resetHubMode();
  clearRouteTelemetry();

  const received = [];
  const provider = await httpServer(t, async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    received.push(body);
    if (body.__forceCtxError || JSON.stringify(body).includes('FORCE_CTX_ERROR')) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'context_length_exceeded', message: 'Maximum context length exceeded for this model' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK_BIG' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }));
  });

  const fs = require('node:fs');
  const os = require('node:os');
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-ctx-route-log-'));
  t.after(() => fs.rmSync(logDir, { recursive: true, force: true }));
  const fileLogger = createRoutingLogger({ directory: logDir, enabled: true });
  const capturedLogs = [];
  const routeLogger = { log(entry) { capturedLogs.push(entry); fileLogger.log(entry); } };

  const model = customModel({
    id: 'ctxmod01', slot: 590, label: 'BigCtx Model', profileName: 'BigProvider',
    baseUrl: `${provider.origin}/v1`, apiKey: 'sk-test', apiMode: 'chat',
    contextWindow: 1000000, maxOutputTokens: 8192, thinkingLevels: [],
  });
  const router = await startRouter({
    loadModels: () => [model],
    cloudOrigin: provider.origin,
    genaiOrigin: provider.origin,
    orchestratorConfig: () => ({ enabled: false, routeLogEnabled: true }),
    routeLogger,
    googlePromptConfig: () => ({ enabled: false, capture: false }),
    bypassConfig: { proxyEnabled: false },
  });
  t.after(router.close);

  const headers = { 'content-type': 'application/json', authorization: 'Bearer tok' };

  // 1) 500 KB prompt passes through to provider intact.
  const bigMarker = 'X'.repeat(500 * 1024);
  const bigRes = await fetch(`${router.cloudUrl}/v1internal:generateContent`, {
    method: 'POST', headers,
    body: JSON.stringify({ model: 'bridge-ctxmod01', request: { contents: [{ role: 'user', parts: [{ text: bigMarker }] }] } }),
  });
  assert.equal(bigRes.status, 200, await bigRes.text());
  assert.equal(received.length, 1);
  const promptMsg = received[0].messages.find(m => typeof m.content === 'string' && m.content.includes('XXXX'));
  assert.ok(promptMsg && promptMsg.content.length >= 500 * 1024, `500KB prompt intact (got length ${promptMsg?.content.length})`);

  // 2) Context-length HTTP 400 error -> normalized 400, telemetry errorCode/errorHint and route log fields.
  clearRouteTelemetry();
  capturedLogs.length = 0;
  const errRes = await fetch(`${router.cloudUrl}/v1internal:generateContent`, {
    method: 'POST', headers,
    body: JSON.stringify({ model: 'bridge-ctxmod01', request: { contents: [{ role: 'user', parts: [{ text: 'FORCE_CTX_ERROR' }] }] } }),
  });
  assert.equal(errRes.status, 400);
  await errRes.json();

  const snap = getRouteTelemetrySnapshot();
  const errEntry = snap.entries.find(e => e.errorCode === 'context_length_exceeded');
  assert.ok(errEntry, `telemetry entry has context_length_exceeded (got ${JSON.stringify(snap.entries)})`);
  assert.ok(errEntry.errorHint.length > 0 && errEntry.errorHint.includes('Context Window'));
  assert.equal(errEntry.httpStatus, 400);
  assert.equal(errEntry.status, 'error');

  const loggedErr = capturedLogs.find(l => l.errorCode === 'context_length_exceeded');
  assert.ok(loggedErr, 'routeLogger received errorCode context_length_exceeded');
  assert.ok(loggedErr.errorHint && loggedErr.errorHint.includes('Context Window'));

  // Verify JSONL routing log whitelist also persists errorCode/errorHint.
  const files = fs.readdirSync(logDir).filter(f => f.endsWith('.jsonl'));
  assert.equal(files.length, 1);
  const jsonl = fs.readFileSync(path.join(logDir, files[0]), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.ok(jsonl.some(r => r.errorCode === 'context_length_exceeded' && typeof r.errorHint === 'string' && r.errorHint.length > 0), 'JSONL routing log contains errorCode and errorHint');
});

test('route-visualizer renders context_length_exceeded hint and errorHint tooltip in Russian and English', async () => {
  const document = parse('<html><body><div id="host"></div></body></html>');
  document.defaultView = null;
  const container = document.querySelector('#host');
  document.body.append(container);
  const snapshot = {
    entries: [{
      id: 'req-ctx-1', ts: 1735152000000, role: 'direct', roleSource: 'direct',
      requestedSlot: 'MODEL_PLACEHOLDER_M585', requestedRaw: 'MODEL_PLACEHOLDER_M585',
      resolvedModel: 'bridge-kimi', displayName: 'Kimi K3.2 Flash', providerName: 'CheapVibeCode',
      targetType: 'custom-api', provider: 'Custom API', status: 'error', httpStatus: 400, latencyMs: 120,
      errorCode: 'context_length_exceeded', errorHint: 'Context limit exceeded — lower Context Window for this model in AGAVA (F8).',
    }],
    configuredOrchestrator: 'gemini-4-neon',
    configuredExecutor: 'bridge-kimi',
    orchestratorLabels: { orchestrator: 'Gemini Neon', executor: 'Kimi K3.2 Flash' },
    patchStatus: { menu: 'active', settings: 'active' },
  };
  const bridge = { async getRouteTelemetry() { return snapshot; }, async clearRouteTelemetry() { return { ...snapshot, entries: [] }; } };
  const handle = AgavaRouteVisualizer.mount(container, { bridge, language: 'ru' });
  await handle.refresh();
  await settle();

  const hintEl = container.querySelector('.rv-hop-hint');
  assert.ok(hintEl, '.rv-hop-hint rendered');
  assert.equal(hintEl.textContent, 'Лимит контекста — снизьте окно в F8');
  const hop = container.querySelector('.rv-hop');
  assert.ok(hop.getAttribute('title').includes('Context Window'));

  handle.setLanguage('en');
  await settle();
  assert.equal(container.querySelector('.rv-hop-hint').textContent, 'Context limit — lower window in F8');
  handle.destroy();
});
