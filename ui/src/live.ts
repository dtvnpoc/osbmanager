/**
 * One live socket (`/ws/ui`) per browser tab. See docs/events.md.
 *
 * - Status feed: per client, per session state + pending requests (always on).
 * - Session events: only for the sessions some part of the UI watches.
 *
 * Everything in the UI goes through the `live` singleton below.
 */

import { HttpError } from './api'

export type LiveState = 'busy' | 'idle' | 'failed' | 'interrupted'

export type StatusEntry = {
  id: string
  directory?: string
  title?: string
  state: LiveState
  pending: { permissions: number; forms: number; inbox: number }
  updated: number
}

export type LiveEvent = {
  id: string
  type: string
  created: number
  seq: number
  // Event payloads differ per type; readers check fields themselves.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: Record<string, any>
}

/** off: signed out · connecting · live · down: retrying · unauthorized: token refused (4401). */
export type Connection = 'off' | 'connecting' | 'live' | 'down' | 'unauthorized'

export type LiveSnapshot = {
  connection: Connection
  /** client id -> session id -> status */
  status: ReadonlyMap<string, ReadonlyMap<string, StatusEntry>>
  /** Goes up when the manager says this user's access changed (close 4403). */
  accessEpoch?: number
}

type Sub = {
  client: string
  session: string
  onEvents?: (events: LiveEvent[]) => void
  onGap?: () => void
}

const MAX_WATCH = 20

/** The session an event belongs to, if any. */
export function eventSession(event: LiveEvent): string | undefined {
  const data = event.data ?? {}
  return data.sessionID ?? data.form?.sessionID ?? data.info?.sessionID ?? data.session?.id
}

class LiveManager {
  private token = ''
  private ws: WebSocket | null = null
  private attempt = 0
  private retryTimer: number | undefined
  private flushTimer: number | undefined
  private dirty = new Set<string>()
  /** client -> session -> how many parts of the UI watch it */
  private watches = new Map<string, Map<string, number>>()
  /** What was last sent per client, so unchanged sets are not resent. */
  private sent = new Map<string, string>()
  private subs = new Set<Sub>()
  private storeListeners = new Set<() => void>()
  private clientListeners = new Set<() => void>()
  private catalogListeners = new Set<(client: string) => void>()
  private vscodeListeners = new Set<(revision: number) => void>()
  private statusListeners = new Set<(client: string, entries: StatusEntry[], removed: string[], full: boolean) => void>()
  private snapshot: LiveSnapshot = { connection: 'off', status: new Map() }
  private inflate: Inflater | null = null

