'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { Updater, parseLatestYml, makeLatestYml, compareVersions, sha512File } = require('../src/core/updater');
const { createApi } = require('../src/core/api');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wh-upd-'));
const fakeOcr = { available: () => false, info: () => ({ available: false }), close: async () => {} };

/** Каталог «релиза»: фиктивный установщик + latest.yml через scripts/make-update-manifest.js. */
function makeRelease(version = '9.1.0') {
  const dir = tmp();
  const exe = path.join(dir, `Watch-Hub-Setup-${version}.exe`);
  fs.writeFileSync(exe, crypto.randomBytes(300 * 1024));
  execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'make-update-manifest.js'), dir]);
  return { dir, exe };
}

test('latest.yml: формат electron-builder, сравнение версий', async () => {
  const yml = makeLatestYml({ version: '1.2.3', file: 'Watch-Hub-Setup-1.2.3.exe', sha512: 'abc+/=', size: 42, releaseDate: '2026-12-07T00:00:00.000Z' });
  const m = parseLatestYml(yml);
  assert.deepStrictEqual(m, { version: '1.2.3', path: 'Watch-Hub-Setup-1.2.3.exe', sha512: 'abc+/=', size: 42, releaseDate: '2026-12-07T00:00:00.000Z' });
  // Как пишет сам electron-builder (files[] без path/sha512 верхнего уровня, кавычки)
  const eb = parseLatestYml("version: 0.7.0\nfiles:\n  - url: Watch-Hub-Setup-0.7.0.exe\n    sha512: 'Zm9v'\n    size: 100\nreleaseDate: '2027-01-01T00:00:00.000Z'\n");
  assert.strictEqual(eb.path, 'Watch-Hub-Setup-0.7.0.exe');
  assert.strictEqual(eb.sha512, 'Zm9v');
  assert.throws(() => parseLatestYml('version: x\npath: a.exe\nsha512: q'), /версии/);
  assert.throws(() => parseLatestYml('version: 1.0.0\npath: ../evil.exe\nsha512: q'), /каталогов/);
  assert.ok(compareVersions('0.6.0', '0.5.9') > 0);
  assert.ok(compareVersions('0.10.0', '0.9.0') > 0);
  assert.ok(compareVersions('1.0.0', '1.0.0-beta.1') > 0);
  assert.strictEqual(compareVersions('0.6.0', '0.6.0'), 0);
  const { dir, exe } = makeRelease('3.0.0');
  const fromScript = parseLatestYml(fs.readFileSync(path.join(dir, 'latest.yml'), 'utf8'));
  assert.strictEqual(fromScript.sha512, await sha512File(exe));
  assert.strictEqual(fromScript.size, fs.statSync(exe).size);
});

test('папка обновлений: проверка, загрузка с SHA-512, подмена файла обнаруживается', async () => {
  const { dir, exe } = makeRelease('9.1.0');
  const u = new Updater({ currentVersion: '0.6.0', downloadDir: path.join(tmp(), 'updates') });
  const info = await u.check({ source: 'folder', folder: dir });
  assert.ok(info.available);
  assert.strictEqual(info.version, '9.1.0');
  const dl = await u.download(info);
  assert.ok(fs.existsSync(dl.file) && !dl.reused);
  assert.strictEqual((await u.download(info)).reused, true, 'уже загруженный файл с верной суммой не качается повторно');
  assert.ok(!(await new Updater({ currentVersion: '9.1.0', downloadDir: tmp() }).check({ source: 'folder', folder: dir })).available);
  // Подмена установщика после публикации манифеста
  fs.appendFileSync(exe, 'x');
  await assert.rejects(new Updater({ currentVersion: '0.6.0', downloadDir: tmp() }).download(info), /Размер не совпадает|SHA-512|больше заявленного/);
  const buf = fs.readFileSync(exe); buf[10] ^= 1; fs.writeFileSync(exe, buf.subarray(0, buf.length - 1));
  await assert.rejects(new Updater({ currentVersion: '0.6.0', downloadDir: tmp() }).download(info), /SHA-512/);
  await assert.rejects(u.check({ source: 'folder', folder: path.join(dir, 'нет') }), /Нет файла/);
  await assert.rejects(u.check({ source: 'off' }), /выключены/);
});

