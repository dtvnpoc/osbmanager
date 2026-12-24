/*
 * Runs one OpenCode GUI plugin inside a dedicated Web Worker.
 *
 * The plugin's TS/TSX files are compiled here with sucrase and evaluated here, never on the page.
 * The worker has no DOM, no sessionStorage and no admin token. Network APIs are removed before any
 * plugin code runs, so the only way out is postMessage to the host, which validates everything.
 */
import { transform } from 'sucrase'
import type {
  BundleFile,
  CommandInfo,
  DialogInfo,
  HostState,
  HostToWorker,
  Manifest,
  RpcReply,
  SlotInfo,
  UiChild,
  UiTree,
  WorkerToHost,
} from './protocol'
import { SUPPORTED_SLOTS } from './protocol'

/* ---------- capture what the runtime needs, then lock the scope down ---------- */

const scope = self as unknown as Record<string, unknown> & {
  postMessage: (message: unknown) => void
  addEventListener: (type: string, listener: (event: MessageEvent) => void) => void
}
const post = scope.postMessage.bind(scope) as (message: WorkerToHost) => void
const listen = scope.addEventListener.bind(scope)
const nativeSetTimeout = setTimeout
const nativeClearTimeout = clearTimeout
const nativeSetInterval = setInterval
const nativeClearInterval = clearInterval
const nativeConsole = console

const BLOCKED_GLOBALS = [
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'WebSocketStream',
  'EventSource',
  'importScripts',
  'indexedDB',
  'caches',
  'BroadcastChannel',
  'Worker',
  'SharedWorker',
  'WebTransport',
  'RTCPeerConnection',
  'Request',
  'Response',
]

for (const name of BLOCKED_GLOBALS) {
  try {
    Object.defineProperty(scope, name, {
      value: undefined,
      writable: false,
      configurable: false,
    })
  } catch {
    // Some engines keep a few of these non-configurable; they are still unusable without a token.
  }
}

/* ---------- state ---------- */

const CONTRACT = '1.23'
const FRAGMENT = Symbol('rune.fragment')

let pluginId = ''
let manifest: Manifest | null = null
let state: HostState = {
  route: { kind: 'home', server: null, directory: null, sessionId: null },
  connected: false,
  serverName: '',
  sessions: [],
  locale: 'en',
  reducedMotion: false,
}
let storeData: Record<string, unknown> = {}
const abort = new AbortController()

/* ---------- logging ---------- */

function describe(value: unknown): string {
  if (value instanceof Error) return value.stack || value.message
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

const consoleLines: { level: string; text: string; time: number }[] = []

function log(level: 'log' | 'warn' | 'error', args: unknown[]) {
  const text = args.map(describe).join(' ').slice(0, 4000)
  consoleLines.push({ level, text, time: Date.now() })
  if (consoleLines.length > 200) consoleLines.shift()
  post({ type: 'log', level, text })
}

const pluginConsole = {
  log: (...args: unknown[]) => log('log', args),
  info: (...args: unknown[]) => log('log', args),
  debug: (...args: unknown[]) => log('log', args),
  warn: (...args: unknown[]) => log('warn', args),
  error: (...args: unknown[]) => log('error', args),
}

const warned = new Set<string>()

function warnOnce(key: string, message: string) {
  if (warned.has(key)) return
  warned.add(key)
  log('warn', [message])
}

function reportError(error: unknown, fatal = false) {
  post({ type: 'error', message: describe(error).slice(0, 4000), fatal })
}

/* ---------- redraw scheduling ---------- */

let renderQueued = false

function requestRender() {
  if (renderQueued) return
  renderQueued = true
  nativeSetTimeout(() => {
    renderQueued = false
    renderAll()
  }, 0)
}

/** Runs plugin code; whatever happens, the window redraws afterwards. */
function guarded<T>(fn: () => T): T | undefined {
  try {
    const result = fn()
    if (result && typeof (result as { then?: unknown }).then === 'function') {
      ;(result as unknown as Promise<unknown>).then(
        () => requestRender(),
        (error) => {
          reportError(error)
          requestRender()
        },
      )
    }
    return result
  } catch (error) {
    reportError(error)
    return undefined
  } finally {
    requestRender()
  }
}

/* ---------- signals ---------- */

type Listener = (...args: unknown[]) => void

function createSignal() {
  const listeners = new Set<{ fn: Listener; once: boolean; connected: boolean }>()
  let version = 0

  const connect = (fn: Listener, once: boolean) => {
    const entry = { fn, once, connected: true }
    listeners.add(entry)
    return {
      get Connected() {
        return entry.connected
      },
      Disconnect() {
        entry.connected = false
        listeners.delete(entry)
      },
    }
  }

  return {
    Connect: (fn: Listener) => connect(fn, false),
    Once: (fn: Listener) => connect(fn, true),
    Wait: () =>
      new Promise((resolve) => {
        connect((...args) => resolve(args.length <= 1 ? args[0] : args), true)
      }),
    Fire: (...args: unknown[]) => {
      version += 1
      for (const entry of [...listeners]) {
        if (entry.once) {
          entry.connected = false
          listeners.delete(entry)
        }
        guarded(() => entry.fn(...args))
      }
      requestRender()
    },
    Version: () => version,
  }
}

type PluginSignal = ReturnType<typeof createSignal>

/** A signal that never fires, for services the manager cannot back. */
const deadSignal = createSignal()

/* ---------- timers and tasks ---------- */

const pluginSetTimeout = (callback: (...args: unknown[]) => unknown, ms = 0, ...args: unknown[]) =>
  nativeSetTimeout(() => guarded(() => callback(...args)), ms) as unknown as number

const pluginSetInterval = (callback: (...args: unknown[]) => unknown, ms = 0, ...args: unknown[]) =>
  nativeSetInterval(() => guarded(() => callback(...args)), Math.max(16, ms)) as unknown as number

const task = {
  get signal() {
    return abort.signal
  },
  spawn(callback: (...args: unknown[]) => unknown, ...args: unknown[]) {
    let cancelled = false
    nativeSetTimeout(() => {
      if (!cancelled) guarded(() => callback(...args))
    }, 0)
    return {
      cancel() {
        cancelled = true
      },
    }
  },
  defer(callback: (...args: unknown[]) => unknown, ...args: unknown[]) {
    return task.spawn(callback, ...args)
  },
  delay(seconds: number, callback: (...args: unknown[]) => unknown, ...args: unknown[]) {
    const handle = nativeSetTimeout(
      () => guarded(() => callback(...args)),
      Math.max(0, seconds) * 1000,
    )
    return {
      cancel() {
        nativeClearTimeout(handle)
      },
    }
  },
  wait(seconds = 0) {
    const start = Date.now()
    return new Promise<number>((resolve) => {
      nativeSetTimeout(
        () => {
          resolve((Date.now() - start) / 1000)
          requestRender()
        },
        Math.max(0, seconds) * 1000,
      )
    })
  },
  cancel(handle: { cancel?: () => void } | undefined) {
    handle?.cancel?.()
  },
}

/* ---------- JSX ---------- */

type Node = {
  __rune: true
  t: string | typeof FRAGMENT
  p: Record<string, unknown>
  c: unknown[]
}

function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && (value as Node).__rune === true
}

