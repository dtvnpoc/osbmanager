/*
 * Messages between the manager page (host) and one plugin worker.
 *
 * The worker runs code from an enrolled client, so the host treats every message it receives as
 * untrusted: `parseWorkerMessage` checks the shape and `sanitizeTree` caps size and depth.
 */

export const SUPPORTED_SLOTS = [
  'titlebar.end',
  'sidebar.header',
  'sidebar.section',
  'sidebar.footer',
  'session.header',
  'composer.before',
  'composer.toolbar',
  'home.main',
] as const

export type SlotName = (typeof SUPPORTED_SLOTS)[number]

export const MAX_NODES = 5000
export const MAX_DEPTH = 64
export const MAX_TEXT = 20_000
export const MAX_ITEMS = 64

/* ---------- the tree a worker sends ---------- */

/** A rendered element. `h` is a handler id the host sends back when the event happens. */
export type UiTree = {
  t: string
  p: Record<string, unknown>
  c: UiChild[]
}

export type UiChild = UiTree | string

/* ---------- host state the worker can read ---------- */

export type HostRoute = {
  kind: 'home' | 'session' | 'settings' | 'other'
  server: string | null
  directory: string | null
  sessionId: string | null
}

export type HostSession = {
  id: string
  title: string
  directory: string
  busy: boolean
}

export type HostState = {
  route: HostRoute
  connected: boolean
  serverName: string
  sessions: HostSession[]
  locale: string
  reducedMotion: boolean
}

export type BundleFile = { path: string; content: string }

export type Manifest = {
  id: string
  name: string
  version: string
  contract: string
  entry: string
  app?: string
  description?: string
  capabilities: string[]
}

/* ---------- host -> worker ---------- */

export type HostToWorker =
  | {
      type: 'init'
      pluginId: string
      manifest: Manifest
      files: BundleFile[]
      state: HostState
      store: Record<string, unknown>
    }
  | { type: 'state'; state: HostState }
  | { type: 'event'; slot: string; handler: number; event: Record<string, unknown> }
  | { type: 'command'; id: string; input?: string }
  | { type: 'dialog-open'; id: string; data?: unknown }
  | { type: 'dialog-closed'; id: string }
  | { type: 'rpc-result'; id: number; result: RpcReply }
  | { type: 'ping'; id: number }

export type RpcReply = {
  ok: boolean
  status: number
  json?: unknown
  text: string
  error?: string
}

/* ---------- worker -> host ---------- */

export type SlotInfo = { id: string; at: string; order: number }
export type CommandInfo = {
  id: string
  title: string
  description?: string
  slash?: string
  slashArguments?: boolean
}
export type DialogInfo = { id: string; title?: string; size?: string }

export type ToastInfo = {
  variant: 'default' | 'success' | 'error' | 'loading'
  title: string
  description?: string
}

export type WorkerToHost =
  | { type: 'ready'; slots: SlotInfo[]; commands: CommandInfo[]; dialogs: DialogInfo[] }
  | { type: 'register'; slots: SlotInfo[]; commands: CommandInfo[]; dialogs: DialogInfo[] }
  | { type: 'render'; key: string; tree: UiTree | null }
  | { type: 'dialog'; action: 'open' | 'close'; id?: string }
  | { type: 'toast'; toast: ToastInfo }
  | { type: 'rpc'; id: number; rpcID: string; method: string; input?: unknown; directory?: string }
  | { type: 'open-url'; url: string }
  | { type: 'copy-text'; text: string }
  | { type: 'store-set'; key: string; value: unknown }
  | { type: 'log'; level: 'log' | 'warn' | 'error'; text: string }
  | { type: 'error'; message: string; fatal: boolean }
  | { type: 'pong'; id: number }

/* ---------- validation helpers ---------- */

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/
const RPC_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function str(value: unknown, max = 512): string | undefined {
  return typeof value === 'string' && value.length <= max ? value : undefined
}

