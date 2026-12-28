'use strict';

const http = require('node:http');
const { Readable } = require('node:stream');
const zlib = require('node:zlib');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { RUNTIME_VERSION } = require('./meta.cjs');

const CACHE_FORMAT_VERSION = 11;
const MAX_ORCHESTRATOR_BODY_BYTES = 64 * 1024;
const DEFAULT_PROXY_TIMEOUT_MS = 4000;
const DEFAULT_MAIN_JS_TIMEOUT_MS = 15000;

const PATCHER_SOURCE_FILES = Object.freeze([
  'hub-bundle-patcher.cjs',
  'patches/model-menu-patch.cjs',
  'patches/model-menu-runtime.js',
  'patches/context-usage-patch.cjs',
  'patches/context-usage-runtime.js',
  'ui/model-icons.cjs',
  'gemini-web/browser.cjs',
  'gemini-web/bridge.cjs',
  'gemini-web/safety.cjs',
]);

function computePatcherSourceHash() {
  const hash = crypto.createHash('sha256');
  for (const rel of PATCHER_SOURCE_FILES) {
    const file = path.join(__dirname, rel);
    hash.update(rel);
    hash.update('\0');
    try {
      hash.update(fs.readFileSync(file));
    } catch {
      hash.update('missing');
    }
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 12);
}

const PATCHER_SOURCE_HASH = computePatcherSourceHash();

const JSON_HEADERS = Object.freeze({
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
});

const JS_HEADERS = Object.freeze({
  'Content-Type': 'text/javascript; charset=utf-8',
  'Cache-Control': 'no-store',
});

let lastPatchStatus = {
  menu: 'fallback',
  contextUsage: 'fallback',
  reason: 'not-yet-patched',
};

function jsonResponse(payload, status) {
  return new Response(Buffer.from(JSON.stringify(payload), 'utf8'), {
    status,
    headers: { ...JSON_HEADERS },
  });
}

function safeLog(log, msg) {
  if (typeof log === 'function') {
    try {
      log(String(msg));
    } catch {
      // Logging must never break request handling.
    }
  }
}

function sanitizeError(err) {
  if (!err) return 'unknown';
  const code = err.code ? String(err.code) : '';
  const name = err.name ? String(err.name) : 'Error';
  return code ? `${name}(${code})` : name;
}

function getPatchStatus() {
  return { ...lastPatchStatus };
}

function getLastPatchStatus() {
  return getPatchStatus();
}

function normalizeStatusValue(v) {
  if (v === 'active' || v === 'disabled' || v === 'fallback') return v;
  return 'fallback';
}

function setLastPatchStatus(status, reason) {
  const next = {
    menu: normalizeStatusValue(status && status.menu),
    contextUsage: normalizeStatusValue(status && status.contextUsage),
  };
  const mergedReason = reason || (status && status.reason);
  if (mergedReason) next.reason = String(mergedReason);
  lastPatchStatus = next;
  return { ...lastPatchStatus };
}

/**
 * Applies Model Menu and Context Usage patches INDEPENDENTLY with per-patch syntax validation.
 * A failure in either patch never discards a valid result of the other, and a combined syntax
 * failure falls back cleanly to the untouched original main.js.
 *
 * Note: Settings -> AGENT -> Models removal was intentionally dropped in v2.2.0 (option 1a).
 *
 * @param {string} sourceText original Hub main.js text
 * @param {{ strict?: boolean }} [options] strict=true rethrows patch errors instead of fallback
 * @returns {{ code: string, patchStatus: { menu: 'active'|'fallback'|'disabled', contextUsage: 'active'|'fallback'|'disabled', reason?: string } }}
 */
