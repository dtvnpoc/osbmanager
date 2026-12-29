import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import { Checkbox } from '@chakra-ui/react'
import { LuSearch, LuX } from 'react-icons/lu'
import { isTouchDevice } from './format'

/**
 * A Chakra checkbox with its label; the one checkbox used across the UI.
 * `children` is the label (any inline content).
 */
export function Check({
  checked,
  onChange,
  disabled,
  title,
  className,
  children,
}: {
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
  title?: string
  className?: string
  children?: ReactNode
}) {
  return (
    <Checkbox.Root
      className={'osb-checkbox' + (className ? ` ${className}` : '')}
      size="sm"
      colorPalette="gray"
      checked={checked}
      disabled={disabled}
      title={title}
      onCheckedChange={(d) => onChange(d.checked === true)}
    >
      <Checkbox.HiddenInput />
      <Checkbox.Control />
      {children !== undefined ? <Checkbox.Label>{children}</Checkbox.Label> : null}
    </Checkbox.Root>
  )
}

/* ---------- icons (Lucide line icons through react-icons) ---------- */

export const ICON = { size: 16, className: 'osb-ico' }
export const ICON_SMALL = { size: 14, className: 'osb-ico' }

/* ---------- buttons ---------- */

type ButtonVariant = 'primary' | 'ghost' | 'outline' | 'danger'

type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant
  size?: 'xs' | 'sm'
  icon?: ReactNode
  loading?: boolean
  collapseLabel?: boolean
}

/** One button for the whole UI, so every state has an explicit OpenCode-style color. */
export function Btn({
  variant = 'ghost',
  size = 'sm',
  icon,
  loading,
  collapseLabel,
  className,
  disabled,
  type = 'button',
  children,
  ...rest
}: BtnProps) {
  const classes = [
    'osb-btn',
    `osb-btn-${variant}`,
    size === 'xs' ? 'osb-btn-xs' : '',
    collapseLabel ? 'osb-btn-collapse' : '',
    loading ? 'osb-btn-loading' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <button type={type} className={classes} disabled={disabled || loading} {...rest}>
      {loading ? <Spinner /> : icon}
      {children !== undefined && children !== null ? (
        <span className="osb-btn-label">{children}</span>
      ) : null}
    </button>
  )
}

export function IconBtn({
  label,
  active,
  onClick,
  className,
  children,
}: {
  label: string
  active?: boolean
  onClick: () => void
  className?: string
  children: ReactNode
}) {
  return (
    <button
      type="button"
      className={'osb-iconbtn' + (active ? ' is-active' : '') + (className ? ' ' + className : '')}
      title={label}
      aria-label={label}
      onClick={onClick}
    >
      {children}
    </button>
  )
}

/** Two-step inline confirmation: first click arms, second click confirms. */
export function ConfirmButton({
  label,
  confirmLabel,
  onConfirm,
  disabled,
  tone = 'danger',
}: {
  label: string
  confirmLabel: string
  onConfirm: () => void
  disabled?: boolean
  tone?: 'danger' | 'primary'
}) {
  const [armed, setArmed] = useState(false)

  if (!armed) {
    return (
      <Btn size="xs" variant="outline" disabled={disabled} onClick={() => setArmed(true)}>
        {label}
      </Btn>
    )
  }

  return (
    <span className="osb-confirm">
      <Btn
        size="xs"
        variant={tone}
        disabled={disabled}
        onClick={() => {
          setArmed(false)
          onConfirm()
        }}
      >
        {confirmLabel}
      </Btn>
      <Btn size="xs" variant="ghost" onClick={() => setArmed(false)}>
        Cancel
      </Btn>
    </span>
  )
}

/* ---------- small display pieces ---------- */

export function Spinner() {
  return <span className="osb-spin" aria-hidden />
}

