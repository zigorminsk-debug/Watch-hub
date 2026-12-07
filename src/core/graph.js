'use strict';
/**
 * Граф коммуникаций и выявление сговоров (аналог InfoWatch Vision + Prediction).
 * Паттерны:
 *  1. RELAY        — «пересылка-ретранслятор»: A передаёт конфиденциальное B внутри,
 *                    B в течение N часов выводит то же самое наружу.
 *  2. SHARED_EXT   — несколько сотрудников общаются с одним и тем же внешним
 *                    личным адресом / сотрудником конкурента.
 *  3. UNUSUAL_LINK — нетипичная связка сотрудников разных отделов с конфиденциальным
 *                    содержимым или конспиративной лексикой.
 *  4. SYNC         — синхронные рискованные действия (USB, облака, вывод) разных
 *                    сотрудников в узком окне времени.
 *  5. AFFILIATION  — совпадение данных сотрудника с данными контрагента (конфликт интересов).
 *  6. DEAL_CONC    — концентрация сделок менеджера на одном поставщике / переплата.
 */
const { cleanEmail, normalize } = require('./util');

function subjectKey(s) {
  return normalize(s).replace(/^((re|fw|fwd|отв|пер)\s*:\s*)+/g, '').trim();
}

function signature(ev, res) {
  const sig = new Set();
  for (const a of ev.attachments || []) if (a.name) sig.add('att:' + normalize(a.name));
  for (const f of res.fingerprints || []) sig.add('fp:' + f.id);
  const sk = subjectKey(ev.subject);
  if (sk && sk.length > 6) sig.add('subj:' + sk);
  if (ev.path) sig.add('att:' + normalize(String(ev.path).split(/[\\/]/).pop()));
  return sig;
}

const digits = (s) => String(s || '').replace(/\D/g, '').slice(-9);
const surname = (fio) => normalize(fio).split(' ')[0] || '';