  constructor() {
    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => this.retryNow())
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') this.retryNow()
      })
    }
  }

  /* ----- lifecycle ----- */

  start(token: string) {
    if (!token) return this.stop()
    if (token === this.token && this.snapshot.connection !== 'off') return
    this.stop()
    this.token = token
    this.connect()
  }

  stop() {
    this.token = ''
    window.clearTimeout(this.retryTimer)
    const ws = this.ws
    this.ws = null
    if (ws) {
      ws.onclose = null
      try {
        ws.close()
      } catch {
        /* already closed */
      }
    }
    this.sent.clear()
    this.update({ connection: 'off', status: new Map() })
  }

  private retryNow() {
    if (this.token && this.snapshot.connection === 'down' && !this.ws) {
      window.clearTimeout(this.retryTimer)
      this.connect()
    }
  }

  private connect() {
    if (!this.token || this.ws) return
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    let ws: WebSocket
    try {
      // zlib-stream: the manager compresses every frame into one shared stream.
      const zlib = typeof DecompressionStream === 'function'
      ws = new WebSocket(`${proto}//${window.location.host}/ws/ui${zlib ? '?compress=zlib' : ''}`)
      ws.binaryType = 'arraybuffer'
      this.inflate = zlib ? new Inflater((frame) => this.ws === ws && this.handle(frame)) : null
    } catch {
      this.scheduleRetry()
      return
    }
    this.ws = ws
    this.sent.clear()
    if (this.snapshot.connection !== 'down') this.update({ ...this.snapshot, connection: 'connecting' })

    ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token: this.token }))
    ws.onmessage = (message) => {
      if (message.data instanceof ArrayBuffer) {
        this.inflate?.push(new Uint8Array(message.data))
        return
      }
      let frame: unknown
      try {
        frame = JSON.parse(String(message.data))
      } catch {
        return
      }
      this.handle(frame as Record<string, unknown>)
    }
    ws.onclose = (event) => {
      if (this.ws !== ws) return
      this.ws = null
      this.inflate?.close()
      this.inflate = null
      this.sent.clear()
      if (event.code === 4401) {
        this.update({ ...this.snapshot, connection: 'unauthorized' })
        return
      }
      if (event.code === 4403) {
        // An admin changed this user's access: drop clients they lost and
        // reconnect at once for a fresh snapshot.
        this.update({
          connection: 'down',
          status: new Map(),
          accessEpoch: (this.snapshot.accessEpoch ?? 0) + 1,
        })
        this.attempt = 0
        window.clearTimeout(this.retryTimer)
        this.retryTimer = window.setTimeout(() => this.connect(), 200)
        return
      }
      this.update({ ...this.snapshot, connection: 'down' })
      this.scheduleRetry()
    }
  }

  private scheduleRetry() {
    if (!this.token) return
    window.clearTimeout(this.retryTimer)
    const base = Math.min(30_000, 1_000 * 2 ** this.attempt)
    this.attempt = Math.min(this.attempt + 1, 6)
    this.retryTimer = window.setTimeout(() => this.connect(), base * (0.75 + Math.random() * 0.5))
  }

  /* ----- incoming frames ----- */

  private handle(frame: Record<string, unknown>) {
    switch (frame.type) {
      case 'ready': {
        this.attempt = 0
        this.update({ ...this.snapshot, connection: 'live' })
        for (const client of this.watches.keys()) this.dirty.add(client)
        this.flush()
        // Anything could have happened while we were away: every watcher refetches once.
        for (const sub of this.subs) sub.onGap?.()
        for (const listener of this.clientListeners) listener()
        return
      }
      case 'status': {
        const client = String(frame.client ?? '')
        if (!client) return
        const sessions = Array.isArray(frame.sessions) ? (frame.sessions as StatusEntry[]) : []
        const removed = Array.isArray(frame.removed) ? (frame.removed as string[]) : []
        const full = !!frame.full
        const status = new Map(this.snapshot.status)
        const map = new Map(full ? [] : (status.get(client) ?? []))
        for (const id of removed) map.delete(id)
        for (const entry of sessions) {
          if (!entry?.id) continue
          map.set(entry.id, {
            ...entry,
            pending: {
              permissions: entry.pending?.permissions ?? 0,
              forms: entry.pending?.forms ?? 0,
              inbox: entry.pending?.inbox ?? 0,
            },
          })
        }
        status.set(client, map)
        this.update({ ...this.snapshot, status })
        for (const listener of this.statusListeners) listener(client, sessions, removed, full)
        return
      }
      case 'clients': {
        for (const listener of this.clientListeners) listener()
        return
      }
      case 'catalog': {
        // Agents, models, providers, logins, plugins or MCP servers of one client changed.
        const client = String(frame.client ?? '')
        if (!client) return
        for (const listener of this.catalogListeners) listener(client)
        return
      }
      case 'vscode.profile': {
        // The shared VS Code profile (settings, keybindings, extensions) has a new revision.
        const revision = Number(frame.revision ?? 0)
        for (const listener of this.vscodeListeners) listener(revision)
        return
      }
      case 'events': {
        const client = String(frame.client ?? '')
        const events = Array.isArray(frame.events) ? (frame.events as LiveEvent[]) : []
        if (!client || !events.length) return
        for (const sub of this.subs) {
          if (sub.client !== client || !sub.onEvents) continue
          const mine = events.filter((event) => {
            const session = eventSession(event)
            return !session || session === sub.session
          })
          if (mine.length) sub.onEvents(mine)
        }
        return
      }
      case 'gap': {
        const client = String(frame.client ?? '')
        const session = typeof frame.session === 'string' ? frame.session : ''
        for (const sub of this.subs) {
          if (sub.client === client && (!session || sub.session === session)) sub.onGap?.()
        }
        return
      }
    }
  }

  /* ----- watching ----- */

  /** Subscribes to live events for a session. Reference counted; release when done. */
  watch(client: string, session: string) {
    if (!client || !session) return () => {}
    let map = this.watches.get(client)
    if (!map) this.watches.set(client, (map = new Map()))
    map.set(session, (map.get(session) ?? 0) + 1)
    this.markDirty(client)
    let released = false
    return () => {
      if (released) return
      released = true
      const current = this.watches.get(client)
      if (!current) return
      const count = (current.get(session) ?? 1) - 1
      if (count > 0) current.set(session, count)
      else current.delete(session)
      this.markDirty(client)
    }
  }

  private markDirty(client: string) {
    this.dirty.add(client)
    // Batch so unmount + remount in one render does not flap the plugin's events socket.
    window.clearTimeout(this.flushTimer)
    this.flushTimer = window.setTimeout(() => this.flush(), 60)
  }

  private flush() {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN || this.snapshot.connection !== 'live') return
    for (const client of this.dirty) {
      const sessions = Array.from(this.watches.get(client)?.keys() ?? []).slice(-MAX_WATCH)
      const key = sessions.slice().sort().join(',')
      if (this.sent.get(client) === key) continue
      if (!sessions.length && !this.sent.has(client)) continue
      try {
        ws.send(JSON.stringify({ type: 'watch', client, sessions }))
        if (sessions.length) this.sent.set(client, key)
        else this.sent.delete(client)
      } catch {
        /* socket closing, ready will resend */
      }
    }
    this.dirty.clear()
  }

  /** Receives events (and gap notices) for one session. Does not watch by itself. */
  subscribe(sub: Sub) {
    this.subs.add(sub)
    return () => {
      this.subs.delete(sub)
    }
  }

  /** "clients" frames: the client list changed. Also fires after every (re)connect. */
  onClients(listener: () => void) {
    this.clientListeners.add(listener)
    return () => {
      this.clientListeners.delete(listener)
    }
  }

  /** "catalog" frames: that client's agents, models, providers, plugins or MCP servers changed. */
  onCatalog(listener: (client: string) => void) {
    this.catalogListeners.add(listener)
    return () => {
      this.catalogListeners.delete(listener)
    }
  }

  /** "vscode.profile" frames: the VS Code settings sync profile changed. */
  onVscodeProfile(listener: (revision: number) => void) {
    this.vscodeListeners.add(listener)
    return () => {
      this.vscodeListeners.delete(listener)
    }
  }

  onStatus(listener: (client: string, entries: StatusEntry[], removed: string[], full: boolean) => void) {
    this.statusListeners.add(listener)
    return () => {
      this.statusListeners.delete(listener)
    }
  }

  /* ----- store for useSyncExternalStore ----- */

  private update(next: LiveSnapshot) {
    this.snapshot = next
    for (const listener of this.storeListeners) listener()
  }

  subscribeStore = (listener: () => void) => {
    this.storeListeners.add(listener)
    return () => {
      this.storeListeners.delete(listener)
    }
  }

  getSnapshot = () => this.snapshot
}

