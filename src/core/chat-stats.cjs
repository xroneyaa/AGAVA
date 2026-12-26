'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const CHAT_STATS_SCHEMA_VERSION = 1;
const DEFAULT_DEBOUNCE_MS = 1500;
const DEFAULT_ORPHAN_GRACE_MS = 5 * 60 * 1000;
const WINDOWS = Object.freeze(['5h', 'weekly']);
const FAMILIES = Object.freeze(['gemini', 'claude']);

function round3(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return 0;
  return Math.round(v * 1000) / 1000;
}

function sanitizeChatId(id) {
  if (typeof id !== 'string') return '';
  const s = id.trim();
  if (!s || s.length > 256 || /[\x00-\x1f\x7f]/.test(s) || s === '.' || s === '..' || s.includes('..') || /[\\/]/.test(s)) {
    if (!s || /[\x00-\x1f\x7f]/.test(s)) return '';
    return 'h_' + crypto.createHash('sha256').update(s).digest('hex').slice(0, 40);
  }
  if (/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(s)) return s;
  return 'h_' + crypto.createHash('sha256').update(s).digest('hex').slice(0, 40);
}

function detectQuotaFamily(text) {
  const s = String(text || '').toLowerCase();
  if (/claude|anthropic|gpt|openai/.test(s)) return 'claude';
  if (/gemini|google/.test(s)) return 'gemini';
  return '';
}

function parseResetMs(value) {
  if (value === null || value === undefined || value === '') return NaN;
  if (typeof value === 'number') return Number.isFinite(value) ? (value < 1e11 ? value * 1000 : value) : NaN;
  if (typeof value === 'object') {
    if (value.seconds !== undefined && value.seconds !== null) {
      const sec = Number(value.seconds);
      if (!Number.isFinite(sec)) return NaN;
      return sec * 1000 + Math.round((Number(value.nanos) || 0) / 1e6);
    }
    return NaN;
  }
  const s = String(value).trim();
  if (!s) return NaN;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    return n < 1e11 ? n * 1000 : n;
  }
  return Date.parse(s);
}

function readResetTime(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const raw = obj.resetTime !== undefined ? obj.resetTime : (obj.reset_time !== undefined ? obj.reset_time : (obj.resetTimeMs !== undefined ? obj.resetTimeMs : obj.resetTimestamp));
  const ms = parseResetMs(raw);
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}

function resolveWindowKind(rawWindow, labelHint) {
  let kind = '';
  let amount = NaN;
  let unit = '';
  if (typeof rawWindow === 'string') {
    kind = rawWindow.trim().toLowerCase();
  } else if (rawWindow && typeof rawWindow === 'object') {
    kind = String(rawWindow.kind || rawWindow.type || rawWindow.windowKind || '').toLowerCase();
    if (!kind && rawWindow.kind && typeof rawWindow.kind === 'object') kind = String(rawWindow.kind.case || '').toLowerCase();
    amount = Number(rawWindow.amount || rawWindow.duration || rawWindow.value || NaN);
    unit = String(rawWindow.unit || '').toLowerCase();
  }
  const hint = String(labelHint || '').toLowerCase();
  if (kind === 'weekly' || kind === 'daily' || kind === '7d') return 'weekly';
  if (kind === '5h') return '5h';

  // Numeric duration strings (e.g. "5h", "7d", "24h", "360m") or { kind: 'timed', amount, unit }.
  let ms = NaN;
  const shortDur = kind.match(/^(\d+(?:\.\d+)?)\s*([smhd])$/);
  if (shortDur) {
    const mult = { s: 1000, m: 60000, h: 3600000, d: 86400000 }[shortDur[2]];
    ms = Number(shortDur[1]) * mult;
  } else if (Number.isFinite(amount) && amount > 0 && unit) {
    const mult = unit.startsWith('s') ? 1000 : unit.startsWith('m') ? 60000 : unit.startsWith('h') ? 3600000 : unit.startsWith('d') ? 86400000 : 0;
    if (mult) ms = amount * mult;
  }
  if (Number.isFinite(ms) && ms > 0) {
    if (ms >= 20 * 3600 * 1000) return 'weekly';
    if (ms >= 4 * 3600 * 1000 && ms <= 6 * 3600 * 1000) return '5h';
    return '';
  }
  if (kind === 'timed') {
    if (/week|weekly|daily|7d/.test(hint)) return 'weekly';
    return '5h';
  }
  if (/week|weekly|daily|7d/.test(hint)) return 'weekly';
  if (/\b5h\b|5-hour|five.hour/.test(hint)) return '5h';
  return '';
}

