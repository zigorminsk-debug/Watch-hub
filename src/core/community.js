'use strict';
/**
 * Выявление сообществ в графе: алгоритм Louvain (Blondel et al., 2008) для взвешенного
 * неориентированного графа. Детерминирован: узлы обходятся в отсортированном порядке.
 *
 * louvain(ids, edges) → { community: Map(id → номер), communities: [[id…]], modularity }
 *   ids   — массив идентификаторов узлов;
 *   edges — массив [a, b, weight].
 */

function buildLevel(n, edges) {
  const adj = Array.from({ length: n }, () => new Map());
  for (const [a, b, w] of edges) {
    if (!(w > 0)) continue;
    if (a === b) { adj[a].set(a, (adj[a].get(a) || 0) + 2 * w); continue; }
    adj[a].set(b, (adj[a].get(b) || 0) + w);
    adj[b].set(a, (adj[b].get(a) || 0) + w);
  }
  return adj;
}

/** Один уровень: локальное перемещение узлов. Возвращает массив номеров сообществ и флаг улучшения. */
function moveNodes(adj, resolution) {
  const n = adj.length;
  const k = adj.map((m) => { let s = 0; for (const w of m.values()) s += w; return s; });
  const m2 = k.reduce((a, b) => a + b, 0);
  const comm = Array.from({ length: n }, (_, i) => i);
  const tot = k.slice();
  if (!m2) return { comm, improved: false };
  let improved = false;
  for (let pass = 0; pass < 50; pass++) {
    let moved = 0;
    for (let i = 0; i < n; i++) {
      const ci = comm[i];
      // веса связей i с соседними сообществами
      const links = new Map();
      for (const [j, w] of adj[i]) {
        if (j === i) continue;
        links.set(comm[j], (links.get(comm[j]) || 0) + w);
      }
      tot[ci] -= k[i];
      let best = ci;
      let bestGain = (links.get(ci) || 0) - resolution * tot[ci] * k[i] / m2;
      const cand = [...links.keys()].sort((a, b) => a - b);
      for (const c of cand) {
        const gain = links.get(c) - resolution * tot[c] * k[i] / m2;
        if (gain > bestGain + 1e-12) { bestGain = gain; best = c; }
      }
      tot[best] += k[i];
      if (best !== ci) { comm[i] = best; moved++; improved = true; }
    }
    if (!moved) break;
  }
  return { comm, improved };
}

function modularity(adj, comm, resolution = 1) {
  const k = adj.map((m) => { let s = 0; for (const w of m.values()) s += w; return s; });
  const m2 = k.reduce((a, b) => a + b, 0);
  if (!m2) return 0;
  const inW = new Map();
  const tot = new Map();
  for (let i = 0; i < adj.length; i++) {
    tot.set(comm[i], (tot.get(comm[i]) || 0) + k[i]);
    for (const [j, w] of adj[i]) if (comm[j] === comm[i]) inW.set(comm[i], (inW.get(comm[i]) || 0) + w);
  }
  let q = 0;
  for (const [c, t] of tot) q += (inW.get(c) || 0) / m2 - resolution * (t / m2) ** 2;
  return q;
}

function louvain(ids, edges, opts = {}) {
  const resolution = opts.resolution || 1;
  const order = [...new Set(ids)].sort();
  const index = new Map(order.map((id, i) => [id, i]));
  const baseEdges = [];
  for (const [a, b, w] of edges) {
    if (!index.has(a) || !index.has(b)) continue;
    baseEdges.push([index.get(a), index.get(b), Number(w) || 0]);
  }
  let adj = buildLevel(order.length, baseEdges);
  const baseAdj = adj;
  // membership[i] — сообщество исходного узла i на текущем уровне
  let membership = order.map((_, i) => i);
  for (let level = 0; level < 20; level++) {
    const { comm, improved } = moveNodes(adj, resolution);
    if (!improved) break;
    // перенумерация сообществ 0..c-1
    const renum = new Map();
    for (const c of comm) if (!renum.has(c)) renum.set(c, renum.size);
    membership = membership.map((x) => renum.get(comm[x]));
    // агрегирование
    const agg = [];
    for (let i = 0; i < adj.length; i++) {
      for (const [j, w] of adj[i]) {
        const a = renum.get(comm[i]), b = renum.get(comm[j]);
        if (i === j) agg.push([a, a, w / 2]);
        else if (i < j) agg.push([a, b, w]);
      }
    }
    adj = buildLevel(renum.size, agg);
  }
  // итоговая нумерация по размеру сообщества (крупные — первыми), затем по первому id
  const groups = new Map();
  membership.forEach((c, i) => { if (!groups.has(c)) groups.set(c, []); groups.get(c).push(order[i]); });
  const communities = [...groups.values()].sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));
  const community = new Map();
  communities.forEach((list, ci) => { for (const id of list) community.set(id, ci); });
  return { community, communities, modularity: +modularity(baseAdj, order.map((id) => community.get(id)), resolution).toFixed(4) };
}

module.exports = { louvain, modularity };
