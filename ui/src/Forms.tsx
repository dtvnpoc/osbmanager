import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { LuCheck, LuChevronLeft, LuExternalLink } from 'react-icons/lu'
import type { FormAnswer, FormField, FormValue, PendingForm } from './types'
import { Btn, ICON_SMALL } from './ui'

/*
 * Questions from the agent, shown like OpenCode: one question at a time, each
 * option a clickable row (number keys pick), "Other" for a typed answer when
 * the field allows it, and a step counter when there are several.
 */

function initialValue(field: FormField): FormValue | undefined {
  if (field.default !== undefined) return field.default
  if (field.type === 'multiselect') return []
  return undefined
}

function isEmpty(value: FormValue | undefined) {
  if (value === undefined || value === '') return true
  if (Array.isArray(value)) return value.length === 0
  return false
}

type Choice = { value: string; label: string; description?: string }

function OptionRows({
  options,
  multi,
  selected,
  onToggle,
  custom,
  customText,
  onCustom,
}: {
  options: Choice[]
  multi: boolean
  selected: string[]
  onToggle: (value: string) => void
  custom: boolean
  customText: string
  onCustom: (text: string) => void
}) {
  const customOn = customText !== ''
  return (
    <div className="osb-q-options" role={multi ? 'group' : 'radiogroup'}>
      {options.map((option, index) => {
        const on = selected.includes(option.value)
        return (
          <button
            key={option.value}
            type="button"
            role={multi ? 'checkbox' : 'radio'}
            aria-checked={on}
            className={'osb-q-option' + (on ? ' is-on' : '')}
            onClick={() => onToggle(option.value)}
          >
            <span className="osb-q-key">{index + 1}</span>
            <span className="osb-q-body">
              <span className="osb-q-label">{option.label}</span>
              {option.description ? <span className="osb-q-desc">{option.description}</span> : null}
            </span>
            <span className={'osb-q-mark' + (multi ? ' is-box' : '')} aria-hidden>
              {on ? <LuCheck {...ICON_SMALL} /> : null}
            </span>
          </button>
        )
      })}
      {custom ? (
        <label className={'osb-q-option osb-q-other' + (customOn ? ' is-on' : '')}>
          <span className="osb-q-key">{options.length + 1}</span>
          <input
            className="osb-q-input"
            placeholder="Type your own answer"
            value={customText}
            onChange={(event) => onCustom(event.target.value)}
          />
        </label>
      ) : null}
    </div>
  )
}

function FieldInput({
  field,
  value,
  onChange,
}: {
  field: FormField
  value: FormValue | undefined
  onChange: (value: FormValue | undefined) => void
}) {
  const options = field.options ?? []
  const [customText, setCustomText] = useState(() =>
    typeof value === 'string' && options.length && !options.some((o) => o.value === value)
      ? value
      : '',
  )

  if (field.type === 'external') {
    const url = field.description?.match(/https?:\/\/\S+/)?.[0]
    return (
      <p className="osb-q-note">
        {field.description?.replace(url ?? '', '').trim() ||
          'This step happens outside the manager.'}
        {url ? (
          <a href={url} target="_blank" rel="noreferrer noopener" className="osb-q-link">
            Open <LuExternalLink {...ICON_SMALL} />
          </a>
        ) : null}
      </p>
    )
  }

  if (field.type === 'boolean') {
    const current = value === true ? 'yes' : value === false ? 'no' : ''
    return (
      <OptionRows
        options={[
          { value: 'yes', label: 'Yes' },
          { value: 'no', label: 'No' },
        ]}
        multi={false}
        selected={current ? [current] : []}
        onToggle={(v) => onChange(v === 'yes')}
        custom={false}
        customText=""
        onCustom={() => {}}
      />
    )
  }

  if (field.type === 'multiselect') {
    const selected = Array.isArray(value) ? value : []
    return (
      <OptionRows
        options={options}
        multi
        selected={selected}
        onToggle={(v) =>
          onChange(selected.includes(v) ? selected.filter((x) => x !== v) : [...selected, v])
        }
        custom={false}
        customText=""
        onCustom={() => {}}
      />
    )
  }

  if (field.type === 'string' && options.length) {
    const selected = typeof value === 'string' && !customText ? [value] : []
    return (
      <OptionRows
        options={options}
        multi={false}
        selected={selected}
        onToggle={(v) => {
          setCustomText('')
          onChange(selected[0] === v && !field.required ? undefined : v)
        }}
        custom={!!field.custom}
        customText={customText}
        onCustom={(text) => {
          setCustomText(text)
          onChange(text === '' ? undefined : text)
        }}
      />
    )
  }

  if (field.type === 'number' || field.type === 'integer') {
    return (
      <input
        id={`form-${field.key}`}
        className="osb-input osb-q-text"
        type="number"
        inputMode={field.type === 'integer' ? 'numeric' : 'decimal'}
        step={field.type === 'integer' ? 1 : 'any'}
        placeholder={field.placeholder}
        value={typeof value === 'number' ? String(value) : ''}
        onChange={(event) => {
          const raw = event.target.value
          if (raw === '') return onChange(undefined)
          const parsed = field.type === 'integer' ? Math.trunc(Number(raw)) : Number(raw)
          onChange(Number.isFinite(parsed) ? parsed : undefined)
        }}
      />
    )
  }

  return (
    <textarea
      id={`form-${field.key}`}
      className="osb-input osb-q-text"
      rows={2}
      placeholder={field.placeholder || 'Type your answer'}
      value={typeof value === 'string' ? value : ''}
      onChange={(event) => onChange(event.target.value === '' ? undefined : event.target.value)}
    />
  )
}

