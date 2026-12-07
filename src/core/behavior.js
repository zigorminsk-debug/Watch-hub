'use strict';
/**
 * Поведенческая аналитика (UEBA, аналог InfoWatch Prediction):
 *  - индивидуальный базовый профиль по каждой метрике (среднее/σ по дням)
 *    с учётом сезонности: будни сравниваются с буднями, выходные — с выходными;
 *  - всплески относительно собственной нормы (z-score, тип spike);
 *  - сравнение с коллегами по отделу (peer group, тип peer);
 *  - тренд: рост метрики за последние N дней относительно предыдущего периода
 *    (особенно важен для сотрудников на отработке — тип trend);
 *  - доступ к сетевым ресурсам вне роли: сотрудник единственный из своего отдела
 *    обращается к папке, которой пользуются сотрудники другого отдела (тип role).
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

const TREND_METRICS = ['extMessages', 'bytesOut', 'usbFiles', 'prints', 'cloudUploads', 'fileReads', 'afterHours', 'sensitiveOut'];

function emptyDay() {
  const o = {};
  for (const k of Object.keys(METRICS)) o[k] = 0;
  return o;
}

/** Все календарные дни от первого до последнего (дни без событий — тоже часть нормы). */
function calendarDays(daySet) {
  const sorted = [...daySet].sort();
  if (!sorted.length) return [];
  const out = [];
  const [y, m, d] = sorted[0].split('-').map(Number);
  const cur = new Date(y, m - 1, d, 12);
  const last = sorted[sorted.length - 1];
  for (let guard = 0; guard < 3700; guard++) {
    const k = dayKey(cur);
    out.push(k);
    if (k >= last) break;
    cur.setDate(cur.getDate() + 1);
  }
  return out;
}

function weekdayOf(day) {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d, 12).getDay();
}

/** Сетевой ресурс (\\server\share) из пути события; локальные пути не учитываются. */
function resourceOf(path) {
  const p = String(path || '').trim();
  if (!/^(\\\\|\/\/)/.test(p)) return '';
  const parts = p.split(/[\\/]+/).filter(Boolean);
  if (parts.length < 2) return '';
  return ('\\\\' + parts[0] + '\\' + parts[1]).toLowerCase();
}

/**
 * @param {Array} items — [{ev, res}] результаты analyzeEvent
 * @param {Map} employees — login → employee
 */
