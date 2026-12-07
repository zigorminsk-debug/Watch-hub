'use strict';
/**
 * Оркестратор анализа: события → инциденты (DLP) → поведение (UEBA) →
 * граф и сговоры → интегральный риск сотрудника и группы риска.
 */
const { analyzeEvent } = require('./rules');
const { analyzeBehavior } = require('./behavior');
const { analyzeGraph } = require('./graph');
const crypto = require('crypto');
const { fnv1a, cleanEmail, domainOf, SEVERITY_WEIGHT } = require('./util');

/**
 * Версия логики поканального анализа. УВЕЛИЧЬТЕ при любом изменении rules.js, content.js,
 * fingerprint.js, dbprint.js или resolveUser — иначе сохранённый в БД кеш анализа даст старые результаты.
 */
const ANALYZER_VERSION = 4;

const RISK_GROUPS = {
  leak:       { name: 'Потенциальный источник утечки', rules: ['HONEYTOKEN', 'FINGERPRINT', 'DB_LEAK', 'SECRET_TO_PERSONAL', 'MASS_PII', 'USB_COPY', 'CLOUD_UPLOAD', 'PRINT_SECRET', 'ENCRYPTED_ARCHIVE'] },
  job:        { name: 'Ищет работу / готовится уйти', rules: ['JOB_SITE', 'JOB_SEARCH_MAIL'] },
  competitor: { name: 'Связь с конкурентом', rules: ['COMPETITOR_CONTACT', 'COMPETITOR_INBOUND', 'COMPETITOR_WEB', 'COMPETITOR_MENTION', 'SIDE_BUSINESS_LEXICON'] },
  collusion:  { name: 'Возможный сговор', rules: ['RELAY', 'SHARED_EXT', 'UNUSUAL_LINK', 'SYNC', 'NIGHT_LINK', 'CONSPIRACY_LEXICON'] },
  corruption: { name: 'Откаты / конфликт интересов', rules: ['KICKBACK_LEXICON', 'AFFILIATION', 'DEAL_CONC', 'OVERPRICE', 'SPLIT_PURCHASE'] },
  disloyal:   { name: 'Нелояльность', rules: ['DISLOYALTY'] },
  anomaly:    { name: 'Аномальное поведение', rules: ['ANOMALY'] },
};
const RULE_TO_GROUP = {};
for (const [g, def] of Object.entries(RISK_GROUPS)) for (const r of def.rules) RULE_TO_GROUP[r] = g;

const HALF_LIFE_DAYS = 30;

function buildContext(data) {
  const employees = new Map();
  const emailToUser = new Map();
  const ipToUser = new Map();
  const hostToUser = new Map();
  for (const e of data.employees || []) {
    if (!e.login) continue;
    employees.set(e.login, e);
    for (const em of e.emails || []) emailToUser.set(cleanEmail(em), e.login);
    for (const ip of e.ips || []) ipToUser.set(String(ip).trim(), e.login);
    for (const h of e.hosts || []) hostToUser.set(String(h).trim().toLowerCase(), e.login);
  }
  const counterpartyByDomain = new Map();
  for (const c of data.counterparties || []) {
    for (const d of c.domains || []) counterpartyByDomain.set(String(d).toLowerCase(), c);
    for (const em of c.emails || []) {
      const d = domainOf(em);
      if (d && !(data.policy.personalDomains || []).includes(d)) counterpartyByDomain.set(d, c);
    }
  }
  return { employees, emailToUser, ipToUser, hostToUser, counterpartyByDomain, fingerprints: data.fingerprints || [], dbPrints: data.dbPrints || [] };
}

/**
 * Привязка события к сотруднику:
 *  1) явный user (в т.ч. DOMAIN\login, login@domain, e-mail сотрудника);
 *  2) IP-адрес или имя компьютера из справочника (поля ips / hosts);
 *  3) отправитель-сотрудник; 4) входящее письмо — первый получатель-сотрудник (action = receive).
 */
function resolveUser(raw, ctx) {
  const ev = { ...raw };
  let u = String(ev.user || '').trim().toLowerCase();
  if (u) {
    if (ctx.employees.has(u)) { ev.user = u; return ev; }
    const bare = u.replace(/^.*\\/, '').replace(/@.*$/, '');
    if (ctx.employees.has(bare)) { ev.user = bare; return ev; }
    if (ctx.emailToUser.has(u)) { ev.user = ctx.emailToUser.get(u); return ev; }
  }
  if (ev.ip && ctx.ipToUser.has(String(ev.ip))) { ev.user = ctx.ipToUser.get(String(ev.ip)); return ev; }
  if (ev.host && ctx.hostToUser.has(String(ev.host).toLowerCase()) && !u) { ev.user = ctx.hostToUser.get(String(ev.host).toLowerCase()); return ev; }
  if (u) { ev.user = u; return ev; }
  const from = cleanEmail(ev.from);
  if (ctx.emailToUser.has(from)) { ev.user = ctx.emailToUser.get(from); return ev; }
  if (ev.channel === 'email' || ev.channel === 'messenger') {
    for (const t of ev.to || []) {
      const tu = ctx.emailToUser.get(cleanEmail(t));
      if (tu) { ev.user = tu; ev.action = ev.action && ev.action !== 'send' ? ev.action : 'receive'; return ev; }
    }
  }
  ev.user = from || ev.ip || '';
  return ev;
}

