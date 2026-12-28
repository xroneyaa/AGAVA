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
  const result = await dumper.dumpPatterns({ patterns: patternsDoc, archivePath: fixture.archivePath, dumpsDir: dumps, hubSourceText: hubText, hubUrl: 'fixture-hub', agavaVersion: '3.0.0' });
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
  assert.ok(report.hubSummary && report.hubSummary.total === patternsDoc.ui.hubPatterns.length);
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
    hubSourceText: '', hubUrl: null, agavaVersion: '3.0.0',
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


function buildFullHubBundleFixture() {
  return [
    `(function(){'use strict';`,
    `var I=globalThis.React;var Ctx=(0,I.createContext)(null);var RDOM=globalThis.ReactDOM;`,
    `function IsOrch_(m){return m?m==="gemini-pro-coordinator"||m==="gemini-pro-orchestrator"||m.startsWith("gemini-pro-orchestrator-"):!1}`,
    `function IsOrchRow_(o){return IsOrch_(o?.modelId)}`,
    `function FilterRoles_(a,b,c=DefRoles_){var d=new Set(b==="orchestrator"?c.orchestrators:c.executors);return a.filter(f=>!f.disabled)}`,
    `var EffRe_=/-(none|low|medium|high|xhigh|max)(?:-effort)?$/;`,
    `var UseMS_=()=>{var s=(0,I.useContext)(Ctx);if(!s)throw Error("Missing ModelSelectorProvider");return s};`,
    `var SetCtx_=(0,I.createContext)(void 0),UseSet_=()=>{var s=(0,I.useContext)(SetCtx_);if(!s)throw Error("useSettings must be used within a SettingsContext.Provider");return s},GetSetState_=()=>{var s=UseSet_();return(0,I.useCallback)(()=>s.getState(),[s])};`,
    `var Prefs_={ORCHESTRATOR_MODEL:"orchestratorModel",ORCHESTRATOR_EXECUTOR_MODEL:"orchestratorExecutorModel"};`,
    `var x={fn:function(q){return q.choice.case==="model"?z.modelOrAlias.choice.value:MEnum_.Model.UNSPECIFIED},supportedMimeTypes:new Map()};`,
    `function MenuItem_({children:ch}){return I.createElement("div",{"data-testid":"menu-item-check"},ch)}`,
    `function Sep_({className:cl}){return I.createElement("hr",sj("h-px bg-border my-1",cl))}`,
    `var ErrP='Base UI: <Menu.Portal> is missing.';var PortalComp=function(a,b){return null};`,
    `var pCb=I.forwardRef(function(a,b){return I.createElement("div",{ref:b},a.children)});`,
    `var RowComp_=({model:m})=>{var {setSelectedModel:sm}=UseMS_(),y=m.iconDetails;return I.createElement(Sub_,{title:x.effortGroup.base},I.createElement(Extra_,{variant:"submenu"}),I.createElement(SubTrig_,{selected:x.baseActive,disabled:!1,"data-testid":"model-selector-effort-group-row"}),I.createElement(Icon_,{iconDetails:y,reserveSlot:!1}),I.createElement(SubCont_,{side:"right",align:"start",className:"min-w-40 max-w-60"},I.createElement(MenuItem_,{key:"k",selected:!1,onClick:()=>{},"data-testid":"model-selector-effort-option"})))};`,
    `var GroupComp_=({group:g})=>I.createElement("div",{className:"flex flex-col gap-px"},g.options.map(o=>I.createElement(RowComp_,{key:o.label,model:o})));`,
    `var SymIcon_=({name:nm,className:cl,size:sz=16,onClick:oc})=>I.createElement("span",{className:"google-symbols"});`,
    `var EffIdx_=(a,b)=>{if(a.length===0)return new Map;return new Map()};`,
    `var GetEff_=(a,b)=>{var c=m.get(b);if(c)return c;if(c.byEffort.size<2)return null};`,
    `var render=hasG_?grpList_.map(gr=>gr.options.length>0&&I.createElement(GroupComp_,{key:gr.groupName,group:gr})):I.createElement("div",{"data-testid":"model-selector-empty"});`,
    `function prepCtx(st){return {modelOptions:st.modelOptions,selectedModel:st.selectedModel,ready:!0};}`,
    `function prepSorts(g,sx){var t=sx(g.modelSorts),u=g.groupedModels??g.userStatus?.cascadeModelConfigData?.groupedModels,rest=0;return {t:t,u:u};}`,
    `function XBd(c){var u_=chrome.i18n.getMessage("8658516442183101445");return a_||p_||b_||c_||m_?I.createElement("div",{className:"flex flex-col shrink-0"},(a_||p_||b_||c_||m_)&&I.createElement(Sep_,null),I.createElement("div",{className:"flex flex-col gap-0.5"},a_,p_&&I.createElement(Sub_,{title:"Usage"},I.createElement(SubTrig_,{"data-testid":"model-selector-view-usage"},I.createElement("span",null,"View Usage")),I.createElement(SM_,{side:"right",align:"start",className:"w-80 max-h-80"},I.createElement(dPc,{upgrade:c}))),b_,c_&&I.createElement("div",{"data-testid":"model-selector-plan-footer"},"Upgrade to AI Ultra"),m_&&I.createElement("div",{"data-testid":"model-selector-upgrade-banner"},"Upgrade to AI Ultra"))):I.createElement(I.Fragment,null)}`,
    `function YAa(a){var b=VAa(a.window);return b?b.kind==="timed"?"5h limit":b.kind==="daily"?"Daily limit":"Weekly limit":a.displayName}`,
    `function cPc({scope:a,upgrade:b}){var c=YOc(a),d=Ll();({data:a}=$D.endpoints.getModelQuota.useQueryState(c));var h=a?.groups;h=h?.filter(u=>u.buckets&&u.buckets.length>0||!!u.description?.trim())??[];return I.createElement("div",{"data-testid":"model-quota-panel",testId:"model-quota-plan-footer"})}`,
    `function U8d(a){return a<1E3?String(a):a<1E6?"K":"M"}`,
    `function X8d(a){a=zJ(a);return Nl(a,{selector:S8d,equalityFn:T8d})}`,
    `function Z8d({conversationId:a}){var b=X8d(a),c=BE();var d=HX(a);c=c?d:void 0;d=!0;var k=50;return I.createElement(AU,{className:"w-80 !p-0",scrollable:!0,"data-testid":"context-usage-popover"},I.createElement(a9d,{summary:b,percent:k}),d&&I.createElement(b9d,{quotaScope:c}))}`,
    `var cascadeApi={deleteCascadeTrajectory:async z=>n(async B=>{var x=1;try{await B(z)}finally{x=0}})};`,
    `function a9d(){return I.createElement("div",{"data-testid":"context-usage-panel"})}function b9d(){return null}`,
    `var corner={contextUsageIndicator:seb&&d?I.createElement(Z8d,{conversationId:d}):void 0};`,
    `function qBd(a){var {label:da,tooltipContent:aa,effortLabel:ja,hasEffort:fa,plannerLabel:ha,triggerIconDetails:ka}=(0,I.useMemo)(()=>{var ra=chrome.i18n.getMessage("8769321861848199692");var ea="",ia="",pa=!1,ma="",wa=KPc({selectedModel:M,groups:m});n&&(L?(ra="Orchestrator",ma="Default (Gemini Pro)"):null);return{label:ra,tooltipContent:ea,effortLabel:ia,hasEffort:pa,plannerLabel:ma,triggerIconDetails:wa}},[m,M,n,L]);return I.createElement("button",null,da)}`,
    `})();`,
  ].join('');
}
test('hub bundle dumper resolves all v3.0.0 symbols, anchors and dry-run on clean synthetic bundle in read-only mode', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-hub-audit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const hubFile = path.join(root, 'main.js');
  const dumps = path.join(root, 'dumps');
  const text = buildFullHubBundleFixture();
  fs.writeFileSync(hubFile, text, 'utf8');
  const beforeMtime = fs.statSync(hubFile).mtimeMs;

  const direct = dumper.checkHubPatchResolvers(text);
  assert.equal(direct.summary.missing, 0);
  assert.equal(direct.summary.ambiguous, 0);
  assert.equal(direct.summary.ok, direct.summary.total);
  assert.ok(direct.summary.total >= 43, 'checks all menu + context-usage symbols and patch anchors');
  assert.equal(direct.summary.optionalTotal, 8);
  assert.equal(direct.summary.optionalOk, 8);
  for (const key of ['I', 'uX', 'vX', 'EOc', 'BX', 'Pl', 'Sl', 'ij', 'J', 'SM', 'WM', 'QBd', '$M', 'ZM', 'RM', 'MBd', 'zX', 'RBd', 'cy', 'wOc', 'pX', 'ReactDOM', 'pCb']) {
    assert.equal(typeof direct.resolvedSymbols.menu[key], 'string', 'menu symbol resolved: ' + key);
  }
  for (const key of ['I', 'summaryComp', 'quotaComp', 'popoverFn', 'usageHookFn', 'getConvStore', 'useConvSelector', 'formatTokens', 'normalizeQuotaScope', 'quotaApi', 'formatQuotaWindow', 'useModelSelector', 'modelEnum']) {
    assert.equal(typeof direct.resolvedSymbols.contextUsage[key], 'string', 'contextUsage symbol resolved: ' + key);
  }
  assert.deepEqual(direct.dryRun, { menu: 'active', contextUsage: 'active', reason: null, syntaxValid: true });

  const roResult = await dumper.dumpHubBundle(hubFile, { dumpsDir: dumps });
  assert.equal(roResult.ok, true, JSON.stringify(roResult.hubChecks.filter(c => c.status !== 'ok')));
  assert.equal(roResult.mode, 'hub-only');
  assert.equal(roResult.readOnly, true);
  assert.equal(roResult.hubSummary.total, 36);
  assert.equal(roResult.hubSummary.ok, 36);
  assert.equal(roResult.reportPath, undefined, 'read-only mode never writes report files unless writeFiles=true');
  assert.equal(fs.existsSync(dumps), false, 'dumpsDir is not even created in read-only mode');
  assert.equal(fs.statSync(hubFile).mtimeMs, beforeMtime, 'source main.js is untouched');

  const written = await dumper.dumpHubBundle({ hubSourceText: text, dumpsDir: dumps, writeFiles: true });
  assert.equal(written.ok, true);
  assert.ok(written.reportPath && path.dirname(written.reportPath) === dumps);
  assert.equal(fs.existsSync(written.reportPath), true);
  const onDisk = JSON.parse(fs.readFileSync(written.reportPath, 'utf8'));
  assert.equal(onDisk.ok, true);
  assert.equal(onDisk.resolvedSymbols.menu.pCb, direct.resolvedSymbols.menu.pCb);
});

