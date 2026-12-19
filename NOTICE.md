# AGAVA — provenance and interoperability notices

## Upstream and independent fork

**AGAVA — Antigravity Gateway for API Virtualization & Access** is the
[xroneyaa/AGAVA](https://github.com/xroneyaa/AGAVA) community fork of
[Antigravity OpenAI Bridge](https://github.com/xroneyaa/antigravity-openai-bridge)
by **xroneyaa**. The original code is distributed under the [MIT license](LICENSE),
**Copyright (c) 2026 xroneyaa**. AGAVA retains that license and copyright; renaming
this fork does not transfer authorship of the original work.

Fork changes by **seidk3k** include the RU/EN desktop interface, Material
You-inspired Purple/Green/Blue themes, AGAVA branding/icon, presets, profile
transfer, built-in per-profile relay, diagnostics, compatibility work,
experimental per-model early context compaction, Anthropic Messages API support,
and XML-aware system prompt replacement with 7 presets + Custom. Version 1.1.0
builds on 1.0.0, which consolidated the previously unpublished 0.2.3 development
changes.

AGAVA is **unofficial and experimental**: it is not a Google product, an official
Antigravity BYOK integration or an upstream release. Attribution does not imply
endorsement by xroneyaa, Google or any referenced product owner.

Existing `.antigravity-openai-bridge` data paths and internal
`antigravity-openai-bridge` / `openai-bridge` identifiers remain for backward
compatibility. They are not a claim of new upstream authorship or affiliation.

## Independent interoperability references

The upstream bridge, desktop manager and archive-editing implementation studied
the public Cloud Code response envelope, model catalog fields and placeholder
model naming for interoperability using:

- [Antigravity Custom Model Enabler](https://github.com/Kabroda-Trading/antigravity-add-model)
  by Abdulvahap OGUT and contributors (Apache-2.0).
- [Google Antigravity documentation](https://antigravity.google/docs/models/).
- Locally installed Antigravity App 2.39.0 and 2.41.1 JavaScript files and
  command-line help.

No source files from Antigravity Custom Model Enabler are bundled. The source
repository/archive does not redistribute Google Antigravity binaries, Google
account credentials or provider API keys. Integration is prepared locally from
the user's installed application; recovery uses verified original backups.
The source archive is assembled from a sanitized allowlist, not a copy of the
user's configuration or installed Antigravity directory.

## Names, release artifacts and access boundaries

Google, Antigravity, OpenAI, DeepSeek, OpenCode and other product names belong to
their respective owners. Names and compatibility references describe
interoperability, not sponsorship, certification, endorsement or affiliation.
AGAVA Windows builds are unsigned; the custom icon and application metadata are
not a digital signature or publisher identity verification.

AGAVA does not grant provider access, change subscriptions or regional
eligibility, combine budgets, or bypass OAuth, identity, permission, quota, TLS
or integrity checks. Provider **401/403/429** responses stop requests/diagnostics
without retry, generation replay or switching route, protocol, key or provider.
It does not supply a VPN, external proxy service or new account entitlement.

An optional per-profile **OpenCode compatibility profile** sends
`User-Agent: opencode/2.5.1`. It is **off by default** and may be used only when the
provider explicitly authorizes that client; it is not permission to impersonate
a restricted client or evade an access denial. Local normalization of 400/403
location-restriction errors is reporting only, not a regional-access workaround.
Sign-in diagnostics only surface a validated Google HTTPS verification URL for
the user to complete the normal login flow; account tokens and cookies are not
read or modified by that diagnostic.

Experimental early compaction uses approximate native client metadata and is
not a verified Omni fix or a guarantee against context/runtime failures. See the
[README](README.md), [usage guide](docs/usage.md) and [changelog](CHANGELOG.md) for
current support, migration requirements and test limitations.
