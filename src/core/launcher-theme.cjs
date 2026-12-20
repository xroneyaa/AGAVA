'use strict';

// Strictly read-only reader for Antigravity's active theme configuration and
// cached live DOM snapshots stored in AGAVA's own data directory.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { CONFIG_DIR, atomicWrite } = require('./config.cjs');
const { DEFAULT_THEME, color, normalizeIdeTheme } = require('./ui-theme.cjs');

const SNAPSHOT_FILENAME = 'theme-snapshot.json';
const MAX_JSON_BYTES = 512 * 1024;
const MAX_EXTENSION_SCAN = 120;

const PRESET_PALETTES = Object.freeze({
  dracula: {
    background: '#282a36', sidebar: '#21222c', panel: '#2c2e3b', input: '#1e1f29',
    button: '#343746', selection: '#44475a', foreground: '#f8f8f2', muted: '#9da5c7',
    line: '#3a3d4e', accent: '#bd93f9', onAccent: '#1a1b26', link: '#8be9fd',
  },
  'one dark': {
    background: '#282c34', sidebar: '#21252b', panel: '#2c313c', input: '#1d1f23',
    button: '#323842', selection: '#3e4451', foreground: '#abb2bf', muted: '#7f848e',
    line: '#363b45', accent: '#61afef', onAccent: '#1a1d23', link: '#61afef',
  },
  'tokyo night': {
    background: '#1a1b26', sidebar: '#16161e', panel: '#1f2335', input: '#14151e',
    button: '#24283b', selection: '#283457', foreground: '#c0caf5', muted: '#7a88cf',
    line: '#292e42', accent: '#7aa2f7', onAccent: '#15161e', link: '#7dcfff',
  },
  catppuccin: {
    background: '#1e1e2e', sidebar: '#181825', panel: '#242438', input: '#161622',
    button: '#313244', selection: '#45475a', foreground: '#cdd6f4', muted: '#9399b2',
    line: '#313244', accent: '#cba6f7', onAccent: '#181825', link: '#89b4fa',
  },
  'catppuccin mocha': {
    background: '#1e1e2e', sidebar: '#181825', panel: '#242438', input: '#161622',
    button: '#313244', selection: '#45475a', foreground: '#cdd6f4', muted: '#9399b2',
    line: '#313244', accent: '#cba6f7', onAccent: '#181825', link: '#89b4fa',
  },
  'catppuccin latte': {
    background: '#eff1f5', sidebar: '#e6e9ef', panel: '#ffffff', input: '#e6e9ef',
    button: '#dce0e8', selection: '#ccd0da', foreground: '#4c4f69', muted: '#6c6f85',
    line: '#ccd0da', accent: '#8839ef', onAccent: '#ffffff', link: '#1e66f5',
  },
  nord: {
    background: '#2e3440', sidebar: '#272c36', panel: '#343b49', input: '#242933',
    button: '#3b4252', selection: '#434c5e', foreground: '#eceff4', muted: '#9aa5b8',
    line: '#3b4252', accent: '#88c0d0', onAccent: '#1f242d', link: '#81a1c1',
  },
  gruvbox: {
    background: '#282828', sidebar: '#1d2021', panel: '#32302f', input: '#1d2021',
    button: '#3c3836', selection: '#504945', foreground: '#ebdbb2', muted: '#a89984',
    line: '#3c3836', accent: '#d79921', onAccent: '#1d2021', link: '#83a598',
  },
  monokai: {
    background: '#272822', sidebar: '#1e1f1c', panel: '#2d2e27', input: '#1e1f1c',
    button: '#3e3d32', selection: '#49483e', foreground: '#f8f8f2', muted: '#9e9f8e',
    line: '#3e3d32', accent: '#a6e22e', onAccent: '#1e1f1c', link: '#66d9ef',
  },
  'solarized dark': {
    background: '#002b36', sidebar: '#00212b', panel: '#073642', input: '#00212b',
    button: '#0d3f4c', selection: '#144c5b', foreground: '#eee8d5', muted: '#93a1a1',
    line: '#0d3f4c', accent: '#268bd2', onAccent: '#ffffff', link: '#2aa198',
  },
  'solarized light': {
    background: '#fdf6e3', sidebar: '#eee8d5', panel: '#fffaf0', input: '#f5eedc',
    button: '#e4decb', selection: '#d9d2bf', foreground: '#073642', muted: '#586e75',
    line: '#d9d2bf', accent: '#268bd2', onAccent: '#ffffff', link: '#2aa198',
  },
  'github dark': {
    background: '#0d1117', sidebar: '#090c10', panel: '#161b22', input: '#0d1117',
    button: '#21262d', selection: '#1f6feb44', foreground: '#e6edf3', muted: '#8b949e',
    line: '#30363d', accent: '#2f81f7', onAccent: '#ffffff', link: '#58a6ff',
  },
  'github light': {
    background: '#ffffff', sidebar: '#f6f8fa', panel: '#f6f8fa', input: '#ffffff',
    button: '#ebf0f4', selection: '#ddf4ff', foreground: '#1f2328', muted: '#57606a',
    line: '#d0d7de', accent: '#0969da', onAccent: '#ffffff', link: '#0969da',
  },
  'default dark modern': {
    background: '#1f1f1f', sidebar: '#181818', panel: '#252526', input: '#313131',
    button: '#313131', selection: '#04395e', foreground: '#cccccc', muted: '#9d9d9d',
    line: '#2b2b2b', accent: '#0078d4', onAccent: '#ffffff', link: '#4daafc',
  },
  'default light modern': {
    background: '#ffffff', sidebar: '#f8f8f8', panel: '#f3f3f3', input: '#ffffff',
    button: '#e5e5e5', selection: '#e8e8e8', foreground: '#3b3b3b', muted: '#616161',
    line: '#e5e5e5', accent: '#005fb8', onAccent: '#ffffff', link: '#006ab1',
  },
  'dark+': {
    background: '#1e1e1e', sidebar: '#252526', panel: '#252526', input: '#3c3c3c',
    button: '#3a3d41', selection: '#04395e', foreground: '#d4d4d4', muted: '#9d9d9d',
    line: '#2b2b2b', accent: '#007acc', onAccent: '#ffffff', link: '#3794ff',
  },
  'light+': {
    background: '#ffffff', sidebar: '#f3f3f3', panel: '#f3f3f3', input: '#ffffff',
    button: '#e5e5e5', selection: '#e8e8e8', foreground: '#3b3b3b', muted: '#616161',
    line: '#e5e5e5', accent: '#007acc', onAccent: '#ffffff', link: '#006ab1',
  },
  light: {
    background: '#ffffff', sidebar: '#f5f5f5', panel: '#f9f9fb', input: '#ffffff',
    button: '#e8eaee', selection: '#e4eaf5', foreground: '#1f2328', muted: '#59636e',
    line: '#d8dee4', accent: '#0969da', onAccent: '#ffffff', link: '#0969da',
  },
});

