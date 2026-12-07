'use strict';
/** Мини-библиотека SVG-графиков без зависимостей. */
window.Charts = {
  COLORS: { low: '#64748b', medium: '#f59e0b', high: '#ef4444', critical: '#b91c1c', total: '#3b82f6', external: '#22d3ee', afterHours: '#a78bfa', risky: '#ef4444' },

  /** Столбчатая диаграмма с накоплением. data: [{label, ...values}], keys: [..] */
  stacked(data, keys, { height = 180, labelEvery = 3 } = {}) {
    if (!data.length) return '<div class="muted small">Нет данных</div>';
    const W = 700, H = height, pad = 22;
    const max = Math.max(1, ...data.map((d) => keys.reduce((s, k) => s + (d[k] || 0), 0)));
    const bw = (W - pad) / data.length;
    let bars = '';
    data.forEach((d, i) => {
      let y = H - pad;
      for (const k of keys) {
        const v = d[k] || 0;
        if (!v) continue;
        const h = (v / max) * (H - pad - 8);
        y -= h;
        bars += `<rect x="${pad + i * bw + 1}" y="${y}" width="${Math.max(1, bw - 2)}" height="${h}" fill="${this.COLORS[k] || '#3b82f6'}" rx="1"><title>${d.label}: ${k} = ${v}</title></rect>`;
      }
      if (i % labelEvery === 0) bars += `<text x="${pad + i * bw}" y="${H - 6}">${String(d.label).slice(5)}</text>`;
    });
    return `<svg viewBox="0 0 ${W} ${H}" width="100%" preserveAspectRatio="none" style="height:${H}px">
      <line x1="${pad}" y1="${H - pad}" x2="${W}" y2="${H - pad}" stroke="#24324f"/><text x="0" y="12">${max}</text>${bars}</svg>`;
  },

  /** Горизонтальные полосы. items: [{label, value, color}] */
  hbars(items) {
    const max = Math.max(1, ...items.map((i) => i.value));
    return items.map((i) => `<div style="display:flex;align-items:center;gap:8px;margin:5px 0">
      <div style="width:150px" class="small">${i.label}</div>
      <div class="bar" style="flex:1"><i style="width:${(i.value / max) * 100}%;background:${i.color || '#3b82f6'}"></i></div>
      <div style="width:40px;text-align:right" class="small">${i.value}</div></div>`).join('');
  },
};
