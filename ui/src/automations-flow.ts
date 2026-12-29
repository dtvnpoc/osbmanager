import { useEffect, useRef, useState, type PointerEvent } from 'react'

export const MAX_STEPS = 40
export const MAX_DEPTH = 4
export const VARIABLE_TYPE = 'application/x-osb-automation-variable'
export type TextField = HTMLInputElement | HTMLTextAreaElement

type Marker = { kind: string }
export const isMarker = ({ kind }: Marker) => kind === 'if' || kind === 'else' || kind === 'end'

export function inspectBlocks(steps: readonly Marker[]) {
  const open: { start: number; otherwise?: number }[] = []
  const blocks = new Map<number, { end: number; otherwise?: number }>()
  let error = ''
  steps.forEach(({ kind }, i) => {
    const current = open.at(-1)
    if (kind === 'if') {
      if (open.length >= MAX_DEPTH) error ||= `If blocks nest at most ${MAX_DEPTH} levels deep.`
      open.push({ start: i })
    } else if (kind === 'else') {
      if (!current) error ||= `Step ${i + 1}: Else needs a matching If.`
      else if (current.otherwise !== undefined) error ||= `Step ${i + 1}: An If block can have only one Else.`
      else current.otherwise = i
    } else if (kind === 'end') {
      if (!current) error ||= `Step ${i + 1}: End if needs a matching If.`
      else {
        open.pop()
        blocks.set(current.start, { end: i, otherwise: current.otherwise })
      }
    }
  })
  if (open.length) error ||= 'Close every If block with an End if.'
  return { blocks, error }
}

export function moveRange<T>(steps: readonly T[], start: number, end: number, to: number) {
  if (to < 0 || to > steps.length || (to >= start && to <= end + 1)) return null
  const next = [...steps]
  const items = next.splice(start, end - start + 1)
  next.splice(to > end ? to - items.length : to, 0, ...items)
  return next
}

type Drag = { pointer: number; source: number; x: number; y: number; started: boolean; capture: HTMLElement; scroll: HTMLElement | null }
type Landing = { source: number; to: number | null }

export function useFlowDrag(move: (source: number, to: number) => void, canMove: (source: number, to: number) => boolean) {
  const [landing, setLanding] = useState<Landing | null>(null)
  const drag = useRef<Drag | null>(null)
  const animation = useRef(0)
  const flow = useRef<HTMLDivElement>(null)
  const actions = useRef({ move, canMove })
  actions.current = { move, canMove }

  function target(state: Drag) {
    const entry = document.elementFromPoint(state.x, state.y)?.closest<HTMLElement>('[data-au-drop], [data-au-sort-header]')
    if (!entry || !flow.current?.contains(entry)) return null
    const rect = entry.getBoundingClientRect()
    const slot = entry.dataset.auDrop ?? (state.y < rect.top + rect.height / 2 ? entry.dataset.auSortHeader : entry.dataset.auAfter)
    const to = Number(slot)
    return Number.isInteger(to) && actions.current.canMove(state.source, to) ? to : null
  }

  function frame() {
    const state = drag.current
    if (!state?.started) return
    const rect = state.scroll?.getBoundingClientRect()
    const top = Math.max(0, rect?.top ?? 0)
    const bottom = Math.min(window.innerHeight, rect?.bottom ?? window.innerHeight)
    const speed = state.y < top + 64 ? -Math.min(19, (top + 64 - state.y) / 3)
      : state.y > bottom - 84 ? Math.min(19, (state.y - bottom + 84) / 3) : 0
    if (speed) {
      if (state.scroll) state.scroll.scrollTop += speed
      else window.scrollBy(0, speed)
    }
    const to = target(state)
    setLanding((previous) => previous?.source === state.source && previous.to === to ? previous : { source: state.source, to })
    animation.current = requestAnimationFrame(frame)
  }

  function stop() {
    const state = drag.current
    drag.current = null
    cancelAnimationFrame(animation.current)
    setLanding(null)
    if (state?.capture.hasPointerCapture(state.pointer)) state.capture.releasePointerCapture(state.pointer)
  }

  useEffect(() => () => cancelAnimationFrame(animation.current), [])

  return {
    flow,
    landing,
    handle: (source: number) => ({
      onPointerDown(e: PointerEvent<HTMLSpanElement>) {
        if (!e.isPrimary || e.button !== 0 || drag.current) return
        e.preventDefault()
        let scroll = flow.current?.parentElement ?? null
        while (scroll && !(scroll.scrollHeight > scroll.clientHeight && /auto|scroll/.test(getComputedStyle(scroll).overflowY))) scroll = scroll.parentElement
        drag.current = { pointer: e.pointerId, source, x: e.clientX, y: e.clientY, started: false, capture: e.currentTarget, scroll }
        e.currentTarget.setPointerCapture(e.pointerId)
      },
      onPointerMove(e: PointerEvent<HTMLSpanElement>) {
        const state = drag.current
        if (state?.pointer !== e.pointerId) return
        if (!state.started && Math.hypot(state.x - e.clientX, state.y - e.clientY) < 5) return
        state.x = e.clientX
        state.y = e.clientY
        if (!state.started) {
          state.started = true
          frame()
        }
      },
      onPointerUp(e: PointerEvent<HTMLSpanElement>) {
        const state = drag.current
        if (state?.pointer !== e.pointerId) return
        state.x = e.clientX
        state.y = e.clientY
        const to = state.started ? target(state) : null
        stop()
        if (to !== null) actions.current.move(source, to)
      },
      onPointerCancel: stop,
      onLostPointerCapture: stop,
    }),
  }
}
