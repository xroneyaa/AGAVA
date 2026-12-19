'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DebugLogger, sanitize, redactText } = require('../src/core/debug-logger.cjs');

function temporary(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-debug-logger-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return new DebugLogger({ directory: path.join(directory, 'debug-logs'), ...options });
}

test('writes JSONL entries with required fields and masks credentials, cookies, and OAuth tokens', t => {
  const logger = temporary(t, { clock: () => new Date('2026-06-04T12:00:00.000Z') });
  const file = logger.write({ requestId: 'req-1', module: 'relay', level: 'error', event: 'provider_response',
    durationMs: 41, headers: { Authorization: 'Bearer secret-auth-value', 'x-api-key': 'secret-key-value',
      'api-key': 'another-secret-key', apiKey: 'camel-secret-key', Cookie: 'sid=cookie-secret',
      'oauth_access_token': 'oauth-secret-value' },
    text: 'Authorization: Bearer secret-auth-value; OAuth access_token=ya29.access-secret-value' });
  assert.equal(path.basename(file), 'session-2026-06-04.jsonl');
  const row = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(row.timestamp, '2026-06-04T12:00:00.000Z');
  assert.equal(row.requestId, 'req-1'); assert.equal(row.module, 'relay');
  assert.equal(row.level, 'error'); assert.equal(row.event, 'provider_response'); assert.equal(row.durationMs, 41);
  const output = JSON.stringify(row);
  for (const secret of ['secret-auth-value', 'secret-key-value', 'another-secret-key', 'camel-secret-key', 'cookie-secret', 'oauth-secret-value', 'access-secret-value']) {
    assert.doesNotMatch(output, new RegExp(secret));
  }
  assert.equal(row.headers.Authorization, '[REDACTED]');
  assert.equal(row.headers['x-api-key'], '[REDACTED]');
  assert.equal(row.headers.apiKey, '[REDACTED]');
});

test('recursive sanitizer masks case-insensitive sensitive fields and free-form bearer strings', () => {
  const value = sanitize({ nested: { 'X-Forwarded-Authorization': 'Bearer hidden-forwarded-value', apiKey: 'hidden-api-key',
    cookieJar: 'hidden-cookie', oauthToken: 'hidden-oauth', refresh_token: 'hidden-refresh' },
  text: 'Bearer free-form-token-value' });
  const serialized = JSON.stringify(value);
  for (const secret of ['hidden-forwarded-value', 'hidden-api-key', 'hidden-cookie', 'hidden-oauth', 'hidden-refresh', 'free-form-token-value']) {
    assert.doesNotMatch(serialized, new RegExp(secret));
  }
  assert.match(redactText('https://user:proxy-password@example.invalid/path'), /\[REDACTED\]@/);
});

test('overwrites prompt, effective prompt and raw error exchange dumps safely', t => {
  const logger = temporary(t);
  assert.equal(logger.dump('last-system-prompt.txt', 'incoming prompt'), true);
  assert.equal(logger.dump('last-system-prompt.txt', 'replacement prompt'), true);
  assert.equal(logger.dump('last-effective-system-prompt.txt', 'preset prompt'), true);
  assert.equal(logger.writeErrorExchange({ request: { headers: { Authorization: 'Bearer dump-secret-token' }, body: 'request body' },
    response: { status: 500, body: 'raw error response' } }), true);
  assert.equal(fs.readFileSync(path.join(logger.directory, 'last-system-prompt.txt'), 'utf8'), 'replacement prompt');
  assert.equal(fs.readFileSync(path.join(logger.directory, 'last-effective-system-prompt.txt'), 'utf8'), 'preset prompt');
  const exchange = JSON.parse(fs.readFileSync(path.join(logger.directory, 'last-error-exchange.json'), 'utf8'));
  assert.equal(exchange.request.body, 'request body'); assert.equal(exchange.response.body, 'raw error response');
  assert.equal(exchange.request.headers.Authorization, '[REDACTED]');
  assert.equal(logger.dump('../outside.txt', 'not allowed'), false);
});

test('rotates the oldest retained files to stay within the configured byte ceiling', t => {
  const logger = temporary(t, { maxBytes: 2048, clock: () => new Date('2026-06-04T12:00:00.000Z') });
  for (let index = 0; index < 20; index++) {
    logger.write({ requestId: `req-${index}`, module: 'relay', event: 'payload', payload: 'x'.repeat(450) });
  }
  const files = logger.fileList();
  const total = files.reduce((sum, file) => sum + file.size, 0);
  assert.ok(total <= 2048, `retained ${total} bytes`);
  assert.ok(files.length < 20);
  for (const file of files.filter(item => item.name.endsWith('.jsonl'))) {
    for (const line of fs.readFileSync(file.fullPath, 'utf8').trim().split('\n')) assert.doesNotThrow(() => JSON.parse(line));
  }
});

test('file-system errors do not escape writes, dumps, or clear operations', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agava-debug-blocked-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const blocked = path.join(directory, 'not-a-directory');
  fs.writeFileSync(blocked, 'file');
  const logger = new DebugLogger({ directory: blocked });
  assert.doesNotThrow(() => logger.write({ event: 'failure' }));
  assert.equal(logger.dump('last-system-prompt.txt', 'prompt'), false);
  assert.doesNotThrow(() => logger.clear());
});
