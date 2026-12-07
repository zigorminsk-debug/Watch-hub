'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const secure = require('../src/core/secure');
const { createApi } = require('../src/core/api');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wh-sec-'));
const fakeOcr = { available: () => false, info: () => ({ available: false, engine: '', loaded: false }), close: async () => {} };
const mk = (dir, extra = {}) => createApi(dir, { ocr: fakeOcr, osAccount: 'CORP\\ivanov', ...extra });
const code = async (p) => { try { await p; return 'ok'; } catch (e) { return e.code || e.message; } };

test('secure: пароли, AES-GCM, конверты и резервные копии', () => {
  const h = secure.hashPassword('Секрет-2026');
  assert.match(h, /^scrypt\$16384\$8\$1\$/);
  assert.ok(secure.verifyPassword('Секрет-2026', h));
  assert.ok(!secure.verifyPassword('секрет-2026', h));
  assert.ok(!secure.verifyPassword('x', 'мусор'));
  assert.ok(secure.passwordProblem('short1'));
  assert.ok(secure.passwordProblem('безцифрпароль'));
  assert.strictEqual(secure.passwordProblem('Пароль-2026'), '');

  const c = new secure.DataCipher(secure.randomKey());
  const e1 = c.enc('{"user":"ivanov","text":"себестоимость"}');
  const e2 = c.enc('{"user":"ivanov","text":"себестоимость"}');
  assert.ok(e1.startsWith('E1:') && e1 !== e2, 'случайный IV');
  assert.strictEqual(c.dec(e1), '{"user":"ivanov","text":"себестоимость"}');
  assert.strictEqual(c.dec('{"plain":1}'), '{"plain":1}', 'незашифрованное значение проходит как есть');
  const b = Buffer.from(e1.slice(3), 'base64'); b[b.length - 1] ^= 1;
  assert.throws(() => c.dec('E1:' + b.toString('base64')), 'подмена обнаруживается (GCM tag)');
  assert.strictEqual(c.token('ivanov'), c.token('ivanov'));
  assert.notStrictEqual(c.token('ivanov'), new secure.DataCipher(secure.randomKey()).token('ivanov'));

  const env = secure.sealWithPassword(Buffer.from('ключ'), 'Recover-123');
  assert.strictEqual(secure.openWithPassword(env, 'Recover-123').toString(), 'ключ');
  assert.throws(() => secure.openWithPassword(env, 'wrong-123'), /Неверный пароль/);

  const bk = secure.encryptBackup(JSON.stringify({ policy: {}, events: [{ id: 1 }] }), 'Backup-123');
  assert.ok(!bk.includes('events'));
  assert.throws(() => secure.decodeBackup(bk), /зашифрована/);
  assert.throws(() => secure.decodeBackup(bk, 'bad-pass-1'), /Неверный пароль/);
  assert.strictEqual(secure.decodeBackup(bk, 'Backup-123').events.length, 1);
  assert.throws(() => secure.decodeBackup('{"a":1}'), /не похож/);
});

