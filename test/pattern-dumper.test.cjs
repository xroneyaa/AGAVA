'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { rewriteArchive, parseArchive, readEntry } = require('../src/core/asar.cjs');
const patterns = require('../src/core/patterns.cjs');
const dumper = require('../src/core/pattern-dumper.cjs');

function buildFixture(t, { omitStartAnchor = false, duplicateEnvAnchor = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-dumper-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const base = path.join(root, 'base.asar');
  const header = {
    files: {
      'package.json': {},
      dist: { files: { 'languageServer.js': {}, 'lsDefaults.js': {}, 'utils.js': {}, 'keybindings.js': {}, 'menu.js': {} } },
    },
  };
  // Create a minimal valid ASAR manually (rewriteArchive needs an existing archive).
  const payload = Buffer.from('placeholder');
  const json = Buffer.from(JSON.stringify(header));
  const padded = Math.ceil((json.length + 4) / 4) * 4;
  const pickle = Buffer.alloc(4 + padded);
  pickle.writeUInt32LE(padded, 0); pickle.writeUInt32LE(json.length, 4); json.copy(pickle, 8);
  const prefix = Buffer.alloc(8); prefix.writeUInt32LE(4, 0); prefix.writeUInt32LE(pickle.length, 4);
  fs.writeFileSync(base, Buffer.concat([prefix, pickle, payload]));
  const ls = `${omitStartAnchor ? '' : 'async function startLanguageServer(port, csrf, options = {}) {}\n'}const env = { ...process.env, ...loginShellEnv };${duplicateEnvAnchor ? '\nconst env = { ...process.env, ...loginShellEnv };' : ''}\n`;
  const defaults = "exports.LS_CLOUD_CODE_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';\nexports.LS_API_SERVER_URL = 'https://generativelanguage.googleapis.com';\n";
  const utils = 'function getHubWebContents(win) { return win; }\n';
  const keybindings = "hubContents?.on('before-input-event', handleBeforeInput);\n";
  const menu = "const item = { accelerator: 'CmdOrCtrl+Shift+N' };\n";
  const archivePath = path.join(root, 'resources', 'app.asar');
  fs.mkdirSync(path.dirname(archivePath), { recursive: true });
  rewriteArchive(base, archivePath, {
    'package.json': JSON.stringify({ name: 'antigravity', version: '2.41.1' }),
    'dist/languageServer.js': ls,
    'dist/lsDefaults.js': defaults,
    'dist/utils.js': utils,
    'dist/keybindings.js': keybindings,
    'dist/menu.js': menu,
  });
  return { root, archivePath };
}

test('static model scanner finds safe IDs and nearby display labels without evaluating archive code', () => {
  const models = dumper.modelsFromTexts([
    `const a = { model: 'gemini-2.5-pro', displayName: 'Gemini Pro' }; const b = 'MODEL_PLACEHOLDER_M400'; const c = 'models/gemini-2.5-flash'; const ignored = 'https://example.com/token';`,
  ]);
  assert.equal(models.some(model => model.id === 'gemini-2.5-pro' && model.labels.includes('Gemini Pro')), true);
  assert.equal(models.some(model => model.id === 'MODEL_PLACEHOLDER_M400'), true);
  assert.equal(models.some(model => model.id === 'models/gemini-2.5-flash'), true);
  assert.equal(models.some(model => model.id.includes('example.com')), false);
  assert.equal(dumper.validateGoogleModelId('--cloud_code_endpoint'), null);
  assert.equal(dumper.validateGoogleModelId('cloud_code_endpoint'), null);
  assert.equal(dumper.validateGoogleModelId('vscode-file'), null);
  assert.equal(dumper.validateGoogleModelId('status_code'), null);
});

test('static model scanner filters out CLI flags and non-model strings containing code or gas', () => {
  const models = dumper.modelsFromTexts([
    `const flags = ['--cloud_code_endpoint', 'cloud_code_url', 'exit_code', 'legacy_gas', 'vscode-app']; const ok = ['gemini-2.5-pro', 'MODEL_GOOGLE_GEMINI_2_5_FLASH'];`,
  ]);
  assert.deepEqual(models.map(item => item.id).sort(), ['MODEL_GOOGLE_GEMINI_2_5_FLASH', 'gemini-2.5-pro']);
});

test('pattern dumper reports ok/missing/ambiguous, finds candidates and writes report + draft to dumps without touching patterns.json', async t => {

  const fixture = buildFixture(t);
  const dumps = path.join(fixture.root, 'dumps');
  const workingFile = path.join(__dirname, '../src/core/patterns.json');
  const beforeWorking = fs.readFileSync(workingFile, 'utf8');
  const patternsDoc = patterns.loadEmbeddedPatterns();
  const hubText = `
    const t = chrome.i18n.getMessage("3802460563478851898");
    H.createElement(T5, { "data-testid": "settings-button" });
    "flex flex-col gap-px pt-2 px-2"
    "h-full w-full flex flex-col pb-2 bg-sidebar"
    role: "navigation"
    ref:p,...(b?{["data-sidebar-scroll-container"]:"true"}:void 0)
  `;
  const result = await dumper.dumpPatterns({ patterns: patternsDoc, archivePath: fixture.archivePath, dumpsDir: dumps, hubSourceText: hubText, hubUrl: 'fixture-hub', agavaVersion: '2.1.0' });
  assert.equal(result.summary.total, 13);
  assert.equal(result.summary.ok, 13, JSON.stringify(result.checks.filter(c => c.status !== 'ok')));
  assert.equal(result.summary.missing, 0);
  assert.equal(result.summary.ambiguous, 0);
  assert.equal(result.antigravityVersion, '2.41.1');
  assert.match(path.basename(result.reportPath), /^patterns-report-\d{4}-\d{2}-\d{2}T.*-2\.41\.1\.json$/);
  assert.match(path.basename(result.draftPath), /^patterns-draft-\d{4}-\d{2}-\d{2}T.*-2\.41\.1\.json$/);
  assert.equal(path.dirname(result.reportPath), dumps);
  assert.equal(fs.existsSync(result.reportPath), true);
  assert.equal(fs.existsSync(result.draftPath), true);
  const report = JSON.parse(fs.readFileSync(result.reportPath, 'utf8'));
  assert.equal(report.antigravityVersion, '2.41.1');
  assert.equal(report.summary.ok, 13);
  assert.ok(report.candidates.some(c => c.source === 'hub' && c.id === 'candidate-settings-testid' && c.count >= 1));
  assert.ok(report.archiveSha256.match(/^[a-f0-9]{64}$/));
  const draft = JSON.parse(fs.readFileSync(result.draftPath, 'utf8'));
  assert.equal(draft.schemaVersion, 1);
  assert.equal(draft.generatedFor.antigravityVersion, '2.41.1');
  assert.equal(patterns.validatePatternsDocument(draft).schemaVersion, 1);
  // Working patterns.json in the repo is never modified.
  assert.equal(fs.readFileSync(workingFile, 'utf8'), beforeWorking);
  assert.equal(path.dirname(workingFile), path.resolve(__dirname, '../src/core'));
  // Discover install/archive path helper accepts resources dir, install dir or app.asar file.
  const resourcesDir = path.dirname(fixture.archivePath);
  const installRoot = path.dirname(resourcesDir);
  assert.equal(dumper.resolveArchivePath(resourcesDir), fixture.archivePath);
  assert.equal(dumper.resolveArchivePath(installRoot), fixture.archivePath);
  assert.equal(dumper.resolveArchivePath(fixture.archivePath), fixture.archivePath);
});

test('pattern dumper marks missing and ambiguous anchors without overwriting the working file', async t => {
  const fixture = buildFixture(t, { omitStartAnchor: true, duplicateEnvAnchor: true });
  const dumps = path.join(fixture.root, 'dumps');
  const result = await dumper.dumpPatterns({
    patterns: patterns.loadEmbeddedPatterns(), archivePath: fixture.archivePath, dumpsDir: dumps,
    hubSourceText: '', hubUrl: null, agavaVersion: '2.1.0',
  });
  const start = result.checks.find(c => c.id === 'start-language-server');
  const env = result.checks.find(c => c.id === 'login-shell-env');
  assert.equal(start.status, 'missing');
  assert.equal(start.count, 0);
  assert.equal(env.status, 'ambiguous');
  assert.equal(env.count, 2);
  assert.equal(result.summary.missing >= 1, true);
  assert.equal(result.summary.ambiguous >= 1, true);
  // DOM checks are skipped when hub source is unavailable and reported in notes.
  assert.ok(result.checks.every(check => check.kind === 'appAsar'));
  assert.ok(result.notes.some(note => /Hub/i.test(note)));
  // Missing archive fails explicitly.
  await assert.rejects(() => dumper.dumpPatterns({ archivePath: path.join(fixture.root, 'missing.asar'), dumpsDir: dumps }), /not found/);
  // CLI arg parser accepts manual path and dump dir.
  const args = dumper.parseCliArgs(['--app-asar', 'C:/x/app.asar', '--dumps', 'D:/dumps', '--json']);
  assert.equal(args.archivePath, 'C:/x/app.asar');
  assert.equal(args.dumpsDir, 'D:/dumps');
  assert.equal(args.json, true);
});

test('pattern dumper CLI runs as a module entry point with --app-asar and writes dumps', async t => {
  const fixture = buildFixture(t);
  const dumps = path.join(fixture.root, 'dumps-cli');
  const { spawnSync } = require('node:child_process');
  const run = spawnSync(process.execPath, [path.join(__dirname, '../src/core/pattern-dumper.cjs'), '--app-asar', fixture.archivePath, '--dumps', dumps, '--json'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const parsed = JSON.parse(run.stdout);
  assert.equal(parsed.antigravityVersion, '2.41.1');
  assert.equal(parsed.summary.total, 13);
  assert.equal(fs.existsSync(parsed.reportPath), true);
  assert.equal(fs.existsSync(parsed.draftPath), true);
  const archive = parseArchive(fixture.archivePath);
  assert.match(readEntry(archive, 'package.json').toString('utf8'), /2\.41\.1/);
});



