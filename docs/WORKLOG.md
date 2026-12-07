# Журнал работ (WORKLOG)

Формат записи: дата • ветка • что сделано • проверка • запуск CI и результат.
Новые записи добавляйте **в конец**.

---

## 2026-12-07 • ветка `arena/c749102c-watch-hub` • v0.1.0 — первая версия

### Исходное состояние
Пустой репозиторий (только `README.md`). Задача пользователя: изучить InfoWatch; сделать программу для Windows
с HTML-GUI и установщиком Setup.exe для выявления утечек коммерческой информации через сотрудников, сговоров,
работы на конкурентов; предложить пути и механизмы; собирать в GitHub Actions сразу после изменений;
документировать шаги для продолжения любым агентом.

### Принятые решения
| Вопрос | Решение | Почему |
|---|---|---|
| Платформа GUI | Electron + HTML/CSS/vanilla JS | HTML-интерфейс «из коробки», зрелый NSIS-установщик через electron-builder, сборка на `windows-latest` |
| Ядро | Чистый Node.js без зависимостей | Тестируется `node --test` в любой среде, нет проблем с нативными модулями при сборке |
| Хранилище | JSON-файл в `%APPDATA%\Watch-Hub\data` | Простота MVP; SQLite — в ROADMAP |
| Источники данных | Импорт JSON/NDJSON/CSV/EML + PowerShell-коллектор журналов Windows | Открытые штатные источники, без скрытых агентов (правовые риски) |
| Браузерный режим | `dev/server.js` с тем же API по HTTP | Разработка и предпросмотр GUI без Electron |
| Ресурсы сборки | Каталог `resources/` | `build/` исключается из снимков среды агента |
| Версии | electron 45.6.1, electron-builder 26.18.0 (pinned) | Актуальные на дату сборки |

### Сделано
1. **Ядро анализа** `src/core/` (≈1 900 строк):
   * `content.js` — словари с весами (6 тем), Unicode-границы слов, склонения; текстовые объекты (карты с Луном, IBAN BY, УНП, ИНН, паспорт/ID РБ, телефоны, e-mail, договоры); honeytoken'ы; упоминания конкурентов.
   * `fingerprint.js` — эталонные документы (шинглы по 5 слов, FNV-1a, containment).
   * `rules.js` — 20 правил инцидентов: HONEYTOKEN, FINGERPRINT, SECRET_TO_PERSONAL, COMPETITOR_CONTACT/WEB/MENTION, MASS_PII, USB_COPY, PRINT_SECRET, CLOUD_UPLOAD, ENCRYPTED_ARCHIVE, JOB_SITE, JOB_SEARCH_MAIL, KICKBACK_LEXICON, CONSPIRACY_LEXICON, SIDE_BUSINESS_LEXICON, DISLOYALTY; эскалация в нерабочее время.
   * `behavior.js` — UEBA: 9 метрик, z-score от личной нормы (leave-one-out) и от коллег отдела.
   * `graph.js` — граф коммуникаций; паттерны RELAY, SHARED_EXT, UNUSUAL_LINK, SYNC, AFFILIATION, DEAL_CONC, OVERPRICE; группы (union-find).
   * `engine.js` — оркестрация, стабильные ID, вердикты, скоринг 0–100, 7 групп риска, объяснимые факторы.
   * `watermark.js` — canary trap: zero-width + homoglyph (16 бит кода + 8 бит CRC, преамбула).
   * `extract.js` — текст из docx/xlsx/pptx/odt/html/txt (свой ZIP-ридер на zlib).
   * `importers.js` — CSV (автоопределение разделителя и типа), JSON/NDJSON, EML (MIME, base64/QP, RFC 2047, cp1251).
   * `store.js`, `api.js`, `report.js`, `demo.js` (24 сотрудника, 30 дней, 6 сценариев угроз).
2. **GUI** `src/renderer/` — 10 экранов (Обзор, Инциденты, Риски, Граф, Сговоры и КИ, UEBA, Ловушки, Политики, Данные, Методика и право), выдвижные карточки инцидента и досье сотрудника, SVG-графики, force-directed граф на canvas.
3. **Electron** `src/main/` — окно с `contextIsolation`/`sandbox`, IPC-канал `api`, диалог сохранения, CSP; режим `--smoke-test` для CI.
4. **Установщик** — NSIS (ru/en), выбор каталога, ярлыки, страница условий использования (`resources/license_ru.txt`), иконка; в комплекте коллектор и примеры.
5. **Коллектор** `tools/collector/Collect-WatchHubEvents.ps1` — USB (Partition/Diagnostic 1006), печать (PrintService 307), аудит файлов (4663, агрегирование по часу), входы (4624); `-EnableAuditing`. Файл в UTF-8 с BOM.
6. **Тесты** `test/core.test.js` — 11 тестов: словари, ложные срабатывания, Луна, honeytoken, отпечатки, водяные знаки (в т.ч. устойчивость homoglyph к удалению zero-width), импорт CSV/EML/QP/cp1251, docx, демо-сценарии, API + персистентность.
7. **CI** `.github/workflows/build.yml` — test (ubuntu) → build-windows (NSIS + E2E smoke: тихая установка `/S /D=…`, проверка файлов, запуск `Watch-Hub.exe --smoke-test`, итог в аннотации) → release (теги `v*`).
8. **Документация**: README, AGENTS.md, docs/INFOWATCH_STUDY, DETECTION_MECHANISMS, ARCHITECTURE, DATA_FORMAT, BUILD_AND_CI, LEGAL, ROADMAP, этот журнал.

