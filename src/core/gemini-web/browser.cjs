'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');
const { spawn, execFile, execFileSync } = require('node:child_process');
const {
  resolveSafetyProfile,
  detectSafetySignal,
  humanDelay,
  abortableHumanDelay,
  sleepWithAbort,
} = require('./safety.cjs');

function gwebLog(level, event, data = {}) {
  try {
    const { defaultLogger } = require('../logger.cjs');
    const fn = defaultLogger()[level] || defaultLogger().info;
    fn.call(defaultLogger(), event, { module: 'gemini-web', ...data });
  } catch { /* Logging must never break browser automation. */ }
}

const GEMINI_URL = 'https://gemini.google.com/app';
const DEFAULT_NO_START_TIMEOUT_MS = 120000;
const DEFAULT_THINKING_STALL_TIMEOUT_MS = 150000;
const DEFAULT_EMPTY_GRACE_MS = 3500;
const DEFAULT_UNSENT_TIMEOUT_MS = 25000;
const DEFAULT_MAX_INLINE_CHARS = 80000;
const INLINE_CHUNK_CHARS = 12000;
const GEMINI_USAGE_URL = 'https://gemini.google.com/usage';
const DEFAULT_CDP_PORT = 9333;
const SAFE_MODE_USAGE_CACHE_MS = 10 * 60 * 1000;
const FAST_MODE_USAGE_CACHE_MS = 60 * 1000;
const SAFE_MODE_ERROR_COOLDOWN_MS = 30 * 1000;
const RATE_LIMIT_BANNER_RE = /rate\s*limit|too\s+many\s+requests|reached\s+your\s+limit|suspicious\s+activity|unusual\s+traffic|try\s+again\s+later|something\s+went\s+wrong|слишком\s+много\s+запросов|достигнут\s+лимит|подозрительный\s+трафик|подозрительная\s+активность|подозрительн|необычн\w*\s+трафик|что-то\s+пошло\s+не\s+так|попробуйте\s+позже|повторите\s+попытку\s+позже|произошла\s+ошибка|captcha|verify\s+you\s+are\s+human|капч|подтвердите,?\s+что\s+вы\s+не\s+робот/i;
const NON_MODEL_MENU_ITEM_RE = /загрузить\s*файл|добавить\s*с\s*google|google\s*диск|google\s*drive|upload\s*file|add\s*from\s*drive|import\s*code|импорт|фото|камер|photo|camera|attach|вложен|deep\s*research|canvas|создать\s*изображен|create\s*image|видео|video|инструмент|tools|настройк|settings|справк|help|выйти|sign\s*out|скачать\s*приложен|download\s*app|добавить\s+файл|прикрепить|вставить\s+изображ|галерея|gallery|tải\s+tệp\s+lên|thêm\s+tệp/i;
const NON_MODEL_MENU_ITEM_RE_SOURCE = NON_MODEL_MENU_ITEM_RE.source;

function isNonModelMenuItem(label) {
  const s = String(label || '').trim();
  if (!s || s.length > 80) return true;
  if (NON_MODEL_MENU_ITEM_RE.test(s)) return true;
  const stripped = s.replace(/^(?:attach_file|upload|upload_file|add|add_to_drive|drive_folder_upload|image|photo_camera|photo_library|insert_photo|mic|plus|add_circle|more_horiz)\s+/i, '').trim();
  return NON_MODEL_MENU_ITEM_RE.test(stripped);
}

// Returns ordered array of candidate model-picker buttons (never '+'/attachment/tools/upload).
const FIND_MODEL_CANDIDATES_JS = `(() => {
  const isVis = (el) => {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const badRe = /(^|\\s)\\+(\\s|$)|add\\s*files?|upload|drive|attach|microphone|голос|voice|отправ|send|tools|инструмент|добавить|загрузить|файл|диск|скачать|прикреп|more_vert|add_circle/i;
  const autoModeRe = /^(авто|auto)(\\s|$)/i;
  const out = [];
  const seen = new Set();
  const push = (el, prio) => {
    if (!el || !isVis(el)) return;
    const btn = (el.tagName === 'BUTTON' || el.getAttribute('role') === 'button') ? el : (el.querySelector('button, [role="button"]') || el);
    if (!btn || !isVis(btn) || seen.has(btn)) return;
    const al = btn.getAttribute('aria-label') || '';
    const tip = btn.getAttribute('mattooltip') || btn.getAttribute('data-mat-tooltip') || '';
    const txt = String(btn.innerText || btn.textContent || '').replace(/\\s+/g, ' ').trim();
    if (badRe.test(al) || badRe.test(txt)) return;
    seen.add(btn);
    out.push({ el: btn, prio });
  };
  const directSels = [
    'button[data-test-id="bard-mode-menu-button"]',
    '[data-test-id="bard-mode-menu-button"] button',
    '[data-test-id="bard-mode-menu-button"]',
    'bard-mode-switcher button',
    'model-picker button'
  ];
  directSels.forEach((sel, i) => {
    document.querySelectorAll(sel).forEach(el => push(el, 1000 - i * 10));
  });
  const btns = Array.from(document.querySelectorAll('button, [role="button"], [aria-haspopup="menu"]')).filter(isVis);
  const labelRe = /mode\\s*picker|switch\\s+model|choose.*model|select.*model|выбор\\s+модели|выбрать\\s+модель|выбор\\s+режима|сменить\\s+модель|переключ.*режим/i;
  for (const el of btns) {
    const al = el.getAttribute('aria-label') || '';
    const tip = el.getAttribute('mattooltip') || el.getAttribute('data-mat-tooltip') || '';
    if (labelRe.test(al) || labelRe.test(tip)) push(el, 800);
  }
  const textRe = /^(gemini\\s*)?(neon|helium|carbon|argon|hydrogen|fast|pro|flash|thinking|ultra|plus|авто|auto|2\\.5|3\\.0|3\\.5|быстр|думающ|про)(\\b|\\s|$)|^(gemini\\s+\\w+|модель\\s+\\S+)/i;
  for (const el of btns) {
    const txt = String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
    if (txt.length > 60 || !textRe.test(txt)) continue;
    push(el, autoModeRe.test(txt) ? 450 : 500);
  }
  out.sort((a, b) => b.prio - a.prio);
  return out.map(x => x.el);
})()`;

const FIND_MODEL_BTN_JS = `(${FIND_MODEL_CANDIDATES_JS})[0] || null`;

// Visibility check inside browser DOM: GemMenu / Angular CDK keeps hidden menus at width=0 or visibility:hidden
// even if role="menu" remains mounted in the DOM.
const OPEN_MENU_SELECTOR_LIST = [
  'gem-menu[data-test-id="gem-mode-menu"]',
  '[data-test-id="bard-mode-desktop-gem-menu"] gem-menu[role="menu"]',
  '[role="menu"]',
  '[role="listbox"]',
];

function inPageIsVisSource() {
  return `(el) => {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    const s = typeof getComputedStyle === 'function' ? getComputedStyle(el) : { display: '', visibility: '' };
    return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && el.getAttribute('data-visible') !== 'false';
  }`;
}

const VISIBLE_MENU_OPEN_EXPR = `/*agava:visible-menu-open*/(() => {
  const isVis = ${inPageIsVisSource()};
  return Array.from(document.querySelectorAll(${JSON.stringify(OPEN_MENU_SELECTOR_LIST.join(', ') + ', .mat-mdc-menu-panel')})).some(isVis);
})()`;

const MODEL_ITEM_SELECTOR = 'gem-menu-item[role="menuitemradio"], gem-menu-item[role="menuitem"], [role="menuitemradio"], [role="menuitem"], mat-option, .mat-mdc-menu-item, button.mat-menu-item';

const READ_MODEL_ITEMS_EXPR = `/*agava:read-model-items*/(() => {
  const isVis = ${inPageIsVisSource()};
  const nonModelRe = new RegExp(${JSON.stringify(NON_MODEL_MENU_ITEM_RE.source)}, 'i');
  const effortItemRe = new RegExp(${JSON.stringify('thinking level|reasoning level|reasoning effort|уровень размыш|степень размыш|уровень рассужд|степень рассужд|размышлени|мышлени|рассуждени|cấp độ tư duy')}, 'i');
  const allMenus = Array.from(document.querySelectorAll('gem-menu[role="menu"], [data-test-id="bard-mode-desktop-gem-menu"] [role="menu"], [role="menu"], [role="listbox"]')).filter(isVis);
  if (!allMenus.length) return { items: [], prevSelected: '', menuOpen: false };
  // Pick root model menu (never a thinking-level submenu pane).
  const mainCandidates = allMenus.filter((m) => m.getAttribute('data-test-id') === 'gem-mode-menu' || m.getAttribute('value') !== 'thinking_level');
  const rootMenu = allMenus.find((m) => m.getAttribute('data-test-id') === 'gem-mode-menu')
    || mainCandidates.find((m) => m.querySelector('[value="thinking_level"]'))
    || mainCandidates[0]
    || allMenus[0];
  if (!rootMenu) return { items: [], prevSelected: '', menuOpen: true };

  const closestMenu = (el) => {
    if (typeof el.closest === 'function') return el.closest('gem-menu[role="menu"], [role="menu"], [role="listbox"]');
    let p = el.parentElement;
    while (p && p !== rootMenu) {
      const role = p.getAttribute && p.getAttribute('role');
      if (p.tagName === 'GEM-MENU' || role === 'menu' || role === 'listbox') return p;
      p = p.parentElement;
    }
    return rootMenu;
  };

  const ligatureRe = /^(lock|lock_outline|lock_person|check|check_circle|chevron_right|arrow_right|spark|auto_awesome|stars|expand_more|keyboard_arrow_right)$/i;
  const badgeOnlyRe = /^(new|pro|ultra|plus|beta|upgrade|ai ultra|ai pro|ai plus|обновить|подписка|новый|бета)$/i;
  const upgradeRe = /\\b(upgrade|ai\\s+ultra|ai\\s+pro|subscribe)\\b|обновить|подписк/i;
  const modelNameRe = /^(?:gemini[\\s-]*)?(?:neon|helium|carbon|argon|hydrogen|oxygen|flash|pro|ultra|plus|fast|thinking|lite)(?:\\s*[\\d.]+)?$/i;
  const els = Array.from(rootMenu.querySelectorAll(${JSON.stringify(MODEL_ITEM_SELECTOR)})).filter((el) => isVis(el) && closestMenu(el) === rootMenu);
  const items = [];
  let prevSelected = '';
  for (const el of els) {
    const rawStr = String(el.innerText || el.textContent || '');
    const rawText = rawStr.replace(/\\s+/g, ' ');
    const labelEl = el.querySelector('.label');
    const subEl = el.querySelector('.sublabel');
    const lblText = labelEl ? String(labelEl.textContent || '').trim() : '';
    const subText = subEl ? String(subEl.textContent || '').trim() : '';
    if (effortItemRe.test(lblText || rawText) || el.getAttribute('value') === 'thinking_level' || el.getAttribute('aria-haspopup') === 'true') continue;
    const lines = rawStr.split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean)
      .filter((s) => !ligatureRe.test(s) && !badgeOnlyRe.test(s));
    let modelLabel = '';
    if (modelNameRe.test(subText)) modelLabel = subText;
    else if (lblText && !badgeOnlyRe.test(lblText)) modelLabel = lblText;
    else modelLabel = (lines[0] || '').trim();
    const titleText = lblText || modelLabel;
    if (!modelLabel || nonModelRe.test(modelLabel) || nonModelRe.test(titleText)) continue;

    const modeId = el.getAttribute('data-mode-id') || '';
    const testId = el.getAttribute('data-test-id') || '';
    const disabledAttr = el.disabled === true || el.getAttribute('aria-disabled') === 'true' ||
      (el.hasAttribute('data-disabled') && el.getAttribute('data-disabled') !== 'false');
    const hasLockIcon = Boolean(
      el.querySelector('mat-icon[fonticon*="lock" i], mat-icon[data-mat-icon-name*="lock" i], [data-icon*="lock" i], svg[aria-label*="lock" i], svg.lock, .lock-icon') ||
      Array.from(el.querySelectorAll('mat-icon, .google-symbols, .material-icons, span')).some((n) => /^(lock|lock_outline|lock_person)$/i.test(String((n.getAttribute && (n.getAttribute('fonticon') || n.getAttribute('data-mat-icon-name'))) || n.textContent || '').trim())) ||
      Array.from(el.querySelectorAll('svg')).some((svg) => /lock/i.test((svg.getAttribute('aria-label') || '') + ' ' + (svg.getAttribute('class') || '') + ' ' + ((svg.querySelector('title') && svg.querySelector('title').textContent) || '')))
    );
    const isUpsellId = /upsell/i.test(modeId) || /upsell/i.test(testId);
    const hasUpgradeBadge = Array.from(el.querySelectorAll('button, a, span, div')).some((n) => {
      if (n.children && n.children.length > 0) return false;
      const nt = (n.textContent || '').trim();
      return nt.length > 0 && nt.length <= 28 && upgradeRe.test(nt);
    });
    let lockReason = '';
    if (disabledAttr) lockReason = 'disabled';
    else if (isUpsellId || hasLockIcon) lockReason = isUpsellId ? 'upgrade_required' : 'locked';
    else if (hasUpgradeBadge && upgradeRe.test(rawText)) lockReason = 'upgrade_required';
    const locked = Boolean(lockReason);
    const selected = el.getAttribute('aria-checked') === 'true' || (el.classList && el.classList.contains('selected'));
    if (selected && !locked && !prevSelected) prevSelected = modelLabel;
    const r = el.getBoundingClientRect();
    items.push({
      webName: modelLabel,
      label: modelLabel,
      subLabel: subText,
      titleLabel: titleText,
      modeId,
      testId,
      locked,
      lockReason,
      selected,
      x: r.left + r.width / 2,
      y: r.top + r.height / 2,
    });
  }
  return { items, prevSelected, menuOpen: true };
})()`;

// Validate an opened menu / overlay pane is a model menu (not attachments/tools).
const MODEL_MENU_VALID_EXPR = `/*agava:model-menu-valid*/(() => {
  const isVis = (el) => {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    const s = typeof getComputedStyle === 'function' ? getComputedStyle(el) : { display: '', visibility: '' };
    return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
  };
  const menus = Array.from(document.querySelectorAll('gem-menu[role="menu"], [data-test-id="bard-mode-desktop-gem-menu"] [role="menu"], [role="menu"], [role="listbox"], .mat-mdc-menu-panel'))
    .filter((el) => isVis(el) && el.getAttribute('data-visible') !== 'false');
  if (!menus.length) return false;
  const nonModelRe = new RegExp(${JSON.stringify(NON_MODEL_MENU_ITEM_RE.source)}, 'i');
  const lig = /^(lock|lock_outline|lock_person|check|check_circle|chevron_right|arrow_right|spark|auto_awesome|stars|expand_more|keyboard_arrow_right)$/i;
  const effortRe = new RegExp(${JSON.stringify('thinking level|reasoning level|reasoning effort|effort|thinking|уровень размыш|степень размыш|уровень рассужд|степень рассужд|размышлени|мышлени|рассуждени|cấp độ tư duy')}, 'i');
  for (const root of menus) {
    if (root.getAttribute('role') === 'listbox' && !root.querySelector('gem-menu-item')) continue;
    const all = Array.from(root.querySelectorAll('gem-menu-item[role="menuitemradio"], gem-menu-item[role="menuitem"], [role="menuitemradio"], [role="menuitem"], mat-option, .mat-mdc-menu-item, button.mat-menu-item'))
      .filter((el) => el === root || isVis(el));
    if (!all.length) continue;
    const valid = all.filter((el) => {
      const labelEl = el.querySelector('.label');
      const raw = labelEl ? labelEl.textContent : String(el.innerText || el.textContent || '').split(/\\r?\\n/)[0];
      const first = String(raw || '').trim().split('\\n').map((s) => s.trim()).filter(Boolean).filter((s) => !lig.test(s))[0] || '';
      if (!first || nonModelRe.test(first)) return false;
      return true;
    });
    if (!valid.length) continue;
    const radios = all.filter((el) => el.getAttribute('role') === 'menuitemradio');
    const rootText = String(root.innerText || '') + ' ' + valid.map((el) => (el.querySelector('.sublabel')?.textContent || '')).join(' ');
    const hasEffortTrigger = Boolean(root.querySelector('[value="thinking_level"], gem-menu-item[value="thinking_level"]')) || effortRe.test(rootText);
    if (radios.length > 0) {
      const modelish = valid.some((el) => /gemini|neon|helium|carbon|argon|hydrogen|pro|flash|fast|thinking|ultra|plus|авто|auto|быср|быстр|думающ|модел|анализ|повседневн|сложные|2\\.5|3\\./i.test(String(el.innerText || el.textContent || '')));
      const hasEffortOrBadge = hasEffortTrigger || /thinking|effort|размыш|мышлен|рассужд|upgrade|pro|ultra/i.test(rootText);
      if (modelish || hasEffortOrBadge) return true;
    }
    if (hasEffortTrigger && valid.length >= 2) return true;
  }
  return false;
})()`;
const EFFORT_TRIGGER_RE_SOURCE = 'thinking level|reasoning level|reasoning effort|effort|thinking|уровень размыш|степень размыш|уровень рассужд|степень рассужд|размышлени|мышлени|рассуждени|cấp độ tư duy';


