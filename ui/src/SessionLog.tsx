import { useState, useEffect, useRef } from 'react'
import { LuX, LuRefreshCw, LuChevronRight, LuChevronDown, LuTerminal, LuInfo } from 'react-icons/lu'
import './session-log.css'

export interface SessionLogProps {
  token: string
  clientID: string
  sessionID: string
  onClose: () => void
}

interface LogEntry {
  id: number
  name: string
  seq?: number
  data: unknown
  timestamp: number
}

const MAX_ENTRIES = 200

export function SessionLog({ token, clientID, sessionID, onClose }: SessionLogProps) {
  const [entries, setEntries] = useState<LogEntry[]>([])
  const [connected, setConnected] = useState<boolean>(false)
  const [uiError, setUiError] = useState<string>('')
  const [expandedId, setExpandedId] = useState<number | null>(null)
  const [autoScroll, setAutoScroll] = useState<boolean>(true)

  const wsRef = useRef<WebSocket | null>(null)
  const lastSeqRef = useRef<number | undefined>(undefined)
  const reconnectAttemptRef = useRef<number>(0)
  const reconnectTimer = useRef<number | null>(null)
  const activeRef = useRef<boolean>(true)
  const logContainerRef = useRef<HTMLDivElement>(null)
  const nextIdRef = useRef<number>(1)

  // Handle auto-scroll when new entries arrive
  useEffect(() => {
    if (autoScroll && logContainerRef.current) {
      logContainerRef.current.scrollTop = logContainerRef.current.scrollHeight
    }
  }, [entries, autoScroll])

  const handleScroll = () => {
    if (!logContainerRef.current) return
    const { scrollTop, scrollHeight, clientHeight } = logContainerRef.current
    const isAtBottom = scrollHeight - scrollTop - clientHeight < 30
    setAutoScroll(isAtBottom)
  }

  const toggleExpand = (id: number) => {
    setExpandedId((prev) => prev === id ? null : id)
  }

  useEffect(() => {
    activeRef.current = true
    let isMounted = true

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const wsUrl = `${protocol}//${window.location.host}/ws/ui/session-log`

    const connectWs = () => {
      if (!isMounted || !activeRef.current) return
      if (wsRef.current) {
        wsRef.current.close()
      }

      const ws = new WebSocket(wsUrl)
      wsRef.current = ws

      ws.onopen = () => {
        if (!isMounted || !activeRef.current) return
        const payload: { type: string; token: string; clientID: string; sessionID: string; after?: number } = {
          type: 'open',
          token,
          clientID,
          sessionID,
        }
        if (lastSeqRef.current !== undefined) {
          payload.after = lastSeqRef.current
        }
        ws.send(JSON.stringify(payload))
      }

      ws.onmessage = (event) => {
        if (!isMounted || !activeRef.current) return
        try {
          const msg = JSON.parse(event.data)
          if (msg.type === 'ready') {
            setConnected(true)
            reconnectAttemptRef.current = 0
            setUiError('')
          } else if (msg.type === 'event' && typeof msg.name === 'string') {
            const seq = typeof msg.seq === 'number' ? msg.seq : undefined
            if (seq !== undefined) {
              if (lastSeqRef.current !== undefined && seq <= lastSeqRef.current) return
              lastSeqRef.current = seq
            }
            if (msg.name === 'log.synced') return
            const entry: LogEntry = {
              id: nextIdRef.current++,
              name: msg.name,
              seq,
              data: msg.data,
              timestamp: Date.now(),
            }
            setEntries((prev) => {
              const next = [...prev, entry]
              if (next.length > MAX_ENTRIES) {
                return next.slice(next.length - MAX_ENTRIES)
              }
              return next
            })
          } else if (msg.type === 'error') {
            setUiError(msg.message || 'Session log error')
          }
        } catch {
          setUiError('Unexpected message received from session log')
        }
      }

      ws.onclose = (e) => {
        if (!isMounted || !activeRef.current) return
        setConnected(false)

        // Do not reconnect on authentication rejection (4401 or 1008)
        if (e.code === 4401 || e.code === 1008) {
          setUiError(e.code === 4401 ? 'Sign in again to view session logs.' : 'Session log request was rejected.')
          return
        }

        // Capped exponential backoff reconnect
        const attempt = reconnectAttemptRef.current
        const delay = Math.min(1000 * Math.pow(1.5, attempt), 30000)
        reconnectAttemptRef.current = attempt + 1

        reconnectTimer.current = window.setTimeout(() => {
          if (isMounted && activeRef.current) {
            connectWs()
          }
        }, delay)
      }

      ws.onerror = () => {
        if (!isMounted || !activeRef.current) return
        setConnected(false)
      }
    }

    connectWs()

    return () => {
      isMounted = false
      activeRef.current = false
      if (reconnectTimer.current) {
        window.clearTimeout(reconnectTimer.current)
      }
      if (wsRef.current) {
        wsRef.current.close()
        wsRef.current = null
      }
    }
  }, [token, clientID, sessionID])

  return (
    <div className="osb-session-log-dock" role="region" aria-label="Session Log">
      <div className="osb-session-log-header">
        <div className="osb-session-log-title">
          <LuTerminal className="osb-session-log-icon" />
          <span>Session log</span>

        </div>
        <div className="osb-session-log-actions">
          <div className="osb-session-log-status" role="status">
            <span className={`osb-status-dot ${connected ? 'connected' : 'disconnected'}`} />
            <span>{connected ? 'Live' : 'Connecting...'}</span>
          </div>
          <button
            type="button"
            className="osb-session-log-close"
            onClick={onClose}
            aria-label="Close session log"
          >
            <LuX size={16} />
          </button>
        </div>
      </div>

      {uiError && (
        <div className="osb-session-log-banner error" role="alert">
          <LuInfo size={14} />
          <span>{uiError}</span>
        </div>
      )}

      {!connected && !uiError && (
        <div className="osb-session-log-banner connecting" role="status">
          <LuRefreshCw size={12} className="animate-spin" />
          <span>Connecting to session log stream...</span>
        </div>
      )}

      <div
        className="osb-session-log-body"
        ref={logContainerRef}
        onScroll={handleScroll}
        role="log"
        aria-live="polite"
        aria-atomic="false"
      >
        {entries.length === 0 ? (
          <div className="osb-session-log-empty">
            {connected ? 'No retained events. The OpenCode host may have event persistence disabled.' : 'Waiting for connection...'}
          </div>
        ) : (
          entries.map((entry) => {
            const isExpanded = expandedId === entry.id
            const hasData = entry.data !== undefined && entry.data !== null &&
              (typeof entry.data !== 'object' || Object.keys(entry.data).length > 0)

            return (
              <div key={entry.id} className={`osb-log-entry ${entry.name.toLowerCase()}`}>
                <button type="button" className="osb-log-row"
                  onClick={() => toggleExpand(entry.id)} disabled={!hasData} aria-expanded={isExpanded}
                >
                  <div className="osb-log-meta">
                    {hasData ? (
                      isExpanded ? <LuChevronDown size={14} className="osb-expand-icon" /> : <LuChevronRight size={14} className="osb-expand-icon" />
                    ) : (
                      <span className="osb-expand-spacer" />
                    )}
                    <span className="osb-log-name">{entry.name}</span>
                    {entry.seq !== undefined && (
                      <span className="osb-log-seq">#{entry.seq}</span>
                    )}
                  </div>
                  <div className="osb-log-time">
                    {new Date(entry.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3 } as Intl.DateTimeFormatOptions)}
                  </div>
                </button>
                {hasData && isExpanded && (
                  <div className="osb-log-details">
                    <pre>{JSON.stringify(entry.data, null, 2)}</pre>
                  </div>
                )}
              </div>
            )
          })
        )}
      </div>
    </div>
  )
}
