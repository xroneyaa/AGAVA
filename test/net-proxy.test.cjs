'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const tls = require('node:tls');
const { once } = require('node:events');
const { EventEmitter } = require('node:events');
const {
  parseProxyUrl, normalizeProxyUrl, redactProxyUrl, probeProxy, tlsServername,
  Socks5HttpsAgent, createProxyAgents,
} = require('../src/core/net-proxy.cjs');

function socks5Server({ username, password } = {}) {
  return new Promise(resolve => {
    const sockets = new Set();
    const server = net.createServer(socket => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
      let buffer = Buffer.alloc(0);
      let stage = 'greeting';
      socket.on('data', chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        if (stage === 'greeting') {
          if (buffer.length < 2) return;
          const count = buffer[1];
          if (buffer.length < 2 + count) return;
          const methods = [...buffer.subarray(2, 2 + count)];
          buffer = buffer.subarray(2 + count);
          if (username || password) {
            if (!methods.includes(0x02)) { socket.write(Buffer.from([0x05, 0xff])); return; }
            stage = 'auth';
            socket.write(Buffer.from([0x05, 0x02]));
            processBuffer();
          } else {
            stage = 'connect';
            socket.write(Buffer.from([0x05, 0x00]));
            processBuffer();
          }
        }
        if (stage === 'auth') {
          if (buffer.length < 2) return;
          const ulen = buffer[1];
          if (buffer.length < 2 + ulen + 1) return;
          const user = buffer.subarray(2, 2 + ulen).toString('utf8');
          const plen = buffer[2 + ulen];
          if (buffer.length < 3 + ulen + plen) return;
          const pass = buffer.subarray(3 + ulen, 3 + ulen + plen).toString('utf8');
          buffer = buffer.subarray(3 + ulen + plen);
          const ok = user === (username || '') && pass === (password || '');
          socket.write(Buffer.from([0x01, ok ? 0x00 : 0x01]));
          if (!ok) { socket.end(); return; }
          stage = 'connect';
          processBuffer();
        }
        if (stage === 'connect') {
          if (buffer.length < 4) return;
          const atyp = buffer[3];
          let addrLen;
          if (atyp === 1) addrLen = 4;
          else if (atyp === 4) addrLen = 16;
          else if (atyp === 3) { if (buffer.length < 5) return; addrLen = 1 + buffer[4]; }
          else { socket.destroy(); return; }
          const total = 4 + addrLen + 2;
          if (buffer.length < total) return;
          socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          stage = 'open';
          buffer = Buffer.alloc(0);
        }
      });
      const processBuffer = () => {
        if (stage === 'greeting' && buffer.length >= 2) socket.emit('data', Buffer.alloc(0));
        if (stage === 'connect' && buffer.length >= 4) socket.emit('data', Buffer.alloc(0));
      };
    });
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      port: server.address().port,
      close: () => new Promise(done => { for (const socket of sockets) socket.destroy(); server.close(done); }),
    }));
  });
}

test('proxy URL normalization supports http, https, socks5 and socks5h with remote hosts and credentials', () => {
  assert.equal(normalizeProxyUrl('127.0.0.1:7890'), 'http://127.0.0.1:7890');
  assert.equal(normalizeProxyUrl('http://127.0.0.1:7890/'), 'http://127.0.0.1:7890');
  assert.equal(normalizeProxyUrl('socks5://user:pass@proxy.example:1080'), 'socks5://user:pass@proxy.example:1080');
  assert.equal(normalizeProxyUrl('socks5h://user:pass@proxy.example'), 'socks5h://user:pass@proxy.example');
  assert.equal(parseProxyUrl('socks5h://proxy.example').port, 1080);
  assert.equal(normalizeProxyUrl('http://user@proxy.example:8080'), 'http://user@proxy.example:8080');
  assert.equal(parseProxyUrl('socks5://127.0.0.1').port, 1080);
  assert.equal(redactProxyUrl('http://user:secret@proxy.example:8080'), 'http://***@proxy.example:8080');
  assert.equal(redactProxyUrl('socks5://user:secret@proxy.example:1080'), 'socks5://***@proxy.example:1080');
  assert.equal(redactProxyUrl('socks5://proxy.example:1080'), 'socks5://proxy.example:1080');
  for (const invalid of ['ftp://127.0.0.1:21', 'http://127.0.0.1:7890/path', 'http://127.0.0.1:7890?x=1',
    'http://127.0.0.1:7890#x', 'http://127.0.0.1:7890?', 'http://127.0.0.1:7890#', 'http://127.0.0.1:99999',
    'http://127.0.0.1:7890\r\nX: 1', 'socks5://:1080']) {
    assert.throws(() => parseProxyUrl(invalid), invalid);
  }
});

