import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  LuArrowDown,
  LuArrowUp,
  LuBox,
  LuBraces,
  LuGitBranch,
  LuGripVertical,
  LuChevronDown,
  LuClock,
  LuMessageSquare,
  LuOctagonX,
  LuPencil,
  LuPlay,
  LuPlus,
  LuRefreshCw,
  LuShieldCheck,
  LuTerminal,
  LuTimer,
  LuWebhook,
  LuX,
  LuZap,
} from 'react-icons/lu'
import { SiDiscord } from 'react-icons/si'
import type { Client, Sandbox, SyncApi } from './types'
import { Block, Btn, Check, ConfirmButton, Empty, ICON_SMALL, Notice, Spinner, Tag } from './ui'
import { Select, type SelectOption } from './Select'
import { timeAgo } from './format'
import './automations.css'
import './automations-flow.css'
import { inspectBlocks, isMarker, MAX_STEPS, moveRange, useFlowDrag, VARIABLE_TYPE } from './automations-flow'
import { useVariables, type VariableField } from './automations-variables'

/* ---------- API types ---------- */

type StepKind =
  'discord' | 'webhook' | 'shell' | 'prompt' | 'permission' | 'sandbox' | 'wait' | 'stop' | 'if' | 'else' | 'end'
type Op = 'eq' | 'ne' | 'contains' | 'not_contains'
type Condition = { left: string; op: Op; right: string }

type Step = {
  kind: StepKind
  if: Condition | null
  channel_id: string
  text: string
  url: string
  body: string
  target: 'session' | 'client' | 'sandbox'
  client_id: string
  sandbox_id: string
  directory: string
  command: string
  timeout_seconds: number
  delivery: 'queue' | 'steer'
  decision: 'once' | 'always' | 'reject'
  action: 'start' | 'stop'
  seconds: number
}

type Trigger = {
  event: string
  clients: string[]
  title: string
  directory: string
  subagents: boolean
  every_minutes: number
}

type Automation = {
  id: string
  name: string
  enabled: boolean
  trigger: Trigger
  steps: Step[]
  last_run: number | null
  last_status: string | null
}

type RunStep = {
  index: number
  kind: string
  skipped: boolean
  ok: boolean
  status: string
  output: string
  exit: number | null
}

type Run = {
  id: string
  automation_id: string
  name: string
  event: string
  started_at: number
  finished_at: number | null
  ok: boolean | null
  steps: RunStep[]
}

type Channel = { id: string; name: string; parent: string | null }

/* ---------- catalog ---------- */

type Scope = 'session' | 'client' | 'schedule' | 'none'

const TRIGGERS: { id: string; label: string; scope: Scope; group: string }[] = [
  {
    id: 'session.done',
    label: 'All work finished (session + subagents)',
    scope: 'session',
    group: 'Sessions',
  },
  { id: 'subagents.done', label: 'All subagents finished', scope: 'session', group: 'Sessions' },
  { id: 'permission.asked', label: 'Permission needed', scope: 'session', group: 'Sessions' },
  { id: 'form.created', label: 'Question asked', scope: 'session', group: 'Sessions' },
  { id: 'session.idle', label: 'Reply finished', scope: 'session', group: 'Sessions' },
  { id: 'session.failed', label: 'Run failed', scope: 'session', group: 'Sessions' },
  { id: 'session.interrupted', label: 'Run stopped', scope: 'session', group: 'Sessions' },
  { id: 'session.busy', label: 'Run started', scope: 'session', group: 'Sessions' },
  { id: 'client.online', label: 'Computer connected', scope: 'client', group: 'Computers' },
  { id: 'client.offline', label: 'Computer disconnected', scope: 'client', group: 'Computers' },
  { id: 'manager.started', label: 'Manager started (init)', scope: 'none', group: 'Manager' },
  {
    id: 'manager.stopping',
    label: 'Manager stopping (deinit, 10 s limit)',
    scope: 'none',
    group: 'Manager',
  },
  { id: 'schedule', label: 'On a schedule', scope: 'schedule', group: 'Other' },
  { id: 'manual', label: 'Only when run by hand', scope: 'none', group: 'Other' },
]

const STEP_KINDS: {
  kind: StepKind
  label: string
  hint: string
  icon: ReactNode
  session?: boolean
}[] = [
  {
    kind: 'discord',
    label: 'Discord message',
    hint: 'Post to a channel',
    icon: <SiDiscord size={13} />,
  },
  { kind: 'webhook', label: 'Webhook', hint: 'POST to a URL', icon: <LuWebhook {...ICON_SMALL} /> },
  {
    kind: 'shell',
    label: 'Run command',
    hint: 'Shell on a computer or sandbox',
    icon: <LuTerminal {...ICON_SMALL} />,
  },
  {
    kind: 'prompt',
    label: 'Send prompt',
    hint: 'Message the session',
    icon: <LuMessageSquare {...ICON_SMALL} />,
    session: true,
  },
  {
    kind: 'permission',
    label: 'Answer permission',
    hint: 'Allow or deny pending requests',
    icon: <LuShieldCheck {...ICON_SMALL} />,
    session: true,
  },
  {
    kind: 'sandbox',
    label: 'Sandbox',
    hint: 'Start or stop a sandbox',
    icon: <LuBox {...ICON_SMALL} />,
  },
  {
    kind: 'wait',
    label: 'Wait',
    hint: 'Pause before the next step',
    icon: <LuTimer {...ICON_SMALL} />,
  },
  { kind: 'stop', label: 'Stop', hint: 'End the run here', icon: <LuOctagonX {...ICON_SMALL} /> },
]

const OPS: SelectOption[] = [
  { value: 'eq', label: 'is' },
  { value: 'ne', label: 'is not' },
  { value: 'contains', label: 'contains' },
  { value: 'not_contains', label: 'does not contain' },
]

const VARIABLES: [string, string][] = [
  ['{{event}}', 'Event id, e.g. session.done'],
  ['{{session.id}}', 'Session id'],
  ['{{session.title}}', 'Session title'],
  ['{{session.directory}}', 'Session folder'],
  ['{{client.id}}', 'Computer id'],
  ['{{client.name}}', 'Computer name'],
  ['{{link}}', 'Link to the session in the manager'],
  ['{{last.ok}}', 'true / false for the previous step'],
  ['{{last.exit}}', 'Exit code of the previous command'],
  ['{{last.output}}', 'Output of the previous step'],
  ['{{last.status}}', 'Status of the previous step'],
  ['{{time}}', 'Current time'],
]

