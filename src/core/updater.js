'use strict';
/**
 * Обновление Watch-Hub (v0.6.0) — без внешних зависимостей.
 *
 * Источники (настройка «update.source»):
 *   github — GitHub Releases публичного репозитория (api.github.com → latest.yml + Setup.exe из ассетов релиза);
 *   url    — внутренний веб-сервер: <url>/latest.yml и установщик рядом;
 *   folder — сетевая папка (\\server\share\watchhub) или локальный каталог с latest.yml и установщиком;
 *   off    — обновления выключены (по умолчанию: программа сама в сеть не ходит).
 *
 * latest.yml — формат electron-builder (version, path, sha512 [base64], size, files[]);
 * его формирует scripts/make-update-manifest.js в CI.
 *
 * Проверки перед установкой: размер и SHA-512 из манифеста; на Windows — подпись Authenticode:
 * если текущий Watch-Hub.exe подписан, установщик обязан иметь действительную подпись того же издателя.
 * Установка: Setup.exe --updated /S --force-run (тихая установка NSIS и перезапуск программы) — запускает main.js.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');

const SOURCES = ['off', 'github', 'url', 'folder'];

/** Разбор latest.yml (подмножество YAML, которое пишет electron-builder и наш скрипт). */
function parseLatestYml(text) {
  const out = { files: [] };
  let inFiles = false;
  let cur = null;
  const val = (v) => String(v).trim().replace(/^(['"])(.*)\1$/, '$2');
  for (const raw of String(text).split(/\r?\n/)) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const top = raw.match(/^([A-Za-z][\w]*):\s*(.*)$/);
    if (top) {
      inFiles = top[1] === 'files' && top[2] === '';
      if (!inFiles) out[top[1]] = val(top[2]);
      cur = null;
      continue;
    }
    if (inFiles) {
      const item = raw.match(/^\s*-\s+([\w]+):\s*(.*)$/);
      const prop = raw.match(/^\s+([\w]+):\s*(.*)$/);
      if (item) { cur = { [item[1]]: val(item[2]) }; out.files.push(cur); } else if (prop && cur) cur[prop[1]] = val(prop[2]);
    }
  }
  const f = out.files[0] || {};
  const m = {
    version: out.version || '',
    path: out.path || f.url || '',
    sha512: out.sha512 || f.sha512 || '',
    size: Number(f.size || out.size || 0) || 0,
    releaseDate: out.releaseDate || '',
  };
  if (!/^\d+\.\d+\.\d+/.test(m.version)) throw new Error('В latest.yml нет корректной версии');
  if (!m.path) throw new Error('В latest.yml не указан файл установщика (path)');
  if (!m.sha512) throw new Error('В latest.yml нет контрольной суммы sha512');
  if (/[\\/]/.test(m.path) && !/^https?:\/\//.test(m.path)) throw new Error('Имя установщика в latest.yml не должно содержать каталогов');
  return m;
}

function makeLatestYml({ version, file, sha512, size, releaseDate }) {
  return [
    `version: ${version}`, 'files:', `  - url: ${file}`, `    sha512: ${sha512}`, `    size: ${size}`,
    `path: ${file}`, `sha512: ${sha512}`, `releaseDate: '${releaseDate || new Date().toISOString()}'`, '',
  ].join('\n');
}

/** Сравнение версий x.y.z[-pre]: >0 если a новее b. */
function compareVersions(a, b) {
  const pa = String(a).split('-'), pb = String(b).split('-');
  const na = pa[0].split('.').map(Number), nb = pb[0].split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((na[i] || 0) !== (nb[i] || 0)) return (na[i] || 0) - (nb[i] || 0);
  if (pa[1] && !pb[1]) return -1; // 1.0.0-beta < 1.0.0
  if (!pa[1] && pb[1]) return 1;
  return String(pa[1] || '').localeCompare(String(pb[1] || ''));
}

/** SHA-512 файла в base64 (как в latest.yml). */
function sha512File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha512');
    fs.createReadStream(file).on('data', (c) => h.update(c)).on('error', reject).on('end', () => resolve(h.digest('base64')));
  });
}

class Updater {
  /**
   * @param {object} o
   * @param {string} o.currentVersion
   * @param {string} o.downloadDir — куда скачивать установщики
   * @param {Function} [o.fetch] — fetch(url, init) (в Electron — net.fetch: системный прокси и сертификаты Windows)
   * @param {Function} [o.execFile] — для проверки подписи (PowerShell)
   * @param {string} [o.currentExe] — путь к работающему Watch-Hub.exe
   */
  constructor({ currentVersion, downloadDir, fetch, execFile, currentExe, platform = process.platform }) {
    this.currentVersion = currentVersion;
    this.downloadDir = downloadDir;
    this.fetch = fetch || globalThis.fetch;
    this.execFile = execFile;
    this.currentExe = currentExe;
    this.platform = platform;
  }

