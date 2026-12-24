import { useCallback, useEffect, useState } from 'react'
import { LuCheck, LuFlag, LuPencil, LuX } from 'react-icons/lu'
import { Btn, ICON_SMALL } from './ui'

type Goal = { text: string; done: boolean } | null
type Rpc = <T>(method: string, params?: Record<string, unknown>) => Promise<T>

/**
 * The session goal: a durable instruction OpenCode keeps applying until it is met.
 * Shown as a banner above the conversation; `/goal <text>` sets it too.
 */
export function GoalBar({
  rpc,
  sessionID,
  editRequest,
}: {
  rpc?: Rpc
  sessionID: string
  /** Bumped by `/goal` to open the editor (with optional text). */
  editRequest?: { nonce: number; text: string } | null
}) {
  const [goal, setGoal] = useState<Goal>(null)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    if (!rpc || !sessionID) return
    try {
      const result = await rpc<{ goal: Goal }>('goal.get', { sessionID })
      setGoal(result.goal)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the goal')
    }
  }, [rpc, sessionID])

  useEffect(() => {
    setEditing(false)
    setError('')
    void load()
  }, [load])

  useEffect(() => {
    if (!editRequest) return
    setDraft(editRequest.text || goal?.text || '')
    setEditing(true)
    if (editRequest.text) void save(editRequest.text, false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editRequest?.nonce])

  const save = async (text: string, done: boolean) => {
    if (!rpc) return
    setBusy(true)
    setError('')
    try {
      const result = await rpc<{ goal: Goal }>('goal.set', {
        sessionID,
        ...(text.trim() ? { text: text.trim(), done } : {}),
      })
      setGoal(result.goal)
      setEditing(false)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save the goal')
    } finally {
      setBusy(false)
    }
  }

  if (!rpc || (!goal && !editing && !error)) return null

  return (
    <div className={'osb-goal' + (goal?.done ? ' is-done' : '')} role="region" aria-label="Session goal">
      <span className="osb-goal-icon">
        {goal?.done ? <LuCheck {...ICON_SMALL} /> : <LuFlag {...ICON_SMALL} />}
      </span>
      {editing ? (
        <form
          className="osb-goal-form"
          onSubmit={(e) => {
            e.preventDefault()
            void save(draft, false)
          }}
        >
          <input
            className="osb-input"
            autoFocus
            aria-label="Session goal"
            disabled={busy}
            placeholder="What should this session achieve?"
            value={draft}
            maxLength={4000}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && setEditing(false)}
          />
          <Btn size="xs" variant="primary" type="submit" disabled={busy}>
            Save
          </Btn>
          <Btn size="xs" variant="ghost" disabled={busy} onClick={() => setEditing(false)}>
            Cancel
          </Btn>
        </form>
      ) : goal ? (
        <>
          <span className="osb-goal-text">
            <span className="osb-goal-label">{goal.done ? 'Goal met' : 'Goal'}</span>
            {goal.text}
          </span>
          <span className="osb-goal-actions">
            <button
              type="button"
              className="osb-act-btn"
              title={goal.done ? 'Reopen goal' : 'Mark as met'}
              aria-label={goal.done ? 'Reopen goal' : 'Mark as met'}
              disabled={busy}
              onClick={() => void save(goal.text, !goal.done)}
            >
              <LuCheck {...ICON_SMALL} />
            </button>
            <button
              type="button"
              className="osb-act-btn"
              title="Edit goal"
              aria-label="Edit goal"
              disabled={busy}
              onClick={() => {
                setDraft(goal.text)
                setEditing(true)
              }}
            >
              <LuPencil {...ICON_SMALL} />
            </button>
            <button
              type="button"
              className="osb-act-btn"
              title="Clear goal"
              aria-label="Clear goal"
              disabled={busy}
              onClick={() => void save('', false)}
            >
              <LuX {...ICON_SMALL} />
            </button>
          </span>
        </>
      ) : null}
      {error ? <div className="osb-msg-error osb-goal-error">{error}</div> : null}
    </div>
  )
}
