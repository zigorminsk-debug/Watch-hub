'use strict';
/**
 * Правила по отдельным событиям (DLP-уровень). Каждое событие анализируется
 * контентно + по каналу/адресатам; результат — инциденты с объяснением.
 */
const { analyzeText } = require('./content');
const { matchFingerprints } = require('./fingerprint');
const { matchDbPrints } = require('./dbprint');
const { domainOf, domainMatches, cleanEmail, maxSeverity, bumpSeverity } = require('./util');

const OUT_CHANNELS = new Set(['usb', 'print', 'cloud']);
const ARCHIVE_RE = /\.(zip|rar|7z|tar|gz|tgz)$/i;

/** Классификация адреса/домена получателя. */
function classifyRecipient(addr, policy, ctx) {
  const email = cleanEmail(addr);
  const d = domainOf(email);
  if (ctx.emailToUser.has(email)) return { addr: email, domain: d, kind: 'internal', user: ctx.emailToUser.get(email) };
  if (domainMatches(d, policy.companyDomains)) return { addr: email, domain: d, kind: 'internal' };
  for (const c of policy.competitors || []) {
    if (domainMatches(d, c.domains)) return { addr: email, domain: d, kind: 'competitor', competitor: c.name };
  }
  if (domainMatches(d, policy.personalDomains)) return { addr: email, domain: d, kind: 'personal' };
  const cp = ctx.counterpartyByDomain.get(d);
  if (cp) return { addr: email, domain: d, kind: 'counterparty', counterparty: cp.name };
  return { addr: email, domain: d, kind: 'external' };
}

function classifyUrl(url, policy) {
  const d = domainOf(url);
  const full = String(url || '').toLowerCase();
  for (const c of policy.competitors || []) if (domainMatches(d, c.domains)) return { kind: 'competitor', domain: d, competitor: c.name };
  if (domainMatches(d, policy.cloudServices)) return { kind: 'cloud', domain: d };
  for (const j of policy.jobSites || []) {
    const jj = j.toLowerCase();
    if (jj.includes('/') ? full.includes(jj) : domainMatches(d, [jj])) return { kind: 'job', domain: d };
  }
  if (domainMatches(d, policy.messengerWeb)) return { kind: 'messenger', domain: d };
  if (domainMatches(d, policy.personalDomains)) return { kind: 'webmail', domain: d };
  return { kind: 'web', domain: d };
}

function eventText(ev) {
  const parts = [ev.subject, ev.text];
  for (const a of ev.attachments || []) { parts.push(a.name); if (a.text) parts.push(a.text); }
  if (ev.path) parts.push(ev.path);
  return parts.filter(Boolean).join('\n');
}

function isAfterHours(ts, policy) {
  const d = new Date(ts);
  if (isNaN(d)) return false;
  const wh = policy.workHours || { start: 8, end: 19, weekend: [0, 6] };
  const h = d.getHours();
  return (wh.weekend || []).includes(d.getDay()) || h < wh.start || h >= wh.end;
}

/**
 * Анализ одного события.
 * @returns {{analysis, recipients, urlClass, outbound, incidents: Array}}
 */