const triggerOf = (id: string) => TRIGGERS.find((t) => t.id === id)
const MARKERS = {
  if: { label: 'If', icon: <LuGitBranch {...ICON_SMALL} /> },
  else: { label: 'Else', icon: <LuGitBranch {...ICON_SMALL} /> },
  end: { label: 'End if', icon: <LuBraces {...ICON_SMALL} /> },
}
const kindOf = (kind: string) => MARKERS[kind as keyof typeof MARKERS] ?? STEP_KINDS.find((k) => k.kind === kind)
const defaultCondition = (): Condition => ({ left: '{{last.ok}}', op: 'eq', right: 'true' })
const scopeOf = (event: string): Scope => triggerOf(event)?.scope ?? 'none'

function newStep(kind: StepKind): Step {
  return {
    kind,
    if: kind === 'if' ? defaultCondition() : null,
    channel_id: '',
    text: kind === 'discord' ? '**{{session.title}}** finished on {{client.name}}\n{{link}}' : '',
    url: '',
    body: '',
    target: 'session',
    client_id: '',
    sandbox_id: '',
    directory: '',
    command: '',
    timeout_seconds: 60,
    delivery: 'queue',
    decision: 'once',
    action: 'start',
    seconds: 10,
  }
}

function newAutomation(): Automation {
  return {
    id: '',
    name: '',
    enabled: true,
    trigger: {
      event: 'session.done',
      clients: [],
      title: '',
      directory: '',
      subagents: false,
      every_minutes: 60,
    },
    steps: [newStep('discord')],
    last_run: null,
    last_status: null,
  }
}

const errorText = (caught: unknown) => (caught instanceof Error ? caught.message : 'Request failed')
const toggled = (list: string[], id: string, on: boolean) =>
  on ? Array.from(new Set([...list, id])) : list.filter((v) => v !== id)
const inRange = (n: number, min: number, max: number) => Number.isInteger(n) && n >= min && n <= max

function statusTone(status: string | null): 'ok' | 'bad' | 'neutral' {
  if (!status) return 'neutral'
  return /^ok\b/i.test(status)
    ? 'ok'
    : /fail|error|denied|timed out/i.test(status)
      ? 'bad'
      : 'neutral'
}

function stepProblem(step: Step, scope: Scope): string {
  const session = scope === 'session'
  if (step.kind === 'if' && !step.if) return 'Set a condition for this If block.'
  if (step.if && (!OPS.some(({ value }) => value === step.if?.op) ||
      [step.if.left, step.if.right].some((value) => new TextEncoder().encode(value).length > 2000)))
    return 'Choose a comparison and keep each value within 2,000 bytes.'
  switch (step.kind) {
    case 'discord':
      if (!step.channel_id.trim()) return 'Pick a channel.'
      if (!step.text.trim()) return 'Write the message.'
      return ''
    case 'webhook':
      return /^https:\/\/\S+$/i.test(step.url.trim()) ? '' : 'Enter an https:// URL.'
    case 'shell':
      if (!step.command.trim()) return 'Enter a command.'
      if (step.target === 'session' && !session)
        return 'This trigger has no session. Pick a computer or sandbox.'
      if (step.target === 'client' && !step.client_id) return 'Pick a computer.'
      if (step.target === 'sandbox' && !step.sandbox_id) return 'Pick a sandbox.'
      if (!inRange(step.timeout_seconds, 1, 600)) return 'Timeout must be 1 to 600 seconds.'
      return ''
    case 'prompt':
      if (!session) return 'Needs a session trigger.'
      return step.text.trim() ? '' : 'Write the prompt.'
    case 'permission':
      return session ? '' : 'Needs a session trigger.'
    case 'sandbox':
      return step.sandbox_id ? '' : 'Pick a sandbox.'
    case 'wait':
      return inRange(step.seconds, 1, 3600) ? '' : 'Wait 1 to 3600 seconds.'
    default:
      return ''
  }
}

function automationProblem(a: Automation): string {
  if (!a.name.trim()) return 'Give it a name.'
  if (!a.steps.length) return 'Add at least one step.'
  if (a.steps.length > MAX_STEPS) return `Use at most ${MAX_STEPS} steps, including branch markers.`
  const structure = inspectBlocks(a.steps).error
  if (structure) return structure
  if (a.steps.every(isMarker)) return 'Add at least one action step.'
  if (a.trigger.event === 'schedule' && !inRange(a.trigger.every_minutes, 1, 10080))
    return 'Schedule must be every 1 to 10080 minutes.'
  const bad = a.steps.findIndex((s) => stepProblem(s, scopeOf(a.trigger.event)))
  return bad >= 0 ? `Step ${bad + 1}: ${stepProblem(a.steps[bad], scopeOf(a.trigger.event))}` : ''
}

function everyLabel(minutes: number) {
  if (minutes % 1440 === 0) return `every ${minutes / 1440} d`
  if (minutes % 60 === 0) return `every ${minutes / 60} h`
  return `every ${minutes} min`
}

function triggerSummary(t: Trigger) {
  const base =
    t.event === 'schedule'
      ? `On a schedule, ${everyLabel(t.every_minutes)}`
      : (triggerOf(t.event)?.label ?? t.event)
  return base
}

/* ---------- main ---------- */

