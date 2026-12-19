'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;
const SENSITIVE_KEY = /^(?:.*authorization.*|.*api[-_]?key.*|.*cookie.*|.*oauth.*|.*access[-_]?token.*|.*refresh[-_]?token.*|.*id[-_]?token.*|.*token.*|.*client[-_]?secret.*|.*secret.*|.*password.*|.*auth[-_]?code.*|.*code[-_]?verifier.*)$/i;
const SENSITIVE_TEXT_KEY = '(?:authorization|proxy-authorization|x-api-key|api-key|api_key|apiKey|cookie|set-cookie|access_token|refresh_token|id_token|oauth_token|client_secret|token|auth_code|authorization_code|code_verifier)';
const MASK = '[REDACTED]';
const DUMP_NAMES = new Set(['last-system-prompt.txt', 'last-effective-system-prompt.txt', 'last-error-exchange.json']);

function defaultAppDataPath() {
  return process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
}

function redactText(input, knownSecrets = []) {
  let text = String(input);
  const secrets = [...new Set((Array.isArray(knownSecrets) ? knownSecrets : [knownSecrets])
    .filter(value => typeof value === 'string' && value.length >= 3))]
    .sort((a, b) => b.length - a.length);
  for (const secret of secrets) text = text.split(secret).join(MASK);
  try {
    text = text
      .replace(new RegExp(`((?:["']?${SENSITIVE_TEXT_KEY}["']?)\\s*[:=]\\s*)(?:(?:Bearer|Basic)\\s+)?(["']?)([^"'\\s,;}&]+)`, 'gi'), (match, prefix, quote, value) => value === MASK ? match : `${prefix}${quote}${MASK}`)
      .replace(/(["'](?:authorization|proxy-authorization|x-api-key|api-key|api_key|apiKey|cookie|set-cookie|access_token|refresh_token|id_token|oauth_token|client_secret|token|auth_code|authorization_code|code_verifier)["']\s*:\s*")([^"]*)(")/gi, (match, prefix, value, suffix) => value === MASK ? match : `${prefix}${MASK}${suffix}`)
      .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\-/]+=*/gi, `$1 ${MASK}`)
      .replace(/\b(?:ya29\.[A-Za-z0-9._~-]+|1\/\/0[A-Za-z0-9._~-]+|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g, MASK)
      .replace(/([?&](?:access_token|refresh_token|id_token|oauth_token|api_key|api-key|token|code|code_verifier)=)[^&#\s]+/gi, `$1${MASK}`)
      .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, `$1${MASK}@`);
  } catch { return MASK; }
  return text;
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
    result[key] = SENSITIVE_KEY.test(key) ? MASK : sanitize(item, knownSecrets, seen);
  }
  return result;
}

class DebugLogger {
  constructor({ appDataPath = defaultAppDataPath(), directory, maxBytes = DEFAULT_MAX_BYTES, clock = () => new Date() } = {}) {
    this.directory = path.resolve(directory || path.join(appDataPath, 'AGAVA', 'debug-logs'));
    this.maxBytes = Number.isSafeInteger(maxBytes) && maxBytes >= 1024 ? maxBytes : DEFAULT_MAX_BYTES;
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
    try {
      return fs.readdirSync(this.directory, { withFileTypes: true })
        .filter(entry => entry.isFile() && !entry.name.endsWith('.tmp'))
        .map(entry => {
          const fullPath = path.join(this.directory, entry.name);
          return { fullPath, name: entry.name, size: fs.statSync(fullPath).size, mtime: fs.statSync(fullPath).mtimeMs };
        });
    } catch { return []; }
  }

  makeRoom(incomingBytes, excludePath) {
    this.safe(() => fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 }));
    let files = this.fileList();
    let total = files.reduce((sum, file) => sum + file.size, 0);
    const candidates = files.filter(file => file.fullPath !== excludePath).sort((a, b) => a.mtime - b.mtime);
    while (total + incomingBytes > this.maxBytes && candidates.length) {
      const file = candidates.shift();
      this.safe(() => fs.unlinkSync(file.fullPath));
      total -= file.size;
    }
    if (total + incomingBytes > this.maxBytes && excludePath) {
      const current = files.find(file => file.fullPath === excludePath);
      if (current) {
        this.safe(() => fs.unlinkSync(excludePath));
        total -= current.size;
      }
    }
    return Math.max(0, this.maxBytes - total);
  }

  fitContent(content, availableBytes) {
    const buffer = Buffer.from(String(content), 'utf8');
    if (buffer.length <= availableBytes) return buffer;
    const suffix = Buffer.from('\n[TRUNCATED: debug log size limit]\n');
    const limit = Math.max(0, availableBytes - suffix.length);
    return Buffer.concat([buffer.subarray(0, limit), suffix.subarray(0, Math.max(0, availableBytes - limit))]);
  }

  write(entry, knownSecrets = []) {
    return this.safe(() => {
      const source = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : {};
      const now = this.timestamp();
      const date = now.slice(0, 10);
      const event = sanitize(source, knownSecrets);
      const record = {
        timestamp: now,
        requestId: typeof event.requestId === 'string' ? event.requestId : null,
        module: typeof event.module === 'string' ? event.module : 'main',
        level: typeof event.level === 'string' ? event.level : 'info',
        event: typeof event.event === 'string' ? event.event : 'diagnostic',
        durationMs: Number.isFinite(event.durationMs) ? Math.max(0, event.durationMs) : null,
        ...event,
      };
      const file = path.join(this.directory, `session-${date}.jsonl`);
      let line = Buffer.from(JSON.stringify(record) + '\n', 'utf8');
      const available = this.makeRoom(line.length, file);
      if (line.length > available) {
        const limitedRecord = { ...record, truncated: true };
        const fixed = Buffer.byteLength(JSON.stringify(limitedRecord) + '\n', 'utf8');
        const rawBudget = Math.max(0, available - fixed);
        for (const key of ['rawResponse', 'response', 'requestBody', 'body', 'error']) {
          if (typeof limitedRecord[key] === 'string' && Buffer.byteLength(limitedRecord[key], 'utf8') > rawBudget) {
            limitedRecord[key] = this.fitContent(limitedRecord[key], rawBudget).toString('utf8');
            break;
          }
        }
        line = Buffer.from(JSON.stringify(limitedRecord) + '\n', 'utf8');
        if (line.length > available) line = this.fitContent(line.toString('utf8'), available);
      }
      if (!line.length) return null;
      fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      fs.appendFileSync(file, line, { mode: 0o600 });
      return file;
    });
  }

  dump(name, contents, knownSecrets = []) {
    return this.safe(() => {
      if (!DUMP_NAMES.has(name)) return false;
      if (this.makeRoom(0, path.join(this.directory, name)) === 0) return false;
      const target = path.join(this.directory, name);
      let text = typeof contents === 'string' ? contents : JSON.stringify(sanitize(contents, knownSecrets), null, 2);
      text = redactText(text, knownSecrets);
      const safeText = this.fitContent(text, this.maxBytes);
      const available = this.makeRoom(safeText.length, target);
      const content = safeText.length > available ? this.fitContent(safeText.toString('utf8'), available) : safeText;
      if (!content.length) return false;
      const temp = `${target}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      try {
        fs.writeFileSync(temp, content, { mode: 0o600, flag: 'wx' });
        fs.renameSync(temp, target);
      } finally {
        this.safe(() => { if (fs.existsSync(temp)) fs.unlinkSync(temp); });
      }
      return true;
    }, false);
  }

  writeErrorExchange(exchange, knownSecrets = []) {
    return this.dump('last-error-exchange.json', exchange, knownSecrets);
  }

  clear() {
    return this.safe(() => {
      fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      for (const entry of fs.readdirSync(this.directory, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        fs.unlinkSync(path.join(this.directory, entry.name));
      }
      return true;
    }, false);
  }
}

function createDebugLogger(options) {
  return new DebugLogger(options);
}

module.exports = { DEFAULT_MAX_BYTES, DebugLogger, createDebugLogger, defaultAppDataPath, redactText, sanitize };
