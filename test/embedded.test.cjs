'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const vm = require('node:vm');
const { startRouter } = require('../src/core/router.cjs');
const embedded = require('../src/core/embedded.cjs');

const EMBEDDED_PATH = require.resolve('../src/core/embedded.cjs');
async function withFakeElectron(fake, fn) {
  const originalLoad = Module._load;
  let mod;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return fake;
    return originalLoad.apply(this, arguments);
  };
  delete require.cache[EMBEDDED_PATH];
  try {
    mod = require(EMBEDDED_PATH);
    return await fn(mod);
  } finally {
    if (mod) { try { mod.detachHost(); } catch { /* cleanup */ } }
    Module._load = originalLoad;
    delete require.cache[EMBEDDED_PATH];
  }
}
function createFakeElectron() {
  const calls = [];
  const contentsList = [];
  const instances = [];
  const state = { rejectParent: false, shortcutRegisterResult: true, overlaySupport: false };
  const shortcuts = new Map();
  const shortcutLog = [];
  function makeContents(id) {
    const contents = new EventEmitter();
    contents.id = id; contents.mainFrame = {}; contents.sent = [];
    contents.isDestroyed = () => false;
    contents.setWindowOpenHandler = () => {};
    contents.setBackgroundColor = value => { contents.backgroundColor = value; };
    contents.loadFile = () => { queueMicrotask(() => contents.emit('did-finish-load')); return Promise.resolve(); };
    contents.focus = () => {};
    contents.close = () => { contents.destroyed = true; contents.removeAllListeners(); };
    contents.executeJavaScript = async () => ({ background: '#ffffff', foreground: '#111111', sidebar: '#f7f7f7', panel: '#eeeeee', accent: '#0067c0', onAccent: '#ffffff', muted: '#555555', line: '#dddddd', font: 'Segoe UI' });
    contents.send = (channel, payload) => { contents.sent.push([channel, payload]); };
    return contents;
  }
  const ipcMain = { handlers: new Map(), removeHandler(channel) { this.handlers.delete(channel); }, handle(channel, fn) { this.handlers.set(channel, fn); } };
  const dialog = { showMessageBox: async () => ({ response: 1 }), showSaveDialog: async () => ({ canceled: true }), showOpenDialog: async () => ({ canceled: true, filePaths: [] }) };
  const shell = { openExternal: async () => {}, openPath: async () => '' };
  class FakeBrowserWindow extends EventEmitter {
    constructor(options = {}) {
      super();
      if (state.rejectParent && options.parent) throw new Error('parent binding rejected');
      this.options = options;
      this.visible = options.show === true;
      this.focused = false;
      this.destroyed = false;
      this.minimized = false;
      this.bounds = {
        x: Number.isFinite(options.x) ? options.x : 100,
        y: Number.isFinite(options.y) ? options.y : 100,
        width: options.width || 1040, height: options.height || 760,
      };
      this.calls = [];
      this.contentView = state.overlaySupport ? { children: [], addChildView(view) { this.children.push(view); }, removeChildView(view) { this.children = this.children.filter(item => item !== view); } } : null;
      this.webContents = makeContents(`wc-${instances.length + 1}`);
      this.webContents.setWindowOpenHandler = () => {};
      this.webContents.session = {
        setPermissionRequestHandler() {}, setPermissionCheckHandler() {},
      };
      instances.push(this);
    }
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    isFocused() { return this.focused; }
    isMinimized() { return this.minimized; }
    restore() { this.minimized = false; this.calls.push('restore'); }
    show() { this.visible = true; this.calls.push('show'); this.emit('show'); }
    hide() { this.visible = false; this.focused = false; this.calls.push('hide'); this.emit('hide'); }
    focus() { this.focused = true; this.calls.push('focus'); }
    moveTop() { this.calls.push('moveTop'); }
    setParentWindow(parent) {
      if (state.rejectParent) throw new Error('parent binding rejected');
      this.parent = parent; this.calls.push(['setParentWindow', parent]);
    }
    getParentWindow() { return this.parent || this.options.parent || null; }
    isAlwaysOnTop() { return Boolean(this.alwaysOnTop); }
    setAlwaysOnTop(...args) { this.alwaysOnTop = args[0]; this.calls.push(['setAlwaysOnTop', ...args]); }
    setBounds(bounds) { this.bounds = { ...bounds }; this.calls.push(['setBounds', bounds]); }
    getBounds() { return { ...this.bounds }; }
    getContentBounds() { return { ...this.bounds }; }
    loadFile(file) { this.loadedFile = file; return Promise.resolve(); }
    setBackgroundColor() {}
    destroy() { this.destroyed = true; this.emit('closed'); }
    static getAllWindows() { return instances; }
    static getFocusedWindow() { return instances.find(win => win.isFocused()) || null; }
  }
  class FakeBaseWindow extends FakeBrowserWindow {}
  class FakeWebContentsView {
    constructor(options = {}) { this.options = options; this.webContents = makeContents(`overlay-${instances.length + 1}`); this.bounds = null; }
    setBounds(bounds) { this.bounds = { ...bounds }; }
  }
  const globalShortcut = {
    register(accelerator, callback) {
      shortcutLog.push(['register', accelerator]);
      if (!state.shortcutRegisterResult || shortcuts.has(accelerator)) return false;
      shortcuts.set(accelerator, callback);
      return true;
    },
    unregister(accelerator) {
      shortcutLog.push(['unregister', accelerator]);
      shortcuts.delete(accelerator);
    },
    unregisterAll() { shortcutLog.push(['unregisterAll']); shortcuts.clear(); },
    isRegistered(accelerator) { return shortcuts.has(accelerator); },
    trigger(accelerator) { const callback = shortcuts.get(accelerator); if (callback) callback(); return Boolean(callback); },
  };
  const app = new EventEmitter();
  const webContents = { getAllWebContents: () => contentsList };
  const screen = { getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }] };
  return { app, webContents, screen, globalShortcut, shortcuts, shortcutLog, BrowserWindow: FakeBrowserWindow, BaseWindow: FakeBaseWindow, WebContentsView: FakeWebContentsView, ipcMain, dialog, shell, instances, contentsList, calls, state };
}
function fireInput(contents, input) {
  let prevented = false;
  contents.emit('before-input-event', { preventDefault() { prevented = true; } }, input);
  return prevented;
}

