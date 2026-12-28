import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  LuArrowDown,
  LuArrowUp,
  LuBox,
  LuBraces,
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

/* ---------- API types ---------- */

type StepKind =
  'discord' | 'webhook' | 'shell' | 'prompt' | 'permission' | 'sandbox' | 'wait' | 'stop'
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
  ['{{steps.1.output}}', 'Output of step 1 (1-based)'],
  ['{{steps.1.exit}}', 'Exit code of step 1'],
  ['{{time}}', 'Current time'],
]

const triggerOf = (id: string) => TRIGGERS.find((t) => t.id === id)
const kindOf = (kind: string) => STEP_KINDS.find((k) => k.kind === kind)
const scopeOf = (event: string): Scope => triggerOf(event)?.scope ?? 'none'

function newStep(kind: StepKind): Step {
  return {
    kind,
    if: null,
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
  if (step.if && !step.if.left.trim() && !step.if.right.trim())
    return 'Fill in the condition or turn off “Only if”.'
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
  if (a.steps.length > 20) return 'Use at most 20 steps.'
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
  const [help, setHelp] = useState(false)
  const channels = useDiscordChannels(
    api,
    draft.steps.some((s) => s.kind === 'discord'),
  )
  const scope = scopeOf(draft.trigger.event)
  const t = draft.trigger
  const setTrigger = (patch: Partial<Trigger>) =>
    onChange({ ...draft, trigger: { ...t, ...patch } })
  const setStep = (i: number, patch: Partial<Step>) =>
    onChange({ ...draft, steps: draft.steps.map((s, j) => (j === i ? { ...s, ...patch } : s)) })
  const move = (i: number, by: number) => {
    const steps = [...draft.steps]
    const [s] = steps.splice(i, 1)
    steps.splice(i + by, 0, s)
    onChange({ ...draft, steps })
  }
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
    <div className="osb-au-editor">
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

      <section className="osb-au-section">
        <h3>
          <span className="osb-au-badge">Then</span>
          <span className="osb-au-muted">Steps run in order. A failed step stops the run.</span>
        </h3>

        <button
          type="button"
          className="osb-au-help-toggle"
          aria-expanded={help}
          onClick={() => setHelp(!help)}
        >
          <LuBraces {...ICON_SMALL} />
          <span>Template variables</span>
          <LuChevronDown
            {...ICON_SMALL}
            className={'osb-ico osb-au-chev' + (help ? ' is-open' : '')}
          />
        </button>
        {help ? (
          <div className="osb-au-help">
            <p>Use these in messages, bodies, URLs, commands and conditions.</p>
            <dl>
              {VARIABLES.map(([v, d]) => (
                <div key={v}>
                  <dt>
                    <code>{v}</code>
                  </dt>
                  <dd>{d}</dd>
                </div>
              ))}
            </dl>
          </div>
        ) : null}

        <ol className="osb-au-steps">
          {draft.steps.map((step, i) => (
            <StepCard
              key={i}
              index={i}
              count={draft.steps.length}
              step={step}
              scope={scope}
              clients={clients}
              sandboxes={sandboxes}
              channels={channels}
              onChange={(patch) => setStep(i, patch)}
              onMove={(by) => move(i, by)}
              onRemove={() => onChange({ ...draft, steps: draft.steps.filter((_, j) => j !== i) })}
            />
          ))}
        </ol>

        {draft.steps.length < 20 ? (
          adding ? (
            <div className="osb-au-kinds" role="menu" aria-label="Add a step">
              {STEP_KINDS.map((k) => {
                const off = k.session && scope !== 'session'
                return (
                  <button
                    key={k.kind}
                    type="button"
                    role="menuitem"
                    className="osb-au-kind"
                    disabled={off}
                    title={off ? 'Needs a session trigger' : undefined}
                    onClick={() => {
                      onChange({ ...draft, steps: [...draft.steps, newStep(k.kind)] })
                      setAdding(false)
                    }}
                  >
                    <span className="osb-au-kind-icon">{k.icon}</span>
                    <span className="osb-au-kind-text">
                      <strong>{k.label}</strong>
                      <small>{off ? 'Needs a session trigger' : k.hint}</small>
                    </span>
                  </button>
                )
              })}
              <Btn size="xs" variant="ghost" onClick={() => setAdding(false)}>
                Cancel
              </Btn>
            </div>
          ) : (
            <div>
              <Btn
                variant="outline"
                icon={<LuPlus {...ICON_SMALL} />}
                onClick={() => setAdding(true)}
              >
                Add step
              </Btn>
            </div>
          )
        ) : null}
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
  count,
  step,
  scope,
  clients,
  sandboxes,
  channels,
  onChange,
  onMove,
  onRemove,
}: {
  index: number
  count: number
  step: Step
  scope: Scope
  clients: Client[]
  sandboxes: Sandbox[]
  channels: Channels
  onChange: (patch: Partial<Step>) => void
  onMove: (by: number) => void
  onRemove: () => void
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
  const setIf = (patch: Partial<Condition>) =>
    onChange({ if: { ...(step.if ?? { left: '', op: 'eq', right: '' }), ...patch } })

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
                placeholder={step.target === 'session' ? '{{session.directory}}' : '~/projects/app'}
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
    <li className={'osb-au-step' + (problem ? ' is-bad' : '')}>
      <div className="osb-au-step-head">
        <span className="osb-au-step-num">{index + 1}</span>
        <span className="osb-au-step-kind">
          {kind?.icon}
          <strong>{kind?.label ?? step.kind}</strong>
        </span>
        <span className="osb-au-step-tools">
          <Btn
            size="xs"
            variant="ghost"
            icon={<LuArrowUp {...ICON_SMALL} />}
            aria-label="Move up"
            title="Move up"
            disabled={index === 0}
            onClick={() => onMove(-1)}
          />
          <Btn
            size="xs"
            variant="ghost"
            icon={<LuArrowDown {...ICON_SMALL} />}
            aria-label="Move down"
            title="Move down"
            disabled={index === count - 1}
            onClick={() => onMove(1)}
          />
          <Btn
            size="xs"
            variant="ghost"
            icon={<LuX {...ICON_SMALL} />}
            aria-label="Remove step"
            title="Remove step"
            onClick={onRemove}
          />
        </span>
      </div>

      <div className="osb-au-step-body">
        <Check
          className="osb-au-check"
          checked={!!step.if}
          onChange={(c) =>
            onChange({ if: c ? { left: '{{last.ok}}', op: 'eq', right: 'true' } : null })
          }
        >
          Only if…
        </Check>
        {step.if ? (
          <div className="osb-au-if">
            <input
              className="osb-input osb-mono"
              aria-label="Left value"
              placeholder="{{last.exit}}"
              value={step.if.left}
              onChange={(e) => setIf({ left: e.target.value })}
            />
            <Select
              label="Comparison"
              className="osb-au-select osb-au-op"
              value={step.if.op}
              options={OPS}
              onChange={(v) => setIf({ op: v as Op })}
            />
            <input
              className="osb-input osb-mono"
              aria-label="Right value"
              placeholder="0"
              value={step.if.right}
              onChange={(e) => setIf({ right: e.target.value })}
            />
          </div>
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
