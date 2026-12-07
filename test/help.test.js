'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Markdown = require('../src/renderer/markdown');
const { createApi } = require('../src/core/api');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const fakeOcr = {
  available: () => false,
  info: () => ({ available: false, engine: '', loaded: false }),
  close: async () => {},
};
const mk = (dir) => createApi(dir, { ocr: fakeOcr, osAccount: 'CORP\\ivanov' });
const code = async (p) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e.code || e.message;
  }
};
const guideSections = () =>
  new Set(
    Markdown.render(read('docs/GUIDE.md'))
      .toc.map((t) => t.num)
      .filter(Boolean),
  );

test('markdown: экранирование, ссылки, таблицы, списки, код, якоря как на GitHub', () => {
  const r = Markdown.render(
    [
      '# Заголовок',
      '',
      '## 9.2. Почта: журналирующий ящик (IMAP)',
      '',
      'Текст <script>alert(1)</script> **жирный** и *курсив*, `<b>код</b>`, [опасно](javascript:alert(1)), [сайт](https://example.com), [раздел](GUIDE.md#9.2), [экран](app:data).',
      '',
      '| A | B |',
      '|---|---|',
      '| `x|y` | 2 \\| 3 |',
      '',
      '* пункт 1',
      '  продолжение',
      '  * вложенный',
      '* пункт 2',
      '',
      '1. первый',
      '2. второй',
      '',
      '```',
      '<i>как есть</i>',
      '```',
      '',
      '> цитата',
    ].join('\n'),
  );
  assert.ok(!/<script>/.test(r.html) && /&lt;script&gt;/.test(r.html));
  assert.ok(!/javascript:/.test(r.html.replace(/&lt;[^&]*&gt;/g, '')) || !/href="javascript/.test(r.html));
  assert.match(r.html, /<b>жирный<\/b> и <i>курсив<\/i>/);
  assert.match(r.html, /<code>&lt;b&gt;код&lt;\/b&gt;<\/code>/);
  assert.match(r.html, /href="https:\/\/example.com"[^>]*target="_blank"/);
  assert.match(r.html, /data-md-link="GUIDE.md#9.2"/);
  assert.match(r.html, /data-md-link="app:data"/);
  assert.match(r.html, /<td><code>x\|y<\/code><\/td><td>2 \| 3<\/td>/);
  assert.match(r.html, /<li>пункт 1 продолжение<ul><li>вложенный<\/li><\/ul><\/li><li>пункт 2<\/li>/);
  assert.match(r.html, /<ol><li>первый<\/li><li>второй<\/li><\/ol>/);
  assert.match(r.html, /<pre><code>&lt;i&gt;как есть&lt;\/i&gt;<\/code><\/pre>/);
  assert.match(r.html, /<blockquote><p>цитата<\/p><\/blockquote>/);
  assert.deepStrictEqual(r.toc[1], {
    level: 2,
    text: '9.2. Почта: журналирующий ящик (IMAP)',
    id: '92-почта-журналирующий-ящик-imap',
    num: '9.2',
  });
});

test('справочные документы: входят в установщик, без «сырого» Markdown, все внутренние ссылки ведут на существующие разделы', () => {
  const pkg = JSON.parse(read('package.json'));
  const bundled = pkg.build.extraResources.find((x) => x.from === 'docs').filter;
  for (const f of ['DEPLOYMENT.md', 'GUIDE.md', 'FAQ.md', 'DATA_FORMAT.md', 'LEGAL.md', 'DETECTION_MECHANISMS.md']) {
    assert.ok(bundled.includes(f), f + ' в extraResources');
    const html = Markdown.render(read('docs/' + f))
      .html.replace(/<pre>[\s\S]*?<\/pre>/g, '')
      .replace(/<code>[\s\S]*?<\/code>/g, '');
    assert.ok(!/\*\*|\]\(|<p>\|/.test(html), f + ': остался неразобранный Markdown');
  }
  const sections = guideSections();
  // «Содержание» руководства
  const guide = Markdown.render(read('docs/GUIDE.md'));
  const ids = new Set(guide.toc.map((t) => t.id));
  const anchors = [...read('docs/GUIDE.md').matchAll(/\]\(#([^)]+)\)/g)].map((m) => m[1]);
  assert.ok(anchors.length >= 15);
  for (const a of anchors) assert.ok(ids.has(a), 'якорь руководства #' + a);
  // ссылки из вопросов и ответов
  const faq = read('docs/FAQ.md');
  const refs = [...faq.matchAll(/\]\(GUIDE\.md#([\d.]+)\)/g)].map((m) => m[1]);
  assert.ok(refs.length >= 40, 'ссылок на руководство: ' + refs.length);
  for (const n of refs) assert.ok(sections.has(n), 'FAQ → руководство ' + n);
  const views = new Set([...read('src/renderer/index.html').matchAll(/data-view="(\w+)"/g)].map((m) => m[1]));
  for (const m of faq.matchAll(/\]\(app:(\w+)\)/g)) assert.ok(views.has(m[1]), 'FAQ → экран ' + m[1]);
  assert.ok(Markdown.render(faq).toc.filter((t) => t.level === 3).length >= 45, 'вопросов в FAQ');
  // кнопка «Справка» в каждом экране ведёт на существующий раздел
  const app = read('src/renderer/app.js');
  const map = /const HELP_SECTIONS = \{([^}]+)\}/.exec(app)[1];
  for (const m of map.matchAll(/(\w+): '([\d.]+)'/g)) {
    assert.ok(views.has(m[1]), 'экран ' + m[1]);
    assert.ok(sections.has(m[2]), `справка экрана ${m[1]} → раздел ${m[2]}`);
  }
});

test('markdown: блок кода внутри пункта списка выводится отдельным блоком без отступа', () => {
  const r = Markdown.render(['1. Задание:', '   * программа `powershell.exe`, аргументы:', '   ```', '   -NoProfile -Command "& \'x\'"', '   ```', '2. Дальше'].join('\n'));
  assert.match(r.html, /<ol><li>Задание:<ul><li>программа <code>powershell.exe<\/code>, аргументы:<\/li><\/ul><pre><code>-NoProfile -Command &quot;&amp; 'x'&quot;<\/code><\/pre><\/li><li>Дальше<\/li><\/ol>/);
});

test('инструкция по внедрению: 27 шагов по порядку, у каждого кто/время/результат, связь с автоматическими отметками', async (t) => {
  const md = read('docs/DEPLOYMENT.md');
  const r = Markdown.render(md);
  const steps = r.toc.filter((x) => x.level === 3 && /^Шаг \d+\./.test(x.text)).map((x) => Number(/\d+/.exec(x.text)[0]));
  assert.deepStrictEqual(steps, Array.from({ length: 27 }, (_, k) => k + 1), 'шаги идут подряд с 1');
  const parts = md.split(/^### Шаг \d+\./m).slice(1);
  parts.forEach((p, k) => {
    const body = p.split(/^#{2,3} /m)[0];
    assert.match(body, /\*\*Кто:\*\*/, `шаг ${k + 1}: кто`);
    if (k + 1 !== 26 && k + 1 !== 27) assert.match(body, /\*\*Результат:\*\*/, `шаг ${k + 1}: результат`);
  });
  // все ссылки «шаг N» в тексте указывают на существующие шаги
  for (const m of md.matchAll(/шаг(?:и|е|а)? (\d+)/gi)) assert.ok(Number(m[1]) >= 1 && Number(m[1]) <= 27, 'ссылка на шаг ' + m[1]);
  // соответствие шагов и автоматических проверок (app.js) — все проверки чек-листа привязаны к шагам
  const app = read('src/renderer/app.js');
  const map = Object.fromEntries([.../const DEPLOY_CHECKS = \{([^}]+)\}/.exec(app)[1].matchAll(/(\d+): '(\w+)'/g)].map((m) => [m[2], Number(m[1])]));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-deploy-'));
  const api = mk(dir);
  t.after(() => api.close());
  const c = api.getSetupChecklist();
  assert.deepStrictEqual(Object.keys(map).sort(), c.steps.map((s) => s.id).sort(), 'каждая проверка привязана к шагу');
  const titles = Object.fromEntries(r.toc.filter((x) => x.level === 3).map((x) => [Number((/^Шаг (\d+)\./.exec(x.text) || [])[1]), x.text]));
  const KEY = { org: /ответственн/i, legal: /правов/i, admins: /администратор/i, encryption: /шифрован/i, orgPolicy: /организац/i, competitors: /конкурент/i,
    protected: /документ/i, employees: /сотрудник/i, mail: /почт/i, winlogs: /журналы Windows/i, proxy: /прокси/i, onec: /1С/, realData: /анализ/i,
    verdicts: /инцидент/i, backup: /резерв/i, updates: /обновлен/i };
  for (const [id, n] of Object.entries(map)) assert.match(titles[n], KEY[id], `шаг ${n} «${titles[n]}» ↔ проверка ${id}`);
  // в инструкции упомянуты реальные кнопки и блоки интерфейса
  for (const label of ['Сохранить пользователя', 'Зашифровать хранилище', 'Сохранить политики', 'Проверить подключение', 'Синхронизировать сейчас', 'Загрузить демо-данные', 'Очистить данные', 'Выгрузить', 'Шаблоны CSV']) {
    assert.ok(md.includes(label) && app.includes(label), 'кнопка «' + label + '»');
  }
  assert.strictEqual((await api.dispatch('getDoc', { name: 'DEPLOYMENT' }, null)).text, md);
});

test('чек-лист внедрения: автоматические отметки, ручные шаги, демо, права, getDoc без входа', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-help-'));
  let api = mk(dir);
  t.after(() => api.close());
  const sections = guideSections();
  const byId = () => Object.fromEntries(api.getSetupChecklist().steps.map((s) => [s.id, s]));

  let c = api.getSetupChecklist();
  assert.strictEqual(c.steps.length, 16);
  assert.strictEqual(c.done, 0);
  assert.strictEqual(c.isDemo, false);
  for (const s of c.steps) {
    assert.ok(sections.has(s.guide), `шаг ${s.id} → руководство ${s.guide}`);
    assert.ok(s.title && s.state && s.how.length >= 2, 'шаг ' + s.id + ' описан');
  }
  assert.match(byId().orgPolicy.state, /пример/);

  // демо: ничего не засчитывается, кроме настроек безопасности
  api.loadDemo();
  c = api.getSetupChecklist();
  assert.strictEqual(c.isDemo, true);
  assert.ok(c.steps.filter((s) => s.id !== 'updates').every((s) => !s.done));
  assert.match(byId().employees.state, /демо/);

  // реальная настройка
  api.clearData();
  const pol = api.getPolicy();
  api.savePolicy({
    policy: {
      ...pol,
      companyName: 'ООО «Ромашка»',
      companyDomains: ['romashka.by'],
      competitors: [{ name: 'ООО «Лютик»', domains: ['lutik.by'], keywords: [] }],
    },
  });
  await api.importFiles({
    files: [
      {
        name: 'events.json',
        base64: Buffer.from(
          JSON.stringify([
            {
              id: 'R1',
              ts: '2026-12-01T10:00:00',
              user: 'petrov',
              channel: 'email',
              from: 'petrov@romashka.by',
              to: ['x@lutik.by'],
              subject: 'Прайс',
            },
            {
              id: 'R2',
              ts: '2026-12-01T11:00:00',
              user: 'petrov',
              channel: 'usb',
              action: 'copy',
              device: 'Kingston',
              files: 120,
            },
          ]),
        ).toString('base64'),
      },
    ],
  });
  await api.importFiles({
    files: [
      {
        name: 'employees.csv',
        base64: Buffer.from('login;name;department;emails\npetrov;Петров П.;Продажи;petrov@romashka.by\n').toString('base64'),
      },
    ],
  });
  const first = await api.dispatch('saveUser', {
    user: { login: 'admin', role: 'admin', password: 'Admin-1234' },
  });
  const adm = first.token;
  await api.dispatch('exportData', {}, adm);
  const s = byId();
  for (const id of ['orgPolicy', 'competitors', 'employees', 'mail', 'winlogs', 'realData', 'admins', 'backup'])
    assert.ok(s[id].done, id + ' выполнен: ' + s[id].state);
  for (const id of ['encryption', 'protected', 'proxy', 'onec', 'verdicts', 'legal', 'org']) assert.ok(!s[id].done, id + ' не выполнен');
  assert.match(s.admins.warn, /второй администратор/);

  // ручные шаги: только администратор, переживают очистку, демо и перезапуск
  await api.dispatch('saveUser', { user: { login: 'petrov.sb', role: 'analyst', password: 'Analyst-123' } }, adm);
  const an = (await api.dispatch('login', { login: 'petrov.sb', password: 'Analyst-123' })).token;
  assert.strictEqual((await api.dispatch('getSetupChecklist', {}, an)).steps.length, 16);
  assert.strictEqual(await code(api.dispatch('setSetupStep', { id: 'legal', done: true }, an)), 'FORBIDDEN');
  await api.dispatch('setSetupStep', { id: 'legal', done: true }, adm);
  assert.match(await code(api.dispatch('setSetupStep', { id: 'admins', done: true }, adm)), /автоматически/);
  api.clearData();
  api.loadDemo();
  assert.ok(byId().legal.done, 'отметка пережила очистку и демо');
  api.close();
  api = mk(dir);
  assert.ok(byId().legal.done, 'отметка пережила перезапуск');
  assert.ok(api.listAudit().some((a) => /Чек-лист внедрения: шаг «legal» отмечен/.test(a.details || '')));

  // справка доступна без входа (экран входа), неизвестные документы — нет
  const doc = await api.dispatch('getDoc', { name: 'FAQ' }, null);
  assert.match(doc.text, /^# Watch-Hub: вопросы и ответы/);
  assert.match(await code(api.dispatch('getDoc', { name: '../../package' }, null)), /Неизвестный справочный документ/);
  assert.strictEqual(await code(api.dispatch('getSetupChecklist', {}, null)), 'AUTH_REQUIRED');
});
