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
