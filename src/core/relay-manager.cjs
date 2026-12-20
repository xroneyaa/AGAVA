'use strict';

const path = require('node:path');
const { startRelay, RelayError, normalizeRelaySettings, normalizeUpstream } = require('./relay.cjs');
const { normalizeSystemPromptSettings } = require('./system-prompt.cjs');
const { readBypassConfig, readGlobalSettingsConfig } = require('./config.cjs');

function profileId(profile) {
  const id = profile?.profileId || profile?.id;
  if (typeof id !== 'string' || !id || id.length > 256 || /[\x00-\x1f\x7f]/.test(id)) throw new RelayError('configuration', 400);
  return id;
}

// Runtime-owned, in-process only. `directory` identifies the configuration and
// holds local upstream error diagnostics, never route tokens, credentials,
// PIDs, startup tasks, or discovery files. Another process owns its own relays.
class RelayManager {
  constructor({ directory, loadProfiles, loadCredentials, settings = {}, bypassConfig } = {}) {
    if ((loadProfiles !== undefined && typeof loadProfiles !== 'function') ||
        typeof loadCredentials !== 'function' || !settings || typeof settings !== 'object' || Array.isArray(settings)) {
      throw new RelayError('configuration', 400);
    }
    this.directory = directory;
    this.loadProfiles = loadProfiles;
    this.loadCredentials = loadCredentials;
    this.settings = { ...settings };
    this.bypassConfig = typeof bypassConfig === 'function' ? bypassConfig : null;
    this.relays = new Map();
    this.pending = new Map();
    this.errors = new Map();
    this.closed = false;
  }

  globalBypass() {
    try {
      if (this.bypassConfig) return this.bypassConfig();
      return this.directory ? readBypassConfig(this.directory) : null;
    } catch {
      return null;
    }
  }

  serial(id, work) {
    const prior = this.pending.get(id) || Promise.resolve();
    const next = prior.catch(() => {}).then(work);
    this.pending.set(id, next);
    const clear = () => { if (this.pending.get(id) === next) this.pending.delete(id); };
    next.then(clear, clear);
    return next;
  }

  async source(input) {
    const id = profileId(input);
    if (!this.loadProfiles) return input;
    let profiles;
    try { profiles = await this.loadProfiles(); } catch { throw new RelayError('profile_unavailable', 503); }
    if (!Array.isArray(profiles)) throw new RelayError('profile_unavailable', 503);
    const profile = profiles.find(item => profileId(item) === id);
    if (!profile) throw new RelayError('profile_unavailable', 503);
    return profile;
  }

  routeSettings(profile) {
    return normalizeRelaySettings({ ...this.settings, ...(profile.relay || {}) });
  }

  globalSystemPrompt() {
    try {
      return this.directory ? readGlobalSettingsConfig(this.directory).systemPrompt : null;
    } catch { return null; }
  }

  systemPromptSettings(profile) {
    const inherit = profile?.systemPromptPreset === 'inherit';
    if (inherit) {
      const global = this.globalSystemPrompt();
      const base = global || { enabled: false, mode: 'replace', preset: 'opencode', text: '', preserveIdeBase: true, modelRules: [] };
      if (profile?.systemPromptEnabled === false) {
        return normalizeSystemPromptSettings({ ...base, enabled: false, directory: this.directory });
      }
      return normalizeSystemPromptSettings({
        enabled: base.enabled === true,
        mode: base.mode,
        preset: base.preset === 'inherit' ? 'opencode' : base.preset,
        text: base.text,
        preserveIdeBase: base.preserveIdeBase,
        capture: profile?.captureSystemPrompt === true || base.capture === true,
        modelRules: Array.isArray(base.modelRules) ? base.modelRules.filter(rule => rule && (!rule.target || rule.target === 'any' || rule.target === 'custom')) : [],
        modelRulesScope: 'custom',
        directory: this.directory,
      });
    }
    return normalizeSystemPromptSettings({
      enabled: profile?.systemPromptEnabled,
      mode: profile?.systemPromptMode,
      preset: profile?.systemPromptPreset,
      text: profile?.systemPromptText,
      preserveIdeBase: profile?.preserveIdeBase,
      preserveIdeContext: profile?.preserveIdeContext,
      preserveIdeToolsPrompt: profile?.preserveIdeToolsPrompt,
      capture: profile?.captureSystemPrompt,
      modelRules: Array.isArray(profile?.systemPromptModelRules) ? profile.systemPromptModelRules : [],
      directory: this.directory,
    });
  }

  signature(profile) {
    const apiMode = profile?.apiMode === 'anthropic' ? 'anthropic' : profile?.apiMode === 'responses' ? 'responses' : 'chat';
    const route = this.routeSettings(profile);
    return JSON.stringify({
      upstream: normalizeUpstream(profile.baseUrl),
      apiMode,
      settings: route,
      globalProxy: route.proxyMode === 'global' ? this.globalBypass() : null,
      systemPrompt: this.systemPromptSettings(profile),
    });
  }

