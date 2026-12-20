'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function rendererFixture() {
  const source = fs.readFileSync(path.join(__dirname, '../src/core/ui/renderer.js'), 'utf8');
  const start = source.indexOf('  function cancelOverlayOpenSchedule(');
  const end = source.indexOf('  function setupOverlay(', start);
  assert.ok(start >= 0 && end > start, 'Native overlay renderer functions exist');
  const classes = () => {
    const values = new Set();
    return { add: value => values.add(value), remove: value => values.delete(value),
      contains: value => values.has(value), toggle: (value, on) => on ? values.add(value) : values.delete(value) };
  };
  const shell = { classList: classes(), offsetWidth: 900, getBoundingClientRect: () => ({ x: 12, y: 12, width: 900, height: 700 }) };
  const backdrop = { hidden: true, classList: classes() };
  const style = { setProperty(key, value) { this[key] = value; } };
  const context = vm.createContext({
    document: { documentElement: { style }, body: { classList: classes() } },
    window: { matchMedia: () => ({ matches: false }) },
    overlay: { open: false, active: false, frame: 0, timer: 0, reduced: false },
    $: selector => selector === '#overlay-shell' ? shell : backdrop,
    innerWidth: 1280, innerHeight: 800,
    requestAnimationFrame: callback => { callback(); return 1; }, cancelAnimationFrame() {},
    setTimeout: () => 2, clearTimeout() {},
  });
  vm.runInContext(source.slice(start, end), context);
  return { context, shell, backdrop, style,
    receive(payload) { context.payload = payload; vm.runInContext('receiveOverlayState(payload)', context); } };
}

test('overlay state applies live IDE theme and opens/closes without obsolete theme controls', () => {
  const fixture = rendererFixture();
  for (const colorScheme of ['dark', 'light']) {
    const background = colorScheme === 'dark' ? '#1f1f1f' : '#ffffff';
    fixture.receive({ overlay: true, open: true, theme: { background, foreground: '#202020', colorScheme, font: 'Segoe UI' } });
    assert.equal(fixture.style['--background'], background);
    assert.equal(fixture.style.colorScheme, colorScheme);
    assert.equal(fixture.style['--font-family'], 'Segoe UI');
    assert.equal(fixture.backdrop.hidden, false);
    assert.equal(fixture.shell.classList.contains('is-open'), true);
  }
  fixture.receive({ overlay: true, open: false });
  assert.equal(fixture.shell.classList.contains('is-open'), false);
  assert.equal(fixture.shell.classList.contains('is-closing'), true);
  fixture.receive({ overlay: true, open: true, reducedMotion: true });
  assert.equal(fixture.shell.classList.contains('is-open'), true);
  assert.equal(fixture.shell.classList.contains('reduced-motion'), true);
});

test('overlay theme ignores invalid tokens and cannot prevent panel opening', () => {
  const fixture = rendererFixture();
  fixture.receive({ overlay: true, open: true, theme: { background: 'url(example.invalid)', font: 'bad; font', colorScheme: 'invalid' } });
  assert.equal(fixture.style['--background'], undefined);
  assert.equal(fixture.style['--font-family'], undefined);
  assert.equal(fixture.style.colorScheme, undefined);
  assert.equal(fixture.shell.classList.contains('is-open'), true);
});

