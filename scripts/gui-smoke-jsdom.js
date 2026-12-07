'use strict';
/**
 * Проверка GUI без браузера: кликает по всем разделам и ищет ошибки рендера.
 * jsdom не входит в зависимости проекта:  mkdir -p /tmp/jd && cd /tmp/jd && npm i jsdom@24
 * Запуск (dev-сервер должен работать на 5173):  NODE_PATH=/tmp/jd/node_modules node scripts/gui-smoke-jsdom.js
 * Раздел «Граф» в jsdom заглушён ResizeObserver-ом; реальная проверка — Electron --smoke-test в CI.
 */
const BASE = process.env.WH_URL || 'http://localhost:5173/';
const { JSDOM, VirtualConsole } = require('jsdom');
const vc = new VirtualConsole(); const errs = [];
vc.on('jsdomError', (e) => errs.push(String(e.message || e))); vc.on('error', (e) => errs.push(String(e)));
(async () => {
  const dom = await JSDOM.fromURL(BASE, { runScripts: 'dangerously', resources: 'usable', pretendToBeVisual: true, virtualConsole: vc,
    beforeParse(w) { w.fetch = (u, o) => fetch(new URL(u, BASE), o); w.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }; w.HTMLCanvasElement.prototype.getContext = () => new Proxy({}, { get: () => () => ({}) }); } });
  const w = dom.window; const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  await wait(1500);
  for (const v of ['dashboard','incidents','risks','timeline','graph','findings','behavior','traps','policies','data','connectors','audit','admin','help']) {
    w.document.querySelector(`[data-view="${v}"]`).click(); await wait(600);
    const h = w.document.getElementById('view').innerHTML;
    const bad = h.includes('<h2>Ошибка</h2>'); if (bad) errs.push(v); console.log(v, h.length, bad ? 'ERROR ' + h.slice(0, 300) : 'ok');
  }
  console.log('errors:', errs);
  process.exit(errs.length ? 1 : 0);
})();