function patchHubMainJsDetailed(sourceText, options = {}) {
  if (typeof sourceText !== 'string') {
    throw new TypeError('patchHubMainJs: sourceText must be a string');
  }

  const original = sourceText;
  const reasons = [];
  let current = original;
  let menuStatus = 'fallback';
  let contextUsageStatus = 'fallback';

  // 1. Model menu patch
  try {
    const menuModule = require('./patches/model-menu-patch.cjs');
    if (!menuModule || typeof menuModule.patchModelMenu !== 'function') {
      throw new Error('patchModelMenu not exported');
    }
    const candidate = menuModule.patchModelMenu(current);
    new vm.Script(candidate, { filename: 'agava-hub-main-menu.js' });
    current = candidate;
    menuStatus = 'active';
  } catch (err) {
    const msg = sanitizeError(err) + (err && err.message ? ':' + String(err.message).slice(0, 120) : '');
    reasons.push('menu=' + msg);
    if (options.strict) throw err;
  }

  // 2. Context Usage / Quota popup extension patch (independent fail-safe)
  try {
    const ctxModule = require('./patches/context-usage-patch.cjs');
    if (!ctxModule || typeof ctxModule.patchContextUsage !== 'function') {
      throw new Error('patchContextUsage not exported');
    }
    const candidate = ctxModule.patchContextUsage(current);
    new vm.Script(candidate, { filename: 'agava-hub-main-context.js' });
    current = candidate;
    contextUsageStatus = 'active';
  } catch (err) {
    const msg = sanitizeError(err) + (err && err.message ? ':' + String(err.message).slice(0, 120) : '');
    reasons.push('contextUsage=' + msg);
    if (options.strict) throw err;
  }

  // 3. Combined syntax gate — if combined script is invalid, return clean original.
  let finalCode = current;
  try {
    new vm.Script(finalCode, { filename: 'agava-hub-main-combined.js' });
  } catch (err) {
    if (options.strict) throw err;
    finalCode = original;
    menuStatus = 'fallback';
    contextUsageStatus = 'fallback';
    reasons.push('combined-invalid=' + sanitizeError(err));
  }

  if (menuStatus !== 'active' || contextUsageStatus !== 'active') {
    const reasonStr = reasons.join('; ') || 'partial-or-fallback';
    setLastPatchStatus({ menu: menuStatus, contextUsage: contextUsageStatus }, reasonStr);
    return { code: finalCode, patchStatus: getPatchStatus() };
  }

  setLastPatchStatus({ menu: 'active', contextUsage: 'active' });
  return { code: finalCode, patchStatus: getPatchStatus() };
}

function patchHubMainJs(sourceText, options) {
  return patchHubMainJsDetailed(sourceText, options).code;
}

function defaultHttpGet(u, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.get({
      hostname: u.hostname,
      port: u.port || 80,
      path: u.pathname + u.search,
      method: 'GET',
      agent: false,
      headers: {
        'Accept': '*/*',
        'Accept-Encoding': 'identity',
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode || 200,
          headers: res.headers || {},
          body: Buffer.concat(chunks),
        });
      });
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
    });
    req.on('error', reject);
  });
}

function decompressIfNeeded(buf, headers) {
  if (!buf || !buf.length || !headers) return buf;
  const encodingHeader = headers['content-encoding'] || headers['Content-Encoding'];
  const enc = String(Array.isArray(encodingHeader) ? encodingHeader[0] : (encodingHeader || '')).toLowerCase().trim();
  if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buf);
  if (enc === 'deflate') return zlib.inflateSync(buf);
  if (enc === 'br') return zlib.brotliDecompressSync(buf);
  return buf;
}

