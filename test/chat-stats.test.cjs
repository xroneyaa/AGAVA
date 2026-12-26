'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const {
  CHAT_STATS_SCHEMA_VERSION,
  DEFAULT_ORPHAN_GRACE_MS,
  sanitizeChatId,
  extractQuotaBucketsFromPayload,
  readAntigravityConversationIds,
  createChatStatsStore,
} = require('../src/core/chat-stats.cjs');
const { startRouter } = require('../src/core/router.cjs');

function makeTempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-chat-stats-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function snap5h(remainingPct, resetTime) {
  return [{ family: 'gemini', window: '5h', bucketKey: 'g-5h', remainingPct, resetTime: resetTime || null, source: 'summary' }];
}

function httpJson(originHost, port, method, urlPath, bodyObj, extraHeaders = {}) {
  const body = bodyObj !== undefined ? JSON.stringify(bodyObj) : null;
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      method,
      path: urlPath,
      headers: Object.assign({
        Host: originHost,
        ...(body !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}),
      }, extraHeaders),
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch { /* ignore */ }
        resolve({ statusCode: res.statusCode, json, raw });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

test('chat-stats accumulates Google 5h/weekly spend and supports >100% across window resets (80 + 45 = 125)', (t) => {
  const root = makeTempRoot(t);
  const statsDir = path.join(root, 'stats');
  let clock = 1_700_000_000_000;
  const store = createChatStatsStore({ statsDir, nowFn: () => clock, debounceMs: 60000 });
  t.after(() => store.close());

  const chatId = 'chat-quota-125';
  const rt5h1 = '2026-12-26T15:00:00.000Z';
  const rt5h2 = '2026-12-26T20:00:00.000Z';
  const rtWk1 = '2027-01-02T20:00:00.000Z';
  const rtWk2 = '2027-01-09T20:00:00.000Z';
  store.ingestQuotaSnapshot([
    { family: 'gemini', window: '5h', bucketKey: 'g-5h', remainingPct: 100, resetTime: rt5h1, source: 'summary' },
    { family: 'gemini', window: 'weekly', bucketKey: 'g-w', remainingPct: 100, resetTime: rtWk1, source: 'summary' },
  ]);
  assert.equal(store.getGoogleQuota(chatId).gemini.spent5hPct, 0, 'Baseline snapshot alone spends 0%');

  // Spend 80% of 5h and 10% of weekly.
  clock += 1000;
  store.noteNativeRequest(chatId, 'gemini-4-neon-high');
  store.ingestQuotaSnapshot([
    { family: 'gemini', window: '5h', bucketKey: 'g-5h', remainingPct: 20, resetTime: rt5h1, source: 'summary' },
    { family: 'gemini', window: 'weekly', bucketKey: 'g-w', remainingPct: 90, resetTime: rtWk1, source: 'summary' },
  ]);
  assert.equal(store.getGoogleQuota(chatId).gemini.spent5hPct, 80);
  assert.equal(store.getGoogleQuota(chatId).gemini.spentWeeklyPct, 10);

  // Window resets back to 100% with resetTime advanced: updates baseline, never subtracts/zeros or credits on reset observation.
  clock += 1000;
  store.noteNativeRequest(chatId, 'gemini-4-neon-high');
  store.ingestQuotaSnapshot([
    { family: 'gemini', window: '5h', bucketKey: 'g-5h', remainingPct: 100, resetTime: rt5h2, source: 'summary' },
    { family: 'gemini', window: 'weekly', bucketKey: 'g-w', remainingPct: 100, resetTime: rtWk2, source: 'summary' },
  ]);
  assert.equal(store.getGoogleQuota(chatId).gemini.spent5hPct, 80, 'Reset to 100% never subtracts, zeroes or credits spend on reset observation');
  assert.equal(store.getGoogleQuota(chatId).gemini.spentWeeklyPct, 10);

  // Burn 45% of the fresh 5h window (55% left) and 45% of the fresh weekly window (55% left) after confirmed request.
  clock += 1000;
  store.noteNativeRequest(chatId, 'gemini-4-neon-high');
  store.ingestQuotaSnapshot([
    { family: 'gemini', window: '5h', bucketKey: 'g-5h', remainingPct: 55, resetTime: rt5h2, source: 'summary' },
    { family: 'gemini', window: 'weekly', bucketKey: 'g-w', remainingPct: 55, resetTime: rtWk2, source: 'summary' },
  ]);
  const after = store.getGoogleQuota(chatId).gemini;
  assert.equal(after.spent5hPct, 125, '80% before reset + 45% after reset must equal 125% (unclamped)');
  assert.equal(after.spentWeeklyPct, 55);

  // Direct post-reset jump (20% -> 55%) WITHOUT resetTime advancing never mints 100 - newPct.
  const statsDir2 = path.join(root, 'stats-direct');
  const store2 = createChatStatsStore({ statsDir: statsDir2, nowFn: () => clock, debounceMs: 60000 });
  t.after(() => store2.close());
  store2.ingestQuotaSnapshot(snap5h(100, rt5h1));
  store2.noteNativeRequest('chat-direct', 'gemini-4-neon-high');
  store2.ingestQuotaSnapshot(snap5h(20, rt5h1));
  assert.equal(store2.getGoogleQuota('chat-direct').gemini.spent5hPct, 80);
  clock += 500;
  store2.noteNativeRequest('chat-direct', 'gemini-4-neon-high');
  store2.ingestQuotaSnapshot(snap5h(55, rt5h1)); // stale bounce, same resetTime
  assert.equal(store2.getGoogleQuota('chat-direct').gemini.spent5hPct, 80, 'Upward bounce 20->55 without resetTime advance credits 0');
  assert.equal(store2._getLastSeenQuota()['gemini:5h'].remainingPct, 20, 'Baseline floor stays 20 on unconfirmed upward bounce');

  // Confirmed reset (resetTime advanced) updates baseline to 55 with 0 credit on the reset observation.
  clock += 500;
  store2.ingestQuotaSnapshot(snap5h(55, rt5h2));
  assert.equal(store2.getGoogleQuota('chat-direct').gemini.spent5hPct, 80, 'Reset observation itself credits 0');
  assert.equal(store2._getLastSeenQuota()['gemini:5h'].remainingPct, 55, 'Baseline updated to 55 on confirmed reset');

  // Post-reset spend counted ONLY after a confirmed new native request.
  store2.ingestQuotaSnapshot(snap5h(40, rt5h2)); // no request since reset -> 0
  assert.equal(store2.getGoogleQuota('chat-direct').gemini.spent5hPct, 80, 'Drop after reset without a new confirmed request credits 0');
  clock += 500;
  store2.noteNativeRequest('chat-direct', 'gemini-4-neon-high');
  store2.ingestQuotaSnapshot(snap5h(30, rt5h2)); // 40 -> 30 = +10
  assert.equal(store2.getGoogleQuota('chat-direct').gemini.spent5hPct, 90, 'Post-reset confirmed-request drop adds exact delta (80 + 10 = 90)');
});

