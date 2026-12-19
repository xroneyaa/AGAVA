'use strict';

// Extraction and persistence of the full OAuth / verification URL that the
// language server logs next to VALIDATION_REQUIRED. The URL is validated
// strictly before it is returned, shown in the UI, or saved to disk.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const WINDOW_BYTES = 4096;
const MAX_URL_LENGTH = 8192;
const MAX_VALUE_LENGTH = MAX_URL_LENGTH + 256;
const MARKER = 'VALIDATION_REQUIRED';
// Control characters (C0/C1) and any whitespace are forbidden in a URL.
const FORBIDDEN_CHARS = /[\x00-\x20\x7f-\x9f]/;
const GOOGLE_HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*google\.com$/;
const KEY_PATTERN = /["']?(validation_url|validationurl)["']?\s*[:=]\s*/gi;

function validateValidationUrl(value) {
  if (typeof value !== 'string') return null;
  if (!value || value.length > MAX_URL_LENGTH) return null;
  if (FORBIDDEN_CHARS.test(value) || /\s/.test(value)) return null;
  if (!value.startsWith('https://')) return null;
  const rest = value.slice('https://'.length);
  if (!rest || rest[0] === '/') return null;
  const authorityEnd = rest.search(/[/?#]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  // A host must not contain userinfo (@), a port (:), or backslashes.
  if (!authority || /[@:\\]/.test(authority)) return null;
  const host = authority.toLowerCase();
  if (!GOOGLE_HOST.test(host)) return null;
  let parsed;
  try { parsed = new URL(value); } catch { return null; }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return null;
  if (parsed.hostname.toLowerCase() !== host) return null;
  return value;
}

function parseGoUrlStruct(text) {
  const match = /(?:^|[^A-Za-z0-9_])(?:&)?(?:(?:net\/)?url\.)?URL\{([^{}]*)\}/.exec(text);
  if (!match) return null;
  const fields = {};
  const fieldPattern = /([A-Za-z][A-Za-z0-9_]*)\s*:\s*("(?:[^"\\]|\\.)*"|[^,\s}]*)/g;
  let field;
  while ((field = fieldPattern.exec(match[1]))) {
    let value = field[2];
    if (value.startsWith('"')) {
      try { value = JSON.parse(value); } catch { value = value.slice(1, -1); }
    }
    fields[field[1]] = value;
  }
  if (!fields.Host) return null;
  const scheme = fields.Scheme || 'https';
  let result = `${scheme}://${fields.Host}${fields.Path || ''}`;
  const rawQuery = fields.RawQuery ?? fields.Rawquery ?? '';
  if (rawQuery) result += `?${rawQuery}`;
  if (fields.Fragment) result += `#${fields.Fragment}`;
  return result;
}

function decodeCandidates(raw) {
  const candidates = [];
  const push = value => {
    if (typeof value !== 'string' || !value) return;
    for (const item of [value, value.trim(), value.trim().replace(/[",;)}\]]+$/, '').trim()]) {
      if (item && !candidates.includes(item)) candidates.push(item);
    }
  };
  push(raw);
  // Plain and once-escaped JSON strings, decoded one or two levels deep.
  let current = raw.trim();
  for (let depth = 0; depth < 2; depth++) {
    if (!current.startsWith('"')) break;
    try {
      const parsed = JSON.parse(current);
      if (typeof parsed !== 'string') break;
      current = parsed;
      push(current);
    } catch { break; }
  }
  // Escaped-quote forms such as \"https:\/\/...\".
  let escaped = raw.replace(/\\"/g, '"').trim();
  for (let depth = 0; depth < 2; depth++) {
    if (!escaped.startsWith('"')) break;
    try {
      const parsed = JSON.parse(escaped);
      if (typeof parsed !== 'string') break;
      escaped = parsed;
      push(escaped);
    } catch { break; }
  }
  // Loose single-pass unescape (bare escaped strings without quotes).
  const loose = raw.replace(/\\\//g, '/').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  push(loose);
  const go = parseGoUrlStruct(raw);
  if (go) push(go);
  return candidates;
}

function decodeValidationValue(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  for (const candidate of decodeCandidates(raw)) {
    const valid = validateValidationUrl(candidate);
    if (valid) return valid;
  }
  return null;
}

function readValueAt(text, start) {
  let index = start;
  while (index < text.length && (text[index] === ' ' || text[index] === '\t')) index++;
  const rest = text.slice(index, index + MAX_VALUE_LENGTH);
  if (!rest) return null;

  // Bare Go URL struct form: url.URL{Scheme:"https", Host:"..."} / &url.URL{...}
  if (/^(?:&)?(?:(?:net\/)?url\.)?URL\{/.test(rest) || /^\{[^}]*Scheme\s*:/.test(rest)) {
    let depth = 0;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '{') depth++;
      else if (rest[i] === '}') {
        depth--;
        if (depth === 0) return rest.slice(0, i + 1);
      }
    }
    return null;
  }

  // Quoted forms: "..." or \"...\" (escaped once in the log line).
  const openQuote = /^(\\*)"/.exec(rest);
  if (openQuote) {
    const opener = openQuote[0];
    if (openQuote[1].length === 0) {
      for (let i = 1; i < rest.length; i++) {
        if (rest[i] === '\\') { i++; continue; }
        if (rest[i] === '"') return rest.slice(0, i + 1);
        if (i > MAX_URL_LENGTH * 2) return null;
      }
      return null;
    }
    // Escaped quote: find the next unescaped-by-another-backslash opener.
    for (let i = opener.length; i < rest.length; i++) {
      if (rest[i - 1] === '\\' && !rest.startsWith(opener, i - 1)) continue;
      if (rest.startsWith(opener, i)) return rest.slice(0, i + opener.length);
      if (i > MAX_URL_LENGTH * 2) return null;
    }
    return null;
  }

  // Bare URL: up to a delimiter, whitespace, or a control character.
  let end = 0;
  for (; end < rest.length; end++) {
    const ch = rest[end];
    if (FORBIDDEN_CHARS.test(ch) || /["'`<>,;}\]]/.test(ch)) break;
    if (end > MAX_URL_LENGTH + 128) break;
  }
  return rest.slice(0, end);
}

function findInWindow(window) {
  let found = null;
  for (const variant of [window, window.replace(/\\+"/g, '"')]) {
    KEY_PATTERN.lastIndex = 0;
    let match;
    while ((match = KEY_PATTERN.exec(variant))) {
      const value = readValueAt(variant, match.index + match[0].length);
      if (!value) continue;
      const url = decodeValidationValue(value);
      if (url) found = url;
    }
  }
  return found;
}

function isWordChar(ch) {
  return /[A-Za-z0-9_]/.test(ch);
}

// Returns the most recent VALIDATION_REQUIRED verification URL in the log.
// Markers are matched on word boundaries (so VALIDATION_REQUIRED_SOON is not
// treated as the real reason code) and the newest valid URL wins.
function extractValidationUrl(log) {
  if (typeof log !== 'string' || !log) return null;
  const lower = log.toLowerCase();
  const marker = MARKER.toLowerCase();
  const buffer = Buffer.from(log, 'utf8');
  const indexes = [];
  let from = 0;
  while (from < lower.length) {
    const index = lower.indexOf(marker, from);
    if (index === -1) break;
    from = index + marker.length;
    const before = index === 0 ? '' : lower[index - 1];
    const after = lower[index + marker.length] || '';
    if (before && isWordChar(before)) continue;
    if (after && isWordChar(after)) continue;
    indexes.push(index);
  }
  for (let cursor = indexes.length - 1; cursor >= 0; cursor--) {
    const index = indexes[cursor];
    const byteStart = Buffer.byteLength(log.slice(0, index), 'utf8');
    const byteEnd = byteStart + Buffer.byteLength(log.slice(index, index + MARKER.length), 'utf8');
    const window = buffer.subarray(Math.max(0, byteStart - WINDOW_BYTES), Math.min(buffer.length, byteEnd + WINDOW_BYTES)).toString('utf8');
    const url = findInWindow(window);
    if (url) return url;
  }
  return null;
}

function configDirectory() {
  return path.join(os.homedir(), '.antigravity-openai-bridge');
}

function validationUrlFile({ directory, file } = {}) {
  return file || path.join(directory || configDirectory(), 'oauth-validation-url.json');
}

function saveValidationUrl(url, options = {}) {
  const valid = validateValidationUrl(url);
  if (!valid) return null;
  const target = validationUrlFile(options);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temp = `${target}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const data = JSON.stringify({ schemaVersion: 1, url: valid, savedAt: new Date().toISOString() }, null, 2) + '\n';
  try {
    fs.writeFileSync(temp, data, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, target);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
  return valid;
}

function readSavedValidationUrl(options = {}) {
  try {
    const document = JSON.parse(fs.readFileSync(validationUrlFile(options), 'utf8').replace(/^\uFEFF/, ''));
    return validateValidationUrl(document?.url);
  } catch { return null; }
}

function extractAndSaveValidationUrl(log, options = {}) {
  const url = extractValidationUrl(log);
  if (!url) return null;
  try { return saveValidationUrl(url, options) ? url : null; } catch { return null; }
}

module.exports = {
  WINDOW_BYTES, MAX_URL_LENGTH,
  validateValidationUrl, decodeValidationValue, extractValidationUrl,
  saveValidationUrl, readSavedValidationUrl, extractAndSaveValidationUrl, parseGoUrlStruct,
};
