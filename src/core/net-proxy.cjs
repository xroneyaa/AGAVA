'use strict';

const net = require('node:net');
const tls = require('node:tls');
const http = require('node:http');
const https = require('node:https');

// Shared proxy primitives for the dedicated Antigravity proxy and per-profile
// provider routing. Supported schemes: http, https, socks5, socks5h.
const DEFAULT_PORTS = Object.freeze({
  'http:': 80,
  'https:': 443,
  'socks5:': 1080,
  'socks5h:': 1080,
});
const SUPPORTED_PROTOCOLS = Object.freeze(['http:', 'https:', 'socks5:', 'socks5h:']);
const LOOPBACK_NO_PROXY = '127.0.0.1,localhost,::1';

function formatHostPort(hostname, port, protocol) {
  const host = hostname.includes(':') && !hostname.startsWith('[') ? `[${hostname}]` : hostname;
  const defaultPort = DEFAULT_PORTS[protocol] ?? 80;
  return Number(port) === defaultPort ? host : `${host}:${port}`;
}

function decodeUserInfo(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

function parseProxyUrl(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new Error('Proxy URL must be a string.');
  const original = value.trim();
  if (!original) return null;
  if (original.length > 2048) throw new Error('Proxy URL is too long.');
  if (/[\x00-\x20\x7f]/.test(original)) throw new Error('Proxy URL contains invalid characters.');
  if (original.endsWith('?') || original.endsWith('#')) throw new Error('Proxy URL must not contain a path, query, or fragment.');
  const raw = /^[a-z][a-z0-9+.-]*:\/\//i.test(original) ? original : `http://${original}`;
  let url;
  try { url = new URL(raw); } catch { throw new Error('Invalid proxy URL.'); }
  const protocol = url.protocol.toLowerCase();
  if (!SUPPORTED_PROTOCOLS.includes(protocol)) {
    throw new Error('Proxy URL must use http://, https://, socks5:// or socks5h://.');
  }
  if (!url.hostname) throw new Error('Proxy host is required.');
  if (url.search || url.hash || (url.pathname && url.pathname !== '/')) {
    throw new Error('Proxy URL must not contain a path, query, or fragment.');
  }
  const port = url.port ? Number(url.port) : DEFAULT_PORTS[protocol];
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Proxy port is invalid.');
  let hostname = url.hostname;
  if (hostname.startsWith('[') && hostname.endsWith(']')) hostname = hostname.slice(1, -1);
  if (!hostname || /[\s/\\@?#]/.test(hostname)) throw new Error('Proxy host is invalid.');
  const username = decodeUserInfo(url.username || '');
  const password = decodeUserInfo(url.password || '');
  const hasAuth = Boolean(url.username || url.password);
  const authorization = hasAuth ? `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}` : '';
  const host = url.port
    ? `${hostname.includes(':') && !hostname.startsWith('[') ? `[${hostname}]` : hostname}:${port}`
    : formatHostPort(hostname, port, protocol);
  const credentials = hasAuth
    ? `${url.username ? encodeURIComponent(username) : ''}${url.password ? `:${encodeURIComponent(password)}` : ''}@`
    : '';
  const redactCredentials = hasAuth ? '***@' : '';
  return {
    protocol,
    hostname,
    host,
    port,
    username,
    password,
    authorization,
    url: `${protocol}//${credentials}${host}`,
    redacted: `${protocol}//${redactCredentials}${host}`,
  };
}

function normalizeProxyUrl(value) {
  const parsed = parseProxyUrl(value);
  return parsed ? parsed.url : '';
}

function normalizeProxyUrlSafe(value) {
  try { return normalizeProxyUrl(value); } catch { return ''; }
}

function redactProxyUrl(value) {
  try {
    const parsed = parseProxyUrl(value);
    return parsed ? parsed.redacted : '';
  } catch { return ''; }
}

function isSocksProxy(parsed) {
  return Boolean(parsed && (parsed.protocol === 'socks5:' || parsed.protocol === 'socks5h:'));
}

function ipv6ToBuffer(address) {
  let input = String(address || '').split('%')[0];
  if (!input) return null;
  let ipv4Tail = null;
  const lastColon = input.lastIndexOf(':');
  if (input.includes('.') && lastColon >= 0) {
    const v4 = input.slice(lastColon + 1);
    if (!net.isIPv4(v4)) return null;
    ipv4Tail = v4.split('.').map(Number);
    input = input.slice(0, lastColon);
  }
  const halves = input.split('::');
  if (halves.length > 2) return null;
  const parse = part => {
    if (!part) return [];
    const items = part.split(':');
    if (items.some(item => !/^[0-9a-f]{1,4}$/i.test(item))) return null;
    return items.map(item => parseInt(item, 16));
  };
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  if (!head || !tail) return null;
  let groups;
  if (halves.length === 2) {
    const missing = 8 - head.length - tail.length - (ipv4Tail ? 2 : 0);
    if (missing < 0) return null;
    groups = [...head, ...Array(missing).fill(0), ...tail];
  } else {
    groups = head;
  }
  if (ipv4Tail) {
    groups = [...groups, (ipv4Tail[0] << 8) | ipv4Tail[1], (ipv4Tail[2] << 8) | ipv4Tail[3]];
  }
  if (groups.length !== 8 || groups.some(group => !Number.isInteger(group) || group < 0 || group > 0xffff)) return null;
  const buffer = Buffer.alloc(16);
  groups.forEach((group, index) => buffer.writeUInt16BE(group, index * 2));
  return buffer;
}

function buildSocks5ConnectRequest(host, port) {
  let address;
  if (net.isIPv4(host)) {
    address = Buffer.from([0x01, ...host.split('.').map(Number)]);
  } else if (net.isIPv6(host)) {
    const bytes = ipv6ToBuffer(host);
    if (bytes) address = Buffer.concat([Buffer.from([0x04]), bytes]);
  }
  if (!address) {
    const name = Buffer.from(String(host), 'utf8');
    if (!name.length || name.length > 255) throw new Error('SOCKS5 target host is invalid.');
    address = Buffer.concat([Buffer.from([0x03, name.length]), name]);
  }
  const portBytes = Buffer.alloc(2);
  portBytes.writeUInt16BE(port, 0);
  return Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), address, portBytes]);
}