export const live = new LiveManager()

/** Needs-you count for a status entry. */
export function needsYou(entry: StatusEntry | undefined) {
  return entry ? entry.pending.permissions + entry.pending.forms : 0
}

/**
 * One zlib stream for a whole connection (`/ws/ui?compress=zlib`): each binary
 * frame is the next chunk; the output is 4-byte big-endian length + JSON.
 */
class Inflater {
  private writer: WritableStreamDefaultWriter<BufferSource>
  private buffer = new Uint8Array(0)
  private closed = false

  constructor(private readonly onFrame: (frame: Record<string, unknown>) => void) {
    const stream = new DecompressionStream('deflate')
    this.writer = stream.writable.getWriter()
    void this.read(stream.readable.getReader())
  }

  push(chunk: Uint8Array<ArrayBuffer>) {
    if (!this.closed) this.writer.write(chunk).catch(() => this.close())
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.writer.abort().catch(() => undefined)
  }

  private async read(reader: ReadableStreamDefaultReader<Uint8Array>) {
    const decoder = new TextDecoder()
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done || this.closed) return
        const joined = new Uint8Array(this.buffer.length + value.length)
        joined.set(this.buffer)
        joined.set(value, this.buffer.length)
        let at = 0
        while (joined.length - at >= 4) {
          const size = new DataView(joined.buffer, at, 4).getUint32(0)
          if (joined.length - at - 4 < size) break
          const text = decoder.decode(joined.subarray(at + 4, at + 4 + size))
          at += 4 + size
          try {
            this.onFrame(JSON.parse(text) as Record<string, unknown>)
          } catch {
            /* one bad frame */
          }
        }
        this.buffer = joined.slice(at)
      }
    } catch {
      /* closed */
    }
  }
}
