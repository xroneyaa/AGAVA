'use strict';

// Thin service launcher bridge. Only service actions are exposed; all model,
// proxy, prompt and debug settings live in the embedded AGAVA window.
const { contextBridge, ipcRenderer } = require('electron');

const invoke = async (channel, ...args) => {
  const result = await ipcRenderer.invoke(channel, ...args);
  if (!result || result.ok !== true) throw new Error(result && result.error ? result.error : 'AGAVA service request failed.');
  return result.value;
};

const api = {
  initial: () => invoke('bridge:initial'),
  getTheme: () => invoke('bridge:get-theme'),
  onThemeUpdated: listener => {
    if (typeof listener !== 'function') throw new TypeError('A theme listener is required.');
    const handler = (_event, payload) => listener(payload);
    ipcRenderer.on('bridge:theme-updated', handler);
    return () => ipcRenderer.removeListener('bridge:theme-updated', handler);
  },
  setLanguage: language => invoke('bridge:set-language', language),
  setAutoCloseAndRestart: value => invoke('bridge:set-auto-close-restart', value),
  chooseInstall: () => invoke('bridge:choose-install'),
  pickBrowser: () => invoke('bridge:pick-browser'),
  inspect: directory => invoke('bridge:inspect', directory),
  prepare: (directory, options) => invoke('bridge:prepare', directory, options),
  apply: options => invoke('bridge:apply', options),
  restore: (directory, backupId, options) => invoke('bridge:restore', directory, backupId, options),
  restartAntigravity: directory => invoke('bridge:restart-antigravity', directory),
  checkUpdate: () => invoke('bridge:check-update'),
  openExternalSafe: url => invoke('bridge:open-external', url),
  openFolder: key => invoke('bridge:open-folder', key),
  clearChatMetrics: () => invoke('bridge:clear-chat-metrics'),
  resetProxySettings: () => invoke('bridge:reset-proxy-settings'),
  patternsStatus: () => invoke('bridge:patterns-status'),
  setPatternSource: source => invoke('bridge:patterns-set-source', source),
  choosePatternFile: () => invoke('bridge:patterns-choose-file'),
  dumpPatterns: options => invoke('bridge:patterns-dump', options),
  updatePatterns: () => invoke('bridge:patterns-update'),
  resetPatterns: () => invoke('bridge:patterns-reset'),
  onPatternsProgress: listener => {
    if (typeof listener !== 'function') throw new TypeError('A patterns progress listener is required.');
    const handler = (_event, snapshot) => listener(snapshot);
    ipcRenderer.on('bridge:patterns-progress', handler);
    return () => ipcRenderer.removeListener('bridge:patterns-progress', handler);
  },
};

contextBridge.exposeInMainWorld('bridge', api);
