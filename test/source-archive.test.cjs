'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { stageSource, allowedFile } = require('../scripts/source-archive.cjs');

test('source archive whitelist excludes local private state, binaries and machine-specific helpers', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-source-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = ['src/core/module.cjs', 'src/desktop/assets/icon.ico', 'src/desktop/assets/icon.png',
    'test/example.test.cjs', 'scripts/source-archive.cjs', '.github/workflows/ci.yml',
    'README.md', 'LICENSE', '.gitignore', 'package.json', 'docs/screenshots/fixture.png',
    'agava-icon.jpg',
    'tools/node.exe', 'node_modules/example/index.js', 'release/app.exe', '.git/config', '.env', 'config.json', 'Install-hotfix.cmd',
    'src/core/config.json', 'src/runtime/runtime.json', 'src/test-secret.key', 'scripts/local-hotfix.cjs',
    'test/.env.local', 'test/trace.log', 'src/surprise.dll', 'src/stale.asar', 'docs/backup.bak'];
  for (const file of files) { const full = path.join(root, file); fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, 'synthetic fixture'); }
  const source = stageSource(root, path.join(root, '.stage'), '0.2.0');
  const staged = fs.readdirSync(source, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry =>
    path.relative(source, path.join(entry.parentPath, entry.name)).replaceAll('\\', '/')).sort();
  assert.deepEqual(staged, ['.github/workflows/ci.yml', '.gitignore', 'LICENSE', 'README.md', 'docs/screenshots/fixture.png', 'package.json',
    'scripts/source-archive.cjs', 'src/core/module.cjs', 'src/desktop/assets/icon.ico', 'src/desktop/assets/icon.png',
    'test/example.test.cjs'].sort());
  assert.equal(allowedFile('src/secret.pem'), false); assert.equal(allowedFile('scripts/local-hotfix.cjs'), false);
  assert.equal(allowedFile('agava-icon.jpg'), false);
  assert.throws(() => stageSource(root, path.join(root, '.stage'), '../other'), /Invalid source archive version/);
});