test('hub bundle dumper reports structured missing/ambiguous items with snippets instead of throwing', async () => {
  const good = buildFullHubBundleFixture();
  // Broken effort-group-row breaks resolveMenuSymbols (returns error + snippet, dryRun fallback).
  const broken = good
    .split('model-selector-effort-group-row').join('broken-effort-row')
    .replace("Base UI: <Menu.Portal> is missing.", "Base UI: portal error changed");
  const res = await dumper.dumpHubBundle({ hubSourceText: broken });
  assert.equal(res.ok, false);
  const hubBroken = res.hubChecks.find(c => c.id === 'hub-menu-effort-group-row');
  assert.equal(hubBroken.status, 'missing');
  assert.equal(hubBroken.count, 0);
  assert.equal(hubBroken.expected, 1);
  assert.equal(typeof hubBroken.pattern, 'string');
  assert.equal(typeof hubBroken.snippet, 'string');
  const portalBroken = res.hubChecks.find(c => c.id === 'hub-menu-portal-missing');
  assert.equal(portalBroken.status, 'missing');

  const resolveErr = res.hubPatchChecks.find(c => c.id === 'resolveMenuSymbols');
  assert.equal(resolveErr.status, 'missing');
  assert.match(resolveErr.error, /Model menu anchor mismatch/);
  assert.equal(typeof resolveErr.snippet, 'string');
  assert.ok(resolveErr.snippet.length > 0, 'resolver failure includes nearby semantic snippet');
  assert.equal(res.hubPatchDryRun.syntaxValid, false);
  assert.equal(res.hubPatchDryRun.menu, 'fallback');

  // Missing Portal anchor alone lets resolveMenuSymbols succeed while flagging symbol:pCb missing.
  const brokenPortal = good.replace('Base UI: <Menu.Portal> is missing.', 'Base UI: portal error changed');
  const portalRes = await dumper.dumpHubBundle({ hubSourceText: brokenPortal });
  assert.equal(portalRes.ok, false);
  assert.equal(portalRes.hubChecks.find(c => c.id === 'hub-menu-portal-missing').status, 'missing');
  const pCbCheck = portalRes.hubPatchChecks.find(c => c.id === 'symbol:pCb');
  assert.equal(pCbCheck.status, 'missing');
  assert.equal(pCbCheck.count, 0);
  assert.equal(portalRes.resolvedSymbols.menu.pCb, null);

  // Ambiguous (duplicated) literal is also flagged without throwing.
  const dup = await dumper.dumpHubBundle({ hubSourceText: good + '\n"model-selector-effort-group-row"\n' });
  assert.equal(dup.ok, false);
  const dupCheck = dup.hubChecks.find(c => c.id === 'hub-menu-effort-group-row');
  assert.equal(dupCheck.status, 'ambiguous');
  assert.equal(dupCheck.count, 2);
  assert.equal(typeof dupCheck.snippet, 'string');

  // Optional prepare anchors do not break required summary when absent.
  const noOpt = good
    .replace('modelOptions:st.modelOptions,selectedModel:st.selectedModel,', 'modelOptions:st.modelOptions,')
    .replace('t=sx(g.modelSorts),u=g.groupedModels??g.userStatus?.cascadeModelConfigData?.groupedModels,', 't=sx(g.modelSorts);');
  const noOptPr = dumper.checkHubPatchResolvers(noOpt);
  assert.equal(noOptPr.summary.missing, 0);
  assert.equal(noOptPr.summary.ok, noOptPr.summary.total);
  assert.equal(noOptPr.summary.optionalAbsent, 2);
  assert.equal(noOptPr.dryRun.syntaxValid, true, 'patchers succeed even when optional anchors are absent');
});

