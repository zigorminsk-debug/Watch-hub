'use strict';
/**
 * Минимальный извлекатель текста из PDF без зависимостей.
 * Поддерживает: несжатые и FlateDecode-потоки, объектные потоки (ObjStm, PDF 1.5+),
 * операторы Tj / TJ / ' / ", шрифты с ToUnicode CMap (bfchar/bfrange, в т.ч. Identity-H — кириллица),
 * простые шрифты с /Encoding /Differences (имена afii100xx, uniXXXX), WinAnsi.
 * Не поддерживает: шифрованные PDF (возвращается encrypted:true), LZW/ASCII85.
 * Сканы: extractPdfImages() достаёт растровые страницы (JPEG / Flate→PNG) для OCR (ocr.js).
 */
const zlib = require('zlib');

// Кириллические имена глифов Adobe (afii10017..afii10049 = А..Я, afii10065..afii10097 = а..я)
const AFII = {};
'АБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ'.split('').forEach((c, i) => { AFII['afii' + (10017 + i)] = c; });
'абвгдеёжзийклмнопрстуфхцчшщъыьэюя'.split('').forEach((c, i) => { AFII['afii' + (10065 + i)] = c; });
Object.assign(AFII, { afii61352: '№', afii10055: 'І', afii10103: 'і', afii10062: 'Ў', afii10110: 'ў', afii10056: 'Ї', afii10104: 'ї', afii10053: 'Є', afii10101: 'є' });
const GLYPH = { space: ' ', period: '.', comma: ',', colon: ':', semicolon: ';', hyphen: '-', endash: '–', emdash: '—', quotedbl: '"', quotesingle: "'", parenleft: '(', parenright: ')', slash: '/', percent: '%', numbersign: '#', quoteleft: '‘', quoteright: '’', quotedblleft: '“', quotedblright: '”', guillemotleft: '«', guillemotright: '»', zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', at: '@', underscore: '_', plus: '+', equal: '=', question: '?', exclam: '!' };

function glyphToChar(name) {
  if (AFII[name]) return AFII[name];
  if (GLYPH[name]) return GLYPH[name];
  let m = name.match(/^uni([0-9A-Fa-f]{4})/);
  if (m) return String.fromCharCode(parseInt(m[1], 16));
  m = name.match(/^u([0-9A-Fa-f]{4,6})$/);
  if (m) return String.fromCodePoint(parseInt(m[1], 16));
  if (name.length === 1) return name;
  return '';
}

/** Разбор всех объектов "N G obj ... endobj" (включая объекты из ObjStm). */
function parseObjects(buf) {
  const s = buf.toString('latin1');
  const objs = new Map();
  const re = /(\d+)\s+(\d+)\s+obj\b/g;
  let m;
  while ((m = re.exec(s))) {
    const start = m.index + m[0].length;
    const end = s.indexOf('endobj', start);
    if (end < 0) break;
    const body = s.slice(start, end);
    const obj = { num: +m[1], dict: body, stream: null };
    const si = body.indexOf('stream');
    if (si >= 0) {
      obj.dict = body.slice(0, si);
      let ds = start + si + 6;
      if (s[ds] === '\r') ds++;
      if (s[ds] === '\n') ds++;
      let de = s.lastIndexOf('endstream', end);
      if (de < ds) de = end;
      const lenM = obj.dict.match(/\/Length\s+(\d+)(?![\d\s]*R)/);
      const raw = lenM && ds + +lenM[1] <= de ? buf.slice(ds, ds + +lenM[1]) : buf.slice(ds, de);
      obj.rawStream = raw;
    }
    objs.set(obj.num, obj);
    re.lastIndex = end;
  }
  // Длина через ссылку (/Length 12 0 R) — уже покрыта срезом до endstream
  for (const o of objs.values()) if (o.rawStream) o.stream = decodeStream(o.dict, o.rawStream);
  // Объектные потоки
  for (const o of [...objs.values()]) {
    if (!/\/Type\s*\/ObjStm/.test(o.dict) || !o.stream) continue;
    const n = +(o.dict.match(/\/N\s+(\d+)/) || [])[1];
    const first = +(o.dict.match(/\/First\s+(\d+)/) || [])[1];
    if (!n || isNaN(first)) continue;
    const text = o.stream.toString('latin1');
    const header = text.slice(0, first).trim().split(/\s+/).map(Number);
    for (let i = 0; i < n; i++) {
      const num = header[i * 2], off = header[i * 2 + 1];
      const next = i + 1 < n ? header[(i + 1) * 2 + 1] : text.length - first;
      if (!objs.has(num)) objs.set(num, { num, dict: text.slice(first + off, first + next), stream: null });
    }
  }
  return objs;
}

function decodeStream(dict, raw) {
  const filt = (dict.match(/\/Filter\s*(\[[^\]]*\]|\/\w+)/) || [])[1] || '';
  if (!filt) return raw;
  if (/FlateDecode/.test(filt) && !/(LZW|ASCII85|DCT|JPX|CCITT|JBIG2)/.test(filt)) {
    try { return zlib.inflateSync(raw); } catch (_) {
      try { return zlib.inflateRawSync(raw.slice(2)); } catch (e) { return null; }
    }
  }
  return null; // неподдерживаемый фильтр (изображения и пр.)
}