async function fetchOriginalMainJs(u, options) {
  const timeoutMs = options.mainJsTimeoutMs || DEFAULT_MAIN_JS_TIMEOUT_MS;
  if (typeof options.httpGet === 'function') {
    const res = await options.httpGet(u, {
      method: 'GET',
      headers: { 'Accept': '*/*', 'Accept-Encoding': 'identity' },
      timeoutMs,
    });
    let body = Buffer.isBuffer(res.body) ? res.body : Buffer.from(res.body || '');
    body = decompressIfNeeded(body, res.headers || {});
    return { statusCode: res.statusCode || res.status || 200, headers: res.headers || {}, body };
  }

  const raw = await defaultHttpGet(u, timeoutMs);
  let body = raw.body;
  try {
    body = decompressIfNeeded(body, raw.headers);
  } catch (err) {
    safeLog(options.log, 'main.js decompression failed: ' + sanitizeError(err));
    return { statusCode: 502, headers: {}, body: Buffer.alloc(0) };
  }
  return { statusCode: raw.statusCode, headers: raw.headers, body };
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function atomicWriteFile(targetPath, data) {
  const tmpPath = targetPath + '.' + process.pid + '.' + Date.now() + '.' + Math.random().toString(36).slice(2, 8) + '.tmp';
  try {
    fs.writeFileSync(tmpPath, data);
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

function buildCacheKey(origSha256, patcherHash = PATCHER_SOURCE_HASH) {
  return `${origSha256}-${RUNTIME_VERSION}-${CACHE_FORMAT_VERSION}-${patcherHash}`;
}

function readDiskCache(cacheDir, key, origSha256) {
  try {
    const jsPath = path.join(cacheDir, key + '.js');
    const metaCandidates = [
      path.join(cacheDir, key + '.meta.json'),
      path.join(cacheDir, key + '.json'),
    ];
    if (!fs.existsSync(jsPath)) return null;
    let meta = null;
    for (const mp of metaCandidates) {
      if (fs.existsSync(mp)) {
        try {
          meta = JSON.parse(fs.readFileSync(mp, 'utf8'));
          break;
        } catch {
          // Try next metadata filename.
        }
      }
    }
    if (!meta || meta.key !== key || meta.sha256 !== origSha256) return null;
    const buf = fs.readFileSync(jsPath);
    if (!buf || buf.length === 0) return null;
    if (meta.size !== buf.length) return null;
    if (meta.patchedSha256 && meta.patchedSha256 !== sha256Hex(buf)) return null;
    return {
      buffer: buf,
      patchStatus: {
        menu: normalizeStatusValue(meta.patchStatus && meta.patchStatus.menu),
        contextUsage: normalizeStatusValue(meta.patchStatus && meta.patchStatus.contextUsage),
        ...(meta.patchStatus && meta.patchStatus.reason ? { reason: String(meta.patchStatus.reason) } : {}),
      },
    };
  } catch {
    return null;
  }
}

function writeDiskCache(cacheDir, key, origSha256, buf, patchStatus) {
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    const meta = {
      key,
      sha256: origSha256,
      patchedSha256: sha256Hex(buf),
      size: buf.length,
      cacheFormatVersion: CACHE_FORMAT_VERSION,
      patcherSourceHash: PATCHER_SOURCE_HASH,
      patchStatus: {
        menu: normalizeStatusValue(patchStatus.menu),
        contextUsage: normalizeStatusValue(patchStatus.contextUsage),
        ...(patchStatus.reason ? { reason: String(patchStatus.reason) } : {}),
      },
      createdAt: Date.now(),
    };
    atomicWriteFile(path.join(cacheDir, key + '.js'), buf);
    const metaText = JSON.stringify(meta);
    atomicWriteFile(path.join(cacheDir, key + '.meta.json'), metaText);
  } catch {
    // Disk cache is strictly best-effort; failures never block serving the bundle.
  }
}

function clearDiskCache(cacheDir) {
  try {
    if (!fs.existsSync(cacheDir)) return;
    for (const entry of fs.readdirSync(cacheDir)) {
      if (/^[a-f0-9]{64}-[\w.-]+\.(js|json)$/.test(entry) || entry.endsWith('.tmp')) {
        try { fs.rmSync(path.join(cacheDir, entry), { force: true }); } catch { /* ignore */ }
      }
    }
  } catch {
    // Ignore cache cleanup failures.
  }
}

function pruneStaleDiskCache(cacheDir) {
  try {
    if (!fs.existsSync(cacheDir)) return;
    const currentSuffix = `-${RUNTIME_VERSION}-${CACHE_FORMAT_VERSION}-${PATCHER_SOURCE_HASH}`;
    for (const entry of fs.readdirSync(cacheDir)) {
      if (!entry.includes(currentSuffix)) {
        try { fs.rmSync(path.join(cacheDir, entry), { force: true }); } catch { /* ignore */ }
      }
    }
  } catch {
    // Disk cache cleanup is strictly best-effort.
  }
}

function createMainJsHandler(options, state) {
  const cacheDir = options.cacheDir || path.join(os.tmpdir(), 'agava-hub-bundle-cache');

  return async function handleMainJs(u) {
    let raw;
    try {
      raw = await fetchOriginalMainJs(u, options);
    } catch (err) {
      safeLog(options.log, 'main.js origin fetch failed: ' + sanitizeError(err));
      state.lastPatchStatus = { menu: 'fallback', contextUsage: 'fallback', reason: 'origin-fetch-failed' };
      setLastPatchStatus(state.lastPatchStatus);
      throw err;
    }

    if (!raw.body || raw.body.length === 0 || raw.statusCode >= 400 || raw.statusCode === 304) {
      return new Response(raw.body && raw.body.length ? raw.body : Buffer.alloc(0), {
        status: raw.statusCode >= 200 && raw.statusCode !== 304 ? raw.statusCode : 502,
        headers: { ...JS_HEADERS },
      });
    }

    // Manual user toggle: serve untouched original main.js immediately without patching.
    if (typeof options.isPatchEnabled === 'function') {
      let enabled = true;
      try { enabled = options.isPatchEnabled() !== false; } catch { enabled = true; }
      if (!enabled) {
        const disabledStatus = { menu: 'disabled', contextUsage: 'disabled', reason: 'disabled-by-user' };
        state.lastPatchStatus = disabledStatus;
        setLastPatchStatus(disabledStatus, 'disabled-by-user');
        safeLog(options.log, 'main.js patch disabled by user; serving original bundle.');
        return new Response(raw.body, { status: 200, headers: { ...JS_HEADERS } });
      }
    }

    const origSha256 = sha256Hex(raw.body);
    const cacheKey = buildCacheKey(origSha256, options.patcherHash || PATCHER_SOURCE_HASH);
    const memCacheKey = `${u.port || ''}${u.search || ''}:${cacheKey}`;

    if (state.memCacheKey !== memCacheKey) {
      state.memCache.clear();
      state.memCacheKey = memCacheKey;
    }

    if (state.memCache.has(cacheKey)) {
      const cached = state.memCache.get(cacheKey);
      state.lastPatchStatus = cached.patchStatus;
      setLastPatchStatus(cached.patchStatus, cached.patchStatus.reason);
      return new Response(cached.buffer, { status: 200, headers: { ...JS_HEADERS } });
    }

    const diskHit = readDiskCache(cacheDir, cacheKey, origSha256);
    if (diskHit && (diskHit.patchStatus.menu === 'active' || diskHit.patchStatus.contextUsage === 'active')) {
      state.memCache.set(cacheKey, diskHit);
      state.lastPatchStatus = diskHit.patchStatus;
      setLastPatchStatus(diskHit.patchStatus, diskHit.patchStatus.reason);
      return new Response(diskHit.buffer, { status: 200, headers: { ...JS_HEADERS } });
    }

    try {
      const origText = raw.body.toString('utf8');
      let result;
      if (typeof options.patchFn === 'function') {
        const customOut = await options.patchFn(origText);
        result = typeof customOut === 'string'
          ? { code: customOut, patchStatus: { menu: 'active', contextUsage: 'active' } }
          : customOut;
      } else {
        result = patchHubMainJsDetailed(origText);
      }
      if (!result || typeof result.code !== 'string') {
        throw new Error('patchFn returned invalid result');
      }
      const statusInfo = {
        menu: normalizeStatusValue(result.patchStatus && result.patchStatus.menu),
        contextUsage: normalizeStatusValue(result.patchStatus && result.patchStatus.contextUsage),
        ...(result.patchStatus && result.patchStatus.reason ? { reason: String(result.patchStatus.reason) } : {}),
      };
      new vm.Script(result.code, { filename: 'agava-hub-main-final.js' });
      const finalBuf = Buffer.from(result.code, 'utf8');

      state.memCache.set(cacheKey, { buffer: finalBuf, patchStatus: statusInfo });
      if (statusInfo.menu === 'active' || statusInfo.contextUsage === 'active') {
        writeDiskCache(cacheDir, cacheKey, origSha256, finalBuf, statusInfo);
      }

      state.lastPatchStatus = statusInfo;
      setLastPatchStatus(statusInfo, statusInfo.reason);
      safeLog(options.log, `main.js patch status menu=${statusInfo.menu} contextUsage=${statusInfo.contextUsage}`);

      return new Response(finalBuf, { status: 200, headers: { ...JS_HEADERS } });
    } catch (err) {
      state.lastPatchStatus = {
        menu: 'fallback',
        contextUsage: 'fallback',
        reason: 'patch-error:' + sanitizeError(err),
      };
      setLastPatchStatus(state.lastPatchStatus);
      safeLog(options.log, 'main.js patch fallback (serving original): ' + sanitizeError(err));
      return new Response(raw.body, { status: 200, headers: { ...JS_HEADERS } });
    }
  };
}

const HOP_BY_HOP_REQ = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'accept-encoding',
]);

