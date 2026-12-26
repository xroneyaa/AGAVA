'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function makeMiniDom() {
  const docListeners = {};
  class El {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.className = '';
      this.textContent = '';
      this.hidden = false;
      this.disabled = false;
      this.id = '';
      this.tabIndex = 0;
      this.dataset = {};
      this.attrs = {};
      this.children = [];
      this.parentNode = null;
      this.style = { setProperty() {} };
      this.listeners = {};
      this.classes = new Set();
      this.classList = {
        add: (...cs) => cs.forEach(c => this.classes.add(c)),
        remove: (...cs) => cs.forEach(c => this.classes.delete(c)),
        toggle: (c, force) => {
          const on = force === undefined ? !this.classes.has(c) : Boolean(force);
          if (on) this.classes.add(c); else this.classes.delete(c);
          return on;
        },
        contains: c => this.classes.has(c),
      };
    }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k] ?? null; }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    append(...nodes) { nodes.forEach(n => this.appendChild(n)); }
    removeChild(child) {
      const i = this.children.indexOf(child);
      if (i >= 0) { this.children.splice(i, 1); child.parentNode = null; }
      return child;
    }
    insertBefore(node, ref) {
      const i = this.children.indexOf(ref);
      node.parentNode = this;
      if (i >= 0) this.children.splice(i, 0, node);
      else this.children.push(node);
      return node;
    }
    get firstChild() { return this.children[0] || null; }
    contains(target) {
      if (target === this) return true;
      return this.children.some(c => c.contains && c.contains(target));
    }
    addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); }
    dispatchEvent(ev) {
      (this.listeners[ev.type] || []).forEach(fn => fn(ev));
      return true;
    }
    getBoundingClientRect() { return { left: 10, right: 210, top: 20, bottom: 52, width: 200, height: 32 }; }
    focus() {}
    closest() { return null; }
    querySelectorAll(sel) {
      const out = [];
      const walk = n => {
        for (const c of n.children) {
          if (sel === 'select' && c.tagName === 'SELECT') out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
  }
  const body = new El('body');
  const doc = {
    body,
    documentElement: body,
    createElement: tag => new El(tag),
    createElementNS: (_ns, tag) => new El(tag),
    addEventListener: (ev, fn) => { (docListeners[ev] ||= []).push(fn); },
    dispatch: (ev) => { (docListeners[ev.type] || []).forEach(fn => fn(ev)); },
    querySelectorAll: sel => body.querySelectorAll(sel),
  };
  return { El, doc, body };
}

test('AgavaSelect enhances <select>, opens popover, selects option, syncs value, and closes on Escape/outside click', () => {
  const { El, doc, body } = makeMiniDom();
  const src = fs.readFileSync(path.join(__dirname, '../src/core/ui/custom-select.js'), 'utf8');
  const sandbox = {
    document: doc,
    innerWidth: 1024,
    innerHeight: 768,
    Event: class Event { constructor(type, opts = {}) { this.type = type; this.bubbles = Boolean(opts.bubbles); } },
    addEventListener() {},
    module: { exports: {} },
  };
  vm.runInNewContext(src, sandbox);
  const api = sandbox.AgavaSelect;

  const sel = new El('select');
  sel.id = 'lang';
  const o1 = new El('option'); o1.value = 'en'; o1.textContent = 'English';
  const o2 = new El('option'); o2.value = 'ru'; o2.textContent = 'Русский';
  sel.options = [o1, o2];
  sel.value = 'en';
  sel.selectedIndex = 0;
  body.appendChild(sel);

  let changeCount = 0;
  sel.addEventListener('change', () => { changeCount++; });

  assert.equal(api.enhance(doc), 1);
  const wrapper = body.children[0];
  assert.equal(wrapper.className, 'agava-select');
  const trigger = wrapper.children[1];
  assert.equal(trigger.getAttribute('role'), 'combobox');
  assert.equal(trigger.children[0].textContent, 'English');

  // Open menu
  trigger.dispatchEvent({ type: 'click', preventDefault() {}, stopPropagation() {} });
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  const menu = body.children.find(c => c.className === 'agava-select-menu');
  assert.ok(menu && !menu.hidden);
  assert.equal(menu.children.length, 2);

  // Choose second option
  menu.children[1].dispatchEvent({ type: 'click', preventDefault() {}, stopPropagation() {} });
  assert.equal(sel.value, 'ru');
  assert.equal(changeCount, 1);
  assert.equal(trigger.children[0].textContent, 'Русский');
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');

  // Reopen & Escape closes
  trigger.dispatchEvent({ type: 'click', preventDefault() {}, stopPropagation() {} });
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  doc.dispatch({ type: 'keydown', key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');

  // Reopen & outside pointerdown closes
  trigger.dispatchEvent({ type: 'click', preventDefault() {}, stopPropagation() {} });
  doc.dispatch({ type: 'pointerdown', target: new El('div') });
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
});
