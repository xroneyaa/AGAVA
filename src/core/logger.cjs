'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { logsDir, ensureDataDirs } = require('./data-dir.cjs');
const { readGlobalSettingsConfig } = require('./config.cjs');
const { redactProxyUrl } = require('./net-proxy.cjs');

const MAX_LOG_BYTES = 50 * 1024 * 1024;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const KEEP_FILES = 8;
const MASK = '[REDACTED]';
// Exact auth/secret field names only. Never match normal text parameters such as max_tokens or token_count.
const SENSITIVE_VALUE_KEY = /^(?:authorization|proxy-authorization|x-api-key|api[-_]?key|x-goog-api-key|goog-api-key|cookie|set-cookie|access[-_]?token|refresh[-_]?token|id[-_]?token|oauth[-_]?token|client[-_]?secret|auth[-_]?code|authorization[-_]?code|code[-_]?verifier|password|passwd|secret|token)$/i;
const SENSITIVE_TEXT_KEY = '(?:authorization|proxy-authorization|x-api-key|api-key|api_key|apiKey|x-goog-api-key|cookie|set-cookie|access_token|refresh_token|id_token|oauth_token|client_secret|auth_code|authorization_code|code_verifier|password|passwd|secret|token)';

function redactText(input, knownSecrets = []) {
  let text = String(input ?? '');
  const secrets = [...new Set((Array.isArray(knownSecrets) ? knownSecrets : [knownSecrets])
    .filter(value => typeof value === 'string' && value.length >= 3))]
    .sort((a, b) => b.length - a.length);
  for (const secret of secrets) text = text.split(secret).join(MASK);
  try {
    text = text
      .replace(new RegExp(`((?:["']?${SENSITIVE_TEXT_KEY}["']?)\\s*[:=]\\s*)(?:(?:Bearer|Basic)\\s+)?(["']?)([^"'\\s,;}&]+)`, 'gi'),
        (match, prefix, quote, value) => value === MASK ? match : `${prefix}${quote}${MASK}`)
      .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\-/]+=*/gi, `$1 ${MASK}`)
      .replace(/\b(?:ya29\.[A-Za-z0-9._~-]+|1\/\/0[A-Za-z0-9._~-]+|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g, MASK)
      .replace(/([?&](?:access_token|refresh_token|id_token|oauth_token|api_key|api-key|token|code|code_verifier)=)[^&#\s]+/gi, `$1${MASK}`)
      .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1***@');
  } catch { return MASK; }
  // Mask SOCKS5 proxy credentials as well.
  return text.replace(/(socks5h?:\/\/)[^\s/@]+@/gi, '$1***@');
}

function sanitize(value, knownSecrets = [], seen = new WeakSet()) {
  if (typeof value === 'string') return redactText(value, knownSecrets);
  if (typeof value === 'bigint') return value.toString();
  if (value === null || typeof value !== 'object') return value;
  if (Buffer.isBuffer(value)) return redactText(value.toString('utf8'), knownSecrets);
  if (value instanceof Error) return sanitize({ name: value.name, message: value.message, code: value.code, stack: value.stack }, knownSecrets, seen);
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map(item => sanitize(item, knownSecrets, seen));
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    result[key] = SENSITIVE_VALUE_KEY.test(key) ? MASK : sanitize(item, knownSecrets, seen);
  }
  return result;
}

function sanitizeHeaders(headers) {
  if (!headers || typeof headers !== 'object') return headers;
  const result = {};
  for (const [name, value] of Object.entries(headers)) {
    if (SENSITIVE_VALUE_KEY.test(name) || /^set-cookie$/i.test(name)) result[name] = MASK;
    else if (/^proxy-/i.test(name) && /authorization/i.test(name)) result[name] = MASK;
    else result[name] = sanitize(value);
  }
  return result;
}

function redactUrl(raw) {
  if (typeof raw !== 'string' || !raw) return raw;
  const text = raw.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    const red = redactProxyUrl(text);
    if (red && red !== text) return red;
  }
  try {
    const url = new URL(text);
    if (url.username || url.password) {
      url.username = url.username ? '***' : '';
      url.password = '';
      return url.toString();
    }
    return text;
  } catch { return redactText(text); }
}

class AgavaLogger {
  constructor({ directory = logsDir(), settingsDirectory = null, maxBytes = MAX_LOG_BYTES, maxFileBytes = MAX_FILE_BYTES, keepFiles = KEEP_FILES, clock = () => new Date() } = {}) {
    this.directory = path.resolve(directory);
    this.settingsDirectory = settingsDirectory ? path.resolve(settingsDirectory) : null;
    this.maxBytes = Number.isSafeInteger(maxBytes) && maxBytes >= 1024 ? maxBytes : MAX_LOG_BYTES;
    this.maxFileBytes = Number.isSafeInteger(maxFileBytes) && maxFileBytes >= 4096 ? maxFileBytes : MAX_FILE_BYTES;
    this.keepFiles = Number.isSafeInteger(keepFiles) && keepFiles >= 2 ? keepFiles : KEEP_FILES;
    this.clock = typeof clock === 'function' ? clock : () => new Date();
  }

  safe(action, fallback = null) {
    try { return action(); } catch { return fallback; }
  }

