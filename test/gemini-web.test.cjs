'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');

const {
  ConfigStore,
  validateGeminiWebSettings,
} = require('../src/core/config.cjs');
const {
  SAFE_MODE_USAGE_CACHE_MS,
  FAST_MODE_USAGE_CACHE_MS,
  SAFE_MODE_ERROR_COOLDOWN_MS,
  abortableSleep,
  scanChromiumBrowsers,
  validateBrowserExecutable,
  GeminiBrowser,
  isNonModelMenuItem,
  FIND_MODEL_CANDIDATES_JS,
  MODEL_MENU_VALID_EXPR,
  READ_MODEL_ITEMS_EXPR,
  GEMINI_INSPECT_EXPR,
  GEMINI_CLICK_SEND_EXPR,
} = require('../src/core/gemini-web/browser.cjs');
const {
  readGeminiWebModelsCache,
  saveGeminiWebModelsCache,
  parseAgavaToolCalls,
  createToolCallStreamFilter,
  buildToolProtocolHeader,
  GeminiWebBridge,
} = require('../src/core/gemini-web/bridge.cjs');
const {
  SAFETY_PROFILES,
  SAFETY_PROFILE_NAMES,
  validateSafetySettings,
  resolveSafetyProfile,
  humanDelay,
  sleepWithAbort,
  abortableHumanDelay,
  detectSafetySignal,
  GeminiWebSafetyManager,
} = require('../src/core/gemini-web/safety.cjs');
const { mergeCatalog, allocateCatalogSlots, placeholder, slug } = require('../src/core/protocol.cjs');
const { startRouter, resetHubMode, getRouteTelemetrySnapshot, clearRouteTelemetry } = require('../src/core/router.cjs');

function makeMockFs(existingFiles = []) {
  const set = new Set(existingFiles.map(p => path.resolve(p).toLowerCase()));
  return {
    existsSync(p) { return set.has(path.resolve(p).toLowerCase()); },
    statSync(p) {
      if (!set.has(path.resolve(p).toLowerCase())) throw new Error('ENOENT');
      return { isFile: () => true };
    },
    readdirSync() { return ['135.0.7049.42']; },
    mkdirSync() {},
  };
}

function makeMockWebSocketClass(handler) {
  return class MockWebSocket {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      queueMicrotask(() => this._emit('open', {}));
    }
    addEventListener(name, fn, opts) {
      const list = this.listeners.get(name) || [];
      list.push({ fn, once: Boolean(opts && opts.once) });
      this.listeners.set(name, list);
    }
    _emit(name, payload) {
      const list = this.listeners.get(name) || [];
      const keep = [];
      for (const item of list) {
        item.fn(payload);
        if (!item.once) keep.push(item);
      }
      this.listeners.set(name, keep);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      Promise.resolve(handler(msg, this.url)).then(
        result => {
          queueMicrotask(() => this._emit('message', { data: JSON.stringify({ id: msg.id, result: result || {} }) }));
        },
        err => {
          queueMicrotask(() => this._emit('message', { data: JSON.stringify({ id: msg.id, error: { message: err?.message || String(err) } }) }));
        },
      );
    }
    close() {
      queueMicrotask(() => this._emit('close', {}));
    }
  };
}

function makeMockWinHelper() {
  return { send: async () => 'OK 0 0 0 100 100', quit() {} };
}

