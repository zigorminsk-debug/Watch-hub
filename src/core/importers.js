'use strict';
/**
 * Импорт данных: JSON / NDJSON / CSV / EML (+ вложения docx/xlsx/txt внутри EML).
 * Формат описан в docs/DATA_FORMAT.md.
 */
const { extractText, decodeBuffer } = require('./extract');
const { needsOcr } = require('./ocr');
const { fnv1a, cleanEmail } = require('./util');
const { parseWebLog, detectWebLog } = require('./weblogs');
const { parseOneC, tableToRecords } = require('./onec');

const LIST_FIELDS = new Set(['to', 'cc', 'emails', 'personalEmails', 'phones', 'domains', 'bankAccounts', 'relatives', 'keywords', 'ips', 'hosts']);

// Синонимы колонок в выгрузках сторонних систем (прокси, NGFW, DLP, почтовые трекинг-логи)
const HEADER_ALIASES = {
  timestamp: 'ts', datetime: 'ts', date: 'ts', time: 'ts', 'дата': 'ts', 'время': 'ts', 'дата и время': 'ts',
  username: 'user', 'user name': 'user', login: 'user', account: 'user', 'пользователь': 'user', 'логин': 'user',
  sender: 'from', 'sender-address': 'from', 'отправитель': 'from',
  recipients: 'to', recipient: 'to', 'recipient-address': 'to', 'получатели': 'to', 'получатель': 'to',
  'message-subject': 'subject', 'тема': 'subject',
  uri: 'url', 'request url': 'url', 'адрес': 'url',
  'client ip': 'ip', 'source ip': 'ip', 'src ip': 'ip', 'c-ip': 'ip', 'ip-адрес': 'ip',
  'total-bytes': 'bytes', size: 'bytes', 'размер': 'bytes',
  computer: 'host', hostname: 'host', 'компьютер': 'host',
};
const CHANNELS = new Set(['email', 'messenger', 'web', 'cloud', 'usb', 'print', 'file', 'logon', 'phone']);

// ---------- CSV ----------
/** CSV → массив строк (массивов ячеек) без интерпретации заголовка. Разделитель — ; / TAB / , по первой строке. */
function parseCsvRows(text) {
  const firstLine = text.split(/\r?\n/, 1)[0];
  const delim = [';', '\t', ','].map((d) => [d, firstLine.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
  const rows = [];
  let row = [];
  let cell = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch;
    } else if (ch === '"' && cell === '') q = true; // RFC 4180: кавычка особая только в начале ячейки
    else if (ch === delim) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c !== '')) rows.push(row);
  return rows;
}

function parseCsv(text) {
  const rows = parseCsvRows(text);
  if (!rows.length) return [];
  let headers = rows[0].map((h) => h.trim().replace(/^\uFEFF/, ''));
  const hs = new Set(headers);
  const isReference = (hs.has('login') && (hs.has('department') || hs.has('name'))) || (hs.has('manager') && hs.has('supplier')) ||
    (hs.has('name') && (hs.has('director') || hs.has('unp') || hs.has('domains')));
  if (!isReference) { // синонимы применяются только к событиям
    const used = new Set(headers);
    headers = headers.map((h) => { const a = HEADER_ALIASES[h.toLowerCase()]; return a && !used.has(a) ? (used.add(a), a) : h; });
  }
  return rows.slice(1).map((r) => {
    const o = {};
    headers.forEach((h, i) => {
      let v = (r[i] || '').trim();
      if (LIST_FIELDS.has(h)) v = v ? v.split(/[|,;]\s*/).map((s) => s.trim()).filter(Boolean) : [];
      o[h] = v;
    });
    return o;
  });
}

function detectCsvKind(rows) {
  const h = new Set(Object.keys(rows[0] || {}));
  if (h.has('login') && (h.has('department') || h.has('name'))) return 'employees';
  if (h.has('manager') && h.has('supplier')) return 'deals';
  if (h.has('name') && (h.has('director') || h.has('unp') || h.has('domains'))) return 'counterparties';
  return 'events';
}

