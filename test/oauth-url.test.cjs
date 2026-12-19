'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  validateValidationUrl, decodeValidationValue, extractValidationUrl, parseGoUrlStruct,
  saveValidationUrl, readSavedValidationUrl, extractAndSaveValidationUrl,
} = require('../src/core/oauth-url.cjs');
const {
  detectLocationRestriction, normalizeProviderError, normalizeCompatFlags,
} = require('../src/core/compat-errors.cjs');

const URL_FIXTURE = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=fixture.apps.googleusercontent.com&redirect_uri=http%3A%2F%2Flocalhost%3A1234&response_type=code&scope=openid';
const URL_JSON = JSON.stringify(URL_FIXTURE);

test('validation URL extraction decodes JSON string, once-escaped string and bare Go struct forms', () => {
  assert.equal(extractValidationUrl(`{"level":"error","msg":"VALIDATION_REQUIRED","validation_url":${URL_JSON}}`), URL_FIXTURE);
  assert.equal(extractValidationUrl(`VALIDATION_REQUIRED validationUrl: ${URL_JSON}`), URL_FIXTURE);
  assert.equal(extractValidationUrl(`VALIDATION_REQUIRED validation_url="https:\\/\\/accounts.google.com\\/o\\/oauth2\\/v2\\/auth?client_id=fixture.apps.googleusercontent.com&state=xyz"`), URL_FIXTURE.replace('&response_type=code&scope=openid', '&state=xyz').replace('redirect_uri=http%3A%2F%2Flocalhost%3A1234&', ''));
  const escapedQuotes = `VALIDATION_REQUIRED \\"validation_url\\":\\"${URL_FIXTURE.replace(/\//g, '\\/')}\\"`;
  assert.equal(extractValidationUrl(escapedQuotes), URL_FIXTURE);
  const goStruct = 'VALIDATION_REQUIRED validation_url=url.URL{Scheme:"https", Host:"accounts.google.com", Path:"/o/oauth2/v2/auth", RawQuery:"client_id=fixture.apps.googleusercontent.com&state=xyz"}';
  assert.equal(extractValidationUrl(goStruct), 'https://accounts.google.com/o/oauth2/v2/auth?client_id=fixture.apps.googleusercontent.com&state=xyz');
  assert.equal(parseGoUrlStruct('&url.URL{Scheme:"https",Host:"google.com",Path:"/x",Fragment:"f"}'), 'https://google.com/x#f');
  assert.equal(decodeValidationValue(URL_JSON), URL_FIXTURE);
});

test('VALIDATION_REQUIRED keys are case-insensitive and limited to the ~4096 byte window', () => {
  assert.equal(extractValidationUrl(`Validation_Required validation_url=${URL_JSON}`), URL_FIXTURE);
  assert.equal(extractValidationUrl(`validation_required VALIDATIONURL=${URL_JSON}`), URL_FIXTURE);
  assert.equal(extractValidationUrl(`VALIDATION_REQUIRED ${'x'.repeat(5000)} validation_url=${URL_JSON}`), null);
  assert.equal(extractValidationUrl(`validation_url=${URL_JSON} ${'x'.repeat(5000)} VALIDATION_REQUIRED`), null);
  assert.equal(extractValidationUrl('no marker here'), null);
  assert.equal(extractValidationUrl(null), null);
});

test('newest VALIDATION_REQUIRED URL wins and VALIDATION_REQUIRED_SOON is ignored', () => {
  const older = 'https://accounts.google.com/o/oauth2/v2/auth?state=older';
  const newer = 'https://accounts.google.com/o/oauth2/v2/auth?state=newer';
  const log = [
    `E0925 11:10:00.000000 1 x.go:1] {"reason":"VALIDATION_REQUIRED","validation_url":${JSON.stringify(older)}}`,
    'E0925 11:20:00.000000 1 x.go:1] some other traffic',
    `E0925 11:50:00.000000 1 x.go:1] {"reasonCode":"VALIDATION_REQUIRED","validationUrl":${JSON.stringify(newer)}}`,
  ].join('\n');
  assert.equal(extractValidationUrl(log), newer);
  const soonOnly = `E0925 11:55:00.000000 1 x.go:1] {"reason":"VALIDATION_REQUIRED_SOON","validation_url":${JSON.stringify(newer)}}`;
  assert.equal(extractValidationUrl(soonOnly), null);
  // A later VALIDATION_REQUIRED_SOON does not override the real newest marker.
  assert.equal(extractValidationUrl(`${log}\n${soonOnly}`), newer);
  // Latest real marker with an invalid URL falls back to the newest valid URL.
  const invalidLatest = `E0925 12:00:00.000000 1 x.go:1] {"reason":"VALIDATION_REQUIRED","validation_url":"https://evil.example/x"}`;
  assert.equal(extractValidationUrl(`${log}\n${invalidLatest}`), newer);
  // Word boundary: marker embedded in a longer identifier is ignored.
  assert.equal(extractValidationUrl(`MY_VALIDATION_REQUIRED validation_url=${JSON.stringify(newer)}`), null);
  assert.equal(extractValidationUrl(`VALIDATION_REQUIRED2 validation_url=${JSON.stringify(newer)}`), null);
});

