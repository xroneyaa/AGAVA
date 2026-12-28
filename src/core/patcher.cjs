'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const archiveFs = require('./archive-fs.cjs');
const { parseArchive, readEntry, rewriteArchive } = require('./asar.cjs');
const { CONFIG_DIR, BACKUPS_DIR } = require('./config.cjs');
const dataDirs = require('./data-dir.cjs');
const { SUPPORTED_ANTIGRAVITY_VERSIONS } = require('./constants.cjs');
const { isAntigravityRunningForDir, isAsarUnlocked, clearReadOnlyAttribute, findLockingProcesses } = require('./antigravity-control.cjs');
const patternsModule = require('./patterns.cjs');
const SUPPORTED_VERSIONS = SUPPORTED_ANTIGRAVITY_VERSIONS;
const VERIFIED_VERSIONS = SUPPORTED_VERSIONS;
const LEGACY_VERSIONS = ['0.1.0', '0.1.3', '0.1.4', '0.1.5', '0.1.6', '0.1.7', '0.1.8', '0.2.0', '0.2.2', '0.2.3', '1.0.0', '1.1.0', '1.1.1', '1.2.0', '1.2.1', '2.0.0', '2.0.1', '2.0.2', '2.0.3', '2.1.0', '2.1.1', '2.1.2', '2.1.3', '2.2.0', '3.0.0', '3.1.0', '3.1.1'];
const { RUNTIME_VERSION } = require('./meta.cjs');
const MARKER = `/* antigravity-openai-bridge:${RUNTIME_VERSION} */`;
const runtimeVersion = source => /\/\* antigravity-openai-bridge:(\d+\.\d+\.\d+) \*\//.exec(source)?.[1] ?? null;
const isValidSemver = value => typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value);
const START_ANCHOR = 'async function startLanguageServer(port, csrf, options = {}) {';
const ENV_ANCHOR = 'const env = { ...process.env, ...loginShellEnv };';
const CLOUD_ENDPOINT_ANCHOR = "exports.LS_CLOUD_CODE_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com'";
const API_SERVER_ANCHOR = "exports.LS_API_SERVER_URL = 'https://generativelanguage.googleapis.com'";

function findAnchorMatch(text, anchor) {
  if (!anchor) return { ok: false, count: 0, match: '' };
  if (anchor.type === 'regex') {
    const flags = (anchor.flags || '').includes('g') ? anchor.flags : `${anchor.flags || ''}g`;
    const regex = new RegExp(anchor.value, flags);
    let count = 0;
    let first = '';
    let match;
    while ((match = regex.exec(text)) !== null) {
      if (count === 0) first = match[0];
      count++;
      if (match[0].length === 0) regex.lastIndex++;
      if (count > 1000) break;
    }
    return { ok: count === (anchor.expect ?? 1), count, match: first };
  }
  const parts = text.split(anchor.value);
  const count = parts.length - 1;
  return { ok: count === (anchor.expect ?? 1), count, match: count > 0 ? anchor.value : '' };
}

function resolvePatchAnchors(patternsDoc) {
  if (!patternsDoc) {
    return {
      manifestName: 'antigravity',
      supportedVersions: SUPPORTED_VERSIONS,
      startAnchor: { id: 'start-language-server', file: 'dist/languageServer.js', type: 'literal', value: START_ANCHOR, expect: 1 },
      envAnchor: { id: 'login-shell-env', file: 'dist/languageServer.js', type: 'literal', value: ENV_ANCHOR, expect: 1 },
      cloudEndpointAnchor: { id: 'ls-cloud-code-endpoint', file: 'dist/lsDefaults.js', type: 'literal', value: CLOUD_ENDPOINT_ANCHOR, expect: 1 },
      apiServerAnchor: { id: 'ls-api-server-url', file: 'dist/lsDefaults.js', type: 'literal', value: API_SERVER_ANCHOR, expect: 1 },
    };
  }
  const validated = patternsModule.validatePatternsDocument(patternsDoc);
  const byId = new Map(validated.appAsar.anchors.map(anchor => [anchor.id, anchor]));
  return {
    manifestName: validated.antigravity.manifestName || 'antigravity',
    supportedVersions: validated.antigravity.supportedVersions.length ? validated.antigravity.supportedVersions : SUPPORTED_VERSIONS,
    startAnchor: byId.get('start-language-server') || { id: 'start-language-server', file: 'dist/languageServer.js', type: 'literal', value: START_ANCHOR, expect: 1 },
    envAnchor: byId.get('login-shell-env') || { id: 'login-shell-env', file: 'dist/languageServer.js', type: 'literal', value: ENV_ANCHOR, expect: 1 },
    cloudEndpointAnchor: byId.get('ls-cloud-code-endpoint') || { id: 'ls-cloud-code-endpoint', file: 'dist/lsDefaults.js', type: 'literal', value: CLOUD_ENDPOINT_ANCHOR, expect: 1 },
    apiServerAnchor: byId.get('ls-api-server-url') || { id: 'ls-api-server-url', file: 'dist/lsDefaults.js', type: 'literal', value: API_SERVER_ANCHOR, expect: 1 },
  };
}
const RUNTIME_CORE_FILES = Object.freeze([
  'config.cjs', 'constants.cjs', 'meta.cjs', 'transfer.cjs', 'credentials.cjs',
  'protocol.cjs', 'anthropic-protocol.cjs', 'transport.cjs', 'system-proxy.cjs', 'net-proxy.cjs', 'turn-guard.cjs',
  'system-prompt.cjs', 'router.cjs', 'relay.cjs', 'relay-manager.cjs',
  'compat-errors.cjs', 'data-dir.cjs', 'logger.cjs', 'ui-theme.cjs', 'embedded.cjs', 'diagnostics.cjs',
  'orchestrator.cjs', 'hub-bundle-patcher.cjs', 'chat-stats.cjs',
  'gemini-web/browser.cjs', 'gemini-web/bridge.cjs', 'gemini-web/safety.cjs',
  'patches/model-menu-patch.cjs', 'patches/model-menu-runtime.js',
  'patches/context-usage-patch.cjs', 'patches/context-usage-runtime.js',
  'presets.cjs', 'smart-setup.cjs', 'login-doctor.cjs', 'oauth-url.cjs',
  'asar.cjs', 'archive-fs.cjs', 'patterns.cjs', 'pattern-dumper.cjs', 'patterns.json', 'launcher-theme.cjs',
  'ui/model-icons.cjs', 'native-models.cjs', 'antigravity-control.cjs',
]);
const RUNTIME_UI_FILES = Object.freeze([
  'index.html', 'style.css', 'renderer.js', 'i18n.js', 'ui-helpers.js', 'preload.cjs', 'custom-select.js',
  'route-visualizer.js', 'route-visualizer.css', 'model-icons.cjs',
  'assets/icon.png', 'assets/icon.ico', 'assets/icon-256.png', 'assets/icon-64.png', 'assets/icon-32.png',
]);
const BACKUP_PATTERN = /^openai-bridge-backup-([a-f0-9]{16})$/;
const LOCK_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const DEFAULT_TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_BACKUP_KEEP = 3;

