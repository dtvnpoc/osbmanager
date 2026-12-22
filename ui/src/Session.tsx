import { useEffect, useMemo, useRef, useState } from 'react'
import {
  LuDownload,
  LuEllipsis,
  LuMinimize2,
  LuPencil,
  LuSparkles,
  LuTrash2,
  LuX,
} from 'react-icons/lu'
import { buildCommands, parseSlash, type SlashCommand } from './commands'
import { Composer } from './Composer'
import { FormCard } from './Forms'
import {
  formatCost,
  formatTokens,
  findModel,
  displayModelName,
  isFreeModel,
  projectFor,
  projectLabel,
  shortId,
} from './format'
import { usePlugins } from './plugins/PluginHost'
import { PluginSlot } from './plugins/PluginViews'
import { MessageView } from './Transcript'
import type { CatalogModel, Delivery, ManagerViewProps, Permission } from './types'
import {
  Btn,
  ConfirmButton,
  Empty,
  ICON,
  ICON_SMALL,
  Picker,
  Spinner,
  StatusDot,
  type PickItem,
} from './ui'

/** A request from the shell (palette, header) for the session page to act on. */
export type SessionIntent = {
  nonce: number
  kind: 'run' | 'prefill'
  name: string
  text: string
}

type PopupKind = null | 'plus' | 'agent' | 'model' | 'menu'

type CardState =
  | {
      id: number
      kind: 'btw'
      question: string
      status: 'loading' | 'done' | 'error'
      answer?: string
      cost?: number
      error?: string
    }
  | { id: number; kind: 'usage' }
  | { id: number; kind: 'mcp' }
  | { id: number; kind: 'note'; text: string }

/** A card before it gets an id. Written out per kind because Omit does not distribute over unions. */
type NewCard =
  | { kind: 'btw'; question: string; status: 'loading' }
  | { kind: 'usage' }
  | { kind: 'mcp' }
  | { kind: 'note'; text: string }

type ModelWithVariant = { providerID: string; id: string; variant?: string }

/* ---------- permission request ---------- */