function __rune_jsx(
  tag: string | typeof FRAGMENT | ((props: Record<string, unknown>) => unknown),
  props: Record<string, unknown> | null,
  ...children: unknown[]
): unknown {
  if (typeof tag === 'function') {
    const next = { ...(props ?? {}) }
    if (children.length > 0) next.children = children.length === 1 ? children[0] : children
    return tag(next)
  }
  const own = { ...(props ?? {}) }
  const fromProps = own.children
  delete own.children
  const kids = children.length > 0 ? children : fromProps === undefined ? [] : [fromProps]
  return { __rune: true, t: tag, p: own, c: kids } satisfies Node
}

const ui = new Proxy(
  {},
  {
    get(_target, name) {
      if (typeof name !== 'string') return undefined
      return (a?: Record<string, unknown>, b?: unknown, c?: unknown) => {
        if (b === undefined || Array.isArray(b) || typeof b !== 'object' || b === null) {
          return __rune_jsx(name, a ?? null, ...(b === undefined ? [] : [b]))
        }
        return __rune_jsx(
          name,
          { ...(a ?? {}), ...(b as Record<string, unknown>) },
          ...(c === undefined ? [] : [c]),
        )
      }
    },
  },
)

/* ---------- editors (for <field>) ---------- */

type PluginEditor = {
  __editorId: number
  Text: () => string
  SetText: (next: string) => void
  __apply: (kind: string, value: string) => void
  [member: string]: unknown
}

const editors: PluginEditor[] = []

function createEditor(initial = ''): PluginEditor {
  let text = String(initial)
  let version = 0
  let focused = false
  const Changed = createSignal()
  const Submitted = createSignal()
  const FocusChanged = createSignal()
  const KeyPressed = createSignal()
  const editor = {
    __editorId: editors.length,
    Text: () => text,
    SetText(next: string) {
      text = String(next)
      version += 1
      requestRender()
    },
    Version: () => version,
    Focus() {
      focused = true
    },
    Blur() {
      focused = false
    },
    SelectAll() {},
    Focused: () => focused,
    Selection: () => ({ start: text.length, stop: text.length }),
    SetSelection() {},
    SelectionUtf16: () => ({ anchor: text.length, focus: text.length }),
    SetSelectionUtf16: () => false,
    Insert(more: string) {
      editor.SetText(text + String(more))
      Changed.Fire(text)
    },
    Undo() {},
    Redo() {},
    Changed,
    Submitted,
    FocusChanged,
    KeyPressed,
    /** Called by the host when the user types or submits. */
    __apply(kind: string, value: string) {
      if (kind === 'submit') {
        Submitted.Fire(value)
        return
      }
      text = value
      version += 1
      Changed.Fire(value)
    },
  }
  editors.push(editor)
  return editor
}

/* ---------- serializing trees (handlers become numbers) ---------- */

type RenderSlot = {
  key: string
  handlers: ((event: Record<string, unknown>) => unknown)[]
  memo: Map<string, { version: unknown; node: unknown }>
  last: string
}

const renderSlots = new Map<string, RenderSlot>()

function slotFor(key: string): RenderSlot {
  let slot = renderSlots.get(key)
  if (!slot) {
    slot = { key, handlers: [], memo: new Map(), last: '' }
    renderSlots.set(key, slot)
  }
  return slot
}

function serializeValue(value: unknown, slot: RenderSlot, depth: number): unknown {
  if (typeof value === 'function') {
    const id = slot.handlers.length
    slot.handlers.push(value as (event: Record<string, unknown>) => unknown)
    return { __h: id }
  }
  if (value === null || typeof value !== 'object') {
    return typeof value === 'bigint' || typeof value === 'symbol' ? undefined : value
  }
  if (depth > 4) return undefined
  if (typeof (value as PluginEditor).__editorId === 'number') {
    const editor = value as PluginEditor
    const id = slot.handlers.length
    slot.handlers.push((event) => {
      const kind = typeof event.kind === 'string' ? event.kind : 'change'
      editor.__apply(kind, typeof event.text === 'string' ? event.text : '')
    })
    return { __editor: id, text: editor.Text() }
  }
  if (Array.isArray(value)) return value.map((item) => serializeValue(item, slot, depth + 1))
  if (isNode(value)) return undefined
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    const next = serializeValue(item, slot, depth + 1)
    if (next !== undefined) out[key] = next
  }
  return out
}

