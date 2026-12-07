'use strict';
/**
 * «Канареечная ловушка» (canary trap): каждый получатель конфиденциального
 * документа получает свою копию с невидимой меткой. Если текст утёк
 * (скриншот текста, пересылка, публикация), метка указывает на источник.
 *
 * Два независимых метода (можно вместе):
 *  1. zero-width — невидимые символы U+200B/U+200C между словами.
 *     Не видны, но могут вычищаться некоторыми мессенджерами/редакторами.
 *  2. homoglyph  — замена части кириллических букв (а е о р с х) на
 *     идентичные латинские. Переживает копирование в любой текстовый канал.
 *
 * Полезная нагрузка: 16 бит кода + 8 бит контрольной суммы.
 */
const { fnv1a } = require('./util');

const ZW0 = '\u200B';
const ZW1 = '\u200C';
const ZW_START = '\u2060';
const ZW_END = '\u200D';

const CYR2LAT = { 'а': 'a', 'е': 'e', 'о': 'o', 'р': 'p', 'с': 'c', 'х': 'x' };
const LAT2CYR = Object.fromEntries(Object.entries(CYR2LAT).map(([c, l]) => [l, c]));
const PREAMBLE = '10110010';
const CYR_RE = /[а-яё]/i;

function checksum(code) { return fnv1a('wh:' + code) & 0xff; }

function toBits(code) {
  const c = code & 0xffff;
  return c.toString(2).padStart(16, '0') + checksum(c).toString(2).padStart(8, '0');
}

function fromBits(bits) {
  if (bits.length !== 24 || /[^01]/.test(bits)) return null;
  const code = parseInt(bits.slice(0, 16), 2);
  const cs = parseInt(bits.slice(16), 2);
  return checksum(code) === cs ? code : null;
}

// ---------- zero-width ----------
function embedZeroWidth(text, code, every = 12) {
  const mark = ZW_START + toBits(code).split('').map((b) => (b === '1' ? ZW1 : ZW0)).join('') + ZW_END;
  let n = 0;
  let inserted = 0;
  const out = String(text).replace(/ /g, (sp) => {
    n++;
    if (n === 3 || n % every === 0) { inserted++; return sp + mark; }
    return sp;
  });
  return inserted ? out : out + mark;
}

function decodeZeroWidth(text) {
  const re = new RegExp(ZW_START + '([' + ZW0 + ZW1 + ']{24})' + ZW_END, 'g');
  const counts = new Map();
  let m;
  while ((m = re.exec(String(text)))) {
    const code = fromBits(m[1].split('').map((c) => (c === ZW1 ? '1' : '0')).join(''));
    if (code !== null) counts.set(code, (counts.get(code) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([code, hits]) => ({ code, hits }));
}

// ---------- homoglyph ----------
/** Слово пригодно, если в нём есть кириллическая буква, не входящая в набор замен. */
function wordEligible(word) {
  for (const ch of word.toLowerCase()) if (CYR_RE.test(ch) && !CYR2LAT[ch]) return true;
  return false;
}

function embedHomoglyph(text, code) {
  const stream = PREAMBLE + toBits(code);
  let i = 0;
  return String(text).replace(/[\p{L}]+/gu, (word) => {
    if (!wordEligible(word)) return word;
    let out = '';
    for (const ch of word) {
      if (CYR2LAT[ch]) {
        const bit = stream[i % stream.length];
        i++;
        out += bit === '1' ? CYR2LAT[ch] : ch;
      } else out += ch;
    }
    return out;
  });
}

function decodeHomoglyph(text) {
  let bits = '';
  const words = String(text).match(/[\p{L}]+/gu) || [];
  for (const word of words) {
    if (!wordEligible(word)) continue;
    for (const ch of word) {
      if (CYR2LAT[ch]) bits += '0';
      else if (LAT2CYR[ch]) bits += '1';
    }
  }
  const counts = new Map();
  for (let p = bits.indexOf(PREAMBLE); p !== -1; p = bits.indexOf(PREAMBLE, p + 1)) {
    const code = fromBits(bits.slice(p + 8, p + 32));
    if (code !== null) counts.set(code, (counts.get(code) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([code, hits]) => ({ code, hits }));
}

function embed(text, code, methods = ['zerowidth', 'homoglyph']) {
  let out = String(text);
  if (methods.includes('homoglyph')) out = embedHomoglyph(out, code);
  if (methods.includes('zerowidth')) out = embedZeroWidth(out, code);
  return out;
}

function decode(text) {
  return { zeroWidth: decodeZeroWidth(text), homoglyph: decodeHomoglyph(text) };
}

/** Количество кодируемых позиций (для оценки, хватит ли текста для homoglyph). */
function capacity(text) {
  let n = 0;
  for (const word of String(text).match(/[\p{L}]+/gu) || []) {
    if (!wordEligible(word)) continue;
    for (const ch of word) if (CYR2LAT[ch]) n++;
  }
  return n;
}

module.exports = { embed, decode, embedZeroWidth, decodeZeroWidth, embedHomoglyph, decodeHomoglyph, capacity };
