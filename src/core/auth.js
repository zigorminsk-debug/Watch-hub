'use strict';
/**
 * Пользователи, роли и сеансы Watch-Hub (v0.6.0).
 *
 * Режимы:
 *  - «открытый» — пользователей нет: как в v0.1–v0.5, любой запустивший программу — администратор
 *    (в журнал пишется учётная запись Windows). Рекомендуется сразу создать администратора.
 *  - «вход» — есть хотя бы один пользователь: каждый вызов API проверяет сеанс и права роли.
 *
 * Вход: логин + пароль (scrypt) или учётная запись Windows (SSO: процесс Watch-Hub запущен под этой
 * учётной записью, Windows её уже аутентифицировала). Блокировка после N неудачных попыток.
 * Права проверяются в ядре (api.dispatch), а не в интерфейсе — интерфейс только прячет недоступное.
 */
const secure = require('./secure');

const PERMS = {
  view: 'Просмотр инцидентов, рисков, графа, политик',
  verdict: 'Вердикты по инцидентам, статусы сотрудников',
  data: 'Импорт данных, эталоны, защищаемые базы, ловушки и метки',
  report: 'Выгрузка HTML-отчёта',
  audit: 'Журнал действий пользователей',
  policy: 'Изменение политик обнаружения',
  connectors: 'Настройка и запуск коннекторов (AD, IMAP, OCR)',
  admin: 'Пользователи, шифрование, обновления, резервные копии, очистка данных',
};

const ROLES = {
  admin: { label: 'Администратор', perms: Object.keys(PERMS) },
  analyst: { label: 'Аналитик СБ', perms: ['view', 'verdict', 'data', 'report'] },
  auditor: { label: 'Аудитор', perms: ['view', 'report', 'audit'] },
};

/** Метод API → требуемое право. Метод, не указанный здесь, доступен только администратору. */
const METHOD_PERMS = {
  getState: 'view', getDashboard: 'view', listIncidents: 'view', getIncident: 'view', listFindings: 'view', listRisks: 'view',
  getEmployee: 'view', queryEvents: 'view', getSetupChecklist: 'view', getGraph: 'view', getPolicy: 'view', testText: 'view', listEmployees: 'view', listCounterparties: 'view',
  listFingerprints: 'view', listWatermarks: 'view', listDbPrints: 'view', getConnectors: 'view', changePassword: 'view',
  setStatus: 'verdict', setEmployeeStatus: 'verdict',
  importFiles: 'data', addFingerprint: 'data', deleteFingerprint: 'data', extractText: 'data', ocrTest: 'data',
  watermarkCreate: 'data', watermarkDecode: 'data', addDbPrint: 'data', deleteDbPrint: 'data',
  exportReport: 'report', exportTable: 'report',
  listAudit: 'audit',
  savePolicy: 'policy', resetPolicy: 'policy',
  saveImapSettings: 'connectors', imapTest: 'connectors', imapSync: 'connectors', saveDirectorySettings: 'connectors',
  directoryTest: 'connectors', directorySync: 'connectors', saveOcrSettings: 'connectors',
};

/** Методы без сеанса: вход, состояние входа, разблокировка хранилища. */
const PUBLIC_METHODS = ['authStatus', 'login', 'loginWindows', 'logout', 'unlockStorage', 'getDoc'];

const permFor = (method) => METHOD_PERMS[method] || 'admin';
const can = (role, perm) => !!ROLES[role] && ROLES[role].perms.includes(perm);

/** Ошибки авторизации помечаются кодом в тексте — он переживает IPC Electron (передаётся только message). */
function authError(code, message) {
  const e = new Error(`[${code}] ${message}`);
  e.code = code;
  return e;
}

const normLogin = (s) => String(s || '').trim().toLowerCase();
/** «DOMAIN\user», «user@domain» или «user» → сравнимые варианты. */
function windowsVariants(s) {
  const v = normLogin(s);
  if (!v) return [];
  const out = new Set([v]);
  if (v.includes('\\')) out.add(v.split('\\').pop());
  if (v.includes('@')) out.add(v.split('@')[0]);
  return [...out];
}

/** Публичное представление пользователя (без хеша пароля). */
function publicUser(u) {
  return {
    login: u.login, name: u.name || '', role: u.role, roleLabel: (ROLES[u.role] || {}).label || u.role, windows: u.windows || '',
    disabled: !!u.disabled, hasPassword: !!u.pw, createdAt: u.createdAt || null, lastLoginAt: u.lastLoginAt || null,
    lockedUntil: u.lockedUntil && new Date(u.lockedUntil) > new Date() ? u.lockedUntil : null, failed: u.failed || 0, mustChange: !!u.mustChange,
  };
}

