'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  GeminiBrowser,
  DEFAULT_CDP_PORT,
  SAFE_MODE_ERROR_COOLDOWN_MS,
  WEB_EFFORT_ORDER,
  abortableSleep,
  normalizeWebEffort,
  slugifyWebModelId,
  isNonModelMenuItem,
  isGeminiSpecificChatUrl,
  buildAttachmentComposerPrompt,
} = require('./browser.cjs');
const { GeminiWebSafetyManager, detectSafetySignal } = require('./safety.cjs');

const TOOL_OPEN = '<agava_tool_call>';
const TOOL_CLOSE = '</agava_tool_call>';
const GRACE_PERIOD_MS = 5 * 60 * 1000;
const MODELS_CACHE_FILENAME = 'gemini-web-models.json';
const USAGE_CACHE_FILENAME = 'gemini-web-usage.json';
const MANUAL_USAGE_COOLDOWN_MS = 15000;

function normalizeUsageWindows(usage) {
  if (!usage || typeof usage !== 'object') return [];
  const rawList = Array.isArray(usage.windows) && usage.windows.length
    ? usage.windows
    : [
        ...(usage.current && (usage.current.found || Number.isFinite(Number(usage.current.leftPct))) ? [{ id: 'current', label: 'Current usage', ...usage.current }] : []),
        ...(usage.weekly && (usage.weekly.found || Number.isFinite(Number(usage.weekly.leftPct))) ? [{ id: 'weekly', label: 'Weekly limit', ...usage.weekly }] : []),
      ];
  return rawList.filter(w => w && Number.isFinite(Number(w.leftPct))).map(w => ({
    id: String(w.id || 'window').slice(0, 32),
    label: String(w.label || w.id || 'Limit').slice(0, 64),
    usedPct: Math.max(0, Math.min(100, Number.isFinite(Number(w.usedPct)) ? Number(w.usedPct) : (100 - Number(w.leftPct)))),
    leftPct: Math.max(0, Math.min(100, Number(w.leftPct))),
    resetText: String(w.resetText || '').slice(0, 120),
  }));
}

function readGeminiWebUsageCache(dataDir, { fsImpl = fs } = {}) {
  if (!dataDir) return null;
  const file = path.join(String(dataDir), USAGE_CACHE_FILENAME);
  try {
    if (!fsImpl.existsSync(file)) return null;
    const parsed = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    const checkedAt = Number(parsed.checkedAt || parsed.fetchedAt) || 0;
    const windows = normalizeUsageWindows(parsed);
    if (!checkedAt && !windows.length) return null;
    return {
      schemaVersion: 1,
      checkedAt,
      fetchedAt: checkedAt,
      plan: String(parsed.plan || 'Google AI'),
      windows,
      current: parsed.current && typeof parsed.current === 'object' ? parsed.current : null,
      weekly: parsed.weekly && typeof parsed.weekly === 'object' ? parsed.weekly : null,
    };
  } catch {
    return null;
  }
}

function saveGeminiWebUsageCache(dataDir, usage) {
  const file = path.join(String(dataDir || ''), USAGE_CACHE_FILENAME);
  const checkedAt = Number(usage?.checkedAt || usage?.fetchedAt) || Date.now();
  const windows = normalizeUsageWindows(usage);
  const payload = {
    schemaVersion: 1,
    checkedAt,
    fetchedAt: checkedAt,
    plan: String(usage?.plan || 'Google AI'),
    windows,
    current: usage?.current && typeof usage.current === 'object' ? usage.current : (windows.find(w => w.id === 'current') || null),
    weekly: usage?.weekly && typeof usage.weekly === 'object' ? usage.weekly : (windows.find(w => w.id === 'weekly') || null),
  };
  atomicWriteJson(file, payload);
  return payload;
}

function normalizeCacheModelEntry(m) {
  const locked = m.locked === true;
  const efforts = locked ? [] : WEB_EFFORT_ORDER.filter(e => (Array.isArray(m.efforts) ? m.efforts : []).map(normalizeWebEffort).includes(e));
  return {
    id: String(m.id),
    webName: String(m.webName || m.label),
    label: String(m.label),
    locked,
    lockReason: locked ? String(m.lockReason || 'locked') : '',
    efforts,
    enabled: locked ? false : m.enabled !== false,
  };
}

function isValidModelCacheEntry(m) {
  return Boolean(m && typeof m === 'object' && m.id && m.label && !isNonModelMenuItem(m.label) && !isNonModelMenuItem(m.webName || m.label));
}

function readGeminiWebModelsCache(dataDir, { fsImpl = fs } = {}) {
  const file = path.join(String(dataDir || ''), MODELS_CACHE_FILENAME);
  try {
    if (!fsImpl.existsSync(file)) return { schemaVersion: 1, syncedAt: 0, models: [] };
    const parsed = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.models)) {
      return { schemaVersion: 1, syncedAt: 0, models: [] };
    }
    const validRaw = parsed.models.filter(isValidModelCacheEntry);
    const models = validRaw.map(normalizeCacheModelEntry);
    // Self-heal: if legacy junk entries (e.g. "Загрузить файлы") were stored, rewrite clean cache atomically.
    if (validRaw.length !== parsed.models.length && fsImpl === fs) {
      try { atomicWriteJson(file, { schemaVersion: 1, syncedAt: Number(parsed.syncedAt) || 0, models }); } catch { /* best effort */ }
    }
    return { schemaVersion: 1, syncedAt: Number(parsed.syncedAt) || 0, models };
  } catch {
    return { schemaVersion: 1, syncedAt: 0, models: [] };
  }
}