// ---------- EML ----------
function decodeWords(s) {
  return String(s || '').replace(/=\?([^?]+)\?([bqBQ])\?([^?]*)\?=/g, (_, cs, enc, data) => {
    try {
      const buf = enc.toUpperCase() === 'B' ? Buffer.from(data, 'base64')
        : Buffer.from(data.replace(/_/g, ' ').replace(/=([0-9A-F]{2})/gi, (m, h) => String.fromCharCode(parseInt(h, 16))), 'latin1');
      return new TextDecoder(cs.toLowerCase()).decode(buf);
    } catch (_) { return data; }
  }).replace(/\?=\s+=\?/g, '');
}

function parseHeaders(block) {
  const h = {};
  const lines = block.replace(/\r\n/g, '\n').replace(/\n[ \t]+/g, ' ').split('\n');
  for (const l of lines) {
    const i = l.indexOf(':');
    if (i > 0) h[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim();
  }
  return h;
}

function param(header, name) {
  const m = String(header || '').match(new RegExp(name + '\\*?=\\s*"?([^";]+)"?', 'i'));
  if (!m) return '';
  let v = m[1];
  if (/^utf-8''/i.test(v)) v = decodeURIComponent(v.replace(/^utf-8''/i, ''));
  return decodeWords(v);
}

function decodeBody(body, cte, charset) {
  let buf;
  const enc = String(cte || '').toLowerCase();
  if (enc === 'base64') buf = Buffer.from(body.replace(/\s/g, ''), 'base64');
  else if (enc === 'quoted-printable') {
    buf = Buffer.from(body.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/gi, (m, h) => String.fromCharCode(parseInt(h, 16))), 'latin1');
  } else buf = Buffer.from(body, 'latin1');
  return { buf, text: () => { try { return new TextDecoder((charset || 'utf-8').toLowerCase()).decode(buf); } catch (_) { return decodeBuffer(buf); } } };
}

function parseMime(raw, out) {
  const idx = raw.search(/\r?\n\r?\n/);
  const head = idx >= 0 ? raw.slice(0, idx) : raw;
  const body = idx >= 0 ? raw.slice(idx).replace(/^\r?\n\r?\n/, '') : '';
  const h = parseHeaders(head);
  const ct = h['content-type'] || 'text/plain';
  const boundary = param(ct, 'boundary');
  if (/^multipart\//i.test(ct) && boundary) {
    const parts = body.split('--' + boundary);
    for (const p of parts.slice(1)) {
      if (p.startsWith('--')) break;
      parseMime(p.replace(/^\r?\n/, ''), out);
    }
    return h;
  }
  const disp = h['content-disposition'] || '';
  const filename = param(disp, 'filename') || param(ct, 'name');
  const dec = decodeBody(body, h['content-transfer-encoding'], param(ct, 'charset'));
  // Вложенное письмо (журнальный отчёт Exchange, пересылка «как вложение»): сохраняем исходный текст для разбора
  if (/^message\/rfc822/i.test(ct)) {
    out.embedded.push(dec.buf.toString('latin1'));
    if (!filename) return h;
  }
  if (filename || /attachment/i.test(disp)) {
    const ex = extractText(filename || 'file.bin', dec.buf);
    const att = { name: filename || 'attachment', size: dec.buf.length, text: ex.text ? ex.text.slice(0, 200000) : undefined, encrypted: ex.encrypted || undefined };
    // Изображения и PDF-сканы: буфер для OCR (ocr.processPendingOcr распознаёт и удаляет _raw)
    if (needsOcr(att.name, dec.buf, ex)) Object.defineProperty(att, '_raw', { value: dec.buf, enumerable: false, configurable: true, writable: true });
    out.attachments.push(att);
  } else if (/^text\/plain/i.test(ct)) out.text.push(dec.text());
  else if (/^text\/html/i.test(ct) && !out.text.length) out.html.push(dec.text().replace(/<[^>]+>/g, ' '));
  return h;
}