function createFakeDom({ withSettings = true, label = 'Settings', withTestId = true, wslRow = false, sidebarWidth = 260, footerClass = 'flex flex-col gap-px pt-2 px-2' } = {}) {
  class El {
    constructor(tag, rect = { left: 0, top: 0, width: 100, height: 24 }) {
      this.tagName = tag.toUpperCase(); this.attrs = new Map(); this.children = []; this.parentElement = null;
      this.dataset = {}; this._text = ''; this._rect = rect; this._display = 'block'; this._flexDirection = 'row'; this._position = 'static';
      this.style = { cssText: '', position: '', left: '', top: '', right: '', bottom: '', zIndex: '', marginLeft: '', flex: '', maxWidth: '', width: '', paddingRight: '' };
      this.shadowRoot = null;
      this.classList = {
        add: (...names) => { const set = new Set(this.className.split(/\s+/).filter(Boolean)); for (const n of names) set.add(n); this.className = [...set].join(' '); },
        remove: (...names) => { const set = new Set(this.className.split(/\s+/).filter(Boolean)); for (const n of names) set.delete(n); this.className = [...set].join(' '); },
        toggle: (name, on) => { const set = new Set(this.className.split(/\s+/).filter(Boolean)); if (on === undefined ? !set.has(name) : on) set.add(name); else set.delete(name); this.className = [...set].join(' '); },
        contains: name => this.className.split(/\s+/).includes(name),
      };
    }
    setAttribute(key, value) {
      this.attrs.set(key, String(value));
      if (key.startsWith('data-')) this.dataset[key.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(value);
    }
    get id() { return this.attrs.get('id') || ''; }
    set id(value) { this.attrs.set('id', String(value)); }
    getAttribute(key) { return this.attrs.has(key) ? this.attrs.get(key) : null; }
    get className() { return this.attrs.get('class') || ''; }
    set className(value) { this.attrs.set('class', String(value)); }
    get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
    set textContent(value) { this._text = String(value); this.children = []; }
    get isConnected() { let node = this; while (node.parentElement) node = node.parentElement; return node.tagName === 'BODY'; }
    append(...nodes) { for (const node of nodes) { node.remove(); node.parentElement = this; this.children.push(node); } }
    insertBefore(node, reference) {
      node.remove();
      const index = reference ? this.children.indexOf(reference) : -1;
      if (index < 0) this.children.push(node); else this.children.splice(index, 0, node);
      node.parentElement = this; return node;
    }
    remove() { if (this.parentElement) { this.parentElement.children = this.parentElement.children.filter(child => child !== this); this.parentElement = null; } }
    get firstChild() { return this.children[0] || null; }
    get previousElementSibling() { if (!this.parentElement) return null; const index = this.parentElement.children.indexOf(this); return index > 0 ? this.parentElement.children[index - 1] : null; }
    get nextSibling() { if (!this.parentElement) return null; const index = this.parentElement.children.indexOf(this); return index >= 0 ? this.parentElement.children[index + 1] || null : null; }
    contains(node) { return node === this || this.children.some(child => child.contains(node)); }
    getBoundingClientRect() { const rect = this._rect; return { ...rect, right: rect.left + rect.width, bottom: rect.top + rect.height }; }
    addEventListener(type, fn) { if (type === 'click') this._click = fn; }
    attachShadow() { const shadow = new El('shadow'); shadow.adoptedStyleSheets = []; this.shadowRoot = shadow; return shadow; }
    matches(selector) {
      return String(selector).split(',').some(part => {
        const token = part.trim();
        if (!token) return false;
        let rest = token;
        const tagMatch = /^[a-zA-Z][\w-]*/.exec(rest);
        if (tagMatch) {
          if (this.tagName !== tagMatch[0].toUpperCase()) return false;
          rest = rest.slice(tagMatch[0].length);
        }
        while (rest.length) {
          if (rest.startsWith('.')) {
            const m = /^\.([\w-]+)/.exec(rest);
            if (!m || !this.className.split(/\s+/).includes(m[1])) return false;
            rest = rest.slice(m[0].length);
          } else if (rest.startsWith('#')) {
            const m = /^#([\w-]+)/.exec(rest);
            if (!m || this.attrs.get('id') !== m[1]) return false;
            rest = rest.slice(m[0].length);
          } else if (rest.startsWith('[')) {
            const m = /^\[([^=\]]+)(?:="([^"]*)")?\]/.exec(rest);
            if (!m) return false;
            const actual = this.attrs.get(m[1]);
            if (m[2] === undefined ? actual === undefined : actual !== m[2]) return false;
            rest = rest.slice(m[0].length);
          } else return false;
        }
        return true;
      });
    }
    querySelectorAll(selector) {
      const found = [];
      for (const child of this.children) { if (child.matches(selector)) found.push(child); found.push(...child.querySelectorAll(selector)); }
      return found;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    closest(selector) { let node = this; while (node) { if (node.matches(selector)) return node; node = node.parentElement; } return null; }
  }
  const body = new El('body', { left: 0, top: 0, width: 1280, height: 800 });
  const sidebar = new El('nav', { left: 0, top: 0, width: sidebarWidth, height: 800 });
  sidebar.setAttribute('role', 'navigation'); sidebar.setAttribute('aria-label', 'Sidebar');
  sidebar.className = 'h-full w-full flex flex-col pb-2 bg-sidebar';
  sidebar._display = 'flex'; sidebar._flexDirection = 'column';
  body.append(sidebar);
  const footer = new El('div', { left: 8, top: 690, width: sidebarWidth - 16, height: 100 });
  footer.className = footerClass; footer._display = 'flex'; footer._flexDirection = 'column';
  sidebar.append(footer);
  if (withSettings) {
    const row = new El('button', { left: 16, top: 700, width: sidebarWidth - 32, height: 28 });
    row.className = 'agy-button agy-button-custom inline-flex items-center justify-start min-w-0 gap-1.5 px-2 rounded-lg py-1.5';
    row.textContent = label;
    if (withTestId) row.setAttribute('data-testid', 'settings-button');
    if (wslRow) {
      const wrap = new El('div', { left: 8, top: 700, width: 244, height: 28 });
      wrap.className = 'flex items-center min-w-0'; wrap._display = 'flex'; wrap._flexDirection = 'row';
      row._rect = { left: 16, top: 700, width: 150, height: 28 };
      wrap.append(row); footer.append(wrap);
    } else footer.append(row);
  }
  const document = {
    body, documentElement: { clientWidth: 1280, clientHeight: 800 },
    createElement: tag => new El(tag, { left: 214, top: 702, width: 80, height: 28 }),
    createElementNS: (namespace, tag) => { const node = new El(tag, { left: 214, top: 702, width: 16, height: 16 }); node.namespaceURI = namespace; return node; },
    getElementById: id => {
      const walk = node => { if (node.getAttribute && node.getAttribute('id') === id) return node; for (const child of node.children || []) { const hit = walk(child); if (hit) return hit; } return null; };
      return walk(body);
    },
    querySelectorAll: selector => body.querySelectorAll(selector),
  };
  const window = { innerWidth: 1280, innerHeight: 800, addEventListener() {} };
  return { document, window, sidebar, footer, body, El };
}
function runPillScript(script, options = {}) {
  const dom = createFakeDom(options);
  const warnings = [];
  const context = vm.createContext({
    document: dom.document, window: dom.window,
    console: { warn: (...args) => warnings.push(args.join(' ')), info() {}, log() {}, error() {} },
    CSSStyleSheet: class { replaceSync() {} },
    MutationObserver: class { observe() {} },
    getComputedStyle: el => ({ display: el._display || 'block', flexDirection: el._flexDirection || 'row', position: el.style.position || el._position || 'static' }),
    setTimeout, clearTimeout, Math, Date, String, AbortController, JSON,
  });
  vm.runInContext(script, context);
  return { ...dom, warnings };
}

async function request(url, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, options, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}
async function post(url, headers = {}, body = undefined) {
  return request(url, { method: 'POST', headers, body });
}

test('loopback UI trigger requires POST, loopback host, valid origin and per-session random token', async t => {
  let triggered = 0;
  const token = 'a'.repeat(48);
  const router = await startRouter({ loadModels: () => [], uiTrigger: { token, onTrigger: () => { triggered++; } } });
  t.after(router.close);
  assert.ok(router.uiTriggerUrl);
  assert.equal(router.uiTriggerToken, token);
  assert.match(router.uiTriggerUrl, /^http:\/\/127\.0\.0\.1:\d+\/agava-ui\/[a-f0-9]{48}$/);
  const triggerHost = new URL(router.uiTriggerUrl).host;
  const ok = await post(router.uiTriggerUrl, { 'x-agava-trigger': token, origin: 'http://127.0.0.1:9999', host: triggerHost });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers['access-control-allow-origin'], 'http://127.0.0.1:9999');
  assert.equal(triggered, 1);
  const badToken = await post(router.uiTriggerUrl, { 'x-agava-trigger': 'b'.repeat(48), host: triggerHost });
  assert.equal(badToken.status, 403);
  const missingToken = await post(router.uiTriggerUrl, { host: triggerHost });
  assert.equal(missingToken.status, 403);
  const badOrigin = await post(router.uiTriggerUrl, { 'x-agava-trigger': token, origin: 'https://evil.example', host: triggerHost });
  assert.equal(badOrigin.status, 403);
  const badHost = await post(router.uiTriggerUrl, { 'x-agava-trigger': token, host: 'evil.example' });
  assert.equal(badHost.status, 403);
  const get = await new Promise((resolve, reject) => http.get(router.uiTriggerUrl, res => { res.resume(); resolve(res.statusCode); }).on('error', reject));
  assert.equal(get, 403);
  assert.equal(triggered, 1);
  const normalWithOrigin = await fetch(`${router.cloudUrl}/v1internal:fetchAvailableModels`, { method: 'POST', headers: { origin: 'http://127.0.0.1:1' }, body: '{}' });
  assert.equal(normalWithOrigin.status, 403);
  const preflight = await request(router.uiTriggerUrl, {
    method: 'OPTIONS', headers: { origin: 'http://127.0.0.1:9999', 'access-control-request-method': 'POST', 'access-control-request-headers': 'x-agava-trigger', host: triggerHost },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers['access-control-allow-origin'], 'http://127.0.0.1:9999');
  assert.match(String(preflight.headers['access-control-allow-headers']), /x-agava-trigger/i);
  assert.match(String(preflight.headers['access-control-allow-methods']), /POST/);
  const badPreflight = await request(router.uiTriggerUrl, { method: 'OPTIONS', headers: { origin: 'https://evil.example', host: triggerHost } });
  assert.equal(badPreflight.status, 403);
  const nullOrigin = await post(router.uiTriggerUrl, { origin: 'null', host: triggerHost, 'content-type': 'text/plain' }, `${token}:click1`);
  assert.equal(nullOrigin.status, 200);
  assert.equal(triggered, 2);
  const vscodeOrigin = await post(router.uiTriggerUrl, { origin: 'vscode-file://vscode-app', referer: 'vscode-file://vscode-app/whatever', host: triggerHost }, token);
  assert.equal(vscodeOrigin.status, 200);
  assert.equal(triggered, 3);
  const fileOrigin = await post(router.uiTriggerUrl, { origin: 'file://', referer: 'file:///C:/AGAVA/index.html', host: triggerHost }, `${token}:click2`);
  assert.equal(fileOrigin.status, 200);
  assert.equal(triggered, 4);
  const evilReferer = await post(router.uiTriggerUrl, { 'x-agava-trigger': token, origin: 'http://127.0.0.1:9999', referer: 'https://evil.example/page', host: triggerHost });
  assert.equal(evilReferer.status, 200, 'loopback Origin plus valid token is authoritative even with a wrapper Referer');
  const evilOpaque = await post(router.uiTriggerUrl, { 'x-agava-trigger': token, origin: 'null', referer: 'https://evil.example/page', host: triggerHost });
  assert.equal(evilOpaque.status, 403);
  const plain = await startRouter({ loadModels: () => [] });
  t.after(plain.close);
  assert.equal(plain.uiTriggerUrl, null);
  const noUi = await post(plain.cloudUrl.replace(/\/cloud$/, '/agava-ui/' + token), {});
  assert.ok([403, 404].includes(noUi.status));
});

test('embedded runtime constants, pill injection code and host attachment are safe without Electron', () => {
  assert.equal(embedded.RUNTIME_VERSION, '3.0.0');
  assert.deepEqual(embedded.HOTKEY_KEYS, ['F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11']);
  assert.equal(embedded.DEFAULT_HOTKEY, 'F8');
  const script = embedded.pillScript({ healthy: true, debug: true, route: 'custom', triggerUrl: 'http://127.0.0.1:1234/agava-ui/abc', triggerToken: 'abc', consoleToken: 'c'.repeat(48), hotkey: 'F8', icon: 'data:image/png;base64,AAAA' });
  assert.doesNotThrow(() => new Function(script));
  assert.match(script, /attachShadow/);
  assert.match(script, /adoptedStyleSheets/);
  assert.match(script, /CSSStyleSheet/);
  assert.match(script, /AGAVA/);
  assert.match(script, /DBG/);
  assert.match(script, /x-agava-trigger/);
  assert.match(script, /AGAVA_TRIGGER:/);
  assert.match(script, /Settings|Настройки/);
  assert.match(script, /MutationObserver/);
  assert.match(script, /fallback-viewport-bottom/);
  assert.match(script, /fallback-sidebar-bottom/);
  assert.match(script, /sidebar-row/);
  assert.match(script, /data-testid/);
  assert.match(script, /pill anchor diagnostics/);
  assert.match(script, /createElementNS/);
  assert.match(script, /http:\/\/www\.w3\.org\/2000\/svg/);
  assert.match(script, /currentColor/);
  assert.doesNotMatch(script, /createElement\('img'\)/);
  assert.match(embedded.PILL_STYLE, /.agava-pill/);
  assert.match(embedded.PILL_STYLE, /#1b1d22/);
  assert.equal(embedded.PILL_ICON_DATA_URI, '');
  assert.equal(typeof embedded.attachHost, 'function');
  assert.equal(typeof embedded.detachHost, 'function');
  assert.equal(typeof embedded.createLoopbackTriggerToken, 'function');
  assert.match(embedded.createLoopbackTriggerToken(), /^[a-f0-9]{48}$/);
  assert.equal(typeof embedded.getEmbeddedWindow, 'function');
  assert.equal(typeof embedded.isHotkeyInput, 'function');
  assert.equal(typeof embedded.setHotkeyPreference, 'function');
  const source = fs.readFileSync(path.resolve(__dirname, '../src/core/embedded.cjs'), 'utf8');
  assert.match(source, /agava:/);
  assert.match(source, /partition: 'agava-runtime'/);
  assert.match(source, /setPermissionRequestHandler/);
  assert.match(source, /event\.sender === win\.webContents/);
  assert.match(source, /event\.senderFrame === win\.webContents\.mainFrame/);
  assert.match(source, /app\.relaunch\(\)/);
  assert.match(source, /app\.quit\(\)/);
  assert.match(source, /before-input-event/);
  assert.match(source, /globalShortcut\.register/);
  assert.match(source, /globalShortcut\.unregister/);
  assert.match(source, /web-contents-created/);
  assert.match(source, /setParentWindow/);
  assert.match(source, /setAlwaysOnTop\(true, level \|\| 'floating'\)/);
  assert.match(source, /parent: host/);
  assert.match(source, /movable: true/);
  assert.match(source, /windowBounds/);
  assert.doesNotMatch(source, /agava:patterns-(?:dump|update|reset)/);
  assert.doesNotMatch(source, /agava:model-catalog|agava:dump-google-models/);
  assert.match(source, /agava:set-hotkey/);
  const uiDir = path.resolve(__dirname, '../src/core/ui');
  const html = fs.readFileSync(path.join(uiDir, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(uiDir, 'style.css'), 'utf8');
  const renderer = fs.readFileSync(path.join(uiDir, 'renderer.js'), 'utf8');
  assert.doesNotMatch(html, /window-titlebar/);
  assert.match(html, /id="window-close"/);
  assert.match(html, /<title>AGAVA<\/title>/);
  assert.match(css, /-webkit-app-region:\s*drag/);
  assert.match(css, /-webkit-app-region:\s*no-drag/);
  assert.match(css, /user-select:\s*none/);
  assert.match(renderer, /closeWindow/);
  assert.match(html, /id="hotkey-select"/);
  assert.doesNotMatch(html, /id="patterns-(?:dump|update|reset)"/);
  assert.doesNotMatch(html, /id="dump-google-models"|id="model-picker"/);
  assert.match(html, /assets\/icon-64\.png/);
});

test('WebContentsView overlay attaches, resizes with host, and removes after close animation', async t => {
  const fake = createFakeElectron();
  fake.state.overlaySupport = true;
  await withFakeElectron(fake, async mod => {
    const host = new fake.BrowserWindow({ width: 1280, height: 800, show: true }); host.focused = true;
    const view = mod.createEmbeddedWindow({ parent: host });
    assert.equal(view.overlay, true);
    mod.showEmbeddedWindow();
    assert.equal(host.contentView.children.length, 1);
    assert.deepEqual(mod.getEmbeddedWindow().getBounds(), { x: 0, y: 0, width: 1280, height: 800 });
    host.bounds.width = 900; host.bounds.height = 600; host.emit('resize');
    assert.deepEqual(mod.getEmbeddedWindow().getBounds(), { x: 0, y: 0, width: 900, height: 600 });
    mod.hideEmbeddedWindow();
    assert.equal(host.contentView.children.length, 1);
    await new Promise(resolve => setTimeout(resolve, 260));
    assert.equal(host.contentView.children.length, 0);
  });
});

test('fallback BrowserWindow always re-centers over host window on reopen after dragging', async t => {
  const fake = createFakeElectron();
  fake.state.overlaySupport = false;
  await withFakeElectron(fake, async mod => {
    const host = new fake.BrowserWindow({ x: 100, y: 80, width: 1280, height: 800, show: true });
    host.focused = true;
    const win = mod.createEmbeddedWindow({ parent: host });
    assert.ok(!win.overlay);
    const initial = { ...win.getBounds() };
    win.setBounds({ x: 0, y: 0, width: 900, height: 600 });
    win.emit('moved');
    mod.hideEmbeddedWindow();
    mod.showEmbeddedWindow();
    const reopened = win.getBounds();
    assert.equal(reopened.x, initial.x);
    assert.equal(reopened.y, initial.y);
  });
});

test('F8 hotkey works through before-input-event fallback and globalShortcut registers only while app is focused', async () => {
  const fake = createFakeElectron();
  await withFakeElectron(fake, async mod => {
    const host = new fake.BrowserWindow({ width: 1280, height: 800, show: true });
    host.focused = true;
    fake.contentsList.push(host.webContents);
    mod.attachHost({ triggerUrl: 'http://127.0.0.1:1/agava-ui/' + 'a'.repeat(48), triggerToken: 'a'.repeat(48) });
    mod.attachHost({});
    assert.equal(host.webContents.listenerCount('before-input-event'), 1);
    // Host focused at attach time -> globalShortcut registered for default F8.
    assert.equal(fake.shortcuts.has('F8'), true);
    assert.equal(mod.hotkeyStatusPayload().registered, true);
    // Hotkey presses are intentionally not debounced: open -> close is immediate.
    const win = mod.getEmbeddedWindow();
    assert.equal(fake.globalShortcut.trigger('F8'), true);
    assert.equal(win.isVisible(), true);
    assert.equal(fake.globalShortcut.trigger('F8'), true);
    assert.equal(win.isVisible(), false);
    assert.equal(fireInput(host.webContents, { type: 'keyDown', key: 'F8', code: 'F8', control: false, shift: false, alt: false, meta: false, isAutoRepeat: false }), true);
    assert.equal(win.isVisible(), false);
    // Ctrl+Shift+A and other F-keys no longer toggle.
    assert.equal(fireInput(host.webContents, { type: 'keyDown', key: 'ф', code: 'KeyA', control: true, shift: true, alt: false, meta: false, isAutoRepeat: false }), false);
    assert.equal(fireInput(host.webContents, { type: 'keyDown', key: 'F7', code: 'F7', control: false, shift: false, alt: false, meta: false, isAutoRepeat: false }), false);
    assert.equal(fireInput(host.webContents, { type: 'keyDown', key: 'F8', code: 'F8', control: false, shift: false, alt: false, meta: false, isAutoRepeat: true }), false);
    // Blur is deferred, so a host -> AGAVA hand-off does not unregister.
    host.focused = false; win.focused = true;
    fake.app.emit('browser-window-blur', {}, host);
    assert.equal(fake.shortcuts.has('F8'), true);
    fake.app.emit('browser-window-focus', {}, win);
    await new Promise(resolve => setTimeout(resolve, 180));
    assert.equal(fake.shortcuts.has('F8'), true);
    // Leaving every process window releases after the grace period.
    win.focused = false;
    fake.app.emit('browser-window-blur', {}, win);
    await new Promise(resolve => setTimeout(resolve, 180));
    assert.equal(fake.shortcuts.has('F8'), false);
    // Focus registers it again.
    host.focused = true;
    fake.app.emit('browser-window-focus', {}, host);
    assert.equal(fake.shortcuts.has('F8'), true);
    // Button-only mode unregisters and disables before-input-event hotkey.
    mod.setHotkeyPreference('off');
    assert.equal(fake.shortcuts.size, 0);
    host.focused = true;
    fake.app.emit('browser-window-focus', {}, host);
    assert.equal(fake.shortcuts.size, 0);
    assert.equal(fireInput(host.webContents, { type: 'keyDown', key: 'F8', code: 'F8', control: false, shift: false, alt: false, meta: false, isAutoRepeat: false }), false);
    // Configurable key F6 works when enabled again.
    mod.setHotkeyPreference('F6');
    assert.equal(fake.shortcuts.has('F6'), true);
    assert.throws(() => mod.setHotkeyPreference('F12'), /Unsupported hotkey/);
    assert.equal(mod.hotkeyStatusPayload().hotkey, 'F6');
    // Esc hides only the embedded window's own webContents.
    win.visible = true; win.focused = true;
    assert.equal(fireInput(win.webContents, { type: 'keyDown', key: 'Escape', code: 'Escape' }), true);
    assert.equal(win.isVisible(), false);
    // Late-created hub contents are picked up once via web-contents-created.
    const lateContents = new (class extends EventEmitter {})();
    lateContents.id = 77; lateContents.mainFrame = {}; lateContents.isDestroyed = () => false;
    lateContents.getURL = () => 'http://127.0.0.1:4444/';
    lateContents.executeJavaScriptInIsolatedWorld = async () => {};
    fake.app.emit('web-contents-created', {}, lateContents);
    fake.app.emit('web-contents-created', {}, lateContents);
    assert.equal(lateContents.listenerCount('before-input-event'), 1);
    mod.setHotkeyPreference('F8');
    mod.detachHost();
    assert.equal(fake.shortcuts.size, 0);
  });
});

test('globalShortcut registration failure falls back to before-input-event without double firing', async () => {
  const fake = createFakeElectron();
  fake.state.shortcutRegisterResult = false;
  await withFakeElectron(fake, async mod => {
    const host = new fake.BrowserWindow({ width: 1280, height: 800, show: true });
    host.focused = true;
    fake.contentsList.push(host.webContents);
    mod.attachHost({});
    assert.equal(mod.hotkeyStatusPayload().registered, false);
    assert.match(mod.hotkeyStatusPayload().error, /returned false/);
    assert.equal(fireInput(host.webContents, { type: 'keyDown', key: 'F8', code: 'F8', control: false, shift: false, alt: false, meta: false, isAutoRepeat: false }), true);
    const win = mod.getEmbeddedWindow();
    assert.equal(win.isVisible(), true);
    // Next distinct press hides immediately, with no 200ms debounce wait.
    const winNow = mod.getEmbeddedWindow();
    winNow.focused = true;
    const second = fireInput(host.webContents, { type: 'keyDown', key: 'F8', code: 'F8', control: false, shift: false, alt: false, meta: false, isAutoRepeat: false });
    assert.equal(second, true);
    assert.equal(winNow.isVisible(), false);
  });
});

test('toggleEmbeddedWindow distinguishes button and hotkey sources and deduplicates click IDs', async () => {
  const fake = createFakeElectron();
  await withFakeElectron(fake, async mod => {
    const host = new fake.BrowserWindow({ width: 1280, height: 800, show: true });
    host.focused = true;
    const win = mod.getEmbeddedWindow({ parent: host });
    assert.equal(win.options.parent, host);
    // Button click when window is visible but focus moved to IDE -> MUST hide.
    win.visible = true; win.focused = false;
    win.calls.length = 0;
    assert.equal(mod.toggleEmbeddedWindow({ source: 'button', clickId: 'click-1', debounceMs: 0 }), true);
    assert.equal(win.isVisible(), false);
    assert.ok(win.calls.includes('hide'));
    assert.ok(!win.calls.includes('show'));
    // Duplicate clickId from the second channel is ignored.
    assert.equal(mod.toggleEmbeddedWindow({ source: 'button', clickId: 'click-1', debounceMs: 0 }), false);
    assert.equal(win.isVisible(), false);
    // Hidden -> button click shows, raises and focuses.
    win.calls.length = 0;
    assert.equal(mod.toggleEmbeddedWindow({ source: 'button', clickId: 'click-2', debounceMs: 0 }), true);
    assert.equal(win.isVisible(), true);
    assert.ok(win.calls.includes('show'));
    assert.ok(win.calls.includes('moveTop'));
    assert.ok(win.calls.includes('focus'));
    // Hotkey with visible + focused hides.
    win.visible = true; win.focused = true; win.calls.length = 0;
    assert.equal(mod.toggleEmbeddedWindow({ source: 'hotkey', debounceMs: 0 }), true);
    assert.equal(win.isVisible(), false);
    assert.ok(win.calls.includes('hide'));
    // Hotkey hides a visible attached window even when focus is in the host IDE.
    win.visible = true; win.focused = false; host.focused = true; win.calls.length = 0;
    assert.equal(mod.toggleEmbeddedWindow({ source: 'hotkey', debounceMs: 0 }), true);
    assert.equal(win.isVisible(), false);
  });
});

test('console trigger channel and HTTP loopback channel share clickId deduplication and log denials', async () => {
  const fake = createFakeElectron();
  await withFakeElectron(fake, async mod => {
    const host = new fake.BrowserWindow({ width: 1280, height: 800, show: true });
    host.focused = true;
    const hub = new (class extends EventEmitter {})();
    hub.id = 99; hub.mainFrame = {}; hub.isDestroyed = () => false;
    hub.getURL = () => 'http://127.0.0.1:5555/';
    hub.executeJavaScriptInIsolatedWorld = async () => {};
    fake.contentsList.push(hub);
    mod.attachHost({ triggerUrl: 'http://127.0.0.1:1/agava-ui/' + 'a'.repeat(48), triggerToken: 'a'.repeat(48) });
    const ctx = mod.runtimeState ? null : null;
    // Access token through console token used by updatePillState payload capture.
    let captured = null;
    hub.executeJavaScriptInIsolatedWorld = async (_world, scripts) => { captured = scripts[0].code; };
    mod.updatePillState();
    const match = /"consoleToken":"([a-f0-9]+)"/.exec(captured || '');
    assert.ok(match, 'pill payload must include a console token');
    const token = match[1];
    const win = mod.getEmbeddedWindow({ parent: host });
    win.visible = false; win.focused = false;
    hub.emit('console-message', { message: '[AGAVA_TRIGGER:' + token + ':click-xyz]' }, 2, '');
    assert.equal(win.isVisible(), true);
    assert.equal(mod.toggleEmbeddedWindow({ source: 'button', clickId: 'click-xyz', debounceMs: 0 }), false);
    assert.equal(win.isVisible(), true, 'second transport cannot toggle the same click twice');
    hub.emit('console-message', { message: '[AGAVA_TRIGGER:invalid:click-bad]' }, 2, '');
    assert.equal(win.isVisible(), true, 'invalid token cannot toggle');
  });
});

test('pill mounts in the Settings footer row and remains inside the sidebar without Settings', () => {
  const payload = { version: '3.0.0', enabled: true, healthy: true, hotkey: 'F8', triggerUrl: 'http://127.0.0.1:1/agava-ui/' + 'a'.repeat(48), triggerToken: 'a'.repeat(48) };
  for (const withSettings of [true, false]) {
    const dom = createFakeDom({ withSettings });
    const context = vm.createContext({
      document: dom.document, window: dom.window, console: { warn() {}, info() {}, log() {}, error() {} },
      CSSStyleSheet: class { replaceSync() {} }, MutationObserver: class { observe() {} },
      getComputedStyle: el => ({ display: el._display || 'block', flexDirection: el._flexDirection || 'row', position: el._position || 'static' }),
      setTimeout, clearTimeout, Math, Date, String, AbortController, JSON,
    });
    vm.runInContext(embedded.pillScript(payload), context);
    const pill = dom.document.getElementById('agava-shadow-host');
    assert.ok(pill);
    assert.equal(pill.dataset.placement, withSettings ? 'sidebar-row' : 'fallback-sidebar-bottom');
  }
});

const plainF8 = { type: 'keyDown', key: 'F8', code: 'F8', control: false, shift: false, alt: false, meta: false, isAutoRepeat: false };

test('focus hand-offs cancel blur release, keep all process windows registered, and repair actual lost registration', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fake = createFakeElectron();
  await withFakeElectron(fake, async mod => {
    const host = new fake.BrowserWindow({ show: true });
    host.focused = true; fake.contentsList.push(host.webContents);
    mod.attachHost({}); mod.setHotkeyPreference('F8');
    const win = mod.getEmbeddedWindow({ parent: host });
    const unregisters = () => fake.shortcutLog.filter(([name]) => name === 'unregister').length;
    const initialUnregisters = unregisters();
    host.focused = false; host.emit('blur');
    assert.equal(fake.globalShortcut.isRegistered('F8'), true, 'no synchronous unregister on host blur');
    t.mock.timers.tick(100);
    win.focused = true; win.emit('focus');
    t.mock.timers.tick(200);
    assert.equal(unregisters(), initialUnregisters);
    win.focused = false; win.emit('blur');
    t.mock.timers.tick(90);
    host.focused = true; host.emit('focus');
    t.mock.timers.tick(180);
    assert.equal(unregisters(), initialUnregisters, 'reverse focus transfer must also stay registered');
    const other = new fake.BaseWindow({ show: true });
    host.focused = false; other.focused = true;
    fake.app.emit('browser-window-blur', {}, host);
    t.mock.timers.tick(200);
    assert.equal(fake.globalShortcut.isRegistered('F8'), true, 'a different process window counts as focus');
    fake.shortcuts.delete('F8');
    assert.equal(mod.hotkeyStatusPayload().registered, false);
    fake.app.emit('browser-window-focus', {}, other);
    assert.equal(fake.globalShortcut.isRegistered('F8'), true, 'actual registration is repaired despite stale tracking');
    other.focused = false;
    fake.app.emit('browser-window-blur', {}, other);
    t.mock.timers.tick(149);
    assert.equal(fake.globalShortcut.isRegistered('F8'), true);
    t.mock.timers.tick(1);
    assert.equal(fake.globalShortcut.isRegistered('F8'), false, 'only all-process focus loss releases F8');
    host.focused = true; host.emit('focus');
    assert.equal(fake.globalShortcut.isRegistered('F8'), true);
    host.focused = false; host.emit('blur');
    mod.setHotkeyPreference('off');
    host.focused = true; host.emit('focus'); t.mock.timers.tick(200);
    assert.equal(fake.shortcuts.size, 0, 'off cancels pending release and never re-registers');
    mod.setHotkeyPreference('F8');
    host.focused = false; host.emit('blur');
    mod.detachHost(); host.focused = true; host.emit('focus'); t.mock.timers.tick(200);
    assert.equal(fake.shortcuts.size, 0, 'detach clears the timer and suspends old per-window listeners');
  });
});

test('registered hotkey is authoritative in both input orders and distinct rapid presses never debounce', async () => {
  const fake = createFakeElectron();
  await withFakeElectron(fake, async mod => {
    const host = new fake.BrowserWindow({ show: true }); host.focused = true;
    fake.contentsList.push(host.webContents); mod.attachHost({}); mod.setHotkeyPreference('F8');
    const win = mod.getEmbeddedWindow({ parent: host });
    fireInput(host.webContents, plainF8);
    assert.equal(win.isVisible(), false, 'input before global callback is swallowed while registered');
    fake.globalShortcut.trigger('F8'); assert.equal(win.isVisible(), true);
    fireInput(host.webContents, plainF8); assert.equal(win.isVisible(), true, 'input after global callback cannot double-toggle');
    win.focused = false; host.focused = true;
    fake.globalShortcut.trigger('F8'); assert.equal(win.isVisible(), false, 'attached window hides despite IDE input focus');
    fake.globalShortcut.trigger('F8'); assert.equal(win.isVisible(), true);
    fake.globalShortcut.trigger('F8'); assert.equal(win.isVisible(), false, 'no inter-press cooldown');
    mod.toggleEmbeddedWindow({ source: 'button', clickId: 'independent-button', debounceMs: 0 });
    assert.equal(win.isVisible(), true, 'button is independent of immediately preceding hotkey');
    fake.globalShortcut.trigger('F8'); assert.equal(win.isVisible(), false);
    win.visible = true; win.minimized = true; win.focused = false; host.focused = true;
    win.calls.length = 0;
    fake.globalShortcut.trigger('F8');
    assert.equal(win.minimized, false); assert.equal(win.isVisible(), true);
    for (const call of ['restore', 'show', 'moveTop', 'focus']) assert.ok(win.calls.includes(call), call);
    fake.globalShortcut.trigger('F8'); assert.equal(win.isVisible(), false);
    // A genuinely unbound, non-topmost window behind the host raises, rather than hiding.
    win.parent = null; win.options.parent = null; win.visible = true; win.focused = false;
    const ctx = mod.buildRuntimeContext(); ctx.boundHostWindow = null; ctx.useAlwaysOnTopFallback = false; ctx.alwaysOnTopActive = false;
    mod.toggleEmbeddedWindow({ source: 'hotkey' });
    assert.equal(win.isVisible(), true); assert.equal(win.isFocused(), true);
  });
});


test('loopback preflight accepts IDE wrapper Referer; hostile Origin, Host and unauthenticated POST remain denied', async t => {
  const received=[]; const token='b'.repeat(48);
  const router=await startRouter({loadModels:()=>[],uiTrigger:{token,onTrigger:value=>received.push(value)}});t.after(router.close);
  const origin='http://127.0.0.1:12345', host=new URL(router.uiTriggerUrl).host;
  const headers={origin,referer:origin+'/ide/window/settings',host,'access-control-request-method':'POST','access-control-request-headers':'x-agava-trigger'};
  const preflight=await request(router.uiTriggerUrl,{method:'OPTIONS',headers});assert.equal(preflight.status,204);assert.equal(preflight.headers['access-control-allow-origin'],origin);assert.equal(received.length,0);
  assert.equal((await request(router.uiTriggerUrl,{method:'OPTIONS',headers:{...headers,origin:'https://foreign.test'}})).status,403);
  assert.equal((await request(router.uiTriggerUrl,{method:'OPTIONS',headers:{...headers,host:'foreign.test'}})).status,403);
  assert.equal((await post(router.uiTriggerUrl,{origin,referer:headers.referer,host})).status,403);
  const rect={x:24,y:700,width:82,height:28};
  assert.equal((await post(router.uiTriggerUrl,{origin,referer:headers.referer,host,'x-agava-trigger':token},token+':geometry|'+JSON.stringify(rect))).status,200);
  assert.deepEqual(received,[{clickId:'geometry',rect}]);
});

test('overlay lifecycle samples theme and button geometry, cancels close, rebinds hosts, and removes all listeners', async () => {
  const fake=createFakeElectron();fake.state.overlaySupport=true;
  await withFakeElectron(fake,async mod=>{
    const host=new fake.BrowserWindow({width:1280,height:800,show:true});host.focused=true;
    const win=mod.getEmbeddedWindow({parent:host});assert.equal(win.overlay,true);
    const rect={x:24,y:740,width:80,height:28};mod.showEmbeddedWindow({rect});
    await new Promise(resolve=>setImmediate(resolve));
    const child=host.contentView.children[0], wc=win.webContents;
    assert.equal(wc.backgroundColor,'#00000000');assert.equal(wc.listenerCount('before-input-event'),1);
    let prevented=false;wc.emit('will-navigate',{preventDefault(){prevented=true;}});assert.equal(prevented,true);
    const opened=wc.sent.filter(([channel,payload])=>channel==='agava:overlay-state'&&payload.open).at(-1)[1];
    assert.deepEqual(opened.rect,rect);assert.equal(opened.theme.background,'#ffffff');assert.equal(opened.theme.colorScheme,'light');
    for(const event of ['resize','maximize','unmaximize','enter-full-screen','leave-full-screen']){host.bounds.width-=10;host.emit(event);assert.equal(child.bounds.width,host.bounds.width);}
    mod.hideEmbeddedWindow();assert.equal(win.isVisible(),false);assert.equal(host.contentView.children.length,1);
    mod.toggleEmbeddedWindow({source:'hotkey'});assert.equal(win.isVisible(),true);
    await new Promise(resolve=>setTimeout(resolve,180));assert.equal(host.contentView.children.length,1);
    mod.hideEmbeddedWindow();mod.toggleEmbeddedWindow({source:'button',debounceMs:0});
    await new Promise(resolve=>setTimeout(resolve,180));assert.equal(host.contentView.children.length,1);
    const next=new fake.BrowserWindow({width:1000,height:700,show:true});host.focused=false;next.focused=true;mod.bindHostWindow(next);
    fake.app.emit('browser-window-focus',{},next);assert.equal(host.contentView.children.length,0);assert.equal(next.contentView.children[0],child);
    assert.equal(host.listenerCount('resize'),0);assert.equal(next.listenerCount('resize'),1);
    next.bounds.height=650;next.emit('resize');assert.equal(child.bounds.height,650);
    mod.hideEmbeddedWindow();assert.equal(next.contentView.children.length,1);
    await new Promise(resolve=>setTimeout(resolve,180));assert.equal(next.contentView.children.length,0);assert.ok(next.calls.includes('focus'));
    mod.showEmbeddedWindow();assert.equal(next.contentView.children.length,1);
    mod.hideEmbeddedWindow();mod.detachHost();assert.equal(next.contentView.children.length,0);assert.equal(wc.destroyed,true);
    for(const event of ['resize','maximize','unmaximize','enter-full-screen','leave-full-screen','closed','focus','blur','show','hide']){assert.equal(host.listenerCount(event),0,event);assert.equal(next.listenerCount(event),0,event);}
    assert.equal(wc.listenerCount('before-input-event'),0);assert.equal(fake.app.listenerCount('browser-window-focus'),0);assert.equal(fake.app.listenerCount('before-quit'),0);
    await new Promise(resolve=>setTimeout(resolve,180));assert.equal(next.contentView.children.length,0);
  });
});

test('overlay construction failure falls back to guarded frameless BrowserWindow', async () => {
  const fake=createFakeElectron();fake.state.overlaySupport=true;fake.WebContentsView=class {constructor(){throw Error('View unavailable');}};
  await withFakeElectron(fake,async mod=>{
    const host=new fake.BrowserWindow({width:1200,height:800,show:true});host.focused=true;
    const win=mod.getEmbeddedWindow({parent:host});assert.notEqual(win.overlay,true);assert.equal(win.options.frame,false);
    assert.equal(win.options.webPreferences.sandbox,true);assert.equal(win.options.webPreferences.contextIsolation,true);
    mod.showEmbeddedWindow();assert.equal(win.isVisible(),true);mod.hideEmbeddedWindow();assert.equal(win.isVisible(),false);
    assert.equal(win.webContents.listenerCount('will-navigate'),1);
  });
});

test('embedded model check uses resolvedModel, confirms natively, and runs structured diagnostics through relay', async () => {
  const fake = createFakeElectron();
  const secret = 'fixture-secret-api-key-123456';
  const upstreamCalls = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    upstreamCalls.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'BRIDGE_DIAGNOSTIC_OK' }, finish_reason: 'stop' }] }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  try {
    await withFakeElectron(fake, async mod => {
      const store = mod.configStore();
      store.save({
        name: 'Relay fixture', baseUrl: `http://127.0.0.1:${upstream.address().port}/v1`, apiMode: 'chat', apiKey: secret,
        enabled: false, relay: { enabled: true, proxyMode: 'direct' }, models: [{ model: 'fixture-model', enabled: false }],
      });
      const profile = store.list().find(item => item.name === 'Relay fixture');
      // Fake relay manager mirrors RelayManager: loops back to upstream with the decrypted credentials.
      const relayManager = {
        ensure: async () => ({
          baseUrl: `http://127.0.0.1:${upstream.address().port}/v1`,
          headers: { authorization: `Bearer ${store.unseal(store.read().profiles.find(item => item.id === profile.id)).apiKey}` },
        }),
      };
      mod.buildRuntimeContext({ relayManager });
      const host = new fake.BrowserWindow({ width: 1200, height: 800, show: true });
      const win = mod.getEmbeddedWindow({ parent: host });
      mod.registerIpcHandlers();
      const handler = fake.ipcMain.handlers.get('agava:test-model');
      assert.equal(typeof handler, 'function');
      const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
      const result = await handler(event, profile.id, profile.models[0].id, 'text');
      assert.equal(result.ok, true, JSON.stringify(result));
      const report = result.value;
      assert.equal(report.ok, true, JSON.stringify(report));
      assert.equal(report.checks.length, 1);
      assert.equal(report.checks[0].name, 'text');
      assert.equal(report.checks[0].status, 200);
      assert.equal(upstreamCalls.length, 1);
      assert.equal(upstreamCalls[0].headers.authorization, `Bearer ${secret}`);
      assert.doesNotMatch(JSON.stringify(report), new RegExp(secret));
      // Cancelled native confirmation sends no requests.
      fake.dialog.showMessageBox = async () => ({ response: 0 });
      const cancelled = await handler(event, profile.id, profile.models[0].id, 'text');
      assert.deepEqual(cancelled.value, { canceled: true, checks: [] });
      assert.equal(upstreamCalls.length, 1);
    });
  } finally {
    await new Promise(resolve => { upstream.close(resolve); upstream.closeAllConnections(); });
  }
});

