# AGAVA 3.2.0

Windows x64 · Portable Launcher: `AGAVA-3.2.0-windows-x64.exe`

SHA-256: `26454d27c031e82b94b810b23b3af22673578c5b3d3094fe129ebc08cf9e1d8d`

---

## English

### Highlights

1. **`Google Web` hangs & retry loops fixed (`bridge.cjs`, `browser.cjs`, `router.cjs`)**
   - **Compact tool signatures**: `buildToolProtocolHeader` emits single-line `tool(req: type, opt?: type) — short description` signatures instead of verbose JSON Schemas (3–5× smaller Orchestrator headers) while keeping the `3.1.1` fenced ```` ```agava_tool_call ```` protocol and verbatim `<code-block>` extraction intact.
   - **Higher inline limit & hardened uploads**: Raised default inline threshold from `32,000` to `80,000` chars with 12K-char chunked `Input.insertText` (25ms yield) so large prompts avoid fragile `.txt` attachments and Quill freezes. `_uploadFilesCdp` now waits up to 15s for upload spinners to clear, the file chip to appear, and Send to be enabled.
   - **Retry-loop breaker & in-flight deduplication**: Raised `GWEB_RETRY_TTL_MS` in `router.cjs` from `90s` to `420s` (7 min) so a 2nd failure in the same conversation always hits non-retryable HTTP `400 FAILED_PRECONDITION`. Added `_inFlightByThread` in `GeminiWebBridge` to stop superseded stale generations (`superseded_retry`).

2. **`Orchestrator` panel shrinks bottom-up with hard top anchor (`model-menu-runtime.js`)**
   - Uses a virtual `anchor` on native `RM` (`bottom: 'auto'`) locked once on open using the taller tab height so switching `Orchestrator` / `Executor` keeps both `panel.top` and `tabs.top` stationary (`delta <= 1px`).
   - Measures real active-tab height from direct visible children with per-tab caching in `useLayoutEffect` (no `height: 'auto'` reflow flicker), keeping `overflowY: 'hidden'` and `scrollTop = 0` when fitting. Preserves exact 1-to-1 width sync with the main `Model` menu.

3. **Unified reasoning/effort alignment in main `Model` menu (`model-menu-runtime.js`)**
   - Aligns Stock, `Custom API`, and `Google Web` effort labels (`Low` / `Medium` / `High` / `Extra High`) into a single right-aligned column directly before `>` while keeping `New` and `(i)` badges cleanly beside model names.

4. **`Google Web` auto-start & auto-hide (`config.cjs`, `router.cjs`, `browser.cjs`, `bridge.cjs`, UI)**
   - Adds `autoStart` (default `false`) and `autoHide` (default `true`) toggles in the `Google Web` card (RU/EN, instant autosave).
   - Non-blocking `maybeAutoStart()` starts 1.8s after embedded Antigravity router startup (never in standalone launcher or tests), attaches without duplicate spawns when CDP is already alive, hides via `SW_HIDE` retry loop, lets manual `Sign in / Show browser` override auto-hide, and never calls `getUsage()` / `discoverModels()`.

5. **Localized `Google Web` metrics in `Usage` (`browser.cjs`, `bridge.cjs`, `context-usage-runtime.js`)**
   - Standardized labels and order to match `Gemini Models`: **`Weekly limit`** (`Недельный лимит`) first, **`5h limit`** (`Лимит 5ч`) second (no more `Current usage`).
   - Added `parseUsageResetTime` for RU & EN times, dates (all 12 months + year rollover), and relative intervals, storing `resetAt` (epoch ms) and rendering dynamic localized countdowns (`Resets in Xd Yh` / `Сброс через Xд Yч`, `Reset due — click ↻` / `Лимит сброшен — нажмите ↻`) with zero raw foreign-language strings leaking into the UI (including for legacy caches).

### Upgrade Notes
- Added `'3.1.1'` to `LEGACY_VERSIONS` for seamless `Safe Re-patch` upgrades (`3.1.1` → `3.2.0`).

---

## Русский

### Главное

1. **Устранены зависания и циклы повторов `Google Web` (`bridge.cjs`, `browser.cjs`, `router.cjs`)**
   - **Компактные сигнатуры инструментов**: `buildToolProtocolHeader` выводит однострочные сигнатуры `tool(req: type, opt?: type) — описание` вместо громоздких JSON Schema (заголовки Оркестратора меньше в 3–5 раз), полностью сохраняя рабочий fenced-протокол ```` ```agava_tool_call ```` и дословный парсер `<code-block>` из `3.1.1`.
   - **Увеличенный inline-порог и надёжная загрузка файлов**: Порог inline-вставки поднят с `32 000` до `80 000` символов (вставка чанками по `12 000` с паузой 25 мс). `_uploadFilesCdp` теперь ждёт до 15 с завершения загрузки чипа и активации кнопки Send.
   - **Защита от циклов ретраев**: `GWEB_RETRY_TTL_MS` в `router.cjs` поднят с `90 с` до `420 с` (7 мин), чтобы повторный сбой гарантированно переводился в не-ретрайбл HTTP `400 FAILED_PRECONDITION`. В `GeminiWebBridge` добавлен `_inFlightByThread` для остановки устаревших наложенных генераций (`superseded_retry`).

