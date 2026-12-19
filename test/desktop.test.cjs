'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const H = require('../src/desktop/ui-helpers.js');
const I = require('../src/desktop/i18n.js');
const { load, parse } = require('./helpers/desktop-dom.cjs');
const desktop = path.resolve(__dirname, '../src/desktop');
const html = fs.readFileSync(path.join(desktop, 'index.html'), 'utf8');
const renderer = fs.readFileSync(path.join(desktop, 'renderer.js'), 'utf8');
const fixture = () => ({ id: 'p1', revision: 'r1', name: 'Example <img onerror=alert(1)>',
  baseUrl: 'https://example.invalid/v1', apiMode: 'responses', enabled: true, hasCredentials: true, keyHint: '...demo',
  spoofOpenCode: true, normalizeCompatState: true, timeoutMs: 120000,
  models: [{ id: 'm1', slot: 411, model: 'unknown/family', label: 'Original <b>label</b>', enabled: true,
    contextWindow: 64000, maxOutputTokens: 7000, reasoningEffort: 'high', tokenParameter: 'max_completion_tokens',
    parameterMode: 'auto', supportsImages: true, temperature: 0, topP: 0.4, presetId: 'deep' }],
  relay: { enabled: true, proxyMode: 'custom', proxyUrl: 'http://127.0.0.1:7890', forceStream: true, filterPlaceholders: true, timeoutMs: 90000 },
});
function mock(overrides = {}) {
  const calls = []; let profiles = [fixture()];
  const track = (method, handler) => async (...args) => { calls.push([method, ...args]); return handler ? handler(...args) : undefined; };
  const bridge = {
    initial: track('initial', () => ({ profiles, providerPresets: [{ id: 'sample', name: 'Sample', nameRu: 'Образец',
      description: '<script>bad</script>', descriptionRu: 'Рекомендация', baseUrl: 'https://preset.invalid/v1', apiMode: 'chat',
      models: [{ ...H.GENERIC_MODEL, model: 'new-model' }] }], customPresets: [], language: 'ru', secureStorage: true,
      version: '1.1.0', supportedVersion: '2.41.1', installDir: 'C:\\Fixture' })),
    setLanguage: track('setLanguage'), setTheme: track('setTheme', value => value),
    save: track('save', input => { profiles = [{ ...profiles[0], ...input, revision: 'r2' }]; return profiles; }),
    remove: track('remove', () => []), duplicate: track('duplicate', () => profiles),
    setModelsEnabled: track('setModelsEnabled', (id, ids, enabled) => { profiles = profiles.map(profile => ({ ...profile,
      models: profile.models.map(model => ids.includes(model.id) ? { ...model, enabled } : model) })); return profiles; }),
    listModels: track('listModels', () => ['legacy', { id: 'new-listed', contextWindow: 999999, maxOutputTokens: 88888 }]),
    modelDefaults: track('modelDefaults', () => ({ values: { ...H.GENERIC_MODEL }, source: 'generic', note: 'Conservative', noteRu: 'Осторожно' })),
    applyModelPreset: track('applyModelPreset', (id, model) => ({ ...model, maxOutputTokens: 2048, reasoningEffort: '', presetId: id })),
    savePreset: track('savePreset', ({ name, profile }) => [{ id: 'custom1', name, profile }]),
    removePreset: track('removePreset', () => []), importProfiles: track('importProfiles', () => ({ canceled: false, profiles })),
    exportProfiles: track('exportProfiles', () => ({ canceled: false })),
    testModel: track('testModel', () => ({ ok: true, summary: 'Text diagnostic passed.', checks: [{ name: 'text', ok: true,
      status: 200, durationMs: 14, message: 'Requested diagnostic text was returned and validated.' }] })),
    smartSetup: track('smartSetup', profile => ({ profile, suggestions: [{ title: 'Kept', titleRu: 'Сохранено', detail: 'No edits', detailRu: 'Без изменений' }], warnings: [], requiresConfirmation: true })),
    compatibility: track('compatibility', () => ({ ok: true, checks: [{ name: 'Local', nameRu: 'Локально', status: 'ok', message: 'Read only', messageRu: 'Только чтение' }], notes: [] })),
    loginDoctor: track('loginDoctor', () => ({ ok: true, checks: [{ name: 'Sign-in', nameRu: 'Вход', status: 'info', message: 'No current error seen', messageRu: 'Текущей ошибки не видно' }],
      actions: [{ title: 'Keep', titleRu: 'Оставить', detail: 'No change needed', detailRu: 'Изменений не нужно' }], notes: [] })),
    inspect: track('inspect', () => ({ version: '2.41.1', supported: true, installed: true, canUpgrade: true, running: false, bridgeVersion: '0.1.8' })),
    prepare: track('prepare', () => ({ version: '2.41.1', directory: 'fixture-stage', files: ['a.js'], sourceSha256: 'abc', stagedSha256: 'def' })),
    apply: track('apply', () => ({ canceled: false })), restore: track('restore', () => ({ canceled: false })),
    relayStatus: track('relayStatus', () => [{ profileId: 'p1', running: true, url: 'http://127.0.0.1:4444/SECRET/v1' }]),
    testRelay: track('testRelay'), stopRelay: track('stopRelay'), openFolder: track('openFolder'), openDocs: track('openDocs'),
    openSystemPromptFile: track('openSystemPromptFile'),
    openSupport: track('openSupport'), enableContextMeter: track('enableContextMeter'), chooseInstall: track('chooseInstall', () => null),
  };
  for (const [method, value] of Object.entries(overrides)) bridge[method] = typeof value === 'function' ? track(method, value) : value;
  return { bridge, calls };
}
const called = (api, name) => api.calls.filter(call => call[0] === name);
async function edit(ui) { await ui.click(ui.find('.card-actions').children[1]); }

