# AGAVA

Antigravity Gateway for API Virtualization & Access · **2.0.1** · Windows x64 · [GitHub](https://github.com/xroneyaa/AGAVA)

[English](#english) · [Русский](#русский)

---

## English

AGAVA connects custom OpenAI-compatible and Anthropic Messages models to Antigravity alongside built-in Google models, adds an embedded settings overlay that adapts to the active IDE theme, provides a safe service launcher for patching/backups/pattern dumps, and gives full control over local routing, diagnostics, system prompts, and early context compaction.

### Features

- **Custom providers & protocols**: `Chat Completions` (`/chat/completions`), `Responses` (`/responses`), and `Anthropic Messages` (`/v1/messages` with `x-api-key` and `anthropic-version: 2023-06-01`). Supports hosted gateways and local model servers (`http://localhost`, `http://127.0.0.1`, `http://[::1]`).
- **Embedded overlay & service launcher**: Frameless transparent `WebContentsView` overlay opened strictly centered inside Antigravity via the sidebar button or configurable `F2–F11` hotkey (default `F8`, or button-only mode), with smooth clamped pointer-capture dragging via the AGAVA icon in the top-left corner and in-place close animation. Falls back cleanly to a guarded, centered `BrowserWindow` when needed. The centered desktop launcher handles integration patching, selectable backup restoration, clean restarts, pattern dumps, pattern source selection, and update checks.
- **Dynamic IDE theme adaptation**: Both the embedded overlay and the standalone launcher automatically match Antigravity's active theme (dark, light, and custom themes including sidebar, panel, input, button, hover, border, text, link, selection, and accent color tokens). Before patching, the launcher reads Antigravity's theme configuration directly on disk (read-only); after patching, it also syncs with `theme-snapshot.json` cached by the live overlay and falls back to the fresh disk theme whenever the active IDE theme changes.
- **Minimalist provider cards & search**: Compact cards with enable/disable toggle switch, `{active}/{total}` model counter, and inline SVG icon actions (edit, duplicate with revision check, delete). Search filters by provider name, `model ID`, or `base URL`.
- **Safe patching, re-patch & restore**: Always builds patches from a checksum-verified clean original `app.asar` backup, prevents double injection, mirrors backup receipts to `%LOCALAPPDATA%\AGAVA\backups`, upgrades any older `0.x`/`1.x` runtime cleanly, and verifies SHA-256 on restore. Verified Antigravity versions: `2.39.0` and `2.41.1`.
- **Local relay & proxy routing**: Optional per-profile loopback relay with `direct`, `global` (Bypass), `system`, and `custom` proxy modes (`http://`, `https://`, `socks5://`, `socks5h://` with optional credentials masked in UI/exports/logs). Dedicated global proxy for Antigravity Google traffic with optional child env injection (`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` + loopback `NO_PROXY`) and strict no-fallback mode.
- **Model checks & model discovery**: Structured `text`, `tools`, and `sequence` checks via the same `router.cjs` request pipeline as live traffic, including temporary relay startup/teardown for disabled profiles. `list-models` decrypts stored API keys and custom headers, omits GET body headers, and respects configured proxy/relay routing. Provider 4xx errors are bounded and redacted before crossing the local relay; context overflow maps to Gemini HTTP `400` / `INVALID_ARGUMENT`.
- **System prompt management**: Fully separated scopes — the **Google (Antigravity models)** override applies strictly to built-in Google models (`Cloud Code` and `GenAI` lanes, streaming and non-streaming, single- and multi-part `systemInstruction` / `system_instruction`) and never inherits from **Global default**; **Global default** applies strictly to custom AGAVA providers/models set to `Inherit global` and never affects built-in Google models. Per-provider and per-model system prompt settings inside the **API providers** editor remain fully supported. Modes: `Replace`, `Prepend`, and `Append`. In `Replace` mode with IDE base preserved, `<identity>` is replaced and stock `<guidelines>` are stripped while technical Antigravity sections (`<communication_style>`, `<artifacts>`, `<conversation_transcript>`, `<slash_commands>`, `<messaging>`, `<subagents>`, `<skills>`, `<featured_plugins>`, `<user_information>`) are preserved. Built-in presets: `OpenCode Style`, `Minimal / Zero-Fluff`, `Uncensored / Raw`, `Surgical Debugger`, `Reverse Engineering / Deep Debug`, `Autonomous Runner`, `Architect / Safe Refactor`, and `Custom`.
- **Early compaction (opt-in)**: Per-model experimental native checkpointer budget (`earlyCompaction: false` by default, `compactionPercent` slider `50–95%`, default **`80%`**). Uses local token estimates (`use_model_reported_token_count: false`) and keeps output/summary margins bounded without truncating upstream history.
- **Encrypted storage & safe transfer**: API keys, custom headers, and proxy credentials are encrypted using OS-backed storage (Windows DPAPI). Safe JSON export/import copies settings without credentials or headers and runs atomically.
- **Debug logging & pattern tools**: Opt-in `settings.debugLogging` writes rotated, redacted JSONL logs to `%LOCALAPPDATA%\AGAVA\logs`. Launcher includes a read-only `Dump patterns` worker and a persistent pattern source selector (`Built-in (original)`, `Latest dump` from `dumps/`, or a validated custom JSON `File path`) applied during `Prepare` / `Apply`.

### Data Directories

Default root: `%LOCALAPPDATA%\AGAVA` (override with `AGAVA_DATA_DIR`).

- `config.json` — profiles, encrypted credentials, global Bypass, system prompts, `settings.debugLogging`
- `backups/` — mirrored verified `app.asar` backups and receipts
- `logs/` — compact `session-*.jsonl` logs and optional `debug-traffic-*.jsonl`
- `dumps/` — pattern scan reports and pattern drafts
- `runtime/` — `runtime.json` and staging directory

### Installation & Usage

1. Run `AGAVA-2.0.1-windows-x64.exe` (thin service launcher).
2. Select the Antigravity folder (auto-detected under `%LOCALAPPDATA%\Programs\Antigravity`), click **Check status**, then **Prepare patch**.
3. Close Antigravity completely and click **Apply patch**.
4. Launch Antigravity and open AGAVA via the sidebar button or `F8`.
5. Add a provider profile, configure models/relay/proxy/system prompts, and verify with **Model checks**.

### Build from Source

Requires Node.js 24+ (Windows x64).

```powershell
npm install
npm run check
npm test
node scripts/ui-smoke.cjs
npm run build:win
npm run checksums
```

Verify the packaged archive directly:

```powershell
node scripts/ui-smoke.cjs --app-root release/win-unpacked/resources/app.asar
```

---

## Русский

AGAVA подключает собственные OpenAI-совместимые и Anthropic Messages модели в Antigravity рядом со встроенными моделями Google, добавляет встроенный оверлей настроек с адаптацией под любую тему IDE, предоставляет сервисный лаунчер для патча/бэкапов/дампов паттернов и даёт полный контроль над локальной маршрутизацией, проверками моделей, системными промптами и ранним сжатием контекста.

### Возможности

- **Провайдеры и протоколы**: `Chat Completions` (`/chat/completions`), `Responses` (`/responses`) и `Anthropic Messages` (`/v1/messages` с `x-api-key` и `anthropic-version: 2023-06-01`). Поддерживаются облачные шлюзы и локальные серверы (`http://localhost`, `http://127.0.0.1`, `http://[::1]`).
- **Встроенный оверлей и сервисный лаунчер**: Прозрачный безрамочный `WebContentsView`-оверлей, всегда открывается строго по центру внутри Antigravity по кнопке в боковой панели или настраиваемой клавише `F2–F11` (по умолчанию `F8`, либо режим только по кнопке), с плавным перетаскиванием исключительно за иконку AGAVA в левом верхнем углу и плавным закрытием на месте без прыжка в центр. При недоступности `WebContentsView` откатывается на защищённый центрированный `BrowserWindow`. Центрированный десктопный лаунчер выполняет патчинг, выбор и восстановление из бэкапа, чистый перезапуск IDE, дампы паттернов, выбор источника паттернов и проверку обновлений.
- **Адаптация под любую тему IDE**: И встроенный оверлей, и отдельный лаунчер автоматически подхватывают активную тему Antigravity (тёмные, светлые и кастомные — фон, сайдбар, карточки, инпуты, кнопки, hover, границы, текст, ссылки, выделение и акцентный цвет). До патча лаунчер читает конфигурацию темы Antigravity напрямую с диска (read-only), а после патча дополнительно синхронизируется с кэшем живого снимка `theme-snapshot.json` и сбрасывает его при смене темы в IDE.
- **Минималистичные карточки провайдеров и поиск**: Компактные карточки с тогглом вкл/выкл, счётчиком `{active}/{total}` и инлайн-SVG иконками (редактировать, дублировать с проверкой `revision`, удалить). Поиск работает по имени провайдера, `model ID` и `base URL`.
- **Безопасный патч, переустановка и откат**: Сборка патча всегда выполняется из проверенного по контрольной сумме чистого бэкапа `app.asar`, без двойной инъекции; копии и квитанции зеркалируются в `%LOCALAPPDATA%\AGAVA\backups`. Поддерживается апгрейд с любой более ранней версии `0.x`/`1.x` и откат с проверкой SHA-256. Проверенные версии Antigravity: `2.39.0` и `2.41.1`.
- **Локальное реле и прокси**: Необязательное локальное реле на профиль с режимами `direct`, `global` (из «Обходов»), `system` и `custom` (`http://`, `https://`, `socks5://`, `socks5h://` с маскировкой учётных данных в UI/экспорте/логах). Выделенный глобальный прокси для Google-трафика Antigravity с опциональным пробросом `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` и loopback `NO_PROXY`, а также строгим режимом без отката на Direct.
- **Проверка моделей и загрузка списка**: Структурированные проверки `text`, `tools` и `sequence` через тот же пайплайн `router.cjs`, что и рабочий трафик, включая временный запуск и гарантированную остановку реле для выключенных профилей. Запрос `list-models` расшифровывает сохранённые API-ключи и заголовки, не отправляет лишние `content-type`/`content-length` в GET и учитывает прокси/реле. Ошибки провайдера 4xx обрезаются и маскируются; переполнение контекста мапится в Gemini HTTP `400` / `INVALID_ARGUMENT`.
- **Управление системными промптами**: Полностью разделённые области — блок **Google (модели Antigravity)** действует строго для встроенных моделей Google (каналы `Cloud Code` и `GenAI`, streaming и non-streaming, одно- и многочастные `systemInstruction` / `system_instruction`) и не наследует ничего из **Глобальный по умолчанию**; **Глобальный по умолчанию** действует строго для кастомных провайдеров/моделей AGAVA с режимом «Наследовать глобальный» и не влияет на встроенные модели Google. Индивидуальные настройки промпта внутри профилей в редакторе **API providers** полностью сохранены. Режимы: `Replace`, `Prepend`, `Append`. В режиме `Replace` с сохранением базы IDE заменяется `<identity>` и вырезается стоковый блок `<guidelines>`, при этом сохраняются технические секции среды (`<communication_style>`, `<artifacts>`, `<conversation_transcript>`, `<slash_commands>`, `<messaging>`, `<subagents>`, `<skills>`, `<featured_plugins>`, `<user_information>`). Встроенные пресеты: `OpenCode Style`, `Minimal / Zero-Fluff`, `Uncensored / Raw`, `Surgical Debugger`, `Reverse Engineering / Deep Debug`, `Autonomous Runner`, `Architect / Safe Refactor` и `Custom`.
- **Раннее сжатие контекста (opt-in)**: Экспериментальная настройка на модель (`earlyCompaction: false` по умолчанию, слайдер `compactionPercent` `50–95%`, по умолчанию **`80%`**). Использует локальную оценку токенов (`use_model_reported_token_count: false`) без обрезки истории запросов.
- **Шифрованное хранение и перенос профилей**: Ключи API, пользовательские заголовки и пароли прокси шифруются средствами ОС (Windows DPAPI). Безопасный экспорт/импорт переносит только настройки без ключей и выполняется атомарно.
- **Отладочное логирование и паттерны**: Переключатель `settings.debugLogging` включает ротируемые JSONL-логи с маскировкой секретов в `%LOCALAPPDATA%\AGAVA\logs`. В лаунчере доступны воркер `Dump patterns` и сохраняемый выбор источника паттернов (`Оригинальные (встроенные)`, `Последний дамп` из `dumps/` или пользовательский JSON `Путь к файлу`), который прокидывается в `Prepare` / `Apply`.

### Каталоги данных

Корневой каталог по умолчанию: `%LOCALAPPDATA%\AGAVA` (переопределяется через `AGAVA_DATA_DIR`).

- `config.json` — профили, зашифрованные ключи, глобальные обходы, системные промпты, `settings.debugLogging`
- `backups/` — зеркало проверенных бэкапов `app.asar` и квитанций
- `logs/` — компактные логи `session-*.jsonl` и опциональные `debug-traffic-*.jsonl`
- `dumps/` — отчёты и черновики паттернов
- `runtime/` — `runtime.json` и каталог временной сборки

### Установка и использование

1. Запустите `AGAVA-2.0.1-windows-x64.exe` (сервисный лаунчер).
2. Выберите папку Antigravity (определяется автоматически в `%LOCALAPPDATA%\Programs\Antigravity`), нажмите **Проверить состояние**, затем **Подготовить патч**.
3. Полностью закройте Antigravity и нажмите **Установить патч…**.
4. Запустите Antigravity и откройте AGAVA кнопкой в боковой панели или клавишей `F8`.
5. Создайте профиль провайдера, настройте модели/реле/прокси/системные промпты и проверьте работу через **Проверка моделей**.

### Сборка из исходников

Требуется Node.js 24+ (Windows x64).

```powershell
npm install
npm run check
npm test
node scripts/ui-smoke.cjs
npm run build:win
npm run checksums
```

Проверка упакованного архива:

```powershell
node scripts/ui-smoke.cjs --app-root release/win-unpacked/resources/app.asar
```
