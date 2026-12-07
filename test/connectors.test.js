'use strict';
/** Тесты v0.2.0: PDF, логи прокси, отпечатки БД, IMAP-коннектор, входящая почта, журнал аналитика. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');

const { makePdf } = require('./helpers/make-pdf');
const { extractPdf } = require('../src/core/pdf');
const { extractText } = require('../src/core/extract');
const { parseWebLog, detectWebLog } = require('../src/core/weblogs');
const { makeDbPrint, matchDbPrints } = require('../src/core/dbprint');
const { importFiles } = require('../src/core/importers');
const { ImapClient } = require('../src/core/imap');
const { createApi } = require('../src/core/api');
const { defaultPolicy } = require('../src/core/defaults');
const engine = require('../src/core/engine');

const SAMPLES = path.join(__dirname, '..', 'samples');
const policy = defaultPolicy();

test('PDF: Identity-H + ToUnicode (кириллица), Differences/afii, ObjStm', () => {
  for (const objStm of [false, true]) {
    const pdf = makePdf('Себестоимость и маржа: коммерческая тайна', 'откат в конверте', { objStm });
    const r = extractPdf(pdf);
    assert.strictEqual(r.pages, 2);
    assert.ok(r.text.includes('Себестоимость и маржа: коммерческая тайна'), r.text);
    assert.ok(r.text.includes('откат в конверте'), r.text);
  }
  const viaExtract = extractText('doc.pdf', makePdf('Прайс для дилеров', 'тест'));
  assert.strictEqual(viaExtract.supported, true);
  assert.ok(viaExtract.text.includes('Прайс для дилеров'));
});

test('PDF: зашифрованный документ помечается', () => {
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R /Encrypt 5 0 R >>\n%%EOF\n', 'latin1');
  assert.strictEqual(extractPdf(pdf).encrypted, true);
});

test('логи прокси: Squid, W3C, Apache; агрегирование и загрузки', () => {
  const squid = fs.readFileSync(path.join(SAMPLES, 'squid-access.log'), 'utf8');
  assert.strictEqual(detectWebLog(squid), 'squid');
  const r1 = parseWebLog(squid, policy);
  assert.strictEqual(r1.events.length, 4, 'два CONNECT к rabota.by в одном часе агрегируются, 407 отбрасывается');
  const rab = r1.events.find((e) => e.url.includes('rabota.by'));
  assert.strictEqual(rab.hits, 2);
  const up = r1.events.find((e) => e.user === 'kozlov');
  assert.strictEqual(up.action, 'upload', 'POST на облако = загрузка; DOMAIN\\login → login');

  const w3c = fs.readFileSync(path.join(SAMPLES, 'w3c-proxy.log'), 'utf8');
  const r2 = parseWebLog(w3c, policy);
  assert.strictEqual(r2.format, 'w3c');
  const drive = r2.events.find((e) => e.action === 'upload');
  assert.strictEqual(drive.hits, 2);
  assert.strictEqual(drive.bytes, 5242880 + 3145728, 'объём загрузки берётся из cs-bytes');

  const apache = '10.0.0.5 - petrov [20/Nov/2026:13:55:36 +0300] "GET http://hh.ru/vacancy/1 HTTP/1.1" 200 2326 "-" "Mozilla"\n' +
    '10.0.0.5 - petrov [20/Nov/2026:13:58:00 +0300] "POST https://mega.nz/upload HTTP/1.1" 200 120 "-" "Mozilla"\n';
  const r3 = parseWebLog(apache, policy);
  assert.strictEqual(r3.format, 'apache');
  assert.deepStrictEqual(r3.events.map((e) => e.action).sort(), ['upload', 'visit']);
});

test('логи прокси через importFiles и сопоставление IP → сотрудник', () => {
  const files = [{ name: 'squid-access.log', base64: fs.readFileSync(path.join(SAMPLES, 'squid-access.log')).toString('base64') }];
  const imp = importFiles(files, policy);
  assert.deepStrictEqual(imp.errors, []);
  const data = {
    policy,
    employees: [{ login: 'ivanov', name: 'Иванов', department: 'Продажи', emails: ['ivanov@watchco.by'] },
      { login: 'kozlov', name: 'Козлов', department: 'Продажи', emails: [] },
      { login: 'morozov', name: 'Морозов', department: 'Логистика', ips: ['10.0.0.31'] }],
    events: imp.events, counterparties: [], deals: [], fingerprints: [], incidentStatus: {},
  };
  const r = engine.run(data);
  const comp = r.incidents.find((i) => i.rule === 'COMPETITOR_WEB');
  assert.ok(comp, 'посещение сайта конкурента');
  assert.strictEqual(comp.user, 'morozov', 'анонимная запись прокси привязана к сотруднику по IP');
  assert.ok(r.incidents.some((i) => i.rule === 'JOB_SITE' && i.user === 'ivanov'));
  assert.ok(r.incidents.some((i) => i.rule === 'CLOUD_UPLOAD' && i.user === 'kozlov'));
});

test('отпечатки БД: фрагмент выгрузки находится, текст базы не хранится', () => {
  const rows = [];
  for (let i = 1; i <= 30; i++) rows.push({ company: `ООО Ромашка ${i}`, director: `Сидоренко Пётр ${i}`, email: `info${i}@romashka${i}.by`, phone: `+375 29 55${String(i).padStart(2, '0')}-00-11`, unp: String(190000000 + i) });
  const p = makeDbPrint('Клиенты', rows);
  const json = JSON.stringify(p);
  assert.ok(!json.includes('romashka') && !json.includes('Ромашка'), 'в отпечатке нет исходного текста');
  const leak = 'вот контакты: info3@romashka3.by, тел +375 29 5507-00-11; ещё УНП 190000012 и ООО Ромашка 25';
  const m = matchDbPrints(leak, [p], 3);
  assert.strictEqual(m.length, 1);
  assert.ok(m[0].rowsMatched >= 3);
  assert.strictEqual(matchDbPrints('одна строка info3@romashka3.by', [p], 3).length, 0, 'одной записи мало');
  assert.strictEqual(matchDbPrints('Обычное письмо про ромашки и Петра', [p], 3).length, 0);
});

/** Фейковый IMAP-сервер для тестов коннектора. */
function fakeImap(messages, { user = 'journal', pass = 'p@ss"w' } = {}) {
  const server = net.createServer((sock) => {
    sock.write('* OK FakeIMAP ready\r\n');
    let buf = '';
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        const [tag, ...rest] = line.split(' ');
        const cmd = rest.join(' ');
        if (/^LOGIN /i.test(cmd)) {
          const expected = `LOGIN "${user}" "${pass.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
          sock.write(cmd === expected ? `${tag} OK LOGIN completed\r\n` : `${tag} NO bad credentials\r\n`);
        } else if (/^EXAMINE/i.test(cmd)) {
          sock.write(`* ${messages.length} EXISTS\r\n* OK [UIDVALIDITY 777] ok\r\n* OK [UIDNEXT ${messages.length + 1}] ok\r\n${tag} OK [READ-ONLY] EXAMINE completed\r\n`);
        } else if (/^UID SEARCH UID (\d+):\*/i.test(cmd)) {
          const from = +cmd.match(/UID (\d+):/)[1];
          const uids = messages.map((_, k) => k + 1).filter((u) => u >= from);
          if (!uids.length && messages.length) uids.push(messages.length); // как реальные серверы: n:* возвращает последний
          sock.write(`* SEARCH ${uids.join(' ')}\r\n${tag} OK SEARCH completed\r\n`);
        } else if (/^UID FETCH ([\d,]+)/i.test(cmd)) {
          const uids = cmd.match(/FETCH ([\d,]+)/)[1].split(',').map(Number);
          for (const u of uids) {
            const raw = Buffer.from(messages[u - 1], 'utf8');
            sock.write(`* ${u} FETCH (UID ${u} BODY[] {${raw.length}}\r\n`);
            sock.write(raw);
            sock.write(')\r\n');
          }
          sock.write(`${tag} OK FETCH completed\r\n`);
        } else if (/^LOGOUT/i.test(cmd)) {
          sock.write(`* BYE\r\n${tag} OK LOGOUT completed\r\n`); sock.end();
        } else sock.write(`${tag} BAD unknown\r\n`);
      }
    });
    sock.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const mail = (n, from, to, subject, body) => `Message-ID: <msg${n}@test>\r\nFrom: ${from}\r\nTo: ${to}\r\nSubject: ${subject}\r\nDate: Fri, 20 Nov 2026 1${n}:00:00 +0300\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}\r\n`;

test('IMAP-клиент: вход, EXAMINE, поиск, FETCH литералов', async (t) => {
  const msgs = [mail(1, 'a@x.by', 'b@y.by', 'Тест', 'Привет, мир')];
  const srv = await fakeImap(msgs);
  t.after(() => srv.close());
  const cli = new ImapClient({ host: '127.0.0.1', port: srv.address().port, security: 'none', user: 'journal', password: 'p@ss"w' });
  await cli.connect();
  await cli.login();
  const info = await cli.select('INBOX');
  assert.strictEqual(info.exists, 1);
  assert.strictEqual(info.uidValidity, 777);
  assert.deepStrictEqual(await cli.searchUidsAfter(0), [1]);
  assert.deepStrictEqual(await cli.searchUidsAfter(1), [], 'n:* с последним UID не возвращает повтор');
  const got = await cli.fetchRaw([1]);
  assert.ok(got[0].raw.toString('utf8').includes('Привет, мир'));
  await cli.logout();
  const bad = new ImapClient({ host: '127.0.0.1', port: srv.address().port, security: 'none', user: 'journal', password: 'wrong' });
  await bad.connect();
  await assert.rejects(bad.login(), /bad credentials/);
  await bad.logout();
});

test('API: IMAP-синхронизация инкрементальная, входящие письма, пароль не хранится открыто, журнал аналитика', async (t) => {
  const msgs = [
    mail(1, 'ivanov@watchco.by', 'ivanov.a.private@gmail.com', 'для себя', 'Клиентская база, конфиденциально, прайс'),
    mail(2, 'hr@konkurent-plus.by', 'ivanov@watchco.by', 'Вакансия', 'Приглашаем на собеседование, оффер лучше'),
  ];
  const srv = await fakeImap(msgs);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-imap-'));
  const api = createApi(dir, { actor: 'tester' });
  t.after(() => { srv.close(); api.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await api.importFiles({ files: [{ name: 'emp.csv', text: 'login;name;department;emails\nivanov;Иванов Алексей;Продажи;ivanov@watchco.by\n' }] });
  api.saveImapSettings({ settings: { host: '127.0.0.1', port: srv.address().port, security: 'none', user: 'journal', password: 'p@ss"w', mailbox: 'INBOX' } });
  const raw = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f)).toString('latin1')).join('\n');
  assert.ok(raw.length > 0);
  assert.ok(!raw.includes('p@ss'), 'пароль не хранится в открытом виде (ни в БД, ни в WAL)');
  assert.strictEqual(api.getConnectors().imap.hasPassword, true);
  const probe = await api.imapTest({});
  assert.strictEqual(probe.ok, true);
  const s1 = await api.imapSync({});
  assert.deepStrictEqual([s1.fetched, s1.added], [2, 2]);
  const s2 = await api.imapSync({});
  assert.deepStrictEqual([s2.fetched, s2.added], [0, 0], 'повторная синхронизация не дублирует');
  msgs.push(mail(3, 'ivanov@watchco.by', 'd.orlov@konkurent-plus.by', 'прайс', 'Себестоимость и маржа — коммерческая тайна'));
  const s3 = await api.imapSync({});
  assert.deepStrictEqual([s3.fetched, s3.added], [1, 1]);
  const inc = api.listIncidents({ user: 'ivanov' }).items.map((i) => i.rule);
  assert.ok(inc.includes('SECRET_TO_PERSONAL'));
  assert.ok(inc.includes('COMPETITOR_INBOUND'), 'входящее письмо конкурента привязано к получателю');
  assert.ok(inc.includes('COMPETITOR_CONTACT'));
  const audit = api.listAudit({});
  assert.ok(audit.some((a) => a.action === 'imapSync' && a.actor === 'tester'));
  assert.ok(audit.some((a) => a.action === 'saveImapSettings'));
  assert.ok(!JSON.stringify(audit).includes('p@ss'), 'пароль не попадает в журнал');
});

test('API: защищаемая база через CSV и журнал действий по вердикту', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-db-'));
  const api = createApi(dir, { actor: 'analyst1' });
  api.loadDemo();
  const before = api.listDbPrints().length;
  const csv = 'name;email;phone\nАльфа Плюс;a@alpha.by;+375291112233\nБета Строй;b@beta.by;+375292223344\nГамма Торг;g@gamma.by;+375293334455\n';
  const r = api.addDbPrint({ name: 'Дилеры.csv', text: csv });
  assert.strictEqual(r.rows, 3);
  assert.strictEqual(api.listDbPrints().length, before + 1);
  const t = api.testText({ text: 'a@alpha.by b@beta.by +375 29 333-44-55' });
  assert.strictEqual(t.dbMatches[0].name, 'Дилеры');
  const inc = api.listIncidents({ rule: 'DB_LEAK' }).items[0];
  assert.ok(inc, 'в демо есть DB_LEAK');
  api.setStatus({ id: inc.id, status: 'confirmed', comment: 'проверено' });
  const a = api.listAudit({ limit: 5 });
  assert.strictEqual(a[0].action, 'setStatus');
  assert.strictEqual(a[0].actor, 'analyst1');
  api.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('журнальный отчёт Exchange (X-MS-Journal-Report): разбирается оригинал, скрытые копии из конверта', async (t) => {
  const { parseEml } = require('../src/core/importers');
  const raw = fs.readFileSync(path.join(__dirname, '..', 'samples', 'exchange-journal-report.eml')).toString('latin1');
  const e = parseEml(raw);
  assert.strictEqual(e.from, 'petrov@watchco.by', 'отправитель — автор письма, а не MicrosoftExchange…@');
  assert.ok(e.to.includes('petrov.home@gmail.com'), 'Bcc виден только в конверте журнала');
  assert.ok(e.to.includes('kozlov@watchco.by'), 'участник рассылки (Expanded)');
  assert.ok(!e.to.includes('journal@watchco.by'));
  assert.strictEqual(e.subject, 'Себестоимость по объекту');
  assert.strictEqual(e.messageId, 'a1b2c3@mail.watchco.by', 'дедупликация по Message-ID оригинала');
  assert.ok(/строго конфиденциально/.test(e.text));
  // Обычное письмо с пересланным .eml-вложением не разворачивается
  const fwd = parseEml('From: a@watchco.by\r\nTo: b@watchco.by\r\nSubject: fwd\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nсм. вложение\r\n--b\r\nContent-Type: message/rfc822; name="orig.eml"\r\nContent-Disposition: attachment; filename="orig.eml"\r\n\r\nFrom: x@y.by\r\nSubject: inner\r\n\r\nhello\r\n--b--\r\n');
  assert.strictEqual(fwd.from, 'a@watchco.by');
  assert.strictEqual(fwd.attachments.length, 1);
  // Через API: инцидент на сотрудника-автора
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-jr-'));
  const api = createApi(dir, { actor: 'tester' });
  t.after(() => { api.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await api.importFiles({ files: [{ name: 'emp.csv', text: 'login;name;department;emails\npetrov;Петров Пётр;Закупки;petrov@watchco.by\nsidorova;Сидорова Анна;Продажи;sidorova@watchco.by\n' }] });
  await api.importFiles({ files: [{ name: 'journal.eml', text: raw }] });
  const inc = api.listIncidents({ user: 'petrov' }).items.map((i) => i.rule);
  assert.ok(inc.includes('SECRET_TO_PERSONAL'), JSON.stringify(inc));
});