function serializeChildren(children: unknown[], slot: RenderSlot, depth: number, out: UiChild[]) {
  for (const child of children) {
    if (child === null || child === undefined || child === false || child === true) continue
    if (Array.isArray(child)) {
      serializeChildren(child, slot, depth, out)
    } else if (typeof child === 'string' || typeof child === 'number') {
      out.push(String(child))
    } else if (isNode(child)) {
      if (child.t === FRAGMENT) {
        serializeChildren(child.c, slot, depth, out)
      } else {
        const tree = serializeNode(child, slot, depth + 1)
        if (tree) out.push(tree)
      }
    }
  }
}

function serializeNode(node: Node, slot: RenderSlot, depth: number): UiTree | null {
  if (depth > 64) return null
  if (node.t === FRAGMENT) {
    const children: UiChild[] = []
    serializeChildren(node.c, slot, depth, children)
    return { t: 'box', p: {}, c: children }
  }
  const props: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(node.p)) {
    if (key === 'key' && (typeof value === 'string' || typeof value === 'number')) {
      props.key = String(value)
      continue
    }
    const next = serializeValue(value, slot, 0)
    if (next !== undefined) props[key] = next
  }
  const children: UiChild[] = []
  serializeChildren(node.c, slot, depth, children)
  return { t: node.t, p: props, c: children }
}

function makeView(slot: RenderSlot) {
  const used = new Set<string>()
  return {
    used,
    view: {
      dark: true,
      get reducedMotion() {
        return state.reducedMotion
      },
      Memo(key: string, version: unknown, build: () => unknown) {
        const memoKey = String(key)
        used.add(memoKey)
        const cached = slot.memo.get(memoKey)
        if (cached && Object.is(cached.version, version)) return cached.node
        const node = build() ?? null
        slot.memo.set(memoKey, { version, node })
        return node
      },
      Handler<T>(callback: T): T {
        return callback
      },
    },
  }
}

/* ---------- contributions ---------- */

type SlotSpec = {
  id: string
  at: string
  order?: number
  render: (view: unknown, props: Record<string, unknown>) => unknown
}

type CommandSpec = {
  id: string
  title: string
  description?: string
  slash?: { name: string; arguments?: boolean }
  enabled?: boolean | (() => boolean)
  hidden?: boolean | (() => boolean)
  run: (input?: string) => unknown
}

type DialogSpec = {
  id: string
  title?: string
  size?: string
  render: (view: unknown, props: Record<string, unknown>) => unknown
  onDismiss?: () => void
}

const slots = new Map<string, SlotSpec>()
const commands = new Map<string, CommandSpec>()
const dialogs = new Map<string, DialogSpec>()
const dialogStack: { id: string; data: unknown }[] = []
let started = false

function slotInfos(): SlotInfo[] {
  return [...slots.values()].map((spec) => ({ id: spec.id, at: spec.at, order: spec.order ?? 0 }))
}

function commandInfos(): CommandInfo[] {
  const out: CommandInfo[] = []
  for (const spec of commands.values()) {
    try {
      const hidden = typeof spec.hidden === 'function' ? spec.hidden() : spec.hidden
      if (hidden) continue
    } catch {
      // A broken `hidden` callback leaves the command visible.
    }
    out.push({
      id: spec.id,
      title: spec.title,
      description: spec.description,
      slash: spec.slash?.name,
      slashArguments: spec.slash?.arguments === true,
    })
  }
  return out
}

function dialogInfos(): DialogInfo[] {
  return [...dialogs.values()].map((spec) => ({ id: spec.id, title: spec.title, size: spec.size }))
}

let registerQueued = false

function announceContributions() {
  if (!started || registerQueued) return
  registerQueued = true
  nativeSetTimeout(() => {
    registerQueued = false
    post({ type: 'register', slots: slotInfos(), commands: commandInfos(), dialogs: dialogInfos() })
  }, 0)
}

function contribution(remove: () => void) {
  return {
    Withdraw() {
      remove()
      announceContributions()
      requestRender()
    },
    Refresh() {
      requestRender()
    },
  }
}

/* ---------- rendering ---------- */

function slotProps(): Record<string, unknown> {
  const { route } = state
  return {
    server: route.server ?? undefined,
    directory: route.directory ?? undefined,
    sessionId: route.sessionId ?? undefined,
    active: true,
    compact: false,
    draft: route.kind !== 'session',
  }
}

function renderKey(key: string, build: (view: unknown) => unknown) {
  const slot = slotFor(key)
  slot.handlers = []
  const { view, used } = makeView(slot)
  let tree: UiTree | null = null
  try {
    const node = build(view)
    if (isNode(node)) tree = serializeNode(node, slot, 0)
  } catch (error) {
    reportError(error)
    tree = null
  }
  for (const memoKey of [...slot.memo.keys()]) {
    if (!used.has(memoKey)) slot.memo.delete(memoKey)
  }
  const text = JSON.stringify(tree)
  if (text === slot.last) return
  slot.last = text
  post({ type: 'render', key, tree })
}

function renderAll() {
  if (!started) return
  const props = slotProps()
  const supported = new Set<string>(SUPPORTED_SLOTS)

  for (const spec of slots.values()) {
    if (!supported.has(spec.at)) continue
    renderKey(`slot:${spec.id}`, (view) => spec.render(view, { ...props }))
  }

  const top = dialogStack[dialogStack.length - 1]
  if (top) {
    const spec = dialogs.get(top.id)
    if (spec) {
      renderKey(`dialog:${spec.id}`, (view) =>
        spec.render(view, {
          data: top.data ?? {},
          close: () => closeDialog(),
          id: spec.id,
        }),
      )
    }
  }
}

