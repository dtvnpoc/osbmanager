import { useSyncExternalStore } from 'react'

/** Per-browser display and composer preferences (Settings → Appearance). */
export type Prefs = {
  toolCalls: 'collapsed' | 'expanded'
  reasoning: 'hidden' | 'collapsed' | 'expanded'
  density: 'compact' | 'comfortable'
  sidePanel: 'remember' | 'open' | 'closed'
  delivery: 'steer' | 'queue'
  sendKey: 'enter' | 'mod-enter'
}

export const DEFAULT_PREFS: Prefs = {
  toolCalls: 'collapsed',
  reasoning: 'collapsed',
  density: 'compact',
  sidePanel: 'remember',
  delivery: 'steer',
  sendKey: 'enter',
}

const KEY = 'osb_prefs_v1'
/**
 * Saved with every write. Before version 2 the default delivery was 'queue' and
 * setPref stored every key, so an unmarked 'queue' is the old default, not a choice.
 */
const VERSION = 2
const listeners = new Set<() => void>()

function read(): Prefs {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Prefs> & { v?: number }
    const out = { ...DEFAULT_PREFS }
    for (const key of Object.keys(DEFAULT_PREFS) as (keyof Prefs)[]) {
      if (typeof raw[key] === 'string') (out as Record<string, string>)[key] = raw[key] as string
    }
    if ((raw.v ?? 0) < VERSION && out.delivery === 'queue') out.delivery = DEFAULT_PREFS.delivery
    return out
  } catch {
    return { ...DEFAULT_PREFS }
  }
}

let current = typeof localStorage === 'undefined' ? { ...DEFAULT_PREFS } : read()

function apply(prefs: Prefs) {
  if (typeof document !== 'undefined')
    document.documentElement.dataset.density = prefs.density
}
apply(current)

export function getPrefs(): Prefs {
  return current
}

export function setPref<K extends keyof Prefs>(key: K, value: Prefs[K]) {
  current = { ...current, [key]: value }
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...current, v: VERSION }))
  } catch {
    // Private mode: keep the value for this tab only.
  }
  apply(current)
  for (const listener of listeners) listener()
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key !== KEY) return
    current = read()
    apply(current)
    for (const listener of listeners) listener()
  })
}

export function usePrefs(): Prefs {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getPrefs,
    getPrefs,
  )
}
