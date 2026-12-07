'use strict';
/**
 * Анализ закупок (данные из 1С / CSV сделок):
 *  DEAL_CONC      — концентрация закупок менеджера на одном поставщике (критично при аффилированности);
 *  OVERPRICE      — систематическая переплата относительно медианы цены по позиции;
 *  SPLIT_PURCHASE — дробление закупки под порог тендера/конкурентной процедуры: несколько закупок
 *                   у одного поставщика в коротком окне, каждая ниже порога (и «подозрительно близко» к нему),
 *                   а в сумме — выше порога.
 * Сделка: { id, doc?, date, manager, supplier, item, price, amount }. Строки одного документа (doc) —
 * одна закупка.
 */

const { plural } = require('./util');

const DAY = 86400e3;

function toTime(date) {
  const t = new Date(String(date || '').slice(0, 10) + 'T12:00:00').getTime();
  return isNaN(t) ? NaN : t;
}
const money = (n) => Math.round(n).toLocaleString('ru-RU').replace(/\u00a0/g, ' ');
const fmtDate = (t) => { const d = new Date(t); return String(d.getDate()).padStart(2, '0') + '.' + String(d.getMonth() + 1).padStart(2, '0') + '.' + d.getFullYear(); };

/** Сделки → закупки (документы): строки с одинаковым doc и поставщиком суммируются. */
function toPurchases(deals) {
  const map = new Map();
  for (const d of deals || []) {
    if (!d || !d.supplier) continue;
    const amount = Number(d.amount) || (Number(d.price) && Number(d.qty) ? Number(d.price) * Number(d.qty) : 0);
    const key = d.doc ? d.supplier + '#' + d.doc : 'id#' + (d.id || map.size);
    if (!map.has(key)) map.set(key, { key, doc: d.doc || d.id || '', supplier: d.supplier, managers: new Set(), items: new Set(), amount: 0, t: toTime(d.date), ids: [] });
    const p = map.get(key);
    p.amount += amount;
    if (d.manager) p.managers.add(d.manager);
    if (d.item) p.items.add(d.item);
    if (d.id) p.ids.push(d.id);
  }
  return [...map.values()].filter((p) => !isNaN(p.t) && p.amount > 0);
}

/**
 * Поиск дробления. Возвращает кластеры: [{ supplier, parts: [purchase], sum, spanDays }].
 * Жадно: для каждой закупки-«начала» берём все подходящие в окне; использованные закупки повторно не берём.
 */
function findSplits(deals, opts = {}) {
  const T = Number(opts.threshold) || 40000;
  const windowDays = Number(opts.windowDays) || 10;
  const minShare = opts.minShare === undefined ? 0.5 : Number(opts.minShare);
  const minParts = opts.minParts || 2;
  const bySup = new Map();
  for (const p of toPurchases(deals)) {
    if (p.amount >= T || p.amount < T * minShare) continue;
    if (!bySup.has(p.supplier)) bySup.set(p.supplier, []);
    bySup.get(p.supplier).push(p);
  }
  const clusters = [];
  for (const [supplier, list] of bySup) {
    list.sort((a, b) => a.t - b.t || String(a.doc).localeCompare(String(b.doc)));
    const used = new Set();
    for (let i = 0; i < list.length; i++) {
      if (used.has(i)) continue;
      const idx = [i];
      for (let j = i + 1; j < list.length && list[j].t - list[i].t <= windowDays * DAY; j++) if (!used.has(j)) idx.push(j);
      const parts = idx.map((k) => list[k]);
      const sum = parts.reduce((a, p) => a + p.amount, 0);
      if (parts.length < minParts || sum < T) continue;
      idx.forEach((k) => used.add(k));
      clusters.push({ supplier, parts, sum, spanDays: Math.round((parts[parts.length - 1].t - parts[0].t) / DAY) });
    }
  }
  return clusters;
}

/**
 * @param {Array} deals
 * @param {object} policy
 * @param {Set<string>} affiliated — «логин|поставщик» из находок AFFILIATION
 */
