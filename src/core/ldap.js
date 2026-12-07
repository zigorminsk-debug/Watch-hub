'use strict';
/**
 * Минимальный LDAP v3 клиент без зависимостей (только чтение): простая аутентификация (bind),
 * поиск (search) с постраничной выдачей (Paged Results, RFC 2696 — обязательна для AD: лимит 1000 записей),
 * LDAPS (ldaps://, 636) и StartTLS (ldap:// + startTls). Фильтры RFC 4515, включая extensible match
 * (`userAccountControl:1.2.840.113556.1.4.803:=2`).
 *
 * Используется для синхронизации справочника сотрудников с Active Directory / OpenLDAP / FreeIPA / Samba AD
 * (см. directory.js). Значения атрибутов возвращаются как Buffer — преобразование в directory.js.
 */
const net = require('net');
const tls = require('tls');

// =====================================================================
// BER
// =====================================================================
function encLen(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  while (n > 0) { bytes.unshift(n & 0xff); n = Math.floor(n / 256); }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function tlv(tag, value) {
  const v = Buffer.isBuffer(value) ? value : Buffer.concat(value);
  return Buffer.concat([Buffer.from([tag]), encLen(v.length), v]);
}
function encInt(tag, n) {
  const bytes = [];
  let x = n;
  do { bytes.unshift(x & 0xff); x = Math.floor(x / 256); } while (x > 0);
  if (bytes[0] & 0x80) bytes.unshift(0);
  return tlv(tag, Buffer.from(bytes));
}
const str = (s, tag = 0x04) => tlv(tag, Buffer.isBuffer(s) ? s : Buffer.from(String(s), 'utf8'));
const seq = (parts, tag = 0x30) => tlv(tag, parts);
const bool = (b, tag = 0x01) => tlv(tag, Buffer.from([b ? 0xff : 0]));

/** Разбор одного TLV из buf с позиции pos. Возвращает {tag, start, end, len, next} или null, если данных не хватает. */
function readTlv(buf, pos = 0) {
  if (pos + 2 > buf.length) return null;
  const tag = buf[pos];
  let len = buf[pos + 1];
  let p = pos + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n > 4 || p + n > buf.length) return n > 4 ? (() => { throw new Error('BER: слишком длинная длина'); })() : null;
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[p + i];
    p += n;
  }
  if (p + len > buf.length) return null;
  return { tag, start: p, end: p + len, len, next: p + len, value: buf.slice(p, p + len) };
}
function children(buf) {
  const out = [];
  let p = 0;
  while (p < buf.length) {
    const t = readTlv(buf, p);
    if (!t) throw new Error('BER: обрезанные данные');
    out.push(t);
    p = t.next;
  }
  return out;
}
const decInt = (b) => { let n = (b[0] & 0x80) ? -1 : 0; for (const x of b) n = n * 256 + x; return n; };

// =====================================================================
// Фильтры RFC 4515
// =====================================================================
function unescapeValue(s) {
  const bytes = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && /^[0-9a-fA-F]{2}$/.test(s.substr(i + 1, 2))) { bytes.push(parseInt(s.substr(i + 1, 2), 16)); i += 2; }
    else for (const b of Buffer.from(s[i], 'utf8')) bytes.push(b);
  }
  return Buffer.from(bytes);
}

/** Экранирование значения для подстановки в фильтр. */
function escapeFilterValue(v) {
  return String(v).replace(/[\\*()\0]/g, (c) => '\\' + c.charCodeAt(0).toString(16).padStart(2, '0'));
}

function parseFilter(input) {
  let s = String(input || '').trim();
  if (!s.startsWith('(')) s = '(' + s + ')';
  let i = 0;
  const parse = () => {
    if (s[i] !== '(') throw new Error(`Фильтр LDAP: ожидалась «(» в позиции ${i}`);
    i++;
    let node;
    const c = s[i];
    if (c === '&' || c === '|') {
      i++;
      const list = [];
      while (s[i] === '(') list.push(parse());
      node = { type: c === '&' ? 'and' : 'or', list };
    } else if (c === '!') {
      i++;
      node = { type: 'not', filter: parse() };
    } else {
      let depth = 0;
      const st = i;
      while (i < s.length && !(s[i] === ')' && depth === 0)) { if (s[i] === '(') depth++; if (s[i] === ')') depth--; i++; }
      node = parseItem(s.slice(st, i));
    }
    if (s[i] !== ')') throw new Error(`Фильтр LDAP: ожидалась «)» в позиции ${i}`);
    i++;
    return node;
  };
  const node = parse();
  if (i !== s.length) throw new Error('Фильтр LDAP: лишние символы после выражения');
  return node;
}

