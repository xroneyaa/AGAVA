'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readLauncherTheme, writeThemeSnapshot, snapshotFilePath } = require('../src/core/launcher-theme.cjs');
const { DEFAULT_THEME } = require('../src/core/ui-theme.cjs');
const { load } = require('./helpers/desktop-dom.cjs');

function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-launcher-theme-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const appDataDir = path.join(root, 'AppData', 'Roaming');
  const homeDir = path.join(root, 'home');
  const localAppDataDir = path.join(root, 'AppData', 'Local');
  const dataDirectory = path.join(root, 'agava-data');
  const installDir = path.join(localAppDataDir, 'Programs', 'Antigravity');
  fs.mkdirSync(path.join(appDataDir, 'Antigravity', 'User'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.gemini', 'config'), { recursive: true });
  fs.mkdirSync(dataDirectory, { recursive: true });
  return { root, appDataDir, homeDir, localAppDataDir, dataDirectory, installDir };
}

test('reads custom dark Antigravity theme seeds and Dracula preset directly from disk before patching', t => {
  const f = makeFixture(t);
  fs.writeFileSync(path.join(f.homeDir, '.gemini', 'config', 'config.json'), JSON.stringify({
    userSettings: {
      themeMode: 'THEME_MODE_DARK',
      customThemeSeedsDark: { background: '#282A36', foregroundOverride: '#F8F8F2', preset: 'Dracula', primary: '#BD93F9' },
    },
  }));
  fs.writeFileSync(path.join(f.appDataDir, 'Antigravity', 'app_storage.json'), JSON.stringify({
    hubSurfaceBackgroundColor: '#282A36',
    'theme-preset-dark': 'Dracula',
  }));
  const result = readLauncherTheme(f);
  assert.equal(result.ok, true);
  assert.equal(result.source, 'preset');
  assert.equal(result.themeId, 'Dracula');
  assert.equal(result.theme.background.toLowerCase(), '#282a36');
  assert.equal(result.theme.accent.toLowerCase(), '#bd93f9');
  assert.equal(result.theme.colorScheme, 'dark');
  assert.match(result.theme.accentOutline, /^rgba\(189,\s*147,\s*249,/);
});

test('reads light Antigravity theme and applies workbench.colorCustomizations overrides', t => {
  const f = makeFixture(t);
  fs.writeFileSync(path.join(f.homeDir, '.gemini', 'config', 'config.json'), JSON.stringify({
    userSettings: {
      themeMode: 'THEME_MODE_LIGHT',
      customThemeSeedsLight: { preset: 'Default Light Modern' },
    },
  }));
  fs.writeFileSync(path.join(f.appDataDir, 'Antigravity', 'User', 'settings.json'), `{
    // comment allowed
    "workbench.colorTheme": "Default Light Modern",
    "workbench.colorCustomizations": {
      "editor.background": "#fafbfc",
      "sideBar.background": "#eff2f6",
      "button.background": "#7c3aed",
    }
  }`);
  const result = readLauncherTheme(f);
  assert.equal(result.theme.colorScheme, 'light');
  assert.equal(result.theme.background.toLowerCase(), '#fafbfc');
  assert.equal(result.theme.sidebar.toLowerCase(), '#eff2f6');
  assert.equal(result.theme.accent.toLowerCase(), '#7c3aed');
});

test('reads custom extension theme JSON with comments when matching theme label', t => {
  const f = makeFixture(t);
  const extDir = path.join(f.homeDir, '.gemini', 'antigravity', 'extensions', 'demo.purple-theme');
  fs.mkdirSync(path.join(extDir, 'themes'), { recursive: true });
  fs.writeFileSync(path.join(extDir, 'package.json'), JSON.stringify({
    contributes: { themes: [{ label: 'Midnight Plum', path: './themes/plum.json' }] },
  }));
  fs.writeFileSync(path.join(extDir, 'themes', 'plum.json'), `{
    // Custom extension theme
    "colors": {
      "editor.background": "#1a1423",
      "sideBar.background": "#140f1c",
      "focusBorder": "#9b5de5",
      "foreground": "#f3eff7"
    }
  }`);
  fs.writeFileSync(path.join(f.appDataDir, 'Antigravity', 'User', 'settings.json'), JSON.stringify({
    'workbench.colorTheme': 'Midnight Plum',
  }));
  const result = readLauncherTheme(f);
  assert.equal(result.source, 'extension');
  assert.equal(result.theme.background.toLowerCase(), '#1a1423');
  assert.equal(result.theme.sidebar.toLowerCase(), '#140f1c');
  assert.equal(result.theme.accent.toLowerCase(), '#9b5de5');
});

test('uses cached theme-snapshot.json when matching active theme and invalidates when theme changes', t => {
  const f = makeFixture(t);
  fs.writeFileSync(path.join(f.homeDir, '.gemini', 'config', 'config.json'), JSON.stringify({
    userSettings: {
      themeMode: 'THEME_MODE_DARK',
      customThemeSeedsDark: { preset: 'Dracula', background: '#282A36', primary: '#BD93F9' },
    },
  }));
  writeThemeSnapshot({
    background: '#272935', sidebar: '#1f202a', panel: '#2f3140',
    foreground: '#f8f8f2', muted: '#9da5c7', accent: '#c084fc', colorScheme: 'dark',
  }, f);
  assert.equal(fs.existsSync(snapshotFilePath(f.dataDirectory)), true);
  const cached = readLauncherTheme(f);
  assert.equal(cached.source, 'snapshot');
  assert.equal(cached.theme.accent.toLowerCase(), '#c084fc');

  // Switch Antigravity theme on disk -> stale snapshot must be ignored in favor of fresh disk theme.
  fs.writeFileSync(path.join(f.homeDir, '.gemini', 'config', 'config.json'), JSON.stringify({
    userSettings: {
      themeMode: 'THEME_MODE_DARK',
      customThemeSeedsDark: { preset: 'Nord', background: '#2E3440', primary: '#88C0D0' },
    },
  }));
  const fresh = readLauncherTheme(f);
  assert.equal(fresh.source, 'preset');
  assert.equal(fresh.themeId, 'Nord');
  assert.equal(fresh.theme.accent.toLowerCase(), '#88c0d0');
});

test('falls back silently to default AGAVA theme when files are missing or JSON is corrupt', t => {
  const f = makeFixture(t);
  const missing = readLauncherTheme(f);
  assert.equal(missing.source, 'default');
  assert.equal(missing.theme.background.toLowerCase(), DEFAULT_THEME.background.toLowerCase());

  fs.writeFileSync(path.join(f.homeDir, '.gemini', 'config', 'config.json'), '{not-valid-json');
  fs.writeFileSync(path.join(f.appDataDir, 'Antigravity', 'app_storage.json'), '<<<broken');
  fs.writeFileSync(snapshotFilePath(f.dataDirectory), 'null');
  const corrupt = readLauncherTheme(f);
  assert.equal(corrupt.source, 'default');
  assert.equal(corrupt.theme.accent.toLowerCase(), DEFAULT_THEME.accent.toLowerCase());
});

test('launcher renderer applies initial IDE theme, updates on refresh and on theme-updated event', async () => {
  let themeListener = null;
  let currentTheme = {
    theme: {
      background: '#282a36', sidebar: '#21222c', panel: '#2c2e3b', input: '#1e1f29',
      button: '#343746', buttonHover: '#444755', selection: '#44475a',
      foreground: '#f8f8f2', muted: '#9da5c7', line: '#3a3d4e',
      accent: '#bd93f9', accentHover: '#c6a2fa', accentOutline: 'rgba(189, 147, 249, 0.55)',
      onAccent: '#1a1b26', link: '#8be9fd', colorScheme: 'dark',
    },
    source: 'preset',
  };
  const bridge = {
    initial: async () => ({ version: '2.0.3', language: 'ru', installDir: 'C:\\Antigravity', ideTheme: currentTheme }),
    inspect: async () => ({ version: '2.41.1', supported: true, verifiedVersion: true, installed: false, running: false, backupChain: [] }),
    getTheme: async () => ({ theme: { ...currentTheme.theme, background: '#ffffff', foreground: '#1f2328', accent: '#0969da', colorScheme: 'light' }, source: 'preset' }),
    onThemeUpdated: fn => { themeListener = fn; return () => {}; },
    setLanguage: async value => value,
  };
  const ui = await load(bridge, { uiDir: 'src/desktop' });
  const rootStyle = ui.document.documentElement.style;
  assert.equal(rootStyle['--background'], '#282a36');
  assert.equal(rootStyle['--accent'], '#bd93f9');
  assert.equal(rootStyle['--surface-sidebar'], '#21222c');
  assert.equal(rootStyle.colorScheme, 'dark');

  await ui.click('#refresh-backups');
  assert.equal(rootStyle['--background'], '#ffffff');
  assert.equal(rootStyle['--accent'], '#0969da');
  assert.equal(rootStyle.colorScheme, 'light');

  assert.equal(typeof themeListener, 'function');
  themeListener({ theme: { background: '#1a1b26', accent: '#7aa2f7', colorScheme: 'dark' } });
  assert.equal(rootStyle['--background'], '#1a1b26');
  assert.equal(rootStyle['--accent'], '#7aa2f7');
  assert.equal(rootStyle.colorScheme, 'dark');
});
