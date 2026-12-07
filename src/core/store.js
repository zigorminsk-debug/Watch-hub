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
 * Важно: события считаются неизменяемыми — правка уже сохранённого события
 * не попадёт в БД (дописываются только новые id). Для замены используйте replace().
 */
const fs = require('fs');
const path = require('path');
const { defaultPolicy } = require('./defaults');
const { fnv1a } = require('./util');
const { DEFAULT_OCR } = require('./ocr');
const secure = require('./secure');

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
    const { policy, connectors, audit, users, security, update } = this.data;
    this.data = emptyData();
    Object.assign(this.data, { policy, connectors, audit, users, security, update });
    this.save();
  }

  loadAnalysis() { return new Map(); }
  saveAnalysis() {}
  info() { return { backend: this.backend, file: this.file, sizeBytes: fs.existsSync(this.file) ? fs.statSync(this.file).size : 0, encryption: this.encryptionInfo() }; }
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
    this.db.exec('DELETE FROM events');
    this._ids = new Set();
    this._insertEvents(this.data.events || []);
    this._writeKv(true);
    this._eventsRef = this.data.events;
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
    d.events = [];
    for (const row of this.db.prepare('SELECT id, json FROM events ORDER BY ts, rowid').all()) {
      try { d.events.push(JSON.parse(this._dec(row.json))); this._ids.add(row.id); } catch (_) { /* пропускаем */ }
    }
    this._eventsRef = d.events;
    delete d.schemaVersion;
    return mergeDefaults(d);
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
  }

  save() {
    if (this.locked) throw new Error('Хранилище заперто — введите пароль восстановления');
    this.data.meta = { ...(this.data.meta || {}), updatedAt: new Date().toISOString() };
    if (this.data.events !== this._eventsRef) return this._writeAll(); // массив событий заменён целиком
    this._tx(() => {
      this._insertEvents(this.data.events);
      this._writeKv(false);
    });
  }

  replace(data) { this.data = { ...emptyData(), ...data }; this._writeAll(); }

  clear() {
    const { policy, connectors, audit, users, security, update } = this.data;
    this.data = emptyData();
    Object.assign(this.data, { policy, connectors, audit, users, security, update });
    this._writeAll();
  }

  /** Кеш анализа событий для данной подписи политики/справочников. */
  loadAnalysis(sig) {
    const m = new Map();
    for (const row of this.db.prepare('SELECT event_id, json FROM analysis WHERE sig = ?').all(sig)) {
      try { m.set(row.event_id, JSON.parse(this._dec(row.json))); } catch (_) { /* пересчитается */ }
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
    return { backend: this.backend, file: this.file, sizeBytes: size, cachedAnalyses: Number(cached), migratedFrom: this.migratedFrom, encryption: this.encryptionInfo() };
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
module.exports = { openStore, JsonStore, SqliteStore, Store: JsonStore, emptyData, loadSqlite, shred };