function readRemainingPct(obj) {
  if (!obj || typeof obj !== 'object') return null;
  let frac;
  if (obj.remaining && typeof obj.remaining === 'object' && obj.remaining.case === 'remainingFraction') {
    frac = Number(obj.remaining.value);
  } else if (typeof obj.remainingFraction === 'number') {
    frac = obj.remainingFraction;
  } else if (obj.quotaInfo && typeof obj.quotaInfo === 'object') {
    return readRemainingPct(obj.quotaInfo);
  } else {
    return null;
  }
  if (!Number.isFinite(frac)) return null;
  const pct = frac <= 1 ? frac * 100 : frac;
  return Math.max(0, Math.min(100, Math.round(pct * 1000) / 1000));
}

function extractQuotaBucketsFromPayload(payload) {
  const out = [];
  if (!payload || typeof payload !== 'object') return out;

  const groups = Array.isArray(payload)
    ? payload
    : (Array.isArray(payload.groups) ? payload.groups
      : (payload.data && Array.isArray(payload.data.groups) ? payload.data.groups
        : (payload.response && Array.isArray(payload.response.groups) ? payload.response.groups
          : (payload.quotaSummary && Array.isArray(payload.quotaSummary.groups) ? payload.quotaSummary.groups : null))));

  if (groups) {
    for (const g of groups) {
      if (!g || typeof g !== 'object' || !Array.isArray(g.buckets)) continue;
      const groupHint = String(g.displayName || g.groupId || g.label || '');
      for (const b of g.buckets) {
        if (!b || typeof b !== 'object') continue;
        const bLabel = `${b.displayName || ''} ${b.bucketId || ''} ${b.model || ''}`;
        let family = detectQuotaFamily(bLabel);
        if (!family) family = detectQuotaFamily(groupHint);
        if (!family) continue;
        const window = resolveWindowKind(b.window, bLabel + ' ' + groupHint);
        if (!window) continue;
        const remainingPct = readRemainingPct(b);
        if (remainingPct === null) continue;
        const bucketKey = String(b.bucketId || b.displayName || `${window}-default`).slice(0, 120);
        out.push({
          family,
          window,
          bucketKey,
          remainingPct,
          resetTime: readResetTime(b),
          source: 'summary',
        });
      }
    }
    return out;
  }

  // Cloud /v1internal:fetchAvailableModels shape: per-model quotaInfo is a DIFFERENT source/bucket
  // (not the canonical retrieveUserQuotaSummary group window) and is tagged source:'models'.
  if (payload.models && typeof payload.models === 'object' && !Array.isArray(payload.models)) {
    for (const [key, val] of Object.entries(payload.models)) {
      if (!val || typeof val !== 'object' || key.startsWith('bridge-')) continue;
      const label = `${key} ${val.displayName || ''} ${val.label || ''} ${val.model || ''}`;
      let family = detectQuotaFamily(label);
      if (!family && val.quotaInfo) family = 'gemini';
      if (!family) continue;
      const remainingPct = readRemainingPct(val);
      if (remainingPct === null) continue;
      const window = resolveWindowKind(val.quotaInfo?.window, label);
      if (!window) continue;
      out.push({
        family,
        window,
        bucketKey: `model:${key}`.slice(0, 120),
        remainingPct,
        resetTime: readResetTime(val.quotaInfo),
        source: 'models',
      });
    }
  }
  return out;
}

function defaultConversationsDir(environment = process.env) {
  const override = environment && typeof environment.AGAVA_ANTIGRAVITY_HOME === 'string' ? environment.AGAVA_ANTIGRAVITY_HOME.trim() : '';
  const base = override || path.join(os.homedir(), '.gemini', 'antigravity');
  return path.join(base, 'conversations');
}

function readAntigravityConversationIds(dir) {
  const targetDir = dir || defaultConversationsDir();
  let entries;
  try { entries = fs.readdirSync(targetDir, { withFileTypes: true }); } catch { return []; }
  const ids = [];
  for (const e of entries) {
    if (!e || !e.isFile()) continue;
    const name = e.name;
    if (!name.endsWith('.db') || name.endsWith('.db-journal') || name.endsWith('.db-wal') || name.endsWith('.db-shm')) continue;
    const base = name.slice(0, -3);
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(base) || /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/.test(base)) {
      if (!ids.includes(base)) ids.push(base);
    }
  }
  return ids;
}

function emptyGoogleQuota() {
  return {
    gemini: { spent5hPct: 0, spentWeeklyPct: 0 },
    claude: { spent5hPct: 0, spentWeeklyPct: 0 },
  };
}