test('роли и вход: открытый режим, первый администратор, права, журнал, блокировка, тайм-аут', async (t) => {
  const dir = tmp();
  let clock = Date.now();
  const api = mk(dir, { now: () => clock });
  t.after(() => api.close());
  api.loadDemo();

  // Открытый режим — как раньше: всё доступно, вход не требуется
  assert.strictEqual((await api.dispatch('authStatus', {})).mode, 'open');
  assert.ok((await api.dispatch('getDashboard', {})).stats.incidents > 0);
  assert.match(await code(api.dispatch('saveUser', { user: { login: 'petrov', role: 'analyst', password: 'Analyst-123' } })), /Первым создайте администратора/);
  assert.match(await code(api.dispatch('noSuchMethod', {})), /Неизвестный метод/);
  assert.match(await code(api.dispatch('dispatch', {})), /Неизвестный метод/);

  const first = await api.dispatch('saveUser', { user: { login: 'admin', name: 'Администратор', role: 'admin', password: 'Admin-1234' } });
  assert.ok(first.token && first.firstUser);
  const adm = first.token;
  assert.strictEqual((await api.dispatch('authStatus', {})).mode, 'login');
  assert.strictEqual(await code(api.dispatch('getDashboard', {})), 'AUTH_REQUIRED');
  assert.strictEqual(await code(api.dispatch('getDashboard', {}, 'поддельный')), 'AUTH_REQUIRED');
  assert.strictEqual((await api.dispatch('authStatus', {}, adm)).user.role, 'admin');

  await api.dispatch('saveUser', { user: { login: 'petrov', name: 'Петров', role: 'analyst', password: 'Analyst-123' } }, adm);
  await api.dispatch('saveUser', { user: { login: 'audit', role: 'auditor', password: 'Auditor-123' } }, adm);
  await api.dispatch('saveUser', { user: { login: 'ivanov.sb', role: 'analyst', windows: 'CORP\\ivanov' } }, adm);
  assert.match(await code(api.dispatch('saveUser', { user: { login: 'xx', role: 'analyst' } }, adm)), /Задайте пароль или учётную запись Windows/);
  assert.match(await code(api.dispatch('saveUser', { user: { login: 'y1', role: 'analyst', password: 'short' } }, adm)), /не короче 8/);
  const list = await api.dispatch('listUsers', {}, adm);
  assert.ok(!JSON.stringify(list).includes('scrypt$'), 'хеши паролей не отдаются в интерфейс');

  // Аналитик: вердикты и импорт — да; политики, журнал, пользователи — нет
  const an = (await api.dispatch('login', { login: 'PETROV', password: 'Analyst-123' })).token;
  const inc = (await api.dispatch('listIncidents', { limit: 1 }, an)).items[0];
  await api.dispatch('setStatus', { id: inc.id, status: 'in_review', comment: 'проверка' }, an);
  assert.strictEqual(await code(api.dispatch('savePolicy', { policy: {} }, an)), 'FORBIDDEN');
  assert.strictEqual(await code(api.dispatch('listAudit', {}, an)), 'FORBIDDEN');
  assert.strictEqual(await code(api.dispatch('listUsers', {}, an)), 'FORBIDDEN');
  assert.strictEqual(await code(api.dispatch('exportData', {}, an)), 'FORBIDDEN');
  assert.strictEqual(await code(api.dispatch('loadDemo', {}, an)), 'FORBIDDEN');
  // Аудитор: журнал — да; вердикты — нет
  const au = (await api.dispatch('login', { login: 'audit', password: 'Auditor-123' })).token;
  assert.strictEqual(await code(api.dispatch('setStatus', { id: inc.id, status: 'confirmed' }, au)), 'FORBIDDEN');
  const log = await api.dispatch('listAudit', { limit: 50 }, au);
  assert.ok(log.some((a) => a.action === 'setStatus' && a.actor === 'petrov'), 'вердикт записан от имени пользователя сеанса');
  assert.ok(log.some((a) => a.action === 'login' && a.actor === 'petrov'));
  assert.ok(log.some((a) => a.action === 'saveUser' && a.actor === 'admin' && /petrov/.test(a.details)));
  assert.ok(!JSON.stringify(log).includes('Analyst-123'), 'пароли не попадают в журнал');

  // Вход под учётной записью Windows
  const st = await api.dispatch('authStatus', {});
  assert.ok(st.windowsLogin && st.windowsAccount === 'CORP\\ivanov');
  const w = await api.dispatch('loginWindows', {});
  assert.strictEqual(w.user.login, 'ivanov.sb');
  assert.strictEqual(w.user.via, 'windows');

  // Блокировка после 5 неудачных попыток
  for (let i = 0; i < 5; i++) assert.strictEqual(await code(api.dispatch('login', { login: 'petrov', password: 'wrong-000' })), 'BAD_LOGIN');
  assert.strictEqual(await code(api.dispatch('login', { login: 'petrov', password: 'Analyst-123' })), 'LOCKED');
  assert.ok((await api.dispatch('listAudit', { limit: 20 }, adm)).some((a) => a.action === 'loginFailed'));
  clock += 6 * 60e3;
  assert.ok((await api.dispatch('login', { login: 'petrov', password: 'Analyst-123' })).token, 'блокировка снята по времени');

  // Тайм-аут бездействия (30 мин по умолчанию)
  clock += 31 * 60e3;
  assert.strictEqual(await code(api.dispatch('getDashboard', {}, au)), 'AUTH_REQUIRED');
  const adm2 = (await api.dispatch('login', { login: 'admin', password: 'Admin-1234' })).token;

  // Защита от потери администратора
  assert.match(await code(api.dispatch('saveUser', { user: { login: 'admin', role: 'analyst', password: 'Admin-1234' } }, adm2)), /последнего администратора|самого себя/);
  assert.match(await code(api.dispatch('deleteUser', { login: 'admin' }, adm2)), /самого себя/);
  // Отключение пользователя завершает его сеансы
  const an2 = (await api.dispatch('login', { login: 'petrov', password: 'Analyst-123' })).token;
  await api.dispatch('saveUser', { user: { login: 'petrov', role: 'analyst', disabled: true } }, adm2);
  assert.strictEqual(await code(api.dispatch('getDashboard', {}, an2)), 'AUTH_REQUIRED');
  // Смена своего пароля
  await api.dispatch('changePassword', { oldPassword: 'Admin-1234', newPassword: 'Admin-5678' }, adm2);
  assert.strictEqual(await code(api.dispatch('login', { login: 'admin', password: 'Admin-1234' })), 'BAD_LOGIN');
  assert.ok((await api.dispatch('login', { login: 'admin', password: 'Admin-5678' })).token);
  api.close();

  // Пользователи переживают перезапуск; в браузерном режиме вход Windows выключен
  const api2 = mk(dir, { allowOsLogin: false });
  t.after(() => api2.close());
  const st2 = await api2.dispatch('authStatus', {});
  assert.strictEqual(st2.mode, 'login');
  assert.ok(!st2.windowsLogin);
  assert.strictEqual(await code(api2.dispatch('loginWindows', {})), 'BAD_LOGIN');
});

