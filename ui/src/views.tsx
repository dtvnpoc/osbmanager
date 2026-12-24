import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { Field, Input } from '@chakra-ui/react'
import {
  LuBell,
  LuBox,
  LuFolder,
  LuHouse,
  LuLogOut,
  LuMessageSquare,
  LuPanelLeft,
  LuPlug,
  LuPlus,
  LuPuzzle,
  LuRefreshCw,
  LuSearch,
  LuSettings,
  LuX,
} from 'react-icons/lu'
import { buildCommands, type SlashCommand } from './commands'
import { letterOf, projectFor, shortId } from './format'
import { ConnectGuide, DevicesPage, HomePage, SandboxesPage, SettingsPage } from './pages'
import { usePlugins } from './plugins/PluginHost'
import { PluginDialog, PluginSlot, PluginsPage } from './plugins/PluginViews'
import { SessionPage, type SessionIntent } from './Session'
import { ClientLiveSummary, LiveIndicator, SessionBadge } from './LiveBadges'
import type {
  AddProjectResult,
  Client,
  LoginViewProps,
  ManagerViewProps,
  Project,
  SetupViewProps,
} from './types'
import {
  Btn,
  Count,
  ICON,
  ICON_SMALL,
  IconBtn,
  Notice,
  Page,
  Picker,
  StatusDot,
  type PickItem,
} from './ui'
import './styles.css'

export type {
  AddProjectResult,
  Catalog,
  Client,
  Credential,
  Delivery,
  Device,
  FormAnswer,
  ManagerViewProps,
  Message,
  PendingForm,
  Permission,
  Project,
  Sandbox,
  Session,
  SessionInfo,
  Settings,
  SettingsFile,
  LoginViewProps,
  SetupViewProps,
} from './types'

/*
 * The look of this UI is a dark, OpenCode-style theme. Chakra's semantic colors
 * follow the `dark` class on <html>, so we switch it on once when this module loads.
 */
if (typeof document !== 'undefined') {
  document.documentElement.classList.add('dark')
}

const FEEDBACK_URL = 'https://github.com/anomalyco/opencode/issues'

/* ---------- First-run setup ---------- */

export function SetupView({ busy, error, onSetup }: SetupViewProps) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [bootstrap, setBootstrap] = useState('')
  const tooShort = password.length > 0 && password.length < 12
  const mismatch = confirm.length > 0 && confirm !== password
  const ready = !!email && password.length >= 12 && confirm === password && !!bootstrap.trim()

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!busy && ready) onSetup(email.trim(), password, bootstrap.trim())
  }

  return (
    <div className="osb-login">
      <form className="osb-login-card" onSubmit={submit}>
        <div className="osb-login-head">
          <span className="osb-login-mark">OSB Manager</span>
          <h1>Create the admin account</h1>
          <p>
            First run only. Paste the bootstrap code the server printed to its console to prove you
            control this host.
          </p>
        </div>

        <Field.Root required>
          <Field.Label>Bootstrap code</Field.Label>
          <Input
            className="osb-input osb-mono"
            autoComplete="off"
            spellCheck={false}
            placeholder="From the server console"
            value={bootstrap}
            onChange={(e) => setBootstrap(e.target.value)}
          />
        </Field.Root>

        <Field.Root required>
          <Field.Label>Admin email</Field.Label>
          <Input
            className="osb-input"
            type="email"
            autoComplete="username"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </Field.Root>

        <Field.Root required invalid={tooShort}>
          <Field.Label>Password</Field.Label>
          <Input
            className="osb-input"
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <Field.HelperText>At least 12 characters ({password.length}/12).</Field.HelperText>
          <Field.ErrorText>Too short.</Field.ErrorText>
        </Field.Root>

        <Field.Root required invalid={mismatch}>
          <Field.Label>Repeat password</Field.Label>
          <Input
            className="osb-input"
            type="password"
            autoComplete="new-password"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
          />
          <Field.ErrorText>Passwords do not match.</Field.ErrorText>
        </Field.Root>

        {error ? <Notice tone="error">{error}</Notice> : null}

        <Btn type="submit" variant="primary" loading={busy} disabled={!ready}>
          Create account
        </Btn>
      </form>
    </div>
  )
}

