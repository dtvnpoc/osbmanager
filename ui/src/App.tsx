import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { atLeast } from './format'
import { errorMessage, HttpError, isConnectionError, request, type Method } from './api'
import { longRpc } from './rpc'
import { backgroundFromOutput, isShellTool } from './backgroundShell'
import { live, type LiveEvent, type StatusEntry } from './live'
import { useLive, useLiveSession } from './useLive'
import {
  applyDraftEvents,
  isDraftEvent,
  markDraftsDone,
  mergeDrafts,
  rebaseDrafts,
  type Drafts,
} from './drafts'
import type { ListLoad, Me, PromptExtra } from './types'
import type { PluginBundle } from './plugins/host'
import { PluginHost, type PluginApi, type PluginListEntry } from './plugins/PluginHost'
import type { HostState, RpcReply } from './plugins/protocol'
import { parseRoute } from './routes'
import { DeviceAuthPage, deviceCodeFromPath } from './DeviceAuth'
import { transferSession } from './sessionTransfer'
import { canChunk, exportFile, importFile, saveFile, type Progress } from './transferChunks'
import {
  type AddProjectResult,
  LoginView,
  ManagerView,
  SetupView,
  type Catalog,
  type Client,
  type Delivery,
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
type SandboxAction = import('./types').SandboxAction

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
/**
 * The manager answers any prompt it won't relay with one generic 400. Name the usual causes
 * so the user knows what to change; other errors keep the server's own words.
 */
function explainPromptError(caught: unknown): unknown {
  if (!(caught instanceof HttpError)) return caught
  // Older managers give no reason; newer ones say exactly what is wrong.
  if (caught.status === 400 && /invalid or unsupported rpc/i.test(caught.message))
    return new HttpError(
      'The manager refused this message: it may be over 64 KB, mention more than 20 files, agents or skills, or attach files that are too big. Shorten it or send the text as a file attachment.',
      caught.status,
    )
  if (caught.status === 413)
    return new HttpError('The message is too large to send. Send the text as a file attachment instead.', 413)
  return caught
}

function normalizeMessages(messages: Message[]): Message[] {
  return messages.map((message) => ({
    ...message,
    text: message.text ?? '',
    // Persisted shell tools carry no metadata: read the background shell ID from the output.
    ...(message.tools?.some((tool) => isShellTool(tool.name))
      ? {
          tools: message.tools.map((tool) => {
            const background = tool.background ?? backgroundFromOutput(tool.name, tool.output)
            return background && background !== tool.background ? { ...tool, background } : tool
          }),
        }
      : {}),
  }))
}

/** Seconds or milliseconds to milliseconds. */
const toMs = (stamp: number) => (stamp < 1e12 ? stamp * 1000 : stamp)

/** Slow safety net while live updates are not available. */
const FALLBACK_MS = 30_000
/** While a reply is running on a client without live events, poll faster so it still moves. */
const FALLBACK_RUNNING_MS = 4_000

type DetailParts = { messages?: boolean; info?: boolean; permissions?: boolean; forms?: boolean }
const ALL_PARTS: DetailParts = { messages: true, info: true, permissions: true, forms: true }

/** Pages about the selected client. GUI plugins act on that client, so only these show them. */
const CLIENT_VIEWS = new Set([
  'home',
  'session',
  'archives',
  'import',
  'plugins',
])

export default function App() {
  const [token, setToken] = useState(() => localStorage.getItem(TOKEN_KEY) ?? '')
  const [setupRequired, setSetupRequired] = useState<boolean | null>(null)
  /** The manager's build, e.g. `0.2.0+16bb746` (from /api/setup). */
  const [serverVersion, setServerVersion] = useState('')
  const [email, setEmail] = useState('')
  const [me, setMe] = useState<Me | null>(null)
  const canSettingsRef = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const [clients, setClients] = useState<Client[]>([])
  const [settings, setSettings] = useState<Settings | null>(null)
  const [sandboxes, setSandboxes] = useState<Sandbox[]>([])

  const [projects, setProjects] = useState<Project[]>([])
  const [sessions, setSessions] = useState<Session[]>([])
  const [sessionQuery, setSessionQuery] = useState('')
  const [sessionListRevision, refreshSessionLists] = useState(0)
  /** Session list load per computer: 'loading' until the first answer, then 'ready' or the error. */
  const [sessionLoad, setSessionLoad] = useState<Record<string, ListLoad>>({})
  /** A later refetch of the list is running (spinner by the header, list stays). */
  const [sessionsRefreshing, setSessionsRefreshing] = useState(false)
  /** The computers list came back at least once (or failed). */
  const [clientsLoad, setClientsLoad] = useState<ListLoad>({ state: 'loading' })
  /** The open session's messages arrived at least once. */
  const [messagesLoaded, setMessagesLoaded] = useState('')
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [moreBusy, setMoreBusy] = useState(false)
  const loadedPages = useRef<Session[]>([])
  const searchGeneration = useRef(0)
  const [messages, setMessages] = useState<Message[]>([])
  const [drafts, setDraftState] = useState<Drafts>([])
  const draftsRef = useRef<Drafts>([])
  /** Drafts change from socket callbacks too, so the latest value lives in a ref. */
  const setDrafts = useCallback((next: Drafts | ((current: Drafts) => Drafts)) => {
    const value = typeof next === 'function' ? next(draftsRef.current) : next
    if (value === draftsRef.current) return
    draftsRef.current = value
    setDraftState(value)
  }, [])
  const lastFallback = useRef(0)
  /** Bumped by live inbox/MCP events so the session page reloads those lists. */
  const [liveTick, setLiveTick] = useState(0)
  const [permissions, setPermissions] = useState<Permission[]>([])
  const [forms, setForms] = useState<PendingForm[]>([])
  const [catalog, setCatalog] = useState<Catalog | null>(null)
  const [sessionInfo, setSessionInfo] = useState<SessionInfo | null>(null)
  // A shared or reloaded link (/c/<client>/s/<session>) opens that client and session.
  const [selectedClient, setSelectedClient] = useState(
    () => parseRoute(window.location.pathname)?.clientId ?? '',
  )
  const [selectedSession, setSelectedSession] = useState(
    () => parseRoute(window.location.pathname)?.sessionId ?? '',
  )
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

  const sessionsRef = useRef<Session[]>([])
  const messagesRef = useRef<Message[]>([])

  tokenRef.current = token
  clientRef.current = selectedClient
  sessionRef.current = selectedSession
  sessionsRef.current = sessions
  messagesRef.current = messages

  // `/auth/device/<code>`: the device sign-in page. Older plugins link to `/?user_code=`.
  const [deviceAuthCode] = useState(() => {
    const legacy = new URLSearchParams(window.location.search).get('user_code')
    if (legacy !== null) {
      window.history.replaceState(null, '', `/auth/device/${encodeURIComponent(legacy)}`)
      return legacy
    }
    return deviceCodeFromPath(window.location.pathname)
  })
  const selectedOnline = clients.some((client) => client.id === selectedClient && client.online)
  const version = clients.find((c) => c.id === selectedClient)?.plugin_version
  const versionRef = useRef(version)
  versionRef.current = version
  const extended = !!version && version.localeCompare('0.2.3', undefined, { numeric: true }) >= 0
  const liveSnap = useLive()
  const liveUp = liveSnap.connection === 'live'
  // Clients older than 0.2.8 send no status feed or events: keep polling them.
  const liveCapable = liveUp && atLeast(version, '0.2.8')
  const liveCapableRef = useRef(liveCapable)
  liveCapableRef.current = liveCapable
  const clientStatus = liveSnap.status.get(selectedClient)
  // "Client offline" and similar connection errors go away on their own once
  // the client is back (or the live connection is up again).
  const wasUp = useRef({ online: selectedOnline, live: liveUp })
  useEffect(() => {
    const before = wasUp.current
    wasUp.current = { online: selectedOnline, live: liveUp }
    // Only a reconnect clears it: the client coming back online, or the
    // manager's live connection coming back.
    if ((selectedOnline && !before.online) || (liveUp && !before.live)) {
      setError((current) => (isConnectionError(current) ? '' : current))
    }
  }, [selectedOnline, liveUp])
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
    setMe(null)
    canSettingsRef.current = false
    setClients([])
    setClientsLoad({ state: 'loading' })
    setSessionLoad({})
    setMessagesLoaded('')
    setSettings(null)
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
      // Plain HTTP: calls run in parallel and never queue behind live updates.
      const response = await api<{ result: T }>(
        `/api/clients/${encodeURIComponent(clientId)}/rpc`,
        'POST',
        { method, params },
      )
      return response.result
    },
    [api],
  )

  // While a sandbox is being created, follow it until it runs or fails.
  const creatingSandbox = sandboxes.some((sandbox) => sandbox.status === 'creating')
  useEffect(() => {
    if (!token || !creatingSandbox) return
    const timer = window.setInterval(() => {
      request<Sandbox[]>(token, '/api/sandboxes')
        .then((next) => {
          if (tokenRef.current !== token) return
          setSandboxes(next)
          // A finished sandbox enrolls a new client.
          if (!next.some((sandbox) => sandbox.status === 'creating')) {
            void request<Client[]>(token, '/api/clients').then((clients) => {
              if (tokenRef.current === token) setClients(clients)
            })
          }
        })
        .catch(() => undefined)
    }, 3000)
    return () => window.clearInterval(timer)
  }, [token, creatingSandbox])

  const refresh = useCallback(async (requestToken: string, includeSettings = false) => {
    const [nextClients, nextSandboxes] = await Promise.all([
      request<Client[]>(requestToken, '/api/clients'),
      request<Sandbox[]>(requestToken, '/api/sandboxes'),
    ])

    if (tokenRef.current !== requestToken) {
      return
    }

    setClients(nextClients)
    setSandboxes(nextSandboxes)
    setClientsLoad({ state: 'ready' })

    if (includeSettings && canSettingsRef.current) {
      const nextSettings = await request<Settings>(requestToken, '/api/sync')
      if (tokenRef.current === requestToken) {
        setSettings(nextSettings)
      }
    }
  }, [])

  // Public: whether setup is needed (signed out) and the manager's version (sidebar).
  const signedIn = !!token
  useEffect(() => {
    let active = true
    request<{ required: boolean; version?: string }>('', '/api/setup')
      .then((status) => {
        if (!active) return
        setServerVersion(status.version ?? '')
        if (!signedIn) setSetupRequired(status.required)
      })
      .catch((caught) => {
        if (active && !signedIn) {
          setError(errorMessage(caught))
          setSetupRequired(false)
        }
      })

    return () => {
      active = false
    }
  }, [signedIn])

  useEffect(() => {
    if (!token) {
      return
    }

    let active = true
    let running = false

    const load = async () => {
      running = true
      try {
        const user = await request<Me>(token, '/api/me')
        if (active) {
          setEmail(user.email)
          setMe(user)
          canSettingsRef.current = !!user.can?.settings
          if (!user.can?.settings) setSettings(null)
          await refresh(token, true)
        }
      } catch (caught) {
        if (active) {
          handleError(caught, token)
          setClientsLoad((current) =>
            current.state === 'ready' ? current : { state: 'error', error: errorMessage(caught) },
          )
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
    // "clients" frames (enroll, online/offline, revoke) and every reconnect refetch the list.
    let debounce: number | undefined
    const soon = () => {
      window.clearTimeout(debounce)
      debounce = window.setTimeout(poll, 400)
    }
    const offClients = live.onClients(soon)
    const onFocus = () => {
      if (document.visibilityState === 'visible') soon()
    }
    document.addEventListener('visibilitychange', onFocus)
    // Fallback only: while the live socket is down.
    const timer = window.setInterval(() => {
      if (live.getSnapshot().connection !== 'live') poll()
    }, FALLBACK_MS)
    return () => {
      active = false
      window.clearInterval(timer)
      window.clearTimeout(debounce)
      offClients()
      document.removeEventListener('visibilitychange', onFocus)
    }
  }, [handleError, refresh, token])

  // One live socket per tab while signed in.
  useEffect(() => {
    if (!token) {
      live.stop()
      return
    }
    live.start(token)
  }, [token])

  // The token was refused by the live socket: same as a lost login.
  useEffect(() => {
    if (liveSnap.connection === 'unauthorized' && token) {
      setError('Your sign-in expired. Sign in again.')
      clearSession()
    }
  }, [liveSnap.connection, token, clearSession])

  // An admin changed this user's access: reload who they are and what they see.
  const accessEpoch = liveSnap.accessEpoch ?? 0
  useEffect(() => {
    if (!accessEpoch || !token) return
    void request<Me>(token, '/api/me')
      .then((user) => {
        if (tokenRef.current !== token) return
        setMe(user)
        canSettingsRef.current = !!user.can?.settings
        if (!user.can?.settings) setSettings(null)
        return refresh(token, true)
      })
      .catch((caught) => handleError(caught, token))
  }, [accessEpoch, token, refresh, handleError])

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
      const shown = first
      if (!shown) setSessionsRefreshing(true)
      else
        setSessionLoad((current) =>
          current[selectedClient]?.state === 'ready'
            ? current
            : { ...current, [selectedClient]: { state: 'loading' } },
        )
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
          setSessionLoad((current) => ({ ...current, [selectedClient]: { state: 'ready' } }))
        }
      } catch (caught) {
        if (active) {
          handleError(caught, token)
          setSessionLoad((current) =>
            current[selectedClient]?.state === 'ready'
              ? current
              : { ...current, [selectedClient]: { state: 'error', error: errorMessage(caught) } },
          )
        }
      } finally {
        running = false
        if (active && !shown) setSessionsRefreshing(false)
      }
    }
    const initial = window.setTimeout(load, 250)
    // Refetch only when the status feed shows something the list does not have
    // (new session, renamed, deleted). Busy/needs-you badges come from the feed itself.
    let debounce: number | undefined
    const soon = (delay = 800) => {
      window.clearTimeout(debounce)
      debounce = window.setTimeout(load, delay)
    }
    const offStatus = live.onStatus((client, entries, removed) => {
      if (client !== selectedClient) return
      const known = new Map(sessionsRef.current.map((s) => [s.id, s]))
      const stale =
        removed.some((id) => known.has(id)) ||
        entries.some((entry) => {
          const listed = known.get(entry.id)
          if (!listed) return true
          if (entry.title !== undefined && entry.title !== listed.title) return true
          return entry.updated && listed.updated
            ? toMs(entry.updated) - toMs(listed.updated) > 60_000
            : false
        })
      if (stale) soon()
    })
    const offClients = live.onClients(() => soon(1_200))
    let last = Date.now()
    const timer = window.setInterval(() => {
      // Fallback only. Clients without live updates (< 0.2.8) refresh faster while a
      // reply runs; otherwise (socket down) once every 30 s.
      if (liveCapableRef.current) return
      const legacy = !atLeast(versionRef.current, '0.2.8')
      const running = sessionsRef.current.some((s) => s.busy)
      if ((legacy && running) || Date.now() - last >= FALLBACK_MS) {
        last = Date.now()
        void load()
      }
    }, FALLBACK_RUNNING_MS)
    return () => {
      active = false
      setSessionsRefreshing(false)
      ++searchGeneration.current
      window.clearTimeout(initial)
      window.clearTimeout(debounce)
      window.clearInterval(timer)
      offStatus()
      offClients()
    }
  }, [
    handleError,
    rpc,
    selectedClient,
    selectedOnline,
    token,
    extended,
    searchKey,
    sessionListRevision,
  ])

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

  /*
   * The open session. One snapshot when it opens (and after a gap or reconnect), then
   * live events. Parts are fetched separately so a permission prompt does not reload
   * the whole transcript. Requests for the same part never overlap; a request made
   * while one runs is queued once.
   */
  const detail = useRef<{
    running: boolean
    queued: DetailParts
    full: boolean
    timer: number | undefined
    wanted: DetailParts
  }>({ running: false, queued: {}, full: false, timer: undefined, wanted: {} })

  /** Requests answered here: hidden from lists that were already on their way. */
  const answeredRef = useRef(new Set<string>())
  const markAnswered = useCallback((id: string) => {
    answeredRef.current.add(id)
    window.setTimeout(() => answeredRef.current.delete(id), 15_000)
  }, [])

  const loadDetail = useCallback(
    async (parts: DetailParts, full = false) => {
      const state = detail.current
      if (state.running) {
        state.queued = { ...state.queued, ...parts }
        state.full = state.full || full
        return
      }
      const requestToken = tokenRef.current
      const clientId = clientRef.current
      const sessionID = sessionRef.current
      if (!requestToken || !clientId || !sessionID) return
      state.running = true
      try {
        const params = { sessionID }
        const [nextMessages, nextPermissions, nextForms, nextInfo] = await Promise.all([
          parts.messages ? rpc<Message[]>(clientId, 'sessions.messages', params) : null,
          parts.permissions ? rpc<Permission[]>(clientId, 'permissions.list', params) : null,
          parts.forms ? rpc<PendingForm[]>(clientId, 'forms.list', params) : null,
          parts.info ? rpc<SessionInfo>(clientId, 'sessions.get', params) : null,
        ])
        const stillOpen =
          tokenRef.current === requestToken &&
          clientRef.current === clientId &&
          sessionRef.current === sessionID
        if (stillOpen) {
          if (nextMessages) {
            const canonical = normalizeMessages(nextMessages)
            setMessages(canonical)
            setMessagesLoaded(sessionID)
            setDrafts((current) => rebaseDrafts(current, canonical, full))
          }
          // A list fetched before an answer landed must not bring the card back.
          const answered = answeredRef.current
          if (nextPermissions) setPermissions(nextPermissions.filter((p) => !answered.has(p.id)))
          if (nextForms) setForms(nextForms.filter((f) => !answered.has(f.id)))
          if (nextInfo) setSessionInfo(nextInfo)
        }
      } catch (caught) {
        handleError(caught, requestToken)
      } finally {
        state.running = false
        const queued = state.queued
        const queuedFull = state.full
        state.queued = {}
        state.full = false
        if (Object.values(queued).some(Boolean)) void loadDetail(queued, queuedFull)
      }
    },
    [handleError, rpc, setDrafts],
  )

  /** Debounced: several events in a row cause one refetch. */
  const scheduleDetail = useCallback(
    (parts: DetailParts, delay = 300) => {
      const state = detail.current
      state.wanted = { ...state.wanted, ...parts }
      window.clearTimeout(state.timer)
      state.timer = window.setTimeout(() => {
        const wanted = state.wanted
        state.wanted = {}
        void loadDetail(wanted)
      }, delay)
    },
    [loadDetail],
  )

  // Opening a session: one snapshot. Fallback polling only without live updates.
  useEffect(() => {
    if (!token || !selectedClient || !selectedSession || !selectedOnline) return
    setDrafts([])
    void loadDetail(ALL_PARTS, true)
    // The client opens its events socket a moment after the first watch; anything said
    // in between is only in the next snapshot.
    const settle = window.setTimeout(() => {
      if (liveCapableRef.current) void loadDetail({ messages: true })
    }, 1_500)
    lastFallback.current = Date.now()
    const timer = window.setInterval(() => {
      if (liveCapableRef.current) return
      const last = messagesRef.current[messagesRef.current.length - 1]
      const running = messagesRef.current.some((m) => m.pending) || last?.role === 'user'
      // Clients without live events (< 0.2.8) keep the transcript moving while a reply
      // runs; otherwise (socket down) once every 30 s.
      const legacy = !atLeast(versionRef.current, '0.2.8')
      if ((legacy && running) || Date.now() - lastFallback.current >= FALLBACK_MS) {
        lastFallback.current = Date.now()
        void loadDetail(ALL_PARTS)
      }
    }, FALLBACK_RUNNING_MS)
    return () => {
      window.clearInterval(timer)
      window.clearTimeout(settle)
      window.clearTimeout(detail.current.timer)
      detail.current.wanted = {}
    }
  }, [loadDetail, selectedClient, selectedOnline, selectedSession, token, setDrafts])

  // Live events for the open session.
  useLiveSession(
    selectedClient,
    selectedSession,
    !!token && selectedOnline && atLeast(version, '0.2.8'),
    {
      onGap: () => {
        setDrafts([])
        void loadDetail(ALL_PARTS, true)
      },
      onEvents: (events: LiveEvent[]) => {
        const streaming = events.filter(isDraftEvent)
        if (streaming.length) {
          // A pending message with no content yet can take deltas from the start.
          const known = new Set(
            messagesRef.current
              .filter((m) => m.text || m.reasoning || m.tools?.length)
              .map((m) => m.id),
          )
          const result = applyDraftEvents(draftsRef.current, streaming, known)
          setDrafts(result.drafts)
          if (result.resync) scheduleDetail({ messages: true }, 150)
        }
        for (const event of events) {
          const type = event.type
          if (
            type === 'session.execution.succeeded' ||
            type === 'session.execution.failed' ||
            type === 'session.execution.interrupted'
          ) {
            setDrafts(markDraftsDone)
            scheduleDetail({ messages: true, info: true })
          } else if (type === 'session.execution.started') {
            scheduleDetail({ messages: true, info: true })
          } else if (type === 'session.step.ended') {
            scheduleDetail({ messages: true, info: true })
          } else if (type === 'session.tool.success' || type === 'session.tool.failed') {
            // Tool output from the snapshot is complete; keep it in sync without waiting for the end.
            scheduleDetail({ messages: true }, 1_200)
          } else if (type.startsWith('permission.')) {
            void loadDetail({ permissions: true })
          } else if (type.startsWith('form.')) {
            void loadDetail({ forms: true })
          } else if (type.startsWith('session.inbox.') || type === 'mcp.status.changed') {
            setLiveTick((tick) => tick + 1)
          } else if (
            type === 'session.created' ||
            type === 'session.renamed' ||
            type === 'session.updated' ||
            type === 'session.revert.staged' ||
            type === 'session.revert.cleared' ||
            type === 'session.revert.committed' ||
            type === 'session.compacted' ||
            (type.startsWith('message.') && !streaming.length)
          ) {
            scheduleDetail({ messages: true, info: true }, 400)
          }
        }
      },
    },
  )

  // The status feed knows about new permission/form requests even without events.
  // A subagent's request is filed under the subagent's own session, so any
  // change on this client counts; permissions.list keeps only this session's tree.
  const pendingKey = (() => {
    if (!clientStatus || !selectedSession) return ''
    let key = ''
    for (const [id, entry] of clientStatus) {
      if (entry.pending.permissions || entry.pending.forms || id === selectedSession) {
        key += `${id}:${entry.pending.permissions}/${entry.pending.forms};`
      }
    }
    return key
  })()
  // Reload on every change, including to "": when the last request (often a
  // subagent's) is answered elsewhere the key empties, and the card must close.
  const lastPendingKey = useRef(pendingKey)
  useEffect(() => {
    const before = lastPendingKey.current
    lastPendingKey.current = pendingKey
    if (before === pendingKey || !selectedSession || !liveCapableRef.current) return
    void loadDetail({ permissions: true, forms: true })
  }, [pendingKey, loadDetail, selectedSession])

  // Busy -> idle in the status feed also ends the reply (covers missed execution events).
  const liveState = clientStatus?.get(selectedSession)?.state
  const previousState = useRef(liveState)
  useEffect(() => {
    const before = previousState.current
    previousState.current = liveState
    if (before === 'busy' && liveState && liveState !== 'busy') {
      setDrafts(markDraftsDone)
      scheduleDetail({ messages: true, info: true })
    }
  }, [liveState, scheduleDetail, setDrafts])

  /** Canonical messages plus the live drafts at the end. */
  const shownMessages = useMemo(() => mergeDrafts(messages, drafts), [messages, drafts])

  /** Session list with live busy state from the status feed. */
  const liveSessions = useMemo(() => {
    if (!clientStatus || !liveCapable) return sessions
    let changed = false
    const next = sessions.map((session) => {
      const entry = clientStatus.get(session.id)
      const busy = entry ? entry.state === 'busy' : false
      if (!!session.busy === busy) return session
      changed = true
      return { ...session, busy }
    })
    return changed ? next : sessions
  }, [sessions, clientStatus, liveCapable])

  const sessionStatus = useMemo(() => {
    const map: Record<string, StatusEntry> = {}
    if (clientStatus && liveCapable) for (const [id, entry] of clientStatus) map[id] = entry
    return map
  }, [clientStatus, liveCapable])

  // "catalog" frames: the selected client's agents, models, plugins or MCP servers changed
  // (OpenCode finishes installing plugins well after the client connects). Bursts are debounced.
  const [pluginRefresh, setPluginRefresh] = useState(0)
  useEffect(() => {
    if (!token) return
    let debounce: number | undefined
    const off = live.onCatalog((client) => {
      if (client !== clientRef.current) return
      window.clearTimeout(debounce)
      debounce = window.setTimeout(() => {
        if (clientRef.current !== client) return
        setCatalogTick((tick) => tick + 1)
        setLiveTick((tick) => tick + 1)
        setPluginRefresh((tick) => tick + 1)
      }, 1_000)
    })
    return () => {
      window.clearTimeout(debounce)
      off()
    }
  }, [token])

  /** When the catalog was last requested; older plugins send no catalog frames. */
  const catalogFetchedAt = useRef(0)
  const refreshCatalog = useCallback((maxAgeMs = 10_000) => {
    if (Date.now() - catalogFetchedAt.current < maxAgeMs) return
    setCatalogTick((tick) => tick + 1)
  }, [])

  // The catalog (agents, models, commands, MCP) is read once per client, after /reload,
  // on live catalog frames and, for older plugins, when the model picker opens.
  useEffect(() => {
    if (!token || !selectedClient || !selectedOnline) {
      return
    }

    let active = true
    catalogFetchedAt.current = Date.now()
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
    setMessagesLoaded('')
    setSessionQuery('')
    setNextCursor(null)
    setProjects([])
    setSessions([])
    setMessages([])
    setDrafts([])
    setPermissions([])
    setForms([])
    setCatalog(null)
    setSessionInfo(null)
  }

  function selectSession(id: string) {
    if (id === sessionRef.current) return
    sessionRef.current = id
    setSelectedSession(id)
    // Reopening the last session must still show the loading state, not "No messages".
    setMessagesLoaded('')
    setMessages([])
    setDrafts([])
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
    options: { long?: boolean; onResult?: (result: T) => void; prompt?: boolean } = {},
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
      handleError(options.prompt ? explainPromptError(caught) : caught, requestToken)
      return false
    }
  }

  /** An action on any session by id (context menu); drops it from the list when it is gone. */
  async function sessionOp(
    clientId: string,
    sessionID: string,
    done: string,
    fn: () => Promise<unknown>,
  ): Promise<boolean> {
    const requestToken = tokenRef.current
    setError('')
    try {
      await fn()
      if (tokenRef.current !== requestToken) return true
      if (clientRef.current === clientId) {
        loadedPages.current = loadedPages.current.filter((session) => session.id !== sessionID)
        setSessions((current) => current.filter((session) => session.id !== sessionID))
        if (sessionRef.current === sessionID) selectSession('')
        refreshSessionLists((n) => n + 1)
      }
      setNotice(done)
      return true
    } catch (caught) {
      handleError(caught, requestToken)
      return false
    }
  }

  /** Refreshes the open session right after an action instead of waiting for the next poll. */
  async function refreshSession() {
    await loadDetail({ messages: true, info: true, forms: true })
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

  /** RPC on the selected client, for panels that load their own data (changes, files). */
  const clientRpc = useCallback(
    async <T,>(method: string, params: Record<string, unknown> = {}) => {
      const clientId = clientRef.current
      if (!clientId) throw new Error('No client selected')
      try {
        return await rpc<T>(clientId, method, params)
      } catch (caught) {
        if (caught instanceof HttpError && caught.status === 401)
          handleError(caught, tokenRef.current)
        throw caught
      }
    },
    [rpc, handleError],
  )

  /**
   * With steering messages waiting, Stop interrupts with resume so OpenCode goes
   * on with them. Older plugins have no resume field: interrupting again with
   * ?resume=true once the run has stopped starts the waiting steers too.
   */
  async function abortSession(steering = false) {
    const clientId = clientRef.current
    const sessionID = sessionRef.current
    setError('')
    const native = atLeast(version, '0.2.123')
    try {
      await rpc(
        clientId,
        'sessions.abort',
        native && steering ? { sessionID, resume: true } : { sessionID },
      )
      if (steering && !native)
        await rpc(clientId, 'api.request', {
          method: 'POST',
          path: `/api/session/${encodeURIComponent(sessionID)}/interrupt`,
          query: { resume: 'true' },
        }).catch(() => undefined)
      setNotice(steering ? 'Stopped; continuing with your steering message' : 'Stop requested')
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
      rpc: async (
        rpcID: string,
        method: string,
        input: unknown,
        directory?: string,
      ): Promise<RpcReply> => {
        try {
          const params: Record<string, unknown> = { rpcID, method }
          if (directory && atLeast(versionRef.current, '0.2.8')) params.directory = directory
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

  // A computer's "Connect to OSB Manager" opens its own page (after sign-in).
  if (token && deviceAuthCode !== null) {
    return <DeviceAuthPage token={token} code={deviceAuthCode} email={email} />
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
      visible={CLIENT_VIEWS.has(navigation.view)}
      hostState={pluginState}
      api={pluginApi}
      onToast={(text, tone) => (tone === 'error' ? setError(text) : setNotice(text))}
      refreshKey={pluginRefresh}
    >
      <ManagerView
        terminalToken={token}
        onNavigate={(view, projectId) =>
          setNavigation((current) =>
            current.view === view && current.projectId === projectId
              ? current
              : { view, projectId },
          )
        }
        email={email}
        serverVersion={serverVersion}
        me={me}
        publicUrl={window.location.origin}
        clients={clients}
        settings={settings}
        projects={projects}
        sessions={liveSessions}
        messages={shownMessages}
        messagesLoading={
          !!selectedSession && selectedOnline && messagesLoaded !== selectedSession
        }
        sessionsLoad={
          selectedClient
            ? selectedOnline
              ? (sessionLoad[selectedClient] ?? { state: 'loading' })
              : { state: 'ready' }
            : undefined
        }
        sessionsRefreshing={sessionsRefreshing}
        onRetrySessions={() => refreshSessionLists((n) => n + 1)}
        clientsLoad={clientsLoad}
        onRetryClients={() => {
          setClientsLoad({ state: 'loading' })
          void refresh(token, true).catch((caught) => {
            handleError(caught, token)
            setClientsLoad({ state: 'error', error: errorMessage(caught) })
          })
        }}
        sessionStatus={sessionStatus}
        liveConnection={liveSnap.connection}
        liveCapable={liveCapable}
        liveTick={liveTick}
        onRefreshCatalog={refreshCatalog}
        clientRpc={clientRpc}
        onShell={async (command: string) => {
          const ok = await sessionCall('sessions.shell', { command }, { long: true })
          if (ok) void refreshSession()
          return ok
        }}
        onRevert={async (messageID: string) => {
          const ok = await sessionCall('sessions.revert.stage', { messageID })
          if (ok) {
            setNotice('Reverted. Commit to keep it, or undo.')
            void refreshSession()
          }
          return ok
        }}
        onRevertCommit={async () => {
          const ok = await sessionCall('sessions.revert.commit')
          if (ok) {
            setNotice('Revert committed')
            void refreshSession()
          }
          return ok
        }}
        onRevertClear={async () => {
          const ok = await sessionCall('sessions.revert.clear')
          if (ok) {
            setNotice('Revert undone')
            void refreshSession()
          }
          return ok
        }}
        onFork={async (messageID?: string) => {
          const clientId = clientRef.current
          let forked: Session | null = null
          const ok = await sessionCall<Session>('sessions.fork', messageID ? { messageID } : {}, {
            onResult: (result) => (forked = result),
          })
          const created = forked as Session | null
          if (ok && created && clientRef.current === clientId) {
            setSessions((current) => [created, ...current.filter((s) => s.id !== created.id)])
            setNotice('Forked into a new session')
            return created.id
          }
          return null
        }}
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
        onDismissError={() => setError('')}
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
        onCreateAndPrompt={async (directory, text, extra) => {
          if (actionRef.current) return { id: null, sent: false }
          const requestToken = tokenRef.current
          const clientId = clientRef.current
          if (!clientId) return { id: null, sent: false }
          actionRef.current = true
          setBusy(true)
          setError('')
          try {
            const session = await rpc<Session>(clientId, 'sessions.create', {
              ...(extended && directory ? { directory } : {}),
            })
            if (clientRef.current !== clientId || tokenRef.current !== requestToken)
              return { id: null, sent: false }
            setSessions((current) => [session, ...current.filter((s) => s.id !== session.id)])
            try {
              await rpc(clientId, 'sessions.prompt', {
                sessionID: session.id,
                text,
                ...(extra ?? {}),
              })
            } catch (caught) {
              // The session exists; open it so the text can be sent again there.
              handleError(caught, requestToken)
              selectSession(session.id)
              return { id: session.id, sent: false }
            }
            selectSession(session.id)
            return { id: session.id, sent: true }
          } catch (caught) {
            handleError(caught, requestToken)
            return { id: null, sent: false }
          } finally {
            actionRef.current = false
            setBusy(false)
          }
        }}
        onPrompt={async (text: string, delivery?: Delivery, extra?: PromptExtra) => {
          if (actionRef.current) {
            // Said out loud: a silent false looked like "sending does nothing".
            setError('Another action is still running. Wait a moment, then press Retry.')
            return false
          }
          const params = { text, ...(delivery ? { delivery } : {}), ...(extra ?? {}) }
          const ok = await sessionCall('sessions.prompt', params, { prompt: true })
          if (ok) {
            setNotice('Prompt sent')
            void refreshSession()
          }
          return ok
        }}
        onFilesFind={async (query: string) => {
          const clientId = clientRef.current
          const sessionID = sessionRef.current
          if (!clientId || !sessionID || !atLeast(version, '0.2.8')) return []
          try {
            return await rpc<{ path: string; type: 'file' | 'directory' }[]>(
              clientId,
              'files.find',
              { sessionID, query },
            )
          } catch {
            return []
          }
        }}
        onInboxList={async () => {
          const clientId = clientRef.current
          const sessionID = sessionRef.current
          if (!clientId || !sessionID || !atLeast(version, '0.2.8')) return []
          try {
            return await rpc<any[]>(clientId, 'sessions.inbox', { sessionID })
          } catch {
            return []
          }
        }}
        onInboxUpdate={async (inboxID: string, delivery: Delivery) => {
          return sessionCall('sessions.inbox.update', { inboxID, delivery })
        }}
        onInboxCancel={async (inboxID: string) => {
          return sessionCall('sessions.inbox.cancel', { inboxID })
        }}
        onMcpList={async () => {
          const clientId = clientRef.current
          const sessionID = sessionRef.current
          if (!clientId || !sessionID || !atLeast(version, '0.2.8')) return []
          try {
            return await rpc<any[]>(clientId, 'mcp.list', { sessionID })
          } catch {
            return []
          }
        }}
        onMcpConnect={async (name: string) => {
          return sessionCall('mcp.connect', { name })
        }}
        onMcpDisconnect={async (name: string) => {
          return sessionCall('mcp.disconnect', { name })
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
        onBackground={async () => {
          const ok = await sessionCall('sessions.background')
          if (ok) setNotice('Running tools moved to the background')
          return ok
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
          const clientId = clientRef.current
          // The whole OpenCode export in pieces: any size, and it imports as is.
          if (clientId && sessionID && canChunk(version)) {
            const requestToken = tokenRef.current
            setError('')
            try {
              const file = await exportFile(rpc, clientId, sessionID)
              if (tokenRef.current === requestToken) saveFile(`session-${sessionID}.json`, file)
              return true
            } catch (caught) {
              handleError(caught, requestToken)
              return false
            }
          }
          return sessionCall<unknown>(
            'sessions.export',
            {},
            {
              long: true,
              onResult: (data) => downloadJson(`session-${sessionID}.json`, data),
            },
          )
        }}
        onAutoApprove={async (on) => {
          const ok = await sessionCall<{ autoApprove: boolean; approved: number }>(
            'sessions.autoApprove',
            { on },
            {
              onResult: (result) => {
                setSessionInfo((info) => (info ? { ...info, autoApprove: result.autoApprove } : info))
                if (result.approved) setPermissions([])
              },
            },
          )
          if (ok) {
            setNotice(on ? 'Auto-approve is on for this session and its subagents' : 'Auto-approve is off')
            void loadDetail({ permissions: true, info: true })
          }
          return ok
        }}
        onArchive={async () => {
          const requestToken = tokenRef.current
          const clientId = clientRef.current
          const sessionID = sessionRef.current
          if (!clientId || !sessionID) return false
          setError('')
          try {
            const result = await rpc<{ status: number }>(clientId, 'api.request', {
              method: 'PATCH',
              path: `/api/session/${encodeURIComponent(sessionID)}`,
              body: { archived: true },
            })
            if (result.status !== 204)
              throw new Error(`Could not archive session (HTTP ${result.status}).`)
            if (tokenRef.current !== requestToken || clientRef.current !== clientId) return true
            loadedPages.current = loadedPages.current.filter((session) => session.id !== sessionID)
            setSessions((current) => current.filter((session) => session.id !== sessionID))
            setNotice('Session archived')
            refreshSessionLists((n) => n + 1)
            return true
          } catch (error) {
            if (clientRef.current === clientId) handleError(error, requestToken)
            return false
          }
        }}
        importLimit={canChunk(version) ? null : 1800 * 1024}
        onImportSession={async (source: File | Record<string, unknown>, directory: string, onProgress?: Progress) => {
          const requestToken = tokenRef.current
          const clientId = clientRef.current
          if (!clientId) throw new Error('Select an online OpenCode client.')
          const result: {
            status: number
            data?: { data?: { id?: string; time?: { archived?: number }; parentID?: string } }
          } =
            source instanceof Blob
              ? await importFile(rpc, clientId, source, directory, onProgress)
              : await rpc(clientId, 'api.request', {
                  method: 'POST',
                  path: '/api/experimental/session/import',
                  body: { ...source, location: { directory } },
                })
          if (result.status === 409)
            throw new Error(
              'This export conflicts with an existing session or message on this client. Nothing was overwritten.',
            )
          if (result.status === 400)
            throw new Error(
              'OpenCode rejected the session export. Check that it is a valid OpenCode JSON export.',
            )
          if (result.status === 404)
            throw new Error(
              'OpenCode could not find the required parent session or import endpoint. Import the parent first if this is a child session.',
            )
          const imported = result.data?.data
          if (result.status !== 200 || typeof imported?.id !== 'string')
            throw new Error(`OpenCode did not confirm the import (HTTP ${result.status}).`)
          if (tokenRef.current === requestToken && clientRef.current === clientId) {
            setNotice(
              imported.time?.archived != null
                ? 'Session imported into Archived'
                : imported.parentID
                  ? 'Child session imported'
                  : 'Session imported',
            )
            setSessionQuery('')
            refreshSessionLists((n) => n + 1)
          }
        }}
        onSessionDelete={(clientId, sessionID) =>
          sessionOp(clientId, sessionID, 'Session deleted', () =>
            rpc(clientId, 'sessions.delete', { sessionID }),
          )
        }
        onSessionArchive={(clientId, sessionID) =>
          sessionOp(clientId, sessionID, 'Session archived', async () => {
            const result = await rpc<{ status: number }>(clientId, 'api.request', {
              method: 'PATCH',
              path: `/api/session/${encodeURIComponent(sessionID)}`,
              body: { archived: true },
            })
            if (result.status !== 204)
              throw new Error(`Could not archive session (HTTP ${result.status}).`)
          })
        }
        onSessionMove={async (clientId, sessionID, directory) => {
          const requestToken = tokenRef.current
          setError('')
          try {
            await rpc(clientId, 'sessions.move', { sessionID, directory })
            if (tokenRef.current !== requestToken) return true
            setNotice('Session moved')
            if (clientRef.current === clientId) {
              if (sessionRef.current === sessionID) void refreshSession()
              refreshSessionLists((n) => n + 1)
            }
            return true
          } catch (caught) {
            handleError(caught, requestToken)
            return false
          }
        }}
        onSessionTransfer={async (from, sessionID, to, directory, onProgress) => {
          const requestToken = tokenRef.current
          const chunked = [from, to].every((id) =>
            canChunk(clients.find((c) => c.id === id)?.plugin_version),
          )
          const id = await transferSession(rpc, from, sessionID, to, directory, onProgress, chunked)
          if (tokenRef.current === requestToken) {
            setNotice('Session moved')
            if (clientRef.current === from) {
              loadedPages.current = loadedPages.current.filter(
                (session) => session.id !== sessionID,
              )
              setSessions((current) => current.filter((session) => session.id !== sessionID))
              if (sessionRef.current === sessionID) selectSession('')
            }
            refreshSessionLists((n) => n + 1)
          }
          return id
        }}
        onClientProjects={(clientId) => rpc<Project[]>(clientId, 'projects.list')}
        onClientRpc={rpc}
        onSessionRestored={() => {
          setNotice('Session restored')
          refreshSessionLists((n) => n + 1)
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
            markAnswered(formID)
            setForms((current) => current.filter((form) => form.id !== formID))
            void refreshSession()
          }
          return ok
        }}
        onFormCancel={async (formID: string) => {
          const ok = await sessionCall('forms.cancel', { formID })
          if (ok) {
            markAnswered(formID)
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
        onAbort={(resume?: boolean) => abortSession(resume)}
        onPermission={(requestID, decision: Decision) =>
          perform(async () => {
            await rpc(clientRef.current, 'permissions.reply', {
              sessionID: sessionRef.current,
              requestID,
              decision,
            })
            markAnswered(requestID)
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
        onCreateSandbox={(name) =>
          void perform(async () => {
            // Answers right away; the list shows "creating" until the worker is up.
            await api('/api/sandboxes', 'POST', { name })
            await refresh(token)
          }, 'Creating sandbox. The first one downloads the worker image and can take a few minutes.')
        }
        onSandboxAction={(id, action: SandboxAction) => {
          const path = `/api/sandboxes/${encodeURIComponent(id)}`
          if (action === 'code') {
            if (actionRef.current) return
            // Open the tab inside the click so the popup blocker allows it, then point it at VS Code.
            const tab = window.open('', '_blank')
            void perform(async () => {
              try {
                const { url } = await api<{ url: string }>(`${path}/code`, 'POST')
                if (!tab || tab.closed) {
                  window.open(url, '_blank', 'noopener')
                  return
                }
                tab.opener = null
                tab.location.href = url
              } catch (caught) {
                tab?.close()
                throw caught
              }
            }, 'Opening VS Code in a new tab')
            return
          }
          if (action === 'docker-on' || action === 'docker-off') {
            const enabled = action === 'docker-on'
            void perform(
              async () => {
                await api(`${path}/docker`, 'PUT', { enabled })
                await refresh(token)
              },
              enabled
                ? 'Restarting the sandbox with its own Docker'
                : 'Restarting the sandbox without Docker',
            )
            return
          }
          if (action === 'sync-on' || action === 'sync-off') {
            const enabled = action === 'sync-on'
            void perform(
              async () => {
                await api(`${path}/vscode-sync`, 'PUT', { enabled })
                await refresh(token)
              },
              enabled
                ? 'VS Code settings sync on for this sandbox'
                : 'VS Code settings sync off for this sandbox',
            )
            return
          }
          void perform(
            async () => {
              if (action === 'delete') {
                await api(path, 'DELETE')
              } else {
                await api(`${path}/${action}`, 'POST')
              }
              await refresh(token)
            },
            action === 'recreate'
              ? 'Recreating the container from the latest image. The workspace is kept.'
              : `Sandbox ${action} requested`,
          )
        }}
      />
    </PluginHost>
  )
}
