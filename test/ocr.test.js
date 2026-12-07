'use strict';
// v0.5.0: OCR изображений и PDF-сканов (tesseract.js, офлайн-модели rus+eng)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { OcrService, needsOcr, processPendingOcr } = require('../src/core/ocr');
const { extractPdfImages } = require('../src/core/pdf');
const { parseEml } = require('../src/core/importers');
const { createApi } = require('../src/core/api');

const SAMPLES = path.join(__dirname, '..', 'samples');
const PNG = fs.readFileSync(path.join(SAMPLES, 'scan-sebestoimost.png'));
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const probe = new OcrService({ dataDir: tmp('wh-ocr-probe-') });
const skip = !probe.available() && 'tesseract.js или модели rus/eng не установлены';

/** PDF-«скан» с Flate-изображением: IDAT из PNG = поток с PNG-предиктором (как делают сканеры/конвертеры). */
function pdfFromPng(png) {
  let p = 8; let w = 0; let h = 0; const idat = [];
  while (p < png.length) {
    const len = png.readUInt32BE(p); const type = png.toString('latin1', p + 4, p + 8);
    if (type === 'IHDR') { w = png.readUInt32BE(p + 8); h = png.readUInt32BE(p + 12); assert.strictEqual(png[p + 16], 8); assert.strictEqual(png[p + 17], 2, 'RGB'); }
    if (type === 'IDAT') idat.push(png.slice(p + 8, p + 8 + len));
    p += 12 + len;
  }
  const data = Buffer.concat(idat);
  const content = Buffer.from(`q ${w} 0 0 ${h} 0 0 cm /Im1 Do Q`);
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Im1 4 0 R >> >> /Contents 5 0 R >>`,
    [`<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /DecodeParms << /Predictor 15 /Colors 3 /BitsPerComponent 8 /Columns ${w} >> /Length ${data.length} >>`, data],
    [`<< /Length ${content.length} >>`, content],
  ];
  const parts = [Buffer.from('%PDF-1.4\n')];
  objs.forEach((o, i) => {
    if (Array.isArray(o)) parts.push(Buffer.from(`${i + 1} 0 obj\n${o[0]}\nstream\n`), o[1], Buffer.from('\nendstream\nendobj\n'));
    else parts.push(Buffer.from(`${i + 1} 0 obj\n${o}\nendobj\n`));
  });
  parts.push(Buffer.from('trailer\n<< /Root 1 0 R >>\n%%EOF\n'));
  return Buffer.concat(parts);
}

test('PDF-сканы: извлечение JPEG (DCT) и Flate→PNG; needsOcr', () => {
  const jpg = extractPdfImages(fs.readFileSync(path.join(SAMPLES, 'scan-sebestoimost.pdf')));
  assert.strictEqual(jpg.images.length, 1);
  assert.strictEqual(jpg.images[0].format, 'jpg');
  assert.strictEqual(jpg.images[0].data.readUInt16BE(0), 0xffd8, 'сигнатура JPEG');
  const flate = extractPdfImages(pdfFromPng(PNG));
  assert.strictEqual(flate.images.length, 1);
  assert.strictEqual(flate.images[0].format, 'png');
  assert.strictEqual(flate.images[0].data.readUInt32BE(0), 0x89504e47, 'сигнатура PNG');
  // восстановленный PNG — те же пиксели (одинаковый распакованный IDAT)
  const idat = (png) => { let p = 8; const out = []; while (p < png.length) { const l = png.readUInt32BE(p); if (png.toString('latin1', p + 4, p + 8) === 'IDAT') out.push(png.slice(p + 8, p + 8 + l)); p += 12 + l; } return zlib.inflateSync(Buffer.concat(out)); };
  assert.ok(idat(flate.images[0].data).equals(idat(PNG)));
  assert.strictEqual(needsOcr('a.png', PNG, {}), true);
  assert.strictEqual(needsOcr('logo.png', Buffer.alloc(500), {}), false, 'мелкие картинки (логотипы) пропускаются');
  assert.strictEqual(needsOcr('a.pdf', PNG, { text: 'x'.repeat(500), pages: 1 }), false, 'PDF с текстовым слоем');
  assert.strictEqual(needsOcr('a.pdf', PNG, { text: '', pages: 1 }), true);
  assert.strictEqual(needsOcr('a.docx', PNG, { text: '' }), false);
  const ev = parseEml(fs.readFileSync(path.join(SAMPLES, 'scan-letter.eml')).toString('latin1'));
  assert.strictEqual(ev.from, 'kuznetsova@watchco.by');
  assert.ok(ev.attachments[0]._raw && ev.attachments[0]._raw.length > 50000, 'буфер для OCR');
  assert.ok(!JSON.stringify(ev).includes('_raw'), 'буфер не сериализуется');
});

test('OCR: распознавание PNG и PDF-скана (rus+eng), выключенный OCR', { skip }, async (t) => {
  const svc = new OcrService({ dataDir: tmp('wh-ocr-') });
  t.after(() => svc.close());
  const r = await svc.recognize(PNG);
  assert.match(r.text, /КОММЕРЧЕСКАЯ ТАЙНА/);
  assert.match(r.text, /маржа 29 процентов/);
  assert.ok(r.confidence > 70, 'уверенность ' + r.confidence);
  const evs = [{ attachments: [{ name: 'скан.pdf' }] }];
  Object.defineProperty(evs[0].attachments[0], '_raw', { value: pdfFromPng(PNG), enumerable: false, configurable: true });
  const st = await processPendingOcr(evs, svc, {});
  assert.strictEqual(st.recognized, 1);
  assert.ok(evs[0].attachments[0].ocr);
  assert.match(evs[0].attachments[0].text, /Себестоимость/);
  assert.ok(!('_raw' in evs[0].attachments[0]));
  const off = [{ attachments: [{ name: 'a.png', _raw: PNG }] }];
  const st2 = await processPendingOcr(off, svc, { enabled: false });
  assert.strictEqual(st2.skipped, 1);
  assert.ok(!off[0].attachments[0]._raw && !off[0].attachments[0].text);
});

test('API: импорт письма со снимком экрана → OCR → инциденты; ocrTest; эталон из скана', { skip }, async (t) => {
  const dir = tmp('wh-ocr-api-');
  const api = createApi(dir, { actor: 'tester' });
  t.after(() => { api.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  api.loadDemo();
  const before = api.listIncidents({ limit: 1000 }).items.filter((i) => i.user === 'kuznetsova').length;
  const r = await api.importFiles({ files: [{ name: 'scan-letter.eml', base64: fs.readFileSync(path.join(SAMPLES, 'scan-letter.eml')).toString('base64') }] });
  assert.strictEqual(r.added, 1);
  assert.strictEqual(r.ocr.recognized, 1);
  assert.ok(r.stats.some((s) => s.startsWith('OCR:')), r.stats.join('\n'));
  const inc = api.listIncidents({ limit: 1000 }).items.filter((i) => i.user === 'kuznetsova');
  assert.ok(inc.length > before, 'появились инциденты по Кузнецовой');
  const rules = new Set(inc.map((i) => i.rule));
  assert.ok(rules.has('SECRET_TO_PERSONAL') || rules.has('FINGERPRINT'), [...rules].join(','));
  const ev = api.getIncident({ id: inc[0].id }).event;
  assert.ok(ev.attachments[0].ocr && /ТАЙНА/.test(ev.attachments[0].text));
  const raw = fs.readdirSync(dir).map((f) => { try { return fs.readFileSync(path.join(dir, f)).toString('latin1'); } catch (_) { return ''; } }).join('');
  assert.ok(!raw.includes('_raw'), 'в хранилище нет буферов');
  const c = api.getConnectors();
  assert.strictEqual(c.ocr.available, true);
  assert.strictEqual(c.ocr.lastResult.recognized, 1);
  const test1 = await api.ocrTest({});
  assert.ok(test1.categories.includes('Коммерческая тайна'), test1.categories.join(','));
  const fp = await api.addFingerprint({ name: 'Скан приказа.pdf', base64: fs.readFileSync(path.join(SAMPLES, 'scan-sebestoimost.pdf')).toString('base64'), category: 'Коммерческая тайна' });
  assert.ok(fp.words > 30, 'эталон из скана: слов ' + fp.words);
  const ex = await api.extractText({ name: 'x.png', base64: PNG.toString('base64') });
  assert.ok(ex.ocr && ex.supported);
  api.saveOcrSettings({ settings: { enabled: false } });
  const ex2 = await api.extractText({ name: 'x.png', base64: PNG.toString('base64') });
  assert.strictEqual(ex2.supported, false);
  assert.match(ex2.error, /выключен/);
});