test('chat-stats persists to <chatId>.json with schemaVersion 1 and reloads baseline + models across store restarts', (t) => {
  const root = makeTempRoot(t);
  const statsDir = path.join(root, 'stats');
  let clock = 1_700_000_100_000;
  const store1 = createChatStatsStore({ statsDir, nowFn: () => clock, debounceMs: 60000 });

  store1.recordModelUsage('persist-chat-1', {
    key: 'native:gemini-4-neon', label: 'Gemini Neon', modelId: 'gemini-4-neon-high',
    source: 'native', role: 'orchestrator', isGemini: true,
    inputTokens: 1000, outputTokens: 200, cachedTokens: 50, contextWindow: 256000,
  });
  store1.recordModelUsage('persist-chat-1', {
    key: 'custom:k1', label: 'Kimi K3.2', modelId: 'kimi-k3.2',
    source: 'custom', role: 'executor', isGemini: false,
    inputTokens: 500, outputTokens: 100, contextWindow: 262144,
  });
  store1.ingestQuotaSnapshot(snap5h(75));
  clock += 1000;
  store1.noteNativeRequest('persist-chat-1', 'gemini-4-neon-high');
  store1.ingestQuotaSnapshot(snap5h(60)); // 15% spent after confirmed native request
  store1.close();

  const filePath = path.join(statsDir, 'persist-chat-1.json');
  assert.equal(fs.existsSync(filePath), true, 'Persisted file exists on disk');
  const onDisk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.equal(onDisk.schemaVersion, CHAT_STATS_SCHEMA_VERSION);
  assert.equal(onDisk.chatId, 'persist-chat-1');
  assert.equal(onDisk.googleQuota.gemini.spent5hPct, 15);
  assert.equal(onDisk.models['native:gemini-4-neon'].inputTokens, 1000);
  assert.equal(onDisk.models['custom:k1'].totalTokens, 600);
  assert.ok(fs.existsSync(path.join(statsDir, '_baseline.json')), '_baseline.json persisted');

  const store2 = createChatStatsStore({ statsDir, nowFn: () => clock, debounceMs: 60000 });
  t.after(() => store2.close());
  assert.equal(store2.getGoogleQuota('persist-chat-1').gemini.spent5hPct, 15, 'Spend reloaded from disk');
  assert.equal(store2.getModelsList('persist-chat-1').length, 2);

  // Continue spending from persisted baseline (60% -> 50% = +10%).
  clock += 1000;
  store2.noteNativeRequest('persist-chat-1', 'gemini-4-neon-high');
  store2.ingestQuotaSnapshot(snap5h(50));
  assert.equal(store2.getGoogleQuota('persist-chat-1').gemini.spent5hPct, 25, 'Baseline from _baseline.json preserved across restart');

  // Refill without confirmed native burn never reduces spend.
  clock += 1000;
  store2.ingestQuotaSnapshot(snap5h(100));
  assert.equal(store2.getGoogleQuota('persist-chat-1').gemini.spent5hPct, 25);
});

