// @ts-check
// Logic that does not need VS Code: JSONC, Markdown, SSE, OpenCode message projection,
// live deltas and the settings-sync decisions. Tested with `node --test`.
'use strict'

/* ---------- JSONC ---------- */

/**
 * JSON with comments and trailing commas (VS Code settings files). Strings are respected,
 * so `"http://x"` and `"a,}"` survive. Returns `fallback` when the text is not valid.
 * @param {string} text
 * @param {any} [fallback]
 */
function parseJsonc(text, fallback = undefined) {
  if (typeof text !== 'string' || !text.trim()) return fallback
  let out = ''
  let i = 0
  const n = text.length
  while (i < n) {
    const c = text[i]
    if (c === '"') {
      let j = i + 1
      while (j < n && text[j] !== '"') j += text[j] === '\\' ? 2 : 1
      out += text.slice(i, j + 1)
      i = j + 1
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') i++
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      i = end < 0 ? n : end + 2
    } else if (c === ',') {
      let j = i + 1
      // Look past whitespace and comments for a closing bracket.
      for (;;) {
        while (j < n && /\s/.test(text[j])) j++
        if (text[j] === '/' && text[j + 1] === '/') {
          while (j < n && text[j] !== '\n') j++
        } else if (text[j] === '/' && text[j + 1] === '*') {
          const end = text.indexOf('*/', j + 2)
          j = end < 0 ? n : end + 2
        } else break
      }
      if (text[j] !== '}' && text[j] !== ']') out += c
      i++
    } else {
      out += c
      i++
    }
  }
  try {
    return JSON.parse(out)
  } catch {
    return fallback
  }
}

/* ---------- Markdown ---------- */

const { escapeHtml, renderMarkdown } = require('./media/markdown')

/* ---------- SSE ---------- */

const MAX_EVENT_BYTES = 4 * 1024 * 1024

/** Splits an SSE text stream into JSON events across any chunk boundaries. */
class SseParser {
  constructor() {
    this.buffer = ''
    /** @type {string[]} */
    this.data = []
    this.size = 0
    this.discard = false
  }

  /**
   * @param {string} chunk
   * @param {(event: any) => void} onEvent
   */
  push(chunk, onEvent) {
    this.buffer += chunk
    let newline
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).replace(/\r$/, '')
      this.buffer = this.buffer.slice(newline + 1)
      if (line === '') {
        if (!this.discard && this.data.length) {
          try {
            const value = JSON.parse(this.data.join('\n'))
            if (value && typeof value === 'object' && typeof value.type === 'string') onEvent(value)
          } catch {
            // not JSON: ignore
          }
        }
        this.data = []
        this.size = 0
        this.discard = false
      } else if (!this.discard && line.startsWith('data:')) {
        const data = line.slice(5).replace(/^ /, '')
        this.size += data.length + 1
        if (this.size > MAX_EVENT_BYTES) {
          this.data = []
          this.discard = true
        } else this.data.push(data)
      }
    }
    if (this.buffer.length > MAX_EVENT_BYTES) {
      this.buffer = ''
      this.discard = true
    }
  }
}

/* ---------- OpenCode messages ---------- */

const MAX_TOOL_OUTPUT = 16 * 1024
const SHELL_TOOL = /^(shell|bash)$/i
const MOVED = /Command moved to the background \(shell ID: (sh_[A-Za-z0-9]+)\)/

/** @param {string} text @param {number} max */
function truncate(text, max) {
  return text.length > max ? text.slice(0, max) + '\n…' : text
}

/** @param {unknown} content */
function toolOutput(content) {
  if (typeof content === 'string') return truncate(content, MAX_TOOL_OUTPUT)
  if (!Array.isArray(content)) return ''
  return truncate(
    content
      .map((part) =>
        part && part.type === 'text' && typeof part.text === 'string'
          ? part.text
          : part && part.type === 'file'
            ? `[file: ${part.name || part.uri || 'attachment'}]`
            : '',
      )
      .filter(Boolean)
      .join('\n'),
    MAX_TOOL_OUTPUT,
  )
}

/** Short subject for a tool row: the command, path or pattern it was given. */
function toolSubject(input) {
  if (!input || typeof input !== 'object') return ''
  for (const key of ['description', 'command', 'filePath', 'path', 'pattern', 'query', 'url', 'prompt', 'objective']) {
    const value = input[key]
    if (typeof value === 'string' && value) return value.replace(/\s+/g, ' ').slice(0, 160)
  }
  return ''
}

