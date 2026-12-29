import { usePrefs } from './prefs'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Markdown } from './Markdown'
import './message-extras.css'
import { ShellBackgroundLine, ShellMoveToBackground } from './ShellBackground'
import { isShellTool, stripBackgroundNotes } from './backgroundShell'
import {
  LuBrain,
  LuImage,
  LuInfo,
  LuX,
  LuCheck,
  LuChevronDown,
  LuChevronRight,
  LuCircleAlert,
  LuCopy,
  LuFilePen,
  LuGitFork,
  LuUndo2,
  LuFileText,
  LuGlobe,
  LuMinimize2,
  LuSearch,
  LuSparkles,
  LuTerminal,
  LuWrench,
} from 'react-icons/lu'
import type { Message, ToolCall } from './types'
import { ICON, ICON_SMALL, Spinner } from './ui'
import type { useContextMenu } from './ContextMenu'

/** Props from `useContextMenu().bind(...)` for a row that opens a menu. */
export type MenuBinding = ReturnType<ReturnType<typeof useContextMenu>['bind']>

/* ---------- rich text ---------- */

/** Assistant text: Markdown with a streaming caret. Kept as an alias for older imports. */
export function RichText({ text, caret }: { text: string; caret?: boolean }) {
  return <Markdown text={text} caret={caret} />
}

/* ---------- user attachments ---------- */

/** Loads one attachment of a user message (plugin 0.2.108+). */
export type AttachmentSource = {
  sessionID: string
  load: (messageID: string, index: number) => Promise<{ mime: string; base64: string }>
}

type FileRef = { name: string; mime?: string; index: number }

const THUMB_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|svg|avif|heic|ico)$/i
const FILE_LINE = /^\[file: (.*)\]$/

/**
 * Splits the trailing `[file: NAME]` lines (one per attachment) off a user
 * message. Uses `files` when the plugin sent them, else the names in the text.
 */
export function splitUserText(message: Pick<Message, 'text' | 'files'>): { text: string; files: FileRef[] } {
  const lines = (message.text ?? '').split('\n')
  const names: string[] = []
  let end = lines.length
  while (end > 0 && !lines[end - 1].trim()) end--
  while (end > 0) {
    const match = FILE_LINE.exec(lines[end - 1].trim())
    if (!match) break
    names.unshift(match[1])
    end--
  }
  const text = lines.slice(0, end).join('\n').replace(/\s+$/, '')
  const files: FileRef[] = message.files?.length
    ? message.files.map((file, index) => ({ name: file.name, mime: file.mime, index }))
    : names.map((name, index) => ({ name, index }))
  return { text, files }
}

function isImage(file: FileRef) {
  return file.mime ? file.mime.startsWith('image/') : IMAGE_EXT.test(file.name)
}

/** Decoded attachment blobs, shared across remounts. Small LRU so scrolling back does not refetch. */
const blobCache = new Map<string, Promise<Blob>>()
function loadBlob(key: string, fetcher: () => Promise<{ mime: string; base64: string }>): Promise<Blob> {
  const hit = blobCache.get(key)
  if (hit) {
    blobCache.delete(key)
    blobCache.set(key, hit)
    return hit
  }
  const promise = fetcher().then(({ mime, base64 }) => {
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))
    return new Blob([bytes], { type: mime })
  })
  promise.catch(() => blobCache.delete(key))
  blobCache.set(key, promise)
  while (blobCache.size > 48) blobCache.delete(blobCache.keys().next().value!)
  return promise
}

function FileChip({ file }: { file: FileRef }) {
  return (
    <span className="osb-file-chip" title={file.name}>
      {isImage(file) ? <LuImage {...ICON_SMALL} /> : <LuFileText {...ICON_SMALL} />}
      <span className="osb-file-chip-name">{file.name}</span>
    </span>
  )
}

function Lightbox({ src, name, onClose }: { src: string; name: string; onClose: () => void }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  return createPortal(
    <div className="osb-lightbox" role="dialog" aria-modal="true" aria-label={name} onClick={onClose}>
      <img src={src} alt={name} />
      <button type="button" className="osb-lightbox-close" aria-label="Close" onClick={onClose}>
        <LuX {...ICON} />
      </button>
      <span className="osb-lightbox-name">{name}</span>
    </div>,
    document.body,
  )
}

