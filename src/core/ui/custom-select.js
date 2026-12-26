'use strict';
// Antigravity-styled custom dropdown synced bi-directionally with native <select>.
// Strict CSP-safe DOM construction (no innerHTML / eval / inline styles for colors).
(function expose(root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root && typeof root === 'object') root.AgavaSelect = api;
})(typeof globalThis === 'object' ? globalThis : this, (root) => {
  const doc = () => (root && root.document ? root.document : null);
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const records = new WeakMap();
  let openRecord = null;
  let globalBound = false;

  function makeSvg(viewBox, pathD, cls, size = 14) {
    const d = doc();
    const svg = d.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', viewBox);
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    if (cls) svg.setAttribute('class', cls);
    const p = d.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', pathD);
    svg.appendChild(p);
    return svg;
  }

  function nativeDescriptors() {
    const proto = root && root.HTMLSelectElement ? root.HTMLSelectElement.prototype : null;
    if (!proto) return {};
    return {
      value: Object.getOwnPropertyDescriptor(proto, 'value'),
      disabled: Object.getOwnPropertyDescriptor(proto, 'disabled'),
      selectedIndex: Object.getOwnPropertyDescriptor(proto, 'selectedIndex'),
    };
  }

  function getOptionList(select) {
    const out = [];
    const opts = select && select.options ? select.options : [];
    for (let i = 0; i < opts.length; i++) {
      const opt = opts[i];
      if (!opt) continue;
      out.push(opt);
    }
    return out;
  }

  function selectedOption(select) {
    const opts = getOptionList(select);
    const curVal = select.value;
    for (let i = 0; i < opts.length; i++) {
      if (opts[i].value === curVal) return opts[i];
    }
    return opts[select.selectedIndex] || opts[0] || null;
  }

  function syncTrigger(rec) {
    if (!rec || !rec.select) return;
    const sel = rec.select;
    const chosen = selectedOption(sel);
    const label = chosen ? (chosen.textContent || chosen.label || chosen.value || '') : '';
    const iconId = chosen ? (chosen.getAttribute ? (chosen.getAttribute('data-icon') || '') : '') : '';
    const d = doc();
    if (!d) { rec.valueNode.textContent = label || '—'; return; }
    let iconSvg = null;
    if (iconId && root.AgavaModelIcons && typeof root.AgavaModelIcons.createSvg === 'function') {
      iconSvg = root.AgavaModelIcons.createSvg(iconId, { size: 14, className: 'agava-select-icon-preview', documentRef: d });
    }
    if (iconSvg) {
      while (rec.valueNode.firstChild) rec.valueNode.removeChild(rec.valueNode.firstChild);
      iconSvg.style.verticalAlign = 'middle';
      iconSvg.style.marginRight = '6px';
      rec.valueNode.appendChild(iconSvg);
      const labelSpan = d.createElement('span');
      labelSpan.className = 'agava-select-value-label';
      labelSpan.textContent = label || '—';
      rec.valueNode.appendChild(labelSpan);
    } else {
      rec.valueNode.textContent = label || '—';
    }
    rec.trigger.disabled = Boolean(sel.disabled);
    rec.trigger.title = label;
    const ariaLabel = sel.getAttribute('aria-label');
    if (ariaLabel) rec.trigger.setAttribute('aria-label', ariaLabel);
    rec.wrapper.classList.toggle('is-disabled', Boolean(sel.disabled));
    rec.wrapper.classList.toggle('is-open', openRecord === rec);
    if (sel.hidden) rec.wrapper.hidden = true;
    else rec.wrapper.hidden = false;
  }

  function menuContainerFor(trigger) {
    const d = doc();
    if (!d) return null;
    if (trigger && typeof trigger.closest === 'function') {
      const dlg = trigger.closest('dialog[open]');
      if (dlg) return dlg;
    }
    return d.body || d.documentElement;
  }

  function positionMenu(rec) {
    if (!rec || !rec.menu || rec.menu.hidden) return;
    const w = root.innerWidth || 1024;
    const h = root.innerHeight || 768;
    const rect = rec.trigger.getBoundingClientRect ? rec.trigger.getBoundingClientRect() : { left: 8, right: 200, top: 8, bottom: 38, width: 192, height: 30 };
    const minW = Math.max(120, Math.round(rect.width || 160));
    rec.menu.style.minWidth = `${minW}px`;
    rec.menu.style.maxWidth = `${Math.max(minW, Math.min(420, w - 16))}px`;
    const menuH = Math.min(rec.menu.scrollHeight || 220, Math.min(300, h - 24));
    const spaceBelow = h - rect.bottom - 8;
    const spaceAbove = rect.top - 8;
    const flipUp = spaceBelow < Math.min(180, menuH) && spaceAbove > spaceBelow;
    let top = flipUp ? Math.max(8, rect.top - menuH - 4) : Math.min(h - menuH - 8, rect.bottom + 4);
    let left = Math.max(8, Math.min(w - Math.min(rec.menu.offsetWidth || minW, w - 16) - 8, rect.left));
    rec.menu.style.left = `${Math.round(left)}px`;
    rec.menu.style.top = `${Math.round(top)}px`;
    rec.menu.style.maxHeight = `${Math.max(100, Math.min(300, flipUp ? spaceAbove : spaceBelow))}px`;
  }

  function closeRecord(rec, focusTrigger = false) {
    if (!rec) return;
    if (openRecord === rec) openRecord = null;
    rec.menu.hidden = true;
    if (rec.menu.parentNode) rec.menu.parentNode.removeChild(rec.menu);
    rec.trigger.setAttribute('aria-expanded', 'false');
    rec.wrapper.classList.remove('is-open');
    rec.activeIndex = -1;
    if (focusTrigger && rec.trigger && typeof rec.trigger.focus === 'function' && !rec.trigger.disabled) {
      rec.trigger.focus();
    }
  }

  function closeAll(focusTrigger = false) {
    if (openRecord) closeRecord(openRecord, focusTrigger);
  }

  function setActiveIndex(rec, idx) {
    const items = rec.optionButtons;
    if (!items.length) { rec.activeIndex = -1; return; }
    let next = idx;
    if (next < 0) next = 0;
    if (next >= items.length) next = items.length - 1;
    rec.activeIndex = next;
    for (let i = 0; i < items.length; i++) {
      const active = i === next;
      items[i].classList.toggle('is-active', active);
      if (active && typeof items[i].scrollIntoView === 'function') {
        try { items[i].scrollIntoView({ block: 'nearest' }); } catch { /* ignore */ }
      }
    }
  }

  function moveActive(rec, delta) {
    const items = rec.optionButtons;
    if (!items.length) return;
    let i = rec.activeIndex;
    for (let step = 0; step < items.length; step++) {
      i = (i + delta + items.length) % items.length;
      if (!items[i].disabled) {
        setActiveIndex(rec, i);
        return;
      }
    }
  }

  function chooseValue(rec, value) {
    const sel = rec.select;
    const changed = sel.value !== value;
    sel.value = value;
    syncTrigger(rec);
    closeRecord(rec, true);
    if (changed && typeof sel.dispatchEvent === 'function' && typeof root.Event === 'function') {
      sel.dispatchEvent(new root.Event('input', { bubbles: true }));
      sel.dispatchEvent(new root.Event('change', { bubbles: true }));
    }
  }

  function rebuildOptions(rec) {
    const d = doc();
    const sel = rec.select;
    const menu = rec.menu;
    while (menu.firstChild) menu.removeChild(menu.firstChild);
    rec.optionButtons = [];
    const curVal = sel.value;
    const opts = getOptionList(sel);
    let selectedIdx = -1;
    for (let i = 0; i < opts.length; i++) {
      const opt = opts[i];
      if (opt.hidden) continue;
      const btn = d.createElement('button');
      btn.type = 'button';
      btn.className = 'agava-select-option';
      btn.setAttribute('role', 'option');
      const isSelected = opt.value === curVal;
      btn.setAttribute('aria-selected', isSelected ? 'true' : 'false');
      btn.dataset.value = opt.value;
      const optIconId = opt.getAttribute ? (opt.getAttribute('data-icon') || '') : '';
      btn.disabled = Boolean(opt.disabled);
      if (optIconId && root.AgavaModelIcons && typeof root.AgavaModelIcons.createSvg === 'function') {
        const svg = root.AgavaModelIcons.createSvg(optIconId, { size: 14, className: 'agava-select-icon-preview', documentRef: d });
        if (svg) btn.appendChild(svg);
      }
      const txt = d.createElement('span');
      txt.className = 'agava-select-option-label';
      txt.textContent = opt.textContent || opt.label || opt.value || '';
      btn.appendChild(txt);
      const check = makeSvg('0 0 16 16', 'M3.5 8.5L6.5 11.5L12.5 4.5', 'agava-select-check', 13);
      check.style.visibility = isSelected ? 'visible' : 'hidden';
      btn.appendChild(check);
      if (isSelected) {
        btn.classList.add('is-selected');
        selectedIdx = rec.optionButtons.length;
      }
      const myIdx = rec.optionButtons.length;
      btn.addEventListener('mouseenter', () => {
        if (!btn.disabled) setActiveIndex(rec, myIdx);
      });
      btn.addEventListener('click', ev => {
        ev.preventDefault();
        ev.stopPropagation();
        if (btn.disabled) return;
        chooseValue(rec, opt.value);
      });
      rec.optionButtons.push(btn);
      menu.appendChild(btn);
    }
    setActiveIndex(rec, selectedIdx >= 0 ? selectedIdx : rec.optionButtons.findIndex(b => !b.disabled));
  }

  function openMenu(rec) {
    if (!rec || rec.select.disabled) return;
    if (openRecord === rec) { closeRecord(rec, true); return; }
    closeAll(false);
    const host = menuContainerFor(rec.trigger);
    if (!host) return;
    rebuildOptions(rec);
    rec.menu.hidden = false;
    host.appendChild(rec.menu);
    rec.trigger.setAttribute('aria-expanded', 'true');
    rec.wrapper.classList.add('is-open');
    openRecord = rec;
    positionMenu(rec);
  }

  function bindGlobal() {
    if (globalBound) return;
    const d = doc();
    if (!d) return;
    globalBound = true;
    d.addEventListener('pointerdown', ev => {
      if (!openRecord) return;
      const t = ev.target;
      if (openRecord.menu.contains(t) || openRecord.wrapper.contains(t)) return;
      closeAll(false);
    }, true);
    d.addEventListener('keydown', ev => {
      if (!openRecord) return;
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        closeAll(true);
      } else if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        moveActive(openRecord, 1);
      } else if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        moveActive(openRecord, -1);
      } else if (ev.key === 'Home') {
        ev.preventDefault();
        const first = openRecord.optionButtons.findIndex(b => !b.disabled);
        if (first >= 0) setActiveIndex(openRecord, first);
      } else if (ev.key === 'End') {
        ev.preventDefault();
        for (let i = openRecord.optionButtons.length - 1; i >= 0; i--) {
          if (!openRecord.optionButtons[i].disabled) { setActiveIndex(openRecord, i); break; }
        }
      } else if (ev.key === 'Enter' || ev.key === ' ') {
        const activeBtn = openRecord.optionButtons[openRecord.activeIndex];
        if (activeBtn && !activeBtn.disabled) {
          ev.preventDefault();
          chooseValue(openRecord, activeBtn.dataset.value || '');
        }
      }
    }, true);
    if (root && typeof root.addEventListener === 'function') {
      root.addEventListener('resize', () => { if (openRecord) positionMenu(openRecord); });
      root.addEventListener('scroll', ev => {
        if (!openRecord) return;
        if (ev.target && openRecord.menu.contains(ev.target)) return;
        positionMenu(openRecord);
      }, true);
    }
  }

  function enhanceOne(select) {
    const d = doc();
    if (!d || !select || select.tagName !== 'SELECT') return null;
    if (records.has(select)) {
      const existing = records.get(select);
      syncTrigger(existing);
      return existing;
    }
    bindGlobal();
    const wrapper = d.createElement('span');
    wrapper.className = 'agava-select';
    if (select.id) wrapper.dataset.selectFor = select.id;
    const parent = select.parentNode;
    if (parent) parent.insertBefore(wrapper, select);
    wrapper.appendChild(select);
    select.classList.add('agava-select-native');
    select.setAttribute('aria-hidden', 'true');
    select.tabIndex = -1;

    const trigger = d.createElement('button');
    trigger.type = 'button';
    trigger.className = 'agava-select-trigger';
    trigger.setAttribute('role', 'combobox');
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    if (select.id) trigger.dataset.triggerFor = select.id;

    const valueNode = d.createElement('span');
    valueNode.className = 'agava-select-value';
    const chevron = makeSvg('0 0 16 16', 'M4 6l4 4 4-4', 'agava-select-chevron', 13);
    trigger.append(valueNode, chevron);
    wrapper.appendChild(trigger);

    const menu = d.createElement('div');
    menu.className = 'agava-select-menu';
    menu.setAttribute('role', 'listbox');
    menu.hidden = true;

    const rec = { select, wrapper, trigger, valueNode, menu, optionButtons: [], activeIndex: -1 };
    records.set(select, rec);

    // Wrap value/disabled/selectedIndex accessors so programmatic updates stay synced immediately.
    const desc = nativeDescriptors();
    if (desc.value && desc.value.configurable !== false) {
      try {
        Object.defineProperty(select, 'value', {
          configurable: true,
          get() { return desc.value.get.call(this); },
          set(v) { desc.value.set.call(this, v); syncTrigger(rec); },
        });
      } catch { /* ignore */ }
    }
    if (desc.disabled && desc.disabled.configurable !== false) {
      try {
        Object.defineProperty(select, 'disabled', {
          configurable: true,
          get() { return desc.disabled.get.call(this); },
          set(v) {
            desc.disabled.set.call(this, v);
            syncTrigger(rec);
            if (v && openRecord === rec) closeRecord(rec, false);
          },
        });
      } catch { /* ignore */ }
    }
    if (desc.selectedIndex && desc.selectedIndex.configurable !== false) {
      try {
        Object.defineProperty(select, 'selectedIndex', {
          configurable: true,
          get() { return desc.selectedIndex.get.call(this); },
          set(v) { desc.selectedIndex.set.call(this, v); syncTrigger(rec); },
        });
      } catch { /* ignore */ }
    }

    select.addEventListener('change', () => {
      syncTrigger(rec);
      if (openRecord === rec) rebuildOptions(rec);
    });

    trigger.addEventListener('click', ev => {
      ev.preventDefault();
      ev.stopPropagation();
      openMenu(rec);
    });
    trigger.addEventListener('keydown', ev => {
      if (openRecord === rec) return;
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp' || ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        openMenu(rec);
      }
    });

    if (typeof root.MutationObserver === 'function') {
      const obs = new root.MutationObserver(() => {
        syncTrigger(rec);
        if (openRecord === rec) { rebuildOptions(rec); positionMenu(rec); }
      });
      try {
        obs.observe(select, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['disabled', 'hidden', 'aria-label', 'selected'] });
      } catch { /* ignore */ }
    }

    syncTrigger(rec);
    return rec;
  }

  function enhance(scope) {
    const d = doc();
    if (!d) return 0;
    const rootNode = scope || d;
    if (rootNode.tagName === 'SELECT') return enhanceOne(rootNode) ? 1 : 0;
    const nodes = rootNode.querySelectorAll ? rootNode.querySelectorAll('select') : [];
    let count = 0;
    for (let i = 0; i < nodes.length; i++) {
      if (enhanceOne(nodes[i])) count++;
    }
    return count;
  }

  function sync(scope) {
    const d = doc();
    if (!d) return;
    const rootNode = scope || d;
    const nodes = rootNode.tagName === 'SELECT' ? [rootNode] : (rootNode.querySelectorAll ? rootNode.querySelectorAll('select') : []);
    for (let i = 0; i < nodes.length; i++) {
      const rec = records.get(nodes[i]);
      if (rec) {
        syncTrigger(rec);
        if (openRecord === rec) { rebuildOptions(rec); positionMenu(rec); }
      }
    }
  }

  return { enhance, sync, closeAll };
});
