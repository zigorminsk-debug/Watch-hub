'use strict';
/** Тесты v0.4.0: LDAP/AD-синхронизация, режим Windows (ADSI), импорт из 1С, слияние справочников. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');

const { encodeFilter, parseFilter, escapeFilterValue, ber } = require('../src/core/ldap');
const directory = require('../src/core/directory');
const { parseOneC, readXlsxRows, excelDate } = require('../src/core/onec');
const { mergeEmployees, orgKey, nameKey } = require('../src/core/merge');
const { createApi } = require('../src/core/api');
const { makeXlsx } = require('./helpers/make-zip');

const SAMPLES = path.join(__dirname, '..', 'samples');
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const hex = (b) => b.toString('hex');

test('LDAP: кодирование фильтров RFC 4515 (BER)', () => {
  assert.strictEqual(hex(encodeFilter('(cn=a)')), 'a3070402636e040161');
  assert.strictEqual(hex(encodeFilter('(objectClass=*)')), '870b' + Buffer.from('objectClass').toString('hex'));
  const ext = encodeFilter('(userAccountControl:1.2.840.113556.1.4.803:=2)');
  assert.strictEqual(ext[0], 0xa9);
  assert.ok(ext.includes(Buffer.from('1.2.840.113556.1.4.803')) && ext.includes(Buffer.from('userAccountControl')));
  assert.strictEqual(hex(encodeFilter('(cn=ab*cd*ef)')), 'a4120402636e300c8002616281026364820265 66'.replace(/ /g, ''));
  assert.deepStrictEqual(parseFilter('(cn=a\\2ab)').value, Buffer.from('a*b'));
  assert.strictEqual(escapeFilterValue('a*(b)\\'), 'a\\2a\\28b\\29\\5c');
  const f = parseFilter('(&(objectCategory=person)(objectClass=user)(!(userAccountControl:1.2.840.113556.1.4.803:=2)))');
  assert.strictEqual(f.type, 'and');
  assert.strictEqual(f.list[2].type, 'not');
  assert.throws(() => parseFilter('(cn=a'), /ожидалась/);
});

test('AD: преобразование атрибутов (GUID, FILETIME, UAC, proxyAddresses, manager)', () => {
  const guid = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
  assert.strictEqual(directory.guidToString(guid), '33221100-5544-7766-8899-aabbccddeeff');
  assert.strictEqual(directory.fileTimeToDate('0'), null);
  assert.strictEqual(directory.fileTimeToDate('9223372036854775807'), null);
  assert.strictEqual(directory.fileTimeToDate('133801632000000000').toISOString(), '2025-01-01T00:00:00.000Z');
  const emps = directory.entriesToEmployees([
    { dn: 'CN=Boss,OU=U,DC=x', attrs: { samaccountname: ['Boss'], displayname: ['Начальник'], useraccountcontrol: ['512'] } },
    { dn: 'CN=A,OU=U,DC=x', attrs: { samaccountname: ['A.User'], proxyaddresses: ['SMTP:a@x.by', 'smtp:alias@x.by', 'X500:/o=x'], mail: ['a@x.by'], useraccountcontrol: ['514'], manager: ['cn=boss,ou=u,dc=x'] } },
    { dn: 'CN=PC01,OU=C,DC=x', attrs: { samaccountname: ['PC01$'] } },
  ]);
  assert.strictEqual(emps.length, 2, 'компьютерные учётки отброшены');
  const a = emps.find((e) => e.login === 'a.user');
  assert.deepStrictEqual(a.emails, ['a@x.by', 'alias@x.by']);
  assert.strictEqual(a.status, 'dismissal', 'UAC 514 = отключена');
  assert.strictEqual(a.manager, 'boss');
});

// ---------------------------------------------------------------------
// Фейковый LDAP-сервер (AD-подобный, постраничная выдача по 2 записи)
// ---------------------------------------------------------------------
const FT = (iso) => String((BigInt(Date.parse(iso)) + 11644473600000n) * 10000n);
const AD = [
  ['CN=Лебедев Игорь,OU=Users,DC=watchco,DC=local', { sAMAccountName: 'lebedev', displayName: 'Лебедев Игорь', department: 'Продажи', title: 'Руководитель отдела', userAccountControl: '512' }],
  ['CN=Иванов Алексей,OU=Users,DC=watchco,DC=local', { sAMAccountName: 'ivanov', displayName: 'Иванов Алексей Петрович', department: 'Отдел продаж', title: 'Менеджер', mail: 'ivanov@watchco.by',
    proxyAddresses: ['SMTP:ivanov@watchco.by', 'smtp:a.ivanov@watchco.by'], userAccountControl: '512', manager: 'CN=Лебедев Игорь,OU=Users,DC=watchco,DC=local',
    objectGUID: Buffer.from('00112233445566778899aabbccddeeff', 'hex'), telephoneNumber: '+375 29 111-22-33' }],
  ['CN=Петров Сергей,OU=Users,DC=watchco,DC=local', { sAMAccountName: 'petrov', displayName: 'Петров Сергей', userAccountControl: '514' }],
  ['CN=Козлов Дмитрий,OU=Users,DC=watchco,DC=local', { sAMAccountName: 'kozlov', displayName: 'Козлов Дмитрий', userAccountControl: '512', accountExpires: FT('2026-01-01T00:00:00Z') }],
  ['CN=Сергеев Олег,OU=Users,DC=watchco,DC=local', { sAMAccountName: 'sergeev', displayName: 'Сергеев Олег', department: 'Склад', employeeID: '0042', userAccountControl: '512' }],
  ['CN=PC01,OU=Computers,DC=watchco,DC=local', { sAMAccountName: 'PC01$', userAccountControl: '4096' }],
];

function fakeLdap({ user = 'svc@watchco.local', pass = 'S3cr(e)t', pageSize = 2 } = {}) {
  const { tlv, encInt, str, seq, readTlv, children, decInt, PAGED_OID } = ber;
  const seen = { searches: [], binds: 0 };
  const result = (tag, code, msg) => seq([encInt(0x0a, code), str(''), str(msg || '')], tag);
  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        const t = readTlv(buf, 0);
        if (!t) break;
        buf = buf.slice(t.next);
        const parts = children(t.value);
        const id = decInt(parts[0].value);
        const op = parts[1];
        const reply = (o, controls) => sock.write(seq([encInt(0x02, id), o, ...(controls ? [seq(controls, 0xa0)] : [])]));
        if (op.tag === 0x60) {
          const [, name, auth] = children(op.value);
          seen.binds++;
          const ok = name.value.toString() === user && auth.value.toString() === pass;
          reply(result(0x61, ok ? 0 : 49, ok ? '' : '80090308: LdapErr: DSID-0C09044E, comment: AcceptSecurityContext error, data 52e'));
        } else if (op.tag === 0x63) {
          const f = children(op.value);
          let cookie = 0;
          const ctl = parts[2] ? children(parts[2].value).map((c) => children(c.value)) : [];
          const paged = ctl.find((c) => c[0].value.toString() === PAGED_OID);
          if (paged) { const pv = children(readTlv(paged[paged.length - 1].value, 0).value); cookie = pv[1].value.length ? Number(pv[1].value.toString()) : 0; }
          seen.searches.push({ base: f[0].value.toString(), scope: decInt(f[1].value), filter: Buffer.from(f[6].raw || encodeFilterRaw(f[6])), attrs: children(f[7].value).map((a) => a.value.toString()), cookie });
          const page = AD.slice(cookie, cookie + pageSize);
          for (const [dn, attrs] of page) {
            reply(seq([str(dn), seq(Object.entries(attrs).map(([k, v]) => seq([str(k), seq((Array.isArray(v) ? v : [v]).map((x) => str(x)), 0x31)])))], 0x64));
          }
          const next = cookie + pageSize < AD.length ? String(cookie + pageSize) : '';
          reply(result(0x65, 0), [seq([str(PAGED_OID), str(seq([encInt(0x02, 0), str(next)]))])]);
        } else if (op.tag === 0x42) {
          sock.end();
        }
      }
    });
    sock.on('error', () => {});
  });
  const encodeFilterRaw = (t) => Buffer.concat([Buffer.from([t.tag]), (() => { const l = t.len; return l < 128 ? Buffer.from([l]) : l < 256 ? Buffer.from([0x81, l]) : Buffer.from([0x82, l >> 8, l & 255]); })(), t.value]);
  void tlv;
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, port: server.address().port })));
}

test('AD по LDAP: постраничная синхронизация, слияние без потери ручных данных, увольнения', async (t) => {
  const { server, seen, port } = await fakeLdap();
  const dir = tmp('wh-ad-');
  const api = createApi(dir, { actor: 'tester' });
  t.after(() => { server.close(); api.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await api.importFiles({ files: [{ name: 'emp.csv', text: 'login;name;department;status;emails;personalEmails;adDn\n' +
    'ivanov;Иванов Алексей;Продажи;notice;ivanov@watchco.by;ivanov.private@gmail.com;\n' +
    'petrov;Петров Сергей;Снабжение;active;;;\nkozlov;Козлов Дмитрий;Продажи;active;;;\nlebedev;Лебедев Игорь;Продажи;active;;;\n' +
    'smirnov;Смирнов Артём;ИТ;active;;;CN=Смирнов Артём,OU=Users,DC=watchco,DC=local\n' +
    'external;Подрядчик;—;active;;;CN=Подрядчик,OU=Partners,DC=other,DC=local\n' }] });
  api.saveDirectorySettings({ settings: { mode: 'ldap', url: `ldap://127.0.0.1:${port}`, security: 'none', bindDn: 'svc@watchco.local', password: 'S3cr(e)t', baseDn: 'OU=Users,DC=watchco,DC=local' } });
  const raw = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f)).toString('latin1')).join('');
  assert.ok(!raw.includes('S3cr(e)t'), 'пароль каталога не хранится открыто');

  const probe = await api.directoryTest({});
  assert.strictEqual(probe.entries, 6);
  assert.strictEqual(probe.employees, 5);
  assert.strictEqual(seen.searches.length, 3, 'три страницы по 2 записи (Paged Results)');
  assert.deepStrictEqual(seen.searches.map((s) => s.cookie), [0, 2, 4]);
  assert.strictEqual(seen.searches[0].base, 'OU=Users,DC=watchco,DC=local');
  assert.strictEqual(seen.searches[0].scope, 2);
  assert.strictEqual(hex(seen.searches[0].filter), hex(encodeFilter(directory.DEFAULT_FILTER_AD)));
  assert.ok(seen.searches[0].attrs.includes('sAMAccountName') && seen.searches[0].attrs.includes('proxyAddresses'));

  const r = await api.directorySync();
  assert.deepStrictEqual({ added: r.added, dismissed: r.dismissed }, { added: 1, dismissed: 3 });
  const E = Object.fromEntries(api.listEmployees().map((e) => [e.login, e]));
  assert.strictEqual(E.ivanov.status, 'notice', 'ручной статус «увольняется» не сброшен каталогом');
  assert.strictEqual(E.ivanov.department, 'Отдел продаж');
  assert.deepStrictEqual(E.ivanov.emails, ['ivanov@watchco.by', 'a.ivanov@watchco.by']);
  assert.deepStrictEqual(E.ivanov.personalEmails, ['ivanov.private@gmail.com'], 'ручные поля сохранены');
  assert.strictEqual(E.ivanov.manager, 'lebedev');
  assert.strictEqual(E.ivanov.adGuid, '33221100-5544-7766-8899-aabbccddeeff');
  assert.strictEqual(E.petrov.status, 'dismissal', 'отключённая учётка');
  assert.strictEqual(E.kozlov.status, 'dismissal', 'истёкший срок действия');
  assert.strictEqual(E.smirnov.status, 'dismissal', 'пропала из каталога');
  assert.match(E.smirnov.statusNote, /не найдена/);
  assert.strictEqual(E.external.status, 'active', 'записи из другого DN не трогаем');
  assert.strictEqual(E.sergeev.tabNumber, '0042');

  api.getDashboard();
  const again = await api.directorySync();
  assert.strictEqual(again.updated + again.added, 0, 'повторная синхронизация без изменений');
  assert.strictEqual(api.getStats().analyzed, 0, 'кеш анализа не сброшен');
  assert.ok(api.listAudit({}).some((a) => a.action === 'directorySync'));

  api.saveDirectorySettings({ settings: { password: 'wrong' } });
  await assert.rejects(api.directoryTest({}), /вход отклонён \(49 invalidCredentials\)/);
  assert.ok(api.getConnectors().directory.hasPassword);
});

test('AD в режиме Windows (ADSI через PowerShell): разбор вывода и ошибок', async () => {
  let call;
  const runner = (cmd, args, opts, cb) => {
    call = { cmd, args, opts };
    const script = Buffer.from(args[args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');
    assert.ok(script.includes('DirectorySearcher'));
    if (opts.env.WH_BASE === 'OU=Bad') return cb(null, JSON.stringify({ ok: false, error: 'The specified domain either does not exist or could not be contacted.' }), '');
    // PowerShell отдаёт одиночный объект вместо массива, если запись одна
    cb(null, '\uFEFF' + JSON.stringify({ ok: true, entries: { dn: 'CN=Иванов,OU=U,DC=x', attrs: { samaccountname: 'Ivanov', displayname: 'Иванов Алексей', useraccountcontrol: '512', mail: ['ivanov@x.by'] } } }), '');
  };
  const dir = tmp('wh-adsi-');
  const api = createApi(dir, { execFile: runner });
  api.saveDirectorySettings({ settings: { mode: 'windows', baseDn: 'OU=U,DC=x' } });
  const r = await api.directoryTest({});
  assert.strictEqual(call.cmd, 'powershell.exe');
  assert.ok(call.args.includes('-NonInteractive'));
  assert.strictEqual(call.opts.env.WH_FILTER, directory.DEFAULT_FILTER_AD);
  assert.strictEqual(r.employees, 1);
  assert.strictEqual(r.sample[0].login, 'ivanov');
  api.saveDirectorySettings({ settings: { baseDn: 'OU=Bad' } });
  await assert.rejects(api.directorySync(), /domain either does not exist/);
  assert.match(api.getConnectors().directory.lastResult.error, /domain/);
  api.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('1С: XLSX-отчёт с заголовком не в первой строке, даты и числа', () => {
  const buf = makeXlsx([
    ['Поступление товаров и услуг'],
    ['Период: ноябрь 2026'],
    [],
    ['Дата', 'Номер', 'Контрагент', 'Номенклатура', 'Количество', 'Цена', 'Сумма', 'Ответственный'],
    [{ date: 46329 }, '0000-000201', 'ООО "СтройПоставка"', 'Профнастил С8', 1000, 31.5, 31500, 'Петров Сергей Николаевич'],
    ['Итого', '', '', '', '', '', 31500, ''],
  ]);
  const rows = readXlsxRows(buf);
  assert.strictEqual(rows[4][0], excelDate(46329));
  const r = parseOneC('Поступления.xlsx', buf);
  assert.strictEqual(r.kind, 'deals');
  assert.strictEqual(r.headerRow, 4);
  assert.strictEqual(r.deals.length, 1, 'строка «Итого» пропущена');
  assert.deepStrictEqual({ ...r.deals[0], id: undefined }, { id: undefined, doc: '0000-000201', date: excelDate(46329), supplier: 'ООО "СтройПоставка"', item: 'Профнастил С8', qty: '1000', price: '31.5', amount: '31500', manager: 'Петров Сергей Николаевич' });
});

test('1С: CSV-выгрузки и CommerceML → справочники и закупки; новая аффилированность', async () => {
  const dir = tmp('wh-1c-');
  const api = createApi(dir);
  api.loadDemo();
  const files = ['1c-sotrudniki.csv', '1c-kontragenty.csv', '1c-postupleniya.csv', '1c-commerceml.xml'].map((n) => ({ name: n, base64: fs.readFileSync(path.join(SAMPLES, n)).toString('base64') }));
  const r = await api.importFiles({ files });
  assert.deepStrictEqual(r.errors, []);
  assert.ok(r.stats.some((s) => s.includes('Новиков Пётр Ильич')), 'несопоставленный сотрудник указан');
  const E = Object.fromEntries(api.listEmployees().map((e) => [e.login, e]));
  assert.strictEqual(E.ivanov.tabNumber, '0001', 'сопоставлен по ФИО (фамилия + инициал)');
  assert.strictEqual(E.ivanov.status, 'notice', 'ручной статус сохранён');
  assert.strictEqual(E.titova.status, 'dismissal', '«Уволен» из 1С');
  assert.strictEqual(E.petrov.hiredAt, '2022-01-10');
  const { counterparties, deals } = api.listCounterparties();
  assert.strictEqual(counterparties.filter((c) => orgKey(c.name) === 'стройпоставка').length, 1, 'дубликат контрагента не создан');
  assert.ok(counterparties.find((c) => c.name === 'ООО "Альфа-Снаб"'));
  const d1 = deals.find((d) => d.id === '1C-0000-000101-1');
  assert.strictEqual(d1.manager, 'petrov');
  assert.strictEqual(d1.supplier, 'ООО «СтройПоставка»', 'поставщик приведён к названию из справочника');
  const cml = deals.find((d) => d.id === '1C-ЗП-0045-1');
  assert.deepStrictEqual([cml.manager, cml.supplier, cml.price], ['belova', 'ЧУП «ТрансЛогик»', '1400']);
  const aff = api.listFindings().findings.filter((f) => f.type === 'AFFILIATION');
  assert.ok(aff.some((f) => f.users[0] === 'kozlov' && f.counterparty === 'ООО "Альфа-Снаб"'), 'телефон 8 (029) … совпал с +375 29 …');
  api.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('слияние: ключи ФИО/организаций, режим замены списков, ручной статус', () => {
  assert.strictEqual(nameKey('Фёдоров  Павел Иванович'), 'федоров п и');
  assert.strictEqual(orgKey('Общество с ограниченной ответственностью «Альфа-Снаб»'), orgKey('ООО "Альфа-Снаб"'));
  const list = [{ login: 'a', name: 'Аров Пётр', emails: ['a@x.by', 'old@x.by'], status: 'probation' }];
  let st = mergeEmployees(list, [{ login: 'a', emails: ['a@x.by'], status: 'active' }], { source: 'file', owned: ['emails', 'status'], listMode: 'replace', statusAuthoritative: true });
  assert.deepStrictEqual(list[0].emails, ['a@x.by']);
  assert.strictEqual(list[0].status, 'active');
  list[0].status = 'probation';
  st = mergeEmployees(list, [{ login: 'a', emails: ['b@x.by'], status: 'active' }], { source: 'ad', owned: ['emails'] });
  assert.deepStrictEqual(list[0].emails, ['a@x.by', 'b@x.by']);
  assert.strictEqual(list[0].status, 'probation', 'каталог не сбрасывает ручной статус');
  st = mergeEmployees(list, [{ name: 'Аров П.', department: 'ИТ' }, { name: 'Неизвестный Н.' }], { source: '1c', owned: ['department'] });
  assert.strictEqual(list[0].department, 'ИТ');
  assert.deepStrictEqual(st.unmatched, ['Неизвестный Н.']);
});
