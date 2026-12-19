# AGAVA

**Antigravity Gateway for API Virtualization & Access** — local gateway for connecting OpenAI-compatible and Anthropic-compatible APIs and configuring system prompts in Antigravity.

[English](#english) · [Русский](#русский)

---

## English

AGAVA is a local Electron manager and loopback gateway that brings OpenAI Chat Completions, OpenAI Responses, and Anthropic Messages providers into Antigravity's native model picker, lets you override system prompts for custom and built-in Google models, and provides a dedicated proxy and sign-in diagnostics on the **Bypass** tab.

### Features

- **OpenAI Chat Completions & Responses** and **Anthropic Messages** (`/v1/messages`) support.
- **System prompt override**: 7 built-in presets (`uncensored`, `opencode`, `minimal`, `surgical-debugger`, `reverse-debug`, `autonomous`, `architect`) plus editable **Custom**, append or replace mode, XML-aware IDE base preservation, and `last-system-prompt.txt` capture.
- **Google models system prompt override**: unified setting for all built-in Google models in Antigravity (built-in Claude models and service requests stay untouched).
- **Bypass tab**: dedicated proxy for Antigravity (`http://`, `https://`, `socks5://`, `socks5h://`, custom/system/direct), child-process proxy environment with loopback `NO_PROXY`, strict no-Direct fallback, proxy check with latency, and OAuth / sign-in diagnostics.
- **Per-profile proxy**: Direct, System Windows, Global (as in Bypass), or a custom proxy URL with optional credentials.
- **3 color themes**: Purple, Green, Blue; full RU/EN localization.
- **Diagnostics & local relay**: model checks, relay status, compatibility and sign-in reports.

### Quick start

1. Download the Windows x64 `.exe` from [Releases](https://github.com/xroneyaa/AGAVA/releases/latest).
2. Open AGAVA, add a provider profile, and save.
3. Close Antigravity, go to **Integration**, click **Prepare integration**, then **Install prepared integration**.
4. Restart Antigravity; enabled custom models appear in its model picker.
5. Optional: on the **Bypass** tab enable the dedicated proxy (for example `http://127.0.0.1:7890`), check it, and restart Antigravity to route its traffic through the proxy without enabling the Windows system proxy.

Supported Antigravity App versions: `2.39.0` and `2.41.1` (other compatible builds can be prepared and installed after explicit confirmation).

### Build from source

```powershell
npm ci
npm run check
npm test
$env:CSC_IDENTITY_AUTO_DISCOVERY = "false"
npm run build:win
```

Debug diagnostics build with local JSONL logging: [debug branch](https://github.com/xroneyaa/AGAVA/tree/debug).

---

## Русский

AGAVA — локальный Electron-менеджер и loopback-шлюз, который подключает провайдеров OpenAI Chat Completions, OpenAI Responses и Anthropic Messages в родной список моделей Antigravity, позволяет подменять системные промпты для пользовательских и встроенных моделей Google, а также даёт отдельный прокси и диагностику входа на вкладке **Обходы**.

### Возможности

- Поддержка **OpenAI Chat Completions & Responses** и **Anthropic Messages** (`/v1/messages`).
- **Подмена системного промпта**: 7 встроенных пресетов (`uncensored`, `opencode`, `minimal`, `surgical-debugger`, `reverse-debug`, `autonomous`, `architect`) + редактируемый **Custom**, режимы append/replace, XML-сохранение базы IDE и дамп в `last-system-prompt.txt`.
- **Подмена системного промпта для встроенных моделей Google**: единая настройка для всех моделей Google в Antigravity (встроенные модели Claude и служебные запросы не затрагиваются).
- **Вкладка «Обходы»**: отдельный прокси для Antigravity (`http://`, `https://`, `socks5://`, `socks5h://`, свой/системный/напрямую), проброс прокси в дочерний процесс с `NO_PROXY` для loopback, запрет сброса на Direct, проверка прокси с задержкой и диагностика OAuth / входа.
- **Прокси в профиле**: напрямую, системный Windows, как в «Обходах» (глобальный) или свой URL прокси с опциональными учётными данными.
- **3 цветовые темы**: Purple, Green, Blue; полная локализация RU/EN.
- **Диагностика и локальное реле**: проверки моделей, статус реле, отчёты совместимости и входа.

### Быстрый старт

1. Скачайте Windows x64 `.exe` из [Releases](https://github.com/xroneyaa/AGAVA/releases/latest).
2. Откройте AGAVA, добавьте профиль провайдера и сохраните.
3. Закройте Antigravity, перейдите в **Интеграция**, нажмите **Подготовить интеграцию**, затем **Установить подготовленную интеграцию**.
4. Перезапустите Antigravity — включённые пользовательские модели появятся в списке моделей.
5. Опционально: на вкладке **Обходы** включите отдельный прокси (например `http://127.0.0.1:7890`), проверьте его и перезапустите Antigravity, чтобы трафик шёл через прокси без системного прокси Windows.

Поддерживаемые версии Antigravity App: `2.39.0` и `2.41.1` (другие совместимые сборки можно подготовить и установить после явного подтверждения).

### Сборка из исходников

```powershell
npm ci
npm run check
npm test
$env:CSC_IDENTITY_AUTO_DISCOVERY = "false"
npm run build:win
```

Отладочная сборка с локальным JSONL-логированием: [ветка debug](https://github.com/xroneyaa/AGAVA/tree/debug).