/** CMap → Map(code(hex string) → unicode string), длина кода в байтах. */
function parseCMap(text) {
  const map = new Map();
  let codeLen = 1;
  const cs = text.match(/begincodespacerange\s*<([0-9A-Fa-f]+)>/);
  if (cs) codeLen = cs[1].length / 2;
  const hexToStr = (h) => {
    let out = '';
    for (let i = 0; i + 4 <= h.length; i += 4) out += String.fromCharCode(parseInt(h.slice(i, i + 4), 16));
    if (h.length === 2) out = String.fromCharCode(parseInt(h, 16));
    return out;
  };
  for (const block of text.match(/beginbfchar([\s\S]*?)endbfchar/g) || []) {
    const re = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]*)>/g;
    let m;
    while ((m = re.exec(block))) { map.set(parseInt(m[1], 16), hexToStr(m[2])); codeLen = Math.max(codeLen, m[1].length / 2); }
  }
  for (const block of text.match(/beginbfrange([\s\S]*?)endbfrange/g) || []) {
    const re = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(<([0-9A-Fa-f]+)>|\[([^\]]*)\])/g;
    let m;
    while ((m = re.exec(block))) {
      const lo = parseInt(m[1], 16), hi = parseInt(m[2], 16);
      codeLen = Math.max(codeLen, m[1].length / 2);
      if (hi - lo > 65535) continue;
      if (m[4] !== undefined) {
        const base = m[4];
        const baseLast = parseInt(base.slice(-4), 16);
        const prefix = hexToStr(base.slice(0, -4));
        for (let c = lo; c <= hi; c++) map.set(c, prefix + String.fromCharCode(baseLast + (c - lo)));
      } else {
        const arr = (m[5].match(/<([0-9A-Fa-f]+)>/g) || []).map((x) => hexToStr(x.slice(1, -1)));
        for (let c = lo; c <= hi && c - lo < arr.length; c++) map.set(c, arr[c - lo]);
      }
    }
  }
  return { map, codeLen };
}

function resolveRef(objs, str) {
  const m = String(str).match(/(\d+)\s+\d+\s+R/);
  return m ? objs.get(+m[1]) : null;
}