function id(value: unknown): string | undefined {
  return typeof value === 'string' && ID_RE.test(value) ? value : undefined
}

function list<T>(value: unknown, parse: (item: unknown) => T | undefined, max = MAX_ITEMS): T[] {
  if (!Array.isArray(value)) return []
  const out: T[] = []
  for (const item of value.slice(0, max)) {
    const parsed = parse(item)
    if (parsed !== undefined) out.push(parsed)
  }
  return out
}

function parseSlot(value: unknown): SlotInfo | undefined {
  if (!isObject(value)) return undefined
  const slotId = id(value.id)
  const at = str(value.at, 64)
  if (!slotId || !at) return undefined
  const order = typeof value.order === 'number' && Number.isFinite(value.order) ? value.order : 0
  return { id: slotId, at, order }
}

function parseCommand(value: unknown): CommandInfo | undefined {
  if (!isObject(value)) return undefined
  const commandId = id(value.id)
  const title = str(value.title, 200)
  if (!commandId || !title) return undefined
  const slash = str(value.slash, 64)
  return {
    id: commandId,
    title,
    description: str(value.description, 400),
    slash: slash && /^[a-z0-9][a-z0-9_-]*$/i.test(slash) ? slash : undefined,
    slashArguments: value.slashArguments === true,
  }
}

function parseDialog(value: unknown): DialogInfo | undefined {
  if (!isObject(value)) return undefined
  const dialogId = id(value.id)
  if (!dialogId) return undefined
  return { id: dialogId, title: str(value.title, 200), size: str(value.size, 20) }
}

/* ---------- the tree ---------- */

const PROP_NAME = /^[A-Za-z][A-Za-z0-9]{0,40}$/

/**
 * Props the renderer must never receive, even though it only reads known names. Defense in depth
 * in case a future renderer change spreads props onto a DOM element.
 */
const BLOCKED_PROPS = new Set([
  'style',
  'className',
  'class',
  'dangerouslySetInnerHTML',
  'innerHTML',
  'outerHTML',
  'ref',
  'href',
  'srcDoc',
  'srcdoc',
  'action',
  'formAction',
])

/** Copies a prop value as plain data. Functions never cross the boundary; handlers are numbers. */
function cleanValue(value: unknown, depth: number): unknown {
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string') return value.length <= MAX_TEXT ? value : value.slice(0, MAX_TEXT)
  if (depth > 4) return undefined
  if (Array.isArray(value)) {
    return value.slice(0, 500).map((item) => cleanValue(item, depth + 1))
  }
  if (isObject(value)) {
    const out: Record<string, unknown> = {}
    let count = 0
    for (const [key, item] of Object.entries(value)) {
      if (++count > 64) break
      if (!PROP_NAME.test(key) && !/^[\w.-]{1,64}$/.test(key)) continue
      const cleaned = cleanValue(item, depth + 1)
      if (cleaned !== undefined) out[key] = cleaned
    }
    return out
  }
  return undefined
}

/**
 * Validates and copies a tree from the worker. Returns null when the tree is malformed or too
 * large, so a hostile plugin can only ever blank its own slot.
 */
