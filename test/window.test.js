'use strict';
/** v0.7.0: окно анализа и архив в SQLite, «Хронология», выгрузки CSV/XLSX. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createApi } = require('../src/core/api');
const { openStore, windowCutoff } = require('../src/core/store');
const { generateDemo } = require('../src/core/demo');
const { readXlsxRows } = require('../src/core/onec');
const tabular = require('../src/core/tabular');

const fakeOcr = { available: () => false, info: () => ({ available: false }), close: async () => {} };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wh-win-'));
const shift = (ts, days) => { const t = new Date(ts); t.setDate(t.getDate() - days); return t.toISOString().slice(0, 19); };

/** Демо ×3, копии сдвинуты на 120 и 240 дней назад: ~8 месяцев истории. */
function seed(dir, windowDays) {
  const base = generateDemo();
  const events = [];
  for (let k = 0; k < 3; k++) for (const e of base.events) events.push({ ...e, id: e.id + '_' + k, ts: shift(e.ts, k * 120) });
  const s = openStore(dir);
  s.replace({ ...base, events, retention: { windowDays } });
  s.close();
  return events;
}

test('окно анализа: в памяти — последние N дней, архив в БД, перезапуск, расширение окна', (t) => {
  assert.strictEqual(windowCutoff('2026-12-01T18:10:00', 90), '2026-09-02');
  assert.strictEqual(windowCutoff('2026-12-01T18:10:00', 0), null);
  const dir = tmp();
  const all = seed(dir, 90);
  let api = createApi(dir, { ocr: fakeOcr });
  t.after(() => api.close());
  const w = api.getState().window;
  assert.strictEqual(w.total, all.length);
  assert.ok(w.archived > 0 && w.inMemory + w.archived === w.total, JSON.stringify(w));
  assert.strictEqual(api.getState().counts.events, w.inMemory);
  assert.ok(api.getStats().events === w.inMemory, 'анализ — только окно');
  const incWin = api.listIncidents({ limit: 1e6 }).total;
  // Расширение окна подгружает архив, сужение — выгружает
  assert.strictEqual(api.saveRetention({ windowDays: 0 }).inMemory, all.length);
  assert.ok(api.listIncidents({ limit: 1e6 }).total > incWin);
  assert.throws(() => api.saveRetention({ windowDays: 7 }), /не меньше 30/);
  api.saveRetention({ windowDays: 90 });
  assert.strictEqual(api.listIncidents({ limit: 1e6 }).total, incWin);
  // Перезапуск: окно применяется при загрузке, анализ окна — из кеша
  api.close();
  api = createApi(dir, { ocr: fakeOcr });
  const st = api.getStats();
  assert.strictEqual(st.events, w.inMemory);
  assert.strictEqual(st.analyzed, 0, 'после перезапуска — из кеша');
  assert.ok(api.listAudit({}).some((a) => a.action === 'saveRetention'));
});

test('архив не теряется: повторный импорт, новые события сдвигают окно, резервная копия, шифрование', async (t) => {
  const dir = tmp();
  const all = seed(dir, 90);
  const api = createApi(dir, { ocr: fakeOcr });
  t.after(() => api.close());
  const total = api.getState().window.total;
  // Повторный импорт архивных событий — дубли распознаются, хотя этих событий нет в памяти
  const old = all.filter((e) => e.ts < api.getState().window.cutoff).slice(0, 40);
  const r = await api.importFiles({ files: [{ name: 'old.json', text: JSON.stringify(old) }] });
  assert.deepStrictEqual([r.added, r.duplicates], [0, 40]);
  assert.strictEqual(api.getState().window.total, total);
  // Событие на 100 дней новее — окно сдвигается, часть событий уходит в архив
  const before = api.getState().window;
  const future = { id: 'FUT1', ts: shift(before.newestTs, -100), user: 'ivanov', channel: 'usb', action: 'copy', device: 'USB', files: 3 };
  await api.importFiles({ files: [{ name: 'new.json', text: JSON.stringify([future]) }] });
  const after = api.getState().window;
  assert.strictEqual(after.total, total + 1);
  assert.ok(after.archived > before.archived && after.inMemory < before.inMemory, JSON.stringify({ before, after }));
  // Резервная копия содержит все события, включая архив; восстановление применяет окно
  const b = JSON.parse(api.exportData({}).json);
  assert.strictEqual(b.events.length, total + 1);
  const restored = api.importBackup({ text: JSON.stringify(b) });
  assert.strictEqual(restored.events, total + 1);
  assert.strictEqual(api.getState().window.total, total + 1);
  // Шифрование перешифровывает таблицу событий целиком (а не только окно в памяти)
  api.enableEncryption({ recoveryPassword: 'Recovery-2026' });
  assert.strictEqual(api.getState().window.total, total + 1);
  const raw = fs.readFileSync(path.join(dir, 'watchhub.db'));
  assert.ok(!raw.includes(Buffer.from('ivanov@')), 'архив тоже зашифрован');
  const q = api.queryEvents({ user: 'kozlov', to: api.getState().window.cutoff, limit: 3 });
  assert.ok(q.items.length === 3 && q.items.every((x) => x.archived), 'архив читается после шифрования');
  api.disableEncryption({ confirm: 'ВЫКЛЮЧИТЬ' });
  assert.strictEqual(api.getState().window.total, total + 1);
});

