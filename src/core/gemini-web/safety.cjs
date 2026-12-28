'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SAFETY_FILE = 'gemini-web-safety.json';
const SAFETY_PROFILE_NAMES = Object.freeze(['fast', 'balanced', 'conservative', 'custom']);

const COMMON_PROFILE_DEFAULTS = Object.freeze({
  burstThreshold: 4,
  burstWindowMs: 120000,
  softBackoffThreshold: 0.75,
  shortTextTypingEnabled: false,
  shortTextThresholdChars: 220,
  circuitBreakerEnabled: true,
});

const SAFETY_PROFILES = Object.freeze({
  balanced: Object.freeze({
    ...COMMON_PROFILE_DEFAULTS,
    cooldownMs: Object.freeze([2500, 6000]),
    burstCooldownMs: Object.freeze([5000, 10000]),
    preSendPauseMs: Object.freeze([800, 2200]),
    clickJitterMs: Object.freeze([150, 450]),
    readingDelayEnabled: false,
    readingDelayMs: Object.freeze([3000, 12000]),
    microBreakEnabled: false,
    microBreakEvery: Object.freeze([8, 12]),
    microBreakMs: Object.freeze([30000, 75000]),
    capsEnabled: true,
    maxSendsPer15Min: 15,
    maxSendsPerHour: 45,
    maxSendsPerDay: 150,
    usageCacheMs: 600000,
  }),
  conservative: Object.freeze({
    ...COMMON_PROFILE_DEFAULTS,
    cooldownMs: Object.freeze([12000, 25000]),
    burstCooldownMs: Object.freeze([18000, 35000]),
    preSendPauseMs: Object.freeze([1000, 2600]),
    clickJitterMs: Object.freeze([200, 550]),
    readingDelayEnabled: true,
    readingDelayMs: Object.freeze([3000, 12000]),
    microBreakEnabled: true,
    microBreakEvery: Object.freeze([8, 12]),
    microBreakMs: Object.freeze([30000, 75000]),
    capsEnabled: true,
    maxSendsPer15Min: 10,
    maxSendsPerHour: 30,
    maxSendsPerDay: 100,
    usageCacheMs: 600000,
  }),
  fast: Object.freeze({
    ...COMMON_PROFILE_DEFAULTS,
    cooldownMs: Object.freeze([0, 0]),
    burstCooldownMs: Object.freeze([0, 0]),
    preSendPauseMs: Object.freeze([180, 380]),
    clickJitterMs: Object.freeze([0, 0]),
    readingDelayEnabled: false,
    readingDelayMs: Object.freeze([0, 0]),
    microBreakEnabled: false,
    microBreakEvery: Object.freeze([8, 12]),
    microBreakMs: Object.freeze([0, 0]),
    capsEnabled: false,
    maxSendsPer15Min: 15,
    maxSendsPerHour: 45,
    maxSendsPerDay: 150,
    usageCacheMs: 60000,
  }),
});

const PAIR_FIELDS = Object.freeze([
  'cooldownMs', 'burstCooldownMs', 'preSendPauseMs', 'clickJitterMs',
  'readingDelayMs', 'microBreakEvery', 'microBreakMs',
]);
const BOOL_FIELDS = Object.freeze([
  'readingDelayEnabled', 'microBreakEnabled', 'capsEnabled',
  'shortTextTypingEnabled', 'circuitBreakerEnabled',
]);
const INT_FIELDS = Object.freeze([
  'burstThreshold', 'burstWindowMs', 'shortTextThresholdChars',
  'maxSendsPer15Min', 'maxSendsPerHour', 'maxSendsPerDay', 'usageCacheMs',
]);
const RATIO_FIELDS = Object.freeze(['softBackoffThreshold']);