export function AutomationsSettings({
  api,
  clients,
  sandboxes,
}: {
  api: SyncApi
  clients: Client[]
  sandboxes: Sandbox[]
}) {
  const [list, setList] = useState<Automation[] | null>(null)
  const [draft, setDraft] = useState<Automation | null>(null)
  const [saving, setSaving] = useState(false)
  const [running, setRunning] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [runsKey, setRunsKey] = useState(0)

  const load = useCallback(async () => {
    try {
      setList(await api<Automation[]>('/api/automations'))
    } catch (caught) {
      setError(errorText(caught))
      setList([])
    }
  }, [api])

  useEffect(() => {
    void load()
  }, [load])

  const say = (fn: () => void) => {
    setError('')
    setNotice('')
    fn()
  }

  const save = async () => {
    if (!draft || saving || automationProblem(draft)) return
    setSaving(true)
    say(() => undefined)
    try {
      if (draft.id)
        await api<Automation>(`/api/automations/${encodeURIComponent(draft.id)}`, 'PUT', draft)
      else await api<Automation>('/api/automations', 'POST', draft)
      setNotice(draft.id ? 'Automation saved' : 'Automation added')
      setDraft(null)
      await load()
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setSaving(false)
    }
  }

  const setEnabled = async (a: Automation, enabled: boolean) => {
    say(() => undefined)
    setList((old) => old?.map((x) => (x.id === a.id ? { ...x, enabled } : x)) ?? old)
    try {
      await api(`/api/automations/${encodeURIComponent(a.id)}`, 'PUT', { ...a, enabled })
    } catch (caught) {
      setError(errorText(caught))
    }
    await load()
  }

  const remove = async (a: Automation) => {
    say(() => undefined)
    try {
      await api(`/api/automations/${encodeURIComponent(a.id)}`, 'DELETE')
      setNotice(`Deleted “${a.name}”`)
      await load()
    } catch (caught) {
      setError(errorText(caught))
    }
  }

  const run = async (a: Automation) => {
    setRunning(a.id)
    say(() => undefined)
    try {
      await api<{ run_id: string }>(`/api/automations/${encodeURIComponent(a.id)}/run`, 'POST')
      setNotice(`Started “${a.name}”. See Runs below.`)
      setRunsKey((k) => k + 1)
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setRunning('')
    }
  }

  return (
    <div className="osb-au">
      {error ? <Notice tone="error">{error}</Notice> : null}
      {notice ? <Notice tone="success">{notice}</Notice> : null}

      {draft ? (
        <Editor
          api={api}
          draft={draft}
          clients={clients}
          sandboxes={sandboxes}
          saving={saving}
          onChange={setDraft}
          onCancel={() => setDraft(null)}
          onSave={() => void save()}
        />
      ) : (
        <Block
          title="Automations"
          hint="When something happens, run steps in order. Steps can post to Discord, call webhooks, run commands, prompt the agent or answer permissions."
        >
          {list === null ? (
            <span role="status">
              <Spinner /> Loading…
            </span>
          ) : list.length === 0 ? (
            <Empty>No automations yet.</Empty>
          ) : (
            <ul className="osb-au-list">
              {list.map((a) => (
                <li key={a.id} className={'osb-au-card' + (a.enabled ? '' : ' is-off')}>
                  <div className="osb-au-card-main">
                    <div className="osb-au-card-title">
                      <span className="osb-au-bolt" aria-hidden>
                        <LuZap {...ICON_SMALL} />
                      </span>
                      <strong>{a.name}</strong>
                    </div>
                    <div className="osb-au-card-meta">
                      <span>{triggerSummary(a.trigger)}</span>
                      <span className="osb-au-flow">
                        {a.steps.map((s, i) => (
                          <span key={i} className="osb-au-flow-step" title={kindOf(s.kind)?.label}>
                            {kindOf(s.kind)?.icon}
                          </span>
                        ))}
                      </span>
                    </div>
                    <div className="osb-au-card-meta">
                      {a.last_status ? (
                        <Tag tone={statusTone(a.last_status)}>{a.last_status}</Tag>
                      ) : (
                        <Tag>Never run</Tag>
                      )}
                      {a.last_run ? <span>{timeAgo(a.last_run)} ago</span> : null}
                    </div>
                  </div>
                  <div className="osb-au-card-actions">
                    <Check
                      className="osb-au-check"
                      checked={a.enabled}
                      onChange={(c) => void setEnabled(a, c)}
                    >
                      On
                    </Check>
                    <Btn
                      size="xs"
                      variant="outline"
                      icon={<LuPlay {...ICON_SMALL} />}
                      loading={running === a.id}
                      disabled={!!running}
                      onClick={() => void run(a)}
                    >
                      Run now
                    </Btn>
                    <Btn
                      size="xs"
                      variant="outline"
                      icon={<LuPencil {...ICON_SMALL} />}
                      onClick={() => say(() => setDraft(structuredClone(a)))}
                    >
                      Edit
                    </Btn>
                    <ConfirmButton
                      label="Delete"
                      confirmLabel="Delete"
                      onConfirm={() => void remove(a)}
                    />
                  </div>
                </li>
              ))}
            </ul>
          )}
          <div>
            <Btn
              variant="outline"
              icon={<LuPlus {...ICON_SMALL} />}
              onClick={() => say(() => setDraft(newAutomation()))}
            >
              New automation
            </Btn>
          </div>
        </Block>
      )}

      <Runs api={api} automations={list ?? []} refreshKey={runsKey} />
    </div>
  )
}

/* ---------- editor ---------- */

function Field({
  label,
  children,
  hint,
}: {
  label: string
  children: ReactNode
  hint?: ReactNode
}) {
  return (
    <label className="osb-au-field">
      <span>{label}</span>
      {children}
      {hint ? <small>{hint}</small> : null}
    </label>
  )
}

/** A label above a control that is not a form input (Select), so clicks don't fall through. */
function Group({
  label,
  children,
  hint,
}: {
  label: string
  children: ReactNode
  hint?: ReactNode
}) {
  return (
    <div className="osb-au-field">
      <span>{label}</span>
      {children}
      {hint ? <small>{hint}</small> : null}
    </div>
  )
}

function NumberInput({
  value,
  onChange,
  min,
  max,
  label,
}: {
  value: number
  onChange: (n: number) => void
  min: number
  max: number
  label: string
}) {
  return (
    <input
      className="osb-input osb-au-num"
      type="number"
      inputMode="numeric"
      aria-label={label}
      min={min}
      max={max}
      value={Number.isFinite(value) ? value : ''}
      aria-invalid={!inRange(value, min, max)}
      onChange={(e) => onChange(e.target.value === '' ? NaN : Number(e.target.value))}
    />
  )
}

