import { LuCircleAlert, LuHand } from 'react-icons/lu'
import { needsYou, type Connection, type StatusEntry } from './live'
import { useLive } from './useLive'
import { Spinner } from './ui'

/**
 * Busy spinner, needs-you count (pending permissions + questions) or failed mark for
 * one session, from the status feed. Renders nothing for idle sessions.
 */
export function SessionBadge({ entry, compact }: { entry?: StatusEntry; compact?: boolean }) {
  if (!entry) return null
  const needs = needsYou(entry)
  if (needs > 0) {
    return (
      <span
        className="osb-sbadge osb-sbadge-needs"
        title={`${needs} request${needs === 1 ? '' : 's'} waiting for you`}
        aria-label={`${needs} waiting for you`}
      >
        <LuHand size={11} className="osb-ico" />
        {compact ? null : <span>{needs}</span>}
      </span>
    )
  }
  if (entry.state === 'busy') {
    return (
      <span className="osb-sbadge osb-sbadge-busy" title="Working" aria-label="Working">
        <Spinner />
      </span>
    )
  }
  if (entry.state === 'failed') {
    return (
      <span className="osb-sbadge osb-sbadge-failed" title="Last run failed" aria-label="Failed">
        <LuCircleAlert size={12} className="osb-ico" />
      </span>
    )
  }
  return null
}

/** Summary for one computer in the sidebar: running sessions and requests waiting. */
export function ClientLiveSummary({ clientId }: { clientId: string }) {
  const { status } = useLive()
  const map = status.get(clientId)
  if (!map?.size) return null
  let busy = 0
  let needs = 0
  for (const entry of map.values()) {
    if (entry.state === 'busy') busy += 1
    needs += needsYou(entry)
  }
  if (!busy && !needs) return null
  return (
    <span className="osb-client-live">
      {needs ? (
        <span className="osb-sbadge osb-sbadge-needs" title={`${needs} waiting for you`}>
          <LuHand size={11} className="osb-ico" />
          <span>{needs}</span>
        </span>
      ) : null}
      {busy ? (
        <span className="osb-sbadge osb-sbadge-busy" title={`${busy} running`}>
          <Spinner />
          <span>{busy}</span>
        </span>
      ) : null}
    </span>
  )
}

/** Small dot in the top bar: live updates on, reconnecting, or slower refresh. */
export function LiveIndicator({
  connection,
  capable,
}: {
  connection?: Connection
  capable?: boolean
}) {
  if (!connection || connection === 'off') return null
  const state =
    connection === 'live'
      ? capable
        ? 'live'
        : 'legacy'
      : connection === 'connecting'
        ? 'connecting'
        : 'down'
  const label = {
    live: 'Live updates on',
    legacy: 'This computer needs plugin 0.2.8 for live updates. Refreshing every few seconds.',
    connecting: 'Connecting for live updates…',
    down: 'Live updates lost. Reconnecting; lists refresh every 30 seconds meanwhile.',
  }[state]
  return (
    <span className={'osb-live osb-live-' + state} title={label} role="status" aria-label={label}>
      <i aria-hidden />
      <span className="osb-live-text">
        {state === 'live' ? 'Live' : state === 'legacy' ? 'Polling' : state === 'connecting' ? 'Connecting' : 'Offline'}
      </span>
    </span>
  )
}