/** The file a read/edit/write tool worked on, if any. */
function toolFile(name, input) {
  if (!/^(read|edit|write|patch|multiedit)$/i.test(name || '') || !input) return undefined
  const value = input.filePath ?? input.path ?? input.file
  return typeof value === 'string' && value ? value : undefined
}

/** Model-facing notes OpenCode adds to a backgrounded shell's output. */
function stripBackgroundNotes(output) {
  return output
    .split(/\n{2,}/)
    .filter((block) => !/^\s*You will be notified/i.test(block))
    .map((block) =>
      block
        .split('\n')
        .filter((line) => !/^\s*Output is streaming to:/i.test(line))
        .join('\n'),
    )
    .filter((block) => block.trim())
    .join('\n\n')
}

/** @param {string} name @param {string} output @param {any} [metadata] */
function backgroundShell(name, output, metadata) {
  if (!SHELL_TOOL.test(name || '')) return undefined
  if (metadata && metadata.status === 'running' && typeof metadata.shellID === 'string') return metadata.shellID
  return MOVED.exec(output || '')?.[1]
}

/** The child session a `subagent`/`task` tool runs in, from its input, metadata or output. */
function subagentSession(name, input, metadata, output) {
  if (!/^(subagent|task)$/i.test(name || '')) return undefined
  for (const v of [metadata?.sessionID, metadata?.sessionId, input?.sessionID]) {
    if (typeof v === 'string' && /^ses[\w-]{1,200}$/.test(v)) return v
  }
  return /\bsessionID:\s*(ses[\w-]{1,200})/.exec(output || '')?.[1]
}

const TODO_STATUS = new Set(['pending', 'in_progress', 'completed', 'cancelled'])

/**
 * The latest todo list the agent wrote (`todowrite`), oldest message first; [] when
 * there is none or it was cleared.
 * @param {any[]} items raw messages
 */
function latestTodos(items) {
  let todos = []
  for (const m of [...(items || [])].sort((a, b) => (a.time?.created ?? 0) - (b.time?.created ?? 0))) {
    if (m.type !== 'assistant') continue
    for (const part of m.content || []) {
      if (part.type !== 'tool' || part.name !== 'todowrite') continue
      const list = part.state?.input?.todos ?? part.state?.metadata?.todos
      if (!Array.isArray(list)) continue
      todos = list
        .filter((t) => t && typeof t.content === 'string' && TODO_STATUS.has(t.status))
        .slice(0, 50)
        .map((t) => ({ content: truncate(t.content, 300), status: t.status }))
    }
  }
  return todos
}

/** Waiting inbox messages (queued or steering) as `{ id, text, delivery }`. @param {any[]} items */
function projectInbox(items) {
  return (items || [])
    .filter((i) => i && i.type === 'user' && typeof i.id === 'string' && (i.delivery === 'queue' || i.delivery === 'steer'))
    .sort((a, b) => (a.time?.created ?? 0) - (b.time?.created ?? 0))
    .slice(0, 30)
    .map((i) => ({ id: i.id, text: truncate(String(i.payload?.text ?? ''), 500), delivery: i.delivery }))
}

/** One `type: "tool"` content part of an assistant message. */
function projectTool(part) {
  const state = part.state || {}
  const output = toolOutput(state.content)
  const background = backgroundShell(part.name, output, state.metadata)
  const input = state.input || {}
  const child = subagentSession(part.name, input, state.metadata, output)
  return {
    id: String(part.id),
    name: String(part.name || 'tool'),
    status: state.status || 'running',
    subject: toolSubject(input),
    file: toolFile(part.name, input),
    output: background ? stripBackgroundNotes(output) : output,
    error: state.status === 'error' ? String(state.error?.message || 'Tool failed') : undefined,
    background,
    ...(child ? { child, agent: typeof input.agent === 'string' ? input.agent : undefined } : {}),
  }
}

/**
 * OpenCode `GET /api/session/:id/message` items (newest first) to transcript entries
 * (oldest first). Only what the chat shows: user, assistant, shell, compaction and
 * described synthetic/system messages.
 * @param {any[]} items
 */