function makeAbortError(message = 'Request aborted.') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function normalizePair(val, fallback, { maxVal = 86400000, integer = true, label = 'range', tolerant = false } = {}) {
  if (val === undefined) return [...fallback];
  if (!Array.isArray(val) || val.length !== 2) {
    if (!tolerant) throw new Error(`Safety ${label} must be a [min, max] pair.`);
    return [...fallback];
  }
  const a = Number(val[0]);
  const b = Number(val[1]);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b < 0 || a > maxVal || b > maxVal) {
    if (!tolerant) throw new Error(`Safety ${label} values must be non-negative finite numbers within range.`);
    return [...fallback];
  }
  if (a > b) {
    if (!tolerant) throw new Error(`Safety ${label} min must be <= max.`);
    return [...fallback];
  }
  return integer ? [Math.round(a), Math.round(b)] : [a, b];
}

function validateSafetySettings(input, { tolerant = false, safeMode } = {}) {
  if (input !== undefined && (input === null || typeof input !== 'object' || Array.isArray(input))) {
    if (!tolerant) throw new Error('Google Web safety must be an object.');
    input = {};
  }
  const raw = input && typeof input === 'object' ? input : {};
  let profile = typeof raw.profile === 'string' ? raw.profile.trim().toLowerCase() : '';
  if (!SAFETY_PROFILE_NAMES.includes(profile)) {
    if (raw.profile !== undefined && !tolerant) throw new Error(`Unknown safety profile: ${raw.profile}`);
    profile = safeMode === false ? 'fast' : 'balanced';
  }
  const base = profile === 'custom' ? SAFETY_PROFILES.balanced : SAFETY_PROFILES[profile];
  const source = profile === 'custom' ? { ...base, ...raw } : { ...base };
  const out = { profile };

  for (const f of PAIR_FIELDS) {
    out[f] = normalizePair(source[f], base[f], {
      maxVal: f === 'microBreakEvery' ? 1000 : (f === 'burstWindowMs' || f === 'usageCacheMs' ? 86400000 : 3600000),
      integer: true,
      label: f,
      tolerant,
    });
  }
  for (const f of BOOL_FIELDS) {
    if (source[f] === undefined) out[f] = base[f];
    else if (typeof source[f] === 'boolean') out[f] = source[f];
    else if (!tolerant) throw new Error(`Safety ${f} must be a boolean.`);
    else out[f] = base[f];
  }
  for (const f of INT_FIELDS) {
    const v = source[f];
    const maxAllowed = f === 'burstWindowMs' || f === 'usageCacheMs' ? 86400000 : (f === 'shortTextThresholdChars' ? 100000 : 1000000);
    const minAllowed = f === 'burstThreshold' ? 1 : (f === 'shortTextThresholdChars' || f === 'burstWindowMs' || f === 'usageCacheMs' ? 0 : 0);
    if (v === undefined) out[f] = base[f];
    else if (typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && v >= minAllowed && v <= maxAllowed) out[f] = v;
    else if (!tolerant) throw new Error(`Safety ${f} must be an integer between ${minAllowed} and ${maxAllowed}.`);
    else out[f] = base[f];
  }
  for (const f of RATIO_FIELDS) {
    const v = source[f];
    if (v === undefined) out[f] = base[f];
    else if (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1) out[f] = v;
    else if (!tolerant) throw new Error(`Safety ${f} must be between 0 and 1.`);
    else out[f] = base[f];
  }
  return out;
}

function resolveSafetyProfile(input, extra = {}) {
  if (!input || typeof input !== 'object') {
    return validateSafetySettings(undefined, { tolerant: true, safeMode: extra.safeMode });
  }
  // Full geminiWeb config: { safeMode, safety }
  if ('safety' in input || 'safeMode' in input) {
    const s = input.safety && typeof input.safety === 'object' ? input.safety : undefined;
    const safeMode = input.safeMode !== false;
    const hasExplicitProfile = Boolean(s && typeof s.profile === 'string' && SAFETY_PROFILE_NAMES.includes(s.profile.trim().toLowerCase()));
    if (!hasExplicitProfile && s && typeof s === 'object') {
      return validateSafetySettings({ ...s, profile: safeMode ? (s.profile || 'balanced') : 'fast' }, { tolerant: true, safeMode });
    }
    return validateSafetySettings(s, { tolerant: true, safeMode });
  }
  return validateSafetySettings(input, { tolerant: true });
}

