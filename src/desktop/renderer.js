'use strict';

// Thin service launcher. All profile/proxy/system-prompt/debug settings live in
// the AGAVA window embedded inside Antigravity. No provider data is interpreted as HTML.
(() => {
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const I = window.BridgeI18n;
  const state = {
    language: 'ru', autoCloseAndRestart: true, version: '', supportedVersion: '',
    inspection: null, selectedBackupId: null, prepared: false, preparedDir: '', plan: null, busy: false,
    cautionConfirmed: false, cautionKey: '', update: null, notice: null, dataPaths: null,
    patterns: null, patternsPending: null, patternsError: '', patternFileDraft: '',
  };
  const t = (key, values) => I.t(state.language, key, values);
  const available = name => typeof window.bridge?.[name] === 'function';
  const call = (name, ...args) => { if (!available(name)) throw new Error(t('unavailable')); return window.bridge[name](...args); };
  function element(tag, className, value) { const node = document.createElement(tag); if (className) node.className = className; if (value !== undefined) node.textContent = value; return node; }
  function isSafeColor(value) {
    return typeof value === 'string' && /^(?:#[0-9a-f]{3,8}|rgba?\([\d.,\s/%]+\))$/i.test(value.trim());
  }
  function hexAlpha(hex, alpha) {
    const m = /^#([0-9a-f]{6})$/i.exec(String(hex || '').trim());
    if (!m) return null;
    const n = m[1];
    return `rgba(${parseInt(n.slice(0, 2), 16)}, ${parseInt(n.slice(2, 4), 16)}, ${parseInt(n.slice(4, 6), 16)}, ${alpha})`;
  }
  function applyIdeTheme(payload) {
    const theme = payload && payload.theme && typeof payload.theme === 'object' ? payload.theme : payload;
    if (!theme || typeof theme !== 'object') return;
    const root = document.documentElement;
    if (!root || !root.style || typeof root.style.setProperty !== 'function') return;
    const map = {
      background: ['background'],
      sidebar: ['surface-sidebar'],
      panel: ['panel', 'surface-low'],
      input: ['surface-inset'],
      button: ['button'],
      buttonHover: ['button-hover'],
      selection: ['selection'],
      foreground: ['foreground', 'label'],
      muted: ['muted'],
      line: ['line'],
      lineMuted: ['line-muted'],
      outline: ['outline'],
      outlineStrong: ['outline-strong'],
      accent: ['accent'],
      accentHover: ['accent-hover'],
      accentOutline: ['accent-outline'],
      onAccent: ['on-accent'],
      link: ['link'],
    };
    for (const [key, vars] of Object.entries(map)) {
      if (isSafeColor(theme[key])) {
        for (const name of vars) root.style.setProperty(`--${name}`, theme[key]);
      }
    }
    const accentSurface = hexAlpha(theme.accent, theme.colorScheme === 'light' ? 0.12 : 0.18);
    if (accentSurface) root.style.setProperty('--accent-surface', accentSurface);
    if (theme.colorScheme === 'light') {
      root.style.setProperty('--danger-text', '#b42318');
      root.style.setProperty('--error-outline', 'rgba(180, 35, 24, 0.35)');
      root.style.setProperty('--error-surface', 'rgba(180, 35, 24, 0.08)');
      root.style.setProperty('--warning-text', '#9a5b00');
      root.style.setProperty('--warning-outline', 'rgba(180, 105, 0, 0.35)');
      root.style.setProperty('--warning-surface', 'rgba(217, 119, 6, 0.08)');
      root.style.setProperty('--scrollbar-thumb', 'rgba(0, 0, 0, 0.18)');
      root.style.setProperty('--scrollbar-thumb-hover', 'rgba(0, 0, 0, 0.3)');
    } else if (theme.colorScheme === 'dark') {
      root.style.setProperty('--danger-text', '#f0b0b0');
      root.style.setProperty('--error-outline', 'rgba(224, 122, 122, 0.35)');
      root.style.setProperty('--error-surface', 'rgba(224, 122, 122, 0.1)');
      root.style.setProperty('--warning-text', '#e0b56f');
      root.style.setProperty('--warning-outline', 'rgba(224, 181, 111, 0.3)');
      root.style.setProperty('--warning-surface', 'rgba(224, 181, 111, 0.08)');
      root.style.setProperty('--scrollbar-thumb', 'rgba(255, 255, 255, 0.14)');
      root.style.setProperty('--scrollbar-thumb-hover', 'rgba(255, 255, 255, 0.24)');
    }
    if (theme.colorScheme === 'light' || theme.colorScheme === 'dark') root.style.colorScheme = theme.colorScheme;
    if (typeof theme.font === 'string' && theme.font.length <= 240 && !/[;{}<>\\]|url\(/i.test(theme.font) && theme.font.trim()) {
      root.style.setProperty('--font-family', theme.font);
    }
  }
  async function refreshTheme() {
    if (!available('getTheme')) return;
    try { applyIdeTheme(await call('getTheme')); } catch { /* Keep current theme on read failure. */ }
  }
  function notify(key, values, error = false, detail = '') { state.notice = { key, values, error, detail }; renderNotice(); }
  function renderNotice() {
    const node = $('#notice'); if (!node) return;
    node.hidden = !state.notice; if (!state.notice) return;
    node.className = state.notice.error ? 'error' : '';
    node.textContent = `${t(state.notice.key, state.notice.values)}${state.notice.detail ? ' ' + state.notice.detail : ''}`;
  }
  function safeMessage(value) { return String(value || '').slice(0, 1500); }
  async function action(fn) {
    if (state.busy) return;
    state.busy = true;
    refreshControls();
    document.body.setAttribute('aria-busy', 'true');
    try { return await fn(); }
    catch (error) { notify('actionError', { message: safeMessage(error?.message || t('genericError')) }, true); }
    finally { state.busy = false; document.body.removeAttribute('aria-busy'); refreshControls(); }
  }
  function applyTranslations() {
    document.documentElement.lang = state.language === 'en' ? 'en' : 'ru';
    for (const node of $$('[data-i18n]')) node.textContent = t(node.dataset.i18n);
    for (const node of $$('[data-i18n-title]')) node.title = t(node.dataset.i18nTitle);
    document.title = 'AGAVA ' + (state.version || '');
  }
  function renderCaution() {
    const info = state.inspection;
    const box = $('#version-caution'); const checkbox = $('#caution-confirm');
    const untested = Boolean(info && info.supported === true && info.untestedVersion === true);
    box.hidden = !untested;
    if (!untested) { state.cautionConfirmed = false; state.cautionKey = ''; checkbox.checked = false; return; }
    const key = ($('#install-dir').value.trim() || '') + '|' + (info.version || '');
    if (state.cautionKey !== key) { state.cautionKey = key; state.cautionConfirmed = false; }
    $('#version-caution-text').textContent = t('cautionMessage', { version: info.version || '—', verified: state.supportedVersion || '2.39.0 / 2.41.1' });
    $('#caution-confirm-label').textContent = t('cautionConfirm', { version: info.version || '—' });
    checkbox.checked = state.cautionConfirmed;
  }
  function stateLabel(value) {
    return t({ current: 'stateCurrent', upgradable: 'stateUpgradable', replaced: 'stateReplaced', notInstalled: 'stateNotInstalled', unsupported: 'stateUnsupported', unreadable: 'stateUnreadable' }[value] || 'stateUnsupported');
  }
  function renderInspection() {
    const info = state.inspection; const panel = $('#inspect-summary');
    renderCaution();
    if (!info) { $('#patch-state').textContent = '—'; panel.replaceChildren(element('p', 'muted', t('inspectFirst'))); return; }
    $('#patch-state').textContent = stateLabel(info.state);
    panel.replaceChildren();
    const compat = info.supported ? (info.verifiedVersion === true ? t('stateVerified') : info.untestedVersion ? t('stateUntested') : t('supported')) : t('unsupported');
    panel.append(element('p', '', `Antigravity ${info.version || '—'} · ${compat}`));
    panel.append(element('p', '', t(info.installed ? 'bridgeInstalled' : 'bridgeNotInstalled', { version: info.bridgeVersion || '—' }) + ' · ' +
      t(info.running === false ? 'appClosed' : 'appOpen') + (info.canUpgrade ? ' · ' + t('upgradeAvailable') : '') + (info.canRepatch ? ' · ' + t('repatchAvailable') : '')));
    if (info.canRepatch) panel.append(element('p', 'small muted', t('repatchHint')));
    else if (info.installed && !info.canUpgrade) panel.append(element('p', 'small warning-text', t('repatchBlocked')));
  }
  function renderPlan() {
    const panel = $('#plan'); panel.hidden = !state.plan; if (!state.plan) return;
    const p = state.plan;
    panel.textContent = t('preparedVersion', { version: p.version }) + '\n' + (p.directory || '') + '\n\n' + t('preparedEntries') + '\n' + (p.files || []).join('\n') + '\n\n' + t('sourceHash') + ' ' + (p.sourceSha256 || '—') + '\n' + t('stagedHash') + ' ' + (p.stagedSha256 || '—');
  }
  function backupChain() {
    return Array.isArray(state.inspection?.backupChain) ? state.inspection.backupChain : [];
  }
  function selectedBackup() {
    const chain = backupChain();
    if (!state.selectedBackupId) return null;
    return chain.find(entry => entry.id === state.selectedBackupId && entry.valid) || null;
  }
  function reconcileSelectedBackup() {
    const chain = backupChain();
    if (state.selectedBackupId && chain.some(entry => entry.id === state.selectedBackupId && entry.valid)) return;
    const firstValid = chain.find(entry => entry.valid);
    state.selectedBackupId = firstValid ? firstValid.id : null;
  }
  function renderBackups() {
    const panel = $('#backups'); panel.replaceChildren();
    reconcileSelectedBackup();
    const chain = backupChain();
    if (!chain.length) { panel.append(element('p', 'small muted', t('backupNone'))); return; }
    for (const entry of chain) {
      const selected = Boolean(entry.valid && entry.id === state.selectedBackupId);
      const row = element('div', `backup-row${selected ? ' selected' : ''}${entry.valid ? '' : ' invalid'}`);
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', selected ? 'true' : 'false');
      row.setAttribute('data-backup-id', entry.id || '');
      row.tabIndex = entry.valid ? 0 : -1;
      const text = element('div', 'backup-meta');
      text.append(element('strong', '', `${entry.id} · ${t(entry.valid ? 'backupValid' : 'backupInvalid')}`));
      text.append(element('code', '', `${t('backupVersion')}: ${entry.version || '—'} · ${t('backupSourceHash')}: ${(entry.sourceSha256 || '—').slice(0, 16)}…`));
      if (entry.error) text.append(element('p', 'small muted', safeMessage(entry.error)));
      row.append(text);
      if (entry.valid) {
        const selectRow = () => {
          state.selectedBackupId = entry.id;
          renderBackups();
          refreshControls();
        };
        row.addEventListener('click', selectRow);
        row.addEventListener('keydown', event => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            selectRow();
          }
        });
      }
      panel.append(row);
    }
  }
  function renderUpdate() {
    const panel = $('#update-result'); panel.replaceChildren();
    const update = state.update; if (!update) return;
    if (!update.ok) { panel.append(element('p', '', t('updateFailed', { message: safeMessage(update.error) }))); return; }
    if (!update.updateAvailable) { panel.append(element('p', '', t('updateCurrent', { version: update.currentVersion || state.version }))); return; }
    panel.append(element('p', '', t('updateAvailable', { version: update.latestVersion, current: update.currentVersion || state.version })));
    const row = element('div', 'button-row');
    const open = element('button', '', t('openRelease')); open.type = 'button';
    open.addEventListener('click', () => void action(() => call('openExternalSafe', update.releaseUrl)));
    row.append(open);
    if (update.downloadUrl) {
      const download = element('button', 'primary', t('downloadUpdate')); download.type = 'button';
      download.addEventListener('click', () => void action(() => call('openExternalSafe', update.downloadUrl)));
      row.append(download);
    } else row.append(element('span', 'small muted', t('noAsset')));
    panel.append(row);
  }
  function renderPatterns() {
    const snapshot = state.patterns;
    const operation = state.patternsPending || snapshot?.busy;
    const phase = snapshot?.phase;
    const progress = $('#patterns-progress');
    $('#patterns-panel').setAttribute('aria-busy', operation ? 'true' : 'false');
    progress.hidden = !operation;
    const key = operation === 'dump' ? (phase === 'scanning' ? 'patternsScanning' : 'patternsSelecting')
      : operation === 'update' ? 'patternsUpdating' : 'patternsResetting';
    progress.textContent = operation ? t(key) : '';
    const selection = snapshot?.selection || { mode: 'embedded', filePath: '' };
    const mode = ['embedded', 'latest-dump', 'file'].includes(selection.mode) ? selection.mode : 'embedded';
    const active = snapshot?.activePatternSource || null;
    const modeSelect = $('#patterns-source-mode');
    if (modeSelect) modeSelect.value = mode;
    const fileRow = $('#patterns-source-file-row');
    if (fileRow) fileRow.hidden = mode !== 'file';
    const pathInput = $('#patterns-source-path');
    if (pathInput && mode === 'file' && !state.patternFileDraft && selection.filePath) {
      state.patternFileDraft = selection.filePath;
    }
    if (pathInput && mode === 'file') pathInput.value = state.patternFileDraft || selection.filePath || '';
    const detail = $('#patterns-source-detail');
    if (detail) {
      if (mode === 'latest-dump') {
        detail.hidden = false;
        detail.textContent = active?.ok && active.filePath
          ? t('patternsLatestDumpPicked', { path: active.filePath })
          : t('patternsLatestDumpNone');
      } else if (mode === 'file') {
        detail.hidden = false;
        detail.textContent = active?.ok && active.filePath
          ? t('patternsFilePicked', { path: active.filePath })
          : t('patternsFileEmpty');
      } else {
        detail.hidden = true;
        detail.textContent = '';
      }
      detail.title = detail.textContent;
    }
    if (!snapshot) {
      $('#patterns-meta').textContent = t('patternsIdle');
    } else if (mode === 'latest-dump') {
      $('#patterns-meta').textContent = active?.ok
        ? t('patternsMetaFile', { source: t('patternsSourceLatestDump'), name: active.fileName || '—', version: active.version || '—' })
        : t('patternsMetaMissing', { source: t('patternsSourceLatestDump') });
    } else if (mode === 'file') {
      $('#patterns-meta').textContent = active?.ok
        ? t('patternsMetaFile', { source: t('patternsSourceFile'), name: active.fileName || '—', version: active.version || '—' })
        : t('patternsMetaMissing', { source: t('patternsSourceFile') });
    } else {
      const source = { embedded: 'patternsEmbedded', cache: 'patternsCache', github: 'patternsGitHub' }[snapshot?.source] || 'patternsUnknown';
      $('#patterns-meta').textContent = t('patternsMeta', { source: t(source), schema: snapshot.schemaVersion || '—',
        version: snapshot.version || '—', date: String(snapshot.updatedAt || '—').split('T')[0] });
    }
    const dump = snapshot?.lastDump;
    $('#patterns-result').hidden = !dump;
    if (dump) {
      const counts = dump.summary || {};
      $('#patterns-summary').textContent = t('patternsSummary', { version: dump.antigravityVersion || '—',
        ok: counts.ok ?? 0, missing: counts.missing ?? 0, ambiguous: counts.ambiguous ?? 0 });
      $('#patterns-broken').textContent = t('patternsBroken', { ids: (dump.brokenAnchorIds || []).join(', ') || t('patternsNone') });
      $('#patterns-archive').textContent = t('patternsArchive', { source: t(dump.archiveSource === 'backup' ? 'patternsBackup' : 'patternsCurrent'), path: dump.archivePath || '—' });
      $('#patterns-report').textContent = t('patternsReport', { path: dump.reportPath || '—' });
      $('#patterns-draft').textContent = t('patternsDraft', { path: dump.draftPath || '—' });
      for (const id of ['patterns-summary', 'patterns-broken', 'patterns-archive', 'patterns-report', 'patterns-draft']) {
        const node = $('#' + id); node.title = node.textContent;
      }
    }
    const activeError = active && active.ok === false && mode !== 'embedded' ? active.error : '';
    const error = state.patternsError || snapshot?.error || activeError;
    $('#patterns-error').hidden = !error;
    $('#patterns-error').textContent = error ? t('patternsFailed', { message: safeMessage(error) }) : '';
    $('#patterns-error').title = $('#patterns-error').textContent;
  }
  async function patternsAction(method, operation, options) {
    await action(async () => {
      state.patternsPending = operation; state.patternsError = ''; renderPatterns();
      try { state.patterns = options === undefined ? await call(method) : await call(method, options); }
      catch (error) { state.patternsError = safeMessage(error?.message || t('genericError')); }
      finally { state.patternsPending = null; renderPatterns(); }
    });
  }
  async function applyPatternSource(mode, filePath = '') {
    await action(async () => {
      state.patternsError = '';
      if (!available('setPatternSource')) {
        state.patterns = { ...(state.patterns || {}), selection: { mode, filePath } };
        renderPatterns();
        return;
      }
      try {
        state.patterns = await call('setPatternSource', { mode, filePath });
        if (mode === 'file') state.patternFileDraft = state.patterns?.selection?.filePath || filePath;
        else state.patternFileDraft = '';
        invalidatePlan();
      } catch (error) {
        state.patternsError = safeMessage(error?.message || t('genericError'));
      } finally {
        renderPatterns();
      }
    });
  }
  function renderPaths() {
    const node = $('#data-paths'); if (!node || !state.dataPaths) return;
    node.textContent = t('dataPaths', { data: state.dataPaths.dataDirectory || '—', logs: state.dataPaths.logsDirectory || '—' });
  }
  function canRepatch() {
    const info = state.inspection;
    return Boolean(info?.supported && info.installed && info.canRepatch === true);
  }
  function canPrepare() {
    const info = state.inspection;
    if (!info?.supported) return false;
    if (info.installed && !info.canUpgrade && !info.canRepatch) return false;
    if (info.untestedVersion === true && !state.cautionConfirmed) return false;
    if (state.patterns?.activePatternSource && state.patterns.activePatternSource.ok === false) return false;
    return true;
  }
  function canApply() { return state.prepared && state.preparedDir === $('#install-dir').value.trim() && canPrepare(); }
  function refreshControls() {
    if (state.busy || state.patterns?.busy) {
      for (const node of $$('button, input, select')) node.disabled = true;
      const modal = $('#close-caution-modal');
      if (modal && !modal.hidden) {
        const cancelBtn = $('#close-caution-cancel');
        const confirmBtn = $('#close-caution-confirm');
        if (cancelBtn) cancelBtn.disabled = false;
        if (confirmBtn) confirmBtn.disabled = false;
      }
      return;
    }
    const repatch = canRepatch();
    const prepare = $('#prepare');
    prepare.textContent = t(repatch ? 'repatchPatch' : 'preparePatch');
    prepare.title = repatch ? t('repatchHint') : '';
    $('#apply').textContent = t(repatch || state.prepared && state.inspection?.installed ? 'applyRepatch' : 'applyPatch');
    $('#choose-install').disabled = !available('chooseInstall');
    $('#inspect').disabled = !available('inspect') || !$('#install-dir').value.trim();
    prepare.disabled = !available('prepare') || !canPrepare();
    $('#apply').disabled = !available('apply') || !canApply();
    const chosenBackup = selectedBackup();
    $('#restore').disabled = !available('restore') || !state.inspection?.installed || !chosenBackup;
    $('#refresh-backups').disabled = !available('inspect') || !$('#install-dir').value.trim();
    $('#restart-antigravity').disabled = !available('restartAntigravity');
    $('#check-update').disabled = !available('checkUpdate') || state.busy;
    $('#open-data').disabled = !available('openFolder');
    $('#open-logs').disabled = !available('openFolder');
    if ($('#open-chat-metrics')) $('#open-chat-metrics').disabled = !available('openFolder');
    if ($('#clear-chat-metrics')) $('#clear-chat-metrics').disabled = !available('clearChatMetrics');
    $('#reset-proxy').disabled = !available('resetProxySettings');
    $('#open-docs').disabled = !available('openExternalSafe');
    const patternsBusy = Boolean(state.patternsPending || state.patterns?.busy);
    $('#patterns-dump').disabled = !available('dumpPatterns') || patternsBusy;
    $('#patterns-update').disabled = !available('updatePatterns') || patternsBusy;
    $('#patterns-reset').disabled = !available('resetPatterns') || patternsBusy;
    $('#patterns-open').disabled = !available('openFolder') || patternsBusy;
    const modeSelect = $('#patterns-source-mode');
    if (modeSelect) modeSelect.disabled = !available('setPatternSource') || patternsBusy;
    const pathInput = $('#patterns-source-path');
    if (pathInput) pathInput.disabled = !available('setPatternSource') || patternsBusy;
    const browseBtn = $('#patterns-source-browse');
    if (browseBtn) browseBtn.disabled = !available('choosePatternFile') || patternsBusy;
    const applySourceBtn = $('#patterns-source-apply');
    if (applySourceBtn) applySourceBtn.disabled = !available('setPatternSource') || patternsBusy;
    $('#install-dir').disabled = patternsBusy;
    for (const node of $$('#update-result button')) node.disabled = !available('openExternalSafe');
    $('#language').disabled = !available('setLanguage');
    const autoToggle = $('#auto-close-restart');
    if (autoToggle) {
      autoToggle.checked = state.autoCloseAndRestart !== false;
      autoToggle.disabled = state.busy;
    }
    $('#caution-confirm').disabled = !state.inspection || !state.inspection.untestedVersion;
  }
  async function inspect() {
    state.inspection = await call('inspect', $('#install-dir').value.trim());
    reconcileSelectedBackup();
    renderInspection(); renderBackups(); refreshControls();
    return state.inspection;
  }
  function invalidatePlan() {
    state.prepared = false; state.preparedDir = ''; state.plan = null;
    state.cautionConfirmed = false; state.cautionKey = '';
    renderPlan(); refreshControls();
  }
  async function changeLanguage(value) {
    if (!['ru', 'en'].includes(value) || state.busy) return;
    state.language = value; applyTranslations(); renderInspection(); renderBackups(); renderUpdate(); renderPaths(); renderNotice(); renderPlan(); renderPatterns(); refreshControls();
    if (window.AgavaSelect && typeof window.AgavaSelect.sync === 'function') window.AgavaSelect.sync(document);
    if (!available('setLanguage')) return;
    void action(async () => { try { await call('setLanguage', value); } catch { /* keep local preference */ } });
  }
  let closeCautionResolve = null;
  function settleCloseCaution(accepted) {
    const modal = $('#close-caution-modal');
    if (modal) modal.hidden = true;
    const resolve = closeCautionResolve;
    closeCautionResolve = null;
    refreshControls();
    if (resolve) resolve(Boolean(accepted));
  }
  function confirmCloseAntigravity(detail = '') {
    const modal = $('#close-caution-modal');
    const cancelBtn = $('#close-caution-cancel');
    const confirmBtn = $('#close-caution-confirm');
    const body = $('#close-caution-body');
    const baseText = t(state.autoCloseAndRestart !== false ? 'closeCautionBodyRestart' : 'closeCautionBody');
    if (!modal || !cancelBtn || !confirmBtn) return Promise.resolve(window.confirm(baseText + (detail ? '\n' + detail : '')));
    if (body) body.textContent = baseText + (detail ? ' ' + detail : '');
    if (closeCautionResolve) settleCloseCaution(false);
    modal.hidden = false;
    refreshControls();
    return new Promise(resolve => {
      closeCautionResolve = resolve;
      if (typeof confirmBtn.focus === 'function') confirmBtn.focus();
    });
  }
  function bind() {
    $('#close-caution-cancel')?.addEventListener('click', () => settleCloseCaution(false));
    $('#close-caution-confirm')?.addEventListener('click', () => settleCloseCaution(true));
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && closeCautionResolve) { event.preventDefault(); settleCloseCaution(false); }
      });
    }
    $('#patterns-source-mode')?.addEventListener('change', event => {
      const nextMode = event.target.value;
      if (nextMode === 'file') {
        void applyPatternSource('file', state.patternFileDraft || '');
      } else {
        void applyPatternSource(nextMode, '');
      }
    });
    $('#patterns-source-path')?.addEventListener('input', event => {
      state.patternFileDraft = event.target.value;
    });
    $('#patterns-source-path')?.addEventListener('keydown', event => {
      if (event.key === 'Enter') {
        event.preventDefault();
        void applyPatternSource('file', event.target.value.trim());
      }
    });
    $('#patterns-source-browse')?.addEventListener('click', () => void action(async () => {
      const chosen = await call('choosePatternFile');
      if (!chosen) return;
      state.patternFileDraft = chosen;
      $('#patterns-source-path').value = chosen;
      state.patternsError = '';
      state.patterns = await call('setPatternSource', { mode: 'file', filePath: chosen });
      invalidatePlan();
      renderPatterns();
    }));
    $('#patterns-source-apply')?.addEventListener('click', () => {
      void applyPatternSource('file', $('#patterns-source-path').value.trim());
    });
    $('#patterns-dump').addEventListener('click', () => void patternsAction('dumpPatterns', 'dump', { installDir: $('#install-dir').value.trim() }));
    $('#patterns-update').addEventListener('click', () => void patternsAction('updatePatterns', 'update'));
    $('#patterns-reset').addEventListener('click', () => {
      state.patternFileDraft = '';
      invalidatePlan();
      void patternsAction('resetPatterns', 'reset');
    });
    $('#patterns-open').addEventListener('click', () => void action(() => call('openFolder', 'dumps')));
    if (available('onPatternsProgress')) call('onPatternsProgress', snapshot => {
      if (!snapshot || typeof snapshot !== 'object') return;
      state.patterns = snapshot; renderPatterns(); refreshControls();
    });
    $('#language').addEventListener('change', event => void changeLanguage(event.target.value));
    $('#auto-close-restart')?.addEventListener('change', event => {
      const next = Boolean(event.target.checked);
      state.autoCloseAndRestart = next;
      if (available('setAutoCloseAndRestart')) {
        void call('setAutoCloseAndRestart', next).catch(() => {});
      }
    });
    $('#install-dir').addEventListener('input', () => { invalidatePlan(); renderInspection(); refreshControls(); });
    $('#choose-install').addEventListener('click', () => void action(async () => {
      const chosen = await call('chooseInstall');
      if (chosen) { $('#install-dir').value = chosen; invalidatePlan(); await inspect(); }
    }));
    $('#inspect').addEventListener('click', () => void action(inspect));
    $('#refresh-backups').addEventListener('click', () => void action(async () => { await refreshTheme(); await inspect(); }));
    if (available('onThemeUpdated')) call('onThemeUpdated', payload => applyIdeTheme(payload));
    $('#caution-confirm').addEventListener('change', event => { state.cautionConfirmed = event.target.checked === true; refreshControls(); });
    $('#prepare').addEventListener('click', () => void action(async () => {
      const info = state.inspection || await inspect();
      if (!info?.supported) throw new Error(t('unsupported'));
      const options = info.untestedVersion === true && state.cautionConfirmed ? { allowUntestedVersion: true } : undefined;
      const plan = await call('prepare', $('#install-dir').value.trim(), options);
      state.plan = plan; state.prepared = true; state.preparedDir = $('#install-dir').value.trim();
      renderPlan(); refreshControls(); notify('planReady');
    }));
    $('#apply').addEventListener('click', () => void action(async () => {
      if (!state.prepared) throw new Error(t('inspectFirst'));
      const info = await inspect();
      if (info?.untestedVersion === true && !state.cautionConfirmed) throw new Error(t('cautionMessage', { version: info.version || '—', verified: state.supportedVersion || '—' }));
      const untestedNote = info?.untestedVersion === true ? t('applyUntestedDetail') : '';
      let confirmCloseRunning = false;
      if (info?.running === true) {
        if (!await confirmCloseAntigravity(untestedNote)) return;
        confirmCloseRunning = true;
        notify('closingAntigravity');
      }
      const options = {
        confirmed: true,
        autoRestart: state.autoCloseAndRestart !== false,
        ...(info?.untestedVersion === true ? { allowUntestedVersion: true } : {}),
        ...(confirmCloseRunning ? { confirmCloseRunning: true } : {}),
      };
      const result = await call('apply', options);
      if (!result?.canceled) { invalidatePlan(); await inspect(); notify(result?.restarted ? 'appliedAndRestarted' : 'applied'); }
    }));
    $('#restore').addEventListener('click', () => void action(async () => {
      const chosen = selectedBackup();
      if (!chosen) return;
      await inspect();
      if (!state.inspection?.installed) return;
      let confirmCloseRunning = false;
      if (state.inspection.running === true) {
        if (!await confirmCloseAntigravity()) return;
        confirmCloseRunning = true;
        notify('closingAntigravity');
      } else if (!window.confirm(t('restoreConfirm'))) return;
      const restoreOpts = {
        confirmed: true,
        autoRestart: state.autoCloseAndRestart !== false,
        ...(confirmCloseRunning ? { confirmCloseRunning: true } : {}),
      };
      const result = await call('restore', $('#install-dir').value.trim(), chosen.id, restoreOpts);
      if (!result?.canceled) { await inspect(); notify(result?.restarted ? 'restoredAndRestarted' : 'restored'); }
    }));
    $('#restart-antigravity').addEventListener('click', () => void action(async () => {
      if (!window.confirm(t('restartConfirm'))) return;
      notify('restarting');
      await call('restartAntigravity', $('#install-dir').value.trim());
      notify('restarted');
    }));
    $('#check-update').addEventListener('click', () => void action(async () => {
      notify('updateChecking'); state.update = null; renderUpdate();
      state.update = await call('checkUpdate');
      state.notice = null; renderNotice(); renderUpdate();
    }));
    $('#open-data').addEventListener('click', () => void action(() => call('openFolder', 'data')));
    $('#open-logs').addEventListener('click', () => void action(() => call('openFolder', 'logs')));
    $('#open-chat-metrics')?.addEventListener('click', () => void action(() => call('openFolder', 'chat-stats')));
    $('#clear-chat-metrics')?.addEventListener('click', () => void action(async () => {
      if (!window.confirm(t('clearChatMetricsConfirm'))) return;
      await call('clearChatMetrics');
      notify('chatMetricsCleared');
    }));
    $('#reset-proxy').addEventListener('click', () => void action(async () => {
      if (!window.confirm(t('proxyResetConfirm'))) return;
      const result = await call('resetProxySettings');
      notify(result?.changed ? 'proxyResetDone' : 'nothingToReset');
    }));
    $('#open-docs').addEventListener('click', () => void action(async () => {
      try { await call('openExternalSafe', 'https://github.com/xroneyaa/AGAVA#readme'); }
      catch { throw new Error(t('docsUnavailable')); }
    }));
  }
  renderNotice(); renderPatterns();
  bind();
  if (window.AgavaSelect && typeof window.AgavaSelect.enhance === 'function') window.AgavaSelect.enhance(document);
  applyTranslations();
  if (window.AgavaSelect && typeof window.AgavaSelect.sync === 'function') window.AgavaSelect.sync(document);
  refreshControls();
  void action(async () => {
    const initial = await call('initial');
    state.language = initial.language === 'en' ? 'en' : 'ru';
    state.autoCloseAndRestart = initial.autoCloseAndRestart !== false;
    state.version = initial.version || initial.runtimeVersion || '';
    state.supportedVersion = initial.supportedVersion || '';
    state.dataPaths = { dataDirectory: initial.dataDirectory, logsDirectory: initial.logsDirectory };
    $('#app-version').textContent = 'v' + state.version;
    $('#language').value = state.language;
    if (window.AgavaSelect && typeof window.AgavaSelect.sync === 'function') window.AgavaSelect.sync(document);
    if (initial.ideTheme) applyIdeTheme(initial.ideTheme);
    if (initial.installDir) $('#install-dir').value = initial.installDir;
    applyTranslations(); renderPaths();
    if (available('patternsStatus')) {
      try {
        state.patterns = await call('patternsStatus');
        if (state.patterns?.selection?.mode === 'file') state.patternFileDraft = state.patterns.selection.filePath || '';
      } catch (error) { state.patternsError = safeMessage(error?.message); }
    }
    renderPatterns();
    if ($('#install-dir').value.trim()) await inspect(); else renderInspection();
  });
})();