function makeMockFetch({ pageUrl = 'https://gemini.google.com/app' } = {}) {
  return async url => {
    const u = String(url);
    if (u.endsWith('/json/version')) {
      return { ok: true, status: 200, json: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/browser/mock' }) };
    }
    if (u.endsWith('/json/list')) {
      return { ok: true, status: 200, json: async () => ([{ id: 'page-1', type: 'page', url: pageUrl, webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/1' }]) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
}

test('validateGeminiWebSettings defaults safeMode=true and validates fields strictly', () => {
  const def = validateGeminiWebSettings(undefined);
  assert.equal(def.enabled, false);
  assert.equal(def.safeMode, true);
  assert.equal(def.cdpPort, 9333);
  assert.equal(validateGeminiWebSettings({ safeMode: false }).safeMode, false);
  assert.equal(validateGeminiWebSettings({ safeMode: true }).safeMode, true);
  assert.throws(() => validateGeminiWebSettings({ safeMode: 'yes' }), /boolean/i);
  assert.throws(() => validateGeminiWebSettings({ cdpPort: 80 }), /port/i);
  assert.equal(validateGeminiWebSettings({ safeMode: 'bad' }, { tolerant: true }).safeMode, false);
});

test('scanChromiumBrowsers deduplicates installed browsers and validateBrowserExecutable warns on non-Chromium', () => {
  const pf = 'C:\\Program Files';
  const pf86 = 'C:\\Program Files (x86)';
  const local = 'C:\\Users\\Demo\\AppData\\Local';
  const chromePath = path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe');
  const edgePath = path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
  const bravePath = path.join(local, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe');
  const fsImpl = makeMockFs([chromePath, edgePath, bravePath]);

  const found = scanChromiumBrowsers({
    fsImpl,
    env: { ProgramFiles: pf, 'ProgramFiles(x86)': pf86, LOCALAPPDATA: local },
    skipRegistry: true,
  });
  assert.equal(found.length, 3);
  assert.deepEqual(found.map(b => b.id).sort(), ['brave', 'chrome', 'edge']);
  assert.ok(found.every(b => b.version === '135.0.7049.42'));

  for (const exe of ['C:\\Program Files\\Mozilla Firefox\\firefox.exe', 'C:\\Apps\\librewolf.exe', 'C:\\Apps\\zen.exe']) {
    const check = validateBrowserExecutable(exe, { fsImpl: makeMockFs([exe]) });
    assert.equal(check.ok, false);
    assert.equal(check.nonChromium, true);
    assert.match(check.warning, /not Chromium-based|CDP/i);
  }
  const missing = validateBrowserExecutable('C:\\Missing\\chrome.exe', { fsImpl: makeMockFs([]) });
  assert.equal(missing.ok, false);
  assert.equal(missing.missing, true);
});

test('discoverModels() handles unlocked with Extra High, unlocked without efforts, and locked Carbon; cache + resolvedModels exclude locked', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-gweb-disc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const menuModels = [
    { webName: 'Gemini Neon', label: 'Gemini Neon', locked: false, lockReason: '', selected: true, x: 100, y: 100 },
    { webName: 'Fast', label: 'Fast', locked: false, lockReason: '', selected: false, x: 100, y: 140 },
    { webName: 'Gemini Carbon', label: 'Gemini Carbon', locked: true, lockReason: 'upgrade_required', selected: false, x: 100, y: 180 },
  ];
  let activeModel = 'Gemini Neon';
  const sleeps = [];
  let rngIdx = 0;
  const rngSeq = [0.0, 0.5, 1.0];

  let menuOpenState = false;
  const wsHandler = msg => {
    if (msg.method === 'Input.dispatchMouseEvent' && msg.params?.type === 'mousePressed') {
      if (msg.params.x === 80 && msg.params.y === 40) menuOpenState = !menuOpenState;
      else if (msg.params.x === 100 && msg.params.y === 140) { activeModel = 'Fast'; menuOpenState = false; }
      else if (msg.params.x === 100 && msg.params.y === 100) { activeModel = 'Gemini Neon'; menuOpenState = false; }
      else if (msg.params.x === 180 && msg.params.y === 110) menuOpenState = true;
    }
    if (msg.method === 'Input.dispatchKeyEvent' && msg.params?.type === 'keyDown' && msg.params.key === 'Escape') {
      menuOpenState = false;
    }
    if (msg.method === 'Runtime.evaluate') {
      const expr = String(msg.params?.expression || '');
      if (expr.includes('const isLogin')) return { result: { value: { url: 'https://gemini.google.com/app', isLogin: false, ready: true } } };
      if (expr.includes('const b = (') && expr.includes('getBoundingClientRect')) {
        if (expr.includes(')[0]')) return { result: { value: { x: 80, y: 40 } } };
        return { result: { value: null } };
      }
      if (expr.includes('/*agava:model-menu-valid*/')) return { result: { value: menuOpenState } };
      if (expr.includes('/*agava:visible-menu-open*/')) return { result: { value: menuOpenState } };
      if (expr.includes('/*agava:read-model-items*/')) {
        const items = menuModels.map(m => ({ ...m, selected: m.webName === activeModel }));
        return { result: { value: { items, prevSelected: activeModel, menuOpen: true } } };
      }
      if (expr.includes('/*agava:find-model-item*/')) {
        if (expr.toLowerCase().includes('"fast"')) return { result: { value: { already: activeModel === 'Fast', x: 100, y: 140 } } };
        return { result: { value: { already: activeModel === 'Gemini Neon', x: 100, y: 100 } } };
      }
      if (expr.includes('/*agava:find-effort-trigger*/')) {
        return { result: { value: activeModel === 'Gemini Neon' && menuOpenState ? { x: 180, y: 110, controlsId: 'sub-1' } : null } };
      }
      if (expr.includes('/*agava:read-sub-efforts*/')) {
        return { result: { value: activeModel === 'Gemini Neon' ? ['Low', 'Medium', 'High', 'Extra High'] : [] } };
      }
      if (expr.includes('aria-checked')) return { result: { value: null } };
    }
    return {};
  };

  const browser = new GeminiBrowser(path.join(dir, 'profile'), {
    safeMode: true,
    winHelper: makeMockWinHelper(),
    fetchImpl: makeMockFetch(),
    WebSocketImpl: makeMockWebSocketClass(wsHandler),
    sleepImpl: async ms => { sleeps.push(ms); },
    rng: () => rngSeq[(rngIdx++) % rngSeq.length],
  });
  const bridge = new GeminiWebBridge({ dataDir: dir, browser, getConfig: () => ({ enabled: true, safeMode: true, cdpPort: 9333 }) });
  const synced = await bridge.syncModels();
  assert.equal(synced.ok, true);
  assert.equal(synced.models.length, 3);

  const neon = synced.models.find(m => m.label === 'Gemini Neon');
  const fast = synced.models.find(m => m.label === 'Fast');
  const carbon = synced.models.find(m => m.label === 'Gemini Carbon');
  assert.deepEqual(neon.efforts, ['low', 'medium', 'high', 'extra_high']);
  assert.equal(neon.locked, false);
  assert.deepEqual(fast.efforts, []);
  assert.equal(fast.locked, false);
  assert.equal(carbon.locked, true);
  assert.equal(carbon.enabled, false);
  assert.deepEqual(carbon.efforts, []);
  assert.ok(sleeps.some(ms => ms >= 150 && ms <= 450), 'Safe mode adds 150–450ms click jitter in discoverModels');

  // Persisted to gemini-web-models.json and rejects enabling locked model.
  const cached = readGeminiWebModelsCache(dir);
  assert.equal(cached.models.length, 3);
  assert.throws(() => bridge.setModelEnabled(carbon.id, true), /locked/i);

  // ConfigStore.resolvedModels excludes locked Carbon and exposes Neon efforts + Fast empty efforts.
  const store = new ConfigStore({
    isEncryptionAvailable: () => true,
    encryptString: s => Buffer.from(s),
    decryptString: b => Buffer.from(b).toString(),
  }, dir);
  store.saveGeminiWeb({ enabled: true, safeMode: true, cdpPort: 9333 });
  const resolved = store.resolvedModels().filter(m => m.source === 'gemini-web');
  assert.equal(resolved.length, 2);
  assert.equal(resolved.some(m => /carbon/i.test(m.label)), false);
  const resNeon = resolved.find(m => /neon/i.test(m.label));
  const resFast = resolved.find(m => /fast/i.test(m.label));
  assert.deepEqual(resNeon.webEfforts, ['low', 'medium', 'high', 'extra_high']);
  assert.deepEqual(resFast.webEfforts, []);

  // Dynamic selectModel: extra_high picks effort, Fast with efforts:[] skips effort submenu.
  const evalExprs = [];
  let selMenuOpen = false;
  const selBrowser = new GeminiBrowser(path.join(dir, 'profile'), {
    safeMode: true,
    winHelper: makeMockWinHelper(),
    fetchImpl: makeMockFetch(),
    WebSocketImpl: makeMockWebSocketClass(msg => {
      if (msg.method === 'Input.dispatchMouseEvent' && msg.params?.type === 'mousePressed') {
        if (msg.params.x === 50 && msg.params.y === 40) selMenuOpen = !selMenuOpen;
        else selMenuOpen = false;
      }
      if (msg.method === 'Input.dispatchKeyEvent' && msg.params?.key === 'Escape') selMenuOpen = false;
      if (msg.method === 'Runtime.evaluate') {
        const expr = String(msg.params?.expression || '');
        evalExprs.push(expr);
        if (expr.includes('const isLogin')) return { result: { value: { isLogin: false, ready: true } } };
        if (expr.includes('const b = (') && expr.includes('getBoundingClientRect')) {
          if (expr.includes(')[0]')) return { result: { value: { x: 50, y: 40 } } };
          return { result: { value: null } };
        }
        if (expr.includes('/*agava:model-menu-valid*/') || expr.includes('/*agava:visible-menu-open*/')) return { result: { value: selMenuOpen } };
        if (expr.includes('/*agava:find-model-item*/')) return { result: { value: { already: false, x: 100, y: 100 } } };
        if (expr.includes('/*agava:find-effort-trigger*/')) return { result: { value: { x: 160, y: 110, controlsId: 'sub-eff' } } };
        if (expr.includes('/*agava:find-eff-option*/')) return { result: { value: { already: false, x: 220, y: 150 } } };
      }
      return {};
    }),
    sleepImpl: async () => {},
    rng: () => 0.4,
  });
  const pickedNeon = await selBrowser.selectModel(neon, 'extra_high');
  assert.equal(pickedNeon.ok, true);
  assert.equal(pickedNeon.effortPicked, true);
  assert.equal(pickedNeon.effort, 'extra_high');

  evalExprs.length = 0;
  const pickedFast = await selBrowser.selectModel(fast, 'high');
  assert.equal(pickedFast.ok, true);
  assert.equal(pickedFast.effortPicked, false);
  assert.equal(pickedFast.effort, '');
  assert.equal(evalExprs.some(e => e.includes('/*agava:find-effort-trigger*/')), false, 'Effort submenu skipped when efforts is []');
});

test('Safe mode: adaptive cooldowns, tool-call burst escalation, AbortSignal cancellation, UI jitter, /usage 10-min manual cache, error cooldown, and fast mode', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-gweb-safe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. Inter-request cooldowns + adaptive 5-10s pause on 4+ tool-call turns in 2 minutes.
  let now = 1_000_000;
  const bridgeSleeps = [];
  const toolCallsNext = { enabled: false };
  const fakeBrowser = {
    configure() {},
    async newChat() {},
    async navigateToChat() {},
    async selectModel() {},
    async sendAndWait() {
      now += 100;
      const text = toolCallsNext.enabled
        ? '<agava_tool_call>{"name":"read_file","arguments":{"path":"a.js"}}</agava_tool_call>'
        : 'ok';
      return { ok: true, text, url: 'https://gemini.google.com/app/safe-1' };
    },
    async status() { return { running: true, ready: true, isLogin: false }; },
    async getUsage() { return { ok: true, current: { remainingPct: 80 } }; },
    async close() {},
  };
  const bridge = new GeminiWebBridge({
    dataDir: dir,
    browser: fakeBrowser,
    getConfig: () => ({ enabled: true, safeMode: true, cdpPort: 9333 }),
    sleepImpl: async ms => { bridgeSleeps.push(ms); now += ms; },
    rng: () => 0.5, // midpoint -> 4250ms normal, 7500ms burst
    nowImpl: () => now,
  });

  await bridge.completeChat({ messages: [{ role: 'user', content: 't1' }] }, { conversationId: 'c1', roleKey: 'direct' });
  assert.equal(bridgeSleeps.length, 0, 'First turn has no prior cooldown');

  await bridge.completeChat({ messages: [{ role: 'user', content: 't2' }] }, { conversationId: 'c1', roleKey: 'direct' });
  assert.equal(bridgeSleeps.length, 1);
  assert.ok(bridgeSleeps[0] >= 2500 && bridgeSleeps[0] <= 6000, `Normal cooldown in [2500,6000]: ${bridgeSleeps[0]}`);

  toolCallsNext.enabled = true;
  for (let i = 0; i < 4; i++) {
    await bridge.completeChat(
      { messages: [{ role: 'user', content: `tool-${i}` }], tools: [{ function: { name: 'read_file' } }] },
      { conversationId: `ct-${i}`, roleKey: 'direct' },
    );
  }
  const beforeBurst = bridgeSleeps.length;
  await bridge.completeChat({ messages: [{ role: 'user', content: 'after-burst' }] }, { conversationId: 'c-after', roleKey: 'direct' });
  const burstDelay = bridgeSleeps[beforeBurst];
  assert.ok(burstDelay >= 5000 && burstDelay <= 10000, `Burst tool-call cooldown in [5000,10000]: ${burstDelay}`);

  // 2. AbortSignal cancels cooldown immediately with AbortError.
  const ac = new AbortController();
  let releaseSleep;
  const abortBridge = new GeminiWebBridge({
    dataDir: dir,
    browser: fakeBrowser,
    getConfig: () => ({ enabled: true, safeMode: true, cdpPort: 9333 }),
    sleepImpl: () => new Promise(resolve => { releaseSleep = resolve; }),
    rng: () => 0.5,
    nowImpl: () => now,
  });
  abortBridge._lastCompletedAt = now;
  const pending = abortBridge.completeChat(
    { messages: [{ role: 'user', content: 'cancel me' }] },
    { conversationId: 'c-abort', roleKey: 'direct', signal: ac.signal },
  );
  await Promise.resolve();
  ac.abort();
  await assert.rejects(pending, err => err && err.name === 'AbortError');
  if (releaseSleep) releaseSleep();

  // 3. abortableSleep with already-aborted signal rejects immediately.
  const pre = new AbortController();
  pre.abort();
  await assert.rejects(abortableSleep(5000, pre.signal), err => err && err.name === 'AbortError');

  // 4. sendAndWait pre-send delay in [800, 2200]ms (Safe mode) vs 160ms (Fast mode); no error retry + 30s cooldown on banner.
  const sendSleeps = [];
  let bannerMode = false;
  let inspectCount = 0;
  let clickSendCount = 0;
  const sendWs = makeMockWebSocketClass(msg => {
    if (msg.method === 'Runtime.evaluate') {
      const expr = String(msg.params?.expression || '');
      if (expr.includes('const isLogin')) {
        inspectCount += 1;
        if (bannerMode) {
          return { result: { value: { url: 'https://gemini.google.com/app', isLogin: false, ready: true, errorText: 'Too many requests. Rate limit exceeded.', generating: false, responseCount: 0, lastText: '' } } };
        }
        return {
          result: {
            value: {
              url: 'https://gemini.google.com/app/x', isLogin: false, ready: true, errorText: '',
              generating: false, responseCount: inspectCount >= 2 ? 1 : 0, lastText: inspectCount >= 2 ? 'Hello back' : '', inputLen: 0,
            },
          },
        };
      }
      if (expr.includes('execCommand("delete")')) return { result: { value: true } };
      if (expr.includes('GEMINI_CLICK_SEND') || expr.includes('send-button')) {
        clickSendCount += 1;
        return { result: { value: true } };
      }
    }
    return {};
  });

  const safeBrowser = new GeminiBrowser(path.join(dir, 'p-safe'), {
    safeMode: true,
    winHelper: makeMockWinHelper(),
    fetchImpl: makeMockFetch(),
    WebSocketImpl: sendWs,
    sleepImpl: async ms => { sendSleeps.push(ms); now += ms; },
    rng: () => 0.5, // midpoint -> 1500ms pre-send
    nowImpl: () => now,
  });
  await safeBrowser.sendAndWait('hi safe', { pollIntervalMs: 500 });
  assert.ok(sendSleeps.includes(1500), `Expected 1500ms safe pre-send delay, got ${JSON.stringify(sendSleeps)}`);
  assert.equal(clickSendCount, 1);

  // Error banner in Safe mode -> throws immediately without retrying and sets 30s cooldown on bridge.
  bannerMode = true;
  clickSendCount = 0;
  const errCooldownSleeps = [];
  const errBridge = new GeminiWebBridge({
    dataDir: dir,
    browser: safeBrowser,
    getConfig: () => ({ enabled: true, safeMode: true, cdpPort: 9333, safety: { profile: 'custom', circuitBreakerEnabled: false } }),
    sleepImpl: async ms => { errCooldownSleeps.push(ms); now += ms; },
    rng: () => 0.5,
    nowImpl: () => now,
  });
  await assert.rejects(
    errBridge.completeChat({ messages: [{ role: 'user', content: 'trigger banner' }] }, { conversationId: 'c-err' }),
    err => err && err.code === 'EGEMINIWEBRATELIMIT' && err.isBannerError === true,
  );
  assert.equal(clickSendCount, 0, 'Banner error prevents sending / retrying');
  assert.ok(errBridge._errorCooldownUntil >= now + SAFE_MODE_ERROR_COOLDOWN_MS, '30s local cooldown armed');
  bannerMode = false;
  inspectCount = 0;
  const afterCooldownBrowser = {
    configure() {},
    async newChat() {},
    async navigateToChat() {},
    async selectModel() {},
    async sendAndWait() { return { ok: true, text: 'recovered', url: 'https://gemini.google.com/app/ok' }; },
    async close() {},
  };
  errBridge.browser = afterCooldownBrowser;
  errCooldownSleeps.length = 0;
  await errBridge.completeChat({ messages: [{ role: 'user', content: 'after cooldown' }] }, { conversationId: 'c-err2' });
  assert.ok(errCooldownSleeps.some(ms => ms >= SAFE_MODE_ERROR_COOLDOWN_MS), `Expected 30s error cooldown wait, got ${JSON.stringify(errCooldownSleeps)}`);

  // 5. getUsage() in Safe mode: skipped when manual=false, caches 10 minutes on manual=true.
  let usageFetches = 0;
  const usageBrowser = new GeminiBrowser(path.join(dir, 'p-usage'), {
    safeMode: true,
    winHelper: makeMockWinHelper(),
    fetchImpl: makeMockFetch(),
    WebSocketImpl: makeMockWebSocketClass(msg => {
      if (msg.method === 'Target.createTarget') { usageFetches += 1; return { targetId: 't-usage' }; }
      if (msg.method === 'Target.attachToTarget') return { sessionId: 's-usage' };
      if (msg.method === 'Runtime.evaluate') {
        return { result: { value: { ready: true, plan: 'Google AI Pro', current: { found: true, usedPct: 20, leftPct: 80 }, weekly: { found: true, usedPct: 10, leftPct: 90 } } } };
      }
      return {};
    }),
    sleepImpl: async () => {},
    nowImpl: () => now,
  });

  const bgSkip = await usageBrowser.getUsage({ manual: false });
  assert.equal(bgSkip.skipped, true);
  assert.equal(usageFetches, 0, 'Safe mode blocks background /usage fetch');

  const u1 = await usageBrowser.getUsage({ manual: true });
  assert.equal(u1.ok, true);
  assert.equal(usageFetches, 1);

  now += SAFE_MODE_USAGE_CACHE_MS - 1000;
  const u2 = await usageBrowser.getUsage({ manual: true });
  assert.equal(u2.cached, true);
  assert.equal(usageFetches, 1, 'Safe mode keeps /usage cache for 10 minutes');

  now += 2000;
  const u3 = await usageBrowser.getUsage({ manual: true });
  assert.equal(u3.cached, undefined);
  assert.equal(usageFetches, 2, 'Refreshes after 10 minutes');

  // 6. Fast mode (safeMode=false): no inter-request cooldown, 160ms pre-send delay, 60s /usage cache.
  const fastSleeps = [];
  const fastBridge = new GeminiWebBridge({
    dataDir: dir,
    browser: fakeBrowser,
    getConfig: () => ({ enabled: true, safeMode: false, cdpPort: 9333 }),
    sleepImpl: async ms => { fastSleeps.push(ms); },
    rng: () => 0.9,
    nowImpl: () => now,
  });
  await fastBridge.completeChat({ messages: [{ role: 'user', content: 'f1' }] }, { conversationId: 'cf' });
  await fastBridge.completeChat({ messages: [{ role: 'user', content: 'f2' }] }, { conversationId: 'cf' });
  assert.equal(fastSleeps.length, 0, 'Fast mode skips inter-request cooldown');

  const fastSendSleeps = [];
  inspectCount = 0;
  const fastBrowser = new GeminiBrowser(path.join(dir, 'p-fast'), {
    safeMode: false,
    winHelper: makeMockWinHelper(),
    fetchImpl: makeMockFetch(),
    WebSocketImpl: sendWs,
    sleepImpl: async ms => { fastSendSleeps.push(ms); now += ms; },
    rng: () => 0.9,
    nowImpl: () => now,
  });
  await fastBrowser.sendAndWait('hi fast', { pollIntervalMs: 500 });
  assert.ok(fastSendSleeps.includes(160), `Expected 160ms fast pre-send delay, got ${JSON.stringify(fastSendSleeps)}`);
  assert.equal(fastSendSleeps.some(ms => ms >= 800), false);

  usageBrowser.configure({ safeMode: false });
  now += FAST_MODE_USAGE_CACHE_MS + 1000;
  const uFast = await usageBrowser.getUsage({ manual: false });
  assert.equal(uFast.ok, true);
  assert.equal(usageFetches, 3, 'Fast mode allows /usage fetch after 60s cache');
});

test('Thread store isolates (conversationId, roleKey), sends incremental deltas, cleans up on deleteChat/pruneOrphaned, and deletes temp images', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-gweb-threads-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const calls = [];
  const fakeBrowser = {
    configure() {},
    async newChat() { calls.push(['newChat']); },
    async navigateToChat(url) { calls.push(['nav', url]); },
    async selectModel(spec, eff) { calls.push(['select', spec.id, eff]); },
    async sendAndWait(prompt, opts) {
      calls.push(['send', prompt, opts.attachments?.length || 0, opts.attachments?.map(f => fs.existsSync(f))]);
      const id = calls.filter(c => c[0] === 'newChat').length;
      return { ok: true, text: 'done', url: `https://gemini.google.com/app/thread-${id}` };
    },
    async close() { calls.push(['close']); },
  };
  const bridge = new GeminiWebBridge({
    dataDir: dir,
    browser: fakeBrowser,
    getConfig: () => ({ enabled: true, safeMode: false, cdpPort: 9333 }),
  });

  // Orchestrator thread & Executor thread for same conversationId stay distinct.
  await bridge.completeChat({ messages: [{ role: 'user', content: 'Plan step 1' }] }, { conversationId: 'conv-1', roleKey: 'orchestrator' });
  await bridge.completeChat({ messages: [{ role: 'user', content: 'Code step 1' }] }, { conversationId: 'conv-1', roleKey: 'executor' });
  assert.equal(bridge.getThread('conv-1', 'orchestrator').webUrl, 'https://gemini.google.com/app/thread-1');
  assert.equal(bridge.getThread('conv-1', 'executor').webUrl, 'https://gemini.google.com/app/thread-2');

  // Continuation sends ONLY incremental delta + image upload deleted immediately after.
  const imgData = 'data:image/png;base64,' + Buffer.from('fakepng').toString('base64');
  await bridge.completeChat({
    messages: [
      { role: 'user', content: 'Plan step 1' },
      { role: 'user', content: [{ type: 'text', text: 'Delta prompt' }, { type: 'image_url', image_url: { url: imgData } }] },
    ],
  }, { conversationId: 'conv-1', roleKey: 'orchestrator' });

  const lastSend = calls.filter(c => c[0] === 'send').at(-1);
  assert.equal(lastSend[1], 'Delta prompt');
  assert.equal(lastSend[2], 1);
  assert.deepEqual(lastSend[3], [true]);
  assert.equal(fs.existsSync(bridge.uploadsDir) ? fs.readdirSync(bridge.uploadsDir).length : 0, 0, 'Temp image deleted after send');

  // deleteChat removes both role entries.
  assert.equal(bridge.deleteChat('conv-1'), 2);
  assert.equal(bridge.getThread('conv-1', 'orchestrator'), null);
  assert.equal(bridge.getThread('conv-1', 'executor'), null);

  // pruneOrphaned respects grace period.
  bridge._chats['old-chat::direct'] = { conversationId: 'old-chat', roleKey: 'direct', webUrl: 'u', updatedAt: Date.now() - 10 * 60 * 1000 };
  bridge._chats['fresh-chat::direct'] = { conversationId: 'fresh-chat', roleKey: 'direct', webUrl: 'u', updatedAt: Date.now() };
  const pruned = bridge.pruneOrphaned(['keep-chat']);
  assert.equal(pruned.deleted, 1);
  assert.equal(pruned.skipped, 1);

  await bridge.close();
  assert.ok(calls.some(c => c[0] === 'close'));
});

test('parseAgavaToolCalls parses single/multiple envelopes and ignores markdown code fences & inline code', () => {
  const sample = [
    'Here is an example in a fence:',
    '```xml',
    '<agava_tool_call>{"name":"delete_all","arguments":{"confirm":true}}</agava_tool_call>',
    '```',
    'And inline `<agava_tool_call>{"name":"fake_inline","arguments":{}}</agava_tool_call>`.',
    'Now real calls:',
    '<agava_tool_call>{"name":"read_file","arguments":{"path":"src/a.js"}}</agava_tool_call>',
    '<agava_tool_call>{"name":"run_cmd","arguments":{"cmd":"npm test"}}</agava_tool_call>',
    '<agava_tool_call>{"name":"unknown_tool","arguments":{}}</agava_tool_call>',
  ].join('\n');

  const parsed = parseAgavaToolCalls(sample, ['read_file', 'run_cmd']);
  assert.equal(parsed.toolCalls.length, 2);
  assert.deepEqual(parsed.toolCalls.map(c => c.function.name), ['read_file', 'run_cmd']);
  assert.ok(parsed.visibleText.includes('delete_all'), 'Markdown code example kept as visible text');
  assert.equal(parsed.visibleText.includes('src/a.js'), false, 'Real tool envelope stripped from visible text');

  // Stream filter suppresses incomplete/live <agava_tool_call> tags.
  const filter = createToolCallStreamFilter();
  let streamed = '';
  streamed += filter.push('Hello <agava_');
  streamed += filter.push('tool_call>{"name":"read_file","arguments":{}}</agava_tool_call> world');
  streamed += filter.end();
  assert.equal(streamed, 'Hello  world');
});

test('Router integration: Orchestrator=Google Web + Executor=Custom API, Orchestrator=Custom API fallback slot, and inactive when disabled', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-gweb-router-'));
  const customHits = [];
  const nativeHits = [];
  const customServer = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const parsed = JSON.parse(body || '{}');
    customHits.push(parsed);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'cmpl-custom',
      object: 'chat.completion',
      model: parsed.model,
      choices: [{ index: 0, message: { role: 'assistant', content: `custom:${parsed.model}` }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }));
  });
  const nativeServer = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    nativeHits.push({ url: req.url, body });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'native' }] }, finishReason: 'STOP' }] }));
  });
  await Promise.all([
    new Promise(r => customServer.listen(0, '127.0.0.1', r)),
    new Promise(r => nativeServer.listen(0, '127.0.0.1', r)),
  ]);
  const customPort = customServer.address().port;
  const nativePort = nativeServer.address().port;

  const store = new ConfigStore({
    isEncryptionAvailable: () => true,
    encryptString: s => Buffer.from(s),
    decryptString: b => Buffer.from(b).toString(),
  }, dir);
  const profiles = store.save({
    name: 'TestAPI',
    baseUrl: `http://127.0.0.1:${customPort}/v1`,
    apiMode: 'chat',
    models: [
      { model: 'kimi-k3.2', label: 'Kimi K3.2', thinkingLevels: ['low', 'high'], reasoningEffort: 'high' },
      { model: 'deepseek-v4', label: 'DeepSeek V4', thinkingLevels: ['high'], reasoningEffort: 'high' },
    ],
  });
  const kimiId = profiles[0].models.find(m => m.model === 'kimi-k3.2').id;
  const dsId = profiles[0].models.find(m => m.model === 'deepseek-v4').id;

  saveGeminiWebModelsCache(dir, {
    syncedAt: Date.now(),
    models: [
      { id: 'gemini-web-gemini-neon', webName: 'Gemini Neon', label: 'Gemini Neon', locked: false, efforts: ['low', 'medium', 'high'], enabled: true },
      { id: 'gemini-web-gemini-carbon', webName: 'Gemini Carbon', label: 'Gemini Carbon', locked: true, lockReason: 'upgrade_required', efforts: [], enabled: false },
    ],
  });

  // Case 1: Disabled Google Web -> no web models in resolvedModels, browser never touched.
  store.saveGeminiWeb({ enabled: false, safeMode: true, cdpPort: 9333 });
  assert.equal(store.resolvedModels().some(m => m.source === 'gemini-web'), false);

  // Case 2: Orchestrator = Gemini Neon (Web) High + Executor = DeepSeek V4.
  store.saveGeminiWeb({ enabled: true, safeMode: false, cdpPort: 9333 });
  let orchCfg = {
    enabled: true,
    orchestratorModelId: 'bridge-gemini-web-gemini-neon',
    orchestratorEffort: 'high',
    executorModelId: `bridge-${dsId}`,
    executorEffort: 'high',
    executorSlot: 'gemini-4-hydrogen-high',
  };
  let webCalls = 0;
  const prevDir = process.env.AGAVA_DATA_DIR;
  process.env.AGAVA_DATA_DIR = dir;
  clearRouteTelemetry();
  resetHubMode();

  const uiToken = 'a'.repeat(48);
  const router = await startRouter({
    cloudOrigin: `http://127.0.0.1:${nativePort}`,
    genaiOrigin: `http://127.0.0.1:${nativePort}`,
    loadModels: () => store.resolvedModels(),
    orchestratorConfig: () => orchCfg,
    geminiWebConfig: () => store.readGeminiWeb(),
    bypassConfig: () => ({ proxyEnabled: false }),
    uiTrigger: { token: uiToken, onTrigger() {} },
  });

  t.after(async () => {
    await router.close().catch(() => {});
    customServer.closeAllConnections?.();
    nativeServer.closeAllConnections?.();
    customServer.close();
    nativeServer.close();
    if (prevDir === undefined) delete process.env.AGAVA_DATA_DIR; else process.env.AGAVA_DATA_DIR = prevDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const gwebBridge = router.getGeminiWebBridge();
  gwebBridge.browser = {
    configure() {},
    async newChat() {},
    async navigateToChat() {},
    async selectModel(spec, eff) { webCalls += 1; assert.equal(spec.webName, 'Gemini Neon'); assert.match(spec.label, /Gemini Neon/); assert.equal(eff, 'high'); },
    async sendAndWait() { return { ok: true, text: 'plan-from-web', url: 'https://gemini.google.com/app/plan-1' }; },
    async status() { return { running: true, ready: true, isLogin: false }; },
    async close() {},
  };

  const baseUrl = router.cloudUrl;
  const originBase = new URL(baseUrl).origin;
  const modeRes = await fetch(`${originBase}/agava-hub/${uiToken}/mode`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'orchestrator' }),
  });
  assert.equal(modeRes.status, 200, 'Hub mode set to orchestrator');
  const planRes = await fetch(`${baseUrl}/v1internal:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-4-neon-high', contents: [{ role: 'user', parts: [{ text: 'Make plan' }] }] }),
  });
  assert.equal(planRes.status, 200);
  const planJson = await planRes.json();
  const planCands = planJson.response?.candidates || planJson.candidates;
  assert.equal(planCands[0].content.parts[0].text, 'plan-from-web');
  assert.equal(webCalls, 1, '[PLAN] fallback slot routed to Google Web');
  assert.equal(nativeHits.length, 0, '[PLAN] did not leak to Google Native');

  const codeRes = await fetch(`${baseUrl}/v1internal:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-4-hydrogen-high', contents: [{ role: 'user', parts: [{ text: 'Write code' }] }] }),
  });
  assert.equal(codeRes.status, 200);
  assert.equal(customHits.at(-1).model, 'deepseek-v4', '[CODE] routed to Custom API Executor');

  const snap = getRouteTelemetrySnapshot(25);
  assert.ok(snap.entries.some(e => e.targetType === 'gemini-web' && e.providerName === 'Google Web' && e.role === 'orchestrator'));

  // Case 3: Orchestrator = Custom API (Kimi K3.2 · High) + Executor = DeepSeek V4.
  orchCfg = {
    enabled: true,
    orchestratorModelId: `bridge-${kimiId}`,
    orchestratorEffort: 'high',
    executorModelId: `bridge-${dsId}`,
    executorEffort: 'high',
    executorSlot: 'gemini-4-hydrogen-high',
  };
  const customPlanRes = await fetch(`${baseUrl}/v1internal:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-4-neon-high', contents: [{ role: 'user', parts: [{ text: 'Plan with Kimi' }] }] }),
  });
  assert.equal(customPlanRes.status, 200);
  assert.equal(customHits.at(-1).model, 'kimi-k3.2', '[PLAN] routed to external Custom API Orchestrator');
  assert.equal(nativeHits.length, 0, 'Zero leaks to Google Native');

  // Case 4: In direct mode, stock gemini-4-neon-high is NOT hijacked and reaches Google Native.
  const directModeRes = await fetch(`${originBase}/agava-hub/${uiToken}/mode`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'direct' }),
  });
  assert.equal(directModeRes.status, 200);
  const directRes = await fetch(`${baseUrl}/v1internal:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-4-neon-high', contents: [{ role: 'user', parts: [{ text: 'Direct Neon' }] }] }),
  });
  assert.equal(directRes.status, 200);
  assert.equal(nativeHits.length, 1, 'Direct stock Neon reaches Google Native without hijacking');
});

