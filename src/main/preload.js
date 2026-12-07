'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('watchhub', {
  call: (method, arg, token) => ipcRenderer.invoke('api', method, arg, token),
  saveFile: (filename, content, base64) => ipcRenderer.invoke('saveFile', { filename, content, base64: !!base64 }),
  openPath: (p) => ipcRenderer.invoke('openPath', p),
  appInfo: () => ipcRenderer.invoke('appInfo'),
  // меню «Справка» главного окна → вкладка справки
  onHelp: (fn) => ipcRenderer.on('help', (_e, tab) => fn(tab)),
});