test('embedded model check keeps a safe structured failure reason without leaking API keys', async () => {
  const fake = createFakeElectron();
  const secret = 'fixture-secret-api-key-654321';
  let upstreamPort = 0;
  await withFakeElectron(fake, async mod => {
    const store = mod.configStore();
    store.save({
      name: 'Auth fail fixture', baseUrl: 'http://127.0.0.1:9/v1', apiMode: 'chat', apiKey: secret,
      models: [{ model: 'fixture-model' }],
    });
    const profile = store.list().find(item => item.name === 'Auth fail fixture');
    const host = new fake.BrowserWindow({ width: 1200, height: 800, show: true });
    const win = mod.getEmbeddedWindow({ parent: host });
    mod.registerIpcHandlers();
    const handler = fake.ipcMain.handlers.get('agava:test-model');
    const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    // Local missing-provider/config failures return a safe structured report, not raw IPC errors.
    const missing = await handler(event, 'missing-provider', profile.models[0].id, 'text');
    assert.equal(missing.ok, true, JSON.stringify(missing));
    assert.equal(missing.value.ok, false);
    assert.equal(missing.value.checks[0].category, 'configuration');
    assert.match(missing.value.summary, /configuration is invalid/i);
    assert.doesNotMatch(JSON.stringify(missing), /missing-provider|Save the model first/);
    // Invalid diagnostic kind is still rejected without touching the provider.
    const badKind = await handler(event, profile.id, profile.models[0].id, 'secret-kind');
    assert.equal(badKind.ok, false);
    assert.match(badKind.error, /Invalid diagnostic kind/);
    // Real 401 failure keeps a safe, specific reason and never leaks the provider body/key.
    const upstream = http.createServer((_req, res) => { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: `bad key ${secret}` } })); });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    upstreamPort = upstream.address().port;
    try {
      store.save({ ...profile, baseUrl: `http://127.0.0.1:${upstreamPort}/v1` });
      const failed = await handler(event, profile.id, profile.models[0].id, 'text');
      assert.equal(failed.ok, true);
      const report = failed.value;
      assert.equal(report.ok, false);
      assert.equal(report.checks[0].category, 'authentication');
      assert.equal(report.checks[0].status, 401);
      assert.match(report.summary, /authentication or access was denied/i);
      assert.doesNotMatch(JSON.stringify(report), new RegExp(secret));
      assert.match(report.checks[0].detail, /HTTP 401: bad key \[REDACTED\]/);
    } finally {
      await new Promise(resolve => { upstream.close(resolve); upstream.closeAllConnections(); });
    }
  });
  void upstreamPort;
});

