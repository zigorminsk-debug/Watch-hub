'use strict';
/**
 * Поведенческая аналитика (UEBA, аналог InfoWatch Prediction):
 *  - индивидуальный базовый профиль по каждой метрике (среднее/σ по дням),
 *  - всплески относительно собственной нормы (z-score),
 *  - сравнение с коллегами по отделу (peer group),
 *  - активность в нерабочее время.
 */
const { dayKey, mean, std } = require('./util');

const METRICS = {
  events:        { name: 'Всего действий',                minAbs: 30, minSd: 5 },
  extMessages:   { name: 'Внешние сообщения',             minAbs: 8,  minSd: 2 },
  bytesOut:      { name: 'Объём вывода, МБ',              minAbs: 20, minSd: 5 },
  usbFiles:      { name: 'Файлы на USB',                  minAbs: 10, minSd: 3 },
  prints:        { name: 'Печать',                        minAbs: 10, minSd: 3 },
  cloudUploads:  { name: 'Загрузки в облака',             minAbs: 3,  minSd: 1 },
  fileReads:     { name: 'Обращения к файлам',            minAbs: 40, minSd: 8 },
  afterHours:    { name: 'Действия в нерабочее время',    minAbs: 5,  minSd: 2 },
  sensitiveOut:  { name: 'Вывод конфиденциального',       minAbs: 2,  minSd: 1 },
};

function emptyDay() {
  const o = {};
  for (const k of Object.keys(METRICS)) o[k] = 0;
  return o;
}

/**
 * @param {Array} items — [{ev, res}] результаты analyzeEvent
 * @param {Map} employees — login → employee
 */
function analyzeBehavior(items, employees, policy) {
  const th = policy.thresholds || {};
  const zTh = th.zScore || 3;
  const minDays = th.minBaselineDays || 5;
  const perUser = new Map(); // user -> Map(day -> metrics)
  const allDays = new Set();

  for (const { ev, res } of items) {
    if (!ev.user) continue;
    const day = dayKey(ev.ts);
    if (day === 'unknown') continue;
    allDays.add(day);
    if (!perUser.has(ev.user)) perUser.set(ev.user, new Map());
    const m = perUser.get(ev.user);
    if (!m.has(day)) m.set(day, emptyDay());
    const d = m.get(day);
    d.events++;
    if (!res.inbound && res.recipients.some((r) => r.kind !== 'internal')) d.extMessages++;
    if (res.outbound) d.bytesOut += (Number(ev.bytes) || 0) / 1048576;
    if (ev.channel === 'usb') d.usbFiles += Number(ev.files) || 1;
    if (ev.channel === 'print') d.prints += Number(ev.pages) || 1;
    if (res.urlClass && res.urlClass.kind === 'cloud' && ev.action === 'upload' || ev.channel === 'cloud') d.cloudUploads++;
    if (ev.channel === 'file') d.fileReads += Number(ev.files) || 1;
    if (res.afterHours) d.afterHours++;
    if (res.outbound && res.sensitive) d.sensitiveOut++;
  }

  const days = [...allDays].sort();
  const anomalies = [];
  const userTotals = new Map();

  for (const [user, m] of perUser) {
    const totals = emptyDay();
    for (const d of m.values()) for (const k in totals) totals[k] += d[k];
    userTotals.set(user, totals);
    if (days.length < minDays) continue;
    for (const metric of Object.keys(METRICS)) {
      const cfg = METRICS[metric];
      const series = days.map((day) => (m.get(day) || {})[metric] || 0);
      for (let i = 0; i < days.length; i++) {
        const x = series[i];
        if (x < cfg.minAbs) continue;
        const rest = series.filter((_, j) => j !== i); // leave-one-out
        const mu = mean(rest);
        const sd = Math.max(std(rest, mu), cfg.minSd, mu * 0.25);
        const z = (x - mu) / sd;
        if (z >= zTh) {
          anomalies.push({
            type: 'spike', user, day: days[i], metric, metricName: cfg.name,
            value: +x.toFixed(1), baseline: +mu.toFixed(1), z: +z.toFixed(1),
            severity: z >= zTh * 2 ? 'high' : 'medium',
            title: `Всплеск: ${cfg.name} — ${+x.toFixed(1)} при норме ${+mu.toFixed(1)}`,
          });
        }
      }
    }
  }

  // Сравнение с коллегами по отделу (суммарно за период)
  const byDept = new Map();
  for (const [user, totals] of userTotals) {
    const dept = (employees.get(user) || {}).department || '—';
    if (!byDept.has(dept)) byDept.set(dept, []);
    byDept.get(dept).push({ user, totals });
  }
  for (const [dept, members] of byDept) {
    if (members.length < 3) continue;
    for (const metric of ['extMessages', 'bytesOut', 'usbFiles', 'cloudUploads', 'afterHours', 'sensitiveOut', 'fileReads']) {
      const cfg = METRICS[metric];
      for (const mbr of members) {
        const x = mbr.totals[metric];
        if (x < cfg.minAbs) continue;
        const others = members.filter((o) => o !== mbr).map((o) => o.totals[metric]);
        const mu = mean(others);
        const sd = Math.max(std(others, mu), cfg.minSd, mu * 0.25);
        const z = (x - mu) / sd;
        if (z >= zTh) {
          anomalies.push({
            type: 'peer', user: mbr.user, day: null, metric, metricName: cfg.name,
            value: +x.toFixed(1), baseline: +mu.toFixed(1), z: +z.toFixed(1), severity: 'medium',
            title: `Выше коллег отдела «${dept}»: ${cfg.name} — ${+x.toFixed(1)} при среднем ${+mu.toFixed(1)}`,
          });
        }
      }
    }
  }

  return { anomalies, days, userTotals: Object.fromEntries(userTotals), perUserDaily: perUser };
}

module.exports = { analyzeBehavior, METRICS };
