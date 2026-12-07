# Сборка и CI

## Локально

```bash
npm ci                      # зависимости (Electron, electron-builder)
npm test                    # тесты ядра (node --test), Electron не нужен
npm run lint                # проверка синтаксиса всех JS
npm run dev:web             # GUI в браузере: http://localhost:5173 (без Electron)
npm start                   # настольное приложение (нужен скачанный бинарник Electron)
npm run dist:win            # установщик dist/Watch-Hub-Setup-<версия>.exe (на Windows)
```

В средах без доступа к CDN Electron ставьте зависимости так:
`ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci` — тесты и браузерный режим работают, `npm start` — нет.

Собрать NSIS-установщик на Linux без Wine нельзя — поэтому сборка `.exe` выполняется в GitHub Actions.

## GitHub Actions — `.github/workflows/build.yml`

Запуск: **каждый push в любую ветку**, pull request, ручной запуск (`workflow_dispatch`), теги `v*`.

| Job | Runner | Что делает |
|---|---|---|
| `test` | ubuntu-latest | `npm ci` (без бинарника Electron), `npm run lint`, `npm test` |
| `build-windows` | windows-latest | `npm ci`, `electron-builder --win nsis --x64`, загрузка артефакта `Watch-Hub-Setup-win-x64-<run_number>` (exe, blockmap, latest.yml), хранение 30 дней |
| `release` | ubuntu-latest | Только для тегов `v*`: GitHub Release с `.exe` |

Номер сборки Windows: `<version>.<run_number>` (`-c.buildVersion`). Подпись кода отключена
(`CSC_IDENTITY_AUTO_DISCOVERY=false`) — Windows SmartScreen покажет предупреждение «Неизвестный издатель».
Для подписи добавьте секреты `CSC_LINK` (base64 .pfx) и `CSC_KEY_PASSWORD` и уберите эту переменную.

### Команды для агента / разработчика

```bash
gh run list --branch <ветка> --limit 5                 # последние запуски
gh run watch <run-id> --exit-status                    # ждать завершения
gh run view <run-id> --log-failed                      # логи упавших шагов
gh run download <run-id> -D /tmp/artifacts             # скачать установщик
gh workflow run build.yml --ref <ветка>                # ручной запуск
```

Где скачать установщик в браузере: GitHub → вкладка **Actions** → запуск → блок **Artifacts** →
`Watch-Hub-Setup-win-x64-N` (zip с `Watch-Hub-Setup-0.1.0.exe`).

### Выпуск версии

1. Поднять `version` в `package.json`.
2. Записать изменения в `docs/WORKLOG.md`.
3. `git tag v0.2.0 && git push origin v0.2.0` → релиз появится в **Releases**.

## Установщик (NSIS)

* Мастер установки на русском (и английском), выбор каталога, ярлыки на рабочем столе и в «Пуске».
* Страница с условиями использования: `resources/license_ru.txt` (правовые требования).
* Установка для текущего пользователя (без прав администратора; повышение — по запросу).
* Данные: `%APPDATA%\Watch-Hub\data\watchhub.db` (SQLite; до v0.3 — `watchhub-data.json`, переносится автоматически) — не удаляются при деинсталляции.
* E2E-смоук дополнительно проверяет хранилище: `storage=sqlite restart=0/N` в аннотации означает, что после перезапуска 0 событий переанализировано, N взято из кеша.
* В комплекте: `resources\collector\Collect-WatchHubEvents.ps1`, `resources\samples\*`.

## Ресурсы

* `resources/icon.png` (512×512), `resources/icon.ico` — иконка (сгенерирована скриптом на Pillow).
* Каталог назван `resources/`, а не `build/`, т.к. `build/` часто исключается из снимков/индексации.