function stripJsonComments(text) {
  let out = '';
  let inString = false;
  let escape = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; continue; }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function readJsonSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_JSON_BYTES) return null;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    try { return JSON.parse(raw); }
    catch { return JSON.parse(stripJsonComments(raw)); }
  } catch {
    return null;
  }
}

function snapshotFilePath(dataDirectory = CONFIG_DIR) {
  return path.join(dataDirectory, SNAPSHOT_FILENAME);
}

function mapVscodeColors(colors) {
  if (!colors || typeof colors !== 'object' || Array.isArray(colors)) return {};
  const pick = (...keys) => {
    for (const key of keys) {
      const value = color(colors[key]);
      if (value) return value;
    }
    return '';
  };
  const mapped = {
    background: pick('editor.background', 'workbench.background'),
    sidebar: pick('sideBar.background', 'activityBar.background'),
    panel: pick('editorWidget.background', 'menu.background', 'panel.background', 'sideBar.background'),
    input: pick('input.background', 'dropdown.background'),
    button: pick('button.secondaryBackground', 'badge.background'),
    selection: pick('list.activeSelectionBackground', 'list.inactiveSelectionBackground', 'editor.selectionBackground'),
    foreground: pick('foreground', 'editor.foreground', 'sideBar.foreground'),
    muted: pick('descriptionForeground', 'editorLineNumber.foreground', 'input.placeholderForeground'),
    line: pick('widget.border', 'panel.border', 'sideBar.border', 'editorWidget.border'),
    accent: pick('button.background', 'focusBorder', 'textLink.foreground', 'progressBar.background'),
    onAccent: pick('button.foreground'),
    link: pick('textLink.foreground', 'textLink.activeForeground'),
  };
  return Object.fromEntries(Object.entries(mapped).filter(([, value]) => Boolean(value)));
}

function lookupPresetPalette(name, mode) {
  if (!name || typeof name !== 'string') {
    return mode === 'light' ? PRESET_PALETTES['default light modern'] : null;
  }
  const normalized = name.trim().toLowerCase();
  if (PRESET_PALETTES[normalized]) return PRESET_PALETTES[normalized];
  for (const [key, palette] of Object.entries(PRESET_PALETTES)) {
    if (normalized.includes(key) || key.includes(normalized)) return palette;
  }
  return mode === 'light' ? PRESET_PALETTES['default light modern'] : null;
}

