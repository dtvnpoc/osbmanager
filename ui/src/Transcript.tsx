import { usePrefs } from './prefs'
import { useEffect, useRef, useState } from 'react'
import {
  LuBrain,
  LuCheck,
  LuChevronDown,
  LuChevronRight,
  LuCircleAlert,
  LuEllipsis,
  LuFilePen,
  LuFileText,
  LuGlobe,
  LuMinimize2,
  LuSearch,
  LuSparkles,
  LuTerminal,
  LuWrench,
} from 'react-icons/lu'
import type { Message, ToolCall } from './types'
import { ICON_SMALL, Spinner } from './ui'

/* ---------- text with fenced code blocks ---------- */

type Piece = { kind: 'text' | 'code'; value: string; lang?: string }

/** Splits ``` fences out of the text. An unclosed fence (still streaming) is treated as code. */
function splitFences(text: string): Piece[] {
  const pieces: Piece[] = []
  const lines = text.split('\n')
  let buffer: string[] = []
  let inCode = false
  let lang = ''

  const flush = (kind: Piece['kind']) => {
    if (buffer.length === 0) return
    pieces.push({ kind, value: buffer.join('\n'), lang: kind === 'code' ? lang : undefined })
    buffer = []
  }

  for (const line of lines) {
    const fence = /^\s*```\s*([\w+-]*)\s*$/.exec(line)
    if (fence) {
      flush(inCode ? 'code' : 'text')
      inCode = !inCode
      lang = inCode ? fence[1] : ''
      continue
    }
    buffer.push(line)
  }
  flush(inCode ? 'code' : 'text')

  return pieces
}

/** `inline code` inside a paragraph. */
function InlineText({ value }: { value: string }) {
  const parts = value.split(/(`[^`\n]+`)/g)
  return (
    <>
      {parts.map((part, index) =>
        part.length > 2 && part.startsWith('`') && part.endsWith('`') ? (
          <code key={index} className="osb-inline-code">
            {part.slice(1, -1)}
          </code>
        ) : (
          <span key={index}>{part}</span>
        ),
      )}
    </>
  )
}

export function RichText({ text, caret }: { text: string; caret?: boolean }) {
  const pieces = splitFences(text)
  const last = pieces.length - 1
  const mark = <span className="osb-caret" aria-hidden />

  return (
    <>
      {pieces.map((piece, index) =>
        piece.kind === 'code' ? (
          <pre key={index} className="osb-codeblock" data-lang={piece.lang || undefined}>
            <code>
              {piece.value}
              {caret && index === last ? mark : null}
            </code>
          </pre>
        ) : (
          <div key={index} className="osb-prose">
            <InlineText value={piece.value} />
            {caret && index === last ? mark : null}
          </div>
        ),
      )}
    </>
  )
}

/* ---------- reasoning ---------- */

function Reasoning({ text, live }: { text: string; live: boolean }) {
  const prefs = usePrefs()
  const [open, setOpen] = useState(prefs.reasoning === 'expanded')

  return (
    <div className="osb-fold">
      <button
        type="button"
        className="osb-fold-head"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        {open ? <LuChevronDown {...ICON_SMALL} /> : <LuChevronRight {...ICON_SMALL} />}
        <LuBrain {...ICON_SMALL} />
        <span>Thinking</span>
        {live ? <Spinner /> : null}
      </button>
      {open ? <div className="osb-fold-body osb-muted">{text}</div> : null}
    </div>
  )
}

/* ---------- tool calls ---------- */

function toolIcon(name: string) {
  const key = name.toLowerCase()
  if (/(bash|shell|command|terminal)/.test(key)) return <LuTerminal {...ICON_SMALL} />
  if (/(edit|write|patch)/.test(key)) return <LuFilePen {...ICON_SMALL} />
  if (/(read|view|cat)/.test(key)) return <LuFileText {...ICON_SMALL} />
  if (/(grep|glob|search|find|list)/.test(key)) return <LuSearch {...ICON_SMALL} />
  if (/(web|fetch|http|url)/.test(key)) return <LuGlobe {...ICON_SMALL} />
  if (/(skill)/.test(key)) return <LuSparkles {...ICON_SMALL} />
  return <LuWrench {...ICON_SMALL} />
}

const KIND_LABEL: Record<string, string> = {
  shell: 'Shell',
  bash: 'Shell',
  read: 'Read',
  write: 'Write',
  edit: 'Edit',
  patch: 'Patch',
  glob: 'Glob',
  grep: 'Grep',
  list: 'List',
  webfetch: 'Fetch',
  websearch: 'Search',
  skill: 'Skill',
  subagent: 'Agent',
  task: 'Agent',
  question: 'Question',
  todowrite: 'Todos',
}