function analyzeGraph(items, employees, policy, extra = {}) {
  const th = policy.thresholds || {};
  const nodes = new Map();
  const edges = new Map();
  const findings = [];
  const addNode = (id, data) => { if (!nodes.has(id)) nodes.set(id, { id, ...data, weight: 0 }); nodes.get(id).weight++; };

  // ---------- Построение графа ----------
  for (const { ev, res } of items) {
    const peers = res.inbound ? (res.sender ? [res.sender] : []) : res.recipients;
    if (!ev.user || !peers.length) continue;
    const emp = employees.get(ev.user) || {};
    addNode(ev.user, { label: emp.name || ev.user, kind: 'employee', department: emp.department || '' });
    for (const r of peers) {
      const id = r.kind === 'internal' && r.user ? r.user : r.addr;
      if (!id || id === ev.user) continue;
      const remp = employees.get(id) || {};
      addNode(id, { label: remp.name || id, kind: r.kind === 'internal' ? 'employee' : r.kind, department: remp.department || '', competitor: r.competitor });
      const key = [ev.user, id].sort().join('|');
      if (!edges.has(key)) edges.set(key, { source: ev.user, target: id, count: 0, sensitive: 0, conspiracy: 0, events: [] });
      const e = edges.get(key);
      e.count++;
      if (res.sensitive) e.sensitive++;
      if (res.analysis.categories.conspiracy || res.analysis.categories.kickback) e.conspiracy++;
      if (e.events.length < 50) e.events.push(ev.id);
    }
  }

  // ---------- 1. RELAY ----------
  const windowMs = (th.relayWindowHours || 72) * 3600e3;
  const byUser = new Map();
  for (const it of items) {
    if (!it.ev.user) continue;
    if (!byUser.has(it.ev.user)) byUser.set(it.ev.user, []);
    byUser.get(it.ev.user).push(it);
  }
  const relaySeen = new Set();
  for (const { ev, res } of items) {
    if (!res.sensitive) continue;
    const internalTo = res.recipients.filter((r) => r.kind === 'internal' && r.user && r.user !== ev.user);
    if (!internalTo.length) continue;
    const sig = signature(ev, res);
    if (!sig.size) continue;
    const t0 = new Date(ev.ts).getTime();
    for (const r of internalTo) {
      for (const it2 of byUser.get(r.user) || []) {
        if (!it2.res.outbound) continue;
        const t1 = new Date(it2.ev.ts).getTime();
        if (!(t1 > t0 && t1 - t0 <= windowMs)) continue;
        const sig2 = signature(it2.ev, it2.res);
        const common = [...sig].filter((s) => sig2.has(s));
        if (!common.length) continue;
        const key = ev.user + '>' + r.user + ':' + it2.ev.id;
        if (relaySeen.has(key)) continue;
        relaySeen.add(key);
        const ext = it2.res.recipients.filter((x) => x.kind !== 'internal').map((x) => x.addr);
        const toBad = it2.res.recipients.some((x) => x.kind === 'competitor' || x.kind === 'personal');
        findings.push({
          type: 'RELAY', severity: toBad ? 'critical' : 'high', users: [ev.user, r.user],
          title: 'Цепочка «передал коллеге → коллега вывел наружу»',
          details: `${ev.user} → ${r.user} (${fmtTs(ev.ts)}), затем ${r.user} → ${ext.join(', ') || it2.ev.channel} (${fmtTs(it2.ev.ts)}). Общее: ${common.map(prettySig).join(', ')}`,
          evidence: [ev.id, it2.ev.id],
        });
        const key2 = [ev.user, r.user].sort().join('|');
        if (edges.has(key2)) edges.get(key2).relay = true;
      }
    }
  }

  // ---------- 2. SHARED_EXT ----------
  const extContacts = new Map();
  for (const { ev, res } of items) {
    if (!ev.user) continue;
    for (const r of res.inbound ? (res.sender ? [res.sender] : []) : res.recipients) {
      if (!['personal', 'competitor'].includes(r.kind)) continue;
      if (!extContacts.has(r.addr)) extContacts.set(r.addr, { kind: r.kind, competitor: r.competitor, users: new Map(), sensitive: 0 });
      const c = extContacts.get(r.addr);
      c.users.set(ev.user, (c.users.get(ev.user) || 0) + 1);
      if (res.sensitive) c.sensitive++;
    }
  }
  // личные адреса самих сотрудников не считаем «общим контактом»
  const ownPersonal = new Map();
  for (const [login, e] of employees) for (const pe of e.personalEmails || []) ownPersonal.set(cleanEmail(pe), login);
  for (const [addr, c] of extContacts) {
    if (c.users.size < 2) continue;
    const owner = ownPersonal.get(addr);
    const users = [...c.users.keys()];
    findings.push({
      type: 'SHARED_EXT', severity: c.kind === 'competitor' || c.sensitive ? 'high' : 'medium', users,
      title: c.kind === 'competitor' ? 'Группа сотрудников контактирует с одним сотрудником конкурента' : 'Группа сотрудников использует общий внешний личный адрес',
      details: `Адрес: ${addr}${owner ? ' (личная почта ' + owner + ')' : ''}${c.competitor ? ' — ' + c.competitor : ''}; участники: ${users.map((u) => u + ' ×' + c.users.get(u)).join(', ')}; с конфиденциальным содержимым: ${c.sensitive}`,
      evidence: [],
    });
  }

  // ---------- 3. UNUSUAL_LINK ----------
  const deptPair = new Map();
  for (const e of edges.values()) {
    const a = employees.get(e.source), b = employees.get(e.target);
    if (!a || !b || !a.department || !b.department || a.department === b.department) continue;
    const k = [a.department, b.department].sort().join('|');
    deptPair.set(k, (deptPair.get(k) || 0) + e.count);
  }
  for (const e of edges.values()) {
    const a = employees.get(e.source), b = employees.get(e.target);
    if (!a || !b || a.department === b.department) continue;
    const k = [a.department, b.department].sort().join('|');
    const share = e.count / (deptPair.get(k) || 1);
    if (e.conspiracy > 0 || (e.sensitive >= 2 && share >= 0.7)) {
      e.suspicious = true;
      findings.push({
        type: 'UNUSUAL_LINK', severity: e.conspiracy ? 'high' : 'medium', users: [e.source, e.target],
        title: 'Нетипичная связка сотрудников разных отделов',
        details: `${a.department} ↔ ${b.department}: ${e.count} сообщений (${(share * 100).toFixed(0)}% всех контактов между отделами), конфиденциальных: ${e.sensitive}, с конспиративной/коррупционной лексикой: ${e.conspiracy}`,
        evidence: e.events.slice(0, 10),
      });
    }
  }

  // ---------- 4. SYNC ----------
  const syncMs = (th.syncWindowMinutes || 30) * 60e3;
  const risky = items.filter(({ ev, res }) => ev.user && (ev.channel === 'usb' || ev.channel === 'cloud' ||
      (res.urlClass && res.urlClass.kind === 'cloud' && ev.action === 'upload') || (res.outbound && res.sensitive) ||
      (ev.channel === 'file' && res.afterHours)))
    .map((it) => ({ ...it, t: new Date(it.ev.ts).getTime() }))
    .sort((a, b) => a.t - b.t);
  const pairs = new Map();
  for (let i = 0; i < risky.length; i++) {
    for (let j = i + 1; j < risky.length && risky[j].t - risky[i].t <= syncMs; j++) {
      if (risky[i].ev.user === risky[j].ev.user) continue;
      const k = [risky[i].ev.user, risky[j].ev.user].sort().join('|');
      if (!pairs.has(k)) pairs.set(k, { n: 0, after: 0, ev: [] });
      const p = pairs.get(k);
      p.n++;
      if (risky[i].res.afterHours && risky[j].res.afterHours) p.after++;
      p.ev.push(risky[i].ev.id, risky[j].ev.id);
    }
  }
  for (const [k, p] of pairs) {
    if (p.n >= 3 || p.after >= 1) {
      findings.push({
        type: 'SYNC', severity: p.after ? 'high' : 'medium', users: k.split('|'),
        title: 'Синхронные рискованные действия',
        details: `Совпадений в окне ${th.syncWindowMinutes || 30} мин: ${p.n}, из них в нерабочее время: ${p.after}`,
        evidence: [...new Set(p.ev)].slice(0, 10),
      });
    }
  }

  // ---------- 5. AFFILIATION ----------
  const cps = extra.counterparties || [];
  for (const [login, e] of employees) {
    const ePhones = new Set((e.phones || []).map(digits).filter((x) => x.length >= 7));
    const eMails = new Set([...(e.personalEmails || []), ...(e.emails || [])].map(cleanEmail));
    const eAcc = new Set((e.bankAccounts || []).map((x) => normalize(x).replace(/\s/g, '')));
    const eAddr = normalize(e.address || '');
    const eSurn = surname(e.name);
    const relSurn = new Set((e.relatives || []).map(surname).concat(eSurn).filter((s) => s.length > 2));
    for (const cp of cps) {
      const hits = [];
      for (const ph of cp.phones || []) if (ePhones.has(digits(ph))) hits.push('телефон ' + ph);
      for (const em of cp.emails || []) if (eMails.has(cleanEmail(em))) hits.push('e-mail ' + em);
      for (const ac of cp.bankAccounts || []) if (eAcc.has(normalize(ac).replace(/\s/g, ''))) hits.push('банковский счёт');
      if (eAddr && cp.address && normalize(cp.address) === eAddr) hits.push('адрес');
      const dirSurn = surname(cp.director);
      if (dirSurn && relSurn.has(dirSurn)) hits.push('фамилия руководителя/учредителя (' + cp.director + ')');
      if (hits.length) {
        const strong = hits.some((h) => !h.startsWith('фамилия'));
        findings.push({
          type: 'AFFILIATION', severity: strong ? 'high' : 'medium', users: [login],
          title: 'Возможная аффилированность с контрагентом (конфликт интересов)',
          details: `${e.name || login} ↔ ${cp.name}: совпадает ${hits.join(', ')}`,
          evidence: [], counterparty: cp.name,
        });
      }
    }
  }

  // ---------- 6. DEAL_CONC ----------
  const deals = extra.deals || [];
  const byManager = new Map();
  const itemPrices = new Map();
  for (const d of deals) {
    if (!byManager.has(d.manager)) byManager.set(d.manager, []);
    byManager.get(d.manager).push(d);
    if (d.item && d.price) {
      if (!itemPrices.has(d.item)) itemPrices.set(d.item, []);
      itemPrices.get(d.item).push(Number(d.price));
    }
  }
  const affiliated = new Set(findings.filter((f) => f.type === 'AFFILIATION').map((f) => f.users[0] + '|' + f.counterparty));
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
          details: `${sup}: ${(share * 100).toFixed(0)}% объёма закупок менеджера (${list.length} сделок)`, evidence: [],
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
        details: `${over.length} сделок с ценой выше медианы на 25%+: ${over.slice(0, 3).map((d) => d.item + ' @ ' + d.supplier).join('; ')}`, evidence: [],
      });
    }
  }

  // ---------- Группы риска (компоненты связности подозрительных связей) ----------
  const parent = new Map();
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const union = (a, b) => { if (!parent.has(a)) parent.set(a, a); if (!parent.has(b)) parent.set(b, b); parent.set(find(a), find(b)); };
  for (const f of findings) {
    if (f.users.length < 2 || !['RELAY', 'SHARED_EXT', 'UNUSUAL_LINK', 'SYNC'].includes(f.type)) continue;
    for (let i = 1; i < f.users.length; i++) union(f.users[0], f.users[i]);
  }
  const groupsMap = new Map();
  for (const x of parent.keys()) {
    const r = find(x);
    if (!groupsMap.has(r)) groupsMap.set(r, new Set());
    groupsMap.get(r).add(x);
  }
  const groups = [...groupsMap.values()].filter((s) => s.size >= 2).map((s, i) => {
    const members = [...s];
    const related = findings.filter((f) => f.users.some((u) => s.has(u)) && f.users.length >= 2);
    return { id: 'G' + (i + 1), members, findings: related.length, types: [...new Set(related.map((f) => f.type))] };
  });

  return {
    nodes: [...nodes.values()],
    edges: [...edges.values()].map((e) => ({ ...e, events: undefined, eventIds: e.events })),
    findings,
    groups,
  };
}

function prettySig(s) {
  if (s.startsWith('att:')) return 'файл «' + s.slice(4) + '»';
  if (s.startsWith('fp:')) return 'эталонный документ';
  if (s.startsWith('subj:')) return 'тема «' + s.slice(5) + '»';
  return s;
}
function fmtTs(ts) { return String(ts).replace('T', ' ').slice(0, 16); }

module.exports = { analyzeGraph, subjectKey };
