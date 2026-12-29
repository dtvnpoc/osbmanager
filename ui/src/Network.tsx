import { useCallback, useEffect, useMemo, useState, type KeyboardEvent } from 'react'
import {
  LuArrowRight,
  LuArrowRightLeft,
  LuChevronDown,
  LuExternalLink,
  LuPlus,
  LuRefreshCw,
  LuTriangleAlert,
  LuX,
} from 'react-icons/lu'
import type { Client, SyncApi } from './types'
import {
  Block,
  Btn,
  Check,
  ConfirmButton,
  Empty,
  ICON_SMALL,
  Notice,
  Spinner,
  StatusDot,
  Tag,
} from './ui'
import { Select } from './Select'
import { timeAgo } from './format'
import './network.css'

type Grant = {
  from_client: string
  to_client: string
  agents: string[]
  edit: boolean
  shell: boolean
  directory: string
  enabled: boolean
  note: string
}

type Task = {
  id: string
  from_client: string
  to_client: string
  session: string
  agent: string
  prompt: string
  status: 'running' | 'done' | 'failed'
  result: string
  created_at: number
  updated_at: number
}

/** The link being edited; `index` is its place in the saved list, -1 for a new one. */
type Draft = Grant & { index: number; reverse: boolean }

const errorText = (caught: unknown) => (caught instanceof Error ? caught.message : 'Request failed')

const blank = (from = '', to = ''): Grant => ({
  from_client: from,
  to_client: to,
  agents: [],
  edit: false,
  shell: false,
  directory: '',
  enabled: true,
  note: '',
})

/** "edit · shell", "read-only", plus "off". */
function powers(g: Grant) {
  const parts = [g.edit ? 'edit' : '', g.shell ? 'shell' : ''].filter(Boolean)
  return parts.length ? parts.join(' · ') : 'read-only'
}

const excerpt = (text: string, max = 140) => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat
}

