// @ts-check
// Safe Markdown to HTML, shared by the chat webview (window.osbMarkdown) and the tests (require).
// Raw HTML is always escaped; links are kept only for http(s) and mailto.
;(function (root, factory) {
  const api = factory()
  if (typeof module === 'object' && module.exports) module.exports = api
  else root.osbMarkdown = api
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict'

  /** @param {unknown} value */
  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
  }

  /** @param {string} url */
  const safeUrl = (url) => (/^(https?:\/\/|mailto:)/i.test(url) ? url : '')

  /**
   * Inline Markdown. Code spans and links are taken out first so nothing inside them is
   * formatted; the rest is escaped before any tag is added.
   * @param {string} text
   */
  function inline(text) {
    /** @type {string[]} */
    const codes = []
    let s = text.replace(/`([^`\n]+)`/g, (_, code) => {
      codes.push(code)
      return `\u0000${codes.length - 1}\u0000`
    })
    /** @type {{ label: string, href: string }[]} */
    const links = []
    s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (_, label, url) => {
      const href = safeUrl(url)
      if (!href) return label
      links.push({ label, href })
      return `\u0001${links.length - 1}\u0001`
    })
    s = escapeHtml(s)
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/__([^_\n]+)__/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<em>$2</em>')
      .replace(/(^|[^_\w])_([^_\n]+)_(?!\w)/g, '$1<em>$2</em>')
      .replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
    s = s.replace(/\u0001(\d+)\u0001/g, (_, i) => {
      const link = links[Number(i)]
      const href = escapeHtml(link.href)
      return `<a href="${href}" data-link="${href}" title="${href}">${inline(link.label)}</a>`
    })
    return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${escapeHtml(codes[Number(i)])}</code>`)
  }

  const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/
  const LIST_ITEM = /^\s*([-*+]|\d+[.)])\s+(.*)$/

  /** @param {string} line */
  const cells = (line) =>
    line
      .trim()
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map((cell) => cell.trim())

  /**
   * Headings, paragraphs, lists, quotes, fenced code (with a Copy button), tables, rules,
   * inline code, emphasis and links.
   * @param {string} markdown
   */
  function renderMarkdown(markdown) {
    if (!markdown) return ''
    const lines = String(markdown).replace(/\r\n?/g, '\n').split('\n')
    /** @type {string[]} */
    const out = []
    /** @type {string[]} */
    let paragraph = []
    const flush = () => {
      if (paragraph.length) out.push(`<p>${paragraph.map(inline).join('<br>')}</p>`)
      paragraph = []
    }
    let i = 0
    while (i < lines.length) {
      const line = lines[i]
      const fence = /^\s*(```+|~~~+)\s*([\w+#.-]*)/.exec(line)
      if (fence) {
        flush()
        const marker = fence[1]
        const body = []
        i++
        while (i < lines.length && !lines[i].trim().startsWith(marker)) body.push(lines[i++])
        i++
        const code = body.join('\n')
        out.push(
          `<div class="md-code"><div class="md-code-head"><span>${escapeHtml(fence[2] || 'text')}</span>` +
            `<button type="button" class="md-copy" data-copy="${escapeHtml(code)}" aria-label="Copy code">Copy</button></div>` +
            `<pre><code>${escapeHtml(code)}</code></pre></div>`,
        )
        continue
      }
      const heading = /^(#{1,6})\s+(.*)$/.exec(line)
      if (heading) {
        flush()
        const level = Math.min(heading[1].length + 2, 6)
        out.push(`<h${level}>${inline(heading[2])}</h${level}>`)
        i++
        continue
      }
      if (line.includes('|') && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1])) {
        flush()
        const head = cells(line)
        i += 2
        const rows = []
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(cells(lines[i++]))
        out.push(
          '<div class="md-table"><table><thead><tr>' +
            head.map((c) => `<th>${inline(c)}</th>`).join('') +
            '</tr></thead><tbody>' +
            rows.map((r) => '<tr>' + head.map((_, k) => `<td>${inline(r[k] ?? '')}</td>`).join('') + '</tr>').join('') +
            '</tbody></table></div>',
        )
        continue
      }
      const item = LIST_ITEM.exec(line)
      if (item) {
        flush()
        const ordered = /\d/.test(item[1])
        const items = []
        while (i < lines.length) {
          const m = LIST_ITEM.exec(lines[i])
          if (m && /\d/.test(m[1]) === ordered) {
            items.push(inline(m[2]))
            i++
          } else if (items.length && lines[i].trim() && /^\s{2,}\S/.test(lines[i])) {
            // A wrapped continuation line of the item above.
            items[items.length - 1] += '<br>' + inline(lines[i].trim())
            i++
          } else break
        }
        const tag = ordered ? 'ol' : 'ul'
        out.push(`<${tag}>${items.map((x) => `<li>${x}</li>`).join('')}</${tag}>`)
        continue
      }
      if (/^\s*>\s?/.test(line)) {
        flush()
        const quote = []
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) quote.push(lines[i++].replace(/^\s*>\s?/, ''))
        out.push(`<blockquote>${quote.map(inline).join('<br>')}</blockquote>`)
        continue
      }
      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
        flush()
        out.push('<hr>')
        i++
        continue
      }
      if (!line.trim()) {
        flush()
        i++
        continue
      }
      paragraph.push(line)
      i++
    }
    flush()
    return out.join('\n')
  }

  return { escapeHtml, renderMarkdown }
})