  async ensure(input, options = {}) {
    const id = profileId(input);
    const allowDisabled = options?.allowDisabled === true;
    return this.serial(id, async () => {
      if (this.closed) throw new RelayError('closed', 503);
      let relay;
      try {
        const profile = await this.source(input);
        const route = this.routeSettings(profile);
        if (!route.enabled || (profile.enabled === false && !allowDisabled)) {
          const current = this.relays.get(id);
          this.relays.delete(id);
          await current?.relay.close();
          this.errors.delete(id);
          return { baseUrl: profile.baseUrl };
        }
        const signature = this.signature(profile);
        const current = this.relays.get(id);
        if (current?.signature === signature && current.relay.status().running) return { baseUrl: current.relay.url };
        this.relays.delete(id);
        await current?.relay.close();
        const apiMode = profile?.apiMode === 'anthropic' ? 'anthropic' : profile?.apiMode === 'responses' ? 'responses' : 'chat';
        relay = await startRelay({ upstreamBaseUrl: profile.baseUrl, apiMode, settings: route,
          systemPrompt: this.systemPromptSettings(profile),
          globalProxy: route.proxyMode === 'global' ? this.globalBypass() : null,
          diagnostics: this.directory ? { directory: path.join(this.directory, 'diagnostics'), profileId: id } : undefined,
          credentials: async () => {
          if (this.closed) throw new RelayError('closed', 503);
          // Revalidate before unsealing any credential. Changing a profile URL
          // must never send its new credentials to an old server/destination.
          const latest = await this.source(profile);
          if ((latest.enabled === false && !allowDisabled) || !this.routeSettings(latest).enabled || this.signature(latest) !== signature) {
            throw new RelayError('profile_unavailable', 503);
          }
          let secrets;
          try { secrets = await this.loadCredentials(id); }
          catch { throw new RelayError('credentials', 503); }
          // Async decryption/loaders may yield while the user changes the
          // destination. Recheck after loading to prevent credential migration.
          const afterCredentials = await this.source(profile);
          if ((afterCredentials.enabled === false && !allowDisabled) || !this.routeSettings(afterCredentials).enabled || this.signature(afterCredentials) !== signature) {
            throw new RelayError('profile_unavailable', 503);
          }
          return secrets;
        } });
        if (this.closed) { await relay.close(); throw new RelayError('closed', 503); }
        this.relays.set(id, { relay, signature, settings: route });
        this.errors.delete(id);
        return { baseUrl: relay.url };
      } catch (error) {
        if (relay && !this.relays.has(id)) await relay.close();
        // Validation/load failures must not leave an old destination active.
        const old = this.relays.get(id);
        this.relays.delete(id);
        await old?.relay.close();
        const safe = error instanceof RelayError ? error : new RelayError('configuration', 400);
        this.errors.set(id, { category: safe.category, message: safe.message });
        throw safe;
      }
    });
  }

  // Optional eager bootstrap: opens enabled loopback listeners only, never
  // contacts a provider. Generation should still ensure(model) lazily so edits
  // and newly added profiles are reflected without restarting Antigravity.
  async start() {
    if (this.closed) throw new RelayError('closed', 503);
    let profiles;
    try { profiles = this.loadProfiles ? await this.loadProfiles() : []; }
    catch { throw new RelayError('profile_unavailable', 503); }
    if (!Array.isArray(profiles)) throw new RelayError('profile_unavailable', 503);
    await Promise.all(profiles.map(profile => this.ensure(profile).catch(() => {})));
    return this.status();
  }

  status() {
    const known = new Map();
    try {
      const profiles = this.loadProfiles?.();
      // ConfigStore is synchronous. Async loaders are supported for ensure(),
      // but status() intentionally stays synchronous and reports owned relays.
      if (Array.isArray(profiles)) for (const profile of profiles) known.set(profileId(profile), profile);
      else profiles?.catch?.(() => {});
    } catch { /* No arbitrary configuration/credential error text in status. */ }
    const ids = new Set([...known.keys(), ...this.relays.keys(), ...this.errors.keys()]);
    return [...ids].map(id => {
      const profile = known.get(id);
      const owned = this.relays.get(id);
      let settings;
      let error = this.errors.get(id);
      try { settings = profile ? this.routeSettings(profile) : owned?.settings; }
      catch { error = { category: 'configuration', message: 'Relay configuration is invalid.' }; }
      const enabled = profile ? settings?.enabled === true && profile.enabled !== false : Boolean(owned);
      const report = owned?.relay.status();
      return { profileId: id, enabled, running: report?.running === true,
        state: report?.running ? 'running' : error ? 'error' : enabled ? 'stopped' : 'disabled',
        proxyMode: settings?.proxyMode || 'direct', forceStream: settings?.forceStream === true,
        filterPlaceholders: settings?.filterPlaceholders === true,
        ...(report || {}), ...(error ? { error: { ...error } } : {}) };
    });
  }

  stop(id) {
    profileId({ id });
    return this.serial(id, async () => {
      const current = this.relays.get(id);
      this.relays.delete(id);
      this.errors.delete(id);
      if (!current) return false;
      await current.relay.close();
      return true;
    });
  }

  close() {
    if (!this.closing) {
      this.closed = true;
      this.closing = (async () => {
        await Promise.allSettled([...this.pending.values()]);
        const owned = [...this.relays.values()];
        this.relays.clear();
        await Promise.all(owned.map(item => item.relay.close()));
      })();
    }
    return this.closing;
  }
}

module.exports = { RelayManager };