/**
 * Менеджер сеансов. Хранилище пользователей — функция getData() → { users, security }, сохранение — save().
 */
class Auth {
  constructor({ getData, save, osAccount, allowOsLogin = true, now }) {
    this.getData = getData;
    this.save = save;
    this.osAccount = osAccount || '';
    this.allowOsLogin = allowOsLogin;
    this.now = now || (() => Date.now());
    this.sessions = new Map();
  }

  get users() { const d = this.getData(); d.users = d.users || []; return d.users; }
  get security() { return this.getData().security || {}; }
  get open() { return !this.users.some((u) => !u.disabled); }

  findUser(login) { const l = normLogin(login); return this.users.find((u) => normLogin(u.login) === l) || null; }

  /** Пользователь, привязанный к текущей учётной записи Windows. */
  windowsUser() {
    if (!this.allowOsLogin || this.security.allowWindowsLogin === false || !this.osAccount) return null;
    const mine = windowsVariants(this.osAccount);
    const full = normLogin(this.osAccount);
    // Точное совпадение «DOMAIN\user» важнее совпадения только по имени
    return this.users.find((u) => !u.disabled && u.windows && normLogin(u.windows) === full) ||
      this.users.find((u) => !u.disabled && u.windows && !normLogin(u.windows).includes('\\') && mine.includes(normLogin(u.windows))) || null;
  }

  _newSession(u, via) {
    const token = secure.randomToken();
    const s = { token, login: u.login, role: u.role, name: u.name || u.login, via, createdAt: this.now(), lastSeen: this.now() };
    this.sessions.set(token, s);
    u.lastLoginAt = new Date(this.now()).toISOString();
    u.failed = 0;
    u.lockedUntil = null;
    this.save();
    return s;
  }

  /** Сеанс по токену (с продлением). В открытом режиме — условный администратор. */
  session(token) {
    if (this.open) return { token: null, login: this.osAccount || 'local', role: 'admin', name: this.osAccount || 'local', via: 'open', open: true };
    const s = token && this.sessions.get(token);
    if (!s) return null;
    const idle = Number(this.security.sessionMinutes) || 0;
    if (idle > 0 && this.now() - s.lastSeen > idle * 60e3) { this.sessions.delete(token); return null; }
    const u = this.findUser(s.login);
    if (!u || u.disabled) { this.sessions.delete(token); return null; }
    s.role = u.role; // смена роли действует сразу
    s.name = u.name || u.login;
    s.lastSeen = this.now();
    return s;
  }

  login(login, password) {
    const u = this.findUser(login);
    const sec = this.security;
    if (u && u.lockedUntil && new Date(u.lockedUntil).getTime() > this.now()) {
      throw authError('LOCKED', `Учётная запись временно заблокирована после неудачных попыток входа (до ${new Date(u.lockedUntil).toLocaleTimeString('ru-RU')})`);
    }
    if (!u || u.disabled || !u.pw || !secure.verifyPassword(password, u.pw)) {
      if (u && u.pw) {
        u.failed = (u.failed || 0) + 1;
        if (u.failed >= (Number(sec.maxFailed) || 5)) { u.lockedUntil = new Date(this.now() + (Number(sec.lockMinutes) || 5) * 60e3).toISOString(); u.failed = 0; }
        this.save();
      }
      throw authError('BAD_LOGIN', 'Неверный логин или пароль');
    }
    return this._newSession(u, 'password');
  }

  loginWindows() {
    const u = this.windowsUser();
    if (!u) throw authError('BAD_LOGIN', `Учётная запись Windows «${this.osAccount}» не сопоставлена ни с одним пользователем Watch-Hub`);
    return this._newSession(u, 'windows');
  }

  logout(token) { this.sessions.delete(token); }

  /** Завершить сеансы пользователя (кроме keepToken). */
  dropSessions(login, keepToken) {
    for (const [t, s] of this.sessions) if (normLogin(s.login) === normLogin(login) && t !== keepToken) this.sessions.delete(t);
  }

  activeAdmins(except) {
    return this.users.filter((u) => !u.disabled && u.role === 'admin' && normLogin(u.login) !== normLogin(except));
  }