/** Описание шрифта: ToUnicode-карта либо таблица Differences. */
function buildFont(objs, fontObj) {
  if (!fontObj) return null;
  const font = { cmap: null, codeLen: 1, diff: null };
  const tu = fontObj.dict.match(/\/ToUnicode\s+(\d+\s+\d+\s+R)/);
  if (tu) {
    const o = resolveRef(objs, tu[1]);
    if (o && o.stream) { const c = parseCMap(o.stream.toString('latin1')); font.cmap = c.map; font.codeLen = c.codeLen; }
  }
  if (/\/Subtype\s*\/Type0/.test(fontObj.dict) && !tu) font.codeLen = 2;
  let encDict = fontObj.dict;
  const encRef = fontObj.dict.match(/\/Encoding\s+(\d+\s+\d+\s+R)/);
  if (encRef) { const e = resolveRef(objs, encRef[1]); if (e) encDict = e.dict; }
  const dm = encDict.match(/\/Differences\s*\[([\s\S]*?)\]/);
  if (dm) {
    font.diff = new Map();
    let code = 0;
    for (const tok of dm[1].match(/\d+|\/[^\s/\[\]]+/g) || []) {
      if (/^\d+$/.test(tok)) code = +tok;
      else { font.diff.set(code, glyphToChar(tok.slice(1))); code++; }
    }
  }
  return font;
}

/** Байты строки PDF → текст с учётом шрифта. */
function decodeBytes(bytes, font) {
  if (font && font.cmap) {
    let out = '';
    const L = font.codeLen || 1;
    for (let i = 0; i + L <= bytes.length; i += L) {
      let code = 0;
      for (let k = 0; k < L; k++) code = code * 256 + bytes[i + k];
      out += font.cmap.has(code) ? font.cmap.get(code) : '';
    }
    return out;
  }
  if (font && font.codeLen === 2) return ''; // Identity-H без ToUnicode — восстановить нельзя
  let out = '';
  for (const b of bytes) {
    if (font && font.diff && font.diff.has(b)) out += font.diff.get(b);
    else out += b >= 32 && b < 127 ? String.fromCharCode(b) : b >= 0xc0 ? new TextDecoder('windows-1251').decode(Buffer.from([b])) : '';
  }
  return out;
}

function parseLiteral(s, i) {
  // s[i] === '('
  const bytes = [];
  let depth = 1;
  i++;
  while (i < s.length && depth > 0) {
    const c = s[i];
    if (c === '\\') {
      const n = s[i + 1];
      const esc = { n: 10, r: 13, t: 9, b: 8, f: 12, '(': 40, ')': 41, '\\': 92 };
      if (esc[n] !== undefined) { bytes.push(esc[n]); i += 2; continue; }
      if (/[0-7]/.test(n)) { const oct = s.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)[0]; bytes.push(parseInt(oct, 8) & 255); i += 1 + oct.length; continue; }
      if (n === '\r' || n === '\n') { i += 2; if (n === '\r' && s[i] === '\n') i++; continue; }
      i++; continue;
    }
    if (c === '(') depth++;
    if (c === ')') { depth--; if (depth === 0) { i++; break; } }
    bytes.push(c.charCodeAt(0) & 255);
    i++;
  }
  return { bytes, end: i };
}