function parseItem(item) {
  const m = item.match(/^([^=~<>:]*)(:dn)?(?::([^:=]+))?(:=|~=|>=|<=|=)(.*)$/s);
  if (!m) throw new Error('Фильтр LDAP: не разобрано «' + item + '»');
  const [, attr, dn, rule, op, value] = m;
  if (op === ':=') return { type: 'ext', attr, rule, dnAttributes: !!dn, value: unescapeValue(value) };
  if (op === '~=') return { type: 'approx', attr, value: unescapeValue(value) };
  if (op === '>=') return { type: 'ge', attr, value: unescapeValue(value) };
  if (op === '<=') return { type: 'le', attr, value: unescapeValue(value) };
  if (value === '*') return { type: 'present', attr };
  if (value.includes('*')) {
    const parts = value.split('*');
    return { type: 'substr', attr, initial: parts[0] ? unescapeValue(parts[0]) : null, any: parts.slice(1, -1).filter(Boolean).map(unescapeValue), final: parts[parts.length - 1] ? unescapeValue(parts[parts.length - 1]) : null };
  }
  return { type: 'eq', attr, value: unescapeValue(value) };
}

function encodeFilter(f) {
  if (typeof f === 'string') f = parseFilter(f);
  switch (f.type) {
    case 'and': return seq(f.list.map(encodeFilter), 0xa0);
    case 'or': return seq(f.list.map(encodeFilter), 0xa1);
    case 'not': return seq([encodeFilter(f.filter)], 0xa2);
    case 'eq': return seq([str(f.attr), str(f.value)], 0xa3);
    case 'substr': {
      const parts = [];
      if (f.initial) parts.push(str(f.initial, 0x80));
      for (const a of f.any) parts.push(str(a, 0x81));
      if (f.final) parts.push(str(f.final, 0x82));
      return seq([str(f.attr), seq(parts)], 0xa4);
    }
    case 'ge': return seq([str(f.attr), str(f.value)], 0xa5);
    case 'le': return seq([str(f.attr), str(f.value)], 0xa6);
    case 'present': return str(f.attr, 0x87);
    case 'approx': return seq([str(f.attr), str(f.value)], 0xa8);
    case 'ext': {
      const parts = [];
      if (f.rule) parts.push(str(f.rule, 0x81));
      if (f.attr) parts.push(str(f.attr, 0x82));
      parts.push(str(f.value, 0x83));
      if (f.dnAttributes) parts.push(bool(true, 0x84));
      return seq(parts, 0xa9);
    }
    default: throw new Error('Фильтр LDAP: неизвестный тип ' + f.type);
  }
}

// =====================================================================
// Сообщения
// =====================================================================
const PAGED_OID = '1.2.840.113556.1.4.319';
const STARTTLS_OID = '1.3.6.1.4.1.1466.20037';
const RESULT_TEXT = { 0: 'success', 4: 'sizeLimitExceeded', 10: 'referral', 32: 'noSuchObject', 34: 'invalidDNSyntax', 49: 'invalidCredentials', 50: 'insufficientAccessRights', 52: 'unavailable', 53: 'unwillingToPerform' };

function message(id, op, controls) {
  const parts = [encInt(0x02, id), op];
  if (controls && controls.length) parts.push(seq(controls, 0xa0));
  return seq(parts);
}
function pagedControl(size, cookie) {
  return seq([str(PAGED_OID), bool(false), str(seq([encInt(0x02, size), str(cookie || Buffer.alloc(0))]))]);
}

