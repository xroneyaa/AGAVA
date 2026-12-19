<p align="center"><img src="src/desktop/assets/icon.png" width="112" height="112" alt="AGAVA logo"></p>

# AGAVA

**Antigravity Gateway for API Virtualization & Access**

OpenAI-совместимые API и локальные модели в **родном списке моделей Antigravity**.
Беседы, проекты и выполнение инструментов остаются в Antigravity; отдельный
Electron-менеджер управляет провайдерами, диагностикой и установкой интеграции.

[GitHub](https://github.com/xroneyaa/AGAVA) ·
[Скачать](https://github.com/xroneyaa/AGAVA/releases/latest) ·
[Руководство](docs/usage.md) · [История изменений](CHANGELOG.md) · [MIT](LICENSE)

**Версия 1.1.1 · Windows x64 · Русский / English.** Неофициальный экспериментальный
community-форк [xroneyaa/antigravity-openai-bridge](https://github.com/xroneyaa/antigravity-openai-bridge),
не продукт Google и не официальная BYOK-интеграция. Исходная MIT-атрибуция сохранена.
Проверенные версии **Antigravity App: 2.39.0 и 2.41.1**. Другие версии Antigravity App
с совместимой структурой модулей доступны с предупреждением **CAUTION** и явным
подтверждением пользователя (оригинальный бэкап создаётся автоматически); если нужные
якоря модулей не найдены, установка корректно блокируется с пояснением причины.
Fixtures-тесты не доказывают совместимость с конкретным живым API или успешный
перезапуск приложения.

Pet-проект для личного и разрешённого использования: не обходит региональные
ограничения, права доступа, квоты, OAuth, TLS или проверки идентичности. Используйте
только разрешённые вам API, клиенты и подключения.

## Скачать и запустить

На [странице релиза](https://github.com/xroneyaa/AGAVA/releases/latest) доступны:

| Файл | Назначение |
| --- | --- |
| [AGAVA-1.1.1-windows-x64.exe](https://github.com/xroneyaa/AGAVA/releases/download/v1.1.1/AGAVA-1.1.1-windows-x64.exe) | Portable-менеджер для Windows x64; Node.js пользователю не нужен |
| [AGAVA-1.1.1-source.zip](https://github.com/xroneyaa/AGAVA/releases/download/v1.1.1/AGAVA-1.1.1-source.zip) | Исходники по разрешающему списку, без пользовательских данных и Google binaries |
| [SHA256SUMS.txt](https://github.com/xroneyaa/AGAVA/releases/download/v1.1.1/SHA256SUMS.txt) | SHA-256 исполняемого файла и исходного архива |

EXE **не подписан цифровой подписью**: Windows может показать предупреждение о
неизвестном издателе. Логотип и сведения о версии не являются подписью. Проверяйте
источник и SHA-256; совпадение хеша подтверждает байты, а не доверие к автору.
Не отключайте защиту Windows или проверки подписи/прав ради запуска.

## Возможности 1.1.1

- **Исправлен порядок параллельных вызовов инструментов** (HTTP 400 / `ETOOLHISTORY`):
  все `tool`-ответы одного батча идут строго подряд до пользовательских вложений с
  картинками, включая случаи, когда `functionResponse` пришли в разных `contents`;
  добавлена явная проверка tool-истории для OpenAI Responses и Anthropic Messages.
- **Material You-inspired** интерфейс: фиолетовая (по умолчанию), зелёная и синяя
  тёмные палитры, RU/EN, поиск провайдеров и моделей, фильтр включённых моделей,
  вкладки редактора.
- **Подмена системного промпта в локальном реле** (главный переключатель
  `systemPromptEnabled`, режимы `append` / `replace` с обратной совместимостью
  старого `off`) для OpenAI Chat, OpenAI Responses и Anthropic Messages.
- **7 готовых пресетов + Custom**: **Uncensored / Raw**, **OpenCode Style**,
  **Minimal / Zero-Fluff**, **Surgical Debugger**, **Reverse Engineering / Deep
  Debug**, **Autonomous Runner**, **Architect / Safe Refactor** и полностью
  редактируемый **Custom**; выбор пресета подставляет текст в поле и применяется
  кнопкой «Применить пресет».
- **XML-обработка системного промпта Antigravity** (`preserveIdeBase`, единый
  чекбокс): в режиме `replace` аккуратно вырезаются только теги `<identity>`,
  `<guidelines>` и `<communication_style>` (регистронезависимо, multiline), а в
  начало подставляется текст пресета с кратким блоком форматирования Antigravity
  (кликабельные ссылки `[file.ext](file:///path)` и KaTeX только для формул).
  Остальные XML-блоки (`<artifacts>`, `<conversation_transcript>`, `<slash_commands>`,
  `<messaging>`, `<subagents>`, `<skills>`, `<featured_plugins>`,
  `<user_information>`, `<workspace>`, `<rules>`, `<environment>`, `<memories>` и
  другие) сохраняются без изменений. Для промптов без XML-тегов текст пресета
  безопасно добавляется в начало, не затирая исходный промпт. Снятие чекбокса
  включает Raw-режим (только для `Custom`) — полная замена `system`/`instructions`
  строго текстом пользователя. Старые поля `preserveIdeContext` /
  `preserveIdeToolsPrompt` маппятся на `preserveIdeBase` (по умолчанию `true`).
  Опционально сохраняется последний входящий системный промпт в
  `last-system-prompt.txt`.
- **Anthropic Messages API (`/v1/messages`)**: третий режим протокола в том же
  селекторе (`Chat` / `Responses` / `Anthropic`), заголовки `x-api-key` и
  `anthropic-version: 2023-06-01`, трансляция запросов (`system`, `max_tokens`,
  текст, изображения, `tool_use`/`tool_result`, `tools`), SSE-событий, tool calls,
  usage и ошибок с сохранением статуса; поддержка в диагностике и пресетах.
- Исправлен порядок сообщений Chat Completions для параллельных `tool_calls` с
  вложениями-картинками (все `tool`-результаты идут подряд до `user(image)`).
- Chat Completions, Responses и Anthropic Messages; пресеты OpenAI, Anthropic
  (Claude), DeepSeek, OpenRouter, Ollama, LM Studio и общего OpenAI-compatible API;
  собственные пресеты без секретов.
- Режимы **Provider default / Fast / Balanced / Deep**, необязательные параметры
  модели и локальный **Smart setup preview** с подтверждением, без сетевого поиска.
- Экспериментальное раннее сжатие контекста: отдельная галка и бюджет **50–95%**
  для каждой модели; по умолчанию выключено, исходный процент — **70%**.
- Встроенный per-profile loopback-релей внутри runtime Antigravity: менеджер
  не требуется держать открытым, отдельный процесс или задача входа не нужны.
- DeepSeek-совместимые текстовые потоки, история reasoning и согласование tool
  calls; пустой, неполный или reasoning-only итог не выдаётся за успешный ответ.
- Безопасный импорт/экспорт, оплачиваемая диагностика с подтверждением,
  локальная диагностика входа, проверенные бэкапы и опциональный watchdog.

Тему выбирают в шапке менеджера. По умолчанию используется **Фиолетовая / Purple**;
**Зелёная / Green** и **Синяя / Blue** меняют весь интерфейс менеджера. Выбор хранится
в [файле предпочтений менеджера](docs/usage.md#внешний-вид-и-сохранённые-данные)
`manager-preferences.json`, не в профилях. Смена темы не переписывает ключи,
параметры моделей, маршруты или интеграцию Antigravity.

## Два независимых бюджета

| Выбранная модель | Куда идёт запрос | Авторизация и оплата |
| --- | --- | --- |
| Встроенная Google/partner-модель | Исходный сервис Google | Штатный вход и доступный план Antigravity |
| Модель из профиля AGAVA | Настроенный API провайдера | Собственный API-ключ и баланс провайдера |

Подписка Google не оплачивает сторонние API; подписка ChatGPT не равна OpenAI
API billing. AGAVA не объединяет квоты, не переключает Google-аккаунты и не меняет
Google credentials, cookie, регион, тариф или доступность моделей.

## Быстрый старт

1. Запустите AGAVA и нажмите **Добавить провайдера / Add provider**.
2. Выберите пресет или задайте **Upstream Base URL**, **API mode**
   (**Chat Completions**, **Responses** или **Anthropic Messages**) и API-ключ. Для
   локального сервера ключ может не требоваться. Base URL включает API-префикс;
   конечный путь (`/chat/completions`, `/responses` или `/messages`) AGAVA добавляет
   сам. HTTPS обязателен, кроме HTTP на localhost.
3. Добавьте **точный model ID**. Сверьте контекст, максимальный вывод, изображения,
   tools и reasoning с документацией провайдера: пресет не доказывает возможности.
4. Сохраните профиль. Необязательный тест в **Диагностика / Diagnostics** выполняет
   реальные API-запросы и может оплачиваться; сначала требуется подтверждение.
5. Откройте **Интеграция / Integration → Установка / Installation**, проверьте
   выбранную установку и нажмите **Подготовить интеграцию / Prepare**. Создаются
   отдельный архив и план; запущенное приложение не заменяется.
6. Дождитесь завершения задач и **самостоятельно полностью закройте Antigravity,
   включая трей**. AGAVA не завершает процессы за вас.
7. Нажмите **Проверить / Check**, затем **Установить подготовленную интеграцию /
   Install prepared integration** и проверьте каталог в подтверждении.
8. Откройте Antigravity обычным способом и выберите свою модель в списке беседы.
   Для плана Google выбирайте встроенную модель.

После изменения моделей или релея **перезапустите Antigravity**; для новых лимитов
начните новую беседу. После обновления Antigravity старый подготовленный архив
не устанавливайте: проверьте поддерживаемую версию и подготовьте интеграцию заново.

## Модели и параметры

Пустые Temperature / Top P / Reasoning effort означают default провайдера, не ноль.
**Auto** может опустить неподдерживаемые sampling-параметры при reasoning;
**Manual** отправляет выбранные значения, но не делает их допустимыми для API.
Произвольный request JSON не добавляется. Maximum output tokens — не более
половины заданного контекста; реальный лимит API проверяйте отдельно.

**Smart setup preview** только предлагает недостающие настройки, не меняет URL,
не делает сетевых запросов и не сохраняет профиль. Базовые предложения 32 768
токенов контекста / 4 096 вывода — рабочие бюджеты, не обнаруженные лимиты.
Режимы Fast / Balanced / Deep и Autofill применяются только явно; неизвестным
моделям не приписываются image/reasoning capabilities.

### Раннее сжатие контекста — экспериментально

В **Модели → Параметры модели и бюджеты токенов** включите галку только у нужной
модели. Слайдер — **50–95%**, шаг 1%, default **70%**; при выключенной галке
недоступен и не влияет на работу. Режимы, Autofill и Smart setup сами галку не включают.

Настройка просит **штатный checkpointer Antigravity** использовать выбранную долю
Context window (округление вниз, минимум 4096), уменьшенные резервы и локальную
оценку токенов вместо `usage` шлюза. Эффективный бюджет обязан быть **строго больше
Maximum output tokens**; некорректное сочетание отклоняется без подмены значений.
Контекст и лимит вывода профиля, reasoning, URL и обычный payload не переписываются.

Нужна **интеграция AGAVA 1.1.0**, а не только новый менеджер: подготовьте её,
полностью закройте Antigravity, установите, сохраните галку, перезапустите приложение
и начните новую беседу. Момент срабатывания и локальная оценка приблизительны;
сжатие может стоить API-токены, занимать время и терять детали. Это **не доказанное
исправление Omni** или любого `Agent execution terminated due to error`;
реальная сессия Omni для этой функции не проверена. Завышенный контекст, большой
результат инструмента, unsupported reasoning или обрыв потока всё ещё могут вызвать
ошибку. Автоматического Continue, replay генерации или UI-вызова `/compact` нет.
[Подробности расчёта и ограничения](docs/usage.md#раннее-сжатие-контекста-экспериментально).

## Встроенный релей

Релей **выключен по умолчанию**. Для разрешённого подключения:

1. В профиле оставьте **настоящий upstream Base URL**, API mode, ключ и модели.
2. Во вкладке **Relay** включите **Use the bridge runtime relay**.
3. Выберите **Direct** (по умолчанию), **System** (существующий системный/env-прокси)
   или **Custom loopback proxy** — HTTP(S) localhost без credentials/пути/query.
4. При известной необходимости отдельно включите **Force upstream streaming**
   или **Filter recognized placeholder text**. Обе опции по умолчанию выключены;
   фильтр удаляет только известные `sub2api_placeholder` / `msg_subfirst_`.
5. Сохраните профиль и **перезапустите Antigravity**. Runtime поднимет релей при
   первом запросе; открытый менеджер не нужен. Tokenized loopback URL существует
   только в памяти: не копируйте его в профиль, пресет или отчёт.

**Integration → Runtime & relay → Start / Stop / Refresh** управляет только
диагностическими релеями текущего окна менеджера, не релеем внутри Antigravity.
Кнопки управления сами не отправляют запросов провайдеру. Релей слушает только
`127.0.0.1`, привязан к одному upstream, отклоняет браузерные запросы и не следует
redirect. Это не открытый forward proxy, VPN или внешний прокси-сервис.
[Полное руководство по релею, CONNECT-прокси и DNS](docs/usage.md#встроенный-релей-и-сеть).

## Обновление и совместимость данных

Переименование **не требует переноса данных**. Каталог
`~/.antigravity-openai-bridge` и внутренние `antigravity-openai-bridge` /
`openai-bridge` ID сохранены для совместимости: существующие профили и
зашифрованные ключи остаются на месте. Не переименовывайте их вручную.
Новый менеджер не обновляет установленный runtime автоматически; используйте
Prepare → закрытие Antigravity → Check → Install. Прямое обновление доступно
только для распознанного runtime и совпадающего проверенного оригинального бэкапа.

Старые Python-релеи, адреса на порту 17890 и задачи Windows не мигрируются и не
удаляются. Для разрешённого подключения явно укажите реальный upstream, включите
встроенный релей, сохраните и перезапустите Antigravity. Опциональный watchdog
выключен по умолчанию, ждёт закрытия приложения и никогда не завершает его сам.
[Установка, SHA-256-бэкапы и восстановление](docs/usage.md#интеграция-цепочка-бэкапов-и-watchdog).

## Безопасность и диагностика

- Ключи и custom headers защищены **Windows CurrentUser DPAPI**: нужен тот же
  пользователь Windows. Локальная конфигурация всё равно приватна; не публикуйте её.
- Для обмена используйте **Export**, а не копирование конфигурации. Экспорт и
  пресеты исключают ключи, headers, credentials, key hints и локальные ID; импорт
  создаёт новые профили с пустыми ключами, не перезаписывая существующие.
- API diagnostics: Text / Tools — по одному запросу; Sequence — до **3 оплачиваемых
  запросов** за запуск. Тестовый инструмент — числовое echo, без shell/файлов/сети.
  При первой ошибке тест останавливается, retry и protocol/route failover нет.
- Sign-in diagnostics только читает локальные признаки и извлекает проверенный
  Google HTTPS verification URL для самостоятельного входа; токены/cookie не меняет.
- OpenCode compatibility profile выключен по умолчанию; `User-Agent: opencode/2.5.1`
  допустим **только если провайдер явно разрешает такой клиент**, не для обхода отказа.
  Локальная нормализация 400/403 не меняет региональную доступность.
- Electron renderer изолирован: `contextIsolation`, sandbox, строгий CSP и
  проверка IPC sender/frame. Не отключайте TLS, права или проверки целостности.

[Полные границы безопасности и диагностики](docs/usage.md#диагностика-и-безопасность).
В issue приложите версии AGAVA/Antigravity, API mode и синтетический пример;
удалите ключи, приватные URL, заголовки, запросы и личные пути.

## Разработка и сборка

Требования: **Node.js 24**, npm; Windows для portable EXE, source ZIP и нативной
установки. Протокольные/архивные fixture-тесты также запускаются на Linux.

```powershell
npm ci
npm run check
npm test
npm start
```

Нативный smoke использует настоящий Electron/main/preload/IPC и одноразовые
синтетические данные без запросов провайдеру; проверяйте source и packed отдельно:

```powershell
node scripts/ui-smoke.cjs
npm run build:win
node scripts/ui-smoke.cjs --app-root release/win-unpacked/resources/app.asar
npm run source:zip
npm run checksums
```

Результаты сборки — в локальном каталоге `release/`. Эти команды **ничего не
публикуют** в GitHub Releases. Source ZIP собирается по allowlist без профилей,
секретов, Google ASAR, исполняемых сборок и скачанных toolchains. Перед PR выполните
`npm run check` и `npm test`; fixture/native smoke не заменяют ручную установку,
перезапуск и авторизованную live-сессию, которые нужно отмечать отдельно.

## English essentials

**AGAVA 1.1.1** is an unofficial, experimental MIT fork of xroneyaa's bridge for
**Antigravity App (verified: 2.39.0 / 2.41.1 on Windows x64; other versions with
compatible module anchors require explicit CAUTION confirmation)**, not a Google
product. It adds authorized OpenAI-compatible providers and local models to the native
picker; Google plans and third-party API billing remain separate. The RU/EN manager
has Purple (default), Green and Blue Material You-inspired themes; theme changes
only update manager preferences, never provider profiles or credentials. The optional
relay includes an enable toggle for system prompt override (`append` / `replace`;
legacy `off` remains compatible) across Chat, Responses and Anthropic Messages,
seven built-in presets (Uncensored / Raw, OpenCode Style, Minimal / Zero-Fluff,
Surgical Debugger, Reverse Engineering / Deep Debug, Autonomous Runner, Architect /
Safe Refactor) plus editable Custom, XML-aware IDE base preservation (`preserveIdeBase`;
replaces only `<identity>`, `<guidelines>` and `<communication_style>` while keeping
`<artifacts>`, `<user_information>`, `<skills>` and other IDE blocks, plus a short
Antigravity formatting block with clickable `file://` links and KaTeX for formulas;
non-XML prompts fall back to prepending safely; Raw mode is available for Custom),
and last-prompt capture to `last-system-prompt.txt`. Anthropic Messages (`/v1/messages`)
is available as a third API mode alongside Chat Completions and Responses.

Prepare integration, **close Antigravity yourself**, check, install, then restart.
Provider/relay changes need a restart. Early compaction is opt-in (50–95%, default
70%), uses approximate native estimates and is not a proven Omni fix. No access,
region, quota, OAuth or TLS checks are bypassed; 401/403/429 stop without retries or
failover. Windows builds are unsigned. Existing data paths/IDs are intentionally
unchanged; keys stay in place. See the [detailed guide](docs/usage.md).

## Лицензия и благодарности

[MIT](LICENSE), **Copyright (c) 2026 xroneyaa**; изменения форка — **seidk3k**.
[NOTICE](NOTICE.md) содержит происхождение и независимые interoperability references.
Google, Antigravity, OpenAI и другие названия принадлежат своим правообладателям.
AGAVA не одобрена Google, владельцами упомянутых продуктов или автором upstream.
