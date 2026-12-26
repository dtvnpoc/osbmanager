/*
 * The sandbox VS Code extension's "Plugins" view (deploy/sandbox/vscode-opencode/plugins.js).
 * It reuses the manager's GUI plugin host: each plugin runs in its own blob worker with no
 * network, and every RPC goes through the extension to the sandbox's own OpenCode.
 */
import { StrictMode, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ChakraProvider, defaultSystem } from '@chakra-ui/react'
import { setWorkerFactory, type PluginBundle } from '../plugins/host'
import { PluginHost, usePlugins, type PluginApi, type PluginListEntry } from '../plugins/PluginHost'
import { PluginDialog, PluginSlot } from '../plugins/PluginViews'
import type { HostState, RpcReply, SlotName, UiChild } from '../plugins/protocol'
import PluginWorker from '../plugins/runtime.worker.ts?worker&inline'
import '../styles.css'
import '../select.css'
import './vscode.css'

declare function acquireVsCodeApi(): { postMessage: (message: unknown) => void }
const vscode = acquireVsCodeApi()

// Webviews block window.open; links go through the extension instead.
window.open = ((url?: string | URL) => {
  if (url) vscode.postMessage({ type: 'openLink', url: String(url) })
  return null
}) as typeof window.open

setWorkerFactory((name) => new PluginWorker({ name }))

let nextId = 1
const waiting = new Map<number, (reply: { ok: boolean; value?: unknown; error?: string }) => void>()

function call<T>(type: string, body: Record<string, unknown>): Promise<T> {
  const id = nextId++
  return new Promise<T>((resolve, reject) => {
    waiting.set(id, (reply) => (reply.ok ? resolve(reply.value as T) : reject(new Error(reply.error || 'Request failed'))))
    vscode.postMessage({ type, id, ...body })
  })
}

const EMPTY_STATE: HostState = {
  route: { kind: 'home', server: 'sandbox', directory: null, sessionId: null },
  connected: false,
  serverName: 'This sandbox',
  sessions: [],
  locale: navigator.language || 'en',
  reducedMotion: false,
}

const SECTIONS: { slot: SlotName; title: string }[] = [
  { slot: 'titlebar.end', title: 'Title bar' },
  { slot: 'sidebar.header', title: 'Sidebar' },
  { slot: 'sidebar.section', title: 'Sidebar' },
  { slot: 'sidebar.footer', title: 'Sidebar' },
  { slot: 'session.header', title: 'Session' },
  { slot: 'composer.before', title: 'Composer' },
  { slot: 'composer.toolbar', title: 'Composer' },
  { slot: 'home.main', title: 'Home' },
]

/** Visible text of a tree; icon names are not text. */
function textOf(children: UiChild[]): string {
  return children
    .map((child) => (typeof child === 'string' ? child : child.t === 'icon' ? '' : textOf(child.c)))
    .join(' ')
}

/** Mirrors title bar items in VS Code's status bar, like Desktop's title bar. */
function StatusMirror() {
  const plugins = usePlugins()
  const text = plugins
    .slotsAt('titlebar.end')
    .map((entry) => {
      const tree = entry.runtime.trees.get(entry.key)
      return tree ? textOf([tree]).replace(/\s+/g, ' ').trim() : ''
    })
    .filter(Boolean)
    .join(' · ')
  const last = useRef<string | null>(null)
  useEffect(() => {
    if (last.current === text) return
    last.current = text
    vscode.postMessage({ type: 'status', text })
  }, [text])
  return null
}

function View({ workspace }: { workspace: string }) {
  const plugins = usePlugins()
  const filled = SECTIONS.filter((s) => plugins.slotsAt(s.slot).length > 0)
  const failed = plugins.gui.filter((g) => g.status === 'failed')
  const loading = plugins.loading && plugins.gui.length === 0

  return (
    <div className="osb-vsc-plugins">
      <StatusMirror />
      {plugins.listError ? <p className="osb-vsc-plugins-error">{plugins.listError}</p> : null}
      {filled.map((s) => (
        <PluginSlot key={s.slot} name={s.slot} className="osb-vsc-plugins-slot" />
      ))}
      {plugins.commands.length ? (
        <div className="osb-vsc-plugins-commands">
          {plugins.commands.map((command) => (
            <button
              key={`${command.pluginId}:${command.id}`}
              type="button"
              className="osb-vsc-plugins-command"
              title={command.description ?? command.title}
              onClick={() => plugins.runCommand(command.pluginId, command.id)}
            >
              {command.title}
            </button>
          ))}
        </div>
      ) : null}
      {failed.map((g) => (
        <p key={g.id} className="osb-vsc-plugins-error">
          {g.name}: {g.error || 'failed to start'}
        </p>
      ))}
      {!filled.length && !plugins.commands.length && !failed.length ? (
        <p className="osb-vsc-plugins-empty">
          {loading
            ? 'Loading plugins…'
            : plugins.gui.length
              ? 'Plugins are starting…'
              : `No GUI plugins in ${workspace || 'this workspace'}. Plugins with a GUI (such as WakaCode) show their panels here.`}
        </p>
      ) : null}
      <PluginDialog />
    </div>
  )
}

function App() {
  const [state, setState] = useState<HostState>(EMPTY_STATE)
  const [workspace, setWorkspace] = useState('')
  const [refreshKey, setRefreshKey] = useState(0)

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const message = event.data as { type?: string; id?: number; state?: HostState; workspace?: string }
      if (message?.type === 'reply' && typeof message.id === 'number') {
        waiting.get(message.id)?.(message as never)
        waiting.delete(message.id)
      } else if (message?.type === 'state' && message.state) {
        setState(message.state)
        if (typeof message.workspace === 'string') {
          setWorkspace((current) => {
            if (current && current !== message.workspace) setRefreshKey((k) => k + 1)
            return message.workspace as string
          })
        }
      }
    }
    window.addEventListener('message', onMessage)
    vscode.postMessage({ type: 'ready' })
    return () => window.removeEventListener('message', onMessage)
  }, [])

  const api = useMemo<PluginApi>(
    () => ({
      list: () => call<PluginListEntry[]>('list', {}),
      gui: (pluginId) => call<PluginBundle>('gui', { pluginId }),
      rpc: async (rpcID, method, input, directory): Promise<RpcReply> => {
        try {
          const output = await call<unknown>('rpc', { rpcID, method, input, directory })
          return { ok: true, status: 200, json: { output }, text: '' }
        } catch (caught) {
          return { ok: false, status: 400, text: '', error: caught instanceof Error ? caught.message : 'Plugin call failed' }
        }
      },
    }),
    [],
  )

  return (
    <PluginHost
      clientId={`sandbox:${workspace}`}
      online={state.connected && !!workspace}
      enabled
      hostState={state}
      api={api}
      refreshKey={refreshKey}
      onToast={(text, tone) => vscode.postMessage({ type: 'toast', text, tone })}
    >
      <View workspace={workspace} />
    </PluginHost>
  )
}

// VS Code marks the theme kind on <body>; Chakra's colors (dark by default here) follow it.
const followTheme = () => {
  const light = document.body.classList.contains('vscode-light') || document.body.classList.contains('vscode-high-contrast-light')
  document.documentElement.classList.toggle('light', light)
  document.documentElement.classList.toggle('dark', !light)
}
followTheme()
new MutationObserver(followTheme).observe(document.body, { attributes: true, attributeFilter: ['class'] })

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ChakraProvider value={defaultSystem}>
      <App />
    </ChakraProvider>
  </StrictMode>,
)