/** Разбор контент-потока: последовательность токенов, обработка Tf/Tj/TJ/Td/T* и т.д. */
function contentToText(content, fonts) {
  const s = content.toString('latin1');
  let out = '';
  let font = null;
  const stack = [];
  let i = 0;
  const pushText = (t) => { out += t; };
  while (i < s.length) {
    const c = s[i];
    if (c === '%') { while (i < s.length && s[i] !== '\n' && s[i] !== '\r') i++; continue; }
    if (/\s/.test(c)) { i++; continue; }
    if (c === '(') { const r = parseLiteral(s, i); stack.push({ str: r.bytes }); i = r.end; continue; }
    if (c === '<' && s[i + 1] !== '<') {
      const e = s.indexOf('>', i);
      const hex = s.slice(i + 1, e).replace(/\s/g, '');
      const bytes = [];
      for (let k = 0; k < hex.length; k += 2) bytes.push(parseInt((hex.slice(k, k + 2) + '0').slice(0, 2), 16));
      stack.push({ str: bytes });
      i = e + 1;
      continue;
    }
    if (c === '[') { stack.push({ arrStart: true }); i++; continue; }
    if (c === ']') {
      const arr = [];
      while (stack.length && !stack[stack.length - 1].arrStart) arr.unshift(stack.pop());
      stack.pop();
      stack.push({ arr });
      i++;
      continue;
    }
    if (c === '/') {
      const m = s.slice(i).match(/^\/[^\s/\[\]()<>{}%]*/);
      stack.push({ name: m[0].slice(1) });
      i += m[0].length;
      continue;
    }
    if (c === '<' && s[i + 1] === '<') { const e = s.indexOf('>>', i); i = e < 0 ? s.length : e + 2; continue; }
    const m = s.slice(i, i + 64).match(/^[^\s/\[\]()<>{}%]+/);
    if (!m) { i++; continue; }
    const tok = m[0];
    i += tok.length;
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(tok)) { stack.push({ num: +tok }); continue; }
    switch (tok) {
      case 'Tf': { const nm = stack.filter((x) => x.name).pop(); font = nm ? fonts.get(nm.name) || null : null; break; }
      case 'Tj': case "'": case '"': { const st = stack.filter((x) => x.str).pop(); if (tok !== 'Tj') pushText('\n'); if (st) pushText(decodeBytes(st.str, font)); break; }
      case 'TJ': {
        const a = stack.filter((x) => x.arr).pop();
        if (a) for (const el of a.arr) {
          if (el.str) pushText(decodeBytes(el.str, font));
          else if (el.num !== undefined && el.num < -180) pushText(' ');
        }
        break;
      }
      case 'Td': case 'TD': { const nums = stack.filter((x) => x.num !== undefined); const ty = nums.length ? nums[nums.length - 1].num : 0; pushText(Math.abs(ty) > 0.1 ? '\n' : ' '); break; }
      case 'T*': case 'ET': pushText('\n'); break;
      case 'Tm': pushText(' '); break;
      default: break;
    }
    stack.length = 0;
  }
  return out;
}

/**
 * @param {Buffer} buf
 * @returns {{text:string, encrypted?:boolean, pages:number}}
 */
function extractPdf(buf) {
  const head = buf.slice(0, 1024).toString('latin1');
  if (!head.includes('%PDF')) throw new Error('Не PDF');
  const tail = buf.slice(Math.max(0, buf.length - 4096)).toString('latin1');
  const objs = parseObjects(buf);
  if (/\/Encrypt\s+\d+\s+\d+\s+R/.test(tail) || [...objs.values()].some((o) => /\/Type\s*\/XRef/.test(o.dict) && /\/Encrypt\s/.test(o.dict))) {
    return { text: '', encrypted: true, pages: 0 };
  }
  // Ресурсное имя шрифта (/F1) → объект шрифта
  const fonts = new Map();
  const fontCache = new Map();
  const addFontDict = (body) => {
    const re = /\/([^\s/<>\[\]]+)\s+(\d+)\s+\d+\s+R/g;
    let m;
    while ((m = re.exec(body))) {
      if (fonts.has(m[1])) continue;
      const num = +m[2];
      if (!fontCache.has(num)) fontCache.set(num, buildFont(objs, objs.get(num)));
      if (fontCache.get(num)) fonts.set(m[1], fontCache.get(num));
    }
  };
  for (const o of objs.values()) {
    const fm = o.dict.match(/\/Font\s*<<([\s\S]*?)>>/);
    if (fm) addFontDict(fm[1]);
    const fr = o.dict.match(/\/Font\s+(\d+\s+\d+\s+R)/);
    if (fr) { const fo = resolveRef(objs, fr[1]); if (fo) addFontDict(fo.dict); }
  }
  // Контент страниц в порядке обхода
  const pages = [...objs.values()].filter((o) => /\/Type\s*\/Page(?!s)/.test(o.dict));
  const parts = [];
  for (const p of pages) {
    const cm = p.dict.match(/\/Contents\s*(\[[^\]]*\]|\d+\s+\d+\s+R)/);
    if (!cm) continue;
    const refs = cm[1].match(/\d+\s+\d+\s+R/g) || [];
    const data = Buffer.concat(refs.map((r) => resolveRef(objs, r)).filter((o) => o && o.stream).map((o) => o.stream));
    parts.push(contentToText(data, fonts));
  }
  const text = parts.join('\n\f\n').replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return { text, pages: pages.length };
}

