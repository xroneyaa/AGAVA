'use strict';

// No provider data is ever interpreted as HTML. All I/O goes through the isolated preload.
(() => {
  const $ = selector => document.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const H = window.BridgeUI;
  const I = window.BridgeI18n;
  const state = {
    profiles: [], providerPresets: [], customPresets: [], presetMap: new Map(), language: 'ru',
    editing: null, dirty: false, busy: false, locks: new Map(), secureStorage: true,
    version: '', supportedVersion: '', discovery: [],
    prepared: false, preparedDir: '', plan: null, inspection: null, cautionConfirmed: false, cautionKey: '',
    report: null, relays: null, compatibility: null, login: null, smart: null, notice: null, formError: null,
    integrationAutoUpdate: false, watchdogEvent: null,
    googlePrompt: { enabled: false, mode: 'replace', preset: 'opencode', text: '', preserveIdeBase: true, captureSystemPrompt: false },
    bypass: { proxyEnabled: false, proxyMode: 'custom', proxyUrl: '', injectChildProxyEnv: false, strictProxyNoFallback: false },
    systemPrompt: { enabled: false, mode: 'replace', preset: 'opencode', text: '', preserveIdeBase: true },
    debugStatus: null, status: null, embedded: false,
    hotkey: { hotkey: 'F8', hotkeyEnabled: true, defaultHotkey: 'F8', allowedHotkeys: ['F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11'], registered: false, registeredAccelerator: null, focused: false, error: null },
  };
  const t = (key, values) => I.t(state.language, key, values);
  const available = name => typeof window.bridge?.[name] === 'function';
  const call = (name, ...args) => {
    if (!available(name)) throw new Error(t('unavailable'));
    return window.bridge[name](...args);
  };
  function element(tag, className, value) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (value !== undefined) node.textContent = value;
    return node;
  }
  function option(value, label) {
    const node = element('option', '', label);
    node.value = value;
    return node;
  }
  function button(key, fn, className = '', values) {
    const node = element('button', className, t(key, values));
    node.type = 'button';
    node.addEventListener('click', fn);
    return node;
  }
  function localized(value, field = 'name') {
    return String((state.language === 'ru' && value?.[`${field}Ru`]) || value?.[field] || '');
  }
  function safeMessage(value) {
    let text = String(value || '').slice(0, 3000);
    // Validation errors are useful, but never echo credentials entered in this window.
    const secrets = [$('#api-key').value];
    try { secrets.push(...Object.values(JSON.parse($('#custom-headers').value || '{}'))); } catch { /* Invalid JSON stays in the editor. */ }
    for (const secret of secrets) if (typeof secret === 'string' && secret.length > 2) text = text.split(secret).join('[redacted]');
    return text.replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
      .replace(/\bsk-[A-Za-z0-9_-]+/g, '[redacted]')
      .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[redacted]@')
      .replace(/(https?:\/\/(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])(?::\d+)?)\/[^\s]*\/v1\b/gi, '$1/[private-route]/v1');
  }
  const overlay = { open: false, active: false, frame: 0, timer: 0, closeTimer: 0, drag: null, dragX: 0, dragY: 0, reduced: false, theme: null };
  function cancelOverlayOpenSchedule() {
    if (overlay.frame) { cancelAnimationFrame(overlay.frame); overlay.frame = 0; }
    if (overlay.timer) { clearTimeout(overlay.timer); overlay.timer = 0; }
  }
  function cancelOverlayCloseReset() {
    if (overlay.closeTimer) { clearTimeout(overlay.closeTimer); overlay.closeTimer = 0; }
  }
  // IDE snapshots are independent of the removed user-selectable theme controls.
  function applyNativeTheme(theme) {
    if (!theme || typeof theme !== 'object') return;
    const root = document.documentElement;
    const hexTokens = {
      background: ['background', 'surface-dialog'],
      sidebar: ['surface-sidebar'],
      panel: ['panel', 'surface-low', 'surface-high', 'surface-highest', 'badge'],
      input: ['surface-inset'],
      button: ['button'],
      buttonHover: ['button-hover'],
      selection: ['selection'],
      foreground: ['foreground', 'label'],
      muted: ['muted', 'placeholder'],
      line: ['line'],
      accent: ['accent'],
      accentHover: ['accent-hover'],
      link: ['link'],
      onAccent: ['on-accent', 'on-accent-soft'],
    };
    const isSafeColor = value => typeof value === 'string' && (/^#[0-9a-f]{6}$/i.test(value) || /^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0?\.\d+|1(?:\.0+)?|0))?\s*\)$/i.test(value));
    for (const [key, names] of Object.entries(hexTokens)) {
      if (isSafeColor(theme[key])) {
        for (const name of names) root.style.setProperty(`--${name}`, theme[key]);
      }
    }
    if (!isSafeColor(theme.input) && isSafeColor(theme.sidebar)) root.style.setProperty('--surface-inset', theme.sidebar);
    if (!isSafeColor(theme.button) && isSafeColor(theme.panel)) root.style.setProperty('--button', theme.panel);
    if (!isSafeColor(theme.buttonHover) && isSafeColor(theme.panel)) root.style.setProperty('--button-hover', theme.panel);
    if (!isSafeColor(theme.selection) && isSafeColor(theme.panel)) root.style.setProperty('--selection', theme.panel);
    if (!isSafeColor(theme.accentHover) && isSafeColor(theme.accent)) root.style.setProperty('--accent-hover', theme.accent);
    if (!isSafeColor(theme.link) && isSafeColor(theme.accent)) root.style.setProperty('--link', theme.accent);
    for (const [key, names] of Object.entries({ lineMuted: ['line-muted'], outline: ['outline'], outlineStrong: ['outline-strong'], accentOutline: ['accent-outline'] })) {
      if (isSafeColor(theme[key])) {
        for (const name of names) root.style.setProperty(`--${name}`, theme[key]);
      }
    }
    if (!isSafeColor(theme.accentOutline) && isSafeColor(theme.accent)) root.style.setProperty('--accent-outline', theme.accent);
    if (theme.colorScheme === 'light') {
      root.style.colorScheme = 'light';
      root.style.setProperty('--scrim', 'rgba(15, 23, 42, 0.38)');
      root.style.setProperty('--on-error-surface', '#991b1b');
      root.style.setProperty('--error-surface', 'rgba(220, 38, 38, 0.08)');
      root.style.setProperty('--error-outline', 'rgba(220, 38, 38, 0.32)');
      root.style.setProperty('--on-warning-surface', '#92400e');
      root.style.setProperty('--warning-surface', 'rgba(217, 119, 6, 0.08)');
      root.style.setProperty('--warning-outline', 'rgba(217, 119, 6, 0.32)');
    } else if (theme.colorScheme === 'dark') {
      root.style.colorScheme = 'dark';
      root.style.setProperty('--scrim', 'rgba(5, 7, 10, 0.72)');
      root.style.setProperty('--on-error-surface', '#ffd2d6');
      root.style.setProperty('--error-surface', 'rgba(240, 113, 120, 0.1)');
      root.style.setProperty('--error-outline', 'rgba(240, 113, 120, 0.4)');
      root.style.setProperty('--on-warning-surface', '#f0d6a8');
      root.style.setProperty('--warning-surface', 'rgba(229, 192, 123, 0.08)');
      root.style.setProperty('--warning-outline', 'rgba(229, 192, 123, 0.35)');
    }
    if (typeof theme.font === 'string' && theme.font.length <= 240 && !/[;{}<>\\]|url\(/i.test(theme.font) && theme.font.trim()) {
      root.style.setProperty('--font-family', theme.font);
    }
  }
  function setOverlayOffset(shell, x, y) {
    overlay.dragX = x;
    overlay.dragY = y;
    if (!shell || !shell.style) return;
    if (typeof shell.style.setProperty === 'function') {
      shell.style.setProperty('--drag-x', `${x}px`);
      shell.style.setProperty('--drag-y', `${y}px`);
    } else {
      shell.style['--drag-x'] = `${x}px`;
      shell.style['--drag-y'] = `${y}px`;
    }
  }
  function resetOverlayPosition(shell) {
    overlay.dragX = 0;
    overlay.dragY = 0;
    if (!shell || !shell.style) return;
    for (const prop of ['--drag-x', '--drag-y', 'left', 'top', 'right', 'bottom', 'transform']) {
      if (typeof shell.style.removeProperty === 'function') shell.style.removeProperty(prop);
      else delete shell.style[prop];
    }
  }
  function receiveOverlayState(payload) {
    if (!payload?.overlay) return;
    overlay.active = true; document.body.classList.add('embedded-overlay');
    overlay.reduced = payload.reducedMotion === true || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
    applyNativeTheme(payload.theme);
    const shell = $('#overlay-shell'), backdrop = $('#overlay-backdrop');
    if (!shell || !backdrop) return;
    const open = payload.open !== false, wasOpen = overlay.open;
    overlay.open = open; backdrop.hidden = false;
    if (open !== wasOpen) { cancelOverlayOpenSchedule(); cancelOverlayCloseReset(); }
    shell.classList.toggle('reduced-motion',overlay.reduced);
    if (open && !wasOpen) {
      overlay.drag = null;
      shell.classList.remove('is-dragging');
      // Always reset position strictly before a new open so the card opens centered.
      resetOverlayPosition(shell);
      shell.classList.remove('is-closing'); void shell.offsetWidth;
      const reveal = () => {
        cancelOverlayOpenSchedule();
        if (overlay.open) { shell.classList.add('is-open'); backdrop.classList.add('is-open'); }
      };
      if (overlay.reduced) {
        reveal();
      } else {
        overlay.frame = requestAnimationFrame(reveal);
        overlay.timer = setTimeout(reveal, 50);
      }
    } else if (!open) {
      // Keep current --drag-x/--drag-y during the close animation so the card closes in place.
      overlay.drag = null;
      shell.classList.remove('is-dragging');
      shell.classList.add('is-closing'); shell.classList.remove('is-open'); backdrop.classList.remove('is-open');
      cancelOverlayCloseReset();
      if (overlay.reduced) {
        resetOverlayPosition(shell);
      } else {
        overlay.closeTimer = setTimeout(() => {
          overlay.closeTimer = 0;
          if (!overlay.open) resetOverlayPosition(shell);
        }, 160);
      }
    }
  }
  function setupOverlay() {
    const shell = $('#overlay-shell'), backdrop = $('#overlay-backdrop');
    if (!shell || !backdrop) return;
    const close = () => { if (overlay.active && overlay.open && available('closeWindow')) void call('closeWindow').catch(() => {}); };
    backdrop.addEventListener('click',close);
    document.addEventListener('keydown',event => {
      if (event.key === 'Escape' && overlay.active && !$('#profile-dialog')?.open) { event.preventDefault(); close(); }
    });
    const clampOffset = (dx, dy, baseLeft, baseTop, width, height) => {
      const minDx = -baseLeft;
      const maxDx = Math.max(minDx, innerWidth - width - baseLeft);
      const minDy = -baseTop;
      const maxDy = Math.max(minDy, innerHeight - height - baseTop);
      const clampedX = Math.max(minDx, Math.min(maxDx, dx));
      const clampedY = Math.max(minDy, Math.min(maxDy, dy));
      setOverlayOffset(shell, clampedX, clampedY);
    };
    shell.addEventListener('pointerdown',event => {
      if (!overlay.active || event.button !== 0) return;
      // Allow dragging strictly by the AGAVA icon in the top-left corner of the sidebar.
      const icon = event.target.closest('.brand-icon');
      if (!icon || !event.target.closest('.sidebar')) return;
      const r = shell.getBoundingClientRect();
      const w = shell.offsetWidth || r.width;
      const h = shell.offsetHeight || r.height;
      // Account for any active scale transform so dragging starts without a jump.
      const visualLeft = w > 0 && r.width > 0 ? (r.left + r.right - w) / 2 : r.left;
      const visualTop = h > 0 && r.height > 0 ? (r.top + r.bottom - h) / 2 : r.top;
      const curX = Number.isFinite(overlay.dragX) ? overlay.dragX : 0;
      const curY = Number.isFinite(overlay.dragY) ? overlay.dragY : 0;
      const baseLeft = visualLeft - curX;
      const baseTop = visualTop - curY;
      overlay.drag = { id: event.pointerId, x: event.clientX, y: event.clientY, startX: curX, startY: curY, baseLeft, baseTop, width: w, height: h };
      setOverlayOffset(shell, curX, curY);
      shell.classList.add('is-dragging');
      shell.setPointerCapture?.(event.pointerId);
      event.preventDefault();
    });
    shell.addEventListener('pointermove',event => {
      const d = overlay.drag; if (!d || d.id !== event.pointerId) return;
      clampOffset(d.startX + event.clientX - d.x, d.startY + event.clientY - d.y, d.baseLeft, d.baseTop, d.width, d.height);
    });
    const stop = () => {
      if (!overlay.drag) return;
      overlay.drag = null;
      shell.classList.remove('is-dragging');
    };
    for (const event of ['pointerup','pointercancel','lostpointercapture']) shell.addEventListener(event,stop);
    window.addEventListener('resize',() => {
      if (!overlay.active || (!overlay.dragX && !overlay.dragY)) return;
      const r = shell.getBoundingClientRect();
      const w = shell.offsetWidth || r.width;
      const h = shell.offsetHeight || r.height;
      const visualLeft = w > 0 && r.width > 0 ? (r.left + r.right - w) / 2 : r.left;
      const visualTop = h > 0 && r.height > 0 ? (r.top + r.bottom - h) / 2 : r.top;
      clampOffset(overlay.dragX, overlay.dragY, visualLeft - overlay.dragX, visualTop - overlay.dragY, w, h);
    });
  }
  const removeOverlayListener = window.bridge?.onOverlayState?.(receiveOverlayState);
  window.addEventListener('unload',() => { removeOverlayListener?.(); cancelOverlayOpenSchedule(); cancelOverlayCloseReset(); },{ once: true });
  function notify(key, values, error = false, detail = '') {
    state.notice = { key, values, error, detail };
    renderNotice();
  }
  function renderNotice() {
    const node = $('#notice');
    node.hidden = !state.notice;
    if (!state.notice) return;
    node.className = state.notice.error ? 'error' : '';
    node.textContent = `${t(state.notice.key, state.notice.values)}${state.notice.detail ? ` ${state.notice.detail}` : ''}`;
  }
  function lockControls() {
    if (!state.busy) return;
    for (const control of $$('button, input, select, textarea')) {
      if (!state.locks.has(control)) state.locks.set(control, control.disabled);
      control.disabled = true;
    }
  }
  async function action(fn, form = false) {
    if (state.busy) return;
    const active = document.activeElement;
    state.busy = true;
    document.body.setAttribute('aria-busy', 'true');
    lockControls();
    try { return await fn(); }
    catch (error) {
      const detail = safeMessage(error?.message || t('genericError'));
      if (form && $('#profile-dialog').open) showFormError(['actionError'], { message: detail });
      else notify('actionError', { message: detail }, true);
    } finally {
      state.busy = false;
      document.body.removeAttribute('aria-busy');
      for (const [control, wasDisabled] of state.locks) control.disabled = wasDisabled;
      state.locks.clear();
      refreshControls();
      renderCaution();
      if (active?.isConnected && !active.disabled && document.activeElement === document.body) active.focus();
    }
  }
  function adoptProfiles(result) {
    if (!Array.isArray(result)) throw new Error(t('unexpectedProfiles'));
    state.profiles = result;
    renderProfiles();
    renderDiagnosticSelectors();
    renderRelays();
  }
  function renderProfiles() {
    const container = $('#profiles');
    container.replaceChildren();
    $('#profile-count').textContent = state.profiles.length;
    $('#empty').hidden = state.profiles.length !== 0;
    const query = $('#profile-search').value;
    let matchedProfiles = 0;
    for (const profile of state.profiles) {
      const models = H.visibleModels(profile, query, 'all');
      if (!models.length && query) continue;
      matchedProfiles++;
      const activeModels = (profile.models || []).filter(model => model.enabled !== false).length;
      const totalModels = (profile.models || []).length;
      const card = element('article', `profile-card${profile.enabled === false ? ' disabled' : ''}`);
      card.dataset.id = profile.id;
      const top = element('div', 'card-top');
      const title = element('div', 'card-title');
      const nameLine = element('div', 'card-name-line');
      nameLine.append(element('h2', '', profile.name), element('span', 'small muted model-count', t('modelCounter', { active: activeModels, total: totalModels })));
      title.append(nameLine);
      const actions = element('div', 'card-actions');
      const toggleLabel = element('label', 'provider-toggle');
      toggleLabel.title = t(profile.enabled === false ? 'enable' : 'disable');
      const toggle = element('input');
      toggle.type = 'checkbox';
      toggle.className = 'provider-toggle-input';
      toggle.checked = profile.enabled !== false;
      toggle.setAttribute('aria-label', t(profile.enabled === false ? 'enable' : 'disable'));
      toggle.setAttribute('role', 'switch');
      toggle.setAttribute('aria-checked', String(profile.enabled !== false));
      toggle.addEventListener('change', () => void action(async () => {
        try {
          adoptProfiles(await call('save', H.profileInput(profile, { enabled: profile.enabled === false })));
          notify('statusSaved');
        } catch (error) {
          toggle.checked = profile.enabled !== false;
          toggle.setAttribute('aria-checked', String(toggle.checked));
          throw error;
        }
      }));
      toggleLabel.append(toggle, element('span', 'toggle-track'));
      const iconButton = (key, className, onClick, paths) => {
        const control = element('button', `icon-button ${className}`.trim());
        control.type = 'button';
        const label = t(key);
        control.title = label;
        control.setAttribute('aria-label', label);
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('fill', 'none');
        svg.setAttribute('stroke', 'currentColor');
        svg.setAttribute('stroke-width', '1.7');
        svg.setAttribute('stroke-linecap', 'round');
        svg.setAttribute('stroke-linejoin', 'round');
        svg.setAttribute('aria-hidden', 'true');
        for (const d of paths) {
          const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
          path.setAttribute('d', d);
          svg.append(path);
        }
        control.append(svg);
        control.addEventListener('click', onClick);
        return control;
      };
      const editButton = iconButton('editShort', 'edit-provider', () => openEditor(profile),
        ['M4 20h4l10.5-10.5a2.1 2.1 0 0 0-3-3L5 17v3Z', 'M13.5 6.5l4 4']);
      const duplicateButton = iconButton('duplicateShort', 'duplicate-provider', () => void action(async () => {
        if (!window.confirm(t('duplicateConfirm', { name: profile.name }))) return;
        adoptProfiles(await call('duplicate', profile.id, profile.revision)); notify('duplicated');
      }), ['M9 9h10v10H9z', 'M5 15H4V5h10v1']);
      duplicateButton.disabled = !available('duplicate');
      const deleteButton = iconButton('deleteShort', 'delete-provider danger', () => void action(async () => {
        if (!window.confirm(t('deleteConfirm', { name: profile.name }))) return;
        adoptProfiles(await call('remove', profile.id)); notify('removed');
      }), ['M4 7h16', 'M10 11v6M14 11v6', 'M6 7l1 13h10l1-13', 'M9 7V4h6v3']);
      actions.append(toggleLabel, editButton, duplicateButton, deleteButton);
      top.append(title, actions);
      card.append(top);
      container.append(card);
    }
    $('#no-results').hidden = !state.profiles.length || matchedProfiles > 0;
    $('#profile-results').textContent = matchedProfiles === state.profiles.length
      ? t('profileCount', { count: matchedProfiles })
      : t('profileResults', { providers: matchedProfiles, total: state.profiles.length });
    lockControls();
  }
  function translate(root = document) {
    for (const node of $$('[data-i18n]', root)) node.textContent = t(node.dataset.i18n);
    for (const [attribute, dataset] of [['placeholder', 'i18nPlaceholder'], ['aria-label', 'i18nAria'], ['title', 'i18nTitle']]) {
      for (const node of $$(`[data-${dataset.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}]`, root)) node.setAttribute(attribute, t(node.dataset[dataset]));
    }
  }
  function syncGooglePromptOptions() {
    const enabledNode = $('#google-prompt-enabled'); if (!enabledNode) return;
    const enabled = enabledNode.checked;
    const options = $('#google-prompt-options');
    if (options) options.hidden = !enabled;
    const mode = $('#google-prompt-mode')?.value || 'replace';
    const preset = $('#google-prompt-preset')?.value || $('#google-prompt-default-preset')?.value || 'opencode';
    for (const id of ['google-prompt-mode', 'google-prompt-preset', 'google-prompt-default-preset', 'google-prompt-text', 'google-prompt-capture']) {
      const node = $(`#${id}`); if (node) node.disabled = !enabled;
    }
    const applyPreset = $('#google-prompt-apply-preset');
    if (applyPreset) applyPreset.disabled = !enabled || preset === 'custom';
    const preserve = $('#google-prompt-preserve');
    if (preserve) {
      if (preset !== 'custom') preserve.checked = true;
      preserve.disabled = !enabled || preset !== 'custom' || mode !== 'replace';
    }
    const preserveRow = $('#google-prompt-preserve-row');
    if (preserveRow) preserveRow.hidden = preset !== 'custom' || mode !== 'replace';
    for (const [id, method] of [['google-open-prompt-file', 'openSystemPromptFile'], ['google-open-prompt-folder', 'openFolder']]) {
      const node = $(`#${id}`); if (node) node.disabled = !available(method);
    }
  }
  function renderGooglePrompt() {
    const prompt = state.googlePrompt || {};
    const enabled = $('#google-prompt-enabled');
    if (!enabled) return;
    enabled.checked = prompt.enabled === true;
    $('#google-prompt-mode').value = ['append', 'prepend', 'replace'].includes(prompt.mode) ? prompt.mode : 'replace';
    const defaultPreset = $('#google-prompt-default-preset');
    if (defaultPreset) defaultPreset.value = prompt.googlePreset || prompt.preset || 'opencode';
    const preset = $('#google-prompt-preset');
    if (preset) preset.value = prompt.preset && prompt.preset !== 'inherit' ? prompt.preset : (prompt.googlePreset || 'opencode');
    $('#google-prompt-text').value = prompt.text || '';
    $('#google-prompt-preserve').checked = prompt.preserveIdeBase !== false;
    $('#google-prompt-capture').checked = prompt.captureSystemPrompt === true || prompt.capture === true;
    syncGooglePromptOptions();
  }
  function readGooglePrompt() { return readGooglePromptCombined(); }
  async function saveGooglePrompt(showNotice = false) {
    if (!available('saveGoogleSystemPrompt')) return;
    try {
      state.googlePrompt = await call('saveGoogleSystemPrompt', readGooglePromptCombined());
      if (state.systemPrompt && state.googlePrompt) {
        const incoming = state.googlePrompt;
        state.systemPrompt = { ...state.systemPrompt, googleEnabled: incoming.enabled === true, googleMode: incoming.mode || 'replace',
          googlePreset: incoming.googlePreset || incoming.preset || 'opencode', googleText: incoming.text || '',
          googlePreserveIdeBase: incoming.preserveIdeBase !== false, capture: incoming.capture === true };
        renderGlobalPrompt();
      }
      if (showNotice) notify('rulesSaved');
    } catch (error) {
      notify('actionError', { message: safeMessage(error?.message || t('genericError')) }, true);
    }
  }
  function presetLabel(preset) {
    const map = { uncensored: 'systemPromptPresetUncensored', opencode: 'systemPromptPresetOpenCode', minimal: 'systemPromptPresetMinimal',
      'surgical-debugger': 'systemPromptPresetSurgicalDebugger', 'reverse-debug': 'systemPromptPresetReverseDebug',
      autonomous: 'systemPromptPresetAutonomous', architect: 'systemPromptPresetArchitect', custom: 'systemPromptPresetCustom', inherit: 'systemPromptInherit' };
    return t(map[preset] || 'systemPromptPresetCustom');
  }
  function fillPresetOptions(select, { includeCustom = true, includeInherit = false } = {}) {
    if (!select) return;
    const current = select.value;
    select.replaceChildren();
    if (includeInherit) select.append(option('inherit', t('systemPromptInherit')));
    for (const id of ['opencode', 'minimal', 'uncensored', 'surgical-debugger', 'reverse-debug', 'autonomous', 'architect']) select.append(option(id, presetLabel(id)));
    if (includeCustom) select.append(option('custom', presetLabel('custom')));
    if ([...select.options].some(item => item.value === current)) select.value = current;
  }
  function readGooglePromptCombined() {
    const enabled = $('#google-prompt-enabled') ? $('#google-prompt-enabled').checked : state.googlePrompt.enabled === true;
    const mode = $('#google-prompt-mode') ? $('#google-prompt-mode').value : 'replace';
    const preset = $('#google-prompt-preset') ? $('#google-prompt-preset').value : ($('#google-prompt-default-preset')?.value || 'opencode');
    const textValue = $('#google-prompt-text') ? $('#google-prompt-text').value : '';
    return {
      googleEnabled: enabled, googleMode: mode, googlePreset: preset, googleText: textValue,
      googlePreserveIdeBase: $('#google-prompt-preserve') ? $('#google-prompt-preserve').checked : true,
      capture: $('#google-prompt-capture') ? $('#google-prompt-capture').checked : false,
    };
  }
  function syncGlobalPromptOptions() {
    const enabled = $('#global-prompt-enabled')?.checked === true;
    const mode = $('#global-prompt-mode')?.value || 'replace';
    const preset = $('#global-prompt-preset')?.value || 'opencode';
    const preserve = $('#global-prompt-preserve');
    if (preserve) {
      if (preset !== 'custom') preserve.checked = true;
      preserve.disabled = !enabled || preset !== 'custom' || mode !== 'replace';
    }
    const preserveRow = $('#global-prompt-preserve-row');
    if (preserveRow) preserveRow.hidden = preset !== 'custom' || mode !== 'replace';
  }
  function renderGlobalPrompt() {
    const sp = state.systemPrompt || {};
    const enable = $('#global-prompt-enabled'); if (enable) enable.checked = sp.enabled === true;
    const mode = $('#global-prompt-mode'); if (mode) mode.value = ['append', 'prepend', 'replace'].includes(sp.mode) ? sp.mode : 'replace';
    const presetValue = sp.preset || 'opencode';
    const preset = $('#global-prompt-preset'); if (preset) preset.value = presetValue;
    const text = $('#global-prompt-text');
    if (text) text.value = presetValue === 'custom' ? (sp.text || '') : (sp.text || H.systemPromptPresetText(presetValue));
    const preserve = $('#global-prompt-preserve'); if (preserve) preserve.checked = sp.preserveIdeBase !== false;
    syncGlobalPromptOptions();
  }
  function renderStatus() {
    const status = state.status || state.debugStatus || {};
    const ver = $('#status-runtime-version'); if (ver) ver.textContent = status.runtimeVersion || state.runtimeVersion || '';
    const route = $('#status-route');
    if (route) {
      const r = status.route;
      if (!r || r.mode === 'direct') route.textContent = t('statusRouteDirect');
      else if (r.mode === 'system') route.textContent = t('statusRouteSystem');
      else route.textContent = t('statusRouteCustom', { proxy: H.redactProxyUrl(r.proxy || '') || '—' });
    }
    const toggle = $('#status-debug-toggle');
    const debugOn = status.debugLogging === true;
    if (toggle) toggle.checked = debugOn;
    const warning = $('#status-debug-warning'); if (warning) warning.hidden = !debugOn;
    const logsPath = $('#status-logs-path'); if (logsPath) logsPath.textContent = status.logsDirectory || '—';
    const logsSize = $('#status-logs-size');
    if (logsSize) {
      const bytes = Number(status.logsSize) || 0;
      logsSize.textContent = bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    }
  }
  async function refreshStatus() {
    if (available('status')) {
      try {
        state.status = await call('status');
        state.debugStatus = state.status;
        renderStatus();
      } catch { /* ignore */ }
    }
    if (available('getHotkey')) {
      try { state.hotkey = await call('getHotkey'); } catch { /* ignore */ }
    }
    renderHotkey();
  }
  function renderHotkey() {
    const select = $('#hotkey-select');
    if (!select) return;
    const info = state.hotkey && typeof state.hotkey === 'object' ? state.hotkey : {};
    const current = typeof info.hotkey === 'string' && (info.hotkey === 'off' || (Array.isArray(info.allowedHotkeys) && info.allowedHotkeys.includes(info.hotkey)))
      ? info.hotkey : 'F8';
    if (![...select.options].some(item => item.value === current)) {
      for (const key of Array.isArray(info.allowedHotkeys) ? info.allowedHotkeys : []) select.append(option(key, key));
      select.append(option('off', t('hotkeyOff')));
    }
    select.value = current;
    select.disabled = !available('setHotkey') || state.busy;
    const status = $('#hotkey-status');
    if (status) {
      if (current === 'off') status.textContent = t('hotkeyStateOff');
      else if (info.registered && info.registeredAccelerator === current) status.textContent = t('hotkeyStateRegistered', { key: current });
      else if (info.error) status.textContent = t('hotkeyStateError', { message: info.error });
      else status.textContent = t('hotkeyStateIdle', { key: current });
    }
    const error = $('#hotkey-error');
    if (error) {
      const message = typeof info.error === 'string' && info.error ? info.error : '';
      error.hidden = !message;
      error.textContent = message ? t('hotkeyStateError', { message }) : '';
    }
  }
  async function refreshHotkeyStatus() {
    if (!available('getHotkey')) { renderHotkey(); return; }
    try {
      state.hotkey = await call('getHotkey');
      renderHotkey();
    } catch (error) {
      notify('actionError', { message: safeMessage(error?.message || t('genericError')) }, true);
    }
  }
  async function changeHotkey(value) {
    if (!available('setHotkey')) { renderHotkey(); notify('actionError', { message: t('unavailable') }, true); return; }
    try {
      state.hotkey = await call('setHotkey', value);
      renderHotkey();
      notify('hotkeySaved');
    } catch (error) {
      notify('actionError', { message: safeMessage(error?.message || t('genericError')) }, true);
      await refreshHotkeyStatus();
    }
  }
  function syncBypassOptions() {
    const enabled = $('#bypass-proxy-enabled')?.checked === true;
    const options = $('#bypass-proxy-options');
    if (!options) return;
    options.hidden = !enabled;
    const mode = $('#bypass-proxy-mode')?.value || 'custom';
    const custom = enabled && mode === 'custom';
    const customRow = $('#bypass-custom-row');
    if (customRow) customRow.hidden = mode !== 'custom';
    const modeControl = $('#bypass-proxy-mode'); if (modeControl) modeControl.disabled = !enabled || state.busy;
    const url = $('#bypass-proxy-url'); if (url) url.disabled = !custom || state.busy;
    const inject = $('#bypass-inject-env'); if (inject) inject.disabled = !custom || state.busy;
    const strict = $('#bypass-strict'); if (strict) strict.disabled = !custom || state.busy;
    const probe = $('#bypass-probe-proxy'); if (probe) probe.disabled = !custom || !available('probeProxy') || state.busy;
    const main = $('#bypass-proxy-enabled'); if (main) main.disabled = state.busy;
  }
  function bypassRouteText(bypass) {
    if (!bypass || bypass.proxyEnabled !== true) return t('bypassRouteOff');
    if (bypass.proxyMode === 'direct') return t('bypassRouteDirect');
    if (bypass.proxyMode === 'system') return t('bypassRouteSystem');
    const url = H.redactProxyUrl(bypass.proxyUrl);
    return url ? t('bypassRouteCustom', { url }) : t('bypassRouteCustomEmpty');
  }
  function renderBypass() {
    const bypass = H.bypassInput(state.bypass);
    const main = $('#bypass-proxy-enabled');
    if (!main) return;
    main.checked = bypass.proxyEnabled;
    $('#bypass-proxy-mode').value = bypass.proxyMode;
    $('#bypass-proxy-url').value = bypass.proxyUrl;
    $('#bypass-inject-env').checked = bypass.injectChildProxyEnv;
    $('#bypass-strict').checked = bypass.strictProxyNoFallback;
    $('#bypass-route').textContent = bypassRouteText(bypass);
    syncBypassOptions();
  }
  function readBypass() {
    const enabled = $('#bypass-proxy-enabled').checked;
    const mode = $('#bypass-proxy-mode').value;
    const defaultsForCustom = enabled && mode === 'custom';
    return {
      proxyEnabled: enabled,
      proxyMode: ['custom', 'system', 'direct'].includes(mode) ? mode : 'custom',
      proxyUrl: $('#bypass-proxy-url').value.trim(),
      injectChildProxyEnv: defaultsForCustom ? $('#bypass-inject-env').checked : false,
      strictProxyNoFallback: defaultsForCustom ? $('#bypass-strict').checked : false,
    };
  }
  async function saveBypass() {
    if (!available('saveBypass')) return;
    const draft = readBypass();
    const errors = H.validateBypass(draft);
    if (errors.length) { notify('actionError', { message: errors.map(key => t(key)).join(' ') }, true); return; }
    try {
      state.bypass = H.bypassInput(await call('saveBypass', draft));
      $('#bypass-route').textContent = bypassRouteText(state.bypass);
      $('#bypass-probe-status').textContent = '';
      notify('bypassSaved');
    } catch (error) {
      notify('actionError', { message: safeMessage(error?.message || t('genericError')) }, true);
    }
  }
  function renderProbeResult(result) {
    const node = $('#bypass-probe-status');
    if (!node) return;
    const latency = Number.isFinite(result?.latencyMs) ? t('milliseconds', { value: Math.max(0, Math.round(result.latencyMs)) }) : '—';
    if (result?.ok) {
      node.className = 'small wide success-text';
      node.textContent = t('bypassProbeOk', { protocol: result.protocol || 'proxy', latency });
      return;
    }
    const code = typeof result?.errorCode === 'string' ? result.errorCode : 'closed';
    const key = ['invalid', 'unreachable', 'auth', 'timeout', 'closed', 'socks', 'http'].includes(code) ? `bypassProbe_${code}` : 'bypassProbe_closed';
    node.className = 'small wide warning-text';
    node.textContent = t('bypassProbeFail', { reason: t(key), latency });
  }
  async function probeBypassProxy() {
    const url = $('#bypass-proxy-url').value.trim();
    if (!url) { notify('actionError', { message: t('bypassProxyRequired') }, true); return; }
    if (H.validateBypass({ proxyEnabled: true, proxyMode: 'custom', proxyUrl: url }).length) {
      notify('actionError', { message: t('bypassProxyInvalid') }, true); return;
    }
    if (!available('probeProxy')) { notify('actionError', { message: t('unavailable') }, true); return; }
    const status = $('#bypass-probe-status');
    if (status) { status.className = 'small wide muted'; status.textContent = t('bypassProbeRunning'); }
    const result = await call('probeProxy', url);
    renderProbeResult(result);
  }
  function renderLanguage({ initial = false } = {}) {
    document.documentElement.lang = state.language;
    translate();
    $('#language').value = $('#editor-language').value = state.language;
    $('#app-version').textContent = state.version ? `v${state.version}` : '';
    document.title = `AGAVA · ${state.version}`;
    $('#supported-version').textContent = state.supportedVersion || '—';
    $('#dialog-title').textContent = t(state.editing ? 'editProvider' : 'addProvider');
    updateDraftStatus(); updateKeyHelp(); renderPresetOptions(); updateModelHeadings();
    renderNotice(); renderFormError(); renderProfiles();
    fillPresetOptions($('#system-prompt-preset-select'), { includeInherit: true });
    fillPresetOptions($('#google-prompt-preset'), { includeCustom: true });
    fillPresetOptions($('#google-prompt-default-preset'), { includeCustom: false });
    fillPresetOptions($('#global-prompt-preset'), { includeCustom: true });
    renderGlobalPrompt(); renderHotkey();
    refreshControls(); lockControls();
    if (!initial) {
      renderDiagnosticSelectors(); renderReport(); renderInspection(); renderPlan(); renderRelays();
      renderCompatibility(); renderLogin(); renderSmartPreview(); renderWatchdog(); renderBackupChain();
      renderBypass(); renderStatus();
    }
  }
  function changeLanguage(value) {
    if (!['ru', 'en'].includes(value) || state.busy) return;
    state.language = value;
    renderLanguage();
    if (!available('setLanguage')) { notify('languageUnavailable'); return; }
    void action(async () => {
      try { await call('setLanguage', value); }
      catch { notify('languageSaveFailed', undefined, true); }
    });
  }
  function selectPage(page, focus = false) {
    if ($('#profile-dialog')?.open) return;
    for (const nav of $$('.nav')) {
      nav.classList.toggle('active', nav.dataset.page === page);
      if (nav.dataset.page === page) nav.setAttribute('aria-current', 'page'); else nav.removeAttribute('aria-current');
    }
    for (const name of ['providers', 'diagnostics', 'bypass', 'integration', 'system-prompt', 'status']) {
      const node = $("#" + name + "-page");
      if (node) node.hidden = page !== name;
    }
    if (focus) {
      const title = $("#" + page + "-title"); if (title) { title.tabIndex = -1; title.focus(); }
    }
    if (page === 'status') void refreshStatus();
    if (page === 'bypass') void refreshStatus();
  }
  function setupTabs(selector, panels, onSelect) {
    const tabs = $$(selector);
    const select = (tab, focus) => {
      for (const item of tabs) {
        const active = item === tab;
        item.setAttribute('aria-selected', String(active)); item.tabIndex = active ? 0 : -1;
        $(`#${item.getAttribute('aria-controls')}`).hidden = !active;
      }
      if (focus) tab.focus();
      if (onSelect) onSelect(tab);
    };
    for (const tab of tabs) {
      tab.addEventListener('click', () => select(tab, false));
      tab.addEventListener('keydown', event => {
        let index = tabs.indexOf(tab);
        if (event.key === 'ArrowRight') index = (index + 1) % tabs.length;
        else if (event.key === 'ArrowLeft') index = (index + tabs.length - 1) % tabs.length;
        else if (event.key === 'Home') index = 0;
        else if (event.key === 'End') index = tabs.length - 1;
        else return;
        event.preventDefault(); select(tabs[index], true);
      });
    }
    return name => select(tabs.find(tab => tab.getAttribute('aria-controls') === `${panels}${name}`) || tabs[0], false);
  }
  const selectEditorTab = setupTabs('[data-editor-tab]', 'editor-');
  setupTabs('[data-integration-tab]', 'panel-');
  function markDirty() {
    state.dirty = true; updateDraftStatus();
  }
  function updateDraftStatus() { $('#draft-status').textContent = t(state.dirty ? 'draftDirty' : 'draftClean'); }
  function updateKeyHelp() {
    $('#api-key').placeholder = t(state.editing?.hasCredentials || state.editing?.keyHint ? 'keyKeepPlaceholder' : 'keyNewPlaceholder');
    $('#key-help').textContent = t(state.editing?.hasCredentials || state.editing?.keyHint ? 'keyKeepHelp' : 'keyNewHelp');
  }
  function updateModelHeadings() {
    $$('.model-form').forEach((row, index) => { row.querySelector('[data-model-heading]').textContent = t('modelNumber', { number: index + 1 }); });
  }
  function renderModelNote(row) {
    const note = row.querySelector('.model-note');
    if (!row._suggestion) { note.textContent = t(row.dataset.resolved === 'true' ? 'resolvedModelValues' : row.dataset.existing === 'true' ? 'savedModelNote' : 'modelSuggestion'); return; }
    const suggestion = row._suggestion;
    note.textContent = `${t(suggestion.source === 'family' ? 'sourceFamily' : 'sourceGeneric')} ${localized(suggestion, 'note')}`;
  }
  function syncAdvancedParameters(row) {
    const toggle = row.querySelector('.advanced-parameters');
    const show = toggle ? toggle.checked === true : false;
    for (const selector of ['.temperature-field', '.top-p-field']) {
      const field = row.querySelector(selector);
      if (field) field.hidden = !show;
    }
  }
  function writeModel(row, input) {
    const model = H.modelValues(input);
    row.dataset.id = model.id || '';
    row.dataset.presetId = model.presetId || '';
    row._legacyCompaction = { earlyCompaction: model.earlyCompaction, compactionPercent: model.compactionPercent };
    for (const [selector, key] of [['.model-id', 'model'], ['.model-label', 'label'], ['.context-window', 'contextWindow'],
      ['.output-tokens', 'maxOutputTokens'], ['.reasoning-effort', 'reasoningEffort'], ['.token-parameter', 'tokenParameter'],
      ['.parameter-mode', 'parameterMode'], ['.temperature', 'temperature'], ['.top-p', 'topP']]) row.querySelector(selector).value = model[key] ?? '';
    row.querySelector('.supports-images').checked = model.supportsImages === true;
    const hasSampling = (model.temperature !== undefined && model.temperature !== '' && model.temperature !== null) ||
      (model.topP !== undefined && model.topP !== '' && model.topP !== null);
    const advancedToggle = row.querySelector('.advanced-parameters');
    if (advancedToggle) advancedToggle.checked = model.advancedParameters !== undefined ? model.advancedParameters === true : hasSampling;
    syncAdvancedParameters(row);
    const selectedLevels = new Set(H.normalizeThinkingLevels(input?.thinkingLevels ?? model.thinkingLevels, model.supportsThinking === true));
    for (const checkbox of $$('.thinking-level', row)) {
      checkbox.checked = selectedLevels.has(checkbox.value);
    }
    row.querySelector('.model-enabled').checked = model.enabled !== false;
    row.querySelector('.model-preset').value = model.presetId || '';
  }
  function readModel(row) {
    const thinkingLevels = $$('.thinking-level', row).filter(checkbox => checkbox.checked).map(checkbox => checkbox.value);
    const advancedParameters = Boolean(row.querySelector('.advanced-parameters')?.checked);
    return {
      id: row.dataset.id || undefined, model: row.querySelector('.model-id').value.trim(), label: row.querySelector('.model-label').value.trim(),
      contextWindow: row.querySelector('.context-window').value.trim() === '' ? undefined : Number(row.querySelector('.context-window').value),
      maxOutputTokens: row.querySelector('.output-tokens').value.trim() === '' ? undefined : Number(row.querySelector('.output-tokens').value),
      reasoningEffort: row.querySelector('.reasoning-effort').value, tokenParameter: row.querySelector('.token-parameter').value,
      parameterMode: row.querySelector('.parameter-mode').value,
      ...row._legacyCompaction,
      advancedParameters,
      thinkingLevels,
      supportsThinking: thinkingLevels.length >= 2,
      temperature: H.optionalNumber(row.querySelector('.temperature').value, 0, 2), topP: H.optionalNumber(row.querySelector('.top-p').value, 0, 1),
      supportsImages: row.querySelector('.supports-images').checked, enabled: row.querySelector('.model-enabled').checked,
      presetId: row.dataset.presetId || undefined,
    };
  }
  function addModel(model = {}, existing = false) {
    const row = $('#model-template').content.firstElementChild.cloneNode(true);
    row.dataset.existing = String(existing);
    writeModel(row, model); translate(row);
    const advancedToggle = row.querySelector('.advanced-parameters');
    if (advancedToggle) advancedToggle.addEventListener('change', () => { syncAdvancedParameters(row); markDirty(); });
    for (const checkbox of $$('.thinking-level', row)) {
      checkbox.addEventListener('change', () => markDirty());
    }
    row.querySelector('.remove-model').addEventListener('click', () => {
      if (state.busy) return;
      if ($$('.model-form').length < 2) { showFormError(['atLeastOneModel']); return; }
      if (!window.confirm(t('removeModelConfirm'))) return;
      row.remove(); updateModelHeadings(); markDirty();
    });
    row.querySelector('.autofill-model').addEventListener('click', () => void action(async () => {
      const id = row.querySelector('.model-id').value.trim();
      if (!id) { showFormError(['chooseModelId']); return; }
      if (!window.confirm(t('autofillConfirm'))) return;
      const suggestion = await call('modelDefaults', id, $('#api-mode').value);
      if (!suggestion?.values) throw new Error(t('unavailable'));
      const current = readModel(row);
      const values = H.modelValues(suggestion.values);
      writeModel(row, { ...values, id: current.id, model: current.model, label: current.label, enabled: current.enabled,
        earlyCompaction: current.earlyCompaction, compactionPercent: current.compactionPercent,
        advancedParameters: current.advancedParameters, thinkingLevels: current.thinkingLevels,
        supportsThinking: current.supportsThinking, presetId: undefined });
      row._suggestion = suggestion; renderModelNote(row); row.querySelector('details').open = true; markDirty();
    }, true));
    row.querySelector('.apply-model-preset').addEventListener('click', () => void action(async () => {
      const current = readModel(row);
      const mode = row.querySelector('.model-preset').value;
      if (!current.model) { showFormError(['chooseModelId']); return; }
      if (!mode) { showFormError(['chooseModeError']); return; }
      if (!window.confirm(t('modeConfirm', { mode: t(mode === 'provider-default' ? 'providerDefault' : mode) }))) return;
      const resolved = await call('applyModelPreset', mode, H.modelInput(current), $('#api-mode').value);
      writeModel(row, { ...H.modelValues(resolved), id: current.id, model: current.model, label: current.label, enabled: current.enabled,
        earlyCompaction: current.earlyCompaction, compactionPercent: current.compactionPercent,
        advancedParameters: current.advancedParameters, thinkingLevels: current.thinkingLevels,
        supportsThinking: current.supportsThinking });
      row._suggestion = null; row.dataset.resolved = 'true'; renderModelNote(row); row.querySelector('details').open = true; markDirty();
      notify('appliedModelMode');
    }, true));
    $('#model-fields').append(row);
    updateModelHeadings(); renderModelNote(row); refreshControls(); lockControls();
    return row;
  }
  function populateFields(profile, preserveIds = false) {
    const ids = preserveIds ? $$('.model-form').map(row => row.dataset.id) : [];
    $('#provider-name').value = profile.name || '';
    $('#base-url').value = profile.baseUrl || '';
    $('#api-mode').value = profile.apiMode || 'chat';
    $('#timeout').value = (profile.timeoutMs ?? 180000) / 1000;
    $('#profile-enabled').checked = profile.enabled !== false;
    $('#opencode-profile').checked = profile.spoofOpenCode === true;
    const relay = H.relayInput(profile.relay);
    $('#relay-enabled').checked = relay.enabled;
    $('#relay-proxy-mode').value = relay.proxyMode;
    $('#relay-proxy-url').value = relay.proxyUrl;
    $('#relay-timeout').value = relay.timeoutMs / 1000;
    $('#relay-force-stream').checked = relay.forceStream;
    $('#relay-filter-placeholders').checked = relay.filterPlaceholders;
    const prompt = H.systemPromptInput(profile);
    $('#system-prompt-enabled').checked = prompt.systemPromptEnabled;
    $('#system-prompt-mode').value = prompt.systemPromptMode;
    $('#system-prompt-preset-select').value = prompt.systemPromptPreset;
    $('#system-prompt-text').value = prompt.systemPromptText;
    $('#system-prompt-preserve-ide').checked = prompt.preserveIdeBase;
    $('#system-prompt-capture').checked = prompt.captureSystemPrompt;
    syncSystemPromptOptions();
    syncGooglePromptOptions();
    $('#model-fields').replaceChildren();
    (profile.models?.length ? profile.models : [{}]).forEach((model, index) => addModel({ ...H.modelInput(model),
      id: preserveIds ? ids[index] || undefined : model.id }, Boolean(preserveIds ? ids[index] : model.id)));
    refreshControls();
  }
  function openEditor(profile = null) {
    if (state.busy || $('#profile-dialog').open) return;
    state.editing = profile;
    state.dirty = false; state.smart = null; state.formError = null; state.discovery = [];
        $('#profile-form').reset(); $('#editor-language').value = state.language; $('#preset').value = ''; $('#custom-preset-name').value = '';
    $('#api-key').value = ''; $('#custom-headers').value = ''; $('#clear-key').checked = false;
    populateFields(profile || {}); renderPresetOptions(); updateKeyHelp(); renderSmartPreview(); renderFormError();
    $('#dialog-title').textContent = t(profile ? 'editProvider' : 'addProvider');
    updateDraftStatus(); selectEditorTab('connection');
    $('#profile-dialog').showModal(); $('#provider-name').focus();
  }
  function closeEditor(force = false) {
    if (state.busy && !force) return;
    if (!force && state.dirty && !window.confirm(t('discardConfirm'))) return;
    $('#api-key').value = ''; $('#custom-headers').value = ''; $('#clear-key').checked = false;
    state.editing = null; state.dirty = false; state.smart = null;
    $('#profile-dialog').close();
  }
  function readDraft(secrets = true) {
    const draft = {
      id: state.editing?.id, revision: state.editing?.revision,
      name: $('#provider-name').value.trim(), baseUrl: $('#base-url').value.trim(), apiMode: $('#api-mode').value,
      enabled: $('#profile-enabled').checked, timeoutMs: Math.round(Number($('#timeout').value) * 1000),
      spoofOpenCode: $('#opencode-profile').checked,
      models: $$('.model-form').map(readModel),
      relay: { enabled: $('#relay-enabled').checked, proxyMode: $('#relay-proxy-mode').value,
        proxyUrl: $('#relay-proxy-url').value.trim(), timeoutMs: Math.round(Number($('#relay-timeout').value) * 1000),
        forceStream: $('#relay-force-stream').checked, filterPlaceholders: $('#relay-filter-placeholders').checked },
      systemPromptEnabled: $('#system-prompt-enabled').checked,
      systemPromptMode: $('#system-prompt-mode').value,
      systemPromptPreset: $('#system-prompt-preset-select').value,
      systemPromptText: $('#system-prompt-text').value,
      preserveIdeBase: $('#system-prompt-preserve-ide').checked,
      preserveIdeContext: $('#system-prompt-preserve-ide').checked,
      captureSystemPrompt: $('#system-prompt-capture').checked,
    };
    if (secrets) {
      draft.apiKey = $('#api-key').value;
      draft.clearKey = $('#clear-key').checked;
      const text = $('#custom-headers').value.trim();
      if (text) {
        try {
          const headers = JSON.parse(text);
          if (!headers || typeof headers !== 'object' || Array.isArray(headers) || Object.entries(headers).some(([key, value]) =>
            !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key) || /^(host|content-length|connection|transfer-encoding|cookie|set-cookie|user-agent|x-client-.*|proxy-.*)$/i.test(key) ||
            typeof value !== 'string' || /[\r\n]/.test(value))) throw new Error();
          draft.headers = headers;
        } catch { throw new Error(t('headersInvalid')); }
      }
    }
    return draft;
  }
  function showFormError(keys, values) {
    state.formError = { keys, values }; renderFormError();
    $('#form-error').focus();
  }
  function renderFormError() {
    const node = $('#form-error'); node.hidden = !state.formError;
    node.textContent = state.formError ? state.formError.keys.map(key => t(key, state.formError.values)).join('\n') : '';
  }
  function validatedDraft(secrets = true) {
    let draft;
    try { draft = readDraft(secrets); }
    catch (error) {
      if (error instanceof RangeError) showFormError(['samplingInvalid']);
      else showFormError(['actionError'], { message: safeMessage(error.message) });
      return null;
    }
    const errors = H.validateDraft(draft);
    if (errors.length) { showFormError(errors); return null; }
    const invalid = $$('#profile-form input, #profile-form select, #profile-form textarea').find(node => !node.checkValidity());
    if (invalid) {
      const panel = invalid.closest('[role="tabpanel"]');
      if (panel) selectEditorTab(panel.id.replace('editor-', ''));
      showFormError(['invalidForm']); invalid.focus(); invalid.reportValidity(); return null;
    }
    return draft;
  }
  function renderPresetOptions() {
    const select = $('#preset'); const previous = select.value;
    select.replaceChildren(option('', t('presetChoose'))); state.presetMap.clear();
    for (const [kind, items, key] of [['builtin', state.providerPresets, 'builtinPresets'], ['custom', state.customPresets, 'customPresets']]) {
      if (!items.length) continue;
      const group = element('optgroup'); group.label = t(key);
      for (const preset of items) {
        const value = `${kind}:${preset.id}`; state.presetMap.set(value, { kind, preset });
        group.append(option(value, localized(preset)));
      }
      select.append(group);
    }
    select.value = state.presetMap.has(previous) ? previous : '';
    renderPresetDescription(); lockControls();
  }
  function renderPresetDescription() {
    const entry = state.presetMap.get($('#preset').value);
    $('#preset-description').textContent = entry ? (entry.kind === 'custom' ? t('customPresetDescription') : localized(entry.preset, 'description')) :
      (state.providerPresets.length ? t('autofillHelp') : t('presetUnavailable'));
    refreshControls();
  }
  async function discoverModels() {
    if (!state.editing) { showFormError(['discoverSaveFirst']); return; }
    if (!window.confirm(t('discoverConfirm'))) return;
    notify('discovering');
    const result = await call('listModels', state.editing.id);
    state.discovery = H.normalizeDiscovered(result?.models || result);
    const select = $('#discovered-model-select'); const list = $('#discovered-models');
    select.replaceChildren(...state.discovery.map(model => option(model.id, model.id)));
    list.replaceChildren(...state.discovery.map(model => option(model.id, model.id)));
    $('#discovery-panel').hidden = !state.discovery.length;
    $('#discovery-note').textContent = t('discovered', { count: state.discovery.length });
    notify(state.discovery.length ? 'discovered' : 'discoveryEmpty', { count: state.discovery.length });
    selectEditorTab('models'); lockControls();
  }
  function renderSmartPreview() {
    const panel = $('#smart-preview'); panel.hidden = !state.smart;
    if (!state.smart) return;
    const content = $('#smart-preview-content'); content.replaceChildren();
    for (const suggestion of state.smart.result.suggestions || []) {
      content.append(element('h4', '', localized(suggestion, 'title')), element('p', 'small', localized(suggestion, 'detail')));
    }
    for (const warning of state.smart.result.warnings || []) content.append(element('p', 'warning-text small', localized(warning, 'message')));
    content.append(element('pre', 'settings-preview', JSON.stringify(H.presetProfile(state.smart.proposed), null, 2)));
  }
  function renderDiagnosticSelectors() {
    const select = $('#diagnostic-provider'); const old = select.value;
    const modelId = $('#diagnostic-model').value;
    select.replaceChildren(...state.profiles.map(profile => option(profile.id, `${profile.name}${profile.enabled === false ? ` · ${t('disabled')}` : ''}`)));
    if (!state.profiles.length) select.append(option('', t('noProviders')));
    if (state.profiles.some(profile => profile.id === old)) select.value = old;
    renderDiagnosticModels(modelId); lockControls();
  }
  function renderDiagnosticModels(preferred) {
    const select = $('#diagnostic-model'); const old = preferred || select.value;
    const profile = state.profiles.find(item => item.id === $('#diagnostic-provider').value);
    const models = profile?.models || [];
    select.replaceChildren(...models.map(model => option(model.id, `${model.label || model.model} · ${model.model}${model.enabled === false ? ` · ${t('disabled')}` : ''}`)));
    if (!models.length) select.append(option('', t('noModels')));
    if (models.some(model => model.id === old)) select.value = old;
    refreshControls(); lockControls();
  }
  function checkLabel(check) {
    const key = { text: 'checkTextName', tools: 'checkToolName', tool: 'checkToolName', sequence: 'checkSequenceName',
      'text response': 'checkTextName', 'tool call': 'checkToolName', 'follow-up answer': 'checkSequenceName', input: 'checkInputName' }[check.name.toLowerCase()];
    return key ? t(key) : safeMessage(check.name);
  }
  function categoryLabel(value) {
    const key = /auth|access|forbidden|credential/.test(value) ? 'categoryAuth' : /rate|quota/.test(value) ? 'categoryRate' :
      /timeout/.test(value) ? 'categoryTimeout' : /network|connect/.test(value) ? 'categoryNetwork' :
        /config/.test(value) ? 'categoryConfiguration' : /protocol|format|response/.test(value) ? 'categoryProtocol' : 'categoryOther';
    return t(key);
  }
  function reportText(value) { return I.diagnosticText(state.language, String(value || '')); }
  function renderReport() {
    const panel = $('#diagnostic-report'); panel.replaceChildren();
    if (!state.report) { panel.append(element('p', '', t('noReport'))); return; }
    const saved = state.report;
    panel.append(element('p', 'small muted', t('diagnosticSelection', { name: saved.name,
      kind: t(`${saved.kind}Check`), time: new Intl.DateTimeFormat(state.language, { dateStyle: 'short', timeStyle: 'medium' }).format(saved.time) })));
    if (saved.running) { panel.append(element('h2', 'spaced', t('diagnosticRunning'))); return; }
    if (saved.error) { panel.append(element('h2', 'error-text spaced', t('diagnosticFail')), element('p', '', t('reportFailedRequest'))); return; }
    const report = H.reportView(saved.data);
    if (report.canceled) {
      panel.append(element('h2', 'spaced', t('diagnosticCanceled')), element('p', '', t('diagnosticCanceledHelp')));
      return;
    }
    if (report.legacy) { panel.append(element('p', 'warning-text spaced', t('diagnosticLegacy'))); return; }
    const passed = report.ok && report.checks.length > 0 && report.checks.every(check => check.ok);
    panel.append(element('h2', `${passed ? 'success-text' : 'error-text'} spaced`, t(passed ? 'diagnosticPass' : 'diagnosticFail')));
    if (report.summary) panel.append(element('p', '', safeMessage(reportText(report.summary))));
    if (!report.checks.length) { panel.append(element('p', 'warning-text', t('reportIncomplete'))); return; }
    const wrap = element('div', 'table-scroll');
    const table = element('table', 'diagnostic-table');
    const head = element('thead'); const headings = element('tr');
    for (const key of ['reportName', 'reportResult', 'reportDetails', 'reportTiming']) { const th = element('th', '', t(key)); th.scope = 'col'; headings.append(th); }
    head.append(headings); table.append(head);
    const body = element('tbody');
    for (const check of report.checks) {
      const row = element('tr'); row.append(element('td', '', checkLabel(check)), element('td', check.ok ? 'success-text' : 'error-text', t(check.ok ? 'checkPassed' : 'checkFailed')));
      const detail = element('td');
      if (check.status !== undefined) detail.append(element('span', 'pill', `HTTP ${check.status}`));
      if (check.category) detail.append(element('p', 'small', `${t('reportCategory')}: ${categoryLabel(check.category)}`));
      detail.append(element('p', 'small', safeMessage(reportText(check.message))));
      if (check.detail) {
        const block = element('pre', 'diagnostic-detail', safeMessage(check.detail));
        block.setAttribute('aria-label', t('diagnosticProviderError'));
        detail.append(block);
      }
      row.append(detail, element('td', 'nowrap', check.durationMs === undefined ? '—' : t('milliseconds', { value: check.durationMs })));
      body.append(row);
    }
    table.append(body); wrap.append(table); panel.append(wrap);
  }
  function stateLabel(value) {
    return t({ current: 'stateCurrent', upgradable: 'stateUpgradable', replaced: 'stateReplaced', notInstalled: 'stateNotInstalled',
      unsupported: 'stateUnsupported', unreadable: 'stateUnreadable' }[value] || 'stateUnsupported');
  }
  function renderCaution() {
    const box = $('#version-caution');
    const checkbox = $('#caution-confirm');
    const info = state.inspection;
    const untested = Boolean(info && info.supported === true && info.untestedVersion === true);
    if (!box || !checkbox) return;
    box.hidden = !untested;
    if (!untested) {
      state.cautionConfirmed = false;
      state.cautionKey = '';
      checkbox.checked = false;
      checkbox.disabled = true;
      return;
    }
    const key = `${$('#install-dir').value.trim()}|${info.version || ''}`;
    if (state.cautionKey !== key) {
      state.cautionKey = key;
      state.cautionConfirmed = false;
    }
    $('#version-caution-text').textContent = t('cautionMessage', {
      version: info.version || '—',
      verified: state.supportedVersion || '2.39.0 / 2.41.1',
    });
    $('#caution-confirm-label').textContent = t('cautionConfirm', { version: info.version || '—' });
    checkbox.checked = state.cautionConfirmed;
    checkbox.disabled = state.busy;
  }
  function renderInspection() {
    const info = state.inspection;
    renderCaution();
    if (!info) { $('#install-status').textContent = t('inspectFirst'); return; }
    const compatText = info.supported
      ? (info.verifiedVersion === true ? t('stateVerified') : info.untestedVersion ? t('stateUntested') : t('supported'))
      : `${t('unsupported')}${info.layoutError ? `\n${t('unsupportedLayout', { reason: info.layoutError })}` : ''}`;
    $('#install-status').textContent = `Antigravity ${info.version || '—'} · ${compatText}\n` +
      `${t(info.installed ? 'bridgeInstalled' : 'bridgeNotInstalled', { version: info.bridgeVersion || '—' })}\n` +
      `${t('statusLabel')}: ${stateLabel(info.state)}\n` +
      `${t(info.running === false ? 'appClosed' : 'appRunning')}${info.canUpgrade ? `\n${t('upgradeAvailable')}` : ''}`;
  }
  function renderPlan() {
    const panel = $('#plan'); panel.hidden = !state.plan;
    if (!state.plan) return;
    const plan = state.plan;
    panel.textContent = `${t('preparedVersion', { version: plan.version })}\n${plan.directory || ''}\n\n${t('preparedEntries')}\n${(plan.files || []).join('\n')}\n\n${t('sourceHash')} ${plan.sourceSha256 || '—'}\n${t('stagedHash')} ${plan.stagedSha256 || '—'}`;
  }
  function renderWatchdog() {
    const toggle = $('#integration-auto-update');
    const status = $('#watchdog-status');
    if (!toggle || !status) return;
    toggle.checked = state.integrationAutoUpdate === true;
    toggle.disabled = !available('setIntegrationAutoUpdate') || state.busy;
    const event = state.watchdogEvent;
    if (event && typeof event === 'object' && typeof event.type === 'string') {
      const messages = {
        reapplied: ['autoUpdateReapplied', { version: event.version || '—' }],
        'update-detected': ['autoUpdateWaiting', {}],
        current: ['autoUpdateCurrent', {}],
        warning: ['autoUpdateUnsupported', {}],
        error: ['autoUpdateFailed', {}],
      };
      const entry = messages[event.type];
      if (entry) {
        const detail = event.type === 'error' && event.message ? ` ${safeMessage(event.message)}` : '';
        status.textContent = `${t(entry[0], entry[1])}${detail}`;
        return;
      }
    }
    status.textContent = t(state.integrationAutoUpdate ? 'autoUpdateOn' : 'autoUpdateOff');
  }
  function renderBackupChain() {
    const panel = $('#backup-chain');
    if (!panel) return;
    panel.replaceChildren();
    $('#backup-chain').replaceChildren();
    const chain = Array.isArray(state.inspection?.backupChain) ? state.inspection.backupChain : [];
    if (!chain.length) { panel.append(element('p', 'small muted', t('backupNone'))); return; }
    for (const entry of chain) {
      const row = element('div', 'audit-check');
      row.append(element('strong', entry.valid ? '' : 'warning-text', `${entry.id} · ${t(entry.valid ? 'backupValid' : 'backupInvalid')}`));
      row.append(element('p', 'small muted', `${t('backupVersion')}: ${entry.version || '—'} · ${t('backupSourceHash')}: ${entry.sourceSha256 || '—'}`));
      if (entry.error) row.append(element('p', 'small warning-text', safeMessage(entry.error)));
      if (entry.valid && entry.matchesInstalled && available('restoreSelected')) {
        const restoreButton = element('button', 'danger small', t('restoreSelected'));
        restoreButton.type = 'button';
        restoreButton.disabled = !available('restoreSelected') || state.inspection?.running !== false;
        restoreButton.addEventListener('click', () => void action(async () => {
          if (!window.confirm(t('restoreConfirm'))) return;
          const result = await call('restoreSelected', $('#install-dir').value.trim(), entry.id);
          if (!result.canceled) { await inspect(); notify('restored'); }
        }));
        row.append(restoreButton);
      }
      panel.append(row);
    }
  }
  function canPrepare() {
    const info = state.inspection;
    if (!info?.supported) return false;
    if (info.installed && !info.canUpgrade) return false;
    if (info.untestedVersion === true && !state.cautionConfirmed) return false;
    return true;
  }
  function canApply() { return state.prepared && state.preparedDir === $('#install-dir').value.trim() && canPrepare() && state.inspection?.running === false; }
  async function inspect() {
    state.inspection = await call('inspect', $('#install-dir').value.trim()); renderInspection(); refreshControls();
    return state.inspection;
  }
  function invalidatePlan() {
    state.prepared = false; state.preparedDir = ''; state.plan = null; state.inspection = null;
    state.cautionConfirmed = false; state.cautionKey = '';
    renderPlan(); renderInspection(); refreshControls();
  }
  function relayFor(profile) { return state.relays?.find(item => (item.profileId || item.id) === profile.id); }
  function relayRunning(status) { return status?.running === true || ['running', 'listening', 'ready'].includes(status?.state || status?.status); }
  function renderRelays() {
    const panel = $('#relay-statuses'); panel.replaceChildren();
    if (!state.profiles.length) { panel.append(element('p', 'muted', t('relayNoProfiles'))); return; }
    for (const profile of state.profiles) {
      const status = relayFor(profile);
      const row = element('div', 'relay-card');
      const text = element('div', 'grow');
      text.append(element('h3', '', profile.name), element('p', 'small', t(profile.relay?.enabled ? 'relayEnabled' : 'relayOff')));
      // Only display categorical status. Never dump relay URLs, credentials, or unknown error payloads.
      text.append(element('p', 'small muted', t(state.relays === null ? 'relayUnknown' : status?.error || status?.category ? 'relayError' : relayRunning(status) ? 'relayRunning' : 'relayStopped')));
      const actions = element('div', 'button-row');
      const start = button('testRelay', () => void action(async () => {
        if (!window.confirm(t('relayTestConfirm', { name: profile.name }))) return;
        await call('testRelay', profile.id); await refreshRelays(); notify('relayTested');
      }), 'small');
      start.disabled = !available('testRelay') || !profile.relay?.enabled || profile.enabled === false;
      const stop = button('stopRelay', () => void action(async () => {
        if (!window.confirm(t('relayStopConfirm', { name: profile.name }))) return;
        await call('stopRelay', profile.id); await refreshRelays(); notify('relayStopDone');
      }), 'small');
      stop.disabled = !available('stopRelay') || !relayRunning(status);
      actions.append(start, stop); row.append(text, actions); panel.append(row);
    }
    lockControls();
  }
  async function refreshRelays() {
    const statuses = await call('relayStatus');
    state.relays = Array.isArray(statuses) ? statuses : [];
    renderRelays();
  }
  function renderCompatibility() {
    const panel = $('#compatibility-report'); panel.replaceChildren();
    if (!state.compatibility) return;
    panel.append(element('h3', state.compatibility.ok ? 'success-text' : 'warning-text', t(state.compatibility.ok ? 'compatibilityOK' : 'compatibilityWarning')));
    for (const check of state.compatibility.checks || []) {
      const row = element('div', 'audit-check');
      row.append(element('strong', check.status === 'warning' ? 'warning-text' : '', localized(check)), element('p', 'small', localized(check, 'message')));
      panel.append(row);
    }
    for (const note of state.compatibility.notes || []) panel.append(element('p', 'small muted spaced', typeof note === 'string' ? I.noteText(state.language, note) : localized(note, 'message') || localized(note, 'text')));
  }
  function renderLogin() {
    const panel = $('#login-report'); panel.replaceChildren();
    if (!state.login) return;
    panel.append(element('h3', state.login.ok ? 'success-text' : 'warning-text', t(state.login.ok ? 'loginAuditDone' : 'loginAuditWarning')));
    for (const check of state.login.checks || []) {
      const row = element('div', 'audit-check');
      row.append(element('strong', check.status === 'warning' ? 'warning-text' : '', localized(check)), element('p', 'small', localized(check, 'message')));
      panel.append(row);
    }
    const validUrl = H.validateValidationUrl(state.login.validationUrl);
    if (validUrl) {
      const validationUrl = validUrl;
      const box = element('div', 'audit-check');
      box.append(element('strong', '', t('validationUrlTitle')));
      const field = element('input');
      field.type = 'text'; field.readOnly = true; field.value = validationUrl; field.id = 'validation-url-value';
      field.setAttribute('aria-label', t('validationUrlTitle'));
      const controls = element('div', 'button-row');
      controls.append(button('copyValidationUrl', () => void action(async () => {
        try { await navigator.clipboard.writeText(validationUrl); notify('validationUrlCopied'); }
        catch { notify('validationUrlCopyFailed', undefined, true); }
      })), button('openValidationUrl', () => void action(async () => { await call('openValidationUrl', validationUrl); })));
      controls.children[1].disabled = !available('openValidationUrl');
      box.append(field, controls, element('p', 'small muted', t('validationUrlHelp')));
      panel.append(box);
    }
    for (const advice of state.login.actions || []) {
      panel.append(element('h4', '', localized(advice, 'title')), element('p', 'small', localized(advice, 'detail')));
    }
    for (const note of state.login.notes || []) panel.append(element('p', 'small muted spaced', typeof note === 'string' ? I.noteText(state.language, note) : localized(note, 'message') || localized(note, 'text')));
  }
  function syncSystemPromptOptions() {
    const preset = $('#system-prompt-preset-select')?.value || 'inherit';
    const inherit = preset === 'inherit';
    const enabled = $('#system-prompt-enabled')?.checked === true && !inherit;
    const mode = $('#system-prompt-mode')?.value || 'append';
    const container = $('#system-prompt-options');
    if (!container) return;
    container.hidden = !enabled;
    for (const control of $$('input, select, textarea, button', container)) {
      if (state.busy) continue;
      if (control.id === 'open-system-prompt-file') control.disabled = !enabled || !available('openSystemPromptFile');
      else if (control.id === 'open-system-prompt-folder') control.disabled = !enabled || !available('openFolder');
      else if (control.id === 'system-prompt-preset') control.disabled = !enabled || preset === 'custom';
      else if (control.id === 'system-prompt-preserve-ide') {
        if (preset !== 'custom') control.checked = true;
        control.disabled = !enabled || preset !== 'custom' || mode !== 'replace';
      } else control.disabled = !enabled;
    }
  }
  function refreshControls() {
    if ($('#test-provider')) $('#test-provider').disabled = !state.editing?.id || !available('testModel');
    if (state.busy) return;
    for (const [id, method] of [['import-profiles', 'importProfiles'], ['export-profiles', 'exportProfiles'], ['save-preset', 'savePreset'],
      ['refresh-relays', 'relayStatus'], ['open-config', 'openFolder'], ['open-release', 'openFolder'],
      ['open-system-prompt-file', 'openSystemPromptFile'], ['open-system-prompt-folder', 'openFolder'],
      ['smart-setup', 'smartSetup'], ['run-compatibility', 'compatibility'], ['run-login-doctor', 'loginDoctor'], ['open-support', 'openSupport']]) {
      const node = $(`#${id}`); if (!node) continue; node.disabled = !available(method); node.title = available(method) ? '' : t('unavailable');
    }
    syncSystemPromptOptions();
    syncGooglePromptOptions();
    const entry = state.presetMap.get($('#preset')?.value || '');
    if ($('#apply-provider-preset')) $('#apply-provider-preset').disabled = !entry;
    if ($('#remove-preset')) $('#remove-preset').disabled = entry?.kind !== 'custom' || !available('removePreset');
    if ($('#discover-models')) $('#discover-models').disabled = !state.editing || !available('listModels');
    if ($('#run-diagnostics')) $('#run-diagnostics').disabled = !$('#diagnostic-model')?.value || !available('testModel');
    if ($('#clear-report')) $('#clear-report').disabled = !state.report;
    if ($('#relay-proxy-url')) $('#relay-proxy-url').disabled = $('#relay-proxy-mode')?.value !== 'custom';
    if ($('#prepare')) $('#prepare').disabled = !available('prepare') || !canPrepare();
    if ($('#apply')) $('#apply').disabled = !available('apply') || !canApply();
    if ($('#restore')) $('#restore').disabled = !available('restore') || !state.inspection?.installed || state.inspection?.running !== false;
    if ($('#integration-auto-update')) $('#integration-auto-update').disabled = !available('setIntegrationAutoUpdate') || state.busy;
    if ($('#prune-backups')) $('#prune-backups').disabled = !available('pruneBackups') || !(state.inspection?.backupChain || []).length;
    for (const row of $$('.model-form')) {
      if (row.querySelector('.autofill-model')) row.querySelector('.autofill-model').disabled = !available('modelDefaults');
      if (row.querySelector('.apply-model-preset')) row.querySelector('.apply-model-preset').disabled = !available('applyModelPreset');
    }
    const hotkeySelect = $('#hotkey-select');
    if (hotkeySelect) hotkeySelect.disabled = !available('setHotkey') || state.busy;
  }
  for (const nav of $$('.nav')) nav.addEventListener('click', () => {
    if (state.busy) return;
    selectPage(nav.dataset.page, true);
    if (nav.dataset.page === 'integration' && $('#install-dir').value.trim()) void action(inspect);
  });
  $('#bypass-proxy-enabled').addEventListener('change', () => {
    const enabled = $('#bypass-proxy-enabled').checked;
    if (enabled && !$('#bypass-proxy-url').value.trim()) {
      // Do not write an incomplete custom-proxy config; show the fields instead.
      syncBypassOptions();
      return;
    }
    syncBypassOptions();
    void saveBypass();
  });
  $('#bypass-proxy-mode').addEventListener('change', () => {
    const enabled = $('#bypass-proxy-enabled').checked;
    const mode = $('#bypass-proxy-mode').value;
    syncBypassOptions();
    if (enabled && mode === 'custom' && !$('#bypass-proxy-url').value.trim()) return;
    void saveBypass();
  });
  $('#bypass-proxy-url').addEventListener('change', () => void saveBypass());
  $('#bypass-inject-env').addEventListener('change', () => void saveBypass());
  $('#bypass-strict').addEventListener('change', () => void saveBypass());
  $('#bypass-probe-proxy').addEventListener('click', () => void action(probeBypassProxy));
  $('#language').addEventListener('change', event => changeLanguage(event.target.value));
  $('#editor-language').addEventListener('change', event => changeLanguage(event.target.value));
  $('#profile-search').addEventListener('input', () => renderProfiles());
  $('#clear-filters').addEventListener('click', () => { $('#profile-search').value = ''; renderProfiles(); });
  $('#add-profile').addEventListener('click', () => openEditor());
  $('#empty-add').addEventListener('click', () => openEditor());
  $('#close-dialog').addEventListener('click', () => closeEditor());
  $('#cancel-editor').addEventListener('click', () => closeEditor());
  $('#test-provider')?.addEventListener('click',() => {
    const id = state.editing?.id; if (!id) return;
    closeEditor(); if ($('#profile-dialog').open) return;
    selectPage('diagnostics'); $('#diagnostic-provider').value = id; renderDiagnosticModels();
  });
  const windowClose = $('#window-close');
  if (windowClose) windowClose.addEventListener('click', () => {
    if (state.busy) return;
    const closeMethod = available('closeWindow') ? 'closeWindow' : null;
    if (!closeMethod) return;
    void call(closeMethod).catch(() => {});
  });
  $('#profile-dialog').addEventListener('cancel', event => { event.preventDefault(); closeEditor(); });
  $('#profile-form').addEventListener('input', event => {
    if (state.busy || ['editor-language', 'preset', 'custom-preset-name'].includes(event.target.id) || event.target.matches('.model-preset')) return;
    const row = event.target.closest('.model-form');
    if (row && !event.target.matches('.model-label, .model-enabled')) { row.dataset.presetId = ''; row.dataset.resolved = ''; row._suggestion = null; renderModelNote(row); }
    markDirty(); refreshControls();
  });
  $('#profile-form').addEventListener('change', event => {
    if (['relay-proxy-mode', 'system-prompt-enabled', 'system-prompt-mode'].includes(event.target.id)) refreshControls();
    if (event.target.id === 'system-prompt-preset-select') {
      const preset = event.target.value;
      if (preset !== 'custom') {
        $('#system-prompt-text').value = H.systemPromptPresetText(preset);
        $('#system-prompt-preserve-ide').checked = true;
      }
      markDirty(); refreshControls();
    }
  });
  $('#system-prompt-preset').addEventListener('click', () => {
    if (state.busy) return;
    const preset = $('#system-prompt-preset-select').value;
    if (preset === 'custom') { showFormError(['systemPromptPresetCustomError']); return; }
    $('#system-prompt-text').value = H.systemPromptPresetText(preset);
    markDirty(); refreshControls(); notify('systemPromptPresetApplied');
  });
  $('#open-system-prompt-file').addEventListener('click', () => void action(() => call('openSystemPromptFile'), true));
  $('#open-system-prompt-folder').addEventListener('click', () => void action(() => call('openFolder', 'config'), true));
  if ($('#save-google-prompt')) $('#save-google-prompt').addEventListener('click', () => void action(() => saveGooglePrompt(true)));
  if ($('#save-global-prompt')) $('#save-global-prompt').addEventListener('click', () => void action(async () => {
    if (!available('saveSystemPrompt')) { notify('actionError', { message: t('unavailable') }, true); return; }
    const current = state.systemPrompt || {};
    const incoming = {
      ...current,
      enabled: $('#global-prompt-enabled') ? $('#global-prompt-enabled').checked : current.enabled === true,
      mode: ['append', 'prepend', 'replace'].includes($('#global-prompt-mode')?.value) ? $('#global-prompt-mode').value : 'replace',
      preset: $('#global-prompt-preset')?.value || 'opencode',
      text: $('#global-prompt-text')?.value || '',
      preserveIdeBase: ($('#global-prompt-preset')?.value || 'opencode') === 'custom' && $('#global-prompt-preserve')
        ? $('#global-prompt-preserve').checked
        : true,
      googleEnabled: current.googleEnabled === true,
      googleMode: current.googleMode || 'replace',
      googlePreset: current.googlePreset || 'opencode',
      googleText: typeof current.googleText === 'string' ? current.googleText : '',
      googlePreserveIdeBase: current.googlePreserveIdeBase !== false,
      capture: current.capture === true,
    };
    state.systemPrompt = await call('saveSystemPrompt', incoming);
    renderGlobalPrompt();
    notify('globalSaved');
  }));
  $('#global-prompt-enabled')?.addEventListener('change', syncGlobalPromptOptions);
  $('#global-prompt-mode')?.addEventListener('change', syncGlobalPromptOptions);
  $('#global-prompt-preset')?.addEventListener('change', event => {
    const preset = event.target.value;
    if (preset !== 'custom') {
      const text = $('#global-prompt-text');
      if (text) text.value = H.systemPromptPresetText(preset);
      if ($('#global-prompt-preserve')) $('#global-prompt-preserve').checked = true;
    }
    syncGlobalPromptOptions();
  });
  if ($('#open-global-prompt-file')) $('#open-global-prompt-file').addEventListener('click', () => void action(() => call('openSystemPromptFile'), true));
  if ($('#status-refresh')) $('#status-refresh').addEventListener('click', () => void action(refreshStatus));
  if ($('#status-open-data')) $('#status-open-data').addEventListener('click', () => void action(() => call('openFolder', 'data')));
  if ($('#open-logs-folder')) $('#open-logs-folder').addEventListener('click', () => void action(() => call('openFolder', 'logs')));
  if ($('#hotkey-select')) $('#hotkey-select').addEventListener('change', event => void action(() => changeHotkey(event.target.value)));
  if ($('#status-debug-toggle')) $('#status-debug-toggle').addEventListener('change', event => void action(async () => {
    if (!available('setDebugLogging')) { notify('actionError', { message: t('unavailable') }, true); return; }
    state.debugStatus = await call('setDebugLogging', event.target.checked === true);
    state.status = { ...(state.status || {}), ...state.debugStatus };
    renderStatus(); notify('debugSaved');
  }));
  if ($('#clear-logs')) $('#clear-logs').addEventListener('click', () => void action(async () => {
    if (!window.confirm(t('clearLogs') + '?')) return;
    state.debugStatus = await call('clearLogs');
    state.status = { ...(state.status || {}), ...state.debugStatus };
    renderStatus(); notify('logsCleared');
  }));
  for (const id of ['restart-antigravity-status', 'restart-antigravity-bypass']) {
    const node = $(`#${id}`);
    if (node) node.addEventListener('click', () => void action(async () => {
      if (!window.confirm(t('restartConfirm'))) return;
      await call('restartAntigravity');
    }));
  }
  $('#google-prompt-enabled').addEventListener('change', () => { syncGooglePromptOptions(); void saveGooglePrompt(); });
  $('#google-prompt-mode').addEventListener('change', () => { syncGooglePromptOptions(); void saveGooglePrompt(); });
  $('#google-prompt-preset').addEventListener('change', event => {
    const preset = event.target.value;
    if (preset !== 'custom') {
      $('#google-prompt-text').value = H.systemPromptPresetText(preset);
      $('#google-prompt-preserve').checked = true;
    }
    syncGooglePromptOptions();
    void saveGooglePrompt();
  });
  $('#google-prompt-apply-preset').addEventListener('click', () => {
    const preset = $('#google-prompt-preset').value;
    if (preset === 'custom') { notify('systemPromptPresetCustomError', undefined, true); return; }
    $('#google-prompt-text').value = H.systemPromptPresetText(preset);
    syncGooglePromptOptions();
    void saveGooglePrompt();
    notify('systemPromptPresetApplied');
  });
  $('#google-prompt-text').addEventListener('input', () => { /* saved on blur/change */ });
  $('#google-prompt-text').addEventListener('change', () => void saveGooglePrompt());
  $('#google-prompt-default-preset').addEventListener('change', event => {
    const preset = event.target.value;
    if (preset !== 'custom') {
      $('#google-prompt-preset').value = preset;
      $('#google-prompt-text').value = H.systemPromptPresetText(preset);
      $('#google-prompt-preserve').checked = true;
    }
    syncGooglePromptOptions();
    void saveGooglePrompt();
  });
  $('#google-prompt-preserve').addEventListener('change', () => void saveGooglePrompt());
  $('#google-prompt-capture').addEventListener('change', () => void saveGooglePrompt());
  $('#google-open-prompt-file').addEventListener('click', () => void action(() => call('openSystemPromptFile')));
  $('#google-open-prompt-folder').addEventListener('click', () => void action(() => call('openFolder', 'config')));
  $('#caution-confirm').addEventListener('change', event => {
    state.cautionConfirmed = event.target.checked === true;
    refreshControls();
  });
  $('#add-model').addEventListener('click', () => { if (state.busy) return; const row = addModel(); markDirty(); row.querySelector('.model-id').focus(); });
  $('#preset').addEventListener('change', renderPresetDescription);
  $('#apply-provider-preset').addEventListener('click', () => {
    if (state.busy) return;
    const entry = state.presetMap.get($('#preset').value);
    if (!entry || !window.confirm(t('applyPresetConfirm', { name: localized(entry.preset) }))) return;
    const profile = H.presetProfile(entry.kind === 'custom' ? entry.preset.profile || {} : entry.preset);
    populateFields(profile, true); markDirty(); state.smart = null; renderSmartPreview(); notify('presetApplied');
  });
  $('#save-preset').addEventListener('click', () => void action(async () => {
    const name = $('#custom-preset-name').value.trim();
    if (!name) { showFormError(['presetNameRequired']); return; }
    const draft = validatedDraft(false); if (!draft) return;
    state.customPresets = await call('savePreset', { name, profile: H.presetProfile(draft) });
    renderPresetOptions(); notify('presetSaved');
  }, true));
  $('#remove-preset').addEventListener('click', () => void action(async () => {
    const entry = state.presetMap.get($('#preset').value);
    if (entry?.kind !== 'custom' || !window.confirm(t('presetRemoveConfirm', { name: localized(entry.preset) }))) return;
    state.customPresets = await call('removePreset', entry.preset.id); renderPresetOptions(); notify('presetRemoved');
  }, true));
  $('#discover-models').addEventListener('click', () => void action(discoverModels, true));
  $('#add-discovered').addEventListener('click', () => void action(async () => {
    const id = $('#discovered-model-select').value;
    if (!id) return;
    if ($$('.model-form').some(row => row.querySelector('.model-id').value.trim() === id)) { showFormError(['alreadyModel']); return; }
    const suggestion = available('modelDefaults') ? await call('modelDefaults', id, $('#api-mode').value) : null;
    const row = addModel({ ...H.modelValues(suggestion?.values), model: id, label: id });
    row._suggestion = suggestion; renderModelNote(row); markDirty();
  }, true));
  $('#smart-setup').addEventListener('click', () => void action(async () => {
    const draft = readDraft(false);
    const result = await call('smartSetup', H.presetProfile(draft));
    if (!result?.profile) throw new Error(t('unavailable'));
    const proposed = H.presetProfile(result.profile);
    // Manual model values are authoritative even if an older smart helper proposes replacements.
    proposed.models = proposed.models.map((model, index) => {
      const current = draft.models.find(item => item.model === model.model) || draft.models[index];
      return current?.parameterMode === 'manual' ? H.modelInput(current, false) : model;
    });
    state.smart = { result, proposed, snapshot: JSON.stringify(H.presetProfile(draft)) };
    renderSmartPreview();
  }, true));
  $('#apply-smart-setup').addEventListener('click', () => {
    if (state.busy || !state.smart) return;
    let current;
    try { current = JSON.stringify(H.presetProfile(readDraft(false))); } catch { showFormError(['smartStale']); return; }
    if (current !== state.smart.snapshot) { showFormError(['smartStale']); return; }
    if (!window.confirm(t('smartConfirm'))) return;
    populateFields(state.smart.proposed, true); state.smart = null; renderSmartPreview(); markDirty(); notify('smartApplied');
  });
  $('#dismiss-smart-setup').addEventListener('click', () => { state.smart = null; renderSmartPreview(); });
  $('#profile-form').addEventListener('submit', event => {
    event.preventDefault();
    if (state.busy) return;
    const draft = validatedDraft(); if (!draft) return;
    void action(async () => {
      const result = await call('save', draft);
      if (!Array.isArray(result)) throw new Error(t('unexpectedProfiles'));
      closeEditor(true); adoptProfiles(result); notify('saved');
    }, true);
  });
  $('#import-profiles').addEventListener('click', () => void action(async () => {
    if (!window.confirm(t('importConfirm'))) return;
    const result = await call('importProfiles');
    if (result.canceled) return;
    if (result.profiles) adoptProfiles(result.profiles);
    else adoptProfiles((await call('initial')).profiles);
    notify('imported');
  }));
  $('#export-profiles').addEventListener('click', () => void action(async () => {
    const result = await call('exportProfiles'); if (!result.canceled) notify('exported');
  }));
  $('#diagnostic-provider').addEventListener('change', () => renderDiagnosticModels());
  $('#run-diagnostics').addEventListener('click', () => void action(async () => {
    const profile = state.profiles.find(item => item.id === $('#diagnostic-provider').value);
    const model = profile?.models.find(item => item.id === $('#diagnostic-model').value);
    const kind = $('#diagnostic-kind').value;
    if (!model) return;
    // The main process owns the mandatory native cost confirmation. Do not ask twice.
    state.report = { name: `${profile.name} / ${model.label || model.model}`, kind, time: new Date(), running: true };
    renderReport();
    try { state.report.data = await call('testModel', profile.id, model.id, kind); }
    catch { state.report.error = true; }
    finally { state.report.running = false; renderReport(); refreshControls(); }
  }));
  $('#clear-report').addEventListener('click', () => { state.report = null; renderReport(); refreshControls(); });
  $('#browse').addEventListener('click', () => void action(async () => {
    const directory = await call('chooseInstall');
    if (directory) { $('#install-dir').value = directory; invalidatePlan(); await inspect(); }
  }));
  $('#install-dir').addEventListener('input', invalidatePlan);
  $('#inspect').addEventListener('click', () => void action(inspect));
  $('#prepare').addEventListener('click', () => void action(async () => {
    await inspect();
    if (!canPrepare()) {
      if (state.inspection?.untestedVersion === true && !state.cautionConfirmed) throw new Error(t('cautionRequired', { version: state.inspection?.version || '—' }));
      throw new Error(t('unsupported'));
    }
    const options = state.inspection?.untestedVersion === true && state.cautionConfirmed ? { allowUntestedVersion: true } : undefined;
    notify('prepareProgress'); state.plan = await call('prepare', $('#install-dir').value.trim(), options);
    state.preparedDir = $('#install-dir').value.trim(); state.prepared = true;
    renderPlan(); await inspect(); notify('prepared');
  }));
  $('#apply').addEventListener('click', () => void action(async () => {
    await inspect();
    if (!state.inspection?.supported) throw new Error(t('unsupported'));
    if (state.inspection?.untestedVersion === true && !state.cautionConfirmed) throw new Error(t('cautionRequired', { version: state.inspection.version || '—' }));
    if (!canApply()) throw new Error(t('appRunning'));
    if (!window.confirm(t('applyConfirm'))) return;
    const options = state.inspection?.untestedVersion === true && state.cautionConfirmed ? { allowUntestedVersion: true } : undefined;
    const result = await call('apply', options);
    if (!result.canceled) { state.prepared = false; state.plan = null; renderPlan(); await inspect(); notify('installed'); }
  }));
  $('#restore').addEventListener('click', () => void action(async () => {
    await inspect();
    if (!state.inspection.installed || state.inspection.running !== false) throw new Error(t('appRunning'));
    if (!window.confirm(t('restoreConfirm'))) return;
    const result = await call('restore', $('#install-dir').value.trim());
    if (!result.canceled) { await inspect(); notify('restored'); }
  }));
  $('#integration-auto-update').addEventListener('change', () => void action(async () => {
    const value = $('#integration-auto-update').checked;
    const result = await call('setIntegrationAutoUpdate', value);
    state.integrationAutoUpdate = result?.autoUpdate === true;
    state.watchdogEvent = null;
    renderWatchdog(); notify('autoUpdateSaved');
  }));
  $('#prune-backups').addEventListener('click', () => void action(async () => {
    if (!window.confirm(t('pruneBackupsConfirm'))) return;
    const result = await call('pruneBackups', $('#install-dir').value.trim(), 2);
    await inspect();
    notify('backupsPruned', { count: Array.isArray(result?.removed) ? result.removed.length : 0 });
  }));
  if (available('onRuntimeEvent')) {
    window.bridge.onRuntimeEvent(event => {
      if (!event || typeof event !== 'object') return;
      if (event.type === 'debug-changed') {
        state.status = { ...(state.status || {}), debugLogging: event.debugLogging === true };
        state.debugStatus = state.status;
        renderStatus();
      } else if (event.type === 'bypass-changed' && event.route) {
        state.status = { ...(state.status || {}), route: event.route };
        renderStatus();
      } else if (event.type === 'hotkey-changed' && event.hotkey) {
        state.hotkey = { ...(state.hotkey || {}), ...event.hotkey };
        renderHotkey();
      } else if (event.type === 'profiles-changed' && Array.isArray(event.profiles) && !$('#profile-dialog')?.open && !state.busy) {
        adoptProfiles(event.profiles);
      }
    });
  }
  if (available('onIntegrationEvent')) {
    window.bridge.onIntegrationEvent(event => {
      if (!event || typeof event !== 'object' || typeof event.type !== 'string') return;
      state.watchdogEvent = event;
      renderWatchdog();
      const keys = { reapplied: 'autoUpdateReapplied', 'update-detected': 'autoUpdateWaiting', current: 'autoUpdateCurrent',
        warning: 'autoUpdateUnsupported', error: 'autoUpdateFailed' };
      if (keys[event.type]) {
        notify(keys[event.type], { version: event.version || '—' }, event.type === 'error' || event.type === 'warning');
      }
      if (['reapplied', 'current', 'state-changed', 'update-detected'].includes(event.type) && !state.busy && $('#install-dir').value.trim()) {
        void action(async () => { await inspect(); });
      }
    });
  }
  $('#enable-context').addEventListener('click', () => void action(async () => {
    if (!window.confirm(t('contextConfirm'))) return;
    await call('enableContextMeter'); notify('contextEnabled');
  }));
  $('#docs').addEventListener('click', () => void action(() => call('openDocs')));
  $('#open-config').addEventListener('click', () => void action(() => call('openFolder', 'config')));
  $('#open-release').addEventListener('click', () => void action(() => call('openFolder', 'release')));
  $('#refresh-relays').addEventListener('click', () => void action(refreshRelays));
  $('#run-compatibility').addEventListener('click', () => void action(async () => {
    state.compatibility = await call('compatibility'); renderCompatibility();
  }));
  $('#run-login-doctor').addEventListener('click', () => void action(async () => {
    state.login = await call('loginDoctor'); renderLogin();
  }));
  $('#open-support').addEventListener('click', () => void action(() => call('openSupport')));
  window.addEventListener('beforeunload', event => {
    if (state.dirty && $('#profile-dialog').open) { event.preventDefault(); event.returnValue = ''; }
  });
  window.addEventListener('focus', () => {
    if (state.busy || $('#profile-dialog').open) return;
    void action(async () => { adoptProfiles((await call('initial')).profiles); });
  });
  setupOverlay();
  requestAnimationFrame(() => renderLanguage({ initial: true }));
  void action(async () => {
    const initial = await call('initial');
    state.profiles = Array.isArray(initial.profiles) ? initial.profiles : [];
    state.providerPresets = Array.isArray(initial.providerPresets) ? initial.providerPresets : [];
    state.customPresets = Array.isArray(initial.customPresets) ? initial.customPresets : [];
    state.language = initial.language === 'en' ? 'en' : 'ru';
    state.theme = H.normalizeTheme(initial.theme);
    state.version = initial.runtimeVersion || initial.version || ''; state.supportedVersion = initial.supportedVersion || '';
    state.googlePrompt = initial.googleSystemPrompt && typeof initial.googleSystemPrompt === 'object'
      ? initial.googleSystemPrompt
      : { enabled: false, mode: 'replace', preset: 'opencode', text: '', preserveIdeBase: true, captureSystemPrompt: false };
    state.systemPrompt = initial.systemPrompt && typeof initial.systemPrompt === 'object'
      ? initial.systemPrompt : { enabled: false, mode: 'replace', preset: 'opencode', text: '', preserveIdeBase: true };
    state.debugStatus = null;
    state.status = null;
    state.runtimeVersion = initial.runtimeVersion || initial.version || '';
    state.embedded = initial.embedded === true;
    if (initial.hotkey && typeof initial.hotkey === 'object') state.hotkey = initial.hotkey;
    state.bypass = H.bypassInput(initial.bypass);
    state.secureStorage = initial.secureStorage !== false;
    state.integrationAutoUpdate = initial.integrationAutoUpdate === true;
    $('#install-dir').value = initial.installDir || '';
    if (initial.overlayState && (!overlay.active || (initial.overlayState.open && !overlay.open))) receiveOverlayState(initial.overlayState);
    renderLanguage();
    renderGooglePrompt(); renderGlobalPrompt(); renderHotkey();
    requestAnimationFrame(() => {
      renderDiagnosticSelectors(); renderWatchdog(); renderStatus();
      if (available('status')) void call('status').then(value => { state.status = value; renderStatus(); }).catch(() => {});
    });
    if (!state.secureStorage) notify('encryptionUnavailable', undefined, true);
  });
})();
