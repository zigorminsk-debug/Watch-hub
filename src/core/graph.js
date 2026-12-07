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
 *  6. DEAL_CONC / OVERPRICE / SPLIT_PURCHASE — закупки (procurement.js).
 *  7. NIGHT_LINK   — временной мотив: пара сотрудников переписывается преимущественно в нерабочее время.
 * Сообщества: Louvain (community.js) по всему графу (фактические рабочие группы, раскраска графа)
 * и по «графу риска» (группы возможного сговора).
 */
const { cleanEmail, normalize, SEVERITY_WEIGHT, plural } = require('./util');
const { louvain } = require('./community');
const { analyzeProcurement } = require('./procurement');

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
      if (!edges.has(key)) edges.set(key, { source: ev.user, target: id, count: 0, sensitive: 0, conspiracy: 0, after: 0, events: [], afterEvents: [] });
      const e = edges.get(key);
      e.count++;
      if (res.sensitive) e.sensitive++;
      if (res.analysis.categories.conspiracy || res.analysis.categories.kickback) e.conspiracy++;
      if (res.afterHours) { e.after++; if (e.afterEvents.length < 20) e.afterEvents.push(ev.id); }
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
      type: 'SHARED_EXT', severity: c.kind === 'competitor' || c.sensitive ? 'high' : 'medium', users, contact: addr,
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

  // ---------- 3b. NIGHT_LINK (временной мотив): переписка пары сотрудников преимущественно в нерабочее время ----------
  const nightMin = th.nightLinkMin || 4;
  for (const e of edges.values()) {
    if (!employees.has(e.source) || !employees.has(e.target)) continue;
    if (e.after < nightMin || e.after / e.count < 0.5) continue;
    e.night = true;
    findings.push({
      type: 'NIGHT_LINK', severity: e.conspiracy || e.sensitive ? 'high' : 'medium', users: [e.source, e.target],
      title: 'Переписка пары сотрудников в нерабочее время',
      details: `${e.source} ↔ ${e.target}: ${plural(e.after, 'сообщение', 'сообщения', 'сообщений')} из ${e.count} — вечером, ночью или в выходные` +
        `${e.sensitive ? `; с конфиденциальным содержимым: ${e.sensitive}` : ''}${e.conspiracy ? `; с конспиративной лексикой: ${e.conspiracy}` : ''}`,
      evidence: e.afterEvents.slice(0, 10),
    });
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

  // ---------- 6. Закупки: DEAL_CONC, OVERPRICE, SPLIT_PURCHASE (procurement.js) ----------
  const affiliated = new Set(findings.filter((f) => f.type === 'AFFILIATION').map((f) => f.users[0] + '|' + f.counterparty));
  findings.push(...analyzeProcurement(extra.deals || [], policy, affiliated));

  // ---------- Сообщества фактического общения (Louvain по всему графу) ----------
  const commAll = louvain([...nodes.keys()], [...edges.values()].map((e) => [e.source, e.target, e.count]));
  for (const n of nodes.values()) n.community = commAll.community.get(n.id);
  const communities = commAll.communities.map((ids, i) => {
    const depts = {};
    let emp = 0;
    for (const id of ids) {
      const e = employees.get(id);
      if (!e) continue;
      emp++;
      const dp = e.department || '—';
      depts[dp] = (depts[dp] || 0) + 1;
    }
    const top = Object.entries(depts).sort((x, y) => y[1] - x[1]);
    return { id: i, size: ids.length, employees: emp, external: ids.length - emp, departments: depts,
      label: top.length ? top[0][0] + (top.length > 1 ? ' +' + (top.length - 1) : '') : 'внешние контакты' };
  });

  // ---------- Группы риска: Louvain по «графу риска» ----------
  // Вершины — сотрудники и внешние контакты; рёбра — находки о взаимодействии (вес = тяжесть)
  // и переписка с конспиративной лексикой / конфиденциальным содержимым.
  const GROUP_TYPES = ['RELAY', 'SHARED_EXT', 'UNUSUAL_LINK', 'SYNC', 'NIGHT_LINK'];
  const riskEdges = [];
  const riskNodes = new Set();
  const addRisk = (a, b, w) => { if (!a || !b || a === b) return; riskNodes.add(a); riskNodes.add(b); riskEdges.push([a, b, w]); };
  for (const f of findings) {
    if (!GROUP_TYPES.includes(f.type)) continue;
    const w = SEVERITY_WEIGHT[f.severity] || 1;
    if (f.type === 'SHARED_EXT' && f.contact) { for (const u of f.users) addRisk(u, 'ext:' + f.contact, w); continue; }
    for (let i = 0; i < f.users.length; i++) for (let j = i + 1; j < f.users.length; j++) addRisk(f.users[i], f.users[j], w);
  }
  for (const e of edges.values()) {
    if (!riskNodes.has(e.source) && !riskNodes.has(e.target)) continue;
    if (!employees.has(e.source) || !employees.has(e.target)) continue;
    const w = e.conspiracy * 2 + Math.min(e.sensitive, 5) * 0.5;
    if (w > 0) addRisk(e.source, e.target, w);
  }
  const commRisk = louvain([...riskNodes], riskEdges);
  const groups = [];
  for (const ids of commRisk.communities) {
    const members = ids.filter((x) => !x.startsWith('ext:'));
    if (members.length < 2) continue;
    const set = new Set(members);
    const related = findings.filter((f) => f.users.length >= 2 && GROUP_TYPES.includes(f.type) && f.users.filter((u) => set.has(u)).length >= 2);
    if (!related.length) continue;
    const weight = related.reduce((a, f) => a + (SEVERITY_WEIGHT[f.severity] || 1), 0);
    const departments = [...new Set(members.map((m) => (employees.get(m) || {}).department).filter(Boolean))];
    groups.push({ id: '', members, external: ids.filter((x) => x.startsWith('ext:')).map((x) => x.slice(4)), departments,
      findings: related.length, types: [...new Set(related.map((f) => f.type))], weight });
  }
  groups.sort((a, b) => b.weight - a.weight || a.members[0].localeCompare(b.members[0]));
  groups.forEach((g, i) => { g.id = 'G' + (i + 1); });

  return {
    nodes: [...nodes.values()],
    edges: [...edges.values()].map((e) => ({ ...e, events: undefined, afterEvents: undefined, eventIds: e.events })),
    findings,
    groups,
    communities,
    modularity: commAll.modularity,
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