function saveGeminiWebModelsCache(dataDir, cache) {
  const file = path.join(String(dataDir || ''), MODELS_CACHE_FILENAME);
  const models = (Array.isArray(cache?.models) ? cache.models : []).filter(isValidModelCacheEntry).map(normalizeCacheModelEntry);
  const payload = {
    schemaVersion: 1,
    syncedAt: Number(cache?.syncedAt) || Date.now(),
    models,
  };
  atomicWriteJson(file, payload);
  return payload;
}

function mergeDiscoveredWebModels(discovered, previousCache) {
  const prevById = new Map();
  for (const pm of Array.isArray(previousCache?.models) ? previousCache.models : []) {
    if (pm && pm.id) prevById.set(String(pm.id), pm);
  }
  const seen = new Set();
  const models = [];
  for (const dm of Array.isArray(discovered) ? discovered : []) {
    if (!dm || !dm.label || isNonModelMenuItem(dm.label) || isNonModelMenuItem(dm.webName || dm.label)) continue;
    const baseId = dm.id ? String(dm.id) : slugifyWebModelId(dm.label);
    let id = baseId;
    let idx = 2;
    while (seen.has(id)) id = `${baseId}-${idx++}`;
    seen.add(id);
    const locked = dm.locked === true;
    const prev = prevById.get(id);
    const efforts = locked ? [] : WEB_EFFORT_ORDER.filter(e => (Array.isArray(dm.efforts) ? dm.efforts : []).map(normalizeWebEffort).includes(e));
    models.push({
      id,
      webName: String(dm.webName || dm.label),
      label: String(dm.label),
      locked,
      lockReason: locked ? String(dm.lockReason || 'locked') : '',
      efforts,
      enabled: locked ? false : (prev ? prev.enabled !== false : dm.enabled !== false),
    });
  }
  return models;
}

function estimateTokens(text) {
  const s = String(text || '');
  return s ? Math.ceil(s.length / 4) : 0;
}

function atomicWriteJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
  } finally {
    if (fs.existsSync(temp)) {
      try { fs.unlinkSync(temp); } catch { /* ignore */ }
    }
  }
}

// Masks fenced code blocks (``` / ~~~) and inline backtick code spans using same-length spaces
// so markdown examples containing <agava_tool_call> never trigger real tool calls.
function maskMarkdownCode(input) {
  const text = String(input || '');
  const out = text.split('');
  let i = 0;
  let fenceChar = '';
  let fenceLen = 0;

  while (i < text.length) {
    if (fenceChar) {
      if ((i === 0 || text[i - 1] === '\n') && text[i] === fenceChar) {
        let len = 0;
        while (i + len < text.length && text[i + len] === fenceChar) len += 1;
        if (len >= fenceLen) {
          for (let k = 0; k < len; k += 1) out[i + k] = ' ';
          i += len;
          fenceChar = '';
          fenceLen = 0;
          continue;
        }
      }
      if (text[i] !== '\n') out[i] = ' ';
      i += 1;
      continue;
    }

    if ((i === 0 || text[i - 1] === '\n')) {
      let lead = 0;
      while (i + lead < text.length && (text[i + lead] === ' ' || text[i + lead] === '\t') && lead < 4) lead += 1;
      const ch = text[i + lead];
      if (ch === '`' || ch === '~') {
        let len = 0;
        while (i + lead + len < text.length && text[i + lead + len] === ch) len += 1;
        if (len >= 3) {
          fenceChar = ch;
          fenceLen = len;
          for (let k = 0; k < len; k += 1) out[i + lead + k] = ' ';
          i = i + lead + len;
          continue;
        }
      }
    }

    if (text[i] === '`') {
      let len = 0;
      while (i + len < text.length && text[i + len] === '`') len += 1;
      const closeIdx = text.indexOf('`'.repeat(len), i + len);
      if (closeIdx !== -1 && text.slice(i + len, closeIdx).indexOf('\n\n') === -1) {
        for (let k = i; k < closeIdx + len; k += 1) {
          if (out[k] !== '\n') out[k] = ' ';
        }
        i = closeIdx + len;
        continue;
      }
      i += len;
      continue;
    }

    i += 1;
  }

  return out.join('');
}