const STATES = Object.freeze({
  CURRENT: 'current',
  UPGRADABLE: 'upgradable',
  REPLACED: 'replaced',
  NOT_INSTALLED: 'notInstalled',
  UNSUPPORTED: 'unsupported',
  UNREADABLE: 'unreadable',
});

const samePath = (left, right) => {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
};

function sleepSync(ms) {
  if (!(ms > 0)) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isLockError(error) {
  return Boolean(error && LOCK_CODES.has(error.code));
}

function lockRetryOptions(options) {
  const source = options && typeof options === 'object' ? options : {};
  return {
    attempts: Number.isSafeInteger(source.attempts) && source.attempts > 0 ? source.attempts : 6,
    baseDelayMs: Number.isFinite(source.baseDelayMs) && source.baseDelayMs >= 0 ? source.baseDelayMs : 25,
    maxDelayMs: Number.isFinite(source.maxDelayMs) && source.maxDelayMs >= 0 ? source.maxDelayMs : 400,
    sleep: typeof source.sleep === 'function' ? source.sleep : sleepSync,
    archivePath: typeof source.archivePath === 'string' ? source.archivePath : '',
    onRetry: typeof source.onRetry === 'function' ? source.onRetry : undefined,
  };
}

function retryLock(label, fn, options) {
  const retry = lockRetryOptions(options);
  let attempt = 0;
  for (;;) {
    try {
      return fn(attempt);
    } catch (error) {
      if (!isLockError(error)) throw error;
      if (attempt + 1 >= retry.attempts) {
        const lbl = String(label || '');
        const fileMatch = /([A-Za-z0-9._-]+\.(?:asar|json|bak|tmp|js|cjs))/.exec(lbl);
        const shortTarget = fileMatch ? fileMatch[1] : (path.basename(lbl) || 'file');
        let holderSuffix = '';
        if (/app\.asar$/i.test(lbl) && process.platform === 'win32') {
          try {
            const holders = retry.archivePath ? findLockingProcesses(path.resolve(retry.archivePath), {}) : [];
            if (Array.isArray(holders) && holders.length) {
              holderSuffix = ' Locked by: ' + holders.slice(0, 3).map(h => `${h.name || 'process'} (PID ${h.pid})`).join(', ') + '.';
            }
          } catch { /* Best effort holder lookup. */ }
        }
        const wrapped = new Error(
          `File ${shortTarget} is locked (${error.code}). Close Antigravity completely and try again.${holderSuffix}`,
        );
        wrapped.code = error.code;
        wrapped.cause = error;
        wrapped.lockFailure = true;
        throw wrapped;
      }
      const delay = Math.min(retry.maxDelayMs, retry.baseDelayMs * (2 ** attempt));
      if (retry.onRetry) retry.onRetry({ label, attempt: attempt + 1, code: error.code, delay });
      retry.sleep(delay);
      attempt++;
    }
  }
}

function readBridgeFile(file) {
  return fs.readFileSync(file);
}

function sha256(file, options) {
  return retryLock(`Reading ${path.basename(file)}`, () => {
    const data = archiveFs.readFileSync(file);
    return crypto.createHash('sha256').update(data).digest('hex');
  }, options);
}

function safeSha256(file, options) {
  try { return sha256(file, options); } catch { return null; }
}

function exists(file) {
  try { return archiveFs.existsSync(file); } catch { return false; }
}

function atomicWriteFile(file, data, retryOptions) {
  const dir = path.dirname(file);
  retryLock(`Creating directory ${dir}`, () => archiveFs.mkdirSync(dir, { recursive: true, mode: 0o700 }), retryOptions);
  const temp = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    retryLock(`Writing ${path.basename(file)}`, () => archiveFs.writeFileSync(temp, data, { mode: 0o600, flag: 'wx' }), retryOptions);
    retryLock(`Replacing ${path.basename(file)}`, () => archiveFs.renameSync(temp, file), retryOptions);
  } finally {
    if (exists(temp)) {
      try { retryLock(`Removing temporary file ${path.basename(temp)}`, () => archiveFs.unlinkSync(temp), retryOptions); }
      catch { /* Best effort; stale temp cleanup handles it later. */ }
    }
  }
}

function copyFileExclusive(source, destination, label, retryOptions) {
  retryLock(label, () => archiveFs.copyFileSync(source, destination, archiveFs.constants.COPYFILE_EXCL), retryOptions);
}

function renameReplace(source, destination, label, retryOptions) {
  const isAppAsar = /app\.asar$/i.test(String(destination || ''));
  const effectiveRetry = retryOptions
    ? { ...retryOptions, archivePath: retryOptions.archivePath || destination }
    : (isAppAsar ? { attempts: 24, baseDelayMs: 150, maxDelayMs: 600, archivePath: destination } : undefined);
  if (isAppAsar) clearReadOnlyAttribute(destination);
  retryLock(label, () => {
    if (isAppAsar) clearReadOnlyAttribute(destination);
    archiveFs.renameSync(source, destination);
  }, effectiveRetry);
}