test('chat-stats sanitizeChatId prevents path traversal and writes only inside statsDir', (t) => {
  const root = makeTempRoot(t);
  const statsDir = path.join(root, 'stats');
  for (const bad of ['../../../etc/passwd', '..\\..\\evil', 'a/b', 'sub/dir/file', '..', '.', '']) {
    const s = sanitizeChatId(bad);
    if (bad === '') assert.equal(s, '');
    else {
      assert.ok(s && s.length > 0);
      assert.equal(s.includes('/'), false);
      assert.equal(s.includes('\\'), false);
      assert.equal(s.includes('..'), false);
    }
  }

  const store = createChatStatsStore({ statsDir, debounceMs: 60000 });
  t.after(() => store.close());
  const traversalId = '../../outside/evil';
  store.recordModelUsage(traversalId, { key: 'custom:x', inputTokens: 10, outputTokens: 5 });
  store.flushAll();

  assert.deepEqual(fs.readdirSync(root), ['stats'], 'No files/directories created outside statsDir');
  const files = fs.readdirSync(statsDir);
  for (const f of files) assert.equal(fs.statSync(path.join(statsDir, f)).isFile(), true);
  const rec = store.getChatStats(traversalId);
  assert.ok(rec && rec.models['custom:x'].inputTokens === 10, 'Traversal chatId stored safely under hashed filename');
});

test('chat-stats ignores Custom API-only chats for Google quota while recording their model tokens', (t) => {
  const root = makeTempRoot(t);
  const statsDir = path.join(root, 'stats');
  let clock = 1_700_000_200_000;
  const store = createChatStatsStore({ statsDir, nowFn: () => clock, debounceMs: 60000 });
  t.after(() => store.close());

  store.recordModelUsage('custom-only-chat', {
    key: 'custom:kimi', label: 'Kimi K3.2', modelId: 'kimi-k3.2-flash',
    source: 'custom', role: 'direct', isGemini: false,
    inputTokens: 5000, outputTokens: 800, contextWindow: 256000,
  });
  // Even with fallbackChatId pointing to custom-only-chat, Google quota drop is NOT attributed to it.
  store.ingestQuotaSnapshot(snap5h(100), { fallbackChatId: 'custom-only-chat' });
  clock += 1000;
  store.ingestQuotaSnapshot(snap5h(70), { fallbackChatId: 'custom-only-chat' });

  assert.equal(store.getGoogleQuota('custom-only-chat').gemini.spent5hPct, 0, 'Custom API chat never gets Google quota deltas');
  const models = store.getModelsList('custom-only-chat');
  assert.equal(models.length, 1);
  assert.equal(models[0].inputTokens, 5000);
  assert.equal(models[0].outputTokens, 800);
  assert.equal(models[0].totalTokens, 5800);

  // When a real native Gemini chat is active, spend goes to that native chat only.
  clock += 1000;
  store.noteNativeRequest('native-gemini-chat', 'gemini-4-neon-high');
  store.ingestQuotaSnapshot(snap5h(70));
  clock += 1000;
  store.noteNativeRequest('native-gemini-chat', 'gemini-4-neon-high');
  store.ingestQuotaSnapshot(snap5h(50));
  assert.equal(store.getGoogleQuota('native-gemini-chat').gemini.spent5hPct, 20, 'Native chat receives the 20% drop');
  assert.equal(store.getGoogleQuota('custom-only-chat').gemini.spent5hPct, 0, 'Custom-only chat still untouched');
});

