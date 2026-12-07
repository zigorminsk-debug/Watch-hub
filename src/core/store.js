'use strict';
/**
 * Хранилище данных Watch-Hub. Два бэкенда с одинаковым интерфейсом:
 *
 *  SqliteStore (по умолчанию, если доступен встроенный node:sqlite)
 *    %APPDATA%\Watch-Hub\data\watchhub.db  (WAL, транзакции)
 *    - события — отдельная таблица, при сохранении дописываются только новые;
 *    - справочники/политики/статусы — таблица kv, перезаписываются только изменившиеся ключи;
 *    - кеш поканального анализа событий (таблица analysis) — переживает перезапуск,
 *      поэтому после старта пересчитываются только новые события.
 *
 *  JsonStore (запасной вариант; WATCHHUB_STORAGE=json)
 *    watchhub-data.json — атомарная запись (tmp + rename) с резервной копией .bak.
 *
 * При первом запуске SQLite-версии существующий watchhub-data.json импортируется в БД
 * и переименовывается в watchhub-data.json.migrated (не удаляется).
 *
 * Интерфейс: data, file, backend, save(), replace(data), clear(),
 *            loadAnalysis(sig) → Map, saveAnalysis(sig, Map), info(),
 *            encryptionInfo(), enableEncryption({recoveryPassword}), disableEncryption(),
 *            changeRecoveryPassword(pw), unlock(recoveryPassword), locked.
 *
 * Шифрование (v0.6.0, только SQLite): значения kv, события и кеш анализа шифруются AES-256-GCM
 * (src/core/secure.js). В открытом виде остаются только id и время событий (индекс), колонка user
 * заменяется HMAC-токеном, channel очищается. Ключ данных хранится в watchhub.key, защищённый
 * протектором (DPAPI в Electron), и в БД (kv «encryption») — под паролем восстановления.
 * Если ключ не открывается (другой ПК/пользователь Windows) — хранилище «заперто» (locked),
 * разблокировать можно паролем восстановления.
 * Окно анализа (v0.7.0, только SQLite): в памяти (data.events) — только события за последние retention.windowDays дней
 * от самого нового события; более старые остаются в таблице events («архив») и доступны постранично через eventsPage()
 * (экран «Хронология», выгрузки) и целиком через allEvents() (резервная копия). Таблица events никогда не
 * перезаписывается из памяти, кроме явных replace()/clear().
 * Важно: события считаются неизменяемыми — правка уже сохранённого события
 * не попадёт в БД (дописываются только новые id). Для замены используйте replace().
 */
const fs = require('fs');
const path = require('path');
const { defaultPolicy } = require('./defaults');
const { fnv1a } = require('./util');
const { DEFAULT_OCR } = require('./ocr');
const secure = require('./secure');

/** Окно анализа по умолчанию, дней; минимум — MIN_WINDOW_DAYS (меньше нельзя: поведенческой норме и трендам нужна история). */
const DEFAULT_WINDOW_DAYS = 365;
const MIN_WINDOW_DAYS = 30;

/** Ключи data, которые переживают «Очистить данные», загрузку демо и восстановление из копии (настройки, а не данные). */
const SETTINGS_KEYS = ['policy', 'connectors', 'audit', 'users', 'security', 'update', 'retention', 'setup'];

/** Граница окна (строка YYYY-MM-DD; события с ts >= границы — в окне) по времени самого нового события. */
function windowCutoff(maxTs, windowDays) {
  if (!windowDays || !maxTs) return null;
  const t = new Date(String(maxTs).length <= 10 ? maxTs + 'T00:00:00' : maxTs).getTime();
  if (!Number.isFinite(t)) return null;
  return new Date(t - windowDays * 86400e3).toISOString().slice(0, 10);
}

/** Служебные ключи kv, которые не входят в data и никогда не шифруются. */
const META_KEYS = new Set(['schemaVersion', 'encryption']);