// Synchronous bounded wait used right before replacing app.asar so a lingering
// handle released a moment after process exit cannot trigger EPERM.
function waitForAppAsarUnlockedSync(asarPath, maxWaitMs = 5000) {
  if (!asarPath || !exists(asarPath)) return true;
  const deadline = Date.now() + Math.max(0, maxWaitMs);
  clearReadOnlyAttribute(asarPath);
  while (!isAsarUnlocked(asarPath)) {
    if (Date.now() >= deadline) return false;
    sleepSync(150);
    clearReadOnlyAttribute(asarPath);
  }
  return true;
}

function unlinkTemp(file, retryOptions) {
  if (!exists(file)) return;
  try { retryLock(`Removing temporary file ${path.basename(file)}`, () => archiveFs.unlinkSync(file), retryOptions); }
  catch { /* A stale temporary file is collected by cleanupStaleTemps. */ }
}

function removeDirectory(directory, retryOptions) {
  retryLock(`Removing backup ${path.basename(directory)}`, () => archiveFs.rmSync(directory, { recursive: true, force: true }), retryOptions);
}

function discoverInstall() {
  const root = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const candidates = [path.join(root, 'Programs', 'Antigravity'), path.join(root, 'Programs', 'antigravity')];
  return candidates.find(p => exists(path.join(p, 'resources', 'app.asar'))) || '';
}

function layoutCompatibility(manifest, ls, defaults, patternsDoc = null) {
  const errors = [];
  const anchors = resolvePatchAnchors(patternsDoc);
  if (!manifest || manifest.name !== anchors.manifestName) {
    errors.push(`Archive package.json does not identify Antigravity App (found "${manifest?.name ?? 'unknown'}").`);
    return { ok: false, error: errors.join(' ') };
  }
  const startMatch = findAnchorMatch(ls, anchors.startAnchor);
  if (!startMatch.ok) {
    errors.push(`Patching anchor "${anchors.startAnchor.value}" was not found exactly once in dist/languageServer.js.`);
  }
  const envMatch = findAnchorMatch(ls, anchors.envAnchor);
  if (!envMatch.ok) {
    errors.push(`Patching anchor "${anchors.envAnchor.value}" was not found exactly once in dist/languageServer.js.`);
  }
  if (!findAnchorMatch(defaults, anchors.cloudEndpointAnchor).ok) {
    errors.push('LS_CLOUD_CODE_ENDPOINT declaration was not found in dist/lsDefaults.js.');
  }
  if (!findAnchorMatch(defaults, anchors.apiServerAnchor).ok) {
    errors.push('LS_API_SERVER_URL declaration was not found in dist/lsDefaults.js.');
  }
  return errors.length ? { ok: false, error: errors.join(' ') } : { ok: true, error: null, anchors, startMatch: startMatch.match, envMatch: envMatch.match };
}

function isCleanOriginalArchive(archivePath, version, { allowUntested = false } = {}) {
  let archive;
  try { archive = parseArchive(archivePath); }
  catch { return false; }
  try {
    const manifest = JSON.parse(readEntry(archive, 'package.json').toString('utf8'));
    const ls = readEntry(archive, 'dist/languageServer.js').toString('utf8');
    const defaults = readEntry(archive, 'dist/lsDefaults.js').toString('utf8');
    return manifest.name === 'antigravity' &&
      (version === undefined || manifest.version === version) &&
      (allowUntested || SUPPORTED_VERSIONS.includes(manifest.version)) &&
      !runtimeVersion(ls) &&
      layoutCompatibility(manifest, ls, defaults).ok;
  } catch {
    return false;
  }
}

function describeBackup(root, name, currentSha, directory = path.join(root, 'resources', name)) {
  const backup = path.join(directory, 'app.asar');
  const receiptPath = path.join(directory, 'receipt.json');
  const entry = {
    id: name,
    directory,
    backup,
    receiptPath,
    version: null,
    bridgeVersion: null,
    sourceSha256: null,
    installedSha256: null,
    previousInstalledSha256: null,
    preparedAt: null,
    valid: false,
    matchesInstalled: false,
    previousBackups: [],
    error: null,
    mtimeMs: 0,
  };
  try { entry.mtimeMs = archiveFs.statSync(directory).mtimeMs; } catch { entry.mtimeMs = 0; }
  let receipt = null;
  try {
    receipt = JSON.parse(archiveFs.readFileSync(receiptPath, 'utf8'));
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) throw new Error('Backup receipt is not an object.');
    entry.version = typeof receipt.version === 'string' ? receipt.version : null;
    entry.bridgeVersion = typeof receipt.bridgeVersion === 'string' ? receipt.bridgeVersion : null;
    entry.sourceSha256 = typeof receipt.sourceSha256 === 'string' ? receipt.sourceSha256 : null;
    entry.installedSha256 = typeof receipt.installedSha256 === 'string' ? receipt.installedSha256 : null;
    entry.previousInstalledSha256 = typeof receipt.previousInstalledSha256 === 'string' ? receipt.previousInstalledSha256 : null;
    entry.preparedAt = typeof receipt.preparedAt === 'string' ? receipt.preparedAt : null;
    if (!entry.sourceSha256 || !entry.installedSha256 || !entry.version) throw new Error('Backup receipt is incomplete.');
    if (typeof receipt.installDir !== 'string' || !samePath(receipt.installDir, root)) throw new Error('Backup belongs to a different installation.');
    if (!exists(backup)) throw new Error('Backup archive is missing.');
    const backupSha = sha256(backup);
    if (backupSha !== entry.sourceSha256) throw new Error('Backup archive checksum does not match its receipt.');
    if (name !== `openai-bridge-backup-${backupSha.slice(0, 16)}`) throw new Error('Backup folder name does not match its checksum.');
    if (!isCleanOriginalArchive(backup, entry.version, {
      allowUntested: receipt.allowUntestedVersion === true || receipt.untestedVersion === true,
    })) throw new Error('Backup is not a supported original archive.');
    entry.valid = true;
    entry.matchesInstalled = Boolean(currentSha && [entry.installedSha256, entry.previousInstalledSha256].includes(currentSha));
    try {
      entry.previousBackups = archiveFs.readdirSync(directory)
        .filter(item => /^previous-[a-f0-9]{16}\.asar$/.test(item))
        .map(item => ({ name: item, file: path.join(directory, item), sha256: safeSha256(path.join(directory, item)) }))
        .filter(item => item.sha256 !== null);
    } catch { entry.previousBackups = []; }
  } catch (error) {
    entry.error = error && error.message ? error.message : String(error);
  }
  return entry;
}

