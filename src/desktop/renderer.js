'use strict';

// No provider data is ever interpreted as HTML. All I/O goes through the isolated preload.
(() => {
  const $ = selector => document.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const H = window.BridgeUI;
  const I = window.BridgeI18n;
  const state = {
    profiles: [], providerPresets: [], customPresets: [], presetMap: new Map(), language: 'ru', theme: 'purple',
    editing: null, dirty: false, busy: false, locks: new Map(), secureStorage: true,
    version: '', supportedVersion: '', selected: new Map(), discovery: [],
    prepared: false, preparedDir: '', plan: null, inspection: null, cautionConfirmed: false, cautionKey: '',
    report: null, relays: null, compatibility: null, login: null, smart: null, notice: null, formError: null,
    integrationAutoUpdate: false, watchdogEvent: null,
    googlePrompt: { enabled: false, mode: 'replace', preset: 'opencode', text: '', preserveIdeBase: true, captureSystemPrompt: false },
    bypass: { proxyEnabled: false, proxyMode: 'custom', proxyUrl: '', injectChildProxyEnv: false, strictProxyNoFallback: false },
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
    state.selected.clear();
    renderProfiles();
    renderDiagnosticSelectors();
    renderRelays();
  }
  function count(value) { return new Intl.NumberFormat(state.language).format(Number(value) || 0); }
  function displayUrl(value) {
    try {
      const url = new URL(value);
      if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && !['', '/', '/v1', '/v1/', '/api/v1'].includes(url.pathname)) return `${url.origin}/…`;
      return `${url.origin}${url.pathname}`;
    } catch { return t('urlInvalid'); }
  }
  function selectedFor(profile) {
    if (!state.selected.has(profile.id)) state.selected.set(profile.id, new Set());
    return state.selected.get(profile.id);
  }
  function renderProfiles() {
    const container = $('#profiles');
    container.replaceChildren();
    $('#profile-count').textContent = state.profiles.length;
    $('#empty').hidden = state.profiles.length !== 0;
    const query = $('#profile-search').value;
    const filter = $('#model-filter').value;
    let matchedModels = 0;
    let matchedProfiles = 0;
    for (const profile of state.profiles) {
      const models = H.visibleModels(profile, query, filter);
      if (!models.length && (query || filter !== 'all' || profile.models?.length)) continue;
      matchedModels += models.length;
      matchedProfiles++;
      const card = element('article', 'profile-card');
      const top = element('div', 'card-top');
      const title = element('div', 'card-title');
      title.append(element('h2', '', profile.name));
      title.append(element('p', '', `${displayUrl(profile.baseUrl)} · ${profile.apiMode === 'anthropic' ? 'Anthropic Messages' : profile.apiMode === 'responses' ? 'Responses' : 'Chat Completions'}`));
      const badges = element('div', 'badges');
      badges.append(element('span', `pill ${profile.enabled === false ? 'off' : ''}`, t(profile.enabled === false ? 'disabled' : 'enabled')),
        element('span', 'small muted', profile.keyHint ? t('savedKey', { hint: profile.keyHint }) : t('noKey')));
      if (profile.relay?.enabled) badges.append(element('span', 'pill', t('relayEnabled')));
      if (profile.spoofOpenCode === true) badges.append(element('span', 'pill', t('opencodeProfileBadge')));
      if (profile.normalizeCompatState === true) badges.append(element('span', 'pill', t('normalizeCompatBadge')));
      if (profile.systemPromptEnabled === true && profile.systemPromptMode !== 'off') badges.append(element('span', 'pill', t('systemPromptBadge')));
      title.append(badges);
      const actions = element('div', 'card-actions');
      const enabled = button(profile.enabled === false ? 'enable' : 'disable', () => void action(async () => {
        adoptProfiles(await call('save', H.profileInput(profile, { enabled: profile.enabled === false })));
        notify('statusSaved');
      }), 'small');
      enabled.setAttribute('aria-pressed', String(profile.enabled !== false));
      actions.append(enabled, button('edit', () => openEditor(profile), 'small'),
        button('duplicate', () => void action(async () => {
          if (!window.confirm(t('duplicateConfirm', { name: profile.name }))) return;
          adoptProfiles(await call('duplicate', profile.id)); notify('duplicated');
        }), 'small'), button('delete', () => void action(async () => {
          if (!window.confirm(t('deleteConfirm', { name: profile.name }))) return;
          adoptProfiles(await call('remove', profile.id)); notify('removed');
        }), 'small danger'));
      actions.children[2].disabled = !available('duplicate');
      top.append(title, actions);
      card.append(top);
      const selected = selectedFor(profile);
      const bulk = element('div', 'model-toolbar');
      const allLabel = element('label', 'checkbox');
      const all = element('input'); all.type = 'checkbox';
      allLabel.append(all, element('span', '', t('selectVisible')));
      const selectedCount = element('span', 'small muted');
      const enable = button('enableSelected', () => void bulkEnable(profile, true), 'small');
      const disable = button('disableSelected', () => void bulkEnable(profile, false), 'small');
      const sync = () => {
        all.checked = models.length > 0 && models.every(model => selected.has(model.id));
        all.indeterminate = models.some(model => selected.has(model.id)) && !all.checked;
        selectedCount.textContent = t('selectedCount', { count: selected.size });
        enable.disabled = disable.disabled = !selected.size || !available('setModelsEnabled');
      };
      all.addEventListener('change', () => {
        for (const model of models) all.checked ? selected.add(model.id) : selected.delete(model.id);
        for (const input of $$('.model-select', card)) input.checked = selected.has(input.dataset.id);
        sync();
      });
      bulk.append(allLabel, selectedCount, enable, disable);
      card.append(bulk);
      for (const model of models) {
        const row = element('div', 'model-row');
        const select = element('input', 'model-select'); select.type = 'checkbox'; select.dataset.id = model.id;
        select.checked = selected.has(model.id);
        select.setAttribute('aria-label', t('selectModel', { name: model.label || model.model }));
        select.addEventListener('change', () => { select.checked ? selected.add(model.id) : selected.delete(model.id); sync(); });
        const info = element('div', 'model-info');
        info.append(element('strong', '', model.label || model.model), element('code', '', model.model));
        const detail = element('div', 'model-meta');
        detail.append(element('span', 'small muted', t('contextSummary', { context: count(model.contextWindow), output: count(model.maxOutputTokens) })));
        const modelEnabled = model.enabled !== false;
        const toggle = button(modelEnabled ? 'enabled' : 'disabled', () => void action(async () => {
          adoptProfiles(await call('setModelsEnabled', profile.id, [model.id], !modelEnabled, profile.revision));
          notify(profile.enabled === false ? 'bulkProviderDisabled' : 'statusSaved');
        }), `small status-toggle ${modelEnabled ? '' : 'off'}`);
        toggle.setAttribute('aria-label', `${t('enableModel')}: ${model.label || model.model}`);
        toggle.setAttribute('aria-pressed', String(modelEnabled));
        toggle.disabled = !available('setModelsEnabled');
        detail.append(toggle);
        if (profile.enabled === false) detail.append(element('span', 'small muted', t('providerDisabled')));
        const test = button('test', () => {
          selectPage('diagnostics');
          $('#diagnostic-provider').value = profile.id;
          renderDiagnosticModels(model.id);
          $('#diagnostic-kind').focus();
        }, 'small');
        test.title = t('testTitle');
        row.append(select, info, detail, test);
        card.append(row);
      }
      sync();
      container.append(card);
    }
    $('#no-results').hidden = !state.profiles.length || matchedProfiles > 0;
    $('#profile-results').textContent = t('profileResults', { providers: matchedProfiles, models: matchedModels });
    lockControls();
  }
  async function bulkEnable(profile, enabled) {
    await action(async () => {
      const ids = [...selectedFor(profile)];
      if (!ids.length) return;
      adoptProfiles(await call('setModelsEnabled', profile.id, ids, enabled, profile.revision));
      notify(profile.enabled === false && enabled ? 'bulkProviderDisabled' : 'statusSaved');
    });
  }
  function translate(root = document) {
    for (const node of $$('[data-i18n]', root)) node.textContent = t(node.dataset.i18n);
    for (const [attribute, dataset] of [['placeholder', 'i18nPlaceholder'], ['aria-label', 'i18nAria'], ['title', 'i18nTitle']]) {
      for (const node of $$(`[data-${dataset.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}]`, root)) node.setAttribute(attribute, t(node.dataset[dataset]));
    }
  }
  function renderTheme() {
    document.documentElement.setAttribute('data-theme', state.theme);
    $('#theme').value = $('#editor-theme').value = state.theme;
    for (const swatch of $$('[data-theme-swatch]')) swatch.classList.toggle('active', swatch.dataset.themeSwatch === state.theme);
  }
  function changeTheme(value) {
    const previous = state.theme;
    if (!H.THEMES.includes(value) || state.busy || value === previous) { renderTheme(); return; }
    if (!available('setTheme')) { renderTheme(); notify('themeUnavailable', undefined, true); return; }
    // Appearance is global, not part of the provider draft. Never rebuild editor fields here.
    state.theme = value;
    renderTheme();
    void action(async () => {
      try {
        const saved = await call('setTheme', value);
        if (saved !== value) throw new Error(t('themeSaveFailed'));
      } catch {
        state.theme = previous;
        renderTheme();
        if ($('#profile-dialog').open) showFormError(['themeSaveFailed']);
        else notify('themeSaveFailed', undefined, true);
      }
    });
  }
  function syncGooglePromptOptions() {
    const enabled = $('#google-prompt-enabled').checked;
    const options = $('#google-prompt-options');
    if (options) options.hidden = !enabled;
    const mode = $('#google-prompt-mode').value;
    const preset = $('#google-prompt-preset').value;
    for (const id of ['google-prompt-mode', 'google-prompt-preset', 'google-prompt-text', 'google-prompt-capture']) {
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
    $('#google-prompt-mode').value = prompt.mode === 'append' ? 'append' : 'replace';
    $('#google-prompt-preset').value = prompt.preset || 'opencode';
    $('#google-prompt-text').value = prompt.text || '';
    $('#google-prompt-preserve').checked = prompt.preserveIdeBase !== false;
    $('#google-prompt-capture').checked = prompt.captureSystemPrompt === true;
    syncGooglePromptOptions();
  }
  function readGooglePrompt() {
    return {
      enabled: $('#google-prompt-enabled').checked,
      mode: $('#google-prompt-mode').value,
      preset: $('#google-prompt-preset').value,
      text: $('#google-prompt-text').value,
      preserveIdeBase: $('#google-prompt-preserve').checked,
      captureSystemPrompt: $('#google-prompt-capture').checked,
    };
  }
  async function saveGooglePrompt() {
    if (!available('saveGoogleSystemPrompt')) return;
    try {
      state.googlePrompt = await call('saveGoogleSystemPrompt', readGooglePrompt());
    } catch (error) {
      notify('actionError', { message: safeMessage(error?.message || t('genericError')) }, true);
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
  function renderLanguage() {
    document.documentElement.lang = state.language;
    translate();
    renderTheme();
    $('#language').value = $('#editor-language').value = state.language;
    $('#app-version').textContent = state.version ? `v${state.version}` : '';
    document.title = `AGAVA · ${state.version || '1.2.1'}`;
    $('#supported-version').textContent = state.supportedVersion || '—';
    $('#dialog-title').textContent = t(state.editing ? 'editProvider' : 'addProvider');
    updateDraftStatus(); updateKeyHelp(); renderPresetOptions(); updateModelHeadings();
    for (const row of $$('.model-form')) renderModelNote(row);
    renderNotice(); renderFormError(); renderProfiles(); renderDiagnosticSelectors(); renderReport();
    renderInspection(); renderPlan(); renderRelays(); renderCompatibility(); renderLogin(); renderSmartPreview();
    renderWatchdog(); renderBackupChain(); renderBypass();
    refreshControls(); lockControls();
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
    if ($('#profile-dialog').open) return;
    for (const nav of $$('.nav')) {
      nav.classList.toggle('active', nav.dataset.page === page);
      if (nav.dataset.page === page) nav.setAttribute('aria-current', 'page'); else nav.removeAttribute('aria-current');
    }
    for (const name of ['providers', 'diagnostics', 'bypass', 'integration']) $(`#${name}-page`).hidden = page !== name;
    if (focus) {
      const title = $(`#${page}-title`); title.tabIndex = -1; title.focus();
    }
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
  function syncCompaction(row) {
    const range = row.querySelector('.compaction-percent');
    row.querySelector('.compaction-percent-value').textContent = `${range.value}%`;
    range.setAttribute('aria-valuetext', `${range.value}%`);
    range.disabled = state.busy || !row.querySelector('.early-compaction').checked;
  }
  function writeModel(row, input) {
    const model = H.modelValues(input);
    row.dataset.id = model.id || '';
    row.dataset.presetId = model.presetId || '';
    for (const [selector, key] of [['.model-id', 'model'], ['.model-label', 'label'], ['.context-window', 'contextWindow'],
      ['.output-tokens', 'maxOutputTokens'], ['.reasoning-effort', 'reasoningEffort'], ['.token-parameter', 'tokenParameter'],
      ['.parameter-mode', 'parameterMode'], ['.temperature', 'temperature'], ['.top-p', 'topP']]) row.querySelector(selector).value = model[key] ?? '';
    row.querySelector('.supports-images').checked = model.supportsImages === true;
    row.querySelector('.early-compaction').checked = model.earlyCompaction === true;
    row.querySelector('.compaction-percent').value = model.compactionPercent;
    syncCompaction(row);
    row.querySelector('.model-enabled').checked = model.enabled !== false;
    row.querySelector('.model-preset').value = model.presetId || '';
  }
  function readModel(row) {
    return {
      id: row.dataset.id || undefined, model: row.querySelector('.model-id').value.trim(), label: row.querySelector('.model-label').value.trim(),
      contextWindow: row.querySelector('.context-window').value.trim() === '' ? undefined : Number(row.querySelector('.context-window').value),
      maxOutputTokens: row.querySelector('.output-tokens').value.trim() === '' ? undefined : Number(row.querySelector('.output-tokens').value),
      reasoningEffort: row.querySelector('.reasoning-effort').value, tokenParameter: row.querySelector('.token-parameter').value,
      parameterMode: row.querySelector('.parameter-mode').value,
      earlyCompaction: row.querySelector('.early-compaction').checked,
      compactionPercent: Number(row.querySelector('.compaction-percent').value),
      temperature: H.optionalNumber(row.querySelector('.temperature').value, 0, 2), topP: H.optionalNumber(row.querySelector('.top-p').value, 0, 1),
      supportsImages: row.querySelector('.supports-images').checked, enabled: row.querySelector('.model-enabled').checked,
      presetId: row.dataset.presetId || undefined,
    };
  }
  function addModel(model = {}, existing = false) {
    const row = $('#model-template').content.firstElementChild.cloneNode(true);
    row.dataset.existing = String(existing);
    writeModel(row, model); translate(row);
    row.querySelector('.early-compaction').addEventListener('change', () => syncCompaction(row));
    row.querySelector('.compaction-percent').addEventListener('input', () => syncCompaction(row));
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
        earlyCompaction: current.earlyCompaction, compactionPercent: current.compactionPercent, presetId: undefined });
      row._suggestion = suggestion; renderModelNote(row); row.querySelector('details').open = true; markDirty();
    }, true));
    row.querySelector('.apply-model-preset').addEventListener('click', () => void action(async () => {
      const current = readModel(row);
      const mode = row.querySelector('.model-preset').value;
      if (!current.model) { showFormError(['chooseModelId']); return; }
      if (!mode) { showFormError(['chooseModeError']); return; }
      if (!window.confirm(t('modeConfirm', { mode: t(mode === 'provider-default' ? 'providerDefault' : mode) }))) return;
      const resolved = await call('applyModelPreset', mode, H.modelInput(current), $('#api-mode').value);
      writeModel(row, { ...H.modelValues(resolved), id: current.id, model: current.model, label: current.label, enabled: current.enabled });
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
    $('#normalize-compat').checked = profile.normalizeCompatState === true;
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
    $('#profile-form').reset(); $('#editor-language').value = state.language; renderTheme(); $('#preset').value = ''; $('#custom-preset-name').value = '';
    $('#discovery-panel').hidden = true; $('#discovered-models').replaceChildren();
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
      normalizeCompatState: $('#normalize-compat').checked,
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
    state.discovery = H.normalizeDiscovered(await call('listModels', state.editing.id));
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
    const key = /auth|access|forbidden/.test(value) ? 'categoryAuth' : /rate|quota/.test(value) ? 'categoryRate' :
      /timeout/.test(value) ? 'categoryTimeout' : /network|connect/.test(value) ? 'categoryNetwork' : /protocol|format|response/.test(value) ? 'categoryProtocol' : 'categoryOther';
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
    const enabled = $('#system-prompt-enabled')?.checked === true;
    const preset = $('#system-prompt-preset-select')?.value || 'custom';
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
    if (state.busy) return;
    for (const [id, method] of [['import-profiles', 'importProfiles'], ['export-profiles', 'exportProfiles'], ['save-preset', 'savePreset'],
      ['refresh-relays', 'relayStatus'], ['open-config', 'openFolder'], ['open-release', 'openFolder'],
      ['open-system-prompt-file', 'openSystemPromptFile'], ['open-system-prompt-folder', 'openFolder'],
      ['smart-setup', 'smartSetup'], ['run-compatibility', 'compatibility'], ['run-login-doctor', 'loginDoctor'], ['open-support', 'openSupport']]) {
      const node = $(`#${id}`); if (!node) continue; node.disabled = !available(method); node.title = available(method) ? '' : t('unavailable');
    }
    syncSystemPromptOptions();
    syncGooglePromptOptions();
    for (const id of ['theme', 'editor-theme']) {
      const node = $(`#${id}`);
      node.disabled = !available('setTheme');
      node.title = t(available('setTheme') ? 'themeHelp' : 'themeUnavailable');
    }
    const entry = state.presetMap.get($('#preset').value);
    $('#apply-provider-preset').disabled = !entry;
    $('#remove-preset').disabled = entry?.kind !== 'custom' || !available('removePreset');
    $('#discover-models').disabled = !state.editing || !available('listModels');
    $('#run-diagnostics').disabled = !$('#diagnostic-model').value || !available('testModel');
    $('#clear-report').disabled = !state.report;
    $('#relay-proxy-url').disabled = $('#relay-proxy-mode').value !== 'custom';
    $('#prepare').disabled = !available('prepare') || !canPrepare();
    $('#apply').disabled = !available('apply') || !canApply();
    $('#restore').disabled = !available('restore') || !state.inspection?.installed || state.inspection?.running !== false;
    $('#integration-auto-update').disabled = !available('setIntegrationAutoUpdate') || state.busy;
    $('#prune-backups').disabled = !available('pruneBackups') || !(state.inspection?.backupChain || []).length;
    for (const row of $$('.model-form')) {
      syncCompaction(row);
      row.querySelector('.autofill-model').disabled = !available('modelDefaults');
      row.querySelector('.apply-model-preset').disabled = !available('applyModelPreset');
    }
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
  $('#theme').addEventListener('change', event => changeTheme(event.target.value));
  $('#editor-theme').addEventListener('change', event => changeTheme(event.target.value));
  for (const id of ['profile-search', 'model-filter']) $(`#${id}`).addEventListener('input', () => { state.selected.clear(); renderProfiles(); });
  $('#clear-filters').addEventListener('click', () => { $('#profile-search').value = ''; $('#model-filter').value = 'all'; state.selected.clear(); renderProfiles(); });
  $('#add-profile').addEventListener('click', () => openEditor());
  $('#empty-add').addEventListener('click', () => openEditor());
  $('#close-dialog').addEventListener('click', () => closeEditor());
  $('#cancel-editor').addEventListener('click', () => closeEditor());
  $('#profile-dialog').addEventListener('cancel', event => { event.preventDefault(); closeEditor(); });
  $('#profile-form').addEventListener('input', event => {
    if (state.busy || ['editor-language', 'editor-theme', 'preset', 'custom-preset-name', 'discovered-model-select'].includes(event.target.id) || event.target.matches('.model-preset')) return;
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
    finally { state.report.running = false; renderReport(); }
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
  renderLanguage();
  void action(async () => {
    const initial = await call('initial');
    state.profiles = Array.isArray(initial.profiles) ? initial.profiles : [];
    state.providerPresets = Array.isArray(initial.providerPresets) ? initial.providerPresets : [];
    state.customPresets = Array.isArray(initial.customPresets) ? initial.customPresets : [];
    state.language = initial.language === 'en' ? 'en' : 'ru';
    state.theme = H.normalizeTheme(initial.theme);
    state.version = initial.version || ''; state.supportedVersion = initial.supportedVersion || '';
    state.googlePrompt = initial.googleSystemPrompt && typeof initial.googleSystemPrompt === 'object'
      ? initial.googleSystemPrompt
      : { enabled: false, mode: 'replace', preset: 'opencode', text: '', preserveIdeBase: true, captureSystemPrompt: false };
    renderGooglePrompt();
    state.bypass = H.bypassInput(initial.bypass);
    state.secureStorage = initial.secureStorage !== false;
    state.integrationAutoUpdate = initial.integrationAutoUpdate === true;
    $('#install-dir').value = initial.installDir || '';
    renderLanguage();
    renderWatchdog();
    if (!state.secureStorage) notify('encryptionUnavailable', undefined, true);
  });
})();