2. **Сужение панели `Orchestrator` снизу вверх с жёстким верхним якорем (`model-menu-runtime.js`)**
   - Передаёт виртуальный `anchor` в нативный `RM` (`bottom: 'auto'`) с однократной фиксацией `top` при открытии по более высокой вкладке — при переключении `Orchestrator` / `Executor` верх панели и табы стоят на месте (`delta <= 1px`).
   - Считает реальную высоту активной вкладки напрямую по дочерним элементам с кэшем в `useLayoutEffect` (без моргания и сброса на `height: 'auto'`), сохраняя `overflowY: 'hidden'`, `scrollTop = 0` и ширину 1-в-1 с главным меню `Model`.

3. **Единое выравнивание reasoning/effort в главном меню `Model` (`model-menu-runtime.js`)**
   - Уровни reasoning (`Low` / `Medium` / `High` / `Extra High`) у стоковых, `Custom API` и `Google Web` моделей выстроены в одну ровную колонку справа прямо перед `>`, при этом бейджи `New` и `(i)` остаются рядом с названием модели.

4. **Автозапуск и автоскрытие браузера `Google Web` (`config.cjs`, `router.cjs`, `browser.cjs`, `bridge.cjs`, UI)**
   - В карточку `Google Web` добавлены два тумблера с мгновенным сохранением (RU/EN): `autoStart` (по умолчанию выкл) и `autoHide` (по умолчанию вкл).
   - Неблокирующий `maybeAutoStart()` срабатывает через 1.8 с после старта встроенного роутера в Antigravity (не в standalone-лаунчере и не в тестах), подключается к живому CDP без дубля процесса, скрывает окно через цикл `SW_HIDE`, уступает ручному «Войти / Показать браузер» и не дёргает `getUsage()` / `discoverModels()`.

5. **Локализованные метрики `Google Web` в `Usage` (`browser.cjs`, `bridge.cjs`, `context-usage-runtime.js`)**
   - Единые названия и порядок 1-в-1 с `Gemini Models`: сначала **`Недельный лимит`** (`Weekly limit`), ниже **`Лимит 5ч`** (`5h limit`) вместо `Current usage`.
   - Добавлен `parseUsageResetTime` для всех RU и EN форматов времени, дат (12 месяцев + переход года) и относительных интервалов; сохраняется `resetAt` (epoch ms) и выводится динамический локализованный отсчёт (`Сброс через Xд Yч` / `Resets in Xd Yh`, `Лимит сброшен — нажмите ↻` / `Reset due — click ↻`) без утечки сырых строк сайта (включая старый кэш).

### Обновление
- Добавлена версия `'3.1.1'` в `LEGACY_VERSIONS` для чистого обновления `Safe Re-patch` (`3.1.1` → `3.2.0`).
