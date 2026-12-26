/*
 * The page side of one plugin worker. It owns the worker, answers its requests and keeps the
 * latest rendered trees. Nothing here hands the worker a token, a DOM node or a function.
 */
import {
  parseWorkerMessage,
  safeExternalUrl,
  type BundleFile,
  type CommandInfo,
  type DialogInfo,
  type HostState,
  type HostToWorker,
  type Manifest,
  type RpcReply,
  type SlotInfo,
  type ToastInfo,
  type UiTree,
} from './protocol'

export type RuntimeStatus = 'loading' | 'running' | 'failed' | 'disabled'

export type PluginBundle = {
  id: string
  revision: string
  directory: string
  manifest: Manifest
  files: BundleFile[]
}

export type HostCallbacks = {
  /** Calls `plugins.rpc` for this plugin's client. The only network path a plugin has. */
  rpc: (rpcID: string, method: string, input: unknown, directory?: string) => Promise<RpcReply>
  toast: (pluginName: string, toast: ToastInfo) => void
  changed: () => void
}

const STORE_LIMIT = 64 * 1024
const PING_EVERY_MS = 10_000
const PING_TIMEOUT_MS = 8_000
const MAX_ERRORS = 20
const ERROR_WINDOW_MS = 30_000
const MAX_LOG = 100

export type LogLine = { level: 'log' | 'warn' | 'error'; text: string; time: number }

/**
 * Makes one plugin worker. The manager page loads the worker file (main.tsx); the VS Code
 * webview uses an inline blob worker (vscode/plugins-main.tsx).
 */
let makeWorker = (name: string): Worker => {
  throw new Error(`No plugin worker factory set (${name})`)
}

export function setWorkerFactory(factory: (name: string) => Worker) {
  makeWorker = factory
}

function storageKey(clientId: string, pluginId: string) {
  return `osb.plugin.store:${clientId}:${pluginId}`
}

