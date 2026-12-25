import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { LuCheck, LuCopy } from 'react-icons/lu'
import { Lexer, type Token, type Tokens } from 'marked'
import './markdown.css'

/*
 * Markdown for chat messages. marked is used only as a lexer; every token is
 * turned into React elements here, so nothing is ever injected as raw HTML.
 * Raw HTML in the source shows up as plain text.
 */

type Caret = ReactNode | null

const SAFE_PROTOCOLS = new Set(['http:', 'https:', 'mailto:'])

/** Returns the href when it is an absolute http/https/mailto URL, otherwise null. */
function safeHref(href: string | null | undefined): string | null {
  if (!href) return null
  try {
    const url = new URL(href)
    return SAFE_PROTOCOLS.has(url.protocol) ? href : null
  } catch {
    return null
  }
}

const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  copy: '\u00a9',
  reg: '\u00ae',
  trade: '\u2122',
  hellip: '\u2026',
  mdash: '\u2014',
  ndash: '\u2013',
  laquo: '\u00ab',
  raquo: '\u00bb',
  middot: '\u00b7',
  times: '\u00d7',
  rarr: '\u2192',
  larr: '\u2190',
}

/** marked leaves entities like `&amp;` in text tokens; decode the common ones. */
function decode(text: string): string {
  if (!text.includes('&')) return text
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    }
    return NAMED[body.toLowerCase()] ?? whole
  })
}

/** Index of the last token that actually renders something. */
function lastVisible(tokens: Token[]): number {
  for (let i = tokens.length - 1; i >= 0; i--) {
    const t = tokens[i]
    if (t.type !== 'space' && t.type !== 'def') return i
  }
  return -1
}

/* ---------- inline ---------- */

function renderInline(tokens: Token[] | undefined, fallback = ''): ReactNode {
  if (!tokens || tokens.length === 0) return decode(fallback)
  return tokens.map((t, i) => <InlineToken key={i} token={t} />)
}

function InlineToken({ token }: { token: Token }): ReactNode {
  switch (token.type) {
    case 'text': {
      const t = token as Tokens.Text
      return t.tokens && t.tokens.length > 0 ? renderInline(t.tokens) : decode(t.text)
    }
    case 'escape':
      return (token as Tokens.Escape).text
    case 'strong':
      return <strong>{renderInline((token as Tokens.Strong).tokens)}</strong>
    case 'em':
      return <em>{renderInline((token as Tokens.Em).tokens)}</em>
    case 'del':
      return <del>{renderInline((token as Tokens.Del).tokens)}</del>
    case 'codespan':
      return <code className="osb-md-code-inline">{(token as Tokens.Codespan).text}</code>
    case 'br':
      return <br />
    case 'link': {
      const t = token as Tokens.Link
      const href = safeHref(t.href)
      const body = renderInline(t.tokens, t.text)
      if (!href) return <span>{body}</span>
      return (
        <a href={href} title={t.title ?? undefined} target="_blank" rel="noreferrer noopener">
          {body}
        </a>
      )
    }
    case 'image': {
      // Never load remote images from model output; show a link instead.
      const t = token as Tokens.Image
      const href = safeHref(t.href)
      const label = decode(t.text) || 'image'
      if (!href) return <span className="osb-md-image">{label}</span>
      return (
        <a className="osb-md-image" href={href} title={t.title ?? href} target="_blank" rel="noreferrer noopener">
          {label}
        </a>
      )
    }
    case 'checkbox':
      return <input className="osb-md-task" type="checkbox" checked={(token as Tokens.Checkbox).checked} disabled readOnly />
    case 'html':
      return (token as Tokens.HTML).text
    default:
      return 'raw' in token ? String(token.raw ?? '') : null
  }
}

/* ---------- code block ---------- */

// The highlighter (highlight.js grammars) loads on the first code block with a language.
type Highlighter = typeof import('./highlight')
let highlighter: Highlighter | null = null
let loadingHighlighter: Promise<Highlighter> | null = null

function useHighlighter(enabled: boolean): Highlighter | null {
  const [loaded, setLoaded] = useState(highlighter)
  useEffect(() => {
    if (!enabled || loaded) return
    let live = true
    loadingHighlighter ??= import('./highlight').then((mod) => (highlighter = mod))
    loadingHighlighter.then((mod) => live && setLoaded(mod)).catch(() => {})
    return () => {
      live = false
    }
  }, [enabled, loaded])
  return loaded
}

function CodeBlock({ code, lang, caret }: { code: string; lang?: string; caret: Caret }) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  const language = lang?.trim().split(/\s+/)[0] || undefined
  const hl = useHighlighter(!!language)
  const highlighted = useMemo(() => hl?.highlightCode(code, language) ?? null, [hl, code, language])

  useEffect(() => () => window.clearTimeout(timer.current), [])

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => setCopied(false), 1400)
    } catch {
      /* clipboard unavailable (insecure context); nothing to do */
    }
  }

  return (
    <div className="osb-md-pre">
      <pre className="osb-codeblock" data-lang={language}>
        <code className={highlighted ? 'hljs' : undefined}>
          {highlighted ?? code}
          {caret}
        </code>
      </pre>
      {code.length > 0 ? (
        <button
          type="button"
          className={`osb-md-copy${copied ? ' is-copied' : ''}`}
          onClick={copy}
          aria-label={copied ? 'Copied' : 'Copy code'}
          title={copied ? 'Copied' : 'Copy code'}
        >
          {copied ? <LuCheck size={12} /> : <LuCopy size={12} />}
          <span>{copied ? 'Copied' : 'Copy'}</span>
        </button>
      ) : null}
    </div>
  )
}

