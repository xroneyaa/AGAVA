# AGAVA

Antigravity Gateway for API Virtualization & Access · **3.2.0** · Windows x64 · [GitHub](https://github.com/xroneyaa/AGAVA)

[English](#english) · [Русский](#русский)

---

## English

AGAVA connects custom OpenAI-compatible, Anthropic Messages, and local models to Antigravity alongside built-in Google models, embeds a theme-matched settings overlay inside the IDE, provides a safe service launcher for patching/backups/pattern dumps, and adds native Thinking effort selection, quick per-model settings in the picker, isolated system prompts, local routing/proxies, and detailed upstream error diagnostics.

### Features

- **Orchestrator & Executor pairing**: Native Plan & Execute pairings (`Stock + Custom`, `Custom + Custom`, `Custom + Stock`, and `Google Web`) synced with the Antigravity model picker (`Stock` → `Custom API` → `Google Web` → `Orchestrator`), click-only tabs, exact 1-to-1 width sync with the main `Model` menu, unified right-aligned reasoning/effort column across Stock, Custom API, and Google Web rows, unified section heading spacing, bottom-up height resize with a locked top edge and zero flicker/micro-scroll across tab switches, independent `In menu` / `Orchestrator` / `Executor` filtering, external `[PLAN]` routing with bottom chat trigger display, clean model names toggle (`Show provider in model names` in **Visual**, default off), manual **Hub menu & context patch (`main.js`)** toggle, and a theme-aware **Route** tab.
- **Built-in `Google Web` provider (Chromium CDP)**: Connects `gemini.google.com` directly to Antigravity using built-in Node.js `fetch`, `WebSocket`, and `child_process` with any installed Chromium-based browser (Chrome, Edge, Brave, Vivaldi, Opera / Opera GX, Yandex Browser, Chromium, Thorium, Arc; Firefox is not supported). Features optional **auto-start & auto-hide** with Antigravity (`autoStart` default off, `autoHide` default on, instant CDP attach without duplicate processes, manual `Show browser` override, zero background quota/model polling), dynamic model & `Thinking level` discovery (`discoverModels()`), subscription-locked model detection, separate `(conversationId, roleKey)` threads, fenced `agava_tool_call` adapter with verbatim `<code-block>` extraction (immune to Markdown JSON mangling), thinking-aware watchdog, and **Safety Suite** (`Balanced`, `Conservative`, `Fast`, `Custom`, 15m/1h/24h sliding caps, persistent `PAUSED_SAFETY` breaker). Reduces anti-bot risk but cannot guarantee 100% protection — avoid using your primary Google account.
- **Extended Context Window & Usage popup**: Splits the native `Context Window` into **Orchestrator** and **Executor** bars during Orchestrator sessions and tracks per-model token usage per chat with unclipped popups (`maxHeight` bounded only by viewport height). Includes a **`Google Web`** limits block right under `Gemini Models` in native `Usage` (matching progress rings, manual-only `↻` refresh with zero background polling, persistent `gemini-web-usage.json` cache, and `Show Google Web limits in Usage` toggle in **Visual**). **Persistent per-chat stats** (`chat-stats/<chatId>.json`) survive restarts and show real Google 5h/weekly quota % spent — including honest values above `100%` across window resets — while ignoring Custom API traffic and deleting files automatically when chats are removed. Protected by an independent Error Boundary fail-safe.
- **10M context window & checkpointer sync**: `MAX_CONTEXT_WINDOW` raised to `10,000,000` with `/v1/models` `detectedContextWindow` auto-detection, theme-matched presets, and per-role `CASCADE_USE_EXPERIMENT_CHECKPOINTER` limit sync.
- **Native Thinking effort (`Max` included)**: Set a default reasoning effort and pick which levels (`Low`, `Medium`, `High`, `Extra High`, `Max`) appear in Antigravity's native submenu (2+ selected levels emit the submenu; 0–1 selected level uses 1 slot with the default effort). Maps to `reasoning_effort` (Chat Completions), `reasoning.effort` (Responses), and adaptive thinking + `output_config.effort` (Anthropic, with `Extra High`/`Max` → `max`). Placeholder slot allocation reserves slots in two passes with overflow up to `MODEL_PLACEHOLDER_M1650`.
- **Quick model settings in the Antigravity picker**: A compact 14px native settings gear icon sits to the left of each custom AGAVA model in the Antigravity picker (aligned inside the left logo slot, including grouped `Thinking effort` rows). Clicking it opens a theme-matched Shadow DOM popover to adjust `Context window`, `Max output tokens`, `Allow images`, and `Advanced model parameters` (toggling optional `Temperature` and `Top P` without clearing saved values). Changes apply live without restarting the IDE.
- **Detailed error diagnostics**: **Model checks** displays the full sanitized provider error (HTTP status, `error.code`/`error.type`, and up to ~1500 chars of `error.message` or stripped text/HTML, with API keys and tokens redacted). During chat retries, AGAVA also renders the latest fresh upstream error directly above the real `Model unavailable, retrying in ...` status row (ignoring messages, `Queued Messages`, and code blocks), with a closed border and vertical scroll for long errors, clearing automatically on success or when the retry row disappears.
- **Custom providers & protocols**: `Chat Completions` (`/chat/completions`), `Responses` (`/responses`), and `Anthropic Messages` (`/v1/messages` with `x-api-key` and `anthropic-version: 2023-06-01`). Supports hosted gateways and local model servers (`http://localhost`, `http://127.0.0.1`, `http://[::1]`).
- **Embedded overlay & service launcher**: Frameless transparent `WebContentsView` overlay centered inside Antigravity, opened via the sidebar button or configurable `F2–F11` hotkey (default `F8`, or button-only mode), with clamped dragging via the AGAVA icon in the top-left corner and smooth in-place close animation. Falls back cleanly to a guarded, centered `BrowserWindow` when needed. The desktop launcher handles patching, safe re-patch, selectable backup restoration, clean restarts, pattern dumps, pattern source selection, and update checks.
- **Dynamic IDE theme adaptation**: Both the embedded overlay, quick picker popover, and standalone launcher automatically follow Antigravity's active theme (dark, light, and custom themes — sidebar, panel, input, button, hover, border, text, link, selection, and accent color tokens). Soft rounded theme-matched checkboxes (`16×16px`, `5px` radius) keep controls consistent across the UI. Before patching, the launcher reads Antigravity's theme configuration directly on disk (read-only); after patching, it also syncs with `theme-snapshot.json` cached by the live overlay.
- **Minimalist provider cards & search**: Compact cards with enable/disable toggle switch, `{active}/{total}` model counter, and inline SVG icon actions (edit, duplicate with revision check, delete). Search filters by provider name, `model ID`, or `base URL`.
- **Safe Re-patch, backups & pattern dumper**: Always builds patches from a checksum-verified clean original `app.asar` backup, prevents double injection, mirrors backup receipts to `%LOCALAPPDATA%\AGAVA\backups`, upgrades older `0.x`/`1.x`/`2.0.x` integrations cleanly, and verifies SHA-256 on restore. Includes a read-only `Dump patterns` worker and persistent pattern source selector (`Built-in (original)`, `Latest dump` from `dumps/`, or validated custom JSON `File path`) applied during `Prepare` / `Apply`. Verified Antigravity versions: `2.39.0` and `2.41.1`.
- **Local relay & proxy routing**: Optional per-profile loopback relay with `direct`, `global` (Bypass), `system`, and `custom` proxy modes (`http://`, `https://`, `socks5://`, `socks5h://` with optional credentials masked in UI/exports/logs). Dedicated global proxy for Antigravity Google traffic with optional child env injection (`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` + loopback `NO_PROXY`) and strict no-fallback mode.
- **Model checks & model discovery**: Structured `text`, `tools`, and `sequence` checks through the same `router.cjs` pipeline as live traffic, including temporary relay startup/teardown for disabled profiles. `list-models` decrypts stored API keys and custom headers, omits GET body headers, and respects configured proxy/relay routing. Context overflow maps to Gemini HTTP `400` / `INVALID_ARGUMENT`.
- **System prompt management**: Fully isolated scopes on the **System prompt** tab:
  - **Google (Antigravity models)** applies strictly to built-in Google models (`Cloud Code` and `GenAI` lanes, streaming and non-streaming, single- and multi-part `systemInstruction` / `system_instruction`) and never inherits from **Global default**.
  - **Global default** applies strictly to custom AGAVA providers/models set to `Inherit global` and never affects built-in Google models.
  - Per-provider and per-model system prompt settings live inside the **API providers** editor.
  - Modes: `Replace`, `Prepend`, and `Append`. In `Replace` mode with **Preserve Antigravity system base** enabled, `<identity>` is replaced and stock `<guidelines>` are stripped while technical Antigravity sections (`<communication_style>`, `<artifacts>`, `<conversation_transcript>`, `<slash_commands>`, `<messaging>`, `<subagents>`, `<skills>`, `<featured_plugins>`, `<user_information>`) are preserved; unchecking it performs a Raw replacement for `Custom`.
  - Built-in presets: `OpenCode Style`, `Minimal / Zero-Fluff`, `Uncensored / Raw`, `Surgical Debugger`, `Reverse Engineering / Deep Debug`, `Autonomous Runner`, `Architect / Safe Refactor`, and `Custom`.
- **Encrypted storage & safe transfer**: API keys, custom headers, and proxy credentials are encrypted using OS-backed storage (Windows DPAPI). Safe JSON export/import copies settings without credentials or headers and runs atomically.
- **Debug logging**: Opt-in `settings.debugLogging` writes rotated, redacted JSONL logs to `%LOCALAPPDATA%\AGAVA\logs`.

### Data Directories

Default root: `%LOCALAPPDATA%\AGAVA` (override with `AGAVA_DATA_DIR`).

- `config.json` — profiles, encrypted credentials, global Bypass, system prompts, `settings.debugLogging`
- `backups/` — mirrored verified `app.asar` backups and receipts
- `logs/` — compact `session-*.jsonl` logs and optional `debug-traffic-*.jsonl`
- `dumps/` — pattern scan reports and pattern drafts
- `chat-stats/` — per-chat persisted model token usage and Google 5h/weekly quota spend (`<chatId>.json`)
- `gemini-web-models.json` — cached discovered `Google Web` models and `Thinking level` options
- `gemini-web-chats.json` — persisted `(conversationId, roleKey)` → `/app/<chatId>` thread mappings
- `gemini-web-safety.json` — sliding-window rate counters and `PAUSED_SAFETY` breaker state
- `gemini-web-usage.json` — cached `Google Web` quota readout and last manual check timestamp
- `gemini-web-profile/` — isolated Chromium user profile for `Google Web`
- `runtime/` — `runtime.json` and staging directory

### Installation & Usage

1. Run `AGAVA-3.2.0-windows-x64.exe` (thin service launcher).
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

AGAVA подключает собственные OpenAI-совместимые, Anthropic Messages и локальные модели в Antigravity рядом со встроенными моделями Google, добавляет встроенный оверлей настроек в теме IDE, предоставляет сервисный лаунчер для патча/бэкапов/дампов паттернов и реализует штатный выбор `Thinking effort`, быстрые настройки моделей прямо в пикере, изолированные системные промпты, локальную маршрутизацию/прокси и подробную диагностику ошибок апстрима.

### Возможности

- **Связка Orchestrator + Executor**: Нативные пары Plan & Execute (сток + кастом, кастом + кастом, кастом + сток, а также `Google Web`) с синхронизацией в пикере моделей Antigravity (`Стоковые` → `Свои API` → `Google Web` → `Orchestrator`), кликабельными вкладками, точной синхронизацией ширины 1-в-1 с главным меню `Model`, единым выравниванием уровня reasoning справа у шеврона `>` для стоковых, `Custom API` и `Google Web` моделей, едиными отступами заголовков секций, сужением снизу вверх с жёстко зафиксированным верхним краем без моргания и микро-скролла, независимой фильтрацией `In menu` / `Orchestrator` / `Executor`, роутингом внешнего `[PLAN]` с отображением в нижней кнопке чата, тумблером чистых названий моделей (`Показывать провайдера в названиях моделей` в **Визуал**, по умолчанию выключен), ручным тумблером **«Патч меню Hub (`main.js`)»** и вкладкой **«Маршрут»** в теме IDE.
- **Встроенный провайдер `Google Web` (Chromium CDP)**: Подключает `gemini.google.com` напрямую в Antigravity через встроенные `fetch`, `WebSocket` и `child_process` Node.js с любым установленным Chromium-браузером (Chrome, Edge, Brave, Vivaldi, Opera / Opera GX, Яндекс Браузер, Chromium, Thorium, Arc; Firefox не поддерживается). Поддерживает опциональный **автозапуск и автоскрытие** при старте Antigravity (`autoStart` по умолчанию выкл, `autoHide` по умолчанию вкл, подключение к живому CDP без дублей процессов, приоритет ручного «Показать браузер», без фоновых запросов квоты/моделей), динамический дамп моделей и уровней `Thinking level` (`discoverModels()`), определение залоченных на тарифе моделей, раздельные треды `(conversationId, roleKey)`, адаптер `agava_tool_call` в fenced-блоках с дословным извлечением `<code-block>` (без порчи JSON Markdown-рендерером), watchdog с учётом размышлений и **`Safety Suite`** (`Balanced`, `Conservative`, `Fast`, `Custom`, скользящие лимиты 15м/1ч/24ч, персистентный стоп-кран `PAUSED_SAFETY`). Снижает риск антибот-защиты, но не даёт 100% гарантии — не используйте основной Google-аккаунт.
- **Расширение попапа `Context Window` / `Usage`**: Раздельные шкалы **Orchestrator** и **Executor** в режиме оркестратора и учёт токенов по моделям внутри текущего чата в попапах без искусственного обрезания по высоте. Включает блок лимитов **`Google Web`** сразу под `Gemini Models` в нативном `Usage` (в едином стиле с SVG-кружками прогресса, только ручное обновление `↻` без фонового опроса, персистентный кэш `gemini-web-usage.json` и тумблер `Показывать лимиты Google Web в Usage` во вкладке **Визуал**). **Персистентная статистика чатов** (`chat-stats/<chatId>.json`) переживает перезапуск IDE и показывает реальный расход 5ч/недельной квоты Google, включая честные значения выше `100%` с учётом сбросов окон, не учитывает трафик Custom API и автоматически удаляет файлы при удалении чатов. Независимый Error Boundary fail-safe.
- **Контекст до 10M и синхронизация чекпоинтера**: `MAX_CONTEXT_WINDOW` поднят до `10 000 000`, автодетект `detectedContextWindow` из `/v1/models`, пресеты в цветах темы и синхронизация `CASCADE_USE_EXPERIMENT_CHECKPOINTER`.
- **Нативный `Thinking effort` (с поддержкой `Max`)**: Задайте уровень рассуждений по умолчанию и отметьте уровни (`Low`, `Medium`, `High`, `Extra High`, `Max`), которые должны отображаться в штатном подменю Antigravity (2+ выбранных уровня создают подменю; 0–1 уровень занимает 1 слот и работает с дефолтным уровнем). Мапится в `reasoning_effort` (Chat Completions), `reasoning.effort` (Responses) и adaptive thinking + `output_config.effort` (Anthropic, `Extra High`/`Max` → `max`). Двухпроходное распределение placeholder-слотов с переполнением до `MODEL_PLACEHOLDER_M1650`.
- **Мини-кнопка настроек модели прямо в пикере Antigravity**: Компактная нативная 14px иконка шестерёнки слева от названия каждой кастомной модели AGAVA (ровно в слоте логотипа, включая сгруппированные строки с `Thinking effort`). Клик открывает Shadow DOM-поповер в теме IDE для быстрой правки `Окна контекста`, `Максимума токенов ответа`, `Разрешить изображения` и чекбокса `Дополнительные параметры моделей` (управляющего видимостью опциональных `Температуры` и `Top P` без потери значений). Изменения применяются на лету без перезапуска IDE.
- **Подробная диагностика ошибок**: В **Проверке моделей** выводится полный очищенный текст ответа провайдера (HTTP-статус, `error.code`/`error.type` и до ~1500 символов `error.message` или очищенного текста/HTML с маскировкой ключей и токенов). Во время ретраев в чате Antigravity последняя свежая ошибка апстрима показывается компактным блоком прямо над реальной строкой статуса `Model unavailable, retrying in ...` (игнорируя сообщения, `Queued Messages` и блоки кода), с закрытой рамкой и вертикальной прокруткой для длинных ошибок, автоматически скрываясь при успехе или исчезновении ретрая.
- **Провайдеры и протоколы**: `Chat Completions` (`/chat/completions`), `Responses` (`/responses`) и `Anthropic Messages` (`/v1/messages` с `x-api-key` и `anthropic-version: 2023-06-01`). Поддерживаются облачные шлюзы и локальные серверы (`http://localhost`, `http://127.0.0.1`, `http://[::1]`).
- **Встроенный оверлей и сервисный лаунчер**: Прозрачный безрамочный `WebContentsView`-оверлей по центру внутри Antigravity, открывается кнопкой в боковой панели или настраиваемой клавишей `F2–F11` (по умолчанию `F8`, либо режим только по кнопке), с плавным перетаскиванием за иконку AGAVA в левом верхнем углу и плавным закрытием на месте. При недоступности `WebContentsView` откатывается на защищённый центрированный `BrowserWindow`. Десктопный лаунчер выполняет патчинг, `Safe Re-patch`, выбор и восстановление из бэкапа, чистый перезапуск IDE, дампы паттернов, выбор источника паттернов и проверку обновлений.
- **Адаптация под любую тему IDE**: Встроенный оверлей, быстрый поповер пикера и отдельный лаунчер автоматически подхватывают активную тему Antigravity (тёмные, светлые и кастомные — сайдбар, панели, инпуты, кнопки, hover, границы, текст, ссылки, выделение и акцент). Мягкие скруглённые чекбоксы (`16×16px`, радиус `5px`) в цветах темы приводят поповер и основное окно к единому стилю. До патча лаунчер читает тему Antigravity напрямую с диска (read-only), а после патча дополнительно синхронизируется с `theme-snapshot.json`.
- **Минималистичные карточки провайдеров и поиск**: Компактные карточки с переключателем вкл/выкл, счётчиком `{active}/{total}` и инлайн-SVG иконками (редактировать, дублировать с проверкой `revision`, удалить). Поиск работает по имени провайдера, `model ID` и `base URL`.
- **Безопасный `Safe Re-patch`, бэкапы и дампер паттернов**: Сборка патча всегда выполняется из проверенного по контрольной сумме чистого бэкапа `app.asar`, без двойной инъекции; копии и квитанции зеркалируются в `%LOCALAPPDATA%\AGAVA\backups`. Поддерживается чистый апгрейд с `0.x`/`1.x`/`2.0.x` и откат с проверкой SHA-256. Встроен read-only воркер `Dump patterns` и сохраняемый выбор источника паттернов (`Оригинальные (встроенные)`, `Последний дамп` из `dumps/` или пользовательский JSON `Путь к файлу`), применяемый при `Prepare` / `Apply`. Проверенные версии Antigravity: `2.39.0` и `2.41.1`.
- **Локальное реле и прокси**: Необязательное локальное реле на профиль с режимами `direct`, `global` (из «Обходов»), `system` и `custom` (`http://`, `https://`, `socks5://`, `socks5h://` с маскировкой учётных данных в UI/экспорте/логах). Выделенный глобальный прокси для Google-трафика Antigravity с опциональным пробросом `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` и loopback `NO_PROXY`, а также строгим режимом без отката на Direct.
- **Проверка моделей и загрузка списка**: Структурированные проверки `text`, `tools` и `sequence` через тот же пайплайн `router.cjs`, что и рабочий трафик, включая временный запуск и гарантированную остановку реле для выключенных профилей. Запрос `list-models` расшифровывает сохранённые ключи и заголовки, не отправляет лишние `content-type`/`content-length` в GET и учитывает прокси/реле. Переполнение контекста мапится в Gemini HTTP `400` / `INVALID_ARGUMENT`.
- **Управление системными промптами**: Полностью изолированные области на вкладке **System prompt**:
  - **Google (модели Antigravity)** действует строго для встроенных моделей Google (каналы `Cloud Code` и `GenAI`, streaming и non-streaming, одно- и многочастные `systemInstruction` / `system_instruction`) и никогда не наследует ничего из **Глобальный по умолчанию**.
  - **Глобальный по умолчанию** действует строго для кастомных провайдеров/моделей AGAVA с режимом «Наследовать глобальный» и не влияет на встроенные модели Google.
  - Индивидуальные системные промпты провайдеров и моделей настраиваются в редакторе **API providers**.
  - Режимы: `Replace`, `Prepend`, `Append`. В режиме `Replace` с включённой опцией **Сохранять системную базу Antigravity** заменяется `<identity>` и вырезается стоковый блок `<guidelines>`, при сохранении технических секций среды (`<communication_style>`, `<artifacts>`, `<conversation_transcript>`, `<slash_commands>`, `<messaging>`, `<subagents>`, `<skills>`, `<featured_plugins>`, `<user_information>`); снятие галки включает Raw-замену для `Custom`.
  - Встроенные пресеты: `OpenCode Style`, `Minimal / Zero-Fluff`, `Uncensored / Raw`, `Surgical Debugger`, `Reverse Engineering / Deep Debug`, `Autonomous Runner`, `Architect / Safe Refactor` и `Custom`.
- **Шифрованное хранение и перенос профилей**: Ключи API, пользовательские заголовки и пароли прокси шифруются средствами ОС (Windows DPAPI). Безопасный экспорт/импорт переносит только настройки без ключей и выполняется атомарно.
- **Отладочное логирование**: Переключатель `settings.debugLogging` включает ротируемые JSONL-логи с маскировкой секретов в `%LOCALAPPDATA%\AGAVA\logs`.

### Каталоги данных

Корневой каталог по умолчанию: `%LOCALAPPDATA%\AGAVA` (переопределяется через `AGAVA_DATA_DIR`).

- `config.json` — профили, зашифрованные ключи, глобальные обходы, системные промпты, `settings.debugLogging`
- `backups/` — зеркало проверенных бэкапов `app.asar` и квитанций
- `logs/` — компактные логи `session-*.jsonl` и опциональные `debug-traffic-*.jsonl`
- `dumps/` — отчёты и черновики паттернов
- `chat-stats/` — сохранённая по чатам статистика токенов моделей и расхода 5ч/недельной квоты Google (`<chatId>.json`)
- `gemini-web-models.json` — кэш найденных моделей `Google Web` и уровней `Thinking level`
- `gemini-web-chats.json` — привязки тредов `(conversationId, roleKey)` → `/app/<chatId>`
- `gemini-web-safety.json` — скользящие счётчики запросов и состояние стоп-крана `PAUSED_SAFETY`
- `gemini-web-usage.json` — кэш лимитов `Google Web` и время последней ручной проверки
- `gemini-web-profile/` — изолированный профиль Chromium для `Google Web`
- `runtime/` — `runtime.json` и каталог временной сборки

### Установка и использование

1. Запустите `AGAVA-3.2.0-windows-x64.exe` (сервисный лаунчер).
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
