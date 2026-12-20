'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dataDir = require('../src/core/data-dir.cjs');

test('AGAVA_DATA_DIR overrides data directory and LOCALAPPDATA fallback produces AGAVA folder', t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-dir-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  assert.equal(dataDir.dataDir({ AGAVA_DATA_DIR: temp, LOCALAPPDATA: 'C:\\ignored' }), path.resolve(temp));
  assert.equal(dataDir.dataDir({ LOCALAPPDATA: 'C:\\LocalAppData' }), path.join('C:\\LocalAppData', 'AGAVA'));
  assert.equal(dataDir.logsDir({ AGAVA_DATA_DIR: temp }), path.join(path.resolve(temp), 'logs'));
  assert.equal(dataDir.backupsDir({ AGAVA_DATA_DIR: temp }), path.join(path.resolve(temp), 'backups'));
  assert.equal(dataDir.runtimeDir({ AGAVA_DATA_DIR: temp }), path.join(path.resolve(temp), 'runtime'));
  const dirs = dataDir.ensureDataDirs({ AGAVA_DATA_DIR: temp });
  for (const dir of Object.values(dirs)) assert.equal(fs.statSync(dir).isDirectory(), true);
});

test('legacy 1.x data migrates by copy only, idempotently, preserving profiles, keys and backups', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-migrate-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home');
  const appData = path.join(base, 'AppData', 'Roaming');
  const local = path.join(base, 'AppData', 'Local');
  const legacy = path.join(home, '.antigravity-openai-bridge');
  const legacyConfig = path.join(appData, 'Antigravity OpenAI Bridge', 'config');
  const legacyBackupResources = path.join(local, 'Programs', 'Antigravity', 'resources');
  const upgrader = path.join(appData, 'AGAVA', 'debug-logs');
  for (const dir of [legacy, legacyConfig, legacyBackupResources, upgrader, path.join(legacyBackupResources, 'openai-bridge-backup-0123456789abcdef')]) fs.mkdirSync(dir, { recursive: true });
  const config = { schemaVersion: 1, profiles: [{ id: 'p1', name: 'Keep', credentials: 'sealed-key', relay: { proxyMode: 'custom', proxyUrl: 'socks5://user:pass@proxy.example:1080' } }], bypass: { proxyEnabled: true, proxyUrl: 'http://127.0.0.1:7890' } };
  fs.writeFileSync(path.join(legacy, 'config.json'), JSON.stringify(config));
  fs.writeFileSync(path.join(legacy, 'presets.json'), JSON.stringify({ presets: [{ id: 'custom1', name: 'Preset' }] }));
  fs.writeFileSync(path.join(legacyConfig, 'manager-preferences.json'), JSON.stringify({ language: 'en' }));
  fs.writeFileSync(path.join(legacyBackupResources, 'openai-bridge-backup-0123456789abcdef', 'app.asar'), 'original-asar');
  fs.writeFileSync(path.join(legacyBackupResources, 'openai-bridge-backup-0123456789abcdef', 'receipt.json'), '{"version":"2.41.1"}');
  fs.writeFileSync(path.join(upgrader, 'debug-traffic-old.jsonl'), '{"event":"old"}');
  const environment = { LOCALAPPDATA: local, APPDATA: appData, USERPROFILE: home };
  const first = dataDir.migrateLegacyData({ environment, homedir: home, antsRoot: path.join(local, 'Programs') });
  assert.ok(first.copied >= 5);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(local, 'AGAVA', 'config.json'), 'utf8')), config);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(local, 'AGAVA', 'presets.json'), 'utf8')), { presets: [{ id: 'custom1', name: 'Preset' }] });
  assert.equal(fs.readFileSync(path.join(local, 'AGAVA', 'backups', 'openai-bridge-backup-0123456789abcdef', 'app.asar'), 'utf8'), 'original-asar');
  assert.equal(fs.existsSync(path.join(local, 'AGAVA', 'logs', 'debug-traffic-old.jsonl')), true);
  assert.equal(fs.existsSync(path.join(legacy, 'config.json')), true, 'legacy files are never deleted');
  const second = dataDir.migrateLegacyData({ environment, homedir: home, antsRoot: path.join(local, 'Programs') });
  assert.equal(second.copied, 0);
  assert.ok(second.skipped > 0);
  // Existing target data is never overwritten.
  fs.writeFileSync(path.join(local, 'AGAVA', 'config.json'), '{"schemaVersion":1,"profiles":[],"custom":true}');
  const third = dataDir.migrateLegacyData({ environment, homedir: home, antsRoot: path.join(local, 'Programs') });
  assert.equal(third.copied, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(local, 'AGAVA', 'config.json'), 'utf8')).custom, true);
});