function makeAbortError(message = 'Request aborted.') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function abortableSleep(ms, signal, sleepImpl = sleep) {
  if (signal && signal.aborted) return Promise.reject(makeAbortError());
  const delay = Math.max(0, Number(ms) || 0);
  if (delay <= 0) return Promise.resolve();
  if (sleepImpl === sleep) {
    return new Promise((resolve, reject) => {
      let done = false;
      const onAbort = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(makeAbortError());
      };
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
        resolve();
      }, delay);
      if (timer.unref) timer.unref();
      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(makeAbortError());
    };
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    Promise.resolve(sleepImpl(delay, signal)).then(
      val => {
        if (settled) return;
        settled = true;
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
        resolve(val);
      },
      err => {
        if (settled) return;
        settled = true;
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
        reject(err);
      },
    );
  });
}

const WEB_EFFORT_ORDER = Object.freeze(['low', 'medium', 'high', 'extra_high', 'max']);

function normalizeWebEffort(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/[\s_-]+/g, ' ');
  if (!s) return '';
  if (/extra\s*high|\bxhigh\b|очень\s*высок|сверхвысок|cực\s*cao/.test(s)) return 'extra_high';
  if (/\bmax\b|максимальн|tối\s*đa/.test(s)) return 'max';
  if (/\blow\b|низк|thấp/.test(s)) return 'low';
  if (/\bmedium\b|средн|trung\s*bình/.test(s)) return 'medium';
  if (/\bhigh\b|высок|\bcao\b/.test(s)) return 'high';
  return '';
}