test('хронология: сотрудник по адресу письма, архив, курсор, фильтры, инциденты как в основном анализе', (t) => {
  const dir = tmp();
  seed(dir, 90);
  const api = createApi(dir, { ocr: fakeOcr });
  t.after(() => api.close());
  const cutoff = api.getState().window.cutoff;
  const full = api.queryEvents({ user: 'ivanov', limit: 100000 });
  assert.strictEqual(full.nextCursor, null);
  assert.ok(full.items.some((x) => x.archived) && full.items.some((x) => !x.archived));
  assert.ok(full.items.every((x, i) => i === 0 || String(full.items[i - 1].ts) >= String(x.ts)), 'новые → старые');
  // Письма без поля user — сотрудник определён по адресу отправителя (анализом), в т.ч. в архиве
  assert.ok(full.items.some((x) => x.archived && x.channel === 'email' && x.from === 'ivanov@watchco.by'));
  // Постранично — то же множество без повторов
  const pages = [];
  let cursor = null;
  do { const r = api.queryEvents({ user: 'ivanov', limit: 41, cursor }); pages.push(...r.items); cursor = r.nextCursor; } while (cursor);
  assert.deepStrictEqual(pages.map((x) => x.id), full.items.map((x) => x.id));
  // Инциденты событий в окне совпадают с основным списком (те же ID и статусы)
  const inc = api.listIncidents({ user: 'ivanov', limit: 1e6 }).items;
  const winIncIds = full.items.filter((x) => !x.archived).flatMap((x) => x.incidents.map((i) => i.id)).sort();
  assert.deepStrictEqual(winIncIds, inc.map((i) => i.id).sort());
  // Вердикт по архивному инциденту сохраняется и виден в хронологии
  const arch = full.items.find((x) => x.archived && x.incidents.length);
  api.setStatus({ id: arch.incidents[0].id, status: 'confirmed', comment: 'архив' });
  const again = api.queryEvents({ user: 'ivanov', from: String(arch.ts).slice(0, 10), to: String(arch.ts).slice(0, 10), onlyIncidents: true });
  assert.ok(again.items.find((x) => x.id === arch.id).incidents[0].status === 'confirmed');
  // Фильтры: канал, только инциденты, поиск, период
  assert.ok(api.queryEvents({ user: 'ivanov', channel: 'usb', limit: 1000 }).items.every((x) => x.channel === 'usb'));
  assert.ok(api.queryEvents({ user: 'ivanov', onlyIncidents: true, limit: 1000 }).items.every((x) => x.incidents.length));
  const hits = api.queryEvents({ q: 'себестоимость', limit: 1000 }).items;
  assert.ok(hits.length > 0 && hits.every((x) => /себестоимост/i.test([x.subject, x.text, x.path, x.url, ...(x.attachments || []).map((a) => a.name)].join(' '))));
  const old = api.queryEvents({ to: cutoff, limit: 50 }).items;
  assert.ok(old.length === 50 && old.every((x) => x.archived && String(x.ts) < cutoff));
  // Ограничение просмотра за вызов — продолжение по курсору
  const part = api.queryEvents({ user: 'nobody', maxScan: 1500 });
  assert.ok(part.items.length === 0 && part.nextCursor && part.scanned >= 1500 && part.scanned < 3000);
});

