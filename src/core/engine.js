'use strict';
/**
 * Оркестратор анализа: события → инциденты (DLP) → поведение (UEBA) →
 * граф и сговоры → интегральный риск сотрудника и группы риска.
 */
const { analyzeEvent } = require('./rules');
const { analyzeBehavior } = require('./behavior');
const { analyzeGraph } = require('./graph');
const { fnv1a, cleanEmail, domainOf, SEVERITY_WEIGHT } = require('./util');

const RISK_GROUPS = {
  leak:       { name: 'Потенциальный источник утечки', rules: ['HONEYTOKEN', 'FINGERPRINT', 'SECRET_TO_PERSONAL', 'MASS_PII', 'USB_COPY', 'CLOUD_UPLOAD', 'PRINT_SECRET', 'ENCRYPTED_ARCHIVE'] },
  job:        { name: 'Ищет работу / готовится уйти', rules: ['JOB_SITE', 'JOB_SEARCH_MAIL'] },
  competitor: { name: 'Связь с конкурентом', rules: ['COMPETITOR_CONTACT', 'COMPETITOR_WEB', 'COMPETITOR_MENTION', 'SIDE_BUSINESS_LEXICON'] },
  collusion:  { name: 'Возможный сговор', rules: ['RELAY', 'SHARED_EXT', 'UNUSUAL_LINK', 'SYNC', 'CONSPIRACY_LEXICON'] },
  corruption: { name: 'Откаты / конфликт интересов', rules: ['KICKBACK_LEXICON', 'AFFILIATION', 'DEAL_CONC', 'OVERPRICE'] },
  disloyal:   { name: 'Нелояльность', rules: ['DISLOYALTY'] },
  anomaly:    { name: 'Аномальное поведение', rules: ['ANOMALY'] },
};
const RULE_TO_GROUP = {};
for (const [g, def] of Object.entries(RISK_GROUPS)) for (const r of def.rules) RULE_TO_GROUP[r] = g;

const HALF_LIFE_DAYS = 30;

function buildContext(data) {
  const employees = new Map();
  const emailToUser = new Map();
  for (const e of data.employees || []) {
    if (!e.login) continue;
    employees.set(e.login, e);
    for (const em of e.emails || []) emailToUser.set(cleanEmail(em), e.login);
  }
  const counterpartyByDomain = new Map();
  for (const c of data.counterparties || []) {
    for (const d of c.domains || []) counterpartyByDomain.set(String(d).toLowerCase(), c);
    for (const em of c.emails || []) {
      const d = domainOf(em);
      if (d && !(data.policy.personalDomains || []).includes(d)) counterpartyByDomain.set(d, c);
    }
  }
  return { employees, emailToUser, counterpartyByDomain, fingerprints: data.fingerprints || [] };
}

/** Привязка события к сотруднику, если указан только адрес отправителя. */
function resolveUser(ev, ctx) {
  if (ev.user) return ev.user;
  const em = cleanEmail(ev.from);
  return ctx.emailToUser.get(em) || em || '';
}