test('Fix A: model-picker candidates exclude +/upload/tools, openModelMenu falls back past attachment menu, blacklist and cache self-heal', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-gweb-fixa-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. Static blacklist coverage (RU + EN attachment/tools/system entries).
  const blacklist = [
    'Загрузить файлы', 'Добавить с Google Диска', 'Google Drive', 'Upload file', 'Add from Drive',
    'Import code', 'Импорт кода', 'Фото', 'Камера', 'Photo', 'Camera', 'Attach', 'Вложение',
    'Deep Research', 'Canvas', 'Создать изображение', 'Create image', 'Видео', 'Video',
    'Инструменты', 'Tools', 'Настройки', 'Settings', 'Справка', 'Help', 'Выйти', 'Sign out',
    'Скачать приложение', 'Download app',
  ];
  for (const item of blacklist) {
    assert.equal(isNonModelMenuItem(item), true, 'Blacklisted menu item rejected: ' + item);
  }
  for (const okLabel of ['Gemini Neon', 'Fast', 'Pro', 'Thinking', 'Gemini 3.5 Flash', 'Быстрая']) {
    assert.equal(isNonModelMenuItem(okLabel), false, 'Real model label allowed: ' + okLabel);
  }

  // 2. Evaluate FIND_MODEL_CANDIDATES_JS in a mock DOM with Neon model button, '+' and 'Загрузить файлы' buttons.
  const makeBtn = (text, attrs = {}, tag = 'BUTTON') => ({
    tagName: tag,
    innerText: text,
    textContent: text,
    getAttribute: k => (attrs[k] !== undefined ? attrs[k] : null),
    getBoundingClientRect: () => ({ width: 120, height: 32, left: 10, top: 20 }),
    querySelector: () => null,
  });
  const neonBtn = makeBtn('Neon ⌄', { 'data-test-id': 'bard-mode-menu-button', 'aria-label': 'Model picker' });
  const plusBtn = makeBtn('+', { 'aria-label': 'Add files' });
  const uploadBtn = makeBtn('Загрузить файлы', { 'aria-label': 'Upload files' });
  const toolsBtn = makeBtn('Инструменты', { 'aria-label': 'Tools' });
  const flashBtn = makeBtn('Flash', {});
  const allBtns = [plusBtn, uploadBtn, toolsBtn, flashBtn, neonBtn];
  const fakeDocument = {
    querySelectorAll(sel) {
      if (sel === 'button[data-test-id="bard-mode-menu-button"]') return [neonBtn];
      if (sel.includes('bard-mode-menu-button')) return [];
      if (sel.startsWith('button,')) return allBtns;
      return [];
    },
  };
  const vm = require('node:vm');
  const picked = vm.runInNewContext(FIND_MODEL_CANDIDATES_JS, { document: fakeDocument });
  assert.equal(picked[0], neonBtn, 'Composer model button (Neon) is first candidate');
  assert.equal(picked.includes(plusBtn), false, '"+" button excluded from model candidates');
  assert.equal(picked.includes(uploadBtn), false, 'Upload button excluded from model candidates');
  assert.equal(picked.includes(toolsBtn), false, 'Tools button excluded from model candidates');
  assert.ok(picked.includes(flashBtn), 'Flash text button included as fallback candidate');

  // 3. discoverModels(): candidate 0 opens attachment menu -> presses Escape -> candidate 1 opens real model menu.
  let openMenuKind = null; // null | 'attach' | 'model'
  const clickedPoints = [];
  const keyEvents = [];
  let escapes = 0;
  let lastCandidateIdx = -1;
  const wsHandler = msg => {
    if (msg.method === 'Input.dispatchMouseEvent') {
      if (msg.params.type === 'mousePressed') clickedPoints.push([msg.params.x, msg.params.y]);
      if (msg.params.type === 'mousePressed' && msg.params.x === 50 && msg.params.y === 40) {
        openMenuKind = 'attach';
        lastCandidateIdx = 0;
      } else if (msg.params.type === 'mousePressed' && msg.params.x === 90 && msg.params.y === 40) {
        openMenuKind = 'model';
        lastCandidateIdx = 1;
      }
      return {};
    }
    if (msg.method === 'Input.dispatchKeyEvent') {
      keyEvents.push(msg.params.key);
      if (msg.params.type === 'keyDown' && msg.params.key === 'Escape') {
        escapes += 1;
        openMenuKind = null;
      }
      return {};
    }
    if (msg.method !== 'Runtime.evaluate') return {};
    const expr = String(msg.params?.expression || '');
    if (expr.includes('const isLogin')) return { result: { value: { url: 'https://gemini.google.com/app', isLogin: false, ready: true } } };
    if (expr.includes('/*agava:model-menu-valid*/')) {
      return { result: { value: openMenuKind === 'model' } };
    }
    if (expr.includes('/*agava:visible-menu-open*/')) {
      return { result: { value: openMenuKind !== null } };
    }
    if (expr.includes('/*agava:read-model-items*/')) {
      if (openMenuKind !== 'model') return { result: { value: { items: [], prevSelected: '', notModelMenu: true } } };
      return {
        result: {
          value: {
            items: [
              { webName: 'Fast', label: 'Fast', locked: false, lockReason: '', selected: true, x: 200, y: 200 },
              { webName: 'Загрузить файлы', label: 'Загрузить файлы', locked: false, lockReason: '', selected: false, x: 200, y: 230 },
            ],
            prevSelected: 'Fast',
          },
        },
      };
    }
    if (expr.includes('const b = (') && expr.includes('getBoundingClientRect')) {
      if (openMenuKind === 'model' || openMenuKind === 'attach') return { result: { value: { x: 910, y: 628 } } };
      if (expr.includes(')[0]')) return { result: { value: { x: 50, y: 40 } } };
      if (expr.includes(')[1]')) return { result: { value: { x: 90, y: 40 } } };
      return { result: { value: null } };
    }
    if (expr.includes('/*agava:find-effort-trigger*/')) return { result: { value: null } };
    if (expr.includes('/*agava:find-model-item*/')) return { result: { value: null } };
    if (expr.includes('Boolean(document.querySelector(\'[role="menu"]\'))')) return { result: { value: openMenuKind !== null } };
    if (expr.includes('aria-checked')) return { result: { value: null } };
    return { result: { value: false } };
  };

  const browser = new GeminiBrowser(path.join(dir, 'profile'), {
    safeMode: false,
    safety: { profile: 'fast' },
    winHelper: makeMockWinHelper(),
    fetchImpl: makeMockFetch(),
    WebSocketImpl: makeMockWebSocketClass(wsHandler),
    sleepImpl: async () => {},
    rng: () => 0.2,
  });
  const disc = await browser.discoverModels();
  assert.equal(disc.ok, true, 'discoverModels succeeds after skipping attachment menu: ' + JSON.stringify(disc));
  assert.ok(escapes >= 1, 'Escape pressed to dismiss non-model attachment menu');
  assert.ok(clickedPoints.some(p => p[0] === 50 && p[1] === 40), 'First candidate clicked');
  assert.ok(clickedPoints.some(p => p[0] === 90 && p[1] === 40), 'Second candidate clicked after Escape');
  assert.equal(disc.models.some(m => /загрузить/i.test(m.label)), false, 'Junk attachment item filtered from discovery result');
  assert.equal(disc.models[0].label, 'Fast');

  // 4. Failure to open a model menu returns ok:false without touching cache.
  const failBrowser = new GeminiBrowser(path.join(dir, 'fail-profile'), {
    safeMode: false,
    winHelper: makeMockWinHelper(),
    fetchImpl: makeMockFetch(),
    WebSocketImpl: makeMockWebSocketClass(msg => {
      if (msg.method === 'Runtime.evaluate') {
        const expr = String(msg.params?.expression || '');
        if (expr.includes('const isLogin')) return { result: { value: { url: 'https://gemini.google.com/app', isLogin: false, ready: true } } };
        if (expr.includes('const b = (') && expr.includes('getBoundingClientRect')) return { result: { value: null } };
        if (expr.includes('Boolean(document.querySelector(')) return { result: { value: false } };
        return { result: { value: false } };
      }
      return {};
    }),
    sleepImpl: async () => {},
  });
  const failRes = await failBrowser.discoverModels();
  assert.equal(failRes.ok, false);
  assert.deepEqual(failRes.models, []);
  assert.match(failRes.error, /Не удалось открыть меню/);

  // 5. Poisoned gemini-web-models.json self-heals on read.
  fs.writeFileSync(path.join(dir, 'gemini-web-models.json'), JSON.stringify({
    schemaVersion: 1,
    syncedAt: 12345,
    models: [
      { id: 'good-1', webName: 'Gemini Neon', label: 'Gemini Neon', locked: false, efforts: ['low', 'high'], enabled: true },
      { id: 'junk-1', webName: 'Загрузить файлы', label: 'Загрузить файлы', locked: false, efforts: [] },
      { id: 'junk-2', webName: 'Deep Research', label: 'Deep Research', locked: false, efforts: [] },
      { id: 'junk-3', webName: 'Canvas', label: 'Canvas', locked: false, efforts: [] },
    ],
  }, null, 2));
  const healed = readGeminiWebModelsCache(dir);
  assert.equal(healed.models.length, 1);
  assert.equal(healed.models[0].label, 'Gemini Neon');
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'gemini-web-models.json'), 'utf8'));
  assert.equal(onDisk.models.length, 1, 'Cache file rewritten on disk without junk');
  assert.equal(onDisk.models[0].label, 'Gemini Neon');
});

test('Fix B: Google Web models get unique slots, merge into catalog, and route via geminiWebBridge (direct + orchestrator)', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-gweb-fixb-'));
  const nativeHits = [];
  const nativeServer = http.createServer(async (req, res) => {
    let b = '';
    for await (const c of req) b += c;
    nativeHits.push(b);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'native' }] }, finishReason: 'STOP' }] }));
  });
  await new Promise(r => nativeServer.listen(0, '127.0.0.1', r));
  const nativePort = nativeServer.address().port;

  const store = new ConfigStore({
    isEncryptionAvailable: () => true,
    encryptString: s => Buffer.from(s),
    decryptString: b => Buffer.from(b).toString(),
  }, dir);
  store.save({
    name: 'CustomP', baseUrl: 'http://127.0.0.1:' + nativePort + '/v1', apiMode: 'chat', apiKey: 'k',
    models: [
      { model: 'custom-one', label: 'Custom One', thinkingLevels: ['low', 'high'], reasoningEffort: 'high' },
      { model: 'custom-two', label: 'Custom Two' },
    ],
  });
  saveGeminiWebModelsCache(dir, {
    syncedAt: Date.now(),
    models: [
      { id: 'gemini-web-neon', webName: 'Gemini Neon', label: 'Gemini Neon', locked: false, efforts: ['low', 'medium', 'high', 'extra_high'], enabled: true },
      { id: 'gemini-web-fast', webName: 'Fast', label: 'Fast', locked: false, efforts: [], enabled: true },
    ],
  });
  store.saveGeminiWeb({ enabled: true, safety: { profile: 'balanced' } });

  const resolved = store.resolvedModels();
  const webModels = resolved.filter(m => m.source === 'gemini-web');
  assert.equal(webModels.length, 2, 'Enabled unlocked web models resolved');
  const customSlotNums = new Set();
  for (const m of resolved.filter(m => m.source !== 'gemini-web')) {
    if (Number.isInteger(m.slot)) customSlotNums.add(m.slot);
    for (const s of Object.values(m.thinkingSlots || {})) if (Number.isInteger(s)) customSlotNums.add(s);
  }
  const allWebSlots = [];
  for (const wm of webModels) {
    assert.ok(Number.isInteger(wm.slot) && wm.slot >= 400, 'Valid base slot');
    allWebSlots.push(wm.slot);
    for (const s of Object.values(wm.thinkingSlots || {})) allWebSlots.push(s);
  }
  assert.equal(new Set(allWebSlots).size, allWebSlots.length, 'All Google Web base+thinking slots are unique');
  assert.ok(allWebSlots.every(s => !customSlotNums.has(s)), 'Google Web slots never overlap Custom API slots');
  const neonWm = webModels.find(m => m.id === 'gemini-web-neon');
  assert.deepEqual(Object.keys(neonWm.thinkingSlots).sort(), ['high', 'low', 'medium', 'xhigh']);

  const baseCatalog = {
    models: { 'gemini-4-neon': { model: 'MODEL_PLACEHOLDER_M100', displayName: 'Gemini Neon' } },
    agentModelSorts: [{ groups: [{ modelIds: ['gemini-4-neon'] }] }],
  };
  const allocated = allocateCatalogSlots(baseCatalog, resolved);
  const merged = mergeCatalog(baseCatalog, allocated);
  assert.equal(merged.models[slug(neonWm)].model, placeholder(neonWm), 'mergeCatalog includes web base placeholder');
  const expectedXhighSlot = placeholder({ slot: neonWm.thinkingSlots.xhigh });
  assert.ok(Object.values(merged.models).some(entry => entry.model === expectedXhighSlot), 'mergeCatalog includes xhigh thinking placeholder');

  // Router integration: direct placeholder + orchestrator role via injected geminiWebBridge.
  const prevDir = process.env.AGAVA_DATA_DIR;
  process.env.AGAVA_DATA_DIR = dir;
  resetHubMode();
  clearRouteTelemetry();
  let orchestratorCfg = {
    enabled: true,
    orchestratorModelId: slug(neonWm),
    orchestratorEffort: 'high',
    executorModelId: '',
    executorSlot: 'gemini-4-hydrogen-high',
  };
  const uiToken = 'b'.repeat(48);
  const webCalls = [];
  const router = await startRouter({
    cloudOrigin: 'http://127.0.0.1:' + nativePort,
    genaiOrigin: 'http://127.0.0.1:' + nativePort,
    loadModels: () => store.resolvedModels(),
    orchestratorConfig: () => orchestratorCfg,
    geminiWebConfig: () => store.readGeminiWeb(),
    geminiWebBridge: {
      async completeChat(chat, opts) {
        webCalls.push({ chat, opts });
        return {
          choices: [{ index: 0, message: { role: 'assistant', content: 'gweb-reply:' + opts.webName }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
        };
      },
      getSafetyStatus() { return { breaker: { state: 'OK' } }; },
      pruneOrphaned() {},
      close() {},
    },
    bypassConfig: () => ({ proxyEnabled: false }),
    uiTrigger: { token: uiToken, onTrigger() {} },
  });

  t.after(async () => {
    await router.close().catch(() => {});
    nativeServer.closeAllConnections?.();
    nativeServer.close();
    resetHubMode();
    if (prevDir === undefined) delete process.env.AGAVA_DATA_DIR; else process.env.AGAVA_DATA_DIR = prevDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const originBase = new URL(router.cloudUrl).origin;
  const baseUrl = router.cloudUrl;
  const postMode = async mode => fetch(originBase + '/agava-hub/' + uiToken + '/mode', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode }),
  });

  await postMode('direct');
  // Direct base placeholder for Neon (re-allocate using router's loadModels + allocateCatalogSlots shape).
  const routerModels = store.resolvedModels();
  const allocForRouter = allocateCatalogSlots(baseCatalog, routerModels);
  const routerNeon = allocForRouter.find(m => m.id === 'gemini-web-neon');
  // catalogSlots in router maps model.id -> slot from allocateCatalogSlots if passed, otherwise model.slot works directly.
  const directRes = await fetch(baseUrl + '/v1internal:generateContent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: placeholder(routerNeon), contents: [{ role: 'user', parts: [{ text: 'Hello direct web' }] }] }),
  });
  assert.equal(directRes.status, 200, 'Direct web model request returns 200');
  const directJson = await directRes.json();
  assert.match(JSON.stringify(directJson), /gweb-reply:/, 'Direct web request answered by GeminiWebBridge');
  assert.equal(webCalls.length, 1);
  assert.equal(webCalls[0].opts.webModelId, 'gemini-web-neon');
  assert.equal(nativeHits.length, 0, 'Direct web model request never touches Google Native');

  // Direct model via slug (thinking variant id) as well:
  const thinkingSlot = routerNeon.thinkingSlots.high || routerNeon.slot;
  const directSlotRes = await fetch(baseUrl + '/v1internal:generateContent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'MODEL_PLACEHOLDER_M' + thinkingSlot, contents: [{ role: 'user', parts: [{ text: 'Hello high effort' }] }] }),
  });
  assert.equal(directSlotRes.status, 200);
  assert.equal(webCalls.length, 2);

  // Orchestrator role routing.
  await postMode('orchestrator');
  const planRes = await fetch(baseUrl + '/v1internal:generateContent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-4-neon-high', contents: [{ role: 'user', parts: [{ text: 'Plan with web' }] }] }),
  });
  assert.equal(planRes.status, 200);
  assert.ok(webCalls.length >= 3, 'Orchestrator [PLAN] request routed through geminiWebBridge');
  assert.equal(webCalls.at(-1).opts.roleKey, 'orchestrator');
  assert.equal(nativeHits.length, 0, 'Orchestrator Google Web routing never touches Google Native');
});

test('Safety profiles, safeMode sync, Gaussian humanDelay bounds and AbortSignal cancellation', async t => {
  assert.deepEqual(SAFETY_PROFILE_NAMES.slice().sort(), ['balanced', 'conservative', 'custom', 'fast']);
  for (const p of ['fast', 'balanced', 'conservative']) {
    const s = validateSafetySettings({ profile: p });
    assert.equal(s.profile, p);
    assert.ok(Array.isArray(s.cooldownMs) && s.cooldownMs.length === 2);
  }
  assert.ok(SAFETY_PROFILES.conservative.cooldownMs[0] > SAFETY_PROFILES.balanced.cooldownMs[0]);
  assert.equal(SAFETY_PROFILES.fast.cooldownMs[1], 0);
  assert.equal(SAFETY_PROFILES.fast.capsEnabled, false);
  assert.equal(SAFETY_PROFILES.balanced.capsEnabled, true);

  // safeMode <-> profile sync in validateGeminiWebSettings and ConfigStore.saveGeminiWeb.
  const vFast = validateGeminiWebSettings({ safeMode: false });
  assert.equal(vFast.safety.profile, 'fast');
  assert.equal(vFast.safeMode, false);
  const vBal = validateGeminiWebSettings({ safeMode: true });
  assert.equal(vBal.safety.profile, 'balanced');
  assert.equal(vBal.safeMode, true);
  const vFromProf = validateGeminiWebSettings({ safety: { profile: 'fast' } });
  assert.equal(vFromProf.safeMode, false, 'fast profile forces safeMode=false');
  const vCustomFromProf = validateGeminiWebSettings({ safety: { profile: 'balanced' } });
  assert.equal(vCustomFromProf.safeMode, true, 'balanced profile forces safeMode=true');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-safety-prof-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new ConfigStore({ isEncryptionAvailable: () => true, encryptString: s => Buffer.from(s), decryptString: b => Buffer.from(b).toString() }, dir);
  store.saveGeminiWeb({ safety: { profile: 'fast' } });
  assert.equal(store.readGeminiWeb().safeMode, false);
  store.saveGeminiWeb({ safeMode: true });
  assert.equal(store.readGeminiWeb().safety.profile, 'balanced');
  assert.equal(store.readGeminiWeb().safeMode, true);
  store.saveGeminiWeb({ safety: { profile: 'custom', cooldownMs: [1111, 2222] } });
  assert.equal(store.readGeminiWeb().safety.cooldownMs[0], 1111);

  // Gaussian humanDelay stays within [min, max] across thousands of draws (including extreme RNG).
  for (const u of [0, 0.0001, 0.1, 0.5, 0.9, 0.9999, 1]) {
    const d = humanDelay(150, 450, () => u);
    assert.ok(d >= 150 && d <= 450, 'humanDelay within bounds for u=' + u + ': ' + d);
  }
  for (let i = 0; i < 2000; i++) {
    const d = humanDelay(800, 2200);
    assert.ok(d >= 800 && d <= 2200);
  }
  assert.equal(humanDelay(300, 300), 300);

  // sleepWithAbort cancels an in-flight delay immediately.
  const ac = new AbortController();
  const started = Date.now();
  const p = sleepWithAbort(60000, ac.signal);
  setTimeout(() => ac.abort(), 10);
  await assert.rejects(p, err => err && err.name === 'AbortError');
  assert.ok(Date.now() - started < 1000, 'Abort cancels sleepWithAbort quickly');

  const ac2 = new AbortController();
  ac2.abort();
  await assert.rejects(abortableHumanDelay(1000, 2000, ac2.signal), err => err && err.name === 'AbortError');
});