test('веб-сервер и GitHub Releases: HTTPS-требование, редиректы, ассеты релиза', async (t) => {
  const { dir, exe } = makeRelease('9.2.0');
  const srv = http.createServer((req, res) => {
    if (req.url === '/soft/latest.yml') return res.end(fs.readFileSync(path.join(dir, 'latest.yml')));
    if (req.url === '/soft/Watch-Hub-Setup-9.2.0.exe') { res.writeHead(302, { Location: '/blob/x' }); return res.end(); }
    if (req.url === '/blob/x') return res.end(fs.readFileSync(exe));
    res.writeHead(404); res.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}/soft`;
  const u = new Updater({ currentVersion: '0.6.0', downloadDir: tmp() });
  await assert.rejects(u.check({ source: 'url', url: base }), /HTTPS/);
  const info = await u.check({ source: 'url', url: base + '/', allowHttp: true });
  assert.ok(info.available && info.location.href.endsWith('/soft/Watch-Hub-Setup-9.2.0.exe'));
  const dl = await u.download(info);
  assert.strictEqual(await sha512File(dl.file), await sha512File(exe));
  await assert.rejects(u.check({ source: 'url', url: base.replace('/soft', '/nope'), allowHttp: true }), /404/);

  // GitHub: API релиза → latest.yml и exe из ассетов (fetch подменён)
  const yml = fs.readFileSync(path.join(dir, 'latest.yml'), 'utf8');
  const calls = [];
  const fakeFetch = async (url) => {
    calls.push(url);
    if (url === 'https://api.github.com/repos/acme/wh/releases/latest') {
      return new Response(JSON.stringify({ tag_name: 'v9.2.0', body: 'Что нового: OCR', assets: [{ name: 'latest.yml', browser_download_url: 'https://gh/latest.yml' }, { name: 'Watch-Hub-Setup-9.2.0.exe', browser_download_url: 'https://gh/setup.exe' }] }), { status: 200 });
    }
    if (url === 'https://gh/latest.yml') return new Response(yml, { status: 200 });
    if (url === 'https://gh/setup.exe') return new Response(fs.readFileSync(exe), { status: 200 });
    if (url.includes('/repos/acme/empty/')) return new Response('{}', { status: 404 });
    return new Response('', { status: 500 });
  };
  const g = new Updater({ currentVersion: '0.6.0', downloadDir: tmp(), fetch: fakeFetch });
  const gi = await g.check({ source: 'github', repo: 'acme/wh' });
  assert.ok(gi.available && gi.notes.includes('OCR'));
  assert.ok((await g.download(gi)).file.endsWith('Watch-Hub-Setup-9.2.0.exe'));
  await assert.rejects(g.check({ source: 'github', repo: 'acme/empty' }), /нет опубликованных релизов/);
  await assert.rejects(g.check({ source: 'github', repo: 'bad repo' }), /владелец\/имя/);
});

test('подпись Authenticode: издатель должен совпадать с установленной версией', async () => {
  const sigs = {};
  const execFile = (cmd, args, opts, cb) => cb(null, JSON.stringify(sigs[opts.env.WH_SIG_FILE]));
  const u = new Updater({ currentVersion: '0.6.0', downloadDir: tmp(), execFile, currentExe: 'C:\\WH\\Watch-Hub.exe', platform: 'win32' });
  sigs['C:\\WH\\Watch-Hub.exe'] = { Status: 'Valid', Subject: 'CN=ООО ВотчКо', Thumbprint: 'A' };
  sigs['new.exe'] = { Status: 'Valid', Subject: 'CN=ООО ВотчКо', Thumbprint: 'B' };
  assert.ok((await u.verifySignature('new.exe')).ok, 'продлённый сертификат того же издателя');
  sigs['new.exe'] = { Status: 'Valid', Subject: 'CN=Evil Corp', Thumbprint: 'C' };
  assert.ok(!(await u.verifySignature('new.exe')).ok);
  sigs['new.exe'] = { Status: 'NotSigned', Subject: '' };
  assert.ok(!(await u.verifySignature('new.exe')).ok, 'неподписанный установщик для подписанной программы запрещён');
  sigs['C:\\WH\\Watch-Hub.exe'] = { Status: 'NotSigned', Subject: '' };
  const r = await u.verifySignature('new.exe');
  assert.ok(r.ok && /контрольная сумма/.test(r.note), 'обе версии без подписи — проверяется только SHA-512');
  sigs['new.exe'] = { Status: 'HashMismatch', Subject: '' };
  assert.ok(!(await u.verifySignature('new.exe')).ok);
  sigs['new.exe'] = { Status: 'UnknownError', Subject: '' };
  assert.ok(!(await u.verifySignature('new.exe')).ok, 'неопределённый статус установщика — отказ');
  sigs['new.exe'] = { Status: 'NotSigned', Subject: '' };
  sigs['C:\\WH\\Watch-Hub.exe'] = { Status: '' };
  const unk = await u.verifySignature('new.exe');
  assert.ok(!unk.ok && /Не удалось проверить/.test(unk.note), 'подпись текущей версии не определена — отказ, а не «без подписи»');
  // PowerShell вернул мусор / ошибку
  const broken = new Updater({ currentVersion: '0.6.0', downloadDir: tmp(), execFile: (c, a, o, cb) => { assert.ok(!Object.keys(o.env).some((k) => k.toLowerCase() === 'psmodulepath')); cb(new Error('boom'), ''); }, currentExe: 'x.exe', platform: 'win32' });
  process.env.PSModulePath = 'C:\\pwsh7\\Modules';
  try { assert.ok(!(await broken.verifySignature('new.exe')).ok); } finally { delete process.env.PSModulePath; }
  assert.strictEqual((await new Updater({ currentVersion: '1', downloadDir: tmp(), platform: 'linux' }).verifySignature('x')).checked, false);
});

test('API обновлений: только администратор, проверка → загрузка → установка через хук главного процесса', async (t) => {
  const { dir } = makeRelease('9.3.0');
  let installed = null;
  const api = createApi(tmp(), { ocr: fakeOcr, osAccount: 'u', appVersion: '0.6.0', installUpdate: (f) => { installed = f; } });
  t.after(() => api.close());
  const tok = (await api.dispatch('saveUser', { user: { login: 'admin', role: 'admin', password: 'Admin-1234' } })).token;
  await api.dispatch('saveUser', { user: { login: 'an', role: 'analyst', password: 'Analyst-123' } }, tok);
  const an = (await api.dispatch('login', { login: 'an', password: 'Analyst-123' })).token;
  await assert.rejects(api.dispatch('updateCheck', {}, an), (e) => e.code === 'FORBIDDEN');
  await assert.rejects(api.dispatch('updateDownload', {}, tok), /сначала «Проверить»/);
  await api.dispatch('saveUpdateSettings', { settings: { source: 'folder', folder: dir } }, tok);
  const chk = await api.dispatch('updateCheck', {}, tok);
  assert.ok(chk.available && !chk.location, 'путь к файлу не отдаётся интерфейсу');
  await api.dispatch('updateDownload', {}, tok);
  const r = await api.dispatch('updateInstall', {}, tok);
  assert.strictEqual(r.version, '9.3.0');
  await new Promise((res) => setTimeout(res, 400));
  assert.ok(installed && installed.endsWith('Watch-Hub-Setup-9.3.0.exe'));
  const st = await api.dispatch('getUpdate', {}, tok);
  assert.strictEqual(st.settings.lastResult.version, '9.3.0');
  const log = await api.dispatch('listAudit', {}, tok);
  assert.ok(log.some((a) => a.action === 'updateInstall' && a.actor === 'admin'));
  // Автопроверка раз в сутки — только если включена
  assert.strictEqual(await api.updateAutoTick(), null);
});