/** A lazy thumbnail; falls back to a chip when it cannot be loaded. */
function Thumb({
  file,
  messageID,
  source,
  onFail,
}: {
  file: FileRef
  messageID: string
  source: AttachmentSource
  onFail: () => void
}) {
  const ref = useRef<HTMLButtonElement>(null)
  const [visible, setVisible] = useState(false)
  const [url, setUrl] = useState<string | null>(null)
  const [zoom, setZoom] = useState(false)

  useEffect(() => {
    const el = ref.current
    if (!el || visible) return
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true)
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setVisible(true)
      },
      { rootMargin: '200px' },
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [visible])

  useEffect(() => {
    if (!visible) return
    let alive = true
    let objectUrl: string | null = null
    loadBlob(`${source.sessionID}:${messageID}:${file.index}`, () => source.load(messageID, file.index))
      .then((blob) => {
        if (!alive) return
        if (!THUMB_MIMES.has(blob.type)) throw new Error('unsupported')
        objectUrl = URL.createObjectURL(blob)
        setUrl(objectUrl)
      })
      .catch(() => {
        if (alive) onFail()
      })
    return () => {
      alive = false
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, source.sessionID, messageID, file.index])

  return (
    <>
      <button
        ref={ref}
        type="button"
        className={'osb-thumb' + (url ? '' : ' is-loading')}
        title={file.name}
        aria-label={`Open ${file.name}`}
        disabled={!url}
        onClick={() => setZoom(true)}
      >
        {url ? <img src={url} alt={file.name} /> : <LuImage {...ICON} />}
      </button>
      {zoom && url ? <Lightbox src={url} name={file.name} onClose={() => setZoom(false)} /> : null}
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
      {open ? (
        <div className="osb-fold-body osb-muted osb-fold-md">
          <Markdown text={text} muted />
        </div>
      ) : null}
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
  // Backgrounded shells: drop OpenCode's notes meant for the model, keep the rest.
  const output = shell && tool.background && tool.output ? stripBackgroundNotes(tool.output) : tool.output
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
      ) : output && !(tool.diff && /^(edit|write|patch)$/.test(name)) ? (
        <pre className="osb-tool-out">{output}</pre>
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
      {tool.status === 'running' && !tool.background && isShellTool(tool.name) ? (
        <ShellMoveToBackground />
      ) : null}
      {tool.background && isShellTool(tool.name) ? (
        <ShellBackgroundLine
          shellID={tool.background}
          command={typeof tool.input?.command === 'string' ? tool.input.command : undefined}
        />
      ) : null}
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
  /** 'fork' and 'revert' get OpenCode's icons; anything else needs `icon`. */
  id: string
  /** Tooltip and accessible name, e.g. "Fork from here". */
  label: string
  icon?: React.ReactNode
  hint?: string
  /** Why the action can't run right now (shown as the tooltip); the button stays focusable. */
  disabledReason?: string
  onSelect: () => void
}

/** Copies text; falls back to a hidden textarea where the async clipboard is unavailable (plain http). */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    /* fall through */
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    area.style.pointerEvents = 'none'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    return ok
  } catch {
    return false
  }
}

function CopyButton({ text, label = 'Copy message' }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  return (
    <button
      type="button"
      className={'osb-msg-tool osb-msg-copy' + (copied ? ' is-done' : '')}
      aria-label={copied ? 'Copied' : label}
      title={copied ? 'Copied' : label}
      onClick={() => {
        void copyText(text).then((ok) => {
          if (!ok) return
          setCopied(true)
          window.clearTimeout(timer.current)
          timer.current = window.setTimeout(() => setCopied(false), 1500)
        })
      }}
    >
      {copied ? <LuCheck {...ICON_SMALL} /> : <LuCopy {...ICON_SMALL} />}
    </button>
  )
}

const ACTION_ICON: Record<string, React.ReactNode> = {
  fork: <LuGitFork {...ICON_SMALL} />,
  revert: <LuUndo2 {...ICON_SMALL} />,
}

/** OpenCode's row under a message: Copy, then Fork and Undo for user messages. */
function MessageToolbar({
  text,
  actions,
  align,
}: {
  text: string
  actions?: MessageAction[]
  align: 'end' | 'start'
}) {
  return (
    <div className={'osb-msg-toolbar is-' + align} role="toolbar" aria-label="Message actions">
      {text ? <CopyButton text={text} /> : null}
      {actions?.map((action) => {
        const blocked = !!action.disabledReason
        const tip = blocked ? `${action.label}: ${action.disabledReason}` : action.hint ? `${action.label}: ${action.hint}` : action.label
        return (
          <button
            key={action.id}
            type="button"
            className={`osb-msg-tool osb-msg-${action.id}`}
            aria-label={action.label}
            aria-disabled={blocked || undefined}
            title={tip}
            onClick={() => {
              if (!blocked) action.onSelect()
            }}
          >
            {action.icon ?? ACTION_ICON[action.id]}
          </button>
        )
      })}
    </div>
  )
}