export function NetworkSettings({ api, clients }: { api: SyncApi; clients: Client[] }) {
  const [grants, setGrants] = useState<Grant[] | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  useEffect(() => {
    let live = true
    api<{ grants: Grant[] }>('/api/network/grants')
      .then((r) => live && setGrants(r.grants ?? []))
      .catch((caught) => {
        if (!live) return
        setError(errorText(caught))
        setGrants([])
      })
    return () => {
      live = false
    }
  }, [api])

  const byId = useMemo(() => new Map(clients.map((c) => [c.id, c])), [clients])
  const name = (id: string) => byId.get(id)?.name || (id ? id.slice(0, 8) : '?')
  // Computers that appear in a link but are no longer enrolled still show, so the link can go.
  const computers = useMemo(() => {
    const known = clients.map((c) => c.id)
    const extra = (grants ?? [])
      .flatMap((g) => [g.from_client, g.to_client])
      .filter((id, i, all) => id && !known.includes(id) && all.indexOf(id) === i)
    return [...known, ...extra]
  }, [clients, grants])

  const find = (from: string, to: string) =>
    (grants ?? []).findIndex((g) => g.from_client === from && g.to_client === to)

  const open = (from: string, to: string) => {
    const index = find(from, to)
    setError('')
    setNotice('')
    setDraft(
      index >= 0
        ? { ...(grants ?? [])[index], index, reverse: false }
        : { ...blank(from, to), index: -1, reverse: false },
    )
  }

  const put = async (next: Grant[], done: string) => {
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const saved = await api<{ grants: Grant[] }>('/api/network/grants', 'PUT', { grants: next })
      setGrants(saved?.grants ?? next)
      setNotice(done)
      return true
    } catch (caught) {
      setError(errorText(caught))
      return false
    } finally {
      setSaving(false)
    }
  }

  const problem = (() => {
    if (!draft) return ''
    if (!draft.from_client || !draft.to_client) return 'Pick both computers.'
    if (draft.from_client === draft.to_client) return 'A computer can’t link to itself.'
    const clash = find(draft.from_client, draft.to_client)
    if (clash >= 0 && clash !== draft.index)
      return `There is already a link from ${name(draft.from_client)} to ${name(draft.to_client)}.`
    if (draft.directory.trim() && !/^(\/|[A-Za-z]:[\\/]|~)/.test(draft.directory.trim()))
      return 'The folder must be an absolute path.'
    return ''
  })()

  const save = async () => {
    if (!draft || problem || !grants) return
    const { index, reverse, ...rest } = draft
    const grant: Grant = {
      ...rest,
      directory: rest.directory.trim(),
      note: rest.note.trim(),
    }
    let next = index >= 0 ? grants.map((g, i) => (i === index ? grant : g)) : [...grants, grant]
    const addReverse =
      reverse &&
      !next.some((g) => g.from_client === grant.to_client && g.to_client === grant.from_client)
    if (addReverse)
      next = [
        ...next,
        // Read-only on purpose: the way back gets no edit or shell until someone allows it.
        { ...blank(grant.to_client, grant.from_client), agents: grant.agents },
      ]
    const ok = await put(
      next,
      addReverse
        ? `Saved ${name(grant.from_client)} → ${name(grant.to_client)} and a read-only link back`
        : `Saved ${name(grant.from_client)} → ${name(grant.to_client)}`,
    )
    if (ok) setDraft(null)
  }

  const remove = async () => {
    if (!draft || !grants || draft.index < 0) return
    const ok = await put(
      grants.filter((_, i) => i !== draft.index),
      `Removed ${name(draft.from_client)} → ${name(draft.to_client)}`,
    )
    if (ok) setDraft(null)
  }

  const reverseExists =
    !!draft &&
    (grants ?? []).some(
      (g) => g.from_client === draft.to_client && g.to_client === draft.from_client,
    )

  return (
    <div className="osb-net">
      <div className="osb-net-help">
        <strong>Let an agent on one computer run a session on another.</strong>
        <span>
          The manager relays every call. Nothing works without a link, and each link goes one way
          only.
        </span>
        <small>
          Agents call <code>osb_devices</code> and <code>osb_remote_task</code>. Needs OSB plugin
          0.2.126+ on the calling computer; any version on the target.
        </small>
      </div>

      {error && !draft ? <Notice tone="error">{error}</Notice> : null}
      {notice ? <Notice tone="success">{notice}</Notice> : null}

      <Block title="Links" hint="Rows call, columns answer. Click a cell to add or change a link.">
        {grants === null ? (
          <span role="status">
            <Spinner /> Loading…
          </span>
        ) : computers.length < 2 ? (
          <Empty>Connect at least two computers to link them.</Empty>
        ) : (
          <>
            <div className="osb-net-matrix-wrap">
              <table className="osb-net-matrix">
                <thead>
                  <tr>
                    <th className="osb-net-corner">
                      <span>From</span>
                      <LuArrowRight size={12} />
                      <span>To</span>
                    </th>
                    {computers.map((to) => (
                      <th key={to} scope="col" title={name(to)}>
                        <span className="osb-net-head">
                          <StatusDot on={!!byId.get(to)?.online} />
                          <span className="osb-net-name">{name(to)}</span>
                        </span>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {computers.map((from) => (
                    <tr key={from}>
                      <th scope="row" title={name(from)}>
                        <span className="osb-net-head">
                          <StatusDot on={!!byId.get(from)?.online} />
                          <span className="osb-net-name">{name(from)}</span>
                        </span>
                      </th>
                      {computers.map((to) => {
                        if (from === to) return <td key={to} className="osb-net-self" aria-hidden />
                        const index = find(from, to)
                        const g = index >= 0 ? (grants ?? [])[index] : null
                        const active =
                          !!draft && draft.from_client === from && draft.to_client === to
                        return (
                          <td key={to}>
                            <button
                              type="button"
                              className={
                                'osb-net-cell' +
                                (g ? ' has-link' : '') +
                                (g && !g.enabled ? ' is-off' : '') +
                                (active ? ' is-active' : '')
                              }
                              title={
                                g
                                  ? `${name(from)} → ${name(to)}: ${powers(g)}${g.enabled ? '' : ' (off)'}`
                                  : `Add a link from ${name(from)} to ${name(to)}`
                              }
                              onClick={() => open(from, to)}
                            >
                              {g ? (
                                <span className="osb-net-chip">
                                  {g.enabled ? '✓ ' : ''}
                                  {g.enabled ? powers(g) : 'off'}
                                </span>
                              ) : (
                                <LuPlus size={12} className="osb-net-add" />
                              )}
                            </button>
                          </td>
                        )
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Phones: the same links as a list, grouped by the calling computer. */}
            <div className="osb-net-list">
              {computers.map((from) => {
                const mine = (grants ?? [])
                  .map((g, index) => ({ g, index }))
                  .filter(({ g }) => g.from_client === from)
                return (
                  <section key={from} className="osb-net-group">
                    <div className="osb-net-group-head">
                      <StatusDot on={!!byId.get(from)?.online} />
                      <strong className="osb-net-name">{name(from)}</strong>
                      <span className="osb-net-muted">can call</span>
                    </div>
                    {mine.length ? (
                      <ul>
                        {mine.map(({ g, index }) => (
                          <li key={index}>
                            <button
                              type="button"
                              className={'osb-net-row' + (g.enabled ? '' : ' is-off')}
                              onClick={() => open(g.from_client, g.to_client)}
                            >
                              <span className="osb-net-route">
                                <span className="osb-net-name">{name(g.from_client)}</span>
                                <LuArrowRight size={12} />
                                <StatusDot on={!!byId.get(g.to_client)?.online} />
                                <span className="osb-net-name">{name(g.to_client)}</span>
                              </span>
                              <Tag
                                tone={g.enabled ? (g.edit || g.shell ? 'warn' : 'ok') : 'neutral'}
                              >
                                {g.enabled ? powers(g) : 'off'}
                              </Tag>
                            </button>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <small className="osb-net-muted">No links from here.</small>
                    )}
                  </section>
                )
              })}
              <div>
                <Btn
                  variant="outline"
                  icon={<LuPlus {...ICON_SMALL} />}
                  onClick={() => {
                    const from = computers[0] ?? ''
                    open(from, computers.find((c) => c !== from) ?? '')
                  }}
                >
                  Add link
                </Btn>
              </div>
            </div>
          </>
        )}

        {draft ? (
          <LinkEditor
            draft={draft}
            computers={computers}
            name={name}
            online={(id) => !!byId.get(id)?.online}
            suggestions={Array.from(
              new Set(['build', 'plan', ...(grants ?? []).flatMap((g) => g.agents)]),
            )}
            problem={problem}
            error={error}
            saving={saving}
            reverseExists={reverseExists}
            onChange={setDraft}
            onCancel={() => {
              setDraft(null)
              setError('')
            }}
            onSave={() => void save()}
            onDelete={() => void remove()}
          />
        ) : null}
      </Block>

      <Tasks api={api} name={name} />
    </div>
  )
}

/* ---------- link editor ---------- */

function LinkEditor({
  draft,
  computers,
  name,
  online,
  suggestions,
  problem,
  error,
  saving,
  reverseExists,
  onChange,
  onCancel,
  onSave,
  onDelete,
}: {
  draft: Draft
  computers: string[]
  name: (id: string) => string
  online: (id: string) => boolean
  suggestions: string[]
  problem: string
  error: string
  saving: boolean
  reverseExists: boolean
  onChange: (d: Draft) => void
  onCancel: () => void
  onSave: () => void
  onDelete: () => void
}) {
  const set = (patch: Partial<Draft>) => onChange({ ...draft, ...patch })
  const options = computers.map((id) => ({
    value: id,
    label: name(id),
    description: online(id) ? 'Online' : 'Offline',
  }))
  return (
    <div className="osb-net-editor" aria-label="Link editor">
      <div className="osb-net-editor-head">
        <strong>{draft.index >= 0 ? 'Edit link' : 'New link'}</strong>
        <Btn
          size="xs"
          variant="ghost"
          icon={<LuX {...ICON_SMALL} />}
          aria-label="Close"
          onClick={onCancel}
        />
      </div>

      <div className="osb-net-route-pick">
        <div className="osb-net-field">
          <span>From (calls)</span>
          <Select
            label="From"
            width="100%"
            className="osb-net-select"
            placeholder="Choose…"
            value={draft.from_client}
            options={options}
            onChange={(v) =>
              set({
                from_client: v,
                to_client:
                  v === draft.to_client ? (computers.find((c) => c !== v) ?? '') : draft.to_client,
              })
            }
          />
        </div>
        <span className="osb-net-oneway" aria-hidden>
          <LuArrowRight size={16} />
        </span>
        <div className="osb-net-field">
          <span>To (runs the session)</span>
          <Select
            label="To"
            width="100%"
            className="osb-net-select"
            placeholder="Choose…"
            value={draft.to_client}
            options={options.filter((o) => o.value !== draft.from_client)}
            onChange={(v) => set({ to_client: v })}
          />
        </div>
      </div>
      <p className="osb-net-oneway-note">
        <strong>One way only:</strong> agents on <b>{name(draft.from_client)}</b> can start sessions
        on <b>{name(draft.to_client)}</b>. {name(draft.to_client)} can’t call back
        {reverseExists
          ? ' through this link (a separate link back exists).'
          : ' unless you add a link back.'}
      </p>

      <Check
        className="osb-net-check"
        checked={draft.enabled}
        onChange={(c) => set({ enabled: c })}
      >
        Enabled
      </Check>

      <div className="osb-net-field">
        <span>Allowed agents</span>
        <AgentChips
          value={draft.agents}
          suggestions={suggestions}
          onChange={(agents) => set({ agents })}
        />
        <small>Empty = the device’s default agent. The calling agent picks one of these.</small>
      </div>

      <fieldset className="osb-net-set">
        <legend>What the remote session may do</legend>
        <Check className="osb-net-check" checked={draft.edit} onChange={(c) => set({ edit: c })}>
          <span className="osb-net-power">
            Can edit files
            <small>
              <LuTriangleAlert size={11} /> It can change any file in the folder on{' '}
              {name(draft.to_client)}.
            </small>
          </span>
        </Check>
        <Check className="osb-net-check" checked={draft.shell} onChange={(c) => set({ shell: c })}>
          <span className="osb-net-power">
            Can run commands
            <small>
              <LuTriangleAlert size={11} /> Shell access on {name(draft.to_client)}: deploys,
              restarts, anything the user can do.
            </small>
          </span>
        </Check>
        {!draft.edit && !draft.shell ? (
          <small className="osb-net-muted">Read-only: it can look and answer, not change.</small>
        ) : null}
      </fieldset>

      <label className="osb-net-field">
        <span>Folder</span>
        <input
          className="osb-input osb-mono"
          autoComplete="off"
          spellCheck={false}
          placeholder="/srv/app"
          value={draft.directory}
          aria-invalid={!!problem && problem.startsWith('The folder')}
          onChange={(e) => set({ directory: e.target.value })}
        />
        <small>Absolute path on {name(draft.to_client)}. Empty = its default folder.</small>
      </label>

      <label className="osb-net-field">
        <span>Note for the calling agent</span>
        <textarea
          className="osb-net-text"
          rows={2}
          placeholder="Production server for the shop; deploy with ./deploy.sh"
          value={draft.note}
          onChange={(e) => set({ note: e.target.value })}
        />
      </label>

      {!reverseExists ? (
        <Check
          className="osb-net-check osb-net-reverse"
          checked={draft.reverse}
          onChange={(c) => set({ reverse: c })}
        >
          <span className="osb-net-power">
            <span>
              <LuArrowRightLeft size={12} /> Also add the reverse link
            </span>
            <small>
              {name(draft.to_client)} → {name(draft.from_client)}, read-only, same agents.
            </small>
          </span>
        </Check>
      ) : null}

      {error ? <Notice tone="error">{error}</Notice> : null}

      <div className="osb-net-actions">
        {draft.index >= 0 ? (
          <span className="osb-net-actions-left">
            <ConfirmButton label="Delete link" confirmLabel="Delete" onConfirm={onDelete} />
          </span>
        ) : null}
        <span className={'osb-net-problem' + (problem ? ' is-bad' : '')}>{problem}</span>
        <Btn variant="ghost" disabled={saving} onClick={onCancel}>
          Cancel
        </Btn>
        <Btn variant="primary" loading={saving} disabled={!!problem} onClick={onSave}>
          {draft.index >= 0 ? 'Save' : 'Add link'}
        </Btn>
      </div>
    </div>
  )
}

/** Chips for agent names; Enter, comma or space adds. Suggestions show as quick-add chips. */
function AgentChips({
  value,
  suggestions,
  onChange,
}: {
  value: string[]
  suggestions: string[]
  onChange: (v: string[]) => void
}) {
  const [text, setText] = useState('')
  const add = (raw: string) => {
    const names = raw
      .split(/[\s,]+/)
      .map((v) => v.trim())
      .filter(Boolean)
    if (names.length) onChange(Array.from(new Set([...value, ...names])))
  }
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault()
      add(text)
      setText('')
    } else if (e.key === 'Backspace' && !text && value.length) onChange(value.slice(0, -1))
  }
  const rest = suggestions.filter((s) => !value.includes(s))
  return (
    <>
      <div className="osb-net-chipbox">
        {value.map((a) => (
          <span key={a} className="osb-net-agent">
            <span className="osb-mono">{a}</span>
            <button
              type="button"
              aria-label={`Remove ${a}`}
              onClick={() => onChange(value.filter((v) => v !== a))}
            >
              <LuX size={11} />
            </button>
          </span>
        ))}
        <input
          className="osb-net-chipbox-input osb-mono"
          autoComplete="off"
          spellCheck={false}
          aria-label="Add an agent"
          placeholder={value.length ? 'Add another…' : 'Default agent (type a name to limit)'}
          value={text}
          onChange={(e) => {
            const v = e.target.value
            if (/\s$/.test(v)) {
              add(v)
              setText('')
            } else setText(v)
          }}
          onKeyDown={onKey}
          onBlur={() => {
            add(text)
            setText('')
          }}
        />
      </div>
      {rest.length ? (
        <div className="osb-net-suggest">
          {rest.slice(0, 6).map((s) => (
            <button key={s} type="button" onClick={() => onChange([...value, s])}>
              <LuPlus size={10} /> {s}
            </button>
          ))}
        </div>
      ) : null}
    </>
  )
}

/* ---------- recent tasks ---------- */

function Tasks({ api, name }: { api: SyncApi; name: (id: string) => string }) {
  const [tasks, setTasks] = useState<Task[] | null>(null)
  const [error, setError] = useState('')
  const [open, setOpen] = useState('')
  const [loading, setLoading] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const r = await api<{ tasks: Task[] }>('/api/network/tasks')
      setTasks(r.tasks ?? [])
      setError('')
    } catch (caught) {
      setError(errorText(caught))
      setTasks((t) => t ?? [])
    } finally {
      setLoading(false)
    }
  }, [api])

  // Every 10 s while the page is visible (the tab unmounts when another one opens).
  useEffect(() => {
    void load()
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load()
    }, 10_000)
    const onShow = () => {
      if (document.visibilityState === 'visible') void load()
    }
    document.addEventListener('visibilitychange', onShow)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onShow)
    }
  }, [load])

  return (
    <Block
      title="Recent tasks"
      hint="Sessions agents started on other computers. Refreshes every 10 s."
    >
      <div className="osb-net-tasks-bar">
        <Btn
          size="xs"
          variant="ghost"
          icon={loading ? <Spinner /> : <LuRefreshCw {...ICON_SMALL} />}
          onClick={() => void load()}
        >
          Refresh
        </Btn>
      </div>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {tasks === null ? (
        <span role="status">
          <Spinner /> Loading…
        </span>
      ) : tasks.length === 0 ? (
        <Empty>No remote tasks yet.</Empty>
      ) : (
        <ul className="osb-net-tasks">
          {tasks.map((t) => {
            const expanded = open === t.id
            return (
              <li key={t.id} className={'osb-net-task is-' + t.status}>
                <div className="osb-net-task-head">
                  <span className="osb-net-route">
                    <span className="osb-net-name">{name(t.from_client)}</span>
                    <LuArrowRight size={12} />
                    <span className="osb-net-name">{name(t.to_client)}</span>
                  </span>
                  <Tag tone={t.status === 'done' ? 'ok' : t.status === 'failed' ? 'bad' : 'warn'}>
                    {t.status === 'running' ? 'Running' : t.status === 'done' ? 'Done' : 'Failed'}
                  </Tag>
                </div>
                <div className="osb-net-task-meta">
                  {t.agent ? <code>{t.agent}</code> : <span>default agent</span>}
                  <span>· {timeAgo(t.updated_at || t.created_at)} ago</span>
                </div>
                <p className="osb-net-task-prompt">{excerpt(t.prompt)}</p>
                {t.result ? (
                  <>
                    <button
                      type="button"
                      className="osb-net-task-toggle"
                      aria-expanded={expanded}
                      onClick={() => setOpen(expanded ? '' : t.id)}
                    >
                      <LuChevronDown
                        size={12}
                        className={'osb-net-chev' + (expanded ? ' is-open' : '')}
                      />
                      {expanded ? 'Hide result' : excerpt(t.result, 90)}
                    </button>
                    {expanded ? <pre className="osb-net-result">{t.result}</pre> : null}
                  </>
                ) : null}
                {t.session ? (
                  <div className="osb-net-task-actions">
                    <a
                      className="osb-btn osb-btn-outline osb-btn-xs osb-net-link"
                      href={`/c/${encodeURIComponent(t.to_client)}/s/${encodeURIComponent(t.session)}`}
                    >
                      <LuExternalLink {...ICON_SMALL} />
                      <span className="osb-btn-label">Open session</span>
                    </a>
                  </div>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
    </Block>
  )
}
