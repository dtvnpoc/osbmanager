/**
 * Live transcript. Delta events build an in-progress assistant message (a "draft")
 * that sits after the canonical messages until the next snapshot replaces it.
 *
 * Rules:
 * - A draft that started while the message did not exist in the last snapshot ("fresh")
 *   saw every delta, so it may overlay a still-pending snapshot of the same message.
 * - A draft for a message the snapshot already had cannot be aligned with it: the caller
 *   refetches once (`resync`), then later deltas are appended to that snapshot ("tail").
 * - When the run ends the caller refetches and the canonical message replaces the draft.
 */
import type { LiveEvent } from './live'
import type { Message, ToolCall } from './types'
import { backgroundFromMetadata, backgroundFromOutput } from './backgroundShell'

export type Draft = {
  id: string
  fresh: boolean
  done: boolean
  asked?: boolean
  /** Deltas continue a snapshot's text instead of replacing it. */
  tail?: boolean
  text: Record<number, string>
  reasoning: Record<number, string>
  tools: ToolCall[]
}

export type Drafts = Draft[]

const DRAFT_EVENTS = new Set([
  'session.text.delta',
  'session.reasoning.delta',
  'session.tool.input.started',
  'session.tool.called',
  'session.tool.progress',
  'session.tool.success',
  'session.tool.failed',
  'session.step.started',
])

export const isDraftEvent = (event: LiveEvent) => DRAFT_EVENTS.has(event.type)

function textOf(value: unknown, depth = 0): string {
  if (value == null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (depth > 3) return ''
  if (Array.isArray(value)) return value.map((item) => textOf(item, depth + 1)).filter(Boolean).join('\n')
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    for (const key of ['output', 'text', 'content', 'message', 'result', 'error']) {
      const text = textOf(record[key], depth + 1)
      if (text) return text
    }
    try {
      return JSON.stringify(value, null, 2).slice(0, 4000)
    } catch {
      return ''
    }
  }
  return ''
}

function toolTitle(data: Record<string, any>): string {
  if (typeof data.title === 'string' && data.title) return data.title
  const input = data.input
  if (input && typeof input === 'object') {
    for (const key of ['description', 'command', 'filePath', 'file_path', 'path', 'pattern', 'query', 'url', 'prompt']) {
      const value = (input as Record<string, unknown>)[key]
      if (typeof value === 'string' && value) return value.replace(/\s+/g, ' ').slice(0, 140)
    }
  }
  return ''
}

/** Scalar inputs only, like the plugin sends for finished tools. */
function toolInput(data: Record<string, any>): Record<string, string | number | boolean> | undefined {
  const input = data.input
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
  const out: Record<string, string | number | boolean> = {}
  for (const [key, value] of Object.entries(input as Record<string, unknown>).slice(0, 8)) {
    if (typeof value === 'string') out[key] = value.slice(0, 2000)
    else if (typeof value === 'number' || typeof value === 'boolean') out[key] = value
  }
  return Object.keys(out).length ? out : undefined
}

const joined = (parts: Record<number, string>) =>
  Object.keys(parts)
    .map(Number)
    .sort((a, b) => a - b)
    .map((key) => parts[key])
    .join('')

