'use strict';

// Detection and normalization of HTTP 400/403 location-restriction responses.
// Provider details are bounded and redacted before they cross the local relay.
const { redactText } = require('./logger.cjs');
const LOCATION_MESSAGES = Object.freeze({
  location_restricted: Object.freeze({
    message: 'The provider rejected the request because of a location restriction. No automatic retry, route change, or access bypass was attempted.',
    messageRu: 'Провайдер отклонил запрос из-за регионального ограничения. Автоматический повтор, смена маршрута или обход ограничения не выполнялись.',
  }),
  provider_http: Object.freeze({
    message: 'The provider returned an unsuccessful HTTP status. No automatic retry or route change was attempted.',
    messageRu: 'Провайдер вернул ошибочный статус HTTP. Автоматический повтор и смена маршрута не выполнялись.',
  }),
});

const LOCATION_RULES = Object.freeze([
  Object.freeze({ status: 400, reason: 'user_location_not_supported', pattern: /user location is not supported/i }),
  Object.freeze({ status: 403, reason: 'unsupported_location', pattern: /"reason"\s*:\s*"unsupported_location"/i }),
  Object.freeze({ status: 403, reason: 'location_not_eligible', pattern: /your location is not eligible for this service/i }),
]);

function bodyText(body) {
  if (typeof body === 'string') return body;
  if (Buffer.isBuffer(body)) return body.toString('utf8');
  if (body && typeof body === 'object') {
    try { return JSON.stringify(body); } catch { return ''; }
  }
  return '';
}

function normalizeCompatFlags(source) {
  return {
    spoofOpenCode: source?.spoofOpenCode === true,
    normalizeCompatState: source?.normalizeCompatState === true,
  };
}

function detectLocationRestriction(status, body) {
  const code = Number(status);
  if (code !== 400 && code !== 403) return null;
  const text = bodyText(body);
  if (!text) return null;
  for (const rule of LOCATION_RULES) {
    if (rule.status === code && rule.pattern.test(text)) {
      const copy = LOCATION_MESSAGES.location_restricted;
      return { status: code, code: 'location_restricted', reason: rule.reason, category: 'location', retryable: false,
        message: copy.message, messageRu: copy.messageRu };
    }
  }
  return null;
}

function sanitizeProviderText(value, options = {}) {
  const secrets = [options.apiKey, ...(options.knownSecrets || []),
    ...Object.values(options.headers || {}), ...Object.values(options.customHeaders || {})];
  for (const secret of [...secrets]) {
    if (typeof secret === 'string' && /^(?:Bearer|Basic) /i.test(secret)) secrets.push(secret.replace(/^\S+\s+/, ''));
  }
  return redactText(typeof value === 'string' ? value : '', secrets)
    .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/\bAIza[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/([?&](?:key|password|secret|credential|auth)=)[^&#\s]+/gi, '$1[redacted]')
    .replace(/<[^>]*>/g, ' ').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
}

function providerDetails(body, options = {}) {
  const raw = bodyText(body).slice(0, 64 * 1024);
  let parsed;
  try { parsed = JSON.parse(raw); } catch { parsed = null; }
  const error = parsed?.error ?? parsed;
  const code = typeof error?.code === 'string' ? error.code : (Number.isInteger(error?.code) ? String(error.code) : '');
  const type = typeof error?.type === 'string' ? error.type : '';
  const message = typeof error?.message === 'string' ? error.message
    : typeof error === 'string' ? error : raw;
  const secrets = [options.apiKey, ...(options.knownSecrets || []),
    ...Object.values(options.headers || {}), ...Object.values(options.customHeaders || {})];
  for (const secret of [...secrets]) if (typeof secret === 'string' && /^(?:Bearer|Basic) /i.test(secret)) secrets.push(secret.replace(/^\S+\s+/, ''));
  // Mask whole values before truncating: never expose a partial key or URL password.
  const safe = sanitizeProviderText(message, options);
  const safeCode = redactText(code, secrets).replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 64);
  const safeType = redactText(type, secrets).replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 64);
  return { code: safeCode, type: safeType,
    message: safe, context: safeCode === 'context_length_exceeded' ||
      /maximum context length|too many tokens|context[ _-]length|input token count exceeds|(?:token|токен).{0,40}(?:limit|exceed|лимит|превыш)|(?:limit|exceed|лимит|превыш).{0,40}(?:token|токен)|\d+\s*万\s*tokens?|上下文.{0,20}(?:超|限制)|(?:超过|超出).{0,20}(?:token|令牌)/i.test(message) };
}

function extractProviderErrorDetail(status, body, options = {}) {
  const safeStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
  const details = providerDetails(body, options);
  const MAX_LEN = Number.isInteger(options.maxLength) && options.maxLength > 0 ? Math.min(2000, options.maxLength) : 1500;
  const rawMessage = details.message.slice(0, MAX_LEN);
  const tags = [details.code, details.type && details.type !== details.code ? details.type : ''].filter(Boolean).join(', ');
  const head = safeStatus !== undefined ? `HTTP ${safeStatus}` : 'HTTP error';
  const label = tags ? `${head} (${tags})` : head;
  const formatted = rawMessage ? `${label}: ${rawMessage}`.slice(0, MAX_LEN + 160) : label;
  return {
    ...(safeStatus !== undefined ? { status: safeStatus } : {}),
    code: details.code,
    type: details.type,
    message: rawMessage,
    formatted,
  };
}

function normalizeProviderError(status, body, options = {}) {
  const flags = normalizeCompatFlags(options);
  const safeStatus = Number.isInteger(status) && status >= 400 && status <= 599 ? status : 502;
  const details = providerDetails(body, options);
  const metadata = { compatProfileActive: flags.spoofOpenCode, compatNormalization: flags.normalizeCompatState };
  if (safeStatus >= 400 && safeStatus < 500 && details.context) {
    const prefix = 'The input token count exceeds the maximum number of tokens';
    const message = (prefix + (details.message ? ': ' + details.message : '.')).slice(0, 300);
    return { status: 400, code: 'context_length_exceeded', geminiStatus: 'INVALID_ARGUMENT',
      category: 'context', retryable: false, message, messageRu: message, normalized: true, ...metadata };
  }
  const restriction = detectLocationRestriction(safeStatus, body);
  if (restriction) return { ...restriction, normalized: true, ...metadata };
  const prefix = 'Custom provider returned HTTP ' + safeStatus;
  const detail = safeStatus < 500 ? [details.code, details.message].filter(Boolean).join(': ') : '';
  const message = (prefix + (detail ? ': ' + detail : '.')).slice(0, 300);
  return { status: safeStatus, code: details.code || 'provider_http', category: 'http', retryable: false,
    message, messageRu: message, normalized: flags.normalizeCompatState, ...metadata };
}

module.exports = { LOCATION_RULES, LOCATION_MESSAGES, normalizeCompatFlags, detectLocationRestriction, normalizeProviderError, providerDetails, extractProviderErrorDetail, sanitizeProviderText };