function proxyBlockedError(message, probeCode, cause) {
  const error = new Error(message || 'Dedicated proxy is unavailable.');
  error.code = 'EPROXYUNAVAILABLE';
  if (probeCode) error.probeCode = probeCode;
  if (cause) error.cause = cause;
  return error;
}

function socks5Connect(parsedProxy, host, port, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 15000;
  return new Promise((resolve, reject) => {
    let settled = false;
    let stage = 'greeting';
    let buffer = Buffer.alloc(0);
    const socket = net.createConnection({ host: parsedProxy.hostname, port: parsedProxy.port });
    socket.setNoDelay(true);
    const finish = (error, connected) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
      if (error) {
        socket.destroy();
        reject(error);
      } else {
        resolve(connected);
      }
    };
    const timer = setTimeout(() => finish(proxyBlockedError('Proxy connection timed out.', 'timeout')), timeoutMs);
    timer.unref?.();
    const onError = error => {
      const code = error && ['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EACCES'].includes(error.code)
        ? 'unreachable' : 'closed';
      finish(proxyBlockedError('Dedicated proxy is unavailable.', code, error));
    };
    const onClose = () => finish(proxyBlockedError('Dedicated proxy closed the connection.', 'closed'));
    const sendCredentials = () => {
      const user = Buffer.from(parsedProxy.username || '', 'utf8');
      const pass = Buffer.from(parsedProxy.password || '', 'utf8');
      if (user.length > 255 || pass.length > 255) {
        finish(proxyBlockedError('SOCKS5 proxy credentials are too long.', 'auth'));
        return;
      }
      stage = 'auth';
      socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
    };
    const sendConnect = () => {
      let request;
      try { request = buildSocks5ConnectRequest(host, Number(port)); }
      catch (error) { finish(proxyBlockedError(error.message, 'socks', error)); return; }
      stage = 'connect';
      socket.write(request);
    };
    const processBuffer = () => {
      if (stage === 'greeting') {
        if (buffer.length < 2) return;
        if (buffer[0] !== 0x05) { finish(proxyBlockedError('The proxy is not a valid SOCKS5 server.', 'socks')); return; }
        const method = buffer[1];
        buffer = buffer.subarray(2);
        if (method === 0x00) sendConnect();
        else if (method === 0x02) {
          if (!parsedProxy.username && !parsedProxy.password) {
            finish(proxyBlockedError('SOCKS5 proxy requires authentication.', 'auth'));
            return;
          }
          sendCredentials();
        } else {
          finish(proxyBlockedError('SOCKS5 proxy rejected the offered authentication methods.', 'auth'));
          return;
        }
      }
      if (stage === 'auth') {
        if (buffer.length < 2) return;
        if (buffer[0] !== 0x01 || buffer[1] !== 0x00) {
          finish(proxyBlockedError('SOCKS5 proxy authentication failed.', 'auth'));
          return;
        }
        buffer = buffer.subarray(2);
        sendConnect();
      }
      if (stage === 'connect') {
        if (buffer.length < 4) return;
        if (buffer[0] !== 0x05) { finish(proxyBlockedError('The proxy is not a valid SOCKS5 server.', 'socks')); return; }
        const reply = buffer[1];
        const atyp = buffer[3];
        let addressLength;
        if (atyp === 0x01) addressLength = 4;
        else if (atyp === 0x04) addressLength = 16;
        else if (atyp === 0x03) {
          if (buffer.length < 5) return;
          addressLength = 1 + buffer[4];
        } else {
          finish(proxyBlockedError('SOCKS5 proxy sent an invalid reply.', 'socks'));
          return;
        }
        const total = 4 + addressLength + 2;
        if (buffer.length < total) return;
        if (reply !== 0x00) {
          finish(proxyBlockedError(`SOCKS5 proxy could not connect to the target (code ${reply}).`, 'socks'));
          return;
        }
        const extra = buffer.subarray(total);
        if (extra.length) socket.unshift(extra);
        finish(null, socket);
      }
    };
    const onData = chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > 32768) { finish(proxyBlockedError('SOCKS5 proxy sent an oversized handshake.', 'socks')); return; }
      processBuffer();
    };
    socket.once('connect', () => {
      const methods = parsedProxy.username || parsedProxy.password ? [0x00, 0x02] : [0x00];
      socket.write(Buffer.from([0x05, methods.length, ...methods]));
    });
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
  });
}