/* ---------- dialogs ---------- */

function openDialog(id: string, data?: unknown) {
  if (!dialogs.has(id)) {
    warnOnce(`dialog:${id}`, `Dialog "${id}" is not registered`)
    return
  }
  const existing = dialogStack.findIndex((item) => item.id === id)
  if (existing >= 0) dialogStack.splice(existing, 1)
  dialogStack.push({ id, data })
  renderSlots.get(`dialog:${id}`)?.memo.clear()
  const slot = renderSlots.get(`dialog:${id}`)
  if (slot) slot.last = ''
  post({ type: 'dialog', action: 'open', id })
  requestRender()
}

function closeDialog(id?: string) {
  const index = id ? dialogStack.findIndex((item) => item.id === id) : dialogStack.length - 1
  if (index < 0) return
  const [closed] = dialogStack.splice(index, 1)
  const spec = dialogs.get(closed.id)
  if (spec?.onDismiss) guarded(() => spec.onDismiss?.())
  post({ type: 'dialog', action: 'close', id: closed.id })
  const next = dialogStack[dialogStack.length - 1]
  if (next) post({ type: 'dialog', action: 'open', id: next.id })
  requestRender()
}

/** Built-in confirm/alert/prompt/select dialogs, drawn with the plugin's own renderer. */
let builtinCount = 0

function builtinDialog<T>(
  title: string,
  build: (finish: (value: T) => void) => (view: unknown) => unknown,
  fallback: T,
): Promise<T> {
  return new Promise<T>((resolve) => {
    const id = `__builtin.${++builtinCount}`
    let done = false
    const finish = (value: T) => {
      if (done) return
      done = true
      dialogs.delete(id)
      closeDialog(id)
      resolve(value)
    }
    dialogs.set(id, {
      id,
      title,
      size: 'small',
      render: build(finish),
      onDismiss: () => {
        if (!done) {
          done = true
          dialogs.delete(id)
          resolve(fallback)
        }
      },
    })
    openDialog(id)
  })
}

type ConfirmSpec = {
  title: string
  body?: string
  confirmLabel?: string
  cancelLabel?: string
  destructive?: boolean
  initial?: string
  placeholder?: string
  secret?: boolean
  options?: { value: string; label: string }[]
  items?: { value?: string; id?: string; label?: string; title?: string }[]
}

const j = __rune_jsx

function dialogBody(spec: ConfirmSpec, extra: unknown[], buttons: unknown[]) {
  return j(
    'col',
    { gap: 12, pad: 16, w: 'full' },
    j('text', { weight: 'semibold', size: 14 }, spec.title),
    spec.body ? j('text', { color: 'text-weak' }, spec.body) : null,
    ...extra,
    j('row', { justify: 'end', gap: 8 }, ...buttons),
  )
}

/* ---------- services ---------- */

const ROUTE_KIND = { home: 'home', session: 'session', settings: 'settings', other: 'other' }

function routeInfo() {
  const { route } = state
  return {
    kind: ROUTE_KIND[route.kind] ?? 'home',
    server: route.server ?? undefined,
    directory: route.directory ?? undefined,
    sessionId: route.sessionId ?? undefined,
  }
}

function sessionInfo(session: HostState['sessions'][number]) {
  return {
    id: session.id,
    serverId: state.route.server ?? '',
    directory: session.directory,
    title: session.title,
    busy: session.busy,
    version: 0,
    messagesVersion: 0,
    cost: 0,
  }
}

const serverConnected = createSignal()
const serversChanged = createSignal()
const routeChanged = createSignal()
const sessionsChanged = createSignal()
const routedChanged = createSignal()
const localeChanged = createSignal()
const reducedMotionChanged = createSignal()
const themeChanged = createSignal()
const i18nChanged = createSignal()

let rpcCounter = 0
const pendingRpc = new Map<number, (reply: RpcReply) => void>()

const NOT_AVAILABLE: RpcReply = {
  ok: false,
  status: 0,
  text: '',
  error: 'Not available in OSB Manager',
}

function rpc(
  rpcID: string,
  method: string,
  input: unknown,
  timeoutSeconds?: number,
  directory?: string,
) {
  return new Promise<RpcReply>((resolve) => {
    const id = ++rpcCounter
    const timeoutMs = Math.min(30, Math.max(1, timeoutSeconds ?? 30)) * 1000 + 2000
    const timer = nativeSetTimeout(() => {
      if (pendingRpc.delete(id)) {
        resolve({ ok: false, status: 0, text: '', error: 'Timed out' })
        requestRender()
      }
    }, timeoutMs)
    pendingRpc.set(id, (reply) => {
      nativeClearTimeout(timer)
      resolve(reply)
    })
    post({ type: 'rpc', id, rpcID, method, input, ...(directory ? { directory } : {}) })
  })
}

function storeKey(name: string) {
  return String(name).slice(0, 120)
}

function storeValue<T>(name: string, defaultValue: T, persist: boolean) {
  const key = storeKey(name)
  let value: T = persist && key in storeData ? (storeData[key] as T) : defaultValue
  let version = 0
  const Changed = createSignal()
  return {
    Get: () => value,
    Set(next: T) {
      value = next
      version += 1
      if (persist) {
        storeData[key] = next
        post({ type: 'store-set', key, value: next })
      }
      Changed.Fire(next)
    },
    Version: () => version,
    Changed,
  }
}