function findExtensionThemeColors(themeName, roots) {
  if (!themeName || typeof themeName !== 'string') return null;
  const target = themeName.trim().toLowerCase();
  let scanned = 0;
  for (const root of roots) {
    if (!root || !fs.existsSync(root)) continue;
    let items;
    try { items = fs.readdirSync(root, { withFileTypes: true }); }
    catch { continue; }
    for (const dirent of items) {
      if (scanned++ > MAX_EXTENSION_SCAN) return null;
      if (!dirent.isDirectory() || dirent.isSymbolicLink()) continue;
      const extDir = path.join(root, dirent.name);
      const manifest = readJsonSafe(path.join(extDir, 'package.json')) || readJsonSafe(path.join(extDir, 'plugin.json'));
      const themes = Array.isArray(manifest?.contributes?.themes)
        ? manifest.contributes.themes
        : Array.isArray(manifest?.themes) ? manifest.themes : [];
      for (const entry of themes) {
        if (!entry || typeof entry !== 'object' || typeof entry.path !== 'string') continue;
        const label = String(entry.label || '').trim().toLowerCase();
        const id = String(entry.id || '').trim().toLowerCase();
        if (label !== target && id !== target) continue;
        const themePath = path.resolve(extDir, entry.path);
        const relative = path.relative(extDir, themePath);
        if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
        const doc = readJsonSafe(themePath);
        if (doc && doc.colors && typeof doc.colors === 'object') {
          const mapped = mapVscodeColors(doc.colors);
          if (Object.keys(mapped).length) return mapped;
        }
      }
    }
  }
  return null;
}

function defaultAntigravityPaths(options = {}) {
  const appData = options.appDataDir ?? process.env.APPDATA ?? '';
  const home = options.homeDir ?? os.homedir();
  const localAppData = options.localAppDataDir ?? process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local');
  const installDir = options.installDir || path.join(localAppData, 'Programs', 'Antigravity');
  return {
    appStoragePath: path.join(appData, 'Antigravity', 'app_storage.json'),
    geminiConfigPath: path.join(home, '.gemini', 'config', 'config.json'),
    userSettingsPath: path.join(appData, 'Antigravity', 'User', 'settings.json'),
    globalStoragePath: path.join(appData, 'Antigravity', 'User', 'globalStorage', 'storage.json'),
    extensionRoots: [
      path.join(home, '.gemini', 'antigravity', 'extensions'),
      path.join(home, '.gemini', 'config', 'plugins'),
      path.join(home, '.vscode', 'extensions'),
      path.join(installDir, 'resources', 'app', 'extensions'),
    ],
  };
}

function readAntigravityThemeSelection(options = {}) {
  const paths = defaultAntigravityPaths(options);
  const geminiConfig = readJsonSafe(paths.geminiConfigPath);
  const appStorage = readJsonSafe(paths.appStoragePath);
  const userSettings = readJsonSafe(paths.userSettingsPath);
  const globalStorage = readJsonSafe(paths.globalStoragePath);
  const user = geminiConfig && typeof geminiConfig.userSettings === 'object' ? geminiConfig.userSettings : {};

  let themeMode = 'dark';
  const rawMode = String(user.themeMode || '').toUpperCase();
  if (rawMode.includes('LIGHT')) themeMode = 'light';
  else if (rawMode.includes('DARK')) themeMode = 'dark';
  else if (globalStorage && typeof globalStorage.theme === 'string' && /light/i.test(globalStorage.theme)) themeMode = 'light';
  else if (userSettings && typeof userSettings['workbench.colorTheme'] === 'string' && /light/i.test(userSettings['workbench.colorTheme'])) themeMode = 'light';

  const seeds = themeMode === 'light'
    ? (user.customThemeSeedsLight && typeof user.customThemeSeedsLight === 'object' ? user.customThemeSeedsLight : null)
    : (user.customThemeSeedsDark && typeof user.customThemeSeedsDark === 'object' ? user.customThemeSeedsDark : null);

  const presetFromStorage = themeMode === 'light'
    ? (typeof appStorage?.['theme-preset-light'] === 'string' ? appStorage['theme-preset-light'].trim() : '')
    : (typeof appStorage?.['theme-preset-dark'] === 'string' ? appStorage['theme-preset-dark'].trim() : '');
  const presetFromSeeds = typeof seeds?.preset === 'string' ? seeds.preset.trim() : '';
  const vscodeTheme = typeof userSettings?.['workbench.colorTheme'] === 'string' ? userSettings['workbench.colorTheme'].trim() : '';
  const themeId = presetFromSeeds || presetFromStorage || vscodeTheme || '';

  const seedBg = color(seeds?.background) || '';
  const seedFg = color(seeds?.foregroundOverride) || '';
  const seedAccent = color(seeds?.primary) || '';
  const surfaceBg = color(appStorage?.hubSurfaceBackgroundColor) || '';
  const colorCustomizations = userSettings && typeof userSettings['workbench.colorCustomizations'] === 'object'
    ? userSettings['workbench.colorCustomizations'] : null;

  return {
    found: Boolean(geminiConfig || appStorage || userSettings || globalStorage),
    themeMode,
    themeId,
    signature: JSON.stringify([themeMode, themeId.toLowerCase(), seedBg.toLowerCase(), seedAccent.toLowerCase(), seedFg.toLowerCase(), surfaceBg.toLowerCase()]),
    seeds: { background: seedBg, foreground: seedFg, accent: seedAccent, surfaceBg },
    colorCustomizations,
    extensionRoots: paths.extensionRoots,
  };
}

