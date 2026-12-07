'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { analyzeText, luhn } = require('../src/core/content');
const { makeFingerprint, matchFingerprints } = require('../src/core/fingerprint');
const watermark = require('../src/core/watermark');
const { importFiles, parseEml } = require('../src/core/importers');
const { generateDemo } = require('../src/core/demo');
const engine = require('../src/core/engine');
const { defaultPolicy } = require('../src/core/defaults');
const { createApi } = require('../src/core/api');
const { extractText } = require('../src/core/extract');

const policy = defaultPolicy();
const SAMPLES = path.join(__dirname, '..', 'samples');

test('словари учитывают склонения и ё', () => {
  const r = analyzeText('Обсудим откаты и процент от сделки. Удали после прочтения! Прайсы во вложении, себестоимость тоже.', policy);
  assert.ok(r.categories.kickback, 'kickback');
  assert.ok(r.categories.conspiracy, 'conspiracy');
  assert.ok(r.categories.trade_secret, 'trade_secret');
  assert.ok(r.categories.trade_secret.hits.includes('прайс'));
});

test('нет ложного срабатывания на подстроке внутри слова', () => {
  const r = analyzeText('Распрайсовка не термин, а откатный механизм двери', policy);
  assert.ok(!r.categories.trade_secret, 'прайс внутри слова не должен ловиться');
});

test('номер карты с проверкой Луна', () => {
  assert.strictEqual(luhn('4111 1111 1111 1111'), true);
  assert.strictEqual(luhn('4111 1111 1111 1112'), false);
  const r = analyzeText('карта 4111 1111 1111 1111 и 1234 5678 9012 3456', policy);
  assert.strictEqual(r.objects.card.count, 1);
});

test('honeytoken обнаруживается', () => {
  const r = analyzeText('список: canary.client@watchco-test.by', policy);
  assert.strictEqual(r.honeytokens.length, 1);
});

test('цифровой отпечаток ловит фрагмент документа', () => {
  const doc = 'Себестоимость продукции в первом квартале составила сорок два рубля за единицу при отпускной цене шестьдесят рублей. Маржа по ключевым клиентам будет снижена до двадцати процентов в связи с ростом закупочных цен у основного поставщика металла.';
  const fp = makeFingerprint('Секрет', doc);
  const leak = 'Привет, вот что узнал: маржа по ключевым клиентам будет снижена до двадцати процентов в связи с ростом закупочных цен. Никому.';
  const m = matchFingerprints(leak, [fp], 0.3);
  assert.strictEqual(m.length, 1);
  assert.ok(m[0].similarity >= 0.3);
  assert.strictEqual(matchFingerprints('Совершенно посторонний текст о погоде в Минске и планах на выходные дни', [fp], 0.3).length, 0);
});

test('водяные знаки: zero-width и homoglyph кодируют и декодируют', () => {
  const text = 'Настоящий документ содержит сведения, составляющие коммерческую тайну организации. Распространение запрещено. Цены для дилеров первой категории снижаются на пятнадцать процентов при объёме закупки свыше пятисот квадратных метров в месяц.';
  const marked = watermark.embed(text, 12345);
  const dec = watermark.decode(marked);
  assert.strictEqual(dec.zeroWidth[0].code, 12345);
  assert.strictEqual(dec.homoglyph[0].code, 12345);
  // homoglyph переживает удаление невидимых символов
  const stripped = marked.replace(/[\u200B-\u200D\u2060]/g, '');
  assert.strictEqual(watermark.decode(stripped).zeroWidth.length, 0);
  assert.strictEqual(watermark.decode(stripped).homoglyph[0].code, 12345);
  // внешне текст не меняется
  assert.strictEqual(stripped.length, text.length);
  assert.deepStrictEqual(watermark.decode(text), { zeroWidth: [], homoglyph: [] });
});

test('импорт CSV (события, сотрудники, контрагенты, сделки) и EML', () => {
  const files = ['events.csv', 'employees.csv', 'counterparties.csv', 'deals.csv', 'sample-mail.eml']
    .map((n) => ({ name: n, base64: fs.readFileSync(path.join(SAMPLES, n)).toString('base64') }));
  const r = importFiles(files);
  assert.deepStrictEqual(r.errors, []);
  assert.strictEqual(r.events.length, 5);
  assert.strictEqual(r.employees.length, 3);
  assert.strictEqual(r.counterparties.length, 1);
  assert.strictEqual(r.deals.length, 2);
  const mail = r.events.find((e) => e.source === 'eml');
  assert.strictEqual(mail.subject, 'Прайс и себестоимость');
  assert.deepStrictEqual(mail.to, ['someone@konkurent-plus.by', 'ivanov.private@gmail.com']);
  assert.strictEqual(mail.attachments[0].name, 'clients.txt');
  assert.ok(mail.attachments[0].text.includes('Клиентская база'));
});