function matchesNoProxy(host, noProxy) {
  if (!noProxy) return false;
  const target = String(host || '').replace(/^\[|\]$/g, '').toLowerCase();
  return String(noProxy).split(',').map(item => item.trim().toLowerCase().replace(/^\[|\]$/g, '')).some(entry => {
    if (!entry) return false;
    if (entry === '*') return true;
    if (entry === target) return true;
    if (entry.startsWith('.')) return target.endsWith(entry);
    return target.endsWith(`.${entry}`);
  });
}

function tlsServername(options, fallbackHost) {
  const rawHost = (options && options.servername) || (options && options.host) || fallbackHost;
  if (!rawHost) return undefined;
  const host = String(rawHost).replace(/^\[|\]$/g, '');
  if (!host || net.isIP(host) !== 0) return undefined;
  return host;
}

function connectDirectThenTls(host, port, options, cb) {
  const raw = net.createConnection({ host, port });
  raw.setNoDelay(true);
  raw.once('error', error => cb(error));
  raw.once('connect', () => {
    const servername = tlsServername(options, host);
    const tlsOptions = {
      socket: raw,
      rejectUnauthorized: options.rejectUnauthorized !== false,
      ALPNProtocols: ['http/1.1'],
    };
    if (servername) tlsOptions.servername = servername;
    const secure = tls.connect(tlsOptions);
    secure.once('secureConnect', () => cb(null, secure));
    secure.once('error', error => cb(error));
  });
}

class Socks5HttpAgent extends http.Agent {
  constructor(parsed, options = {}) {
    super({ keepAlive: false });
    this._proxy = parsed;
    this._noProxy = options.noProxy || '';
    this._timeoutMs = options.timeoutMs;
  }

  createConnection(options, callback) {
    const host = options.host || 'localhost';
    const port = Number(options.port) || 80;
    if (matchesNoProxy(host, this._noProxy)) {
      const socket = net.createConnection({ host, port });
      socket.once('connect', () => callback(null, socket));
      socket.once('error', error => callback(error));
      return undefined;
    }
    socks5Connect(this._proxy, host, port, { timeoutMs: this._timeoutMs }).then(
      socket => callback(null, socket),
      error => callback(error),
    );
    return undefined;
  }
}

