'use strict';
/**
 * OCR — распознавание текста на изображениях и сканах (tesseract.js: WebAssembly, без нативных модулей).
 *
 *  - Языки: русский + английский (модели 4.0.0_best_int из пакетов @tesseract.js-data/*,
 *    при первом запуске копируются в <каталог данных>/tessdata — интернет не нужен).
 *  - Распознавание идёт в worker_threads и не блокирует интерфейс; воркер переиспользуется
 *    и выгружается после простоя (IDLE_MS), чтобы не держать ~150 МБ памяти.
 *  - Модуль опционален: если tesseract.js не установлен, available() === false и импорт работает без OCR.
 *
 * Поток данных: при разборе писем (importers.parseMime) вложения-изображения и PDF без текстового слоя
 * получают служебное поле _raw (Buffer). processPendingOcr() распознаёт их, дописывает текст в attachment.text,
 * помечает attachment.ocr = true и ВСЕГДА удаляет _raw (в хранилище буферы не попадают).
 */
const fs = require('fs');
const path = require('path');
const { extractPdfImages } = require('./pdf');

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'jfif', 'bmp', 'webp', 'pbm']);
const DEFAULT_OCR = {
  enabled: true,
  langs: 'rus+eng',
  maxImagesPerImport: 200, // ограничение на один импорт/синхронизацию
  maxPdfPages: 20,         // страниц-изображений из одного PDF
  minBytes: 3000,          // меньше — иконки, логотипы в подписях
  maxBytes: 20 * 1024 * 1024,
  timeoutSec: 60,          // на одно изображение
  pdfMinCharsPerPage: 40,  // PDF с меньшим количеством текста на страницу считается сканом
};
const IDLE_MS = 120e3;

const extOf = (name) => String(name || '').toLowerCase().split('.').pop();
const isImageName = (name) => IMAGE_EXT.has(extOf(name));

/** Нужен ли OCR вложению: изображение или PDF почти без текстового слоя. */
function needsOcr(name, buf, extracted, settings = DEFAULT_OCR) {
  if (!buf || buf.length < (settings.minBytes || 0) || buf.length > (settings.maxBytes || Infinity)) return false;
  if (isImageName(name)) return true;
  if (extOf(name) === 'pdf' && extracted && !extracted.encrypted) {
    const pages = Math.max(1, extracted.pages || 1);
    return String(extracted.text || '').replace(/\s+/g, '').length < (settings.pdfMinCharsPerPage || 40) * pages;
  }
  return false;
}

function resolveModule(id) {
  try { return require.resolve(id); } catch (_) { return null; }
}
/** Файлы внутри app.asar, распакованные electron-builder (asarUnpack), лежат в app.asar.unpacked. */
const unpacked = (p) => (p ? p.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1') : p);

class OcrService {
  /**
   * @param {object} o
   * @param {string} o.dataDir — каталог данных приложения (туда копируются языковые модели)
   */
  constructor({ dataDir, log } = {}) {
    this.dataDir = dataDir || require('os').tmpdir();
    this.log = log || (() => {});
    this.worker = null;
    this.workerLangs = '';
    this.starting = null;
    this.idleTimer = null;
    this.queue = Promise.resolve();
    this.stats = { recognized: 0, failed: 0, ms: 0 };
  }

  /** Есть ли движок и модели для всех языков. */
  available(langs = DEFAULT_OCR.langs) {
    if (!resolveModule('tesseract.js')) return false;
    return langs.split('+').every((l) => !!this._modelSource(l));
  }

  info(langs = DEFAULT_OCR.langs) {
    let version = '';
    try { version = require('tesseract.js/package.json').version; } catch (_) { /* нет пакета */ }
    return { available: this.available(langs), engine: version ? 'tesseract.js ' + version : '', langs, loaded: !!this.worker };
  }

  _modelSource(lang) {
    const pkg = resolveModule(`@tesseract.js-data/${lang}/package.json`);
    if (!pkg) return null;
    const f = path.join(path.dirname(pkg), '4.0.0_best_int', `${lang}.traineddata.gz`);
    return fs.existsSync(f) ? f : null;
  }

  /** Все модели должны лежать в одном каталоге (так устроен langPath tesseract.js). */
  _prepareModels(langs) {
    const dir = path.join(this.dataDir, 'tessdata');
    fs.mkdirSync(dir, { recursive: true });
    for (const l of langs.split('+')) {
      const src = this._modelSource(l);
      if (!src) throw new Error(`Нет языковой модели OCR «${l}» (пакет @tesseract.js-data/${l})`);
      const dst = path.join(dir, `${l}.traineddata.gz`);
      const data = fs.readFileSync(src); // readFileSync работает и внутри app.asar
      if (!fs.existsSync(dst) || fs.statSync(dst).size !== data.length) fs.writeFileSync(dst, data);
    }
    return dir;
  }

  async _getWorker(langs) {
    if (this.worker && this.workerLangs === langs) return this.worker;
    if (this.worker) await this.close();
    if (this.starting) return this.starting;
    this.starting = (async () => {
      const T = require('tesseract.js');
      const langPath = this._prepareModels(langs);
      const workerPath = unpacked(resolveModule('tesseract.js/src/worker-script/node/index.js'));
      let initError = null;
      const opts = {
        langPath, gzip: true, cacheMethod: 'none', logger: () => {},
        errorHandler: (e) => { initError = e; this.log('OCR: ' + (e && e.message ? e.message : e)); },
      };
      if (workerPath) opts.workerPath = workerPath;
      // createWorker при ошибке загрузки модели может не завершиться — страхуемся таймаутом
      let w;
      try {
        w = await withTimeout(T.createWorker(langs.split('+'), 1 /* OEM LSTM_ONLY */, opts), 60e3, 'Запуск OCR не завершился за 60 с');
      } catch (e) { throw toError(initError || e, 'Запуск OCR'); }
      if (initError) { try { await w.terminate(); } catch (_) { /* уже остановлен */ } throw toError(initError, 'Запуск OCR'); }
      this.worker = w;
      this.workerLangs = langs;
      return w;
    })();
    try { return await this.starting; } finally { this.starting = null; }
  }

  _touch() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => { this.close().catch(() => {}); }, IDLE_MS);
    if (this.idleTimer.unref) this.idleTimer.unref();
  }

  /**
   * Распознать одно изображение (PNG/JPEG/BMP/WebP/PBM).
   * @returns {Promise<{text: string, confidence: number, ms: number}>}
   */
  recognize(buf, { langs = DEFAULT_OCR.langs, timeoutSec = DEFAULT_OCR.timeoutSec } = {}) {
    // Последовательная очередь: один воркер, одно изображение за раз
    const job = this.queue.then(async () => {
      const t0 = Date.now();
      const w = await this._getWorker(langs);
      try {
        const r = await withTimeout(w.recognize(buf), timeoutSec * 1000, `OCR: превышено время распознавания (${timeoutSec} с)`);
        const ms = Date.now() - t0;
        this.stats.recognized++;
        this.stats.ms += ms;
        return { text: cleanOcrText(r.data.text), confidence: Math.round(r.data.confidence || 0), ms };
      } catch (e0) {
        const e = toError(e0);
        this.stats.failed++;
        if (/превышено время/.test(e.message)) await this.close(); // зависший воркер — пересоздать
        throw e;
      } finally {
        this._touch();
      }
    });
    this.queue = job.catch(() => {});
    return job;
  }

  async close() {
    clearTimeout(this.idleTimer);
    const w = this.worker;
    this.worker = null;
    this.workerLangs = '';
    if (w) { try { await withTimeout(w.terminate(), 10e3, 'terminate'); } catch (_) { /* игнор */ } }
  }
}