const TOKEN_COLORS: Record<string, string> = {
  'bg-base': '#161616',
  'bg-weak': '#121212',
  'bg-strong': '#080808',
  'surface-1': '#1d1d1d',
  'surface-2': '#242424',
  'surface-3': '#2c2c2c',
  'surface-4': '#343434',
  accent: '#ededed',
  'text-strong': '#ffffff',
  'text-base': '#ededed',
  'text-weak': '#a1a1a1',
  'text-weaker': '#8a8a8a',
}

function makeServices(): Record<string, unknown> {
  const canRpc = manifest?.capabilities.includes('server-rpc') ?? false

  const Server = {
    RequestAsync: async () => NOT_AVAILABLE,
    Resource: () => ({
      Get: () => null,
      State: () => 'error',
      Error: () => 'Not available in OSB Manager',
      Version: () => 0,
      Refresh() {},
      Changed: deadSignal,
    }),
    Invalidate() {},
    OnEvent: () => deadSignal,
    EncodeUri: (text: string) => encodeURIComponent(String(text)),
    Version: () => null,
    IsLocal: () => false,
    IsLive: () => state.connected,
    CanWrite: () => state.connected,
    PairAsync: async () => null,
    async RpcAsync(
      rpcId: string,
      method: string,
      input?: unknown,
      options?: { timeout?: number; directory?: string },
    ): Promise<RpcReply> {
      if (!canRpc) {
        warnOnce('rpc-cap', 'Server.RpcAsync needs the "server-rpc" capability in plugin.toml')
        return { ...NOT_AVAILABLE, error: 'The plugin does not declare the server-rpc capability' }
      }
      if (!state.connected) return { ok: false, status: 0, text: '', error: 'Client is offline' }
      // Run in the folder the plugin asked for (its route scope); otherwise
      // the routed session's folder, so plugin data follows what is on screen.
      const directory =
        typeof options?.directory === 'string' && options.directory
          ? options.directory
          : (state.sessions.find((s) => s.id === state.route.sessionId)?.directory ??
            state.route.directory ??
            undefined)
      return rpc(String(rpcId), String(method), input, options?.timeout, directory || undefined)
    },
    Connected: serverConnected,
  }

  const Servers = {
    List: () =>
      state.route.server
        ? [
            {
              key: state.route.server,
              name: state.serverName || state.route.server,
              state: state.connected ? 'ready' : 'stopped',
              isLocal: false,
              current: true,
            },
          ]
        : [],
    Current: () => state.route.server,
    Health: () => null,
    Connect() {},
    Endpoint: () => null,
    Changed: serversChanged,
  }

  const App = {
    Version: '2.6.7-osb',
    Channel: 'stable',
    Platform: 'web',
    Locale: () => state.locale,
    Arg: () => null,
    LogsDir: () => null,
    DownloadsDir: () => null,
    ReducedMotion: () => state.reducedMotion,
    Announce() {},
    LocaleChanged: localeChanged,
    ReducedMotionChanged: reducedMotionChanged,
    CliCommand: () => null,
    HostWindowCount: () => 1,
    PluginOptions: () => ({}),
    PluginDataDir: () => '',
    TempDir: () => '',
    ReadDataFileAsync: async () => null,
    ReadDataBytesAsync: async () => null,
    WriteDataFileAsync: async () => ({ ok: false, error: 'Not available in OSB Manager' }),
    ListDataDirAsync: async () => null,
    DeleteDataFileAsync: async () => false,
    SetBadge() {},
    BeforeQuit: deadSignal,
    HostWindowClosed: deadSignal,
    Route: () => routeInfo(),
    RouteChanged: routeChanged,
    VisibilityChanged: deadSignal,
  }

  const Sessions = {
    Get: (id: string) => {
      const found = state.sessions.find((session) => session.id === id)
      return found ? sessionInfo(found) : null
    },
    List: () => state.sessions.map(sessionInfo),
    Routed: () => {
      const id = state.route.sessionId
      const found = id ? state.sessions.find((session) => session.id === id) : undefined
      return found ? sessionInfo(found) : null
    },
    Open: () => {
      const routed = Sessions.Routed()
      return routed ? [routed] : []
    },
    SetOwner() {},
    Changed: sessionsChanged,
    RoutedChanged: routedChanged,
  }

  const Dialog = {
    Open: (id: string, data?: unknown) => openDialog(String(id), data),
    Close: () => closeDialog(),
    IsOpen: (id: string) => dialogStack.some((item) => item.id === id),
    AnyOpen: () => dialogStack.length > 0,
    ConfirmAsync: (spec: ConfirmSpec) =>
      builtinDialog<boolean>(
        spec.title,
        (finish) => () =>
          dialogBody(
            spec,
            [],
            [
              j('button', {
                text: spec.cancelLabel ?? 'Cancel',
                variant: 'ghost',
                onPress: () => finish(false),
              }),
              j('button', {
                text: spec.confirmLabel ?? 'Confirm',
                variant: spec.destructive ? 'danger' : 'primary',
                onPress: () => finish(true),
              }),
            ],
          ),
        false,
      ),
    AlertAsync: (spec: ConfirmSpec) =>
      builtinDialog<void>(
        spec.title,
        (finish) => () =>
          dialogBody(
            spec,
            [],
            [
              j('button', {
                text: spec.confirmLabel ?? 'OK',
                variant: 'primary',
                onPress: () => finish(undefined),
              }),
            ],
          ),
        undefined,
      ),
    PromptAsync: (spec: ConfirmSpec) => {
      const editor = createEditor(spec.initial ?? '')
      return builtinDialog<string | null>(
        spec.title,
        (finish) => () =>
          dialogBody(
            spec,
            [
              j('field', {
                editor,
                placeholder: spec.placeholder,
                secure: spec.secret,
                onSubmit: () => finish(editor.Text()),
              }),
            ],
            [
              j('button', {
                text: spec.cancelLabel ?? 'Cancel',
                variant: 'ghost',
                onPress: () => finish(null),
              }),
              j('button', {
                text: spec.confirmLabel ?? 'OK',
                variant: 'primary',
                onPress: () => finish(editor.Text()),
              }),
            ],
          ),
        null,
      )
    },
    SelectAsync: (spec: ConfirmSpec) => {
      const raw = spec.options ?? spec.items ?? []
      const items = raw.map((item) => {
        const entry = item as { value?: string; id?: string; label?: string; title?: string }
        const value = String(entry.value ?? entry.id ?? '')
        return { value, label: String(entry.label ?? entry.title ?? value) }
      })
      return builtinDialog<string | null>(
        spec.title,
        (finish) => () =>
          dialogBody(
            spec,
            [
              j(
                'col',
                { gap: 4, maxH: 320, scrollY: true },
                ...items.map((item) =>
                  j('button', {
                    key: item.value,
                    text: item.label,
                    variant: 'ghost',
                    onPress: () => finish(item.value),
                  }),
                ),
              ),
            ],
            [
              j('button', {
                text: spec.cancelLabel ?? 'Cancel',
                variant: 'ghost',
                onPress: () => finish(null),
              }),
            ],
          ),
        null,
      )
    },
  }

  const toast = (
    variant: 'default' | 'success' | 'error' | 'loading',
    title: string,
    description?: string,
  ) => {
    post({ type: 'toast', toast: { variant, title: String(title), description } })
    return {
      Dismiss() {},
      Update(spec: { title: string; description?: string; variant?: string }) {
        post({
          type: 'toast',
          toast: {
            variant:
              spec.variant === 'error' || spec.variant === 'success' ? spec.variant : 'default',
            title: String(spec.title),
            description: spec.description,
          },
        })
      },
    }
  }

  const Toast = {
    Show: (spec: { title: string; description?: string; variant?: string }) =>
      toast(
        spec.variant === 'error' || spec.variant === 'success' || spec.variant === 'loading'
          ? spec.variant
          : 'default',
        spec.title,
        spec.description,
      ),
    Info: (title: string, description?: string) => toast('default', title, description),
    Success: (title: string, description?: string) => toast('success', title, description),
    Error: (title: string, description?: string) => toast('error', title, description),
  }

  const Store = {
    Value: <T>(name: string, defaultValue: T) => storeValue(name, defaultValue, true),
    SessionValue: <T>(name: string, defaultValue: T) => {
      const values = new Map<string, ReturnType<typeof storeValue<T>>>()
      const get = (sessionId: string) => {
        let entry = values.get(sessionId)
        if (!entry) {
          entry = storeValue(`${name}@${sessionId}`, defaultValue, true)
          values.set(sessionId, entry)
        }
        return entry
      }
      const Changed = createSignal()
      return {
        Get: (sessionId: string) => get(String(sessionId)).Get(),
        Set(sessionId: string, value: T) {
          get(String(sessionId)).Set(value)
          Changed.Fire(sessionId, value)
        },
        Version: () => Changed.Version(),
        Changed,
      }
    },
    Memory: <T>(name: string, initial: T) => storeValue(name, initial, false),
  }

  const Console = {
    Log: (...args: unknown[]) => log('log', args),
    Warn: (...args: unknown[]) => log('warn', args),
    Error: (...args: unknown[]) => log('error', args),
    Lines: () => consoleLines.slice(),
    Clear() {
      consoleLines.length = 0
    },
    Eval: () => ({ ok: false, error: 'Not available in OSB Manager' }),
  }

  const Theme = {
    Current: () => ({ id: 'osb-dark', name: 'OSB Dark', scheme: 'dark' }),
    IsDark: () => true,
    Resolve: (color: string) => TOKEN_COLORS[String(color)] ?? String(color),
    Font: () => 'system-ui',
    Scheme: () => 'dark',
    SetScheme() {},
    Changed: themeChanged,
  }

  const openUrl = (url: string) => post({ type: 'open-url', url: String(url) })

  const System = {
    CopyText: (text: string) => post({ type: 'copy-text', text: String(text) }),
    ClipboardImageAsync: async () => null,
    ClipboardTextAsync: async () => null,
    OpenExternal: openUrl,
    OpenUrl: openUrl,
    Reveal() {},
    Now: () => Date.now(),
    UtcOffset: (ms: number) => -new Date(ms).getTimezoneOffset() * 60_000,
    FreePort: () => null,
    RandomId: () => crypto.randomUUID(),
    OpenPath: () => false,
  }

  const Links = {
    Open: openUrl,
    OpenExternal: openUrl,
  }

  const I18n = {
    T: (key: string, args?: Record<string, unknown>) =>
      String(key).replace(/\{(\w+)\}/g, (match, name: string) =>
        args && name in args ? String(args[name]) : match,
      ),
    Has: () => false,
    Locale: () => ({ id: state.locale, name: state.locale, direction: 'ltr' }),
    Direction: () => 'ltr',
    Plural: (count: number) => new Intl.PluralRules(state.locale).select(count),
    Number: (value: number) => new Intl.NumberFormat(state.locale).format(value),
    Date: (ms: number, style: string) =>
      new Intl.DateTimeFormat(state.locale, {
        dateStyle: style === 'short' || style === 'long' || style === 'full' ? style : 'medium',
      }).format(new Date(ms)),
    RelativeTime: (value: number, unit: Intl.RelativeTimeFormatUnit) =>
      new Intl.RelativeTimeFormat(state.locale, { numeric: 'auto' }).format(value, unit),
    RelativeDay: (days: number) =>
      new Intl.RelativeTimeFormat(state.locale, { numeric: 'auto' }).format(days, 'day'),
    List: (items: string[]) => new Intl.ListFormat(state.locale).format(items.map(String)),
    Changed: i18nChanged,
  }

  return {
    Server,
    Servers,
    App,
    Sessions,
    Dialog,
    Toast,
    Store,
    Console,
    Theme,
    System,
    Links,
    I18n,
  }
}