### Проверка
* `npm run lint` — 0 ошибок; `npm test` — 11/11 pass.
* Демо: 5 856 событий → 58 инцидентов, 7 паттернов, 17 аномалий, 6 сотрудников с риском ≥ 50; анализ ≈ 0,4 с.
  Топ риска: ivanov 98, kozlov 98, sidorova 78, petrov 78, morozov 78, novikova 77; фоновые сотрудники < 10.
* Браузерный режим + jsdom-смоук: все 10 экранов, карточки инцидента/досье, проверка текста, сохранение политик — без JS-ошибок.

### CI
| Запуск | Коммит | Результат |
|---|---|---|
| [#1 47724201123](https://github.com/zigorminsk-debug/Watch-hub/actions/runs/47724201123) | c607eb9 — первая версия | ✅ test, ✅ build-windows; артефакт `Watch-Hub-Setup-win-x64-1` (≈116 МБ exe) |
| [#2 47724618789](https://github.com/zigorminsk-debug/Watch-hub/actions/runs/47724618789) | da57d5f — E2E smoke + docs | ✅ test, ✅ build-windows. Smoke: `ok=True events=5856 incidents=58 findings=7 highRisk=6`, все 10 экранов отрисованы, ошибок консоли нет. Предупреждение: actions на Node 20 устарели |
| [#3 47724959714](https://github.com/zigorminsk-debug/Watch-hub/actions/runs/47724959714) | обновление actions до v7/v8/v3 + README/AGENTS/ROADMAP/WORKLOG | ✅ test, ✅ build-windows, smoke `ok=True`, 116 МБ; предупреждений Node 20 больше нет |
| [#4 47725231624](https://github.com/zigorminsk-debug/Watch-hub/actions/runs/47725231624) | запись результатов #3 в WORKLOG (только документация) | ✅ test, ✅ build-windows, smoke `ok=True` |

### Проверка GUI без браузера (jsdom)
```bash
mkdir -p /tmp/jsd && cd /tmp/jsd && npm init -y && npm i jsdom@24
# запустить dev-сервер: PORT=5173 node dev/server.js  (в другом процессе)
# скрипт: загрузить http://127.0.0.1:5173/ с runScripts:'dangerously', подменить fetch на абсолютные URL,
# заглушить ResizeObserver и canvas.getContext, кликать по [data-view] и проверять #view на '<h2>Ошибка</h2>'.
```
Аналогичная проверка в реальном Electron на Windows выполняется в CI (`--smoke-test`).

Готовый скрипт: `NODE_PATH=/tmp/jd/node_modules node scripts/gui-smoke-jsdom.js` (после `npm i jsdom@24` в `/tmp/jd`).

---

## Сессия 2 — v0.2.0 (2026-12-07): P1 «Данные и анализ»

### Сделано
| Что | Где | Проверено |
|---|---|---|
| Извлечение текста из PDF без зависимостей (Flate, ObjStm, ToUnicode/Identity-H, Differences/afii, WinAnsi/1251; признак `encrypted`) | `src/core/pdf.js`, ветка `pdf` в `extract.js` | тест: генератор PDF `test/helpers/make-pdf.js`, 2 варианта (обычный/ObjStm), кириллица |
| Журналы прокси Squid / W3C / Apache, агрегация user×host×час×действие, upload по POST/PUT, отбрасывание 407 | `src/core/weblogs.js`, `importers.js` (.log/.txt/.w3c + автоопределение) | тест на `samples/squid-access.log`, `samples/w3c-proxy.log`, Apache-строки |
| Привязка событий к сотруднику по `DOMAIN\login`, e-mail, `ips`/`hosts` справочника | `engine.js` → `resolveUser` | тест: анонимная запись 10.0.0.31 → morozov |
| Входящие письма (`action: receive`): не считаются выводом; правила COMPETITOR_INBOUND, JOB_SEARCH_MAIL (входящее); граф — связь с отправителем | `engine.js`, `rules.js`, `graph.js`, `behavior.js` | демо: письмо HR конкурента → ivanov |
| Отпечатки выгрузок БД + правило DB_LEAK (critical при ≥50 записей/≥50% базы или адресат личный/конкурент) | `src/core/dbprint.js`, `rules.js`, `api.js` (`addDbPrint/listDbPrints/deleteDbPrint`), «Политики» | тест: исходные данные в отпечатке отсутствуют; демо: 41/41 записей CRM у ivanov |
| IMAP-коннектор: TLS/STARTTLS, EXAMINE (только чтение), UID-инкремент с UIDVALIDITY, дедупликация по Message-ID, автосинхронизация | `src/core/imap.js`, `api.js` (`saveImapSettings/imapTest/imapSync/imapAutoTick`), `main.js`, экран «Коннекторы» | тест с фейковым IMAP-сервером: 2 → 0 → 1 новых писем |
| Пароль коннектора — Windows DPAPI (`safeStorage`) | `main.js` → `createApi(dir, { secrets })` | тест: пароль не встречается в файле данных и в журнале |
| Журнал действий аналитика (вердикты, политики, импорт, отчёты, метки, коннекторы), экран «Журнал аналитика» | `api.js` → `AUDITED` | тест: `setStatus` пишет actor |
| Синонимы колонок CSV (DLP/NGFW/Exchange-трекинг), даты `ДД.ММ.ГГГГ ЧЧ:ММ` | `importers.js` | вручную |
| Версия 0.2.0; тесты в `test/connectors.test.js`; `npm test` = `node --test "test/**/*.test.js"` | | 19/19 ✅ |

### Демо после изменений
Новые правила в демо: `DB_LEAK` 1 (critical, ivanov), `COMPETITOR_INBOUND` 1, `JOB_SEARCH_MAIL` 2 (одно исходящее + одно входящее).
Итог демо: 5857 событий, 61 инцидент, 7 находок (RELAY, SHARED_EXT, UNUSUAL_LINK, SYNC, AFFILIATION, DEAL_CONC, OVERPRICE).
Риск: ivanov 99, kozlov 98, sidorova 78, petrov 78, morozov 78, novikova 77, smirnov 40.

> ⚠️ Урок: демо строится детерминированным ГПСЧ. Любой лишний вызов `pick()/ri()` сдвигает всю последовательность
> (в CI #5 из-за этого пропал OVERPRICE). Новые демо-данные генерируйте без ГПСЧ или в конце `generateDemo()`.
> Тест «демо-сценарии» теперь проверяет все 7 типов находок.

### CI
| Запуск | Коммит | Результат |
|---|---|---|
| [#5 47727461595](https://github.com/zigorminsk-debug/Watch-hub/actions/runs/47727461595) | 0315a56 — v0.2.0 | ✅ test, ✅ build-windows; smoke `ok=True v=0.2.0 events=5857 incidents=61 findings=6` (пропал OVERPRICE — см. урок выше), 12 экранов без ошибок, 116 МБ |
| [#6 47727849506](https://github.com/zigorminsk-debug/Watch-hub/actions/runs/47727849506) | a57a8c8 — исправление ГПСЧ демо + тест 7 находок | ✅ test, ✅ build-windows; smoke `ok=True v=0.2.0 events=5857 incidents=61 findings=7 highRisk=6`, 12 экранов, 116 МБ |
| [#7 47728117841](https://github.com/zigorminsk-debug/Watch-hub/actions/runs/47728117841) | запись #6 в WORKLOG (только документация) | ✅ |

### Что дальше (рекомендуемый порядок)
1. SQLite (`node:sqlite`/sql.js) + инкрементальный анализ (P1).
2. Подпись установщика (`CSC_LINK`, `CSC_KEY_PASSWORD`) — нужен сертификат заказчика.
3. Синхронизация из AD/LDAP, импорт 1С (P2).
4. OCR (tesseract.js), роли и вход, шифрование всего хранилища.

---

## Сессия 3 — v0.3.0 (2026-12-07): SQLite и инкрементальный анализ

### Проблема
Профилирование (демо ×10 = 58 570 событий): `analyzeEvent` — 3,36 с из 3,38 с полного прогона; поведение и граф — по ~0,1 с.
Любое действие (вердикт, импорт) сбрасывало кеш и запускало полный анализ: при 200 тыс. событий — ≈ 12 с; JSON-файл переписывался целиком.

### Сделано
| Что | Где | Проверено |
|---|---|---|
| `openStore()`: SQLite (`node:sqlite`, WAL) с таблицами `kv` / `events` / `analysis`; дозапись только новых событий и изменившихся ключей | `src/core/store.js` | `test/storage.test.js` |
| Автоматическая миграция `watchhub-data.json` → `watchhub.db` (старый файл → `.migrated`) | `store.js` | тест + dev-сервер (`.devdata` перенесён) |
| Запасной JSON-бэкенд, если `node:sqlite` нет; `WATCHHUB_STORAGE=json/sqlite` | `store.js` | тест |
| Инкрементальный анализ: кеш по `event.id` + подпись `analysisSignature` (политика, справочники, эталоны, базы, `ANALYZER_VERSION`) | `engine.js`, `api.js` | тест: результат идентичен полному; вердикт → 0 переанализов; перезапуск → 0; политика → все |
| `getState().storage`, `api.getStats()` (analyzed/fromCache); экран «Данные» показывает бэкенд, размер, кеш | `api.js`, `app.js` | jsdom-смоук 12/12 |
| E2E-смоук в CI проверяет бэкенд в упакованном Electron и кеш после перезапуска (`storage=… restart=analyzed/fromCache`) | `main.js`, `build.yml` | CI #8 |
| Служебные методы `close`, `imapAutoTick` недоступны из интерфейса (`INTERNAL_METHODS`) | `api.js`, `main.js`, `dev/server.js` | — |
| Исправлено зависание `npm test`: фейковый IMAP-сервер закрывается в `t.after` даже при падении теста | `test/connectors.test.js` | 25/25 ✅ |

Замеры — в `docs/ARCHITECTURE.md` → «Хранилище (v0.3.0)».

### Вопрос «есть ли `node:sqlite` в Electron 45» — закрыт
Скачать Electron в песочнице нельзя (сеть закрыта), поэтому проверка встроена в E2E-смоук. CI #8: `storage=sqlite restart=0/5857` —
в упакованном приложении используется SQLite, после перезапуска 0 событий переанализировано, 5857 взято из кеша.

### Подпись кода — подготовлено
`build.yml`: секреты `CSC_LINK`/`CSC_KEY_PASSWORD` передаются в electron-builder, только если заданы; новый шаг «Проверка цифровой подписи»
(`Get-AuthenticodeSignature` для Setup.exe и установленного Watch-Hub.exe → аннотация `Signature`). Инструкция — `docs/BUILD_AND_CI.md`.
Ожидается от заказчика: сертификат .pfx + пароль.

### CI
| Запуск | Коммит | Результат |
|---|---|---|
| [#8 47731385665](https://github.com/zigorminsk-debug/Watch-hub/actions/runs/47731385665) | 4d97ffa — v0.3.0 SQLite + инкрементальный анализ | ✅ test (25/25), ✅ build-windows; smoke `ok=True v=0.3.0 events=5857 incidents=61 findings=7 storage=sqlite restart=0/5857`, 12 экранов, 116 МБ |
| [#9 47731746978](https://github.com/zigorminsk-debug/Watch-hub/actions/runs/47731746978) | 3fb4e83 — подготовка подписи кода + проверка подписи | ✅; аннотации `Signing: секрет CSC_LINK не задан`, `Signature: Watch-Hub-Setup-0.3.0.exe: NotSigned` (ожидаемо), smoke `ok=True storage=sqlite restart=0/5857` |

### Что дальше
См. «Сессия 4».

---

## Сессия 4 — v0.4.0 (2026-12-07): Active Directory / LDAP и 1С

### Сделано
| Что | Где | Проверено |
|---|---|---|
| LDAP v3 клиент без зависимостей: BER, simple bind, search с Paged Results (RFC 2696), LDAPS/StartTLS, фильтры RFC 4515 включая extensible match | `src/core/ldap.js` | побайтные проверки фильтров; фейковый AD-сервер (3 страницы по 2 записи) |
| AD → сотрудники: login, ФИО, отдел, должность, e-mail + proxyAddresses, телефоны, табельный номер, руководитель (DN → логин), GUID; UAC/accountExpires → уволен | `src/core/directory.js` | тест |
| Режим «учётная запись Windows»: PowerShell + DirectorySearcher (ADSI), скрипт через `-EncodedCommand`, параметры через env (без инъекций), разбор одиночного объекта/ошибок | `directory.js` → `fetchWindows` | мок `execFile`; реальный запуск — E2E-смоук на Windows (раннер не в домене → ожидаемая ошибка `adsi=[expected-error: …]`) |
| Коннектор каталога в API: настройки (пароль DPAPI), проверка с примерами, синхронизация, автосинхронизация (часы), «пропавшие = уволены» только при полной выборке и для того же DN | `api.js` → `saveDirectorySettings/directoryTest/directorySync/directoryAutoTick` | тест: повторная синхронизация без изменений не сбрасывает кеш анализа |
| Слияние справочников без потери ручных данных; приоритет статусов; сопоставление по таб. № / e-mail / ФИО (полное или фамилия + инициал) | `src/core/merge.js`, `api.importFiles` | тест |
| 1С: XLSX (sharedStrings, даты по стилям), поиск заголовка отчёта, словари колонок (сотрудники/контрагенты/закупки), «Итого» пропускается; CommerceML 2 | `src/core/onec.js`, `importers.js` | тест + 4 примера в `samples/1c-*` |
| Сделки: ответственный ФИО → логин, поставщик → название из справочника (ИНН/УНП, название без ОПФ/кавычек) | `merge.js` → `resolveDeals` | тест |
| CSV: кавычка особая только в начале ячейки (RFC 4180) — `ООО "Альфа"` без экранирования больше не ломает ячейку | `importers.js` → `parseCsvRows` | тест |
| GUI: «Коннекторы» → карточки AD/LDAP и 1С; «Данные» → .xlsx/.xml, колонка «Источники» (AD/1С/файл, таб. №), причина увольнения во всплывающей подсказке | `app.js` | jsdom 12/12 |
| Тесты: `test/directory.test.js` (7), `test/helpers/make-zip.js` | | 32/32 ✅ |
| Исправлен `package-lock.json`: версия `chromium-pickle-js` была ошибочно изменена `sed`-ом в v0.2–0.3, корневой `packages[""].version` не обновлялся | `package-lock.json`, правило в `AGENTS.md` | `npm ci` в CI |

### Эффект на демо
Импорт `samples/1c-*` в демо-данные даёт новую находку AFFILIATION: телефон поставщика «Альфа-Снаб» `8 (029) 222-33-44` = телефон
Козлова `+375 29 222-33-44` (сравнение по последним 9 цифрам), закупку у него оформил сам Козлов.

### CI
| Запуск | Коммит | Результат |
|---|---|---|
| #11 | v0.4.0 — AD/LDAP, 1С (`5a51985`) | ✅ `47733501892`: `ok=True v=0.4.0 events=5857 incidents=61 findings=7 highRisk=6 storage=sqlite restart=0/5857 adsi=[expected-error: …FindAll… domain either does not exist…]` — ADSI-скрипт синтаксически корректен и дошёл до запроса к домену; Setup 116.1 MB, NotSigned |

### Что дальше (рекомендуемый порядок)
1. P2 «Анализ»: дробление закупок под порог тендера (данные 1С), сезонность UEBA, сообщества в графе, OCR (tesseract.js).
2. P2 «Платформа»: окно анализа вместо всех событий в памяти, роли и вход, шифрование БД, автообновление.
3. Подпись — когда будет сертификат (только секреты).

---

## Сессия 5 — v0.5.0 (2026-12-07): P2 «Анализ» — OCR, сезонность и тренды UEBA, сообщества, дробление закупок

### Сделано
| Что | Где | Проверено |
|---|---|---|
| UEBA по календарю: дни без событий входят в норму; сезонность «будни/выходные» (выходной сравнивается с выходными, работа в выходной на фоне нулевой нормы — всплеск) | `src/core/behavior.js` | `test/analytics.test.js` |
| Тренд `trend`: среднее за `trendDays` (14) без самого тяжёлого дня ≥ `trendRatio` (2) × предыдущего периода и значимо; условие запуска — `days ≥ trendDays + max(7, minDays)` (с исключёнными выходными 28 календарных дней ≈ 20 рабочих, прежнее `trendDays*2` не срабатывало) | `behavior.js` | тест; демо: Иванов, печать ×9 |
| Доступ вне роли `role`: сетевую папку используют ≥ `roleMinOwners` сотрудников одного отдела, из чужого отдела — один человек | `behavior.js` | тест; демо: Морозов → `\\fs01\Продажи\Клиенты`, Козлов → `\\fs01\Финансы\Себестоимость` |
| Louvain (детерминированный, взвешенный) + модулярность | `src/core/community.js` | тест: 2 клики + мост |
| Сообщества фактического общения (раскраска графа, Q) и группы риска как сообщества Louvain в «графе риска» (вместо компонент связности) | `graph.js`, `engine.js`, `graph-view.js` (`colorBy`), `app.js` | демо Q = 0,59, 7 сообществ; группа G1 = Козлов, Морозов, Сидорова + partner.biz2026@mail.ru |
| NIGHT_LINK — пара переписывается в основном вечером/ночью/в выходные | `graph.js` | демо S9: Козлов ↔ Морозов, 5 из 7 |
| Закупки вынесены в `procurement.js`; SPLIT_PURCHASE — дробление под порог тендера (порог 40 000, окно 10 дн., доля ≥ 50 %), строки одного документа 1С (`doc`) = одна закупка | `procurement.js`, `onec.js` (`doc`), `defaults.js` | тест; демо S7/S8: Петров/«СтройПоставка» (critical, аффилирован), Зайцев/«ТрансЛогик» (high) |
| PDF-сканы: извлечение растровых страниц (JPEG как есть, Flate 1/8 бит → PNG) | `pdf.js` → `extractPdfImages`, `makePng` | тест с PNG→PDF |
| OCR: `tesseract.js@7.0.0` + `@tesseract.js-data/rus|eng@1.0.0` (4.0.0_best_int), офлайн, воркер в отдельном потоке, тайм-аут, лимиты; модели копируются в `<данные>\tessdata` (tesseract.js требует один каталог для всех языков) | `src/core/ocr.js` | `test/ocr.test.js`: «КОММЕРЧЕСКАЯ ТАЙНА», «маржа 29 процентов», уверенность > 70 |
| OCR в потоке данных: импорт .eml (вложения с `_raw`, после распознавания `_raw` удаляется — в БД не попадает), IMAP (пакетами по 25), эталоны, «Ловушки» (`extractText`), статистика «OCR: …»; API `saveOcrSettings`, `ocrTest`; `importFiles/addFingerprint/extractText` стали async | `api.js`, `importers.js`, `store.js` (`connectors.ocr`) | тест: письмо `samples/scan-letter.eml` → FINGERPRINT (critical) + SECRET_TO_PERSONAL у Кузнецовой |
| GUI: «Коннекторы» → карточка OCR (вкл., языки, лимиты, проверка на образце/своём файле), метка «текст распознан OCR, уверенность N%» во вложениях, новые типы находок/аномалий, легенда сообществ, колонки UEBA | `src/renderer/app.js` | jsdom 12/12, браузерный режим |
| Сборка: `asarUnpack` для tesseract.js/core/моделей и зависимостей воркера; исключены неиспользуемые варианты wasm и модели 4.0.0; смоук-тест CI проверяет OCR в упакованном приложении (`ocr=[…]`) и наличие wasm/моделей | `package.json` → `build`, `main.js`, `build.yml` | CI |
| `ANALYZER_VERSION` 3 → 4 (изменились правила/контекст анализа) | `engine.js` | |
| Новые образцы: `samples/scan-sebestoimost.png|pdf`, `samples/scan-letter.eml` | `samples/` | |

### Эффект на демо (до → после)
Аномалии 17 → 21 (+1 trend, +2 role, +1 peer); находки 7 → 10 (NIGHT_LINK, 2× SPLIT_PURCHASE). Топ риска: ivanov 99, kozlov 99, petrov 88, morozov 85, sidorova 78,
novikova 77, smirnov 40, zaycev 29. Фоновая `volkova` < 25 (инвариант сохранён).
Производительность (демо ×10 = 58 570 событий, Linux): полный анализ 4,0 с (как в v0.4), пересчёт поведения+графа+скоринга 0,31 с (был 0,38 с).
OCR: запуск воркера ≈ 0,3 с, скан A4-формата ≈ 1,0–1,1 с на страницу.

### Ограничения и заметки
* В PDF не распознаются изображения CCITT G4 / JBIG2 (типичны для ч/б сканеров на 1 бит) — пропускаются с пометкой; P3 в ROADMAP.
* Изображения внутри docx/xlsx пока не распознаются.
* tesseract.js по умолчанию качает модели с CDN — `ocr.js` всегда передаёт локальный `langPath`; без этого в офлайн-сети `createWorker` зависает.
* Установщик: 116,1 → 127,8 МБ (6 вариантов wasm-ядра ≈ 19 МБ + модели rus/eng ≈ 5,5 МБ до сжатия).
* **Ошибка tesseract.js 7.0.0**: `createWorker` передаёт в node-`getCore` булево `lstmOnly`, а тот сравнивает его с номерами OEM —
  поэтому в Node всегда загружается не-LSTM ядро (`tesseract-core-relaxedsimd` / `-simd` / базовое). Распознаёт оно так же (LSTM-модели
  работают), но исключать эти файлы из сборки нельзя — CI #14 упал с `Cannot find module 'tesseract.js-core/tesseract-core-relaxedsimd'`.
* `npm audit`: 12 уязвимостей — все в dev/сборочных зависимостях (electron-builder и пр.), в runtime-пакеты приложения не попадают.

### CI
| Запуск | Коммит | Результат |
|---|---|---|
| [#13 47738120883](https://github.com/zigorminsk-debug/Watch-hub/actions/runs/47738120883) | e276f8b — v0.5.0 | ❌ смоук: `OCR failed: undefined` — tesseract.js отклоняет промисы строками; добавлено `toError` |
| [#14 47738567643](https://github.com/zigorminsk-debug/Watch-hub/actions/runs/47738567643) | OCR: текст ошибок | ❌ смоук: `Cannot find module 'tesseract.js-core/tesseract-core-relaxedsimd'` — не-LSTM ядра были исключены из сборки (см. выше) |
| [#15 47738996423](https://github.com/zigorminsk-debug/Watch-hub/actions/runs/47738996423) | возвращены не-LSTM ядра | ✅ test (39/39), ✅ build-windows; smoke `ok=True v=0.5.0 events=5872 incidents=61 findings=10 highRisk=6 storage=sqlite restart=0/5872 ocr=[ok 1047ms conf=93 chars=453 eml=1/1]`, 12 экранов; Setup 127.8 MB, NotSigned |

### Что дальше (рекомендуемый порядок)
1. P2 «Платформа»: окно анализа вместо всех событий в памяти, роли и вход, шифрование БД, автообновление.
2. Экспорт CSV/XLSX, экран «Хронология», приём Syslog/SIEM; проверка контрагентов по ЕГР.
3. Подпись — когда будет сертификат (только секреты).

---

## Сессия 6 — v0.6.0 «Платформа»: вход и роли, шифрование хранилища, автообновление

Запрос: «Продолжай» → пункт P2 «Платформа» из ROADMAP.

### Сделано
| Что | Где | Проверка |
|---|---|---|
| Пароли (scrypt), AES-256-GCM `DataCipher` (+HKDF, HMAC-токены), конверты под паролем, резервные копии `.whbak` | `src/core/secure.js` | `security.test.js` #1 |
| Пользователи и роли: администратор / аналитик СБ / аудитор; матрица `METHOD_PERMS` (не указан → только админ); сеансы 192 бита, тайм-аут, блокировка после 5 попыток, вход под учётной записью Windows; защита последнего администратора | `src/core/auth.js` | #2 |
| `api.dispatch(method, arg, token)` — единая точка проверки прав для IPC и HTTP; коды `[AUTH_REQUIRED]`, `[FORBIDDEN]`, `[LOCKED]`, `[BAD_LOGIN]`, `[STORAGE_LOCKED]`; журнал от имени пользователя сеанса (AsyncLocalStorage) | `api.js`, `main.js`, `dev/server.js` (`X-WH-Token`) | #2 |
| Шифрование хранилища: kv/events.json/analysis.json под AES-GCM, `events.user` → HMAC-токен; ключ под DPAPI (`safeStorage`) + пароль восстановления; `locked` → разблокировка паролем; включение/выключение с VACUUM и затиранием остатков | `store.js`, `main.js` → `dpapiProtector` | #3 |
| Резервная копия без учётных записей; при шифровании — только под паролем; восстановление сохраняет пользователей/безопасность/обновления/журнал | `api.exportData`, `api.importBackup` | #4 |
| Обновления: GitHub Releases / HTTPS / сетевая папка, `latest.yml` (формат electron-builder), размер + SHA-512, проверка издателя Authenticode, тихая установка NSIS `--updated /S --force-run` | `src/core/updater.js`, `main.js` → `installUpdate`, `scripts/make-update-manifest.js` | `updater.test.js` (5) |
| GUI: экран входа/разблокировки, смена пароля, блок пользователя, меню по роли, раздел «Администрирование» (пользователи, безопасность, шифрование, резервная копия, обновления) | `index.html`, `styles.css`, `app.js`, `api-client.js` | `gui-smoke-jsdom.js` (13 экранов), `gui-auth-flow-jsdom.js` (13 шагов) |
| CI: latest.yml в артефакте и релизе; смоук — папка обновлений с версией 99.0.0, DPAPI-шифрование с переоткрытием, права ролей, экран входа в Electron | `build.yml`, `main.js` → `smokeSecurity` | CI |

Тесты: 39 → 48 (`security.test.js` 4, `updater.test.js` 5). Lint: 51 файл.

### Решения
* **Свой модуль обновлений вместо electron-updater**: три источника (включая сетевую папку для закрытых контуров), явная проверка
  издателя, без новой runtime-зависимости; формат `latest.yml` совместим, так что перейти на electron-updater позже можно.
* **Проверка прав в ядре, а не в рендерере**: интерфейс только скрывает недоступное, `dispatch` отклоняет запрос в любом случае.
* **Открытый режим сохранён**, пока не создан первый пользователь, чтобы обновление с v0.5 ничего не ломало.
* Окно анализа (не держать все события в памяти) перенесено в v0.7.0: замер на 58 720 событиях — память и время пока приемлемы
  (полный анализ 4 с, перезапуск из кеша 1–2 с), а изменение затрагивает все экраны поиска/карточек.

### Замеры (демо ×10, 58 720 событий, Linux)
Включение шифрования 2,9 с; перезапуск с анализом из кеша 1,0 → 1,9 с; вердикт 0,37 → 0,34 с; БД 44,6 → 62,3 МБ.

### Ограничения
* Вход под Windows доверяет учётной записи процесса (он уже аутентифицирован ОС); в браузерном dev-режиме выключен.
* Пароли коннекторов в резервной копии — под DPAPI: на другом ПК их нужно ввести заново.
* SQLite-файл шифруется построчно (метаданные: число событий, их время и id видны). Для защиты носителя целиком — BitLocker.
* Без сертификата подписи обновление проверяется только по SHA-512 из `latest.yml`; подпись снимает риск подмены источника.

### CI
| Запуск | Коммит | Результат |
|---|---|---|
| [#17 47747796371](https://github.com/zigorminsk-debug/Watch-hub/actions/runs/47747796371) | 999e87e — v0.6.0 | ✅ test (48/48), ✅ build, смоук `security=[enc=dpapi reopen=5872/5872 auth=AUTH_REQUIRED/FORBIDDEN/61 update=99.0.0:available:sha512-ok:sig=]`, `admin=8694 login=ok`. Пустой `sig=`: powershell.exe 5.1 унаследовал `PSModulePath` от pwsh 7 и не загрузил Get-AuthenticodeSignature; при этом неопределённый статус считался «без подписи» → исправлено: PSModulePath убирается, неопределённый статус = отказ |
| [#18 47748345384](https://github.com/zigorminsk-debug/Watch-hub/actions/runs/47748345384) | исправление подписи | ✅ test (48/48), ✅ build, `update=99.0.0:available:sha512-ok:sig=NotSigned/NotSigned`, `login=ok`, ошибок нет |

### Что дальше (рекомендуемый порядок)
1. v0.7.0: окно анализа + выборки из SQLite; экспорт CSV/XLSX; экран «Хронология».
2. Приём Syslog/SIEM; роли ↔ группы AD; ограничение аналитика по отделам.
3. Подпись — когда будет сертификат (только секреты).

---

## Сессия 7 — v0.6.1: руководство по развёртыванию и использованию

Запрос: «Напиши полный гайд по использованию развёртыванию».

### Сделано
| Что | Где |
|---|---|
| Полное руководство: подготовка (право, роли в организации, данные), требования, установщик и подпись, установка (интерактивно, `/S /allusers /D=`), пути, обновление/удаление, схемы развёртывания (одно место СБ, автоматические источники, закрытый контур, несколько аналитиков), первый запуск (администраторы, роли, сеансы, шифрование), политики (все поля и 19 порогов), источники (AD/LDAP, журналирование Exchange/M365/Postfix, коллектор через GPO — аудит, журнал печати, SACL, назначенное задание, прокси, 1С, CSV/JSON, OCR, демо), работа аналитика (все разделы, таблицы правил и находок, вердикты, уровни риска, ритм работы), 4 типовых расследования, обслуживание (резервные копии, обновления и публикация, перенос, сроки хранения, забытые пароли), решение проблем (21 симптом), ограничения, приложения (параметры командной строки, файлы, примеры, чек-лист внедрения по неделям) | `docs/GUIDE.md` |
| Руководство, LEGAL и DATA_FORMAT входят в установщик (`resources\docs`), ссылка в «Методика и право»; CI проверяет наличие `resources\docs\GUIDE.md` | `package.json` → `extraResources`, `app.js`, `build.yml` |
| **Исправлен пробел, найденный при написании раздела о почте**: журнальные отчёты Exchange (`X-MS-Journal-Report`) приписывались отправителю MicrosoftExchange…@, скрытые копии терялись. Теперь разворачивается оригинал из `message/rfc822`, получатели дополняются из конверта (`Bcc`, `Expanded`, `Forwarded`) | `src/core/importers.js` → `unwrapJournalReport`; `samples/exchange-journal-report.eml`; тест в `connectors.test.js` |

Тесты: 48 → 49.

### CI
| Запуск | Коммит | Результат |
|---|---|---|
| [#20 47750965548](https://github.com/zigorminsk-debug/Watch-hub/actions/runs/47750965548) | v0.6.1 — руководство + журнал Exchange | ✅ test (49/49), ✅ build (установщик 127,9 МБ, `resources\docs\GUIDE.md` и пример журнала на месте), смоук без ошибок |

### Проверено при написании (соответствие кода и текста)
Роли и права (`auth.js` → `ROLES`/`METHOD_PERMS`), пороги и подписи (`defaults.js`, `app.js`), заголовки правил (`rules.js`), повышение
уровня в нерабочее время (только для «выводящих» правил при передаче наружу), отчёт (сохраняется файлом, 3 раздела), автопроверка
обновлений (только проверка, установка — вручную), формат учётной записи Windows (`DOMAIN\login`), коллектор (пользователь USB — по текущему
сеансу, поэтому сбор в рабочее время + поле `hosts`), отсутствие сброса пароля администратора (описана процедура через резервную копию).

---

## Сессия 8 — v0.7.0: окно анализа + архив SQLite, «Хронология», выгрузки XLSX/CSV

Запрос: «Продолжай» → следующий пункт плана (ROADMAP P1/P2).

### Сделано
| Что | Где |
|---|---|
| **Окно анализа**: в памяти — события за последние N дней от самого нового события (30 дн. – все, по умолчанию 365; базы v0.6 получают 365), остальное — архив в таблице `events`. Переключение без перезапуска, вытеснение при поступлении новых событий, кеш анализа грузится только для окна | `src/core/store.js` (`windowCutoff`, `_applyWindow`, `setWindow`, `windowInfo`, `eventsPage`, `allEvents`, `hasEvent`, `getAnalysis`), `api.js` → `saveRetention`, `getState().window` |
| Архив не теряется: дедупликация импорта и IMAP по всей базе (`hasEvent`), резервная копия и `exportData` — со всеми событиями, перешифрование хранилища — постранично по rowid | `api.js`, `store.js` → `_reencodeAll` |
| **Хронология**: `queryEvents` (сотрудник по логину или адресу, период, канал, поиск, только с инцидентами, курсор), архивные события анализируются правилами на лету с сохранением в кеш; экран с фильтрами, «Показать ещё», меткой «архив», карточкой события; кнопка «⌚ Хронология» в карточке сотрудника | `api.js` → `queryEvents`, `engine.js` → `analyzeRaw`/`eventIncidents` (вынесены из `run`), `app.js` → `views.timeline`, `showEvent`, `index.html` |
| **Выгрузки XLSX/CSV** без зависимостей (свой ZIP + CRC-32, закреплённый заголовок, автофильтр, числовые ячейки; CSV — BOM, «;», десятичная запятая, защита от формульных инъекций) для инцидентов, рисков, находок, аномалий и хронологии; право `report`, запись в журнал | `src/core/tabular.js`, `api.js` → `exportTable`/`buildTable`, `auth.js`, `app.js` → `exportButtons`/`bindExport` |
| Двоичное сохранение файлов: IPC `saveFile` с флагом `base64`, в браузере — Blob из base64 | `main.js`, `preload.js`, `api-client.js` |
| **Исправлена ошибка v0.6**: «Загрузить демо-данные» и «Очистить данные» сбрасывали пользователей и параметры безопасности (сохранялись только коннекторы и журнал). Теперь сохраняются `SETTINGS_KEYS` (кроме политики для демо) | `api.js` → `loadDemo`, `store.js` → `clear`/`replace` |
| `SqliteStore.replace()` копирует массив событий (раньше окно обрезало массив вызывающего кода — найдено тестом) | `store.js` |
| Смоук CI: 3 события 2024 года → окно 365 дн. → архив 3, хронология по архиву с инцидентами, XLSX инцидентов читается обратно; экран «Хронология» в обходе GUI; строка `window=[…]` в аннотации | `main.js`, `build.yml` |
| Документация: GUIDE (10.8 окно анализа, 10.11 хронология, 10.12 выгрузки, решение проблем, ограничения), ARCHITECTURE, DATA_FORMAT (форматы выгрузок), ROADMAP, README, AGENTS | `docs/`, `README.md`, `AGENTS.md` |

Тесты: 49 → 54 (`test/window.test.js`: окно и перезапуск, архив при повторном импорте/резервной копии/шифровании, хронология, выгрузки с
круговым чтением XLSX и защитой от формул, демо/очистка не сбрасывают пользователей). jsdom: все 14 экранов + сценарий хронологии
(фильтр по сотруднику, «ещё», архив, только инциденты, карточка, выгрузки во всех разделах, смена окна 90 → все → 90).

### Замеры (демо ×10 со сдвигом 60 дн., 58 720 событий)
| Окно | В памяти | Heap | RSS |
|---|---|---|---|
| все | 58 720 | 81 МБ | 226 МБ |
| 365 дн. | 36 326 | 55 МБ | 192 МБ |
| 90 дн. | 11 744 | 24 МБ | 144 МБ |

`setWindow(90)` — 42 мс; перезапуск с окном 90 дн. — 0,32 с, `analyzed=0`; хронология ivanov по всей истории — 2 680 событий
(2 144 архивных, 140 с инцидентами), полный проход 58 720 событий — 0,64 с; XLSX этой хронологии — 155 КБ.

### CI
| Запуск | Коммит | Результат |
|---|---|---|
| [#21 47753356002](https://github.com/zigorminsk-debug/Watch-hub/actions/runs/47753356002) | fe931a4 — v0.7.0 | ✅ test (54/54), ✅ build (`Watch-Hub-Setup-0.7.0.exe`, 127,9 МБ), смоук `window=[added=3 days=365 inMemory=5873 archived=3 timeline=3/3arch/3inc xlsx=63rows/63read]`, `timeline=66907`, `login=ok`, ошибок нет |

### Что дальше (рекомендуемый порядок)
1. Приём Syslog/SIEM (CEF) и Windows Event Forwarding.
2. Роли ↔ группы AD; ограничение аналитика по отделам.
3. Печатные карточки для служебной проверки; хронология группы риска.
4. Проверка контрагентов по ЕГР (нужен доступ к выгрузке/API).
5. Подпись — когда будет сертификат (только секреты `CSC_LINK`, `CSC_KEY_PASSWORD`).

---

## Сессия 9 — v0.7.1: как убрать пароль; удаление данных при деинсталляции

Вопрос пользователя: «как удалить пароль. при удалении и новой установке пароль не сбрасывается». Причина: пользователи и пароли
хранятся в `%APPDATA%\Watch-Hub\data` вместе с базой, а деинсталлятор эту папку специально не трогает (иначе обновление стирало бы данные).
Пользователь попросил сделать оба предложенных улучшения.

### Сделано
| Что | Где |
|---|---|
| **«Отключить вход»**: администратор вводит свой пароль (если он задан) и слово ОТКЛЮЧИТЬ → удаляются все пользователи, сеансы завершаются, программа в открытом режиме. Данные, политики, шифрование и журнал сохраняются, запись в журнал | `auth.js` → `disableLogin`, `api.js` → `disableLogin` (право admin по умолчанию, `AUDITED`), `app.js` → блок в «Администрировании» |
| **Вопрос при удалении программы** «Удалить также данные Watch-Hub?» (по умолчанию «Нет»). Не задаётся при обновлении/переустановке (`--updated`) и тихом удалении; `/S --delete-app-data` — тихо с данными | `resources/installer.nsh` (UTF-8 с BOM) → `customUnInstall`, `package.json` → `build.nsis.include`, `.gitattributes` |
| Шаг CI «Проверка удаления»: переустановка и `/S` сохраняют данные, `/S --delete-app-data` удаляет | `.github/workflows/build.yml` |
| Документация: GUIDE 5.5 (удаление), 7.3 (отключить вход), 12.5, решение проблем; BUILD_AND_CI; AGENTS | `docs/`, `AGENTS.md` |

Тесты: 54 → 55 (`security.test.js`: отключение входа — аналитику запрещено, без слова/с неверным паролем отказ, данные и журнал
целы, после перезапуска без входа, администратор под Windows без пароля). jsdom `gui-auth-flow-jsdom.js` дополнен сценарием отключения входа (19/19).
Интерактивный MessageBox деинсталлятора в CI нажать нельзя — проверяется компиляция NSIS и тихие режимы.

### CI
| Запуск | Коммит | Результат |
|---|---|---|
| [#24 47863891387](https://github.com/zigorminsk-debug/Watch-hub/actions/runs/47863891387) | 1b82b42 — v0.7.1 | ✅ test (55/55), ✅ build (`Watch-Hub-Setup-0.7.1.exe`, 127,9 МБ; `installer.nsh` скомпилирован), `Uninstall: reinstall=kept silent=kept(exit 0) delete-app-data=removed(exit 0)`, смоук без ошибок |
