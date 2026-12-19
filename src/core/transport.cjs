'use strict';

const http = require('node:http');
const https = require('node:https');
const zlib = require('node:zlib');
const { StringDecoder } = require('node:string_decoder');
const { parseProxyUrl, isSocksProxy, createProxyAgents } = require('./net-proxy.cjs');

// Explicit per-request proxies must not leak ambient loopback exclusions while the
// ambient agents continue to keep loopback capability URLs direct.
const EXPLICIT_NO_PROXY = '';

// Node's native proxyEnv support preserves a user's existing HTTP(S)_PROXY
// routing without introducing another proxy implementation or changing globals.
const agents = {
  'http:': new http.Agent({ keepAlive: true, proxyEnv: process.env }),
  'https:': new https.Agent({ keepAlive: true, proxyEnv: process.env }),
};
const proxyAgents = new Map();
const socksAgents = new Map();
// Bridge-to-relay and local provider hops never traverse ambient proxies. This
// keeps capability path tokens and API credentials on the loopback interface.
const directAgents = {
  'http:': new http.Agent({ keepAlive: true, proxyEnv: {} }),
  'https:': new https.Agent({ keepAlive: true, proxyEnv: {} }),
};

function agentFor(protocol, proxy) {
  if (!proxy) return agents[protocol];
  let parsed = null;
  try { parsed = parseProxyUrl(proxy); } catch { parsed = null; }
  if (parsed && isSocksProxy(parsed)) {
    if (!socksAgents.has(parsed.url)) {
      // Explicit proxy routing must not inherit ambient loopback exclusions.
      socksAgents.set(parsed.url, createProxyAgents(parsed.url,
        { noProxy: '', keepAlive: false }));
    }
    return socksAgents.get(parsed.url)[protocol];
  }
  const key = `${protocol}|${proxy}`;
  if (!proxyAgents.has(key)) {
    const proxyEnv = { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: EXPLICIT_NO_PROXY };
    proxyAgents.set(key, protocol === 'https:'
      ? new https.Agent({ keepAlive: true, proxyEnv })
      : new http.Agent({ keepAlive: true, proxyEnv }));
  }
  return proxyAgents.get(key);
}

function request(url, options = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const client = target.protocol === 'https:' ? https : http;
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname);
    const agent = options.direct ? directAgents[target.protocol]
      : loopback && !options.proxy ? directAgents[target.protocol] : agentFor(target.protocol, options.proxy);
    const req = client.request(target, { method: options.method || 'POST', headers: options.headers,
      agent, signal: options.signal }, response => {
      // Node does not follow redirects: credentials never migrate to another origin.
      resolve(response);
    });
    req.setTimeout(options.timeoutMs || 180000, () => req.destroy(Object.assign(new Error('Upstream connection timed out.'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

function decodeStream(response) {
  const encoding = String(response.headers['content-encoding'] || 'identity').trim().toLowerCase();
  if (!encoding || encoding === 'identity') return response;
  const factories = { gzip: zlib.createGunzip, br: zlib.createBrotliDecompress, deflate: zlib.createInflate };
  const factory = Object.hasOwn(factories, encoding) ? factories[encoding] : undefined;
  if (!factory) {
    response.destroy();
    throw Object.assign(new Error('Provider response used an unsupported content encoding.'), { code: 'EPROVIDERENCODING' });
  }
  const decoded = factory();
  decoded.headers = { ...response.headers };
  delete decoded.headers['content-encoding'];
  delete decoded.headers['content-length'];
  decoded.statusCode = response.statusCode;
  // The consumers retain their decompressed JSON/event size bounds. Do not
  // buffer a whole compressed response or disconnect its abort/idle handling.
  let sourceFailed = false;
  decoded.on('error', error => { if (!sourceFailed) error.code = 'EPROVIDERENCODING'; });
  response.once('error', error => { sourceFailed = true; decoded.destroy(error); });
  response.once('aborted', () => { sourceFailed = true; decoded.destroy(Object.assign(new Error('Provider connection closed early.'), { code: 'ECONNRESET' })); });
  decoded.once('close', () => response.destroy());
  response.pipe(decoded);
  return decoded;
}

async function readLimited(stream, limit = 16 * 1024 * 1024) {
  const chunks = [];
  let length = 0;
  for await (const chunk of stream) {
    length += chunk.length;
    if (length > limit) { stream.destroy(); throw Object.assign(new Error('Response exceeds the bridge size limit.'), { code: 'EPROVIDERLIMIT' }); }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function parseEvent(event) {
  try { return JSON.parse(event); }
  catch { throw Object.assign(new Error('Provider stream returned invalid JSON.'), { code: 'EINVALIDPROVIDERJSON' }); }
}

async function* parseSSE(stream) {
  const decoder = new StringDecoder('utf8');
  const limit = 16 * 1024 * 1024;
  let buffer = '';
  let lines = [];
  let eventBytes = 0;
  let firstText = true;
  const tooLarge = () => { throw Object.assign(new Error('SSE event exceeds the bridge size limit.'), { code: 'EPROVIDERLIMIT' }); };
  const append = text => {
    if (firstText && text) { firstText = false; text = text.replace(/^\uFEFF/, ''); }
    buffer += text;
  };
  const consume = (line, separatorBytes = 0) => {
    eventBytes += Buffer.byteLength(line) + separatorBytes;
    if (eventBytes > limit) tooLarge();
    if (!line) {
      const event = lines.join('\n');
      lines = [];
      eventBytes = 0;
      return event;
    }
    if (line.startsWith('data:')) lines.push(line.slice(5).replace(/^ /, ''));
    return null;
  };
  function* drain(final = false) {
    let i;
    while ((i = buffer.search(/[\r\n]/)) >= 0) {
      // A CR at a chunk boundary may be the first half of CRLF. Wait for
      // its next byte instead of inventing an extra blank SSE event.
      if (!final && buffer[i] === '\r' && i === buffer.length - 1) break;
      const size = buffer[i] === '\r' && buffer[i + 1] === '\n' ? 2 : 1;
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + size);
      const event = consume(line, size);
      if (event && event !== '[DONE]') yield parseEvent(event);
    }
    if (eventBytes + Buffer.byteLength(buffer) > limit) tooLarge();
  }
  for await (const chunk of stream) {
    append(decoder.write(chunk));
    yield* drain();
  }
  append(decoder.end());
  yield* drain(true);
  if (buffer) consume(buffer);
  const tail = consume('');
  if (tail && tail !== '[DONE]') yield parseEvent(tail);
}

module.exports = { request, decodeStream, readLimited, parseSSE };