// Acklam's inverse normal CDF approximation: exact z=0 at u=0.5, deterministic midpoint behavior.
function invNormalCdf(u) {
  const p = Math.min(1 - 1e-9, Math.max(1e-9, u));
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const plow = 0.02425;
  const phigh = 1 - plow;
  if (p < plow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > phigh) {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  const q = p - 0.5;
  const r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

function humanDelay(minMs, maxMs, rng = Math.random) {
  const lo = Math.max(0, Math.round(Math.min(Number(minMs) || 0, Number(maxMs) || 0)));
  const hi = Math.max(lo, Math.round(Math.max(Number(minMs) || 0, Number(maxMs) || 0)));
  if (lo === hi) return lo;
  const rand = typeof rng === 'function' ? rng : Math.random;
  let u = Number(rand());
  if (!Number.isFinite(u)) u = 0.5;
  u = Math.min(0.999999999, Math.max(1e-9, u));
  const z = Math.abs(u - 0.5) < 1e-12 ? 0 : invNormalCdf(u);
  const mean = (lo + hi) / 2;
  const std = (hi - lo) / 6;
  const val = Math.round(mean + z * std);
  return Math.max(lo, Math.min(hi, val));
}

function defaultSleep(ms) {
  return new Promise(resolve => {
    const t = setTimeout(resolve, ms);
    if (t.unref) t.unref();
  });
}

function sleepWithAbort(ms, signal, sleepImpl = defaultSleep) {
  if (signal && signal.aborted) return Promise.reject(makeAbortError());
  const delay = Math.max(0, Math.round(Number(ms) || 0));
  if (delay <= 0) return Promise.resolve();
  if (sleepImpl === defaultSleep) {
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
        if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
        resolve();
      }, delay);
      if (timer.unref) timer.unref();
      if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true });
    });
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(makeAbortError());
    };
    if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve().then(() => sleepImpl(delay, signal)).then(
      v => {
        if (settled) return;
        settled = true;
        if (signal && signal.aborted) { reject(makeAbortError()); return; }
        if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      err => {
        if (settled) return;
        settled = true;
        if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function abortableHumanDelay(minMs, maxMs, signal = null, sleepImpl = defaultSleep, rng = Math.random) {
  if (signal && signal.aborted) return Promise.reject(makeAbortError());
  const ms = humanDelay(minMs, maxMs, rng);
  return sleepWithAbort(ms, signal, sleepImpl).then(() => ms);
}

function computeReadingDelayMs(prevReplyChars, cfgInput, rng = Math.random) {
  const cfg = resolveSafetyProfile(cfgInput);
  if (!cfg.readingDelayEnabled) return 0;
  const chars = Math.max(0, Number(prevReplyChars) || 0);
  if (chars <= 0) return 0;
  const [lo, hi] = cfg.readingDelayMs;
  if (hi <= 0 && lo <= 0) return 0;
  const factor = 3 + (Number((typeof rng === 'function' ? rng : Math.random)()) || 0) * 4;
  const raw = lo + chars * factor;
  return Math.round(Math.max(lo, Math.min(hi, raw)));
}

const SAFETY_BANNER_RE = /rate\s*limit|too\s+many\s+requests|reached\s+your\s+limit|suspicious\s+activity|unusual\s+traffic|try\s+again\s+later|something\s+went\s+wrong|слишком\s+много\s+запросов|достигнут\s+лимит|подозрительный\s+трафик|подозрительная\s+активность|подозрительн|необычн\w*\s+трафик|что-то\s+пошло\s+не\s+так|попробуйте\s+позже|повторите\s+попытку\s+позже|произошла\s+ошибка|captcha|verify\s+you\s+are\s+human|капч|подтвердите,?\s+что\s+вы\s+не\s+робот/i;

function detectSafetySignal({ url = '', isLogin = false, domErrorText = '', hasCaptchaFrame = false, httpStatus = 0 } = {}) {
  const status = Number(httpStatus) || 0;
  const u = String(url || '');
  if (status === 429) {
    return { type: 'http_429', reason: 'http_429', httpStatus: 429, message: 'Google Web returned HTTP 429 (Too Many Requests).' };
  }
  if (status === 403) {
    return { type: 'http_403', reason: 'http_403', httpStatus: 403, message: 'Google Web returned HTTP 403 (Forbidden).' };
  }
  if (hasCaptchaFrame) {
    return { type: 'captcha_detected', reason: 'captcha_detected', message: 'CAPTCHA challenge detected in Google Web.' };
  }
  if (isLogin || /accounts\.google\.com/i.test(u) || /\/sorry\//i.test(u)) {
    return { type: 'login_redirect', reason: 'login_redirect', message: 'Google Web redirected to sign-in or unusual-traffic verification page.' };
  }
  const txt = String(domErrorText || '');
  if (txt && SAFETY_BANNER_RE.test(txt)) {
    return { type: 'safety_banner', reason: 'safety_banner', message: txt.slice(0, 300) };
  }
  return null;
}

function atomicWriteJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    if (fs.existsSync(tmp)) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  }
}

class GeminiWebSafetyManager {
  constructor(options = {}) {
    this.dataDir = options.dataDir || path.dirname(options.file || path.join(process.cwd(), SAFETY_FILE));
    this.file = options.file || path.join(this.dataDir, SAFETY_FILE);
    this.nowImpl = typeof options.nowImpl === 'function' ? options.nowImpl : () => Date.now();
    this.sleepImpl = typeof options.sleepImpl === 'function' ? options.sleepImpl : defaultSleep;
    this.rng = typeof options.rng === 'function' ? options.rng : Math.random;
    this.state = {
      schemaVersion: 1,
      sendTimestamps: [],
      breaker: { state: 'OK', reason: '', detail: '', trippedAt: 0 },
      sendsSinceBreak: 0,
      nextMicroBreakIn: 0,
    };
    this._lastCfgInput = undefined;
    this._load();
  }

  _load() {
    try {
      if (!fs.existsSync(this.file)) return;
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return;
      if (Array.isArray(parsed.sendTimestamps)) {
        this.state.sendTimestamps = parsed.sendTimestamps.map(Number).filter(n => Number.isFinite(n) && n > 0);
      }
      if (parsed.breaker && typeof parsed.breaker === 'object') {
        this.state.breaker = {
          state: parsed.breaker.state === 'PAUSED_SAFETY' ? 'PAUSED_SAFETY' : 'OK',
          reason: String(parsed.breaker.reason || ''),
          detail: String(parsed.breaker.detail || '').slice(0, 500),
          trippedAt: Number(parsed.breaker.trippedAt) || 0,
        };
      }
      this.state.sendsSinceBreak = Math.max(0, Math.floor(Number(parsed.sendsSinceBreak) || 0));
      this.state.nextMicroBreakIn = Math.max(0, Math.floor(Number(parsed.nextMicroBreakIn) || 0));
    } catch { /* Corrupt file starts fresh without breaking requests. */ }
  }

  _save() {
    try { atomicWriteJson(this.file, this.state); } catch { /* Best effort persistence. */ }
  }

  _prune(now) {
    const before = this.state.sendTimestamps.length;
    this.state.sendTimestamps = this.state.sendTimestamps.filter(ts => ts <= now + 60000 && now - ts < 86400000);
    return this.state.sendTimestamps.length !== before;
  }

  _counts(now) {
    this._prune(now);
    let m15 = 0;
    let h1 = 0;
    let h24 = 0;
    for (const ts of this.state.sendTimestamps) {
      const age = now - ts;
      if (age < 900000) m15 += 1;
      if (age < 3600000) h1 += 1;
      if (age < 86400000) h24 += 1;
    }
    return { m15, h1, h24 };
  }

  _oldestInWindow(now, windowMs) {
    let oldest = Infinity;
    for (const ts of this.state.sendTimestamps) {
      if (now - ts < windowMs && ts < oldest) oldest = ts;
    }
    return Number.isFinite(oldest) ? oldest : now;
  }

  _limits(cfg) {
    return { m15: cfg.maxSendsPer15Min, h1: cfg.maxSendsPerHour, h24: cfg.maxSendsPerDay };
  }

  _softBackoff(counts, limits, cfg) {
    let maxRatio = 0;
    for (const k of ['m15', 'h1', 'h24']) {
      if (limits[k] > 0) maxRatio = Math.max(maxRatio, counts[k] / limits[k]);
    }
    if (maxRatio >= cfg.softBackoffThreshold && maxRatio < 1) {
      const span = Math.max(0.05, 1 - cfg.softBackoffThreshold);
      const mult = 1.5 + Math.min(1, (maxRatio - cfg.softBackoffThreshold) / span) * 0.5;
      return { softBackoff: true, backoffMultiplier: Math.round(mult * 100) / 100 };
    }
    if (maxRatio >= 1) return { softBackoff: true, backoffMultiplier: 2 };
    return { softBackoff: false, backoffMultiplier: 1 };
  }

  checkBeforeSend(cfgInput) {
    if (cfgInput !== undefined) this._lastCfgInput = cfgInput;
    const cfg = resolveSafetyProfile(cfgInput !== undefined ? cfgInput : this._lastCfgInput);
    const now = this.nowImpl();
    if (this._prune(now)) this._save();

    if (cfg.circuitBreakerEnabled && this.state.breaker.state === 'PAUSED_SAFETY') {
      const reason = this.state.breaker.reason || 'safety_signal';
      const err = new Error(`Google Web paused by safety circuit breaker (${reason}). Open the browser to inspect, then reset the breaker.`);
      err.code = 'PAUSED_SAFETY';
      err.statusCode = 429;
      err.reason = reason;
      err.pausedSafety = true;
      throw err;
    }

    const counts = this._counts(now);
    const limits = this._limits(cfg);
    if (cfg.capsEnabled) {
      const checks = [
        { key: 'm15', label: '15m', win: 900000 },
        { key: 'h1', label: '1h', win: 3600000 },
        { key: 'h24', label: '24h', win: 86400000 },
      ];
      for (const c of checks) {
        const limit = limits[c.key];
        if (limit > 0 && counts[c.key] >= limit) {
          const oldest = this._oldestInWindow(now, c.win);
          const retryAfterSec = Math.max(1, Math.ceil((oldest + c.win - now) / 1000));
          const err = new Error(`Local Google Web rate limit reached for ${c.label} window (${counts[c.key]}/${limit}). Retry in ${retryAfterSec}s.`);
          err.code = 'rate_limited_local';
          err.statusCode = 429;
          err.window = c.label;
          err.limit = limit;
          err.retryAfterSec = retryAfterSec;
          err.rateLimitedLocal = true;
          throw err;
        }
      }
    }
    return this._softBackoff(counts, limits, cfg);
  }

  async waitPreSendSchedule(cfgInput, { signal = null, lastCompletedAt = 0, recentToolTurnCount = 0, prevReplyChars = 0 } = {}) {
    if (cfgInput !== undefined) this._lastCfgInput = cfgInput;
    const cfg = resolveSafetyProfile(cfgInput !== undefined ? cfgInput : this._lastCfgInput);
    const back = this.checkBeforeSend(cfgInput !== undefined ? cfgInput : this._lastCfgInput);
    const mult = back.backoffMultiplier || 1;
    const now = this.nowImpl();
    const effToolCount = recentToolTurnCount || 0;
    let interMs = 0;
    if (lastCompletedAt > 0) {
      const isBurst = effToolCount >= cfg.burstThreshold;
      const range = isBurst ? cfg.burstCooldownMs : cfg.cooldownMs;
      const target = Math.round(humanDelay(range[0], range[1], this.rng) * mult);
      interMs = Math.max(0, target - Math.max(0, now - lastCompletedAt));
    }
    let breakMs = 0;
    if (cfg.microBreakEnabled) {
      if (this.state.nextMicroBreakIn <= 0) {
        this.state.nextMicroBreakIn = humanDelay(cfg.microBreakEvery[0], cfg.microBreakEvery[1], this.rng);
      }
      if (this.state.sendsSinceBreak >= this.state.nextMicroBreakIn) {
        breakMs = humanDelay(cfg.microBreakMs[0], cfg.microBreakMs[1], this.rng);
        this.state.sendsSinceBreak = 0;
        this.state.nextMicroBreakIn = Math.max(1, humanDelay(cfg.microBreakEvery[0], cfg.microBreakEvery[1], this.rng));
        this._save();
      }
    }
    const readMs = computeReadingDelayMs(prevReplyChars, cfg, this.rng);
    if (interMs > 0) await sleepWithAbort(interMs, signal, this.sleepImpl);
    if (readMs > 0) await sleepWithAbort(readMs, signal, this.sleepImpl);
    if (breakMs > 0) await sleepWithAbort(breakMs, signal, this.sleepImpl);
    return { waitedMs: interMs + readMs + breakMs, interMs, readMs, breakMs, softBackoff: back.softBackoff, backoffMultiplier: mult };
  }

  recordSend(cfgInput) {
    if (cfgInput !== undefined) this._lastCfgInput = cfgInput;
    const now = this.nowImpl();
    this.state.sendTimestamps.push(now);
    this.state.sendsSinceBreak += 1;
    this._prune(now);
    this._save();
    return this._counts(now);
  }

  tripBreaker(reason, detail = '', cfgInput) {
    this.state.breaker = {
      state: 'PAUSED_SAFETY',
      reason: String(reason || 'safety_signal'),
      detail: String(detail || '').slice(0, 500),
      trippedAt: this.nowImpl(),
    };
    this._save();
    return this.getSafetyStatus(cfgInput);
  }

  resetSafetyBreaker() {
    this.state.breaker = { state: 'OK', reason: '', detail: '', trippedAt: 0 };
    this._save();
    return this.getSafetyStatus();
  }

  resetSendCounters() {
    this.state.sendTimestamps = [];
    this.state.sendsSinceBreak = 0;
    this.state.nextMicroBreakIn = 0;
    this._save();
    return this.getSafetyStatus();
  }

  getSafetyStatus(cfgInput) {
    if (cfgInput !== undefined) this._lastCfgInput = cfgInput;
    const cfg = resolveSafetyProfile(cfgInput !== undefined ? cfgInput : this._lastCfgInput);
    const now = this.nowImpl();
    if (this._prune(now)) this._save();
    const counts = this._counts(now);
    const limits = this._limits(cfg);
    const back = this._softBackoff(counts, limits, cfg);
    return {
      profile: cfg.profile,
      safeMode: cfg.profile !== 'fast',
      capsEnabled: cfg.capsEnabled,
      limits,
      counts,
      softBackoffActive: cfg.capsEnabled && back.softBackoff,
      breaker: { ...this.state.breaker },
      config: cfg,
    };
  }
}

module.exports = {
  SAFETY_FILE,
  SAFETY_PROFILES,
  SAFETY_PROFILE_NAMES,
  validateSafetySettings,
  resolveSafetyProfile,
  humanDelay,
  abortableHumanDelay,
  sleepWithAbort,
  computeReadingDelayMs,
  detectSafetySignal,
  GeminiWebSafetyManager,
};
