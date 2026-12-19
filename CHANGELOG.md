# Changelog

## 1.2.1 — 2026-12-19 · AGAVA

### Added

- **Bypass tab** (RU: «Обходы»): global dedicated proxy for Antigravity with enabled toggle, mode (Custom / Windows system / Direct), proxy URL check with latency, child-process proxy injection (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` + `NO_PROXY=127.0.0.1,localhost,::1`), strict no-Direct fallback, active route line, and OAuth / sign-in diagnostics moved into the tab.
- **Dedicated Antigravity proxy in runtime**: `bypass` section in `config.json`; Google/cloud/genai/metadata passthrough uses the custom proxy with priority over the Windows system proxy; strict mode returns a clear `EPROXYUNAVAILABLE` error instead of leaking direct traffic.
- **Per-profile proxy**: Direct / System Windows / Global (as in Bypass) / Custom proxy URL; custom proxy accepts `http://`, `https://`, `socks5://`, `socks5h://`, remote hosts and optional `user:pass` credentials with masking in statuses, exports and errors.
- **Shared net-proxy module** (`src/core/net-proxy.cjs`) with HTTP CONNECT and SOCKS5 agent support and TLS SNI handling that omits SNI for IPv4/IPv6 targets.

### Fixed

- Google generation matcher accepts both slash and colon endpoints (`/generateContent`, `:generateContent`, `:streamGenerateContent`) in cloud and genai lanes.
- OAuth validation URL extraction picks the newest `VALIDATION_REQUIRED` URL, ignores `VALIDATION_REQUIRED_SOON`, and login doctor recognizes personal-account location eligibility denials.
- UI: strict validation URL check, error notice on Google prompt save failure, current version in `document.title`.
- Removed dead local proxy / DNS / legacy upstream-proxy fields and files from the UI, runtime package and config saves; old configs remain readable.

## 1.2.0 — 2026-12-19 · AGAVA

### Added

- **Google system prompt override** for built-in Google models in Antigravity (unified Google section, off by default): supports top-level `systemInstruction` / `system_instruction` and nested `request.systemInstruction`, 7 presets + Custom, append/replace, XML-aware IDE base preservation, gzip/deflate/br passthrough, built-in Claude and service request bypass, fail-open on malformed JSON, and `last-system-prompt.txt` capture.
- **Unslop UI redesign**: neutral graphite/ink surfaces with one restrained theme accent (Purple / Green / Blue), 4px spacing grid, local 16px line SVG icons, sentence-case copy, mono typography for URLs/IDs/logs, and calm micro-interactions with `prefers-reduced-motion` support.
- Minimal bilingual README (EN / RU) and clean release notes.

## 1.1.1 — 2026-12-19 · AGAVA

**AGAVA — Antigravity Gateway for API Virtualization & Access**
([xroneyaa/AGAVA](https://github.com/xroneyaa/AGAVA)). Release assets:
`AGAVA-1.1.1-windows-x64.exe` and `SHA256SUMS.txt`.

### Fixed

- **Parallel tool calls history ordering (HTTP 400 / `ETOOLHISTORY`)**: in OpenAI Chat,
  all tool responses of a batch stay strictly contiguous immediately after
  `assistant(tool_calls)` before any user image/text attachments, including when
  `functionResponse` entries arrive in separate `contents` items.
- **Explicit tool-history validation** for OpenAI Responses (`function_call` /
  `function_call_output`) and Anthropic Messages (`tool_use` / `tool_result`):
  orphan or missing tool results now fail explicitly with `ETOOLHISTORY` instead of
  producing an invalid provider payload.

## 1.1.0 — 2026-12-19 · AGAVA

**AGAVA — Antigravity Gateway for API Virtualization & Access**
([xroneyaa/AGAVA](https://github.com/xroneyaa/AGAVA)). Release assets:
`AGAVA-1.1.0-windows-x64.exe`, `AGAVA-1.1.0-source.zip` and `SHA256SUMS.txt`.

### Added

- **7 built-in system prompt presets + Custom** with full RU/EN localization:
  `uncensored` (Uncensored / Raw), `opencode` (OpenCode Style), `minimal`
  (Minimal / Zero-Fluff), `surgical-debugger` (Surgical Debugger), `reverse-debug`
  (Reverse Engineering / Deep Debug), `autonomous` (Autonomous Runner), `architect`
  (Architect / Safe Refactor) and editable `custom`. Legacy `debugger` is accepted as
  an alias for `surgical-debugger`.
- **Exact Antigravity XML prompt handling** in `src/core/system-prompt.cjs`:
  `replace` with `preserveIdeBase: true` strips only `<identity>`, `<guidelines>` and
  `<communication_style>` (case-insensitive, multiline), prepends the selected text
  plus a short Antigravity formatting block (`[file.ext](file:///path)` links and
  KaTeX only for formulas), and preserves all remaining XML blocks (`<artifacts>`,
  `<conversation_transcript>`, `<slash_commands>`, `<messaging>`, `<subagents>`,
  `<skills>`, `<featured_plugins>`, `<user_information>`, `<workspace>`, `<rules>`,
  `<environment>`, `<memories>` and others). Non-XML prompts fall back to prepending
  the replacement safely instead of overwriting them.
- **Raw replacement mode** (`preserveIdeBase: false`) for `custom` only: replaces
  `system` / `instructions` strictly with the user text and appends nothing.
- **Unified `preserveIdeBase` checkbox** in the profile editor (enabled only for
  Custom in replace mode; built-in presets always preserve the IDE base). Legacy
  `preserveIdeContext` and `preserveIdeToolsPrompt` fields map to `preserveIdeBase`
  (default `true`) across config, transfer and relay settings.
- **Explicit verified version label** (`stateVerified` RU/EN) for Antigravity
  `2.39.0` / `2.41.1`; other versions with compatible anchors continue to show the
  CAUTION warning and confirmation checkbox unlocking Prepare/Install.
- Direct upgrade support from installed `1.0.0` runtime in addition to earlier
  recognized versions.

### Compatibility and documentation

- Updated README, usage guide and NOTICE for version 1.1.0, Anthropic Messages API,
  7 system prompt presets, XML-aware prompt replacement and CAUTION installation.
- Repository links and metadata point to `https://github.com/xroneyaa/AGAVA`.
- Existing OpenAI Chat, OpenAI Responses, Anthropic Messages, parallel tool-call
  ordering fix, proxy/DNS/OAuth/watchdog, Material You themes, CSP and legacy
  `%APPDATA%` paths remain unchanged.

## 1.0.0 — 2026-12-17 · AGAVA

**AGAVA — Antigravity Gateway for API Virtualization & Access**
([seidk3k/AGAVA](https://github.com/seidk3k/AGAVA)). This release consolidates the
previously unpublished 0.2.3 development work; 0.2.3 was not a separate public
release. The entries below remain historical records, not current branding.

### Added

- AGAVA name, application icon and release assets:
  `AGAVA-1.0.0-windows-x64.exe`, `AGAVA-1.0.0-source.zip`, and `SHA256SUMS.txt`.
  Windows portable builds remain unsigned; icon/version metadata is not a digital
  signature. The source ZIP uses an allowlist without user profiles, secrets,
  installed Google archives, executable builds or downloaded toolchains.
- Global dark **Material You-inspired** Purple, Green and Blue manager themes,
  alongside the Russian/English interface. Purple is the default. Theme choice
  is stored in `manager-preferences.json`; loading preferences or changing theme
  does not migrate/rewrite provider profiles, credentials or routes.
- Experimental per-model **Early context compaction**, off by default, with a
  **50–95%** checkpoint-budget slider (step 1%, default 70%). It asks the native
  checkpointer to use the selected share of the configured context window
  (rounded down, minimum 4096) and local estimates rather than provider-reported
  usage. Summary/checkpoint reserves follow the reduced budget. The effective
  budget must be strictly greater than maximum output; invalid combinations are
  rejected without silent adjustments.
- Optional **system prompt override** in the local relay for OpenAI Chat,
  OpenAI Responses and Anthropic Messages: explicit `systemPromptEnabled` checkbox,
  `append` / `replace` modes (legacy `off` remains compatible), presets **OpenCode
  Style**, **Minimal / Direct**, **Deep Debugger** and **Custom** applied with an
  «Apply preset» button, IDE environment context preservation in replace mode, and
  optional capture of the last incoming system prompt to `last-system-prompt.txt`
  (without API keys or chat messages). Profile fields default safely for older
  profiles and round-trip through safe export/import and custom presets.
- **Anthropic Messages API (`/v1/messages`)** as a third protocol mode alongside Chat
  Completions and Responses: `x-api-key` + `anthropic-version: 2023-06-01` headers,
  top-level `system`, safe default `max_tokens`, messages/images/`tool_use`/`tool_result`
  ordering, Anthropic `tools` conversion, non-stream and SSE translation (including
  thinking, parallel tool calls, usage and errors with preserved HTTP status),
  diagnostics and provider preset.
- **Parallel tool-call ordering fix**: all `tool` results in a parallel group are
  emitted consecutively before image attachments (`user(image)`), preserving text,
  reasoning, tool call IDs and images. Incomplete tool histories fail explicitly
  with `ETOOLHISTORY`.
- Preserve explicit compaction opt-in and percentage across edit/save, model
  modes, Autofill, Smart setup, duplication, safe import/export and reusable
  presets. Legacy reads do not migrate settings; the disabled checkbox leaves
  the slider inactive and its saved percentage has no effect.
- Concise AGAVA README and a [detailed usage reference](docs/usage.md) covering
  providers, DeepSeek, relay routes, migration, diagnostics and safety boundaries.
- Document source and packed native Electron smoke commands with disposable
  synthetic data, distinct from fixture checks and manual live-provider testing.

### Compatibility and upgrade

- Verified target Antigravity **App 2.39.0 / 2.41.1, Windows x64**. Other
  App versions with compatible `app.asar` module anchors are supported at the
  user's own risk after an explicit **CAUTION** confirmation (`allowUntestedVersion:
  true`) and still receive an original backup; missing anchors produce a clear
  layout error. The older VS Code-based IDE remains unsupported.
- Keep `~/.antigravity-openai-bridge`, existing encrypted keys and internal
  `antigravity-openai-bridge` / `openai-bridge` identifiers for backward
  compatibility. Rebranding does not move, clear or migrate provider data.
- Recognize the previous 0.2.3 runtime in addition to the existing upgrade list.
  A direct update still requires a recognized version, a matching verified
  original backup and a closed Antigravity. The new manager alone does not update
  an installed runtime: prepare again, close Antigravity manually, check, install,
  restart, then start a new conversation for the compaction setting.
- Preserve DeepSeek streaming/tool/reasoning fixes and existing provider/relay
  error handling. Compaction only changes native checkpoint metadata; ordinary
  provider payloads, configured context/output limits, reasoning and routes stay
  intact. No automatic Continue, generation replay or UI-driven `/compact`.
- Legacy Python relays, port-17890 connections and Windows scheduled tasks remain
  untouched. Migrate an authorized connection explicitly using its real upstream,
  then enable the built-in relay, save and restart Antigravity.
- No access, region, OAuth, identity, quota, permission or TLS bypass. 401/403/429
  stop the request/diagnostic without retry or alternate route/protocol/key/provider.
  The optional OpenCode compatibility header remains off by default and is only
  for providers that explicitly authorize that client, never evasion of a denial.

### Limitations

- Early compaction is an opt-in mitigation, **not a diagnosed fix for Omni** or
  every `Agent execution terminated due to error`. No real Omni session has been
  tested for this feature. Native estimates and trigger semantics are approximate;
  compaction may cost API credits, add latency and lose detail. Oversized requests,
  incorrect gateway limits, unsupported parameters and network/tool failures can
  still fail.
- Offline fixtures and native smoke do not prove a successful manual installation,
  restart, sign-in or live-provider session. Supported version/layout checks and
  original-backup verification remain required.

## 0.2.2 — 2026-12-17 · unofficial seidk3k fork

Local release of the seidk3k community fork (based on the 0.2.0 changes below).

### Fixed
- Fixed the packaged portable build reading bridge runtime files from inside
  `app.asar` (uses Electron's standard `fs` for own modules; `original-fs` remains
  limited to Antigravity's target `app.asar` and backup/staging operations). This
  fixes `ENOENT` on **Prepare integration** in the portable `.exe`.
- Included all runtime core modules in staged integration archives, including
  `compat-errors.cjs`, `upstream-proxy.cjs`, `dns-router.cjs`, `local-proxy.cjs`,
  and `oauth-url.cjs`.
- Added direct upgrade support from installed `0.2.0` runtimes (in addition to
  `0.1.0`–`0.1.8`).
- Updated the documentation link to the `main` branch and expanded README relay
  usage instructions.

## 0.2.0 — 2026-12-17 · unofficial seidk3k fork

Local experimental development version, based on xroneyaa's MIT project and the
local 0.1.8 compatibility fixes. **No public 0.2.0 release has been published.**
Offline fixtures and syntax checks are not a claim that a live-provider failure,
a complete UI session, or an unreproduced sign-in issue has been fixed.

### Added

- Dark Material 3-inspired desktop interface with Russian/English language
  selection, provider/model search, enabled-state filters, and tabbed editors.
- Provider presets, reusable settings-only custom presets, and explicit
  Provider default / Fast / Balanced / Deep model modes.
- Optional temperature, Top P, reasoning effort and token-limit handling with
  Auto/Manual parameter modes. Blank optional fields retain provider defaults;
  unsupported manual combinations can still be rejected by an API.
- Local Smart setup preview: fill missing model fields conservatively, propose
  a valid mode/timeout when absent or invalid, retain explicit settings, and
  require confirmation. No network discovery, route changes, or automatic save;
  suggested budgets are not provider-discovered limits or capability guarantees.
- Strict settings-only profile import/export. Credentials, API keys, custom
  headers, hints and local IDs are excluded. Unsafe URL paths are rejected;
  imports add new profiles with empty keys rather than overwriting existing ones.
- Optional per-profile loopback relay owned by the Antigravity runtime. It starts
  on demand without keeping the manager open or creating a separate login task.
  Outgoing routes are Direct, existing System proxy, or explicitly configured
  custom HTTP(S) loopback proxy; the bridge provides no external proxy/VPN service.
- Opt-in Responses streaming reconstruction and recognized placeholder filtering.
  Both rewrites are off by default; filtering is limited to known markers.
- Consent-based text, numeric-echo tool, and follow-up sequence diagnostics: at
  most three potentially billable provider calls, with a bounded total run and
  no shell commands, file access, retries, or fallback on failure.
- Read-only local compatibility audit and sign-in signal classification. These
  do not perform login, change Google tokens/cookies, repair every sign-in bug,
  alter third-party installations, or grant access/entitlements.
- Windows source ZIP allowlist and local checksum workflow. The existing CI
  runs check/test on main pushes and pull requests without provider secrets.

### Fixed and retained

- Retain the local 0.1.8 DeepSeek text/tool streaming fixes, including mixed text
  and completed tool calls, reasoning history, terminal validation, and explicit
  rejection of empty or reasoning-only successful responses. No automatic
  Continue or generation replay is added.
- Add offline regression handling for SSE BOM/CR/LF framing, case-insensitive
  response media types, sparse output/content-part completion snapshots, and
  argument completion with optional metadata. Conflicting tool identities and
  crossed protocol formats fail with stable categories rather than empty output.
  These fixture-tested cases do not establish the cause of a particular live
  provider error.
- Decode gzip, Brotli and deflate provider responses with bounded decoded sizes
  for JSON and SSE paths; unsupported or malformed encoding fails explicitly.
- Recognize 0.1.8 for direct installation updates after Antigravity is closed and
  the current archive, prepared archive and original backup pass hash checks.
  Keep verified original restoration available; do not force a manual restore
  before a valid direct update.

### Breaking compatibility and migration

- **Remove legacy OpenCode client impersonation.** Version 0.2.0 does not emit
  that identity header or another client's saved User-Agent. A protected gateway
  that worked in 0.1.8 may deny access in 0.2.0. The relay cannot repair this;
  use only the provider's supported authorized client/API, not route or identity
  changes intended to evade a denial.
- Existing profiles and installed 0.1.8 runtimes are not automatically migrated
  or updated. Legacy Python relays, port-17890 connections and scheduled tasks
  remain untouched. To migrate a permitted connection, explicitly enter its real
  upstream URL, enable the built-in relay, save and restart Antigravity.
- Keep provider routing tied to the configured profile. No alternate protocol,
  endpoint, key, provider, identity or route is tried after **401/403/429**.
  Generation requests are not replayed and relay redirects are not followed.
- No region, entitlement, quota, OAuth, identity, TLS or permission-check bypass
  features are included. Windows portable builds are unsigned and local only;
  no Google binaries or user credentials are included in source archives.

## 0.1.8 — local compatibility baseline

This identifies the local pre-0.2 runtime supported by the migration code, not a
claim of an upstream public release or an automatically installed update.

- Repair DeepSeek-compatible streaming text/tool translation, tool-call history
  and terminal output validation without replaying provider generations.
- Preserve text arriving before tool calls and reject empty or reasoning-only
  terminal output instead of treating it as a successful user-visible answer.

## Earlier upstream history

The entries below describe xroneyaa's earlier versions. Historical features,
including the former client-identity option, do not imply support in this fork.

## 0.1.7 — 2026-12-16

- Support Antigravity App 2.41.1 alongside 2.39.0. Antigravity 2.41.1 keeps the same language-server module anchors and endpoint defaults; its local host transport moved from HTTPS to HTTP, which does not change the bridge runtime patch.
- Upgrade directly from the 0.1.6 runtime.

## 0.1.6 — 2026-12-16

- Report an unreachable Google account or model-catalog service clearly when both the configured proxy and the direct fallback fail, instead of blaming the custom provider settings. Sign-in and catalog requests still fall back directly when only the proxy gateway fails; generation requests are still never replayed.
- Log a separate sanitized diagnostic for Google account metadata failures.
- Fix the desktop manager failing with `ENOENT, not found in ...\resources\app.asar` when inspecting, preparing, backing up, installing, or restoring Antigravity's archive from inside Electron. Archive file operations now bypass Electron's ASAR-aware `fs` wrapper.
- Match original backups case-insensitively on Windows so installations under lowercase `Programs\antigravity` paths can prepare updates from an existing bridge.
- Upgrade directly from the 0.1.5 runtime.

## 0.1.5 — 2026-12-14

- Send a stable per-conversation `prompt_cache_key` on Responses requests, derived from the oldest ordinary user request, then the first tool call, then the summary opening. The key survives new turns, tool results, and Antigravity's own context summaries.
- Move the 100-turn compression boundary in fixed 20-turn blocks. The digest stays byte-identical while the recent tail grows, so the gateway can reuse the cached prefix on every turn.
- Categorize a gateway's cache-pause response as `cache`, report local cache pauses and blocked requests, and stop contacting that provider credential for 15 minutes. A changed API key clears the local credential pause; it does not grant access or evade provider quotas.
- Upgrade directly from the 0.1.4 runtime.

## 0.1.4 — 2026-12-13

- Keep long gateway Responses conversations usable by compressing older model turns once the request reaches 100 turns. The original chat stays in Antigravity.
- Keep the latest 20 turns native, and keep the latest user request native even when a long tool run has pushed it outside that window. Build a bounded digest that prefers user requests and assistant text, dropping older tool detail first. Private reasoning is excluded.
- Apply the same logic to the detached Responses adapter, including native compaction requests. Distinguish the gateway's turn limit from its token limit in local diagnostics.
- Route Google account and model-catalog metadata through the system proxy, with a direct fallback, so a working desktop proxy also covers sign-in.
- Support preparing updates from the 0.1.3 runtime and retain the prepared update after restoring the original archive.

## 0.1.3 — 2026-12-13

- Pass each custom model's configured context limit to Antigravity's native checkpoint/compaction planner, not only the picker catalog.
- Allow updates from the legacy integration using its checksum-verified original backup; prepare first, then restore and install while Antigravity is closed.
- Keep active provider streams alive beyond the overall request timeout; the configured timeout now limits upstream inactivity during streaming.
- Add coverage for small and million-token context limits, legacy archive upgrades, long streaming, and stalled-stream timeouts.
- Clarify that the native context meter displays the prompt budget after reserving the model's maximum output allowance.

## 0.1.2 — 2026-12-12

- Enable Antigravity's native context meter live from the Integration page, with percentage, used tokens, capacity, and the native breakdown.
- Add an OpenCode identity checkbox to every provider profile, for both API modes and custom endpoints.
- Add the `max` reasoning effort option and pass it unchanged to the provider.
- These manager features work with the existing native integration; no Antigravity or adapter restart is required.

## 0.1.1 — 2026-12-12

- Reject stale profile saves that would overwrite repaired URLs, API modes, or model IDs.
- Refresh saved profiles when the manager regains focus.
- Add the optional streaming Responses adapter for coding API gateways, including Windows sign-in startup and removal.
- Keep compatibility with the existing Antigravity App 2.39.0 native integration; no archive reinstallation is needed for this manager update.

## 0.1.0 — 2026-12-11

- Initial Windows desktop manager for OpenAI and custom OpenAI-compatible APIs.
- Multiple encrypted provider profiles and native Antigravity model catalog entries.
- Chat Completions and Responses translation with streaming and native tool calls.
- Google subscription routing alongside custom API models.
- Preparation, original backups, checksum verification, and restoration.
- Version-scoped integration for Antigravity App 2.39.0.
- Local protocol, archive, and desktop smoke tests.