test('validation URL must be strict Google HTTPS without userinfo, port, backslash, whitespace or control characters', () => {
  for (const valid of [URL_FIXTURE, 'https://google.com/o/oauth2', 'https://a.b.accounts.google.com/x?y=1#z']) {
    assert.equal(validateValidationUrl(valid), valid);
  }
  const tooLong = `https://accounts.google.com/${'a'.repeat(8200)}`;
  for (const invalid of [
    '', 'http://accounts.google.com/x', 'javascript:alert(1)', 'https://accounts.google.com.evil.example/x',
    'https://evilgoogle.com/x', 'https://google.com.evil/x', 'https://user@accounts.google.com/x',
    'https://accounts.google.com:443/x', 'https://accounts.google.com\\evil/x', 'https://accounts.google.com/a b',
    'https://accounts.google.com/a\nb', 'https://accounts.google.com/a\x00b', 'ftp://google.com/x', tooLong,
  ]) {
    assert.equal(validateValidationUrl(invalid), null, invalid);
  }
  assert.equal(extractValidationUrl(`VALIDATION_REQUIRED validation_url="${'https://evil.example/x'}"`), null);
});

test('verification URL persistence is atomic, validated and written to the requested directory', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-oauth-url-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  assert.equal(saveValidationUrl('http://evil.example/x', { directory }), null);
  assert.equal(readSavedValidationUrl({ directory }), null);
  assert.equal(extractAndSaveValidationUrl(`VALIDATION_REQUIRED validation_url=${URL_JSON}`, { directory }), URL_FIXTURE);
  assert.equal(readSavedValidationUrl({ directory }), URL_FIXTURE);
  const document = JSON.parse(fs.readFileSync(path.join(directory, 'oauth-validation-url.json'), 'utf8'));
  assert.equal(document.schemaVersion, 1);
  assert.equal(document.url, URL_FIXTURE);
  assert.deepEqual(fs.readdirSync(directory), ['oauth-validation-url.json']);
});

test('HTTP 400/403 location restrictions are detected and normalized without echoing provider text', () => {
  assert.equal(detectLocationRestriction(400, '{"error":{"message":"User location is not supported for the API use."}}').reason, 'user_location_not_supported');
  assert.equal(detectLocationRestriction(403, '{"error":{"reason":"unsupported_location"}}').reason, 'unsupported_location');
  assert.equal(detectLocationRestriction(403, 'Your location is not eligible for this service.').reason, 'location_not_eligible');
  assert.equal(detectLocationRestriction(400, '"reason":"unsupported_location"'), null);
  assert.equal(detectLocationRestriction(400, 'Your location is not eligible for this service.'), null);
  assert.equal(detectLocationRestriction(403, 'user location is not supported'), null);
  assert.equal(detectLocationRestriction(500, 'user location is not supported'), null);
  assert.equal(detectLocationRestriction(400, 'unrelated provider error'), null);
  assert.equal(detectLocationRestriction(403, ''), null);
  const normalized = normalizeProviderError(403, '{"reason":"unsupported_location","message":"DO-NOT-ECHO"}', { normalizeCompatState: true, spoofOpenCode: true });
  assert.equal(normalized.code, 'location_restricted');
  assert.equal(normalized.status, 403);
  assert.equal(normalized.category, 'location');
  assert.equal(normalized.retryable, false);
  assert.equal(normalized.normalized, true);
  assert.equal(normalized.compatNormalization, true);
  assert.equal(normalized.compatProfileActive, true);
  assert.equal(JSON.stringify(normalized).includes('DO-NOT-ECHO'), false);
  const generic = normalizeProviderError(400, 'unrelated provider error', { normalizeCompatState: true });
  assert.equal(generic.code, 'provider_http');
  assert.equal(generic.normalized, true);
  assert.deepEqual(normalizeCompatFlags({ spoofOpenCode: 'yes', normalizeCompatState: 1 }), { spoofOpenCode: false, normalizeCompatState: false });
  assert.deepEqual(normalizeCompatFlags({ spoofOpenCode: true, normalizeCompatState: true }), { spoofOpenCode: true, normalizeCompatState: true });
});