test('custom graphite-purple IDE theme propagates sidebar, surfaces, borders, links, and accent tokens', () => {
  const { normalizeIdeTheme } = require('../src/core/ui-theme.cjs');
  const fixture = rendererFixture();
  const normalized = normalizeIdeTheme({
    background: '#1a1822', sidebar: '#14121b', panel: '#221f2d', input: '#181621',
    button: '#252131', foreground: '#ebe8f5', muted: '#9f99b8', line: '#322d44',
    accent: '#7c3aed', onAccent: '#ffffff',
  });
  fixture.receive({ overlay: true, open: true, theme: normalized });
  assert.equal(fixture.style['--background'], '#1a1822');
  assert.equal(fixture.style['--surface-dialog'], '#1a1822');
  assert.equal(fixture.style['--surface-sidebar'], '#14121b');
  assert.equal(fixture.style['--panel'], '#221f2d');
  assert.equal(fixture.style['--surface-low'], '#221f2d');
  assert.equal(fixture.style['--surface-inset'], '#181621');
  assert.equal(fixture.style['--button'], '#252131');
  assert.equal(fixture.style['--accent'], '#7c3aed');
  assert.match(fixture.style['--accent-outline'], /^rgba\(124,\s*58,\s*237,/);
  assert.ok(fixture.style['--accent-hover'] && fixture.style['--accent-hover'] !== '#2563eb');
  assert.ok(fixture.style['--link'] && fixture.style['--link'] !== '#60a5fa');
  assert.ok(fixture.style['--selection'] && fixture.style['--selection'] !== '#141418');
  assert.ok(fixture.style['--button-hover']);
  assert.ok(fixture.style['--outline']);
});

test('overlay open animation falls back to timer when requestAnimationFrame does not fire', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/core/ui/renderer.js'), 'utf8');
  const start = source.indexOf('  function cancelOverlayOpenSchedule(');
  const end = source.indexOf('  function setupOverlay(', start);
  const classes = () => {
    const values = new Set();
    return { add: value => values.add(value), remove: value => values.delete(value),
      contains: value => values.has(value), toggle: (value, on) => on ? values.add(value) : values.delete(value) };
  };
  const shell = { classList: classes(), offsetWidth: 900, getBoundingClientRect: () => ({ x: 12, y: 12, width: 900, height: 700 }) };
  const backdrop = { hidden: true, classList: classes() };
  const timers = [];
  const context = vm.createContext({
    document: { documentElement: { style: { setProperty() {} } }, body: { classList: classes() } },
    window: { matchMedia: () => ({ matches: false }) },
    overlay: { open: false, active: false, frame: 0, timer: 0, reduced: false },
    $: selector => selector === '#overlay-shell' ? shell : backdrop,
    requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    setTimeout: fn => { timers.push(fn); return timers.length; }, clearTimeout() {},
  });
  vm.runInContext(source.slice(start, end), context);
  context.payload = { overlay: true, open: true };
  vm.runInContext('receiveOverlayState(payload)', context);
  assert.equal(shell.classList.contains('is-open'), false);
  assert.equal(timers.length, 1);
  timers[0]();
  assert.equal(shell.classList.contains('is-open'), true);
});