/* ---------- Login ---------- */

export function LoginView({ busy, error, onLogin }: LoginViewProps) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!busy && email && password) onLogin(email.trim(), password)
  }

  return (
    <div className="osb-login">
      <form className="osb-login-card" onSubmit={submit}>
        <div className="osb-login-head">
          <span className="osb-login-mark">OSB Manager</span>
          <h1>Admin sign in</h1>
          <p>Manage connected OpenCode clients, settings and sandboxes.</p>
        </div>

        <Field.Root required>
          <Field.Label>Email</Field.Label>
          <Input
            className="osb-input"
            type="email"
            autoComplete="username"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </Field.Root>

        <Field.Root required>
          <Field.Label>Password</Field.Label>
          <Input
            className="osb-input"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field.Root>

        {error ? <Notice tone="error">{error}</Notice> : null}

        <Btn type="submit" variant="primary" loading={busy} disabled={!email || !password}>
          Sign in
        </Btn>
      </form>
    </div>
  )
}

/* ---------- Manager shell ---------- */

type View = 'home' | 'session' | 'devices' | 'settings' | 'sandboxes' | 'connect' | 'plugins'

type Tab = { id: string; clientId: string; title: string; letter: string }

const VIEW_TITLES: Record<Exclude<View, 'session'>, string> = {
  home: 'Home',
  devices: 'Devices',
  settings: 'Settings sync',
  sandboxes: 'Sandboxes',
  connect: 'Connect a client',
  plugins: 'Plugins',
}