/** Any service the manager cannot back: every member is a no-op and signals never fire. */
function stubService(name: string) {
  const member = Object.assign(() => undefined, {
    Connect: () => ({ Connected: false, Disconnect() {} }),
    Once: () => ({ Connected: false, Disconnect() {} }),
    Wait: () => new Promise(() => undefined),
  })
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (typeof prop !== 'string' || prop === 'then') return undefined
        warnOnce(`service:${name}`, `Service "${name}" is not available in OSB Manager`)
        return member
      },
    },
  )
}

let services: Record<string, unknown> = {}

function getService(name: string) {
  const key = String(name)
  if (!(key in services)) services[key] = stubService(key)
  return services[key]
}

/* ---------- plugin context ---------- */

function makeContext(half: 'window' | 'app') {
  const base = {
    id: pluginId,
    half,
    contract: CONTRACT,
    options: Object.freeze({}),
    CreateSignal: () => createSignal(),
    CreateEditor: (initial?: string) => createEditor(initial),
    BindHotState() {},
    services: new Proxy(
      {},
      {
        get: (_target, prop) => (typeof prop === 'string' ? getService(prop) : undefined),
      },
    ),
    GetService: (name: string) => getService(name),
    AddSlot(spec: SlotSpec) {
      if (!spec || typeof spec.render !== 'function' || !spec.id || !spec.at) {
        warnOnce('slot-shape', 'AddSlot needs id, at and render')
        return contribution(() => undefined)
      }
      slots.set(String(spec.id), spec)
      announceContributions()
      requestRender()
      return contribution(() => {
        slots.delete(String(spec.id))
        renderSlots.delete(`slot:${spec.id}`)
        post({ type: 'render', key: `slot:${spec.id}`, tree: null })
      })
    },
    AddCommand(spec: CommandSpec) {
      if (!spec || typeof spec.run !== 'function' || !spec.id || !spec.title) {
        warnOnce('command-shape', 'AddCommand needs id, title and run')
        return contribution(() => undefined)
      }
      commands.set(String(spec.id), spec)
      announceContributions()
      return contribution(() => commands.delete(String(spec.id)))
    },
    AddDialog(spec: DialogSpec) {
      if (!spec || typeof spec.render !== 'function' || !spec.id) {
        warnOnce('dialog-shape', 'AddDialog needs id and render')
        return contribution(() => undefined)
      }
      dialogs.set(String(spec.id), spec)
      announceContributions()
      return contribution(() => {
        dialogs.delete(String(spec.id))
        closeDialog(String(spec.id))
      })
    },
  }

  return new Proxy(base, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && !(prop in target) && /^(Add|Register|Use)[A-Z]/.test(prop)) {
        return () => {
          warnOnce(`ctx:${prop}`, `ctx.${prop} is not supported in OSB Manager`)
          return contribution(() => undefined)
        }
      }
      return Reflect.get(target, prop, receiver)
    },
  })
}

