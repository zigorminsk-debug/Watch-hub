'use strict';
/**
 * Клиент API: в Electron использует IPC (window.watchhub из preload.js),
 * в браузерном режиме (dev/server.js) — HTTP POST /api/<method>.
 */
window.API = {
  isElectron: !!window.watchhub,

  async call(method, arg) {
    if (window.watchhub) {
      try {
        return await window.watchhub.call(method, arg || {});
      } catch (e) {
        throw new Error(String(e.message || e).replace(/^Error invoking remote method 'api': (Error: )?/, ''));
      }
    }
    const r = await fetch('api/' + method, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(arg || {}) });
    const j = await r.json();
    if (!r.ok) throw new Error(j && j.error ? j.error : 'Ошибка ' + r.status);
    return j;
  },

  /** Сохранение текстового файла: диалог в Electron, скачивание в браузере. */
  async save(filename, content, mime) {
    if (window.watchhub) return window.watchhub.saveFile(filename, content);
    const blob = new Blob([content], { type: mime || 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    return { path: filename };
  },

  /** Чтение выбранных файлов в base64. */
  readFiles(fileList) {
    return Promise.all([...fileList].map((f) => new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve({ name: f.name, base64: String(fr.result).split(',')[1] || '' });
      fr.onerror = () => reject(fr.error);
      fr.readAsDataURL(f);
    })));
  },
};
