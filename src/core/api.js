'use strict';
/**
 * Единый API ядра. Один и тот же набор методов используется:
 *  - в Electron через IPC (src/main/main.js → preload → window.watchhub),
 *  - в браузерном режиме разработки через HTTP (dev/server.js → POST /api/<method>).
 * Все методы принимают один аргумент-объект и возвращают JSON-сериализуемый результат.
 */
const { Store } = require('./store');
const engine = require('./engine');
const { importFiles } = require('./importers');
const { generateDemo } = require('./demo');
const { makeFingerprint, matchFingerprints } = require('./fingerprint');
const { analyzeText } = require('./content');
const { extractText } = require('./extract');
const watermark = require('./watermark');
const { buildReport } = require('./report');
const { defaultPolicy } = require('./defaults');
const { dayKey } = require('./util');

const STATUSES = ['new', 'in_review', 'confirmed', 'false_positive'];

function createApi(dataDir) {
  const store = new Store(dataDir);
  let cache = null;
  const invalidate = () => { cache = null; };
  const result = () => {
    if (!cache) cache = engine.run(store.data);
    return cache;
  };
  const d = () => store.data;

  const api = {
    getState() {
      const x = d();
      return {
        companyName: x.policy.companyName,
        counts: { events: x.events.length, employees: x.employees.length, counterparties: x.counterparties.length, deals: x.deals.length, fingerprints: x.fingerprints.length, watermarks: x.watermarks.length },
        dataFile: store.file,
        updatedAt: (x.meta || {}).updatedAt,
      };
    },

    loadDemo() {
      store.replace(generateDemo());
      invalidate();
      return api.getState();
    },

    clearData() {
      store.clear();
      invalidate();
      return api.getState();
    },

    getDashboard() {
      const r = result();
      const byDay = {};
      for (const i of r.incidents) { const k = dayKey(i.ts); byDay[k] = byDay[k] || { low: 0, medium: 0, high: 0, critical: 0 }; byDay[k][i.severity]++; }
      return {
        stats: r.stats,
        topRisks: r.risks.filter((x) => x.score > 0).slice(0, 10),
        recentCritical: r.incidents.filter((i) => ['critical', 'high'].includes(i.severity) && i.status !== 'false_positive').slice(0, 10),
        findings: r.findings.slice(0, 10),
        groups: r.groups,
        incidentsByDay: Object.entries(byDay).sort(([a], [b]) => a.localeCompare(b)).map(([day, v]) => ({ day, ...v })),
        riskDistribution: ['critical', 'high', 'medium', 'low', 'none'].map((lvl) => ({ level: lvl, count: r.risks.filter((x) => x.level === lvl).length })),
      };
    },

    listIncidents({ severity, status, user, rule, q, limit = 200, offset = 0 } = {}) {
      const SEV = { critical: 0, high: 1, medium: 2, low: 3 };
      let list = result().incidents.slice().sort((a, b) => (SEV[a.severity] - SEV[b.severity]) || String(b.ts).localeCompare(String(a.ts)));
      if (severity) list = list.filter((i) => i.severity === severity);
      if (status) list = list.filter((i) => i.status === status);
      if (user) list = list.filter((i) => i.user === user);
      if (rule) list = list.filter((i) => i.rule === rule);
      if (q) { const qq = String(q).toLowerCase(); list = list.filter((i) => (i.title + ' ' + i.details + ' ' + i.user).toLowerCase().includes(qq)); }
      return { total: list.length, items: list.slice(offset, offset + limit), rules: Object.keys(result().stats.byRule) };
    },

    getIncident({ id }) {
      const r = result();
      const inc = r.incidents.find((i) => i.id === id);
      if (!inc) throw new Error('Инцидент не найден');
      const it = r.items.find((x) => x.ev.id === inc.eventId);
      return { incident: inc, event: it ? it.ev : null, analysis: it ? { ...it.res, incidents: undefined } : null, related: r.incidents.filter((i) => i.eventId === inc.eventId && i.id !== id) };
    },

    setStatus({ id, status, comment }) {
      if (!STATUSES.includes(status)) throw new Error('Недопустимый статус');
      d().incidentStatus[id] = { status, comment: comment || '', updatedAt: new Date().toISOString() };
      store.save();
      invalidate();
      return { ok: true };
    },

    listFindings() {
      const r = result();
      return { findings: r.findings, groups: r.groups, anomalies: r.anomalies };
    },

    listRisks() {
      return result().risks;
    },

    getEmployee({ login }) {
      const r = result();
      const emp = d().employees.find((e) => e.login === login) || { login, name: login };
      const risk = r.risks.find((x) => x.user === login);
      const items = r.items.filter((x) => x.ev.user === login);
      const daily = {};
      for (const { ev, res } of items) {
        const k = dayKey(ev.ts);
        daily[k] = daily[k] || { day: k, total: 0, external: 0, afterHours: 0, risky: 0 };
        daily[k].total++;
        if (res.recipients.some((x) => x.kind !== 'internal')) daily[k].external++;
        if (res.afterHours) daily[k].afterHours++;
        if (res.incidents.length) daily[k].risky++;
      }
      const contacts = {};
      for (const { res } of items) for (const rc of res.recipients) {
        const key = rc.user || rc.addr;
        contacts[key] = contacts[key] || { id: key, kind: rc.kind, count: 0 };
        contacts[key].count++;
      }
      return {
        employee: emp,
        risk,
        incidents: r.incidents.filter((i) => i.user === login),
        findings: r.findings.filter((f) => f.users.includes(login)),
        anomalies: r.anomalies.filter((a) => a.user === login),
        daily: Object.values(daily).sort((a, b) => a.day.localeCompare(b.day)),
        contacts: Object.values(contacts).sort((a, b) => b.count - a.count).slice(0, 15),
        channels: items.reduce((o, { ev }) => { o[ev.channel] = (o[ev.channel] || 0) + 1; return o; }, {}),
      };
    },

    setEmployeeStatus({ login, status }) {
      const e = d().employees.find((x) => x.login === login);
      if (!e) throw new Error('Сотрудник не найден');
      e.status = status;
      store.save();
      invalidate();
      return { ok: true };
    },

    getGraph({ onlySuspicious = false, minCount = 1 } = {}) {
      const r = result();
      const risky = new Map(r.risks.map((x) => [x.user, x.score]));
      const findingUsers = new Set(r.findings.flatMap((f) => f.users));
      let edges = r.graph.edges.filter((e) => e.count >= minCount);
      if (onlySuspicious) {
        edges = edges.filter((e) => e.relay || e.suspicious || e.sensitive || e.conspiracy ||
          (findingUsers.has(e.source) && findingUsers.has(e.target)) ||
          ['competitor', 'personal'].includes((r.graph.nodes.find((n) => n.id === e.target) || {}).kind) && (risky.get(e.source) || 0) >= 25);
      }
      const ids = new Set(edges.flatMap((e) => [e.source, e.target]));
      const nodes = r.graph.nodes.filter((n) => ids.has(n.id)).map((n) => ({ ...n, risk: risky.get(n.id) || 0 }));
      return { nodes, edges, groups: r.groups };
    },

    getPolicy() { return d().policy; },

    savePolicy({ policy }) {
      if (!policy || typeof policy !== 'object') throw new Error('Пустая политика');
      d().policy = { ...defaultPolicy(), ...policy };
      store.save();
      invalidate();
      return { ok: true };
    },

    resetPolicy() {
      d().policy = defaultPolicy();
      store.save();
      invalidate();
      return d().policy;
    },

    testText({ text }) {
      return { analysis: analyzeText(text, d().policy), fingerprints: matchFingerprints(text, d().fingerprints, 0.05) };
    },

    importFiles({ files }) {
      const res = importFiles(files || []);
      const x = d();
      const ids = new Set(x.events.map((e) => e.id));
      let added = 0;
      for (const ev of res.events) if (!ids.has(ev.id)) { x.events.push(ev); ids.add(ev.id); added++; }
      const upsert = (arr, items, key) => {
        for (const it of items) {
          const i = arr.findIndex((a) => a[key] === it[key]);
          if (i >= 0) arr[i] = { ...arr[i], ...it }; else arr.push(it);
        }
      };
      upsert(x.employees, res.employees, 'login');
      upsert(x.counterparties, res.counterparties, 'name');
      upsert(x.deals, res.deals.map((dl, i) => ({ id: dl.id || 'DL-' + Date.now() + '-' + i, ...dl })), 'id');
      x.events.sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
      store.save();
      invalidate();
      return { added, duplicates: res.events.length - added, employees: res.employees.length, counterparties: res.counterparties.length, deals: res.deals.length, errors: res.errors };
    },

    listEmployees() {
      const risks = new Map(result().risks.map((r) => [r.user, r]));
      return d().employees.map((e) => ({ ...e, score: (risks.get(e.login) || {}).score || 0, level: (risks.get(e.login) || {}).level || 'none' }));
    },

    listCounterparties() { return { counterparties: d().counterparties, deals: d().deals }; },

    listFingerprints() { return d().fingerprints.map((f) => ({ id: f.id, name: f.name, category: f.category, createdAt: f.createdAt, words: f.words, shingles: f.hashes.length })); },

    addFingerprint({ name, base64, text, category }) {
      let body = text;
      if (base64) {
        const ex = extractText(name, Buffer.from(base64, 'base64'));
        if (!ex.supported) throw new Error('Формат не поддерживается: используйте txt, docx, xlsx, pptx, odt, html');
        if (ex.encrypted) throw new Error('Документ зашифрован');
        body = ex.text;
      }
      if (!body || body.trim().length < 20) throw new Error('В документе слишком мало текста');
      const fp = makeFingerprint(String(name).replace(/\.[^.]+$/, ''), body, category);
      d().fingerprints.push(fp);
      store.save();
      invalidate();
      return { id: fp.id, name: fp.name, words: fp.words, shingles: fp.hashes.length };
    },

    deleteFingerprint({ id }) {
      d().fingerprints = d().fingerprints.filter((f) => f.id !== id);
      store.save();
      invalidate();
      return { ok: true };
    },

    extractText({ name, base64 }) {
      return extractText(name, Buffer.from(base64, 'base64'));
    },

    watermarkCreate({ docName, text, recipients, methods }) {
      if (!text || !recipients || !recipients.length) throw new Error('Нужен текст и хотя бы один получатель');
      const used = new Set(d().watermarks.map((w) => w.code));
      const copies = [];
      for (const rcp of recipients) {
        let code;
        do { code = 1 + Math.floor(Math.random() * 65534); } while (used.has(code));
        used.add(code);
        const m = methods && methods.length ? methods : ['zerowidth', 'homoglyph'];
        const rec = { id: 'W' + code, code, recipient: rcp, docName: docName || 'Документ', methods: m, createdAt: new Date().toISOString(), capacity: watermark.capacity(text) };
        d().watermarks.push(rec);
        copies.push({ ...rec, text: watermark.embed(text, code, m) });
      }
      store.save();
      return { copies, warning: watermark.capacity(text) < 64 ? 'Текст короткий: метод homoglyph может не сработать на фрагментах (нужно ≥64 кодируемых букв)' : null };
    },

    watermarkDecode({ text }) {
      const dec = watermark.decode(text);
      const reg = new Map(d().watermarks.map((w) => [w.code, w]));
      const resolve = (arr) => arr.map((x) => ({ ...x, record: reg.get(x.code) || null }));
      return { zeroWidth: resolve(dec.zeroWidth), homoglyph: resolve(dec.homoglyph) };
    },

    listWatermarks() { return d().watermarks.slice().reverse(); },

    exportReport() {
      return { html: buildReport(result(), d()), filename: 'watchhub-report-' + new Date().toISOString().slice(0, 10) + '.html' };
    },

    exportData() {
      return { json: JSON.stringify(d(), null, 1), filename: 'watchhub-backup-' + new Date().toISOString().slice(0, 10) + '.json' };
    },
  };

  return api;
}

module.exports = { createApi };
