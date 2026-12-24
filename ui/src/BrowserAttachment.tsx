import { useState, useEffect, useRef } from 'react'
import {
  LuGlobe,
  LuX,
  LuShieldCheck,
  LuExternalLink,
  LuTriangle,
} from 'react-icons/lu'
import { Btn, Spinner } from './ui'
import './browser-attachment.css'

export interface BrowserAttachmentProps {
  token: string
  clientID: string
  sessionID: string
  onClose: () => void
}

export function BrowserAttachment({
  token,
  clientID,
  sessionID,
  onClose,
}: BrowserAttachmentProps) {
  const [attached, setAttached] = useState<boolean>(false)
  const [connecting, setConnecting] = useState<boolean>(false)
  const [connected, setConnected] = useState<boolean>(false)
  const [ready, setReady] = useState<boolean>(false)
  const [urlInput, setUrlInput] = useState<string>('http://localhost:3000')
  const [previewing, setPreviewing] = useState<boolean>(false)
  const [previewResult, setPreviewResult] = useState<{
    url: string
    status: number
    text: string
  } | null>(null)
  const [uiError, setUiError] = useState<string>('')

  const wsRef = useRef<WebSocket | null>(null)
  const activeRef = useRef<boolean>(true)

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
      setPreviewResult(null)
      setPreviewing(false)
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
            setReady(true)
            setUiError('')
          } else if (msg.type === 'preview') {
            setPreviewing(false)
            setPreviewResult({
              url: msg.url || urlInput,
              status: typeof msg.status === 'number' ? msg.status : 200,
              text: typeof msg.text === 'string' ? msg.text : '',
            })
          } else if (msg.type === 'error') {
            setPreviewing(false)
            setUiError(msg.message || 'Browser attachment error')
          }
        } catch {
          setPreviewing(false)
          setUiError('Unexpected message from browser attachment backend')
        }
      }

      ws.onerror = () => {
        if (!activeRef.current || wsRef.current !== ws) return
        setConnecting(false)
        setConnected(false)
        setReady(false)
        setPreviewing(false)
        setUiError('Failed to establish secure WebSocket connection for browser attachment.')
      }

      ws.onclose = () => {
        if (!activeRef.current || wsRef.current !== ws) return
        wsRef.current = null
        setAttached(false)
        setPreviewResult(null)
        setConnecting(false)
        setConnected(false)
        setReady(false)
        setPreviewing(false)
      }
    } catch (err) {
      setAttached(false)
      setConnecting(false)
      setConnected(false)
      setUiError(err instanceof Error ? err.message : 'Could not connect browser attachment.')
    }
  }

  const handleSendPreview = (e?: React.FormEvent) => {
    if (e) e.preventDefault()
    if (!ready || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
      setUiError('Browser attachment is not ready or connected yet.')
      return
    }
    const trimmed = urlInput.trim()
    if (!trimmed) {
      setUiError('Please enter a loopback HTTP URL to preview.')
      return
    }

    setUiError('')
    setPreviewing(true)
    setPreviewResult(null)

    wsRef.current.send(
      JSON.stringify({
        type: 'preview',
        url: trimmed,
      })
    )
  }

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
            Preview text from a local HTTP server on the selected OpenCode client.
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
              <span>OpenCode checks access. No redirects or page scripts.</span>
            </div>

            <form onSubmit={handleSendPreview} className="osb-browser-preview-form">
              <div className="osb-browser-url-row">
                <input
                  type="text"
                  aria-label="Preview URL"
                  maxLength={2048}
                  className="osb-browser-url-input"
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  placeholder="http://localhost:3000"
                  disabled={!ready || previewing}
                />
                <Btn
                  type="submit"
                  variant="primary"
                  size="sm"
                  disabled={!ready || previewing}
                  loading={previewing}
                  icon={<LuExternalLink size={14} />}
                >
                  Open preview
                </Btn>
              </div>
            </form>

            <div className="osb-browser-preview-output-container">
              <div className="osb-browser-preview-output-header">
                <span className="osb-browser-preview-output-title">Response text</span>
                {previewResult && (
                  <span className="osb-browser-preview-status-pill">
                    Status: {previewResult.status}
                  </span>
                )}
              </div>
              <div className="osb-browser-preview-output-body">
                {previewing ? (
                  <div className="osb-browser-preview-loading">
                    <Spinner />
                    <span>Loading preview?</span>
                  </div>
                ) : previewResult ? (
                  <pre className="osb-browser-preview-text">{previewResult.text || '(empty response text)'}</pre>
                ) : (
                  <div className="osb-browser-preview-placeholder">
                    <span>Enter a loopback HTTP URL above and click <strong>Open preview</strong> to inspect text response.</span>
                    <span className="osb-browser-preview-disclaimer">
                      Local HTTP text only. This panel does not run automated browser tools.
                    </span>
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