  /** Создать/изменить пользователя. Возвращает публичное представление. */
  saveUser(input, { actorLogin } = {}) {
    const login = String(input.login || '').trim();
    if (!/^[\p{L}\d._@\\-]{2,64}$/u.test(login)) throw new Error('Логин: 2–64 символа (буквы, цифры, . _ - @ \\)');
    if (!ROLES[input.role]) throw new Error('Неизвестная роль');
    let u = this.findUser(login);
    const creating = !u;
    const wasOpen = this.open;
    if (creating) {
      if (wasOpen && input.role !== 'admin') throw new Error('Первым создайте администратора — иначе после создания пользователя войти с правами администратора будет некому');
      u = { login, createdAt: new Date(this.now()).toISOString() };
    }
    const next = { ...u, name: String(input.name || '').trim(), role: input.role, windows: String(input.windows || '').trim(), disabled: !!input.disabled };
    if (input.password) {
      const p = secure.passwordProblem(input.password);
      if (p) throw new Error(p);
      next.pw = secure.hashPassword(input.password);
      next.mustChange = !!input.mustChange;
      next.failed = 0; next.lockedUntil = null;
    }
    if (input.unlock) { next.failed = 0; next.lockedUntil = null; }
    if (!next.pw && !next.windows) throw new Error('Задайте пароль или учётную запись Windows — иначе пользователь не сможет войти');
    // Нельзя остаться без администратора
    if (!creating && u.role === 'admin' && !u.disabled && (next.role !== 'admin' || next.disabled) && !this.activeAdmins(login).length) {
      throw new Error('Нельзя понизить или отключить последнего администратора');
    }
    if (!creating && actorLogin && normLogin(actorLogin) === normLogin(login) && (next.disabled || next.role !== 'admin') && u.role === 'admin') {
      throw new Error('Нельзя снять права администратора или отключить самого себя');
    }
    if (creating) this.users.push(next); else Object.assign(u, next);
    if (!creating && (next.disabled || input.password)) this.dropSessions(login); // отключён или пароль сброшен администратором
    this.save();
    return { user: publicUser(next), created: creating, firstUser: creating && wasOpen };
  }

  deleteUser(login, { actorLogin } = {}) {
    const u = this.findUser(login);
    if (!u) throw new Error('Пользователь не найден');
    if (actorLogin && normLogin(actorLogin) === normLogin(login)) throw new Error('Нельзя удалить самого себя');
    if (u.role === 'admin' && !u.disabled && !this.activeAdmins(login).length) throw new Error('Нельзя удалить последнего администратора');
    const d = this.getData();
    d.users = d.users.filter((x) => x !== u);
    this.dropSessions(login);
    this.save();
    return { ok: true };
  }

  /**
   * Отключить вход: удалить всех пользователей Watch-Hub и завершить все сеансы → открытый режим.
   * Данные, политики, шифрование и журнал не затрагиваются. Если у администратора есть пароль — нужно его подтвердить.
   */
  disableLogin(actorLogin, password) {
    if (this.open) throw new Error('Вход и так не настроен');
    const u = this.findUser(actorLogin);
    if (!u || u.disabled || u.role !== 'admin') throw authError('FORBIDDEN', 'Отключить вход может только администратор');
    if (u.pw && !secure.verifyPassword(password || '', u.pw)) throw authError('BAD_LOGIN', 'Пароль указан неверно');
    const removed = this.users.length;
    this.getData().users = [];
    this.sessions.clear();
    this.save();
    return { ok: true, removed };
  }

  changePassword(login, oldPassword, newPassword, keepToken) {
    const u = this.findUser(login);
    if (!u) throw new Error('Пользователь не найден');
    if (u.pw && !secure.verifyPassword(oldPassword, u.pw)) throw authError('BAD_LOGIN', 'Текущий пароль указан неверно');
    const p = secure.passwordProblem(newPassword);
    if (p) throw new Error(p);
    u.pw = secure.hashPassword(newPassword);
    u.mustChange = false;
    this.dropSessions(login, keepToken);
    this.save();
    return { ok: true };
  }

  status(token) {
    const s = this.session(token);
    const wu = this.windowsUser();
    return {
      mode: this.open ? 'open' : 'login',
      user: s ? { login: s.login, name: s.name, role: s.role, roleLabel: ROLES[s.role].label, via: s.via, perms: ROLES[s.role].perms, mustChange: !!(this.findUser(s.login) || {}).mustChange } : null,
      windowsAccount: this.allowOsLogin ? this.osAccount : '',
      windowsLogin: !!wu,
      sessionMinutes: Number(this.security.sessionMinutes) || 0,
    };
  }
}

module.exports = { Auth, ROLES, PERMS, METHOD_PERMS, PUBLIC_METHODS, permFor, can, authError, publicUser, windowsVariants };