function run(data) {
  const t0 = Date.now();
  const policy = data.policy;
  const ctx = buildContext(data);
  const statusMap = data.incidentStatus || {};

  const items = [];
  const incidents = [];
  let maxTs = 0;
  for (const raw of data.events || []) {
    const ev = { ...raw, user: resolveUser(raw, ctx) };
    const res = analyzeEvent(ev, policy, ctx);
    items.push({ ev, res });
    const t = new Date(ev.ts).getTime();
    if (t > maxTs) maxTs = t;
    for (const inc of res.incidents) {
      const id = 'I' + fnv1a(inc.rule + ':' + ev.id).toString(36);
      const st = statusMap[id] || {};
      incidents.push({
        id, ts: ev.ts, user: ev.user, eventId: ev.id, channel: ev.channel, ...inc,
        categories: Object.values(res.analysis.categories).map((c) => c.name),
        status: st.status || 'new', comment: st.comment || '',
      });
    }
  }

  const behavior = analyzeBehavior(items, ctx.employees, policy);
  const graph = analyzeGraph(items, ctx.employees, policy, { counterparties: data.counterparties, deals: data.deals });
  for (const f of graph.findings) {
    f.id = 'F' + fnv1a(f.type + ':' + f.users.join(',') + ':' + f.details).toString(36);
    const st = statusMap[f.id] || {};
    f.status = st.status || 'new';
    f.comment = st.comment || '';
  }

  // ---------- Интегральный риск ----------
  const ref = maxTs || Date.now();
  const decay = (ts) => {
    if (!ts) return 1;
    const age = Math.max(0, (ref - new Date(ts).getTime()) / 86400e3);
    return Math.pow(0.5, age / HALF_LIFE_DAYS);
  };
  const statusMult = (s) => (s === 'false_positive' ? 0 : s === 'confirmed' ? 1.5 : 1);

  const users = new Map();
  const ensure = (u) => {
    if (!users.has(u)) {
      const e = ctx.employees.get(u) || {};
      users.set(u, { user: u, name: e.name || u, department: e.department || '', position: e.position || '', status: e.status || 'active',
        raw: 0, groups: {}, factors: [], incidents: 0, findings: 0, anomalies: 0, maxSeverity: null });
    }
    return users.get(u);
  };
  for (const e of ctx.employees.keys()) ensure(e);

  const addFactor = (u, group, w, text, severity) => {
    const r = ensure(u);
    r.raw += w;
    r.groups[group] = (r.groups[group] || 0) + w;
    r.factors.push({ group, weight: +w.toFixed(2), text, severity });
  };

  for (const inc of incidents) {
    if (!inc.user) continue;
    const w = SEVERITY_WEIGHT[inc.severity] * decay(inc.ts) * statusMult(inc.status);
    if (!w) continue;
    ensure(inc.user).incidents++;
    addFactor(inc.user, RULE_TO_GROUP[inc.rule] || 'leak', w, inc.title, inc.severity);
  }
  for (const f of graph.findings) {
    const w = SEVERITY_WEIGHT[f.severity] * 1.2 * statusMult(f.status);
    if (!w) continue;
    for (const u of f.users) {
      if (!ctx.employees.has(u) && !users.has(u)) continue;
      ensure(u).findings++;
      addFactor(u, RULE_TO_GROUP[f.type] || 'collusion', w, f.title, f.severity);
    }
  }
  for (const a of behavior.anomalies) {
    const w = SEVERITY_WEIGHT[a.severity] * 0.8 * decay(a.day);
    ensure(a.user).anomalies++;
    addFactor(a.user, 'anomaly', w, a.title, a.severity);
  }

  const risks = [];
  for (const r of users.values()) {
    // Классический сценарий «уходит и уносит данные»
    if ((r.groups.job || r.status === 'notice') && r.groups.leak) {
      addFactor(r.user, 'leak', 8, 'Сочетание: признаки ухода + вывод данных', 'high');
    }
    if (r.status === 'notice' || r.status === 'dismissal') r.raw *= 1.3;
    r.score = Math.round(100 * (1 - Math.exp(-r.raw / 25)));
    r.level = r.score >= 75 ? 'critical' : r.score >= 50 ? 'high' : r.score >= 25 ? 'medium' : r.score > 0 ? 'low' : 'none';
    r.riskGroups = Object.entries(r.groups).filter(([, w]) => w >= 3).sort((a, b) => b[1] - a[1])
      .map(([g, w]) => ({ id: g, name: RISK_GROUPS[g].name, weight: +w.toFixed(1) }));
    r.factors.sort((a, b) => b.weight - a.weight);
    r.topFactors = aggregateFactors(r.factors).slice(0, 8);
    delete r.factors;
    risks.push(r);
  }
  risks.sort((a, b) => b.score - a.score);

  const stats = {
    events: items.length,
    incidents: incidents.length,
    bySeverity: countBy(incidents, 'severity'),
    byRule: countBy(incidents, 'rule'),
    byChannel: countBy(items.map((i) => i.ev), 'channel'),
    findings: graph.findings.length,
    anomalies: behavior.anomalies.length,
    highRiskUsers: risks.filter((r) => r.score >= 50).length,
    period: behavior.days.length ? { from: behavior.days[0], to: behavior.days[behavior.days.length - 1], days: behavior.days.length } : null,
    tookMs: Date.now() - t0,
  };

  incidents.sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
  return { incidents, findings: graph.findings, groups: graph.groups, anomalies: behavior.anomalies,
    risks, graph: { nodes: graph.nodes, edges: graph.edges }, stats, items };
}

function aggregateFactors(factors) {
  const m = new Map();
  for (const f of factors) {
    if (!m.has(f.text)) m.set(f.text, { ...f, count: 0, weight: 0 });
    const x = m.get(f.text);
    x.count++;
    x.weight = +(x.weight + f.weight).toFixed(2);
  }
  return [...m.values()].sort((a, b) => b.weight - a.weight);
}

function countBy(arr, key) {
  const o = {};
  for (const x of arr) { const k = x[key] || '—'; o[k] = (o[k] || 0) + 1; }
  return o;
}

module.exports = { run, RISK_GROUPS, buildContext };
