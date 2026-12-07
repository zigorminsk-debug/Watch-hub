'use strict';
/**
 * Генератор демонстрационных данных: вымышленная компания watchco.by,
 * 30 дней фонового трафика + встроенные сценарии угроз:
 *  S1. Иванов (продажи, увольняется): поиск работы, клиентская база на gmail ночью, USB.
 *  S2. Сидорова (финансы) → Козлов (продажи) → конкурент: сговор-ретранслятор.
 *  S3. Козлов + Морозов: синхронное ночное копирование на USB.
 *  S4. Петров (снабжение): аффилированный поставщик, откаты, переплата.
 *  S5. Новикова (маркетинг): стратегия в публичное облако.
 *  S6. Смирнов (ИТ): нелояльность.
 *  S7. Иванов: нарастающая печать в последние 2 недели (тренд UEBA).
 *  S8. Зайцев (склад): дробление закупки транспортных услуг под порог тендера.
 *  S9. Козлов ↔ Морозов: ночная переписка перед синхронным копированием (временной мотив).
 * Все имена, адреса и данные вымышлены.
 */
const { prng } = require('./util');
const { makeFingerprint } = require('./fingerprint');
const { makeDbPrint } = require('./dbprint');
const { defaultPolicy } = require('./defaults');

const DOMAIN = 'watchco.by';
const START = new Date(2026, 10, 2); // 2 ноября 2026, пн
const DAYS = 30;

const EMPLOYEES = [
  ['ivanov', 'Иванов Алексей', 'Продажи', 'Менеджер по продажам', 'notice', ['+375 29 111-22-33'], ['ivanov.a.private@gmail.com']],
  ['kozlov', 'Козлов Дмитрий', 'Продажи', 'Ведущий менеджер', 'active', ['+375 29 222-33-44'], ['dkozlov@mail.ru']],
  ['volkova', 'Волкова Анна', 'Продажи', 'Менеджер по продажам', 'active', [], []],
  ['lebedev', 'Лебедев Игорь', 'Продажи', 'Руководитель отдела', 'active', [], []],
  ['egorova', 'Егорова Ольга', 'Продажи', 'Менеджер по продажам', 'active', [], []],
  ['sidorova', 'Сидорова Елена', 'Финансы', 'Экономист', 'active', ['+375 33 555-66-77'], ['lena.sid@yandex.by']],
  ['pavlova', 'Павлова Мария', 'Финансы', 'Главный бухгалтер', 'active', [], []],
  ['fedorov', 'Фёдоров Павел', 'Финансы', 'Финансовый директор', 'active', [], []],
  ['kuznetsova', 'Кузнецова Ирина', 'Финансы', 'Бухгалтер', 'active', [], []],
  ['petrov', 'Петров Сергей', 'Снабжение', 'Менеджер по закупкам', 'active', ['+375 44 777-88-99'], ['s.petrov77@tut.by']],
  ['orlova', 'Орлова Наталья', 'Снабжение', 'Специалист по закупкам', 'active', [], []],
  ['sokolov', 'Соколов Андрей', 'Снабжение', 'Руководитель снабжения', 'active', [], []],
  ['morozov', 'Морозов Виктор', 'Логистика', 'Кладовщик', 'active', [], []],
  ['belova', 'Белова Светлана', 'Логистика', 'Логист', 'active', [], []],
  ['zaycev', 'Зайцев Олег', 'Логистика', 'Начальник склада', 'active', [], []],
  ['novikova', 'Новикова Дарья', 'Маркетинг', 'Маркетолог', 'active', [], []],
  ['romanov', 'Романов Кирилл', 'Маркетинг', 'Руководитель маркетинга', 'active', [], []],
  ['vasileva', 'Васильева Юлия', 'Маркетинг', 'SMM-специалист', 'active', [], []],
  ['smirnov', 'Смирнов Артём', 'ИТ', 'Системный администратор', 'active', [], []],
  ['popov', 'Попов Никита', 'ИТ', 'Программист', 'active', [], []],
  ['makarov', 'Макаров Денис', 'ИТ', 'Руководитель ИТ', 'active', [], []],
  ['nikolaeva', 'Николаева Татьяна', 'HR', 'HR-менеджер', 'active', [], []],
  ['gromov', 'Громов Владимир', 'Руководство', 'Генеральный директор', 'active', [], []],
  ['titova', 'Титова Ксения', 'Руководство', 'Помощник руководителя', 'active', [], []],
];