/** The one line that says what a tool did, like OpenCode's tool headers. */
function toolSubject(tool: ToolCall): string {
  const input = tool.input ?? {}
  const pick = (...keys: string[]) => {
    for (const key of keys) {
      const value = input[key]
      if (typeof value === 'string' && value) return value
    }
    return ''
  }
  const name = tool.name.toLowerCase()
  if (/^(shell|bash)$/.test(name)) return pick('description') || pick('command')
  if (/^(read|write|edit|patch|list)$/.test(name)) return pick('path', 'filePath', 'file')
  if (/^(glob|grep)$/.test(name)) {
    const where = pick('path', 'include')
    return pick('pattern') + (where ? `  in ${where}` : '')
  }
  if (/^(subagent|task)$/.test(name)) return pick('description', 'agent')
  if (name === 'skill') return pick('id', 'name')
  return tool.title || pick('description', 'path', 'query', 'url', 'name')
}

function DiffView({ diff }: { diff: string }) {
  const lines = diff.split('\n').filter((line) => !/^(Index:|={5,}|diff --git)/.test(line))
  return (
    <pre className="osb-tool-diff">
      {lines.map((line, index) => {
        const kind = line.startsWith('@@')
          ? 'hunk'
          : line.startsWith('+++') || line.startsWith('---')
            ? 'file'
            : line.startsWith('+')
              ? 'add'
              : line.startsWith('-')
                ? 'del'
                : 'ctx'
        return (
          <span key={index} className={'osb-tdl is-' + kind}>
            {line || ' '}
            {'\n'}
          </span>
        )
      })}
    </pre>
  )
}

