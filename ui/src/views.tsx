import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { Field, Input } from '@chakra-ui/react'
import { Link, useLocation, useNavigate } from 'react-router'
import { parseRoute, routePath, type View } from './routes'
import {
  LuMonitorSmartphone,
  LuChevronDown,
  LuEllipsis,
  LuBraces,
  LuWrench,
  LuSquarePen,
  LuBox,
  LuFolder,
  LuHouse,
  LuLogOut,
  LuMessageSquare,
  LuPanelLeft,
  LuPlug,
  LuPuzzle,
  LuRefreshCw,
  LuSearch,
  LuSettings,
  LuX,
} from 'react-icons/lu'
import { buildCommands, type SlashCommand } from './commands'
import { letterOf, projectFor, shortId, timeAgo } from './format'
import { ConnectGuide, HomePage, SandboxesPage, SettingsPage } from './pages'
import { OpenCodeApps } from './OpenCodeApps'
import { usePlugins } from './plugins/PluginHost'
import { PluginDialog, PluginSlot, PluginsPage } from './plugins/PluginViews'
import { SessionPage, type SessionIntent } from './Session'
import { RawEvents } from './RawEvents'
import { ArchivedSessions } from './ArchivedSessions'
import { ImportSession } from './ImportSession'
import { ApiConsolePage, type ApiConsoleProps } from './ApiConsole'
import { WorkspaceTools } from './WorkspaceTools'
import { ClientLiveSummary, LiveIndicator, SessionBadge } from './LiveBadges'
import { useSessionMenu, type MenuSession } from './SessionMenu'
import type {
  AddProjectResult,
  Client,
  LoginViewProps,
  ManagerViewProps,
  Project,
  Session,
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


/** An opened session, pinned at the top of the sidebar's Recent list until it is closed. */
type Tab = { id: string; clientId: string; title: string; where: string }

/** Project name, or the last folder of the session's directory. */
function folderOf(session: Session | undefined, projects: Project[]) {
  if (!session) return ''
  const project = projectFor(session, projects)
  const dir = project?.directory || session.directory || ''
  return project?.name || dir.split(/[\\/]/).filter(Boolean).pop() || ''
}

const VIEW_TITLES: Record<Exclude<View, 'session'>, string> = {
  home: 'Sessions',
  archives: 'Archived sessions',
  import: 'Import session',
  apps: 'OpenCode apps',
  settings: 'Settings sync',
  sandboxes: 'Sandboxes',
  connect: 'Connect a client',
  plugins: 'Plugins',
  api: 'OpenCode API',
  workspace: 'Workspace',
}

export function ManagerView(props: ManagerViewProps) {
  const {
    email,
    busy,
    error,
    notice,
    clients,
    projects,
    sessions,
    permissions,
    forms,
    catalog,
    selectedClient,
    selectedSession,
    onLogout,
    onRefresh,
    onSelectClient,
    onSelectSession,
    onReload,
    onNavigate,
  } = props

  const plugins = usePlugins()
  // The address is the page: /c/<client>/s/<session>, /devices, ... (routes.ts).
  const location = useLocation()
  // useNavigate() changes identity with the path; effects must not re-run because of that.
  const routerNavigate = useNavigate()
  const navigateRef = useRef(routerNavigate)
  navigateRef.current = routerNavigate
  const navigate = useCallback((to: string, options?: { replace?: boolean }) => navigateRef.current(to, options), [])
  const route = useMemo(() => parseRoute(location.pathname), [location.pathname])
  const view: View = route?.view ?? 'home'
  const selection = useRef({ client: selectedClient, session: selectedSession })
  selection.current = { client: selectedClient, session: selectedSession }
  /** Opens a page for the current client (and session); `replace` keeps history clean. */
  const setView = useCallback(
    (next: View, options: { client?: string; session?: string; replace?: boolean } = {}) => {
      const client = options.client ?? selection.current.client
      const session = next === 'session' ? (options.session ?? selection.current.session) : ''
      const path = routePath(next, client, session)
      if (path !== window.location.pathname) navigate(path, { replace: options.replace })
    },
    [navigate],
  )
  const [rawEventsClient, setRawEventsClient] = useState('')
  const [navOpen, setNavOpen] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [projectId, setProjectId] = useState('')
  const [workspaceProjectId, setWorkspaceProjectId] = useState('')
  const [workspacePicker, setWorkspacePicker] = useState(false)
  const query = props.sessionQuery
  const setQuery = props.onSearchSessions
  const [tabs, setTabs] = useState<Tab[]>([])
  const [intent, setIntent] = useState<SessionIntent | null>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const openAfterCreate = useRef(false)
  const nonce = useRef(0)

  const client = clients.find((c) => c.id === selectedClient)
  const activeSession = sessions.find((s) => s.id === selectedSession)
  const workspaceProject = projects.find((p) => p.id === workspaceProjectId) ?? projects[0]
  const canOpenRawEvents = !!props.terminalToken && !!client?.online && atLeast(client.plugin_version, '0.2.104')
  const workspaceOnline = !!client?.online && atLeast(client.plugin_version, '0.2.100')
  const { clientRpc } = props
  const canBrowseArchives = !!client?.online && atLeast(client.plugin_version, '0.2.104') && !!clientRpc
  const canImport = canBrowseArchives && !!props.onImportSession
  const apiCall = useCallback<ApiConsoleProps['call']>(
    (request) => clientRpc!('api.request', request),
    [clientRpc],
  )
  const apiSpec = useCallback<ApiConsoleProps['spec']>(() => clientRpc!('api.spec'), [clientRpc])

  // Unknown paths go home.
  useEffect(() => {
    if (!route) navigate('/', { replace: true })
  }, [route, navigate])

  // The address picks the client and session (links, reload, back and forward).
  useEffect(() => {
    if (!route) return
    if (route.clientId && route.clientId !== selection.current.client) {
      onSelectClient(route.clientId)
      selection.current.client = route.clientId
    }
    if (route.view === 'session' && route.sessionId && route.sessionId !== selection.current.session) {
      setComposeKey((key) => key + 1)
      onSelectSession(route.sessionId)
    }
    if (route.view === 'session' && route.draft) {
      if (selection.current.session) onSelectSession('')
      setDraftDir((dir) => dir ?? defaultDraftDir())
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route])

  // Pages of a client show it in the address (/ becomes /c/<client> once one is picked).
  useEffect(() => {
    if (!route || !selectedClient || route.clientId === selectedClient) return
    if (route.clientId) return // the address wins; the effect above switches the client
    if (['apps', 'settings', 'sandboxes', 'connect'].includes(route.view)) return
    setView(route.view, { replace: true })
  }, [route, selectedClient, setView])

  // A session page whose session was opened from inside the app (a new session, a
  // subagent) gets its id in the address.
  // Only a change of selection counts: on Back/Forward the address changes first.
  const lastSession = useRef(selectedSession)
  useEffect(() => {
    const changed = lastSession.current !== selectedSession
    lastSession.current = selectedSession
    if (!changed || view !== 'session' || !selectedSession || route?.sessionId === selectedSession) return
    setView('session', { session: selectedSession, replace: !!route?.draft })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedSession])

  // GUI plugins follow the route (page, project, session).
  const pluginNavigateRef = useRef(onNavigate)
  pluginNavigateRef.current = onNavigate
  useEffect(() => {
    pluginNavigateRef.current?.(view, projectId)
  }, [view, projectId])

  // Always keep one client selected so the left column and home page have something to show.
  useEffect(() => {
    if (clients.length > 0 && !clients.some((c) => c.id === selectedClient)) {
      onSelectClient(clients[0].id)
      // A link to a client that no longer exists opens the first one instead.
      if (route?.clientId) setView(route.view === 'session' ? 'home' : route.view, { client: clients[0].id, replace: true })
    }
  }, [clients, selectedClient, onSelectClient, route, setView])

  useEffect(() => {
    setProjectId('')
    setWorkspaceProjectId('')
    setWorkspacePicker(false)
    setRawEventsClient('')
  }, [selectedClient])

  /* ----- tabs and navigation ----- */

  const trackSession = (id: string) => {
    const session = sessions.find((s) => s.id === id)
    setTabs((current) => {
      if (current.some((tab) => tab.clientId === selectedClient && tab.id === id)) return current
      return [
        ...current,
        {
          id,
          clientId: selectedClient,
          title: session?.title || 'Untitled',
          where: folderOf(session, projects),
        },
      ]
    })
    setView('session', { session: id })
  }

  const openSession = (id: string) => {
    if (id !== selectedSession) setComposeKey((key) => key + 1)
    onSelectSession(id)
    trackSession(id)
    setNavOpen(false)
  }

  // Sessions outside the list (subagents) get their title once their details load.
  const openInfo = props.sessionInfo
  useEffect(() => {
    if (!openInfo?.id) return
    setTabs((current) => {
      let changed = false
      const next = current.map((tab) => {
        if (tab.clientId !== selectedClient || tab.id !== openInfo.id) return tab
        const title = openInfo.title || tab.title
        const where = folderOf(openInfo, projects) || tab.where
        if (title === tab.title && where === tab.where) return tab
        changed = true
        return { ...tab, title, where }
      })
      return changed ? next : current
    })
  }, [openInfo?.id, openInfo?.title, openInfo?.directory, selectedClient, projects])

  // A session created from this UI becomes the selected one a moment later; open it as a tab.
  useEffect(() => {
    if (!openAfterCreate.current || !selectedSession) return
    openAfterCreate.current = false
    trackSession(selectedSession)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedSession])

  /** New session = a draft. Nothing is created until the first message is sent. */
  const [draftDir, setDraftDir] = useState<string | null>(null)
  // Keep a failed first prompt in the composer when its draft becomes a real session.
  const [composeKey, setComposeKey] = useState(0)
  const defaultDraftDir = () => {
    const filtered = projects.find((p) => p.id === projectId)?.directory
    if (filtered) return filtered
    const latest = [...sessions].sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0))[0]
    return latest?.directory || projects[0]?.directory || client?.location || ''
  }
  const startDraft = (directory?: string) => {
    setComposeKey((key) => key + 1)
    setDraftDir(directory ?? defaultDraftDir())
    onSelectSession('')
    setView('session', { session: '' })
    setNavOpen(false)
  }
  const createSession = (_title: string) => startDraft()
  const createAndPrompt: ManagerViewProps['onCreateAndPrompt'] = async (directory, text, extra) => {
    openAfterCreate.current = true
    const result = await props.onCreateAndPrompt(directory, text, extra)
    if (result.id) setDraftDir(null)
    else openAfterCreate.current = false
    return result
  }
  // Any real session leaves draft mode.
  useEffect(() => {
    if (selectedSession) setDraftDir(null)
  }, [selectedSession])
  const drafting = view === 'session' && !selectedSession && draftDir !== null

  const openTab = (tab: Tab) => {
    if (tab.clientId !== selectedClient) onSelectClient(tab.clientId)
    if (tab.id !== selectedSession) setComposeKey((key) => key + 1)
    onSelectSession(tab.id)
    setView('session', { client: tab.clientId, session: tab.id })
  }

  const currentSession = useRef({ clientId: selectedClient, sessionId: selectedSession, view })
  currentSession.current = { clientId: selectedClient, sessionId: selectedSession, view }
  const closeArchivedTab = (clientId: string, sessionId: string) => {
    setTabs((current) => current.filter((tab) => tab.clientId !== clientId || tab.id !== sessionId))
    const current = currentSession.current
    if (current.clientId === clientId && current.sessionId === sessionId) {
      onSelectSession('')
      if (current.view === 'session') setView('home')
    }
  }

  const closeTab = (clientId: string, id: string) => {
    setTabs((current) => current.filter((tab) => tab.clientId !== clientId || tab.id !== id))
    if (clientId === selectedClient && id === selectedSession && view === 'session') setView('home')
  }

  const sessionMenu = useSessionMenu({
    clients,
    projects,
    selectedClient,
    onSessionDelete: props.onSessionDelete,
    onSessionArchive: props.onSessionArchive,
    onSessionMove: props.onSessionMove,
    onSessionTransfer: props.onSessionTransfer,
    onClientProjects: props.onClientProjects,
    onClientRpc: props.onClientRpc,
    onOpen: (session) => {
      openTab({ id: session.id, clientId: session.clientId, title: session.title, where: '' })
      setNavOpen(false)
    },
    onGone: (session) => closeArchivedTab(session.clientId, session.id),
    onMoved: (session, to, id) => {
      // Keep the moved session's tab, now on its new client.
      setTabs((current) =>
        current.map((tab) =>
          tab.clientId === session.clientId && tab.id === session.id ? { ...tab, clientId: to, id } : tab,
        ),
      )
      const current = currentSession.current
      if (current.clientId === session.clientId && current.sessionId === session.id && current.view === 'session') {
        openTab({ id, clientId: to, title: session.title, where: '' })
      }
    },
  })

  const focusSearch = () => {
    setView('home')
    setNavOpen(false)
    window.setTimeout(() => searchRef.current?.focus(), 0)
  }

  const go = (next: View) => {
    setRawEventsClient('')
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
      if (event.defaultPrevented || (event.target instanceof Element && event.target.closest('.osb-terminal-panel'))) return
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
  }, [sessions, projects, catalog, selectedSession, plugins.commands, client?.plugin_version])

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

  const selectedTab = tabs.find((tab) => tab.clientId === selectedClient && tab.id === selectedSession)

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

        <div className="osb-topbar-right">
          <LiveIndicator connection={props.liveConnection} capable={props.liveCapable} />
          <PluginSlot name="titlebar.end" className="osb-pl-titlebar" />
          {busy ? <span className="osb-busy">Workingâ€¦</span> : null}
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
          sessions={sessions}
          projects={projects}
          selectedClient={selectedClient}
          selectedSession={selectedSession}
          sessionStatus={props.sessionStatus}
          tabs={tabs}
          onOpenTab={(tab) => {
            openTab(tab)
            setNavOpen(false)
          }}
          onCloseTab={(tab) => closeTab(tab.clientId, tab.id)}
          bindSession={sessionMenu.bind}
          email={email}
          busy={busy}
          onRefresh={onRefresh}
          onLogout={onLogout}
          onPickClient={(id) => {
            onSelectClient(id)
            setProjectId('')
            setRawEventsClient('')
            setView('home', { client: id })
            setNavOpen(false)
          }}
          onNewSession={() => startDraft()}
          onNavigate={go}
        />
        {sessionMenu.element}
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
              {error ? (
                <Notice tone="error" onClose={props.onDismissError}>
                  {error}
                </Notice>
              ) : null}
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
              bindSession={sessionMenu.bind}
              onNewSession={createSession}
              onOpenArchives={canBrowseArchives ? () => go('archives') : undefined}
              onOpenImport={canImport ? () => go('import') : undefined}
            />
          ) : null}
          {view === 'import' ? (
            canImport && props.onImportSession ? (
              <ImportSession key={selectedClient} clientName={client?.name ?? ''} projects={projects}
                defaultDirectory={projects.find((project) => project.id === projectId)?.directory ?? client?.location ?? ''}
                onImport={props.onImportSession} onBack={() => go('home')}
                onImported={() => { setProjectId(''); go('home') }} />
            ) : (
              <Page title="Import session">
                <p className="osb-muted">Select an online OpenCode client to import a session.</p>
                <Btn variant="outline" onClick={() => go('home')}>Back to sessions</Btn>
              </Page>
            )
          ) : null}
          {view === 'archives' ? (
            canBrowseArchives && clientRpc ? (
              <ArchivedSessions key={selectedClient} rpc={clientRpc}
                onRestored={props.onSessionRestored} onBack={() => go('home')} />
            ) : (
              <Page title="Archived sessions">
                <p className="osb-muted">Select an online client to view its archived sessions.</p>
                <Btn variant="outline" onClick={() => go('home')}>Back to sessions</Btn>
              </Page>
            )
          ) : null}
          {view === 'session' ? (
            <SessionPage
              key={`${selectedClient}:${composeKey}`}
              {...props}
              fallbackTitle={selectedTab?.title ?? ''}
              intent={intent}
              onIntentHandled={() => setIntent(null)}
              onGlobalCommand={runGlobal}
              onOpenSession={openSession}
              onMoveDialog={(kind) =>
                sessionMenu.start(kind, {
                  id: selectedSession,
                  clientId: selectedClient,
                  title: activeSession?.title || props.sessionInfo?.title || selectedTab?.title || '',
                  directory: activeSession?.directory ?? props.sessionInfo?.directory,
                })
              }
              canMoveToClient={sessionMenu.canMoveToClient(selectedClient)}
              onCreateAndPrompt={createAndPrompt}
              draft={
                drafting
                  ? {
                      directory: draftDir ?? '',
                      projects,
                      canPickDirectory: atLeast(client?.plugin_version, '0.2.3'),
                      canAdd: !!client?.online && atLeast(client?.plugin_version, ADD_VERSION),
                      canCreate: atLeast(client?.plugin_version, CREATE_VERSION),
                      onDirectory: setDraftDir,
                      onAddProject: props.onAddProject,
                      rpc: props.clientRpc,
                      canBrowse:
                        !!client?.online && !!props.clientRpc && atLeast(client?.plugin_version, BROWSE_VERSION),
                      clientName: client ? client.name || shortId(client.id) : undefined,
                    }
                  : null
              }
              onArchived={closeArchivedTab}
              onDeleted={() => {
                closeTab(selectedClient, selectedSession)
                setView('home')
              }}
            />
          ) : null}
          {view === 'settings' ? <SettingsPage {...props} /> : null}
          {view === 'apps' ? (
            <div className="osb-scroll">
              <div className="osb-page">
                <OpenCodeApps api={props.syncApi} />
              </div>
            </div>
          ) : null}
          {view === 'sandboxes' ? <SandboxesPage {...props} /> : null}
          {view === 'workspace' ? (
            <Page title="Workspace" hint={client?.name}>
              {!workspaceOnline || !props.clientRpc ? (
                <p className="osb-muted">Select an online client with plugin 0.2.100 or newer.</p>
              ) : (
                <>
                  {projects.length ? (
                    <div className="osb-anchor osb-workspace-project">
                      <Btn variant="outline" onClick={() => setWorkspacePicker((open) => !open)}>
                        {workspaceProject?.name ?? 'Choose project'}
                      </Btn>
                      {workspacePicker ? (
                        <Picker
                          title="Choose project"
                          placement="dropdown"
                          onClose={() => setWorkspacePicker(false)}
                          items={projects.map((project) => ({
                            id: project.id,
                            label: `${project.name} ${project.directory}`,
                            title: project.name,
                            description: project.directory,
                            onSelect: () => {
                              setWorkspaceProjectId(project.id)
                              setWorkspacePicker(false)
                            },
                          }))}
                        />
                      ) : null}
                    </div>
                  ) : null}
                  <WorkspaceTools
                    key={`${client?.id}:${workspaceProject?.id ?? ''}`}
                    rpc={props.clientRpc}
                    directory={workspaceProject?.directory ?? client?.location}
                    projectID={workspaceProject?.id}
                  />
                </>
              )}
            </Page>
          ) : null}
          {view === 'api' ? (
            client && rawEventsClient === client.id && props.terminalToken ? (
              <RawEvents key={client.id} clientID={client.id} token={props.terminalToken}
                onClose={() => setRawEventsClient('')} />
            ) : props.clientRpc && client ? (
              <ApiConsolePage
                key={client.id}
                online={!!client.online && atLeast(client.plugin_version, '0.2.100')}
                directories={projects.map((p) => ({ name: p.name, directory: p.directory }))}
                call={apiCall}
                spec={apiSpec}
                onOpenEvents={canOpenRawEvents ? () => setRawEventsClient(client.id) : undefined}
              />
            ) : (
              <Page title="OpenCode API" hint="Select an online client first.">
                {null}
              </Page>
            )
          ) : null}
          {view === 'plugins' ? (
            <PluginsPage clientName={client?.name ?? ''} online={!!client?.online} />
          ) : null}
          {view === 'connect' ? (
            <Page
              title="Connect a client"
              hint="Enroll another machine that runs OpenCode with the plugin."
            >
              <ConnectGuide publicUrl={props.publicUrl} api={props.syncApi} />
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
/** The Open project dialog (folder explorer, New folder) needs `fs.dirs` / `fs.mkdir` from 0.2.110. */
const BROWSE_VERSION = '0.2.110'

function atLeast(version: string | null | undefined, min: string) {
  return !!version && version.localeCompare(min, undefined, { numeric: true }) >= 0
}

export function AddProjectForm({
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

/** A sidebar page link: a real link (new tab, copy address) that opens in place on a plain click. */
/**
 * Manager pages, most used first. The first three always show; the rest fold
 * under "More" (kept open across reloads, and open while one of them is shown).
 */
const NAV: { view: View; label: string; icon: React.ReactNode }[] = [
  { view: 'sandboxes', label: 'Sandboxes', icon: <LuBox {...ICON} /> },
  { view: 'workspace', label: 'Workspace', icon: <LuWrench {...ICON} /> },
  { view: 'settings', label: 'Settings sync', icon: <LuSettings {...ICON} /> },
  { view: 'apps', label: 'OpenCode apps', icon: <LuMonitorSmartphone {...ICON} /> },
  { view: 'connect', label: 'Connect a client', icon: <LuPlug {...ICON} /> },
  { view: 'plugins', label: 'Plugins', icon: <LuPuzzle {...ICON} /> },
  { view: 'api', label: 'OpenCode API', icon: <LuBraces {...ICON} /> },
]
const NAV_SHOWN = 3
const NAV_MORE_KEY = 'osb.nav.more'

function SideNav({ view, clientId, onNavigate }: { view: View; clientId: string; onNavigate: (view: View) => void }) {
  const [open, setOpen] = useState(() => localStorage.getItem(NAV_MORE_KEY) === '1')
  const hiddenActive = NAV.slice(NAV_SHOWN).some((item) => item.view === view)
  const expanded = open || hiddenActive
  const toggle = () => {
    const next = !expanded
    setOpen(next)
    localStorage.setItem(NAV_MORE_KEY, next ? '1' : '0')
  }
  const item = (entry: (typeof NAV)[number]) => (
    <NavItem key={entry.view} view={entry.view} current={view} clientId={clientId} onNavigate={onNavigate}>
      {entry.icon}
      <span className="osb-ellipsis">{entry.label}</span>
    </NavItem>
  )
  return (
    <nav className="osb-side-nav" aria-label="Manager">
      {NAV.slice(0, NAV_SHOWN).map(item)}
      {expanded ? (
        <div id="osb-side-more" className="osb-side-group">
          {NAV.slice(NAV_SHOWN).map(item)}
        </div>
      ) : null}
      <button
        type="button"
        className="osb-side-item osb-side-more"
        aria-expanded={expanded}
        aria-controls="osb-side-more"
        disabled={hiddenActive}
        onClick={toggle}
      >
        <LuEllipsis {...ICON} />
        <span className="osb-ellipsis">{expanded ? 'Less' : 'More…'}</span>
        <LuChevronDown {...ICON_SMALL} className={'osb-ico osb-side-more-chev' + (expanded ? ' is-open' : '')} />
      </button>
      <div className="osb-side-divider" />
    </nav>
  )
}

function NavItem({
  view,
  current,
  clientId,
  onNavigate,
  className = '',
  children,
}: {
  view: View
  current: View
  clientId: string
  onNavigate: (view: View) => void
  className?: string
  children: React.ReactNode
}) {
  return (
    <Link
      to={routePath(view, clientId)}
      className={'osb-side-item ' + className + (current === view ? ' is-active' : '')}
      aria-current={current === view ? 'page' : undefined}
      onClick={(event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
        event.preventDefault()
        onNavigate(view)
      }}
    >
      {children}
    </Link>
  )
}

function Sidebar({
  open,
  view,
  clients,
  sessions,
  projects,
  selectedClient,
  selectedSession,
  sessionStatus,
  tabs,
  onOpenTab,
  onCloseTab,
  email,
  busy,
  onRefresh,
  onLogout,
  onPickClient,
  onNewSession,
  onNavigate,
  bindSession,
}: {
  open: boolean
  view: View
  clients: Client[]
  sessions: Session[]
  projects: Project[]
  selectedClient: string
  selectedSession: string
  sessionStatus?: ManagerViewProps['sessionStatus']
  tabs: Tab[]
  onOpenTab: (tab: Tab) => void
  onCloseTab: (tab: Tab) => void
  email: string
  busy: boolean
  onRefresh: () => void
  onLogout: () => void
  onPickClient: (id: string) => void
  onNewSession: () => void
  onNavigate: (view: View) => void
  /** Right-click / hold menu props for a session row. */
  bindSession: (session: MenuSession) => Record<string, unknown>
}) {
  const client = clients.find((c) => c.id === selectedClient)
  const clientName = (id: string) => {
    const owner = clients.find((c) => c.id === id)
    return owner?.name || shortId(id)
  }
  // Only opened sessions, in the order they were opened, like tabs. Everything else is under
  // "All sessions".
  const row = (
    key: string,
    item: { id: string; title: string; where: string; owner: string; updated?: number },
    current: boolean,
    entry: ReturnType<typeof statusOf>,
    onOpen: () => void,
    onClose?: () => void,
    directory?: string,
    menu?: Record<string, unknown>,
  ) => (
    <li key={key} className={'osb-recent-item' + (onClose ? ' is-pinned' : '')}>
      <button
        type="button"
        {...menu}
        className={'osb-recent-row osb-hold' + (current ? ' is-current' : '')}
        title={directory ? `${item.title}\n${directory}` : item.title}
        aria-current={current ? 'page' : undefined}
        onClick={onOpen}
      >
        <span className="osb-recent-top">
          <span className="osb-recent-title osb-ellipsis">{item.title || 'Untitled'}</span>
          <SessionBadge entry={entry} compact />
        </span>
        <span className="osb-recent-meta">
          <span className="osb-ellipsis">
            {item.owner}
            {item.where ? ` / ${item.where}` : ''}
          </span>
          {item.updated ? <span className="osb-recent-time">{timeAgo(item.updated)}</span> : null}
        </span>
      </button>
      {onClose ? (
        <button
          type="button"
          className="osb-recent-close"
          title="Close"
          aria-label={`Close ${item.title || 'Untitled'}`}
          onClick={onClose}
        >
          <LuX {...ICON_SMALL} />
        </button>
      ) : null}
    </li>
  )
  function statusOf(clientId: string, id: string) {
    return clientId === selectedClient ? sessionStatus?.[id] : undefined
  }
  return (
    <aside className={'osb-sidebar' + (open ? ' is-open' : '')}>
      <div className="osb-side-scroll">
        <PluginSlot name="sidebar.header" />
        <SideNav view={view} clientId={selectedClient} onNavigate={onNavigate} />
        <div className="osb-side-label">
          <span>Clients</span>
        </div>

        {clients.length === 0 ? (
          <p className="osb-side-empty">No clients yet. Use “Connect a client” above.</p>
        ) : (
          clients.map((c) => (
            <button
              key={c.id}
              type="button"
              className={'osb-side-item' + (c.id === selectedClient ? ' is-current' : '')}
              title={c.location || c.name}
              onClick={() => onPickClient(c.id)}
            >
              <StatusDot on={c.online} />
              <span className="osb-ellipsis">{c.name || shortId(c.id)}</span>
              {c.online ? <ClientLiveSummary clientId={c.id} /> : null}
            </button>
          ))
        )}

        <div className="osb-side-label osb-side-recent-label">
          <span>Recent</span>
          <button
            type="button"
            className="osb-iconbtn"
            title="New session"
            aria-label="New session"
            disabled={busy || !client?.online}
            onClick={onNewSession}
          >
            <LuSquarePen {...ICON_SMALL} />
          </button>
        </div>
        <NavItem view="home" current={view} clientId={selectedClient} onNavigate={onNavigate} className="osb-side-all">
          <LuMessageSquare {...ICON_SMALL} />
          <span className="osb-ellipsis">All sessions</span>
        </NavItem>
        {tabs.length ? (
          <ul className="osb-recent">
            {tabs.map((tab) => {
              const live =
                tab.clientId === selectedClient ? sessions.find((s) => s.id === tab.id) : undefined
              const current =
                view === 'session' && tab.clientId === selectedClient && tab.id === selectedSession
              return row(
                `tab:${tab.clientId}:${tab.id}`,
                {
                  id: tab.id,
                  title: live ? live.title : tab.title,
                  where: live ? folderOf(live, projects) || tab.where : tab.where,
                  owner: clientName(tab.clientId),
                  updated: live?.updated,
                },
                current,
                statusOf(tab.clientId, tab.id),
                () => onOpenTab(tab),
                () => onCloseTab(tab),
                live?.directory,
                bindSession({
                  id: tab.id,
                  clientId: tab.clientId,
                  title: live ? live.title : tab.title,
                  directory: live?.directory,
                }),
              )
            })}
          </ul>
        ) : null}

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