function projectMessages(items) {
  const out = []
  for (const m of [...(items || [])].sort((a, b) => (a.time?.created ?? 0) - (b.time?.created ?? 0))) {
    const base = { id: m.id, time: m.time?.created ?? 0 }
    if (m.type === 'user') {
      const files = (m.files || []).map((f) => f.name || f.mime || 'file')
      out.push({ ...base, role: 'user', text: String(m.text ?? ''), files })
    } else if (m.type === 'assistant') {
      const text = []
      const reasoning = []
      const tools = []
      for (const part of m.content || []) {
        if (part.type === 'text') text.push(part.text)
        else if (part.type === 'reasoning') reasoning.push(part.text)
        else if (part.type === 'tool') tools.push(projectTool(part))
      }
      out.push({
        ...base,
        role: 'assistant',
        text: text.join('\n\n'),
        reasoning: reasoning.join('\n\n'),
        tools,
        agent: m.agent,
        model: m.model ? `${m.model.providerID}/${m.model.id}` : undefined,
        error: m.error?.message,
        pending: m.time?.completed === undefined && m.finish === undefined,
      })
    } else if (m.type === 'shell') {
      out.push({ ...base, role: 'shell', text: `$ ${m.command}\n${m.output?.output ?? ''}`, pending: m.status === 'running' })
    } else if (m.type === 'compaction') {
      const text =
        m.status === 'failed'
          ? `Compaction failed${m.error?.message ? `: ${m.error.message}` : ''}`
          : m.status === 'running'
            ? 'Compacting the conversation…'
            : 'Conversation compacted'
      out.push({ ...base, role: 'note', text })
    } else if (m.type === 'idle' && m.error?.message) {
      // The failed assistant turn usually carries the same error already.
      const last = out[out.length - 1]
      if (!(last && last.role === 'assistant' && last.error === m.error.message))
        out.push({ ...base, role: 'note', error: true, text: String(m.error.message) })
    } else if ((m.type === 'synthetic' || m.type === 'system') && m.description) {
      out.push({ ...base, role: 'note', text: String(m.description) })
    }
  }
  return out
}

/** The session an event belongs to (`form.created` nests it in `data.form`). */
function eventSession(event) {
  const data = (event && event.data) || {}
  const id = typeof data.sessionID === 'string' ? data.sessionID : data.form && data.form.sessionID
  return typeof id === 'string' && id ? id : undefined
}

/* ---------- Live deltas ---------- */

const DRAFT_EVENTS = new Set([
  'session.text.delta',
  'session.reasoning.delta',
  'session.tool.input.started',
  'session.tool.called',
  'session.tool.progress',
  'session.tool.success',
  'session.tool.failed',
])

/**
 * Applies streaming events to in-progress assistant messages ("drafts"), keyed by
 * `assistantMessageID`. `known` holds ids already in the last snapshot: deltas for those
 * cannot be aligned, so the caller refetches instead (`resync`).
 * @param {any[]} drafts
 * @param {any[]} events
 * @param {Set<string>} known
 */
function applyDraftEvents(drafts, events, known) {
  const next = drafts.map((d) => ({ ...d, text: { ...d.text }, reasoning: { ...d.reasoning }, tools: d.tools.map((t) => ({ ...t })) }))
  let resync = false
  for (const event of events) {
    const data = event.data || {}
    const id = typeof data.assistantMessageID === 'string' ? data.assistantMessageID : ''
    if (!id || !DRAFT_EVENTS.has(event.type)) continue
    let draft = next.find((d) => d.id === id)
    if (!draft) {
      // A message the last snapshot already had: refetch once, then add deltas after its text.
      draft = { id, tail: known.has(id), text: {}, reasoning: {}, tools: [] }
      if (draft.tail) resync = true
      next.push(draft)
    }
    const toolId = typeof data.id === 'string' ? data.id : ''
    const tool = () => {
      let t = draft.tools.find((x) => x.id === toolId)
      if (!t) {
        t = { id: toolId, name: typeof data.name === 'string' ? data.name : 'tool', status: 'streaming', subject: '', output: '' }
        draft.tools.push(t)
      }
      return t
    }
    switch (event.type) {
      case 'session.text.delta':
        draft.text[Number(data.ordinal) || 0] = (draft.text[Number(data.ordinal) || 0] || '') + String(data.delta ?? '')
        break
      case 'session.reasoning.delta':
        draft.reasoning[Number(data.ordinal) || 0] = (draft.reasoning[Number(data.ordinal) || 0] || '') + String(data.delta ?? '')
        break
      case 'session.tool.input.started':
        if (toolId && typeof data.name === 'string') tool().name = data.name
        break
      case 'session.tool.called':
        if (toolId) {
          const t = tool()
          t.status = 'running'
          t.subject = toolSubject(data.input) || t.subject
          t.file = toolFile(t.name, data.input)
          if (typeof data.input?.agent === 'string' && /^(subagent|task)$/i.test(t.name)) t.agent = data.input.agent
        }
        break
      case 'session.tool.progress':
        if (toolId) tool().status = 'running'
        break
      case 'session.tool.success':
        if (toolId) {
          const t = tool()
          const output = toolOutput(data.content)
          t.status = 'completed'
          t.background = backgroundShell(t.name, output, data.metadata)
          t.output = t.background ? stripBackgroundNotes(output) : output
          const child = subagentSession(t.name, data.input, data.metadata, output)
          if (child) t.child = child
        }
        break
      case 'session.tool.failed':
        if (toolId) {
          const t = tool()
          t.status = 'error'
          t.error = String(data.error?.message ?? data.error ?? 'Tool failed')
        }
        break
    }
  }
  return { drafts: next, resync }
}