test('overlay drags strictly by top-left AGAVA icon, closes in place without teleporting, and resets on next open', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/core/ui/renderer.js'), 'utf8');
  const start = source.indexOf('  function cancelOverlayOpenSchedule(');
  const end = source.indexOf('  const removeOverlayListener =', start);
  const classes = () => {
    const values = new Set();
    return { add: value => values.add(value), remove: value => values.delete(value),
      contains: value => values.has(value), toggle: (value, on) => on ? values.add(value) : values.delete(value) };
  };
  const shellListeners = new Map();
  const shellStyle = {
    setProperty(k, v) { this[k] = v; },
    removeProperty(k) { delete this[k]; },
  };
  const shell = {
    style: shellStyle,
    classList: classes(),
    offsetWidth: 900,
    offsetHeight: 700,
    getBoundingClientRect: () => ({ left: 190, top: 50, right: 1090, bottom: 750, width: 900, height: 700 }),
    addEventListener: (name, fn) => {
      if (!shellListeners.has(name)) shellListeners.set(name, []);
      shellListeners.get(name).push(fn);
    },
    setPointerCapture(id) { this.captured = id; },
  };
  const backdrop = { hidden: true, classList: classes(), addEventListener() {} };
  const timers = [];
  const context = vm.createContext({
    document: { documentElement: { style: { setProperty() {} } }, body: { classList: classes() }, addEventListener() {} },
    window: { matchMedia: () => ({ matches: false }), addEventListener() {} },
    overlay: { open: false, active: false, frame: 0, timer: 0, closeTimer: 0, drag: null, dragX: 0, dragY: 0, reduced: false },
    $: selector => selector === '#overlay-shell' ? shell : backdrop,
    available: () => false,
    call: async () => {},
    innerWidth: 1280, innerHeight: 800,
    requestAnimationFrame: cb => { cb(); return 1; }, cancelAnimationFrame() {},
    setTimeout: fn => { timers.push(fn); return timers.length; }, clearTimeout() {},
  });
  vm.runInContext(source.slice(start, end), context);
  vm.runInContext('setupOverlay()', context);

  // Opening always resets drag offset to center.
  context.payload = { overlay: true, open: true };
  vm.runInContext('receiveOverlayState(payload)', context);
  assert.equal(shellStyle['--drag-x'], undefined);
  assert.equal(shellStyle['--drag-y'], undefined);

  const emit = (name, event) => { for (const fn of shellListeners.get(name) || []) fn(event); };
  // Clicking headers, sidebar background, or interactive controls must NOT initiate dragging.
  for (const hit of ['header', 'button', 'label', 'sidebar-only']) {
    emit('pointerdown', {
      button: 0, pointerId: 1, clientX: 300, clientY: 100,
      target: {
        closest: sel => {
          if (hit === 'sidebar-only') return sel === '.sidebar' ? {} : null;
          return sel.includes(hit) ? {} : null;
        },
      },
      preventDefault() {},
    });
    assert.equal(context.overlay.drag, null, `must not drag from ${hit}`);
  }

  // Dragging from .brand-icon inside .sidebar moves via --drag-x/--drag-y and clamps cleanly.
  emit('pointerdown', {
    button: 0, pointerId: 2, clientX: 220, clientY: 80,
    target: { closest: sel => (sel === '.brand-icon' || sel === '.sidebar') ? {} : null },
    preventDefault() {},
  });
  assert.ok(context.overlay.drag);
  emit('pointermove', { pointerId: 2, clientX: 5000, clientY: 5000 });
  assert.equal(shellStyle['--drag-x'], '190px');
  assert.equal(shellStyle['--drag-y'], '50px');
  emit('pointerup', { pointerId: 2 });
  assert.equal(context.overlay.drag, null);

  // Closing MUST keep current --drag-x/--drag-y so close animation happens in place (no teleport).
  timers.length = 0;
  context.payload = { overlay: true, open: false };
  vm.runInContext('receiveOverlayState(payload)', context);
  assert.equal(shell.classList.contains('is-closing'), true);
  assert.equal(shellStyle['--drag-x'], '190px');
  assert.equal(shellStyle['--drag-y'], '50px');

  // After close animation timer fires, position resets back to center for next open.
  assert.equal(timers.length, 1);
  timers[0]();
  assert.equal(shellStyle['--drag-x'], undefined);
  assert.equal(shellStyle['--drag-y'], undefined);
});


test('embedded HTML has balanced explicit tags after UI cleanup', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/core/ui/index.html'), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  const stack = [], voids = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '));
  for (const match of html.matchAll(/<\/?([a-z][\w:-]*)\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi)) {
    const tag = match[1].toLowerCase();
    if (voids.has(tag) || /\/>$/.test(match[0])) continue;
    if (match[0][1] === '/') assert.equal(stack.pop(), tag, 'Matching closing tag: ' + match[0]);
    else stack.push(tag);
  }
  assert.deepEqual(stack, [], 'No unclosed tags');
});

test('close button sits in scrollable topbar flow and provider modal uses theme tokens cleanly', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/core/ui/index.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '../src/core/ui/style.css'), 'utf8');
  assert.match(html, /<div class="window-topbar"><button id="window-close"/);
  assert.doesNotMatch(css, /\.window-close\s*\{[^}]*position:\s*(?:absolute|fixed|sticky)/);
  assert.match(css, /dialog\s*\{[^}]*background:\s*var\(--surface-dialog\)/);
  assert.match(css, /\.preset-box,\s*\.model-form,\s*\.subpanel\s*\{[^}]*background:\s*var\(--panel\)/);
  // Check light theme updates modal scrim and alert tokens too.
  const fixture = rendererFixture();
  fixture.receive({ overlay: true, open: true, theme: { background: '#ffffff', panel: '#f3f3f3', foreground: '#202020', colorScheme: 'light' } });
  assert.equal(fixture.style['--surface-dialog'], '#ffffff');
  assert.equal(fixture.style['--surface-low'], '#f3f3f3');
  assert.equal(fixture.style['--on-error-surface'], '#991b1b');
});

