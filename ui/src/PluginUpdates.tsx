import { useCallback, useEffect, useRef, useState } from 'react'
import { LuRefreshCw } from 'react-icons/lu'
import type { SyncApi } from './types'
import { Block, Btn, Check, Empty, ICON_SMALL, Notice, Spinner, Tag } from './ui'
import { Select, type SelectOption } from './Select'
import { timeAgo } from './format'
import './plugin-updates.css'

type Config = { enabled: boolean; every_hours: number; osb: boolean; others: boolean }

type ReportEntry = {
  client: string
  name: string
  version: string
  time: number
  status: string
  osb_error?: string
  result?: { updated: string[]; self: { from: string; to: string }[] }
}

type State = {
  config: Config
  last_run: number | null
  report: ReportEntry[]
  min_plugin: string
}

const INTERVALS: SelectOption[] = [
  { value: '1', label: 'Every hour' },
  { value: '3', label: 'Every 3 hours' },
  { value: '6', label: 'Every 6 hours' },
  { value: '12', label: 'Every 12 hours' },
  { value: '24', label: 'Daily' },
  { value: '48', label: 'Every 2 days' },
  { value: '168', label: 'Weekly' },
]

const errorText = (caught: unknown) => (caught instanceof Error ? caught.message : 'Request failed')

/** The shared api helper gives up after 35 s; an update run can take minutes. */
const isTimeout = (caught: unknown) =>
  (caught instanceof DOMException &&
    (caught.name === 'TimeoutError' || caught.name === 'AbortError')) ||
  (caught instanceof Error && /timed? ?out|timeout|aborted/i.test(caught.message))

function statusTone(status: string): 'ok' | 'bad' | 'warn' | 'neutral' {
  if (/fail|error|denied/i.test(status)) return 'bad'
  if (/^(ok|updated|up to date|current|done)/i.test(status)) return 'ok'
  if (/old|outdated|needs|skipped|unsupported/i.test(status)) return 'warn'
  return 'neutral'
}

const sameConfig = (a: Config, b: Config) =>
  a.enabled === b.enabled &&
  a.every_hours === b.every_hours &&
  a.osb === b.osb &&
  a.others === b.others

