#!/usr/bin/env node
'use strict';
/**
 * Формирует latest.yml (формат electron-builder) для автообновления Watch-Hub.
 *
 *   node scripts/make-update-manifest.js <каталог с Watch-Hub-Setup-*.exe> [--version X.Y.Z] [--out <файл>]
 *
 * --version переопределяет версию в манифесте (используется в CI-смоуке: «версия 99.0.0» → обновление доступно).
 * Публикация: положите latest.yml рядом с установщиком в сетевую папку / на веб-сервер, либо прикрепите к релизу GitHub
 * (делает job «release» в .github/workflows/build.yml для тегов v*).
 */
const fs = require('fs');
const path = require('path');
const { makeLatestYml, sha512File } = require('../src/core/updater');

(async () => {
  const args = process.argv.slice(2);
  const dir = args.find((a) => !a.startsWith('--')) || 'dist';
  const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
  const exe = fs.readdirSync(dir).filter((f) => /^Watch-Hub-Setup-[\w.-]+\.exe$/i.test(f)).sort().pop();
  if (!exe) { console.error('Не найден Watch-Hub-Setup-*.exe в ' + dir); process.exit(1); }
  const version = opt('--version') || exe.replace(/^Watch-Hub-Setup-/i, '').replace(/\.exe$/i, '');
  const file = path.join(dir, exe);
  const yml = makeLatestYml({ version, file: exe, sha512: await sha512File(file), size: fs.statSync(file).size });
  const out = opt('--out') || path.join(dir, 'latest.yml');
  fs.writeFileSync(out, yml);
  console.log(`${out}: version ${version}, ${exe}, ${fs.statSync(file).size} bytes`);
})().catch((e) => { console.error(e); process.exit(1); });
