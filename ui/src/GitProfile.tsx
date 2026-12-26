import { useCallback, useEffect, useState } from 'react'
import { LuGitBranch, LuPencil, LuPlus, LuRefreshCw, LuX } from 'react-icons/lu'
import { HttpError } from './api'
import { timeAgo } from './format'
import type { SyncApi } from './types'
import { Btn, ICON_SMALL, Spinner } from './ui'
import './vscode-profile.css'

/** `GET /api/sandboxes/git`: tokens never come back, only whether one is saved. */
type GitProfile = {
  revision: number
  name: string
  email: string
  credentials: { host: string; username: string; has_token: boolean }[]
  updated_at: number | null
}

/** One row being edited; an empty token keeps the saved one. */
type Row = { key: number; host: string; username: string; token: string; saved: boolean }

let nextKey = 0

/** A host as git names it: github.com, or a URL pasted by mistake. */
function hostOf(input: string) {
  const text = input.trim().toLowerCase()
  try {
    if (text.includes('://')) return new URL(text).host
  } catch {}
  return text.replace(/\/.*$/, '')
}

/**
 * Git identity and HTTPS tokens shared by every sandbox: entered once here, used by git
 * in each sandbox through its credential helper. Hidden on managers without the API.
 */
export function GitProfileCard({ api }: { api: SyncApi }) {
  const [profile, setProfile] = useState<GitProfile | null>(null)
  const [missing, setMissing] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [editing, setEditing] = useState(false)
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [rows, setRows] = useState<Row[]>([])
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [saved, setSaved] = useState(false)

  const load = useCallback(async () => {
    try {
      const next = await api<GitProfile>('/api/sandboxes/git')
      setProfile(next)
      setMissing(false)
      setLoadError('')
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) setMissing(true)
      else setLoadError(e instanceof Error ? e.message : 'Could not load the git settings')
    }
  }, [api])

  useEffect(() => {
    void load()
  }, [load])

  if (missing) return null

  const startEdit = () => {
    if (!profile) return
    setName(profile.name)
    setEmail(profile.email)
    setRows(
      profile.credentials.map((c) => ({ key: nextKey++, host: c.host, username: c.username, token: '', saved: c.has_token })),
    )
    setSaveError('')
    setSaved(false)
    setEditing(true)
  }

  const update = (key: number, patch: Partial<Row>) =>
    setRows((current) => current.map((row) => (row.key === key ? { ...row, ...patch } : row)))

  const save = async () => {
    if (saving) return
    setSaving(true)
    setSaveError('')
    try {
      const next = await api<GitProfile>('/api/sandboxes/git', 'PUT', {
        name,
        email,
        credentials: rows
          .filter((row) => row.host.trim() || row.token.trim())
          .map((row) => ({
            host: hostOf(row.host),
            username: row.username.trim(),
            ...(row.token.trim() ? { token: row.token.trim() } : {}),
          })),
      })
      setProfile(next)
      setRows([])
      setEditing(false)
      setSaved(true)
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : 'Could not save the git settings')
    } finally {
      setSaving(false)
    }
  }

  const cancel = () => {
    setRows([])
    setEditing(false)
    setSaveError('')
  }

  return (
    <section className="osb-vsc-card" aria-label="Git for sandboxes">
      <div className="osb-vsc-head">
        <div className="osb-vsc-title">
          <LuGitBranch {...ICON_SMALL} />
          <strong>Git</strong>
          {profile ? <span className="osb-vsc-rev">rev {profile.revision}</span> : null}
        </div>
        <div className="osb-vsc-tools">
          <button type="button" className="osb-iconbtn" aria-label="Reload git settings" title="Reload" onClick={() => void load()}>
            <LuRefreshCw {...ICON_SMALL} />
          </button>
          {!editing ? (
            <Btn size="xs" variant="outline" icon={<LuPencil {...ICON_SMALL} />} disabled={!profile} onClick={startEdit}>
              Edit
            </Btn>
          ) : null}
        </div>
      </div>

      <p className="osb-vsc-copy">
        Every sandbox commits as this name and email, and git signs in to these hosts over HTTPS
        with the saved token, so you don't sign in again in each sandbox. Tokens are stored
        encrypted and never shown again. <code>git config --global</code> in a sandbox overrides
        the identity. Sandboxes made from older images need <strong>Update</strong> first.
      </p>

      {loadError ? (
        <p className="osb-msg-error" role="alert">
          {loadError}
        </p>
      ) : !profile ? (
        <p className="osb-muted">
          <Spinner /> Loading git settings
        </p>
      ) : !editing ? (
        <div className="osb-vsc-meta">
          <span className="osb-wrap">
            {profile.name || profile.email
              ? `${profile.name || 'No name'}${profile.email ? ` <${profile.email}>` : ''}`
              : 'No identity'}
          </span>
          <span className="osb-wrap">
            {profile.credentials.length
              ? profile.credentials.map((c) => (c.username ? `${c.username}@${c.host}` : c.host)).join(', ')
              : 'No tokens'}
          </span>
          <span className="osb-vsc-who">
            {profile.updated_at
              ? `Updated ${timeAgo(profile.updated_at) === 'now' ? 'just now' : timeAgo(profile.updated_at) + ' ago'}`
              : 'Never updated'}
          </span>
          {saved ? <span className="osb-vsc-saved">Saved</span> : null}
        </div>
      ) : (
        <form
          className="osb-vsc-form"
          autoComplete="off"
          onSubmit={(e) => {
            e.preventDefault()
            void save()
          }}
        >
          <label className="osb-vsc-field">
            <span className="osb-vsc-label">Name (user.name)</span>
            <input className="osb-input" value={name} placeholder="Your Name" onChange={(e) => setName(e.target.value)} />
          </label>
          <label className="osb-vsc-field">
            <span className="osb-vsc-label">Email (user.email)</span>
            <input
              className="osb-input"
              type="email"
              value={email}
              placeholder="you@example.com"
              onChange={(e) => setEmail(e.target.value)}
            />
          </label>

          <div className="osb-vsc-field">
            <span className="osb-vsc-label">HTTPS tokens</span>
            {rows.length === 0 ? <span className="osb-muted osb-vsc-none">No tokens.</span> : null}
            {rows.map((row) => (
              <div key={row.key} className="osb-git-row">
                <input
                  className="osb-input"
                  aria-label="Host"
                  placeholder="github.com"
                  spellCheck={false}
                  autoCapitalize="off"
                  value={row.host}
                  onChange={(e) => update(row.key, { host: e.target.value })}
                />
                <input
                  className="osb-input"
                  aria-label="Username (optional)"
                  placeholder="username (optional)"
                  spellCheck={false}
                  autoCapitalize="off"
                  value={row.username}
                  onChange={(e) => update(row.key, { username: e.target.value })}
                />
                <input
                  className="osb-input"
                  type="password"
                  aria-label="Token"
                  autoComplete="new-password"
                  placeholder={row.saved ? 'Saved; type to replace' : 'Token, e.g. ghp_…'}
                  value={row.token}
                  onChange={(e) => update(row.key, { token: e.target.value })}
                />
                <button
                  type="button"
                  className="osb-iconbtn"
                  aria-label={`Remove ${row.host || 'token'}`}
                  title="Remove"
                  onClick={() => setRows((current) => current.filter((r) => r.key !== row.key))}
                >
                  <LuX {...ICON_SMALL} />
                </button>
              </div>
            ))}
            <div>
              <Btn
                size="xs"
                variant="outline"
                icon={<LuPlus {...ICON_SMALL} />}
                onClick={() =>
                  setRows((current) => [
                    ...current,
                    { key: nextKey++, host: current.length ? '' : 'github.com', username: '', token: '', saved: false },
                  ])
                }
              >
                Add token
              </Btn>
            </div>
            <span className="osb-muted">
              For GitHub, a fine-grained token with Contents read and write on the repositories you use.
            </span>
          </div>

          {saveError ? (
            <p className="osb-vsc-err" role="alert">
              {saveError}
            </p>
          ) : null}

          <div className="osb-vsc-actions">
            <Btn size="xs" variant="ghost" disabled={saving} onClick={cancel}>
              Cancel
            </Btn>
            <Btn size="xs" variant="primary" type="submit" loading={saving}>
              Save
            </Btn>
          </div>
        </form>
      )}
    </section>
  )
}