// Read-only receipt verification for a backup directory, including AGAVA's durable
// mirror. Use the same checksum, installation and clean-original checks as restore.
function verifyBackup(directory, installDir, currentSha = null) {
  if (typeof directory !== 'string' || !directory || typeof installDir !== 'string' || !installDir) {
    throw new Error('Backup directory and installation directory are required.');
  }
  const resolved = path.resolve(directory);
  return describeBackup(path.resolve(installDir), path.basename(resolved), currentSha, resolved);
}

function enumerateBackups(root, currentSha) {
  const resources = path.join(root, 'resources');
  if (!exists(resources)) return [];
  let names;
  try { names = archiveFs.readdirSync(resources).filter(name => BACKUP_PATTERN.test(name)); }
  catch { return []; }
  const entries = names.map(name => describeBackup(root, name, currentSha));
  return entries.sort((a, b) => {
    if (a.valid !== b.valid) return a.valid ? -1 : 1;
    const ta = Number.isFinite(a.mtimeMs) ? a.mtimeMs : 0;
    const tb = Number.isFinite(b.mtimeMs) ? b.mtimeMs : 0;
    return tb - ta;
  });
}

function matchingBackup(info, backups = enumerateBackups(info.root, info.sha256)) {
  if (!info.installed) return null;
  for (const entry of backups) {
    if (!entry.valid) continue;
    if (entry.version !== info.version) continue;
    if (![entry.installedSha256, entry.previousInstalledSha256].includes(info.sha256)) continue;
    return { backup: entry.backup, sourceSha256: entry.sourceSha256, directory: entry.directory, id: entry.id, receipt: entry };
  }
  return null;
}

function unreadableInspection(root, archivePath, error, lockRetry) {
  let backupChain = [];
  try { backupChain = enumerateBackups(root, null); } catch { backupChain = []; }
  return {
    root,
    archivePath,
    version: null,
    installed: false,
    bridgeVersion: null,
    canUpgrade: false,
    canRepatch: false,
    supported: false,
    layoutSupported: false,
    versionSupported: false,
    verifiedVersion: false,
    untestedVersion: false,
    requiresConfirmation: false,
    layoutError: 'Application archive is unreadable.',
    state: STATES.UNREADABLE,
    status: STATES.UNREADABLE,
    backupChain,
    sha256: null,
    error: error && error.message ? error.message : String(error),
  };
}

function inspect(installDir, { tolerant = false, lockRetry, patterns: patternsDoc = null } = {}) {
  const root = path.resolve(installDir);
  const archivePath = path.join(root, 'resources', 'app.asar');
  let archive;
  let manifest;
  let ls;
  let defaults;
  let archiveSha;
  try {
    if (!exists(archivePath)) throw new Error(`Antigravity app.asar was not found at ${archivePath}.`);
    archiveSha = sha256(archivePath, lockRetry);
    archive = parseArchive(archivePath);
    manifest = JSON.parse(readEntry(archive, 'package.json').toString('utf8'));
    ls = readEntry(archive, 'dist/languageServer.js').toString('utf8');
    defaults = readEntry(archive, 'dist/lsDefaults.js').toString('utf8');
  } catch (error) {
    if (tolerant) return unreadableInspection(root, archivePath, error, lockRetry);
    throw error;
  }
  const bridgeVersion = runtimeVersion(ls);
  const installed = Boolean(bridgeVersion);
  const anchors = resolvePatchAnchors(patternsDoc);
  const verifiedVersion = manifest.name === anchors.manifestName && anchors.supportedVersions.includes(manifest.version);
  const compatibility = layoutCompatibility(manifest, ls, defaults, patternsDoc);
  const layoutSupported = compatibility.ok;
  const versionSupported = layoutSupported;
  const untestedVersion = manifest.name === anchors.manifestName && layoutSupported && !verifiedVersion;
  const requiresConfirmation = untestedVersion;
  const supported = layoutSupported;
  const backupChain = enumerateBackups(root, archiveSha);
  let canUpgrade = false;
  let canRepatch = false;
  let match = null;
  if (supported && installed) {
    match = matchingBackup({ root, version: manifest.version, sha256: archiveSha, bridgeVersion, installed: true }, backupChain);
    canUpgrade = Boolean(match) && isValidSemver(bridgeVersion) && bridgeVersion !== RUNTIME_VERSION;
    canRepatch = Boolean(match) && bridgeVersion === RUNTIME_VERSION;
  }
  let state;
  if (!supported) state = STATES.UNSUPPORTED;
  else if (installed) {
    if (bridgeVersion === RUNTIME_VERSION) state = STATES.CURRENT;
    else if (canUpgrade) state = STATES.UPGRADABLE;
    else state = STATES.REPLACED;
  } else {
    const restoredOriginal = backupChain.some(entry => entry.valid && entry.sourceSha256 === archiveSha && entry.version === manifest.version);
    state = backupChain.length > 0 && !restoredOriginal ? STATES.REPLACED : STATES.NOT_INSTALLED;
  }
  return {
    root,
    archivePath,
    version: manifest.version,
    installed,
    bridgeVersion,
    canUpgrade,
    canRepatch,
    supported,
    layoutSupported,
    versionSupported,
    verifiedVersion,
    untestedVersion,
    requiresConfirmation,
    layoutError: compatibility.error,
    state,
    status: state,
    backupChain,
    sha256: archiveSha,
    ...(state === STATES.UPGRADABLE && match ? { upgradeBackupId: match.id } : {}),
    ...(canRepatch && match ? { repatchBackupId: match.id } : {}),
  };
}

function inspectStatus(installDir, options = {}) {
  return inspect(installDir, { ...options, tolerant: true });
}