/** Затереть и удалить файл с открытыми данными (остатки миграции/резервные копии JSON). */
function shred(file) {
  try {
    if (!fs.existsSync(file)) return false;
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, 'r+');
    const zero = Buffer.alloc(Math.min(size, 1 << 20));
    for (let pos = 0; pos < size; pos += zero.length) fs.writeSync(fd, zero, 0, Math.min(zero.length, size - pos), pos);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fs.unlinkSync(file);
    return true;
  } catch (_) { return false; }
}

function emptyData() {
  return {
    policy: defaultPolicy(), employees: [], counterparties: [], deals: [], events: [], fingerprints: [], dbPrints: [],
    incidentStatus: {}, watermarks: [], audit: [],
    connectors: {
      imap: { host: '', port: 993, security: 'tls', user: '', passwordEnc: '', mailbox: 'INBOX', rejectUnauthorized: true, maxPerSync: 500, autoMinutes: 0, lastUid: 0, uidValidity: null, lastSync: null, lastResult: null },
      directory: { mode: 'windows', url: '', security: 'tls', bindDn: '', passwordEnc: '', baseDn: '', filter: '', rejectUnauthorized: true, markMissing: true, autoHours: 0, lastSync: null, lastResult: null },
      ocr: { ...DEFAULT_OCR, lastResult: null },
    },
    // v0.6.0: пользователи Watch-Hub (пусто = вход не требуется), параметры безопасности и обновлений
    users: [],
    security: { sessionMinutes: 30, allowWindowsLogin: true, maxFailed: 5, lockMinutes: 5 },
    update: { source: 'off', repo: 'zigorminsk-debug/Watch-hub', url: '', folder: '', autoCheck: false, lastCheck: null, lastResult: null },
    // v0.7.0: окно анализа, дней (0 — все события в памяти)
    retention: { windowDays: DEFAULT_WINDOW_DAYS },
    // v0.7.2: ручные отметки чек-листа внедрения
    setup: { manual: {} },
    meta: { createdAt: new Date().toISOString() },
  };
}

/** Слияние загруженных данных со структурой по умолчанию (новые поля политики/коннекторов). */
function mergeDefaults(d) {
  const base = emptyData();
  const merged = { ...base, ...d };
  merged.policy = { ...base.policy, ...(d.policy || {}), thresholds: { ...base.policy.thresholds, ...((d.policy || {}).thresholds || {}) } };
  merged.connectors = { ...base.connectors, ...(d.connectors || {}) };
  merged.security = { ...base.security, ...(d.security || {}) };
  merged.update = { ...base.update, ...(d.update || {}) };
  merged.retention = { ...base.retention, ...(d.retention || {}) };
  for (const k of Object.keys(base.connectors)) merged.connectors[k] = { ...base.connectors[k], ...((d.connectors || {})[k] || {}) };
  return merged;
}

/** Встроенный SQLite (Node ≥ 22.13 / Electron с Node 22+). Возвращает DatabaseSync или null. */
let sqliteModule;
function loadSqlite() {
  if (sqliteModule !== undefined) return sqliteModule;
  const orig = process.emitWarning;
  try {
    // Подавляем ExperimentalWarning только на время загрузки модуля
    process.emitWarning = (w, ...a) => { if (!String(w && w.message || w).includes('SQLite')) orig.call(process, w, ...a); };
    sqliteModule = require('node:sqlite').DatabaseSync || null;
  } catch (_) {
    sqliteModule = null;
  } finally {
    process.emitWarning = orig;
  }
  return sqliteModule;
}

/** Страница событий из массива в памяти (тот же контракт, что SqliteStore.eventsPage). */
function memoryPage(events, { from, to, before, limit = 1000 } = {}) {
  const out = [];
  for (let i = events.length - 1; i >= 0 && out.length < limit; i--) {
    const e = events[i];
    const ts = String(e.ts || '');
    if (from && ts < from) continue;
    if (to && ts >= to) continue;
    if (before && (ts > before.ts || (ts === before.ts && String(e.id) >= before.id))) continue;
    out.push(e);
  }
  out.sort((a, b) => String(b.ts).localeCompare(String(a.ts)) || String(b.id).localeCompare(String(a.id)));
  return out;
}

