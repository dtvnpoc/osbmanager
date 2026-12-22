import { useState } from 'react'
import type { FormAnswer, FormField, FormValue, PendingForm } from './types'
import { Btn } from './ui'

function initialValue(field: FormField): FormValue | undefined {
  if (field.default !== undefined) return field.default
  if (field.type === 'boolean') return false
  if (field.type === 'multiselect') return []
  if (field.type === 'string' && field.options?.length && field.required) {
    return field.options[0].value
  }
  return undefined
}

function initialAnswer(form: PendingForm): Record<string, FormValue | undefined> {
  const answer: Record<string, FormValue | undefined> = {}
  for (const field of form.fields) {
    answer[field.key] = initialValue(field)
  }
  return answer
}

function isEmpty(value: FormValue | undefined) {
  if (value === undefined || value === '') return true
  if (Array.isArray(value)) return value.length === 0
  return false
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
  const id = `form-${field.key}`

  if (field.type === 'external') {
    return (
      <p className="osb-form-note">
        {field.description || 'This step happens outside the manager. Finish it in OpenCode.'}
      </p>
    )
  }

  if (field.type === 'boolean') {
    return (
      <label className="osb-switch">
        <input
          id={id}
          type="checkbox"
          role="switch"
          checked={value === true}
          onChange={(event) => onChange(event.target.checked)}
        />
        <span className="osb-switch-track" aria-hidden />
        <span>{value === true ? 'On' : 'Off'}</span>
      </label>
    )
  }

  if (field.type === 'multiselect') {
    const selected = Array.isArray(value) ? value : []
    return (
      <div className="osb-form-options">
        {(field.options ?? []).map((option) => {
          const checked = selected.includes(option.value)
          return (
            <label key={option.value} className="osb-form-option">
              <input
                type="checkbox"
                checked={checked}
                onChange={() =>
                  onChange(
                    checked
                      ? selected.filter((item) => item !== option.value)
                      : [...selected, option.value],
                  )
                }
              />
              <span>
                {option.label}
                {option.description ? (
                  <small className="osb-muted"> {option.description}</small>
                ) : null}
              </span>
            </label>
          )
        })}
      </div>
    )
  }

  if (field.type === 'string' && field.options?.length) {
    return (
      <select
        id={id}
        className="osb-input"
        value={typeof value === 'string' ? value : ''}
        onChange={(event) => onChange(event.target.value === '' ? undefined : event.target.value)}
      >
        {!field.required ? <option value="">—</option> : null}
        {field.options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    )
  }

  if (field.type === 'number' || field.type === 'integer') {
    return (
      <input
        id={id}
        className="osb-input"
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
    <input
      id={id}
      className="osb-input"
      type="text"
      placeholder={field.placeholder}
      value={typeof value === 'string' ? value : ''}
      onChange={(event) => onChange(event.target.value === '' ? undefined : event.target.value)}
    />
  )
}

/** A question the agent asked. Shown above the composer, like a permission card. */
export function FormCard({
  form,
  busy,
  onReply,
  onCancel,
}: {
  form: PendingForm
  busy: boolean
  onReply: (answer: FormAnswer) => void
  onCancel: () => void
}) {
  const [answer, setAnswer] = useState(() => initialAnswer(form))

  const missing = form.fields.some(
    (field) => field.required && field.type !== 'external' && isEmpty(answer[field.key]),
  )

  const submit = () => {
    const out: FormAnswer = {}
    for (const field of form.fields) {
      const value = answer[field.key]
      if (field.type === 'external' || value === undefined || value === '') continue
      out[field.key] = value
    }
    onReply(out)
  }

  return (
    <form
      className="osb-form"
      onSubmit={(event) => {
        event.preventDefault()
        if (!missing && !busy) submit()
      }}
    >
      <div className="osb-form-title">{form.title || 'The agent has a question'}</div>

      {form.fields.map((field) => (
        <div key={field.key} className="osb-form-field">
          {field.title || field.type !== 'boolean' ? (
            <label className="osb-form-label" htmlFor={`form-${field.key}`}>
              {field.title || field.key}
              {field.required ? <span className="osb-form-req"> *</span> : null}
            </label>
          ) : null}
          {field.description && field.type !== 'external' ? (
            <div className="osb-form-desc">{field.description}</div>
          ) : null}
          <FieldInput
            field={field}
            value={answer[field.key]}
            onChange={(value) => setAnswer((current) => ({ ...current, [field.key]: value }))}
          />
        </div>
      ))}

      <div className="osb-form-actions">
        <Btn type="submit" size="xs" variant="primary" disabled={missing || busy}>
          Submit
        </Btn>
        <Btn size="xs" variant="outline" disabled={busy} onClick={onCancel}>
          Dismiss
        </Btn>
      </div>
    </form>
  )
}