/** tesseract.js отклоняет промисы строками (ошибки сериализуются из воркера) — приводим к Error с понятным текстом. */
function toError(e, prefix = 'OCR') {
  if (e instanceof Error) return e;
  let msg = '';
  if (typeof e === 'string') msg = e;
  else if (e && typeof e === 'object') msg = e.message || e.error || (() => { try { return JSON.stringify(e); } catch (_) { return String(e); } })();
  else msg = String(e);
  return new Error(`${prefix}: ${String(msg || 'неизвестная ошибка').replace(/^Error:\s*/, '')}`);
}

function withTimeout(p, ms, message) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(message)), ms); if (t.unref) t.unref(); })])
    .finally(() => clearTimeout(t));
}

function cleanOcrText(s) {
  return String(s || '').replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Распознать файл: изображение целиком или растровые страницы PDF-скана.
 * @returns {Promise<{text, confidence, images, ms, skipped}>}
 */
async function ocrFile(service, name, buf, settings = DEFAULT_OCR, budget = { left: Infinity }) {
  const s = { ...DEFAULT_OCR, ...(settings || {}) };
  let images;
  let skipped = 0;
  if (isImageName(name)) images = [buf];
  else if (extOf(name) === 'pdf') {
    const r = extractPdfImages(buf, { max: s.maxPdfPages });
    images = r.images.map((i) => i.data);
    skipped = r.skipped;
  } else images = [];
  const texts = [];
  let conf = 0, ms = 0, done = 0;
  for (const img of images) {
    if (budget.left <= 0) { skipped++; continue; }
    budget.left--;
    const r = await service.recognize(img, { langs: s.langs, timeoutSec: s.timeoutSec });
    if (r.text) texts.push(r.text);
    conf += r.confidence;
    ms += r.ms;
    done++;
  }
  return { text: texts.join('\n\f\n'), confidence: done ? Math.round(conf / done) : 0, images: done, ms, skipped };
}

/**
 * Обработать вложения с _raw во всех событиях. Возвращает статистику; _raw удаляется всегда.
 */
async function processPendingOcr(events, service, settings) {
  const s = { ...DEFAULT_OCR, ...(settings || {}) };
  const stats = { candidates: 0, recognized: 0, images: 0, chars: 0, failed: 0, skipped: 0, ms: 0, errors: [] };
  const budget = { left: s.maxImagesPerImport };
  const can = s.enabled && service && service.available(s.langs);
  for (const ev of events || []) {
    for (const a of ev.attachments || []) {
      if (!a || !a._raw) continue;
      const buf = a._raw;
      delete a._raw;
      stats.candidates++;
      if (!can || budget.left <= 0 || buf.length > s.maxBytes) { stats.skipped++; continue; }
      try {
        const r = await ocrFile(service, a.name, buf, s, budget);
        stats.images += r.images;
        stats.skipped += r.skipped;
        stats.ms += r.ms;
        if (r.text) {
          a.text = (a.text ? a.text + '\n' : '') + r.text.slice(0, 200000);
          a.ocr = true;
          a.ocrConfidence = r.confidence;
          stats.recognized++;
          stats.chars += r.text.length;
        }
      } catch (e) {
        stats.failed++;
        if (stats.errors.length < 5) stats.errors.push(`${a.name}: ${e.message}`);
      }
    }
  }
  return stats;
}

/** Удалить _raw без распознавания (OCR выключен / ошибка до обработки). */
function dropPending(events) {
  for (const ev of events || []) for (const a of ev.attachments || []) if (a && a._raw) delete a._raw;
}

module.exports = { OcrService, DEFAULT_OCR, IMAGE_EXT, isImageName, needsOcr, ocrFile, processPendingOcr, dropPending, cleanOcrText };