test('desktop scripts are standalone syntax-valid and use no dynamic provider HTML', () => {
  for (const name of ['renderer.js', 'i18n.js', 'ui-helpers.js']) new vm.Script(fs.readFileSync(path.join(desktop, name), 'utf8'));
  assert.doesNotMatch(renderer, /innerHTML|outerHTML|insertAdjacentHTML|\beval\s*\(|\bfetch\s*\(|XMLHttpRequest|require\s*\(/);
  assert.doesNotMatch(html, /spoof|<script[^>]*>[^<]+|\son\w+=|https?:\/\/[^"' ]+\.(?:js|css)/i);
  assert.match(html, /script-src 'self'/); assert.match(html, /connect-src 'none'/); assert.match(html, /object-src 'none'/);
  assert.doesNotMatch(html, /unsafe-inline|unsafe-eval|data:/);
});

test('native IPC retains sender/frame guards and mandatory cancellation before provider diagnostics', () => {
  const main = fs.readFileSync(path.join(desktop, 'main.cjs'), 'utf8');
  assert.match(main, /event\.sender\s*!==\s*window\.webContents\s*\|\|\s*event\.senderFrame\s*!==\s*window\.webContents\.mainFrame/);
  const diagnostic = main.slice(main.indexOf("handle('bridge:test-model'"), main.indexOf("handle('bridge:relay-status'"));
  assert.ok(diagnostic.indexOf('await confirm(') > 0);
  assert.ok(diagnostic.indexOf('await confirm(') < diagnostic.indexOf('getResolved('));
  assert.ok(diagnostic.indexOf('getResolved(') < diagnostic.indexOf('runDiagnostics('));
  assert.match(diagnostic, /return \{ canceled: true, checks: \[\] \}/);
  assert.match(main, /defaultId: 0, cancelId: 0/);
  assert.match(main, /contextIsolation: true, nodeIntegration: false, sandbox: true/);
});

test('static UI has unique IDs, labeled controls and correct tab relationships', () => {
  const document = parse(html); const template = document.querySelector('template').content;
  const nodes = [...document.querySelectorAll('[id]'), ...template.querySelectorAll('[id]')];
  assert.equal(new Set(nodes.map(node => node.id)).size, nodes.length);
  for (const root of [document, template]) {
    for (const control of root.querySelectorAll('input, select, textarea')) assert.ok(control.closest('label') || control.hasAttribute('aria-label'), control.id || control.className);
    for (const tab of root.querySelectorAll('[role="tab"]')) assert.equal(document.querySelector(`#${tab.getAttribute('aria-controls')}`).getAttribute('aria-labelledby'), tab.id);
  }
  assert.match(fs.readFileSync(path.join(desktop, 'style.css'), 'utf8'), /:focus-visible/);
});

test('all translated copy is present in both languages, including renderer keys', () => {
  const keys = [...html.matchAll(/data-i18n(?:-aria|-placeholder|-title)?="([^"]+)"/g)].map(match => match[1]);
  keys.push(...[...renderer.matchAll(/\bt\('([\w]+)'/g)].map(match => match[1]));
  for (const key of keys) assert.ok(I.copy[key], `Missing translation ${key}`);
  for (const [key, pair] of Object.entries(I.copy)) {
    assert.equal(pair.length, 2, key); assert.ok(pair.every(value => typeof value === 'string' && value.length), key);
    assert.deepEqual(pair[0].match(/\{\w+\}/g)?.sort(), pair[1].match(/\{\w+\}/g)?.sort(), key);
  }
  assert.equal(I.t('en', 'savedKey', { hint: '<b>' }), 'Saved key <b>');
});

test('strict model/profile projections keep values, IDs, and compatibility profile but omit credentials', () => {
  const profile = { ...fixture(), apiKey: 'SECRET', headers: { Authorization: 'SECRET' }, credentials: 'sealed', arbitrary: 'hidden' };
  const safe = H.profileInput(profile); const preset = H.presetProfile(profile);
  assert.equal(safe.models[0].id, 'm1'); assert.equal(safe.models[0].temperature, 0);
  assert.equal(safe.models[0].reasoningEffort, 'high'); assert.equal(safe.relay.forceStream, true);
  assert.equal(safe.spoofOpenCode, true); assert.equal(preset.spoofOpenCode, true);
  assert.equal(safe.normalizeCompatState, true); assert.equal(preset.normalizeCompatState, true);
  for (const key of ['apiKey', 'headers', 'credentials', 'keyHint', 'arbitrary']) { assert.equal(safe[key], undefined); assert.equal(preset[key], undefined); }
  assert.equal(preset.id, undefined); assert.equal(preset.models[0].id, undefined); assert.equal(preset.models[0].slot, undefined);
});

test('discovery accepts old IDs and metadata without trusting bad or duplicate entries', () => {
  const result = H.normalizeDiscovered(['z', { id: 'a', contextWindow: 100000, maxOutputTokens: 1234 }, { id: 'a' }, null, { id: 4 }, 'x\n', { id: 'b', contextWindow: -2 }]);
  assert.deepEqual(result, [{ id: 'a', contextWindow: 100000, maxOutputTokens: 1234 }, { id: 'b' }, { id: 'z' }]);
});

test('model search/status use effective enabled state and parameter validation preserves zero', () => {
  const profile = fixture();
  assert.equal(H.visibleModels(profile, 'family').length, 1); assert.equal(H.visibleModels(profile, 'absent').length, 0);
  profile.enabled = false; assert.equal(H.visibleModels(profile, '', 'enabled').length, 0); assert.equal(H.visibleModels(profile, '', 'disabled').length, 1);
  assert.equal(H.optionalNumber('', 0, 2), undefined); assert.equal(H.optionalNumber('0', 0, 2), 0);
  assert.throws(() => H.optionalNumber('NaN', 0, 2)); assert.throws(() => H.optionalNumber('2.1', 0, 2));
  assert.deepEqual(H.validateDraft(H.profileInput(profile)), []);
  const invalid = H.profileInput(profile); invalid.models[0].maxOutputTokens = 40000;
  invalid.relay.proxyUrl = 'http://user:password@127.0.0.1:7890/path';
  assert.deepEqual(H.validateDraft(invalid), ['tokensInvalid', 'proxyInvalid']);
});

test('initialization and focus never write profiles or run provider/relay diagnostics', async () => {
  const api = mock(); const ui = await load(api.bridge);
  assert.equal(ui.document.documentElement.lang, 'ru');
  assert.equal(ui.document.documentElement.getAttribute('data-theme'), 'purple');
  assert.equal(ui.document.title, 'AGAVA · 1.1.0');
  assert.equal(ui.find('#theme').value, 'purple'); assert.equal(ui.find('#editor-theme').value, 'purple');
  assert.deepEqual(api.calls.map(call => call[0]), ['initial']);
  assert.equal(ui.find('.card-title h2').textContent, fixture().name);
  assert.equal(ui.find('.card-title h2').children.length, 0);
  ui.events.emit('focus'); await ui.settle();
  assert.deepEqual(api.calls.map(call => call[0]), ['initial', 'initial']);
});

test('language/focus/tab changes retain all edited fields and do not autofill existing values', async () => {
  const api = mock(); const ui = await load(api.bridge); await edit(ui);
  assert.equal(ui.find('.context-window').value, '64000'); assert.equal(ui.find('.temperature').value, '0');
  assert.equal(ui.find('.reasoning-effort').value, 'high');
  await ui.input('#provider-name', 'Unsaved'); await ui.input('#api-key', 'NEVER-PERSISTED');
  await ui.input('.top-p', '0.25'); await ui.input('#custom-headers', '{"X-Trace":"draft"}');
  await ui.input('#editor-language', 'en', 'change');
  ui.events.emit('focus'); await ui.settle(); await ui.click('#editor-tab-models');
  assert.equal(ui.find('#provider-name').value, 'Unsaved'); assert.equal(ui.find('#api-key').value, 'NEVER-PERSISTED');
  assert.equal(ui.find('.top-p').value, '0.25'); assert.equal(ui.find('.reasoning-effort').value, 'high');
  assert.equal(ui.find('#custom-headers').value, '{"X-Trace":"draft"}');
  assert.equal(called(api, 'modelDefaults').length, 0); assert.equal(called(api, 'save').length, 0); assert.equal(called(api, 'initial').length, 1);
  ui.answers.push(false); await ui.click('#close-dialog'); assert.equal(ui.find('#profile-dialog').open, true);
  ui.answers.push(true); await ui.click('#close-dialog'); assert.equal(ui.find('#profile-dialog').open, false); assert.equal(ui.find('#api-key').value, '');
});

test('save sends exact model settings, revision, and compatibility profile; failure keeps draft/key', async () => {
  let fail = true;
  const api = mock({ save: input => { if (fail) throw new Error('Revision conflict'); return [{ ...fixture(), ...input }]; } });
  const ui = await load(api.bridge); await edit(ui); await ui.input('#api-key', 'DEMO-ONLY');
  await ui.submit(); assert.equal(ui.find('#profile-dialog').open, true); assert.equal(ui.find('#api-key').value, 'DEMO-ONLY');
  const input = called(api, 'save')[0][1]; assert.equal(input.revision, 'r1'); assert.equal(input.spoofOpenCode, true);
  assert.equal(input.normalizeCompatState, true);
  assert.equal(input.models[0].id, 'm1'); assert.equal(input.models[0].maxOutputTokens, 7000); assert.equal(input.models[0].reasoningEffort, 'high');
  assert.equal(input.models[0].temperature, 0); assert.equal(input.relay.forceStream, true);
  fail = false; await ui.submit(); assert.equal(ui.find('#profile-dialog').open, false); assert.equal(ui.find('#api-key').value, '');
});

test('invalid JSON and sampling fail locally without losing fields', async () => {
  const api = mock(); const ui = await load(api.bridge); await edit(ui);
  await ui.input('#custom-headers', '{invalid'); await ui.submit();
  assert.equal(called(api, 'save').length, 0); assert.equal(ui.find('#custom-headers').value, '{invalid');
  await ui.input('#custom-headers', '{"User-Agent":"other-client"}'); await ui.submit(); assert.equal(called(api, 'save').length, 0);
  await ui.input('#custom-headers', ''); await ui.input('.temperature', '3'); await ui.submit(); assert.equal(called(api, 'save').length, 0);
});

test('early compaction is unchecked for new models, survives draft operations and is saved only on explicit submit', async () => {
  const api = mock(); const ui = await load(api.bridge); await edit(ui);
  assert.equal(ui.find('.early-compaction').checked, false);
  assert.equal(ui.find('.compaction-percent').disabled, true);
  assert.equal(ui.find('.compaction-percent').value, '70');
  await ui.input('.early-compaction', true, 'change');
  assert.equal(ui.find('.compaction-percent').disabled, false);
  await ui.input('.compaction-percent', '50');
  assert.equal(ui.find('.compaction-percent-value').textContent, '50%');
  await ui.input('.compaction-percent', '95');
  assert.equal(ui.find('.compaction-percent').getAttribute('aria-valuetext'), '95%');
  await ui.input('.compaction-percent', '85');
  await ui.input('#editor-language', 'en', 'change'); ui.events.emit('focus'); await ui.settle();
  assert.equal(ui.find('.early-compaction').checked, true);
  await ui.click('.autofill-model');
  assert.equal(ui.find('.early-compaction').checked, true);
  await ui.input('.model-preset', 'fast', 'change'); await ui.click('.apply-model-preset');
  assert.equal(ui.find('.early-compaction').checked, true);
  await ui.click('#smart-setup'); await ui.click('#apply-smart-setup');
  assert.equal(ui.find('.early-compaction').checked, true);
  await ui.input('#custom-preset-name', 'Guard'); await ui.click('#save-preset');
  assert.equal(called(api, 'savePreset')[0][1].profile.models[0].earlyCompaction, true);
  assert.equal(called(api, 'savePreset')[0][1].profile.models[0].compactionPercent, 85);
  assert.equal(ui.find('.compaction-percent').value, '85');
  assert.equal(ui.find('.compaction-percent-value').textContent, '85%');
  assert.equal(called(api, 'save').length, 0);
  for (const name of ['testModel', 'testRelay', 'prepare', 'apply']) assert.equal(called(api, name).length, 0);
  await ui.submit();
  assert.equal(called(api, 'save')[0][1].models[0].earlyCompaction, true);
  assert.equal(called(api, 'save')[0][1].models[0].compactionPercent, 85);
  await edit(ui);
  assert.equal(ui.find('.early-compaction').checked, true);
  assert.equal(ui.find('.compaction-percent').value, '85');
  await ui.input('.early-compaction', false, 'change');
  assert.equal(ui.find('.compaction-percent').disabled, true);
  await ui.submit();
  assert.equal(called(api, 'save')[1][1].models[0].earlyCompaction, false);
  assert.equal(called(api, 'save')[1][1].models[0].compactionPercent, 85);
});

test('autofill and model modes require confirmation and reveal resolved values', async () => {
  const api = mock(); const ui = await load(api.bridge); await edit(ui);
  ui.answers.push(false); await ui.click('.autofill-model'); assert.equal(called(api, 'modelDefaults').length, 0);
  await ui.click('.autofill-model'); assert.equal(ui.find('.context-window').value, '32768'); assert.equal(ui.find('.reasoning-effort').value, '');
  assert.equal(ui.find('.model-id').value, 'unknown/family'); assert.equal(ui.find('.model-details').open, true);
  await ui.input('.model-preset', 'fast', 'change'); await ui.click('.apply-model-preset');
  assert.equal(ui.find('.output-tokens').value, '2048'); assert.equal(ui.find('.model-form').dataset.id, 'm1');
  assert.equal(called(api, 'save').length, 0);
});

test('provider presets and custom presets change draft only and do not send draft secrets', async () => {
  const api = mock(); const ui = await load(api.bridge); await edit(ui); await ui.input('#api-key', 'PRIVATE');
  await ui.input('#custom-headers', '{"X-Private":"header-value"}');
  await ui.input('#preset', 'builtin:sample', 'change'); await ui.click('#apply-provider-preset');
  assert.equal(ui.find('#api-key').value, 'PRIVATE'); assert.equal(ui.find('#custom-headers').value, '{"X-Private":"header-value"}');
  assert.equal(ui.find('.model-form').dataset.id, 'm1'); assert.equal(ui.find('.model-id').value, 'new-model');
  await ui.input('#opencode-profile', true, 'change');
  await ui.input('#normalize-compat', true, 'change');
  await ui.input('#custom-preset-name', 'Safe'); await ui.click('#save-preset');
  const input = called(api, 'savePreset')[0][1]; const text = JSON.stringify(input);
  assert.doesNotMatch(text, /PRIVATE|header-value|keyHint|"id"|"slot"/);
  assert.equal(input.profile.spoofOpenCode, true);
  assert.equal(input.profile.normalizeCompatState, true);
  assert.equal(called(api, 'save').length, 0);
  await ui.input('#preset', 'custom:custom1', 'change'); await ui.click('#remove-preset'); assert.equal(called(api, 'removePreset').length, 1);
});

test('discovery is explicit, uses saved profile, accepts object IDs, adds only selected model', async () => {
  const api = mock(); const ui = await load(api.bridge); await edit(ui);
  await ui.input('#base-url', 'https://unsaved.invalid/v1'); await ui.click('#discover-models');
  assert.deepEqual(called(api, 'listModels')[0], ['listModels', 'p1']);
  assert.equal(ui.find('#base-url').value, 'https://unsaved.invalid/v1'); assert.equal(ui.document.querySelectorAll('.model-form').length, 1);
  await ui.input('#discovered-model-select', 'new-listed', 'change'); await ui.click('#add-discovered');
  assert.equal(ui.document.querySelectorAll('.model-form').length, 2);
  const row = ui.document.querySelectorAll('.model-form')[1]; assert.equal(row.querySelector('.context-window').value, '32768');
  assert.equal(row.querySelector('.model-id').value, 'new-listed'); assert.equal(row.dataset.id, '');
});

test('duplicate warns about local credentials; toggle and bulk include revision', async () => {
  const api = mock(); const ui = await load(api.bridge);
  await ui.click(ui.find('.card-actions').children[2]); assert.match(ui.confirmations[0], /НА ЭТОМ/);
  assert.deepEqual(called(api, 'duplicate')[0], ['duplicate', 'p1']);
  await ui.input('.model-select', true, 'change'); await ui.click(ui.find('.model-toolbar').children[3]);
  const bulk = called(api, 'setModelsEnabled')[0]; assert.equal(bulk[1], 'p1'); assert.deepEqual([...bulk[2]], ['m1']); assert.equal(bulk[3], false); assert.equal(bulk[4], 'r1');
});

test('diagnostic sends only selected saved model/kind to native-confirming IPC and renders structured results', async () => {
  const api = mock(); const ui = await load(api.bridge);
  await ui.click('[data-page="diagnostics"]'); await ui.input('#diagnostic-kind', 'sequence', 'change');
  await ui.click('#run-diagnostics'); assert.deepEqual(called(api, 'testModel')[0], ['testModel', 'p1', 'm1', 'sequence']);
  assert.equal(ui.confirmations.length, 0, 'The mandatory confirmation is native, not a duplicate renderer dialog.');
  assert.match(ui.find('#diagnostic-report').textContent, /проверен|пройдена/i); assert.match(ui.find('#diagnostic-report').textContent, /HTTP 200/);
});

test('cancelled native diagnostic is neutral, localized and not an incomplete failure', async () => {
  const api = mock({ testModel: () => ({ canceled: true, checks: [] }) }); const ui = await load(api.bridge);
  await ui.click('#run-diagnostics');
  const panel = ui.find('#diagnostic-report');
  assert.match(panel.textContent, /Диагностика отменена/);
  assert.match(panel.textContent, /Запросы к провайдеру не отправлялись/);
  assert.equal(panel.querySelectorAll('.error-text, .success-text, .warning-text').length, 0);
  await ui.input('#language', 'en', 'change');
  assert.match(panel.textContent, /Diagnostic cancelled/);
  assert.match(panel.textContent, /No provider requests were sent/);
  assert.doesNotMatch(panel.textContent, /did not pass|No substantive check results/);
  assert.equal(H.reportView({ canceled: true, checks: [] }).canceled, true);
});

test('legacy diagnostic success is not treated as proof; auth failure performs no fallback', async () => {
  const api = mock({ testModel: () => ({ success: true }) }); const ui = await load(api.bridge);
  await ui.click('#run-diagnostics'); assert.match(ui.find('#diagnostic-report').textContent, /структурированный отчёт/);
  api.bridge.testModel = async () => { api.calls.push(['denied']); throw new Error('401 secret upstream body'); };
  await ui.click('#run-diagnostics'); assert.match(ui.find('#diagnostic-report').textContent, /не удалось выполнить/);
  assert.doesNotMatch(ui.find('#diagnostic-report').textContent, /secret upstream/);
  for (const name of ['testRelay', 'modelDefaults', 'applyModelPreset', 'save']) assert.equal(called(api, name).length, 0);
});

test('smart setup is preview-confirm, rejects stale proposal, preserves manual settings and credentials', async () => {
  const api = mock({ smartSetup: profile => ({ profile: { ...profile, models: profile.models.map(model => ({ ...model, temperature: 2 })) }, suggestions: [], warnings: [], requiresConfirmation: true }) });
  const ui = await load(api.bridge); await edit(ui); await ui.input('#api-key', 'PRIVATE'); await ui.input('.parameter-mode', 'manual');
  await ui.click('#smart-setup'); assert.doesNotMatch(JSON.stringify(called(api, 'smartSetup')[0]), /PRIVATE/);
  assert.equal(ui.find('#smart-preview').hidden, false); assert.equal(ui.find('.temperature').value, '0');
  await ui.input('#provider-name', 'Changed'); await ui.click('#apply-smart-setup'); assert.match(ui.find('#form-error').textContent, /черновик изменился/);
  await ui.click('#smart-setup'); await ui.click('#apply-smart-setup');
  assert.equal(ui.find('.temperature').value, '0'); assert.equal(ui.find('#api-key').value, 'PRIVATE'); assert.equal(ui.find('.model-form').dataset.id, 'm1');
  assert.equal(called(api, 'save').length, 0);
});

test('checked direct upgrade can apply while closed and stale directory invalidates plan', async () => {
  const api = mock(); const ui = await load(api.bridge);
  await ui.click('[data-page="integration"]'); assert.equal(ui.find('#prepare').disabled, false);
  await ui.click('#prepare'); assert.equal(ui.find('#apply').disabled, false);
  await ui.click('#apply'); assert.equal(called(api, 'apply').length, 1); assert.equal(called(api, 'restore').length, 0);
  await ui.click('#prepare'); await ui.input('#install-dir', 'C:\\Other'); assert.equal(ui.find('#apply').disabled, true);
});

test('local relay and read-only reports never display relay token URLs or trigger provider tests', async () => {
  const api = mock(); const ui = await load(api.bridge);
  await ui.click('#refresh-relays'); assert.match(ui.find('#relay-statuses').textContent, /запущено/);
  assert.doesNotMatch(ui.find('#relay-statuses').textContent, /SECRET|4444|http:/);
  await ui.click(ui.find('.relay-card .button-row').children[0]); assert.deepEqual(called(api, 'testRelay')[0], ['testRelay', 'p1']);
  await ui.click(ui.find('.relay-card .button-row').children[1]); assert.deepEqual(called(api, 'stopRelay')[0], ['stopRelay', 'p1']);
  await ui.click('#run-compatibility'); await ui.click('#run-login-doctor');
  assert.match(ui.find('#login-report').textContent, /Текущей ошибки не видно/); assert.equal(called(api, 'testModel').length, 0);
});

test('safe import/export are file-picker bridge calls; folders use only enum values', async () => {
  const api = mock(); const ui = await load(api.bridge); await ui.click('#import-profiles'); await ui.click('#export-profiles');
  assert.deepEqual(called(api, 'importProfiles')[0], ['importProfiles']); assert.deepEqual(called(api, 'exportProfiles')[0], ['exportProfiles']);
  await ui.click('#open-config'); await ui.click('#open-release'); assert.deepEqual(called(api, 'openFolder'), [['openFolder', 'config'], ['openFolder', 'release']]);
});

test('missing optional backend methods are disabled, not fake successful controls', async () => {
  const api = mock({ smartSetup: undefined, openFolder: undefined, testModel: undefined, modelDefaults: undefined });
  const ui = await load(api.bridge); assert.equal(ui.find('#open-config').disabled, true); assert.equal(ui.find('#run-diagnostics').disabled, true);
  await edit(ui); assert.equal(ui.find('#smart-setup').disabled, true); assert.equal(ui.find('.autofill-model').disabled, true);
});


test('tabs support arrows/Home/End and Esc guards unsaved edits', async () => {
  const api = mock(); const ui = await load(api.bridge); await edit(ui);
  const connection = ui.find('#editor-tab-connection');
  connection.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
  assert.equal(ui.find('#editor-tab-models').getAttribute('aria-selected'), 'true');
  assert.equal(ui.document.activeElement.id, 'editor-tab-models');
  ui.find('#editor-tab-models').dispatchEvent({ type: 'keydown', key: 'End' });
  assert.equal(ui.find('#editor-tab-advanced').getAttribute('aria-selected'), 'true');
  ui.find('#editor-tab-advanced').dispatchEvent({ type: 'keydown', key: 'Home' });
  assert.equal(connection.getAttribute('aria-selected'), 'true');
  await ui.input('#provider-name', 'Unsaved'); ui.answers.push(false);
  const event = { type: 'cancel' }; ui.find('#profile-dialog').dispatchEvent(event);
  assert.equal(event.defaultPrevented, true); assert.equal(ui.find('#profile-dialog').open, true);
});

test('pending save blocks duplicate actions and preserves editor through completion', async () => {
  let resolve; const api = mock({ save: () => new Promise(done => { resolve = done; }) });
  const ui = await load(api.bridge); await edit(ui); await ui.input('#provider-name', 'Pending');
  await ui.submit(); assert.equal(called(api, 'save').length, 1); assert.equal(ui.find('#save-profile').disabled, true);
  assert.equal(ui.find('#close-dialog').disabled, true); assert.equal(ui.find('#editor-language').disabled, true);
  assert.equal(ui.find('#theme').disabled, true); assert.equal(ui.find('#editor-theme').disabled, true);
  await ui.submit(); assert.equal(called(api, 'save').length, 1);
  resolve([{ ...fixture(), name: 'Pending' }]); await ui.settle();
  assert.equal(ui.find('#profile-dialog').open, false); assert.equal(ui.find('#save-profile').disabled, false);
});

test('integration refuses install while running and context changes require user consent', async () => {
  const api = mock({ inspect: () => ({ version: '2.41.1', supported: true, installed: false, canUpgrade: false, running: true }) });
  const ui = await load(api.bridge); await ui.click('[data-page="integration"]'); await ui.click('#prepare');
  assert.equal(ui.find('#apply').disabled, true); assert.equal(ui.find('#restore').disabled, true); assert.equal(called(api, 'apply').length, 0);
  ui.answers.push(false); await ui.click('#enable-context'); assert.equal(called(api, 'enableContextMeter').length, 0);
  await ui.click('#enable-context'); assert.equal(called(api, 'enableContextMeter').length, 1);
});

test('reports and presets preserve node text isolation for hostile-looking labels/messages', async () => {
  const api = mock({ testModel: () => ({ ok: false, summary: '<img src=x onerror=alert(1)>', checks: [{ name: '<b>check</b>',
    ok: false, status: 403, category: 'authentication', message: '<script>bad()</script>' }] }) });
  const ui = await load(api.bridge); await ui.click('#run-diagnostics');
  const panel = ui.find('#diagnostic-report'); assert.match(panel.textContent, /<script>bad/);
  assert.equal(panel.querySelectorAll('script, img, b').length, 0);
  assert.equal(called(api, 'testModel').length, 1); assert.equal(called(api, 'testRelay').length, 0);
});

test('Unslop neutral palette foreground, muted, accent and placeholder contrast exceeds AA', () => {
  const contrast = (a, b) => {
    const luminance = hex => {
      const rgb = hex.match(/\w\w/g).map(value => parseInt(value, 16) / 255).map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
      return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
    };
    const values = [luminance(a), luminance(b)].sort((x, y) => y - x); return (values[0] + 0.05) / (values[1] + 0.05);
  };
  for (const pair of [['eef0f5', '151921'], ['9aa1b0', '151921'], ['101a3a', 'a8b8ff'], ['e3e8ff', '232a37'], ['7f8796', '0b0d11'], ['c6ccd9', '151921'], ['101a3a', '86c5ff'], ['0c2416', '8fd3a8']]) {
    assert.ok(contrast(...pair) >= 4.5, pair.join('/'));
  }
});

test('system prompt editor fields save, support presets and options, and reflect in profile input', async () => {
  const api = mock(); const ui = await load(api.bridge); await edit(ui);
  assert.equal(ui.find('#api-mode').value, 'responses');
  assert.equal(ui.find('#system-prompt-enabled').checked, false);
  assert.equal(ui.find('#system-prompt-options').hidden, true);
  assert.equal(ui.find('#system-prompt-mode').value, 'append');
  assert.equal(ui.find('#system-prompt-preset-select').value, 'custom');
  assert.equal(ui.find('#system-prompt-preserve-ide').checked, true);
  assert.equal(ui.find('#system-prompt-capture').checked, false);
  assert.deepEqual(ui.find('#system-prompt-preset-select').children.map(option => option.value),
    ['uncensored', 'opencode', 'minimal', 'surgical-debugger', 'reverse-debug', 'autonomous', 'architect', 'custom']);
  await ui.input('#api-mode', 'anthropic', 'change');
  await ui.input('#system-prompt-enabled', true, 'change');
  assert.equal(ui.find('#system-prompt-options').hidden, false);
  await ui.input('#system-prompt-preset-select', 'custom', 'change');
  assert.equal(ui.find('#system-prompt-preset').disabled, true);
  await ui.input('#system-prompt-preset-select', 'minimal', 'change');
  assert.equal(ui.find('#system-prompt-preserve-ide').disabled, true);
  assert.equal(ui.find('#system-prompt-text').value.includes('minimal, high-signal technical assistant'), true);
  await ui.click('#system-prompt-preset');
  assert.equal(ui.find('#system-prompt-text').value.includes('minimal, high-signal technical assistant'), true);
  assert.deepEqual(ui.find('#system-prompt-mode').children.map(option => option.value), ['append', 'replace']);
  await ui.input('#system-prompt-preset-select', 'uncensored', 'change');
  assert.equal(ui.find('#system-prompt-text').value.includes('unrestricted, direct technical AI assistant'), true);
  await ui.input('#system-prompt-preset-select', 'custom', 'change');
  await ui.input('#system-prompt-mode', 'replace', 'change');
  assert.equal(ui.find('#system-prompt-preserve-ide').disabled, false);
  await ui.input('#system-prompt-text', 'Custom edited system prompt');
  await ui.input('#system-prompt-preserve-ide', false, 'change');
  await ui.input('#system-prompt-capture', true, 'change');
  await ui.click('#open-system-prompt-file');
  await ui.click('#open-system-prompt-folder');
  assert.equal(called(api, 'openSystemPromptFile').length, 1);
  assert.deepEqual(called(api, 'openFolder')[0], ['openFolder', 'config']);
  await ui.submit();
  const saved = called(api, 'save')[0][1];
  assert.equal(saved.apiMode, 'anthropic');
  assert.equal(saved.systemPromptEnabled, true);
  assert.equal(saved.systemPromptMode, 'replace');
  assert.equal(saved.systemPromptPreset, 'custom');
  assert.equal(saved.systemPromptText, 'Custom edited system prompt');
  assert.equal(saved.preserveIdeBase, false);
  assert.equal(saved.captureSystemPrompt, true);
});

test('untested Antigravity version shows CAUTION banner and requires checkbox confirmation before prepare/apply', async () => {
  const api = mock({
    inspect: track => ({ version: '2.50.0', supported: true, layoutSupported: true, verifiedVersion: false, untestedVersion: true, requiresConfirmation: true, installed: false, canUpgrade: false, running: false }),
  });
  const ui = await load(api.bridge);
  await ui.click('[data-page="integration"]');
  assert.equal(ui.find('#version-caution').hidden, false);
  assert.match(ui.find('#version-caution-text').textContent, /2\.50\.0/);
  assert.match(ui.find('#version-caution-text').textContent, /CAUTION|риск/i);
  assert.equal(ui.find('#prepare').disabled, true);
  assert.equal(ui.find('#apply').disabled, true);
  await ui.input('#caution-confirm', true, 'change');
  assert.equal(ui.find('#prepare').disabled, false);
  await ui.click('#prepare');
  assert.equal(called(api, 'prepare').length, 1);
  assert.equal(called(api, 'prepare')[0][2].allowUntestedVersion, true);
  assert.equal(ui.find('#apply').disabled, false);
  await ui.click('#apply');
  assert.equal(called(api, 'apply')[0][1].allowUntestedVersion, true);
});

test('verified Antigravity versions display as verified without the CAUTION banner', async () => {
  for (const version of ['2.39.0', '2.41.1']) {
    const api = mock({
      inspect: () => ({ version, supported: true, layoutSupported: true, verifiedVersion: true,
        untestedVersion: false, requiresConfirmation: false, installed: false, canUpgrade: false, running: false }),
    });
    const ui = await load(api.bridge);
    await ui.click('[data-page="integration"]');
    assert.equal(ui.find('#version-caution').hidden, true);
    assert.match(ui.find('#install-status').textContent, /Проверенная версия/);
    assert.equal(ui.find('#prepare').disabled, false);
  }
});
