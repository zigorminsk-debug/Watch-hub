'use strict';
// v0.5.0: сезонность/тренд/доступ вне роли (UEBA), сообщества Louvain, ночная переписка, дробление закупок
const test = require('node:test');
const assert = require('node:assert');
const { louvain } = require('../src/core/community');
const { findSplits, toPurchases, analyzeProcurement } = require('../src/core/procurement');
const { analyzeBehavior, resourceOf } = require('../src/core/behavior');
const { defaultPolicy } = require('../src/core/defaults');
const { generateDemo } = require('../src/core/demo');
const engine = require('../src/core/engine');

test('Louvain: две клики с мостиком, кольцо клик; детерминированность', () => {
  const E = [];
  const clique = (xs) => { for (let i = 0; i < xs.length; i++) for (let j = i + 1; j < xs.length; j++) E.push([xs[i], xs[j], 1]); };
  clique(['a', 'b', 'c', 'd']); clique(['e', 'f', 'g', 'h']); E.push(['d', 'e', 1]);
  const r = louvain('abcdefgh'.split(''), E);
  assert.deepStrictEqual(r.communities.map((c) => c.slice().sort()), [['a', 'b', 'c', 'd'], ['e', 'f', 'g', 'h']]);
  assert.ok(Math.abs(r.modularity - 0.4231) < 1e-3, 'Q = ' + r.modularity);
  const ids = []; const E2 = [];
  for (let c = 0; c < 6; c++) {
    const xs = [0, 1, 2, 3, 4].map((i) => `n${c}${i}`);
    ids.push(...xs);
    for (let i = 0; i < 5; i++) for (let j = i + 1; j < 5; j++) E2.push([xs[i], xs[j], 1]);
    E2.push([`n${c}0`, `n${(c + 1) % 6}1`, 1]);
  }
  const r2 = louvain(ids.slice().reverse(), E2);
  assert.strictEqual(r2.communities.length, 6);
  assert.deepStrictEqual(louvain(ids, E2).communities, r2.communities, 'порядок входа не влияет на результат');
  assert.deepStrictEqual(louvain([], []).communities, []);
});

test('Дробление закупок: окно, порог, строки одного документа, крупная закупка не дробление', () => {
  const D = (id, date, amount, extra = {}) => ({ id, date, amount, manager: 'm1', supplier: 'ООО «А»', ...extra });
  const deals = [
    D('1', '2026-11-02', 38000), D('2', '2026-11-04', 36000), D('3', '2026-11-05', 30000),
    D('4', '2026-12-20', 39000), // вне окна — одна, не кластер
    D('5', '2026-11-03', 90000), // выше порога — обычный тендер
    { id: '6-1', doc: 'N6', date: '2026-11-10', amount: 15000, manager: 'm2', supplier: 'ООО «Б»' },
    { id: '6-2', doc: 'N6', date: '2026-11-10', amount: 15000, manager: 'm2', supplier: 'ООО «Б»' }, // один документ = 30 000
    { id: '7', doc: 'N7', date: '2026-11-12', amount: 12000, manager: 'm2', supplier: 'ООО «Б»' }, // < 0,5 порога — не учитывается
  ];
  assert.strictEqual(toPurchases(deals).find((p) => p.doc === 'N6').amount, 30000);
  const cl = findSplits(deals, { threshold: 40000, windowDays: 10, minShare: 0.5 });
  assert.strictEqual(cl.length, 1);
  assert.strictEqual(cl[0].parts.length, 3);
  assert.strictEqual(cl[0].sum, 104000);
  const f = analyzeProcurement(deals, { thresholds: { tenderThreshold: 40000 } }, new Set(['m1|ООО «А»']));
  const sp = f.find((x) => x.type === 'SPLIT_PURCHASE');
  assert.strictEqual(sp.severity, 'critical', 'аффилированный поставщик');
  assert.match(sp.details, /3 закупки .* итого 104 000 при пороге 40 000/);
});

function day(n) { const d = new Date(2026, 10, 2 + n, 12); return d; } // 2 ноября 2026 — понедельник
const ts = (n, h = 11) => { const d = day(n); d.setHours(h); return d.toISOString(); };