  timestamp() {
    const value = this.clock();
    return (value instanceof Date ? value : new Date(value)).toISOString();
  }

  fileList() {
    return this.safe(() => {
      if (!fs.existsSync(this.directory)) return [];
      return fs.readdirSync(this.directory, { withFileTypes: true })
        .filter(entry => entry.isFile() && !entry.name.endsWith('.tmp'))
        .map(entry => {
          const fullPath = path.join(this.directory, entry.name);
          let stat;
          try { stat = fs.statSync(fullPath); } catch { return null; }
          return { fullPath, name: entry.name, size: stat.size, mtime: stat.mtimeMs };
        })
        .filter(Boolean);
    }, []);
  }

  size() {
    return this.fileList().reduce((sum, file) => sum + file.size, 0);
  }

  makeRoom(incomingBytes, excludePath) {
    this.safe(() => fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 }));
    const files = this.fileList();
    let total = files.reduce((sum, file) => sum + file.size, 0);
    const candidates = files.filter(file => file.fullPath !== excludePath).sort((a, b) => a.mtime - b.mtime);
    while (total + incomingBytes > this.maxBytes && candidates.length) {
      const file = candidates.shift();
      this.safe(() => fs.unlinkSync(file.fullPath));
      total -= file.size;
    }
    return Math.max(0, this.maxBytes - total);
  }

  rotateIfNeeded(file, incomingBytes) {
    this.safe(() => {
      if (!fs.existsSync(file)) return;
      const stat = fs.statSync(file);
      if (stat.size + incomingBytes <= this.maxFileBytes) return;
      const base = path.basename(file);
      const ext = '.jsonl';
      const stamp = new Date(this.clock()).toISOString().replace(/[:.]/g, '-');
      this.safe(() => fs.renameSync(file, path.join(this.directory, `${base.replace(ext, '')}-${stamp}${ext}`)));
    });
    // Trim oldest rotations beyond keepFiles.
    const rotated = this.fileList()
      .filter(item => /-\d{4}-\d{2}-\d{2}T/.test(item.name))
      .sort((a, b) => b.mtime - a.mtime);
    for (const old of rotated.slice(this.keepFiles)) {
      this.safe(() => fs.unlinkSync(old.fullPath));
    }
  }

  isDebugEnabled() {
    try { return readGlobalSettingsConfig(this.settingsDirectory || undefined).debugLogging === true; } catch { return false; }
  }

  write(entry, knownSecrets = [], { debug = false } = {}) {
    return this.safe(() => {
      const source = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : {};
      const now = this.timestamp();
      const date = now.slice(0, 10);
      const debugEnabled = this.isDebugEnabled();
      // Full debug entries only persist while the toggle is on.
      if (debug && !debugEnabled) return null;
      const event = sanitize(source, knownSecrets);
      const record = {
        timestamp: now,
        requestId: typeof event.requestId === 'string' ? event.requestId : null,
        module: typeof event.module === 'string' ? event.module : 'main',
        level: typeof event.level === 'string' ? event.level : 'info',
        event: typeof event.event === 'string' ? event.event : 'event',
        ...event,
      };
      if (typeof record.url === 'string') record.url = redactUrl(record.url);
      if (record.headers && typeof record.headers === 'object') record.headers = sanitizeHeaders(record.headers);
      const file = path.join(this.directory, `${debug ? 'debug-traffic' : `session`}-${date}.jsonl`);
      const line = Buffer.from(JSON.stringify(record) + '\n', 'utf8');
      const available = this.makeRoom(line.length, file);
      if (line.length > available) return null;
      this.rotateIfNeeded(file, line.length);
      fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      fs.appendFileSync(file, line, { mode: 0o600 });
      return file;
    });
  }

  info(event, data = {}) { return this.write({ module: data.module || 'app', level: 'info', event, ...data }); }
  warn(event, data = {}) { return this.write({ module: data.module || 'app', level: 'warn', event, ...data }); }
  error(event, data = {}) { return this.write({ module: data.module || 'app', level: 'error', event, ...data }); }
  debug(event, data = {}) { return this.write({ module: data.module || 'debug', level: 'debug', event, ...data }, [], { debug: true }); }

  clear() {
    return this.safe(() => {
      fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      for (const entry of fs.readdirSync(this.directory, { withFileTypes: true })) {
        if (entry.isFile()) fs.unlinkSync(path.join(this.directory, entry.name));
      }
      return true;
    }, false);
  }
}

let singleton = null;
let singletonDir = '';
function defaultLogger() {
  const current = path.resolve(logsDir());
  if (!singleton || singletonDir !== current) {
    ensureDataDirs();
    singleton = new AgavaLogger({ directory: current });
    singletonDir = current;
  }
  return singleton;
}
function resetDefaultLogger() { singleton = null; singletonDir = ''; }

function createLogger(options) {
  return new AgavaLogger(options);
}

module.exports = {
  MAX_LOG_BYTES,
  MAX_FILE_BYTES,
  KEEP_FILES,
  MASK,
  AgavaLogger,
  createLogger,
  defaultLogger,
  resetDefaultLogger,
  redactText,
  redactUrl,
  sanitize,
  sanitizeHeaders,
};