function parseAgavaToolCalls(rawText, allowedToolNames = null) {
  const source = String(rawText || '');
  const masked = maskMarkdownCode(source);
  const allowed = allowedToolNames ? new Set([...allowedToolNames].map(n => String(n))) : null;
  const toolCalls = [];
  const removeRanges = [];

  let cursor = 0;
  while (cursor < masked.length) {
    const start = masked.indexOf(TOOL_OPEN, cursor);
    if (start === -1) break;
    const bodyStart = start + TOOL_OPEN.length;
    const end = masked.indexOf(TOOL_CLOSE, bodyStart);
    if (end === -1) break;
    const rawJson = source.slice(bodyStart, end).trim();
    cursor = end + TOOL_CLOSE.length;

    let parsed;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const name = typeof parsed.name === 'string' ? parsed.name.trim() : '';
    if (!name || (allowed && !allowed.has(name))) continue;
    let argsObj = parsed.arguments !== undefined ? parsed.arguments : {};
    if (typeof argsObj === 'string') {
      try { argsObj = JSON.parse(argsObj); } catch { continue; }
    }
    if (!argsObj || typeof argsObj !== 'object' || Array.isArray(argsObj)) continue;

    toolCalls.push({
      id: `call_gweb_${crypto.randomBytes(6).toString('hex')}`,
      type: 'function',
      function: {
        name,
        arguments: JSON.stringify(argsObj),
      },
    });
    removeRanges.push([start, end + TOOL_CLOSE.length]);
  }

  if (!removeRanges.length) return { visibleText: source, toolCalls: [] };
  let visible = '';
  let last = 0;
  for (const [s, e] of removeRanges) {
    visible += source.slice(last, s);
    last = e;
  }
  visible += source.slice(last);
  visible = visible.replace(/\n{3,}/g, '\n\n').trim();
  return { visibleText: visible, toolCalls };
}

