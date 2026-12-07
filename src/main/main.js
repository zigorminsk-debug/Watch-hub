'use strict';
/**
 * Главный процесс Electron. Окно с HTML-интерфейсом (src/renderer),
 * ядро анализа (src/core) вызывается через IPC-канал 'api'.
 */
const { app, BrowserWindow, ipcMain, shell, Menu, dialog } = require('electron');
const path = require('path');
const { createApi } = require('../core/api');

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

app.whenReady().then(() => {
  api = createApi(path.join(app.getPath('userData'), 'data'));

  ipcMain.handle('api', async (_e, method, arg) => {
    if (!Object.prototype.hasOwnProperty.call(api, method)) throw new Error('Неизвестный метод: ' + method);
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