test('overlay mode passes real host BrowserWindow to native dialogs, never the overlay shim', async () => {
  const fake = createFakeElectron();
  fake.state.overlaySupport = true;
  const parents = [];
  fake.dialog.showMessageBox = async parent => { parents.push(['msg', parent]); return { response: 0 }; };
  fake.dialog.showSaveDialog = async parent => { parents.push(['save', parent]); return { canceled: true }; };
  fake.dialog.showOpenDialog = async parent => { parents.push(['open', parent]); return { canceled: true, filePaths: [] }; };
  await withFakeElectron(fake, async mod => {
    const store = mod.configStore();
    store.save({ name: 'Dialog fixture', baseUrl: 'http://127.0.0.1:9/v1', apiMode: 'chat', apiKey: 'k', models: [{ model: 'm' }] });
    const profile = store.list()[0];
    const host = new fake.BrowserWindow({ width: 1200, height: 800, show: true });
    const win = mod.getEmbeddedWindow({ parent: host });
    assert.equal(win.overlay, true);
    mod.registerIpcHandlers();
    const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    await fake.ipcMain.handlers.get('agava:test-model')(event, profile.id, profile.models[0].id, 'text');
    await fake.ipcMain.handlers.get('agava:export-profiles')(event);
    await fake.ipcMain.handlers.get('agava:import-profiles')(event);
    assert.equal(parents.length, 3);
    for (const [kind, parent] of parents) {
      assert.equal(parent, host, `${kind} must receive real host BrowserWindow`);
      assert.notEqual(parent, win, `${kind} must never receive overlay shim`);
    }
  });
});