const HOP_BY_HOP_RES = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

function isLoopbackHost(hostname) {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]';
}

function isAllowedHubOrigin(request, u) {
  const origin = request.headers && typeof request.headers.get === 'function' ? request.headers.get('origin') : null;
  if (!origin) return true; // Same-origin requests without Origin header (e.g. GET or internal) pass host/port check.
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' || !isLoopbackHost(parsed.hostname)) return false;
  return Number(parsed.port || 80) === Number(u.port || 80);
}

function parseSetCookieHeader(rawCookie, fallbackOriginUrl) {
  if (typeof rawCookie !== 'string' || !rawCookie.trim()) return null;
  const parts = rawCookie.split(';').map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  const eqIdx = parts[0].indexOf('=');
  if (eqIdx <= 0) return null;

  const details = {
    url: fallbackOriginUrl,
    name: parts[0].slice(0, eqIdx).trim(),
    value: parts[0].slice(eqIdx + 1).trim(),
    path: '/',
    httpOnly: false,
    secure: false,
    sameSite: 'unspecified',
  };

  for (let i = 1; i < parts.length; i += 1) {
    const seg = parts[i];
    const idx = seg.indexOf('=');
    const key = (idx === -1 ? seg : seg.slice(0, idx)).trim().toLowerCase();
    const val = idx === -1 ? '' : seg.slice(idx + 1).trim();

    if (key === 'path' && val) details.path = val;
    else if (key === 'domain' && val) details.domain = val;
    else if (key === 'httponly') details.httpOnly = true;
    else if (key === 'secure') details.secure = true;
    else if (key === 'max-age') {
      const sec = Number(val);
      if (Number.isFinite(sec)) details.expirationDate = Math.floor(Date.now() / 1000) + sec;
    } else if (key === 'expires' && !details.expirationDate) {
      const ts = Date.parse(val);
      if (Number.isFinite(ts)) details.expirationDate = Math.floor(ts / 1000);
    } else if (key === 'samesite') {
      const ss = val.toLowerCase();
      if (ss === 'lax' || ss === 'strict') details.sameSite = ss;
      else if (ss === 'none') details.sameSite = 'no_restriction';
    }
  }
  return details;
}