test('шифрование хранилища: нет открытого текста, перезапуск, потеря ключа и пароль восстановления', async (t) => {
  const dir = tmp();
  const api = mk(dir);
  api.loadDemo();
  // Остаток миграции v0.2 с открытыми данными должен быть удалён
  fs.writeFileSync(path.join(dir, 'watchhub-data.json.migrated'), '{"events":[{"user":"ivanov"}]}');
  const before = api.getDashboard().stats;
  assert.match(await code(api.dispatch('enableEncryption', { recoveryPassword: 'short' })), /не короче 8/);
  const r = await api.dispatch('enableEncryption', { recoveryPassword: 'Recovery-2026' });
  assert.ok(r.enabled && r.keyId && r.removedPlainFiles.length === 1);
  assert.ok(!fs.existsSync(path.join(dir, 'watchhub-data.json.migrated')));
  const after = api.getDashboard().stats;
  assert.deepStrictEqual([after.events, after.incidents, after.findings], [before.events, before.incidents, before.findings]);
  api.close();
  for (const f of ['watchhub.db', 'watchhub.db-wal']) {
    if (!fs.existsSync(path.join(dir, f))) continue;
    const raw = fs.readFileSync(path.join(dir, f));
    for (const s of ['ivanov@', 'Себестоимость', 'partner.biz2026', 'companyName']) assert.ok(!raw.includes(Buffer.from(s)), `${f} не содержит «${s}»`);
  }

  // Перезапуск с тем же ключом
  const api2 = mk(dir);
  assert.strictEqual(api2.getDashboard().stats.incidents, before.incidents);
  assert.strictEqual(api2.getStats().storage.encryption.enabled, true);
  api2.close();

  // Ключ потерян (другой ПК) → заперто, доступен только ввод пароля восстановления
  fs.unlinkSync(path.join(dir, 'watchhub.key'));
  const api3 = mk(dir);
  t.after(() => api3.close());
  const st = await api3.dispatch('authStatus', {});
  assert.strictEqual(st.mode, 'locked');
  assert.ok(st.locked.hasRecovery);
  assert.strictEqual(await code(api3.dispatch('getDashboard', {})), 'STORAGE_LOCKED');
  assert.strictEqual(await code(api3.dispatch('login', { login: 'a', password: 'b' })), 'STORAGE_LOCKED');
  assert.match(await code(api3.dispatch('unlockStorage', { recoveryPassword: 'Wrong-2026' })), /Неверный пароль/);
  await api3.dispatch('unlockStorage', { recoveryPassword: 'Recovery-2026' });
  assert.strictEqual((await api3.dispatch('authStatus', {})).mode, 'open');
  assert.strictEqual((await api3.dispatch('getDashboard', {})).stats.incidents, before.incidents);
  assert.ok(fs.existsSync(path.join(dir, 'watchhub.key')), 'ключ записан заново под текущий протектор');
  assert.ok(api3.listAudit({}).some((a) => a.action === 'unlockStorage'));

  // Ключ защищён протектором, недоступным в этом режиме (например, DPAPI на другом ПК)
  const xor = { name: 'test-dpapi', secure: true, wrap: (b) => Buffer.from(b.map((x) => x ^ 0x5a)).toString('base64'), unwrap: (s) => Buffer.from(Buffer.from(s, 'base64').map((x) => x ^ 0x5a)) };
  const dir2 = tmp();
  const p1 = mk(dir2, { protector: xor });
  p1.loadDemo();
  p1.enableEncryption({ recoveryPassword: 'Recovery-2026' });
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir2, 'watchhub.key'), 'utf8')).protector, 'test-dpapi');
  p1.close();
  const p2 = mk(dir2, { protector: xor });
  assert.ok(p2.getState().counts.events > 0);
  p2.close();
  const p3 = mk(dir2);
  t.after(() => p3.close());
  assert.match((await p3.dispatch('authStatus', {})).locked.reason, /test-dpapi/);

  // Выключение шифрования
  assert.match(await code(api3.dispatch('disableEncryption', {})), /ВЫКЛЮЧИТЬ/);
  await api3.dispatch('disableEncryption', { confirm: 'ВЫКЛЮЧИТЬ' });
  assert.ok(!fs.existsSync(path.join(dir, 'watchhub.key')));
  assert.ok(fs.readFileSync(path.join(dir, 'watchhub.db')).includes(Buffer.from('ivanov@')));
});

