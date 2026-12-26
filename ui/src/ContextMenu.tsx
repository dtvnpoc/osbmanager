import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import './context-menu.css'

export type MenuItem =
  | {
      id: string
      label: string
      icon?: ReactNode
      danger?: boolean
      disabled?: boolean
      /** Shown faint on the right, e.g. the current value. */
      hint?: string
      onSelect: () => void
    }
  | { id: string; separator: true }

type Open = { x: number; y: number; title?: string; items: MenuItem[] }

const LONG_PRESS_MS = 480
const MOVE_TOLERANCE = 10

/**
 * Right-click (desktop) or press-and-hold (touch) menu. `bind(items)` returns props for the
 * element that opens it; the menu renders into `document.body` at the pointer and stays on
 * screen. Esc, a click outside, scrolling or resizing closes it; arrow keys move.
 */
export function useContextMenu() {
  const [open, setOpen] = useState<Open | null>(null)
  const close = useCallback(() => setOpen(null), [])
  const press = useRef<{ timer: number; x: number; y: number; fired: boolean } | null>(null)

  const show = useCallback((x: number, y: number, items: MenuItem[], title?: string) => {
    if (items.some((item) => !('separator' in item))) setOpen({ x, y, items, title })
  }, [])

  const bind = useCallback(
    (items: () => MenuItem[], title?: string) => ({
      onContextMenu: (event: React.MouseEvent) => {
        event.preventDefault()
        event.stopPropagation()
        show(event.clientX, event.clientY, items(), title)
      },
      onTouchStart: (event: React.TouchEvent) => {
        const touch = event.touches[0]
        if (!touch || event.touches.length > 1) return
        const at = { x: touch.clientX, y: touch.clientY }
        const timer = window.setTimeout(() => {
          if (!press.current) return
          press.current.fired = true
          navigator.vibrate?.(12)
          show(at.x, at.y, items(), title)
        }, LONG_PRESS_MS)
        press.current = { timer, ...at, fired: false }
      },
      onTouchMove: (event: React.TouchEvent) => {
        const touch = event.touches[0]
        const p = press.current
        if (!p || !touch) return
        if (Math.abs(touch.clientX - p.x) > MOVE_TOLERANCE || Math.abs(touch.clientY - p.y) > MOVE_TOLERANCE) {
          window.clearTimeout(p.timer)
          press.current = null
        }
      },
      onTouchEnd: (event: React.TouchEvent) => {
        const p = press.current
        press.current = null
        if (!p) return
        window.clearTimeout(p.timer)
        // A long press opened the menu: the finger lifting is not a tap on the row.
        if (p.fired) event.preventDefault()
      },
      onTouchCancel: () => {
        if (press.current) window.clearTimeout(press.current.timer)
        press.current = null
      },
      // Keyboard: Shift+F10 or the context-menu key, from the focused row.
      onKeyDown: (event: React.KeyboardEvent) => {
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          event.preventDefault()
          const r = (event.currentTarget as HTMLElement).getBoundingClientRect()
          show(r.left + 16, r.bottom - 4, items(), title)
        }
      },
    }),
    [show],
  )

  const menu = open ? <Menu {...open} onClose={close} /> : null
  return { bind, menu, close, show }
}

function Menu({ x, y, title, items, onClose }: Open & { onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ left: x, top: y })

  // Keep the whole menu on screen: flip left/up when it would overflow.
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const { width, height } = el.getBoundingClientRect()
    const pad = 6
    const left = x + width + pad > window.innerWidth ? Math.max(pad, x - width) : x
    const top = y + height + pad > window.innerHeight ? Math.max(pad, y - height) : y
    setPos({ left, top })
    el.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')?.focus()
  }, [x, y])

  useEffect(() => {
    const onDown = (event: Event) => {
      if (!ref.current?.contains(event.target as Node)) onClose()
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('touchstart', onDown, true)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('resize', onClose)
    window.addEventListener('blur', onClose)
    document.addEventListener('scroll', onClose, true)
    return () => {
      window.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('touchstart', onDown, true)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('resize', onClose)
      window.removeEventListener('blur', onClose)
      document.removeEventListener('scroll', onClose, true)
    }
  }, [onClose])

  const move = (event: React.KeyboardEvent) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return
    event.preventDefault()
    const all = [...(ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])') ?? [])]
    const i = all.indexOf(document.activeElement as HTMLElement)
    const next =
      event.key === 'Home' ? 0 : event.key === 'End' ? all.length - 1 : event.key === 'ArrowDown' ? (i + 1) % all.length : (i - 1 + all.length) % all.length
    all[next]?.focus()
  }

  return createPortal(
    <div
      ref={ref}
      className="osb-cmenu"
      role="menu"
      aria-label={title ?? 'Actions'}
      style={{ left: pos.left, top: pos.top }}
      onKeyDown={move}
      onContextMenu={(event) => event.preventDefault()}
    >
      {title ? <div className="osb-cmenu-title osb-ellipsis">{title}</div> : null}
      {items.map((item) =>
        'separator' in item ? (
          <div key={item.id} className="osb-cmenu-sep" role="separator" />
        ) : (
          <button
            key={item.id}
            type="button"
            role="menuitem"
            className={'osb-cmenu-item' + (item.danger ? ' is-danger' : '')}
            aria-disabled={item.disabled || undefined}
            disabled={item.disabled}
            onClick={() => {
              onClose()
              item.onSelect()
            }}
          >
            <span className="osb-cmenu-icon">{item.icon}</span>
            <span className="osb-cmenu-label osb-ellipsis">{item.label}</span>
            {item.hint ? <span className="osb-cmenu-hint osb-ellipsis">{item.hint}</span> : null}
          </button>
        ),
      )}
    </div>,
    document.body,
  )
}
