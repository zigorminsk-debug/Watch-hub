'use strict';
/**
 * Главный процесс Electron. Окно с HTML-интерфейсом (src/renderer),
 * ядро анализа (src/core) вызывается через IPC-канал 'api'.
 */
const { app, BrowserWindow, ipcMain, shell, Menu, dialog, safeStorage, net } = require('electron');
const path = require('path');
const { createApi } = require('../core/api');

/** Секреты коннекторов: Windows DPAPI (safeStorage) — расшифровать можно только под этой учётной записью. */
function dpapiSecrets() {
  if (!safeStorage.isEncryptionAvailable()) return undefined;
  return {
    mode: 'dpapi',
    encrypt: (s) => 'dpapi:' + safeStorage.encryptString(String(s)).toString('base64'),
    decrypt: (s) => {
      if (String(s).startsWith('dpapi:')) return safeStorage.decryptString(Buffer.from(String(s).slice(6), 'base64'));
      if (String(s).startsWith('b64:')) return Buffer.from(String(s).slice(4), 'base64').toString('utf8');
      return '';
    },
  };
}

/** Защита ключа шифрования хранилища: DPAPI текущего пользователя Windows (через safeStorage). */
function dpapiProtector() {
  if (!safeStorage.isEncryptionAvailable()) return undefined;
  return {
    name: 'dpapi',
    secure: true,
    wrap: (buf) => safeStorage.encryptString(buf.toString('base64')).toString('base64'),
    unwrap: (s) => Buffer.from(safeStorage.decryptString(Buffer.from(String(s), 'base64')), 'base64'),
  };
}

/** Тихая установка обновления NSIS и перезапуск программы после неё. */
function installUpdate(file) {
  const { spawn } = require('child_process');
  spawn(file, ['--updated', '/S', '--force-run'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  setTimeout(() => app.quit(), 200);
}

/** Общие параметры ядра для настольного режима. */
function coreOptions(extra = {}) {
  return {
    secrets: dpapiSecrets(), protector: dpapiProtector(), appVersion: app.getVersion(),
    fetch: (url, init) => net.fetch(url, init), currentExe: process.execPath, installUpdate,
    // Справка: docs/*.md лежат в resources\docs установленной программы (в режиме разработки — в docs/ репозитория)
    docsDir: app.isPackaged ? path.join(process.resourcesPath, 'docs') : undefined, ...extra,
  };
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
}

let win = null;
let api = null;

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 700,
    title: 'Watch-Hub — контроль инсайдерских рисков',
    backgroundColor: '#0f172a',
    icon: path.join(__dirname, '..', '..', 'resources', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  // Внешние ссылки открываем в браузере, а не внутри приложения
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('file://')) { e.preventDefault(); shell.openExternal(url); } });
}

app.on('second-instance', () => {
  if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
});

/**
 * Режим самопроверки для CI: Watch-Hub.exe --smoke-test --smoke-out=result.json
 * Загружает демо-данные во временный каталог, выполняет анализ, открывает GUI в скрытом окне,
 * проходит по всем экранам, собирает ошибки консоли и записывает результат в JSON.
 */
/**
 * Смоук безопасности (v0.6.0) в упакованном приложении на Windows:
 * шифрование с ключом под DPAPI → повторное открытие; роли и вход через dispatch; обновление из папки
 * (--smoke-update-dir: CI кладёт туда установщик и latest.yml с версией 99.0.0) + проверка подписи PowerShell.
 */