async function syncSetCookiesToSession(ses, requestUrl, setCookieList) {
  if (!ses || !ses.cookies || typeof ses.cookies.set !== 'function') return;
  const list = Array.isArray(setCookieList)
    ? setCookieList
    : (typeof setCookieList === 'string' ? [setCookieList] : []);
  if (!list.length) return;

  const u = new URL(requestUrl);
  const baseUrl = `${u.protocol}//${u.host}/`;

  for (const raw of list) {
    const parsed = parseSetCookieHeader(raw, baseUrl);
    if (!parsed) continue;
    try {
      await ses.cookies.set(parsed);
    } catch {
      // Ignore malformed cookie sync errors; header is still forwarded.
    }
  }
}

async function buildLoopbackHeaders(request, u, ses, routerPort) {
  const out = {};
  if (request.headers && typeof request.headers.forEach === 'function') {
    request.headers.forEach((value, key) => {
      const lower = String(key).toLowerCase();
      if (HOP_BY_HOP_REQ.has(lower)) return;
      out[lower] = value;
    });
  }

  out.host = u.host;
  out['accept-encoding'] = 'identity';

  if (!out.cookie && ses && ses.cookies && typeof ses.cookies.get === 'function') {
    try {
      const cookies = await ses.cookies.get({ url: request.url });
      if (Array.isArray(cookies) && cookies.length > 0) {
        out.cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
      }
    } catch {}
  }

  const targetPort = Number(u.port || 80);
  const isAgavaRouter = routerPort !== null && routerPort !== undefined && Number.isFinite(Number(routerPort)) && Number(routerPort) > 0 && targetPort === Number(routerPort);
  if (isAgavaRouter) return out;

  const method = String(request.method || 'GET').toUpperCase();
  const accept = String(out.accept || '');
  const isDocumentNav =
    request.destination === 'document' ||
    (method === 'GET' && accept.includes('text/html') && !out['x-csrf-token']);

  const originUrl = `${u.protocol}//${u.host}`;

  if (isDocumentNav) {
    out['sec-fetch-site'] = out['sec-fetch-site'] || 'none';
    out['sec-fetch-mode'] = out['sec-fetch-mode'] || 'navigate';
    out['sec-fetch-dest'] = out['sec-fetch-dest'] || 'document';
    return out;
  }

  if (!out.referer) out.referer = `${originUrl}/`;
  if (!out.origin && ((method !== 'GET' && method !== 'HEAD') || request.mode === 'cors')) {
    out.origin = originUrl;
  }
  if (!out['sec-fetch-site'] || out['sec-fetch-site'] === 'none') {
    out['sec-fetch-site'] = 'same-origin';
  }
  if (method !== 'GET' && method !== 'HEAD') {
    out['sec-fetch-mode'] = 'cors';
    out['sec-fetch-dest'] = out['sec-fetch-dest'] || 'empty';
  } else {
    if (!out['sec-fetch-mode']) out['sec-fetch-mode'] = 'cors';
    if (!out['sec-fetch-dest']) out['sec-fetch-dest'] = 'empty';
  }

  return out;
}

function passthroughLoopback(request, u, { ses, routerPort, httpModule = http } = {}) {
  return new Promise((resolve) => {
    (async () => {
      const method = String(request.method || 'GET').toUpperCase();
      const headers = await buildLoopbackHeaders(request, u, ses, routerPort);

      let settled = false;
      let upstreamResRef = null;

      const finish = (response) => {
        if (settled) return;
        settled = true;
        resolve(response);
      };

      const req = httpModule.request({
        hostname: u.hostname === 'localhost' ? '127.0.0.1' : u.hostname.replace(/^\[|\]$/g, ''),
        port: Number(u.port || 80),
        path: `${u.pathname}${u.search}`,
        method,
        headers,
        agent: false,
      });

      const signal = request.signal;
      const onAbort = () => {
        if (!req.destroyed) req.destroy();
        if (upstreamResRef && !upstreamResRef.destroyed) upstreamResRef.destroy();
        finish(new Response('Request aborted', { status: 499 }));
      };

      const cleanupAbort = () => {
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
      };

      if (signal) {
        if (signal.aborted) {
          onAbort();
          cleanupAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      req.on('error', (err) => {
        cleanupAbort();
        finish(new Response(`Upstream loopback error: ${err.message}`, {
          status: 502,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        }));
      });

      req.on('response', async (upstreamRes) => {
        upstreamResRef = upstreamRes;
        upstreamRes.on('error', () => cleanupAbort());
        upstreamRes.once('end', cleanupAbort);
        upstreamRes.once('close', cleanupAbort);

        const status = upstreamRes.statusCode || 502;
        await syncSetCookiesToSession(ses, request.url, upstreamRes.headers['set-cookie']);

        const responseHeaders = new Headers();
        for (const [k, v] of Object.entries(upstreamRes.headers)) {
          if (v === undefined) continue;
          const lower = k.toLowerCase();
          if (HOP_BY_HOP_RES.has(lower)) continue;
          if (Array.isArray(v)) {
            for (const item of v) responseHeaders.append(k, String(item));
          } else {
            responseHeaders.set(k, String(v));
          }
        }

        const isNullBody = NULL_BODY_STATUSES.has(status) || method === 'HEAD';
        if (isNullBody) {
          upstreamRes.resume();
          cleanupAbort();
          finish(new Response(null, { status, headers: responseHeaders }));
          return;
        }

        const webStream = Readable.toWeb(upstreamRes);
        finish(new Response(webStream, { status, headers: responseHeaders }));
      });

      if (request.body && method !== 'GET' && method !== 'HEAD') {
        try {
          const nodeBody = Readable.fromWeb(request.body);
          nodeBody.on('error', (err) => {
            if (!req.destroyed) req.destroy(err);
          });
          nodeBody.pipe(req);
        } catch (err) {
          if (!req.destroyed) req.destroy(err);
        }
      } else {
        req.end();
      }
    })().catch((err) => {
      resolve(new Response(`Passthrough failure: ${err.message}`, {
        status: 502,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      }));
    });
  });
}

function requestRouterViaHttp(opts, method, subPath, bodyBuffer, timeoutMs) {
  return new Promise((resolve, reject) => {
    const port = opts.port;
    const token = opts.token || '';
    const headers = method === 'GET'
      ? { 'Accept': 'application/json', 'Connection': 'close' }
      : {
          'Content-Type': 'application/json',
          'Content-Length': bodyBuffer ? bodyBuffer.length : 0,
          'Connection': 'close',
        };

    const req = http.request({
      hostname: '127.0.0.1',
      port,
      method,
      path: '/agava-hub/' + encodeURIComponent(token) + '/' + subPath,
      headers,
      agent: false,
      timeout: timeoutMs || DEFAULT_PROXY_TIMEOUT_MS,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(Buffer.from(c)));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve(new Response(buf, {
          status: res.statusCode || 502,
          headers: { ...JSON_HEADERS },
        }));
      });
      res.on('error', reject);
    });

    req.on('timeout', () => {
      req.destroy(Object.assign(new Error('router timeout'), { code: 'ETIMEDOUT' }));
    });
    req.on('error', reject);

    if (method !== 'GET' && bodyBuffer && bodyBuffer.length > 0) req.write(bodyBuffer);
    req.end();
  });
}

