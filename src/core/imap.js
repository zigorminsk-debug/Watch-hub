'use strict';
/**
 * Минимальный IMAP4rev1-клиент (RFC 3501) без зависимостей: TLS (993), STARTTLS (143), без шифрования.
 * Назначение — забирать письма из журналирующего ящика (journaling mailbox) Exchange/Zimbra/Dovecot
 * и т.п. инкрементально по UID. Только чтение: BODY.PEEK[] не меняет флаги писем.
 */
const net = require('net');
const tls = require('tls');

function quote(s) {
  return '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

class ImapClient {
  constructor(opts) {
    this.opts = { port: 993, security: 'tls', mailbox: 'INBOX', rejectUnauthorized: true, timeoutMs: 30000, ...opts };
    this.tagN = 0;
    this.buf = Buffer.alloc(0);
    this.cur = null;       // текущий собираемый ответ {line, literals}
    this.literalLeft = 0;
    this.pending = null;   // {tag, responses, resolve, reject}
    this.greeting = null;
  }

  _attach(sock) {
    this.sock = sock;
    sock.setTimeout(this.opts.timeoutMs);
    sock.on('data', (d) => this._onData(d));
    sock.on('timeout', () => this._fail(new Error('IMAP: таймаут соединения')));
    sock.on('error', (e) => this._fail(e));
    sock.on('close', () => this._fail(new Error('IMAP: соединение закрыто сервером')));
  }

  _fail(err) {
    if (this.greeting && this.greeting.reject) { const g = this.greeting; this.greeting = null; g.reject(err); }
    if (this.pending) { const p = this.pending; this.pending = null; p.reject(err); }
  }

  _onData(d) {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      if (this.literalLeft > 0) {
        if (this.buf.length < this.literalLeft) return;
        this.cur.literals.push(this.buf.slice(0, this.literalLeft));
        this.buf = this.buf.slice(this.literalLeft);
        this.literalLeft = 0;
        continue;
      }
      const idx = this.buf.indexOf('\r\n');
      if (idx < 0) return;
      const line = this.buf.slice(0, idx).toString('utf8');
      this.buf = this.buf.slice(idx + 2);
      if (!this.cur) this.cur = { line: '', literals: [] };
      this.cur.line += line;
      const lit = line.match(/\{(\d+)\}$/);
      if (lit) { this.literalLeft = +lit[1]; if (this.literalLeft === 0) continue; continue; }
      const resp = this.cur;
      this.cur = null;
      this._dispatch(resp);
    }
  }

  _dispatch(resp) {
    if (this.greeting && this.greeting.resolve) {
      const g = this.greeting; this.greeting = null;
      if (/^\* (OK|PREAUTH)/i.test(resp.line)) g.resolve(resp.line); else g.reject(new Error('IMAP: ' + resp.line));
      return;
    }
    const p = this.pending;
    if (!p) return;
    if (resp.line.startsWith(p.tag + ' ')) {
      this.pending = null;
      const m = resp.line.slice(p.tag.length + 1).match(/^(OK|NO|BAD)\s*(.*)$/i);
      const status = m ? m[1].toUpperCase() : 'BAD';
      if (status === 'OK') p.resolve({ responses: p.responses, text: m[2] });
      else p.reject(new Error(`IMAP ${status}: ${m ? m[2] : resp.line}`));
    } else {
      p.responses.push(resp);
    }
  }

  connect() {
    const { host, port, security, rejectUnauthorized } = this.opts;
    return new Promise((resolve, reject) => {
      this.greeting = { resolve, reject };
      const sock = security === 'tls'
        ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, rejectUnauthorized })
        : net.connect({ host, port });
      this._attach(sock);
    }).then(async (greet) => {
      if (security === 'starttls') {
        await this.cmd('STARTTLS');
        await new Promise((resolve, reject) => {
          const old = this.sock;
          old.removeAllListeners('data'); old.removeAllListeners('close'); old.removeAllListeners('error'); old.removeAllListeners('timeout');
          const t = tls.connect({ socket: old, servername: net.isIP(host) ? undefined : host, rejectUnauthorized }, resolve);
          t.once('error', reject);
          this.buf = Buffer.alloc(0);
          this._attach(t);
        });
      }
      return greet;
    });
  }

  cmd(command) {
    if (this.pending) return Promise.reject(new Error('IMAP: команда уже выполняется'));
    const tag = 'W' + (++this.tagN);
    return new Promise((resolve, reject) => {
      this.pending = { tag, responses: [], resolve, reject };
      this.sock.write(tag + ' ' + command + '\r\n');
    });
  }

  async login() {
    await this.cmd(`LOGIN ${quote(this.opts.user)} ${quote(this.opts.password)}`);
  }

  async select(mailbox) {
    const r = await this.cmd(`EXAMINE ${quote(mailbox || this.opts.mailbox)}`); // только чтение
    const info = { exists: 0, uidValidity: null, uidNext: null };
    for (const x of r.responses) {
      let m;
      if ((m = x.line.match(/^\* (\d+) EXISTS/i))) info.exists = +m[1];
      if ((m = x.line.match(/UIDVALIDITY (\d+)/i))) info.uidValidity = +m[1];
      if ((m = x.line.match(/UIDNEXT (\d+)/i))) info.uidNext = +m[1];
    }
    return info;
  }

  async searchUidsAfter(lastUid) {
    const r = await this.cmd(`UID SEARCH UID ${(lastUid || 0) + 1}:*`);
    const uids = [];
    for (const x of r.responses) {
      const m = x.line.match(/^\* SEARCH\s*(.*)$/i);
      if (m && m[1]) uids.push(...m[1].trim().split(/\s+/).map(Number));
    }
    return uids.filter((u) => u > (lastUid || 0)).sort((a, b) => a - b);
  }

  async fetchRaw(uids) {
    if (!uids.length) return [];
    const r = await this.cmd(`UID FETCH ${uids.join(',')} (UID BODY.PEEK[])`);
    const out = [];
    for (const x of r.responses) {
      const m = x.line.match(/^\* \d+ FETCH .*UID (\d+)/i);
      if (m && x.literals.length) out.push({ uid: +m[1], raw: x.literals[0] });
    }
    return out;
  }

  async logout() {
    try { await this.cmd('LOGOUT'); } catch (_) { /* сервер закрывает соединение */ }
    try { this.sock.end(); } catch (_) { /* ignore */ }
  }
}

module.exports = { ImapClient };
