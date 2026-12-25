/*
 * Loads the GUI plugins of the selected client, runs each one in its own worker and exposes their
 * slots, dialogs and commands to the shell through React context.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { PluginRuntime, type PluginBundle, type RuntimeStatus } from './host'
import type { HostState, RpcReply, SlotName, ToastInfo } from './protocol'

export type PluginListEntry = {
  id: string
  source: 'package' | 'local' | 'sdk' | string
  target?: string
  version?: string
  features: { server?: boolean; tui?: boolean; rpc?: boolean; gui?: boolean }
  status: 'active' | 'failed' | string
  error?: string
}

export type PluginApi = {
  list: () => Promise<PluginListEntry[]>
  gui: (id: string) => Promise<PluginBundle>
  rpc: (rpcID: string, method: string, input: unknown, directory?: string) => Promise<RpcReply>
}

export type GuiState = {
  id: string
  name: string
  status: RuntimeStatus
  error: string
  version: string
  description?: string
  capabilities: string[]
  slots: number
  commands: number
  logs: PluginRuntime['logs']
}

export type PluginSlotEntry = {
  key: string
  runtime: PluginRuntime
  order: number
}

export type PluginCommandEntry = {
  pluginId: string
  pluginName: string
  id: string
  title: string
  description?: string
  slash?: string
  slashArguments?: boolean
}

type PluginContextValue = {
  version: number
  list: PluginListEntry[]
  listError: string
  loading: boolean
  gui: GuiState[]
  slotsAt: (name: SlotName) => PluginSlotEntry[]
  commands: PluginCommandEntry[]
  runCommand: (pluginId: string, commandId: string, input?: string) => void
  dialog: { runtime: PluginRuntime; id: string; title?: string; size?: string } | null
  closeDialog: () => void
  isEnabled: (pluginId: string) => boolean
  setEnabled: (pluginId: string, enabled: boolean) => void
  reload: () => void
}

const EMPTY: PluginContextValue = {
  version: 0,
  list: [],
  listError: '',
  loading: false,
  gui: [],
  slotsAt: () => [],
  commands: [],
  runCommand: () => undefined,
  dialog: null,
  closeDialog: () => undefined,
  isEnabled: () => true,
  setEnabled: () => undefined,
  reload: () => undefined,
}

const PluginContext = createContext<PluginContextValue>(EMPTY)

export function usePlugins() {
  return useContext(PluginContext)
}

const RECHECK_MS = 60_000
const DISABLED_KEY = 'osb.plugins.disabled'

function readDisabled(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(DISABLED_KEY)
    const parsed = raw ? (JSON.parse(raw) as unknown) : {}
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, boolean>) : {}
  } catch {
    return {}
  }
}

function errorText(caught: unknown) {
  return caught instanceof Error ? caught.message : 'Request failed'
}

export function PluginHost({
  clientId,
  online,
  enabled,
  visible = true,
  hostState,
  api,
  onToast,
  refreshKey = 0,
  children,
}: {
  clientId: string
  /** Changes when the client's plugin list may have changed (live "catalog" frames); reloads it. */
  refreshKey?: number
  online: boolean
  /** False while signed out. */
  enabled: boolean
  /**
   * False on pages that belong to no client (devices, settings sync, ...). Plugins keep running
   * but their slots, dialogs and commands are hidden, because they act on the selected client.
   */
  visible?: boolean
  hostState: HostState
  api: PluginApi
  onToast: (text: string, tone: 'success' | 'error') => void
  children: ReactNode
}) {
  const [version, setVersion] = useState(0)
  const [list, setList] = useState<PluginListEntry[]>([])
  const [listError, setListError] = useState('')
  const [loading, setLoading] = useState(false)
  const [disabled, setDisabled] = useState<Record<string, boolean>>(readDisabled)
  const [reloadTick, setReloadTick] = useState(0)

  const runtimes = useRef(new Map<string, PluginRuntime>())
  const failures = useRef(new Map<string, string>())
  const stateRef = useRef(hostState)
  const apiRef = useRef(api)
  const toastRef = useRef(onToast)
  stateRef.current = hostState
  apiRef.current = api
  toastRef.current = onToast

  const bump = useCallback(() => setVersion((value) => value + 1), [])

  const disabledKey = (pluginId: string) => `${clientId}:${pluginId}`

  /* ----- tear everything down ----- */

  const stopAll = useCallback(() => {
    for (const runtime of runtimes.current.values()) runtime.stop()
    runtimes.current.clear()
    failures.current.clear()
  }, [])

  /* ----- load list, bundles, workers ----- */

  useEffect(() => {
    if (!enabled || !clientId || !online) {
      stopAll()
      setList([])
      setListError('')
      bump()
      return
    }

    let active = true

    const sync = async () => {
      setLoading(true)
      try {
        const next = await apiRef.current.list()
        if (!active) return
        setList(next)
        setListError('')

        const wanted = new Set(
          next
            .filter((entry) => entry.features.gui && entry.status !== 'failed')
            .filter((entry) => !disabled[disabledKey(entry.id)])
            .map((entry) => entry.id),
        )

        for (const [id, runtime] of runtimes.current) {
          if (!wanted.has(id)) {
            runtime.stop()
            runtimes.current.delete(id)
          }
        }
        for (const id of failures.current.keys()) {
          if (!wanted.has(id)) failures.current.delete(id)
        }

        for (const id of wanted) {
          try {
            const bundle = await apiRef.current.gui(id)
            if (!active) return
            const current = runtimes.current.get(id)
            if (
              current &&
              current.bundle.revision === bundle.revision &&
              current.status !== 'failed'
            ) {
              continue
            }
            current?.stop()
            failures.current.delete(id)
            const runtime = new PluginRuntime(clientId, bundle, {
              rpc: (rpcID, method, input, directory) =>
                apiRef.current.rpc(rpcID, method, input, directory),
              toast: (name, toast: ToastInfo) =>
                toastRef.current(
                  `${name}: ${toast.title}${toast.description ? ` — ${toast.description}` : ''}`,
                  toast.variant === 'error' ? 'error' : 'success',
                ),
              changed: bump,
            })
            runtimes.current.set(id, runtime)
            runtime.start(stateRef.current)
          } catch (caught) {
            if (!active) return
            runtimes.current.get(id)?.stop()
            runtimes.current.delete(id)
            failures.current.set(id, errorText(caught))
          }
        }
      } catch (caught) {
        if (active) setListError(errorText(caught))
      } finally {
        if (active) {
          setLoading(false)
          bump()
        }
      }
    }

    void sync()
    const timer = window.setInterval(() => void sync(), RECHECK_MS)
    return () => {
      active = false
      window.clearInterval(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clientId, online, enabled, disabled, reloadTick, refreshKey, bump, stopAll])

  // Stop all workers when the client changes, on sign out and on unmount.
  useEffect(() => stopAll, [clientId, enabled, stopAll])

  /* ----- push host state into every worker ----- */

  const stateKey = JSON.stringify(hostState)
  useEffect(() => {
    for (const runtime of runtimes.current.values()) runtime.setState(stateRef.current)
  }, [stateKey])

  // Leaving the client's pages closes an open plugin dialog instead of keeping it for later.
  useEffect(() => {
    if (visible) return
    for (const runtime of runtimes.current.values()) runtime.closeDialog()
  }, [visible])

  /* ----- derived values ----- */

  const value = useMemo<PluginContextValue>(() => {
    const all = [...runtimes.current.values()]
    const running = all.filter((runtime) => runtime.status === 'running')
    const shown = visible ? running : []

    const guiStates: GuiState[] = list
      .filter((entry) => entry.features.gui)
      .map((entry) => {
        const runtime = runtimes.current.get(entry.id)
        const off = !!disabled[`${clientId}:${entry.id}`]
        const failure = failures.current.get(entry.id)
        return {
          id: entry.id,
          name: runtime?.name ?? entry.id,
          status: off ? 'disabled' : failure ? 'failed' : (runtime?.status ?? 'loading'),
          error: off ? '' : (failure ?? runtime?.error ?? entry.error ?? ''),
          version: runtime?.bundle.manifest.version ?? entry.version ?? '',
          description: runtime?.bundle.manifest.description,
          capabilities: runtime?.bundle.manifest.capabilities ?? [],
          slots: runtime?.slots.length ?? 0,
          commands: runtime?.commands.length ?? 0,
          logs: runtime?.logs ?? [],
        }
      })

    const slotsAt = (name: SlotName): PluginSlotEntry[] => {
      const out: PluginSlotEntry[] = []
      for (const runtime of shown) {
        for (const slot of runtime.slots) {
          if (slot.at !== name) continue
          const key = `slot:${slot.id}`
          if (!runtime.trees.get(key)) continue
          out.push({ key, runtime, order: slot.order })
        }
      }
      return out.sort((a, b) => a.order - b.order)
    }

    const commands: PluginCommandEntry[] = shown.flatMap((runtime) =>
      runtime.commands.map((command) => ({
        pluginId: runtime.bundle.id,
        pluginName: runtime.name,
        ...command,
      })),
    )

    const withDialog = shown.find((runtime) => runtime.openDialog)
    const dialogId = withDialog?.openDialog ?? null
    const dialogInfo = withDialog?.dialogs.find((item) => item.id === dialogId)

    return {
      version,
      list,
      listError,
      loading,
      gui: guiStates,
      slotsAt,
      commands,
      runCommand: (pluginId, commandId, input) =>
        runtimes.current.get(pluginId)?.runCommand(commandId, input),
      dialog:
        withDialog && dialogId
          ? {
              runtime: withDialog,
              id: dialogId,
              title: dialogInfo?.title,
              size: dialogInfo?.size,
            }
          : null,
      closeDialog: () => withDialog?.closeDialog(),
      isEnabled: (pluginId) => !disabled[`${clientId}:${pluginId}`],
      setEnabled: (pluginId, on) => {
        setDisabled((current) => {
          const next = { ...current, [`${clientId}:${pluginId}`]: !on }
          if (on) delete next[`${clientId}:${pluginId}`]
          try {
            localStorage.setItem(DISABLED_KEY, JSON.stringify(next))
          } catch {
            // Without storage the toggle only lasts for this page.
          }
          return next
        })
      },
      reload: () => {
        stopAll()
        setReloadTick((tick) => tick + 1)
      },
    }
  }, [version, list, listError, loading, disabled, clientId, visible, stopAll])

  return <PluginContext.Provider value={value}>{children}</PluginContext.Provider>
}