const EMAIL_RE = /[\w.!#$%&'*+/=?^`{|}~-]+@[\w-]+(?:\.[\w-]+)+/g;

/**
 * Журнальный отчёт Exchange / Exchange Online (envelope journaling, заголовок X-MS-Journal-Report):
 * внешнее письмо от MicrosoftExchange…@ с конвертом (Sender/To/Cc/Bcc/Expanded/Forwarded) и оригиналом во вложении message/rfc822.
 * Разбираем оригинал, а получателей дополняем из конверта — только там видны скрытые копии (Bcc) и участники рассылок.
 */
function unwrapJournalReport(out, raw) {
  const inner = parseEml(out.embedded[0]);
  const envelope = out.text.join('\n');
  const rcpt = [];
  let sender = '';
  for (const line of envelope.replace(/\r/g, '').split('\n')) {
    const m = line.match(/^\s*(Sender|From|To|Cc|Bcc|Recipient|Expanded|Forwarded)\s*:(.*)$/i);
    if (!m) continue;
    const found = (m[2].match(EMAIL_RE) || []).map(cleanEmail);
    if (/^(sender|from)$/i.test(m[1])) sender = sender || found[0] || '';
    else rcpt.push(...found);
    // «To: dl@…, Expanded: member@…» — адреса после Expanded/Forwarded уже попали в found
  }
  inner.from = inner.from || sender;
  inner.to = [...new Set([...inner.to, ...rcpt])].filter((x) => x !== inner.from);
  inner.bytes = String(raw).length;
  inner.source = 'eml-journal';
  return inner;
}

function parseEml(raw) {
  const out = { text: [], html: [], attachments: [], embedded: [] };
  const h = parseMime(String(raw), out);
  if (h['x-ms-journal-report'] !== undefined && out.embedded.length) return unwrapJournalReport(out, raw);
  const addrs = (s) => decodeWords(s || '').split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map(cleanEmail).filter((x) => x.includes('@'));
  const d = new Date(h.date);
  const msgId = String(h['message-id'] || '').replace(/[<>\s]/g, '');
  return {
    id: msgId ? 'M' + fnv1a(msgId).toString(36) : undefined,
    messageId: msgId || undefined,
    channel: 'email',
    ts: isNaN(d) ? new Date().toISOString() : d.toISOString(),
    from: cleanEmail(decodeWords(h.from)),
    to: [...addrs(h.to), ...addrs(h.cc), ...addrs(h.bcc)],
    subject: decodeWords(h.subject),
    text: (out.text.join('\n') || out.html.join('\n')).slice(0, 200000),
    attachments: out.attachments,
    bytes: String(raw).length,
    source: 'eml',
  };
}

// ---------- Нормализация события ----------
function normalizeEvent(e) {
  const ev = { ...e };
  ev.channel = String(ev.channel || 'email').toLowerCase();
  if (!CHANNELS.has(ev.channel)) ev.channel = 'web';
  if (typeof ev.to === 'string') ev.to = ev.to.split(/[|,;]\s*/).filter(Boolean);
  ev.to = [...(ev.to || []), ...(Array.isArray(ev.cc) ? ev.cc : [])];
  delete ev.cc;
  let tsRaw = ev.ts || ev.timestamp || ev.date;
  if (typeof tsRaw === 'string') {
    const ru = tsRaw.trim().match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/); // 20.11.2026 10:00
    if (ru) tsRaw = `${ru[3]}-${ru[2].padStart(2, '0')}-${ru[1].padStart(2, '0')}T${(ru[4] || '0').padStart(2, '0')}:${ru[5] || '00'}:${ru[6] || '00'}`;
    else tsRaw = tsRaw.trim().replace(/^(\d{4}-\d{2}-\d{2}) (\d)/, '$1T$2');
    ev.ts = tsRaw;
  }
  const d = new Date(tsRaw);
  ev.ts = isNaN(d) ? new Date().toISOString() : (typeof ev.ts === 'string' && !/Z|[+-]\d\d:?\d\d$/.test(ev.ts) ? ev.ts : d.toISOString());
  delete ev.timestamp; delete ev.date;
  for (const k of ['bytes', 'files', 'pages', 'hits']) if (ev[k] !== undefined && ev[k] !== '') ev[k] = Number(ev[k]) || 0;
  if (typeof ev.attachments === 'string') ev.attachments = ev.attachments.split('|').filter(Boolean).map((n) => ({ name: n.trim() }));
  ev.attachments = ev.attachments || [];
  if (!ev.id) ev.id = 'E' + fnv1a([ev.ts, ev.user, ev.from, ev.channel, (ev.to || []).join(','), ev.subject, ev.url, ev.path].join('|')).toString(36);
  return ev;
}

