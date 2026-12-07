'use strict';
/**
 * Сценарий входа в GUI без браузера (v0.6.0): первый администратор → выход → неверный пароль → вход →
 * аналитик не видит «Администрирование» → шифрование включено из интерфейса → вход отключён администратором (v0.7.1).
 * Нужен отдельный dev-сервер с ПУСТЫМ каталогом данных:
 *   WATCHHUB_DATA=$(mktemp -d) PORT=5174 node dev/server.js &
 *   WH_URL=http://localhost:5174/ NODE_PATH=/tmp/jd/node_modules node scripts/gui-auth-flow-jsdom.js
 */
const BASE = process.env.WH_URL || 'http://localhost:5174/';
const { JSDOM, VirtualConsole } = require('jsdom');
const vc = new VirtualConsole(); const errs = [];
vc.on('jsdomError', (e) => errs.push(String(e.message || e)));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (cond, msg) => { console.log((cond ? 'ok   ' : 'FAIL ') + msg); if (!cond) errs.push(msg); };

async function open() {
  const dom = await JSDOM.fromURL(BASE, { runScripts: 'dangerously', resources: 'usable', pretendToBeVisual: true, virtualConsole: vc,
    beforeParse(w) {
      w.fetch = (u, o) => fetch(new URL(u, BASE), o);
      w.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
      w.HTMLCanvasElement.prototype.getContext = () => new Proxy({}, { get: () => () => ({}) });
      w.confirm = () => true;
    } });
  await wait(1200);
  return dom.window;
}
const q = (w, s) => w.document.querySelector(s);
const visible = (w, s) => { const el = q(w, s); return !!el && !el.classList.contains('hidden'); };
const type = (w, s, v) => { q(w, s).value = v; };

(async () => {
  let w = await open();
  check(!visible(w, '#loginScreen'), 'открытый режим: экран входа не показан');
  check(/вход не настроен/.test(q(w, '#userBox').textContent), 'предупреждение «вход не настроен»');
  q(w, '[data-view="admin"]').click(); await wait(800);
  check(/Вход не настроен/.test(q(w, '#view').textContent), 'администрирование: баннер открытого режима');
  type(w, '#uLogin', 'admin'); type(w, '#uName', 'Главный СБ'); type(w, '#uPass', 'Admin-1234'); q(w, '#uRole').value = 'admin';
  q(w, '#uSave').click(); await wait(1500);
  check(/Главный СБ/.test(q(w, '#userBox').textContent), 'после создания первого администратора вход выполнен автоматически');
  check(!!w.sessionStorage.getItem('wh.token'), 'токен сеанса сохранён');
  // аналитик
  q(w, '[data-view="admin"]').click(); await wait(800);
  type(w, '#uLogin', 'petrov'); q(w, '#uRole').value = 'analyst'; type(w, '#uPass', 'Analyst-123'); q(w, '#uMust').checked = false;
  q(w, '#uSave').click(); await wait(900);
  check(/petrov/.test(q(w, '#view').textContent), 'аналитик создан');
  // шифрование
  type(w, '#eP1', 'Recovery-2026'); type(w, '#eP2', 'Recovery-2026'); q(w, '#eOn').click(); await wait(1500);
  check(/включено/.test(q(w, '#view').textContent), 'шифрование включено из интерфейса');
  // выход
  q(w, '#uOut').click(); await wait(900);
  check(visible(w, '#loginScreen'), 'после выхода — экран входа');
  type(w, '#lgLogin', 'admin'); type(w, '#lgPass', 'wrong-pass1'); q(w, '#lgGo').click(); await wait(700);
  check(/Неверный логин или пароль/.test(q(w, '#lgErr').textContent), 'неверный пароль — сообщение без кода ошибки');
  type(w, '#lgLogin', 'petrov'); type(w, '#lgPass', 'Analyst-123'); q(w, '#lgGo').click(); await wait(1200);
  check(!visible(w, '#loginScreen'), 'аналитик вошёл');
  check(q(w, '[data-view="admin"]').classList.contains('hidden') && q(w, '[data-view="audit"]').classList.contains('hidden'), 'аналитику не видны «Администрирование» и «Журнал»');
  check(!q(w, '[data-view="data"]').classList.contains('hidden'), 'аналитику виден «Данные»');
  // Новое окно без токена — снова вход
  w.close();
  w = await open();
  check(visible(w, '#loginScreen'), 'новое окно (без токена) — экран входа');
  // v0.7.1: отключение входа администратором → программа снова открывается без пароля
  type(w, '#lgLogin', 'admin'); type(w, '#lgPass', 'Admin-1234'); q(w, '#lgGo').click(); await wait(1200);
  q(w, '[data-view="admin"]').click(); await wait(900);
  check(!!q(w, '#dlGo'), 'администрирование: блок «Отключить вход»');
  type(w, '#dlPass', 'Admin-1234'); type(w, '#dlWord', 'не то'); q(w, '#dlGo').click(); await wait(500);
  check(/ОТКЛЮЧИТЬ/.test(q(w, '#toast').textContent) && !visible(w, '#loginScreen'), 'без слова ОТКЛЮЧИТЬ — отказ');
  type(w, '#dlWord', 'ОТКЛЮЧИТЬ'); type(w, '#dlPass', 'wrong-pass1'); q(w, '#dlGo').click(); await wait(800);
  check(/неверно/.test(q(w, '#toast').textContent), 'неверный пароль — отказ');
  type(w, '#dlPass', 'Admin-1234'); q(w, '#dlGo').click(); await wait(1500);
  check(!visible(w, '#loginScreen') && /вход не настроен/.test(q(w, '#userBox').textContent), 'вход отключён, открытый режим');
  w.close();
  w = await open();
  check(!visible(w, '#loginScreen'), 'новое окно — без входа');
  check(/включено/.test((q(w, '[data-view="admin"]').click(), await wait(900), q(w, '#view').textContent)), 'шифрование осталось включённым');
  console.log('errors:', errs);
  process.exit(errs.length ? 1 : 0);
})();
