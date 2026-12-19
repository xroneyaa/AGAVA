'use strict';

const { modelDefaults } = require('./presets.cjs');
const { normalizeBaseUrl } = require('./config.cjs');

// Pure proposal: no network, no saving, no inference from access failures.
// Changing provider URLs/proxies or weakening access checks is never automatic.
function smartSetup(input) {
  if (!input || typeof input !== 'object' || !Array.isArray(input.models)) throw new Error('Choose a provider with at least one model.');
  if (input.models.length > 200) throw new Error('Too many models.');
  const profile = structuredClone(input);
  // A renderer must not accidentally keep draft secrets inside a preview.
  delete profile.apiKey; delete profile.headers; delete profile.credentials; delete profile.keyHint;
  const suggestions = [];
  const warnings = [];
  const add = (title, titleRu, detail, detailRu) => suggestions.push({ title, titleRu, detail, detailRu });
  const warn = (message, messageRu) => warnings.push({ message, messageRu });
  const mode = ['responses', 'chat', 'anthropic'].includes(profile.apiMode) ? profile.apiMode : 'chat';
  if (profile.apiMode !== mode) {
    profile.apiMode = mode;
    add('API mode', 'Режим API', 'Use compatible Chat mode when no API mode has been selected.', 'Если режим не выбран, предложен совместимый Chat.');
  }
  if (!Number.isSafeInteger(profile.timeoutMs) || profile.timeoutMs < 5000 || profile.timeoutMs > 600000) {
    profile.timeoutMs = 180000;
    add('Idle timeout', 'Таймаут тишины', 'Suggested 180 seconds without provider data. This is not a whole-generation time limit.', 'Предложено 180 секунд без данных от провайдера, а не ограничение длительности всей генерации.');
  }
  profile.models = profile.models.map(model => {
    const copy = { ...model };
    const defaults = modelDefaults(String(model.model || ''), mode);
    const values = defaults.values;
    const filled = [];
    for (const key of ['contextWindow', 'maxOutputTokens', 'tokenParameter', 'parameterMode', 'supportsImages']) {
      if (copy[key] === undefined || copy[key] === null || copy[key] === '') { copy[key] = values[key]; filled.push(key); }
    }
    // Keep blank reasoning and sampling fields blank: provider defaults, not an
    // inferred capability. Preserve every explicit user setting, including zero.
    if (copy.maxOutputTokens > Math.floor(copy.contextWindow / 2)) {
      warn('An output budget exceeds half of its context window. Review it before saving.', 'Лимит вывода превышает половину контекста. Исправьте его перед сохранением.');
    }
    if (filled.length) add('Missing model settings', 'Заполнение пустых параметров',
      'Conservative suggestions were added only to missing fields: ' + filled.join(', ') + '. Limits must be checked with the provider.',
      'Консервативные значения добавлены только в пустые поля: ' + filled.join(', ') + '. Лимиты нужно сверить у провайдера.');
    if (copy.parameterMode !== 'manual' && copy.reasoningEffort && (copy.temperature !== undefined || copy.topP !== undefined)) {
      warn('Auto mode omits sampling settings when explicit reasoning is enabled. Select Manual only if the provider supports this combination.',
        'В авто-режиме sampling-параметры не отправляются вместе с явно включённым reasoning. Ручной режим используйте только при поддержке провайдера.');
    }
    if (/deepseek/i.test(String(copy.model)) && mode === 'responses') {
      warn('DeepSeek thinking/tool history is most faithfully represented by Chat reasoning_content. Keep this working Responses profile unless a separate authorized diagnostic confirms Chat compatibility.',
        'История thinking/инструментов DeepSeek точнее передаётся в Chat через reasoning_content. Работающий Responses-профиль не переключается автоматически; сначала нужна отдельная разрешённая проверка.');
    }
    return copy;
  });
  if (profile.baseUrl) {
    let url;
    try { url = new URL(normalizeBaseUrl(profile.baseUrl)); }
    catch { warn('The base URL is invalid. Review it before saving.', 'Некорректный базовый URL. Исправьте его перед сохранением.'); }
    if (url && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && url.port === '17890') {
      warn('This profile still uses the separate legacy relay. To migrate, enter the real upstream API URL and explicitly enable the built-in relay. The old relay is not stopped or changed.',
        'Профиль использует старый отдельный релей. Для миграции вручную укажите настоящий URL провайдера и включите встроенный релей. Старый процесс не изменяется и не останавливается.');
    }
  }
  if (profile.relay?.enabled && profile.relay.proxyMode === 'system') {
    warn('System proxy routing depends on an external proxy client. The built-in relay starts with Antigravity, but it does not provide a VPN/proxy service itself.',
      'Системный прокси зависит от внешнего прокси-клиента. Релей запускается с Antigravity, но сам не является VPN или прокси-сервисом.');
  }
  if (!suggestions.length) add('Settings kept', 'Настройки сохранены', 'Existing settings were preserved. Smart setup does not guess unknown model capabilities or retry provider requests.',
    'Текущие параметры сохранены. Умная настройка не угадывает возможности неизвестных моделей и не повторяет запросы провайдера.');
  return { profile, suggestions, warnings, requiresConfirmation: true };
}

module.exports = { smartSetup };