test('Safety sliding windows (15m/1h/24h): soft backoff at >=75%, hard rate_limited_local 429 at 100%, persistence and resetSendCounters', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-safety-caps-'));
  try {
    let now = 10_000_000;
    const cfg = {
      safety: {
        profile: 'custom',
        capsEnabled: true,
        maxSendsPer15Min: 4,
        maxSendsPerHour: 8,
        maxSendsPerDay: 12,
        softBackoffThreshold: 0.75,
        circuitBreakerEnabled: true,
      },
      safeMode: true,
    };
    const sm = new GeminiWebSafetyManager({ dataDir: dir, nowImpl: () => now });
    // Below 75% of m15 (limit 4 -> 3 sends = 75% triggers softBackoff).
    sm.recordSend(cfg);
    sm.recordSend(cfg);
    const low = sm.checkBeforeSend(cfg);
    assert.equal(low.softBackoff, false, '2/4 sends (50%) is below soft backoff threshold');

    sm.recordSend(cfg); // 3/4 = 75%
    const soft = sm.checkBeforeSend(cfg);
    assert.equal(soft.softBackoff, true, '>=75% triggers softBackoff');
    assert.ok(soft.backoffMultiplier > 1, 'softBackoff backoffMultiplier > 1: ' + soft.backoffMultiplier);
    const stSoft = sm.getSafetyStatus(cfg);
    assert.equal(stSoft.softBackoffActive, true);

    sm.recordSend(cfg); // 4/4 = 100% of m15
    let thrown = null;
    try { sm.checkBeforeSend(cfg); } catch (e) { thrown = e; }
    assert.ok(thrown, 'Hard cap at 100% throws');
    assert.equal(thrown.code, 'rate_limited_local');
    assert.equal(thrown.statusCode, 429);
    assert.ok(thrown.retryAfterSec > 0);

    // Persists across manager restart.
    const sm2 = new GeminiWebSafetyManager({ dataDir: dir, nowImpl: () => now });
    assert.throws(() => sm2.checkBeforeSend(cfg), err => err.code === 'rate_limited_local' && err.statusCode === 429);
    assert.equal(sm2.getSafetyStatus(cfg).counts.m15, 4);

    // Reset clears counters and persists the reset.
    sm2.resetSendCounters();
    assert.equal(sm2.getSafetyStatus(cfg).counts.m15, 0);
    const sm3 = new GeminiWebSafetyManager({ dataDir: dir, nowImpl: () => now });
    assert.deepEqual(sm3.checkBeforeSend(cfg), { softBackoff: false, backoffMultiplier: 1 });

    // Window aging: advance past 15m so m15 clears while 1h still counts.
    for (let i = 0; i < 4; i++) sm3.recordSend(cfg);
    now += 16 * 60 * 1000; // +16 minutes
    const after16m = sm3.getSafetyStatus(cfg).counts;
    assert.equal(after16m.m15, 0, '15m window slides off after 16m');
    assert.equal(after16m.h1, 4, '1h window still counts sends from 16m ago');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Safety PAUSED_SAFETY triggers on CAPTCHA/accounts.google.com/sorry/banners/HTTP 429, survives restart, blocks sends, manual reset only', async t => {
  // Unit detectSafetySignal signal matrix.
  assert.equal(detectSafetySignal({ hasCaptchaFrame: true }).type, 'captcha_detected');
  assert.equal(detectSafetySignal({ url: 'https://accounts.google.com/signin/v2' }).type, 'login_redirect');
  assert.equal(detectSafetySignal({ url: 'https://gemini.google.com/sorry/index?continue=...' }).type, 'login_redirect');
  assert.equal(detectSafetySignal({ domErrorText: 'Too many requests. Please try again later.' }).type, 'safety_banner');
  assert.equal(detectSafetySignal({ domErrorText: 'Слишком много запросов' }).type, 'safety_banner');
  assert.equal(detectSafetySignal({ httpStatus: 429 }).type, 'http_429');
  assert.equal(detectSafetySignal({ url: 'https://gemini.google.com/app', ready: true }), null);

  const scenarios = [
    { name: 'captcha', err: () => Object.assign(new Error('CAPTCHA detected'), { code: 'EGEMINIWEBSAFETY', safetyReason: 'captcha_detected' }), reason: 'captcha_detected' },
    { name: 'login/sorry redirect', err: () => Object.assign(new Error('Login required'), { code: 'EGEMINIWEBLOGIN', url: 'https://accounts.google.com/' }), reason: 'login_redirect' },
    { name: 'banner Too many requests', err: () => Object.assign(new Error('Too many requests'), { code: 'EGEMINIWEBRATELIMIT', isBannerError: true, safetyDetail: 'Too many requests' }), reason: 'safety_banner' },
    { name: 'banner RU Слишком много запросов', err: () => Object.assign(new Error('Слишком много запросов'), { code: 'EGEMINIWEBRATELIMIT', isBannerError: true, safetyDetail: 'Слишком много запросов' }), reason: 'safety_banner' },
    { name: 'HTTP 429', err: () => Object.assign(new Error('Google Web returned HTTP 429 (Too Many Requests).'), { code: 'EGEMINIWEBRATELIMIT', httpStatus: 429, safetyReason: 'http_429', messageText: 'Too many requests' }), reason: 'http_429' },
  ];

  for (const sc of scenarios) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-paused-'));
    let sendAttempts = 0;
    const bridgeCfg = { enabled: true, safeMode: false, safety: { profile: 'fast' } }; // fast = cooldowns 0, breaker ON
    const fakeBrowser = {
      configure() {},
      async newChat() {},
      async navigateToChat() {},
      async selectModel() {},
      async sendAndWait() { sendAttempts += 1; throw sc.err(); },
      async close() {},
    };
    const bridge = new GeminiWebBridge({
      dataDir: dir,
      browser: fakeBrowser,
      getConfig: () => bridgeCfg,
      sleepImpl: async () => {},
    });
    await assert.rejects(
      bridge.completeChat({ messages: [{ role: 'user', content: 'trigger breaker' }] }, { conversationId: 's1', roleKey: 'direct' }),
      err => Boolean(err),
    );
    assert.equal(sendAttempts, 1, sc.name + ': one network send attempt before breaker trips');
    assert.equal(bridge.getSafetyStatus().breaker.state, 'PAUSED_SAFETY', sc.name + ': breaker tripped to PAUSED_SAFETY');

    // Survives manager/bridge restart and never auto-resets by timer.
    let reloadedNow = Date.now() + 24 * 60 * 60 * 1000;
    const smRestarted = new GeminiWebSafetyManager({ dataDir: dir, nowImpl: () => reloadedNow });
    const bridge2 = new GeminiWebBridge({
      dataDir: dir,
      browser: fakeBrowser,
      getConfig: () => bridgeCfg,
      safetyManager: smRestarted,
      sleepImpl: async () => {},
      nowImpl: () => reloadedNow,
    });
    await assert.rejects(
      bridge2.completeChat({ messages: [{ role: 'user', content: 'must be blocked' }] }, { conversationId: 's2', roleKey: 'direct' }),
      err => err && err.code === 'PAUSED_SAFETY' && err.statusCode === 429,
    );
    assert.equal(sendAttempts, 1, sc.name + ': zero network sends while PAUSED_SAFETY, even 24h later');

    // Only resetSafetyBreaker() clears it.
    bridge2.resetSafetyBreaker();
    assert.equal(bridge2.getSafetyStatus().breaker.state, 'OK');
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'gemini-web-safety.json'), 'utf8'));
    assert.equal(onDisk.breaker.state, 'OK', 'OK breaker state persisted to gemini-web-safety.json');
    // Allow clean send after manual reset (mock returns success now):
    fakeBrowser.sendAndWait = async () => ({ ok: true, text: 'ok after reset', url: 'https://gemini.google.com/app/ok' });
    const okRes = await bridge2.completeChat({ messages: [{ role: 'user', content: 'after reset' }] }, { conversationId: 's3', roleKey: 'direct' });
    assert.equal(okRes.choices[0].message.content, 'ok after reset');

    fs.rmSync(dir, { recursive: true, force: true });
  }

  // circuitBreakerEnabled: false never trips PAUSED_SAFETY.
  const dirOff = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-cb-off-'));
  try {
    let attempts = 0;
    const offBridge = new GeminiWebBridge({
      dataDir: dirOff,
      browser: {
        configure() {},
        async newChat() {},
        async navigateToChat() {},
        async selectModel() {},
        async sendAndWait() { attempts += 1; throw Object.assign(new Error('Too many requests'), { code: 'EGEMINIWEBRATELIMIT', isBannerError: true, safetyReason: 'http_429', httpStatus: 429 }); },
      },
      getConfig: () => ({ enabled: true, safeMode: false, safety: { profile: 'custom', circuitBreakerEnabled: false, cooldownMs: [0, 0], preSendPauseMs: [0, 0], clickJitterMs: [0, 0] } }),
      sleepImpl: async () => {},
    });
    for (let i = 0; i < 2; i++) {
      await assert.rejects(offBridge.completeChat({ messages: [{ role: 'user', content: 'x' }] }, { conversationId: 'off' + i, roleKey: 'direct' }));
    }
    assert.equal(attempts, 2, 'With circuitBreakerEnabled=false both attempts hit network');
    assert.equal(offBridge.getSafetyStatus().breaker.state, 'OK', 'Breaker remains OK when circuitBreakerEnabled=false');
  } finally {
    fs.rmSync(dirOff, { recursive: true, force: true });
  }
});

test('Safety hybrid short-prompt typing (2–5 char chunks) vs single full-text insert and Chromium launch hygiene', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-short-type-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const runSend = async (text, safety) => {
    const inserts = [];
    let inspectCount = 0;
    const wsHandler = msg => {
      if (msg.method === 'Input.insertText') {
        inserts.push(msg.params.text);
        return {};
      }
      if (msg.method === 'Runtime.evaluate') {
        const expr = String(msg.params?.expression || '');
        if (expr.includes('const isLogin')) {
          inspectCount += 1;
          return {
            result: {
              value: {
                url: 'https://gemini.google.com/app/x', isLogin: false, ready: true, errorText: '',
                generating: false, responseCount: inspectCount >= 2 ? 1 : 0, lastText: inspectCount >= 2 ? 'Reply text' : '', inputLen: 0,
              },
            },
          };
        }
        // GEMINI_FOCUS_EXPR and GEMINI_CLICK_SEND_EXPR return true.
        return { result: { value: true } };
      }
      return {};
    };
    const b = new GeminiBrowser(path.join(dir, 'prof-' + Math.random().toString(36).slice(2)), {
      safeMode: safety.profile !== 'fast',
      safety,
      winHelper: makeMockWinHelper(),
      fetchImpl: makeMockFetch(),
      WebSocketImpl: makeMockWebSocketClass(wsHandler),
      sleepImpl: async () => {},
      rng: () => 0.5,
    });
    b.setWindowVisible = async () => {};
    const res = await b.sendAndWait(text, { timeoutMs: 5000, pollIntervalMs: 10 });
    assert.equal(res.ok, true);
    return inserts;
  };

  const shortText = 'Hello world test'; // length 16
  assert.ok(shortText.length <= 40);
  const shortInserts = await runSend(shortText, {
    profile: 'custom', shortTextTypingEnabled: true, shortTextThresholdChars: 40,
    preSendPauseMs: [0, 0], clickJitterMs: [0, 0],
  });
  assert.ok(shortInserts.length > 1, 'Short text typed in multiple chunks, got: ' + JSON.stringify(shortInserts));
  assert.equal(shortInserts.join(''), shortText);
  for (let i = 0; i < shortInserts.length; i++) {
    assert.ok(shortInserts[i].length >= 1 && shortInserts[i].length <= 5, 'Chunk length 2-5 (last remainder >=1): ' + shortInserts[i].length);
    if (i < shortInserts.length - 1) assert.ok(shortInserts[i].length >= 2, 'Non-final chunks are at least 2 chars');
  }

  const longText = 'A'.repeat(120);
  const longInserts = await runSend(longText, {
    profile: 'custom', shortTextTypingEnabled: true, shortTextThresholdChars: 40,
    preSendPauseMs: [0, 0], clickJitterMs: [0, 0],
  });
  assert.deepEqual(longInserts, [longText], 'Long text (> threshold) sent in ONE Input.insertText');

  const disabledInserts = await runSend(shortText, {
    profile: 'custom', shortTextTypingEnabled: false, shortTextThresholdChars: 40,
    preSendPauseMs: [0, 0], clickJitterMs: [0, 0],
  });
  assert.deepEqual(disabledInserts, [shortText], 'shortTextTypingEnabled=false uses single Input.insertText');

  // Chromium launch arguments hygiene.
  const chromeExe = 'C:\\Chrome\\chrome.exe';
  let capturedArgs = null;
  const spawnBrowser = new GeminiBrowser(path.join(dir, 'launch-prof'), {
    chromePath: chromeExe,
    fsImpl: { ...makeMockFs([chromeExe]), mkdirSync() {}, writeFileSync() {}, existsSync: () => true },
    spawnImpl(bin, args) {
      capturedArgs = args.slice();
      return { unref() {}, kill() {} };
    },
    fetchImpl: async (url) => ({ ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/browser/1' }) }),
    winHelper: makeMockWinHelper(),
    sleepImpl: async () => {},
  });
  spawnBrowser.cdpAlive = async () => true;
  spawnBrowser.setWindowVisible = async () => {};
  spawnBrowser.status = async () => ({ running: true, ready: true });
  await spawnBrowser.launch({ visible: true });
  assert.ok(Array.isArray(capturedArgs) && capturedArgs.length > 0, 'spawnImpl called with Chromium args');
  assert.ok(capturedArgs.includes('--window-size=1280,800'), 'Window size fixed at 1280,800');
  assert.equal(capturedArgs.some(a => /--enable-automation/i.test(a)), false, 'No --enable-automation flag');
  assert.equal(capturedArgs.some(a => /HeadlessChrome|headless/i.test(a)), false, 'No headless/HeadlessChrome flags or UA overrides');
  const browserSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'gemini-web', 'browser.cjs'), 'utf8');
  assert.equal(browserSrc.includes('HeadlessChrome'), false, 'browser.cjs contains no HeadlessChrome string');
});