function isAntigravityRunning(installDir = '') {
  if (process.platform !== 'win32') throw new Error('Installation changes are supported on Windows only.');
  if (typeof installDir === 'string' && installDir.trim()) {
    return isAntigravityRunningForDir(installDir);
  }
  const output = execFileSync('tasklist.exe', ['/FI', 'IMAGENAME eq Antigravity.exe', '/FO', 'CSV', '/NH'], {
    encoding: 'utf8', windowsHide: true, timeout: 10000,
  });
  return /^"Antigravity\.exe"/im.test(output);
}

function cleanupStaleTemps(installDir, {
  stageRoot = path.join(dataDirs.runtimeDir(), 'staging'),
  maxAgeMs = DEFAULT_TEMP_MAX_AGE_MS,
  now = Date.now(),
  lockRetry,
} = {}) {
  const removed = [];
  const skipped = [];
  const scan = (directory, depth) => {
    if (!directory || depth < 0 || !exists(directory)) return;
    let names;
    try { names = archiveFs.readdirSync(directory, { withFileTypes: true }); }
    catch { return; }
    for (const dirent of names) {
      const full = path.join(directory, dirent.name);
      if (dirent.isSymbolicLink()) continue;
      if (dirent.isDirectory()) {
        if (depth > 0 && (BACKUP_PATTERN.test(dirent.name) || stageRoot && samePath(directory, path.resolve(stageRoot)))) {
          scan(full, depth - 1);
        }
        continue;
      }
      if (!/\.tmp$/i.test(dirent.name)) continue;
      let stat;
      try { stat = archiveFs.statSync(full); }
      catch { continue; }
      if (now - stat.mtimeMs < maxAgeMs) continue;
      try {
        retryLock(`Removing stale temporary file ${dirent.name}`, () => archiveFs.unlinkSync(full), lockRetry);
        removed.push(full);
      } catch (error) {
        skipped.push({ file: full, error: error && error.message ? error.message : String(error) });
      }
    }
  };
  if (installDir) {
    const root = path.resolve(installDir);
    const resources = path.join(root, 'resources');
    scan(resources, 1);
  }
  if (stageRoot) {
    const resolvedStage = path.resolve(stageRoot);
    if (exists(resolvedStage)) {
      try {
        for (const dirent of archiveFs.readdirSync(resolvedStage, { withFileTypes: true })) {
          if (dirent.isDirectory() && !dirent.isSymbolicLink()) scan(path.join(resolvedStage, dirent.name), 0);
        }
      } catch { /* Best effort cleanup. */ }
      scan(resolvedStage, 0);
    }
  }
  return { removed, skipped };
}