function Editor({
  api,
  draft,
  clients,
  sandboxes,
  saving,
  onChange,
  onCancel,
  onSave,
}: {
  api: SyncApi
  draft: Automation
  clients: Client[]
  sandboxes: Sandbox[]
  saving: boolean
  onChange: (a: Automation) => void
  onCancel: () => void
  onSave: () => void
}) {
  const [adding, setAdding] = useState(false)
  const channels = useDiscordChannels(
    api,
    draft.steps.some((s) => s.kind === 'discord'),
  )
  const scope = scopeOf(draft.trigger.event)
  const t = draft.trigger
  const setTrigger = (patch: Partial<Trigger>) =>
    onChange({ ...draft, trigger: { ...t, ...patch } })
  const problem = automationProblem(draft)

  const triggerOptions = useMemo<SelectOption[]>(
    () =>
      TRIGGERS.map((tr) => ({
        value: tr.id,
        label: tr.label,
        description: `${tr.group} · ${tr.id}`,
      })),
    [],
  )

  return (
    <div className="osb-au-editor" onDragOverCapture={(e) => {
      if (e.dataTransfer.types.includes(VARIABLE_TYPE) && !(e.target as HTMLElement).closest('[data-au-template]')) {
        e.preventDefault()
        e.dataTransfer.dropEffect = 'none'
      }
    }} onDropCapture={(e) => {
      if (e.dataTransfer.types.includes(VARIABLE_TYPE) && !(e.target as HTMLElement).closest('[data-au-template]')) e.preventDefault()
    }}>
      <div className="osb-au-editor-head">
        <strong>{draft.id ? 'Edit automation' : 'New automation'}</strong>
        <Btn
          size="xs"
          variant="ghost"
          icon={<LuX {...ICON_SMALL} />}
          aria-label="Close"
          onClick={onCancel}
        />
      </div>

      <div className="osb-au-grid">
        <Field label="Name">
          <input
            className="osb-input"
            autoComplete="off"
            placeholder="Ping Discord when work is done"
            value={draft.name}
            aria-invalid={!draft.name.trim()}
            onChange={(e) => onChange({ ...draft, name: e.target.value })}
          />
        </Field>
        <div className="osb-au-field osb-au-field-end">
          <Check
            className="osb-au-check"
            checked={draft.enabled}
            onChange={(c) => onChange({ ...draft, enabled: c })}
          >
            Enabled
          </Check>
        </div>
      </div>

      <section className="osb-au-section">
        <h3>
          <span className="osb-au-badge">When</span>
        </h3>
        <Group label="Trigger">
          <Select
            label="Trigger"
            width="100%"
            className="osb-au-select"
            value={t.event}
            options={triggerOptions}
            onChange={(v) => setTrigger({ event: v })}
          />
        </Group>
        {scope === 'schedule' ? (
          <Group
            label="Every (minutes)"
            hint={`Runs ${everyLabel(inRange(t.every_minutes, 1, 10080) ? t.every_minutes : 60)}. 1 to 10080.`}
          >
            <NumberInput
              label="Every minutes"
              value={t.every_minutes}
              min={1}
              max={10080}
              onChange={(n) => setTrigger({ every_minutes: n })}
            />
          </Group>
        ) : null}
        {(scope === 'session' || scope === 'client') && clients.length ? (
          <fieldset className="osb-au-set">
            <legend>Computers</legend>
            <div className="osb-au-checks">
              <Check
                className="osb-au-check"
                checked={!t.clients.length}
                onChange={() => setTrigger({ clients: [] })}
              >
                Any computer
              </Check>
              {clients.map((c) => (
                <Check
                  key={c.id}
                  className="osb-au-check"
                  checked={t.clients.includes(c.id)}
                  onChange={(on) => setTrigger({ clients: toggled(t.clients, c.id, on) })}
                >
                  {c.name || c.id.slice(0, 8)}
                </Check>
              ))}
            </div>
          </fieldset>
        ) : null}
        {scope === 'session' ? (
          <>
            <div className="osb-au-grid">
              <Field label="Title contains" hint="Optional, any case.">
                <input
                  className="osb-input"
                  autoComplete="off"
                  placeholder="deploy"
                  value={t.title}
                  onChange={(e) => setTrigger({ title: e.target.value })}
                />
              </Field>
              <Field label="Folder starts with" hint="Optional.">
                <input
                  className="osb-input osb-mono"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="/home/me/projects/app"
                  value={t.directory}
                  onChange={(e) => setTrigger({ directory: e.target.value })}
                />
              </Field>
            </div>
            <Check
              className="osb-au-check"
              checked={t.subagents}
              onChange={(c) => setTrigger({ subagents: c })}
            >
              Also for subagent sessions
            </Check>
          </>
        ) : null}
        {scope === 'none' && t.event === 'manager.stopping' ? (
          <small className="osb-au-muted">
            Steps get 10 seconds in total while the manager shuts down.
          </small>
        ) : null}
      </section>

      <section className="osb-au-section osb-au-then">
        <h3>
          <span className="osb-au-badge">Then</span>
          <span className="osb-au-muted">Steps run in order. A failed step stops the run.</span>
        </h3>

        <FlowEditor
          steps={draft.steps}
          scope={scope}
          clients={clients}
          sandboxes={sandboxes}
          channels={channels}
          adding={adding}
          setAdding={setAdding}
          onChange={(steps) => onChange({ ...draft, steps })}
        />
      </section>

      <div className="osb-au-savebar">
        <span className={'osb-au-savebar-text' + (problem ? ' is-bad' : '')}>
          {problem || 'Ready to save.'}
        </span>
        <Btn variant="ghost" disabled={saving} onClick={onCancel}>
          Cancel
        </Btn>
        <Btn variant="primary" loading={saving} disabled={!!problem} onClick={onSave}>
          {draft.id ? 'Save' : 'Add automation'}
        </Btn>
      </div>
    </div>
  )
}