export function Notice({
  tone,
  title,
  fade,
  onClose,
  children,
}: {
  tone: 'error' | 'success' | 'warning' | 'info'
  title?: string
  /** Fades out on its own. Only for passing confirmations such as "Prompt sent". */
  fade?: boolean
  /** Shows a close button. */
  onClose?: () => void
  children: ReactNode
}) {
  return (
    <div
      className={
        'osb-notice osb-notice-' +
        tone +
        (fade ? ' osb-notice-fade' : '') +
        (onClose ? ' has-close' : '')
      }
      role={tone === 'error' ? 'alert' : 'status'}
    >
      {title ? <strong>{title}</strong> : null}
      <span>{children}</span>
      {onClose ? (
        <button
          type="button"
          className="osb-notice-close"
          aria-label="Dismiss"
          title="Dismiss"
          onClick={onClose}
        >
          <LuX size={14} aria-hidden />
        </button>
      ) : null}
    </div>
  )
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="osb-empty">{children}</div>
}

export function StatusDot({ on }: { on: boolean }) {
  return <span className={on ? 'osb-dot osb-dot-on' : 'osb-dot'} aria-hidden />
}

export function Count({ value, tone = 'neutral' }: { value: number; tone?: 'neutral' | 'alert' }) {
  return <span className={'osb-count osb-count-' + tone}>{value}</span>
}

export function Tag({
  tone = 'neutral',
  children,
}: {
  tone?: 'neutral' | 'ok' | 'bad' | 'warn'
  children: ReactNode
}) {
  return <span className={'osb-tag osb-tag-' + tone}>{children}</span>
}

export function Page({
  title,
  hint,
  children,
}: {
  title: string
  hint?: ReactNode
  children: ReactNode
}) {
  return (
    <div className="osb-scroll">
      <div className="osb-page">
        <header className="osb-page-head">
          <h1>{title}</h1>
          {hint ? <p>{hint}</p> : null}
        </header>
        {children}
      </div>
    </div>
  )
}

export function Block({
  id,
  title,
  hint,
  children,
}: {
  id?: string
  title: string
  hint?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="osb-block" id={id}>
      <div className="osb-block-head">
        <h2>{title}</h2>
        {hint ? <p>{hint}</p> : null}
      </div>
      {children}
    </section>
  )
}

/* ---------- popups: popover on desktop, sheet on mobile ---------- */

/** The part of the viewport where `el` can still be seen: clipped by scrolling/clipping ancestors and sticky headers. */
function visibleBox(el: HTMLElement) {
  let top = 0
  let bottom = window.innerHeight
  for (let node = el.parentElement; node && node !== document.body; node = node.parentElement) {
    const style = getComputedStyle(node)
    if (/(auto|scroll|hidden|clip)/.test(style.overflowY)) {
      const rect = node.getBoundingClientRect()
      top = Math.max(top, rect.top)
      bottom = Math.min(bottom, rect.bottom)
    }
  }
  // Fixed/sticky bars at the top (app header, page header) cover whatever is under them.
  const x = el.getBoundingClientRect().left + 8
  for (const bar of document.elementsFromPoint(x, top + 1)) {
    if (!(bar instanceof HTMLElement) || bar.contains(el)) continue
    // A popup's own backdrop (fixed, full screen) or the popup itself is not a bar:
    // counting it made every composer picker think there was no room above.
    if (bar.closest('.osb-pop, .osb-pop-backdrop')) continue
    const position = getComputedStyle(bar).position
    if (position !== 'fixed' && position !== 'sticky') continue
    const rect = bar.getBoundingClientRect()
    if (rect.height >= window.innerHeight / 2) continue
    top = Math.max(top, rect.bottom)
  }
  return { top, bottom }
}

export type PopupPlacement = 'above' | 'center' | 'dropdown'

