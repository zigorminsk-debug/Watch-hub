'use strict';
/**
 * Синхронизация справочника сотрудников с каталогом (Active Directory, Samba AD, OpenLDAP, FreeIPA).
 *
 * Два способа получения записей:
 *  1) mode 'windows' — встроенная аутентификация Windows: PowerShell + .NET DirectorySearcher (ADSI) под текущей
 *     учётной записью (Kerberos). Пароль не нужен и не хранится. Только Windows-ПК в домене.
 *  2) mode 'ldap'    — собственный LDAP-клиент (ldap.js): ldaps:// или ldap:// + StartTLS, сервисная учётная запись.
 *
 * Записи приводятся к виду { dn, attrs: { имя_атрибута_в_нижнем_регистре: [строки] } } и отображаются в сотрудников.
 */
const { execFile } = require('child_process');
const { LdapClient } = require('./ldap');

const AD_ATTRS = ['sAMAccountName', 'uid', 'userPrincipalName', 'displayName', 'cn', 'sn', 'givenName', 'department', 'title', 'mail',
  'proxyAddresses', 'telephoneNumber', 'mobile', 'ipPhone', 'manager', 'userAccountControl', 'accountExpires', 'employeeID',
  'employeeNumber', 'physicalDeliveryOfficeName', 'company', 'objectGUID', 'distinguishedName'];

const DEFAULT_FILTER_AD = '(&(objectCategory=person)(objectClass=user))';
const DEFAULT_FILTER_LDAP = '(|(objectClass=inetOrgPerson)(objectClass=posixAccount))';

// ---------- Преобразование значений ----------
function guidToString(b) {
  if (!b || b.length !== 16) return '';
  const h = (i, n) => [...b.slice(i, i + n)].map((x) => x.toString(16).padStart(2, '0'));
  return [h(0, 4).reverse().join(''), h(4, 2).reverse().join(''), h(6, 2).reverse().join(''), h(8, 2).join(''), h(10, 6).join('')].join('-');
}

/** LDAP-ответ (Buffer) → строки; objectGUID — в канонический вид. */
function normalizeLdapEntry(e) {
  const attrs = {};
  for (const [k, vals] of Object.entries(e.attrs)) {
    const key = k.toLowerCase();
    attrs[key] = vals.map((v) => (key === 'objectguid' ? guidToString(v) : v.toString('utf8')));
  }
  return { dn: e.dn, attrs };
}

/** FILETIME (100 нс с 1601-01-01) → Date; 0 и 0x7FFFFFFFFFFFFFFF — «никогда». */
function fileTimeToDate(v) {
  const s = String(v || '');
  if (!s || s === '0' || s === '9223372036854775807') return null;
  const ms = Number(BigInt(s) / 10000n) - 11644473600000;
  return Number.isFinite(ms) ? new Date(ms) : null;
}

/** Записи каталога → сотрудники Watch-Hub. */
function entriesToEmployees(entries, { now = new Date() } = {}) {
  const first = (e, k) => (e.attrs[k] && e.attrs[k][0]) || '';
  const all = (e, k) => e.attrs[k] || [];
  const dnToLogin = new Map();
  const out = [];
  for (const e of entries) {
    const login = (first(e, 'samaccountname') || first(e, 'uid') || first(e, 'userprincipalname').split('@')[0]).toLowerCase();
    if (!login || login.endsWith('$')) continue; // компьютерные учётки
    dnToLogin.set(String(e.dn).toLowerCase(), login);
    const emails = [...all(e, 'mail'), ...all(e, 'proxyaddresses').filter((p) => /^smtp:/i.test(p)).map((p) => p.slice(5))]
      .map((m) => m.trim().toLowerCase()).filter((m, i, a) => m && a.indexOf(m) === i);
    const uac = Number(first(e, 'useraccountcontrol')) || 0;
    const exp = fileTimeToDate(first(e, 'accountexpires'));
    const disabled = (uac & 2) === 2 || (exp && exp < now);
    const name = first(e, 'displayname') || first(e, 'cn') || [first(e, 'sn'), first(e, 'givenname')].filter(Boolean).join(' ') || login;
    const emp = {
      login, name,
      department: first(e, 'department'),
      position: first(e, 'title'),
      emails,
      phones: [...all(e, 'telephonenumber'), ...all(e, 'mobile'), ...all(e, 'ipphone')].filter(Boolean),
      tabNumber: first(e, 'employeeid') || first(e, 'employeenumber'),
      office: first(e, 'physicaldeliveryofficename'),
      adDn: e.dn,
      adGuid: first(e, 'objectguid'),
      status: disabled ? 'dismissal' : 'active',
      _managerDn: first(e, 'manager'),
    };
    for (const k of Object.keys(emp)) if (emp[k] === '' || (Array.isArray(emp[k]) && !emp[k].length)) delete emp[k];
    out.push(emp);
  }
  for (const emp of out) {
    if (emp._managerDn) { const m = dnToLogin.get(emp._managerDn.toLowerCase()); if (m) emp.manager = m; }
    delete emp._managerDn;
  }
  return out;
}

