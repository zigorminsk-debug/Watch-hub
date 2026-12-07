# Форматы данных для импорта

Импорт: раздел **«Данные»** → перетащить файлы. Поддерживаются `.json`, `.ndjson/.jsonl`, `.csv/.tsv`, `.eml`.
Повторный импорт тех же событий не создаёт дублей (ID события — хеш ключевых полей, если не задан явно).
Примеры — папка `samples/` (в установленной программе: `resources\samples`).

## Событие

| Поле | Тип | Описание |
|---|---|---|
| `id` | string | Необязательно. Уникальный ID; если нет — вычисляется |
| `ts` | string | Время. ISO 8601. Без часового пояса — трактуется как локальное время организации |
| `user` | string | Логин сотрудника (как в справочнике). Если пусто — определяется по `from` |
| `channel` | string | `email`, `messenger`, `web`, `cloud`, `usb`, `print`, `file`, `logon`, `phone` |
| `action` | string | `send`, `visit`, `upload`, `copy`, `read`, `write`, `print`, `connect`… |
| `from` | string | Адрес отправителя |
| `to` | string[] | Получатели (в CSV — через `\|`) |
| `subject`, `text` | string | Тема и текст |
| `attachments` | object[] | `{name, size, text?, encrypted?}`; в CSV — имена через `\|` |
| `url` | string | Для веб/облака |
| `path` | string | Путь к файлу/папке |
| `device` | string | Устройство (USB, принтер) |
| `files`, `bytes`, `pages` | number | Количество файлов, объём, страницы |
| `host` | string | Компьютер |

JSON-файл может быть массивом событий или объектом:

```json
{
  "employees": [ ... ],
  "counterparties": [ ... ],
  "deals": [ ... ],
  "events": [
    {"ts": "2026-11-20T22:41:00", "user": "ivanov", "channel": "email", "from": "ivanov@company.by",
     "to": ["someone@gmail.com"], "subject": "для себя",
     "attachments": [{"name": "База.xlsx", "size": 1840000, "text": "…"}], "bytes": 1840000}
  ]
}
```

## Сотрудник (`employees`)

CSV определяется по колонке `login` + `department`/`name`.

| Поле | Описание |
|---|---|
| `login` | Логин (ключ) |
| `name` | ФИО (первое слово — фамилия, используется для поиска аффилированности) |
| `department`, `position` | Отдел, должность |
| `status` | `active`, `notice` (увольняется), `dismissal` (уволен), `probation` |
| `emails` | Корпоративные адреса (\|) |
| `personalEmails` | Известные личные адреса (\|) — не считаются «общим внешним контактом» |
| `phones`, `bankAccounts`, `address` | Для сверки с контрагентами |
| `relatives` | ФИО близких родственников (\|) — для сверки с руководителями контрагентов (только при законном основании обработки) |
| `ips`, `hosts` | IP-адреса и имена компьютеров сотрудника (\|) — для привязки анонимных записей прокси/NGFW |

### Привязка событий к сотруднику (v0.2.0)
1. `user` как есть, а также `DOMAIN\login`, `login@domain`, корпоративный e-mail сотрудника;
2. `ip` / `host` события по полям `ips` / `hosts` справочника;
3. `from` = адрес сотрудника → исходящее;
4. письмо **извне** на адрес сотрудника → `user` = получатель, `action = receive` (входящее). Входящие не считаются передачей наружу,
   но проверяются правилами `COMPETITOR_INBOUND`, `JOB_SEARCH_MAIL`, `DB_LEAK` (низкий уровень) и попадают в граф как связь с отправителем.

## Контрагент (`counterparties`)

CSV определяется по `name` + `director`/`unp`/`domains`.
Поля: `name`, `unp`, `director`, `phones`, `emails`, `domains`, `address`, `bankAccounts`.

## Сделка (`deals`)

CSV определяется по `manager` + `supplier`.
Поля: `id`, `date`, `manager` (логин), `supplier` (точное название контрагента), `item`, `price`, `amount`.

## EML

Стандартные письма (экспорт из Outlook/Thunderbird, журналирование Exchange). Разбираются заголовки
From/To/Cc/Bcc/Subject/Date (RFC 2047), multipart, base64/quoted-printable, кодировки UTF-8/Windows-1251/KOI8-R;
из вложений извлекается текст (txt, html, docx, xlsx, pptx, odt), зашифрованные ZIP помечаются.

