'use strict';
/**
 * Главный процесс Electron. Окно с HTML-интерфейсом (src/renderer),
 * ядро анализа (src/core) вызывается через IPC-канал 'api'.
 */
const { app, BrowserWindow, ipcMain, shell, Menu, dialog, safeStorage } = require('electron');
const path = require('path');
const { createApi, INTERNAL_METHODS } = require('../core/api');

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
async function runSmokeTest() {
  const fs = require('fs');
  const os = require('os');
  const outArg = process.argv.find((a) => a.startsWith('--smoke-out='));
  const out = outArg ? outArg.slice('--smoke-out='.length) : path.join(os.tmpdir(), 'watchhub-smoke.json');
  const result = { ok: false, version: app.getVersion(), errors: [], views: {} };
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watchhub-smoke-'));
    api = createApi(dir);
    ipcMain.handle('api', async (_e, method, arg) => api[method](arg || {}));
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
    const api2 = createApi(dir);
    const st3 = api2.getStats();
    result.storage.afterRestart = { analyzed: st3.analyzed, fromCache: st3.fromCache, events: st3.events, cached: st3.storage.cachedAnalyses };
    api2.close();
    api = createApi(dir);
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
    const w = new BrowserWindow({ show: false, width: 1400, height: 900, webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
    w.webContents.on('console-message', (...args) => {
      const e = args[0] && typeof args[0] === 'object' && 'level' in args[0] ? args[0] : { level: args[1], message: args[2] };
      if (e.level === 'error' || e.level === 3) result.errors.push(String(e.message));
    });
    w.webContents.on('render-process-gone', (_e, d) => result.errors.push('render-process-gone: ' + d.reason));
    await w.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    await wait(1500);
    for (const v of ['dashboard', 'incidents', 'risks', 'graph', 'findings', 'behavior', 'traps', 'policies', 'data', 'connectors', 'audit', 'help']) {
      await w.webContents.executeJavaScript(`document.querySelector('[data-view="${v}"]').click()`);
      await wait(700);
      const info = await w.webContents.executeJavaScript(`({ len: document.getElementById('view').innerHTML.length, err: document.getElementById('view').innerHTML.includes('<h2>Ошибка</h2>') })`);
      result.views[v] = info.err ? 'error' : info.len;
      if (info.err || info.len < 400) result.errors.push('view ' + v + ' failed');
    }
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
  const secrets = safeStorage.isEncryptionAvailable() ? {
    mode: 'dpapi',
    encrypt: (s) => 'dpapi:' + safeStorage.encryptString(String(s)).toString('base64'),
    decrypt: (s) => {
      if (String(s).startsWith('dpapi:')) return safeStorage.decryptString(Buffer.from(String(s).slice(6), 'base64'));
      if (String(s).startsWith('b64:')) return Buffer.from(String(s).slice(4), 'base64').toString('utf8');
      return '';
    },
  } : undefined;
  api = createApi(path.join(app.getPath('userData'), 'data'), { secrets });
  // Автосинхронизация коннекторов (проверка раз в минуту, интервал задаётся в настройках)
  setInterval(() => { api.imapAutoTick().catch(() => {}); api.directoryAutoTick().catch(() => {}); }, 60e3);

  ipcMain.handle('api', async (_e, method, arg) => {
    if (!Object.prototype.hasOwnProperty.call(api, method) || INTERNAL_METHODS.includes(method)) throw new Error('Неизвестный метод: ' + method);
    return api[method](arg || {});
  });

  // Сохранение файлов (отчёт, резервная копия, помеченные копии документов)
  ipcMain.handle('saveFile', async (_e, { filename, content }) => {
    const r = await dialog.showSaveDialog(win, { defaultPath: filename });
    if (r.canceled || !r.filePath) return { canceled: true };
    require('fs').writeFileSync(r.filePath, content, 'utf8');
    return { path: r.filePath };
  });
  ipcMain.handle('openPath', async (_e, p) => shell.showItemInFolder(p));
  ipcMain.handle('appInfo', async () => ({ version: app.getVersion(), userData: app.getPath('userData'), platform: process.platform }));

  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'Файл', submenu: [{ role: 'reload', label: 'Обновить' }, { type: 'separator' }, { role: 'quit', label: 'Выход' }] },
    { label: 'Вид', submenu: [{ role: 'zoomIn', label: 'Крупнее' }, { role: 'zoomOut', label: 'Мельче' }, { role: 'resetZoom', label: 'Сбросить масштаб' }, { role: 'togglefullscreen', label: 'Полный экран' }, { role: 'toggleDevTools', label: 'Инструменты разработчика' }] },
    { label: 'Справка', submenu: [{ label: 'Репозиторий проекта', click: () => shell.openExternal('https://github.com/zigorminsk-debug/Watch-hub') }] },
  ]));

  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
