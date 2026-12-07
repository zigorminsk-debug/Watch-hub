'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('watchhub', {
  call: (method, arg, token) => ipcRenderer.invoke('api', method, arg, token),
  saveFile: (filename, content) => ipcRenderer.invoke('saveFile', { filename, content }),
  openPath: (p) => ipcRenderer.invoke('openPath', p),
  appInfo: () => ipcRenderer.invoke('appInfo'),
});