test('hub-only CLI parses flags, runs read-only by default, and exits non-zero on broken bundles', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-hub-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const hubFile = path.join(root, 'main.js');
  const dumps = path.join(root, 'cli-dumps');
  fs.writeFileSync(hubFile, buildFullHubBundleFixture(), 'utf8');

  const parsed = dumper.parseCliArgs(['--hub-file', hubFile, '--hub-only', '--write-report', '--dumps', dumps, '--json']);
  assert.equal(parsed.hubFilePath, hubFile);
  assert.equal(parsed.hubOnly, true);
  assert.equal(parsed.writeReport, true);
  assert.equal(parsed.dumpsDir, dumps);
  assert.equal(parsed.json, true);

  const { spawnSync } = require('node:child_process');
  const cliPath = path.join(__dirname, '../src/core/pattern-dumper.cjs');
  const roRun = spawnSync(process.execPath, [cliPath, '--hub-file', hubFile, '--hub-only', '--dumps', dumps, '--json'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(roRun.status, 0, roRun.stderr || roRun.stdout);
  const roJson = JSON.parse(roRun.stdout);
  assert.equal(roJson.ok, true);
  assert.equal(roJson.reportPath, undefined);
  assert.equal(fs.existsSync(dumps), false);

  fs.writeFileSync(hubFile, 'var broken = true;', 'utf8');
  const badRun = spawnSync(process.execPath, [cliPath, '--hub-file', hubFile, '--hub-only', '--dumps', dumps, '--json'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(badRun.status, 1);
  const badJson = JSON.parse(badRun.stdout);
  assert.equal(badJson.ok, false);
  assert.equal(fs.existsSync(dumps), false);
});