class Socks5HttpsAgent extends https.Agent {
  constructor(parsed, options = {}) {
    super({ keepAlive: false });
    this._proxy = parsed;
    this._noProxy = options.noProxy || '';
    this._timeoutMs = options.timeoutMs;
  }

  createConnection(options, callback) {
    const host = options.host || 'localhost';
    const port = Number(options.port) || 443;
    const secure = raw => {
      const servername = tlsServername(options, host);
      const tlsOptions = {
        socket: raw,
        rejectUnauthorized: options.rejectUnauthorized !== false,
        ALPNProtocols: ['http/1.1'],
      };
      if (servername) tlsOptions.servername = servername;
      const socket = tls.connect(tlsOptions);
      socket.once('secureConnect', () => callback(null, socket));
      socket.once('error', error => { socket.destroy(); callback(error); });
    };
    if (matchesNoProxy(host, this._noProxy)) {
      connectDirectThenTls(host, port, options, callback);
      return undefined;
    }
    socks5Connect(this._proxy, host, port, { timeoutMs: this._timeoutMs }).then(secure, error => callback(error));
    return undefined;
  }
}

function createProxyAgents(proxyUrl, options = {}) {
  const parsed = parseProxyUrl(proxyUrl);
  if (!parsed) throw new Error('A proxy URL is required.');
  const noProxy = typeof options.noProxy === 'string' ? options.noProxy : LOOPBACK_NO_PROXY;
  const keepAlive = options.keepAlive !== false;
  if (isSocksProxy(parsed)) {
    return {
      'http:': new Socks5HttpAgent(parsed, { noProxy, timeoutMs: options.timeoutMs }),
      'https:': new Socks5HttpsAgent(parsed, { noProxy, timeoutMs: options.timeoutMs }),
    };
  }
  const proxyEnv = { HTTP_PROXY: parsed.url, HTTPS_PROXY: parsed.url, NO_PROXY: noProxy };
  return {
    'http:': new http.Agent({ keepAlive, proxyEnv }),
    'https:': new https.Agent({ keepAlive, proxyEnv }),
  };
}

function probeErrorResult(startedAt, protocol, errorCode, error, extra = {}) {
  return {
    ok: false,
    reachable: extra.reachable === true,
    latencyMs: Math.max(0, Date.now() - startedAt),
    protocol,
    statusCode: extra.statusCode ?? null,
    authenticated: extra.authenticated === true,
    errorCode,
    error,
  };
}

