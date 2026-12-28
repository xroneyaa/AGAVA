# AGAVA 3.1.1 (Hotfix)

Windows x64 · Portable Launcher: `AGAVA-3.1.1-windows-x64.exe`

SHA-256: `c61365802a1bbc6bc3043e7478d87434f61c3af5bcd041c435f4eda6f92f005d`

---

## English

### Hotfix Summary

1. **`Google Web` tool-call JSON corruption fixed (`browser.cjs`, `bridge.cjs`)**
   - **`GEMINI_INSPECT_EXPR` verbatim `<code-block>` extraction**: Replaces `<code-block>` and standalone `<pre><code>` nodes with placeholders before stripping buttons/UI noise, reads raw `codeElement.textContent`, and restores them as fenced blocks with a safe backtick length and language header (no `Copy code` / `Копировать код` / `Фрагмент кода` noise). Preserves `\"`, `\\n`, `__name__ == "__main__"`, and `OPS[type(node.op)](...)` byte-for-byte.
   - **Fenced `agava_tool_call` protocol**: `[AGAVA TOOL PROTOCOL]` and `buildAttachmentComposerPrompt` now require fenced ```` ```agava_tool_call ```` blocks containing strictly valid JSON for one tool call per block (no comments, no XML wrappers).
   - **Parser & stream filter**: `parseAgavaToolCalls` and `createToolCallStreamFilter` handle ```` ```agava_tool_call ```` (priority), strict-envelope unmarked ```` ``` ```` blocks (emitted when `gemini.google.com` strips the unknown language name to `"Code snippet"` / `"Фрагмент кода"`), and backward-compatible bare `<agava_tool_call>...</agava_tool_call>` outside code blocks. Plain ```` ```python ```` / ```` ```js ```` / unmarked ```` ```json ```` examples never trigger tool calls.
   - Verified live on `gemini.google.com` (`Helium`): `write_file` parsed cleanly with intact quotes, `__name__ == "__main__"`, and `OPS[type(node.op)](...)`, with zero leaked tool markup in `visibleText` or streamed output.

2. **`Orchestrator` panel micro-scroll eliminated (`model-menu-runtime.js`)**
   - Measures real rendered list height via `useLayoutEffect`/`ref` and tracks the maximum across `Orchestrator` and `Executor` tabs instead of relying solely on fixed height estimates.
   - When `targetHeight <= Math.min(440, window.innerHeight - 200)`, sets `overflowY: 'hidden'` and `scrollTop = 0` (physically impossible to micro-scroll; `scrollHeight === clientHeight`).
   - Switches to `overflowY: 'auto'` only when content genuinely overflows the ceiling (e.g. 18+ models), keeps outer `agava-orchestrator-submenu` `overflowX/overflowY: 'hidden'`, and preserves `<= 1px` tab-switch stability and exact 1-to-1 width sync with the main `Model` menu.

### Upgrade Notes
- Added `'3.1.0'` to `LEGACY_VERSIONS` for seamless `Safe Re-patch` upgrades (`3.1.0` → `3.1.1`).

---

## Русский

### Что исправлено

1. **Порча JSON в tool-calls `Google Web` Markdown-рендерером `gemini.google.com` (`browser.cjs`, `bridge.cjs`)**
   - **Дословное извлечение `<code-block>` в `GEMINI_INSPECT_EXPR`**: Перед удалением кнопок и шума каждый `<code-block>` / отдельный `<pre><code>` заменяется на плейсхолдер, текст читается напрямую из `codeElement.textContent` (без `Copy code` / `Копировать код` / `Фрагмент кода`) и возвращается как fenced-блок с безопасным ограждением. Символы `\"`, `\\n`, `__name__ == "__main__"` и `OPS[type(node.op)](...)` сохраняются полностью.
   - **Fenced-протокол `agava_tool_call`**: `[AGAVA TOOL PROTOCOL]` и `buildAttachmentComposerPrompt` требуют оборачивать каждый вызов инструмента в fenced-блок ```` ```agava_tool_call ```` со строго валидным JSON (без комментариев и XML-тегов).
   - **Парсер и потоковый фильтр**: `parseAgavaToolCalls` и `createToolCallStreamFilter` обрабатывают ```` ```agava_tool_call ```` (приоритетно), безымянные ```` ``` ```` блоки со строгим конвертом (когда `gemini.google.com` заменяет неизвестный язык на `"Фрагмент кода"` / `"Code snippet"`) и обратную совместимость с голыми `<agava_tool_call>...</agava_tool_call>` вне код-блоков. Обычные ```` ```python ```` / ```` ```js ```` / ```` ```json ```` не исполняются как инструменты.
   - Проверено вживую на `gemini.google.com` (`Helium`): вызов `write_file` распарсился без потерь (`"`, `__name__ == "__main__"`, `OPS[type(node.op)](...)`), утечек в `visibleText` и стриме нет.

2. **Убран микро-скролл в панели `Orchestrator` (`model-menu-runtime.js`)**
   - Реальная натуральная высота списка измеряется в `useLayoutEffect`/`ref` с сохранением максимума между вкладками `Orchestrator` и `Executor`.
   - Когда всё помещается (`targetHeight <= Math.min(440, window.innerHeight - 200)`), выставляется `overflowY: 'hidden'` и `scrollTop = 0` — любой микро-скролл физически исключён (`scrollHeight === clientHeight`).
   - `overflowY: 'auto'` включается только при реальном переполнении (например, 18+ моделей). Сохранены `overflowX/overflowY: 'hidden'` на внешнем контейнере, дельта `<= 1px` при переключении вкладок и точная ширина 1-в-1 с главным меню `Model`.

### Обновление
- Добавлена версия `'3.1.0'` в `LEGACY_VERSIONS` для чистого обновления `Safe Re-patch` (`3.1.0` → `3.1.1`).
