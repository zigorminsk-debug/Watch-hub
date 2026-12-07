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
| `release` | ubuntu-latest | Только для тегов `v*`: GitHub Release с `.exe` и `latest.yml` (источник обновлений «GitHub Releases») |

Номер сборки Windows: `<version>.<run_number>` (`-c.buildVersion`).

## Подпись кода (v0.3.0)

Без подписи Windows SmartScreen показывает «Неизвестный издатель», а антивирусы чаще дают ложные срабатывания.
Конвейер уже готов — нужен только сертификат:

1. Получите сертификат подписи кода (OV или EV) у удостоверяющего центра (Sectigo, DigiCert, GlobalSign и т.п.)
   в формате **.pfx** (PKCS#12) с паролем. Для EV-сертификатов на токене/HSM нужен облачный вариант
   (DigiCert KeyLocker, SSL.com eSigner, Azure Trusted Signing) — см. документацию electron-builder `win.signtoolOptions` / `azureSignOptions`.
2. Закодируйте файл: PowerShell `[Convert]::ToBase64String([IO.File]::ReadAllBytes('cert.pfx')) | Set-Clipboard`.
3. GitHub → репозиторий → **Settings → Secrets and variables → Actions → New repository secret**:
   `CSC_LINK` = строка base64 (или https-ссылка на .pfx), `CSC_KEY_PASSWORD` = пароль.
4. Любой push запустит сборку; шаг «Сборка установщика NSIS» выведет аннотацию `Signing: сертификат задан…`,
   шаг «Проверка цифровой подписи» — `Signature: Watch-Hub-Setup-x.y.z.exe: Valid (CN=…)`.
   Без секретов: `Signature: … NotSigned` — это ожидаемо.

Секреты передаются в electron-builder только если не пусты (переменные `WH_CSC_*` → `CSC_*`), поэтому сборки из форков
и без сертификата работают как раньше. `CSC_IDENTITY_AUTO_DISCOVERY=false` оставлен: он отключает лишь поиск
сертификата в системном хранилище раннера, а не подпись по `CSC_LINK`.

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

## Автообновление (v0.6.0)

`latest.yml` (версия, имя установщика, SHA-512 в base64, размер) формирует `node scripts/make-update-manifest.js dist` —
шаг «Манифест обновления latest.yml»; файл входит в артефакт и в релиз.

Варианты публикации для заказчика (выбираются в программе: «Администрирование» → «Обновления»):

| Источник | Что выложить | Когда подходит |
|---|---|---|
| GitHub Releases | `git tag vX.Y.Z && git push origin vX.Y.Z` → job `release` прикрепит exe и latest.yml | ПК с доступом к github.com |
| Внутренний веб-сервер (HTTPS) | `latest.yml` и `Watch-Hub-Setup-X.Y.Z.exe` в один каталог сайта | закрытый контур с интранетом |
| Сетевая папка | те же два файла в `\\server\soft\Watch-Hub` | проще всего в домене Windows |

Смоук-тест проверяет механизм на каждом push: CI копирует установщик в `%RUNNER_TEMP%\WatchHubUpdates`, пишет туда latest.yml
с версией 99.0.0 и запускает приложение с `--smoke-update-dir=…`; в аннотации — `security=[… update=99.0.0:available:sha512-ok:sig=NotSigned]`.
Там же проверяются шифрование с ключом под DPAPI (`enc=dpapi reopen=N/N`) и права ролей (`auth=AUTH_REQUIRED/FORBIDDEN/<инцидентов>`),
а в GUI — экран входа (`views: … login=ok`).

## Установщик (NSIS)

* Мастер установки на русском (и английском), выбор каталога, ярлыки на рабочем столе и в «Пуске».
* Страница с условиями использования: `resources/license_ru.txt` (правовые требования).
* Установка для текущего пользователя (без прав администратора; повышение — по запросу).
* Данные: `%APPDATA%\Watch-Hub\data\watchhub.db` (SQLite; до v0.3 — `watchhub-data.json`, переносится автоматически).
* Удаление (v0.7.1, `resources/installer.nsh` → макрос `customUnInstall`, подключён через `build.nsis.include`): при обычном удалении —
  вопрос «Удалить также данные?» (по умолчанию «Нет»); при обновлении (`--updated`) и тихом удалении `/S` данные остаются;
  `/S --delete-app-data` — удаляет (ключ обрабатывает шаблон electron-builder). **Файл `.nsh` хранить в UTF-8 с BOM**, иначе
  makensis прочитает кириллицу как ANSI. Шаг CI «Проверка удаления» проверяет: переустановка и `/S` сохраняют
  `%APPDATA%\Watch-Hub\data`, `/S --delete-app-data` удаляет; аннотация `Uninstall: reinstall=kept silent=kept(exit 0) delete-app-data=removed(exit 0)`.
* E2E-смоук дополнительно проверяет хранилище: `storage=sqlite restart=0/N` в аннотации означает, что после перезапуска 0 событий переанализировано, N взято из кеша.
* В комплекте: `resources\collector\Collect-WatchHubEvents.ps1`, `resources\samples\*`.

## Ресурсы

* `resources/icon.png` (512×512), `resources/icon.ico` — иконка (сгенерирована скриптом на Pillow).
* Каталог назван `resources/`, а не `build/`, т.к. `build/` часто исключается из снимков/индексации.
