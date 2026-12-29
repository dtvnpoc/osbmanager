import { VoiceConnection } from './VoiceConnection'
import { GoalPill } from './Goal'
import { ContextUsage } from './ContextUsage'
import { useLiveSession } from './useLive'
import { ActivityStrip, type Job } from './Activity'
import { ShellJobsProvider, type ShellJobs } from './ShellBackground'
import { DraftBar, type DraftInfo } from './ProjectPicker'
import { getPrefs, usePrefs } from './prefs'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  LuArchive,
  LuArrowDownToLine,
  LuDownload,
  LuClipboardList,
  LuEllipsis,
  LuGitFork,
  LuGlobe,
  LuImages,
  LuFlag,
  LuMinimize2,
  LuPanelRight,
  LuPencil,
  LuSparkles,
  LuTrash2,
  LuTerminal,
  LuList,
  LuUndo2,
  LuX,
  LuListOrdered,
  LuCodeXml,
  LuArrowDown,
  LuCopy,
  LuSendHorizontal,
  LuFolderInput,
  LuArrowRightLeft,
  LuShieldCheck,
} from 'react-icons/lu'
import { useContextMenu, type MenuItem } from './ContextMenu'
import { addFiles, mentionOffsets, releasePreviews, type Pending } from './attachments'
import { buildCommands, parseSlash, type SlashCommand } from './commands'
import { Composer, type ComposerHandle } from './Composer'
import { SessionSidePanel } from './SidePanel'
import { FormCard } from './Forms'
import {
  formatCost,
  formatTokens,
  findModel,
  groupByProvider,
  displayModelName,
  isFreeModel,
  projectFor,
  projectLabel,
  shortId,
  atLeast,
  recentModelList,
  rememberModelFor,
  variantLabel,
} from './format'
import { usePlugins } from './plugins/PluginHost'
import { PluginSlot } from './plugins/PluginViews'
import { BtwPanel, type BtwEntry } from './BtwPanel'
import { MessageView, splitUserText, type AttachmentSource, type MessageAction } from './Transcript'
import type {
  Delivery,
  CatalogModel,
  InboxItem,
  ManagerViewProps,
  Message,
  Permission,
  PromptExtra,
} from './types'
import {
  Btn,
  ConfirmButton,
  Empty,
  ICON,
  ICON_SMALL,
  Picker,
  Popup,
  SkeletonRows,
  Spinner,
  StatusDot,
  type PickItem,
} from './ui'

const BrowserAttachment = lazy(() => import('./BrowserAttachment').then((m) => ({ default: m.BrowserAttachment })))
const SessionLog = lazy(() => import('./SessionLog').then((m) => ({ default: m.SessionLog })))
const TerminalPanel = lazy(() => import('./TerminalPanel').then((m) => ({ default: m.TerminalPanel })))
const RawContext = lazy(() => import('./RawContext').then((m) => ({ default: m.RawContext })))
const SessionAssets = lazy(() => import('./SessionAssets').then((m) => ({ default: m.SessionAssets })))
const SessionInstructions = lazy(() => import('./SessionInstructions').then((m) => ({ default: m.SessionInstructions })))

/** A request from the shell (palette, header) for the session page to act on. */
export type SessionIntent = {
  nonce: number
  kind: 'run' | 'prefill'
  name: string
  text: string
}

type PopupKind = null | 'plus' | 'agent' | 'model' | 'menu'

type CardState =
  | { id: number; kind: 'usage' }
  | { id: number; kind: 'context'; clientID: string; sessionID: string }
  | { id: number; kind: 'raw-context'; clientID: string; sessionID: string }
  | { id: number; kind: 'assets'; clientID: string; sessionID: string }
  | { id: number; kind: 'instructions'; clientID: string; sessionID: string }
  | { id: number; kind: 'mcp' }
  | { id: number; kind: 'note'; text: string }

/** A card before it gets an id. Written out per kind because Omit does not distribute over unions. */
type NewCard =
  | { kind: 'usage' }
  | { kind: 'context'; clientID: string; sessionID: string }
  | { kind: 'raw-context'; clientID: string; sessionID: string }
  | { kind: 'assets'; clientID: string; sessionID: string }
  | { kind: 'mcp' }
  | { kind: 'note'; text: string }

type ModelWithVariant = { providerID: string; id: string; variant?: string }

const PANEL_KEY = 'osb_side_panel'
const WIDE_QUERY = '(min-width: 1100px)'

/** True when there is room for the changes/files column next to the transcript. */
function useWide() {
  const [wide, setWide] = useState(() => window.matchMedia?.(WIDE_QUERY).matches ?? true)
  useEffect(() => {
    const query = window.matchMedia?.(WIDE_QUERY)
    if (!query) return
    const onChange = () => setWide(query.matches)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])
  return wide
}

const NARROW_QUERY = '(max-width: 768px)'

/** True on phones: header extras move into the Session menu. */
function useNarrow() {
  const [narrow, setNarrow] = useState(() => window.matchMedia?.(NARROW_QUERY).matches ?? false)
  useEffect(() => {
    const query = window.matchMedia?.(NARROW_QUERY)
    if (!query) return
    const onChange = () => setNarrow(query.matches)
    onChange()
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])
  return narrow
}

/* ---------- prompts on their way ---------- */

/** A prompt sent from this composer that the transcript does not show yet. */
type Outgoing = {
  key: number
  sessionID: string
  text: string
  delivery?: Delivery
  extra?: PromptExtra
  attachments: Pending[]
  state: 'sending' | 'sent' | 'failed'
  /** Still pending after 3 s. */
  slow: boolean
  sentAt?: number
  /** User messages already in the transcript when it was sent. */
  knownUsers: Set<string>
}

/** The dimmed bubble for an outgoing prompt: Sending…, Still sending…, or Not sent with Retry. */
function PendingBubble({
  item,
  onRetry,
  onDismiss,
  retryDisabled,
}: {
  item: Outgoing
  onRetry: () => void
  onDismiss: () => void
  retryDisabled?: boolean
}) {
  const failed = item.state === 'failed'
  const files = item.attachments.length
  return (
    <div
      className={'osb-msg-user-wrap osb-outgoing' + (failed ? ' is-failed' : '')}
      aria-live="polite"
    >
      <div className={'osb-msg osb-msg-user' + (item.delivery === 'steer' ? ' is-steer' : '')}>
        <div className="osb-msg-user-body">
          <div className="osb-msg-user-text">
            {splitUserText({ text: item.text }).text || item.text}
          </div>
          {files ? (
            <div className="osb-outgoing-files">
              {files} file{files === 1 ? '' : 's'} attached
            </div>
          ) : null}
        </div>
      </div>
      <div className="osb-outgoing-status">
        {failed ? (
          <>
            <span className="osb-outgoing-failed">Not sent</span>
            <Btn size="xs" variant="outline" disabled={retryDisabled} onClick={onRetry}>
              Retry
            </Btn>
            <Btn size="xs" variant="ghost" onClick={onDismiss}>
              Dismiss
            </Btn>
          </>
        ) : item.state === 'sent' ? (
          <>
            <Spinner />
            <span>Sent, waiting for it to show…</span>
          </>
        ) : (
          <>
            <Spinner />
            <span>
              {item.slow ? 'Still sending… slow connection' : 'Sending…'}
              {item.delivery === 'steer' ? ' (steer)' : item.delivery === 'queue' ? ' (queued)' : ''}
            </span>
          </>
        )}
      </div>
    </div>
  )
}

/* ---------- permission request ---------- */

