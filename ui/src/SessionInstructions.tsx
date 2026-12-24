import { useEffect, useId, useState } from 'react'
import { LuPlus, LuRefreshCw, LuPencil, LuX, LuInfo } from 'react-icons/lu'
import { Btn, ICON_SMALL, Spinner, ConfirmButton } from './ui'
import './session-instructions.css'

type Entry = {
  key: string
  value: unknown
}

type Props = {
  sessionID: string
  directory?: string
  rpc: <T>(method: string, params?: Record<string, unknown>) => Promise<T>
}

const KEY_REGEX = /^[a-z0-9][a-z0-9._-]*$/

export function SessionInstructions({ sessionID, directory, rpc }: Props) {
  const [entries, setEntries] = useState<Entry[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [revision, refresh] = useState(0)

  // Editing or Adding state
  const [editingKey, setEditingKey] = useState<string | null>(null) // null = not editing, '' = adding new, string = editing existing key
  const [formKey, setFormKey] = useState('')
  const [formValueStr, setFormValueStr] = useState('')
  const [formError, setFormError] = useState('')
  const [saving, setSaving] = useState(false)

  const keyInputId = useId()
  const valInputId = useId()

  const path = `/api/experimental/session/${encodeURIComponent(sessionID)}/instructions/entries`

  useEffect(() => {
    let active = true
    setLoading(true)
    setError('')
    void rpc<{ status: number; truncated?: boolean; data?: { data?: Entry[] } }>('api.request', {
      method: 'GET',
      path,
      ...(directory ? { directory } : {}),
    }).then((response) => {
      if (!active) return
      if (response.status === 404) throw new Error('Session instructions are unavailable for this session or OpenCode version.')
      if (response.status !== 200) throw new Error(`OpenCode returned HTTP ${response.status}.`)
      if (response.truncated) throw new Error('Instruction entries exceed the relay size limit.')
      const list = response.data?.data
      if (!Array.isArray(list) || list.some((entry) => !entry || typeof entry.key !== 'string' || !KEY_REGEX.test(entry.key) || !Object.hasOwn(entry, 'value'))) {
        throw new Error('OpenCode did not return a complete instruction list.')
      }
      setEntries(list)
    }).catch((e: unknown) => {
      if (active) setError(e instanceof Error ? e.message : 'Could not load instruction entries.')
    }).finally(() => {
      if (active) setLoading(false)
    })
    return () => { active = false }
  }, [path, directory, rpc, revision])

  const reload = () => {
    setLoading(true)
    refresh((n) => n + 1)
  }

  const handleStartAdd = () => {
    setEditingKey('')
    setFormKey('')
    setFormValueStr('""')
    setFormError('')
  }

  const handleStartEdit = (entry: Entry) => {
    if (entry.key === 'osb-goal') return
    setEditingKey(entry.key)
    setFormKey(entry.key)
    try {
      setFormValueStr(JSON.stringify(entry.value, null, 2))
    } catch {
      setFormValueStr(String(entry.value))
    }
    setFormError('')
  }

  const handleCancelForm = () => {
    setEditingKey(null)
    setFormKey('')
    setFormValueStr('')
    setFormError('')
  }

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
    if (loading || saving || error || editingKey === null) return
    const trimmedKey = formKey.trim()

    if (!KEY_REGEX.test(trimmedKey)) {
      setFormError('Key must start with a-z, 0-9 and contain only a-z, 0-9, ., _, -')
      return
    }

    if (trimmedKey === 'osb-goal') {
      setFormError('osb-goal is reserved and managed via the Session Goal bar.')
      return
    }

    if (editingKey === '' && entries.some((en) => en.key === trimmedKey)) {
      setFormError('An entry with this key already exists.')
      return
    }

    let parsedValue: unknown
    const rawVal = formValueStr.trim()
    try {
      parsedValue = JSON.parse(rawVal)
    } catch (err) {
      setFormError(err instanceof Error ? `Invalid JSON: ${err.message}` : 'Invalid JSON value (strings require quotes like "text")')
      return
    }

    setSaving(true)
    setFormError('')
    setError('')
    setNotice('')

    try {
      const response = await rpc<{ status: number }>('api.request', {
        method: 'PUT',
        path: `${path}/${encodeURIComponent(trimmedKey)}`,
        body: { value: parsedValue },
        ...(directory ? { directory } : {}),
      })

      if (response.status < 200 || response.status >= 300) {
        throw new Error(`Failed to save instruction (HTTP ${response.status})`)
      }

      setNotice(`Saved entry "${trimmedKey}" successfully.`)
      handleCancelForm()
      reload()
    } catch (e) {
      setFormError(e instanceof Error ? e.message : 'Could not save instruction entry.')
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async (key: string) => {
    if (key === 'osb-goal' || loading || saving || error || editingKey !== null) return
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const response = await rpc<{ status: number }>('api.request', {
        method: 'DELETE',
        path: `${path}/${encodeURIComponent(key)}`,
        ...(directory ? { directory } : {}),
      })

      if (response.status !== 204 && response.status !== 200) {
        throw new Error(`Failed to delete instruction (HTTP ${response.status})`)
      }

      setNotice(`Removed entry "${key}".`)
      reload()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not delete instruction entry.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="osb-instructions">
      <div className="osb-instructions-head">
        <span className="osb-muted">Applied at the next step boundary.</span>
        <div style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
          {editingKey === null && (
            <Btn
              size="xs"
              variant="primary"
              icon={<LuPlus {...ICON_SMALL} />}
              disabled={loading || saving || !!error}
              onClick={handleStartAdd}
            >
              Add entry
            </Btn>
          )}
          <button
            type="button"
            className="osb-iconbtn"
            aria-label="Refresh instructions"
            title="Refresh instructions"
            disabled={loading || saving}
            onClick={reload}
          >
            <LuRefreshCw {...ICON_SMALL} />
          </button>
        </div>
      </div>

      {error ? <p className="osb-msg-error" role="alert">{error}</p> : null}
      {notice ? <p className="osb-notice osb-notice-success" role="status">{notice}</p> : null}

      {/* Add / Edit Form */}
      {editingKey !== null && (
        <form className="osb-instruction-form" onSubmit={handleSave}>
          <div className="osb-instructions-head">
            <strong>{editingKey === '' ? 'Add new instruction entry' : `Edit ${editingKey}`}</strong>
            <button type="button" className="osb-pop-close" disabled={saving} onClick={handleCancelForm} aria-label="Cancel">
              <LuX {...ICON_SMALL} />
            </button>
          </div>
          <div className="osb-instruction-field">
            <label className="osb-instruction-label" htmlFor={keyInputId}>
              Key (e.g. <code>custom.pref</code>)
            </label>
            <input
              id={keyInputId}
              className="osb-input"
              value={formKey}
              disabled={editingKey !== '' || saving}
              placeholder="key-name"
              maxLength={120}
              onChange={(e) => setFormKey(e.target.value)}
              autoFocus={editingKey === ''}
            />
          </div>
          <div className="osb-instruction-field">
            <label className="osb-instruction-label" htmlFor={valInputId}>
              Value (valid JSON; strings require quotes e.g. &quot;text&quot;)
            </label>
            <textarea
              id={valInputId}
              className="osb-instruction-textarea"
              value={formValueStr}
              disabled={saving}
              placeholder='{"enabled": true} or "some text"'
              onChange={(e) => setFormValueStr(e.target.value)}
            />
          </div>
          {formError ? <p className="osb-msg-error" style={{ margin: 0, fontSize: '11px' }}>{formError}</p> : null}
          <div className="osb-instruction-actions">
            <Btn size="xs" variant="ghost" type="button" disabled={saving} onClick={handleCancelForm}>
              Cancel
            </Btn>
            <Btn size="xs" variant="primary" type="submit" disabled={loading || !!error} loading={saving}>
              Save entry
            </Btn>
          </div>
        </form>
      )}

      {/* Entries List */}
      {loading && entries.length === 0 ? (
        <p className="osb-card-wait" role="status">
          <Spinner /> Loading instructions…
        </p>
      ) : entries.length > 0 ? (
        <ul className="osb-instructions-list" aria-label="Durable instruction entries">
          {entries.map((entry) => {
            const isGoal = entry.key === 'osb-goal'

            return (
              <li key={entry.key} className={'osb-instruction-card' + (isGoal ? ' is-reserved' : '')}>
                <div className="osb-instruction-top">
                  <span className="osb-instruction-key" title={entry.key}>
                    {entry.key}
                    {isGoal && (
                      <span className="osb-muted" style={{ marginLeft: '6px', fontSize: '10px' }}>
                        (reserved goal)
                      </span>
                    )}
                  </span>
                  {!isGoal && editingKey === null && (
                    <div style={{ display: 'flex', gap: '4px' }}>
                      <button
                        type="button"
                        className="osb-act-btn"
                        title={`Edit ${entry.key}`}
                        aria-label={`Edit ${entry.key}`}
                        disabled={loading || saving || !!error}
                        onClick={() => handleStartEdit(entry)}
                      >
                        <LuPencil {...ICON_SMALL} />
                      </button>
                      <ConfirmButton
                        label="Delete"
                        confirmLabel="Confirm"
                        disabled={loading || saving || !!error}
                        onConfirm={() => void handleDelete(entry.key)}
                      />
                    </div>
                  )}
                </div>
                <pre className="osb-instruction-val">{JSON.stringify(entry.value, null, 2)}</pre>
                {isGoal && (
                  <div className="osb-muted" style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '11px' }}>
                    <LuInfo {...ICON_SMALL} /> Managed via the Session Goal banner above.
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      ) : (
        <p className="osb-muted">No durable instruction entries stored for this session.</p>
      )}
    </div>
  )
}
