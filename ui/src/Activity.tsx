import { useCallback, useEffect, useRef, useState } from 'react'
import { LuBot, LuExternalLink, LuImage, LuSquare, LuTerminal, LuX } from 'react-icons/lu'
import type { Session } from './types'
import { ICON_SMALL, Spinner } from './ui'

/** One background job from OpenCode (`/api/experimental/job`). */
export type Job = {
  id: string
  kind: 'shell' | 'subagent' | 'image' | 'video' | 'codemode' | string
  status: 'running' | 'completed' | 'error' | 'cancelled' | string
  sessionID?: string
  title: string
  childSessionID?: string
  agent?: string
  shellID?: string
  command?: string
  started?: number
  completed?: number
}

export type ShellOutput = { status?: string; exit?: number; output: string; clipped?: boolean }
type Rpc = <T>(method: string, params?: Record<string, unknown>) => Promise<T>

function kindIcon(kind: string) {
  if (kind === 'shell') return <LuTerminal {...ICON_SMALL} />
  if (kind === 'subagent') return <LuBot {...ICON_SMALL} />
  if (kind === 'image' || kind === 'video') return <LuImage {...ICON_SMALL} />
  return <LuSquare {...ICON_SMALL} />
}

/** 43s, 2m 05s, 1h 03m. Accepts seconds or milliseconds since the epoch. */
export function elapsed(started: number, now: number) {
  const ms = started < 1e12 ? started * 1000 : started
  const total = Math.max(0, Math.floor((now - ms) / 1000))
  if (total < 60) return `${total}s`
  const minutes = Math.floor(total / 60)
  if (minutes < 60) return `${minutes}m ${String(total % 60).padStart(2, '0')}s`
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`
}

function plural(count: number, word: string) {
  return `${count} ${word}${count === 1 ? '' : 's'}`
}

/** Live output of a background command. Polls every 2 s only while `job.status` is running. */
export function ShellView({
  rpc,
  sessionID,
  job,
  hideCommand,
  onOutput,
}: {
  rpc: Rpc
  sessionID: string
  job: Job
  /** The caller already shows the command. */
  hideCommand?: boolean
  onOutput?: (out: ShellOutput) => void
}) {
  const [out, setOut] = useState<ShellOutput | null>(null)
  const [error, setError] = useState('')
  const outputRef = useRef(onOutput)
  outputRef.current = onOutput
  useEffect(() => {
    if (!job.shellID) return
    let alive = true
    let pending = false
    const load = async () => {
      if (pending) return
      pending = true
      try {
        const next = await rpc<ShellOutput>('shell.output', {
          sessionID: job.sessionID ?? sessionID, shellID: job.shellID,
        })
        if (alive) { setOut(next); setError(''); outputRef.current?.(next) }
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : 'Could not read output')
      } finally {
        pending = false
      }
    }
    void load()
    const timer = job.status === 'running' ? window.setInterval(load, 2000) : undefined
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [rpc, sessionID, job.sessionID, job.shellID, job.status])
  return (
    <div className="osb-act-detail">
      {job.command && !hideCommand ? (
        <pre className="osb-tool-cmd">
          <span className="osb-muted">$ </span>
          {job.command}
        </pre>
      ) : null}
      {error ? <div className="osb-msg-error">{error}</div> : null}
      {out?.clipped ? <div className="osb-muted">Showing the last 64 KiB</div> : null}
      {out ? (
        <pre className="osb-tool-out osb-act-out">{out.output || '(no output yet)'}</pre>
      ) : !error ? (
        <div className="osb-muted">
          <Spinner /> Loading output
        </div>
      ) : null}
      {typeof out?.exit === 'number' ? (
        <div className={out.exit === 0 ? 'osb-muted' : 'osb-tool-exit'}>Exit code {out.exit}</div>
      ) : null}
    </div>
  )
}

/**
 * Running subagents and background commands of the open session, as a small
 * pill above the composer (like OpenCode's "1 subagent"). It starts collapsed;
 * clicking it lists what is running, with open, output and cancel actions.
 * Finished work is not listed.
 */
export function ActivityStrip({
  rpc,
  sessionID,
  tick,
  running,
  onOpenSession,
  onJobs,
  refreshKey = 0,
}: {
  rpc?: Rpc
  sessionID: string
  /** Changes on live events; triggers a refresh. */
  tick: number
  running: boolean
  onOpenSession?: (id: string) => void
  /** Every loaded `jobs.list` result, so the transcript can show background shell state. */
  onJobs?: (jobs: Job[]) => void
  /** Bumped after a job was cancelled elsewhere (e.g. from a tool row); triggers a refresh. */
  refreshKey?: number
}) {
  const [jobs, setJobs] = useState<Job[]>([])
  const [children, setChildren] = useState<Session[]>([])
  const [open, setOpen] = useState<string | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [error, setError] = useState('')
  const [now, setNow] = useState(() => Date.now())
  const generation = useRef(0)
  const jobsRef = useRef(onJobs)
  jobsRef.current = onJobs

  const load = useCallback(async () => {
    if (!rpc || !sessionID) return
    const id = ++generation.current
    const [nextJobs, nextChildren] = await Promise.allSettled([
      rpc<Job[]>('jobs.list', { sessionID }),
      rpc<Session[]>('sessions.children', { sessionID }),
    ])
    if (id !== generation.current) return
    if (nextJobs.status === 'fulfilled') {
      const list = Array.isArray(nextJobs.value) ? nextJobs.value : []
      setJobs(list)
      jobsRef.current?.(list)
    }
    if (nextChildren.status === 'fulfilled') setChildren(nextChildren.value)
  }, [rpc, sessionID])

  useEffect(() => {
    setJobs([])
    setChildren([])
    setOpen(null)
    setExpanded(false)
  }, [sessionID])

  // Reload when the reply starts or ends too: a turn can start a background
  // subagent and finish before the next poll, and the subagent keeps running.
  useEffect(() => {
    void load()
  }, [load, tick, running, refreshKey])

  // While something runs, refresh now and then: job progress has no event of its own.
  const active = running || children.some((child) => child.busy) || jobs.some((job) => job.status === 'running')
  useEffect(() => {
    if (!active) return
    const timer = window.setInterval(() => void load(), 4000)
    return () => window.clearInterval(timer)
  }, [active, load])

  // Subagent sessions that are busy but have no job entry still count as running.
  const jobChildren = new Set(jobs.map((job) => job.childSessionID).filter(Boolean))
  const items = [
    ...jobs.filter((job) => job.status === 'running'),
    ...children
      .filter((child) => child.busy && !jobChildren.has(child.id))
      .map(
        (child): Job => ({
          id: 'child:' + child.id,
          kind: 'subagent',
          status: 'running',
          title: child.title,
          childSessionID: child.id,
        }),
      ),
  ]
  const count = items.length

  // Elapsed times tick only while the list is open.
  useEffect(() => {
    if (!expanded || !count) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [expanded, count])

  useEffect(() => {
    if (!count) setExpanded(false)
  }, [count])

  if (!rpc || !count) return null

  const subagents = items.filter((item) => item.kind === 'subagent').length
  const shells = items.filter((item) => item.kind === 'shell').length
  const others = count - subagents - shells
  const label = [
    subagents ? plural(subagents, 'subagent') : '',
    shells ? plural(shells, 'command') : '',
    others ? plural(others, 'task') : '',
  ]
    .filter(Boolean)
    .join(', ')

  const cancel = async (job: Job) => {
    setError('')
    try {
      await rpc('jobs.cancel', { sessionID, jobID: job.id })
      await load()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not cancel')
    }
  }

  return (
    <div className={'osb-act' + (expanded ? ' is-open' : '')} aria-label="Running subagents and background commands">
      {expanded ? (
        <ul className="osb-act-list">
          {items.map((job) => {
            const isOpen = open === job.id
            const canOpen = job.kind === 'shell' && !!job.shellID
            const name = job.kind === 'subagent' ? job.agent || 'Subagent' : job.kind === 'shell' ? 'Shell' : job.kind
            return (
              <li key={job.id} className="osb-act-item">
                <div className="osb-act-row">
                  <button
                    type="button"
                    className="osb-act-main"
                    disabled={!canOpen && !job.childSessionID}
                    title={job.childSessionID && !canOpen ? 'Open subagent session' : undefined}
                    onClick={() =>
                      job.childSessionID && !canOpen
                        ? onOpenSession?.(job.childSessionID)
                        : setOpen(isOpen ? null : job.id)
                    }
                  >
                    <span className="osb-act-icon">{kindIcon(job.kind)}</span>
                    <span className="osb-act-kind">{name}</span>
                    <span className="osb-act-title osb-ellipsis">{job.title || job.command || job.id}</span>
                    {job.started ? <span className="osb-act-time">{elapsed(job.started, now)}</span> : null}
                  </button>
                  {job.childSessionID && canOpen ? (
                    <button
                      type="button"
                      className="osb-act-btn"
                      title="Open subagent session"
                      aria-label="Open subagent session"
                      onClick={() => onOpenSession?.(job.childSessionID!)}
                    >
                      <LuExternalLink {...ICON_SMALL} />
                    </button>
                  ) : null}
                  {!job.id.startsWith('child:') ? (
                    <button
                      type="button"
                      className="osb-act-btn"
                      title="Cancel"
                      aria-label={`Cancel ${job.title || name}`}
                      onClick={() => void cancel(job)}
                    >
                      <LuX {...ICON_SMALL} />
                    </button>
                  ) : null}
                </div>
                {isOpen && canOpen ? <ShellView rpc={rpc} sessionID={sessionID} job={job} /> : null}
              </li>
            )
          })}
        </ul>
      ) : null}
      {error ? <div className="osb-msg-error">{error}</div> : null}
      <button
        type="button"
        className="osb-act-pill"
        aria-expanded={expanded}
        title={expanded ? 'Hide running work' : 'Show running work'}
        onClick={() => setExpanded((value) => !value)}
      >
        <span className="osb-act-dots" aria-hidden>
          {Array.from({ length: 9 }, (_, index) => (
            <i key={index} style={{ animationDelay: `${((index % 3) + Math.floor(index / 3)) * 0.12}s` }} />
          ))}
        </span>
        <span>{label}</span>
      </button>
    </div>
  )
}
