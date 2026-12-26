'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { atomicWrite, validateModel } = require('./config.cjs');
const { projectProfile } = require('./transfer.cjs');

const MODES = ['provider-default', 'fast', 'balanced', 'deep'];

function familyFor(modelId) {
  // Anchor recognized public model IDs. A gateway alias containing a familiar
  // substring is not evidence of either provider identity or capabilities.
  const id = typeof modelId === 'string' ? modelId.trim().toLowerCase() : '';
  if (/^(?:openai\/)?(?:o[134](?:-[a-z0-9.-]+)?|gpt-[56](?:[.-][a-z0-9.-]+)?)$/.test(id)) return 'openai-reasoning';
  if (/^(?:openai\/)?(?:gpt-4\.1(?:-[a-z0-9.-]+)?|gpt-4o(?:-[a-z0-9.-]+)?|chatgpt-4o-latest)$/.test(id)) return 'openai-chat';
  if (/^(?:deepseek\/)?deepseek-(?:chat|reasoner)$/.test(id)) return 'deepseek';
  return 'generic';
}

function modelDefaults(modelId, apiMode = 'chat') {
  if (!['chat', 'responses', 'anthropic'].includes(apiMode)) throw new Error('Invalid API mode.');
  const family = familyFor(modelId);
  const reasoning = family === 'openai-reasoning';
  return {
    values: {
      // These are conservative working budgets, NOT discovered model limits.
      contextWindow: 32768,
      maxOutputTokens: 4096,
      reasoningEffort: '',
      tokenParameter: reasoning && apiMode === 'chat' ? 'max_completion_tokens' : 'auto',
      supportsImages: family === 'openai-chat',
      parameterMode: 'auto',
      // Sampling is omitted by default, including for known reasoning families.
    },
    source: family === 'generic' ? 'generic' : 'family',
    note: family === 'generic'
      ? 'Conservative generic suggestions, not provider-discovered limits. Model capabilities are unknown; optional sampling and reasoning are left to the provider. Verify budgets and image support with your provider.'
      : 'Conservative family-based suggestions, not provider-discovered limits or a capability guarantee. Optional sampling and reasoning use provider defaults. Verify budgets and image support for this endpoint.',
    noteRu: family === 'generic'
      ? 'Осторожные общие рекомендации, а не обнаруженные лимиты провайдера. Возможности модели неизвестны; параметры сэмплирования и рассуждений оставлены провайдеру. Уточните бюджеты и поддержку изображений у провайдера.'
      : 'Осторожные рекомендации по семейству, а не обнаруженные лимиты или гарантия возможностей. Сэмплирование и рассуждения — по умолчанию провайдера. Уточните бюджеты и поддержку изображений для этого адреса.',
  };
}

function applyModelPreset(id, model, apiMode = 'chat') {
  if (!MODES.includes(id)) throw new Error('Invalid model preset.');
  if (!model || typeof model !== 'object' || Array.isArray(model)) throw new Error('Model settings must be an object.');
  const defaults = modelDefaults(model.model, apiMode).values;
  const contextWindow = model.contextWindow === undefined ? defaults.contextWindow : Number(model.contextWindow);
  if (!Number.isSafeInteger(contextWindow) || contextWindow < 4096 || contextWindow > 10000000) {
    throw new Error('Context window must be an integer from 4096 to 10000000.');
  }
  const family = familyFor(model.model);
  // Legacy o1-mini/preview do not expose an adjustable effort. Unknown gateway
  // IDs and other providers must never inherit an aggressive effort guess.
  const adjustableReasoning = family === 'openai-reasoning' && !/^(?:openai\/)?o1-(?:mini|preview)(?:-|$)/i.test(model.model);
  const budgets = { 'provider-default': 4096, fast: 2048, balanced: 4096, deep: 8192 };
  const efforts = { 'provider-default': '', fast: 'low', balanced: 'medium', deep: 'high' };
  const candidate = {
    model: model.model,
    label: model.label,
    ...defaults,
    contextWindow,
    detectedContextWindow: model.detectedContextWindow,
    maxOutputTokens: Math.min(budgets[id], Math.floor(contextWindow / 2)),
    reasoningEffort: adjustableReasoning ? efforts[id] : '',
    supportsImages: model.supportsImages === undefined ? defaults.supportsImages : model.supportsImages,
    supportsThinking: model.supportsThinking,
    thinkingLevels: model.thinkingLevels,
    advancedParameters: model.advancedParameters,
    // Preserve inactive legacy settings without enabling the feature.
    earlyCompaction: model.earlyCompaction,
    compactionPercent: model.compactionPercent,
    enabled: model.enabled,
    presetId: id,
  };
  // Model identity is safe to preserve for an edited row, but arbitrary extra
  // request JSON, secrets and model slot metadata are never propagated.
  const { id: generated, slot, ...settings } = validateModel(candidate, undefined, undefined);
  return { ...(typeof model.id === 'string' ? { id: model.id } : {}), ...settings };
}