export function Popup({
  placement,
  title,
  onClose,
  className,
  children,
}: {
  placement: PopupPlacement
  title?: string
  onClose: () => void
  className?: string
  children: ReactNode
}) {
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  // A popover anchored to the composer must fit in what's visible: cap it to the room
  // above, or open downwards when there's more room there (composer high on the page).
  const ref = useRef<HTMLDivElement>(null)
  const [fit, setFit] = useState<{ below: boolean; max: number } | null>(null)
  useLayoutEffect(() => {
    if (placement !== 'above') return
    const measure = () => {
      const el = ref.current
      const anchor = el?.offsetParent as HTMLElement | null
      if (!el || !anchor || window.innerWidth <= 768) {
        setFit(null)
        return
      }
      const { top: limitTop, bottom: limitBottom } = visibleBox(anchor)
      const box = anchor.getBoundingClientRect()
      const above = box.top - limitTop - 12
      const below = limitBottom - box.bottom - 12
      const wanted = Math.min(420, window.innerHeight * 0.6)
      // Open downwards only when there really is more room there (composer high on the page).
      const flip = above < Math.min(wanted, 240) && below > above && below >= 200
      const max = Math.max(120, Math.min(wanted, flip ? below : above))
      setFit((old) => (old && old.below === flip && old.max === max ? old : { below: flip, max }))
    }
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [placement])

  return (
    <>
      <div className={'osb-pop-backdrop osb-pop-backdrop-' + placement} onMouseDown={onClose} />
      <div
        ref={ref}
        className={
          'osb-pop osb-pop-' +
          placement +
          (fit?.below ? ' is-below' : '') +
          (className ? ' ' + className : '')
        }
        style={fit ? { maxHeight: fit.max } : undefined}
        role="dialog"
        aria-label={title}
      >
        {title ? (
          <div className="osb-pop-head">
            <span>{title}</span>
            <button type="button" className="osb-pop-close" aria-label="Close" onClick={onClose}>
              <LuX {...ICON_SMALL} />
            </button>
          </div>
        ) : null}
        {children}
      </div>
    </>
  )
}

/* ---------- option list shared by the slash menu, pickers and the palette ---------- */

export type PickItem = {
  id: string
  /** Plain text used for searching. */
  label: string
  title?: ReactNode
  description?: string
  right?: ReactNode
  icon?: ReactNode
  group?: string
  active?: boolean
  disabled?: boolean
  onSelect: () => void
}

export function OptionList({
  items,
  index,
  onHover,
  onPick,
  empty = 'No results',
}: {
  items: PickItem[]
  index: number
  onHover: (index: number) => void
  onPick: (item: PickItem) => void
  empty?: string
}) {
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const row = ref.current?.querySelector<HTMLElement>(`[data-index="${index}"]`)
    row?.scrollIntoView({ block: 'nearest' })
  }, [index])

  if (items.length === 0) {
    return <div className="osb-opt-empty">{empty}</div>
  }

  let lastGroup: string | undefined

  return (
    <div className="osb-opts" role="listbox" ref={ref}>
      {items.map((item, i) => {
        const header =
          item.group && item.group !== lastGroup ? (
            <div className="osb-opt-group">{item.group}</div>
          ) : null
        lastGroup = item.group

        const classes = [
          'osb-opt',
          i === index ? 'is-hover' : '',
          item.active ? 'is-active' : '',
          item.disabled ? 'is-disabled' : '',
        ]
          .filter(Boolean)
          .join(' ')

        return (
          <Fragment key={item.id}>
            {header}
            <div
              role="option"
              aria-selected={i === index}
              aria-disabled={item.disabled || undefined}
              data-index={i}
              className={classes}
              onMouseMove={() => onHover(i)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onPick(item)}
            >
              {item.icon}
              <span className="osb-opt-title">{item.title ?? item.label}</span>
              {item.description ? <span className="osb-opt-desc">{item.description}</span> : null}
              {item.right ? <span className="osb-opt-right">{item.right}</span> : null}
            </div>
          </Fragment>
        )
      })}
    </div>
  )
}