test('UEBA: сезонность (выходные — своя норма), тренд без единичного пика, доступ вне роли', () => {
  const policy = defaultPolicy();
  const employees = new Map([
    ['u1', { login: 'u1', department: 'Продажи', status: 'notice' }], ['u2', { login: 'u2', department: 'Продажи' }],
    ['f1', { login: 'f1', department: 'Финансы' }], ['f2', { login: 'f2', department: 'Финансы' }],
  ]);
  const items = [];
  const add = (user, n, ev, res = {}) => items.push({ ev: { user, ts: ts(n, ev.h || 11), ...ev }, res: { recipients: [], afterHours: !!res.afterHours, ...res } });
  for (let n = 0; n < 28; n++) {
    const weekend = [5, 6].includes(n % 7);
    if (!weekend) {
      for (let i = 0; i < 35; i++) add('u2', n, { channel: 'web' });
      for (const f of ['f1', 'f2']) add(f, n, { channel: 'file', path: '\\\\fs01\\Финансы\\Отчёты', files: 3 });
      add('u2', n, { channel: 'file', path: '\\\\fs01\\Продажи\\Договоры', files: 2 });
      // u1: печать нарастает в последние 14 дней (плавно, без единичного пика)
      add('u1', n, { channel: 'print', pages: n >= 14 ? 8 + (n - 14) : 1 });
    }
  }
  // u2 работает в субботу (день 12) — 32 действия: при норме по выходным (0) это всплеск
  for (let i = 0; i < 32; i++) add('u2', 12, { channel: 'web', h: 14 }, { afterHours: true });
  // u1 из «Продаж» читает финансовую папку
  add('u1', 20, { channel: 'file', path: '\\\\fs01\\Финансы\\Себестоимость', files: 40 });
  const r = analyzeBehavior(items, employees, policy);
  const weekendSpike = r.anomalies.find((a) => a.type === 'spike' && a.user === 'u2' && a.metric === 'events');
  assert.ok(weekendSpike && weekendSpike.weekend, 'всплеск в выходной');
  assert.ok(!r.anomalies.some((a) => a.type === 'spike' && a.user === 'u2' && a.metric === 'events' && !a.weekend), 'будни u2 — норма');
  const trend = r.anomalies.find((a) => a.type === 'trend' && a.user === 'u1' && a.metric === 'prints');
  assert.ok(trend, 'тренд печати');
  assert.strictEqual(trend.severity, 'high', 'сотрудник на отработке');
  const role = r.anomalies.filter((a) => a.type === 'role');
  assert.deepStrictEqual(role.map((a) => a.user), ['u1']);
  assert.match(role[0].title, /Финансы/);
  assert.strictEqual(resourceOf('C:\\data\\x'), '');
  assert.strictEqual(resourceOf('//srv/Share/x'), '\\\\srv\\share');
});

test('Демо v0.5: дробление (Зайцев), ночная переписка, группа Louvain, сообщества = отделы, тренд и вне роли', () => {
  const r = engine.run(generateDemo());
  const split = r.findings.filter((f) => f.type === 'SPLIT_PURCHASE');
  const z = split.find((f) => f.users.includes('zaycev'));
  assert.ok(z, 'дробление у Зайцева');
  assert.strictEqual(z.severity, 'high');
  assert.match(z.details, /ЧУП «ТрансЛогик»: 4 закупки/);
  const night = r.findings.find((f) => f.type === 'NIGHT_LINK');
  assert.deepStrictEqual(night.users.slice().sort(), ['kozlov', 'morozov']);
  const g1 = r.groups[0];
  assert.deepStrictEqual(g1.members.slice().sort(), ['kozlov', 'morozov', 'sidorova']);
  assert.ok(g1.external.includes('partner.biz2026@mail.ru'));
  assert.ok(g1.types.includes('NIGHT_LINK') && g1.types.includes('RELAY'));
  assert.ok(r.graph.modularity > 0.4, 'Q = ' + r.graph.modularity);
  const sales = r.graph.communities.find((c) => c.label.startsWith('Продажи'));
  assert.ok(sales && sales.departments['Продажи'] === 5);
  assert.ok(r.graph.nodes.every((n) => Number.isInteger(n.community)));
  assert.ok(r.anomalies.some((a) => a.type === 'trend' && a.user === 'ivanov' && a.metric === 'prints'));
  assert.deepStrictEqual(r.anomalies.filter((a) => a.type === 'role').map((a) => a.user).sort(), ['kozlov', 'morozov']);
  assert.ok(r.anomalies.some((a) => a.type === 'spike' && a.weekend));
  assert.ok(r.risks.find((x) => x.user === 'zaycev').riskGroups.some((g) => g.id === 'corruption'));
});