test('chat-stats separates Claude vs Gemini quota families and deletes files instantly on deleteChat', async (t) => {
  const root = makeTempRoot(t);
  const statsDir = path.join(root, 'stats');
  let clock = 1_700_000_300_000;
  const store = createChatStatsStore({ statsDir, nowFn: () => clock, debounceMs: 60 });
  t.after(() => store.close());

  store.noteNativeRequest('claude-chat', 'claude-sonnet-4-6');
  store.ingestQuotaSnapshot([
    { family: 'claude', window: '5h', bucketKey: 'c5', remainingPct: 100 },
    { family: 'gemini', window: '5h', bucketKey: 'g5', remainingPct: 100 },
  ]);
  clock += 1000;
  store.noteNativeRequest('claude-chat', 'claude-sonnet-4-6');
  store.ingestQuotaSnapshot([
    { family: 'claude', window: '5h', bucketKey: 'c5', remainingPct: 80 },
    { family: 'gemini', window: '5h', bucketKey: 'g5', remainingPct: 100 },
  ]);
  assert.equal(store.getGoogleQuota('claude-chat').claude.spent5hPct, 20);
  assert.equal(store.getGoogleQuota('claude-chat').gemini.spent5hPct, 0, 'Gemini bucket untouched by Claude spend');

  // Force an immediate write and schedule another pending timer to ensure deleteChat cancels it.
  store.recordModelUsage('claude-chat', { key: 'native:claude', modelId: 'claude-sonnet-4-6', source: 'native', inputTokens: 1200, outputTokens: 300 });
  store.flushAll();
  const fp = path.join(statsDir, 'claude-chat.json');
  assert.equal(fs.existsSync(fp), true);
  store.recordModelUsage('claude-chat', { key: 'native:claude', modelId: 'claude-sonnet-4-6', source: 'native', inputTokens: 400, outputTokens: 100 });

  const deleted = await store.deleteChat('claude-chat');
  assert.equal(deleted, true, 'deleteChat returns true when file existed');
  assert.equal(fs.existsSync(fp), false, 'File unlinked immediately');
  assert.equal(store.getChatStats('claude-chat'), null, 'Cache entry cleared immediately');

  // Wait past debounce window: canceled timer must NOT recreate the deleted file.
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(fs.existsSync(fp), false, 'Deleted file is never recreated by a stale timer');
  assert.equal(await store.deleteChat('claude-chat'), false, 'Second delete is idempotent and does not throw');
});

