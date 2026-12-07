'use strict';
/**
 * Markdown → HTML для справки (docs/*.md) без зависимостей.
 * Поддерживается то, что используется в документации: заголовки (с якорями как на GitHub), абзацы, списки (вложенные,
 * нумерованные), таблицы, блоки кода, цитаты, горизонтальные линии, `код`, **жирный**, *курсив*, [ссылки](адрес).
 * Весь исходный текст экранируется — HTML из документа не исполняется.
 * Ссылки: resolveLink(href) → строка (адрес) или null (показать как текст); по умолчанию разрешены http(s), #якорь, app:, *.md.
 * Работает и в браузере (window.Markdown), и в Node (module.exports) — для тестов.
 */
(function (root) {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  /** Якорь заголовка как на GitHub: нижний регистр, без знаков препинания, пробелы → «-». */
  function slug(text) {
    return String(text).toLowerCase()
      .replace(/<[^>]+>/g, '')
      .replace(/[`*_[\]()]/g, '')
      .replace(/[^\p{L}\p{N}\s-]/gu, '')
      .trim()
      .replace(/\s/g, '-');
  }

  /** Номер раздела из начала заголовка: «9.2. Почта» → «9.2», «1. Что это» → «1». */
  function sectionNumber(text) {
    const m = /^(\d+(?:\.\d+)*)\.?\s/.exec(String(text).trim());
    return m ? m[1] : null;
  }

  const defaultResolve = (href) => (/^(https?:|#|app:|[\w.-]+\.md(#.*)?$)/i.test(href) ? href : null);

  function inline(src, opt) {
    const codes = [];
    let s = String(src).replace(/`([^`]+)`/g, (_, c) => { codes.push(c); return '\u0000' + (codes.length - 1) + '\u0000'; });
    s = esc(s);
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, text, href) => {
      const raw = href.replace(/&amp;/g, '&');
      const url = (opt.resolveLink || defaultResolve)(raw);
      if (!url) return text;
      const ext = /^https?:/i.test(url);
      return `<a href="${esc(url)}" data-md-link="${esc(url)}"${ext ? ' target="_blank" rel="noopener"' : ''}>${text}</a>`;
    });
    s = s.replace(/\*\*([^*]+?)\*\*/g, '<b>$1</b>');
    s = s.replace(/(^|[\s(«])\*([^*\s][^*]*?)\*(?=[\s.,;:)»!?]|$)/g, '$1<i>$2</i>');
    s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${esc(codes[Number(i)])}</code>`);
    return s;
  }

  /** Разбиение строки таблицы по «|» вне `кода`; «\|» — символ. */
  function splitRow(line) {
    let t = line.trim();
    if (t.startsWith('|')) t = t.slice(1);
    if (t.endsWith('|') && !t.endsWith('\\|')) t = t.slice(0, -1);
    const cells = [];
    let cur = '', code = false;
    for (let i = 0; i < t.length; i++) {
      const ch = t[i];
      if (ch === '\\' && t[i + 1] === '|') { cur += '|'; i++; continue; }
      if (ch === '`') code = !code;
      if (ch === '|' && !code) { cells.push(cur.trim()); cur = ''; continue; }
      cur += ch;
    }
    cells.push(cur.trim());
    return cells;
  }

  const LIST_RE = /^(\s*)([*+-]|\d+[.)])\s+(.*)$/;
  const isTableSep = (l) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l);

  function render(md, options = {}) {
    const opt = { idPrefix: '', ...options };
    const lines = String(md || '').replace(/\r\n?/g, '\n').split('\n');
    const toc = [];
    const used = new Map();

    function blocks(ls) {
      const out = [];
      let i = 0;
      while (i < ls.length) {
        const line = ls[i];
        if (!line.trim()) { i++; continue; }
        // блок кода
        const fence = /^\s*(```+|~~~+)/.exec(line);
        if (fence) {
          const buf = [];
          i++;
          while (i < ls.length && !ls[i].trim().startsWith(fence[1])) buf.push(ls[i++]);
          i++;
          out.push(`<pre><code>${esc(buf.join('\n'))}</code></pre>`);
          continue;
        }
        // заголовок
        const h = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
        if (h) {
          const level = h[1].length;
          const text = h[2];
          let id = slug(text);
          const n = used.get(id) || 0;
          used.set(id, n + 1);
          if (n) id += '-' + n;
          id = opt.idPrefix + id;
          toc.push({ level, text: text.replace(/[`*]/g, ''), id, num: sectionNumber(text) });
          out.push(`<h${level} id="${esc(id)}">${inline(text, opt)}</h${level}>`);
          i++;
          continue;
        }
        if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { out.push('<hr>'); i++; continue; }
        // таблица
        if (line.trim().startsWith('|') && i + 1 < ls.length && isTableSep(ls[i + 1])) {
          const head = splitRow(line);
          i += 2;
          const rows = [];
          while (i < ls.length && ls[i].trim().startsWith('|')) rows.push(splitRow(ls[i++]));
          out.push(`<div class="md-table"><table><tr>${head.map((c) => `<th>${inline(c, opt)}</th>`).join('')}</tr>${rows.map((r) => `<tr>${head.map((_, k) => `<td>${inline(r[k] || '', opt)}</td>`).join('')}</tr>`).join('')}</table></div>`);
          continue;
        }
        // цитата
        if (/^\s*>/.test(line)) {
          const buf = [];
          while (i < ls.length && /^\s*>/.test(ls[i])) buf.push(ls[i++].replace(/^\s*>\s?/, ''));
          out.push(`<blockquote>${blocks(buf)}</blockquote>`);
          continue;
        }
        // список
        if (LIST_RE.test(line)) {
          const r = list(ls, i, LIST_RE.exec(line)[1].length);
          out.push(r.html);
          i = r.next;
          continue;
        }
        // абзац
        const buf = [];
        while (i < ls.length && ls[i].trim() && !/^(#{1,6})\s/.test(ls[i]) && !LIST_RE.test(ls[i]) && !/^\s*(```|~~~|>)/.test(ls[i]) &&
          !(ls[i].trim().startsWith('|') && i + 1 < ls.length && isTableSep(ls[i + 1])) && !/^\s*-{3,}\s*$/.test(ls[i])) buf.push(ls[i++].trim());
        if (buf.length) out.push(`<p>${inline(buf.join(' '), opt)}</p>`);
        else i++;
      }
      return out.join('\n');
    }

    function list(ls, start, indent) {
      const first = LIST_RE.exec(ls[start]);
      const ordered = /\d/.test(first[2]);
      const items = [];
      let i = start;
      while (i < ls.length) {
        const m = LIST_RE.exec(ls[i]);
        if (!m || m[1].length !== indent || /\d/.test(m[2]) !== ordered) break;
        const text = [m[3]];
        const sub = [];
        i++;
        while (i < ls.length) {
          const l = ls[i];
          if (!l.trim()) {
            // пустая строка внутри списка: продолжаем, только если дальше снова пункт или вложенный текст
            const nx = ls[i + 1];
            if (nx && (LIST_RE.test(nx) ? LIST_RE.exec(nx)[1].length >= indent : /^\s+/.test(nx) && nx.match(/^\s*/)[0].length > indent)) { i++; continue; }
            break;
          }
          const lm = LIST_RE.exec(l);
          const lead = l.match(/^\s*/)[0].length;
          // блок кода внутри пункта списка (с отступом)
          const fm = /^(\s*)(```+|~~~+)/.exec(l);
          if (fm && lead > indent) {
            const buf = [];
            i++;
            for (; i < ls.length && !ls[i].trim().startsWith(fm[2]); i++) {
              const cl = ls[i];
              buf.push(cl.slice(0, lead).trim() ? cl : cl.slice(lead)); // убираем отступ пункта, если он есть
            }
            i++;
            sub.push(`<pre><code>${esc(buf.join('\n'))}</code></pre>`);
            continue;
          }
          if (lm && lead > indent) { const r = list(ls, i, lead); sub.push(r.html); i = r.next; continue; }
          if (lm) break;
          if (lead > indent) { text.push(l.trim()); i++; continue; }
          break;
        }
        items.push(`<li>${inline(text.join(' '), opt)}${sub.join('')}</li>`);
      }
      return { html: `<${ordered ? 'ol' : 'ul'}>${items.join('')}</${ordered ? 'ol' : 'ul'}>`, next: i };
    }

    const html = blocks(lines);
    return { html, toc };
  }

  const api = { render, slug, sectionNumber, escape: esc };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Markdown = api;
})(typeof window !== 'undefined' ? window : this);
