'use strict';

// Pattern/anchor dumper: scans a target Antigravity app.asar (and, when
// available, the loopback hub bundle) against patterns.json, reports
// ok/missing/ambiguous statuses and writes a report + draft patterns.json to
// dumps/ with timestamp and Antigravity version. It never overwrites the
// working patterns.json.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const { parseArchive, readEntry } = require('./asar.cjs');
const archiveFs = require('./archive-fs.cjs');
const patternsModule = require('./patterns.cjs');
const dataDirs = require('./data-dir.cjs');

const MAX_ENTRY_BYTES = 16 * 1024 * 1024;
const MAX_CANDIDATES = 12;
const HUB_FETCH_TIMEOUT_MS = 4000;

function countMatches(text, regex) {
  const safe = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`);
  let count = 0;
  let firstIndex = -1;
  let match;
  while ((match = safe.exec(text)) !== null) {
    if (count === 0) firstIndex = match.index;
    count++;
    if (match[0].length === 0) safe.lastIndex++;
    if (count > 100000) break;
  }
  return { count, firstIndex };
}

function statusFor(count, expect) {
  if (count === expect) return 'ok';
  if (count === 0) return 'missing';
  return 'ambiguous';
}

function resolveArchivePath(input) {
  if (!input) return null;
  const resolved = path.resolve(input);
  let stat = null;
  try { stat = archiveFs.statSync(resolved); } catch { stat = null; }
  if (stat && stat.isFile()) {
    if (path.basename(resolved).toLowerCase() === 'app.asar') return resolved;
    const sibling = path.join(path.dirname(resolved), 'app.asar');
    if (archiveFs.existsSync(sibling)) return sibling;
    return resolved;
  }
  if (stat && stat.isDirectory()) {
    const direct = path.join(resolved, 'resources', 'app.asar');
    if (archiveFs.existsSync(direct)) return direct;
    const nested = path.join(resolved, 'app.asar');
    if (archiveFs.existsSync(nested)) return nested;
    return direct;
  }
  // Non-existent path: treat as install directory unless it already ends with app.asar.
  if (path.basename(resolved).toLowerCase() === 'app.asar') return resolved;
  const direct = path.join(resolved, 'resources', 'app.asar');
  const nested = path.join(resolved, 'app.asar');
  if (archiveFs.existsSync(direct)) return direct;
  if (archiveFs.existsSync(nested)) return nested;
  return direct;
}

function discoverInstallDir() {
  const root = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const candidates = [path.join(root, 'Programs', 'Antigravity'), path.join(root, 'Programs', 'antigravity')];
  return candidates.find(candidate => archiveFs.existsSync(path.join(candidate, 'resources', 'app.asar'))) || '';
}

function discoverArchivePath(installDir) {
  if (installDir) return resolveArchivePath(installDir);
  const discovered = discoverInstallDir();
  if (discovered) return resolveArchivePath(discovered);
  return null;
}

function readArchiveEntries(archivePath) {
  const archive = parseArchive(archivePath);
  const cache = new Map();
  const readText = name => {
    if (cache.has(name)) return cache.get(name);
    let text = null;
    try {
      let current = archive.header;
      for (const part of name.split('/')) { current = current.files?.[part]; if (!current) break; }
      if (current && !current.unpacked && !current.link && !current.files && Number(current.size) <= MAX_ENTRY_BYTES) {
        text = readEntry(archive, name).toString('utf8');
      }
    } catch { text = null; }
    cache.set(name, text);
    return text;
  };
  return { archive, readText };
}

function candidateSnippet(text, index) {
  if (index < 0) return '';
  const start = Math.max(0, index - 160);
  return text.slice(start, index + 360).replace(/\s+/g, ' ').trim().slice(0, 520);
}

function findHubUrl(options = {}) {
  if (options.hubUrl) return options.hubUrl;
  if (options.hubSourceText) return null;
  const logFile = options.hostLogFile || path.join(process.env.APPDATA || '', 'Antigravity', 'logs', 'main.log');
  try {
    if (!fs.existsSync(logFile)) return null;
    const stat = fs.statSync(logFile);
    const readSize = Math.min(stat.size, 512 * 1024);
    const fd = fs.openSync(logFile, 'r');
    const buffer = Buffer.alloc(readSize);
    try { fs.readSync(fd, buffer, 0, readSize, stat.size - readSize); } finally { fs.closeSync(fd); }
    const text = buffer.toString('utf8');
    const matches = [...text.matchAll(/Local:\s+(https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/)/g)];
    if (matches.length) return matches[matches.length - 1][1];
  } catch { /* hub is optional */ }
  return null;
}

function fetchText(url, timeoutMs = HUB_FETCH_TIMEOUT_MS, maxBytes = MAX_ENTRY_BYTES) {
  return new Promise(resolve => {
    let settled = false;
    const done = value => { if (!settled) { settled = true; resolve(value); } };
    let parsed;
    try { parsed = new URL(url); } catch { done(null); return; }
    if (!/^https?:$/.test(parsed.protocol) || !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(parsed.hostname)) { done(null); return; }
    const client = parsed.protocol === 'https:' ? https : http;
    const request = client.get(parsed, { timeout: timeoutMs }, response => {
      if ((response.statusCode || 0) !== 200) { response.resume(); done(null); return; }
      const chunks = [];
      let total = 0;
      response.on('data', chunk => {
        total += chunk.length;
        if (total > maxBytes) { request.destroy(); done(null); return; }
        chunks.push(chunk);
      });
      response.on('end', () => done(Buffer.concat(chunks).toString('utf8')));
      response.on('error', () => done(null));
    });
    request.on('timeout', () => { request.destroy(); done(null); });
    request.on('error', () => done(null));
  });
}

function hubAssetUrls(html, baseUrl) {
  const urls = [];
  for (const match of String(html || '').matchAll(/<script[^>]+src=["']([^"']+\.js[^"']*)["']/gi)) {
    try { urls.push(new URL(match[1], baseUrl).toString()); } catch { /* ignore */ }
  }
  return urls.slice(0, 8);
}

async function loadHubSource(options = {}) {
  if (typeof options.hubSourceText === 'string') {
    return { url: options.hubUrl || 'provided', text: options.hubSourceText, notes: ['Hub source provided by caller.'] };
  }
  const url = findHubUrl(options);
  if (!url) return { url: null, text: null, notes: ['Hub page URL was not found; DOM anchors were checked against app.asar only.'] };
  const html = await fetchText(url, options.hubTimeoutMs || HUB_FETCH_TIMEOUT_MS);
  if (!html) return { url, text: null, notes: [`Hub page ${url} was not reachable; DOM anchors were checked against app.asar only.`] };
  const inline = String(html).replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '');
  const scripts = [];
  for (const asset of hubAssetUrls(html, url)) {
    const text = await fetchText(asset, options.hubTimeoutMs || HUB_FETCH_TIMEOUT_MS);
    if (text) scripts.push(text);
  }
  const text = [inline, ...scripts].join('\n');
  const notes = [`Hub source loaded from ${url} (${scripts.length} script asset(s), ${text.length} chars).`];
  return { url, text: text.length > 64 ? text : null, notes };
}

function checkAnchors(patterns, entries) {
  const results = [];
  for (const anchor of patterns.appAsar.anchors) {
    const text = entries.readText(anchor.file);
    if (text === null) {
      results.push({ kind: 'appAsar', id: anchor.id, file: anchor.file, type: anchor.type, status: 'missing', count: 0, expected: anchor.expect, error: 'File was not found or is unpacked.' });
      continue;
    }
    let count = 0;
    let firstIndex = -1;
    try {
      if (anchor.type === 'literal') {
        count = text.split(anchor.value).length - 1;
        firstIndex = text.indexOf(anchor.value);
      } else {
        const found = countMatches(text, new RegExp(anchor.value, anchor.flags || ''));
        count = found.count; firstIndex = found.firstIndex;
      }
    } catch (error) {
      results.push({ kind: 'appAsar', id: anchor.id, file: anchor.file, type: anchor.type, status: 'missing', count: 0, expected: anchor.expect, error: error.message });
      continue;
    }
    const entry = { kind: 'appAsar', id: anchor.id, file: anchor.file, type: anchor.type, status: statusFor(count, anchor.expect), count, expected: anchor.expect };
    if (count > 0 && count !== anchor.expect) entry.snippet = candidateSnippet(text, firstIndex);
    results.push(entry);
  }
  return results;
}

function checkDomPatterns(patterns, hubText) {
  if (!hubText) return [];
  const results = [];
  for (const pattern of patterns.ui.domPatterns) {
    const found = countMatches(hubText, new RegExp(pattern.regex, pattern.flags || 'g'));
    const status = statusFor(found.count, pattern.expect);
    const entry = { kind: 'dom', id: pattern.id, status, count: found.count, expected: pattern.expect };
    if (status === 'ambiguous') entry.snippet = candidateSnippet(hubText, found.firstIndex);
    results.push(entry);
  }
  return results;
}

function scanCandidates(patterns, entries, hubText) {
  const results = [];
  for (const signal of patterns.ui.candidateSignals) {
    for (const source of signal.files) {
      const text = source === 'hub' ? hubText : null;
      if (source === 'hub') {
        if (!text) continue;
        const found = countMatches(text, new RegExp(signal.regex, signal.flags || 'g'));
        if (found.count === 0) continue;
        const samples = [];
        const regex = new RegExp(signal.regex, signal.flags.includes('g') ? signal.flags : `${signal.flags}g`);
        let match; let seen = 0;
        while ((match = regex.exec(text)) !== null && samples.length < MAX_CANDIDATES) {
          const snippet = candidateSnippet(text, match.index);
          if (snippet && !samples.includes(snippet)) samples.push(snippet);
          seen++;
          if (match[0].length === 0) regex.lastIndex++;
          if (seen > 2000) break;
        }
        results.push({ source: 'hub', id: signal.id, count: found.count, candidates: samples });
      } else {
        for (const anchor of patterns.appAsar.anchors) {
          const entryText = entries.readText(anchor.file);
          if (!entryText) continue;
          const found = countMatches(entryText, new RegExp(signal.regex, signal.flags || 'g'));
          if (found.count > 0) {
            results.push({ source: 'appAsar', file: anchor.file, id: signal.id, count: found.count,
              candidates: [candidateSnippet(entryText, found.firstIndex)] });
          }
        }
      }
    }
  }
  return results;
}

const GOOGLE_MODEL_ID = /^(?:projects\/[A-Za-z0-9._-]+\/models\/[A-Za-z0-9._-]+|models\/(?:gemini-\d[A-Za-z0-9._-]*|gemini-(?:pro|flash|ultra|exp|nano|lite|thinking)[A-Za-z0-9._-]*|MODEL_(?:PLACEHOLDER_M\d+|GOOGLE_[A-Z0-9_]+|GEMINI_[A-Z0-9_]+|CLAUDE_[A-Z0-9_]+|OPENAI_[A-Z0-9_]+))|gemini-\d[A-Za-z0-9._-]*|gemini-(?:pro|flash|ultra|exp|nano|lite|thinking)[A-Za-z0-9._-]*|MODEL_(?:PLACEHOLDER_M\d+|GOOGLE_[A-Z0-9_]+|GEMINI_[A-Z0-9_]+|CLAUDE_[A-Z0-9_]+|OPENAI_[A-Z0-9_]+))$/i;

function validateGoogleModelId(value) {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  if (!id || id.length > 300 || id.startsWith('-') || id.includes('..') || /[\x00-\x20\x7f]/.test(id)) return null;
  return GOOGLE_MODEL_ID.test(id) ? id : null;
}

function modelsFromTexts(texts) {
  const found = new Map();
  const add = (rawId, label = '') => {
    const id = validateGoogleModelId(rawId);
    if (!id) return;
    const safeLabel = typeof label === 'string' && label.length <= 160 && !/[\x00-\x1f\x7f]/.test(label) ? label.trim() : '';
    const old = found.get(id) || { id, labels: [] };
    if (safeLabel && !old.labels.includes(safeLabel) && old.labels.length < 8) old.labels.push(safeLabel);
    found.set(id, old);
  };
  for (const text of texts) {
    const literal = /["'`]((?:projects\/[A-Za-z0-9._-]+\/models\/[A-Za-z0-9._-]+|models\/(?:gemini-\d[A-Za-z0-9._-]*|gemini-(?:pro|flash|ultra|exp|nano|lite|thinking)[A-Za-z0-9._-]*|MODEL_(?:PLACEHOLDER_M\d+|GOOGLE_[A-Z0-9_]+|GEMINI_[A-Z0-9_]+|CLAUDE_[A-Z0-9_]+|OPENAI_[A-Z0-9_]+))|gemini-\d[A-Za-z0-9._-]*|gemini-(?:pro|flash|ultra|exp|nano|lite|thinking)[A-Za-z0-9._-]*|MODEL_(?:PLACEHOLDER_M\d+|GOOGLE_[A-Z0-9_]+|GEMINI_[A-Z0-9_]+|CLAUDE_[A-Z0-9_]+|OPENAI_[A-Z0-9_]+)))["'`]/gi;
    let match;
    while ((match = literal.exec(text)) !== null) {
      const nearby = text.slice(Math.max(0, match.index - 500), Math.min(text.length, match.index + match[0].length + 500));
      const labels = [...nearby.matchAll(/(?:displayName|display_name|label|name)\s*[:=]\s*["'`]([^"'`\r\n]{1,160})["'`]/gi)].map(item => item[1]);
      add(match[1], labels[0] || '');
    }
  }
  return [...found.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function staticModelTexts(entries) {
  const texts = [];
  const files = [];
  const walk = (node, prefix = '') => {
    for (const [name, child] of Object.entries(node?.files || {})) {
      const entry = prefix ? `${prefix}/${name}` : name;
      if (child.files) walk(child, entry);
      else if (!child.unpacked && !child.link && /\.(?:js|cjs|mjs|json)$/i.test(entry) && Number(child.size) <= MAX_ENTRY_BYTES) {
        const text = entries.readText(entry);
        if (text) { texts.push(text); files.push(entry); }
      }
    }
  };
  walk(entries.archive.header);
  return { texts, files };
}

function buildDraft(patterns, checks, antigravityVersion) {
  const draft = JSON.parse(JSON.stringify(patterns));
  draft.version = patterns.version;
  draft.updatedAt = new Date().toISOString();
  draft.generatedFor = { antigravityVersion: antigravityVersion || null, generatedAt: new Date().toISOString() };
  const statusById = new Map();
  for (const check of checks) if (check.kind === 'appAsar') statusById.set(check.id, check);
  for (const anchor of draft.appAsar.anchors) {
    const status = statusById.get(anchor.id);
    if (status && status.status !== 'ok') anchor.lastStatus = status.status;
    else delete anchor.lastStatus;
  }
  return draft;
}

function formatStamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-');
}

function sanitizeVersion(value) {
  return String(value || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 40) || 'unknown';
}

async function dumpPatterns(options = {}) {
  const directory = options.dumpsDir || dataDirs.dumpsDir();
  const patternsSource = options.patterns || patternsModule.loadEmbeddedPatterns();
  const patterns = patternsModule.validatePatternsDocument(patternsSource);
  const archivePath = options.archivePath ? path.resolve(options.archivePath) : discoverArchivePath(options.installDir);
  if (!archivePath || !archiveFs.existsSync(archivePath)) {
    throw new Error(`Antigravity app.asar was not found${options.installDir ? ` at ${archivePath}` : ''}.`);
  }
  const entries = readArchiveEntries(archivePath);
  let manifest = {};
  let version = null;
  try {
    const manifestText = entries.readText(patterns.appAsar.packageJson);
    if (manifestText) manifest = JSON.parse(manifestText);
    version = typeof manifest.version === 'string' ? manifest.version : null;
  } catch { /* version stays unknown */ }
  const modelScan = staticModelTexts(entries);
  const models = modelsFromTexts(modelScan.texts);
  const hub = await loadHubSource(options);
  const checks = [...checkAnchors(patterns, entries), ...checkDomPatterns(patterns, hub.text)];
  const candidates = scanCandidates(patterns, entries, hub.text);
  const summary = {
    total: checks.length,
    ok: checks.filter(item => item.status === 'ok').length,
    missing: checks.filter(item => item.status === 'missing').length,
    ambiguous: checks.filter(item => item.status === 'ambiguous').length,
  };
  const generatedAt = new Date();
  const stamp = formatStamp(generatedAt);
  const versionTag = sanitizeVersion(version);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const reportName = `patterns-report-${stamp}-${versionTag}.json`;
  const draftName = `patterns-draft-${stamp}-${versionTag}.json`;
  const reportPath = path.join(directory, reportName);
  const draftPath = path.join(directory, draftName);
  const report = {
    schemaVersion: 1,
    generatedAt: generatedAt.toISOString(),
    agavaVersion: options.agavaVersion || null,
    antigravityVersion: version,
    manifestName: typeof manifest.name === 'string' ? manifest.name : null,
    archivePath,
    archiveSha256: crypto.createHash('sha256').update(archiveFs.readFileSync(archivePath)).digest('hex'),
    patternsVersion: patterns.version,
    patternsSchemaVersion: patterns.schemaVersion,
    hubUrl: hub.url,
    notes: hub.notes,
    summary,
    checks,
    candidates,
    models,
    modelSourceFiles: modelScan.files.length,
    draftPath,
    draftFileName: draftName,
  };
  const draft = buildDraft(patterns, checks, version);
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  fs.writeFileSync(draftPath, JSON.stringify(draft, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  return {
    reportPath, draftPath, reportFileName: reportName, draftFileName: draftName,
    antigravityVersion: version, archivePath, summary, checks, candidates, notes: hub.notes,
    patternsVersion: patterns.version, schemaVersion: patterns.schemaVersion, models, modelSourceFiles: modelScan.files.length,
  };
}

function parseCliArgs(argv) {
  const result = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--install' && argv[i + 1]) { result.installDir = argv[++i]; }
    else if (arg === '--app-asar' && argv[i + 1]) { result.archivePath = argv[++i]; }
    else if (arg === '--dumps' && argv[i + 1]) { result.dumpsDir = argv[++i]; }
    else if (arg === '--hub-url' && argv[i + 1]) { result.hubUrl = argv[++i]; }
    else if (arg === '--patterns' && argv[i + 1]) { result.patternsFile = argv[++i]; }
    else if (arg === '--json') { result.json = true; }
  }
  return result;
}

if (require.main === module) {
  (async () => {
    try {
      const args = parseCliArgs(process.argv.slice(2));
      const options = { installDir: args.installDir, archivePath: args.archivePath, dumpsDir: args.dumpsDir, hubUrl: args.hubUrl };
      if (args.patternsFile) options.patterns = JSON.parse(fs.readFileSync(args.patternsFile, 'utf8'));
      const result = await dumpPatterns(options);
      if (args.json) console.log(JSON.stringify(result, null, 2));
      else {
        console.log(`Patterns dump for Antigravity ${result.antigravityVersion || 'unknown'}`);
        console.log(`Archive: ${result.archivePath}`);
        console.log(`Summary: ok=${result.summary.ok} missing=${result.summary.missing} ambiguous=${result.summary.ambiguous} (total ${result.summary.total})`);
        for (const check of result.checks) console.log(`  [${check.status}] ${check.kind}:${check.id} (${check.count}/${check.expected})${check.file ? ` ${check.file}` : ''}`);
        console.log(`Report: ${result.reportPath}`);
        console.log(`Draft:  ${result.draftPath}`);
      }
    } catch (error) {
      console.error(`Pattern dump failed: ${error && error.message ? error.message : error}`);
      process.exitCode = 1;
    }
  })();
}

module.exports = {
  dumpPatterns,
  validateGoogleModelId,
  modelsFromTexts,
  discoverInstallDir,
  discoverArchivePath,
  resolveArchivePath,
  findHubUrl,
  loadHubSource,
  checkAnchors,
  checkDomPatterns,
  scanCandidates,
  countMatches,
  statusFor,
  parseCliArgs,
};