/* ---------- blocks ---------- */

function renderBlocks(tokens: Token[], caret: Caret): ReactNode[] {
  const last = lastVisible(tokens)
  const out: ReactNode[] = []
  tokens.forEach((t, i) => {
    if (t.type === 'space' || t.type === 'def') return
    out.push(<Block key={i} token={t} caret={i === last ? caret : null} />)
  })
  // Nothing visible yet (e.g. only whitespace) - still show the caret.
  if (last === -1 && caret) out.push(<p key="caret">{caret}</p>)
  return out
}

function ListItem({ item, caret }: { item: Tokens.ListItem; caret: Caret }) {
  const tokens = item.tokens
  const checkboxAt = tokens.findIndex((t) => t.type === 'checkbox')
  const box = checkboxAt >= 0 ? (tokens[checkboxAt] as Tokens.Checkbox) : null
  const rest = checkboxAt >= 0 ? tokens.filter((_, i) => i !== checkboxAt) : tokens
  const showBox = item.task || box !== null

  return (
    <li className={showBox ? 'is-task' : undefined}>
      {showBox ? (
        <input className="osb-md-task" type="checkbox" checked={box?.checked ?? item.checked ?? false} disabled readOnly />
      ) : null}
      {renderBlocks(rest, caret)}
    </li>
  )
}

function Block({ token, caret }: { token: Token; caret: Caret }): ReactNode {
  switch (token.type) {
    case 'paragraph': {
      const t = token as Tokens.Paragraph
      return (
        <p>
          {renderInline(t.tokens, t.text)}
          {caret}
        </p>
      )
    }
    case 'text': {
      // Tight list items hold `text` blocks rather than paragraphs.
      const t = token as Tokens.Text
      return (
        <span className="osb-md-text">
          {t.tokens && t.tokens.length > 0 ? renderInline(t.tokens) : decode(t.text)}
          {caret}
        </span>
      )
    }
    case 'heading': {
      const t = token as Tokens.Heading
      const level = Math.min(Math.max(t.depth, 1), 6)
      const Tag = `h${level}` as 'h1'
      return (
        <Tag>
          {renderInline(t.tokens, t.text)}
          {caret}
        </Tag>
      )
    }
    case 'code': {
      const t = token as Tokens.Code
      return <CodeBlock code={t.text} lang={t.lang} caret={caret} />
    }
    case 'blockquote': {
      const t = token as Tokens.Blockquote
      return <blockquote>{renderBlocks(t.tokens, caret)}</blockquote>
    }
    case 'hr':
      return (
        <>
          <hr />
          {caret ? <p>{caret}</p> : null}
        </>
      )
    case 'list': {
      const t = token as Tokens.List
      const items = t.items
      const body = items.map((item, i) => (
        <ListItem key={i} item={item} caret={i === items.length - 1 ? caret : null} />
      ))
      const cls = [t.loose ? 'is-loose' : '', items.some((i) => i.task) ? 'has-tasks' : ''].filter(Boolean).join(' ')
      if (t.ordered) {
        const start = typeof t.start === 'number' ? t.start : Number(t.start) || 1
        return (
          <ol className={cls || undefined} start={start !== 1 ? start : undefined}>
            {body}
          </ol>
        )
      }
      return <ul className={cls || undefined}>{body}</ul>
    }
    case 'table': {
      const t = token as Tokens.Table
      const lastRow = t.rows.length - 1
      const align = (a: Tokens.TableCell['align']) => (a ? { textAlign: a } : undefined)
      return (
        <div className="osb-md-table" role="region" tabIndex={0} aria-label="Table">
          <table>
            <thead>
              <tr>
                {t.header.map((cell, i) => (
                  <th key={i} style={align(cell.align ?? t.align[i])}>
                    {renderInline(cell.tokens, cell.text)}
                    {lastRow < 0 && i === t.header.length - 1 ? caret : null}
                  </th>
                ))}
              </tr>
            </thead>
            {t.rows.length > 0 ? (
              <tbody>
                {t.rows.map((row, r) => (
                  <tr key={r}>
                    {row.map((cell, i) => (
                      <td key={i} style={align(cell.align ?? t.align[i])}>
                        {renderInline(cell.tokens, cell.text)}
                        {r === lastRow && i === row.length - 1 ? caret : null}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            ) : null}
          </table>
        </div>
      )
    }
    case 'html': {
      const t = token as Tokens.HTML
      return (
        <p className="osb-md-raw">
          {t.text}
          {caret}
        </p>
      )
    }
    case 'checkbox':
      return <InlineToken token={token} />
    default:
      return 'raw' in token && token.raw ? (
        <p>
          {String(token.raw)}
          {caret}
        </p>
      ) : null
  }
}

/* ---------- entry ---------- */

function lex(text: string): Token[] {
  try {
    return Lexer.lex(text, { gfm: true, breaks: false })
  } catch {
    return [{ type: 'paragraph', raw: text, text, tokens: [{ type: 'text', raw: text, text }] } as Token]
  }
}

export const Markdown = memo(function Markdown({
  text,
  caret,
  muted,
}: {
  text: string
  caret?: boolean
  /** Quieter colors, for reasoning ("Thinking") text. */
  muted?: boolean
}) {
  const tokens = useMemo(() => lex(text), [text])
  const mark = caret ? <span className="osb-caret" aria-hidden /> : null
  return <div className={'osb-md' + (muted ? ' is-muted' : '')}>{renderBlocks(tokens, mark)}</div>
})
