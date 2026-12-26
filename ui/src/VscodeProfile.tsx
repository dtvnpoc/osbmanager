import { useCallback, useEffect, useRef, useState } from 'react'
import { LuPencil, LuPlus, LuRefreshCw, LuX } from 'react-icons/lu'
import { HttpError } from './api'
import { live } from './live'
import { timeAgo } from './format'
import type { SyncApi } from './types'
import { Btn, ICON_SMALL, Spinner } from './ui'
import './vscode-profile.css'

/** `GET /api/vscode/profile`: one VS Code profile shared by every sandbox. */
export type VscodeProfile = {
  revision: number
  settings: Record<string, unknown>
  keybindings: unknown[]
  /** Snippet file name to text; edited in VS Code, kept by admin saves. */
  snippets?: Record<string, string>
  extensions: string[]
  updated_at: number | null
  updated_by: string | null
}

const EXTENSION_ID = /^[A-Za-z0-9][A-Za-z0-9-]*\.[A-Za-z0-9][A-Za-z0-9._-]*$/

const pretty = (value: unknown) => JSON.stringify(value, null, 2)

function plural(count: number, word: string) {
  return `${count} ${word}${count === 1 ? '' : 's'}`
}

type Draft = { settings: string; keybindings: string; extensions: string[] }

function parseDraft(draft: Draft): { settings?: Record<string, unknown>; keybindings?: unknown[]; error: { settings?: string; keybindings?: string } } {
  const error: { settings?: string; keybindings?: string } = {}
  let settings: Record<string, unknown> | undefined
  let keybindings: unknown[] | undefined
  try {
    const value = JSON.parse(draft.settings.trim() || '{}')
    if (value && typeof value === 'object' && !Array.isArray(value)) settings = value
    else error.settings = 'Settings must be a JSON object, like { "editor.fontSize": 14 }'
  } catch (e) {
    error.settings = `Invalid JSON: ${e instanceof Error ? e.message : 'parse error'}`
  }
  try {
    const value = JSON.parse(draft.keybindings.trim() || '[]')
    if (Array.isArray(value)) keybindings = value
    else error.keybindings = 'Keybindings must be a JSON array, like [{ "key": "ctrl+k", "command": "…" }]'
  } catch (e) {
    error.keybindings = `Invalid JSON: ${e instanceof Error ? e.message : 'parse error'}`
  }
  return { settings, keybindings, error }
}

/**
 * VS Code settings sync for sandboxes: settings, keybindings and extensions that every
 * sandbox's built-in OpenCode extension applies (and reports changes back). Hidden on
 * managers without the API (404).
 */
