import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import {
  LuArrowRight,
  LuChevronDown,
  LuExternalLink,
  LuGlobe,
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
import { timeAgo } from './format'
import './network.css'

/** "Any computer", also the ones added later. Same marker the server uses. */
const ANY = '*'

type Grant = {
  from: string[]
  to: string[]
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

type AgentInfo = { name: string; label?: string; description?: string; kind: 'primary' | 'subagent' }

/** The rule being edited; `index` is its place in the saved list, -1 for a new one. */
type Draft = Grant & { index: number; mirror: boolean }

const errorText = (caught: unknown) => (caught instanceof Error ? caught.message : 'Request failed')

const blank = (from: string[] = [], to: string[] = []): Grant => ({
  from,
  to,
  agents: [],
  edit: false,
  shell: false,
  directory: '',
  enabled: true,
  note: '',
})

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []

/** The server collapses a list holding `*` to just `*`; do the same here. */
const tidy = (ids: string[]) => (ids.includes(ANY) ? [ANY] : Array.from(new Set(ids)))

function normalize(raw: unknown): Grant {
  const g = (raw ?? {}) as Record<string, unknown>
  return {
    from: tidy(strings(g.from)),
    to: tidy(strings(g.to)),
    agents: strings(g.agents).includes(ANY) ? [ANY] : strings(g.agents),
    edit: g.edit === true,
    shell: g.shell === true,
    directory: typeof g.directory === 'string' ? g.directory : '',
    enabled: g.enabled !== false,
    note: typeof g.note === 'string' ? g.note : '',
  }
}

/** "edit · shell", or "read-only". */
function powers(g: Grant) {
  const parts = [g.edit ? 'edit' : '', g.shell ? 'shell' : ''].filter(Boolean)
  return parts.length ? parts.join(' · ') : 'read-only'
}

const agentsSummary = (agents: string[]) =>
  agents.includes(ANY) ? 'any agent' : agents.length ? agents.join(', ') : 'default agent'

const excerpt = (text: string, max = 140) => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat
}

const sameSet = (a: string[], b: string[]) =>
  a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n')

/** How closely a rule names one side: 2 named, 1 `*`, 0 not at all. */
const side = (list: string[], id: string) => (list.includes(id) ? 2 : list.includes(ANY) ? 1 : 0)

/**
 * The rule that decides `from` → `to`, like the server: enabled rules only, a computer never
 * calls itself, the most specific wins (both named, then one named, then `*` → `*`), then the
 * earlier one.
 */
function decide(grants: Grant[], from: string, to: string): number {
  if (from === to) return -1
  let best = -1
  let bestScore = 0
  grants.forEach((g, i) => {
    if (!g.enabled) return
    const a = side(g.from, from)
    const b = side(g.to, to)
    if (!a || !b) return
    if (a + b > bestScore) {
      best = i
      bestScore = a + b
    }
  })
  return best
}

function list(names: string[]) {
  if (names.length <= 1) return names[0] ?? '…'
  return names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1]
}