function resolveRouterEndpoint(options) {
  if (typeof options.getRouterTarget === 'function') {
    const target = options.getRouterTarget();
    if (target && Number.isFinite(Number(target.port)) && Number(target.port) > 0) {
      return { port: Number(target.port), token: target.token != null ? String(target.token) : '' };
    }
    return null;
  }
  if (typeof options.routerUrl === 'string' && options.routerUrl) {
    const ru = new URL(options.routerUrl);
    const port = Number(ru.port || (ru.protocol === 'https:' ? 443 : 80));
    const token = typeof options.getTriggerToken === 'function' ? String(options.getTriggerToken() || '') : '';
    if (Number.isFinite(port) && port > 0) return { port, token };
  }
  return null;
}

function resolveActiveHubPort(options) {
  if (typeof options.getActiveHubPort === 'function') {
    try {
      const port = Number(options.getActiveHubPort());
      return Number.isInteger(port) && port > 0 && port <= 65535 ? port : 0;
    } catch {
      return 0;
    }
  }
  return 0;
}

/**
 * Installs a strictly Hub-LS-scoped bundle patcher + same-origin proxy on an Electron session.
 * When `options.getActiveHubPort()` returns a valid port (> 0), ONLY requests targeting that
 * exact loopback port are intercepted or routed through `passthroughLoopback`; all other
 * loopback ports (dev servers, OAuth callbacks, sidecar plugins, AGAVA router) pass straight
 * through untouched via `net.fetch(..., { bypassCustomProtocolHandlers: true })`.
 */