function emptyNativeFamilies() {
  return { gemini: false, claude: false };
}

function normalizeRecord(raw, chatId, now) {
  const rec = {
    schemaVersion: CHAT_STATS_SCHEMA_VERSION,
    chatId,
    createdAt: Number(raw && raw.createdAt) > 0 ? Number(raw.createdAt) : now,
    updatedAt: Number(raw && raw.updatedAt) > 0 ? Number(raw.updatedAt) : now,
    models: {},
    googleQuota: emptyGoogleQuota(),
    nativeFamilies: emptyNativeFamilies(),
  };
  if (raw && raw.models && typeof raw.models === 'object') {
    for (const [k, m] of Object.entries(raw.models)) {
      if (!m || typeof m !== 'object') continue;
      rec.models[k] = {
        key: String(m.key || k),
        label: String(m.label || m.key || k),
        modelId: String(m.modelId || m.key || k),
        source: m.source === 'custom' ? 'custom' : 'native',
        role: m.role || 'direct',
        isGemini: Boolean(m.isGemini),
        inputTokens: Math.max(0, Number(m.inputTokens) || 0),
        outputTokens: Math.max(0, Number(m.outputTokens) || 0),
        cachedTokens: Math.max(0, Number(m.cachedTokens) || 0),
        totalTokens: Math.max(0, Number(m.totalTokens) || 0),
        lastContextUsed: Math.max(0, Number(m.lastContextUsed) || 0),
        contextWindow: Math.max(0, Number(m.contextWindow || m.maxTokens) || 0),
        maxTokens: Math.max(0, Number(m.contextWindow || m.maxTokens) || 0),
        hasRealWindow: m.hasRealWindow === true,
        turns: Math.max(0, Number(m.turns) || 0),
        updatedAt: Number(m.updatedAt) || 0,
      };
    }
  }
  if (raw && raw.googleQuota && typeof raw.googleQuota === 'object') {
    for (const fam of FAMILIES) {
      const fq = raw.googleQuota[fam];
      if (!fq || typeof fq !== 'object') continue;
      rec.googleQuota[fam].spent5hPct = round3(fq.spent5hPct);
      rec.googleQuota[fam].spentWeeklyPct = round3(fq.spentWeeklyPct);
    }
  }
  if (raw && raw.nativeFamilies && typeof raw.nativeFamilies === 'object') {
    for (const fam of FAMILIES) {
      if (raw.nativeFamilies[fam] === true) rec.nativeFamilies[fam] = true;
    }
  }
  // Infer nativeFamilies from persisted native model usage so pre-upgrade files still attribute accurately.
  for (const m of Object.values(rec.models)) {
    if (m.source === 'native') {
      const fam = detectQuotaFamily(m.modelId + ' ' + m.label + ' ' + m.key) || (m.isGemini !== false ? 'gemini' : '');
      if (fam) rec.nativeFamilies[fam] = true;
    }
  }
  return rec;
}

