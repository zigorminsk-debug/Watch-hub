'use strict';
/**
 * Общие утилиты ядра Watch-Hub. Без внешних зависимостей.
 */

/** Нормализация текста: нижний регистр, ё→е, схлопывание пробелов. */
function normalize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '') // убираем zero-width (водяные знаки)
    .replace(/\s+/g, ' ')
    .trim();
}

/** Экранирование для RegExp. */
function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** FNV-1a 32-bit хеш строки. */
function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Детерминированный ГПСЧ (mulberry32) — для демо-данных и тестов. */
function prng(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Домен e-mail адреса или URL. */
function domainOf(addr) {
  if (!addr) return '';
  const s = String(addr).trim().toLowerCase();
  if (s.includes('@')) return s.split('@').pop().replace(/[>\s].*$/, '');
  try {
    const u = new URL(s.includes('://') ? s : 'http://' + s);
    return u.hostname.replace(/^www\./, '');
  } catch (_) {
    return s;
  }
}

/** Совпадает ли домен с одним из списка (включая поддомены). */
function domainMatches(domain, list) {
  if (!domain) return null;
  const d = domain.toLowerCase();
  for (const item of list || []) {
    const it = String(item).toLowerCase().trim();
    if (!it) continue;
    if (d === it || d.endsWith('.' + it)) return it;
  }
  return null;
}

/** Извлечение «голого» e-mail из строки вида "Иван <ivan@x.by>". */
function cleanEmail(s) {
  if (!s) return '';
  const m = String(s).match(/[\w.+\-']+@[\w\-]+(\.[\w\-]+)+/);
  return m ? m[0].toLowerCase() : String(s).trim().toLowerCase();
}

function uid(prefix) {
  return (prefix || 'id') + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}

/** Русское склонение: plural(3, 'закупка', 'закупки', 'закупок') → «3 закупки». */
function plural(n, one, few, many) {
  const a = Math.abs(n) % 100, b = a % 10;
  const w = a > 10 && a < 20 ? many : b === 1 ? one : b >= 2 && b <= 4 ? few : many;
  return n + ' ' + w;
}

function dayKey(ts) {
  const d = new Date(ts);
  if (isNaN(d)) return 'unknown';
  // Локальная дата (события хранятся в локальном времени организации)
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

function mean(arr) {
  return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
}

function std(arr, m) {
  if (arr.length < 2) return 0;
  const mu = m === undefined ? mean(arr) : m;
  return Math.sqrt(arr.reduce((a, b) => a + (b - mu) * (b - mu), 0) / (arr.length - 1));
}

const SEVERITY_WEIGHT = { low: 1, medium: 3, high: 7, critical: 12 };
const SEVERITY_ORDER = ['low', 'medium', 'high', 'critical'];

function maxSeverity(a, b) {
  return SEVERITY_ORDER.indexOf(a) >= SEVERITY_ORDER.indexOf(b) ? a : b;
}

function bumpSeverity(s) {
  const i = SEVERITY_ORDER.indexOf(s);
  return SEVERITY_ORDER[Math.min(SEVERITY_ORDER.length - 1, i + 1)];
}

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

module.exports = {
  normalize,
  escapeRe,
  fnv1a,
  prng,
  domainOf,
  domainMatches,
  cleanEmail,
  uid,
  dayKey,
  mean,
  std,
  SEVERITY_WEIGHT,
  SEVERITY_ORDER,
  maxSeverity,
  bumpSeverity,
  escapeHtml,
  plural,
};
