import './terminal.css'
import { useState, useEffect, useRef, useCallback, memo } from 'react'
import {
  LuTerminal,
  LuPlus,
  LuX,
  LuRefreshCw,
  LuCheck,
} from 'react-icons/lu'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { Btn, Notice } from './ui'
import type { ManagerViewProps } from './types'

interface PtyInfo {
  id: string
  title: string
  status: 'running' | 'exited'
  exitCode?: number
}

function isPty(value: unknown): value is PtyInfo {
  if (!value || typeof value !== 'object') return false
  const { id, title, status } = value as Partial<PtyInfo>
  return typeof id === 'string' && /^pty[\w-]+$/.test(id) && typeof title === 'string' &&
    (status === 'running' || status === 'exited')
}

export interface TerminalPanelProps {
  token: string
  clientID: string
  directory: string
  persistentSessionID?: string
  rpc: NonNullable<ManagerViewProps['clientRpc']>
  onClose: () => void
}

interface PtyTerminalViewProps {
  exited: boolean
  ptyID: string
  token: string
  clientID: string
  directory: string
  isPersistent?: boolean
  persistentSessionID?: string
  onExit?: (code?: number) => void
}

const PtyTerminalView = memo(function PtyTerminalView({
  ptyID,
  exited,
  token,
  clientID,
  directory,
  isPersistent,
  persistentSessionID,
  onExit,
}: PtyTerminalViewProps) {
  const terminalRef = useRef<HTMLDivElement>(null)
  const xtermInstance = useRef<Terminal | null>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const cursorRef = useRef<number>(0)
  const readyRef = useRef<boolean>(false)
  const [connected, setConnected] = useState<boolean>(false)
  const [uiError, setUiError] = useState<string>('')
  const roleRef = useRef<'controller' | 'observer'>('controller')
  const [role, setRole] = useState<'controller' | 'observer'>('controller')
  const reconnectAttemptRef = useRef<number>(0)
  const reconnectTimer = useRef<number | null>(null)
  const exitedRef = useRef(false)
  const [processExited, setProcessExited] = useState(false)

  useEffect(() => {
    if (!terminalRef.current) return

    const term = new Terminal({
      cursorBlink: true,
      theme: {
        background: '#111113',
        foreground: '#e4e4e7',
        cursor: '#a1a1aa',
        selectionBackground: 'rgba(255, 255, 255, 0.2)',
      },
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
      fontSize: 12,
      lineHeight: 1.2,
    })

    const fitAddon = new FitAddon()
    term.loadAddon(fitAddon)
    term.open(terminalRef.current)
    fitAddon.fit()

    xtermInstance.current = term

    // Handle user input only when ready and not observer
    term.onData((data) => {
      if (roleRef.current === 'observer') return
      const ws = wsRef.current
      if (!ws || ws.readyState !== WebSocket.OPEN || !readyRef.current) return
      if (ws.bufferedAmount > 256 * 1024 || data.length > 64 * 1024) {
        setUiError('Terminal input was not sent. Paste a smaller block or wait for the connection.')
        return
      }
      for (const part of data.match(/[^]{1,4096}/gu) ?? []) {
        ws.send(JSON.stringify({ type: 'input', data: part }))
      }
    })

    const handleResize = () => {
      try {
        fitAddon.fit()
        if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN && readyRef.current && xtermInstance.current) {
          wsRef.current.send(
            JSON.stringify({
              type: 'resize',
              cols: xtermInstance.current.cols,
              rows: xtermInstance.current.rows,
            })
          )
        }
      } catch {}
    }

    window.addEventListener('resize', handleResize)
    const resizeObserver = new ResizeObserver(() => handleResize())
    if (terminalRef.current) {
      resizeObserver.observe(terminalRef.current)
    }

    return () => {
      window.removeEventListener('resize', handleResize)
      resizeObserver.disconnect()
      term.dispose()
      xtermInstance.current = null
    }
  }, [])

  // WebSocket Connection Effect
  useEffect(() => {
    if (exited) return
    let active = true
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const wsUrl = isPersistent
      ? `${protocol}//${window.location.host}/ws/ui/persistent-pty`
      : `${protocol}//${window.location.host}/ws/ui/pty`

    const connectWs = () => {
      if (!active || exitedRef.current) return
      if (wsRef.current) {
        wsRef.current.close()
      }

      const ws = new WebSocket(wsUrl)
      wsRef.current = ws

      ws.onopen = () => {
        if (!active) return
        if (isPersistent) {
          ws.send(
            JSON.stringify({
              type: 'open',
              token,
              clientID,
              sessionID: persistentSessionID,
              ptyID,
              cursor: cursorRef.current,
            })
          )
        } else {
          ws.send(
            JSON.stringify({
              type: 'open',
              token,
              clientID,
              ptyID,
              directory,
              cursor: cursorRef.current,
            })
          )
        }
      }

      ws.onmessage = (event) => {
        if (!active) return
        try {
          const msg = JSON.parse(event.data)
          if (msg.type === 'ready') {
            readyRef.current = true
            setConnected(true)
            reconnectAttemptRef.current = 0
            setUiError('')
            if (xtermInstance.current && ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'resize',
                  cols: xtermInstance.current.cols,
                  rows: xtermInstance.current.rows,
                })
              )
            }
          } else if (msg.type === 'output' && typeof msg.data === 'string') {
            if (typeof msg.cursor === 'number') {
              cursorRef.current = msg.cursor
            }
            xtermInstance.current?.write(msg.data)
          } else if (msg.type === 'cursor' && typeof msg.cursor === 'number') {
            cursorRef.current = msg.cursor
          } else if (msg.type === 'reset' && typeof msg.cursor === 'number') {
            cursorRef.current = msg.cursor
            xtermInstance.current?.reset()
            xtermInstance.current?.write(`\r\n\x1b[33m[Terminal stream reset to cursor ${msg.cursor}]\x1b[0m\r\n`)
          } else if (msg.type === 'role' && (msg.role === 'controller' || msg.role === 'observer')) {
            roleRef.current = msg.role
            setRole(msg.role)
          } else if (msg.type === 'exit') {
            exitedRef.current = true
            setProcessExited(true)
            readyRef.current = false
            setConnected(false)
            onExit?.(msg.exitCode ?? msg.code)
          } else if (msg.type === 'error') {
            setUiError(msg.message || 'Terminal error')
          }
        } catch { setUiError('Unexpected terminal message') }
      }

      ws.onclose = (e) => {
        if (!active || exitedRef.current) return
        setConnected(false)
        readyRef.current = false

        if (e.code === 4401 || e.code === 1008) {
          setUiError(e.code === 4401 ? 'Sign in again to use this terminal.' : 'Terminal request was rejected.')
          return
        }

        const attempt = reconnectAttemptRef.current
        const delay = Math.min(1000 * Math.pow(1.5, attempt), 30000)
        reconnectAttemptRef.current = attempt + 1

        reconnectTimer.current = window.setTimeout(() => {
          if (active && !exitedRef.current) connectWs()
        }, delay)
      }

      ws.onerror = () => {
        if (!active) return
        setConnected(false)
      }
    }

    connectWs()

    return () => {
      active = false
      if (reconnectTimer.current) {
        window.clearTimeout(reconnectTimer.current)
      }
      if (wsRef.current) {
        wsRef.current.close()
        wsRef.current = null
      }
    }
  }, [ptyID, token, clientID, directory, isPersistent, persistentSessionID, onExit, exited])

  return (
    <div className="osb-term-body" style={{ position: 'relative', width: '100%', height: '100%' }}>
      {uiError && <Notice tone="error">{uiError}</Notice>}
      {role === 'observer' && (
        <div className="osb-term-banner observer" role="status">
          Observer mode (Read-only)
        </div>
      )}
      {processExited || exited ? <div className="osb-term-banner" role="status">Process exited</div> : null}
      {!connected && !processExited && !exited && !uiError && (
        <div className="osb-term-banner disconnected">
          <LuRefreshCw size={12} className="animate-spin" />
          <span>Reconnecting terminal stream...</span>
        </div>
      )}
      <div className="osb-term-container" ref={terminalRef} />
    </div>
  )
})

