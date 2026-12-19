'use strict';

const { contextBridge, ipcRenderer } = require('electron');
const invoke = async (channel, ...args) => {
  const result = await ipcRenderer.invoke(channel, ...args);
  if (!result.ok) throw new Error(result.error);
  return result.value;
};
contextBridge.exposeInMainWorld('bridge', {
  initial: () => invoke('bridge:initial'),
  save: input => invoke('bridge:save', input),
  remove: id => invoke('bridge:delete', id),
  duplicate: (id, revision) => invoke('bridge:duplicate', id, revision),
  setModelsEnabled: (id, models, enabled, revision) => invoke('bridge:set-models-enabled', id, models, enabled, revision),
  modelDefaults: (id, mode) => invoke('bridge:model-defaults', id, mode),
  applyModelPreset: (id, model, mode) => invoke('bridge:apply-model-preset', id, model, mode),
  savePreset: input => invoke('bridge:save-preset', input),
  removePreset: id => invoke('bridge:remove-preset', id),
  exportProfiles: () => invoke('bridge:export-profiles'),
  importProfiles: () => invoke('bridge:import-profiles'),
  setLanguage: language => invoke('bridge:set-language', language),
  /** @param {'purple'|'green'|'blue'} theme */
  setTheme: theme => invoke('bridge:set-theme', theme),
  enableContextMeter: () => invoke('bridge:enable-context'),
  chooseInstall: () => invoke('bridge:choose-install'),
  inspect: directory => invoke('bridge:inspect', directory),
  prepare: (directory, options) => invoke('bridge:prepare', directory, options),
  apply: options => invoke('bridge:apply', options),
  restore: directory => invoke('bridge:restore', directory),
  restoreSelected: (directory, backupId) => invoke('bridge:restore', directory, backupId),
  pruneBackups: (directory, keep) => invoke('bridge:prune-backups', directory, keep),
  getIntegrationSettings: () => invoke('bridge:integration-settings'),
  setIntegrationAutoUpdate: value => invoke('bridge:set-integration-auto-update', value),
  onIntegrationEvent: callback => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('bridge:integration-event', listener);
    return () => ipcRenderer.removeListener('bridge:integration-event', listener);
  },
  listModels: id => invoke('bridge:list-models', id),
  testModel: (profileId, modelId, kind = 'text') => invoke('bridge:test-model', profileId, modelId, kind),
  relayStatus: () => invoke('bridge:relay-status'),
  testRelay: id => invoke('bridge:test-relay', id),
  stopRelay: id => invoke('bridge:stop-relay', id),
  localProxyStatus: () => invoke('bridge:local-proxy-status'),
  startLocalProxy: input => invoke('bridge:local-proxy-start', input),
  stopLocalProxy: () => invoke('bridge:local-proxy-stop'),
  probeUpstreamProxy: (value, options) => invoke('bridge:upstream-proxy-probe', value, options),
  getUpstreamProxy: () => invoke('bridge:upstream-proxy-get'),
  saveUpstreamProxy: value => invoke('bridge:upstream-proxy-save', value),
  probeDns: (host, options) => invoke('bridge:dns-probe', host, options),
  dnsFeedback: (host, ip, answered) => invoke('bridge:dns-feedback', host, ip, answered),
  smartSetup: profile => invoke('bridge:smart-setup', profile),
  compatibility: () => invoke('bridge:compatibility'),
  loginDoctor: () => invoke('bridge:login-doctor'),
  openValidationUrl: url => invoke('bridge:open-validation-url', url),
  openSupport: () => invoke('bridge:open-support'),
  openFolder: key => invoke('bridge:open-folder', key),
  confirmClearDebugLogs: () => invoke('bridge:debug-logs-confirm-clear'),
  clearDebugLogs: () => invoke('bridge:debug-logs-clear'),
  getGoogleSystemPrompt: () => invoke('bridge:google-system-prompt-get'),
  saveGoogleSystemPrompt: input => invoke('bridge:google-system-prompt-save', input),
  openSystemPromptFile: () => invoke('bridge:open-system-prompt-file'),
  openDocs: () => invoke('bridge:open-docs'),
});