function analyzeEvent(ev, policy, ctx) {
  const th = policy.thresholds || {};
  const text = eventText(ev);
  const analysis = analyzeText(text, policy);
  const fps = matchFingerprints(text, ctx.fingerprints, th.fingerprintMatch || 0.3);
  const inbound = ev.action === 'receive';
  const dbm = matchDbPrints(text, ctx.dbPrints, th.dbMatchRows || 3);
  const recipients = (ev.to || []).map((r) => classifyRecipient(r, policy, ctx));
  const sender = ev.from ? classifyRecipient(ev.from, policy, ctx) : null;
  const urlClass = ev.url ? classifyUrl(ev.url, policy) : null;

  // Для входящего письма получатели — коллеги и копии; наружу ничего не уходит
  const extRecipients = inbound ? [] : recipients.filter((r) => r.kind !== 'internal');
  const personal = extRecipients.filter((r) => r.kind === 'personal');
  const competitor = extRecipients.filter((r) => r.kind === 'competitor');
  const outbound = extRecipients.length > 0 || OUT_CHANNELS.has(ev.channel) ||
    (urlClass && ['cloud', 'competitor', 'webmail', 'messenger'].includes(urlClass.kind) && ev.action === 'upload');

  const cats = analysis.categories;
  const sensitive = !!cats.trade_secret || fps.length > 0 || analysis.honeytokens.length > 0 || dbm.length > 0;
  const afterHours = isAfterHours(ev.ts, policy);
  const incidents = [];
  const add = (rule, severity, title, details) => incidents.push({ rule, severity, title, details });

  // Honeytoken — практически гарантированная утечка
  if (analysis.honeytokens.length) {
    add('HONEYTOKEN', 'critical', 'Обнаружен honeytoken (ловушка)',
      'Найдено: ' + analysis.honeytokens.map((h) => `«${h.value}» (${h.description})`).join(', '));
  }

  // Эталонные документы
  if (fps.length) {
    const top = fps[0];
    const sev = outbound ? (competitor.length || personal.length ? 'critical' : 'high') : 'low';
    add('FINGERPRINT', sev, outbound ? 'Эталонный документ покидает периметр' : 'Перемещение эталонного документа внутри компании',
      `Совпадение с «${top.name}» ${(top.similarity * 100).toFixed(0)}% (утекло ${(top.covered * 100).toFixed(0)}% документа)`);
  }

  // Фрагмент защищаемой базы данных
  if (dbm.length) {
    const top = dbm[0];
    const big = top.rowsMatched >= 50 || top.rowsMatched >= top.total * 0.5;
    const sev = outbound ? (big || competitor.length || personal.length ? 'critical' : 'high') : inbound ? 'low' : 'medium';
    add('DB_LEAK', sev, outbound ? 'Вывод записей защищаемой базы данных' : inbound ? 'Получены записи защищаемой базы данных' : 'Перемещение записей защищаемой базы данных',
      `База «${top.name}»: найдено ${top.rowsMatched} из ${top.total} записей (по уникальным полям: ${top.strongRows})`);
  }

  // Входящая переписка с конкурентом / рекрутерами
  if (inbound && sender && sender.kind === 'competitor') {
    add('COMPETITOR_INBOUND', cats.job_search ? 'medium' : 'low', cats.job_search ? 'Предложение о работе от конкурента' : 'Входящее письмо от конкурента',
      `${sender.competitor}: ${sender.addr}`);
  }
  if (inbound && cats.job_search && sender && sender.kind !== 'internal') {
    add('JOB_SEARCH_MAIL', 'medium', 'Входящая переписка о трудоустройстве', `От: ${sender.addr}; термины: ${cats.job_search.hits.join(', ')}`);
  }

  // Конфиденциальное → личная почта / конкурент
  if (cats.trade_secret && personal.length) {
    add('SECRET_TO_PERSONAL', 'high', 'Конфиденциальные сведения отправлены на личную почту',
      `Адресаты: ${personal.map((r) => r.addr).join(', ')}; термины: ${cats.trade_secret.hits.slice(0, 5).join(', ')}`);
  }
  if (competitor.length) {
    const sev = sensitive ? 'critical' : 'medium';
    add('COMPETITOR_CONTACT', sev, sensitive ? 'Передача конфиденциальных сведений конкуренту' : 'Переписка с конкурентом',
      `Конкурент: ${[...new Set(competitor.map((r) => r.competitor))].join(', ')}; адресаты: ${competitor.map((r) => r.addr).join(', ')}`);
  }
  if (urlClass && urlClass.kind === 'competitor') {
    add('COMPETITOR_WEB', ev.action === 'upload' ? 'critical' : 'low', ev.action === 'upload' ? 'Загрузка данных на ресурс конкурента' : 'Посещение сайта конкурента', `${urlClass.competitor}: ${ev.url}`);
  }
  if (analysis.competitorMentions.length && !competitor.length && extRecipients.length) {
    add('COMPETITOR_MENTION', 'low', 'Упоминание конкурента во внешней переписке',
      [...new Set(analysis.competitorMentions.map((m) => m.competitor))].join(', '));
  }

  // Массовая выгрузка контактов/реквизитов
  const massCount = ['email', 'phone_by', 'card', 'passport_by', 'personal_id_by', 'iban_by']
    .reduce((s, k) => s + (analysis.objects[k] ? analysis.objects[k].count : 0), 0);
  if (outbound && massCount >= (th.massObjects || 10)) {
    add('MASS_PII', 'high', 'Вывод массива контактов/реквизитов (похоже на клиентскую базу)', `${massCount} объектов в одном событии`);
  }

  // Каналы: USB / печать / облака
  if (ev.channel === 'usb') {
    const files = Number(ev.files) || (ev.attachments || []).length || 1;
    let sev = files >= (th.usbFilesHigh || 50) || Number(ev.bytes) >= (th.bytesHigh || 5e7) ? 'high' : 'low';
    if (sensitive) sev = maxSeverity(sev, 'high');
    add('USB_COPY', sev, sensitive ? 'Копирование конфиденциальных файлов на USB' : 'Копирование файлов на съёмный носитель',
      `Файлов: ${files}, объём: ${fmtBytes(ev.bytes)}${ev.device ? ', устройство: ' + ev.device : ''}`);
  }
  if (ev.channel === 'print' && sensitive) {
    add('PRINT_SECRET', 'medium', 'Печать конфиденциального документа', `${ev.subject || ev.path || ''}${ev.pages ? ', страниц: ' + ev.pages : ''}`);
  }
  if ((ev.channel === 'cloud' || (urlClass && urlClass.kind === 'cloud')) && (ev.action === 'upload' || ev.channel === 'cloud')) {
    add('CLOUD_UPLOAD', sensitive ? 'high' : 'medium', sensitive ? 'Загрузка конфиденциальных данных в облако' : 'Загрузка файлов в публичное облако',
      `${ev.url || urlClass && urlClass.domain || ''} ${fmtBytes(ev.bytes)}`.trim());
  }

  // Зашифрованный архив наружу — классический способ обхода DLP
  const encArch = (ev.attachments || []).filter((a) => a.encrypted || (ARCHIVE_RE.test(a.name || '') && a.encrypted !== false && !a.text));
  if (extRecipients.length && encArch.some((a) => a.encrypted)) {
    add('ENCRYPTED_ARCHIVE', 'medium', 'Отправка зашифрованного архива за периметр', encArch.map((a) => a.name).join(', '));
  }

  // Поиск работы
  if (urlClass && urlClass.kind === 'job') {
    add('JOB_SITE', 'low', 'Посещение сайта поиска работы', ev.url);
  }
  if (cats.job_search && extRecipients.length) {
    add('JOB_SEARCH_MAIL', 'medium', 'Переписка о поиске работы', `Термины: ${cats.job_search.hits.join(', ')}`);
  }

  // Лексика: откаты / сговор / работа на конкурента / нелояльность
  if (cats.kickback) add('KICKBACK_LEXICON', 'high', 'Лексика откатов/коррупции', `Термины: ${cats.kickback.hits.join(', ')}`);
  if (cats.conspiracy) {
    const internalPeers = inbound ? [] : recipients.filter((r) => r.kind === 'internal');
    add('CONSPIRACY_LEXICON', internalPeers.length ? 'high' : 'medium', 'Конспиративная лексика (уход от контроля)',
      `Термины: ${cats.conspiracy.hits.join(', ')}${internalPeers.length ? '; внутренние адресаты: ' + internalPeers.map((r) => r.user || r.addr).join(', ') : ''}`);
  }
  if (cats.competitor_work) add('SIDE_BUSINESS_LEXICON', 'high', 'Признаки работы на конкурента / стороннего бизнеса', `Термины: ${cats.competitor_work.hits.join(', ')}`);
  if (cats.disloyalty) add('DISLOYALTY', 'low', 'Негатив в адрес компании (нелояльность)', `Термины: ${cats.disloyalty.hits.join(', ')}`);

  // Нерабочее время усиливает «выводящие» инциденты
  if (afterHours && outbound) {
    for (const inc of incidents) {
      if (['FINGERPRINT', 'DB_LEAK', 'SECRET_TO_PERSONAL', 'USB_COPY', 'CLOUD_UPLOAD', 'MASS_PII', 'COMPETITOR_CONTACT'].includes(inc.rule)) {
        inc.severity = bumpSeverity(inc.severity);
        inc.details += ' • в нерабочее время';
      }
    }
  }

  return { analysis, fingerprints: fps, dbMatches: dbm, recipients, sender, inbound, urlClass, outbound, sensitive, afterHours, incidents };
}

function fmtBytes(b) {
  const n = Number(b) || 0;
  if (!n) return '';
  if (n < 1024) return n + ' Б';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' КБ';
  if (n < 1073741824) return (n / 1048576).toFixed(1) + ' МБ';
  return (n / 1073741824).toFixed(2) + ' ГБ';
}

module.exports = { analyzeEvent, classifyRecipient, classifyUrl, eventText, isAfterHours, fmtBytes };
