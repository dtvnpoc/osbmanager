import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { errorMessage, HttpError, request, type Method } from './api'
import { longRpc } from './rpc'
import type { PluginBundle } from './plugins/host'
import { PluginHost, type PluginApi, type PluginListEntry } from './plugins/PluginHost'
import type { HostState, RpcReply } from './plugins/protocol'
import {
  type AddProjectResult,
  LoginView,
  ManagerView,
  SetupView,
  type Catalog,
  type Client,
  type Delivery,
  type Device,
  type FormAnswer,
  type Message,
  type PendingForm,
  type Permission,
  type Project,
  type Sandbox,
  type Session,
  type SessionInfo,
  type Settings,
} from './views'

type Decision = 'once' | 'always' | 'reject'
type SandboxAction = 'start' | 'stop' | 'delete'

const TOKEN_KEY = 'osb_session'

/** Saves JSON as a file in the browser. */
function downloadJson(name: string, data: unknown) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000)
}

/** Older plugins may leave fields out; make sure the UI always sees a string. */
function normalizeMessages(messages: Message[]): Message[] {
  return messages.map((message) => ({ ...message, text: message.text ?? '' }))
}

export default function App() {
  const [token, setToken] = useState(() => localStorage.getItem(TOKEN_KEY) ?? '')
  const [setupRequired, setSetupRequired] = useState<boolean | null>(null)
  const [email, setEmail] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const [clients, setClients] = useState<Client[]>([])
  const [settings, setSettings] = useState<Settings | null>(null)
  const [devices, setDevices] = useState<Device[]>([])
  const [sandboxes, setSandboxes] = useState<Sandbox[]>([])

  const [projects, setProjects] = useState<Project[]>([])
  const [sessions, setSessions] = useState<Session[]>([])
  const [sessionQuery, setSessionQuery] = useState('')
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [moreBusy, setMoreBusy] = useState(false)
  const loadedPages = useRef<Session[]>([])
  const searchGeneration = useRef(0)
  const [messages, setMessages] = useState<Message[]>([])
  const [permissions, setPermissions] = useState<Permission[]>([])
  const [forms, setForms] = useState<PendingForm[]>([])
  const [catalog, setCatalog] = useState<Catalog | null>(null)
  const [sessionInfo, setSessionInfo] = useState<SessionInfo | null>(null)
  const [selectedClient, setSelectedClient] = useState('')
  const [selectedSession, setSelectedSession] = useState('')
  const [catalogTick, setCatalogTick] = useState(0)
  // Which page and project filter the shell shows. Only GUI plugins read it (for their route).
  const [navigation, setNavigation] = useState<{ view: string; projectId: string }>({
    view: 'home',
    projectId: '',
  })

  const tokenRef = useRef(token)
  const clientRef = useRef(selectedClient)
  const sessionRef = useRef(selectedSession)
  const actionRef = useRef(false)

  tokenRef.current = token
  clientRef.current = selectedClient
  sessionRef.current = selectedSession

  const approvalCode = new URLSearchParams(window.location.search).get('user_code') ?? ''
  const selectedOnline = clients.some((client) => client.id === selectedClient && client.online)
  const version = clients.find((c) => c.id === selectedClient)?.plugin_version
  const extended = !!version && version.localeCompare('0.2.3', undefined, { numeric: true }) >= 0
  const directory = projects.find((p) => p.id === navigation.projectId)?.directory
  const searchKey = JSON.stringify({
    ...(sessionQuery.trim() ? { query: sessionQuery.trim() } : {}),
    ...(directory ? { directory } : {}),
  })

  const clearSession = useCallback(() => {
    localStorage.removeItem(TOKEN_KEY)
    tokenRef.current = ''
    setToken('')
    setEmail('')
    setClients([])
    setSettings(null)
    setDevices([])
    setSandboxes([])
    setProjects([])
    setSessions([])
    setMessages([])
    setPermissions([])
    setForms([])
    setCatalog(null)
    setSessionInfo(null)
    setSelectedClient('')
    setSelectedSession('')
    setNotice('')
  }, [])

  const handleError = useCallback(
    (caught: unknown, requestToken: string) => {
      if (tokenRef.current !== requestToken) {
        return
      }
      if (caught instanceof HttpError && caught.status === 401) {
        clearSession()
      }
      setError(errorMessage(caught))
    },
    [clearSession],
  )

  const api = useCallback(<T,>(path: string, method: Method = 'GET', body?: unknown) => {
    return request<T>(tokenRef.current, path, method, body)
  }, [])

  const rpc = useCallback(
    async <T,>(clientId: string, method: string, params: Record<string, unknown> = {}) => {
      const response = await api<{ result: T }>(
        `/api/clients/${encodeURIComponent(clientId)}/rpc`,
        'POST',
        { method, params },
      )
      return response.result
    },
    [api],
  )

  const refresh = useCallback(async (requestToken: string, includeSettings = false) => {
    const [nextClients, nextDevices, nextSandboxes] = await Promise.all([
      request<Client[]>(requestToken, '/api/clients'),
      request<Device[]>(requestToken, '/api/devices/pending'),
      request<Sandbox[]>(requestToken, '/api/sandboxes'),
    ])

    if (tokenRef.current !== requestToken) {
      return
    }

    setClients(nextClients)
    setDevices(nextDevices)
    setSandboxes(nextSandboxes)

    if (includeSettings) {
      const nextSettings = await request<Settings>(requestToken, '/api/sync')
      if (tokenRef.current === requestToken) {
        setSettings(nextSettings)
      }
    }
  }, [])

  useEffect(() => {
    if (token) {
      return
    }

    let active = true
    request<{ required: boolean }>('', '/api/setup')
      .then((status) => {
        if (active) {
          setSetupRequired(status.required)
        }
      })
      .catch((caught) => {
        if (active) {
          setError(errorMessage(caught))
          setSetupRequired(false)
        }
      })

    return () => {
      active = false
    }
  }, [token])

  useEffect(() => {
    if (!token) {
      return
    }

    let active = true
    let running = false

    const load = async () => {
      running = true
      try {
        const me = await request<{ email: string }>(token, '/api/me')
        if (active) {
          setEmail(me.email)
          await refresh(token, true)
        }
      } catch (caught) {
        if (active) {
          handleError(caught, token)
        }
      } finally {
        running = false
      }
    }

    const poll = () => {
      if (!active || running || actionRef.current) {
        return
      }
      running = true
      void refresh(token)
        .catch((caught) => {
          if (active) {
            handleError(caught, token)
          }
        })
        .finally(() => {
          running = false
        })
    }

    void load()
    const timer = window.setInterval(poll, 5_000)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [handleError, refresh, token])

  useEffect(() => {
    if (!token || !selectedClient || !selectedOnline) return
    let active = true
    let running = false
    let first = true
    ++searchGeneration.current
    setNextCursor(null)
    loadedPages.current = []
    const params = JSON.parse(searchKey)
    const load = async () => {
      if (running) return
      running = true
      try {
        const [nextProjects, page] = await Promise.all([
          rpc<Project[]>(selectedClient, 'projects.list'),
          extended
            ? rpc<{ sessions: Session[]; next: string | null }>(
                selectedClient,
                'sessions.search',
                params,
              )
            : rpc<Session[]>(selectedClient, 'sessions.list').then((sessions) => ({
                sessions,
                next: null,
              })),
        ])
        if (active && clientRef.current === selectedClient && tokenRef.current === token) {
          setProjects(nextProjects)
          const IDs = new Set(page.sessions.map((s) => s.id))
          setSessions([
            ...page.sessions,
            ...loadedPages.current
              .filter((s) => !IDs.has(s.id))
              .map((s) => ({ ...s, busy: false })),
          ])
          if (first) {
            setNextCursor(page.next)
            first = false
          }
        }
      } catch (caught) {
        if (active) handleError(caught, token)
      } finally {
        running = false
      }
    }
    const initial = window.setTimeout(load, 250)
    const timer = window.setInterval(load, 4000)
    return () => {
      active = false
      ++searchGeneration.current
      window.clearTimeout(initial)
      window.clearInterval(timer)
    }
  }, [handleError, rpc, selectedClient, selectedOnline, token, extended, searchKey])

  async function loadMore() {
    if (!nextCursor || moreBusy) return
    const generation = searchGeneration.current
    const client = clientRef.current
    setMoreBusy(true)
    try {
      const page = await rpc<{ sessions: Session[]; next: string | null }>(
        client,
        'sessions.search',
        { ...JSON.parse(searchKey), cursor: nextCursor },
      )
      if (generation !== searchGeneration.current || client !== clientRef.current) return
      loadedPages.current = [
        ...loadedPages.current,
        ...page.sessions.filter((s) => !loadedPages.current.some((n) => n.id === s.id)),
      ]
      setSessions((current) => [
        ...current,
        ...page.sessions.filter((s) => !current.some((n) => n.id === s.id)),
      ])
      setNextCursor(page.next)
    } catch (caught) {
      handleError(caught, tokenRef.current)
    } finally {
      setMoreBusy(false)
    }
  }

  useEffect(() => {
    if (!token || !selectedClient || !selectedSession || !selectedOnline) {
      return
    }

    let active = true
    let running = false

    const load = async () => {
      if (running) {
        return
      }
      running = true
      try {
        const params = { sessionID: selectedSession }
        const [nextMessages, nextPermissions, nextForms, nextInfo] = await Promise.all([
          rpc<Message[]>(selectedClient, 'sessions.messages', params),
          rpc<Permission[]>(selectedClient, 'permissions.list', params),
          rpc<PendingForm[]>(selectedClient, 'forms.list', params),
          rpc<SessionInfo>(selectedClient, 'sessions.get', params),
        ])
        const stillSelected =
          clientRef.current === selectedClient && sessionRef.current === selectedSession
        if (active && stillSelected && tokenRef.current === token) {
          setMessages(normalizeMessages(nextMessages))
          setPermissions(nextPermissions)
          setForms(nextForms)
          setSessionInfo(nextInfo)
        }
      } catch (caught) {
        if (active) {
          handleError(caught, token)
        }
      } finally {
        running = false
      }
    }

    void load()
    const timer = window.setInterval(load, 2_000)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [handleError, rpc, selectedClient, selectedOnline, selectedSession, token])

  // The catalog (agents, models, commands, MCP) is read once per client and again after /reload.
  useEffect(() => {
    if (!token || !selectedClient || !selectedOnline) {
      return
    }

    let active = true
    rpc<Catalog>(selectedClient, 'catalog.get')
      .then((next) => {
        if (active && clientRef.current === selectedClient && tokenRef.current === token) {
          setCatalog(next)
        }
      })
      .catch((caught) => {
        if (active) {
          handleError(caught, token)
        }
      })

    return () => {
      active = false
    }
  }, [catalogTick, handleError, rpc, selectedClient, selectedOnline, token])

  async function perform(action: () => Promise<void>, successMessage = '') {
    if (actionRef.current) {
      return
    }

    const requestToken = tokenRef.current
    actionRef.current = true
    setBusy(true)
    setError('')
    setNotice('')

    try {
      await action()
      if (tokenRef.current === requestToken) {
        setNotice(successMessage)
      }
    } catch (caught) {
      handleError(caught, requestToken)
    } finally {
      actionRef.current = false
      setBusy(false)
    }
  }

  function startSession(result: { token: string; email: string }) {
    localStorage.setItem(TOKEN_KEY, result.token)
    tokenRef.current = result.token
    setSetupRequired(false)
    setEmail(result.email)
    setToken(result.token)
  }

  function selectClient(id: string) {
    // Picking the client that is already open must not wipe its lists or catalog.
    if (id === clientRef.current) {
      return
    }
    clientRef.current = id
    sessionRef.current = ''
    setSelectedClient(id)
    setSelectedSession('')
    setSessionQuery('')
    setNextCursor(null)
    setProjects([])
    setSessions([])
    setMessages([])
    setPermissions([])
    setForms([])
    setCatalog(null)
    setSessionInfo(null)
  }

  function selectSession(id: string) {
    sessionRef.current = id
    setSelectedSession(id)
    setMessages([])
    setPermissions([])
    setForms([])
    setSessionInfo(null)
  }

  /**
   * Runs one RPC for the session that is open right now. Errors go to the normal error area.
   * Resolves to true on success so callers can keep the composer text when it failed.
   */
  async function sessionCall<T>(
    method: string,
    params: Record<string, unknown> = {},
    options: { long?: boolean; onResult?: (result: T) => void } = {},
  ): Promise<boolean> {
    const requestToken = tokenRef.current
    const clientId = clientRef.current
    const sessionID = sessionRef.current
    if (!clientId || !sessionID) {
      return false
    }

    setError('')
    try {
      const body = { sessionID, ...params }
      const result = options.long
        ? await longRpc<T>(requestToken, clientId, method, body)
        : await rpc<T>(clientId, method, body)
      if (tokenRef.current === requestToken) {
        options.onResult?.(result)
      }
      return true
    } catch (caught) {
      handleError(caught, requestToken)
      return false
    }
  }

  /** Refreshes the open session right after an action instead of waiting for the next poll. */
  async function refreshSession() {
    const requestToken = tokenRef.current
    const clientId = clientRef.current
    const sessionID = sessionRef.current
    if (!clientId || !sessionID) {
      return
    }

    try {
      const params = { sessionID }
      const [nextMessages, nextInfo, nextForms] = await Promise.all([
        rpc<Message[]>(clientId, 'sessions.messages', params),
        rpc<SessionInfo>(clientId, 'sessions.get', params),
        rpc<PendingForm[]>(clientId, 'forms.list', params),
      ])
      const stillOpen =
        tokenRef.current === requestToken &&
        clientRef.current === clientId &&
        sessionRef.current === sessionID
      if (stillOpen) {
        setMessages(normalizeMessages(nextMessages))
        setSessionInfo(nextInfo)
        setForms(nextForms)
      }
    } catch (caught) {
      handleError(caught, requestToken)
    }
  }

  async function refreshSessionList() {
    const requestToken = tokenRef.current
    const clientId = clientRef.current
    if (!clientId) {
      return
    }

    try {
      const next = extended
        ? (await rpc<{ sessions: Session[] }>(clientId, 'sessions.search', JSON.parse(searchKey)))
            .sessions
        : await rpc<Session[]>(clientId, 'sessions.list')
      if (tokenRef.current === requestToken && clientRef.current === clientId) {
        setSessions(next)
      }
    } catch (caught) {
      handleError(caught, requestToken)
    }
  }

  async function abortSession() {
    const clientId = clientRef.current
    const sessionID = sessionRef.current
    setError('')
    try {
      await rpc(clientId, 'sessions.abort', { sessionID })
      setNotice('Stop requested')
    } catch (caught) {
      handleError(caught, tokenRef.current)
    }
  }

  /* ----- GUI plugins: the only calls a plugin worker can cause ----- */

  const pluginRpc = useCallback(
    async (method: string, params: Record<string, unknown>) => {
      const clientId = clientRef.current
      if (!clientId) {
        throw new Error('No client selected')
      }
      return rpc<unknown>(clientId, method, params)
    },
    [rpc],
  )

  const pluginApi = useMemo<PluginApi>(
    () => ({
      list: async () => {
        const result = await pluginRpc('plugins.list', {})
        return Array.isArray(result) ? (result as PluginListEntry[]) : []
      },
      gui: async (id: string) => (await pluginRpc('plugins.gui', { id })) as PluginBundle,
      rpc: async (rpcID: string, method: string, input: unknown): Promise<RpcReply> => {
        try {
          const params: Record<string, unknown> = { rpcID, method }
          if (input !== undefined) {
            params.input = input
          }
          const result = (await pluginRpc('plugins.rpc', params)) as {
            ok?: boolean
            output?: unknown
            error?: string
          }
          if (result && result.ok) {
            return { ok: true, status: 200, json: { output: result.output }, text: '' }
          }
          return { ok: false, status: 400, text: '', error: result?.error ?? 'Plugin call failed' }
        } catch (caught) {
          if (caught instanceof HttpError && caught.status === 401) {
            handleError(caught, tokenRef.current)
          }
          return {
            ok: false,
            status: caught instanceof HttpError ? caught.status : 0,
            text: '',
            error: errorMessage(caught),
          }
        }
      },
    }),
    [handleError, pluginRpc],
  )

  const pluginProject = projects.find((project) => project.id === navigation.projectId)
  const pluginSession = sessions.find((session) => session.id === selectedSession)
  const pluginClient = clients.find((client) => client.id === selectedClient)

  const pluginState: HostState = {
    route: {
      kind:
        navigation.view === 'session' && selectedSession
          ? 'session'
          : navigation.view === 'settings'
            ? 'settings'
            : navigation.view === 'home'
              ? 'home'
              : 'other',
      server: selectedClient || null,
      directory:
        (navigation.view === 'session' ? pluginSession?.directory : undefined) ??
        pluginProject?.directory ??
        projects[0]?.directory ??
        null,
      sessionId: navigation.view === 'session' && selectedSession ? selectedSession : null,
    },
    connected: selectedOnline,
    serverName: pluginClient?.name ?? '',
    sessions: sessions.slice(0, 200).map((session) => ({
      id: session.id,
      title: session.title,
      directory: session.directory ?? '',
      busy: !!session.busy,
    })),
    locale: navigator.language || 'en',
    reducedMotion: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false,
  }

  if (!token && setupRequired === null) {
    return null
  }

  if (!token && setupRequired) {
    return (
      <SetupView
        busy={busy}
        error={error}
        onSetup={(setupEmail, password, bootstrap) =>
          void perform(async () => {
            const result = await request<{ token: string; email: string }>(
              '',
              '/api/setup',
              'POST',
              {
                email: setupEmail,
                password,
                bootstrap,
              },
            )
            startSession(result)
          })
        }
      />
    )
  }

  if (!token) {
    return (
      <LoginView
        busy={busy}
        error={error}
        onLogin={(loginEmail, password) =>
          void perform(async () => {
            const result = await request<{ token: string; email: string }>(
              '',
              '/api/login',
              'POST',
              {
                email: loginEmail,
                password,
              },
            )
            startSession(result)
          })
        }
      />
    )
  }

  return (
    <PluginHost
      clientId={selectedClient}
      online={selectedOnline}
      enabled={!!token}
      hostState={pluginState}
      api={pluginApi}
      onToast={(text, tone) => (tone === 'error' ? setError(text) : setNotice(text))}
    >
      <ManagerView
        onNavigate={(view, projectId) =>
          setNavigation((current) =>
            current.view === view && current.projectId === projectId
              ? current
              : { view, projectId },
          )
        }
        email={email}
        publicUrl={window.location.origin}
        clients={clients}
        settings={settings}
        devices={devices}
        projects={projects}
        sessions={sessions}
        messages={messages}
        permissions={permissions}
        forms={forms}
        catalog={catalog}
        sessionInfo={sessionInfo}
        sandboxes={sandboxes}
        selectedClient={selectedClient}
        selectedSession={selectedSession}
        busy={busy}
        error={error}
        notice={notice}
        approvalCode={approvalCode}
        onLogout={() =>
          void perform(async () => {
            try {
              await api('/api/logout', 'POST')
            } finally {
              clearSession()
            }
          })
        }
        onRefresh={() => void perform(() => refresh(token, true), 'Refreshed')}
        onSelectClient={selectClient}
        onSelectSession={selectSession}
        sessionQuery={sessionQuery}
        onSearchSessions={setSessionQuery}
        nextCursor={nextCursor}
        moreBusy={moreBusy}
        onLoadMore={() => void loadMore()}
        onAddProject={async (directory, create): Promise<AddProjectResult> => {
          if (actionRef.current) return { error: 'Another action is still running. Try again.' }
          const requestToken = tokenRef.current
          const id = clientRef.current
          actionRef.current = true
          setBusy(true)
          setError('')
          setNotice('')
          try {
            const project = await rpc<Project>(id, 'projects.add', {
              directory,
              ...(create ? { create: true } : {}),
            })
            if (tokenRef.current !== requestToken || clientRef.current !== id)
              return { error: 'The selected computer changed.' }
            setProjects((current) => [project, ...current.filter((p) => p.id !== project.id)])
            setNotice(create ? 'Project created' : 'Project added')
            return { project }
          } catch (caught) {
            // Only a lost login is global; everything else is shown inside the add form.
            if (caught instanceof HttpError && caught.status === 401) {
              handleError(caught, requestToken)
            }
            return { error: errorMessage(caught) }
          } finally {
            actionRef.current = false
            setBusy(false)
          }
        }}
        onCreateSession={(title, directory) =>
          void perform(async () => {
            const clientId = clientRef.current
            const params = {
              ...(title ? { title } : {}),
              ...(extended && directory ? { directory } : {}),
            }
            const session = await rpc<Session>(clientId, 'sessions.create', params)
            if (clientRef.current === clientId) {
              setSessions((current) => [
                session,
                ...current.filter((item) => item.id !== session.id),
              ])
              selectSession(session.id)
            }
          }, 'Session created')
        }
        onPrompt={async (text: string, delivery?: Delivery) => {
          if (actionRef.current) {
            return false
          }
          const params = delivery ? { text, delivery } : { text }
          const ok = await sessionCall('sessions.prompt', params)
          if (ok) {
            setNotice('Prompt sent')
            void refreshSession()
          }
          return ok
        }}
        onCommand={async (name: string, text: string) => {
          const ok = await sessionCall('sessions.command', { name, text }, { long: true })
          if (ok) {
            setNotice(`/${name} started`)
            void refreshSession()
          }
          return ok
        }}
        onBtw={async (text: string) => {
          const requestToken = tokenRef.current
          const clientId = clientRef.current
          const sessionID = sessionRef.current
          try {
            return await longRpc<{ text: string; cost: number }>(
              requestToken,
              clientId,
              'sessions.btw',
              { sessionID, text },
            )
          } catch (caught) {
            if (caught instanceof HttpError && caught.status === 401) {
              handleError(caught, requestToken)
            }
            throw caught
          }
        }}
        onCompact={async () => {
          const ok = await sessionCall('sessions.compact', {}, { long: true })
          if (ok) {
            setNotice('Session compacted')
            void refreshSession()
          }
          return ok
        }}
        onRename={async (title?: string) => {
          const ok = await sessionCall<{ title: string }>(
            'sessions.rename',
            title ? { title } : {},
            {
              long: true,
              onResult: (result) => {
                const sessionID = sessionRef.current
                setSessions((current) =>
                  current.map((item) =>
                    item.id === sessionID ? { ...item, title: result.title } : item,
                  ),
                )
              },
            },
          )
          if (ok) {
            setNotice('Session renamed')
            void refreshSession()
          }
          return ok
        }}
        onAgent={async (agent: string) => {
          const ok = await sessionCall('sessions.agent', { agent })
          if (ok) {
            void refreshSession()
          }
          return ok
        }}
        onModel={async (providerID: string, modelID: string, variant?: string) => {
          const params: Record<string, unknown> = { providerID, modelID }
          if (variant) {
            params.variant = variant
          }
          const ok = await sessionCall('sessions.model', params)
          if (ok) {
            void refreshSession()
          }
          return ok
        }}
        onMove={async (directory: string) => {
          const ok = await sessionCall('sessions.move', { directory })
          if (ok) {
            setNotice('Session moved')
            void refreshSession()
            void refreshSessionList()
          }
          return ok
        }}
        onExport={async () => {
          const sessionID = sessionRef.current
          return sessionCall<unknown>(
            'sessions.export',
            {},
            {
              long: true,
              onResult: (data) => downloadJson(`session-${sessionID}.json`, data),
            },
          )
        }}
        onDelete={async () => {
          const sessionID = sessionRef.current
          const ok = await sessionCall('sessions.delete')
          if (ok) {
            setSessions((current) => current.filter((item) => item.id !== sessionID))
            selectSession('')
            setNotice('Session deleted')
            void refreshSessionList()
          }
          return ok
        }}
        onFormReply={async (formID: string, answer: FormAnswer) => {
          const ok = await sessionCall('forms.reply', { formID, answer })
          if (ok) {
            setForms((current) => current.filter((form) => form.id !== formID))
            void refreshSession()
          }
          return ok
        }}
        onFormCancel={async (formID: string) => {
          const ok = await sessionCall('forms.cancel', { formID })
          if (ok) {
            setForms((current) => current.filter((form) => form.id !== formID))
          }
          return ok
        }}
        onReload={async () => {
          const requestToken = tokenRef.current
          const clientId = clientRef.current
          if (!clientId) {
            return false
          }
          setError('')
          try {
            await longRpc(requestToken, clientId, 'config.reload')
            if (tokenRef.current === requestToken) {
              setNotice('Reloaded agents, commands, skills, MCP servers and plugins')
              setCatalogTick((tick) => tick + 1)
            }
            return true
          } catch (caught) {
            handleError(caught, requestToken)
            return false
          }
        }}
        onAbort={() => void abortSession()}
        onPermission={(requestID, decision: Decision) =>
          void perform(async () => {
            await rpc(clientRef.current, 'permissions.reply', {
              sessionID: sessionRef.current,
              requestID,
              decision,
            })
            setPermissions((current) => current.filter((permission) => permission.id !== requestID))
          }, 'Permission answered')
        }
        syncApi={api}
        onSettings={setSettings}
        onSync={(id) =>
          void perform(async () => {
            await api(`/api/clients/${encodeURIComponent(id)}/sync`, 'POST')
          }, 'Sync requested')
        }
        onRevoke={(id) =>
          void perform(async () => {
            await api(`/api/clients/${encodeURIComponent(id)}`, 'DELETE')
            if (clientRef.current === id) {
              selectClient('')
            }
            await refresh(token)
          }, 'Client revoked')
        }
        onApprove={(userCode) =>
          void perform(async () => {
            await api('/api/devices/approve', 'POST', { user_code: userCode })
            await refresh(token)
          }, 'Device approved')
        }
        onDeny={(userCode) =>
          void perform(async () => {
            await api('/api/devices/deny', 'POST', { user_code: userCode })
            await refresh(token)
          }, 'Device denied')
        }
        onCreateSandbox={(name) =>
          void perform(async () => {
            await api('/api/sandboxes', 'POST', { name })
            await refresh(token)
          }, 'Sandbox created')
        }
        onSandboxAction={(id, action: SandboxAction) =>
          void perform(async () => {
            const path = `/api/sandboxes/${encodeURIComponent(id)}`
            if (action === 'delete') {
              await api(path, 'DELETE')
            } else {
              await api(`${path}/${action}`, 'POST')
            }
            await refresh(token)
          }, `Sandbox ${action} requested`)
        }
      />
    </PluginHost>
  )
}
