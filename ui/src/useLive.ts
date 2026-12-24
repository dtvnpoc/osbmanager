import { useEffect, useRef, useSyncExternalStore } from 'react'
import { live, type LiveEvent, type LiveSnapshot } from './live'

/** Connection state and the status feed of every client. */
export function useLive(): LiveSnapshot {
  return useSyncExternalStore(live.subscribeStore, live.getSnapshot)
}

/**
 * Watches one session while mounted: the manager asks that client to open its
 * events socket, and `onEvents` gets every event for the session. `onGap` runs
 * after a reconnect or a dropped stream, when the caller should refetch once.
 * Callbacks may change between renders; the latest ones are used.
 */
export function useLiveSession(
  client: string,
  session: string,
  enabled: boolean,
  handlers: { onEvents: (events: LiveEvent[]) => void; onGap: () => void },
) {
  const ref = useRef(handlers)
  ref.current = handlers

  useEffect(() => {
    if (!enabled || !client || !session) return
    const unsubscribe = live.subscribe({
      client,
      session,
      onEvents: (events) => ref.current.onEvents(events),
      onGap: () => ref.current.onGap(),
    })
    const release = live.watch(client, session)
    return () => {
      release()
      unsubscribe()
    }
  }, [client, session, enabled])
}