function FlowEditor({ steps, scope, clients, sandboxes, channels, adding, setAdding, onChange }: {
  steps: Step[]
  scope: Scope
  clients: Client[]
  sandboxes: Sandbox[]
  channels: Channels
  adding: boolean
  setAdding: (open: boolean) => void
  onChange: (steps: Step[]) => void
}) {
  const inspection = useMemo(() => inspectBlocks(steps), [steps])
  const [help, setHelp] = useState(false)
  const [orderStatus, setOrderStatus] = useState('')
  const keys = useRef(new WeakMap<Step, number>())
  const nextKey = useRef(0)
  const latest = useRef({ steps, onChange })
  latest.current = { steps, onChange }
  const keyOf = (step: Step) => {
    const existing = keys.current.get(step)
    if (existing !== undefined) return existing
    const key = nextKey.current++
    keys.current.set(step, key)
    return key
  }
  const setStep = (i: number, patch: Partial<Step> | ((step: Step) => Partial<Step>)) => {
    const current = latest.current
    current.onChange(current.steps.map((step, j) => {
      if (i !== j) return step
      const next = { ...step, ...(typeof patch === 'function' ? patch(step) : patch) }
      keys.current.set(next, keyOf(step))
      return next
    }))
  }
  const isAvailable = (value: string, index: number) => {
    const numbered = /^\{\{steps\.(\d+)\.(output|exit|ok|status)\}\}$/.exec(value)
    if (numbered) {
      const previous = Number(numbered[1]) - 1
      return previous >= 0 && previous < index && !!steps[previous] && !isMarker(steps[previous])
    }
    if (!VARIABLES.some(([variable]) => variable === value)) return false
    if (value.startsWith('{{session.') || value === '{{link}}') return scope === 'session'
    if (value.startsWith('{{client.')) return scope === 'session' || scope === 'client'
    if (value.startsWith('{{last.')) return steps.slice(0, index).some((step) => !isMarker(step))
    return true
  }
  const variables = useVariables(isAvailable)
  const rangeEnd = (i: number) => inspection.blocks.get(i)?.end ?? i
  const reordered = (i: number, to: number) => {
    const next = moveRange(steps, i, rangeEnd(i), to)
    return next && !inspectBlocks(next).error ? next : null
  }
  const replace = (next: Step[]) => {
    variables.clear()
    onChange(next)
  }
  const move = (i: number, to: number) => {
    const next = reordered(i, to)
    if (!next) return
    setOrderStatus(`${kindOf(steps[i].kind)?.label ?? 'Step'} moved to position ${next.indexOf(steps[i]) + 1}.`)
    replace(next)
  }
  const drag = useFlowDrag(move, (i, to) => !!reordered(i, to))
  const adjacent = (i: number, direction: -1 | 1) => {
    for (let to = direction === -1 ? i - 1 : rangeEnd(i) + 2; to >= 0 && to <= steps.length; to += direction) {
      if (reordered(i, to)) return to
    }
    return null
  }
  const controls = (i: number, block: boolean) => {
    const name = block ? 'If block' : 'step'
    const up = adjacent(i, -1)
    const down = adjacent(i, 1)
    const removable = block ? inspection.blocks.has(i) : !isMarker(steps[i])
    return (
      <span className="osb-au-step-tools">
        <span {...drag.handle(i)} className="osb-au-grip" title={`Drag ${name}`} aria-hidden="true"><LuGripVertical {...ICON_SMALL} /></span>
        <Btn size="xs" variant="ghost" icon={<LuArrowUp {...ICON_SMALL} />} aria-label={`Move ${name} up`} title={`Move ${name} up`} disabled={up === null} onClick={() => up !== null && move(i, up)} />
        <Btn size="xs" variant="ghost" icon={<LuArrowDown {...ICON_SMALL} />} aria-label={`Move ${name} down`} title={`Move ${name} down`} disabled={down === null} onClick={() => down !== null && move(i, down)} />
        <Btn size="xs" variant="ghost" icon={<LuX {...ICON_SMALL} />} aria-label={`Remove ${name}`} title={`Remove ${name}`} onClick={() => {
          const match = removable && block ? inspection.blocks.get(i) : null
          // Unwrap a block without deleting the actions in either branch.
          replace(steps.filter((_, j) => j !== i && j !== match?.otherwise && j !== match?.end))
        }} />
      </span>
    )
  }
  const slot = (to: number, empty?: string) => (
    <li key={`slot-${to}`} role="presentation" aria-hidden="true" data-au-drop={to} className={'osb-au-slot' + (empty ? ' is-empty' : '') + (drag.landing?.to === to ? ' is-landing' : '')}>
      {empty || null}
    </li>
  )
  const renderRange = (start: number, end: number, depth: number, empty?: string): ReactNode => {
    const items: ReactNode[] = []
    for (let i = start; i < end;) {
      const index = i
      const step = steps[i]
      const block = inspection.blocks.get(i)
      const moving = drag.landing?.source === i
      items.push(slot(i))
      if (block) {
        const ifProblem = stepProblem(step, scope)
        items.push(
          <li key={keyOf(step)} className={'osb-au-branch' + (moving ? ' is-moving' : '')} data-depth={depth % 2}>
            <div className="osb-au-step-head osb-au-branch-head" data-au-sort-header={i} data-au-after={block.end + 1}>
              <span className="osb-au-step-num">{i + 1}</span>
              <span className="osb-au-step-kind"><LuGitBranch {...ICON_SMALL} /><strong>If</strong></span>
              {controls(i, true)}
            </div>
            <div className="osb-au-branch-condition">
              <ConditionRow condition={step.if ?? defaultCondition()} index={i} variableField={variables.field}
                onChange={(patch) => setStep(index, (current) => ({ if: { ...(current.if ?? defaultCondition()), ...patch } }))} />
              {ifProblem ? <small className="osb-field-error">{ifProblem}</small> : null}
            </div>
            <ol className="osb-au-branch-steps" aria-label="If branch">
              {renderRange(i + 1, block.otherwise ?? block.end, depth + 1, 'Drop steps here when the condition matches')}
            </ol>
            {block.otherwise !== undefined ? (
              <>
                <div className="osb-au-branch-divider"><span>Else</span><small>When it doesn’t match</small></div>
                <ol className="osb-au-branch-steps" aria-label="Else branch">
                  {renderRange(block.otherwise + 1, block.end, depth + 1, 'Drop steps here when it doesn’t match')}
                </ol>
              </>
            ) : null}
            <div className="osb-au-branch-end">End if</div>
          </li>,
        )
        i = block.end + 1
      } else {
        items.push(
          <StepCard key={keyOf(step)} index={i} step={step} scope={scope} clients={clients} sandboxes={sandboxes} channels={channels}
            tools={controls(i, false)} moving={moving} variableField={variables.field}
            onChange={(patch) => setStep(index, patch)} onConditionChange={(patch) => setStep(index, (current) => ({ if: { ...(current.if ?? defaultCondition()), ...patch } }))} />,
        )
        i += 1
      }
    }
    items.push(slot(end, start === end ? empty : undefined))
    return items
  }
  const focusStep = variables.active?.index
  const paletteIndex = focusStep ?? steps.length
  const chips = (items: [string, string][]) => (
    <div className="osb-au-chips">
      {items.map(([value, description]) => (
        <Btn key={value} size="xs" variant="outline" className="osb-au-chip" title={description} {...variables.chip(value)} onClick={() => variables.tap(value)}>
          <code>{value}</code>
        </Btn>
      ))}
    </div>
  )
  const add = (kind: StepKind) => {
    const created = kind === 'if' ? [newStep('if'), newStep('else'), newStep('end')] : [newStep(kind)]
    if (steps.length + created.length > MAX_STEPS) return
    replace([...steps, ...created])
    setAdding(false)
  }

  return (
    <div className="osb-au-workbench" ref={drag.flow} data-sorting={drag.landing ? 'true' : undefined} data-variable-drag={variables.dragging ? 'true' : undefined}
      onFocusCapture={(e) => {
        if (e.target.matches('input:not([data-au-template]):not([type="checkbox"]), textarea:not([data-au-template])')) variables.clear()
      }}>
      <aside className={'osb-au-palette' + (help ? ' is-open' : '')} aria-label="Template variables">
        <div className="osb-au-palette-title"><LuBraces {...ICON_SMALL} /> Template variables</div>
        <Btn className="osb-au-palette-toggle" size="xs" aria-expanded={help} aria-controls="osb-au-variable-list" icon={<LuBraces {...ICON_SMALL} />} onClick={() => setHelp(!help)}>
          Template variables <LuChevronDown {...ICON_SMALL} className={'osb-ico osb-au-chev' + (help ? ' is-open' : '')} />
        </Btn>
        <div className="osb-au-palette-body" id="osb-au-variable-list">
          <p>Drag into a field, or focus a field and tap a variable.</p>
          {variables.active ? <div className="osb-au-target">Step {variables.active.index + 1} · {variables.active.label}</div> : null}
          <div className="osb-au-var-group">
            <strong>Trigger data</strong>
            {chips(VARIABLES.filter(([value]) => !value.startsWith('{{last.') && isAvailable(value, paletteIndex)))}
          </div>
          {isAvailable('{{last.ok}}', paletteIndex) ? <div className="osb-au-var-group">
            <strong>Previous result</strong>
            {chips(VARIABLES.filter(([value]) => value.startsWith('{{last.')))}
          </div> : null}
          {steps.slice(0, paletteIndex).map((step, index) => !isMarker(step) ? (
            <div className="osb-au-var-group" key={keyOf(step)}>
              <strong>Step {index + 1} · {step.kind === 'shell' ? 'Shell' : kindOf(step.kind)?.label}</strong>
              {chips(['output', 'exit', 'ok', 'status'].map((field) => [`{{steps.${index + 1}.${field}}}`, `${field} from step ${index + 1}`]))}
            </div>
          ) : null)}
        </div>
      </aside>
      <div className="osb-au-workflow">
        {inspection.error ? <p role="alert" className="osb-field-error">{inspection.error}</p> : null}
        <ol className="osb-au-steps osb-au-flow-list" aria-label="Automation steps">{renderRange(0, steps.length, 0)}</ol>
        {steps.length < MAX_STEPS ? adding ? (
          <div className="osb-au-kinds" aria-label="Add a step">
            <Btn variant="ghost" className="osb-au-kind" disabled={steps.length > MAX_STEPS - 3} onClick={() => add('if')} icon={<LuGitBranch {...ICON_SMALL} />}>
              <span className="osb-au-kind-text"><strong>If / else block</strong><small>{steps.length > MAX_STEPS - 3 ? 'Needs 3 free steps' : 'Run different steps based on a condition'}</small></span>
            </Btn>
            {STEP_KINDS.map((kind) => {
              const off = kind.session && scope !== 'session'
              return <Btn key={kind.kind} variant="ghost" className="osb-au-kind" disabled={off} onClick={() => add(kind.kind)} icon={kind.icon}>
                <span className="osb-au-kind-text"><strong>{kind.label}</strong><small>{off ? 'Needs a session trigger' : kind.hint}</small></span>
              </Btn>
            })}
            <Btn size="xs" variant="ghost" onClick={() => setAdding(false)}>Cancel</Btn>
          </div>
        ) : <div><Btn variant="outline" icon={<LuPlus {...ICON_SMALL} />} onClick={() => setAdding(true)}>Add step</Btn></div>
        : <small className="osb-au-muted">{MAX_STEPS} step limit reached.</small>}
      </div>
      <div role="status" className="osb-au-sr">{variables.announcement || orderStatus}</div>
    </div>
  )
}