test('chat-stats pruneOrphaned guards against empty lists, protects fresh orphans within grace, and never deletes _baseline.json', async (t) => {
  const root = makeTempRoot(t);
  const statsDir = path.join(root, 'stats');
  assert.equal(DEFAULT_ORPHAN_GRACE_MS, 5 * 60 * 1000);

  const t0 = 1_700_001_000_000;
  let clock = t0 - 10 * 60 * 1000; // 10 minutes in the past for old-orphan
  const store = createChatStatsStore({ statsDir, nowFn: () => clock, debounceMs: 60000, orphanGraceMs: DEFAULT_ORPHAN_GRACE_MS });
  store.recordModelUsage('old-orphan', { key: 'custom:m', source: 'custom', inputTokens: 10 });
  store.flushAll();

  clock = t0;
  store.recordModelUsage('keep-alive', { key: 'custom:m', source: 'custom', inputTokens: 10 });
  store.recordModelUsage('fresh-orphan', { key: 'custom:m', source: 'custom', inputTokens: 10 });
  store.ingestQuotaSnapshot(snap5h(90)); // creates _baseline.json
  store.flushAll();
  store.close();

  // Fresh store (empty cache) exercises disk-based updatedAt checks.
  let nowClock = t0 + 2 * 60 * 1000; // 2 min after keep-alive/fresh-orphan, 12 min after old-orphan
  const store2 = createChatStatsStore({ statsDir, nowFn: () => nowClock, orphanGraceMs: DEFAULT_ORPHAN_GRACE_MS });
  t.after(() => store2.close());

  const rEmpty = await store2.pruneOrphaned([]);
  assert.equal(rEmpty.deleted, 0);
  assert.equal(rEmpty.skipped, 0);
  const rNull = await store2.pruneOrphaned(null);
  assert.equal(rNull.deleted, 0);
  assert.equal(fs.existsSync(path.join(statsDir, 'old-orphan.json')), true, 'Empty list never deletes anything');

  const r1 = await store2.pruneOrphaned(['keep-alive']);
  assert.equal(r1.deleted, 1, 'Only the expired old-orphan is deleted');
  assert.deepEqual(r1.prunedFiles, ['old-orphan.json']);
  assert.ok(r1.skipped >= 1, 'Fresh orphan inside grace period is counted as skipped');
  assert.equal(fs.existsSync(path.join(statsDir, 'old-orphan.json')), false);
  assert.equal(fs.existsSync(path.join(statsDir, 'fresh-orphan.json')), true, 'Fresh orphan protected by 5-min grace');
  assert.equal(fs.existsSync(path.join(statsDir, 'keep-alive.json')), true, 'Existing chat file preserved');
  assert.equal(fs.existsSync(path.join(statsDir, '_baseline.json')), true, '_baseline.json never pruned');

  // Advance clock past grace: fresh-orphan now gets pruned, keep-alive and _baseline.json stay.
  nowClock = t0 + 10 * 60 * 1000;
  const r2 = await store2.pruneOrphaned(['keep-alive']);
  assert.equal(r2.deleted, 1);
  assert.equal(fs.existsSync(path.join(statsDir, 'fresh-orphan.json')), false);
  assert.equal(fs.existsSync(path.join(statsDir, 'keep-alive.json')), true);
  assert.equal(fs.existsSync(path.join(statsDir, '_baseline.json')), true);
});