export function VscodeProfileCard({ api }: { api: SyncApi }) {
  const [profile, setProfile] = useState<VscodeProfile | null>(null)
  const [missing, setMissing] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState<Draft>({ settings: '{}', keybindings: '[]', extensions: [] })
  const [extInput, setExtInput] = useState('')
  const [extError, setExtError] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [conflict, setConflict] = useState(false)
  const [saved, setSaved] = useState(false)
  const editingRef = useRef(editing)
  editingRef.current = editing
  /** The revision the current edit started from; sent as `base_revision`. */
  const baseRevision = useRef(0)

  const load = useCallback(async () => {
    try {
      const next = await api<VscodeProfile>('/api/vscode/profile')
      setProfile(next)
      setMissing(false)
      setLoadError('')
      return next
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) setMissing(true)
      else setLoadError(e instanceof Error ? e.message : 'Could not load the VS Code profile')
      return null
    }
  }, [api])

  useEffect(() => {
    void load()
  }, [load])

  // Live: another browser or a sandbox's VS Code changed the profile.
  useEffect(() => {
    let debounce: number | undefined
    const off = live.onVscodeProfile(() => {
      window.clearTimeout(debounce)
      debounce = window.setTimeout(() => {
        void load().then((next) => {
          // While editing, the user's text stays; Save will report the conflict.
          if (next && editingRef.current) setConflict((current) => current || next.revision !== baseRevision.current)
        })
      }, 400)
    })
    return () => {
      window.clearTimeout(debounce)
      off()
    }
  }, [load])

  if (missing) return null

  const startEdit = () => {
    if (!profile) return
    baseRevision.current = profile.revision
    setDraft({
      settings: pretty(profile.settings ?? {}),
      keybindings: pretty(profile.keybindings ?? []),
      extensions: [...(profile.extensions ?? [])],
    })
    setExtInput('')
    setExtError('')
    setSaveError('')
    setConflict(false)
    setSaved(false)
    setEditing(true)
  }

  const addExtension = () => {
    const id = extInput.trim()
    if (!id) return
    if (!EXTENSION_ID.test(id)) {
      setExtError('Use the publisher.name id, like esbenp.prettier-vscode')
      return
    }
    if (draft.extensions.some((e) => e.toLowerCase() === id.toLowerCase())) {
      setExtError('Already in the list')
      return
    }
    setDraft((d) => ({ ...d, extensions: [...d.extensions, id] }))
    setExtInput('')
    setExtError('')
  }

  const parsed = parseDraft(draft)
  const invalid = !!parsed.error.settings || !!parsed.error.keybindings

  const save = async () => {
    if (invalid || saving) return
    setSaving(true)
    setSaveError('')
    try {
      const next = await api<VscodeProfile>('/api/vscode/profile', 'PUT', {
        base_revision: baseRevision.current,
        settings: parsed.settings,
        keybindings: parsed.keybindings,
        extensions: draft.extensions,
      })
      setProfile(next)
      setEditing(false)
      setConflict(false)
      setSaved(true)
    } catch (e) {
      if (e instanceof HttpError && e.status === 409) {
        // Changed elsewhere: load the new revision but keep the user's text on screen.
        const next = await load()
        if (next) baseRevision.current = next.revision
        setConflict(true)
        setSaveError('The profile changed elsewhere since you started editing. Your text is kept; review it and save again to overwrite.')
      } else {
        setSaveError(e instanceof Error ? e.message : 'Could not save the profile')
      }
    } finally {
      setSaving(false)
    }
  }

  const settingsCount = profile ? Object.keys(profile.settings ?? {}).length : 0
  const keyCount = profile?.keybindings?.length ?? 0
  const extCount = profile?.extensions?.length ?? 0

  return (
    <section className="osb-vsc-card" aria-label="VS Code settings sync">
      <div className="osb-vsc-head">
        <div className="osb-vsc-title">
          <strong>VS Code settings sync</strong>
          {profile ? <span className="osb-vsc-rev">rev {profile.revision}</span> : null}
        </div>
        <div className="osb-vsc-tools">
          <button
            type="button"
            className="osb-iconbtn"
            aria-label="Reload VS Code profile"
            title="Reload"
            onClick={() => void load()}
          >
            <LuRefreshCw {...ICON_SMALL} />
          </button>
          {!editing ? (
            <Btn
              size="xs"
              variant="outline"
              className="osb-vsc-edit"
              icon={<LuPencil {...ICON_SMALL} />}
              disabled={!profile}
              onClick={startEdit}
            >
              Edit
            </Btn>
          ) : null}
        </div>
      </div>

      <p className="osb-vsc-copy">
        Every sandbox's built-in OpenCode extension applies this profile (settings, keybindings,
        snippets, extensions and themes) and sends back changes made in VS Code. Turn sync off per
        sandbox above. Sandboxes made from older images need <strong>Update</strong> first.
      </p>

      {loadError ? (
        <p className="osb-msg-error" role="alert">
          {loadError}
        </p>
      ) : !profile ? (
        <p className="osb-muted">
          <Spinner /> Loading profile
        </p>
      ) : (
        <div className="osb-vsc-meta">
          <span>{plural(settingsCount, 'setting')}</span>
          <span>{plural(keyCount, 'keybinding')}</span>
          <span>{plural(extCount, 'extension')}</span>
          <span>{plural(Object.keys(profile.snippets ?? {}).length, 'snippet file')}</span>
          <span className="osb-vsc-who">
            {profile.updated_at
              ? `Updated ${timeAgo(profile.updated_at) === 'now' ? 'just now' : timeAgo(profile.updated_at) + ' ago'}${profile.updated_by ? ` by ${profile.updated_by}` : ''}`
              : 'Never updated'}
          </span>
          {saved && !editing ? <span className="osb-vsc-saved">Saved</span> : null}
        </div>
      )}

      {editing ? (
        <form
          className="osb-vsc-form"
          onSubmit={(e) => {
            e.preventDefault()
            void save()
          }}
        >
          <label className="osb-vsc-field">
            <span className="osb-vsc-label">Settings (settings.json)</span>
            <textarea
              className={'osb-vsc-json' + (parsed.error.settings ? ' is-invalid' : '')}
              spellCheck={false}
              value={draft.settings}
              rows={10}
              aria-invalid={!!parsed.error.settings}
              onChange={(e) => setDraft((d) => ({ ...d, settings: e.target.value }))}
            />
            {parsed.error.settings ? <span className="osb-vsc-err">{parsed.error.settings}</span> : null}
          </label>

          <label className="osb-vsc-field">
            <span className="osb-vsc-label">Keybindings (keybindings.json)</span>
            <textarea
              className={'osb-vsc-json' + (parsed.error.keybindings ? ' is-invalid' : '')}
              spellCheck={false}
              value={draft.keybindings}
              rows={6}
              aria-invalid={!!parsed.error.keybindings}
              onChange={(e) => setDraft((d) => ({ ...d, keybindings: e.target.value }))}
            />
            {parsed.error.keybindings ? <span className="osb-vsc-err">{parsed.error.keybindings}</span> : null}
          </label>

          <div className="osb-vsc-field">
            <span className="osb-vsc-label">Extensions</span>
            {draft.extensions.length ? (
              <ul className="osb-vsc-exts">
                {draft.extensions.map((id) => (
                  <li key={id} className="osb-vsc-ext">
                    <span className="osb-ellipsis" title={id}>
                      {id}
                    </span>
                    <button
                      type="button"
                      aria-label={`Remove ${id}`}
                      title="Remove"
                      onClick={() => setDraft((d) => ({ ...d, extensions: d.extensions.filter((e) => e !== id) }))}
                    >
                      <LuX {...ICON_SMALL} />
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <span className="osb-muted osb-vsc-none">No extensions.</span>
            )}
            <div className="osb-vsc-addext">
              <input
                className="osb-input"
                aria-label="Extension id"
                placeholder="publisher.extension"
                spellCheck={false}
                autoCapitalize="off"
                value={extInput}
                onChange={(e) => {
                  setExtInput(e.target.value)
                  setExtError('')
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    addExtension()
                  }
                }}
              />
              <Btn size="xs" variant="outline" icon={<LuPlus {...ICON_SMALL} />} onClick={addExtension}>
                Add
              </Btn>
            </div>
            {extError ? <span className="osb-vsc-err">{extError}</span> : null}
          </div>

          {saveError ? (
            <p className={'osb-vsc-err' + (conflict ? ' is-conflict' : '')} role="alert">
              {saveError}
            </p>
          ) : conflict ? (
            <p className="osb-vsc-err is-conflict" role="status">
              The profile changed elsewhere while you were editing. Saving will report a conflict first.
            </p>
          ) : null}

          <div className="osb-vsc-actions">
            <Btn
              size="xs"
              variant="ghost"
              disabled={saving}
              onClick={() => {
                setEditing(false)
                setSaveError('')
                setConflict(false)
              }}
            >
              Cancel
            </Btn>
            <Btn size="xs" variant="primary" type="submit" className="osb-vsc-save" loading={saving} disabled={invalid}>
              Save
            </Btn>
          </div>
        </form>
      ) : null}
    </section>
  )
}