/** @param {Record<number, string>} parts */
const joined = (parts) =>
  Object.keys(parts)
    .map(Number)
    .sort((a, b) => a - b)
    .map((k) => parts[k])
    .join('')

/**
 * The snapshot plus drafts: a draft for a message missing from the snapshot is appended;
 * one for a pending snapshot message replaces its text when longer and adds its tools.
 */
function mergeDrafts(messages, drafts) {
  if (!drafts.length) return messages
  const byId = new Map(messages.map((m) => [m.id, m]))
  const extra = []
  const overlay = new Map()
  for (const draft of drafts) {
    const text = joined(draft.text)
    const reasoning = joined(draft.reasoning)
    const base = byId.get(draft.id)
    if (!base) {
      extra.push({ id: draft.id, time: Date.now(), role: 'assistant', text, reasoning, tools: draft.tools, pending: true })
    } else if (base.pending) {
      const tools = [...(base.tools || [])]
      for (const t of draft.tools) {
        const i = tools.findIndex((x) => x.id === t.id)
        if (i >= 0) tools[i] = { ...tools[i], ...t, output: t.output || tools[i].output }
        else tools.push(t)
      }
      const longer = (a, b) => (a.length >= b.length ? a : b)
      overlay.set(draft.id, {
        ...base,
        text: draft.tail ? base.text + text : longer(text, base.text),
        reasoning: draft.tail ? (base.reasoning || '') + reasoning : longer(reasoning, base.reasoning || ''),
        tools,
      })
    }
  }
  return [...messages.map((m) => overlay.get(m.id) ?? m), ...extra]
}

/**
 * Drafts still needed after a fresh snapshot: those whose message is missing or still pending.
 * A pending message's snapshot already holds the deltas so far, so its draft starts over as a tail.
 */
function rebaseDrafts(drafts, messages) {
  const byId = new Map(messages.map((m) => [m.id, m]))
  const out = []
  for (const d of drafts) {
    const m = byId.get(d.id)
    if (!m) out.push(d)
    else if (m.pending) out.push({ ...d, tail: true, text: {}, reasoning: {} })
  }
  return out
}

/* ---------- Prompt context ---------- */

/**
 * The prompt with attached context in front: `@path` mentions for whole files (OpenCode
 * attaches them through `files`) and fenced excerpts for selections.
 * Returns the text and, for each file, the mention's position in it.
 * @param {string} text
 * @param {{ path: string, file?: boolean, startLine?: number, endLine?: number, code?: string, language?: string }[]} context
 */
