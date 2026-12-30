import { useState } from 'react'
import { Check, StatusDot } from './ui'
import './client-filter.css'

/** Marks "any computer" in agent network rules. Other filters use an empty list for it. */
export const ANY = '*'

/** Computers left out: `"!id"` entries. */
export const excluded = (list: string[]) =>
  list.filter((v) => v.startsWith('!')).map((v) => v.slice(1))

/** Computers named on purpose (neither `*` nor `!id`). */
export const named = (list: string[]) => list.filter((v) => v !== ANY && !v.startsWith('!'))

/** Matches any computer: `*`, or a list that only has exclusions. */
export const isAny = (list: string[]) =>
  list.includes(ANY) || (list.length > 0 && named(list).length === 0)

/** How closely a list names a computer: 2 named, 1 any, 0 not covered (exclusions always win). */
export function reach(list: string[], id: string) {
  if (list.includes('!' + id)) return 0
  if (list.includes(id)) return 2
  return isAny(list) ? 1 : 0
}

/** One line for a list, e.g. "All computers except TheDT" or "HungPC, MinecraftAI". */
export function clientsSummary(list: string[], nameOf: (id: string) => string, all = 'All computers') {
  const left = excluded(list)
  const ids = named(list)
  if (left.length) return `${all} except ${left.map(nameOf).join(', ')}`
  if (ids.length) return ids.map(nameOf).join(', ')
  return all
}

type Mode = 'all' | 'only' | 'except'

export type FilterClient = { id: string; name: string; online?: boolean }

const join = (names: string[]) =>
  names.length <= 1
    ? (names[0] ?? '')
    : names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1]

/**
 * Which computers a rule covers: all, only some, or all except some. Empty list means all
 * (`allValue` `[]`), or `["*"]` for agent network rules, where an empty list means nothing.
 */
export function ClientFilter({
  value,
  onChange,
  clients,
  label = 'Computers',
  allValue = [],
  allLabel = 'All computers',
}: {
  value: string[]
  onChange: (value: string[]) => void
  clients: FilterClient[]
  label?: string
  allValue?: string[]
  allLabel?: string
}) {
  const nothingMeansAll = allValue.length === 0
  const ids = named(value)
  const left = excluded(value)
  const [picked, setPicked] = useState<Mode>(() =>
    left.length ? 'except' : ids.length ? 'only' : value.includes(ANY) || nothingMeansAll ? 'all' : 'only',
  )

  // The saved value decides; the local choice only matters while the value has no computers in it.
  const mode: Mode = left.length
    ? 'except'
    : ids.length
      ? 'only'
      : value.includes(ANY)
        ? picked === 'except'
          ? 'except'
          : 'all'
        : picked

  const nameOf = (id: string) => clients.find((c) => c.id === id)?.name || id.slice(0, 8)

  /** Exclusions only. With nothing left out, lists that need an explicit "any" keep it. */
  const exceptList = (ids: string[]) =>
    ids.length ? ids.map((v) => '!' + v) : nothingMeansAll ? [] : allValue

  const choose = (next: Mode) => {
    if (next === mode) return
    setPicked(next)
    if (next === 'all') onChange(allValue)
    else if (next === 'only')
      // From "all except": start with the computers that were included.
      onChange(mode === 'except' ? clients.map((c) => c.id).filter((id) => !left.includes(id)) : [])
    else
      // From "only these": start with the ones that were not ticked.
      onChange(
        exceptList(mode === 'only' ? clients.map((c) => c.id).filter((id) => !ids.includes(id)) : []),
      )
  }

  const toggle = (id: string, on: boolean) => {
    if (mode === 'only') onChange(on ? [...new Set([...ids, id])] : ids.filter((v) => v !== id))
    else onChange(exceptList(on ? [...new Set([...left, id])] : left.filter((v) => v !== id)))
  }

  const shown = mode === 'only' ? ids : left
  const summary =
    mode === 'all'
      ? `${allLabel}, including ones added later.`
      : mode === 'only'
        ? ids.length
          ? `Only ${join(ids.map(nameOf))}.`
          : nothingMeansAll
            ? 'Nothing ticked yet, so this still covers all computers.'
            : 'Tick at least one computer.'
        : left.length
          ? `${allLabel} except ${join(left.map(nameOf))}.`
          : `${allLabel}. Tick a computer to leave it out.`

  const modes: { id: Mode; label: string }[] = [
    { id: 'all', label: allLabel },
    { id: 'only', label: 'Only these' },
    { id: 'except', label: 'All except' },
  ]

  return (
    <div className="osb-cf">
      <div className="osb-seg osb-cf-seg" role="radiogroup" aria-label={label}>
        {modes.map((m) => (
          <button
            key={m.id}
            type="button"
            role="radio"
            aria-checked={mode === m.id}
            className={mode === m.id ? 'is-on' : ''}
            onClick={() => choose(m.id)}
          >
            {m.label}
          </button>
        ))}
      </div>
      {mode !== 'all' ? (
        <div className="osb-cf-list" role="group" aria-label={mode === 'only' ? label : 'Computers to leave out'}>
          {clients.map((c) => {
            const on = shown.includes(c.id)
            return (
              <Check
                key={c.id}
                className={'osb-cf-check' + (mode === 'except' && on ? ' is-left-out' : '')}
                checked={on}
                onChange={(next) => toggle(c.id, next)}
              >
                <span className="osb-cf-name">
                  {c.online === undefined ? null : <StatusDot on={c.online} />}
                  <span className="osb-cf-text">{c.name || c.id.slice(0, 8)}</span>
                  {mode === 'except' && on ? <em>excluded</em> : null}
                </span>
              </Check>
            )
          })}
        </div>
      ) : null}
      <p className="osb-cf-summary">
        {summary}
        {mode === 'except' ? ' New computers are included automatically.' : ''}
      </p>
    </div>
  )
}