function providerPresets() {
  const model = id => ({ model: id, label: id, ...modelDefaults(id).values });
  return [
    {
      id: 'openai-responses', name: 'OpenAI · Responses', nameRu: 'OpenAI · Responses',
      description: 'Official OpenAI endpoint using the Responses API. Budgets are suggestions; check model access and limits.',
      descriptionRu: 'Официальный адрес OpenAI и API Responses. Бюджеты рекомендательные; проверьте доступ и лимиты модели.',
      baseUrl: 'https://api.openai.com/v1', apiMode: 'responses', models: [model('gpt-4.1')],
    },
    {
      id: 'openai-chat', name: 'OpenAI · Chat Completions', nameRu: 'OpenAI · Chat Completions',
      description: 'Official OpenAI Chat Completions endpoint. Check model availability and limits for your account.',
      descriptionRu: 'Официальный адрес OpenAI Chat Completions. Проверьте доступность модели и лимиты своего аккаунта.',
      baseUrl: 'https://api.openai.com/v1', apiMode: 'chat', models: [model('gpt-4.1')],
    },
    {
      id: 'anthropic-claude', name: 'Anthropic · Messages (Claude)', nameRu: 'Anthropic · Messages (Claude)',
      description: 'Official Anthropic Messages API endpoint (/v1/messages). Budgets are suggestions; verify model access and limits.',
      descriptionRu: 'Официальный адрес Anthropic Messages API (/v1/messages). Бюджеты рекомендательные; проверьте доступ и лимиты модели.',
      baseUrl: 'https://api.anthropic.com/v1', apiMode: 'anthropic', models: [model('claude-sonnet-4-20250514')],
    },
    {
      id: 'compatible-chat', name: 'OpenAI-compatible · Chat', nameRu: 'OpenAI-совместимый · Chat',
      description: 'Enter your provider HTTPS base URL and exact model ID. Capabilities are not inferred from gateway aliases.',
      descriptionRu: 'Укажите HTTPS-адрес провайдера и точный ID модели. Возможности псевдонимов шлюза не предполагаются.',
      baseUrl: '', apiMode: 'chat', models: [],
    },
    {
      id: 'deepseek-chat', name: 'DeepSeek · Chat', nameRu: 'DeepSeek · Chat',
      description: 'Official DeepSeek compatible Chat endpoint. Suggested budgets are not discovered limits.',
      descriptionRu: 'Официальный совместимый Chat-адрес DeepSeek. Рекомендованные бюджеты не являются обнаруженными лимитами.',
      baseUrl: 'https://api.deepseek.com/v1', apiMode: 'chat', models: [model('deepseek-chat')],
    },
    {
      id: 'openrouter', name: 'OpenRouter', nameRu: 'OpenRouter',
      description: 'Select a model available to your OpenRouter account and verify its capabilities and pricing.',
      descriptionRu: 'Выберите доступную вашему аккаунту OpenRouter модель и проверьте её возможности и стоимость.',
      baseUrl: 'https://openrouter.ai/api/v1', apiMode: 'chat', models: [],
    },
    {
      id: 'ollama', name: 'Ollama · Local', nameRu: 'Ollama · Локально',
      description: 'Local OpenAI-compatible endpoint. Enter an installed model ID and match the server context settings.',
      descriptionRu: 'Локальный OpenAI-совместимый адрес. Укажите установленную модель и согласуйте контекст с сервером.',
      baseUrl: 'http://127.0.0.1:11434/v1', apiMode: 'chat', models: [],
    },
    {
      id: 'lmstudio', name: 'LM Studio · Local', nameRu: 'LM Studio · Локально',
      description: 'Local LM Studio endpoint. Start its server, choose a loaded model, and verify configured budgets.',
      descriptionRu: 'Локальный адрес LM Studio. Запустите сервер, выберите загруженную модель и проверьте бюджеты.',
      baseUrl: 'http://127.0.0.1:1234/v1', apiMode: 'chat', models: [],
    },
  ];
}

class PresetStore {
  constructor(directory) {
    if (typeof directory !== 'string' || !directory.trim()) throw new Error('A preset storage directory is required.');
    this.directory = directory;
    this.file = path.join(directory, 'presets.json');
  }

  list() {
    if (!fs.existsSync(this.file)) return [];
    const document = JSON.parse(fs.readFileSync(this.file, 'utf8').replace(/^\uFEFF/, ''));
    if (document.schemaVersion !== 1 || !Array.isArray(document.presets) || document.presets.length > 100) throw new Error('Unsupported custom presets format.');
    const seen = new Set();
    return document.presets.map(preset => {
      if (!preset || typeof preset.id !== 'string' || !/^[a-f0-9]{16}$/.test(preset.id) || seen.has(preset.id)) throw new Error('Invalid custom preset ID.');
      seen.add(preset.id);
      return { id: preset.id, name: presetName(preset.name), profile: projectProfile(preset.profile) };
    });
  }

  save(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Preset settings must be an object.');
    // Project first, before reading/writing: never serialize the incoming profile.
    const preset = { id: crypto.randomBytes(8).toString('hex'), name: presetName(input.name), profile: projectProfile(input.profile) };
    const presets = this.list();
    if (presets.length >= 100) throw new Error('Up to 100 custom presets can be saved.');
    presets.push(preset);
    atomicWrite(this.file, JSON.stringify({ schemaVersion: 1, presets }, null, 2) + '\n');
    return this.list();
  }

  remove(id) {
    const presets = this.list().filter(preset => preset.id !== id);
    atomicWrite(this.file, JSON.stringify({ schemaVersion: 1, presets }, null, 2) + '\n');
    return this.list();
  }
}

function presetName(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 100 || /[\x00-\x1f\x7f]/.test(value)) throw new Error('Preset name is required (maximum 100 characters).');
  return value.trim();
}

module.exports = { providerPresets, modelDefaults, applyModelPreset, PresetStore };
