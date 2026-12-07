'use strict';
/**
 * Цифровые отпечатки документов (аналог «эталонных документов» InfoWatch).
 * Текст режется на шинглы из K слов, каждый хешируется FNV-1a.
 * Совпадение = доля шинглов проверяемого текста, присутствующих в эталоне
 * (containment) — ловит и полные копии, и вставленные фрагменты.
 */
const { normalize, fnv1a } = require('./util');

const K = 5;
const MAX_SHINGLES = 20000;

function words(text) {
  return normalize(text).split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1);
}

function shingles(text, k = K) {
  const w = words(text);
  const set = new Set();
  if (w.length === 0) return set;
  if (w.length < k) { set.add(fnv1a(w.join(' '))); return set; }
  for (let i = 0; i + k <= w.length && set.size < MAX_SHINGLES; i++) {
    set.add(fnv1a(w.slice(i, i + k).join(' ')));
  }
  return set;
}

/** Создание отпечатка эталонного документа (хранится только набор хешей, не текст). */
function makeFingerprint(name, text, category) {
  const s = shingles(text);
  return {
    id: 'fp-' + fnv1a(name + ':' + s.size + ':' + Date.now()).toString(36),
    name,
    category: category || 'Коммерческая тайна',
    createdAt: new Date().toISOString(),
    words: words(text).length,
    hashes: [...s],
  };
}

/**
 * Сравнение текста со всеми эталонами.
 * @returns {Array<{id,name,category,similarity,covered}>} отсортировано по убыванию
 */
function matchFingerprints(text, refs, threshold = 0.3) {
  if (!text || !refs || !refs.length) return [];
  const s = shingles(text);
  if (!s.size) return [];
  const out = [];
  for (const r of refs) {
    if (!r._set) Object.defineProperty(r, '_set', { value: new Set(r.hashes), enumerable: false });
    let inter = 0;
    for (const h of s) if (r._set.has(h)) inter++;
    if (!inter) continue;
    const containment = inter / s.size;        // какая часть текста взята из эталона
    const covered = inter / (r._set.size || 1);  // какая часть эталона утекла
    const similarity = Math.max(containment, covered);
    if (similarity >= threshold) {
      out.push({ id: r.id, name: r.name, category: r.category, similarity: +similarity.toFixed(3), covered: +covered.toFixed(3) });
    }
  }
  return out.sort((a, b) => b.similarity - a.similarity);
}

module.exports = { shingles, makeFingerprint, matchFingerprints, words };