export function sanitizeTree(value: unknown): UiTree | null {
  let nodes = 0
  let tooBig = false

  const walk = (node: unknown, depth: number): UiChild | undefined => {
    if (tooBig) return undefined
    if (typeof node === 'string') {
      nodes += 1
      if (nodes > MAX_NODES) {
        tooBig = true
        return undefined
      }
      return node.length <= MAX_TEXT ? node : node.slice(0, MAX_TEXT)
    }
    if (!isObject(node)) return undefined
    nodes += 1
    if (nodes > MAX_NODES || depth > MAX_DEPTH) {
      tooBig = true
      return undefined
    }
    const type = str(node.t, 40)
    if (!type || !/^[A-Za-z][A-Za-z0-9-]*$/.test(type)) return undefined
    const props: Record<string, unknown> = {}
    if (isObject(node.p)) {
      let count = 0
      for (const [key, item] of Object.entries(node.p)) {
        if (++count > 80) break
        if (!PROP_NAME.test(key) || BLOCKED_PROPS.has(key)) continue
        const cleaned = cleanValue(item, 0)
        if (cleaned !== undefined) props[key] = cleaned
      }
    }
    const children: UiChild[] = []
    if (Array.isArray(node.c)) {
      for (const child of node.c) {
        const cleaned = walk(child, depth + 1)
        if (tooBig) return undefined
        if (cleaned !== undefined) children.push(cleaned)
      }
    }
    return { t: type, p: props, c: children }
  }

  const root = walk(value, 0)
  if (tooBig || root === undefined || typeof root === 'string') return null
  return root
}

/* ---------- worker messages ---------- */

/** Returns a checked copy of a worker message, or null when it is not something the host knows. */
export function parseWorkerMessage(value: unknown): WorkerToHost | null {
  if (!isObject(value)) return null

  switch (value.type) {
    case 'ready':
    case 'register':
      return {
        type: value.type,
        slots: list(value.slots, parseSlot),
        commands: list(value.commands, parseCommand),
        dialogs: list(value.dialogs, parseDialog),
      }
    case 'render': {
      const key = str(value.key, 200)
      if (!key) return null
      return { type: 'render', key, tree: value.tree === null ? null : sanitizeTree(value.tree) }
    }
    case 'dialog': {
      if (value.action !== 'open' && value.action !== 'close') return null
      return { type: 'dialog', action: value.action, id: id(value.id) }
    }
    case 'toast': {
      const toast = value.toast
      if (!isObject(toast)) return null
      const title = str(toast.title, 300)
      if (!title) return null
      const variants = ['default', 'success', 'error', 'loading'] as const
      const variant = variants.find((item) => item === toast.variant) ?? 'default'
      return {
        type: 'toast',
        toast: { variant, title, description: str(toast.description, 1000) },
      }
    }
    case 'rpc': {
      const rpcID = str(value.rpcID, 64)
      const method = str(value.method, 128)
      if (typeof value.id !== 'number' || !rpcID || !RPC_ID_RE.test(rpcID) || !method) return null
      const directory = str(value.directory, 4096)
      return {
        type: 'rpc',
        id: value.id,
        rpcID,
        method,
        input: cleanValue(value.input, 0),
        ...(directory ? { directory } : {}),
      }
    }
    case 'open-url': {
      const url = str(value.url, 2048)
      return url ? { type: 'open-url', url } : null
    }
    case 'copy-text': {
      const text = str(value.text, 100_000)
      return text !== undefined ? { type: 'copy-text', text } : null
    }
    case 'store-set': {
      const key = str(value.key, 128)
      return key ? { type: 'store-set', key, value: cleanValue(value.value, 0) } : null
    }
    case 'log': {
      const levels = ['log', 'warn', 'error'] as const
      const level = levels.find((item) => item === value.level) ?? 'log'
      return { type: 'log', level, text: str(value.text, 4000) ?? '' }
    }
    case 'error':
      return {
        type: 'error',
        message: str(value.message, 4000) ?? 'Plugin error',
        fatal: value.fatal === true,
      }
    case 'pong':
      return typeof value.id === 'number' ? { type: 'pong', id: value.id } : null
    default:
      return null
  }
}

/** Only http(s) links leave the manager, and always in a new tab without an opener. */
export function safeExternalUrl(url: string): string | null {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : null
  } catch {
    return null
  }
}

/** Images are only shown from inline data, so a plugin cannot make the browser call out. */
export function safeImageSrc(src: unknown): string | null {
  return typeof src === 'string' && /^data:image\/(png|jpe?g|gif|webp|svg\+xml);base64,/i.test(src)
    ? src
    : null
}