/**
 * Подпись всего, от чего зависит результат analyzeEvent/resolveUser: политика, справочники,
 * эталоны, защищаемые базы, версия анализатора. Статусы инцидентов, сделки и сами события в неё не входят.
 */
function analysisSignature(data) {
  const h = crypto.createHash('sha1');
  h.update(String(ANALYZER_VERSION));
  h.update(JSON.stringify(data.policy || {}));
  h.update(JSON.stringify(data.employees || []));
  h.update(JSON.stringify(data.counterparties || []));
  for (const f of data.fingerprints || []) h.update(`${f.id}:${(f.hashes || []).length}:${f.createdAt || ''};`);
  for (const p of data.dbPrints || []) h.update(`${p.id}:${p.rows}:${p.createdAt || ''};`);
  return h.digest('hex').slice(0, 20);
}

/**
 * Анализ одного события (или восстановление из записи кеша hit = { u, a?, r }).
 * Возвращает { ev (с определённым сотрудником), res, entry (запись для кеша) }.
 */
function analyzeRaw(raw, ctx, policy, hit) {
  if (hit) {
    const ev = { ...raw, user: hit.u };
    if (hit.a !== undefined) ev.action = hit.a;
    return { ev, res: hit.r, entry: hit };
  }
  const ev = resolveUser(raw, ctx);
  const res = analyzeEvent(ev, policy, ctx);
  const entry = { u: ev.user, r: res };
  if (ev.action !== raw.action) entry.a = ev.action;
  return { ev, res, entry };
}

/** Инциденты события с идентификаторами и статусами аналитика (одинаково для окна анализа и архива). */
function eventIncidents(ev, res, statusMap = {}) {
  return res.incidents.map((inc) => {
    const id = 'I' + fnv1a(inc.rule + ':' + ev.id).toString(36);
    const st = statusMap[id] || {};
    return {
      id, ts: ev.ts, user: ev.user, eventId: ev.id, channel: ev.channel, ...inc,
      categories: Object.values(res.analysis.categories).map((c) => c.name),
      status: st.status || 'new', comment: st.comment || '',
    };
  });
}

/**
 * Полный анализ. options.cache — { sig, map: Map, dirty: Map } для инкрементального режима:
 * если подпись совпадает, результаты по уже проанализированным событиям берутся из map,
 * новые вычисляются и складываются в map и dirty (для сохранения в БД).
 * Поведение, граф и скоринг всегда пересчитываются целиком (они дешёвые).
 */
function run(data, options = {}) {
  const t0 = Date.now();
  const policy = data.policy;
  const ctx = buildContext(data);
  const statusMap = data.incidentStatus || {};
  let cache = options.cache || null;
  if (cache) {
    const sig = analysisSignature(data);
    if (cache.sig !== sig) { cache.sig = sig; cache.map = new Map(); cache.dirty = new Map(); }
  }
  let analyzed = 0;
  let fromCache = 0;

  const items = [];
  const incidents = [];
  let maxTs = 0;
  for (const raw of data.events || []) {
    const hit = cache && raw.id ? cache.map.get(raw.id) : null;
    const { ev, res, entry } = analyzeRaw(raw, ctx, policy, hit);
    if (hit) fromCache++;
    else {
      analyzed++;
      if (cache && raw.id) { cache.map.set(raw.id, entry); cache.dirty.set(raw.id, entry); }
    }
    items.push({ ev, res });
    const t = new Date(ev.ts).getTime();
    if (t > maxTs) maxTs = t;
    for (const inc of eventIncidents(ev, res, statusMap)) incidents.push(inc);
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
    analyzed, fromCache,
    tookMs: Date.now() - t0,
  };

  incidents.sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
  return { incidents, findings: graph.findings, groups: graph.groups, anomalies: behavior.anomalies,
    risks, graph: { nodes: graph.nodes, edges: graph.edges, communities: graph.communities, modularity: graph.modularity }, stats, items };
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

module.exports = { run, analyzeRaw, eventIncidents, RISK_GROUPS, buildContext, analysisSignature, ANALYZER_VERSION };
