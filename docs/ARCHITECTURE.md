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

* **Ядро (`src/core`) — чистый Node.js без нативных модулей**: тестируется `node --test`, одинаково работает в Electron и в браузерном режиме.
  Единственная runtime-зависимость (с v0.5.0) — **tesseract.js** + языковые модели `@tesseract.js-data/rus|eng` для OCR
  (JS + WebAssembly, без нативного кода). Она опциональна: `ocr.js` подключает её лениво, без неё импорт работает без OCR.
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
| `pdf.js` | PDF без зависимостей: FlateDecode, ObjStm, ToUnicode/Identity-H, Differences, WinAnsi/1251; `extractPdfImages` — растровые страницы сканов (JPEG как есть, Flate → PNG) |
| `ocr.js` | OCR (tesseract.js, worker_threads, модели rus+eng офлайн): `OcrService` (очередь, тайм-аут, выгрузка после простоя), `needsOcr`, `ocrFile`, `processPendingOcr` (вложения с `_raw`) |
| `weblogs.js` | Журналы прокси Squid / W3C Extended / Apache combined → агрегированные веб-события |
| `dbprint.js` | Отпечатки выгрузок БД (солёные хеши ячеек), поиск записей в тексте событий |
| `ldap.js` | LDAP v3 клиент: BER, bind, search с Paged Results, LDAPS/StartTLS, фильтры RFC 4515 (вкл. extensible match) |
| `directory.js` | AD/LDAP → сотрудники; режим Windows через PowerShell/ADSI (`-EncodedCommand`, параметры через env) |
| `onec.js` | 1С: чтение .xlsx (sharedStrings, стили дат), поиск заголовка отчёта, словари колонок, CommerceML 2 |
| `merge.js` | Слияние справочников из разных источников (сотрудники, контрагенты), привязка сделок к логинам/контрагентам |
| `imap.js` | Минимальный IMAP-клиент (TLS/STARTTLS, LOGIN, EXAMINE, UID SEARCH/FETCH) только на чтение |
| `importers.js` | Разбор CSV (автоопределение разделителя и типа), JSON/NDJSON, EML (MIME, base64/QP, RFC 2047, кодировки) |
| `rules.js` | Анализ одного события: направление (входящее/исходящее), классификация адресатов/URL, 22 правила инцидентов |
| `behavior.js` | UEBA: дневные метрики по календарю, z-score от личной нормы с сезонностью (будни/выходные), от коллег; тренд за N дней; доступ к сетевым ресурсам вне роли |
| `graph.js` | Граф коммуникаций, паттерны сговора (вкл. NIGHT_LINK), аффилированность, сообщества и группы риска (Louvain) |
| `community.js` | Louvain для взвешенного неориентированного графа (детерминированный), модулярность |
| `procurement.js` | Закупки: DEAL_CONC, OVERPRICE, SPLIT_PURCHASE (дробление под порог тендера; строки одного документа `doc` = одна закупка) |
| `engine.js` | Оркестрация, стабильные ID инцидентов, вердикты, скоринг, группы риска |
| `watermark.js` | Canary trap: zero-width и homoglyph метки |
| `report.js` | Автономный HTML-отчёт |
| `store.js` | `openStore()`: SQLite (`node:sqlite`, WAL; таблицы `kv`, `events`, `analysis`) или запасной JSON-файл; миграция JSON → SQLite |
| `demo.js` | Демо-компания с 9 сценариями угроз (детерминированный ГПСЧ; сценарии S7–S9 добавлены в конце без ГПСЧ) |
| `api.js` | Публичный API для GUI; IMAP-синхронизация; журнал действий аналитика (обёртка над изменяющими методами); секреты через внедряемый `options.secrets` (DPAPI в Electron) |

## Поток анализа (`engine.run`)

1. Контекст: сотрудники (e-mail → логин), контрагенты (домены), отпечатки.
2. Для каждого события `analyzeEvent` → контент, адресаты, флаги (outbound, sensitive, afterHours) → инциденты.
   ID инцидента = `I` + FNV-1a(`rule:eventId`) — стабилен между перезапусками, поэтому вердикты сохраняются в `incidentStatus`.
