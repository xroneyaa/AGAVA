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
const nativeModelsModule = require('./native-models.cjs');

const MAX_ENTRY_BYTES = 16 * 1024 * 1024;
const MAX_HUB_BYTES = 32 * 1024 * 1024;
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
  if (typeof options.hubFilePath === 'string' && options.hubFilePath) {
    const filePath = path.resolve(options.hubFilePath);
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_HUB_BYTES) {
      throw new Error('Hub bundle file is invalid or exceeds size limit: ' + filePath);
    }
    const text = fs.readFileSync(filePath, 'utf8');
    return { url: 'file://' + filePath, text, notes: ['Hub source read read-only from local file ' + filePath + ' (' + text.length + ' chars).'] };
  }
  const url = findHubUrl(options);
  if (!url) return { url: null, text: null, notes: ['Hub page URL was not found; DOM anchors were checked against app.asar only.'] };
  const html = await fetchText(url, options.hubTimeoutMs || HUB_FETCH_TIMEOUT_MS, 2 * 1024 * 1024);
  if (!html) return { url, text: null, notes: [`Hub page ${url} was not reachable; DOM anchors were checked against app.asar only.`] };
  const inline = String(html).replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '');
  const scripts = [];
  for (const asset of hubAssetUrls(html, url)) {
    const text = await fetchText(asset, options.hubTimeoutMs || HUB_FETCH_TIMEOUT_MS, MAX_HUB_BYTES);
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

function checkHubPatterns(patterns, hubText) {
  if (!hubText || !Array.isArray(patterns.ui.hubPatterns) || !patterns.ui.hubPatterns.length) return [];
  const results = [];
  for (const pattern of patterns.ui.hubPatterns) {
    const found = countMatches(hubText, new RegExp(pattern.regex, pattern.flags || 'g'));
    const status = statusFor(found.count, pattern.expect);
    const entry = { kind: 'hub', id: pattern.id, status, count: found.count, expected: pattern.expect, pattern: pattern.regex };
    if (status !== 'ok') {
      entry.snippet = found.firstIndex >= 0 ? candidateSnippet(hubText, found.firstIndex) : '';
      if (!entry.snippet) {
        const keyword = String(pattern.regex).match(/[A-Za-z][A-Za-z0-9_.-]{7,}/);
        if (keyword) {
          const ki = hubText.indexOf(keyword[0]);
          if (ki >= 0) entry.snippet = candidateSnippet(hubText, ki);
        }
      }
    }
    results.push(entry);
  }
  return results;
}

function summarizeStatusList(list) {
  const required = list.filter(item => item.optional !== true);
  const optional = list.filter(item => item.optional === true);
  return {
    total: required.length,
    ok: required.filter(item => item.status === 'ok').length,
    missing: required.filter(item => item.status === 'missing').length,
    ambiguous: required.filter(item => item.status === 'ambiguous').length,
    optionalTotal: optional.length,
    optionalOk: optional.filter(item => item.status === 'ok').length,
    optionalAbsent: optional.filter(item => item.status !== 'ok').length,
  };
}

function checkHubPatchResolvers(hubText) {
  const out = {
    checks: [],
    summary: { total: 0, ok: 0, missing: 0, ambiguous: 0 },
    resolvedSymbols: { menu: null, contextUsage: null },
    dryRun: null,
  };
  if (!hubText || typeof hubText !== 'string') return out;

  const modelMenuPatch = require('./patches/model-menu-patch.cjs');
  const contextUsagePatch = require('./patches/context-usage-patch.cjs');
  const hubPatcher = require('./hub-bundle-patcher.cjs');

  function pushCheck(entry) {
    out.checks.push(entry);
  }
  const ID_PAT = '[A-Za-z_$][\\w$]{0,29}';

  // 1. Model menu symbol resolver + exact patch anchors
  let menuRes = null;
  try {
    menuRes = modelMenuPatch.resolveMenuSymbols(hubText);
  } catch (err) {
    const msg = String((err && err.message) || err);
    const snippets = [];
    for (const lit of modelMenuPatch.MODEL_MENU_ANCHORS.semanticLiterals) {
      const cleanLit = lit.replace(/^"|"$/g, '');
      const idx = hubText.indexOf(cleanLit);
      if (idx >= 0) snippets.push(candidateSnippet(hubText, idx));
    }
    pushCheck({
      kind: 'hubPatch', patch: 'model-menu', id: 'resolveMenuSymbols',
      status: 'missing', count: 0, expected: 1,
      error: msg, snippet: snippets.join(' || ').slice(0, 700),
    });
  }
  if (menuRes) {
    const menuKeys = ['I', 'uX', 'vX', 'EOc', 'BX', 'Pl', 'Sl', 'ij', 'J', 'SM', 'WM', 'QBd', '$M', 'ZM', 'RM', 'MBd', 'zX', 'RBd', 'cy', 'wOc', 'pX', 'ReactDOM', 'pCb'];
    out.resolvedSymbols.menu = {};
    for (const k of menuKeys) {
      const val = menuRes[k];
      const ok = typeof val === 'string' && val.length > 0;
      out.resolvedSymbols.menu[k] = ok ? val : null;
      pushCheck({
        kind: 'hubPatch', patch: 'model-menu', id: 'symbol:' + k,
        status: ok ? 'ok' : 'missing', count: ok ? 1 : 0, expected: 1,
        symbol: ok ? val : null,
        snippet: ok ? '' : 'Identifier for ' + k + ' was not resolved from semantic literals',
      });
    }

      const menuAnchors = [
      { id: 'vX-full-slice', value: menuRes.vXFullSlice, required: true },
      { id: 'wOc-full-slice', value: menuRes.wOcFullSlice, required: true },
      { id: 'VBd-then-anchor', value: menuRes.vbdAnchor, required: true },
      { id: 'IIFE-anchor', value: menuRes.iifeAnchor, required: true },
      { id: 'selector-modelOptions-prepare', re: new RegExp('modelOptions:(' + ID_PAT + ')\\.modelOptions,selectedModel:\\1\\.selectedModel,', 'g'), required: false },
      { id: 'rpc-sorts-grouped-prepare', re: new RegExp('(' + ID_PAT + ')=(' + ID_PAT + ')\\((' + ID_PAT + ')\\.modelSorts\\),(' + ID_PAT + ')=\\3\\.groupedModels\\?\\?\\3\\.userStatus\\?\\.cascadeModelConfigData\\?\\.groupedModels,', 'g'), required: false },
      { id: 'stock-effort-side-offset', re: /side:"right",align:"start",className:"min-w-40 max-w-60"/g, required: false },
      { id: 'qBd-trigger-display', re: new RegExp('chrome\\.i18n\\.getMessage\\("8769321861848199692"\\)', 'g'), required: false },
      { id: 'XBd-hide-upgrade', re: new RegExp(ID_PAT + '=chrome\\.i18n\\.getMessage\\("8658516442183101445"\\);return\\s+' + ID_PAT + '\\|\\|' + ID_PAT + '\\|\\|' + ID_PAT + '\\|\\|' + ID_PAT + '\\|\\|' + ID_PAT + '\\?', 'g'), required: true },
    ];
    for (const item of menuAnchors) {
      let count = 0;
      let firstIndex = -1;
      if (item.value) {
        count = hubText.split(item.value).length - 1;
        firstIndex = hubText.indexOf(item.value);
      } else {
        const m = countMatches(hubText, item.re);
        count = m.count;
        firstIndex = m.firstIndex;
      }
      pushCheck({
        kind: 'hubPatch', patch: 'model-menu', id: 'anchor:' + item.id,
        status: statusFor(count, 1), count, expected: 1,
        optional: !item.required,
        snippet: firstIndex >= 0 ? candidateSnippet(hubText, firstIndex) : '',
      });
    }

    const condAnchorRe = new RegExp('chrome\\.i18n\\.getMessage\\("8658516442183101445"\\);return\\s+(' + ID_PAT + ')\\|\\|(' + ID_PAT + ')\\|\\|(' + ID_PAT + ')\\|\\|(' + ID_PAT + ')\\|\\|(' + ID_PAT + ')\\?', 'g');
    const condM = condAnchorRe.exec(hubText);
    if (condM) {
      const condPat = condM.slice(1, 6).map(escapeRe).join('\\|\\|');
      const orchFooterRe = new RegExp(
        'return ' + condPat + '\\?(' + ID_PAT + ')\\.createElement\\("div",\\{className:"flex flex-col shrink-0"\\},\\(' + condPat + '\\)&&\\1\\.createElement\\(' + escapeRe(menuRes.WM) + ',null\\),\\1\\.createElement\\("div",\\{className:"flex flex-col gap-0\\.5"\\},' + escapeRe(condM[1]) + ','
      );
      const f = countMatches(hubText, orchFooterRe);
      pushCheck({
        kind: 'hubPatch', patch: 'model-menu', id: 'anchor:XBd-orchestrator-footer',
        status: statusFor(f.count, 1), count: f.count, expected: 1,
        snippet: f.firstIndex >= 0 ? candidateSnippet(hubText, f.firstIndex) : '',
      });
    } else {
      pushCheck({
        kind: 'hubPatch', patch: 'model-menu', id: 'anchor:XBd-orchestrator-footer',
        status: 'missing', count: 0, expected: 1,
        snippet: 'XBd footer condition anchor missing',
      });
    }
  }

  // 2. Context usage symbol resolver + anchors
  let ctxRes = null;
  try {
    ctxRes = contextUsagePatch.resolveContextUsageSymbols(hubText);
  } catch (err) {
    const msg = String((err && err.message) || err);
    const snippets = [];
    for (const lit of contextUsagePatch.CONTEXT_USAGE_ANCHORS.semanticLiterals) {
      const idx = hubText.indexOf(lit);
      if (idx >= 0) snippets.push(candidateSnippet(hubText, idx));
    }
    pushCheck({
      kind: 'hubPatch', patch: 'context-usage', id: 'resolveContextUsageSymbols',
      status: 'missing', count: 0, expected: 1,
      error: msg, snippet: snippets.join(' || ').slice(0, 700),
    });
  }
  if (ctxRes) {
    const ctxKeys = ['I', 'summaryComp', 'quotaComp', 'popoverFn', 'usageHookFn', 'getConvStore', 'useConvSelector', 'formatTokens', 'normalizeQuotaScope', 'quotaApi', 'formatQuotaWindow', 'useModelSelector', 'modelEnum'];
    out.resolvedSymbols.contextUsage = {};
    for (const k of ctxKeys) {
      const val = ctxRes[k];
      const ok = typeof val === 'string' && val.length > 0;
      out.resolvedSymbols.contextUsage[k] = ok ? val : null;
      pushCheck({
        kind: 'hubPatch', patch: 'context-usage', id: 'symbol:' + k,
        status: ok ? 'ok' : 'missing', count: ok ? 1 : 0, expected: 1,
        symbol: ok ? val : null,
        snippet: ok ? '' : 'Identifier for ' + k + ' was not resolved',
      });
    }
    const vuRe = new RegExp('("data-testid":"model-selector-view-usage"[\\s\\S]{0,400}?)(' + escapeRe(ctxRes.I) + ')\\.createElement\\((' + '[A-Za-z_$][\\w$]{0,29}' + '),\\{side:"right",align:"start",className:"w-80 max-h-80"\\},\\2\\.createElement\\(([A-Za-z_$][\\w$]{0,29}),\\{upgrade:([A-Za-z_$][\\w$]{0,29})\\}\\)\\)', 'g');
    const vu = countMatches(hubText, vuRe);
    pushCheck({
      kind: 'hubPatch', patch: 'context-usage', id: 'anchor:view-usage-extended',
      status: statusFor(vu.count, 1), count: vu.count, expected: 1, optional: true,
      snippet: vu.firstIndex >= 0 ? candidateSnippet(hubText, vu.firstIndex) : '',
    });
    const popScroll = countMatches(hubText, /className:"w-80 !p-0",scrollable:!0,"data-testid":"context-usage-popover"/g);
    pushCheck({
      kind: 'hubPatch', patch: 'context-usage', id: 'anchor:popover-scrollable-clamp',
      status: statusFor(popScroll.count, 1), count: popScroll.count, expected: 1, optional: true,
      snippet: popScroll.firstIndex >= 0 ? candidateSnippet(hubText, popScroll.firstIndex) : '',
    });
    const delCascade = countMatches(hubText, new RegExp('deleteCascadeTrajectory:async\\s+' + ID_PAT + '=>' + ID_PAT + '\\(async\\s+' + ID_PAT + '=>\\{', 'g'));
    pushCheck({
      kind: 'hubPatch', patch: 'context-usage', id: 'anchor:delete-cascade-trajectory',
      status: statusFor(delCascade.count, 1), count: delCascade.count, expected: 1, optional: true,
      snippet: delCascade.firstIndex >= 0 ? candidateSnippet(hubText, delCascade.firstIndex) : '',
    });
    const qgFilter = countMatches(hubText, new RegExp('(' + ID_PAT + ')=\\1\\?\\.filter\\((' + ID_PAT + ')=>\\2\\.buckets&&\\2\\.buckets\\.length>0\\|\\|!!\\2\\.description\\?\\.trim\\(\\)\\)\\?\\?\\[\\];', 'g'));
    pushCheck({
      kind: 'hubPatch', patch: 'context-usage', id: 'anchor:quota-groups-filter',
      status: statusFor(qgFilter.count, 1), count: qgFilter.count, expected: 1, optional: true,
      snippet: qgFilter.firstIndex >= 0 ? candidateSnippet(hubText, qgFilter.firstIndex) : '',
    });
    const pi = countMatches(hubText, new RegExp(escapeRe(ctxRes.popoverInnerTarget), 'g'));
    pushCheck({
      kind: 'hubPatch', patch: 'context-usage', id: 'anchor:popover-inner-target',
      status: statusFor(pi.count, 1), count: pi.count, expected: 1,
      snippet: pi.firstIndex >= 0 ? candidateSnippet(hubText, pi.firstIndex) : '',
    });
  }

  // 3. Full dry-run through patchHubMainJsDetailed (includes vm.Script + independent fail-safe verification)
  try {
    const dry = hubPatcher.patchHubMainJsDetailed(hubText);
    const st = dry && dry.patchStatus ? dry.patchStatus : { menu: 'fallback', contextUsage: 'fallback', reason: 'no-status' };
    const bothActive = st.menu === 'active' && st.contextUsage === 'active';
    out.dryRun = {
      menu: st.menu,
      contextUsage: st.contextUsage,
      reason: st.reason || null,
      syntaxValid: bothActive && dry.code.length > hubText.length,
    };
  } catch (err) {
    out.dryRun = { menu: 'fallback', contextUsage: 'fallback', reason: String((err && err.message) || err), syntaxValid: false };
  }

  out.summary = summarizeStatusList(out.checks);
  return out;
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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
  const hubChecks = checkHubPatterns(patterns, hub.text);
  const hubPatchRes = checkHubPatchResolvers(hub.text);
  const hubPatchChecks = hubPatchRes.checks;
  const hubPatchSummary = hubPatchRes.summary;
  const candidates = scanCandidates(patterns, entries, hub.text);
  const cachePath = options.nativeModelsCachePath || path.join(dataDirs.runtimeDir(), 'native-models-cache.json');
  const cachedNative = nativeModelsModule.loadNativeModelCache(cachePath);
  const mainJsNative = nativeModelsModule.extractNativeModelsFromMainJs(hub.text || '');
  const nativeModels = nativeModelsModule.mergeNativeCatalog({
    liveModels: cachedNative?.models || [],
    cachedModels: mainJsNative,
    fallbackModels: [],
  });
  const nativeModelsSummary = {
    count: nativeModels.length,
    source: cachedNative?.models?.length ? (cachedNative.source || 'cache') : (mainJsNative.length ? 'main-js' : 'none'),
    antigravityVersion: cachedNative?.antigravityVersion || version || null,
  };
  const summary = {
    total: checks.length,
    ok: checks.filter(item => item.status === 'ok').length,
    missing: checks.filter(item => item.status === 'missing').length,
    ambiguous: checks.filter(item => item.status === 'ambiguous').length,
  };
  const hubSummary = {
    total: hubChecks.length,
    ok: hubChecks.filter(item => item.status === 'ok').length,
    missing: hubChecks.filter(item => item.status === 'missing').length,
    ambiguous: hubChecks.filter(item => item.status === 'ambiguous').length,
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
    hubSummary,
    hubChecks,
    hubPatchSummary,
    hubPatchChecks,
    hubPatchDryRun: hubPatchRes.dryRun,
    resolvedSymbols: hubPatchRes.resolvedSymbols,
    candidates,
    models,
    modelSourceFiles: modelScan.files.length,
    nativeModels,
    nativeModelsSummary,
    draftPath,
    draftFileName: draftName,
  };
  const draft = buildDraft(patterns, checks, version);
  if (hubPatchChecks.length) {
    draft.generatedFor.hubPatchSummary = hubPatchSummary;
    draft.generatedFor.hubPatchDryRun = hubPatchRes.dryRun;
  }
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  fs.writeFileSync(draftPath, JSON.stringify(draft, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  return {
    reportPath, draftPath, reportFileName: reportName, draftFileName: draftName,
    antigravityVersion: version, archivePath, summary, checks, hubSummary, hubChecks, hubPatchSummary, hubPatchChecks, hubPatchDryRun: hubPatchRes.dryRun, resolvedSymbols: hubPatchRes.resolvedSymbols, candidates, notes: hub.notes,
    patternsVersion: patterns.version, schemaVersion: patterns.schemaVersion, models, modelSourceFiles: modelScan.files.length,
    nativeModels, nativeModelsSummary,
  };
}

async function dumpHubBundle(sourceOrOptions, maybeOptions) {
  const options = (sourceOrOptions && typeof sourceOrOptions === 'object')
    ? sourceOrOptions
    : Object.assign({}, maybeOptions || {}, typeof sourceOrOptions === 'string' ? { hubFilePath: sourceOrOptions } : {});
  let text = options.hubSourceText;
  let sourceLabel = options.hubFilePath ? path.resolve(options.hubFilePath) : 'provided-hub-source';
  if (typeof text !== 'string') {
    if (!options.hubFilePath) throw new Error('hubFilePath or hubSourceText is required for dumpHubBundle.');
    sourceLabel = path.resolve(options.hubFilePath);
    const stat = fs.statSync(sourceLabel);
    if (!stat.isFile() || stat.size > MAX_HUB_BYTES) throw new Error('Hub bundle file not found or exceeds size limit: ' + sourceLabel);
    text = fs.readFileSync(sourceLabel, 'utf8');
  }
  const patternsSource = options.patterns || patternsModule.loadEmbeddedPatterns();
  const patterns = patternsModule.validatePatternsDocument(patternsSource);
  const hubChecks = checkHubPatterns(patterns, text);
  const hubSummary = summarizeStatusList(hubChecks);
  const patchRes = checkHubPatchResolvers(text);
  const models = modelsFromTexts([text]);
  const mainJsNative = nativeModelsModule.extractNativeModelsFromMainJs(text);
  const ok = hubSummary.missing === 0 && hubSummary.ambiguous === 0 &&
    patchRes.summary.missing === 0 && patchRes.summary.ambiguous === 0 &&
    Boolean(patchRes.dryRun && patchRes.dryRun.syntaxValid);
  const result = {
    ok,
    mode: 'hub-only',
    readOnly: true,
    source: sourceLabel,
    hubSha256: crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex'),
    hubChars: text.length,
    patternsVersion: patterns.version,
    schemaVersion: patterns.schemaVersion,
    hubSummary,
    hubChecks,
    hubPatchSummary: patchRes.summary,
    hubPatchChecks: patchRes.checks,
    hubPatchDryRun: patchRes.dryRun,
    resolvedSymbols: patchRes.resolvedSymbols,
    candidates: scanCandidates(patterns, { readText: () => null }, text),
    modelsCount: models.length,
    nativeModelsCount: mainJsNative.length,
  };
  if (options.writeFiles === true) {
    const directory = options.dumpsDir || dataDirs.dumpsDir();
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const name = 'hub-patterns-report-' + formatStamp() + '.json';
    const reportPath = path.join(directory, name);
    fs.writeFileSync(reportPath, JSON.stringify(result, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    result.reportPath = reportPath;
    result.reportFileName = name;
  }
  return result;
}

function parseCliArgs(argv) {
  const result = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--install' && argv[i + 1]) { result.installDir = argv[++i]; }
    else if (arg === '--app-asar' && argv[i + 1]) { result.archivePath = argv[++i]; }
    else if (arg === '--dumps' && argv[i + 1]) { result.dumpsDir = argv[++i]; }
    else if (arg === '--hub-url' && argv[i + 1]) { result.hubUrl = argv[++i]; }
    else if (arg === '--hub-file' && argv[i + 1]) { result.hubFilePath = argv[++i]; }
    else if (arg === '--hub-only') { result.hubOnly = true; }
    else if (arg === '--write-report') { result.writeReport = true; }
    else if (arg === '--patterns' && argv[i + 1]) { result.patternsFile = argv[++i]; }
    else if (arg === '--json') { result.json = true; }
  }
  return result;
}

if (require.main === module) {
  (async () => {
    try {
      const args = parseCliArgs(process.argv.slice(2));
      const options = { installDir: args.installDir, archivePath: args.archivePath, dumpsDir: args.dumpsDir, hubUrl: args.hubUrl, hubFilePath: args.hubFilePath };
      if (args.patternsFile) options.patterns = JSON.parse(fs.readFileSync(args.patternsFile, 'utf8'));
      if (args.hubOnly) {
        const hubRes = await dumpHubBundle(Object.assign({}, options, { writeFiles: Boolean(args.writeReport) }));
        if (args.json) console.log(JSON.stringify(hubRes, null, 2));
        else {
          console.log('Hub bundle audit (' + hubRes.source + ')');
          console.log('hubPatterns: ok=' + hubRes.hubSummary.ok + '/' + hubRes.hubSummary.total + ' missing=' + hubRes.hubSummary.missing + ' ambiguous=' + hubRes.hubSummary.ambiguous);
          console.log('hubPatchResolvers: ok=' + hubRes.hubPatchSummary.ok + '/' + hubRes.hubPatchSummary.total + ' missing=' + hubRes.hubPatchSummary.missing + ' ambiguous=' + hubRes.hubPatchSummary.ambiguous);
          console.log('dryRun: menu=' + (hubRes.hubPatchDryRun && hubRes.hubPatchDryRun.menu) + ' contextUsage=' + (hubRes.hubPatchDryRun && hubRes.hubPatchDryRun.contextUsage) + ' syntaxValid=' + (hubRes.hubPatchDryRun && hubRes.hubPatchDryRun.syntaxValid));
          for (const c of hubRes.hubChecks.concat(hubRes.hubPatchChecks)) {
            if (c.status !== 'ok') console.log('  [BROKEN] ' + c.id + ' (' + c.count + '/' + c.expected + ') ' + (c.error || '') + '\n    snippet: ' + (c.snippet || ''));
          }
          console.log('Overall: ' + (hubRes.ok ? '100% OK' : 'ISSUES FOUND'));
        }
        if (!hubRes.ok) process.exitCode = 1;
        return;
      }
      const result = await dumpPatterns(options);
      if (args.json) console.log(JSON.stringify(result, null, 2));
      else {
        console.log(`Patterns dump for Antigravity ${result.antigravityVersion || 'unknown'}`);
        console.log(`Archive: ${result.archivePath}`);
        console.log(`Summary: ok=${result.summary.ok} missing=${result.summary.missing} ambiguous=${result.summary.ambiguous} (total ${result.summary.total})`);
        for (const check of result.checks) console.log(`  [${check.status}] ${check.kind}:${check.id} (${check.count}/${check.expected})${check.file ? ` ${check.file}` : ''}`);
        if (result.hubSummary && result.hubSummary.total) {
          console.log(`Hub patterns: ok=${result.hubSummary.ok} missing=${result.hubSummary.missing} ambiguous=${result.hubSummary.ambiguous} (total ${result.hubSummary.total})`);
        }
        if (result.hubPatchSummary && result.hubPatchSummary.total) {
          console.log(`Hub patch resolvers: ok=${result.hubPatchSummary.ok} missing=${result.hubPatchSummary.missing} ambiguous=${result.hubPatchSummary.ambiguous} (total ${result.hubPatchSummary.total}); dryRun menu=${result.hubPatchDryRun?.menu} contextUsage=${result.hubPatchDryRun?.contextUsage}`);
          for (const c of result.hubPatchChecks.filter(item => item.status !== 'ok')) {
            console.log(`  [BROKEN] ${c.id} (${c.count}/${c.expected}) ${c.error || ''} snippet=${c.snippet || ''}`);
          }
        }
        if (result.nativeModels && result.nativeModels.length) {
          console.log(`Native models (${result.nativeModels.length}, source=${result.nativeModelsSummary?.source || 'unknown'}):`);
          for (const nm of result.nativeModels) {
            console.log(`  - ${nm.id} (${nm.label}) provider=${nm.provider} ctx=${nm.contextWindow} efforts=[${(nm.thinkingLevels || []).join(',')}]`);
          }
        }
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
  checkHubPatterns,
  checkHubPatchResolvers,
  dumpHubBundle,
  scanCandidates,
  countMatches,
  statusFor,
  parseCliArgs,
};
