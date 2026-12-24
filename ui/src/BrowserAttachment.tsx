import { useState, useEffect, useRef } from 'react'
import {
  LuGlobe,
  LuX,
  LuShieldCheck,
  LuExternalLink,
  LuTriangle,
  LuTextCursorInput,
  LuChevronsUpDown,
  LuListChecks,
  LuMousePointerClick,
  LuSquare,
  LuSquareCheck,
  LuCircle,
  LuCircleDot,
} from 'react-icons/lu'
import { Btn, Spinner } from './ui'
import './browser-attachment.css'

export interface BrowserAttachmentProps {
  token: string
  clientID: string
  sessionID: string
  onClose: () => void
  /** Opens a workspace file the agent showed that is not a page, such as an image or CSV. */
  onShowFile?: (path: string) => void
}

interface TabInfo {
  id: string
  url: string
  title: string
}

interface PageInfo {
  url: string
  status: number
  text: string
  links: Array<{ url: string; label: string }>
  /** The agent's scroll position on the page's estimated height (browser.scroll). */
  scroll?: { y: number; max: number }
  /** Index into `links` of the link the agent focused with Tab (browser.press), or -1. */
  focusedLink?: number
  /** Form controls with the state the agent left them in (fill, select, check). */
  controls?: Array<{
    role: 'textbox' | 'checkbox' | 'radio' | 'combobox' | 'listbox' | 'button'
    label: string
    state: string
    checked: boolean
    disabled: boolean
  }>
  /** Index into `controls` of the focused control, or -1. */
  focusedControl?: number
}

const CONTROL_ICONS = {
  textbox: LuTextCursorInput,
  combobox: LuChevronsUpDown,
  listbox: LuListChecks,
  button: LuMousePointerClick,
} as const

function controlIcon(control: NonNullable<PageInfo['controls']>[number]) {
  if (control.role === 'checkbox') return control.checked ? LuSquareCheck : LuSquare
  if (control.role === 'radio') return control.checked ? LuCircleDot : LuCircle
  return CONTROL_ICONS[control.role]
}

