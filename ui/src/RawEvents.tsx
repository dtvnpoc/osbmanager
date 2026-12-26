import './raw-events.css'
import { useState, useEffect, useRef, useMemo } from 'react'
import {
  LuRadio,
  LuWifi,
  LuWifiOff,
  LuFolder,
  LuFilter,
  LuTrash2,
  LuChevronRight,
  LuChevronDown,
  LuCopy,
  LuCheck,
  LuArrowLeft,
  LuRotateCcw,
} from 'react-icons/lu'
import { Btn, Check, Notice, Spinner } from './ui'

export interface RawEventsProps {
  token: string
  clientID: string
  onClose: () => void
}

interface RawEventItem {
  id: string
  timestamp: number
  name: string
  locationDir: string
  rawJson: string
}

export function RawEvents({ token, clientID, onClose }: RawEventsProps) {
  const [events, setEvents] = useState<RawEventItem[]>([])
  const [connected, setConnected] = useState(false)
  const [statusText, setStatusText] = useState('Connecting...')
  const [filterName, setFilterName] = useState('')
  const [filterDir, setFilterDir] = useState('')
  const [filterText, setFilterText] = useState('')
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [autoScroll, setAutoScroll] = useState(true)

  const wsRef = useRef<WebSocket | null>(null)
  const reconnectAttemptRef = useRef(0)
  const reconnectTimerRef = useRef<number | null>(null)
  const listEndRef = useRef<HTMLDivElement>(null)
  const unmountedRef = useRef(false)

  const filteredEvents = useMemo(() => {
    const q = filterText.trim().toLowerCase()
    return events.filter((ev) => {
      if (filterName && !ev.name.toLowerCase().includes(filterName.trim().toLowerCase()))
        return false
      if (filterDir && !ev.locationDir.toLowerCase().includes(filterDir.trim().toLowerCase()))
        return false
      if (filterText.trim()) {
        if (!ev.rawJson.toLowerCase().includes(q)) return false
      }
      return true
    })
  }, [events, filterName, filterDir, filterText])

  useEffect(() => {
    unmountedRef.current = false

    const connectWebSocket = () => {
      if (unmountedRef.current) return

      setStatusText('Connecting')
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
      const wsUrl = `${protocol}//${window.location.host}/ws/ui/events`

      const ws = new WebSocket(wsUrl)
      wsRef.current = ws
      const current = () => !unmountedRef.current && wsRef.current === ws

      ws.onopen = () => {
        if (!current()) {
          ws.close()
          return
        }
        // Send initial open payload
        const openMsg = {
          type: 'open',
          token,
          clientID,
        }
        ws.send(JSON.stringify(openMsg))
      }

      ws.onmessage = (event) => {
        if (!current()) return
        try {
          const parsed = JSON.parse(event.data)
          if (parsed.type === 'ready') {
            reconnectAttemptRef.current = 0
            setConnected(true)
            setStatusText('Live')
          } else if (parsed.type === 'error') {
            setConnected(false)
            setStatusText(`Error: ${parsed.message || 'Unknown error'}`)
            // If 4401 or 1008, do not reconnect
            if (
              parsed.message?.includes('4401') ||
              parsed.message?.includes('1008') ||
              parsed.code === 4401 ||
              parsed.code === 1008
            ) {
              ws.close()
            }
          } else if (parsed.type === 'event') {
            const dataObj = parsed.data
            let locationDir = ''
            if (dataObj && typeof dataObj === 'object') {
              // location.directory or locationDir
              const loc = (dataObj as any).location
              if (loc && typeof loc === 'object' && typeof loc.directory === 'string') {
                locationDir = loc.directory
              } else if (typeof (dataObj as any).directory === 'string') {
                locationDir = (dataObj as any).directory
              }
            }

            const name =
              typeof parsed.name === 'string'
                ? parsed.name
                : dataObj && typeof dataObj === 'object'
                  ? (dataObj as any).type || (dataObj as any).name || 'event'
                  : 'event'
            const item: RawEventItem = {
              id: Math.random().toString(36).substring(2, 9) + '-' + Date.now(),
              timestamp: Date.now(),
              name,
              locationDir,
              rawJson: JSON.stringify(dataObj),
            }

            setEvents((prev) => {
              const updated = [...prev, item]
              // Bounded 200-event list
              if (updated.length > 200) {
                return updated.slice(updated.length - 200)
              }
              return updated
            })
          }
        } catch (err) {
          // Non-JSON message fallback
        }
      }

      ws.onerror = () => {
        if (!current()) return
        setConnected(false)
        setStatusText('Connection error')
      }

      ws.onclose = (e) => {
        if (!current()) return
        setConnected(false)
        wsRef.current = null

        // Check close codes that should not reconnect (e.g. 4401, 1008)
        if (
          e.code === 4401 ||
          e.code === 1008 ||
          e.reason?.includes('4401') ||
          e.reason?.includes('1008')
        ) {
          setStatusText(`Connection rejected (${e.code})`)
          return
        }

        setStatusText('Reconnecting')
        // Capped backoff
        const attempt = reconnectAttemptRef.current
        const delay = Math.min(1000 * Math.pow(1.5, attempt), 30000)
        reconnectAttemptRef.current = attempt + 1

        reconnectTimerRef.current = window.setTimeout(() => {
          connectWebSocket()
        }, delay)
      }
    }

    connectWebSocket()

    return () => {
      unmountedRef.current = true
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current)
      }
      if (wsRef.current) {
        wsRef.current.close()
        wsRef.current = null
      }
    }
  }, [token, clientID])

  // Auto scroll to bottom on new event
  useEffect(() => {
    if (autoScroll && listEndRef.current) {
      listEndRef.current.scrollIntoView({ behavior: 'smooth' })
    }
  }, [events, autoScroll])

  const toggleExpand = (id: string) => {
    setExpandedId((prev) => (prev === id ? null : id))
  }

  const handleCopy = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedId(id)
      window.setTimeout(() => setCopiedId(null), 2000)
    } catch {}
  }

  return (
    <div className="osb-raw-events" role="region" aria-label="Live events">
      {/* Top Navigation Bar */}
      <div className="osb-raw-header">
        <div className="osb-raw-title-group">
          <div className="osb-raw-icon-badge">
            <LuRadio size={18} className="animate-pulse" />
          </div>
          <div>
            <h2 className="osb-raw-title">Live events</h2>
            <p className="osb-raw-subtitle">All locations on the selected client.</p>
          </div>
        </div>
        <div className="osb-raw-header-actions">
          <div className={`osb-raw-status-badge ${connected ? 'online' : 'offline'}`}>
            {connected ? <LuWifi size={13} /> : <LuWifiOff size={13} />}
            <span>{statusText}</span>
          </div>
          <Btn
            size="sm"
            variant="outline"
            icon={<LuArrowLeft size={14} />}
            onClick={onClose}
            aria-label="Back to API"
          >
            Back to API
          </Btn>
        </div>
      </div>

      {/* Volatile Feed Notice */}
      <div className="osb-raw-notice-banner">
        <Notice tone="warning">
          <strong>Volatile feed:</strong> Events missed during interruptions are not recovered.
          Bounded to latest 200 events.
        </Notice>
      </div>

      {/* Filters Toolbar */}
      <div className="osb-raw-toolbar">
        <div className="osb-raw-filter-group">
          <LuFilter size={14} className="osb-muted" />
          <input
            className="osb-raw-search-input"
            value={filterName}
            onChange={(e) => setFilterName(e.target.value)}
            placeholder="Event name"
            aria-label="Filter by event name"
          />
          <input
            className="osb-raw-search-input"
            value={filterDir}
            onChange={(e) => setFilterDir(e.target.value)}
            placeholder="Location"
            aria-label="Filter by location directory"
          />

          <input
            type="text"
            className="osb-raw-search-input"
            placeholder="Search raw event payload..."
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
            aria-label="Search event payload"
          />
          {filterText && (
            <button className="osb-raw-clear-btn" onClick={() => setFilterText('')}>
              &times;
            </button>
          )}
        </div>

        <div className="osb-raw-toolbar-right">
          <Check
            className="osb-raw-checkbox-label"
            title="Auto scroll to latest events"
            checked={autoScroll}
            onChange={setAutoScroll}
          >
            Auto-scroll
          </Check>
          <Btn
            size="xs"
            variant="outline"
            icon={<LuTrash2 size={12} />}
            onClick={() => setEvents([])}
            disabled={events.length === 0}
          >
            Clear Feed
          </Btn>
        </div>
      </div>

      {/* Events Stream List */}
      <div className="osb-raw-stream-container">
        {filteredEvents.length === 0 ? (
          <div className="osb-raw-empty">
            <LuRadio size={32} className="osb-muted" />
            <p>
              {events.length === 0
                ? 'Waiting for raw events from client WebSocket...'
                : 'No events match the active filters.'}
            </p>
          </div>
        ) : (
          <div className="osb-raw-list">
            {filteredEvents.map((ev) => {
              const isExpanded = expandedId === ev.id
              const isCopied = copiedId === ev.id
              return (
                <div key={ev.id} className="osb-raw-row">
                  <button
                    type="button"
                    className="osb-raw-row-summary"
                    aria-expanded={isExpanded}
                    onClick={() => toggleExpand(ev.id)}
                  >
                    <span className="osb-raw-row-left">
                      <span className="osb-raw-expand-icon" aria-hidden="true">
                        {isExpanded ? <LuChevronDown size={14} /> : <LuChevronRight size={14} />}
                      </span>
                      <span className="osb-raw-event-name">{ev.name}</span>
                      {ev.locationDir && (
                        <span className="osb-raw-location-tag" title={ev.locationDir}>
                          <LuFolder size={11} />
                          <span className="osb-ellipsis">{ev.locationDir}</span>
                        </span>
                      )}
                    </span>
                    <span className="osb-raw-row-right">
                      <span className="osb-raw-timestamp">
                        {new Date(ev.timestamp).toLocaleTimeString()}
                      </span>
                    </span>
                  </button>

                  {isExpanded && (
                    <div
                      className="osb-raw-row-details"
                      onClick={(e) => e.stopPropagation()} // prevent double toggling when selecting text
                    >
                      <div className="osb-raw-details-bar">
                        <span className="osb-raw-details-title">Original Raw Event Payload</span>
                        <Btn
                          size="xs"
                          variant="outline"
                          icon={isCopied ? <LuCheck size={12} /> : <LuCopy size={12} />}
                          onClick={() => handleCopy(ev.id, ev.rawJson)}
                        >
                          {isCopied ? 'Copied' : 'Copy JSON'}
                        </Btn>
                      </div>
                      <pre className="osb-raw-pre osb-mono">
                        {JSON.stringify(JSON.parse(ev.rawJson), null, 2)}
                      </pre>
                    </div>
                  )}
                </div>
              )
            })}
            <div ref={listEndRef} />
          </div>
        )}
      </div>
    </div>
  )
}
