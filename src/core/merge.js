'use strict';
/**
 * Слияние справочников из разных источников (ручной CSV, Active Directory, 1С) без потери ручных данных.
 *
 * Сотрудники сопоставляются по: логину → табельному номеру → корпоративному e-mail → ФИО (фамилия + инициалы).
 * Правила:
 *  - непустые поля источника перезаписывают поля, которыми этот источник «владеет» (fieldsOwned);
 *  - списки (emails, phones, bankAccounts) объединяются;
 *  - ручные поля (personalEmails, relatives, ips, hosts, address) источники AD/1С не трогают, если они уже заполнены;
 *  - статус: «уволен» из любого источника побеждает; ручные «увольняется»/«испытательный срок» не сбрасываются в «работает».
 * Возвращает число реально изменённых/добавленных записей — чтобы не сбрасывать кеш анализа без нужды.
 */
const { normalize } = require('./util');

/** Индекс по ФИО: полный ключ и короткий (фамилия + первый инициал); неоднозначные → null. */
function nameIndex(list, valueOf) {
  const m = new Map();
  const put = (k, v) => { if (k) m.set(k, m.has(k) && m.get(k) !== v ? null : v); };
  for (const x of list) { const full = nameKey(x.name); put('f:' + full, valueOf(x)); put('s:' + full.split(' ').slice(0, 2).join(' '), valueOf(x)); }
  return (name) => {
    const full = nameKey(name);
    if (!full) return null;
    const a = m.get('f:' + full);
    if (a) return a;
    return m.get('s:' + full.split(' ').slice(0, 2).join(' ')) || null;
  };
}

const LIST = ['emails', 'phones', 'bankAccounts', 'personalEmails', 'relatives', 'ips', 'hosts', 'domains'];

/** «Иванов Алексей Петрович» / «Иванов А.П.» → «иванов а п» (фамилия + инициалы) */
function nameKey(name) {
  const parts = normalize(String(name || '')).replace(/[.]/g, ' ').split(/\s+/).filter(Boolean);
  if (!parts.length) return '';
  return [parts[0], ...parts.slice(1, 3).map((p) => p[0])].join(' ');
}

/** «ООО «СтройПоставка»» / ООО "Стройпоставка" / Стройпоставка, ООО → «стройпоставка» */
const ORG_STOP = new Set(['ооо', 'оао', 'зао', 'пао', 'ао', 'одо', 'чуп', 'уп', 'ип', 'чтуп', 'частное', 'унитарное', 'предприятие', 'общество', 'с',
  'ограниченной', 'ответственностью', 'открытое', 'закрытое', 'акционерное', 'индивидуальный', 'предприниматель', 'llc', 'ltd', 'inc']);
function orgKey(name) {
  // \b в JS не работает с кириллицей — делим на слова вручную
  return normalize(String(name || '')).split(/[^\p{L}\p{N}]+/u).filter((w) => w && !ORG_STOP.has(w)).join('');
}

const digits9 = (p) => String(p || '').replace(/\D/g, '').slice(-9);

function sameList(a, b) {
  return JSON.stringify(a || []) === JSON.stringify(b || []);
}

function unionList(a, b, norm = (x) => String(x).trim()) {
  const out = [...(a || [])];
  const seen = new Set(out.map(norm));
  for (const x of b || []) { const k = norm(x); if (k && !seen.has(k)) { seen.add(k); out.push(x); } }
  return out;
}

/**
 * @param {Array} existing  текущие сотрудники (изменяется на месте)
 * @param {Array} incoming  записи источника: {login?, tabNumber?, name, emails[], ...}
 * @param {{source:string, owned:string[], markMissing?:(e)=>boolean, listMode?:'union'|'replace', statusAuthoritative?:boolean}} opt
 */