/** A question the agent asked. Shown above the composer, like a permission card. */
export function FormCard({
  form,
  busy,
  sending = false,
  onReply,
  onCancel,
}: {
  form: PendingForm
  busy: boolean
  /** The answer (or dismissal) is on its way: Submit spins. */
  sending?: boolean
  onReply: (answer: FormAnswer) => void
  onCancel: () => void
}) {
  const [answer, setAnswer] = useState<Record<string, FormValue | undefined>>(() =>
    Object.fromEntries(form.fields.map((f) => [f.key, initialValue(f)])),
  )
  const [step, setStep] = useState(0)
  const root = useRef<HTMLDivElement>(null)
  const fields = form.fields
  const field = fields[Math.min(step, fields.length - 1)]
  const last = step >= fields.length - 1
  const several = fields.length > 1

  const blocked = (f: FormField) => !!f.required && f.type !== 'external' && isEmpty(answer[f.key])
  const missing = fields.some(blocked)

  useEffect(() => {
    root.current?.focus({ preventScroll: true })
  }, [step])

  const submit = () => {
    const out: FormAnswer = {}
    for (const f of fields) {
      const value = answer[f.key]
      if (f.type === 'external' || value === undefined || value === '') continue
      out[f.key] = value
    }
    onReply(out)
  }

  const set = (value: FormValue | undefined) => {
    setAnswer((current) => ({ ...current, [field.key]: value }))
    // A single-choice pick on a multi-step form moves on, like OpenCode.
    const single =
      (field.type === 'boolean' || (field.type === 'string' && field.options?.length)) &&
      value !== undefined &&
      typeof value !== 'object'
    if (
      single &&
      several &&
      !last &&
      !(field.type === 'string' && field.custom && !field.options?.some((o) => o.value === value))
    )
      window.setTimeout(() => setStep((s) => s + 1), 120)
  }

  const next = () => {
    if (blocked(field) || busy) return
    if (last) {
      if (!missing) submit()
    } else setStep((s) => s + 1)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement
    const typing = target.tagName === 'INPUT' || target.tagName === 'TEXTAREA'
    if (event.key === 'Escape') {
      event.preventDefault()
      if (!busy) onCancel()
      return
    }
    if (event.key === 'Enter' && !event.shiftKey && (!typing || target.tagName === 'INPUT')) {
      event.preventDefault()
      next()
      return
    }
    if (typing) return
    const n = Number(event.key)
    const options =
      field.type === 'boolean' ? ['yes', 'no'] : (field.options ?? []).map((o) => o.value)
    if (n >= 1 && n <= options.length) {
      event.preventDefault()
      const pick = options[n - 1]
      if (field.type === 'boolean') set(pick === 'yes')
      else if (field.type === 'multiselect') {
        const sel = Array.isArray(answer[field.key]) ? (answer[field.key] as string[]) : []
        set(sel.includes(pick) ? sel.filter((x) => x !== pick) : [...sel, pick])
      } else set(pick)
    }
  }

  if (!field) return null
  // Untitled fields (OpenCode's Web Search choice) use their description as the heading.
  const heading = field.title || (field.type !== 'external' && field.description) || field.key
  const subline = field.description && field.type !== 'external' && field.description !== heading

  return (
    <div
      ref={root}
      className="osb-q"
      tabIndex={-1}
      role="group"
      aria-label={form.title || 'Question'}
      onKeyDown={onKeyDown}
    >
      <div className="osb-q-head">
        <span className="osb-q-tag">
          {several ? `Question ${step + 1} of ${fields.length}` : form.title || 'Question'}
        </span>
        {several && form.title && form.title !== field.title ? (
          <span className="osb-q-form osb-ellipsis">{form.title}</span>
        ) : null}
      </div>
      <div className="osb-q-title">
        {heading}
        {field.required ? <span className="osb-form-req"> *</span> : null}
      </div>
      {subline ? (
        <div className="osb-q-sub">{field.description}</div>
      ) : null}
      {field.type === 'multiselect' ? (
        <div className="osb-q-hint">Select all that apply</div>
      ) : null}

      <FieldInput key={field.key} field={field} value={answer[field.key]} onChange={set} />

      <div className="osb-q-actions">
        <Btn size="xs" variant="ghost" disabled={busy} onClick={onCancel}>
          Dismiss
        </Btn>
        <span className="osb-q-spacer" />
        {several && step > 0 ? (
          <Btn
            size="xs"
            variant="outline"
            icon={<LuChevronLeft {...ICON_SMALL} />}
            disabled={busy}
            onClick={() => setStep((s) => s - 1)}
          >
            Back
          </Btn>
        ) : null}
        <Btn
          size="xs"
          variant="primary"
          loading={sending}
          disabled={busy || blocked(field) || (last && missing)}
          onClick={next}
        >
          {sending ? 'Sending…' : last ? 'Submit' : 'Next'}
        </Btn>
      </div>
    </div>
  )
}