test('EML: quoted-printable и windows-1251', () => {
  const raw = 'From: a@x.by\r\nTo: b@gmail.com\r\nSubject: test\r\nContent-Type: text/plain; charset=windows-1251\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n=CE=F2=EA=E0=F2\r\n';
  const e = parseEml(raw);
  assert.strictEqual(e.text.trim(), 'Откат');
});

test('извлечение текста из docx (минимальный zip)', () => {
  // собираем docx вручную: zip с одним deflate-файлом word/document.xml
  const zlib = require('zlib');
  const xml = Buffer.from('<w:document><w:body><w:p><w:r><w:t>Коммерческая тайна</w:t></w:r></w:p></w:body></w:document>');
  const comp = zlib.deflateRawSync(xml);
  const name = Buffer.from('word/document.xml');
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8); local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(xml.length, 22); local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(8, 10); central.writeUInt32LE(comp.length, 20); central.writeUInt32LE(xml.length, 24); central.writeUInt16LE(name.length, 28); central.writeUInt32LE(0, 42);
  const cdStart = 30 + name.length + comp.length;
  const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10); eocd.writeUInt32LE(46 + name.length, 12); eocd.writeUInt32LE(cdStart, 16);
  const buf = Buffer.concat([local, name, comp, central, name, eocd]);
  const r = extractText('test.docx', buf);
  assert.strictEqual(r.supported, true);
  assert.ok(r.text.includes('Коммерческая тайна'));
});

test('демо-сценарии: все угрозы обнаружены', () => {
  const r = engine.run(generateDemo());
  const rules = new Set(r.incidents.map((i) => i.rule));
  for (const rule of ['HONEYTOKEN', 'FINGERPRINT', 'SECRET_TO_PERSONAL', 'MASS_PII', 'USB_COPY', 'CLOUD_UPLOAD', 'COMPETITOR_CONTACT', 'JOB_SITE', 'KICKBACK_LEXICON', 'CONSPIRACY_LEXICON', 'DISLOYALTY', 'ENCRYPTED_ARCHIVE']) {
    assert.ok(rules.has(rule), 'нет правила ' + rule);
  }
  const types = new Set(r.findings.map((f) => f.type));
  for (const t of ['RELAY', 'SHARED_EXT', 'SYNC', 'AFFILIATION', 'DEAL_CONC', 'UNUSUAL_LINK', 'OVERPRICE']) assert.ok(types.has(t), 'нет паттерна ' + t);
  const relay = r.findings.find((f) => f.type === 'RELAY');
  assert.deepStrictEqual(relay.users, ['sidorova', 'kozlov']);
  assert.strictEqual(relay.severity, 'critical');
  const top = r.risks.slice(0, 6).map((x) => x.user);
  for (const u of ['ivanov', 'kozlov', 'sidorova', 'petrov']) assert.ok(top.includes(u), u + ' должен быть в топе риска');
  // фоновые сотрудники без сценариев — низкий риск
  const volkova = r.risks.find((x) => x.user === 'volkova');
  assert.ok(volkova.score < 25, 'volkova score ' + volkova.score);
  assert.ok(r.groups.some((g) => g.members.includes('kozlov') && g.members.includes('sidorova')));
});

test('API: демо, статусы, отчёт, водяные знаки, политика', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-'));
  const api = createApi(dir);
  api.loadDemo();
  const dash = api.getDashboard();
  assert.ok(dash.stats.incidents > 10);
  const inc = api.listIncidents({ severity: 'critical' }).items[0];
  assert.ok(inc);
  const before = api.listRisks().find((x) => x.user === inc.user).score;
  api.setStatus({ id: inc.id, status: 'false_positive', comment: 'тест' });
  assert.strictEqual(api.getIncident({ id: inc.id }).incident.status, 'false_positive');
  const after = api.listRisks().find((x) => x.user === inc.user).score;
  assert.ok(after <= before);
  assert.ok(api.exportReport().html.includes('Отчёт Watch-Hub'));
  const text = 'Конфиденциально. Цены для дилеров первой категории снижаются на пятнадцать процентов при объёме закупки свыше пятисот квадратных метров в месяц, отсрочка платежа сорок пять дней.';
  const wm = api.watermarkCreate({ docName: 'Прайс', text, recipients: ['ivanov', 'kozlov'] });
  const dec = api.watermarkDecode({ text: wm.copies[1].text });
  assert.strictEqual(dec.homoglyph[0].record.recipient, 'kozlov');
  const emp = api.getEmployee({ login: 'ivanov' });
  assert.ok(emp.incidents.length > 0 && emp.daily.length > 0);
  const g = api.getGraph({ onlySuspicious: true });
  assert.ok(g.nodes.length > 0 && g.edges.length > 0);
  // персистентность
  const api2 = createApi(dir);
  assert.strictEqual(api2.getState().counts.events, api.getState().counts.events);
  assert.strictEqual(api2.getIncident({ id: inc.id }).incident.status, 'false_positive');
  fs.rmSync(dir, { recursive: true, force: true });
});