test('выгрузки XLSX и CSV: содержимое, круговое чтение, защита от формул, права', async (t) => {
  const dir = tmp();
  seed(dir, 90);
  const api = createApi(dir, { ocr: fakeOcr, osAccount: 'u' });
  t.after(() => api.close());
  const inc = api.exportTable({ kind: 'incidents', format: 'xlsx', filter: { severity: 'critical' } });
  assert.ok(inc.filename.endsWith('.xlsx'));
  const rows = readXlsxRows(Buffer.from(inc.base64, 'base64'));
  assert.strictEqual(rows[0][0], 'Время');
  assert.strictEqual(rows.length - 1, api.listIncidents({ severity: 'critical', limit: 1e6 }).total);
  assert.ok(rows.slice(1).every((r) => r[8] === 'Критический'));
  const risks = readXlsxRows(Buffer.from(api.exportTable({ kind: 'risks' }).base64, 'base64'));
  assert.strictEqual(risks[1][0], api.listRisks()[0].user);
  assert.strictEqual(Number(risks[1][5]), api.listRisks()[0].score);
  for (const kind of ['findings', 'anomalies']) assert.ok(api.exportTable({ kind, format: 'csv' }).rows > 0, kind);
  const ev = api.exportTable({ kind: 'events', format: 'csv', filter: { user: 'kozlov' } });
  const csv = Buffer.from(ev.base64, 'base64').toString('utf8');
  assert.ok(csv.startsWith('\uFEFFВремя;Логин;'));
  assert.strictEqual(ev.rows, api.queryEvents({ user: 'kozlov', limit: 100000 }).items.length);
  assert.ok(csv.includes(';да;'), 'архивные события помечены');
  assert.throws(() => api.exportTable({ kind: 'nope' }), /Неизвестная таблица/);
  // CSV-инъекция: тема письма извне начинается с «=»
  await api.importFiles({ files: [{ name: 'x.json', text: JSON.stringify([{ id: 'INJ1', ts: api.getState().window.newestTs, user: 'ivanov', channel: 'email', from: 'ivanov@watchco.by', to: ['x@gmail.com'], subject: '=HYPERLINK("http://evil")' }]) }] });
  const inj = Buffer.from(api.exportTable({ kind: 'events', format: 'csv', filter: { q: 'hyperlink' } }).base64, 'base64').toString('utf8');
  assert.ok(inj.includes(`"'=HYPERLINK(""http://evil"")"`), inj);
  assert.strictEqual(tabular.csvCell('-1+2'), "'-1+2");
  assert.strictEqual(tabular.csvCell(12.5, 'number'), '12,5');
  // Права: аудитор выгружает, аналитик не меняет окно
  const tok = (await api.dispatch('saveUser', { user: { login: 'admin', role: 'admin', password: 'Admin-1234' } })).token;
  await api.dispatch('saveUser', { user: { login: 'aud', role: 'auditor', password: 'Audit-1234' } }, tok);
  await api.dispatch('saveUser', { user: { login: 'an', role: 'analyst', password: 'Analyst-123' } }, tok);
  const aud = (await api.dispatch('login', { login: 'aud', password: 'Audit-1234' })).token;
  const an = (await api.dispatch('login', { login: 'an', password: 'Analyst-123' })).token;
  assert.ok((await api.dispatch('exportTable', { kind: 'risks' }, aud)).rows > 0);
  assert.ok((await api.dispatch('queryEvents', { user: 'ivanov', limit: 5 }, aud)).items.length === 5);
  await assert.rejects(api.dispatch('saveRetention', { windowDays: 0 }, an), (e) => e.code === 'FORBIDDEN');
  const log = await api.dispatch('listAudit', {}, tok);
  assert.ok(log.some((a) => a.action === 'exportTable' && a.actor === 'aud' && /risks/.test(a.details || a.text || JSON.stringify(a))));
});

test('загрузка демо и очистка не сбрасывают пользователей, безопасность и окно (исправление v0.6)', async (t) => {
  const api = createApi(tmp(), { ocr: fakeOcr, osAccount: 'u' });
  t.after(() => api.close());
  const tok = (await api.dispatch('saveUser', { user: { login: 'admin', role: 'admin', password: 'Admin-1234' } })).token;
  await api.dispatch('saveSecurity', { settings: { sessionMinutes: 15 } }, tok).catch(() => {});
  await api.dispatch('saveRetention', { windowDays: 120 }, tok);
  await api.dispatch('loadDemo', {}, tok);
  const st = await api.dispatch('authStatus', {}, tok);
  assert.strictEqual(st.mode, 'login', 'после загрузки демо вход по-прежнему обязателен');
  assert.strictEqual(api.getState().window.windowDays, 120);
  await api.dispatch('clearData', {}, tok);
  assert.strictEqual((await api.dispatch('authStatus', {}, tok)).mode, 'login');
  assert.strictEqual(api.getState().window.windowDays, 120);
});
