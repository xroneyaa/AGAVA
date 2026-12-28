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
    orchestrator: { enabled: false, executorSlot: '', executorModelId: '', reasoningEffort: '', orchestratorEffort: '', executorEffort: '', routeLogEnabled: true, stripReasoningContent: true, injectFetchConfigRoles: true },
    stockCatalogModels: [],
    geminiWeb: { enabled: false, safeMode: true, chromePath: '', cdpPort: 9333, modelFlags: {} },
    geminiWebSafety: null,
    geminiWebModels: [],
    geminiWebSyncedAt: '',
    geminiWebSyncing: false,
    geminiWebSyncError: '',
    geminiWebStatus: null,
    geminiWebBrowsers: [],
    geminiWebValidation: null,
    uiSettings: { hideUpgradeBanner: false, hideClaudeQuota: false, showChatGoogleLimits: true, showGeminiWebUsage: true, showProviderInModelNames: false },
    systemPrompt: { enabled: false, mode: 'replace', preset: 'opencode', text: '', preserveIdeBase: true },
    debugStatus: null, status: null, embedded: false,
    hotkey: { hotkey: 'F8', hotkeyEnabled: true, defaultHotkey: 'F8', allowedHotkeys: ['F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11'], registered: false, registeredAccelerator: null, focused: false, error: null },
  };
  let openModelAccessRole = null;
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
      foreground: ['foreground', 'fg', 'label'],
      muted: ['muted', 'placeholder'],
      line: ['line'],
      accent: ['accent', 'primary'],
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
      if (event.key === 'Escape' && !openModelAccessRole && overlay.active && !$('#profile-dialog')?.open) { event.preventDefault(); close(); }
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
    const formatSize = value => {
      const bytes = Number(value) || 0;
      return bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    };
    if (logsSize) logsSize.textContent = formatSize(status.logsSize);
    const cmPath = $('#status-chat-metrics-path');
    if (cmPath) cmPath.textContent = status.chatMetricsDirectory || (status.dataDirectory ? status.dataDirectory + '/chat-stats' : '—');
    const cmCount = $('#status-chat-metrics-count');
    if (cmCount) cmCount.textContent = String(Math.max(0, Number(status.chatMetricsCount) || 0));
    const cmSize = $('#status-chat-metrics-size');
    if (cmSize) cmSize.textContent = formatSize(status.chatMetricsSize);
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
    try { if (routeVisualizerHandle && typeof routeVisualizerHandle.setLanguage === 'function') routeVisualizerHandle.setLanguage(state.language); } catch { /* optional */ }
    fillPresetOptions($('#system-prompt-preset-select'), { includeInherit: true });
    fillPresetOptions($('#google-prompt-preset'), { includeCustom: true });
    fillPresetOptions($('#google-prompt-default-preset'), { includeCustom: false });
    fillPresetOptions($('#global-prompt-preset'), { includeCustom: true });
    renderGlobalPrompt(); renderHotkey();
    refreshControls(); lockControls();
    if (!initial) {
      renderDiagnosticSelectors(); renderReport(); renderInspection(); renderPlan(); renderRelays();
      renderCompatibility(); renderLogin(); renderSmartPreview(); renderWatchdog(); renderBackupChain();
      renderBypass(); renderStatus(); renderOrchestrator(); renderGoogleWeb();
    }
    if (window.AgavaSelect && typeof window.AgavaSelect.sync === 'function') window.AgavaSelect.sync(document);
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
  let routeVisualizerHandle = null;
  function mountRouteVisualizer() {
    const host = $('#route-visualizer-host');
    if (!host || !window.AgavaRouteVisualizer || typeof window.AgavaRouteVisualizer.mount !== 'function') return;
    if (routeVisualizerHandle) return;
    try {
      const uiS = state.uiSettings || {};
      routeVisualizerHandle = window.AgavaRouteVisualizer.mount(host, {
        bridge: window.bridge,
        getLanguage: () => state.language || 'ru',
        initialLimit: uiS.routeHistoryLimit || 25,
        onLimitChange: limit => {
          state.uiSettings = { ...(state.uiSettings || {}), routeHistoryLimit: limit };
          if (available('saveUiSettings')) {
            void Promise.resolve(call('saveUiSettings', { routeHistoryLimit: limit })).catch(() => {});
          }
        },
      });
    } catch { routeVisualizerHandle = null; }
  }
  function unmountRouteVisualizer() {
    if (!routeVisualizerHandle) return;
    try { routeVisualizerHandle.destroy(); } catch { /* optional */ }
    routeVisualizerHandle = null;
  }
  function selectPage(page, focus = false) {
    if ($('#profile-dialog')?.open) return;
    if (openModelAccessRole && page !== 'orchestrator') closeModelAccessDropdown(false);
    for (const nav of $$('.nav')) {
      nav.classList.toggle('active', nav.dataset.page === page);
      if (nav.dataset.page === page) nav.setAttribute('aria-current', 'page'); else nav.removeAttribute('aria-current');
    }
    for (const name of ['providers', 'diagnostics', 'bypass', 'orchestrator', 'visual', 'route', 'integration', 'system-prompt', 'status']) {
      const node = $("#" + name + "-page");
      if (node) node.hidden = page !== name;
    }
    if (page === 'route') mountRouteVisualizer(); else unmountRouteVisualizer();
    if (focus) {
      const title = $("#" + page + "-title"); if (title) { title.tabIndex = -1; title.focus(); }
    }
    if (page === 'status') void refreshStatus();
    if (page === 'bypass') void refreshStatus();
    if (page === 'orchestrator') renderOrchestrator();
    if (page === 'visual') renderVisual();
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
  function populateIconSelect(selectEl, currentVal) {
    if (!selectEl) return;
    const mi = window.AgavaModelIcons;
    const presets = (mi && mi.ICON_PRESETS) || { auto: { label: 'Auto' } };
    const prev = currentVal || selectEl.value || 'auto';
    const opts = Object.keys(presets).map(id => {
      const o = document.createElement('option');
      o.value = id;
      o.setAttribute('data-icon', id);
      o.textContent = id === 'auto' ? t('iconAutoLabel') : (presets[id].label || id);
      return o;
    });
    selectEl.replaceChildren(...opts);
    const ids = opts.map(o => o.value);
    selectEl.value = ids.includes(prev) ? prev : 'auto';
    if (window.AgavaSelect && typeof window.AgavaSelect.enhance === 'function') window.AgavaSelect.enhance(selectEl);
    if (window.AgavaSelect && typeof window.AgavaSelect.sync === 'function') window.AgavaSelect.sync(selectEl);
  }
  function writeModel(row, input) {
    const model = H.modelValues(input);
    populateIconSelect(row.querySelector('.model-icon'), (input && input.icon) || model.icon || 'auto');
    row.dataset.id = model.id || '';
    row.dataset.presetId = model.presetId || '';
    row.dataset.detectedContextWindow = input && input.detectedContextWindow ? String(input.detectedContextWindow) : '';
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
    const projected = H.modelInput(model);
    const enabledInSelector = row.querySelector('.model-enabled-in-selector');
    const allowOrch = row.querySelector('.model-allow-orchestrator');
    const allowExec = row.querySelector('.model-allow-executor');
    if (enabledInSelector) enabledInSelector.checked = projected.enabledInSelector;
    if (allowOrch) allowOrch.checked = projected.allowAsOrchestrator;
    if (allowExec) allowExec.checked = projected.allowAsExecutor;
    syncContextPresets(row);
  }
  function formatTokensShort(n) {
    const num = Number(n) || 0;
    if (num <= 0) return '';
    if (num % 1000000 === 0) return `${num / 1000000}M`;
    if (num >= 1000000) return `${(num / 1000000).toFixed(1).replace(/\.0$/, '')}M`;
    if (num % 1000 === 0) return `${num / 1000}k`;
    return `${Math.round(num / 1000)}k`;
  }
  function syncContextPresets(row) {
    if (!row) return;
    const cw = Number(row.querySelector('.context-window')?.value) || 0;
    const det = Number(row.dataset.detectedContextWindow) || 0;
    for (const btn of $$('.context-preset-btn', row)) {
      const preset = btn.getAttribute('data-context-preset');
      if (preset === 'max') {
        btn.hidden = !(det >= 4096);
        btn.setAttribute('aria-pressed', det >= 4096 && cw === det ? 'true' : 'false');
      } else {
        btn.setAttribute('aria-pressed', cw === Number(preset) ? 'true' : 'false');
      }
    }
    const hint = row.querySelector('.detected-context-hint');
    if (hint) {
      if (det >= 4096) {
        hint.hidden = false;
        hint.textContent = t('detectedContextHint', { short: formatTokensShort(det), raw: det.toLocaleString('en-US') });
      } else {
        hint.hidden = true;
        hint.textContent = '';
      }
    }
  }
  function readModel(row) {
    const thinkingLevels = $$('.thinking-level', row).filter(checkbox => checkbox.checked).map(checkbox => checkbox.value);
    const advancedParameters = Boolean(row.querySelector('.advanced-parameters')?.checked);
    const allowOrchNode = row.querySelector('.model-allow-orchestrator');
    const allowExecNode = row.querySelector('.model-allow-executor');
    const allowAsOrchestrator = allowOrchNode ? Boolean(allowOrchNode.checked) : true;
    const allowAsExecutor = allowExecNode ? Boolean(allowExecNode.checked) : true;
    const enabledInSelector = row.querySelector('.model-enabled-in-selector') ? row.querySelector('.model-enabled-in-selector').checked : true;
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
      icon: row.querySelector('.model-icon') ? row.querySelector('.model-icon').value : 'auto',
      supportsImages: row.querySelector('.supports-images').checked, enabled: row.querySelector('.model-enabled').checked,
      presetId: row.dataset.presetId || undefined,
      ...(row.dataset.detectedContextWindow ? { detectedContextWindow: Number(row.dataset.detectedContextWindow) } : {}),
      enabledInSelector,
      allowAsOrchestrator,
      allowAsExecutor,
      roles: ['chat', ...(allowAsExecutor ? ['executor'] : []), ...(allowAsOrchestrator ? ['orchestrator'] : [])],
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
    for (const selector of ['.model-enabled-in-selector', '.model-allow-orchestrator', '.model-allow-executor']) {
      const control = row.querySelector(selector);
      if (control) control.addEventListener('change', () => markDirty());
    }
    row.querySelector('.remove-model').addEventListener('click', () => {
      if (state.busy) return;
      if ($$('.model-form').length < 2) { showFormError(['atLeastOneModel']); return; }
      if (!window.confirm(t('removeModelConfirm'))) return;
      row.remove(); updateModelHeadings(); markDirty();
    });
    for (const btn of $$('.context-preset-btn', row)) {
      btn.addEventListener('click', ev => {
        ev.preventDefault();
        if (state.busy) return;
        const preset = btn.getAttribute('data-context-preset');
        const det = Number(row.dataset.detectedContextWindow) || 0;
        const val = preset === 'max' ? (det >= 4096 ? det : 0) : Number(preset);
        if (!val) return;
        const cwInput = row.querySelector('.context-window');
        const moInput = row.querySelector('.output-tokens');
        if (cwInput) cwInput.value = String(val);
        if (moInput) {
          const mo = Number(moInput.value);
          if (Number.isFinite(mo) && mo > Math.floor(val / 2)) moInput.value = String(Math.floor(val / 2));
        }
        syncContextPresets(row);
        markDirty();
      });
    }
    const cwInput = row.querySelector('.context-window');
    if (cwInput) {
      cwInput.addEventListener('input', () => syncContextPresets(row));
      cwInput.addEventListener('change', () => syncContextPresets(row));
    }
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
    if (window.AgavaSelect && typeof window.AgavaSelect.enhance === 'function') window.AgavaSelect.enhance(row);
    updateModelHeadings(); renderModelNote(row); refreshControls(); lockControls();
    return row;
  }
  function populateFields(profile, preserveIds = false) {
    const ids = preserveIds ? $$('.model-form').map(row => row.dataset.id) : [];
    $('#provider-name').value = profile.name || '';
    $('#base-url').value = profile.baseUrl || '';
    $('#api-mode').value = profile.apiMode || 'chat';
    populateIconSelect($('#profile-icon'), profile.icon || 'auto');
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
      icon: $('#profile-icon') ? $('#profile-icon').value : 'auto',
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
  if ($('#open-chat-metrics')) $('#open-chat-metrics').addEventListener('click', () => void action(() => call('openFolder', 'chat-stats')));
  if ($('#clear-chat-metrics')) $('#clear-chat-metrics').addEventListener('click', () => void action(async () => {
    if (!window.confirm(t('clearChatMetrics') + '?')) return;
    if (!available('clearChatMetrics')) { notify('unavailable', undefined, true); return; }
    const res = await call('clearChatMetrics');
    state.debugStatus = { ...(state.debugStatus || state.status || {}), ...(res || {}), chatMetricsCount: 0, chatMetricsSize: 0 };
    state.status = { ...(state.status || {}), ...state.debugStatus };
    renderStatus(); notify('chatMetricsCleared');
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
    const discovered = state.discovery.find(item => item.id === id);
    const initModel = { ...H.modelValues(suggestion?.values), model: id, label: id };
    if (discovered && discovered.contextWindow >= 4096 && discovered.contextWindow <= 10000000) {
      initModel.contextWindow = discovered.contextWindow;
      initModel.detectedContextWindow = discovered.contextWindow;
      if (discovered.maxOutputTokens >= 256) initModel.maxOutputTokens = Math.min(discovered.maxOutputTokens, Math.floor(discovered.contextWindow / 2));
    }
    const row = addModel(initModel);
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
      } else if (event.type === 'ui-settings-changed') {
        state.uiSettings = {
          ...(state.uiSettings || {}),
          hideUpgradeBanner: event.hideUpgradeBanner === true,
          ...(typeof event.hideClaudeQuota === 'boolean' ? { hideClaudeQuota: event.hideClaudeQuota } : {}),
          ...(typeof event.showChatGoogleLimits === 'boolean' ? { showChatGoogleLimits: event.showChatGoogleLimits } : {}),
          ...(typeof event.showGeminiWebUsage === 'boolean' ? { showGeminiWebUsage: event.showGeminiWebUsage } : {}),
          ...(typeof event.showProviderInModelNames === 'boolean' ? { showProviderInModelNames: event.showProviderInModelNames } : {}),
          ...(event.routeHistoryLimit !== undefined ? { routeHistoryLimit: event.routeHistoryLimit } : {}),
        };
        if (!$('#orchestrator-page')?.hidden) renderOrchestrator();
        if (!$('#visual-page')?.hidden) renderVisual();
      } else if (event.type === 'gemini-web-sync-error') {
        state.geminiWebSyncError = String(event.error || 'Sync failed');
        renderGoogleWeb();
      } else if (event.type === 'gemini-web-changed') {
        if (event.config && typeof event.config === 'object') state.geminiWeb = { ...state.geminiWeb, ...event.config };
        if (Array.isArray(event.models)) state.geminiWebModels = event.models;
        if (event.syncedAt !== undefined && event.syncedAt !== null) state.geminiWebSyncedAt = event.syncedAt;
        if (event.geminiWebSafety && typeof event.geminiWebSafety === 'object') state.geminiWebSafety = event.geminiWebSafety;
        else if (event.safety && typeof event.safety === 'object') state.geminiWebSafety = event.safety;
        else if (event.config?.safety && !state.geminiWebSafety) state.geminiWebSafety = { ...state.geminiWebSafety, profile: event.config.safety.profile, config: event.config.safety };
        renderGoogleWeb();
        if (!$('#orchestrator-page')?.hidden) renderOrchestrator();
      } else if (event.type === 'orchestrator-changed' && event.orchestrator && H && typeof H.orchestratorInput === 'function') {
        state.orchestrator = H.orchestratorInput(event.orchestrator);
        if (!$('#orchestrator-page')?.hidden) renderOrchestrator();
      } else if (event.type === 'profiles-changed' && Array.isArray(event.profiles) && !$('#profile-dialog')?.open && !state.busy) {
        adoptProfiles(event.profiles);
        if (!$('#orchestrator-page')?.hidden) renderOrchestrator();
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
    void action(async () => {
      const fresh = await call('initial');
      adoptProfiles(fresh.profiles);
      if (Array.isArray(fresh.stockCatalogModels)) state.stockCatalogModels = fresh.stockCatalogModels;
      if (fresh.orchestrator && !$('#orchestrator-page')?.hidden) {
        state.orchestrator = H.orchestratorInput(fresh.orchestrator);
        renderOrchestrator();
      }
    });
  });
  const STOCK_ALIAS_MAP = Object.freeze({
    'gemini-4-helium': 'gemini-helium',
    'gemini-neon': 'gemini-4-neon',
    'gemini-carbon': 'gemini-4-carbon',
    'gemini-hydrogen': 'gemini-4-hydrogen',
    'gemini-argon': 'gemini-4-argon',
  });
  const STOCK_ROLE_CANDIDATES = Object.freeze([
    ['gemini-4-neon', 'Gemini Neon', 512000],
    ['gemini-4-carbon', 'Gemini Carbon', 512000],
    ['gemini-4-hydrogen', 'Gemini Hydrogen', 512000],
    ['gemini-helium', 'Gemini Helium', 512000],
    ['claude-opus-5-5', 'Claude Opus 5.5', 256000],
    ['claude-sonnet-5-5', 'Claude Sonnet 5.5', 256000],
  ]);
  function formatDynamicNativeLabel(id, rawLabel) {
    const cleaned = String(rawLabel || '').replace(/\s*\((?:low|medium|high|extra\s+high|xhigh|max)(?:\s+thinking)?\)\s*$/i, '').trim();
    if (cleaned && cleaned !== id) return cleaned;
    return String(id || '')
      .replace(/-(\d+)-(\d+)$/g, '-$1.$2')
      .replace(/[_-]+/g, ' ')
      .replace(/\b(\w)/g, (_, ch) => ch.toUpperCase())
      .replace(/\bGpt\b/g, 'GPT');
  }
  function stockFamilyInfo(rawId, rawLabel) {
    const id = String(rawId || '').trim().toLowerCase().replace(/^models\//, '');
    const lbl = String(rawLabel || '');
    if (!id || id.startsWith('tab_') || id.startsWith('tab-') || id.startsWith('bridge-')) return null;
    if (/^model_placeholder_m\d+$/i.test(id)) return null;
    if (/(nano_banana|banana|imagen|orchestrator|coordinator|worker|-sonar|-tiered|flash-lite|flash_lite)/i.test(id)) return null;
    if (/\(Orchestrator\)/i.test(lbl)) return null;
    const base = id.replace(/-(?:none|low|medium|high|extra-high|xhigh|max)$/i, '');
    return { canonicalId: base, label: formatDynamicNativeLabel(base, lbl) };
  }
  function formatStockModelLabel(id, rawLabel) {
    const info = stockFamilyInfo(id, rawLabel);
    return info ? info.label : formatDynamicNativeLabel(id, rawLabel);
  }
  const EFFORT_FALLBACK_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];
  function effortDisplayText(level) {
    const labels = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Max', minimal: 'Minimal', none: 'None' };
    return labels[level] || level;
  }
  function nativeRoleEntryAllowed(nativeModels, key, field) {
    if (nativeModels && Object.prototype.hasOwnProperty.call(nativeModels, key) && nativeModels[key]?.[field] !== undefined) {
      return nativeModels[key][field] !== false;
    }
    return true;
  }
  function nativeAllowedForStock(nativeModels, canonicalId) {
    if (!nativeModels || typeof nativeModels !== 'object') return null;
    if (nativeModels[canonicalId]) return nativeModels[canonicalId];
    if (canonicalId === 'gemini-helium' && nativeModels['gemini-4-helium']) return nativeModels['gemini-4-helium'];
    if (canonicalId === 'gemini-4-helium' && nativeModels['gemini-helium']) return nativeModels['gemini-helium'];
    if (canonicalId === 'gemini-4-neon' && nativeModels['gemini-neon']) return nativeModels['gemini-neon'];
    const alias = STOCK_ALIAS_MAP[canonicalId];
    if (alias && nativeModels[alias]) return nativeModels[alias];
    return null;
  }
  function stockEntriesFor(value) {
    const map = new Map();
    const liveList = Array.isArray(state.stockCatalogModels) ? state.stockCatalogModels.filter(item => item && item.id && item.isInternal !== true) : [];
    const sourceList = liveList.length ? liveList : STOCK_ROLE_CANDIDATES.map(item => ({ id: item[0], label: item[1], contextWindow: item[2] || 0, thinkingLevels: [] }));
    for (const item of sourceList) {
      const info = stockFamilyInfo(item.id, item.label);
      if (!info) continue;
      const prev = map.get(info.canonicalId);
      const win = Number(item.contextWindow || item.checkpointLimit || item.maxTokens) || 0;
      const levels = Array.isArray(item.thinkingLevels) ? item.thinkingLevels.filter(Boolean) : [];
      map.set(info.canonicalId, {
        id: info.canonicalId,
        label: info.label || prev?.label || info.canonicalId,
        contextWindow: Math.max(prev?.contextWindow || 0, win),
        thinkingLevels: [...new Set([...(prev?.thinkingLevels || []), ...levels])],
        provider: item.provider || prev?.provider || '',
      });
    }
    return [...map.values()];
  }
  function findCustomModelByCanonical(canonical) {
    const clean = String(canonical || '').replace(/^bridge-/, '');
    for (const profile of state.profiles || []) {
      for (const m of profile.models || []) {
        if (String(m.id) === clean) return { profile, model: m };
      }
    }
    return null;
  }
  function activeGeminiWebModels() {
    if (!state.geminiWeb || state.geminiWeb.enabled !== true) return [];
    const list = Array.isArray(state.geminiWebModels) ? state.geminiWebModels : [];
    return list.filter(wm => wm && wm.id && wm.locked !== true && wm.enabled !== false);
  }
  function geminiWebDisplayLabel(wm) {
    const base = String(wm?.label || wm?.webName || wm?.id || '').trim();
    return /\(\s*web\s*\)/i.test(base) ? base : `${base} (Web)`;
  }
  function geminiWebFlagsFor(modelId) {
    const raw = state.geminiWeb?.modelFlags?.[modelId];
    return {
      enabledInSelector: raw?.enabledInSelector !== false,
      allowAsOrchestrator: raw?.allowAsOrchestrator !== false,
      allowAsExecutor: raw?.allowAsExecutor !== false,
    };
  }
  function findGeminiWebModelByRef(ref) {
    const clean = String(ref || '').replace(/^bridge-/, '');
    return activeGeminiWebModels().find(wm => String(wm.id) === clean) || null;
  }
  function effortLevelsForModel(canonical, stockList) {
    const ref = String(canonical || '');
    const gweb = findGeminiWebModelByRef(ref);
    if (gweb) {
      const levels = Array.isArray(gweb.efforts) ? gweb.efforts.filter(l => EFFORT_FALLBACK_ORDER.includes(l)) : [];
      return levels;
    }
    if (ref.startsWith('bridge-')) {
      const found = findCustomModelByCanonical(ref);
      const levels = found && Array.isArray(found.model.thinkingLevels) ? found.model.thinkingLevels.filter(Boolean) : [];
      if (levels.length) return [...new Set(levels)];
      if (found?.model.reasoningEffort) return [found.model.reasoningEffort];
      return ['medium', 'high'];
    }
    const stock = (stockList || []).find(item => item.id === ref);
    const levels = stock && Array.isArray(stock.thinkingLevels) ? stock.thinkingLevels.filter(l => EFFORT_FALLBACK_ORDER.includes(l)) : [];
    return levels.length ? levels : ['low', 'medium', 'high', 'xhigh'];
  }
  function fillEffortSelect(select, levels, currentValue, fallback, includeProviderDefault) {
    if (!select) return;
    const list = [...new Set((levels || []).filter(Boolean))];
    const desired = currentValue !== undefined && currentValue !== null ? currentValue : fallback;
    if (desired && !list.includes(desired)) list.push(desired);
    const opts = [];
    if (includeProviderDefault) opts.push(option('', t('providerDefault')));
    for (const lvl of list) opts.push(option(lvl, effortDisplayText(lvl)));
    select.replaceChildren(...opts);
    const target = list.includes(desired) ? desired : (list.includes('high') ? 'high' : (list[0] || ''));
    select.value = target || '';
  }
  const MODEL_ACCESS_ROLE_DEFS = Object.freeze([
    { role: 'menu', flag: 'enabledInSelector' },
    { role: 'orchestrator', flag: 'allowAsOrchestrator' },
    { role: 'executor', flag: 'allowAsExecutor' },
  ]);
  let modelAccessSaveQueue = Promise.resolve();
  let modelAccessGlobalBound = false;

  function modelAccessWrap(role) {
    for (const node of $$('.ma-ms')) {
      const r = node.dataset?.msRole || (typeof node.getAttribute === 'function' ? node.getAttribute('data-ms-role') : '');
      if (r === role) return node;
    }
    return null;
  }
  function nodeWithin(container, target) {
    if (!container || !target) return false;
    if (container === target) return true;
    if (typeof container.contains === 'function' && typeof container.nodeType === 'number') {
      try { if (container.contains(target)) return true; } catch { /* ignore */ }
    }
    let cur = target;
    let guard = 0;
    while (cur && guard++ < 64) {
      cur = cur.parentElement || cur.parentNode || null;
      if (cur === container) return true;
    }
    return false;
  }
  function stockAliasesFor(modelId) {
    const out = new Set([modelId]);
    const pairs = [['gemini-4-helium', 'gemini-helium'], ['gemini-4-neon', 'gemini-neon']];
    for (const [a, b] of pairs) {
      if (modelId === a) out.add(b);
      if (modelId === b) out.add(a);
    }
    for (const [k, v] of Object.entries(STOCK_ALIAS_MAP)) {
      if (k === modelId || v === modelId) { out.add(k); out.add(v); }
    }
    return [...out];
  }
  function modelAccessItemsFor(flag, stockList) {
    const value = H.orchestratorInput(state.orchestrator);
    const stockItems = [];
    for (const stock of stockList || []) {
      const ov = nativeAllowedForStock(value.nativeModels, stock.id);
      const checked = ov && ov[flag] !== undefined ? ov[flag] !== false : true;
      const modelName = formatStockModelLabel(stock.id, stock.label);
      stockItems.push({
        kind: 'stock', id: String(stock.id), stockId: String(stock.id), profileId: '', modelId: '',
        modelName, providerName: '', label: modelName, checked,
      });
    }
    const customItems = [];
    for (const wm of activeGeminiWebModels()) {
      const flags = geminiWebFlagsFor(wm.id);
      const modelName = geminiWebDisplayLabel(wm);
      customItems.push({
        kind: 'gemini-web', id: String(wm.id), stockId: '', profileId: 'google-web', modelId: String(wm.id),
        modelName, providerName: 'Google Web', label: modelName,
        checked: Boolean(flags[flag]),
      });
    }
    for (const profile of state.profiles || []) {
      for (const model of profile.models || []) {
        const projected = H.modelInput(model);
        const modelName = String(model.label || model.model || model.id || '').trim();
        const providerName = String(profile.name || '').trim();
        customItems.push({
          kind: 'custom', id: String(model.id), stockId: '', profileId: String(profile.id), modelId: String(model.id),
          modelName, providerName, label: providerName ? `${providerName} / ${modelName}` : modelName,
          checked: Boolean(projected[flag]),
        });
      }
    }
    return { stockItems, customItems, all: [...stockItems, ...customItems] };
  }
  function positionModelAccessDropdown(role) {
    if (openModelAccessRole !== role) return;
    const trigger = $('#ma-trigger-' + role);
    const dd = $('#ma-dropdown-' + role);
    if (!trigger || !dd || dd.hidden) return;
    const vw = (typeof window !== 'undefined' && Number(window.innerWidth)) || 1024;
    const vh = (typeof window !== 'undefined' && Number(window.innerHeight)) || 780;
    let rect = { left: 16, right: 320, top: 16, bottom: 56, width: 304, height: 40 };
    if (typeof trigger.getBoundingClientRect === 'function') {
      const r = trigger.getBoundingClientRect();
      if (r && (r.width > 0 || r.height > 0 || r.top > 0 || r.left > 0)) rect = r;
    }
    const width = Math.max(220, Math.min(Math.round(rect.width || 304), vw - 16));
    dd.style.width = width + 'px';
    dd.style.minWidth = Math.min(width, vw - 16) + 'px';
    const naturalH = Number(dd.scrollHeight) || Number(dd.offsetHeight) || 220;
    const capH = Math.max(120, Math.min(280, vh - 24));
    const menuH = Math.min(naturalH, capH);
    const spaceBelow = vh - rect.bottom - 8;
    const spaceAbove = rect.top - 8;
    const flipUp = spaceBelow < Math.min(180, menuH) && spaceAbove > spaceBelow;
    const availH = Math.max(96, Math.min(capH, (flipUp ? spaceAbove : spaceBelow) - 4));
    let top = flipUp ? rect.top - Math.min(menuH, availH) - 4 : rect.bottom + 4;
    top = Math.max(8, Math.min(vh - Math.min(menuH, availH) - 8, top));
    if (top < 8) top = 8;
    const left = Math.max(8, Math.min(vw - width - 8, rect.left));
    dd.style.maxHeight = Math.round(availH) + 'px';
    dd.style.top = Math.round(top) + 'px';
    dd.style.left = Math.round(left) + 'px';
  }
  function closeModelAccessDropdown(returnFocus = false) {
    const prevRole = openModelAccessRole;
    openModelAccessRole = null;
    for (const def of MODEL_ACCESS_ROLE_DEFS) {
      const role = def.role;
      const isPrev = role === prevRole;
      const wrap = modelAccessWrap(role);
      const trigger = $('#ma-trigger-' + role);
      const dd = $('#ma-dropdown-' + role);
      if (wrap) wrap.classList.toggle('is-open', false);
      if (trigger) {
        trigger.setAttribute('aria-expanded', 'false');
        if (returnFocus && isPrev && typeof trigger.focus === 'function') {
          try { trigger.focus(); } catch { /* ignore */ }
        }
      }
      if (dd) {
        dd.hidden = true;
        if (wrap && (dd.parentElement || dd.parentNode) !== wrap) {
          try { wrap.append(dd); } catch { /* ignore */ }
        }
        if (dd.style) { dd.style.left = ''; dd.style.top = ''; dd.style.width = ''; dd.style.maxHeight = ''; }
      }
    }
  }
  function bindModelAccessGlobal() {
    if (modelAccessGlobalBound) return;
    modelAccessGlobalBound = true;
    const onOutside = ev => {
      if (!openModelAccessRole) return;
      const role = openModelAccessRole;
      const wrap = modelAccessWrap(role);
      const dd = $('#ma-dropdown-' + role);
      const target = ev ? ev.target : null;
      if (nodeWithin(dd, target) || nodeWithin(wrap, target)) return;
      closeModelAccessDropdown(false);
    };
    document.addEventListener('pointerdown', onOutside, true);
    document.addEventListener('click', onOutside);
    document.addEventListener('keydown', ev => {
      if (!openModelAccessRole) return;
      if (ev && ev.key === 'Escape') {
        ev.preventDefault?.();
        ev.stopPropagation?.();
        closeModelAccessDropdown(true);
        return;
      }
      if (ev && (ev.key === 'ArrowDown' || ev.key === 'ArrowUp')) {
        const dd = $('#ma-dropdown-' + openModelAccessRole);
        if (!dd) return;
        const opts = $$('.ma-ms-option', dd);
        if (!opts.length) return;
        ev.preventDefault?.();
        const active = typeof document !== 'undefined' ? document.activeElement : null;
        let idx = opts.indexOf(active);
        idx = idx < 0 ? (ev.key === 'ArrowDown' ? 0 : opts.length - 1) : (idx + (ev.key === 'ArrowDown' ? 1 : -1) + opts.length) % opts.length;
        if (typeof opts[idx].focus === 'function') opts[idx].focus();
      }
    }, true);
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', () => { if (openModelAccessRole) positionModelAccessDropdown(openModelAccessRole); });
      window.addEventListener('scroll', ev => {
        if (!openModelAccessRole) return;
        const dd = $('#ma-dropdown-' + openModelAccessRole);
        if (ev && ev.target && dd && nodeWithin(dd, ev.target)) return;
        positionModelAccessDropdown(openModelAccessRole);
      }, true);
    }
  }
  function toggleModelAccessDropdown(role) {
    if (openModelAccessRole === role) { closeModelAccessDropdown(false); return; }
    closeModelAccessDropdown(false);
    openModelAccessRole = role;
    renderModelAccess(H.orchestratorInput ? H.orchestratorInput(state.orchestrator) : state.orchestrator);
    positionModelAccessDropdown(role);
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => positionModelAccessDropdown(role));
  }
  function toggleModelAccessItem(role, item) {
    const def = MODEL_ACCESS_ROLE_DEFS.find(d => d.role === role);
    if (!def) return;
    const flag = def.flag;
    modelAccessSaveQueue = modelAccessSaveQueue.then(async () => {
      try {
        if (item.kind === 'stock') {
          const curOrch = H.orchestratorInput(state.orchestrator);
          const nm = { ...(curOrch.nativeModels || {}) };
          const ov = nativeAllowedForStock(nm, item.stockId) || {};
          const next = {
            allowAsOrchestrator: ov.allowAsOrchestrator !== false,
            allowAsExecutor: ov.allowAsExecutor !== false,
            enabledInSelector: ov.enabledInSelector !== false,
          };
          next[flag] = !next[flag];
          for (const alias of stockAliasesFor(item.stockId)) delete nm[alias];
          if (!next.allowAsOrchestrator || !next.allowAsExecutor || !next.enabledInSelector) {
            const entry = { allowAsOrchestrator: next.allowAsOrchestrator, allowAsExecutor: next.allowAsExecutor };
            if (!next.enabledInSelector) entry.enabledInSelector = false;
            if (typeof ov.displayName === 'string' && ov.displayName.trim()) entry.displayName = ov.displayName.trim();
            nm[item.stockId] = entry;
          }
          state.orchestrator = { ...curOrch, nativeModels: nm };
          renderOrchestrator();
          if (available('saveOrchestrator')) {
            const draft = readOrchestratorForm();
            draft.nativeModels = serializeNativeModels(nm);
            if (!H.validateOrchestratorDraft || !H.validateOrchestratorDraft(draft).length) {
              state.orchestrator = H.orchestratorInput(await call('saveOrchestrator', draft));
              renderOrchestrator();
            }
          }
        } else if (item.kind === 'gemini-web') {
          const curCfg = state.geminiWeb && typeof state.geminiWeb === 'object' ? state.geminiWeb : {};
          const prevFlags = curCfg.modelFlags && typeof curCfg.modelFlags === 'object' ? { ...curCfg.modelFlags } : {};
          const flags = geminiWebFlagsFor(item.modelId);
          flags[flag] = !flags[flag];
          prevFlags[item.modelId] = flags;
          state.geminiWeb = { ...curCfg, modelFlags: prevFlags };
          renderOrchestrator();
          if (available('saveGeminiWeb')) {
            const res = await call('saveGeminiWeb', { modelFlags: prevFlags });
            if (res?.config) state.geminiWeb = res.config;
            if (Array.isArray(res?.models)) state.geminiWebModels = res.models;
            renderOrchestrator();
          }
        } else {
          const profile = (state.profiles || []).find(p => String(p.id) === String(item.profileId));
          const model = profile && (profile.models || []).find(m => String(m.id) === String(item.modelId));
          if (!profile || !model) return;
          const projected = H.modelInput(model);
          const flags = {
            enabledInSelector: projected.enabledInSelector !== false,
            allowAsOrchestrator: projected.allowAsOrchestrator !== false,
            allowAsExecutor: projected.allowAsExecutor !== false,
          };
          flags[flag] = !flags[flag];
          if (available('setModelFlags')) {
            const result = await call('setModelFlags', profile.id, model.id, flags);
            adoptProfiles(Array.isArray(result) ? result : (result?.profiles || result));
          } else if (available('save')) {
            const models = (profile.models || []).map(m => String(m.id) === String(model.id)
              ? { ...m, ...flags, roles: ['chat', ...(flags.allowAsExecutor ? ['executor'] : []), ...(flags.allowAsOrchestrator ? ['orchestrator'] : [])] }
              : m);
            const result = await call('save', H.profileInput(profile, { models }));
            adoptProfiles(result);
          }
          renderOrchestrator();
        }
      } catch (err) {
        notify('actionError', { message: safeMessage(err && err.message || String(err)) }, true);
      }
    });
    return modelAccessSaveQueue;
  }
  function buildModelAccessOption(role, item) {
    const btn = element('button', 'ma-ms-option' + (item.checked ? ' is-selected active' : ''));
    btn.type = 'button';
    btn.setAttribute('type', 'button');
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', item.checked ? 'true' : 'false');
    btn.dataset.msKind = item.kind;
    btn.dataset.modelId = item.id;
    if (item.kind === 'stock') {
      btn.dataset.stockId = item.stockId;
    } else {
      btn.dataset.customId = item.modelId;
      btn.dataset.profileId = item.profileId;
    }
    btn.setAttribute('title', item.providerName ? `${item.modelName} (${item.providerName})` : item.modelName);
    const main = element('span', 'ma-ms-option-main');
    const lbl = element('span', 'ma-ms-option-label', item.modelName || item.label);
    main.append(lbl);
    if (item.providerName) main.append(element('span', 'ma-ms-option-provider', item.providerName));
    const check = element('span', 'ma-ms-check', item.checked ? '✓' : '');
    check.setAttribute('aria-hidden', 'true');
    btn.append(main, check);
    btn.addEventListener('click', ev => {
      if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
      if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
      void toggleModelAccessItem(role, item);
    });
    return btn;
  }
  function renderModelAccess(value, stockList) {
    bindModelAccessGlobal();
    const stock = stockList || stockEntriesFor(value || H.orchestratorInput(state.orchestrator));
    for (const def of MODEL_ACCESS_ROLE_DEFS) {
      const role = def.role;
      const wrap = modelAccessWrap(role);
      const trigger = $('#ma-trigger-' + role);
      const dd = $('#ma-dropdown-' + role);
      if (!wrap && !trigger && !dd) continue;
      const groups = modelAccessItemsFor(def.flag, stock);
      const selected = groups.all.filter(it => it.checked);
      const total = groups.all.length;
      const count = selected.length;
      const countEl = $('#ma-count-' + role);
      if (countEl) countEl.textContent = `${count} / ${total}`;
      const summaryEl = $('#ma-summary-' + role);
      if (summaryEl) summaryEl.textContent = count === 0 ? t('maNoneSelected') : selected.map(it => it.label).join(', ');
      if (trigger) {
        trigger.setAttribute('aria-expanded', openModelAccessRole === role ? 'true' : 'false');
        if (summaryEl && summaryEl.textContent) trigger.setAttribute('title', summaryEl.textContent);
      }
      const isOpen = openModelAccessRole === role;
      if (wrap) wrap.classList.toggle('is-open', isOpen);
      if (dd) {
        const prevScroll = Number(dd.scrollTop) || 0;
        const nodes = [];
        const stockHdr = element('div', 'ma-ms-group-label', t('maGroupStock'));
        stockHdr.dataset.msGroup = 'stock';
        nodes.push(stockHdr);
        if (groups.stockItems.length) {
          for (const item of groups.stockItems) nodes.push(buildModelAccessOption(role, item));
        } else {
          nodes.push(element('div', 'ma-ms-empty', t('maNoModels')));
        }
        const sep = element('div', 'ma-ms-separator');
        sep.setAttribute('role', 'separator');
        nodes.push(sep);
        const customHdr = element('div', 'ma-ms-group-label', t('maGroupCustom'));
        customHdr.dataset.msGroup = 'custom';
        nodes.push(customHdr);
        if (groups.customItems.length) {
          for (const item of groups.customItems) nodes.push(buildModelAccessOption(role, item));
        } else {
          nodes.push(element('div', 'ma-ms-empty', t('maNoModels')));
        }
        dd.replaceChildren(...nodes);
        dd.hidden = !isOpen;
        if (isOpen) {
          dd.scrollTop = prevScroll;
          if (typeof document !== 'undefined' && document.body && (dd.parentElement || dd.parentNode) !== document.body) {
            document.body.append(dd);
          }
          dd.style.maxHeight = '280px';
          positionModelAccessDropdown(role);
        } else if (wrap && (dd.parentElement || dd.parentNode) !== wrap) {
          wrap.append(dd);
        }
      }
    }
    for (const def of MODEL_ACCESS_ROLE_DEFS) {
      const trigger = $('#ma-trigger-' + def.role);
      if (trigger && trigger.dataset.msBound !== '1') {
        trigger.dataset.msBound = '1';
        trigger.addEventListener('click', ev => {
          ev.preventDefault?.();
          ev.stopPropagation?.();
          toggleModelAccessDropdown(def.role);
        });
        trigger.addEventListener('keydown', ev => {
          if ((ev.key === 'ArrowDown' || ev.key === 'Enter' || ev.key === ' ') && openModelAccessRole !== def.role) {
            ev.preventDefault?.();
            toggleModelAccessDropdown(def.role);
          }
        });
      }
    }
  }
  function serializeNativeModels(nativeModels) {
    const out = {};
    const src = nativeModels && typeof nativeModels === 'object' ? nativeModels : {};
    for (const [key, val] of Object.entries(src)) {
      if (!val || typeof val !== 'object') continue;
      const allowAsOrchestrator = val.allowAsOrchestrator !== false;
      const allowAsExecutor = val.allowAsExecutor !== false;
      const enabledInSelector = val.enabledInSelector !== false;
      if (!allowAsOrchestrator || !allowAsExecutor || !enabledInSelector) {
        const entry = { allowAsOrchestrator, allowAsExecutor };
        if (!enabledInSelector) entry.enabledInSelector = false;
        if (typeof val.displayName === 'string' && val.displayName.trim()) entry.displayName = val.displayName.trim();
        out[key] = entry;
      }
    }
    return out;
  }
  function renderOrchestrator() {
    const panel = $('#orchestrator-page');
    if (!panel || !H.orchestratorInput) return;
    const value = H.orchestratorInput(state.orchestrator);
    renderVisual(value);
    const orchEnabledEl = $('#orchestrator-enabled');
    if (orchEnabledEl) orchEnabledEl.checked = value.enabled;
    $('#orchestrator-executor-slot').value = value.executorSlot;
    const stockList = stockEntriesFor(value);

    const customIds = new Set();
    for (const wm of activeGeminiWebModels()) customIds.add(String(wm.id));
    for (const profile of state.profiles || []) {
      for (const m of profile.models || []) customIds.add(String(m.id));
    }
    const toCanonicalCustom = ref => (ref && !ref.startsWith('bridge-') && customIds.has(String(ref)) ? `bridge-${ref}` : (ref || ''));

    const plannerSelect = $('#orchestrator-model-id');
    if (plannerSelect) {
      const plannerItems = [];
      for (const stock of stockList) {
        const ov = nativeAllowedForStock(value.nativeModels, stock.id);
        if (ov ? ov.allowAsOrchestrator === false : !nativeRoleEntryAllowed(value.nativeModels, stock.id, 'allowAsOrchestrator')) continue;
        plannerItems.push(option(stock.id, `${stock.label} (Google)`));
      }
      for (const wm of activeGeminiWebModels()) {
        if (!geminiWebFlagsFor(wm.id).allowAsOrchestrator) continue;
        plannerItems.push(option(`bridge-${wm.id}`, geminiWebDisplayLabel(wm)));
      }
      for (const profile of state.profiles || []) {
        for (const model of profile.models || []) {
          const projected = H.modelInput(model);
          if (!projected.allowAsOrchestrator || model.enabled === false) continue;
          plannerItems.push(option(`bridge-${model.id}`, `${profile.name || ''} / ${model.label || model.model || ''}`.trim()));
        }
      }
      plannerSelect.replaceChildren(...plannerItems);
      const desiredPlanner = toCanonicalCustom(value.orchestratorModelId);
      const plannerValues = plannerItems.map(item => item.value);
      plannerSelect.value = plannerValues.includes(desiredPlanner)
        ? desiredPlanner
        : (plannerValues.includes('gemini-4-neon') ? 'gemini-4-neon' : (plannerValues[0] || 'gemini-4-neon'));
    }

    fillEffortSelect(
      $('#orchestrator-planner-effort'),
      effortLevelsForModel(plannerSelect?.value || 'gemini-4-neon', stockList),
      value.orchestratorEffort || 'high',
      'high',
      false
    );

    const targetSelect = $('#orchestrator-target-model');
    const current = toCanonicalCustom(value.executorModelId);
    const items = [option('', t('orchestratorAutoExecutor'))];
    for (const stock of stockList) {
      const ov = nativeAllowedForStock(value.nativeModels, stock.id);
      if (ov ? ov.allowAsExecutor === false : !nativeRoleEntryAllowed(value.nativeModels, stock.id, 'allowAsExecutor')) continue;
      items.push(option(stock.id, `${stock.label} (Google)`));
    }
    for (const wm of activeGeminiWebModels()) {
      if (!geminiWebFlagsFor(wm.id).allowAsExecutor) continue;
      items.push(option(`bridge-${wm.id}`, geminiWebDisplayLabel(wm)));
    }
    for (const profile of state.profiles || []) {
      for (const model of profile.models || []) {
        if (!H.modelInput(model).allowAsExecutor || model.enabled === false) continue;
        items.push(option(`bridge-${model.id}`, `${profile.name || ''} / ${model.label || model.model || ''}`.trim()));
      }
    }
    targetSelect.replaceChildren(...items);
    targetSelect.value = current;
    fillEffortSelect(
      $('#orchestrator-reasoning-effort'),
      targetSelect.value ? effortLevelsForModel(targetSelect.value, stockList) : ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      value.executorEffort || value.reasoningEffort || '',
      '',
      true
    );
    if ($('#orchestrator-strip-reasoning')) $('#orchestrator-strip-reasoning').checked = value.stripReasoningContent;
    const orchCtxSelect = $('#orchestrator-orch-context-limit');
    if (orchCtxSelect) orchCtxSelect.value = String(value.orchestratorContextLimit || 0);
    const execCtxSelect = $('#orchestrator-exec-context-limit');
    if (execCtxSelect) execCtxSelect.value = String(value.executorContextLimit || 0);
    updateEffectivePairContext(stockList);
    if ($('#orchestrator-route-log')) $('#orchestrator-route-log').checked = value.routeLogEnabled;
    if ($('#orchestrator-inject-roles')) $('#orchestrator-inject-roles').checked = value.injectFetchConfigRoles;

    renderModelAccess(value, stockList);
  }
  function readOrchestratorForm() {
    const nativeModels = serializeNativeModels(state.orchestrator && state.orchestrator.nativeModels);
    const plannerValue = $('#orchestrator-model-id')?.value || '';
    const plannerEffort = $('#orchestrator-planner-effort')?.value || '';
    const executorEffort = $('#orchestrator-reasoning-effort')?.value || '';
    const prevOrch = state.orchestrator || {};
    const enabledEl = $('#orchestrator-enabled');
    const routeLogEl = $('#orchestrator-route-log');
    const injectRolesEl = $('#orchestrator-inject-roles');
    const slotEl = $('#orchestrator-executor-slot');
    const stripEl = $('#orchestrator-strip-reasoning');
    return {
      enabled: enabledEl ? Boolean(enabledEl.checked) : prevOrch.enabled !== false,
      executorSlot: slotEl ? String(slotEl.value || '').trim() : String(prevOrch.executorSlot || ''),
      executorModelId: $('#orchestrator-target-model')?.value || prevOrch.executorModelId || '',
      orchestratorModelId: plannerValue,
      nativeModels,
      reasoningEffort: executorEffort,
      orchestratorEffort: plannerEffort,
      executorEffort,
      routeLogEnabled: routeLogEl ? Boolean(routeLogEl.checked) : prevOrch.routeLogEnabled === true,
      stripReasoningContent: stripEl ? Boolean(stripEl.checked) : prevOrch.stripReasoningContent !== false,
      injectFetchConfigRoles: injectRolesEl ? Boolean(injectRolesEl.checked) : prevOrch.injectFetchConfigRoles !== false,
      hubPatchEnabled: $('#orchestrator-hub-patch-enabled') ? $('#orchestrator-hub-patch-enabled').checked : true,
      contextWindowLimit: 0,
      orchestratorContextLimit: Number($('#orchestrator-orch-context-limit')?.value || 0) || 0,
      executorContextLimit: Number($('#orchestrator-exec-context-limit')?.value || 0) || 0,
    };
  }
  async function saveOrchestratorForm() {
    if (!available('saveOrchestrator')) { notify('unavailable', undefined, true); return; }
    const draft = readOrchestratorForm();
    if (H.validateOrchestratorDraft) {
      const errors = H.validateOrchestratorDraft(draft);
      if (errors.length) { notify(errors[0], undefined, true); return; }
    }
    await action(async () => {
      state.orchestrator = H.orchestratorInput(await call('saveOrchestrator', draft));
      renderOrchestrator();
      notify('orchestratorSaved');
    });
  }
  if ($('#orchestrator-save')) $('#orchestrator-save').addEventListener('click', () => void saveOrchestratorForm());
  if ($('#orchestrator-open-logs')) $('#orchestrator-open-logs').addEventListener('click', () => void action(() => call('openFolder', 'logs')));
  function renderVisual(valueOrch) {
    const value = valueOrch || (H.orchestratorInput ? H.orchestratorInput(state.orchestrator) : state.orchestrator || {});
    const uiS = state.uiSettings || { hideUpgradeBanner: false, hideClaudeQuota: false, showChatGoogleLimits: true, showGeminiWebUsage: true, showProviderInModelNames: false };
    if ($('#ui-hide-upgrade-banner')) $('#ui-hide-upgrade-banner').checked = uiS.hideUpgradeBanner === true;
    if ($('#ui-hide-claude-quota')) $('#ui-hide-claude-quota').checked = uiS.hideClaudeQuota === true;
    if ($('#ui-show-chat-google-limits')) $('#ui-show-chat-google-limits').checked = uiS.showChatGoogleLimits !== false;
    if ($('#ui-show-gemini-web-usage')) $('#ui-show-gemini-web-usage').checked = uiS.showGeminiWebUsage !== false;
    if ($('#ui-show-provider-in-model-names')) $('#ui-show-provider-in-model-names').checked = uiS.showProviderInModelNames === true;
    if ($('#orchestrator-hub-patch-enabled')) $('#orchestrator-hub-patch-enabled').checked = value.hubPatchEnabled !== false;
  }
  async function saveVisualUiSetting(key, nextVal, el) {
    state.uiSettings = { ...(state.uiSettings || {}), [key]: nextVal };
    try {
      if (available('saveUiSettings')) {
        const saved = await call('saveUiSettings', { [key]: nextVal });
        state.uiSettings = {
          ...state.uiSettings,
          hideUpgradeBanner: saved?.hideUpgradeBanner === true,
          hideClaudeQuota: saved?.hideClaudeQuota === true,
          showChatGoogleLimits: saved?.showChatGoogleLimits !== false,
          showGeminiWebUsage: saved?.showGeminiWebUsage !== false,
          showProviderInModelNames: saved?.showProviderInModelNames === true,
          routeHistoryLimit: saved?.routeHistoryLimit !== undefined ? saved.routeHistoryLimit : (state.uiSettings?.routeHistoryLimit || 25),
        };
      }
    } catch (err) {
      notify('saveFailed', { message: String(err && err.message || err) }, true);
      renderVisual();
      if (el) el.checked = !nextVal;
    }
  }
  if ($('#ui-hide-upgrade-banner')) $('#ui-hide-upgrade-banner').addEventListener('change', ev => {
    void saveVisualUiSetting('hideUpgradeBanner', Boolean(ev.target.checked), ev.target);
  });
  if ($('#ui-hide-claude-quota')) $('#ui-hide-claude-quota').addEventListener('change', ev => {
    void saveVisualUiSetting('hideClaudeQuota', Boolean(ev.target.checked), ev.target);
  });
  if ($('#ui-show-chat-google-limits')) $('#ui-show-chat-google-limits').addEventListener('change', ev => {
    void saveVisualUiSetting('showChatGoogleLimits', Boolean(ev.target.checked), ev.target);
  });
  if ($('#ui-show-gemini-web-usage')) $('#ui-show-gemini-web-usage').addEventListener('change', ev => {
    void saveVisualUiSetting('showGeminiWebUsage', Boolean(ev.target.checked), ev.target);
  });
  if ($('#ui-show-provider-in-model-names')) $('#ui-show-provider-in-model-names').addEventListener('change', ev => {
    void saveVisualUiSetting('showProviderInModelNames', Boolean(ev.target.checked), ev.target);
  });
  for (const id of ['#orchestrator-hub-patch-enabled', '#orchestrator-enabled', '#orchestrator-strip-reasoning', '#orchestrator-route-log', '#orchestrator-inject-roles']) {
    if ($(id)) $(id).addEventListener('change', () => void saveOrchestratorForm());
  }
  function windowForRef(ref, stockList, fallbackWin) {
    const clean = String(ref || '');
    if (findGeminiWebModelByRef(clean)) return 1000000;
    if (clean.startsWith('bridge-')) {
      const found = findCustomModelByCanonical(clean);
      return Number(found?.model?.contextWindow) || 0;
    }
    const key = clean || 'gemini-4-neon';
    const found = (stockList || []).find(item => item.id === key);
    return Number(found?.contextWindow) || fallbackWin || 0;
  }
  function applyCtxSelectLimits(selectEl, hintEl, maxWin) {
    if (!selectEl) return;
    for (const opt of [...selectEl.options]) {
      const v = Number(opt.value) || 0;
      opt.disabled = v > 0 && maxWin > 0 && v > maxWin;
    }
    if (Number(selectEl.value) > maxWin && maxWin > 0) selectEl.value = '0';
    if (hintEl) hintEl.textContent = maxWin > 0 ? t('orchContextMaxHint', { value: formatTokensShort(maxWin) }) : '—';
  }
  function updateEffectivePairContext(stockList) {
    const outEl = $('#orchestrator-effective-context');
    if (!outEl) return;
    const pWin = windowForRef($('#orchestrator-model-id')?.value || 'gemini-4-neon', stockList, 512000);
    const execRef = $('#orchestrator-target-model')?.value || '';
    const eWin = execRef ? windowForRef(execRef, stockList, 512000) : 512000;
    applyCtxSelectLimits($('#orchestrator-orch-context-limit'), $('#orchestrator-orch-ctx-max'), pWin);
    applyCtxSelectLimits($('#orchestrator-exec-context-limit'), $('#orchestrator-exec-ctx-max'), eWin);
    const orchLimit = Number($('#orchestrator-orch-context-limit')?.value) || 0;
    const execLimit = Number($('#orchestrator-exec-context-limit')?.value) || 0;
    const effOrch = orchLimit > 0 ? (pWin > 0 ? Math.min(pWin, orchLimit) : orchLimit) : pWin;
    const effExec = execLimit > 0 ? (eWin > 0 ? Math.min(eWin, execLimit) : execLimit) : eWin;
    outEl.textContent = t('orchContextStatusPair', {
      orch: effOrch > 0 ? formatTokensShort(effOrch) : '—',
      exec: effExec > 0 ? formatTokensShort(effExec) : '—',
    });
  }
  for (const id of ['#orchestrator-executor-slot', '#orchestrator-reasoning-effort', '#orchestrator-orch-context-limit', '#orchestrator-exec-context-limit']) {
    if ($(id)) $(id).addEventListener('change', () => void saveOrchestratorForm());
  }
  for (const id of ['#orchestrator-orch-context-limit', '#orchestrator-exec-context-limit']) {
    if ($(id)) $(id).addEventListener('input', () => updateEffectivePairContext(stockEntriesFor(H.orchestratorInput(state.orchestrator))));
  }
  if ($('#orchestrator-model-id')) $('#orchestrator-model-id').addEventListener('change', () => {
    const stockList = stockEntriesFor(H.orchestratorInput(state.orchestrator));
    fillEffortSelect($('#orchestrator-planner-effort'), effortLevelsForModel($('#orchestrator-model-id').value, stockList), '', 'high', false);
    updateEffectivePairContext(stockList);
    void saveOrchestratorForm();
  });
  if ($('#orchestrator-target-model')) $('#orchestrator-target-model').addEventListener('change', () => {
    const stockList = stockEntriesFor(H.orchestratorInput(state.orchestrator));
    const val = $('#orchestrator-target-model').value;
    fillEffortSelect($('#orchestrator-reasoning-effort'), val ? effortLevelsForModel(val, stockList) : ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], '', '', true);
    updateEffectivePairContext(stockList);
    void saveOrchestratorForm();
  });
  function createLockSvg() {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    rect.setAttribute('x', '5');
    rect.setAttribute('y', '11');
    rect.setAttribute('width', '14');
    rect.setAttribute('height', '10');
    rect.setAttribute('rx', '2');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M8 11V7a4 4 0 0 1 8 0v4');
    svg.append(rect, path);
    return svg;
  }
  function formatGwebStatusText(st) {
    if (!st || typeof st !== 'object') return t('gwebStatusStopped');
    let label = t('gwebStatusStopped');
    if (st.state === 'error' || st.error) label = `${t('gwebStatusError')}: ${safeMessage(st.error || st.message || '')}`;
    else if (st.loginRequired === true || st.state === 'login') label = t('gwebStatusLogin');
    else if (st.running === true && st.visible === false) label = t('gwebStatusHidden');
    else if (st.running === true && st.loggedIn === true) label = t('gwebStatusReady');
    else if (st.running === true) label = t('gwebStatusRunning');
    if (st.browserName) label += ` · ${st.browserName}`;
    return label;
  }
  function renderGoogleWebModels() {
    const listEl = $('#gweb-models-list');
    if (!listEl) return;
    const syncedEl = $('#gweb-models-synced');
    if (syncedEl) {
      if (state.geminiWebSyncing) {
        syncedEl.textContent = t('gwebSyncing');
      } else if (state.geminiWebSyncedAt) {
        const dt = new Date(state.geminiWebSyncedAt);
        const formatted = Number.isNaN(dt.getTime())
          ? state.geminiWebSyncedAt
          : new Intl.DateTimeFormat(state.language, { dateStyle: 'short', timeStyle: 'short' }).format(dt);
        syncedEl.textContent = t('gwebModelsSyncedAt', { time: formatted });
      } else {
        syncedEl.textContent = '';
      }
    }
    const syncBtn = $('#gweb-sync-models');
    if (syncBtn) {
      syncBtn.disabled = Boolean(state.geminiWebSyncing);
      syncBtn.textContent = state.geminiWebSyncing ? t('gwebSyncing') : t('gwebSyncModels');
    }
    const errBox = $('#gweb-sync-error');
    if (errBox) {
      const errMsg = state.geminiWebSyncing ? '' : String(state.geminiWebSyncError || '');
      errBox.hidden = !errMsg;
      errBox.textContent = errMsg ? t('gwebSyncFailed', { message: errMsg }) : '';
    }
    const models = Array.isArray(state.geminiWebModels) ? state.geminiWebModels : [];
    listEl.replaceChildren();
    if (!models.length) {
      listEl.append(element('p', 'small muted gweb-models-empty', t('gwebModelsEmpty')));
      return;
    }
    for (const wm of models) {
      if (!wm || !wm.id) continue;
      const locked = wm.locked === true;
      const row = element('div', `gweb-model-row${locked ? ' is-locked' : ''}`);
      row.dataset.modelId = String(wm.id);
      const info = element('div', 'gweb-model-info');
      const titleLine = element('div', 'gweb-model-title-line');
      if (locked) {
        const lockWrap = element('span', 'gweb-lock-icon');
        lockWrap.append(createLockSvg());
        titleLine.append(lockWrap);
      }
      titleLine.append(element('span', 'gweb-model-name', String(wm.label || wm.webName || wm.id)));
      const efforts = Array.isArray(wm.efforts) ? wm.efforts.filter(Boolean) : [];
      const effLabels = { low: state.language === 'ru' ? 'Низкий' : 'Low', medium: state.language === 'ru' ? 'Средний' : 'Medium', high: state.language === 'ru' ? 'Высокий' : 'High', extra_high: state.language === 'ru' ? 'Очень высокий' : 'Extra High', xhigh: state.language === 'ru' ? 'Очень высокий' : 'Extra High', max: state.language === 'ru' ? 'Максимум' : 'Max' };
      const effortText = efforts.length ? efforts.map(e => effLabels[e] || effortDisplayText(e)).join(' · ') : t('gwebModelStandard');
      titleLine.append(element('span', 'gweb-effort-badge', effortText));
      if (locked) {
        titleLine.append(element('span', 'gweb-locked-badge', t('gwebModelLocked')));
      }
      info.append(titleLine);
      if (locked && wm.lockReason) {
        info.append(element('span', 'small muted gweb-lock-reason', String(wm.lockReason)));
      }
      row.append(info);
      if (!locked) {
        const toggleLabel = element('label', 'provider-toggle gweb-model-toggle');
        const toggle = element('input');
        toggle.type = 'checkbox';
        toggle.className = 'provider-toggle-input';
        toggle.checked = wm.enabled !== false;
        toggle.setAttribute('aria-label', String(wm.label || wm.id));
        toggle.addEventListener('change', () => void action(async () => {
          const nextEnabled = toggle.checked === true;
          try {
            const res = await call('geminiWebAction', 'set-model-enabled', { modelId: wm.id, enabled: nextEnabled });
            if (Array.isArray(res?.models)) state.geminiWebModels = res.models;
            if (typeof res?.syncedAt === 'string') state.geminiWebSyncedAt = res.syncedAt;
            renderGoogleWebModels();
            renderOrchestrator();
          } catch (err) {
            toggle.checked = !nextEnabled;
            throw err;
          }
        }));
        toggleLabel.append(toggle, element('span', 'toggle-track'));
        row.append(toggleLabel);
      }
      listEl.append(row);
    }
  }
  function renderGoogleWeb() {
    const panel = $('#google-web-panel');
    if (!panel) return;
    const cfg = state.geminiWeb && typeof state.geminiWeb === 'object' ? state.geminiWeb : {};
    const enabledEl = $('#gweb-enabled');
    if (enabledEl) enabledEl.checked = cfg.enabled === true;
    const autoStartEl = $('#gweb-auto-start');
    if (autoStartEl) autoStartEl.checked = cfg.autoStart === true;
    const autoHideEl = $('#gweb-auto-hide');
    if (autoHideEl) autoHideEl.checked = cfg.autoHide !== false;
    renderGwebSafety(cfg);
    const pathEl = $('#gweb-chrome-path');
    if (pathEl && document.activeElement !== pathEl) pathEl.value = cfg.chromePath || '';
    const portEl = $('#gweb-cdp-port');
    if (portEl && document.activeElement !== portEl) portEl.value = String(cfg.cdpPort || 9333);
    const bodyEl = $('#gweb-body');
    if (bodyEl) bodyEl.classList.toggle('is-disabled', cfg.enabled !== true);
    const warnEl = $('#gweb-browser-warning');
    if (warnEl) {
      const v = state.geminiWebValidation;
      const msg = v && (v.warning || (v.valid === false && v.error) || (v.isChromium === false && (v.message || v.warning)))
        ? String(v.warning || v.error || v.message)
        : '';
      warnEl.hidden = !msg;
      warnEl.textContent = msg;
    }
    const statusEl = $('#gweb-status-bar');
    if (statusEl) statusEl.textContent = formatGwebStatusText(state.geminiWebStatus);
    const quotaEl = $('#gweb-quota-badge');
    if (quotaEl) {
      const q = state.geminiWebStatus?.usage;
      const h5 = q?.current?.remainingPct ?? q?.fiveHour?.remainingPct;
      const wk = q?.weekly?.remainingPct;
      if (Number.isFinite(h5) || Number.isFinite(wk)) {
        quotaEl.hidden = false;
        quotaEl.textContent = t('gwebQuotaText', {
          h5: Number.isFinite(h5) ? Math.round(h5) : '—',
          wk: Number.isFinite(wk) ? Math.round(wk) : '—',
        });
      } else {
        quotaEl.hidden = true;
        quotaEl.textContent = '';
      }
    }
    const pillsEl = $('#gweb-detected-list');
    if (pillsEl) {
      const browsers = Array.isArray(state.geminiWebBrowsers) ? state.geminiWebBrowsers : [];
      pillsEl.replaceChildren();
      if (!browsers.length) {
        pillsEl.hidden = true;
      } else {
        pillsEl.hidden = false;
        for (const b of browsers) {
          const pill = element('button', 'gweb-browser-pill', b.version ? `${b.name} (${b.version})` : b.name);
          pill.type = 'button';
          pill.title = b.path || '';
          if (cfg.chromePath && b.path && cfg.chromePath.toLowerCase() === b.path.toLowerCase()) pill.classList.add('is-active');
          pill.addEventListener('click', () => void saveGoogleWeb({ chromePath: b.path }));
          pillsEl.append(pill);
        }
      }
    }
    renderGoogleWebModels();
  }
  async function saveGoogleWeb(patch, opts = {}) {
    if (!available('saveGeminiWeb')) return;
    try {
      const next = {
        enabled: $('#gweb-enabled') ? $('#gweb-enabled').checked : (state.geminiWeb?.enabled === true),
        autoStart: $('#gweb-auto-start') ? $('#gweb-auto-start').checked : (state.geminiWeb?.autoStart === true),
        autoHide: $('#gweb-auto-hide') ? $('#gweb-auto-hide').checked : (state.geminiWeb?.autoHide !== false),
        safeMode: state.geminiWeb?.safeMode !== false,
        chromePath: $('#gweb-chrome-path') ? $('#gweb-chrome-path').value.trim() : (state.geminiWeb?.chromePath || ''),
        cdpPort: Number($('#gweb-cdp-port')?.value || state.geminiWeb?.cdpPort || 9333) || 9333,
        modelFlags: state.geminiWeb?.modelFlags || {},
        ...(patch && typeof patch === 'object' ? patch : {}),
      };
      if (patch && patch.safety && typeof patch.safety.profile === 'string' && (!patch || patch.safeMode === undefined)) {
        next.safeMode = patch.safety.profile !== 'fast';
      }
      const res = await call('saveGeminiWeb', next);
      if (res?.config) state.geminiWeb = res.config;
      if (Array.isArray(res?.models)) state.geminiWebModels = res.models;
      if (res?.syncedAt !== undefined && res?.syncedAt !== null) state.geminiWebSyncedAt = res.syncedAt;
      state.geminiWebValidation = res?.validation || null;
      if (res?.geminiWebSafety) state.geminiWebSafety = res.geminiWebSafety;
      else {
        const sCfg = state.geminiWeb?.safety || {};
        state.geminiWebSafety = {
          ...(state.geminiWebSafety || {}),
          profile: sCfg.profile || 'balanced',
          safeMode: sCfg.profile !== 'fast',
          limits: {
            m15: Number(sCfg.maxSendsPer15Min) || 0,
            h1: Number(sCfg.maxSendsPerHour) || 0,
            h24: Number(sCfg.maxSendsPerDay) || 0,
          },
          config: sCfg,
        };
      }
      renderGoogleWeb();
      renderOrchestrator();
      if (!opts.silent) notify('gwebSaved');
    } catch (err) {
      notify('actionError', { message: safeMessage(err?.message || String(err)) }, true);
    }
  }

  function setInputValIfNotFocused(id, value) {
    const el = $('#' + id);
    if (el && document.activeElement !== el) el.value = String(value);
  }
  function setInputCheckedIfNotFocused(id, checked) {
    const el = $('#' + id);
    if (el && document.activeElement !== el) el.checked = Boolean(checked);
  }

  function formatBreakerReason(breaker, safetyCfg) {
    const raw = String(breaker?.reason || 'safety_signal').toLowerCase();
    let reasonText = '';
    if (safetyCfg?.profile === 'fast' || /fast|no_pacing/.test(raw)) reasonText = t('gwebSafetyReasonFast');
    else if (/rate|limit|quota|429/.test(raw)) reasonText = t('gwebSafetyReasonRateLimit');
    else if (/captcha|verify|human|recaptcha/.test(raw)) reasonText = t('gwebSafetyReasonCaptcha');
    else if (/suspicious|traffic|abuse|unusual/.test(raw)) reasonText = t('gwebSafetyReasonSuspicious');
    else if (/login|auth|account|session/.test(raw)) reasonText = t('gwebSafetyReasonLogin');
    else reasonText = t('gwebSafetyReasonGeneric', { reason: breaker?.reason || raw });
    const ts = Number(breaker?.trippedAt) > 0 ? Number(breaker.trippedAt) : Date.now();
    const time = new Intl.DateTimeFormat(state.language, { timeStyle: 'medium' }).format(new Date(ts));
    return t('gwebSafetyPausedTitle', { reason: reasonText, time });
  }

  function renderGwebSafety(cfg) {
    const safetyObj = (state.geminiWebSafety && typeof state.geminiWebSafety === 'object') ? state.geminiWebSafety : null;
    const sCfg = (safetyObj?.config && typeof safetyObj.config === 'object')
      ? safetyObj.config
      : (cfg?.safety && typeof cfg.safety === 'object' ? cfg.safety : {});
    const profile = String(sCfg.profile || safetyObj?.profile || (cfg?.safeMode === false ? 'fast' : 'balanced'));

    const banner = $('#gweb-safety-banner');
    if (banner) {
      const paused = safetyObj?.breaker?.state === 'PAUSED_SAFETY';
      banner.hidden = !paused;
      const txt = $('#gweb-safety-banner-text');
      if (txt) txt.textContent = paused ? formatBreakerReason(safetyObj.breaker, sCfg) : '';
    }

    for (const btn of $$('[data-safety-profile]')) {
      const active = btn.getAttribute('data-safety-profile') === profile;
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      btn.classList.toggle('is-active', active);
    }

    const counts = safetyObj?.counts || { m15: 0, h1: 0, h24: 0 };
    const limits = safetyObj?.limits || {
      m15: Number(sCfg.maxSendsPer15Min) || 15,
      h1: Number(sCfg.maxSendsPerHour) || 45,
      h24: Number(sCfg.maxSendsPerDay) || 150,
    };
    const cText = $('#gweb-safety-counters-text');
    if (cText) {
      cText.textContent = t('gwebSafetyCountersText', {
        c15: counts.m15 || 0,
        l15: limits.m15 ?? '—',
        c1h: counts.h1 || 0,
        l1h: limits.h1 ?? '—',
        c24: counts.h24 || 0,
        l24: limits.h24 ?? '—',
      });
    }
    const sb = $('#gweb-safety-soft-backoff');
    if (sb) sb.hidden = !safetyObj?.softBackoffActive;

    const secToPair = (arr, def) => {
      const pair = Array.isArray(arr) && arr.length === 2 ? arr : def;
      return [Number(pair[0]) / 1000, Number(pair[1]) / 1000];
    };
    const [cdMin, cdMax] = secToPair(sCfg.cooldownMs, [2500, 6000]);
    setInputValIfNotFocused('gweb-safety-cd-min', cdMin);
    setInputValIfNotFocused('gweb-safety-cd-max', cdMax);
    const [bMin, bMax] = secToPair(sCfg.burstCooldownMs, [5000, 10000]);
    setInputValIfNotFocused('gweb-safety-burst-min', bMin);
    setInputValIfNotFocused('gweb-safety-burst-max', bMax);
    setInputValIfNotFocused('gweb-safety-presend-min', Array.isArray(sCfg.preSendPauseMs) ? sCfg.preSendPauseMs[0] : 800);
    setInputValIfNotFocused('gweb-safety-presend-max', Array.isArray(sCfg.preSendPauseMs) ? sCfg.preSendPauseMs[1] : 2200);
    setInputCheckedIfNotFocused('gweb-safety-reading', sCfg.readingDelayEnabled === true);
    const [rMin, rMax] = secToPair(sCfg.readingDelayMs, [3000, 12000]);
    setInputValIfNotFocused('gweb-safety-reading-min', rMin);
    setInputValIfNotFocused('gweb-safety-reading-max', rMax);
    setInputCheckedIfNotFocused('gweb-safety-microbreak', sCfg.microBreakEnabled === true);
    const [meMin, meMax] = Array.isArray(sCfg.microBreakEvery) ? sCfg.microBreakEvery : [8, 12];
    setInputValIfNotFocused('gweb-safety-mb-every-min', meMin);
    setInputValIfNotFocused('gweb-safety-mb-every-max', meMax);
    const [mbMin, mbMax] = secToPair(sCfg.microBreakMs, [30000, 75000]);
    setInputValIfNotFocused('gweb-safety-mb-min', mbMin);
    setInputValIfNotFocused('gweb-safety-mb-max', mbMax);
    setInputCheckedIfNotFocused('gweb-safety-caps', sCfg.capsEnabled !== false);
    setInputValIfNotFocused('gweb-safety-cap-15m', sCfg.maxSendsPer15Min ?? 15);
    setInputValIfNotFocused('gweb-safety-cap-1h', sCfg.maxSendsPerHour ?? 45);
    setInputValIfNotFocused('gweb-safety-cap-24h', sCfg.maxSendsPerDay ?? 150);
    setInputCheckedIfNotFocused('gweb-safety-short-typing', sCfg.shortTextTypingEnabled === true);
    setInputValIfNotFocused('gweb-safety-short-chars', sCfg.shortTextThresholdChars ?? 220);
    setInputCheckedIfNotFocused('gweb-safety-breaker', sCfg.circuitBreakerEnabled !== false);
  }

  function readPairFromInputs(minId, maxId, mult, fallback) {
    const a = Number($('#' + minId)?.value);
    const b = Number($('#' + maxId)?.value);
    let lo = Number.isFinite(a) && a >= 0 ? a : fallback[0] / mult;
    let hi = Number.isFinite(b) && b >= 0 ? b : fallback[1] / mult;
    if (lo > hi) hi = lo;
    return [Math.round(lo * mult), Math.round(hi * mult)];
  }

  function buildCustomSafetyPatch() {
    const base = (state.geminiWeb?.safety && typeof state.geminiWeb.safety === 'object') ? state.geminiWeb.safety : {};
    const numInt = (id, def) => {
      const n = Number($('#' + id)?.value);
      return Number.isFinite(n) && n >= 0 ? Math.round(n) : def;
    };
    return {
      ...base,
      profile: 'custom',
      cooldownMs: readPairFromInputs('gweb-safety-cd-min', 'gweb-safety-cd-max', 1000, [2500, 6000]),
      burstCooldownMs: readPairFromInputs('gweb-safety-burst-min', 'gweb-safety-burst-max', 1000, [5000, 10000]),
      preSendPauseMs: readPairFromInputs('gweb-safety-presend-min', 'gweb-safety-presend-max', 1, [800, 2200]),
      readingDelayEnabled: Boolean($('#gweb-safety-reading')?.checked),
      readingDelayMs: readPairFromInputs('gweb-safety-reading-min', 'gweb-safety-reading-max', 1000, [3000, 12000]),
      microBreakEnabled: Boolean($('#gweb-safety-microbreak')?.checked),
      microBreakEvery: readPairFromInputs('gweb-safety-mb-every-min', 'gweb-safety-mb-every-max', 1, [8, 12]).map(v => Math.max(1, v)),
      microBreakMs: readPairFromInputs('gweb-safety-mb-min', 'gweb-safety-mb-max', 1000, [30000, 75000]),
      capsEnabled: Boolean($('#gweb-safety-caps')?.checked),
      maxSendsPer15Min: numInt('gweb-safety-cap-15m', 15),
      maxSendsPerHour: numInt('gweb-safety-cap-1h', 45),
      maxSendsPerDay: numInt('gweb-safety-cap-24h', 150),
      shortTextTypingEnabled: Boolean($('#gweb-safety-short-typing')?.checked),
      shortTextThresholdChars: numInt('gweb-safety-short-chars', 220),
      circuitBreakerEnabled: Boolean($('#gweb-safety-breaker')?.checked),
    };
  }

  let gwebSafetySaveTimer = null;
  function saveGwebSafetyFromDrawer(immediate) {
    if (gwebSafetySaveTimer) { clearTimeout(gwebSafetySaveTimer); gwebSafetySaveTimer = null; }
    const run = () => {
      gwebSafetySaveTimer = null;
      void saveGoogleWeb({ safety: buildCustomSafetyPatch() }, { silent: true });
    };
    if (immediate) run();
    else gwebSafetySaveTimer = setTimeout(run, 350);
  }

  for (const btn of $$('[data-safety-profile]')) {
    btn.addEventListener('click', () => {
      const prof = btn.getAttribute('data-safety-profile');
      if (!prof) return;
      for (const b of $$('[data-safety-profile]')) {
        b.setAttribute('aria-pressed', b === btn ? 'true' : 'false');
        b.classList.toggle('is-active', b === btn);
      }
      if (prof === 'custom') {
        const drawer = $('#gweb-safety-drawer');
        if (drawer) drawer.open = true;
      }
      void saveGoogleWeb({ safety: { profile: prof } }, { silent: prof === 'custom' });
    });
  }
  for (const id of [
    'gweb-safety-cd-min', 'gweb-safety-cd-max',
    'gweb-safety-burst-min', 'gweb-safety-burst-max',
    'gweb-safety-presend-min', 'gweb-safety-presend-max',
    'gweb-safety-reading-min', 'gweb-safety-reading-max',
    'gweb-safety-mb-every-min', 'gweb-safety-mb-every-max',
    'gweb-safety-mb-min', 'gweb-safety-mb-max',
    'gweb-safety-cap-15m', 'gweb-safety-cap-1h', 'gweb-safety-cap-24h',
    'gweb-safety-short-chars',
  ]) {
    $('#' + id)?.addEventListener('input', () => {
      for (const b of $$('[data-safety-profile]')) {
        const isC = b.getAttribute('data-safety-profile') === 'custom';
        b.setAttribute('aria-pressed', isC ? 'true' : 'false');
        b.classList.toggle('is-active', isC);
      }
      saveGwebSafetyFromDrawer(false);
    });
  }
  for (const id of ['gweb-safety-reading', 'gweb-safety-microbreak', 'gweb-safety-caps', 'gweb-safety-short-typing', 'gweb-safety-breaker']) {
    $('#' + id)?.addEventListener('change', () => saveGwebSafetyFromDrawer(true));
  }
  if ($('#gweb-safety-reset-breaker')) $('#gweb-safety-reset-breaker').addEventListener('click', () => void action(async () => {
    const res = await call('geminiWebAction', 'reset-breaker');
    const safety = res?.safety && typeof res.safety === 'object' ? res.safety : res;
    if (safety && typeof safety === 'object') state.geminiWebSafety = safety;
    renderGoogleWeb();
    notify('gwebSafetyResetDone');
  }));
  if ($('#gweb-safety-reset-counters')) $('#gweb-safety-reset-counters').addEventListener('click', () => void action(async () => {
    const res = await call('geminiWebAction', 'reset-counters');
    const safety = res?.safety && typeof res.safety === 'object' ? res.safety : res;
    if (safety && typeof safety === 'object') state.geminiWebSafety = safety;
    renderGoogleWeb();
    notify('gwebSafetyCountersResetDone');
  }));
  if ($('#gweb-safety-open-browser')) $('#gweb-safety-open-browser').addEventListener('click', () => void action(async () => {
    state.geminiWebStatus = await call('geminiWebAction', 'show');
    renderGoogleWeb();
  }));

  if ($('#gweb-enabled')) $('#gweb-enabled').addEventListener('change', ev => void saveGoogleWeb({ enabled: ev.target.checked === true }));
  if ($('#gweb-auto-start')) $('#gweb-auto-start').addEventListener('change', ev => void saveGoogleWeb({ autoStart: ev.target.checked === true }));
  if ($('#gweb-auto-hide')) $('#gweb-auto-hide').addEventListener('change', ev => void saveGoogleWeb({ autoHide: ev.target.checked === true }));
  if ($('#gweb-chrome-path')) $('#gweb-chrome-path').addEventListener('change', ev => void saveGoogleWeb({ chromePath: ev.target.value.trim() }));
  if ($('#gweb-cdp-port')) $('#gweb-cdp-port').addEventListener('change', ev => void saveGoogleWeb({ cdpPort: Number(ev.target.value) || 9333 }));
  if ($('#gweb-scan')) $('#gweb-scan').addEventListener('click', () => void action(async () => {
    const res = await call('scanGeminiWebBrowsers');
    state.geminiWebBrowsers = Array.isArray(res?.browsers) ? res.browsers : [];
    renderGoogleWeb();
    if (!state.geminiWebBrowsers.length) notify('gwebNoBrowsersFound', undefined, true);
  }));
  if ($('#gweb-browse')) $('#gweb-browse').addEventListener('click', () => void action(async () => {
    const res = await call('pickGeminiWebBrowser');
    if (res && !res.canceled && res.path) {
      state.geminiWebValidation = res.validation || null;
      if ($('#gweb-chrome-path')) $('#gweb-chrome-path').value = res.path;
      await saveGoogleWeb({ chromePath: res.path });
    }
  }));
  if ($('#gweb-show')) $('#gweb-show').addEventListener('click', () => void action(async () => {
    state.geminiWebStatus = await call('geminiWebAction', 'show');
    renderGoogleWeb();
  }));
  if ($('#gweb-hide')) $('#gweb-hide').addEventListener('click', () => void action(async () => {
    state.geminiWebStatus = await call('geminiWebAction', 'hide');
    renderGoogleWeb();
  }));
  if ($('#gweb-stop')) $('#gweb-stop').addEventListener('click', () => void action(async () => {
    state.geminiWebStatus = await call('geminiWebAction', 'close');
    renderGoogleWeb();
  }));
  if ($('#gweb-check')) $('#gweb-check').addEventListener('click', () => void action(async () => {
    state.geminiWebStatus = await call('geminiWebAction', 'status', { manual: true });
    if (state.geminiWebStatus?.safety) state.geminiWebSafety = state.geminiWebStatus.safety;
    if (Array.isArray(state.geminiWebStatus?.models) && state.geminiWebStatus.models.length) {
      state.geminiWebModels = state.geminiWebStatus.models;
    }
    if (typeof state.geminiWebStatus?.syncedAt === 'string') state.geminiWebSyncedAt = state.geminiWebStatus.syncedAt;
    renderGoogleWeb();
    renderOrchestrator();
  }));
  if ($('#gweb-sync-models')) $('#gweb-sync-models').addEventListener('click', async () => {
    if (state.geminiWebSyncing) return;
    state.geminiWebSyncing = true;
    state.geminiWebSyncError = '';
    renderGoogleWeb();
    try {
      const res = await call('geminiWebAction', 'sync-models');
      const payload = (res && typeof res === 'object' && res.action === 'sync-models' && res.result && typeof res.result === 'object') ? res.result : res;
      const ok = payload && payload.ok !== false && res?.ok !== false && Array.isArray(payload.models) && payload.models.length > 0;
      if (!ok) {
        state.geminiWebSyncError = String(payload?.error || res?.error || t('gwebSyncEmpty'));
        if (Array.isArray(payload?.models)) state.geminiWebModels = payload.models;
      } else {
        state.geminiWebModels = payload.models;
        state.geminiWebSyncError = '';
        if (payload.syncedAt !== undefined && payload.syncedAt !== null) state.geminiWebSyncedAt = payload.syncedAt;
        if (state.geminiWeb && state.geminiWeb.enabled !== true) {
          // Enable provider in local state so models are immediately usable; user can save if desired.
          state.geminiWebModels = payload.models;
        }
        try {
          const gw = available('getGeminiWeb') ? await call('getGeminiWeb') : null;
          if (gw && Array.isArray(gw.models) && gw.models.length) state.geminiWebModels = gw.models;
        } catch { /* best effort */ }
      }
    } catch (err) {
      state.geminiWebSyncError = safeMessage(err?.message || String(err));
    } finally {
      state.geminiWebSyncing = false;
      renderGoogleWeb();
      renderOrchestrator();
    }
  });
  if ($('#orchestrator-planner-effort')) $('#orchestrator-planner-effort').addEventListener('change', () => void saveOrchestratorForm());
  setupOverlay();
  if (window.AgavaSelect && typeof window.AgavaSelect.enhance === 'function') window.AgavaSelect.enhance(document);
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
    state.orchestrator = H.orchestratorInput(initial.orchestrator);
    if (initial.geminiWeb && typeof initial.geminiWeb === 'object') state.geminiWeb = initial.geminiWeb;
    if (initial.geminiWebSafety && typeof initial.geminiWebSafety === 'object') state.geminiWebSafety = initial.geminiWebSafety;
    if (Array.isArray(initial.geminiWebModels)) state.geminiWebModels = initial.geminiWebModels;
    if (available('getGeminiWeb')) {
      try {
        const gw = await call('getGeminiWeb');
        if (gw && typeof gw === 'object') {
          if (gw.config) state.geminiWeb = gw.config;
          if (gw.geminiWebSafety) state.geminiWebSafety = gw.geminiWebSafety;
          if (Array.isArray(gw.models)) state.geminiWebModels = gw.models;
          if (typeof gw.syncedAt === 'string') state.geminiWebSyncedAt = gw.syncedAt;
          state.geminiWebValidation = gw.validation || null;
        }
      } catch { /* optional */ }
    }
    if (available('getUiSettings')) {
      try {
        const uis = await call('getUiSettings');
        if (uis && typeof uis === 'object') {
          state.uiSettings = {
            hideUpgradeBanner: uis.hideUpgradeBanner === true,
            hideClaudeQuota: uis.hideClaudeQuota === true,
            showChatGoogleLimits: uis.showChatGoogleLimits !== false,
            showGeminiWebUsage: uis.showGeminiWebUsage !== false,
            showProviderInModelNames: uis.showProviderInModelNames === true,
            routeHistoryLimit: uis.routeHistoryLimit === 'all' || Number(uis.routeHistoryLimit) === 100 ? (uis.routeHistoryLimit === 'all' ? 'all' : 100) : 25,
          };
        }
      } catch { /* optional */ }
    }
    state.stockCatalogModels = Array.isArray(initial.stockCatalogModels) ? initial.stockCatalogModels : [];
    state.secureStorage = initial.secureStorage !== false;
    state.integrationAutoUpdate = initial.integrationAutoUpdate === true;
    $('#install-dir').value = initial.installDir || '';
    if (initial.overlayState && (!overlay.active || (initial.overlayState.open && !overlay.open))) receiveOverlayState(initial.overlayState);
    renderLanguage();
    renderGooglePrompt(); renderGlobalPrompt(); renderHotkey(); renderGoogleWeb();
    requestAnimationFrame(() => {
      renderDiagnosticSelectors(); renderWatchdog(); renderStatus();
      if (available('status')) void call('status').then(value => { state.status = value; renderStatus(); }).catch(() => {});
    });
    if (!state.secureStorage) notify('encryptionUnavailable', undefined, true);
  });
  const startGwebSafetyPoll = typeof window !== 'undefined' && typeof window.setInterval === 'function'
    ? window.setInterval.bind(window)
    : (typeof setInterval === 'function' ? setInterval : null);
  startGwebSafetyPoll?.(() => {
    if (state.busy || document.hidden || !available('geminiWebAction')) return;
    if ($('#google-web-panel')?.hidden) return;
    void call('geminiWebAction', 'safety').then(res => {
      const s = res?.safety && typeof res.safety === 'object' ? res.safety : res;
      if (s && typeof s === 'object' && s.breaker) {
        state.geminiWebSafety = s;
        renderGwebSafety(state.geminiWeb || {});
      }
    }).catch(() => {});
  }, 15000);
})();
