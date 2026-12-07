'use strict';
/**
 * Клиент API: в Electron использует IPC (window.watchhub из preload.js),
 * в браузерном режиме (dev/server.js) — HTTP POST /api/<method>.
 */
window.API = {
  isElectron: !!window.watchhub,
  /** Токен сеанса (v0.6.0) — только в памяти вкладки/окна: закрыли окно — сеанс завершён. */
  token: sessionStorage.getItem('wh.token') || null,
  /** Обработчик ошибок авторизации (назначает app.js): code = AUTH_REQUIRED | STORAGE_LOCKED | FORBIDDEN */
  onAuthError: null,

  setToken(t) {
    this.token = t || null;
    if (t) sessionStorage.setItem('wh.token', t); else sessionStorage.removeItem('wh.token');
  },

  async call(method, arg) {
    let err = null;
    if (window.watchhub) {
      try {
        return await window.watchhub.call(method, arg || {}, this.token);
      } catch (e) {
        err = new Error(String(e.message || e).replace(/^Error invoking remote method 'api': (Error: )?/, ''));
      }
    } else {
      const headers = { 'Content-Type': 'application/json' };
      if (this.token) headers['X-WH-Token'] = this.token;
      const r = await fetch('api/' + method, { method: 'POST', headers, body: JSON.stringify(arg || {}) });
      const j = await r.json();
      if (r.ok) return j;
      err = new Error(j && j.error ? j.error : 'Ошибка ' + r.status);
    }
    // Код ошибки авторизации приходит в начале текста: «[AUTH_REQUIRED] …»
    const m = err.message.match(/^\[([A-Z_]+)\]\s*/);
    if (m) {
      err.code = m[1];
      err.message = err.message.slice(m[0].length);
      if (['AUTH_REQUIRED', 'STORAGE_LOCKED'].includes(err.code) && typeof this.onAuthError === 'function') this.onAuthError(err.code);
    }
    throw err;
  },

  /**
   * Сохранение файла: диалог в Electron, скачивание в браузере.
   * base64 = true — content это двоичные данные в base64 (XLSX, CSV из exportTable).
   */
  async save(filename, content, mime, base64) {
    if (window.watchhub) return window.watchhub.saveFile(filename, content, base64);
    let body = content;
    if (base64) {
      const bin = atob(content);
      body = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) body[i] = bin.charCodeAt(i);
    }
    const blob = new Blob([body], { type: mime || 'text/plain;charset=utf-8' });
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