export function TerminalPanel({
  token,
  clientID,
  directory,
  persistentSessionID,
  rpc,
  onClose,
}: TerminalPanelProps) {
  const [mode, setMode] = useState<'standard' | 'persistent'>('standard')
  const [terminals, setTerminals] = useState<PtyInfo[]>([])
  const [activePtyId, setActivePtyId] = useState<string>('')
  const [loading, setLoading] = useState<boolean>(true)
  const [error, setError] = useState<string>('')
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const fetchingRef = useRef(false)

  const handleExit = useCallback((code?: number) => {
    setTerminals((current) => current.map((item) => item.id === activePtyId ?
      { ...item, status: 'exited', exitCode: code } : item))
  }, [activePtyId])

  // Fetch terminals list depending on mode
  const fetchTerminals = useCallback(async () => {
    if (fetchingRef.current) return
    fetchingRef.current = true
    setLoading(true)
    try {
      let path = '/api/pty'
      let query: Record<string, string> = { 'location[directory]': directory }
      if (mode === 'persistent' && persistentSessionID) {
        path = `/api/experimental/session/${encodeURIComponent(persistentSessionID)}/terminal`
        query = { 'location[directory]': directory }
      }

      const res = await rpc<{ status: number; data?: { data?: unknown }; text?: string }>('api.request', {
        method: 'GET',
        path,
        query,
      })
      if (!res || (res.status < 200 || res.status >= 300)) {
        throw new Error(res?.text || `Failed to list terminals (status ${res?.status || 500})`)
      }
      const list = res.data?.data
      if (!Array.isArray(list) || !list.every(isPty)) throw new Error('Invalid terminal list')
      setTerminals(list)
      setActivePtyId((id) => list.some((t) => t.id === id) ? id : list[0]?.id ?? '')
      setError('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      fetchingRef.current = false
      setLoading(false)
    }
  }, [rpc, directory, mode, persistentSessionID])

  useEffect(() => {
    void fetchTerminals()
  }, [fetchTerminals])

  // Create a new terminal
  const handleCreateTerminal = async () => {
    try {
      setLoading(true)
      setError('')
      let path = '/api/pty'
      let query: Record<string, string> = { 'location[directory]': directory }
      let body: unknown = { cwd: directory }

      if (mode === 'persistent' && persistentSessionID) {
        path = `/api/experimental/session/${encodeURIComponent(persistentSessionID)}/terminal`
        body = { args: [], title: 'Terminal', env: {}, cwd: directory }
      }

      const res = await rpc<{ status: number; data?: { data?: unknown }; text?: string }>('api.request', {
        method: 'POST',
        path,
        query,
        body,
      })
      if (!res || (res.status < 200 || res.status >= 300)) {
        throw new Error(res?.text || `Failed to create terminal (status ${res?.status || 500})`)
      }
      const created = res.data?.data
      if (!isPty(created)) throw new Error('Invalid terminal response')
      setTerminals((current) => [...current.filter((t) => t.id !== created.id), created])
      setActivePtyId(created.id)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }

  // Delete / stop terminal
  const handleDeleteTerminal = async (id: string, e?: React.MouseEvent) => {
    e?.stopPropagation()
    setLoading(true)
    try {
      setError('')
      let path = `/api/pty/${encodeURIComponent(id)}`
      if (mode === 'persistent' && persistentSessionID) {
        path = `/api/experimental/persistent-pty/${encodeURIComponent(id)}`
      }
      const res = await rpc<{ status: number; data?: { data?: unknown }; text?: string }>('api.request', {
        method: 'DELETE',
        path,
        query: { 'location[directory]': directory },
      })
      if (!res || (res.status !== 204 && res.status !== 200)) {
        throw new Error(res?.text || `Failed to delete terminal (status ${res?.status ?? 500})`)
      }
      setTerminals((current) => current.filter((item) => item.id !== id))
      setActivePtyId((current) => current === id ? terminals.find((item) => item.id !== id)?.id ?? '' : current)
      setConfirmDeleteId(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally { setLoading(false) }
  }

  const activeTerm = terminals.find((t) => t.id === activePtyId)

  return (
    <div className="osb-terminal-panel" role="region" aria-label="Terminal">
      {/* Header bar */}
      <div className="osb-term-header">
        <div className="osb-term-tabs" role="group" aria-label="Open terminals">
          {persistentSessionID && (
            <div className="osb-term-mode-switch" role="group" aria-label="Terminal type">
              <button
                type="button"
                className={`osb-term-mode-btn ${mode === 'standard' ? 'active' : ''}`}
                disabled={loading}
                aria-pressed={mode === 'standard'}
                onClick={() => { if (mode !== 'standard') { setLoading(true); setTerminals([]); setActivePtyId(''); setConfirmDeleteId(null); setMode('standard') } }}
              >
                Standard
              </button>
              <button
                type="button"
                className={`osb-term-mode-btn ${mode === 'persistent' ? 'active' : ''}`}
                disabled={loading}
                aria-pressed={mode === 'persistent'}
                onClick={() => { if (mode !== 'persistent') { setLoading(true); setTerminals([]); setActivePtyId(''); setConfirmDeleteId(null); setMode('persistent') } }}
              >
                Persistent
              </button>
            </div>
          )}

          <button
            type="button"
            className="osb-term-tab"
            onClick={handleCreateTerminal}
            disabled={loading || (mode === 'persistent' && !persistentSessionID)}
            title="New terminal session"
          >
            <LuPlus size={14} />
            <span>New Terminal</span>
          </button>

          {terminals.map((term) => {
            const isSelected = term.id === activePtyId
            const isRunning = term.status !== 'exited'
            const confirmDelete = confirmDeleteId === term.id

            return (
              <div
                key={term.id}
                className={`osb-term-tab ${isSelected ? 'active' : ''}`}
              >
                <button type="button" className="osb-term-select" aria-pressed={isSelected}
                  onClick={() => { setActivePtyId(term.id); setConfirmDeleteId(null) }}>
                  <span className={`osb-term-status-dot ${isRunning ? 'running' : ''}`} />
                  <span>{term.title || 'Terminal'}</span>
                </button>
                {confirmDelete ? (
                  <button
                    type="button"
                    className="osb-term-tab-close text-red-400"
                    title="Confirm stop" aria-label="Confirm stop" disabled={loading}
                    onClick={(e) => handleDeleteTerminal(term.id, e)}
                  >
                    <LuCheck size={12} />
                  </button>
                ) : (
                  <button
                    type="button"
                    className="osb-term-tab-close"
                    title="Stop or remove terminal" aria-label="Stop or remove terminal" disabled={loading}
                    onClick={(e) => {
                      e.stopPropagation()
                      setConfirmDeleteId(term.id)
                    }}
                  >
                    <LuX size={12} />
                  </button>
                )}
              </div>
            )
          })}
        </div>

        <div className="osb-term-actions">
          <Btn
            size="xs"
            variant="ghost"
            icon={<LuRefreshCw size={12} />}
            onClick={() => void fetchTerminals()}
            title="Refresh terminals list" disabled={loading}
          >
            Refresh
          </Btn>
          <Btn
            size="xs"
            variant="ghost"
            icon={<LuX size={14} />}
            onClick={onClose}
            title="Close terminal panel"
          >
            Close
          </Btn>
        </div>
      </div>

      {/* Error notification banner if any */}
      {error && <Notice tone="error">{error}</Notice>}

      {/* Terminal Display Area */}
      <div className="osb-term-body" style={{ flex: 1, display: 'flex', flexDirection: 'column', position: 'relative', overflow: 'hidden' }}>
        {!activePtyId ? (
          <div className="osb-term-empty">
            <LuTerminal size={32} className="osb-muted" />
            <p>No active terminal selected. Click <strong>New Terminal</strong> above to open a shell session ({mode}).</p>
          </div>
        ) : (
          <PtyTerminalView
            key={`${mode}-${activePtyId}`}
            ptyID={activePtyId}
            token={token}
            clientID={clientID}
            directory={directory}
            isPersistent={mode === 'persistent'}
            persistentSessionID={persistentSessionID}
            exited={activeTerm?.status === 'exited'}
            onExit={handleExit}
          />
        )}
      </div>
    </div>
  )
}
