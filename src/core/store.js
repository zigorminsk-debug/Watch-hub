'use strict';
/**
 * Хранилище: один JSON-файл в каталоге данных пользователя
 * (%APPDATA%\Watch-Hub\data\watchhub-data.json в Windows).
 * Запись атомарная (tmp + rename) с резервной копией .bak.
 * Рассчитано на десятки/сотни тысяч событий; для больших объёмов
 * см. docs/ROADMAP.md (переход на SQLite).
 */
const fs = require('fs');
const path = require('path');
const { defaultPolicy } = require('./defaults');

function emptyData() {
  return {
    policy: defaultPolicy(), employees: [], counterparties: [], deals: [], events: [], fingerprints: [], dbPrints: [],
    incidentStatus: {}, watermarks: [], audit: [],
    connectors: { imap: { host: '', port: 993, security: 'tls', user: '', passwordEnc: '', mailbox: 'INBOX', rejectUnauthorized: true, maxPerSync: 500, autoMinutes: 0, lastUid: 0, uidValidity: null, lastSync: null, lastResult: null } },
    meta: { createdAt: new Date().toISOString() },
  };
}

class Store {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'watchhub-data.json');
    fs.mkdirSync(dir, { recursive: true });
    this.data = this._load();
  }

  _load() {
    for (const f of [this.file, this.file + '.bak']) {
      try {
        if (fs.existsSync(f)) {
          const d = JSON.parse(fs.readFileSync(f, 'utf8'));
          const base = emptyData();
          const merged = { ...base, ...d };
          merged.policy = { ...base.policy, ...(d.policy || {}), thresholds: { ...base.policy.thresholds, ...((d.policy || {}).thresholds || {}) } };
          merged.connectors = { ...base.connectors, ...(d.connectors || {}), imap: { ...base.connectors.imap, ...((d.connectors || {}).imap || {}) } };
          return merged;
        }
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

  replace(data) {
    this.data = { ...emptyData(), ...data };
    this.save();
  }

  clear() {
    const { policy, connectors, audit } = this.data;
    this.data = emptyData();
    Object.assign(this.data, { policy, connectors, audit });
    this.save();
  }
}

module.exports = { Store, emptyData };