function probeProxy(value, options = {}) {
  return new Promise(resolve => {
    const startedAt = Date.now();
    let parsed;
    try { parsed = parseProxyUrl(value); }
    catch (error) {
      resolve({ ok: false, reachable: false, latencyMs: 0, protocol: null, statusCode: null,
        authenticated: false, errorCode: 'invalid', error: error.message });
      return;
    }
    if (!parsed) {
      resolve({ ok: false, reachable: false, latencyMs: 0, protocol: null, statusCode: null,
        authenticated: false, errorCode: 'invalid', error: 'Proxy URL is required.' });
      return;
    }
    const protocol = parsed.protocol.replace(':', '');
    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 5000;
    const targetHost = typeof options.targetHost === 'string' && options.targetHost.trim() ? options.targetHost.trim() : 'example.com';
    const targetPort = Number.isInteger(options.targetPort) && options.targetPort > 0 && options.targetPort <= 65535 ? options.targetPort : 443;
    const trace = options.trace !== false;
    const authenticated = Boolean(parsed.authorization);

    if (isSocksProxy(parsed)) {
      if (!trace) {
        const socket = net.createConnection({ host: parsed.hostname, port: parsed.port });
        socket.setNoDelay(true);
        let settled = false;
        const finish = result => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          socket.destroy();
          resolve(result);
        };
        const timer = setTimeout(() => finish(probeErrorResult(startedAt, protocol, 'timeout', 'Proxy probe timed out.', { authenticated })),
          timeoutMs);
        timer.unref?.();
        socket.once('connect', () => finish({ ok: true, reachable: true, latencyMs: Math.max(0, Date.now() - startedAt),
          protocol, statusCode: null, authenticated, errorCode: null, error: null }));
        socket.once('error', error => finish(probeErrorResult(startedAt, protocol,
          ['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH'].includes(error.code) ? 'unreachable' : 'closed',
          'Dedicated proxy is unavailable.', { reachable: false, authenticated })));
        return;
      }
      socks5Connect(parsed, targetHost, targetPort, { timeoutMs }).then(socket => {
        socket.destroy();
        resolve({ ok: true, reachable: true, latencyMs: Math.max(0, Date.now() - startedAt),
          protocol, statusCode: 200, authenticated, errorCode: null, error: null });
      }, error => {
        const code = error && error.probeCode ? error.probeCode : 'closed';
        const message = code === 'timeout' ? 'Proxy probe timed out.'
          : code === 'auth' ? 'Proxy authentication failed.'
            : code === 'socks' ? 'SOCKS5 proxy handshake failed.'
              : code === 'unreachable' ? 'Dedicated proxy is unavailable.' : 'Proxy closed the connection.';
        resolve(probeErrorResult(startedAt, protocol, code, message, { reachable: code !== 'unreachable', authenticated }));
      });
      return;
    }

    let settled = false;
    let reachable = false;
    let buffer = '';
    const socket = net.createConnection({ host: parsed.hostname, port: parsed.port });
    socket.setNoDelay(true);
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish(probeErrorResult(startedAt, protocol, 'timeout', 'Proxy probe timed out.',
      { reachable, authenticated })), timeoutMs);
    timer.unref?.();
    socket.once('connect', () => {
      reachable = true;
      if (!trace) {
        finish({ ok: true, reachable: true, latencyMs: Math.max(0, Date.now() - startedAt),
          protocol, statusCode: null, authenticated, errorCode: null, error: null });
        return;
      }
      const authority = `${targetHost.includes(':') && !targetHost.startsWith('[') ? `[${targetHost}]` : targetHost}:${targetPort}`;
      const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`, 'Proxy-Connection: Keep-Alive'];
      if (parsed.authorization) lines.push(`Proxy-Authorization: ${parsed.authorization}`);
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    });
    socket.on('data', chunk => {
      buffer += chunk.toString('latin1');
      if (buffer.length > 8192) buffer = buffer.slice(0, 8192);
      const lineEnd = buffer.indexOf('\r\n');
      if (lineEnd < 0) return;
      const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})(?:\s+(.*))?$/i.exec(buffer.slice(0, lineEnd));
      if (!match) {
        finish(probeErrorResult(startedAt, protocol, 'http', 'Proxy returned an invalid response.', { reachable, authenticated }));
        return;
      }
      const statusCode = Number(match[1]);
      if (statusCode >= 200 && statusCode < 300) {
        finish({ ok: true, reachable: true, latencyMs: Math.max(0, Date.now() - startedAt),
          protocol, statusCode, authenticated, errorCode: null, error: null });
      } else if (statusCode === 407) {
        finish(probeErrorResult(startedAt, protocol, 'auth', 'Proxy authentication required.', { reachable, statusCode, authenticated }));
      } else {
        finish(probeErrorResult(startedAt, protocol, 'http', `Proxy returned HTTP ${statusCode}.`, { reachable, statusCode, authenticated }));
      }
    });
    socket.once('error', error => {
      const code = error && ['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH'].includes(error.code)
        ? 'unreachable' : 'closed';
      finish(probeErrorResult(startedAt, protocol, code,
        code === 'unreachable' ? 'Dedicated proxy is unavailable.' : 'Proxy closed the connection.',
        { reachable, authenticated }));
    });
    socket.once('close', () => {
      if (!settled) finish(probeErrorResult(startedAt, protocol, 'closed', 'Proxy closed the connection.', { reachable, authenticated }));
    });
  });
}

module.exports = {
  DEFAULT_PORTS,
  SUPPORTED_PROTOCOLS,
  LOOPBACK_NO_PROXY,
  parseProxyUrl,
  normalizeProxyUrl,
  normalizeProxyUrlSafe,
  redactProxyUrl,
  isSocksProxy,
  socks5Connect,
  matchesNoProxy,
  tlsServername,
  Socks5HttpAgent,
  Socks5HttpsAgent,
  createProxyAgents,
  probeProxy,
};