const KIND_RU = { employees: 'сотрудники', counterparties: 'контрагенты', deals: 'закупки', commerceml: 'CommerceML' };
function addOneC(out, name, r) {
  out.employees.push(...r.employees.map((e) => ({ ...e, _source: '1c' })));
  out.counterparties.push(...r.counterparties.map((c) => ({ ...c, _source: '1c' })));
  out.deals.push(...r.deals);
  out.stats.push(`${name}: 1С (${KIND_RU[r.kind] || r.kind}${r.headerRow ? ', заголовок в строке ' + r.headerRow : ''}) — сотрудников ${r.employees.length}, контрагентов ${r.counterparties.length}, сделок ${r.deals.length}`);
}

/**
 * Импорт набора файлов.
 * @param {Array<{name:string, base64?:string, text?:string}>} files
 * @returns {{events:[], employees:[], counterparties:[], deals:[], errors:[]}}
 */
function importFiles(files, policy) {
  const out = { events: [], employees: [], counterparties: [], deals: [], errors: [], stats: [] };
  for (const f of files) {
    try {
      const buf = f.base64 !== undefined ? Buffer.from(f.base64, 'base64') : Buffer.from(f.text || '', 'utf8');
      const ext = String(f.name).toLowerCase().split('.').pop();
      if (ext === 'eml') {
        const ev = parseEml(buf.toString('latin1'));
        if (!ev.id) delete ev.id;
        out.events.push(normalizeEvent(ev));
      } else if (['log', 'txt', 'w3c'].includes(ext) || (ext !== 'json' && ext !== 'csv' && detectWebLog(decodeBuffer(buf.slice(0, 65536))))) {
        const r = parseWebLog(decodeBuffer(buf), policy || {});
        out.events.push(...r.events.map(normalizeEvent));
        out.stats.push(`${f.name}: журнал прокси (${r.format}), строк ${r.lines} → событий ${r.events.length}`);
      } else if (ext === 'json') {
        const data = JSON.parse(decodeBuffer(buf));
        if (Array.isArray(data)) out.events.push(...data.map(normalizeEvent));
        else {
          for (const k of ['employees', 'counterparties', 'deals']) if (Array.isArray(data[k])) out[k].push(...data[k]);
          if (Array.isArray(data.events)) out.events.push(...data.events.map(normalizeEvent));
        }
      } else if (ext === 'ndjson' || ext === 'jsonl') {
        for (const line of decodeBuffer(buf).split(/\r?\n/)) if (line.trim()) out.events.push(normalizeEvent(JSON.parse(line)));
      } else if (ext === 'csv' || ext === 'tsv') {
        const text = decodeBuffer(buf);
        const rows = parseCsv(text);
        const kind = detectCsvKind(rows);
        // Таблица 1С с русскими заголовками (сотрудники / контрагенты / поступления)?
        const oneC = kind === 'events' ? tableToRecords(parseCsvRows(text), f.name.replace(/\.[^.]+$/, '')) : null;
        if (oneC) addOneC(out, f.name, oneC);
        else if (kind === 'events') out.events.push(...rows.map(normalizeEvent));
        else out[kind].push(...rows);
      } else if (ext === 'xlsx' || ext === 'xml') {
        const r = parseOneC(f.name, buf);
        if (!r) throw new Error('не удалось распознать таблицу: нужны колонки вида «Сотрудник/Подразделение/Должность», «Наименование/ИНН (УНП)» или «Контрагент/Номенклатура/Цена/Сумма»');
        addOneC(out, f.name, r);
      } else {
        out.errors.push(`${f.name}: неподдерживаемый формат (нужен .json, .ndjson, .csv, .xlsx, .xml, .eml, .log)`);
      }
    } catch (e) {
      out.errors.push(`${f.name}: ${e.message}`);
    }
  }
  return out;
}

module.exports = { importFiles, parseCsv, parseCsvRows, parseEml, normalizeEvent, detectCsvKind };
