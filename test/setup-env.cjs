'use strict';
// Prevent Electron's node:fs from treating .asar fixture files as virtual directories
// when tests are executed via electron.exe with ELECTRON_RUN_AS_NODE=1.
if (process.versions.electron) {
  try { process.noAsar = true; } catch { /* best effort */ }
}
// Isolate automated tests from the real %LOCALAPPDATA%\AGAVA profile.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
if (!process.env.AGAVA_DATA_DIR) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-test-data-'));
  process.env.AGAVA_DATA_DIR = dir;
  process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } });
}