test('agava:test-model uses real RelayManager with allowDisabled on disabled profiles and stops temporary relay', async t => {
  const fake = createFakeElectron();
  const { RelayManager } = require('../src/core/relay-manager.cjs');
  const secret = 'disabled-relay-secret-987654';
  const seen = [];
  const upstream = http.createServer((req, res) => {
    req.resume();
    seen.push({ url: req.url, auth: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'BRIDGE_DIAGNOSTIC_OK' }, finish_reason: 'stop' }] }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { upstream.close(resolve); upstream.closeAllConnections(); }));
  await withFakeElectron(fake, async mod => {
    const store = mod.configStore();
    store.save({
      name: 'Disabled Relay', baseUrl: `http://127.0.0.1:${upstream.address().port}/v1`, apiMode: 'chat', apiKey: secret,
      enabled: false, relay: { enabled: true, proxyMode: 'direct' }, models: [{ model: 'disabled-m', enabled: false }],
    });
    const profile = store.list().find(item => item.name === 'Disabled Relay');
    const relayManager = new RelayManager({
      directory: path.dirname(store.file),
      loadProfiles: () => store.list(),
      loadCredentials: id => store.unseal(store.read().profiles.find(p => p.id === id)),
    });
    t.after(() => relayManager.close());
    mod.buildRuntimeContext({ relayManager });
    const host = new fake.BrowserWindow({ width: 1200, height: 800, show: true });
    const win = mod.getEmbeddedWindow({ parent: host });
    mod.registerIpcHandlers();
    const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    const res = await fake.ipcMain.handlers.get('agava:test-model')(event, profile.id, profile.models[0].id, 'text');
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.value.ok, true, JSON.stringify(res.value));
    assert.equal(seen.length, 1);
    assert.equal(seen[0].auth, `Bearer ${secret}`);
    const status = relayManager.status().find(item => item.profileId === profile.id);
    assert.equal(status?.running, false, 'temporary diagnostic relay must be stopped after completion');
    assert.doesNotMatch(JSON.stringify(res), new RegExp(secret));
  });
});

test('agava:list-models unseals saved API key and headers and omits content-type/content-length on GET', async t => {
  const fake = createFakeElectron();
  const secret = 'list-models-secret-12345';
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'model-b' }, { id: 'model-a' }] }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { upstream.close(resolve); upstream.closeAllConnections(); }));
  await withFakeElectron(fake, async mod => {
    const store = mod.configStore();
    store.save({
      name: 'List Models', baseUrl: `http://127.0.0.1:${upstream.address().port}/v1`, apiMode: 'chat', apiKey: secret,
      headers: { 'x-custom-meta': 'ok-meta' }, relay: { enabled: false, proxyMode: 'direct' }, models: [{ model: 'm1' }],
    });
    const profile = store.list().find(item => item.name === 'List Models');
    const host = new fake.BrowserWindow({ width: 1200, height: 800, show: true });
    const win = mod.getEmbeddedWindow({ parent: host });
    mod.registerIpcHandlers();
    const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    const result = await fake.ipcMain.handlers.get('agava:list-models')(event, profile.id);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(result.value.models.map(item => item.id), ['model-a', 'model-b']);
    assert.equal(seen[0].method, 'GET');
    assert.equal(seen[0].url, '/v1/models');
    assert.equal(seen[0].headers.authorization, `Bearer ${secret}`);
    assert.equal(seen[0].headers['x-custom-meta'], 'ok-meta');
    assert.equal(seen[0].headers['content-type'], undefined);
    assert.equal(seen[0].headers['content-length'], undefined);
  });
});