test('extractQuotaBucketsFromPayload parses real getModelQuota groups and readAntigravityConversationIds filters .db files', (t) => {
  const buckets = extractQuotaBucketsFromPayload({
    groups: [
      {
        displayName: 'Gemini models',
        buckets: [
          { displayName: '5h limit', window: '5h', bucketId: 'gem-5h', remaining: { case: 'remainingFraction', value: 0.8 } },
          { displayName: 'Weekly limit', window: 'weekly', bucketId: 'gem-wk', remaining: { case: 'remainingFraction', value: 0.65 } },
        ],
      },
      {
        displayName: 'Claude and GPT models',
        buckets: [
          { displayName: '5h limit', window: '5h', bucketId: 'cl-5h', remaining: { case: 'remainingFraction', value: 0.5 } },
          { displayName: 'Weekly limit', window: 'weekly', bucketId: 'cl-wk', remaining: { case: 'remainingFraction', value: 0.9 } },
        ],
      },
    ],
  });
  assert.equal(buckets.length, 4);
  const byKey = Object.fromEntries(buckets.map(b => [b.family + ':' + b.window, b.remainingPct]));
  assert.deepEqual(byKey, { 'gemini:5h': 80, 'gemini:weekly': 65, 'claude:5h': 50, 'claude:weekly': 90 });

  const convDir = path.join(makeTempRoot(t), 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  fs.writeFileSync(path.join(convDir, '11111111-2222-4333-8444-555555555555.db'), '');
  fs.writeFileSync(path.join(convDir, '11111111-2222-4333-8444-555555555555.db-wal'), '');
  fs.writeFileSync(path.join(convDir, '11111111-2222-4333-8444-555555555555.db-shm'), '');
  fs.writeFileSync(path.join(convDir, '11111111-2222-4333-8444-555555555555.db-journal'), '');
  fs.writeFileSync(path.join(convDir, 'session-abcdef12.db'), '');
  const ids = readAntigravityConversationIds(convDir);
  assert.ok(ids.includes('11111111-2222-4333-8444-555555555555'));
  assert.ok(ids.includes('session-abcdef12'));
  assert.equal(ids.some(id => id.includes('wal') || id.includes('shm') || id.includes('journal')), false);
  assert.deepEqual(readAntigravityConversationIds(path.join(convDir, 'missing-dir')), []);
});

test('router /agava-hub endpoints serve chat-quota, chat-stats, and instant chat-deleted cleanup with strict headers', async (t) => {
  const root = makeTempRoot(t);
  const prevDataDir = process.env.AGAVA_DATA_DIR;
  process.env.AGAVA_DATA_DIR = path.join(root, 'agava-data');
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.AGAVA_DATA_DIR;
    else process.env.AGAVA_DATA_DIR = prevDataDir;
  });

  const token = 'b'.repeat(48);
  const router = await startRouter({ loadModels: () => [], uiTrigger: { token, onTrigger() {} } });
  t.after(() => router.close());

  const port = new URL(router.cloudUrl).port;
  const host = '127.0.0.1:' + port;
  const base = '/agava-hub/' + token;

  // Cross-origin header rejected.
  const badOrigin = await httpJson(host, port, 'GET', base + '/chat-stats?conversationId=http-chat-1', undefined, { Origin: 'http://evil.local' });
  assert.equal(badOrigin.statusCode, 403);

  const r1 = await httpJson(host, port, 'POST', base + '/chat-quota', {
    conversationId: 'http-chat-1',
    nativeRequest: true,
    modelId: 'gemini-4-neon-high',
    buckets: [{ family: 'gemini', window: '5h', bucketKey: 'g5', remainingPct: 100 }],
  });
  assert.equal(r1.statusCode, 200);
  assert.equal(r1.json.ok, true);

  const r2 = await httpJson(host, port, 'POST', base + '/chat-quota', {
    conversationId: 'http-chat-1',
    nativeRequest: true,
    modelId: 'gemini-4-neon-high',
    buckets: [{ family: 'gemini', window: '5h', bucketKey: 'g5', remainingPct: 60 }],
  });
  assert.equal(r2.statusCode, 200);
  assert.equal(r2.json.googleQuota.gemini.spent5hPct, 40);

  // Non-request UI flags must never credit polling drops.
  const r2b = await httpJson(host, port, 'POST', base + '/chat-quota', {
    conversationId: 'http-chat-1',
    nativeFamilies: { gemini: true, claude: false },
    buckets: [{ family: 'gemini', window: '5h', bucketKey: 'g5', remainingPct: 55 }],
  });
  assert.equal(r2b.statusCode, 200);
  assert.equal(r2b.json.googleQuota.gemini.spent5hPct, 40, 'Drop without new native request credits 0 over HTTP');

  const filePath = path.join(process.env.AGAVA_DATA_DIR, 'chat-stats', 'http-chat-1.json');
  // Force flush by closing? No — debounced write flushes within ~1.5s, but chat-stats reads live store memory immediately.
  const r3 = await httpJson(host, port, 'GET', base + '/chat-stats?conversationId=http-chat-1');
  assert.equal(r3.statusCode, 200);
  assert.equal(r3.json.ok, true);
  assert.equal(r3.json.googleQuota.gemini.spent5hPct, 40);

  // Persist to disk via chat-sync or wait briefly for debounce, then verify deleteChat removes any file on disk.
  await new Promise((r) => setTimeout(r, 1700));
  assert.equal(fs.existsSync(filePath), true, 'Debounced disk write flushed file before deletion');

  const rDel = await httpJson(host, port, 'POST', base + '/chat-deleted', { chatId: 'http-chat-1' });
  assert.equal(rDel.statusCode, 200);
  assert.equal(rDel.json.ok, true);
  assert.equal(fs.existsSync(filePath), false, 'chat-deleted endpoint unlinks <chatId>.json immediately');

  const r4 = await httpJson(host, port, 'GET', base + '/chat-stats?conversationId=http-chat-1');
  assert.equal(r4.json.googleQuota.gemini.spent5hPct, 0, 'In-memory quota cleared after deletion');
});

