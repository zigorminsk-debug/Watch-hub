'use strict';
/**
 * Импорт журналов веб-прокси / NGFW:
 *   - Squid native (access.log):  1700000000.123  456 10.0.0.5 TCP_MISS/200 1234 GET http://x/ user HIER_DIRECT/1.2.3.4 text/html
 *   - W3C Extended (IIS, Forefront TMG, Bluecoat, многие NGFW): строки #Fields: ...
 *   - Apache/NCSA combined/common (Squid logformat combined, nginx-прокси и др.)
 * Записи агрегируются: пользователь × домен × час × действие → одно событие (поле hits — число запросов),
 * чтобы миллионы строк превращались в обозримый объём. POST/PUT на облака, почту, мессенджеры,
 * конкурентов или с объёмом запроса ≥ 100 КБ считаются загрузкой (action = upload).
 */
const { fnv1a } = require('./util');

const pad = (n) => String(n).padStart(2, '0');
function localIso(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function detectWebLog(text) {
  const lines = String(text).split(/\r?\n/).slice(0, 50).filter((l) => l.trim());
  if (lines.some((l) => /^#Fields:/i.test(l))) return 'w3c';
  const data = lines.filter((l) => !l.startsWith('#'));
  if (!data.length) return null;
  const squid = /^\d{9,11}\.\d{3}\s+\d+\s+\S+\s+[A-Z_]+\/\d{3}\s+\d+\s+[A-Z]+\s+\S+/;
  const apache = /^\S+\s+\S+\s+\S+\s+\[[^\]]+\]\s+"[A-Z]+\s+\S+[^"]*"\s+\d{3}\s+(\d+|-)/;
  const ok = (re) => data.filter((l) => re.test(l)).length >= Math.ceil(data.length * 0.6);
  if (ok(squid)) return 'squid';
  if (ok(apache)) return 'apache';
  return null;
}

function normUser(u) {
  if (!u || u === '-' || u === '""') return '';
  let s = decodeURIComponent(String(u)).trim().toLowerCase();
  s = s.replace(/^.*\\/, ''); // DOMAIN\login
  return s;
}

function hostFromUrl(method, url) {
  if (method === 'CONNECT') return String(url).replace(/:\d+$/, '').toLowerCase();
  try { return new URL(url.includes('://') ? url : 'http://' + url).hostname.toLowerCase(); } catch (_) { return ''; }
}

/** Разбор строк в записи {ts(Date), user, ip, method, url, host, status, bytesIn, bytesOut} */
function* parseSquid(text) {
  for (const line of String(text).split(/\r?\n/)) {
    const p = line.trim().split(/\s+/);
    if (p.length < 7 || !/^\d+\.\d+$/.test(p[0])) continue;
    const [code, status] = (p[3] || '').split('/');
    yield { ts: new Date(parseFloat(p[0]) * 1000), ip: p[2], code, status: +status, bytesIn: +p[4] || 0, bytesOut: 0, method: p[5], url: p[6], user: normUser(p[7]) };
  }
}

const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
function* parseApache(text) {
  const re = /^(\S+)\s+\S+\s+(\S+)\s+\[(\d{2})\/(\w{3})\/(\d{4}):(\d{2}):(\d{2}):(\d{2})\s*([+-]\d{4})?\]\s+"([A-Z]+)\s+(\S+)[^"]*"\s+(\d{3})\s+(\d+|-)/;
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(re);
    if (!m) continue;
    const tz = m[9] || '+0000';
    const iso = `${m[5]}-${pad(MONTHS[m[4]] + 1)}-${m[3]}T${m[6]}:${m[7]}:${m[8]}${tz.slice(0, 3)}:${tz.slice(3)}`;
    yield { ts: new Date(iso), ip: m[1], user: normUser(m[2]), method: m[10], url: m[11], status: +m[12], bytesIn: m[13] === '-' ? 0 : +m[13], bytesOut: 0 };
  }
}

function* parseW3c(text) {
  let fields = null;
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (line.startsWith('#')) {
      const m = line.match(/^#Fields:\s*(.+)$/i);
      if (m) fields = m[1].trim().split(/\s+/).map((f) => f.toLowerCase());
      continue;
    }
    if (!fields) continue;
    const vals = line.match(/"[^"]*"|\S+/g) || [];
    const r = {};
    fields.forEach((f, i) => { r[f] = (vals[i] || '').replace(/^"|"$/g, ''); });
    const date = r.date || '', time = r.time || '';
    const ts = date && time ? new Date(`${date}T${time.slice(0, 8)}Z`) : new Date(r['x-timestamp'] || NaN); // W3C — время UTC
    const method = (r['cs-method'] || r.method || 'GET').toUpperCase();
    let url = r['cs-uri'] || '';
    const host = r['cs-host'] || r['r-host'] || r['s-host'] || r['cs-uri-host'] || '';
    if (!url) {
      const stem = r['cs-uri-stem'] || '';
      const q = r['cs-uri-query'] && r['cs-uri-query'] !== '-' ? '?' + r['cs-uri-query'] : '';
      url = /^\w+:\/\//.test(stem) ? stem + q : (host && host !== '-' ? 'http://' + host : '') + stem + q;
    }
    yield {
      ts, ip: r['c-ip'] || '', user: normUser(r['cs-username'] || r['cs-user'] || r.username),
      method, url, status: +(r['sc-status'] || 0),
      bytesIn: +(r['sc-bytes'] || 0) || 0, bytesOut: +(r['cs-bytes'] || 0) || 0,
    };
  }
}

/**
 * @param {string} text
 * @param {object} policy — для определения «рискованных» доменов при POST
 * @returns {{format:string, lines:number, events:Array}}
 */
function parseWebLog(text, policy = {}) {
  const format = detectWebLog(text);
  if (!format) throw new Error('Не распознан формат журнала прокси (поддерживаются Squid, W3C Extended, Apache combined)');
  const gen = format === 'squid' ? parseSquid(text) : format === 'w3c' ? parseW3c(text) : parseApache(text);
  const riskyDomains = [...(policy.cloudServices || []), ...(policy.personalDomains || []), ...(policy.messengerWeb || []),
    ...(policy.competitors || []).flatMap((c) => c.domains || [])].map((d) => String(d).toLowerCase().split('/')[0]);
  const isRisky = (h) => riskyDomains.some((d) => h === d || h.endsWith('.' + d));
  const agg = new Map();
  let lines = 0;
  for (const r of gen) {
    lines++;
    if (isNaN(r.ts) || !r.url) continue;
    if (r.status === 407) continue; // запрос аутентификации прокси
    const host = hostFromUrl(r.method, r.url);
    if (!host) continue;
    const upload = ['POST', 'PUT'].includes(r.method) && (isRisky(host) || r.bytesOut >= 100 * 1024);
    const action = upload ? 'upload' : 'visit';
    const who = r.user || r.ip;
    const hour = new Date(r.ts); hour.setMinutes(0, 0, 0);
    const key = `${who}|${host}|${hour.getTime()}|${action}`;
    if (!agg.has(key)) {
      agg.set(key, {
        id: 'W' + fnv1a(key).toString(36), ts: localIso(r.ts), user: r.user, ip: r.ip, channel: 'web', action,
        url: r.method === 'CONNECT' ? 'https://' + host + '/' : r.url.slice(0, 500), hits: 0, bytes: 0, source: 'proxy:' + format,
      });
    }
    const e = agg.get(key);
    e.hits++;
    e.bytes += upload ? (r.bytesOut || r.bytesIn) : r.bytesIn;
  }
  return { format, lines, events: [...agg.values()] };
}

module.exports = { parseWebLog, detectWebLog };
