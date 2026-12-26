'use strict';

// Dynamic pattern registry for AGAVA. Only inert JSON data (strings, numbers,
// booleans, arrays, objects) is accepted. No functions, eval, or arbitrary code
// are ever executed from remote or cached pattern files.

const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const { CONFIG_DIR, atomicWrite } = require('./config.cjs');

const SUPPORTED_SCHEMA_VERSION = 1;
const DEFAULT_PATTERNS_URL = 'https://raw.githubusercontent.com/xroneyaa/AGAVA/main/patterns.json';
const MAX_PATTERNS_BYTES = 256 * 1024;
const MAX_DEPTH = 12;
const MAX_STRING_LENGTH = 20000;
const MAX_ARRAY_ITEMS = 200;
const MAX_OBJECT_KEYS = 100;
const MAX_REGEX_LENGTH = 2000;
const MAX_ANCHORS = 100;
const MAX_DOM_PATTERNS = 100;
const MAX_CANDIDATE_SIGNALS = 100;
const FETCH_TIMEOUT_MS = 8000;

class PatternsValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PatternsValidationError';
  }
}

function fail(message) {
  throw new PatternsValidationError(message);
}

function assertPlainObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label} must be an object.`);
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) fail(`${label} must be a plain object.`);
  const keys = Object.keys(value);
  if (keys.length > MAX_OBJECT_KEYS) fail(`${label} has too many keys.`);
  return value;
}

function assertInert(value, label, depth = 0) {
  if (depth > MAX_DEPTH) fail(`${label} exceeds maximum nesting depth.`);
  if (value === null) return value;
  const kind = typeof value;
  if (kind === 'string') {
    if (value.length > MAX_STRING_LENGTH) fail(`${label} is too long.`);
    if (value.includes('\0')) fail(`${label} contains a NUL byte.`);
    return value;
  }
  if (kind === 'number') {
    if (!Number.isFinite(value)) fail(`${label} must be a finite number.`);
    return value;
  }
  if (kind === 'boolean') return value;
  if (kind === 'undefined') fail(`${label} must not be undefined.`);
  if (Array.isArray(value)) {
    if (value.length > MAX_ARRAY_ITEMS) fail(`${label} has too many items.`);
    value.forEach((item, index) => assertInert(item, `${label}[${index}]`, depth + 1));
    return value;
  }
  if (kind === 'object') {
    assertPlainObject(value, label);
    for (const [key, item] of Object.entries(value)) {
      if (!/^[A-Za-z0-9_.-]{1,80}$/.test(key)) fail(`${label} contains an invalid key.`);
      if (item === undefined) fail(`${label}.${key} must not be undefined.`);
      assertInert(item, `${label}.${key}`, depth + 1);
    }
    return value;
  }
  fail(`${label} contains an unsupported value type.`);
}

function validateRegex(pattern, flags, label) {
  if (typeof pattern !== 'string' || !pattern || pattern.length > MAX_REGEX_LENGTH) fail(`${label} must be a non-empty regex string.`);
  const safeFlags = flags === undefined ? '' : flags;
  if (typeof safeFlags !== 'string' || !/^[gimsuy]*$/.test(safeFlags) || new Set(safeFlags).size !== safeFlags.length) {
    fail(`${label} has invalid regex flags.`);
  }
  try {
    const compiled = new RegExp(pattern, safeFlags);
    compiled.exec('');
  } catch (error) {
    fail(`${label} is not a valid regular expression: ${error.message}`);
  }
  return { pattern, flags: safeFlags };
}

function validateStringArray(value, label, { maxItems = 50, maxLength = 500 } = {}) {
  if (!Array.isArray(value) || value.length > maxItems) fail(`${label} must be an array of up to ${maxItems} strings.`);
  for (const [index, item] of value.entries()) {
    if (typeof item !== 'string' || !item || item.length > maxLength) fail(`${label}[${index}] must be a non-empty string.`);
  }
  return value.slice();
}

function validateAnchorList(value, label) {
  if (!Array.isArray(value) || value.length > MAX_ANCHORS) fail(`${label} must be an array of up to ${MAX_ANCHORS} anchors.`);
  const seen = new Set();
  return value.map((raw, index) => {
    const item = assertPlainObject(raw, `${label}[${index}]`);
    const id = typeof item.id === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(item.id) ? item.id : fail(`${label}[${index}].id is invalid.`);
    if (seen.has(id)) fail(`${label} has duplicate id "${id}".`);
    seen.add(id);
    const file = typeof item.file === 'string' && item.file && item.file.length <= 300 && !item.file.includes('..') && !item.file.startsWith('/') && !item.file.includes('\\')
      ? item.file : fail(`${label}[${index}].file is invalid.`);
    const type = item.type === 'literal' || item.type === 'regex' ? item.type : fail(`${label}[${index}].type must be literal or regex.`);
    const text = typeof item.value === 'string' && item.value && item.value.length <= MAX_REGEX_LENGTH
      ? item.value : fail(`${label}[${index}].value must be a non-empty string.`);
    const expect = item.expect === undefined ? 1 : item.expect;
    if (!Number.isSafeInteger(expect) || expect < 0 || expect > 10000) fail(`${label}[${index}].expect must be a non-negative integer.`);
    const result = { id, file, type, value: text, expect };
    if (type === 'regex') {
      const checked = validateRegex(text, item.flags, `${label}[${index}]`);
      result.flags = checked.flags;
    } else if (item.flags !== undefined) {
      fail(`${label}[${index}].flags is only valid for regex anchors.`);
    }
    return result;
  });
}

function validateDomPatterns(value, label) {
  if (!Array.isArray(value) || value.length > MAX_DOM_PATTERNS) fail(`${label} must be an array of up to ${MAX_DOM_PATTERNS} patterns.`);
  const seen = new Set();
  return value.map((raw, index) => {
    const item = assertPlainObject(raw, `${label}[${index}]`);
    const id = typeof item.id === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(item.id) ? item.id : fail(`${label}[${index}].id is invalid.`);
    if (seen.has(id)) fail(`${label} has duplicate id "${id}".`);
    seen.add(id);
    const checked = validateRegex(item.regex, item.flags, `${label}[${index}].regex`);
    const expect = item.expect === undefined ? 1 : item.expect;
    if (!Number.isSafeInteger(expect) || expect < 0 || expect > 10000) fail(`${label}[${index}].expect must be a non-negative integer.`);
    return { id, regex: checked.pattern, flags: checked.flags, expect };
  });
}

function validateCandidateSignals(value, label) {
  if (!Array.isArray(value) || value.length > MAX_CANDIDATE_SIGNALS) fail(`${label} must be an array of up to ${MAX_CANDIDATE_SIGNALS} signals.`);
  return value.map((raw, index) => {
    const item = assertPlainObject(raw, `${label}[${index}]`);
    const id = typeof item.id === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(item.id) ? item.id : fail(`${label}[${index}].id is invalid.`);
    const checked = validateRegex(item.regex, item.flags, `${label}[${index}].regex`);
    const files = item.files === undefined ? ['appAsar', 'hub'] : validateStringArray(item.files, `${label}[${index}].files`, { maxItems: 10, maxLength: 40 });
    for (const source of files) if (!['appAsar', 'hub'].includes(source)) fail(`${label}[${index}].files contains unknown source "${source}".`);
    return { id, regex: checked.pattern, flags: checked.flags, files };
  });
}

function validatePatternsDocument(input) {
  if (typeof input === 'string') {
    try { input = JSON.parse(input.replace(/^\uFEFF/, '')); }
    catch (error) { fail(`Patterns JSON is invalid: ${error.message}`); }
  }
  const doc = assertPlainObject(input, 'patterns');
  assertInert(doc, 'patterns');
  if (doc.schemaVersion !== SUPPORTED_SCHEMA_VERSION) {
    fail(`Unsupported patterns schemaVersion (expected ${SUPPORTED_SCHEMA_VERSION}).`);
  }
  if (typeof doc.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(doc.version)) {
    fail('patterns.version must be a semantic version string.');
  }
  if (typeof doc.updatedAt !== 'string' || Number.isNaN(Date.parse(doc.updatedAt))) {
    fail('patterns.updatedAt must be an ISO timestamp.');
  }
  if (doc.sourceUrl !== undefined) {
    let source;
    try { source = new URL(doc.sourceUrl); } catch { fail('patterns.sourceUrl must be a valid HTTPS URL.'); }
    if (source.protocol !== 'https:') fail('patterns.sourceUrl must use HTTPS.');
  }
  const antigravity = assertPlainObject(doc.antigravity, 'patterns.antigravity');
  const supportedVersions = validateStringArray(antigravity.supportedVersions, 'patterns.antigravity.supportedVersions', { maxItems: 50, maxLength: 40 });
  if (supportedVersions.some(version => !/^\d+\.\d+\.\d+$/.test(version))) fail('patterns.antigravity.supportedVersions must contain semantic versions.');
  const manifestName = typeof antigravity.manifestName === 'string' && antigravity.manifestName.length <= 80 && antigravity.manifestName
    ? antigravity.manifestName : fail('patterns.antigravity.manifestName is required.');
  const appAsar = assertPlainObject(doc.appAsar, 'patterns.appAsar');
  const packageJson = typeof appAsar.packageJson === 'string' && appAsar.packageJson.length <= 120 && !appAsar.packageJson.includes('..')
    ? appAsar.packageJson : fail('patterns.appAsar.packageJson is required.');
  const anchors = validateAnchorList(appAsar.anchors, 'patterns.appAsar.anchors');

  const endpoints = assertPlainObject(doc.endpoints, 'patterns.endpoints');
  const cloudOrigin = validateHttpsUrl(endpoints.cloudOrigin, 'patterns.endpoints.cloudOrigin');
  const genaiOrigin = validateHttpsUrl(endpoints.genaiOrigin, 'patterns.endpoints.genaiOrigin');
  const bridgePrefix = validatePrefix(endpoints.bridgePrefix, 'patterns.endpoints.bridgePrefix');
  const uiTriggerPrefix = validatePrefix(endpoints.uiTriggerPrefix, 'patterns.endpoints.uiTriggerPrefix');
  const hubLoopback = validateRegex(endpoints.hubLoopback, undefined, 'patterns.endpoints.hubLoopback');
  const hubPatterns = validateStringArray(endpoints.hubPatterns, 'patterns.endpoints.hubPatterns', { maxItems: 30, maxLength: 300 });
  for (const [index, item] of hubPatterns.entries()) validateRegex(item, undefined, `patterns.endpoints.hubPatterns[${index}]`);

  const ui = assertPlainObject(doc.ui, 'patterns.ui');
  const sidebar = assertPlainObject(ui.sidebar, 'patterns.ui.sidebar');
  const rootSelector = typeof sidebar.rootSelector === 'string' && sidebar.rootSelector && sidebar.rootSelector.length <= 300
    ? sidebar.rootSelector : fail('patterns.ui.sidebar.rootSelector is required.');
  const rootClassHint = typeof sidebar.rootClassHint === 'string' && sidebar.rootClassHint.length <= 100 ? sidebar.rootClassHint : fail('patterns.ui.sidebar.rootClassHint is required.');
  const scrollSelector = typeof sidebar.scrollSelector === 'string' && sidebar.scrollSelector.length <= 300 ? sidebar.scrollSelector : fail('patterns.ui.sidebar.scrollSelector is required.');
  const footerClassHint = typeof sidebar.footerClassHint === 'string' && sidebar.footerClassHint.length <= 160 ? sidebar.footerClassHint : fail('patterns.ui.sidebar.footerClassHint is required.');
  const settingsTestIds = validateStringArray(sidebar.settingsTestIds, 'patterns.ui.sidebar.settingsTestIds', { maxItems: 20, maxLength: 80 });
  if (!settingsTestIds.length) fail('patterns.ui.sidebar.settingsTestIds must not be empty.');
  for (const testId of settingsTestIds) if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(testId)) fail('patterns.ui.sidebar.settingsTestIds contains an invalid test id.');
  const settingsLabels = validateStringArray(sidebar.settingsLabels, 'patterns.ui.sidebar.settingsLabels', { maxItems: 50, maxLength: 80 });
  if (!settingsLabels.length) fail('patterns.ui.sidebar.settingsLabels must not be empty.');
  const settingsI18nKey = typeof sidebar.settingsI18nKey === 'string' && /^\d{1,30}$/.test(sidebar.settingsI18nKey)
    ? sidebar.settingsI18nKey : fail('patterns.ui.sidebar.settingsI18nKey must be a numeric key.');
  const settingsSelector = typeof sidebar.settingsSelector === 'string' && sidebar.settingsSelector.length <= 300
    ? sidebar.settingsSelector : fail('patterns.ui.sidebar.settingsSelector is required.');
  const wslRowClassHint = sidebar.wslRowClassHint === undefined ? '' : (typeof sidebar.wslRowClassHint === 'string' && sidebar.wslRowClassHint.length <= 160
    ? sidebar.wslRowClassHint : fail('patterns.ui.sidebar.wslRowClassHint is invalid.'));
  const buttonTestId = typeof sidebar.buttonTestId === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(sidebar.buttonTestId)
    ? sidebar.buttonTestId : fail('patterns.ui.sidebar.buttonTestId is invalid.');
  const fallbackHeightPx = sidebar.fallbackHeightPx === undefined ? 32 : sidebar.fallbackHeightPx;
  if (!Number.isFinite(fallbackHeightPx) || fallbackHeightPx < 20 || fallbackHeightPx > 64) fail('patterns.ui.sidebar.fallbackHeightPx must be between 20 and 64.');
  const fallbackMarginPx = sidebar.fallbackMarginPx === undefined ? 8 : sidebar.fallbackMarginPx;
  if (!Number.isFinite(fallbackMarginPx) || fallbackMarginPx < 0 || fallbackMarginPx > 32) fail('patterns.ui.sidebar.fallbackMarginPx must be between 0 and 32.');
  const domPatterns = validateDomPatterns(ui.domPatterns, 'patterns.ui.domPatterns');
  const hubPatternsUi = ui.hubPatterns === undefined ? [] : validateDomPatterns(ui.hubPatterns, 'patterns.ui.hubPatterns');
  const candidateSignals = validateCandidateSignals(ui.candidateSignals, 'patterns.ui.candidateSignals');

  return {
    schemaVersion: SUPPORTED_SCHEMA_VERSION,
    version: doc.version,
    updatedAt: doc.updatedAt,
    ...(doc.sourceUrl ? { sourceUrl: doc.sourceUrl } : {}),
    antigravity: { supportedVersions, manifestName },
    appAsar: { packageJson, anchors },
    endpoints: {
      cloudOrigin, genaiOrigin, bridgePrefix, uiTriggerPrefix,
      hubLoopback: hubLoopback.pattern, hubPatterns,
    },
    ui: {
      sidebar: {
        rootSelector, rootClassHint, scrollSelector, footerClassHint, settingsTestIds, settingsLabels,
        settingsI18nKey, settingsSelector, wslRowClassHint, buttonTestId, fallbackHeightPx, fallbackMarginPx,
      },
      domPatterns,
      ...(hubPatternsUi.length ? { hubPatterns: hubPatternsUi } : {}),
      candidateSignals,
    },
  };
}

function validateHttpsUrl(value, label) {
  if (typeof value !== 'string' || value.length > 300) fail(`${label} must be an HTTPS URL.`);
  let url;
  try { url = new URL(value); } catch { fail(`${label} must be a valid HTTPS URL.`); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) fail(`${label} must be a clean HTTPS URL.`);
  return value.replace(/\/$/, '');
}

function validatePrefix(value, label) {
  if (typeof value !== 'string' || !/^\/[A-Za-z0-9_./-]{1,80}$/.test(value)) fail(`${label} must be an absolute path prefix.`);
  return value;
}

function embeddedPatternsFile() {
  return path.join(__dirname, 'patterns.json');
}

function loadEmbeddedPatterns() {
  const raw = fs.readFileSync(embeddedPatternsFile(), 'utf8');
  return validatePatternsDocument(raw);
}

function patternsCacheFile(directory = CONFIG_DIR) {
  return path.join(directory, 'patterns-cache.json');
}

function readCachedPatterns(directory = CONFIG_DIR) {
  const file = patternsCacheFile(directory);
  if (!fs.existsSync(file)) return null;
  try {
    const raw = fs.readFileSync(file, 'utf8');
    if (raw.length > MAX_PATTERNS_BYTES) return null;
    const envelope = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return null;
    if (!envelope.document || typeof envelope.document !== 'object') return null;
    const document = validatePatternsDocument(envelope.document);
    const fetchedAt = typeof envelope.fetchedAt === 'string' && !Number.isNaN(Date.parse(envelope.fetchedAt))
      ? envelope.fetchedAt : document.updatedAt;
    return { document, fetchedAt, url: typeof envelope.url === 'string' ? envelope.url : '' };
  } catch {
    return null;
  }
}

function writeCachedPatterns(document, { directory = CONFIG_DIR, url = '', fetchedAt = new Date().toISOString() } = {}) {
  const validated = validatePatternsDocument(document);
  const file = patternsCacheFile(directory);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  atomicWrite(file, JSON.stringify({ schemaVersion: 1, fetchedAt, url, document: validated }, null, 2) + '\n');
  return { document: validated, fetchedAt, url };
}

function clearCachedPatterns(directory = CONFIG_DIR) {
  const file = patternsCacheFile(directory);
  try {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

function httpsGetText(url, { timeoutMs = FETCH_TIMEOUT_MS, maxBytes = MAX_PATTERNS_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(url); } catch { reject(new Error('Invalid patterns URL.')); return; }
    if (parsed.protocol !== 'https:') { reject(new Error('Patterns updates require HTTPS.')); return; }
    if (parsed.hostname !== 'raw.githubusercontent.com' && parsed.hostname !== 'github.com') {
      reject(new Error('Patterns updates are allowed only from GitHub.'));
      return;
    }
    const request = https.get(parsed, {
      headers: { 'User-Agent': `AGAVA/${require('./meta.cjs').RUNTIME_VERSION}`, Accept: 'application/json' },
      timeout: timeoutMs,
    }, response => {
      const status = response.statusCode || 0;
      if (status >= 300 && status < 400 && response.headers.location) {
        response.resume();
        let next;
        try { next = new URL(response.headers.location, parsed); } catch { reject(new Error('Invalid redirect URL.')); return; }
        if (next.protocol !== 'https:' || (next.hostname !== 'raw.githubusercontent.com' && next.hostname !== 'github.com')) {
          reject(new Error('Patterns redirect target is not allowed.'));
          return;
        }
        httpsGetText(next.toString(), { timeoutMs, maxBytes }).then(resolve, reject);
        return;
      }
      if (status !== 200) {
        response.resume();
        reject(new Error(`Patterns update failed with HTTP ${status}.`));
        return;
      }
      const chunks = [];
      let total = 0;
      response.on('data', chunk => {
        total += chunk.length;
        if (total > maxBytes) {
          request.destroy(new Error('Patterns response exceeds the size limit.'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      response.on('error', reject);
    });
    request.on('timeout', () => request.destroy(new Error('Patterns request timed out.')));
    request.on('error', reject);
  });
}

async function fetchPatternsFromGitHub(url = DEFAULT_PATTERNS_URL, options = {}) {
  const target = typeof url === 'string' && url ? url : DEFAULT_PATTERNS_URL;
  const text = await httpsGetText(target, { timeoutMs: Number.isFinite(options.timeoutMs) ? options.timeoutMs : FETCH_TIMEOUT_MS });
  return validatePatternsDocument(text);
}

function createPatternsStore({ directory = CONFIG_DIR, fetchImpl = fetchPatternsFromGitHub, url = DEFAULT_PATTERNS_URL, logger = null } = {}) {
  let lastUpdate = { ok: null, at: null, source: null, error: null };
  const log = (event, data = {}) => {
    try { if (logger && typeof logger.info === 'function') logger.info(event, { module: 'patterns', ...data }); } catch { /* logging must not break patterns */ }
  };
  function resolve() {
    const embedded = loadEmbeddedPatterns();
    const cached = readCachedPatterns(directory);
    if (cached) {
      return {
        patterns: cached.document,
        source: 'cache',
        schemaVersion: cached.document.schemaVersion,
        version: cached.document.version,
        updatedAt: cached.document.updatedAt,
        fetchedAt: cached.fetchedAt,
        lastUpdate: { ...lastUpdate },
      };
    }
    return {
      patterns: embedded,
      source: 'embedded',
      schemaVersion: embedded.schemaVersion,
      version: embedded.version,
      updatedAt: embedded.updatedAt,
      fetchedAt: null,
      lastUpdate: { ...lastUpdate },
    };
  }
  async function update() {
    const startedAt = new Date().toISOString();
    try {
      const document = await fetchImpl(url, {});
      const saved = writeCachedPatterns(document, { directory, url, fetchedAt: startedAt });
      lastUpdate = { ok: true, at: startedAt, source: 'github', error: null };
      log('patterns_updated', { version: document.version, schemaVersion: document.schemaVersion });
      return { ok: true, source: 'github', patterns: saved.document, schemaVersion: saved.document.schemaVersion,
        version: saved.document.version, updatedAt: saved.document.updatedAt, fetchedAt: saved.fetchedAt, error: null };
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      lastUpdate = { ok: false, at: startedAt, source: 'github', error: message };
      log('patterns_update_failed', { error: message });
      const fallback = resolve();
      return { ok: false, source: fallback.source, patterns: fallback.patterns, schemaVersion: fallback.schemaVersion,
        version: fallback.version, updatedAt: fallback.updatedAt, fetchedAt: fallback.fetchedAt, error: message };
    }
  }
  function reset() {
    const removed = clearCachedPatterns(directory);
    lastUpdate = { ok: true, at: new Date().toISOString(), source: 'embedded', error: null };
    log('patterns_reset', { cacheRemoved: removed });
    return resolve();
  }
  function status() {
    const current = resolve();
    return {
      source: current.source,
      schemaVersion: current.schemaVersion,
      version: current.version,
      updatedAt: current.updatedAt,
      fetchedAt: current.fetchedAt,
      url,
      cacheFile: patternsCacheFile(directory),
      lastUpdate: { ...lastUpdate },
    };
  }
  return { resolve, update, reset, status };
}

function normalizePatternSource(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { mode: 'embedded', filePath: '' };
  }
  const mode = ['embedded', 'latest-dump', 'file'].includes(input.mode) ? input.mode : 'embedded';
  const rawPath = typeof input.filePath === 'string' ? input.filePath.trim() : '';
  const filePath = rawPath && rawPath.length <= 4096 && !/[\x00-\x1f]/.test(rawPath) ? rawPath : '';
  return { mode, filePath };
}

function validatePatternsFile(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) fail('Select a patterns JSON file path.');
  if (filePath.length > 4096 || /[\x00-\x1f]/.test(filePath)) fail('Invalid patterns file path.');
  const resolved = path.resolve(filePath.trim());
  let stat;
  try { stat = fs.statSync(resolved); }
  catch (error) {
    if (error && error.code === 'ENOENT') fail(`Patterns file not found: ${resolved}`);
    fail(`Cannot read patterns file: ${error && error.message ? error.message : String(error)}`);
  }
  if (!stat.isFile()) fail(`Patterns path is not a file: ${resolved}`);
  if (stat.size > MAX_PATTERNS_BYTES) fail(`Patterns file exceeds the ${MAX_PATTERNS_BYTES} byte limit.`);
  let raw;
  try { raw = fs.readFileSync(resolved, 'utf8'); }
  catch (error) { fail(`Cannot read patterns file: ${error && error.message ? error.message : String(error)}`); }
  const document = validatePatternsDocument(raw);
  const sha256 = require('node:crypto').createHash('sha256').update(raw, 'utf8').digest('hex');
  return {
    filePath: resolved,
    fileName: path.basename(resolved),
    document,
    sha256,
    updatedAt: document.updatedAt,
    mtimeMs: stat.mtimeMs,
  };
}

function findLatestDumpPatterns(directory) {
  if (!directory || typeof directory !== 'string') return null;
  let entries;
  try { entries = fs.readdirSync(directory, { withFileTypes: true }); }
  catch { return null; }
  const candidates = [];
  for (const dirent of entries) {
    if (!dirent.isFile() || dirent.isSymbolicLink() || !/\.json$/i.test(dirent.name)) continue;
    if (/^patterns-report-/i.test(dirent.name)) continue;
    const full = path.join(directory, dirent.name);
    try {
      const checked = validatePatternsFile(full);
      candidates.push(checked);
    } catch {
      // Skip invalid or unrelated JSON files in dumps/.
    }
  }
  candidates.sort((a, b) => {
    const dt = (Number.isFinite(b.mtimeMs) ? b.mtimeMs : 0) - (Number.isFinite(a.mtimeMs) ? a.mtimeMs : 0);
    if (dt !== 0) return dt;
    return b.fileName.localeCompare(a.fileName);
  });
  return candidates[0] || null;
}

function resolvePatternSource(selection, { dumpsDirectory = null, patternsStore = null } = {}) {
  const normalized = normalizePatternSource(selection);
  const latestDump = findLatestDumpPatterns(dumpsDirectory);
  const latestDumpFile = latestDump
    ? { filePath: latestDump.filePath, fileName: latestDump.fileName, version: latestDump.document.version,
        schemaVersion: latestDump.document.schemaVersion, updatedAt: latestDump.updatedAt, mtimeMs: latestDump.mtimeMs }
    : null;
  if (normalized.mode === 'latest-dump') {
    if (!latestDump) {
      return {
        mode: 'latest-dump', source: 'latest-dump', ok: false,
        error: 'No valid pattern dump found in dumps/.',
        filePath: '', fileName: '', document: null, sha256: null,
        schemaVersion: null, version: null, updatedAt: null, fetchedAt: null,
        latestDumpFile: null,
      };
    }
    return {
      mode: 'latest-dump', source: 'latest-dump', ok: true, error: null,
      filePath: latestDump.filePath, fileName: latestDump.fileName,
      document: latestDump.document, sha256: latestDump.sha256,
      schemaVersion: latestDump.document.schemaVersion,
      version: latestDump.document.version,
      updatedAt: latestDump.updatedAt, fetchedAt: null,
      latestDumpFile,
    };
  }
  if (normalized.mode === 'file') {
    if (!normalized.filePath) {
      return {
        mode: 'file', source: 'file', ok: false,
        error: 'Select a patterns JSON file path.',
        filePath: '', fileName: '', document: null, sha256: null,
        schemaVersion: null, version: null, updatedAt: null, fetchedAt: null,
        latestDumpFile,
      };
    }
    try {
      const checked = validatePatternsFile(normalized.filePath);
      return {
        mode: 'file', source: 'file', ok: true, error: null,
        filePath: checked.filePath, fileName: checked.fileName,
        document: checked.document, sha256: checked.sha256,
        schemaVersion: checked.document.schemaVersion,
        version: checked.document.version,
        updatedAt: checked.updatedAt, fetchedAt: null,
        latestDumpFile,
      };
    } catch (error) {
      return {
        mode: 'file', source: 'file', ok: false,
        error: error && error.message ? error.message : String(error),
        filePath: path.resolve(normalized.filePath), fileName: path.basename(normalized.filePath),
        document: null, sha256: null,
        schemaVersion: null, version: null, updatedAt: null, fetchedAt: null,
        latestDumpFile,
      };
    }
  }
  const active = patternsStore ? patternsStore.resolve() : (() => {
    const embedded = loadEmbeddedPatterns();
    return { patterns: embedded, source: 'embedded', schemaVersion: embedded.schemaVersion, version: embedded.version, updatedAt: embedded.updatedAt, fetchedAt: null };
  })();
  return {
    mode: 'embedded', source: active.source, ok: true, error: null,
    filePath: '', fileName: '', document: active.patterns, sha256: null,
    schemaVersion: active.schemaVersion, version: active.version,
    updatedAt: active.updatedAt, fetchedAt: active.fetchedAt || null,
    latestDumpFile,
  };
}

module.exports = {
  SUPPORTED_SCHEMA_VERSION,
  DEFAULT_PATTERNS_URL,
  MAX_PATTERNS_BYTES,
  PatternsValidationError,
  validatePatternsDocument,
  normalizePatternSource,
  validatePatternsFile,
  findLatestDumpPatterns,
  resolvePatternSource,
  loadEmbeddedPatterns,
  patternsCacheFile,
  readCachedPatterns,
  writeCachedPatterns,
  clearCachedPatterns,
  httpsGetText,
  fetchPatternsFromGitHub,
  createPatternsStore,
  embeddedPatternsFile,
};