const COUNTERPARTIES = [
  { name: 'ООО «СтройПоставка»', unp: '191234567', director: 'Петрова Ирина Викторовна', phones: ['+375 44 777-88-99'], emails: ['sales@stroypostavka.by'], domains: ['stroypostavka.by'], address: 'г. Минск, ул. Складская, 5' },
  { name: 'ОАО «БелМеталл»', unp: '100345678', director: 'Ковалёв Пётр Ильич', phones: ['+375 17 200-10-10'], emails: ['zakaz@belmetall.by'], domains: ['belmetall.by'], address: 'г. Минск, пр. Партизанский, 100' },
  { name: 'ЧУП «ТрансЛогик»', unp: '192876543', director: 'Савченко Олег Олегович', phones: ['+375 29 300-40-50'], emails: ['info@translogic.by'], domains: ['translogic.by'], address: 'г. Борисов, ул. Заводская, 1' },
  { name: 'ООО «ОфисПро»', unp: '193111222', director: 'Лукашевич Анна Сергеевна', phones: ['+375 17 333-22-11'], emails: ['office@officepro.by'], domains: ['officepro.by'], address: 'г. Минск, ул. Немига, 3' },
];

const SECRET_DOC = `СЕБЕСТОИМОСТЬ И МАРЖА ПО ТОВАРНЫМ ГРУППАМ НА 2026 ГОД. Коммерческая тайна. Для служебного пользования.
Товарная группа «Профнастил»: закупочная цена 18,40 BYN за м2, себестоимость с логистикой 21,10 BYN, отпускная цена 29,90 BYN, маржа 29 процентов.
Товарная группа «Металлочерепица»: закупочная цена 22,70 BYN, себестоимость 25,30 BYN, отпускная цена 36,50 BYN, маржа 31 процент.
Скидка для ключевых клиентов не более 12 процентов, для дилеров первой категории 15 процентов при объёме от 500 м2 в месяц.
Стратегия ценообразования на первый квартал: удержание цен при росте закупочных цен на 5 процентов за счёт сокращения логистических издержек.
Ключевые клиенты по объёму: ООО Кровля-Мастер, ЧУП ДомСтрой, ОДО ТеплоДом, ИП Сергеев, ООО СтройГрад.`;

const STRATEGY_DOC = `Стратегия развития компании на 2027 год. Конфиденциально. Выход на рынок Гродненской и Брестской областей, открытие двух складов, запуск собственной торговой марки кровельных материалов, целевая маржа 33 процента, бюджет маркетинга 450 тысяч BYN.`;

