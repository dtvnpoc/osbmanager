import { useCallback, useEffect, useState } from 'react'
import { LuQrCode, LuKey, LuCopy, LuCheck, LuSmartphone, LuRefreshCw } from 'react-icons/lu'
import type { SyncApi } from './types'
import { Block, Btn, ConfirmButton, Empty, ICON_SMALL, Notice, Spinner, Tag } from './ui'
import qrcode from 'qrcode-generator'
import './opencode-apps.css'

type AppDevice = {
  id: string
  name: string
  kind: 'password' | 'paired'
  created_at: number
  last_used_at: number | null
  /** Who paired it (shown to admins); its app sees only that user's clients. */
  owner?: string | null
}

type PairResult = {
  code: string
  expires_in: number
  link: string
  qr: string
}

type PasswordResult = {
  id: string
  name: string
  kind: 'password'
  password: string
}

const errorText = (caught: unknown) => (caught instanceof Error ? caught.message : 'Request failed')

function formatTime(unix: number | null): string {
  if (!unix) return 'Never'
  const diff = Math.floor(Date.now() / 1000) - unix
  if (diff < 60) return 'Just now'
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`
  return new Date(unix * 1000).toLocaleDateString()
}

export function OpenCodeApps({ api }: { api: SyncApi }) {
  const [apps, setApps] = useState<AppDevice[] | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [copiedKey, setCopiedKey] = useState('')

  // Modal / active view states: 'list' | 'pair' | 'add-password' | 'show-password'
  const [mode, setMode] = useState<'list' | 'pair' | 'add-password' | 'show-password'>('list')

  // Pair state
  const [pairName, setPairName] = useState('Paired device')
  const [pairing, setPairing] = useState(false)
  const [pairData, setPairData] = useState<PairResult | null>(null)
  const [expiresAt, setExpiresAt] = useState<number>(0)
  const [timeLeft, setTimeLeft] = useState<number>(0)

  // Add password state
  const [passName, setPassName] = useState('')
  const [addingPass, setAddingPass] = useState(false)
  const [createdPass, setCreatedPass] = useState<PasswordResult | null>(null)

  const load = useCallback(async () => {
    try {
      const res = await api<AppDevice[]>('/api/apps')
      setApps(res)
    } catch (caught) {
      setError(errorText(caught))
      setApps([])
    }
  }, [api])

  useEffect(() => {
    void load()
  }, [load])

  // Countdown timer for pairing code
  useEffect(() => {
    if (!pairData || expiresAt === 0) return
    const interval = setInterval(() => {
      const remaining = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000))
      setTimeLeft(remaining)
      if (remaining === 0) {
        clearInterval(interval)
      }
    }, 500)
    return () => clearInterval(interval)
  }, [pairData, expiresAt])

  const copyText = async (text: string, key: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedKey(key)
      setTimeout(() => setCopiedKey(''), 2000)
    } catch {
      setError('Failed to copy to clipboard')
    }
  }

  const startPairing = async () => {
    setPairing(true)
    setError('')
    setNotice('')
    try {
      const nameToUse = pairName.trim() || 'Paired device'
      const res = await api<PairResult>('/api/apps/pair', 'POST', { name: nameToUse })
      setPairData(res)
      setExpiresAt(Date.now() + res.expires_in * 1000)
      setTimeLeft(res.expires_in)
      setMode('pair')
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setPairing(false)
    }
  }

  const createPasswordApp = async () => {
    if (!passName.trim()) return
    setAddingPass(true)
    setError('')
    setNotice('')
    try {
      const res = await api<PasswordResult>('/api/apps', 'POST', { name: passName.trim() })
      setCreatedPass(res)
      setPassName('')
      setMode('show-password')
      await load()
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setAddingPass(false)
    }
  }

  const revoke = async (id: string) => {
    setError('')
    setNotice('')
    try {
      await api(`/api/apps/${encodeURIComponent(id)}`, 'DELETE')
      setNotice('Access revoked successfully.')
      await load()
    } catch (caught) {
      setError(errorText(caught))
    }
  }

  // Render QR code SVG
  const renderQrSvg = (jsonStr: string) => {
    try {
      const qr = qrcode(0, 'M')
      qr.addData(jsonStr)
      qr.make()
      const svgTag = qr.createSvgTag({
        scalable: true,
        margin: 2,
      })
      return svgTag
    } catch {
      return ''
    }
  }

  const serverUrl = window.location.origin

  return (
    <Block
      title="OpenCode apps"
      hint="Connect OpenCode Desktop, iOS or Android to every computer here. Each device signs in with its own password or a one-time pairing code."
    >
      {error ? <Notice tone="error">{error}</Notice> : null}
      {notice ? <Notice tone="success">{notice}</Notice> : null}

      {/* Mode Views */}
      {mode === 'pair' && pairData ? (
        <div className="osb-app-flow">
          <div className="osb-app-flow-header">
            <h3>Pair with QR code</h3>
            <Btn size="xs" variant="ghost" onClick={() => setMode('list')}>
              Done
            </Btn>
          </div>
          <p className="osb-hint">In the OpenCode app, scan this code, or paste the link.</p>

          <div className={'osb-app-qr-box' + (timeLeft === 0 ? ' is-expired' : '')}>
            <div
              className="osb-app-qr"
              dangerouslySetInnerHTML={{ __html: renderQrSvg(pairData.qr) }}
            />
          </div>

          <div className="osb-app-link-row">
            <input className="osb-input osb-mono" readOnly value={pairData.link} />
            <Btn
              size="xs"
              variant="outline"
              icon={copiedKey === 'link' ? <LuCheck {...ICON_SMALL} /> : <LuCopy {...ICON_SMALL} />}
              onClick={() => void copyText(pairData.link, 'link')}
            >
              {copiedKey === 'link' ? 'Copied' : 'Copy'}
            </Btn>
          </div>

          <div className="osb-app-pair-footer">
            <div className="osb-app-countdown">
              {timeLeft > 0 ? (
                <span>
                  Code expires in <strong className="osb-mono">{timeLeft}s</strong>
                </span>
              ) : (
                <span className="osb-warn-text">Code expired</span>
              )}
            </div>
            <Btn
              size="xs"
              variant="primary"
              disabled={pairing}
              icon={<LuRefreshCw {...ICON_SMALL} />}
              onClick={() => void startPairing()}
            >
              Generate new code
            </Btn>
          </div>
        </div>
      ) : mode === 'add-password' ? (
        <div className="osb-app-flow">
          <div className="osb-app-flow-header">
            <h3>Add password login</h3>
            <Btn size="xs" variant="ghost" onClick={() => setMode('list')}>
              Cancel
            </Btn>
          </div>
          <p className="osb-hint">
            Create a dedicated password for a device or script to connect to this server.
          </p>

          <label className="osb-hook-field">
            <span>Device name</span>
            <input
              className="osb-input"
              placeholder="e.g. MacBook Pro, CI Server, Home iPad"
              value={passName}
              autoFocus
              onChange={(e) => setPassName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && passName.trim() && !addingPass) {
                  void createPasswordApp()
                }
              }}
            />
          </label>

          <div className="osb-hook-actions">
            <Btn variant="outline" onClick={() => setMode('list')}>
              Cancel
            </Btn>
            <Btn
              variant="primary"
              loading={addingPass}
              disabled={!passName.trim()}
              onClick={() => void createPasswordApp()}
            >
              Create password
            </Btn>
          </div>
        </div>
      ) : mode === 'show-password' && createdPass ? (
        <div className="osb-app-flow osb-app-success-box">
          <div className="osb-app-flow-header">
            <h3>Password created</h3>
          </div>
          <Notice tone="warning">Copy the password now. It is not shown again.</Notice>

          <div className="osb-app-cred-grid">
            <div className="osb-app-cred-label">Server URL</div>
            <div className="osb-app-cred-val-row">
              <input className="osb-input osb-mono" readOnly value={serverUrl} />
              <Btn
                size="xs"
                variant="outline"
                icon={
                  copiedKey === 'url' ? <LuCheck {...ICON_SMALL} /> : <LuCopy {...ICON_SMALL} />
                }
                onClick={() => void copyText(serverUrl, 'url')}
              >
                {copiedKey === 'url' ? 'Copied' : 'Copy'}
              </Btn>
            </div>

            <div className="osb-app-cred-label">Username</div>
            <div className="osb-app-cred-val-row">
              <input className="osb-input osb-mono" readOnly value="opencode" />
              <Btn
                size="xs"
                variant="outline"
                icon={
                  copiedKey === 'user' ? <LuCheck {...ICON_SMALL} /> : <LuCopy {...ICON_SMALL} />
                }
                onClick={() => void copyText('opencode', 'user')}
              >
                {copiedKey === 'user' ? 'Copied' : 'Copy'}
              </Btn>
            </div>

            <div className="osb-app-cred-label">Password</div>
            <div className="osb-app-cred-val-row">
              <code className="osb-mono osb-app-secret">{createdPass.password}</code>
              <Btn
                size="xs"
                variant="primary"
                icon={
                  copiedKey === 'pass' ? <LuCheck {...ICON_SMALL} /> : <LuCopy {...ICON_SMALL} />
                }
                onClick={() => void copyText(createdPass.password, 'pass')}
              >
                {copiedKey === 'pass' ? 'Copied' : 'Copy'}
              </Btn>
            </div>
          </div>

          <div className="osb-hook-actions" style={{ marginTop: '16px' }}>
            <Btn
              variant="primary"
              onClick={() => {
                setCreatedPass(null)
                setMode('list')
              }}
            >
              Done
            </Btn>
          </div>
        </div>
      ) : (
        /* Default List View */
        <div className="osb-apps-view">
          <div className="osb-apps-toolbar">
            <div className="osb-apps-name-input-wrap">
              <input
                className="osb-input"
                placeholder="Device name (for QR code)"
                value={pairName}
                onChange={(e) => setPairName(e.target.value)}
              />
            </div>
            <div className="osb-apps-buttons">
              <Btn
                variant="primary"
                loading={pairing}
                icon={<LuQrCode {...ICON_SMALL} />}
                onClick={() => void startPairing()}
              >
                Pair with QR code
              </Btn>
              <Btn
                variant="outline"
                icon={<LuKey {...ICON_SMALL} />}
                onClick={() => {
                  setPassName(pairName !== 'Paired device' ? pairName : '')
                  setMode('add-password')
                }}
              >
                Add password
              </Btn>
            </div>
          </div>

          {apps === null ? (
            <span role="status" className="osb-apps-loading">
              <Spinner /> Loading devices…
            </span>
          ) : apps.length === 0 ? (
            <Empty>No devices yet.</Empty>
          ) : (
            <ul className="osb-apps-list">
              {apps.map((app) => (
                <li key={app.id} className="osb-app-item">
                  <div className="osb-app-info">
                    <div className="osb-app-title-row">
                      <LuSmartphone {...ICON_SMALL} />
                      <span className="osb-app-name">{app.name}</span>
                      <Tag tone={app.kind === 'paired' ? 'ok' : 'neutral'}>
                        {app.kind === 'paired' ? 'Paired' : 'Password'}
                      </Tag>
                    </div>
                    <div className="osb-app-meta">
                      <span>Added {formatTime(app.created_at)}</span>
                      <span className="osb-app-sep">•</span>
                      <span>Last used {formatTime(app.last_used_at)}</span>
                      {app.owner ? (
                        <>
                          <span className="osb-app-sep">•</span>
                          <span className="osb-ellipsis" title={`Paired by ${app.owner}`}>{app.owner}</span>
                        </>
                      ) : null}
                    </div>
                  </div>
                  <div className="osb-app-actions">
                    <ConfirmButton
                      label="Revoke"
                      confirmLabel="Revoke access"
                      tone="danger"
                      onConfirm={() => void revoke(app.id)}
                    />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Block>
  )
}
