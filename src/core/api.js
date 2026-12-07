'use strict';
/**
 * Единый API ядра. Один и тот же набор методов используется:
 *  - в Electron через IPC (src/main/main.js → preload → window.watchhub),
 *  - в браузерном режиме разработки через HTTP (dev/server.js → POST /api/<method>).
 * Все методы принимают один аргумент-объект и возвращают JSON-сериализуемый результат.
 */
const { openStore, SETTINGS_KEYS } = require('./store');
const tabular = require('./tabular');
const engine = require('./engine');
const { importFiles } = require('./importers');
const { generateDemo } = require('./demo');
const { makeFingerprint, matchFingerprints } = require('./fingerprint');
const { analyzeText } = require('./content');
const { extractText } = require('./extract');
const watermark = require('./watermark');
const { buildReport } = require('./report');
const { defaultPolicy } = require('./defaults');
const { dayKey } = require('./util');
const { makeDbPrint, matchDbPrints } = require('./dbprint');
const { mergeEmployees, mergeCounterparties, resolveDeals } = require('./merge');
const directory = require('./directory');
const { parseCsv, parseEml, normalizeEvent } = require('./importers');
const { decodeBuffer } = require('./extract');
const { ImapClient } = require('./imap');
const ocrLib = require('./ocr');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');
const authLib = require('./auth');
const secure = require('./secure');
const { Updater, SOURCES: UPDATE_SOURCES } = require('./updater');
const APP_VERSION = require('../../package.json').version;

/** Следующий день для включительной границы «по» (YYYY-MM-DD → YYYY-MM-DD). */
function nextDay(s) {
  const day = String(s).slice(0, 10);
  const t = new Date(day + 'T00:00:00Z').getTime();
  return Number.isFinite(t) ? new Date(t + 86400e3).toISOString().slice(0, 10) : null;
}

const SEV_ORDER = { low: 1, medium: 2, high: 3, critical: 4 };

/** Строка поиска по событию (тема, текст, адреса, ресурс, имена вложений). */
function eventHaystack(ev) {
  return [ev.subject, ev.text, ev.from, ...(Array.isArray(ev.to) ? ev.to : [ev.to]), ev.url, ev.path, ev.device, ev.host, ev.user,
    ...(ev.attachments || []).map((a) => a && a.name)].filter(Boolean).join(' \n ').toLowerCase();
}

/** Краткое представление события для «Хронологии» (без полных текстов вложений). */
function eventSummary(ev, res, incidents, archived) {
  const to = Array.isArray(ev.to) ? ev.to : ev.to ? [ev.to] : [];
  const maxSeverity = incidents.reduce((m, i) => ((SEV_ORDER[i.severity] || 0) > (SEV_ORDER[m] || 0) ? i.severity : m), null);
  return {
    id: ev.id, ts: ev.ts, user: ev.user, channel: ev.channel, action: ev.action, from: ev.from, to: to.slice(0, 10), toCount: to.length,
    subject: ev.subject ? String(ev.subject).slice(0, 300) : undefined, text: ev.text ? String(ev.text).slice(0, 600) : undefined,
    url: ev.url, path: ev.path, device: ev.device, host: ev.host, files: ev.files, bytes: ev.bytes, pages: ev.pages,
    attachments: (ev.attachments || []).slice(0, 10).map((a) => ({ name: a.name, size: a.size, encrypted: a.encrypted || undefined, ocr: a.ocr || undefined })),
    inbound: !!res.inbound, external: !!res.outbound, afterHours: !!res.afterHours,
    recipients: (res.recipients || []).slice(0, 10).map((r) => ({ addr: r.addr, kind: r.kind, competitor: r.competitor })),
    incidents: incidents.map((i) => ({ id: i.id, rule: i.rule, title: i.title, severity: i.severity, status: i.status })),
    maxSeverity, archived,
  };
}

/** Учётная запись Windows текущего процесса: «DOMAIN\user» (или просто имя). */
function currentOsAccount() {
  let u = '';
  try { u = os.userInfo().username; } catch (_) { u = process.env.USERNAME || process.env.USER || ''; }
  const dom = process.platform === 'win32' ? process.env.USERDOMAIN : '';
  return dom && u ? `${dom}\\${u}` : u;
}

/** Хранение секретов по умолчанию (браузерный режим/тесты): только обфускация. В Electron — DPAPI (safeStorage). */
const plainSecrets = {
  mode: 'obfuscated',
  encrypt: (s) => 'b64:' + Buffer.from(String(s), 'utf8').toString('base64'),
  decrypt: (s) => (String(s).startsWith('b64:') ? Buffer.from(String(s).slice(4), 'base64').toString('utf8') : ''),
};

// Действия, попадающие в журнал аналитика: метод → краткое описание
const AUDITED = {
  loadDemo: () => 'Загружены демо-данные',
  clearData: () => 'Данные очищены',
  saveRetention: (a) => `Окно анализа: ${Number(a.windowDays) ? a.windowDays + ' дн.' : 'все события'}`,
  exportTable: (a, r) => `Выгрузка «${a.kind}» (${String(a.format || 'xlsx').toUpperCase()}): ${r.rows} строк`,
  setStatus: (a) => `Вердикт ${a.id}: ${a.status}${a.comment ? ' — ' + String(a.comment).slice(0, 120) : ''}`,
  setEmployeeStatus: (a) => `Статус сотрудника ${a.login}: ${a.status}`,
  savePolicy: () => 'Политики изменены',
  resetPolicy: () => 'Политики сброшены к стандартным',
  importFiles: (a, r) => `Импорт файлов (${(a.files || []).map((f) => f.name).join(', ').slice(0, 200)}): +${r.added} событий`,
  addFingerprint: (a, r) => `Добавлен эталон «${r.name}»`,
  deleteFingerprint: (a) => `Удалён эталон ${a.id}`,
  addDbPrint: (a, r) => `Добавлена защищаемая база «${r.name}» (${r.rows} строк)`,
  deleteDbPrint: (a) => `Удалена защищаемая база ${a.id}`,
  watermarkCreate: (a, r) => `Созданы помеченные копии «${a.docName || ''}» для: ${r.copies.map((c) => c.recipient).join(', ')}`,
  watermarkDecode: (a, r) => `Проверка меток: ${[...r.zeroWidth, ...r.homoglyph].map((x) => x.record ? x.record.recipient : 'код ' + x.code).join(', ') || 'не найдено'}`,
  exportReport: () => 'Выгружен HTML-отчёт',
  exportData: (a) => `Выгружена резервная копия данных${a && a.password ? ' (зашифрована паролем)' : ' (БЕЗ шифрования)'}`,
  saveImapSettings: (a) => `Настройки IMAP: ${a.settings && a.settings.user}@${a.settings && a.settings.host}`,
  imapSync: (a, r) => `Синхронизация IMAP: получено ${r.fetched}, новых событий ${r.added}`,
  saveDirectorySettings: (a) => `Настройки каталога: ${(a.settings || {}).mode || ''} ${(a.settings || {}).url || ''} ${(a.settings || {}).baseDn || ''}`.trim(),
  saveOcrSettings: (a) => `Настройки OCR: ${(a.settings || {}).enabled === false ? 'выключено' : 'включено'}${(a.settings || {}).langs ? ', языки ' + a.settings.langs : ''}`,
  directorySync: (a, r) => `Синхронизация каталога: записей ${r.entries}, добавлено ${r.added}, обновлено ${r.updated}, уволено ${r.dismissed}`,
  // v0.6.0 — безопасность и обновления (пароли в журнал не попадают)
  saveUser: (a, r) => `${r.created ? 'Создан' : 'Изменён'} пользователь ${r.user.login} (${r.user.roleLabel}${r.user.windows ? ', Windows: ' + r.user.windows : ''}${r.user.disabled ? ', отключён' : ''})${(a.user || {}).password ? ', задан пароль' : ''}`,
  deleteUser: (a) => `Удалён пользователь ${a.login}`,
  setSetupStep: (a) => `Чек-лист внедрения: шаг «${a.id}» ${a.done ? 'отмечен выполненным' : 'снята отметка'}`,
  disableLogin: (a, r) => `Вход ОТКЛЮЧЁН: удалены все пользователи Watch-Hub (${r.removed}), программа открывается без пароля`,
  changePassword: () => 'Пользователь сменил свой пароль',
  saveSecurity: (a) => `Параметры безопасности: ${JSON.stringify(a.settings || {})}`,
  enableEncryption: (a, r) => `Включено шифрование хранилища (ключ ${r.keyId}, защита ключа: ${r.protector})${(r.removedPlainFiles || []).length ? '; удалены открытые копии: ' + r.removedPlainFiles.map((f) => path.basename(f)).join(', ') : ''}`,
  disableEncryption: () => 'Шифрование хранилища ВЫКЛЮЧЕНО',
  changeRecoveryPassword: () => 'Изменён пароль восстановления ключа шифрования',
  importBackup: (a, r) => `Восстановление из резервной копии: событий ${r.events}, сотрудников ${r.employees}${r.encrypted ? ' (зашифрованная копия)' : ''}`,
  saveUpdateSettings: (a) => `Настройки обновлений: ${(a.settings || {}).source || ''} ${(a.settings || {}).repo || (a.settings || {}).url || (a.settings || {}).folder || ''}`.trim(),
  updateDownload: (a, r) => `Загружено обновление ${path.basename(r.file)} (SHA-512 проверен)`,
  updateInstall: (a, r) => `Запущена установка обновления ${r.version}: ${r.signature}`,
};

const STATUSES = ['new', 'in_review', 'confirmed', 'false_positive'];

/** Справочные документы, доступные в программе (лежат в resources\\docs установленной программы). */
const HELP_DOCS = { DEPLOYMENT: 'DEPLOYMENT.md', GUIDE: 'GUIDE.md', FAQ: 'FAQ.md', DATA_FORMAT: 'DATA_FORMAT.md', LEGAL: 'LEGAL.md', DETECTION_MECHANISMS: 'DETECTION_MECHANISMS.md' };

