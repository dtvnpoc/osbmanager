import { useEffect, useState, type FormEvent } from 'react'
import { Field, Input } from '@chakra-ui/react'
import { LuCheck, LuMonitorSmartphone, LuX } from 'react-icons/lu'
import { errorMessage, request } from './api'
import { Btn, Notice, Spinner } from './ui'

type DeviceRequest = { user_code: string; name: string; location: string; expires_at: number }

/** The code in `/auth/device/<code>`, or '' on `/auth/device`. */
export function deviceCodeFromPath(pathname: string): string | null {
  const match = /^\/auth\/device(?:\/([^/]*))?\/?$/.exec(pathname)
  if (!match) return null
  try {
    return decodeURIComponent(match[1] ?? '')
  } catch {
    return ''
  }
}

const clean = (code: string) => code.replace(/[^a-z0-9]/gi, '').toUpperCase()

/**
 * The page a computer's "Connect to OSB Manager" opens, like an OAuth consent
 * screen: who is asking, from where, and Allow / Deny. Signed in only.
 */
export function DeviceAuthPage({ token, code: initial, email }: { token: string; code: string; email: string }) {
  const [code, setCode] = useState(clean(initial))
  const [typed, setTyped] = useState('')
  const [device, setDevice] = useState<DeviceRequest | null>(null)
  const [loading, setLoading] = useState(!!initial)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<'approved' | 'denied' | null>(null)

  useEffect(() => {
    if (!code) return
    let active = true
    setLoading(true)
    setError('')
    request<DeviceRequest>(token, `/api/devices/request/${encodeURIComponent(code)}`)
      .then((found) => active && setDevice(found))
      .catch((caught) => active && (setDevice(null), setError(errorMessage(caught))))
      .finally(() => active && setLoading(false))
    return () => {
      active = false
    }
  }, [code, token])

  const decide = async (approve: boolean) => {
    if (!device) return
    setBusy(true)
    setError('')
    try {
      await request(token, approve ? '/api/devices/approve' : '/api/devices/deny', 'POST', {
        user_code: device.user_code,
      })
      setDone(approve ? 'approved' : 'denied')
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setBusy(false)
    }
  }

  const submit = (event: FormEvent) => {
    event.preventDefault()
    const next = clean(typed)
    if (!next) return
    window.history.replaceState(null, '', `/auth/device/${next}`)
    setDevice(null)
    setCode(next)
  }

  return (
    <div className="osb-login">
      <div className="osb-login-card osb-consent">
        <div className="osb-login-head">
          <span className="osb-login-mark">OSB Manager</span>
          <h1>{done ? (done === 'approved' ? 'Computer connected' : 'Request denied') : 'Connect a computer'}</h1>
          <p>
            {done
              ? done === 'approved'
                ? 'You can close this tab and go back to OpenCode. It connects within a few seconds.'
                : 'The computer was not given access. You can close this tab.'
              : `Signed in as ${email || 'the administrator'}.`}
          </p>
        </div>

        {done ? (
          <div className={'osb-consent-result is-' + done}>
            {done === 'approved' ? <LuCheck size={28} /> : <LuX size={28} />}
          </div>
        ) : !code ? (
          <form className="osb-stack" onSubmit={submit}>
            <Field.Root required>
              <Field.Label>Code shown in OpenCode</Field.Label>
              <Input
                className="osb-input osb-mono"
                autoFocus
                autoComplete="off"
                spellCheck={false}
                placeholder="A1B2C3D4E5"
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
              />
            </Field.Root>
            <Btn type="submit" variant="primary" disabled={!clean(typed)}>
              Continue
            </Btn>
          </form>
        ) : loading ? (
          <div className="osb-consent-loading">
            <Spinner />
          </div>
        ) : device ? (
          <>
            <div className="osb-consent-who">
              <span className="osb-consent-icon">
                <LuMonitorSmartphone size={20} />
              </span>
              <div className="osb-consent-name">
                <strong className="osb-wrap">{device.name || 'Unnamed computer'}</strong>
                <span className="osb-mono osb-wrap">{device.location || 'Folder not reported'}</span>
              </div>
            </div>
            <p className="osb-consent-text">wants to connect to this manager. It will be able to:</p>
            <ul className="osb-consent-list">
              <li>run OpenCode sessions you start from here and other devices</li>
              <li>receive managed settings, skills and synced logins</li>
            </ul>
            <div className="osb-consent-code">
              <span>Code</span>
              <span className="osb-code-chip">{device.user_code}</span>
            </div>
            <p className="osb-hint">Only allow this if you just pressed Connect in OpenCode and it shows the same code.</p>
            {error ? <Notice tone="error">{error}</Notice> : null}
            <div className="osb-consent-actions">
              <Btn variant="outline" disabled={busy} onClick={() => void decide(false)}>
                Deny
              </Btn>
              <Btn variant="primary" loading={busy} onClick={() => void decide(true)}>
                Allow
              </Btn>
            </div>
          </>
        ) : (
          <>
            <Notice tone="warning">{error || 'This sign-in request was not found.'}</Notice>
            <Btn variant="outline" onClick={() => (setCode(''), setTyped(''), window.history.replaceState(null, '', '/auth/device'))}>
              Enter a code instead
            </Btn>
          </>
        )}

        <a className="osb-consent-home" href="/">
          Open OSB Manager
        </a>
      </div>
    </div>
  )
}
