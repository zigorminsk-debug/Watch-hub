'use strict';
/** Генерация автономного HTML-отчёта для руководства / службы безопасности. */
const { escapeHtml: h } = require('./util');

const SEV_RU = { low: 'Низкий', medium: 'Средний', high: 'Высокий', critical: 'Критический' };
const SEV_COLOR = { low: '#6b7280', medium: '#d97706', high: '#dc2626', critical: '#7c1d1d' };

function buildReport(result, data) {
  const s = result.stats;
  const now = new Date().toLocaleString('ru-RU');
  const risks = result.risks.filter((r) => r.score >= 25);
  const incidents = result.incidents.filter((i) => ['high', 'critical'].includes(i.severity) && i.status !== 'false_positive');
  const sev = (x) => `<span style="color:${SEV_COLOR[x]};font-weight:600">${SEV_RU[x] || x}</span>`;
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>Watch-Hub — отчёт</title>
<style>body{font-family:Segoe UI,Arial,sans-serif;margin:32px;color:#111}h1{margin:0}table{border-collapse:collapse;width:100%;margin:12px 0 28px}
td,th{border:1px solid #ddd;padding:6px 8px;font-size:13px;vertical-align:top}th{background:#f3f4f6;text-align:left}.muted{color:#666}
.kpi{display:inline-block;margin:8px 16px 8px 0;padding:10px 16px;border:1px solid #ddd;border-radius:8px}.kpi b{font-size:22px;display:block}</style></head><body>
<h1>Отчёт Watch-Hub: инсайдерские риски</h1>
<p class="muted">${h(data.policy.companyName)} • сформирован ${h(now)}${s.period ? ` • период ${s.period.from} — ${s.period.to}` : ''}</p>
<p class="muted">Документ содержит сведения ограниченного распространения. Результаты автоматического анализа являются основанием для проверки, а не доказательством вины.</p>
<div><span class="kpi"><b>${s.events}</b>событий</span><span class="kpi"><b>${s.incidents}</b>инцидентов</span><span class="kpi"><b>${s.findings}</b>паттернов сговора/КИ</span><span class="kpi"><b>${s.highRiskUsers}</b>сотрудников с высоким риском</span></div>
<h2>Сотрудники в зоне риска</h2>
<table><tr><th>Сотрудник</th><th>Отдел</th><th>Риск</th><th>Группы риска</th><th>Основные факторы</th></tr>
${risks.map((r) => `<tr><td>${h(r.name)}<br><span class="muted">${h(r.user)}${r.status === 'notice' ? ' • увольняется' : ''}</span></td><td>${h(r.department)}</td><td><b>${r.score}</b></td>
<td>${r.riskGroups.map((g) => h(g.name)).join('<br>')}</td><td>${r.topFactors.slice(0, 5).map((f) => `${h(f.text)}${f.count > 1 ? ' ×' + f.count : ''}`).join('<br>')}</td></tr>`).join('')}
</table>
<h2>Паттерны сговора, аффилированности, закупок</h2>
<table><tr><th>Тип</th><th>Уровень</th><th>Участники</th><th>Описание</th></tr>
${result.findings.filter((f) => f.status !== 'false_positive').map((f) => `<tr><td>${h(f.title)}</td><td>${sev(f.severity)}</td><td>${h(f.users.join(', '))}</td><td>${h(f.details)}</td></tr>`).join('')}
</table>
<h2>Инциденты высокого и критического уровня</h2>
<table><tr><th>Время</th><th>Сотрудник</th><th>Канал</th><th>Инцидент</th><th>Уровень</th><th>Детали</th><th>Статус</th></tr>
${incidents.map((i) => `<tr><td>${h(String(i.ts).replace('T', ' ').slice(0, 16))}</td><td>${h(i.user)}</td><td>${h(i.channel)}</td><td>${h(i.title)}</td><td>${sev(i.severity)}</td><td>${h(i.details)}</td><td>${h(i.status)}</td></tr>`).join('')}
</table>
</body></html>`;
}

module.exports = { buildReport };