test('quota spend anti-inflation: 65->47 oscillation across models/sources and non-request flags mints 0 fake spend', (t) => {
  const root = makeTempRoot(t);
  const statsDir = path.join(root, 'stats-osc');
  let clock = 1_700_010_000_000;
  const store = createChatStatsStore({ statsDir, nowFn: () => clock, debounceMs: 60000 });
  t.after(() => store.close());

  const chatId = 'osc-chat';
  const rt5h = '2026-12-26T20:00:00.000Z';

  // Canonical summary snapshot at 65%.
  store.ingestQuotaSnapshot([
    { family: 'gemini', window: '5h', bucketKey: 'g-canon', remainingPct: 65, resetTime: rt5h, source: 'summary' },
  ]);

  // Simulate fetchAvailableModels per-model buckets oscillating 65% and 47% on every poll.
  const modelsPayloadA = {
    models: {
      'gemini-pro-high': { model: 'M1', quotaInfo: { window: '5h', remainingFraction: 0.65, resetTime: { seconds: Math.floor(Date.parse(rt5h) / 1000), nanos: 0 } } },
      'gemini-flash-low': { model: 'M2', quotaInfo: { window: '5h', remainingFraction: 0.47, resetTime: { seconds: Math.floor(Date.parse(rt5h) / 1000), nanos: 0 } } },
    },
  };
  const modelsPayloadB = {
    models: {
      'gemini-flash-low': { model: 'M2', quotaInfo: { window: '5h', remainingFraction: 0.47, resetTime: { seconds: Math.floor(Date.parse(rt5h) / 1000), nanos: 0 } } },
      'gemini-pro-high': { model: 'M1', quotaInfo: { window: '5h', remainingFraction: 0.65, resetTime: { seconds: Math.floor(Date.parse(rt5h) / 1000), nanos: 0 } } },
    },
  };
  const exA = extractQuotaBucketsFromPayload(modelsPayloadA);
  const exB = extractQuotaBucketsFromPayload(modelsPayloadB);
  assert.ok(exA.every(b => b.source === 'models'), 'fetchAvailableModels buckets tagged source=models');
  assert.ok(exA.some(b => b.window === '5h' && b.remainingPct === 47), 'test fixture has 5h 47% model bucket');

  // Mix canonical oscillation (65 -> 47 -> 65 -> 47) WITH non-canonical model payloads and non-request UI flags:
  // without any noteNativeRequest, total credited spend must be EXACTLY 0 (not even 0.1%).
  const sequence = [
    [{ family: 'gemini', window: '5h', bucketKey: 'g-other', remainingPct: 47, resetTime: rt5h, source: 'summary' }],
    [{ family: 'gemini', window: '5h', bucketKey: 'g-canon', remainingPct: 47, resetTime: rt5h, source: 'summary' }],
    ...exA,
    [{ family: 'gemini', window: '5h', bucketKey: 'g-canon', remainingPct: 65, resetTime: rt5h, source: 'summary' }],
    ...exB,
    [{ family: 'gemini', window: '5h', bucketKey: 'g-other', remainingPct: 47, resetTime: rt5h, source: 'summary' }],
    [{ family: 'gemini', window: '5h', bucketKey: 'g-canon', remainingPct: 47, resetTime: rt5h, source: 'summary' }],
    ...exB,
  ];
  for (let i = 0; i < 20; i++) {
    // Non-request events that used to poison pendingCredit:
    store.markNativeFamily(chatId, 'gemini');
    store.recordModelUsage(chatId, { key: 'native:gemini-4-neon', label: 'Gemini Neon', modelId: 'gemini-4-neon-high', source: 'native', inputTokens: 500, outputTokens: 100 });
    for (const snap of sequence) {
      clock += 100;
      store.ingestQuotaSnapshot(snap, { fallbackChatId: chatId });
    }
  }
  const q = store.getGoogleQuota(chatId).gemini;
  assert.equal(q.spent5hPct, 0, 'Oscillation without real native requests credits EXACTLY 0% 5h spend');
  assert.equal(q.spentWeeklyPct, 0, 'Oscillation without real native requests credits EXACTLY 0% weekly spend');

  // Even WITH a real native request, non-canonical source:'models' buckets and other bucketKeys never pollute canonical baseline.
  store.noteNativeRequest(chatId, 'gemini-4-neon-high');
  for (const b of [...exA, ...exB]) store.ingestQuotaSnapshot(b, { fallbackChatId: chatId });
  store.ingestQuotaSnapshot([{ family: 'gemini', window: '5h', bucketKey: 'g-other', remainingPct: 30, resetTime: rt5h, source: 'summary' }]);
  assert.equal(store.getGoogleQuota(chatId).gemini.spent5hPct, 0, 'Non-canonical model buckets and foreign bucketKeys ignored while canonical g-canon stayed 47%');
  // Canonical bucket g-canon drop 47 -> 40 after confirmed native request credits exact 7% once (not on repeated polls).
  store.ingestQuotaSnapshot([{ family: 'gemini', window: '5h', bucketKey: 'g-canon', remainingPct: 40, resetTime: rt5h, source: 'summary' }]);
  store.ingestQuotaSnapshot([{ family: 'gemini', window: '5h', bucketKey: 'g-canon', remainingPct: 40, resetTime: rt5h, source: 'summary' }]);
  assert.equal(store.getGoogleQuota(chatId).gemini.spent5hPct, 7, 'Canonical confirmed drop credited once and only once');
});

