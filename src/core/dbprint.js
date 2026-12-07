'use strict';
/**
 * Отпечатки выгрузок из баз данных (аналог «выгрузок из БД» InfoWatch).
 * Загружается CSV защищаемой базы (клиенты CRM, контрагенты, сотрудники). Каждая ячейка
 * нормализуется и хешируется с солью — сам текст базы НЕ хранится. В событии ищутся
 * e-mail, телефоны, длинные числа (УНП, счета, карты) и словосочетания (ФИО, названия);
 * если найдено ≥ N разных строк базы — это фрагмент выгрузки.
 */
const { normalize, fnv1a } = require('./util');

const EMAIL_RE = /[\w.+\-]+@[\w\-]+(?:\.[\w\-]+)+/g;
const PHONE_RE = /(?:\+?\d[\d\s\-()]{7,}\d)/g;
const NUM_RE = /\b[A-Z]{0,2}\d[\dA-Z]{8,30}\b/gi;

function h2(salt, s) {
  return fnv1a(salt + '|' + s).toString(36) + fnv1a(s + '|' + salt + '#').toString(36);
}

/** Ключи одного значения ячейки: [{k, strong}] */
function cellKeys(value) {
  const v = String(value || '').trim();
  if (!v) return [];
  const keys = [];
  const emails = v.match(EMAIL_RE);
  if (emails) for (const e of emails) keys.push({ k: 'e:' + e.toLowerCase(), strong: true });
  const digits = v.replace(/\D/g, '');
  if (!emails && /^[+\d\s\-()]+$/.test(v) && digits.length >= 7 && digits.length <= 15) keys.push({ k: 'p:' + digits.slice(-9), strong: true });
  else if (!emails && /^[A-Z]{0,2}\d[\dA-Z\s]{8,34}$/i.test(v) && digits.length >= 9) keys.push({ k: 'n:' + v.replace(/\s/g, '').toUpperCase(), strong: true });
  if (!emails && !/^[+\d\s\-()]+$/.test(v)) {
    const words = normalize(v).split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1);
    if (words.length >= 2 && words.length <= 6) keys.push({ k: 'w:' + words.join(' '), strong: false });
  }
  return keys;
}

/**
 * @param {string} name
 * @param {Array<object>} rows — строки CSV (объекты)
 */
function makeDbPrint(name, rows) {
  const salt = Math.random().toString(36).slice(2, 10);
  const entries = [];
  const columns = Object.keys(rows[0] || {});
  rows.forEach((row, ri) => {
    for (const col of columns) {
      for (const { k, strong } of cellKeys(row[col])) entries.push([h2(salt, k), ri, strong ? 1 : 0]);
    }
  });
  return { id: 'db-' + fnv1a(name + salt).toString(36), name, createdAt: new Date().toISOString(), rows: rows.length, columns, salt, entries };
}

function textKeys(text) {
  const s = String(text || '');
  const keys = new Set();
  for (const e of s.match(EMAIL_RE) || []) keys.add('e:' + e.toLowerCase());
  for (const p of s.match(PHONE_RE) || []) { const d = p.replace(/\D/g, ''); if (d.length >= 7 && d.length <= 15) keys.add('p:' + d.slice(-9)); }
  for (const n of s.match(NUM_RE) || []) if (n.replace(/\D/g, '').length >= 9) keys.add('n:' + n.toUpperCase());
  const words = normalize(s.replace(EMAIL_RE, ' ')).split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1);
  for (let n = 2; n <= 6; n++) for (let i = 0; i + n <= words.length; i++) keys.add('w:' + words.slice(i, i + n).join(' '));
  return keys;
}

/**
 * @returns {Array<{id,name,rowsMatched,strongRows,total}>}
 */
function matchDbPrints(text, prints, minRows = 3) {
  if (!text || !prints || !prints.length) return [];
  const keys = textKeys(text);
  if (!keys.size) return [];
  const out = [];
  for (const p of prints) {
    if (!p._map) {
      const m = new Map();
      for (const [h, r, s] of p.entries) { if (!m.has(h)) m.set(h, []); m.get(h).push([r, s]); }
      Object.defineProperty(p, '_map', { value: m, enumerable: false });
    }
    const rowHits = new Map(); // row -> {fields, strong}
    for (const k of keys) {
      const hits = p._map.get(h2(p.salt, k));
      if (!hits) continue;
      for (const [r, s] of hits) {
        const x = rowHits.get(r) || { fields: 0, strong: 0 };
        x.fields++; x.strong += s;
        rowHits.set(r, x);
      }
    }
    // Строка засчитывается, если совпало сильное поле (e-mail/телефон/номер) или ≥2 текстовых поля
    const matched = [...rowHits.values()].filter((x) => x.strong > 0 || x.fields >= 2);
    if (matched.length >= minRows) out.push({ id: p.id, name: p.name, rowsMatched: matched.length, strongRows: matched.filter((x) => x.strong).length, total: p.rows });
  }
  return out;
}

module.exports = { makeDbPrint, matchDbPrints, cellKeys };