function pad(n) { return String(n).padStart(2, '0'); }
function ts(day, h, m) {
  const d = new Date(START.getTime());
  d.setDate(d.getDate() + day);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(h)}:${pad(m)}:00`;
}
function isWeekend(day) { const d = new Date(START.getTime()); d.setDate(d.getDate() + day); return d.getDay() === 0 || d.getDay() === 6; }

function generateDemo() {
  const rnd = prng(20261207);
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const ri = (a, b) => a + Math.floor(rnd() * (b - a + 1));
  const events = [];
  let seq = 0;
  const add = (e) => { events.push({ id: 'D' + (++seq).toString(36).padStart(5, '0'), ...e }); };
  const mail = (login) => login + '@' + DOMAIN;

  const employees = EMPLOYEES.map(([login, name, department, position, status, phones, personalEmails]) => ({
    login, name, department, position, status, emails: [mail(login)], phones, personalEmails,
  }));
  const byDept = {};
  for (const e of employees) (byDept[e.department] = byDept[e.department] || []).push(e.login);

  const routineSubjects = ['План на неделю', 'Отчёт за день', 'Согласование счёта', 'Встреча в 15:00', 'График отпусков', 'Заявка на доставку', 'Уточнение по заказу', 'Протокол совещания', 'Акт сверки', 'Остатки на складе'];
  const routineTexts = ['Коллеги, направляю информацию для ознакомления.', 'Прошу согласовать до конца дня.', 'Добрый день! Уточните, пожалуйста, сроки.', 'Спасибо, принято в работу.', 'Во вложении обновлённая версия.'];
  const sites = ['https://www.onliner.by', 'https://news.tut.by', 'https://www.nbrb.by', 'https://portal.nalog.gov.by', 'https://www.belta.by', 'https://kufar.by', 'https://www.google.com/search?q=кровля', 'https://youtube.com'];

  // ---------- Фоновый трафик ----------
  for (let day = 0; day < DAYS; day++) {
    if (isWeekend(day)) continue;
    for (const e of employees) {
      const nMail = ri(3, 9);
      for (let i = 0; i < nMail; i++) {
        const sameDept = rnd() < 0.75;
        const peers = sameDept ? byDept[e.department].filter((x) => x !== e.login) : employees.map((x) => x.login).filter((x) => x !== e.login);
        if (!peers.length) continue;
        add({ ts: ts(day, ri(9, 17), ri(0, 59)), user: e.login, channel: 'email', from: mail(e.login), to: [mail(pick(peers))],
          subject: pick(routineSubjects), text: pick(routineTexts), bytes: ri(2, 80) * 1024 });
      }
      if (['Снабжение', 'Логистика', 'Продажи', 'Финансы'].includes(e.department) && rnd() < 0.6) {
        const cp = pick(COUNTERPARTIES);
        add({ ts: ts(day, ri(9, 17), ri(0, 59)), user: e.login, channel: 'email', from: mail(e.login), to: [cp.emails[0]],
          subject: 'Заказ и счёт', text: 'Добрый день! Просим выставить счёт по заявке.', bytes: ri(10, 200) * 1024 });
      }
      for (let i = 0; i < ri(2, 6); i++) add({ ts: ts(day, ri(9, 17), ri(0, 59)), user: e.login, channel: 'web', action: 'visit', url: pick(sites), bytes: ri(50, 900) * 1024 });
      add({ ts: ts(day, ri(9, 17), ri(0, 59)), user: e.login, channel: 'file', action: 'read', path: `\\\\fs01\\${e.department}\\Документы`, files: ri(3, 20) });
      if (rnd() < 0.3) add({ ts: ts(day, ri(9, 17), ri(0, 59)), user: e.login, channel: 'print', subject: pick(routineSubjects), pages: ri(1, 6) });
      if (rnd() < 0.04) add({ ts: ts(day, ri(9, 17), ri(0, 59)), user: e.login, channel: 'usb', action: 'copy', device: 'Kingston DT 16GB', files: ri(1, 4), bytes: ri(1, 20) * 1048576 });
    }
  }

  // ---------- S1: Иванов готовится уйти и уносит базу ----------
  for (const day of [15, 16, 18, 21, 22, 23, 24, 25]) {
    add({ ts: ts(day, ri(12, 13), ri(0, 59)), user: 'ivanov', channel: 'web', action: 'visit', url: pick(['https://rabota.by/vacancy/123456', 'https://hh.ru/search/vacancy?text=менеджер+по+продажам', 'https://praca.by/search']) });
  }
  add({ ts: ts(17, 13, 5), user: 'ivanov', channel: 'email', from: mail('ivanov'), to: ['hr@konkurent-plus.by'],
    subject: 'Резюме — менеджер по продажам', text: 'Добрый день! Прошу рассмотреть мою кандидатуру на вакансию менеджера по продажам. Резюме во вложении. Зарплатные ожидания обсудим на собеседовании. Готов привести клиентов.',
    attachments: [{ name: 'Резюме_Иванов.docx', size: 48000, text: 'Резюме. Иванов Алексей. Опыт продаж кровельных материалов 6 лет.' }] });
  const clients = [];
  const crmRows = [];
  for (let i = 0; i < 40; i++) {
    const phone = `+375 29 ${ri(100, 999)}-${ri(10, 99)}-${ri(10, 99)}`;
    clients.push(`ООО Клиент-${i + 1}; contact${i + 1}@client${i + 1}.by; ${phone}`);
    crmRows.push({ company: `ООО Клиент-${i + 1}`, email: `contact${i + 1}@client${i + 1}.by`, phone, manager: ['ivanov', 'kozlov', 'volkova', 'egorova'][i % 4] }); // без ГПСЧ: не сдвигать последовательность демо
  }
  clients.push('ООО Тест-Канарейка; canary.client@watchco-test.by; +375 29 000-00-00');
  crmRows.push({ company: 'ООО Тест-Канарейка', email: 'canary.client@watchco-test.by', phone: '+375 29 000-00-00', manager: 'lebedev' });
  // Входящее письмо от рекрутера конкурента (направление определяется автоматически: внешний → сотрудник)
  add({ ts: ts(16, 11, 20), channel: 'email', from: 'hr@konkurent-plus.by', to: [mail('ivanov')],
    subject: 'Вакансия ведущего менеджера', text: 'Алексей, добрый день! Приглашаем на собеседование. Оффер обсудим, условия лучше текущих.' });
  add({ ts: ts(24, 22, 41), user: 'ivanov', channel: 'email', from: mail('ivanov'), to: ['ivanov.a.private@gmail.com'],
    subject: 'для себя', text: 'выгрузка',
    attachments: [{ name: 'Клиентская база 2026.xlsx', size: 1840000, text: 'Клиентская база. Конфиденциально.\n' + clients.join('\n') }], bytes: 1840000 });
  add({ ts: ts(25, 20, 15), user: 'ivanov', channel: 'usb', action: 'copy', device: 'SanDisk Ultra 64GB', files: 214, bytes: 3.2e9, path: 'D:\\Продажи\\Клиенты\\' });
  add({ ts: ts(25, 20, 30), user: 'ivanov', channel: 'messenger', from: mail('ivanov'), to: ['ivanov.a.private@gmail.com'], text: 'всё скопировал, увольняюсь в пятницу, надоела эта контора' });

  // ---------- S2: Сговор Сидорова → Козлов → конкурент ----------
  add({ ts: ts(18, 17, 52), user: 'sidorova', channel: 'email', from: mail('sidorova'), to: [mail('kozlov')],
    subject: 'то, что просил', text: 'Дима, как договаривались. Только между нами, удали после прочтения. Дальше давай в телеграм.',
    attachments: [{ name: 'Себестоимость и маржа 2026.xlsx', size: 92000, text: SECRET_DOC }], bytes: 92000 });
  add({ ts: ts(19, 9, 14), user: 'kozlov', channel: 'email', from: mail('kozlov'), to: ['d.orlov@konkurent-plus.by'],
    subject: 'FW: то, что просил', text: 'Денис, как обещал. По нашей теме у них всё в файле.',
    attachments: [{ name: 'Себестоимость и маржа 2026.xlsx', size: 92000, text: SECRET_DOC }], bytes: 92000 });
  for (const [day, who] of [[10, 'kozlov'], [12, 'sidorova'], [16, 'kozlov'], [20, 'sidorova'], [22, 'kozlov']]) {
    add({ ts: ts(day, ri(18, 21), ri(0, 59)), user: who, channel: 'email', from: mail(who), to: ['partner.biz2026@mail.ru'],
      subject: 'встреча', text: 'созвонимся вечером, не по рабочей почте' });
  }
  add({ ts: ts(21, 14, 3), user: 'kozlov', channel: 'messenger', from: mail('kozlov'), to: [mail('sidorova')], text: 'Лена, по деньгам: свой процент получишь наличными, как договорились. Никому не говори.' });

  // ---------- S3: синхронный ночной USB ----------
  add({ ts: ts(23, 23, 5), user: 'kozlov', channel: 'usb', action: 'copy', device: 'Transcend 32GB', files: 88, bytes: 640e6, path: '\\\\fs01\\Продажи\\Договоры' });
  add({ ts: ts(23, 23, 21), user: 'morozov', channel: 'usb', action: 'copy', device: 'Transcend 32GB', files: 61, bytes: 410e6, path: '\\\\fs01\\Логистика\\Маршруты и тарифы' });
  add({ ts: ts(26, 22, 40), user: 'kozlov', channel: 'file', action: 'read', path: '\\\\fs01\\Финансы\\Себестоимость', files: 45 });
  add({ ts: ts(26, 22, 55), user: 'morozov', channel: 'file', action: 'read', path: '\\\\fs01\\Продажи\\Клиенты', files: 60 });

  // ---------- S4: Петров — аффилированный поставщик ----------
  const deals = [];
  const items = ['Профнастил С8', 'Саморез кровельный', 'Металлочерепица Монтеррей', 'Утеплитель 100мм'];
  const basePrice = { 'Профнастил С8': 18.4, 'Саморез кровельный': 0.12, 'Металлочерепица Монтеррей': 22.7, 'Утеплитель 100мм': 9.8 };
  for (let i = 0; i < 18; i++) {
    const it = pick(items);
    const mgr = i < 12 ? 'petrov' : pick(['orlova', 'sokolov']);
    const sup = mgr === 'petrov' ? (i < 11 ? 'ООО «СтройПоставка»' : 'ОАО «БелМеталл»') : pick(['ОАО «БелМеталл»', 'ООО «ОфисПро»']);
    const price = +(basePrice[it] * (sup === 'ООО «СтройПоставка»' ? 1.32 + rnd() * 0.1 : 0.95 + rnd() * 0.1)).toFixed(2);
    deals.push({ id: 'DL' + (i + 1), date: ts(ri(0, 29), 11, 0).slice(0, 10), manager: mgr, supplier: sup, item: it, price, amount: Math.round(price * ri(500, 3000)) });
  }
  add({ ts: ts(9, 19, 40), user: 'petrov', channel: 'email', from: mail('petrov'), to: ['sales@stroypostavka.by'],
    subject: 'по поставке', text: 'Ира, счёт выставляй по старой цене +30%, разницу поделим как обычно. Мой процент от сделки — в конверте, без договора.' });
  add({ ts: ts(14, 18, 10), user: 'petrov', channel: 'messenger', from: mail('petrov'), to: ['s.petrov77@tut.by'], text: 'с личного телефона позвоню, не пиши сюда' });

  // ---------- S5: Новикова — стратегия в облако ----------
  add({ ts: ts(20, 16, 30), user: 'novikova', channel: 'cloud', action: 'upload', url: 'https://disk.yandex.ru/client/disk', bytes: 14e6,
    attachments: [{ name: 'Стратегия развития 2027.pptx', size: 14e6, text: STRATEGY_DOC }] });
  add({ ts: ts(20, 16, 45), user: 'novikova', channel: 'print', subject: 'Стратегия развития 2027', pages: 24, text: STRATEGY_DOC });

  // ---------- S6: Смирнов — нелояльность ----------
  add({ ts: ts(11, 15, 2), user: 'smirnov', channel: 'messenger', from: mail('smirnov'), to: [mail('popov')], text: 'опять кинули с премией, сколько можно терпеть, уволюсь к лету' });
  add({ ts: ts(27, 21, 15), user: 'smirnov', channel: 'email', from: mail('smirnov'), to: ['a.smirnov.dev@gmail.com'],
    subject: 'backup', text: 'архив', attachments: [{ name: 'configs_backup.7z', size: 52e6, encrypted: true }], bytes: 52e6 });

  // ---------- S7 (v0.5): Иванов — нарастающая печать карточек клиентов в последние две недели (тренд UEBA) ----------
  // Без ГПСЧ и в конце генератора — не сдвигает последовательность остальных демо-данных.
  let k = 0;
  for (let day = 16; day < DAYS; day++) {
    if (isWeekend(day)) continue;
    k++;
    add({ ts: ts(day, 18, 10), user: 'ivanov', channel: 'print', subject: 'Карточки клиентов', pages: 3 + 3 * k });
  }

  // ---------- S8 (v0.5): Зайцев — дробление закупки транспортных услуг под порог тендера (40 000) ----------
  [[7, 38900], [8, 39500], [9, 37800], [10, 39950]].forEach(([day, amount], i) => {
    deals.push({ id: 'DL-TR' + (i + 1), doc: 'ТР-' + (301 + i), date: ts(day, 11, 0).slice(0, 10), manager: 'zaycev', supplier: 'ЧУП «ТрансЛогик»', item: 'Транспортные услуги (перевозка)', price: amount, amount });
  });

  // ---------- S9 (v0.5): Козлов ↔ Морозов — ночная переписка перед синхронным копированием на USB (NIGHT_LINK) ----------
  [[21, 22, 10, 'kozlov', 'morozov', 'ты ещё на складе?'], [21, 22, 25, 'morozov', 'kozlov', 'да, до полуночи'],
    [22, 21, 40, 'kozlov', 'morozov', 'флешку взял? в четверг так же'], [23, 22, 50, 'morozov', 'kozlov', 'на месте, начинаю'],
    [23, 23, 30, 'kozlov', 'morozov', 'готово, расходимся']].forEach(([day, h, m, a, b, text]) => {
    add({ ts: ts(day, h, m), user: a, channel: 'messenger', from: mail(a), to: [mail(b)], text });
  });

  events.sort((a, b) => a.ts.localeCompare(b.ts));

  const policy = defaultPolicy();
  policy.companyName = 'ООО «ВотчКо» (демо)';
  const fingerprints = [
    makeFingerprint('Себестоимость и маржа 2026', SECRET_DOC, 'Коммерческая тайна'),
    makeFingerprint('Стратегия развития 2027', STRATEGY_DOC, 'Коммерческая тайна'),
  ];
  const dbPrints = [makeDbPrint('CRM: клиенты', crmRows)];
  return { policy, employees, counterparties: COUNTERPARTIES, deals, events, fingerprints, dbPrints, incidentStatus: {}, watermarks: [] };
}

module.exports = { generateDemo, SECRET_DOC };
