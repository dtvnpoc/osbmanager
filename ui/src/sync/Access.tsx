import { useState } from 'react'
import { Btn } from '../ui'
import type { Access, Client, Rule } from '../types'

/**
 * Computers are client names. Every enrolled folder on a machine shares its
 * host name, so a rule covers all of them, including folders added later.
 */
export function computers(clients: Client[]) {
  return Array.from(new Set(clients.map((c) => c.name))).sort()
}

export const noAccess: Access = { mcp: {}, sources: {}, skills: {} }

/** Copies the access rules with one rule replaced or removed. */
export function withRule<K extends keyof Access>(
  access: Access,
  kind: K,
  key: string,
  rule: Access[K][string] | undefined,
): Access {
  const next = { ...access, [kind]: { ...access[kind] } }
  if (rule) next[kind][key] = rule
  else delete next[kind][key]
  return next
}

type Option<T> = { value: T; label: string }

/**
 * Edits one rule: the setting for every computer, including ones enrolled
 * later, plus exceptions for chosen computers. Saving an exception that
 * matches the default drops it.
 */
export function RuleEditor<T extends string | boolean>({
  rule,
  options,
  names,
  onSave,
  onReset,
  resetLabel,
}: {
  rule: Rule<T>
  options: Option<T>[]
  names: string[]
  onSave: (rule: Rule<T>) => void
  onReset?: () => void
  resetLabel?: string
}) {
  const [draft, setDraft] = useState(rule)
  const [adding, setAdding] = useState('')
  const label = (value: T) => options.find((o) => o.value === value)?.label ?? String(value)
  const pick = (value: T, onChange: (value: T) => void, aria: string) => (
    <select
      aria-label={aria}
      value={String(value)}
      onChange={(e) => onChange(options.find((o) => String(o.value) === e.target.value)!.value)}
    >
      {options.map((o) => (
        <option key={String(o.value)} value={String(o.value)}>
          {o.label}
        </option>
      ))}
    </select>
  )
  const rest = names.filter((n) => !(n in draft.computers))
  const clean = () => ({
    default: draft.default,
    computers: Object.fromEntries(
      Object.entries(draft.computers).filter(([, v]) => v !== draft.default),
    ) as Record<string, T>,
  })
  return (
    <div className="access">
      <label>
        Every computer, including new ones
        {pick(
          draft.default,
          (v) => setDraft({ ...draft, default: v }),
          'Default for every computer',
        )}
      </label>
      {Object.entries(draft.computers).map(([name, value]) => (
        <div className="row" key={name}>
          <span>{name}</span>
          {pick(
            value,
            (v) => setDraft({ ...draft, computers: { ...draft.computers, [name]: v } }),
            `Setting for ${name}`,
          )}
          <Btn
            size="xs"
            onClick={() => {
              const { [name]: _, ...others } = draft.computers
              setDraft({ ...draft, computers: others })
            }}
          >
            Remove
          </Btn>
        </div>
      ))}
      {rest.length > 0 && (
        <div className="row">
          <select aria-label="Computer" value={adding} onChange={(e) => setAdding(e.target.value)}>
            <option value="">Add an exception for…</option>
            {rest.map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
          <Btn
            size="xs"
            disabled={!adding}
            onClick={() => {
              const other = options.find((o) => o.value !== draft.default)!.value
              setDraft({ ...draft, computers: { ...draft.computers, [adding]: other } })
              setAdding('')
            }}
          >
            Add
          </Btn>
        </div>
      )}
      <small>
        {Object.keys(clean().computers).length
          ? `${label(draft.default)} everywhere except ${Object.entries(clean().computers)
              .map(([n, v]) => `${n} (${label(v)})`)
              .join(', ')}.`
          : `${label(draft.default)} on every computer.`}
      </small>
      <div className="row">
        <Btn variant="primary" onClick={() => onSave(clean())}>
          Save access & push
        </Btn>
        {onReset && <Btn onClick={onReset}>{resetLabel ?? 'Use default'}</Btn>}
      </div>
    </div>
  )
}

/** One-line summary of a rule for lists. */
export function describe<T>(rule: Rule<T> | undefined, label: (value: T) => string) {
  if (!rule) return null
  const except = Object.entries(rule.computers)
  return except.length
    ? `${label(rule.default)}, except ${except.map(([n, v]) => `${n}: ${label(v)}`).join(', ')}`
    : `${label(rule.default)} everywhere`
}
