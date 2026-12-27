/* PIG safe zero-dependency Markdown renderer (shared by desktop console/pet and mobile PWA).
 * Escapes all HTML first; only emits whitelisted structural tags; links restricted to safe schemes. */
(function (global) {
  'use strict';

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeHref(url) {
    var raw = String(url || '').trim();
    if (!raw || /[\s"'<>]/.test(raw)) return null;
    var lower = raw.toLowerCase();
    if (/^(https?:|mailto:|tel:|\/|#)/.test(lower)) {
      if (/^(javascript|vbscript|data):/i.test(lower)) return null;
      return escapeHtml(raw);
    }
    return null;
  }

  function renderInline(escapedText) {
    var text = escapedText;
    var codes = [];
    // Protect inline code spans first
    text = text.replace(/`([^`\n]+)`/g, function (_, code) {
      var idx = codes.push('<code class="md-inline-code">' + code + '</code>') - 1;
      return '\u0000C' + idx + '\u0000';
    });

    // Links [label](url) — labels already escaped, url checked against scheme allowlist
    text = text.replace(/\[([^\]\n]+)\]\(([^)\s]+)(?:\s+&quot;[^)]*&quot;)?\)/g, function (m, label, url) {
      var href = safeHref(url.replace(/&amp;/g, '&'));
      if (!href) return label;
      return '<a href="' + href + '" target="_blank" rel="noopener noreferrer">' + label + '</a>';
    });
    // Bare https URLs (avoid ones already inside anchor tags)
    text = text.replace(/(^|[\s(])((?:https?):\/\/[^\s<>()"]+[^\s<>()".!,;:])/g, function (m, pre, url) {
      return pre + '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + url + '</a>';
    });

    text = text.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/__([^_\n]+)__/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
      .replace(/~~([^~\n]+)~~/g, '<del>$1</del>');

    text = text.replace(/\u0000C(\d+)\u0000/g, function (_, i) { return codes[Number(i)] || ''; });
    return text;
  }

  function renderTable(lines) {
    var rows = lines.map(function (l) {
      return l.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map(function (c) { return c.trim(); });
    });
    if (rows.length < 2 || !/^:?-{3,}:?$/.test(rows[1][0] || '')) return null;
    var sepCells = rows[1];
    for (var s = 0; s < sepCells.length; s++) if (!/^:?-{3,}:?$/.test(sepCells[s])) return null;
    var html = '<div class="md-table-wrap"><table class="md-table"><thead><tr>';
    rows[0].forEach(function (h) { html += '<th>' + renderInline(escapeHtml(h)) + '</th>'; });
    html += '</tr></thead><tbody>';
    for (var r = 2; r < rows.length; r++) {
      if (rows[r].length === 1 && rows[r][0] === '') continue;
      html += '<tr>';
      for (var c = 0; c < rows[0].length; c++) html += '<td>' + renderInline(escapeHtml(rows[r][c] || '')) + '</td>';
      html += '</tr>';
    }
    html += '</tbody></table></div>';
    return html;
  }

  function renderMarkdown(input) {
    var raw = String(input == null ? '' : input).replace(/\r\n?/g, '\n');
    if (!raw) return '';

    // Extract fenced code blocks from raw before HTML escaping (code gets escaped individually)
    var blocks = [];
    raw = raw.replace(/```([a-zA-Z0-9_+#.-]*)[^\n]*\n([\s\S]*?)```/g, function (_, lang, code) {
      var l = String(lang || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
      var clean = code.replace(/\n$/, '');
      var html = '<pre class="md-code-block"' + (l ? ' data-lang="' + escapeHtml(l) + '"' : '') + '><code>' + escapeHtml(clean) + '</code></pre>';
      var idx = blocks.push(html) - 1;
      return '\n\u0000B' + idx + '\u0000\n';
    });

    var lines = raw.split('\n');
    var out = [];
    var para = [];
    var listType = null;
    var quoteLines = [];
    var paraCont = false;

    function flushPara() {
      if (para.length) {
        var content = para.join('<br>');
        out.push(paraCont ? content : '<p>' + content + '</p>');
        para = [];
      }
      paraCont = false;
    }
    function flushList() {
      if (listType) { out.push('</' + listType + '>'); listType = null; }
    }
    function flushQuote() {
      if (quoteLines.length) {
        out.push('<blockquote class="md-quote">' + quoteLines.map(function (q) { return renderInline(escapeHtml(q)); }).join('<br>') + '</blockquote>');
        quoteLines = [];
      }
    }
    function flushAll() { flushPara(); flushList(); flushQuote(); }

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var blockMatch = line.match(/^\u0000B(\d+)\u0000$/);
      if (blockMatch) {
        flushAll();
        out.push(blocks[Number(blockMatch[1])]);
        continue;
      }
      if (!line.trim()) {
        flushAll();
        continue;
      }
      var h = line.match(/^(#{1,6})\s+(.+)$/);
      if (h) {
        flushAll();
        var lvl = h[1].length;
        out.push('<h' + lvl + ' class="md-h">' + renderInline(escapeHtml(h[2])) + '</h' + lvl + '>');
        continue;
      }
      if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
        flushAll();
        out.push('<hr class="md-hr">');
        continue;
      }
      if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1])) {
        var tblLines = [];
        while (i < lines.length && /\|/.test(lines[i]) && lines[i].trim()) { tblLines.push(lines[i]); i++; }
        i--;
        flushAll();
        var tbl = renderTable(tblLines);
        if (tbl) { out.push(tbl); continue; }
        para = tblLines;
        flushPara();
        continue;
      }
      var q = line.match(/^\s*>\s?(.*)$/);
      if (q) {
        flushPara(); flushList();
        quoteLines.push(q[1]);
        continue;
      }
      var ul = line.match(/^\s*[-*+]\s+(.+)$/);
      var ol = line.match(/^\s*\d+[.)]\s+(.+)$/);
      if (ul || ol) {
        flushPara(); flushQuote();
        var want = ul ? 'ul' : 'ol';
        if (listType && listType !== want) flushList();
        if (!listType) { listType = want; out.push('<' + listType + ' class="md-list">'); }
        out.push('<li>' + renderInline(escapeHtml(ul ? ul[1] : ol[1])) + '</li>');
        continue;
      }
      // Continuation of list item on indented line
      if (listType && /^\s{2,}\S/.test(line)) {
        out.push('<div class="md-list-cont">' + renderInline(escapeHtml(line.trim())) + '</div>');
        continue;
      }
      flushList(); flushQuote();
      if (para.length) {
        // Keep paragraph together across soft-wrapped lines
        para.push(renderInline(escapeHtml(line)));
        paraCont = true;
      } else {
        para = [renderInline(escapeHtml(line))];
      }
    }
    flushAll();
    return out.join('');
  }

  global.PigMarkdown = { render: renderMarkdown, escapeHtml: escapeHtml };
})(typeof globalThis !== 'undefined' ? globalThis : this);