export function ManagerView(props: ManagerViewProps) {
  const {
    email,
    busy,
    error,
    notice,
    clients,
    devices,
    projects,
    sessions,
    permissions,
    forms,
    catalog,
    approvalCode,
    selectedClient,
    selectedSession,
    onLogout,
    onRefresh,
    onSelectClient,
    onSelectSession,
    onCreateSession,
    onReload,
    onNavigate,
  } = props

  const plugins = usePlugins()
  const [view, setView] = useState<View>(approvalCode ? 'devices' : 'home')
  const [navOpen, setNavOpen] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [projectId, setProjectId] = useState('')
  const query = props.sessionQuery
  const setQuery = props.onSearchSessions
  const [tabs, setTabs] = useState<Tab[]>([])
  const [intent, setIntent] = useState<SessionIntent | null>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const openAfterCreate = useRef(false)
  const nonce = useRef(0)

  const client = clients.find((c) => c.id === selectedClient)
  const activeSession = sessions.find((s) => s.id === selectedSession)

  useEffect(() => {
    if (approvalCode) setView('devices')
  }, [approvalCode])

  // GUI plugins follow the route (page, project, session).
  const navigateRef = useRef(onNavigate)
  navigateRef.current = onNavigate
  useEffect(() => {
    navigateRef.current?.(view, projectId)
  }, [view, projectId])

  // Always keep one client selected so the left column and home page have something to show.
  useEffect(() => {
    if (clients.length > 0 && !clients.some((c) => c.id === selectedClient)) {
      onSelectClient(clients[0].id)
    }
  }, [clients, selectedClient, onSelectClient])

  useEffect(() => {
    setProjectId('')
  }, [selectedClient])

  /* ----- tabs and navigation ----- */

  const trackSession = (id: string) => {
    const session = sessions.find((s) => s.id === id)
    const project = projectFor(session, projects)
    setTabs((current) => {
      if (current.some((tab) => tab.id === id)) return current
      return [
        ...current,
        {
          id,
          clientId: selectedClient,
          title: session?.title || 'Untitled',
          letter: letterOf(project?.name || session?.title || ''),
        },
      ]
    })
    setView('session')
  }

  const openSession = (id: string) => {
    onSelectSession(id)
    trackSession(id)
    setNavOpen(false)
  }

  // A session created from this UI becomes the selected one a moment later; open it as a tab.
  useEffect(() => {
    if (!openAfterCreate.current || !selectedSession) return
    openAfterCreate.current = false
    trackSession(selectedSession)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedSession])

  const createSession = (title: string) => {
    openAfterCreate.current = true
    onCreateSession(title, projects.find((p) => p.id === projectId)?.directory)
  }

  const openTab = (tab: Tab) => {
    if (tab.clientId !== selectedClient) onSelectClient(tab.clientId)
    onSelectSession(tab.id)
    setView('session')
  }

  const closeTab = (id: string) => {
    setTabs((current) => current.filter((tab) => tab.id !== id))
    if (id === selectedSession && view === 'session') setView('home')
  }

  const focusSearch = () => {
    setView('home')
    setNavOpen(false)
    window.setTimeout(() => searchRef.current?.focus(), 0)
  }

  const go = (next: View) => {
    setView(next)
    setNavOpen(false)
  }

  /* ----- commands that do not need an open session ----- */

  const runGlobal = (name: string, arg: string) => {
    switch (name) {
      case 'new':
        setView('home')
        createSession(arg)
        return
      case 'open':
        setPaletteOpen(true)
        return
      case 'connect':
        go('settings')
        window.setTimeout(
          () => document.getElementById('provider-keys')?.scrollIntoView({ block: 'start' }),
          120,
        )
        return
      case 'reload':
        void onReload()
        return
      case 'feedback':
        window.open(FEEDBACK_URL, '_blank', 'noopener,noreferrer')
        return
    }
  }

  const sendIntent = (next: Omit<SessionIntent, 'nonce'>) => {
    nonce.current += 1
    setIntent({ ...next, nonce: nonce.current })
    setView('session')
  }

  /* ----- Ctrl+K / Ctrl+P: command palette ----- */

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && (event.key === 'k' || event.key === 'p')) {
        event.preventDefault()
        setPaletteOpen((open) => !open)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const paletteItems = useMemo<PickItem[]>(() => {
    const items: PickItem[] = []

    for (const session of sessions) {
      const project = projectFor(session, projects)
      items.push({
        id: 'session:' + session.id,
        label: `${session.title} ${session.directory ?? ''}`,
        title: session.title || 'Untitled',
        description: project?.name || session.directory,
        group: 'Sessions',
        icon: <span className="osb-badge">{letterOf(project?.name || session.title)}</span>,
        onSelect: () => {
          setPaletteOpen(false)
          openSession(session.id)
        },
      })
    }

    // Plugin commands without a slash name are still reachable here, by title.
    for (const command of plugins.commands) {
      if (command.slash) continue
      items.push({
        id: `plugin:${command.pluginId}:${command.id}`,
        label: `${command.title} ${command.pluginName} ${command.description ?? ''}`,
        title: command.title,
        description: command.pluginName,
        group: 'Plugin commands',
        onSelect: () => {
          setPaletteOpen(false)
          plugins.runCommand(command.pluginId, command.id)
        },
      })
    }

    const hasSession = !!selectedSession
    for (const command of buildCommands(catalog?.commands, plugins.commands)) {
      const blocked = command.needsSession && !hasSession
      items.push({
        id: 'command:' + command.name,
        label: `${command.name} ${command.description}`,
        title: <strong className="osb-slash-name">/{command.name}</strong>,
        description: blocked ? 'Open a session first' : command.description,
        group: 'Commands',
        disabled: blocked,
        right: command.shortcut ? <kbd className="osb-kbd">{command.shortcut}</kbd> : undefined,
        onSelect: () => {
          setPaletteOpen(false)
          runCommandFromPalette(command)
        },
      })
    }

    return items
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessions, projects, catalog, selectedSession, plugins.commands])

  function runCommandFromPalette(command: SlashCommand) {
    if (command.plugin) {
      plugins.runCommand(command.plugin.pluginId, command.plugin.commandId)
      return
    }
    if (command.scope === 'global') {
      runGlobal(command.name, '')
      return
    }
    const immediate = command.arg === 'none' || (command.arg === 'optional' && !command.hint)
    if (immediate) {
      sendIntent({ kind: 'run', name: command.name, text: '' })
    } else {
      sendIntent({ kind: 'prefill', name: command.name, text: `/${command.name} ` })
    }
  }

  const tabItems = tabs.map((tab) => {
    const live = tab.clientId === selectedClient ? sessions.find((s) => s.id === tab.id) : undefined
    return { ...tab, title: live ? live.title || 'Untitled' : tab.title }
  })

  const selectedTab = tabs.find((tab) => tab.id === selectedSession)

  const mobileTitle =
    view === 'session' ? activeSession?.title || selectedTab?.title || 'Session' : VIEW_TITLES[view]

  return (
    <div className="osb-shell">
      <header className="osb-topbar">
        <div className="osb-topbar-left">
          <button
            type="button"
            className="osb-iconbtn osb-nav-toggle"
            title="Toggle sidebar"
            aria-label="Toggle sidebar"
            aria-expanded={navOpen}
            onClick={() => setNavOpen((open) => !open)}
          >
            <LuPanelLeft {...ICON} />
          </button>
          <IconBtn
            label="Home"
            className="osb-desk"
            active={view === 'home'}
            onClick={() => go('home')}
          >
            <LuHouse {...ICON} />
          </IconBtn>
          <IconBtn label="Search sessions" className="osb-desk" onClick={focusSearch}>
            <LuSearch {...ICON} />
          </IconBtn>
        </div>

        <div className="osb-topbar-title">{mobileTitle}</div>

        <div className="osb-tabs" role="tablist">
          {tabItems.map((tab) => {
            const active = view === 'session' && tab.id === selectedSession
            const entry = tab.clientId === selectedClient ? props.sessionStatus?.[tab.id] : undefined
            return (
              <div key={tab.id} className={'osb-tab' + (active ? ' is-active' : '')}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className="osb-tab-main"
                  onClick={() => openTab(tab)}
                  title={tab.title}
                >
                  <span className="osb-badge">{tab.letter}</span>
                  <span className="osb-ellipsis">{tab.title}</span>
                  <SessionBadge entry={entry} compact />
                </button>
                <button
                  type="button"
                  className="osb-tab-close"
                  title="Close tab"
                  aria-label={`Close ${tab.title}`}
                  onClick={() => closeTab(tab.id)}
                >
                  <LuX {...ICON_SMALL} />
                </button>
              </div>
            )
          })}
          <button
            type="button"
            className="osb-tab-new"
            title={client?.online ? 'New session' : 'New session (client offline)'}
            aria-label="New session"
            disabled={busy || !client?.online}
            onClick={() => {
              setView('home')
              createSession('')
            }}
          >
            <LuPlus {...ICON} />
          </button>
        </div>

        <div className="osb-topbar-right">
          <LiveIndicator connection={props.liveConnection} capable={props.liveCapable} />
          <PluginSlot name="titlebar.end" className="osb-pl-titlebar" />
          {busy ? <span className="osb-busy">Working…</span> : null}
          <span className="osb-email osb-desk" title={email}>
            {email}
          </span>
          <Btn
            variant="ghost"
            className="osb-desk"
            icon={<LuRefreshCw {...ICON_SMALL} />}
            collapseLabel
            onClick={onRefresh}
            disabled={busy}
          >
            Refresh
          </Btn>
          <Btn
            variant="ghost"
            className="osb-desk"
            icon={<LuLogOut {...ICON_SMALL} />}
            collapseLabel
            onClick={onLogout}
          >
            Sign out
          </Btn>
          <button
            type="button"
            className="osb-iconbtn osb-mobile-only"
            title="Search and commands"
            aria-label="Search and commands"
            onClick={() => setPaletteOpen(true)}
          >
            <LuSearch {...ICON} />
          </button>
        </div>
      </header>

      <div className="osb-card">
        <Sidebar
          open={navOpen}
          view={view}
          clients={clients}
          projects={projects}
          selectedClient={selectedClient}
          projectId={projectId}
          onAddProject={props.onAddProject}
          deviceCount={devices.length}
          email={email}
          busy={busy}
          onRefresh={onRefresh}
          onLogout={onLogout}
          onPickClient={(id) => {
            onSelectClient(id)
            setProjectId('')
            go('home')
          }}
          onPickProject={(id) => {
            setProjectId(id)
            go('home')
          }}
          onNavigate={go}
        />
        {navOpen ? (
          <button
            type="button"
            className="osb-scrim"
            aria-label="Close sidebar"
            onClick={() => setNavOpen(false)}
          />
        ) : null}

        <main className="osb-main">
          {error || notice ? (
            <div className="osb-notices">
              {error ? <Notice tone="error">{error}</Notice> : null}
              {notice ? (
                <Notice key={notice} tone="success" fade>
                  {notice}
                </Notice>
              ) : null}
            </div>
          ) : null}

          {view === 'home' ? (
            <HomePage
              {...props}
              query={query}
              onQuery={setQuery}
              searchRef={searchRef}
              projectId={projectId}
              onClearProject={() => setProjectId('')}
              onOpenSession={openSession}
              onNewSession={createSession}
            />
          ) : null}
          {view === 'session' ? (
            <SessionPage
              {...props}
              fallbackTitle={selectedTab?.title ?? ''}
              intent={intent}
              onIntentHandled={() => setIntent(null)}
              onGlobalCommand={runGlobal}
              onOpenSession={openSession}
              onDeleted={() => {
                closeTab(selectedSession)
                setView('home')
              }}
            />
          ) : null}
          {view === 'settings' ? <SettingsPage {...props} /> : null}
          {view === 'devices' ? <DevicesPage {...props} /> : null}
          {view === 'sandboxes' ? <SandboxesPage {...props} /> : null}
          {view === 'plugins' ? (
            <PluginsPage clientName={client?.name ?? ''} online={!!client?.online} />
          ) : null}
          {view === 'connect' ? (
            <Page
              title="Connect a client"
              hint="Enroll another machine that runs OpenCode with the plugin."
            >
              <ConnectGuide publicUrl={props.publicUrl} />
            </Page>
          ) : null}
        </main>
      </div>

      <PluginDialog />

      {paletteOpen ? (
        <Picker
          title="Search sessions and commands"
          placement="center"
          items={paletteItems}
          placeholder="Search sessions and commands"
          empty="No matching sessions or commands"
          onClose={() => setPaletteOpen(false)}
        />
      ) : null}

      {permissions.length + forms.length > 0 && view !== 'session' ? (
        <button
          type="button"
          className="osb-ask-toast"
          onClick={() => {
            if (selectedSession) go('session')
          }}
        >
          <LuMessageSquare {...ICON_SMALL} />
          {permissions.length + forms.length} request
          {permissions.length + forms.length === 1 ? '' : 's'} waiting for you
        </button>
      ) : null}
    </div>
  )
}