// =====================================================================
class JsonStore {
  constructor(dir) {
    this.dir = dir;
    this.backend = 'json';
    this.file = path.join(dir, 'watchhub-data.json');
    fs.mkdirSync(dir, { recursive: true });
    this.data = this._load();
  }

  _load() {
    for (const f of [this.file, this.file + '.bak']) {
      try {
        if (fs.existsSync(f)) return mergeDefaults(JSON.parse(fs.readFileSync(f, 'utf8')));
      } catch (e) {
        console.error('Ошибка чтения', f, e.message);
      }
    }
    return emptyData();
  }

  save() {
    const tmp = this.file + '.tmp';
    this.data.meta = { ...(this.data.meta || {}), updatedAt: new Date().toISOString() };
    fs.writeFileSync(tmp, JSON.stringify(this.data));
    if (fs.existsSync(this.file)) fs.copyFileSync(this.file, this.file + '.bak');
    fs.renameSync(tmp, this.file);
  }

  replace(data) { this.data = { ...emptyData(), ...data }; this.save(); }

  clear() {
    const keep = Object.fromEntries(SETTINGS_KEYS.map((k) => [k, this.data[k]]));
    this.data = emptyData();
    Object.assign(this.data, keep);
    this.save();
  }

  loadAnalysis() { return new Map(); }
  saveAnalysis() {}
  getAnalysis() { return new Map(); }
  // Окно анализа в JSON-режиме не применяется (запасной режим): все события в памяти
  hasEvent(id) { return (this.data.events || []).some((e) => e.id === id); }
  allEvents() { return this.data.events || []; }
  eventsPage(q) { return memoryPage(this.data.events || [], q); }
  setWindow(days) { this.data.retention = { ...this.data.retention, windowDays: days }; this.save(); return this.windowInfo(); }
  windowInfo() { return { supported: false, windowDays: 0, cutoff: null, inMemory: (this.data.events || []).length, archived: 0, total: (this.data.events || []).length }; }
  info() { return { backend: this.backend, file: this.file, sizeBytes: fs.existsSync(this.file) ? fs.statSync(this.file).size : 0, encryption: this.encryptionInfo(), window: this.windowInfo() }; }
  encryptionInfo() { return { supported: false, enabled: false }; }
  enableEncryption() { throw new Error('Шифрование доступно только для хранилища SQLite (JSON-режим — запасной)'); }
  disableEncryption() { throw new Error('Хранилище не зашифровано'); }
  changeRecoveryPassword() { throw new Error('Хранилище не зашифровано'); }
  unlock() { throw new Error('Хранилище не заперто'); }
  close() {}
}

// =====================================================================
const SCHEMA_VERSION = 1;

