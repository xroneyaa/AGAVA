'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parentPort, workerData, isMainThread } = require('node:worker_threads');
const patcher = require('./patcher.cjs');
const dumper = require('./pattern-dumper.cjs');
const { parseArchive, readEntry } = require('./asar.cjs');

const BACKUP_ID = /^openai-bridge-backup-[a-f0-9]{16}$/;
function isPlainDirectory(directory) {
  try { const stat = fs.lstatSync(directory); return stat.isDirectory() && !stat.isSymbolicLink(); } catch { return false; }
}
function selectDumpArchive({ installDir, backupsDirectory }, { patcherImpl = patcher, discoverInstall = dumper.discoverInstallDir } = {}) {
  const selected = installDir || discoverInstall();
  if (!selected) throw new Error('Select an Antigravity installation first.');
  const root = path.resolve(selected);
  const archivePath = path.join(root, 'resources', 'app.asar');
  if (!fs.existsSync(archivePath)) throw new Error('Antigravity app.asar was not found in the selected installation.');
  const inspection = patcherImpl.inspectStatus(root);
  const manifest = JSON.parse(readEntry(parseArchive(archivePath), 'package.json').toString('utf8'));
  if (manifest?.name !== 'antigravity') throw new Error('The selected archive does not identify Antigravity.');
  let names = [];
  if (isPlainDirectory(backupsDirectory)) {
    names = fs.readdirSync(backupsDirectory).filter(name => BACKUP_ID.test(name));
  }
  const candidates = [];
  for (const name of names) {
    const directory = path.join(backupsDirectory, name);
    if (!isPlainDirectory(directory)) continue;
    // Same verified receipt / original archive API as restore, with an explicit
    // directory for AGAVA/backups. Never copy or patch an installation to inspect it.
    const entry = patcherImpl.verifyBackup(directory, root, inspection.sha256);
    if (!entry.valid || entry.version !== inspection.version ||
        !(entry.matchesInstalled || entry.sourceSha256 === inspection.sha256)) continue;
    candidates.push(entry);
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.id.localeCompare(b.id));
  const backup = candidates[0];
  return backup
    ? { installDir: root, archivePath: backup.backup, archiveSource: 'backup', backupId: backup.id, sourceSha256: backup.sourceSha256 }
    : { installDir: root, archivePath, archiveSource: 'current', backupId: null, sourceSha256: inspection.sha256 };
}

async function performDump(input, onProgress = () => {}, { dumpImpl = dumper.dumpPatterns, selectArchive = selectDumpArchive } = {}) {
  onProgress('selecting');
  const selected = selectArchive(input);
  onProgress('scanning');
  const result = await dumpImpl({ archivePath: selected.archivePath, patterns: input.patterns,
    dumpsDir: input.dumpsDirectory, agavaVersion: input.agavaVersion,
    // An explicit empty string bypasses ALL optional hub log, URL and network discovery.
    hubSourceText: '',
  });
  return {
    antigravityVersion: result.antigravityVersion,
    summary: result.summary,
    brokenAnchorIds: result.checks.filter(check => check.status !== 'ok').map(check => check.id),
    reportPath: result.reportPath, draftPath: result.draftPath, archivePath: result.archivePath,
    archiveSource: selected.archiveSource, backupId: selected.backupId,
    patternsVersion: result.patternsVersion, schemaVersion: result.schemaVersion,
  };
}

if (!isMainThread && parentPort) {
  performDump(workerData, phase => parentPort.postMessage({ type: 'progress', phase }))
    .then(value => parentPort.postMessage({ type: 'result', value }))
    .catch(error => parentPort.postMessage({ type: 'failure', error: String(error?.message || error).slice(0, 1800) }));
}
module.exports = { selectDumpArchive, performDump };