function slugifyWebModelId(label) {
  const cleaned = String(label || '')
    .toLowerCase()
    .replace(/\(\s*web\s*\)/g, '')
    .replace(/[^a-z0-9а-яё]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return `gemini-web-${cleaned || 'model'}`;
}

const NON_CHROMIUM_BROWSERS = Object.freeze({
  'firefox.exe': 'Mozilla Firefox',
  'librewolf.exe': 'LibreWolf',
  'zen.exe': 'Zen Browser',
  'waterfox.exe': 'Waterfox',
  'palemoon.exe': 'Pale Moon',
  'basilisk.exe': 'Basilisk',
  'seamonkey.exe': 'SeaMonkey',
  'floorp.exe': 'Floorp',
  'safari.exe': 'Safari',
});

const sleep = ms => new Promise(resolve => {
  const timer = setTimeout(resolve, ms);
  if (timer.unref) timer.unref();
});

function validateBrowserExecutable(exePath, { fsImpl = fs } = {}) {
  const raw = typeof exePath === 'string' ? exePath.trim() : '';
  if (!raw) {
    return { ok: false, missing: true, nonChromium: false, browserName: '', warning: 'Browser executable path is empty.' };
  }
  const base = path.basename(raw).toLowerCase();
  if (NON_CHROMIUM_BROWSERS[base]) {
    const browserName = NON_CHROMIUM_BROWSERS[base];
    return {
      ok: false,
      missing: false,
      nonChromium: true,
      browserName,
      warning: `${browserName} (${base}) is not Chromium-based and does not support Chrome DevTools Protocol (CDP). Choose Chrome, Edge, Brave, Vivaldi, Opera, Yandex Browser, Chromium, Thorium, or Arc.`,
    };
  }
  try {
    const stat = fsImpl.statSync(raw);
    if (!stat || !stat.isFile()) {
      return { ok: false, missing: true, nonChromium: false, browserName: base, warning: `Browser executable not found: ${raw}` };
    }
  } catch {
    return { ok: false, missing: true, nonChromium: false, browserName: base, warning: `Browser executable not found: ${raw}` };
  }
  return { ok: true, missing: false, nonChromium: false, browserName: detectBrowserNameFromPath(raw), path: path.resolve(raw), warning: '' };
}

function detectBrowserNameFromPath(exePath) {
  const lower = String(exePath || '').toLowerCase();
  const base = path.basename(lower);
  if (base === 'msedge.exe' || lower.includes('\\microsoft\\edge')) return 'Microsoft Edge';
  if (base === 'brave.exe' || lower.includes('bravesoftware')) return 'Brave';
  if (base === 'vivaldi.exe' || lower.includes('\\vivaldi\\')) return 'Vivaldi';
  if (lower.includes('opera gx')) return 'Opera GX';
  if (base === 'opera.exe' || lower.includes('\\opera\\')) return 'Opera';
  if (base === 'browser.exe' && lower.includes('yandex')) return 'Yandex Browser';
  if (base === 'thorium.exe' || lower.includes('\\thorium\\')) return 'Thorium';
  if (base === 'arc.exe' || lower.includes('\\arc\\')) return 'Arc';
  if (lower.includes('ungoogled')) return 'Ungoogled Chromium';
  if (lower.includes('\\chromium\\')) return 'Chromium';
  if (base === 'chrome.exe') return 'Google Chrome';
  return path.basename(exePath || 'Chromium');
}

function detectBrowserIdFromPath(exePath, name) {
  const lower = `${name || ''} ${exePath || ''}`.toLowerCase();
  if (lower.includes('microsoft edge') || lower.includes('msedge')) return 'edge';
  if (lower.includes('brave')) return 'brave';
  if (lower.includes('vivaldi')) return 'vivaldi';
  if (lower.includes('opera gx')) return 'opera-gx';
  if (lower.includes('opera')) return 'opera';
  if (lower.includes('yandex')) return 'yandex';
  if (lower.includes('thorium')) return 'thorium';
  if (lower.includes('arc')) return 'arc';
  if (lower.includes('ungoogled')) return 'ungoogled-chromium';
  if (lower.includes('chromium')) return 'chromium';
  if (lower.includes('google chrome') || lower.includes('chrome.exe')) return 'chrome';
  return 'chromium-custom';
}

function readSiblingVersion(exePath, fsImpl = fs) {
  try {
    const dir = path.dirname(exePath);
    const entries = fsImpl.readdirSync(dir);
    for (const entry of entries) {
      if (/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(entry)) return entry;
    }
  } catch { /* Version discovery is optional. */ }
  return '';
}

function readAppPathFromRegistry(execFileSyncImpl, rootKey, exeName) {
  if (process.platform !== 'win32' || typeof execFileSyncImpl !== 'function') return '';
  try {
    const out = execFileSyncImpl('reg.exe', [
      'query',
      `${rootKey}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exeName}`,
      '/ve',
    ], { encoding: 'utf8', timeout: 1500, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const match = /REG_(?:EXPAND_)?SZ\s+(.+)/i.exec(String(out || ''));
    return match ? match[1].trim().replace(/^"|"$/g, '') : '';
  } catch {
    return '';
  }
}

function scanChromiumBrowsers({ fsImpl = fs, env = process.env, execFileSyncImpl = execFileSync, skipRegistry = false } = {}) {
  const pf = env.ProgramFiles || env['PROGRAMFILES'] || '';
  const pf86 = env['ProgramFiles(x86)'] || env['PROGRAMFILES(X86)'] || '';
  const local = env.LOCALAPPDATA || '';
  const join = (base, ...parts) => (base ? path.join(base, ...parts) : '');

  const candidates = [
    { id: 'chrome', name: 'Google Chrome', path: join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe') },
    { id: 'chrome', name: 'Google Chrome', path: join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe') },
    { id: 'chrome', name: 'Google Chrome', path: join(local, 'Google', 'Chrome', 'Application', 'chrome.exe') },
    { id: 'edge', name: 'Microsoft Edge', path: join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe') },
    { id: 'edge', name: 'Microsoft Edge', path: join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe') },
    { id: 'edge', name: 'Microsoft Edge', path: join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe') },
    { id: 'brave', name: 'Brave', path: join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe') },
    { id: 'brave', name: 'Brave', path: join(pf86, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe') },
    { id: 'brave', name: 'Brave', path: join(local, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe') },
    { id: 'vivaldi', name: 'Vivaldi', path: join(local, 'Vivaldi', 'Application', 'vivaldi.exe') },
    { id: 'vivaldi', name: 'Vivaldi', path: join(pf, 'Vivaldi', 'Application', 'vivaldi.exe') },
    { id: 'vivaldi', name: 'Vivaldi', path: join(pf86, 'Vivaldi', 'Application', 'vivaldi.exe') },
    { id: 'opera', name: 'Opera', path: join(local, 'Programs', 'Opera', 'opera.exe') },
    { id: 'opera', name: 'Opera', path: join(local, 'Programs', 'Opera', 'launcher.exe') },
    { id: 'opera', name: 'Opera', path: join(pf, 'Opera', 'opera.exe') },
    { id: 'opera', name: 'Opera', path: join(pf, 'Opera', 'launcher.exe') },
    { id: 'opera-gx', name: 'Opera GX', path: join(local, 'Programs', 'Opera GX', 'opera.exe') },
    { id: 'opera-gx', name: 'Opera GX', path: join(local, 'Programs', 'Opera GX', 'launcher.exe') },
    { id: 'yandex', name: 'Yandex Browser', path: join(local, 'Yandex', 'YandexBrowser', 'Application', 'browser.exe') },
    { id: 'yandex', name: 'Yandex Browser', path: join(pf, 'Yandex', 'YandexBrowser', 'Application', 'browser.exe') },
    { id: 'yandex', name: 'Yandex Browser', path: join(pf86, 'Yandex', 'YandexBrowser', 'Application', 'browser.exe') },
    { id: 'chromium', name: 'Chromium', path: join(local, 'Chromium', 'Application', 'chrome.exe') },
    { id: 'chromium', name: 'Chromium', path: join(pf, 'Chromium', 'Application', 'chrome.exe') },
    { id: 'chromium', name: 'Chromium', path: join(pf86, 'Chromium', 'Application', 'chrome.exe') },
    { id: 'ungoogled-chromium', name: 'Ungoogled Chromium', path: join(local, 'Ungoogled Chromium', 'Application', 'chrome.exe') },
    { id: 'ungoogled-chromium', name: 'Ungoogled Chromium', path: join(pf, 'Ungoogled Chromium', 'Application', 'chrome.exe') },
    { id: 'thorium', name: 'Thorium', path: join(local, 'Thorium', 'Application', 'thorium.exe') },
    { id: 'thorium', name: 'Thorium', path: join(pf, 'Thorium', 'Application', 'thorium.exe') },
    { id: 'arc', name: 'Arc', path: join(local, 'Arc', 'Arc.exe') },
    { id: 'arc', name: 'Arc', path: join(local, 'Microsoft', 'WindowsApps', 'arc.exe') },
  ];

  if (!skipRegistry && process.platform === 'win32') {
    const regExes = ['chrome.exe', 'msedge.exe', 'brave.exe', 'vivaldi.exe', 'opera.exe', 'browser.exe', 'thorium.exe', 'arc.exe'];
    for (const rootKey of ['HKLM', 'HKCU']) {
      for (const exeName of regExes) {
        const regPath = readAppPathFromRegistry(execFileSyncImpl, rootKey, exeName);
        if (regPath) {
          const check = validateBrowserExecutable(regPath, { fsImpl });
          if (check.ok) {
            candidates.push({
              id: detectBrowserIdFromPath(regPath, check.browserName),
              name: check.browserName,
              path: regPath,
            });
          }
        }
      }
    }
  }

  const seen = new Set();
  const out = [];
  for (const cand of candidates) {
    if (!cand.path) continue;
    const norm = process.platform === 'win32' ? path.resolve(cand.path).toLowerCase() : path.resolve(cand.path);
    if (seen.has(norm)) continue;
    const check = validateBrowserExecutable(cand.path, { fsImpl });
    if (!check.ok) continue;
    seen.add(norm);
    const version = readSiblingVersion(cand.path, fsImpl);
    out.push({
      id: cand.id || detectBrowserIdFromPath(cand.path, cand.name),
      name: cand.name || check.browserName,
      path: path.resolve(cand.path),
      ...(version ? { version } : {}),
    });
  }
  return out;
}

const WIN_CTL_PS_SCRIPT = `
$ErrorActionPreference = "Stop"
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class AgavaChromeWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  public static IntPtr FindTopWindow(uint pid) {
    IntPtr best = IntPtr.Zero; long bestArea = 0;
    EnumWindows(delegate (IntPtr h, IntPtr l) {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p != pid) return true;
      StringBuilder sb = new StringBuilder(64); GetClassName(h, sb, 64);
      if (sb.ToString() != "Chrome_WidgetWin_1") return true;
      RECT r; GetWindowRect(h, out r);
      int w = r.R - r.L, hh = r.B - r.T;
      long a = (long)w * hh;
      if (w >= 200 && hh >= 200 && a > bestArea) { best = h; bestArea = a; }
      return true;
    }, IntPtr.Zero);
    return best;
  }
}
"@
function Reply([string]$text) { [Console]::Out.WriteLine($text); [Console]::Out.Flush() }
function Hwnd([string]$text) { return [IntPtr][int64]$text }
function Find-BrowserWindow([string]$profile) {
  $norm = $profile.Replace("/", "\\").TrimEnd("\\").ToLowerInvariant()
  for ($i = 0; $i -lt 120; $i++) {
    $procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
      Where-Object {
        $_.CommandLine -and
        $_.CommandLine.Replace("/", "\\").ToLowerInvariant().Contains($norm) -and
        -not $_.CommandLine.Contains("--type=")
      }
    foreach ($p in $procs) {
      $h = [AgavaChromeWin]::FindTopWindow([uint32]$p.ProcessId)
      if ($h -ne [IntPtr]::Zero) { return $h }
    }
    Start-Sleep -Milliseconds 100
  }
  throw "Browser window for profile not found."
}
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  try {
    $f = $line.Split("\`t")
    switch ($f[0]) {
      "FIND" {
        $h = Find-BrowserWindow $f[1]
        Reply ("OK " + [int64]$h)
      }
      "SHOW" {
        $h = Hwnd $f[1]
        if (-not [AgavaChromeWin]::IsWindow($h)) { throw "HWND gone." }
        $x = [int]$f[2]; $y = [int]$f[3]; $w = [int]$f[4]; $hh = [int]$f[5]
        [AgavaChromeWin]::ShowWindow($h, 9) | Out-Null
        [AgavaChromeWin]::SetWindowPos($h, [IntPtr]::Zero, $x, $y, $w, $hh, 0x0040) | Out-Null
        [AgavaChromeWin]::BringWindowToTop($h) | Out-Null
        [AgavaChromeWin]::SetForegroundWindow($h) | Out-Null
        Reply "OK"
      }
      "HIDE" {
        $h = Hwnd $f[1]
        if (-not [AgavaChromeWin]::IsWindow($h)) { Reply "OK"; break }
        [AgavaChromeWin]::ShowWindow($h, 0) | Out-Null
        [AgavaChromeWin]::SetWindowPos($h, [IntPtr]::Zero, -30000, -30000, 0, 0, 0x0015) | Out-Null
        Reply "OK"
      }
      "STATE" {
        $h = Hwnd $f[1]
        if (-not [AgavaChromeWin]::IsWindow($h)) { throw "HWND gone." }
        $vis = if ([AgavaChromeWin]::IsWindowVisible($h)) { 1 } else { 0 }
        $r = New-Object AgavaChromeWin+RECT
        [AgavaChromeWin]::GetWindowRect($h, [ref]$r) | Out-Null
        Reply ("OK " + $vis + " " + $r.L + " " + $r.T + " " + ($r.R - $r.L) + " " + ($r.B - $r.T))
      }
      "CLOSE" {
        $h = Hwnd $f[1]
        if ([AgavaChromeWin]::IsWindow($h)) {
          [AgavaChromeWin]::PostMessage($h, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
        }
        Reply "OK"
      }
      "QUIT" { Reply "OK"; exit 0 }
      default { Reply ("ERR invalid command: " + $f[0]) }
    }
  } catch {
    Reply ("ERR " + $_.Exception.Message)
  }
}
`;

class WinWindowHelper {
  constructor() {
    this.proc = null;
    this.queue = [];
    this.encoded = Buffer.from(WIN_CTL_PS_SCRIPT, 'utf16le').toString('base64');
  }

  ensureStarted() {
    if (process.platform !== 'win32') return;
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) return;
    const proc = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', this.encoded],
      { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true },
    );
    this.proc = proc;
    const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
    rl.on('line', line => {
      const next = this.queue.shift();
      if (next) next.resolve(line);
    });
    const failAll = () => {
      this.proc = null;
      while (this.queue.length) {
        const item = this.queue.shift();
        item.reject(new Error('WinWindowHelper closed.'));
      }
    };
    proc.on('exit', failAll);
    proc.on('error', failAll);
  }

  send(...parts) {
    if (process.platform !== 'win32') return Promise.resolve('OK');
    this.ensureStarted();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.queue.findIndex(q => q.timer === timer);
        if (idx >= 0) this.queue.splice(idx, 1);
        reject(new Error(`WinWindowHelper timeout: ${parts[0]}`));
      }, 16000);
      if (timer.unref) timer.unref();
      this.queue.push({
        timer,
        resolve: line => { clearTimeout(timer); resolve(line); },
        reject: err => { clearTimeout(timer); reject(err); },
      });
      try {
        this.proc.stdin.write(parts.join('\t') + '\n', 'utf8');
      } catch (err) {
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  quit() {
    if (this.proc) {
      try { this.proc.stdin.write('QUIT\n', 'utf8'); } catch { /* ignore */ }
      try { this.proc.stdin.end(); } catch { /* ignore */ }
      try { this.proc.kill(); } catch { /* ignore */ }
      this.proc = null;
    }
    while (this.queue.length) {
      const item = this.queue.shift();
      clearTimeout(item.timer);
      item.reject(new Error('WinWindowHelper stopped.'));
    }
  }
}

const GEMINI_INSPECT_EXPR = `(() => {
  const url = location.href || "";
  const isLogin = /accounts\\.google\\.com/i.test(url) ||
    Boolean(document.querySelector('a[href*="accounts.google.com/ServiceLogin"]')) ||
    Boolean(Array.from(document.querySelectorAll('a, button')).find((el) => /^(sign in|войти|đăng nhập)$/i.test((el.textContent || "").trim())));
  const isVis = (el) => {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden";
  };
  const composerSels = [
    '[contenteditable="true"][role="textbox"]',
    'rich-textarea .ql-editor[contenteditable="true"]',
    'div.ql-editor[contenteditable="true"]',
    'rich-textarea [contenteditable="true"]',
    'textarea[aria-label]'
  ];
  let box = null;
  for (const sel of composerSels) {
    const el = document.querySelector(sel);
    if (el && isVis(el)) { box = el; break; }
  }
  const stopSels = [
    'button[data-test-id="stop-button"]',
    'button[data-testid="stop-button"]',
    'button[aria-label*="Stop" i]',
    'button[aria-label*="Остановить" i]',
    'button[aria-label*="Dừng" i]',
    'gem-icon-button.stop button',
    'gem-icon-button.send-button.stop button',
    'button.stop-button'
  ];
  const stopCandidates = Array.from(document.querySelectorAll(stopSels.join(", "))).filter(isVis);
  const iconStop = Array.from(document.querySelectorAll('[data-test-id="send-button-container"] button, gem-icon-button button')).find((b) =>
    isVis(b) && Boolean(b.querySelector('mat-icon[fonticon="stop"], mat-icon[data-mat-icon-name="stop"]'))
  );
  const stopBtn = stopCandidates[0] || iconStop || null;
  const NOISE_SEL = 'button, gem-icon-button, [role="toolbar"], [role="menu"], svg, style, script, mat-icon, model-thoughts, .model-thoughts, [data-test-id*="thought" i], [class*="thought-container" i], [class*="thoughts-panel" i], thinking-overlay, .thinking-overlay, thinking-dots-animation, .gpi-static-text-loader, sources-list, response-info-line, .response-footer, .source-inline-chips';
  const PRE_NOISE_SEL = 'model-thoughts, .model-thoughts, [data-test-id*="thought" i], [class*="thought-container" i], [class*="thoughts-panel" i], thinking-overlay, .thinking-overlay, thinking-dots-animation, .gpi-static-text-loader, sources-list, response-info-line, .response-footer, .source-inline-chips, style, script';
  const extractCleanText = (el) => {
    if (!el) return "";
    const directMd = Array.from(el.querySelectorAll('message-content .markdown, .markdown-main-panel, message-content')).filter((m) => !m.closest('model-thoughts, .model-thoughts, [data-test-id*="thought" i]'));
    const uniqueMd = [];
    for (const m of directMd) {
      if (m.tagName === 'DIV' && uniqueMd.some((u) => u !== m && u.contains && u.contains(m) && m.querySelector('.markdown') === null)) continue;
      if (!uniqueMd.some((u) => u === m || (u.contains && u.contains(m)))) uniqueMd.push(m);
    }
    const targets = uniqueMd.length ? uniqueMd.slice(-1) : [el];
    const parts = targets.map((tEl) => {
      const clone = tEl.cloneNode(true);
      if (typeof clone.querySelectorAll === 'function') {
        clone.querySelectorAll(PRE_NOISE_SEL).forEach((n) => n.remove());
      }
      const codeBlocks = [];
      if (typeof clone.querySelectorAll === 'function' && typeof document !== 'undefined' && typeof document.createTextNode === 'function') {
        const rawBlocks = Array.from(clone.querySelectorAll('code-block, pre')).filter((blk) => {
          if (!blk || !blk.parentNode) return false;
          if (blk.tagName === 'PRE' && typeof blk.closest === 'function' && blk.closest('code-block')) return false;
          return true;
        });
        for (const blk of rawBlocks) {
          const codeEl = (typeof blk.querySelector === 'function' && (
            blk.querySelector('code[data-test-id="code-content"], pre code, code') ||
            blk.querySelector('pre')
          )) || (blk.tagName === 'PRE' ? blk : null);
          if (!codeEl) continue;
          const codeText = String(codeEl.textContent || '').replace(/\\r\\n/g, '\\n').replace(/\\n$/, '');
          let lang = '';
          const clsMatch = /\\b(?:language|lang)-([a-z0-9_+-]+)\\b/i.exec(String(codeEl.className || ''));
          if (clsMatch) {
            lang = clsMatch[1];
          } else if (typeof blk.querySelectorAll === 'function') {
            const langNodes = Array.from(blk.querySelectorAll('.code-block-decoration span, .code-block-decoration .language, [class*="code-block-decoration"] span, .header span'));
            for (const ln of langNodes) {
              if (typeof ln.closest === 'function' && ln.closest('button, gem-icon-button')) continue;
              const cand = String(ln.textContent || '').trim();
              if (/^[a-z0-9_+-]{1,32}$/i.test(cand) && !/^(copy|copied|копировать|скопировано|code|код)$/i.test(cand)) {
                lang = cand;
                break;
              }
            }
          }
          let maxTicks = 0;
          const tickRe = /\`+/g;
          let tm;
          while ((tm = tickRe.exec(codeText)) !== null) {
            if (tm[0].length > maxTicks) maxTicks = tm[0].length;
          }
          const fence = '\`'.repeat(Math.max(3, maxTicks + 1));
          const token = '__AGAVA_CB_' + codeBlocks.length + '__';
          codeBlocks.push(fence + lang + '\\n' + codeText + '\\n' + fence);
          blk.parentNode.replaceChild(document.createTextNode('\\n' + token + '\\n'), blk);
        }
      }
      if (typeof clone.querySelectorAll === 'function') {
        clone.querySelectorAll(NOISE_SEL).forEach((n) => n.remove());
      }
      const raw = (clone.innerText || clone.textContent || "");
      const cleanedLines = raw.split(/\\r?\\n/).filter((ln) => {
        const tr = ln.trim();
        if (!tr) return true;
        if (/^(thumb_up|thumb_down|content_copy|more_horiz|share|volume_up|edit|good_response|bad_response)$/i.test(tr)) return false;
        if (/^(ответ gemini|gemini ответил|gemini response|gemini says)$/i.test(tr)) return false;
        return true;
      });
      let out = cleanedLines.join("\\n").replace(/\\n{3,}/g, "\\n\\n").trim();
      for (let ci = 0; ci < codeBlocks.length; ci += 1) {
        out = out.replace('__AGAVA_CB_' + ci + '__', () => codeBlocks[ci]);
      }
      return out.trim();
    }).filter(Boolean);
    return parts.join("\\n\\n").trim();
  };
  const isThinkingPlaceholder = (t) => {
    const s = (t || "").trim();
    if (!s) return false;
    return /^(thinking|generating|show thinking|thinking\.|думаю|размышляю|обдумываю|думаю…|думаю\\.|показать ход мыслей|генерация|đang tư duy|đang suy nghĩ|đang xử lý)([\\s.…]*)$/i.test(s) || /^[*•·.\\s…]+$/.test(s);
  };
  const STOPPED_TEXT_RE = /^(вы остановили генерацию ответа\.?|you stopped (the )?generation\.?)$/i;
  let respEls = Array.from(document.querySelectorAll('model-response, section[data-test-id="model-response"], [data-testid="model-response"], pending-response'));
  if (!respEls.length) respEls = Array.from(document.querySelectorAll('response-container'));
  if (!respEls.length) respEls = Array.from(document.querySelectorAll('.model-response-text, .markdown-main-panel'));
  // Deduplicate nested elements (e.g. response-container inside model-response or pending-response).
  respEls = respEls.filter((el, idx) => !respEls.some((other, j) => j !== idx && other !== el && other.contains && other.contains(el)));
  const lastRespEl = respEls.length ? respEls[respEls.length - 1] : null;
  const lastRawClean = lastRespEl ? extractCleanText(lastRespEl) : "";
  const lastText = (lastRawClean && !isThinkingPlaceholder(lastRawClean) && !STOPPED_TEXT_RE.test(lastRawClean.trim())) ? lastRawClean : "";
  const responseCount = lastText ? respEls.length : Math.max(0, respEls.length - 1);
  const lastMarkdown = lastRespEl && lastRespEl.querySelector ? lastRespEl.querySelector('message-content .markdown, .markdown-main-panel') : null;
  const ariaBusy = lastMarkdown ? lastMarkdown.getAttribute('aria-busy') === 'true' : false;
  const thinkingDots = Array.from(document.querySelectorAll('thinking-dots-animation, .thinking-dots-animation')).some(isVis);
  const pendingCount = document.querySelectorAll('pending-response').length;
  const thoughtScope = lastRespEl || document;
  const thoughtEls = Array.from(thoughtScope.querySelectorAll('model-thoughts, .model-thoughts, [data-test-id*="thought" i], [class*="thought-content" i], [class*="thoughts-panel" i], [class*="thought-process" i]'));
  const thoughtsLen = thoughtEls.reduce((sum, el) => sum + String((el && el.textContent) || '').trim().length, 0);
  const hasThoughtBtn = Array.from(thoughtScope.querySelectorAll('button')).some((b) =>
    isVis(b) && /show\\s+thinking|\\bthinking\\b|показать\\s+ход\\s+мыслей|ход\\s+мыслей|размышлени|думаю/i.test(String(b.innerText || b.textContent || '') + ' ' + String(b.getAttribute('aria-label') || ''))
  );
  const hasThoughtNode = thoughtEls.length > 0 || hasThoughtBtn;
  const thinkingActive = Boolean((stopBtn && (hasThoughtNode || thinkingDots || ariaBusy || thoughtsLen > 0 || pendingCount > 0)) || (hasThoughtNode && !lastText && (thinkingDots || ariaBusy)));
  const errorBanner = Array.from(document.querySelectorAll('[role="alert"], .error-message, snack-bar-container, simple-snack-bar, .mat-mdc-snack-bar-container'))
    .map((e) => (isVis(e) ? (e.innerText || "").trim() : ""))
    .find((t) => /something went wrong|unable to process|rate limit|too many requests|reached your limit|suspicious activity|unusual traffic|try again later|произошла ошибка|не удалось|слишком много запросов|достигнут лимит|подозрительн|подозрительный трафик|подозрительная активность|что-то пошло не так|необычн\\w* трафик|попробуйте позже|повторите попытку позже|captcha|verify you are human|капч|подтвердите,? что вы не робот/i.test(t)) ||
    (() => { const bodyTxt = String((document.body && document.body.innerText) || ''); const m = bodyTxt.match(/(unusual traffic[^\\n]{0,160}|try again later[^\\n]{0,120}|rate limit[^\\n]{0,120}|слишком много запросов[^\\n]{0,120}|необычн\\w* трафик[^\\n]{0,120})/i); return m ? m[0] : ''; })();
  const hasCaptchaFrame = Boolean(document.querySelector('iframe[src*="recaptcha"], iframe[src*="captcha" i], iframe[title*="captcha" i], [data-sitekey], .g-recaptcha'));
  const modeBtn = ${FIND_MODEL_BTN_JS};
  const modeLabel = modeBtn ? ((modeBtn.getAttribute('aria-label') || '') + ' ' + (modeBtn.innerText || '')).trim() : '';
  const detectedModel = /neon/i.test(modeLabel) ? 'neon' : (/helium/i.test(modeLabel) ? 'helium' : '');
  return {
    url,
    isGemini: /gemini\\.google\\.com/i.test(url),
    isLogin,
    hasCaptchaFrame,
    ready: Boolean(box) && !isLogin,
    pickerReady: Boolean(modeBtn) && !isLogin,
    inputLen: box ? (box.innerText || box.value || "").trim().length : 0,
    generating: Boolean(stopBtn) || (thinkingDots && !lastText) || (ariaBusy && !lastText),
    errorText: errorBanner,
    detectedModel,
    modeButtonText: modeBtn ? String(modeBtn.innerText || '').trim() : '',
    responseCount,
    lastText,
    hasPending: Boolean(lastRespEl) || Boolean(stopBtn),
    pendingCount,
    stopVisible: Boolean(stopBtn),
    thoughtsLen,
    thinkingActive,
    stoppedByUser: Boolean(lastRawClean && STOPPED_TEXT_RE.test(lastRawClean.trim())),
  };
})()`;

const GEMINI_FOCUS_EXPR = `(() => {
  const isVis = (el) => {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const sels = [
    '[contenteditable="true"][role="textbox"]',
    'rich-textarea .ql-editor[contenteditable="true"]',
    'div.ql-editor[contenteditable="true"]',
    'rich-textarea [contenteditable="true"]',
    'textarea[aria-label]'
  ];
  for (const sel of sels) {
    const el = document.querySelector(sel);
    if (el && isVis(el)) {
      el.focus();
      if (el.isContentEditable) {
        const range = document.createRange();
        range.selectNodeContents(el);
        const selObj = window.getSelection();
        selObj.removeAllRanges();
        selObj.addRange(range);
        document.execCommand("delete");
      } else if (typeof el.select === "function") {
        el.select();
      }
      return true;
    }
  }
  return false;
})()`;

const GEMINI_CLICK_SEND_EXPR = `(() => {
  const isVis = (el) => {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden";
  };
  const isEnabled = (el) => el && !el.disabled && el.getAttribute("aria-disabled") !== "true";
  const sels = [
    'button[data-test-id="send-button"]',
    'button[data-testid="send-button"]',
    'button.send-button',
    'gem-icon-button.send-button:not(.stop) button',
    '[data-test-id="send-button-container"] button:not([aria-label*="Остановить" i]):not([aria-label*="Stop" i])',
    'button[aria-label*="Send message" i]',
    'button[aria-label*="Send" i]',
    'button[aria-label*="Отправить" i]'
  ];
  const isStopBtn = (el) => {
    const al = String(el.getAttribute('aria-label') || '');
    if (/остановить|\\bstop\\b|dừng/i.test(al)) return true;
    if (el.closest && el.closest('gem-icon-button.stop, gem-icon-button.send-button.stop')) return true;
    if (el.querySelector && el.querySelector('mat-icon[fonticon="stop"], mat-icon[data-mat-icon-name="stop"]')) return true;
    return false;
  };
  for (const sel of sels) {
    const btn = Array.from(document.querySelectorAll(sel)).find((el) => isVis(el) && isEnabled(el) && !isStopBtn(el));
    if (btn) { btn.click(); return true; }
  }
  return false;
})()`;

const GEMINI_USAGE_EXPR = `(() => {
  const url = String(location.href || "");
  const isLogin = /accounts\\.google\\.com/i.test(url) ||
    Boolean(document.querySelector('a[href*="accounts.google.com/ServiceLogin"]')) ||
    Boolean(Array.from(document.querySelectorAll('a, button')).find((el) => /^(sign in|войти|đăng nhập)$/i.test((el.textContent || "").trim())));
  if (isLogin) return { ready: false, isLogin: true, plan: "", current: null, weekly: null, windows: [] };
  const text = String((document.body && document.body.innerText) || "");
  const lines = text.split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean);
  const findSection = (titleRe) => {
    const idx = lines.findIndex((l) => titleRe.test(l));
    if (idx < 0) return null;
    const winLines = lines.slice(idx, idx + 8);
    const nextSecRel = winLines.slice(1).findIndex((l) => /^(current usage|текущее использование|5[- ]?h(?:our)?\\s+limit|5[- ]?ч\\w*\\s+лимит|weekly limit|недельный лимит|mức sử dụng hiện tại|hạn mức hằng tuần|настройки использования|получите увеличенные|usage settings)/i.test(l));
    const slice = nextSecRel >= 0 ? winLines.slice(0, nextSecRel + 1) : winLines;
    const win = slice.join(" | ");
    const usedMatch = win.match(/(?:used|использовано|đã sử dụng)\\s*(\\d{1,3})\\s*%/i) || win.match(/(\\d{1,3})\\s*%\\s*(?:used|использовано|đã sử dụng)/i);
    const leftMatch = win.match(/(\\d{1,3})\\s*%\\s*(?:left|осталось|còn lại)/i) || win.match(/(?:left|осталось)\\s*(\\d{1,3})\\s*%/i);
    const resetMatch = win.match(/(лимит\\s+сбросится[^|]+|resets?[^|]+|сброс[^|]+|обновится[^|]+)/i);
    let usedPct = null;
    let leftPct = null;
    if (usedMatch) {
      usedPct = Math.max(0, Math.min(100, Number(usedMatch[1])));
      leftPct = Math.max(0, 100 - usedPct);
    } else if (leftMatch) {
      leftPct = Math.max(0, Math.min(100, Number(leftMatch[1])));
      usedPct = Math.max(0, 100 - leftPct);
    }
    return {
      found: usedPct !== null,
      usedPct,
      leftPct,
      resetText: resetMatch ? resetMatch[1].trim() : "",
    };
  };
  const current = findSection(/^(current usage|текущее использование|5[- ]?h(?:our)?\\s+limit|mức sử dụng hiện tại)/i);
  const weekly = findSection(/^(weekly limit|недельный лимит|hạn mức hằng tuần)/i);
  const windows = [];
  if (current && current.found) {
    windows.push({ id: "current", label: "Current usage", usedPct: current.usedPct, leftPct: current.leftPct, resetText: current.resetText });
  }
  if (weekly && weekly.found) {
    windows.push({ id: "weekly", label: "Weekly limit", usedPct: weekly.usedPct, leftPct: weekly.leftPct, resetText: weekly.resetText });
  }
  const planMatch = text.match(/\\b(ULTRA|PRO|PLUS)\\b/);
  return {
    ready: windows.length > 0,
    isLogin: false,
    plan: planMatch ? ("Google AI " + planMatch[1].charAt(0) + planMatch[1].slice(1).toLowerCase()) : "Google AI",
    current,
    weekly,
    windows,
  };
})()`;

function isGeminiChatUrl(raw) {
  try {
    const parsed = new URL(String(raw || ''));
    if (!/^gemini\.google\.com$/i.test(parsed.hostname)) return false;
    const p = parsed.pathname || '/';
    return p === '/' || /^\/app(?:\/|$)/i.test(p) || /^\/u\/\d+\/app(?:\/|$)/i.test(p);
  } catch {
    return false;
  }
}

function extractGeminiChatId(raw) {
  try {
    const parsed = new URL(String(raw || ''));
    if (!/^gemini\.google\.com$/i.test(parsed.hostname)) return '';
    const m = /^\/(?:u\/\d+\/)?app\/([^/?#]+)/i.exec(parsed.pathname || '');
    return m ? decodeURIComponent(m[1]) : '';
  } catch {
    return '';
  }
}

function isGeminiSpecificChatUrl(raw) {
  return Boolean(extractGeminiChatId(raw));
}

function isBareGeminiAppUrl(raw) {
  return isGeminiChatUrl(raw) && !extractGeminiChatId(raw) && /\/app\/?$/i.test((() => { try { return new URL(String(raw || '')).pathname; } catch { return ''; } })());
}

const SPA_NEW_CHAT_CLICK_EXPR = `/*agava:spa-new-chat*/(() => {
  const isVis = (el) => {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden";
  };
  const re = /^(новый чат|new chat|новая беседа|новый диалог|new conversation|new thread)$/i;
  const links = Array.from(document.querySelectorAll('a[href="/app"], a[href^="/app?"], a[href*="gemini.google.com/app"]')).filter(isVis);
  for (const a of links) {
    const txt = String(a.innerText || a.textContent || '').replace(/\\s+/g, ' ').trim();
    const al = String(a.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
    if (re.test(txt) || re.test(al) || a.getAttribute('href') === '/app') {
      a.click();
      return true;
    }
  }
  const btns = Array.from(document.querySelectorAll('button, [role="button"]')).filter(isVis);
  for (const b of btns) {
    const txt = String(b.innerText || b.textContent || '').replace(/\\s+/g, ' ').trim();
    const al = String(b.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
    if (re.test(txt) || re.test(al)) { b.click(); return true; }
  }
  return false;
})()`;

const CLICK_STOP_EXPR = `/*agava:click-stop*/(() => {
  const isVis = (el) => {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const sels = [
    'button[data-test-id="stop-button"]',
    'button[data-testid="stop-button"]',
    'button[aria-label*="Stop" i]',
    'button[aria-label*="Остановить" i]',
    'button[aria-label*="Dừng" i]',
    'gem-icon-button.stop button',
    'gem-icon-button.send-button.stop button',
    'button.stop-button'
  ];
  for (const s of sels) {
    const b = Array.from(document.querySelectorAll(s)).find(el => isVis(el) && !el.disabled);
    if (b) { b.click(); return true; }
  }
  const iconBtn = Array.from(document.querySelectorAll('[data-test-id="send-button-container"] button, gem-icon-button button')).find((b) =>
    isVis(b) && Boolean(b.querySelector('mat-icon[fonticon="stop"], mat-icon[data-mat-icon-name="stop"]'))
  );
  if (iconBtn) { iconBtn.click(); return true; }
  return false;
})()`;

const RU_MONTHS_MAP = Object.freeze({
  янв: 0, январ: 0,
  фев: 1, феврал: 1,
  мар: 2, март: 2,
  апр: 3, апрел: 3,
  май: 4, мая: 4, маю: 4, мае: 4,
  июн: 5, июнч: 5, июня: 5,
  июл: 6, июля: 6,
  авг: 7, август: 7,
  сен: 8, сент: 8, сентябр: 8,
  окт: 9, октябр: 9,
  ноя: 10, нояб: 10, ноябр: 10,
  дек: 11, декабр: 11,
});

const EN_MONTHS_MAP = Object.freeze({
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11,
});

function lookupUsageMonth(rawMonth) {
  const clean = String(rawMonth || '').toLowerCase().replace(/\.$/, '').trim();
  if (!clean) return -1;
  if (Object.prototype.hasOwnProperty.call(EN_MONTHS_MAP, clean)) return EN_MONTHS_MAP[clean];
  for (const [k, v] of Object.entries(RU_MONTHS_MAP)) {
    if (clean === k || clean.startsWith(k)) return v;
  }
  return -1;
}

function parseClockHHMM(hourRaw, minRaw, ampmRaw) {
  let h = Number(hourRaw);
  const m = Number(minRaw);
  if (!Number.isInteger(h) || !Number.isInteger(m) || m < 0 || m > 59) return null;
  const ap = String(ampmRaw || '').toLowerCase().replace(/\./g, '').trim();
  if (ap === 'pm' && h < 12) h += 12;
  else if (ap === 'am' && h === 12) h = 0;
  if (h < 0 || h > 23) return null;
  return { h, m, formatted: `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}` };
}

function parseUsageResetTime(rawText, referenceNowMs = Date.now()) {
  const text = String(rawText || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return { resetAt: null, fallbackHHMM: '' };
  const refMs = Number.isFinite(Number(referenceNowMs)) && Number(referenceNowMs) > 0 ? Number(referenceNowMs) : Date.now();
  const ref = new Date(refMs);

  // 1. Relative EN/RU: "Resets in 2h 24m", "Resets in 6d 2h", "через 2 ч 24 мин", "через 6 дн. 2 ч"
  const relDays = /(\d+)\s*(?:d(?:ays?)?|д(?:н(?:ей|я|\.)?|ней)?)(?=\s|$|[.,])/i.exec(text);
  const relHours = /(\d+)\s*(?:h(?:ours?|rs?)?|ч(?:ас(?:а|ов)?|\.)?)(?=\s|$|[.,])/i.exec(text);
  const relMins = /(\d+)\s*(?:m(?:in(?:utes?|s)?)?|мин(?:ут[ыа]?|\.)?)(?=\s|$|[.,])/i.exec(text);
  if ((/(?:\bin\b|через)/i.test(text)) && (relDays || relHours || relMins)) {
    const d = relDays ? Number(relDays[1]) : 0;
    const h = relHours ? Number(relHours[1]) : 0;
    const m = relMins ? Number(relMins[1]) : 0;
    const deltaMs = ((d * 24 + h) * 60 + m) * 60 * 1000;
    if (deltaMs > 0) return { resetAt: refMs + deltaMs, fallbackHHMM: '' };
  }

  // 2. RU date + time: "Лимит сбросится 29 дек. в 2:08", "29 декабря в 02:08", "3 янв. в 14:30"
  const ruDateMatch = /(\d{1,2})\s+([а-яё]+\.?)(?:\s+(\d{4}))?\s+(?:в\s+)?(\d{1,2}):(\d{2})(?:\s*(am|pm))?/i.exec(text);
  if (ruDateMatch) {
    const day = Number(ruDateMatch[1]);
    const month = lookupUsageMonth(ruDateMatch[2]);
    const clock = parseClockHHMM(ruDateMatch[4], ruDateMatch[5], ruDateMatch[6]);
    if (month >= 0 && day >= 1 && day <= 31 && clock) {
      let year = ruDateMatch[3] ? Number(ruDateMatch[3]) : ref.getFullYear();
      let dt = new Date(year, month, day, clock.h, clock.m, 0, 0);
      if (!ruDateMatch[3] && dt.getTime() < refMs - 12 * 3600 * 1000) {
        dt = new Date(year + 1, month, day, clock.h, clock.m, 0, 0);
      }
      return { resetAt: dt.getTime(), fallbackHHMM: clock.formatted };
    }
  }

  // 3. EN date + time: "Resets Dec 29, 2:08 AM", "Resets Jan 3 at 14:30", "Resets 29 Dec at 2:08 PM"
  const enMonthFirst = /([a-z]{3,9}\.?)\s+(\d{1,2})(?:,?\s+(\d{4}))?(?:,|\s+at)?\s+(\d{1,2}):(\d{2})\s*(am|pm)?/i.exec(text);
  if (enMonthFirst) {
    const month = lookupUsageMonth(enMonthFirst[1]);
    const day = Number(enMonthFirst[2]);
    const clock = parseClockHHMM(enMonthFirst[4], enMonthFirst[5], enMonthFirst[6]);
    if (month >= 0 && day >= 1 && day <= 31 && clock) {
      let year = enMonthFirst[3] ? Number(enMonthFirst[3]) : ref.getFullYear();
      let dt = new Date(year, month, day, clock.h, clock.m, 0, 0);
      if (!enMonthFirst[3] && dt.getTime() < refMs - 12 * 3600 * 1000) {
        dt = new Date(year + 1, month, day, clock.h, clock.m, 0, 0);
      }
      return { resetAt: dt.getTime(), fallbackHHMM: clock.formatted };
    }
  }
  const enDayFirst = /(\d{1,2})\s+([a-z]{3,9}\.?)(?:\s+(\d{4}))?(?:,|\s+at)?\s+(\d{1,2}):(\d{2})\s*(am|pm)?/i.exec(text);
  if (enDayFirst) {
    const day = Number(enDayFirst[1]);
    const month = lookupUsageMonth(enDayFirst[2]);
    const clock = parseClockHHMM(enDayFirst[4], enDayFirst[5], enDayFirst[6]);
    if (month >= 0 && day >= 1 && day <= 31 && clock) {
      let year = enDayFirst[3] ? Number(enDayFirst[3]) : ref.getFullYear();
      let dt = new Date(year, month, day, clock.h, clock.m, 0, 0);
      if (!enDayFirst[3] && dt.getTime() < refMs - 12 * 3600 * 1000) {
        dt = new Date(year + 1, month, day, clock.h, clock.m, 0, 0);
      }
      return { resetAt: dt.getTime(), fallbackHHMM: clock.formatted };
    }
  }

  // 4. Time-only RU/EN: "Лимит сбросится в 15:08", "Resets at 3:08 PM", "Resets at 15:08"
  const timeOnly = /(\d{1,2}):(\d{2})\s*(am|pm)?/i.exec(text);
  if (timeOnly) {
    const clock = parseClockHHMM(timeOnly[1], timeOnly[2], timeOnly[3]);
    if (clock) {
      const dt = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate(), clock.h, clock.m, 0, 0);
      if (dt.getTime() <= refMs) dt.setDate(dt.getDate() + 1);
      return { resetAt: dt.getTime(), fallbackHHMM: clock.formatted };
    }
  }

  return { resetAt: null, fallbackHHMM: '' };
}

function buildAttachmentComposerPrompt(fileName, fullText) {
  const baseNoExt = fileName.replace(/\.txt$/i, '');
  const markerIdx = fullText.lastIndexOf('\n\n');
  const tail = (markerIdx > 0 ? fullText.slice(markerIdx + 2) : fullText).replace(/\s+/g, ' ').trim().slice(0, 700);
  const toolLine = fullText.includes('[AGAVA TOOL PROTOCOL]')
    ? '[AGAVA TOOL PROTOCOL] To call a tool, output a fenced code block with language agava_tool_call containing strictly valid JSON for ONE call (```agava_tool_call\\n{"name":"TOOL","arguments":{...}}\\n```). Otherwise answer directly. Full tool schemas are in the attached .txt file. [/AGAVA TOOL PROTOCOL]\\n\\n'
    : '';
  return toolLine +
    `Прочитай целиком прикреплённый текстовый файл ${fileName} (в чипе он отображается как ${baseNoExt}): в нём полные инструкции, описание инструментов и контекст диалога. Следуй инструкциям из этого файла и выполни последний запрос пользователя из него.` +
    (tail ? `\n\nПоследний фрагмент запроса для ориентира:\n${tail}` : '');
}

class GeminiBrowser {
  constructor(profileDir, options = {}) {
    if (typeof options === 'number') options = { port: options };
    this.profileDir = profileDir;
    this.port = Number.isInteger(options.port) && options.port >= 1024 && options.port <= 65535
      ? options.port : DEFAULT_CDP_PORT;
    this.chromePath = typeof options.chromePath === 'string' ? options.chromePath.trim() : '';
    this.safeMode = options.safeMode !== false;
    this._safetyExplicit = options.safety !== undefined;
    this.safety = resolveSafetyProfile(options.safety, { safeMode: this.safeMode });
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.WebSocketImpl = options.WebSocketImpl || globalThis.WebSocket;
    this.spawnImpl = options.spawnImpl || spawn;
    this.fsImpl = options.fsImpl || fs;
    this.env = options.env || process.env;
    this.sleepImpl = typeof options.sleepImpl === 'function' ? options.sleepImpl : sleep;
    this.rng = typeof options.rng === 'function' ? options.rng : Math.random;
    this.nowImpl = typeof options.nowImpl === 'function' ? options.nowImpl : () => Date.now();
    this.win = options.winHelper || new WinWindowHelper();
    this.proc = null;
    this.hwnd = null;
    this.visible = false;
    this.busy = false;
    this._stopRequested = false;
    this._usageCache = null;
    this._usageCacheAt = 0;
    this._browserName = this.chromePath ? detectBrowserNameFromPath(this.chromePath) : '';
  }

  _randBetween(minMs, maxMs) {
    const raw = Number(this.rng());
    const r = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0.5;
    return Math.round(minMs + r * (maxMs - minMs));
  }

  _sleep(ms, signal = null) {
    return abortableSleep(ms, signal, this.sleepImpl);
  }

  _uiDelay(fastMs, signal = null) {
    return this._sleep(this.safeMode ? this._randBetween(150, 450) : fastMs, signal);
  }

  configure({ chromePath, port, safeMode, safety } = {}) {
    if (typeof chromePath === 'string') {
      this.chromePath = chromePath.trim();
      this._browserName = this.chromePath ? detectBrowserNameFromPath(this.chromePath) : '';
    }
    if (Number.isInteger(Number(port)) && Number(port) >= 1024 && Number(port) <= 65535) {
      this.port = Number(port);
    }
    if (safety !== undefined) {
      this._safetyExplicit = true;
      this.safety = resolveSafetyProfile(safety, { safeMode: safeMode !== undefined ? safeMode : this.safeMode });
      this.safeMode = this.safety.profile !== 'fast';
    } else if (typeof safeMode === 'boolean') {
      this.safeMode = safeMode;
      this.safety = resolveSafetyProfile(undefined, { safeMode });
    }
  }

  resolveBrowserBinary() {
    if (this.chromePath) {
      const check = validateBrowserExecutable(this.chromePath, { fsImpl: this.fsImpl });
      if (!check.ok) {
        const err = new Error(check.warning);
        err.code = check.nonChromium ? 'EGEMINIWEBNONCHROMIUM' : 'EGEMINIWEBNOBROWSER';
        throw err;
      }
      this._browserName = check.browserName;
      return check.path;
    }
    const found = scanChromiumBrowsers({ fsImpl: this.fsImpl, env: this.env });
    if (!found.length) {
      const err = new Error('No Chromium-based browser found (Chrome, Edge, Brave, Vivaldi, Opera, Yandex Browser, Chromium). Install one or select the .exe manually.');
      err.code = 'EGEMINIWEBNOBROWSER';
      throw err;
    }
    this._browserName = found[0].name;
    return found[0].path;
  }

  async cdpAlive() {
    try {
      const r = await this.fetchImpl(`http://127.0.0.1:${this.port}/json/version`, {
        signal: AbortSignal.timeout(1500),
      });
      return Boolean(r && r.ok);
    } catch {
      return false;
    }
  }

  async listPages() {
    const r = await this.fetchImpl(`http://127.0.0.1:${this.port}/json/list`, {
      signal: AbortSignal.timeout(2500),
    });
    if (!r.ok) throw new Error(`CDP HTTP ${r.status}`);
    const list = await r.json();
    return (Array.isArray(list) ? list : []).filter(t => t && t.type === 'page' && !String(t.url || '').startsWith('devtools://'));
  }

  async withSocket(wsUrl, fn, timeoutMs = 15000, onEvent = null) {
    const WS = this.WebSocketImpl;
    if (typeof WS !== 'function') throw new Error('WebSocket implementation is unavailable.');
    const ws = new WS(wsUrl);
    let nextId = 0;
    const pending = new Map();

    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('CDP WebSocket connect timeout.')), 5000);
      if (t.unref) t.unref();
      ws.addEventListener('open', () => { clearTimeout(t); resolve(); }, { once: true });
      ws.addEventListener('error', e => { clearTimeout(t); reject(new Error(e?.message || 'CDP WebSocket error.')); }, { once: true });
    });

    ws.addEventListener('message', ev => {
      let msg;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
      if (msg.method) {
        if (typeof onEvent === 'function') {
          try { onEvent(msg.method, msg.params || {}); } catch { /* ignore */ }
        }
        return;
      }
      if (!msg.id || !pending.has(msg.id)) return;
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error.'));
      else entry.resolve(msg.result || {});
    });

    ws.addEventListener('close', () => {
      for (const [, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error('CDP socket closed.'));
      }
      pending.clear();
    });

    const send = (method, params = {}, sessionId = undefined) => new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      if (timer.unref) timer.unref();
      pending.set(id, { resolve, reject, timer });
      try {
        const frame = sessionId ? { id, sessionId, method, params } : { id, method, params };
        ws.send(JSON.stringify(frame));
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });

    try {
      return await fn(send, ws);
    } finally {
      try { ws.close(); } catch { /* ignore */ }
    }
  }

  async evalOnPage(page, expression) {
    return this.withSocket(page.webSocketDebuggerUrl, async send => {
      const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.text || 'Runtime.evaluate failed.');
      return res.result ? res.result.value : undefined;
    });
  }

  async browserCall(method, params = {}) {
    const ver = await this.fetchImpl(`http://127.0.0.1:${this.port}/json/version`, { signal: AbortSignal.timeout(2500) }).then(r => r.json());
    if (!ver || !ver.webSocketDebuggerUrl) throw new Error('Browser CDP WebSocket unavailable.');
    return this.withSocket(ver.webSocketDebuggerUrl, send => send(method, params), 8000);
  }

  async resolveHwnd() {
    if (process.platform !== 'win32') return null;
    if (this.hwnd) {
      const check = await this.win.send('STATE', this.hwnd).catch(() => 'ERR');
      if (String(check).startsWith('OK ')) return this.hwnd;
      this.hwnd = null;
    }
    const res = await this.win.send('FIND', this.profileDir);
    if (!String(res).startsWith('OK ')) throw new Error(String(res).replace(/^ERR\s*/, '') || 'Browser window not found.');
    this.hwnd = String(res).slice(3).trim();
    return this.hwnd;
  }

  async setWindowVisible(visible, bounds = null) {
    this.visible = Boolean(visible);
    if (!(await this.cdpAlive())) return;
    const x = Number.isFinite(bounds?.x) ? Math.round(bounds.x) : 140;
    const y = Number.isFinite(bounds?.y) ? Math.round(bounds.y) : 70;
    const w = Number.isFinite(bounds?.w) ? Math.max(360, Math.round(bounds.w)) : 1280;
    const h = Number.isFinite(bounds?.h) ? Math.max(420, Math.round(bounds.h)) : 800;
    if (process.platform === 'win32') {
      const hwnd = await this.resolveHwnd();
      const cmd = visible ? await this.win.send('SHOW', hwnd, x, y, w, h) : await this.win.send('HIDE', hwnd);
      if (!String(cmd).startsWith('OK')) throw new Error(String(cmd));
      return;
    }
    const pages = await this.listPages();
    const target = pages[0];
    if (!target) return;
    const win = await this.browserCall('Browser.getWindowForTarget', { targetId: target.id });
    if (win && win.windowId !== undefined) {
      await this.browserCall('Browser.setWindowBounds', {
        windowId: win.windowId,
        bounds: visible
          ? { windowState: 'normal', left: x, top: y, width: w, height: h }
          : { windowState: 'normal', left: -30000, top: -30000, width: 1080, height: 820 },
      });
    }
  }

  async hideWindowWithRetry({ maxWaitMs = 4500, intervalMs = 300, shouldAbort = null } = {}) {
    const deadline = this.nowImpl() + Math.max(0, Number(maxWaitMs) || 0);
    const step = Math.max(50, Number(intervalMs) || 300);
    for (;;) {
      if (typeof shouldAbort === 'function' && shouldAbort()) return false;
      try {
        await this.setWindowVisible(false);
        return true;
      } catch {
        if (this.nowImpl() >= deadline) return false;
        await this._sleep(step);
      }
    }
  }

  async launch({ visible = false, bounds = null, shouldCancelHide = null } = {}) {
    let alive = await this.cdpAlive();
    if (alive) {
      const pages = await this.listPages().catch(() => []);
      if (!pages.length) {
        await this.close().catch(() => {});
        alive = false;
      }
    }
    if (alive) {
      if (visible) {
        await this.setWindowVisible(true, bounds).catch(() => {});
      } else {
        await this.hideWindowWithRetry({ shouldAbort: shouldCancelHide }).catch(() => {});
      }
      return this.status();
    }

    const bin = this.resolveBrowserBinary();
    this.fsImpl.mkdirSync(this.profileDir, { recursive: true, mode: 0o700 });
    this.visible = Boolean(visible);
    this.hwnd = null;

    const args = [
      `--user-data-dir=${this.profileDir}`,
      `--remote-debugging-port=${this.port}`,
      '--remote-debugging-address=127.0.0.1',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-component-update',
      '--disable-domain-reliability',
      '--disable-sync',
      '--metrics-recording-only',
      visible ? '--window-position=140,70' : '--window-position=-30000,-30000',
      '--window-size=1280,800',
      '--new-window',
      GEMINI_URL,
    ];

    const child = this.spawnImpl(bin, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: !visible,
    });
    if (child && typeof child.unref === 'function') child.unref();
    this.proc = child;

    for (let i = 0; i < 40; i += 1) {
      await this._sleep(300);
      if (await this.cdpAlive()) break;
    }
    if (!(await this.cdpAlive())) {
      throw new Error(`Failed to start Chromium browser with CDP on 127.0.0.1:${this.port}.`);
    }
    if (visible) {
      try {
        await this.setWindowVisible(true, bounds);
      } catch {
        await this._sleep(700);
        await this.setWindowVisible(true, bounds).catch(() => {});
      }
    } else {
      await this.hideWindowWithRetry({ shouldAbort: shouldCancelHide }).catch(() => {});
    }
    return this.status();
  }

  async ensureGeminiPage() {
    if (!(await this.cdpAlive())) await this.launch({ visible: false });
    let pages = await this.listPages();
    let page = pages.find(p => /gemini\.google\.com|accounts\.google\.com/i.test(p.url || ''));
    if (!page) {
      await this.browserCall('Target.createTarget', { url: GEMINI_URL }).catch(() => {});
      await this._sleep(900);
      pages = await this.listPages();
      page = pages.find(p => /gemini\.google\.com|accounts\.google\.com/i.test(p.url || '')) || pages[0];
    }
    if (page?.id) await this.browserCall('Target.activateTarget', { targetId: page.id }).catch(() => {});
    return page;
  }

  async status() {
    const alive = await this.cdpAlive();
    if (!alive) {
      this.hwnd = null;
      this.visible = false;
      return {
        running: false,
        visible: false,
        port: this.port,
        browserName: this._browserName || '',
        ready: false,
        isLogin: false,
        generating: false,
        state: 'stopped',
        url: '',
        busy: this.busy,
      };
    }
    if (process.platform === 'win32') {
      try {
        const h = await this.resolveHwnd();
        const st = await this.win.send('STATE', h);
        if (String(st).startsWith('OK ')) {
          const parts = String(st).split(' ');
          this.visible = parts[1] === '1' && Number(parts[2]) > -20000;
        }
      } catch { /* ignore */ }
    }
    try {
      const pages = await this.listPages();
      const page = pages.find(p => /gemini\.google\.com|accounts\.google\.com/i.test(p.url || '')) || pages[0];
      if (!page) {
        return {
          running: true, visible: this.visible, port: this.port, browserName: this._browserName || '',
          ready: false, isLogin: false, generating: false, state: this.visible ? 'running' : 'hidden', url: '', busy: this.busy,
        };
      }
      const info = await this.evalOnPage(page, GEMINI_INSPECT_EXPR);
      const isLogin = Boolean(info?.isLogin);
      const ready = Boolean(info?.ready);
      const state = isLogin ? 'login_required' : (ready ? 'ready' : (this.visible ? 'running' : 'hidden'));
      return {
        running: true,
        visible: this.visible,
        port: this.port,
        browserName: this._browserName || '',
        ready,
        isLogin,
        generating: Boolean(info?.generating),
        detectedModel: info?.detectedModel || '',
        state,
        url: info?.url || page.url || '',
        responseCount: info?.responseCount || 0,
        busy: this.busy,
        ...(this._usageCache ? { usage: this._usageCache } : {}),
      };
    } catch (err) {
      return {
        running: true, visible: this.visible, port: this.port, browserName: this._browserName || '',
        ready: false, isLogin: false, generating: false, state: 'error', url: '', busy: this.busy,
        error: err?.message || String(err),
      };
    }
  }

  async _waitPageReady(page, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    let info = null;
    while (Date.now() < deadline) {
      info = await this.evalOnPage(page, GEMINI_INSPECT_EXPR).catch(() => null);
      if (info && (info.isLogin || (info.ready && info.pickerReady !== false))) return info;
      await this._sleep(250);
    }
    return info;
  }

  async newChat() {
    const t0 = Date.now();
    const page = await this.ensureGeminiPage();
    const readHref = async (send) => {
      const r = await send('Runtime.evaluate', { expression: 'location.href', returnByValue: true }).catch(() => null);
      return (typeof r?.result?.value === 'string' && r.result.value) || '';
    };
    let usedSpa = false;
    let currentHref = page.url || '';
    await this.withSocket(page.webSocketDebuggerUrl, async send => {
      currentHref = (await readHref(send)) || currentHref;
      if (isBareGeminiAppUrl(currentHref)) {
        // Already on a clean new-chat route: never reload, just clear leftover composer text if any.
        await send('Runtime.evaluate', { expression: GEMINI_FOCUS_EXPR, returnByValue: true }).catch(() => {});
        return;
      }
      const clicked = await send('Runtime.evaluate', { expression: SPA_NEW_CHAT_CLICK_EXPR, returnByValue: true }).then(r => Boolean(r?.result?.value)).catch(() => false);
      if (clicked) {
        for (let i = 0; i < 14; i += 1) {
          await this._sleep(250);
          const h = await readHref(send);
          if (h && isBareGeminiAppUrl(h)) { currentHref = h; usedSpa = true; return; }
        }
      }
      await send('Page.navigate', { url: GEMINI_URL });
    }, 15000);
    try {
      const list = await this.fetchImpl(`http://127.0.0.1:${this.port}/json/list`, { signal: AbortSignal.timeout(2000) }).then(r => r.json());
      const fresh = (Array.isArray(list) ? list : []).find(t => t.id === page.id) || (Array.isArray(list) ? list : []).find(t => t.url?.includes('gemini.google.com'));
      if (fresh) { page.url = fresh.url; page.webSocketDebuggerUrl = fresh.webSocketDebuggerUrl || page.webSocketDebuggerUrl; }
    } catch { /* ignore */ }
    const info = await this._waitPageReady(page, 8000);
    const url = info?.url || currentHref || GEMINI_URL;
    gwebLog('info', 'gweb_navigate', { stage: 'newChat', spa: usedSpa, url, ready: Boolean(info?.ready), durationMs: Date.now() - t0 });
    return {
      running: true,
      visible: this.visible,
      port: this.port,
      ready: Boolean(info?.ready),
      isLogin: Boolean(info?.isLogin),
      state: info?.isLogin ? 'login_required' : (info?.ready ? 'ready' : 'running'),
      url,
      busy: this.busy,
    };
  }

  async navigateToChat(url) {
    if (!isGeminiSpecificChatUrl(url)) throw new Error('Invalid Gemini Web chat URL (expected /app/<chatId>).');
    const t0 = Date.now();
    const page = await this.ensureGeminiPage();
    const targetChatId = extractGeminiChatId(url);
    const normUrl = s => String(s || '').replace(/#.*$/, '').replace(/\/+$/, '');
    let alreadyThere = false;
    let currentUrl = page.url || '';
    await this.withSocket(page.webSocketDebuggerUrl, async send => {
      const r = await send('Runtime.evaluate', { expression: 'location.href', returnByValue: true }).catch(() => null);
      currentUrl = (typeof r?.result?.value === 'string' && r.result.value) || currentUrl;
      if ((extractGeminiChatId(currentUrl) && extractGeminiChatId(currentUrl) === targetChatId) || normUrl(currentUrl) === normUrl(url)) {
        alreadyThere = true;
        return;
      }
      await send('Page.navigate', { url });
    }, 15000);
    const info = await this._waitPageReady(page, 8000);
    gwebLog('info', 'gweb_navigate', { stage: 'navigateToChat', url, alreadyThere, ready: Boolean(info?.ready), durationMs: Date.now() - t0 });
    return {
      running: true,
      visible: this.visible,
      port: this.port,
      ready: Boolean(info?.ready),
      isLogin: Boolean(info?.isLogin),
      state: info?.isLogin ? 'login_required' : (info?.ready ? 'ready' : 'running'),
      url: info?.url || url,
      busy: this.busy,
    };
  }

  async _menuSocketContext(send) {
    await send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    const evl = async expression => {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r && r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'Runtime.evaluate failed.');
      return r && r.result ? r.result.value : undefined;
    };
    const clickAt = async (x, y) => {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    };
    const pressEsc = async () => {
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    };
    const menuOpen = async () => Boolean(await evl(VISIBLE_MENU_OPEN_EXPR).catch(() => false));
    const closeMenus = async () => {
      for (let k = 0; k < 5; k += 1) {
        const open = await menuOpen();
        if (!open) break;
        await pressEsc();
        await this._sleep(110);
      }
    };
    const openModelMenu = async () => {
      let misses = 0;
      for (let ci = 0; ci < 12; ci += 1) {
        await closeMenus();
        const pt = await evl(`(() => { const b = (${FIND_MODEL_CANDIDATES_JS})[${ci}]; if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
        if (!pt) {
          misses += 1;
          if (ci > 0 && misses >= 3) break;
          continue;
        }
        await clickAt(pt.x, pt.y);
        for (let i = 0; i < 10; i += 1) {
          await this._sleep(90);
          if (await evl(MODEL_MENU_VALID_EXPR).catch(() => false)) return true;
          if (await menuOpen()) break;
        }
        for (let i = 0; i < 8; i += 1) {
          if (await evl(MODEL_MENU_VALID_EXPR).catch(() => false)) return true;
          await this._sleep(80);
        }
        await pressEsc();
        await this._sleep(120);
      }
      await closeMenus();
      return false;
    };
    const readMenuItems = async () => evl(READ_MODEL_ITEMS_EXPR);
    const findModelItemPoint = async (query) => evl(`/*agava:find-model-item*/(() => {
      const isVis = ${inPageIsVisSource()};
      const q = ${JSON.stringify(query || {})};
      const allMenus = Array.from(document.querySelectorAll('gem-menu[role="menu"], [data-test-id="bard-mode-desktop-gem-menu"] [role="menu"], [role="menu"], [role="listbox"]')).filter(isVis);
      const rootMenu = allMenus.find((m) => m.getAttribute('data-test-id') === 'gem-mode-menu')
        || allMenus.find((m) => m.querySelector('[value="thinking_level"], [data-mode-id]'))
        || allMenus[0];
      if (!rootMenu) return null;
      const closestMenu = (el) => (typeof el.closest === 'function' ? el.closest('gem-menu[role="menu"], [role="menu"], [role="listbox"]') : rootMenu);
      const items = Array.from(rootMenu.querySelectorAll(${JSON.stringify(MODEL_ITEM_SELECTOR)})).filter((el) => isVis(el) && closestMenu(el) === rootMenu && el.getAttribute('aria-haspopup') !== 'true' && el.getAttribute('value') !== 'thinking_level');
      const norm = (s) => String(s || '').toLowerCase().replace(/\\s+/g, ' ').trim();
      const itemInfo = (el) => {
        const l = norm(el.querySelector('.label') ? el.querySelector('.label').textContent : '');
        const s = norm(el.querySelector('.sublabel') ? el.querySelector('.sublabel').textContent : '');
        const mid = el.getAttribute('data-mode-id') || '';
        return { l, s, mid, full: norm(el.innerText || el.textContent || '') };
      };
      const infos = items.map((el) => ({ el, info: itemInfo(el) }));
      const wantModes = (q.modeIds || []).map((x) => String(x || '').toLowerCase()).filter(Boolean);
      const cands = (q.candidates || []).map((x) => String(x || '').toLowerCase().replace(/\\s+/g, ' ').trim()).filter(Boolean);
      let hit = null;
      if (wantModes.length) hit = infos.find((x) => wantModes.includes(x.info.mid.toLowerCase()));
      if (!hit) hit = infos.find((x) => cands.some((c) => x.info.s === c || x.info.l === c));
      if (!hit) hit = infos.find((x) => cands.some((c) => c.length >= 3 && (x.info.full.includes(c) || x.info.s.includes(c))));
      if (!hit) return null;
      const el = hit.el;
      const isUpsell = /upsell/i.test(hit.info.mid) || Boolean(el.querySelector('mat-icon[fonticon*="lock" i], mat-icon[data-mat-icon-name*="lock" i]'));
      const already = el.getAttribute('aria-checked') === 'true' || (el.classList && el.classList.contains('selected'));
      const r = el.getBoundingClientRect();
      return { already, locked: el.getAttribute('aria-disabled') === 'true' || isUpsell, x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    const findEffortTriggerPoint = async () => evl(`/*agava:find-effort-trigger*/(() => {
      const isVis = ${inPageIsVisSource()};
      const re = new RegExp(${JSON.stringify(EFFORT_TRIGGER_RE_SOURCE)}, 'i');
      const allMenus = Array.from(document.querySelectorAll('gem-menu[role="menu"], [data-test-id="bard-mode-desktop-gem-menu"] [role="menu"], [role="menu"]')).filter(isVis);
      const rootMenu = allMenus.find((m) => m.getAttribute('data-test-id') === 'gem-mode-menu') || allMenus.find((m) => m.querySelector('gem-menu-item[value="thinking_level"]'));
      const scope = rootMenu || document;
      const els = Array.from(scope.querySelectorAll('gem-menu-item[value="thinking_level"], [role="menuitem"][aria-haspopup="true"], gem-menu-item[role="menuitem"], [role="menuitem"]')).filter(isVis);
      const el = els.find((e) => e.getAttribute('value') === 'thinking_level') || els.find((e) => re.test(String(e.innerText || e.textContent || '').replace(/\\s+/g, ' ')));
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, controlsId: el.getAttribute('aria-controls') || '' };
    })()`);
    const readSubmenuEffortsRaw = async (controlsId) => evl(`/*agava:read-sub-efforts*/(() => {
      const isVis = ${inPageIsVisSource()};
      const controlsId = ${JSON.stringify(controlsId || '')};
      let sub = controlsId ? document.getElementById(controlsId) : null;
      if (!sub || !isVis(sub)) {
        const allMenus = Array.from(document.querySelectorAll('gem-menu[role="menu"], [role="menu"], [role="listbox"], .mat-mdc-menu-panel')).filter(isVis);
        sub = allMenus.filter((m) => m.getAttribute('data-test-id') !== 'gem-mode-menu' && !m.querySelector('[value="thinking_level"]')).pop() || null;
      }
      if (!sub) return [];
      const subMenu = sub.getAttribute('role') === 'menu' || sub.tagName === 'GEM-MENU' ? sub : (sub.querySelector('[role="menu"], gem-menu[role="menu"]') || sub);
      return Array.from(subMenu.querySelectorAll('gem-menu-item, [role="menuitemradio"], [role="menuitem"], [role="option"], mat-option, button')).filter(isVis)
        .filter((el) => el.getAttribute('aria-disabled') !== 'true' && !el.disabled && el.getAttribute('aria-haspopup') !== 'true')
        .map((el) => { const l = el.querySelector('.label'); return String(l ? l.textContent : (el.innerText || el.textContent || '')).split(/\\r?\\n/)[0].trim(); })
        .filter(Boolean);
    })()`);
    const readEffortsForCurrent = async () => {
      if (!(await menuOpen())) {
        if (!(await openModelMenu())) return [];
      }
      const effortTrigger = await findEffortTriggerPoint();
      if (!effortTrigger) return [];
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: effortTrigger.x, y: effortTrigger.y });
      await this._uiDelay(180);
      await clickAt(effortTrigger.x, effortTrigger.y);
      await this._uiDelay(200);
      let rawEfforts = [];
      for (let i = 0; i < 8; i += 1) {
        rawEfforts = await readSubmenuEffortsRaw(effortTrigger.controlsId);
        if (Array.isArray(rawEfforts) && rawEfforts.length) break;
        await this._sleep(80);
      }
      await closeMenus();
      const normSet = new Set();
      for (const raw of Array.isArray(rawEfforts) ? rawEfforts : []) {
        const norm = normalizeWebEffort(raw);
        if (norm) normSet.add(norm);
      }
      return WEB_EFFORT_ORDER.filter(e => normSet.has(e));
    };
    return { evl, clickAt, pressEsc, menuOpen, closeMenus, openModelMenu, readMenuItems, findModelItemPoint, findEffortTriggerPoint, readEffortsForCurrent };
  }

  async discoverModels() {
    const page = await this.ensureGeminiPage();
    const before = await this.evalOnPage(page, GEMINI_INSPECT_EXPR).catch(() => null);
    if (before?.isLogin) {
      await this.setWindowVisible(true).catch(() => {});
      const err = new Error('Google Web login required before syncing models.');
      err.code = 'EGEMINIWEBLOGIN';
      throw err;
    }

    return this.withSocket(page.webSocketDebuggerUrl, async send => {
      const ctx = await this._menuSocketContext(send);
      const { clickAt, closeMenus, openModelMenu, readMenuItems, findModelItemPoint, readEffortsForCurrent } = ctx;
      if (!(await openModelMenu())) {
        await closeMenus().catch(() => {});
        return { ok: false, syncedAt: Date.now(), models: [], error: 'Не удалось открыть меню выбора моделей на gemini.google.com.' };
      }
      const scanned = await readMenuItems();
      const rawItems = (Array.isArray(scanned?.items) ? scanned.items : []).filter(it => it && it.label && !isNonModelMenuItem(it.label));
      if (scanned?.notModelMenu || rawItems.length === 0) {
        await closeMenus().catch(() => {});
        return { ok: false, syncedAt: Date.now(), models: [], error: 'В меню выбора моделей Gemini Web не найдено моделей (пустое или неподходящее меню).' };
      }
      const prevSelectedItem = rawItems.find(it => it.selected && !it.locked) || null;
      const prevSelected = prevSelectedItem ? prevSelectedItem.webName : '';
      const seenIds = new Set();
      const models = [];

      for (const item of rawItems) {
        let baseId = slugifyWebModelId(item.webName);
        let id = baseId;
        let idx = 2;
        while (seenIds.has(id)) { id = `${baseId}-${idx++}`; }
        seenIds.add(id);

        if (item.locked) {
          models.push({
            id,
            webName: item.webName,
            label: item.label,
            locked: true,
            lockReason: item.lockReason || 'locked',
            efforts: [],
            enabled: false,
          });
          continue;
        }

        if (!item.selected) {
          }
        // Ensure fresh root model menu and select model if it is not already active.
        if (!(await openModelMenu())) {
          models.push({ id, webName: item.webName, label: item.label, locked: false, lockReason: '', efforts: [], enabled: true });
          continue;
        }
        const candidates = [item.webName, item.label, item.subLabel].filter(Boolean).map(s => String(s).toLowerCase());
        const pt = await findModelItemPoint({ modeIds: item.modeId ? [item.modeId] : [], candidates });
        if (pt && !pt.locked && !pt.already) {
          await clickAt(pt.x, pt.y);
          await this._uiDelay(260);
        }

        const efforts = await readEffortsForCurrent();
        models.push({
          id,
          webName: item.webName,
          label: item.label,
          locked: false,
          lockReason: '',
          efforts,
          enabled: true,
        });
      }

      // Restore previously active model cleanly if changed.
      if (prevSelectedItem) {
        if (await openModelMenu()) {
          const restoreCands = [prevSelectedItem.webName, prevSelectedItem.label, prevSelectedItem.subLabel, prevSelected].filter(Boolean).map(s => String(s).toLowerCase());
          const restorePt = await findModelItemPoint({ modeIds: prevSelectedItem.modeId ? [prevSelectedItem.modeId] : [], candidates: restoreCands });
          if (restorePt && !restorePt.already && !restorePt.locked) {
            await clickAt(restorePt.x, restorePt.y);
            await this._uiDelay(200);
          }
        }
      }

      await closeMenus();
      if (models.length === 0) {
        return { ok: false, syncedAt: Date.now(), models: [], error: 'Не удалось открыть меню выбора моделей на gemini.google.com.' };
      }
      return { ok: true, syncedAt: Date.now(), models };
    }, 90000);
  }

  async selectModel(modelOrSpec = 'helium', effort = '', opts = {}) {
    const t0 = Date.now();
    const spec = (modelOrSpec && typeof modelOrSpec === 'object')
      ? modelOrSpec
      : { id: String(modelOrSpec || ''), webName: opts.webName || String(modelOrSpec || ''), label: opts.label || String(modelOrSpec || ''), efforts: opts.efforts };
    const rawTarget = String(spec.webName || spec.label || spec.id || '').replace(/\s*\(\s*web\s*\)\s*$/i, '').trim();
    const targetToken = rawTarget.replace(/^gemini-web-/i, '').replace(/-/g, ' ').trim();
    const knownEfforts = Array.isArray(spec.efforts) ? spec.efforts : null;
    const wantEffort = normalizeWebEffort(effort);
    const shouldPickEffort = Boolean(wantEffort) && (!knownEfforts || knownEfforts.length > 0);
    const page = await this.ensureGeminiPage();

    const labelMatchesTarget = (btnText) => {
      const txt = String(btnText || '').toLowerCase().replace(/\s+/g, ' ').trim();
      if (!txt) return false;
      const needles = [...new Set([rawTarget.toLowerCase(), targetToken.toLowerCase(), spec.label ? String(spec.label).toLowerCase() : ''].filter(n => n && n.length >= 2 && !/^(gemini web|web)$/.test(n)))];
      return needles.some(n => txt === n || txt.startsWith(n + ' ') || txt.includes(n));
    };

    const res = await this.withSocket(page.webSocketDebuggerUrl, async send => {
      const ctx = await this._menuSocketContext(send);
      const { clickAt, closeMenus, openModelMenu, findModelItemPoint } = ctx;

      const readBtn = async () => {
        const v = await ctx.evl(`/*agava:mode-btn-text*/String((document.querySelector('button[data-test-id="bard-mode-menu-button"]') || {}).innerText || "")`).catch(() => '');
        return typeof v === 'string' ? v.trim() : '';
      };

      const runOnce = async (attempt) => {
        await closeMenus();
        if (!(await openModelMenu())) {
          return { ok: false, modelPicked: false, effortPicked: false, actualModelText: await readBtn(), error: 'Model picker button not found or menu did not open on Gemini Web.' };
        }

        const candidates = [...new Set([
          rawTarget.toLowerCase(),
          targetToken.toLowerCase(),
          spec.label ? String(spec.label).toLowerCase() : '',
          spec.webName ? String(spec.webName).toLowerCase() : '',
        ].filter(Boolean))];
        const modelMatch = await findModelItemPoint({ candidates });

        let modelPicked = false;
        if (modelMatch) {
          if (!modelMatch.locked && !modelMatch.already) {
            await clickAt(modelMatch.x, modelMatch.y);
            await this._uiDelay(360);
          } else {
            modelPicked = true;
          }
          modelPicked = !modelMatch.locked;
        }

        let effortPicked = false;
        if (shouldPickEffort) {
          if (!(await ctx.menuOpen())) {
            // If model click closed the menu, reopen it to set effort.
            await openModelMenu();
          }
          const effortTrigger = (await ctx.menuOpen()) ? await ctx.findEffortTriggerPoint() : null;
          if (effortTrigger) {
            await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: effortTrigger.x, y: effortTrigger.y });
            await this._uiDelay(240);
            await clickAt(effortTrigger.x, effortTrigger.y);
            await this._uiDelay(260);
            const effReStr = wantEffort === 'extra_high'
              ? 'extra[\\s_-]*high|\\bxhigh\\b|очень\\s*высок|сверхвысок|cực\\s*cao'
              : wantEffort === 'max'
                ? '\\bmax\\b|максимальн|tối\\s*đa'
                : wantEffort === 'low'
                  ? '\\blow\\b|низк|thấp'
                  : wantEffort === 'high'
                    ? '^(?!.*(?:extra|очень|сверх|max|макс)).*(?:\\bhigh\\b|высок|\\bcao\\b)'
                    : '\\bmedium\\b|средн|trung\\s*bình';
          const effTarget = await ctx.evl(`/*agava:find-eff-option*/(() => {
              const isVis = ${inPageIsVisSource()};
              const re = new RegExp(${JSON.stringify(effReStr)}, "i");
              const controlsId = ${JSON.stringify(effortTrigger.controlsId || '')};
              let sub = controlsId ? document.getElementById(controlsId) : null;
              if (!sub || !isVis(sub)) {
                const menus = Array.from(document.querySelectorAll('gem-menu[role="menu"], [role="menu"], [role="listbox"], .mat-mdc-menu-panel')).filter(isVis);
                sub = menus.filter((m) => m.getAttribute('data-test-id') !== 'gem-mode-menu' && !m.querySelector('[value="thinking_level"]')).pop() || null;
              }
              if (!sub) return null;
              const items = Array.from(sub.querySelectorAll('gem-menu-item, [role="menuitemradio"], [role="option"], mat-option')).filter(isVis);
              const target = items.find((el) => { const l = el.querySelector('.label'); return re.test(String(l ? l.textContent : (el.innerText || el.textContent || '')).trim()); });
              if (!target) return null;
              const r = target.getBoundingClientRect();
              return { already: target.getAttribute("aria-checked") === "true" || (target.classList && target.classList.contains('selected')), x: r.left + r.width / 2, y: r.top + r.height / 2 };
            })()`);
            if (effTarget) {
              if (!effTarget.already) {
                await clickAt(effTarget.x, effTarget.y);
                await this._uiDelay(280);
              }
              effortPicked = true;
            }
          }
        }

        await closeMenus();
        await this._uiDelay(260);
        const actualModelText = await readBtn();
        // If button label is unavailable (mock/legacy DOM), fall back to picker flags; otherwise require label confirmation.
        const labelConfirmed = actualModelText ? labelMatchesTarget(actualModelText) : (modelPicked || (!rawTarget && effortPicked));
        if (!effortPicked && shouldPickEffort && actualModelText) {
          const subLine = String(actualModelText).split(/\r?\n/).slice(1).join(' ').trim();
          if (subLine && normalizeWebEffort(subLine) === wantEffort) effortPicked = true;
        }
        return {
          ok: Boolean(labelConfirmed && (!shouldPickEffort || effortPicked)),
          verified: labelConfirmed,
          model: rawTarget,
          effort: shouldPickEffort ? wantEffort : '',
          modelPicked,
          effortPicked,
          actualModelText,
        };
      };

      let out = await runOnce(0);
      if (!out.ok) {
        await this._uiDelay(300);
        out = await runOnce(1);
        out.retried = true;
      }
      return out;
    }, 45000);

    gwebLog(res.ok ? 'info' : 'warn', 'gweb_select_model', {
      target: rawTarget, effort: wantEffort, verified: Boolean(res.verified), buttonText: res.actualModelText || '', durationMs: Date.now() - t0,
    });
    return res;
  }

  async getUsage({ force = false, manual = false } = {}) {
    const now = this.nowImpl();
    const ttlMs = (this._safetyExplicit && this.safety && Number(this.safety.usageCacheMs) > 0) ? Number(this.safety.usageCacheMs) : (this.safeMode ? SAFE_MODE_USAGE_CACHE_MS : FAST_MODE_USAGE_CACHE_MS);
    if (!force && this._usageCache && now - this._usageCacheAt < ttlMs) {
      return { ...this._usageCache, cached: true };
    }
    if (this.safeMode && !manual && !force) {
      return this._usageCache
        ? { ...this._usageCache, cached: true, stale: true }
        : { ok: false, skipped: true, reason: 'safe_mode_manual_only' };
    }
    if (!(await this.cdpAlive())) {
      return this._usageCache
        ? { ...this._usageCache, cached: true, stale: true, state: 'stopped' }
        : { ok: false, state: 'stopped', error: 'Google Web browser is not running.' };
    }
    const ver = await this.fetchImpl(`http://127.0.0.1:${this.port}/json/version`, { signal: AbortSignal.timeout(2500) }).then(r => r.json()).catch(() => null);
    if (!ver || !ver.webSocketDebuggerUrl) {
      return { ok: false, state: 'stopped', error: 'CDP browser WebSocket is unavailable.' };
    }
    let createdTargetId = null;
    try {
      const parsed = await this.withSocket(ver.webSocketDebuggerUrl, async send => {
        const created = await send('Target.createTarget', { url: GEMINI_USAGE_URL, hidden: true });
        createdTargetId = created?.targetId || null;
        if (!createdTargetId) throw new Error('Failed to create hidden usage target.');
        const attached = await send('Target.attachToTarget', { targetId: createdTargetId, flatten: true });
        const sessionId = attached?.sessionId;
        if (!sessionId) throw new Error('Failed to attach to hidden usage target.');
        for (let i = 0; i < 20; i += 1) {
          const r = await send('Runtime.evaluate', { expression: GEMINI_USAGE_EXPR, returnByValue: true }, sessionId).catch(() => null);
          const v = r?.result?.value;
          if (v && (v.ready || v.isLogin)) return v;
          await this._sleep(300);
        }
        const finalR = await send('Runtime.evaluate', { expression: GEMINI_USAGE_EXPR, returnByValue: true }, sessionId).catch(() => null);
        return finalR?.result?.value || { ready: false };
      }, 16000);

      if (parsed && parsed.isLogin) {
        return { ok: false, state: 'login_required', error: 'Sign in to Google Web first.' };
      }
      if (!parsed || !parsed.ready) {
        return { ok: false, state: 'error', error: 'Could not read quota percentages from gemini.google.com/usage.' };
      }
      const fetchedAt = this.nowImpl();
      const windows = Array.isArray(parsed.windows) && parsed.windows.length
        ? parsed.windows
        : [
            ...(parsed.current && parsed.current.found ? [{ id: 'current', label: 'Current usage', ...parsed.current }] : []),
            ...(parsed.weekly && parsed.weekly.found ? [{ id: 'weekly', label: 'Weekly limit', ...parsed.weekly }] : []),
          ];
      const payload = {
        ok: true,
        plan: parsed.plan || 'Google AI',
        current: parsed.current && parsed.current.found ? parsed.current : null,
        weekly: parsed.weekly && parsed.weekly.found ? parsed.weekly : null,
        windows,
        fetchedAt,
        checkedAt: fetchedAt,
      };
      this._usageCache = payload;
      this._usageCacheAt = fetchedAt;
      return payload;
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    } finally {
      if (createdTargetId) {
        await this.withSocket(ver.webSocketDebuggerUrl, async send => {
          await send('Target.closeTarget', { targetId: createdTargetId });
        }, 4000).catch(() => {});
      }
    }
  }

  async stop(reason = 'manual') {
    this._stopRequested = true;
    let clickedStop = false;
    if (await this.cdpAlive()) {
      try {
        const pages = await this.listPages();
        const page = pages.find(p => /gemini\.google\.com/i.test(p.url || ''));
        if (page && page.webSocketDebuggerUrl) {
          clickedStop = await this.withSocket(page.webSocketDebuggerUrl, async send => {
            await send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
            const pt = await send('Runtime.evaluate', {
              expression: `(() => {
                const sels = [
                  'button[data-test-id="stop-button"]',
                  'button[data-testid="stop-button"]',
                  'button[aria-label*="Stop" i]',
                  'button[aria-label*="Остановить" i]',
                  'button.stop-button'
                ];
                for (const s of sels) {
                  const b = document.querySelector(s);
                  if (b) {
                    const r = b.getBoundingClientRect();
                    if (r.width > 0 && r.height > 0) return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
                  }
                }
                const iconBtn = Array.from(document.querySelectorAll('gem-icon-button.stop button, gem-icon-button.send-button.stop button, [data-test-id="send-button-container"] button')).find(el => {
                  const r = el.getBoundingClientRect();
                  return r.width > 0 && r.height > 0 && Boolean(el.querySelector('mat-icon[fonticon="stop"], mat-icon[data-mat-icon-name="stop"]'));
                });
                if (iconBtn) { const r = iconBtn.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; }
                return null;
              })()`,
              returnByValue: true,
            });
            const p = pt?.result?.value;
            if (!p) return false;
            await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
            await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 });
            await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 });
            return true;
          }, 5000);
        }
      } catch { /* ignore */ }
    }
    gwebLog('warn', 'gweb_stop_called', { reason: String(reason || 'manual'), clickedStop });
    return { ok: true, stopped: true, clickedStop, reason: String(reason || 'manual') };
  }

  async _findFileInputNode(send, wantImage = false) {
    const doc = await send('DOM.getDocument', { depth: -1, pierce: true }).catch(() => null);
    const rootId = doc?.root?.nodeId;
    if (!rootId) {
      const qMulti = await send('DOM.querySelector', { nodeId: 1, selector: 'input[type="file"][multiple]' }).catch(() => null);
      if (qMulti?.nodeId) return qMulti.nodeId;
      const qAny = await send('DOM.querySelector', { nodeId: 1, selector: 'input[type="file"]' }).catch(() => null);
      return qAny?.nodeId || 0;
    }
    const all = await send('DOM.querySelectorAll', { nodeId: rootId, selector: 'input[type="file"]' }).catch(() => null);
    const nodeIds = Array.isArray(all?.nodeIds) ? all.nodeIds.filter(Boolean) : [];
    if (!nodeIds.length) {
      const qFallback = await send('DOM.querySelector', { nodeId: rootId, selector: wantImage ? 'input[type="file"][accept*="image" i]' : 'input[type="file"][multiple]' }).catch(() => null);
      return qFallback?.nodeId || 0;
    }
    const withAccept = [];
    for (const id of nodeIds) {
      const attrsRes = await send('DOM.getAttributes', { nodeId: id }).catch(() => null);
      const arr = Array.isArray(attrsRes?.attributes) ? attrsRes.attributes : [];
      let accept = '';
      let multi = false;
      for (let i = 0; i < arr.length; i += 2) {
        if (arr[i] === 'accept') accept = String(arr[i + 1] || '').toLowerCase();
        if (arr[i] === 'multiple') multi = true;
      }
      withAccept.push({ id, accept, multi });
    }
    if (wantImage) {
      const img = withAccept.find(x => x.accept.includes('image'));
      if (img) return img.id;
    } else {
      const txt = withAccept.find(x => x.accept.includes('.txt')) || withAccept.find(x => !x.accept.includes('image'));
      if (txt) return txt.id;
    }
    return (withAccept.find(x => x.multi) || withAccept[0]).id;
  }

  async _uploadFilesCdp(send, files) {
    if (!files.length) return;
    await send('DOM.enable').catch(() => {});
    const images = files.filter(f => /\.(png|jpe?g|gif|webp|bmp|heic|heif)$/i.test(f));
    const docs = files.filter(f => !/\.(png|jpe?g|gif|webp|bmp|heic|heif)$/i.test(f));
    const groups = [
      { items: images, wantImage: true },
      { items: docs, wantImage: false },
    ].filter(g => g.items.length);
    for (const group of groups) {
      const nodeId = await this._findFileInputNode(send, group.wantImage);
      if (!nodeId) throw new Error('File upload input not found on Gemini Web.');
      await send('DOM.setFileInputFiles', { nodeId, files: group.items });
      await this._sleep(600);
      const bases = group.items.map(f => path.basename(f, path.extname(f)).toLowerCase());
      for (let w = 0; w < 50; w += 1) {
        const st = await send('Runtime.evaluate', {
          expression: `(() => {
            const vis = el => { if (!el || !el.getBoundingClientRect) return false; const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden'; };
            const busy = Array.from(document.querySelectorAll('[role="progressbar"], mat-progress-spinner, .upload-progress, .loading-spinner, [aria-busy="true"]')).some(el => vis(el) && !el.closest('model-response, pending-response'));
            const chips = Array.from(document.querySelectorAll('.file-preview-chip, attachment-preview-wrapper, .attachment-container, [data-test-id*="file-preview" i]')).filter(vis).map(c => String(c.innerText || c.textContent || '').toLowerCase());
            const sendBtns = Array.from(document.querySelectorAll('button[data-test-id="send-button"], button[data-testid="send-button"], button.send-button, gem-icon-button.send-button:not(.stop) button'));
            const sendReady = sendBtns.some(b => vis(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true');
            return { busy, chips, sendReady };
          })()`,
          returnByValue: true,
        }).then(r => r?.result?.value || null).catch(() => null);
        const chipFound = group.wantImage
          ? (st && Array.isArray(st.chips) && st.chips.length > 0)
          : (st && Array.isArray(st.chips) && bases.some(b => st.chips.some(c => c.includes(b))));
        if (st && !st.busy && chipFound && (st.sendReady || w >= 12)) break;
        if (st && !st.busy && !chipFound && w >= 20 && st.sendReady) break;
        if (!st && w >= 5) break;
        await this._sleep(300);
      }
    }
  }

  async _stopDomInSocket(send, reason = 'manual') {
    if (!send) return false;
    await send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    const r = await send('Runtime.evaluate', { expression: CLICK_STOP_EXPR, returnByValue: true }).catch(() => null);
    const clickedStop = Boolean(r?.result?.value);
    gwebLog('warn', 'gweb_stop_called', { reason: String(reason || 'manual'), clickedStop, inSocket: true });
    return clickedStop;
  }

  async sendAndWait(prompt, opts = {}) {
    const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 300000;
    const signal = opts.signal || null;
    const onChunk = typeof opts.onChunk === 'function' ? opts.onChunk : null;
    const attachments = Array.isArray(opts.attachments)
      ? opts.attachments.filter(p => typeof p === 'string' && p.trim() && this.fsImpl.existsSync(p))
      : [];
    let text = String(prompt || '').trim();
    if (!text && !attachments.length) throw new Error('Empty prompt for Google Web.');
    if (signal && signal.aborted) {
      throw makeAbortError();
    }

    this.busy = true;
    this._stopRequested = false;
    const onAbort = () => {
      this._stopRequested = true;
      void this.stop('abort_signal').catch(() => {});
    };
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    let tempPromptFile = '';
    try {
      const maxInlineChars = Number.isFinite(opts.maxInlineChars) ? opts.maxInlineChars : DEFAULT_MAX_INLINE_CHARS;
      if (text.length > maxInlineChars && opts.allowPromptAttachment !== false) {
        const promptChars = text.length;
        tempPromptFile = path.join(os.tmpdir(), `agava-ctx-${crypto.randomBytes(6).toString('hex')}.txt`);
        this.fsImpl.writeFileSync(tempPromptFile, String(prompt || ''), { mode: 0o600 });
        attachments.push(tempPromptFile);
        text = buildAttachmentComposerPrompt(path.basename(tempPromptFile), String(prompt || ''));
        gwebLog('info', 'gweb_prompt_attachment', { promptChars, inlineChars: text.length, threshold: maxInlineChars });
      }

      const page = await this.ensureGeminiPage();
      let before = await this.evalOnPage(page, GEMINI_INSPECT_EXPR).catch(() => null);
      if (!before?.ready && !before?.isLogin) {
        for (let w = 0; w < 18; w += 1) {
          if (this._stopRequested || (signal && signal.aborted)) {
            throw makeAbortError();
          }
          await this._sleep(350);
          before = await this.evalOnPage(page, GEMINI_INSPECT_EXPR).catch(() => null);
          if (before?.ready || before?.isLogin) break;
        }
      }
      if (before?.isLogin || before?.hasCaptchaFrame) {
        await this.setWindowVisible(true).catch(() => {});
        const err = new Error(before?.isLogin ? 'Google Web login required. Sign in inside the opened browser window and click Hide.' : 'Google Web CAPTCHA challenge detected.');
        err.code = before?.isLogin ? 'EGEMINIWEBLOGIN' : 'EGEMINIWEBSAFETY';
        err.safetyReason = before?.isLogin ? 'login_redirect' : 'captcha_detected';
        throw err;
      }
      if (before?.errorText) {
        const sig = detectSafetySignal({ url: before.url, isLogin: before.isLogin, domErrorText: before.errorText, hasCaptchaFrame: before.hasCaptchaFrame });
        const err = new Error(`Gemini Web error: ${before.errorText}`);
        err.code = RATE_LIMIT_BANNER_RE.test(before.errorText) ? 'EGEMINIWEBRATELIMIT' : 'EGEMINIWEBERROR';
        err.isBannerError = true;
        err.safeModeCooldownMs = SAFE_MODE_ERROR_COOLDOWN_MS;
        if (sig) { err.safetyReason = sig.reason; err.safetyDetail = sig.message; }
        throw err;
      }
      if (!before?.ready) {
        const err = new Error('Gemini Web composer is not ready. Open the browser window to verify the page loaded.');
        err.code = 'EGEMINIWEBNOTREADY';
        throw err;
      }

      const prevCount = before.responseCount || 0;
      const prevText = before.lastText || '';

      let httpStatusSignal = null;
      let httpStatusCode = 0;
      let fatalGenHttpStatus = 0;
      const reqMeta = new Map();
      const isStaticOrTelemetry = u => /play\.google\.com|google-analytics|signaler-pa|ogs\.google\.com|\.png|\.jpg|\.css|\.js(\?|$)/i.test(u);
      const isPrimaryGenEndpoint = (u, method) => {
        if (!u || isStaticOrTelemetry(u)) return false;
        if (/StreamGenerate/i.test(u)) return true;
        if (/processSession/i.test(u) && String(method || '').toUpperCase() === 'POST') return true;
        return false;
      };
      const onCdpEvent = (method, params) => {
        const url = String(params?.response?.url || params?.request?.url || '');
        if (method === 'Network.requestWillBeSent') {
          if (params?.requestId && url) {
            if (reqMeta.size > 200) reqMeta.clear();
            reqMeta.set(params.requestId, { url, method: params?.request?.method || '' });
          }
          return;
        }
        if (method === 'Network.responseReceived') {
          if (!/google\.com/i.test(url) || isStaticOrTelemetry(url)) return;
          const st = Number(params?.response?.status) || 0;
          const meta = reqMeta.get(params?.requestId) || { url, method: '' };
          if (params?.requestId) reqMeta.delete(params.requestId);
          if (st === 429 || st === 403) {
            httpStatusCode = st;
            httpStatusSignal = detectSafetySignal({ httpStatus: st, url });
            return;
          }
          if (st >= 500 && isPrimaryGenEndpoint(meta.url || url, meta.method)) {
            fatalGenHttpStatus = st;
            gwebLog('warn', 'gweb_gen_http_5xx', { status: st, url: url.slice(0, 140) });
          }
          return;
        }
        if (method === 'Network.loadingFailed') {
          // BrowserChannel long-poll reconnects and ERR_ABORTED are normal; never trip Stop on loadingFailed.
          if (params?.requestId) reqMeta.delete(params.requestId);
          gwebLog('debug', 'gweb_net_loading_failed_ignored', {
            errorText: String(params?.errorText || ''),
            canceled: Boolean(params?.canceled),
          });
        }
      };

      return await this.withSocket(page.webSocketDebuggerUrl, async send => {
        await send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
        await send('Network.enable').catch(() => {});
        if (attachments.length) {
          await this._uploadFilesCdp(send, attachments);
        }

        const focused = await send('Runtime.evaluate', { expression: GEMINI_FOCUS_EXPR, returnByValue: true });
        if (!focused?.result?.value) throw new Error('Could not focus Gemini Web composer.');
        await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2 });
        await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2 });
        await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 });
        await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 });
        const sCfg = opts.safety ? resolveSafetyProfile(opts.safety, { safeMode: this.safeMode }) : (this.safety || resolveSafetyProfile(undefined, { safeMode: this.safeMode }));
        if (text) {
          const shortTyping = Boolean(sCfg.shortTextTypingEnabled && text.length <= (sCfg.shortTextThresholdChars || 220));
          if (shortTyping) {
            for (let pos = 0; pos < text.length;) {
              if (signal && signal.aborted) throw makeAbortError();
              const chunkLen = Math.max(2, Math.min(5, Math.round(2 + (this.rng() || 0) * 3)));
              const end = Math.min(text.length, pos + chunkLen);
              await send('Input.insertText', { text: text.slice(pos, end) });
              pos = end;
              if (pos < text.length) {
                await sleepWithAbort(humanDelay(35, 110, this.rng), signal, this.sleepImpl);
              }
            }
          } else if (text.length > INLINE_CHUNK_CHARS) {
            for (let pos = 0; pos < text.length; pos += INLINE_CHUNK_CHARS) {
              if (this._stopRequested || (signal && signal.aborted)) throw makeAbortError();
              await send('Input.insertText', { text: text.slice(pos, pos + INLINE_CHUNK_CHARS) });
              if (pos + INLINE_CHUNK_CHARS < text.length) {
                await sleepWithAbort(25, signal, this.sleepImpl);
              }
            }
          } else {
            await send('Input.insertText', { text });
          }
          const preRange = this._safetyExplicit || opts.safety ? sCfg.preSendPauseMs : (this.safeMode ? [800, 2200] : [160, 160]);
          await sleepWithAbort(humanDelay(preRange[0], preRange[1], this.rng), signal, this.sleepImpl);
        }
        gwebLog('info', 'gweb_insert_text', { chars: text.length });
        const clickRange = this._safetyExplicit || opts.safety ? sCfg.clickJitterMs : [0, 0];
        if (clickRange[1] > 0) await sleepWithAbort(humanDelay(clickRange[0], clickRange[1], this.rng), signal, this.sleepImpl);
        const clickSendOnce = async () => {
          const c = await send('Runtime.evaluate', { expression: GEMINI_CLICK_SEND_EXPR, returnByValue: true }).catch(() => null);
          if (!c?.result?.value) {
            await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }).catch(() => {});
            await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }).catch(() => {});
          }
          return Boolean(c?.result?.value);
        };
        const clickedViaBtn = await clickSendOnce();
        gwebLog('info', 'gweb_send_clicked', { buttonFound: clickedViaBtn, chars: text.length });

        const sentAt = this.nowImpl();
        const deadline = sentAt + timeoutMs;
        let latestReply = '';
        let emittedLen = 0;
        let stableSince = 0;
        let emptyFinishSince = 0;
        let lastProgressAt = sentAt;
        let lastThoughtsLen = Number(before.thoughtsLen) || 0;
        let sawThoughts = false;
        let sawUrlTransition = false;
        let sawActivity = false;
        let retriedUnsent = false;
        let loggedFirstChunk = false;
        let loggedStopGone = false;
        const pollMs = Math.max(20, Number(opts.pollIntervalMs) || 500);
        const stableWindowMs = Number.isFinite(opts.stableWindowMs) ? Math.max(0, opts.stableWindowMs) : (pollMs < 100 ? Math.max(30, pollMs * 2) : 1600);
        const emptyGraceMs = Number.isFinite(opts.emptyGraceMs) ? Math.max(200, opts.emptyGraceMs) : Math.max(DEFAULT_EMPTY_GRACE_MS, stableWindowMs * 2);
        const noStartTimeoutMs = Number.isFinite(opts.noStartTimeoutMs)
          ? Math.max(100, opts.noStartTimeoutMs)
          : Math.max(100, Math.min(timeoutMs, DEFAULT_NO_START_TIMEOUT_MS));
        const thinkingTimeoutMs = Number.isFinite(opts.thinkingTimeoutMs)
          ? Math.max(100, opts.thinkingTimeoutMs)
          : Math.max(noStartTimeoutMs, DEFAULT_THINKING_STALL_TIMEOUT_MS);
        const resendAfterMs = Number.isFinite(opts.resendUnsentAfterMs) ? Math.max(100, opts.resendUnsentAfterMs) : Math.min(12000, noStartTimeoutMs);
        const unsentTimeoutMs = Number.isFinite(opts.unsentTimeoutMs) ? Math.max(100, opts.unsentTimeoutMs) : Math.min(noStartTimeoutMs, DEFAULT_UNSENT_TIMEOUT_MS);

        while (this.nowImpl() < deadline) {
          if (httpStatusSignal) {
            await this._stopDomInSocket(send, 'network_fatal');
            const err = new Error(httpStatusSignal.message);
            err.code = httpStatusCode === 429 ? 'EGEMINIWEBRATELIMIT' : 'EGEMINIWEBSAFETY';
            err.statusCode = httpStatusCode === 429 ? 429 : 403;
            err.safetyReason = httpStatusSignal.reason;
            err.safetyDetail = httpStatusSignal.message;
            err.httpStatus = httpStatusCode;
            gwebLog('warn', 'gweb_http_status_error', { status: httpStatusCode, code: err.code });
            throw err;
          }
          if (this._stopRequested || (signal && signal.aborted)) {
            throw makeAbortError();
          }
          await this._sleep(pollMs, signal);
          const curRes = await send('Runtime.evaluate', { expression: GEMINI_INSPECT_EXPR, returnByValue: true, awaitPromise: true }).catch(() => null);
          const cur = curRes?.result?.value;
          if (!cur) continue;
          const now = this.nowImpl();
          if (cur.isLogin || cur.hasCaptchaFrame) {
            await this.setWindowVisible(true).catch(() => {});
            const err = new Error(cur.isLogin ? 'Google Web login required.' : 'Google Web CAPTCHA detected.');
            err.code = cur.isLogin ? 'EGEMINIWEBLOGIN' : 'EGEMINIWEBSAFETY';
            err.statusCode = cur.isLogin ? 401 : 403;
            err.safetyReason = cur.isLogin ? 'login_redirect' : 'captcha_detected';
            throw err;
          }
          // Only abort on primary generation HTTP 5xx when generation is NOT actively running or a DOM error banner is visible.
          if (fatalGenHttpStatus >= 500 && !latestReply && (!cur.generating || cur.errorText)) {
            await this._stopDomInSocket(send, 'network_fatal');
            const err = new Error(`Gemini Web upstream generation failed (HTTP ${fatalGenHttpStatus}).`);
            err.code = 'EGEMINIWEBUPSTREAM';
            err.statusCode = 502;
            gwebLog('warn', 'gweb_channel_error', { httpStatus: fatalGenHttpStatus });
            throw err;
          }

          if (!sawUrlTransition && isGeminiSpecificChatUrl(cur.url) && !isGeminiSpecificChatUrl(before.url)) {
            sawUrlTransition = true;
            lastProgressAt = now;
            gwebLog('info', 'gweb_url_transition', { url: cur.url });
          }
          const curThoughtsLen = Number(cur.thoughtsLen) || 0;
          if (curThoughtsLen > lastThoughtsLen) {
            sawThoughts = true;
            lastThoughtsLen = curThoughtsLen;
            lastProgressAt = now;
          } else if (cur.thinkingActive) {
            if (!sawThoughts) lastProgressAt = now;
            sawThoughts = true;
          }

          const nextText = String(cur.lastText || '');
          const changed = (cur.responseCount || 0) > prevCount || Boolean(nextText && nextText !== prevText);
          if (cur.generating || cur.thinkingActive || changed) sawActivity = true;

          if (!sawActivity && !retriedUnsent && now - sentAt > resendAfterMs && (cur.inputLen || 0) > 0) {
            retriedUnsent = true;
            await clickSendOnce();
            gwebLog('warn', 'gweb_resend_unsent', { inputLen: cur.inputLen });
            continue;
          }
          if (!sawActivity && !cur.generating && (cur.inputLen || 0) > 0 && now - sentAt > unsentTimeoutMs) {
            const err = new Error(`Gemini Web prompt stayed unsent in composer for ${Math.round((now - sentAt) / 1000)}s (inputLen=${cur.inputLen}).`);
            err.code = 'EGEMINIWEBUNSENT';
            err.statusCode = 502;
            throw err;
          }

          if (cur.errorText) {
            await this._stopDomInSocket(send, 'dom_error');
            const sig = detectSafetySignal({ url: cur.url, domErrorText: cur.errorText });
            const err = new Error(`Gemini Web error: ${cur.errorText}`);
            err.code = RATE_LIMIT_BANNER_RE.test(cur.errorText) ? 'EGEMINIWEBRATELIMIT' : 'EGEMINIWEBERROR';
            err.statusCode = err.code === 'EGEMINIWEBRATELIMIT' ? 429 : 502;
            err.isBannerError = true;
            err.safeModeCooldownMs = SAFE_MODE_ERROR_COOLDOWN_MS;
            if (sig) { err.safetyReason = sig.reason; err.safetyDetail = sig.message; }
            gwebLog('warn', 'gweb_banner_error', { code: err.code, safetyReason: err.safetyReason || '', text: String(cur.errorText).slice(0, 200) });
            throw err;
          }

          if (changed && nextText) {
            emptyFinishSince = 0;
            if (nextText !== latestReply) {
              stableSince = 0;
              lastProgressAt = now;
              if (!loggedFirstChunk) {
                loggedFirstChunk = true;
                gwebLog('info', 'gweb_streaming_started', { chars: nextText.length });
              }
              if (onChunk && (emittedLen === 0 || nextText.startsWith(latestReply))) {
                const delta = nextText.slice(emittedLen);
                if (delta) onChunk(delta, nextText);
                emittedLen = nextText.length;
              }
              latestReply = nextText;
            } else if (!cur.generating) {
              if (!stableSince) stableSince = now;
            } else {
              stableSince = 0;
            }
          } else if (cur.generating || cur.thinkingActive) {
            stableSince = 0;
            emptyFinishSince = 0;
          } else {
            if (!stableSince) stableSince = now;
            if (sawActivity && !latestReply && !emptyFinishSince) emptyFinishSince = now;
          }

          if (sawActivity && !cur.generating && !cur.thinkingActive) {
            if (latestReply && stableSince && now - stableSince >= stableWindowMs) {
              if (!loggedStopGone) {
                loggedStopGone = true;
                gwebLog('info', 'gweb_generation_stopped', { chars: latestReply.length });
              }
              let finalUrl = String(cur.url || '');
              if (!isGeminiSpecificChatUrl(finalUrl)) {
                for (let u = 0; u < 8; u += 1) {
                  const hr = await send('Runtime.evaluate', { expression: 'location.href', returnByValue: true }).catch(() => null);
                  const hv = hr?.result?.value;
                  if (typeof hv === 'string' && isGeminiSpecificChatUrl(hv)) { finalUrl = hv; break; }
                  await this._sleep(300);
                }
              }
              if (onChunk && emittedLen < latestReply.length && latestReply.startsWith(latestReply.slice(0, emittedLen))) {
                onChunk(latestReply.slice(emittedLen), latestReply);
              }
              gwebLog('info', 'gweb_extracted', { chars: latestReply.length });
              return { ok: true, text: latestReply, reply: latestReply, url: finalUrl || page.url || '' };
            }
            if (!latestReply && emptyFinishSince && now - emptyFinishSince >= emptyGraceMs) {
              // Extra DOM re-read before declaring empty to absorb Angular container swaps / Stop button flicker.
              await this._sleep(250, signal);
              const recheckRes = await send('Runtime.evaluate', { expression: GEMINI_INSPECT_EXPR, returnByValue: true, awaitPromise: true }).catch(() => null);
              const recheck = recheckRes?.result?.value;
              if (recheck && (recheck.generating || recheck.thinkingActive)) {
                emptyFinishSince = 0;
                continue;
              }
              const recheckText = String(recheck?.lastText || '');
              const recheckChanged = recheck && ((recheck.responseCount || 0) > prevCount || Boolean(recheckText && recheckText !== prevText));
              if (recheckChanged && recheckText) {
                latestReply = recheckText;
                stableSince = this.nowImpl();
                lastProgressAt = stableSince;
                emptyFinishSince = 0;
                continue;
              }
              if (recheck?.stopVisible) await this._stopDomInSocket(send, 'empty_finish');
              const err = new Error('Gemini Web finished generation without producing a response.');
              err.code = 'EGEMINIWEBEMPTY';
              err.statusCode = 502;
              throw err;
            }
          }

          if (!latestReply) {
            const activelyThinking = Boolean((cur.thinkingActive || sawThoughts) && cur.generating);
            const urlReadyAndGen = Boolean(sawUrlTransition && cur.generating);
            if (activelyThinking) {
              if (now - lastProgressAt > thinkingTimeoutMs) {
                await this._stopDomInSocket(send, 'watchdog_stall');
                void this.stop('watchdog_stall').catch(() => {});
                const waitedSec = Math.round((now - lastProgressAt) / 1000);
                const curUrl = cur.url || before.url || '';
                const err = new Error(`Gemini Web thinking stalled for ${waitedSec}s without progress (url=${curUrl}, thoughtsLen=${curThoughtsLen}). Generation stopped.`);
                err.code = 'EGEMINIWEBSTUCK';
                err.statusCode = 502;
                err.url = curUrl;
                gwebLog('warn', 'gweb_stuck_timeout', { reason: 'watchdog_stall', waitedMs: now - lastProgressAt, thoughtsLen: curThoughtsLen, url: curUrl });
                throw err;
              }
            } else if (urlReadyAndGen) {
              const genWaitLimit = Number.isFinite(opts.noStartTimeoutMs) ? Math.max(noStartTimeoutMs * 2, thinkingTimeoutMs) : thinkingTimeoutMs;
              if (now - lastProgressAt > genWaitLimit) {
                await this._stopDomInSocket(send, 'watchdog_stall');
                void this.stop('watchdog_stall').catch(() => {});
                const waitedSec = Math.round((now - lastProgressAt) / 1000);
                const curUrl = cur.url || before.url || '';
                const err = new Error(`Gemini Web stalled for ${waitedSec}s after chat creation (url=${curUrl}). Generation stopped.`);
                err.code = 'EGEMINIWEBSTUCK';
                err.statusCode = 502;
                err.url = curUrl;
                gwebLog('warn', 'gweb_stuck_timeout', { reason: 'watchdog_stall', waitedMs: now - lastProgressAt, url: curUrl });
                throw err;
              }
            } else if (now - sentAt > noStartTimeoutMs) {
              await this._stopDomInSocket(send, 'watchdog_no_start');
              void this.stop('watchdog_no_start').catch(() => {});
              const waitedSec = Math.round((now - sentAt) / 1000);
              const curUrl = cur.url || before.url || '';
              const err = new Error(`Gemini Web did not produce a response within ${waitedSec}s (stuck on loading; url=${curUrl}, chars=${String(prompt || '').length}). Generation stopped.`);
              err.code = 'EGEMINIWEBSTUCK';
              err.statusCode = 502;
              err.url = curUrl;
              gwebLog('warn', 'gweb_stuck_timeout', { reason: 'watchdog_no_start', waitedMs: now - sentAt, url: curUrl });
              throw err;
            }
          }
        }
        if (latestReply && !this._stopRequested && !(signal && signal.aborted)) {
          if (onChunk && emittedLen < latestReply.length && latestReply.startsWith(latestReply.slice(0, emittedLen))) {
            onChunk(latestReply.slice(emittedLen), latestReply);
          }
          return { ok: true, text: latestReply, reply: latestReply, partial: true, url: page.url || '' };
        }
        await this._stopDomInSocket(send, 'watchdog_timeout');
        void this.stop('watchdog_timeout').catch(() => {});
        throw makeAbortError('Timed out waiting for Gemini Web reply.');
      }, Math.min(timeoutMs + 10000, 30000), onCdpEvent);
    } finally {
      if (tempPromptFile) {
        try { if (this.fsImpl.existsSync(tempPromptFile)) this.fsImpl.unlinkSync(tempPromptFile); } catch { /* ignore */ }
      }
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
      this.busy = false;
    }
  }

  async close() {
    if (this.hwnd && process.platform === 'win32') {
      await this.win.send('CLOSE', this.hwnd).catch(() => {});
    }
    if (await this.cdpAlive()) {
      try {
        await this.browserCall('Browser.close');
      } catch { /* ignore */ }
    }
    if (this.proc && !this.proc.killed && typeof this.proc.kill === 'function') {
      try { this.proc.kill(); } catch { /* ignore */ }
    }
    if (process.platform === 'win32' && this.profileDir && await this.cdpAlive()) {
      const safeDir = String(this.profileDir).replace(/'/g, "''");
      await new Promise(resolve => {
        execFile(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.ToLowerInvariant().Contains('${safeDir.toLowerCase()}') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`],
          { windowsHide: true, timeout: 4000 },
          () => resolve(),
        );
      });
    }
    this.win.quit();
    this.proc = null;
    this.hwnd = null;
    this.visible = false;
    return this.status();
  }
}

module.exports = {
  GEMINI_URL,
  GEMINI_USAGE_URL,
  DEFAULT_CDP_PORT,
  DEFAULT_MAX_INLINE_CHARS,
  parseUsageResetTime,
  SAFE_MODE_USAGE_CACHE_MS,
  FAST_MODE_USAGE_CACHE_MS,
  SAFE_MODE_ERROR_COOLDOWN_MS,
  WEB_EFFORT_ORDER,
  NON_CHROMIUM_BROWSERS,
  isNonModelMenuItem,
  FIND_MODEL_BTN_JS,
  FIND_MODEL_CANDIDATES_JS,
  MODEL_MENU_VALID_EXPR,
  READ_MODEL_ITEMS_EXPR,
  VISIBLE_MENU_OPEN_EXPR,
  GEMINI_INSPECT_EXPR,
  GEMINI_CLICK_SEND_EXPR,
  GEMINI_USAGE_EXPR,
  abortableSleep,
  normalizeWebEffort,
  slugifyWebModelId,
  scanChromiumBrowsers,
  validateBrowserExecutable,
  detectBrowserNameFromPath,
  WinWindowHelper,
  GeminiBrowser,
  isGeminiChatUrl,
  isGeminiSpecificChatUrl,
  extractGeminiChatId,
  isBareGeminiAppUrl,
  buildAttachmentComposerPrompt,
  SPA_NEW_CHAT_CLICK_EXPR,
  CLICK_STOP_EXPR,
};