function installHubBundlePatcher(options = {}) {
  options = options || {};

  let electronMod = options.electron || null;
  if (!electronMod && !options.session) {
    try { electronMod = require('electron'); } catch { /* non-Electron unit test env */ }
  }

  const session = options.session
    || (electronMod && electronMod.session && electronMod.session.defaultSession);

  if (!session || !session.protocol || typeof session.protocol.handle !== 'function') {
    setLastPatchStatus({ menu: 'fallback', contextUsage: 'fallback' }, 'no-session-protocol');
    return { installed: false, reason: 'no-session-protocol', getPatchStatus };
  }

  if (session.__agavaHubPatcher && session.__agavaHubPatcher.installed) {
    return session.__agavaHubPatcher;
  }

  if (typeof session.protocol.isProtocolHandled === 'function') {
    let already = false;
    try { already = Boolean(session.protocol.isProtocolHandled('http')); } catch { already = false; }
    if (already) {
      setLastPatchStatus({ menu: 'fallback', contextUsage: lastPatchStatus.contextUsage }, 'http-already-handled');
      safeLog(options.log, 'Hub http protocol already handled; skipping interception.');
      return { installed: false, reason: 'http-already-handled', getPatchStatus };
    }
  }

  const netObj = options.net || options.electron?.net || electronMod?.net || null;

  function passthrough(request) {
    if (netObj && typeof netObj.fetch === 'function') {
      return netObj.fetch(request, { bypassCustomProtocolHandlers: true });
    }
    return fetch(request);
  }

  const state = {
    installed: true,
    memCache: new Map(),
    memCacheKey: null,
    lastPatchStatus: getPatchStatus(),
  };

  const mainJsHandler = createMainJsHandler(options, state);
  const proxyTimeoutMs = options.proxyTimeoutMs || DEFAULT_PROXY_TIMEOUT_MS;
  const effectiveCacheDir = options.cacheDir || path.join(os.tmpdir(), 'agava-hub-bundle-cache');
  pruneStaleDiskCache(effectiveCacheDir);

  function currentRouterPort() {
    if (options.routerPort !== undefined && options.routerPort !== null && Number(options.routerPort) > 0) {
      return Number(options.routerPort);
    }
    try {
      const ep = resolveRouterEndpoint(options);
      return ep && Number(ep.port) > 0 ? Number(ep.port) : null;
    } catch {
      return null;
    }
  }

  function loopbackFallback(request, u) {
    return passthroughLoopback(request, u, { ses: session, routerPort: currentRouterPort() });
  }

  async function handler(request) {
    let u;
    try {
      u = new URL(request.url);
    } catch {
      return passthrough(request);
    }

    if (!isLoopbackHost(u.hostname)) {
      return passthrough(request);
    }

    const reqPort = Number(u.port || 80);
    const activePort = resolveActiveHubPort(options);
    const rPort = currentRouterPort();

    // Never intercept or alter headers on unrelated loopback ports (dev servers, OAuth callbacks, router, sidecars).
    if (rPort && reqPort === rPort) {
      return passthrough(request);
    }
    if (activePort > 0 && reqPort !== activePort) {
      return passthrough(request);
    }

    const method = String(request.method || 'GET').toUpperCase();

    if (u.pathname === '/__agava_hub__/state' && method === 'GET') {
      if (!isAllowedHubOrigin(request, u)) {
        return jsonResponse({ ok: false, error: 'forbidden origin' }, 403);
      }
      try {
        const endpoint = resolveRouterEndpoint(options);
        if (!endpoint) return jsonResponse({ ok: false, error: 'agava unavailable' }, 502);
        return await requestRouterViaHttp(endpoint, 'GET', 'state', null, proxyTimeoutMs);
      } catch (err) {
        safeLog(options.log, 'state proxy failed: ' + sanitizeError(err));
        return jsonResponse({ ok: false, error: 'agava unavailable' }, 502);
      }
    }

    if (u.pathname === '/__agava_hub__/usage' && method === 'GET') {
      if (!isAllowedHubOrigin(request, u)) {
        return jsonResponse({ ok: false, error: 'forbidden origin' }, 403);
      }
      try {
        const endpoint = resolveRouterEndpoint(options);
        if (!endpoint) return jsonResponse({ ok: false, error: 'agava unavailable' }, 502);
        const convId = u.searchParams.get('conversationId') || '';
        const query = convId ? `?conversationId=${encodeURIComponent(convId.slice(0, 128))}` : '';
        return await requestRouterViaHttp(endpoint, 'GET', `usage${query}`, null, proxyTimeoutMs);
      } catch (err) {
        safeLog(options.log, 'usage proxy failed: ' + sanitizeError(err));
        return jsonResponse({ ok: false, error: 'agava unavailable' }, 502);
      }
    }

    if (u.pathname === '/__agava_hub__/chat-stats' && method === 'GET') {
      if (!isAllowedHubOrigin(request, u)) {
        return jsonResponse({ ok: false, error: 'forbidden origin' }, 403);
      }
      try {
        const endpoint = resolveRouterEndpoint(options);
        if (!endpoint) return jsonResponse({ ok: false, error: 'agava unavailable' }, 502);
        const convId = u.searchParams.get('conversationId') || u.searchParams.get('chatId') || '';
        const query = convId ? `?conversationId=${encodeURIComponent(convId.slice(0, 128))}` : '';
        return await requestRouterViaHttp(endpoint, 'GET', `chat-stats${query}`, null, proxyTimeoutMs);
      } catch (err) {
        safeLog(options.log, 'chat-stats proxy failed: ' + sanitizeError(err));
        return jsonResponse({ ok: false, error: 'agava unavailable' }, 502);
      }
    }

    if ((u.pathname === '/__agava_hub__/gemini-web/status' || u.pathname === '/__agava_hub__/gemini-web/scan' || u.pathname === '/__agava_hub__/gemini-web/safety') && method === 'GET') {
      if (!isAllowedHubOrigin(request, u)) {
        return jsonResponse({ ok: false, error: 'forbidden origin' }, 403);
      }
      try {
        const endpoint = resolveRouterEndpoint(options);
        if (!endpoint) return jsonResponse({ ok: false, error: 'agava unavailable' }, 502);
        return await requestRouterViaHttp(endpoint, 'GET', u.pathname.replace('/__agava_hub__/', ''), null, 15000);
      } catch (err) {
        safeLog(options.log, 'gemini-web GET proxy failed: ' + sanitizeError(err));
        return jsonResponse({ ok: false, error: 'agava unavailable' }, 502);
      }
    }

    const HUB_POST_ROUTES = {
      '/__agava_hub__/orchestrator': 'orchestrator',
      '/__agava_hub__/mode': 'mode',
      '/__agava_hub__/model-settings': 'model-settings',
      '/__agava_hub__/active-models': 'active-models',
      '/__agava_hub__/ui-settings': 'ui-settings',
      '/__agava_hub__/chat-quota': 'chat-quota',
      '/__agava_hub__/active-chat': 'active-chat',
      '/__agava_hub__/chat-deleted': 'chat-deleted',
      '/__agava_hub__/chat-sync': 'chat-sync',
      '/__agava_hub__/pick-browser': 'pick-browser',
      '/__agava_hub__/gemini-web/sync-models': 'gemini-web/sync-models',
      '/__agava_hub__/gemini-web/usage/refresh': 'gemini-web/usage/refresh',
      '/__agava_hub__/gemini-web/action': 'gemini-web/action',
      '/__agava_hub__/gemini-web/safety/reset-breaker': 'gemini-web/safety/reset-breaker',
      '/__agava_hub__/gemini-web/safety/reset-counters': 'gemini-web/safety/reset-counters',
    };
    if (HUB_POST_ROUTES[u.pathname] && method === 'POST') {
      if (!isAllowedHubOrigin(request, u)) {
        return jsonResponse({ ok: false, error: 'forbidden origin' }, 403);
      }
      let bodyBuffer;
      try {
        const arr = await request.arrayBuffer();
        if (arr.byteLength > MAX_ORCHESTRATOR_BODY_BYTES) {
          return jsonResponse({ ok: false, error: 'payload too large' }, 413);
        }
        bodyBuffer = Buffer.from(arr);
      } catch {
        return jsonResponse({ ok: false, error: 'invalid body' }, 400);
      }

      try {
        const endpoint = resolveRouterEndpoint(options);
        if (!endpoint) return jsonResponse({ ok: false, error: 'agava unavailable' }, 502);
        const routeTimeout = u.pathname === '/__agava_hub__/pick-browser' ? 120000
          : (u.pathname.startsWith('/__agava_hub__/gemini-web/safety/') ? 15000
            : (u.pathname.startsWith('/__agava_hub__/gemini-web/') ? 45000 : proxyTimeoutMs));
        return await requestRouterViaHttp(endpoint, 'POST', HUB_POST_ROUTES[u.pathname], bodyBuffer, routeTimeout);
      } catch (err) {
        safeLog(options.log, 'orchestrator proxy failed: ' + sanitizeError(err));
        return jsonResponse({ ok: false, error: 'agava unavailable' }, 502);
      }
    }

    if (u.pathname === '/main.js' && method === 'GET') {
      try {
        return await mainJsHandler(u);
      } catch (err) {
        safeLog(options.log, 'main.js handler passthrough on error: ' + sanitizeError(err));
        return loopbackFallback(request, u);
      }
    }

    return loopbackFallback(request, u);
  }

  try {
    session.protocol.handle('http', handler);
  } catch (err) {
    setLastPatchStatus({ menu: 'fallback', contextUsage: lastPatchStatus.contextUsage }, 'protocol-handle-error');
    safeLog(options.log, 'protocol.handle("http") failed: ' + sanitizeError(err));
    return { installed: false, reason: 'protocol-handle-failed', getPatchStatus };
  }

  state.getPatchStatus = () => ({ ...lastPatchStatus });
  state.invalidateCache = () => {
    state.memCache.clear();
    state.memCacheKey = null;
    clearDiskCache(effectiveCacheDir);
  };
  state.dispose = () => {
    try {
      if (typeof session.protocol.unhandle === 'function') session.protocol.unhandle('http');
    } catch {
      // Ignore unhandle errors.
    }
    state.memCache.clear();
    state.memCacheKey = null;
    if (session.__agavaHubPatcher === state) {
      try { delete session.__agavaHubPatcher; } catch { session.__agavaHubPatcher = null; }
    }
  };

  session.__agavaHubPatcher = state;
  return state;
}

module.exports = {
  patchHubMainJs,
  patchHubMainJsDetailed,
  installHubBundlePatcher,
  passthroughLoopback,
  buildLoopbackHeaders,
  buildCacheKey,
  isLoopbackHost,
  isAllowedHubOrigin,
  parseSetCookieHeader,
  syncSetCookiesToSession,
  getPatchStatus,
  getLastPatchStatus,
  CACHE_FORMAT_VERSION,
  PATCHER_SOURCE_HASH,
  PATCHER_SOURCE_FILES,
};
