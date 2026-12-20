# AGAVA 2.0.0 — Руководство пользователя

## Расположение данных
Все конфиги, логи, бэкапы и служебные файлы AGAVA хранятся в `%LOCALAPPDATA%\AGAVA`:
- `config.json` — профили, глобальные обходы, системные промпты, `settings.debugLogging`;
- `logs/` — компактные события (`session-YYYY-MM-DD.jsonl`) и подробные Debug-логи (`debug-traffic-YYYY-MM-DD.jsonl`);
- `backups/` — зеркало оригинальных `app.asar` и `receipt.json`;
- `runtime/` — служебные файлы времени выполнения;
- `dumps/` — отчёты и черновики `patterns.json` от `pattern-dumper.cjs` (рабочий `patterns.json` не перезаписывается);
- `patterns-cache.json` — последний валидный `patterns.json`, загруженный из GitHub.

При первом запуске 2.x старые данные 1.x (`~/.antigravity-openai-bridge`, `%APPDATA%\Antigravity OpenAI Bridge\config`, бэкапы `openai-bridge-backup-*`, старые debug-логи) **копируются** в новую папку. Старые файлы не удаляются и не перезаписываются. Для тестов путь переопределяется переменной `AGAVA_DATA_DIR`.

## Встроенное окно внутри Antigravity
- Открытие: кнопка **AGAVA** в строке Settings/Настройки (выровнена в футере сайдбара, новая иконка со скруглением) или глобальный хоткей `F2–F11` (по умолчанию `F8`). Хоткей регистрируется только пока окно Antigravity или AGAVA в фокусе и снимается при потере фокуса; в «Статус и логи → Хоткей» можно выбрать любую `F2–F11` или режим «Только кнопка».
- Закрытие: `Esc`, повторный хоткей/клик по кнопке или кнопка закрытия. Клик по кнопке всегда закрывает видимое окно, даже если фокус ушёл в IDE. Окно скрывается, а не уничтожается, и закрывается при выходе из Antigravity.
- Вкладки: **Профили API / Relay**, **Обходы**, **Системный промпт**, **Статус и логи**.

### Профили API / Relay
- Кастомные провайдеры (OpenAI Chat, OpenAI Responses, Anthropic Messages), 7 встроенных пресетов + Custom, smart setup, discovery моделей.
- Прокси профиля: Direct, System Windows, Global (как в «Обходах»), свой URL `http(s)://`, `socks5://`, `socks5h://` с удалёнными хостами и `user:pass`.
- Пароли прокси маскируются (`***@`) в UI, экспорте, логах и статусах; при редактировании маска сохраняет исходные креды.
- Экспорт/импорт профилей не включает ключи и заголовки.

### Обходы
- **Отдельный прокси для Antigravity**: режим Custom (например FlClashX `http://127.0.0.1:7890`), System или Direct.
- **Проброс в дочерний процесс**: `HTTP_PROXY/HTTPS_PROXY/ALL_PROXY` + `NO_PROXY=127.0.0.1,localhost,::1`.
- **Без fallback на Direct**: при недоступном прокси возвращается явная ошибка `EPROXYUNAVAILABLE`.
- Проверка прокси с задержкой, активный маршрут, кнопка перезапуска Antigravity, локальный Login Doctor и ссылка проверки OAuth.

### Системный промпт
- Глобальный по умолчанию (режим, пресет, текст, включение) — наследуется кастомными профилями с **Наследовать глобальный**.
- Для встроенных моделей Google: отдельный переключатель, режим, пресет Google по умолчанию (`OpenCode Style`) и свой текст.
- Правила под модели: область (Google / кастомные / все), `modelId` точно или маска `*`, пресет, режим (inherit/replace/append), свой текст и вкл/выкл.
- Приоритет: правило модели -> группа (Google/Custom) -> глобальный пресет. Встроенные Claude-модели и служебные запросы Git/Google не изменяются.

### Статус и логи
- Версия рантайма, активный маршрут, перезапуск Antigravity, открытие папки данных.
- Тумблер **Логировать всё (Debug)** применяется сразу без перезапуска IDE.
- При включённом Debug показывается предупреждение (в логи пишутся тексты промптов и ответов), размер папки логов, кнопки «Открыть папку логов» и «Очистить логи».
- Маскировка секретов: `Authorization`, `x-api-key`, cookies, Bearer/JWT/Google-токены, query-токены и `user:pass` в URL; при этом обычные параметры `max_tokens`/`token_count` не маскируются.
- **Хоткей**: выбор `F2–F11` или «Только кнопка», статус регистрации в фокусе и ошибка, если клавиша занята.
- **Паттерны**: источник (встроенные / локальный кэш / GitHub), версия схемы и версия паттернов, время последнего обновления, кнопки «Сдампить паттерны» (сводка ok/missing/ambiguous и пути к отчёту/черновику в `dumps/`), «Обновить из GitHub», «Открыть папку dumps/» и «Сбросить на встроенные».

## Тонкий сервисный лаунчер AGAVA.exe
- **Antigravity integration**: статус патча, версия Antigravity и рантайма, выбор папки, подготовка и установка патча. Для непроверенных версий требуется подтверждение CAUTION.
- **Restore backup**: список проверенных бэкапов из `%LOCALAPPDATA%\AGAVA\backups` и откат оригинального `app.asar`.
- **Service actions**: чистый перезапуск Antigravity (завершение `Antigravity.exe`, `language_server.exe`, `language_server_windows_x64.exe` + повторный запуск) и проверка обновлений AGAVA на GitHub `xroneyaa/AGAVA`.
- **Emergency**: открыть папку данных, открыть логи, сбросить настройки прокси (глобальный отдельный прокси и прокси профилей).
- Подсказка RU/EN: все настройки моделей, прокси, промптов и Debug-логирования открываются внутри Antigravity кнопкой **AGAVA** или `F8` (настраивается).

## Поддерживаемые версии Antigravity
`2.39.0` и `2.41.1`. Другие совместимые версии требуют явного подтверждения CAUTION; оригинальный бэкап создаётся автоматически.

## Сборка
```powershell
npm run check
npm test
node scripts/ui-smoke.cjs
$env:CSC_IDENTITY_AUTO_DISCOVERY = "false"
npm run build:win
```

Все логирование встроено в основную сборку; отдельной ветки или сборки debug нет.

## Settings in 2.0.0 / Настройки 2.0.0

- **Model checks / Проверка моделей** opens from the sidebar or a saved provider editor. Requests run only after explicit confirmation.
- **System prompt → Per-model prompt rules** contains **Dump Google models / Сдампить модели Google** and the model picker. It merges the runtime discovery cache, saved static app.asar dumps and custom profiles. Dumping reads only the selected archive; it does not write into Antigravity.
- **As in Antigravity / Как в Antigravity** is the default theme. The overlay samples computed IDE colors and font on open and while visible, validates contrast, and falls back to the static graphite palette.
- Drag the titlebar inside the IDE; click the backdrop, press Escape or use the close button to hide. Fast F8/button toggles cancel pending removal. If WebContentsView is unavailable, AGAVA uses a guarded separate window.
- Provider 4xx errors keep a short redacted explanation. Context overflow becomes HTTP 400 / INVALID_ARGUMENT with “The input token count exceeds the maximum number of tokens”. No history truncation or automatic provider retry is added.
- The deprecated client-state compatibility checkbox is removed; legacy values are ignored.