/** Applies a batch of events. `known` are message ids already in the last snapshot. */
export function applyDraftEvents(
  drafts: Drafts,
  events: LiveEvent[],
  known: ReadonlySet<string>,
): { drafts: Drafts; resync: boolean } {
  let next = drafts
  let resync = false
  let copied = false

  const own = () => {
    if (!copied) {
      next = next.map((draft) => ({
        ...draft,
        text: { ...draft.text },
        reasoning: { ...draft.reasoning },
        tools: draft.tools.map((tool) => ({ ...tool })),
      }))
      copied = true
    }
  }

  const get = (id: string): Draft => {
    let draft = next.find((item) => item.id === id)
    if (!draft) {
      own()
      draft = { id, fresh: !known.has(id), done: false, text: {}, reasoning: {}, tools: [] }
      next.push(draft)
    }
    // Started before the last snapshot: deltas cannot be aligned, ask for one refetch.
    if (!draft.fresh && !draft.asked) {
      draft.asked = true
      resync = true
    }
    return draft
  }

  for (const event of events) {
    const data = event.data ?? {}
    const id = typeof data.assistantMessageID === 'string' ? data.assistantMessageID : ''
    if (!id || !DRAFT_EVENTS.has(event.type)) continue
    own()
    const draft = get(id)
    switch (event.type) {
      case 'session.text.delta': {
        const ordinal = Number(data.ordinal ?? 0)
        draft.text[ordinal] = (draft.text[ordinal] ?? '') + String(data.delta ?? '')
        break
      }
      case 'session.reasoning.delta': {
        const ordinal = Number(data.ordinal ?? 0)
        draft.reasoning[ordinal] = (draft.reasoning[ordinal] ?? '') + String(data.delta ?? '')
        break
      }
      // OpenCode names the tool only here; `called` carries the input.
      case 'session.tool.input.started': {
        const toolId = String(data.id ?? '')
        if (!toolId || typeof data.name !== 'string') break
        const existing = draft.tools.find((tool) => tool.id === toolId)
        if (existing) existing.name = data.name
        else draft.tools.push({ id: toolId, name: data.name, title: '', status: 'streaming', output: '' })
        break
      }
      case 'session.tool.called': {
        const toolId = String(data.id ?? '')
        if (!toolId) break
        const existing = draft.tools.find((tool) => tool.id === toolId)
        const patch = {
          name: String(data.name ?? existing?.name ?? 'tool'),
          title: toolTitle(data) || existing?.title || '',
          status: 'running' as const,
          ...(toolInput(data) ? { input: toolInput(data) } : {}),
        }
        if (existing) Object.assign(existing, patch)
        else draft.tools.push({ id: toolId, output: '', ...patch })
        break
      }
      case 'session.tool.progress':
      case 'session.tool.success':
      case 'session.tool.failed': {
        const toolId = String(data.id ?? '')
        if (!toolId) break
        let tool = draft.tools.find((item) => item.id === toolId)
        if (!tool) {
          tool = { id: toolId, name: String(data.name ?? 'tool'), status: 'running', title: '', output: '' }
          draft.tools.push(tool)
        }
        const title = toolTitle(data)
        if (title) tool.title = title
        const input = toolInput(data)
        if (input) tool.input = input
        if (event.type === 'session.tool.progress') {
          const text = textOf(data.output ?? data.text ?? data.delta)
          if (text) tool.output = text
          tool.status = 'running'
        } else if (event.type === 'session.tool.success') {
          const text = textOf(data.output ?? data.result ?? data.content)
          if (text) tool.output = text
          tool.status = 'completed'
          const background =
            backgroundFromMetadata(tool.name, data.metadata) ?? backgroundFromOutput(tool.name, tool.output)
          if (background) tool.background = background
        } else {
          tool.error = textOf(data.error ?? data.message) || 'Tool failed'
          tool.status = 'error'
        }
        break
      }
      default:
        break
    }
  }
  return { drafts: next, resync }
}

/** Marks every draft finished (stops the caret) when the run ends. */
export function markDraftsDone(drafts: Drafts): Drafts {
  return drafts.some((draft) => !draft.done) ? drafts.map((draft) => ({ ...draft, done: true })) : drafts
}

/**
 * After a snapshot: drop drafts it replaced. `full` (gap or reconnect) drops every draft,
 * because deltas may have been missed.
 */
export function rebaseDrafts(drafts: Drafts, canonical: Message[], full: boolean): Drafts {
  if (!drafts.length) return drafts
  if (full) return []
  const byId = new Map(canonical.map((message) => [message.id, message]))
  let changed = false
  const kept: Drafts = []
  for (const draft of drafts) {
    const message = byId.get(draft.id)
    // The run ended before this snapshot: canonical data wins, never leave a stale copy.
    if (draft.done) {
      changed = true
      continue
    }
    if (!message) {
      kept.push(draft)
      continue
    }
    if (!message.pending || draft.done) {
      changed = true
      continue
    }
    if (!draft.fresh) {
      // From now on, deltas are added after the snapshot's text.
      kept.push({ ...draft, tail: true, text: {}, reasoning: {} })
      changed = true
      continue
    }
    kept.push(draft)
  }
  return changed ? kept : drafts
}

const longer = (a: string, b: string) => (a.length >= b.length ? a : b)

/** Canonical messages followed by the live drafts. */
export function mergeDrafts(canonical: Message[], drafts: Drafts): Message[] {
  if (!drafts.length) return canonical
  const byId = new Map(canonical.map((message) => [message.id, message]))
  const overlaid = new Map<string, Message>()
  const extra: Message[] = []

  for (const draft of drafts) {
    const text = joined(draft.text)
    const reasoning = joined(draft.reasoning)
    const base = byId.get(draft.id)
    if (!base) {
      extra.push({
        id: draft.id,
        role: 'assistant',
        text,
        reasoning: reasoning || undefined,
        tools: draft.tools,
        pending: !draft.done,
        streaming: !draft.done,
      })
    } else if ((draft.fresh || draft.tail) && (base.pending || !draft.done)) {
      const tools = [...(base.tools ?? [])]
      for (const tool of draft.tools) {
        const index = tools.findIndex((item) => item.id === tool.id)
        if (index >= 0) tools[index] = { ...tools[index], ...tool, output: tool.output || tools[index].output }
        else tools.push(tool)
      }
      overlaid.set(draft.id, {
        ...base,
        text: draft.tail ? base.text + text : longer(text, base.text),
        reasoning:
          (draft.tail ? (base.reasoning ?? '') + reasoning : longer(reasoning, base.reasoning ?? '')) ||
          undefined,
        tools,
        streaming: !draft.done,
      })
    }
  }
  if (!overlaid.size && !extra.length) return canonical
  return [...canonical.map((message) => overlaid.get(message.id) ?? message), ...extra]
}