function createApi(dataDir, options = {}) {
  const store = openStore(dataDir, { backend: options.storage, protector: options.protector });
  const secrets = options.secrets || plainSecrets;
  const osAccount = options.osAccount !== undefined ? options.osAccount : currentOsAccount();
  const actor = options.actor || osAccount || 'unknown';
  const appVersion = options.appVersion || APP_VERSION;
  // Контекст вызова (пользователь сеанса) для журнала — переживает await внутри методов
  const als = new AsyncLocalStorage();
  const ctxActor = () => { const c = als.getStore(); return (c && c.actor) || actor; };
  const ctxToken = () => { const c = als.getStore(); return c ? c.token : null; };
  const ctxSession = () => { const c = als.getStore(); return c ? c.session : null; };
  const auth = new authLib.Auth({ getData: () => store.data, save: () => store.save(), osAccount, allowOsLogin: options.allowOsLogin !== false, now: options.now });
  const updater = new Updater({
    currentVersion: appVersion, downloadDir: path.join(dataDir, 'updates'), fetch: options.fetch,
    execFile: options.updateExecFile || (process.platform === 'win32' ? require('child_process').execFile : null), currentExe: options.currentExe,
  });
  let pendingUpdate = null; // результат последней проверки (с location) — для загрузки
  let downloadedUpdate = null;
  let unlockFailures = 0;
  let syncing = false;
  let cache = null;
  const ocr = options.ocr || new ocrLib.OcrService({ dataDir, log: (m) => console.error(m) });
  const samplesDir = options.samplesDir || [process.resourcesPath && path.join(process.resourcesPath, 'samples'), path.join(__dirname, '..', '..', 'samples')]
    .find((p) => p && fs.existsSync(p));
  const ocrSettings = () => ({ ...ocrLib.DEFAULT_OCR, ...(d().connectors.ocr || {}) });
  /** OCR вложений с _raw; результат кратко пишется в connectors.ocr.lastResult. */
  const runOcr = async (events, label) => {
    const st = await ocrLib.processPendingOcr(events, ocr, ocrSettings());
    if (st.candidates) d().connectors.ocr.lastResult = { at: new Date().toISOString(), source: label, ...st };
    return st;
  };
  const ocrStatLine = (st) => (st.candidates ? `OCR: вложений-изображений/сканов ${st.candidates}, распознано ${st.recognized} (страниц ${st.images}, символов ${st.chars}, ${(st.ms / 1000).toFixed(1)} с)` +
    `${st.skipped ? `, пропущено ${st.skipped}` : ''}${st.failed ? `, ошибок ${st.failed}: ${st.errors.join('; ')}` : ''}` +
    `${!ocrSettings().enabled ? ' — OCR выключен в «Коннекторах»' : !ocr.available(ocrSettings().langs) ? ' — движок OCR недоступен' : ''}` : '');
  /** Текст файла с OCR-резервом для изображений и PDF-сканов. */
  const extractWithOcr = async (name, buf) => {
    const ex = extractText(name, buf);
    const s = ocrSettings();
    if (!ocrLib.needsOcr(name, buf, ex, { ...s, minBytes: 0 }) || !s.enabled || !ocr.available(s.langs)) {
      if (!ex.supported && ocrLib.isImageName(name)) ex.error = s.enabled ? 'движок OCR недоступен' : 'OCR выключен в «Коннекторах»';
      return ex;
    }
    const r = await ocrLib.ocrFile(ocr, name, buf, s);
    return { ...ex, text: [ex.text, r.text].filter(Boolean).join('\n'), supported: true, ocr: true, ocrConfidence: r.confidence, ocrImages: r.images, ocrMs: r.ms };
  };
  // Кеш поканального анализа событий (инкрементальный режим): переживает invalidate(),
  // сбрасывается движком сам при смене подписи (политика, справочники, эталоны, базы).
  const acache = { sig: null, map: new Map(), dirty: new Map() };
  const invalidate = () => { cache = null; };
  const result = () => {
    if (!cache) {
      const sig = engine.analysisSignature(store.data);
      if (acache.sig !== sig) { acache.sig = sig; acache.map = store.loadAnalysis(sig); acache.dirty = new Map(); }
      cache = engine.run(store.data, { cache: acache });
      // События, ушедшие в архив (окно анализа), не держим в кеше памяти — их анализ остаётся в БД
      if (acache.map.size > store.data.events.length + 2000) {
        const live = new Set(store.data.events.map((e) => e.id));
        for (const k of acache.map.keys()) if (!live.has(k)) acache.map.delete(k);
      }
      if (acache.dirty.size) {
        try { store.saveAnalysis(acache.sig, acache.dirty); } catch (e) { console.error('Кеш анализа не сохранён:', e.message); }
        acache.dirty = new Map();
      }
    }
    return cache;
  };
  const d = () => store.data;

  const SEV_RU = { critical: 'Критический', high: 'Высокий', medium: 'Средний', low: 'Низкий', none: '—' };
  const STATUS_RU = { new: 'Новый', in_review: 'На проверке', confirmed: 'Подтверждён', false_positive: 'Ложное срабатывание' };
  const CH_RU = { email: 'Почта', messenger: 'Мессенджер', web: 'Веб', cloud: 'Облако', usb: 'USB', print: 'Печать', file: 'Файлы', logon: 'Вход', phone: 'Телефон' };
  const EMP_RU = { active: 'Работает', notice: 'Увольняется', dismissal: 'Уволен', probation: 'Испытательный срок' };
  const empOf = (login) => d().employees.find((e) => e.login === login) || {};

  /** Таблица для выгрузки (tabular.js). */
  function buildTable(kind, f) {
    if (kind === 'incidents') {
      const items = api.listIncidents({ ...f, limit: 1e7 }).items;
      return { name: 'Инциденты', columns: [
        { key: 'ts', title: 'Время', width: 17 }, { key: 'user', title: 'Логин', width: 12 }, { key: 'name', title: 'Сотрудник', width: 24 },
        { key: 'department', title: 'Отдел', width: 16 }, { key: 'channel', title: 'Канал', width: 10 }, { key: 'rule', title: 'Правило', width: 20 },
        { key: 'title', title: 'Инцидент', width: 40 }, { key: 'details', title: 'Детали', width: 60 }, { key: 'severity', title: 'Уровень', width: 12 },
        { key: 'status', title: 'Статус', width: 16 }, { key: 'comment', title: 'Комментарий', width: 30 }, { key: 'categories', title: 'Категории', width: 30 }, { key: 'id', title: 'ID', width: 10 }],
      rows: items.map((i) => ({ ...i, name: empOf(i.user).name, department: empOf(i.user).department, channel: CH_RU[i.channel] || i.channel, severity: SEV_RU[i.severity], status: STATUS_RU[i.status] })) };
    }
    if (kind === 'risks') {
      return { name: 'Риски сотрудников', columns: [
        { key: 'user', title: 'Логин', width: 12 }, { key: 'name', title: 'Сотрудник', width: 24 }, { key: 'department', title: 'Отдел', width: 16 },
        { key: 'position', title: 'Должность', width: 22 }, { key: 'status', title: 'Статус', width: 14 }, { key: 'score', title: 'Риск', type: 'number', width: 7 },
        { key: 'level', title: 'Уровень', width: 12 }, { key: 'incidents', title: 'Инцидентов', type: 'number', width: 10 }, { key: 'findings', title: 'Паттернов', type: 'number', width: 10 },
        { key: 'anomalies', title: 'Аномалий', type: 'number', width: 10 }, { key: 'groups', title: 'Группы риска', width: 40 }, { key: 'factors', title: 'Основные факторы', width: 80 }],
      rows: api.listRisks().filter((r) => !f.minScore || r.score >= Number(f.minScore)).map((r) => ({ ...r, status: EMP_RU[r.status] || r.status, level: SEV_RU[r.level],
        groups: (r.riskGroups || []).map((g) => `${g.name} (${g.weight})`).join('; '),
        factors: (r.topFactors || []).map((x) => `${x.text}${x.count > 1 ? ' ×' + x.count : ''}`).join('; ') })) };
    }
    if (kind === 'findings') {
      return { name: 'Сговоры и КИ', columns: [
        { key: 'type', title: 'Тип', width: 16 }, { key: 'title', title: 'Находка', width: 44 }, { key: 'users', title: 'Сотрудники', width: 24 },
        { key: 'details', title: 'Детали', width: 80 }, { key: 'severity', title: 'Уровень', width: 12 }, { key: 'status', title: 'Статус', width: 16 },
        { key: 'comment', title: 'Комментарий', width: 30 }, { key: 'id', title: 'ID', width: 10 }],
      rows: result().findings.map((x) => ({ ...x, severity: SEV_RU[x.severity], status: STATUS_RU[x.status] })) };
    }
    if (kind === 'anomalies') {
      return { name: 'Поведение', columns: [
        { key: 'day', title: 'День', width: 11 }, { key: 'user', title: 'Логин', width: 12 }, { key: 'name', title: 'Сотрудник', width: 24 },
        { key: 'type', title: 'Вид', width: 10 }, { key: 'metricName', title: 'Метрика', width: 26 }, { key: 'value', title: 'Значение', type: 'number', width: 10 },
        { key: 'baseline', title: 'Норма', type: 'number', width: 10 }, { key: 'severity', title: 'Уровень', width: 12 }, { key: 'title', title: 'Описание', width: 60 }],
      rows: result().anomalies.filter((a) => !f.user || a.user === f.user).map((a) => ({ ...a, name: empOf(a.user).name, severity: SEV_RU[a.severity] })) };
    }
    if (kind === 'events') {
      const rows = [];
      let cursor = null;
      do {
        const r = api.queryEvents({ ...f, cursor, limit: 5000 });
        rows.push(...r.items);
        cursor = r.nextCursor;
      } while (cursor && rows.length < 100000);
      return { name: 'Хронология', columns: [
        { key: 'ts', title: 'Время', width: 17 }, { key: 'user', title: 'Логин', width: 12 }, { key: 'name', title: 'Сотрудник', width: 22 },
        { key: 'channel', title: 'Канал', width: 10 }, { key: 'action', title: 'Действие', width: 10 }, { key: 'direction', title: 'Направление', width: 12 },
        { key: 'from', title: 'От', width: 24 }, { key: 'to', title: 'Кому', width: 30 }, { key: 'subject', title: 'Тема', width: 30 },
        { key: 'target', title: 'Ресурс / файл / устройство', width: 34 }, { key: 'attachments', title: 'Вложения', width: 30 },
        { key: 'bytes', title: 'Байт', type: 'number', width: 12 }, { key: 'incidentTitles', title: 'Инциденты', width: 44 }, { key: 'maxSeverity', title: 'Уровень', width: 12 },
        { key: 'archivedRu', title: 'Архив', width: 7 }, { key: 'id', title: 'ID события', width: 12 }],
      rows: rows.map((e) => ({ ...e, name: empOf(e.user).name, channel: CH_RU[e.channel] || e.channel, direction: e.inbound ? 'входящее' : e.external ? 'наружу' : '',
        to: e.to, target: e.url || e.path || e.device || '', attachments: (e.attachments || []).map((a) => a.name),
        incidentTitles: e.incidents.map((i) => i.title).join('; '), maxSeverity: SEV_RU[e.maxSeverity] || '', archivedRu: e.archived ? 'да' : '' })) };
    }
    throw new Error('Неизвестная таблица: ' + kind);
  }

  const api = {
    // =====================================================================
    // Справка (v0.7.2): документы из docs/ и чек-лист внедрения

    /** Текст справочного документа (Markdown). Публичный метод: это руководство, секретов в нём нет. */
    getDoc({ name = 'GUIDE' } = {}) {
      const file = HELP_DOCS[name];
      if (!file) throw new Error('Неизвестный справочный документ: ' + name);
      const dirs = [options.docsDir, path.join(__dirname, '..', '..', 'docs')].filter(Boolean);
      for (const dir of dirs) {
        const f = path.join(dir, file);
        if (fs.existsSync(f)) return { name, file, text: fs.readFileSync(f, 'utf8') };
      }
      throw new Error(`Справочный файл ${file} не найден (ожидался в ${dirs.join(' или ')}). Переустановите программу.`);
    },

    /**
     * Чек-лист внедрения: шаги по порядку, для каждого — выполнен ли (определяется по данным), текущее состояние,
     * что сделать, ссылка на раздел руководства и экран программы. Шаги с manual: true отмечаются вручную (setSetupStep).
     */
    getSetupChecklist() {
      const x = d();
      const pol = x.policy || {};
      const def = defaultPolicy();
      const manual = ((x.setup || {}).manual) || {};
      const domains = (pol.companyDomains || []).filter(Boolean);
      // Демо-набор помечает название «(демо)»; домен watchco.by — пример и в политике по умолчанию
      const isDemo = /\(демо\)/i.test(pol.companyName || '');
      const exampleDomain = domains.includes('watchco.by');
      const channels = {};
      for (const e of x.events) channels[e.channel] = (channels[e.channel] || 0) + 1;
      const total = store.windowInfo ? store.windowInfo().total : x.events.length;
      const admins = auth.users.filter((u) => !u.disabled && u.role === 'admin').length;
      const enc = store.encryptionInfo();
      const imap = (x.connectors || {}).imap || {};
      const dir = (x.connectors || {}).directory || {};
      const lastBackup = (x.audit || []).filter((a) => a.action === 'exportData').map((a) => a.ts).sort().pop() || null;
      const backupAgeDays = lastBackup ? Math.floor((Date.now() - new Date(lastBackup).getTime()) / 864e5) : null;
      const verdicts = Object.values(x.incidentStatus || {}).filter((s) => s && s.status && s.status !== 'new').length;
      const defCompetitors = JSON.stringify(def.competitors.map((c) => c.name));
      const n = (v) => Number(v || 0).toLocaleString('ru-RU');
      const demoNote = isDemo ? 'Сейчас загружены демо-данные — шаг засчитывается только на реальных данных.' : '';
      const steps = [
        { id: 'legal', group: 'Подготовка', title: 'Правовая подготовка', manual: true, guide: '2.1',
          done: !!manual.legal, state: manual.legal ? `Отмечено: ${String(manual.legal).slice(0, 10)}` : 'Отмечается вручную после выполнения',
          how: ['Введите режим коммерческой тайны: перечень сведений, порядок доступа, грифы (Закон № 16-З).',
            'Оформите обработку персональных данных работников: основание, политика, ответственный (Закон № 99-З).',
            'Утвердите локальный акт о контроле корпоративной почты, интернета и носителей и ознакомьте с ним работников под подпись.',
            'Согласуйте с юристом перечень контролируемых каналов: только корпоративные ресурсы.'] },
        { id: 'org', group: 'Подготовка', title: 'Ответственные и регламент', manual: true, guide: '2.2',
          done: !!manual.org, state: manual.org ? `Отмечено: ${String(manual.org).slice(0, 10)}` : 'Отмечается вручную после выполнения',
          how: ['Назначьте двух администраторов Watch-Hub (основного и резервного), аналитиков и, если нужно, аудитора.',
            'Решите, где хранится пароль восстановления шифрования (сейф, запечатанный конверт).',
            'Утвердите срок хранения данных и порядок разбора инцидентов: кто, в какие сроки, как оформляется результат.',
            'Подготовьте списки: корпоративные домены, конкуренты, эталонные конфиденциальные документы.'] },
        { id: 'admins', group: 'Безопасность', title: 'Вход по паролю: два администратора', guide: '7.1', go: 'admin',
          done: admins >= 1, warn: admins === 1 ? 'Рекомендуется второй администратор: сброса пароля нет.' : '',
          state: auth.open ? 'Вход не настроен: программу откроет любой, кто вошёл в Windows' : `Администраторов: ${admins}, всего пользователей: ${auth.users.length}`,
          how: ['«Администрирование» → «Первый администратор»: логин, имя, пароль (от 8 символов, буквы и цифры) → «Сохранить».',
            'Создайте второго администратора и пользователей-аналитиков с временными паролями и флажком «сменить при первом входе».',
            'Проверьте «Вход и сеансы»: тайм-аут простоя, блокировка после неудачных попыток.'] },
        { id: 'encryption', group: 'Безопасность', title: 'Шифрование хранилища', guide: '7.5', go: 'admin',
          done: !!enc.enabled, state: enc.enabled ? `Включено (защита ключа: ${enc.protector || 'есть'})` : enc.supported === false ? 'Недоступно в этом режиме хранилища' : 'Выключено: база читается любым, кто получит файл',
          how: ['«Администрирование» → «Шифрование хранилища» → пароль восстановления дважды → «Зашифровать хранилище».',
            'Запишите пароль восстановления и уберите в сейф — без него базу не перенести на другой компьютер.'] },
        { id: 'orgPolicy', group: 'Политики', title: 'Организация: название, домены, рабочее время', guide: '8.1', go: 'policies',
          done: !isDemo && !exampleDomain && domains.length > 0 && (pol.companyName || '') !== def.companyName,
          state: `${pol.companyName || '—'}; домены: ${domains.join(', ') || 'не указаны'}. ${isDemo ? 'Это значения демо-набора — замените своими.' : exampleDomain ? 'watchco.by — пример, замените доменами своей организации.' : ''}`.trim(),
          how: ['«Политики» → «Организация»: название компании.',
            'Все корпоративные почтовые домены (включая старые и дочерних компаний) — иначе внутренняя переписка будет считаться внешней.',
            'Рабочее время и выходные — по ним определяются действия «в нерабочее время».'] },
        { id: 'competitors', group: 'Политики', title: 'Конкуренты', guide: '8.2', go: 'policies',
          done: !isDemo && JSON.stringify((pol.competitors || []).map((c) => c.name)) !== defCompetitors && (pol.competitors || []).length > 0,
          state: `В списке: ${(pol.competitors || []).length}${isDemo ? ' (демо)' : JSON.stringify((pol.competitors || []).map((c) => c.name)) === defCompetitors ? ' — только пример по умолчанию' : ''}`,
          how: ['«Политики» → «Конкуренты»: название, домены почты и сайтов, ключевые слова (бренды, фамилии руководителей).',
            'Проверьте списки личных почтовых доменов, облаков и сайтов поиска работы в «Каналы и ресурсы».'] },
        { id: 'protected', group: 'Политики', title: 'Эталонные документы и защищаемые базы', guide: '8.8', go: 'policies',
          done: !isDemo && (x.fingerprints.length + (x.dbPrints || []).length) > 0,
          state: `Эталонов: ${x.fingerprints.length}, защищаемых баз: ${(x.dbPrints || []).length}${isDemo ? ' (демо)' : ''}`,
          how: ['«Политики» → «Эталонные документы»: загрузите прайс, себестоимость, договоры, технологию — найдутся их копии и фрагменты.',
            '«Защищаемые базы данных»: выгрузка клиентской базы в CSV — найдутся письма с записями из неё (хранятся только хеши).',
            'Добавьте honeytoken\'ы — вымышленные записи в базе клиентов; их появление где-либо почти наверняка означает утечку.'] },
        { id: 'employees', group: 'Источники данных', title: 'Справочник сотрудников', guide: '9.1', go: 'connectors',
          done: !isDemo && x.employees.length > 0,
          state: `Сотрудников: ${n(x.employees.length)}${dir.lastSync ? `, последняя синхронизация с AD: ${String(dir.lastSync).replace('T', ' ').slice(0, 16)}` : ''}${isDemo ? ' (демо)' : ''}`,
          how: ['«Коннекторы» → «Справочник сотрудников: Active Directory / LDAP» → режим → базовый DN → «Проверить» → «Синхронизировать» → автосинхронизация 12 ч.',
            'Без AD: «Данные» → «Шаблоны CSV» → «Сотрудники», заполнить и импортировать (или выгрузка из 1С:ЗУП в Excel).',
            'Дополните личные адреса, IP и имена компьютеров сотрудников — по ним привязываются события.'] },
        { id: 'mail', group: 'Источники данных', title: 'Почта: журналирующий ящик', guide: '9.2', go: 'connectors',
          done: !isDemo && ((!!imap.host && !!imap.lastSync && !(imap.lastResult || {}).error) || (channels.email || 0) > 0),
          state: imap.host ? `IMAP ${imap.host}${imap.lastSync ? `, синхронизация ${String(imap.lastSync).replace('T', ' ').slice(0, 16)}` : ', ещё не синхронизировался'}${(imap.lastResult || {}).error ? ' — ошибка: ' + imap.lastResult.error : ''}` : `IMAP не настроен; писем в базе: ${n(channels.email)}${isDemo ? ' (демо)' : ''}`,
          how: ['Администратор почты: ящик journal@, правило журналирования (Exchange) или скрытой копии, включить IMAP.',
            '«Коннекторы» → «Почта: журналирующий ящик (IMAP)» → сервер, порт 993, логин и пароль → «Проверить подключение».',
            '«Синхронизировать сейчас», затем «Автосинхронизация, мин» = 15.'] },
        { id: 'winlogs', group: 'Источники данных', title: 'Журналы Windows: USB, печать, файлы', guide: '9.3', go: 'data', optional: true,
          done: !isDemo && ((channels.usb || 0) + (channels.print || 0) + (channels.file || 0) + (channels.logon || 0)) > 0,
          state: `USB: ${n(channels.usb)}, печать: ${n(channels.print)}, файлы: ${n(channels.file)}, входы: ${n(channels.logon)}${isDemo ? ' (демо)' : ''}`,
          how: ['GPO: включить аудит съёмных носителей и доступа к файлам, журнал PrintService/Operational, SACL на важные папки.',
            'Назначенное задание на ПК сотрудников: collector\\Collect-WatchHubEvents.ps1 раз в день в сетевую папку.',
            '«Данные» → импорт файлов из сетевой папки (повторный импорт безопасен).'] },
        { id: 'proxy', group: 'Источники данных', title: 'Журналы прокси / NGFW', guide: '9.4', go: 'data', optional: true,
          done: !isDemo && (channels.web || 0) + (channels.cloud || 0) > 0,
          state: `Веб-событий: ${n((channels.web || 0) + (channels.cloud || 0))}${isDemo ? ' (демо)' : ''}`,
          how: ['Настройте ротацию журналов прокси (Squid, IIS/TMG, Apache/nginx) в сетевую папку.',
            '«Данные» → перетащите файлы .log — формат определится автоматически; пользователь — из журнала или по IP сотрудника.'] },
        { id: 'onec', group: 'Источники данных', title: '1С: контрагенты и закупки', guide: '9.5', go: 'data', optional: true,
          done: !isDemo && (x.deals.length + x.counterparties.length) > 0,
          state: `Контрагентов: ${n(x.counterparties.length)}, сделок: ${n(x.deals.length)}${isDemo ? ' (демо)' : ''}`,
          how: ['Из 1С сохраните в Excel (.xlsx): «Контрагенты», отчёт по закупкам / поступлениям.',
            '«Данные» → перетащите файлы: колонки распознаются по названиям. Подойдёт и обмен CommerceML.',
            'Заполните у сотрудников родственников и личные телефоны — для поиска конфликта интересов.'] },
        { id: 'realData', group: 'Запуск', title: 'Первый анализ на реальных данных', guide: '10', go: 'dashboard',
          done: !isDemo && total > 0,
          state: isDemo ? demoNote : `Событий в базе: ${n(total)}`,
          how: ['Если загружались демо-данные: «Данные» → «Очистить данные», затем проверьте «Политики» → «Организация».',
            'Загрузите справочник, затем события. Откройте «Обзор», «Инциденты», «Риски сотрудников».'] },
        { id: 'verdicts', group: 'Запуск', title: 'Разбор инцидентов и настройка политик', guide: '10.2', go: 'incidents',
          done: !isDemo && verdicts > 0,
          state: `Вынесено вердиктов: ${n(verdicts)}`,
          how: ['Первые 1–2 недели: разберите критические и высокие инциденты, ставьте «Подтверждён» или «Ложное срабатывание» с комментарием.',
            'По ложным срабатываниям правьте «Политики»: домены, облака, словари, пороги.',
            'Отметьте увольняющихся сотрудников (карточка → статус) — это важный фактор риска.'] },
        { id: 'backup', group: 'Запуск', title: 'Резервная копия', guide: '12.1', go: 'admin',
          done: backupAgeDays != null && backupAgeDays <= 30,
          warn: backupAgeDays != null && backupAgeDays > 7 && backupAgeDays <= 30 ? 'Рекомендуется раз в неделю.' : '',
          state: lastBackup ? `Последняя: ${String(lastBackup).replace('T', ' ').slice(0, 16)} (${backupAgeDays} дн. назад)` : 'Не делалась',
          how: ['«Администрирование» → «Резервная копия» → пароль копии → «Выгрузить».',
            'Храните файл .whbak на другом носителе; делайте копию раз в неделю.'] },
        { id: 'updates', group: 'Запуск', title: 'Источник обновлений', guide: '12.2', go: 'admin', optional: true,
          done: ((x.update || {}).source || 'off') !== 'off',
          state: ((x.update || {}).source || 'off') === 'off' ? 'Выключено: обновление — вручную, установкой поверх' : `Источник: ${x.update.source}`,
          how: ['«Администрирование» → «Обновления» → GitHub Releases, внутренний веб-сервер или сетевая папка → «Сохранить» → «Проверить».',
            'В закрытом контуре — сетевая папка, куда администратор кладёт проверенный установщик и latest.yml.'] },
      ];
      const required = steps.filter((s) => !s.optional);
      return { steps, isDemo, done: required.filter((s) => s.done).length, total: required.length, optionalDone: steps.filter((s) => s.optional && s.done).length, optionalTotal: steps.filter((s) => s.optional).length };
    },

    /** Ручная отметка шага чек-листа (правовая подготовка, регламент). */
    setSetupStep({ id, done } = {}) {
      if (!['legal', 'org'].includes(id)) throw new Error('Этот шаг определяется автоматически');
      const x = d();
      x.setup = x.setup || { manual: {} };
      x.setup.manual = x.setup.manual || {};
      if (done) x.setup.manual[id] = new Date().toISOString(); else delete x.setup.manual[id];
      store.save();
      return { ok: true, id, done: !!done };
    },

    getState() {
      const x = d();
      return {
        companyName: x.policy.companyName,
        window: store.windowInfo ? store.windowInfo() : null,
        counts: { events: x.events.length, employees: x.employees.length, counterparties: x.counterparties.length, deals: x.deals.length, fingerprints: x.fingerprints.length, dbPrints: (x.dbPrints || []).length, watermarks: x.watermarks.length },
        dataFile: store.file,
        storage: store.info(),
        updatedAt: (x.meta || {}).updatedAt,
      };
    },

    loadDemo() {
      // Политика — демонстрационная; остальные настройки (пользователи, безопасность, обновления, окно) сохраняются
      const keep = Object.fromEntries(SETTINGS_KEYS.filter((k) => k !== 'policy').map((k) => [k, d()[k]]));
      store.replace({ ...generateDemo(), ...keep });
      acache.sig = null; // события заменены целиком
      invalidate();
      return api.getState();
    },

    clearData() {
      store.clear();
      acache.sig = null;
      invalidate();
      return api.getState();
    },

    getDashboard() {
      const r = result();
      const byDay = {};
      for (const i of r.incidents) { const k = dayKey(i.ts); byDay[k] = byDay[k] || { low: 0, medium: 0, high: 0, critical: 0 }; byDay[k][i.severity]++; }
      return {
        stats: r.stats,
        topRisks: r.risks.filter((x) => x.score > 0).slice(0, 10),
        recentCritical: r.incidents.filter((i) => ['critical', 'high'].includes(i.severity) && i.status !== 'false_positive').slice(0, 10),
        findings: r.findings.slice(0, 10),
        groups: r.groups,
        incidentsByDay: Object.entries(byDay).sort(([a], [b]) => a.localeCompare(b)).map(([day, v]) => ({ day, ...v })),
        riskDistribution: ['critical', 'high', 'medium', 'low', 'none'].map((lvl) => ({ level: lvl, count: r.risks.filter((x) => x.level === lvl).length })),
      };
    },

    listIncidents({ severity, status, user, rule, q, limit = 200, offset = 0 } = {}) {
      const SEV = { critical: 0, high: 1, medium: 2, low: 3 };
      let list = result().incidents.slice().sort((a, b) => (SEV[a.severity] - SEV[b.severity]) || String(b.ts).localeCompare(String(a.ts)));
      if (severity) list = list.filter((i) => i.severity === severity);
      if (status) list = list.filter((i) => i.status === status);
      if (user) list = list.filter((i) => i.user === user);
      if (rule) list = list.filter((i) => i.rule === rule);
      if (q) { const qq = String(q).toLowerCase(); list = list.filter((i) => (i.title + ' ' + i.details + ' ' + i.user).toLowerCase().includes(qq)); }
      return { total: list.length, items: list.slice(offset, offset + limit), rules: Object.keys(result().stats.byRule) };
    },

    getIncident({ id }) {
      const r = result();
      const inc = r.incidents.find((i) => i.id === id);
      if (!inc) throw new Error('Инцидент не найден');
      const it = r.items.find((x) => x.ev.id === inc.eventId);
      return { incident: inc, event: it ? it.ev : null, analysis: it ? { ...it.res, incidents: undefined } : null, related: r.incidents.filter((i) => i.eventId === inc.eventId && i.id !== id) };
    },

    setStatus({ id, status, comment }) {
      if (!STATUSES.includes(status)) throw new Error('Недопустимый статус');
      d().incidentStatus[id] = { status, comment: comment || '', updatedAt: new Date().toISOString() };
      store.save();
      invalidate();
      return { ok: true };
    },

    listFindings() {
      const r = result();
      return { findings: r.findings, groups: r.groups, anomalies: r.anomalies };
    },

    listRisks() {
      return result().risks;
    },

    getEmployee({ login }) {
      const r = result();
      const emp = d().employees.find((e) => e.login === login) || { login, name: login };
      const risk = r.risks.find((x) => x.user === login);
      const items = r.items.filter((x) => x.ev.user === login);
      const daily = {};
      for (const { ev, res } of items) {
        const k = dayKey(ev.ts);
        daily[k] = daily[k] || { day: k, total: 0, external: 0, afterHours: 0, risky: 0 };
        daily[k].total++;
        if (res.recipients.some((x) => x.kind !== 'internal')) daily[k].external++;
        if (res.afterHours) daily[k].afterHours++;
        if (res.incidents.length) daily[k].risky++;
      }
      const contacts = {};
      for (const { res } of items) for (const rc of (res.inbound ? (res.sender ? [res.sender] : []) : res.recipients)) {
        const key = rc.user || rc.addr;
        contacts[key] = contacts[key] || { id: key, kind: rc.kind, count: 0 };
        contacts[key].count++;
      }
      return {
        employee: emp,
        risk,
        incidents: r.incidents.filter((i) => i.user === login),
        findings: r.findings.filter((f) => f.users.includes(login)),
        anomalies: r.anomalies.filter((a) => a.user === login),
        daily: Object.values(daily).sort((a, b) => a.day.localeCompare(b.day)),
        contacts: Object.values(contacts).sort((a, b) => b.count - a.count).slice(0, 15),
        channels: items.reduce((o, { ev }) => { o[ev.channel] = (o[ev.channel] || 0) + 1; return o; }, {}),
      };
    },

    setEmployeeStatus({ login, status }) {
      const e = d().employees.find((x) => x.login === login);
      if (!e) throw new Error('Сотрудник не найден');
      e.status = status;
      store.save();
      invalidate();
      return { ok: true };
    },

    getGraph({ onlySuspicious = false, minCount = 1 } = {}) {
      const r = result();
      const risky = new Map(r.risks.map((x) => [x.user, x.score]));
      const findingUsers = new Set(r.findings.flatMap((f) => f.users));
      let edges = r.graph.edges.filter((e) => e.count >= minCount);
      if (onlySuspicious) {
        edges = edges.filter((e) => e.relay || e.suspicious || e.night || e.sensitive || e.conspiracy ||
          (findingUsers.has(e.source) && findingUsers.has(e.target)) ||
          ['competitor', 'personal'].includes((r.graph.nodes.find((n) => n.id === e.target) || {}).kind) && (risky.get(e.source) || 0) >= 25);
      }
      const ids = new Set(edges.flatMap((e) => [e.source, e.target]));
      const nodes = r.graph.nodes.filter((n) => ids.has(n.id)).map((n) => ({ ...n, risk: risky.get(n.id) || 0 }));
      return { nodes, edges, groups: r.groups, communities: r.graph.communities || [], modularity: r.graph.modularity || 0 };
    },

    getPolicy() { return d().policy; },

    savePolicy({ policy }) {
      if (!policy || typeof policy !== 'object') throw new Error('Пустая политика');
      d().policy = { ...defaultPolicy(), ...policy };
      store.save();
      invalidate();
      return { ok: true };
    },

    resetPolicy() {
      d().policy = defaultPolicy();
      store.save();
      invalidate();
      return d().policy;
    },

    testText({ text }) {
      return { analysis: analyzeText(text, d().policy), fingerprints: matchFingerprints(text, d().fingerprints, 0.05), dbMatches: matchDbPrints(text, d().dbPrints || [], 1) };
    },

    async importFiles({ files }) {
      const res = importFiles(files || [], d().policy);
      let ocrStats = null;
      try { ocrStats = await runOcr(res.events, 'импорт'); } finally { ocrLib.dropPending(res.events); }
      if (ocrStats && ocrStats.candidates) res.stats.push(ocrStatLine(ocrStats));
      const x = d();
      const ids = new Set(x.events.map((e) => e.id));
      let added = 0;
      // store.hasEvent — и события архива (за пределами окна анализа), их нет в памяти
      for (const ev of res.events) if (!ids.has(ev.id) && !store.hasEvent(ev.id)) { x.events.push(ev); ids.add(ev.id); added++; }
      // Справочники: ручные файлы — полная замена полей и статуса; 1С — дополнение (сопоставление по таб. номеру/e-mail/ФИО)
      const manualEmp = res.employees.filter((e) => !e._source);
      const oneCEmp = res.employees.filter((e) => e._source === '1c').map(({ _source, ...e }) => e);
      const empStats = { added: 0, updated: 0, unmatched: [] };
      const acc = (st) => { empStats.added += st.added; empStats.updated += st.updated; empStats.unmatched.push(...st.unmatched); };
      if (manualEmp.length) acc(mergeEmployees(x.employees, manualEmp, { source: 'file', owned: [...new Set(manualEmp.flatMap(Object.keys))], listMode: 'replace', statusAuthoritative: true }));
      if (oneCEmp.length) acc(mergeEmployees(x.employees, oneCEmp, { source: '1c', owned: ['department', 'position', 'tabNumber', 'emails', 'phones', 'address', 'bankAccounts', 'hiredAt', 'name'] }));
      const cpStats = { updated: 0 };
      for (const src of ['file', '1c']) {
        const cps = res.counterparties.filter((c) => (c._source || 'file') === src).map(({ _source, ...c }) => c);
        if (cps.length) cpStats.updated += mergeCounterparties(x.counterparties, cps, src).updated;
      }
      const deals = res.deals.map((dl, i) => ({ id: dl.id || 'DL-' + Date.now() + '-' + i, ...dl }));
      const dr = resolveDeals(deals, x.employees, x.counterparties);
      for (const dl of deals) {
        const i = x.deals.findIndex((a) => a.id === dl.id);
        if (i >= 0) x.deals[i] = { ...x.deals[i], ...dl }; else x.deals.push(dl);
      }
      if (empStats.unmatched.length) res.stats.push(`Не сопоставлены с сотрудниками (нет логина, ФИО/таб. № не найдены): ${empStats.unmatched.slice(0, 10).join(', ')}${empStats.unmatched.length > 10 ? '…' : ''} — сначала синхронизируйте каталог или добавьте колонку «Логин»`);
      if (dr.unresolvedManagers) res.stats.push(`Сделок с неопознанным ответственным: ${dr.unresolvedManagers} (ФИО не совпало со справочником)`);
      if (cpStats.updated) res.stats.push(`Контрагентов дополнено: ${cpStats.updated}`);
      x.events.sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
      store.save();
      invalidate();
      return { added, duplicates: res.events.length - added, employees: res.employees.length - empStats.unmatched.length, counterparties: res.counterparties.length, deals: res.deals.length, errors: res.errors, stats: res.stats, ocr: ocrStats };
    },

    listEmployees() {
      const risks = new Map(result().risks.map((r) => [r.user, r]));
      return d().employees.map((e) => ({ ...e, score: (risks.get(e.login) || {}).score || 0, level: (risks.get(e.login) || {}).level || 'none' }));
    },

    listCounterparties() { return { counterparties: d().counterparties, deals: d().deals }; },

    listFingerprints() { return d().fingerprints.map((f) => ({ id: f.id, name: f.name, category: f.category, createdAt: f.createdAt, words: f.words, shingles: f.hashes.length })); },

    async addFingerprint({ name, base64, text, category }) {
      let body = text;
      if (base64) {
        const ex = await extractWithOcr(name, Buffer.from(base64, 'base64'));
        if (!ex.supported) throw new Error('Формат не поддерживается: используйте txt, docx, xlsx, pptx, odt, html, pdf или изображение (png/jpg — через OCR)' + (ex.error ? ` (${ex.error})` : ''));
        if (ex.encrypted) throw new Error('Документ зашифрован');
        body = ex.text;
      }
      if (!body || body.trim().length < 20) throw new Error('В документе слишком мало текста');
      const fp = makeFingerprint(String(name).replace(/\.[^.]+$/, ''), body, category);
      d().fingerprints.push(fp);
      store.save();
      invalidate();
      return { id: fp.id, name: fp.name, words: fp.words, shingles: fp.hashes.length };
    },

    deleteFingerprint({ id }) {
      d().fingerprints = d().fingerprints.filter((f) => f.id !== id);
      store.save();
      invalidate();
      return { ok: true };
    },

    extractText({ name, base64 }) {
      return extractWithOcr(name, Buffer.from(base64, 'base64'));
    },

    // ---------- OCR ----------
    saveOcrSettings({ settings }) {
      const cur = d().connectors.ocr;
      const s = settings || {};
      const next = { ...cur };
      if (s.enabled !== undefined) next.enabled = !!s.enabled;
      if (s.langs !== undefined) {
        const langs = String(s.langs).split(/[+,\s]+/).filter((l) => /^[a-z_]{3,8}$/.test(l));
        if (!langs.length) throw new Error('Укажите языки OCR, например rus+eng');
        next.langs = langs.join('+');
      }
      for (const k of ['maxImagesPerImport', 'maxPdfPages', 'timeoutSec']) if (s[k] !== undefined && s[k] !== '') next[k] = Math.max(1, Math.round(Number(s[k]) || 1));
      if (s.minKb !== undefined && s.minKb !== '') next.minBytes = Math.max(0, Math.round(Number(s.minKb) * 1024) || 0);
      d().connectors.ocr = next;
      store.save();
      return api.getConnectors();
    },

    /** Проверка OCR: на переданном файле или на встроенном образце scan-sebestoimost.png. */
    async ocrTest({ name, base64 } = {}) {
      const s = ocrSettings();
      if (!ocr.available(s.langs)) throw new Error(`Движок OCR или языковые модели (${s.langs}) недоступны`);
      let buf;
      if (base64) buf = Buffer.from(base64, 'base64');
      else {
        if (!samplesDir) throw new Error('Не найден каталог samples с образцом');
        name = 'scan-sebestoimost.png';
        buf = fs.readFileSync(path.join(samplesDir, name));
      }
      const t0 = Date.now();
      const r = await ocrLib.ocrFile(ocr, name, buf, s);
      if (!r.images) throw new Error('В файле нет изображений для распознавания (поддерживаются png, jpg, bmp, webp, pbm и PDF-сканы JPEG/Flate)');
      const a = analyzeText(r.text, d().policy);
      return { name, text: r.text.slice(0, 5000), chars: r.text.length, confidence: r.confidence, images: r.images, ms: Date.now() - t0,
        categories: Object.values(a.categories).map((c) => c.name), engine: ocr.info(s.langs).engine };
    },

    watermarkCreate({ docName, text, recipients, methods }) {
      if (!text || !recipients || !recipients.length) throw new Error('Нужен текст и хотя бы один получатель');
      const used = new Set(d().watermarks.map((w) => w.code));
      const copies = [];
      for (const rcp of recipients) {
        let code;
        do { code = 1 + Math.floor(Math.random() * 65534); } while (used.has(code));
        used.add(code);
        const m = methods && methods.length ? methods : ['zerowidth', 'homoglyph'];
        const rec = { id: 'W' + code, code, recipient: rcp, docName: docName || 'Документ', methods: m, createdAt: new Date().toISOString(), capacity: watermark.capacity(text) };
        d().watermarks.push(rec);
        copies.push({ ...rec, text: watermark.embed(text, code, m) });
      }
      store.save();
      return { copies, warning: watermark.capacity(text) < 64 ? 'Текст короткий: метод homoglyph может не сработать на фрагментах (нужно ≥64 кодируемых букв)' : null };
    },

    watermarkDecode({ text }) {
      const dec = watermark.decode(text);
      const reg = new Map(d().watermarks.map((w) => [w.code, w]));
      const resolve = (arr) => arr.map((x) => ({ ...x, record: reg.get(x.code) || null }));
      return { zeroWidth: resolve(dec.zeroWidth), homoglyph: resolve(dec.homoglyph) };
    },

    listWatermarks() { return d().watermarks.slice().reverse(); },

    // ---------- Защищаемые базы данных (отпечатки выгрузок) ----------
    listDbPrints() { return (d().dbPrints || []).map((p) => ({ id: p.id, name: p.name, rows: p.rows, columns: p.columns, createdAt: p.createdAt })); },

    addDbPrint({ name, base64, text }) {
      const csv = base64 ? decodeBuffer(Buffer.from(base64, 'base64')) : String(text || '');
      const rows = parseCsv(csv);
      if (rows.length < 3) throw new Error('В CSV меньше 3 строк данных');
      const p = makeDbPrint(String(name || 'База').replace(/\.[^.]+$/, ''), rows);
      d().dbPrints = d().dbPrints || [];
      d().dbPrints.push(p);
      store.save();
      invalidate();
      return { id: p.id, name: p.name, rows: p.rows, columns: p.columns };
    },

    deleteDbPrint({ id }) {
      d().dbPrints = (d().dbPrints || []).filter((p) => p.id !== id);
      store.save();
      invalidate();
      return { ok: true };
    },

    // ---------- Журнал действий аналитика ----------
    listAudit({ limit = 200 } = {}) { return (d().audit || []).slice(-limit).reverse(); },

    // ---------- Коннектор IMAP (журналирующий ящик) ----------
    getConnectors() {
      const strip = (o) => { const c = { ...o, hasPassword: !!o.passwordEnc }; delete c.passwordEnc; return c; };
      const o = ocrSettings();
      return { imap: strip(d().connectors.imap), directory: { ...strip(d().connectors.directory), defaultFilter: directory.DEFAULT_FILTER_AD },
        ocr: { ...o, ...ocr.info(o.langs) }, secretsMode: secrets.mode, syncing, platform: process.platform };
    },

    saveImapSettings({ settings }) {
      const cur = d().connectors.imap;
      const s = settings || {};
      const next = { ...cur };
      for (const k of ['host', 'user', 'mailbox', 'security']) if (s[k] !== undefined) next[k] = String(s[k]).trim();
      for (const k of ['port', 'maxPerSync', 'autoMinutes']) if (s[k] !== undefined && s[k] !== '') next[k] = Math.max(0, Number(s[k]) || 0);
      if (s.rejectUnauthorized !== undefined) next.rejectUnauthorized = !!s.rejectUnauthorized;
      if (s.password) next.passwordEnc = secrets.encrypt(s.password);
      if (next.host !== cur.host || next.user !== cur.user || next.mailbox !== cur.mailbox) { next.lastUid = 0; next.uidValidity = null; }
      d().connectors.imap = next;
      store.save();
      return api.getConnectors();
    },

    async imapTest({ settings } = {}) {
      const c = { ...d().connectors.imap, ...(settings || {}) };
      const password = (settings && settings.password) || secrets.decrypt(d().connectors.imap.passwordEnc || '');
      if (!c.host || !c.user || !password) throw new Error('Укажите сервер, логин и пароль');
      const cli = new ImapClient({ host: c.host, port: Number(c.port) || 993, security: c.security, user: c.user, password, mailbox: c.mailbox || 'INBOX', rejectUnauthorized: c.rejectUnauthorized !== false });
      try {
        const greeting = await cli.connect();
        await cli.login();
        const info = await cli.select(c.mailbox || 'INBOX');
        return { ok: true, greeting: String(greeting).slice(0, 120), ...info };
      } finally { await cli.logout().catch(() => {}); }
    },

    async imapSync({ maxMessages } = {}) {
      if (syncing) throw new Error('Синхронизация уже выполняется');
      const c = d().connectors.imap;
      const password = secrets.decrypt(c.passwordEnc || '');
      if (!c.host || !c.user || !password) throw new Error('Коннектор IMAP не настроен');
      syncing = true;
      const cli = new ImapClient({ host: c.host, port: Number(c.port) || 993, security: c.security, user: c.user, password, mailbox: c.mailbox || 'INBOX', rejectUnauthorized: c.rejectUnauthorized !== false });
      const result = { fetched: 0, added: 0, errors: 0, remaining: 0 };
      try {
        await cli.connect();
        await cli.login();
        const info = await cli.select(c.mailbox || 'INBOX');
        if (c.uidValidity && info.uidValidity && c.uidValidity !== info.uidValidity) c.lastUid = 0; // ящик пересоздан
        c.uidValidity = info.uidValidity;
        const all = await cli.searchUidsAfter(c.lastUid || 0);
        const limit = Number(maxMessages) || c.maxPerSync || 500;
        const uids = all.slice(0, limit);
        result.remaining = all.length - uids.length;
        const ids = new Set(d().events.map((e) => e.id));
        const ocrTotal = { candidates: 0, recognized: 0 };
        for (let i = 0; i < uids.length; i += 25) {
          const batch = await cli.fetchRaw(uids.slice(i, i + 25));
          const fresh = [];
          for (const m of batch) {
            result.fetched++;
            try {
              const ev = parseEml(m.raw.toString('latin1'));
              if (!ev.id) delete ev.id;
              const n = normalizeEvent({ ...ev, source: 'imap', imapUid: m.uid });
              if (!ids.has(n.id) && !store.hasEvent(n.id)) { fresh.push(n); ids.add(n.id); }
            } catch (_) { result.errors++; }
            if (m.uid > (c.lastUid || 0)) c.lastUid = m.uid;
          }
          try {
            const st = await runOcr(fresh, 'IMAP');
            ocrTotal.candidates += st.candidates; ocrTotal.recognized += st.recognized;
          } catch (_) { /* OCR не должен срывать синхронизацию */ } finally { ocrLib.dropPending(fresh); }
          for (const n of fresh) { d().events.push(n); result.added++; }
        }
        if (ocrTotal.candidates) result.ocr = ocrTotal;
        d().events.sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
        c.lastSync = new Date().toISOString();
        c.lastResult = { ...result, at: c.lastSync };
        store.save();
        invalidate();
        return result;
      } catch (e) {
        c.lastResult = { error: e.message, at: new Date().toISOString() };
        store.save();
        throw e;
      } finally {
        syncing = false;
        await cli.logout().catch(() => {});
      }
    },

    // ---------- Коннектор каталога (Active Directory / LDAP) ----------
    saveDirectorySettings({ settings }) {
      const cur = d().connectors.directory;
      const s = settings || {};
      const next = { ...cur };
      for (const k of ['mode', 'url', 'security', 'bindDn', 'baseDn', 'filter']) if (s[k] !== undefined) next[k] = String(s[k]).trim();
      if (s.autoHours !== undefined && s.autoHours !== '') next.autoHours = Math.max(0, Number(s.autoHours) || 0);
      for (const k of ['rejectUnauthorized', 'markMissing']) if (s[k] !== undefined) next[k] = !!s[k];
      if (s.password) next.passwordEnc = secrets.encrypt(s.password);
      if (!['windows', 'ldap'].includes(next.mode)) next.mode = 'ldap';
      d().connectors.directory = next;
      store.save();
      return api.getConnectors();
    },

    async _directoryFetch(settings) {
      const c = { ...d().connectors.directory, ...(settings || {}) };
      if (c.mode === 'windows') return directory.fetchWindows(c, options.execFile);
      const password = (settings && settings.password) || secrets.decrypt(d().connectors.directory.passwordEnc || '');
      if (!c.url || !c.bindDn || !password || !c.baseDn) throw new Error('Укажите адрес сервера, учётную запись, пароль и базовый DN');
      return directory.fetchLdap(c, password);
    },

    async directoryTest({ settings } = {}) {
      const r = await api._directoryFetch(settings);
      const emps = directory.entriesToEmployees(r.entries);
      return { ok: true, entries: r.entries.length, employees: emps.length, disabled: emps.filter((e) => e.status === 'dismissal').length, truncated: r.truncated,
        sample: emps.slice(0, 5).map((e) => ({ login: e.login, name: e.name, department: e.department || '', status: e.status })) };
    },

    async directorySync() {
      const c = d().connectors.directory;
      try {
        const r = await api._directoryFetch();
        const emps = directory.entriesToEmployees(r.entries);
        if (!emps.length) throw new Error('Каталог вернул 0 учётных записей — проверьте базовый DN и фильтр (синхронизация не применена)');
        const base = String(c.baseDn || '').toLowerCase();
        const st = mergeEmployees(d().employees, emps, {
          source: 'ad', owned: directory.AD_OWNED,
          // «Пропавшие» из каталога помечаются уволенными только при полной выборке и только если ранее пришли из этого же DN
          markMissing: c.markMissing && !r.truncated ? (e) => !!e.adDn && (!base || String(e.adDn).toLowerCase().endsWith(base)) : null,
        });
        const result = { entries: r.entries.length, employees: emps.length, added: st.added, updated: st.updated, dismissed: st.dismissed, truncated: r.truncated };
        c.lastSync = new Date().toISOString();
        c.lastResult = { ...result, at: c.lastSync };
        store.save();
        if (st.changed) invalidate(); // иначе кеш анализа не трогаем
        return result;
      } catch (e) {
        c.lastResult = { error: e.message, at: new Date().toISOString() };
        store.save();
        throw e;
      }
    },

    async directoryAutoTick() {
      const c = d().connectors.directory;
      if (!c.autoHours || (c.mode === 'ldap' && !c.url)) return null;
      const last = c.lastSync ? new Date(c.lastSync).getTime() : 0;
      if (Date.now() - last < c.autoHours * 3600e3) return null;
      return api.directorySync().catch((e) => ({ error: e.message }));
    },

    /** Вызывается таймером главного процесса раз в минуту: синхронизирует, если подошёл срок. */
    async imapAutoTick() {
      const c = d().connectors.imap;
      if (!c.autoMinutes || !c.host || !c.passwordEnc || syncing) return null;
      const last = c.lastSync ? new Date(c.lastSync).getTime() : 0;
      if (Date.now() - last < c.autoMinutes * 60e3) return null;
      return api.imapSync({}).catch((e) => ({ error: e.message }));
    },

    // ---------- Окно анализа, хронология, выгрузки (v0.7.0) ----------
    saveRetention({ windowDays } = {}) {
      const info = store.setWindow(Number(windowDays) || 0);
      acache.sig = null; // кеш перечитывается под новое окно
      invalidate();
      return info;
    },

    /**
     * Хронология: события за период (новые → старые) из БД, включая архив за пределами окна анализа.
     * Сотрудник определяется анализом (письма — по адресу), поэтому фильтр по сотруднику применяется после анализа:
     * результаты берутся из кеша (память → таблица analysis), недостающие считаются на лету и сохраняются.
     * Читается постранично (по 1000), не больше maxScan событий и ~8 с за вызов — дальше nextCursor.
     */
    queryEvents({ user, from, to, channel, q, onlyIncidents = false, limit = 200, cursor = null, maxScan = 200000 } = {}) {
      result(); // актуальная подпись анализа и кеш окна
      const sig = acache.sig;
      const x = d();
      const ctx = engine.buildContext(x);
      const statusMap = x.incidentStatus || {};
      const win = store.windowInfo ? store.windowInfo() : {};
      const toExcl = to ? nextDay(String(to)) : null;
      const qq = q ? String(q).toLowerCase().trim() : '';
      const lim = Math.max(1, Math.min(5000, Number(limit) || 200));
      const deadline = Date.now() + 8000;
      const out = [];
      let before = cursor && cursor.ts ? { ts: String(cursor.ts), id: String(cursor.id || '') } : null;
      let scanned = 0;
      let done = false;
      while (out.length < lim) {
        const page = store.eventsPage({ from: from ? String(from) : null, to: toExcl, before, limit: 1000 });
        if (!page.length) { done = true; break; }
        const missing = page.filter((e) => !acache.map.has(e.id)).map((e) => e.id);
        const stored = missing.length ? store.getAnalysis(sig, missing) : new Map();
        const fresh = new Map();
        let stopped = false;
        for (const raw of page) {
          scanned++;
          before = { ts: String(raw.ts || ''), id: String(raw.id) };
          const hit = acache.map.get(raw.id) || stored.get(raw.id);
          const { ev, res, entry } = engine.analyzeRaw(raw, ctx, x.policy, hit);
          if (!hit && raw.id) fresh.set(raw.id, entry);
          if (user && ev.user !== user) continue;
          if (channel && ev.channel !== channel) continue;
          const incs = engine.eventIncidents(ev, res, statusMap);
          if (onlyIncidents && !incs.length) continue;
          if (qq && !eventHaystack(ev).includes(qq)) continue;
          out.push(eventSummary(ev, res, incs, !!(win.cutoff && String(ev.ts) < win.cutoff)));
          if (out.length >= lim) { stopped = true; break; }
        }
        if (fresh.size) { try { store.saveAnalysis(sig, fresh); } catch (_) { /* кеш не обязателен */ } }
        if (!stopped && page.length < 1000) { done = true; break; }
        if (scanned >= maxScan || Date.now() > deadline) break;
      }
      return { items: out, nextCursor: done ? null : before, scanned, window: win };
    },

    /** Выгрузка таблицы в XLSX или CSV: incidents | risks | findings | anomalies | events. */
    exportTable({ kind, format = 'xlsx', filter = {} } = {}) {
      const t = buildTable(kind, filter || {});
      const day = new Date().toISOString().slice(0, 10);
      const base = `watchhub-${kind}-${day}`;
      if (format === 'csv') {
        return { filename: base + '.csv', base64: Buffer.from(tabular.makeCsv(t), 'utf8').toString('base64'), mime: 'text/csv;charset=utf-8', rows: t.rows.length };
      }
      if (format !== 'xlsx') throw new Error('Формат выгрузки: xlsx или csv');
      return { filename: base + '.xlsx', base64: tabular.makeXlsx(t).toString('base64'), mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', rows: t.rows.length };
    },

    exportReport() {
      return { html: buildReport(result(), d()), filename: 'watchhub-report-' + new Date().toISOString().slice(0, 10) + '.html' };
    },

    /**
     * Резервная копия всех данных, кроме учётных записей Watch-Hub (они не переносятся между установками).
     * Если хранилище зашифровано — копия обязана быть под паролем.
     */
    exportData({ password } = {}) {
      const enc = store.encryptionInfo();
      if (enc.enabled && !password) throw new Error('Хранилище зашифровано — резервную копию можно выгрузить только под паролем');
      if (password) { const p = secure.passwordProblem(password); if (p) throw new Error('Пароль резервной копии: ' + p.toLowerCase()); }
      const { users, ...rest } = d();
      rest.events = store.allEvents(); // все события, включая архив за пределами окна анализа
      const json = JSON.stringify({ ...rest, meta: { ...(rest.meta || {}), backupAt: new Date().toISOString(), appVersion } }, null, password ? 0 : 1);
      const day = new Date().toISOString().slice(0, 10);
      return password ? { json: secure.encryptBackup(json, password), filename: `watchhub-backup-${day}.whbak`, encrypted: true }
        : { json, filename: `watchhub-backup-${day}.json`, encrypted: false };
    },

    /** Восстановление из резервной копии (.json или .whbak). Пользователи, безопасность и обновления остаются текущими. */
    importBackup({ text, base64, password } = {}) {
      const body = text != null ? String(text) : Buffer.from(String(base64 || ''), 'base64').toString('utf8');
      const encrypted = body.includes('"format":"' + secure.BACKUP_FORMAT + '"') && body.includes('"encrypted":true');
      const data = secure.decodeBackup(body, password);
      const keep = { users: d().users, security: d().security, update: d().update, audit: d().audit, retention: d().retention, setup: d().setup };
      store.replace({ ...data, ...keep });
      acache.sig = null;
      invalidate();
      const w = store.windowInfo ? store.windowInfo() : null;
      return { ok: true, events: w ? w.total : store.data.events.length, employees: store.data.employees.length, encrypted };
    },

    // ---------- Вход, пользователи, роли (v0.6.0) ----------
    authStatus() {
      const st = auth.status(ctxToken());
      if (store.locked) return { ...st, mode: 'locked', user: null, locked: store.locked, version: appVersion };
      return { ...st, version: appVersion, encryption: store.encryptionInfo().enabled, roles: Object.fromEntries(Object.entries(authLib.ROLES).map(([k, v]) => [k, v.label])) };
    },

    login({ login, password } = {}) {
      try {
        const s = auth.login(login, password);
        auditRaw(s.login, 'login', 'Вход по паролю');
        return { token: s.token, user: auth.status(s.token).user };
      } catch (e) {
        auditRaw(String(login || '').slice(0, 64) || '?', 'loginFailed', 'Неудачная попытка входа: ' + e.message.replace(/^\[\w+\] /, ''));
        throw e;
      }
    },

    loginWindows() {
      try {
        const s = auth.loginWindows();
        auditRaw(s.login, 'login', `Вход под учётной записью Windows ${osAccount}`);
        return { token: s.token, user: auth.status(s.token).user };
      } catch (e) {
        auditRaw(osAccount || '?', 'loginFailed', e.message.replace(/^\[\w+\] /, ''));
        throw e;
      }
    },

    logout() {
      const s = auth.session(ctxToken());
      if (s && !s.open) { auth.logout(ctxToken()); auditRaw(s.login, 'logout', 'Выход'); }
      return { ok: true };
    },

    changePassword({ oldPassword, newPassword } = {}) {
      const s = ctxSession();
      if (!s || s.open) throw new Error('Вход не настроен — сначала создайте пользователей');
      return auth.changePassword(s.login, oldPassword, newPassword, ctxToken());
    },

    listUsers() { return { users: auth.users.map(authLib.publicUser), roles: authLib.ROLES, perms: authLib.PERMS, osAccount, open: auth.open }; },

    saveUser({ user } = {}) {
      const s = ctxSession();
      const r = auth.saveUser(user || {}, { actorLogin: s && !s.open ? s.login : null });
      // Первый пользователь в открытом режиме: сразу выдаём ему сеанс, чтобы интерфейс не «выкинуло»
      if (r.firstUser) {
        const u = auth.findUser(r.user.login);
        const sess = auth._newSession(u, 'setup');
        r.token = sess.token;
      }
      return r;
    },

    deleteUser({ login } = {}) {
      const s = ctxSession();
      return auth.deleteUser(login, { actorLogin: s && !s.open ? s.login : null });
    },

    /** Вернуть режим без входа (все пользователи удаляются). Требует слово ОТКЛЮЧИТЬ и пароль текущего администратора. */
    disableLogin({ confirm, password } = {}) {
      if (confirm !== 'ОТКЛЮЧИТЬ') throw new Error('Для отключения входа введите слово ОТКЛЮЧИТЬ');
      const s = ctxSession();
      if (!s || s.open) throw new Error('Вход и так не настроен');
      return auth.disableLogin(s.login, password);
    },

    getSecurity() {
      return {
        security: d().security, encryption: store.encryptionInfo(), storage: store.backend, osAccount,
        sessions: [...auth.sessions.values()].map((x) => ({ login: x.login, via: x.via, createdAt: new Date(x.createdAt).toISOString(), lastSeen: new Date(x.lastSeen).toISOString() })),
      };
    },

    saveSecurity({ settings } = {}) {
      const s = settings || {};
      const cur = d().security;
      if (s.sessionMinutes !== undefined) cur.sessionMinutes = Math.max(0, Math.min(24 * 60, Number(s.sessionMinutes) || 0));
      if (s.allowWindowsLogin !== undefined) cur.allowWindowsLogin = !!s.allowWindowsLogin;
      if (s.maxFailed !== undefined) cur.maxFailed = Math.max(3, Math.min(20, Number(s.maxFailed) || 5));
      if (s.lockMinutes !== undefined) cur.lockMinutes = Math.max(1, Math.min(240, Number(s.lockMinutes) || 5));
      store.save();
      return api.getSecurity();
    },

    enableEncryption({ recoveryPassword } = {}) {
      const r = store.enableEncryption({ recoveryPassword });
      acache.sig = null; // кеш анализа перечитается уже расшифрованным
      invalidate();
      return r;
    },

    disableEncryption({ confirm } = {}) {
      if (confirm !== 'ВЫКЛЮЧИТЬ') throw new Error('Для отключения шифрования введите слово ВЫКЛЮЧИТЬ');
      const r = store.disableEncryption();
      acache.sig = null;
      invalidate();
      return r;
    },

    changeRecoveryPassword({ recoveryPassword } = {}) { return store.changeRecoveryPassword(recoveryPassword); },

    async unlockStorage({ recoveryPassword } = {}) {
      if (!store.locked) throw new Error('Хранилище не заперто');
      if (unlockFailures >= 3) await new Promise((r) => setTimeout(r, Math.min(10, unlockFailures) * 1000)); // замедление перебора
      try {
        const r = store.unlock(recoveryPassword);
        unlockFailures = 0;
        acache.sig = null;
        invalidate();
        auditRaw(osAccount || 'local', 'unlockStorage', `Хранилище разблокировано паролем восстановления; ключ перезаписан под защиту «${r.protector}»`);
        return r;
      } catch (e) {
        unlockFailures++;
        throw e;
      }
    },

    // ---------- Обновления (v0.6.0) ----------
    getUpdate() {
      return { settings: d().update, currentVersion: appVersion, sources: UPDATE_SOURCES, canInstall: typeof options.installUpdate === 'function', pending: pendingUpdate ? { ...pendingUpdate, location: undefined } : null, downloaded: downloadedUpdate };
    },

    saveUpdateSettings({ settings } = {}) {
      const s = settings || {};
      const cur = d().update;
      if (s.source !== undefined) { if (!UPDATE_SOURCES.includes(s.source)) throw new Error('Неизвестный источник обновлений'); cur.source = s.source; }
      for (const k of ['repo', 'url', 'folder']) if (s[k] !== undefined) cur[k] = String(s[k]).trim();
      if (s.autoCheck !== undefined) cur.autoCheck = !!s.autoCheck;
      pendingUpdate = null; downloadedUpdate = null;
      store.save();
      return api.getUpdate();
    },

    async updateCheck() {
      const cur = d().update;
      try {
        const r = await updater.check(cur);
        pendingUpdate = r;
        cur.lastCheck = r.checkedAt;
        cur.lastResult = { at: r.checkedAt, version: r.version, available: r.available };
        store.save();
        return { ...r, location: undefined };
      } catch (e) {
        cur.lastCheck = new Date().toISOString();
        cur.lastResult = { at: cur.lastCheck, error: e.message };
        store.save();
        throw e;
      }
    },

    async updateDownload() {
      if (!pendingUpdate || !pendingUpdate.available) throw new Error('Новая версия не найдена — сначала «Проверить»');
      const r = await updater.download(pendingUpdate);
      downloadedUpdate = { version: pendingUpdate.version, file: r.file, sha512: r.sha512 };
      return { ...r, version: pendingUpdate.version };
    },

    async updateInstall() {
      if (!downloadedUpdate) throw new Error('Сначала загрузите обновление');
      if (typeof options.installUpdate !== 'function') throw new Error('Установка обновлений доступна только в настольном приложении');
      const sig = await updater.verifySignature(downloadedUpdate.file);
      if (!sig.ok) throw new Error(sig.note);
      const res = { version: downloadedUpdate.version, file: downloadedUpdate.file, signature: sig.note };
      // Запуск установщика и выход — после ответа интерфейсу и записи в журнал
      setTimeout(() => options.installUpdate(downloadedUpdate.file), 300);
      return res;
    },

    /** Вызывается главным процессом при старте и раз в сутки: только проверка, без установки. */
    async updateAutoTick() {
      const cur = d().update;
      if (!cur.autoCheck || cur.source === 'off' || store.locked) return null;
      const last = cur.lastCheck ? new Date(cur.lastCheck).getTime() : 0;
      if (Date.now() - last < 24 * 3600e3) return null;
      return api.updateCheck().catch((e) => ({ error: e.message }));
    },
  };

  // Служебные методы (не вызываются из интерфейса — см. INTERNAL_METHODS)
  api.close = () => { ocr.close().catch(() => {}); store.close(); };
  api.getStats = () => ({ ...result().stats, storage: store.info() });

  /**
   * Вызов из интерфейса (IPC/HTTP): проверка хранилища, сеанса и прав роли; журнал — от имени пользователя сеанса.
   * Прямые вызовы api.<метод>() (тесты, таймеры главного процесса) идут без проверок.
   */
  api.dispatch = async (method, arg, token) => {
    if (!Object.prototype.hasOwnProperty.call(api, method) || INTERNAL_METHODS.includes(method)) throw new Error('Неизвестный метод: ' + method);
    if (store.locked && !['authStatus', 'unlockStorage'].includes(method)) throw authLib.authError('STORAGE_LOCKED', 'Хранилище зашифровано и заперто — введите пароль восстановления');
    if (authLib.PUBLIC_METHODS.includes(method)) return als.run({ token, actor: null, session: null }, () => api[method](arg || {}));
    const s = auth.session(token);
    if (!s) throw authLib.authError('AUTH_REQUIRED', 'Требуется вход (сеанс истёк или не начат)');
    const perm = authLib.permFor(method);
    if (!authLib.can(s.role, perm)) throw authLib.authError('FORBIDDEN', `Недостаточно прав: роль «${authLib.ROLES[s.role].label}» не может «${authLib.PERMS[perm]}»`);
    const who = s.open ? s.login : s.login + (s.via === 'windows' ? ` (${osAccount})` : '');
    return als.run({ token, actor: who, session: s }, () => api[method](arg || {}));
  };

  // Обёртка журнала действий аналитика
  const auditRaw = (who, action, details) => {
    try {
      if (store.locked) return;
      d().audit = d().audit || [];
      d().audit.push({ ts: new Date().toISOString(), actor: who, action, details });
      if (d().audit.length > 5000) d().audit.splice(0, d().audit.length - 5000);
      store.save();
    } catch (_) { /* журнал не должен ломать основное действие */ }
  };
  const audit = (method, arg, res) => {
    try { auditRaw(ctxActor(), method, AUDITED[method](arg || {}, res || {})); } catch (_) { /* см. выше */ }
  };
  for (const m of Object.keys(AUDITED)) {
    const orig = api[m];
    api[m] = (arg) => {
      const r = orig(arg);
      if (r && typeof r.then === 'function') return r.then((x) => { audit(m, arg, x); return x; });
      audit(m, arg, r);
      return r;
    };
  }

  return api;
}

const INTERNAL_METHODS = ['close', 'imapAutoTick', 'directoryAutoTick', 'updateAutoTick', '_directoryFetch', 'dispatch', 'getStats'];

module.exports = { createApi, INTERNAL_METHODS, currentOsAccount };