/** Разбор LDAPMessage → { id, tag, op (TLV), controls: [{oid, value}] } */
function parseMessage(body) {
  const parts = children(body);
  const id = decInt(parts[0].value);
  const op = parts[1];
  const controls = [];
  if (parts[2] && parts[2].tag === 0xa0) {
    for (const c of children(parts[2].value)) {
      const cc = children(c.value);
      const oid = cc[0].value.toString();
      const val = cc.find((x, i) => i > 0 && x.tag === 0x04);
      controls.push({ oid, value: val ? val.value : null });
    }
  }
  return { id, tag: op.tag, op, controls };
}
function parseResult(op) {
  const p = children(op.value);
  return { code: decInt(p[0].value), matchedDN: p[1].value.toString(), message: p[2].value.toString() };
}
function parseEntry(op) {
  const p = children(op.value);
  const dn = p[0].value.toString('utf8');
  const attrs = {};
  for (const a of children(p[1].value)) {
    const [type, vals] = children(a.value);
    attrs[type.value.toString('utf8')] = children(vals.value).map((v) => Buffer.from(v.value));
  }
  return { dn, attrs };
}

// =====================================================================
// Клиент
// =====================================================================
class LdapClient {
  /**
   * @param {{url:string, startTls?:boolean, rejectUnauthorized?:boolean, timeoutMs?:number}} opts
   * url: ldap://host[:389] | ldaps://host[:636]
   */
  constructor(opts) {
    const u = new URL(opts.url);
    if (!/^ldaps?:$/.test(u.protocol)) throw new Error('Адрес должен начинаться с ldap:// или ldaps://');
    this.host = u.hostname;
    this.secure = u.protocol === 'ldaps:';
    this.port = Number(u.port) || (this.secure ? 636 : 389);
    this.startTls = !!opts.startTls && !this.secure;
    this.rejectUnauthorized = opts.rejectUnauthorized !== false;
    this.timeoutMs = opts.timeoutMs || 20000;
    this.nextId = 1;
    this.buf = Buffer.alloc(0);
    this.pending = new Map(); // id → { onMessage }
  }

  _attach(sock) {
    this.sock = sock;
    sock.on('data', (d) => this._onData(d));
    sock.on('error', (e) => this._failAll(e));
    sock.on('close', () => this._failAll(new Error('LDAP: соединение закрыто сервером')));
    sock.setTimeout(this.timeoutMs, () => { this._failAll(new Error('LDAP: таймаут')); sock.destroy(); });
  }

  _failAll(err) {
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }

  _onData(d) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    for (;;) {
      let t;
      try { t = readTlv(this.buf, 0); } catch (e) { this._failAll(e); return; }
      if (!t) return;
      const body = this.buf.slice(t.start, t.end);
      this.buf = this.buf.slice(t.next);
      let msg;
      try { msg = parseMessage(body); } catch (e) { this._failAll(e); return; }
      const p = this.pending.get(msg.id);
      if (p) p.onMessage(msg);
    }
  }

  _request(op, controls, onMessage) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, {
        reject,
        onMessage: (msg) => {
          try {
            const done = onMessage(msg);
            if (done !== undefined) { this.pending.delete(id); resolve(done); }
          } catch (e) { this.pending.delete(id); reject(e); }
        },
      });
      this.sock.write(message(id, op, controls));
    });
  }

  connect() {
    return new Promise((resolve, reject) => {
      const onErr = (e) => reject(new Error(`LDAP: не удалось подключиться к ${this.host}:${this.port} — ${e.message}`));
      const sock = this.secure
        ? tls.connect({ host: this.host, port: this.port, servername: net.isIP(this.host) ? undefined : this.host, rejectUnauthorized: this.rejectUnauthorized }, () => { sock.removeListener('error', onErr); this._attach(sock); resolve(); })
        : net.connect({ host: this.host, port: this.port }, () => { sock.removeListener('error', onErr); this._attach(sock); resolve(); });
      sock.once('error', onErr);
    }).then(() => (this.startTls ? this._startTls() : undefined));
  }

  async _startTls() {
    const r = await this._request(seq([str(STARTTLS_OID, 0x80)], 0x77), null, (msg) => {
      if (msg.tag !== 0x78) throw new Error('LDAP: неожиданный ответ на StartTLS');
      return parseResult(msg.op);
    });
    if (r.code !== 0) throw new Error(`LDAP StartTLS отклонён: ${r.code} ${r.message}`);
    const plain = this.sock;
    plain.removeAllListeners('data');
    plain.removeAllListeners('close');
    plain.setTimeout(0);
    await new Promise((resolve, reject) => {
      const s = tls.connect({ socket: plain, servername: net.isIP(this.host) ? undefined : this.host, rejectUnauthorized: this.rejectUnauthorized }, () => { this._attach(s); resolve(); });
      s.once('error', (e) => reject(new Error('LDAP StartTLS: ' + e.message)));
    });
  }

  /** Простая аутентификация. Для AD можно указывать UPN (svc@company.local) или DOMAIN\\user. */
  async bind(dn, password) {
    if (!password) throw new Error('LDAP: пустой пароль запрещён (анонимный bind принимается как успешный — небезопасно)');
    const r = await this._request(seq([encInt(0x02, 3), str(dn), str(password, 0x80)], 0x60), null, (msg) => {
      if (msg.tag !== 0x61) throw new Error('LDAP: неожиданный ответ на bind');
      return parseResult(msg.op);
    });
    if (r.code !== 0) throw new Error(`LDAP: вход отклонён (${r.code} ${RESULT_TEXT[r.code] || ''}) ${r.message}`.trim());
    return r;
  }

  /**
   * Поиск с постраничной выдачей. Возвращает { entries: [{dn, attrs:{name:[Buffer]}}], truncated }.
   * @param {{base:string, filter?:string, attributes?:string[], scope?:'base'|'one'|'sub', pageSize?:number, maxEntries?:number}} o
   */
  async search(o) {
    const scope = { base: 0, one: 1, sub: 2 }[o.scope || 'sub'];
    const filterBer = encodeFilter(o.filter || '(objectClass=*)');
    const attrs = seq((o.attributes || []).map((a) => str(a)));
    const pageSize = o.pageSize || 500;
    const max = o.maxEntries || 100000;
    const entries = [];
    let cookie = Buffer.alloc(0);
    let truncated = false;
    for (let page = 0; page < 10000; page++) {
      const op = seq([str(o.base || ''), encInt(0x0a, scope), encInt(0x0a, 0), encInt(0x02, 0), encInt(0x02, 0), bool(false), filterBer, attrs], 0x63);
      const res = await this._request(op, [pagedControl(pageSize, cookie)], (msg) => {
        if (msg.tag === 0x64) { if (entries.length < max) entries.push(parseEntry(msg.op)); else truncated = true; return undefined; }
        if (msg.tag === 0x73) return undefined; // ссылка на другой сервер (referral) — пропускаем
        if (msg.tag === 0x65) return { result: parseResult(msg.op), controls: msg.controls };
        throw new Error('LDAP: неожиданный ответ на search (тег 0x' + msg.tag.toString(16) + ')');
      });
      if (res.result.code === 4) { truncated = true; break; }
      if (res.result.code !== 0) throw new Error(`LDAP: поиск завершился ошибкой ${res.result.code} ${RESULT_TEXT[res.result.code] || ''} ${res.result.message}`.trim());
      const pc = res.controls.find((c) => c.oid === PAGED_OID);
      if (!pc || !pc.value) break;
      const pv = children(readTlv(pc.value, 0).value);
      cookie = pv[1] ? pv[1].value : Buffer.alloc(0);
      if (!cookie.length || truncated) break;
    }
    return { entries, truncated };
  }

  async unbind() {
    if (!this.sock) return;
    try { this.sock.write(message(this.nextId++, Buffer.from([0x42, 0x00]))); } catch (_) { /* уже закрыт */ }
    this.sock.end();
    this.sock.destroy();
    this.sock = null;
  }
}

module.exports = {
  LdapClient, parseFilter, encodeFilter, escapeFilterValue,
  // для тестового LDAP-сервера
  ber: { tlv, encInt, str, seq, bool, readTlv, children, decInt, parseResult, PAGED_OID },
};
