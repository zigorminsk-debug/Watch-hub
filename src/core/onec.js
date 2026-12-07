'use strict';
/**
 * Импорт из 1С (Бухгалтерия, УТ, ЗУП, КА, ERP) без доступа к базе:
 *  1) отчёты/списки, сохранённые в Excel (.xlsx) или CSV — «Сотрудники», «Контрагенты», «Поступление товаров и услуг»,
 *     «Закупки» и т.п. Заголовок таблицы ищется автоматически (1С добавляет строки с названием отчёта и параметрами),
 *     русские названия колонок сопоставляются с полями Watch-Hub;
 *  2) файлы обмена CommerceML 2 (XML, <КоммерческаяИнформация>): контрагенты и документы с товарами.
 * Результат: { employees, counterparties, deals, kind, headerRow } — дальше слияние через merge.js.
 */
const { readZip, decodeBuffer } = require('./extract');
const { normalize } = require('./util');

// =====================================================================
// XLSX → строки
// =====================================================================
const xmlUnescape = (s) => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d)).replace(/&amp;/g, '&');

function colIndex(ref) {
  const m = /^([A-Z]+)/.exec(ref || '');
  if (!m) return -1;
  let n = 0;
  for (const ch of m[1]) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** Первый (или указанный) лист .xlsx → массив строк (массив ячеек-строк). */
function readXlsxRows(buf, sheetIndex = 0) {
  const zip = readZip(buf);
  const shared = [];
  const ss = zip.read('xl/sharedStrings.xml');
  if (ss) {
    for (const si of ss.toString('utf8').match(/<si>[\s\S]*?<\/si>/g) || []) {
      shared.push(xmlUnescape((si.match(/<t[^>]*>([\s\S]*?)<\/t>/g) || []).map((t) => t.replace(/<[^>]+>/g, '')).join('')));
    }
  }
  // Даты: номера стилей с форматом даты
  const dateStyles = new Set();
  const st = zip.read('xl/styles.xml');
  if (st) {
    const xml = st.toString('utf8');
    const custom = new Map();
    for (const m of xml.matchAll(/<numFmt [^>]*numFmtId="(\d+)"[^>]*formatCode="([^"]*)"/g)) custom.set(+m[1], m[2]);
    const xfs = (xml.match(/<cellXfs[^>]*>([\s\S]*?)<\/cellXfs>/) || [])[1] || '';
    let i = 0;
    for (const m of xfs.matchAll(/<xf [^>]*?numFmtId="(\d+)"[^>]*\/?>/g)) {
      const id = +m[1];
      const code = custom.get(id) || '';
      if ((id >= 14 && id <= 22) || (id >= 45 && id <= 47) || (/[dmy]/i.test(code.replace(/\[[^\]]*\]|"[^"]*"/g, '')) && !/0\.0/.test(code))) dateStyles.add(i);
      i++;
    }
  }
  const sheets = zip.names.filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort((a, b) => parseInt(a.match(/(\d+)\.xml/)[1]) - parseInt(b.match(/(\d+)\.xml/)[1]));
  const sheet = zip.read(sheets[sheetIndex] || sheets[0]);
  if (!sheet) throw new Error('В книге нет листов');
  const rows = [];
  for (const rm of sheet.toString('utf8').matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const row = [];
    for (const cm of rm[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cm[1];
      const inner = cm[2] || '';
      const ref = (attrs.match(/\br="([A-Z]+\d+)"/) || [])[1];
      const t = (attrs.match(/\bt="(\w+)"/) || [])[1];
      const s = +((attrs.match(/\bs="(\d+)"/) || [])[1] || -1);
      const v = (inner.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
      let val = '';
      if (t === 's') val = shared[+v] || '';
      else if (t === 'inlineStr') val = xmlUnescape((inner.match(/<t[^>]*>([\s\S]*?)<\/t>/g) || []).map((x) => x.replace(/<[^>]+>/g, '')).join(''));
      else if (t === 'b') val = v === '1' ? 'ИСТИНА' : 'ЛОЖЬ';
      else if (v !== undefined) {
        val = xmlUnescape(v);
        if (dateStyles.has(s) && /^\d+(\.\d+)?$/.test(val)) val = excelDate(+val);
      }
      const idx = ref ? colIndex(ref) : row.length;
      while (row.length < idx) row.push('');
      row[idx] = String(val).trim();
    }
    rows.push(row);
  }
  return rows;
}

/** Серийный номер даты Excel → 'YYYY-MM-DD' или 'YYYY-MM-DDTHH:MM:SS' */
function excelDate(n) {
  const ms = Math.round((n - 25569) * 86400e3);
  const iso = new Date(ms).toISOString();
  return Math.abs(n - Math.floor(n)) < 1e-9 ? iso.slice(0, 10) : iso.slice(0, 19);
}

// =====================================================================
// Колонки 1С → поля Watch-Hub
// =====================================================================
const H = (s) => normalize(s).replace(/[.:№#]/g, ' ').replace(/\s+/g, ' ').trim();
const MAP = {
  employees: {
    name: ['сотрудник', 'фио', 'ф и о', 'физическое лицо', 'работник', 'сотрудник фио', 'фамилия имя отчество'],
    login: ['логин', 'имя пользователя', 'учетная запись', 'пользователь windows', 'имя входа'],
    department: ['подразделение', 'отдел', 'подразделение организации', 'структурное подразделение'],
    position: ['должность', 'должность по штатному расписанию', 'позиция штатного расписания'],
    tabNumber: ['табельный номер', 'таб номер', 'таб', 'код'],
    hiredAt: ['дата приема', 'принят', 'дата приема на работу'],
    firedAt: ['дата увольнения', 'уволен'],
    state: ['состояние', 'статус', 'вид занятости и состояние'],
    emails: ['email', 'e-mail', 'электронная почта', 'адрес электронной почты', 'рабочий email'],
    phones: ['телефон', 'мобильный телефон', 'рабочий телефон', 'телефон мобильный', 'личный телефон'],
    address: ['адрес', 'адрес проживания', 'адрес по прописке', 'адрес места жительства', 'фактический адрес'],
    bankAccounts: ['лицевой счет', 'номер счета', 'банковский счет', 'счет', 'номер лицевого счета'],
  },
  counterparties: {
    name: ['наименование', 'контрагент', 'полное наименование', 'наименование полное', 'организация', 'поставщик'],
    unp: ['инн', 'унп', 'инн/унп', 'унп/инн', 'учетный номер плательщика'],
    kpp: ['кпп'],
    director: ['руководитель', 'директор', 'генеральный директор', 'контактное лицо руководитель'],
    phones: ['телефон', 'телефоны', 'телефон организации'],
    emails: ['email', 'e-mail', 'электронная почта', 'адрес электронной почты'],
    address: ['юридический адрес', 'адрес', 'фактический адрес', 'юр адрес', 'почтовый адрес'],
    bankAccounts: ['банковский счет', 'расчетный счет', 'основной банковский счет', 'iban', 'номер счета', 'р/с'],
    site: ['сайт', 'веб-сайт', 'адрес сайта'],
  },
  deals: {
    date: ['дата', 'дата документа', 'период', 'дата поступления'],
    number: ['номер', 'номер документа', 'документ', 'регистратор'],
    supplier: ['контрагент', 'поставщик', 'продавец'],
    item: ['номенклатура', 'товар', 'товары (работы, услуги)', 'наименование товара', 'товар/услуга', 'наименование'],
    qty: ['количество', 'кол-во', 'кол во'],
    price: ['цена', 'цена за единицу', 'цена с ндс'],
    amount: ['сумма', 'сумма документа', 'сумма с ндс', 'всего', 'сумма всего'],
    manager: ['ответственный', 'менеджер', 'автор', 'закупщик', 'ответственный менеджер'],
  },
};
// Обязательные признаки вида таблицы
const REQUIRED = {
  employees: (f) => f.has('name') && (f.has('department') || f.has('position') || f.has('tabNumber')),
  counterparties: (f) => f.has('name') && (f.has('unp') || f.has('director') || f.has('bankAccounts') || f.has('kpp')) && !f.has('price'),
  deals: (f) => f.has('supplier') && (f.has('amount') || f.has('price')) && (f.has('item') || f.has('manager') || f.has('date')),
};

function mapHeaders(cells, kind) {
  const m = MAP[kind];
  const res = [];
  const used = new Set();
  cells.forEach((c, i) => {
    const h = H(c);
    if (!h) return;
    for (const [field, names] of Object.entries(m)) {
      if (used.has(field)) continue;
      if (names.includes(h)) { res.push([i, field]); used.add(field); return; }
    }
  });
  return res;
}

/** Определить вид таблицы и строку заголовка. */
function detectTable(rows) {
  let best = null;
  for (let r = 0; r < Math.min(rows.length, 30); r++) {
    for (const kind of Object.keys(MAP)) {
      const cols = mapHeaders(rows[r], kind);
      const fields = new Set(cols.map(([, f]) => f));
      if (!REQUIRED[kind](fields)) continue;
      // для «Поступлений» предпочитаем deals, если есть цена/сумма
      const score = cols.length + (kind === 'deals' && fields.has('price') ? 2 : 0);
      if (!best || score > best.score) best = { kind, headerRow: r, cols, score };
    }
    if (best) break; // берём первую строку, похожую на заголовок
  }
  return best;
}

const num = (s) => {
  const t = String(s || '').replace(/[\s\u00a0]/g, '').replace(',', '.').replace(/[^\d.-]/g, '');
  return t === '' ? '' : String(+t);
};
const ruDate = (s) => {
  const m = String(s || '').match(/^(\d{1,2})\.(\d{1,2})\.(\d{2,4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) return String(s || '').slice(0, 10);
  const y = m[3].length === 2 ? '20' + m[3] : m[3];
  return `${y}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
};
const splitList = (s) => String(s || '').split(/[;,|\n]\s*/).map((x) => x.trim()).filter(Boolean);
const domainsOf = (emails) => [...new Set(emails.map((e) => e.split('@')[1]).filter(Boolean).map((d) => d.toLowerCase()))];

/** Табличные строки 1С → записи Watch-Hub. */
function tableToRecords(rows, sourceName = '') {
  const t = detectTable(rows);
  if (!t) return null;
  const out = { kind: t.kind, headerRow: t.headerRow + 1, employees: [], counterparties: [], deals: [], skipped: 0 };
  let n = 0;
  for (const row of rows.slice(t.headerRow + 1)) {
    const o = {};
    for (const [i, f] of t.cols) o[f] = String(row[i] == null ? '' : row[i]).trim();
    const filled = Object.values(o).filter(Boolean).length;
    // Итоговые строки отчётов 1С («Итого», пустые группировки) пропускаем
    if (filled < 2 || /^(итого|всего)/i.test(Object.values(o).find(Boolean) || '')) { out.skipped++; continue; }
    n++;
    if (t.kind === 'employees') {
      const state = normalize(o.state || '');
      const fired = !!o.firedAt || /уволен/.test(state);
      const e = {
        name: o.name, login: o.login ? o.login.replace(/^.*\\/, '').toLowerCase() : undefined, department: o.department, position: o.position,
        tabNumber: o.tabNumber, emails: splitList(o.emails).map((x) => x.toLowerCase()), phones: splitList(o.phones),
        address: o.address, bankAccounts: splitList(o.bankAccounts), hiredAt: o.hiredAt ? ruDate(o.hiredAt) : undefined,
        status: fired ? 'dismissal' : undefined,
      };
      for (const k of Object.keys(e)) if (e[k] === undefined || e[k] === '' || (Array.isArray(e[k]) && !e[k].length)) delete e[k];
      if (e.name) out.employees.push(e);
    } else if (t.kind === 'counterparties') {
      const emails = splitList(o.emails).map((x) => x.toLowerCase());
      const c = { name: o.name, unp: o.unp, kpp: o.kpp, director: o.director, phones: splitList(o.phones), emails, domains: domainsOf(emails), address: o.address, bankAccounts: splitList(o.bankAccounts) };
      if (o.site) { const d = o.site.replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, '').toLowerCase(); if (d && !c.domains.includes(d)) c.domains.push(d); }
      for (const k of Object.keys(c)) if (!c[k] || (Array.isArray(c[k]) && !c[k].length)) delete c[k];
      if (c.name) out.counterparties.push(c);
    } else {
      const d = { id: '1C-' + (o.number ? o.number.replace(/\s+/g, '') : sourceName + '-' + n) + (o.item ? '-' + n : ''), doc: o.number ? o.number.replace(/\s+/g, '') : undefined, date: ruDate(o.date), manager: o.manager, supplier: o.supplier, item: o.item, qty: num(o.qty), price: num(o.price), amount: num(o.amount) };
      if (!d.price && d.amount && d.qty && +d.qty) d.price = String(+(+d.amount / +d.qty).toFixed(2));
      for (const k of Object.keys(d)) if (d[k] === '' || d[k] === undefined) delete d[k];
      if (d.supplier) out.deals.push(d);
    }
  }
  return out;
}

// =====================================================================
// CommerceML 2 (XML)
// =====================================================================
/** Минимальный XML → дерево { name, attrs, children[], text } (без DTD/namespace-обработки, префиксы отбрасываются). */
function parseXml(xml) {
  const root = { name: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  const re = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<!DOCTYPE[^>]*>|<(\/?)([^\s>/]+)([^>]*?)(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(xml))) {
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) top.text += m[1];
    else if (m[3]) {
      const name = m[3].replace(/^[^:]+:/, '');
      if (m[2]) { if (stack.length > 1) stack.pop(); continue; }
      const attrs = {};
      for (const a of m[4].matchAll(/([^\s=]+)\s*=\s*"([^"]*)"/g)) attrs[a[1].replace(/^[^:]+:/, '')] = xmlUnescape(a[2]);
      const node = { name, attrs, children: [], text: '' };
      top.children.push(node);
      if (!m[5]) stack.push(node);
    } else if (m[6] !== undefined) top.text += xmlUnescape(m[6]);
  }
  return root;
}
const kids = (n, name) => (n ? n.children.filter((c) => c.name === name) : []);
const kid = (n, name) => kids(n, name)[0];
const txt = (n, ...path) => { let c = n; for (const p of path) c = kid(c, p); return c ? c.text.trim() : ''; };
const findAll = (n, name, out = []) => { for (const c of n.children) { if (c.name === name) out.push(c); findAll(c, name, out); } return out; };

function cmlCounterparty(c) {
  const contacts = kids(kid(c, 'Контакты'), 'Контакт').map((k) => ({ type: normalize(txt(k, 'Тип')), value: txt(k, 'Значение') }));
  const emails = contacts.filter((k) => /почт|mail/.test(k.type)).map((k) => k.value.toLowerCase());
  const phones = contacts.filter((k) => /телефон/.test(k.type)).map((k) => k.value);
  const director = kids(kid(c, 'Представители'), 'Представитель').map((p) => kid(p, 'Контрагент') || p)
    .find((p) => /руковод|директор/i.test(txt(p, 'Отношение'))) || null;
  const rec = {
    name: txt(c, 'ОфициальноеНаименование') || txt(c, 'Наименование') || txt(c, 'ПолноеНаименование'),
    unp: txt(c, 'ИНН') || txt(c, 'УНП'),
    kpp: txt(c, 'КПП'),
    director: director ? txt(director, 'Наименование') : '',
    address: txt(c, 'ЮридическийАдрес', 'Представление') || txt(c, 'Адрес', 'Представление') || txt(c, 'АдресРегистрации', 'Представление'),
    emails, phones, domains: domainsOf(emails),
    bankAccounts: findAll(c, 'РасчетныйСчет').map((r) => txt(r, 'НомерСчета')).filter(Boolean),
  };
  for (const k of Object.keys(rec)) if (!rec[k] || (Array.isArray(rec[k]) && !rec[k].length)) delete rec[k];
  return rec;
}

function parseCommerceML(xmlText) {
  const root = parseXml(xmlText);
  const ki = findAll(root, 'КоммерческаяИнформация')[0];
  if (!ki) throw new Error('Не файл CommerceML: нет элемента КоммерческаяИнформация');
  const out = { kind: 'commerceml', employees: [], counterparties: [], deals: [], skipped: 0 };
  const seen = new Set();
  const addCp = (c) => { const r = cmlCounterparty(c); if (r.name && !seen.has(r.name)) { seen.add(r.name); out.counterparties.push(r); } return r; };
  for (const list of findAll(ki, 'Контрагенты')) for (const c of kids(list, 'Контрагент')) if (!findAll(c, 'Товар').length) addCp(c);
  for (const doc of findAll(ki, 'Документ')) {
    const op = normalize(txt(doc, 'ХозОперация'));
    const parties = kids(kid(doc, 'Контрагенты'), 'Контрагент');
    // Закупка: продавец — внешний контрагент. Продажи («Отпуск товара») пропускаем.
    const seller = parties.find((p) => /продав|поставщ/i.test(txt(p, 'Роль'))) || (/заказ товара|поступ|закуп/.test(op) ? parties[0] : null);
    if (!seller || /отпуск|продаж|реализац/.test(op)) { out.skipped++; continue; }
    const sup = addCp(seller);
    const reqs = {};
    for (const z of kids(kid(doc, 'ЗначенияРеквизитов'), 'ЗначениеРеквизита')) reqs[normalize(txt(z, 'Наименование'))] = txt(z, 'Значение');
    const manager = reqs['ответственный'] || reqs['менеджер'] || reqs['автор'] || '';
    const number = txt(doc, 'Номер') || txt(doc, 'Ид');
    const items = kids(kid(doc, 'Товары'), 'Товар');
    items.forEach((t, i) => {
      const d = {
        id: `1C-${number}-${i + 1}`, doc: number, date: txt(doc, 'Дата').slice(0, 10), manager, supplier: sup.name,
        item: txt(t, 'Наименование'), qty: num(txt(t, 'Количество')), price: num(txt(t, 'ЦенаЗаЕдиницу')), amount: num(txt(t, 'Сумма')),
      };
      for (const k of Object.keys(d)) if (d[k] === '') delete d[k];
      out.deals.push(d);
    });
    if (!items.length) out.deals.push({ id: `1C-${number}`, doc: number, date: txt(doc, 'Дата').slice(0, 10), manager, supplier: sup.name, amount: num(txt(doc, 'Сумма')) });
  }
  return out;
}

/** Точка входа: файл из 1С → записи. Возвращает null, если файл не похож на выгрузку 1С. */
function parseOneC(name, buf) {
  const ext = String(name).toLowerCase().split('.').pop();
  if (ext === 'xml') return parseCommerceML(decodeBuffer(buf));
  if (ext === 'xlsx') return tableToRecords(readXlsxRows(buf), name.replace(/\.[^.]+$/, ''));
  if (ext === 'csv' || ext === 'tsv' || ext === 'txt') {
    const { parseCsvRows } = require('./importers');
    return tableToRecords(parseCsvRows(decodeBuffer(buf)), name.replace(/\.[^.]+$/, ''));
  }
  return null;
}

module.exports = { parseOneC, readXlsxRows, tableToRecords, detectTable, parseCommerceML, parseXml, excelDate };