function mergeEmployees(existing, incoming, opt) {
  const { source, owned } = opt;
  const byLogin = new Map(existing.map((e) => [String(e.login).toLowerCase(), e]));
  const byTab = new Map(existing.filter((e) => e.tabNumber).map((e) => [String(e.tabNumber), e]));
  const byMail = new Map();
  for (const e of existing) for (const m of e.emails || []) byMail.set(String(m).toLowerCase(), e);
  const byName = nameIndex(existing, (e) => e);

  const stats = { added: 0, updated: 0, unchanged: 0, dismissed: 0, unmatched: [] };
  const seen = new Set();
  for (const inc of incoming) {
    let cur = (inc.login && byLogin.get(String(inc.login).toLowerCase())) || (inc.tabNumber && byTab.get(String(inc.tabNumber)))
      || (inc.emails || []).map((m) => byMail.get(String(m).toLowerCase())).find(Boolean) || null;
    if (!cur && inc.name) cur = byName(inc.name);
    if (!cur) {
      if (!inc.login) { stats.unmatched.push(inc.name || inc.tabNumber || '?'); continue; }
      const e = { login: String(inc.login).toLowerCase(), status: 'active', ...inc, sources: [source] };
      e.login = String(inc.login).toLowerCase();
      if (!e.status) e.status = 'active';
      delete e._source;
      existing.push(e);
      byLogin.set(e.login, e);
      seen.add(e);
      stats.added++;
      continue;
    }
    seen.add(cur);
    const before = JSON.stringify(cur);
    for (const k of owned) {
      const v = inc[k];
      if (v === undefined || v === null || v === '' || k === 'status' || k === 'login') continue;
      if (LIST.includes(k) && opt.listMode !== 'replace') {
        const norm = k === 'phones' ? digits9 : (x) => String(x).trim().toLowerCase();
        const merged = unionList(cur[k], v, norm);
        if (!sameList(merged, cur[k])) cur[k] = merged;
      } else if (Array.isArray(v) ? !sameList(v, cur[k]) : cur[k] !== v) cur[k] = v;
    }
    if (opt.statusAuthoritative && inc.status) { // ручной справочник — статус как указан
      if (inc.status === 'dismissal' && cur.status !== 'dismissal') stats.dismissed++;
      cur.status = inc.status;
    } else if (inc.status === 'dismissal' && cur.status !== 'dismissal') { cur.status = 'dismissal'; stats.dismissed++; }
    else if (inc.status === 'active' && cur.status === 'dismissal' && (cur.statusSource === source)) cur.status = 'active'; // восстановлен в источнике
    if (inc.status === 'dismissal') cur.statusSource = source;
    if (!(cur.sources || []).includes(source)) cur.sources = [...(cur.sources || []), source];
    if (JSON.stringify(cur) !== before) stats.updated++; else stats.unchanged++;
  }
  if (opt.markMissing) {
    for (const e of existing) {
      if (seen.has(e) || !opt.markMissing(e) || e.status === 'dismissal') continue;
      e.status = 'dismissal';
      e.statusSource = source;
      e.statusNote = `Учётная запись не найдена в источнике «${source}»`;
      stats.dismissed++;
      stats.updated++;
    }
  }
  stats.changed = stats.added + stats.updated;
  return stats;
}

/** Контрагенты: сопоставление по УНП/ИНН → нормализованному названию. */
function mergeCounterparties(existing, incoming, source) {
  const byUnp = new Map(existing.filter((c) => c.unp).map((c) => [String(c.unp).replace(/\D/g, ''), c]));
  const byName = new Map(existing.map((c) => [orgKey(c.name), c]));
  const stats = { added: 0, updated: 0, unchanged: 0 };
  for (const inc of incoming) {
    const unp = String(inc.unp || '').replace(/\D/g, '');
    let cur = (unp && byUnp.get(unp)) || byName.get(orgKey(inc.name));
    if (!cur) {
      const c = { ...inc, sources: [source] };
      existing.push(c);
      if (unp) byUnp.set(unp, c);
      byName.set(orgKey(c.name), c);
      stats.added++;
      continue;
    }
    const before = JSON.stringify(cur);
    for (const [k, v] of Object.entries(inc)) {
      if (v === undefined || v === null || v === '' || k === 'name') continue;
      if (LIST.includes(k)) cur[k] = unionList(cur[k], v, k === 'phones' ? digits9 : (x) => String(x).trim().toLowerCase());
      else if (!cur[k]) cur[k] = v;
    }
    if (!(cur.sources || []).includes(source)) cur.sources = [...(cur.sources || []), source];
    if (JSON.stringify(cur) !== before) stats.updated++; else stats.unchanged++;
  }
  stats.changed = stats.added + stats.updated;
  return stats;
}

/**
 * Сделки: менеджер по ФИО → логин, поставщик → точное название известного контрагента
 * (анализ DEAL_CONC/OVERPRICE и аффилированность сопоставляют названия буквально).
 */
function resolveDeals(deals, employees, counterparties) {
  const empByName = nameIndex(employees, (e) => e.login);
  const logins = new Set(employees.map((e) => e.login));
  const cpByKey = new Map(counterparties.map((c) => [orgKey(c.name), c.name]));
  let unresolvedManagers = 0;
  for (const d of deals) {
    if (d.manager && !logins.has(d.manager)) {
      const l = empByName(d.manager);
      if (l) d.manager = l; else unresolvedManagers++;
    }
    const s = cpByKey.get(orgKey(d.supplier));
    if (s) d.supplier = s;
  }
  return { unresolvedManagers };
}

module.exports = { mergeEmployees, mergeCounterparties, resolveDeals, nameKey, orgKey, digits9 };
