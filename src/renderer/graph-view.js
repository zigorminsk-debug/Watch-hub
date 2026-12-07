'use strict';
/**
 * Визуализация графа коммуникаций (force-directed layout на canvas).
 * Узлы: сотрудники (цвет = уровень риска), внешние адреса (личные, конкуренты, контрагенты).
 * Рёбра: красные — ретрансляция/подозрительные, оранжевые — конфиденциальное содержимое.
 */
window.GraphView = function GraphView(canvas, data, { onNodeClick, colorBy = 'risk' } = {}) {
  const ctx = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  let W = 0, H = 0;
  const resize = () => {
    W = canvas.clientWidth; H = canvas.clientHeight;
    canvas.width = W * dpr; canvas.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };
  resize();

  const KIND_COLOR = { competitor: '#e11d48', personal: '#f59e0b', counterparty: '#10b981', external: '#94a3b8' };
  const riskColor = (r) => (r >= 75 ? '#b91c1c' : r >= 50 ? '#ef4444' : r >= 25 ? '#f59e0b' : '#3b82f6');
  const COMMUNITY = ['#3b82f6', '#10b981', '#a855f7', '#f59e0b', '#ec4899', '#14b8a6', '#eab308', '#6366f1', '#84cc16', '#f97316', '#06b6d4', '#d946ef'];
  const communityColor = (c) => (c === undefined || c === null ? '#94a3b8' : COMMUNITY[c % COMMUNITY.length]);
  const nodes = data.nodes.map((n, i) => ({ ...n, x: W / 2 + Math.cos(i) * 200 * Math.random(), y: H / 2 + Math.sin(i) * 200 * Math.random(), vx: 0, vy: 0 }));
  const idx = new Map(nodes.map((n) => [n.id, n]));
  const edges = data.edges.map((e) => ({ ...e, s: idx.get(e.source), t: idx.get(e.target) })).filter((e) => e.s && e.t);
  for (const n of nodes) n.r = n.kind === 'employee' ? 7 + Math.min(10, (n.risk || 0) / 10) : 6;

  let view = { x: 0, y: 0, k: 1 };
  let drag = null, hover = null, pan = null, alpha = 1;

  function tick() {
    const k = Math.sqrt((W * H) / Math.max(1, nodes.length)) * 0.55;
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j];
        let dx = a.x - b.x, dy = a.y - b.y;
        let d2 = dx * dx + dy * dy || 0.01;
        if (d2 > 250000) continue;
        const f = (k * k) / d2 * 0.05 * alpha;
        a.vx += dx * f; a.vy += dy * f; b.vx -= dx * f; b.vy -= dy * f;
      }
    }
    for (const e of edges) {
      const dx = e.t.x - e.s.x, dy = e.t.y - e.s.y;
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      const f = ((d - k * 0.8) / d) * 0.04 * alpha;
      e.s.vx += dx * f; e.s.vy += dy * f; e.t.vx -= dx * f; e.t.vy -= dy * f;
    }
    for (const n of nodes) {
      n.vx += (W / 2 - n.x) * 0.002 * alpha; n.vy += (H / 2 - n.y) * 0.002 * alpha;
      if (n === drag) continue;
      n.x += n.vx; n.y += n.vy; n.vx *= 0.6; n.vy *= 0.6;
    }
    alpha = Math.max(0.02, alpha * 0.985);
  }

  function draw() {
    ctx.clearRect(0, 0, W, H);
    ctx.save();
    ctx.translate(view.x, view.y); ctx.scale(view.k, view.k);
    for (const e of edges) {
      const bad = e.relay || e.suspicious || e.conspiracy;
      ctx.strokeStyle = bad ? 'rgba(239,68,68,.9)' : e.night ? 'rgba(168,85,247,.85)' : e.sensitive ? 'rgba(245,158,11,.75)' : 'rgba(100,116,139,.35)';
      ctx.lineWidth = Math.min(6, 0.6 + Math.log2(1 + e.count) * 0.6) + (bad ? 1.5 : 0);
      ctx.setLineDash(e.relay ? [6, 4] : []);
      ctx.beginPath(); ctx.moveTo(e.s.x, e.s.y); ctx.lineTo(e.t.x, e.t.y); ctx.stroke();
    }
    ctx.setLineDash([]);
    for (const n of nodes) {
      ctx.fillStyle = colorBy === 'community' ? communityColor(n.community) : n.kind === 'employee' ? riskColor(n.risk || 0) : KIND_COLOR[n.kind] || '#94a3b8';
      ctx.beginPath();
      if (n.kind === 'employee') ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
      else { ctx.rect(n.x - n.r, n.y - n.r, n.r * 2, n.r * 2); }
      ctx.fill();
      if (n === hover) { ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.stroke(); }
      if (view.k > 0.6 && (n.kind !== 'employee' || (n.risk || 0) >= 25 || n === hover || nodes.length < 60)) {
        ctx.fillStyle = '#cbd5e1'; ctx.font = '11px Segoe UI, sans-serif';
        ctx.fillText(n.kind === 'employee' ? (n.label || n.id).split(' ')[0] : n.id, n.x + n.r + 3, n.y + 4);
      }
    }
    ctx.restore();
    if (hover) {
      const lines = [hover.label || hover.id, hover.kind === 'employee' ? `${hover.department || ''} • риск ${hover.risk || 0}${hover.community !== undefined ? ' • сообщество ' + (hover.community + 1) : ''}` : ({ competitor: 'Конкурент', personal: 'Личная почта', counterparty: 'Контрагент', external: 'Внешний адрес' }[hover.kind] || hover.kind) + (hover.competitor ? ': ' + hover.competitor : '')];
      ctx.font = '12px Segoe UI, sans-serif';
      const w = Math.max(...lines.map((l) => ctx.measureText(l).width)) + 16;
      const px = Math.min(W - w - 4, hover.x * view.k + view.x + 12), py = hover.y * view.k + view.y + 12;
      ctx.fillStyle = 'rgba(15,23,42,.95)'; ctx.strokeStyle = '#24324f';
      ctx.fillRect(px, py, w, 40); ctx.strokeRect(px, py, w, 40);
      ctx.fillStyle = '#e5e9f2'; ctx.fillText(lines[0], px + 8, py + 16);
      ctx.fillStyle = '#8b98b3'; ctx.fillText(lines[1], px + 8, py + 32);
    }
  }

  let raf;
  function loop() { tick(); draw(); raf = requestAnimationFrame(loop); }
  for (let i = 0; i < 150; i++) tick();
  loop();

  const toWorld = (ev) => {
    const r = canvas.getBoundingClientRect();
    return { x: (ev.clientX - r.left - view.x) / view.k, y: (ev.clientY - r.top - view.y) / view.k };
  };
  const hit = (p) => nodes.find((n) => (n.x - p.x) ** 2 + (n.y - p.y) ** 2 <= (n.r + 3) ** 2);
  let moved = false;
  canvas.onmousedown = (ev) => {
    const p = toWorld(ev); moved = false;
    const n = hit(p);
    if (n) { drag = n; alpha = Math.max(alpha, 0.3); } else pan = { x: ev.clientX - view.x, y: ev.clientY - view.y };
  };
  canvas.onmousemove = (ev) => {
    const p = toWorld(ev);
    if (drag) { drag.x = p.x; drag.y = p.y; moved = true; return; }
    if (pan) { view.x = ev.clientX - pan.x; view.y = ev.clientY - pan.y; moved = true; return; }
    hover = hit(p) || null;
    canvas.style.cursor = hover ? 'pointer' : 'grab';
  };
  window.addEventListener('mouseup', () => {
    if (drag && !moved && onNodeClick) onNodeClick(drag);
    drag = null; pan = null;
  });
  canvas.onwheel = (ev) => {
    ev.preventDefault();
    const r = canvas.getBoundingClientRect();
    const mx = ev.clientX - r.left, my = ev.clientY - r.top;
    const k2 = Math.min(4, Math.max(0.2, view.k * (ev.deltaY < 0 ? 1.1 : 0.9)));
    view.x = mx - ((mx - view.x) * k2) / view.k; view.y = my - ((my - view.y) * k2) / view.k; view.k = k2;
  };
  const ro = new ResizeObserver(resize); ro.observe(canvas);

  return { destroy() { cancelAnimationFrame(raf); ro.disconnect(); } };
};