3. `analyzeBehavior` → аномалии.
4. `analyzeGraph` → граф, паттерны (`findings`), группы. ID паттерна = `F` + хеш(type, users, details).
5. Скоринг: сумма весов факторов → `score = 100·(1 − e^(−raw/25))`.
6. Итог кешируется в `api.js` до изменения данных (`invalidate()`).

### Инкрементальный анализ (v0.3.0)
Дорогой шаг — п. 2 (≈ 60 мкс на событие). Его результат кешируется **по событию**:
* `engine.analysisSignature(data)` — SHA-1 от `ANALYZER_VERSION`, политики, сотрудников, контрагентов, эталонов и защищаемых баз.
  Статусы инцидентов, сделки и события в подпись **не** входят.
* `engine.run(data, { cache })` берёт `{u: user, a: action, r: res}` из `cache.map` по `event.id`, анализирует только отсутствующие,
  новые кладёт в `cache.dirty`; `api.js` сохраняет `dirty` в таблицу `analysis` (SQLite), при старте загружает её по подписи.
* Поведение, граф и скоринг пересчитываются целиком всегда (≈ 5 % времени).
* ⚠️ Меняете `rules.js`, `content.js`, `fingerprint.js`, `dbprint.js`, `resolveUser` — **увеличьте `ANALYZER_VERSION`** в `engine.js`,
  иначе у пользователей останутся результаты старой логики из кеша.

### Хранилище (v0.3.0)
`%APPDATA%\Watch-Hub\data\watchhub.db` (SQLite, WAL). `kv` — политика, справочники, статусы, журнал аналитика и пр.
(перезаписываются только изменившиеся ключи, сравнение по хешу); `events` — события (дописываются только новые id; события неизменяемы,
замена — `replace()`); `analysis` — кеш п. 2. Если `node:sqlite` недоступен — `watchhub-data.json` (прежний формат).
`WATCHHUB_STORAGE=json|sqlite` принудительно выбирает бэкенд.

Замеры (Linux, Node 22; демо ×10 = 58 570 событий):

| Операция | JSON (v0.2) | SQLite + кеш (v0.3) |
|---|---|---|
| Первый анализ | 3,9 с | 4,3 с (с записью кеша) |
| Вердикт по инциденту | 0,5 с | 0,3 с |
| Импорт 1 события | 0,6 с | 0,3 с |
| Перезапуск (открытие + анализ) | 3,7 с | 1,1 с |
| Размер на диске | 12,6 МБ | 46,7 МБ (из них кеш ≈ 30 МБ) |

Дальнейшие узкие места: пересчёт графа/поведения при каждом изменении (≈ 0,3 с на 58 тыс.) и хранение всех событий в памяти
(≈ 400 МБ на 58 тыс. с кешем) — см. ROADMAP.

## Безопасность приложения

* `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`; рендерер не имеет доступа к Node.
* CSP: `default-src 'self'`, без inline-скриптов.
* Внешние ссылки открываются в системном браузере, навигация внутри окна запрещена.
* Все данные — локально в профиле пользователя; сеть приложением не используется.
* Хранилище не шифруется (🔜 ROADMAP: шифрование всей БД, роли). Пароли коннекторов — DPAPI; журнал действий аналитика — с v0.2.0.

## Как добавить…

* **Новое правило по событию** — `rules.js` (`add('RULE_ID', severity, title, details)`), затем отнести правило к группе риска в `engine.js` (`RISK_GROUPS`), добавить тест в `test/core.test.js`, описать в `docs/DETECTION_MECHANISMS.md`.
* **Новый паттерн графа** — `graph.js`, тип добавить в `RISK_GROUPS` и в словарь `TYPES` в `app.js` (view `findings`).
* **Новый словарь по умолчанию** — `defaults.js` (`dictionaries`), при необходимости правило в `rules.js` по `cats.<id>`.
* **Новый метод API** — `api.js` (доступен автоматически и в Electron, и в браузерном режиме).
* **Новый экран** — пункт в `index.html` (`data-view`), функция `views.<name>` и заголовок в `TITLES` в `app.js`.