test('handlePickerCommand validates allowlist, updates model fields safely, and handles thinking override', async () => {
  const fake = createFakeElectron();
  await withFakeElectron(fake, async mod => {
    const store = mod.configStore();
    store.save({
      name: 'Picker fixture', baseUrl: 'https://example.invalid/v1', apiMode: 'chat', apiKey: 'PRIVATE-KEY-123',
      models: [{
        model: 'demo/think', label: 'Demo Think', contextWindow: 128000, maxOutputTokens: 8192,
        tokenParameter: 'max_completion_tokens', reasoningEffort: 'high',
        thinkingLevels: ['low', 'high', 'max'], supportsImages: false, advancedParameters: false,
        temperature: 0.3, topP: 0.8,
      }],
    });
    const profile = store.list().find(item => item.name === 'Picker fixture');
    const model = profile.models[0];
    const overrides = new Map();
    mod.setRouterController({
      setThinkingOverride: (id, effort) => { if (effort) overrides.set(id, effort); else overrides.delete(id); },
      getThinkingOverrides: () => Object.fromEntries(overrides.entries()),
      getLastUpstreamError: () => null,
    });
    const projected = mod.pickerModelsPayload().filter(item => item.profileId === profile.id);
    assert.equal(projected.length, 1);
    assert.equal(projected[0].label, 'Demo Think');
    assert.doesNotMatch(JSON.stringify(projected), /PRIVATE-KEY-123|example\.invalid/);
    // Update allowed fields + try smuggled fields (tokenParameter/thinkingLevels/apiKey must be ignored)
    const updated = mod.handlePickerCommand(JSON.stringify({
      type: 'update-model', profileId: profile.id, modelId: model.id,
      changes: {
        contextWindow: 256000, maxOutputTokens: 16384, supportsImages: true, advancedParameters: true,
        temperature: 0.5, tokenParameter: 'none', thinkingLevels: ['low'], apiKey: 'EVIL',
      },
    }));
    assert.equal(updated.ok, true);
    const saved = store.list().find(item => item.id === profile.id).models[0];
    assert.equal(saved.contextWindow, 256000);
    assert.equal(saved.maxOutputTokens, 16384);
    assert.equal(saved.supportsImages, true);
    assert.equal(saved.advancedParameters, true);
    assert.equal(saved.temperature, 0.5);
    assert.equal(saved.topP, 0.8);
    assert.equal(saved.tokenParameter, 'max_completion_tokens');
    assert.deepEqual(saved.thinkingLevels, ['low', 'high', 'max']);
    // Invalid maxOutputTokens fails safely without corrupting config
    const bad = mod.handlePickerCommand(JSON.stringify({
      type: 'update-model', profileId: profile.id, modelId: model.id,
      changes: { maxOutputTokens: 200000 },
    }));
    assert.equal(bad.ok, false);
    assert.equal(store.list().find(item => item.id === profile.id).models[0].maxOutputTokens, 16384);
    // Thinking override toggles cleanly
    assert.equal(mod.handlePickerCommand(JSON.stringify({ type: 'thinking-override', modelId: model.id, effort: 'max' })).ok, true);
    assert.equal(overrides.get(model.id), 'max');
    assert.equal(mod.handlePickerCommand(JSON.stringify({ type: 'thinking-override', modelId: model.id, effort: '' })).ok, true);
    assert.equal(overrides.has(model.id), false);
    // Upstream error sanitization
    const sanitized = mod.setLastUpstreamError({
      timestamp: Date.now(), providerName: 'P', modelId: 'M', status: 503,
      code: 'service_paused', type: 'service_paused', message: 'Backend paused\nretry later',
    });
    assert.equal(sanitized.status, 503);
    assert.equal(mod.getLastUpstreamError().code, 'service_paused');
    mod.setLastUpstreamError(null);
    assert.equal(mod.getLastUpstreamError(), null);
  });
});