test('Live gemini.google.com GemMenu DOM regression: gem-menu[data-test-id="gem-mode-menu"], .label/.sublabel, lock mat-icon, and Уровень рассуждений submenu', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-gweb-live-dom-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Real DOM structure captured on 127.0.0.1:9333 (RU locale):
  // <gem-menu role="menu" data-test-id="gem-mode-menu"> direct children <gem-menu-item role="menuitemradio" data-mode-id="..." class="selected ..." aria-checked="true|false">
  //   <gem-menu-item-content><div class="label-container"><span class="label">Глубокий анализ</span><div class="sublabel">Neon</div></div>...
  // Lock item has data-mode-id="upsell_MODE_CATEGORY_ULTRA", sublabel "Carbon", <mat-icon fonticon="lock">.
  // Effort trigger: <gem-menu-item value="thinking_level" role="menuitem" aria-haspopup="true">Уровень рассуждений</gem-menu-item>
  // Effort submenu items: .label values "Низкий", "Средний", "Высокий" (or "Extra High").
  const modelNodes = [
    { modeId: 'mode-auto', label: 'Авто', sub: 'Адаптируется к вашим потребностям', checked: false, lock: false, upsell: false },
    { modeId: 'mode-helium', label: 'Повседневные дела', sub: 'Helium', checked: false, lock: false, upsell: false },
    { modeId: 'mode-neon', label: 'Глубокий анализ', sub: 'Neon', checked: true, lock: false, upsell: false },
    { modeId: 'upsell_MODE_CATEGORY_ULTRA', label: 'Код и сложные задачи', sub: 'Carbon', checked: false, lock: true, upsell: true },
  ];

  function buildNode(n) {
    const matIcon = n.lock ? { getAttribute: (k) => (k === 'fonticon' ? 'lock' : null), textContent: 'lock' } : null;
    const labelEl = { textContent: n.label };
    const subEl = { textContent: n.sub };
    return {
      tagName: 'GEM-MENU-ITEM',
      innerText: n.label + '\n' + n.sub,
      textContent: n.label + n.sub,
      disabled: false,
      classList: { contains: (c) => c === 'selected' && n.checked },
      getAttribute: (k) => ({
        'data-mode-id': n.modeId,
        'data-test-id': 'bard-mode-option-' + n.modeId,
        role: 'menuitemradio',
        'aria-checked': String(n.checked),
        'aria-disabled': 'false',
        'aria-haspopup': 'false',
        value: '',
      }[k] ?? null),
      hasAttribute: () => false,
      getBoundingClientRect: () => ({ width: 284, height: 51, left: 768, top: 400 }),
      closest: (sel) => (sel.includes('GEM-MENU') || sel.includes('gem-menu') || sel.includes('[role="menu"]') ? gemMenu : null),
      querySelector: (sel) => {
        if (sel === '.label') return labelEl;
        if (sel === '.sublabel') return subEl;
        if (sel.includes('lock')) return matIcon;
        return null;
      },
      querySelectorAll: (sel) => {
        if (sel.includes('mat-icon') && matIcon) return [matIcon];
        if (sel.includes('span, div') || sel.includes('button, a')) return [labelEl].map(el => ({ ...el, children: [] }));
        return [];
      },
    };
  }

  const effortTrig = {
    tagName: 'GEM-MENU-ITEM',
    innerText: 'Уровень рассуждений',
    getAttribute: (k) => ({ role: 'menuitem', value: 'thinking_level', 'aria-haspopup': 'true', 'aria-controls': 'ng-menu-sub-2' }[k] ?? null),
    querySelector: (sel) => (sel === '.label' ? { textContent: 'Уровень рассуждений' } : null),
    getBoundingClientRect: () => ({ width: 284, height: 36, left: 768, top: 610 }),
  };

  let activeSub = 'Neon';
  let menuOpen = false;
  let effortMenuOpen = false;
  let clickedModelSubs = [];

  const gemMenu = {
    tagName: 'GEM-MENU',
    innerText: '',
    getAttribute: (k) => (k === 'role' ? 'menu' : (k === 'data-test-id' ? 'gem-mode-menu' : null)),
    querySelector: (sel) => (sel.includes('thinking_level') ? effortTrig : null),
    querySelectorAll: (sel) => {
      if (sel.includes('gem-menu-item')) return [...modelNodes.map(buildNode), effortTrig];
      if (sel.includes('menuitemradio')) return modelNodes.map(buildNode);
      return [];
    },
    getBoundingClientRect: () => ({ width: menuOpen ? 300 : 0, height: menuOpen ? 273 : 0, left: 760, top: 381 }),
  };

  const subMenu = {
    id: 'ng-menu-sub-2',
    tagName: 'GEM-MENU',
    getAttribute: (k) => (k === 'role' ? 'menu' : null),
    querySelector: () => null,
    querySelectorAll: () => {
      const labels = activeSub === 'Neon' ? ['Низкий', 'Средний', 'Высокий', 'Extra High'] : ['Низкий', 'Средний', 'Высокий'];
      return labels.map(lbl => ({
        tagName: 'GEM-MENU-ITEM',
        innerText: lbl + '\nописание',
        disabled: false,
        getAttribute: (k) => ({ role: 'menuitemradio', 'aria-disabled': 'false', 'aria-haspopup': 'false' }[k] ?? null),
        querySelector: (sel) => (sel === '.label' ? { textContent: lbl } : null),
        getBoundingClientRect: () => ({ width: 220, height: 51, left: 1080, top: 480 }),
      }));
    },
    getBoundingClientRect: () => ({ width: effortMenuOpen ? 240 : 0, height: effortMenuOpen ? 200 : 0, left: 1060, top: 470 }),
  };

  const pickerBtn = {
    tagName: 'BUTTON',
    innerText: activeSub,
    textContent: activeSub,
    getAttribute: (k) => ({ 'data-test-id': 'bard-mode-menu-button', 'aria-label': 'Выбор режима, сейчас используется ' + activeSub }[k] ?? null),
    getBoundingClientRect: () => ({ width: 96, height: 40, left: 963, top: 336 }),
    querySelector: () => null,
  };

  const vm = require('node:vm');
  const fakeGetComputedStyle = () => ({ display: 'block', visibility: 'visible' });
  const fakeDocument = {
    getElementById: (id) => (id === 'ng-menu-sub-2' ? subMenu : null),
    querySelectorAll: (sel) => {
      if (sel.startsWith('button[data-test-id="bard-mode-menu-button"]')) return [pickerBtn];
      if (sel.startsWith('button, [role="button"]')) return [pickerBtn];
      if (sel.includes('gem-menu')) {
        const out = [];
        if (menuOpen) out.push(gemMenu);
        if (effortMenuOpen && sel.includes('role="menu"')) out.push(subMenu);
        return out;
      }
      return [];
    },
  };

  // 1. Verify MODEL_MENU_VALID_EXPR and READ_MODEL_ITEMS_EXPR evaluate cleanly against real-shaped DOM!
  menuOpen = true;
  const validRes = vm.runInNewContext(MODEL_MENU_VALID_EXPR, { document: fakeDocument, getComputedStyle: fakeGetComputedStyle, RegExp });
  assert.equal(validRes, true, 'MODEL_MENU_VALID_EXPR recognizes real gem-mode-menu overlay');
  const readRes = vm.runInNewContext(READ_MODEL_ITEMS_EXPR, { document: fakeDocument, getComputedStyle: fakeGetComputedStyle, RegExp });
  assert.equal(readRes.items.length, 4, 'READ_MODEL_ITEMS_EXPR returns 4 GemMenu items, skipping thinking_level trigger');
  assert.deepEqual(Array.from(readRes.items.map(i => i.webName)), ['Авто', 'Helium', 'Neon', 'Carbon']);
  assert.equal(readRes.items[1].label, 'Helium');
  assert.equal(readRes.items[1].titleLabel, 'Повседневные дела', 'Keeps localized title in titleLabel and canonical model name in webName/label');
  assert.equal(readRes.items[3].locked, true, 'upsell_MODE_CATEGORY_ULTRA + mat-icon lock is detected as locked');
  assert.equal(readRes.items[3].lockReason, 'upgrade_required');

  // Verify attachment menu is still rejected by MODEL_MENU_VALID_EXPR.
  const junkItem = buildNode({ modeId: 'u', label: 'Загрузить файлы', sub: '', checked: false, lock: false, upsell: false });
  const junkMenu = {
    ...gemMenu,
    innerText: 'Загрузить файлы\nGoogle Диск',
    getAttribute: (k) => (k === 'role' ? 'menu' : null),
    querySelector: () => null,
    querySelectorAll: () => [junkItem],
  };
  assert.equal(vm.runInNewContext(MODEL_MENU_VALID_EXPR, { document: { querySelectorAll: () => [junkMenu] }, getComputedStyle: fakeGetComputedStyle, RegExp }), false);

  // 2. Full discoverModels via mocked CDP mouse/keyboard driving the DOM state machine.
  const wsHandler = msg => {
    if (msg.method === 'Input.dispatchMouseEvent' && msg.params?.type === 'mousePressed') {
      const { x, y } = msg.params;
      if (x >= 963 && x <= 1060 && y >= 336 && y <= 376) {
        menuOpen = !menuOpen;
        effortMenuOpen = false;
      } else if (menuOpen && x >= 768 && x <= 1052 && y >= 389 && y <= 593) {
        const idx = Math.min(3, Math.floor((y - 389) / 51));
        const m = modelNodes[idx];
        if (m && !m.upsell) {
          modelNodes.forEach(n => { n.checked = (n === m); });
          activeSub = m.sub;
          menuOpen = false;
          clickedModelSubs.push(m.sub);
        }
      } else if (menuOpen && x >= 768 && x <= 1052 && y >= 610 && y <= 646) {
        effortMenuOpen = true;
      } else if (effortMenuOpen) {
        effortMenuOpen = false;
        menuOpen = false;
      }
      return {};
    }
    if (msg.method === 'Input.dispatchKeyEvent' && msg.params?.type === 'keyDown' && msg.params.key === 'Escape') {
      menuOpen = false;
      effortMenuOpen = false;
      return {};
    }
    if (msg.method !== 'Runtime.evaluate') return {};
    const expr = String(msg.params?.expression || '');
    if (expr.includes('const isLogin')) return { result: { value: { url: 'https://gemini.google.com/app', isLogin: false, ready: true } } };
    if (expr.includes('const b = (') && expr.includes('getBoundingClientRect')) {
      if (expr.includes(')[0]')) return { result: { value: { x: 1011, y: 356 } } };
      return { result: { value: null } };
    }
    if (expr.includes('/*agava:model-menu-valid*/')) {
      return { result: { value: vm.runInNewContext(MODEL_MENU_VALID_EXPR, { document: fakeDocument, getComputedStyle: fakeGetComputedStyle, RegExp }) } };
    }
    if (expr.includes('/*agava:visible-menu-open*/')) return { result: { value: menuOpen || effortMenuOpen } };
    if (expr.includes('/*agava:read-model-items*/')) {
      return { result: { value: vm.runInNewContext(READ_MODEL_ITEMS_EXPR, { document: fakeDocument, getComputedStyle: fakeGetComputedStyle, RegExp }) } };
    }
    if (expr.includes('/*agava:find-model-item*/')) {
      const want = expr.includes('"neon"') ? 'mode-neon' : expr.includes('"helium"') ? 'mode-helium' : 'mode-auto';
      const n = modelNodes.find(m => m.modeId === want);
      const top = { 'mode-auto': 389, 'mode-helium': 440, 'mode-neon': 491 }[want];
      return { result: { value: { already: n.checked, locked: n.upsell, x: 910, y: top + 25 } } };
    }
    if (expr.includes('/*agava:find-effort-trigger*/')) {
      return { result: { value: menuOpen ? { x: 910, y: 628, controlsId: 'ng-menu-sub-2' } : null } };
    }
    if (expr.includes('/*agava:read-sub-efforts*/')) {
      if (!effortMenuOpen) return { result: { value: [] } };
      const labels = activeSub === 'Neon' ? ['Низкий', 'Средний', 'Высокий', 'Extra High'] : ['Низкий', 'Средний', 'Высокий'];
      return { result: { value: labels } };
    }
    return { result: { value: false } };
  };

  const browser = new GeminiBrowser(path.join(dir, 'profile'), {
    safeMode: false,
    safety: { profile: 'fast' },
    winHelper: makeMockWinHelper(),
    fetchImpl: makeMockFetch(),
    WebSocketImpl: makeMockWebSocketClass(wsHandler),
    sleepImpl: async () => {},
    rng: () => 0.2,
  });
  const disc = await browser.discoverModels();
  assert.equal(disc.ok, true, JSON.stringify(disc));
  const byWeb = Object.fromEntries(disc.models.map(m => [m.webName, m]));
  assert.deepEqual(Object.keys(byWeb), ['Авто', 'Helium', 'Neon', 'Carbon']);
  assert.deepEqual(byWeb.Neon.efforts, ['low', 'medium', 'high', 'extra_high']);
  assert.deepEqual(byWeb.Helium.efforts, ['low', 'medium', 'high']);
  assert.equal(byWeb.Carbon.locked, true);
  assert.equal(byWeb.Carbon.enabled, false);
  assert.deepEqual(byWeb.Carbon.efforts, []);
  assert.equal(clickedModelSubs.includes('Carbon'), false, 'Locked Carbon is never clicked');
  assert.equal(menuOpen || effortMenuOpen, false, 'No menu remains open after scan');
  assert.ok(modelNodes.find(m => m.sub === 'Neon').checked, 'Original Neon model restored after scan');

  // 3. Router /sync-models + /state immediate refresh + 0-model error surfacing.
  const { startRouter, resetHubMode } = require('../src/core/router.cjs');
  const uiToken = 'c'.repeat(48);
  let nextSyncResult = { ok: true, syncedAt: 1798447000000, models: disc.models };
  const mockBridge = {
    async syncModels() {
      if (!nextSyncResult.ok) throw new Error(nextSyncResult.error);
      const { saveGeminiWebModelsCache } = require('../src/core/gemini-web/bridge.cjs');
      const saved = saveGeminiWebModelsCache(dir, { syncedAt: nextSyncResult.syncedAt, models: nextSyncResult.models });
      return { ok: true, ...saved };
    },
    getSafetyStatus() { return {}; },
    async status() { return { running: false, models: readGeminiWebModelsCache(dir).models }; },
    close() {},
  };
  resetHubMode();
  const router = await startRouter({
    loadModels: () => [
      { id: 'web-neon-1', label: 'Neon (Web)', source: 'gemini-web', enabled: true, webName: 'Neon', webEfforts: ['low', 'medium', 'high'], slot: 450, thinkingSlots: {}, allowAsOrchestrator: true, allowAsExecutor: true },
    ],
    geminiWebConfig: () => ({ enabled: true, safeMode: true, cdpPort: 9333 }),
    geminiWebBridge: mockBridge,
    bypassConfig: () => ({ proxyEnabled: false }),
    uiTrigger: { token: uiToken, onTrigger() {} },
  });
  t.after(async () => { await router.close().catch(() => {}); resetHubMode(); });
  const originBase = new URL(router.cloudUrl).origin;
  const syncUrl = originBase + '/agava-hub/' + uiToken + '/gemini-web/sync-models';
  const stateUrl = originBase + '/agava-hub/' + uiToken + '/state';

  const r1 = await fetch(syncUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', Host: new URL(router.cloudUrl).host }, body: '{}' });
  assert.equal(r1.status, 200);
  const j1 = await r1.json();
  assert.equal(j1.ok, true);
  assert.ok(j1.models.length >= 3);
  const stRes = await fetch(stateUrl, { headers: { Host: new URL(router.cloudUrl).host } });
  const stJson = await stRes.json();
  assert.ok(Array.isArray(stJson.customModels) && stJson.customModels.some(cm => cm.source === 'gemini-web' && cm.label.includes('Neon')), '/__agava_hub__/state immediately reflects synced web models without restart');

  nextSyncResult = { ok: false, error: 'Не удалось открыть меню выбора моделей на gemini.google.com.' };
  const r2 = await fetch(syncUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', Host: new URL(router.cloudUrl).host }, body: '{}' });
  const j2 = await r2.json();
  assert.equal(j2.ok, false, 'Router returns ok:false with error when sync fails (never silent ok:true)');
  assert.match(j2.error, /меню выбора моделей/);
});


test('Bug 1 regression: Helium+medium and Neon+high route exact thinkingSlots -> bridge -> selectModel AFTER navigation with verified model button; never send on wrong model', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-gweb-bug1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  saveGeminiWebModelsCache(dir, {
    syncedAt: Date.now(),
    models: [
      { id: 'gemini-web-helium', webName: 'Helium', label: 'Helium', locked: false, efforts: ['low', 'medium', 'high'], enabled: true },
      { id: 'gemini-web-neon', webName: 'Neon', label: 'Neon', locked: false, efforts: ['low', 'medium', 'high'], enabled: true },
    ],
  });
  const store = new ConfigStore({
    isEncryptionAvailable: () => true,
    encryptString: s => Buffer.from(s),
    decryptString: b => Buffer.from(b).toString(),
  }, dir);
  store.saveGeminiWeb({ enabled: true, safety: { profile: 'fast' } });
  const resolved = store.resolvedModels();
  const alloc = allocateCatalogSlots({ models: {} }, resolved);
  const helium = alloc.find(m => m.id === 'gemini-web-helium');
  const neon = alloc.find(m => m.id === 'gemini-web-neon');
  const mergedCat = mergeCatalog({ models: { stock: { model: 'MODEL_PLACEHOLDER_M100' } } }, alloc);
  assert.ok(mergedCat.models[slug(helium) + '-medium'], 'Catalog exposes Helium Medium variant');

  const prevDir = process.env.AGAVA_DATA_DIR;
  process.env.AGAVA_DATA_DIR = dir;
  resetHubMode();
  const routerCalls = [];
  const router = await startRouter({
    loadModels: () => store.resolvedModels(),
    orchestratorConfig: () => ({ enabled: true, orchestratorModelId: 'gemini-4-neon', orchestratorEffort: 'medium' }),
    geminiWebConfig: () => store.readGeminiWeb(),
    geminiWebBridge: {
      async completeChat(chat, opts) {
        routerCalls.push(opts);
        return { choices: [{ index: 0, message: { role: 'assistant', content: 'ok-' + opts.webName + '-' + opts.effort }, finish_reason: 'stop' }] };
      },
      getSafetyStatus() { return {}; },
      pruneOrphaned() {},
      close() {},
    },
    bypassConfig: () => ({ proxyEnabled: false }),
  });
  t.after(async () => {
    await router.close().catch(() => {});
    resetHubMode();
    if (prevDir === undefined) delete process.env.AGAVA_DATA_DIR; else process.env.AGAVA_DATA_DIR = prevDir;
  });
  const baseUrl = router.cloudUrl;

  // 1. Exact thinkingSlots.medium placeholder sent on wire (model=gemini-web-helium, effort=medium, NOT reasoningEffort high!).
  const medSlotRes = await fetch(baseUrl + '/v1internal:generateContent', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'models/' + placeholder({ slot: helium.thinkingSlots.medium }), contents: [{ role: 'user', parts: [{ text: 'hi helium' }] }] }),
  });
  assert.equal(medSlotRes.status, 200);
  assert.equal(routerCalls[0].webName, 'Helium');
  assert.equal(routerCalls[0].effort, 'medium', 'Helium Medium slot must pass effort=medium, not default high');

  // 2. thinking variant slug with medium suffix even when a stale thinkingOverride exists.
  router.setThinkingOverride('gemini-web-helium', 'high');
  const slugMedRes = await fetch(baseUrl + '/v1internal:generateContent', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: `${slug(helium)}-medium`, contents: [{ role: 'user', parts: [{ text: 'hi helium slug' }] }] }),
  });
  assert.equal(slugMedRes.status, 200);
  assert.equal(routerCalls[1].webName, 'Helium');
  assert.equal(routerCalls[1].effort, 'medium', 'Explicit medium suffix must win over stale high override');

  // 3. Neon + high thinkingSlot.
  const neonHighRes = await fetch(baseUrl + '/v1internal:generateContent', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'MODEL_PLACEHOLDER_M' + neon.thinkingSlots.high, contents: [{ role: 'user', parts: [{ text: 'hi neon' }] }] }),
  });
  assert.equal(neonHighRes.status, 200);
  assert.equal(routerCalls[2].webName, 'Neon');
  assert.equal(routerCalls[2].effort, 'high');
  router.setThinkingOverride('gemini-web-helium', '');

  // 4. Bridge call order: selectModel runs AFTER newChat / navigateToChat, and failure to switch blocks sendAndWait.
  const mkFakeBrowser = (selRes, activeLabel) => {
    const order = [];
    return {
      order,
      sent: [],
      configure() {},
      async newChat() { order.push('newChat'); },
      async navigateToChat(url) { order.push('navigateToChat:' + url); },
      async selectModel(spec, eff) { order.push(`selectModel:${spec.webName}:${eff}`); return selRes; },
      async sendAndWait(text) { order.push('sendAndWait'); this.sent.push(text); return { ok: true, text: 'reply', url: 'https://gemini.google.com/app/conv-abc' }; },
    };
  };
  const fb = mkFakeBrowser({ ok: true, verified: true, modelPicked: true, effortPicked: true, actualModelText: 'Helium\nСредний' });
  const bridge = new GeminiWebBridge({
    dataDir: dir,
    browser: fb,
    getConfig: () => ({ enabled: true, safeMode: false, cdpPort: 9333 }),
    sleepImpl: async () => {},
    rng: () => 0.4,
  });
  await bridge.completeChat({ messages: [{ role: 'user', content: 'hello helium' }] }, { conversationId: 'c-bug1', webModelId: 'gemini-web-helium', effort: 'medium' });
  assert.deepEqual(fb.order.slice(0, 3), ['newChat', 'selectModel:Helium:medium', 'sendAndWait'], 'selectModel must run after newChat and before sendAndWait');

  // Continuation turn with model/effort changed -> navigateToChat then selectModel then send.
  await bridge.completeChat({ messages: [{ role: 'user', content: 'hello helium' }, { role: 'user', content: 'second turn' }] }, { conversationId: 'c-bug1', webModelId: 'gemini-web-neon', effort: 'high' });
  assert.deepEqual(fb.order.slice(3, 6), ['navigateToChat:https://gemini.google.com/app/conv-abc', 'selectModel:Neon:high', 'sendAndWait']);

  // Failure verification -> throws EGEMINIWEBMODEL and NEVER calls sendAndWait.
  const fbBad = mkFakeBrowser({ ok: false, verified: false, modelPicked: false, effortPicked: false, actualModelText: 'Neon' });
  const bridgeBad = new GeminiWebBridge({
    dataDir: dir,
    browser: fbBad,
    getConfig: () => ({ enabled: true, safeMode: false, cdpPort: 9333 }),
    sleepImpl: async () => {},
  });
  await assert.rejects(
    bridgeBad.completeChat({ messages: [{ role: 'user', content: 'must not send on Neon' }] }, { conversationId: 'c-bug1-fail', webModelId: 'gemini-web-helium', effort: 'medium' }),
    err => err && err.code === 'EGEMINIWEBMODEL',
  );
  assert.equal(fbBad.sent.length, 0, 'sendAndWait never called when model switch is unconfirmed');
});

