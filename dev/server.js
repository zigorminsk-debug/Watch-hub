'use strict';
/**
 * Браузерный режим для разработки и предпросмотра GUI без Electron.
 *   node dev/server.js  →  http://localhost:5173
 * Отдаёт src/renderer и проксирует POST /api/<method> в ядро (src/core/api.js).
 * Данные хранятся в ./.devdata (в .gitignore).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { createApi } = require('../src/core/api');

const PORT = Number(process.env.PORT) || 5173;
const HOST = process.env.HOST || '0.0.0.0';
const ROOT = path.join(__dirname, '..', 'src', 'renderer');
// Вход под учётной записью ОС в браузерном режиме выключен: сервер слушает сеть, а учётная запись — его собственная
const api = createApi(process.env.WATCHHUB_DATA || path.join(__dirname, '..', '.devdata'), { allowOsLogin: false });

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
    const method = url.pathname.slice(5);
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      try {
        const arg = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        const out = await api.dispatch(method, arg || {}, req.headers['x-wh-token'] || null);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(out === undefined ? null : out));
      } catch (e) {
        res.writeHead(/^\[(AUTH_REQUIRED|FORBIDDEN|STORAGE_LOCKED)\]/.test(e.message) ? 403 : 500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }
  let p = path.normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, '');
  if (!p) p = 'index.html';
  const file = path.join(ROOT, p);
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); res.end('Not found'); return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  fs.createReadStream(file).pipe(res);
}).listen(PORT, HOST, () => console.log(`Watch-Hub dev: http://${HOST}:${PORT}`));