test('quota spend anti-inflation: upward jump without resetTime advance never credits 100-newPct or poisons baseline; resetTime advance updates baseline cleanly', (t) => {
  const root = makeTempRoot(t);
  const statsDir = path.join(root, 'stats-reset');
  let clock = 1_700_020_000_000;
  const store = createChatStatsStore({ statsDir, nowFn: () => clock, debounceMs: 60000 });
  t.after(() => store.close());

  const chatId = 'reset-chat';
  const rt1 = '2026-12-26T15:00:00.000Z';
  const rt2 = '2026-12-26T20:00:00.000Z';

  store.ingestQuotaSnapshot(snap5h(65, rt1));
  // Stale cache bounce 65 -> 90 -> 55 without resetTime advancing, even with a real native request in flight:
  // must NEVER credit 100 - newPct and must NEVER raise baseline to 90 (which would mint 90->55 = 35%).
  store.noteNativeRequest(chatId, 'gemini-4-neon-high');
  store.ingestQuotaSnapshot(snap5h(90, rt1));
  assert.equal(store.getGoogleQuota(chatId).gemini.spent5hPct, 0, 'Upward bounce without resetTime advance credits 0');
  assert.equal(store._getLastSeenQuota()['gemini:5h'].remainingPct, 65, 'Baseline never raised by stale cache bounce');

  store.ingestQuotaSnapshot(snap5h(55, rt1)); // real drop 65 -> 55 after confirmed request = 10%
  assert.equal(store.getGoogleQuota(chatId).gemini.spent5hPct, 10, 'Only real 65->55 delta credited after stale bounce');

  // Reset where newPct is NOT higher (e.g. 55 -> 90 with resetTime moving forward) still recognized as reset, credits 0 on observation.
  clock += 1000;
  store.noteNativeRequest(chatId, 'gemini-4-neon-high');
  store.ingestQuotaSnapshot(snap5h(90, rt2)); // resetTime advanced 15:00 -> 20:00, observation = 90% -> credit 0
  assert.equal(store.getGoogleQuota(chatId).gemini.spent5hPct, 10, 'Reset observation with resetTime advance credits 0 (no 100-newPct heuristic)');
  assert.equal(store._getLastSeenQuota()['gemini:5h'].remainingPct, 90);

  // Repeated polls of same resetTime never advance baseline upward or re-credit.
  store.noteNativeRequest(chatId, 'gemini-4-neon-high');
  store.ingestQuotaSnapshot(snap5h(95, rt2)); // stale bounce within new window (90 -> 95) without reset advance
  assert.equal(store.getGoogleQuota(chatId).gemini.spent5hPct, 10);
  assert.equal(store._getLastSeenQuota()['gemini:5h'].remainingPct, 90);

  // Confirmed new native request + drop 90 -> 75 = +15%.
  store.noteNativeRequest(chatId, 'gemini-4-neon-high');
  store.ingestQuotaSnapshot(snap5h(75, rt2));
  assert.equal(store.getGoogleQuota(chatId).gemini.spent5hPct, 25);

  // Non-ISO/protobuf Timestamp resetTime serialization in extractQuotaBucketsFromPayload.
  const parsed = extractQuotaBucketsFromPayload({
    groups: [{ displayName: 'Gemini models', buckets: [
      { bucketId: 'g-5h', window: '5h', remaining: { case: 'remainingFraction', value: 0.75 }, resetTime: { seconds: 1790000000, nanos: 0 } },
      { bucketId: 'g-7d', window: '168h', remaining: { case: 'remainingFraction', value: 0.5 }, resetTime: '2027-01-02T15:00:00Z' },
      { bucketId: 'g-24h', window: '24h', remaining: { case: 'remainingFraction', value: 0.4 }, resetTime: '2026-12-27T15:00:00Z' },
    ] }],
  });
  const g5 = parsed.find(b => b.bucketKey === 'g-5h');
  const g7d = parsed.find(b => b.bucketKey === 'g-7d');
  const g24h = parsed.find(b => b.bucketKey === 'g-24h');
  assert.equal(g5.resetTime, new Date(1790000000 * 1000).toISOString(), 'Protobuf {seconds,nanos} resetTime converted to ISO string');
  assert.equal(g7d.window, 'weekly', '7d / 168h window classified as weekly (not 5h)');
  assert.notEqual(g24h && g24h.window, '5h', '24h window never classified into 5h bucket');
});