test('Bug 1 regression: selectModel verifies bard-mode-menu-button label and retries once when click lands on Neon', async () => {
  let menuOpen = false;
  let activeMode = 'Neon';
  let firstClickMisses = true;
  const effReMatches = [];
  const wsHandler = msg => {
    if (msg.method === 'Input.dispatchMouseEvent' && msg.params?.type === 'mousePressed') {
      const { x, y } = msg.params;
      if (x === 50 && y === 40) { menuOpen = !menuOpen; return {}; }
      if (menuOpen && x === 100 && y === 100) {
        if (firstClickMisses) { firstClickMisses = false; activeMode = 'Neon'; } else { activeMode = 'Helium'; }
        menuOpen = false;
        return {};
      }
      menuOpen = false;
      return {};
    }
    if (msg.method === 'Input.dispatchKeyEvent' && msg.params?.key === 'Escape') { menuOpen = false; return {}; }
    if (msg.method === 'Runtime.evaluate') {
      const expr = String(msg.params?.expression || '');
      if (expr.includes('const isLogin')) return { result: { value: { isLogin: false, ready: true, pickerReady: true } } };
      if (expr.includes('const b = (') && expr.includes('getBoundingClientRect')) return { result: { value: expr.includes(')[0]') ? { x: 50, y: 40 } : null } };
      if (expr.includes('/*agava:model-menu-valid*/') || expr.includes('/*agava:visible-menu-open*/')) return { result: { value: menuOpen } };
      if (expr.includes('/*agava:find-model-item*/')) return { result: { value: { already: false, x: 100, y: 100 } } };
      if (expr.includes('/*agava:find-effort-trigger*/')) return { result: { value: menuOpen ? { x: 160, y: 110, controlsId: 'sub-eff' } : null } };
      if (expr.includes('/*agava:mode-btn-text*/')) return { result: { value: activeMode + (activeMode === 'Helium' ? '\nСредний' : '') } };
      if (expr.includes('const re = new RegExp(')) {
        const m = expr.match(/const re = new RegExp\(("(?:[^"\\]|\\.)*")/);
        if (m) effReMatches.push(JSON.parse(m[1]));
      }
      if (expr.includes('/*agava:find-eff-option*/')) return { result: { value: null } };
    }
    return {};
  };
  const b = new GeminiBrowser('/tmp/mock-sel-retry', {
    safeMode: false, safety: { profile: 'fast' }, sleepImpl: async () => {}, rng: () => 0.5,
    winHelper: makeMockWinHelper(), fetchImpl: makeMockFetch(), WebSocketImpl: makeMockWebSocketClass(wsHandler),
  });
  b.status = async () => ({ ready: true });
  b.evalOnPage = async () => ({ ready: true, pickerReady: true });
  const res = await b.selectModel({ id: 'gemini-web-helium', webName: 'Helium', label: 'Helium', efforts: ['low', 'medium', 'high'] }, 'medium');
  assert.equal(res.ok, true);
  assert.equal(res.retried, true, 'First unconfirmed selection triggered a retry');
  assert.equal(res.actualModelText.includes('Helium'), true);
  assert.ok(effReMatches.some(s => s.includes('medium') && s.includes('средн')), 'Effort regex covers RU "Средний" and EN "Medium"');
});

test('Bug 2 regression: GEMINI_INSPECT_EXPR & sendAndWait parse real Gemini DOM (response-container, message-content .markdown, thought separation, Stop button) and return promptly after Stop disappears', async () => {
  const vm = require('node:vm');

  const protoQsa = function (sel) {
    const sels = sel.split(',').map(s => s.trim()).filter(Boolean);
    const matchCompound = (el, comp) => {
      comp = comp.trim();
      if (!comp) return false;
      const tagMatch = comp.match(/^([a-zA-Z0-9-]+)/);
      if (tagMatch && el.tagName !== tagMatch[1].toUpperCase()) return false;
      const clsRe = /\.([a-zA-Z0-9_-]+)/g; let cm;
      while ((cm = clsRe.exec(comp))) if (!el.classList.contains(cm[1])) return false;
      const attrRe = /\[([a-zA-Z0-9_-]+)(?:([*]?=)["']?([^"'\]]+?)["']?(?:\s+i)?)?\]/g; let am;
      while ((am = attrRe.exec(comp))) {
        const actual = el.getAttribute(am[1]);
        if (actual === null) return false;
        if (am[3] !== undefined && !(am[2] === '*=' ? actual.includes(am[3]) : actual === am[3])) return false;
      }
      return true;
    };
    const matchesComplex = (el, s) => {
      const parts = s.split(/\s+/).filter(Boolean);
      if (!matchCompound(el, parts[parts.length - 1])) return false;
      let cur = el.parent;
      for (let i = parts.length - 2; i >= 0; i--) {
        while (cur && !matchCompound(cur, parts[i])) cur = cur.parent;
        if (!cur) return false;
        cur = cur.parent;
      }
      return true;
    };
    const out = [];
    const walk = node => {
      for (const ch of node.children || []) {
        if (ch._removed) continue;
        if (sels.some(s => matchesComplex(ch, s))) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  };

  const build = (tag, attrs = {}, kids = [], text = '') => {
    const kidsClean = (children) => children.filter(c => !c._removed).map(k => kidsClean(k.children || []).concat(c.innerText).join('\n')).filter(Boolean).join('\n');
    const n = {
      tagName: tag.toUpperCase(), attrs, children: [], _removed: false,
      get innerText() { return this._removed ? '' : (text || this.children.filter(c => !c._removed).map(c => c.innerText).filter(Boolean).join('\n')); },
      get textContent() { return this.innerText; },
      classList: { contains: c => (attrs.class || '').split(/\s+/).includes(c) },
      getAttribute: k => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
      getBoundingClientRect: () => (attrs.hidden ? { width: 0, height: 0 } : { width: 100, height: 30 }),
      querySelectorAll: protoQsa,
      querySelector(s) { return this.querySelectorAll(s)[0] || null; },
      closest() { return null; },
      contains(o) { if (this === o) return true; return this.children.some(c => !c._removed && c.contains(o)); },
      remove() { this._removed = true; },
      cloneNode() {
        const c = build(tag, { ...attrs }, [], text);
        c.children = kids.map(k => { const cc = k.cloneNode(); cc.parent = c; return cc; });
        return c;
      },
    };
    n.children = kids.map(k => { k.parent = n; return k; });
    return n;
  };

  const box = build('div', { contenteditable: 'true', role: 'textbox', class: 'ql-editor' }, [], '');
  const liveChildren = [];
  const doc = {
    body: { innerText: '' },
    querySelectorAll(sel) { return protoQsa.call({ children: [box, ...liveChildren] }, sel); },
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
  };
  const getComputedStyle = () => ({ display: 'block', visibility: 'visible' });

  const setDomMode = (mode, answerText = '') => {
    liveChildren.length = 0;
    if (mode === 'generating') {
      const rc = build('response-container', { class: 'response-container' }, [
        build('div', { class: 'presented-response-container' }, [
          build('div', { class: 'response-container-content' }, [build('thinking-dots-animation'), build('div', { class: 'gpi-static-text-loader' })]),
        ]),
      ]);
      liveChildren.push(build('pending-response', {}, [rc]));
      const stopBtn = build('button', { 'aria-label': 'Остановить генерацию ответа' }, [build('mat-icon', { fonticon: 'stop' }, [], 'stop')]);
      liveChildren.push(build('div', { 'data-test-id': 'send-button-container', class: 'send-button-container visible' }, [build('gem-icon-button', { class: 'send-button stop' }, [stopBtn])]));
    } else {
      const thoughts = build('model-thoughts', {}, [build('div', {}, [], 'SECRET CHAIN OF THOUGHTS')], 'Показать ход мыслей SECRET CHAIN OF THOUGHTS');
      const md = build('div', { class: 'markdown markdown-main-panel', 'aria-busy': 'false' }, [], answerText);
      const mc = build('message-content', {}, [md]);
      const rc = build('response-container', { class: 'response-container' }, [
        build('div', { class: 'response-container-content' }, [
          build('thinking-overlay'),
          thoughts,
          mc,
          build('sources-list', {}, [], 'Sources'),
          build('button', { 'aria-label': 'Копировать' }, [], 'content_copy'),
        ]),
      ]);
      liveChildren.push(build('model-response', {}, [rc]));
      liveChildren.push(build('div', { 'data-test-id': 'send-button-container' }, [build('button', { 'aria-label': 'Отправить сообщение' }, [], 'send')]));
    }
  };

  setDomMode('generating');
  const genRes = vm.runInNewContext(GEMINI_INSPECT_EXPR, { document: doc, getComputedStyle, location: { href: 'https://gemini.google.com/app' }, RegExp });
  assert.equal(genRes.generating, true, 'Stop button visible + thinking-dots-animation => generating=true');
  assert.equal(genRes.lastText, '', 'Loading placeholder produces no lastText');
  assert.equal(vm.runInNewContext(GEMINI_CLICK_SEND_EXPR, { document: doc, getComputedStyle }), false, 'Never clicks Stop button as Send');

  setDomMode('done', 'Привет! Это нормальный ответ.');
  const doneRes = vm.runInNewContext(GEMINI_INSPECT_EXPR, { document: doc, getComputedStyle, location: { href: 'https://gemini.google.com/app' }, RegExp });
  assert.equal(doneRes.generating, false, 'Stop gone -> generating=false');
  assert.equal(doneRes.lastText, 'Привет! Это нормальный ответ.', 'Extracts clean markdown answer');
  assert.equal(doneRes.lastText.includes('SECRET'), false, 'Thought blocks excluded from extracted answer');

  // Full sendAndWait CDP state machine: streams growing text and returns as soon as Stop disappears & text stabilizes.
  const phases = [
    { generating: true, responseCount: 1, lastText: '', errorText: '' },
    { generating: true, responseCount: 1, lastText: 'Частичный', errorText: '' },
    { generating: true, responseCount: 1, lastText: 'Частичный ответ.', errorText: '' },
    { generating: false, responseCount: 1, lastText: 'Частичный ответ. Финал.', errorText: '' },
    { generating: false, responseCount: 1, lastText: 'Частичный ответ. Финал.', errorText: '' },
    { generating: false, responseCount: 1, lastText: 'Частичный ответ. Финал.', errorText: '' },
    { generating: false, responseCount: 1, lastText: 'Частичный ответ. Финал.', errorText: '' },
  ];
  let tickIdx = 0;
  let ticks = 0;
  const ws = makeMockWebSocketClass(msg => {
    if (msg.method === 'Runtime.evaluate') {
      const expr = String(msg.params?.expression || '');
      if (expr.includes('const isLogin')) {
        const idx = tickIdx++;
        if (idx === 0) return { result: { value: { url: 'https://gemini.google.com/app', isLogin: false, ready: true, pickerReady: true, responseCount: 0, lastText: '', generating: false, errorText: '', inputLen: 0 } } };
        const p = phases[Math.min(phases.length - 1, idx - 1)];
        ticks = idx;
        return { result: { value: { url: 'https://gemini.google.com/app/abc', isLogin: false, ready: true, pickerReady: true, ...p, inputLen: 0 } } };
      }
      return { result: { value: true } };
    }
    return {};
  });
  let now = 100000;
  const b = new GeminiBrowser('/tmp/mock-sendwait-dom', {
    safeMode: false, safety: { profile: 'fast' }, nowImpl: () => now, sleepImpl: async (ms) => { now += ms; }, rng: () => 0.5,
    winHelper: makeMockWinHelper(), fetchImpl: makeMockFetch(), WebSocketImpl: ws,
  });
  b.ensureGeminiPage = async () => ({ url: 'https://gemini.google.com/app', webSocketDebuggerUrl: 'ws://mock' });
  const chunks = [];
  const res = await b.sendAndWait('Привет', { timeoutMs: 180000, pollIntervalMs: 500, onChunk: d => chunks.push(d) });
  assert.equal(res.text, 'Частичный ответ. Финал.');
  assert.ok(ticks <= 15 && ticks < 300, 'Returned promptly once Stop disappeared and text stabilized (ticks=' + ticks + ' of ~360 timeout ticks)');
  assert.equal(chunks.join(''), 'Частичный ответ. Финал.', 'Streamed chunks concatenate to final reply');
});

test('Bug 2 prompt size: buildToolProtocolHeader compacts tool schemas while keeping names/required/enum', () => {
  const longDesc = 'Very detailed parameter description that repeats context over and over. '.repeat(20);
  const tools = [{
    type: 'function',
    function: {
      name: 'run_command',
      description: 'Run a command. ' + longDesc,
      parameters: {
        type: 'object',
        description: longDesc,
        required: ['CommandLine'],
        properties: {
          CommandLine: { type: 'string', description: longDesc },
          Mode: { type: 'string', enum: ['a', 'b'], description: longDesc },
          Nested: { type: 'object', properties: { Inner: { type: 'string', description: longDesc, minLength: 3, maxLength: 500 } } },
        },
      },
    },
  }];
  const header = buildToolProtocolHeader(tools);
  assert.ok(header.includes('[AGAVA TOOL PROTOCOL]') && header.includes('run_command'));
  assert.ok(header.length < 1100, `Compact header is small (${header.length} chars vs verbose schema >3000)`);
  assert.equal(header.includes(longDesc), false, 'Verbose parameter descriptions stripped');
});


test('Google Web navigation fix: newChat uses SPA click (no Page.navigate) and navigateToChat skips Page.navigate when already on chat URL', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-gweb-nav-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let currentUrl = 'https://gemini.google.com/app/thread-xyz';
  let navigations = 0;
  let spaClicks = 0;
  const ws = makeMockWebSocketClass(msg => {
    if (msg.method === 'Page.navigate') {
      navigations += 1;
      currentUrl = msg.params?.url || currentUrl;
      return {};
    }
    if (msg.method === 'Runtime.evaluate') {
      const expr = String(msg.params?.expression || '');
      if (expr === 'location.href') return { result: { value: currentUrl } };
      if (expr.includes('/*agava:spa-new-chat*/')) {
        spaClicks += 1;
        currentUrl = 'https://gemini.google.com/app';
        return { result: { value: true } };
      }
      if (expr.includes('const isLogin')) {
        return { result: { value: { url: currentUrl, isLogin: false, ready: true, pickerReady: true, generating: false, responseCount: 0, lastText: '' } } };
      }
    }
    return {};
  });
  const b = new GeminiBrowser(path.join(dir, 'prof'), {
    safeMode: false, safety: { profile: 'fast' },
    winHelper: makeMockWinHelper(), fetchImpl: makeMockFetch(), WebSocketImpl: ws,
    sleepImpl: async () => {}, rng: () => 0.5,
  });
  b.ensureGeminiPage = async () => ({ id: 'p1', url: currentUrl, webSocketDebuggerUrl: 'ws://mock' });

  await b.newChat();
  assert.equal(spaClicks, 1, 'newChat clicked SPA "Новый чат" link');
  assert.equal(navigations, 0, 'newChat did NOT perform full Page.navigate reload when SPA link worked');

  await b.newChat();
  assert.equal(spaClicks, 1, 'newChat on bare /app does not even click/reload');
  assert.equal(navigations, 0, 'newChat on bare /app never reloads');

  await b.navigateToChat('https://gemini.google.com/app/conv-123');
  assert.equal(navigations, 1, 'navigateToChat navigates from bare /app via Page.navigate');

  navigations = 0;
  await b.navigateToChat('https://gemini.google.com/app/conv-123');
  assert.equal(navigations, 0, 'navigateToChat skips Page.navigate when already on target URL');

  await assert.rejects(b.navigateToChat('https://gemini.google.com/app'), /expected \/app\/<chatId>/, 'Bare /app rejected by navigateToChat');
});

test('Google Web thread URL persistence: saves only /app/<id>, ignores bare /app, and continuation sends delta without header', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-gweb-url-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let nextUrl = 'https://gemini.google.com/app';
  const sent = [];
  const navs = [];
  let newChats = 0;
  const fakeBrowser = {
    configure() {},
    async newChat() { newChats += 1; },
    async navigateToChat(url) { navs.push(url); },
    async selectModel() { return { ok: true, verified: true }; },
    async sendAndWait(prompt, opts) { sent.push({ prompt, attachments: opts.attachments }); return { ok: true, text: 'ok reply', url: nextUrl }; },
  };
  const tools = [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }];
  const bridge = new GeminiWebBridge({ dataDir: dir, browser: fakeBrowser, getConfig: () => ({ enabled: true, safeMode: false, cdpPort: 9333 }) });

  await bridge.completeChat({ messages: [{ role: 'user', content: 'hello' }], tools }, { conversationId: 'c-url', webModelId: 'gemini-web-helium', effort: 'low' });
  assert.equal(bridge.getThread('c-url').webUrl, '', 'Bare /app URL is never persisted');
  assert.equal(bridge.getThread('c-url').sentCount, 0);

  nextUrl = 'https://gemini.google.com/app/0a2b28656501e331';
  await bridge.completeChat({ messages: [{ role: 'user', content: 'hello' }], tools }, { conversationId: 'c-url', webModelId: 'gemini-web-helium', effort: 'low' });
  assert.equal(bridge.getThread('c-url').webUrl, 'https://gemini.google.com/app/0a2b28656501e331');
  assert.equal(sent.length, 2, 'Previous bare /app did not resume via navigateToChat');
  assert.ok(sent[1].prompt.includes('[AGAVA TOOL PROTOCOL]'));

  // Turn 2 continuation on saved /app/<id>
  await bridge.completeChat({
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'ok reply' },
      { role: 'user', content: 'second turn delta' },
    ],
    tools,
  }, { conversationId: 'c-url', webModelId: 'gemini-web-helium', effort: 'low' });
  assert.deepEqual(navs, ['https://gemini.google.com/app/0a2b28656501e331']);
  assert.equal(sent[2].prompt.includes('[AGAVA TOOL PROTOCOL]'), false, 'Continuation delta does NOT repeat tool protocol header');
  assert.ok(sent[2].prompt.includes('second turn delta'));

  // If a reply ever comes back with bare /app again, fall back to existing valid /app/<id> URL.
  nextUrl = 'https://gemini.google.com/app';
  await bridge.completeChat({
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'ok reply' },
      { role: 'user', content: 'second turn delta' },
      { role: 'assistant', content: 'ok reply' },
      { role: 'user', content: 'third turn' },
    ],
  }, { conversationId: 'c-url', webModelId: 'gemini-web-helium', effort: 'low' });
  assert.equal(bridge.getThread('c-url').webUrl, 'https://gemini.google.com/app/0a2b28656501e331');
  assert.ok(newChats >= 2);
});

test('Google Web large prompt attachment: routes oversized context via .txt file and deletes it afterwards', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-gweb-attach-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const seen = [];
  const fakeBrowser = {
    configure() {},
    async newChat() {},
    async navigateToChat() {},
    async selectModel() { return { ok: true }; },
    async sendAndWait(prompt, opts) {
      const txts = (opts.attachments || []).filter(f => f.endsWith('.txt'));
      seen.push({ prompt, txts, existed: txts.map(f => fs.existsSync(f)), contentLen: txts[0] && fs.existsSync(txts[0]) ? fs.readFileSync(txts[0], 'utf8').length : 0 });
      return { ok: true, text: 'done from attachment', url: 'https://gemini.google.com/app/big-ctx-1' };
    },
  };
  const bridge = new GeminiWebBridge({ dataDir: dir, browser: fakeBrowser, getConfig: () => ({ enabled: true, safeMode: false, cdpPort: 9333 }) });
  const bigSystem = 'You are a helpful coding assistant with strict instructions.\n\n'.repeat(1500); // ~85KB (>80KB inline threshold)
  const res = await bridge.completeChat({
    messages: [{ role: 'system', content: bigSystem }, { role: 'user', content: 'Summarize the plan briefly.' }],
  }, { conversationId: 'c-big' });
  assert.equal(res.choices[0].message.content, 'done from attachment');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].txts.length, 1, 'One .txt context file uploaded');
  assert.equal(seen[0].existed[0], true, '.txt file existed during sendAndWait');
  assert.ok(seen[0].prompt.length < 1500, `Composer prompt is compact (${seen[0].prompt.length} chars)`);
  assert.ok(seen[0].contentLen > 20000, 'Full context was written into the .txt attachment');
  assert.equal(fs.existsSync(seen[0].txts[0]), false, 'Temp .txt deleted in finally cleanup');
  assert.equal(fs.readdirSync(bridge.uploadsDir).length, 0);
});

test('Google Web sendAndWait watchdog: stuck loader triggers Stop click and explicit EGEMINIWEBSTUCK (statusCode 502)', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-gweb-stuck-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let now = 100000;
  let stopClicked = false;
  let inspects = 0;
  const ws = makeMockWebSocketClass(msg => {
    if (msg.method === 'Runtime.evaluate') {
      const expr = String(msg.params?.expression || '');
      if (expr.includes('const isLogin')) {
        inspects += 1;
        return {
          result: {
            value: inspects === 1
              ? { url: 'https://gemini.google.com/app', isLogin: false, ready: true, responseCount: 0, lastText: '', generating: false, inputLen: 0 }
              : { url: 'https://gemini.google.com/app', isLogin: false, ready: true, responseCount: 0, lastText: '', generating: true, inputLen: 0 },
          },
        };
      }
      if (expr.includes('/*agava:click-stop*/')) { stopClicked = true; return { result: { value: true } }; }
      return { result: { value: true } };
    }
    return {};
  });
  const b = new GeminiBrowser(path.join(dir, 'prof'), {
    safeMode: false, safety: { profile: 'fast' },
    nowImpl: () => now, sleepImpl: async ms => { now += ms; }, rng: () => 0.5,
    winHelper: makeMockWinHelper(), fetchImpl: makeMockFetch(), WebSocketImpl: ws,
  });
  b.ensureGeminiPage = async () => ({ url: 'https://gemini.google.com/app', webSocketDebuggerUrl: 'ws://mock' });
  b.stop = async () => ({ ok: true, stopped: true, clickedStop: true });

  await assert.rejects(
    b.sendAndWait('Проверка зависания', { timeoutMs: 30000, noStartTimeoutMs: 1200, pollIntervalMs: 200, maxInlineChars: 50000 }),
    err => {
      assert.equal(err.code, 'EGEMINIWEBSTUCK');
      assert.equal(err.statusCode, 502);
      assert.match(err.message, /https:\/\/gemini\.google\.com\/app/);
      assert.ok(!/Generation stopped\./.test(err.message) || err.message.includes('Generation stopped.'));
      return true;
    },
  );
  assert.equal(stopClicked, true, 'Watchdog clicked Stop button on Gemini page before throwing');
});

test('Google Web sendAndWait resolves bare /app to final /app/<chatId> before returning and tracks follow-up strictly', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-gweb-urlwait-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let now = 50000;
  let tick = 0;
  const ws = makeMockWebSocketClass(msg => {
    if (msg.method === 'Runtime.evaluate') {
      const expr = String(msg.params?.expression || '');
      if (expr === 'location.href') return { result: { value: 'https://gemini.google.com/app/final-chat-99' } };
      if (expr.includes('const isLogin')) {
        tick += 1;
        if (tick === 1) return { result: { value: { url: 'https://gemini.google.com/app/existing-1', isLogin: false, ready: true, responseCount: 1, lastText: 'Первый ответ', generating: false } } };
        if (tick <= 3) return { result: { value: { url: 'https://gemini.google.com/app', isLogin: false, ready: true, responseCount: 1, lastText: '', generating: true } } };
        return { result: { value: { url: 'https://gemini.google.com/app', isLogin: false, ready: true, responseCount: 2, lastText: 'Второй ответ', generating: false } } };
      }
      return { result: { value: true } };
    }
    return {};
  });
  const b = new GeminiBrowser(path.join(dir, 'prof'), {
    safeMode: false, safety: { profile: 'fast' },
    nowImpl: () => now, sleepImpl: async ms => { now += ms; }, rng: () => 0.5,
    winHelper: makeMockWinHelper(), fetchImpl: makeMockFetch(), WebSocketImpl: ws,
  });
  b.ensureGeminiPage = async () => ({ url: 'https://gemini.google.com/app', webSocketDebuggerUrl: 'ws://mock' });
  const res = await b.sendAndWait('Второй вопрос', { timeoutMs: 10000, pollIntervalMs: 100, stableWindowMs: 50, maxInlineChars: 50000 });
  assert.equal(res.text, 'Второй ответ', 'Never returns previous turn text when current response is still empty');
  assert.equal(res.url, 'https://gemini.google.com/app/final-chat-99');
});