function buildPrompt(text, context) {
  let out = ''
  const mentions = []
  for (const item of context || []) {
    if (out) out += '\n\n'
    if (item.code !== undefined) {
      const range = item.startLine
        ? `:${item.startLine}${item.endLine && item.endLine !== item.startLine ? `-${item.endLine}` : ''}`
        : ''
      const longest = Math.max(2, ...[...item.code.matchAll(/`+/g)].map((m) => m[0].length))
      const fence = '`'.repeat(longest + 1)
      out += `${item.path}${range}\n${fence}${item.language || ''}\n${item.code}\n${fence}`
    } else {
      const mention = `@${item.path}`
      if (item.file) mentions.push({ path: item.path, start: out.length, end: out.length + mention.length, text: mention })
      out += mention
    }
  }
  return { text: out ? `${out}\n\n${text}` : text, mentions }
}

/* ---------- Slash commands, @agents, subagents, goal ---------- */

/**
 * `/name args` at the start of the message, when `name` is a known command.
 * Returns undefined for plain text (including unknown `/paths`).
 * @param {string} text @param {{ name: string }[]} commands
 */
function parseSlashCommand(text, commands) {
  const m = /^\/([\w.:-]{1,128})(?:\s+([\s\S]*))?$/.exec(String(text || '').trim())
  if (!m) return undefined
  const name = m[1]
  if (!(commands || []).some((c) => c.name === name)) return undefined
  return { name, text: (m[2] || '').trim() }
}

/**
 * Commands matching what is typed after a leading `/` (the autocomplete).
 * Exact-prefix matches first, then substring; at most `limit`.
 * @param {string} typed @param {{ name: string, description?: string }[]} commands @param {number} [limit]
 */
function matchCommands(typed, commands, limit = 12) {
  const m = /^\/([\w.:-]*)$/.exec(typed || '')
  if (!m) return []
  const q = m[1].toLowerCase()
  const all = commands || []
  const prefix = all.filter((c) => c.name.toLowerCase().startsWith(q))
  const rest = q ? all.filter((c) => !c.name.toLowerCase().startsWith(q) && c.name.toLowerCase().includes(q)) : []
  return [...prefix, ...rest].slice(0, limit)
}

/**
 * `@name` mentions of known agents in the text, as prompt `agents` attachments.
 * A mention needs a word boundary before it and is matched by agent id or name.
 * @param {string} text @param {{ id: string, name: string }[]} agents
 */
function agentMentions(text, agents) {
  const out = []
  const known = new Map()
  for (const a of agents || []) {
    known.set(a.id.toLowerCase(), a.id)
    if (a.name) known.set(a.name.toLowerCase(), a.id)
  }
  const re = /(^|[\s(])@([\w.-]{1,64})/g
  let m
  while ((m = re.exec(text))) {
    const id = known.get(m[2].toLowerCase())
    if (!id) continue
    const start = m.index + m[1].length
    const mention = `@${m[2]}`
    if (out.some((o) => o.name === id)) continue
    out.push({ name: id, mention: { start, end: start + mention.length, text: mention } })
  }
  return out
}

/**
 * Agents matching an `@word` being typed at the caret (the autocomplete).
 * @param {string} before text before the caret @param {{ id: string, name: string, mode?: string, description?: string }[]} agents
 */
function matchAgents(before, agents, limit = 10) {
  const m = /(^|[\s(])@([\w.-]*)$/.exec(before || '')
  if (!m) return { query: undefined, items: [] }
  const q = m[2].toLowerCase()
  const items = (agents || [])
    .filter((a) => a.id.toLowerCase().startsWith(q) || (a.name || '').toLowerCase().startsWith(q))
    .sort((a, b) => Number(b.mode === 'subagent') - Number(a.mode === 'subagent'))
    .slice(0, limit)
  return { query: m[2], items }
}

/**
 * Subagents a session started, from its child sessions and active set:
 * `{ id, title, agent, running }`, running ones first.
 * @param {any[]} children @param {Set<string>} active
 */
function projectSubagents(children, active) {
  return (children || [])
    .filter((c) => c && typeof c.id === 'string')
    .map((c) => ({
      id: c.id,
      title: String(c.title || 'Subagent'),
      agent: typeof c.agent === 'string' ? c.agent : typeof c.agent?.id === 'string' ? c.agent.id : '',
      running: !!active && active.has(c.id),
      updated: c.time?.updated ?? c.time?.created ?? 0,
    }))
    .sort((a, b) => Number(b.running) - Number(a.running) || b.updated - a.updated)
    .slice(0, 50)
}

/**
 * The goal for the chat header: `{ objective, status, reason, rounds }`, or null.
 * @param {any} goal
 */
function projectGoal(goal) {
  if (!goal || typeof goal.objective !== 'string') return null
  const status = ['active', 'paused', 'complete'].includes(goal.status) ? goal.status : 'active'
  return {
    objective: goal.objective.slice(0, 4000),
    status,
    reason: typeof goal.reason === 'string' ? goal.reason.slice(0, 1000) : '',
    rounds: Number.isFinite(goal.rounds) ? goal.rounds : 0,
  }
}

/** The agent and model a session uses now, from its raw messages (any order). */
function sessionSelection(items) {
  let agent
  let model
  for (const m of [...(items || [])].sort((a, b) => (a.time?.created ?? 0) - (b.time?.created ?? 0))) {
    if (m.type === 'agent-switched' || m.type === 'assistant') agent = m.agent || agent
    if ((m.type === 'model-switched' || m.type === 'assistant') && m.model?.id)
      model = { providerID: m.model.providerID, id: m.model.id, ...(m.model.variant ? { variant: m.model.variant } : {}) }
  }
  return { agent, model }
}

/** Form fields the chat can answer; `external` ones only link out. */
function projectForm(form) {
  return {
    id: String(form.id),
    title: String(form.title || 'Question'),
    fields: (form.fields || [])
      .filter((f) => !f.hidden)
      .map((f) => ({
        key: String(f.key),
        type: String(f.type),
        title: f.title ? String(f.title) : '',
        description: [f.description, f.type === 'external' ? f.url : ''].filter(Boolean).join('\n'),
        required: !!f.required,
        placeholder: f.placeholder ? String(f.placeholder) : '',
        options: Array.isArray(f.options)
          ? f.options.map((o) => ({ value: String(o.value), label: String(o.label ?? o.value) }))
          : undefined,
        custom: !!f.custom,
        default: f.default,
        url: f.type === 'external' && typeof f.url === 'string' ? f.url : undefined,
        when: Array.isArray(f.when)
          ? f.when.map((w) => ({ key: String(w.key), op: w.op === 'neq' ? 'neq' : 'eq', value: w.value }))
          : undefined,
      })),
  }
}

/** Whether a field applies given the answers so far (its `when` conditions all hold). */
function fieldVisible(field, values) {
  return (field.when || []).every((w) => {
    const value = values[w.key]
    const equal = Array.isArray(value) ? value.includes(w.value) : value === w.value
    return w.op === 'neq' ? !equal : equal
  })
}

/** Checks a form answer from the webview against the form; returns a clean copy. */
function checkFormAnswer(form, answer) {
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) throw new Error('Invalid answer')
  const out = {}
  for (const field of form.fields) {
    if (!fieldVisible(field, answer)) continue
    const value = answer[field.key]
    if (value === undefined || value === '') {
      if (field.required && field.type !== 'external') throw new Error(`${field.title || field.key} is required`)
      continue
    }
    const options = new Set((field.options || []).map((o) => o.value))
    if (field.type === 'boolean') {
      if (typeof value !== 'boolean') throw new Error('Invalid answer')
    } else if (field.type === 'number' || field.type === 'integer') {
      if (typeof value !== 'number' || !Number.isFinite(value) || (field.type === 'integer' && !Number.isInteger(value)))
        throw new Error(`${field.title || field.key} must be a number`)
    } else if (field.type === 'multiselect') {
      if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || (!field.custom && !options.has(v))))
        throw new Error('Invalid answer')
      if (field.required && !value.length) throw new Error(`${field.title || field.key} is required`)
    } else if (field.type === 'string') {
      if (typeof value !== 'string' || value.length > 16_384) throw new Error('Invalid answer')
      if (field.options && !field.custom && !options.has(value)) throw new Error('Invalid answer')
    } else continue
    out[field.key] = value
  }
  return out
}

/* ---------- Settings sync ---------- */

const SYNC_SKIP = /^osbOpencode\./

/** Settings without this extension's own keys (they hold local connection details). */
function syncableSettings(settings) {
  const out = {}
  for (const [key, value] of Object.entries(settings && typeof settings === 'object' && !Array.isArray(settings) ? settings : {})) {
    if (!SYNC_SKIP.test(key)) out[key] = value
  }
  return out
}

/** Stable JSON (sorted object keys) for comparing content. */
function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

/**
 * Snippets join the key only when there are some, so keys saved before snippets synced
 * still match.
 * @param {{ settings: any, keybindings: any[], snippets?: Record<string, string>, extensions: string[] }} content
 */
function contentKey(content) {
  const snippets = content.snippets && typeof content.snippets === 'object' ? content.snippets : {}
  return stableJson({
    settings: syncableSettings(content.settings),
    keybindings: content.keybindings || [],
    ...(Object.keys(snippets).length ? { snippets } : {}),
    extensions: [...(content.extensions || [])].map((e) => e.toLowerCase()).sort(),
  })
}

/** A snippet file name the manager accepts (`name.json` / `name.code-snippets`). */
function snippetFileOk(name) {
  return (
    typeof name === 'string' &&
    name.length <= 128 &&
    !name.startsWith('.') &&
    /\.(json|code-snippets)$/.test(name) &&
    /^[A-Za-z0-9._ -]+$/.test(name)
  )
}

/**
 * What to do on a sync tick.
 * - `local`: what VS Code has now; `server`: the manager's profile;
 * - `last`: `{ revision, key }` of the content last applied or pushed here (revision 0: never).
 * Returns `push`, `pull`, `conflict` (server wins, back up local first) or `none`.
 */
function syncDecision(local, server, last) {
  const localKey = contentKey(local)
  const serverKey = contentKey(server)
  if (localKey === serverKey) return { action: 'none', adopt: server.revision }
  const empty = localKey === contentKey({ settings: {}, keybindings: [], extensions: [] })
  // Nothing shared yet: this VS Code's setup becomes the profile.
  if (server.revision === 0) return { action: empty ? 'none' : 'push' }
  const localChanged = localKey !== last.key
  if (server.revision === last.revision) return localChanged ? { action: 'push' } : { action: 'none' }
  // The server moved on (or this VS Code never synced): it wins, keeping a backup of local edits.
  if (!last.revision) return { action: empty ? 'pull' : 'conflict' }
  return localChanged ? { action: 'conflict' } : { action: 'pull' }
}

/* ---------- Config check ---------- */

const SECRET_KEY = /(api[_-]?key|apikey|token|secret|password|passwd|authorization|credential|private[_-]?key|cookie)/i
const SECRET_MAPS = /^(env|environment|headers)$/i

/**
 * A copy of an OpenCode config value with secrets replaced: values under secret-looking keys,
 * and every value of `env`/`headers` maps (they usually hold keys). Strings that look like
 * `{env:NAME}`/`{file:...}` references stay, since they hold no secret themselves.
 * @param {unknown} value @param {string} [key] @param {number} [depth]
 * @returns {unknown}
 */
function redactConfig(value, key = '', depth = 0) {
  if (depth > 32) return '[…]'
  if (Array.isArray(value)) return value.map((v) => redactConfig(v, key, depth + 1))
  if (value && typeof value === 'object') {
    const out = /** @type {Record<string, unknown>} */ ({})
    const secretMap = SECRET_MAPS.test(key)
    for (const [k, v] of Object.entries(value)) {
      out[k] = secretMap && (typeof v === 'string' || typeof v === 'number') ? hide(v) : redactConfig(v, k, depth + 1)
    }
    return out
  }
  if (SECRET_KEY.test(key) && (typeof value === 'string' || typeof value === 'number')) return hide(value)
  return value
}

/** @param {string | number} value */
function hide(value) {
  const text = String(value)
  if (/^\{(env|file):[^}]+\}$/.test(text)) return text
  return text ? '•••• (hidden)' : ''
}

/**
 * One-line health summary of plugins and MCP servers, plus the problems found.
 * @param {{ configs: any[], plugins: any[], mcp: any[] }} report
 */
function configHealth(report) {
  const problems = []
  const plugins = report.plugins.filter((p) => p?.source?.type !== 'builtin')
  for (const p of plugins) {
    if (p?.state?.status === 'failed') problems.push(`Plugin ${p.id || p.source?.target || '?'} failed: ${p.state.error || 'unknown error'}`)
  }
  for (const m of report.mcp) {
    const status = m?.status?.status ?? m?.status
    if (status === 'failed' || status === 'needs_auth' || status === 'needs_client_registration') {
      problems.push(`MCP ${m.name || '?'}: ${status}${m.status?.error ? ` (${m.status.error})` : ''}`)
    }
  }
  const files = report.configs.filter((c) => c?.type === 'document' && c.path).length
  const summary = `${files} config file${files === 1 ? '' : 's'}, ${plugins.length} plugin${plugins.length === 1 ? '' : 's'}, ${report.mcp.length} MCP server${report.mcp.length === 1 ? '' : 's'}`
  return { summary, problems }
}

/* ---------- GUI plugins ---------- */

/**
 * The subset of TOML a GUI `plugin.toml` uses: `key = "string" | 'string' | number | bool |
 * ["array", "of", "strings"]`, comments and blank lines. Tables are skipped.
 * @param {string} text
 */
function parseSimpleToml(text) {
  /** @type {Record<string, unknown>} */
  const out = {}
  let inTable = false
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('[')) {
      inTable = true
      continue
    }
    if (inTable) continue
    const m = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line)
    if (!m) continue
    out[m[1]] = tomlValue(m[2].trim())
  }
  return out
}

