'use strict';
// Isolate automated tests from the real %LOCALAPPDATA%\AGAVA profile.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
if (!process.env.AGAVA_DATA_DIR) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-test-data-'));
  process.env.AGAVA_DATA_DIR = dir;
  process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } });
}