test('Google Web thinking-aware watchdog: >40s active thinking never clicks Stop and returns final answer', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-gweb-think-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let now = 100000;
  let stopClicks = 0;
  let elapsedTick = 0;
  const ws = makeMockWebSocketClass(msg => {
    if (msg.method === 'Runtime.evaluate') {
      const expr = String(msg.params?.expression || '');
      if (expr.includes('const isLogin')) {
        elapsedTick += 1;
        if (elapsedTick === 1) {
          return { result: { value: { url: 'https://gemini.google.com/app', isLogin: false, ready: true, responseCount: 0, lastText: '', generating: false, thinkingActive: false, thoughtsLen: 0, pendingCount: 0, stopVisible: false } } };
        }
        const waited = now - 100000;
        if (waited < 50000) {
          return {
            result: {
              value: {
                url: 'https://gemini.google.com/app', isLogin: false, ready: true, responseCount: 0,
                lastText: '', generating: true, thinkingActive: true, thoughtsLen: Math.floor(waited / 200),
                pendingCount: 1, stopVisible: true,
              },
            },
          };
        }
        return {
          result: {
            value: {
              url: 'https://gemini.google.com/app/think-chat-1', isLogin: false, ready: true, responseCount: 1,
              lastText: 'Чистый финальный ответ после размышлений.', generating: false, thinkingActive: false,
              thoughtsLen: 400, pendingCount: 0, stopVisible: false,
            },
          },
        };
      }
      if (expr.includes('/*agava:click-stop*/')) { stopClicks += 1; return { result: { value: true } }; }
      return { result: { value: true } };
    }
    return {};
  });
  const b = new GeminiBrowser(path.join(dir, 'prof'), {
    safeMode: false, safety: { profile: 'fast' },
    nowImpl: () => now, sleepImpl: async ms => { now += ms; }, rng: () => 0.5,
    winHelper: makeMockWinHelper(), fetchImpl: makeMockFetch(), WebSocketImpl: ws,
  });
  b.ensureGeminiPage = async () => ({ url: 'https://gemini.google.com/app', webSocketDebuggerUrl: 'ws://mock' });
  b.stop = async () => { stopClicks += 1; return { ok: true, stopped: true }; };

  const res = await b.sendAndWait('Сложный вопрос', {
    timeoutMs: 120000, noStartTimeoutMs: 15000, thinkingTimeoutMs: 90000, pollIntervalMs: 2000, stableWindowMs: 1000, maxInlineChars: 50000,
  });
  assert.equal(stopClicks, 0, 'Watchdog must NEVER click Stop while model is actively thinking');
  assert.equal(res.text, 'Чистый финальный ответ после размышлений.');
  assert.equal(res.url, 'https://gemini.google.com/app/think-chat-1');
});

test('Google Web network reconnect tolerance: ERR_ABORTED / ERR_CONNECTION_CLOSED on processSession never stops generation', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-gweb-net-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let now = 200000;
  let stopClicks = 0;
  let tick = 0;
  class NetMockWS extends makeMockWebSocketClass(msg => {
    if (msg.method === 'Runtime.evaluate') {
      const expr = String(msg.params?.expression || '');
      if (expr.includes('const isLogin')) {
        tick += 1;
        if (tick === 1) return { result: { value: { url: 'https://gemini.google.com/app', isLogin: false, ready: true, responseCount: 0, lastText: '', generating: false } } };
        if (tick <= 4) return { result: { value: { url: 'https://gemini.google.com/app', isLogin: false, ready: true, responseCount: 0, lastText: '', generating: true, thinkingActive: true, pendingCount: 1, stopVisible: true } } };
        return { result: { value: { url: 'https://gemini.google.com/app/net-ok-1', isLogin: false, ready: true, responseCount: 1, lastText: 'Ответ после переподключения', generating: false, thinkingActive: false, stopVisible: false } } };
      }
      if (expr.includes('/*agava:click-stop*/')) { stopClicks += 1; return { result: { value: true } }; }
      return { result: { value: true } };
    }
    return {};
  }) {
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.method === 'Runtime.evaluate' && tick === 2) {
        queueMicrotask(() => {
          this._emit('message', { data: JSON.stringify({ method: 'Network.requestWillBeSent', params: { requestId: 'r1', request: { url: 'https://geminiweb-pa.clients6.google.com/v1/processSession?gsessionid=abc', method: 'GET' } } }) });
          this._emit('message', { data: JSON.stringify({ method: 'Network.loadingFailed', params: { requestId: 'r1', errorText: 'net::ERR_ABORTED', canceled: true } }) });
          this._emit('message', { data: JSON.stringify({ method: 'Network.loadingFailed', params: { requestId: 'r1', errorText: 'net::ERR_CONNECTION_CLOSED', canceled: false } }) });
        });
      }
      super.send(raw);
    }
  }
  const b = new GeminiBrowser(path.join(dir, 'prof'), {
    safeMode: false, safety: { profile: 'fast' },
    nowImpl: () => now, sleepImpl: async ms => { now += ms; }, rng: () => 0.5,
    winHelper: makeMockWinHelper(), fetchImpl: makeMockFetch(), WebSocketImpl: NetMockWS,
  });
  b.ensureGeminiPage = async () => ({ url: 'https://gemini.google.com/app', webSocketDebuggerUrl: 'ws://mock' });
  b.stop = async () => { stopClicks += 1; return { ok: true, stopped: true }; };

  const res = await b.sendAndWait('Проверка сети', { timeoutMs: 30000, pollIntervalMs: 300, stableWindowMs: 200, maxInlineChars: 50000 });
  assert.equal(stopClicks, 0, 'loadingFailed/ERR_ABORTED must NEVER trigger Stop');
  assert.equal(res.text, 'Ответ после переподключения');
});

test('Google Web Stop-button flicker grace period: brief empty gap before final answer never throws EGEMINIWEBEMPTY', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-gweb-flicker-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let now = 300000;
  let stopClicks = 0;
  let tick = 0;
  const states = [
    { url: 'https://gemini.google.com/app', isLogin: false, ready: true, responseCount: 0, lastText: '', generating: false },
    { url: 'https://gemini.google.com/app', isLogin: false, ready: true, responseCount: 0, lastText: '', generating: true, thinkingActive: true, stopVisible: true },
    { url: 'https://gemini.google.com/app/flk-1', isLogin: false, ready: true, responseCount: 0, lastText: '', generating: false, thinkingActive: false, stopVisible: false },
    { url: 'https://gemini.google.com/app/flk-1', isLogin: false, ready: true, responseCount: 0, lastText: '', generating: false, thinkingActive: false, stopVisible: false },
    { url: 'https://gemini.google.com/app/flk-1', isLogin: false, ready: true, responseCount: 0, lastText: '', generating: false, thinkingActive: false, stopVisible: false },
    { url: 'https://gemini.google.com/app/flk-1', isLogin: false, ready: true, responseCount: 1, lastText: 'Готовый ответ', generating: false, thinkingActive: false, stopVisible: false },
  ];
  const ws = makeMockWebSocketClass(msg => {
    if (msg.method === 'Runtime.evaluate') {
      const expr = String(msg.params?.expression || '');
      if (expr.includes('const isLogin')) {
        const s = states[Math.min(states.length - 1, tick++)];
        return { result: { value: s } };
      }
      if (expr.includes('/*agava:click-stop*/')) { stopClicks += 1; return { result: { value: true } }; }
      return { result: { value: true } };
    }
    return {};
  });
  const b = new GeminiBrowser(path.join(dir, 'prof'), {
    safeMode: false, safety: { profile: 'fast' },
    nowImpl: () => now, sleepImpl: async ms => { now += ms; }, rng: () => 0.5,
    winHelper: makeMockWinHelper(), fetchImpl: makeMockFetch(), WebSocketImpl: ws,
  });
  b.ensureGeminiPage = async () => ({ url: 'https://gemini.google.com/app', webSocketDebuggerUrl: 'ws://mock' });
  b.stop = async () => { stopClicks += 1; return { ok: true, stopped: true }; };

  const res = await b.sendAndWait('Проверка мигания', { timeoutMs: 20000, emptyGraceMs: 3000, pollIntervalMs: 500, stableWindowMs: 400, maxInlineChars: 50000 });
  assert.equal(stopClicks, 0);
  assert.equal(res.text, 'Готовый ответ');
});

test('Router retry-loop breaker: 2nd rapid EGEMINIWEBSTUCK downgrades 502 to non-retryable 400 FAILED_PRECONDITION', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-gweb-breaker-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const prevDir = process.env.AGAVA_DATA_DIR;
  process.env.AGAVA_DATA_DIR = dir;
  saveGeminiWebModelsCache(dir, {
    syncedAt: Date.now(),
    models: [{ id: 'gemini-web-helium', webName: 'Helium', label: 'Helium', locked: false, efforts: ['low', 'medium', 'high'], enabled: true }],
  });
  const store = new ConfigStore({
    isEncryptionAvailable: () => true, encryptString: s => Buffer.from(s), decryptString: b => Buffer.from(b).toString(),
  }, dir);
  store.saveGeminiWeb({ enabled: true, safety: { profile: 'fast' } });
  const resolved = store.resolvedModels();
  const alloc = allocateCatalogSlots({ models: {} }, resolved);
  const helium = alloc.find(m => m.id === 'gemini-web-helium');
  let nextErrCode = 'EGEMINIWEBSTUCK';
  resetHubMode();
  const router = await startRouter({
    loadModels: () => store.resolvedModels(),
    geminiWebConfig: () => store.readGeminiWeb(),
    geminiWebBridge: {
      async completeChat() {
        const err = new Error('Simulated stuck error');
        err.code = nextErrCode;
        err.statusCode = 502;
        throw err;
      },
      getSafetyStatus() { return {}; },
      pruneOrphaned() {},
      close() {},
    },
    bypassConfig: () => ({ proxyEnabled: false }),
  });
  t.after(async () => {
    await router.close().catch(() => {});
    resetHubMode();
    if (prevDir === undefined) delete process.env.AGAVA_DATA_DIR; else process.env.AGAVA_DATA_DIR = prevDir;
  });
  const callOnce = async (convId) => {
    const r = await fetch(router.cloudUrl + '/v1internal:generateContent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-conversation-id': convId },
      body: JSON.stringify({
        model: 'models/' + placeholder({ slot: helium.thinkingSlots.medium }),
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        metadata: { conversationId: convId },
      }),
    });
    return { status: r.status, body: await r.json() };
  };
  const first = await callOnce('loop-conv-1');
  assert.equal(first.status, 502, '1st stuck returns 502');
  const second = await callOnce('loop-conv-1');
  assert.equal(second.status, 400, '2nd rapid stuck downgrades to non-retryable 400');
  assert.equal(second.body.error.status, 'FAILED_PRECONDITION');
  nextErrCode = 'EGEMINIWEBMODEL';
  const modelErr = await callOnce('loop-conv-2');
  assert.equal(modelErr.status, 400, 'EGEMINIWEBMODEL is immediately non-retryable 400');
});


test('Google Web Usage cache: atomic disk persistence, RU/EN DOM parsing, manual-only refresh, PAUSED_SAFETY guard, and 15s throttle', async t => {
  const vm = require('node:vm');
  const { GEMINI_USAGE_EXPR } = require('../src/core/gemini-web/browser.cjs');
  const { readGeminiWebUsageCache, saveGeminiWebUsageCache, MANUAL_USAGE_COOLDOWN_MS } = require('../src/core/gemini-web/bridge.cjs');
  const { validateGlobalSettings } = require('../src/core/config.cjs');

  // 1. config.cjs showGeminiWebUsage default true and strict boolean validation
  assert.equal(validateGlobalSettings(undefined).showGeminiWebUsage, true);
  assert.equal(validateGlobalSettings({ showGeminiWebUsage: false }).showGeminiWebUsage, false);
  assert.throws(() => validateGlobalSettings({ showGeminiWebUsage: 'yes' }), /boolean/i);

  // 2. GEMINI_USAGE_EXPR parses real live RU /usage text and EN /usage text
  const runUsageExpr = (bodyText, href = 'https://gemini.google.com/usage') => vm.runInNewContext(GEMINI_USAGE_EXPR, {
    location: { href },
    document: { body: { innerText: bodyText }, querySelector: () => null, querySelectorAll: () => [] },
    RegExp,
  });
  const ruParsed = runUsageExpr([
    'Gemini',
    'Лимиты на использование',
    'PRO',
    'Обновлено только что',
    'Текущее использование',
    'info',
    'Использовано 42 %',
    'Лимит сбросится в 15:08',
    'Недельный лимит',
    'Лимит сбросится 29 дек. в 2:08',
    'Использовано 67 %',
    'Настройки использования',
  ].join('\n'));
  assert.equal(ruParsed.ready, true);
  assert.equal(ruParsed.plan, 'Google AI Pro');
  assert.equal(ruParsed.current.leftPct, 58);
  assert.equal(ruParsed.current.usedPct, 42);
  assert.equal(ruParsed.current.resetText, 'Лимит сбросится в 15:08');
  assert.equal(ruParsed.weekly.leftPct, 33);
  assert.equal(ruParsed.weekly.usedPct, 67);
  assert.equal(ruParsed.weekly.resetText, 'Лимит сбросится 29 дек. в 2:08');
  assert.equal(ruParsed.windows.length, 2);

  const enParsed = runUsageExpr([
    'Usage limits',
    'ULTRA',
    'Current usage',
    '25% used',
    'Resets at 4:00 PM',
    'Weekly limit',
    '80% left',
    'Resets Jan 2',
  ].join('\n'));
  assert.equal(enParsed.ready, true);
  assert.equal(enParsed.plan, 'Google AI Ultra');
  assert.equal(enParsed.current.leftPct, 75);
  assert.equal(enParsed.weekly.leftPct, 80);

  const loginParsed = runUsageExpr('Sign in', 'https://accounts.google.com/v3/signin');
  assert.equal(loginParsed.ready, false);
  assert.equal(loginParsed.isLogin, true);

  // 3. Persistent disk cache + manual-only refresh + 15s throttle + PAUSED_SAFETY guard
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-gweb-usage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = 5_000_000;
  let getUsageCalls = 0;
  const fakeBrowser = {
    configure() {},
    async status() { return { running: true, ready: true, isLogin: false }; },
    async getUsage() {
      getUsageCalls += 1;
      return {
        ok: true,
        plan: 'Google AI Pro',
        fetchedAt: now,
        current: { found: true, usedPct: 42, leftPct: 58, resetText: 'Лимит сбросится в 15:08' },
        weekly: { found: true, usedPct: 67, leftPct: 33, resetText: 'Лимит сбросится 29 дек. в 2:08' },
        windows: [
          { id: 'current', label: 'Current usage', usedPct: 42, leftPct: 58, resetText: 'Лимит сбросится в 15:08' },
          { id: 'weekly', label: 'Weekly limit', usedPct: 67, leftPct: 33, resetText: 'Лимит сбросится 29 дек. в 2:08' },
        ],
      };
    },
  };
  const bridge = new GeminiWebBridge({
    dataDir: dir,
    browser: fakeBrowser,
    getConfig: () => ({ enabled: true, safeMode: true, cdpPort: 9333 }),
    nowImpl: () => now,
  });

  // status({ withUsage: false }) NEVER calls browser.getUsage()
  await bridge.status({ withUsage: false });
  assert.equal(getUsageCalls, 0);

  // First manual refresh fetches and persists to gemini-web-usage.json
  const r1 = await bridge.refreshUsageManual({ force: true });
  assert.equal(r1.ok, true);
  assert.equal(getUsageCalls, 1);
  const disk = readGeminiWebUsageCache(dir);
  assert.equal(disk.checkedAt, now);
  assert.equal(disk.windows.length, 2);
  assert.equal(disk.windows[0].id, 'weekly');
  assert.equal(disk.windows[0].leftPct, 33);
  assert.equal(disk.windows[1].id, '5h');
  assert.equal(disk.windows[1].leftPct, 58);

  // Rapid second click within 15s is throttled (no browser hit)
  now += 5000;
  const r2 = await bridge.refreshUsageManual({ force: true });
  assert.equal(r2.throttled, true);
  assert.equal(getUsageCalls, 1);

  // After 15s, manual refresh works again
  now += MANUAL_USAGE_COOLDOWN_MS;
  const r3 = await bridge.refreshUsageManual({ force: true });
  assert.equal(r3.ok, true);
  assert.equal(getUsageCalls, 2);

  // PAUSED_SAFETY blocks manual usage refresh without touching Chrome
  bridge.safety.tripBreaker('captcha_detected', 'Captcha challenge', { safeMode: true });
  now += MANUAL_USAGE_COOLDOWN_MS + 1000;
  const rPaused = await bridge.refreshUsageManual({ force: true });
  assert.equal(rPaused.ok, false);
  assert.equal(rPaused.pausedSafety, true);
  assert.equal(getUsageCalls, 2, 'PAUSED_SAFETY must prevent browser.getUsage()');
});

test('Router exposes geminiWebUsage/showGeminiWebUsage in /state and POST /gemini-web/usage/refresh calls manual refresh', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-gweb-usage-rt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const prevDir = process.env.AGAVA_DATA_DIR;
  process.env.AGAVA_DATA_DIR = dir;
  const { saveGeminiWebUsageCache } = require('../src/core/gemini-web/bridge.cjs');
  saveGeminiWebUsageCache(dir, {
    checkedAt: 1798450000000,
    plan: 'Google AI Pro',
    windows: [{ id: 'weekly', label: 'Weekly limit', usedPct: 20, leftPct: 80, resetText: 'Resets Mon' }],
  });
  let refreshCalls = 0;
  const uiToken = 'd'.repeat(48);
  resetHubMode();
  const router = await startRouter({
    loadModels: () => [],
    geminiWebConfig: () => ({ enabled: true, safeMode: true, cdpPort: 9333 }),
    geminiWebBridge: {
      async refreshUsageManual() {
        refreshCalls += 1;
        return {
          ok: true,
          usage: {
            checkedAt: 1798450010000,
            plan: 'Google AI Pro',
            windows: [{ id: 'weekly', label: 'Weekly limit', usedPct: 25, leftPct: 75, resetText: 'Resets Mon' }],
          },
        };
      },
      getSafetyStatus() { return { breaker: null }; },
      pruneOrphaned() {},
      close() {},
    },
    bypassConfig: () => ({ proxyEnabled: false }),
    uiTrigger: { token: uiToken, onTrigger() {} },
  });
  t.after(async () => {
    await router.close().catch(() => {});
    resetHubMode();
    if (prevDir === undefined) delete process.env.AGAVA_DATA_DIR; else process.env.AGAVA_DATA_DIR = prevDir;
  });
  const originBase = new URL(router.cloudUrl).origin;
  const host = new URL(router.cloudUrl).host;
  const stRes = await fetch(originBase + '/agava-hub/' + uiToken + '/state', { headers: { Host: host } });
  const stJson = await stRes.json();
  assert.equal(stJson.showGeminiWebUsage, true);
  assert.equal(stJson.geminiWebEnabled, true);
  assert.equal(stJson.geminiWebUsage.windows[0].leftPct, 80);
  assert.equal(refreshCalls, 0, '/state read never triggers browser usage refresh');

  const refRes = await fetch(originBase + '/agava-hub/' + uiToken + '/gemini-web/usage/refresh', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Host: host }, body: '{"force":true}',
  });
  const refJson = await refRes.json();
  assert.equal(refJson.ok, true);
  assert.equal(refreshCalls, 1);
  assert.equal(refJson.usage.windows[0].leftPct, 75);
});

