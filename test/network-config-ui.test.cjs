'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ConfigStore, readBypassConfig } = require('../src/core/config.cjs');
const { PresetStore } = require('../src/core/presets.cjs');
const H = require('../src/desktop/ui-helpers.js');
const I = require('../src/core/ui/i18n.js');
const { load, parse } = require('./helpers/desktop-dom.cjs');

const desktop = path.resolve(__dirname, '../src/core/ui');
const html = fs.readFileSync(path.join(desktop, 'index.html'), 'utf8');
const renderer = fs.readFileSync(path.join(desktop, 'renderer.js'), 'utf8');

function storage() {
  return {
    format: 'test-storage',
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'test',
    encryptString: value => Buffer.from(value, 'utf8'),
    decryptString: buffer => Buffer.from(buffer).toString('utf8'),
  };
}

const input = {
  name: 'Network provider', baseUrl: 'https://example.invalid/v1', apiMode: 'chat', enabled: true, timeoutMs: 60000,
  models: [{ model: 'demo/model', label: 'Demo', contextWindow: 32768, maxOutputTokens: 4096 }],
};

test('legacy network fields are read without errors and dropped from new saves', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-network-config-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new ConfigStore(storage(), directory);
  let saved = store.save({
    ...input, localProxyEnabled: true, upstreamProxy: 'http://user:pass@127.0.0.1:7890',
    upstreamDns: '1.1.1.1, 8.8.8.8', connectTarget: { 'api.example.com': '127.0.0.1:8443' },
  })[0];
  assert.equal(saved.localProxyEnabled, undefined);
  assert.equal(saved.upstreamProxy, undefined);
  assert.equal(saved.upstreamDns, undefined);
  assert.equal(saved.connectTarget, undefined);
  const raw = store.read().profiles[0];
  assert.equal(raw.localProxyEnabled, undefined);
  assert.equal(raw.upstreamDns, undefined);
  assert.equal(raw.connectTarget, undefined);
  // Old config files with legacy fields must still be readable.
  const cfg = store.read();
  cfg.profiles[0].localProxyEnabled = true;
  cfg.profiles[0].upstreamProxy = 'http://user:pass@127.0.0.1:7890';
  cfg.profiles[0].upstreamDns = '1.1.1.1';
  cfg.profiles[0].connectTarget = { 'api.example.com': '127.0.0.1:8443' };
  fs.writeFileSync(store.file, JSON.stringify(cfg, null, 2));
  const listed = store.list()[0];
  assert.equal(listed.name, 'Network provider');
  assert.equal(listed.localProxyEnabled, undefined);
  assert.equal(listed.upstreamDns, undefined);
  assert.equal(listed.connectTarget, undefined);
});

test('ConfigStore saves global bypass settings atomically and tolerates old configs', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-bypass-config-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new ConfigStore(storage(), directory);
  assert.deepEqual(store.readBypass(), {
    proxyEnabled: false, proxyMode: 'custom', proxyUrl: '', injectChildProxyEnv: false, strictProxyNoFallback: false,
  });
  assert.deepEqual(readBypassConfig(directory), store.readBypass());
  const saved = store.saveBypass({ proxyEnabled: true, proxyMode: 'custom', proxyUrl: 'http://127.0.0.1:7890' });
  assert.deepEqual(saved, {
    proxyEnabled: true, proxyMode: 'custom', proxyUrl: 'http://127.0.0.1:7890',
    injectChildProxyEnv: true, strictProxyNoFallback: true,
  });
  assert.deepEqual(store.readBypass(), saved);
  assert.deepEqual(readBypassConfig(directory), saved);
  assert.equal(JSON.parse(fs.readFileSync(store.file, 'utf8')).bypass.proxyUrl, 'http://127.0.0.1:7890');
  assert.equal(store.saveBypass({ proxyEnabled: true, proxyMode: 'custom', proxyUrl: 'socks5://user:pass@proxy.example:1080/' }).proxyUrl,
    'socks5://user:pass@proxy.example:1080');
  assert.throws(() => store.saveBypass({ proxyEnabled: true, proxyMode: 'custom', proxyUrl: '' }), /requires a proxy URL/);
  assert.throws(() => store.saveBypass({ proxyEnabled: true, proxyMode: 'custom', proxyUrl: 'ftp://127.0.0.1:21' }));
  // Old config.json without bypass reads as defaults.
  fs.writeFileSync(store.file, JSON.stringify({ schemaVersion: 1, profiles: [], legacy: true }));
  assert.deepEqual(store.readBypass(), {
    proxyEnabled: false, proxyMode: 'custom', proxyUrl: '',
    injectChildProxyEnv: false, strictProxyNoFallback: false,
  });
});