test('tlsServername passes domain names only and never IP literals', () => {
  assert.equal(tlsServername({ host: 'example.com' }), 'example.com');
  assert.equal(tlsServername({ servername: 'api.example.com', host: '127.0.0.1' }), 'api.example.com');
  assert.equal(tlsServername({ host: '127.0.0.1' }), undefined);
  assert.equal(tlsServername({ host: '127.0.0.1' }, '127.0.0.1'), undefined);
  assert.equal(tlsServername({ host: '::1' }), undefined);
  assert.equal(tlsServername({ host: '[::1]' }), undefined);
  assert.equal(tlsServername({ servername: '2001:db8::1', host: 'example.com' }), undefined);
  assert.equal(tlsServername({ host: '2001:db8::1' }), undefined);
});

test('Socks5HttpsAgent sends domain SNI and omits SNI for IPv4/IPv6 targets', async t => {
  const proxy = await socks5Server();
  t.after(() => proxy.close());
  const originalConnect = tls.connect;
  const captured = [];
  t.after(() => { tls.connect = originalConnect; });
  tls.connect = options => {
    captured.push({ ...options, socket: undefined });
    const fake = new EventEmitter();
    fake.destroy = () => {};
    process.nextTick(() => fake.emit('secureConnect'));
    return fake;
  };
  const agent = new Socks5HttpsAgent(parseProxyUrl(`socks5://127.0.0.1:${proxy.port}`), { noProxy: '', timeoutMs: 2000 });
  const connect = (host, port) => new Promise((resolve, reject) => {
    agent.createConnection({ host, port }, (error, socket) => error ? reject(error) : resolve(socket));
  });
  await connect('example.com', 443);
  await connect('127.0.0.1', 443);
  await connect('::1', 443);
  assert.equal(captured.length, 3);
  assert.equal(captured[0].servername, 'example.com');
  assert.equal(Object.hasOwn(captured[1], 'servername'), false);
  assert.equal(Object.hasOwn(captured[2], 'servername'), false);
});

test('probeProxy checks HTTP CONNECT and SOCKS5 proxies with latency and safe errors', async t => {
  let seenAuth = '';
  const httpProxy = net.createServer(socket => {
    socket.once('data', chunk => {
      const header = chunk.toString('latin1');
      const match = /Proxy-Authorization:\s*([^\r\n]+)/i.exec(header);
      if (match) seenAuth = match[1];
      socket.end('HTTP/1.1 200 Connection Established\r\n\r\n');
    });
  });
  httpProxy.listen(0, '127.0.0.1');
  await once(httpProxy, 'listening');
  t.after(() => new Promise(resolve => httpProxy.close(resolve)));
  const httpResult = await probeProxy(`http://user:pass@127.0.0.1:${httpProxy.address().port}`, { timeoutMs: 1000 });
  assert.equal(httpResult.ok, true);
  assert.equal(httpResult.protocol, 'http');
  assert.equal(httpResult.statusCode, 200);
  assert.equal(httpResult.authenticated, true);
  assert.ok(httpResult.latencyMs >= 0);
  assert.match(seenAuth, /^Basic /);

  const authProxy = await socks5Server({ username: 'user', password: 'pass' });
  t.after(() => authProxy.close());
  const socksOk = await probeProxy(`socks5://user:pass@127.0.0.1:${authProxy.port}`, { timeoutMs: 1000 });
  assert.equal(socksOk.ok, true);
  assert.equal(socksOk.protocol, 'socks5');
  assert.equal(socksOk.authenticated, true);
  const socksBadAuth = await probeProxy(`socks5://user:wrong@127.0.0.1:${authProxy.port}`, { timeoutMs: 1000 });
  assert.equal(socksBadAuth.ok, false);
  assert.equal(socksBadAuth.errorCode, 'auth');
  assert.doesNotMatch(JSON.stringify(socksBadAuth), /pass|wrong/);

  const invalid = await probeProxy('ftp://127.0.0.1:21');
  assert.equal(invalid.ok, false);
  assert.equal(invalid.errorCode, 'invalid');

  const temporary = net.createServer();
  temporary.listen(0, '127.0.0.1');
  await once(temporary, 'listening');
  const closedPort = temporary.address().port;
  await new Promise(resolve => temporary.close(resolve));
  const closed = await probeProxy(`http://127.0.0.1:${closedPort}`, { timeoutMs: 200 });
  assert.equal(closed.ok, false);
  assert.equal(closed.reachable, false);
  assert.equal(closed.errorCode, 'unreachable');
});

test('createProxyAgents supports socks5 with credentials and sends an authenticated handshake', async t => {
  const proxy = await socks5Server({ username: 'u', password: 'p' });
  t.after(() => proxy.close());
  const agents = createProxyAgents(`socks5://u:p@127.0.0.1:${proxy.port}`, { noProxy: '', keepAlive: false });
  assert.ok(agents['http:']);
  assert.ok(agents['https:']);
  const socket = await new Promise((resolve, reject) => {
    agents['http:'].createConnection({ host: 'example.com', port: 80 }, (error, value) => error ? reject(error) : resolve(value));
  });
  assert.equal(socket.destroyed, false);
  socket.destroy();
});