  async _get(url, { json = false, timeoutMs = 20000 } = {}) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await this.fetch(url, { headers: { 'User-Agent': 'Watch-Hub-Updater', Accept: json ? 'application/vnd.github+json' : '*/*' }, redirect: 'follow', signal: ctrl.signal });
      if (r.status === 404) { const e = new Error(`Не найдено (404): ${url}`); e.status = 404; throw e; }
      if (!r.ok) throw new Error(`Сервер ответил ${r.status} для ${url}`);
      return json ? r.json() : r.text();
    } catch (e) {
      if (e.name === 'AbortError') throw new Error(`Нет ответа за ${timeoutMs / 1000} с: ${url}`);
      throw e;
    } finally { clearTimeout(t); }
  }

  /** Проверить наличие новой версии. */
  async check(settings) {
    const s = settings || {};
    let m;
    let location;
    let notes = '';
    if (s.source === 'github') {
      const repo = String(s.repo || '').trim();
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('Укажите репозиторий в виде владелец/имя');
      let rel;
      try { rel = await this._get(`https://api.github.com/repos/${repo}/releases/latest`, { json: true }); } catch (e) {
        if (e.status === 404) throw new Error(`В репозитории ${repo} нет опубликованных релизов`);
        throw e;
      }
      const assets = rel.assets || [];
      const yml = assets.find((a) => a.name === 'latest.yml');
      if (!yml) throw new Error(`В релизе ${rel.tag_name} нет latest.yml`);
      m = parseLatestYml(await this._get(yml.browser_download_url));
      const exe = assets.find((a) => a.name === m.path);
      if (!exe) throw new Error(`В релизе ${rel.tag_name} нет файла ${m.path}`);
      location = { kind: 'url', href: exe.browser_download_url };
      notes = String(rel.body || '').slice(0, 4000);
    } else if (s.source === 'url') {
      const base = String(s.url || '').trim().replace(/\/+$/, '');
      if (!/^https?:\/\//i.test(base)) throw new Error('Укажите адрес вида https://server/watchhub');
      if (/^http:\/\//i.test(base) && !s.allowHttp) throw new Error('Используйте HTTPS: по HTTP установщик можно подменить (контрольная сумма приходит тем же каналом)');
      m = parseLatestYml(await this._get(base + '/latest.yml'));
      location = { kind: 'url', href: /^https?:\/\//.test(m.path) ? m.path : base + '/' + encodeURIComponent(m.path) };
    } else if (s.source === 'folder') {
      const dir = String(s.folder || '').trim();
      if (!dir) throw new Error('Укажите папку с обновлениями (например, \\\\server\\soft\\Watch-Hub)');
      const f = path.join(dir, 'latest.yml');
      if (!fs.existsSync(f)) throw new Error(`Нет файла ${f}`);
      m = parseLatestYml(fs.readFileSync(f, 'utf8'));
      location = { kind: 'file', href: path.join(dir, m.path) };
    } else {
      throw new Error('Обновления выключены — выберите источник');
    }
    return {
      currentVersion: this.currentVersion, version: m.version, available: compareVersions(m.version, this.currentVersion) > 0,
      file: path.basename(m.path), sha512: m.sha512, size: m.size, releaseDate: m.releaseDate, notes, location, source: s.source,
      checkedAt: new Date().toISOString(),
    };
  }

  /** Скачать (или скопировать из папки) установщик и проверить размер и SHA-512. */
  async download(info, { onProgress } = {}) {
    if (!info || !info.location || !info.sha512) throw new Error('Сначала проверьте наличие обновления');
    if (!/^Watch-Hub-Setup-[\w.-]+\.exe$/i.test(info.file)) throw new Error('Неожиданное имя установщика: ' + info.file);
    fs.mkdirSync(this.downloadDir, { recursive: true });
    const dest = path.join(this.downloadDir, info.file);
    if (fs.existsSync(dest) && (await sha512File(dest)) === info.sha512) return { file: dest, reused: true, sha512: info.sha512 };
    const part = dest + '.part';
    const h = crypto.createHash('sha512');
    let got = 0;
    let src;
    if (info.location.kind === 'file') {
      if (!fs.existsSync(info.location.href)) throw new Error('Нет файла ' + info.location.href);
      src = fs.createReadStream(info.location.href);
    } else {
      const r = await this.fetch(info.location.href, { headers: { 'User-Agent': 'Watch-Hub-Updater' }, redirect: 'follow' });
      if (!r.ok) throw new Error(`Загрузка: сервер ответил ${r.status}`);
      src = r.body && typeof r.body.getReader === 'function' ? Readable.fromWeb(r.body) : r.body;
    }
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(part);
      src.on('data', (c) => {
        h.update(c);
        got += c.length;
        if (info.size && got > info.size) src.destroy(new Error('Файл больше заявленного в манифесте'));
        if (onProgress) onProgress(got, info.size);
      });
      src.on('error', (e) => { out.destroy(); reject(e); });
      out.on('error', reject);
      out.on('finish', resolve);
      src.pipe(out);
    }).catch((e) => { try { fs.unlinkSync(part); } catch (_) { /* нет файла */ } throw e; });
    const sum = h.digest('base64');
    if (info.size && got !== info.size) { fs.unlinkSync(part); throw new Error(`Размер не совпадает: ${got} вместо ${info.size}`); }
    if (sum !== info.sha512) { fs.unlinkSync(part); throw new Error('Контрольная сумма SHA-512 не совпадает — файл повреждён или подменён'); }
    fs.renameSync(part, dest);
    return { file: dest, reused: false, sha512: sum, bytes: got };
  }

  /** Подписи Authenticode установщика и текущего exe (только Windows). */
  async verifySignature(file) {
    if (this.platform !== 'win32' || !this.execFile) return { checked: false, ok: true, note: 'Проверка подписи доступна только в Windows' };
    const ps = (target) => new Promise((resolve) => {
      const script = "$s = Get-AuthenticodeSignature -LiteralPath $env:WH_SIG_FILE; [pscustomobject]@{ Status = [string]$s.Status; Subject = if ($s.SignerCertificate) { $s.SignerCertificate.Subject } else { '' }; Thumbprint = if ($s.SignerCertificate) { $s.SignerCertificate.Thumbprint } else { '' } } | ConvertTo-Json -Compress";
      // PSModulePath не передаём: если приложение запущено из PowerShell 7, Windows PowerShell 5.1 иначе пытается загрузить
      // модуль Microsoft.PowerShell.Security от pwsh 7 и Get-AuthenticodeSignature не работает (так было в CI #17).
      const env = { ...process.env, WH_SIG_FILE: target };
      for (const k of Object.keys(env)) if (k.toLowerCase() === 'psmodulepath') delete env[k];
      this.execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env, timeout: 30000, windowsHide: true },
        (err, stdout) => {
          let r = null;
          try { r = JSON.parse(String(stdout).trim()); } catch (_) { /* ниже */ }
          resolve(r && r.Status ? r : { Status: 'Unknown', Subject: '', error: err ? err.message : 'нет ответа PowerShell' });
        });
    });
    const next = await ps(file);
    const cur = this.currentExe ? await ps(this.currentExe) : { Status: 'Unknown' };
    const res = { checked: true, installer: next, current: cur };
    const known = (x) => x.Status === 'Valid' || x.Status === 'NotSigned';
    if (!known(cur) || (next.Status !== 'HashMismatch' && !known(next))) {
      // Не удалось определить подпись (PowerShell недоступен, политика и т.п.) — нельзя отличить «подписано тем же издателем» от подмены
      res.ok = false;
      res.note = `Не удалось проверить цифровую подпись (текущая версия: ${cur.Status}, установщик: ${next.Status}${next.error || cur.error ? '; ' + (next.error || cur.error) : ''}) — установка запрещена`;
    } else if (cur.Status === 'Valid') {
      res.ok = next.Status === 'Valid' && next.Subject === cur.Subject;
      res.note = res.ok ? `Подпись действительна: ${next.Subject}` : `Подпись установщика (${next.Status}${next.Subject ? ', ' + next.Subject : ''}) не совпадает с издателем установленной программы (${cur.Subject}) — установка запрещена`;
    } else {
      res.ok = next.Status !== 'HashMismatch';
      res.note = next.Status === 'Valid' ? `Установщик подписан: ${next.Subject}` : res.ok ? 'Установщик без цифровой подписи (как и текущая версия) — проверена только контрольная сумма' : 'Подпись установщика повреждена (HashMismatch)';
    }
    return res;
  }
}

module.exports = { Updater, parseLatestYml, makeLatestYml, compareVersions, sha512File, SOURCES };
