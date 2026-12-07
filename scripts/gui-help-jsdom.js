'use strict';
// Проверка справки в браузерном окружении (jsdom) на демо-данных: чек-лист, вопросы и ответы, руководство, F1.
// Запуск: WATCHHUB_DATA=$(mktemp -d) PORT=5174 node dev/server.js; затем загрузить демо и
//   WH_URL=http://localhost:5174/ NODE_PATH=<jsdom>/node_modules node scripts/gui-help-jsdom.js
const BASE = process.env.WH_URL || 'http://localhost:5173/';
const { JSDOM, VirtualConsole } = require('jsdom');
const vc = new VirtualConsole();
const errs = [];
vc.on('jsdomError', (e) => errs.push(String(e.message || e)));
const check = (c, m) => {
  console.log((c ? 'ok   ' : 'FAIL ') + m);
  if (!c) errs.push(m);
};
(async () => {
  const dom = await JSDOM.fromURL(BASE, {
    runScripts: 'dangerously',
    resources: 'usable',
    pretendToBeVisual: true,
    virtualConsole: vc,
    beforeParse(w) {
      w.fetch = (u, o) => fetch(new URL(u, BASE), o);
      w.ResizeObserver = class {
        observe() {}
        disconnect() {}
      };
      w.HTMLCanvasElement.prototype.getContext = () => new Proxy({}, { get: () => () => ({}) });
      w.confirm = () => true;
      w.Element.prototype.scrollIntoView = function () {
        w.__scrolled = this.id || this.textContent.slice(0, 30);
      };
    },
  });
  const w = dom.window,
    d = w.document,
    wait = (ms) => new Promise((r) => setTimeout(r, ms)),
    $ = (s) => d.querySelector(s),
    $$ = (s) => [...d.querySelectorAll(s)];
  await wait(2500);
  check(!!$('#dSetup') && /Внедрение: \d+ из \d+/.test($('.setup-mini').textContent), 'обзор: полоса внедрения');
  $('#dSetup').click();
  await wait(1200);
  check($('#viewTitle').textContent === 'Инструкция по внедрению', 'кнопка на обзоре открывает инструкцию');
  check($$('#helpDoc h3[data-step]').length === 27, 'инструкция: 27 шагов (' + $$('#helpDoc h3[data-step]').length + ')');
  check($$('#helpDoc .dstep').length === 16, 'отметки состояния у 16 шагов (' + $$('#helpDoc .dstep').length + ')');
  check(/демо-данные/.test($('.deploy-head').textContent), 'баннер демо');
  check($$('.help-toc a[data-step]').length === 27, 'оглавление: 27 шагов');
  check(!!$('#helpDoc pre') && /NT AUTHORITY|ExecutionPolicy Bypass/.test($('#helpDoc pre').textContent), 'команда назначенного задания — отдельным блоком');
  w.__scrolled = null;
  $('.help-toc a[data-step="17"]').click();
  await wait(200);
  check(/^h-шаг-17-/.test(w.__scrolled || ''), 'переход к шагу 17 из оглавления: ' + w.__scrolled);
  const legal = () => $('[data-check="legal"]');
  check(!legal().classList.contains('done') && /Не выполнено/.test(legal().textContent), 'шаг 2 не выполнен');
  $('[data-mark="legal"]').click();
  await wait(1200);
  check(legal().classList.contains('done') && $('h3[data-step="2"]').classList.contains('step-done'), 'ручная отметка шага 2');
  check(/^h-шаг-2-/.test(w.__scrolled || ''), 'после отметки — остаёмся на шаге 2: ' + w.__scrolled);
  $('[data-mark="legal"]').click();
  await wait(1200);
  check(!legal().classList.contains('done'), 'снятие отметки');
  let saved = null;
  w.API.save = (name, content) => { saved = { name, content }; };
  $('#dpSave').click();
  check(saved && /Инструкция по внедрению/.test(saved.name) && /<h1[^>]*>Инструкция по внедрению Watch-Hub/.test(saved.content) && !/dstep|data-mark/.test(saved.content), 'сохранить файлом: чистый HTML');
  $('[data-check="mail"] [data-go="connectors"]').click();
  await wait(1200);
  check($('#viewTitle').textContent.startsWith('Коннекторы'), 'кнопка шага открывает «Коннекторы»');
  $('[data-view="help"]').click();
  await wait(900);
  check(!$('[data-htab="setup"]') && $('.htab.active').dataset.htab === 'faq', 'справка открывается на вопросах и ответах');
  $('[data-htab="guide"]').click();
  await wait(1500);
  w.__scrolled = null;
  [...$$('#helpDoc a[data-md-link]')].find((a) => a.dataset.mdLink.startsWith('#9-')).click();
  await wait(200);
  check($('.htab.active').dataset.htab === 'guide', 'переход к руководству из шага');
  check(/^h-9-/.test(w.__scrolled || ''), 'ссылка «Содержания» руководства: ' + w.__scrolled);
  check($$('#helpDoc table').length > 15 && $$('.help-toc nav a').length > 50, 'руководство: таблицы и оглавление');
  $('#helpQ').value = 'журналирующ';
  $('#helpQ').dispatchEvent(new w.Event('input'));
  await wait(200);
  check($$('#helpHits a.hit').length > 0, 'поиск по руководству: ' + $$('#helpHits a.hit').length);
  $('#helpHits a.hit').click();
  await wait(200);
  check(!!w.__scrolled, 'переход к результату поиска');
  // ссылки «Содержание» внутри руководства
  const tocLink = [...$$('#helpDoc a[data-md-link]')].find((a) => a.dataset.mdLink.startsWith('#7-'));
  w.__scrolled = null;
  tocLink.click();
  await wait(200);
  check(/^h-7-/.test(w.__scrolled || ''), 'ссылка из «Содержания»: ' + w.__scrolled);
  // FAQ
  $('[data-htab="faq"]').click();
  await wait(1200);
  const n = $$('#helpDoc details.faq').length;
  check(n >= 45, 'вопросы и ответы: ' + n);
  $('#helpQ').value = 'пароль';
  $('#helpQ').dispatchEvent(new w.Event('input'));
  await wait(200);
  const vis = $$('#helpDoc details.faq').filter((x) => x.style.display !== 'none');
  check(vis.length > 3 && vis.length < n && vis.every((x) => x.open), 'поиск «пароль»: ' + vis.length);
  const appLink = [...$$('#helpDoc a[data-md-link]')].find((a) => a.dataset.mdLink === 'app:admin');
  appLink.click();
  await wait(1000);
  check($('#viewTitle').textContent.startsWith('Администрирование'), 'ссылка app:admin открывает раздел');
  $('[data-view="help"]').click();
  await wait(800);
  $('[data-htab="faq"]').click();
  await wait(800);
  const gl = [...$$('#helpDoc a[data-md-link]')].find((a) => a.dataset.mdLink === 'GUIDE.md#12.5');
  w.__scrolled = null;
  gl.click();
  await wait(1500);
  check($('.htab.active').dataset.htab === 'guide' && /^h-125-/.test(w.__scrolled || ''), 'ссылка из ответа на руководство 12.5: ' + w.__scrolled);
  for (const t of ['data_format', 'detection', 'legal']) {
    $(`[data-htab="${t}"]`).click();
    await wait(800);
    check($$('#helpDoc h2').length > 1, 'вкладка ' + t + ': ' + $$('#helpDoc h2').length + ' разделов');
  }
  // F1 / кнопка справки
  $('[data-view="timeline"]').click();
  await wait(1500);
  w.__scrolled = null;
  $('#btnHelp').click();
  await wait(1500);
  check(/^h-1011-/.test(w.__scrolled || ''), '«? Справка» на «Хронологии» → 10.11: ' + w.__scrolled);
  $('[data-view="policies"]').click();
  await wait(900);
  w.__scrolled = null;
  d.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'F1' }));
  await wait(1500);
  check(/^h-8-/.test(w.__scrolled || ''), 'F1 на «Политиках» → 8: ' + w.__scrolled);
  const unresolved = [...$$('#helpDoc a[data-md-link]')].length;
  check(unresolved > 0, 'ссылки отрисованы');
  console.log('errors', errs);
  process.exit(errs.length ? 1 : 0);
})();