test('GEMINI_INSPECT_EXPR preserves <code-block>/<pre><code> verbatim without Copy code noise or markdown mangling', () => {
  const pythonSnippet = [
    'import ast',
    'OPS = {ast.Add: lambda a, b: a + b}',
    'def _eval(node):',
    '    return OPS[type(node.op)](_eval(node.left), _eval(node.right))',
    'if __name__ == "__main__":',
    '    expr = input("> ")',
    '    print(eval(compile(expr, "<calc>", mode="eval")))',
  ].join('\n');

  const jsonPayload = JSON.stringify({
    name: 'write_file',
    arguments: { Path: 'D:/calculator.py', Overwrite: true, Content: pythonSnippet },
  });

  const makeEl = (tag, { cls = '', text = '', children = [], attrs = {} } = {}) => {
    const el = {
      tagName: tag.toUpperCase(),
      className: cls,
      children,
      parentNode: null,
      _text: text,
      getAttribute: k => attrs[k] || null,
      getBoundingClientRect: () => ({ width: 200, height: 100 }),
      closest: sel => {
        let cur = el;
        while (cur) {
          if (sel === 'code-block' && cur.tagName === 'CODE-BLOCK') return cur;
          if (/button/.test(sel) && cur.tagName === 'BUTTON') return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      remove() {
        if (this.parentNode) {
          this.parentNode.children = this.parentNode.children.filter(c => c !== this);
        }
      },
      replaceChild(newNode, oldNode) {
        const idx = this.children.indexOf(oldNode);
        if (idx !== -1) {
          this.children[idx] = newNode;
          newNode.parentNode = this;
          oldNode.parentNode = null;
        }
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = n => {
          for (const ch of (n.children || [])) {
            const match =
              (sel.includes('code-block') && ch.tagName === 'CODE-BLOCK') ||
              (sel.includes('pre') && ch.tagName === 'PRE') ||
              (sel.includes('button') && ch.tagName === 'BUTTON') ||
              (sel.includes('.code-block-decoration span') && ch.className === 'lang-label') ||
              (sel.includes('message-content .markdown') && ch.className === 'markdown');
            if (match) out.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return out;
      },
      querySelector(sel) {
        if (sel.includes('code[data-test-id="code-content"]') || sel.includes('pre code') || sel.includes('code')) {
          const findCode = n => {
            for (const ch of (n.children || [])) {
              if (ch.tagName === 'CODE') return ch;
              const nested = findCode(ch);
              if (nested) return nested;
            }
            return null;
          };
          return findCode(this);
        }
        if (sel.includes('message-content .markdown')) {
          return this.querySelectorAll(sel)[0] || null;
        }
        return null;
      },
      cloneNode() {
        const clonedChildren = this.children.map(c => {
          const cc = c.cloneNode ? c.cloneNode(true) : { ...c };
          cc.parentNode = null;
          return cc;
        });
        const copy = makeEl(this.tagName, { cls: this.className, text: this._text, children: clonedChildren, attrs: { ...attrs } });
        for (const cc of clonedChildren) cc.parentNode = copy;
        return copy;
      },
      get textContent() {
        if (this.children.length === 0) return this._text;
        return this.children.map(c => c.textContent).join('');
      },
      get innerText() {
        return this.textContent;
      },
    };
    for (const ch of children) ch.parentNode = el;
    return el;
  };

  const langSpan = makeEl('span', { cls: 'lang-label', text: 'agava_tool_call' });
  const copyBtn = makeEl('button', { text: 'Копировать код' });
  const dec = makeEl('div', { cls: 'code-block-decoration', children: [langSpan, copyBtn] });
  const codeEl = makeEl('code', { cls: 'language-agava_tool_call', text: jsonPayload, attrs: { 'data-test-id': 'code-content' } });
  const preEl = makeEl('pre', { children: [codeEl] });
  const codeBlock = makeEl('code-block', { children: [dec, preEl] });
  const intro = makeEl('p', { text: 'Сейчас сохраню файл.' });
  const markdown = makeEl('div', { cls: 'markdown', children: [intro, codeBlock] });
  const resp = makeEl('model-response', { children: [markdown] });

  const document = {
    body: { innerText: '' },
    createTextNode: txt => ({ tagName: '#text', children: [], textContent: String(txt), cloneNode() { return { ...this }; } }),
    querySelector: () => null,
    querySelectorAll: sel => {
      if (sel.includes('model-response')) return [resp];
      return [];
    },
  };
  const res = require('node:vm').runInNewContext(GEMINI_INSPECT_EXPR, {
    document,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    location: { href: 'https://gemini.google.com/app/test123' },
    RegExp,
  });

  assert.equal(res.lastText.includes('Копировать код'), false, 'Copy button noise must be stripped');
  assert.equal(res.lastText.includes('```agava_tool_call'), true, 'Fence language must be preserved');
  assert.equal(res.lastText.includes('\\"__main__\\"'), true, 'Escaped quotes must stay intact');

  const parsed = parseAgavaToolCalls(res.lastText, ['write_file']);
  assert.equal(parsed.toolCalls.length, 1);
  assert.equal(parsed.toolCalls[0].function.name, 'write_file');
  const args = JSON.parse(parsed.toolCalls[0].function.arguments);
  assert.equal(args.Path, 'D:/calculator.py');
  assert.equal(args.Overwrite, true);
  assert.equal(args.Content, pythonSnippet);
  assert.equal(parsed.visibleText.includes('agava_tool_call'), false);
});

test('parseAgavaToolCalls & createToolCallStreamFilter support fenced agava_tool_call, ignore plain python/json fences, and keep XML compatibility', () => {
  const pyCode = [
    'OPS = {ast.Add: operator.add}',
    'def _eval(node):',
    '    return OPS[type(node.op)](_eval(node.left), _eval(node.right))',
    'if __name__ == "__main__":',
    '    print(eval("1+2", {"__builtins__": {}}, {}))',
  ].join('\n');

  const fencedCall = JSON.stringify({
    name: 'write_file',
    arguments: { Path: 'D:/calculator.py', Overwrite: true, Content: pyCode },
  });

  const sample = [
    'Пример кода (НЕ должен вызываться как тул):',
    '```python',
    pyCode,
    '```',
    'Пример обычного JSON (НЕ должен вызываться как тул):',
    '```json',
    '{"name":"write_file","arguments":{"Path":"D:/fake.py","Overwrite":true,"Content":"fake"}}',
    '```',
    'Настоящий fenced-вызов:',
    '```agava_tool_call',
    fencedCall,
    '```',
    'Совместимый XML-вызов вне код-блоков:',
    '<agava_tool_call>{"name":"read_file","arguments":{"Path":"D:/calculator.py"}}</agava_tool_call>',
  ].join('\n');

  const parsed = parseAgavaToolCalls(sample, ['write_file', 'read_file']);
  assert.equal(parsed.toolCalls.length, 2);
  assert.deepEqual(parsed.toolCalls.map(c => c.function.name), ['write_file', 'read_file']);
  const wfArgs = JSON.parse(parsed.toolCalls[0].function.arguments);
  assert.equal(wfArgs.Content, pyCode);
  assert.ok(parsed.visibleText.includes('D:/fake.py'), 'Plain json fence must remain visible text');
  assert.equal(parsed.visibleText.includes('agava_tool_call'), false, 'Tool call fences/tags must be stripped');

  const filter = createToolCallStreamFilter();
  let streamed = '';
  for (const part of ['Intro\n', '```py', 'thon\nprint("ok")\n```\n', '```agava_', 'tool_call\n', fencedCall + '\n', '```\n', 'After <agava_', 'tool_call>{"name":"read_file","arguments":{}}</agava_tool_call> done']) {
    streamed += filter.push(part);
  }
  streamed += filter.end();
  assert.equal(streamed.includes('print("ok")'), true, 'Regular python fence passes through stream');
  assert.equal(streamed.includes('agava_tool_call'), false, 'Fenced and XML tool calls suppressed in stream');
  assert.equal(streamed.includes('D:/calculator.py'), false, 'Tool payload suppressed in stream');
  assert.equal(streamed.includes('After  done'), true);
});

test('3.2.0: compact tool signatures, 7-min retry TTL, and superseded in-flight retry stop', async t => {
  const tools = Array.from({ length: 16 }, (_, i) => ({
    type: 'function',
    function: {
      name: `tool_${i}`,
      description: `Detailed tool ${i} description. `.repeat(10),
      parameters: {
        type: 'object',
        required: ['Path'],
        properties: {
          Path: { type: 'string', description: 'Absolute file path. '.repeat(8) },
          Mode: { type: 'string', enum: ['read', 'write'], description: 'Operation mode. '.repeat(8) },
        },
      },
    },
  }));
  const header = buildToolProtocolHeader(tools);
  assert.ok(header.includes('```agava_tool_call'), 'Keeps 3.1.1 fenced agava_tool_call protocol');
  assert.ok(header.includes('tool_0(Path: string, Mode?: "read"|"write")'), 'Single-line compact signature');
  assert.ok(header.length < 3200, `16 verbose tools fit in <3200 chars (got ${header.length})`);

  const routerSrc = fs.readFileSync(path.join(__dirname, '../src/core/router.cjs'), 'utf8');
  assert.ok(routerSrc.includes('const GWEB_RETRY_TTL_MS = 420000;'), 'Retry TTL raised to 420s (>300s timeout)');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-gweb-supersede-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stops = [];
  let releaseFirst;
  const firstGate = new Promise(r => { releaseFirst = r; });
  let sendCount = 0;
  const bridge = new GeminiWebBridge({
    dataDir: dir,
    getConfig: () => ({ enabled: true, safeMode: false, safety: { profile: 'fast' } }),
    browser: {
      configure() {},
      async newChat() {},
      async navigateToChat() {},
      async selectModel() { return { ok: true, verified: true }; },
      async stop(reason) { stops.push(reason); return { ok: true }; },
      async sendAndWait() {
        sendCount += 1;
        if (sendCount === 1) await firstGate;
        return { text: 'ok-' + sendCount, url: 'https://gemini.google.com/app/thread1' };
      },
    },
  });
  const p1 = bridge.completeChat({ model: 'gemini-web-neon', messages: [{ role: 'user', content: 'first' }] }, { conversationId: 'c1', roleKey: 'orchestrator' });
  await new Promise(r => setTimeout(r, 20));
  const p2 = bridge.completeChat({ model: 'gemini-web-neon', messages: [{ role: 'user', content: 'retry' }] }, { conversationId: 'c1', roleKey: 'orchestrator' });
  assert.ok(stops.includes('superseded_retry'), 'New retry stops stale in-flight generation');
  releaseFirst();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.choices[0].message.content, 'ok-1');
  assert.equal(r2.choices[0].message.content, 'ok-2');
});

test('3.2.0: parseUsageResetTime handles RU/EN times, dates, year rollover, and relative durations', () => {
  const { parseUsageResetTime, normalizeUsageWindows } = require('../src/core/gemini-web/bridge.cjs');
  const ref = new Date(2026, 11, 28, 12, 44, 0, 0).getTime(); // 2026-12-28 12:44 local

  const ruTime = parseUsageResetTime('Лимит сбросится в 15:08', ref);
  const ruTimeDt = new Date(ruTime.resetAt);
  assert.equal(ruTimeDt.getDate(), 28);
  assert.equal(ruTimeDt.getHours(), 15);
  assert.equal(ruTimeDt.getMinutes(), 8);

  const ruPast = parseUsageResetTime('Сбросится в 09:00', ref);
  assert.equal(new Date(ruPast.resetAt).getDate(), 29, 'Past time rolls to tomorrow');

  const ruDate = parseUsageResetTime('Лимит сбросится 29 дек. в 2:08', ref);
  const ruDateDt = new Date(ruDate.resetAt);
  assert.equal(ruDateDt.getFullYear(), 2026);
  assert.equal(ruDateDt.getMonth(), 11);
  assert.equal(ruDateDt.getDate(), 29);
  assert.equal(ruDateDt.getHours(), 2);
  assert.equal(ruDateDt.getMinutes(), 8);

  const ruYear = parseUsageResetTime('Лимит сбросится 2 янв. в 14:30', ref);
  const ruYearDt = new Date(ruYear.resetAt);
  assert.equal(ruYearDt.getFullYear(), 2027, 'Jan rolls over to next year from Dec');
  assert.equal(ruYearDt.getMonth(), 0);
  assert.equal(ruYearDt.getDate(), 2);

  const enTime = parseUsageResetTime('Resets at 3:08 PM', ref);
  assert.equal(new Date(enTime.resetAt).getHours(), 15);
  assert.equal(new Date(enTime.resetAt).getMinutes(), 8);

  const enDate = parseUsageResetTime('Resets Dec 29, 2:08 AM', ref);
  assert.equal(new Date(enDate.resetAt).getMonth(), 11);
  assert.equal(new Date(enDate.resetAt).getDate(), 29);
  assert.equal(new Date(enDate.resetAt).getHours(), 2);

  const enRel = parseUsageResetTime('Resets in 2h 24m', ref);
  assert.equal(Math.round((enRel.resetAt - ref) / 60000), 144);

  const ruRel = parseUsageResetTime('через 6 дн. 2 ч', ref);
  assert.equal(Math.round((ruRel.resetAt - ref) / 3600000), 146);

  const wins = normalizeUsageWindows({
    checkedAt: ref,
    windows: [
      { id: 'current', label: 'Current usage', usedPct: 42, leftPct: 58, resetText: 'Лимит сбросится в 15:08' },
      { id: 'weekly', label: 'Weekly limit', usedPct: 67, leftPct: 33, resetText: 'Лимит сбросится 29 дек. в 2:08' },
    ],
  });
  assert.deepEqual(wins.map(w => w.id), ['weekly', '5h'], 'Weekly limit must come before 5h limit');
  assert.deepEqual(wins.map(w => w.label), ['Weekly limit', '5h limit']);
  assert.ok(wins[0].resetAt > ref && wins[1].resetAt > ref);
});

test('3.2.0: autoStart/autoHide config defaults, validation, and ConfigStore persistence', t => {
  const def = validateGeminiWebSettings(undefined, { tolerant: true });
  assert.equal(def.autoStart, false, 'autoStart defaults to false');
  assert.equal(def.autoHide, true, 'autoHide defaults to true');

  const legacy = validateGeminiWebSettings({ enabled: true, cdpPort: 9333 }, { tolerant: true });
  assert.equal(legacy.autoStart, false, 'Legacy config without autoStart defaults to false');
  assert.equal(legacy.autoHide, true, 'Legacy config without autoHide defaults to true');

  assert.throws(() => validateGeminiWebSettings({ autoStart: 'yes' }), /autoStart must be a boolean/);
  assert.throws(() => validateGeminiWebSettings({ autoHide: 1 }), /autoHide must be a boolean/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-gweb-autostart-cfg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new ConfigStore(
    { isEncryptionAvailable: () => true, encryptString: s => Buffer.from(s), decryptString: b => Buffer.from(b).toString() },
    dir
  );
  store.saveGeminiWeb({ enabled: true, autoStart: true, autoHide: false });
  const saved = store.readGeminiWeb();
  assert.equal(saved.enabled, true);
  assert.equal(saved.autoStart, true);
  assert.equal(saved.autoHide, false);
  store.saveGeminiWeb({ autoHide: true });
  const saved2 = store.readGeminiWeb();
  assert.equal(saved2.autoStart, true, 'Partial save preserves autoStart');
  assert.equal(saved2.autoHide, true);
});

test('3.2.0: GeminiWebBridge.maybeAutoStart skips properly, attaches without duplicate spawn, respects manual showBrowser, and never calls getUsage/discoverModels', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-gweb-autostart-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fakeExe = path.join(dir, 'chrome.exe');
  fs.writeFileSync(fakeExe, 'stub');

  const makeMockBrowser = (initialAlive = false) => {
    const calls = { launch: [], ensurePage: 0, hide: 0, hideRetry: 0, status: 0, getUsage: 0, discoverModels: 0 };
    let alive = initialAlive;
    return {
      calls,
      fsImpl: fs,
      resolveBrowserBinary: () => fakeExe,
      cdpAlive: async () => alive,
      ensureGeminiPage: async () => { calls.ensurePage += 1; return { id: 'p1', url: 'https://gemini.google.com/app' }; },
      setWindowVisible: async visible => { if (!visible) calls.hide += 1; },
      hideWindowWithRetry: async ({ shouldAbort } = {}) => {
        if (typeof shouldAbort === 'function' && shouldAbort()) return false;
        calls.hideRetry += 1;
        return true;
      },
      launch: async opts => {
        calls.launch.push(opts);
        alive = true;
        return { running: true, visible: Boolean(opts && opts.visible), isLogin: false };
      },
      status: async () => { calls.status += 1; return { running: alive, visible: false, isLogin: false }; },
      getUsage: async () => { calls.getUsage += 1; throw new Error('must not be called'); },
      discoverModels: async () => { calls.discoverModels += 1; throw new Error('must not be called'); },
      close: async () => {},
    };
  };

  // 1) Test env skips immediately.
  const b1 = makeMockBrowser(false);
  const br1 = new GeminiWebBridge({ dataDir: dir, browser: b1, getConfig: () => ({ enabled: true, autoStart: true, autoHide: true, chromePath: fakeExe }) });
  const rTest = await br1.maybeAutoStart({ env: { NODE_ENV: 'test' } });
  assert.equal(rTest.skipped, true);
  assert.equal(rTest.reason, 'test_env');
  assert.equal(b1.calls.launch.length, 0);

  const rFlag = await br1.maybeAutoStart({ env: { AGAVA_DISABLE_GWEB_AUTOSTART: '1' } });
  assert.equal(rFlag.skipped, true);
  assert.equal(rFlag.reason, 'test_env');

  // 2) Disabled or autoStart=false skips.
  const brDisabled = new GeminiWebBridge({ dataDir: dir, browser: b1, getConfig: () => ({ enabled: true, autoStart: false, autoHide: true, chromePath: fakeExe }) });
  assert.equal((await brDisabled.maybeAutoStart({ env: {} })).reason, 'disabled');
  assert.equal(b1.calls.launch.length, 0);

  // 3) Missing browser binary skips quietly.
  const bNoBin = makeMockBrowser(false);
  bNoBin.resolveBrowserBinary = () => path.join(dir, 'missing.exe');
  const brNoBin = new GeminiWebBridge({ dataDir: dir, browser: bNoBin, getConfig: () => ({ enabled: true, autoStart: true, autoHide: true }) });
  assert.equal((await brNoBin.maybeAutoStart({ env: {} })).reason, 'no_browser');

  // 4) PAUSED_SAFETY skips quietly without showing browser.
  const bSafe = makeMockBrowser(false);
  const brSafe = new GeminiWebBridge({ dataDir: dir, browser: bSafe, getConfig: () => ({ enabled: true, autoStart: true, autoHide: true, chromePath: fakeExe }) });
  brSafe.safety.tripBreaker('captcha', 'Captcha detected', { profile: 'balanced', circuitBreakerEnabled: true });
  assert.equal((await brSafe.maybeAutoStart({ env: {} })).reason, 'paused_safety');
  assert.equal(bSafe.calls.launch.length, 0);

  // 5) Fresh launch with autoHide: true launches hidden, never calls getUsage/discoverModels.
  const bLaunch = makeMockBrowser(false);
  const brLaunch = new GeminiWebBridge({ dataDir: dir, browser: bLaunch, getConfig: () => ({ enabled: true, autoStart: true, autoHide: true, chromePath: fakeExe }) });
  brLaunch.safety.resetSafetyBreaker();
  const rLaunch = await brLaunch.maybeAutoStart({ env: {} });
  assert.equal(rLaunch.skipped, false);
  assert.equal(rLaunch.attached, false);
  assert.equal(bLaunch.calls.launch.length, 1);
  assert.equal(bLaunch.calls.launch[0].visible, false);
  assert.equal(bLaunch.calls.getUsage, 0);
  assert.equal(bLaunch.calls.discoverModels, 0);

  // 6) Already alive CDP attaches WITHOUT spawning a second browser and hides when autoHide=true.
  const bAlive = makeMockBrowser(true);
  const brAlive = new GeminiWebBridge({ dataDir: dir, browser: bAlive, getConfig: () => ({ enabled: true, autoStart: true, autoHide: true, chromePath: fakeExe }) });
  const rAlive = await brAlive.maybeAutoStart({ env: {} });
  assert.equal(rAlive.skipped, false);
  assert.equal(rAlive.attached, true);
  assert.equal(bAlive.calls.launch.length, 0, 'Must NOT spawn a second browser when CDP is already alive');
  assert.equal(bAlive.calls.ensurePage, 1);
  assert.equal(bAlive.calls.hideRetry, 1);

  // 7) Manual showBrowser() overrides auto-hide.
  const bManual = makeMockBrowser(true);
  const brManual = new GeminiWebBridge({ dataDir: dir, browser: bManual, getConfig: () => ({ enabled: true, autoStart: true, autoHide: true, chromePath: fakeExe }) });
  await brManual.showBrowser();
  const rManual = await brManual.maybeAutoStart({ env: {} });
  assert.equal(rManual.attached, true);
  assert.equal(bManual.calls.hideRetry, 0, 'Manual showBrowser() prevents auto-hide');
  assert.equal(bManual.calls.hide, 0);
});
