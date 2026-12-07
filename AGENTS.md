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

1. **Ядро (`src/core`) — без внешних зависимостей и нативных модулей.** Это гарантирует сборку на любом раннере и тестируемость `node --test`. Если зависимость действительно нужна — только чистый JS, добавить в `dependencies`, описать в WORKLOG.
2. **GUI — vanilla JS без сборщика.** Новые экраны: `index.html` (пункт меню) + `views.<name>` в `app.js` + `TITLES`.
3. **Любой новый метод API** добавляется в `src/core/api.js` — он автоматически доступен и в Electron (IPC), и в браузерном режиме.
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
* Тест, поднимающий сервер (IMAP/LDAP), должен закрывать его в `t.after(...)`, иначе при падении `npm test` зависает.

## 6. Карта кода

| Нужно изменить… | Файл |
|---|---|
| Словари, домены, конкуренты, пороги по умолчанию | `src/core/defaults.js` |
| Правила по событию (DLP) | `src/core/rules.js` |
| Поведенческие метрики | `src/core/behavior.js` |
| Сговоры, аффилированность, закупки | `src/core/graph.js` |
| Скоринг и группы риска | `src/core/engine.js` |
| Импорт форматов | `src/core/importers.js`, `src/core/extract.js`, `src/core/pdf.js`, `src/core/weblogs.js` |
| Отпечатки выгрузок БД (DB_LEAK) | `src/core/dbprint.js` |
| IMAP-коннектор | `src/core/imap.js` (протокол), `src/core/api.js` → `imapSync` (логика), `src/main/main.js` (DPAPI, таймер) |
| Журнал действий аналитика | `src/core/api.js` → `AUDITED` |
| Хранилище (SQLite/JSON, миграция) | `src/core/store.js` |
| AD/LDAP: протокол / отображение атрибутов / API | `src/core/ldap.js` / `src/core/directory.js` / `api.js` → `directory*` |
| 1С: XLSX, словари колонок, CommerceML | `src/core/onec.js` |
| Правила слияния справочников | `src/core/merge.js` |
| Инкрементальный анализ, `ANALYZER_VERSION` (повышать при изменении правил!) | `src/core/engine.js` |
| Тесты | `test/core.test.js` (ядро), `test/connectors.test.js` (PDF, прокси, БД, IMAP с фейковым сервером), `test/storage.test.js` (SQLite, миграция, инкрементальность), `test/directory.test.js` (фейковый LDAP-сервер, мок ADSI, 1С, слияние), `test/helpers/make-zip.js` (ZIP/XLSX), `test/helpers/make-pdf.js` |
| Проверка GUI без браузера | `scripts/gui-smoke-jsdom.js` |
| Водяные знаки | `src/core/watermark.js` |
| API для GUI | `src/core/api.js` |
| Экраны GUI | `src/renderer/app.js`, `styles.css`, `index.html` |
| Окно, меню, IPC, смоук-тест | `src/main/main.js` |
| Установщик, иконка | `package.json` → `build`, `resources/` |
| CI | `.github/workflows/build.yml` |