function PermissionCard({
  permission,
  onPermission,
}: {
  permission: Permission
  onPermission: ManagerViewProps['onPermission']
}) {
  return (
    <div className="osb-perm" role="alert">
      <div className="osb-perm-head">
        <span className="osb-perm-label">Permission requested</span>
        <span className="osb-mono osb-perm-id">{shortId(permission.id)}</span>
      </div>
      <div className="osb-perm-action osb-wrap">{permission.action}</div>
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
        <Btn size="xs" variant="primary" onClick={() => onPermission(permission.id, 'once')}>
          Allow once
        </Btn>
        <ConfirmButton
          label="Always"
          confirmLabel="Yes, always allow"
          tone="primary"
          onConfirm={() => onPermission(permission.id, 'always')}
        />
        <Btn size="xs" variant="outline" onClick={() => onPermission(permission.id, 'reject')}>
          Reject
        </Btn>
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

  const [text, setText] = useState('')
  const [delivery, setDelivery] = useState<Delivery>('queue')
  const [sending, setSending] = useState(false)
  const [working, setWorking] = useState('')
  const [popup, setPopup] = useState<PopupKind>(null)
  const [variantFor, setVariantFor] = useState<CatalogModel | null>(null)
  const [cards, setCards] = useState<CardState[]>([])
  const [confirmDelete, setConfirmDelete] = useState(false)

  const areaRef = useRef<HTMLTextAreaElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const stickRef = useRef(true)
  const cardId = useRef(0)

  const client = clients.find((c) => c.id === selectedClient)
  const session = sessions.find((s) => s.id === selectedSession)
  const info = sessionInfo && sessionInfo.id === selectedSession ? sessionInfo : null
  const offline = !!client && !client.online
  const hasSession = !!selectedSession
  const disabled = !hasSession || offline

  const plugins = usePlugins()
  const commands = useMemo(
    () => buildCommands(catalog?.commands, plugins.commands),
    [catalog, plugins.commands],
  )

  const lastMessage = messages[messages.length - 1]
  const hasPending = messages.some((message) => message.pending)
  const running =
    hasSession &&
    (typeof info?.busy === 'boolean'
      ? info.busy || hasPending
      : hasPending || lastMessage?.role === 'user')

  const title = session?.title || info?.title || fallbackTitle || 'Session'
  const sessionLike = session ?? info ?? undefined
  const project = projectFor(sessionLike, projects)
  const projectName = sessionLike ? projectLabel(sessionLike, projects) : ''

  const agents = catalog?.agents ?? []
  const agentId = info?.agent ?? agents[0]?.id ?? ''
  const agentName = agents.find((agent) => agent.id === agentId)?.name ?? agentId

  const modelRef: ModelWithVariant | null = info?.model ?? catalog?.defaultModel ?? null
  const modelEntry = findModel(catalog, modelRef)
  const modelLabel = modelEntry ? displayModelName(modelEntry.name) : (modelRef?.id ?? '')
  const modelFree = modelRef ? isFreeModel({ id: modelRef.id, name: modelEntry?.name }) : false

  /* ----- reset per-session state ----- */

  useEffect(() => {
    stickRef.current = true
    setCards([])
    setPopup(null)
    setConfirmDelete(false)
  }, [selectedSession])

  /* ----- follow new messages unless the reader scrolled up ----- */

  useEffect(() => {
    const el = listRef.current
    if (el && stickRef.current) el.scrollTop = el.scrollHeight
  }, [messages, permissions, forms, cards])

  /* ----- cards and commands ----- */

  const addCard = (card: NewCard) => {
    const id = ++cardId.current
    setCards((current) => [...current, { ...card, id } as CardState])
    return id
  }

  const closeCard = (id: number) => setCards((current) => current.filter((card) => card.id !== id))

  const note = (message: string) => addCard({ kind: 'note', text: message })

  const startBtw = (question: string) => {
    const id = addCard({ kind: 'btw', question, status: 'loading' })
    onBtw(question)
      .then((result) =>
        setCards((current) =>
          current.map((card) =>
            card.id === id && card.kind === 'btw'
              ? { ...card, status: 'done', answer: result.text, cost: result.cost }
              : card,
          ),
        ),
      )
      .catch((caught: unknown) =>
        setCards((current) =>
          current.map((card) =>
            card.id === id && card.kind === 'btw'
              ? {
                  ...card,
                  status: 'error',
                  error: caught instanceof Error ? caught.message : 'Request failed',
                }
              : card,
          ),
        ),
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
          note('Usage: /btw <question>')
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
    const value = text.trim()
    if (!value || disabled || sending) return

    const parsed = parseSlash(value)
    const known = parsed ? commands.find((command) => command.name === parsed.name) : undefined
    if (parsed && known) {
      await runCommand(known, parsed.arg, true)
      return
    }

    setSending(true)
    const ok = await onPrompt(value, running ? delivery : undefined)
    setSending(false)
    if (ok) {
      stickRef.current = true
      setText('')
    }
  }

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

  const modelItems: PickItem[] = (catalog?.models ?? []).map((model) => ({
    id: `${model.providerID}/${model.id}`,
    label: `${model.name} ${model.providerID} ${model.id}`,
    title: displayModelName(model.name),
    group: model.providerID,
    active: modelRef?.providerID === model.providerID && modelRef.id === model.id,
    right: isFreeModel(model) ? <span className="osb-chip-free">Free</span> : undefined,
    onSelect: () => {
      if (model.variants.length > 0) {
        setVariantFor(model)
        return
      }
      closePopup()
      void onModel(model.providerID, model.id)
    },
  }))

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

  const menuItems: PickItem[] = [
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

  const tokenTotal = info?.tokens ? info.tokens.input + info.tokens.output : null

  return (
    <div className="osb-session">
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
          {tokenTotal !== null ? (
            <span className="osb-stats-inline" title="Input + output tokens · cost">
              <span className="osb-ring" aria-hidden />
              <span>{formatTokens(tokenTotal)}</span>
              <span className="osb-stats-sep">·</span>
              <span>{formatCost(info?.cost ?? 0)}</span>
            </span>
          ) : null}
          <PluginSlot name="session.header" />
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

      <div
        className="osb-messages"
        ref={listRef}
        onScroll={(event) => {
          const el = event.currentTarget
          stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
        }}
      >
        <div className="osb-thread">
          {!hasSession ? (
            <Empty>Select a session from Home or from the tabs above.</Empty>
          ) : messages.length === 0 ? (
            <Empty>No messages yet. Ask anything, or type / for commands.</Empty>
          ) : (
            messages.map((message) => <MessageView key={message.id} message={message} />)
          )}
        </div>
      </div>

      <div className="osb-dock">
        <PluginSlot name="composer.before" />
        {cards.map((card) => {
          if (card.kind === 'btw') {
            return (
              <CardFrame
                key={card.id}
                title={`/btw ${card.question}`}
                onClose={() => closeCard(card.id)}
              >
                {card.status === 'loading' ? (
                  <p className="osb-card-wait">
                    <Spinner /> Thinking…
                  </p>
                ) : card.status === 'error' ? (
                  <p className="osb-msg-error">{card.error}</p>
                ) : (
                  <>
                    <div className="osb-card-answer">{card.answer}</div>
                    <div className="osb-card-foot">
                      One-shot answer, not added to the conversation
                      {card.cost ? ` · ${formatCost(card.cost)}` : ''}
                    </div>
                  </>
                )}
              </CardFrame>
            )
          }
          if (card.kind === 'usage') {
            return <UsageCard key={card.id} info={info} onClose={() => closeCard(card.id)} />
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
              />
            ))}
            {forms.map((form) => (
              <FormCard
                key={form.id}
                form={form}
                busy={busy}
                onReply={(answer) => void onFormReply(form.id, answer)}
                onCancel={() => void onFormCancel(form.id)}
              />
            ))}
          </div>
        ) : null}

        <Composer
          text={text}
          onText={setText}
          placeholder={
            !hasSession ? 'Select a session first' : offline ? 'Client is offline' : 'Ask anything…'
          }
          disabled={disabled}
          running={running}
          sending={sending}
          delivery={delivery}
          onDelivery={setDelivery}
          commands={commands}
          onSubmit={() => void submit()}
          onStop={onAbort}
          onPickCommand={pickCommand}
          onPlus={() => setPopup(popup === 'plus' ? null : 'plus')}
          agentLabel={agentName}
          modelLabel={modelLabel}
          modelFree={modelFree}
          clientName={client ? client.name || shortId(client.id) : ''}
          clientOnline={!!client?.online}
          onAgentChip={() => setPopup('agent')}
          onModelChip={() => {
            setVariantFor(null)
            setPopup('model')
          }}
          popups={popups}
          textareaRef={areaRef}
        />
        <p className="osb-dock-hint">
          Enter to send, Shift+Enter for a new line, / for commands. Prompts are sent once and never
          retried automatically.
        </p>
      </div>
    </div>
  )
}