test('global prompt preserve-base checkbox toggles strictly for Replace + Custom and separates label/hint spacing in both blocks', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/core/ui/index.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '../src/core/ui/style.css'), 'utf8');
  const source = fs.readFileSync(path.join(__dirname, '../src/core/ui/renderer.js'), 'utf8');

  // Verify both Google and Global preserve checkboxes use .checkbox-copy with whitespace between label and hint.
  assert.match(html, /id="google-prompt-preserve-row"[^>]*><input id="google-prompt-preserve" type="checkbox" checked><span class="checkbox-copy"><span data-i18n="googlePreserveLabel">[^<]+<\/span>\s+<small id="google-preserve-help"/);
  assert.match(html, /id="global-prompt-preserve-row"[^>]*hidden><input id="global-prompt-preserve" type="checkbox" checked><span class="checkbox-copy"><span data-i18n="googlePreserveLabel">[^<]+<\/span>\s+<small id="global-preserve-help"/);
  assert.match(css, /\.checkbox-copy\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*gap:\s*3px;/);
  assert.match(css, /\.checkbox-copy\s*>\s*small\s*\{[^}]*display:\s*block;/);

  // Execute syncGlobalPromptOptions() directly to verify show/hide/disable/reset behavior.
  const start = source.indexOf('  function syncGlobalPromptOptions(');
  const end = source.indexOf('  function renderGlobalPrompt(', start);
  assert.ok(start >= 0 && end > start, 'syncGlobalPromptOptions exists');
  const els = {
    '#global-prompt-enabled': { checked: true },
    '#global-prompt-mode': { value: 'replace' },
    '#global-prompt-preset': { value: 'opencode' },
    '#global-prompt-preserve': { checked: true, disabled: false },
    '#global-prompt-preserve-row': { hidden: true },
  };
  const ctx = vm.createContext({ $: sel => els[sel] || null });
  vm.runInContext(source.slice(start, end), ctx);

  vm.runInContext('syncGlobalPromptOptions()', ctx);
  assert.equal(els['#global-prompt-preserve-row'].hidden, true);
  assert.equal(els['#global-prompt-preserve'].disabled, true);
  assert.equal(els['#global-prompt-preserve'].checked, true);

  els['#global-prompt-preset'].value = 'custom';
  vm.runInContext('syncGlobalPromptOptions()', ctx);
  assert.equal(els['#global-prompt-preserve-row'].hidden, false);
  assert.equal(els['#global-prompt-preserve'].disabled, false);

  els['#global-prompt-preserve'].checked = false;
  els['#global-prompt-enabled'].checked = false;
  vm.runInContext('syncGlobalPromptOptions()', ctx);
  assert.equal(els['#global-prompt-preserve-row'].hidden, false);
  assert.equal(els['#global-prompt-preserve'].disabled, true);

  els['#global-prompt-enabled'].checked = true;
  els['#global-prompt-mode'].value = 'append';
  vm.runInContext('syncGlobalPromptOptions()', ctx);
  assert.equal(els['#global-prompt-preserve-row'].hidden, true);
  assert.equal(els['#global-prompt-preserve'].disabled, true);

  els['#global-prompt-mode'].value = 'replace';
  els['#global-prompt-preset'].value = 'minimal';
  vm.runInContext('syncGlobalPromptOptions()', ctx);
  assert.equal(els['#global-prompt-preserve-row'].hidden, true);
  assert.equal(els['#global-prompt-preserve'].checked, true);
  assert.equal(els['#global-prompt-preserve'].disabled, true);
});

