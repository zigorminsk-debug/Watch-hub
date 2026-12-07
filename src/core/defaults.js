'use strict';
/**
 * Политики по умолчанию. Все списки редактируются в GUI (раздел «Политики»)
 * и сохраняются в хранилище. Термины словарей: регистр не важен, ё=е,
 * совпадение по началу слова + до 4 букв окончания (учёт склонений).
 * Термин, заканчивающийся на «*», — явный префикс любой длины.
 */

function defaultPolicy() {
  return {
    version: 1,
    companyName: 'Моя компания',
    companyDomains: ['watchco.by'],
    workHours: { start: 8, end: 19, weekend: [0, 6] },

    personalDomains: [
      'gmail.com', 'googlemail.com', 'mail.ru', 'bk.ru', 'inbox.ru', 'list.ru',
      'yandex.ru', 'yandex.by', 'ya.ru', 'tut.by', 'rambler.ru', 'outlook.com',
      'hotmail.com', 'live.com', 'icloud.com', 'proton.me', 'protonmail.com',
      'tutanota.com', 'gmx.com', 'yahoo.com',
    ],
    cloudServices: [
      'drive.google.com', 'docs.google.com', 'disk.yandex.ru', 'disk.yandex.by',
      'dropbox.com', 'mega.nz', 'wetransfer.com', 'onedrive.live.com',
      'cloud.mail.ru', 'files.fm', 'sendspace.com', 'pastebin.com', 'transfer.sh',
      'filemail.com', 'box.com',
    ],
    jobSites: [
      'rabota.by', 'hh.ru', 'hh.by', 'praca.by', 'belmeta.com', 'superjob.ru',
      'jobs.dev.by', 'zarplata.ru', 'linkedin.com/jobs', 'trudvsem.ru', 'gorodrabot.by',
    ],
    messengerWeb: ['web.telegram.org', 'web.whatsapp.com', 'viber.com', 'signal.org'],

    competitors: [
      { name: 'ООО «Конкурент-Плюс»', domains: ['konkurent-plus.by'], keywords: ['конкурент-плюс'] },
    ],

    // Honeytoken'ы — ложные записи (фиктивный клиент, e-mail, номер договора),
    // специально вложенные в конфиденциальные базы. Любое их появление
    // в канале передачи — почти 100% признак утечки.
    honeytokens: [
      { value: 'canary.client@watchco-test.by', description: 'Фиктивный клиент в CRM-выгрузке' },
      { value: 'Договор № КТ-0000-ЛОВУШКА', description: 'Фиктивный договор в базе договоров' },
    ],

    dictionaries: [
      {
        id: 'trade_secret',
        name: 'Коммерческая тайна',
        weight: 3,
        terms: [
          'коммерческая тайна', 'конфиденциальн*', 'для служебного пользования',
          'не для распространения', 'прайс', 'себестоимость', 'маржа', 'маржинальн*', 'наценка',
          'клиентская база', 'база клиентов', 'выгрузка crm', 'договор поставки', 'тендер',
          'коммерческое предложение', 'бизнес-план', 'финансовый отчет', 'условия контракта',
          'скидка для', 'закупочная цена', 'стратегия развития', 'исходный код', 'ноу-хау',
        ],
      },
      {
        id: 'job_search',
        name: 'Поиск работы',
        weight: 1,
        terms: [
          'резюме', 'вакансия', 'собеседование', 'оффер', 'заявление об уходе',
          'рекрутер', 'зарплатные ожидания', 'сопроводительное письмо', 'рассмотрите мою кандидатуру',
          'испытательный срок', 'curriculum vitae',
        ],
      },
      {
        id: 'kickback',
        name: 'Откаты / коррупция',
        weight: 4,
        terms: [
          'откат', 'процент от сделки', 'наличными', 'в конверте', 'бонус лично',
          'занести', 'свой процент', 'обнал', 'серая схема', 'без договора', 'мимо кассы',
          'благодарность лично', 'на карту жене', 'поделим',
        ],
      },
      {
        id: 'conspiracy',
        name: 'Конспирация / сговор',
        weight: 3,
        terms: [
          'удали после прочтения', 'никому не говори', 'не по почте', 'давай в телеграм',
          'на личную почту', 'между нами', 'чтобы никто не узнал', 'не пиши сюда',
          'сотри переписку', 'не по рабочей', 'служба безопасности', 'с личного телефона',
          'пиши в вайбер', 'удали письмо',
        ],
      },
      {
        id: 'disloyalty',
        name: 'Нелояльность',
        weight: 1,
        terms: [
          'надоела эта контора', 'уволюсь', 'ухожу из компании', 'отомщу', 'пусть горят',
          'достало все', 'начальство идиоты', 'сколько можно терпеть', 'кинули с премией',
        ],
      },
      {
        id: 'competitor_work',
        name: 'Работа на конкурента / сторонний бизнес',
        weight: 4,
        terms: [
          'переманить клиент*', 'увести клиентов', 'свою фирму', 'свое ип', 'параллельно работаю',
          'подработка', 'слить базу', 'сливать', 'передам базу', 'перейти к ним с клиентами',
          'откроем свое', 'по нашей теме у них',
        ],
      },
    ],

    // Текстовые объекты (регулярные выражения). validator: 'luhn' — проверка номера карты.
    textObjects: [
      { id: 'card', name: 'Номер банковской карты', pattern: '\\b(?:\\d[ -]?){13,19}\\b', validator: 'luhn', weight: 3 },
      { id: 'iban_by', name: 'Счёт IBAN (BY)', pattern: '\\bBY\\d{2}[A-Z0-9]{4}\\d{4}[A-Z0-9]{16}\\b', weight: 2 },
      { id: 'unp', name: 'УНП (РБ)', pattern: 'УНП[:\\s№]*\\d{9}\\b', weight: 1 },
      { id: 'inn', name: 'ИНН (РФ)', pattern: 'ИНН[:\\s№]*\\d{10,12}\\b', weight: 1 },
      { id: 'passport_by', name: 'Паспорт РБ', pattern: '\\b(?:AB|BM|HB|KH|MP|MC|KB|PP)\\s?\\d{7}\\b', weight: 3 },
      { id: 'personal_id_by', name: 'Идентификационный номер РБ', pattern: '\\b\\d{7}[A-Z]\\d{3}[A-Z]{2}\\d\\b', weight: 3 },
      { id: 'phone_by', name: 'Телефон +375', pattern: '\\+375\\s?\\(?\\d{2}\\)?\\s?\\d{3}[-\\s]?\\d{2}[-\\s]?\\d{2}', weight: 0.3 },
      { id: 'email', name: 'E-mail адрес', pattern: '[\\w.+\\-]+@[\\w\\-]+(?:\\.[\\w\\-]+)+', weight: 0.2 },
      { id: 'contract', name: 'Номер договора', pattern: 'договор[а-яё]*\\s*№\\s*[\\w\\-/]+', weight: 0.5 },
    ],

    thresholds: {
      massObjects: 10,          // ≥N контактов/телефонов в одном сообщении наружу = выгрузка базы
      usbFilesHigh: 50,         // файлов на USB за событие
      bytesHigh: 50 * 1024 * 1024,
      fingerprintMatch: 0.3,    // доля текста, совпадающая с эталоном
      zScore: 3,                // порог аномалии поведения
      minBaselineDays: 5,
      relayWindowHours: 72,     // окно «пересылка внутри → вывод наружу»
      syncWindowMinutes: 30,    // окно синхронных действий
      dealConcentration: 0.6,   // доля сделок с одним поставщиком
      minDeals: 5,
      dbMatchRows: 3,           // ≥N строк защищаемой базы в одном событии = выгрузка
      tenderThreshold: 40000,   // порог конкурентной процедуры закупки (по положению о закупках организации)
      splitWindowDays: 10,      // окно поиска дробления закупки
      splitMinShare: 0.5,       // часть закупки учитывается, если она ≥ этой доли порога
      trendDays: 14,            // окно тренда UEBA (последние N дней против предыдущих)
      trendRatio: 2,            // во сколько раз должен вырасти средний уровень метрики
      roleMinOwners: 2,         // ресурс «принадлежит» отделу, если им пользуются ≥N его сотрудников
      communityMinSize: 3,      // минимальный размер неформальной группы (Louvain)
      nightLinkMin: 4,          // ≥N внутренних сообщений пары в нерабочее время
    },
  };
}

module.exports = { defaultPolicy };