export function PluginUpdatesSettings({ api }: { api: SyncApi }) {
  const [state, setState] = useState<State | null>(null)
  const [draft, setDraft] = useState<Config | null>(null)
  const [saving, setSaving] = useState(false)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const live = useRef(true)

  const apply = useCallback((next: State) => {
    setState(next)
    setDraft(next.config)
  }, [])

  useEffect(() => {
    live.current = true
    api<State>('/api/plugin-updates')
      .then((s) => live.current && apply(s))
      .catch((caught) => live.current && setError(errorText(caught)))
    return () => {
      live.current = false
    }
  }, [api, apply])

  if (!state || !draft) {
    return (
      <Block title="Plugin updates">
        {error ? (
          <Notice tone="error">{error}</Notice>
        ) : (
          <span role="status">
            <Spinner /> Loading…
          </span>
        )}
      </Block>
    )
  }

  const dirty = !sameConfig(draft, state.config)
  const nothingPicked = !draft.osb && !draft.others

  const save = async () => {
    setSaving(true)
    setError('')
    setNotice('')
    try {
      apply(await api<State>('/api/plugin-updates', 'PUT', draft))
      setNotice('Plugin update settings saved')
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setSaving(false)
    }
  }

  /** After the request timed out in the browser, wait for the server's run to finish. */
  const waitForRun = async (before: number | null) => {
    const deadline = Date.now() + 4 * 60_000
    while (live.current && Date.now() < deadline) {
      await new Promise((r) => window.setTimeout(r, 5000))
      try {
        const next = await api<State>('/api/plugin-updates')
        if (next.last_run !== before) return next
      } catch {
        /* keep waiting */
      }
    }
    return null
  }

  const run = async () => {
    setRunning(true)
    setError('')
    setNotice('')
    const before = state.last_run
    try {
      const next = await api<State>('/api/plugin-updates/run', 'POST')
      setState({ ...next, config: state.config })
      setNotice('Update finished')
    } catch (caught) {
      if (isTimeout(caught)) {
        const next = await waitForRun(before)
        if (!live.current) return
        if (next) {
          setState({ ...next, config: state.config })
          setNotice('Update finished')
        } else setError('The update is taking long. Check back in a few minutes.')
      } else setError(errorText(caught))
    } finally {
      if (live.current) setRunning(false)
    }
  }

  return (
    <div className="osb-pu">
      {error ? <Notice tone="error">{error}</Notice> : null}
      {notice ? <Notice tone="success">{notice}</Notice> : null}

      <Block
        title="Plugin updates"
        hint={`Each online computer updates plugins OpenCode reports as outdated and moves the OSB plugin to the newest release tag. Reloads without restarting OpenCode. Computers need OSB plugin ${state.min_plugin}+.`}
      >
        <div className="osb-pu-card">
          <Check
            className="osb-pu-check osb-pu-master"
            checked={draft.enabled}
            onChange={(c) => setDraft({ ...draft, enabled: c })}
          >
            Update plugins automatically
          </Check>
          <div className={'osb-pu-field' + (draft.enabled ? '' : ' is-off')}>
            <span>How often</span>
            <Select
              label="How often"
              className="osb-pu-select"
              width="100%"
              disabled={!draft.enabled}
              value={String(draft.every_hours)}
              options={
                INTERVALS.some((o) => o.value === String(draft.every_hours))
                  ? INTERVALS
                  : [
                      {
                        value: String(draft.every_hours),
                        label: `Every ${draft.every_hours} hours`,
                      },
                      ...INTERVALS,
                    ]
              }
              onChange={(v) => setDraft({ ...draft, every_hours: Number(v) })}
            />
          </div>
          <fieldset className="osb-pu-set">
            <legend>What to update</legend>
            <Check
              className="osb-pu-check"
              checked={draft.osb}
              onChange={(c) => setDraft({ ...draft, osb: c })}
            >
              OSB plugin (newest release)
            </Check>
            <Check
              className="osb-pu-check"
              checked={draft.others}
              onChange={(c) => setDraft({ ...draft, others: c })}
            >
              Other plugins (branch and npm specs)
            </Check>
            {nothingPicked ? (
              <small className="osb-field-error">Pick at least one, or nothing will update.</small>
            ) : null}
          </fieldset>
          <div className="osb-pu-actions">
            {dirty ? (
              <Btn variant="ghost" disabled={saving} onClick={() => setDraft(state.config)}>
                Discard
              </Btn>
            ) : null}
            <Btn
              variant="primary"
              loading={saving}
              disabled={!dirty || nothingPicked}
              onClick={() => void save()}
            >
              Save
            </Btn>
          </div>
        </div>
      </Block>

      <Block title="Computers" hint="Results of the last update run.">
        <div className="osb-pu-runbar">
          <span className="osb-pu-last">
            {running ? (
              <>
                <Spinner /> Updating… this can take a few minutes.
              </>
            ) : state.last_run ? (
              <>
                Last run:{' '}
                {timeAgo(state.last_run) === 'now' ? 'just now' : `${timeAgo(state.last_run)} ago`}
              </>
            ) : (
              'Never run yet.'
            )}
          </span>
          <Btn
            variant="outline"
            icon={<LuRefreshCw {...ICON_SMALL} />}
            loading={running}
            disabled={running || dirty || nothingPicked}
            title={dirty ? 'Save your changes first' : undefined}
            onClick={() => void run()}
          >
            {running ? 'Updating…' : 'Update now'}
          </Btn>
        </div>
        {state.report.length === 0 ? (
          <Empty>No results yet. Run an update to see each computer here.</Empty>
        ) : (
          <ul className="osb-pu-list">
            {state.report.map((r) => {
              const updated = r.result?.updated ?? []
              const self = r.result?.self ?? []
              return (
                <li key={r.client} className="osb-pu-item">
                  <div className="osb-pu-item-head">
                    <span className="osb-pu-item-title">
                      <strong>{r.name || r.client.slice(0, 8)}</strong>
                      <small>
                        {r.version ? `OSB ${r.version}` : 'Unknown version'}
                        {r.time ? ` · ${timeAgo(r.time)}` : ''}
                      </small>
                    </span>
                    <Tag tone={statusTone(r.status)}>{r.status}</Tag>
                  </div>
                  {self.length || updated.length ? (
                    <div className="osb-pu-changes">
                      {self.map((s, i) => (
                        <span key={`s${i}`} className="osb-pu-change">
                          OSB <code>{s.from}</code> → <code>{s.to}</code>
                        </span>
                      ))}
                      {updated.map((u) => (
                        <span key={u} className="osb-pu-change">
                          <code>{u}</code>
                        </span>
                      ))}
                    </div>
                  ) : null}
                  {r.osb_error ? <small className="osb-pu-warn">{r.osb_error}</small> : null}
                </li>
              )
            })}
          </ul>
        )}
      </Block>
    </div>
  )
}