function prepare(installDir, {
  stageRoot = path.join(dataDirs.runtimeDir(), 'staging'),
  tempMaxAgeMs = DEFAULT_TEMP_MAX_AGE_MS,
  cleanupTemps = true,
  lockRetry,
  allowUntestedVersion = false,
  patterns: patternsDoc = null,
  patternSource = null,
} = {}) {
  const validatedPatterns = patternsDoc ? patternsModule.validatePatternsDocument(patternsDoc) : null;
  const info = inspect(installDir, { lockRetry, patterns: validatedPatterns });
  if (!info.supported) {
    throw new Error(`Cannot patch Antigravity App ${info.version || 'unknown'}: required module layout anchors were not found in app.asar. ${info.layoutError || 'The archive layout is not compatible with the patcher.'}`);
  }
  let sourcePath = info.archivePath;
  let upgradeFrom;
  if (info.installed) {
    const original = matchingBackup(info);
    if (!original) {
      if (info.bridgeVersion === RUNTIME_VERSION) {
        throw new Error('The current bridge runtime is already installed and no verified clean original backup matches it. Restore the original archive before re-patching.');
      }
      throw new Error('No verified original archive matches this installed bridge. Restore it manually before preparing an update.');
    }
    // Always build from the verified clean original archive. The currently installed
    // archive is already patched and must never be used as a re-patch source.
    sourcePath = original.backup;
    upgradeFrom = info.bridgeVersion;
  }
  if (info.untestedVersion && allowUntestedVersion !== true) {
    throw new Error(`Antigravity App ${info.version || 'unknown'} is not a verified version. Verified versions are ${SUPPORTED_VERSIONS.join(' and ')}. Explicit confirmation (allowUntestedVersion: true) is required to prepare at your own risk; an original backup will be created.`);
  }
  if (cleanupTemps) cleanupStaleTemps(info.root, { stageRoot, maxAgeMs: tempMaxAgeMs, lockRetry });
  const directory = path.join(stageRoot, `${info.version}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
  retryLock(`Creating staging folder ${path.basename(directory)}`, () => archiveFs.mkdirSync(directory, { recursive: true, mode: 0o700 }), lockRetry);
  const archive = parseArchive(sourcePath);
  const manifest = JSON.parse(readEntry(archive, 'package.json').toString('utf8'));
  let ls = readEntry(archive, 'dist/languageServer.js').toString('utf8');
  const defaults = readEntry(archive, 'dist/lsDefaults.js').toString('utf8');
  const compat = layoutCompatibility(manifest, ls, defaults, validatedPatterns);
  if (!compat.ok) {
    throw new Error(`Cannot patch Antigravity App ${info.version || 'unknown'}: required module layout anchors were not found in source archive. ${compat.error}`);
  }
  ls = ls.replace(compat.startMatch, `${compat.startMatch}\n    ${MARKER}\n    await require('./openai-bridge/bootstrap.cjs').beforeStart();`);
  ls = ls.replace(compat.envMatch, `${compat.envMatch}\n        Object.assign(env, require('./openai-bridge/bootstrap.cjs').childEnv());`);
  const replacements = { 'dist/languageServer.js': ls };
  const core = __dirname;
  for (const name of RUNTIME_CORE_FILES) {
    if (name === 'patterns.json' && validatedPatterns) {
      replacements[`dist/openai-bridge/core/${name}`] = Buffer.from(JSON.stringify(validatedPatterns, null, 2) + '\n', 'utf8');
    } else {
      replacements[`dist/openai-bridge/core/${name}`] = readBridgeFile(path.join(core, name));
    }
  }
  for (const name of RUNTIME_UI_FILES) {
    replacements[`dist/openai-bridge/ui/${name}`] = readBridgeFile(path.join(core, 'ui', name));
  }
  replacements['dist/openai-bridge/core/ui/model-icons.cjs'] = readBridgeFile(path.join(core, 'ui', 'model-icons.cjs'));
  replacements['dist/openai-bridge/bootstrap.cjs'] = readBridgeFile(path.join(core, '..', 'runtime', 'bootstrap.cjs'));
  const stagedArchive = path.join(directory, 'app.asar');
  const summary = rewriteArchive(sourcePath, stagedArchive, replacements);
  const staged = parseArchive(stagedArchive);
  for (const [name, contents] of Object.entries(replacements)) {
    if (!readEntry(staged, name).equals(Buffer.from(contents))) throw new Error('Staged archive verification failed.');
  }
  const sourceMeta = patternSource && typeof patternSource === 'object'
    ? {
        mode: patternSource.mode || 'embedded',
        version: validatedPatterns?.version || patternSource.version || null,
        fileName: patternSource.fileName || '',
        filePath: patternSource.filePath || '',
      }
    : {
        mode: validatedPatterns ? 'custom' : 'embedded',
        version: validatedPatterns?.version || patternsModule.loadEmbeddedPatterns().version,
        fileName: '',
        filePath: '',
      };
  const plan = {
    schemaVersion: 1,
    bridgeVersion: RUNTIME_VERSION,
    ...(upgradeFrom && { upgradeFrom }),
    version: info.version,
    verifiedVersion: info.verifiedVersion === true,
    untestedVersion: info.untestedVersion === true,
    allowUntestedVersion: info.untestedVersion === true && allowUntestedVersion === true,
    patternSource: sourceMeta,
    installDir: info.root,
    sourceState: info.state,
    sourceSha256: sha256(sourcePath, lockRetry),
    ...(upgradeFrom && { installedSourceSha256: info.sha256 }),
    stagedSha256: sha256(stagedArchive, lockRetry),
    files: summary.files,
    preparedAt: new Date().toISOString(),
  };
  atomicWriteFile(path.join(directory, 'plan.json'), JSON.stringify(plan, null, 2), lockRetry);
  return { ...plan, directory };
}

function apply(directory, {
  runningCheck = isAntigravityRunning,
  lockRetry,
  keepBackups = DEFAULT_BACKUP_KEEP,
  cleanupTemps = true,
  stageRoot = path.join(dataDirs.runtimeDir(), 'staging'),
  tempMaxAgeMs = DEFAULT_TEMP_MAX_AGE_MS,
  allowUntestedVersion = false,
  patterns: patternsDoc = null,
} = {}) {
  const conflictError = () => new Error('Antigravity is running. Close it yourself when its active work is complete, then apply the prepared integration.');
  const planPath = path.join(directory, 'plan.json');
  const plan = JSON.parse(archiveFs.readFileSync(planPath, 'utf8'));
  const checkRunning = () => runningCheck === isAntigravityRunning ? isAntigravityRunning(plan.installDir) : runningCheck();
  if (checkRunning()) throw conflictError();
  if (plan.schemaVersion !== 1 || plan.bridgeVersion !== RUNTIME_VERSION) throw new Error('Unsupported installation plan. Prepare again.');
  const staged = path.join(directory, 'app.asar');
  let activePatterns = patternsDoc ? patternsModule.validatePatternsDocument(patternsDoc) : null;
  if (!activePatterns && plan.patternSource && plan.patternSource.mode && plan.patternSource.mode !== 'embedded') {
    try {
      const stagedArchive = parseArchive(staged);
      const rawPatterns = readEntry(stagedArchive, 'dist/openai-bridge/core/patterns.json').toString('utf8');
      activePatterns = patternsModule.validatePatternsDocument(rawPatterns);
    } catch { activePatterns = null; }
  }
  const info = inspect(plan.installDir, { lockRetry, patterns: activePatterns });
  const upgrading = info.installed && info.bridgeVersion === plan.upgradeFrom && info.sha256 === plan.installedSourceSha256;
  if (!info.supported || (info.installed && !upgrading) || (!upgrading && info.sha256 !== plan.sourceSha256) || sha256(staged, lockRetry) !== plan.stagedSha256) {
    throw new Error('Antigravity or the prepared archive changed. Prepare again.');
  }
  if (info.untestedVersion && allowUntestedVersion !== true) {
    throw new Error(`Antigravity App ${info.version || 'unknown'} is not a verified version. Verified versions are ${SUPPORTED_VERSIONS.join(' and ')}. Explicit confirmation (allowUntestedVersion: true) is required before applying.`);
  }
  const original = upgrading ? matchingBackup(info) : null;
  if (upgrading && (!original || original.sourceSha256 !== plan.sourceSha256)) throw new Error('The original application backup could not be verified. No files were replaced.');
  if (cleanupTemps) cleanupStaleTemps(info.root, { stageRoot, maxAgeMs: tempMaxAgeMs, lockRetry });
  const backupDir = path.join(info.root, 'resources', `openai-bridge-backup-${plan.sourceSha256.slice(0, 16)}`);
  const backup = path.join(backupDir, 'app.asar');
  if (upgrading) {
    // Never copy the already patched archive into the clean original backup slot.
    if (!exists(backup)) throw new Error('The original application backup is missing. Restore the original archive before re-patching.');
    if (sha256(backup, lockRetry) !== plan.sourceSha256) throw new Error('The backup did not pass checksum verification.');
  } else {
    retryLock(`Creating backup folder ${path.basename(backupDir)}`, () => archiveFs.mkdirSync(backupDir, { recursive: true }), lockRetry);
    if (!exists(backup)) copyFileExclusive(info.archivePath, backup, 'Copying original application backup', lockRetry);
    if (sha256(backup, lockRetry) !== plan.sourceSha256) throw new Error('The backup did not pass checksum verification.');
  }
  if (upgrading) {
    const previous = path.join(backupDir, `previous-${info.sha256.slice(0, 16)}.asar`);
    if (!exists(previous)) copyFileExclusive(info.archivePath, previous, 'Copying previous runtime backup', lockRetry);
    if (sha256(previous, lockRetry) !== info.sha256) throw new Error('The previous runtime backup did not pass checksum verification.');
  }
  const receipt = {
    ...plan,
    backupDir,
    backupId: path.basename(backupDir),
    installedSha256: plan.stagedSha256,
    previousInstalledSha256: info.sha256,
    appliedAt: new Date().toISOString(),
  };
  // The durable receipt accepts the current and next verified archive hashes,
  // so a failure before or after atomic replacement remains recoverable.
  atomicWriteFile(path.join(backupDir, 'receipt.json'), JSON.stringify(receipt, null, 2), lockRetry);
  // Mirror backup metadata/archive into the unified AGAVA data directory (best effort).
  try {
    const mirrorDir = path.join(BACKUPS_DIR, path.basename(backupDir));
    archiveFs.mkdirSync(mirrorDir, { recursive: true, mode: 0o700 });
    if (!exists(path.join(mirrorDir, 'app.asar'))) archiveFs.copyFileSync(backup, path.join(mirrorDir, 'app.asar'));
    archiveFs.writeFileSync(path.join(mirrorDir, 'receipt.json'), JSON.stringify(receipt, null, 2), { mode: 0o600 });
  } catch { /* Mirroring must not fail installation. */ }
  // Durable sibling .bak snapshot of the clean original archive (never overwritten by re-patches).
  try {
    const bakPath = `${info.archivePath}.bak`;
    if (!exists(bakPath)) {
      const bakTmp = `${bakPath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      try {
        copyFileExclusive(backup, bakTmp, 'Writing sibling app.asar.bak backup', lockRetry);
        if (sha256(bakTmp, lockRetry) !== plan.sourceSha256) throw new Error('The sibling .bak backup did not pass checksum verification.');
        renameReplace(bakTmp, bakPath, 'Finalizing sibling app.asar.bak backup', lockRetry);
      } finally { unlinkTemp(bakTmp, lockRetry); }
    }
    const bakMeta = {
      version: plan.version,
      sourceSha256: plan.sourceSha256,
      installedSha256: plan.stagedSha256,
      allowUntestedVersion: Boolean(plan.allowUntestedVersion),
      writtenAt: new Date().toISOString(),
    };
    atomicWriteFile(`${bakPath}.json`, JSON.stringify(bakMeta, null, 2), lockRetry);
  } catch { /* Sibling .bak is an extra safety net; receipt backup chain remains authoritative. */ }
  const temp = `${info.archivePath}.openai-bridge-${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    copyFileExclusive(staged, temp, 'Staging the prepared application archive', lockRetry);
    if (checkRunning()) throw new Error('Antigravity started during installation. No files were replaced.');
    if (sha256(info.archivePath, lockRetry) !== info.sha256) throw new Error('Antigravity changed during installation. Prepare again.');
    waitForAppAsarUnlockedSync(info.archivePath, 6000);
    renameReplace(temp, info.archivePath, 'Replacing Antigravity app.asar', lockRetry);
  } finally {
    unlinkTemp(temp, lockRetry);
  }
  if (cleanupTemps) cleanupStaleTemps(info.root, { stageRoot, maxAgeMs: tempMaxAgeMs, lockRetry });
  let pruned = [];
  try { pruned = pruneBackups(info.root, { keep: keepBackups, lockRetry }).removed; } catch { /* Pruning is best effort after a successful install. */ }
  return { ...receipt, prunedBackups: pruned };
}

function pruneBackups(installDir, { keep = 2, lockRetry } = {}) {
  const root = path.resolve(installDir);
  const keepCount = Math.max(1, Number.isSafeInteger(keep) ? keep : 2);
  const backups = enumerateBackups(root, null).map(entry => {
    let mtimeMs = 0;
    try { mtimeMs = archiveFs.statSync(entry.directory).mtimeMs; } catch { mtimeMs = 0; }
    return { ...entry, mtimeMs };
  });
  const sorted = backups.sort((a, b) => {
    if (a.valid !== b.valid) return a.valid ? -1 : 1;
    return b.mtimeMs - a.mtimeMs;
  });
  const kept = sorted.slice(0, keepCount).map(entry => entry.id);
  const removed = [];
  for (const entry of sorted.slice(keepCount)) {
    removeDirectory(entry.directory, lockRetry);
    removed.push(entry.id);
  }
  return { kept, removed };
}

function restore(installDir, {
  runningCheck = isAntigravityRunning,
  lockRetry,
  backupId,
  cleanupTemps = true,
  stageRoot = path.join(dataDirs.runtimeDir(), 'staging'),
  tempMaxAgeMs = DEFAULT_TEMP_MAX_AGE_MS,
} = {}) {
  const checkRunning = () => runningCheck === isAntigravityRunning ? isAntigravityRunning(installDir) : runningCheck();
  if (checkRunning()) throw new Error('Close Antigravity yourself before restoring the integration.');
  const info = inspect(installDir, { lockRetry });
  if (!info.installed) throw new Error('This installation does not contain the bridge.');
  if (cleanupTemps) cleanupStaleTemps(info.root, { stageRoot, maxAgeMs: tempMaxAgeMs, lockRetry });
  const resources = path.join(info.root, 'resources');
  const candidateRoots = [resources, BACKUPS_DIR].filter((dir, index, list) => dir && list.indexOf(dir) === index);
  const availableNames = backupId
    ? (BACKUP_PATTERN.test(String(backupId)) ? [String(backupId)] : [])
    : [...new Set(candidateRoots.flatMap(dir => { try { return archiveFs.readdirSync(dir).filter(name => BACKUP_PATTERN.test(name)); } catch { return []; } }))].sort().reverse();
  if (backupId && !availableNames.length) throw new Error('No matching backup was found. No files were changed.');
  for (const name of availableNames) {
    let foundRoot = null;
    for (const root of candidateRoots) { if (exists(path.join(root, name, 'receipt.json'))) { foundRoot = root; break; } }
    if (!foundRoot) continue;
    const receiptPath = path.join(foundRoot, name, 'receipt.json');
    if (!exists(receiptPath)) continue;
    let receipt;
    try { receipt = JSON.parse(archiveFs.readFileSync(receiptPath, 'utf8')); }
    catch { continue; }
    if (!receipt || typeof receipt !== 'object') continue;
    if (![receipt.installedSha256, receipt.previousInstalledSha256].includes(info.sha256)) continue;
    const backup = path.join(foundRoot, name, 'app.asar');
    if (!exists(backup) || sha256(backup, lockRetry) !== receipt.sourceSha256) throw new Error('Original backup checksum does not match.');
    if (!isCleanOriginalArchive(backup, receipt.version, {
      allowUntested: receipt.allowUntestedVersion === true || receipt.untestedVersion === true,
    })) throw new Error('Original backup is not a recognized application archive.');
    const temp = `${info.archivePath}.restore-${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      copyFileExclusive(backup, temp, 'Staging the original application archive', lockRetry);
      if (checkRunning() || sha256(info.archivePath, lockRetry) !== info.sha256) throw new Error('Antigravity started or changed during restore.');
      waitForAppAsarUnlockedSync(info.archivePath, 6000);
      renameReplace(temp, info.archivePath, 'Restoring Antigravity app.asar', lockRetry);
    } finally {
      unlinkTemp(temp, lockRetry);
    }
    if (cleanupTemps) cleanupStaleTemps(info.root, { stageRoot, maxAgeMs: tempMaxAgeMs, lockRetry });
    return { restored: true, version: receipt.version, backupId: name, sha256: receipt.sourceSha256 };
  }
  // Fallback: sibling app.asar.bak written by AGAVA apply when the receipt chain is missing or pruned.
  if (!backupId) {
    const bakPath = `${info.archivePath}.bak`;
    try {
      const meta = JSON.parse(archiveFs.readFileSync(`${bakPath}.json`, 'utf8'));
      if (meta && typeof meta === 'object' && exists(bakPath) &&
          [meta.installedSha256, meta.previousInstalledSha256].includes(info.sha256)) {
        const sourceSha = sha256(bakPath, lockRetry);
        if (sourceSha === meta.sourceSha256 && isCleanOriginalArchive(bakPath, meta.version, { allowUntested: meta.allowUntestedVersion === true })) {
          const temp = `${info.archivePath}.restore-${crypto.randomBytes(4).toString('hex')}.tmp`;
          try {
            copyFileExclusive(bakPath, temp, 'Staging sibling .bak application archive', lockRetry);
            if (checkRunning() || sha256(info.archivePath, lockRetry) !== info.sha256) throw new Error('Antigravity started or changed during restore.');
            waitForAppAsarUnlockedSync(info.archivePath, 6000);
            renameReplace(temp, info.archivePath, 'Restoring Antigravity app.asar from .bak', lockRetry);
          } finally { unlinkTemp(temp, lockRetry); }
          return { restored: true, version: meta.version, backupId: 'app.asar.bak', sha256: sourceSha };
        }
      }
    } catch { /* Fall through to the standard missing-backup error. */ }
  }
  throw new Error('No matching backup was found. No files were changed.');
}

