'use strict';
/**
 * Генератор тестовых PDF (без зависимостей):
 *  - страница 1: шрифт Type0/Identity-H + ToUnicode CMap (как в PDF из MS Word), сжатый контент;
 *  - страница 2: простой шрифт с /Encoding /Differences (кириллические имена afii100xx);
 *  - опционально: шрифт и ToUnicode упакованы в объектный поток (ObjStm).
 */
const zlib = require('zlib');

function cmapFor(chars) {
  const lines = chars.map((ch, i) => `<${(i + 1).toString(16).padStart(4, '0')}> <${ch.charCodeAt(0).toString(16).padStart(4, '0')}>`);
  return `/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /Test def
1 begincodespacerange <0000> <FFFF> endcodespacerange
${lines.length} beginbfchar
${lines.join('\n')}
endbfchar endcmap CMapName currentdict /CMap defineresource pop end end`;
}

function makePdf(text1, text2, { objStm = false } = {}) {
  const uniq = [...new Set(text1.split(''))];
  const codes = text1.split('').map((ch) => (uniq.indexOf(ch) + 1).toString(16).padStart(4, '0')).join('');
  const words = text1.split(' ');
  // Разбиваем на два Tj через TJ с «пробельным» кернингом для проверки
  const content1 = zlib.deflateSync(Buffer.from(`BT /F1 12 Tf 72 720 Td [<${codes}>] TJ ET`, 'latin1'));
  // Страница 2: коды 1..N → afii по Differences
  const cyr = 'абвгдеёжзийклмнопрстуфхцчшщъыьэюя';
  const diffNames = cyr.split('').map((c, i) => '/afii' + (10065 + i)).join(' ');
  const bytes2 = text2.split('').map((ch) => { const i = cyr.indexOf(ch); return i >= 0 ? String.fromCharCode(0xe0 + i) : ch; }).join('');
  const esc = bytes2.replace(/[\\()]/g, (m) => '\\' + m);
  const content2 = Buffer.from(`BT /F2 11 Tf 72 700 Td (${esc}) Tj 0 -14 Td (ok) Tj ET`, 'latin1');

  const objs = [];
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[2] = '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>';
  objs[3] = '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 7 0 R >> >> /Contents 5 0 R >>';
  objs[4] = '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F2 9 0 R >> >> /Contents 6 0 R >>';
  objs[5] = { dict: `<< /Length ${content1.length} /Filter /FlateDecode >>`, data: content1 };
  objs[6] = { dict: `<< /Length ${content2.length} >>`, data: content2 };
  const font7 = '<< /Type /Font /Subtype /Type0 /BaseFont /Arial /Encoding /Identity-H /ToUnicode 8 0 R >>';
  const cm = Buffer.from(cmapFor(uniq), 'latin1');
  objs[8] = { dict: `<< /Length ${cm.length} >>`, data: cm };
  objs[9] = `<< /Type /Font /Subtype /Type1 /BaseFont /Times /Encoding << /Type /Encoding /Differences [224 ${diffNames}] >> >>`;
  if (objStm) {
    const body = font7;
    const header = '7 0 ';
    const stm = zlib.deflateSync(Buffer.from(header + body, 'latin1'));
    objs[10] = { dict: `<< /Type /ObjStm /N 1 /First ${header.length} /Length ${stm.length} /Filter /FlateDecode >>`, data: stm };
  } else {
    objs[7] = font7;
  }
  const chunks = [Buffer.from('%PDF-1.5\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  for (let i = 1; i < objs.length; i++) {
    const o = objs[i];
    if (!o) continue;
    if (typeof o === 'string') chunks.push(Buffer.from(`${i} 0 obj\n${o}\nendobj\n`, 'latin1'));
    else chunks.push(Buffer.from(`${i} 0 obj\n${o.dict}\nstream\n`, 'latin1'), o.data, Buffer.from('\nendstream\nendobj\n', 'latin1'));
  }
  chunks.push(Buffer.from('trailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1'));
  return Buffer.concat(chunks);
}

module.exports = { makePdf };