/* ---------- module loader ---------- */

type PluginHalf = {
  __opencodeBrand: 'PluginHalf'
  half: 'window' | 'app'
  setup: (ctx: unknown) => void
}

const pluginLibrary = {
  contract: CONTRACT,
  defineWindow: (setup: (ctx: unknown) => void): PluginHalf => ({
    __opencodeBrand: 'PluginHalf',
    half: 'window',
    setup,
  }),
  defineApp: (setup: (ctx: unknown) => void): PluginHalf => ({
    __opencodeBrand: 'PluginHalf',
    half: 'app',
    setup,
  }),
}

const signalLibrary = { new: () => createSignal() }

const BUILTIN_MODULES: Record<string, unknown> = {
  '@opencode/plugin': pluginLibrary,
  '@opencode/ui': ui,
  '@rune/ui': ui,
  '@rune/signal': signalLibrary,
}

const EXTENSIONS = ['', '.ts', '.tsx', '.js', '.jsx', '.json']

function normalize(path: string) {
  const parts: string[] = []
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return parts.join('/')
}

function dirname(path: string) {
  const index = path.lastIndexOf('/')
  return index < 0 ? '' : path.slice(0, index)
}

function makeLoader(files: BundleFile[]) {
  const sources = new Map(files.map((file) => [normalize(file.path), file.content]))
  const cache = new Map<string, { exports: unknown }>()

  const resolve = (from: string, request: string): string | null => {
    const base = normalize(dirname(from) ? `${dirname(from)}/${request}` : request)
    for (const extension of EXTENSIONS) {
      if (sources.has(base + extension)) return base + extension
    }
    for (const extension of EXTENSIONS.slice(1)) {
      if (sources.has(`${base}/index${extension}`)) return `${base}/index${extension}`
    }
    return null
  }

  const load = (path: string): unknown => {
    const cached = cache.get(path)
    if (cached) return cached.exports

    const source = sources.get(path) ?? ''
    const module = { exports: {} as unknown }
    cache.set(path, module)

    if (path.endsWith('.json')) {
      module.exports = JSON.parse(source)
      return module.exports
    }

    const isTs = /\.tsx?$/.test(path)
    const isJsx = /\.[jt]sx$/.test(path)
    const transforms: ('typescript' | 'jsx' | 'imports')[] = ['imports']
    if (isTs) transforms.unshift('typescript')
    if (isJsx || isTs) transforms.splice(transforms.length - 1, 0, 'jsx')

    const code = transform(source, {
      transforms,
      jsxPragma: '__rune_jsx',
      jsxFragmentPragma: '__rune_frag',
      production: true,
      filePath: path,
    }).code

    const localRequire = (request: string) => {
      if (request in BUILTIN_MODULES) return BUILTIN_MODULES[request]
      if (request.startsWith('./') || request.startsWith('../') || request.startsWith('/')) {
        const target = resolve(path, request.replace(/^\//, ''))
        if (!target) throw new Error(`Cannot find module "${request}" from ${path}`)
        return load(target)
      }
      throw new Error(`Module "${request}" is not available in OSB Manager`)
    }

    // Shadow the risky globals inside the module scope as well; they are already blanked above.
    const run = new Function(
      'require',
      'module',
      'exports',
      '__rune_jsx',
      '__rune_frag',
      'task',
      'console',
      'setTimeout',
      'clearTimeout',
      'setInterval',
      'clearInterval',
      'fetch',
      'XMLHttpRequest',
      'WebSocket',
      'importScripts',
      `${code}\n//# sourceURL=plugin://${encodeURIComponent(pluginId)}/${path}`,
    )
    run(
      localRequire,
      module,
      module.exports,
      __rune_jsx,
      FRAGMENT,
      task,
      pluginConsole,
      pluginSetTimeout,
      nativeClearTimeout,
      pluginSetInterval,
      nativeClearInterval,
      undefined,
      undefined,
      undefined,
      undefined,
    )
    return module.exports
  }

  return { resolve, load }
}

function halfFrom(exported: unknown): PluginHalf | null {
  const candidate =
    exported && typeof exported === 'object' && 'default' in (exported as object)
      ? (exported as { default: unknown }).default
      : exported
  if (
    candidate &&
    typeof candidate === 'object' &&
    typeof (candidate as PluginHalf).setup === 'function'
  ) {
    return candidate as PluginHalf
  }
  if (typeof candidate === 'function') {
    return {
      __opencodeBrand: 'PluginHalf',
      half: 'window',
      setup: candidate as PluginHalf['setup'],
    }
  }
  return null
}

/* ---------- host messages ---------- */

function applyState(next: HostState) {
  const previous = state
  state = next
  if (previous.connected !== next.connected) serverConnected.Fire(next.connected)
  if (previous.route.server !== next.route.server) serversChanged.Fire()
  if (
    previous.route.kind !== next.route.kind ||
    previous.route.server !== next.route.server ||
    previous.route.directory !== next.route.directory ||
    previous.route.sessionId !== next.route.sessionId
  ) {
    routeChanged.Fire(routeInfo())
  }
  if (previous.route.sessionId !== next.route.sessionId) {
    routedChanged.Fire(
      services.Sessions ? (services.Sessions as { Routed: () => unknown }).Routed() : undefined,
    )
  }
  if (JSON.stringify(previous.sessions) !== JSON.stringify(next.sessions)) sessionsChanged.Fire()
  if (previous.locale !== next.locale) localeChanged.Fire(next.locale)
  if (previous.reducedMotion !== next.reducedMotion) reducedMotionChanged.Fire(next.reducedMotion)
  requestRender()
}

function start(message: Extract<HostToWorker, { type: 'init' }>) {
  pluginId = message.pluginId
  manifest = message.manifest
  state = message.state
  storeData = { ...message.store }
  services = makeServices()

  const loader = makeLoader(message.files)
  const halves: { path: string; half: 'window' | 'app' }[] = []
  if (manifest.app) halves.push({ path: manifest.app, half: 'app' })
  halves.push({ path: manifest.entry || 'init.js', half: 'window' })

  for (const entry of halves) {
    const path = loader.resolve('', entry.path.replace(/^\.\//, ''))
    if (!path) throw new Error(`Entry "${entry.path}" was not found in the plugin bundle`)
    const half = halfFrom(loader.load(path))
    if (!half) throw new Error(`"${entry.path}" does not export a plugin half`)
    half.setup(makeContext(entry.half))
  }

  started = true
  post({ type: 'ready', slots: slotInfos(), commands: commandInfos(), dialogs: dialogInfos() })
  renderAll()
  // A light heartbeat catches state that changed without a signal (for example a plain variable).
  nativeSetInterval(() => renderAll(), 1000)
}

function handle(message: HostToWorker) {
  switch (message.type) {
    case 'init':
      try {
        start(message)
      } catch (error) {
        reportError(error, true)
      }
      return
    case 'state':
      applyState(message.state)
      return
    case 'event': {
      const slot = renderSlots.get(message.slot)
      const handler = slot?.handlers[message.handler]
      if (handler) guarded(() => handler(message.event))
      return
    }
    case 'command': {
      const spec = commands.get(message.id)
      if (!spec) return
      try {
        const enabled = typeof spec.enabled === 'function' ? spec.enabled() : spec.enabled
        if (enabled === false) return
      } catch {
        // A broken `enabled` callback does not block the command.
      }
      guarded(() => spec.run(message.input))
      return
    }
    case 'dialog-open':
      openDialog(message.id, message.data)
      return
    case 'dialog-closed':
      closeDialog(message.id)
      return
    case 'rpc-result': {
      const resolve = pendingRpc.get(message.id)
      if (resolve) {
        pendingRpc.delete(message.id)
        resolve(message.result)
        requestRender()
      }
      return
    }
    case 'ping':
      post({ type: 'pong', id: message.id })
      return
  }
}

listen('message', (event: MessageEvent) => handle(event.data as HostToWorker))
listen('unhandledrejection', (event: MessageEvent) => {
  const reason = (event as unknown as PromiseRejectionEvent).reason
  reportError(reason)
  ;(event as unknown as PromiseRejectionEvent).preventDefault?.()
})

nativeConsole.debug('[osb] plugin worker ready')