function readStore(clientId: string, pluginId: string): Record<string, unknown> {
  try {
    const raw = localStorage.getItem(storageKey(clientId, pluginId))
    const parsed = raw ? (JSON.parse(raw) as unknown) : {}
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

export class PluginRuntime {
  readonly clientId: string
  readonly bundle: PluginBundle
  status: RuntimeStatus = 'loading'
  error = ''
  slots: SlotInfo[] = []
  commands: CommandInfo[] = []
  dialogs: DialogInfo[] = []
  trees = new Map<string, UiTree | null>()
  openDialog: string | null = null
  logs: LogLine[] = []

  private worker: Worker | null = null
  private callbacks: HostCallbacks
  private store: Record<string, unknown>
  private pingTimer = 0
  private pingId = 0
  private waitingPing = 0
  private waitingSince = 0
  private errorTimes: number[] = []

  constructor(clientId: string, bundle: PluginBundle, callbacks: HostCallbacks) {
    this.clientId = clientId
    this.bundle = bundle
    this.callbacks = callbacks
    this.store = readStore(clientId, bundle.id)
  }

  get name() {
    return this.bundle.manifest.name || this.bundle.id
  }

  start(state: HostState) {
    if (this.worker) return
    this.status = 'loading'
    this.error = ''

    let worker: Worker
    try {
      worker = makeWorker(`plugin:${this.bundle.id}`)
    } catch (caught) {
      this.fail(caught instanceof Error ? caught.message : 'Could not start the plugin worker')
      return
    }
    this.worker = worker

    worker.onmessage = (event) => this.onMessage(event.data)
    worker.onerror = (event) => {
      event.preventDefault()
      this.noteError(event.message || 'Plugin worker crashed')
    }
    worker.onmessageerror = () => this.noteError('The plugin sent a message that could not be read')

    this.send({
      type: 'init',
      pluginId: this.bundle.id,
      manifest: this.bundle.manifest,
      files: this.bundle.files,
      state,
      store: this.store,
    })

    this.pingTimer = window.setInterval(() => this.ping(), PING_EVERY_MS)
  }

  stop() {
    window.clearInterval(this.pingTimer)
    this.worker?.terminate()
    this.worker = null
    this.trees.clear()
    this.openDialog = null
    this.slots = []
    this.commands = []
    this.dialogs = []
  }

  setState(state: HostState) {
    this.send({ type: 'state', state })
  }

  emit(key: string, handler: number, event: Record<string, unknown>) {
    this.send({ type: 'event', slot: key, handler, event })
  }

  runCommand(id: string, input?: string) {
    this.send({ type: 'command', id, input })
  }

  closeDialog() {
    if (!this.openDialog) return
    const id = this.openDialog
    this.openDialog = null
    this.send({ type: 'dialog-closed', id })
    this.callbacks.changed()
  }

  private send(message: HostToWorker) {
    try {
      this.worker?.postMessage(message)
    } catch {
      this.noteError('Could not send a message to the plugin')
    }
  }

  private ping() {
    if (!this.worker) return
    if (this.waitingPing && Date.now() - this.waitingSince > PING_TIMEOUT_MS) {
      this.fail('The plugin stopped responding and was stopped')
      return
    }
    if (!this.waitingPing) {
      this.waitingPing = ++this.pingId
      this.waitingSince = Date.now()
      this.send({ type: 'ping', id: this.waitingPing })
    }
  }

  private fail(message: string) {
    this.stop()
    this.status = 'failed'
    this.error = message
    this.callbacks.changed()
  }

  private noteError(message: string) {
    this.addLog('error', message)
    const now = Date.now()
    this.errorTimes = this.errorTimes.filter((time) => now - time < ERROR_WINDOW_MS)
    this.errorTimes.push(now)
    if (this.errorTimes.length >= MAX_ERRORS) {
      this.fail(`Stopped after repeated errors. Last error: ${message}`)
      return
    }
    this.error = message
    this.callbacks.changed()
  }

  private addLog(level: LogLine['level'], text: string) {
    this.logs.push({ level, text, time: Date.now() })
    if (this.logs.length > MAX_LOG) this.logs.shift()
  }

  private persist(key: string, value: unknown) {
    const next = { ...this.store, [key]: value }
    let text: string
    try {
      text = JSON.stringify(next)
    } catch {
      return
    }
    if (text.length > STORE_LIMIT) {
      this.addLog('warn', `Store is full (${STORE_LIMIT / 1024} KB); "${key}" was not saved`)
      return
    }
    this.store = next
    try {
      localStorage.setItem(storageKey(this.clientId, this.bundle.id), text)
    } catch {
      this.addLog('warn', 'Browser storage is not available; plugin settings are not saved')
    }
  }

  private onMessage(raw: unknown) {
    const message = parseWorkerMessage(raw)
    if (!message) {
      this.noteError('The plugin sent a message the manager does not understand')
      return
    }

    switch (message.type) {
      case 'ready':
      case 'register':
        this.slots = message.slots
        this.commands = message.commands
        this.dialogs = message.dialogs
        if (message.type === 'ready') this.status = 'running'
        this.callbacks.changed()
        return
      case 'render':
        this.trees.set(message.key, message.tree)
        this.callbacks.changed()
        return
      case 'dialog':
        if (message.action === 'open' && message.id) {
          this.openDialog = message.id
        } else if (message.action === 'close' && (!message.id || message.id === this.openDialog)) {
          this.openDialog = null
        }
        this.callbacks.changed()
        return
      case 'toast':
        this.callbacks.toast(this.name, message.toast)
        return
      case 'rpc': {
        const id = message.id
        this.callbacks
          .rpc(message.rpcID, message.method, message.input, message.directory)
          .then((result) => this.send({ type: 'rpc-result', id, result }))
          .catch((caught: unknown) =>
            this.send({
              type: 'rpc-result',
              id,
              result: {
                ok: false,
                status: 0,
                text: '',
                error: caught instanceof Error ? caught.message : 'Request failed',
              },
            }),
          )
        return
      }
      case 'open-url': {
        const url = safeExternalUrl(message.url)
        if (url) window.open(url, '_blank', 'noopener,noreferrer')
        else this.addLog('warn', `Blocked a non-http(s) link: ${message.url.slice(0, 120)}`)
        return
      }
      case 'copy-text':
        void navigator.clipboard?.writeText(message.text).catch(() => undefined)
        return
      case 'store-set':
        this.persist(message.key, message.value)
        return
      case 'log':
        this.addLog(message.level, message.text)
        return
      case 'error':
        if (message.fatal) {
          this.addLog('error', message.message)
          this.fail(message.message)
        } else {
          this.noteError(message.message)
        }
        return
      case 'pong':
        if (message.id === this.waitingPing) this.waitingPing = 0
        return
    }
  }
}
