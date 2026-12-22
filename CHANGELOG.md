# Changelog

[English](#english) · [Русский](#русский) · [GitHub](https://github.com/xroneyaa/AGAVA)

---

## English

## [2.1.3] — 2026-12-22

### Changed
- Replaced square checkboxes across the entire application (main AGAVA UI, Antigravity picker Shadow DOM popover, and desktop launcher) with unified pill toggle switches matching the provider card switches (`36×20px` standard, `30×17px` compact inside model cards and the picker popover, `0.16s ease` transitions, and soft focus rings), keeping `input[type="checkbox"]`, label clicks, and keyboard navigation intact.
- Refined `Thinking effort` level chips into clean clickable accent pills with visually hidden accessible checkboxes instead of nested switches.
- Bound all switch track, border, muted thumb, accent fill, and contrast thumb colors strictly to theme CSS variables across dark, light, and custom Antigravity themes (with luminance-based thumb contrast fallback in the picker popover).
- Added `'2.1.2'` to `LEGACY_VERSIONS` for clean `2.1.2` → `2.1.3` `Safe Re-patch` upgrades.

## [2.1.2] — 2026-12-22

### Changed
- Kept patch install, re-patch, and restore buttons active in the desktop launcher even while Antigravity is running (disabled only for real blockers such as invalid path, incompatible patterns, or an active operation).
- Added a localized EN/RU caution confirmation dialog before applying or restoring while Antigravity is running: canceling leaves Antigravity untouched and aborts the operation; confirming stops only Antigravity processes, waits for exit and `app.asar` unlock, and then proceeds automatically (returning a clear error on timeout without modifying files). When Antigravity is closed, operations proceed immediately without the close-confirmation dialog.
- Added `'2.1.1'` to `LEGACY_VERSIONS` for clean `2.1.1` → `2.1.2` `Safe Re-patch` upgrades.

## [2.1.1] — 2026-12-22

### Fixed
- Removed the DOM-fallback `Max` item injector from `embedded.cjs` that erroneously added `Max` to stock model `Thinking effort` submenus (e.g. `Gemini Neon`) and to the bottom of the main model list; native catalog `Max` support for custom AGAVA models remains intact.
- Fixed premature closing of the model settings popover when clicking checkboxes or inputs inside it: stopped `focusin`/`focusout` and interactive events cleanly, switched outside-click detection to `composedPath()` (Shadow DOM safe), stopped auto-closing on picker re-renders or transient menu dismissal, and synced refreshed `data.models` state into the open popover in place without losing focus.
- Added `'2.1.0'` to `LEGACY_VERSIONS` for clean `2.1.0` → `2.1.1` `Safe Re-patch` upgrades.

## [2.1.0] — 2026-12-22

### Added
- Native `Thinking effort` support for `Max` (`low`, `medium`, `high`, `extra-high`, `max`) with a per-model displayed-levels chip selector in the AGAVA UI (2+ selected levels emit the native submenu; 0–1 level uses 1 slot and the default reasoning effort; legacy `supportsThinking: true` configs keep the 4-level default).
- Compact native 14px settings gear icon to the left of each custom AGAVA model in the Antigravity model picker (aligned inside the left logo slot, including grouped `Thinking effort` rows) opening a theme-matched Shadow DOM popover (`Context window`, `Max output tokens`, `Temperature`/`Top P` when advanced parameters are enabled, `Allow images`, and `Advanced model parameters`, excluding `Chat token limit parameter` and duplicate `Thinking effort`), isolated from picker events and persisted immediately via an authenticated command channel.
- Full sanitized provider error details in **Model checks** (HTTP status, `error.code`/`error.type`, and redacted `error.message` or stripped text/HTML up to ~1500 chars, never leaking API keys or tokens) displayed in a wrapped `white-space: pre-wrap` block.
- Live upstream error display directly above the real `Model unavailable, retrying in ...` status line in Antigravity chat, updating in place on countdown ticks and clearing automatically when the retry row disappears or a model request succeeds.

### Changed
- Disabled and hidden `Early compaction` across UI and runtime (including legacy enabled flags), preserving stored config fields and full context/provider usage.
- Replaced the `Enable native Thinking effort picker` checkbox with **Advanced model parameters**, hiding `Temperature` and `Top P` when unchecked without clearing saved values.
- Expanded placeholder slot allocation with 2-pass reservation and overflow beyond `599` up to `1650` (`MODEL_PLACEHOLDER_M*` range) to prevent collisions across multi-level models.
- Unified checkboxes in both the picker popover and main AGAVA UI into soft rounded theme-matched controls (`16×16px`, `5px` radius, smooth transitions, crisp rounded checkmark, and soft accent focus ring) without altering provider toggle switches or chip layout.
- Added the `2.0.3` → `2.1.0` `Safe Re-patch` upgrade path and updated release metadata and regression tests.

### Fixed
- Fixed `defaultThinkingSuffix` to emit the suffix string (`extra-high`, `max`, etc.) instead of the internal effort alias.
- Fixed missing gear icon on grouped `Thinking effort` picker rows (including adjacent `<span>` labels without spaces and trailing chevrons) by matching model labels flexibly and mounting the icon inside the left logo slot without shifting text or affecting the right submenu.
- Fixed `#agava-upstream-error` false positives by matching only short leaf retry status lines and explicitly ignoring user messages, `Queued Messages`, `<code>`/`<pre>`, inputs, and prose containers; fixed clipped right border by setting `box-sizing: border-box; width: 100%; max-width: 100%; min-width: 0` with `max-height: 120px` and vertical scrolling for long errors.

## [2.0.3] — 2026-12-21

### Added
- Added the **Preserve Antigravity system base (tools, subagents, artifacts, paths)** checkbox to the **Global default** section of the `System prompt` tab (shown and enabled when `Replace` + `Custom` is selected), allowing custom AGAVA providers/models set to `Inherit global` to toggle between preserving the Antigravity XML base or performing a Raw replacement. Stored separately as `systemPrompt.preserveIdeBase` (default `true` for backward compatibility) and fully isolated from `googlePreserveIdeBase`.

### Fixed
- Fixed built-in preset text not populating in the **Global default** `System prompt text` field on initial tab render (when saved text is empty) and on preset dropdown change, while keeping saved `Custom` and manually edited text intact.
- Fixed missing spacing between the checkbox label and its secondary description text (`пути)При снятии...`) across both **Google (Antigravity models)** and **Global default** blocks (as well as preserve/capture checkboxes in the provider editor modal) in both EN and RU locales.

## [2.0.2] — 2026-12-20

### Changed
- Updated provider card model counter label to include active status: `{active}/{total} models active` (EN) and `{active}/{total} моделей активно` (RU).
- Added `2.0.1` to `patcher.cjs` `LEGACY_VERSIONS` for clean `2.0.1 → 2.0.2` upgrades.

### Fixed
- Moved the embedded window close button `×` into a normal-flow top row inside `<main>` (`.window-topbar`) so it aligns cleanly without overlapping `#notice`, headers, or action buttons and scrolls with page content instead of hovering over it.
- Unified the `Edit provider` / `Add provider` modal surface hierarchy with the main AGAVA window and IDE theme tokens: `--surface-dialog` now follows `--background`, nested `.preset-box` / `.model-form` / `.subpanel` cards follow `--panel`, and light/dark alert and scrim tokens update dynamically on every theme change.

## [2.0.1] — 2026-12-20

### Changed
- Removed the per-model prompt rules section from the `System prompt` tab (`index.html`, `renderer.js`, `i18n.js`, `style.css`, and global prompt resolution); legacy `modelRules` in existing `config.json` files are ignored cleanly without errors. Custom provider/model prompt settings in the `API providers` editor remain unchanged.
- Fully decoupled `Global default` from `Google (Antigravity models)`: the Google block never reads or falls back to `Global default` settings (when Google override is disabled, built-in Google requests stay untouched even if Global is enabled), and `Global default` applies strictly to custom AGAVA providers/models set to `Inherit global`.
- Updated `patcher.cjs` `LEGACY_VERSIONS` to include `2.0.0` for clean `2.0.0 → 2.0.1` upgrades.

### Fixed
- Restricted overlay dragging strictly to the AGAVA icon (`.brand-icon`) in the top-left corner of the sidebar, removing grab/drag behavior from headers and other areas.
- Fixed overlay close animation teleporting back to center after dragging: `--drag-x` / `--drag-y` now stay preserved during the close animation and reset to center only after closing finishes (or right before the next open).

## [2.0.0] — 2026-12-20

### Added
- Embedded frameless transparent `WebContentsView` settings overlay inside Antigravity (with guarded `BrowserWindow` fallback), opened by the sidebar button or configurable `F2–F11` hotkey (`F8` default or button-only mode).
- Dynamic IDE theme extraction and live synchronization for dark, light, and custom themes (`background`, `sidebar`, `panel`, `input`, `button`, `buttonHover`, `selection`, `foreground`, `muted`, `line`, `outline`, `accent`, `accentHover`, `accentOutline`, `link`, `onAccent`), plus read-only Antigravity theme auto-detection in the standalone launcher (`src/core/launcher-theme.cjs`) working even before patching and synced via `theme-snapshot.json`.
- Thin service launcher for patching, safe re-patch, selectable backup restore, clean IDE restart, update checks, pattern dumps, pattern source selection, and proxy reset.
- Minimalist provider cards with enable/disable switch, `{active}/{total}` model counter, inline SVG icon actions, and search by provider name, `model ID`, or `base URL`.
- `Prepend` system prompt mode alongside `Replace` and `Append` across core, config validation, router, and UI.
- Opt-in `settings.debugLogging` with rotated, redacted JSONL logs in `%LOCALAPPDATA%\AGAVA\logs`.
- Dynamic patterns loader/cache/dumper (`patterns.json`, `patterns.cjs`, `pattern-dumper.cjs`), launcher pattern source selector (`Built-in (original)`, `Latest dump`, validated custom JSON `File path`), and multi-size AGAVA icon set (`icon.ico`, `icon.png`, `icon-256.png`, `icon-64.png`, `icon-32.png`).
- Regression tests covering injected `meta.cjs` / `bootstrap.cjs` loading without AGAVA `package.json`, pattern source selection and custom pattern embedding, overlay native dialog parents, `allowDisabled` temporary relay lifecycle, `agava:list-models` credential unsealing, `1.2.1 → 2.0.0` upgrade and `2.0.0 → 2.0.0` re-patch, Google `Replace`/`Prepend`/`Append` prompt handling, CLI-flag filtering in model ID validation, custom theme propagation, and animation fallback timer.

### Changed
- Default `Early compaction` budget threshold (`compactionPercent`) changed from `70%` to `80%` (remains opt-in with `earlyCompaction: false`).
- `patcher.cjs` `canUpgrade` now accepts any valid semver `bridgeVersion !== RUNTIME_VERSION` when a checksum-verified clean original backup matches; `LEGACY_VERSIONS` includes `0.x` and `1.x` releases through `1.2.1`.
- Google/XML `Replace` mode strips `<identity>` and stock `<guidelines>` while preserving `<communication_style>` and all technical Antigravity sections (`<artifacts>`, `<conversation_transcript>`, `<slash_commands>`, `<messaging>`, `<subagents>`, `<skills>`, `<featured_plugins>`, `<user_information>`).
- Unified data directory at `%LOCALAPPDATA%\AGAVA` (overridable via `AGAVA_DATA_DIR`) with automatic idempotent copy migration from legacy 1.x locations.
- Forwarded provider 4xx details are bounded and redacted before crossing the local relay; context overflow maps to Gemini HTTP `400` / `INVALID_ARGUMENT`.
- Project version unified at `2.0.0` across package metadata, runtime, patcher, patterns, UI, tests, and documentation.

### Fixed
- Fixed native `dialog.showMessageBox` / `showSaveDialog` / `showOpenDialog` calls in overlay mode so they receive the real host `BrowserWindow` instead of the overlay shim object.
- Fixed `WebContentsView` overlay open stall by listening on `dom-ready` as well as `did-finish-load`, syncing `initial.overlayState`, opening synchronously under `reducedMotion`, and adding a 50 ms fallback timer alongside `requestAnimationFrame`.
- Fixed `agava:test-model` on disabled profiles with `relay.enabled: true` via `allowDisabled` on `RelayManager.ensure`, with guaranteed temporary relay teardown after diagnostics complete.
- Fixed `agava:list-models` to unseal stored API keys and custom headers, omit `content-type`/`content-length` on GET requests, and respect configured proxy/relay routing.
- Fixed `providerRequest` missing-`relayManager` error classification to `configuration` instead of `network`.
- Fixed strict Google model ID validation in `router.cjs` and `pattern-dumper.cjs` to reject CLI flags (such as `--cloud_code_endpoint`) and non-model tokens containing `code` or `gas`.
- Fixed patched Antigravity startup crash (`Cannot find module '../../package.json'`) by hardening `src/core/meta.cjs` with package identity validation and a built-in `'2.0.0'` fallback so injected code never crashes or reads Antigravity's manifest.
- Simplified backup restoration in the launcher to a single bottom `Restore original…` button operating on the selected backup list row (`aria-selected="true"`), removing duplicate per-row buttons.
- Unified typography (`font-family`, `font-size`, `line-height`) across adjacent notifications, banners, controls, and secondary captions in `src/desktop/style.css` and `src/core/ui/style.css`.
- Fixed overlay and fallback `BrowserWindow` centering and dragging: windows always re-center on open (clearing stale drag position/transform), `-webkit-app-region: drag` is disabled inside `.embedded-overlay` so pointer-capture dragging via the header/sidebar top works smoothly without jumps or hijacking interactive controls (`button`, `input`, `select`, `textarea`, `a`, `label`), and the standalone launcher centers cleanly on launch.
- Fixed GenAI lane model ID extraction from URL routes (`/models/<id>:streamGenerateContent`) for per-model Google prompt rules, and preserved non-text parts in multi-part `systemInstruction.parts`.
- Fixed `readGooglePromptCombined` and `syncGooglePromptOptions` reading `#google-prompt-default-preset` instead of `#google-prompt-preset`, restoring `Custom` mode saving and raw replace toggle.
- Fixed hardcoded dark/blue styles in `src/core/ui/style.css` that overrode custom IDE theme variables on sidebars, inputs, buttons, active nav items, and accents.
- Fixed `System prompt` header clipping and `#notice` sticky banner overlapping header descriptions by switching `#notice` to normal flow and tightening header padding.
- Fixed launcher `apply` notification (`applied` instead of `restored`), distinct `#prepare`/`#apply` labels during re-patch, and missing `refreshControls()` call on language switch.
- Fixed provider card toggle state rollback on save failure, missing `profile.revision` in `duplicate`, missing RU diagnostic strings in `diagnosticMessages`, removed dead `#window-title-version` reference, and removed stale `OVDEBUG` logging in `scripts/ui-smoke.cjs`.

---

## Русский

## [2.1.3] — 2026-12-22

### Изменено
- Все квадратные чекбоксы по всему приложению (основной UI AGAVA, Shadow DOM-поповер в пикере Antigravity и десктоп-патчер) заменены на единые тумблеры-переключатели в стиле свитчей на карточках провайдеров (`36×20px` стандартный, `30×17px` компактный в карточках моделей и поповере пикера, плавные переходы `0.16s ease` и мягкое кольцо фокуса) с полным сохранением `input[type="checkbox"]`, кликов по `<label>` и клавиатурной навигации.
- Чипы уровней `Thinking effort` оформлены как аккуратные кликабельные пилюли с акцентной заливкой выбранных уровней и скрытым доступным `input[type="checkbox"]` без громоздкого свитча внутри.
- Все цвета трека, рамки, приглушённого бегунка, акцентного фона и контрастного бегунка привязаны строго к CSS-переменным темы для тёмных, светлых и кастомных тем Antigravity (с автоподбором контраста бегунка в поповере по яркости акцента).
- В `LEGACY_VERSIONS` добавлена версия `'2.1.2'` для чистого `Safe Re-patch` с `2.1.2` на `2.1.3`.

## [2.1.2] — 2026-12-22

### Изменено
- Кнопки установки, переустановки (`Safe Re-patch`) и восстановления в десктоп-патчере теперь остаются активными при запущенной Antigravity (отключаются только при реальных блокерах: неверном пути, несовместимых паттернах или уже выполняющейся операции).
- Перед установкой или восстановлением при запущенной Antigravity показывается локализованное окно предупреждения (EN / RU) с подтверждением её закрытия: при отмене Antigravity не трогается и операция не запускается; при согласии штатно завершаются только процессы Antigravity с ожиданием освобождения `app.asar`, после чего операция продолжается автоматически (при таймауте выводится понятная ошибка без изменения файлов). Если Antigravity закрыта, операция выполняется сразу без лишнего окна.
- В `LEGACY_VERSIONS` добавлена версия `'2.1.1'` для чистого `Safe Re-patch` с `2.1.1` на `2.1.2`.

## [2.1.1] — 2026-12-22

### Исправлено
- Полностью удалён DOM-фолбэк инжект пункта `Max` из `embedded.cjs`, который ошибочно добавлял `Max` в подменю `Thinking effort` стоковых моделей (например `Gemini Neon`) и в самый низ общего списка моделей; нативный `Max` из каталога для кастомных моделей AGAVA сохранён и работает штатно.
- Исправлено мгновенное закрытие поповера настроек модели после клика по чекбоксам и полям: добавлен перехват `focusin`/`focusout` и интерактивных событий, проверка клика снаружи переведена на `composedPath()` (с учётом Shadow DOM), убрано автозакрытие при перерисовке или закрытии пикера, а приходящие после сохранения обновления `data.models` синхронизируются в открытый поповер на месте без сброса фокуса.
- В `LEGACY_VERSIONS` добавлена версия `'2.1.0'` для чистого `Safe Re-patch` с `2.1.0` на `2.1.1`.

## [2.1.0] — 2026-12-22

### Добавлено
- Нативная поддержка уровня `Max` в `Thinking effort` (`low`, `medium`, `high`, `extra-high`, `max`) и селектор отображаемых уровней в настройках модели (2+ уровня создают штатное подменю; 0–1 уровень оставляет 1 слот и дефолтный `Уровень рассуждений`; старые конфиги с `supportsThinking: true` сохраняют дефолт из 4 уровней).
- Компактная нативная 14px мини-иконка настроек (шестерёнка) слева от каждой кастомной модели AGAVA в пикере Antigravity (ровно в слоте логотипа, включая строки с `Thinking effort`) с Shadow DOM-поповером в теме IDE (`Окно контекста`, `Максимум токенов ответа`, `Температура`/`Top P` при включённых доп. параметрах, `Разрешить изображения` и `Дополнительные параметры моделей`; без `Параметра лимита токенов Chat` и дублирующего `Thinking effort`). События внутри поповера изолированы, изменения сохраняются и применяются сразу.
- Полный очищенный текст ошибки провайдера в **Проверке моделей** (HTTP-статус, `error.code`/`error.type`, `error.message` или очищенный фрагмент текста/HTML до ~1500 символов без утечки ключей и токенов) в читаемом блоке с переносом строк.
- Компактный блок с последней свежей ошибкой апстрима прямо над строкой `Model unavailable, retrying in ...` в чате Antigravity с обновлением на месте при тике таймера и автоматическим удалением при исчезновении ретрая или успешном ответе модели.

### Изменено
- `Early compaction` временно отключено и скрыто из UI и рантайма (включая старые включённые флаги), при сохранении обратной совместимости старых конфигов и полного контекста/usage провайдера.
- Чекбокс `Включить штатный выбор Thinking effort` заменён на **Дополнительные параметры моделей** (в выключенном состоянии `Температура` и `Top P` скрыты без потери сохранённых значений).
- Расширено распределение placeholder-слотов: 2-проходное резервирование и переполнение диапазона `400..599` в `600..1650` (в пределах диапазона `MODEL_PLACEHOLDER_M*` Antigravity) без коллизий при большом числе моделей с несколькими уровнями.
- Чекбоксы в поповере пикера и основном UI AGAVA приведены к единому мягкому скруглённому стилю в цветах темы IDE (`16×16px`, радиус `5px`, плавные переходы, скруглённая галочка и мягкое кольцо фокуса) без влияния на тумблеры провайдеров и чипы уровней.
- Добавлен путь `Safe Re-patch` с `2.0.3` на `2.1.0`, обновлены метаданные и регрессионные тесты.

### Исправлено
- Исправлен `defaultThinkingSuffix` — теперь передаётся суффикс (`extra-high`, `max` и т.д.), а не внутренний алиас уровня.
- Исправлено отсутствие шестерёнки у сгруппированных строк `Thinking effort` (включая склеенные `<span>` без пробела и хвостовую стрелку подменю): сопоставление учитывает суффиксы уровней, а иконка вставляется в левый слот логотипа без смещения текста и без конфликта с правым подменю.
- Устранены ложные срабатывания блока `#agava-upstream-error` на текст сообщений, `Queued Messages`, `<code>`/`<pre>`, поля ввода и контейнеры сообщений (строгое совпадение с короткой статусной строкой ретрая); исправлена обрезанная правая рамка (`box-sizing: border-box; width: 100%; max-width: 100%; min-width: 0`) и добавлена вертикальная прокрутка (`max-height: 120px`) для длинных ошибок.

## [2.0.3] — 2026-12-21

### Добавлено
- В блок **Глобальный по умолчанию** на вкладке `System prompt` добавлена рабочая галка **Сохранять системную базу Antigravity (инструменты, субагенты, артефакты, пути)** (показывается и активна при выборе `Replace` + `Свой текст`): для кастомных провайдеров/моделей AGAVA с режимом «Наследовать глобальный» можно сохранять базу Antigravity или выполнять полную Raw-замену. Настройка хранится отдельно в `systemPrompt.preserveIdeBase` (по умолчанию `true` для старых конфигов) и полностью изолирована от `googlePreserveIdeBase`.

### Исправлено
- Исправлена подстановка текста встроенного пресета в поле `Текст системного промпта` блока **Глобальный по умолчанию**: текст теперь автоматически подставляется при первичной загрузке вкладки (если сохранённый текст пуст) и сразу при переключении пресета, без затирания `Свой текст` и ручных правок.
- Исправлен склеенный текст между белой подписью и серой подсказкой (`пути)При снятии...`) у галки сохранения базы в обоих блоках (**Google** и **Глобальный по умолчанию**), а также у аналогичных галок в модалке провайдера, в локалях RU и EN.

## [2.0.2] — 2026-12-20

### Изменено
- Обновлена подпись счётчика моделей на карточках провайдеров: `{active}/{total} моделей активно` (RU) и `{active}/{total} models active` (EN).
- В `patcher.cjs` добавлена версия `2.0.1` в `LEGACY_VERSIONS` для чистого апгрейда `2.0.1 → 2.0.2`.

### Исправлено
- Кнопка закрытия `×` во встроенном окне AGAVA перенесена в нормальный поток в верхнюю строку `<main>` (`.window-topbar`): ровно выровнена, не налезает на `#notice`, заголовки и кнопки и уходит вместе с прокруткой вместо залипания поверх контента.
- Унифицирован дизайн и адаптация под темы IDE в модальном окне редактирования/добавления провайдера и моделей: `--surface-dialog` привязан к `--background`, вложенные карточки `.preset-box` / `.model-form` / `.subpanel` используют `--panel`, а цвета предупреждений, ошибок и подложки обновляются для тёмных, светлых и кастомных тем.

## [2.0.1] — 2026-12-20

### Изменено
- Удалена секция правил промпта для моделей со вкладки `System prompt` (`index.html`, `renderer.js`, `i18n.js`, `style.css` и глобальный резолв); старые `modelRules` в существующем `config.json` тихо игнорируются без ошибок. Индивидуальные настройки промпта кастомных провайдеров/моделей во вкладке `API providers` сохранены без изменений.
- Полностью развязаны блоки `Глобальный по умолчанию` и `Google (модели Antigravity)`: Google-блок никогда не наследует и не использует значения из `Global default` (если Google override выключен, встроенные Google-запросы не модифицируются даже при включённом глобальном промпте), а `Global default` действует строго для кастомных провайдеров/моделей AGAVA с режимом «Наследовать глобальный».
- В `patcher.cjs` добавлена версия `2.0.0` в `LEGACY_VERSIONS` для чистого апгрейда `2.0.0 → 2.0.1`.

### Исправлено
- Перетаскивание оверлея ограничено исключительно иконкой AGAVA (`.brand-icon`) в левом верхнем углу сайдбара; с заголовков и остальных областей drag и `cursor: grab` убраны.
- Исправлен телепорт в центр при закрытии оверлея после перетаскивания: смещения `--drag-x` / `--drag-y` сохраняются на время анимации закрытия и сбрасываются только после её завершения (либо перед новым открытием).

## [2.0.0] — 2026-12-20

### Добавлено
- Встроенный прозрачный безрамочный `WebContentsView`-оверлей настроек внутри Antigravity (с откатом на защищённый `BrowserWindow`), открывается кнопкой в боковой панели или настраиваемой клавишей `F2–F11` (по умолчанию `F8` или режим только по кнопке).
- Динамическое считывание и живая синхронизация любых тем IDE — тёмных, светлых и кастомных (`background`, `sidebar`, `panel`, `input`, `button`, `buttonHover`, `selection`, `foreground`, `muted`, `line`, `outline`, `accent`, `accentHover`, `accentOutline`, `link`, `onAccent`), а также автоподхват активной темы Antigravity в standalone-лаунчере (`src/core/launcher-theme.cjs`) даже до патча и через кэш `theme-snapshot.json`.
- Сервисный лаунчер для патча, безопасной переустановки, выбора и отката бэкапа, чистого перезапуска IDE, проверки обновлений, дампов паттернов, выбора источника паттернов и сброса прокси.
- Минималистичные карточки провайдеров с переключателем вкл/выкл, счётчиком `{active}/{total}`, инлайн-SVG иконками и поиском по имени, `model ID` и `base URL`.
- Режим системного промпта `Prepend` наряду с `Replace` и `Append` во всех слоях ядра, валидации, роутера и UI.
- Опциональное логирование `settings.debugLogging` с ротацией и маскировкой секретов в `%LOCALAPPDATA%\AGAVA\logs`.
- Динамические паттерны (`patterns.json`, `patterns.cjs`, `pattern-dumper.cjs`), выбор источника паттернов в лаунчере (`Оригинальные (встроенные)`, `Последний дамп`, пользовательский JSON `Путь к файлу`) и многоразмерный набор иконок AGAVA (`icon.ico`, `icon.png`, `icon-256.png`, `icon-64.png`, `icon-32.png`).
- Регрессионные тесты на загрузку инжектированных `meta.cjs` / `bootstrap.cjs` без `package.json` AGAVA, выбор источника паттернов и встраивание кастомных паттернов, родительское окно диалогов в overlay-режиме, `allowDisabled` с реальным `RelayManager`, `agava:list-models` с расшифровкой ключей, апгрейд `1.2.1 → 2.0.0` и повторный re-patch `2.0.0 → 2.0.0`, подмену промптов Google (`Replace`/`Prepend`/`Append`), фильтрацию CLI-флагов в валидации model ID, проброс кастомной темы и страховочный таймер анимации оверлея.

### Изменено
- Порог `Early compaction` по умолчанию (`compactionPercent`) изменён с `70%` на `80%` (опция остаётся opt-in: `earlyCompaction: false`).
- В `patcher.cjs` условие `canUpgrade` теперь принимает любой валидный semver `bridgeVersion !== RUNTIME_VERSION` при наличии проверенного чистого бэкапа; `LEGACY_VERSIONS` обновлён до `0.x` и `1.x` включая `1.2.1`.
- В режиме `Replace` для XML-промптов заменяется `<identity>` и вырезается стоковый блок `<guidelines>`, при этом сохраняются `<communication_style>` и все технические секции Antigravity (`<artifacts>`, `<conversation_transcript>`, `<slash_commands>`, `<messaging>`, `<subagents>`, `<skills>`, `<featured_plugins>`, `<user_information>`).
- Единый каталог данных перенесён в `%LOCALAPPDATA%\AGAVA` (переопределяется `AGAVA_DATA_DIR`) с идемпотентной миграцией копированием из старых путей `1.x`.
- Детали ошибок провайдера 4xx ограничиваются и маскируются перед пробросом; переполнение контекста мапится в Gemini HTTP `400` / `INVALID_ARGUMENT`.
- Версия проекта унифицирована на `2.0.0` во всех манифестах, рантайме, патчере, паттернах, UI, тестах и документации.

### Исправлено
- Исправлены вызовы `dialog.showMessageBox` / `showSaveDialog` / `showOpenDialog` в overlay-режиме: теперь передаётся реальный `BrowserWindow` хоста вместо plain-объекта шима.
- Исправлено зависание открытия `WebContentsView`-оверлея: добавлена подписка на `dom-ready`, синхронизация `initial.overlayState`, мгновенное открытие при `reducedMotion` и страховочный таймер `50 мс` рядом с `requestAnimationFrame`.
- Исправлена проверка `agava:test-model` на выключенных профилях с `relay.enabled: true` через `allowDisabled` в `RelayManager.ensure` с гарантированной остановкой временного реле после завершения диагностики.
- Исправлен `agava:list-models`: выполняется расшифровка сохранённых ключей и заголовков, убраны лишние `content-type`/`content-length` из GET, учитывается настроенный прокси/реле.
- Ошибка отсутствующего `relayManager` в `providerRequest` теперь классифицируется как `configuration` вместо `network`.
- Исправлена строгая валидация model ID в `router.cjs` и `pattern-dumper.cjs` — отфильтровываются CLI-флаги (например `--cloud_code_endpoint`) и строки с подстроками `code`/`gas`.
- Исправлен краш запуска пропатченной Antigravity (`Cannot find module '../../package.json'`): `src/core/meta.cjs` проверяет имя пакета AGAVA и безопасно откатывается на встроенную версию `'2.0.0'`, не читая манифест Antigravity.
- Переделан блок восстановления из бэкапа в лаунчере: удалены дублирующиеся кнопки внутри элементов списка, добавлен выбор бэкапа по клику (`aria-selected="true"`) и одна общая кнопка `Восстановить оригинал…` снизу.
- Выровнена типографика (`font-family`, `font-size`, `line-height`) соседних уведомлений, баннеров, кнопок и подписей в `src/desktop/style.css` и `src/core/ui/style.css`.
- Исправлено центрирование и перетаскивание встроенного оверлея, fallback-`BrowserWindow` и лаунчера: окна всегда открываются строго по центру (сброс сохранённого drag-сдвига/трансформации), в `.embedded-overlay` отключён `-webkit-app-region: drag` для плавного pointer-capture drag за шапку/верх сайдбара без рывков и перехвата кликов по интерактивным элементам (`button`, `input`, `select`, `textarea`, `a`, `label`).
- Исправлено извлечение model ID из URL для GenAI-маршрутов (`/models/<id>:streamGenerateContent`) при применении правил по моделям и сохранение не-текстовых частей в многочастных `systemInstruction.parts`.
- Исправлено чтение `#google-prompt-default-preset` вместо `#google-prompt-preset` в `readGooglePromptCombined` и `syncGooglePromptOptions`, восстановлена работа режима `Custom` и Raw-переключателя.
- Убраны захардкоженные чёрные и синие цвета в `src/core/ui/style.css`, перебивавшие переменные кастомных тем IDE на сайдбаре, полях ввода, кнопках, активных пунктах меню и акцентах.
- Исправлено обрезание заголовка `System prompt` и наползание липкого баннера `#notice` на описание под заголовком.
- В лаунчере исправлено уведомление после установки (`applied` вместо `restored`), разделены подписи `#prepare`/`#apply` при переустановке патча и добавлен вызов `refreshControls()` при смене языка.
- Добавлен откат визуального состояния тоггла карточки провайдера при ошибке сохранения, передача `profile.revision` в `duplicate`, русские переводы ошибок диагностики в `diagnosticMessages`, удалена мёртвая ссылка `#window-title-version` и отладочный вывод `OVDEBUG` из `scripts/ui-smoke.cjs`.