function matches(item: PickItem, needle: string) {
  return (
    item.label.toLowerCase().includes(needle) ||
    (item.description ?? '').toLowerCase().includes(needle) ||
    (item.group ?? '').toLowerCase().includes(needle)
  )
}

/** A searchable list in a popup. Arrow keys move, Enter picks, Esc closes. */
export function Picker({
  title,
  placement,
  items,
  searchable = true,
  placeholder = 'Search…',
  empty,
  className,
  footer,
  onClose,
}: {
  title: string
  placement: PopupPlacement
  items: PickItem[]
  searchable?: boolean
  placeholder?: string
  empty?: string
  className?: string
  /** Shown under the list (the model picker's variant bar). */
  footer?: ReactNode
  onClose: () => void
}) {
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(() =>
    Math.max(
      0,
      items.findIndex((item) => item.active),
    ),
  )
  const listRef = useRef<HTMLDivElement>(null)

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return needle ? items.filter((item) => matches(item, needle)) : items
  }, [items, query])

  useEffect(() => {
    if (query) setIndex(0)
  }, [query])

  useEffect(() => {
    if (!searchable) listRef.current?.focus()
  }, [searchable])

  const pick = (item: PickItem | undefined) => {
    if (!item || item.disabled) return
    item.onSelect()
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setIndex((current) => Math.min(filtered.length - 1, current + 1))
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setIndex((current) => Math.max(0, current - 1))
    } else if (event.key === 'Enter') {
      event.preventDefault()
      pick(filtered[index])
    }
  }

  return (
    <Popup placement={placement} title={title} onClose={onClose} className={className}>
      <div className="osb-picker" ref={listRef} tabIndex={-1} onKeyDown={onKeyDown}>
        {searchable ? (
          <label className="osb-pop-search">
            <LuSearch {...ICON_SMALL} />
            <input
              autoFocus={!isTouchDevice()}
              placeholder={placeholder}
              aria-label={placeholder}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
        ) : null}
        <OptionList
          items={filtered}
          index={Math.min(index, Math.max(0, filtered.length - 1))}
          onHover={setIndex}
          onPick={pick}
          empty={empty}
        />
        {footer}
      </div>
    </Popup>
  )
}

/* ---------- loading placeholders ---------- */

/** Grey rows with a soft shimmer, shown while a list loads for the first time. */
export function SkeletonRows({
  count = 5,
  variant = 'row',
  label = 'Loading',
}: {
  count?: number
  /** `row`: session rows; `side`: sidebar items; `bubble`: transcript messages. */
  variant?: 'row' | 'side' | 'bubble'
  label?: string
}) {
  return (
    <div className={'osb-skel osb-skel-' + variant} role="status" aria-label={label}>
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="osb-skel-item" style={{ ['--i' as string]: i }}>
          {variant === 'bubble' ? (
            <span
              className="osb-skel-bar"
              style={{ width: `${[62, 88, 40, 76, 54, 70][i % 6]}%` }}
            />
          ) : (
            <>
              <span className="osb-skel-dot" />
              <span
                className="osb-skel-bar"
                style={{ width: `${[58, 72, 46, 64, 52, 68][i % 6]}%` }}
              />
              {variant === 'row' ? <span className="osb-skel-bar osb-skel-time" /> : null}
            </>
          )}
        </div>
      ))}
    </div>
  )
}

/** Inline "Couldn't load …" with a Retry button. */
export function LoadFailed({
  what,
  error,
  onRetry,
  compact,
}: {
  what: string
  error?: string
  onRetry?: () => void
  compact?: boolean
}) {
  return (
    <div className={'osb-load-failed' + (compact ? ' is-compact' : '')} role="alert">
      <span className="osb-load-failed-text">
        <strong>Couldn’t load {what}</strong>
        {error ? <small>{error}</small> : null}
      </span>
      {onRetry ? (
        <Btn size="xs" variant="outline" onClick={onRetry}>
          Retry
        </Btn>
      ) : null}
    </div>
  )
}
