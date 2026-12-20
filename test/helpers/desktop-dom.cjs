'use strict';

// Minimal inert DOM fixture for renderer/controller tests. Not a browser, layout engine,
// or HTML sanitizer. Deliberately has no networking, files, Electron, or provider APIs.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const ROOT = path.resolve(__dirname, '..', '..');
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
function camel(value) { return value.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()); }
function decode(value) { return value.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'"); }
class Node {
  constructor(tag, document) {
    this.tagName = tag.toUpperCase(); this.document = document; this.children = []; this.parentElement = null;
    this.style = { setProperty(key,value) { this[key] = value; }, removeProperty(key) { delete this[key]; } };
    this.attributes = new Map(); this.dataset = {}; this.listeners = new Map(); this._text = ''; this._value = '';
    this.disabled = false; this.checked = false; this.hidden = false; this.open = false; this.type = ''; this.tabIndex = 0;
    this.classList = {
      toggle: (name, on) => { const set = new Set(this.className.split(/\s+/).filter(Boolean));
        if (on === undefined ? !set.has(name) : on) set.add(name); else set.delete(name);
        this.className = [...set].join(' '); },
      contains: name => this.className.split(/\s+/).includes(name),
    };
    if (tag === 'template') this.content = new Node('fragment', document);
  }
  get id() { return this.getAttribute('id') || ''; }
  set id(value) { this.setAttribute('id', value); }
  get className() { return this.getAttribute('class') || ''; }
  set className(value) { this.setAttribute('class', value); }
  get firstElementChild() { return this.children[0] || null; }
  get options() { return this.querySelectorAll('option'); }
  get value() {
    if (this.tagName === 'SELECT') return this.options.some(option => option.value === this._value) ? this._value : this.options[0]?.value || '';
    if (this.tagName === 'OPTION') return this.attributes.has('value') ? this._value : this.textContent;
    return this._value;
  }
  set value(value) { this._value = String(value ?? ''); if (this.tagName === 'OPTION') this.attributes.set('value', this._value); }
  get textContent() { return this._text + this.children.map(node => node.textContent).join(''); }
  set textContent(value) { this._text = String(value ?? ''); this.children = []; }
  get isConnected() { return this === this.document || this.parentElement?.isConnected === true; }
  setAttribute(key, value) {
    this.attributes.set(key, String(value));
    if (key.startsWith('data-')) this.dataset[camel(key.slice(5))] = String(value);
    if (key === 'value') this.value = value;
    if (key === 'type') this.type = String(value);
    if (['hidden', 'disabled', 'checked', 'open'].includes(key)) this[key] = true;
  }
  getAttribute(key) { return this.attributes.get(key) ?? null; }
  hasAttribute(key) { return this.attributes.has(key); }
  removeAttribute(key) { this.attributes.delete(key); }
  append(...nodes) {
    for (const node of nodes) {
      const child = typeof node === 'string' ? Object.assign(new Node('text', this.document), { _text: node }) : node;
      child.remove(); child.parentElement = this; this.children.push(child);
    }
  }
  replaceChildren(...nodes) { for (const node of this.children) node.parentElement = null; this.children = []; this._text = ''; this.append(...nodes); }
  remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(node => node !== this); this.parentElement = null; }
  addEventListener(name, callback) { if (!this.listeners.has(name)) this.listeners.set(name, []); this.listeners.get(name).push(callback); }
  dispatchEvent(event) {
    if (!event.target) event.target = this;
    event.currentTarget = this;
    event.preventDefault ||= () => { event.defaultPrevented = true; };
    for (const fn of this.listeners.get(event.type) || []) fn(event);
    if (event.bubbles && this.parentElement) this.parentElement.dispatchEvent(event);
    return !event.defaultPrevented;
  }
  focus() { this.document.activeElement = this; }
  showModal() { this.open = true; }
  close() { this.open = false; }
  reset() {
    for (const node of this.querySelectorAll('input, textarea, select')) {
      node.value = node.getAttribute('value') || ''; node.checked = node.hasAttribute('checked');
    }
  }
  checkValidity() {
    if (this.disabled) return true;
    if (this.hasAttribute('required') && !this.value.trim()) return false;
    if (this.type === 'number' && this.value) {
      const number = Number(this.value); if (!Number.isFinite(number)) return false;
      if (this.hasAttribute('min') && number < Number(this.getAttribute('min'))) return false;
      if (this.hasAttribute('max') && number > Number(this.getAttribute('max'))) return false;
    }
    if (this.hasAttribute('maxlength') && this.value.length > Number(this.getAttribute('maxlength'))) return false;
    return true;
  }
  reportValidity() { return this.checkValidity(); }
  matches(selector) {
    return selector.split(',').some(part => {
      const segments = part.trim().split(/\s+/); const last = segments.pop();
      if (!this._simpleMatch(last)) return false;
      let parent = this.parentElement;
      while (segments.length) {
        const next = segments.pop(); while (parent && !parent._simpleMatch(next)) parent = parent.parentElement;
        if (!parent) return false; parent = parent.parentElement;
      }
      return true;
    });
  }
  _simpleMatch(value) {
    if (!value) return false;
    const tag = value.match(/^[a-zA-Z][\w-]*/)?.[0];
    if (tag && this.tagName !== tag.toUpperCase()) return false;
    const id = value.match(/#([\w-]+)/)?.[1]; if (id && this.id !== id) return false;
    for (const match of value.matchAll(/\.([\w-]+)/g)) if (!this.classList.contains(match[1])) return false;
    for (const match of value.matchAll(/\[([^=\]]+)(?:="([^"]*)")?\]/g)) {
      const name = match[1]; const actual = name.startsWith('data-') ? this.dataset[camel(name.slice(5))] : this.getAttribute(name);
      if (actual === undefined || actual === null || (match[2] !== undefined && actual !== match[2])) return false;
    }
    return true;
  }
  closest(selector) { let node = this; while (node && !node.matches(selector)) node = node.parentElement; return node; }
  querySelectorAll(selector) {
    const found = [];
    for (const child of this.children) { if (child.matches(selector)) found.push(child); found.push(...child.querySelectorAll(selector)); }
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  cloneNode(deep) {
    const copy = new Node(this.tagName.toLowerCase(), this.document);
    for (const [name, value] of this.attributes) copy.setAttribute(name, value);
    copy._value = this._value; copy._text = this._text;
    if (deep) for (const child of this.children) copy.append(child.cloneNode(true));
    return copy;
  }
}
function parse(html) {
  const document = new Node('document', null); document.document = document;
  document.createElement = tag => new Node(tag, document);
  document.createElementNS = (_namespace, tag) => new Node(tag, document);
  const stack = [document];
  for (const token of html.match(/<!--[\s\S]*?-->|<![^>]+>|<[^>]+>|[^<]+/g) || []) {
    if (token.startsWith('<!')) continue;
    if (token.startsWith('</')) {
      const tag = token.match(/^<\/([\w-]+)/)[1].toUpperCase();
      while (stack.length > 1 && stack.at(-1).tagName !== tag) stack.pop();
      if (stack.length > 1) stack.pop(); continue;
    }
    if (token.startsWith('<')) {
      const name = token.match(/^<([\w-]+)/)?.[1]; if (!name) continue;
      const node = document.createElement(name);
      for (const match of token.slice(name.length + 1, -1).matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) node.setAttribute(match[1], decode(match[2] ?? match[3] ?? match[4] ?? ''));
      const parent = stack.at(-1); (parent.content || parent).append(node);
      if (!VOID.has(name) && !token.endsWith('/>')) stack.push(node);
    } else { (stack.at(-1).content || stack.at(-1))._text += decode(token); }
  }
  document.body = document.querySelector('body'); document.documentElement = document.querySelector('html');
  return document;
}
async function settle() { for (let index = 0; index < 12; index++) await new Promise(resolve => setImmediate(resolve)); }
async function load(bridge, options = {}) {
  const uiDir = options.uiDir ? path.resolve(ROOT, options.uiDir) : path.join(ROOT, 'src/desktop');
  const document = parse(fs.readFileSync(path.join(uiDir, 'index.html'), 'utf8'));
  const events = new EventEmitter();
  const confirmations = []; const answers = [];
  const window = { document, bridge, confirm: message => { confirmations.push(message); return answers.length ? answers.shift() : true; },
    addEventListener: (name, fn) => events.on(name, fn), requestAnimationFrame: fn => setImmediate(fn), cancelAnimationFrame: () => {} };
  const context = vm.createContext({ window, document, console, URL, Intl, Date, Map, Set, RangeError, Number, JSON, Object, Array, String, requestAnimationFrame: window.requestAnimationFrame, cancelAnimationFrame: window.cancelAnimationFrame,
    navigator: { clipboard: { writeText: async () => {} } } });
  // UMD globals use globalThis; mirror the browser's window-global relationship.
  for (const name of ['ui-helpers.js', 'i18n.js']) {
    vm.runInContext(fs.readFileSync(path.join(uiDir, name), 'utf8'), context, { filename: name });
  }
  window.BridgeUI = context.BridgeUI; window.BridgeI18n = context.BridgeI18n;
  vm.runInContext(fs.readFileSync(path.join(uiDir, 'renderer.js'), 'utf8'), context, { filename: 'renderer.js' });
  await settle();
  const find = selector => { const node = document.querySelector(selector); if (!node) throw new Error(`Missing ${selector}`); return node; };
  return { document, window, confirmations, answers, events, find,
    click: async selector => { const node = typeof selector === 'string' ? find(selector) : selector;
      if (node.disabled) throw new Error(`Disabled control ${selector}`); node.dispatchEvent({ type: 'click', bubbles: true }); await settle(); },
    input: async (selector, value, event = 'input') => { const node = typeof selector === 'string' ? find(selector) : selector;
      if (node.type === 'checkbox') node.checked = value; else node.value = value;
      node.dispatchEvent({ type: event, bubbles: true }); await settle(); },
    submit: async () => { find('#profile-form').dispatchEvent({ type: 'submit' }); await settle(); }, settle,
  };
}
module.exports = { load, parse, settle };