class SqliteStore {
  constructor(dir, DatabaseSync, { protector } = {}) {
    this.dir = dir;
    this.backend = 'sqlite';
    this.file = path.join(dir, 'watchhub.db');
    this.keyFile = path.join(dir, 'watchhub.key');
    this.protector = protector || secure.plainProtector;
    this.cipher = null;
    this.locked = null;
    fs.mkdirSync(dir, { recursive: true });
    const fresh = !fs.existsSync(this.file);
    this.db = new DatabaseSync(this.file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, ts TEXT, user TEXT, channel TEXT, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_ts ON events(ts);
      CREATE TABLE IF NOT EXISTS analysis (event_id TEXT PRIMARY KEY, sig TEXT NOT NULL, json TEXT NOT NULL);
    `);
    this._kvHash = new Map();
    this._ids = new Set();
    this.migratedFrom = null;
    this.encMeta = this._readMeta();
    if (this.encMeta && this.encMeta.enabled) {
      this.db.exec('PRAGMA secure_delete = ON');
      try {
        this._setKey(this._readKeyFile());
      } catch (e) {
        // Ключ не открывается (другой ПК/учётная запись, удалён файл ключа) — ждём пароль восстановления
        this.locked = { reason: e.message, keyId: this.encMeta.keyId, hasRecovery: !!this.encMeta.recovery };
        this.data = emptyData();
        return;
      }
    }
    const jsonFile = path.join(dir, 'watchhub-data.json');
    if (fresh && fs.existsSync(jsonFile)) {
      // Миграция с JSON-хранилища v0.1–v0.2
      const old = new JsonStore(dir);
      this.data = old.data;
      this._writeAll();
      fs.renameSync(jsonFile, jsonFile + '.migrated');
      this.migratedFrom = jsonFile + '.migrated';
    } else {
      this.data = this._load();
      if (fresh) this._writeAll();
    }
  }

  _tx(fn) {
    this.db.exec('BEGIN');
    try { fn(); this.db.exec('COMMIT'); } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  // ---------------------------------------------------------------- шифрование: служебное
  _enc(s) { return this.cipher ? this.cipher.enc(s) : s; }
  _dec(s) { return this.cipher ? this.cipher.dec(s) : s; }

  _readMeta() {
    const row = this.db.prepare("SELECT value FROM kv WHERE key = 'encryption'").get();
    if (!row) return null;
    try { return JSON.parse(row.value); } catch (_) { return null; }
  }

  _writeMeta(meta) {
    if (meta) this.db.prepare("INSERT INTO kv(key, value) VALUES('encryption', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(meta));
    else this.db.prepare("DELETE FROM kv WHERE key = 'encryption'").run();
    this.encMeta = meta;
  }

  /** Прочитать ключ данных из watchhub.key (протектор: DPAPI или 'none'). */
  _readKeyFile() {
    if (!fs.existsSync(this.keyFile)) throw new Error('Файл ключа watchhub.key не найден');
    const k = JSON.parse(fs.readFileSync(this.keyFile, 'utf8'));
    let prot = null;
    if (k.protector === this.protector.name) prot = this.protector;
    else if (k.protector === secure.plainProtector.name) prot = secure.plainProtector;
    if (!prot) throw new Error(`Ключ защищён «${k.protector}», а в этом режиме доступен только «${this.protector.name}»`);
    let dek;
    try { dek = prot.unwrap(k.key); } catch (e) { throw new Error('Ключ не расшифровывается под этой учётной записью Windows (' + e.message + ')'); }
    return dek;
  }

  _writeKeyFile(dek) {
    const body = JSON.stringify({ v: 1, protector: this.protector.name, keyId: new secure.DataCipher(dek).keyId, key: this.protector.wrap(dek), createdAt: new Date().toISOString() }, null, 1);
    const tmp = this.keyFile + '.tmp';
    fs.writeFileSync(tmp, body, { mode: 0o600 });
    fs.renameSync(tmp, this.keyFile);
  }

  /** Установить ключ с проверкой по контрольному значению из meta. */
  _setKey(dek) {
    const c = new secure.DataCipher(dek);
    if (this.encMeta && this.encMeta.keyId && this.encMeta.keyId !== c.keyId) throw new Error('Ключ не подходит к этой базе (другой keyId)');
    if (this.encMeta && this.encMeta.check && c.dec(this.encMeta.check) !== 'watchhub') throw new Error('Контрольное значение не расшифровалось');
    this.cipher = c;
    this._dek = dek;
  }

  /** Перешифровать всё содержимое из старого режима в текущий this.cipher (внутри транзакции). */
  _reencodeAll(oldCipher) {
    const rows = this.db.prepare('SELECT event_id, sig, json FROM analysis').all();
    const up = this.db.prepare('UPDATE analysis SET json = ? WHERE event_id = ?');
    for (const r of rows) {
      let plain;
      try { plain = oldCipher ? oldCipher.dec(r.json) : r.json; } catch (_) { continue; }
      up.run(this._enc(plain), r.event_id);
    }
    // События перешифровываются в самой таблице постранично — в памяти может быть только окно анализа
    const page = this.db.prepare('SELECT rowid AS r, id, json FROM events WHERE rowid > ? ORDER BY rowid LIMIT 2000');
    const upEv = this.db.prepare('UPDATE events SET user = ?, channel = ?, json = ? WHERE rowid = ?');
    for (let last = 0; ;) {
      const rows = page.all(last);
      if (!rows.length) break;
      for (const r of rows) {
        last = r.r;
        let plain;
        try { plain = oldCipher ? oldCipher.dec(r.json) : r.json; } catch (_) { continue; }
        let e = {};
        try { e = JSON.parse(plain); } catch (_) { /* оставляем как есть */ }
        const c = this.cipher;
        upEv.run(c ? c.token(String(e.user || '')) : String(e.user || ''), c ? '' : String(e.channel || ''), this._enc(plain), r.r);
      }
    }
    this._writeKv(true);
  }

  /** Убрать открытые данные из свободных страниц и WAL. */
  _purge() {
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    this.db.exec('VACUUM');
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }

  // ---------------------------------------------------------------- шифрование: публичное
  encryptionInfo() {
    const m = this.encMeta || {};
    return {
      supported: true, enabled: !!m.enabled, locked: !!this.locked, keyId: m.keyId || null, enabledAt: m.enabledAt || null,
      hasRecovery: !!m.recovery, protector: this.protector.name, protectorSecure: !!this.protector.secure, keyFile: this.keyFile,
    };
  }

  enableEncryption({ recoveryPassword } = {}) {
    if (this.locked) throw new Error('Хранилище заперто');
    if (this.encMeta && this.encMeta.enabled) throw new Error('Хранилище уже зашифровано');
    const problem = secure.passwordProblem(recoveryPassword);
    if (problem) throw new Error('Пароль восстановления: ' + problem.toLowerCase());
    const dek = secure.randomKey();
    const c = new secure.DataCipher(dek);
    const meta = { enabled: true, v: 1, keyId: c.keyId, enabledAt: new Date().toISOString(), check: c.enc('watchhub'), recovery: secure.sealWithPassword(dek, recoveryPassword) };
    this._writeKeyFile(dek);
    this.db.exec('PRAGMA secure_delete = ON');
    this.cipher = c;
    this._dek = dek;
    try {
      this._tx(() => { this._reencodeAll(null); this._writeMeta(meta); });
    } catch (e) {
      this.cipher = null; this._dek = null;
      try { fs.unlinkSync(this.keyFile); } catch (_) { /* нет файла */ }
      throw e;
    }
    this._purge();
    const removed = [path.join(this.dir, 'watchhub-data.json.migrated'), path.join(this.dir, 'watchhub-data.json.bak')].filter(shred);
    return { ...this.encryptionInfo(), removedPlainFiles: removed };
  }

  disableEncryption() {
    if (this.locked) throw new Error('Хранилище заперто');
    if (!this.cipher) throw new Error('Хранилище не зашифровано');
    const old = this.cipher;
    this.cipher = null;
    try {
      this._tx(() => { this._reencodeAll(old); this._writeMeta(null); });
    } catch (e) { this.cipher = old; throw e; }
    this._dek = null;
    this._purge();
    try { fs.unlinkSync(this.keyFile); } catch (_) { /* нет файла */ }
    return this.encryptionInfo();
  }

  changeRecoveryPassword(recoveryPassword) {
    if (!this.cipher || !this._dek) throw new Error('Хранилище не зашифровано');
    const problem = secure.passwordProblem(recoveryPassword);
    if (problem) throw new Error('Пароль восстановления: ' + problem.toLowerCase());
    this._writeMeta({ ...this.encMeta, recovery: secure.sealWithPassword(this._dek, recoveryPassword), recoveryChangedAt: new Date().toISOString() });
    return this.encryptionInfo();
  }

  /** Разблокировать паролем восстановления: ключ перезаписывается под текущий протектор (DPAPI этого пользователя). */
  unlock(recoveryPassword) {
    if (!this.locked) throw new Error('Хранилище не заперто');
    if (!this.encMeta || !this.encMeta.recovery) throw new Error('В базе нет копии ключа под паролем восстановления');
    const dek = secure.openWithPassword(this.encMeta.recovery, recoveryPassword);
    this._setKey(dek);
    this._writeKeyFile(dek);
    this.locked = null;
    this.data = this._load();
    return this.encryptionInfo();
  }

  _load() {
    const d = {};
    for (const row of this.db.prepare('SELECT key, value FROM kv').all()) {
      if (META_KEYS.has(row.key)) continue;
      try { const v = this._dec(row.value); d[row.key] = JSON.parse(v); this._kvHash.set(row.key, fnv1a(v) + ':' + v.length); } catch (_) { /* битый ключ — берём умолчание */ }
    }
    delete d.schemaVersion;
    const data = mergeDefaults(d);
    this._ids = new Set(this.db.prepare('SELECT id FROM events').all().map((r) => r.id));
    this.cutoff = windowCutoff(this._maxTs(), this._windowDays(data));
    data.events = this._readEvents(this.cutoff);
    this.archived = this.cutoff ? Number(this.db.prepare('SELECT COUNT(*) AS n FROM events WHERE ts < ?').get(this.cutoff).n) : 0;
    this._eventsRef = data.events;
    return data;
  }

  // ---------------------------------------------------------------- окно анализа (v0.7.0)
  _windowDays(data = this.data) {
    const w = Number(((data || {}).retention || {}).windowDays) || 0;
    return w > 0 ? Math.max(MIN_WINDOW_DAYS, w) : 0;
  }

  _maxTs() { return (this.db.prepare('SELECT MAX(ts) AS m FROM events').get() || {}).m || null; }

  _readEvents(cutoff) {
    const rows = cutoff ? this.db.prepare('SELECT json FROM events WHERE ts >= ? ORDER BY ts, rowid').all(cutoff)
      : this.db.prepare('SELECT json FROM events ORDER BY ts, rowid').all();
    const out = [];
    for (const row of rows) { try { out.push(JSON.parse(this._dec(row.json))); } catch (_) { /* пропускаем */ } }
    return out;
  }

  /** Убрать из памяти события старше окна (на месте — ссылка на массив сохраняется). Возвращает число ушедших в архив. */
  _applyWindow() {
    const cutoff = windowCutoff(this._maxTs(), this._windowDays());
    this.cutoff = cutoff;
    const ev = this.data.events;
    let moved = 0;
    if (cutoff && ev.length) {
      let j = 0;
      for (let i = 0; i < ev.length; i++) { if (String(ev[i].ts || '') >= cutoff) ev[j++] = ev[i]; else moved++; }
      ev.length = j;
    }
    this.archived = cutoff ? Number(this.db.prepare('SELECT COUNT(*) AS n FROM events WHERE ts < ?').get(cutoff).n) : 0;
    return moved;
  }

  /** Изменить окно анализа: события перечитываются из БД (расширение окна подгружает архив). */
  setWindow(days) {
    if (this.locked) throw new Error('Хранилище заперто');
    const w = Number(days) || 0;
    if (w < 0 || (w > 0 && w < MIN_WINDOW_DAYS)) throw new Error(`Окно анализа: 0 (все события) или не меньше ${MIN_WINDOW_DAYS} дней`);
    this.data.retention = { ...this.data.retention, windowDays: w };
    this._tx(() => this._writeKv(false));
    const cutoff = windowCutoff(this._maxTs(), this._windowDays());
    const fresh = this._readEvents(cutoff);
    const ev = this.data.events;
    ev.length = 0;
    for (const e of fresh) ev.push(e);
    this.cutoff = cutoff;
    this.archived = cutoff ? Number(this.db.prepare('SELECT COUNT(*) AS n FROM events WHERE ts < ?').get(cutoff).n) : 0;
    return this.windowInfo();
  }

  windowInfo() {
    return { supported: true, windowDays: this._windowDays(), cutoff: this.cutoff || null, inMemory: (this.data.events || []).length, archived: this.archived || 0,
      total: this._ids.size, newestTs: this._maxTs() };
  }

  hasEvent(id) { return this._ids.has(String(id)); }

  /** Все события из БД (резервная копия). */
  allEvents() { return this.locked ? [] : this._readEvents(null); }

  /**
   * Страница событий (новые → старые) за [from, to) с курсором before = {ts, id}. Читает и архив.
   * from/to — строки ISO/YYYY-MM-DD (сравнение строк, как и индекс по ts).
   */
  eventsPage({ from, to, before, limit = 1000 } = {}) {
    if (this.locked) return [];
    const where = [];
    const args = [];
    if (from) { where.push('ts >= ?'); args.push(String(from)); }
    if (to) { where.push('ts < ?'); args.push(String(to)); }
    if (before) { where.push('(ts < ? OR (ts = ? AND id < ?))'); args.push(String(before.ts), String(before.ts), String(before.id)); }
    const sql = `SELECT id, json FROM events${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY ts DESC, id DESC LIMIT ?`;
    const out = [];
    for (const row of this.db.prepare(sql).all(...args, Math.max(1, Math.min(5000, limit)))) {
      try { const e = JSON.parse(this._dec(row.json)); e.id = e.id || row.id; out.push(e); } catch (_) { /* пропускаем */ }
    }
    return out;
  }

  _writeKv(force) {
    const up = this.db.prepare('INSERT INTO kv(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    const keys = new Set(Object.keys(this.data).filter((k) => k !== 'events'));
    for (const k of keys) {
      const s = JSON.stringify(this.data[k] === undefined ? null : this.data[k]);
      const h = fnv1a(s) + ':' + s.length;
      if (!force && this._kvHash.get(k) === h) continue;
      up.run(k, this._enc(s));
      this._kvHash.set(k, h);
    }
    for (const k of [...this._kvHash.keys()]) {
      if (!keys.has(k) && !META_KEYS.has(k)) { this.db.prepare('DELETE FROM kv WHERE key = ?').run(k); this._kvHash.delete(k); }
    }
    up.run('schemaVersion', String(SCHEMA_VERSION));
  }

  _insertEvents(list) {
    const ins = this.db.prepare('INSERT OR IGNORE INTO events(id, ts, user, channel, json) VALUES(?, ?, ?, ?, ?)');
    let n = 0;
    for (const e of list) {
      const id = String(e.id || 'X' + fnv1a(JSON.stringify(e)).toString(36));
      if (this._ids.has(id)) continue;
      const c = this.cipher;
      ins.run(id, String(e.ts || ''), c ? c.token(String(e.user || '')) : String(e.user || ''), c ? '' : String(e.channel || ''), this._enc(JSON.stringify(e)));
      this._ids.add(id);
      n++;
    }
    return n;
  }

  _writeAll() {
    if (this.locked) throw new Error('Хранилище заперто — введите пароль восстановления');
    this._tx(() => {
      this.db.exec('DELETE FROM events; DELETE FROM analysis;');
      this._ids = new Set();
      this._insertEvents(this.data.events || []);
      this._writeKv(true);
    });
    this._eventsRef = this.data.events;
    this._applyWindow();
  }

  save() {
    if (this.locked) throw new Error('Хранилище заперто — введите пароль восстановления');
    this.data.meta = { ...(this.data.meta || {}), updatedAt: new Date().toISOString() };
    // Массив событий могли заменить целиком — дописываем новые, но таблицу не перезаписываем (там архив)
    this._eventsRef = this.data.events;
    let added = 0;
    this._tx(() => {
      added = this._insertEvents(this.data.events);
      this._writeKv(false);
    });
    if (added) this._applyWindow();
  }

  /** Полная замена данных (демо, восстановление из копии): единственный путь, перезаписывающий таблицу событий. */
  replace(data) { this.data = mergeDefaults({ ...emptyData(), ...data, events: [...((data && data.events) || [])] }); this._writeAll(); }

  clear() {
    const keep = Object.fromEntries(SETTINGS_KEYS.map((k) => [k, this.data[k]]));
    this.data = emptyData();
    Object.assign(this.data, keep);
    this._writeAll();
  }

  /** Кеш анализа событий для данной подписи политики/справочников (только события в окне анализа). */
  loadAnalysis(sig) {
    const m = new Map();
    const rows = this.cutoff
      ? this.db.prepare('SELECT a.event_id, a.json FROM analysis a JOIN events e ON e.id = a.event_id WHERE a.sig = ? AND e.ts >= ?').all(sig, this.cutoff)
      : this.db.prepare('SELECT event_id, json FROM analysis WHERE sig = ?').all(sig);
    for (const row of rows) {
      try { m.set(row.event_id, JSON.parse(this._dec(row.json))); } catch (_) { /* пересчитается */ }
    }
    return m;
  }

  /** Кеш анализа для заданных событий (архив в «Хронологии»). */
  getAnalysis(sig, ids) {
    const m = new Map();
    for (let i = 0; i < ids.length; i += 500) {
      const part = ids.slice(i, i + 500);
      const rows = this.db.prepare(`SELECT event_id, json FROM analysis WHERE sig = ? AND event_id IN (${part.map(() => '?').join(',')})`).all(sig, ...part);
      for (const row of rows) { try { m.set(row.event_id, JSON.parse(this._dec(row.json))); } catch (_) { /* пересчитается */ } }
    }
    return m;
  }

  saveAnalysis(sig, entries) {
    if (!entries.size || this.locked) return;
    this._tx(() => {
      this.db.prepare('DELETE FROM analysis WHERE sig <> ?').run(sig);
      const ins = this.db.prepare('INSERT OR REPLACE INTO analysis(event_id, sig, json) VALUES(?, ?, ?)');
      for (const [id, v] of entries) ins.run(id, sig, this._enc(JSON.stringify(v)));
    });
  }

  info() {
    let size = 0;
    for (const f of [this.file, this.file + '-wal']) if (fs.existsSync(f)) size += fs.statSync(f).size;
    const cached = this.db.prepare('SELECT COUNT(*) AS n FROM analysis').get().n;
    return { backend: this.backend, file: this.file, sizeBytes: size, cachedAnalyses: Number(cached), migratedFrom: this.migratedFrom, encryption: this.encryptionInfo(), window: this.windowInfo() };
  }

  close() { try { this.db.close(); } catch (_) { /* уже закрыта */ } }
}

/**
 * Открыть хранилище. backend: 'auto' (по умолчанию) | 'sqlite' | 'json'.
 * Переменная окружения WATCHHUB_STORAGE переопределяет выбор.
 */
function openStore(dir, { backend, protector } = {}) {
  const want = process.env.WATCHHUB_STORAGE || backend || 'auto';
  if (want !== 'json') {
    const DatabaseSync = loadSqlite();
    if (DatabaseSync) {
      try { return new SqliteStore(dir, DatabaseSync, { protector }); } catch (e) {
        if (want === 'sqlite') throw e;
        console.error('SQLite недоступен, используется JSON:', e.message);
      }
    } else if (want === 'sqlite') {
      throw new Error('node:sqlite недоступен в этой версии Node/Electron');
    }
  }
  return new JsonStore(dir);
}

// Обратная совместимость: new Store(dir) — JSON-хранилище
module.exports = { windowCutoff, SETTINGS_KEYS, DEFAULT_WINDOW_DAYS, MIN_WINDOW_DAYS, openStore, JsonStore, SqliteStore, Store: JsonStore, emptyData, loadSqlite, shred };