function analyzeBehavior(items, employees, policy) {
  const th = policy.thresholds || {};
  const zTh = th.zScore || 3;
  const minDays = th.minBaselineDays || 5;
  const trendDays = th.trendDays || 14;
  const trendRatio = th.trendRatio || 2;
  const weekendSet = new Set(((policy.workHours || {}).weekend) || [0, 6]);
  const perUser = new Map(); // user -> Map(day -> metrics)
  const allDays = new Set();
  const resources = new Map(); // resource -> Map(user -> {files, first, afterHours, display})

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
    if ((ev.channel === 'file' || ev.channel === 'usb') && ev.path) {
      const rk = resourceOf(ev.path);
      if (rk) {
        if (!resources.has(rk)) resources.set(rk, new Map());
        const ru = resources.get(rk);
        if (!ru.has(ev.user)) ru.set(ev.user, { files: 0, events: 0, first: ev.ts, afterHours: 0, paths: new Set() });
        const x = ru.get(ev.user);
        x.files += Number(ev.files) || 1;
        x.events++;
        if (String(ev.ts) < String(x.first)) x.first = ev.ts;
        if (res.afterHours) x.afterHours++;
        if (x.paths.size < 5) x.paths.add(String(ev.path));
      }
    }
  }

  const days = calendarDays(allDays);
  const isWeekend = days.map((day) => weekendSet.has(weekdayOf(day)));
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
        // Сезонность: норма считается по дням того же типа (будни/выходные), leave-one-out.
        let rest = series.filter((_, j) => j !== i && isWeekend[j] === isWeekend[i]);
        const seasonal = rest.length >= minDays - 1;
        if (!seasonal) rest = series.filter((_, j) => j !== i);
        const mu = mean(rest);
        const sd = Math.max(std(rest, mu), cfg.minSd, mu * 0.25);
        const z = (x - mu) / sd;
        if (z >= zTh) {
          const kind = seasonal ? (isWeekend[i] ? ' (выходной день, норма по выходным)' : '') : '';
          anomalies.push({
            type: 'spike', user, day: days[i], metric, metricName: cfg.name, weekend: isWeekend[i] || undefined,
            value: +x.toFixed(1), baseline: +mu.toFixed(1), z: +z.toFixed(1),
            severity: z >= zTh * 2 ? 'high' : 'medium',
            title: `Всплеск: ${cfg.name} — ${+x.toFixed(1)} при норме ${+mu.toFixed(1)}${kind}`,
          });
        }
      }
    }

    // Тренд: последние trendDays дней против предыдущего периода (не короче недели).
    if (days.length >= trendDays + Math.max(7, minDays)) {
      const emp = employees.get(user) || {};
      const leaving = emp.status === 'notice' || emp.status === 'dismissal';
      const split = days.length - trendDays;
      for (const metric of TREND_METRICS) {
        const cfg = METRICS[metric];
        const series = days.map((day) => (m.get(day) || {})[metric] || 0);
        const base = series.slice(0, split);
        const recent = series.slice(split);
        const recentSum = recent.reduce((a, b) => a + b, 0);
        if (recentSum < cfg.minAbs * 1.5) continue;
        const bm = mean(base);
        // Устойчивость к единичному всплеску (его ловит spike): самый «тяжёлый» день окна отбрасываем
        const trimmed = recent.slice().sort((a, b) => a - b).slice(0, -1);
        const rm = mean(trimmed);
        // Минимальная «норма» — чтобы рост с нуля до единичных событий не считался трендом
        const floor = cfg.minSd / 2;
        const ratio = rm / Math.max(bm, floor);
        const activeRecent = recent.filter((x) => x > 0).length;
        if (ratio < trendRatio || activeRecent < 3) continue;
        const sdm = Math.max(std(base, bm), cfg.minSd) / Math.sqrt(trimmed.length);
        const z = (rm - bm) / sdm;
        if (z < zTh) continue;
        anomalies.push({
          type: 'trend', user, day: days[split], metric, metricName: cfg.name,
          value: +rm.toFixed(1), baseline: +bm.toFixed(1), z: +z.toFixed(1), ratio: +ratio.toFixed(1),
          severity: leaving || ratio >= trendRatio * 2.5 ? 'high' : 'medium',
          title: `Рост за последние ${trendDays} дн.: ${cfg.name} — в среднем ${+rm.toFixed(1)}/день (без пикового дня) против ${+bm.toFixed(1)} ранее (×${ratio.toFixed(1)})${leaving ? ' — сотрудник увольняется' : ''}`,
        });
      }
    }
  }

  // Доступ к ресурсам вне роли
  const deptSize = new Map();
  for (const e of employees.values()) if (e.department) deptSize.set(e.department, (deptSize.get(e.department) || 0) + 1);
  const minOwners = th.roleMinOwners || 2;
  for (const [rk, users] of resources) {
    const byDeptR = new Map();
    for (const u of users.keys()) {
      const dep = (employees.get(u) || {}).department;
      if (!dep) continue;
      if (!byDeptR.has(dep)) byDeptR.set(dep, []);
      byDeptR.get(dep).push(u);
    }
    if (!byDeptR.size) continue;
    // Отдел-владелец — отдел с наибольшим числом пользователей ресурса
    const owner = [...byDeptR.entries()].sort((a, b) => b[1].length - a[1].length)[0];
    if (owner[1].length < minOwners) continue;
    for (const [dep, list] of byDeptR) {
      if (dep === owner[0] || list.length !== 1) continue;
      if ((deptSize.get(dep) || 0) < 2) continue; // отдел из одного человека — не с кем сравнить
      const u = list[0];
      const x = users.get(u);
      const display = [...x.paths][0] || rk;
      const severe = x.afterHours > 0 || x.files >= 20;
      anomalies.push({
        type: 'role', user: u, day: dayKey(x.first), metric: 'resource', metricName: 'Ресурс другого отдела',
        value: x.files, baseline: 0, z: +(zTh + (severe ? 2 : 0) + Math.min(3, x.files / 20)).toFixed(1),
        severity: severe ? 'high' : 'medium', resource: rk,
        title: `Доступ вне роли: ${display} — ресурс отдела «${owner[0]}» (${owner[1].length} сотр.), из отдела «${dep}» обращается только он; файлов: ${x.files}${x.afterHours ? ', в нерабочее время: ' + x.afterHours : ''}`,
      });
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

module.exports = { analyzeBehavior, METRICS, resourceOf, calendarDays };
