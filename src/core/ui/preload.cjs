'use strict';

// Embedded settings UI bridge for the runtime inside Antigravity.
// Uses agava:* IPC channels only and validates the sender window/webContents.
const { contextBridge, ipcRenderer } = require('electron');

const invoke = async (channel, ...args) => {
  const result = await ipcRenderer.invoke(channel, ...args);
  if (!result || result.ok !== true) throw new Error(result && result.error ? result.error : 'AGAVA runtime request failed.');
  return result.value;
};

const api = {
  initial: () => invoke('agava:initial'),
  save: input => invoke('agava:save', input),
  remove: id => invoke('agava:delete', id),
  duplicate: (id, revision) => invoke('agava:duplicate', id, revision),
  setModelsEnabled: (id, models, enabled, revision) => invoke('agava:set-models-enabled', id, models, enabled, revision),
  setModelFlags: (profileId, modelId, flags) => invoke('agava:set-model-flags', profileId, modelId, flags),
  modelDefaults: (id, mode) => invoke('agava:model-defaults', id, mode),
  applyModelPreset: (id, model, mode) => invoke('agava:apply-model-preset', id, model, mode),
  listModels: id => invoke('agava:list-models', id),
  testModel: (profileId, modelId, kind) => invoke('agava:test-model', profileId, modelId, kind),
  savePreset: input => invoke('agava:save-preset', input),
  removePreset: id => invoke('agava:remove-preset', id),
  exportProfiles: () => invoke('agava:export-profiles'),
  importProfiles: () => invoke('agava:import-profiles'),
  setLanguage: language => invoke('agava:set-language', language),
  smartSetup: profile => invoke('agava:smart-setup', profile),
  saveGoogleSystemPrompt: input => invoke('agava:google-system-prompt-save', input),
  getGoogleSystemPrompt: () => invoke('agava:google-system-prompt-get'),
  getSystemPrompt: () => invoke('agava:system-prompt-get'),
  saveSystemPrompt: input => invoke('agava:system-prompt-save', input),
  getBypass: () => invoke('agava:bypass-get'),
  saveBypass: input => invoke('agava:bypass-save', input),
  getOrchestrator: () => invoke('agava:orchestrator-get'),
  getUiSettings: () => invoke('agava:ui-settings-get'),
  saveUiSettings: input => invoke('agava:ui-settings-save', input),
  getGeminiWeb: () => invoke('agava:gemini-web-get'),
  saveGeminiWeb: input => invoke('agava:gemini-web-save', input),
  scanGeminiWebBrowsers: () => invoke('agava:gemini-web-scan'),
  pickGeminiWebBrowser: () => invoke('agava:gemini-web-pick-browser'),
  geminiWebAction: (action, payload) => invoke('agava:gemini-web-action', action, payload),
  saveOrchestrator: input => invoke('agava:orchestrator-save', input),
  getRouteTelemetry: limit => invoke('agava:route-telemetry', limit),
  clearRouteTelemetry: () => invoke('agava:route-telemetry-clear'),
  probeProxy: (value, options) => invoke('agava:proxy-probe', value, options),
  loginDoctor: () => invoke('agava:login-doctor'),
  openValidationUrl: url => invoke('agava:open-validation-url', url),
  openSupport: () => invoke('agava:open-support'),
  openFolder: key => invoke('agava:open-folder', key),
  openSystemPromptFile: () => invoke('agava:open-system-prompt-file'),
  getDebugStatus: () => invoke('agava:debug-status'),
  setDebugLogging: enabled => invoke('agava:set-debug-logging', enabled),
  clearLogs: () => invoke('agava:clear-logs'),
  clearChatMetrics: () => invoke('agava:clear-chat-metrics'),
  restartAntigravity: () => invoke('agava:restart-antigravity'),
  closeWindow: () => invoke('agava:close-window'),
  status: () => invoke('agava:status'),
  openDocs: () => invoke('agava:open-docs'),
  getHotkey: () => invoke('agava:get-hotkey'),
  setHotkey: value => invoke('agava:set-hotkey', value),
  getLastUpstreamError: () => invoke('agava:last-upstream-error'),
  onRuntimeEvent: callback => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('agava:event', listener);
    return () => ipcRenderer.removeListener('agava:event', listener);
  },
  onOverlayState: callback => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('agava:overlay-state', listener);
    return () => ipcRenderer.removeListener('agava:overlay-state', listener);
  },
};

contextBridge.exposeInMainWorld('bridge', api);
