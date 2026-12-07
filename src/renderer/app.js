'use strict';
/* global API, Charts, GraphView, Markdown */
/**
 * Watch-Hub — интерфейс (vanilla JS, без сборки).
 * Каждое представление — функция views.<name>() → рендер в #view.
 */
(function () {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const view = $('#view');
  const SEV_RU = { low: 'Низкий', medium: 'Средний', high: 'Высокий', critical: 'Критический', none: 'Нет' };
  const STATUS_RU = { new: 'Новый', in_review: 'На проверке', confirmed: 'Подтверждён', false_positive: 'Ложное срабатывание' };
  const FINDING_TYPES = { RELAY: 'Ретрансляция', SHARED_EXT: 'Общий внешний контакт', UNUSUAL_LINK: 'Нетипичная связь', NIGHT_LINK: 'Ночная переписка', SYNC: 'Синхронные действия', AFFILIATION: 'Аффилированность', DEAL_CONC: 'Концентрация сделок', OVERPRICE: 'Переплата', SPLIT_PURCHASE: 'Дробление закупки' };
  const CH_RU = { email: 'Почта', messenger: 'Мессенджер', web: 'Веб', cloud: 'Облако', usb: 'USB', print: 'Печать', file: 'Файлы', logon: 'Вход', phone: 'Телефон' };
  const KIND_RU = { internal: 'внутренний', personal: 'личная почта', competitor: 'конкурент', counterparty: 'контрагент', external: 'внешний' };
  const EMP_STATUS = { active: 'Работает', notice: 'Увольняется', dismissal: 'Уволен', probation: 'Испытательный срок' };
  const TITLES = { dashboard: 'Обзор', incidents: 'Инциденты', risks: 'Риски сотрудников', timeline: 'Хронология событий', graph: 'Граф связей', findings: 'Сговоры, аффилированность, закупки', behavior: 'Поведенческая аналитика (UEBA)', traps: 'Ловушки и невидимые метки', policies: 'Политики обнаружения', data: 'Данные и интеграции', connectors: 'Коннекторы к источникам', audit: 'Журнал действий пользователей', admin: 'Администрирование: пользователи, шифрование, обновления', help: 'Справка: вопросы и ответы, руководство, справочники', deploy: 'Инструкция по внедрению' };
  // Право, нужное для пункта меню (остальные — «view»); сервер проверяет права сам, интерфейс лишь прячет недоступное
  const VIEW_PERMS = { data: 'data', connectors: 'connectors', audit: 'audit', admin: 'admin' };
  let me = null; // { login, name, role, roleLabel, perms, via } — текущий пользователь
  let authMode = 'open';
  const may = (perm) => !me || (me.perms || []).includes(perm);

  const sev = (s) => `<span class="sev ${esc(s)}">${SEV_RU[s] || esc(s)}</span>`;
  const fmtTs = (t) => (t ? String(t).replace('T', ' ').slice(0, 16) : '');
  const riskColor = (r) => (r >= 75 ? '#b91c1c' : r >= 50 ? '#ef4444' : r >= 25 ? '#f59e0b' : r > 0 ? '#3b82f6' : '#10b981');
  const scoreBar = (r) => `<div class="row" style="gap:8px"><span class="score" style="color:${riskColor(r)}">${r}</span><div class="bar"><i style="width:${r}%;background:${riskColor(r)}"></i></div></div>`;

  let current = 'dashboard';
  let graphInstance = null;

  function toast(msg, error) {
    const t = $('#toast');
    t.textContent = msg;
    t.className = 'toast' + (error ? ' error' : '');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.add('hidden'), error ? 7000 : 3500);
  }

  async function call(method, arg) {
    try { return await API.call(method, arg); } catch (e) { toast(e.message, true); throw e; }
  }

  function openDrawer(html) { $('#drawerBody').innerHTML = html; $('#drawer').classList.remove('hidden'); $('#drawerBody').scrollTop = 0; }
  function closeDrawer() { $('#drawer').classList.add('hidden'); }
  $('#drawer').addEventListener('click', (e) => { if (e.target.id === 'drawer') closeDrawer(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDrawer(); });

  async function go(name) {
    if (VIEW_PERMS[name] && !may(VIEW_PERMS[name])) name = 'dashboard';
    current = name;
    if (graphInstance) { graphInstance.destroy(); graphInstance = null; }
    $$('#nav a').forEach((a) => a.classList.toggle('active', a.dataset.view === name));
    $('#viewTitle').textContent = TITLES[name] || name;
    view.innerHTML = '<div class="muted">Загрузка…</div>';
    try {
      await views[name]();
    } catch (e) {
      view.innerHTML = `<div class="empty"><h2>Ошибка</h2><p>${esc(e.message)}</p></div>`;
    }
    refreshFoot();
  }
  $$('#nav a').forEach((a) => a.addEventListener('click', () => go(a.dataset.view)));

  async function refreshFoot() {
    const s = await API.call('getState').catch(() => null);
    if (!s) return;
    $('#company').textContent = s.companyName || '';
    $('#sidebarFoot').innerHTML = `Событий: ${s.counts.events}<br>Сотрудников: ${s.counts.employees}<br>Эталонов: ${s.counts.fingerprints}<br><span title="${esc(s.dataFile)}">Режим: ${API.isElectron ? 'настольное приложение' : 'браузер (dev)'}</span>`;
  }

  // Справка по текущему разделу: кнопка вверху и F1
  const helpHere = () => (current === 'help' || current === 'deploy' ? openHelp('faq') : HELP_SECTIONS[current] ? openHelp('guide', HELP_SECTIONS[current]) : openDeploy());
  $('#btnHelp').addEventListener('click', () => helpHere());
  document.addEventListener('keydown', (e) => { if (e.key === 'F1' && $('#loginScreen').classList.contains('hidden')) { e.preventDefault(); helpHere(); } });

  $('#btnReport').addEventListener('click', async () => {
    const r = await call('exportReport');
    const res = await API.save(r.filename, r.html, 'text/html;charset=utf-8');
    if (res && !res.canceled) toast('Отчёт сохранён: ' + (res.path || r.filename));
  });

  function emptyState() {
    view.innerHTML = `<div class="empty"><h2>Данных пока нет</h2>
      <p>Импортируйте события (почта, веб, USB, печать, файлы), справочник сотрудников и контрагентов —<br>или загрузите демонстрационный набор с готовыми сценариями угроз.</p>
      <p><button class="btn primary" id="eDemo">Загрузить демо-данные</button> <button class="btn" id="eImp">Импорт данных</button></p>
      <p><button class="btn" id="eSetup">Инструкция по внедрению</button> <button class="btn" id="eFaq">Вопросы и ответы</button></p></div>`;
    $('#eSetup').onclick = () => openDeploy();
    $('#eFaq').onclick = () => openHelp('faq');
    if (!may('admin')) { $('#eDemo').remove(); $('#eImp').classList.toggle('hidden', !may('data')); }
    if ($('#eDemo')) $('#eDemo').onclick = async () => { await call('loadDemo'); toast('Демо-данные загружены'); go('dashboard'); };
    $('#eImp').onclick = () => go('data');
  }

  // =====================================================================
  const views = {};

  views.dashboard = async () => {
    const st = await call('getState');
    if (!st.counts.events) return emptyState();
    const [d, setup] = await Promise.all([call('getDashboard'), call('getSetupChecklist').catch(() => null)]);
    const s = d.stats;
    const next = setup && setup.steps.find((x) => !x.done && !x.optional);
    const setupBanner = setup && next ? `<div class="card setup-mini"><div class="row" style="gap:12px;flex-wrap:wrap"><b>Внедрение: ${setup.done} из ${setup.total} шагов</b>
      <div class="bar" style="flex:1;max-width:260px"><i style="width:${Math.round((100 * setup.done) / setup.total)}%;background:var(--accent)"></i></div>
      <span class="small muted">Следующий шаг: ${esc(next.title)}</span><span class="spacer"></span><button class="btn sm primary" id="dSetup">Открыть инструкцию по внедрению</button></div></div>` : '';
    const crit = (s.bySeverity.critical || 0), high = (s.bySeverity.high || 0);
    view.innerHTML = `${setupBanner}
      <div class="grid g5">
        <div class="card kpi"><div class="v">${s.events.toLocaleString('ru-RU')}</div><div class="l">событий${s.period ? ` за ${s.period.days} дн.` : ''}</div></div>
        <div class="card kpi ${crit ? 'alert' : ''}"><div class="v">${crit}</div><div class="l">критических инцидентов</div></div>
        <div class="card kpi"><div class="v">${high}</div><div class="l">высокого уровня</div></div>
        <div class="card kpi ${s.findings ? 'alert' : ''}"><div class="v">${s.findings}</div><div class="l">паттернов сговора / КИ</div></div>
        <div class="card kpi ${s.highRiskUsers ? 'alert' : ''}"><div class="v">${s.highRiskUsers}</div><div class="l">сотрудников с риском ≥ 50</div></div>
      </div>
      <div class="grid g-21" style="margin-top:16px">
        <div class="card"><h3>Инциденты по дням</h3>${Charts.stacked(d.incidentsByDay.map((x) => ({ label: x.day, ...x })), ['low', 'medium', 'high', 'critical'])}
          <div class="legend"><span><i style="background:#64748b"></i>низкий</span><span><i style="background:#f59e0b"></i>средний</span><span><i style="background:#ef4444"></i>высокий</span><span><i style="background:#b91c1c"></i>критический</span></div></div>
        <div class="card"><h3>Распределение риска</h3>${Charts.hbars(d.riskDistribution.map((x) => ({ label: SEV_RU[x.level], value: x.count, color: { critical: '#b91c1c', high: '#ef4444', medium: '#f59e0b', low: '#3b82f6', none: '#10b981' }[x.level] })))}
          <h3 style="margin-top:16px">Группы возможного сговора</h3>
          ${d.groups.length ? d.groups.map((g) => `<div class="list-item"><b>${g.id}</b>: ${g.members.map((m) => `<a data-emp="${esc(m)}">${esc(m)}</a>`).join(', ')}<div class="small muted">${g.findings} сигналов: ${g.types.map((t) => FINDING_TYPES[t] || t).join(', ')}${(g.external || []).length ? ' • внешние: ' + g.external.map(esc).join(', ') : ''}</div></div>`).join('') : '<div class="muted small">Не выявлено</div>'}
        </div>
      </div>
      <div class="grid g2" style="margin-top:16px">
        <div class="card"><h3>Сотрудники с наибольшим риском <a data-go="risks" class="small">все →</a></h3>
          <table><tr><th>Сотрудник</th><th>Риск</th><th>Группы риска</th></tr>
          ${d.topRisks.map((r) => `<tr class="click" data-emp="${esc(r.user)}"><td>${esc(r.name)}<div class="small muted">${esc(r.department)}${r.status === 'notice' ? ' • <span style="color:#fbbf24">увольняется</span>' : ''}</div></td><td style="width:150px">${scoreBar(r.score)}</td><td>${r.riskGroups.map((g) => `<span class="chip">${esc(g.name)}</span>`).join('')}</td></tr>`).join('')}</table></div>
        <div class="card"><h3>Последние серьёзные инциденты <a data-go="incidents" class="small">все →</a></h3>
          <table>${d.recentCritical.map((i) => `<tr class="click" data-inc="${i.id}"><td style="width:100px" class="small muted">${fmtTs(i.ts)}</td><td>${esc(i.title)}<div class="small muted">${esc(i.user)} • ${CH_RU[i.channel] || i.channel}</div></td><td>${sev(i.severity)}</td></tr>`).join('') || '<tr><td class="muted">Нет</td></tr>'}</table></div>
      </div>
      <div class="card" style="margin-top:16px"><h3>Паттерны сговора, аффилированности и закупок <a data-go="findings" class="small">подробнее →</a></h3>
        <table>${d.findings.map((f) => `<tr><td style="width:110px">${sev(f.severity)}</td><td><b>${esc(f.title)}</b><div class="small muted">${esc(f.details)}</div></td><td style="width:200px">${f.users.map((u) => `<a data-emp="${esc(u)}">${esc(u)}</a>`).join(', ')}</td></tr>`).join('') || '<tr><td class="muted">Не выявлено</td></tr>'}</table></div>`;
    if ($('#dSetup')) $('#dSetup').onclick = () => openDeploy();
    bindCommon();
  };

  function bindCommon(root = view) {
    $$('[data-emp]', root).forEach((x) => x.addEventListener('click', (e) => { e.stopPropagation(); showEmployee(x.dataset.emp); }));
    $$('[data-inc]', root).forEach((x) => x.addEventListener('click', () => showIncident(x.dataset.inc)));
    $$('[data-go]', root).forEach((x) => x.addEventListener('click', () => go(x.dataset.go)));
  }

  /** Кнопки выгрузки таблицы (XLSX / CSV) — только при праве «report». */
  const exportButtons = (kind) => (may('report') ? `<span class="row" style="gap:6px"><button class="btn sm" data-xport="${kind}" data-fmt="xlsx" title="Выгрузить в Excel">⇩ XLSX</button><button class="btn sm" data-xport="${kind}" data-fmt="csv" title="CSV: UTF-8, разделитель «;»">⇩ CSV</button></span>` : '');

  function bindExport(filterFn, root = view) {
    $$('[data-xport]', root).forEach((b) => b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        const r = await call('exportTable', { kind: b.dataset.xport, format: b.dataset.fmt, filter: filterFn ? filterFn() : {} });
        const s = await API.save(r.filename, r.base64, r.mime, true);
        if (s && !s.canceled) toast(`Выгружено строк: ${r.rows} → ${s.path || r.filename}`);
      } catch (_) { /* ошибка уже показана */ } finally { b.disabled = false; }
    }));
  }

  // =====================================================================
  const incFilter = { severity: '', status: '', rule: '', q: '' };
  views.incidents = async () => {
    const st = await call('getState');
    if (!st.counts.events) return emptyState();
    const r = await call('listIncidents', { ...incFilter, limit: 500 });
    view.innerHTML = `
      <div class="toolbar">
        <select id="fSev"><option value="">Все уровни</option>${['critical', 'high', 'medium', 'low'].map((s) => `<option value="${s}" ${incFilter.severity === s ? 'selected' : ''}>${SEV_RU[s]}</option>`).join('')}</select>
        <select id="fStatus"><option value="">Все статусы</option>${Object.entries(STATUS_RU).map(([k, v]) => `<option value="${k}" ${incFilter.status === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
        <select id="fRule"><option value="">Все правила</option>${r.rules.sort().map((x) => `<option ${incFilter.rule === x ? 'selected' : ''}>${x}</option>`).join('')}</select>
        <input id="fQ" placeholder="Поиск…" value="${esc(incFilter.q)}" style="width:240px">
        <span class="spacer"></span><span class="muted">Найдено: ${r.total}${r.total > r.items.length ? ` (показано ${r.items.length})` : ''}</span>${exportButtons('incidents')}
      </div>
      <div class="card" style="padding:0"><table>
        <tr><th>Время</th><th>Сотрудник</th><th>Канал</th><th>Инцидент</th><th>Уровень</th><th>Статус</th></tr>
        ${r.items.map((i) => `<tr class="click" data-inc="${i.id}"><td class="small muted" style="white-space:nowrap">${fmtTs(i.ts)}</td><td>${esc(i.user)}</td><td>${CH_RU[i.channel] || esc(i.channel)}</td>
          <td>${esc(i.title)}<div class="small muted">${esc(i.details).slice(0, 180)}</div></td><td>${sev(i.severity)}</td><td><span class="status ${i.status}">${STATUS_RU[i.status]}</span></td></tr>`).join('')}
      </table></div>`;
    const upd = () => { incFilter.severity = $('#fSev').value; incFilter.status = $('#fStatus').value; incFilter.rule = $('#fRule').value; incFilter.q = $('#fQ').value; go('incidents'); };
    ['#fSev', '#fStatus', '#fRule'].forEach((s) => $(s).addEventListener('change', upd));
    $('#fQ').addEventListener('keydown', (e) => { if (e.key === 'Enter') upd(); });
    bindExport(() => ({ ...incFilter }));
    bindCommon();
  };

  function highlight(text, terms) {
    let out = esc(text);
    const list = [...new Set(terms)].filter(Boolean).map((t) => t.replace(/\*$/, '')).sort((a, b) => b.length - a.length);
    for (const t of list) {
      const re = new RegExp('(' + esc(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/е/g, '[её]') + ')', 'giu');
      out = out.replace(re, '<mark>$1</mark>');
    }
    return out;
  }

  function statusControls(id, status, comment) {
    return `<div class="card" style="margin-top:16px"><h3>Решение аналитика</h3>
      <div class="row"><select id="stSel">${Object.entries(STATUS_RU).map(([k, v]) => `<option value="${k}" ${status === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
      <button class="btn primary" id="stSave" data-id="${id}" style="flex:0 0 auto">Сохранить</button></div>
      <label>Комментарий</label><textarea id="stComment" rows="3">${esc(comment || '')}</textarea>
      <div class="small muted" style="margin-top:6px">«Ложное срабатывание» исключает сигнал из расчёта риска, «Подтверждён» — увеличивает его вес ×1.5.</div></div>`;
  }
  function bindStatus(after) {
    const b = $('#stSave');
    if (!b) return;
    b.onclick = async () => {
      await call('setStatus', { id: b.dataset.id, status: $('#stSel').value, comment: $('#stComment').value });
      toast('Статус сохранён');
      closeDrawer();
      if (after) after(); else go(current);
    };
  }

  async function showIncident(id) {
    const r = await call('getIncident', { id });
    const i = r.incident, ev = r.event || {}, a = r.analysis || {};
    const terms = Object.values((a.analysis || {}).categories || {}).flatMap((c) => c.hits);
    const body = [ev.subject ? 'Тема: ' + ev.subject : '', ev.text || '', ...(ev.attachments || []).map((x) => `\n— Вложение «${x.name}»${x.size ? ' (' + Math.round(x.size / 1024) + ' КБ)' : ''}${x.encrypted ? ' [ЗАШИФРОВАНО]' : ''}${x.ocr ? ` [текст распознан OCR, уверенность ${x.ocrConfidence || 0}%]` : ''}\n${(x.text || '').slice(0, 3000)}`)].filter(Boolean).join('\n');
    openDrawer(`
      <h2>${esc(i.title)} ${sev(i.severity)}</h2>
      <div class="kv">
        <div>Время</div><div>${fmtTs(i.ts)}${a.afterHours ? ' <span class="chip warn">нерабочее время</span>' : ''}</div>
        <div>Сотрудник</div><div><a data-emp="${esc(i.user)}">${esc(i.user)}</a></div>
        <div>Канал</div><div>${CH_RU[ev.channel] || esc(ev.channel)} ${ev.action ? '/ ' + esc(ev.action) : ''}</div>
        <div>Правило</div><div><code>${esc(i.rule)}</code></div>
        <div>Детали</div><div>${esc(i.details)}</div>
        ${ev.from ? `<div>От</div><div>${esc(ev.from)}</div>` : ''}
        ${(a.recipients || []).length ? `<div>Кому</div><div>${a.recipients.map((x) => `${esc(x.addr)} <span class="chip ${['competitor', 'personal'].includes(x.kind) ? 'warn' : ''}">${KIND_RU[x.kind] || x.kind}${x.competitor ? ': ' + esc(x.competitor) : ''}</span>`).join('<br>')}</div>` : ''}
        ${ev.url ? `<div>URL</div><div>${esc(ev.url)}</div>` : ''}
        ${ev.path ? `<div>Путь</div><div>${esc(ev.path)}</div>` : ''}
        ${ev.device ? `<div>Устройство</div><div>${esc(ev.device)}</div>` : ''}
        ${ev.files ? `<div>Файлов</div><div>${esc(ev.files)}</div>` : ''}
      </div>
      ${Object.keys((a.analysis || {}).categories || {}).length ? `<h3>Категории содержимого</h3>${Object.values(a.analysis.categories).map((c) => `<div class="small"><b>${esc(c.name)}</b>: ${c.hits.map(esc).join(', ')}</div>`).join('')}` : ''}
      ${Object.keys((a.analysis || {}).objects || {}).length ? `<h3>Текстовые объекты</h3>${Object.values(a.analysis.objects).map((o) => `<span class="chip">${esc(o.name)}: ${o.count}</span>`).join('')}` : ''}
      ${(a.fingerprints || []).length ? `<h3>Эталонные документы</h3>${a.fingerprints.map((f) => `<div class="small">«${esc(f.name)}» — совпадение ${(f.similarity * 100).toFixed(0)}%</div>`).join('')}` : ''}
      ${body ? `<h3>Содержимое</h3><pre class="msg">${highlight(body, terms)}</pre>` : ''}
      ${r.related.length ? `<h3>Другие инциденты по этому событию</h3>${r.related.map((x) => `<div class="small">${sev(x.severity)} ${esc(x.title)}</div>`).join('')}` : ''}
      ${statusControls(i.id, i.status, i.comment)}`);
    bindCommon($('#drawerBody'));
    bindStatus();
  }

  // =====================================================================
  views.risks = async () => {
    const st = await call('getState');
    if (!st.counts.events) return emptyState();
    const list = await call('listRisks');
    view.innerHTML = `<div class="toolbar"><input id="rq" placeholder="Фильтр по имени/отделу…" style="width:280px"><span class="spacer"></span>
      <span class="muted small">Риск 0–100 = взвешенная сумма инцидентов (с затуханием 30 дн.), паттернов сговора и поведенческих аномалий</span>${exportButtons('risks')}</div>
      <div class="card" style="padding:0"><table id="rt"><tr><th>Сотрудник</th><th>Отдел / должность</th><th style="width:170px">Риск</th><th>Группы риска</th><th>Сигналы</th></tr>
      ${list.map((r) => `<tr class="click" data-emp="${esc(r.user)}" data-s="${esc((r.name + ' ' + r.department + ' ' + r.user).toLowerCase())}"><td>${esc(r.name)}<div class="small muted">${esc(r.user)}${r.status !== 'active' ? ' • ' + (EMP_STATUS[r.status] || r.status) : ''}</div></td>
        <td>${esc(r.department)}<div class="small muted">${esc(r.position)}</div></td><td>${scoreBar(r.score)}</td>
        <td>${r.riskGroups.map((g) => `<span class="chip">${esc(g.name)}</span>`).join('')}</td>
        <td class="small muted">инц. ${r.incidents} • патт. ${r.findings} • аном. ${r.anomalies}</td></tr>`).join('')}</table></div>`;
    $('#rq').addEventListener('input', (e) => { const q = e.target.value.toLowerCase(); $$('#rt tr[data-s]').forEach((tr) => { tr.style.display = tr.dataset.s.includes(q) ? '' : 'none'; }); });
    bindExport();
    bindCommon();
  };

  async function showEmployee(login) {
    const r = await call('getEmployee', { login });
    const e = r.employee, risk = r.risk || { score: 0, riskGroups: [], topFactors: [] };
    openDrawer(`
      <h2>${esc(e.name || login)} <span class="muted small">${esc(login)}</span> <button class="btn sm" id="empTl" style="float:right">⌚ Хронология</button></h2>
      <div class="grid g2">
        <div>
          <div class="kv">
            <div>Отдел</div><div>${esc(e.department || '—')}</div>
            <div>Должность</div><div>${esc(e.position || '—')}</div>
            <div>E-mail</div><div>${esc((e.emails || []).join(', ') || '—')}</div>
            ${(e.personalEmails || []).length ? `<div>Личные адреса</div><div>${esc(e.personalEmails.join(', '))}</div>` : ''}
            <div>Статус</div><div><select id="empStatus">${Object.entries(EMP_STATUS).map(([k, v]) => `<option value="${k}" ${e.status === k ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
          </div>
        </div>
        <div class="card" style="text-align:center"><div class="muted small">Интегральный риск</div>
          <div style="font-size:46px;font-weight:800;color:${riskColor(risk.score)}">${risk.score}</div>
          <div>${risk.riskGroups.map((g) => `<span class="chip warn">${esc(g.name)}</span>`).join('') || '<span class="muted small">Групп риска нет</span>'}</div></div>
      </div>
      <h3>Почему такой риск (основные факторы)</h3>
      ${risk.topFactors.map((f) => `<div class="factor"><span>${sev(f.severity)} ${esc(f.text)}${f.count > 1 ? ' ×' + f.count : ''}</span><span class="muted small">+${f.weight}</span></div>`).join('') || '<div class="muted small">Нет факторов</div>'}
      <h3 style="margin-top:18px">Активность по дням</h3>
      ${Charts.stacked(r.daily.map((x) => ({ label: x.day, total: x.total - x.external - x.risky > 0 ? x.total - x.external - x.risky : 0, external: x.external, risky: x.risky })), ['total', 'external', 'risky'], { height: 140, labelEvery: 4 })}
      <div class="legend"><span><i style="background:#3b82f6"></i>внутренние</span><span><i style="background:#22d3ee"></i>внешние</span><span><i style="background:#ef4444"></i>с инцидентами</span></div>
      <div class="grid g2" style="margin-top:14px">
        <div><h3>Основные контакты</h3>${r.contacts.map((c) => `<div class="small factor"><span>${esc(c.id)} <span class="chip ${['competitor', 'personal'].includes(c.kind) ? 'warn' : ''}">${KIND_RU[c.kind] || c.kind}</span></span><span>${c.count}</span></div>`).join('') || '<div class="muted small">—</div>'}</div>
        <div><h3>Каналы</h3>${Charts.hbars(Object.entries(r.channels).map(([k, v]) => ({ label: CH_RU[k] || k, value: v })))}</div>
      </div>
      ${r.findings.length ? `<h3>Паттерны (сговор, КИ, закупки)</h3>${r.findings.map((f) => `<div class="list-item">${sev(f.severity)} <b>${esc(f.title)}</b><div class="small muted">${esc(f.details)}</div></div>`).join('')}` : ''}
      ${r.anomalies.length ? `<h3>Поведенческие аномалии</h3>${r.anomalies.map((a) => `<div class="small factor"><span>${a.day || 'за период'} — ${esc(a.title)}</span><span>z=${a.z}</span></div>`).join('')}` : ''}
      <h3>Инциденты (${r.incidents.length})</h3>
      <table>${r.incidents.slice(0, 100).map((i) => `<tr class="click" data-inc="${i.id}"><td class="small muted">${fmtTs(i.ts)}</td><td>${esc(i.title)}</td><td>${sev(i.severity)}</td><td><span class="status ${i.status}">${STATUS_RU[i.status]}</span></td></tr>`).join('')}</table>`);
    bindCommon($('#drawerBody'));
    $('#empTl').onclick = () => openTimeline(login);
    $('#empStatus').addEventListener('change', async (ev) => { await call('setEmployeeStatus', { login, status: ev.target.value }); toast('Статус сотрудника обновлён, риск пересчитан'); showEmployee(login); });
  }

  // =====================================================================
  // Хронология: все события из окна анализа и архива SQLite, с фильтрами и постраничной подгрузкой
  const tlFilter = { user: '', from: '', to: '', channel: '', q: '', onlyIncidents: false };
  const fmtBytes = (b) => (b == null || b === '' ? '' : b >= 1048576 ? (b / 1048576).toFixed(1) + ' МБ' : b >= 1024 ? Math.round(b / 1024) + ' КБ' : b + ' Б');
  function eventLine(x) {
    const parts = [];
    if (x.channel === 'email' || x.channel === 'messenger') {
      parts.push(`${x.inbound ? '← ' + esc(x.from || '') : '→ ' + esc((x.to || []).join(', '))}${x.toCount > (x.to || []).length ? ` и ещё ${x.toCount - x.to.length}` : ''}`);
      if (x.subject) parts.push(`<b>${esc(x.subject)}</b>`);
    } else {
      const target = x.url || x.path || x.device || x.host;
      if (x.action) parts.push(esc(x.action));
      if (target) parts.push(`<span style="word-break:break-all">${esc(target)}</span>`);
      if (x.files) parts.push(`${x.files} файл(ов)`);
      if (x.pages) parts.push(`${x.pages} стр.`);
    }
    if (x.bytes) parts.push(fmtBytes(x.bytes));
    if ((x.attachments || []).length) parts.push('📎 ' + x.attachments.map((a) => esc(a.name) + (a.encrypted ? ' 🔒' : '')).join(', '));
    const flags = (x.recipients || []).filter((r) => ['competitor', 'personal'].includes(r.kind)).map((r) => `<span class="chip warn">${KIND_RU[r.kind]}</span>`);
    return parts.join(' • ') + (flags.length ? ' ' + [...new Set(flags)].join('') : '') + (x.afterHours ? ' <span class="chip">нерабочее время</span>' : '');
  }
  const tlRow = (x) => `<tr class="click" data-ev="${esc(x.id)}"><td class="small muted" style="white-space:nowrap">${fmtTs(x.ts)}${x.archived ? '<div><span class="chip" title="Событие старше окна анализа: хранится в архиве, в текущих рисках не учитывается">архив</span></div>' : ''}</td>
    <td><a data-emp="${esc(x.user)}">${esc(x.user)}</a></td><td>${CH_RU[x.channel] || esc(x.channel)}</td><td class="small">${eventLine(x)}</td>
    <td>${x.incidents.map((i) => `<div>${sev(i.severity)} <span class="small">${esc(i.title)}</span></div>`).join('') || '<span class="muted small">—</span>'}</td></tr>`;

  views.timeline = async () => {
    const st = await call('getState');
    if (!st.counts.events) return emptyState();
    const emps = await call('listEmployees');
    const w = st.window || {};
    const f = tlFilter;
    view.innerHTML = `<div class="toolbar" style="flex-wrap:wrap">
        <select id="tUser"><option value="">Все сотрудники</option>${emps.slice().sort((a, b) => String(a.name || a.login).localeCompare(String(b.name || b.login), 'ru')).map((e) => `<option value="${esc(e.login)}" ${f.user === e.login ? 'selected' : ''}>${esc(e.name || e.login)} (${esc(e.login)})</option>`).join('')}</select>
        <label class="small muted" style="margin:0">с <input type="date" id="tFrom" value="${esc(f.from)}"></label>
        <label class="small muted" style="margin:0">по <input type="date" id="tTo" value="${esc(f.to)}"></label>
        <select id="tCh"><option value="">Все каналы</option>${Object.entries(CH_RU).map(([k, v]) => `<option value="${k}" ${f.channel === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
        <input id="tQ" placeholder="Адрес, тема, файл, сайт…" value="${esc(f.q)}" style="width:220px">
        <label class="check" style="margin:0"><input type="checkbox" id="tInc" ${f.onlyIncidents ? 'checked' : ''}> только с инцидентами</label>
        <button class="btn primary sm" id="tGo">Показать</button>
        <span class="spacer"></span>${exportButtons('events')}
      </div>
      <div class="small muted" style="margin:-4px 0 10px">Всего событий в базе: ${(w.total || st.counts.events).toLocaleString('ru-RU')}${w.archived ? ` • в окне анализа (${w.windowDays} дн., с ${esc(w.cutoff)}): ${w.inMemory.toLocaleString('ru-RU')} • в архиве: ${w.archived.toLocaleString('ru-RU')} — архивные события показываются здесь и проверяются правилами, но не влияют на текущие риски` : ''}. Сначала новые.</div>
      <div class="card" style="padding:0"><table id="tTable"><tr><th style="width:120px">Время</th><th>Сотрудник</th><th>Канал</th><th>Событие</th><th style="width:300px">Инциденты</th></tr></table></div>
      <div class="row" style="margin-top:10px;gap:12px"><button class="btn" id="tMore" style="display:none">Показать ещё</button><span id="tInfo" class="small muted"></span></div>`;
    const read = () => { f.user = $('#tUser').value; f.from = $('#tFrom').value; f.to = $('#tTo').value; f.channel = $('#tCh').value; f.q = $('#tQ').value.trim(); f.onlyIncidents = $('#tInc').checked; };
    const items = new Map();
    let cursor = null, shown = 0, seq = 0;
    const load = async (reset) => {
      if (reset) { cursor = null; shown = 0; items.clear(); $$('#tTable tr[data-ev]').forEach((tr) => tr.remove()); }
      const my = ++seq; // ответ на устаревший запрос (фильтр успели сменить) отбрасывается
      $('#tMore').disabled = true; $('#tInfo').textContent = 'Поиск…';
      try {
        const r = await call('queryEvents', { ...f, limit: 200, cursor });
        if (my !== seq || current !== 'timeline' || !$('#tTable')) return;
        r.items.forEach((x) => items.set(x.id, x));
        $('#tTable').insertAdjacentHTML('beforeend', r.items.map(tlRow).join(''));
        bindCommon($('#tTable'));
        $$('#tTable tr[data-ev]:not([data-b])').forEach((tr) => { tr.dataset.b = '1'; tr.addEventListener('click', () => showEvent(items.get(tr.dataset.ev))); });
        shown += r.items.length; cursor = r.nextCursor;
        $('#tMore').style.display = cursor ? '' : 'none';
        $('#tInfo').textContent = shown ? `Показано: ${shown}${cursor ? ' (есть ещё)' : ''}` : 'Ничего не найдено';
        if (!shown) $('#tTable').insertAdjacentHTML('beforeend', '<tr data-ev=""><td colspan="5" class="muted">Нет событий по заданным условиям</td></tr>');
      } catch (_) { if (my === seq && $('#tInfo')) $('#tInfo').textContent = ''; } finally { if (my === seq && $('#tMore')) $('#tMore').disabled = false; }
    };
    $('#tGo').onclick = () => { read(); load(true); };
    $('#tQ').addEventListener('keydown', (e) => { if (e.key === 'Enter') { read(); load(true); } });
    ['#tUser', '#tCh', '#tInc'].forEach((s) => $(s).addEventListener('change', () => { read(); load(true); }));
    $('#tMore').onclick = () => load(false);
    bindExport(() => { read(); return { ...f }; });
    await load(true);
  };

  function showEvent(x) {
    if (!x) return;
    const kv = [['Время', fmtTs(x.ts)], ['Сотрудник', x.user], ['Канал', CH_RU[x.channel] || x.channel], ['Действие', x.action], ['Направление', x.inbound ? 'входящее' : x.external ? 'внешнее' : 'внутреннее'],
      ['От', x.from], ['Кому', (x.to || []).join(', ') + (x.toCount > (x.to || []).length ? ` и ещё ${x.toCount - x.to.length}` : '')], ['Тема', x.subject], ['Адрес', x.url], ['Путь', x.path], ['Устройство', x.device], ['Компьютер', x.host],
      ['Файлов', x.files], ['Страниц', x.pages], ['Объём', fmtBytes(x.bytes)], ['ID события', x.id]].filter(([, v]) => v !== undefined && v !== null && v !== '');
    openDrawer(`<h2>Событие ${x.archived ? '<span class="chip">архив</span>' : ''}</h2>
      ${x.archived ? '<div class="banner small">Событие старше окна анализа. Оно проверено правилами для хронологии, но не учитывается в рисках, графе и поведенческой аналитике. Расширить окно можно в «Данные → Окно анализа».</div>' : ''}
      <div class="kv">${kv.map(([k, v]) => `<div>${k}</div><div style="word-break:break-all">${esc(v)}</div>`).join('')}</div>
      ${(x.recipients || []).length ? `<h3>Получатели</h3>${x.recipients.map((r) => `<div class="small">${esc(r.addr)} <span class="chip ${['competitor', 'personal'].includes(r.kind) ? 'warn' : ''}">${KIND_RU[r.kind] || esc(r.kind)}</span>${r.competitor ? ' ' + esc(r.competitor) : ''}</div>`).join('')}` : ''}
      ${(x.attachments || []).length ? `<h3>Вложения</h3>${x.attachments.map((a) => `<div class="small">${esc(a.name)} ${a.size ? '• ' + fmtBytes(a.size) : ''}${a.encrypted ? ' <span class="chip warn">зашифровано</span>' : ''}${a.ocr ? ' <span class="chip">OCR</span>' : ''}</div>`).join('')}` : ''}
      ${x.text ? `<h3>Текст</h3><div class="small" style="white-space:pre-wrap;max-height:240px;overflow:auto">${esc(x.text)}</div>` : ''}
      <h3>Инциденты (${x.incidents.length})</h3>
      ${x.incidents.map((i) => `<div class="list-item ${x.archived ? '' : 'click'}" ${x.archived ? '' : `data-inc="${esc(i.id)}"`}>${sev(i.severity)} <b>${esc(i.title)}</b> <span class="small muted">${esc(i.rule)}</span>${x.archived ? '' : ` <span class="status ${i.status}">${STATUS_RU[i.status] || ''}</span>`}</div>`).join('') || '<div class="muted small">Нет</div>'}
      <p><button class="btn sm" id="evUser">Хронология сотрудника ${esc(x.user)}</button></p>`);
    bindCommon($('#drawerBody'));
    $('#evUser').onclick = () => openTimeline(x.user);
  }
  function openTimeline(user) {
    Object.assign(tlFilter, { user, from: '', to: '', channel: '', q: '', onlyIncidents: false });
    closeDrawer();
    go('timeline');
  }

  // =====================================================================
  views.graph = async () => {
    const st = await call('getState');
    if (!st.counts.events) return emptyState();
    const onlySusp = views.graph.onlySusp !== false;
    const g = await call('getGraph', { onlySuspicious: onlySusp, minCount: onlySusp ? 1 : 2 });
    const colorBy = views.graph.colorBy || 'risk';
    const commLegend = colorBy === 'community' ? `<div class="legend">${g.communities.slice(0, 12).map((c) => `<span><i style="background:${['#3b82f6', '#10b981', '#a855f7', '#f59e0b', '#ec4899', '#14b8a6', '#eab308', '#6366f1', '#84cc16', '#f97316', '#06b6d4', '#d946ef'][c.id % 12]}"></i>${c.id + 1}. ${esc(c.label)} (${c.employees} сотр.${c.external ? ', ' + c.external + ' внеш.' : ''})</span>`).join('')}
      <span class="muted">Модулярность Q = ${g.modularity} (Louvain по всему графу; сообщества — фактические рабочие группы, вне зависимости от оргструктуры)</span></div>` : '';
    view.innerHTML = `<div class="toolbar"><label style="margin:0;display:flex;gap:6px;align-items:center;color:var(--text)"><input type="checkbox" id="gs" ${onlySusp ? 'checked' : ''}> только значимые связи</label>
      <label style="margin:0 0 0 16px;display:flex;gap:6px;align-items:center;color:var(--text)">цвет: <select id="gColor"><option value="risk" ${colorBy === 'risk' ? 'selected' : ''}>уровень риска</option><option value="community" ${colorBy === 'community' ? 'selected' : ''}>сообщества (Louvain)</option></select></label>
      <span class="spacer"></span><span class="muted small">Узлов: ${g.nodes.length}, связей: ${g.edges.length}. Колесо — масштаб, перетаскивание — перемещение, клик по сотруднику — досье.</span></div>
      <canvas id="graphCanvas"></canvas>
      <div class="legend"><span><i style="background:#b91c1c"></i>сотрудник, риск ≥75</span><span><i style="background:#ef4444"></i>≥50</span><span><i style="background:#f59e0b"></i>≥25</span><span><i style="background:#3b82f6"></i>сотрудник</span>
      <span><i style="background:#e11d48;border-radius:0"></i>конкурент</span><span><i style="background:#f59e0b;border-radius:0"></i>личная почта</span><span><i style="background:#10b981;border-radius:0"></i>контрагент</span>
      <span>— красная линия: ретрансляция / нетипичная связь / конспирация (пунктир — цепочка пересылки)</span><span>— фиолетовая: переписка в нерабочее время</span><span>— оранжевая: конфиденциальное содержимое</span></div>${commLegend}`;
    $('#gs').addEventListener('change', (e) => { views.graph.onlySusp = e.target.checked; go('graph'); });
    $('#gColor').addEventListener('change', (e) => { views.graph.colorBy = e.target.value; go('graph'); });
    if (!g.nodes.length) { $('#graphCanvas').outerHTML = '<div class="empty">Нет связей для отображения</div>'; return; }
    graphInstance = GraphView($('#graphCanvas'), g, { colorBy, onNodeClick: (n) => { if (n.kind === 'employee') showEmployee(n.id); } });
  };

  // =====================================================================
  views.findings = async () => {
    const st = await call('getState');
    if (!st.counts.events) return emptyState();
    const r = await call('listFindings');
    const TYPES = FINDING_TYPES;
    view.innerHTML = `<div class="toolbar"><span class="muted small">Паттернов: ${r.findings.length}, групп риска: ${r.groups.length}</span><span class="spacer"></span>${exportButtons('findings')}</div>
      <div class="card"><h3>Группы риска (сообщества графа риска, Louvain)</h3>
        ${r.groups.length ? r.groups.map((g) => `<div class="list-item"><b>${g.id}</b> — ${g.members.map((m) => `<a data-emp="${esc(m)}">${esc(m)}</a>`).join(', ')}${(g.external || []).length ? ` <span class="small">+ внешние: ${g.external.map(esc).join(', ')}</span>` : ''}
          <div class="muted small">${g.findings} сигналов: ${g.types.map((t) => TYPES[t] || t).join(', ')}${(g.departments || []).length ? ' • отделы: ' + g.departments.map(esc).join(', ') : ''}${g.weight ? ' • вес ' + g.weight : ''}</div></div>`).join('') : '<div class="muted small">Групп не выявлено</div>'}</div>
      <div class="card" style="margin-top:16px;padding:0"><table>
        <tr><th>Тип</th><th>Уровень</th><th>Описание</th><th>Участники</th><th>Статус</th><th></th></tr>
        ${r.findings.map((f) => `<tr><td><span class="chip">${TYPES[f.type] || f.type}</span></td><td>${sev(f.severity)}</td><td><b>${esc(f.title)}</b><div class="small muted">${esc(f.details)}</div></td>
          <td>${f.users.map((u) => `<a data-emp="${esc(u)}">${esc(u)}</a>`).join('<br>')}</td><td><span class="status ${f.status}">${STATUS_RU[f.status]}</span></td>
          <td><button class="btn sm" data-fid="${f.id}">Решение</button></td></tr>`).join('') || '<tr><td colspan="6" class="muted">Не выявлено</td></tr>'}
      </table></div>
      <div class="card" style="margin-top:16px"><h3>Как это работает</h3><div class="small muted">
        <b>Ретрансляция</b> — сотрудник с доступом передаёт конфиденциальный файл коллеге внутри компании, а тот в течение заданного окна выводит его наружу (типичная схема сговора, чтобы «засветился» не владелец информации).<br>
        <b>Общий внешний контакт</b> — несколько сотрудников пишут на один личный ящик или одному сотруднику конкурента.<br>
        <b>Нетипичная связь</b> — интенсивная переписка между отделами, которые обычно не взаимодействуют, с конфиденциальным содержимым или конспиративной лексикой.<br>
        <b>Синхронные действия</b> — USB/облака/вывод данных разными сотрудниками в одном окне времени, особенно ночью.<br>
        <b>Ночная переписка</b> — временной мотив: пара сотрудников общается преимущественно вечером, ночью или в выходные.<br>
        <b>Аффилированность</b> — совпадение телефона, e-mail, счёта, адреса или фамилии сотрудника/родственников с данными контрагента.<br>
        <b>Концентрация сделок / переплата</b> — признаки откатов в закупках.<br>
        <b>Дробление закупки</b> — несколько закупок у одного поставщика в коротком окне, каждая ниже порога тендера (и близко к нему), а в сумме — выше. Порог и окно — в «Политиках».<br>
        <b>Группы риска</b> — сообщества (алгоритм Louvain) в «графе риска»: сотрудники и внешние контакты, связанные находками; крупная компонента делится на плотные подгруппы.</div></div>`;
    bindExport();
    bindCommon();
    $$('[data-fid]').forEach((b) => b.addEventListener('click', () => {
      const f = r.findings.find((x) => x.id === b.dataset.fid);
      openDrawer(`<h2>${esc(f.title)} ${sev(f.severity)}</h2><p>${esc(f.details)}</p><p>Участники: ${f.users.map((u) => `<a data-emp="${esc(u)}">${esc(u)}</a>`).join(', ')}</p>${statusControls(f.id, f.status, f.comment)}`);
      bindCommon($('#drawerBody'));
      bindStatus();
    }));
  };

  // =====================================================================
  views.behavior = async () => {
    const st = await call('getState');
    if (!st.counts.events) return emptyState();
    const r = await call('listFindings');
    const list = r.anomalies.slice().sort((a, b) => b.z - a.z);
    view.innerHTML = `<div class="toolbar"><span class="muted small">Аномалий: ${list.length}</span><span class="spacer"></span>${exportButtons('anomalies')}</div><div class="card" style="margin-bottom:16px"><div class="small muted">Для каждого сотрудника строится индивидуальная норма по 9 метрикам (внешние сообщения, объём вывода, USB, печать, облака, обращения к файлам, нерабочее время и др.).
      Аномалия — отклонение выше порога z-score от собственной нормы (<b>всплеск</b>; будни сравниваются с буднями, выходные — с выходными) или от коллег по отделу (<b>выше коллег</b>).
      <b>Тренд</b> — устойчивый рост метрики за последние дни (по умолчанию 14) относительно предыдущего периода, без учёта единичного пика; для сотрудников на отработке — высокий уровень.
      <b>Вне роли</b> — сотрудник единственный из своего отдела обращается к сетевой папке другого отдела. Пороги настраиваются в «Политиках».</div></div>
      <div class="card" style="padding:0"><table><tr><th>Сотрудник</th><th>Тип</th><th>День</th><th>Метрика</th><th>Значение</th><th>Норма</th><th>z</th><th>Уровень</th></tr>
      ${list.map((a) => `<tr class="click" data-emp="${esc(a.user)}" title="${esc(a.title)}"><td>${esc(a.user)}</td><td>${({ spike: 'всплеск', peer: 'выше коллег', trend: 'тренд', role: 'вне роли' })[a.type] || a.type}${a.weekend ? ' <span class="chip">выходной</span>' : ''}</td><td>${a.day || 'период'}</td><td>${esc(a.metricName)}</td><td><b>${a.value}</b></td><td>${a.baseline}</td><td>${a.z}</td><td>${sev(a.severity)}</td></tr>`).join('') || '<tr><td colspan="8" class="muted">Аномалий не выявлено</td></tr>'}</table></div>`;
    bindExport();
    bindCommon();
  };

  // =====================================================================
  views.traps = async () => {
    const emps = await call('listEmployees');
    const regs = await call('listWatermarks');
    view.innerHTML = `
      <div class="grid g2">
        <div class="card"><h3>1. Создать помеченные копии документа</h3>
          <div class="small muted">Каждый получатель получает текст с уникальной невидимой меткой. Если текст «всплывёт» у конкурента или в сети — вставьте его справа, и система покажет, чья копия утекла.</div>
          <label>Название документа</label><input id="wName" style="width:100%" placeholder="Например: Прайс для дилеров Q1">
          <label>Текст документа <a id="wLoad" class="small">(загрузить из файла txt/docx/pdf или скана png/jpg)</a><input type="file" id="wFile" accept=".txt,.docx,.odt,.html,.md,.pdf,.png,.jpg,.jpeg,.bmp,.webp" hidden></label>
          <textarea id="wText" rows="8" placeholder="Вставьте текст конфиденциального документа…"></textarea>
          <label>Методы</label>
          <label style="color:var(--text);display:inline-flex;gap:6px;margin-right:16px"><input type="checkbox" id="mZw" checked> невидимые символы</label>
          <label style="color:var(--text);display:inline-flex;gap:6px"><input type="checkbox" id="mHg" checked> подмена букв-двойников</label>
          <label>Получатели (${emps.length})</label>
          <div style="max-height:160px;overflow:auto;border:1px solid var(--line);border-radius:8px;padding:6px 10px">
            ${emps.map((e) => `<label style="color:var(--text);display:flex;gap:6px;margin:3px 0"><input type="checkbox" class="wR" value="${esc(e.login)}"> ${esc(e.name)} <span class="muted">(${esc(e.department || '')})</span></label>`).join('') || '<div class="muted small">Сначала импортируйте сотрудников</div>'}
          </div>
          <div class="row" style="margin-top:8px"><input id="wExtra" placeholder="Доп. получатели через запятую (внешние лица)"></div>
          <p><button class="btn primary" id="wGo">Создать копии</button></p>
          <div id="wOut"></div>
        </div>
        <div class="card"><h3>2. Определить источник утечки</h3>
          <div class="small muted">Вставьте текст, найденный за пределами компании (из мессенджера, сайта, письма конкурента). Работает и на фрагменте, если он достаточно длинный.</div>
          <textarea id="dText" rows="10" style="margin-top:10px" placeholder="Вставьте утёкший текст…"></textarea>
          <p><button class="btn primary" id="dGo">Проверить метки</button></p>
          <div id="dOut"></div>
          <h3 style="margin-top:20px">Другие ловушки</h3>
          <div class="small muted"><b>Honeytoken'ы</b> — фиктивные записи (несуществующий клиент, e-mail, номер договора), вложенные в CRM, прайс или базу. Любое их появление в канале передачи — почти гарантированная утечка. Список задаётся в <a data-go="policies">Политиках</a>.<br><br>
          <b>Эталонные документы</b> — цифровые отпечатки (шинглы) конфиденциальных файлов: система находит их копии и фрагменты в любом канале, даже если файл переименован или текст вставлен в тело письма.</div>
        </div>
      </div>
      <div class="card" style="margin-top:16px;padding:0"><h3 style="padding:14px 16px 0">Реестр выданных копий (${regs.length})</h3>
        <table><tr><th>Код</th><th>Документ</th><th>Получатель</th><th>Методы</th><th>Выдано</th></tr>
        ${regs.map((w) => `<tr><td>${w.code}</td><td>${esc(w.docName)}</td><td>${esc(w.recipient)}</td><td class="small">${w.methods.join(', ')}</td><td class="small muted">${fmtTs(w.createdAt)}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">Пусто</td></tr>'}</table></div>`;
    bindCommon();
    $('#wLoad').onclick = () => $('#wFile').click();
    $('#wFile').onchange = async (e) => {
      const [f] = await API.readFiles(e.target.files);
      if (!f) return;
      const r = await call('extractText', f);
      if (!r.supported) toast('Не удалось извлечь текст' + (r.error ? ': ' + r.error : ''), true);
      else if (r.ocr) toast(`Текст распознан с изображения (OCR, уверенность ${r.ocrConfidence}%) — проверьте его`);
      $('#wText').value = r.text || '';
      if (!$('#wName').value) $('#wName').value = f.name.replace(/\.[^.]+$/, '');
    };
    $('#wGo').onclick = async () => {
      const recipients = $$('.wR:checked').map((x) => x.value).concat($('#wExtra').value.split(',').map((s) => s.trim()).filter(Boolean));
      const methods = [$('#mZw').checked && 'zerowidth', $('#mHg').checked && 'homoglyph'].filter(Boolean);
      const r = await call('watermarkCreate', { docName: $('#wName').value, text: $('#wText').value, recipients, methods });
      window._wmCopies = r.copies;
      $('#wOut').innerHTML = (r.warning ? `<div class="chip warn">${esc(r.warning)}</div>` : '') + r.copies.map((c, i) => `<div class="factor"><span>${esc(c.recipient)} <span class="muted small">код ${c.code}</span></span>
        <span><button class="btn sm" data-copy="${i}">Копировать</button> <button class="btn sm" data-save="${i}">Сохранить .txt</button></span></div>`).join('');
      $$('[data-copy]').forEach((b) => b.onclick = async () => { await navigator.clipboard.writeText(window._wmCopies[b.dataset.copy].text); toast('Скопировано в буфер обмена'); });
      $$('[data-save]').forEach((b) => b.onclick = () => { const c = window._wmCopies[b.dataset.save]; API.save(`${c.docName} — ${c.recipient}.txt`.replace(/[\\/:*?"<>|]/g, '_'), c.text); });
      toast(`Создано копий: ${r.copies.length}`);
    };
    $('#dGo').onclick = async () => {
      const r = await call('watermarkDecode', { text: $('#dText').value });
      const row = (x, m) => `<div class="list-item">${x.record ? `<b style="color:#f87171">Источник: ${esc(x.record.recipient)}</b> — документ «${esc(x.record.docName)}», выдан ${fmtTs(x.record.createdAt)}` : `Код ${x.code} (нет в реестре)`}<div class="small muted">метод: ${m}, совпадений метки: ${x.hits}</div></div>`;
      const all = [...r.zeroWidth.map((x) => row(x, 'невидимые символы')), ...r.homoglyph.map((x) => row(x, 'буквы-двойники'))];
      $('#dOut').innerHTML = all.join('') || '<div class="muted">Метки не найдены. Возможно, текст перепечатан вручную или фрагмент слишком короткий.</div>';
    };
  };

  // =====================================================================
  views.policies = async () => {
    const p = await call('getPolicy');
    const fps = await call('listFingerprints');
    const dbs = await call('listDbPrints');
    const lines = (a) => esc((a || []).join('\n'));
    view.innerHTML = `
      <div class="toolbar"><button class="btn primary" id="pSave">Сохранить политики</button><button class="btn" id="pReset">Сбросить к стандартным</button><span class="spacer"></span><span class="muted small">После сохранения анализ пересчитывается автоматически</span></div>
      <div class="grid g2">
        <div class="card"><h3>Организация</h3>
          <label>Название</label><input id="pName" style="width:100%" value="${esc(p.companyName)}">
          <label>Корпоративные домены (по одному в строке)</label><textarea id="pDomains" rows="3">${lines(p.companyDomains)}</textarea>
          <div class="row"><div><label>Начало рабочего дня, ч</label><input id="pWs" type="number" min="0" max="23" value="${p.workHours.start}"></div><div><label>Конец рабочего дня, ч</label><input id="pWe" type="number" min="1" max="24" value="${p.workHours.end}"></div></div>
          <h3 style="margin-top:16px">Конкуренты</h3><div class="small muted">Формат строки: Название | домен1, домен2 | ключевое слово1, слово2</div>
          <textarea id="pComp" rows="4">${esc((p.competitors || []).map((c) => `${c.name} | ${(c.domains || []).join(', ')} | ${(c.keywords || []).join(', ')}`).join('\n'))}</textarea>
          <h3 style="margin-top:16px">Honeytoken'ы (ловушки)</h3><div class="small muted">Формат: значение | описание</div>
          <textarea id="pHoney" rows="3">${esc((p.honeytokens || []).map((h) => `${h.value} | ${h.description || ''}`).join('\n'))}</textarea>
        </div>
        <div class="card"><h3>Каналы и ресурсы</h3>
          <div class="row"><div><label>Личные почтовые домены</label><textarea id="pPers" rows="6">${lines(p.personalDomains)}</textarea></div>
          <div><label>Облака и файлообменники</label><textarea id="pCloud" rows="6">${lines(p.cloudServices)}</textarea></div></div>
          <div class="row"><div><label>Сайты поиска работы</label><textarea id="pJobs" rows="5">${lines(p.jobSites)}</textarea></div>
          <div><label>Веб-мессенджеры</label><textarea id="pMsg" rows="5">${lines(p.messengerWeb)}</textarea></div></div>
          <h3 style="margin-top:16px">Пороги</h3>
          <div class="grid g3">${Object.entries(p.thresholds).map(([k, v]) => `<div><label title="${k}">${({ massObjects: 'Массовая выгрузка, объектов', usbFilesHigh: 'USB: файлов (высокий)', bytesHigh: 'Объём (высокий), байт', fingerprintMatch: 'Совпадение с эталоном (0–1)', zScore: 'Порог аномалии z', minBaselineDays: 'Мин. дней для нормы', relayWindowHours: 'Окно ретрансляции, ч', syncWindowMinutes: 'Окно синхронности, мин', dealConcentration: 'Концентрация сделок (0–1)', minDeals: 'Мин. сделок для анализа', dbMatchRows: 'Записей БД в событии для DB_LEAK', tenderThreshold: 'Порог тендера (сумма закупки)', splitWindowDays: 'Окно дробления закупки, дн.', splitMinShare: 'Часть закупки — от доли порога (0–1)', trendDays: 'Окно тренда UEBA, дн.', trendRatio: 'Рост для тренда, раз', roleMinOwners: 'Сотрудников отдела-владельца ресурса', communityMinSize: 'Мин. размер сообщества', nightLinkMin: 'Ночная переписка пары, сообщений' })[k] || k}</label><input class="pTh" data-k="${k}" type="number" step="any" value="${v}" style="width:100%"></div>`).join('')}</div>
        </div>
      </div>
      <div class="card" style="margin-top:16px"><h3>Словари (лингвистический анализ) <button class="btn sm" id="pAddDict">+ словарь</button></h3>
        <div class="small muted" style="margin-bottom:10px">Термин совпадает с началом слова + до 4 букв окончания (учёт склонений); «*» в конце — любой хвост. Вес влияет на скоринг.</div>
        <div class="grid g3" id="dicts">${(p.dictionaries || []).map(dictCard).join('')}</div></div>
      <div class="grid g2" style="margin-top:16px">
        <div class="card"><h3>Эталонные документы (цифровые отпечатки)</h3>
          <div class="small muted">Загрузите конфиденциальные документы (txt, pdf, docx, xlsx, pptx, odt, html). Хранится только набор хешей, не сам текст.</div>
          <p><input type="file" id="fpFile" multiple accept=".txt,.pdf,.docx,.xlsx,.pptx,.odt,.ods,.html,.htm,.md,.csv,.png,.jpg,.jpeg,.bmp,.webp"></p>
          <table>${fps.map((f) => `<tr><td>${esc(f.name)}<div class="small muted">${esc(f.category)} • ${f.words} слов • ${f.shingles} шинглов</div></td><td style="width:90px"><button class="btn sm danger" data-delfp="${f.id}">Удалить</button></td></tr>`).join('') || '<tr><td class="muted">Нет эталонов</td></tr>'}</table></div>
        <div class="card"><h3>Проверка текста политиками</h3>
          <textarea id="tText" rows="7" placeholder="Вставьте текст письма/документа для проверки…"></textarea>
          <p><button class="btn" id="tGo">Проверить</button></p><div id="tOut" class="small"></div></div>
      </div>
      <div class="card" style="margin-top:16px"><h3>Защищаемые базы данных (отпечатки выгрузок)</h3>
        <div class="small muted">Загрузите CSV-выгрузку из CRM, 1С, кадровой или клиентской базы (с заголовком). Для каждой записи сохраняются только солёные хеши ячеек (e-mail, телефон, номера, названия) — сами данные в Watch-Hub не хранятся. Если в письме, файле или сообщении встретятся ≥ N записей базы, создаётся инцидент <b>DB_LEAK</b>.</div>
        <p><input type="file" id="dbFile" multiple accept=".csv,.tsv,.txt"></p>
        <table><tr><th>База</th><th>Записей</th><th>Столбцы</th><th>Добавлена</th><th></th></tr>${dbs.map((b) => `<tr><td>${esc(b.name)}</td><td>${b.rows}</td><td class="small">${esc((b.columns || []).join(', '))}</td><td class="small muted">${fmtTs(b.createdAt)}</td><td style="width:90px"><button class="btn sm danger" data-deldb="${b.id}">Удалить</button></td></tr>`).join('') || '<tr><td colspan="5" class="muted">Нет защищаемых баз</td></tr>'}</table></div>
      <div class="card" style="margin-top:16px"><h3>Текстовые объекты (регулярные выражения, JSON)</h3>
        <textarea id="pObj" rows="10">${esc(JSON.stringify(p.textObjects, null, 2))}</textarea></div>`;

    $('#pAddDict').onclick = () => { $('#dicts').insertAdjacentHTML('beforeend', dictCard({ id: 'custom_' + Date.now().toString(36), name: 'Новый словарь', weight: 2, terms: [] })); };
    $('#pReset').onclick = async () => { if (confirm('Сбросить все политики к стандартным?')) { await call('resetPolicy'); toast('Политики сброшены'); go('policies'); } };
    $('#pSave').onclick = async () => {
      const L = (id) => $(id).value.split('\n').map((s) => s.trim()).filter(Boolean);
      let textObjects;
      try { textObjects = JSON.parse($('#pObj').value); } catch (e) { return toast('Ошибка JSON в текстовых объектах: ' + e.message, true); }
      const thresholds = {};
      $$('.pTh').forEach((i) => { thresholds[i.dataset.k] = Number(i.value); });
      const policy = {
        ...p,
        companyName: $('#pName').value.trim(),
        companyDomains: L('#pDomains'),
        workHours: { ...p.workHours, start: Number($('#pWs').value), end: Number($('#pWe').value) },
        competitors: L('#pComp').map((l) => { const [name, d = '', k = ''] = l.split('|').map((s) => s.trim()); return { name, domains: d.split(',').map((s) => s.trim()).filter(Boolean), keywords: k.split(',').map((s) => s.trim()).filter(Boolean) }; }),
        honeytokens: L('#pHoney').map((l) => { const [value, description = ''] = l.split('|').map((s) => s.trim()); return { value, description }; }),
        personalDomains: L('#pPers'), cloudServices: L('#pCloud'), jobSites: L('#pJobs'), messengerWeb: L('#pMsg'),
        thresholds, textObjects,
        dictionaries: $$('.dict').map((d) => ({ id: d.dataset.id, name: $('.dName', d).value.trim(), weight: Number($('.dWeight', d).value) || 1, terms: $('.dTerms', d).value.split('\n').map((s) => s.trim()).filter(Boolean) })).filter((d) => d.name),
      };
      await call('savePolicy', { policy });
      toast('Политики сохранены, анализ пересчитан');
    };
    $('#dicts').addEventListener('click', (e) => { if (e.target.classList.contains('dDel')) e.target.closest('.dict').remove(); });
    $('#fpFile').onchange = async (e) => {
      const files = await API.readFiles(e.target.files);
      for (const f of files) { try { const r = await call('addFingerprint', f); toast(`Эталон «${r.name}» добавлен (${r.words} слов)`); } catch (_) { /* toast уже показан */ } }
      go('policies');
    };
    $$('[data-delfp]').forEach((b) => b.onclick = async () => { await call('deleteFingerprint', { id: b.dataset.delfp }); go('policies'); });
    $('#dbFile').onchange = async (e) => {
      const files = await API.readFiles(e.target.files);
      for (const f of files) { try { const r = await call('addDbPrint', f); toast(`База «${r.name}» добавлена: ${r.rows} записей`); } catch (_) { /* toast уже показан */ } }
      go('policies');
    };
    $$('[data-deldb]').forEach((b) => b.onclick = async () => { if (confirm('Удалить отпечаток базы?')) { await call('deleteDbPrint', { id: b.dataset.deldb }); go('policies'); } });
    $('#tGo').onclick = async () => {
      const r = await call('testText', { text: $('#tText').value });
      const a = r.analysis;
      $('#tOut').innerHTML = `<div><b>Скоринг:</b> ${a.score}</div>
        ${Object.values(a.categories).map((c) => `<div>• <b>${esc(c.name)}</b>: ${c.hits.map(esc).join(', ')} <span class="muted">(${c.score})</span></div>`).join('')}
        ${Object.values(a.objects).map((o) => `<div>• ${esc(o.name)}: ${o.count} <span class="muted">${o.samples.map(esc).join('; ')}</span></div>`).join('')}
        ${a.honeytokens.map((h) => `<div style="color:#f87171">• Honeytoken: ${esc(h.value)}</div>`).join('')}
        ${a.competitorMentions.map((m) => `<div>• Упоминание конкурента: ${esc(m.competitor)}</div>`).join('')}
        ${r.fingerprints.map((f) => `<div>• Эталон «${esc(f.name)}»: ${(f.similarity * 100).toFixed(0)}%</div>`).join('')}
        ${(r.dbMatches || []).map((m) => `<div style="color:#f87171">• База «${esc(m.name)}»: ${m.rowsMatched} из ${m.total} записей</div>`).join('')}
        ${!a.score && !r.fingerprints.length && !(r.dbMatches || []).length ? '<div class="muted">Совпадений нет</div>' : ''}`;
    };
    bindCommon();
  };

  function dictCard(d) {
    return `<div class="dict" data-id="${esc(d.id)}"><div class="row"><input class="dName" value="${esc(d.name)}" style="flex:3"><input class="dWeight" type="number" step="0.5" value="${d.weight}" title="Вес" style="flex:1"><button class="btn sm danger dDel" style="flex:0 0 auto">✕</button></div>
      <textarea class="dTerms" rows="7" style="margin-top:6px">${esc((d.terms || []).join('\n'))}</textarea></div>`;
  }

  // =====================================================================
  views.data = async () => {
    const st = await call('getState');
    const emps = await call('listEmployees');
    const cp = await call('listCounterparties');
    view.innerHTML = `
      <div class="grid g2">
        <div class="card"><h3>Импорт данных</h3>
          <div class="drop" id="drop">Перетащите файлы сюда или <a id="pick">выберите</a><br><span class="small">.json / .ndjson / .csv (события, сотрудники, контрагенты, сделки), .eml (письма; вложения-сканы и снимки экрана распознаются OCR),<br>.log (журналы прокси: Squid, W3C/IIS/TMG, Apache/nginx combined),<br>выгрузки 1С: .xlsx / .csv (сотрудники, контрагенты, поступления) и CommerceML .xml</span>
          <input type="file" id="impFile" multiple hidden accept=".json,.ndjson,.jsonl,.csv,.tsv,.eml,.log,.txt,.w3c,.xlsx,.xml"></div>
          <div id="impOut" class="small" style="margin-top:10px"></div>
          <h3 style="margin-top:16px">Шаблоны CSV</h3>
          <div class="small muted">Разделитель «;», списки внутри ячейки — через «|». Подробно: docs/DATA_FORMAT.md</div>
          <p><button class="btn sm" data-tpl="events">События</button> <button class="btn sm" data-tpl="employees">Сотрудники</button> <button class="btn sm" data-tpl="counterparties">Контрагенты</button> <button class="btn sm" data-tpl="deals">Сделки</button></p>
          <h3 style="margin-top:16px">Сбор событий с Windows-компьютеров</h3>
          <div class="small muted">В комплекте — PowerShell-скрипт <code>collector\\Collect-WatchHubEvents.ps1</code> (в папке установки). Он выгружает из журналов Windows подключения USB-накопителей, печать, входы в систему и аудит доступа к файлам в формат Watch-Hub (.ndjson). Запускается администратором открыто, по утверждённому регламенту.</div>
        </div>
        <div class="card"><h3>Хранилище</h3>
          <div class="kv"><div>Событий</div><div>${st.counts.events}</div><div>Сотрудников</div><div>${st.counts.employees}</div><div>Контрагентов</div><div>${st.counts.counterparties}</div><div>Сделок</div><div>${st.counts.deals}</div><div>Эталонов</div><div>${st.counts.fingerprints}</div>
            <div>Хранилище</div><div>${st.storage && st.storage.backend === 'sqlite' ? 'SQLite (WAL), инкрементальный анализ' : 'JSON-файл <span class="chip warn">SQLite недоступен</span>'}</div>
            <div>Размер</div><div>${st.storage ? (st.storage.sizeBytes / 1048576).toFixed(1) + ' МБ' : '—'}${st.storage && st.storage.cachedAnalyses != null ? ` <span class="muted small">• в кеше анализа ${st.storage.cachedAnalyses} событий</span>` : ''}</div>
            <div>Файл данных</div><div class="small" style="word-break:break-all">${esc(st.dataFile)}</div></div>
          ${st.storage && st.storage.migratedFrom ? `<div class="small muted">Данные перенесены из JSON-хранилища предыдущей версии; исходный файл сохранён: ${esc(st.storage.migratedFrom)}</div>` : ''}
          ${st.window && st.window.supported ? `<h3 style="margin-top:14px">Окно анализа</h3>
          <div class="small muted">Риски, граф, поведенческая аналитика и инциденты считаются по последним N дням (от самого нового события). Более старые события остаются в базе — в архиве: они видны в «Хронологии», попадают в выгрузки и резервные копии. Узкое окно экономит память и ускоряет запуск.</div>
          <div class="kv" style="margin-top:6px"><div>Сейчас</div><div>${st.window.windowDays ? `${st.window.windowDays} дн. (с ${esc(st.window.cutoff)})` : 'все события'}</div>
            <div>В анализе / в архиве</div><div>${st.window.inMemory.toLocaleString('ru-RU')} / ${st.window.archived.toLocaleString('ru-RU')}</div></div>
          ${may('admin') ? `<div class="row" style="gap:8px;margin-top:6px"><select id="dWin">${[[0, 'все события'], [30, '30 дней'], [90, '90 дней'], [180, '180 дней'], [365, '365 дней'], [730, '2 года']].concat([0, 30, 90, 180, 365, 730].includes(st.window.windowDays) ? [] : [[st.window.windowDays, st.window.windowDays + ' дн.']]).map(([v, l]) => `<option value="${v}" ${st.window.windowDays === v ? 'selected' : ''}>${l}</option>`).join('')}</select><button class="btn" id="dWinSave">Применить</button></div>` : ''}` : ''}
          ${may('admin') ? `<p><button class="btn primary" id="dDemo">Загрузить демо-данные</button> <button class="btn" id="dExport">Резервная копия…</button> <button class="btn danger" id="dClear">Очистить данные</button></p>` : '<div class="small muted">Загрузка демо-данных, резервные копии и очистка — у администратора.</div>'}
          <div class="small muted">Демо-набор заменяет текущие данные: 24 сотрудника, 30 дней трафика, 6 встроенных сценариев (уход с базой, сговор-ретрансляция, синхронный USB, откаты и аффилированность, утечка в облако, нелояльность).</div>
        </div>
      </div>
      <div class="card" style="margin-top:16px;padding:0"><h3 style="padding:14px 16px 0">Сотрудники (${emps.length})</h3>
        <table><tr><th>Логин</th><th>ФИО</th><th>Отдел</th><th>Должность</th><th>Статус</th><th>E-mail</th><th>Источники</th><th>Риск</th></tr>
        ${emps.map((e) => `<tr class="click" data-emp="${esc(e.login)}"><td>${esc(e.login)}</td><td>${esc(e.name)}</td><td>${esc(e.department)}</td><td>${esc(e.position)}</td><td title="${esc(e.statusNote || '')}">${EMP_STATUS[e.status] || esc(e.status || '')}</td><td class="small">${esc((e.emails || []).join(', '))}</td><td class="small muted">${esc((e.sources || []).map((x) => ({ ad: 'AD', '1c': '1С', file: 'файл' })[x] || x).join(', '))}${e.tabNumber ? ' • таб. ' + esc(e.tabNumber) : ''}</td><td>${sev(e.level)} ${e.score}</td></tr>`).join('') || '<tr><td colspan="8" class="muted">Нет данных</td></tr>'}</table></div>
      <div class="grid g2" style="margin-top:16px">
        <div class="card" style="padding:0"><h3 style="padding:14px 16px 0">Контрагенты (${cp.counterparties.length})</h3><table><tr><th>Название</th><th>Руководитель</th><th>Контакты</th></tr>
          ${cp.counterparties.map((c) => `<tr><td>${esc(c.name)}<div class="small muted">УНП ${esc(c.unp || '—')}</div></td><td>${esc(c.director || '')}</td><td class="small">${esc([...(c.phones || []), ...(c.emails || [])].join(', '))}</td></tr>`).join('')}</table></div>
        <div class="card" style="padding:0"><h3 style="padding:14px 16px 0">Сделки / закупки (${cp.deals.length})</h3><div style="max-height:360px;overflow:auto"><table><tr><th>Дата</th><th>Менеджер</th><th>Поставщик</th><th>Позиция</th><th>Цена</th><th>Сумма</th></tr>
          ${cp.deals.map((d) => `<tr><td class="small">${esc(d.date || '')}</td><td>${esc(d.manager)}</td><td>${esc(d.supplier)}</td><td>${esc(d.item || '')}</td><td>${esc(d.price || '')}</td><td>${esc(d.amount || '')}</td></tr>`).join('')}</table></div></div>
      </div>`;
    bindCommon();
    const doImport = async (fileList) => {
      const files = await API.readFiles(fileList);
      $('#impOut').textContent = 'Импорт… (изображения и сканы во вложениях распознаются OCR — это может занять до нескольких секунд на страницу)';
      const r = await call('importFiles', { files });
      $('#impOut').innerHTML = `Добавлено событий: <b>${r.added}</b> (дубликатов: ${r.duplicates}); сотрудников: ${r.employees}; контрагентов: ${r.counterparties}; сделок: ${r.deals}` + ((r.stats || []).length ? `<div class="muted">${r.stats.map(esc).join('<br>')}</div>` : '') + (r.errors.length ? `<div style="color:#f87171">${r.errors.map(esc).join('<br>')}</div>` : '');
      toast('Импорт завершён');
      setTimeout(() => go('data'), 1500);
    };
    $('#pick').onclick = () => $('#impFile').click();
    $('#impFile').onchange = (e) => doImport(e.target.files);
    const drop = $('#drop');
    drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('over'));
    drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); doImport(e.dataTransfer.files); });
    if ($('#dWinSave')) $('#dWinSave').onclick = async () => {
      $('#dWinSave').disabled = true;
      try {
        const w = await call('saveRetention', { windowDays: Number($('#dWin').value) });
        toast(`Окно анализа: ${w.windowDays ? w.windowDays + ' дн.' : 'все события'} — в анализе ${w.inMemory}, в архиве ${w.archived}`);
        go('data');
      } catch (_) { $('#dWinSave').disabled = false; }
    };
    if ($('#dDemo')) $('#dDemo').onclick = async () => { if (!st.counts.events || confirm('Заменить текущие данные демонстрационными?')) { await call('loadDemo'); toast('Демо-данные загружены'); go('dashboard'); } };
    if ($('#dClear')) $('#dClear').onclick = async () => { if (confirm('Удалить все события, сотрудников, контрагентов и эталоны? Политики сохранятся.')) { await call('clearData'); toast('Данные очищены'); go('data'); } };
    if ($('#dExport')) $('#dExport').onclick = () => go('admin');
    const TPL = {
      events: 'ts;user;channel;action;from;to;subject;text;attachments;url;path;device;files;bytes;pages\n2026-11-20T22:41:00;ivanov;email;send;ivanov@company.by;someone@gmail.com;Тема;Текст письма;file1.xlsx|file2.docx;;;;;1840000;\n2026-11-21T20:15:00;ivanov;usb;copy;;;;;;;D:\\Клиенты;SanDisk 64GB;214;3200000000;\n',
      employees: 'login;name;department;position;status;emails;personalEmails;phones;relatives;address;bankAccounts;ips;hosts\nivanov;Иванов Алексей;Продажи;Менеджер;active;ivanov@company.by;ivanov@gmail.com;+375 29 111-22-33;Иванова Мария;г. Минск, ул. Примерная, 1;;10.0.0.21;PC-SALES-07\n',
      counterparties: 'name;unp;director;phones;emails;domains;address;bankAccounts\nООО «Поставщик»;191234567;Петрова Ирина;+375 44 777-88-99;sales@supplier.by;supplier.by;г. Минск, ул. Складская, 5;\n',
      deals: 'id;date;manager;supplier;item;price;amount\nDL1;2026-11-05;petrov;ООО «Поставщик»;Профнастил С8;24.5;36750\n',
    };
    $$('[data-tpl]').forEach((b) => b.onclick = () => API.save(`watchhub-${b.dataset.tpl}-template.csv`, '\uFEFF' + TPL[b.dataset.tpl], 'text/csv;charset=utf-8'));
  };

  // =====================================================================
  views.connectors = async () => {
    const c = await call('getConnectors');
    const m = c.imap;
    const lr = m.lastResult;
    const dc = c.directory;
    const dlr = dc.lastResult;
    const o = c.ocr || {};
    view.innerHTML = `
      <div class="grid g2" style="margin-bottom:16px">
        <div class="card"><h3>Справочник сотрудников: Active Directory / LDAP</h3>
          <div class="small muted">Отдел, должность, e-mail, телефоны, руководитель и статус (отключённая/истёкшая учётная запись = уволен) подтягиваются из каталога. Ручные данные (личные адреса, родственники, IP, статус «увольняется») не перезаписываются. Только чтение.</div>
          <label>Способ подключения</label>
          <select id="aMode" style="width:100%"><option value="windows" ${dc.mode === 'windows' ? 'selected' : ''}>Учётная запись Windows (компьютер в домене, без пароля)</option><option value="ldap" ${dc.mode === 'ldap' ? 'selected' : ''}>LDAP / LDAPS — сервисная учётная запись (AD, Samba, OpenLDAP, FreeIPA)</option></select>
          <div id="aLdap" style="${dc.mode === 'ldap' ? '' : 'display:none'}">
            <div class="row"><div style="flex:3"><label>Адрес сервера</label><input id="aUrl" style="width:100%" value="${esc(dc.url)}" placeholder="ldaps://dc01.company.local"></div>
              <div><label>Защита</label><select id="aSec" style="width:100%">${[['tls', 'LDAPS / по адресу'], ['starttls', 'StartTLS'], ['none', 'Без шифрования (тест)']].map(([v, t]) => `<option value="${v}" ${dc.security === v ? 'selected' : ''}>${t}</option>`).join('')}</select></div></div>
            <div class="row"><div><label>Учётная запись (UPN или DN)</label><input id="aBind" style="width:100%" value="${esc(dc.bindDn)}" placeholder="svc_watchhub@company.local" autocomplete="off"></div>
              <div><label>Пароль ${dc.hasPassword ? '<span class="muted">(сохранён)</span>' : ''}</label><input id="aPass" type="password" style="width:100%" placeholder="${dc.hasPassword ? '•••••• (оставьте пустым)' : ''}" autocomplete="new-password"></div></div>
            <label style="color:var(--text);display:flex;gap:6px;margin-top:8px"><input type="checkbox" id="aCert" ${dc.rejectUnauthorized ? 'checked' : ''}> проверять сертификат сервера</label>
          </div>
          <label>Базовый DN (подразделение с сотрудниками)</label><input id="aBase" style="width:100%" value="${esc(dc.baseDn)}" placeholder="OU=Users,DC=company,DC=local (пусто — весь домен, только режим Windows)">
          <label>Фильтр LDAP</label><input id="aFilter" style="width:100%" value="${esc(dc.filter)}" placeholder="${esc(dc.defaultFilter)}">
          <div class="row"><div><label>Автосинхронизация, ч (0 — выкл.)</label><input id="aAuto" type="number" style="width:100%" value="${dc.autoHours}"></div>
            <div><label>&nbsp;</label><label style="color:var(--text);display:flex;gap:6px"><input type="checkbox" id="aMiss" ${dc.markMissing ? 'checked' : ''}> пропавшие из каталога = уволены</label></div></div>
          <p><button class="btn primary" id="aSave">Сохранить</button> <button class="btn" id="aTest">Проверить</button> <button class="btn" id="aSync">Синхронизировать</button></p>
          <div id="aOut" class="small"></div>
          <div class="small muted" style="margin-top:6px">Последняя синхронизация: ${dc.lastSync ? fmtTs(dc.lastSync) : '—'}${dlr ? (dlr.error ? ` • <span style="color:#f87171">${esc(dlr.error)}</span>` : ` • записей ${dlr.entries}, добавлено ${dlr.added}, обновлено ${dlr.updated}, уволено ${dlr.dismissed}${dlr.truncated ? ' • <b>выборка неполная</b>' : ''}`) : ''}</div>
        </div>
        <div class="card"><h3>1С: справочники и закупки</h3>
          <div class="small muted">Отдельного подключения не нужно — сохраните из 1С отчёт или список в <b>Excel (.xlsx)</b> / CSV либо выгрузите файл обмена <b>CommerceML (.xml)</b> и импортируйте на вкладке <a data-go="data">Данные</a>.</div>
          <table style="margin-top:8px"><tr><th>Что выгрузить</th><th>Колонки (распознаются автоматически)</th></tr>
            <tr><td>ЗУП → «Сотрудники» / «Список сотрудников»</td><td class="small">Сотрудник (ФИО), Табельный номер, Подразделение, Должность, Дата приема, Состояние, Телефон, E-mail</td></tr>
            <tr><td>Бухгалтерия/УТ → «Контрагенты»</td><td class="small">Наименование, ИНН/УНП, Руководитель, Телефон, Электронная почта, Юридический адрес, Расчетный счет</td></tr>
            <tr><td>«Поступление товаров и услуг», отчёт по закупкам</td><td class="small">Дата, Номер, Контрагент, Номенклатура, Количество, Цена, Сумма, Ответственный</td></tr>
            <tr><td>Обмен CommerceML 2 (УТ, КА, ERP, сайты)</td><td class="small">Контрагенты (ИНН, контакты, руководитель, счета), документы «Заказ товара» с товарами и ответственным</td></tr></table>
          <div class="small muted" style="margin-top:8px">Сотрудники из 1С сопоставляются со справочником по табельному номеру (= employeeID в AD), e-mail или ФИО; ответственные в закупках — по ФИО; поставщики приводятся к названию из справочника (ИНН/УНП или название без «ООО», кавычек). Это нужно для поиска аффилированности (общие телефоны/счета/адреса) и анализа закупок.</div>
        </div>
      </div>
      <div class="grid g2">
        <div class="card"><h3>Почта: журналирующий ящик (IMAP)</h3>
          <div class="small muted">Подключите ящик, в который почтовый сервер складывает копии всей переписки (Exchange: правило журналирования / транспортное правило «Bcc»; Postfix: <code>always_bcc</code>; Яндекс 360, Google Workspace: правило пересылки). Watch-Hub читает письма <b>только на чтение</b> (EXAMINE, BODY.PEEK) и забирает лишь новые — по UID.</div>
          <div class="row"><div style="flex:3"><label>Сервер</label><input id="iHost" style="width:100%" value="${esc(m.host)}" placeholder="mail.company.by"></div>
            <div><label>Порт</label><input id="iPort" type="number" style="width:100%" value="${m.port}"></div></div>
          <div class="row"><div><label>Защита</label><select id="iSec" style="width:100%">${[['tls', 'SSL/TLS (993)'], ['starttls', 'STARTTLS (143)'], ['none', 'Без шифрования (только тест)']].map(([v, t]) => `<option value="${v}" ${m.security === v ? 'selected' : ''}>${t}</option>`).join('')}</select></div>
            <div><label>Папка</label><input id="iBox" style="width:100%" value="${esc(m.mailbox)}"></div></div>
          <div class="row"><div><label>Логин</label><input id="iUser" style="width:100%" value="${esc(m.user)}" autocomplete="off"></div>
            <div><label>Пароль ${m.hasPassword ? '<span class="muted">(сохранён)</span>' : ''}</label><input id="iPass" type="password" style="width:100%" placeholder="${m.hasPassword ? '•••••• (оставьте пустым)' : ''}" autocomplete="new-password"></div></div>
          <div class="row"><div><label>Писем за один проход</label><input id="iMax" type="number" style="width:100%" value="${m.maxPerSync}"></div>
            <div><label>Автосинхронизация, мин (0 — выкл.)</label><input id="iAuto" type="number" style="width:100%" value="${m.autoMinutes}"></div></div>
          <label style="color:var(--text);display:flex;gap:6px;margin-top:8px"><input type="checkbox" id="iCert" ${m.rejectUnauthorized ? 'checked' : ''}> проверять сертификат сервера</label>
          <p><button class="btn primary" id="iSave">Сохранить</button> <button class="btn" id="iTest">Проверить подключение</button> <button class="btn" id="iSync">Синхронизировать сейчас</button></p>
          <div id="iOut" class="small"></div>
        </div>
        <div class="card"><h3>Состояние</h3>
          <div class="kv"><div>Последняя синхронизация</div><div>${m.lastSync ? fmtTs(m.lastSync) : '—'}</div>
            <div>Последний UID</div><div>${m.lastUid || 0}${m.uidValidity ? ` <span class="muted small">(UIDVALIDITY ${m.uidValidity})</span>` : ''}</div>
            <div>Результат</div><div>${lr ? (lr.error ? `<span style="color:#f87171">${esc(lr.error)}</span>` : `получено ${lr.fetched}, новых ${lr.added}${lr.remaining ? `, осталось ${lr.remaining}` : ''}${lr.errors ? `, ошибок разбора ${lr.errors}` : ''}`) : '—'}</div>
            <div>Хранение пароля</div><div>${c.secretsMode === 'dpapi' ? 'Windows DPAPI (зашифрован для текущей учётной записи)' : '<span class="chip warn">обфускация — браузерный режим</span>'}</div></div>
          <h3 style="margin-top:16px">Как это работает</h3>
          <div class="small muted">Каждое письмо разбирается тем же модулем, что и импорт .eml: тема, тело, вложения (docx/xlsx/pdf…, изображения и сканы — через OCR), получатели. Направление определяется автоматически: письмо от сотрудника — <b>исходящее</b>; письмо извне сотруднику — <b>входящее</b> (правила COMPETITOR_INBOUND, JOB_SEARCH_MAIL; во внешние каналы такие письма не засчитываются). Повторная загрузка одного письма исключена по Message-ID.<br><br>
          <b>Журналы прокси</b> (Squid, W3C/IIS/TMG, Apache/nginx) и CSV-выгрузки DLP/NGFW импортируются на вкладке <a data-go="data">Данные</a>. Анонимные записи прокси привязываются к сотрудникам по полям <code>ips</code>/<code>hosts</code> справочника.</div>
        </div>
      </div>
      <div class="grid g2" style="margin-top:16px">
        <div class="card"><h3>Распознавание текста (OCR): снимки экрана и сканы</h3>
          <div class="small muted">Вложения-изображения (PNG, JPEG, BMP, WebP) и PDF без текстового слоя (сканы) распознаются при импорте .eml и синхронизации IMAP, при добавлении эталонов и в «Ловушках». Движок tesseract.js работает локально (WebAssembly), интернет не нужен; данные никуда не передаются.</div>
          <div class="kv" style="margin-top:8px"><div>Движок</div><div>${o.available ? `<span style="color:#34d399">готов</span> — ${esc(o.engine)}${o.loaded ? ' <span class="muted small">(загружен в память)</span>' : ''}` : '<span style="color:#f87171">недоступен</span>'}</div></div>
          <label style="color:var(--text);display:flex;gap:6px;margin-top:8px"><input type="checkbox" id="oOn" ${o.enabled ? 'checked' : ''}> распознавать изображения и сканы</label>
          <div class="row"><div><label>Языки (через +)</label><input id="oLangs" style="width:100%" value="${esc(o.langs)}"></div>
            <div><label>Изображений за импорт</label><input id="oMax" type="number" style="width:100%" value="${o.maxImagesPerImport}"></div></div>
          <div class="row"><div><label>Страниц из одного PDF</label><input id="oPages" type="number" style="width:100%" value="${o.maxPdfPages}"></div>
            <div><label>Мин. размер файла, КБ</label><input id="oMin" type="number" step="any" style="width:100%" value="${Math.round((o.minBytes || 0) / 102.4) / 10}"></div>
            <div><label>Тайм-аут, с</label><input id="oTime" type="number" style="width:100%" value="${o.timeoutSec}"></div></div>
          <p><button class="btn primary" id="oSave">Сохранить</button> <button class="btn" id="oTest">Проверить на образце</button> <a id="oPick" class="small">или на своём файле…</a><input type="file" id="oFile" hidden accept=".png,.jpg,.jpeg,.bmp,.webp,.pbm,.pdf"></p>
          <div class="small muted">Последний результат: ${o.lastResult ? `${fmtTs(o.lastResult.at)} (${esc(o.lastResult.source || '')}) — кандидатов ${o.lastResult.candidates}, распознано ${o.lastResult.recognized}, страниц ${o.lastResult.images}, ${(o.lastResult.ms / 1000).toFixed(1)} с${o.lastResult.failed ? `, <span style="color:#f87171">ошибок ${o.lastResult.failed}</span>` : ''}` : '—'}</div>
        </div>
        <div class="card"><h3>Результат проверки OCR</h3><div id="oOut" class="small muted">Нажмите «Проверить на образце» — будет распознан встроенный скан <code>samples/scan-sebestoimost.png</code> и показаны найденные категории (например, «Коммерческая тайна»).<br><br>
          Ограничения: распознаются JPEG- и Flate-изображения внутри PDF; сканы в форматах CCITT G4 и JBIG2 (чёрно-белые, от некоторых МФУ) пока пропускаются — сохраняйте сканы в цвете/оттенках серого или в PNG/JPEG. Логотипы и мелкие картинки (меньше заданного размера) не распознаются.</div></div>
      </div>`;
    bindCommon();
    const oform = () => ({ enabled: $('#oOn').checked, langs: $('#oLangs').value, maxImagesPerImport: $('#oMax').value, maxPdfPages: $('#oPages').value, minKb: $('#oMin').value, timeoutSec: $('#oTime').value });
    $('#oSave').onclick = async () => { await call('saveOcrSettings', { settings: oform() }); toast('Настройки OCR сохранены'); go('connectors'); };
    const ocrRun = async (arg) => {
      $('#oOut').textContent = 'Распознавание… (первый запуск загружает модели, 1–3 с)';
      try {
        const r = await API.call('ocrTest', arg);
        $('#oOut').innerHTML = `<span style="color:#34d399">Готово</span> за ${(r.ms / 1000).toFixed(1)} с • ${esc(r.name)} • страниц ${r.images} • символов ${r.chars} • уверенность ${r.confidence}%<br>Категории: ${r.categories.length ? r.categories.map((x) => `<span class="chip">${esc(x)}</span>`).join(' ') : '—'}<pre style="white-space:pre-wrap;max-height:260px;overflow:auto">${esc(r.text)}</pre>`;
      } catch (e) { $('#oOut').innerHTML = `<span style="color:#f87171">${esc(e.message)}</span>`; }
    };
    $('#oTest').onclick = () => ocrRun({});
    $('#oPick').onclick = () => $('#oFile').click();
    $('#oFile').onchange = async () => {
      if (!$('#oFile').files.length) return;
      const [f] = await API.readFiles($('#oFile').files);
      ocrRun({ name: f.name, base64: f.base64 });
    };
    $('#aMode').onchange = () => { $('#aLdap').style.display = $('#aMode').value === 'ldap' ? '' : 'none'; };
    const aform = () => ({ mode: $('#aMode').value, url: $('#aUrl').value, security: $('#aSec').value, bindDn: $('#aBind').value, password: $('#aPass').value, baseDn: $('#aBase').value, filter: $('#aFilter').value, autoHours: $('#aAuto').value, rejectUnauthorized: $('#aCert').checked, markMissing: $('#aMiss').checked });
    $('#aSave').onclick = async () => { await call('saveDirectorySettings', { settings: aform() }); toast('Настройки каталога сохранены'); go('connectors'); };
    $('#aTest').onclick = async () => {
      $('#aOut').textContent = 'Запрос к каталогу…';
      try {
        const r = await call('directoryTest', { settings: aform() });
        $('#aOut').innerHTML = `<span style="color:#34d399">Подключено.</span> Записей: ${r.entries}, сотрудников: ${r.employees} (отключённых ${r.disabled})${r.truncated ? ' — <b>выборка неполная</b>' : ''}<br>` + r.sample.map((e) => `${esc(e.login)} — ${esc(e.name)} <span class="muted">${esc(e.department)}</span>`).join('<br>');
      } catch (e) { $('#aOut').innerHTML = `<span style="color:#f87171">${esc(e.message)}</span>`; }
    };
    $('#aSync').onclick = async () => {
      $('#aOut').textContent = 'Синхронизация…';
      try {
        await call('saveDirectorySettings', { settings: aform() });
        const r = await call('directorySync', {});
        toast(`Каталог: добавлено ${r.added}, обновлено ${r.updated}, уволено ${r.dismissed}`);
        go('connectors');
      } catch (e) { $('#aOut').innerHTML = `<span style="color:#f87171">${esc(e.message)}</span>`; }
    };
    const form = () => ({ host: $('#iHost').value, port: $('#iPort').value, security: $('#iSec').value, mailbox: $('#iBox').value, user: $('#iUser').value, password: $('#iPass').value, maxPerSync: $('#iMax').value, autoMinutes: $('#iAuto').value, rejectUnauthorized: $('#iCert').checked });
    $('#iSec').onchange = () => { $('#iPort').value = $('#iSec').value === 'tls' ? 993 : 143; };
    $('#iSave').onclick = async () => { await call('saveImapSettings', { settings: form() }); toast('Настройки сохранены'); go('connectors'); };
    $('#iTest').onclick = async () => {
      $('#iOut').textContent = 'Подключение…';
      try {
        const r = await call('imapTest', { settings: form() });
        $('#iOut').innerHTML = `<span style="color:#34d399">Подключено.</span> Писем в папке: ${r.exists}; UIDVALIDITY ${r.uidValidity || '—'}`;
      } catch (e) { $('#iOut').innerHTML = `<span style="color:#f87171">${esc(e.message)}</span>`; }
    };
    $('#iSync').onclick = async () => {
      $('#iOut').textContent = 'Синхронизация…';
      try {
        const r = await call('imapSync', {});
        toast(`Получено писем: ${r.fetched}, новых событий: ${r.added}`);
        go('connectors');
      } catch (e) { $('#iOut').innerHTML = `<span style="color:#f87171">${esc(e.message)}</span>`; }
    };
  };

  // =====================================================================
  views.audit = async () => {
    const rows = await call('listAudit', { limit: 500 });
    view.innerHTML = `
      <div class="card"><div class="small muted">Журнал фиксирует действия пользователей Watch-Hub: вердикты по инцидентам, изменение политик, импорт, выгрузки отчётов, проверку меток. Нужен для контроля самих аналитиков СБ («кто сторожит сторожей») и как доказательство корректности процедуры. Хранятся последние 5000 записей.</div></div>
      <div class="card" style="margin-top:16px;padding:0"><table><tr><th style="width:150px">Время</th><th style="width:140px">Пользователь</th><th style="width:150px">Действие</th><th>Подробности</th></tr>
      ${rows.map((a) => `<tr><td class="small">${fmtTs(a.ts)}</td><td>${esc(a.actor)}</td><td class="small muted">${esc(a.action)}</td><td>${esc(a.details)}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">Записей нет</td></tr>'}</table></div>`;
  };

  // =====================================================================
  // Администрирование (v0.6.0): пользователи и роли, вход, шифрование, резервные копии, обновления
  views.admin = async () => {
    const [u, sec, upd] = await Promise.all([call('listUsers'), call('getSecurity'), call('getUpdate')]);
    const enc = sec.encryption;
    const roleOpts = (sel) => Object.entries(u.roles).map(([k, v]) => `<option value="${k}" ${sel === k ? 'selected' : ''}>${esc(v.label)}</option>`).join('');
    const permRows = Object.entries(u.perms).map(([p, label]) => `<tr><td class="small">${esc(label)}</td>${Object.keys(u.roles).map((r) => `<td style="text-align:center">${u.roles[r].perms.includes(p) ? '✔' : '<span class="muted">—</span>'}</td>`).join('')}</tr>`).join('');
    const us = upd.settings;
    const lastUpd = us.lastResult ? (us.lastResult.error ? `<span style="color:#f87171">${esc(us.lastResult.error)}</span>` : `найдена версия ${esc(us.lastResult.version)}${us.lastResult.available ? ' — <b>доступно обновление</b>' : ' (установлена актуальная)'}`) + ` <span class="muted">${fmtTs(us.lastResult.at)}</span>` : '<span class="muted">не проверялось</span>';
    view.innerHTML = `
      ${u.open ? `<div class="banner"><b>Вход не настроен.</b> Любой, кто запустит Watch-Hub под любой учётной записью Windows на этом компьютере, получает полный доступ. Создайте первого пользователя с ролью «Администратор» — после этого вход станет обязательным для всех.</div>` : ''}
      <div class="grid g2">
        <div class="card"><h3>Пользователи Watch-Hub (${u.users.length})</h3>
          <table><tr><th>Логин</th><th>Роль</th><th>Вход</th><th>Последний вход</th><th></th></tr>
          ${u.users.map((x) => `<tr><td><b>${esc(x.login)}</b><div class="small muted">${esc(x.name)}</div></td><td>${esc(x.roleLabel)}${x.disabled ? ' <span class="chip warn">отключён</span>' : ''}${x.lockedUntil ? ' <span class="chip warn">заблокирован</span>' : ''}</td>
            <td class="small">${x.hasPassword ? 'пароль' : ''}${x.hasPassword && x.windows ? ' + ' : ''}${x.windows ? 'Windows: ' + esc(x.windows) : ''}</td><td class="small muted">${fmtTs(x.lastLoginAt) || '—'}</td>
            <td style="white-space:nowrap"><button class="btn sm" data-uedit="${esc(x.login)}">Изменить</button> <button class="btn sm danger" data-udel="${esc(x.login)}">✕</button></td></tr>`).join('') || '<tr><td colspan="5" class="muted">Пользователей нет — вход не требуется</td></tr>'}</table>
          <h3 style="margin-top:16px" id="uFormTitle">${u.open ? 'Первый администратор' : 'Новый пользователь'}</h3>
          <div class="form-grid">
            <div><label>Логин</label><input id="uLogin" placeholder="petrov"></div>
            <div><label>ФИО</label><input id="uName"></div>
            <div><label>Роль</label><select id="uRole">${roleOpts('admin')}</select></div>
            <div><label>Учётная запись Windows (вход без пароля)</label><input id="uWin" placeholder="DOMAIN\\user"></div>
            <div><label>Пароль (≥ 8, буквы и цифры)</label><input id="uPass" type="password" autocomplete="new-password"></div>
            <div><label>&nbsp;</label><label class="check"><input type="checkbox" id="uMust"> сменить при первом входе</label></div>
          </div>
          <label class="check"><input type="checkbox" id="uDis"> отключён</label>
          <div class="small muted" style="margin-top:6px">${u.osAccount ? `Текущая учётная запись Windows: <a id="uMine">${esc(u.osAccount)}</a> (нажмите, чтобы подставить).` : 'Вход под учётной записью Windows доступен только в настольном приложении.'} Пароль можно не задавать, если указана учётная запись Windows. Изменение пароля другим пользователям — сброс; свой пароль меняется кнопкой «Пароль» вверху.</div>
          <p><button class="btn primary" id="uSave">Сохранить пользователя</button> <button class="btn" id="uNew">Очистить форму</button></p>
          <details><summary class="small muted">Права ролей</summary><table style="margin-top:8px"><tr><th>Право</th>${Object.values(u.roles).map((r) => `<th style="text-align:center">${esc(r.label)}</th>`).join('')}</tr>${permRows}</table></details>
          ${u.open ? '' : `<h3 style="margin-top:16px">Отключить вход</h3>
          <div class="small muted">Удаляет <b>всех</b> пользователей Watch-Hub (${u.users.length}) и завершает сеансы — программа снова будет открываться без пароля
            у любого, кто войдёт в Windows под этой учётной записью. Данные, политики, шифрование и журнал сохраняются. Включить вход снова — создать администратора.</div>
          <div class="form-grid"><div><label>Ваш пароль${me && me.via === 'windows' ? ' (если задан)' : ''}</label><input id="dlPass" type="password" autocomplete="current-password"></div>
            <div><label>Введите ОТКЛЮЧИТЬ</label><input id="dlWord" autocomplete="off"></div></div>
          <p><button class="btn danger" id="dlGo">Отключить вход</button></p>`}
        </div>
        <div>
          <div class="card"><h3>Вход и сеансы</h3>
            <div class="form-grid">
              <div><label>Завершать сеанс при бездействии, мин (0 — не завершать)</label><input id="sMin" type="number" min="0" value="${sec.security.sessionMinutes}"></div>
              <div><label>Блокировка после неудачных попыток</label><input id="sFail" type="number" min="3" value="${sec.security.maxFailed}"></div>
              <div><label>Длительность блокировки, мин</label><input id="sLock" type="number" min="1" value="${sec.security.lockMinutes}"></div>
              <div><label>&nbsp;</label><label class="check"><input type="checkbox" id="sWin" ${sec.security.allowWindowsLogin ? 'checked' : ''}> вход под учётной записью Windows</label></div>
            </div>
            <p><button class="btn" id="sSave">Сохранить</button></p>
            <div class="small muted">Активные сеансы: ${sec.sessions.map((x) => `${esc(x.login)} (${x.via === 'windows' ? 'Windows' : x.via === 'setup' ? 'настройка' : 'пароль'}, с ${fmtTs(x.createdAt)})`).join(', ') || 'нет'}</div>
          </div>
          <div class="card" style="margin-top:16px"><h3>Шифрование хранилища ${enc.enabled ? '<span class="chip">включено</span>' : '<span class="chip warn">выключено</span>'}</h3>
            ${!enc.supported ? '<div class="small muted">Доступно только для хранилища SQLite.</div>' : enc.enabled ? `
              <div class="kv"><div>Алгоритм</div><div>AES-256-GCM, ключ ${esc(enc.keyId)}</div><div>Защита ключа</div><div>${enc.protector === 'dpapi' ? 'Windows DPAPI (учётная запись, под которой работает программа)' : '<span style="color:#fbbf24">без защиты (режим разработки) — файл ключа лежит рядом с базой</span>'}</div>
                <div>Включено</div><div>${fmtTs(enc.enabledAt)}</div><div>Файл ключа</div><div class="small" style="word-break:break-all">${esc(enc.keyFile)}</div></div>
              <div class="small muted">Зашифрованы события, справочники, политики, журнал и кеш анализа. В открытом виде остаются только идентификаторы и время событий. При переносе базы на другой компьютер или в другую учётную запись Windows программа попросит пароль восстановления.</div>
              <label>Новый пароль восстановления</label><div class="row"><input id="eRec" type="password" style="flex:1"><button class="btn" id="eRecSave">Сменить</button></div>
              <label>Отключить шифрование — введите ВЫКЛЮЧИТЬ</label><div class="row"><input id="eOffWord" style="flex:1"><button class="btn danger" id="eOff">Расшифровать</button></div>` : `
              <div class="small muted">Все данные (события, переписка, справочники, политики, журнал) будут зашифрованы AES-256-GCM. Ключ защищается ${enc.protector === 'dpapi' ? 'Windows DPAPI текущей учётной записи' : '<b style="color:#fbbf24">без DPAPI (режим разработки)</b>'}, его копия хранится в базе под <b>паролем восстановления</b> — он нужен при переносе базы на другой ПК. <b>Без пароля восстановления и без этой учётной записи Windows данные восстановить невозможно.</b></div>
              <div class="form-grid"><div><label>Пароль восстановления</label><input id="eP1" type="password" autocomplete="new-password"></div><div><label>Повтор</label><input id="eP2" type="password" autocomplete="new-password"></div></div>
              <p><button class="btn primary" id="eOn">Зашифровать хранилище</button></p>`}
            <div id="eOut" class="small"></div>
          </div>
          <div class="card" style="margin-top:16px"><h3>Резервная копия</h3>
            <div class="small muted">Копия содержит все данные, кроме учётных записей Watch-Hub. ${enc.enabled ? 'Хранилище зашифровано — копия выгружается только под паролем.' : 'Рекомендуется задать пароль: без него копия — открытый JSON со всеми данными расследований.'}</div>
            <div class="form-grid"><div><label>Пароль копии</label><input id="bPass" type="password" autocomplete="new-password"></div><div><label>&nbsp;</label><button class="btn" id="bExport" style="width:100%">Выгрузить</button></div></div>
            <label>Восстановление (.whbak или .json) — заменит текущие данные; пользователи, шифрование и обновления останутся текущими</label>
            <div class="form-grid"><div><input id="bRPass" type="password" placeholder="пароль копии (если есть)"></div><div><button class="btn danger" id="bImport" style="width:100%">Выбрать файл…</button></div></div>
            <input type="file" id="bFile" hidden accept=".whbak,.json">
            <div id="bOut" class="small"></div>
          </div>
          <div class="card" style="margin-top:16px"><h3>Обновления <span class="small muted">установлена ${esc(upd.currentVersion)}</span></h3>
            <div class="form-grid">
              <div><label>Источник</label><select id="pSrc">${[['off', 'выключено'], ['github', 'GitHub Releases'], ['url', 'Внутренний веб-сервер (HTTPS)'], ['folder', 'Сетевая папка']].map(([k, v]) => `<option value="${k}" ${us.source === k ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
              <div><label>&nbsp;</label><label class="check"><input type="checkbox" id="pAuto" ${us.autoCheck ? 'checked' : ''}> проверять раз в сутки</label></div>
            </div>
            <div id="pRepoW"><label>Репозиторий GitHub</label><input id="pRepo" value="${esc(us.repo)}" style="width:100%"></div>
            <div id="pUrlW"><label>Адрес (там должны лежать latest.yml и Watch-Hub-Setup-*.exe)</label><input id="pUrl" value="${esc(us.url)}" placeholder="https://intranet/soft/watch-hub" style="width:100%"></div>
            <div id="pDirW"><label>Папка (latest.yml и Watch-Hub-Setup-*.exe)</label><input id="pDir" value="${esc(us.folder)}" placeholder="\\\\fs01\\soft\\Watch-Hub" style="width:100%"></div>
            <p><button class="btn" id="pSave">Сохранить</button> <button class="btn" id="pCheck">Проверить</button> <button class="btn" id="pGet" ${upd.pending && upd.pending.available ? '' : 'disabled'}>Загрузить</button> <button class="btn primary" id="pInst" ${upd.downloaded && upd.canInstall ? '' : 'disabled'}>Установить и перезапустить</button></p>
            <div class="small">Последняя проверка: ${lastUpd}</div>
            <div id="pOut" class="small" style="margin-top:6px"></div>
            <div class="small muted" style="margin-top:6px">Перед установкой проверяются размер и SHA-512 из latest.yml, а в Windows — цифровая подпись: если установленная программа подписана, установщик обязан быть подписан тем же издателем. Программа сама в сеть не обращается, пока источник выключен.</div>
          </div>
        </div>
      </div>`;

    // --- пользователи
    const fillUser = (x) => {
      $('#uFormTitle').textContent = x ? 'Изменить пользователя ' + x.login : 'Новый пользователь';
      $('#uLogin').value = x ? x.login : ''; $('#uLogin').disabled = !!x;
      $('#uName').value = x ? x.name : ''; $('#uRole').value = x ? x.role : 'analyst'; $('#uWin').value = x ? x.windows : '';
      $('#uPass').value = ''; $('#uMust').checked = !x; $('#uDis').checked = x ? x.disabled : false;
      $('#uPass').placeholder = x && x.hasPassword ? 'не менять' : '';
    };
    if (!u.open) fillUser(null);
    if ($('#uMine')) $('#uMine').onclick = () => { $('#uWin').value = u.osAccount; };
    $('#uNew').onclick = () => fillUser(null);
    $$('[data-uedit]').forEach((b) => { b.onclick = () => fillUser(u.users.find((x) => x.login === b.dataset.uedit)); });
    $$('[data-udel]').forEach((b) => { b.onclick = async () => { if (confirm(`Удалить пользователя ${b.dataset.udel}?`)) { await call('deleteUser', { login: b.dataset.udel }); toast('Пользователь удалён'); go('admin'); } }; });
    if ($('#dlGo')) $('#dlGo').onclick = async () => {
      if ($('#dlWord').value.trim() !== 'ОТКЛЮЧИТЬ') return toast('Для отключения входа введите слово ОТКЛЮЧИТЬ', true);
      if (!confirm('Удалить всех пользователей Watch-Hub и открывать программу без пароля?')) return;
      try {
        await call('disableLogin', { confirm: 'ОТКЛЮЧИТЬ', password: $('#dlPass').value });
      } catch (_) { return; }
      API.setToken(null);
      toast('Вход отключён: программа открывается без пароля');
      boot();
    };
    $('#uSave').onclick = async () => {
      const user = { login: $('#uLogin').value, name: $('#uName').value, role: $('#uRole').value, windows: $('#uWin').value, password: $('#uPass').value, mustChange: $('#uMust').checked, disabled: $('#uDis').checked, unlock: true };
      const r = await call('saveUser', { user });
      if (r.token) { API.setToken(r.token); toast('Администратор создан — вход теперь обязателен. Вы вошли как ' + r.user.login); return boot(); }
      toast(r.created ? 'Пользователь создан' : 'Изменения сохранены');
      go('admin');
    };
    // --- вход и сеансы
    $('#sSave').onclick = async () => { await call('saveSecurity', { settings: { sessionMinutes: $('#sMin').value, maxFailed: $('#sFail').value, lockMinutes: $('#sLock').value, allowWindowsLogin: $('#sWin').checked } }); toast('Параметры входа сохранены'); go('admin'); };
    // --- шифрование
    if ($('#eOn')) $('#eOn').onclick = async () => {
      if ($('#eP1').value !== $('#eP2').value) return toast('Пароли восстановления не совпадают', true);
      if (!confirm('Зашифровать хранилище? Запишите пароль восстановления и храните его отдельно (например, в сейфе) — без него перенос базы на другой компьютер невозможен.')) return;
      $('#eOut').textContent = 'Шифрование… (на больших базах — до минуты)';
      const r = await call('enableEncryption', { recoveryPassword: $('#eP1').value });
      toast('Хранилище зашифровано' + ((r.removedPlainFiles || []).length ? `; удалены открытые копии: ${r.removedPlainFiles.length}` : ''));
      go('admin');
    };
    if ($('#eRecSave')) $('#eRecSave').onclick = async () => { await call('changeRecoveryPassword', { recoveryPassword: $('#eRec').value }); toast('Пароль восстановления изменён'); go('admin'); };
    if ($('#eOff')) $('#eOff').onclick = async () => {
      if (!confirm('Расшифровать все данные и удалить ключ?')) return;
      $('#eOut').textContent = 'Расшифровка…';
      await call('disableEncryption', { confirm: $('#eOffWord').value.trim() });
      toast('Шифрование выключено');
      go('admin');
    };
    // --- резервная копия
    $('#bExport').onclick = async () => {
      const r = await call('exportData', { password: $('#bPass').value || undefined });
      const res = await API.save(r.filename, r.json, 'application/json');
      if (res && !res.canceled) toast(`Резервная копия ${r.encrypted ? '(зашифрована) ' : ''}сохранена: ${res.path || r.filename}`);
    };
    $('#bImport').onclick = () => $('#bFile').click();
    $('#bFile').onchange = async (e) => {
      if (!e.target.files.length) return;
      if (!confirm('Заменить ВСЕ текущие данные содержимым резервной копии?')) return;
      const [f] = await API.readFiles(e.target.files);
      $('#bOut').textContent = 'Восстановление…';
      try {
        const r = await API.call('importBackup', { base64: f.base64, password: $('#bRPass').value || undefined });
        toast(`Восстановлено: событий ${r.events}, сотрудников ${r.employees}`);
        go('dashboard');
      } catch (err) { $('#bOut').innerHTML = `<span style="color:#f87171">${esc(err.message)}</span>`; }
    };
    // --- обновления
    const srcVis = () => { const v = $('#pSrc').value; $('#pRepoW').classList.toggle('hidden', v !== 'github'); $('#pUrlW').classList.toggle('hidden', v !== 'url'); $('#pDirW').classList.toggle('hidden', v !== 'folder'); };
    $('#pSrc').onchange = srcVis; srcVis();
    const pform = () => ({ source: $('#pSrc').value, repo: $('#pRepo').value, url: $('#pUrl').value, folder: $('#pDir').value, autoCheck: $('#pAuto').checked });
    $('#pSave').onclick = async () => { await call('saveUpdateSettings', { settings: pform() }); toast('Настройки обновлений сохранены'); go('admin'); };
    $('#pCheck').onclick = async () => {
      $('#pOut').textContent = 'Проверка…';
      try {
        await call('saveUpdateSettings', { settings: pform() });
        const r = await API.call('updateCheck');
        $('#pOut').innerHTML = r.available ? `<span style="color:#34d399">Доступна версия ${esc(r.version)}</span> (${(r.size / 1048576).toFixed(1)} МБ${r.releaseDate ? ', ' + fmtTs(r.releaseDate) : ''})${r.notes ? `<pre class="msg" style="max-height:160px">${esc(r.notes)}</pre>` : ''}` : `Установлена актуальная версия (в источнике — ${esc(r.version)}).`;
        $('#pGet').disabled = !r.available;
      } catch (e) { $('#pOut').innerHTML = `<span style="color:#f87171">${esc(e.message)}</span>`; }
    };
    $('#pGet').onclick = async () => {
      $('#pOut').textContent = 'Загрузка и проверка SHA-512…';
      try {
        const r = await API.call('updateDownload');
        $('#pOut').innerHTML = `<span style="color:#34d399">Загружено и проверено:</span> ${esc(r.file)}`;
        $('#pInst').disabled = !upd.canInstall;
        if (!upd.canInstall) $('#pOut').innerHTML += '<br><span class="muted">Установка доступна только в настольном приложении.</span>';
      } catch (e) { $('#pOut').innerHTML = `<span style="color:#f87171">${esc(e.message)}</span>`; }
    };
    $('#pInst').onclick = async () => {
      if (!confirm('Установить обновление? Программа закроется и запустится заново после установки.')) return;
      $('#pOut').textContent = 'Проверка цифровой подписи…';
      try { const r = await API.call('updateInstall'); $('#pOut').innerHTML = `Запущена установка ${esc(r.version)}. ${esc(r.signature)}`; } catch (e) { $('#pOut').innerHTML = `<span style="color:#f87171">${esc(e.message)}</span>`; }
    };
  };

  // =====================================================================
  // =====================================================================
  // Справка (v0.7.2): пошаговое внедрение с автоматическими отметками, вопросы и ответы, руководство и справочники —
  // тексты docs/*.md из папки установки (resources\docs), отображаются через markdown.js
  const HELP_TABS = [['faq', 'Вопросы и ответы'], ['guide', 'Руководство'],
    ['data_format', 'Форматы данных'], ['detection', 'Механизмы обнаружения'], ['legal', 'Правовые требования']];
  const DOC_OF_TAB = { deploy: 'DEPLOYMENT', faq: 'FAQ', guide: 'GUIDE', data_format: 'DATA_FORMAT', detection: 'DETECTION_MECHANISMS', legal: 'LEGAL' };
  const TAB_OF_DOC = Object.fromEntries(Object.entries(DOC_OF_TAB).map(([k, v]) => [v, k]));
  // Раздел руководства для кнопки «Справка» в каждом экране
  const HELP_SECTIONS = { dashboard: '10.1', incidents: '10.2', risks: '10.3', timeline: '10.11', graph: '10.4', findings: '10.5', behavior: '10.6',
    traps: '10.7', policies: '8', data: '10.8', connectors: '9', audit: '10.10', admin: '7' };
  const helpState = { tab: 'faq', target: null, q: '' };
  const docCache = {};
  const navLabel = (v) => { const a = $(`#nav a[data-view="${v}"]`); return a ? a.lastChild.textContent.trim() : v; };
  const norm = (s) => String(s || '').toLowerCase().replace(/ё/g, 'е');

  async function loadDoc(name) {
    if (!docCache[name]) docCache[name] = (await API.call('getDoc', { name })).text;
    return docCache[name];
  }
  function openHelp(tab, target) {
    if (tab === 'setup' || tab === 'deploy') { openDeploy(); return; } // пошаговое внедрение — отдельный экран
    helpState.tab = tab || 'faq';
    helpState.target = target || null;
    if (tab !== helpState.lastTab) helpState.q = '';
    helpState.lastTab = tab;
    closeDrawer();
    go('help');
  }
  const resolveLink = (href) => {
    if (/^(https?:|#|app:)/i.test(href)) return href;
    const m = /^([\w-]+)\.md(#.*)?$/i.exec(href);
    return m && TAB_OF_DOC[m[1].toUpperCase()] ? href : null; // прочие .md (план, журнал разработки) в установку не входят
  };

  views.help = async () => {
    const tab = HELP_TABS.some(([k]) => k === helpState.tab) ? helpState.tab : 'faq';
    view.innerHTML = `<div class="banner small" style="margin:0 0 12px">Нужен порядок внедрения по шагам? Откройте <a data-go="deploy"><b>«Инструкция по внедрению»</b></a> — там всё по порядку: кто, что нажать, как проверить.</div>
      <div class="help-tabs">${HELP_TABS.map(([k, l]) => `<button class="htab ${k === tab ? 'active' : ''}" data-htab="${k}">${l}</button>`).join('')}</div><div id="helpBody"></div>`;
    $$('[data-htab]').forEach((b) => { b.onclick = () => openHelp(b.dataset.htab); });
    $('#helpBody').addEventListener('click', onHelpClick);
    bindCommon(view);
    await renderDoc(DOC_OF_TAB[tab]);
  };

  function onHelpClick(e) {
    const g = e.target.closest('[data-guide]');
    if (g) { e.preventDefault(); openHelp('guide', g.dataset.guide); return; }
    const an = e.target.closest('[data-anchor]');
    if (an) { e.preventDefault(); scrollToTarget(an.dataset.anchor); return; }
    const a = e.target.closest('a[data-md-link]');
    if (!a) return;
    const href = a.dataset.mdLink;
    if (/^https?:/i.test(href)) return; // внешняя ссылка — откроется в браузере
    e.preventDefault();
    if (href.startsWith('app:')) { go(href.slice(4)); return; }
    if (href.startsWith('#')) { scrollToTarget(decodeURIComponent(href.slice(1))); return; }
    const m = /^([\w-]+)\.md(?:#(.*))?$/i.exec(href);
    if (m) openHelp(TAB_OF_DOC[m[1].toUpperCase()], m[2] ? decodeURIComponent(m[2]) : null);
  }

  /** Перейти к разделу: «9.2» (номер раздела руководства) или якорь заголовка. */
  function scrollToTarget(target) {
    const doc = $('#helpDoc');
    if (!doc || !target) return;
    let el = null;
    if (/^\d+(\.\d+)*$/.test(target)) {
      el = $$('h1,h2,h3,h4', doc).find((h) => h.dataset.num === target);
    }
    const ids = [`h-${target}`, target];
    el = el || $$('[id]', doc).find((x) => ids.includes(x.id));
    if (!el) { toast('Раздел «' + target + '» не найден в документе', true); return; }
    const det = el.closest('details');
    if (det) det.open = true;
    if (el.scrollIntoView) el.scrollIntoView({ block: 'start' });
    el.classList.add('flash');
    setTimeout(() => el.classList.remove('flash'), 1600);
  }

  async function renderDoc(name) {
    const body = $('#helpBody');
    let md;
    try { md = await loadDoc(name); } catch (e) { body.innerHTML = `<div class="empty"><h2>Справка недоступна</h2><p>${esc(e.message)}</p></div>`; return; }
    const r = Markdown.render(md, { idPrefix: 'h-', resolveLink });
    const isFaq = name === 'FAQ';
    const toc = r.toc.filter((t) => t.level >= 2 && t.level <= (isFaq ? 2 : 3) && !/^содержание$/i.test(t.text));
    body.innerHTML = `<div class="help-layout">
      <aside class="help-toc"><input id="helpQ" placeholder="${isFaq ? 'Поиск по вопросам и ответам…' : 'Поиск по документу…'}" value="${esc(helpState.q)}">
        <div id="helpHits" class="small"></div>
        <nav>${toc.map((t) => `<a data-anchor="${esc(t.id.replace(/^h-/, ''))}" class="lvl${t.level}">${esc(t.text)}</a>`).join('')}</nav></aside>
      <article class="help md" id="helpDoc">${r.html}</article></div>`;
    const doc = $('#helpDoc');
    // номера разделов для переходов «руководство, 9.2»
    r.toc.forEach((t) => { const h = doc.querySelector(`[id="${t.id}"]`); if (h && t.num) h.dataset.num = t.num; });
    if (isFaq) faqify(doc);
    const search = () => {
      const q = norm($('#helpQ').value.trim());
      helpState.q = $('#helpQ').value;
      if (isFaq) {
        let shown = 0;
        $$('details.faq', doc).forEach((d) => { const hit = !q || norm(d.textContent).includes(q); d.style.display = hit ? '' : 'none'; d.open = !!q && hit; if (hit) shown++; });
        $$('h2', doc).forEach((h) => { let n = h.nextElementSibling, any = false; while (n && n.tagName !== 'H2') { if (n.matches('details.faq') && n.style.display !== 'none') any = true; n = n.nextElementSibling; } h.style.display = any || !q ? '' : 'none'; });
        $('#helpHits').textContent = q ? `Найдено вопросов: ${shown}` : '';
        return;
      }
      if (q.length < 2) { $('#helpHits').innerHTML = ''; return; }
      const heads = $$('h2,h3', doc);
      const hits = [];
      heads.forEach((h, k) => {
        let txt = h.textContent + ' ';
        let n = h.nextElementSibling;
        while (n && n !== heads[k + 1]) { txt += n.textContent + ' '; n = n.nextElementSibling; }
        const p = norm(txt).indexOf(q);
        if (p >= 0) hits.push({ id: h.id.replace(/^h-/, ''), title: h.textContent, snip: txt.slice(Math.max(0, p - 50), p + q.length + 70).replace(/\s+/g, ' ') });
      });
      $('#helpHits').innerHTML = hits.length ? `<div class="muted">Найдено разделов: ${hits.length}</div>${hits.slice(0, 40).map((x) => `<a class="hit" data-anchor="${esc(x.id)}"><b>${esc(x.title)}</b><span class="muted">…${esc(x.snip)}…</span></a>`).join('')}` : '<div class="muted">Ничего не найдено</div>';
    };
    $('#helpQ').addEventListener('input', search);
    if (helpState.q) search();
    if (helpState.target) { const t = helpState.target; helpState.target = null; setTimeout(() => scrollToTarget(t), 0); }
  }

  /** Вопросы и ответы: каждый «### вопрос» с ответом → раскрывающийся блок. */
  function faqify(doc) {
    $$('h3', doc).forEach((h) => {
      const det = document.createElement('details');
      det.className = 'faq';
      const sum = document.createElement('summary');
      sum.innerHTML = h.innerHTML;
      sum.id = h.id;
      if (h.dataset.num) sum.dataset.num = h.dataset.num;
      det.appendChild(sum);
      let n = h.nextElementSibling;
      while (n && !/^(H1|H2|H3|HR)$/.test(n.tagName)) { const nx = n.nextElementSibling; det.appendChild(n); n = nx; }
      h.replaceWith(det);
    });
    $$('hr', doc).forEach((x) => x.remove());
  }


  // =====================================================================
  // Инструкция по внедрению (v0.7.3): docs/DEPLOYMENT.md — линейный порядок шагов «кто — что нажать — результат»;
  // у шагов, которые программа может проверить сама, — отметка выполнения из getSetupChecklist
  const DEPLOY_CHECKS = { 1: 'org', 2: 'legal', 7: 'admins', 9: 'encryption', 11: 'orgPolicy', 12: 'competitors', 13: 'protected', 15: 'employees',
    17: 'mail', 18: 'winlogs', 19: 'proxy', 20: 'onec', 21: 'realData', 22: 'verdicts', 24: 'backup', 25: 'updates' };
  const stepNo = (text) => { const m = /^Шаг (\d+)\./.exec(text || ''); return m ? Number(m[1]) : null; };
  let deployTarget = null;
  function openDeploy(step) { deployTarget = step || null; closeDrawer(); go('deploy'); }

  views.deploy = async () => {
    const [md, c] = await Promise.all([loadDoc('DEPLOYMENT'), call('getSetupChecklist').catch(() => null)]);
    const r = Markdown.render(md, { idPrefix: 'h-', resolveLink });
    const byId = c ? Object.fromEntries(c.steps.map((s) => [s.id, s])) : {};
    const stateOf = (n) => byId[DEPLOY_CHECKS[n]] || null;
    const steps = r.toc.filter((t) => t.level === 3 && stepNo(t.text));
    const next = c && steps.find((t) => { const s = stateOf(stepNo(t.text)); return s && !s.done && !s.optional; });
    const pct = c ? Math.round((100 * c.done) / (c.total || 1)) : 0;
    const mark = (t) => { const s = stateOf(stepNo(t.text)); return s ? (s.done ? '<b class="ok-text">✔</b> ' : s.optional ? '<span class="muted">○</span> ' : '<span class="warn-text">●</span> ') : '<span class="muted">·</span> '; };
    view.innerHTML = `<div id="deployRoot">
      <div class="card deploy-head">
        <div class="row" style="gap:16px;flex-wrap:wrap;align-items:center">
          <div style="flex:1;min-width:260px"><h3 style="margin:0">${c ? `Выполнено ${c.done} из ${c.total} проверяемых шагов` : 'Инструкция по внедрению'}</h3>
            <div class="small muted">Выполняйте шаги по порядку. Отметки <b class="ok-text">✔</b> программа ставит сама по своему состоянию; шаги 1 и 2 отмечает администратор.
              <span class="warn-text">●</span> — ещё не выполнено, <span class="muted">○</span> — по возможности.</div></div>
          ${next ? `<button class="btn primary" data-step="${stepNo(next.text)}">Следующий шаг: ${esc(next.text.replace(/^Шаг \d+\.\s*/, ''))}</button>` : ''}
          <button class="btn" id="dpPrint" title="Печать или сохранение в PDF через «Microsoft Print to PDF»">Печать</button>
          <button class="btn" id="dpSave" title="Отдельный HTML-файл — можно отправить исполнителям или открыть в браузере">Сохранить файлом</button>
        </div>
        ${c ? `<div class="bar setup-bar"><i style="width:${pct}%;background:${pct === 100 ? 'var(--ok)' : 'var(--accent)'}"></i></div>` : ''}
        ${c && c.isDemo ? '<div class="banner small" style="margin:12px 0 0">Сейчас загружены <b>демо-данные</b> — шаги с данными засчитываются только на реальных данных. Закончив знакомство: «Данные» → «Очистить данные» (шаг 6).</div>' : ''}
        ${c && c.done === c.total ? '<div class="banner ok small" style="margin:12px 0 0">Все проверяемые шаги выполнены. Осталось утвердить регламент (шаг 26) и принять внедрение (шаг 27).</div>' : ''}
      </div>
      <div class="help-layout deploy">
        <aside class="help-toc"><nav>${r.toc.filter((t) => t.level === 2 || (t.level === 3 && stepNo(t.text))).map((t) => t.level === 2
          ? `<a data-anchor="${esc(t.id)}" class="lvl2"><b>${esc(t.text)}</b></a>`
          : `<a data-step="${stepNo(t.text)}" class="lvl3">${mark(t)}${esc(t.text)}</a>`).join('')}</nav></aside>
        <article class="help md" id="helpDoc">${r.html}</article>
      </div></div>`;
    const root = $('#deployRoot');
    const doc = $('#helpDoc');
    // Под заголовком шага — отметка выполнения, текущее состояние и кнопки
    $$('h3', doc).forEach((h) => {
      const n = stepNo(h.textContent);
      if (!n) return;
      h.dataset.step = n;
      const s = stateOf(n);
      if (!s) return;
      h.classList.add(s.done ? 'step-done' : 'step-todo');
      h.insertAdjacentHTML('afterbegin', s.done ? '<span class="step-badge ok">✔</span>' : '');
      const canGo = s.go && !(VIEW_PERMS[s.go] && !may(VIEW_PERMS[s.go]));
      h.insertAdjacentHTML('afterend', `<div class="dstep ${s.done ? 'done' : ''}" data-check="${s.id}">
        <div><b>${s.done ? 'Выполнено' : s.optional ? 'По возможности' : 'Не выполнено'}.</b> <span>${esc(s.state)}</span>${s.warn ? `<div class="warn-text">⚠ ${esc(s.warn)}</div>` : ''}</div>
        <div class="step-actions">${canGo ? `<button class="btn sm" data-go="${s.go}">Открыть «${esc(navLabel(s.go))}»</button>` : ''}
          ${s.manual && may('admin') ? `<button class="btn sm ${s.done ? '' : 'primary'}" data-mark="${s.id}" data-done="${s.done ? 0 : 1}">${s.done ? 'Снять отметку' : 'Отметить выполненным'}</button>` : ''}
          ${s.manual && !may('admin') && !s.done ? '<span class="small muted">Отмечает администратор</span>' : ''}</div></div>`);
    });
    bindCommon(root);
    root.addEventListener('click', (e) => {
      const st = e.target.closest('[data-step]');
      if (st && !st.matches('h3')) { e.preventDefault(); const h = $(`h3[data-step="${st.dataset.step}"]`, doc); if (h) scrollToTarget(h.id); return; }
      onHelpClick(e);
    });
    $$('[data-mark]', root).forEach((b) => b.addEventListener('click', async (e) => {
      e.stopPropagation();
      await call('setSetupStep', { id: b.dataset.mark, done: b.dataset.done === '1' });
      toast(b.dataset.done === '1' ? 'Шаг отмечен выполненным' : 'Отметка снята');
      openDeploy($(`[data-check="${b.dataset.mark}"]`).previousElementSibling.dataset.step);
    }));
    $('#dpPrint').onclick = () => window.print();
    $('#dpSave').onclick = () => {
      const html = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>Инструкция по внедрению Watch-Hub</title><style>
        body{font:15px/1.55 "Segoe UI",Arial,sans-serif;max-width:900px;margin:30px auto;padding:0 20px;color:#111}
        h1{font-size:26px}h2{font-size:20px;margin-top:34px;border-top:2px solid #333;padding-top:10px}h3{font-size:16px;margin-top:24px}
        table{border-collapse:collapse;margin:10px 0}th,td{border:1px solid #999;padding:5px 9px;vertical-align:top;text-align:left}th{background:#eee}
        code{background:#f3f3f3;padding:0 3px;font-family:Consolas,monospace}pre{background:#f3f3f3;padding:10px;overflow:auto;white-space:pre-wrap}
        blockquote{border-left:3px solid #999;margin:10px 0;padding:4px 12px;color:#333}a{color:#111;text-decoration:none}
        @media print{h2,h3{page-break-after:avoid}table,pre{page-break-inside:avoid}}</style></head><body>${Markdown.render(md).html}</body></html>`;
      API.save('Watch-Hub - Инструкция по внедрению.html', html, 'text/html;charset=utf-8');
    };
    const target = deployTarget;
    deployTarget = null;
    if (target) setTimeout(() => { const h = $(`h3[data-step="${target}"]`, doc); if (h) scrollToTarget(h.id); }, 0);
  };

  // =====================================================================
  // Вход и роли (v0.6.0)
  function applyRole() {
    $$('#nav a').forEach((a) => a.classList.toggle('hidden', !!VIEW_PERMS[a.dataset.view] && !may(VIEW_PERMS[a.dataset.view])));
    $('#btnReport').classList.toggle('hidden', !may('report'));
    const box = $('#userBox');
    if (authMode === 'open' || !me) {
      box.innerHTML = may('admin') ? '<a data-go-admin class="small" title="Вход не настроен: любой, кто запустил программу, имеет права администратора">⚠ вход не настроен</a>' : '';
    } else {
      box.innerHTML = `<div class="who"><b>${esc(me.name || me.login)}</b><div class="muted">${esc(me.roleLabel)}${me.via === 'windows' ? ' • Windows' : ''}</div></div>
        <button class="btn sm" id="uPass" title="Сменить пароль">Пароль</button><button class="btn sm" id="uOut">Выйти</button>`;
      $('#uOut').onclick = async () => { await API.call('logout').catch(() => {}); API.setToken(null); boot(); };
      $('#uPass').onclick = () => changePasswordDialog(false);
    }
    const ga = $('[data-go-admin]', box);
    if (ga) ga.onclick = () => go('admin');
  }

  function loginShell(inner) {
    const el = $('#loginScreen');
    el.innerHTML = `<div class="login-box"><div class="brand" style="padding:0;border:0"><div class="logo">WH</div><div><div class="brand-name">Watch-Hub</div><div class="brand-sub">Insider Risk Analytics</div></div></div>${inner}</div>`;
    el.classList.remove('hidden');
    return el;
  }

  function showLogin(st) {
    loginShell(`<h2>Вход</h2><div class="small muted">Доступ к данным службы безопасности — только для назначенных пользователей. Все входы записываются в журнал.</div>
      <label>Логин</label><input id="lgLogin" autocomplete="username">
      <label>Пароль</label><input id="lgPass" type="password" autocomplete="current-password">
      <button class="btn primary" id="lgGo">Войти</button>
      ${st.windowsLogin ? `<button class="btn" id="lgWin">Войти как ${esc(st.windowsAccount)} (Windows)</button>` : st.windowsAccount ? `<div class="small muted" style="margin-top:12px">Учётная запись Windows ${esc(st.windowsAccount)} не привязана к пользователю Watch-Hub.</div>` : ''}
      <div class="login-err" id="lgErr"></div>
      <details class="login-help"><summary class="small">Забыли пароль или хотите убрать вход?</summary><div class="small muted">
        <p><b>Забыл пароль пользователь</b> — администратор задаёт новый: «Администрирование» → пользователь → «Изменить».</p>
        <p><b>Пароль известен, но не нужен</b> — войдите и нажмите «Администрирование» → «Отключить вход».</p>
        <p><b>Забыт пароль единственного администратора</b> — сброса нет (защита данных). Закройте программу, переименуйте папку
          <code>%APPDATA%\Watch-Hub\data</code> (Win+R → вставьте путь), запустите программу — она откроется без входа с пустой базой;
          создайте администратора и восстановите резервную копию («Администрирование» → «Резервная копия»).</p>
        <p><b>Переустановка не сбрасывает пароль</b>, потому что данные хранятся отдельно от программы. Чтобы удалить их вместе с паролем,
          при удалении программы ответьте «Да» на вопрос «Удалить также данные Watch-Hub?».</p></div></details>
      <div class="small muted" style="margin-top:8px">Версия ${esc(st.version || '')}</div>`);
    const done = (r) => { API.setToken(r.token); $('#loginScreen').classList.add('hidden'); boot(); };
    const go1 = async () => {
      $('#lgErr').textContent = '';
      try { done(await API.call('login', { login: $('#lgLogin').value, password: $('#lgPass').value })); } catch (e) { $('#lgErr').textContent = e.message; $('#lgPass').select(); }
    };
    $('#lgGo').onclick = go1;
    $('#lgPass').addEventListener('keydown', (e) => { if (e.key === 'Enter') go1(); });
    $('#lgLogin').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#lgPass').focus(); });
    if ($('#lgWin')) $('#lgWin').onclick = async () => { try { done(await API.call('loginWindows')); } catch (e) { $('#lgErr').textContent = e.message; } };
    $('#lgLogin').focus();
  }

  function showUnlock(st) {
    const l = st.locked || {};
    loginShell(`<h2>Хранилище заперто</h2>
      <div class="small muted">Данные зашифрованы, но ключ не удалось открыть: <b>${esc(l.reason || '')}</b>.<br>Так бывает после переноса базы на другой компьютер, смены учётной записи Windows или удаления файла ключа. Введите <b>пароль восстановления</b>, заданный при включении шифрования.</div>
      ${l.hasRecovery ? `<label>Пароль восстановления</label><input id="ulPass" type="password"><button class="btn primary" id="ulGo">Разблокировать</button>` : '<div class="login-err">В базе нет копии ключа под паролем восстановления — данные восстановить нельзя.</div>'}
      <div class="login-err" id="ulErr"></div><div class="small muted" style="margin-top:8px">Ключ ${esc(l.keyId || '')}</div>`);
    if (!$('#ulGo')) return;
    const go1 = async () => {
      $('#ulErr').textContent = 'Проверка…';
      try { await API.call('unlockStorage', { recoveryPassword: $('#ulPass').value }); $('#loginScreen').classList.add('hidden'); toast('Хранилище разблокировано, ключ защищён для этой учётной записи'); boot(); } catch (e) { $('#ulErr').textContent = e.message; }
    };
    $('#ulGo').onclick = go1;
    $('#ulPass').addEventListener('keydown', (e) => { if (e.key === 'Enter') go1(); });
    $('#ulPass').focus();
  }

  function changePasswordDialog(forced) {
    openDrawer(`<h2>${forced ? 'Задайте новый пароль' : 'Смена пароля'}</h2>
      ${forced ? '<div class="banner">Администратор задал вам временный пароль — смените его, чтобы продолжить.</div>' : ''}
      <div style="max-width:360px"><label>Текущий пароль</label><input id="cpOld" type="password" style="width:100%">
      <label>Новый пароль (≥ 8 символов, буквы и цифры)</label><input id="cpNew" type="password" style="width:100%">
      <label>Повтор</label><input id="cpNew2" type="password" style="width:100%">
      <p><button class="btn primary" id="cpGo">Сменить</button></p><div class="login-err" id="cpErr"></div></div>`);
    $('#cpGo').onclick = async () => {
      if ($('#cpNew').value !== $('#cpNew2').value) { $('#cpErr').textContent = 'Пароли не совпадают'; return; }
      try { await API.call('changePassword', { oldPassword: $('#cpOld').value, newPassword: $('#cpNew').value }); closeDrawer(); toast('Пароль изменён'); if (forced) boot(); } catch (e) { $('#cpErr').textContent = e.message; }
    };
  }

  let booting = false;
  async function boot() {
    if (booting) return;
    booting = true;
    try {
      const st = await API.call('authStatus');
      authMode = st.mode;
      if (st.mode === 'locked') { me = null; showUnlock(st); return; }
      if (st.mode === 'login' && !st.user) { me = null; API.setToken(null); showLogin(st); return; }
      $('#loginScreen').classList.add('hidden');
      me = st.user;
      applyRole();
      await go(VIEW_PERMS[current] && !may(VIEW_PERMS[current]) ? 'dashboard' : current);
      if (me && me.mustChange) changePasswordDialog(true);
    } catch (e) {
      view.innerHTML = `<div class="empty"><h2>Ошибка</h2><p>${esc(e.message)}</p></div>`;
    } finally { booting = false; }
  }
  API.onAuthError = () => { if (!booting) setTimeout(boot, 0); };
  if (window.watchhub && window.watchhub.onHelp) window.watchhub.onHelp((tab) => { if ($('#loginScreen').classList.contains('hidden')) openHelp(tab); });

  boot();
})();