function analyzeProcurement(deals, policy, affiliated = new Set()) {
  const th = (policy && policy.thresholds) || {};
  const findings = [];
  const byManager = new Map();
  const itemPrices = new Map();
  for (const d of deals || []) {
    if (!byManager.has(d.manager)) byManager.set(d.manager, []);
    byManager.get(d.manager).push(d);
    if (d.item && d.price) {
      if (!itemPrices.has(d.item)) itemPrices.set(d.item, []);
      itemPrices.get(d.item).push(Number(d.price));
    }
  }

  // ---------- DEAL_CONC / OVERPRICE ----------
  for (const [mgr, list] of byManager) {
    if (list.length < (th.minDeals || 5)) continue;
    const bySup = new Map();
    for (const d of list) bySup.set(d.supplier, (bySup.get(d.supplier) || 0) + (Number(d.amount) || 1));
    const total = [...bySup.values()].reduce((a, b) => a + b, 0);
    for (const [sup, sum] of bySup) {
      const share = sum / total;
      if (share >= (th.dealConcentration || 0.6)) {
        const aff = affiliated.has(mgr + '|' + sup);
        findings.push({
          type: 'DEAL_CONC', severity: aff ? 'critical' : 'medium', users: [mgr],
          title: aff ? 'Сделки сконцентрированы на аффилированном поставщике' : 'Концентрация сделок на одном поставщике',
          details: `${sup}: ${(share * 100).toFixed(0)}% объёма закупок менеджера (${plural(list.length, 'сделка', 'сделки', 'сделок')})`, evidence: [],
        });
      }
    }
    // Переплата относительно медианы рынка (по тем же позициям)
    const over = list.filter((d) => {
      const arr = (itemPrices.get(d.item) || []).slice().sort((a, b) => a - b);
      if (arr.length < 3) return false;
      const med = arr[Math.floor(arr.length / 2)];
      return Number(d.price) > med * 1.25;
    });
    if (over.length >= 2) {
      findings.push({
        type: 'OVERPRICE', severity: 'medium', users: [mgr], title: 'Систематическая переплата поставщикам',
        details: `${plural(over.length, 'сделка', 'сделки', 'сделок')} с ценой выше медианы на 25%+: ${over.slice(0, 3).map((d) => d.item + ' @ ' + d.supplier).join('; ')}`, evidence: [],
      });
    }
  }

  // ---------- SPLIT_PURCHASE ----------
  const T = Number(th.tenderThreshold) || 40000;
  const clusters = findSplits(deals, { threshold: T, windowDays: th.splitWindowDays || 10, minShare: th.splitMinShare === undefined ? 0.5 : th.splitMinShare });
  for (const c of clusters) {
    const users = [...new Set(c.parts.flatMap((p) => [...p.managers]))].filter(Boolean);
    const aff = users.some((u) => affiliated.has(u + '|' + c.supplier));
    const amounts = c.parts.map((p) => p.amount);
    const near = amounts.filter((a) => a >= T * 0.85).length;
    const sameDay = new Set(c.parts.map((p) => p.t)).size < c.parts.length;
    const severity = aff ? 'critical' : (c.parts.length >= 3 || near >= 2 || sameDay) ? 'high' : 'medium';
    const items = [...new Set(c.parts.flatMap((p) => [...p.items]))];
    findings.push({
      type: 'SPLIT_PURCHASE', severity, users: users.length ? users : ['—'], counterparty: c.supplier,
      title: aff ? 'Дробление закупки у аффилированного поставщика' : 'Дробление закупки под порог тендера',
      details: `${c.supplier}: ${plural(c.parts.length, 'закупка', 'закупки', 'закупок')} на ${money(Math.min(...amounts))}–${money(Math.max(...amounts))} за ${plural(c.spanDays + 1, 'день', 'дня', 'дней')} ` +
        `(${fmtDate(c.parts[0].t)}–${fmtDate(c.parts[c.parts.length - 1].t)}), итого ${money(c.sum)} при пороге ${money(T)}` +
        `${near ? `; ${near} из них — в пределах 15% ниже порога` : ''}${sameDay ? '; есть закупки в один день' : ''}` +
        `${items.length ? '; предмет: ' + items.slice(0, 4).join(', ') : ''}; документы: ${c.parts.map((p) => p.doc).join(', ')}`,
      evidence: [],
    });
  }
  return findings;
}

module.exports = { analyzeProcurement, findSplits, toPurchases };
