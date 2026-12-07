'use strict';
/**
 * Извлечение текста из файлов: txt/csv/md/html/xml/json, docx/xlsx/pptx/odt/ods
 * (минимальный ZIP-ридер на zlib, без внешних зависимостей).
 * PDF — через src/core/pdf.js (текстовый слой). Изображения (OCR) — не поддерживаются (см. docs/ROADMAP.md).
 */
const zlib = require('zlib');
const { extractPdf } = require('./pdf');

function readZip(buf) {
  const files = new Map();
  // ищем End Of Central Directory
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Не ZIP-архив');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');
    const flags = buf.readUInt16LE(p + 8);
    files.set(name, { method, csize, local, encrypted: !!(flags & 1) });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return {
    names: [...files.keys()],
    encrypted: [...files.values()].some((f) => f.encrypted),
    read(name) {
      const f = files.get(name);
      if (!f || f.encrypted) return null;
      const lnl = buf.readUInt16LE(f.local + 26);
      const lel = buf.readUInt16LE(f.local + 28);
      const start = f.local + 30 + lnl + lel;
      const data = buf.slice(start, start + f.csize);
      if (f.method === 0) return data;
      if (f.method === 8) return zlib.inflateRawSync(data);
      return null;
    },
  };
}

function xmlText(xml) {
  return String(xml)
    .replace(/<\/(w:p|a:p|text:p|row|si)>/g, '\n')
    .replace(/<(w:tab|w:br)[^>]*\/>/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*/g, '\n')
    .trim();
}

function decodeBuffer(buf) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.slice(3).toString('utf8');
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.slice(2).toString('utf16le');
  const utf = buf.toString('utf8');
  if (!utf.includes('\uFFFD')) return utf;
  try { return new TextDecoder('windows-1251').decode(buf); } catch (_) { return utf; }
}

/**
 * @param {string} name имя файла
 * @param {Buffer} buf содержимое
 * @returns {{text: string, encrypted?: boolean, supported: boolean}}
 */
function extractText(name, buf) {
  const ext = String(name).toLowerCase().split('.').pop();
  try {
    if (['txt', 'csv', 'md', 'log', 'json', 'xml', 'tsv', 'ini', 'sql', 'eml'].includes(ext)) {
      return { text: decodeBuffer(buf), supported: true };
    }
    if (['html', 'htm'].includes(ext)) {
      return { text: xmlText(decodeBuffer(buf).replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')), supported: true };
    }
    if (['docx', 'docm', 'xlsx', 'xlsm', 'pptx', 'odt', 'ods', 'odp'].includes(ext)) {
      const z = readZip(buf);
      if (z.encrypted) return { text: '', encrypted: true, supported: true };
      let parts = [];
      if (ext.startsWith('doc')) parts = z.names.filter((n) => /^word\/(document|header\d*|footer\d*|footnotes)\.xml$/.test(n));
      else if (ext.startsWith('xls')) parts = z.names.filter((n) => n === 'xl/sharedStrings.xml' || /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
      else if (ext === 'pptx') parts = z.names.filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n));
      else parts = ['content.xml'];
      const text = parts.map((n) => { const b = z.read(n); return b ? xmlText(b.toString('utf8')) : ''; }).join('\n');
      return { text, supported: true };
    }
    if (ext === 'pdf') {
      const r = extractPdf(buf);
      return { text: r.text, encrypted: r.encrypted || undefined, supported: true, pages: r.pages };
    }
    if (['zip'].includes(ext)) {
      const z = readZip(buf);
      return { text: z.names.join('\n'), encrypted: z.encrypted, supported: true };
    }
  } catch (e) {
    return { text: '', supported: false, error: e.message };
  }
  return { text: '', supported: false };
}

module.exports = { extractText, readZip, decodeBuffer };
