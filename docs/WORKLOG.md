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
| #4 | запись результатов #3 в WORKLOG (только документация) | ожидается ✅ — проверить `gh run list --branch arena/c749102c-watch-hub` |

### Проверка GUI без браузера (jsdom)
```bash
mkdir -p /tmp/jsd && cd /tmp/jsd && npm init -y && npm i jsdom@24
# запустить dev-сервер: PORT=5173 node dev/server.js  (в другом процессе)
# скрипт: загрузить http://127.0.0.1:5173/ с runScripts:'dangerously', подменить fetch на абсолютные URL,
# заглушить ResizeObserver и canvas.getContext, кликать по [data-view] и проверять #view на '<h2>Ошибка</h2>'.
```
Аналогичная проверка в реальном Electron на Windows выполняется в CI (`--smoke-test`).

### Что дальше (рекомендуемый порядок)
1. Коннектор IMAP/Exchange и парсеры логов прокси (P1 в ROADMAP).
2. PDF-извлечение и отпечатки выгрузок БД.
3. SQLite + инкрементальный анализ.
4. Подпись установщика, роли и журнал действий аналитика.