function UserMessage({
  message,
  actions,
  reverted,
  attachments,
  menu,
}: {
  message: Message
  actions?: MessageAction[]
  reverted?: boolean
  attachments?: AttachmentSource
  /** Right-click / long-press handlers (steering and queued messages). */
  menu?: MenuBinding
}) {
  const { text, files } = useMemo(() => splitUserText(message), [message.text, message.files])
  const [failed, setFailed] = useState<ReadonlySet<number>>(() => new Set())
  // Thumbnails need the plugin's file list (exact MIME) and a loader; pseudo-messages have neither.
  const canThumb = !!attachments && !!message.files?.length && !message.delivery && !message.id.startsWith('inbox-')
  const thumbs = canThumb ? files.filter((file) => THUMB_MIMES.has(file.mime ?? '') && !failed.has(file.index)) : []
  const chips = files.filter((file) => !thumbs.includes(file))
  const steer = message.delivery === 'steer'
  // Real, settled messages only: no steering/queued/draft pseudo-messages, nothing inside a staged revert.
  const pseudo =
    !!message.delivery ||
    !!message.pending ||
    message.id.startsWith('inbox-') ||
    message.id.startsWith('draft')
  const showTools = !pseudo && !reverted && (!!text || !!actions?.length)

  return (
    <div
      className={'osb-msg-user-wrap' + (reverted ? ' is-reverted' : '') + (showTools ? ' has-tools' : '') + (menu ? ' osb-hold' : '')}
      {...(menu ?? {})}
      tabIndex={menu ? 0 : undefined}
    >
      {thumbs.length ? (
        <div className="osb-thumbs" aria-label="Attached images">
          {thumbs.map((file) => (
            <Thumb
              key={file.index}
              file={file}
              messageID={message.id}
              source={attachments!}
              onFail={() => setFailed((current) => new Set(current).add(file.index))}
            />
          ))}
        </div>
      ) : null}
      <div
        className={'osb-msg osb-msg-user' + (steer ? ' is-steer' : '')}
        title={steer ? 'Steering: joins the running reply' : undefined}
      >
        <div className="osb-msg-user-body">
          {text ? (
            <div className="osb-msg-user-text">{text}</div>
          ) : !files.length ? (
            <div className="osb-msg-user-text">
              <em className="osb-muted">(no text)</em>
            </div>
          ) : null}
          {chips.length ? (
            <div className="osb-file-chips">
              {chips.map((file) => (
                <FileChip key={file.index} file={file} />
              ))}
            </div>
          ) : null}
        </div>
      </div>
      {showTools ? <MessageToolbar text={text} actions={actions} align="end" /> : null}
    </div>
  )
}

/** One transcript row. Memoized: rows only re-render when their own message or props change. */
export const MessageView = memo(function MessageView({
  message,
  actions,
  reverted,
  attachments,
  menu,
}: {
  message: Message
  actions?: MessageAction[]
  /** Part of a staged revert: shown faded until it is committed or undone. */
  reverted?: boolean
  /** Loads image attachments of user messages for thumbnails; omit to show chips only. */
  attachments?: AttachmentSource
  menu?: MenuBinding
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
    return <UserMessage message={message} actions={actions} reverted={reverted} attachments={attachments} menu={menu} />
  }

  // Automated notes (goal kickoffs, system notes): one muted line, like OpenCode's "ⓘ Goal: …".
  if ((role === 'system' || role === 'synthetic') && message.text && !message.tools?.length && !message.reasoning) {
    return (
      <div className={'osb-msg osb-msg-info' + (reverted ? ' is-reverted' : '')}>
        <LuInfo {...ICON_SMALL} className="osb-ico osb-msg-info-icon" />
        <span className="osb-msg-info-text">{message.text.trim()}</span>
        {message.pending ? <Spinner /> : null}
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
      {(role === 'system' || role === 'synthetic') && message.text ? (
        <div className="osb-msg-label">
          <LuInfo {...ICON_SMALL} /> {role === 'system' ? 'System' : 'Automated'}
        </div>
      ) : null}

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

      {message.text ? <Markdown text={message.text} caret={streaming} /> : null}

      {message.error ? (
        <div className="osb-msg-error" role="alert">
          {message.error}
        </div>
      ) : null}

      {pendingEmpty || (message.pending && hasBody && !(streaming && message.text)) ? (
        <PendingDots />
      ) : null}

      {role === 'assistant' && message.text && !streaming && !message.pending && !reverted ? (
        <MessageToolbar text={message.text} align="start" />
      ) : null}
    </div>
  )
})