function reapply(installDir, {
  runningCheck = isAntigravityRunning,
  lockRetry,
  stageRoot = path.join(dataDirs.runtimeDir(), 'staging'),
  tempMaxAgeMs = DEFAULT_TEMP_MAX_AGE_MS,
  keepBackups = DEFAULT_BACKUP_KEEP,
  allowUntestedVersion = false,
} = {}) {
  const before = inspect(installDir, { tolerant: true, lockRetry });
  if (before.state === STATES.CURRENT) return { reapplied: false, reason: 'current', inspection: before };
  if (![STATES.NOT_INSTALLED, STATES.REPLACED, STATES.UPGRADABLE].includes(before.state)) {
    throw new Error(`The integration cannot be reapplied automatically because the application state is ${before.state}.`);
  }
  const checkRunning = () => runningCheck === isAntigravityRunning ? isAntigravityRunning(installDir) : runningCheck();
  if (checkRunning()) throw new Error('Antigravity is running. Close it before automatic integration reapply.');
  let plan;
  try {
    plan = prepare(installDir, { stageRoot, lockRetry, tempMaxAgeMs, allowUntestedVersion });
    const receipt = apply(plan.directory, { runningCheck: checkRunning, lockRetry, stageRoot, tempMaxAgeMs, keepBackups, allowUntestedVersion });
    return { reapplied: true, plan, receipt, inspection: inspect(installDir, { tolerant: true, lockRetry }) };
  } catch (error) {
    if (plan?.directory) {
      try { removeDirectory(plan.directory, lockRetry); } catch { /* Best effort cleanup. */ }
    }
    throw error;
  }
}

function verify(installDir, options = {}) {
  const info = inspectStatus(installDir, options);
  const chain = info.backupChain || [];
  const validChain = chain.filter(entry => entry.valid);
  const currentBackup = info.installed ? validChain.find(entry => entry.matchesInstalled) : null;
  const ok = info.state !== STATES.UNREADABLE && chain.every(entry => entry.valid) &&
    (info.installed ? Boolean(currentBackup) : true);
  return {
    ok,
    state: info.state,
    sha256: info.sha256,
    backupChain: chain,
    currentBackupId: currentBackup?.id || null,
    inspection: info,
  };
}

module.exports = {
  STATES, SUPPORTED_VERSIONS, VERIFIED_VERSIONS, LEGACY_VERSIONS, RUNTIME_VERSION, MARKER,
  RUNTIME_CORE_FILES, DEFAULT_BACKUP_KEEP, DEFAULT_TEMP_MAX_AGE_MS,
  discoverInstall, inspect, inspectStatus, prepare, apply, restore, rollback: restore,
  pruneBackups, cleanupStaleTemps, reapply, verify, listBackups: (installDir, options) => inspectStatus(installDir, options).backupChain,
  isAntigravityRunning, sha256, isLockError, retryLock, verifyBackup,
};
