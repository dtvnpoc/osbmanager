import { useCallback, useEffect, useRef, useState } from 'react'
import {
  LuBot,
  LuChevronDown,
  LuChevronRight,
  LuExternalLink,
  LuImage,
  LuSquare,
  LuTerminal,
  LuX,
} from 'react-icons/lu'
import { timeAgo } from './format'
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

type ShellOutput = { status?: string; exit?: number; output: string; clipped?: boolean }
type Rpc = <T>(method: string, params?: Record<string, unknown>) => Promise<T>

function kindIcon(kind: string) {
  if (kind === 'shell') return <LuTerminal {...ICON_SMALL} />
  if (kind === 'subagent') return <LuBot {...ICON_SMALL} />
  if (kind === 'image' || kind === 'video') return <LuImage {...ICON_SMALL} />
  return <LuSquare {...ICON_SMALL} />
}

function ShellView({ rpc, sessionID, job }: { rpc: Rpc; sessionID: string; job: Job }) {
  const [out, setOut] = useState<ShellOutput | null>(null)
  const [error, setError] = useState('')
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
        if (alive) { setOut(next); setError('') }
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
      {job.command ? (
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
 * Subagents and background commands of the open session, like OpenCode's
 * activity list: open a subagent's session, read a command's output, cancel.
 */
export function ActivityStrip({
  rpc,
  sessionID,
  tick,
  running,
  onOpenSession,
}: {
  rpc?: Rpc
  sessionID: string
  /** Changes on live events; triggers a refresh. */
  tick: number
  running: boolean
  onOpenSession?: (id: string) => void
}) {
  const [jobs, setJobs] = useState<Job[]>([])
  const [children, setChildren] = useState<Session[]>([])
  const [open, setOpen] = useState<string | null>(null)
  const [collapsed, setCollapsed] = useState(false)
  const [error, setError] = useState('')
  const [loadError, setLoadError] = useState('')
  const [backgrounding, setBackgrounding] = useState(false)
  const generation = useRef(0)

  const load = useCallback(async () => {
    if (!rpc || !sessionID) return
    const id = ++generation.current
    const [nextJobs, nextChildren] = await Promise.allSettled([
      rpc<Job[]>('jobs.list', { sessionID }),
      rpc<Session[]>('sessions.children', { sessionID }),
    ])
    if (id !== generation.current) return
    if (nextJobs.status === 'fulfilled') setJobs(nextJobs.value)
    if (nextChildren.status === 'fulfilled') setChildren(nextChildren.value)
    setLoadError(nextJobs.status === 'rejected' || nextChildren.status === 'rejected' ? 'Some activity could not be loaded.' : '')
  }, [rpc, sessionID])

  useEffect(() => {
    setJobs([])
    setChildren([])
    setOpen(null)
  }, [sessionID])

  useEffect(() => {
    void load()
  }, [load, tick])

  // While something runs, refresh now and then: job progress has no event of its own.
  const active = running || children.some((child) => child.busy) || jobs.some((job) => job.status === 'running')
  useEffect(() => {
    if (!active) return
    const timer = window.setInterval(() => void load(), 4000)
    return () => window.clearInterval(timer)
  }, [active, load])

  if (!rpc) return null

  // Subagent sessions without a job entry (finished earlier) are still worth listing.
  const jobChildren = new Set(jobs.map((job) => job.childSessionID).filter(Boolean))
  const extra = children
    .filter((child) => !jobChildren.has(child.id))
    .map(
      (child): Job => ({
        id: 'child:' + child.id,
        kind: 'subagent',
        status: child.busy ? 'running' : 'completed',
        title: child.title,
        childSessionID: child.id,
        started: child.updated,
      }),
    )
  const items = [...jobs, ...extra]
  if (!items.length && !running && !loadError && !error) return null
  const runningCount = items.filter((item) => item.status === 'running').length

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
    <div className="osb-act" aria-label="Subagents and background commands">
      <div className="osb-act-row">
      <button
        type="button"
        className="osb-act-head"
        aria-expanded={!collapsed}
        onClick={() => setCollapsed((v) => !v)}
      >
        {collapsed ? <LuChevronRight {...ICON_SMALL} /> : <LuChevronDown {...ICON_SMALL} />}
        <span>Activity</span>
        <span className="osb-muted">
          {runningCount ? `${runningCount} running` : items.length ? `${items.length} finished` : null}
        </span>
      </button>
      {running ? (
        <button type="button" className="osb-queue-act osb-act-background" disabled={backgrounding} onClick={async () => {
          setBackgrounding(true)
          setError('')
          try { await rpc('sessions.background', { sessionID }); await load() }
          catch (e) { setError(e instanceof Error ? e.message : 'Could not move work to the background') }
          finally { setBackgrounding(false) }
        }}>Move tools to background</button>
      ) : null}
      </div>
      {!collapsed && loadError ? <div className="osb-act-detail osb-muted">{loadError} <button type="button" className="osb-queue-act" onClick={() => void load()}>Retry</button></div> : null}
      {collapsed || !items.length ? null : (
        <ul className="osb-act-list">
          {items.map((job) => {
            const isOpen = open === job.id
            const canOpen = job.kind === 'shell' && !!job.shellID
            return (
              <li key={job.id} className={'osb-act-item is-' + job.status}>
                <div className="osb-act-row">
                  <button
                    type="button"
                    className="osb-act-main"
                    disabled={!canOpen && !job.childSessionID}
                    onClick={() =>
                      job.childSessionID && !canOpen
                        ? onOpenSession?.(job.childSessionID)
                        : setOpen(isOpen ? null : job.id)
                    }
                  >
                    <span className="osb-act-icon">{kindIcon(job.kind)}</span>
                    <span className="osb-act-kind">
                      {job.kind === 'subagent' ? job.agent || 'Subagent' : job.kind}
                    </span>
                    <span className="osb-act-title osb-ellipsis">
                      {job.title || job.command || job.id}
                    </span>
                    <span className="osb-act-state">
                      {job.status === 'running' ? (
                        <Spinner />
                      ) : (
                        <span className="osb-act-status">{job.status}</span>
                      )}
                      {job.started ? (
                        <span className="osb-act-time">{timeAgo(job.started)}</span>
                      ) : null}
                    </span>
                  </button>
                  {job.childSessionID ? (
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
                  {job.status === 'running' && !job.id.startsWith('child:') ? (
                    <button
                      type="button"
                      className="osb-act-btn"
                      title="Cancel"
                      aria-label="Cancel"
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
      )}
      {error ? <div className="osb-msg-error">{error}</div> : null}
    </div>
  )
}
