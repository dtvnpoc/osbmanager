import { useCallback, useEffect, useRef, useState } from 'react'
import { LuCheck, LuChevronDown, LuChevronUp, LuPause, LuPlay, LuX } from 'react-icons/lu'
import { ICON_SMALL, Spinner } from './ui'
import './goal.css'

export type GoalState = {
  objective: string
  status: 'active' | 'paused' | 'complete'
  reason?: string
  rounds: number
  maxRounds: number
  updatedAt: number
}

type Rpc = <T>(method: string, params?: Record<string, unknown>) => Promise<T>
type GoalAction = 'pause' | 'resume' | 'clear'

const LABEL: Record<GoalState['status'], string> = {
  active: 'Following goal',
  paused: 'Goal paused',
  complete: 'Goal met',
}

function message(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback
}

/** The pill and its panel, without loading. Exported for previews and tests. */
export function GoalPillView({
  goal,
  open,
  busy,
  error,
  onToggle,
  onAction,
}: {
  goal: GoalState
  open: boolean
  busy: GoalAction | null
  error: string
  onToggle: () => void
  onAction: (action: GoalAction) => void
}) {
  const { status } = goal
  return (
    <div className={'osb-goalpill is-' + status + (open ? ' is-open' : '')}>
      {open ? (
        <div className="osb-goalpanel" role="region" aria-label="Session goal">
          <div className="osb-goalpanel-objective">{goal.objective}</div>
          {goal.reason ? <div className="osb-goalpanel-reason">{goal.reason}</div> : null}
          <div className="osb-goalpanel-foot">
            <span className="osb-goalpanel-rounds">
              Round {goal.rounds} of {goal.maxRounds}
            </span>
            <span className="osb-goalpanel-actions">
              {status === 'active' ? (
                <button type="button" className="osb-goal-btn" disabled={!!busy} onClick={() => onAction('pause')}>
                  {busy === 'pause' ? <Spinner /> : <LuPause {...ICON_SMALL} />}
                  Pause
                </button>
              ) : null}
              {status === 'paused' ? (
                <button type="button" className="osb-goal-btn" disabled={!!busy} onClick={() => onAction('resume')}>
                  {busy === 'resume' ? <Spinner /> : <LuPlay {...ICON_SMALL} />}
                  Resume
                </button>
              ) : null}
              <button
                type="button"
                className="osb-goal-btn is-danger"
                disabled={!!busy}
                onClick={() => onAction('clear')}
              >
                {busy === 'clear' ? <Spinner /> : <LuX {...ICON_SMALL} />}
                Clear
              </button>
            </span>
          </div>
          {error ? (
            <div className="osb-goalpanel-error" role="alert">
              {error}
            </div>
          ) : null}
        </div>
      ) : null}
      <button
        type="button"
        className="osb-act-pill osb-goal-trigger"
        aria-expanded={open}
        title={open ? 'Hide goal' : goal.objective}
        onClick={onToggle}
      >
        {status === 'complete' ? (
          <LuCheck {...ICON_SMALL} className="osb-goal-check" />
        ) : (
          <span className="osb-goal-dot" aria-hidden />
        )}
        <span>{LABEL[status]}</span>
        {open ? <LuChevronDown {...ICON_SMALL} /> : <LuChevronUp {...ICON_SMALL} />}
      </button>
      {!open && error ? (
        <span className="osb-goalpanel-error is-inline" role="alert">
          {error}
        </span>
      ) : null}
    </div>
  )
}

/**
 * The session goal from OpenCode's built-in goal plugin (`/goal`), shown as a
 * pill above the composer like OpenCode: "Following goal", "Goal paused" or
 * "Goal met". Clicking it shows the objective with pause, resume and clear.
 * Hidden when the session has no goal.
 */
export function GoalPill({
  rpc,
  sessionID,
  running,
  tick,
}: {
  rpc?: Rpc
  sessionID: string
  running: boolean
  /** Changes on live events; triggers a throttled refresh. */
  tick: number
}) {
  const [goal, setGoal] = useState<GoalState | null>(null)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState<GoalAction | null>(null)
  const [error, setError] = useState('')
  const generation = useRef(0)
  const lastLoad = useRef(0)
  const timer = useRef<number | undefined>(undefined)

  const load = useCallback(async () => {
    if (!rpc || !sessionID) return
    const id = ++generation.current
    lastLoad.current = Date.now()
    try {
      const result = await rpc<{ goal: GoalState | null }>('goal.get', { sessionID })
      if (id !== generation.current) return
      setGoal(result?.goal ?? null)
    } catch {
      // A failed refresh keeps the last known goal; actions report their own errors.
    }
  }, [rpc, sessionID])

  useEffect(() => {
    setGoal(null)
    setOpen(false)
    setError('')
  }, [sessionID])

  // On mount and whenever the reply starts or stops.
  useEffect(() => {
    void load()
  }, [load, running])

  // Live events: at most one refresh every 1.5 s.
  const first = useRef(true)
  useEffect(() => {
    if (first.current) {
      first.current = false
      return
    }
    const wait = Math.max(0, lastLoad.current + 1500 - Date.now())
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => void load(), wait)
  }, [tick, load])
  useEffect(() => () => window.clearTimeout(timer.current), [])

  useEffect(() => {
    if (!goal) setOpen(false)
  }, [goal])

  const act = async (action: GoalAction) => {
    if (!rpc) return
    setBusy(action)
    setError('')
    const id = ++generation.current
    try {
      const result = await rpc<{ goal: GoalState | null }>('goal.set', { sessionID, action })
      if (id === generation.current) setGoal(result?.goal ?? null)
    } catch (e) {
      setError(message(e, `Could not ${action} the goal`))
    } finally {
      setBusy(null)
    }
    void load()
  }

  if (!rpc || !goal) return null

  return (
    <GoalPillView
      goal={goal}
      open={open}
      busy={busy}
      error={error}
      onToggle={() => setOpen((value) => !value)}
      onAction={(action) => void act(action)}
    />
  )
}