test('резервная копия: обязательный пароль при шифровании, восстановление без замены пользователей', async (t) => {
  const dir = tmp();
  const api = mk(dir);
  t.after(() => api.close());
  api.loadDemo();
  const tok = (await api.dispatch('saveUser', { user: { login: 'admin', role: 'admin', password: 'Admin-1234' } })).token;
  const plain = await api.dispatch('exportData', {}, tok);
  assert.ok(!plain.encrypted && plain.filename.endsWith('.json'));
  assert.ok(!plain.json.includes('scrypt$'), 'учётные записи не попадают в копию');
  await api.dispatch('enableEncryption', { recoveryPassword: 'Recovery-2026' }, tok);
  assert.match(await code(api.dispatch('exportData', {}, tok)), /только под паролем/);
  const enc = await api.dispatch('exportData', { password: 'Backup-2026' }, tok);
  assert.ok(enc.encrypted && enc.filename.endsWith('.whbak') && !enc.json.includes('ivanov'));

  const dir2 = tmp();
  const other = mk(dir2);
  t.after(() => other.close());
  const tok2 = (await other.dispatch('saveUser', { user: { login: 'boss', role: 'admin', password: 'Boss-12345' } })).token;
  assert.match(await code(other.dispatch('importBackup', { text: enc.json, password: 'wrong-pass-1' }, tok2)), /Неверный пароль/);
  const r = await other.dispatch('importBackup', { base64: Buffer.from(enc.json).toString('base64'), password: 'Backup-2026' }, tok2);
  assert.ok(r.encrypted && r.events > 5000);
  assert.strictEqual((await other.dispatch('getDashboard', {}, tok2)).stats.incidents, api.getDashboard().stats.incidents);
  assert.deepStrictEqual((await other.dispatch('listUsers', {}, tok2)).users.map((u) => u.login), ['boss'], 'пользователи остались текущими');
  assert.ok((await other.dispatch('listAudit', {}, tok2)).some((a) => a.action === 'importBackup'));
});

