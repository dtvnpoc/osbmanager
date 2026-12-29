import { getPrefs } from './prefs'
import {
  forwardRef,
  memo,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import {
  LuArrowUp,
  LuChevronDown,
  LuFileText,
  LuPaperclip,
  LuPlus,
  LuSquare,
  LuTerminal,
  LuX,
} from 'react-icons/lu'
import { formatBytes, type Pending } from './attachments'
import { filterCommands, type SlashCommand } from './commands'
import type { Delivery } from './types'
import { PluginSlot } from './plugins/PluginViews'
import { ICON, ICON_SMALL, OptionList, Spinner, StatusDot, type PickItem } from './ui'

const SLASH_ONLY = /^\/\S*$/

/** The draft lives here, not in the session page, so typing doesn't re-render the transcript. */
export type ComposerHandle = {
  get: () => string
  set: (value: string) => void
  /** Like setState with a function; `at` is the caret when the box has focus. */
  update: (fn: (current: string, at: number) => string) => void
}

/** The manager refuses prompts over 64 KiB (UTF-8 bytes). */
export const PROMPT_LIMIT = 64 * 1024
const COUNTER_FROM = 8000
const encoder = new TextEncoder()
const byteLength = (text: string) =>
  // ASCII-only text (the common paste) needs no encoding pass.
  /^[\x00-\x7f]*$/.test(text) ? text.length : encoder.encode(text).length

export type ComposerProps = {
  /** Text the composer starts with (a new key resets it). */
  initialText?: string
  /** Called only when the box goes from empty to not empty and back. */
  onEmptyChange?: (empty: boolean) => void
  /** Too long to send as a prompt: offered instead of sending. */
  onSendAsFile?: (text: string) => void
  placeholder: string
  /** No session, or the client is offline. */
  disabled: boolean
  /** A reply is being produced right now. */
  running: boolean
  /** A request from this composer is still in flight. */
  sending: boolean
  /** The stop request is on its way. */
  stopping?: boolean
  delivery: Delivery
  onDelivery: (value: Delivery) => void
  commands: SlashCommand[]
  agents?: { id: string; name: string; description?: string }[]
  skills?: { id: string; name: string; description?: string }[]
  subagents?: { name: string; description?: string }[]
  onFilesFind?: (query: string) => Promise<{ path: string; type: 'file' | 'directory' }[]>
  onSubmit: () => void
  onStop: () => void
  onPickCommand: (command: SlashCommand) => void
  onPlus: () => void
  agentLabel: string
  modelLabel: string
  /** The chosen variant's label (`High`), empty for the default. */
  modelVariant?: string
  modelProvider?: string
  modelFree: boolean
  clientName: string
  clientOnline: boolean
  onAgentChip: () => void
  onModelChip: () => void
  /** Popups that anchor to the composer (plus menu, pickers). */
  popups?: ReactNode
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
  /** Attachments (plugin 0.2.8+). Absent: no attach button, paste and drop are ignored. */
  attachments?: Pending[]
  onAttach?: (files: File[]) => void
  onRemoveAttachment?: (id: string) => void
  attachError?: string
  /** `!command` runs in the session's shell (plugin 0.2.8+). */
  shellEnabled?: boolean
}

export const Composer = memo(
  forwardRef<ComposerHandle, ComposerProps>(function Composer(props, handle) {
  const {
    initialText = '',
    onEmptyChange,
    onSendAsFile,
    placeholder,
    disabled,
    running,
    sending,
    stopping = false,
    delivery,
    onDelivery,
    commands,
    agents = [],
    skills = [],
    subagents = [],
    onFilesFind,
    onSubmit,
    onStop,
    onPickCommand,
    onPlus,
    agentLabel,
    modelLabel,
    modelVariant = '',
    modelProvider = '',
    modelFree,
    clientName,
    clientOnline,
    onAgentChip,
    onModelChip,
    popups,
    textareaRef,
    attachments = [],
    onAttach,
    onRemoveAttachment,
    attachError,
    shellEnabled,
  } = props

  const [text, setTextState] = useState(initialText)
  const textRef = useRef(text)
  textRef.current = text
  const onText = (value: string) => {
    textRef.current = value
    setTextState(value)
  }
  const emptyRef = useRef(!text.trim())
  useEffect(() => {
    const empty = !text.trim()
    if (empty !== emptyRef.current) {
      emptyRef.current = empty
      onEmptyChange?.(empty)
    }
  }, [text, onEmptyChange])
  useImperativeHandle(
    handle,
    () => ({
      get: () => textRef.current,
      set: (value) => {
        textRef.current = value
        setTextState(value)
      },
      update: (fn) => {
        const el = textareaRef.current
        const at =
          el && document.activeElement === el
            ? (el.selectionStart ?? textRef.current.length)
            : textRef.current.length
        const next = fn(textRef.current, at)
        textRef.current = next
        setTextState(next)
      },
    }),
    [textareaRef],
  )

  const fileRef = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)
  const dragDepth = useRef(0)
  const shellMode = !!shellEnabled && text.startsWith('!')

  const [dismissed, setDismissed] = useState(false)
  const [index, setIndex] = useState(0)
  const slashRef = useRef<HTMLDivElement>(null)

  // @ mention handling
  const [atQuery, setAtQuery] = useState<string | null>(null)
  const [atIndex, setAtIndex] = useState(0)
  const [fileResults, setFileResults] = useState<{ path: string; type: 'file' | 'directory' }[]>([])

  useEffect(() => {
    if (atQuery === null || !onFilesFind) {
      setFileResults([])
      return
    }
    let active = true
    const handle = window.setTimeout(async () => {
      const res = await onFilesFind(atQuery)
      if (active) setFileResults(res)
    }, 150)
    return () => {
      active = false
      window.clearTimeout(handle)
    }
  }, [atQuery, onFilesFind])

  // Detect @ query based on caret position or last word starting with @
  useEffect(() => {
    const el = textareaRef.current
    if (!el) {
      setAtQuery(null)
      return
    }
    const pos = el.selectionStart ?? text.length
    // Only the word at the caret matters; never scan a long paste from the start.
    const from = Math.max(0, pos - 200)
    const textBefore = text.slice(from, pos)
    const match = textBefore.match(/(?:^|\s)@([^\s@]*)$/)
    if (match && (from === 0 || match.index! > 0 || /\s/.test(textBefore[0]))) {
      setAtQuery(match[1])
      setAtId(from + match.index! + (match[0].startsWith('@') ? 0 : 1))
    } else {
      setAtQuery(null)
    }
  }, [text, textareaRef])

  const [atId, setAtId] = useState(0)

  const atItems = useMemo<PickItem[]>(() => {
    if (atQuery === null) return []
    const q = atQuery.toLowerCase()
    const items: PickItem[] = []

    // Files
    for (const f of fileResults) {
      if (f.path.toLowerCase().includes(q)) {
        items.push({
          id: 'file:' + f.path,
          label: f.path,
          title: f.path,
          description: f.type,
          group: 'Files',
          onSelect: () => insertAtToken(f.path),
        })
      }
    }

    // Agents
    for (const a of agents.concat(subagents as any)) {
      if (a.name.toLowerCase().includes(q) || (a.description && a.description.toLowerCase().includes(q))) {
        items.push({
          id: 'agent:' + a.name,
          label: a.name,
          title: a.name,
          description: a.description || 'Agent',
          group: 'Agents',
          onSelect: () => insertAtToken(a.name),
        })
      }
    }

    // Skills
    for (const s of (skills || [])) {
      if (s.name.toLowerCase().includes(q) || s.id.toLowerCase().includes(q)) {
        items.push({
          id: 'skill:' + s.id,
          label: s.name,
          title: s.name,
          description: s.description || s.id,
          group: 'Skills',
          onSelect: () => insertAtToken(s.id),
        })
      }
    }

    return items
  }, [atQuery, fileResults, agents, subagents, skills])

  function insertAtToken(token: string) {
    const el = textareaRef.current
    const pos = el ? el.selectionStart ?? text.length : text.length
    const before = text.slice(0, atId)
    const after = text.slice(pos)
    const nextText = `${before}@${token} ${after}`
    onText(nextText)
    setAtQuery(null)
    window.setTimeout(() => {
      if (el) {
        const newPos = atId + token.length + 2
        el.setSelectionRange(newPos, newPos)
        el.focus()
      }
    }, 0)
  }

  const query = SLASH_ONLY.test(text) ? text.slice(1) : null
  const matches = useMemo(
    () => (query === null ? [] : filterCommands(commands, query)),
    [commands, query],
  )
  const menuOpen = !disabled && query !== null && !dismissed && matches.length > 0
  const atMenuOpen = !disabled && !shellMode && atQuery !== null && atItems.length > 0

  useEffect(() => {
    setIndex(0)
  }, [query, atQuery])

  // Grow from one line to six, then scroll. One measure per frame, and none once the box is at
  // its tallest and still growing (a big paste): reading scrollHeight forces a layout.
  const sizeRef = useRef({ frame: 0, max: 0, full: false, length: 0 })
  useLayoutEffect(() => {
    const el = textareaRef.current
    if (!el) return
    const state = sizeRef.current
    const grew = text.length >= state.length
    state.length = text.length
    if (state.full && grew) return
    cancelAnimationFrame(state.frame)
    state.frame = requestAnimationFrame(() => {
      if (!state.max) state.max = (parseFloat(getComputedStyle(el).lineHeight) || 20) * 6 + 4
      el.style.height = 'auto'
      const height = Math.min(el.scrollHeight, state.max)
      el.style.height = height + 'px'
      state.full = height >= state.max
    })
  }, [text, textareaRef])
  useEffect(() => () => cancelAnimationFrame(sizeRef.current.frame), [])

  const bytes = text.length > COUNTER_FROM ? byteLength(text) : text.length
  const tooLong = bytes > PROMPT_LIMIT

  const items: PickItem[] = matches.map((command) => ({
    id: command.name,
    label: command.name,
    title: <strong className="osb-slash-name">/{command.name}</strong>,
    description: command.description,
    right: command.shortcut ? <kbd className="osb-kbd">{command.shortcut}</kbd> : undefined,
    onSelect: () => onPickCommand(command),
  }))

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return

    if (atMenuOpen) {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setIndex((current) => (current + 1) % atItems.length)
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setIndex((current) => (current - 1 + atItems.length) % atItems.length)
        return
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        if (event.key === 'Enter' && event.shiftKey) return
        event.preventDefault()
        atItems[Math.min(index, atItems.length - 1)]?.onSelect()
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setAtQuery(null)
        return
      }
    }

    if (menuOpen) {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setIndex((current) => (current + 1) % items.length)
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setIndex((current) => (current - 1 + items.length) % items.length)
        return
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        if (event.key === 'Enter' && event.shiftKey) return
        event.preventDefault()
        items[Math.min(index, items.length - 1)]?.onSelect()
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setDismissed(true)
        return
      }
    }

    if (event.key === 'Enter') {
      const mod = event.ctrlKey || event.metaKey
      const send = getPrefs().sendKey === 'enter' ? !event.shiftKey && !mod : mod
      if (send || (getPrefs().sendKey === 'enter' && mod)) {
        event.preventDefault()
        if (!tooLong) onSubmit()
      }
    }
  }

  const hasContent = shellMode ? !!text.slice(1).trim() : !!text.trim()
  const stopMode = running && !hasContent && attachments.length === 0
  const canSend = !disabled && !sending && hasContent && !tooLong

  const takeFiles = (list: FileList | File[] | null | undefined) => {
    const files = Array.from(list ?? [])
    if (files.length && onAttach && !disabled) onAttach(files)
  }

  return (
    <div className="osb-composer-wrap">
      {menuOpen ? (
        <div className="osb-slash" ref={slashRef} role="presentation">
          <div className="osb-slash-head">Commands</div>
          <OptionList
            items={items}
            index={index}
            onHover={setIndex}
            onPick={(item) => item.onSelect()}
          />
        </div>
      ) : null}

      {atMenuOpen ? (
        <div className="osb-slash" role="presentation">
          <div className="osb-slash-head">Mention files, agents, skills</div>
          <OptionList
            items={atItems}
            index={index}
            onHover={setIndex}
            onPick={(item) => item.onSelect()}
          />
        </div>
      ) : null}

      {popups}

      <form
        className={
          'osb-composer' + (shellMode ? ' is-shell' : '') + (dragging ? ' is-dragging' : '')
        }
        onSubmit={(event) => {
          event.preventDefault()
          if (stopMode) {
            if (!stopping) onStop()
          } else if (!tooLong) onSubmit()
        }}
        onDragEnter={(event) => {
          if (!onAttach || disabled || !event.dataTransfer.types.includes('Files')) return
          event.preventDefault()
          dragDepth.current += 1
          setDragging(true)
        }}
        onDragOver={(event) => {
          if (!onAttach || disabled || !event.dataTransfer.types.includes('Files')) return
          event.preventDefault()
          event.dataTransfer.dropEffect = 'copy'
        }}
        onDragLeave={() => {
          if (!dragging) return
          dragDepth.current = Math.max(0, dragDepth.current - 1)
          if (dragDepth.current === 0) setDragging(false)
        }}
        onDrop={(event) => {
          if (!onAttach || disabled) return
          event.preventDefault()
          dragDepth.current = 0
          setDragging(false)
          takeFiles(event.dataTransfer.files)
        }}
      >
        {dragging ? (
          <div className="osb-drop-hint" aria-hidden>
            <LuPaperclip {...ICON} /> Drop files to attach
          </div>
        ) : null}

        {attachments.length ? (
          <ul className="osb-attach-list" aria-label="Attached files">
            {attachments.map((item) =>
              item.preview ? (
                <li key={item.id} className="osb-attach-thumb" title={`${item.name} · ${formatBytes(item.size)}`}>
                  <img src={item.preview} alt={item.name} />
                  <button
                    type="button"
                    className="osb-attach-remove"
                    aria-label={`Remove ${item.name}`}
                    onClick={() => onRemoveAttachment?.(item.id)}
                  >
                    <LuX size={12} className="osb-ico" />
                  </button>
                </li>
              ) : (
                <li key={item.id} className="osb-attach-chip" title={`${item.name} · ${formatBytes(item.size)}`}>
                  <LuFileText {...ICON_SMALL} />
                  <span className="osb-ellipsis">{item.name}</span>
                  <span className="osb-attach-size">{formatBytes(item.size)}</span>
                  <button
                    type="button"
                    className="osb-attach-x"
                    aria-label={`Remove ${item.name}`}
                    onClick={() => onRemoveAttachment?.(item.id)}
                  >
                    <LuX size={12} className="osb-ico" />
                  </button>
                </li>
              ),
            )}
          </ul>
        ) : null}
        {attachError ? (
          <p className="osb-attach-error" role="alert">
            {attachError}
          </p>
        ) : null}

        <div className="osb-composer-input">
          {shellMode ? (
            <span className="osb-shell-badge" title="Runs in the session folder on the computer">
              <LuTerminal {...ICON_SMALL} /> Shell
            </span>
          ) : null}
          <textarea
            ref={textareaRef}
            rows={1}
            placeholder={placeholder}
            aria-label={shellMode ? 'Shell command' : 'Message'}
            aria-autocomplete="list"
            aria-expanded={menuOpen}
            enterKeyHint="send"
            spellCheck={!shellMode}
            disabled={disabled}
            value={text}
            onChange={(event) => {
              setDismissed(false)
              onText(event.target.value)
            }}
            onKeyDown={onKeyDown}
            onPaste={(event) => {
              if (!onAttach) return
              const files = Array.from(event.clipboardData.files ?? [])
              if (files.length) {
                event.preventDefault()
                takeFiles(files)
              }
            }}
          />
        </div>
        {text.length > COUNTER_FROM ? (
          <div
            className={
              'osb-composer-count' +
              (tooLong ? ' is-over' : bytes > PROMPT_LIMIT * 0.85 ? ' is-near' : '')
            }
            role={tooLong ? 'alert' : undefined}
          >
            <span>
              {tooLong
                ? `Too long to send as a message: ${formatBytes(bytes)} of ${formatBytes(PROMPT_LIMIT)}.`
                : `${text.length.toLocaleString()} characters · ${formatBytes(bytes)} of ${formatBytes(PROMPT_LIMIT)}`}
            </span>
            {tooLong && onSendAsFile ? (
              <button
                type="button"
                className="osb-composer-asfile"
                disabled={disabled}
                onClick={() => onSendAsFile(textRef.current)}
              >
                <LuPaperclip size={12} /> Send as file attachment
              </button>
            ) : null}
          </div>
        ) : null}

        <div className="osb-composer-row">
          <button
            type="button"
            className="osb-composer-add"
            title="Commands, agent and model"
            aria-label="More actions"
            disabled={disabled}
            onClick={onPlus}
          >
            <LuPlus {...ICON} />
          </button>
          {onAttach ? (
            <>
              <button
                type="button"
                className="osb-composer-add"
                title="Attach images, text or PDF (or paste, or drop)"
                aria-label="Attach files"
                disabled={disabled || shellMode}
                onClick={() => fileRef.current?.click()}
              >
                <LuPaperclip {...ICON} />
              </button>
              <input
                ref={fileRef}
                type="file"
                multiple
                hidden
                accept="image/*,text/*,application/pdf,application/json,.md,.json,.ts,.tsx,.js,.py,.rs,.go,.yaml,.yml,.toml"
                onChange={(event) => {
                  takeFiles(event.target.files)
                  event.target.value = ''
                }}
              />
            </>
          ) : null}

          <div className="osb-chips">
            {agentLabel ? (
              <button
                type="button"
                className="osb-chip osb-chip-btn"
                title="Agent"
                disabled={disabled}
                onClick={onAgentChip}
              >
                <span className="osb-ellipsis">{agentLabel}</span>
                <LuChevronDown {...ICON_SMALL} />
              </button>
            ) : null}
            {modelLabel ? (
              <button
                type="button"
                className="osb-chip osb-chip-btn osb-chip-model"
                title={`Model: ${modelProvider ? `${modelProvider} / ` : ''}${modelLabel}${modelVariant ? ` (${modelVariant})` : ''}`}
                disabled={disabled}
                onClick={onModelChip}
              >
                {modelProvider ? <span className="osb-chip-provider osb-ellipsis">{modelProvider}</span> : null}
                <span className="osb-ellipsis">{modelLabel}</span>
                {modelVariant ? <span className="osb-model-variant">{modelVariant}</span> : null}
                {modelFree ? <span className="osb-chip-free">Free</span> : null}
                <LuChevronDown {...ICON_SMALL} />
              </button>
            ) : null}
            <span className="osb-chip osb-chip-client" title={clientName}>
              <StatusDot on={clientOnline} />
              <span className="osb-ellipsis">{clientName}</span>
            </span>
            <PluginSlot name="composer.toolbar" />
          </div>

          {running && !shellMode ? (
            <div className="osb-delivery" role="group" aria-label="While the agent is working">
              <button
                type="button"
                className={delivery === 'queue' ? 'is-on' : ''}
                aria-pressed={delivery === 'queue'}
                title="Send after the current reply finishes"
                onClick={() => onDelivery('queue')}
              >
                Queue
              </button>
              <button
                type="button"
                className={delivery === 'steer' ? 'is-on' : ''}
                aria-pressed={delivery === 'steer'}
                title="Redirect the agent right now"
                onClick={() => onDelivery('steer')}
              >
                Steer
              </button>
            </div>
          ) : null}

          <button
            type="submit"
            className={
              'osb-send' +
              (stopMode ? ' is-stop' : '') +
              ((stopMode && stopping) || (!stopMode && sending) ? ' is-busy' : '')
            }
            title={
              stopMode
                ? stopping
                  ? 'Stopping…'
                  : 'Stop'
                : sending
                  ? 'Sending…'
                  : shellMode
                    ? 'Run command (Enter)'
                    : 'Send (Enter)'
            }
            aria-label={
              stopMode
                ? stopping
                  ? 'Stopping'
                  : 'Stop'
                : sending
                  ? 'Sending'
                  : shellMode
                    ? 'Run command'
                    : 'Send'
            }
            aria-busy={(stopMode && stopping) || (!stopMode && sending)}
            disabled={stopMode ? disabled || stopping : !canSend}
          >
            {stopMode ? (
              stopping ? (
                <Spinner />
              ) : (
                <LuSquare {...ICON_SMALL} />
              )
            ) : sending ? (
              <Spinner />
            ) : (
              <LuArrowUp {...ICON} />
            )}
          </button>
        </div>
      </form>
    </div>
  )
  }),
)