// Поля, которыми владеет каталог (перезаписываются при синхронизации)
const AD_OWNED = ['name', 'department', 'position', 'emails', 'phones', 'tabNumber', 'office', 'adDn', 'adGuid', 'manager'];

// ---------- Режим 'ldap' ----------
async function fetchLdap(cfg, password) {
  const cli = new LdapClient({ url: cfg.url, startTls: cfg.security === 'starttls', rejectUnauthorized: cfg.rejectUnauthorized !== false });
  await cli.connect();
  try {
    await cli.bind(cfg.bindDn, password);
    const r = await cli.search({ base: cfg.baseDn, filter: cfg.filter || DEFAULT_FILTER_AD, attributes: AD_ATTRS, pageSize: 500, maxEntries: cfg.maxEntries || 50000 });
    return { entries: r.entries.map(normalizeLdapEntry), truncated: r.truncated };
  } finally {
    await cli.unbind();
  }
}

// ---------- Режим 'windows' (ADSI через PowerShell) ----------
const ADSI_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
try {
  $s = New-Object System.DirectoryServices.DirectorySearcher
  if ($env:WH_BASE) { $s.SearchRoot = New-Object System.DirectoryServices.DirectoryEntry ('LDAP://' + $env:WH_BASE) }
  $s.Filter = $env:WH_FILTER
  $s.PageSize = 500
  $s.SizeLimit = [int]$env:WH_MAX
  $props = $env:WH_ATTRS -split ','
  foreach ($p in $props) { [void]$s.PropertiesToLoad.Add($p) }
  $rows = New-Object System.Collections.ArrayList
  foreach ($r in $s.FindAll()) {
    $o = @{ dn = [string]$r.Properties['distinguishedname'][0]; attrs = @{} }
    foreach ($p in $props) {
      $k = $p.ToLower(); $v = $r.Properties[$k]
      if ($v -and $v.Count) {
        $o.attrs[$k] = @($v | ForEach-Object { if ($_ -is [byte[]]) { if ($k -eq 'objectguid') { ([guid]$_).ToString() } else { [Convert]::ToBase64String($_) } } else { [string]$_ } })
      }
    }
    [void]$rows.Add($o)
  }
  ConvertTo-Json -InputObject @{ ok = $true; entries = $rows.ToArray() } -Depth 5 -Compress
} catch {
  ConvertTo-Json -InputObject @{ ok = $false; error = $_.Exception.Message } -Compress
}
`;

function fetchWindows(cfg, runner = execFile) {
  if (process.platform !== 'win32' && runner === execFile) {
    return Promise.reject(new Error('Встроенная аутентификация Windows доступна только в Windows (компьютер в домене). Используйте режим LDAP.'));
  }
  const encoded = Buffer.from(ADSI_SCRIPT, 'utf16le').toString('base64');
  const env = { ...process.env, WH_BASE: cfg.baseDn || '', WH_FILTER: cfg.filter || DEFAULT_FILTER_AD, WH_ATTRS: AD_ATTRS.join(','), WH_MAX: String(cfg.maxEntries || 50000) };
  return new Promise((resolve, reject) => {
    runner('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { env, windowsHide: true, maxBuffer: 256 * 1024 * 1024, timeout: 180000 }, (err, stdout, stderr) => {
        const text = String(stdout || '').replace(/^\uFEFF/, '').trim();
        let j = null;
        try { j = JSON.parse(text.slice(text.indexOf('{'))); } catch (_) { /* ниже */ }
        if (!j) {
          const e = new Error('Каталог (Windows): ' + (err ? err.message : '') + ' ' + String(stderr || text).slice(0, 300));
          e.code = 'ADSI_OUTPUT'; // скрипт не вернул JSON — ошибка самого скрипта/запуска PowerShell
          return reject(e);
        }
        if (!j.ok) return reject(new Error('Каталог (Windows): ' + j.error));
        const entries = (Array.isArray(j.entries) ? j.entries : j.entries ? [j.entries] : []).map((e) => ({
          dn: e.dn, attrs: Object.fromEntries(Object.entries(e.attrs || {}).map(([k, v]) => [k, (Array.isArray(v) ? v : [v]).map(String)])),
        }));
        resolve({ entries, truncated: entries.length >= (Number(env.WH_MAX) || 50000) });
      });
  });
}

module.exports = {
  fetchLdap, fetchWindows, entriesToEmployees, normalizeLdapEntry, fileTimeToDate, guidToString,
  AD_OWNED, AD_ATTRS, DEFAULT_FILTER_AD, DEFAULT_FILTER_LDAP, ADSI_SCRIPT,
};
