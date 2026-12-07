'use strict';
/**
 * Выгрузка таблиц в CSV и XLSX без внешних зависимостей (v0.7.0).
 *
 * CSV — для Excel в русской локали: UTF-8 с BOM, разделитель «;», CRLF.
 *   Защита от CSV-инъекции: значения, начинающиеся с = + - @ (или табуляции/CR), предваряются апострофом —
 *   иначе Excel выполнит формулу из темы письма или имени файла, присланных извне.
 * XLSX — минимальная книга Office Open XML: строки как inlineStr (формулами не считаются), числа — числами,
 *   жирная закреплённая шапка, автофильтр, ширина колонок. ZIP собирается вручную (deflate из zlib, CRC-32 — своя таблица).
 *
 * Таблица: { name, columns: [{ key, title, width?, type?: 'number'|'text' }], rows: [ {key: value} ] }.
 */
const zlib = require('zlib');

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** ZIP (deflate) из [{ name, data: Buffer|string }]. */
function makeZip(files) {
  const locals = [];
  const central = [];
  let offset = 0;
  // Фиксированная дата 2026-01-01 00:00 (DOS-формат) — выгрузка воспроизводима
  const dosTime = 0;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(String(f.data), 'utf8');
    const comp = zlib.deflateRawSync(data, { level: 6 });
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(8, 8);
    lh.writeUInt16LE(dosTime, 10); lh.writeUInt16LE(dosDate, 12); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(0, 28);
    locals.push(lh, name, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(8, 10);
    ch.writeUInt16LE(dosTime, 12); ch.writeUInt16LE(dosDate, 14); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(offset, 42);
    central.push(ch, name);
    offset += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

// Недопустимые в XML 1.0 символы (управляющие, кроме TAB/LF/CR) убираются
// eslint-disable-next-line no-control-regex
const BAD_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;
const xml = (s) => String(s).replace(BAD_XML, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function colName(i) {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/** Значение ячейки как текст (массивы — через «, », даты ISO — «ГГГГ-ММ-ДД ЧЧ:ММ»). */
function cellText(v) {
  if (v == null) return '';
  if (Array.isArray(v)) return v.map(cellText).filter(Boolean).join(', ');
  if (typeof v === 'object') return JSON.stringify(v);
  const s = String(v);
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s) ? s.replace('T', ' ').slice(0, 16) : s;
}

const MAX_CELL = 32000; // предел Excel — 32 767 символов

function sheetXml(table) {
  const cols = table.columns;
  const rows = [];
  rows.push(`<row r="1">${cols.map((c, i) => `<c r="${colName(i)}1" t="inlineStr" s="1"><is><t>${xml(c.title)}</t></is></c>`).join('')}</row>`);
  table.rows.forEach((r, ri) => {
    const n = ri + 2;
    const cells = cols.map((c, i) => {
      const v = r[c.key];
      const ref = colName(i) + n;
      if (c.type === 'number' && v !== '' && v != null && Number.isFinite(Number(v))) return `<c r="${ref}"><v>${Number(v)}</v></c>`;
      const t = cellText(v);
      if (!t) return '';
      return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xml(t.slice(0, MAX_CELL))}</t></is></c>`;
    }).join('');
    rows.push(`<row r="${n}">${cells}</row>`);
  });
  const last = colName(cols.length - 1) + (table.rows.length + 1);
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
    `<cols>${cols.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.width || 16}" customWidth="1"/>`).join('')}</cols>` +
    `<sheetData>${rows.join('')}</sheetData>` +
    (table.rows.length ? `<autoFilter ref="A1:${last}"/>` : '') +
    '</worksheet>';
}

/** Имя листа: ≤ 31 символа, без []:*?/\ ; уникальное. */
function sheetNames(tables) {
  const used = new Set();
  return tables.map((t, i) => {
    let n = String(t.name || 'Лист' + (i + 1)).replace(/[[\]:*?/\\]/g, ' ').trim().slice(0, 31) || 'Лист' + (i + 1);
    for (let k = 2; used.has(n.toLowerCase()); k++) n = n.slice(0, 28) + ' ' + k;
    used.add(n.toLowerCase());
    return n;
  });
}

/** Диапазоны автофильтра (_xlnm._FilterDatabase) — по одному на лист с данными. */
function definedNames(list, names) {
  const defs = list.map((t, i) => (t.rows.length
    ? `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">'${xml(names[i].replace(/'/g, "''"))}'!$A$1:$${colName(t.columns.length - 1)}$${t.rows.length + 1}</definedName>`
    : '')).join('');
  return defs ? `<definedNames>${defs}</definedNames>` : '';
}

/** XLSX-книга из одной или нескольких таблиц → Buffer. */
function makeXlsx(tables) {
  const list = Array.isArray(tables) ? tables : [tables];
  const names = sheetNames(list);
  const files = [
    { name: '[Content_Types].xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
      list.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('') +
      '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>' },
    { name: '_rels/.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>' },
    { name: 'docProps/core.xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
      `<dc:creator>Watch-Hub</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${new Date().toISOString().slice(0, 19)}Z</dcterms:created></cp:coreProperties>` },
    { name: 'xl/workbook.xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' +
      names.map((n, i) => `<sheet name="${xml(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') + '</sheets>' +
      definedNames(list, names) + '</workbook>' },
    { name: 'xl/_rels/workbook.xml.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      list.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('') +
      `<Relationship Id="rId${list.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
    { name: 'xl/styles.xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      '<fonts count="2"><font><sz val="10"/><name val="Arial"/></font><font><b/><sz val="10"/><name val="Arial"/></font></fonts>' +
      '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE2E8F0"/><bgColor indexed="64"/></patternFill></fill></fills>' +
      '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
      '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs>' +
      '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>' },
    ...list.map((t, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: sheetXml(t) })),
  ];
  return makeZip(files);
}

/** Значение для CSV с защитой от формул. */
function csvCell(v, type) {
  if (type === 'number' && v !== '' && v != null && Number.isFinite(Number(v))) return String(Number(v)).replace('.', ',');
  let s = cellText(v).replace(BAD_XML, '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[;"\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

/** CSV (UTF-8 с BOM, «;», CRLF) → строка. */
function makeCsv(table) {
  const lines = [table.columns.map((c) => csvCell(c.title)).join(';')];
  for (const r of table.rows) lines.push(table.columns.map((c) => csvCell(r[c.key], c.type)).join(';'));
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

module.exports = { makeXlsx, makeCsv, makeZip, crc32, csvCell, cellText, colName };