function PermissionCard({
  permission,
  onPermission,
  fromSubagent,
}: {
  permission: Permission
  onPermission: ManagerViewProps['onPermission']
  fromSubagent?: boolean
}) {
  // Which answer is on its way: its button spins, the others wait.
  const [pending, setPending] = useState<'' | 'once' | 'always' | 'reject'>('')
  const answer = async (decision: 'once' | 'always' | 'reject') => {
    if (pending) return
    setPending(decision)
    try {
      await onPermission(permission.id, decision)
    } finally {
      setPending('')
    }
  }
  return (
    <div className={'osb-perm' + (pending ? ' is-pending' : '')} role="alert" aria-busy={!!pending}>
      <div className="osb-perm-head">
        <span className="osb-perm-label">
          {fromSubagent ? 'Subagent asks for permission' : 'Permission requested'}
        </span>
        <span className="osb-mono osb-perm-id">{shortId(permission.id)}</span>
      </div>
      <div className="osb-perm-action osb-wrap">{permission.action}</div>
      {permission.message ? <div className="osb-muted osb-wrap">{permission.message}</div> : null}
      {permission.resources.length ? (
        <ul className="osb-perm-res osb-mono">
          {permission.resources.map((resource, index) => (
            <li key={index} className="osb-wrap">
              {resource}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="osb-perm-actions">
        <Btn
          size="xs"
          variant="primary"
          loading={pending === 'once'}
          disabled={!!pending}
          onClick={() => void answer('once')}
        >
          Allow once
        </Btn>
        {pending === 'always' ? (
          <Btn size="xs" variant="primary" loading>
            Always
          </Btn>
        ) : (
          <ConfirmButton
            label="Always"
            confirmLabel="Yes, always allow"
            tone="primary"
            disabled={!!pending}
            onConfirm={() => void answer('always')}
          />
        )}
        <Btn
          size="xs"
          variant="outline"
          loading={pending === 'reject'}
          disabled={!!pending}
          onClick={() => void answer('reject')}
        >
          Reject
        </Btn>
        {pending ? <span className="osb-perm-sending">Sending…</span> : null}
      </div>
    </div>
  )
}

/* ---------- ephemeral cards (never part of the transcript) ---------- */

function CardFrame({
  title,
  onClose,
  children,
}: {
  title: string
  onClose: () => void
  children: React.ReactNode
}) {
  return (
    <div className="osb-card-eph">
      <div className="osb-card-eph-head">
        <span className="osb-ellipsis">{title}</span>
        <button type="button" className="osb-pop-close" aria-label="Dismiss" onClick={onClose}>
          <LuX {...ICON_SMALL} />
        </button>
      </div>
      {children}
    </div>
  )
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="osb-stat">
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  )
}

function UsageCard({
  info,
  onClose,
}: {
  info: ManagerViewProps['sessionInfo']
  onClose: () => void
}) {
  return (
    <CardFrame title="Usage" onClose={onClose}>
      {info?.tokens ? (
        <div className="osb-stats">
          <Stat label="Input" value={formatTokens(info.tokens.input)} />
          <Stat label="Output" value={formatTokens(info.tokens.output)} />
          <Stat label="Reasoning" value={formatTokens(info.tokens.reasoning)} />
          <Stat label="Cache read" value={formatTokens(info.tokens.cacheRead)} />
          <Stat label="Cache write" value={formatTokens(info.tokens.cacheWrite)} />
          <Stat label="Cost" value={formatCost(info.cost ?? 0)} />
        </div>
      ) : (
        <p className="osb-muted">Usage is not available for this session yet.</p>
      )}
    </CardFrame>
  )
}

function McpCard({
  servers,
  onClose,
}: {
  servers: NonNullable<ManagerViewProps['catalog']>['mcp'] | undefined
  onClose: () => void
}) {
  return (
    <CardFrame title="MCP servers" onClose={onClose}>
      {!servers || servers.length === 0 ? (
        <p className="osb-muted">No MCP servers are configured on this client.</p>
      ) : (
        <ul className="osb-mcp">
          {servers.map((server) => {
            const on = /connected|ready|running|ok/i.test(server.status)
            return (
              <li key={server.name}>
                <StatusDot on={on} />
                <span className="osb-mcp-name">{server.title || server.name}</span>
                <span className="osb-muted">{server.status}</span>
                {server.error ? (
                  <span className="osb-mcp-error osb-wrap">{server.error}</span>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
    </CardFrame>
  )
}

/* ---------- the page ---------- */

export function SessionPage(
  props: ManagerViewProps & {
    fallbackTitle: string
    intent: SessionIntent | null
    onIntentHandled: () => void
    onGlobalCommand: (name: string, arg: string) => void
    onDeleted: () => void
    onArchived: (clientID: string, sessionID: string) => void
    /** Opens the shared move dialogs (another project / another client) for this session. */
    onMoveDialog?: (kind: 'project' | 'client') => void
    canMoveToClient?: boolean
    /** Opens a session (by id) as the current tab. Used after a fork. */
    onOpenSession?: (id: string) => void
    /** Set while composing a new session that does not exist yet. */
    draft?: DraftInfo | null
  },
) {
  const {
    clients,
    sessions,
    messages,
    projects,
    permissions,
    forms,
    catalog,
    sessionInfo,
    selectedClient,
    selectedSession,
    busy,
    fallbackTitle,
    intent,
    onIntentHandled,
    onGlobalCommand,
    onDeleted,
    onPrompt,
    onAbort,
    onPermission,
    onCommand,
    onBtw,
    onCompact,
    onRename,
    onAgent,
    onModel,
    onMove,
    onExport,
    onDelete,
    onFormReply,
    onFormCancel,
  } = props

  const client = clients.find((c) => c.id === selectedClient)
  const session = sessions.find((s) => s.id === selectedSession)
  const info = sessionInfo && sessionInfo.id === selectedSession ? sessionInfo : null
  const offline = !!client && !client.online
  const draft = props.draft ?? null
  const hasSession = !!selectedSession
  const disabled = !client || (!hasSession && !draft) || offline
  /** A new chat before its session exists. */
  const drafting = !!draft && !hasSession

  const [inboxItems, setInboxItems] = useState<InboxItem[]>([])
  const queued = inboxItems.filter((item) => item.type === 'user' && item.delivery === 'queue')
  const steered = inboxItems.filter((item) => item.type === 'user' && item.delivery === 'steer')
  const inboxAction = async (fn: () => Promise<boolean>) => {
    if (!props.onInboxUpdate || !props.onInboxCancel) return
    await fn()
    const next = await props.onInboxList?.()
    if (next) setInboxItems(next)
  }
  const contextMenu = useContextMenu()
  /** Right-click / hold menu for a steering or queued message. */
  const inboxMenu = (item: InboxItem): MenuItem[] => {
    const steering = item.delivery === 'steer'
    const canChange = !!props.onInboxUpdate && !!props.onInboxCancel
    return [
      steering
        ? {
            id: 'queue',
            label: 'Move to queue',
            icon: <LuListOrdered {...ICON_SMALL} />,
            disabled: !canChange,
            onSelect: () => void inboxAction(() => props.onInboxUpdate!(item.id, 'queue')),
          }
        : {
            id: 'steer',
            label: 'Steer now',
            icon: <LuSendHorizontal {...ICON_SMALL} />,
            disabled: !canChange,
            onSelect: () => void inboxAction(() => props.onInboxUpdate!(item.id, 'steer')),
          },
      {
        id: 'edit',
        label: 'Edit',
        icon: <LuPencil {...ICON_SMALL} />,
        disabled: !canChange,
        // Back into the composer: removed from the inbox, sent again when edited.
        onSelect: () =>
          void inboxAction(async () => {
            const ok = await props.onInboxCancel!(item.id)
            if (ok) {
              setText((current) => (current.trim() ? `${current}\n${item.text ?? ''}` : (item.text ?? '')))
              areaRef.current?.focus()
            }
            return ok
          }),
      },
      {
        id: 'copy',
        label: 'Copy text',
        icon: <LuCopy {...ICON_SMALL} />,
        disabled: !item.text,
        onSelect: () => void navigator.clipboard?.writeText(item.text ?? '').catch(() => {}),
      },
      { id: 'sep', separator: true },
      {
        id: 'delete',
        label: 'Delete',
        icon: <LuTrash2 {...ICON_SMALL} />,
        danger: true,
        disabled: !canChange,
        onSelect: () => void inboxAction(() => props.onInboxCancel!(item.id)),
      },
    ]
  }
  const [mcpServers, setMcpServers] = useState<any[]>([])
  const [mcpOpen, setMcpOpen] = useState(false)
  const [mcpBusy, setMcpBusy] = useState<string | null>(null)
  const closeMcp = useCallback(() => setMcpOpen(false), [])
  const toggleMcp = async (name: string, connected: boolean) => {
    setMcpBusy(name)
    try {
      if (connected) await props.onMcpDisconnect?.(name)
      else await props.onMcpConnect?.(name)
      const next = await props.onMcpList?.()
      if (next) setMcpServers(next)
    } finally {
      setMcpBusy(null)
    }
  }
  const clientVersion = client?.plugin_version
  const supportsNew = atLeast(clientVersion, '0.2.8')
  const supportsActivity = atLeast(clientVersion, '0.2.100')

  const liveCapable = !!props.liveCapable
  const liveTick = props.liveTick ?? 0
  const status = props.sessionStatus?.[selectedSession]
  const inboxRef = useRef(props.onInboxList)
  inboxRef.current = props.onInboxList
  const mcpRef = useRef(props.onMcpList)
  mcpRef.current = props.onMcpList

  // Inbox and MCP state: once per session, again on live inbox/MCP events or when the
  // status feed's inbox count moves. A 30 s poll is only a fallback without live updates.
  const inboxCount = status?.pending.inbox
  useEffect(() => {
    if (!supportsNew || !hasSession || offline) {
      setInboxItems([])
      return
    }
    let active = true
    const loadData = async () => {
      const [list, mcp] = await Promise.all([
        inboxRef.current?.() ?? Promise.resolve(null),
        mcpRef.current?.() ?? Promise.resolve(null),
      ])
      if (!active) return
      if (list) setInboxItems(list)
      if (mcp) setMcpServers(mcp)
    }
    void loadData()
    const timer = liveCapable ? undefined : window.setInterval(loadData, 30_000)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [supportsNew, hasSession, offline, selectedSession, liveCapable, liveTick, inboxCount])

  // Opening the MCP popup (header button or phone menu) always shows fresh servers:
  // OpenCode can load MCP servers from plugins well after the client connected.
  useEffect(() => {
    if (!mcpOpen) return
    let active = true
    void mcpRef.current?.().then((next) => {
      if (active && next) setMcpServers(next)
    }).catch(() => undefined)
    return () => {
      active = false
    }
  }, [mcpOpen])

  // The draft lives in the Composer (typing must not re-render the transcript). The page reads
  // it on submit and sets it through the handle; it only re-renders when empty <-> not empty.
  const composerRef = useRef<ComposerHandle>(null)
  const [composerEmpty, setComposerEmpty] = useState(true)
  const getText = () => composerRef.current?.get() ?? ''
  const setText = useCallback((next: string | ((current: string) => string)) => {
    const handle = composerRef.current
    if (!handle) return
    if (typeof next === 'function') handle.update((current) => next(current))
    else handle.set(next)
  }, [])
  const prefs = usePrefs()
  const [delivery, setDelivery] = useState<Delivery>(() => getPrefs().delivery)
  // A new default from Settings applies right away; a per-message choice still overrides.
  useEffect(() => setDelivery(prefs.delivery), [prefs.delivery, selectedSession])
  const [sending, setSending] = useState(false)
  /** Prompts sent from here that the transcript does not show yet (see PendingBubble). */
  const [outbox, setOutbox] = useState<Outgoing[]>([])
  const [stopping, setStopping] = useState(false)
  /** The form whose answer (or dismissal) is on its way. */
  const [formPending, setFormPending] = useState('')
  const [working, setWorking] = useState('')
  const [popup, setPopup] = useState<PopupKind>(null)
  // Older plugins send no catalog frames: opening the model picker refetches a stale catalog.
  const refreshCatalogRef = useRef(props.onRefreshCatalog)
  refreshCatalogRef.current = props.onRefreshCatalog
  useEffect(() => {
    if (popup === 'model') refreshCatalogRef.current?.(10_000)
  }, [popup])
  const [variantFor, setVariantFor] = useState<CatalogModel | null>(null)
  /** The transcript is scrolled well above its end (shows the jump-to-end button). */
  const [awayFromEnd, setAwayFromEnd] = useState(false)
  const [cards, setCards] = useState<CardState[]>([])
  const [assetRevision, setAssetRevision] = useState(0)
  const assetsOpen = !offline && cards.some((card) => card.kind === 'assets' &&
    card.clientID === selectedClient && card.sessionID === selectedSession)
  useLiveSession(selectedClient, selectedSession, assetsOpen && liveCapable, {
    onEvents: (events) => {
      if (events.some(({ type }) => type.startsWith('session.asset.') || type.startsWith('session.revert.'))) {
        setAssetRevision((n) => n + 1)
      }
    },
    onGap: () => setAssetRevision((n) => n + 1),
  })
  const [confirmDelete, setConfirmDelete] = useState(false)

  const areaRef = useRef<HTMLTextAreaElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const stickRef = useRef(true)
  const cardId = useRef(0)
  const outboxKey = useRef(0)

  const plugins = usePlugins()
  const commands = useMemo(
    () => buildCommands(catalog?.commands, plugins.commands),
    [catalog, plugins.commands],
  )

  const lastMessage = messages[messages.length - 1]
  const hasPending = messages.some((message) => message.pending)
  const running =
    hasSession &&
    (status
      ? status.state === 'busy' || hasPending
      : typeof info?.busy === 'boolean'
        ? info.busy || hasPending
        : hasPending || lastMessage?.role === 'user')

  // This page is mounted only for the active chat. A background event watch
  // is not a view, and only the observed idle transition can be marked read.
  const viewedAttempt = useRef<{ client: string; session: string; idle: number } | null>(null)
  const { clientRpc } = props
  const idleAt = info?.idleAt
  const viewedAt = info?.viewedAt
  useEffect(() => {
    if (!clientRpc || !client?.online || !selectedSession || running ||
        !atLeast(clientVersion, '0.2.104') ||
        typeof idleAt !== 'number' || !Number.isSafeInteger(idleAt) || idleAt <= 0 ||
        (viewedAt ?? 0) >= idleAt) return
    const markViewed = () => {
      if (document.visibilityState !== 'visible') return
      const previous = viewedAttempt.current
      if (previous?.client === selectedClient && previous.session === selectedSession && previous.idle === idleAt) return
      const attempt = { client: selectedClient, session: selectedSession, idle: idleAt }
      viewedAttempt.current = attempt
      void clientRpc<{ status: number }>('api.request', {
        method: 'POST', path: `/api/session/${encodeURIComponent(selectedSession)}/view`, body: { idle: idleAt },
      }).then(({ status }) => {
        if (status !== 204 && viewedAttempt.current === attempt) viewedAttempt.current = null
      }).catch(() => {
        if (viewedAttempt.current === attempt) viewedAttempt.current = null
      })
    }
    markViewed()
    document.addEventListener('visibilitychange', markViewed)
    return () => document.removeEventListener('visibilitychange', markViewed)
  }, [clientRpc, client?.online, clientVersion, selectedClient, selectedSession, running, idleAt, viewedAt])

  /* ----- attachments ----- */

  const [attachments, setAttachments] = useState<Pending[]>([])
  const [attachError, setAttachError] = useState('')
  const attachRef = useRef<Pending[]>([])
  attachRef.current = attachments
  const attach = async (files: File[]) => {
    const before = attachRef.current
    const { next, error } = await addFiles(before, files)
    setAttachments(next)
    setAttachError(error)
    // Insert `@name` tokens at the caret, like OpenCode does for pasted files.
    const added = next.filter((item) => !before.includes(item))
    if (added.length) {
      const el = areaRef.current
      const tokens = added.map((item) => '@' + item.name).join(' ')
      setText((current) => {
        const at = el && document.activeElement === el ? el.selectionStart ?? current.length : current.length
        const pre = current.slice(0, at)
        const post = current.slice(at)
        const lead = pre && !/\s$/.test(pre) ? ' ' : ''
        const trail = post && !/^\s/.test(post) ? ' ' : post ? '' : ' '
        const value = pre + lead + tokens + trail + post
        const caret = (pre + lead + tokens + trail).length
        window.setTimeout(() => {
          el?.focus()
          el?.setSelectionRange(caret, caret)
        }, 0)
        return value
      })
    }
  }
  /** Too long for a prompt: the text becomes a file attachment and the box keeps a short note. */
  const sendAsFile = async (value: string) => {
    const trimmed = value.trim()
    const json = /^[[{]/.test(trimmed) && (() => {
      try {
        JSON.parse(trimmed)
        return true
      } catch {
        return false
      }
    })()
    const markdown = !json && /^(#{1,6} |\s*[-*] |\s*\d+\. |```)/m.test(trimmed)
    const ext = json ? 'json' : markdown ? 'md' : 'txt'
    const mime = json ? 'application/json' : markdown ? 'text/markdown' : 'text/plain'
    const file = new File([value], `pasted-text.${ext}`, { type: mime })
    const before = attachRef.current
    const { next, error } = await addFiles(before, [file])
    setAttachments(next)
    setAttachError(error)
    const added = next.find((item) => !before.includes(item))
    if (!added) return
    setText(`See the attached file @${added.name} `)
    window.setTimeout(() => areaRef.current?.focus(), 0)
  }
  const removeAttachment = (id: string) => {
    const item = attachRef.current.find((entry) => entry.id === id)
    if (item) {
      releasePreviews([item])
      setText((current) => {
        const [token] = mentionOffsets(current, [item])
        if (!token) return current
        const end = current[token.end] === ' ' ? token.end + 1 : token.end
        return current.slice(0, token.start) + current.slice(end)
      })
    }
    setAttachments((current) => current.filter((entry) => entry.id !== id))
    setAttachError('')
  }
  const clearAttachments = () => {
    releasePreviews(attachRef.current)
    setAttachments([])
    setAttachError('')
  }
  useEffect(() => () => releasePreviews(attachRef.current), [])

  /* ----- revert, fork, side panel ----- */

  const [staged, setStaged] = useState<string | null>(null)
  const [revertBusy, setRevertBusy] = useState(false)
  const wide = useWide()
  const narrow = useNarrow()
  const [panelOpen, setPanelOpen] = useState(() => {
    const mode = getPrefs().sidePanel
    return mode === 'remember' ? localStorage.getItem(PANEL_KEY) === '1' : mode === 'open'
  })
  const togglePanel = (open: boolean) => {
    setPanelOpen(open)
    // Only the desktop column is remembered; the mobile drawer always starts closed.
    if (wide) localStorage.setItem(PANEL_KEY, open ? '1' : '0')
  }
  const [browserOpen, setBrowserOpen] = useState(false)
  // A workspace file the agent showed through the browser preview, waiting for the Files panel.
  const [shownPath, setShownPath] = useState<string | null>(null)
  const clearShownPath = useCallback(() => setShownPath(null), [])
  const browserAvailable = hasSession && !offline && atLeast(clientVersion, '0.2.106') && !!props.terminalToken
  const [logOpen, setLogOpen] = useState(false)
  const logAvailable = hasSession && atLeast(clientVersion, '0.2.102') && !!props.terminalToken
  const [terminalOpen, setTerminalOpen] = useState(false)
  const terminalDirectory = info?.directory ?? session?.directory ?? draft?.directory ?? client?.location
  const terminalAvailable = atLeast(clientVersion, '0.2.101') && !!terminalDirectory && !!props.terminalToken && !!props.clientRpc
  const panelAvailable = hasSession && supportsNew && !!props.clientRpc
  const panelShown = panelOpen && panelAvailable

  const title = session?.title || info?.title || fallbackTitle || 'Session'
  const sessionLike = session ?? info ?? undefined
  // A new chat has no session yet; its project is the one picked in the draft bar.
  const project = projectFor(sessionLike ?? (draft?.directory ? { directory: draft.directory } : undefined), projects)
  const projectName = sessionLike
    ? projectLabel(sessionLike, projects)
    : project?.name || draft?.directory?.split(/[\\/]/).filter(Boolean).at(-1) || ''

  const agents = catalog?.agents ?? []
  const agentId = info?.agent ?? agents[0]?.id ?? ''
  const agentName = agents.find((agent) => agent.id === agentId)?.name ?? agentId

  const rawModel: ModelWithVariant | null = info?.model ?? catalog?.defaultModel ?? null
  // OpenCode reports the default variant as "default": treat it as no variant.
  const modelRef: ModelWithVariant | null =
    rawModel && rawModel.variant === 'default' ? { providerID: rawModel.providerID, id: rawModel.id } : rawModel
  const modelEntry = findModel(catalog, modelRef)
  const modelLabel = modelEntry ? displayModelName(modelEntry.name) : (modelRef?.id ?? '')
  const modelFree = modelRef ? isFreeModel({ id: modelRef.id, name: modelEntry?.name }) : false

  /* ----- reset per-session state ----- */

  useEffect(() => {
    stickRef.current = true
    setCards([])
    setPopup(null)
    setConfirmDelete(false)
    setStaged(null)
    setInboxItems([])
    if (!wide) setPanelOpen(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedSession])

  /* ----- outgoing prompts: drop the bubble once the real message shows ----- */

  const sameText = (a: string, b: string) => {
    const norm = (v: string) => splitUserText({ text: v }).text.replace(/\s+/g, ' ').trim()
    return norm(a) === norm(b)
  }
  useEffect(() => {
    if (!outbox.length) return
    const fresh = messages.filter((m) => m.role === 'user' && !m.delivery)
    const inbox = inboxItems.filter((i) => i.type === 'user')
    setOutbox((current) => {
      const next = current.filter((item) => {
        if (item.state !== 'sent') return true
        if (item.sessionID !== selectedSession) return false
        const shown =
          fresh.some((m) => !item.knownUsers.has(m.id) && sameText(m.text, item.text)) ||
          inbox.some((i) => sameText(i.text ?? '', item.text))
        return !shown
      })
      return next.length === current.length ? current : next
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, inboxItems, selectedSession])
  // Fallback: a sent prompt that never matched (changed by a plugin, …) goes after a while.
  const sentCount = outbox.filter((o) => o.state === 'sent').length
  useEffect(() => {
    if (!sentCount) return
    const timer = window.setInterval(() => {
      const now = Date.now()
      setOutbox((current) => {
        const next = current.filter((o) => o.state !== 'sent' || now - (o.sentAt ?? now) < 15_000)
        return next.length === current.length ? current : next
      })
    }, 2000)
    return () => window.clearInterval(timer)
  }, [sentCount])

  const mine = outbox.filter((o) => o.sessionID === selectedSession)
  const queueOutbox = mine.filter((o) => o.delivery === 'queue')
  const threadOutbox = mine.filter((o) => o.delivery !== 'queue')

  /* ----- follow new messages unless the reader scrolled up ----- */

  useEffect(() => {
    const el = listRef.current
    if (el && stickRef.current) el.scrollTop = el.scrollHeight
  }, [messages, permissions, forms, cards, steered.length, outbox.length])

  /* ----- cards and commands ----- */

  const addCard = (card: NewCard) => {
    const id = ++cardId.current
    setCards((current) => [...current, { ...card, id } as CardState])
    return id
  }

  const closeCard = (id: number) => setCards((current) => current.filter((card) => card.id !== id))

  const note = (message: string) => addCard({ kind: 'note', text: message })

  /* /btw: side questions live in their own panel, per session, never in the transcript. */
  const [btw, setBtw] = useState<{ key: string; entries: BtwEntry[] }>({ key: '', entries: [] })
  const [btwOpen, setBtwOpen] = useState(false)
  const btwKey = `${selectedClient}:${selectedSession}`
  const btwEntries = btw.key === btwKey ? btw.entries : []
  const btwId = useRef(0)
  const startBtw = (question: string) => {
    const id = ++btwId.current
    const key = btwKey
    const patch = (change: Partial<BtwEntry>) =>
      setBtw((current) =>
        current.key === key
          ? { key, entries: current.entries.map((e) => (e.id === id ? { ...e, ...change } : e)) }
          : current,
      )
    setBtw((current) => ({
      key,
      entries: [...(current.key === key ? current.entries : []), { id, question, status: 'loading' }],
    }))
    setBtwOpen(true)
    onBtw(question)
      .then((result) => patch({ status: 'done', answer: result.text, cost: result.cost }))
      .catch((caught: unknown) =>
        patch({ status: 'error', error: caught instanceof Error ? caught.message : 'Request failed' }),
      )
  }

  /** Runs a slow action. The composer text is only cleared when it succeeded. */
  const work = async (label: string, action: () => Promise<boolean>, clearText: boolean) => {
    setWorking(label)
    setSending(true)
    const ok = await action()
    setSending(false)
    setWorking('')
    if (ok && clearText) setText('')
    return ok
  }

  const runCommand = async (command: SlashCommand, arg: string, clearText: boolean) => {
    const clear = () => {
      if (clearText) setText('')
    }

    if (command.plugin) {
      clear()
      plugins.runCommand(command.plugin.pluginId, command.plugin.commandId, arg || undefined)
      return
    }

    switch (command.name) {
      case 'new':
      case 'open':
      case 'connect':
      case 'reload':
      case 'feedback':
        clear()
        onGlobalCommand(command.name, arg)
        return
      case 'usage':
        clear()
        setCards((current) => current.filter((card) => card.kind !== 'usage'))
        addCard({ kind: 'usage' })
        return
      case 'mcp':
        clear()
        setCards((current) => current.filter((card) => card.kind !== 'mcp'))
        addCard({ kind: 'mcp' })
        return
      case 'model':
        clear()
        setVariantFor(null)
        setPopup('model')
        return
      case 'agent':
        clear()
        setPopup('agent')
        return
      case 'btw':
        if (!arg) {
          // No question: open the side panel to ask there.
          clear()
          setBtwOpen(true)
          return
        }
        clear()
        startBtw(arg)
        return
      case 'cd':
        if (!arg) {
          note('Usage: /cd <directory>')
          return
        }
        await work('Moving session…', () => onMove(arg), clearText)
        return
      case 'compact':
        await work('Compacting the session…', onCompact, clearText)
        return
      case 'export':
        await work('Exporting…', onExport, clearText)
        return
      case 'rename':
        await work(
          arg ? 'Renaming…' : 'Generating a title…',
          () => onRename(arg || undefined),
          clearText,
        )
        return
      default:
        await work(`Running /${command.name}…`, () => onCommand(command.name, arg), clearText)
    }
  }

  const submit = async () => {
    const value = getText().trim()
    if (!value || disabled || sending) return

    // `!command` runs in the session's shell, like OpenCode's shell mode.
    if (value.startsWith('!') && supportsNew && props.onShell && hasSession) {
      const command = value.slice(1).trim()
      if (!command) return
      stickRef.current = true
      await work('Running command…', () => props.onShell!(command), true)
      return
    }

    const parsed = parseSlash(value)
    const known = parsed ? commands.find((command) => command.name === parsed.name) : undefined
    if (parsed && known && attachments.length === 0 && (hasSession || known.scope === 'global')) {
      await runCommand(known, parsed.arg, true)
      return
    }

    setSending(true)
    // Extract attached @tokens if supported (version >= 0.2.8)
    let extra: PromptExtra | undefined = undefined
    if (supportsNew) {
      const files: { path: string; start: number; end: number }[] = []
      const agentsList: { name: string; start: number; end: number }[] = []
      const skillsList: { id: string; start: number; end: number }[] = []

      const inline = mentionOffsets(value, attachments)
      const inlineStarts = new Set(inline.map((m) => m.start))
      // Match @tokens like @path/to/file, @agentName, @skillId
      // Let's find all @tokens in value
      // A mention starts a word: "pkg@latest", "\"@scope/name\"" or an e-mail in a
      // pasted config are text, not mentions. Trailing punctuation is not part of it.
      const regex = /(^|\s)@([^\s@"'`,;:()[\]{}<>]+)/g
      let match
      while ((match = regex.exec(value)) !== null) {
        const tokenStr = match[2].replace(/[.!?]+$/, '')
        if (!tokenStr) continue
        const start = match.index + match[1].length
        const end = start + 1 + tokenStr.length
        if (inlineStarts.has(start)) continue
        // The manager takes at most 20 of each kind; the rest stay plain text.
        if (files.length + agentsList.length + skillsList.length >= 20) break
        // Check if tokenStr matches a known agent or skill
        const matchedAgent = agents.find((a) => a.name.toLowerCase() === tokenStr.toLowerCase() || a.id.toLowerCase() === tokenStr.toLowerCase())
        const subagentsList: { id: string; name: string; description?: string }[] = (catalog?.subagents || []).map(s => ({ id: s.name, name: s.name, description: s.description }))
        const matchedSkill = ((catalog?.skills || []) as { id: string; name: string; description?: string }[]).concat(subagentsList).find((s) => s.name?.toLowerCase() === tokenStr.toLowerCase() || s.id.toLowerCase() === tokenStr.toLowerCase())

        if (matchedAgent) {
          agentsList.push({ name: matchedAgent.id || matchedAgent.name, start, end })
        } else if (matchedSkill) {
          skillsList.push({ id: matchedSkill.id || (matchedSkill as any).name, start, end })
        } else {
          // Assume file path
          files.push({ path: tokenStr, start, end })
        }
      }

      if (files.length || agentsList.length || skillsList.length || inline.length) {
        extra = {
          ...(files.length ? { files } : {}),
          ...(agentsList.length ? { agents: agentsList } : {}),
          ...(skillsList.length ? { skills: skillsList } : {}),
          ...(inline.length
            ? {
                attachments: inline.map(({ item, start, end }) => ({
                  name: item.name, mime: item.mime, data: item.data, start, end,
                })),
              }
            : {}),
        }
      }
    }

    if (draft && !hasSession) {
      const result = await props.onCreateAndPrompt(draft.directory || undefined, value, extra)
      setSending(false)
      if (result.sent) {
        stickRef.current = true
        setText('')
        clearAttachments()
      }
      return
    }

    // Shown at once: the box empties and a dimmed bubble says it is on its way.
    const item: Outgoing = {
      key: ++outboxKey.current,
      sessionID: selectedSession,
      text: value,
      delivery: running ? delivery : undefined,
      extra,
      attachments: attachRef.current,
      state: 'sending',
      slow: false,
      knownUsers: new Set(messages.filter((m) => m.role === 'user').map((m) => m.id)),
    }
    stickRef.current = true
    setText('')
    setAttachments([])
    setAttachError('')
    setOutbox((current) => [...current, item])
    await deliver(item)
  }

  /** Sends one outbox prompt; on failure the text and files go back into the composer. */
  const deliver = async (item: Outgoing) => {
    const patch = (next: Partial<Outgoing>) =>
      setOutbox((current) => current.map((o) => (o.key === item.key ? { ...o, ...next } : o)))
    patch({ state: 'sending', slow: false, sentAt: undefined })
    setSending(true)
    const slow = window.setTimeout(() => patch({ slow: true }), 3000)
    const ok = await onPrompt(item.text, item.delivery, item.extra)
    window.clearTimeout(slow)
    setSending(false)
    if (ok) {
      patch({ state: 'sent', sentAt: Date.now() })
      if (supportsNew && props.onInboxList) {
        props.onInboxList().then(setInboxItems).catch(() => {})
      }
      return
    }
    patch({ state: 'failed', slow: false })
    // Back into the composer unless something new was typed meanwhile.
    setText((current) => (current.trim() ? current : item.text))
    if (!attachRef.current.length && item.attachments.length) setAttachments(item.attachments)
  }

  const retry = (item: Outgoing) => {
    if (sending) return
    // The failed text was put back in the box; sending it again takes it out.
    if (getText().trim() === item.text) {
      setText('')
      if (attachRef.current.length === item.attachments.length) setAttachments([])
    }
    stickRef.current = true
    void deliver(item)
  }

  const stop = async () => {
    if (stopping) return
    setStopping(true)
    try {
      await onAbort(steered.length > 0)
    } finally {
      setStopping(false)
    }
  }

  const sendForm = async (formID: string, action: () => Promise<boolean>) => {
    if (formPending) return
    setFormPending(formID)
    try {
      await action()
    } finally {
      setFormPending('')
    }
  }

  const dismiss = (item: Outgoing) =>
    setOutbox((current) => current.filter((o) => o.key !== item.key))

  const pickCommand = (command: SlashCommand) => {
    const immediate = command.arg === 'none' || (command.arg === 'optional' && !command.hint)
    if (immediate) {
      void runCommand(command, '', true)
      return
    }
    setText(`/${command.name} `)
    window.setTimeout(() => areaRef.current?.focus(), 0)
  }

  /* ----- requests from the shell ----- */

  useEffect(() => {
    if (!intent) return
    if (intent.kind === 'prefill') {
      setText(intent.text)
      window.setTimeout(() => areaRef.current?.focus(), 0)
    } else {
      const command = commands.find((item) => item.name === intent.name)
      if (command) void runCommand(command, '', false)
    }
    onIntentHandled()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intent?.nonce])

  /* ----- Ctrl+. cycles agents ----- */

  const cycleAgent = () => {
    if (disabled || agents.length < 2) return
    const index = agents.findIndex((agent) => agent.id === agentId)
    const next = agents[(index + 1) % agents.length]
    void onAgent(next.id)
  }
  const cycleRef = useRef(cycleAgent)
  cycleRef.current = cycleAgent

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || (event.target instanceof Element && event.target.closest('.osb-terminal-panel'))) return
      if (event.ctrlKey && event.key === '.') {
        event.preventDefault()
        cycleRef.current()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  /* ----- pickers ----- */

  const closePopup = () => {
    setPopup(null)
    setVariantFor(null)
    setConfirmDelete(false)
  }

  const plusItems: PickItem[] = [
    {
      id: 'commands',
      label: 'Commands',
      title: 'Commands',
      description: 'Type / to see all commands',
      onSelect: () => {
        closePopup()
        setText('/')
        window.setTimeout(() => areaRef.current?.focus(), 0)
      },
    },
    {
      id: 'agent',
      label: 'Agent',
      title: 'Agent',
      description: agentName,
      onSelect: () => setPopup('agent'),
    },
    {
      id: 'model',
      label: 'Model',
      title: 'Model',
      description: modelLabel,
      onSelect: () => {
        setVariantFor(null)
        setPopup('model')
      },
    },
  ]

  const agentItems: PickItem[] = agents.map((agent) => ({
    id: agent.id,
    label: agent.name,
    description: agent.description,
    active: agent.id === agentId,
    onSelect: () => {
      closePopup()
      void onAgent(agent.id)
    },
  }))

  const rememberModel = (ref: ModelWithVariant) => rememberModelFor(selectedClient, ref)
  // Picking a model keeps the chosen variant when the new model has it, like Desktop.
  const chooseModel = (model: CatalogModel, variant?: string) => {
    const keep = variant ?? (modelRef?.variant && model.variants.includes(modelRef.variant) ? modelRef.variant : undefined)
    closePopup()
    rememberModel({ providerID: model.providerID, id: model.id, variant: keep })
    void onModel(model.providerID, model.id, keep)
  }
  const modelRow = (model: CatalogModel, group: string, variant?: string): PickItem => ({
    id: `${group}:${model.providerID}/${model.id}`,
    label: `${model.name} ${model.providerID} ${model.id}`,
    title: (
      <span className="osb-model-opt">
        <span className="osb-ellipsis">{displayModelName(model.name)}</span>
        {variant ? <span className="osb-model-variant">{variantLabel(variant)}</span> : null}
      </span>
    ),
    description: model.providerID,
    group,
    active: modelRef?.providerID === model.providerID && modelRef.id === model.id,
    right: isFreeModel(model) ? <span className="osb-chip-free">Free</span> : undefined,
    onSelect: () => chooseModel(model, variant),
  })
  const recentModels = recentModelList(selectedClient)
    .map((ref) => ({ ref, model: findModel(catalog, ref) }))
    .filter((entry): entry is { ref: ModelWithVariant; model: CatalogModel } => !!entry.model)
    .slice(0, 5)
  // Recent first, then one section per provider in the order providers first appear,
  // so a provider's models are never split across several headers.
  const modelItems: PickItem[] = [
    ...recentModels.map(({ ref, model }) =>
      modelRow(model, 'Recent', ref.variant && model.variants.includes(ref.variant) ? ref.variant : undefined),
    ),
    ...groupByProvider(catalog?.models ?? []).map((model) => modelRow(model, model.providerID)),
  ]
  // The variant bar under the model list: the current model's variants, one click each.
  const variantBar =
    modelEntry && modelEntry.variants.length > 0 ? (
      <div className="osb-variant-bar" role="radiogroup" aria-label={`${displayModelName(modelEntry.name)} variant`}>
        {['', ...modelEntry.variants].map((variant) => {
          const on = (modelRef?.variant ?? '') === variant
          return (
            <button
              key={variant || 'default'}
              type="button"
              role="radio"
              aria-checked={on}
              className={'osb-variant' + (on ? ' is-on' : '')}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => chooseModel(modelEntry, variant || undefined)}
            >
              {variant ? variantLabel(variant) : 'Default'}
            </button>
          )
        })}
      </div>
    ) : null

  const variantItems: PickItem[] = variantFor
    ? [
        {
          id: 'default',
          label: 'default',
          title: 'Default',
          active: !modelRef?.variant,
          onSelect: () => {
            closePopup()
            void onModel(variantFor.providerID, variantFor.id)
          },
        },
        ...variantFor.variants.map((variant) => ({
          id: variant,
          label: variant,
          active: modelRef?.variant === variant,
          onSelect: () => {
            closePopup()
            void onModel(variantFor.providerID, variantFor.id, variant)
          },
        })),
      ]
    : []

  const tokenTotal = info?.tokens ? info.tokens.input + info.tokens.output : null
  const mcpAvailable = supportsNew && !!props.onMcpList
  const mcpOn = mcpServers.some((s) => /connected|ready|running|ok/i.test(s.status))
  const toggleTerminal = () => {
    setLogOpen(false)
    setBrowserOpen(false)
    setTerminalOpen((open) => !open)
  }

  // On phones the header only keeps the spinner and "…"; the rest lives here.
  const phoneItems: PickItem[] = narrow
    ? [
        ...(tokenTotal !== null
          ? [{
              id: 'usage',
              label: 'Usage',
              title: (
                <span className="osb-menu-usage">
                  <span className="osb-ring" aria-hidden />
                  {formatTokens(tokenTotal)} tokens · {formatCost(info?.cost ?? 0)}
                </span>
              ),
              disabled: true,
              onSelect: () => {},
            }]
          : []),
        ...(mcpAvailable && hasSession
          ? [{
              id: 'mcp',
              label: 'MCP servers',
              icon: <StatusDot on={mcpOn} />,
              onSelect: () => {
                closePopup()
                setMcpOpen(true)
              },
            }]
          : []),
        ...(terminalAvailable
          ? [{
              id: 'terminal',
              label: terminalOpen ? 'Hide terminal' : 'Terminal',
              icon: <LuTerminal {...ICON_SMALL} />,
              active: terminalOpen,
              onSelect: () => {
                closePopup()
                toggleTerminal()
              },
            }]
          : []),
        ...(panelAvailable
          ? [{
              id: 'changes',
              label: panelShown ? 'Hide changes and files' : 'Changes and files',
              icon: <LuPanelRight {...ICON_SMALL} />,
              active: panelShown,
              onSelect: () => {
                closePopup()
                togglePanel(!panelShown)
              },
            }]
          : []),
      ]
    : []

  const menuItems: PickItem[] = [
    ...phoneItems,
    ...(hasSession && client?.online && atLeast(clientVersion, '0.2.104') && props.clientRpc ? [{
      id: 'session-assets', label: 'Session assets', icon: <LuImages {...ICON_SMALL} />,
      onSelect: () => {
        closePopup()
        stickRef.current = true
        const id = ++cardId.current
        setCards((current) => [
          ...current.filter((card) => card.kind !== 'assets'),
          { id, kind: 'assets', clientID: selectedClient, sessionID: selectedSession },
        ])
      },
    }] : []),
    ...(hasSession && client?.online && atLeast(clientVersion, '0.2.104') && props.clientRpc ? [{
      id: 'context-usage', label: 'Context usage', title: 'Context usage', icon: <LuListOrdered {...ICON_SMALL} />,
      onSelect: () => {
        closePopup()
        stickRef.current = true
        const id = ++cardId.current
        setCards((current) => [
          ...current.filter((card) => card.kind !== 'context'),
          { id, kind: 'context', clientID: selectedClient, sessionID: selectedSession },
        ])
      },
    }] : []),
    ...(hasSession && client?.online && atLeast(clientVersion, '0.2.104') && props.clientRpc ? [{
      id: 'raw-context', label: 'Raw context', icon: <LuCodeXml {...ICON_SMALL} />,
      onSelect: () => {
        closePopup()
        stickRef.current = true
        const id = ++cardId.current
        setCards((current) => [
          ...current.filter((card) => card.kind !== 'raw-context'),
          { id, kind: 'raw-context', clientID: selectedClient, sessionID: selectedSession },
        ])
      },
    }] : []),
    ...(browserAvailable ? [{
      id: 'browser-preview', label: 'Browser preview', title: 'Browser preview', icon: <LuGlobe {...ICON_SMALL} />,
      onSelect: () => { closePopup(); setTerminalOpen(false); setLogOpen(false); setBrowserOpen(true) },
    }] : []),
    ...(logAvailable ? [{
      id: 'session-log', label: 'Session log', title: 'Session log', icon: <LuList {...ICON_SMALL} />,
      onSelect: () => { closePopup(); setLogOpen(true); setTerminalOpen(false); setBrowserOpen(false) },
    }] : []),
    ...(hasSession && client?.online && atLeast(clientVersion, '0.2.104') && props.clientRpc ? [{
      id: 'session-instructions', label: 'Session instructions', icon: <LuClipboardList {...ICON_SMALL} />,
      onSelect: () => {
        closePopup()
        stickRef.current = true
        const id = ++cardId.current
        setCards((current) => [
          ...current.filter((card) => card.kind !== 'instructions'),
          { id, kind: 'instructions', clientID: selectedClient, sessionID: selectedSession },
        ])
      },
    }] : []),
    ...(running && supportsActivity && !offline && props.onBackground ? [{
      id: 'background', label: 'Move tools to background', title: 'Move tools to background',
      icon: <LuArrowDownToLine {...ICON_SMALL} />,
      onSelect: () => {
        closePopup()
        void props.onBackground!()
      },
    }] : []),
    ...(!offline && commands.some((command) => command.name === 'goal') ? [{
      id: 'goal', label: 'Session goal', title: 'Session goal', icon: <LuFlag {...ICON_SMALL} />,
      onSelect: () => {
        closePopup()
        setText('/goal ')
        window.setTimeout(() => areaRef.current?.focus(), 0)
      },
    }] : []),
    {
      id: 'rename',
      label: 'Rename',
      title: 'Rename…',
      icon: <LuPencil {...ICON_SMALL} />,
      onSelect: () => {
        closePopup()
        setText('/rename ')
        window.setTimeout(() => areaRef.current?.focus(), 0)
      },
    },
    {
      id: 'generate',
      label: 'Generate title',
      title: 'Generate a title',
      icon: <LuSparkles {...ICON_SMALL} />,
      onSelect: () => {
        closePopup()
        void work('Generating a title…', () => onRename(undefined), false)
      },
    },
    {
      id: 'export',
      label: 'Export JSON',
      title: 'Export JSON',
      icon: <LuDownload {...ICON_SMALL} />,
      onSelect: () => {
        closePopup()
        void work('Exporting…', onExport, false)
      },
    },
    {
      id: 'compact',
      label: 'Compact',
      title: 'Compact',
      icon: <LuMinimize2 {...ICON_SMALL} />,
      onSelect: () => {
        closePopup()
        void work('Compacting the session…', onCompact, false)
      },
    },
    ...(hasSession && client?.online && props.onMoveDialog ? [{
      id: 'move-project', label: 'Move to project', title: 'Move to project…', icon: <LuFolderInput {...ICON_SMALL} />,
      onSelect: () => { closePopup(); props.onMoveDialog!('project') },
    }] : []),
    ...(hasSession && props.canMoveToClient && props.onMoveDialog ? [{
      id: 'move-client', label: 'Move to another client', title: 'Move to another client…',
      icon: <LuArrowRightLeft {...ICON_SMALL} />,
      onSelect: () => { closePopup(); props.onMoveDialog!('client') },
    }] : []),
    ...(hasSession && client?.online && atLeast(clientVersion, '0.2.119') && props.onAutoApprove ? [{
      id: 'auto-approve',
      label: info?.autoApprove ? '✓ Auto-approve (on)' : 'Auto-approve permissions',
      title: info?.autoApprove
        ? 'On: this session and its subagents are allowed what they ask, on the computer itself. Deny rules still apply. Click to turn off.'
        : 'Allow what this session and its subagents ask, on the computer itself, even with no browser open. Deny rules still apply.',
      icon: <LuShieldCheck {...ICON_SMALL} />,
      onSelect: () => {
        closePopup()
        const on = !info?.autoApprove
        void work(on ? 'Turning on auto-approve…' : 'Turning off auto-approve…', () => props.onAutoApprove!(on), false)
      },
    }] : []),
    ...(hasSession && client?.online && !running && !sending && atLeast(clientVersion, '0.2.104') && props.onArchive ? [{
      id: 'archive', label: 'Archive session', icon: <LuArchive {...ICON_SMALL} />,
      onSelect: () => {
        closePopup()
        void work('Archiving session…', props.onArchive!, false).then((ok) => {
          if (ok) props.onArchived(selectedClient, selectedSession)
        })
      },
    }] : []),
    {
      id: 'delete',
      label: 'Delete',
      title: confirmDelete ? 'Click again to delete' : 'Delete…',
      icon: <LuTrash2 {...ICON_SMALL} />,
      onSelect: () => {
        if (!confirmDelete) {
          setConfirmDelete(true)
          return
        }
        closePopup()
        void onDelete().then((ok) => {
          if (ok) onDeleted()
        })
      },
    },
  ]

  const popups = (
    <>
      {popup === 'plus' ? (
        <Picker
          title="Actions"
          placement="above"
          items={plusItems}
          searchable={false}
          onClose={closePopup}
        />
      ) : null}
      {popup === 'agent' ? (
        <Picker
          title="Select agent"
          placement="above"
          items={agentItems}
          searchable={agentItems.length > 8}
          empty="No agents reported by this client"
          onClose={closePopup}
        />
      ) : null}
      {popup === 'model' && !variantFor ? (
        <Picker
          title="Select model"
          placement="above"
          items={modelItems}
          placeholder="Search models"
          empty="No models reported by this client"
          className="osb-model-picker"
          footer={variantBar}
          onClose={closePopup}
        />
      ) : null}
      {popup === 'model' && variantFor ? (
        <Picker
          title={`${displayModelName(variantFor.name)} variant`}
          placement="above"
          items={variantItems}
          searchable={false}
          onClose={closePopup}
        />
      ) : null}
    </>
  )

  // Stable callbacks for the memoized Composer: always call the latest version.
  const fresh = {
    submit: () => void submit(),
    stop: () => void stop(),
    pickCommand: (command: SlashCommand) => pickCommand(command),
    plus: () => setPopup(popup === 'plus' ? null : 'plus'),
    agentChip: () => setPopup('agent'),
    modelChip: () => {
      setVariantFor(null)
      setPopup('model')
    },
    attach: (files: File[]) => void attach(files),
    removeAttachment: (id: string) => removeAttachment(id),
    sendAsFile: (value: string) => void sendAsFile(value),
    fork: (messageID: string) => void fork(messageID),
    revert: (messageID: string) => void stageRevert(messageID),
  }
  const latest = useRef(fresh)
  latest.current = fresh
  const stable = useMemo(
    () => ({
      submit: () => latest.current.submit(),
      stop: () => latest.current.stop(),
      pickCommand: (command: SlashCommand) => latest.current.pickCommand(command),
      plus: () => latest.current.plus(),
      agentChip: () => latest.current.agentChip(),
      modelChip: () => latest.current.modelChip(),
      attach: (files: File[]) => latest.current.attach(files),
      removeAttachment: (id: string) => latest.current.removeAttachment(id),
      sendAsFile: (value: string) => latest.current.sendAsFile(value),
    }),
    [],
  )

  const stageRevert = async (messageID: string) => {
    if (!props.onRevert) return
    setRevertBusy(true)
    const ok = await props.onRevert(messageID)
    setRevertBusy(false)
    if (ok) {
      setStaged(messageID)
      // Put the reverted prompt back in the composer, like OpenCode does.
      const message = messages.find((item) => item.id === messageID)
      if (message?.text && !getText().trim()) setText(splitUserText(message).text)
    }
  }

  const finishRevert = async (commit: boolean) => {
    const action = commit ? props.onRevertCommit : props.onRevertClear
    if (!action) return
    setRevertBusy(true)
    const ok = await action()
    setRevertBusy(false)
    if (ok) setStaged(null)
  }

  const fork = async (messageID?: string) => {
    if (!props.onFork) return
    setWorking('Forking…')
    const id = await props.onFork(messageID)
    setWorking('')
    if (id) props.onOpenSession?.(id)
  }

  // Why fork/revert can't run right now; shown as the button tooltip instead of hiding the button.
  const blockedReason = !supportsNew
    ? 'Needs a newer plugin'
    : offline
      ? 'The client is offline'
      : running
        ? 'Wait for the reply to finish'
        : revertBusy
          ? 'A revert is in progress'
          : undefined
  // Order follows OpenCode: Copy (added by the message), Fork, Undo. Cached per message so
  // memoized rows keep the same props while typing or while another message streams.
  const canFork = !!props.onFork
  const canRevert = !!props.onRevert
  const actionCache = useMemo(
    () => new Map<string, MessageAction[]>(),
    [blockedReason, canFork, canRevert],
  )
  const actionsFor = (messageID: string): MessageAction[] => {
    const cached = actionCache.get(messageID)
    if (cached) return cached
    const list: MessageAction[] = []
    if (props.onFork)
      list.push({
        id: 'fork',
        label: 'Fork from here',
        hint: 'New session with the conversation before this message',
        icon: <LuGitFork {...ICON_SMALL} />,
        disabledReason: blockedReason,
        onSelect: () => latest.current.fork(messageID),
      })
    if (props.onRevert)
      list.push({
        id: 'revert',
        label: 'Revert to here',
        hint: 'Undo this message, its replies and their file changes',
        icon: <LuUndo2 {...ICON_SMALL} />,
        disabledReason: blockedReason,
        onSelect: () => latest.current.revert(messageID),
      })
    actionCache.set(messageID, list)
    return list
  }

  const stagedIndex = staged ? messages.findIndex((message) => message.id === staged) : -1

  // Background jobs, loaded by the activity pill and shared with shell tool rows (one source of truth).
  const [jobsState, setJobsState] = useState<{ sessionID: string; jobs: Job[]; at: number } | null>(null)
  const [jobsRefresh, setJobsRefresh] = useState(0)
  const onJobs = useCallback(
    (jobs: Job[]) => setJobsState({ sessionID: selectedSession, jobs, at: Date.now() }),
    [selectedSession],
  )
  const refreshJobs = useCallback(() => setJobsRefresh((n) => n + 1), [])
  const jobsLive = supportsActivity && hasSession && !offline && !!clientRpc && !!client?.online
  const shellJobs = useMemo<ShellJobs | null>(() => {
    if (!jobsLive || !clientRpc) return null
    const mine = jobsState?.sessionID === selectedSession ? jobsState.jobs : null
    const byShell = new Map<string, Job>()
    for (const job of mine ?? []) if (job.kind === 'shell' && job.shellID) byShell.set(job.shellID, job)
    return {
      rpc: clientRpc,
      sessionID: selectedSession,
      byShell,
      loaded: !!mine,
      loadedAt: mine ? jobsState!.at : 0,
      refresh: refreshJobs,
      busy: running,
    }
  }, [jobsLive, clientRpc, jobsState, selectedSession, refreshJobs, running])

  // Image thumbnails of user attachments (plugin 0.2.108+).
  const supportsGoal = atLeast(clientVersion, '0.2.108')
  const attachmentSource = useMemo<AttachmentSource | undefined>(
    () =>
      supportsGoal && clientRpc && hasSession && client?.online
        ? {
            sessionID: selectedSession,
            load: (messageID, index) =>
              clientRpc<{ mime: string; base64: string }>('sessions.attachment', {
                sessionID: selectedSession,
                messageID,
                index,
              }),
          }
        : undefined,
    [supportsGoal, clientRpc, hasSession, client?.online, selectedSession],
  )

  return (
    <div className={'osb-session-wrap' + (panelShown && wide ? ' has-panel' : '')}>
    <div className={'osb-session' + (drafting ? ' is-draft' : '')}>
      <div className="osb-session-head">
        <nav className="osb-crumbs" aria-label="Breadcrumb">
          <span className="osb-crumb osb-crumb-client">
            {client ? client.name || shortId(client.id) : 'Client'}
          </span>
          <span className="osb-crumb-sep">/</span>
          <span className="osb-crumb osb-crumb-project" title={project?.directory ?? projectName}>
            {projectName || 'No project'}
          </span>
          <span className="osb-crumb-sep">/</span>
          <span className="osb-crumb osb-crumb-title" title={title}>
            {title}
          </span>
        </nav>

        <div className="osb-head-right">
          {working ? (
            <span className="osb-working">
              <Spinner />
              <span className="osb-working-label">{working}</span>
            </span>
          ) : null}
          {mcpAvailable ? (
            <div className={'osb-anchor osb-mcp-anchor' + (narrow ? ' is-narrow' : '')}>
              {!narrow ? (
                <button
                  type="button"
                  className="osb-iconbtn osb-mcp-btn"
                  title="MCP servers"
                  aria-label="MCP servers"
                  disabled={!hasSession}
                  onClick={() => setMcpOpen(!mcpOpen)}
                >
                  <StatusDot on={mcpOn} />
                  <span className="osb-mcp-btn-label">MCP</span>
                </button>
              ) : null}
              {mcpOpen ? (
                <Popup
                  placement="dropdown"
                  title="MCP servers (project)"
                  className="osb-mcp-pop"
                  onClose={closeMcp}
                >
                  {mcpServers.length === 0 ? (
                    <div className="osb-opt-empty">No MCP servers found.</div>
                  ) : (
                    <div className="osb-opts" role="list">
                      {mcpServers.map((server) => {
                        const connected = /connected|ready|running|ok/i.test(server.status)
                        const busy = mcpBusy === server.name
                        return (
                          <div key={server.name} role="listitem" className="osb-opt osb-mcp-row">
                            <StatusDot on={connected} />
                            <span className="osb-mcp-info">
                              <span className="osb-mcp-name">{server.title || server.name}</span>
                              <span className={'osb-mcp-status' + (server.error ? ' is-error' : '')}>
                                {server.error || server.status}
                              </span>
                            </span>
                            <span className="osb-opt-right">
                              <Btn
                                size="xs"
                                variant={connected ? 'outline' : 'primary'}
                                loading={busy}
                                disabled={mcpBusy !== null}
                                onClick={() => void toggleMcp(server.name, connected)}
                              >
                                {connected ? 'Disable' : 'Enable'}
                              </Btn>
                            </span>
                          </div>
                        )
                      })}
                    </div>
                  )}
                  <p className="osb-mcp-note">Applies to this session's project until OpenCode restarts.</p>
                </Popup>
              ) : null}
            </div>
          ) : null}
          {tokenTotal !== null && !narrow ? (
            <span className="osb-stats-inline" title="Input + output tokens · cost">
              <span className="osb-ring" aria-hidden />
              <span>{formatTokens(tokenTotal)}</span>
              <span className="osb-stats-sep">·</span>
              <span>{formatCost(info?.cost ?? 0)}</span>
            </span>
          ) : null}
          <PluginSlot name="session.header" />
          {terminalAvailable && !narrow ? (
            <button type="button" className="osb-iconbtn" title="Terminal" aria-label="Terminal"
              aria-pressed={terminalOpen} onClick={toggleTerminal}>
              <LuTerminal {...ICON} />
            </button>
          ) : null}
          {panelAvailable && !narrow ? (
            <button
              type="button"
              className={'osb-iconbtn osb-panel-btn' + (panelShown ? ' is-active' : '')}
              title={panelShown ? 'Hide changes and files' : 'Show changes and files'}
              aria-label="Changes and files"
              aria-pressed={panelShown}
              onClick={() => togglePanel(!panelShown)}
            >
              <LuPanelRight {...ICON} />
              <span className="osb-panel-btn-label">Changes</span>
            </button>
          ) : null}
          <div className="osb-anchor">
            <button
              type="button"
              className="osb-iconbtn"
              title="Session menu"
              aria-label="Session menu"
              aria-haspopup="menu"
              disabled={!hasSession}
              onClick={() => setPopup(popup === 'menu' ? null : 'menu')}
            >
              <LuEllipsis {...ICON} />
            </button>
            {popup === 'menu' ? (
              <Picker
                title="Session"
                placement="dropdown"
                items={menuItems}
                searchable={false}
                onClose={closePopup}
              />
            ) : null}
          </div>
        </div>
      </div>

      {/* New chat: no transcript yet, the composer group sits in the middle (see .osb-draft-center). */}
      {drafting ? null : (
      <div
        className="osb-messages"
        ref={listRef}
        onScroll={(event) => {
          const el = event.currentTarget
          const fromEnd = el.scrollHeight - el.scrollTop - el.clientHeight
          stickRef.current = fromEnd < 80
          // Far enough up that the end is out of sight: offer the jump back.
          const far = fromEnd > Math.max(240, el.clientHeight * 0.6)
          setAwayFromEnd((current) => (current === far ? current : far))
        }}
      >
        <div className="osb-thread">
          {!hasSession ? (
            <Empty>Select a session from the sidebar.</Empty>
          ) : messages.length === 0 && props.messagesLoading ? (
            <SkeletonRows count={4} variant="bubble" label="Loading messages" />
          ) : messages.length === 0 && steered.length === 0 && !threadOutbox.length ? (
            <Empty>No messages yet. Ask anything, or type / for commands.</Empty>
          ) : (
            <ShellJobsProvider value={shellJobs}>
            {[
              ...messages,
              ...steered.map(
                (item): Message => ({
                  id: 'inbox-' + item.id,
                  role: 'user',
                  text: item.text ?? '',
                  time: item.created,
                  delivery: 'steer',
                }),
              ),
            ].map((message, index) => (
              <MessageView
                key={message.id}
                message={message}
                reverted={stagedIndex >= 0 && index >= stagedIndex}
                attachments={attachmentSource}
                menu={(() => {
                  if (message.delivery !== 'steer' || !message.id.startsWith('inbox-')) return undefined
                  const item = steered.find((entry) => 'inbox-' + entry.id === message.id)
                  return item ? contextMenu.bind(() => inboxMenu(item), 'Steering message') : undefined
                })()}
                actions={
                  message.role === 'user' && !message.delivery && !message.id.startsWith('draft')
                    ? actionsFor(message.id)
                    : undefined
                }
              />
            ))}
            {threadOutbox.map((item) => (
              <PendingBubble
                key={item.key}
                item={item}
                retryDisabled={sending}
                onRetry={() => retry(item)}
                onDismiss={() => dismiss(item)}
              />
            ))}
            </ShellJobsProvider>
          )}
        </div>
      </div>
      )}

      {browserAvailable && browserOpen && props.terminalToken ? (
        <Suspense fallback={<p className="osb-muted">Loading browser preview</p>}>
          <BrowserAttachment key={`${selectedClient}:${selectedSession}`} token={props.terminalToken}
            clientID={selectedClient} sessionID={selectedSession} onClose={() => setBrowserOpen(false)}
            onShowFile={panelAvailable ? (path) => { setShownPath(path); togglePanel(true) } : undefined} />
        </Suspense>
      ) : null}
      {logAvailable && logOpen && props.terminalToken ? (
        <Suspense fallback={<p className="osb-muted">Loading session log</p>}>
          <SessionLog key={selectedSession} token={props.terminalToken} clientID={selectedClient}
            sessionID={selectedSession} onClose={() => setLogOpen(false)} />
        </Suspense>
      ) : null}
      {terminalAvailable && terminalOpen && terminalDirectory && props.terminalToken && props.clientRpc ? (
        <Suspense fallback={<p className="osb-muted">Loading terminal</p>}>
          <TerminalPanel key={terminalDirectory} token={props.terminalToken} clientID={selectedClient}
            directory={terminalDirectory} persistentSessionID={hasSession && atLeast(clientVersion, '0.2.103') ? selectedSession : undefined} rpc={props.clientRpc} onClose={() => setTerminalOpen(false)} />
        </Suspense>
      ) : null}
      <div className={'osb-dock' + (drafting ? ' osb-draft-center' : '')}>
        {contextMenu.menu}
        {btwEntries.length && !btwOpen && hasSession ? (
          <button type="button" className="osb-btw-pill" onClick={() => setBtwOpen(true)}>
            {btwEntries.some((e) => e.status === 'loading') ? <Spinner /> : <LuSparkles {...ICON_SMALL} />}
            <span>By the way · {btwEntries.length}</span>
          </button>
        ) : null}
        {awayFromEnd && !drafting && hasSession ? (
          <button
            type="button"
            className="osb-to-end"
            aria-label="Scroll to the latest message"
            title="Scroll to the latest message"
            onClick={() => {
              const el = listRef.current
              stickRef.current = true
              setAwayFromEnd(false)
              el?.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
            }}
          >
            <LuArrowDown {...ICON} />
          </button>
        ) : null}
        {staged ? (
          <div className="osb-revert-bar" role="status">
            <LuUndo2 {...ICON_SMALL} />
            <span className="osb-revert-text">
              Reverted to this message. Files were restored. Commit to drop the later messages, or
              undo.
            </span>
            <span className="osb-revert-actions">
              <Btn size="xs" variant="outline" disabled={revertBusy} onClick={() => void finishRevert(false)}>
                Undo
              </Btn>
              <Btn size="xs" variant="primary" loading={revertBusy} onClick={() => void finishRevert(true)}>
                Commit
              </Btn>
            </span>
          </div>
        ) : null}
        <PluginSlot name="composer.before" />
        {import.meta.env.VITE_OSB_VOICE_TEST === '1' && hasSession && client?.online && props.terminalToken ? (
          <VoiceConnection
            key={`${selectedClient}:${selectedSession}:${props.terminalToken}`}
            token={props.terminalToken}
            clientID={selectedClient}
            sessionID={selectedSession}
          />
        ) : null}
        {supportsActivity && hasSession && !offline ? (
          <div className="osb-pillrow">
            <ActivityStrip
              key={selectedSession}
              rpc={props.clientRpc}
              sessionID={selectedSession}
              tick={liveTick}
              running={running}
              onOpenSession={props.onOpenSession}
              onJobs={onJobs}
              refreshKey={jobsRefresh}
            />
            {supportsGoal ? (
              <GoalPill
                key={'goal:' + selectedSession}
                rpc={props.clientRpc}
                sessionID={selectedSession}
                running={running}
                tick={liveTick}
              />
            ) : null}
          </div>
        ) : null}
        {queued.length > 0 || queueOutbox.length > 0 ? (
          <div className="osb-queue" aria-label="Queued messages">
            <div className="osb-queue-head">
              <LuListOrdered {...ICON_SMALL} /> Queued
              <span className="osb-muted">Sent when the current reply ends</span>
            </div>
            <ul className="osb-queue-list">
              {queued.map((item) => (
                <li
                  key={item.id}
                  className="osb-queue-item osb-hold"
                  tabIndex={0}
                  {...contextMenu.bind(() => inboxMenu(item), 'Queued message')}
                >
                  <span className="osb-queue-text">{item.text || '(empty message)'}</span>
                  <button
                    type="button"
                    className="osb-queue-act"
                    title="Steer: add to the running reply now"
                    onClick={() => void inboxAction(() => props.onInboxUpdate!(item.id, 'steer'))}
                  >
                    Steer
                  </button>
                  <button
                    type="button"
                    className="osb-queue-act"
                    title="Remove"
                    aria-label="Remove queued message"
                    onClick={() => void inboxAction(() => props.onInboxCancel!(item.id))}
                  >
                    <LuX {...ICON_SMALL} />
                  </button>
                </li>
              ))}
            </ul>
            {queueOutbox.map((item) => (
              <PendingBubble
                key={item.key}
                item={item}
                retryDisabled={sending}
                onRetry={() => retry(item)}
                onDismiss={() => dismiss(item)}
              />
            ))}
          </div>
        ) : null}
        {cards.map((card) => {
          if (card.kind === 'usage') {
            return <UsageCard key={card.id} info={info} onClose={() => closeCard(card.id)} />
          }
          if (card.kind === 'assets') {
            if (!props.clientRpc || offline || card.clientID !== selectedClient || card.sessionID !== selectedSession) return null
            return (
              <CardFrame key={card.id} title="Session assets" onClose={() => closeCard(card.id)}>
                <Suspense fallback={<p className="osb-card-wait">Loading session assets?</p>}>
                  <SessionAssets sessionID={card.sessionID} directory={info?.directory ?? session?.directory} rpc={props.clientRpc} revision={assetRevision} />
                </Suspense>
              </CardFrame>
            )
          }
          if (card.kind === 'context') {
            if (!props.clientRpc || offline || card.clientID !== selectedClient || card.sessionID !== selectedSession) return null
            return (
              <CardFrame key={card.id} title="Context usage" onClose={() => closeCard(card.id)}>
                <ContextUsage sessionID={card.sessionID} directory={info?.directory ?? session?.directory} rpc={props.clientRpc} />
              </CardFrame>
            )
          }
          if (card.kind === 'instructions') {
            if (!props.clientRpc || offline || card.clientID !== selectedClient || card.sessionID !== selectedSession) return null
            const directory = info?.directory ?? session?.directory
            return (
              <CardFrame key={card.id} title="Session instructions" onClose={() => closeCard(card.id)}>
                <Suspense fallback={<p className="osb-card-wait"><Spinner /> Loading session instructions</p>}>
                  <SessionInstructions key={directory} sessionID={card.sessionID} directory={directory} rpc={props.clientRpc} />
                </Suspense>
              </CardFrame>
            )
          }
          if (card.kind === 'raw-context') {
            if (!props.clientRpc || offline || card.clientID !== selectedClient || card.sessionID !== selectedSession) return null
            return (
              <CardFrame key={card.id} title="Raw context" onClose={() => closeCard(card.id)}>
                <Suspense fallback={<p className="osb-card-wait">Loading raw context…</p>}>
                  <RawContext sessionID={card.sessionID} directory={info?.directory ?? session?.directory} rpc={props.clientRpc} />
                </Suspense>
              </CardFrame>
            )
          }
          if (card.kind === 'mcp') {
            return (
              <McpCard key={card.id} servers={catalog?.mcp} onClose={() => closeCard(card.id)} />
            )
          }
          return (
            <CardFrame key={card.id} title="Command" onClose={() => closeCard(card.id)}>
              <p className="osb-muted">{card.text}</p>
            </CardFrame>
          )
        })}

        {permissions.length || forms.length ? (
          <div className="osb-perms">
            {permissions.map((permission) => (
              <PermissionCard
                key={permission.id}
                permission={permission}
                onPermission={onPermission}
                fromSubagent={!!permission.sessionID && permission.sessionID !== selectedSession}
              />
            ))}
            {forms.map((form) => (
              <FormCard
                key={form.id}
                form={form}
                busy={busy || formPending === form.id}
                sending={formPending === form.id}
                onReply={(answer) => void sendForm(form.id, () => onFormReply(form.id, answer))}
                onCancel={() => void sendForm(form.id, () => onFormCancel(form.id))}
              />
            ))}
          </div>
        ) : null}

        <Composer
          ref={composerRef}
          onEmptyChange={setComposerEmpty}
          onSendAsFile={supportsNew ? stable.sendAsFile : undefined}
          placeholder={
            offline
              ? 'Client is offline'
              : draft && !hasSession
                ? 'Ask anything, / for commands, @ for context'
                : !hasSession
                  ? 'Select a session first'
                  : 'Ask anything'
          }
          disabled={disabled}
          running={running}
          sending={sending}
          delivery={delivery}
          onDelivery={setDelivery}
          commands={commands}
          agents={agents}
          skills={catalog?.skills}
          subagents={catalog?.subagents}
          onFilesFind={props.onFilesFind}
          onSubmit={stable.submit}
          stopping={stopping}
          onStop={stable.stop}
          onPickCommand={stable.pickCommand}
          onPlus={stable.plus}
          agentLabel={agentName}
          modelLabel={modelLabel}
          modelVariant={modelRef?.variant ? variantLabel(modelRef.variant) : ''}
          modelProvider={modelRef?.providerID ?? ''}
          modelFree={modelFree}
          clientName={client ? client.name || shortId(client.id) : ''}
          clientOnline={!!client?.online}
          onAgentChip={stable.agentChip}
          onModelChip={stable.modelChip}
          popups={popups}
          textareaRef={areaRef}
          attachments={supportsNew ? attachments : undefined}
          onAttach={supportsNew ? stable.attach : undefined}
          onRemoveAttachment={stable.removeAttachment}
          attachError={attachError}
          shellEnabled={supportsNew && !!props.onShell}
        />
        {draft && !hasSession ? <DraftBar draft={draft} /> : null}
        <p className="osb-dock-hint">
          {prefs.sendKey === 'enter' ? 'Enter' : 'Ctrl+Enter'} to send,{' '}
          {prefs.sendKey === 'enter' ? 'Shift+Enter' : 'Enter'} for a new line, / for commands
          {supportsNew ? ', ! for a shell command' : ''}. Prompts are sent once and never retried
          automatically.
        </p>
      </div>
    </div>
    {btwOpen && hasSession ? (
      <BtwPanel
        docked={wide}
        entries={btwEntries}
        onAsk={startBtw}
        onClose={() => setBtwOpen(false)}
        onClear={() => setBtw({ key: btwKey, entries: btwEntries.filter((e) => e.status === 'loading') })}
      />
    ) : null}
    {panelShown && props.clientRpc ? (
      <SessionSidePanel
        clientId={selectedClient}
        sessionID={selectedSession}
        rpc={props.clientRpc}
        live={liveCapable}
        drawer={!wide}
        onClose={() => togglePanel(false)}
        showPath={shownPath}
        onShowPath={clearShownPath}
      />
    ) : null}
    </div>
  )
}
