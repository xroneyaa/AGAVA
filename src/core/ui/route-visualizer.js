'use strict';

// Live Route Monitor for AGAVA F8. Isolated UMD module: browser global + Node exports.
(function expose(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.AgavaRouteVisualizer = api;
})(typeof globalThis === 'object' ? globalThis : this, () => {
  const POLL_INTERVAL_MS = 1500;
  const MAX_HOPS = 25;
  const DEFAULT_LIMIT = 25;
  const LIMIT_OPTIONS = Object.freeze([25, 100, 'all']);

  const I18N = Object.freeze({
    ru: Object.freeze({
      tabTitle: 'Маршрут',
      pipelineTitle: 'Схема маршрутизации',
      recentHops: 'Последние запросы',
      clear: 'Очистить',
      clearAria: 'Очистить историю маршрутов',
      empty: 'Пока нет запросов',
      noFiltered: 'Нет запросов по выбранному фильтру',
      hubCaption: 'Ядро AGAVA',
      inFlight: 'in-flight',
      idle: '—',
      ok: 'OK',
      err: 'ERR',
      customApi: 'Custom API',
      nativeGoogle: 'Google Native',
      menu: 'Меню',
      contextUsage: 'Контекст',
      patchOk: 'OK',
      patchFallback: 'FALLBACK',
      patchOff: 'ВЫКЛ',
      modeOrch: 'Режим: Оркестратор',
      modeDirect: 'Режим: Одиночный чат',
      roleOrchestrator: 'ORCHESTRATOR',
      roleExecutor: 'EXECUTOR',
      roleDirect: 'DIRECT',
      shortOrch: 'ПЛАН',
      shortExec: 'КОД',
      shortDirect: 'ЧАТ',
      shortUnknown: '?',
      notSelected: 'Не выбран',
      notUsed: 'Не использовался',
      legend: '[ПЛАН] — планировщик · [КОД] — исполнитель · [ЧАТ] — одиночный чат',
      filterAll: 'Все',
      filterPlan: 'План',
      filterCode: 'Код',
      filterChat: 'Чат',
      ctxExceededHint: 'Лимит контекста — снизьте окно в F8',
      filterGroupAria: 'Фильтр запросов по роли',
      limitGroupAria: 'Лимит запросов',
      reqOne: 'запрос',
      reqFew: 'запроса',
      reqMany: 'запросов',
      dash: '—',
      msUnit: 'ms',
    }),
    en: Object.freeze({
      tabTitle: 'Live Route',
      pipelineTitle: 'Routing pipeline',
      recentHops: 'Recent hops',
      clear: 'Clear',
      clearAria: 'Clear route history',
      empty: 'No requests yet',
      noFiltered: 'No requests for this filter',
      hubCaption: 'AGAVA core',
      inFlight: 'in-flight',
      idle: '—',
      ok: 'OK',
      err: 'ERR',
      customApi: 'Custom API',
      nativeGoogle: 'Google Native',
      menu: 'Menu',
      contextUsage: 'Context',
      patchOk: 'OK',
      patchFallback: 'FALLBACK',
      patchOff: 'OFF',
      modeOrch: 'Mode: Orchestrator',
      modeDirect: 'Mode: Direct chat',
      roleOrchestrator: 'ORCHESTRATOR',
      roleExecutor: 'EXECUTOR',
      roleDirect: 'DIRECT',
      shortOrch: 'PLAN',
      shortExec: 'CODE',
      shortDirect: 'CHAT',
      shortUnknown: '?',
      notSelected: 'Not selected',
      notUsed: 'Not used yet',
      legend: '[PLAN] — planner · [CODE] — executor · [CHAT] — direct chat',
      filterAll: 'All',
      filterPlan: 'Plan',
      filterCode: 'Code',
      filterChat: 'Chat',
      ctxExceededHint: 'Context limit — lower window in F8',
      filterGroupAria: 'Filter requests by role',
      limitGroupAria: 'Request limit',
      reqOne: 'req',
      reqFew: 'reqs',
      reqMany: 'reqs',
      dash: '—',
      msUnit: 'ms',
    }),
  });

  const mountedByContainer = new Map();

  function normalizeLimit(value) {
    if (value === 'all' || value === '\u221e' || value === '∞' || value === 0 || value === '0' || value === Infinity) return 'all';
    const n = Number(value);
    if (n === 100) return 100;
    if (n === 25) return 25;
    return null;
  }

  function normalizeLang(value) {
    if (typeof value !== 'string') return null;
    const lower = value.trim().toLowerCase();
    if (lower === 'en' || lower.startsWith('en-')) return 'en';
    if (lower === 'ru' || lower.startsWith('ru-')) return 'ru';
    return null;
  }

  function translate(lang, key, params) {
    let l = lang;
    let k = key;
    if (normalizeLang(lang) === null && (normalizeLang(key) !== null || key === undefined)) {
      l = key;
      k = lang;
    }
    const table = I18N[normalizeLang(l) || 'ru'] || I18N.ru;
    let text = Object.prototype.hasOwnProperty.call(table, k) ? table[k] : (I18N.en[k] || k);
    if (params && typeof params === 'object') {
      for (const [name, value] of Object.entries(params)) {
        text = text.split(`{${name}}`).join(String(value));
      }
    }
    return text;
  }

  function statusModifier(status) {
    if (status === 'pending') return 'is-pending';
    if (status === 'ok') return 'is-ok';
    if (status === 'error') return 'is-error';
    return '';
  }

  function statusTextKey(status) {
    if (status === 'pending') return 'inFlight';
    if (status === 'ok') return 'ok';
    if (status === 'error') return 'err';
    return 'idle';
  }

  function isCustomEntry(entry) {
    if (!entry || typeof entry !== 'object') return false;
    if (entry.targetType === 'custom-api') return true;
    if (entry.targetType === 'gemini-web' || entry.targetType === 'native-google') return false;
    const provider = String(entry.provider || '');
    return provider === 'Custom API';
  }

  function isGeminiWebEntry(entry) {
    if (!entry || typeof entry !== 'object') return false;
    return entry.targetType === 'gemini-web' || entry.provider === 'Google Web' || entry.providerName === 'Google Web';
  }

  function isRawWireId(value) {
    const s = String(value || '');
    return !s || s.includes('bridge-') || s.includes('MODEL_PLACEHOLDER') || s.startsWith('models/');
  }

  function cleanModelName(value, fallback) {
    const raw = String(value || '').trim();
    if (isRawWireId(raw)) return fallback;
    const stripped = raw.replace(/\s*\((?:low|medium|high|extra\s+high|xhigh|max)(?:\s+thinking)?\)\s*$/i, '').trim();
    return isRawWireId(stripped) ? fallback : stripped;
  }

  function cleanProviderName(value, customFallback) {
    const raw = String(value || '').trim();
    if (!raw || isRawWireId(raw)) return customFallback;
    if (raw === 'Custom API') return customFallback === 'Custom API' ? 'Custom API' : customFallback;
    return raw;
  }

  function formatDuration(entry, lang) {
    const status = entry && entry.status;
    const ms = Number(entry && entry.latencyMs);
    if (status === 'pending') return translate(lang, 'inFlight');
    if (entry && entry.latencyMs !== null && entry.latencyMs !== undefined && Number.isFinite(ms) && (ms > 0 || status === 'ok' || status === 'error')) {
      if (ms >= 1000) return `${(ms / 1000).toFixed(1)} s`;
      return `${Math.round(ms)} ${translate(lang, 'msUnit')}`;
    }
    return translate(lang, 'dash');
  }

  function formatClock(ts) {
    const ms = Number(ts);
    const date = new Date(Number.isFinite(ms) ? ms : 0);
    const pad = n => String(n).padStart(2, '0');
    return `[${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}]`;
  }

  function formatReqCount(count, lang) {
    const n = Math.max(0, Number(count) || 0);
    if (lang === 'en') return `${n} ${n === 1 ? I18N.en.reqOne : I18N.en.reqFew}`;
    const mod10 = n % 10;
    const mod100 = n % 100;
    let word = I18N.ru.reqMany;
    if (mod10 === 1 && mod100 !== 11) word = I18N.ru.reqOne;
    else if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) word = I18N.ru.reqFew;
    return `${n} ${word}`;
  }

  function normalizeRole(role) {
    if (role === 'orchestrator' || role === 'executor' || role === 'direct') return role;
    return 'unknown';
  }

  function entriesOf(snapshot) {
    return snapshot && Array.isArray(snapshot.entries) ? snapshot.entries : [];
  }

  function latestForRole(entries, role) {
    let best = null;
    let bestTs = -Infinity;
    for (const entry of entries) {
      if (!entry || normalizeRole(entry.role) !== role) continue;
      const ts = Number(entry.ts);
      const value = Number.isFinite(ts) ? ts : 0;
      if (value >= bestTs) {
        best = entry;
        bestTs = value;
      }
    }
    return best;
  }

  function mount(container, options = {}) {
    if (!container || typeof container.replaceChildren !== 'function') {
      throw new TypeError('AgavaRouteVisualizer.mount: container element is required');
    }
    const opts = options && typeof options === 'object' ? options : {};
    const doc = container.ownerDocument
      || container.document
      || (typeof document !== 'undefined' ? document : null);
    if (!doc || typeof doc.createElement !== 'function') {
      throw new TypeError('AgavaRouteVisualizer.mount: ownerDocument is unavailable');
    }

    const previous = mountedByContainer.get(container);
    if (previous) previous.destroy();

    let destroyed = false;
    let clearing = false;
    let activeFilter = 'all';
    let activeLimit = normalizeLimit(opts.initialLimit);
    if (activeLimit === null && typeof globalThis === 'object') {
      try { activeLimit = normalizeLimit(globalThis.localStorage && globalThis.localStorage.getItem('agava-route-limit')); } catch { /* ignore */ }
    }
    if (activeLimit === null) activeLimit = DEFAULT_LIMIT;
    let initialLang = normalizeLang(opts.language);
    if (!initialLang && typeof globalThis === 'object') {
      try { initialLang = normalizeLang(globalThis.localStorage?.getItem('agava-language')); } catch { /* ignore */ }
    }
    let currentLang = initialLang || 'ru';
    let lastSnapshot = null;
    let requestSeq = 0;
    let timer = null;
    let unsubscribe = null;
    let prevRoleIds = null;

    const resolveBridge = () => {
      if (opts.bridge) return opts.bridge;
      const win = container.ownerDocument && container.ownerDocument.defaultView;
      if (win && win.bridge) return win.bridge;
      if (typeof globalThis === 'object' && globalThis.bridge) return globalThis.bridge;
      return null;
    };

    const getLang = () => {
      if (typeof opts.getLanguage === 'function') {
        try {
          const fromGetter = normalizeLang(opts.getLanguage());
          if (fromGetter) return fromGetter;
        } catch { /* ignore external getter failures */ }
      }
      return currentLang;
    };

    const t = key => translate(getLang(), key);

    const make = (tag, className, text) => {
      const el = doc.createElement(tag);
      if (className) el.className = className;
      if (text !== undefined && text !== null) el.textContent = String(text);
      return el;
    };

    const root = make('div', 'rv-root');
    root.setAttribute('data-route-visualizer', '1');

    const toolbar = make('div', 'rv-toolbar');
    const modeBadge = make('span', 'rv-mode-badge');
    const toolbarRight = make('div', 'rv-toolbar-right');
    const clearBtn = make('button', 'rv-clear');
    clearBtn.setAttribute('type', 'button');
    toolbarRight.append(clearBtn);
    toolbar.append(modeBadge, toolbarRight);

    const pipeline = make('div', 'rv-pipeline');
    const hub = make('div', 'rv-hub');
    const hubHead = make('div', 'rv-hub-head');
    const hubTitle = make('div', 'rv-hub-title', 'Antigravity Hub');
    const hubCaption = make('div', 'rv-hub-caption');
    const patchesEl = make('div', 'rv-patches');
    hubHead.append(hubTitle, hubCaption);
    hub.append(hubHead, patchesEl);

    const branchesEl = make('div', 'rv-branches');
    pipeline.append(hub, branchesEl);

    const hopsSection = make('div', 'rv-hops-section');
    const hopsHeader = make('div', 'rv-hops-header');
    const hopsTitle = make('div', 'rv-section-title');
    const hopsCount = make('span', 'rv-hops-count');
    hopsHeader.append(hopsTitle, hopsCount);

    const filtersRow = make('div', 'rv-filters-row');
    const filtersBar = make('div', 'rv-filters');
    filtersBar.setAttribute('role', 'group');
    const filterDefs = [
      ['all', 'filterAll'],
      ['orchestrator', 'filterPlan'],
      ['executor', 'filterCode'],
      ['direct', 'filterChat'],
    ];
    const filterButtons = new Map();
    for (const [filterId, labelKey] of filterDefs) {
      const btn = make('button', 'rv-filter-btn');
      btn.setAttribute('type', 'button');
      btn.setAttribute('data-filter', filterId);
      btn.setAttribute('data-label-key', labelKey);
      btn.addEventListener('click', event => {
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
        activeFilter = filterId;
        renderHops();
      });
      filterButtons.set(filterId, btn);
      filtersBar.append(btn);
    }
    const controlsRight = make('div', 'rv-controls-right');
    const limitGroup = make('div', 'rv-limit-group');
    limitGroup.setAttribute('role', 'group');
    const limitButtons = new Map();
    for (const limVal of LIMIT_OPTIONS) {
      const btn = make('button', 'rv-filter-btn rv-limit-btn');
      btn.setAttribute('type', 'button');
      btn.setAttribute('data-limit', String(limVal));
      btn.addEventListener('click', event => {
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
        setLimit(limVal);
      });
      limitButtons.set(String(limVal), btn);
      limitGroup.append(btn);
    }
    // Place counter and limit selector on the same row next to role filters.
    try { if (hopsCount && hopsCount.parentNode) {} } catch { /* ignore */ }
    controlsRight.append(limitGroup, hopsCount);
    filtersRow.append(filtersBar, controlsRight);

    const legendEl = make('div', 'rv-legend');
    const hopsList = make('div', 'rv-hops');
    hopsSection.append(hopsHeader, filtersRow, legendEl, hopsList);

    root.append(toolbar, pipeline, hopsSection);

    function renderPatches(snapshot, lang) {
      const patchStatus = snapshot && snapshot.patchStatus ? snapshot.patchStatus : null;
      const buildBadge = (labelKey, value) => {
        let text = `${translate(lang, labelKey)}: ${translate(lang, 'dash')}`;
        let cls = 'rv-patch-badge';
        if (patchStatus) {
          if (value === 'active') {
            text = `${translate(lang, labelKey)}: ${translate(lang, 'patchOk')}`;
            cls = 'rv-patch-badge patch-active';
          } else if (value === 'disabled') {
            text = `${translate(lang, labelKey)}: ${translate(lang, 'patchOff')}`;
            cls = 'rv-patch-badge patch-disabled';
          } else {
            text = `${translate(lang, labelKey)}: ${translate(lang, 'patchFallback')}`;
            cls = 'rv-patch-badge patch-fallback';
          }
        }
        const badge = make('span', cls, text);
        if (patchStatus && typeof patchStatus.reason === 'string' && value !== 'active') {
          badge.setAttribute('title', patchStatus.reason);
        }
        return badge;
      };
      patchesEl.replaceChildren(
        buildBadge('menu', patchStatus ? patchStatus.menu : null),
        buildBadge('contextUsage', patchStatus ? patchStatus.contextUsage : null),
      );
    }

    function renderBranch(roleKey, roleClass, titleKey, entries, snapshot, lang, nextIds, trackFlash) {
      const labels = snapshot && snapshot.orchestratorLabels && typeof snapshot.orchestratorLabels === 'object'
        ? snapshot.orchestratorLabels : {};
      const efforts = snapshot && snapshot.orchestratorEfforts && typeof snapshot.orchestratorEfforts === 'object'
        ? snapshot.orchestratorEfforts : {};
      const providers = snapshot && snapshot.orchestratorProviders && typeof snapshot.orchestratorProviders === 'object'
        ? snapshot.orchestratorProviders : {};
      const lastEntry = latestForRole(entries, roleKey);

      let modelText = '';
      let providerText = '';
      let effortText = '';
      if (roleKey === 'orchestrator') {
        const fallbackName = cleanModelName(snapshot?.configuredOrchestrator, '') || 'Gemini Neon';
        const name = cleanModelName(labels.orchestrator || snapshot?.configuredOrchestrator, fallbackName || 'Gemini Neon') || 'Gemini Neon';
        effortText = efforts.orchestrator || lastEntry?.effort || 'High';
        modelText = `${name} · ${effortText}`;
        providerText = providers.orchestrator
          || cleanProviderName(lastEntry?.providerName, isCustomEntry(lastEntry) ? t('customApi') : t('nativeGoogle'));
        if (!lastEntry) {
          const cfgRaw = String(snapshot?.configuredOrchestrator || '');
          providerText = providers.orchestrator || (cfgRaw.startsWith('gemini-web-') ? 'Google Web' : (cfgRaw.startsWith('bridge-') ? t('customApi') : t('nativeGoogle')));
        }
      } else if (roleKey === 'executor') {
        const fallbackName = cleanModelName(snapshot?.configuredExecutor, '') || t('notSelected');
        const baseName = cleanModelName(labels.executor, '') || cleanModelName(lastEntry?.displayName || lastEntry?.resolvedModel, fallbackName);
        effortText = efforts.executor || lastEntry?.effort || '';
        modelText = baseName ? `${baseName}${effortText ? ` · ${effortText}` : ''}` : t('notSelected');
        const cfgExecRaw = String(snapshot?.configuredExecutor || '');
        const isCustom = lastEntry ? isCustomEntry(lastEntry) : cfgExecRaw.startsWith('bridge-');
        const isWebExec = lastEntry ? isGeminiWebEntry(lastEntry) : cfgExecRaw.startsWith('gemini-web-');
        providerText = providers.executor || cleanProviderName(lastEntry?.providerName, isWebExec ? 'Google Web' : (isCustom ? t('customApi') : t('nativeGoogle')));
      } else {
        if (lastEntry) {
          const baseName = cleanModelName(lastEntry.displayName || lastEntry.resolvedModel, isGeminiWebEntry(lastEntry) ? 'Google Web' : (isCustomEntry(lastEntry) ? t('customApi') : t('nativeGoogle')));
          modelText = `${baseName}${lastEntry.effort ? ` · ${lastEntry.effort}` : ''}`;
          providerText = cleanProviderName(lastEntry.providerName, isGeminiWebEntry(lastEntry) ? 'Google Web' : (isCustomEntry(lastEntry) ? t('customApi') : t('nativeGoogle')));
        } else {
          modelText = t('notUsed');
          providerText = t('dash');
        }
      }

      const counts = snapshot && snapshot.roleCounts && typeof snapshot.roleCounts === 'object' ? snapshot.roleCounts : {};
      const countVal = typeof counts[roleKey] === 'number'
        ? counts[roleKey]
        : entries.filter(e => normalizeRole(e?.role) === roleKey).length;

      const latestId = lastEntry && lastEntry.id !== undefined ? String(lastEntry.id) : null;
      nextIds[roleKey] = latestId;
      const flashed = trackFlash && prevRoleIds && latestId !== null && prevRoleIds[roleKey] !== latestId;

      const mod = statusModifier(lastEntry?.status);
      let cls = `rv-branch ${roleClass}`;
      if (mod) cls += ` ${mod}`;
      if (flashed) cls += ' rv-flash';

      const card = make('div', cls);
      card.setAttribute('data-role', roleKey);
      card.setAttribute('data-role-label', translate(lang, titleKey));
      if (lastEntry) {
        const rawTip = [lastEntry.requestedRaw || lastEntry.requestedSlot, lastEntry.resolvedModel].filter(Boolean).join(' • ');
        if (rawTip) card.setAttribute('title', rawTip);
      }

      const head = make('div', 'rv-branch-head');
      const roleTag = make('span', `rv-role-tag ${roleClass}`, translate(lang, titleKey));
      const statusEl = make('span', mod ? `rv-status ${mod}` : 'rv-status', translate(lang, statusTextKey(lastEntry?.status)));
      head.append(roleTag, statusEl);

      const modelEl = make('div', 'rv-branch-model', modelText);

      const meta = make('div', 'rv-branch-meta');
      const isCustomRole = lastEntry
        ? isCustomEntry(lastEntry)
        : providerText === t('customApi');
      const sourceTag = make('span', isCustomRole ? 'rv-source-tag target-custom' : 'rv-source-tag target-native', providerText);
      const countEl = make('span', 'rv-branch-count', formatReqCount(countVal, lang));
      const latencyEl = make('span', 'rv-latency', formatDuration(lastEntry, lang));
      meta.append(sourceTag, countEl, latencyEl);

      card.append(head, modelEl, meta);
      return card;
    }

    function renderHop(entry, lang) {
      const status = entry && entry.status;
      const mod = statusModifier(status);
      const role = normalizeRole(entry?.role);
      const shortRole = role === 'orchestrator' ? translate(lang, 'shortOrch')
        : role === 'executor' ? translate(lang, 'shortExec')
          : role === 'direct' ? translate(lang, 'shortDirect')
            : translate(lang, 'shortUnknown');
      const roleClass = role === 'orchestrator' ? 'role-orchestrator'
        : role === 'executor' ? 'role-executor'
          : role === 'direct' ? 'role-direct' : '';

      const row = make('div', 'rv-hop');
      const rawWire = entry?.requestedRaw || entry?.requestedSlot || '';
      const rawTip = [rawWire, entry?.resolvedModel, entry?.roleSource, entry?.errorHint].filter(Boolean).join(' • ');
      if (rawTip) row.setAttribute('title', rawTip);

      const timeEl = make('span', 'rv-time', formatClock(entry?.ts));
      const roleEl = make('span', roleClass ? `rv-hop-role ${roleClass}` : 'rv-hop-role', `[${shortRole}]`);
      const custom = isCustomEntry(entry) || isGeminiWebEntry(entry);
      const webTag = isGeminiWebEntry(entry);
      const displayBase = cleanModelName(entry?.displayName || entry?.resolvedModel, webTag ? 'Google Web' : (custom ? translate(lang, 'customApi') : translate(lang, 'nativeGoogle')));
      const modelText = `${displayBase}${entry?.effort ? ` · ${entry.effort}` : ''}`;
      const modelEl = make('span', 'rv-model', modelText);
      const arrowEl = make('span', 'rv-arrow', '→');
      const providerText = cleanProviderName(entry?.providerName, webTag ? 'Google Web' : (custom ? translate(lang, 'customApi') : translate(lang, 'nativeGoogle')));
      const targetEl = make('span', custom ? 'rv-target target-custom' : 'rv-target target-native', providerText);
      const latencyEl = make('span', 'rv-latency', formatDuration(entry, lang));
      const dotEl = make('span', mod ? `rv-dot ${mod}` : 'rv-dot', '●');
      dotEl.setAttribute('aria-label', translate(lang, statusTextKey(status)));

      row.append(
        timeEl, make('span', 'rv-sep', '  '),
        roleEl, make('span', 'rv-sep', '  '),
        modelEl, make('span', 'rv-sep', '  '),
        arrowEl, make('span', 'rv-sep', '  '),
        targetEl, make('span', 'rv-sep', '  •  '),
        latencyEl
      );
      if (entry?.errorCode === 'context_length_exceeded') {
        row.append(make('span', 'rv-sep', '  '), make('span', 'rv-hop-hint', translate(lang, 'ctxExceededHint')));
      }
      row.append(make('span', 'rv-sep', '  '), dotEl);
      return row;
    }

    function renderHops() {
      if (destroyed) return;
      const lang = getLang();
      const entries = entriesOf(lastSnapshot);
      const filtered = activeFilter === 'all'
        ? entries
        : entries.filter(entry => normalizeRole(entry?.role) === activeFilter);
      const limitCount = activeLimit === 'all' ? Number.POSITIVE_INFINITY : Number(activeLimit);
      const recent = filtered.slice().reverse().slice(0, limitCount);
      hopsCount.textContent = String(recent.length);

      for (const [filterId, btn] of filterButtons) {
        const labelKey = btn.getAttribute('data-label-key');
        btn.textContent = translate(lang, labelKey || 'filterAll');
        btn.setAttribute('aria-pressed', filterId === activeFilter ? 'true' : 'false');
        const nextCls = filterId === activeFilter ? 'rv-filter-btn active' : 'rv-filter-btn';
        if (btn.className !== nextCls) btn.className = nextCls;
      }
      for (const [limKey, btn] of limitButtons) {
        const btnLim = limKey === 'all' ? 'all' : Number(limKey);
        btn.textContent = limKey === 'all' ? '\u221e' : limKey;
        const isSel = activeLimit === btnLim || String(activeLimit) === limKey;
        btn.setAttribute('aria-pressed', isSel ? 'true' : 'false');
        const nextCls = isSel ? 'rv-filter-btn rv-limit-btn active' : 'rv-filter-btn rv-limit-btn';
        if (btn.className !== nextCls) btn.className = nextCls;
      }
      limitGroup.setAttribute('aria-label', translate(lang, 'limitGroupAria'));
      legendEl.textContent = translate(lang, 'legend');
      if (!recent.length) {
        hopsList.replaceChildren(make('div', 'rv-empty', translate(lang, activeFilter === 'all' && !entries.length ? 'empty' : (entries.length ? 'noFiltered' : 'empty'))));
      } else {
        hopsList.replaceChildren(...recent.map(entry => renderHop(entry, lang)));
      }
    }

    function render() {
      if (destroyed) return;
      const lang = getLang();
      root.setAttribute('data-lang', lang);
      const mode = lastSnapshot && lastSnapshot.hubMode === 'direct' ? 'direct' : 'orchestrator';
      modeBadge.textContent = translate(lang, mode === 'direct' ? 'modeDirect' : 'modeOrch');
      modeBadge.setAttribute('data-mode', mode);
      hubCaption.textContent = translate(lang, 'hubCaption');
      hopsTitle.textContent = translate(lang, 'recentHops');
      filtersBar.setAttribute('aria-label', translate(lang, 'filterGroupAria'));
    limitGroup.setAttribute('aria-label', translate(lang, 'limitGroupAria'));
    for (const [lKey, lBtn] of limitButtons) lBtn.textContent = lKey === 'all' ? '\u221e' : lKey;
      limitGroup.setAttribute('aria-label', translate(lang, 'limitGroupAria'));
      clearBtn.textContent = translate(lang, 'clear');
      clearBtn.setAttribute('aria-label', translate(lang, 'clearAria'));

      const entries = entriesOf(lastSnapshot);
      renderPatches(lastSnapshot, lang);

      const nextIds = { orchestrator: null, executor: null, direct: null };
      const bOrch = renderBranch('orchestrator', 'role-orchestrator', 'roleOrchestrator', entries, lastSnapshot, lang, nextIds, true);
      const bExec = renderBranch('executor', 'role-executor', 'roleExecutor', entries, lastSnapshot, lang, nextIds, true);
      const bDirect = renderBranch('direct', 'role-direct', 'roleDirect', entries, lastSnapshot, lang, nextIds, true);
      prevRoleIds = nextIds;
      branchesEl.replaceChildren(bOrch, bExec, bDirect);

      renderHops();
    }

    function clearTelemetry() {
      if (destroyed || clearing) return Promise.resolve(lastSnapshot);
      const bridge = resolveBridge();
      if (!bridge || typeof bridge.clearRouteTelemetry !== 'function') {
        lastSnapshot = { ...(lastSnapshot && typeof lastSnapshot === 'object' ? lastSnapshot : {}), entries: [] };
        render();
        return Promise.resolve(lastSnapshot);
      }
      clearing = true;
      let raw;
      try {
        raw = bridge.clearRouteTelemetry();
      } catch {
        clearing = false;
        return Promise.resolve(lastSnapshot);
      }
      return Promise.resolve(raw)
        .then(next => {
          clearing = false;
          if (destroyed) return lastSnapshot;
          if (next && typeof next === 'object' && Array.isArray(next.entries)) {
            lastSnapshot = next;
          } else {
            lastSnapshot = { ...(lastSnapshot && typeof lastSnapshot === 'object' ? lastSnapshot : {}), entries: [] };
          }
          render();
          return lastSnapshot;
        })
        .catch(() => {
          clearing = false;
          return lastSnapshot;
        });
    }

    clearBtn.addEventListener('click', event => {
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
      clearTelemetry();
    });

    function refresh() {
      if (destroyed) return Promise.resolve(lastSnapshot);
      const bridge = resolveBridge();
      if (!bridge || typeof bridge.getRouteTelemetry !== 'function') {
        render();
        return Promise.resolve(lastSnapshot);
      }
      const seq = ++requestSeq;
      let raw;
      try {
        raw = bridge.getRouteTelemetry(activeLimit);
      } catch {
        if (!destroyed) render();
        return Promise.resolve(lastSnapshot);
      }
      return Promise.resolve(raw)
        .then(snapshot => {
          if (!destroyed && seq === requestSeq && snapshot && typeof snapshot === 'object') {
            lastSnapshot = snapshot;
            render();
          }
          return lastSnapshot;
        })
        .catch(() => lastSnapshot);
    }

    function setLimit(nextLimit, opts2) {
      const norm = normalizeLimit(nextLimit);
      if (norm === null || destroyed) return activeLimit;
      activeLimit = norm;
      try { globalThis.localStorage && globalThis.localStorage.setItem('agava-route-limit', String(norm)); } catch { /* ignore */ }
      if (!opts2 || opts2.persist !== false) {
        if (typeof opts.onLimitChange === 'function') {
          try { opts.onLimitChange(activeLimit); } catch { /* ignore */ }
        }
      }
      renderHops();
      void refresh();
      return activeLimit;
    }

    function setLanguage(lang) {
      const normalized = normalizeLang(lang);
      if (normalized) currentLang = normalized;
      render();
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      requestSeq += 1;
      if (timer !== null) {
        try { clearInterval(timer); } catch { /* ignore */ }
        timer = null;
      }
      if (typeof unsubscribe === 'function') {
        try { unsubscribe(); } catch { /* ignore */ }
        unsubscribe = null;
      }
      if (mountedByContainer.get(container) === handle) mountedByContainer.delete(container);
      try { container.replaceChildren(); } catch { /* ignore */ }
    }

    const handle = { refresh, setLanguage, setLimit, getLimit: () => activeLimit, destroy };
    mountedByContainer.set(container, handle);

    container.replaceChildren(root);
    render();
    refresh();

    timer = setInterval(() => {
      if (destroyed) return;
      refresh();
    }, POLL_INTERVAL_MS);
    if (timer && typeof timer.unref === 'function') timer.unref();

    const bridge = resolveBridge();
    if (bridge && typeof bridge.onRuntimeEvent === 'function') {
      try {
        const off = bridge.onRuntimeEvent(() => {
          if (!destroyed) refresh();
        });
        if (typeof off === 'function') unsubscribe = off;
      } catch { /* optional runtime events */ }
    }

    return handle;
  }

  function unmount(container) {
    const handle = container ? mountedByContainer.get(container) : null;
    if (handle) handle.destroy();
  }

  return Object.freeze({ I18N, mount, unmount, t: translate });
});
