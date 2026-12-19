'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { load } = require('./helpers/desktop-dom.cjs');

const makeBridge = ({ debug = false, language = 'ru', confirmed = true } = {}) => {
  const calls = [];
  return {
    calls,
    bridge: {
      initial: async () => ({ profiles: [], providerPresets: [], customPresets: [], language, theme: 'purple', version: '1.1.0',
        supportedVersion: '2.41.1', installDir: '', secureStorage: true, debug, debugLogsPath: 'C:\\Users\\Tester\\AppData\\Roaming\\AGAVA\\debug-logs' }),
      setLanguage: async value => value, setTheme: async value => value,
      openFolder: async key => calls.push(['openFolder', key]),
      confirmClearDebugLogs: async () => { calls.push(['confirmClearDebugLogs']); return confirmed; },
      clearDebugLogs: async () => calls.push(['clearDebugLogs']),
    },
  };
};

test('debug diagnostics panel appears with folder actions and [DEBUG] in title/sidebar only in debug build', async () => {
  const setup = makeBridge({ debug: true });
  const ui = await load(setup.bridge);
  assert.equal(ui.find('#debug-logs-panel').hidden, false);
  assert.equal(ui.find('#debug-logs-path').textContent, 'C:\\Users\\Tester\\AppData\\Roaming\\AGAVA\\debug-logs');
  assert.match(ui.document.title, /\[DEBUG\]/);
  assert.equal(ui.find('#debug-badge').hidden, false);
  await ui.click('#open-debug-logs');
  await ui.click('#clear-debug-logs');
  assert.ok(setup.calls.some(call => call[0] === 'openFolder' && call[1] === 'debug-logs'));
  assert.ok(setup.calls.some(call => call[0] === 'clearDebugLogs'));
});

test('release UI does not expose debug logs controls', async () => {
  const setup = makeBridge({ debug: false, language: 'en' });
  const ui = await load(setup.bridge);
  assert.equal(ui.find('#debug-logs-panel').hidden, true);
  assert.doesNotMatch(ui.document.title, /\[DEBUG\]/);
  assert.equal(ui.find('#debug-badge').hidden, true);
  await ui.click('#clear-debug-logs');
  assert.equal(setup.calls.length, 0);
});

test('clear debug logs requires explicit main-process confirmation', async () => {
  const setup = makeBridge({ debug: true, confirmed: false });
  const ui = await load(setup.bridge);
  await ui.click('#clear-debug-logs');
  assert.ok(setup.calls.some(call => call[0] === 'confirmClearDebugLogs'));
  assert.equal(setup.calls.some(call => call[0] === 'clearDebugLogs'), false);
});

test('debug UI preserves static CSP and supports all three theme selectors without inline styles', () => {
  const html = fs.readFileSync(path.resolve(__dirname, '../src/desktop/index.html'), 'utf8');
  const css = fs.readFileSync(path.resolve(__dirname, '../src/desktop/style.css'), 'utf8');
  assert.match(html, /script-src 'self'; style-src 'self'/);
  assert.doesNotMatch(html, /style\s*=|<script[^>]*>[^<]+/i);
  for (const theme of ['green', 'blue']) assert.match(css, new RegExp(`data-theme="${theme}"`));
  assert.match(css, /--swatch-purple:/);
  assert.match(css, /:root\s*\{/);
});
