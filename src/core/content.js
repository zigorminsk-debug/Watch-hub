'use strict';
/**
 * Контентный анализ (аналог лингвистического анализа и «текстовых объектов»
 * InfoWatch Traffic Monitor): словари с весами + регулярные выражения.
 */
const { normalize, escapeRe } = require('./util');

const compiledCache = new WeakMap();

function compileTerm(term) {
  const t = normalize(term);
  if (!t) return null;
  const prefix = t.endsWith('*');
  const body = escapeRe(prefix ? t.slice(0, -1) : t).replace(/\\ /g, ' ').replace(/ /g, '\\s+');
  const suffix = prefix ? '[\\p{L}\\p{N}]*' : '[\\p{L}]{0,4}';
  return new RegExp('(?<![\\p{L}\\p{N}])' + body + suffix + '(?![\\p{L}\\p{N}])', 'gu');
}

function compilePolicy(policy) {
  if (compiledCache.has(policy)) return compiledCache.get(policy);
  const dicts = (policy.dictionaries || []).map((d) => ({
    id: d.id,
    name: d.name,
    weight: Number(d.weight) || 1,
    terms: (d.terms || []).map((t) => ({ term: t, re: compileTerm(t) })).filter((x) => x.re),
  }));
  const objects = (policy.textObjects || []).map((o) => {
    let re = null;
    try {
      re = new RegExp(o.pattern, 'giu');
    } catch (_) {
      try { re = new RegExp(o.pattern, 'gi'); } catch (e) { re = null; }
    }
    return { ...o, weight: Number(o.weight) || 1, re };
  }).filter((o) => o.re);
  const honey = (policy.honeytokens || []).filter((h) => h && h.value).map((h) => ({ ...h, norm: normalize(h.value) }));
  const competitorKw = [];
  for (const c of policy.competitors || []) {
    for (const k of c.keywords || []) {
      const re = compileTerm(k);
      if (re) competitorKw.push({ competitor: c.name, term: k, re });
    }
  }
  const compiled = { dicts, objects, honey, competitorKw };
  compiledCache.set(policy, compiled);
  return compiled;
}

function luhn(num) {
  const digits = num.replace(/\D/g, '');
  if (digits.length < 13 || digits.length > 19) return false;
  if (/^(\d)\1+$/.test(digits)) return false;
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

/**
 * Анализ текста.
 * @returns {{categories: Object<string,{name,hits:string[],count:number,score:number}>,
 *           objects: Object<string,{name,count:number,samples:string[]}>,
 *           honeytokens: Array, competitorMentions: Array, score:number}}
 */
function analyzeText(text, policy) {
  const res = { categories: {}, objects: {}, honeytokens: [], competitorMentions: [], score: 0 };
  if (!text) return res;
  const c = compilePolicy(policy);
  const norm = normalize(text);

  for (const d of c.dicts) {
    const hits = new Set();
    let count = 0;
    for (const t of d.terms) {
      t.re.lastIndex = 0;
      const m = norm.match(t.re);
      if (m) { hits.add(t.term); count += m.length; }
    }
    if (hits.size) {
      // Скоринг: вес словаря × (уникальные термины + лог от количества)
      const score = d.weight * (hits.size + Math.log2(1 + count - hits.size));
      res.categories[d.id] = { name: d.name, hits: [...hits], count, score: +score.toFixed(2) };
      res.score += score;
    }
  }

  const raw = String(text);
  for (const o of c.objects) {
    o.re.lastIndex = 0;
    let found = raw.match(o.re) || [];
    if (o.validator === 'luhn') found = found.filter(luhn);
    if (found.length) {
      const uniq = [...new Set(found.map((s) => s.trim()))];
      res.objects[o.id] = { name: o.name, count: uniq.length, samples: uniq.slice(0, 5) };
      res.score += o.weight * Math.min(uniq.length, 50);
    }
  }

  for (const h of c.honey) {
    if (h.norm && norm.includes(h.norm)) {
      res.honeytokens.push({ value: h.value, description: h.description });
      res.score += 50;
    }
  }

  for (const k of c.competitorKw) {
    k.re.lastIndex = 0;
    if (k.re.test(norm)) res.competitorMentions.push({ competitor: k.competitor, term: k.term });
  }

  res.score = +res.score.toFixed(2);
  return res;
}

module.exports = { analyzeText, compilePolicy, compileTerm, luhn };