test('embedded script injects gear icon with isolated popover and manages upstream error banner above retry line', () => {
  const { window, document } = createFakeDom({ withSettings: true });
  const commands = [];
  const consoleRef = { info: msg => commands.push(msg), warn: () => {} };
  const origCreate = document.createElement.bind(document);
  const makeEl = tag => {
    const el = origCreate(tag);
    el._listeners = {};
    el.addEventListener = (type, fn) => { (el._listeners[type] ||= []).push(fn); if (type === 'click') el._click = fn; };
    el.dispatch = (type, ev = {}) => {
      const event = {
        type, key: ev.key || '', prevented: false, stopped: false,
        preventDefault() { this.prevented = true; },
        stopPropagation() { this.stopped = true; },
        stopImmediatePropagation() { this.stopped = true; },
        target: ev.target || el,
      };
      for (const fn of el._listeners[type] || []) fn(event);
      return event;
    };
    el.closest = sel => {
      let cur = el;
      while (cur) {
        if (cur.matches && cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    };
    el.value = '';
    el.checked = false;
    el.hidden = false;
    return el;
  };
  document.createElement = makeEl;
  document.createElementNS = (_ns, tag) => makeEl(tag);
  document.addEventListener = () => {};
  const menu = makeEl('div');
  menu.setAttribute('role', 'menu');
  menu._rect = { left: 400, top: 200, width: 240, height: 120 };
  const row = makeEl('div');
  row.setAttribute('role', 'menuitem');
  row._rect = { left: 400, top: 210, width: 240, height: 32 };
  const labelSpan = makeEl('span');
  labelSpan.textContent = 'Custom GPT';
  row.append(labelSpan);
  menu.append(row);
  document.body.append(menu);
  const chatContainer = makeEl('div');
  const retryLine = makeEl('div');
  retryLine.textContent = 'Model unavailable, retrying in 201s (attempt 1)';
  retryLine._rect = { left: 100, top: 500, width: 300, height: 24 };
  chatContainer.append(retryLine);
  document.body.append(chatContainer);

  const model = {
    id: 'm1', profileId: 'p1', profileName: 'API', model: 'gpt-x', label: 'Custom GPT',
    contextWindow: 128000, maxOutputTokens: 8192, temperature: 0.4, topP: 0.9,
    supportsImages: false, advancedParameters: false, reasoningEffort: 'high',
    thinkingLevels: ['low', 'high', 'max'], supportsThinking: true, thinkingOverride: '',
  };
  const code = embedded.pillScript({
    healthy: true, debug: false, route: 'direct', triggerUrl: '', triggerToken: '', consoleToken: 'a'.repeat(48),
    hotkey: 'F8', icon: '', sidebar: {}, language: 'ru', models: [model],
    lastUpstreamError: { timestamp: Date.now(), status: 503, code: 'service_paused', type: 'service_paused', message: 'Temporarily paused' },
  });
  const ctx = vm.createContext({
    window, document, CSSStyleSheet: class { replaceSync() {} }, MutationObserver: undefined,
    getComputedStyle: () => ({ display: 'block', flexDirection: 'row', position: 'static', fontFamily: 'Segoe UI', getPropertyValue: () => '' }),
    console: consoleRef, setTimeout, clearTimeout, requestAnimationFrame: fn => fn(), fetch: async () => ({ ok: true }),
    Date, Math, JSON, Object, Array, String, Number, Boolean, Map, Set, RegExp,
  });
  vm.runInContext(code, ctx);
  const gear = row.querySelector('[data-agava-ui="gear"]');
  assert.ok(gear, 'Gear icon missing');
  assert.equal(row.children[0], gear);
  assert.equal(gear.title, 'Настройки модели');
  const downEv = gear.dispatch('mousedown');
  assert.equal(downEv.stopped, true);
  assert.equal(downEv.prevented, true);
  const clickEv = gear.dispatch('click');
  assert.equal(clickEv.stopped, true);
  assert.equal(clickEv.prevented, true);
  const popHost = document.getElementById('agava-model-popover-host');
  assert.ok(popHost && popHost.shadowRoot, 'Popover missing');
  const popText = popHost.shadowRoot.textContent;
  assert.match(popText, /Окно контекста/);
  assert.match(popText, /Максимум токенов ответа/);
  assert.match(popText, /Разрешить изображения/);
  assert.match(popText, /Дополнительные параметры моделей/);
  assert.doesNotMatch(popText, /Параметр лимита токенов/);
  assert.doesNotMatch(popText, /Thinking effort/);
  const tempInput = popHost.shadowRoot.querySelector('[data-field="temperature"]');
  const topPInput = popHost.shadowRoot.querySelector('[data-field="topP"]');
  assert.equal(tempInput.parentElement.hidden, true);
  assert.equal(topPInput.parentElement.hidden, true);
  for (const evt of ['mousedown', 'pointerdown', 'click', 'keydown', 'input', 'wheel']) {
    const ev = popHost.dispatch(evt, { key: 'a' });
    assert.equal(ev.stopped, true, evt + ' must stopPropagation');
  }
  const advInput = popHost.shadowRoot.querySelector('[data-field="advancedParameters"]');
  advInput.checked = true;
  advInput.dispatch('change');
  assert.equal(tempInput.parentElement.hidden, false);
  assert.equal(topPInput.parentElement.hidden, false);
  assert.ok(commands.some(c => c.includes('[AGAVA_CMD:') && c.includes('"advancedParameters":true')));
  const banner = document.getElementById('agava-upstream-error');
  assert.ok(banner, 'Error banner missing');
  assert.equal(banner.nextSibling, retryLine);
  assert.match(banner.textContent, /AGAVA · HTTP 503 \(service_paused\): Temporarily paused/);
  retryLine.textContent = 'Model unavailable, retrying in 200s (attempt 1)';
  window._agavaSyncExtras();
  assert.equal(chatContainer.children.filter(c => c.id === 'agava-upstream-error').length, 1);
  retryLine.remove();
  window._agavaSyncExtras();
  assert.equal(document.getElementById('agava-upstream-error'), null);
});

test('embedded script inserts gear icon inside left icon slot for Thinking effort rows with level suffix and chevron', () => {
  const { window, document } = createFakeDom({ withSettings: true });
  const origCreate = document.createElement.bind(document);
  const makeEl = tag => {
    const el = origCreate(tag);
    el._listeners = {};
    el.addEventListener = (type, fn) => { (el._listeners[type] ||= []).push(fn); if (type === 'click') el._click = fn; };
    el.dispatch = (type, ev = {}) => {
      const event = {
        type, key: ev.key || '', prevented: false, stopped: false,
        preventDefault() { this.prevented = true; },
        stopPropagation() { this.stopped = true; },
        stopImmediatePropagation() { this.stopped = true; },
        target: ev.target || el,
      };
      for (const fn of el._listeners[type] || []) fn(event);
      return event;
    };
    el.closest = sel => {
      let cur = el;
      while (cur) {
        if (cur.matches && cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    };
    el.value = '';
    el.checked = false;
    el.hidden = false;
    return el;
  };
  document.createElement = makeEl;
  document.createElementNS = (_ns, tag) => makeEl(tag);
  document.addEventListener = () => {};

  const menu = makeEl('div');
  menu.setAttribute('role', 'menu');
  menu._rect = { left: 400, top: 200, width: 280, height: 120 };
  // Row structure mimicking Antigravity grouped Thinking effort row:
  // [empty left icon slot] [<span>gpt-6.1-sol(jarvis)</span><span>Medium</span><span>></span>]
  const row = makeEl('div');
  row.setAttribute('role', 'menuitem');
  row._rect = { left: 400, top: 210, width: 280, height: 32 };
  const iconSlot = makeEl('span');
  iconSlot._rect = { left: 408, top: 218, width: 16, height: 16 };
  const textWrap = makeEl('div');
  const labelSpan = makeEl('span');
  labelSpan.textContent = 'gpt-6.1-sol(jarvis)';
  const levelSpan = makeEl('span');
  levelSpan.textContent = 'Medium';
  const arrowSpan = makeEl('span');
  arrowSpan.textContent = '>';
  textWrap.append(labelSpan, levelSpan, arrowSpan);
  row.append(iconSlot, textWrap);
  menu.append(row);
  // Also test a compact row without icon slot and with adjacent text (no space before Medium>)
  const rowNoSpace = makeEl('div');
  rowNoSpace.setAttribute('role', 'menuitem');
  rowNoSpace._rect = { left: 400, top: 244, width: 280, height: 32 };
  const labelSpan2 = makeEl('span');
  labelSpan2.textContent = 'gpt-6.1-sol';
  const levelSpan2 = makeEl('span');
  levelSpan2.textContent = 'High>';
  rowNoSpace.append(labelSpan2, levelSpan2);
  menu.append(rowNoSpace);
  document.body.append(menu);

  const models = [
    {
      id: 'sol-jarvis', profileId: 'p1', profileName: 'Jarvis', model: 'gpt-6.1-sol', label: 'gpt-6.1-sol(jarvis)',
      contextWindow: 256000, maxOutputTokens: 16384, temperature: '', topP: '',
      supportsImages: true, advancedParameters: false, reasoningEffort: 'medium',
      thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'], supportsThinking: true, thinkingOverride: '',
    },
    {
      id: 'sol-base', profileId: 'p1', profileName: 'Base', model: 'gpt-6.1-sol', label: 'gpt-6.1-sol',
      contextWindow: 128000, maxOutputTokens: 8192, temperature: '', topP: '',
      supportsImages: false, advancedParameters: false, reasoningEffort: 'high',
      thinkingLevels: ['low', 'high'], supportsThinking: true, thinkingOverride: '',
    },
  ];
  const code = embedded.pillScript({
    healthy: true, debug: false, route: 'direct', triggerUrl: '', triggerToken: '', consoleToken: 'b'.repeat(48),
    hotkey: 'F8', icon: '', sidebar: {}, language: 'ru', models, lastUpstreamError: null,
  });
  const ctx = vm.createContext({
    window, document, CSSStyleSheet: class { replaceSync() {} }, MutationObserver: undefined,
    getComputedStyle: () => ({ display: 'flex', flexDirection: 'row', position: 'static', fontFamily: 'Segoe UI', getPropertyValue: () => '' }),
    console: { info: () => {}, warn: () => {} }, setTimeout, clearTimeout, requestAnimationFrame: fn => fn(), fetch: async () => ({ ok: true }),
    Date, Math, JSON, Object, Array, String, Number, Boolean, Map, Set, RegExp,
  });
  vm.runInContext(code, ctx);

  // Gear is mounted inside the left icon slot for the grouped row
  const gear1 = iconSlot.querySelector('[data-agava-ui="gear"]');
  assert.ok(gear1, 'Gear icon missing inside left icon slot for Thinking effort row');
  assert.equal(gear1.getAttribute('data-agava-model-id'), 'sol-jarvis');
  assert.equal(textWrap.querySelector('[data-agava-ui="gear"]'), null);
  // Gear is also inserted before the label for no-space High> row
  const gear2 = rowNoSpace.querySelector('[data-agava-ui="gear"]');
  assert.ok(gear2, 'Gear icon missing for compact no-space Thinking effort row');
  assert.equal(gear2.getAttribute('data-agava-model-id'), 'sol-base');
  assert.equal(rowNoSpace.children[0], gear2);

  // Clicking gear stops propagation and opens popover for gpt-6.1-sol(jarvis)
  const downEv = gear1.dispatch('mousedown');
  assert.equal(downEv.prevented, true);
  assert.equal(downEv.stopped, true);
  const upEv = gear1.dispatch('pointerup');
  assert.equal(upEv.stopped, true);
  const clickEv = gear1.dispatch('click');
  assert.equal(clickEv.prevented, true);
  assert.equal(clickEv.stopped, true);
  const popHost = document.getElementById('agava-model-popover-host');
  assert.ok(popHost && popHost.shadowRoot, 'Popover missing on Thinking effort row click');
  assert.match(popHost.shadowRoot.textContent, /gpt-6\.1-sol\(jarvis\)/);
  assert.equal(popHost.shadowRoot.querySelector('[data-field="contextWindow"]').value, '256000');
  assert.equal(popHost.shadowRoot.querySelector('[data-field="maxOutputTokens"]').value, '16384');
});

test('upstream error banner ignores messages, Queued Messages, and code blocks, and matches only real retry status lines with bounded scroll styles', () => {
  const { window, document } = createFakeDom({ withSettings: true });
  const origCreate = document.createElement.bind(document);
  const makeEl = tag => {
    const el = origCreate(tag);
    el.addEventListener = () => {};
    el.closest = sel => {
      let cur = el;
      while (cur) {
        if (cur.matches && cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    };
    el._rect = { left: 100, top: 400, width: 320, height: 24 };
    return el;
  };
  document.createElement = makeEl;
  document.createElementNS = (_ns, tag) => makeEl(tag);
  document.addEventListener = () => {};

  // 1) Mention inside a normal message sentence -> must NOT match
  const proseMsg = makeEl('div');
  proseMsg.textContent = 'Earlier I saw Model unavailable, retrying in 5s (attempt 2/9) in the chat.';
  document.body.append(proseMsg);

  // 2) Mention inside Queued Messages -> must NOT match
  const queuedSection = makeEl('div');
  const queuedHeader = makeEl('div');
  queuedHeader.textContent = 'Queued Messages';
  const queuedItem = makeEl('div');
  queuedItem.textContent = 'Model unavailable, retrying in 5s (attempt 2/9)';
  queuedSection.append(queuedHeader, queuedItem);
  document.body.append(queuedSection);

  // 3) Mention inside <code> -> must NOT match
  const codeBlock = makeEl('code');
  const codeInner = makeEl('span');
  codeInner.textContent = 'Model unavailable, retrying in 5s (attempt 2/9)';
  codeBlock.append(codeInner);
  document.body.append(codeBlock);

  const code = embedded.pillScript({
    healthy: true, debug: false, route: 'direct', triggerUrl: '', triggerToken: '', consoleToken: 'c'.repeat(48),
    hotkey: 'F8', icon: '', sidebar: {}, language: 'ru', models: [],
    lastUpstreamError: { timestamp: Date.now(), status: 503, code: 'service_paused', type: 'service_paused', message: 'Long error ' + 'x'.repeat(300) },
  });
  const ctx = vm.createContext({
    window, document, CSSStyleSheet: class { replaceSync() {} }, MutationObserver: undefined,
    getComputedStyle: () => ({ display: 'block', flexDirection: 'row', position: 'static', fontFamily: 'Segoe UI', getPropertyValue: () => '' }),
    console: { info: () => {}, warn: () => {} }, setTimeout, clearTimeout, requestAnimationFrame: fn => fn(), fetch: async () => ({ ok: true }),
    Date, Math, JSON, Object, Array, String, Number, Boolean, Map, Set, RegExp,
  });
  vm.runInContext(code, ctx);

  assert.equal(document.getElementById('agava-upstream-error'), null, 'Must ignore message text, Queued Messages, and <code>');

  // 4) Real short retry status row -> MUST match and have closed-border + scroll styles
  const statusWrap = makeEl('div');
  const statusLine = makeEl('div');
  statusLine.textContent = 'Model unavailable, retrying in 5s (attempt 2/9)';
  statusWrap.append(statusLine);
  document.body.append(statusWrap);
  window._agavaSyncExtras();

  const banner = document.getElementById('agava-upstream-error');
  assert.ok(banner, 'Real retry status line must show #agava-upstream-error');
  assert.equal(banner.nextSibling, statusLine);
  assert.match(banner.style.cssText, /box-sizing:border-box/);
  assert.match(banner.style.cssText, /width:100%/);
  assert.match(banner.style.cssText, /max-width:100%/);
  assert.match(banner.style.cssText, /min-width:0/);
  assert.match(banner.style.cssText, /max-height:120px/);
  assert.match(banner.style.cssText, /overflow-y:auto/);
  assert.match(banner.style.cssText, /overflow-x:hidden/);
  assert.match(banner.style.cssText, /overflow-wrap:anywhere/);
  assert.match(banner.style.cssText, /word-break:break-word/);
});

test('embedded script never injects Max into stock Thinking effort submenus or main model list', () => {
  const { window, document } = createFakeDom({ withSettings: true });
  const origCreate = document.createElement.bind(document);
  const makeEl = tag => {
    const el = origCreate(tag);
    el.addEventListener = () => {};
    el.closest = sel => {
      let cur = el;
      while (cur) {
        if (cur.matches && cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    };
    el._rect = { left: 400, top: 200, width: 260, height: 30 };
    return el;
  };
  document.createElement = makeEl;
  document.createElementNS = (_ns, tag) => makeEl(tag);
  document.addEventListener = () => {};
  window.addEventListener = () => {};

  const mainMenu = makeEl('div');
  mainMenu.setAttribute('role', 'menu');
  mainMenu._rect = { left: 400, top: 100, width: 260, height: 300 };
  for (const text of ['Custom GPT', 'Gemini Neon', 'Low', 'Medium', 'High', 'Upgrade to AI Ultra']) {
    const item = makeEl('div');
    item.setAttribute('role', 'menuitem');
    item.textContent = text;
    mainMenu.append(item);
  }
  const stockSubmenu = makeEl('div');
  stockSubmenu.setAttribute('role', 'menu');
  stockSubmenu._rect = { left: 660, top: 160, width: 160, height: 120 };
  for (const text of ['Low', 'Medium', 'High']) {
    const item = makeEl('div');
    item.setAttribute('role', 'menuitemradio');
    item.textContent = text;
    stockSubmenu.append(item);
  }
  document.body.append(mainMenu, stockSubmenu);

  const code = embedded.pillScript({
    healthy: true, debug: false, route: 'direct', triggerUrl: '', triggerToken: '', consoleToken: 'd'.repeat(48),
    hotkey: 'F8', icon: '', sidebar: {}, language: 'ru',
    models: [{
      id: 'm1', profileId: 'p1', profileName: 'API', model: 'gpt-x', label: 'Custom GPT',
      contextWindow: 128000, maxOutputTokens: 8192, temperature: '', topP: '',
      supportsImages: false, advancedParameters: false, reasoningEffort: 'high',
      thinkingLevels: ['low', 'medium', 'high', 'max'], supportsThinking: true,
    }],
    lastUpstreamError: null,
  });
  const ctx = vm.createContext({
    window, document, CSSStyleSheet: class { replaceSync() {} }, MutationObserver: undefined,
    getComputedStyle: () => ({ display: 'flex', flexDirection: 'row', position: 'static', fontFamily: 'Segoe UI', getPropertyValue: () => '' }),
    console: { info: () => {}, warn: () => {} }, setTimeout, clearTimeout, requestAnimationFrame: fn => fn(), fetch: async () => ({ ok: true }),
    Date, Math, JSON, Object, Array, String, Number, Boolean, Map, Set, RegExp,
  });
  vm.runInContext(code, ctx);
  window._agavaSyncExtras();

  assert.equal(document.body.querySelector('[data-agava-ui="thinking-max"]'), null);
  assert.equal(mainMenu.children.length, 6);
  assert.equal(stockSubmenu.children.length, 3);
  assert.equal(mainMenu.textContent.includes('Max'), false);
  assert.equal(stockSubmenu.textContent.includes('Max'), false);
});

test('popover stays open across checkbox clicks, Shadow DOM composedPath events, focusin, menu re-renders, and refreshed model state', () => {
  const { window, document } = createFakeDom({ withSettings: true });
  const docListeners = {};
  const winListeners = {};
  const commands = [];
  const origCreate = document.createElement.bind(document);
  const makeEl = tag => {
    const el = origCreate(tag);
    el._listeners = {};
    el.addEventListener = (type, fn, opts) => { (el._listeners[type] ||= []).push({ fn, capture: opts === true || Boolean(opts && opts.capture) }); };
    el.dispatch = (type, ev = {}) => {
      const event = {
        type, key: ev.key || '', prevented: false, stopped: false,
        composedPath: () => ev.path || [el],
        preventDefault() { this.prevented = true; },
        stopPropagation() { this.stopped = true; },
        stopImmediatePropagation() { this.stopped = true; },
        target: ev.target || el,
      };
      for (const entry of el._listeners[type] || []) entry.fn(event);
      return event;
    };
    el.closest = sel => {
      let cur = el;
      while (cur) {
        if (cur.matches && cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    };
    el.value = '';
    el.checked = false;
    el.hidden = false;
    return el;
  };
  document.createElement = makeEl;
  document.createElementNS = (_ns, tag) => makeEl(tag);
  document.addEventListener = (type, fn) => { (docListeners[type] ||= []).push(fn); };
  window.addEventListener = (type, fn) => { (winListeners[type] ||= []).push(fn); };
  const fireDoc = (type, ev) => {
    const event = {
      type, key: ev.key || '', target: ev.target,
      composedPath: () => ev.path || [],
      preventDefault() { this.prevented = true; },
      stopPropagation() { this.stopped = true; },
      stopImmediatePropagation() { this.stopped = true; },
    };
    for (const fn of docListeners[type] || []) fn(event);
    return event;
  };
  const fireWin = (type, ev) => {
    const event = {
      type, key: ev.key || '', target: ev.target,
      composedPath: () => ev.path || [],
      preventDefault() { this.prevented = true; },
      stopPropagation() { this.stopped = true; },
      stopImmediatePropagation() { this.stopped = true; },
    };
    for (const fn of winListeners[type] || []) fn(event);
    return event;
  };

  const menu = makeEl('div');
  menu.setAttribute('role', 'menu');
  menu._rect = { left: 400, top: 200, width: 240, height: 120 };
  const row = makeEl('div');
  row.setAttribute('role', 'menuitem');
  row._rect = { left: 400, top: 210, width: 240, height: 32 };
  const labelSpan = makeEl('span');
  labelSpan.textContent = 'Custom GPT';
  row.append(labelSpan);
  menu.append(row);
  document.body.append(menu);

  const baseModel = {
    id: 'm1', profileId: 'p1', profileName: 'API', model: 'gpt-x', label: 'Custom GPT',
    contextWindow: 128000, maxOutputTokens: 8192, temperature: 0.4, topP: 0.9,
    supportsImages: false, advancedParameters: false, reasoningEffort: 'high',
    thinkingLevels: ['low', 'high', 'max'], supportsThinking: true,
  };
  const code = embedded.pillScript({
    healthy: true, debug: false, route: 'direct', triggerUrl: '', triggerToken: '', consoleToken: 'e'.repeat(48),
    hotkey: 'F8', icon: '', sidebar: {}, language: 'ru', models: [baseModel], lastUpstreamError: null,
  });
  const ctx = vm.createContext({
    window, document, CSSStyleSheet: class { replaceSync() {} }, MutationObserver: undefined,
    getComputedStyle: () => ({ display: 'block', flexDirection: 'row', position: 'static', fontFamily: 'Segoe UI', getPropertyValue: () => '' }),
    console: { info: msg => commands.push(String(msg)), warn: () => {} }, setTimeout, clearTimeout, requestAnimationFrame: fn => fn(), fetch: async () => ({ ok: true }),
    Date, Math, JSON, Object, Array, String, Number, Boolean, Map, Set, RegExp,
  });
  vm.runInContext(code, ctx);

  const host = document.getElementById('agava-shadow-host');
  const gear = row.querySelector('[data-agava-ui="gear"]');
  gear.dispatch('click');
  const popHost = document.getElementById('agava-model-popover-host');
  assert.ok(popHost && popHost.shadowRoot, 'Popover must open on gear click');
  const imgInput = popHost.shadowRoot.querySelector('[data-field="supportsImages"]');
  const advInput = popHost.shadowRoot.querySelector('[data-field="advancedParameters"]');
  const tempInput = popHost.shadowRoot.querySelector('[data-field="temperature"]');
  const topPInput = popHost.shadowRoot.querySelector('[data-field="topP"]');
  assert.equal(tempInput.parentElement.hidden, true);
  assert.equal(topPInput.parentElement.hidden, true);

  // Shadow DOM retargeted pointerdown inside popover must NOT close it
  fireDoc('pointerdown', { target: popHost, path: [imgInput, popHost.shadowRoot, popHost, document.body] });
  assert.ok(document.getElementById('agava-model-popover-host'), 'pointerdown inside Shadow DOM must not close popover');

  // focusin/focusout inside popover are stopped on window capture
  const fi = fireWin('focusin', { target: popHost, path: [imgInput, popHost.shadowRoot, popHost, document.body] });
  assert.equal(fi.stopped, true);
  const fo = fireWin('focusout', { target: popHost, path: [imgInput, popHost.shadowRoot, popHost, document.body] });
  assert.equal(fo.stopped, true);

  // Click checkboxes and simulate backend state refresh push + picker menu removal
  imgInput.checked = true;
  imgInput.dispatch('change');
  advInput.checked = true;
  advInput.dispatch('change');
  assert.ok(commands.some(c => c.includes('"supportsImages":true')));
  assert.ok(commands.some(c => c.includes('"advancedParameters":true')));
  assert.equal(tempInput.parentElement.hidden, false);
  assert.equal(topPInput.parentElement.hidden, false);

  menu.remove(); // simulate Antigravity picker re-render / transient dismiss
  host._agavaRefresh({
    models: [{ ...baseModel, supportsImages: true, advancedParameters: true, contextWindow: 200000 }],
  });
  const stillOpen = document.getElementById('agava-model-popover-host');
  assert.strictEqual(stillOpen, popHost, 'Popover must remain open and not be recreated after state refresh or menu re-render');
  assert.equal(imgInput.checked, true);
  assert.equal(advInput.checked, true);
  assert.equal(tempInput.parentElement.hidden, false);
  assert.equal(topPInput.parentElement.hidden, false);
  assert.equal(popHost.shadowRoot.querySelector('[data-field="contextWindow"]').value, '200000');

  // Real click outside closes popover
  const outsideEl = makeEl('div');
  fireDoc('pointerdown', { target: outsideEl, path: [outsideEl, document.body] });
  assert.equal(document.getElementById('agava-model-popover-host'), null, 'Outside pointerdown must close popover');
});

test('popover renders compact pill toggle switches adapted to bright and dark custom Antigravity accents', () => {
  for (const [accent, expectedThumb] of [['#e5c07b', '#111111'], ['#7c3aed', '#ffffff']]) {
    const sheets = [];
    const { window, document } = createFakeDom({ withSettings: true });
    const origCreate = document.createElement.bind(document);
    const makeEl = tag => {
      const el = origCreate(tag);
      el._listeners = {};
      el.addEventListener = (type, fn) => { (el._listeners[type] ||= []).push(fn); };
      el.dispatch = (type, ev = {}) => {
        const event = {
          type, key: ev.key || '', composedPath: () => [el],
          preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, target: el,
        };
        for (const fn of el._listeners[type] || []) fn(event);
        return event;
      };
      el.closest = sel => {
        let cur = el;
        while (cur) { if (cur.matches && cur.matches(sel)) return cur; cur = cur.parentElement; }
        return null;
      };
      return el;
    };
    document.createElement = makeEl;
    document.createElementNS = (_ns, tag) => makeEl(tag);
    document.addEventListener = () => {};
    window.addEventListener = () => {};
    const menu = makeEl('div'); menu.setAttribute('role', 'menu'); menu._rect = { left: 400, top: 200, width: 240, height: 80 };
    const row = makeEl('div'); row.setAttribute('role', 'menuitem'); row._rect = { left: 400, top: 210, width: 240, height: 32 };
    const lbl = makeEl('span'); lbl.textContent = 'Custom Model';
    row.append(lbl); menu.append(row); document.body.append(menu);
    const code = embedded.pillScript({
      healthy: true, debug: false, route: 'direct', triggerUrl: '', triggerToken: '', consoleToken: 'f'.repeat(48),
      hotkey: 'F8', icon: '', sidebar: {}, language: 'en',
      models: [{ id: 'm1', profileId: 'p1', profileName: 'API', model: 'm1', label: 'Custom Model', contextWindow: 128000, maxOutputTokens: 8192, temperature: '', topP: '', supportsImages: false, advancedParameters: false, reasoningEffort: '', thinkingLevels: [] }],
      lastUpstreamError: null,
    });
    const ctx = vm.createContext({
      window, document, CSSStyleSheet: class { replaceSync(css) { sheets.push(css); } }, MutationObserver: undefined,
      getComputedStyle: () => ({ display: 'block', flexDirection: 'row', position: 'static', fontFamily: 'Segoe UI', getPropertyValue: name => name === '--vscode-button-background' ? accent : '' }),
      console: { info: () => {}, warn: () => {} }, setTimeout, clearTimeout, requestAnimationFrame: fn => fn(), fetch: async () => ({ ok: true }),
      Date, Math, JSON, Object, Array, String, Number, Boolean, Map, Set, RegExp,
    });
    vm.runInContext(code, ctx);
    row.querySelector('[data-agava-ui="gear"]').dispatch('click');
    const css = sheets.join('\n');
    assert.match(css, /width:30px;height:17px/);
    assert.match(css, /border-radius:999px/);
    assert.match(css, /translateX\(13px\)/);
    assert.ok(css.includes('background:' + accent));
    assert.ok(css.includes('background:' + expectedThumb));
    assert.equal(css.includes('chk-mark'), false);
  }
});