async function smokeSecurity(result) {
  const fs = require('fs');
  const os = require('os');
  const parts = [];
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watchhub-sec-'));
    let a = createApi(dir, coreOptions());
    a.loadDemo();
    const n = a.getState().counts.events;
    const enc = a.enableEncryption({ recoveryPassword: 'Smoke-Recovery-2026' });
    parts.push('enc=' + enc.protector);
    if (enc.protector !== 'dpapi') result.errors.push('encryption key is not protected by DPAPI: ' + enc.protector);
    if (fs.readFileSync(path.join(dir, 'watchhub.db')).includes(Buffer.from('ivanov@'))) result.errors.push('plaintext found in encrypted DB');
    a.close();
    a = createApi(dir, coreOptions());
    const st = a.authStatus();
    if (st.mode === 'locked') result.errors.push('DPAPI key was not reopened: ' + JSON.stringify(st.locked));
    else {
      const n2 = a.getState().counts.events;
      parts.push(`reopen=${n2}/${n}`);
      if (n2 !== n) result.errors.push('encrypted reopen lost events');
    }
    // Роли и вход — через dispatch, как из интерфейса
    const first = await a.dispatch('saveUser', { user: { login: 'admin', name: 'Администратор', role: 'admin', password: 'Smoke-Admin-1' } });
    await a.dispatch('saveUser', { user: { login: 'auditor', role: 'auditor', password: 'Smoke-Audit-1' } }, first.token);
    let denied = '';
    try { await a.dispatch('getDashboard', {}, null); } catch (e) { denied = e.code; }
    const aud = await a.dispatch('login', { login: 'auditor', password: 'Smoke-Audit-1' });
    let forbidden = '';
    try { await a.dispatch('savePolicy', { policy: {} }, aud.token); } catch (e) { forbidden = e.code; }
    const dash = await a.dispatch('getDashboard', {}, aud.token);
    parts.push(`auth=${denied}/${forbidden}/${dash.stats.incidents}`);
    if (denied !== 'AUTH_REQUIRED' || forbidden !== 'FORBIDDEN' || !dash.stats.incidents) result.errors.push('auth checks failed');
    const updArg = process.argv.find((x) => x.startsWith('--smoke-update-dir='));
    if (updArg) {
      await a.dispatch('saveUpdateSettings', { settings: { source: 'folder', folder: updArg.slice('--smoke-update-dir='.length) } }, first.token);
      const chk = await a.dispatch('updateCheck', {}, first.token);
      const dl = await a.dispatch('updateDownload', {}, first.token);
      const { Updater } = require('../core/updater');
      const sig = await new Updater({ currentVersion: app.getVersion(), downloadDir: dir, execFile: require('child_process').execFile, currentExe: process.execPath }).verifySignature(dl.file);
      parts.push(`update=${chk.version}:${chk.available ? 'available' : 'none'}:sha512-ok:sig=${sig.installer ? sig.installer.Status + '/' + sig.current.Status : sig.note}`);
      if (!chk.available || !sig.ok) result.errors.push('update check failed: ' + sig.note);
    }
    a.close();
  } catch (e) {
    result.errors.push('security smoke: ' + e.message);
    parts.push('FAIL: ' + String(e.message).replace(/\s+/g, ' ').slice(0, 200));
  }
  result.security = parts.join(' ');
}