test('global prompt populates built-in preset text on initial render and on preset change while preserving Custom and manual edits', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/core/ui/renderer.js'), 'utf8');
  const uiHelpers = require('../src/core/ui/ui-helpers.js');

  const startSync = source.indexOf('  function syncGlobalPromptOptions(');
  const endRender = source.indexOf('  function renderStatus(', startSync);
  assert.ok(startSync >= 0 && endRender > startSync, 'renderGlobalPrompt exists');

  const listenerStart = source.indexOf("  $('#global-prompt-preset')?.addEventListener('change',");
  const listenerEnd = source.indexOf("  if ($('#open-global-prompt-file'))", listenerStart);
  assert.ok(listenerStart >= 0 && listenerEnd > listenerStart, 'global preset change handler exists');

  const listeners = {};
  const els = {
    '#global-prompt-enabled': { checked: false, addEventListener(type, fn) { listeners['enabled:' + type] = fn; } },
    '#global-prompt-mode': { value: 'replace', addEventListener(type, fn) { listeners['mode:' + type] = fn; } },
    '#global-prompt-preset': { value: 'opencode', addEventListener(type, fn) { listeners['preset:' + type] = fn; } },
    '#global-prompt-text': { value: '' },
    '#global-prompt-preserve': { checked: true, disabled: false },
    '#global-prompt-preserve-row': { hidden: true },
  };
  const ctx = vm.createContext({
    $: sel => els[sel] || null,
    H: uiHelpers,
    state: { systemPrompt: { enabled: true, mode: 'replace', preset: 'opencode', text: '', preserveIdeBase: true } },
  });
  vm.runInContext(source.slice(startSync, endRender), ctx);
  vm.runInContext(source.slice(listenerStart, listenerEnd), ctx);

  // Initial load with built-in preset and empty saved text fills the preset text automatically.
  vm.runInContext('renderGlobalPrompt()', ctx);
  assert.equal(els['#global-prompt-text'].value, uiHelpers.systemPromptPresetText('opencode'));
  assert.ok(els['#global-prompt-text'].value.length > 0);
  assert.equal(els['#global-prompt-preserve-row'].hidden, true);

  // Selecting Minimal / Zero-Fluff immediately replaces textarea with its preset text.
  els['#global-prompt-preset'].value = 'minimal';
  listeners['preset:change']({ target: els['#global-prompt-preset'] });
  assert.equal(els['#global-prompt-text'].value, uiHelpers.systemPromptPresetText('minimal'));
  assert.ok(els['#global-prompt-text'].value.length > 0);
  assert.equal(els['#global-prompt-preserve-row'].hidden, true);

  // Selecting Custom keeps existing text and reveals preserve-base checkbox.
  els['#global-prompt-text'].value = 'User custom global prompt';
  els['#global-prompt-preset'].value = 'custom';
  listeners['preset:change']({ target: els['#global-prompt-preset'] });
  assert.equal(els['#global-prompt-text'].value, 'User custom global prompt');
  assert.equal(els['#global-prompt-preserve-row'].hidden, false);
  assert.equal(els['#global-prompt-preserve'].disabled, false);

  // Switching back to a built-in preset fills its text and resets/hides preserve-base.
  els['#global-prompt-preserve'].checked = false;
  els['#global-prompt-preset'].value = 'uncensored';
  listeners['preset:change']({ target: els['#global-prompt-preset'] });
  assert.equal(els['#global-prompt-text'].value, uiHelpers.systemPromptPresetText('uncensored'));
  assert.equal(els['#global-prompt-preserve'].checked, true);
  assert.equal(els['#global-prompt-preserve-row'].hidden, true);

  // Re-rendering with Custom saved text preserves empty or user-written text strictly.
  ctx.state.systemPrompt = { enabled: true, mode: 'replace', preset: 'custom', text: '', preserveIdeBase: false };
  vm.runInContext('renderGlobalPrompt()', ctx);
  assert.equal(els['#global-prompt-text'].value, '');
  assert.equal(els['#global-prompt-preserve'].checked, false);
  assert.equal(els['#global-prompt-preserve-row'].hidden, false);

  // Re-rendering with a built-in preset and manually edited saved text does not clobber it.
  ctx.state.systemPrompt = { enabled: true, mode: 'append', preset: 'architect', text: 'Manual override', preserveIdeBase: true };
  vm.runInContext('renderGlobalPrompt()', ctx);
  assert.equal(els['#global-prompt-text'].value, 'Manual override');
});
