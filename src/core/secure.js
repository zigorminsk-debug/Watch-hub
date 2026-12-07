'use strict';
/**
 * Криптографические примитивы Watch-Hub (только встроенный node:crypto, без зависимостей).
 *
 *  - Пароли пользователей: scrypt (N=2^14, r=8, p=1), соль 16 байт, сравнение timingSafeEqual.
 *  - Шифрование хранилища: AES-256-GCM, случайный IV 12 байт на каждое значение.
 *    Ключ данных (DEK, 32 байта) → HKDF-SHA256 → ключ шифрования + ключ HMAC (для поисковых токенов).
 *    Формат значения: "E1:" + base64(iv | tag | ciphertext).
 *  - Защита DEK: «протектор» (DPAPI в Electron) в файле ключа + копия под паролем восстановления (scrypt → AES-GCM).
 *  - Резервные копии под паролем: тот же конверт scrypt + AES-GCM.
 */
const crypto = require('crypto');

const SCRYPT = { N: 16384, r: 8, p: 1, len: 32 };

function scrypt(password, salt, p = SCRYPT) {
  return crypto.scryptSync(String(password).normalize('NFC'), salt, p.len || 32, { N: p.N, r: p.r, p: p.p, maxmem: 64 * 1024 * 1024 });
}

// ---------------------------------------------------------------- пароли
/** Хеш пароля: "scrypt$N$r$p$salt$hash" (base64). */
function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const h = scrypt(password, salt);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), h.toString('base64')].join('$');
}

function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, salt, hash] = parts;
  const want = Buffer.from(hash, 'base64');
  let got;
  try { got = scrypt(password, Buffer.from(salt, 'base64'), { N: Number(N), r: Number(r), p: Number(p), len: want.length }); } catch (_) { return false; }
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

/** Требования к паролю: ≥ 8 символов, буквы и цифры. Возвращает текст ошибки или ''. */
function passwordProblem(pw) {
  const s = String(pw || '');
  if (s.length < 8) return 'Пароль должен быть не короче 8 символов';
  if (!/\p{L}/u.test(s) || !/\d/.test(s)) return 'Пароль должен содержать буквы и цифры';
  return '';
}

// ---------------------------------------------------------------- шифрование данных
const PREFIX = 'E1:';

class DataCipher {
  /** @param {Buffer} dek — ключ данных 32 байта */
  constructor(dek) {
    if (!Buffer.isBuffer(dek) || dek.length !== 32) throw new Error('Ключ данных должен быть 32 байта');
    this.encKey = Buffer.from(crypto.hkdfSync('sha256', dek, Buffer.alloc(0), 'watchhub/enc/v1', 32));
    this.macKey = Buffer.from(crypto.hkdfSync('sha256', dek, Buffer.alloc(0), 'watchhub/mac/v1', 32));
    this.keyId = crypto.createHash('sha256').update(this.macKey).digest('hex').slice(0, 16);
  }

  static isEncrypted(s) { return typeof s === 'string' && s.startsWith(PREFIX); }

  enc(str) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', this.encKey, iv);
    const ct = Buffer.concat([c.update(String(str), 'utf8'), c.final()]);
    return PREFIX + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
  }

  /** Расшифровать; незашифрованные значения (без префикса) возвращаются как есть — для поэтапной миграции. */
  dec(s) {
    if (!DataCipher.isEncrypted(s)) return s;
    const b = Buffer.from(s.slice(PREFIX.length), 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', this.encKey, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  }

  /** Детерминированный токен (HMAC) — для индексов по логину без раскрытия значения. */
  token(str) {
    return 'h' + crypto.createHmac('sha256', this.macKey).update(String(str)).digest('base64url').slice(0, 22);
  }
}

// ---------------------------------------------------------------- конверты под паролем
function sealWithPassword(buf, password) {
  const salt = crypto.randomBytes(16);
  const key = scrypt(password, salt);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(buf), c.final()]);
  return { kdf: 'scrypt', N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, salt: salt.toString('base64'), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), ct: ct.toString('base64') };
}

function openWithPassword(env, password) {
  if (!env || env.kdf !== 'scrypt') throw new Error('Неизвестный формат защищённых данных');
  const key = scrypt(password, Buffer.from(env.salt, 'base64'), { N: env.N, r: env.r, p: env.p, len: 32 });
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'base64'));
  d.setAuthTag(Buffer.from(env.tag, 'base64'));
  try {
    return Buffer.concat([d.update(Buffer.from(env.ct, 'base64')), d.final()]);
  } catch (_) {
    throw new Error('Неверный пароль');
  }
}

// ---------------------------------------------------------------- протекторы ключа
/**
 * Протектор ключа: { name, secure, wrap(Buffer) → string, unwrap(string) → Buffer }.
 * 'none' — ключ лежит в файле в открытом виде (браузерный режим разработки и тесты);
 * в Electron на Windows используется DPAPI (safeStorage) — см. src/main/main.js.
 */
const plainProtector = {
  name: 'none',
  secure: false,
  wrap: (buf) => buf.toString('base64'),
  unwrap: (s) => Buffer.from(String(s), 'base64'),
};

// ---------------------------------------------------------------- резервные копии
const BACKUP_FORMAT = 'watchhub-backup';

function encryptBackup(json, password) {
  return JSON.stringify({ format: BACKUP_FORMAT, v: 1, encrypted: true, createdAt: new Date().toISOString(), ...sealWithPassword(Buffer.from(json, 'utf8'), password) });
}

/** Принимает текст резервной копии (зашифрованной или обычного JSON) → объект данных. */
function decodeBackup(text, password) {
  let o;
  try { o = JSON.parse(text); } catch (_) { throw new Error('Файл не является резервной копией Watch-Hub (не JSON)'); }
  if (o && o.format === BACKUP_FORMAT && o.encrypted) {
    if (!password) throw new Error('Резервная копия зашифрована — введите пароль');
    return JSON.parse(openWithPassword(o, password).toString('utf8'));
  }
  if (!o || typeof o !== 'object' || !o.policy || !Array.isArray(o.events)) throw new Error('Файл не похож на резервную копию Watch-Hub (нет policy/events)');
  return o;
}

module.exports = {
  hashPassword, verifyPassword, passwordProblem,
  DataCipher, sealWithPassword, openWithPassword,
  plainProtector, encryptBackup, decodeBackup, BACKUP_FORMAT,
  randomKey: () => crypto.randomBytes(32),
  randomToken: () => crypto.randomBytes(24).toString('base64url'),
};