function ConditionRow({ condition, index, variableField, onChange }: {
  condition: Condition
  index: number
  variableField: VariableField
  onChange: (patch: Partial<Condition>) => void
}) {
  return (
    <div className="osb-au-if">
      <input className="osb-input osb-mono" aria-label="Left value" placeholder="{{last.exit}}" value={condition.left}
        onChange={(e) => onChange({ left: e.target.value })} {...variableField(index, 'Left value', (left) => onChange({ left }))} />
      <Select label="Comparison" className="osb-au-select osb-au-op" value={condition.op} options={OPS} onChange={(v) => onChange({ op: v as Op })} />
      <input className="osb-input osb-mono" aria-label="Right value" placeholder="0" value={condition.right}
        onChange={(e) => onChange({ right: e.target.value })} {...variableField(index, 'Right value', (right) => onChange({ right }))} />
    </div>
  )
}

type Channels = { state: 'off' | 'loading' | 'ok' | 'error'; items: Channel[]; error?: string }

/** Channels of the Discord server set on the Discord tab, for the channel picker. */
function useDiscordChannels(api: SyncApi, wanted: boolean): Channels {
  const [channels, setChannels] = useState<Channels>({ state: 'off', items: [] })
  useEffect(() => {
    if (!wanted) return
    let live = true
    setChannels({ state: 'loading', items: [] })
    ;(async () => {
      const config = await api<{ guild_id: string; has_token: boolean }>('/api/discord')
      if (!config.has_token || !config.guild_id)
        throw Error('Set up the bot and server on the Discord tab')
      return api<Channel[]>(`/api/discord/guilds/${encodeURIComponent(config.guild_id)}/channels`)
    })()
      .then((items) => live && setChannels({ state: 'ok', items }))
      .catch(
        (caught) => live && setChannels({ state: 'error', items: [], error: errorText(caught) }),
      )
    return () => {
      live = false
    }
  }, [api, wanted])
  return channels
}

