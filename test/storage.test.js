'use strict';
/** Тесты v0.3.0: SQLite-хранилище, миграция с JSON, инкрементальный анализ. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { openStore, JsonStore, loadSqlite } = require('../src/core/store');
const { createApi } = require('../src/core/api');
const { generateDemo } = require('../src/core/demo');
const engine = require('../src/core/engine');

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const hasSqlite = !!loadSqlite();
const strip = (r) => JSON.stringify({ i: r.incidents, f: r.findings, a: r.anomalies, k: r.risks, g: r.groups });

test('инкрементальный анализ даёт тот же результат, что и полный', () => {
  const data = generateDemo();
  const full = engine.run(data);
  const cache = { sig: null, map: new Map(), dirty: new Map() };
  // Сначала половина событий, затем все — вторая половина досчитывается
  const half = { ...data, events: data.events.slice(0, 3000) };
  const r1 = engine.run(half, { cache });
  assert.strictEqual(r1.stats.analyzed, 3000);
  const r2 = engine.run(data, { cache });
  assert.strictEqual(r2.stats.fromCache, 3000);
  assert.strictEqual(r2.stats.analyzed, data.events.length - 3000);
  assert.strictEqual(strip(r2), strip(full), 'результаты совпадают');
  // Изменение статуса не требует переанализа
  data.incidentStatus = { [full.incidents[0].id]: { status: 'false_positive' } };
  const r3 = engine.run(data, { cache });
  assert.strictEqual(r3.stats.analyzed, 0);
  assert.strictEqual(r3.incidents.find((i) => i.id === full.incidents[0].id).status, 'false_positive');
  // Изменение политики сбрасывает кеш
  data.policy = { ...data.policy, thresholds: { ...data.policy.thresholds, massObjects: 99 } };
  const r4 = engine.run(data, { cache });
  assert.strictEqual(r4.stats.analyzed, data.events.length);
});

test('подпись анализа зависит от политики и справочников, но не от статусов и событий', () => {
  const d = generateDemo();
  const s0 = engine.analysisSignature(d);
  assert.strictEqual(engine.analysisSignature({ ...d, incidentStatus: { x: 1 }, events: [] }), s0);
  assert.notStrictEqual(engine.analysisSignature({ ...d, employees: d.employees.slice(1) }), s0);
  assert.notStrictEqual(engine.analysisSignature({ ...d, dbPrints: [] }), s0);
});

test('SQLite: сохранение, повторное открытие, дозапись только новых событий', { skip: !hasSqlite && 'node:sqlite недоступен' }, () => {
  const dir = tmp('wh-sql-');
  const s1 = openStore(dir);
  assert.strictEqual(s1.backend, 'sqlite');
  s1.replace(generateDemo());
  const n = s1.data.events.length;
  s1.data.incidentStatus.I1 = { status: 'confirmed' };
  s1.data.events.push({ id: 'NEW1', ts: '2026-12-01T10:00:00', user: 'ivanov', channel: 'web', url: 'https://hh.ru' });
  s1.save();
  // Изменённое в памяти уже сохранённое событие не перезаписывается (события неизменяемы)
  const cnt = s1.db.prepare('SELECT COUNT(*) AS c FROM events').get().c;
  assert.strictEqual(Number(cnt), n + 1);
  s1.close();
  const s2 = openStore(dir);
  assert.strictEqual(s2.data.events.length, n + 1);
  assert.strictEqual(s2.data.incidentStatus.I1.status, 'confirmed');
  assert.ok(s2.data.policy.thresholds.dbMatchRows, 'умолчания политики подмешиваются');
  assert.ok(s2.data.events.some((e) => e.id === 'NEW1'));
  s2.clear();
  assert.strictEqual(s2.data.events.length, 0);
  s2.close();
  const s3 = openStore(dir);
  assert.strictEqual(s3.data.events.length, 0);
  assert.ok(s3.data.policy.companyName, 'политика пережила очистку');
  s3.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('SQLite: миграция с JSON-хранилища v0.2', { skip: !hasSqlite && 'node:sqlite недоступен' }, () => {
  const dir = tmp('wh-mig-');
  const js = new JsonStore(dir);
  js.replace(generateDemo());
  js.data.incidentStatus.Iabc = { status: 'in_review', comment: 'проверка' };
  js.save();
  const n = js.data.events.length;
  const s = openStore(dir);
  assert.strictEqual(s.backend, 'sqlite');
  assert.strictEqual(s.data.events.length, n);
  assert.strictEqual(s.data.incidentStatus.Iabc.comment, 'проверка');
  assert.ok(fs.existsSync(path.join(dir, 'watchhub-data.json.migrated')), 'старый файл сохранён');
  assert.ok(!fs.existsSync(path.join(dir, 'watchhub-data.json')));
  assert.ok(s.info().migratedFrom);
  s.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('API на SQLite: кеш анализа переживает перезапуск, импорт анализирует только новое', { skip: !hasSqlite && 'node:sqlite недоступен' }, async () => {
  const dir = tmp('wh-inc-');
  const a1 = createApi(dir);
  a1.loadDemo();
  const st1 = a1.getStats();
  assert.strictEqual(st1.storage.backend, 'sqlite');
  assert.strictEqual(st1.fromCache, 0);
  const total = st1.events;
  const firstInc = a1.listIncidents({ limit: 1 }).items[0];
  a1.setStatus({ id: firstInc.id, status: 'confirmed' });
  assert.strictEqual(a1.getStats().analyzed, 0, 'вердикт не вызывает переанализ');
  a1.close();

  const a2 = createApi(dir);
  const st2 = a2.getStats();
  assert.strictEqual(st2.analyzed, 0, 'после перезапуска всё из кеша');
  assert.strictEqual(st2.fromCache, total);
  assert.strictEqual(a2.getIncident({ id: firstInc.id }).incident.status, 'confirmed');
  await a2.importFiles({ files: [{ name: 'e.csv', text: 'ts;user;channel;action;url\n2026-11-28T23:10:00;ivanov;web;visit;https://rabota.by/vacancy/1\n' }] });
  const st3 = a2.getStats();
  assert.strictEqual(st3.analyzed, 1);
  assert.strictEqual(st3.fromCache, total);
  // Политика изменилась — переанализ всего
  const p = a2.getPolicy();
  a2.savePolicy({ policy: { ...p, companyName: p.companyName + ' (тест)' } });
  assert.strictEqual(a2.getStats().analyzed, total + 1);
  a2.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('принудительный JSON-бэкенд работает с тем же API', () => {
  const dir = tmp('wh-json-');
  const a = createApi(dir, { storage: 'json' });
  a.loadDemo();
  assert.strictEqual(a.getState().storage.backend, 'json');
  assert.ok(a.getDashboard().stats.incidents > 50);
  assert.ok(fs.existsSync(path.join(dir, 'watchhub-data.json')));
  a.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