function createToolCallStreamFilter() {
  let buffer = '';
  let insideTool = false;
  let inFence = false;
  let fenceMarker = '';
  let lineStart = true;

  const flushSafe = (final = false) => {
    let out = '';
    while (buffer.length > 0) {
      if (insideTool) {
        const closeIdx = buffer.indexOf(TOOL_CLOSE);
        if (closeIdx === -1) {
          if (final) {
            out += buffer;
            buffer = '';
          }
          break;
        }
        buffer = buffer.slice(closeIdx + TOOL_CLOSE.length);
        insideTool = false;
        continue;
      }

      const openIdx = buffer.indexOf(TOOL_OPEN);
      if (openIdx !== -1 && !inFence) {
        out += buffer.slice(0, openIdx);
        buffer = buffer.slice(openIdx + TOOL_OPEN.length);
        insideTool = true;
        continue;
      }

      if (!final && !inFence) {
        let hold = 0;
        const maxHold = Math.min(buffer.length, TOOL_OPEN.length - 1);
        for (let k = maxHold; k >= 1; k -= 1) {
          if (TOOL_OPEN.startsWith(buffer.slice(buffer.length - k))) {
            hold = k;
            break;
          }
        }
        const safe = buffer.slice(0, buffer.length - hold);
        for (let i = 0; i < safe.length; i += 1) {
          const ch = safe[i];
          if (lineStart && (ch === '`' || ch === '~')) {
            const rest = safe.slice(i);
            const m = /^(`{3,}|~{3,})/.exec(rest);
            if (m) {
              inFence = true;
              fenceMarker = m[1][0];
            }
          }
          lineStart = ch === '\n';
        }
        out += safe;
        buffer = buffer.slice(buffer.length - hold);
        break;
      }

      if (inFence) {
        const nl = buffer.indexOf('\n');
        const chunk = nl === -1 ? buffer : buffer.slice(0, nl + 1);
        if (lineStart && new RegExp(`^\\s{0,3}${fenceMarker}{3,}`).test(chunk)) {
          inFence = false;
          fenceMarker = '';
        }
        out += chunk;
        lineStart = chunk.endsWith('\n');
        buffer = buffer.slice(chunk.length);
        if (nl === -1) break;
        continue;
      }

      out += buffer;
      buffer = '';
    }
    return out;
  };

  return {
    push(delta) {
      buffer += String(delta || '');
      return flushSafe(false);
    },
    end() {
      return flushSafe(true);
    },
  };
}

function compactToolSchema(schema, depth = 0) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return schema;
  const out = {};
  if (schema.type) out.type = schema.type;
  if (Array.isArray(schema.enum) && schema.enum.length <= 30) out.enum = schema.enum;
  if (Array.isArray(schema.required) && schema.required.length) out.required = schema.required;
  if (schema.properties && typeof schema.properties === 'object') {
    out.properties = {};
    for (const [k, v] of Object.entries(schema.properties)) {
      out.properties[k] = compactToolSchema(v, depth + 1);
    }
  }
  if (schema.items) out.items = compactToolSchema(schema.items, depth + 1);
  for (const comb of ['anyOf', 'oneOf', 'allOf']) {
    if (Array.isArray(schema[comb]) && schema[comb].length) {
      out[comb] = schema[comb].slice(0, 8).map(s => compactToolSchema(s, depth + 1));
    }
  }
  // Keep only shallow field descriptions (top 2 levels, short), drop deep verbose descriptions.
  if (schema.description && depth <= 1) {
    out.description = String(schema.description).replace(/\s+/g, ' ').slice(0, depth === 0 ? 120 : 60);
  }
  if (!out.type && !out.properties && !out.enum && !out.anyOf && !out.oneOf) return {};
  return out;
}

function buildToolProtocolHeader(tools) {
  if (!Array.isArray(tools) || !tools.length) return '';
  const compact = tools.map(t => {
    const fn = t?.function || t;
    if (!fn || !fn.name) return null;
    return {
      name: fn.name,
      description: String(fn.description || '').replace(/\s+/g, ' ').slice(0, 96),
      parameters: compactToolSchema(fn.parameters || { type: 'object', properties: {} }),
    };
  }).filter(Boolean);
  if (!compact.length) return '';
  return [
    '[AGAVA TOOL PROTOCOL]',
    'Call tools via <agava_tool_call>{"name":"TOOL","arguments":{...}}</agava_tool_call> (no markdown fences). Never simulate tool results. If no tool is needed, answer directly.',
    JSON.stringify(compact),
    '[/AGAVA TOOL PROTOCOL]',
  ].join('\n');
}

function extractMessageTextAndImages(message, uploadsDir, createdFiles) {
  const content = message?.content;
  const textParts = [];
  if (typeof content === 'string') {
    if (content.trim()) textParts.push(content);
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      if (typeof part.text === 'string' && part.text) {
        textParts.push(part.text);
      } else if (part.type === 'image_url' && part.image_url?.url) {
        const dataUrl = String(part.image_url.url);
        const match = /^data:image\/([a-zA-Z0-9.+-]+);base64,(.+)$/s.exec(dataUrl);
        if (match && uploadsDir) {
          let ext = match[1].toLowerCase().replace('jpeg', 'jpg').replace(/[^a-z0-9]/g, '');
          if (!ext) ext = 'png';
          fs.mkdirSync(uploadsDir, { recursive: true, mode: 0o700 });
          const filePath = path.join(uploadsDir, `gweb-${crypto.randomBytes(8).toString('hex')}.${ext}`);
          fs.writeFileSync(filePath, Buffer.from(match[2], 'base64'), { mode: 0o600 });
          createdFiles.push(filePath);
        }
      }
    }
  }
  return textParts.join('\n').trim();
}

function formatMessagesForPrompt(messages, { includeHeader = false, tools = [], uploadsDir = '', createdFiles = [] } = {}) {
  const blocks = [];
  if (includeHeader) {
    const toolHeader = buildToolProtocolHeader(tools);
    if (toolHeader) blocks.push(toolHeader);
  }
  for (const msg of Array.isArray(messages) ? messages : []) {
    if (!msg || typeof msg !== 'object') continue;
    const role = String(msg.role || 'user').toLowerCase();
    const text = extractMessageTextAndImages(msg, uploadsDir, createdFiles);
    if (role === 'tool') {
      const name = msg.name || msg.tool_call_id || 'tool';
      blocks.push(`[TOOL RESULT: ${name}]\n${text}`);
    } else if (role === 'system') {
      if (text) blocks.push(`[SYSTEM]\n${text}`);
    } else if (role === 'assistant') {
      if (text) blocks.push(`[ASSISTANT]\n${text}`);
    } else {
      if (text) blocks.push(text);
    }
  }
  return blocks.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
}

class GeminiWebBridge {
  constructor(options = {}) {
    this.dataDir = options.dataDir;
    this.chatsFile = options.chatsFile || path.join(this.dataDir, 'gemini-web-chats.json');
    this.modelsFile = options.modelsFile || path.join(this.dataDir, MODELS_CACHE_FILENAME);
    this.uploadsDir = options.uploadsDir || path.join(this.dataDir, 'gemini-web-uploads');
    this.profileDir = options.profileDir || path.join(this.dataDir, 'gemini-web-profile');
    this.getConfig = typeof options.getConfig === 'function' ? options.getConfig : () => ({ enabled: false, safeMode: true, chromePath: '', cdpPort: DEFAULT_CDP_PORT });
    this.sleepImpl = typeof options.sleepImpl === 'function' ? options.sleepImpl : undefined;
    this.rng = typeof options.rng === 'function' ? options.rng : Math.random;
    this.nowImpl = typeof options.nowImpl === 'function' ? options.nowImpl : () => Date.now();
    this.browser = options.browser || new GeminiBrowser(this.profileDir, {
      chromePath: options.chromePath || '',
      port: options.cdpPort || DEFAULT_CDP_PORT,
      safeMode: options.safeMode !== false,
      sleepImpl: this.sleepImpl,
      rng: this.rng,
      nowImpl: this.nowImpl,
    });
    this.safety = options.safetyManager || new GeminiWebSafetyManager({
      dataDir: this.dataDir,
      nowImpl: this.nowImpl,
      sleepImpl: this.sleepImpl,
      rng: this.rng,
    });
    this._lastReplyChars = 0;
    this._chats = this._loadChats();
    this._queue = Promise.resolve();
    this._autoSynced = false;
    this._lastCompletedAt = 0;
    this._recentToolTurnTimestamps = [];
    this._errorCooldownUntil = 0;
    this._lastManualUsageAt = 0;
  }

  _randBetween(minMs, maxMs) {
    const raw = Number(this.rng());
    const r = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0.5;
    return Math.round(minMs + r * (maxMs - minMs));
  }

  async _waitSafeCooldown(signal, { safeMode = true } = {}) {
    if (!safeMode) return 0;
    const now = this.nowImpl();
    this._recentToolTurnTimestamps = this._recentToolTurnTimestamps.filter(ts => now - ts <= 120000);
    let interWait = 0;
    if (this._lastCompletedAt > 0) {
      const target = this._recentToolTurnTimestamps.length >= 4
        ? this._randBetween(5000, 10000)
        : this._randBetween(2500, 6000);
      interWait = Math.max(0, target - Math.max(0, now - this._lastCompletedAt));
    }
    const errWait = this._errorCooldownUntil > now ? (this._errorCooldownUntil - now) : 0;
    const totalWait = Math.max(interWait, errWait);
    if (totalWait > 0) {
      await abortableSleep(totalWait, signal, this.sleepImpl);
    }
    return totalWait;
  }

  getModelsCache() {
    return readGeminiWebModelsCache(this.dataDir);
  }

  async syncModels() {
    this.syncBrowserConfig();
    if (!this.browser || typeof this.browser.discoverModels !== 'function') {
      throw new Error('Browser does not support dynamic model discovery.');
    }
    const res = await this.browser.discoverModels();
    if (!res || res.ok === false) {
      throw new Error(res?.error || 'Failed to discover models from Gemini Web.');
    }
    const prev = readGeminiWebModelsCache(this.dataDir);
    const merged = mergeDiscoveredWebModels(res.models, prev);
    if (!merged.length) {
      throw new Error(res.error || 'Gemini Web returned 0 models after filtering.');
    }
    const saved = saveGeminiWebModelsCache(this.dataDir, { syncedAt: res.syncedAt || Date.now(), models: merged });
    this._autoSynced = true;
    return { ok: true, ...saved };
  }

  setModelEnabled(modelId, enabled) {
    const id = String(modelId || '').trim();
    if (!id) throw new Error('modelId is required.');
    const cache = readGeminiWebModelsCache(this.dataDir);
    const target = cache.models.find(m => m.id === id);
    if (!target) throw new Error('Google Web model not found in cache.');
    if (target.locked) throw new Error('Locked models cannot be enabled.');
    target.enabled = Boolean(enabled);
    return saveGeminiWebModelsCache(this.dataDir, cache);
  }

  _loadChats() {
    try {
      if (!fs.existsSync(this.chatsFile)) return {};
      const parsed = JSON.parse(fs.readFileSync(this.chatsFile, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  _saveChats() {
    try { atomicWriteJson(this.chatsFile, this._chats); } catch { /* Best effort. */ }
  }

  _threadKey(conversationId, roleKey = 'direct') {
    const cid = String(conversationId || 'default').trim();
    const role = ['orchestrator', 'executor', 'direct'].includes(roleKey) ? roleKey : 'direct';
    return `${cid}::${role}`;
  }

  getThread(conversationId, roleKey = 'direct') {
    const rec = this._chats[this._threadKey(conversationId, roleKey)];
    return rec ? { ...rec } : null;
  }

  deleteChat(conversationId) {
    const cid = String(conversationId || '').trim();
    if (!cid) return 0;
    const prefix = `${cid}::`;
    let removed = 0;
    for (const key of Object.keys(this._chats)) {
      if (key.startsWith(prefix)) {
        delete this._chats[key];
        removed += 1;
      }
    }
    if (removed > 0) this._saveChats();
    return removed;
  }

  pruneOrphaned(validConversationIds, { now = Date.now(), graceMs = GRACE_PERIOD_MS } = {}) {
    if (!Array.isArray(validConversationIds) || validConversationIds.length === 0) {
      return { deleted: 0, skipped: 0 };
    }
    const valid = new Set(validConversationIds.map(id => String(id).trim()).filter(Boolean));
    let deleted = 0;
    let skipped = 0;
    for (const [key, entry] of Object.entries(this._chats)) {
      const cid = entry?.conversationId || key.split('::')[0];
      if (valid.has(cid)) continue;
      if (now - (Number(entry?.updatedAt) || 0) < graceMs) {
        skipped += 1;
        continue;
      }
      delete this._chats[key];
      deleted += 1;
    }
    if (deleted > 0) this._saveChats();
    return { deleted, skipped };
  }

  syncBrowserConfig() {
    const cfg = this.getConfig() || {};
    if (this.browser && typeof this.browser.configure === 'function') {
      this.browser.configure({
        chromePath: cfg.chromePath || '',
        port: cfg.cdpPort || DEFAULT_CDP_PORT,
        safeMode: cfg.safeMode !== false,
        safety: cfg.safety,
      });
    }
    return cfg;
  }

  _enqueue(taskFn, signal) {
    const run = () => {
      if (signal && signal.aborted) {
        const err = new Error('Request aborted.');
        err.name = 'AbortError';
        return Promise.reject(err);
      }
      return taskFn();
    };
    const next = this._queue.then(run, run);
    this._queue = next.catch(() => {});
    return next;
  }

  async completeChat(chatPayload, options = {}) {
    const cfg = this.syncBrowserConfig();
    if (!cfg || cfg.enabled !== true) {
      const err = new Error('Google Web provider is disabled.');
      err.code = 'EGEMINIWEBDISABLED';
      err.statusCode = 503;
      throw err;
    }
    const conversationId = String(options.conversationId || 'default').trim();
    const roleKey = ['orchestrator', 'executor', 'direct'].includes(options.roleKey) ? options.roleKey : 'direct';
    const cache = readGeminiWebModelsCache(this.dataDir);
    const rawModelId = String(options.webModelId || options.webModel || chatPayload?.model || '').trim();
    const cleanRawModelId = rawModelId.replace(/^bridge-/, '').replace(/-(?:low|medium|high|extra-high|xhigh|max)$/i, '');
    const cachedModel = cache.models.find(m => m.id === rawModelId || m.webName.toLowerCase() === rawModelId.toLowerCase() || m.label.toLowerCase() === rawModelId.toLowerCase())
      || cache.models.find(m => m.id === cleanRawModelId || m.webName.toLowerCase() === cleanRawModelId.toLowerCase())
      || null;
    const modelSpec = cachedModel
      ? { id: cachedModel.id, webName: cachedModel.webName, label: cachedModel.label, efforts: cachedModel.efforts }
      : { id: rawModelId || 'gemini-web-model', webName: String(options.webName || rawModelId || ''), label: String(options.webLabel || rawModelId || ''), efforts: Array.isArray(options.webEfforts) ? options.webEfforts : undefined };
    const effort = normalizeWebEffort(options.effort || chatPayload?.reasoning_effort || '');
    const signal = options.signal || null;
    const onTextChunk = typeof options.onTextChunk === 'function' ? options.onTextChunk : null;
    const tools = Array.isArray(chatPayload?.tools) ? chatPayload.tools : [];
    const allowedToolNames = tools.length
      ? new Set(tools.map(t => t?.function?.name || t?.name).filter(Boolean))
      : null;
    const messages = Array.isArray(chatPayload?.messages) ? chatPayload.messages : [];
    const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 300000;

    const safetyCfg = { safety: cfg.safety, safeMode: cfg.safeMode !== false };
    // Enforce persistent circuit breaker and sliding-window rate caps BEFORE any browser work.
    this.safety.checkBeforeSend(safetyCfg);

    const safeMode = cfg.safeMode !== false;
    return this._enqueue(async () => {
      if (this.safety && typeof this.safety.waitPreSendSchedule === 'function') {
        await this.safety.waitPreSendSchedule(safetyCfg, {
          signal,
          lastCompletedAt: this._lastCompletedAt,
          recentToolTurnCount: this._recentToolTurnTimestamps.length,
          prevReplyChars: this._lastReplyChars,
        });
      } else {
        await this._waitSafeCooldown(signal, { safeMode });
      }
      const errCooldownRemaining = this._errorCooldownUntil - this.nowImpl();
      if (safeMode && errCooldownRemaining > 0) {
        await abortableSleep(errCooldownRemaining, signal, this.sleepImpl);
      }
      const key = this._threadKey(conversationId, roleKey);
      const existing = this._chats[key] || null;
      const createdFiles = [];
      const canContinue = Boolean(
        existing && isGeminiSpecificChatUrl(existing.webUrl) && existing.sentCount > 0 && messages.length > existing.sentCount
      );
      const deltaMessages = canContinue ? messages.slice(existing.sentCount) : messages;
      const hasToolInput = deltaMessages.some(m => String(m?.role || '').toLowerCase() === 'tool');
      const fullPrompt = formatMessagesForPrompt(deltaMessages, {
        includeHeader: !canContinue && tools.length > 0,
        tools,
        uploadsDir: this.uploadsDir,
        createdFiles,
      }).replace(/\n{3,}/g, '\n\n').trim();
      const promptAttachThreshold = Number.isFinite(Number(options.promptAttachmentThresholdChars)) && Number(options.promptAttachmentThresholdChars) > 0
        ? Number(options.promptAttachmentThresholdChars)
        : (Number.isFinite(Number(cfg.promptAttachmentThresholdChars)) && Number(cfg.promptAttachmentThresholdChars) > 0
          ? Number(cfg.promptAttachmentThresholdChars)
          : 32000);
      let prompt = fullPrompt;
      let attachmentFiles = createdFiles;
      let promptMode = 'inline';
      if (fullPrompt.length > promptAttachThreshold) {
        fs.mkdirSync(this.uploadsDir, { recursive: true, mode: 0o700 });
        const txtPath = path.join(this.uploadsDir, `agava-context-${crypto.randomBytes(6).toString('hex')}.txt`);
        fs.writeFileSync(txtPath, fullPrompt, { mode: 0o600 });
        createdFiles.push(txtPath);
        prompt = buildAttachmentComposerPrompt(path.basename(txtPath), fullPrompt);
        attachmentFiles = createdFiles.slice();
        promptMode = 'attachment';
      }

      const streamFilter = onTextChunk ? createToolCallStreamFilter() : null;
      const stageLog = (event, data = {}) => {
        try {
          const { defaultLogger } = require('../logger.cjs');
          defaultLogger().info(event, { module: 'gemini-web', targetModel: modelSpec.webName || modelSpec.id, effort, conversationId, roleKey, ...data });
        } catch { /* ignore */ }
        try { if (typeof options.onStage === 'function') options.onStage(event, data); } catch { /* ignore */ }
      };
      try {
        const tNav = Date.now();
        if (canContinue) {
          await this.browser.navigateToChat(existing.webUrl);
        } else {
          await this.browser.newChat();
        }
        stageLog('gweb_stage_navigate', { mode: canContinue ? 'continue' : 'newChat', durationMs: Date.now() - tNav });

        // Always run selectModel AFTER navigation/newChat and check result; never send on an unverified wrong model.
        if (modelSpec.webName && (!existing || existing.model !== modelSpec.id || existing.effort !== effort || !canContinue)) {
          const tSel = Date.now();
          const sel = await this.browser.selectModel(modelSpec, effort);
          stageLog('gweb_stage_select_model', {
            durationMs: Date.now() - tSel,
            ok: sel ? Boolean(sel.ok) : null,
            verified: sel ? Boolean(sel.verified) : null,
            buttonText: sel?.actualModelText || '',
            effortPicked: Boolean(sel?.effortPicked),
          });
          if (sel && (sel.ok === false || sel.verified === false)) {
            const err = new Error(`Google Web failed to select model ${modelSpec.webName}${effort ? ' (' + effort + ')' : ''} (picker shows: "${sel.actualModelText || 'unknown'}").`);
            err.code = 'EGEMINIWEBMODEL';
            err.statusCode = 502;
            throw err;
          }
        }
        let replyRes;
        try {
          stageLog('gweb_prompt_mode', { mode: promptMode, fullChars: fullPrompt.length, composerChars: prompt.length, threshold: promptAttachThreshold });
          this.safety.recordSend(safetyCfg);
          replyRes = await this.browser.sendAndWait(prompt, {
            timeoutMs,
            attachments: attachmentFiles,
            signal,
            safety: cfg.safety,
            ...(Number.isFinite(options.noStartTimeoutMs) ? { noStartTimeoutMs: options.noStartTimeoutMs } : {}),
            ...(Number.isFinite(options.thinkingTimeoutMs) ? { thinkingTimeoutMs: options.thinkingTimeoutMs } : {}),
            ...(Number.isFinite(options.emptyGraceMs) ? { emptyGraceMs: options.emptyGraceMs } : {}),
            ...(Number.isFinite(options.pollIntervalMs) ? { pollIntervalMs: options.pollIntervalMs } : {}),
            ...(typeof options.allowPromptAttachment === 'boolean' ? { allowPromptAttachment: options.allowPromptAttachment } : {}),
            onChunk: streamFilter ? delta => {
              const safe = streamFilter.push(delta);
              if (safe) onTextChunk(safe);
            } : undefined,
          });
        } catch (sendErr) {
          if (sendErr?.isBannerError || sendErr?.code === 'EGEMINIWEBRATELIMIT' || sendErr?.code === 'EGEMINIWEBERROR') {
            this._errorCooldownUntil = this.nowImpl() + (Number(sendErr.safeModeCooldownMs) || SAFE_MODE_ERROR_COOLDOWN_MS);
          }
          const sig = detectSafetySignal({
            url: sendErr?.url || '',
            isLogin: sendErr?.code === 'EGEMINIWEBLOGIN',
            domErrorText: sendErr?.isBannerError || sendErr?.code === 'EGEMINIWEBRATELIMIT' ? (sendErr?.safetyDetail || sendErr?.message || '') : '',
            httpStatus: sendErr?.httpStatus || 0,
          });
          const explicitReason = sendErr?.safetyReason || (sig && sig.reason) || (sendErr?.code === 'EGEMINIWEBLOGIN' ? 'login_redirect' : '');
          if (explicitReason) {
            const { resolveSafetyProfile: resolveSafety } = require('./safety.cjs');
            const resolvedSafety = resolveSafety(safetyCfg !== undefined ? safetyCfg : cfg, { safeMode: cfg.safeMode });
            if (resolvedSafety.circuitBreakerEnabled !== false) {
              this.safety.tripBreaker(explicitReason, sendErr?.message || '', safetyCfg !== undefined ? safetyCfg : cfg);
              sendErr.pausedSafety = true;
            }
          }
          throw sendErr;
        }
        if (streamFilter) {
          const tail = streamFilter.end();
          if (tail && !/<agava_tool_call>/.test(tail)) onTextChunk(tail);
        }
        const rawText = String(replyRes?.text ?? replyRes?.reply ?? '');
        this._lastReplyChars = rawText.length;
        const parsed = parseAgavaToolCalls(rawText, allowedToolNames);
        const doneAt = this.nowImpl();
        this._lastCompletedAt = doneAt;
        if (hasToolInput || parsed.toolCalls.length > 0) {
          this._recentToolTurnTimestamps.push(doneAt);
          this._recentToolTurnTimestamps = this._recentToolTurnTimestamps.filter(ts => doneAt - ts <= 120000);
        }
        const candidateUrl = String(replyRes?.url || '').split('#')[0].replace(/\/+$/, '');
        const webUrl = isGeminiSpecificChatUrl(candidateUrl)
          ? candidateUrl
          : (existing && isGeminiSpecificChatUrl(existing.webUrl) ? existing.webUrl : '');
        this._chats[key] = {
          conversationId,
          roleKey,
          webUrl,
          model: modelSpec.id,
          effort,
          sentCount: webUrl ? messages.length : 0,
          updatedAt: doneAt,
        };
        this._saveChats();

        const message = { role: 'assistant', content: parsed.visibleText || (parsed.toolCalls.length ? null : '') };
        if (parsed.toolCalls.length) message.tool_calls = parsed.toolCalls;
        const promptTokens = estimateTokens(prompt);
        const completionTokens = estimateTokens(rawText);
        return {
          id: `chatcmpl_gweb_${crypto.randomBytes(6).toString('hex')}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: modelSpec.id,
          choices: [{
            index: 0,
            message,
            finish_reason: parsed.toolCalls.length ? 'tool_calls' : 'stop',
          }],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: promptTokens + completionTokens,
          },
          webUrl,
        };
      } finally {
        for (const f of createdFiles) {
          try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch { /* ignore */ }
        }
      }
    }, signal);
  }

  async status({ withUsage = false, forceUsage = false, manual = false } = {}) {
    const cfg = this.syncBrowserConfig();
    const safeMode = cfg.safeMode !== false;
    const st = await this.browser.status();
    let cache = readGeminiWebModelsCache(this.dataDir);
    if (st && st.running && st.ready && !st.isLogin && cache.models.length === 0 && !this._autoSynced) {
      this._autoSynced = true;
      try {
        const synced = await this.syncModels();
        if (synced && Array.isArray(synced.models)) cache = synced;
      } catch { /* Auto-sync is best-effort. */ }
    }
    st.models = cache.models;
    st.modelsSyncedAt = cache.syncedAt || 0;
    st.safeMode = safeMode;
    st.safety = this.getSafetyStatus();
    st.cooldownRemainingMs = Math.max(0, this._errorCooldownUntil - this.nowImpl());
    const cachedUsage = readGeminiWebUsageCache(this.dataDir);
    if (withUsage && st && st.running && !st.isLogin && (!safeMode || manual || forceUsage)) {
      const usage = await this.browser.getUsage({ force: forceUsage, manual }).catch(() => null);
      if (usage && usage.ok) {
        st.usage = saveGeminiWebUsageCache(this.dataDir, usage);
      } else if (cachedUsage) {
        st.usage = cachedUsage;
      }
    } else if (cachedUsage && !st.usage) {
      st.usage = cachedUsage;
    }
    return st;
  }

  getCachedUsage() {
    return readGeminiWebUsageCache(this.dataDir);
  }

  async refreshUsageManual({ force = true } = {}) {
    const cfg = this.syncBrowserConfig();
    const cached = readGeminiWebUsageCache(this.dataDir);
    if (!cfg || cfg.enabled !== true) {
      return { ok: false, state: 'disabled', error: 'Google Web provider is disabled.', usage: cached };
    }
    const safety = this.getSafetyStatus();
    if (safety && safety.breaker && safety.breaker.state === 'PAUSED_SAFETY') {
      return {
        ok: false,
        pausedSafety: true,
        state: 'paused_safety',
        breaker: safety.breaker,
        error: safety.breaker.detail || 'Paused by safety guard.',
        usage: cached,
      };
    }
    const now = this.nowImpl();
    if (this._lastManualUsageAt > 0 && now - this._lastManualUsageAt < MANUAL_USAGE_COOLDOWN_MS) {
      return {
        ok: Boolean(cached && cached.checkedAt),
        throttled: true,
        retryAfterSec: Math.max(1, Math.ceil((MANUAL_USAGE_COOLDOWN_MS - (now - this._lastManualUsageAt)) / 1000)),
        usage: cached,
      };
    }
    this._lastManualUsageAt = now;
    if (!this.browser || typeof this.browser.getUsage !== 'function') {
      return { ok: false, state: 'error', error: 'Usage check is unavailable.', usage: cached };
    }
    const res = await this.browser.getUsage({ force: force !== false, manual: true }).catch(err => ({ ok: false, state: 'error', error: String(err?.message || err) }));
    if (res && res.ok) {
      const saved = saveGeminiWebUsageCache(this.dataDir, res);
      return { ok: true, usage: saved };
    }
    return {
      ok: false,
      state: res?.state || 'error',
      error: res?.error || 'Could not read Google Web limits.',
      usage: cached,
    };
  }

  getSafetyStatus() {
    const cfg = this.getConfig() || {};
    return this.safety.getSafetyStatus({ safety: cfg.safety, safeMode: cfg.safeMode !== false });
  }

  resetSafetyBreaker() {
    this.safety.resetSafetyBreaker();
    this._errorCooldownUntil = 0;
    return this.getSafetyStatus();
  }

  resetSendCounters() {
    this.safety.resetSendCounters();
    return this.getSafetyStatus();
  }

  async showBrowser() {
    this.syncBrowserConfig();
    return this.browser.launch({ visible: true });
  }

  async hideBrowser() {
    this.syncBrowserConfig();
    await this.browser.setWindowVisible(false);
    return this.status();
  }

  async stopGeneration() {
    return this.browser.stop();
  }

  async close() {
    return this.browser.close();
  }
}

module.exports = {
  TOOL_OPEN,
  TOOL_CLOSE,
  MODELS_CACHE_FILENAME,
  USAGE_CACHE_FILENAME,
  MANUAL_USAGE_COOLDOWN_MS,
  readGeminiWebModelsCache,
  readGeminiWebUsageCache,
  saveGeminiWebUsageCache,
  isValidModelCacheEntry,
  saveGeminiWebModelsCache,
  mergeDiscoveredWebModels,
  maskMarkdownCode,
  parseAgavaToolCalls,
  createToolCallStreamFilter,
  buildToolProtocolHeader,
  formatMessagesForPrompt,
  estimateTokens,
  GeminiWebBridge,
};