function createChatStatsStore(options = {}) {
  const statsDir = path.resolve(options.statsDir || path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'AGAVA', 'chat-stats'));
  const debounceMs = Number.isFinite(options.debounceMs) && options.debounceMs >= 0 ? options.debounceMs : DEFAULT_DEBOUNCE_MS;
  const orphanGraceMs = Number.isFinite(options.orphanGraceMs) && options.orphanGraceMs >= 0 ? options.orphanGraceMs : DEFAULT_ORPHAN_GRACE_MS;
  const nowFn = typeof options.nowFn === 'function' ? options.nowFn : Date.now;
  const baselinePath = path.join(statsDir, '_baseline.json');

  const cache = new Map(); // safeId -> record
  const dirty = new Set(); // safeId
  const timers = new Map(); // safeId -> Timeout
  let baselineLoaded = false;
  let lastSeenQuota = Object.create(null); // `${family}:${window}` -> { remainingPct, resetTime, bucketKey, lastSeq, updatedAt }
  let lastNativeActivity = Object.create(null); // family -> { chatId, ts, seq } (ONLY real confirmed native requests)
  let familyRequestSeq = { gemini: 0, claude: 0 }; // monotonic confirmed native request counter per family
  let baselineDirty = false;
  let baselineTimer = null;
  let closed = false;

  function ensureDir() {
    fs.mkdirSync(statsDir, { recursive: true, mode: 0o700 });
  }

  function filePathFor(chatId) {
    const safe = sanitizeChatId(chatId);
    if (!safe) return null;
    const fp = path.resolve(statsDir, `${safe}.json`);
    if (path.dirname(fp) !== statsDir) return null;
    return fp;
  }

  function atomicWriteJson(fp, data) {
    ensureDir();
    const tmp = path.join(statsDir, `.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}.json`);
    const payload = JSON.stringify(data);
    try {
      fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, fp);
      return true;
    } catch {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* best effort */ }
      return false;
    }
  }

  function loadBaseline() {
    if (baselineLoaded) return;
    baselineLoaded = true;
    try {
      const parsed = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        if (parsed.lastSeenQuota && typeof parsed.lastSeenQuota === 'object') {
          for (const [k, v] of Object.entries(parsed.lastSeenQuota)) {
            if (v && Number.isFinite(Number(v.remainingPct))) {
              lastSeenQuota[k] = {
                remainingPct: Number(v.remainingPct),
                resetTime: v.resetTime || null,
                bucketKey: typeof v.bucketKey === 'string' && v.bucketKey ? v.bucketKey : null,
                lastSeq: Math.max(0, Number(v.lastSeq) || 0),
                updatedAt: Number(v.updatedAt) || 0,
              };
            }
          }
        }
        if (parsed.lastNativeActivity && typeof parsed.lastNativeActivity === 'object') {
          for (const fam of FAMILIES) {
            const a = parsed.lastNativeActivity[fam];
            if (a && typeof a.chatId === 'string' && a.chatId) {
              const seq = Math.max(0, Number(a.seq) || 0);
              lastNativeActivity[fam] = { chatId: a.chatId, ts: Number(a.ts) || 0, seq };
            }
          }
        }
        const savedSeqs = parsed.familyRequestSeq && typeof parsed.familyRequestSeq === 'object' ? parsed.familyRequestSeq : {};
        for (const fam of FAMILIES) {
          let maxSeq = Math.max(Number(savedSeqs[fam]) || 0, Number(lastNativeActivity[fam]?.seq) || 0);
          for (const [k, v] of Object.entries(lastSeenQuota)) {
            if (k.startsWith(fam + ':')) maxSeq = Math.max(maxSeq, Number(v.lastSeq) || 0);
          }
          familyRequestSeq[fam] = maxSeq;
        }
      }
    } catch { /* First run or unreadable baseline: start clean. */ }
  }

  function writeBaselineNow() {
    if (baselineTimer) { clearTimeout(baselineTimer); baselineTimer = null; }
    if (!baselineDirty) return;
    baselineDirty = false;
    atomicWriteJson(baselinePath, {
      schemaVersion: CHAT_STATS_SCHEMA_VERSION,
      lastSeenQuota,
      lastNativeActivity,
      familyRequestSeq,
    });
  }

  function scheduleBaselineSave() {
    baselineDirty = true;
    if (baselineTimer || closed) return;
    baselineTimer = setTimeout(() => {
      baselineTimer = null;
      writeBaselineNow();
    }, debounceMs);
    if (baselineTimer.unref) baselineTimer.unref();
  }

  function loadFromDisk(chatId) {
    const fp = filePathFor(chatId);
    if (!fp) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(fp, 'utf8'));
      if (!raw || typeof raw !== 'object' || !raw.chatId) return null;
      const safe = sanitizeChatId(raw.chatId);
      if (!safe) return null;
      return normalizeRecord(raw, raw.chatId, nowFn());
    } catch {
      return null;
    }
  }

  function getRecord(chatId, createIfMissing) {
    const safe = sanitizeChatId(chatId);
    if (!safe) return null;
    if (cache.has(safe)) return cache.get(safe);
    let rec = loadFromDisk(chatId);
    if (!rec && createIfMissing) {
      const now = nowFn();
      rec = normalizeRecord(null, String(chatId).trim(), now);
    }
    if (rec) {
      if (cache.size >= 256) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined && oldest !== safe) cache.delete(oldest);
      }
      cache.set(safe, rec);
    }
    return rec;
  }

  function writeChatNow(chatId) {
    const safe = sanitizeChatId(chatId);
    if (!safe) return false;
    if (timers.has(safe)) {
      clearTimeout(timers.get(safe));
      timers.delete(safe);
    }
    dirty.delete(safe);
    const rec = cache.get(safe) || loadFromDisk(chatId);
    if (!rec) return false;
    rec.updatedAt = Math.max(rec.updatedAt, nowFn());
    cache.set(safe, rec);
    return atomicWriteJson(path.join(statsDir, `${safe}.json`), rec);
  }

  function scheduleSave(chatId) {
    if (closed) return;
    const safe = sanitizeChatId(chatId);
    if (!safe) return;
    dirty.add(safe);
    if (timers.has(safe)) clearTimeout(timers.get(safe));
    const t = setTimeout(() => {
      timers.delete(safe);
      writeChatNow(chatId);
    }, debounceMs);
    if (t.unref) t.unref();
    timers.set(safe, t);
  }

  // Called ONLY from noteNativeRequest — a real confirmed native request routed to Google upstream.
  // Flags (markNativeFamily), historical trajectory analysis and model usage records NEVER call this.
  function touchNativeActivity(chatId, family) {
    if (!chatId || (family !== 'gemini' && family !== 'claude')) return;
    loadBaseline();
    const seq = (Number(familyRequestSeq[family]) || 0) + 1;
    familyRequestSeq[family] = seq;
    lastNativeActivity[family] = { chatId, ts: nowFn(), seq };
  }

  function noteNativeRequest(chatId, modelId) {
    const rec = getRecord(chatId, true);
    if (!rec) return;
    const family = detectQuotaFamily(modelId || '') || 'gemini';
    rec.nativeFamilies[family] = true;
    rec.updatedAt = nowFn();
    touchNativeActivity(rec.chatId, family);
    scheduleBaselineSave();
    scheduleSave(rec.chatId);
  }

  function recordModelUsage(chatId, entry) {
    if (!chatId || !entry || typeof entry !== 'object') return;
    const key = String(entry.key || entry.modelId || '').trim();
    if (!key) return;
    const rec = getRecord(chatId, true);
    if (!rec) return;
    const now = nowFn();
    const inputTokens = Math.max(0, Number(entry.inputTokens) || 0);
    const outputTokens = Math.max(0, Number(entry.outputTokens) || 0);
    const cachedTokens = Math.max(0, Number(entry.cachedTokens !== undefined ? entry.cachedTokens : entry.cacheReadTokens) || 0);
    const totalTokens = Math.max(0, Number(entry.totalTokens) || (inputTokens + outputTokens));
    const lastContextUsed = Math.max(0, Number(entry.lastContextUsed) || inputTokens);
    const contextWindow = Math.max(0, Number(entry.contextWindow || entry.maxTokens) || 0);
    const prev = rec.models[key] || {
      key,
      label: entry.label || key,
      modelId: entry.modelId || key,
      source: entry.source === 'custom' ? 'custom' : 'native',
      role: entry.role || 'direct',
      isGemini: Boolean(entry.isGemini),
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
      lastContextUsed: 0,
      contextWindow: 0,
      maxTokens: 0,
      hasRealWindow: false,
      turns: 0,
      updatedAt: 0,
    };
    prev.label = entry.label || prev.label;
    prev.modelId = entry.modelId || prev.modelId;
    if (entry.source === 'custom') prev.source = 'custom';
    else if (entry.source === 'native') prev.source = 'native';
    const nextRole = entry.role || '';
    if (nextRole === 'orchestrator' || nextRole === 'executor' || !prev.role || prev.role === 'direct') {
      prev.role = nextRole || prev.role || 'direct';
    }
    prev.isGemini = prev.isGemini || Boolean(entry.isGemini);
    prev.inputTokens += inputTokens;
    prev.outputTokens += outputTokens;
    prev.cachedTokens += cachedTokens;
    prev.totalTokens += totalTokens;
    if (lastContextUsed > 0) prev.lastContextUsed = lastContextUsed;
    const realWinFlag = entry.hasRealContextWindow === true;
    if (contextWindow > 0) {
      const isCustomRec = prev.source === 'custom' || entry.source === 'custom';
      if (isCustomRec || realWinFlag || prev.hasRealWindow !== true || contextWindow >= prev.contextWindow) {
        prev.contextWindow = contextWindow;
        prev.maxTokens = contextWindow;
        if (realWinFlag) prev.hasRealWindow = true;
      }
    }
    prev.turns += 1;
    prev.updatedAt = now;
    rec.models[key] = prev;
    rec.updatedAt = now;

    if (prev.source === 'native' && entry.source !== 'custom') {
      const family = detectQuotaFamily(prev.modelId + ' ' + prev.label + ' ' + prev.key) || (prev.isGemini ? 'gemini' : 'gemini');
      rec.nativeFamilies[family] = true;
    }
    scheduleSave(rec.chatId);
  }

  function creditQuotaDelta(family, window, deltaPct, targetChatId) {
    if (!(deltaPct > 0.00001) || !targetChatId) return;
    const rec = getRecord(targetChatId, true);
    if (!rec) return;
    const field = window === '5h' ? 'spent5hPct' : 'spentWeeklyPct';
    const cur = Number(rec.googleQuota[family][field]) || 0;
    rec.googleQuota[family][field] = round3(cur + deltaPct);
    rec.updatedAt = nowFn();
    scheduleSave(rec.chatId);
  }

  function ingestQuotaSnapshot(buckets) {
    loadBaseline();
    const list = Array.isArray(buckets) ? buckets : extractQuotaBucketsFromPayload(buckets);
    if (!list.length) return { updated: 0 };
    const now = nowFn();
    let updated = 0;

    // Rule 1: ONE canonical source ('summary' / retrieveUserQuotaSummary groups, never per-model
    // fetchAvailableModels buckets) and ONE canonical bucketKey per (family, window).
    const grouped = new Map(); // `${family}:${window}` -> Array<{ bucketKey, newPct, resetTime }>
    for (const b of list) {
      if (!b || (b.family !== 'gemini' && b.family !== 'claude') || (b.window !== '5h' && b.window !== 'weekly')) continue;
      if (b.source !== undefined && b.source !== null && b.source !== 'summary') continue;
      const newPct = Number(b.remainingPct);
      if (!Number.isFinite(newPct)) continue;
      const gwKey = `${b.family}:${b.window}`;
      const arr = grouped.get(gwKey) || [];
      arr.push({
        bucketKey: String(b.bucketKey || `${b.window}-default`).slice(0, 120),
        newPct: Math.max(0, Math.min(100, newPct)),
        resetTime: readResetTime({ resetTime: b.resetTime }) || (typeof b.resetTime === 'string' && b.resetTime ? b.resetTime : null),
      });
      grouped.set(gwKey, arr);
    }

    for (const [mapKey, candidates] of grouped.entries()) {
      const [family, window] = mapKey.split(':');
      if (!candidates.length) continue;
      const prev = lastSeenQuota[mapKey];
      let chosen = null;
      if (prev && prev.bucketKey) {
        // Never switch this (family, window) baseline to a different model/bucket mid-stream.
        const matching = candidates.filter(c => c.bucketKey === prev.bucketKey);
        if (!matching.length) continue;
        chosen = matching[0];
      } else {
        // Deterministic canonical bucket (sorted by stable bucketKey, NEVER min(remainingPct)).
        candidates.sort((a, b) => a.bucketKey.localeCompare(b.bucketKey));
        chosen = candidates[0];
      }
      if (!chosen) continue;

      const seqNow = Number(familyRequestSeq[family]) || 0;
      const prevSeq = prev ? (Number(prev.lastSeq) || 0) : 0;
      const act = lastNativeActivity[family];
      // Rule 2: credit a quota drop ONLY if a real confirmed native request of this family happened
      // after the previous snapshot was recorded.
      const hasNewRequest = Boolean(act && act.chatId && seqNow > prevSeq);

      if (!prev) {
        lastSeenQuota[mapKey] = {
          remainingPct: chosen.newPct,
          resetTime: chosen.resetTime,
          bucketKey: chosen.bucketKey,
          lastSeq: seqNow,
          updatedAt: now,
        };
        updated++;
        continue;
      }

      const prevRt = prev.resetTime ? parseResetMs(prev.resetTime) : NaN;
      const curRt = chosen.resetTime ? parseResetMs(chosen.resetTime) : NaN;
      const resetAdvanced = Boolean(
        chosen.resetTime && prev.resetTime &&
        Number.isFinite(prevRt) && Number.isFinite(curRt) &&
        curRt > prevRt
      );

      if (resetAdvanced && chosen.resetTime !== prev.resetTime) {
        // Rule 3: confirmed window reset (resetTime moved forward) -> update baseline cleanly and credit 0
        // on the reset observation itself; post-reset spend is counted only on later confirmed-request drops.
        lastSeenQuota[mapKey] = {
          remainingPct: chosen.newPct,
          resetTime: chosen.resetTime,
          bucketKey: chosen.bucketKey,
          lastSeq: seqNow,
          updatedAt: now,
        };
        updated++;
      } else if (chosen.newPct < prev.remainingPct - 1e-6) {
        // Quota decreased: always consume the drop from baseline so polling repeats never re-count it,
        // and credit it to the confirmed native chat ONLY when hasNewRequest is true.
        const delta = round3(prev.remainingPct - chosen.newPct);
        lastSeenQuota[mapKey] = {
          remainingPct: chosen.newPct,
          resetTime: chosen.resetTime || prev.resetTime,
          bucketKey: chosen.bucketKey,
          lastSeq: seqNow,
          updatedAt: now,
        };
        updated++;
        if (hasNewRequest) creditQuotaDelta(family, window, delta, act.chatId);
      } else {
        // Unchanged or upward bounce (stale cache / rollback) WITHOUT resetTime advancing:
        // never add 100 - newPct and never raise the baseline floor (prevents bounce-up + drop-down minting).
        lastSeenQuota[mapKey] = {
          remainingPct: prev.remainingPct,
          resetTime: prev.resetTime || chosen.resetTime,
          bucketKey: chosen.bucketKey,
          lastSeq: prevSeq,
          updatedAt: now,
        };
        updated++;
      }
    }

    if (updated > 0) scheduleBaselineSave();
    return { updated };
  }

  function markNativeFamily(chatId, family) {
    if (family !== 'gemini' && family !== 'claude') return false;
    const rec = getRecord(chatId, true);
    if (!rec) return false;
    rec.nativeFamilies[family] = true;
    rec.updatedAt = nowFn();
    scheduleSave(rec.chatId);
    return true;
  }

  function updateModelContextWindow(chatId, modelKeyOrLabel, contextWindow) {
    const cw = Number(contextWindow);
    if (!Number.isFinite(cw) || cw < 4096 || cw > 10000000) return false;
    const rec = getRecord(chatId, false);
    if (!rec || !rec.models) return false;
    const clean = s => String(s || '').trim().toLowerCase().replace(/^models\//, '').replace(/^(?:native|custom):/, '');
    const stripEff = s => clean(s).replace(/-(?:none|low|medium|high|extra-high|xhigh|max)(?:-effort)?$/i, '');
    const normLbl = s => stripEff(s).replace(/\s*\([^)]*\)\s*$/g, '').replace(/[^a-z0-9]+/g, '');
    const needle = clean(modelKeyOrLabel);
    if (!needle) return false;
    const nBase = stripEff(needle);
    const nLbl = normLbl(needle);
    let updated = 0;
    for (const m of Object.values(rec.models)) {
      if (!m || m.source === 'custom') continue;
      const k = clean(m.key);
      const mid = clean(m.modelId);
      const lbl = String(m.label || '').toLowerCase();
      const lblN = normLbl(lbl);
      const matches = needle === k || needle === mid || needle === lbl ||
        (nBase.length >= 4 && (stripEff(k) === nBase || stripEff(mid) === nBase)) ||
        (nLbl.length >= 4 && lblN && (lblN === nLbl || lblN.startsWith(nLbl)));
      if (matches) {
        m.contextWindow = cw;
        m.maxTokens = cw;
        m.hasRealWindow = true;
        updated++;
      }
    }
    if (updated > 0) { rec.updatedAt = nowFn(); scheduleSave(rec.chatId); }
    return updated > 0;
  }

  function getNativeFamilies(chatId) {
    const rec = getRecord(chatId, false);
    return rec && rec.nativeFamilies
      ? { gemini: rec.nativeFamilies.gemini === true, claude: rec.nativeFamilies.claude === true }
      : emptyNativeFamilies();
  }

  function getStatsSummary() {
    let count = 0;
    let size = 0;
    try {
      for (const name of fs.readdirSync(statsDir)) {
        if (typeof name !== 'string' || !name.endsWith('.json') || name.startsWith('_') || name.startsWith('.')) continue;
        try {
          const st = fs.statSync(path.join(statsDir, name));
          if (st.isFile()) { count += 1; size += st.size; }
        } catch { /* ignore */ }
      }
    } catch { /* missing directory */ }
    return { directory: statsDir, count, size };
  }

  function clearAll() {
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
    dirty.clear();
    if (baselineTimer) { clearTimeout(baselineTimer); baselineTimer = null; }
    baselineDirty = false;
    cache.clear();
    lastSeenQuota = Object.create(null);
    lastNativeActivity = Object.create(null);
    familyRequestSeq = { gemini: 0, claude: 0 };
    baselineLoaded = false;
    try {
      if (fs.existsSync(statsDir)) {
        for (const name of fs.readdirSync(statsDir)) {
          if (typeof name === 'string' && (name.endsWith('.json') || name.startsWith('.tmp-'))) {
            try { fs.unlinkSync(path.join(statsDir, name)); } catch { /* ignore */ }
          }
        }
      }
    } catch { /* ignore */ }
    return getStatsSummary();
  }

  function getChatStats(chatId) {
    const rec = getRecord(chatId, false);
    return rec ? JSON.parse(JSON.stringify(rec)) : null;
  }

  function getModelsList(chatId) {
    const rec = getRecord(chatId, false);
    if (!rec) return [];
    return Object.values(rec.models)
      .map(m => ({ ...m }))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  function getGoogleQuota(chatId) {
    const rec = getRecord(chatId, false);
    return rec ? JSON.parse(JSON.stringify(rec.googleQuota)) : emptyGoogleQuota();
  }

  async function deleteChat(chatId) {
    const safe = sanitizeChatId(chatId);
    if (!safe) return false;
    if (timers.has(safe)) {
      clearTimeout(timers.get(safe));
      timers.delete(safe);
    }
    dirty.delete(safe);
    cache.delete(safe);
    for (const fam of FAMILIES) {
      if (lastNativeActivity[fam] && lastNativeActivity[fam].chatId === chatId) {
        delete lastNativeActivity[fam];
      }
    }
    scheduleBaselineSave();
    const fp = path.join(statsDir, `${safe}.json`);
    try {
      await fs.promises.unlink(fp);
      return true;
    } catch {
      return false;
    }
  }

  async function pruneOrphaned(existingIds, opts = {}) {
    if (!Array.isArray(existingIds) || existingIds.length === 0) {
      return { deleted: 0, skipped: 0, prunedFiles: [] };
    }
    const existingSet = new Set();
    for (const id of existingIds) {
      if (typeof id !== 'string' || !id) continue;
      existingSet.add(id);
      const safe = sanitizeChatId(id);
      if (safe) existingSet.add(safe);
    }
    if (existingSet.size === 0) return { deleted: 0, skipped: 0, prunedFiles: [] };

    const graceMs = Number.isFinite(opts.graceMs) && opts.graceMs >= 0 ? opts.graceMs : orphanGraceMs;
    const now = nowFn();
    let entries = [];
    try { entries = await fs.promises.readdir(statsDir, { withFileTypes: true }); }
    catch { return { deleted: 0, skipped: 0, prunedFiles: [] }; }

    let deleted = 0;
    let skipped = 0;
    const prunedFiles = [];
    for (const entry of entries) {
      if (!entry || !entry.isFile()) continue;
      const name = entry.name;
      if (!name.endsWith('.json') || name.startsWith('_') || name.startsWith('.') || name.startsWith('tmp-')) continue;
      const base = name.slice(0, -5);
      if (existingSet.has(base)) continue;

      const fp = path.join(statsDir, name);
      let updatedAt = 0;
      let fileChatId = '';
      try {
        const raw = JSON.parse(await fs.promises.readFile(fp, 'utf8'));
        if (raw && typeof raw === 'object') {
          updatedAt = Number(raw.updatedAt) || 0;
          if (raw.chatId && (existingSet.has(raw.chatId) || existingSet.has(sanitizeChatId(raw.chatId)))) continue;
          if (raw.chatId) fileChatId = String(raw.chatId);
        }
      } catch { /* Fall back to mtime if JSON unreadable */ }
      if (!updatedAt) {
        try { updatedAt = (await fs.promises.stat(fp)).mtimeMs; } catch { continue; }
      }
      // Never prune files inside grace period.
      if (now - updatedAt < graceMs) { skipped++; continue; }

      const safeToRemove = fileChatId ? sanitizeChatId(fileChatId) : base;
      if (timers.has(safeToRemove)) {
        clearTimeout(timers.get(safeToRemove));
        timers.delete(safeToRemove);
      }
      dirty.delete(safeToRemove);
      cache.delete(safeToRemove);
      try {
        await fs.promises.unlink(fp);
        deleted++;
        prunedFiles.push(name);
      } catch (err) {
        if (err && err.code !== 'ENOENT') skipped++;
      }
    }
    return { deleted, skipped, prunedFiles };
  }

  function flushAll() {
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
    const keys = [...dirty];
    dirty.clear();
    for (const safe of keys) {
      const rec = cache.get(safe);
      if (rec) atomicWriteJson(path.join(statsDir, `${safe}.json`), rec);
    }
    writeBaselineNow();
  }

  function close() {
    flushAll();
    closed = true;
  }

  return {
    statsDir,
    noteNativeRequest,
    markNativeFamily,
    recordModelUsage,
    ingestQuotaSnapshot,
    getChatStats,
    getModelsList,
    getGoogleQuota,
    getNativeFamilies,
    updateModelContextWindow,
    getStatsSummary,
    clearAll,
    deleteChat,
    pruneOrphaned,
    flushAll,
    close,
    _getLastSeenQuota: () => JSON.parse(JSON.stringify(lastSeenQuota)),
  };
}

module.exports = {
  CHAT_STATS_SCHEMA_VERSION,
  DEFAULT_ORPHAN_GRACE_MS,
  sanitizeChatId,
  detectQuotaFamily,
  extractQuotaBucketsFromPayload,
  readAntigravityConversationIds,
  defaultConversationsDir,
  createChatStatsStore,
};
