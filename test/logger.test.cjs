'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createLogger, redactText, redactUrl, sanitize, sanitizeHeaders, MASK } = require('../src/core/logger.cjs');
const { validateGlobalSettings } = require('../src/core/config.cjs');

function writeConfig(dir, debugLogging) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ schemaVersion: 1, profiles: [], settings: validateGlobalSettings({ debugLogging }) }));
}

test('secret masking covers headers, bearer/JWT/Google tokens, query tokens and proxy credentials without masking max_tokens', () => {
  const text = redactText('Authorization: Bearer sk-secret-123 x-api-key=abc123 cookie: sid=xyz max_tokens=4096 total_tokens=7 token_count=3 https://user:pass@example.com/v1?api_key=querysecret http://u:p@127.0.0.1:7890 socks5h://alice:topsecret@proxy.example:1080 eyJabcdefgh.abcdefghij.abcdefghij ya29.abcdefgh 1//0abcdefg');
  assert.doesNotMatch(text, /sk-secret-123|abc123|sid=xyz|pass@example|querysecret|p@127|alice|topsecret|eyJabcdefgh|ya29.|1\/\/0/);
  assert.match(text, /max_tokens=4096/);
  assert.match(text, /total_tokens=7/);
  assert.match(text, /token_count=3/);
  assert.match(text, /http:\/\/\*\*\*@127\.0\.0\.1:7890/);
  assert.match(text, /socks5h:\/\/\*\*\*@proxy\.example:1080/);
  assert.equal(redactText('my key is known-secret-value', ['known-secret-value']), 'my key is ' + MASK);
  const obj = sanitize({ headers: { authorization: 'Bearer abc', 'x-api-key': 'k' }, body: { api_key: 'secret', access_token: 't', max_tokens: 1024, max_completion_tokens: 2048, token_count: 3 } });
  assert.equal(obj.body.api_key, MASK);
  assert.equal(obj.body.access_token, MASK);
  assert.equal(obj.body.max_tokens, 1024);
  assert.equal(obj.body.max_completion_tokens, 2048);
  assert.equal(obj.body.token_count, 3);
  const headers = sanitizeHeaders({ authorization: 'Bearer x', cookie: 'a=b', 'x-api-key': 'k', 'content-type': 'application/json' });
  assert.equal(headers.authorization, MASK);
  assert.equal(headers.cookie, MASK);
  assert.equal(headers['x-api-key'], MASK);
  assert.equal(headers['content-type'], 'application/json');
  assert.equal(redactUrl('http://user:pass@127.0.0.1:7890'), 'http://***@127.0.0.1:7890');
  assert.equal(redactUrl('socks5://u:p@host:1080'), 'socks5://***@host:1080');
});

test('debug logging toggle applies at runtime; disabled keeps only compact events, enabled writes rotated debug traffic', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-logger-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dataDir = path.join(base, 'data');
  writeConfig(dataDir, false);
  const logger = createLogger({ directory: path.join(dataDir, 'logs'), settingsDirectory: dataDir, maxBytes: 60000, maxFileBytes: 7000, keepFiles: 3 });
  assert.equal(logger.isDebugEnabled(), false);
  assert.equal(logger.debug('request_body', { body: { secret: 'do-not-write' } }), null);
  assert.equal(logger.info('started', { ok: true }) !== null, true);
  let files = fs.readdirSync(path.join(dataDir, 'logs'));
  assert.ok(files.some(name => /^session-/.test(name)));
  assert.equal(files.some(name => /^debug-traffic-/.test(name)), false);

  writeConfig(dataDir, true);
  logger.clock = () => new Date('2026-01-02T03:04:05.000Z');
  const written = logger.debug('request_body', { requestId: 'req-1', event: 'request_body', url: 'http://u:p@127.0.0.1:7890/path?token=abc',
    headers: { authorization: 'Bearer secret', 'x-api-key': 'key-value', cookie: 'sid=1' },
    body: { model: 'm', max_tokens: 512, api_key: 'body-secret', systemInstruction: 'prompt text', authorization: 'Bearer z' },
    error: new Error('boom') });
  assert.ok(written);
  files = fs.readdirSync(path.join(dataDir, 'logs'));
  const debugFile = files.find(name => /^debug-traffic-/.test(name));
  assert.ok(debugFile);
  const content = fs.readFileSync(path.join(dataDir, 'logs', debugFile), 'utf8');
  assert.doesNotMatch(content, /Bearer secret|key-value|sid=1|body-secret|u:p@|token=abc/);
  assert.match(content, /max_tokens":512/);
  assert.match(content, /prompt text/);
  assert.match(content, /"stack":"Error: boom/);
  assert.equal(content.trim().split('\n').map(JSON.parse).length, 1);

  // Rotation: write enough entries to exceed maxFileBytes and verify rotations are trimmed by keepFiles.
  for (let index = 0; index < 40; index++) {
    logger.clock = () => new Date(Date.parse('2026-01-02T03:04:05.000Z') + index * 1000);
    logger.debug('chunk_' + index, { payload: 'x'.repeat(500) });
  }
  files = fs.readdirSync(path.join(dataDir, 'logs'));
  assert.ok(files.filter(name => /^debug-traffic-.*T.*\.jsonl$/.test(name)).length <= 3);
  assert.ok(logger.size() <= 60000);
  assert.equal(logger.clear(), true);
  assert.equal(logger.size(), 0);
});