function ToolDetails({ tool }: { tool: ToolCall }) {
  const name = tool.name.toLowerCase()
  const shell = /^(shell|bash)$/.test(name)
  const command = typeof tool.input?.command === 'string' ? tool.input.command : ''
  const known = new Set(['description', 'command', 'path', 'filePath', 'pattern', 'timeout'])
  const extra = Object.entries(tool.input ?? {}).filter(
    ([key]) => !(shell || /^(read|write|edit|glob|grep|list)$/.test(name)) || !known.has(key),
  )
  return (
    <div className="osb-tool-body">
      {shell && command ? (
        <pre className="osb-tool-cmd">
          <span className="osb-muted">$ </span>
          {command}
        </pre>
      ) : null}
      {!shell && extra.length && !/^(read|write|edit|glob|grep|list)$/.test(name) ? (
        <dl className="osb-tool-args">
          {extra.map(([key, value]) => (
            <div key={key}>
              <dt>{key}</dt>
              <dd>{String(value)}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {tool.diff ? <DiffView diff={tool.diff} /> : null}
      {tool.error ? (
        <pre className="osb-tool-out is-error">{tool.error}</pre>
      ) : tool.output && !(tool.diff && /^(edit|write|patch)$/.test(name)) ? (
        <pre className="osb-tool-out">{tool.output}</pre>
      ) : null}
      {shell && typeof tool.exit === 'number' && tool.exit !== 0 ? (
        <div className="osb-tool-exit">Exit code {tool.exit}</div>
      ) : null}
    </div>
  )
}

function ToolRow({ tool, defaultOpen = false }: { tool: ToolCall; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen)
  const running = tool.status === 'running' || tool.status === 'streaming'
  const subject = toolSubject(tool)
  const hasBody = !!(tool.error || tool.output || tool.diff || tool.input)
  const label = KIND_LABEL[tool.name.toLowerCase()] ?? tool.name

  return (
    <div className={'osb-tool' + (tool.status === 'error' ? ' is-error' : '')}>
      <button
        type="button"
        className="osb-tool-head"
        aria-expanded={open}
        disabled={!hasBody}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="osb-tool-icon">{toolIcon(tool.name)}</span>
        <span className="osb-tool-name">{label}</span>
        <span className="osb-tool-title" title={subject}>
          {subject}
        </span>
        <span className="osb-tool-status" title={tool.status}>
          {running ? <Spinner /> : null}
          {tool.status === 'error' ? <LuCircleAlert {...ICON_SMALL} /> : null}
          {hasBody ? (
            open ? (
              <LuChevronDown {...ICON_SMALL} />
            ) : (
              <LuChevronRight {...ICON_SMALL} />
            )
          ) : null}
        </span>
      </button>
      {open && hasBody ? <ToolDetails tool={tool} /> : null}
    </div>
  )
}

/* ---------- one message ---------- */

function PendingDots() {
  return (
    <span className="osb-dots" aria-label="Working">
      <i />
      <i />
      <i />
    </span>
  )
}

function CompactionDivider({ text }: { text: string }) {
  const [open, setOpen] = useState(false)

  return (
    <div className="osb-compaction">
      <button
        type="button"
        className="osb-compaction-head"
        aria-expanded={open}
        disabled={!text}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="osb-compaction-line" />
        <LuMinimize2 {...ICON_SMALL} />
        <span>Session compacted</span>
        {text ? (
          open ? (
            <LuChevronDown {...ICON_SMALL} />
          ) : (
            <LuChevronRight {...ICON_SMALL} />
          )
        ) : null}
        <span className="osb-compaction-line" />
      </button>
      {open && text ? <div className="osb-fold-body osb-muted">{text}</div> : null}
    </div>
  )
}

function ShellBlock({ text }: { text: string }) {
  const [first, ...rest] = text.split('\n')
  const command = first.replace(/^\$\s*/, '')
  const output = rest.join('\n').replace(/^\n/, '')

  return (
    <div className="osb-shell-block osb-mono">
      <div className="osb-shell-cmd">
        <span className="osb-muted">$</span> {command}
      </div>
      {output ? <pre className="osb-shell-out">{output}</pre> : null}
    </div>
  )
}

export type MessageAction = {
  id: string
  label: string
  icon?: React.ReactNode
  hint?: string
  onSelect: () => void
}

/** Hover (desktop) or tap (touch) menu on a user message. */
function MessageActions({ actions }: { actions: MessageAction[] }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent | TouchEvent) => {
      if (!ref.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('touchstart', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('touchstart', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  return (
    <div className={'osb-msg-actions' + (open ? ' is-open' : '')} ref={ref}>
      <button
        type="button"
        className="osb-msg-more"
        aria-label="Message actions"
        aria-haspopup="menu"
        aria-expanded={open}
        title="Message actions"
        onClick={() => setOpen((value) => !value)}
      >
        <LuEllipsis {...ICON_SMALL} />
      </button>
      {open ? (
        <div className="osb-msg-menu" role="menu">
          {actions.map((action) => (
            <button
              key={action.id}
              type="button"
              role="menuitem"
              className="osb-msg-menu-item"
              onClick={() => {
                setOpen(false)
                action.onSelect()
              }}
            >
              {action.icon}
              <span className="osb-msg-menu-text">
                <span>{action.label}</span>
                {action.hint ? <small>{action.hint}</small> : null}
              </span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}

export function MessageView({
  message,
  actions,
  reverted,
}: {
  message: Message
  actions?: MessageAction[]
  /** Part of a staged revert: shown faded until it is committed or undone. */
  reverted?: boolean
}) {
  const prefs = usePrefs()
  const { role } = message

  if (role === 'compaction') return <CompactionDivider text={message.text} />

  if (role === 'shell') {
    return (
      <div className={'osb-msg osb-msg-bot' + (reverted ? ' is-reverted' : '')}>
        <ShellBlock text={message.text} />
      </div>
    )
  }

  if (role === 'user') {
    return (
      <div
        className={
          'osb-msg osb-msg-user' +
          (reverted ? ' is-reverted' : '') +
          (message.delivery === 'steer' ? ' is-steer' : '')
        }
        title={message.delivery === 'steer' ? 'Steering: joins the running reply' : undefined}
      >
        <div className="osb-msg-user-text">
          {message.text || <em className="osb-muted">(no text)</em>}
        </div>
        {actions?.length ? <MessageActions actions={actions} /> : null}
      </div>
    )
  }

  const quiet = role === 'system' || role === 'synthetic' || role === 'skill'
  const hasBody = !!message.text || !!message.reasoning || !!message.tools?.length
  const pendingEmpty = !!message.pending && !hasBody

  const streaming = !!message.streaming

  return (
    <div
      className={
        'osb-msg osb-msg-bot' +
        (quiet ? ' osb-msg-quiet' : '') +
        (streaming ? ' is-streaming' : '') +
        (reverted ? ' is-reverted' : '')
      }
      aria-live={streaming ? 'polite' : undefined}
      aria-busy={streaming || undefined}
    >
      {role === 'skill' ? (
        <div className="osb-msg-label">
          <LuSparkles {...ICON_SMALL} /> Skill
        </div>
      ) : null}
      {role === 'system' ? <div className="osb-msg-label">System</div> : null}
      {role === 'synthetic' ? <div className="osb-msg-label">Automated</div> : null}

      {message.reasoning && prefs.reasoning !== 'hidden' ? (
        <Reasoning text={message.reasoning} live={!!message.pending && !message.text} />
      ) : null}

      {message.tools?.length ? (
        <div className="osb-tools">
          {message.tools.map((tool) => (
            <ToolRow key={tool.id} tool={tool} defaultOpen={prefs.toolCalls === 'expanded'} />
          ))}
        </div>
      ) : null}

      {message.text ? <RichText text={message.text} caret={streaming} /> : null}

      {message.error ? (
        <div className="osb-msg-error" role="alert">
          {message.error}
        </div>
      ) : null}

      {pendingEmpty || (message.pending && hasBody && !(streaming && message.text)) ? (
        <PendingDots />
      ) : null}
    </div>
  )
}
