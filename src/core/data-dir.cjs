'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const APP_DIR_NAME = 'AGAVA';
const CONFIG_FILE = 'config.json';

function localAppData(environment = process.env) {
  return environment.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
}

function dataDir(environment = process.env) {
  const override = typeof environment.AGAVA_DATA_DIR === 'string' ? environment.AGAVA_DATA_DIR.trim() : '';
  if (override) return path.resolve(override);
  return path.join(localAppData(environment), APP_DIR_NAME);
}

function logsDir(environment = process.env) {
  return path.join(dataDir(environment), 'logs');
}

function backupsDir(environment = process.env) {
  return path.join(dataDir(environment), 'backups');
}

function runtimeDir(environment = process.env) {
  return path.join(dataDir(environment), 'runtime');
}

function dumpsDir(environment = process.env) {
  return path.join(dataDir(environment), 'dumps');
}

function chatStatsDir(environment = process.env) {
  return path.join(dataDir(environment), 'chat-stats');
}

function configFile(environment = process.env) {
  return path.join(dataDir(environment), CONFIG_FILE);
}

function ensureDataDirs(environment = process.env) {
  const dirs = {
    dataDir: dataDir(environment),
    logsDir: logsDir(environment),
    backupsDir: backupsDir(environment),
    runtimeDir: runtimeDir(environment),
    dumpsDir: dumpsDir(environment),
  };
  for (const dir of Object.values(dirs)) {
    try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch { /* Best effort. */ }
  }
  return dirs;
}

function copyMissing(source, destination) {
  let copied = 0;
  let skipped = 0;
  let stat;
  try { stat = fs.statSync(source); } catch { return { copied, skipped }; }
  if (stat.isFile()) {
    try {
      if (fs.existsSync(destination)) { skipped++; return { copied, skipped }; }
      fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
      fs.copyFileSync(source, destination);
      copied++;
    } catch { skipped++; }
    return { copied, skipped };
  }
  if (!stat.isDirectory()) return { copied, skipped };
  let entries = [];
  try { entries = fs.readdirSync(source, { withFileTypes: true }); } catch { return { copied, skipped }; }
  for (const entry of entries) {
    if (entry.name.endsWith('.tmp')) continue;
    const result = copyMissing(path.join(source, entry.name), path.join(destination, entry.name));
    copied += result.copied;
    skipped += result.skipped;
  }
  return { copied, skipped };
}

// One-way, idempotent migration from 1.x locations into %LOCALAPPDATA%\AGAVA.
// Only copies missing files; never deletes or overwrites existing data.
function migrateLegacyData({ environment = process.env, homedir = os.homedir(), antsRoot } = {}) {
  const target = dataDir(environment);
  const summary = { target, copied: 0, skipped: 0, sources: [] };
  const legacyConfigDirs = [
    path.join(homedir, '.antigravity-openai-bridge'),
    path.join(environment.APPDATA || path.join(homedir, 'AppData', 'Roaming'), 'Antigravity OpenAI Bridge', 'config'),
  ];
  for (const source of legacyConfigDirs) {
    if (!fs.existsSync(source) || path.resolve(source) === path.resolve(target)) continue;
    const result = copyMissing(source, target);
    if (result.copied || result.skipped) {
      summary.sources.push({ kind: 'config', source, ...result });
      summary.copied += result.copied;
      summary.skipped += result.skipped;
    }
  }
  const local = localAppData(environment);
  const programs = antsRoot || path.join(local, 'Programs');
  const resourcesRoots = [
    path.join(programs, 'Antigravity', 'resources'),
    path.join(programs, 'antigravity', 'resources'),
  ];
  for (const resources of resourcesRoots) {
    let names = [];
    try { names = fs.readdirSync(resources).filter(name => /^openai-bridge-backup-/.test(name)); }
    catch { names = []; }
    for (const name of names) {
      const source = path.join(resources, name);
      const destination = path.join(backupsDir(environment), name);
      const result = copyMissing(source, destination);
      if (result.copied || result.skipped) {
        summary.sources.push({ kind: 'backup', source, ...result });
        summary.copied += result.copied;
        summary.skipped += result.skipped;
      }
    }
  }
  const appData = environment.APPDATA || path.join(homedir, 'AppData', 'Roaming');
  for (const logsSource of [
    path.join(appData, 'AGAVA', 'debug-logs'),
    path.join(appData, 'agava', 'debug-logs'),
    path.join(appData, 'AGAVA', 'logs'),
  ]) {
    if (!fs.existsSync(logsSource) || path.resolve(logsSource) === path.resolve(logsDir(environment))) continue;
    const result = copyMissing(logsSource, logsDir(environment));
    if (result.copied || result.skipped) {
      summary.sources.push({ kind: 'logs', source: logsSource, ...result });
      summary.copied += result.copied;
      summary.skipped += result.skipped;
    }
  }
  return summary;
}

module.exports = {
  APP_DIR_NAME,
  CONFIG_FILE,
  localAppData,
  dataDir,
  logsDir,
  backupsDir,
  runtimeDir,
  dumpsDir,
  chatStatsDir,
  configFile,
  ensureDataDirs,
  migrateLegacyData,
};
