'use strict';

const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { createPatternsStore, normalizePatternSource, resolvePatternSource, validatePatternsFile } = require('./patterns.cjs');
const { dataDir, backupsDir, dumpsDir } = require('./data-dir.cjs');
const { RUNTIME_VERSION } = require('./meta.cjs');

const PHASES = new Set(['selecting', 'scanning', 'updating', 'resetting', 'complete']);
function validateDumpOptions(options) {
  if (options === undefined) return {};
  if (!options || typeof options !== 'object' || Array.isArray(options) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(options))) throw new Error('Invalid patterns dump options.');
  if (Reflect.ownKeys(options).some(key => key !== 'installDir')) throw new Error('Unknown patterns dump option.');
  if (options.installDir === undefined) return {};
  const value = options.installDir;
  if (typeof value !== 'string' || value.length > 4096 || /[\x00-\x1f]/.test(value)) throw new Error('Invalid Antigravity installation directory.');
  const installDir = value.trim();
  if (installDir && !path.isAbsolute(installDir)) throw new Error('Antigravity installation directory must be absolute.');
  return installDir ? { installDir: path.resolve(installDir) } : {};
}

function validateSourceInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(input))) throw new Error('Invalid pattern source selection.');
  if (Reflect.ownKeys(input).some(key => !['mode', 'filePath'].includes(key))) throw new Error('Unknown pattern source option.');
  if (!['embedded', 'latest-dump', 'file'].includes(input.mode)) throw new Error('Unsupported pattern source mode.');
  const filePath = input.filePath === undefined ? '' : input.filePath;
  if (typeof filePath !== 'string' || filePath.length > 4096 || /[\x00-\x1f]/.test(filePath)) throw new Error('Invalid patterns file path.');
  const trimmed = filePath.trim();
  if (input.mode === 'file' && trimmed) {
    // Validate immediately so invalid/missing custom files surface a clear error.
    validatePatternsFile(trimmed);
  }
  return { mode: input.mode, filePath: input.mode === 'file' && trimmed ? path.resolve(trimmed) : '' };
}

// All archive parsing, receipt verification and SHA256 work is off the Electron
// main thread. The worker has one fixed task and receives no executable content.
function runDumpWorker(input, onProgress, { WorkerImpl = Worker, timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    let worker;
    let settled = false;
    let timer;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (worker) void worker.terminate().catch(() => {});
      error ? reject(error) : resolve(value);
    };
    try { worker = new WorkerImpl(path.join(__dirname, 'launcher-patterns-worker.cjs'), { workerData: input }); }
    catch (error) { finish(error); return; }
    worker.on('message', message => {
      if (!message || typeof message !== 'object' || settled) return;
      if (message.type === 'progress' && PHASES.has(message.phase)) { try { onProgress(message.phase); } catch { /* Observers cannot interrupt the worker. */ } }
      else if (message.type === 'result') finish(null, message.value);
      else if (message.type === 'failure') finish(new Error(String(message.error || 'Patterns dump failed.').slice(0, 1800)));
    });
    worker.once('error', error => finish(error));
    worker.once('exit', code => { if (!settled) finish(new Error(`Patterns worker exited without a result (${code}).`)); });
    timer = setTimeout(() => finish(new Error('Patterns dump timed out.')), timeoutMs);
    timer.unref?.();
  });
}

function createLauncherPatternsService({
  directory = dataDir(), backupsDirectory = backupsDir(), dumpsDirectory = dumpsDir(),
  agavaVersion = RUNTIME_VERSION, patternsStore = createPatternsStore({ directory }), runDump = runDumpWorker,
  initialSource = null, onSourceChange = () => {}, onProgress = () => {},
} = {}) {
  let busy = null;
  let phase = null;
  let error = null;
  let lastDump = null;
  let githubVersion = null;
  let selection = normalizePatternSource(initialSource);
  function resolveActive() {
    return resolvePatternSource(selection, { dumpsDirectory, patternsStore });
  }
  function status() {
    const current = patternsStore.status();
    const active = resolveActive();
    const source = active.mode === 'embedded'
      ? (current.source === 'cache' && githubVersion === current.version ? 'github' : current.source)
      : active.source;
    return {
      source,
      schemaVersion: active.ok ? active.schemaVersion : current.schemaVersion,
      version: active.ok ? active.version : current.version,
      updatedAt: active.ok ? active.updatedAt : current.updatedAt,
      fetchedAt: active.mode === 'embedded' ? current.fetchedAt : null,
      lastUpdate: current.lastUpdate,
      busy,
      phase,
      error,
      lastDump: lastDump ? structuredClone(lastDump) : null,
      selection: { ...selection },
      activePatternSource: {
        mode: active.mode,
        ok: active.ok,
        error: active.error,
        filePath: active.filePath,
        fileName: active.fileName,
        version: active.version,
        schemaVersion: active.schemaVersion,
        updatedAt: active.updatedAt,
      },
      latestDumpFile: active.latestDumpFile ? { ...active.latestDumpFile } : null,
    };
  }
  function progress(next) {
    if (PHASES.has(next)) phase = next;
    try { onProgress(status()); } catch { /* Closing renderer must not cancel a dump. */ }
  }
  async function operation(name, initialPhase, fn) {
    if (busy) throw new Error('A patterns operation is already in progress.');
    busy = name; error = null; progress(initialPhase);
    try { await fn(); }
    catch (failure) { error = String(failure?.message || failure).slice(0, 1800); throw failure; }
    finally { busy = null; phase = null; progress('complete'); phase = null; }
    return status();
  }
  function setSource(input) {
    if (busy) throw new Error('A patterns operation is already in progress.');
    const next = validateSourceInput(input);
    selection = next;
    error = null;
    try { onSourceChange({ ...selection }); } catch { /* persistence callback must not break UI state */ }
    return status();
  }
  function resolveForPatch() {
    const active = resolveActive();
    if (!active.ok || !active.document) {
      throw new Error(active.error || 'Selected pattern source is unavailable.');
    }
    return {
      patterns: active.document,
      patternSource: {
        mode: active.mode,
        version: active.version,
        fileName: active.fileName || '',
        filePath: active.filePath || '',
      },
    };
  }
  async function dump(options) {
    const selected = validateDumpOptions(options);
    return operation('dump', 'selecting', async () => {
      const active = resolveActive();
      const patternsDoc = active.ok && active.document ? active.document : patternsStore.resolve().patterns;
      lastDump = await runDump({ ...selected, patterns: patternsDoc,
        backupsDirectory, dumpsDirectory, agavaVersion }, progress);
    });
  }
  async function update() {
    let updateOk = false;
    const result = await operation('update', 'updating', async () => {
      const updated = await patternsStore.update();
      updateOk = updated.ok === true;
      githubVersion = updateOk ? updated.version : null;
      error = updateOk ? null : String(updated.error || 'Patterns update failed.').slice(0, 1800);
    });
    return { ...result, updateOk };
  }
  async function reset() {
    return operation('reset', 'resetting', async () => {
      patternsStore.reset();
      githubVersion = null;
      selection = { mode: 'embedded', filePath: '' };
      try { onSourceChange({ ...selection }); } catch { /* ignore */ }
    });
  }
  return { status, setSource, resolveForPatch, dump, update, reset };
}

module.exports = { createLauncherPatternsService, validateDumpOptions, validateSourceInput, runDumpWorker };