## Синонимы колонок CSV событий (v0.2.0)
Выгрузки сторонних систем (DLP, NGFW, трекинг-логи Exchange) можно импортировать без переименования колонок:
`timestamp/datetime/date/time/дата/время → ts`, `username/login/account/пользователь/логин → user`,
`sender/отправитель → from`, `recipients/recipient/получатели → to`, `message-subject/тема → subject`,
`uri/адрес → url`, `client ip/src ip/c-ip → ip`, `size/total-bytes/размер → bytes`, `computer/hostname/компьютер → host`.
Справочники (сотрудники, контрагенты, сделки) синонимам не подвергаются. Дата `20.11.2026 10:00` распознаётся.

## Журналы прокси (`.log`) — v0.2.0
Формат определяется автоматически (`src/core/weblogs.js`):

| Формат | Пример строки |
|---|---|
| Squid native | `1795240800.123 512 10.0.0.21 TCP_TUNNEL/200 4521 CONNECT rabota.by:443 ivanov HIER_DIRECT/1.2.3.4 -` |
| W3C Extended (IIS, MS TMG/ISA, многие NGFW) | заголовок `#Fields: date time c-ip cs-username cs-method cs-uri cs-bytes sc-status …` |
| Apache/nginx combined | `10.0.0.5 - petrov [20/Nov/2026:13:55:36 +0300] "GET http://hh.ru/ HTTP/1.1" 200 2326 "-" "UA"` |

Записи агрегируются: **пользователь × хост × час × действие** → одно событие `channel: web` с полями `hits` (число запросов) и `bytes`.
Ответы 407 (запрос авторизации) отбрасываются. `POST/PUT` на облако/почту/мессенджер или с телом ≥ 100 КБ → `action: upload`.
Пользователь `DOMAIN\login` сводится к `login`; анонимные записи привязываются по IP (см. `ips` в справочнике).
Примеры: `samples/squid-access.log`, `samples/w3c-proxy.log`.

## PDF (v0.2.0)
Текст извлекается собственным парсером (`src/core/pdf.js`): потоки FlateDecode, объектные потоки (ObjStm),
шрифты с ToUnicode (в т.ч. Identity-H/CID — кириллица из Word/LibreOffice), Differences и WinAnsi/1251.
Сканы без текстового слоя дают пустой текст (OCR — в ROADMAP), зашифрованные PDF помечаются `encrypted`.

## Защищаемые базы данных (отпечатки выгрузок) — v0.2.0
«Политики» → «Защищаемые базы данных» → CSV с заголовком (выгрузка CRM/1С/кадров).
Для каждой строки сохраняются солёные хеши ячеек: e-mail, телефон (последние 9 цифр), числа ≥ 6 цифр (УНП, счета, договоры),
фразы 2–6 слов (названия, ФИО). Исходный текст **не хранится**. Строка считается найденной в событии, если совпал
уникальный признак (e-mail/телефон/номер) или ≥ 2 текстовых поля. Порог инцидента `DB_LEAK` — `thresholds.dbMatchRows` (по умолчанию 3).

## IMAP-коннектор (журналирующий ящик) — v0.2.0
Раздел «Коннекторы». Только чтение (`EXAMINE`, `BODY.PEEK[]`), забираются лишь новые письма (UID > последнего, с учётом UIDVALIDITY),
дедупликация по `Message-ID`. Пароль хранится зашифрованным Windows DPAPI (`safeStorage`); в браузерном режиме — обфускация.
Автосинхронизация — каждые N минут (настройка), проверка раз в минуту в главном процессе.
Как получить журналирующий ящик: Exchange — правило журналирования или транспортное правило «Bcc на journal@»;
Postfix — `always_bcc = journal@company.by`; Яндекс 360 / Google Workspace — правило пересылки копий.

## Сбор из журналов Windows

```powershell
# один раз на ПК (или через GPO): включить журнал печати и аудит
.\Collect-WatchHubEvents.ps1 -EnableAuditing
# выгрузка за 30 дней
.\Collect-WatchHubEvents.ps1 -Days 30
# с нескольких ПК
.\Collect-WatchHubEvents.ps1 -ComputerName PC-001,PC-002 -Days 14 -OutFile \\fs01\sec\events.ndjson
```

Полученный `.ndjson` импортируется в Watch-Hub.