// ---------- Изображения (для OCR сканов) ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
  return t;
})();
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
/** PNG из «сырых» строк пикселей. filtered=true — каждая строка уже начинается с байта PNG-фильтра. */
function makePng(width, height, bitDepth, colors, rows, filtered) {
  const rowBytes = Math.ceil((width * colors * bitDepth) / 8);
  let data = rows;
  if (!filtered) {
    data = Buffer.alloc(height * (rowBytes + 1));
    for (let y = 0; y < height; y++) rows.copy(data, y * (rowBytes + 1) + 1, y * rowBytes, (y + 1) * rowBytes);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth; ihdr[9] = colors === 3 ? 2 : 0; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(data)), pngChunk('IEND', Buffer.alloc(0))]);
}

/**
 * Растровые изображения страниц (сканы) из PDF — для OCR.
 * Поддерживается: DCTDecode (JPEG — отдаётся как есть), FlateDecode с 1/8 бит на компонент
 * в DeviceGray/DeviceRGB (перепаковывается в PNG, в т.ч. с PNG-предиктором).
 * Не поддерживается: CCITTFax, JBIG2, JPX, Indexed/CMYK — такие изображения пропускаются (skipped).
 * @returns {{images: Array<{format, data, width, height}>, skipped: number, encrypted?: boolean}}
 */
function extractPdfImages(buf, opts = {}) {
  const max = opts.max || 20;
  const minPixels = opts.minPixels || 40000;
  const head = buf.slice(0, 1024).toString('latin1');
  if (!head.includes('%PDF')) throw new Error('Не PDF');
  const objs = parseObjects(buf);
  const images = [];
  let skipped = 0;
  for (const o of objs.values()) {
    if (images.length >= max) break;
    if (!o.rawStream || !/\/Subtype\s*\/Image/.test(o.dict) || /\/ImageMask\s+true/.test(o.dict)) continue;
    const width = +(o.dict.match(/\/Width\s+(\d+)/) || [])[1];
    const height = +(o.dict.match(/\/Height\s+(\d+)/) || [])[1];
    if (!width || !height || width * height < minPixels) continue;
    const filt = (o.dict.match(/\/Filter\s*(\[[^\]]*\]|\/\w+)/) || [])[1] || '';
    if (/DCTDecode/.test(filt) && !/(Flate|LZW|ASCII)/.test(filt)) {
      images.push({ format: 'jpg', data: o.rawStream, width, height });
      continue;
    }
    if (/FlateDecode/.test(filt) && !/(DCT|JPX|CCITT|JBIG2|LZW|ASCII)/.test(filt) && o.stream && !/\/Indexed|\/DeviceCMYK|\/Separation|\/DeviceN/.test(o.dict)) {
      const bpc = +(o.dict.match(/\/BitsPerComponent\s+(\d+)/) || [])[1] || 8;
      if (bpc !== 8 && bpc !== 1) { skipped++; continue; }
      const predictor = +(o.dict.match(/\/Predictor\s+(\d+)/) || [])[1] || 1;
      if (predictor > 1 && predictor < 10) { skipped++; continue; } // TIFF-предиктор — редкость
      const filtered = predictor >= 10;
      const cands = /\/DeviceGray|\/CalGray/.test(o.dict) ? [1] : /\/DeviceRGB|\/CalRGB/.test(o.dict) ? [3] : [1, 3];
      const colors = cands.find((c) => {
        const rb = Math.ceil((width * c * bpc) / 8);
        return o.stream.length >= height * (rb + (filtered ? 1 : 0)) && o.stream.length < height * (rb + (filtered ? 1 : 0)) + rb + 16;
      });
      if (!colors || (bpc === 1 && colors !== 1)) { skipped++; continue; }
      try { images.push({ format: 'png', data: makePng(width, height, bpc, colors, o.stream, filtered), width, height }); } catch (_) { skipped++; }
      continue;
    }
    skipped++;
  }
  return { images, skipped };
}

module.exports = { extractPdf, extractPdfImages, makePng, parseCMap, glyphToChar };
