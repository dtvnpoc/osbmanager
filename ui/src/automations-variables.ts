import { useRef, useState, type DragEvent, type FocusEvent } from 'react'
import { VARIABLE_TYPE, type TextField } from './automations-flow'

// The browser doesn't expose the character hit-test for form controls. Mirror the
// text with the same wrapping and scrolling, then ask the browser for its caret.
function dropOffset(field: TextField, x: number, y: number) {
  const doc = field.ownerDocument as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null
    caretRangeFromPoint?: (x: number, y: number) => Range | null
  }
  const box = field.getBoundingClientRect()
  const computed = getComputedStyle(field)
  const overlay = doc.createElement('div')
  const multiline = field instanceof HTMLTextAreaElement
  Object.assign(overlay.style, {
    position: 'fixed', inset: 'auto', top: `${box.top}px`, left: `${box.left}px`,
    width: `${field.clientWidth}px`, height: `${field.clientHeight}px`,
    margin: '0', boxSizing: 'border-box', overflow: 'hidden', zIndex: '2147483647',
    opacity: '0', whiteSpace: multiline ? 'pre-wrap' : 'pre', overflowWrap: multiline ? 'break-word' : 'normal',
    padding: computed.padding, font: computed.font, letterSpacing: computed.letterSpacing,
    wordSpacing: computed.wordSpacing, textIndent: computed.textIndent, textAlign: computed.textAlign,
    lineHeight: multiline ? computed.lineHeight : `${field.clientHeight}px`, tabSize: computed.tabSize,
    direction: computed.direction,
  })
  overlay.style.top = `${box.top + field.clientTop}px`
  overlay.style.left = `${box.left + field.clientLeft}px`
  const text = doc.createTextNode(field.value + '\u200b')
  overlay.append(text)
  doc.body.append(overlay)
  overlay.scrollLeft = field.scrollLeft
  overlay.scrollTop = field.scrollTop
  const hitX = Math.max(box.left + field.clientLeft + 1, Math.min(x, box.left + field.clientLeft + field.clientWidth - 1))
  const hitY = Math.max(box.top + field.clientTop + 1, Math.min(y, box.top + field.clientTop + field.clientHeight - 1))
  try {
    const caret = doc.caretPositionFromPoint?.(hitX, hitY)
    const range = caret ? null : doc.caretRangeFromPoint?.(hitX, hitY)
    if (caret?.offsetNode === text) return Math.min(field.value.length, caret.offset)
    if (range?.startContainer === text) return Math.min(field.value.length, range.startOffset)
    return field === doc.activeElement ? field.selectionStart ?? field.value.length : field.value.length
  } finally {
    overlay.remove()
  }
}

export function useVariables(isAvailable: (value: string, index: number) => boolean) {
  const current = useRef<{ field: TextField; update: (value: string) => void } | null>(null)
  const [active, setActive] = useState<{ index: number; label: string } | null>(null)
  const [dragging, setDragging] = useState('')
  const [announcement, setAnnouncement] = useState('')

  function remember(field: TextField, index: number, label: string, update: (value: string) => void) {
    current.current = { field, update }
    setActive((prev) => prev?.index === index && prev.label === label ? prev : { index, label })
  }

  function insert(field: TextField, update: (value: string) => void, value: string, start: number, end: number) {
    const next = field.value.slice(0, start) + value + field.value.slice(end)
    update(next)
    setAnnouncement(`Inserted ${value}.`)
    requestAnimationFrame(() => {
      if (!field.isConnected) return
      field.focus({ preventScroll: true })
      field.setSelectionRange(start + value.length, start + value.length)
    })
  }

  return {
    active,
    dragging,
    announcement,
    clear() {
      current.current = null
      setActive(null)
      setAnnouncement('')
    },
    tap(value: string) {
      const target = current.current
      if (!target?.field.isConnected || !active) {
        setAnnouncement('Choose a message, command, or condition field first.')
        return
      }
      if (!isAvailable(value, active.index)) return
      const { field, update } = target
      insert(field, update, value, field.selectionStart ?? field.value.length, field.selectionEnd ?? field.value.length)
    },
    chip(value: string) {
      return {
        draggable: true,
        onDragStart(e: DragEvent<HTMLButtonElement>) {
          e.dataTransfer.setData('text/plain', value)
          e.dataTransfer.setData(VARIABLE_TYPE, value)
          e.dataTransfer.effectAllowed = 'copy'
          setDragging(value)
        },
        onDragEnd() { setDragging('') },
      }
    },
    field(index: number, label: string, update: (value: string) => void) {
      return {
        'data-au-template': true,
        'data-au-accepts': dragging && isAvailable(dragging, index) ? 'true' : undefined,
        onFocus(e: FocusEvent<TextField>) { remember(e.currentTarget, index, label, update) },
        onBlur(e: FocusEvent<TextField>) { remember(e.currentTarget, index, label, update) },
        onDragOver(e: DragEvent<TextField>) {
          if (!e.dataTransfer.types.includes(VARIABLE_TYPE)) return
          e.preventDefault()
          e.dataTransfer.dropEffect = dragging && !isAvailable(dragging, index) ? 'none' : 'copy'
          if (e.dataTransfer.dropEffect === 'copy') e.currentTarget.dataset.auOver = 'true'
        },
        onDragLeave(e: DragEvent<TextField>) { delete e.currentTarget.dataset.auOver },
        onDrop(e: DragEvent<TextField>) {
          if (!e.dataTransfer.types.includes(VARIABLE_TYPE)) return
          e.preventDefault()
          delete e.currentTarget.dataset.auOver
          setDragging('')
          const value = e.dataTransfer.getData(VARIABLE_TYPE) || e.dataTransfer.getData('text/plain')
          if (!isAvailable(value, index)) return
          const field = e.currentTarget
          const at = dropOffset(field, e.clientX, e.clientY)
          remember(field, index, label, update)
          insert(field, update, value, at, at)
        },
      }
    },
  }
}

export type VariableField = ReturnType<typeof useVariables>['field']