function writeThemeSnapshot(theme, options = {}) {
  try {
    const dataDirectory = options.dataDirectory || CONFIG_DIR;
    const selection = readAntigravityThemeSelection(options);
    const normalized = normalizeIdeTheme(theme);
    const payload = {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      themeId: selection.themeId || normalized.colorScheme,
      themeMode: selection.themeMode,
      signature: selection.found ? selection.signature : '',
      theme: normalized,
    };
    fs.mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
    atomicWrite(snapshotFilePath(dataDirectory), JSON.stringify(payload, null, 2) + '\n');
    return payload;
  } catch {
    return null;
  }
}

function readLauncherTheme(options = {}) {
  const dataDirectory = options.dataDirectory || CONFIG_DIR;
  try {
    const selection = readAntigravityThemeSelection(options);
    const snapshot = readJsonSafe(snapshotFilePath(dataDirectory));
    if (snapshot && snapshot.theme && typeof snapshot.theme === 'object') {
      const snapSig = typeof snapshot.signature === 'string' ? snapshot.signature : '';
      const snapId = typeof snapshot.themeId === 'string' ? snapshot.themeId.trim().toLowerCase() : '';
      const currentId = selection.themeId.trim().toLowerCase();
      const snapshotMatches = selection.found
        ? ((snapSig && snapSig === selection.signature) || (!snapSig && snapId && currentId && snapId === currentId))
        : true;
      if (snapshotMatches) {
        return {
          theme: normalizeIdeTheme(snapshot.theme),
          source: 'snapshot',
          themeId: snapshot.themeId || selection.themeId || '',
          themeMode: snapshot.themeMode || selection.themeMode,
          ok: true,
        };
      }
    }

    if (selection.found) {
      let source = 'antigravity-config';
      let base = lookupPresetPalette(selection.themeId, selection.themeMode) || {};
      const extPalette = findExtensionThemeColors(selection.themeId, selection.extensionRoots);
      if (extPalette) {
        base = { ...base, ...extPalette };
        source = 'extension';
      } else if (selection.themeId && lookupPresetPalette(selection.themeId, selection.themeMode)) {
        source = 'preset';
      }
      const overrides = {};
      if (selection.seeds.surfaceBg && !selection.seeds.background) overrides.background = selection.seeds.surfaceBg;
      if (selection.seeds.background) overrides.background = selection.seeds.background;
      if (selection.seeds.foreground) overrides.foreground = selection.seeds.foreground;
      if (selection.seeds.accent) overrides.accent = selection.seeds.accent;
      if (selection.colorCustomizations) {
        Object.assign(overrides, mapVscodeColors(selection.colorCustomizations));
      }
      const merged = { ...base, ...overrides };
      if (Object.keys(merged).length > 0) {
        const theme = normalizeIdeTheme(merged);
        return {
          theme,
          source,
          themeId: selection.themeId || theme.colorScheme,
          themeMode: selection.themeMode,
          ok: true,
        };
      }
    }
  } catch {
    // Quiet fallback to default AGAVA theme.
  }
  const fallback = normalizeIdeTheme(DEFAULT_THEME);
  return { theme: fallback, source: 'default', themeId: 'default', themeMode: fallback.colorScheme, ok: true };
}

module.exports = {
  SNAPSHOT_FILENAME,
  stripJsonComments,
  mapVscodeColors,
  lookupPresetPalette,
  readAntigravityThemeSelection,
  snapshotFilePath,
  writeThemeSnapshot,
  readLauncherTheme,
};