async function runSmokeTest() {
  const fs = require('fs');
  const os = require('os');
  const outArg = process.argv.find((a) => a.startsWith('--smoke-out='));
  const out = outArg ? outArg.slice('--smoke-out='.length) : path.join(os.tmpdir(), 'watchhub-smoke.json');
  const result = { ok: false, version: app.getVersion(), errors: [], views: {} };
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watchhub-smoke-'));
    api = createApi(dir, coreOptions());
    ipcMain.handle('api', async (_e, method, arg, token) => api.dispatch(method, arg || {}, token));
    ipcMain.handle('appInfo', async () => ({ version: app.getVersion() }));
    api.loadDemo();
    const dash = api.getDashboard();
    result.stats = { events: dash.stats.events, incidents: dash.stats.incidents, findings: dash.stats.findings, highRiskUsers: dash.stats.highRiskUsers, tookMs: dash.stats.tookMs };
    result.topRisk = dash.topRisks.slice(0, 5).map((r) => `${r.user}:${r.score}`);
    // Хранилище: какой бэкенд выбран в упакованном Electron и работает ли инкрементальный кеш
    const st = api.getStats();
    result.storage = { backend: st.storage.backend, firstRun: { analyzed: st.analyzed, fromCache: st.fromCache } };
    api.setStatus({ id: api.listIncidents({ limit: 1 }).items[0].id, status: 'in_review' });
    const st2 = api.getStats();
    result.storage.afterStatus = { analyzed: st2.analyzed, fromCache: st2.fromCache };
    api.close();
    const api2 = createApi(dir, coreOptions());
    const st3 = api2.getStats();
    result.storage.afterRestart = { analyzed: st3.analyzed, fromCache: st3.fromCache, events: st3.events, cached: st3.storage.cachedAnalyses };
    api2.close();
    api = createApi(dir, coreOptions());
    if (result.storage.backend === 'sqlite' && result.storage.afterRestart.analyzed !== 0) result.errors.push('incremental cache miss after restart');
    // Каталог в режиме Windows: раннер CI не в домене — ожидаем контролируемую ошибку ADSI в JSON, а не сбой скрипта
    try {
      const t = await api.directoryTest({ settings: { mode: 'windows' } });
      result.adsi = 'ok entries=' + t.entries;
    } catch (e) {
      result.adsi = (e.code === 'ADSI_OUTPUT' ? 'SCRIPT-FAIL: ' : 'expected-error: ') + String(e.message).replace(/\s+/g, ' ').slice(0, 140);
      if (e.code === 'ADSI_OUTPUT') result.errors.push('ADSI script failed: ' + e.message);
    }
    // OCR в упакованном приложении: worker_threads + wasm из app.asar.unpacked, модели rus+eng офлайн
    try {
      const t = await api.ocrTest({});
      result.ocr = `ok ${t.ms}ms conf=${t.confidence} chars=${t.chars}`;
      if (!t.categories.includes('Коммерческая тайна')) result.errors.push('OCR: category not found in: ' + t.text.slice(0, 200));
      const fsx = require('fs');
      const eml = path.join(process.resourcesPath, 'samples', 'scan-letter.eml');
      const imp = await api.importFiles({ files: [{ name: 'scan-letter.eml', base64: fsx.readFileSync(eml).toString('base64') }] });
      result.ocr += ` eml=${imp.ocr ? imp.ocr.recognized : 0}/${imp.ocr ? imp.ocr.candidates : 0}`;
      if (!imp.ocr || imp.ocr.recognized !== 1) result.errors.push('OCR import failed: ' + JSON.stringify(imp.ocr));
    } catch (e) {
      const msg = String((e && (e.message || e.error)) || e).replace(/\s+/g, ' ');
      result.ocr = 'FAIL: ' + msg.slice(0, 300);
      result.ocrStack = String((e && e.stack) || '').slice(0, 1500);
      result.errors.push('OCR failed');
    }
    // v0.7.0: окно анализа + архив SQLite, хронология по архиву с проверкой правилами, выгрузка XLSX с круговым чтением
    try {
      const old = [1, 2, 3].map((i) => ({ id: 'SMOKE-OLD-' + i, ts: `2024-03-0${i}T10:00:00`, user: 'ivanov', channel: 'email', action: 'send', from: 'ivanov@watchco.by', to: ['sales@konkurent-plus.by'], subject: 'Прайс-лист конфиденциально ' + i }));
      const imp = await api.importFiles({ files: [{ name: 'old-events.json', base64: Buffer.from(JSON.stringify(old), 'utf8').toString('base64') }] });
      const win = api.saveRetention({ windowDays: 365 });
      const tl = api.queryEvents({ to: '2024-12-31', limit: 10 });
      const x = api.exportTable({ kind: 'incidents', format: 'xlsx' });
      const rows = require('../core/onec').readXlsxRows(Buffer.from(x.base64, 'base64'));
      result.window = `added=${imp.added} days=${win.windowDays} inMemory=${win.inMemory} archived=${win.archived} timeline=${tl.items.length}/${tl.items.filter((e) => e.archived).length}arch/${tl.items.filter((e) => e.incidents.length).length}inc xlsx=${x.rows}rows/${rows.length - 1}read`;
      if (win.archived !== 3 || tl.items.length !== 3 || !tl.items.every((e) => e.archived && e.incidents.length) || rows.length - 1 !== x.rows || !x.rows) result.errors.push('window/export smoke: ' + result.window);
      api.saveRetention({ windowDays: 0 });
    } catch (e) { result.window = 'FAIL: ' + e.message; result.errors.push('window/export smoke: ' + e.message); }
    // v0.6.0: шифрование хранилища с ключом под DPAPI, роли и вход, проверка обновления из папки
    await smokeSecurity(result);
    const w = new BrowserWindow({ show: false, width: 1400, height: 900, webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
    w.webContents.on('console-message', (...args) => {
      const e = args[0] && typeof args[0] === 'object' && 'level' in args[0] ? args[0] : { level: args[1], message: args[2] };
      if (e.level === 'error' || e.level === 3) result.errors.push(String(e.message));
    });
    w.webContents.on('render-process-gone', (_e, d) => result.errors.push('render-process-gone: ' + d.reason));
    await w.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    await wait(1500);
    for (const v of ['dashboard', 'incidents', 'risks', 'timeline', 'graph', 'findings', 'behavior', 'traps', 'policies', 'data', 'connectors', 'audit', 'admin', 'help']) {
      await w.webContents.executeJavaScript(`document.querySelector('[data-view="${v}"]').click()`);
      await wait(700);
      const info = await w.webContents.executeJavaScript(`({ len: document.getElementById('view').innerHTML.length, err: document.getElementById('view').innerHTML.includes('<h2>Ошибка</h2>') })`);
      result.views[v] = info.err ? 'error' : info.len;
      if (info.err || info.len < 400) result.errors.push('view ' + v + ' failed');
    }
    // v0.7.2–0.7.3: инструкция по внедрению (27 шагов, 16 с автоматической отметкой), вопросы и ответы (раскрывающиеся), руководство с переходом к разделу по номеру
    try {
      const js = (code) => w.webContents.executeJavaScript(code);
      await js(`document.querySelector('[data-view="deploy"]').click()`); await wait(1200);
      const steps = await js(`document.querySelectorAll('#helpDoc h3[data-step]').length + '/' + document.querySelectorAll('#helpDoc .dstep').length`);
      await js(`document.querySelector('[data-view="help"]').click()`); await wait(900);
      await js(`document.querySelector('[data-htab="faq"]').click()`); await wait(900);
      const faq = await js(`document.querySelectorAll('#helpDoc details.faq').length`);
      await js(`document.querySelector('[data-htab="guide"]').click()`); await wait(1200);
      const guide = await js(`document.querySelectorAll('#helpDoc h2, #helpDoc h3').length`);
      await js(`document.querySelector('[data-view="connectors"]').click()`); await wait(700);
      await js(`document.getElementById('btnHelp').click()`); await wait(1200);
      const jump = await js(`(() => { const h = document.querySelector('#helpDoc [data-num="9"]'); return h ? h.textContent.slice(0, 40) : ''; })()`);
      result.help = `steps=${steps} faq=${faq} guide=${guide} f1=${jump ? 'ok' : 'fail'}`;
      if (steps !== '27/16' || faq < 30 || guide < 50 || !jump) result.errors.push('help: ' + result.help);
    } catch (e) { result.help = 'FAIL: ' + e.message; result.errors.push('help: ' + e.message); }
    // Экран входа: создаём администратора, перезагружаем окно — должен появиться вход, после входа — обзор
    await api.dispatch('saveUser', { user: { login: 'smoke', name: 'Smoke', role: 'admin', password: 'Smoke-Admin-1' } });
    w.webContents.reload();
    await wait(1800);
    const loginShown = await w.webContents.executeJavaScript(`(() => { const el = document.getElementById('loginScreen'); return !!el && !el.classList.contains('hidden') && !!document.getElementById('lgLogin'); })()`);
    await w.webContents.executeJavaScript(`document.getElementById('lgLogin').value = 'smoke'; document.getElementById('lgPass').value = 'Smoke-Admin-1'; document.getElementById('lgGo').click();`);
    await wait(1500);
    const afterLogin = await w.webContents.executeJavaScript(`({ hidden: document.getElementById('loginScreen').classList.contains('hidden'), user: document.getElementById('userBox').textContent, len: document.getElementById('view').innerHTML.length })`);
    result.views.login = loginShown && afterLogin.hidden && /Smoke/.test(afterLogin.user) ? 'ok' : 'fail';
    if (result.views.login !== 'ok') result.errors.push('login screen flow failed: ' + JSON.stringify({ loginShown, afterLogin }));
    result.ok = result.errors.length === 0 && result.stats.incidents > 0;
  } catch (e) {
    result.errors.push(String(e && e.stack || e));
  }
  fs.writeFileSync(out, JSON.stringify(result, null, 2));
  app.exit(result.ok ? 0 : 1);
}

app.whenReady().then(() => {
  if (process.argv.includes('--smoke-test')) return runSmokeTest();
  // Пароли коннекторов шифруются Windows DPAPI (safeStorage) — расшифровать можно только под этой учётной записью
  api = createApi(path.join(app.getPath('userData'), 'data'), coreOptions());
  // Автосинхронизация коннекторов (проверка раз в минуту, интервал задаётся в настройках);
  // проверка обновлений — не чаще раза в сутки и только если включена
  const tick = () => {
    api.imapAutoTick().catch(() => {});
    api.directoryAutoTick().catch(() => {});
    api.updateAutoTick().catch(() => {});
  };
  setInterval(tick, 60e3);
  setTimeout(tick, 15e3);

  // Все вызовы из интерфейса — через dispatch: сеанс, права роли, журнал от имени пользователя
  ipcMain.handle('api', async (_e, method, arg, token) => api.dispatch(method, arg || {}, token));

  // Сохранение файлов (отчёт, резервная копия, помеченные копии документов)
  // base64: true — двоичный файл (XLSX), content передаётся в base64
  ipcMain.handle('saveFile', async (_e, { filename, content, base64 }) => {
    const r = await dialog.showSaveDialog(win, { defaultPath: filename });
    if (r.canceled || !r.filePath) return { canceled: true };
    if (base64) require('fs').writeFileSync(r.filePath, Buffer.from(String(content), 'base64'));
    else require('fs').writeFileSync(r.filePath, content, 'utf8');
    return { path: r.filePath };
  });
  ipcMain.handle('openPath', async (_e, p) => shell.showItemInFolder(p));
  ipcMain.handle('appInfo', async () => ({ version: app.getVersion(), userData: app.getPath('userData'), platform: process.platform }));

  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'Файл', submenu: [{ role: 'reload', label: 'Обновить' }, { type: 'separator' }, { role: 'quit', label: 'Выход' }] },
    { label: 'Вид', submenu: [{ role: 'zoomIn', label: 'Крупнее' }, { role: 'zoomOut', label: 'Мельче' }, { role: 'resetZoom', label: 'Сбросить масштаб' }, { role: 'togglefullscreen', label: 'Полный экран' }, { role: 'toggleDevTools', label: 'Инструменты разработчика' }] },
    {
      label: 'Справка',
      submenu: [
        ...[
          ['Инструкция по внедрению', 'deploy'], ['Вопросы и ответы', 'faq'], ['Руководство администратора', 'guide'],
          ['Форматы данных', 'data_format'], ['Механизмы выявления', 'detection'], ['Правовые требования', 'legal'],
        ].map(([label, tab], i) => ({ label, accelerator: i === 1 ? 'Shift+F1' : undefined, click: (m, w) => (w || BrowserWindow.getAllWindows()[0])?.webContents.send('help', tab) })),
        { type: 'separator' },
        { label: 'Репозиторий проекта', click: () => shell.openExternal('https://github.com/zigorminsk-debug/Watch-hub') },
      ],
    },
  ]));

  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