/* ---------- Left column ---------- */

/** Opening an existing folder needs plugin 0.2.3; creating a new one needs 0.2.4. */
const ADD_VERSION = '0.2.3'
const CREATE_VERSION = '0.2.4'

function atLeast(version: string | null | undefined, min: string) {
  return !!version && version.localeCompare(min, undefined, { numeric: true }) >= 0
}

function AddProjectForm({
  busy,
  canCreate,
  onAdd,
  onDone,
}: {
  busy: boolean
  canCreate: boolean
  onAdd: (directory: string, create?: boolean) => Promise<AddProjectResult>
  onDone: (project: Project) => void
}) {
  const [mode, setMode] = useState<'open' | 'create'>('open')
  const [directory, setDirectory] = useState('')
  const [failure, setFailure] = useState('')
  const [working, setWorking] = useState(false)
  const creating = mode === 'create' && canCreate
  const path = directory.trim()

  const pick = (next: 'open' | 'create') => {
    setMode(next)
    setFailure('')
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!path || busy || working) return
    setWorking(true)
    setFailure('')
    const result = await onAdd(path, creating)
    setWorking(false)
    if ('error' in result) setFailure(result.error)
    else onDone(result.project)
  }

  return (
    <form className="osb-stack osb-addproject" onSubmit={(e) => void submit(e)}>
      <div className="osb-seg" role="group" aria-label="Project source">
        <button
          type="button"
          className={mode === 'open' ? 'is-on' : ''}
          aria-pressed={mode === 'open'}
          onClick={() => pick('open')}
        >
          Open existing
        </button>
        <button
          type="button"
          className={mode === 'create' ? 'is-on' : ''}
          aria-pressed={mode === 'create'}
          onClick={() => pick('create')}
        >
          Create new
        </button>
      </div>
      {mode === 'create' && !canCreate ? (
        <p className="osb-hint">
          Creating folders needs plugin v{CREATE_VERSION} or newer on this client. Update it, or
          open an existing folder.
        </p>
      ) : (
        <Field.Root invalid={!!failure}>
          <Input
            className="osb-input"
            aria-label={creating ? 'New folder path' : 'Existing folder path'}
            placeholder={creating ? 'Full path of the new folder' : 'Full path of the folder'}
            autoFocus
            value={directory}
            onChange={(e) => {
              setDirectory(e.target.value)
              setFailure('')
            }}
          />
          <Field.HelperText>
            {creating
              ? 'Made on the client, with parent folders if needed.'
              : 'The folder must already exist on the client.'}
          </Field.HelperText>
          <Field.ErrorText>{failure}</Field.ErrorText>
          <div style={{ marginTop: '8px' }}>
            <Btn type="submit" variant="outline" loading={working} disabled={busy || !path}>
              {creating ? 'Create and add' : 'Add project'}
            </Btn>
          </div>
        </Field.Root>
      )}
    </form>
  )
}

