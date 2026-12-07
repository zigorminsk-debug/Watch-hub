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
 *            loadAnalysis(sig) → Map, saveAnalysis(sig, Map), info().
 * Важно: события считаются неизменяемыми — правка уже сохранённого события
 * не попадёт в БД (дописываются только новые id). Для замены используйте replace().
 */
const fs = require('fs');
const path = require('path');
const { defaultPolicy } = require('./defaults');
const { fnv1a } = require('./util');
const { DEFAULT_OCR } = require('./ocr');

function emptyData() {
  return {
    policy: defaultPolicy(), employees: [], counterparties: [], deals: [], events: [], fingerprints: [], dbPrints: [],
    incidentStatus: {}, watermarks: [], audit: [],
    connectors: {
      imap: { host: '', port: 993, security: 'tls', user: '', passwordEnc: '', mailbox: 'INBOX', rejectUnauthorized: true, maxPerSync: 500, autoMinutes: 0, lastUid: 0, uidValidity: null, lastSync: null, lastResult: null },
      directory: { mode: 'windows', url: '', security: 'tls', bindDn: '', passwordEnc: '', baseDn: '', filter: '', rejectUnauthorized: true, markMissing: true, autoHours: 0, lastSync: null, lastResult: null },
      ocr: { ...DEFAULT_OCR, lastResult: null },
    },
    meta: { createdAt: new Date().toISOString() },
  };
}

/** Слияние загруженных данных со структурой по умолчанию (новые поля политики/коннекторов). */
function mergeDefaults(d) {
  const base = emptyData();
  const merged = { ...base, ...d };
  merged.policy = { ...base.policy, ...(d.policy || {}), thresholds: { ...base.policy.thresholds, ...((d.policy || {}).thresholds || {}) } };
  merged.connectors = { ...base.connectors, ...(d.connectors || {}) };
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
    const { policy, connectors, audit } = this.data;
    this.data = emptyData();
    Object.assign(this.data, { policy, connectors, audit });
    this.save();
  }

  loadAnalysis() { return new Map(); }
  saveAnalysis() {}
  info() { return { backend: this.backend, file: this.file, sizeBytes: fs.existsSync(this.file) ? fs.statSync(this.file).size : 0 }; }
  close() {}
}

// =====================================================================
const SCHEMA_VERSION = 1;

class SqliteStore {
  constructor(dir, DatabaseSync) {
    this.dir = dir;
    this.backend = 'sqlite';
    this.file = path.join(dir, 'watchhub.db');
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

  _load() {
    const d = {};
    for (const row of this.db.prepare('SELECT key, value FROM kv').all()) {
      try { d[row.key] = JSON.parse(row.value); this._kvHash.set(row.key, fnv1a(row.value) + ':' + row.value.length); } catch (_) { /* битый ключ — берём умолчание */ }
    }
    d.events = [];
    for (const row of this.db.prepare('SELECT id, json FROM events ORDER BY ts, rowid').all()) {
      try { d.events.push(JSON.parse(row.json)); this._ids.add(row.id); } catch (_) { /* пропускаем */ }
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
      up.run(k, s);
      this._kvHash.set(k, h);
    }
    for (const k of [...this._kvHash.keys()]) {
      if (!keys.has(k) && k !== 'schemaVersion') { this.db.prepare('DELETE FROM kv WHERE key = ?').run(k); this._kvHash.delete(k); }
    }
    up.run('schemaVersion', String(SCHEMA_VERSION));
  }

  _insertEvents(list) {
    const ins = this.db.prepare('INSERT OR IGNORE INTO events(id, ts, user, channel, json) VALUES(?, ?, ?, ?, ?)');
    let n = 0;
    for (const e of list) {
      const id = String(e.id || 'X' + fnv1a(JSON.stringify(e)).toString(36));
      if (this._ids.has(id)) continue;
      ins.run(id, String(e.ts || ''), String(e.user || ''), String(e.channel || ''), JSON.stringify(e));
      this._ids.add(id);
      n++;
    }
    return n;
  }

  _writeAll() {
    this._tx(() => {
      this.db.exec('DELETE FROM events; DELETE FROM analysis;');
      this._ids = new Set();
      this._insertEvents(this.data.events || []);
      this._writeKv(true);
    });
    this._eventsRef = this.data.events;
  }

  save() {
    this.data.meta = { ...(this.data.meta || {}), updatedAt: new Date().toISOString() };
    if (this.data.events !== this._eventsRef) return this._writeAll(); // массив событий заменён целиком
    this._tx(() => {
      this._insertEvents(this.data.events);
      this._writeKv(false);
    });
  }

  replace(data) { this.data = { ...emptyData(), ...data }; this._writeAll(); }

  clear() {
    const { policy, connectors, audit } = this.data;
    this.data = emptyData();
    Object.assign(this.data, { policy, connectors, audit });
    this._writeAll();
  }

  /** Кеш анализа событий для данной подписи политики/справочников. */
  loadAnalysis(sig) {
    const m = new Map();
    for (const row of this.db.prepare('SELECT event_id, json FROM analysis WHERE sig = ?').all(sig)) {
      try { m.set(row.event_id, JSON.parse(row.json)); } catch (_) { /* пересчитается */ }
    }
    return m;
  }

  saveAnalysis(sig, entries) {
    if (!entries.size) return;
    this._tx(() => {
      this.db.prepare('DELETE FROM analysis WHERE sig <> ?').run(sig);
      const ins = this.db.prepare('INSERT OR REPLACE INTO analysis(event_id, sig, json) VALUES(?, ?, ?)');
      for (const [id, v] of entries) ins.run(id, sig, JSON.stringify(v));
    });
  }

  info() {
    let size = 0;
    for (const f of [this.file, this.file + '-wal']) if (fs.existsSync(f)) size += fs.statSync(f).size;
    const cached = this.db.prepare('SELECT COUNT(*) AS n FROM analysis').get().n;
    return { backend: this.backend, file: this.file, sizeBytes: size, cachedAnalyses: Number(cached), migratedFrom: this.migratedFrom };
  }

  close() { try { this.db.close(); } catch (_) { /* уже закрыта */ } }
}

/**
 * Открыть хранилище. backend: 'auto' (по умолчанию) | 'sqlite' | 'json'.
 * Переменная окружения WATCHHUB_STORAGE переопределяет выбор.
 */
function openStore(dir, { backend } = {}) {
  const want = process.env.WATCHHUB_STORAGE || backend || 'auto';
  if (want !== 'json') {
    const DatabaseSync = loadSqlite();
    if (DatabaseSync) {
      try { return new SqliteStore(dir, DatabaseSync); } catch (e) {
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
module.exports = { openStore, JsonStore, SqliteStore, Store: JsonStore, emptyData, loadSqlite };