export function BrowserAttachment({
  token,
  clientID,
  sessionID,
  onClose,
  onShowFile,
}: BrowserAttachmentProps) {
  const showFileRef = useRef(onShowFile)
  showFileRef.current = onShowFile
  const [attached, setAttached] = useState<boolean>(false)
  const [connecting, setConnecting] = useState<boolean>(false)
  const [connected, setConnected] = useState<boolean>(false)
  const [ready, setReady] = useState<boolean>(false)
  const [supportsTabs, setSupportsTabs] = useState(false)
  const [urlInput, setUrlInput] = useState<string>('http://localhost:3000')
  const [tabs, setTabs] = useState<TabInfo[]>([])
  const [focusedTabID, setFocusedTabID] = useState<string | null>(null)
  const [pageInfo, setPageInfo] = useState<PageInfo | null>(null)
  const [uiError, setUiError] = useState<string>('')

  const wsRef = useRef<WebSocket | null>(null)
  const activeRef = useRef<boolean>(true)
  const outputRef = useRef<HTMLDivElement | null>(null)

  // Show the same fraction of the page the agent scrolled to. The panel's layout differs
  // from the estimate, so only the position changes, never what the person scrolled to since.
  const scrollY = pageInfo?.scroll?.y ?? 0
  const scrollMax = pageInfo?.scroll?.max ?? 0
  useEffect(() => {
    const el = outputRef.current
    if (!el) return
    el.scrollTop = scrollMax > 0 ? (scrollY / scrollMax) * (el.scrollHeight - el.clientHeight) : 0
  }, [pageInfo?.url, scrollY, scrollMax])

  // Cleanup on unmount or detach
  useEffect(() => {
    activeRef.current = true
    return () => {
      activeRef.current = false
      if (wsRef.current) {
        wsRef.current.close()
        wsRef.current = null
      }
    }
  }, [])

  const handleAttachToggle = () => {
    if (attached) {
      // Detach: close socket and reset state
      if (wsRef.current) {
        wsRef.current.close()
        wsRef.current = null
      }
      setAttached(false)
      setConnected(false)
      setReady(false)
      setConnecting(false)
      setTabs([])
      setFocusedTabID(null)
      setPageInfo(null)
      setUiError('')
      return
    }

    // Connect & attach
    setAttached(true)
    setConnecting(true)
    setUiError('')

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const wsUrl = `${protocol}//${window.location.host}/ws/ui/browser-attachment`

    try {
      const ws = new WebSocket(wsUrl)
      wsRef.current = ws

      ws.onopen = () => {
        if (!activeRef.current || wsRef.current !== ws) return
        setConnecting(false)
        setConnected(true)
        // Send initial open frame
        ws.send(
          JSON.stringify({
            type: 'open',
            token,
            clientID,
            sessionID,
          })
        )
      }

      ws.onmessage = (event) => {
        if (!activeRef.current || wsRef.current !== ws) return
        try {
          const msg = JSON.parse(event.data)
          if (msg.type === 'ready') {
            setSupportsTabs(msg.tabs === true)
            setReady(true)
            setUiError('')
          } else if (msg.type === 'preview') {
            setPageInfo({ url: msg.url, status: msg.status, text: msg.text, links: [] })
            setUiError('')
          } else if (msg.type === 'tabs') {
            if (Array.isArray(msg.tabs)) {
              setTabs(msg.tabs)
            }
            if (msg.focusedTabID !== undefined) {
              setFocusedTabID(msg.focusedTabID)
            }
            setPageInfo(msg.page ?? null)
            if (typeof msg.page?.url === 'string') setUrlInput(msg.page.url)
            setUiError('')
          } else if (msg.type === 'file' && typeof msg.path === 'string') {
            showFileRef.current?.(msg.path)
          } else if (msg.type === 'error') {
            setUiError(msg.message || 'Browser attachment error')
          }
        } catch {
          setUiError('Unexpected message from browser attachment backend')
        }
      }

      ws.onerror = () => {
        if (!activeRef.current || wsRef.current !== ws) return
        setConnecting(false)
        setConnected(false)
        setReady(false)
        setUiError('Failed to establish secure WebSocket connection for browser attachment.')
      }

      ws.onclose = () => {
        if (!activeRef.current || wsRef.current !== ws) return
        wsRef.current = null
        setAttached(false)
        setTabs([])
        setFocusedTabID(null)
        setPageInfo(null)
        setConnecting(false)
        setConnected(false)
        setReady(false)
      }
    } catch (err) {
      setAttached(false)
      setConnecting(false)
      setConnected(false)
      setUiError(err instanceof Error ? err.message : 'Could not connect browser attachment.')
    }
  }

  const handleOpenTab = (e?: React.FormEvent) => {
    if (e) e.preventDefault()
    if (!ready || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
      setUiError('Browser attachment is not ready or connected yet.')
      return
    }
    const trimmed = urlInput.trim()
    if (!trimmed) {
      setUiError('Please enter a URL to open.')
      return
    }

    setUiError('')
    wsRef.current.send(
      JSON.stringify({
        type: supportsTabs ? 'tab.open' : 'preview',
        url: trimmed,
      })
    )
  }

  const handleSelectTab = (tabID: string) => {
    if (!ready || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return
    wsRef.current.send(
      JSON.stringify({
        type: 'tab.select',
        tabID,
      })
    )
  }

  const handleCloseTab = (e: React.MouseEvent, tabID: string) => {
    e.stopPropagation()
    if (!ready || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return
    wsRef.current.send(
      JSON.stringify({
        type: 'tab.close',
        tabID,
      })
    )
  }

  const handleNavigateTab = (e?: React.FormEvent) => {
    if (e) e.preventDefault()
    if (!focusedTabID || !ready || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return
    const trimmed = urlInput.trim()
    if (!trimmed) return
    wsRef.current.send(
      JSON.stringify({
        type: 'tab.navigate',
        tabID: focusedTabID,
        url: trimmed,
      })
    )
  }

  const handleNavigateLink = (linkUrl: string) => {
    if (!focusedTabID || !ready || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return
    wsRef.current.send(
      JSON.stringify({
        type: 'tab.navigate',
        tabID: focusedTabID,
        url: linkUrl,
      })
    )
  }

  const focusedTab = tabs.find((t) => t.id === focusedTabID)

  return (
    <div className="osb-browser-attachment-dock" role="region" aria-label="Browser Attachment Panel">
      <div className="osb-browser-attachment-header">
        <div className="osb-browser-attachment-title">
          <LuGlobe className="osb-browser-attachment-icon" size={16} />
          <span>Browser preview</span>
        </div>
        <div className="osb-browser-attachment-actions">
          <div className="osb-browser-attachment-status" role="status">
            <span
              className={
                'osb-status-dot' +
                (connected && ready ? ' connected' : connecting ? ' connecting' : ' disconnected')
              }
            />
            <span>
              {ready
                ? 'Attached'
                : connected
                ? 'Waiting for native attachment...'
                : connecting
                ? 'Connecting...'
                : 'Detached'}
            </span>
          </div>
          <button
            type="button"
            className="osb-browser-attachment-close"
            onClick={onClose}
            title="Close panel"
            aria-label="Close panel"
          >
            <LuX size={16} />
          </button>
        </div>
      </div>

      {uiError && (
        <div className="osb-browser-attachment-banner error" role="alert">
          <LuTriangle size={14} />
          <span>{uiError}</span>
        </div>
      )}

      <div className="osb-browser-attachment-body">
        <div className="osb-browser-attachment-intro">
          <p className="osb-browser-attachment-desc">
            Open local HTTP pages and workspace HTML files, and follow their links. Scripts and
            forms do not run.
          </p>
          <div className="osb-browser-attachment-controls">
            {!attached ? (
              <Btn
                variant="primary"
                size="sm"
                icon={<LuGlobe size={14} />}
                onClick={handleAttachToggle}
              >
                Attach browser
              </Btn>
            ) : (
              <Btn
                variant="outline"
                size="sm"
                icon={<LuX size={14} />}
                onClick={handleAttachToggle}
              >
                Detach browser
              </Btn>
            )}
          </div>
        </div>

        {attached && (
          <div className="osb-browser-attachment-active-area">
            <div className="osb-browser-attachment-permissions-notice">
              <LuShieldCheck size={14} className="osb-ok-icon" />
              <span>OpenCode checks access to each page.</span>
            </div>

            {/* Tab Strip */}
            {supportsTabs ? <div className="osb-browser-tab-strip" role="group" aria-label="Browser tabs">
              {tabs.length === 0 ? (
                <div className="osb-browser-no-tabs">No open tabs. Open a URL below.</div>
              ) : (
                tabs.map((tab) => {
                  const isFocused = tab.id === focusedTabID
                  return (
                    <div
                      key={tab.id}
                      className={`osb-browser-tab-item ${isFocused ? 'active' : ''}`}
                    >
                      <button type="button" className="osb-browser-tab-title" aria-pressed={isFocused}
                        onClick={() => handleSelectTab(tab.id)} title={tab.url}>{tab.title || tab.url}</button>
                      <button
                        type="button"
                        className="osb-browser-tab-close"
                        onClick={(e) => handleCloseTab(e, tab.id)}
                        aria-label={`Close tab ${tab.title || tab.url}`}
                      >
                        <LuX size={12} />
                      </button>
                    </div>
                  )
                })
              )}
            </div> : null}

            {/* Address bar / open / navigate form */}
            <form onSubmit={focusedTabID ? handleNavigateTab : handleOpenTab} className="osb-browser-preview-form">
              <div className="osb-browser-url-row">
                <input
                  type="text"
                  aria-label="Preview URL"
                  maxLength={2048}
                  className="osb-browser-url-input"
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  placeholder={focusedTab ? focusedTab.url : 'http://localhost:3000'}
                  disabled={!ready}
                />
                {focusedTabID ? <Btn type="submit" variant="outline" size="xs" disabled={!ready}>Go</Btn> : null}
                <Btn type={focusedTabID ? 'button' : 'submit'} variant="primary" size="xs"
                  disabled={!ready || tabs.length >= 6} onClick={focusedTabID ? handleOpenTab : undefined}>
                  Open preview
                </Btn>
              </div>
            </form>

            {/* Page Title & Address info if focused */}
            {focusedTab && (
              <div className="osb-browser-current-address-bar">
                <span className="osb-browser-addr-label">Active:</span>
                <span className="osb-browser-addr-val" title={focusedTab.url}>{focusedTab.url}</span>
              </div>
            )}

            {/* Response Output Container */}
            <div className="osb-browser-preview-output-container">
              <div className="osb-browser-preview-output-header">
                <span className="osb-browser-preview-output-title">
                  {pageInfo ? pageInfo.url : 'Response text'}
                </span>
                {pageInfo && (
                  <span className="osb-browser-preview-status-pill">
                    Status: {pageInfo.status}
                  </span>
                )}
              </div>
              <div className="osb-browser-preview-output-body" ref={outputRef}>
                {pageInfo ? (
                  <div className="osb-browser-page-content">
                    <pre className="osb-browser-preview-text">{pageInfo.text || '(empty response text)'}</pre>
                    {pageInfo.controls && pageInfo.controls.length > 0 && (
                      <ul className="osb-browser-form" aria-label="Form fields (agent-filled, never submitted)">
                        {pageInfo.controls.map((control, idx) => {
                          const Icon = controlIcon(control)
                          const focused = idx === pageInfo.focusedControl
                          return (
                            <li
                              key={idx}
                              className={
                                'osb-browser-form-row' +
                                (focused ? ' agent-focused' : '') +
                                (control.disabled ? ' is-disabled' : '')
                              }
                              aria-current={focused ? 'true' : undefined}
                              title={`${control.role}${control.disabled ? ', disabled' : ''}`}
                            >
                              <Icon size={12} aria-hidden />
                              <span className="osb-browser-form-label">{control.label || control.role}</span>
                              {control.state ? (
                                <span className="osb-browser-form-value">{control.state}</span>
                              ) : null}
                            </li>
                          )
                        })}
                      </ul>
                    )}
                    {pageInfo.links && pageInfo.links.length > 0 && (
                      <div className="osb-browser-page-links">
                        <span className="osb-browser-links-heading">Page Links:</span>
                        <div className="osb-browser-links-list">
                          {pageInfo.links.map((link, idx) => (
                            <button
                              key={idx}
                              type="button"
                              className={
                                'osb-browser-link-btn' +
                                (idx === pageInfo.focusedLink ? ' agent-focused' : '')
                              }
                              aria-current={idx === pageInfo.focusedLink ? 'true' : undefined}
                              onClick={() => handleNavigateLink(link.url)}
                              title={link.url}
                            >
                              {link.label || link.url}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="osb-browser-preview-placeholder">
                    <span>Enter a local URL and click <strong>Open preview</strong>.</span>

                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
