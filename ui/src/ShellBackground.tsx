import { createContext, useContext, useEffect, useState } from 'react'
import {
  LuArrowDownToLine,
  LuChevronDown,
  LuChevronRight,
  LuCircleCheck,
  LuMoveRight,
  LuX,
} from 'react-icons/lu'
import { elapsed, ShellView, type Job, type ShellOutput } from './Activity'
import { ICON_SMALL, Spinner } from './ui'
import './shell-background.css'

type Rpc = <T>(method: string, params?: Record<string, unknown>) => Promise<T>

/** Background jobs of the open session, loaded once by the activity pill and shared with tool rows. */
export type ShellJobs = {
  rpc: Rpc
  sessionID: string
  /** shellID -> job, from the last `jobs.list`. */
  byShell: ReadonlyMap<string, Job>
  /** False until the first `jobs.list` answer arrived. */
  loaded: boolean
  /** When the last `jobs.list` answer arrived (ms). */
  loadedAt: number
  /** Ask the pill to reload jobs (after a cancel). */
  refresh: () => void
  /** The session's agent is working, so foreground tools can be moved to the background. */
  busy: boolean
}

const ShellJobsContext = createContext<ShellJobs | null>(null)
export const ShellJobsProvider = ShellJobsContext.Provider

/**
 * Under a shell tool that is still running in the foreground: "Move to background", like
 * OpenCode. The route moves every backgroundable tool of the session; the row then turns into
 * the background line once the tool event with the shell ID arrives.
 */
export function ShellMoveToBackground() {
  const ctx = useContext(ShellJobsContext)
  const [moving, setMoving] = useState(false)
  const [error, setError] = useState('')
  if (!ctx?.busy) return null

  const move = async () => {
    setMoving(true)
    setError('')
    try {
      await ctx.rpc('sessions.background', { sessionID: ctx.sessionID })
      ctx.refresh()
      // The row swaps to the background line when the tool event lands; if this tool could not
      // be moved, offer the button again.
      window.setTimeout(() => setMoving(false), 5000)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not move to background')
      setMoving(false)
    }
  }

  return (
    <div className="osb-tool-move">
      <button
        type="button"
        className="osb-tool-bg-btn osb-tool-move-btn"
        disabled={moving}
        onClick={() => void move()}
      >
        {moving ? <Spinner /> : <LuArrowDownToLine {...ICON_SMALL} />}
        {moving ? 'Moving to background' : 'Move to background'}
      </button>
      {error ? <div className="osb-msg-error osb-tool-bg-error">{error}</div> : null}
    </div>
  )
}

/**
 * The line under a backgrounded shell tool: "Running in background" with elapsed time,
 * output and cancel, or "Finished in background". Without live job state (older plugin,
 * offline client) it is a static "Moved to background" note.
 */
export function ShellBackgroundLine({ shellID, command }: { shellID: string; command?: string }) {
  const ctx = useContext(ShellJobsContext)
  const job = ctx?.byShell.get(shellID)
  const [open, setOpen] = useState(false)
  const [exit, setExit] = useState<number | undefined>(undefined)
  const [cancelling, setCancelling] = useState(false)
  const [error, setError] = useState('')
  const [now, setNow] = useState(() => Date.now())
  const [mountedAt] = useState(() => Date.now())

  // A job that no longer shows up in jobs.list has finished (OpenCode drops it, or marks it done).
  // The list may predate this command, so a missing job only counts once a newer list arrived.
  const running = !!job && job.status === 'running'
  const stale = !job && (ctx?.loadedAt ?? 0) < mountedAt
  const state: 'static' | 'running' | 'done' =
    !ctx || !ctx.loaded || stale ? 'static' : running ? 'running' : 'done'

  const refresh = ctx?.refresh
  useEffect(() => {
    if (stale && refresh) refresh()
  }, [stale, refresh])

  useEffect(() => {
    if (state !== 'running' || !job?.started) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [state, job?.started])

  if (state === 'static') {
    return (
      <div className="osb-tool-bg is-static">
        <LuMoveRight {...ICON_SMALL} />
        <span className="osb-tool-bg-text">Moved to background</span>
      </div>
    )
  }

  const cancel = async () => {
    if (!ctx || !job) return
    setCancelling(true)
    setError('')
    try {
      await ctx.rpc('jobs.cancel', { sessionID: ctx.sessionID, jobID: job.id })
      ctx.refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not cancel')
    } finally {
      setCancelling(false)
    }
  }

  // Output view: the live job while it runs; afterwards a one-shot read (status not running, so no polling).
  const viewJob: Job = job ?? {
    id: shellID,
    kind: 'shell',
    status: 'completed',
    shellID,
    title: '',
    command,
  }

  return (
    <div className={'osb-tool-bg ' + (state === 'running' ? 'is-running' : 'is-done')}>
      <div className="osb-tool-bg-line">
        {state === 'running' ? <Spinner /> : <LuCircleCheck {...ICON_SMALL} />}
        <span className="osb-tool-bg-text">
          {state === 'running' ? 'Running in background' : 'Finished in background'}
          {state === 'running' && job?.started ? (
            <span className="osb-tool-bg-time">{elapsed(job.started, now)}</span>
          ) : null}
          {state === 'done' && typeof exit === 'number' ? (
            <span className={'osb-tool-bg-exit' + (exit !== 0 ? ' is-bad' : '')}>exit {exit}</span>
          ) : null}
        </span>
        <span className="osb-tool-bg-actions">
          <button
            type="button"
            className="osb-tool-bg-btn osb-tool-bg-output"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
          >
            {open ? <LuChevronDown {...ICON_SMALL} /> : <LuChevronRight {...ICON_SMALL} />}
            Output
          </button>
          {state === 'running' ? (
            <button
              type="button"
              className="osb-tool-bg-btn osb-tool-bg-cancel"
              aria-label="Cancel background command"
              title="Cancel background command"
              disabled={cancelling}
              onClick={() => void cancel()}
            >
              {cancelling ? <Spinner /> : <LuX {...ICON_SMALL} />}
            </button>
          ) : null}
        </span>
      </div>
      {error ? <div className="osb-msg-error osb-tool-bg-error">{error}</div> : null}
      {open && ctx ? (
        <div className="osb-tool-bg-view">
          <ShellView
            key={state}
            rpc={ctx.rpc}
            sessionID={ctx.sessionID}
            job={viewJob}
            hideCommand
            onOutput={(out: ShellOutput) => {
              if (typeof out.exit === 'number') setExit(out.exit)
            }}
          />
        </div>
      ) : null}
    </div>
  )
}