export function NetworkSettings({ api, clients }: { api: SyncApi; clients: Client[] }) {
  const [grants, setGrants] = useState<Grant[] | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const editorRef = useRef<HTMLDivElement>(null)
  const [focusKey, setFocusKey] = useState(0)

  useEffect(() => {
    let live = true
    api<{ grants: unknown[] }>('/api/network/grants')
      .then((r) => live && setGrants((r.grants ?? []).map(normalize)))
      .catch((caught) => {
        if (!live) return
        setError(errorText(caught))
        setGrants([])
      })
    return () => {
      live = false
    }
  }, [api])

  // Bring the editor into view when a card or a matrix cell opens it.
  useEffect(() => {
    if (focusKey) editorRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [focusKey])

  const byId = useMemo(() => new Map(clients.map((c) => [c.id, c])), [clients])
  const name = useCallback(
    (id: string) => (id === ANY ? 'Any computer' : byId.get(id)?.name || (id ? id.slice(0, 8) : '?')),
    [byId],
  )
  const online = useCallback((id: string) => !!byId.get(id)?.online, [byId])
  // Computers named in a rule but no longer enrolled still show, so the rule can be fixed.
  const computers = useMemo(() => {
    const known = clients.map((c) => c.id)
    const extra = (grants ?? [])
      .flatMap((g) => [...g.from, ...g.to])
      .filter((id, i, all) => id !== ANY && !known.includes(id) && all.indexOf(id) === i)
    return [...known, ...extra]
  }, [clients, grants])

  const rules = grants ?? []

  const openRule = (index: number) => {
    setError('')
    setNotice('')
    setDraft({ ...rules[index], index, mirror: false })
    setFocusKey((k) => k + 1)
  }
  const openNew = (from: string[] = [], to: string[] = []) => {
    setError('')
    setNotice('')
    setDraft({ ...blank(from, to), index: -1, mirror: false })
    setFocusKey((k) => k + 1)
  }

  const put = async (next: Grant[], done: string) => {
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const saved = await api<{ grants: unknown[] }>('/api/network/grants', 'PUT', { grants: next })
      setGrants(saved?.grants ? saved.grants.map(normalize) : next)
      setNotice(done)
      return true
    } catch (caught) {
      setError(errorText(caught))
      return false
    } finally {
      setSaving(false)
    }
  }

  /** What stops this rule from being saved; the server has the final say. */
  const problem = (() => {
    if (!draft) return ''
    if (!draft.from.length || !draft.to.length) return 'Pick the computers on both sides.'
    const pool = (ids: string[]) => (ids.includes(ANY) ? computers : ids)
    const callers = pool(draft.from)
    const targets = pool(draft.to)
    if (!callers.some((a) => targets.some((b) => b !== a)))
      return 'A computer never calls itself, so this rule would match nothing.'
    const clash = rules.findIndex(
      (g, i) => i !== draft.index && sameSet(g.from, draft.from) && sameSet(g.to, draft.to),
    )
    if (clash >= 0) return 'Another rule already has these computers. Edit that one instead.'
    if (draft.directory.trim() && !/^(\/|[A-Za-z]:[\\/]|~)/.test(draft.directory.trim()))
      return 'The folder must be an absolute path.'
    return ''
  })()

  const mirrorExists =
    !!draft &&
    rules.some((g, i) => i !== draft.index && sameSet(g.from, draft.to) && sameSet(g.to, draft.from))
  const mirrorSame = !!draft && sameSet(draft.from, draft.to)

  const label = (g: { from: string[]; to: string[] }) =>
    `${list(g.from.map(name))} → ${list(g.to.map(name))}`

  const save = async () => {
    if (!draft || problem || !grants) return
    const { index, mirror, ...rest } = draft
    const rule: Grant = {
      ...rest,
      from: tidy(rest.from),
      to: tidy(rest.to),
      directory: rest.directory.trim(),
      note: rest.note.trim(),
    }
    let next = index >= 0 ? grants.map((g, i) => (i === index ? rule : g)) : [...grants, rule]
    const addMirror = mirror && !mirrorExists && !mirrorSame
    // Read-only on purpose: the way back gets no edit or shell until someone allows it.
    if (addMirror) next = [...next, { ...blank(rule.to, rule.from), agents: rule.agents }]
    const ok = await put(
      next,
      addMirror ? `Saved ${label(rule)} and a read-only rule back` : `Saved ${label(rule)}`,
    )
    if (ok) setDraft(null)
  }

  const remove = async () => {
    if (!draft || !grants || draft.index < 0) return
    const gone = grants[draft.index]
    const ok = await put(
      grants.filter((_, i) => i !== draft.index),
      `Removed ${label(gone)}`,
    )
    if (ok) setDraft(null)
  }

  const editor = draft ? (
    <div ref={editorRef}>
      <RuleEditor
        api={api}
        draft={draft}
        computers={computers}
        name={name}
        online={online}
        problem={problem}
        error={error}
        saving={saving}
        mirrorHidden={mirrorExists || mirrorSame}
        onChange={setDraft}
        onCancel={() => {
          setDraft(null)
          setError('')
        }}
        onSave={() => void save()}
        onDelete={() => void remove()}
      />
    </div>
  ) : null

  return (
    <div className="osb-net">
      <div className="osb-net-help">
        <strong>Let an agent on one computer run a session on another.</strong>
        <span>
          Write one rule for a group of computers instead of one link per pair. The manager relays
          every call. Nothing works without a rule, and each rule goes one way only.
        </span>
        <small>
          Agents call <code>osb_devices</code> and <code>osb_remote_task</code>. Needs OSB plugin
          0.2.126+ on the calling computer; any version on the target.
        </small>
      </div>

      {error && !draft ? <Notice tone="error">{error}</Notice> : null}
      {notice ? <Notice tone="success">{notice}</Notice> : null}

      <Block
        title="Rules"
        hint="Who may start sessions where. For a pair, the most specific rule wins: both computers named beats one named beats any → any."
      >
        <div className="osb-net-toolbar">
          <Btn
            variant="outline"
            icon={<LuPlus {...ICON_SMALL} />}
            onClick={() => openNew()}
            disabled={!!draft && draft.index < 0}
          >
            New rule
          </Btn>
        </div>
        {grants === null ? (
          <span role="status">
            <Spinner /> Loading…
          </span>
        ) : (
          <>
            {draft && draft.index < 0 ? editor : null}
            {rules.length === 0 && !draft ? (
              <Empty>No rules yet. Agents can’t reach other computers until you add one.</Empty>
            ) : (
              <ul className="osb-net-rules">
                {rules.map((g, index) => (
                  <li key={index}>
                    {draft && draft.index === index ? (
                      editor
                    ) : (
                      <RuleCard
                        rule={g}
                        name={name}
                        online={online}
                        onOpen={() => openRule(index)}
                      />
                    )}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </Block>

      {grants !== null && computers.length >= 2 ? (
        <div className="osb-net-effective">
        <Block
          title="Who can reach whom"
          hint="What the rules above add up to. Rows call, columns answer. Click a cell to open the rule behind it."
        >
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
                        <StatusDot on={online(to)} />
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
                        <StatusDot on={online(from)} />
                        <span className="osb-net-name">{name(from)}</span>
                      </span>
                    </th>
                    {computers.map((to) => {
                      if (from === to) return <td key={to} className="osb-net-self" aria-hidden />
                      const index = decide(rules, from, to)
                      const g = index >= 0 ? rules[index] : null
                      return (
                        <td key={to}>
                          <button
                            type="button"
                            className={
                              'osb-net-cell' +
                              (g ? ' has-link' : '') +
                              (draft && g && draft.index === index ? ' is-active' : '')
                            }
                            title={
                              g
                                ? `${name(from)} → ${name(to)}: ${powers(g)}, ${agentsSummary(g.agents)}. Decided by: ${label(g)}`
                                : `${name(from)} can’t reach ${name(to)}. Add a rule.`
                            }
                            onClick={() => (g ? openRule(index) : openNew([from], [to]))}
                          >
                            {g ? (
                              <span className="osb-net-chip">✓ {powers(g)}</span>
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
        </Block>
        </div>
      ) : null}

      <Tasks api={api} name={name} />
    </div>
  )
}

/* ---------- rule card ---------- */

/** The computers on one side of a rule: dots and names, or the "Any computer" pill. */
function Peers({
  ids,
  name,
  online,
}: {
  ids: string[]
  name: (id: string) => string
  online: (id: string) => boolean
}) {
  if (ids.includes(ANY))
    return (
      <span className="osb-net-any" title="Every computer, including ones added later">
        <LuGlobe size={12} /> Any computer <small>(incl. new)</small>
      </span>
    )
  if (!ids.length) return <span className="osb-net-muted">no computer</span>
  return (
    <span className="osb-net-peers">
      {ids.map((id) => (
        <span key={id} className="osb-net-peer">
          <StatusDot on={online(id)} />
          <span className="osb-net-name">{name(id)}</span>
        </span>
      ))}
    </span>
  )
}

function RuleCard({
  rule,
  name,
  online,
  onOpen,
}: {
  rule: Grant
  name: (id: string) => string
  online: (id: string) => boolean
  onOpen: () => void
}) {
  return (
    <button type="button" className={'osb-net-rule' + (rule.enabled ? '' : ' is-off')} onClick={onOpen}>
      <span className="osb-net-rule-route">
        <Peers ids={rule.from} name={name} online={online} />
        <LuArrowRight size={13} className="osb-net-arrow" />
        <Peers ids={rule.to} name={name} online={online} />
      </span>
      <span className="osb-net-rule-meta">
        {rule.enabled ? null : <Tag>off</Tag>}
        {rule.edit ? <Tag tone="warn">edit</Tag> : null}
        {rule.shell ? <Tag tone="warn">shell</Tag> : null}
        {!rule.edit && !rule.shell ? <Tag tone="ok">read-only</Tag> : null}
        <span className="osb-net-rule-agents">
          Agents: <b>{agentsSummary(rule.agents)}</b>
        </span>
        {rule.directory ? <code className="osb-net-rule-dir">{rule.directory}</code> : null}
      </span>
    </button>
  )
}

/* ---------- rule editor ---------- */

function RuleEditor({
  api,
  draft,
  computers,
  name,
  online,
  problem,
  error,
  saving,
  mirrorHidden,
  onChange,
  onCancel,
  onSave,
  onDelete,
}: {
  api: SyncApi
  draft: Draft
  computers: string[]
  name: (id: string) => string
  online: (id: string) => boolean
  problem: string
  error: string
  saving: boolean
  mirrorHidden: boolean
  onChange: (d: Draft) => void
  onCancel: () => void
  onSave: () => void
  onDelete: () => void
}) {
  const set = (patch: Partial<Draft>) => onChange({ ...draft, ...patch })
  const fromAny = draft.from.includes(ANY)
  const toAny = draft.to.includes(ANY)
  const overlap = fromAny || toAny ? [] : draft.from.filter((id) => draft.to.includes(id))
  const where = (ids: string[]) =>
    ids.includes(ANY)
      ? 'any computer, including computers added later'
      : ids.length
        ? list(ids.map(name))
        : '…'
  const targets = toAny ? [] : draft.to

  return (
    <div className="osb-net-editor" aria-label="Rule editor">
      <div className="osb-net-editor-head">
        <strong>{draft.index >= 0 ? 'Edit rule' : 'New rule'}</strong>
        <Btn
          size="xs"
          variant="ghost"
          icon={<LuX {...ICON_SMALL} />}
          aria-label="Close"
          onClick={onCancel}
        />
      </div>

      <div className="osb-net-route-pick">
        <PeerPicker
          title="From (calls)"
          value={draft.from}
          computers={computers}
          name={name}
          online={online}
          onChange={(from) => set({ from })}
        />
        <span className="osb-net-oneway" aria-hidden>
          <LuArrowRight size={16} />
        </span>
        <PeerPicker
          title="To (runs the session)"
          value={draft.to}
          computers={computers}
          name={name}
          online={online}
          onChange={(to) => set({ to })}
        />
      </div>

      {draft.from.length && draft.to.length ? (
      <p className="osb-net-oneway-note">
        <strong>One way only:</strong> agents on <b>{where(draft.from)}</b> can start sessions on{' '}
        <b>{where(draft.to)}</b>. The other side can’t call back unless a rule allows it.
      </p>
      ) : null}
      {overlap.length ? (
        <p className="osb-net-warn">
          <LuTriangleAlert size={12} /> {list(overlap.map(name))} {overlap.length > 1 ? 'are' : 'is'}{' '}
          on both sides. A computer never calls itself; that pair is skipped.
        </p>
      ) : null}

      <Check
        className="osb-net-check"
        checked={draft.enabled}
        onChange={(c) => set({ enabled: c })}
      >
        Enabled
      </Check>

      <div className="osb-net-field">
        <span>Allowed agents</span>
        <AgentPicker
          api={api}
          targets={targets}
          toAny={toAny}
          name={name}
          online={online}
          value={draft.agents}
          onChange={(agents) => set({ agents })}
        />
      </div>

      <fieldset className="osb-net-set">
        <legend>What the remote session may do</legend>
        <Check className="osb-net-check" checked={draft.edit} onChange={(c) => set({ edit: c })}>
          <span className="osb-net-power">
            Can edit files
            <small>
              <LuTriangleAlert size={11} /> It can change any file in the folder on the target
              computer.
            </small>
          </span>
        </Check>
        <Check className="osb-net-check" checked={draft.shell} onChange={(c) => set({ shell: c })}>
          <span className="osb-net-power">
            Can run commands
            <small>
              <LuTriangleAlert size={11} /> Shell access on the target: deploys, restarts, anything
              the user can do.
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
          aria-invalid={problem.startsWith('The folder')}
          onChange={(e) => set({ directory: e.target.value })}
        />
        <small>Absolute path on the target computer. Empty = its default folder.</small>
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

      {!mirrorHidden ? (
        <Check
          className="osb-net-check osb-net-reverse"
          checked={draft.mirror}
          onChange={(c) => set({ mirror: c })}
        >
          <span className="osb-net-power">
            <span>Also allow the other way</span>
            <small>
              Adds a second rule, {where(draft.to)} → {where(draft.from)}, read-only, same agents.
            </small>
          </span>
        </Check>
      ) : null}

      {error ? <Notice tone="error">{error}</Notice> : null}

      <div className="osb-net-actions">
        {draft.index >= 0 ? (
          <span className="osb-net-actions-left">
            <ConfirmButton label="Delete rule" confirmLabel="Delete" onConfirm={onDelete} />
          </span>
        ) : null}
        <span className={'osb-net-problem' + (problem ? ' is-bad' : '')}>{problem}</span>
        <Btn variant="ghost" disabled={saving} onClick={onCancel}>
          Cancel
        </Btn>
        <Btn variant="primary" loading={saving} disabled={!!problem} onClick={onSave}>
          {draft.index >= 0 ? 'Save' : 'Add rule'}
        </Btn>
      </div>
    </div>
  )
}

/** Multi-select of computers. "Any computer" replaces the named ones, and the other way round. */
function PeerPicker({
  title,
  value,
  computers,
  name,
  online,
  onChange,
}: {
  title: string
  value: string[]
  computers: string[]
  name: (id: string) => string
  online: (id: string) => boolean
  onChange: (v: string[]) => void
}) {
  const [open, setOpen] = useState(value.length === 0)
  const any = value.includes(ANY)
  const toggle = (id: string, on: boolean) => {
    if (id === ANY) return onChange(on ? [ANY] : [])
    const named = value.filter((v) => v !== ANY && v !== id)
    onChange(on ? [...named, id] : named)
  }
  return (
    <div className="osb-net-field osb-net-peerpick">
      <span>{title}</span>
      <div className="osb-net-chipbox">
        {any ? (
          <span className="osb-net-agent">
            <LuGlobe size={11} /> <span>Any computer</span>
            <button type="button" aria-label="Remove Any computer" onClick={() => onChange([])}>
              <LuX size={11} />
            </button>
          </span>
        ) : (
          value.map((id) => (
            <span key={id} className="osb-net-agent">
              <StatusDot on={online(id)} />
              <span className="osb-net-name">{name(id)}</span>
              <button
                type="button"
                aria-label={`Remove ${name(id)}`}
                onClick={() => toggle(id, false)}
              >
                <LuX size={11} />
              </button>
            </span>
          ))
        )}
        <button
          type="button"
          className="osb-net-peer-add"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {value.length ? 'Change' : 'Choose computers'}
          <LuChevronDown size={12} className={'osb-net-chev' + (open ? ' is-open' : '')} />
        </button>
      </div>
      {open ? (
        <div className="osb-net-peerlist" role="group" aria-label={title}>
          <Check className="osb-net-check" checked={any} onChange={(c) => toggle(ANY, c)}>
            <span className="osb-net-power">
              <span>Any computer — also new ones</span>
              <small className="osb-net-muted">
                Includes computers you add later. No edits needed when one joins.
              </small>
            </span>
          </Check>
          {computers.map((id) => (
            <Check
              key={id}
              className="osb-net-check"
              checked={value.includes(id)}
              onChange={(c) => toggle(id, c)}
            >
              <span className="osb-net-peerrow">
                <StatusDot on={online(id)} />
                <span className="osb-net-name">{name(id)}</span>
                <small className="osb-net-muted">{online(id) ? 'online' : 'offline'}</small>
              </span>
            </Check>
          ))}
        </div>
      ) : null}
    </div>
  )
}

/* ---------- agent picker ---------- */

type Loaded = { state: 'loading' } | { state: 'ok'; agents: AgentInfo[] } | { state: 'err'; why: string }

/**
 * Pick the agents a caller may use. With named target computers it loads each online one's
 * agents (the union when several), and still allows typing a custom name.
 */
function AgentPicker({
  api,
  targets,
  toAny,
  name,
  online,
  value,
  onChange,
}: {
  api: SyncApi
  targets: string[]
  toAny: boolean
  name: (id: string) => string
  online: (id: string) => boolean
  value: string[]
  onChange: (v: string[]) => void
}) {
  const [loaded, setLoaded] = useState<Record<string, Loaded>>({})
  const asked = useRef(new Set<string>())
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const [text, setText] = useState('')
  const everything = value.includes(ANY)

  const key = targets.map((id) => id + (online(id) ? '+' : '-')).join(',')
  useEffect(() => {
    for (const id of targets) {
      const tag = id + (online(id) ? '+' : '-')
      if (asked.current.has(tag)) continue
      asked.current.add(tag)
      if (!online(id)) {
        setLoaded((l) => ({ ...l, [id]: { state: 'err', why: 'offline' } }))
        continue
      }
      setLoaded((l) => ({ ...l, [id]: { state: 'loading' } }))
      api<{ agents: AgentInfo[] }>(`/api/network/agents/${encodeURIComponent(id)}`)
        .then((r) => mounted.current && setLoaded((l) => ({ ...l, [id]: { state: 'ok', agents: r.agents ?? [] } })))
        .catch((caught) => mounted.current && setLoaded((l) => ({ ...l, [id]: { state: 'err', why: errorText(caught) } })))
    }
    // `key` stands for targets and their online state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, api])

  const shown = targets.map((id) => ({ id, ...(loaded[id] ?? ({ state: 'loading' } as Loaded)) }))
  const okIds = shown.filter((s) => s.state === 'ok').map((s) => s.id)
  const failed = shown.filter((s) => s.state === 'err') as { id: string; state: 'err'; why: string }[]
  const waiting = shown.some((s) => s.state === 'loading')

  const union = useMemo(() => {
    const map = new Map<string, AgentInfo & { on: string[] }>()
    for (const id of okIds) {
      const entry = loaded[id]
      if (!entry || entry.state !== 'ok') continue
      for (const a of entry.agents) {
        const have = map.get(a.name)
        if (!have) map.set(a.name, { ...a, on: [id] })
        else {
          have.on.push(id)
          if (a.kind === 'primary') have.kind = 'primary'
          if (!have.description && a.description) have.description = a.description
        }
      }
    }
    return [...map.values()]
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, okIds.join(',')])
  const primary = union.filter((a) => a.kind === 'primary')
  const subs = union.filter((a) => a.kind !== 'primary')
  const known = new Set(union.map((a) => a.name))
  const custom = value.filter((v) => v !== ANY && !known.has(v))

  const pick = (agent: string, on: boolean) =>
    onChange(on ? [...value.filter((v) => v !== ANY), agent] : value.filter((v) => v !== agent))

  const add = (raw: string) => {
    const names = raw
      .split(/[\s,]+/)
      .map((v) => v.trim())
      .filter(Boolean)
    if (names.length) onChange(Array.from(new Set([...value.filter((v) => v !== ANY), ...names])))
  }
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault()
      add(text)
      setText('')
    }
  }

  const row = (a: AgentInfo & { on: string[] }) => {
    const partial = okIds.length > 1 && a.on.length < okIds.length
    return (
      <Check
        key={a.name}
        className="osb-net-check osb-net-agentrow"
        checked={value.includes(a.name)}
        disabled={everything}
        onChange={(c) => pick(a.name, c)}
      >
        <span className="osb-net-power">
          <span>
            <span className="osb-mono">{a.name}</span>
            {a.label && a.label.toLowerCase() !== a.name.toLowerCase() ? <span className="osb-net-muted"> {a.label}</span> : null}
            {partial ? (
              <em className="osb-net-only">only on {list(a.on.map(name))}</em>
            ) : null}
          </span>
          {a.description ? <small className="osb-net-muted">{excerpt(a.description, 110)}</small> : null}
        </span>
      </Check>
    )
  }

  return (
    <div className="osb-net-agentpick">
      <Check
        className="osb-net-check"
        checked={everything}
        onChange={(c) => onChange(c ? [ANY] : [])}
      >
        <span className="osb-net-power">
          <span>Any agent</span>
          <small className="osb-net-muted">The caller may use every agent on the target.</small>
        </span>
      </Check>

      {!everything ? (
        <>
          {waiting ? (
            <span className="osb-net-muted" role="status">
              <Spinner /> Loading agents…
            </span>
          ) : null}
          {primary.length ? (
            <div className="osb-net-agentgroup">
              <h4>Main agents</h4>
              {primary.map(row)}
            </div>
          ) : null}
          {subs.length ? (
            <div className="osb-net-agentgroup">
              <h4>Subagents</h4>
              {subs.map(row)}
            </div>
          ) : null}
          {failed.map((f) => (
            <p key={f.id} className="osb-net-warn">
              <LuTriangleAlert size={12} /> Couldn’t load agents from {name(f.id)} ({f.why}). You can
              still type a name below.
            </p>
          ))}
          {toAny ? (
            <small className="osb-net-muted">
              Agent lists load when you name the target computers. Type a name, or use Any agent.
            </small>
          ) : null}

          <div className="osb-net-chipbox">
            {custom.map((a) => (
              <span key={a} className="osb-net-agent">
                <span className="osb-mono">{a}</span>
                <button type="button" aria-label={`Remove ${a}`} onClick={() => pick(a, false)}>
                  <LuX size={11} />
                </button>
              </span>
            ))}
            <input
              className="osb-net-chipbox-input osb-mono"
              autoComplete="off"
              spellCheck={false}
              aria-label="Add an agent by name"
              placeholder={custom.length ? 'Add another…' : 'Or type an agent name'}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={onKey}
              onBlur={() => {
                add(text)
                setText('')
              }}
            />
          </div>
        </>
      ) : null}

      <small className="osb-net-muted">
        {everything || value.length
          ? ''
          : 'Nothing selected: only the computer’s default agent. '}
        The calling agent can pick one of these. Main agents run the task as the main session;
        subagents are small focused workers.
      </small>
    </div>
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