function Sidebar({
  open,
  view,
  clients,
  projects,
  selectedClient,
  projectId,
  deviceCount,
  email,
  busy,
  onRefresh,
  onLogout,
  onPickClient,
  onPickProject,
  onAddProject,
  onNavigate,
}: {
  open: boolean
  view: View
  clients: Client[]
  projects: Project[]
  selectedClient: string
  projectId: string
  deviceCount: number
  email: string
  busy: boolean
  onRefresh: () => void
  onLogout: () => void
  onPickClient: (id: string) => void
  onPickProject: (id: string) => void
  onAddProject: (directory: string, create?: boolean) => Promise<AddProjectResult>
  onNavigate: (view: View) => void
}) {
  const [projectSearch, setProjectSearch] = useState('')
  const [adding, setAdding] = useState(false)
  useEffect(() => {
    setProjectSearch('')
    setAdding(false)
  }, [selectedClient])
  const matching = projects.filter((p) =>
    `${p.name} ${p.directory}`.toLowerCase().includes(projectSearch.toLowerCase()),
  )
  return (
    <aside className={'osb-sidebar' + (open ? ' is-open' : '')}>
      <div className="osb-side-scroll">
        <PluginSlot name="sidebar.header" />
        <div className="osb-side-label">
          <span>Clients</span>
        </div>

        {clients.length === 0 ? (
          <p className="osb-side-empty">No clients yet. Use “Connect a client” below.</p>
        ) : (
          clients.map((c) => {
            const selected = c.id === selectedClient
            return (
              <div key={c.id} className="osb-side-group">
                <button
                  type="button"
                  className={'osb-side-item' + (selected && view === 'home' ? ' is-active' : '')}
                  title={c.location || c.name}
                  onClick={() => onPickClient(c.id)}
                >
                  <StatusDot on={c.online} />
                  <span className="osb-ellipsis">{c.name || shortId(c.id)}</span>
                  {c.online ? <ClientLiveSummary clientId={c.id} /> : null}
                </button>

                {selected ? (
                  <div className="osb-side-projects">
                    <div className="osb-side-label osb-side-label-sub">
                      <span>Projects</span>
                      <button
                        type="button"
                        className="osb-iconbtn"
                        title="Add project"
                        aria-label="Add project"
                        disabled={!c.online || busy || !atLeast(c.plugin_version, ADD_VERSION)}
                        onClick={() => setAdding((v) => !v)}
                      >
                        <LuPlus {...ICON_SMALL} />
                      </button>
                    </div>
                    {c.online && (
                      <input
                        className="osb-input"
                        aria-label="Search projects"
                        placeholder="Search projects"
                        value={projectSearch}
                        onChange={(e) => setProjectSearch(e.target.value)}
                      />
                    )}
                    {adding && c.online && (
                      <AddProjectForm
                        busy={busy}
                        canCreate={atLeast(c.plugin_version, CREATE_VERSION)}
                        onAdd={onAddProject}
                        onDone={(project) => {
                          setAdding(false)
                          onPickProject(project.id)
                        }}
                      />
                    )}
                    {!c.online ? (
                      <p className="osb-side-empty">Not available while offline.</p>
                    ) : projects.length === 0 ? (
                      <p className="osb-side-empty">No projects reported.</p>
                    ) : (
                      <>
                        <button
                          type="button"
                          className={
                            'osb-side-item osb-side-item-sub' + (!projectId ? ' is-current' : '')
                          }
                          onClick={() => onPickProject('')}
                        >
                          <LuFolder {...ICON_SMALL} />
                          <span className="osb-ellipsis">All sessions</span>
                        </button>
                        {matching.map((p) => (
                          <button
                            key={p.id}
                            type="button"
                            title={p.directory}
                            className={
                              'osb-side-item osb-side-item-sub' +
                              (p.id === projectId ? ' is-current' : '')
                            }
                            onClick={() => onPickProject(p.id)}
                          >
                            <span className="osb-badge">{letterOf(p.name || p.directory)}</span>
                            <span className="osb-ellipsis">{p.name || p.directory}</span>
                          </button>
                        ))}
                      </>
                    )}
                  </div>
                ) : null}
              </div>
            )
          })
        )}

        <div className="osb-side-divider" />

        <button
          type="button"
          className={'osb-side-item' + (view === 'devices' ? ' is-active' : '')}
          onClick={() => onNavigate('devices')}
        >
          <LuBell {...ICON} />
          <span className="osb-ellipsis">Devices</span>
          {deviceCount ? <Count value={deviceCount} tone="alert" /> : null}
        </button>
        <button
          type="button"
          className={'osb-side-item' + (view === 'settings' ? ' is-active' : '')}
          onClick={() => onNavigate('settings')}
        >
          <LuSettings {...ICON} />
          <span className="osb-ellipsis">Settings sync</span>
        </button>
        <button
          type="button"
          className={'osb-side-item' + (view === 'sandboxes' ? ' is-active' : '')}
          onClick={() => onNavigate('sandboxes')}
        >
          <LuBox {...ICON} />
          <span className="osb-ellipsis">Sandboxes</span>
        </button>
        <button
          type="button"
          className={'osb-side-item' + (view === 'plugins' ? ' is-active' : '')}
          onClick={() => onNavigate('plugins')}
        >
          <LuPuzzle {...ICON} />
          <span className="osb-ellipsis">Plugins</span>
        </button>
        <button
          type="button"
          className={'osb-side-item' + (view === 'connect' ? ' is-active' : '')}
          onClick={() => onNavigate('connect')}
        >
          <LuPlug {...ICON} />
          <span className="osb-ellipsis">Connect a client</span>
        </button>

        <PluginSlot name="sidebar.section" />
      </div>

      <PluginSlot name="sidebar.footer" className="osb-pl-sidebar-footer" />

      <div className="osb-side-foot">
        <span className="osb-side-email osb-ellipsis" title={email}>
          {email}
        </span>
        <div className="osb-side-foot-actions">
          <Btn
            variant="ghost"
            icon={<LuRefreshCw {...ICON_SMALL} />}
            onClick={onRefresh}
            disabled={busy}
          >
            Refresh
          </Btn>
          <Btn variant="ghost" icon={<LuLogOut {...ICON_SMALL} />} onClick={onLogout}>
            Sign out
          </Btn>
        </div>
      </div>
    </aside>
  )
}
