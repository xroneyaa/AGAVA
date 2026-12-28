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
  DEFAULT_MAX_INLINE_CHARS,
  parseUsageResetTime,
} = require('./browser.cjs');
const { GeminiWebSafetyManager, detectSafetySignal } = require('./safety.cjs');

const TOOL_OPEN = '<agava_tool_call>';
const TOOL_CLOSE = '</agava_tool_call>';
const GRACE_PERIOD_MS = 5 * 60 * 1000;
const MODELS_CACHE_FILENAME = 'gemini-web-models.json';
const USAGE_CACHE_FILENAME = 'gemini-web-usage.json';
const MANUAL_USAGE_COOLDOWN_MS = 15000;

function normalizeUsageWindowKind(raw) {
  const id = String(raw?.id || '').toLowerCase().trim();
  const lbl = String(raw?.label || '').toLowerCase().trim();
  if (id === 'weekly' || /weekly|недельн/.test(lbl)) return 'weekly';
  if (id === '5h' || id === 'current' || /5[- ]?h|current|текущ/.test(lbl)) return '5h';
  return id || 'window';
}

function normalizeUsageWindows(usage, referenceNowMs = 0) {
  if (!usage || typeof usage !== 'object') return [];
  const refMs = Number(referenceNowMs || usage.checkedAt || usage.fetchedAt) || Date.now();
  const rawList = Array.isArray(usage.windows) && usage.windows.length
    ? usage.windows
    : [
        ...(usage.weekly && (usage.weekly.found || Number.isFinite(Number(usage.weekly.leftPct))) ? [{ id: 'weekly', kind: 'weekly', label: 'Weekly limit', ...usage.weekly }] : []),
        ...(usage.current && (usage.current.found || Number.isFinite(Number(usage.current.leftPct))) ? [{ id: '5h', kind: '5h', label: '5h limit', ...usage.current }] : []),
      ];
  const mapped = rawList.filter(w => w && Number.isFinite(Number(w.leftPct))).map(w => {
    const kind = normalizeUsageWindowKind(w);
    const label = kind === 'weekly' ? 'Weekly limit' : (kind === '5h' ? '5h limit' : String(w.label || w.id || 'Limit').slice(0, 64));
    const resetText = String(w.resetText || '').slice(0, 120);
    let resetAt = Number.isFinite(Number(w.resetAt)) && Number(w.resetAt) > 0 ? Number(w.resetAt) : null;
    let fallbackHHMM = typeof w.fallbackHHMM === 'string' && /^\d{2}:\d{2}$/.test(w.fallbackHHMM) ? w.fallbackHHMM : '';
    if (!resetAt && resetText) {
      const parsed = parseUsageResetTime(resetText, refMs);
      resetAt = parsed.resetAt;
      if (!fallbackHHMM && parsed.fallbackHHMM) fallbackHHMM = parsed.fallbackHHMM;
    }
    return {
      id: kind,
      kind,
      label,
      usedPct: Math.max(0, Math.min(100, Number.isFinite(Number(w.usedPct)) ? Number(w.usedPct) : (100 - Number(w.leftPct)))),
      leftPct: Math.max(0, Math.min(100, Number(w.leftPct))),
      resetAt,
      fallbackHHMM,
      resetText,
    };
  });
  const rank = k => (k === 'weekly' ? 0 : (k === '5h' ? 1 : 2));
  mapped.sort((a, b) => rank(a.kind) - rank(b.kind));
  return mapped;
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

function tryParseToolJson(rawJson, allowed) {
  let parsed;
  try {
    parsed = JSON.parse(String(rawJson || '').trim());
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const name = typeof parsed.name === 'string' ? parsed.name.trim() : '';
  if (!name || (allowed && !allowed.has(name))) return null;
  let argsObj = parsed.arguments !== undefined ? parsed.arguments : {};
  if (typeof argsObj === 'string') {
    try { argsObj = JSON.parse(argsObj); } catch { return null; }
  }
  if (!argsObj || typeof argsObj !== 'object' || Array.isArray(argsObj)) return null;
  return { name, arguments: argsObj };
}

function scanFencedCodeBlocks(source) {
  const blocks = [];
  const text = String(source || '');
  let i = 0;
  while (i < text.length) {
    if (i === 0 || text[i - 1] === '\n') {
      let lead = 0;
      while (i + lead < text.length && (text[i + lead] === ' ' || text[i + lead] === '\t') && lead < 4) lead += 1;
      const ch = text[i + lead];
      if (ch === '`' || ch === '~') {
        let len = 0;
        while (i + lead + len < text.length && text[i + lead + len] === ch) len += 1;
        if (len >= 3) {
          const openNl = text.indexOf('\n', i + lead + len);
          if (openNl === -1) break;
          const info = text.slice(i + lead + len, openNl).replace(/\r$/, '').trim();
          const bodyStart = openNl + 1;
          let scan = bodyStart;
          let closeStart = -1;
          let closeEnd = -1;
          while (scan < text.length) {
            const nl = text.indexOf('\n', scan);
            const lineEnd = nl === -1 ? text.length : nl;
            const line = text.slice(scan, lineEnd).replace(/\r$/, '');
            const closeRe = ch === '`' ? /^ {0,3}`{3,}[ \t]*$/ : /^ {0,3}~{3,}[ \t]*$/;
            const trimmedLead = line.replace(/^ {0,3}/, '');
            if (closeRe.test(line)) {
              let cLen = 0;
              while (cLen < trimmedLead.length && trimmedLead[cLen] === ch) cLen += 1;
              if (cLen >= len) {
                closeStart = scan;
                closeEnd = nl === -1 ? text.length : nl + 1;
                break;
              }
            }
            if (nl === -1) break;
            scan = nl + 1;
          }
          if (closeStart !== -1) {
            blocks.push({
              start: i,
              end: closeEnd,
              lang: info.split(/\s+/)[0].toLowerCase(),
              info,
              body: text.slice(bodyStart, closeStart),
            });
            i = closeEnd;
            continue;
          }
        }
      }
    }
    const nextNl = text.indexOf('\n', i);
    if (nextNl === -1) break;
    i = nextNl + 1;
  }
  return blocks;
}

function parseAgavaToolCalls(rawText, allowedToolNames = null) {
  const source = String(rawText || '');
  const allowed = allowedToolNames ? new Set([...allowedToolNames].map(n => String(n))) : null;
  const matched = [];
  const consumedRanges = [];

  // Pass 1 (Priority): fenced ```agava_tool_call blocks (plus unmarked ``` blocks emitted by Gemini Web
  // when it strips the unknown `agava_tool_call` fence language to "Code snippet"/"Фрагмент кода").
  // Plain ```python / ```js / unmarked ```json examples NEVER execute as tools.
  const fences = scanFencedCodeBlocks(source);
  for (const blk of fences) {
    const bodyTrim = blk.body.trim();
    if (!bodyTrim) continue;
    let payload = '';
    let requireStrictEnvelope = false;
    if (blk.lang === 'agava_tool_call') {
      const xmlMatch = /^<agava_tool_call>([\s\S]*)<\/agava_tool_call>$/i.exec(bodyTrim);
      payload = xmlMatch ? xmlMatch[1].trim() : bodyTrim;
    } else if (blk.lang === '' || blk.lang === 'json' || blk.lang === 'jsonc') {
      const xmlMatch = /<agava_tool_call>([\s\S]*?)<\/agava_tool_call>/i.exec(bodyTrim);
      const markerMatch = /^agava_tool_call\s*\r?\n([\s\S]+)$/i.exec(bodyTrim);
      if (xmlMatch) {
        payload = xmlMatch[1].trim();
      } else if (markerMatch) {
        payload = markerMatch[1].trim();
      } else if (blk.lang === '' && allowed && allowed.size > 0 && bodyTrim.startsWith('{') && bodyTrim.endsWith('}')) {
        payload = bodyTrim;
        requireStrictEnvelope = true;
      }
    }
    if (!payload) continue;
    if (requireStrictEnvelope) {
      let rawObj;
      try { rawObj = JSON.parse(payload); } catch { continue; }
      if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) continue;
      const keys = Object.keys(rawObj);
      if (!keys.includes('name') || !keys.includes('arguments')) continue;
      if (!keys.every(k => k === 'name' || k === 'arguments' || k === 'agava_tool_call')) continue;
    }
    const ok = tryParseToolJson(payload, allowed);
    if (!ok) continue;
    matched.push({ start: blk.start, end: blk.end, parsed: ok });
    consumedRanges.push([blk.start, blk.end]);
  }

  // Pass 2 (Backward compatibility): bare <agava_tool_call>...</agava_tool_call> outside code fences/inline code.
  const masked = maskMarkdownCode(source);
  let cursor = 0;
  while (cursor < masked.length) {
    const start = masked.indexOf(TOOL_OPEN, cursor);
    if (start === -1) break;
    const bodyStart = start + TOOL_OPEN.length;
    const end = masked.indexOf(TOOL_CLOSE, bodyStart);
    if (end === -1) break;
    const rawJson = source.slice(bodyStart, end).trim();
    const fullEnd = end + TOOL_CLOSE.length;
    cursor = fullEnd;

    if (consumedRanges.some(([s, e]) => start < e && fullEnd > s)) continue;
    const ok = tryParseToolJson(rawJson, allowed);
    if (!ok) continue;
    matched.push({ start, end: fullEnd, parsed: ok });
    consumedRanges.push([start, fullEnd]);
  }

  if (!matched.length) return { visibleText: source, toolCalls: [] };
  matched.sort((a, b) => a.start - b.start);

  const toolCalls = [];
  let visible = '';
  let last = 0;
  for (const m of matched) {
    if (m.start < last) continue;
    toolCalls.push({
      id: `call_gweb_${crypto.randomBytes(6).toString('hex')}`,
      type: 'function',
      function: {
        name: m.parsed.name,
        arguments: JSON.stringify(m.parsed.arguments),
      },
    });
    visible += source.slice(last, m.start);
    last = m.end;
  }
  visible += source.slice(last);
  visible = visible.replace(/\n{3,}/g, '\n\n').trim();
  return { visibleText: visible, toolCalls };
}

function createToolCallStreamFilter(allowedToolNames = null) {
  const allowed = allowedToolNames ? new Set([...allowedToolNames].map(n => String(n))) : null;
  let buffer = '';
  let mode = 'text'; // 'text' | 'xml_tool' | 'tool_fence' | 'maybe_tool_fence' | 'other_fence'
  let fenceChar = '';
  let fenceLen = 0;
  let lineStart = true;
  let maybeFenceOpen = '';
  let maybeFenceBody = '';

  const isClosingFenceLine = (line) => {
    const clean = line.replace(/\r?\n$/, '');
    const re = fenceChar === '`' ? /^ {0,3}`{3,}[ \t]*$/ : /^ {0,3}~{3,}[ \t]*$/;
    if (!re.test(clean)) return false;
    const trimmed = clean.replace(/^ {0,3}/, '');
    let cLen = 0;
    while (cLen < trimmed.length && trimmed[cLen] === fenceChar) cLen += 1;
    return cLen >= fenceLen;
  };

  const flushSafe = (final = false) => {
    let out = '';
    while (buffer.length > 0) {
      if (mode === 'xml_tool') {
        const closeIdx = buffer.indexOf(TOOL_CLOSE);
        if (closeIdx === -1) {
          if (final) {
            out += buffer;
            buffer = '';
          }
          break;
        }
        buffer = buffer.slice(closeIdx + TOOL_CLOSE.length);
        mode = 'text';
        lineStart = false;
        continue;
      }

      if (mode === 'tool_fence') {
        const nl = buffer.indexOf('\n');
        if (nl === -1) {
          if (final && isClosingFenceLine(buffer)) {
            buffer = '';
            mode = 'text';
            lineStart = true;
          }
          break;
        }
        const line = buffer.slice(0, nl + 1);
        buffer = buffer.slice(nl + 1);
        if (isClosingFenceLine(line)) {
          mode = 'text';
          fenceChar = '';
          fenceLen = 0;
        }
        lineStart = true;
        continue;
      }

      if (mode === 'maybe_tool_fence') {
        const nl = buffer.indexOf('\n');
        const chunk = nl === -1 ? buffer : buffer.slice(0, nl + 1);
        if (nl === -1 && !final) break;
        buffer = buffer.slice(chunk.length);
        if (isClosingFenceLine(chunk)) {
          const bodyTrim = maybeFenceBody.trim();
          let isToolCall = false;
          if (bodyTrim.startsWith('{') && bodyTrim.endsWith('}')) {
            try {
              const rawObj = JSON.parse(bodyTrim);
              if (rawObj && typeof rawObj === 'object' && !Array.isArray(rawObj)) {
                const keys = Object.keys(rawObj);
                const validKeys = keys.includes('name') && keys.includes('arguments') && keys.every(k => k === 'name' || k === 'arguments' || k === 'agava_tool_call');
                if (validKeys && tryParseToolJson(bodyTrim, allowed)) isToolCall = true;
              }
            } catch { /* not a tool call */ }
          }
          if (!isToolCall) out += maybeFenceOpen + maybeFenceBody + chunk;
          maybeFenceOpen = '';
          maybeFenceBody = '';
          mode = 'text';
          fenceChar = '';
          fenceLen = 0;
          lineStart = chunk.endsWith('\n');
          continue;
        }
        maybeFenceBody += chunk;
        lineStart = chunk.endsWith('\n');
        if (final) {
          out += maybeFenceOpen + maybeFenceBody;
          maybeFenceOpen = '';
          maybeFenceBody = '';
          mode = 'text';
        }
        continue;
      }

      if (mode === 'other_fence') {
        const nl = buffer.indexOf('\n');
        const chunk = nl === -1 ? buffer : buffer.slice(0, nl + 1);
        if (nl === -1 && !final) break;
        out += chunk;
        buffer = buffer.slice(chunk.length);
        if (isClosingFenceLine(chunk)) {
          mode = 'text';
          fenceChar = '';
          fenceLen = 0;
        }
        lineStart = chunk.endsWith('\n');
        continue;
      }

      // mode === 'text'
      if (lineStart) {
        const fenceStartMatch = /^( {0,3})(`{3,}|~{3,})/.exec(buffer);
        if (fenceStartMatch) {
          const nl = buffer.indexOf('\n');
          if (nl === -1 && !final) break; // wait for complete opening fence info line
          const openLine = nl === -1 ? buffer : buffer.slice(0, nl + 1);
          const ch = fenceStartMatch[2][0];
          const len = fenceStartMatch[2].length;
          const info = openLine.slice(fenceStartMatch[0].length).replace(/\r?\n$/, '').trim();
          const lang = info.split(/\s+/)[0].toLowerCase();
          fenceChar = ch;
          fenceLen = len;
          if (lang === 'agava_tool_call') {
            mode = 'tool_fence';
            buffer = buffer.slice(openLine.length);
            lineStart = openLine.endsWith('\n');
            continue;
          }
          if (lang === '' && allowed && allowed.size > 0) {
            mode = 'maybe_tool_fence';
            maybeFenceOpen = openLine;
            maybeFenceBody = '';
            buffer = buffer.slice(openLine.length);
            lineStart = openLine.endsWith('\n');
            continue;
          }
          mode = 'other_fence';
          out += openLine;
          buffer = buffer.slice(openLine.length);
          lineStart = openLine.endsWith('\n');
          continue;
        }
        if (!final && /^( {0,3})(`{1,2}|~{1,2})$/.test(buffer)) {
          break; // hold possible start of fenced code block
        }
      }

      const openIdx = buffer.indexOf(TOOL_OPEN);
      const nlIdx = buffer.indexOf('\n');
      if (openIdx !== -1 && (nlIdx === -1 || openIdx < nlIdx)) {
        out += buffer.slice(0, openIdx);
        buffer = buffer.slice(openIdx + TOOL_OPEN.length);
        mode = 'xml_tool';
        lineStart = false;
        continue;
      }

      if (nlIdx !== -1) {
        out += buffer.slice(0, nlIdx + 1);
        buffer = buffer.slice(nlIdx + 1);
        lineStart = true;
        continue;
      }

      if (!final) {
        let hold = 0;
        const maxHold = Math.min(buffer.length, TOOL_OPEN.length - 1);
        for (let k = maxHold; k >= 1; k -= 1) {
          if (TOOL_OPEN.startsWith(buffer.slice(buffer.length - k))) {
            hold = k;
            break;
          }
        }
        const safe = buffer.slice(0, buffer.length - hold);
        if (safe) {
          out += safe;
          lineStart = false;
          buffer = buffer.slice(safe.length);
        }
        break;
      }

      out += buffer;
      buffer = '';
      lineStart = false;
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

function formatCompactType(schema, depth = 0) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return 'any';
  if (Array.isArray(schema.enum) && schema.enum.length > 0 && schema.enum.length <= 10) {
    return schema.enum.map(v => JSON.stringify(v)).join('|');
  }
  const t = String(schema.type || '');
  if (t === 'array') {
    const it = schema.items ? formatCompactType(schema.items, depth + 1) : 'any';
    return `${it}[]`;
  }
  if (t === 'object') {
    if (depth < 1 && schema.properties && typeof schema.properties === 'object') {
      const req = new Set(Array.isArray(schema.required) ? schema.required : []);
      const fields = Object.entries(schema.properties).slice(0, 8).map(([k, v]) => `${k}${req.has(k) ? '' : '?'}: ${formatCompactType(v, depth + 1)}`);
      return fields.length ? `{${fields.join(', ')}}` : 'object';
    }
    return 'object';
  }
  if (t) return t;
  if (Array.isArray(schema.anyOf) && schema.anyOf.length) {
    return schema.anyOf.slice(0, 4).map(s => formatCompactType(s, depth + 1)).join('|');
  }
  if (Array.isArray(schema.oneOf) && schema.oneOf.length) {
    return schema.oneOf.slice(0, 4).map(s => formatCompactType(s, depth + 1)).join('|');
  }
  return 'any';
}

function buildToolProtocolHeader(tools) {
  if (!Array.isArray(tools) || !tools.length) return '';
  const lines = [];
  for (const t of tools) {
    const fn = t?.function || t;
    if (!fn || !fn.name) continue;
    const params = fn.parameters || {};
    const props = params.properties && typeof params.properties === 'object' ? Object.entries(params.properties) : [];
    const req = new Set(Array.isArray(params.required) ? params.required : []);
    const sigArgs = props.map(([k, v]) => `${k}${req.has(k) ? '' : '?'}: ${formatCompactType(v, 1)}`).join(', ');
    const desc = String(fn.description || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    lines.push(`${fn.name}(${sigArgs})${desc ? ` — ${desc}` : ''}`);
  }
  if (!lines.length) return '';
  return [
    '[AGAVA TOOL PROTOCOL]',
    'To call a tool, output a fenced code block with language agava_tool_call containing strictly valid JSON for ONE tool call (one block per call, no comments, no XML tags):',
    '```agava_tool_call',
    '{"name":"TOOL","arguments":{...}}',
    '```',
    'Never simulate tool results. If no tool is needed, answer directly.',
    'Tools:',
    ...lines,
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
    this._inFlightByThread = new Map();
    this._autoSynced = false;
    this._lastCompletedAt = 0;
    this._recentToolTurnTimestamps = [];
    this._errorCooldownUntil = 0;
    this._lastManualUsageAt = 0;
    this._manuallyShown = false;
    this._autoStartInFlight = null;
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

    const threadKey = this._threadKey(conversationId, roleKey);
    const prevInFlight = this._inFlightByThread.get(threadKey);
    if (prevInFlight && !prevInFlight.done) {
      prevInFlight.superseded = true;
      try { if (this.browser && typeof this.browser.stop === 'function') void this.browser.stop('superseded_retry').catch(() => {}); } catch { /* ignore */ }
    }
    const flightToken = { done: false, superseded: false };
    this._inFlightByThread.set(threadKey, flightToken);

    const safeMode = cfg.safeMode !== false;
    return this._enqueue(async () => {
      if (flightToken.superseded) {
        const err = new Error('Request superseded by a newer retry.');
        err.name = 'AbortError';
        throw err;
      }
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
          : DEFAULT_MAX_INLINE_CHARS);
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

      const streamFilter = onTextChunk ? createToolCallStreamFilter(allowedToolNames) : null;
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
          if (tail && !/<agava_tool_call>|(?:`{3,}|~{3,})\s*agava_tool_call/i.test(tail)) onTextChunk(tail);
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
        flightToken.done = true;
        if (this._inFlightByThread.get(threadKey) === flightToken) this._inFlightByThread.delete(threadKey);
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
    this._manuallyShown = true;
    this.syncBrowserConfig();
    return this.browser.launch({ visible: true });
  }

  async hideBrowser() {
    this._manuallyShown = false;
    this.syncBrowserConfig();
    await this.browser.setWindowVisible(false);
    return this.status();
  }

  async maybeAutoStart({ env = process.env } = {}) {
    if (this._autoStartInFlight) return this._autoStartInFlight;
    const run = async () => {
      const e = env || {};
      if (e.NODE_ENV === 'test' || e.AGAVA_DISABLE_GWEB_AUTOSTART === '1' || Boolean(e.NODE_TEST_CONTEXT)) {
        return { skipped: true, reason: 'test_env' };
      }
      const cfg = this.getConfig() || {};
      if (cfg.enabled !== true || cfg.autoStart !== true) {
        return { skipped: true, reason: 'disabled' };
      }
      this.syncBrowserConfig();
      const fsImpl = this.browser.fsImpl || fs;
      let binPath = '';
      try { binPath = this.browser.resolveBrowserBinary(); } catch { binPath = ''; }
      if (!binPath || !fsImpl.existsSync(binPath)) {
        return { skipped: true, reason: 'no_browser' };
      }
      const safety = this.getSafetyStatus();
      if (safety && safety.breaker && safety.breaker.state === 'PAUSED_SAFETY') {
        try {
          const { defaultLogger } = require('../logger.cjs');
          defaultLogger().info('gweb_autostart_skipped_safety', { module: 'gemini-web', reason: safety.breaker.reason || 'PAUSED_SAFETY' });
        } catch { /* ignore */ }
        return { skipped: true, reason: 'paused_safety' };
      }
      const autoHide = cfg.autoHide !== false;
      const shouldCancelHide = () => this._manuallyShown === true;
      const alreadyAlive = await this.browser.cdpAlive().catch(() => false);
      if (alreadyAlive) {
        await this.browser.ensureGeminiPage().catch(() => {});
        if (autoHide && !this._manuallyShown) {
          if (typeof this.browser.hideWindowWithRetry === 'function') {
            await this.browser.hideWindowWithRetry({ shouldAbort: shouldCancelHide }).catch(() => {});
          } else {
            await this.browser.setWindowVisible(false).catch(() => {});
          }
        }
      } else {
        await this.browser.launch({
          visible: !autoHide || this._manuallyShown,
          shouldCancelHide,
        });
      }
      const st = await this.browser.status().catch(() => ({ running: false }));
      if (st && st.isLogin) {
        try {
          const { defaultLogger } = require('../logger.cjs');
          defaultLogger().info('gweb_autostart_login_required', { module: 'gemini-web' });
        } catch { /* ignore */ }
      }
      return { skipped: false, attached: alreadyAlive, status: st };
    };
    this._autoStartInFlight = run().finally(() => { this._autoStartInFlight = null; });
    return this._autoStartInFlight;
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
  parseUsageResetTime,
  normalizeUsageWindows,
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
