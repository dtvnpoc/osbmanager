// @ts-check
// OpenCode chat webview. Holds no secrets: every action is a message to the extension host.
// The layout is built once; each section is rebuilt only when its data changes, and messages
// and forms are keyed, so streaming never resets inputs, selections or the draft.
;(function () {
  'use strict'
  // eslint-disable-next-line no-undef
  const vscode = acquireVsCodeApi()
  // eslint-disable-next-line no-undef
  const { renderMarkdown } = /** @type {any} */ (window).osbMarkdown
  const app = /** @type {HTMLElement} */ (document.getElementById('app'))
  /** @type {any} */
  let state = null
  let draftText = (vscode.getState() || {}).draft || ''
  let sending = false
  let stick = true
  const openTools = new Set()
  const openReasoning = new Set()
  /** @type {Map<string, { sig: string, el: HTMLElement }>} */
  const messageCache = new Map()
  /** @type {Map<string, { sig: string, el: HTMLElement }>} */
  const formCache = new Map()
  /** @type {Map<string, Record<string, any>>} */
  const formValues = new Map()
  /** @type {Record<string, string>} */
  const sigs = {}
  /** @type {(HTMLElement & { anchor?: HTMLElement }) | null} */
  let menu = null

  /* ---------- DOM helpers ---------- */

  /**
   * @param {string} tag
   * @param {Record<string, any>} [props]
   * @param {(Node | string | null | undefined | false)[]} [children]
   */
  function h(tag, props = {}, children = []) {
    const el = document.createElement(tag)
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue
      if (key === 'class') el.className = value
      else if (key === 'text') el.textContent = value
      else if (key.startsWith('on')) el.addEventListener(key.slice(2), value)
      else if (key === 'dataset') Object.assign(el.dataset, value)
      else if (key === 'checked' || key === 'value') /** @type {any} */ (el)[key] = value
      else el.setAttribute(key, value === true ? '' : String(value))
    }
    for (const child of children) if (child !== null && child !== undefined && child !== false) el.append(child)
    return el
  }
  // 16px line icons in the style of VS Code's codicons, drawn inline: no icon font is loaded
  // and the strokes follow `currentColor`, so they match every theme.
  const ICONS = /** @type {Record<string, string>} */ ({
    add: '<path d="M8 3v10M3 8h10"/>',
    send: '<path d="M2.2 2.4 14 8 2.2 13.6l1.9-5.6z"/><path d="M4.1 8H9"/>',
    stop: '<rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor" stroke="none"/>',
    close: '<path d="m4 4 8 8M12 4l-8 8"/>',
    down: '<path d="m4 6.2 4 4 4-4"/>',
    right: '<path d="m6.2 4 4 4-4 4"/>',
    left: '<path d="M10 3.5 5.5 8l4.5 4.5"/>',
    check: '<path d="m3.2 8.4 3 3 6.6-7"/>',
    error: '<circle cx="8" cy="8" r="5.6"/><path d="M8 5v3.6M8 10.9v.1"/>',
    file: '<path d="M4 1.8h5l3.2 3.2v9.2H4z"/><path d="M9 1.8V5h3.2"/>',
    edit: '<path d="m2.6 13.4.7-3L10.8 3a1.4 1.4 0 0 1 2 2l-7.5 7.5z"/><path d="m9.6 4.2 2 2"/>',
    terminal: '<rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="m5 6.6 2 1.6-2 1.6M8.6 10h2.4"/>',
    search: '<circle cx="7" cy="7" r="4.2"/><path d="m10.2 10.2 3.6 3.6"/>',
    folder: '<path d="M1.8 3.8h4.1l1.4 1.6h6.9v7.3H1.8z"/>',
    globe: '<circle cx="8" cy="8" r="5.8"/><path d="M2.2 8h11.6M8 2.2c-2.4 2.2-2.4 9.4 0 11.6M8 2.2c2.4 2.2 2.4 9.4 0 11.6"/>',
    bot: '<rect x="3" y="5.2" width="10" height="7.4" rx="2"/><path d="M8 5.2V3M6.2 8.6v.6M9.8 8.6v.6M1.8 8.4v1.4M14.2 8.4v1.4"/>',
    tool: '<path d="M9.6 3.2a3 3 0 0 0-2.9 4L2.6 11.3l2.1 2.1 4.1-4.1a3 3 0 0 0 4-2.9l-1.8 1.8-1.7-.4-.5-1.7z"/>',
    question: '<circle cx="8" cy="8" r="5.8"/><path d="M6.2 6.3a1.9 1.9 0 1 1 3 1.5C8.5 8.3 8 8.7 8 9.5M8 11.4v.1"/>',
    shield: '<path d="M8 1.8 13 3.6v4.1c0 3-2 5-5 6.5-3-1.5-5-3.5-5-6.5V3.6z"/>',
    diff: '<path d="M3 5.2h6M6 2.4v5.6M7 11.6h6"/>',
    target: '<circle cx="8" cy="8" r="5.8"/><circle cx="8" cy="8" r="2.4"/>',
    undo: '<path d="M3.4 6.4h6.1a3.3 3.3 0 0 1 0 6.6H6"/><path d="M5.6 3.8 3 6.4l2.6 2.6"/>',
    image: '<rect x="2" y="3" width="12" height="10" rx="1.5"/><circle cx="5.8" cy="6.4" r="1"/><path d="m2.4 12 3.6-3.4 2.6 2.4 2-1.8 3 2.8"/>',
    eye: '<path d="M1.6 8S3.9 3.8 8 3.8 14.4 8 14.4 8 12.1 12.2 8 12.2 1.6 8 1.6 8z"/><circle cx="8" cy="8" r="1.9"/>',
    list: '<path d="m3 4.4 1 1 1.8-2M3 10.6l1 1 1.8-2M8 4.8h5.2M8 11h5.2"/>',
    clip: '<path d="m12.6 7.6-4.8 4.8a2.7 2.7 0 0 1-3.8-3.8l5.2-5.2a1.8 1.8 0 0 1 2.6 2.6L6.6 11a.9.9 0 0 1-1.3-1.3l4.6-4.6"/>',
    open: '<path d="M9 2.8h4.2V7M13.2 2.8 7.4 8.6M11 9.4v3.8H2.8V5h3.8"/>',
    copy: '<rect x="5.4" y="5.4" width="8" height="8.4" rx="1.3"/><path d="M10.6 5.4V3.8a1.3 1.3 0 0 0-1.3-1.3H4.1a1.3 1.3 0 0 0-1.3 1.3v6.1a1.3 1.3 0 0 0 1.3 1.3h1.3"/>',
    fork: '<circle cx="4.6" cy="3.6" r="1.5"/><circle cx="11.4" cy="3.6" r="1.5"/><circle cx="8" cy="12.6" r="1.5"/><path d="M4.6 5.1v1.2c0 .8.6 1.4 1.4 1.4h4c.8 0 1.4-.6 1.4-1.4V5.1M8 7.7v3.4"/>',
    more: '<g fill="currentColor" stroke="none"><circle cx="3.5" cy="8" r="1.2"/><circle cx="8" cy="8" r="1.2"/><circle cx="12.5" cy="8" r="1.2"/></g>',
    sparkle: '<path d="M7 2.2c.5 2.8 1.6 4 4.4 4.6-2.8.6-3.9 1.8-4.4 4.6-.5-2.8-1.6-4-4.4-4.6C5.4 6.2 6.5 5 7 2.2z"/><path d="M12 10.6c.2 1.1.6 1.6 1.7 1.8-1.1.2-1.5.7-1.7 1.8-.2-1.1-.6-1.6-1.7-1.8 1.1-.2 1.5-.7 1.7-1.8z"/>',
    circle: '<circle cx="8" cy="8" r="4.6"/>',
    dot: '<circle cx="8" cy="8" r="4.6"/><circle cx="8" cy="8" r="1.8" fill="currentColor" stroke="none"/>',
  })
  /** @param {string} name */
  function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('viewBox', '0 0 16 16')
    svg.setAttribute('class', `icon i-${name}`)
    svg.setAttribute('aria-hidden', 'true')
    svg.setAttribute('fill', 'none')
    svg.setAttribute('stroke', 'currentColor')
    svg.setAttribute('stroke-width', '1.3')
    svg.setAttribute('stroke-linecap', 'round')
    svg.setAttribute('stroke-linejoin', 'round')
    svg.innerHTML = ICONS[name] || ICONS.tool // fixed strings above, never user data
    return /** @type {any} */ (svg)
  }
  const post = (/** @type {any} */ message) => vscode.postMessage(message)

  /** @param {number} ms */
  function ago(ms) {
    if (!ms) return ''
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000))
    if (s < 60) return 'now'
    if (s < 3600) return `${Math.floor(s / 60)}m`
    if (s < 86400) return `${Math.floor(s / 3600)}h`
    return `${Math.floor(s / 86400)}d`
  }

  /** Runs `build` when `value` differs from last time. @param {string} key @param {unknown} value @param {() => void} build */
  function section(key, value, build) {
    const sig = JSON.stringify(value)
    if (sigs[key] === sig) return
    sigs[key] = sig
    build()
  }

  /* ---------- transcript ---------- */

  const TOOL_ICON = /** @type {Record<string, string>} */ ({
    shell: 'terminal',
    bash: 'terminal',
    read: 'file',
    write: 'edit',
    edit: 'edit',
    patch: 'edit',
    multiedit: 'edit',
    glob: 'search',
    grep: 'search',
    list: 'folder',
    webfetch: 'globe',
    websearch: 'globe',
    task: 'bot',
    subagent: 'bot',
    todowrite: 'list',
    todoread: 'list',
  })
  // [while running, when done]: "Reading a.ts" then "Read a.ts".
  const TOOL_VERB = /** @type {Record<string, [string, string]>} */ ({
    shell: ['Running', 'Ran'],
    bash: ['Running', 'Ran'],
    read: ['Reading', 'Read'],
    write: ['Writing', 'Wrote'],
    edit: ['Editing', 'Edited'],
    patch: ['Patching', 'Patched'],
    multiedit: ['Editing', 'Edited'],
    glob: ['Finding files', 'Found files'],
    grep: ['Searching', 'Searched'],
    list: ['Listing', 'Listed'],
    webfetch: ['Fetching', 'Fetched'],
    websearch: ['Searching the web', 'Searched the web'],
    task: ['Running subagent', 'Subagent'],
    subagent: ['Running subagent', 'Subagent'],
    todowrite: ['Updating todos', 'Updated todos'],
    todoread: ['Reading todos', 'Read todos'],
  })
  const FILE_TOOLS = /^(read|write|edit|patch|multiedit)$/i

  /** @param {any} tool @param {boolean} running */
  function toolLabel(tool, running) {
    const key = String(tool.name).toLowerCase()
    const verb = TOOL_VERB[key]
    const name = String(tool.name)
    const text = verb ? verb[running ? 0 : 1] : name.charAt(0).toUpperCase() + name.slice(1)
    const subject = String(tool.subject || '')
    const shell = key === 'shell' || key === 'bash'
    const base = FILE_TOOLS.test(key) && subject ? subject.split(/[\\/]/).filter(Boolean).pop() || subject : subject
    return { text, subject: base, shell }
  }

  /** @param {any} tool */
  function toolRow(tool) {
    const open = openTools.has(tool.id)
    const running = tool.status === 'running' || tool.status === 'streaming'
    const hasBody = !!(tool.output || tool.error)
    const label = toolLabel(tool, running)
    const toggle = () => {
      open ? openTools.delete(tool.id) : openTools.add(tool.id)
      renderTranscript()
    }
    const lead = running
      ? h('span', { class: 'spinner', role: 'img', 'aria-label': 'Running' })
      : tool.status === 'error'
        ? icon('error')
        : icon(TOOL_ICON[String(tool.name).toLowerCase()] || 'tool')
    const head = h(
      'button',
      {
        type: 'button',
        class: 'tool-head',
        'aria-expanded': hasBody ? String(open) : undefined,
        'aria-label': `${label.text} ${tool.subject || ''}`.trim() + (tool.status === 'error' ? ' (failed)' : running ? ' (running)' : ''),
        title: tool.subject || undefined,
        disabled: !hasBody,
        onclick: toggle,
      },
      [
        lead,
        h('span', { class: 'tool-name', text: label.text }),
        label.subject ? h('span', { class: 'tool-subject' + (label.shell ? ' is-code' : ''), text: label.subject }) : null,
        h('span', { class: 'tool-end' }, [
          h('span', { class: 'tool-chev' }, hasBody ? [icon(open ? 'down' : 'right')] : []),
          running || tool.status === 'error' ? null : h('span', { class: 'tool-done' }, [icon('check')]),
        ]),
      ],
    )
    return h('div', { class: 'tool' + (tool.status === 'error' ? ' is-error' : '') + (running ? ' is-running' : '') + (open ? ' is-open' : ''), dataset: { tool: tool.id } }, [
      h('div', { class: 'tool-line' }, [
        head,
        tool.file
          ? h('button', { type: 'button', class: 'icon-btn small tool-file', title: `Open ${tool.file}`, 'aria-label': `Open file ${tool.file}`, onclick: () => post({ type: 'openFile', path: tool.file }) }, [icon('open')])
          : null,
      ]),
      tool.child || tool.background
        ? h('div', { class: 'tool-extra' }, [
            tool.child
              ? h(
                  'button',
                  { type: 'button', class: 'link', title: 'Show what the subagent is doing', onclick: () => post({ type: 'subagent', sessionID: tool.child }) },
                  [icon('bot'), `Open ${tool.agent ? '@' + tool.agent : 'subagent'}`],
                )
              : null,
            tool.background ? h('span', { class: 'tool-bg' }, [h('span', { class: 'spinner', 'aria-hidden': 'true' }), 'Running in the background']) : null,
          ])
        : null,
      open && hasBody ? h('pre', { class: 'tool-out' + (tool.error ? ' is-error' : ''), text: tool.error || tool.output }) : null,
    ])
  }

  /* ---------- goal, subagents ---------- */

  const GOAL_LABEL = /** @type {Record<string, string>} */ ({ active: 'Goal', paused: 'Goal paused', complete: 'Goal met' })

  function renderGoal() {
    const goal = state.goal
    if (!goal) return ui.goal.replaceChildren('')
    const action = (/** @type {string} */ a, /** @type {string} */ label) =>
      h('button', { type: 'button', class: 'link', text: label, onclick: () => post({ type: 'goal', action: a }) })
    ui.goal.replaceChildren(
      h('div', { class: `goal is-${goal.status}`, role: 'status' }, [
        h('div', { class: 'goal-head' }, [
          icon('target'),
          h('strong', { text: GOAL_LABEL[goal.status] || 'Goal' }),
          goal.rounds ? h('span', { class: 'muted small', text: `round ${goal.rounds}` }) : '',
          h('span', { class: 'grow' }),
          goal.status === 'active' ? action('pause', 'Pause') : '',
          goal.status === 'paused' ? action('resume', 'Resume') : '',
          action('clear', 'Clear'),
        ]),
        h('div', { class: 'goal-text', text: goal.objective, title: goal.objective }),
        goal.reason ? h('div', { class: 'goal-reason muted small', text: goal.reason }) : '',
      ]),
    )
  }

  const TODO_MARK = /** @type {Record<string, string>} */ ({ completed: '✓', in_progress: '◐', pending: '○', cancelled: '✕' })

  /** The agent's todo list (todowrite), collapsed to a count when everything is done. */
  function renderTodos() {
    const todos = state.todos || []
    if (!todos.length) return ui.todos.replaceChildren('')
    const done = todos.filter((/** @type {any} */ t) => t.status === 'completed').length
    const active = todos.find((/** @type {any} */ t) => t.status === 'in_progress')
    ui.todos.replaceChildren(
      h('details', { class: 'todos', open: done < todos.length ? true : undefined }, [
        h('summary', {}, [
          h('span', { text: `Todos ${done}/${todos.length}` }),
          active ? h('span', { class: 'muted small ellipsis', text: active.content }) : '',
        ]),
        h(
          'ul',
          { class: 'todo-list' },
          todos.map((/** @type {any} */ t) =>
            h('li', { class: `todo is-${t.status}` }, [
              h('span', { class: 'todo-mark', 'aria-label': t.status.replace('_', ' '), text: TODO_MARK[t.status] || '○' }),
              h('span', { class: 'todo-text', text: t.content }),
            ]),
          ),
        ),
      ]),
    )
  }

  /** Messages waiting for the agent: steering (next model call) or queued (after the turn). */
  function renderInbox() {
    const items = state.inbox || []
    if (!items.length) return ui.inbox.replaceChildren('')
    const act = (/** @type {any} */ item, /** @type {string} */ action) => post({ type: 'inbox', inboxID: item.id, action })
    ui.inbox.replaceChildren(
      h(
        'div',
        { class: 'inbox', role: 'list', 'aria-label': 'Waiting messages' },
        items.map((/** @type {any} */ item) =>
          h('div', { class: `inbox-item is-${item.delivery}`, role: 'listitem' }, [
            h('span', { class: 'pill', text: item.delivery === 'steer' ? 'Steering' : 'Queued' }),
            h('span', { class: 'ellipsis grow', text: item.text, title: item.text }),
            item.delivery === 'queue'
              ? h('button', { type: 'button', class: 'link', text: 'Steer now', title: 'Deliver before the next model call', onclick: () => act(item, 'steer') })
              : h('button', { type: 'button', class: 'link', text: 'Queue', title: 'Wait until the current work is done', onclick: () => act(item, 'queue') }),
            h('button', { type: 'button', class: 'link', text: 'Cancel', title: 'Take this message back', onclick: () => act(item, 'cancel') }),
          ]),
        ),
      ),
    )
  }

  function renderSubagents() {
    const list = state.subagents || []
    const running = list.filter((/** @type {any} */ s) => s.running)
    if (!list.length) return ui.subagents.replaceChildren('')
    ui.subagents.replaceChildren(
      h('details', { class: 'subagents', open: running.length ? true : undefined }, [
        h('summary', {}, [
          icon('bot'),
          h('span', { text: `${list.length} subagent${list.length === 1 ? '' : 's'}` }),
          running.length ? h('span', { class: 'pill', text: `${running.length} running` }) : '',
        ]),
        h(
          'div',
          { class: 'subagent-list' },
          list.map((/** @type {any} */ s) =>
            h('button', { type: 'button', class: 'subagent', title: s.title, onclick: () => post({ type: 'subagent', sessionID: s.id }) }, [
              s.running ? h('span', { class: 'spinner', 'aria-label': 'Running' }) : icon('check'),
              s.agent ? h('span', { class: 'subagent-agent', text: '@' + s.agent }) : '',
              h('span', { class: 'ellipsis', text: s.title }),
            ]),
          ),
        ),
      ]),
    )
  }

  /** @param {any} m @param {boolean} reverted */
  function messageView(m, reverted) {
    if (m.role === 'user') {
      const blocked = state.busy ? 'Wait for the reply to finish' : ''
      const act = (/** @type {string} */ name, /** @type {string} */ title, /** @type {() => void} */ fn, /** @type {boolean} */ off = false) =>
        h('button', { type: 'button', class: 'icon-btn small', title, 'aria-label': title, disabled: off, onclick: fn }, [icon(name)])
      return h('div', { class: 'msg user' + (reverted ? ' is-reverted' : ''), dataset: { id: m.id } }, [
        h('div', { class: 'bubble' }, [
          h('div', { class: 'bubble-text', text: m.text }),
          m.files && m.files.length
            ? h('div', { class: 'files' }, m.files.map((/** @type {string} */ f) => h('span', { class: 'file-chip', title: f }, [icon('file'), h('span', { class: 'ellipsis', text: f })])))
            : null,
        ]),
        reverted || m.pending
          ? null
          : h('div', { class: 'msg-actions' }, [
              act('copy', 'Copy this message', () => post({ type: 'copy', text: m.text })),
              act('fork', blocked || 'Fork: new chat with the conversation before this message', () => post({ type: 'fork', messageID: m.id }), !!blocked),
              act('undo', blocked || 'Undo this message, its replies and their file changes', () => post({ type: 'revert', messageID: m.id }), !!blocked),
            ]),
      ])
    }
    if (m.role === 'note') return h('div', { class: 'msg note' + (m.error ? ' is-error' : ''), role: m.error ? 'alert' : undefined, text: m.text })
    if (m.role === 'shell') return h('div', { class: 'msg shell' }, [h('pre', { class: 'tool-out', text: m.text })])
    const box = h('div', { class: 'msg assistant' + (m.pending ? ' is-pending' : '') + (reverted ? ' is-reverted' : ''), dataset: { id: m.id } })
    if (m.reasoning) {
      const open = openReasoning.has(m.id)
      const live = m.pending && !m.text
      box.append(
        h(
          'button',
          {
            type: 'button',
            class: 'thinking' + (live ? ' is-live' : ''),
            'aria-expanded': String(open),
            onclick: () => {
              open ? openReasoning.delete(m.id) : openReasoning.add(m.id)
              renderTranscript()
            },
          },
          [icon(open ? 'down' : 'right'), h('span', { class: 'thinking-label', text: live ? 'Thinking…' : 'Thought' })],
        ),
      )
      if (open) box.append(h('div', { class: 'thinking-body', text: m.reasoning }))
    }
    if ((m.tools || []).length) box.append(h('div', { class: 'tools' }, m.tools.map(toolRow)))
    if (m.text) {
      const body = h('div', { class: 'md' })
      body.innerHTML = renderMarkdown(m.text) // escapes everything; only safe tags are added
      box.append(body)
    } else if (m.pending && !(m.tools || []).length && !m.reasoning) {
      box.append(dots())
    }
    if (m.error) box.append(h('div', { class: 'error', role: 'alert', text: m.error }))
    return box
  }

  const dots = () => h('div', { class: 'dots', role: 'img', 'aria-label': 'Working' }, [h('i'), h('i'), h('i')])

  function renderTranscript() {
    const list = /** @type {HTMLElement} */ (ui.transcript)
    const before = list.scrollTop
    /** @type {Node[]} */
    const nodes = []
    const seen = new Set()
    if (!state.messages.length) {
      const suggestions = ['Explain this codebase', 'Find and fix a bug', 'Write tests for the current file', 'Review my changes']
      nodes.push(
        h('div', { class: 'empty' }, [
          h('div', { class: 'empty-icon' }, [icon('sparkle')]),
          h('div', { class: 'empty-title', text: 'Ask OpenCode' }),
          h('div', { class: 'empty-help', text: `It works in ${state.workspaceName || 'this workspace'} and can read and edit files there. Type @ for agents, / for commands.` }),
          state.draft ? h('div', { class: 'empty-note', text: 'The chat is saved when you send the first message.' }) : null,
          h(
            'div',
            { class: 'suggestions' },
            suggestions.map((text) =>
              h('button', { type: 'button', class: 'suggestion', text, onclick: () => fillPrompt(text) }),
            ),
          ),
        ]),
      )
    }
    // Messages from a staged revert on are dimmed until it is redone or kept.
    const revertAt = state.revert ? state.messages.findIndex((/** @type {any} */ m) => m.id === state.revert) : -1
    for (const [index, m] of state.messages.entries()) {
      const key = m.id
      seen.add(key)
      const reverted = revertAt >= 0 && index >= revertAt
      const sig = JSON.stringify([
        m,
        (m.tools || []).map((/** @type {any} */ t) => openTools.has(t.id)),
        openReasoning.has(m.id),
        reverted,
        m.role === 'user' && state.busy,
      ])
      let cached = messageCache.get(key)
      if (!cached || cached.sig !== sig) {
        cached = { sig, el: messageView(m, reverted) }
        messageCache.set(key, cached)
      }
      nodes.push(cached.el)
    }
    for (const key of [...messageCache.keys()]) if (!seen.has(key)) messageCache.delete(key)
    if (state.busy && !state.messages.some((/** @type {any} */ m) => m.pending)) {
      nodes.push(h('div', { class: 'msg assistant' }, [dots()]))
    }
    if (state.revert) {
      nodes.push(
        h('div', { class: 'revert-bar', role: 'status' }, [
          icon('undo'),
          h('span', { class: 'grow', text: 'Messages undone and files restored. Send a new message to continue from here.' }),
          h('button', { type: 'button', class: 'link', text: 'Redo', title: 'Bring the undone messages and file changes back', onclick: () => post({ type: 'redo' }) }),
          h('button', { type: 'button', class: 'link', text: 'Discard', title: 'Delete the undone messages for good', onclick: () => post({ type: 'keepRevert' }) }),
        ]),
      )
    }
    list.replaceChildren(...nodes)
    list.scrollTop = stick ? list.scrollHeight : before
  }

  /* ---------- requests ---------- */

  /** @param {any} p */
  function permissionCard(p) {
    const reply = (/** @type {string} */ decision) => post({ type: 'permission', requestID: p.id, decision })
    const sub = !!(state.trail && state.trail.length)
    return h('div', { class: 'card permission', role: 'group', 'aria-label': 'Permission request', dataset: { permission: p.id } }, [
      h('div', { class: 'card-eyebrow' }, [icon(sub ? 'bot' : 'shield'), sub ? 'Subagent asks for permission' : 'OpenCode asks for permission']),
      h('div', { class: 'card-title' }, [h('span', { text: `Allow ${p.action}?` })]),
      p.resources.length ? h('pre', { class: 'card-code', text: p.resources.join('\n') }) : null,
      p.message ? h('div', { class: 'card-body', text: p.message }) : null,
      h('div', { class: 'card-actions' }, [
        h('button', { type: 'button', class: 'btn primary', text: 'Allow', title: 'Allow this once', onclick: () => reply('once') }),
        h('button', { type: 'button', class: 'btn', text: 'Always allow', title: 'Allow this and similar requests from now on', onclick: () => reply('always') }),
        h('button', { type: 'button', class: 'btn', text: 'Deny', onclick: () => reply('reject') }),
      ]),
    ])
  }

  /** @param {any} field @param {Record<string, any>} values */
  function fieldVisible(field, values) {
    return (field.when || []).every((/** @type {any} */ w) => {
      const value = values[w.key]
      const equal = Array.isArray(value) ? value.includes(w.value) : value === w.value
      return w.op === 'neq' ? !equal : equal
    })
  }

  /** @param {any} form */
  function formCard(form) {
    if (!formValues.has(form.id)) {
      /** @type {Record<string, any>} */
      const initial = {}
      for (const f of form.fields) {
        if (f.type === 'boolean') initial[f.key] = f.default === true
        else if (f.type === 'multiselect') initial[f.key] = Array.isArray(f.default) ? [...f.default] : []
        else if (f.default !== undefined) initial[f.key] = f.default
      }
      formValues.set(form.id, initial)
    }
    const values = /** @type {Record<string, any>} */ (formValues.get(form.id))
    const supported = form.fields.every((/** @type {any} */ f) =>
      ['string', 'number', 'integer', 'boolean', 'multiselect', 'external'].includes(f.type),
    )
    const card = h('form', { class: 'card form', dataset: { form: form.id }, 'aria-label': form.title })
    card.append(h('div', { class: 'card-eyebrow' }, [icon('question'), state.trail && state.trail.length ? 'Subagent has a question' : 'OpenCode has a question']))
    card.append(h('div', { class: 'card-title' }, [h('span', { text: form.title })]))
    if (!supported) {
      card.append(h('div', { class: 'card-body', text: 'This question needs the OSB dashboard to answer.' }))
      return card
    }
    /** @type {{ field: any, row: HTMLElement }[]} */
    const rows = []
    const refresh = () => {
      for (const { field, row } of rows) row.hidden = !fieldVisible(field, values)
    }
    const set = (/** @type {string} */ key, /** @type {any} */ value) => {
      if (value === undefined) delete values[key]
      else values[key] = value
      refresh()
    }
    for (const f of form.fields) {
      const id = `f-${form.id}-${f.key}`.replace(/[^\w-]/g, '_')
      const title = (f.title || f.key) + (f.required ? ' *' : '')
      const help = f.description ? h('div', { class: 'field-help', text: f.description }) : null
      /** @type {HTMLElement | null} */
      let control = null
      let label = h('label', { for: id, class: 'field-label', text: title })
      if (f.type === 'external') {
        label = h('div', { class: 'field-label', text: title })
        control =
          f.url && /^https?:/i.test(f.url)
            ? h('button', { type: 'button', class: 'link', onclick: () => post({ type: 'openLink', url: f.url }) }, [icon('open'), 'Open link'])
            : null
      } else if (f.type === 'boolean') {
        label = h('label', { class: 'choice' }, [
          h('input', { id, type: 'checkbox', checked: values[f.key] === true, onchange: (/** @type {any} */ e) => set(f.key, e.target.checked) }),
          title,
        ])
      } else if (f.type === 'multiselect') {
        label = h('div', { class: 'field-label', id: `${id}-label`, text: title })
        control = h(
          'div',
          { class: 'choices', role: 'group', 'aria-labelledby': `${id}-label` },
          (f.options || []).map((/** @type {any} */ o) =>
            h('label', { class: 'choice' }, [
              h('input', {
                type: 'checkbox',
                checked: (values[f.key] || []).includes(o.value),
                onchange: (/** @type {any} */ e) => {
                  const next = new Set(values[f.key] || [])
                  e.target.checked ? next.add(o.value) : next.delete(o.value)
                  set(f.key, [...next])
                },
              }),
              o.label,
            ]),
          ),
        )
      } else if (f.type === 'string' && f.options) {
        // Choices; with `custom` an "Other" answer can be typed too.
        label = h('div', { class: 'field-label', id: `${id}-label`, text: title })
        const known = f.options.some((/** @type {any} */ o) => o.value === values[f.key])
        const other = /** @type {HTMLInputElement} */ (
          h('input', {
            class: 'input other',
            type: 'text',
            placeholder: 'Type your own answer',
            'aria-label': `${f.title || f.key}: your own answer`,
            value: !known && typeof values[f.key] === 'string' ? values[f.key] : '',
            oninput: () => {
              for (const radio of control?.querySelectorAll('input[type=radio]') || []) /** @type {HTMLInputElement} */ (radio).checked = false
              set(f.key, other.value || undefined)
            },
          })
        )
        control = h('div', { class: 'choices', role: 'radiogroup', 'aria-labelledby': `${id}-label` }, [
          ...f.options.map((/** @type {any} */ o) =>
            h('label', { class: 'choice' }, [
              h('input', {
                type: 'radio',
                name: id,
                checked: values[f.key] === o.value,
                onchange: () => {
                  other.value = ''
                  set(f.key, o.value)
                },
              }),
              o.label,
            ]),
          ),
          f.custom ? other : null,
        ])
      } else {
        const numeric = f.type === 'number' || f.type === 'integer'
        control = h('input', {
          id,
          class: 'input',
          type: numeric ? 'number' : 'text',
          step: f.type === 'integer' ? '1' : numeric ? 'any' : undefined,
          placeholder: f.placeholder || '',
          value: values[f.key] !== undefined ? String(values[f.key]) : '',
          list: f.options ? `${id}-list` : undefined,
          oninput: (/** @type {any} */ e) => {
            const raw = e.target.value
            set(f.key, numeric ? (raw === '' ? undefined : Number(raw)) : raw)
          },
        })
        if (f.options) {
          card.append(h('datalist', { id: `${id}-list` }, f.options.map((/** @type {any} */ o) => h('option', { value: o.value, text: o.label }))))
        }
      }
      const row = h('div', { class: 'field' }, [label, help, control])
      rows.push({ field: f, row })
      card.append(row)
    }
    refresh()
    card.append(
      h('div', { class: 'card-actions' }, [
        h('button', { type: 'submit', class: 'btn primary', text: 'Submit' }),
        h('button', { type: 'button', class: 'btn', text: 'Dismiss', onclick: () => post({ type: 'form', formID: form.id, cancel: true }) }),
      ]),
    )
    card.addEventListener('submit', (e) => {
      e.preventDefault()
      /** @type {Record<string, any>} */
      const answer = {}
      for (const f of form.fields) if (fieldVisible(f, values) && values[f.key] !== undefined) answer[f.key] = values[f.key]
      post({ type: 'form', formID: form.id, answer })
    })
    return card
  }

  function renderRequests() {
    const seen = new Set()
    const forms = state.forms.map((/** @type {any} */ form) => {
      seen.add(form.id)
      const sig = JSON.stringify(form)
      let cached = formCache.get(form.id)
      if (!cached || cached.sig !== sig) {
        cached = { sig, el: formCard(form) }
        formCache.set(form.id, cached)
      }
      return cached.el
    })
    for (const id of [...formCache.keys()]) {
      if (!seen.has(id)) {
        formCache.delete(id)
        formValues.delete(id)
      }
    }
    /** @type {HTMLElement} */ (ui.requests).replaceChildren(...state.permissions.map(permissionCard), ...forms)
  }

  /* ---------- dropdown (no native select) ---------- */

  /**
   * @param {string} label
   * @param {string | undefined} current
   * @param {{ value: string, label: string, hint?: string }[]} options
   * @param {(value: string) => void} onPick
   * @param {string} cls
   */
  function picker(label, current, options, onPick, cls) {
    const shown = options.find((o) => o.value === current)?.label || label
    const button = h(
      'button',
      {
        type: 'button',
        class: 'ghost picker ' + cls,
        'aria-haspopup': 'listbox',
        'aria-label': `${label}: ${shown}`,
        title: `${label}: ${shown}`,
        onclick: (/** @type {Event} */ e) => {
          e.stopPropagation()
          if (menu && menu.anchor === button) return closeMenu()
          openMenu(button, options, current, onPick, label)
        },
      },
      [h('span', { class: 'ellipsis', text: shown }), icon('down')],
    )
    return button
  }

  /**
   * @param {HTMLElement} anchor
   * @param {{ value: string, label: string, hint?: string }[]} options
   * @param {string | undefined} current
   * @param {(value: string) => void} onPick
   * @param {string} label
   */
  function openMenu(anchor, options, current, onPick, label) {
    closeMenu()
    const filter =
      options.length > 8
        ? /** @type {HTMLInputElement} */ (h('input', { class: 'input menu-filter', placeholder: `Search ${label.toLowerCase()}s`, 'aria-label': `Search ${label}` }))
        : null
    const list = h('div', { class: 'menu-list', role: 'listbox', 'aria-label': label })
    const fill = (/** @type {string} */ needle) => {
      list.textContent = ''
      const matches = options.filter(
        (o) => !needle || o.label.toLowerCase().includes(needle) || (o.hint || '').toLowerCase().includes(needle),
      )
      for (const o of matches.slice(0, 200)) {
        list.append(
          h(
            'button',
            {
              type: 'button',
              role: 'option',
              class: 'menu-item' + (o.value === current ? ' is-current' : ''),
              'aria-selected': String(o.value === current),
              onclick: () => {
                closeMenu()
                anchor.focus()
                onPick(o.value)
              },
            },
            [h('span', { class: 'ellipsis', text: o.label }), o.hint ? h('span', { class: 'menu-hint ellipsis', text: o.hint }) : null],
          ),
        )
      }
      if (!list.childElementCount) list.append(h('div', { class: 'menu-empty', text: 'No matches' }))
    }
    fill('')
    const box = /** @type {HTMLElement & { anchor?: HTMLElement }} */ (h('div', { class: 'menu' }, [filter, list]))
    box.anchor = anchor
    menu = box
    anchor.setAttribute('aria-expanded', 'true')
    document.body.append(box)
    // CSSOM positioning is allowed under the webview's CSP (no inline style attributes).
    const r = anchor.getBoundingClientRect()
    box.style.left = Math.max(4, Math.min(r.left, window.innerWidth - box.offsetWidth - 4)) + 'px'
    if (window.innerHeight - r.bottom > Math.min(260, r.top)) box.style.top = r.bottom + 4 + 'px'
    else box.style.bottom = window.innerHeight - r.top + 4 + 'px'
    filter?.addEventListener('input', () => fill(filter.value.trim().toLowerCase()))
    filter?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        /** @type {HTMLElement | null} */ (list.querySelector('.menu-item'))?.click()
      }
    })
    ;/** @type {HTMLElement | null} */ (filter || list.querySelector('.is-current') || list.firstElementChild)?.focus()
    box.addEventListener('keydown', (e) => {
      const items = /** @type {HTMLElement[]} */ ([...list.querySelectorAll('.menu-item')])
      const i = items.indexOf(/** @type {HTMLElement} */ (document.activeElement))
      if (e.key === 'Escape') {
        closeMenu()
        anchor.focus()
      } else if (e.key === 'ArrowDown') {
        e.preventDefault()
        items[Math.min(i + 1, items.length - 1)]?.focus()
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        if (i <= 0) (filter || items[0])?.focus()
        else items[i - 1]?.focus()
      } else if (e.key === 'Tab') {
        closeMenu()
      }
    })
  }

  function closeMenu() {
    menu?.anchor?.setAttribute('aria-expanded', 'false')
    menu?.remove()
    menu = null
  }
  document.addEventListener('click', (e) => {
    if (menu && !menu.contains(/** @type {Node} */ (e.target))) closeMenu()
  })
  window.addEventListener('blur', closeMenu)

  /* ---------- layout ---------- */

  const prompt = /** @type {HTMLTextAreaElement} */ (
    h('textarea', {
      id: 'prompt',
      class: 'prompt',
      rows: '1',
      'aria-label': 'Message',
      oninput: () => {
        draftText = prompt.value
        vscode.setState({ draft: draftText })
        autosize()
        renderSend()
      },
      onkeydown: (/** @type {KeyboardEvent} */ e) => {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
          e.preventDefault()
          send()
        }
      },
    })
  )
  prompt.value = draftText

  /* ---------- `/command` and `@agent` suggestions (same rules as lib.js) ---------- */

  /** @type {{ kind: 'command' | 'agent', items: any[], index: number, start: number } | null} */
  let suggest = null

  function suggestions() {
    if (!state) return null
    const caret = prompt.selectionStart ?? prompt.value.length
    const before = prompt.value.slice(0, caret)
    const cmd = /^\/([\w.:-]*)$/.exec(before)
    if (cmd) {
      const q = cmd[1].toLowerCase()
      const all = state.commands || []
      const prefix = all.filter((/** @type {any} */ c) => c.name.toLowerCase().startsWith(q))
      const rest = q ? all.filter((/** @type {any} */ c) => !c.name.toLowerCase().startsWith(q) && c.name.toLowerCase().includes(q)) : []
      const items = [...prefix, ...rest].slice(0, 12)
      return items.length ? { kind: /** @type {const} */ ('command'), items, start: 0 } : null
    }
    const at = /(^|[\s(])@([\w.-]*)$/.exec(before)
    if (at) {
      const q = at[2].toLowerCase()
      const items = (state.mentionAgents || [])
        .filter((/** @type {any} */ a) => a.id.toLowerCase().startsWith(q) || (a.name || '').toLowerCase().startsWith(q))
        .sort((/** @type {any} */ a, /** @type {any} */ b) => Number(b.mode === 'subagent') - Number(a.mode === 'subagent'))
        .slice(0, 10)
      return items.length ? { kind: /** @type {const} */ ('agent'), items, start: caret - at[2].length - 1 } : null
    }
    return null
  }

  function updateSuggest() {
    const found = suggestions()
    if (!found) {
      suggest = null
      ui.suggest.hidden = true
      ui.suggest.replaceChildren()
      return
    }
    const index = suggest && suggest.kind === found.kind ? Math.min(suggest.index, found.items.length - 1) : 0
    suggest = { ...found, index }
    ui.suggest.hidden = false
    ui.suggest.replaceChildren(
      ...found.items.map((/** @type {any} */ item, i) =>
        h(
          'button',
          {
            type: 'button',
            role: 'option',
            class: 'suggest-item' + (i === index ? ' is-current' : ''),
            'aria-selected': String(i === index),
            onmousedown: (/** @type {Event} */ e) => e.preventDefault(),
            onclick: () => pickSuggest(i),
          },
          found.kind === 'command'
            ? [h('span', { class: 'suggest-name', text: '/' + item.name }), h('span', { class: 'menu-hint ellipsis', text: item.description || '' })]
            : [
                h('span', { class: 'suggest-name', text: '@' + item.id }),
                h('span', { class: 'menu-hint ellipsis', text: (item.mode === 'subagent' ? 'subagent' : item.mode) + (item.description ? ' · ' + item.description : '') }),
              ],
        ),
      ),
    )
  }

  /** @param {number} i */
  function pickSuggest(i) {
    if (!suggest) return
    const item = suggest.items[i]
    const caret = prompt.selectionStart ?? prompt.value.length
    const insert = suggest.kind === 'command' ? `/${item.name} ` : `@${item.id} `
    prompt.value = prompt.value.slice(0, suggest.start) + insert + prompt.value.slice(caret)
    const pos = suggest.start + insert.length
    prompt.setSelectionRange(pos, pos)
    autosize()
    draftText = prompt.value
    vscode.setState({ draft: draftText })
    prompt.focus()
    updateSuggest()
    renderSend()
  }

  /* ---------- pasted and dropped images ---------- */

  const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp']
  /** @param {Iterable<File>} files */
  function attachFiles(files) {
    let used = false
    for (const file of files) {
      if (!IMAGE_TYPES.includes(file.type)) continue
      used = true
      if (file.size > 10 * 1024 * 1024) {
        post({ type: 'attach', name: file.name, uri: '' })
        continue
      }
      const reader = new FileReader()
      reader.onload = () => post({ type: 'attach', name: file.name, uri: String(reader.result) })
      reader.readAsDataURL(file)
    }
    return used
  }
  prompt.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])]
    if (files.length && attachFiles(files)) e.preventDefault()
  })
  app.addEventListener('dragover', (e) => {
    if ([...(e.dataTransfer?.items || [])].some((i) => i.kind === 'file')) e.preventDefault()
  })
  app.addEventListener('drop', (e) => {
    const files = [...(e.dataTransfer?.files || [])]
    if (files.length) {
      e.preventDefault()
      attachFiles(files)
    }
  })

  prompt.addEventListener('input', updateSuggest)
  prompt.addEventListener('click', updateSuggest)
  prompt.addEventListener('blur', () => setTimeout(() => {
    if (document.activeElement !== prompt) {
      suggest = null
      ui.suggest.hidden = true
    }
  }, 150))
  // Runs before the Enter-to-send handler (capture), so Enter picks a suggestion.
  prompt.addEventListener(
    'keydown',
    (e) => {
      if (!suggest || ui.suggest.hidden) return
      const n = suggest.items.length
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        e.stopImmediatePropagation()
        suggest.index = (suggest.index + (e.key === 'ArrowDown' ? 1 : n - 1)) % n
        updateSuggest()
      } else if ((e.key === 'Enter' && !e.shiftKey && !e.isComposing) || e.key === 'Tab') {
        // A complete `/command` with Enter sends instead of re-picking it.
        const typed = prompt.value.slice(0, prompt.selectionStart ?? 0)
        const exact = suggest.kind === 'command' && suggest.items.some((c) => '/' + c.name === typed) && e.key === 'Enter'
        if (exact) return
        e.preventDefault()
        e.stopImmediatePropagation()
        pickSuggest(suggest.index)
      } else if (e.key === 'Escape') {
        e.preventDefault()
        e.stopImmediatePropagation()
        suggest = null
        ui.suggest.hidden = true
      }
    },
    true,
  )

  const sendButton = h('button', { type: 'button', class: 'send primary', onclick: () => (state?.busy && !draftText.trim() ? post({ type: 'stop' }) : send()) }, [icon('send')])
  const fileInput = /** @type {HTMLInputElement} */ (
    h('input', {
      type: 'file',
      accept: IMAGE_TYPES.join(','),
      multiple: true,
      hidden: true,
      tabindex: '-1',
      'aria-hidden': 'true',
      onchange: () => {
        attachFiles(fileInput.files ? [...fileInput.files] : [])
        fileInput.value = ''
      },
    })
  )
  const attachButton = h('button', { type: 'button', class: 'icon-btn small attach', title: 'Attach an image', 'aria-label': 'Attach an image', onclick: () => fileInput.click() }, [icon('clip'), fileInput])

  const ui = {
    header: h('div', { class: 'header' }),
    banner: h('div', { class: 'banner-slot' }),
    goal: h('div', { class: 'goal-slot' }),
    subagents: h('div', { class: 'subagents-slot' }),
    todos: h('div', { class: 'todos-slot' }),
    inbox: h('div', { class: 'inbox-slot' }),
    suggest: h('div', { class: 'suggest', role: 'listbox', 'aria-label': 'Suggestions', hidden: true }),
    transcript: h('div', { class: 'transcript', role: 'log', 'aria-live': 'polite', 'aria-label': 'Conversation' }),
    requests: h('div', { class: 'requests' }),
    changes: h('div', { class: 'changes-slot' }),
    chips: h('div', { class: 'chips' }),
    pickers: h('div', { class: 'pickers' }),
    usage: h('div', { class: 'usage-slot' }),
  }
  ui.transcript.addEventListener('scroll', () => {
    const t = ui.transcript
    stick = t.scrollHeight - t.scrollTop - t.clientHeight < 60
  })
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => {
      if (stick) ui.transcript.scrollTop = ui.transcript.scrollHeight
    }).observe(ui.transcript)
  }
  const composer = h('div', { class: 'composer' }, [
    ui.suggest,
    ui.chips,
    prompt,
    h('div', { class: 'toolbar' }, [attachButton, ui.pickers, h('span', { class: 'grow' }), ui.usage, sendButton]),
  ])
  app.replaceChildren(ui.header, ui.banner, ui.goal, ui.subagents, ui.todos, ui.transcript, ui.inbox, ui.requests, ui.changes, composer)

  function renderSend() {
    const stopping = !!state?.busy && !draftText.trim()
    const label = stopping ? 'Stop' : state?.busy ? 'Steer the running agent' : 'Send'
    sendButton.title = stopping ? 'Stop the agent' : `${label} (Enter)`
    sendButton.setAttribute('aria-label', stopping ? 'Stop the agent' : label)
    sendButton.classList.toggle('is-stop', stopping)
    sendButton.replaceChildren(icon(stopping ? 'stop' : 'send'))
    sendButton.toggleAttribute('disabled', !stopping && (sending || !draftText.trim()))
    prompt.placeholder = state?.busy ? 'Steer the running agent… (Enter to send)' : 'Ask OpenCode… (@ agents, / commands)'
  }

  /** @param {number} percent */
  function usageRing(percent) {
    const ring = h('span', { class: 'usage-ring', 'aria-hidden': 'true' })
    ring.style.setProperty('--p', String(percent)) // CSSOM is allowed by the CSP; style attributes are not
    return ring
  }

  /** Grows the prompt with its text, up to the CSS max-height. */
  function autosize() {
    prompt.style.height = 'auto'
    prompt.style.height = Math.min(prompt.scrollHeight + 2, Math.round(window.innerHeight * 0.4)) + 'px'
  }

  /** @param {string} text */
  function fillPrompt(text) {
    prompt.value = draftText = text
    vscode.setState({ draft: draftText })
    autosize()
    renderSend()
    prompt.focus()
  }

  function render() {
    if (!state) return
    app.dataset.state = state.connected ? 'ready' : 'offline'

    section('header', [state.sessions, state.sessionID, state.busy, state.workspace, state.draft, state.autoApprove, state.trail, state.title], () => {
      const trail = state.trail || []
      const NEW = '__new__'
      const sessions = [
        { value: NEW, label: '+ New chat', hint: '' },
        ...state.sessions.map((/** @type {any} */ s) => ({
          value: s.id,
          label: s.title || 'Untitled',
          hint: (s.busy ? 'running · ' : '') + ago(s.updated),
        })),
      ]
      const current = state.draft ? NEW : state.sessionID
      const chat = picker(
        'Chat',
        current,
        sessions,
        (id) => post(id === NEW ? { type: 'new' } : { type: 'select', sessionID: id }),
        'session-picker',
      )
      // The picker shows the title; a draft says what it is; a subagent its parent chat.
      if (state.draft) /** @type {HTMLElement} */ (chat.querySelector('.ellipsis')).textContent = 'New chat'
      else if (trail.length) /** @type {HTMLElement} */ (chat.querySelector('.ellipsis')).textContent = trail[0].title || 'Chat'
      const more = h(
        'button',
        { type: 'button', class: 'icon-btn more', title: 'More actions', 'aria-label': 'More actions', 'aria-haspopup': 'menu' },
        [icon('more')],
      )
      more.addEventListener('click', (e) => {
        e.stopPropagation()
        if (menu && menu.anchor === more) return closeMenu()
        /** @type {{ value: string, label: string, hint?: string }[]} */
        const actions = [
          ...(state.sessionID
            ? [
                { value: 'rename', label: 'Rename chat…' },
                { value: 'fork', label: 'Fork chat', hint: 'copy into a new chat' },
                { value: 'sessionChanges', label: 'Changes in this chat…', hint: 'files it edited' },
                { value: 'sessionPermissions', label: 'Permissions for this chat…', hint: 'allow, ask or deny' },
                { value: 'compact', label: 'Compact conversation', hint: 'summarize to free context' },
                ...(state.trail && state.trail.length ? [] : [{ value: 'archive', label: 'Archive chat', hint: 'hide, keep in OpenCode' }]),
                { value: 'delete', label: 'Delete chat…' },
              ]
            : []),
          ...(state.sessionID || state.draft ? [{ value: 'slash', label: 'Run a command…', hint: '/' }] : []),
          { value: 'cleanup', label: 'Delete empty chats…' },
          { value: 'auto', label: (state.autoApprove ? '✓ ' : '') + 'Auto-approve permissions', hint: state.autoApprove ? 'on' : 'off' },
          { value: 'workspace', label: 'Switch folder…', hint: state.workspaceName || '' },
          { value: 'checkConfig', label: 'Check OpenCode config' },
        ]
        openMenu(more, actions, undefined, (v) => {
          if (v === 'rename') post({ type: 'rename', sessionID: state.sessionID })
          else if (v === 'delete') post({ type: 'delete', sessionID: state.sessionID })
          else if (v === 'auto') post({ type: 'autoApprove', on: !state.autoApprove })
          else if (v === 'slash') {
            prompt.value = draftText = '/'
            vscode.setState({ draft: draftText })
            autosize()
            prompt.focus()
            updateSuggest()
          } else post({ type: v })
        }, 'Action')
      })
      ui.header.replaceChildren(
        trail.length
          ? h('div', { class: 'header-row subagent-trail' }, [
              h('button', { type: 'button', class: 'ghost', title: 'Back to the chat that started this subagent', 'aria-label': 'Back to the parent chat', onclick: () => post({ type: 'back' }) }, [
                icon('left'),
                h('span', { text: 'Back' }),
              ]),
              icon('bot'),
              h('span', { class: 'ellipsis', text: state.title || 'Subagent', title: state.title || '' }),
              h('span', { class: 'grow' }),
              more,
            ])
          : h('div', { class: 'header-row' }, [chat, h('span', { class: 'grow' }), more]),
        h('div', { class: 'header-row sub' }, [
          h(
            'button',
            {
              type: 'button',
              class: 'link workspace-link',
              title: `OpenCode works in ${state.workspace || 'the workspace'}. Click to switch.`,
              'aria-label': `Folder: ${state.workspaceName || ''}. Switch folder`,
              onclick: () => post({ type: 'workspace' }),
            },
            [icon('folder'), h('span', { class: 'ellipsis', text: state.workspace || state.workspaceName || 'Workspace' })],
          ),
          state.autoApprove
            ? h('button', { type: 'button', class: 'pill auto-on', title: 'This chat and its subagents are allowed what they ask, also with VS Code closed. Deny rules still apply. Click to turn off.', onclick: () => post({ type: 'autoApprove', on: false }) }, [icon('shield'), 'Auto-approve'])
            : '',
        ]),
      )
      if (menu && !menu.anchor?.isConnected) closeMenu()
    })

    section('banner', [state.error, state.connected], () => {
      ui.banner.replaceChildren(
        state.error
          ? h('div', { class: 'banner', role: 'alert' }, [
              h('span', { class: 'grow', text: state.error }),
              h('button', { type: 'button', text: 'Retry', onclick: () => post({ type: 'retry' }) }),
            ])
          : '',
      )
    })

    section('goal', state.goal, renderGoal)
    section('subagents', state.subagents, renderSubagents)
    section('todos', state.todos, renderTodos)
    section('inbox', state.inbox, renderInbox)
    section('transcript', [state.messages, state.busy, state.sessionID, state.draft, state.workspaceName, state.revert], renderTranscript)
    section('requests', [state.permissions, state.forms], renderRequests)

    section('changes', state.changed, () => {
      ui.changes.replaceChildren(
        state.changed
          ? h('button', { type: 'button', class: 'changes', title: 'Open Source Control', onclick: () => post({ type: 'changes' }) }, [
              icon('diff'),
              `${state.changed} file${state.changed === 1 ? '' : 's'} changed`,
            ])
          : '',
      )
    })

    section('chips', [state.currentFile, state.useCurrentFile, state.context, state.attachments], () => {
      ui.chips.replaceChildren(
        state.currentFile
          ? h(
              'button',
              {
                type: 'button',
                class: 'chip ctx current' + (state.useCurrentFile ? ' is-on' : ''),
                'aria-pressed': String(state.useCurrentFile),
                title: state.useCurrentFile
                  ? 'Sent with your message. Click to leave it out.'
                  : 'Click to send the current file with your message.',
                onclick: () => post({ type: 'toggleCurrentFile', on: !state.useCurrentFile }),
              },
              [icon(state.useCurrentFile ? 'eye' : 'file'), h('span', { class: 'ellipsis', text: state.currentFile })],
            )
          : '',
        ...state.context.map((/** @type {any} */ c) =>
          h('span', { class: 'chip ctx is-on', dataset: { context: c.id }, title: c.label }, [
            icon(c.selection ? 'edit' : 'file'),
            h('span', { class: 'ellipsis', text: c.label }),
            h('button', { type: 'button', class: 'chip-x', 'aria-label': `Remove ${c.label}`, onclick: () => post({ type: 'removeContext', id: c.id }) }, [icon('close')]),
          ]),
        ),
        ...(state.attachments || []).map((/** @type {any} */ a) =>
          h('span', { class: 'chip ctx is-on', dataset: { attachment: a.id }, title: `${a.name} (${Math.max(1, Math.round(a.size / 1024))} KB)` }, [
            icon('image'),
            h('span', { class: 'ellipsis', text: a.name }),
            h('button', { type: 'button', class: 'chip-x', 'aria-label': `Remove ${a.name}`, onclick: () => post({ type: 'removeAttachment', id: a.id }) }, [icon('close')]),
          ]),
        ),
      )
    })

    section('pickers', [state.agents, state.agent, state.models, state.model, !!state.sessionID, state.usage], () => {
      const agents = state.agents.map((/** @type {any} */ a) => ({ value: a.id, label: a.name }))
      const models = state.models.map((/** @type {any} */ m) => ({ value: `${m.providerID}/${m.id}`, label: m.name, hint: m.providerID }))
      const model = state.model ? `${state.model.providerID}/${state.model.id}` : undefined
      const current = state.model && state.models.find((/** @type {any} */ m) => m.providerID === state.model.providerID && m.id === state.model.id)
      const variants = current?.variants || []
      const usage = state.usage
      const percent = usage && usage.limit > 0 ? Math.min(100, Math.round((usage.used / usage.limit) * 100)) : null
      ui.usage.replaceChildren(
        percent !== null
          ? h('button', {
              type: 'button',
              class: 'ghost usage' + (percent >= 80 ? ' is-high' : ''),
              title: `Context: ${usage.used.toLocaleString()} of ${usage.limit.toLocaleString()} tokens${usage.measured ? '' : ' (estimated)'}. Click to compact the conversation.`,
              'aria-label': `Context ${percent}% used. Compact the conversation`,
              onclick: () => post({ type: 'compact' }),
            }, [usageRing(percent), `${percent}%`])
          : '',
      )
      ui.pickers.replaceChildren(
        agents.length ? picker('Agent', state.agent || agents[0].value, agents, (agent) => post({ type: 'agent', agent }), 'agent-picker') : '',
        models.length
          ? picker(
              'Model',
              model,
              models,
              (value) => {
                const at = value.indexOf('/')
                post({ type: 'model', providerID: value.slice(0, at), id: value.slice(at + 1) })
              },
              'model-picker',
            )
          : '',
        // Reasoning effort and similar presets the model offers.
        variants.length
          ? picker(
              'Variant',
              state.model.variant || '',
              [{ value: '', label: 'Default' }, ...variants.map((/** @type {string} */ v) => ({ value: v, label: v }))],
              (variant) => post({ type: 'model', providerID: state.model.providerID, id: state.model.id, variant }),
              'variant-picker',
            )
          : '',
      )
      if (menu && !menu.anchor?.isConnected) closeMenu()
    })

    renderSend()
    // Sections below the transcript (chips, cards) change its height: stay at the bottom.
    if (stick) ui.transcript.scrollTop = ui.transcript.scrollHeight
  }

  function send() {
    const text = draftText.trim()
    if (!text || sending) return
    sending = true
    renderSend()
    post({ type: 'send', text })
  }

  /* ---------- actions inside rendered Markdown ---------- */

  app.addEventListener('click', (e) => {
    const target = /** @type {HTMLElement} */ (e.target)
    const copy = /** @type {HTMLElement | null} */ (target.closest('.md-copy'))
    if (copy) {
      post({ type: 'copy', text: copy.getAttribute('data-copy') || '' })
      copy.textContent = 'Copied'
      setTimeout(() => (copy.textContent = 'Copy'), 1200)
      return
    }
    const link = target.closest('a[data-link]')
    if (link) {
      e.preventDefault()
      post({ type: 'openLink', url: link.getAttribute('data-link') })
    }
  })

  window.addEventListener('message', (event) => {
    const msg = event.data
    if (!msg || msg.type !== 'state') return
    state = msg
    if (msg.sent) {
      draftText = ''
      prompt.value = ''
      autosize()
      vscode.setState({ draft: '' })
      stick = true
      suggest = null
      ui.suggest.hidden = true
    }
    if (msg.sent || msg.toast) sending = false
    // An undone prompt comes back to an empty composer.
    if (typeof msg.restore === 'string' && !draftText.trim()) {
      draftText = prompt.value = msg.restore
      autosize()
      vscode.setState({ draft: draftText })
      prompt.focus()
    }
    render()
    if (msg.toast) {
      const toast = h('div', { class: 'toast', role: 'alert', text: msg.toast })
      app.append(toast)
      setTimeout(() => toast.remove(), 6000)
    }
    if (msg.focus) prompt.focus()
  })

  autosize()
  renderSend()
  post({ type: 'ready' })
})()
