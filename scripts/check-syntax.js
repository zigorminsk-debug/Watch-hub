'use strict';
// Проверка синтаксиса всех JS-файлов проекта (node --check). Используется в CI.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const roots = ['src', 'dev', 'scripts', 'test'];
const files = [];
const walk = (d) => {
  if (!fs.existsSync(d)) return;
  for (const f of fs.readdirSync(d)) {
    const p = path.join(d, f);
    if (fs.statSync(p).isDirectory()) walk(p);
    else if (p.endsWith('.js')) files.push(p);
  }
};
roots.forEach(walk);
let failed = 0;
for (const f of files) {
  try { execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' }); } catch (e) { failed++; console.error('✗', f, '\n', String(e.stderr)); }
}
console.log(`Проверено файлов: ${files.length}, ошибок: ${failed}`);
process.exit(failed ? 1 : 0);
