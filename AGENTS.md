# AGENTS.md — инструкция для продолжения работы

Этот файл — точка входа для любого агента (ИИ или человека), который продолжает разработку Watch-Hub.
Прочитайте его полностью, затем `docs/WORKLOG.md` (что уже сделано) и `docs/ROADMAP.md` (что дальше).

## 1. Что это за проект

Windows-программа (Electron, HTML-GUI, установщик NSIS Setup.exe) для выявления инсайдерских рисков:
утечки коммерческой информации, сговоры, работа на конкурентов, откаты/конфликт интересов.
Архитектура — `docs/ARCHITECTURE.md`. Механизмы — `docs/DETECTION_MECHANISMS.md`.

## 2. Быстрая ориентация (5 минут)

```bash
cat docs/WORKLOG.md | tail -60          # последние шаги
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci  # зависимости без бинарника Electron
npm run lint && npm test                # должно быть: 0 ошибок, все тесты pass
npm run dev:web                         # GUI в браузере на :5173 (PORT=..., HOST=0.0.0.0)
gh run list --limit 5                   # состояние CI
```

## 3. Правила работы

1. **Ядро (`src/core`) — без нативных модулей и почти без зависимостей.** Это гарантирует сборку на любом раннере и тестируемость `node --test`. Если зависимость действительно нужна — только чистый JS/WebAssembly, добавить в `dependencies` с точной версией, подключать лениво с деградацией, описать в WORKLOG.
   Единственное исключение на сейчас — **OCR** (`tesseract.js` + `@tesseract.js-data/rus|eng`, v0.5.0); `src/core/ocr.js` работает и без них (`available() === false`).
2. **GUI — vanilla JS без сборщика.** Новые экраны: `index.html` (пункт меню) + `views.<name>` в `app.js` + `TITLES`.
3. **Любой новый метод API** добавляется в `src/core/api.js` — он автоматически доступен и в Electron (IPC), и в браузерном режиме (оба идут через `api.dispatch`).
   **Сразу укажите его право в `METHOD_PERMS` (`src/core/auth.js`)** — иначе метод будет доступен только администратору. Изменяющий метод — добавьте в `AUDITED` (без паролей в тексте!).
4. **Каждое новое правило/паттерн**: код → тест в `test/core.test.js` → описание в `docs/DETECTION_MECHANISMS.md` → (если нужно) отражение в демо-сценарии `src/core/demo.js`.
5. **Демо-данные детерминированы** (seed в `demo.js`). Тест «демо-сценарии» проверяет, что все угрозы находятся и фоновый сотрудник `volkova` имеет риск < 25 — не ломайте этот инвариант без причины.
6. **Правовые рамки обязательны** (`docs/LEGAL.md`): не добавлять кейлоггеры, скрытую запись экрана/камеры/микрофона, перехват личных мессенджеров/устройств, скрытые агенты, психологическое профилирование.
7. **Язык интерфейса и документации — русский.**
8. **Каталог ресурсов сборки — `resources/`** (не `build/` — он исключается из снимков среды).
9. Скрипты `.ps1` хранить в **UTF-8 с BOM** (иначе PowerShell 5.1 ломает кириллицу); `.gitattributes` защищает `*.ps1` и `*.eml` от нормализации переводов строк.

## 4. Цикл изменений (обязательно)

1. Внести изменения.
2. `npm run lint && npm test` — локально зелёное.
3. Для GUI — проверить в браузерном режиме (`npm run dev:web`); без браузера можно прогнать jsdom-смоук
   (см. WORKLOG, раздел «Проверка GUI без браузера»).
4. `git add -A && git commit -m "<что и зачем>" && git push origin <текущая ветка>` — **push сразу запускает сборку** в GitHub Actions.
5. Дождаться CI и проверить результат:
   ```bash
   RUN=$(gh run list --branch <ветка> --limit 1 --json databaseId --jq '.[0].databaseId')
   gh run watch $RUN --exit-status
   gh run view $RUN --json jobs --jq '.jobs[]|[.name,.conclusion]|@tsv'
   # Результат E2E-смоук-теста на Windows (аннотации доступны даже если логи/артефакты недоступны из песочницы):
   JOB=$(gh run view $RUN --json jobs --jq '.jobs[]|select(.name|test("Setup"))|.databaseId')
   gh api repos/zigorminsk-debug/Watch-hub/check-runs/$JOB/annotations --jq '.[]|[.title,.message]|@tsv'
   ```
6. Записать шаг в `docs/WORKLOG.md` (дата, что сделано, номер запуска CI и результат).

## 5. Известные особенности среды

* В песочнице агента логи заданий Actions и артефакты (Azure blob) могут быть недоступны — используйте
  аннотации (`::notice`/`::error`) и статусы jobs. Смоук-тест специально выводит итог в аннотацию.