test('отключение входа: только администратор, слово и пароль, данные и журнал сохраняются, после перезапуска — без пароля', async (t) => {
  const dir = tmp();
  let api = mk(dir);
  t.after(() => api.close());
  api.loadDemo();
  const first = await api.dispatch('saveUser', { user: { login: 'admin', role: 'admin', password: 'Admin-1234' } });
  const adm = first.token;
  await api.dispatch('saveUser', { user: { login: 'admin2', role: 'admin', windows: 'CORP\\ivanov' } }, adm);
  await api.dispatch('saveUser', { user: { login: 'petrov', role: 'analyst', password: 'Analyst-123' } }, adm);
  const an = (await api.dispatch('login', { login: 'petrov', password: 'Analyst-123' })).token;
  const events = api.getState().counts.events;

  assert.strictEqual(await code(api.dispatch('disableLogin', { confirm: 'ОТКЛЮЧИТЬ', password: 'Analyst-123' }, an)), 'FORBIDDEN');
  assert.match(await code(api.dispatch('disableLogin', { confirm: 'да', password: 'Admin-1234' }, adm)), /ОТКЛЮЧИТЬ/);
  assert.strictEqual(await code(api.dispatch('disableLogin', { confirm: 'ОТКЛЮЧИТЬ', password: 'неверный' }, adm)), 'BAD_LOGIN');
  assert.strictEqual((await api.dispatch('authStatus', {}, adm)).mode, 'login');

  const r = await api.dispatch('disableLogin', { confirm: 'ОТКЛЮЧИТЬ', password: 'Admin-1234' }, adm);
  assert.strictEqual(r.removed, 3);
  const st = await api.dispatch('authStatus', {}, null);
  assert.strictEqual(st.mode, 'open');
  assert.strictEqual(st.user.role, 'admin');
  assert.strictEqual(api.getState().counts.events, events, 'данные не тронуты');
  assert.ok(api.listAudit().some((a) => /Вход ОТКЛЮЧЁН/.test(a.details || a.text || JSON.stringify(a))), 'запись в журнале');
  assert.match(await code(api.dispatch('disableLogin', { confirm: 'ОТКЛЮЧИТЬ' }, null)), /и так не настроен/);

  api.close();
  api = mk(dir);
  assert.strictEqual((await api.dispatch('authStatus', {}, null)).mode, 'open', 'после перезапуска вход не требуется');
  assert.strictEqual(api.listUsers().users.length, 0);

  // Администратор, вошедший под учётной записью Windows без пароля, отключает вход без пароля
  const f2 = await api.dispatch('saveUser', { user: { login: 'winadm', role: 'admin', windows: 'CORP\\ivanov' } });
  assert.ok(f2.token);
  await api.dispatch('saveUser', { user: { login: 'admin3', role: 'admin', password: 'Admin-1234' } }, f2.token);
  const w = (await api.dispatch('loginWindows', {})).token;
  assert.strictEqual((await api.dispatch('disableLogin', { confirm: 'ОТКЛЮЧИТЬ' }, w)).removed, 2);
});