/** @param {string} value */
function tomlValue(value) {
  const str = /^"((?:[^"\\]|\\.)*)"|^'([^']*)'/.exec(value)
  if (str) return str[2] !== undefined ? str[2] : JSON.parse(`"${str[1]}"`)
  if (value.startsWith('[')) {
    const items = []
    const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'/g
    let m
    while ((m = re.exec(value))) items.push(m[2] !== undefined ? m[2] : JSON.parse(`"${m[1]}"`))
    return items
  }
  const bare = value.replace(/\s+#.*$/, '')
  if (bare === 'true' || bare === 'false') return bare === 'true'
  if (/^-?\d+(\.\d+)?$/.test(bare)) return Number(bare)
  return bare
}

/**
 * A GUI plugin bundle in the shape the plugin runtime expects, from OpenCode's
 * `GET /api/plugin/gui?include=files` answer. Throws when the manifest is unusable.
 * @param {string} id @param {any} gui
 */
function guiBundle(id, gui) {
  if (!gui || !Array.isArray(gui.files)) throw new Error(gui?.filesError || 'The plugin GUI has no files')
  const files = gui.files
    .filter((f) => f && typeof f.path === 'string' && typeof f.content === 'string')
    .slice(0, 200)
  const tomlFile = files.find((f) => f.path === 'plugin.toml')
  if (!tomlFile) throw new Error('plugin.toml is missing')
  const raw = parseSimpleToml(tomlFile.content)
  const text = (/** @type {unknown} */ v) => (typeof v === 'string' && v.length > 0 && v.length <= 256 ? v : undefined)
  const manifestId = text(raw.id)
  const name = text(raw.name)
  const version = text(raw.version)
  const contract = text(raw.contract)
  if (!manifestId || !/^[a-z][a-z0-9-]{0,63}$/.test(manifestId) || !name || !version || !contract) throw new Error('Invalid plugin.toml')
  const entry = text(raw.entry) ?? 'init.js'
  const app = text(raw.app)
  for (const module of [entry, app]) {
    if (module && !/^[A-Za-z0-9_./-]+\.(?:js|jsx|ts|tsx)$/.test(module)) throw new Error('Invalid plugin entry')
    if (module && !files.some((f) => f.path === module.replace(/^\.\//, ''))) throw new Error(`GUI entry ${module} is missing`)
  }
  const capabilities = Array.isArray(raw.capabilities) ? raw.capabilities.filter((c) => typeof c === 'string').slice(0, 32) : []
  return {
    id,
    revision: String(gui.revision ?? ''),
    directory: String(gui.directory ?? ''),
    manifest: {
      id: manifestId,
      name,
      version,
      contract,
      entry,
      ...(app ? { app } : {}),
      ...(text(raw.description) ? { description: text(raw.description) } : {}),
      capabilities,
    },
    files,
  }
}

/** OpenCode's plugin list in the plugin host's shape, without built-ins and the OSB plugin itself. @param {any[]} plugins */
function pluginEntries(plugins) {
  return plugins
    .filter((p) => p && p.source?.type !== 'builtin' && p.id !== 'osbplugin')
    .map((p) => ({
      id: p.id ?? 'unknown',
      source: p.source?.type ?? 'unknown',
      ...(p.source?.target ? { target: p.source.target } : p.source?.path ? { target: p.source.path } : {}),
      ...(p.source?.version ? { version: p.source.version } : {}),
      features: p.features ?? {},
      status: p.state?.status ?? 'unknown',
      ...(p.state?.status === 'failed' ? { error: p.state.error } : {}),
    }))
}

/** Extensions to install and uninstall when applying `server` over the last applied list. */
function extensionChanges(installed, server, lastApplied) {
  const has = new Set(installed.map((e) => e.toLowerCase()))
  const want = new Set(server.map((e) => e.toLowerCase()))
  return {
    install: server.filter((e) => !has.has(e.toLowerCase())),
    uninstall: lastApplied.filter((e) => !want.has(e.toLowerCase()) && has.has(e.toLowerCase())),
  }
}

module.exports = {
  latestTodos,
  projectInbox,
  parseJsonc,
  escapeHtml,
  renderMarkdown,
  SseParser,
  projectMessages,
  projectTool,
  toolSubject,
  stripBackgroundNotes,
  eventSession,
  applyDraftEvents,
  mergeDrafts,
  rebaseDrafts,
  buildPrompt,
  parseSlashCommand,
  matchCommands,
  agentMentions,
  matchAgents,
  projectSubagents,
  projectGoal,
  sessionSelection,
  projectForm,
  fieldVisible,
  checkFormAnswer,
  syncableSettings,
  contentKey,
  snippetFileOk,
  syncDecision,
  extensionChanges,
  redactConfig,
  configHealth,
  parseSimpleToml,
  guiBundle,
  pluginEntries,
}
