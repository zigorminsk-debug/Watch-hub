# Архитектура Watch-Hub

## Общая схема

```
┌──────────────────────── Electron (Windows) ────────────────────────┐
│  Renderer (HTML/CSS/JS, без сборки)       Main process (Node.js)   │
│  src/renderer/*  ── window.watchhub ──IPC──► src/main/main.js      │
│        ▲            (preload.js,                 │                 │
│        │             contextIsolation)           ▼                 │
│        │                                  src/core/api.js          │
│        │                                         │                 │
│   браузерный режим:                    ┌─────────┴──────────┐      │
│   dev/server.js  POST /api/<method> ──►│ engine.run(data)   │      │
│                                        │  rules → behavior  │      │
│                                        │  → graph → risk    │      │
│                                        └─────────┬──────────┘      │
│                                           src/core/store.js        │
│                               %APPDATA%\Watch-Hub\data\*.json      │
└────────────────────────────────────────────────────────────────────┘
   ▲ импорт: JSON / NDJSON / CSV / EML     tools/collector/*.ps1 (журналы Windows)
```

* **Ядро (`src/core`) — чистый Node.js без зависимостей** и без нативных модулей: тестируется `node --test`, одинаково работает в Electron и в браузерном режиме.
* **GUI — обычный HTML** без фреймворков и сборщиков: правка → перезапуск.
* **Один API** (`createApi(dataDir)`) — все методы принимают объект, возвращают JSON. В Electron вызываются через IPC-канал `api`, в браузерном режиме — через HTTP.

## Модули ядра

| Файл | Ответственность |
|---|---|
| `util.js` | Нормализация текста, хеш FNV-1a, ГПСЧ, работа с доменами/датами, уровни критичности |
| `defaults.js` | Политика по умолчанию: домены, конкуренты, honeytoken'ы, словари, текстовые объекты, пороги |
| `content.js` | Словари (Unicode-границы слов, склонения), текстовые объекты (+Луна), honeytoken'ы, упоминания конкурентов |
| `fingerprint.js` | Цифровые отпечатки (шинглы 5 слов), сравнение containment |
| `extract.js` | Текст из txt/html/docx/xlsx/pptx/odt/pdf (свой ZIP-ридер на zlib) |
| `pdf.js` | PDF без зависимостей: FlateDecode, ObjStm, ToUnicode/Identity-H, Differences, WinAnsi/1251 |
| `weblogs.js` | Журналы прокси Squid / W3C Extended / Apache combined → агрегированные веб-события |
| `dbprint.js` | Отпечатки выгрузок БД (солёные хеши ячеек), поиск записей в тексте событий |
| `imap.js` | Минимальный IMAP-клиент (TLS/STARTTLS, LOGIN, EXAMINE, UID SEARCH/FETCH) только на чтение |
| `importers.js` | Разбор CSV (автоопределение разделителя и типа), JSON/NDJSON, EML (MIME, base64/QP, RFC 2047, кодировки) |
| `rules.js` | Анализ одного события: направление (входящее/исходящее), классификация адресатов/URL, 22 правила инцидентов |
| `behavior.js` | UEBA: дневные метрики, z-score от личной нормы и от коллег |
| `graph.js` | Граф коммуникаций, паттерны сговора, аффилированность, закупки, группы |
| `engine.js` | Оркестрация, стабильные ID инцидентов, вердикты, скоринг, группы риска |
| `watermark.js` | Canary trap: zero-width и homoglyph метки |
| `report.js` | Автономный HTML-отчёт |
| `store.js` | JSON-хранилище с атомарной записью и .bak |
| `demo.js` | Демо-компания с 6 сценариями угроз (детерминированный ГПСЧ) |
| `api.js` | Публичный API для GUI; IMAP-синхронизация; журнал действий аналитика (обёртка над изменяющими методами); секреты через внедряемый `options.secrets` (DPAPI в Electron) |

## Поток анализа (`engine.run`)

1. Контекст: сотрудники (e-mail → логин), контрагенты (домены), отпечатки.
2. Для каждого события `analyzeEvent` → контент, адресаты, флаги (outbound, sensitive, afterHours) → инциденты.
   ID инцидента = `I` + FNV-1a(`rule:eventId`) — стабилен между перезапусками, поэтому вердикты сохраняются в `incidentStatus`.
3. `analyzeBehavior` → аномалии.
4. `analyzeGraph` → граф, паттерны (`findings`), группы. ID паттерна = `F` + хеш(type, users, details).
5. Скоринг: сумма весов факторов → `score = 100·(1 − e^(−raw/25))`.
6. Результат кэшируется в `api.js` до изменения данных (`invalidate()`).

Производительность: демо 5 900 событий анализируется за ~0,4 с. Узкие места при росте: RELAY (перебор
исходящих событий получателя) и SYNC (окно по времени) — линейно-квадратичны; при >500 тыс. событий
нужен переход на SQLite и инкрементальный анализ (`ROADMAP.md`).

## Безопасность приложения

* `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`; рендерер не имеет доступа к Node.
* CSP: `default-src 'self'`, без inline-скриптов.
* Внешние ссылки открываются в системном браузере, навигация внутри окна запрещена.
* Все данные — локально в профиле пользователя; сеть приложением не используется.
* Хранилище не шифруется (🔜 ROADMAP: шифрование DPAPI, разграничение ролей аналитик/администратор, журнал действий аналитика).

## Как добавить…

* **Новое правило по событию** — `rules.js` (`add('RULE_ID', severity, title, details)`), затем отнести правило к группе риска в `engine.js` (`RISK_GROUPS`), добавить тест в `test/core.test.js`, описать в `docs/DETECTION_MECHANISMS.md`.
* **Новый паттерн графа** — `graph.js`, тип добавить в `RISK_GROUPS` и в словарь `TYPES` в `app.js` (view `findings`).
* **Новый словарь по умолчанию** — `defaults.js` (`dictionaries`), при необходимости правило в `rules.js` по `cats.<id>`.
* **Новый метод API** — `api.js` (доступен автоматически и в Electron, и в браузерном режиме).
* **Новый экран** — пункт в `index.html` (`data-view`), функция `views.<name>` и заголовок в `TITLES` в `app.js`.