test('presets preserve relay proxy settings but redact proxy credentials', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-network-presets-'));
  const presets = new PresetStore(directory);
  const profile = H.presetProfile({
    ...input, spoofOpenCode: true, normalizeCompatState: true,
    relay: { enabled: true, proxyMode: 'custom', proxyUrl: 'http://user:secret@127.0.0.1:7890', timeoutMs: 60000 },
    apiKey: 'PRIVATE-KEY',
  });
  const saved = presets.save({ name: 'Network preset', profile });
  const text = JSON.stringify(saved);
  assert.doesNotMatch(text, /PRIVATE-KEY|secret|user:/);
  assert.equal(saved[0].profile.relay.proxyMode, 'custom');
  assert.equal(saved[0].profile.relay.proxyUrl, 'http://***@127.0.0.1:7890');
});

test('UI helpers project and validate bypass and profile proxy fields, and static UI keeps CSP and controls', () => {
  const profile = {
    ...input, id: 'p1', revision: 'r1',
    relay: { enabled: true, proxyMode: 'custom', proxyUrl: 'socks5h://user:pass@proxy.example:1080' },
  };
  const safe = H.profileInput(profile);
  assert.equal(safe.relay.proxyMode, 'custom');
  assert.equal(safe.relay.proxyUrl, 'socks5h://user:pass@proxy.example:1080');
  assert.deepEqual(H.validateDraft(safe), []);
  const preset = H.presetProfile(profile);
  assert.equal(preset.relay.proxyUrl, 'socks5h://***@proxy.example:1080');
  for (const mode of ['direct', 'system', 'global', 'custom']) {
    const draft = H.profileInput({ ...profile, relay: { enabled: true, proxyMode: mode, proxyUrl: 'http://127.0.0.1:7890' } });
    assert.deepEqual(H.validateDraft(draft), [], mode);
  }
  const invalid = H.profileInput(profile);
  invalid.relay.proxyMode = 'remote';
  invalid.relay.proxyUrl = 'ftp://127.0.0.1:21';
  assert.ok(H.validateDraft(invalid).includes('proxyInvalid'));
  assert.deepEqual(H.validateBypass({ proxyEnabled: true, proxyMode: 'custom', proxyUrl: 'http://127.0.0.1:7890' }), []);
  assert.deepEqual(H.validateBypass({ proxyEnabled: true, proxyMode: 'custom', proxyUrl: 'socks5://user:pass@host:1080' }), []);
  assert.ok(H.validateBypass({ proxyEnabled: true, proxyMode: 'custom', proxyUrl: '' }).includes('bypassProxyRequired'));
  assert.ok(H.validateBypass({ proxyEnabled: true, proxyMode: 'custom', proxyUrl: 'ftp://127.0.0.1:21' }).includes('bypassProxyInvalid'));
  assert.ok(H.validateBypass({ proxyEnabled: true, proxyMode: 'bad' }).includes('bypassModeInvalid'));
  assert.equal(H.validateValidationUrl('https://accounts.google.com/o/oauth2/v2/auth?x=1'), 'https://accounts.google.com/o/oauth2/v2/auth?x=1');
  assert.equal(H.validateValidationUrl('https://accounts.google.com.evil.example/x'), null);
  assert.equal(H.validateValidationUrl('https://user@accounts.google.com/x'), null);
  assert.equal(H.validateValidationUrl('http://accounts.google.com/x'), null);

  const document = parse(html);
  for (const id of ['bypass-page', 'bypass-proxy-enabled', 'bypass-proxy-mode', 'bypass-proxy-url',
    'bypass-probe-proxy', 'bypass-probe-status', 'bypass-inject-env', 'bypass-strict', 'bypass-route',
    'run-login-doctor', 'login-report', 'relay-proxy-mode', 'relay-proxy-url']) {
    assert.ok(document.querySelector(`#${id}`), id);
  }
  for (const legacy of ['local-proxy', 'upstream-proxy', 'upstream-dns', 'connect-target']) {
    assert.equal(document.querySelector(`#${legacy}`), null, legacy);
  }
  assert.ok(document.querySelector('[data-page="bypass"]'));
  assert.ok(document.querySelector('#relay-proxy-mode').querySelector('option[value="global"]'));
  assert.match(html, /script-src 'self'/);
  assert.match(html, /connect-src 'none'/);
  assert.doesNotMatch(html, /unsafe-inline|unsafe-eval|style="/);
  for (const key of ['bypass', 'bypassEyebrow', 'bypassIntro', 'dedicatedProxyTitle', 'dedicatedProxyHelp',
    'bypassProxyEnabled', 'bypassProxyEnabledHelp', 'bypassMode', 'bypassModeCustom', 'bypassModeSystem',
    'bypassModeDirect', 'bypassProxyUrl', 'bypassProxyUrlHelp', 'probeProxy', 'bypassInjectEnv', 'bypassInjectEnvHelp',
    'bypassStrict', 'bypassStrictHelp', 'bypassActiveRoute', 'bypassRouteOff', 'bypassRouteDirect',
    'bypassRouteSystem', 'bypassRouteCustom', 'bypassProbeOk', 'bypassProbeFail', 'proxyGlobal',
    'proxyCustom', 'proxyUrlHelp', 'loginTitle', 'runLoginDoctor', 'validationUrlTitle']) {
    assert.ok(I.copy[key], key);
    assert.equal(I.copy[key].length, 2);
    assert.ok(I.copy[key].every(value => typeof value === 'string' && value.length));
  }
});

test('renderer populates and saves profile relay proxy fields through the existing profile form', async () => {
  const calls = [];
  const fixture = {
    id: 'p1', revision: 'r1', name: 'Example', baseUrl: 'https://example.invalid/v1', apiMode: 'chat',
    enabled: true, hasCredentials: false, keyHint: '', spoofOpenCode: false, normalizeCompatState: false,
    timeoutMs: 60000,
    models: [{ id: 'm1', slot: 400, model: 'demo/model', label: 'Demo', enabled: true, contextWindow: 32768,
      maxOutputTokens: 4096, parameterMode: 'auto' }],
    relay: { enabled: true, proxyMode: 'custom', proxyUrl: 'socks5://user:pass@proxy.example:1080',
      forceStream: false, filterPlaceholders: false, timeoutMs: 180000 },
  };
  let profiles = [fixture];
  const track = (method, handler) => async (...args) => {
    calls.push([method, ...args]);
    return handler ? handler(...args) : undefined;
  };
  const bridge = {
    initial: track('initial', () => ({ profiles, providerPresets: [], customPresets: [], language: 'ru', secureStorage: true,
      version: '1.2.1', supportedVersion: '2.41.1', installDir: 'C:\\Fixture',
      bypass: { proxyEnabled: true, proxyMode: 'custom', proxyUrl: 'http://127.0.0.1:7890',
        injectChildProxyEnv: true, strictProxyNoFallback: true } })),
    setLanguage: track('setLanguage'),
    save: track('save', value => { profiles = [{ ...fixture, ...value, revision: 'r2' }]; return profiles; }),
    remove: track('remove', () => []), duplicate: track('duplicate', () => profiles),
    setModelsEnabled: track('setModelsEnabled', () => profiles),
    listModels: track('listModels', () => []), modelDefaults: track('modelDefaults', () => ({ values: {} })),
    applyModelPreset: track('applyModelPreset', (id, model) => ({ ...model })),
    savePreset: track('savePreset', ({ name, profile }) => [{ id: 'custom1', name, profile }]),
    removePreset: track('removePreset', () => []), importProfiles: track('importProfiles', () => ({ canceled: true })),
    exportProfiles: track('exportProfiles', () => ({ canceled: true })), testModel: track('testModel', () => ({ ok: true, checks: [] })),
    smartSetup: track('smartSetup', profile => ({ profile, suggestions: [], warnings: [], requiresConfirmation: true })),
    compatibility: track('compatibility', () => ({ ok: true, checks: [], notes: [] })),
    loginDoctor: track('loginDoctor', () => ({ ok: true, checks: [], actions: [], notes: [] })),
    inspect: track('inspect', () => ({})), prepare: track('prepare', () => ({})), apply: track('apply', () => ({ canceled: true })),
    restore: track('restore', () => ({ canceled: true })), relayStatus: track('relayStatus', () => []),
    testRelay: track('testRelay'), stopRelay: track('stopRelay'), openFolder: track('openFolder'), openDocs: track('openDocs'),
    openSupport: track('openSupport'), enableContextMeter: track('enableContextMeter'), chooseInstall: track('chooseInstall', () => null),
    saveBypass: track('saveBypass', value => value), probeProxy: track('probeProxy', () => ({ ok: true, protocol: 'http', latencyMs: 7 })),
  };
  const ui = await load(bridge, { uiDir: 'src/core/ui' });
  // Bypass tab renders saved settings and active route without credentials leaks.
  await ui.click('[data-page="bypass"]');
  assert.equal(ui.find('#bypass-page').hidden, false);
  assert.equal(ui.find('#bypass-proxy-enabled').checked, true);
  assert.equal(ui.find('#bypass-proxy-mode').value, 'custom');
  assert.equal(ui.find('#bypass-proxy-url').value, 'http://127.0.0.1:7890');
  assert.equal(ui.find('#bypass-inject-env').checked, true);
  assert.equal(ui.find('#bypass-strict').checked, true);
  assert.match(ui.find('#bypass-route').textContent, /http:\/\/127\.0\.0\.1:7890/);
  // Toggling saves via IPC.
  await ui.input('#bypass-proxy-mode', 'system', 'change');
  assert.equal(calls.filter(call => call[0] === 'saveBypass').length, 1);
  assert.equal(calls.find(call => call[0] === 'saveBypass')[1].proxyMode, 'system');
  // Probe button invokes IPC and renders latency.
  await ui.input('#bypass-proxy-mode', 'custom', 'change');
  await ui.click('#bypass-probe-proxy');
  assert.deepEqual(calls.find(call => call[0] === 'probeProxy').slice(1), ['http://127.0.0.1:7890']);
  assert.match(ui.find('#bypass-probe-status').textContent, /7\s*мс|7 ms/i);

  await ui.click('[data-page="providers"]');
  await ui.click(ui.find('.card-actions .edit-provider'));
  assert.equal(ui.find('#relay-proxy-mode').value, 'custom');
  assert.equal(ui.find('#relay-proxy-url').value, 'socks5://user:pass@proxy.example:1080');
  await ui.input('#relay-proxy-mode', 'global', 'change');
  await ui.input('#relay-proxy-url', 'socks5h://u:p@remote.example:1080');
  await ui.submit();
  const saved = calls.find(call => call[0] === 'save')[1];
  assert.equal(saved.relay.proxyMode, 'global');
  assert.equal(saved.relay.proxyUrl, 'socks5h://u:p@remote.example:1080');
  assert.equal(ui.find('#profile-dialog').open, false);
});

test('renderer shows an error notice when saving Google prompt settings fails and keeps current title version', async () => {
  const bridge = {
    initial: async () => ({ profiles: [], providerPresets: [], customPresets: [], language: 'ru', secureStorage: true,
      version: '2.1.3', supportedVersion: '2.41.1', installDir: '',
      googleSystemPrompt: { enabled: false, mode: 'replace', preset: 'opencode', text: '', preserveIdeBase: true, captureSystemPrompt: false },
      bypass: { proxyEnabled: false, proxyMode: 'custom', proxyUrl: '', injectChildProxyEnv: false, strictProxyNoFallback: false } }),
    setLanguage: async () => 'ru', saveGoogleSystemPrompt: async () => { throw new Error('Disk is full'); },
  };
  const ui = await load(bridge, { uiDir: 'src/core/ui' });
  assert.equal(ui.document.title, 'AGAVA · 2.1.3');
  await ui.input('#google-prompt-enabled', true, 'change');
  const notice = ui.find('#notice');
  assert.equal(notice.hidden, false);
  assert.match(notice.textContent, /Disk is full/);
});

test('saved profile proxy credentials stay masked in projections and are preserved when editing unrelated fields', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-proxy-mask-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new ConfigStore(storage(), directory);
  const saved = store.save({
    ...input, relay: { enabled: true, proxyMode: 'custom', proxyUrl: 'socks5h://alice:topsecret@proxy.example:1080' },
  })[0];
  assert.equal(saved.relay.proxyUrl, 'socks5h://***@proxy.example:1080');
  assert.doesNotMatch(JSON.stringify(saved), /topsecret|alice/);
  // Runtime projection keeps the real URL for the relay.
  const resolved = store.resolvedModels()[0];
  assert.equal(resolved.relay.proxyUrl, 'socks5h://alice:topsecret@proxy.example:1080');
  // Editing unrelated fields with the masked placeholder restores the stored credentials.
  const edited = store.save({ ...saved, name: 'Renamed' })[0];
  assert.equal(edited.name, 'Renamed');
  assert.equal(edited.relay.proxyUrl, 'socks5h://***@proxy.example:1080');
  assert.equal(store.read().profiles[0].relay.proxyUrl, 'socks5h://alice:topsecret@proxy.example:1080');
  // Export masks proxy credentials and refuses to re-import the masked placeholder silently.
  const exported = store.exportSafe();
  assert.doesNotMatch(JSON.stringify(exported), /topsecret|alice/);
  assert.equal(exported.profiles[0].relay.proxyUrl, 'socks5h://***@proxy.example:1080');
  assert.throws(() => store.importSafe(exported));
  // A masked placeholder cannot be saved as a brand-new real URL.
  assert.throws(() => store.save({ ...input, name: 'New', relay: { enabled: true, proxyMode: 'custom', proxyUrl: 'http://***@127.0.0.1:7890' } }), /masked credentials placeholder/);
  // Bypass settings also reject masked placeholders on direct save.
  assert.throws(() => store.saveBypass({ proxyEnabled: true, proxyMode: 'custom', proxyUrl: 'http://***@127.0.0.1:7890' }), /masked credentials placeholder/);
});