function StepCard({
  index,
  step,
  scope,
  clients,
  sandboxes,
  channels,
  onChange,
  onConditionChange,
  tools,
  moving,
  variableField,
}: {
  index: number
  step: Step
  scope: Scope
  clients: Client[]
  sandboxes: Sandbox[]
  channels: Channels
  onChange: (patch: Partial<Step>) => void
  onConditionChange: (patch: Partial<Condition>) => void
  tools: ReactNode
  moving: boolean
  variableField: VariableField
}) {
  const kind = kindOf(step.kind)
  const problem = stepProblem(step, scope)
  const session = scope === 'session'
  const sandboxOptions = sandboxes.map((s) => ({
    value: s.id,
    label: s.name,
    description: s.status,
  }))
  const clientOptions = clients.map((c) => ({
    value: c.id,
    label: c.name || c.id.slice(0, 8),
    description: c.online ? 'Online' : 'Offline',
  }))

  let body: ReactNode = null
  switch (step.kind) {
    case 'discord': {
      const options = channels.items.map((c) => ({
        value: c.id,
        label: `# ${c.name}`,
        description: c.parent ?? undefined,
      }))
      if (step.channel_id && !options.some((o) => o.value === step.channel_id))
        options.unshift({
          value: step.channel_id,
          label: 'Unknown channel',
          description: step.channel_id,
        })
      body = (
        <>
          <Group
            label="Channel"
            hint={
              channels.state === 'error' ? (
                <span className="osb-field-error">
                  {channels.error}. Enter a channel ID instead.
                </span>
              ) : channels.state === 'loading' ? (
                <>
                  <Spinner /> Loading channels…
                </>
              ) : null
            }
          >
            {channels.state === 'ok' && channels.items.length ? (
              <Select
                label="Channel"
                width="100%"
                className="osb-au-select"
                placeholder="Choose a channel…"
                value={step.channel_id}
                options={options}
                onChange={(v) => onChange({ channel_id: v })}
              />
            ) : (
              <input
                className="osb-input osb-mono"
                inputMode="numeric"
                aria-label="Channel ID"
                placeholder="Channel ID"
                value={step.channel_id}
                onChange={(e) => onChange({ channel_id: e.target.value })}
              />
            )}
          </Group>
          <Field label="Message">
            <textarea
              className="osb-au-text"
              rows={3}
              value={step.text}
              onChange={(e) => onChange({ text: e.target.value })}
               {...variableField(index, 'Message', (text) => onChange({ text }))}
            />
          </Field>
        </>
      )
      break
    }
    case 'webhook':
      body = (
        <>
          <Field label="URL">
            <input
              className="osb-input osb-mono"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              placeholder="https://example.com/hook"
              value={step.url}
              aria-invalid={!!step.url && !/^https:\/\//i.test(step.url.trim())}
              onChange={(e) => onChange({ url: e.target.value })}
            />
          </Field>
          <Field label="Body" hint="Sent as JSON when it parses, else as plain text.">
            <textarea
              className="osb-au-code"
              rows={4}
              spellCheck={false}
              placeholder={'{"text": "{{session.title}} finished"}'}
              value={step.body}
              onChange={(e) => onChange({ body: e.target.value })}
               {...variableField(index, 'Body', (body) => onChange({ body }))}
            />
          </Field>
        </>
      )
      break
    case 'shell': {
      const targets: SelectOption[] = [
        {
          value: 'session',
          label: 'Session’s computer',
          description: session ? 'Where the session runs' : 'Needs a session trigger',
        },
        { value: 'client', label: 'A computer' },
        { value: 'sandbox', label: 'A sandbox', description: 'Runs in /workspace' },
      ]
      body = (
        <>
          <div className="osb-au-grid">
            <Group label="Run on">
              <Select
                label="Run on"
                width="100%"
                className="osb-au-select"
                value={step.target}
                options={targets}
                onChange={(v) => onChange({ target: v as Step['target'] })}
              />
            </Group>
            {step.target === 'client' ? (
              <Group label="Computer">
                <Select
                  label="Computer"
                  width="100%"
                  className="osb-au-select"
                  placeholder={clients.length ? 'Choose…' : 'No computers'}
                  value={step.client_id}
                  options={clientOptions}
                  onChange={(v) => onChange({ client_id: v })}
                />
              </Group>
            ) : step.target === 'sandbox' ? (
              <Group label="Sandbox">
                <Select
                  label="Sandbox"
                  width="100%"
                  className="osb-au-select"
                  placeholder={sandboxes.length ? 'Choose…' : 'No sandboxes'}
                  value={step.sandbox_id}
                  options={sandboxOptions}
                  onChange={(v) => onChange({ sandbox_id: v })}
                />
              </Group>
            ) : null}
          </div>
          {step.target !== 'sandbox' ? (
            <Field
              label="Folder"
              hint={
                step.target === 'session'
                  ? 'Empty uses the session’s folder.'
                  : 'Empty uses the home folder.'
              }
            >
              <input
                className="osb-input osb-mono"
                autoComplete="off"
                spellCheck={false}
                placeholder={step.target === 'session' ? '/home/me/projects/app' : '/home/me/projects'}
                value={step.directory}
                onChange={(e) => onChange({ directory: e.target.value })}
              />
            </Field>
          ) : null}
          <Field label="Command">
            <textarea
              className="osb-au-code"
              rows={3}
              spellCheck={false}
              placeholder="git status --short && npm test"
              value={step.command}
              onChange={(e) => onChange({ command: e.target.value })}
               {...variableField(index, 'Command', (command) => onChange({ command }))}
            />
          </Field>
          <Group label="Timeout (seconds)">
            <NumberInput
              label="Timeout seconds"
              value={step.timeout_seconds}
              min={1}
              max={600}
              onChange={(n) => onChange({ timeout_seconds: n })}
            />
          </Group>
        </>
      )
      break
    }
    case 'prompt':
      body = (
        <>
          <Field label="Prompt">
            <textarea
              className="osb-au-text"
              rows={3}
              placeholder="Run the tests and fix anything that fails."
              value={step.text}
              onChange={(e) => onChange({ text: e.target.value })}
               {...variableField(index, 'Prompt', (text) => onChange({ text }))}
            />
          </Field>
          <Group label="Delivery">
            <Select
              label="Delivery"
              width="100%"
              className="osb-au-select"
              value={step.delivery}
              options={[
                { value: 'queue', label: 'Queue', description: 'After the current reply' },
                { value: 'steer', label: 'Steer', description: 'Into the running reply' },
              ]}
              onChange={(v) => onChange({ delivery: v as Step['delivery'] })}
            />
          </Group>
        </>
      )
      break
    case 'permission':
      body = (
        <Group label="Answer" hint="Applies to every permission request the session is waiting on.">
          <Select
            label="Answer"
            width="100%"
            className="osb-au-select"
            value={step.decision}
            options={[
              { value: 'once', label: 'Allow once' },
              { value: 'always', label: 'Always allow' },
              { value: 'reject', label: 'Deny' },
            ]}
            onChange={(v) => onChange({ decision: v as Step['decision'] })}
          />
        </Group>
      )
      break
    case 'sandbox':
      body = (
        <div className="osb-au-grid">
          <Group label="Sandbox">
            <Select
              label="Sandbox"
              width="100%"
              className="osb-au-select"
              placeholder={sandboxes.length ? 'Choose…' : 'No sandboxes'}
              value={step.sandbox_id}
              options={sandboxOptions}
              onChange={(v) => onChange({ sandbox_id: v })}
            />
          </Group>
          <Group label="Action">
            <Select
              label="Action"
              width="100%"
              className="osb-au-select"
              value={step.action}
              options={[
                { value: 'start', label: 'Start' },
                { value: 'stop', label: 'Stop' },
              ]}
              onChange={(v) => onChange({ action: v as Step['action'] })}
            />
          </Group>
        </div>
      )
      break
    case 'wait':
      body = (
        <Group label="Seconds" hint="1 to 3600.">
          <NumberInput
            label="Seconds"
            value={step.seconds}
            min={1}
            max={3600}
            onChange={(n) => onChange({ seconds: n })}
          />
        </Group>
      )
      break
    case 'stop':
      body = (
        <small className="osb-au-muted">Ends the run. Pair it with “Only if…” to stop early.</small>
      )
      break
  }

  return (
    <li className={'osb-au-step' + (problem ? ' is-bad' : '') + (moving ? ' is-moving' : '')}>
      <div className="osb-au-step-head" data-au-sort-header={index} data-au-after={index + 1}>
        <span className="osb-au-step-num">{index + 1}</span>
        <span className="osb-au-step-kind">
          {kind?.icon}
          <strong>{kind?.label ?? step.kind}</strong>
        </span>
        {tools}
      </div>

      <div className="osb-au-step-body">
        <Check
          className="osb-au-check"
          checked={!!step.if}
          onChange={(c) =>
            onChange({ if: c ? defaultCondition() : null })
          }
        >
          Only if…
        </Check>
        {step.if ? (
          <ConditionRow condition={step.if} index={index} variableField={variableField} onChange={onConditionChange} />
        ) : null}
        {body}
        {problem ? <small className="osb-field-error">{problem}</small> : null}
      </div>
    </li>
  )
}

/* ---------- run history ---------- */

function duration(run: Run) {
  if (!run.finished_at) return ''
  const s = Math.max(0, Math.round((run.finished_at - run.started_at) / 1000))
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`
}

function Runs({
  api,
  automations,
  refreshKey,
}: {
  api: SyncApi
  automations: Automation[]
  refreshKey: number
}) {
  const [filter, setFilter] = useState('')
  const [runs, setRuns] = useState<Run[] | null>(null)
  const [error, setError] = useState('')
  const [open, setOpen] = useState('')
  const [tick, setTick] = useState(0)

  const load = useCallback(async () => {
    try {
      const q = filter ? `?automation=${encodeURIComponent(filter)}` : ''
      setRuns(await api<Run[]>(`/api/automations/runs${q}`))
      setError('')
    } catch (caught) {
      setError(errorText(caught))
      setRuns((old) => old ?? [])
    }
  }, [api, filter])

  useEffect(() => {
    void load()
  }, [load, refreshKey, tick])

  // Refresh while a run is still going.
  const pending = !!runs?.some((r) => r.finished_at === null)
  useEffect(() => {
    if (!pending) return
    const id = window.setTimeout(() => setTick((n) => n + 1), 2500)
    return () => window.clearTimeout(id)
  }, [pending, runs])

  const options: SelectOption[] = [
    { value: '__all', label: 'All automations' },
    ...automations.map((a) => ({ value: a.id, label: a.name })),
  ]

  return (
    <Block title="Runs" hint="The last 50 runs, newest first.">
      <div className="osb-au-runs-bar">
        <Select
          label="Filter runs"
          className="osb-au-select"
          value={filter || '__all'}
          options={options}
          onChange={(v) => setFilter(v === '__all' ? '' : v)}
        />
        <Btn
          size="xs"
          variant="ghost"
          icon={<LuRefreshCw {...ICON_SMALL} />}
          onClick={() => void load()}
        >
          Refresh
        </Btn>
      </div>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {runs === null ? (
        <span role="status">
          <Spinner /> Loading…
        </span>
      ) : runs.length === 0 ? (
        <Empty>No runs yet.</Empty>
      ) : (
        <ul className="osb-au-runs">
          {runs.map((run) => {
            const expanded = open === run.id
            return (
              <li key={run.id} className={'osb-au-run' + (expanded ? ' is-open' : '')}>
                <button
                  type="button"
                  className="osb-au-run-head"
                  aria-expanded={expanded}
                  onClick={() => setOpen(expanded ? '' : run.id)}
                >
                  <span
                    className={
                      'osb-au-run-dot ' + (run.ok === null ? 'is-run' : run.ok ? 'is-ok' : 'is-bad')
                    }
                    aria-hidden
                  />
                  <span className="osb-au-run-title">
                    <strong>{run.name}</strong>
                    <small>
                      {run.event} · {timeAgo(run.started_at)} ago
                      {run.finished_at ? ` · ${duration(run)}` : ''}
                    </small>
                  </span>
                  {run.ok === null ? (
                    <Tag tone="warn">Running</Tag>
                  ) : run.ok ? (
                    <Tag tone="ok">OK</Tag>
                  ) : (
                    <Tag tone="bad">Failed</Tag>
                  )}
                  <LuChevronDown
                    {...ICON_SMALL}
                    className={'osb-ico osb-au-chev' + (expanded ? ' is-open' : '')}
                  />
                </button>
                {expanded ? (
                  <ol className="osb-au-run-steps">
                    {run.steps.length === 0 ? (
                      <li className="osb-au-muted">No steps ran.</li>
                    ) : null}
                    {run.steps.map((s, i) => (
                      <li key={i} className={s.skipped ? 'is-skipped' : s.ok ? '' : 'is-bad'}>
                        <div className="osb-au-run-step-head">
                          <span className="osb-au-step-num">{i + 1}</span>
                          <span className="osb-au-step-kind">
                            {kindOf(s.kind)?.icon ?? <LuClock {...ICON_SMALL} />}
                            {kindOf(s.kind)?.label ?? s.kind}
                          </span>
                          <span className="osb-au-run-step-status">
                            {s.skipped ? 'Skipped' : s.status}
                            {s.exit !== null ? ` · exit ${s.exit}` : ''}
                          </span>
                        </div>
                        {s.output ? <pre className="osb-au-output">{s.output}</pre> : null}
                      </li>
                    ))}
                  </ol>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
    </Block>
  )
}