* Бинарник Electron и Wine недоступны — локально собрать/запустить .exe нельзя; всё, что касается Windows, проверяет CI.
* `npm test` = `node --test "test/**/*.test.js"` (аргумент-каталог в Node 22 не работает).
* **Версию меняйте только** `npm version 0.X.0 --no-git-tag-version` — не `sed`: в v0.2–0.3 `sed` по `package-lock.json`
  ошибочно изменил версию зависимости `chromium-pickle-js` (исправлено в v0.4.0).
* Меняете логику правил (`rules.js`, `content.js`, `fingerprint.js`, `dbprint.js`, `resolveUser`) — увеличьте `ANALYZER_VERSION` в `engine.js`.
* Тест, поднимающий сервер (IMAP/LDAP), должен закрывать его в `t.after(...)`, иначе при падении `npm test` зависает. То же для `OcrService` (воркер) — `t.after(() => svc.close())`.
* **OCR в упакованном приложении**: worker_threads не умеет читать из `app.asar`, поэтому `tesseract.js`, `tesseract.js-core`, модели и
  зависимости воркера (`regenerator-runtime`, `is-url`, `wasm-feature-detect`, `bmp-js`) перечислены в `build.asarUnpack`, а `ocr.js`
  подменяет путь воркера на `app.asar.unpacked`. Добавляете зависимость воркеру — добавьте её в `asarUnpack`. Исключены только
  `*.wasm.js` (браузерные сборки) и модели `4.0.0` (−45 МБ). **Не исключайте не-LSTM ядра** (`tesseract-core{,-simd,-relaxedsimd}.{js,wasm}`):
  из-за ошибки в tesseract.js 7 (`getCore` получает булево `lstmOnly` вместо OEM) в Node всегда грузится именно не-LSTM ядро
  (CI #14 упал на этом). Модели при первом запуске копируются в `<данные>\tessdata`.
  Проверка — строка `ocr=[ok …ms conf=… eml=1/1]` в аннотации смоук-теста CI.
* **API-методы `importFiles`, `addFingerprint`, `extractText` асинхронные** (v0.5.0, из-за OCR) — в тестах `await`.
* **Вход и роли (v0.6.0)**: из интерфейса всё идёт через `api.dispatch(method, arg, token)`; прямые вызовы `api.method()` — без проверок
  (тесты, таймеры). Тестируйте права через `dispatch` (см. `test/security.test.js`). Коды ошибок `[AUTH_REQUIRED]` и т.п. — в начале текста.
* **Шифрование (v0.6.0)**: новые ключи верхнего уровня `store.data` шифруются автоматически (kv). Служебные ключи без шифрования — только
  `META_KEYS` в `store.js`. Новые колонки в таблице `events` — помните, что они **открыты**; чувствительное кладите в `json`.
* **Новые секции `store.data`** добавляйте в `emptyData()` и `mergeDefaults()`; если секция не должна теряться при «Очистить данные»/демо/
  восстановлении — добавьте её в списки сохраняемых в `clear()` (оба хранилища), `api.loadDemo` и `api.importBackup`.
* **Окно анализа (v0.7.0)**: `store.data.events` — только события окна, **не вся база**. Нужны все события — `store.allEvents()`
  (резервная копия) или `store.eventsPage()` (постранично); проверка «уже есть» при импорте — `store.hasEvent(id)`, а не поиск по
  `data.events`. Тесты окна — `test/window.test.js` (база с историей: демо ×3 со сдвигом 0/120/240 дней).
* **`resources/installer.nsh`** (вопрос об удалении данных при деинсталляции) — только **UTF-8 с BOM**; локально makensis недоступен,
  проверка — компиляция в CI и шаг «Проверка удаления».
* **Двоичные файлы в интерфейсе** сохраняйте `API.save(name, base64, mime, true)` (IPC `saveFile` с флагом `base64`).
* **Новые демо-данные — только в конце `generateDemo()` и без ГПСЧ** (иначе сдвинутся все случайные события, см. WORKLOG v0.2.0).

## 6. Карта кода

| Нужно изменить… | Файл |
|---|---|
| Словари, домены, конкуренты, пороги по умолчанию | `src/core/defaults.js` |
| Правила по событию (DLP) | `src/core/rules.js` |
| Поведенческие метрики, сезонность, тренд, доступ вне роли | `src/core/behavior.js` |
| Сговоры, аффилированность, сообщества и группы риска | `src/core/graph.js`, `src/core/community.js` (Louvain) |
| Закупки: концентрация, переплата, дробление под порог | `src/core/procurement.js` |
| OCR изображений и PDF-сканов | `src/core/ocr.js`, `src/core/pdf.js` → `extractPdfImages`, `api.js` → `runOcr`/`ocrTest`/`saveOcrSettings` |
| Скоринг и группы риска | `src/core/engine.js` |
| Роли, права методов, сеансы, вход, отключение входа | `src/core/auth.js` (`ROLES`, `PERMS`, `METHOD_PERMS`, `disableLogin`), `api.js` → `dispatch`/`disableLogin` |
| Деинсталлятор (вопрос об удалении данных) | `resources/installer.nsh`, `package.json` → `build.nsis.include` |
| Шифрование хранилища, пароли, резервные копии | `src/core/secure.js`, `src/core/store.js` (`enableEncryption`, `unlock`), `src/main/main.js` → `dpapiProtector` |
| Обновления | `src/core/updater.js`, `scripts/make-update-manifest.js`, `main.js` → `installUpdate`, `build.yml` (latest.yml, смоук `--smoke-update-dir`) |
| Импорт форматов | `src/core/importers.js`, `src/core/extract.js`, `src/core/pdf.js`, `src/core/weblogs.js` |
| Отпечатки выгрузок БД (DB_LEAK) | `src/core/dbprint.js` |
| IMAP-коннектор | `src/core/imap.js` (протокол), `src/core/api.js` → `imapSync` (логика), `src/main/main.js` (DPAPI, таймер) |
| Журнал действий аналитика | `src/core/api.js` → `AUDITED` |
| Хранилище (SQLite/JSON, миграция), окно анализа и архив | `src/core/store.js` (`setWindow`, `eventsPage`, `allEvents`, `hasEvent`), `api.js` → `saveRetention` |
| Хронология | `api.js` → `queryEvents`, `engine.js` → `analyzeRaw`/`eventIncidents`, `app.js` → `views.timeline`/`showEvent` |
| Выгрузки XLSX/CSV | `src/core/tabular.js`, `api.js` → `exportTable`/`buildTable`, `app.js` → `exportButtons`/`bindExport` |
| AD/LDAP: протокол / отображение атрибутов / API | `src/core/ldap.js` / `src/core/directory.js` / `api.js` → `directory*` |
| 1С: XLSX, словари колонок, CommerceML | `src/core/onec.js` |
| Правила слияния справочников | `src/core/merge.js` |
| Инкрементальный анализ, `ANALYZER_VERSION` (повышать при изменении правил!) | `src/core/engine.js` |
| Тесты | `test/core.test.js` (ядро), `test/connectors.test.js` (PDF, прокси, БД, IMAP с фейковым сервером), `test/storage.test.js` (SQLite, миграция, инкрементальность), `test/directory.test.js` (фейковый LDAP-сервер, мок ADSI, 1С, слияние), `test/analytics.test.js` (Louvain, дробление, сезонность/тренд/роль, демо v0.5), `test/ocr.test.js` (PDF-сканы, OCR, импорт письма со скриншотом), `test/security.test.js` (роли, вход, шифрование, резервные копии), `test/updater.test.js` (latest.yml, папка/HTTP/GitHub, подпись), `test/window.test.js` (окно анализа, архив, хронология, выгрузки), `test/help.test.js` (Markdown, ссылки справки, чек-лист внедрения), `test/helpers/make-zip.js` (ZIP/XLSX), `test/helpers/make-pdf.js` |
| Руководство пользователя/администратора (входит в установщик, `resources\docs`) | `docs/GUIDE.md` — **обновляйте при изменении интерфейса, ролей, коннекторов, порогов** |
| Проверка GUI без браузера | `scripts/gui-smoke-jsdom.js` (все экраны), `scripts/gui-auth-flow-jsdom.js` (сценарий входа, нужен dev-сервер с пустыми данными) |
| Водяные знаки | `src/core/watermark.js` |
| API для GUI | `src/core/api.js` |
| Экраны GUI | `src/renderer/app.js`, `styles.css`, `index.html` |
| Инструкция по внедрению | `docs/DEPLOYMENT.md` (27 шагов «Шаг N.») → `views.deploy` в `app.js`; автоматические отметки — `DEPLOY_CHECKS` (номер шага → id проверки из `getSetupChecklist`). **Меняете нумерацию шагов — обновите `DEPLOY_CHECKS`**, тест `test/help.test.js` это проверяет |
| Справка в программе | `docs/*.md` (источник; в установщике `resources\docs`) → `api.getDoc` (белый список `HELP_DOCS`) → `src/renderer/markdown.js` → `views.help` в `app.js`; чек-лист — `api.getSetupChecklist`/`setSetupStep`; раздел руководства для F1 — `HELP_SECTIONS` в `app.js`. **Меняете название экрана или нумерацию GUIDE — проверьте `npm test` (test/help.test.js ловит битые ссылки)** |
| Окно, меню, IPC, смоук-тест | `src/main/main.js` |
| Установщик, иконка | `package.json` → `build`, `resources/` |
| CI | `.github/workflows/build.yml` |
